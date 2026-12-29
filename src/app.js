// 应用入口：启动加载（数据层 → 设置 → 人物资料）+ hash 路由
import { initDB, dbStatus } from './storage/repository.js';
import { loadSettings, getSettings, onSettingsChange } from './settings/state.js';
import { loadCanon } from './chat/canon.js';
import { setActiveChat } from './chat/controller.js';
import { renderHome } from './components/home-view.js';
import { renderChatView, destroy as destroyChatView } from './components/chat-view.js';
import { renderSettingsHub, SETTINGS_VIEWS, applyCustomOverrides } from './components/settings-views.js';
import { renderMemoryView } from './components/memory-view.js';
import { renderBlacklistView } from './components/blacklist-view.js';
import { renderDebugView } from './components/debug-view.js';
import { setAvatarResolver, toast, h } from './components/ui.js';
import { onRoute, startRouter, route } from './router.js';
import { apiUrl, EXPECTED_SERVER_VERSION, APP_VERSION } from './config.js';
import { startAutoChat } from './chat/autochat.js';

let appEl = null;
let bootError = null;

function applySkin() {
  const s = getSettings();
  // ?skin= 参数仅用于预览/测试，不持久化
  const preview = new URLSearchParams(location.search).get('skin');
  const skin = preview || s.appearance.skin || 'classic-ios';
  document.body.className = `skin-${skin}`;
  applyCustomOverrides();
}

async function handleRoute() {
  if (!appEl) return;
  destroyChatView();
  appEl.innerHTML = '';

  const hash = location.hash || '#/home';
  const parts = hash.replace(/^#\//, '').split('/').filter(Boolean);
  const page = parts[0] || 'home';

  try {
    if (page === 'chat' && ['group', 'sam', 'dean'].includes(parts[1])) {
      await renderChatView(appEl, parts[1]);
    } else if (page === 'settings') {
      const sub = parts[1];
      if (sub && SETTINGS_VIEWS[sub]) await SETTINGS_VIEWS[sub](appEl);
      else renderSettingsHub(appEl);
    } else if (page === 'memory') {
      renderMemoryView(appEl);
    } else if (page === 'blacklist') {
      renderBlacklistView(appEl);
    } else if (page === 'debug') {
      renderDebugView(appEl);
    } else {
      setActiveChat(null);
      await renderHome(appEl);
    }
  } catch (e) {
    console.error(e);
    appEl.append(h('div', { class: 'screen' }, [
      h('div', { class: 'boot-error' }, [`页面渲染出错：${e.message}`, h('div', { class: 'type-desc' }, ['刷新页面试试；如果反复出现，可在设置中导出数据后反馈。'])]),
    ]));
  }
}

async function boot() {
  console.info(`[wf] Winchester Family 前端版本 ${APP_VERSION}（若与最新发布不一致，说明浏览器还在跑旧缓存：强刷一次页面）`);
  appEl = document.getElementById('app');
  if (new URLSearchParams(location.search).has('selftest')) {
    const { runSelfTestMode } = await import('./dev/selftest.js');
    return runSelfTestMode(appEl);
  }
  try {
    await initDB();
    if (dbStatus().degraded) {
      toast('⚠ 本地数据库不可用：本次聊天不会被保存', 'warn', 5000);
    }
    await loadSettings();
    try {
      await loadCanon();
    } catch (e) {
      bootError = `人物资料加载失败：${e.message}`;
    }
    applySkin();
    setAvatarResolver((kind) => getSettings().avatars?.[kind] || null);
    onSettingsChange(() => applySkin());
    onRoute(handleRoute);
    startRouter();
    route();
    if (bootError) toast(bootError, 'error', 5000);
    // 后端版本检查：旧进程会缺少修复，明确提示重启而不是让用户猜
    fetch(apiUrl('/api/health'), { signal: AbortSignal.timeout(4000) })
      .then((r) => r.json())
      .then((j) => {
        if (j && j.version && j.version !== EXPECTED_SERVER_VERSION) {
          toast(`⚠ 后端是旧版本（${j.version}）：请在 npm start 窗口按 Ctrl+C，重新 ./start.sh，然后刷新页面`, 'warn', 8000);
        }
      })
      .catch(() => { /* 后端不可达时有别的提示 */ });
  } catch (e) {
    console.error(e);
    appEl.innerHTML = '';
    appEl.append(h('div', { class: 'screen' }, [
      h('div', { class: 'boot-error' }, [`启动失败：${e.message}`, h('div', { class: 'type-desc' }, ['请刷新重试。'])]),
    ]));
  }
}

// 手机软键盘适配：用 visualViewport 高度撑满，避免输入框被遮挡
function setupViewport() {
  const vv = window.visualViewport;
  const apply = () => {
    if (vv) {
      document.documentElement.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
    }
  };
  if (vv) {
    vv.addEventListener('resize', apply);
    apply();
  }
  window.addEventListener('orientationchange', () => setTimeout(apply, 300));
}

// 离线状态横幅（明确提示，不假装一切正常）
function setupOfflineIndicator() {
  if (typeof navigator.onLine !== 'boolean') return;
  const banner = h('div', { class: 'offline-banner' }, ['当前离线——可以浏览已加载的内容，发消息要等联网']);
  document.body.append(banner);
  const update = () => {
    const offline = !navigator.onLine;
    banner.classList.toggle('show', offline);
    document.body.classList.toggle('is-offline', offline);
  };
  window.addEventListener('online', () => { update(); toast('网络已恢复', 'ok'); });
  window.addEventListener('offline', () => { update(); toast('已离线：发消息会失败，联网后重试', 'warn', 4000); });
  update();
}

// PWA：注册 Service Worker（静态托管下生效；file:// 或不支持时静默跳过）
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return;
  navigator.serviceWorker.register('sw.js')
    .then((reg) => {
      // SW 有新版本时强制刷新页面（消除旧 JS 缓存导致的 bug 复发）
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (nw) {
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              console.info('[sw] 新版本已就绪，刷新页面以应用');
              // 自动刷新（确保用户始终跑最新代码，不再需要手动清缓存）
              setTimeout(() => location.reload(), 100);
            }
          });
        }
      });
    })
    .catch(() => { /* 静默 */ });
}

setupViewport();
setupOfflineIndicator();
registerSW();
startAutoChat(); // 主动聊天心跳（条件全部满足才会真正调用 API）
boot();
