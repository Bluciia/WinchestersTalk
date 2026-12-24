// 滚动摘要：每个聊天窗口的历史太长时，把较早的消息压缩成摘要保存
// 摘要进入提示词，替代完整历史，控制每次请求的上下文长度。
import { getSettings, updateChatMeta, getChatMeta } from '../settings/state.js';
import { getMessages } from '../storage/repository.js';
import { streamChat } from '../chat/response.js';

const SUMMARY_PROMPT = [
  '你是聊天记录压缩器。把下面这段家庭聊天记录压缩成一段摘要，供后续对话保持连贯。',
  '要求：',
  '- 保留关键事实、决定、约定、计划、情绪变化和人物关系进展',
  '- 用第三人称叙述，简洁（不超过300字）',
  '- 不要评价，不要添加记录里没有的内容',
  '- 直接输出摘要正文，不要任何前缀',
].join('\n');

function chatLabel(chatId) {
  return chatId === 'group' ? '家庭群聊' : chatId === 'sam' ? '用户与Sam的私聊' : '用户与Dean的私聊';
}

const RECENT_KEEP = 10; // 永远不摘要最近10条，保证近期语境原样

let running = new Set();

export async function maybeSummarize(chatId) {
  if (running.has(chatId)) return null;
  running.add(chatId);
  try {
    const settings = getSettings();
    const threshold = Math.max(10, settings.advanced.summaryThreshold || 40);
    const meta = getChatMeta(chatId);
    const msgs = (await getMessages(chatId)).filter((m) => m.speaker !== 'system');

    const done = Number(meta.summarizedCount) || 0;
    const pendingCount = msgs.length - done;
    if (pendingCount < Math.floor(threshold * 1.5)) return null;

    const end = Math.max(0, msgs.length - RECENT_KEEP);
    if (end <= done) return null;
    const block = msgs.slice(done, end);
    if (!block.length) return null;

    const NAME = { user: '用户', sam: 'Sam', dean: 'Dean' };
    const text = block
      .map((m) => `${NAME[m.speaker] || m.speaker}：${m.content}`)
      .join('\n')
      .slice(-12000);

    const { text: summaryText } = await streamChat({
      system: SUMMARY_PROMPT,
      messages: [{ role: 'user', content: `【${chatLabel(chatId)}的聊天记录】\n${text}` }],
      maxTokens: 500,
      temperature: 0.3,
    });

    const part = summaryText.trim().slice(0, 800);
    if (!part) return null;

    const stamp = new Date().toISOString().slice(0, 10);
    let summary = meta.summary ? `${meta.summary}\n` : '';
    summary += `[${stamp} 前] ${part}`;
    // 摘要总长兜底：太旧的部分从头部截断
    if (summary.length > 3000) summary = summary.slice(summary.length - 3000);

    await updateChatMeta(chatId, { summary, summarizedCount: end });
    return summary;
  } catch (e) {
    console.warn('[summary] 摘要生成失败（下次再试）：', e.message);
    return null;
  } finally {
    running.delete(chatId);
  }
}
