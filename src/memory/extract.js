// 记忆提取：每轮对话后，用一次轻量请求从近期交流中沉淀长期记忆
// 失败静默跳过，绝不影响聊天主流程。
import { getSettings } from '../settings/state.js';
import { streamChat } from '../chat/response.js';
import { parseMemoryJSON } from '../chat/parse.js';
import { addMemory, findDuplicate, listMemories } from './store.js';
import { tokenize, jaccard } from './score.js';

// 「无信息量」的消息不值得提取
function isTrivial(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.length <= 3) return true;
  if (/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s!？?。.～~哈嘿呵啊哦呀了]+$/u.test(t)) return true;
  return false;
}

function extractSystem(existing) {
  const lines = existing.map((m, i) => `${i + 1}. ${m.content.slice(0, 80)}`).join('\n');
  return [
    '你是家庭聊天应用的记忆管理器。分析最近一段对话，提取值得家庭成员长期记住的「家庭共同记忆」。',
    '',
    '值得提取的内容：',
    '- 用户透露的个人信息、生活近况、学习/工作、兴趣、重要经历',
    '- 关于用户与 Sam/Dean 关系的进展和约定',
    '- 三人共同发生或讨论过的重要事件、计划、约定',
    '- 用户明确的偏好、情绪转折、重要请求（包括「别告诉某人」这类隐私要求）',
    '',
    '不要提取：',
    '- 闲聊寒暄、纯玩笑、与家庭无关的泛泛之谈',
    '- 与已有记忆重复或高度相似的内容',
    '',
    existing.length ? `已有记忆（避免重复）：\n${lines}` : '（目前没有任何已有记忆）',
    '',
    '严格输出 JSON（不要代码块、不要解释）：',
    '{"memories":[{"content":"一句话记忆（含主语，自包含）","importance":1到5的整数,"people":["user","sam","dean"中的相关者]}]}',
    '如果没有值得提取的内容，输出 {"memories":[]}',
  ].join('\n');
}

function buildExchangeText(messages) {
  const NAME = { user: '用户', sam: 'Sam', dean: 'Dean' };
  return messages
    .map((m) => `${NAME[m.speaker] || m.speaker}：${m.content}`)
    .join('\n')
    .slice(0, 6000);
}

let running = false;

export async function maybeExtract(chatId, exchangeMessages) {
  const settings = getSettings();
  const mode = settings.advanced.extractMode;
  if (mode === 'off') return [];
  if (running) return []; // 防并发：跳过这一轮，不做队列
  const userMsg = exchangeMessages.find((m) => m.speaker === 'user');
  if (!userMsg) return [];
  if (mode === 'auto' && isTrivial(userMsg.content)) return [];

  running = true;
  try {
    const existing = (await listMemories({})).slice(0, 25);
    const system = extractSystem(existing);
    const messages = [
      { role: 'user', content: `【来源：${chatId === 'group' ? '家庭群聊' : chatId === 'sam' ? '用户与Sam的私聊' : '用户与Dean的私聊'}】\n${buildExchangeText(exchangeMessages)}` },
    ];
    const { text } = await streamChat({
      system,
      messages,
      maxTokens: Math.max(150, settings.advanced.extractMaxTokens || 350),
      temperature: 0.2,
    });
    const extracted = parseMemoryJSON(text);
    const saved = [];
    for (const item of extracted) {
      if (item.content.length < 4) continue;
      // 与已有记忆查重
      const tokens = tokenize(item.content);
      let dup = false;
      for (const m of existing) {
        if (jaccard(tokens, tokenize(m.content)) >= 0.72) { dup = true; break; }
      }
      if (!dup && !(await findDuplicate(item.content, 0.78))) {
        const people = item.people.length
          ? item.people
          : [...new Set(exchangeMessages.map((m) => m.speaker))];
        const mem = await addMemory({
          content: item.content,
          sourceChat: chatId,
          people,
          importance: item.importance,
        });
        saved.push(mem);
      }
    }
    return saved;
  } catch (e) {
    console.warn('[memory] 提取失败（不影响聊天）：', e.message);
    return [];
  } finally {
    running = false;
  }
}
