// 设置状态：整体存于 IndexedDB kv:settings，结构化默认值 + 深合并
import { get, put } from '../storage/repository.js';

export const DEFAULTS = {
  profile: {
    name: '', nickname: '', age: '', personality: '',
    appearance: '', interests: '', background: '', extra: '',
  },
  relationship: { type: 'daughter', customText: '' },
  // 称呼留空 = 使用 data/relationship.json 中的默认值
  addresses: { samToUser: '', deanToUser: '', userToSam: '', userToDean: '', samDeanEachOther: '' },
  avatars: { user: null, sam: null, dean: null },
  appearance: {
    skin: 'classic-ios',
    custom: { bg: '', bubbleOut: '', bubbleIn: '', font: '' },
  },
  apiPrefs: {
    provider: 'zhipu', model: '', baseUrl: '',
    temperature: 0.8, maxTokens: 800,
  },
  advanced: {
    contextMessages: 30,     // 每次请求携带的近期消息条数
    memoryTopK: 10,          // 注入提示词的记忆条数上限
    extractMode: 'auto',     // auto: 跳过过短消息; always: 每条都提取; off: 关闭自动提取
    extractMaxTokens: 350,
    summaryThreshold: 40,    // 未摘要消息超过该数量的 1.5 倍时触发滚动摘要
    requestTimeoutMs: 180000,
  },
  proactive: {
    enabled: false,          // 自动主动聊天（Sam/Dean 自己在群里聊）
    frequency: 'medium',     // low | medium | high（约 6h / 3h / 1h 一次机会）
    quietStart: 23,          // 安静时段开始（小时）
    quietEnd: 8,             // 安静时段结束（小时）
    maxMessages: 4,          // 单次主动聊天最多几条消息
  },
  chatMeta: {}, // chatId -> { unread, lastPrimary, summary, summarizedUpTo }
};

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(target, src) {
  for (const k of Object.keys(src || {})) {
    if (isPlainObject(target[k]) && isPlainObject(src[k])) {
      deepMerge(target[k], src[k]);
    } else if (src[k] !== undefined) {
      target[k] = src[k];
    }
  }
  return target;
}

let current = null;
const listeners = new Set();

export async function loadSettings() {
  let saved = null;
  try { saved = await get('kv', 'settings'); } catch { saved = null; }
  current = deepMerge(structuredClone(DEFAULTS), saved || {});
  return current;
}

export function getSettings() {
  if (!current) current = structuredClone(DEFAULTS);
  return current;
}

export async function saveSettings(patch) {
  if (!current) current = structuredClone(DEFAULTS);
  deepMerge(current, patch || {});
  try {
    await put('kv', current, 'settings');
  } catch (e) {
    console.warn('设置保存失败（内存中仍生效）:', e);
  }
  for (const fn of listeners) {
    try { fn(current); } catch (e) { console.warn(e); }
  }
  return current;
}

export function onSettingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getChatMeta(chatId) {
  const s = getSettings();
  if (!s.chatMeta[chatId]) s.chatMeta[chatId] = {};
  return s.chatMeta[chatId];
}

export async function updateChatMeta(chatId, patch) {
  const meta = getChatMeta(chatId);
  Object.assign(meta, patch || {});
  await saveSettings({});
  return meta;
}

// 解析称呼：空字符串回退到 relationship.json 默认值
export function effectiveAddresses(canon) {
  const s = getSettings();
  const d = (canon?.relationship?.addressDefaults) || {};
  const a = s.addresses || {};
  return {
    samToUser: a.samToUser || d.samToUser || '小家伙',
    deanToUser: a.deanToUser || d.deanToUser || '小甜心',
    userToSam: a.userToSam || d.userToSam || 'Sam',
    userToDean: a.userToDean || d.userToDean || 'Dean',
    samDeanEachOther: a.samDeanEachOther || d.samDeanEachOther || 'Dean 叫 Sam「Sammy」，Sam 叫 Dean「Dean」',
  };
}
