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
    env: { ...process.env, OPENAI_API_KEY: 'e2e-test-key', PORT: String(APP_PORT), HOST: '127.0.0.1',
           RATE_LIMIT_CHAT_PER_MIN: '300', RATE_LIMIT_MISC_PER_MIN: '600' }, // e2e 全程高频请求，放宽测试实例限流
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
    record('场景5: API 失败显示友好文案（不伪造回复）', /API 配置似乎有问题/.test(String(errShown)), String(errShown).slice(0, 80));
    const hasDetail = await text(`Boolean(document.querySelector('.sys-error-detail')) && Boolean(document.querySelector('.btn-detail-toggle'))`);
    record('场景5: 提供错误详情入口（技术信息不进气泡）', hasDetail === true);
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

    // ---- 场景 9（第二阶段）：消息管理 ----
    const msgMgmt = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const db = await import('/src/storage/db.js');
        const SECRET = 'e2e消息管理测试' + Date.now();
        // 造三条消息：user → sam → dean
        const u = await db.addMessage({ chatId: 'group', speaker: 'user', content: SECRET + '问题', ts: Date.now(), status: 'ok' });
        const s1 = await db.addMessage({ chatId: 'group', speaker: 'sam', content: SECRET + '旧回复A', ts: Date.now() + 1, status: 'ok' });
        // 1) 编辑（仅保存）
        const er = await c.editMessage('group', s1.id, SECRET + '编辑后的回复');
        if (!er.ok) return 'FAIL-edit:' + er.error;
        const after = await db.getMessages('group');
        if (!after.some(m => m.id === s1.id && m.content.includes('编辑后的回复'))) return 'FAIL-edit-persist';
        // 2) 隐藏 → 上下文排除
        await c.setMessageHidden('group', u.id, true);
        const { buildRoundContext } = await import('/src/chat/prompt.js');
        const ctx = await buildRoundContext({ chatId: 'group', trigger: { kind: 'nudge' }, memories: [], recentMessages: await db.getMessages('group') });
        if (ctx.transcript.some(m => (m.content || '').includes(SECRET + '问题'))) return 'FAIL-hidden-in-context';
        await c.setMessageHidden('group', u.id, false);
        // 3) 重新生成：删旧 AI 回复并重跑（mock group-model 返回 第一条/第二条）
        const rr = await c.regenerateFromMessage('group', s1.id);
        if (!rr.ok) return 'FAIL-regen:' + rr.error;
        await new Promise(r => setTimeout(r, 6000));
        const msgs2 = await db.getMessages('group');
        if (msgs2.some(m => m.content === SECRET + '旧回复A')) return 'FAIL-regen-old-kept';
        const hasNew = msgs2.filter(m => m.speaker === 'sam' || m.speaker === 'dean').length;
        // 4) 删除
        const lastAi = [...msgs2].reverse().find(m => m.speaker === 'sam' || m.speaker === 'dean');
        await c.deleteMessageById('group', lastAi.id);
        const msgs3 = await db.getMessages('group');
        if (msgs3.some(m => m.id === lastAi.id)) return 'FAIL-delete';
        return 'OK:' + hasNew;
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    record('场景9: 编辑/隐藏/重新生成/删除消息', String(msgMgmt).startsWith('OK'), String(msgMgmt).slice(0, 60));

    // ---- 场景 10（第二阶段）：私聊记忆隐私 ----
    const privacy = await text(`(async () => {
      try {
        const store = await import('/src/memory/store.js');
        const { buildSystemPrompt } = await import('/src/chat/prompt.js');
        const { loadCanon } = await import('/src/chat/canon.js');
        await loadCanon();
        const { getCanon } = await import('/src/chat/canon.js');
        const SECRET = 'e2e隐私测试' + Date.now();
        const mem = await store.addMemory({ content: SECRET + '：只告诉Sam的秘密', sourceChat: 'sam', importance: 5 });
        const memories = await store.listMemories({});
        const mk = (mode) => buildSystemPrompt({ mode, canon: getCanon(), memories, summary: '', trigger: { kind: 'user' }, allowedSpeakers: mode === 'group' ? ['sam', 'dean'] : [mode] });
        const groupSys = mk('group');
        const samSys = mk('sam');
        const deanSys = mk('dean');
        if (groupSys.includes(SECRET)) return 'LEAK-GROUP';
        if (deanSys.includes(SECRET)) return 'LEAK-DEAN';
        if (!samSys.includes(SECRET)) return 'MISSING-SAM';
        // 手动改为共享 → 群聊可见
        await store.updateMemory(mem.id, { scope: 'shared' });
        const memories2 = await store.listMemories({});
        const groupSys2 = buildSystemPrompt({ mode: 'group', canon: getCanon(), memories: memories2, summary: '', trigger: { kind: 'user' }, allowedSpeakers: ['sam', 'dean'] });
        if (!groupSys2.includes(SECRET)) return 'FAIL-SHARE';
        await store.deleteMemory(mem.id);
        return 'OK';
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    record('场景10: 私聊记忆默认隔离+手动共享', privacy === 'OK', String(privacy).slice(0, 60));

    // ---- 场景 12（补充）：解析兼容性——全名/大写/空消息/截断/单对象/包裹文本 ----
    const parseVariants = await text(`(async () => {
      try {
        const { parseGroupMessages } = await import('/src/chat/parse.js');
        const fancy = parseGroupMessages('[{"speaker":"Sam Winchester","content":"全名回复","emotion":"x"},{"speaker":"DEAN","content":""},{"speaker":"sam","content":"小写回复"}]');
        const trunc = parseGroupMessages('[{"speaker":"sam","content":"截断前内容"},{"speaker":"dean","content":"第二');
        const single = parseGroupMessages('{"speaker":"dean","content":"单对象回复"}');
        const wrapped = parseGroupMessages('好的，如下：\\n[{"speaker":"sam","content":"包裹JSON"}]\\n希望有帮助');
        return JSON.stringify({
          fancy: fancy.length === 2 && fancy[0].speaker === 'sam' && fancy[1].content === '小写回复',
          trunc: trunc.length === 1 && trunc[0].content === '截断前内容',
          single: single[0].content === '单对象回复',
          wrapped: wrapped[0].content === '包裹JSON',
        });
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let pvOk = false;
    let pvDetail = String(parseVariants);
    try {
      const j = JSON.parse(parseVariants);
      pvOk = j.fancy && j.trunc && j.single && j.wrapped;
      pvDetail = `全名映射:${j.fancy} 截断修复:${j.trunc} 单对象:${j.single} 包裹文本:${j.wrapped}`;
    } catch { /* 保持 */ }
    record('场景12: 浏览器内解析兼容全通过', pvOk, pvDetail);

    // ---- 场景 13（补充）：mock 上游走真实控制器的兼容模型 ----
    await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'fancy-speakers', baseUrl: 'http://127.0.0.1:4331/v1' } });
      const c = await import('/src/chat/controller.js');
      const r = await c.sendUserMessage('group', '兼容性测试：Sam 和 dean 都在吗');
      return r.ok ? 'sent' : 'ERR:' + r.error;
    })()`);
    const fancyRound = await until(`(async () => {
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('group');
      const tail = msgs.slice(-4);
      const hasFancy = tail.some(m => m.speaker === 'sam' && m.content === '全名回复');
      const hasLower = tail.some(m => m.speaker === 'sam' && m.content === '小写回复');
      return (hasFancy && hasLower) ? 'ok' : '';
    })()`, 30000);
    record('场景13: 全名/大写发言者经真实 API 链路正确映射', fancyRound === 'ok');
    await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'truncated-json', baseUrl: 'http://127.0.0.1:4331/v1' } });
      const c = await import('/src/chat/controller.js');
      const r = await c.sendUserMessage('group', '截断测试：这条消息足够长不会触发跳过分支');
      return r.ok ? 'sent' : 'ERR:' + r.error;
    })()`);
    const truncRound = await until(`(async () => {
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('group');
      // 两条合法恢复路径：本地截断修复（截断前内容）或 API 修复重试（修好了）
      const ok1 = msgs.some(m => m.speaker === 'sam' && m.content === '截断前内容');
      const ok2 = msgs.some(m => m.speaker === 'sam' && m.content === '修好了');
      return (ok1 || ok2) ? 'ok' : '';
    })()`, 30000);
    record('场景13: 截断 JSON 修复后成功入库', truncRound === 'ok');
    // 恢复 group-model
    await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
      return 'restored';
    })()`);

    // ---- 场景 11（第二阶段）：主动聊天 ----
    await navigate(`${APP}/#/settings/proactive`);
    const proactiveUI = await until(`document.querySelector('#proactive-enabled') ? 'ok' : ''`, 10000);
    record('场景11: 主动聊天设置页可用', proactiveUI === 'ok');
    const autoRound = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const db = await import('/src/storage/db.js');
        const st = await import('/src/settings/state.js');
        // auto-fresh：内容与其他场景不重叠——主动轮的新颖性闸门会拦截与近期历史重复的生成，
        // 复用 group-model 的「第一条/第二条」会被正确判为复读（场景 1 已落库）
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'auto-fresh', baseUrl: 'http://127.0.0.1:4331/v1' } });
        const restoreModel = async () => st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
        const before = (await db.getMessages('group')).length;
        const { triggerAutoNow } = await import('/src/chat/autochat.js');
        triggerAutoNow();
        await new Promise((resolve) => {
          const unsub = c.onControllerEvent((ev) => { if (ev.type === 'round-end' && ev.chatId === 'group') { unsub(); resolve(); } });
          setTimeout(resolve, 25000);
        });
        const after = (await db.getMessages('group')).length;
        const meta = await import('/src/chat/autochat-meta.js');
        const topics = meta.recentAutoTopics();
        await restoreModel();
        return JSON.stringify({ added: after - before, hasTopic: topics.length > 0 });
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let autoOk = false;
    let autoDetail = String(autoRound);
    try {
      const j = JSON.parse(autoRound);
      autoOk = j.added >= 2 && j.hasTopic;
      autoDetail = `新增 ${j.added} 条主动消息，话题已记录`;
    } catch { /* 保持 */ }
    record('场景11: 自动聊天全链路+话题冷却记录', autoOk, autoDetail);

    // ---- 场景 14（专项）：并发调度——快速连发、忙时跳过、顺序完整 ----
    const rapid = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const db = await import('/src/storage/db.js');
        const r1 = await c.sendUserMessage('group', '并发测试第一条消息：今天想聊聊周末安排');
        // 第一轮还在进行中：立即发第二条（应被接受并排队，而不是被丢弃）
        const r2 = await c.sendUserMessage('group', '并发测试第二条消息：顺便说说晚饭吃什么');
        // 忙时主动聊天应被跳过
        const autoBusy = c.requestAutoRound();
        // 等两轮全部结束
        let ends = 0;
        await new Promise((resolve) => {
          const unsub = c.onControllerEvent((ev) => {
            if (ev.type === 'round-end' && ev.chatId === 'group') { ends += 1; if (ends >= 2) { unsub(); resolve(); } }
          });
          setTimeout(resolve, 30000);
        });
        const msgs = await db.getMessages('group');
        const tail = msgs.filter(m => m.content.includes('并发测试'));
        const aiAfter = msgs.filter(m => (m.speaker === 'sam') && m.ts > Date.now() - 60000).length;
        // 顺序校验：整个会话 seqNum 严格递增
        let mono = true;
        for (let i = 1; i < msgs.length; i++) if ((msgs[i].seqNum || 0) <= (msgs[i-1].seqNum || 0)) mono = false;
        return JSON.stringify({ r1: r1.ok, r2: r2.ok, autoBusy: autoBusy.ok === false, userMsgs: tail.length, aiAfter, mono });
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let rapOk = false;
    let rapDetail = String(rapid);
    try {
      const j = JSON.parse(rapid);
      rapOk = j.r1 && j.r2 && j.autoBusy === true && j.userMsgs === 2 && j.aiAfter >= 2 && j.mono;
      rapDetail = `两条都被处理:${j.r2} 忙时auto跳过:${j.autoBusy} seqNum单调:${j.mono}`;
    } catch { /* 保持 */ }
    record('场景14: 快速连发排队执行+忙时跳过+顺序单调', rapOk, rapDetail);

    // ---- 场景 15（专项）：过期请求让位 + 诊断日志 ----
    await text(`(async () => {
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'two-slow', baseUrl: 'http://127.0.0.1:4331/v1' } });
      return 'ok';
    })()`);
    const stale = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const db = await import('/src/storage/db.js');
        const beforeSecond = (await db.getMessages('group')).filter(m => m.content.includes('调度测试次条消息')).length;
        c.requestAutoRound();
        // 等首条揭示落库（内容含 调度测试首条消息）
        const t0 = Date.now();
        let firstSeen = false;
        while (Date.now() - t0 < 20000) {
          const msgs = await db.getMessages('group');
          if (msgs.filter(m => m.content.includes('调度测试首条消息')).length > beforeSecond) { firstSeen = true; break; }
          await new Promise(r => setTimeout(r, 50));
        }
        if (!firstSeen) {
          const { getDiagnostics } = await import('/src/chat/controller.js');
          const ds = getDiagnostics().slice(0, 3).map(d => d.kind + ':' + d.result);
          const tail = (await db.getMessages('group')).slice(-2).map(m => m.speaker + ':' + m.content.slice(0, 10));
          return 'FAIL-no-first diag=[' + ds.join(',') + '] tail=' + tail.join('|');
        }
        // 立刻插入用户消息 → auto 第二条应被放弃（让位），用户轮排队执行
        await c.sendUserMessage('group', '过期让位测试：我刚插了一句话');
        await new Promise((resolve) => {
          const unsub = c.onControllerEvent((ev) => { if (ev.type === 'round-end' && ev.chatId === 'group') { unsub(); resolve(); } });
          setTimeout(resolve, 30000);
        });
        await new Promise(r => setTimeout(r, 500));
        const after = await db.getMessages('group');
        const secondCount = after.filter(m => m.content.includes('调度测试次条消息')).length;
        const userHandled = after.some(m => m.speaker === 'user' && m.content.includes('过期让位测试'));
        const { getDiagnostics } = await import('/src/chat/controller.js');
        const diags = getDiagnostics();
        const hasSuperseded = diags.some(d => d.result === 'superseded');
        const diagFields = diags.length > 0 && diags[0].conversationId && diags[0].turnId && Array.isArray(diags[0].memoryIds);
        return JSON.stringify({ secondKept: secondCount > beforeSecond, userHandled, hasSuperseded, diagFields, diagCount: diags.length });
      } catch (e) { return 'ERR:' + e.message; } finally {
        const st = await import('/src/settings/state.js');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
      }
    })()`);
    let staleOk = false;
    let staleDetail = String(stale);
    try {
      const j = JSON.parse(stale);
      staleOk = j.secondKept === false && j.userHandled === true && j.hasSuperseded === true && j.diagFields === true;
      staleDetail = `次条被放弃:${!j.secondKept} 用户消息被处理:${j.userHandled} 诊断标记superseded:${j.hasSuperseded} 诊断字段完整:${j.diagFields}`;
    } catch { /* 保持 */ }
    record('场景15: 用户插话时旧轮让位+诊断日志完整', staleOk, staleDetail);

    // ---- 场景 16（模块）：@ 提及 + 引用 + 旁观 ----
    const modTests = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const db = await import('/src/storage/db.js');
        const st = await import('/src/settings/state.js');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
        // 造一条 Sam 的消息用于引用
        const seed = await db.addMessage({ chatId: 'group', speaker: 'sam', content: '今晚想吃什么？', ts: Date.now(), status: 'ok' });
        // 1) 引用 Sam 的消息 + @Dean
        // 等群聊完全静默（前面的场景可能有排队轮残留）
        for (let i = 0; i < 60; i++) {
          const info = c._debugInfo();
          if (!info.pending.includes('group')) break;
          await new Promise(r => setTimeout(r, 500));
        }
        const r1 = await c.sendUserMessage('group', '我觉得意大利面不错', { mentions: ['dean'], quote: { messageId: seed.id, speaker: 'sam', content: seed.content, ts: seed.ts } });
        const u1 = r1.message;
        const out = { quotePersisted: Boolean(u1.meta?.quote?.messageId === seed.id), mentionsPersisted: JSON.stringify(u1.meta?.mentions) === '["dean"]' };
        // 等这轮结束（以诊断里出现 dean 路由为准，避免误吃前一轮的 round-end）
        const t0 = Date.now();
        while (Date.now() - t0 < 30000) {
          const found = (await import('/src/chat/controller.js')).getDiagnostics().find(x => x.routing && Array.isArray(x.routing.mentions) && x.routing.mentions.includes('dean'));
          if (found && found.startedAt > Date.now() - 30000) break;
          await new Promise(r => setTimeout(r, 400));
        }
        // 2) 路由验证：诊断里 routedBy / allowedSpeakers
        const diags = (await import('/src/chat/controller.js')).getDiagnostics();
        const d = diags.find((x) => x.routing && Array.isArray(x.routing.mentions) && x.routing.mentions.includes('dean')) || diags[0];
        out.routingOk = Boolean(d && d.routing && d.routing.mentions.includes('dean') && d.routing.quoteSpeaker === 'sam');
        out.speakers = d ? d.speakers : [];
        out.debug = diags.slice(0, 8).map(x => (x.kind) + '/' + (x.result) + '/' + JSON.stringify(x.routing)).join(' ; ');
        // 3) 删除原消息后引用卡片应显示「原消息已删除」而非报错
        await c.deleteMessageById('group', seed.id);
        const stillOk = (await db.getMessages('group')).some(m => m.meta?.quote?.messageId === seed.id);
        out.quoteSurvivesDelete = stillOk;
        // 4) 自然语言触发旁观会话
        const sess = await import('/src/chat/autochat-session.js');
        sess.wireSessionEvents(() => {});
        await c.sendUserMessage('group', '你们俩聊会儿，我先旁观');
        out.sessionStarted = sess.isSessionActive() === true;
        sess.stopSession();
        out.sessionStopped = sess.isSessionActive() === false;
        return JSON.stringify(out);
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let modOk = false;
    let modDetail = String(modTests);
    try {
      const j = JSON.parse(modTests);
      modOk = j.quotePersisted && j.mentionsPersisted && j.routingOk && j.quoteSurvivesDelete && j.sessionStarted && j.sessionStopped;
      modDetail = '引用落库:' + j.quotePersisted + ' @落库:' + j.mentionsPersisted + ' 路由:' + j.routingOk + ' 删原消息引用仍在:' + j.quoteSurvivesDelete + ' 旁观:' + (j.sessionStarted && j.sessionStopped) + ' DEBUG:' + (j.debug || '');
    } catch { /* 保持 */ }
    record('场景16: @/引用/旁观 全链路', modOk, modDetail);

    // UI 层：@ 菜单与引用预览条
    await navigate(`${APP}/#/chat/group`);
    const hasMentionUI = await until(`document.querySelector('.mention-menu, .quote-bar, .composer-input') ? 'ok' : ''`, 8000);
    await text(`(() => {
      const ta = document.querySelector('.composer-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '@');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'typed';
    })()`);
    const menuShown = await until(`document.querySelector('.mention-menu') ? 'shown' : ''`, 6000);
    record('UI: 输入 @ 弹出成员菜单', menuShown === 'shown');
    const menuRows = await text(`document.querySelectorAll('.mention-menu .mention-row').length`);
    record('UI: 菜单含 Sam/Dean/所有人', Number(menuRows) === 3, `行数=${menuRows}`);
    const pickDean = await text(`(() => {
      const rows = [...document.querySelectorAll('.mention-menu .mention-row')];
      const dean = rows.find(r => r.textContent.includes('Dean'));
      if (dean) { dean.click(); return 'picked'; }
      return 'no-dean';
    })()`);
    const mentionInserted = await text(`(document.querySelector('.composer-input').value || '').includes('@Dean')`);
    record('UI: 选择后插入 @Dean 标记', pickDean === 'picked' && mentionInserted === true);
    // 引用预览条：点开消息菜单 → 引用回复
    const quoteFlow = await text(`(async () => {
      // 等无进行中的轮次（typing 行消失）
      for (let i = 0; i < 40; i++) {
        if (!document.querySelector('.typing-row')) break;
        await new Promise(r => setTimeout(r, 500));
      }
      const bubbles = [...document.querySelectorAll('.msg-row:not(.system) .bubble')]
        .filter(b => b.textContent.trim() && !b.closest('.typing-row'));
      if (!bubbles.length) return 'no-bubbles';
      bubbles[bubbles.length - 1].click();
      await new Promise(r => setTimeout(r, 400));
      const items = [...document.querySelectorAll('.action-sheet .sheet-item')];
      const quoteBtn = items.find(b => b.textContent.includes('引用回复'));
      if (!quoteBtn) return 'no-quote-btn:' + items.map(i => i.textContent.trim()).join('/');
      quoteBtn.click();
      await new Promise(r => setTimeout(r, 400));
      return document.querySelector('.quote-bar') ? 'bar-shown' : 'no-bar';
    })()`);
    record('UI: 引用回复显示预览条', quoteFlow === 'bar-shown', String(quoteFlow));

    // ---- 场景 17（UI 专项）：引用卡片真内容 + 弹窗定位 + 图标 + 重复幂等 ----
    const uiFix = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const db = await import('/src/storage/db.js');
        const st = await import('/src/settings/state.js');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'echo-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
        // 造引用消息（真实渲染路径）
        const seed = await db.addMessage({ chatId: 'sam', speaker: 'sam', content: '被引用的原话内容ABC', ts: Date.now(), status: 'ok' });
        await c.sendUserMessage('sam', '引用测试消息：这是一条足够长的消息不会触发跳过', { quote: { messageId: seed.id, speaker: 'sam', content: seed.content, ts: seed.ts } });
        return 'sent';
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    await navigate(`${APP}/#/chat/sam`);
    await sleep(800);
    const quoteCard = await until(`(document.querySelector('.quote-card')?.textContent || '').includes('原话内容ABC') ? 'ok' : document.querySelector('.quote-card')?.textContent || 'no-card'`, 12000);
    record('场景17: 引用卡片显示真实内容（非[object Promise]）', quoteCard === 'ok', String(quoteCard).slice(0, 40));
    // 点击引用 → 气泡高亮类挂到 .bubble 上
    const hlCheck = await text(`(async () => {
      const card = document.querySelector('.quote-card');
      if (!card) return 'no-card';
      card.click();
      await new Promise(r => setTimeout(r, 600));
      const hl = document.querySelector('.flash-highlight');
      return hl ? (hl.classList.contains('bubble') || hl.tagName === 'DIV' ? hl.className : 'unknown') : 'no-highlight';
    })()`);
    record('场景17: 点击引用整条气泡高亮', String(hlCheck).includes('bubble'), String(hlCheck).slice(0, 40));
    // 弹窗在输入行上方且全宽（不被挤到左侧）
    await text(`(() => {
      const ta = document.querySelector('.composer-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '@');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'typed';
    })()`);
    const menuPos = await until(`(async () => {
      const menu = document.querySelector('.mention-menu');
      if (!menu) return '';
      const r = menu.getBoundingClientRect();
      const input = document.querySelector('.composer-input').getBoundingClientRect();
      const vw = window.innerWidth;
      return JSON.stringify({ w: Math.round(r.width), left: Math.round(r.left), above: r.bottom <= input.top + 4, inView: r.left >= 0 && r.right <= vw });
    })()`, 8000);
    let menuOk = false;
    let menuDetail = String(menuPos);
    try {
      const j = JSON.parse(menuPos);
      menuOk = j.above && j.inView && j.w > 200;
      menuDetail = `宽${j.w} 在输入上方:${j.above} 视口内:${j.inView}`;
    } catch { /* 保持 */ }
    record('场景17: @菜单在输入行上方且不越界', menuOk, menuDetail);
    // 同轮重复幂等：mock 返回重复条目只落一条
    const dupTest = await text(`(async () => {
      const st = await import('/src/settings/state.js');
      const c = await import('/src/chat/controller.js');
      const db = await import('/src/storage/db.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'dup-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
      await c.sendUserMessage('group', '重复幂等测试：这句话足够长不会触发跳过');
      await new Promise(res => { const u = c.onControllerEvent(e => { if (e.type === 'round-end' && e.chatId === 'group') { u(); res(); } }); setTimeout(res, 25000); });
      const msgs = (await db.getMessages('group')).filter(m => m.speaker === 'dean' && m.content === '完全相同的重复消息');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
      return msgs.length + '|ok';
    })()`);
    record('场景17: 同轮重复条目幂等（只落一条）', String(dupTest).startsWith('1|'), '结果=' + String(dupTest).slice(0, 80));
    // 图标无 Emoji（功能性按钮）
    const iconCheck = await text(`(() => {
      const btns = [...document.querySelectorAll('.hdr-btn, .icon-btn')];
      const emojiRe = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/u;
      const bad = btns.filter(b => emojiRe.test(b.textContent));
      return JSON.stringify({ total: btns.length, bad: bad.length, sample: bad.slice(0,2).map(b => b.textContent.trim().slice(0,10)) });
    })()`);
    let iconOk = false;
    try { const j = JSON.parse(iconCheck); iconOk = j.bad === 0; } catch { /* */ }
    record('场景17: 功能按钮无 Emoji 图标', iconOk, String(iconCheck).slice(0, 60));

    // ---- 场景 18（表达黑名单）：添加→注入→违规重试→CRUD→持久化 ----
    const bl = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const st = await import('/src/settings/state.js');
        const db = await import('/src/storage/db.js');
        const store = await import('/src/blacklist/store.js');
        const check = await import('/src/blacklist/check.js');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'bl-violate', baseUrl: 'http://127.0.0.1:4331/v1' } });
        // 1) 从消息添加（模拟部分文本编辑：只拉黑一句话）
        const rule = await store.addRule({ content: '这账我得跟你算算', type: 'exact', scope: 'global', sourceMessageId: 'test-msg' });
        const rules = await store.getActiveRules();
        if (!rules.length) return 'FAIL-add';
        // 2) 下一次生成：提示词注入 + 违规重试
        await c.sendUserMessage('group', '黑名单测试：这句话足够长不会触发跳过分支');
        await new Promise(res => { const u = c.onControllerEvent(e => { if (e.type === 'round-end' && e.chatId === 'group') { u(); res(); } }); setTimeout(res, 30000); });
        const msgs = await db.getMessages('group');
        const hasClean = msgs.some(m => m.speaker === 'dean' && m.content === '换过的干净说法');
        const hasViolating = msgs.some(m => m.speaker === 'dean' && m.content.includes('这账我得跟你算算'));
        // 3) 诊断记录
        const diag = c.getDiagnostics().find(d => d.blacklistRules !== undefined);
        const diagOk = diag ? (diag.blacklistRules >= 1 && diag.blacklistViolations >= 1 && diag.blacklistRetried === true) : false;
        // 4) 停用后立即解除（提示词不再注入）
        await store.updateRule(rule.id, { enabled: false });
        const activeAfter = await store.getActiveRules();
        // 5) 编辑 + 删除
        await store.updateRule(rule.id, { content: '改过的规则', enabled: true });
        const edited = (await store.listRules({})).find(r => r.id === rule.id);
        await store.deleteRule(rule.id);
        const afterDel = (await store.listRules({})).filter(r => r.id === rule.id).length;
        return JSON.stringify({ hasClean, hasViolating, diagOk, activeAfterDisabled: activeAfter.length === 0, editedContent: edited?.content, afterDel });
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let blOk = false;
    let blDetail = String(bl);
    try {
      const j = JSON.parse(bl);
      blOk = j.hasClean === true && j.hasViolating === false && j.diagOk === true && j.activeAfterDisabled === true && j.editedContent === '改过的规则' && j.afterDel === 0;
      blDetail = '违规重试出干净内容:' + j.hasClean + ' 违禁未落库:' + !j.hasViolating + ' 诊断(规则+违规+重试):' + j.diagOk + ' 停用即解除:' + j.activeAfterDisabled + ' 编辑:' + j.editedContent + ' 删除:' + j.afterDel;
    } catch { /* 保持 */ }
    record('场景18: 黑名单全链路（注入/重试/CRUD/即时生效）', blOk, blDetail);
    // 刷新后持久化
    await navigate(`${APP}/#/blacklist`);
    await sleep(600);
    const blPersist = await text(`(async () => {
      const store = await import('/src/blacklist/store.js');
      const r1 = await store.addRule({ content: '持久化测试规则', type: 'habit', scope: 'sam' });
      return r1.id;
    })()`);
    await navigate(`${APP}/#/home`);
    await sleep(400);
    await navigate(`${APP}/#/blacklist`);
    await sleep(600);
    const blAfter = await text(`(async () => {
      const store = await import('/src/blacklist/store.js');
      const rows = await store.listRules({});
      return JSON.stringify({ found: rows.some(r => r.content === '持久化测试规则'), total: rows.length });
    })()`);
    let blpOk = false;
    try { const j = JSON.parse(blAfter); blpOk = j.found; } catch { /* */ }
    record('场景18: 刷新后规则持久化', blpOk, String(blAfter).slice(0, 40));
    // 清理
    await text(`(async () => {
      const store = await import('/src/blacklist/store.js');
      const rows = await store.listRules({});
      for (const r of rows) await store.deleteRule(r.id);
      const st = await import('/src/settings/state.js');
      await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
      return 'cleaned';
    })()`);
    // UI：消息菜单含「加入表达黑名单」
    await navigate(`${APP}/#/chat/group`);
    await sleep(600);
    const menuHasBL = await text(`(async () => {
      const bubbles = [...document.querySelectorAll('.msg-row:not(.system) .bubble')].filter(b => b.textContent.trim() && !b.closest('.typing-row'));
      if (!bubbles.length) return 'no-bubbles';
      bubbles[bubbles.length - 1].click();
      await new Promise(r => setTimeout(r, 400));
      const items = [...document.querySelectorAll('.action-sheet .sheet-item')];
      const btn = items.find(b => b.textContent.includes('加入表达黑名单'));
      if (!btn) return 'no-btn';
      btn.click();
      await new Promise(r => setTimeout(r, 400));
      const modal = document.querySelector('.modal-box');
      const ta = modal?.querySelector('textarea');
      return modal && ta ? (ta.value.length > 0 ? 'prefilled' : 'empty-ta') : 'no-modal';
    })()`);
    record('场景18: 消息菜单→黑名单弹窗预填内容', menuHasBL === 'prefilled', String(menuHasBL).slice(0, 30));

    // ---- 场景 19（紧急）：极端重复消息防护 ----
    await navigate(`${APP}/#/chat/dean`);
    await sleep(500);
    const floodGroup = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const st = await import('/src/settings/state.js');
        const db = await import('/src/storage/db.js');
        // 群聊：6条完全相同
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'flood-dup', baseUrl: 'http://127.0.0.1:4331/v1' } });
        await navigate2group();
        await c.sendUserMessage('group', '洪泛测试：这句话足够长不会触发跳过分支的哦');
        await new Promise(res => { const u = c.onControllerEvent(e => { if (e.type === 'round-end' && e.chatId === 'group') { u(); res(); } }); setTimeout(res, 30000); });
        const gMsgs = (await db.getMessages('group')).filter(m => m.speaker === 'dean' && m.content === '没生气，就是不想你小小年纪就学我这套');
        // 私聊：流式 ||| 重复
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'flood-priv', baseUrl: 'http://127.0.0.1:4331/v1' } });
        await c.sendUserMessage('dean', '洪泛私聊测试消息');
        await new Promise(res => { const u = c.onControllerEvent(e => { if (e.type === 'round-end' && e.chatId === 'dean') { u(); res(); } }); setTimeout(res, 30000); });
        const dMsgs = (await db.getMessages('dean')).filter(m => m.speaker === 'dean' && m.content === '重复内容');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
        return JSON.stringify({ group: gMsgs.length, priv: dMsgs.length });
      } catch (e) { return 'ERR:' + e.message; }
      async function navigate2group() { /* 在 text() 上下文中无法导航，直接用模块 */ }
    })()`);
    let floodOk = false;
    let floodDetail = String(floodGroup);
    try {
      const j = JSON.parse(floodGroup);
      floodOk = j.group === 1 && j.priv === 1;
      floodDetail = '群聊6条完全相同→落库' + j.group + '条 | 私聊|||重复→落库' + j.priv + '条';
    } catch { /* */ }
    record('场景19: 极端重复防护（6条相同/|||洪泛）', floodOk, floodDetail);

    // 用户连发相同消息不受影响
    const sameSend = await text(`(async () => {
      const c = await import('/src/chat/controller.js');
      const db = await import('/src/storage/db.js');
      const r1 = await c.sendUserMessage('sam', '相同消息测试');
      const r2 = await c.sendUserMessage('sam', '相同消息测试');
      await new Promise(res => { let n=0; const u = c.onControllerEvent(e => { if (e.type==='round-end'&&e.chatId==='sam'){n++;if(n>=2){u();res();}} }); setTimeout(res,40000); });
      const msgs = (await db.getMessages('sam')).filter(m => m.speaker === 'user' && m.content === '相同消息测试');
      return String(msgs.length);
    })()`);
    record('场景19: 用户连发相同消息不受幂等影响', sameSend === '2', '落库=' + sameSend + '条（应为2）');

    // ---- 场景 20（旁观模式真实性与跨轮防重复）----
    // mock repeat-old 模型 = 复读机：每次主动轮都返回同一段「啤酒/肋排/牛奶」对话
    // 第一次旁观 → 正常落库；第二次旁观 → 新颖性闸门应拦截（换词复读检测 + 静默提示）
    await navigate(`${APP}/#/chat/group`);
    await sleep(400);
    const bystander = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const st = await import('/src/settings/state.js');
        const db = await import('/src/storage/db.js');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'repeat-old', baseUrl: 'http://127.0.0.1:4331/v1' } });
        const waitRound = () => new Promise(res => { const u = c.onControllerEvent(e => { if (e.type === 'round-end' && e.chatId === 'group') { u(); res(e); } }); setTimeout(() => res(null), 30000); });
        // 第一次旁观
        c.requestAutoRound();
        const r1 = await waitRound();
        const firstCount = (await db.getMessages('group')).filter(m => m.speaker === 'dean' && m.content.includes('肋排腌上了')).length;
        // 第二次旁观（模拟几小时后再次旁观：历史还在 48h 窗口内）
        c.requestAutoRound();
        const r2 = await waitRound();
        const afterMsgs = await db.getMessages('group');
        const secondCount = afterMsgs.filter(m => m.speaker === 'dean' && m.content.includes('肋排腌上了')).length;
        const silenceHint = afterMsgs.filter(m => m.speaker === 'system' && /太像了|安静/.test(m.content || '')).length;
        const diag = c.getDiagnostics().filter(d => d.kind === 'auto').slice(0, 2).map(d => d.result + '/' + (d.noveltyFirst || '-'));
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
        return JSON.stringify({ firstCount, secondCount, silenceHint, diag, r1ok: Boolean(r1 && r1.ok), r2skipped: Boolean(r2 && r2.skipped) });
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let byOk = false;
    let byDetail = String(bystander);
    try {
      const j = JSON.parse(bystander);
      byOk = j.firstCount === 1 && j.secondCount === 1 && j.silenceHint >= 1;
      byDetail = '首次旁观落库' + j.firstCount + '条 | 第二次旁观后仍' + j.secondCount + '条 | 静默提示' + j.silenceHint + '条 | diag=' + JSON.stringify(j.diag);
    } catch { /* */ }
    record('场景20: 旁观复读拦截（第二次同话题旁观不重复落库）', byOk, byDetail);

    // 快速连发 5 条：串行调度 + 无重复消息（验收场景：多次快速点击发送）
    const dupfixRapid = await text(`(async () => {
      try {
        const c = await import('/src/chat/controller.js');
        const st = await import('/src/settings/state.js');
        const db = await import('/src/storage/db.js');
        await st.saveSettings({ apiPrefs: { provider: 'openai', model: 'group-model', baseUrl: 'http://127.0.0.1:4331/v1' } });
        let rounds = 0;
        const u = c.onControllerEvent(e => { if (e.type === 'round-end' && e.chatId === 'group') rounds++; });
        const t0 = Date.now() - 1000;
        for (let i = 1; i <= 20; i++) await c.sendUserMessage('group', '快速连发第' + i + '条测试消息');
        while (rounds < 2 && Date.now() - t0 < 90000) await new Promise(r => setTimeout(r, 400));
        u();
        const msgs = (await db.getMessages('group')).filter(m => m.speaker === 'user' && m.ts >= t0 && /快速连发第/.test(m.content));
        const aiMsgs = (await db.getMessages('group')).filter(m => (m.speaker === 'sam' || m.speaker === 'dean') && m.ts >= t0 && (/第一条/.test(m.content) || /第二条/.test(m.content)));
        const counts = {};
        for (const m of aiMsgs) counts[m.speaker + ':' + m.content] = (counts[m.speaker + ':' + m.content] || 0) + 1;
        const dups = Object.entries(counts).filter(([, n]) => n > 1);
        return JSON.stringify({ userMsgs: msgs.length, rounds, aiTotal: aiMsgs.length, dups: dups.length, sample: dups.slice(0, 2).map(([k, n]) => k + 'x' + n) });
      } catch (e) { return 'ERR:' + e.message; }
    })()`);
    let dupfixRapOk = false;
    let dupfixRapDetail = String(dupfixRapid);
    try {
      const j = JSON.parse(dupfixRapid);
      dupfixRapOk = j.userMsgs === 20 && j.rounds >= 2 && j.rounds <= 6 && j.dups === 0;
      dupfixRapDetail = '用户' + j.userMsgs + '条→AI轮' + j.rounds + '轮 | 落库AI' + j.aiTotal + '条 | 重复' + j.dups + '组' + (j.sample && j.sample.length ? ' ' + j.sample.join(',') : '');
    } catch { /* */ }
    record('场景20: 连发20条合并为少数轮次且无重复落库', dupfixRapOk, dupfixRapDetail);

    // 前端版本戳（排查线上旧缓存问题的锚点）
    const dupfixVer = await text(`(async () => {
      const cfg = await import('/src/config.js');
      return typeof cfg.APP_VERSION === 'string' && cfg.APP_VERSION.length >= 8 ? cfg.APP_VERSION : '';
    })()`);
    record('场景20: 前端版本号可查（APP_VERSION=' + (dupfixVer || '缺失') + '）', Boolean(dupfixVer));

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
