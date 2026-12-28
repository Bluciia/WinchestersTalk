// 聊天控制器：发送 → 上下文构建 → API 调用 → 流式渲染 → 落库 → 记忆/摘要
import { getMessages, addMessage, updateMessage, del } from '../storage/repository.js';
import { getSettings, getChatMeta, updateChatMeta } from '../settings/state.js';
import { buildRoundContext } from './prompt.js';
import { parseGroupMessages, splitPrivateMessages } from './parse.js';
import { streamChat } from './response.js';
import { pickMemories } from '../memory/store.js';
import { maybeExtract } from '../memory/extract.js';
import { maybeSummarize } from '../memory/summary.js';
import { recordAutoTopic } from './autochat-meta.js';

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
  updateChatMeta(chatId, { lastUserTs: msg.ts }).catch(() => {});
  runRound(chatId, { kind: 'user', text: content, userMsgId: msg.id }).catch(() => {});
  return { ok: true, message: msg };
}

// ---------- 消息管理（第二阶段） ----------
export async function editMessage(chatId, messageId, newContent, { regenerateAfter = false } = {}) {
  const msgs = await getMessages(chatId);
  const msg = msgs.find((m) => m.id === messageId);
  if (!msg) return { ok: false, error: '消息不存在' };
  const content = String(newContent || '').trim();
  if (!content) return { ok: false, error: '内容不能为空' };
  msg.content = content;
  msg.editedAt = Date.now();
  await updateMessage(msg);
  emit('message-updated', { chatId, message: msg });
  if (regenerateAfter) {
    await removeMessagesAfter(chatId, messageId, { inclusive: false });
    // 以这条消息为起点重新生成
    if (msg.speaker === 'user') {
      runRound(chatId, { kind: 'user', text: msg.content, userMsgId: msg.id }).catch(() => {});
    } else {
      regenerateFromMessage(chatId, messageId).catch(() => {});
    }
  }
  return { ok: true, message: msg };
}

export async function deleteMessageById(chatId, messageId) {
  const msgs = await getMessages(chatId);
  const msg = msgs.find((m) => m.id === messageId);
  if (!msg) return { ok: false, error: '消息不存在' };
  await del('messages', msg.id);
  emit('message-removed', { chatId, id: msg.id });
  return { ok: true };
}

// 撤回/隐藏：不进后续上下文，界面显示「已撤回」
export async function setMessageHidden(chatId, messageId, hidden) {
  const msgs = await getMessages(chatId);
  const msg = msgs.find((m) => m.id === messageId);
  if (!msg) return { ok: false, error: '消息不存在' };
  msg.meta = { ...(msg.meta || {}), hidden: Boolean(hidden) };
  await updateMessage(msg);
  emit('message-updated', { chatId, message: msg });
  return { ok: true, message: msg };
}

async function removeMessagesAfter(chatId, messageId, { inclusive }) {
  const msgs = await getMessages(chatId);
  const idx = msgs.findIndex((m) => m.id === messageId);
  if (idx === -1) return [];
  const doomed = msgs.slice(inclusive ? idx : idx + 1);
  for (const m of doomed) {
    await del('messages', m.id);
    emit('message-removed', { chatId, id: m.id });
  }
  return doomed;
}

// 重新生成：删掉这条 AI 消息（及其后到下一条用户消息前的同轮消息），用之前的用户消息重跑
export async function regenerateFromMessage(chatId, messageId) {
  if (pending.has(chatId)) return { ok: false, error: '正在回复中，稍候再试' };
  const msgs = await getMessages(chatId);
  const idx = msgs.findIndex((m) => m.id === messageId);
  if (idx === -1) return { ok: false, error: '消息不存在' };
  const msg = msgs[idx];
  if (msg.speaker !== 'sam' && msg.speaker !== 'dean') {
    return { ok: false, error: '只能重新生成 Sam / Dean 的消息' };
  }
  // 往前找最近的用户消息
  let userIdx = -1;
  for (let i = idx - 1; i >= 0; i--) {
    if (msgs[i].speaker === 'user' && !msgs[i].meta?.hidden) { userIdx = i; break; }
  }
  if (userIdx === -1) return { ok: false, error: '找不到这条回复对应的用户消息' };
  // 删除从这条 AI 消息到下一条用户消息之前的所有消息
  let end = idx;
  for (let i = idx; i < msgs.length; i++) {
    if (i > idx && msgs[i].speaker === 'user') break;
    end = i;
  }
  for (let i = end; i >= idx; i--) {
    await del('messages', msgs[i].id);
    emit('message-removed', { chatId, id: msgs[i].id });
  }
  const userMsg = msgs[userIdx];
  runRound(chatId, { kind: 'user', text: userMsg.content, userMsgId: userMsg.id, regenerate: true }).catch(() => {});
  return { ok: true };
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

export async function runRound(chatId, trigger) {
  const settings = getSettings();
  const ac = new AbortController();
  pending.set(chatId, ac);
  emit('round-start', { chatId });
  const isGroup = chatId === 'group';
  // 记忆可见范围：群聊只见共享记忆；私聊见共享 + 该角色私密
  const viewer = isGroup ? 'group' : chatId;
  try {
    const recent = await getMessages(chatId);
    const contextText = recent
      .filter((m) => m.speaker !== 'system' && !m.meta?.hidden)
      .slice(-6)
      .map((m) => m.content)
      .join(' ');
    const memories = await pickMemories(
      (trigger.kind === 'user' ? `${trigger.text} ${contextText}` : contextText),
      settings.advanced.memoryTopK || 10,
      viewer,
    );
    const ctx = await buildRoundContext({ chatId, trigger, memories, recentMessages: recent });

    // 调度决定这轮谁都不回（闲聊短句小概率）：本地跳过 API，给系统提示（不伪造回复）
    if (isGroup && Array.isArray(ctx.allowedSpeakers) && ctx.allowedSpeakers.length === 0) {
      const hint = await addMessage({
        chatId, speaker: 'system', status: 'info',
        content: '（他们俩这会儿没接上话——可能在忙。再发一条，或点右上角 🎲 让他们聊聊）',
        ts: Date.now(),
      });
      emit('message-added', { chatId, message: hint });
      emit('round-end', { chatId, ok: true, count: 0, skipped: true });
      return;
    }

    const roundMsgs = [];

    if (isGroup) {
      emit('typing', { chatId, speaker: ctx.allowedSpeakers[0] });
      const first = await streamChat({ system: ctx.system, messages: ctx.transcript, signal: ac.signal, jsonMode: true });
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
        const second = await streamChat({ system: ctx.system, messages: repair, signal: ac.signal, jsonMode: true });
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
    // 主动/手动双人聊天：记录话题用于冷却
    if ((trigger.kind === 'auto' || trigger.kind === 'nudge') && roundMsgs.length) {
      recordAutoTopic(roundMsgs[0].content).catch(() => {});
    }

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
    // 错误分类：气泡里只放友好文案，技术详情进 meta + 控制台（P3）
    const code = aborted ? 'aborted' : (e.code || 'error');
    const friendly = aborted ? '本轮回复已取消。' : friendlyError(code);
    console.warn(`[chat:${chatId}] ${code}:`, e.message);
    const sysMsg = await addMessage({
      chatId, speaker: 'system', content: friendly,
      ts: Date.now(), status: aborted ? 'info' : 'error',
      meta: { errorCode: code, errorDetail: String(e.message || '').slice(0, 800) },
    });
    emit('typing', { chatId, speaker: null });
    emit('stream-delta', { chatId, speaker: null, text: '' });
    emit('message-added', { chatId, message: sysMsg });
    emit('round-end', { chatId, ok: false, error: e.message, code, aborted });
  } finally {
    pending.delete(chatId);
  }
}

// 错误码 → 用户可读文案（详细技术信息保留在消息 meta.errorDetail 与控制台）
export function friendlyError(code) {
  const map = {
    network: '连接失败，请稍后重试。',
    timeout: '连接超时，请稍后重试。',
    aborted: '本轮回复已取消。',
    auth: 'API 配置似乎有问题，请到「设置 → AI 服务商」检查 Key。',
    no_api_key: '还没有配置 API Key，请到「设置 → AI 服务商」填写。',
    quota: '当前 API 额度不足。',
    rate_limited: '请求太频繁，稍等一下再发。',
    refused: '当前请求无法生成。',
    truncated: '回复生成遇到问题（输出被截断），可重试或在设置中调大生成长度。',
    parse: '回复生成遇到问题，请重试。',
    validation: '回复生成遇到问题，请重试。',
    empty: '模型没有返回内容，请重试。',
    upstream: '当前 AI 服务暂时不可用，请稍后重试。',
    upstream_stream: '当前 AI 服务暂时不可用，请稍后重试。',
    stream_broken: '连接中断，请重试。',
    unauthorized: '访问令牌不正确，请到「设置 → AI 服务商」填写访问令牌。',
    offline: '当前处于离线状态——联网后再发送。',
  };
  return map[code] || '回复获取失败，请重试。';
}
