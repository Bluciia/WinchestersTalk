// 旁观模式（自主对话会话）：Sam 和 Dean 在用户旁观时多轮自然交流。
// 机制：用户开启旁观 / 说「你们俩聊会儿」→ 启动会话 → 每次爆发 2~4 条（复用 auto 轮），
// 间隔 25~45 秒继续下一爆发，达到最大爆发数或用户插话即停止。
// 不做无授权的后台轮询：只有显式开启会话或主动聊天设置命中时才有 API 调用。
import { onControllerEvent, requestAutoRound } from './controller.js';

const TRIGGER_RE = /你们(俩|两个|两人|俩人)?(聊|说|侃|唠)|先?旁观|不用管我|你们继续|看你?们聊/;

const state = {
  active: false,
  bursts: 0,
  maxBursts: 5,
  timer: null,
};

function clearTimer() {
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
}

async function burst() {
  if (!state.active) return;
  const r = requestAutoRound();
  if (r && r.ok === false) {
    // 正忙（比如用户轮在跑）：稍后重试本爆发
    state.timer = setTimeout(burst, 6000);
    return;
  }
  state.bursts += 1;
  if (state.bursts >= state.maxBursts) {
    stopSession('达到本回合数上限，先停一会儿（再点 👁 或说「你们继续」可以再来）');
    return;
  }
  // 下一爆发：25~45 秒随机间隔，像真人聊天的自然停顿
  const gap = 25000 + Math.random() * 20000;
  state.timer = setTimeout(burst, gap);
}

export function startSession({ maxBursts } = {}) {
  if (maxBursts) state.maxBursts = Math.max(1, Math.min(10, Number(maxBursts) || 5));
  clearTimer();
  state.active = true;
  state.bursts = 0;
  state.timer = setTimeout(burst, 1200);
  return true;
}

export function stopSession(reason) {
  const was = state.active;
  clearTimer();
  state.active = false;
  state.bursts = 0;
  return was ? (reason || '已停止') : null;
}

export function isSessionActive() {
  return state.active;
}

export function sessionStatus() {
  return { active: state.active, bursts: state.bursts, maxBursts: state.maxBursts };
}

// 用户消息事件：自然语言触发 / 插话终止
let wired = false;
export function wireSessionEvents(toast) {
  if (wired) return;
  wired = true;
  onControllerEvent((ev) => {
    if (ev.type !== 'message-added' || ev.chatId !== 'group') return;
    const m = ev.message;
    if (!m || m.speaker !== 'user') return;
    if (TRIGGER_RE.test(m.content || '')) {
      startSession();
      if (toast) toast('好，让他们俩聊一会儿——你随时可以插话', 'ok');
    } else if (state.active) {
      stopSession();
    }
  });
}
