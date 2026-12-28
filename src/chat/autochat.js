// 自动主动聊天调度：事件驱动的低频心跳。
// 每 60 秒检查一次条件（decideAutoChat 纯函数），全部满足才真正调用一次 API——
// 页面不可见即暂停；频率/安静时段/最近用户消息等闸门保证不会刷屏、不会无限循环。
import { getSettings, updateChatMeta, getChatMeta } from '../settings/state.js';
import { decideAutoChat } from './scheduler.js';
import { runRound } from './controller.js';

const CHECK_INTERVAL_MS = 60 * 1000;
let timer = null;

async function check() {
  try {
    const s = getSettings();
    const proactive = s.proactive || {};
    const meta = getChatMeta('group');
    const should = decideAutoChat({
      now: Date.now(),
      settings: proactive,
      lastUserTs: meta.lastUserTs || 0,
      lastAutoTs: meta.lastAutoTs || 0,
      pageVisible: !document.hidden,
    });
    if (!should) return;
    // 标记时间先落盘，避免并发重复触发
    await updateChatMeta('group', { lastAutoTs: Date.now() });
    runRound('group', { kind: 'auto' }).catch(() => {});
  } catch (e) {
    console.warn('[autochat]', e.message);
  }
}

export function startAutoChat() {
  if (timer) return;
  timer = setInterval(check, CHECK_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) check(); // 回到前台立即检查一次
  });
}

// 立即来一轮主动聊天（设置页「现在聊一轮」按钮 / 测试用；受 pending 保护，不绕过并发锁）
export function triggerAutoNow() {
  return runRound('group', { kind: 'auto' }).then(() => true).catch(() => false);
}

export function stopAutoChat() {
  if (timer) { clearInterval(timer); timer = null; }
}
