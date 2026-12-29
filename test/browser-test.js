// 浏览器端到端测试：通过 CDP 驱动 headless Edge/Chrome
// 用真实浏览器验证：模块加载、IndexedDB、路由、聊天渲染、皮肤切换，并输出截图。
// 运行：node test/browser-test.js [edge/chrome 可执行文件路径]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const APP = process.env.APP_URL || 'http://127.0.0.1:4320';
const DEBUG_PORT = Number(process.env.CDP_PORT || 4322);
const SHOT_DIR = process.env.SHOT_DIR || '/tmp/wf-shots';

const CANDIDATES = [
  process.argv[2],
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

function findBrowser() {
  for (const p of CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('找不到 Chromium 系浏览器（Edge/Chrome）');
}

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function main() {
  // Node 22 自带 WebSocket
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        this.events.push(msg);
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

async function waitFor(page, sendS, expr, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await sendS('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.value) return r.result.value;
    await sleep(300);
  }
  const body = await sendS('Runtime.evaluate', { expression: 'document.body.innerText.slice(0, 300)', returnByValue: true });
  throw new Error(`等待超时: ${expr}；页面内容: ${body.result?.value}`);
}

async function main2() {
  const bin = findBrowser();
  console.log(`使用浏览器: ${bin}`);
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  // 自起应用服务器（若 APP_URL 未指向外部实例）
  let appServer = null;
  if (!process.env.APP_URL) {
    appServer = spawn('node', ['server/server.js'], {
      env: { ...process.env, OPENAI_API_KEY: 'browser-test-key', PORT: '4320', HOST: '127.0.0.1', KEYS_FILE: '/tmp/wf-keys-browser.json' },
      stdio: 'ignore',
    });
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`${APP}/api/health`)).ok) break; } catch { /* 等待 */ }
      await sleep(200);
    }
  }

  const browser = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=/tmp/wf-cdp-${Date.now()}`,
    'about:blank',
  ], { stdio: 'ignore' });

  try {
    let ver = null;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
        if (r.ok) { ver = await r.json(); break; }
      } catch { /* 等待 */ }
      await sleep(200);
    }
    if (!ver) throw new Error('CDP 端口未就绪');
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP WebSocket 连接失败')); });
    const cdp = new CDP(ws);

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sendS = (method, params) => cdp.send(method, params, sessionId);
    await sendS('Page.enable');
    await sendS('Runtime.enable');
    // 手机视口
    await sendS('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });

    const navigate = async (url) => {
      await sendS('Page.navigate', { url });
      await sleep(700);
    };
    const text = async (expr) => {
      const r = await sendS('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error(`页面执行出错: ${JSON.stringify(r.exceptionDetails).slice(0, 300)} :: ${expr.slice(0, 120)}`);
      }
      return r.result?.value;
    };
    // 轮询直到表达式返回真值
    const until = async (expr, timeoutMs = 15000) => {
      const t0 = Date.now();
      for (;;) {
        const v = await text(expr);
        if (v) return v;
        if (Date.now() - t0 > timeoutMs) return v;
        await sleep(300);
      }
    };
    const shot = async (name) => {
      const r = await sendS('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(`${SHOT_DIR}/${name}.png`, Buffer.from(r.data, 'base64'));
      return `${SHOT_DIR}/${name}.png`;
    };

    // ---- 1. 浏览器内自检 ----
    await navigate(`${APP}/?selftest=1`);
    const selfOut = await waitFor(pageNull, sendS, `document.querySelector('#selftest-output')?.textContent || ''`);
    record('浏览器自检全部通过', /ALL OK/.test(selfOut), selfOut.split('\n')[0]);
    console.log(selfOut);

    // ---- 2. 首页渲染（默认皮肤） ----
    await navigate(`${APP}/#/home`);
    const itemCount = await text(`document.querySelectorAll('.chat-item').length`);
    record('首页显示三个聊天入口', itemCount === 3, `数量=${itemCount}`);
    const titles = await text(`[...document.querySelectorAll('.ci-name')].map(e=>e.textContent).join('|')`);
    record('入口标题正确', /Winchester Family/.test(titles) && /Sam Winchester/.test(titles) && /Dean Winchester/.test(titles), titles);
    await shot('01-home-classic');

    // ---- 3. 种子消息 + 聊天视图渲染 ----
    await navigate(`${APP}/#/home`);
    const seedResult = await text(`(async () => {
      try {
        const db = await import('/src/storage/db.js');
        let t = Date.now();
        for (const [chat, sp, c] of [
          ['group','user','爸比们我放学啦'],
          ['group','sam','接到她了，正往家开。'],
          ['group','dean','后排放了派，一人一块，剩下的归我😌'],
          ['group','user','Dean！那是我的那份！'],
          ['sam','user','Sam，数学考砸了…别告诉Dean'],
          ['sam','sam','先别急着下结论，晚上我们一起看看卷子。'],
          ['dean','user','今晚吃什么？'],
          ['dean','dean','burger。还能是什么。|||再点个派。'],
        ]) {
          await db.addMessage({ chatId: chat, speaker: sp, content: c, ts: ++t, status: 'ok' });
        }
        return 'seeded';
      } catch (e) { return 'SEED-ERROR: ' + e.message; }
    })()`);
    if (!/seeded$/.test(String(seedResult))) {
      record('种子消息写入', false, String(seedResult));
    } else {
      record('种子消息写入', true);
      await navigate(`${APP}/#/chat/group`);
      const groupBubbles = await until(`document.querySelectorAll('.msg-row:not(.system)').length >= 4 ? document.querySelectorAll('.msg-row').length : ''`);
      record('群聊渲染消息与系统提示', Number(groupBubbles) >= 4, `行数=${groupBubbles}`);
      const senderLabels = await text(`[...document.querySelectorAll('.msg-sender')].map(e=>e.textContent).join(',')`);
      record('群聊区分发言人', senderLabels.includes('Sam') && senderLabels.includes('Dean'), senderLabels);
      await shot('02-chat-group-classic');
      await navigate(`${APP}/#/chat/sam`);
      const samOnly = await until(`document.querySelectorAll('.msg-row:not(.system)').length >= 2 ? [...document.querySelectorAll('.bubble')].map(e=>e.textContent).join('|') : ''`);
      record('Sam 私聊不混入群聊消息', samOnly.includes('数学考砸了') && !samOnly.includes('后排放了派'), samOnly.slice(0, 60));
      await shot('03-chat-sam-classic');

      // ---- 4. 皮肤切换不影响数据 ----
      for (const skin of ['retro', 'minimal', 'classic-ios', 'wechat']) {
        await navigate(`${APP}/?skin=${skin}&x=${Date.now()}#/chat/group`);
        await until(`document.body.classList.contains('skin-${skin}') && document.querySelectorAll('.msg-row:not(.system)').length >= 4 ? 'ok' : ''`, 10000);
        const n = await text(`document.querySelectorAll('.msg-row').length`);
        record(`皮肤 ${skin} 下消息保留`, Number(n) >= 4, `行数=${n}`);
        await shot(`04-chat-group-${skin}`);
      }
    }

    // ---- 5. 设置页 ----
    await navigate(`${APP}/#/settings`);
    const settingsItems = await text(`document.querySelectorAll('.settings-item').length`);
    record('设置页九个入口（含表达黑名单）', Number(settingsItems) === 9, `数量=${settingsItems}`);
    await navigate(`${APP}/#/settings/api`);
    const backendOk = await until(`document.querySelector('.backend-status')?.classList.contains('ok') ? 'ok' : ''`, 12000);
    record('API 设置显示后端连接状态（绿色）', backendOk === 'ok');
    const hasProvider = await text(`document.querySelectorAll('.type-card').length`);
    record('API 设置显示服务商卡片（含智谱/DeepSeek）', Number(hasProvider) >= 5, `卡片=${hasProvider}`);
    const deepseekCard = await text(`[...document.querySelectorAll('.type-card .type-desc')].some(e => e.textContent.includes('deepseek-chat'))`);
    record('API 设置包含 DeepSeek 卡片', deepseekCard === true);
    const zhipuCard = await text(`[...document.querySelectorAll('.type-card .type-desc')].some(e => e.textContent.includes('glm-4.6'))`);
    record('API 设置包含 GLM 模型提示', zhipuCard === true);
    // 网页端保存 Key 的 UI 流程（选中 gemini → 粘贴 → 保存 → 状态刷新）
    const hasKeyInput = await text(`Boolean(document.querySelector('.api-key-input'))`);
    record('API 设置提供网页填 Key 输入框', hasKeyInput === true);
    const hasTokenInput = await text(`Boolean(document.querySelector('.access-token-input'))`);
    record('API 设置提供访问令牌输入框', hasTokenInput === true);
    await text(`(() => {
      const gemini = [...document.querySelectorAll('.type-card')].find(c => c.textContent.includes('Gemini'));
      gemini && gemini.click();
      const input = document.querySelector('.api-key-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'browser-ui-saved-key-1234567890');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'typed';
    })()`);
    await text(`[...document.querySelectorAll('.key-row .btn')].find(b => b.textContent.includes('保存 Key')).click(); 'clicked'`);
    const keySaved = await until(`document.querySelector('.key-row + .test-result')?.textContent.includes('已保存')
      || [...document.querySelectorAll('.test-result')].some(e => e.textContent.includes('已保存')) ? 'saved' : ''`, 15000);
    record('网页保存 Key：提示已保存', keySaved === 'saved');
    const geminiBadge = await until(`[...document.querySelectorAll('.type-card')].find(c => c.textContent.includes('Gemini'))?.querySelector('.badge-ok') ? 'ok' : ''`, 10000);
    record('网页保存 Key：Gemini 卡片变已配置', geminiBadge === 'ok');
    // 点选服务商卡片立即持久化（不需要点底部保存）
    const cpBefore = await text(`document.querySelector('.current-provider')?.textContent || ''`);
    record('API 设置显示「当前服务商」状态行', cpBefore.includes('当前用于聊天的服务商'), cpBefore.trim());
    await text(`document.querySelector('.type-card[data-provider="openai"]')?.click(); 'clicked'`);
    const switched = await until(`document.querySelector('.type-card.selected')?.dataset.provider || ''`, 8000);
    record('点选服务商卡片立即生效', switched === 'openai', `选中=${switched}`);
    const cpAfter = await until(`(document.querySelector('.current-provider')?.textContent || '').includes('OpenAI') ? 'ok' : ''`, 8000);
    record('切换后状态行同步更新', cpAfter === 'ok');
    await navigate(`${APP}/#/settings/api`);
    const afterReload = await until(`document.querySelector('.type-card.selected')?.dataset.provider === 'openai' ? 'openai' : ''`, 10000);
    record('刷新后服务商选择保持', afterReload === 'openai');
    // 切回 zhipu（用户默认），并验证 Base URL 劫持防护
    await text(`document.querySelector('.type-card[data-provider="zhipu"]')?.click(); 'back'`);
    const endpointDefault = await until(`(document.querySelector('.endpoint-line')?.textContent || '').includes('bigmodel') ? 'ok' : ''`, 8000);
    record('默认走智谱官方端点', endpointDefault === 'ok');
    await text(`(() => {
      const input = [...document.querySelectorAll('.input')].find(i => i.placeholder && i.placeholder.includes('留空使用官方地址'));
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'https://api.openai.com/v1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'set';
    })()`);
    const hijackWarn = await until(`document.querySelector('.endpoint-line')?.classList.contains('bad') ? 'warn' : ''`, 8000);
    record('自定义 Base URL 覆盖时显示红色警告', hijackWarn === 'warn');
    const restored = await text(`(() => {
      const btn = [...document.querySelectorAll('.endpoint-line button')].find(b => b.textContent.includes('恢复官方地址'));
      if (btn) { btn.click(); return 'clicked'; }
      return 'no-btn';
    })()`);
    const endpointRestored = await until(`(document.querySelector('.endpoint-line')?.textContent || '').includes('bigmodel') ? 'ok' : ''`, 8000);
    record('一键恢复官方地址生效', restored === 'clicked' && endpointRestored === 'ok');
    // 切换服务商应清空 Base URL 覆盖
    await text(`(() => {
      const input = [...document.querySelectorAll('.input')].find(i => i.placeholder && i.placeholder.includes('留空使用官方地址'));
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'https://api.openai.com/v1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'set';
    })()`);
    await text(`document.querySelector('.type-card[data-provider="gemini"]')?.click(); 'switch'`);
    const afterSwitch = await until(`document.querySelector('.endpoint-line')?.classList.contains('bad') ? 'still-bad' : 'clean'`, 8000);
    record('切换服务商时清除 Base URL 覆盖', afterSwitch === 'clean');
    await text(`document.querySelector('.type-card[data-provider="zhipu"]')?.click(); 'back2'`);
    await navigate(`${APP}/#/memory`);
    const memStats = await text(`document.querySelector('.mem-stats')?.textContent || ''`);
    record('记忆页可访问', memStats.length > 0, memStats.slice(0, 50));
    await shot('05-memory-minimal');

    // ---- 6. 无横向溢出检查 ----
    await navigate(`${APP}/#/chat/group`);
    const overflow = await text(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    record('手机视口无横向溢出', Number(overflow) <= 0, `差值=${overflow}px`);

    // ---- 7. 单文件版（dist/winchester-family.html）----
    const distPath = path.resolve(process.cwd(), 'dist', 'winchester-family.html');
    if (fs.existsSync(distPath)) {
      // 7a. 通过 HTTP 提供（与开发版同服务器，数据层走 IndexedDB）
      await navigate(`${APP}/dist/winchester-family.html?selftest=1`);
      const distSelf = await waitFor(null, sendS, `document.querySelector('#selftest-output')?.textContent || ''`, 30000);
      record('单文件版: 浏览器自检全部通过（内嵌 canon）', /ALL OK/.test(distSelf), distSelf.split('\n')[0]);
      await navigate(`${APP}/dist/winchester-family.html#/home`);
      const distItems = await text(`document.querySelectorAll('.chat-item').length`);
      record('单文件版: 首页三入口正常', Number(distItems) === 3, `数量=${distItems}`);
      const distSkin = await text(`document.body.className`);
      record('单文件版: 皮肤样式生效', /skin-(classic-ios|retro|minimal|wechat)/.test(distSkin), distSkin);
      await shot('06-single-file-home');
      // 7b. file:// 直开（IndexedDB 不可用 → 应内存降级启动而非白屏）
      const { targetId: ft } = await cdp.send('Target.createTarget', { url: `file://${distPath}` });
      const { sessionId: fs2 } = await cdp.send('Target.attachToTarget', { targetId: ft, flatten: true });
      const sendF = (m, p) => cdp.send(m, p, fs2);
      const t0 = Date.now();
      let fileItems = 0;
      while (Date.now() - t0 < 20000) {
        try {
          const r = await sendF('Runtime.evaluate', { expression: `document.querySelectorAll('.chat-item').length`, returnByValue: true });
          fileItems = r.result?.value || 0;
          if (fileItems >= 3) break;
        } catch { /* 等待 */ }
        await sleep(400);
      }
      record('单文件版: file:// 直开可启动（降级模式）', fileItems >= 3, `入口数=${fileItems}`);
      // file:// 下后端状态应显示红色提示（保存 Key 会失败的根因指引）
      await sendF('Page.navigate', { url: `file://${distPath}#/settings/api` });
      const fileBackend = await (async () => {
        const t0 = Date.now();
        while (Date.now() - t0 < 15000) {
          try {
            const r = await sendF('Runtime.evaluate', { expression: `document.querySelector('.backend-status')?.className || ''`, returnByValue: true });
            if (r.result?.value?.includes('bad')) return 'bad';
          } catch { /* 等待 */ }
          await sleep(400);
        }
        return '';
      })();
      record('单文件版: file:// 下后端状态显示红色指引', fileBackend === 'bad');
      await cdp.send('Target.closeTarget', { targetId: ft }).catch(() => {});
    } else {
      record('单文件版: 已构建', false, 'dist/winchester-family.html 不存在，请先 npm run build');
    }

    // ---- 8. PWA 与离线行为 ----
    await navigate(`${APP}/#/home`);
    const swCtrl = await until(`navigator.serviceWorker?.controller ? 'controlled' : ''`, 20000);
    record('PWA: Service Worker 注册并控制页面', swCtrl === 'controlled');
    // 预热静态资源进缓存（聊天页模块）
    await navigate(`${APP}/#/chat/group`);
    await sleep(900);
    // 断网
    await sendS('Network.enable');
    await sendS('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await navigate(`${APP}/#/home`);
    const offlineItems = await until(`document.querySelectorAll('.chat-item').length >= 3 ? 'ok' : ''`, 15000);
    record('离线: 应用从 SW 缓存正常加载', offlineItems === 'ok');
    const offlineBanner = await text(`document.querySelector('.offline-banner')?.classList.contains('show')`);
    record('离线: 显示离线提示横幅', offlineBanner === true);
    // 离线发消息：必须明确报错，绝不伪造 AI 回复
    const offlineSend = await text(`(async () => {
      const c = await import('/src/chat/controller.js');
      await c.sendUserMessage('group', '这条离线测试消息足够长不会触发跳过');
      await new Promise((r) => setTimeout(r, 800));
      const db = await import('/src/storage/db.js');
      const msgs = await db.getMessages('group');
      const last = msgs[msgs.length - 1];
      return JSON.stringify({ speaker: last?.speaker, status: last?.status, content: (last?.content || '').slice(0, 30) });
    })()`);
    let offOk = false;
    let offDetail = String(offlineSend);
    try {
      const j = JSON.parse(offlineSend);
      offOk = j.speaker === 'system' && j.status === 'error' && /离线/.test(j.content);
      offDetail = `${j.speaker}/${j.status}: ${j.content}`;
    } catch { /* 保持原样 */ }
    record('离线: 发消息明确报错（不伪造回复）', offOk, offDetail);
    // 恢复在线
    await sendS('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 10 * 1024 * 1024, uploadThroughput: 10 * 1024 * 1024 });
    await sleep(600);

    const passed = results.filter((r) => r.ok).length;
    console.log(`\n═══ 浏览器测试：${passed}/${results.length} 通过 ═══\n截图目录: ${SHOT_DIR}`);
    if (passed < results.length) process.exitCode = 1;
  } finally {
    browser.kill();
    if (appServer) appServer.kill();
  }
}

function pageNull() { /* 占位：waitFor 的第一个参数未使用 */ }

main2().catch((e) => {
  console.error('浏览器测试失败：', e);
  process.exit(1);
});
