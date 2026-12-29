// 聊天控制器：发送 → 上下文构建 → API 调用 → 流式渲染 → 落库 → 记忆/摘要
import { getMessages, addMessage, updateMessage, del, newId, put } from '../storage/repository.js';
import { getSettings, getChatMeta, updateChatMeta } from '../settings/state.js';
import { buildRoundContext } from './prompt.js';
import { parseGroupMessages, splitPrivateMessages, normalizeAiMessages } from './parse.js';
import { streamChat } from './response.js';
import { pickMemories } from '../memory/store.js';
import { maybeExtract } from '../memory/extract.js';
import { maybeSummarize } from '../memory/summary.js';
import { recordAutoTopic } from './autochat-meta.js';
import { memoryScopeOf } from '../memory/store.js';
import { findViolations, blacklistRetryInstruction } from '../blacklist/check.js';
import { getActiveRules } from '../blacklist/store.js';
import { isRepetitiveBatch, repetitionRetryInstruction, sceneNow } from './novelty.js';
import { APP_VERSION } from '../config.js';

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

export function setActiveChat(chatId) { activeChat = chatId; }

// 调试探针（测试用）
export function _debugInfo() {
  return { pending: [...pending.keys()], listeners: listeners.size, activeChat };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 消息落库最终防线（三层）：
// 1) 同轮 requestId 幂等（Set）
// 2) 跨轮防抖：模块级 Map（曾因 Map 建在 runRound 里而只对单轮生效——跨轮重复从未被挡住，已修）
// 3) 落库前 DB 窗口检查：同 chat+speaker+NFC 同文 15 秒内已存在 → 跳过
//    （IndexedDB 为全浏览器共享，这一层同时覆盖多标签页/多窗口并发生成）
// 用户消息不走此函数：用户真的连发相同消息不受任何影响
const crossRoundSaves = new Map(); // `${chatId}|${speaker}|${content}` -> ts（模块级，真跨轮）
const CROSS_ROUND_MS = 15000;      // AI 角色在 15 秒内不会合理地逐字重发同一句话
const DB_DEDUP_WINDOW_MS = 15000;

async function findRecentDuplicateInDb(chatId, msgData) {
  try {
    const msgs = await getMessages(chatId);
    const cutoff = Date.now() - DB_DEDUP_WINDOW_MS;
    const target = String(msgData.content).normalize('NFC').trim();
    for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 30; i--) {
      const m = msgs[i];
      if (!m || m.speaker !== msgData.speaker || !m.ts || m.ts < cutoff) continue;
      if (String(m.content).normalize('NFC').trim() === target) return m;
    }
  } catch { /* 查询失败不阻断保存 */ }
  return null;
}

async function saveAiMessage(chatId, msgData, turnSavedKeys, diag) {
  const key = `${chatId}|${msgData.speaker}|${String(msgData.content).normalize('NFC').trim().slice(0, 200)}`;
  // 1) 同轮幂等：同一 requestId 已保存过完全相同的内容 → 跳过
  if (turnSavedKeys.has(key)) {
    if (diag) diag.dedupSkipped = (diag.dedupSkipped || 0) + 1;
    console.debug('[wf-idem] 同轮重复跳过:', key.slice(0, 60));
    return null;
  }
  // 2) 跨轮防抖（内存）：15 秒内同 speaker+content → 跳过
  const lastSave = crossRoundSaves.get(key);
  if (lastSave && Date.now() - lastSave < CROSS_ROUND_MS) {
    if (diag) diag.dedupSkipped = (diag.dedupSkipped || 0) + 1;
    console.info('[wf-idem] 跨轮重复跳过:', key.slice(0, 60));
    return null;
  }
  // 3) DB 窗口检查：覆盖页面刷新、跨标签页（IndexedDB 共享）等内存层覆盖不到的场景
  const dbDupe = await findRecentDuplicateInDb(chatId, msgData);
  if (dbDupe) {
    if (diag) diag.dbDedupSkipped = (diag.dbDedupSkipped || 0) + 1;
    console.info('[wf-idem] DB 窗口重复跳过:', key.slice(0, 60), '已有 id=', dbDupe.id);
    return null;
  }
  turnSavedKeys.add(key);
  crossRoundSaves.set(key, Date.now());
  if (crossRoundSaves.size > 500) { // 防泄漏：清掉过期项
    const now = Date.now();
    for (const [k, t] of crossRoundSaves) if (now - t > CROSS_ROUND_MS) crossRoundSaves.delete(k);
  }
  if (diag) diag.persistenceAttempt = (diag.persistenceAttempt || 0) + 1;
  const saved = await addMessage(msgData);
  if (diag && saved) diag.persistenceSuccess = (diag.persistenceSuccess || 0) + 1;
  return saved;
}

const REPAIR_INSTRUCTION = '你上一次的输出不是合法的 JSON 数组，或发言者不在允许范围内。请重新输出：只输出一个 JSON 数组，形如 [{"speaker":"...","content":"..."}]，speaker 只能在允许值内，不要任何其他文字、解释或代码块。';

// ---------- 请求调度：按会话（conversationId）串行化 ----------
// 同一会话的生成请求排成一条链：前一轮完成（消息落库）后才启动下一轮，
// 杜绝并发读取同一份旧快照；不同会话（群聊/Sam 私聊/Dean 私聊）互不阻塞。
const roundChains = new Map(); // chatId -> Promise（已 catch，链不中断）
const queuedTriggers = new Map(); // chatId -> 数组（排队的触发）
const busyChats = new Set(); // 同步置位的忙标记（schedule 到 runRound 启动之间无竞态空窗）
let queueDepthLimit = 8;

export function isPending(chatId) {
  return busyChats.has(chatId);
}

function scheduleRound(chatId, trigger, { queueIfBusy = false } = {}) {
  busyChats.add(chatId);
  if (pending.has(chatId)) {
    const q = queuedTriggers.get(chatId) || [];
    if (!queueIfBusy || q.length >= queueDepthLimit) {
      if (!q.length && !pending.has(chatId)) busyChats.delete(chatId);
      return Promise.resolve({ ok: false, error: '这个聊天正在回复中' });
    }
    // 排队：等当前轮完成后串行执行（读取的是落库后的最新历史）
    return new Promise((resolve) => {
      q.push({ trigger, resolve });
      queuedTriggers.set(chatId, q);
    });
  }
  const prev = roundChains.get(chatId) || Promise.resolve();
  const next = prev.then(() => runRound(chatId, trigger));
  roundChains.set(chatId, next.catch(() => {}));
  return next;
}

// 合并同一会话排队的用户触发：只保留最后一个 user 触发，更早的以 coalesced 结束。
// 它们的用户消息都已落库（历史完整），最后一轮会读到全部内容并统一回复——
// 快速连发 N 条不应堆积 N 轮生成（曾因此把同一句回复排队生成多次）。
function coalesceQueuedUserTriggers(q) {
  let lastUser = -1;
  for (let i = q.length - 1; i >= 0; i--) {
    if (q[i].trigger.kind === 'user') { lastUser = i; break; }
  }
  if (lastUser <= 0) return;
  const kept = [];
  for (let i = 0; i < q.length; i++) {
    if (q[i].trigger.kind === 'user' && i < lastUser) {
      q[i].resolve({ ok: true, coalesced: true });
      continue;
    }
    kept.push(q[i]);
  }
  q.length = 0;
  q.push(...kept);
}

function drainQueue(chatId) {
  const q = queuedTriggers.get(chatId);
  if (!q || !q.length) return;
  coalesceQueuedUserTriggers(q);
  if (!q.length) return;
  const { trigger, resolve } = q.shift();
  const prev = roundChains.get(chatId) || Promise.resolve();
  const next = prev.then(() => runRound(chatId, trigger));
  roundChains.set(chatId, next.catch(() => {}));
  next.then(resolve, resolve);
}

// ---------- 诊断日志（#/debug 面板查看；不含 Key） ----------
// 内存环 + IndexedDB 镜像（kv 'diag:recent'，最近 30 轮）：刷新页面后仍可回查，
// 以后出问题不再只能看截图猜。
const diagLog = [];
function pushDiag(entry) {
  diagLog.unshift(entry);
  if (diagLog.length > 60) diagLog.length = 60;
  try { console.debug('[wf-diag]', entry); } catch { /* noop */ }
  try {
    const slim = diagLog.slice(0, 30).map((d) => ({ ...d, memoryIds: Array.isArray(d.memoryIds) ? d.memoryIds.length : 0 }));
    put('kv', slim, 'diag:recent').catch(() => { /* 存不进就算了 */ });
  } catch { /* noop */ }
}
export function getDiagnostics() { return [...diagLog]; }
export function clearDiagnostics() { diagLog.length = 0; }

async function notifyArrival(chatId, msg) {
  if (msg.speaker === 'user' || msg.speaker === 'system') return;
  if (activeChat !== chatId || document.hidden) {
    const meta = getChatMeta(chatId);
    meta.unread = (meta.unread || 0) + 1;
    await updateChatMeta(chatId, { unread: meta.unread });
    emit('unread-changed', { chatId, unread: meta.unread });
  }
}

export async function sendUserMessage(chatId, text, opts = {}) {
  const content = String(text || '').trim();
  if (!content) return { ok: false, error: '消息为空' };
  // 结构化路由信息：@ 提及（内部 ID）与引用（原消息快照）独立保存，与文本分离
  const mentions = Array.isArray(opts.mentions)
    ? [...new Set(opts.mentions.filter((x) => x === 'sam' || x === 'dean' || x === 'all'))]
    : [];
  const quote = opts.quote && opts.quote.messageId
    ? {
        messageId: String(opts.quote.messageId).slice(0, 64),
        speaker: opts.quote.speaker === 'sam' || opts.quote.speaker === 'dean' || opts.quote.speaker === 'user' ? opts.quote.speaker : 'user',
        content: String(opts.quote.content || '').slice(0, 200),
        ts: Number(opts.quote.ts) || 0,
      }
    : null;
  // 用户消息先持久化（权威历史先行）
  const msg = await addMessage({
    chatId,
    speaker: 'user',
    content,
    ts: Date.now(),
    status: 'ok',
    meta: {
      ...(mentions.length ? { mentions } : {}),
      ...(quote ? { quote } : {}),
    },
  });
  emit('message-added', { chatId, message: msg });
  updateChatMeta(chatId, { lastUserTs: msg.ts }).catch(() => {});
  // 生成请求一律排队（用户消息不允许被丢弃）
  scheduleRound(chatId, {
    kind: 'user', text: content, userMsgId: msg.id, userMsgTs: msg.ts,
    mentions, quoteSpeaker: quote ? quote.speaker : null,
  }, { queueIfBusy: true })
    .catch(() => {});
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
    // 以这条消息为起点重新生成（走调度链：串行 + 跨标签页锁，不直接 runRound 并发）
    if (msg.speaker === 'user') {
      scheduleRound(chatId, { kind: 'user', text: msg.content, userMsgId: msg.id, regenerate: true }, { queueIfBusy: true }).catch(() => {});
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
  scheduleRound(chatId, { kind: 'user', text: userMsg.content, userMsgId: userMsg.id, regenerate: true }, { queueIfBusy: false }).catch(() => {});
  return { ok: true };
}

export function nudge(chatId) {
  if (isPending(chatId)) return { ok: false, error: '正在回复中…' };
  scheduleRound(chatId, { kind: 'nudge' }, { queueIfBusy: false }).catch(() => {});
  return { ok: true };
}

export function cancelRound(chatId) {
  // 取消当前轮 + 清空该会话的排队
  queuedTriggers.set(chatId, []);
  const ac = pending.get(chatId);
  if (ac) ac.abort();
}

// 重试：清掉末尾的报错气泡，按最后的用户消息（或 nudge）重新请求
export async function retryRound(chatId) {
  if (isPending(chatId)) return { ok: false, error: '正在回复中…' };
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
  // 重试是用户显式操作：忙时排队等待（上一轮收尾后立即执行），而不是拒绝
  if (lastUser && afterLastUser.every((m) => m.speaker === 'system')) {
    scheduleRound(chatId, { kind: 'user', text: lastUser.content, userMsgId: lastUser.id, userMsgTs: lastUser.ts }, { queueIfBusy: true }).catch(() => {});
  } else {
    scheduleRound(chatId, { kind: 'nudge' }, { queueIfBusy: true }).catch(() => {});
  }
  return { ok: true };
}

// ---------- 跨标签页单飞（Web Locks API）----------
// IndexedDB 全浏览器共享：两个标签页/PWA 窗口同时各跑一轮会互相看不到对方的未落库消息，
// 造成旧快照并发与跨页重复。用 navigator.locks 保证同一会话同一时刻只有一个标签页在生成。
// 旧浏览器没有 LockManager → 自动退化为无锁（单页场景仍然安全：页内有串行链）。
export async function runRound(chatId, trigger) {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    return runRoundInner(chatId, trigger);
  }
  const lockName = `wf-round:${chatId}`;
  const probe = await navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
    if (!lock) return { busy: true };
    return { busy: false, value: await runRoundInner(chatId, trigger) };
  });
  if (!probe?.busy) return probe?.value;
  // 锁被另一标签页持有：
  // - 用户/重试触发：不允许丢，排队等对方释放后再跑（阻塞式获取）
  // - auto/nudge：本轮静默跳过（角色可以暂时没话说）
  if (trigger.kind === 'user' || trigger.kind === 'retry') {
    console.info(`[wf-lock] ${chatId} 另一标签页正在生成，本轮排队等待`);
    return navigator.locks.request(lockName, () => runRoundInner(chatId, trigger));
  }
  console.info(`[wf-lock] ${chatId} 另一标签页正在生成，${trigger.kind} 轮跳过`);
  return { ok: true, skipped: 'lock-held-by-other-tab' };
}

async function runRoundInner(chatId, trigger) {
  const settings = getSettings();
  const ac = new AbortController();
  pending.set(chatId, ac);
  emit('round-start', { chatId });
  const isGroup = chatId === 'group';
  // 记忆可见范围：群聊只见共享记忆；私聊见共享 + 该角色私密
  const viewer = isGroup ? 'group' : chatId;
  const turnId = trigger.turnId || newId('turn');
  const startedAt = Date.now();
  const requestId = newId('req');
  const turnSavedKeys = new Set(); // 本轮已落库的 speaker+content 集合（requestId 级幂等）
  const diag = {
    requestId,
    conversationId: chatId,
    turnId,
    kind: trigger.kind,
    triggerSource: trigger.kind + (trigger.regenerate ? ':regenerate' : ''),
    startedAt,
    appVersion: APP_VERSION,
    scene: sceneNow(startedAt),
    speakers: [],
    historyMessages: 0,
    lastMessageId: null,
    memoryIds: [],
    memoryScopes: [],
    summaryChars: 0,
    retryCount: 0,
    result: '',
  };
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
    diag.historyMessages = recent.filter((m) => m.speaker !== 'system').length;
    diag.lastMessageId = recent.length ? recent[recent.length - 1].id : null;
    diag.memoryIds = memories.map((m) => m.id);
    diag.memoryScopes = memories.map((m) => memoryScopeOf(m));
    diag.summaryChars = (getChatMeta(chatId).summary || '').length;
    const ctx = await buildRoundContext({ chatId, trigger, memories, recentMessages: recent, turnId });
    diag.speakers = ctx.allowedSpeakers;
    diag.routing = ctx.routing;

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
      // 可被 AI 引用的近期消息（id → 消息），供 quoteMessageId 校验与快照
      const quotableMap = new Map(recent.filter((m) => m.speaker !== 'system' && !m.meta?.hidden).slice(-12).map((m) => [m.id, m]));
      const quotableIds = new Set(quotableMap.keys());
      const t0 = Date.now();
      const first = await streamChat({ system: ctx.system, messages: ctx.transcript, signal: ac.signal, jsonMode: true });
      diag.streamMs = Date.now() - t0;
      diag.modelChars = (first.text || '').length;
      let msgs;
      try {
        msgs = parseGroupMessages(first.text, ctx.allowedSpeakers, quotableIds);
      } catch (e1) {
        diag.retryCount += 1; // JSON 修复重试
        emit('typing', { chatId, speaker: null });
        const repair = [
          ...ctx.transcript,
          { role: 'assistant', content: first.text.slice(0, 2000) },
          { role: 'user', content: REPAIR_INSTRUCTION },
        ];
        const second = await streamChat({ system: ctx.system, messages: repair, signal: ac.signal, jsonMode: true });
        try {
          msgs = parseGroupMessages(second.text, ctx.allowedSpeakers, quotableIds);
        } catch (e2) {
          throw new Error(`模型输出无法解析为合法消息（已自动重试一次）。可在设置中换模型后点重试。原始错误：${e2.message}`);
        }
      }
      // 形态规范化：换行拆条 / 过长按句拆 / 同轮连续重复幂等去重
      msgs = normalizeAiMessages(msgs);
      // 表达黑名单生成后检查：exact 规则本地匹配（引用原文豁免）；违规→一次重试；仍违规→软放行
      const blRules = await getActiveRules();
      if (blRules.length) {
        const quoteContents = (trigger.quote?.content ? [{ content: trigger.quote.content }] : []);
        let violations = findViolations(msgs, blRules, quoteContents);
        diag.blacklistRules = blRules.length;
        if (violations.length) {
          diag.blacklistViolations = violations.length;
          diag.retryCount += 1; // 黑名单重试
          emit('typing', { chatId, speaker: ctx.allowedSpeakers[0] });
          const blRetry = await streamChat({
            system: `${ctx.system}\n\n${blacklistRetryInstruction(violations)}`,
            messages: ctx.transcript, signal: ac.signal, jsonMode: true,
          });
          try {
            const retried = parseGroupMessages(blRetry.text, ctx.allowedSpeakers, quotableIds);
            const normRetried = normalizeAiMessages(retried);
            const remain = findViolations(normRetried, blRules, quoteContents);
            if (!remain.length) {
              msgs = normRetried;
              diag.blacklistRetried = true;
            }
            // 仍有违规：软放行（提示词层已尽力；不向气泡泄漏检查过程）
          } catch { /* 重试解析失败：沿用原结果 */ }
        }
      }
      emit('typing', { chatId, speaker: null });

      // ---- 主动/手动双人聊天的新颖性闸门（结构性防复读，不是提示词碰运气） ----
      // 生成的整批消息与近期（48h）对话高度重复 → 一次重写；仍重复 → 本轮静默。
      // 只约束 auto/nudge（角色自发的场合允许「暂时没话说」）；用户触发的轮次不做闸门。
      if ((trigger.kind === 'auto' || trigger.kind === 'nudge')) {
        let verdict = isRepetitiveBatch(msgs, recent);
        diag.noveltyFirst = verdict.repetitive ? 'repeat' : 'fresh';
        if (verdict.repetitive) {
          diag.retryCount += 1; // 复读重写
          diag.noveltySample = verdict.sample;
          emit('typing', { chatId, speaker: ctx.allowedSpeakers[0] });
          const novRetry = await streamChat({
            system: `${ctx.system}\n\n${repetitionRetryInstruction(verdict.sample)}`,
            messages: ctx.transcript, signal: ac.signal, jsonMode: true,
          });
          try {
            const nm = normalizeAiMessages(parseGroupMessages(novRetry.text, ctx.allowedSpeakers, quotableIds));
            msgs = nm; // 空数组 = 模型自觉选择沉默，同样走静默分支
            verdict = isRepetitiveBatch(msgs, recent);
            diag.noveltySecond = verdict.repetitive ? 'repeat' : (msgs.length ? 'fresh' : 'silent');
          } catch { /* 重试解析失败：维持原判 */ }
          emit('typing', { chatId, speaker: null });
        }
        if (verdict.repetitive || !msgs.length) {
          diag.result = 'skipped:novelty';
          recordAutoTopic(msgs.length ? msgs[0].content : (diag.noveltySample || '')).catch(() => {});
          const hint = await addMessage({
            chatId, speaker: 'system', status: 'info',
            content: msgs.length ? '（他们俩想说的话和最近聊过的太像了——没有新进展就不复读，先安静一会儿）' : '（他们俩这会儿没什么新话题——安静也是过日子的一部分）',
            ts: Date.now(),
          });
          emit('message-added', { chatId, message: hint });
          emit('round-end', { chatId, ok: true, count: 0, skipped: true });
          return;
        }
      }

      // 让位基准：只对【本轮生成期间】新到的用户消息让位（startedAt 在排队等待之后，
      // 因此排队在前面的用户消息不会误杀本轮——它们会正常先后各自生成）
      const userBaselineTs = startedAt - 1;
      for (const m of msgs) {
        const delay = Math.min(1600, Math.max(400, m.content.length * 15));
        emit('typing', { chatId, speaker: m.speaker });
        await sleep(delay);
        if (ac.signal.aborted) throw new Error('已取消');
        // 过期保护：生成期间用户又发了新消息 → 停止旧轮，把话语权还给用户新一轮
        const latest = await getMessages(chatId);
        const superseded = latest.some((x) => x.speaker === 'user' && x.ts > userBaselineTs && x.id !== trigger.userMsgId);
        if (superseded) {
          diag.result = 'superseded';
          break;
        }
        // AI 引用：quoteMessageId → 原消息快照
        let aiQuote = null;
        if (m.quoteMessageId) {
          const orig = quotableMap.get(m.quoteMessageId);
          if (orig) aiQuote = { messageId: orig.id, speaker: orig.speaker, content: String(orig.content).slice(0, 200), ts: orig.ts };
        }
        const saved = await saveAiMessage(chatId, {
          chatId, speaker: m.speaker, content: m.content, ts: Date.now(), status: 'ok',
          meta: { turnId, requestId, ...(aiQuote ? { quote: aiQuote } : {}) },
        }, turnSavedKeys, diag);
        if (!saved) continue; // 幂等跳过
        if (aiQuote) quotableMap.set(saved.id, saved);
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
        // 先按 ||| 拆，再对每段做形态规范化（换行/过长拆条、连续去重）
        const rawParts = String(full).split('|||').map((x) => x.trim()).filter(Boolean);
        const parts = normalizeAiMessages(rawParts.map((c) => ({ speaker, content: c }))).map((m) => m.content);
        parts.forEach((_, i) => { if (!parts[i]) parts[i] = rawParts[i] || ''; });
        while (persistedSegs < parts.length - 1) {
          const seg = (parts[persistedSegs] || '').trim();
          if (seg) {
            const saved = await saveAiMessage(chatId, {
              chatId, speaker, content: seg, ts: Date.now(), status: 'ok',
              meta: { turnId, requestId },
            }, turnSavedKeys, diag);
            if (!saved) { persistedSegs++; continue; }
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
      openSeg = normalizeAiMessages([{ speaker, content: openSeg }]).map((m) => m.content)[0] || '';
      // 私聊黑名单检查：末段违规 → 一次重试（仅当末段违规且前面没有已落库分段）
      const blRulesPriv = await getActiveRules();
      if (blRulesPriv.length && openSeg.trim() && persistedSegs === 0) {
        const quoteContents = trigger.quote?.content ? [{ content: trigger.quote.content }] : [];
        const v = findViolations([{ speaker, content: openSeg }], blRulesPriv, quoteContents);
        if (v.length) {
          diag.blacklistViolations = v.length;
          emit('typing', { chatId, speaker });
          const blRetry = await streamChat({
            system: `${ctx.system}\n\n${blacklistRetryInstruction(v)}`,
            messages: ctx.transcript, signal: ac.signal,
          });
          const cleaned = normalizeAiMessages([{ speaker, content: splitPrivateMessages(blRetry.text).join('|||') }]).map((m) => m.content)[0] || '';
          if (cleaned && !findViolations([{ speaker, content: cleaned }], blRulesPriv, quoteContents).length) {
            openSeg = cleaned;
            diag.blacklistRetried = true;
          }
        }
      }
      if (openSeg.trim()) {
        // 私聊主动/提醒轮的新颖性闸门：末段与近期对话高度重复 → 静默（私聊不重试，一次判定）
        if (trigger.kind === 'auto' || trigger.kind === 'nudge') {
          const v = isRepetitiveBatch([{ speaker, content: openSeg }], recent);
          diag.noveltyFirst = v.repetitive ? 'repeat' : 'fresh';
          if (v.repetitive) {
            diag.result = 'skipped:novelty';
            const hint = await addMessage({
              chatId, speaker: 'system', status: 'info',
              content: '（想说的话和最近说过的太像了——没有新内容就不打扰了）',
              ts: Date.now(),
            });
            emit('message-added', { chatId, message: hint });
            emit('round-end', { chatId, ok: true, count: 0, skipped: true });
            return;
          }
        }
        const saved = await saveAiMessage(chatId, {
          chatId, speaker, content: openSeg.trim(), ts: Date.now(), status: 'ok',
          meta: { turnId, requestId },
        }, turnSavedKeys, diag);
        if (saved) {
          emit('message-added', { chatId, message: saved });
          roundMsgs.push(saved);
          await notifyArrival(chatId, saved);
        }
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
    if (!diag.result) diag.result = `ok:${roundMsgs.length}`;
  diag.savedIds = roundMsgs.map((m) => m.id);
  diag.savedCount = roundMsgs.length;
  if (diag.dedupSkipped) console.info(`[wf-gen] ${requestId} 保存 ${roundMsgs.length} 条，幂等跳过 ${diag.dedupSkipped} 条重复`);
  } catch (e) {
    const aborted = ac.signal.aborted;
    // 错误分类：气泡里只放友好文案，技术详情进 meta + 控制台（P3）
    const code = aborted ? 'aborted' : (e.code || 'error');
    const friendly = aborted ? '本轮回复已取消。' : friendlyError(code);
    console.warn(`[chat:${chatId}] ${code}:`, e.message);
    const sysMsg = await addMessage({
      chatId, speaker: 'system', content: friendly,
      ts: Date.now(), status: aborted ? 'info' : 'error',
      meta: { errorCode: code, errorDetail: String(e.message || '').slice(0, 800), turnId, requestId: requestId },
    });
    emit('typing', { chatId, speaker: null });
    emit('stream-delta', { chatId, speaker: null, text: '' });
    emit('message-added', { chatId, message: sysMsg });
    emit('round-end', { chatId, ok: false, error: e.message, code, aborted });
    diag.result = `error:${code}`;
  } finally {
    diag.finishedAt = Date.now();
    diag.durationMs = diag.finishedAt - startedAt;
    pushDiag(diag);
    pending.delete(chatId);
    // 本轮结束（成功/失败/过期）→ 执行该会话的排队触发（串行，读到的是最新历史）
    drainQueue(chatId);
    if (!(queuedTriggers.get(chatId)?.length) && !pending.has(chatId)) busyChats.delete(chatId);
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

// 主动聊天入口（autochat 心跳 / 设置页「现在聊一轮」按钮 / 测试用）：
// 忙时直接跳过——绝不与用户轮或排队轮并发，杜绝旧快照竞态
export function requestAutoRound() {
  if (isPending('group')) return { ok: false, error: '正在回复中' };
  scheduleRound('group', { kind: 'auto' }, { queueIfBusy: false }).catch(() => {});
  return { ok: true };
}
