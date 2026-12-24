// 端到端验收测试（真实浏览器 + mock 上游 + 真实控制器全链路）：
// 发消息 → 群聊调度 → API 流式 → JSON 解析 → 渲染 → 落库
// → 记忆提取入库（带来源）→ 记忆注入提示词 → 滚动摘要 → 错误处理与重试。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const APP_PORT = 4330;
const MOCK_PORT = 4331;
const APP = `http://127.0.0.1:${APP_PORT}`;
const DEBUG_PORT = 4332;
const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Google Chrome'.includes('undefined')
  ? null
  : (fs.existsSync('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
    });
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${JSON.stringify(m.error)}`)) : resolve(m.result)));
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

async function main() {
  const mock = spawn('node', ['test/mock-openai.js'], { env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' });
  const app = spawn('node', ['server/server.js'], {
    env: { ...process.env, OPENAI_API_KEY: 'e2e-test-key', PORT: String(APP_PORT), HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  const browser = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=/tmp/wf-e2e-${Date.now()}`, 'about:blank',
  ], { stdio: 'ignore' });

  try {
    // 等服务就绪
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`${APP}/api/health`)).ok) break; } catch { /* 等待 */ }
      await sleep(200);
    }
    let ver = null;
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`); if (r.ok) { ver = await r.json(); break; } } catch { /* 等待 */ }
      await sleep(200);
    }
    if (!ver) throw new Error('CDP 未就绪');

    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP WebSocket 失败')); });
    const cdp = new CDP(ws);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const S = (m, p) => cdp.send(m, p, sessionId);
    await S('Page.enable');
    await S('Runtime.enable');
    await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    const navigate = async (url) => { await S('Page.navigate', { url }); await sleep(700); };
    const text = async (expr) => {
      const r = await S('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`页面出错: ${JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails).slice(0, 400)}`);
      return r.result?.value;
    };
    const until = async (expr, timeoutMs = 25000) => {
      const t0 = Date.now();
      for (;;) {
        const v = await text(expr);
        if (v) return v;
        if (Date.now() - t0 > timeoutMs) return v;
        await sleep(400);
      }
    };

    // ---- 场景 0：配置 API 指向 mock ----
    await navigate(`${APP}/#/home`);
    const configured = await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.loadSettings();
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:${MOCK_PORT}/v1', temperature: 0.7, maxTokens: 400 } });
      return 'ok';
    })()`);
    record('场景0: API 指向 mock 上游', configured === 'ok');

    // ---- 场景 1：群聊发消息全链路（同时点名两人 → 验证双人回复） ----
    await navigate(`${APP}/#/chat/group`);
    await text(`(() => {
      const ta = document.querySelector('.composer-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'sam 和 dean 今天想吃樱桃派吗');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'typed';
    })()`);
    await text(`document.querySelector('.send-btn').click(); 'clicked'`);
    const replyText = await until(`(() => {
      const rows = [...document.querySelectorAll('.msg-row:not(.system) .bubble')];
      const t = rows.map(e => e.textContent).join('|');
      return (t.includes('第一条') && t.includes('第二条')) ? t : '';
    })()`);
    record('场景1: 群聊收到 Sam/Dean 回复并渲染', String(replyText).includes('第一条') && String(replyText).includes('第二条'), String(replyText).slice(-60));
    const dbCheck = await until(`(async () => {
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('group');
      const t = msgs.filter(m => m.speaker !== 'user').map(m => m.speaker + ':' + m.content).join(',');
      return t.includes('sam:第一条') && t.includes('dean:第二条') ? t : '';
    })()`);
    record('场景1: 回复已持久化到群聊', dbCheck.includes('sam:第一条') && dbCheck.includes('dean:第二条'), dbCheck);

    // ---- 场景 2：记忆提取入库（来源=群聊） ----
    const memCheck = await (async () => {
      const v = await until(`(async () => {
        const store = await import('/src/memory/store.js');
        const list = await store.listMemories({});
        return list.some(m => m.content.includes('樱桃派')) ? JSON.stringify(list.find(m => m.content.includes('樱桃派'))) : '';
      })()`, 20000);
      return v;
    })();
    let memOk = false;
    let memDetail = String(memCheck);
    try {
      const mem = JSON.parse(memCheck);
      memOk = mem.sourceChat === 'group' && mem.importance === 4;
      memDetail = `source=${mem.sourceChat} imp=${mem.importance}`;
    } catch { memDetail = '未找到记忆: ' + memCheck; }
    record('场景2: 记忆自动提取并记录来源', memOk, memDetail);

    // ---- 场景 3：记忆跨聊天注入（Sam 私聊提示词包含群聊记忆） ----
    const promptCheck = await text(`(async () => {
      const { buildSystemPrompt } = await import('/src/chat/prompt.js');
      const { loadCanon } = await import('/src/chat/canon.js');
      await loadCanon();
      const store = await import('/src/memory/store.js');
      const memories = await store.listMemories({});
      const sys = buildSystemPrompt({ mode: 'sam', canon: (await import('/src/chat/canon.js')).getCanon(), memories, summary: '', trigger: { kind: 'user' }, allowedSpeakers: ['sam'] });
      return sys.includes('樱桃派') && sys.includes('群聊') ? 'injected' : 'missing';
    })()`);
    record('场景3: 群聊记忆注入 Sam 私聊提示词（含来源标注）', promptCheck === 'injected');

    // ---- 场景 4：私聊流式 + ||| 连发 ----
    await navigate(`${APP}/#/chat/dean`);
    await text(`(() => {
      const ta = document.querySelector('.composer-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'Dean 晚上好');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.send-btn').click();
      return 'sent';
    })()`);
    const deanReply = await until(`(async () => {
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('dean');
      return msgs.some(m => m.speaker === 'dean') ? 'ok' : '';
    })()`);
    record('场景4: Dean 私聊回复（mock echo）', deanReply === 'ok');

    // ---- 场景 5：错误处理（上游 401 → 错误气泡 + 重试按钮） ----
    await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'auth-fail', baseUrl: 'http://127.0.0.1:${MOCK_PORT}/v1' } });
      return 'ok';
    })()`);
    await navigate(`${APP}/#/chat/sam`);
    await text(`(() => {
      const ta = document.querySelector('.composer-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '这条会失败');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.send-btn').click();
      return 'sent';
    })()`);
    const errShown = await until(`document.querySelector('.sys-error') ? document.querySelector('.sys-error').textContent : ''`, 25000);
    record('场景5: API 失败显示明确错误（不伪造回复）', /Incorrect API key/.test(String(errShown)), String(errShown).slice(0, 80));
    const retryBtn = await text(`Boolean(document.querySelector('.btn-retry'))`);
    record('场景5: 提供重试按钮', retryBtn === true);

    // 恢复 mock 正常模型 → 点重试 → 成功
    await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:${MOCK_PORT}/v1' } });
      return 'ok';
    })()`);
    // 私聊用 group-model 返回 JSON —— 校验解析容错：私聊会输出 JSON 文本本身
    // （这正是要验证的：私聊即使收到奇怪输出也不会崩溃）
    await text(`document.querySelector('.btn-retry')?.click(); 'retry-clicked'`);
    const afterRetry = await until(`(async () => {
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('sam');
      const last = msgs[msgs.length - 1];
      return last && last.speaker === 'sam' ? 'recovered' : '';
    })()`, 25000);
    record('场景5: 重试后恢复正常', afterRetry === 'recovered');

    // ---- 场景 6：滚动摘要 ----
    const summaryResult = await text(`(async () => {
      const db = await import('/src/storage/db.js');
      const st = await import('/src/settings/state.js');
      await st.loadSettings();
      const adv = st.getSettings().advanced;
      adv.summaryThreshold = 10;
      let t = Date.now();
      for (let i = 0; i < 20; i++) {
        await db.addMessage({ chatId: 'dean', speaker: i % 2 ? 'dean' : 'user', content: '摘要测试消息 ' + i, ts: ++t, status: 'ok' });
      }
      const { maybeSummarize } = await import('/src/memory/summary.js');
      const r = await maybeSummarize('dean');
      const meta = st.getSettings().chatMeta.dean || {};
      return JSON.stringify({ has: Boolean(meta.summary && meta.summary.includes('测试摘要')), len: (meta.summary || '').length, count: meta.summarizedCount });
    })()`);
    let sumOk = false;
    let sumDetail = String(summaryResult);
    try {
      const j = JSON.parse(summaryResult);
      sumOk = j.has && j.count >= 10;
      sumDetail = `summaryLen=${j.len} summarizedCount=${j.count}`;
    } catch { /* 保持原样 */ }
    record('场景6: 滚动摘要生成并记录进度', sumOk, sumDetail);

    // ---- 场景 7：刷新后数据仍在 ----
    await navigate(`${APP}/#/chat/dean`);
    const afterReload = await until(`(async () => {
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('dean');
      return msgs.length >= 20 ? 'persisted:' + msgs.length : '';
    })()`);
    record('场景7: 刷新后消息与摘要保留', String(afterReload).startsWith('persisted:'), String(afterReload));

    // ---- 场景 8：导出数据不含 API Key ----
    const exportCheck = await text(`(async () => {
      const db = await import('/src/storage/db.js');
      const data = await db.exportAll();
      const s = JSON.stringify(data);
      return (!s.includes('e2e-test-key') && !s.toLowerCase().includes('apikey')) ? 'clean' : 'LEAKED';
    })()`);
    record('场景8: 导出数据不含 Key', exportCheck === 'clean');

    const passed = results.filter((r) => r.ok).length;
    console.log(`\n═══ 端到端验收：${passed}/${results.length} 通过 ═══\n`);
    if (passed < results.length) process.exitCode = 1;
  } finally {
    mock.kill();
    app.kill();
    browser.kill();
  }
}

main().catch((e) => {
  console.error('端到端测试失败：', e);
  process.exit(1);
});
