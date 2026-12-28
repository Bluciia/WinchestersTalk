// 主动聊天话题记录（独立小模块，避免 controller ↔ autochat 循环依赖）
import { getChatMeta, updateChatMeta } from '../settings/state.js';

export function recordAutoTopic(topic) {
  const meta = getChatMeta('group');
  const topics = Array.isArray(meta.autoTopics) ? meta.autoTopics : [];
  topics.unshift({ topic: String(topic || '').slice(0, 60), ts: Date.now() });
  return updateChatMeta('group', { autoTopics: topics.slice(0, 6), lastAutoTs: Date.now() });
}

export function recentAutoTopics() {
  const meta = getChatMeta('group');
  return (Array.isArray(meta.autoTopics) ? meta.autoTopics : [])
    .filter((t) => Date.now() - t.ts < 48 * 60 * 60 * 1000)
    .map((t) => t.topic);
}

export function autoChatStatus() {
  const meta = getChatMeta('group');
  return {
    lastAutoTs: meta.lastAutoTs || 0,
    topics: (meta.autoTopics || []).slice(0, 5),
  };
}
