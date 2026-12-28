// 群聊调度器（纯函数，可在 Node 中单测）
// 决定这一轮谁该发言：默认轮换、点名优先、偶尔双人、绝不强凑。

const SAM_TOKENS = ['sam', 'sammy', '山姆', '萨姆'];
const DEAN_TOKENS = ['dean', '迪恩', '迪安'];

function firstIndexOfAny(haystack, tokens) {
  let best = -1;
  for (const tok of tokens) {
    const i = haystack.indexOf(tok);
    if (i !== -1 && (best === -1 || i < best)) best = i;
  }
  return best;
}

export function mentionTokens(addresses = {}) {
  const sam = [...SAM_TOKENS];
  const dean = [...DEAN_TOKENS];
  // 用户自定义的称呼也能点名（如叫 Sam「爸」/「老哥」）
  for (const key of ['userToSam', 'samToUser']) {
    const v = String(addresses[key] || '').trim().toLowerCase();
    if (v && v.length >= 2 && !sam.includes(v)) sam.push(v);
  }
  for (const key of ['userToDean', 'deanToUser']) {
    const v = String(addresses[key] || '').trim().toLowerCase();
    if (v && v.length >= 2 && !dean.includes(v)) dean.push(v);
  }
  return { sam, dean };
}

export function detectMentions(text, addresses = {}) {
  const t = String(text || '').toLowerCase();
  const { sam, dean } = mentionTokens(addresses);
  return {
    sam: sam.some((tok) => t.includes(tok)),
    dean: dean.some((tok) => t.includes(tok)),
    samAt: firstIndexOfAny(t, sam),
    deanAt: firstIndexOfAny(t, dean),
  };
}

/**
 * @param {object} opts
 *  - userText: 用户这条消息（nudge 时为空）
 *  - lastPrimary: 上一轮首先发言的角色 'sam' | 'dean' | null
 *  - addresses: 称呼设置（用于识别点名）
 *  - rng: 随机源（测试可注入）
 * @returns {{speakers:string[], maxMessages:number, skip:boolean}}
 */
export function decideGroupReply(opts = {}) {
  const { userText, lastPrimary = null, addresses = {}, rng = Math.random } = opts;
  const m = detectMentions(userText, addresses);
  let speakers = [];

  // 闲聊短句且没点名：小概率两人都没接话（本地跳过 API，给系统提示而非伪造回复）
  const text = String(userText || '');
  if (!m.sam && !m.dean && text.length > 0 && text.length <= 6 && rng() < 0.12) {
    return { speakers: [], maxMessages: 0, skip: true };
  }

  if (m.sam && m.dean) {
    // 两个都点了名：按提及顺序发言
    speakers = m.samAt <= m.deanAt ? ['sam', 'dean'] : ['dean', 'sam'];
  } else if (m.sam) {
    speakers = ['sam'];
    if (rng() < 0.22) speakers.push('dean');
  } else if (m.dean) {
    speakers = ['dean'];
    if (rng() < 0.22) speakers.push('sam');
  } else {
    // 没点名：跟上一轮错开，偶尔两个人都聊
    const primary = lastPrimary === 'sam' ? 'dean' : 'sam';
    const other = primary === 'sam' ? 'dean' : 'sam';
    speakers = rng() < 0.3 ? [primary, other] : [primary];
  }
  return {
    speakers,
    maxMessages: speakers.length > 1 ? 4 : 3,
  };
}

// ---------- 自动主动聊天决策（纯函数，可单测） ----------
// 触发条件全部满足才发起：开关开、页面可见、不在安静时段、
// 距上次主动聊天超过频率间隔、用户最近没有说话（避免打断）
const FREQ_INTERVALS = {
  low: 6 * 60 * 60 * 1000,     // 低：约每 6 小时一次机会
  medium: 3 * 60 * 60 * 1000,  // 中：约每 3 小时
  high: 60 * 60 * 1000,        // 高：约每 1 小时
};

export function inQuietHours(now, quietStart, quietEnd) {
  const h = new Date(now).getHours();
  const s = Number(quietStart);
  const e = Number(quietEnd);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) return false;
  return s < e ? (h >= s && h < e) : (h >= s || h < e); // 跨午夜（如 23→8）
}

/**
 * @returns {boolean} 是否应发起一次主动聊天
 */
export function decideAutoChat(opts = {}) {
  const {
    now = Date.now(),
    settings = {},          // { enabled, frequency, quietStart, quietEnd }
    lastUserTs = 0,         // 群里最近一条用户消息时间
    lastAutoTs = 0,         // 上次主动聊天时间
    pageVisible = true,
  } = opts;
  if (!settings.enabled) return false;
  if (!pageVisible) return false;
  if (inQuietHours(now, settings.quietStart ?? 23, settings.quietEnd ?? 8)) return false;
  const interval = FREQ_INTERVALS[settings.frequency] || FREQ_INTERVALS.medium;
  if (now - (lastAutoTs || 0) < interval) return false;
  // 用户最近 30 分钟内说过话 → 不抢话
  if (lastUserTs && now - lastUserTs < 30 * 60 * 1000) return false;
  return true;
}
