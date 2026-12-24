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
 * @returns {{speakers:string[], maxMessages:number}}
 */
export function decideGroupReply(opts = {}) {
  const { userText, lastPrimary = null, addresses = {}, rng = Math.random } = opts;
  const m = detectMentions(userText, addresses);
  let speakers = [];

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
