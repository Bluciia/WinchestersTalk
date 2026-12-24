// 聊天控制器：发送 → 上下文构建 → API 调用 → 流式渲染 → 落库 → 记忆/摘要
import { getMessages, addMessage, del } from '../storage/repository.js';
import { getSettings, getChatMeta, updateChatMeta } from '../settings/state.js';
import { buildRoundContext } from './prompt.js';
import { parseGroupMessages, splitPrivateMessages } from './parse.js';
import { streamChat } from './response.js';
import { pickMemories } from '../memory/store.js';
import { maybeExtract } from '../memory/extract.js';
import { maybeSummarize } from '../memory/summary.js';

// ---------- 事件 ----------
const listeners = new Set();
export function onControllerEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit(type, data) {
  for (const fn of listeners) {
    try { fn({ type, ...data }); } catch (e) { console.warn(e); }
  }
}

const pending = new Map(); // chatId -> AbortController
let activeChat = null;

export function isPending(chatId) { return pending.has(chatId); }
export function setActiveChat(chatId) { activeChat = chatId; }

// 调试探针（测试用）
export function _debugInfo() {
  return { pending: [...pending.keys()], listeners: listeners.size, activeChat };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const REPAIR_INSTRUCTION = '你上一次的输出不是合法的 JSON 数组，或发言者不在允许范围内。请重新输出：只输出一个 JSON 数组，形如 [{"speaker":"...","content":"..."}]，speaker 只能在允许值内，不要任何其他文字、解释或代码块。';

async function notifyArrival(chatId, msg) {
  if (msg.speaker === 'user' || msg.speaker === 'system') return;
  if (activeChat !== chatId || document.hidden) {
    const meta = getChatMeta(chatId);
    meta.unread = (meta.unread || 0) + 1;
    await updateChatMeta(chatId, { unread: meta.unread });
    emit('unread-changed', { chatId, unread: meta.unread });
  }
}

export async function sendUserMessage(chatId, text) {
  const content = String(text || '').trim();
  if (!content) return { ok: false, error: '消息为空' };
  if (pending.has(chatId)) return { ok: false, error: '这个聊天还在等待回复，稍等一下或点取消' };
  const msg = await addMessage({
    chatId,
    speaker: 'user',
    content,
    ts: Date.now(),
    status: 'ok',
  });
  emit('message-added', { chatId, message: msg });
  runRound(chatId, { kind: 'user', text: content, userMsgId: msg.id }).catch(() => {});
  return { ok: true, message: msg };
}

export function nudge(chatId) {
  if (pending.has(chatId)) return { ok: false, error: '正在回复中…' };
  runRound(chatId, { kind: 'nudge' }).catch(() => {});
  return { ok: true };
}

export function cancelRound(chatId) {
  const ac = pending.get(chatId);
  if (ac) ac.abort();
}

// 重试：清掉末尾的报错气泡，按最后的用户消息（或 nudge）重新请求
export async function retryRound(chatId) {
  if (pending.has(chatId)) return { ok: false, error: '正在回复中…' };
  const msgs = await getMessages(chatId);
  // 移除末尾的 error 系统消息（重试成功后不再显示）
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].speaker === 'system' && msgs[i].status === 'error') {
      const err = msgs[i];
      await del('messages', err.id);
      msgs.splice(i, 1);
      emit('message-removed', { chatId, id: err.id });
      break;
    }
    break;
  }
  const lastUser = [...msgs].reverse().find((m) => m.speaker === 'user');
  const afterLastUser = lastUser ? msgs.filter((m) => m.ts > lastUser.ts) : [];
  // 最后一条用户消息之后只有系统消息（或什么都没有）→ 重发这轮；否则视为主动开场
  if (lastUser && afterLastUser.every((m) => m.speaker === 'system')) {
    runRound(chatId, { kind: 'user', text: lastUser.content, userMsgId: lastUser.id }).catch(() => {});
  } else {
    runRound(chatId, { kind: 'nudge' }).catch(() => {});
  }
  return { ok: true };
}

async function runRound(chatId, trigger) {
  const settings = getSettings();
  const ac = new AbortController();
  pending.set(chatId, ac);
  emit('round-start', { chatId });
  const isGroup = chatId === 'group';
  try {
    const recent = await getMessages(chatId);
    const contextText = recent
      .filter((m) => m.speaker !== 'system')
      .slice(-6)
      .map((m) => m.content)
      .join(' ');
    const memories = await pickMemories(
      (trigger.kind === 'user' ? `${trigger.text} ${contextText}` : contextText),
      settings.advanced.memoryTopK || 10,
    );
    const ctx = await buildRoundContext({ chatId, trigger, memories, recentMessages: recent });

    const roundMsgs = [];

    if (isGroup) {
      emit('typing', { chatId, speaker: ctx.allowedSpeakers[0] });
      const first = await streamChat({ system: ctx.system, messages: ctx.transcript, signal: ac.signal });
      let msgs;
      try {
        msgs = parseGroupMessages(first.text, ctx.allowedSpeakers);
      } catch (e1) {
        emit('typing', { chatId, speaker: null });
        const repair = [
          ...ctx.transcript,
          { role: 'assistant', content: first.text.slice(0, 2000) },
          { role: 'user', content: REPAIR_INSTRUCTION },
        ];
        const second = await streamChat({ system: ctx.system, messages: repair, signal: ac.signal });
        try {
          msgs = parseGroupMessages(second.text, ctx.allowedSpeakers);
        } catch (e2) {
          throw new Error(`模型输出无法解析为合法消息（已自动重试一次）。可在设置中换模型后点重试。原始错误：${e2.message}`);
        }
      }
      emit('typing', { chatId, speaker: null });
      for (const m of msgs) {
        const delay = Math.min(1600, Math.max(400, m.content.length * 15));
        emit('typing', { chatId, speaker: m.speaker });
        await sleep(delay);
        if (ac.signal.aborted) throw new Error('已取消');
        const saved = await addMessage({ chatId, speaker: m.speaker, content: m.content, ts: Date.now(), status: 'ok' });
        emit('typing', { chatId, speaker: null });
        emit('message-added', { chatId, message: saved });
        roundMsgs.push(saved);
        await updateChatMeta(chatId, { lastPrimary: m.speaker });
        await notifyArrival(chatId, saved);
      }
    } else {
      const speaker = chatId; // 'sam' | 'dean'
      emit('typing', { chatId, speaker });
      let persistedSegs = 0;
      let openSeg = '';
      const handleFull = async (full) => {
        const parts = String(full).split('|||');
        while (persistedSegs < parts.length - 1) {
          const seg = (parts[persistedSegs] || '').trim();
          if (seg) {
            const saved = await addMessage({ chatId, speaker, content: seg, ts: Date.now(), status: 'ok' });
            emit('message-added', { chatId, message: saved });
            roundMsgs.push(saved);
            await notifyArrival(chatId, saved);
          }
          persistedSegs++;
        }
        openSeg = parts[parts.length - 1] || '';
      };
      const { text } = await streamChat({
        system: ctx.system,
        messages: ctx.transcript,
        signal: ac.signal,
        onDelta: async (_chunk, full) => {
          await handleFull(full);
          emit('stream-delta', { chatId, speaker, text: openSeg });
        },
      });
      await handleFull(text);
      emit('typing', { chatId, speaker: null });
      if (openSeg.trim()) {
        const saved = await addMessage({ chatId, speaker, content: openSeg.trim(), ts: Date.now(), status: 'ok' });
        emit('message-added', { chatId, message: saved });
        roundMsgs.push(saved);
        await notifyArrival(chatId, saved);
      }
      if (!roundMsgs.length) throw new Error('模型返回了空内容');
    }

    emit('round-end', { chatId, ok: true, count: roundMsgs.length });

    // 后台任务：记忆提取 + 滚动摘要（失败不影响聊天）
    const exchange = trigger.kind === 'user'
      ? [...recent.filter((m) => m.speaker !== 'system' && m.ts >= (recent.find((m) => m.id === trigger.userMsgId)?.ts || 0)), ...roundMsgs]
      : roundMsgs;
    maybeExtract(chatId, exchange)
      .then((saved) => { if (saved && saved.length) emit('memories-added', { memories: saved, chatId }); })
      .catch(() => {});
    maybeSummarize(chatId).catch(() => {});
  } catch (e) {
    const aborted = ac.signal.aborted;
    const text = aborted ? '本轮回复已取消。' : `⚠ 回复获取失败：${e.message}`;
    const sysMsg = await addMessage({ chatId, speaker: 'system', content: text, ts: Date.now(), status: aborted ? 'info' : 'error' });
    emit('typing', { chatId, speaker: null });
    emit('stream-delta', { chatId, speaker: null, text: '' });
    emit('message-added', { chatId, message: sysMsg });
    emit('round-end', { chatId, ok: false, error: e.message, aborted });
  } finally {
    pending.delete(chatId);
  }
}
