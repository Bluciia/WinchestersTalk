// 聊天窗口：消息渲染 / 流式气泡 / 输入区 / 表情 / 正在输入 / 滚动位置
import { h, avatarEl, avatarSrc, icon, fmtTime, fmtFull, toast, modal, confirmDialog, actionSheet } from './ui.js';
import { getSettings, getChatMeta, updateChatMeta } from '../settings/state.js';
import { getMessages } from '../storage/repository.js';
import {
  onControllerEvent, sendUserMessage, nudge, cancelRound, retryRound, isPending, setActiveChat,
  editMessage, deleteMessageById, setMessageHidden, regenerateFromMessage,
} from '../chat/controller.js';
import { navigate } from '../router.js';
import { speakerName } from '../chat/canon.js';
import { wireSessionEvents, startSession, stopSession, isSessionActive } from '../chat/autochat-session.js';
import { EMOJI_GROUPS } from './emoji.js';
import { addRule, deleteRule } from '../blacklist/store.js';

const scrollPos = new Map(); // chatId -> scrollTop
let cleanup = [];
let view = null; // 当前聊天视图状态

const HEADERS = {
  group: { title: 'Winchester Family', sub: '' },
  sam: { title: 'Sam Winchester', sub: '' },
  dean: { title: 'Dean Winchester', sub: '' },
};

function nearBottom() {
  if (!view) return true;
  const { msgArea } = view;
  return msgArea.scrollHeight - msgArea.scrollTop - msgArea.clientHeight < 120;
}

function scrollToBottom(force = false) {
  if (!view) return;
  if (force || nearBottom()) {
    requestAnimationFrame(() => { view.msgArea.scrollTop = view.msgArea.scrollHeight; });
  } else {
    view.newMsgPill.classList.add('show');
  }
}

function speakerLabel(speaker) {
  return speaker === 'sam' ? 'Sam' : speaker === 'dean' ? 'Dean' : '';
}

function daySep(ts) {
  const d = new Date(ts);
  const now = new Date();
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  const lab = d.toDateString() === now.toDateString() ? '今天'
    : d.toDateString() === yest.toDateString() ? '昨天'
      : `${d.getMonth() + 1}月${d.getDate()}日`;
  return h('div', { class: 'day-sep' }, [`${lab} ${fmtTime(ts)}`]);
}

function renderMessageEl(m, chatId) {
  if (m.speaker === 'system') {
    const row = h('div', { class: 'msg-row system', dataset: { id: m.id } });
    const inner = h('div', { class: `sys-bubble ${m.status === 'error' ? 'sys-error' : 'sys-info'}` }, [m.content]);
    if (m.status === 'error') {
      inner.append(h('button', {
        class: 'btn btn-small btn-retry',
        onclick: async () => { await retryRound(chatId); },
      }, ['重试']));
      if (m.meta?.errorDetail) {
        inner.append(h('button', {
          class: 'btn btn-small btn-detail-toggle',
          onclick: (ev) => {
            const btn = ev.currentTarget;
            const detail = btn.parentElement.querySelector('.sys-error-detail');
            if (!detail) return;
            const show = detail.classList.toggle('show');
            btn.textContent = show ? '收起详情' : '查看错误详情';
          },
        }, ['查看错误详情']));
        inner.append(h('pre', { class: 'sys-error-detail' }, [
          `[${m.meta.errorCode || 'error'}] ${m.meta.errorDetail}`,
        ]));
      }
    }
    row.append(inner);
    return row;
  }
  const mine = m.speaker === 'user';
  const isGroup = chatId === 'group';
  const hidden = Boolean(m.meta?.hidden);
  const stack = h('div', { class: 'msg-stack' });
  // 引用卡片：实时解析原消息；已删除则显示提示；点击定位
  const q = m.meta?.quote;
  if (q && q.messageId && !hidden) {
    stack.append(h('div', {
      class: 'quote-card',
      onclick: async (ev) => {
        ev.stopPropagation();
        await jumpToMessage(q.messageId);
      },
    }, [buildQuoteCard(q)]));
  }
  stack.append(h('div', {
    class: `bubble ${hidden ? 'bubble-hidden' : ''}`,
    onclick: () => openMessageMenu(m, chatId),
  }, [hidden ? `${speakerName(m.speaker)}撤回了一条消息` : m.content]));
  stack.append(h('div', { class: `msg-meta ${mine ? 'tick' : ''}` }, [
    `${fmtTime(m.ts)}${m.editedAt ? ' · 已编辑' : ''}`,
  ]));
  const row = h('div', { class: `msg-row ${mine ? 'mine' : 'other'} sp-${m.speaker}`, dataset: { id: m.id } });
  // 发信人名在行级（网格内容列第一行）：头像顶部与气泡顶部对齐，名字只占内容列上方
  if (!mine && isGroup) row.append(h('div', { class: 'msg-sender' }, [speakerLabel(m.speaker)]));
  if (!mine) row.append(avatarEl(m.speaker, 34));
  row.append(stack);
  if (mine) row.append(avatarEl('user', 34));
  return row;
}

function quoteSpeakerLabel(sp) {
  return sp === 'user' ? '我' : sp === 'sam' ? 'Sam' : 'Dean';
}

// 同步渲染引用卡片（必须同步：h() 的 children 不能是 Promise——曾因此渲染出 [object Promise]）
function buildQuoteCard(q) {
  const el = h('div', { class: 'quote-card-inner' }, [
    h('span', { class: 'quote-name' }, [`${quoteSpeakerLabel(q.speaker)}：`]),
    h('span', { class: 'quote-text' }, ['']),
  ]);
  const text = String(q.content || '').trim();
  if (text) {
    el.querySelector('.quote-text').textContent = text.length > 56 ? `${text.slice(0, 56)}…` : text;
  } else {
    // 无快照：异步查原消息（有则填内容，无则显示已删除）——不阻塞渲染
    el.querySelector('.quote-text').textContent = '…';
    findMessageById(q.messageId).then((orig) => {
      const t = orig ? String(orig.content).trim() : '';
      el.querySelector('.quote-text').textContent = t ? (t.length > 56 ? `${t.slice(0, 56)}…` : t) : '原消息已删除';
    }).catch(() => { el.querySelector('.quote-text').textContent = '原消息已删除'; });
  }
  return el;
}

async function findMessageById(id) {
  if (!view) return null;
  const { getMessages } = await import('../storage/repository.js');
  const msgs = await getMessages(view.chatId);
  return msgs.find((x) => x.id === id) || null;
}

async function jumpToMessage(id) {
  if (!view) return;
  const row = view.msgArea.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!row) { toast('原消息不在当前加载范围内', 'warn'); return; }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  // 高亮整条消息（气泡+头像行），主题变量着色，动画结束恢复
  const bubble = row.querySelector('.bubble');
  (bubble || row).classList.add('flash-highlight');
  setTimeout(() => (bubble || row).classList.remove('flash-highlight'), 1700);
}

// 消息操作菜单（第二阶段：复制/信息/编辑/撤回/删除/重新生成）
function openMessageMenu(m, chatId) {
  if (!view) return;
  const isAI = m.speaker === 'sam' || m.speaker === 'dean';
  const hidden = Boolean(m.meta?.hidden);
  actionSheet({
    title: `${speakerName(m.speaker)} · ${fmtFull(m.ts)}`,
    items: [
      {
        label: '引用回复',
        onClick: () => {
          if (!view) return;
          view.quoteTarget = { id: m.id, speaker: m.speaker, content: m.content, ts: m.ts };
          renderQuoteBar();
          view.input.focus();
        },
      },
      {
        label: '加入表达黑名单',
        onClick: () => openBlacklistModal(m),
      },
      {
        label: '复制内容',
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(m.content);
            toast('已复制', 'ok');
          } catch {
            toast('复制失败（浏览器限制）', 'warn');
          }
        },
      },
      {
        label: '编辑',
        onClick: () => openEditMessage(m, chatId),
      },
      {
        label: hidden ? '取消撤回（恢复显示）' : '撤回（对 AI 隐藏）',
        onClick: async () => {
          await setMessageHidden(chatId, m.id, !hidden);
        },
      },
      {
        label: '删除这条消息',
        danger: true,
        onClick: async () => {
          const ok = await confirmDialog('删除这条消息？上下文将不再包含它（已生成的记忆和摘要不受影响，可在记忆页清理）。', { danger: true, okLabel: '删除' });
          if (ok) await deleteMessageById(chatId, m.id);
        },
      },
      {
        label: '重新生成回复',
        disabled: !isAI,
        onClick: async () => {
          const r = await regenerateFromMessage(chatId, m.id);
          if (r && !r.ok && r.error) toast(r.error, 'warn');
        },
      },
    ],
  });
}

// 表达黑名单：从消息发起（预填完整内容，可删改成部分文本；来源消息记录）
function openBlacklistModal(m) {
  const content = h('textarea', { class: 'input', rows: 3 }, [m.content]);
  const type = h('select', { class: 'input' }, [
    h('option', { value: 'exact', selected: true }, ['具体表达（禁止这句话及其变体）']),
    h('option', { value: 'habit' }, ['表达习惯（禁止一类说话方式）']),
  ]);
  const scope = h('select', { class: 'input' }, [
    h('option', { value: 'global', selected: true }, ['全局（Sam 和 Dean）']),
    h('option', { value: 'sam' }, ['仅 Sam']),
    h('option', { value: 'dean' }, ['仅 Dean']),
  ]);
  let savedRule = null;
  modal({
    title: '加入表达黑名单',
    body: h('div', { class: 'mem-form' }, [
      h('div', { class: 'field-hint' }, ['可以只保留要禁止的那部分文字'],
      ),
      h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['禁止的表达']), content]),
      h('div', { class: 'field-row' }, [
        h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['类型']), type]),
        h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['适用范围']), scope]),
      ]),
    ]),
    actions: [
      { label: '取消' },
      {
        label: '保存',
        class: 'btn-primary',
        onClick: async () => {
          const text = content.value.trim();
          if (!text) { toast('内容不能为空', 'warn'); return true; }
          savedRule = await addRule({ content: text, type: type.value, scope: scope.value, sourceMessageId: m.id });
          toast('已加入黑名单，下次生成即生效', 'ok', 3500);
          return false;
        },
      },
    ],
    onClose: () => {
      if (savedRule) {
        // 撤销入口：toast 已自动消失则无操作；此处用短确认弹窗代替
      }
    },
  });
  setTimeout(() => { content.focus(); content.select(); }, 60);
}

function openEditMessage(m, chatId) {
  const ta = h('textarea', { class: 'input', rows: 3 }, [m.content]);
  const editResult = h('div', { class: 'test-result' }, ['']);
  modal({
    title: '编辑消息',
    body: h('div', { class: 'mem-form' }, [
      ta,
      h('div', { class: 'field-hint' }, ['「重新生成」会删除这条之后的所有 AI 回复并重新生成；「仅保存」只改文字，不动其他消息。']),
      editResult,
    ]),
    actions: [
      { label: '取消' },
      {
        label: '仅保存',
        class: 'btn-primary',
        onClick: async () => {
          const r = await editMessage(chatId, m.id, ta.value, { regenerateAfter: false });
          if (!r.ok) toast(r.error, 'error');
          return true; // 保持弹窗
        },
      },
      {
        label: '保存并重新生成',
        class: 'btn-primary',
        onClick: async () => {
          const r = await editMessage(chatId, m.id, ta.value, { regenerateAfter: true });
          if (!r.ok) toast(r.error, 'error');
        },
      },
    ],
  });
  setTimeout(() => ta.focus(), 50);
}

// 流式私聊的临时气泡
function ensureLiveBubble(speaker) {
  if (!view || view.chatId !== (speaker === 'sam' ? 'sam' : 'dean')) return null;
  if (!view.liveEl) {
    const row = h('div', { class: `msg-row other sp-${speaker}` });
    const stack = h('div', { class: 'msg-stack' }, [h('div', { class: 'bubble bubble-live', dataset: { live: '1' } }, [''])]);
    row.append(stack);
    view.msgArea.append(row);
    view.liveEl = row;
  }
  return view.liveEl;
}

function removeLiveBubble() {
  if (view && view.liveEl) {
    view.liveEl.remove();
    view.liveEl = null;
  }
}

function setTyping(speaker) {
  if (!view) return;
  if (!speaker) {
    if (view.typingEl) { view.typingEl.remove(); view.typingEl = null; }
    return;
  }
  if (!view.typingEl) {
    const row = h('div', { class: `msg-row other typing-row sp-${speaker}` });
    const stack = h('div', { class: 'msg-stack' });
    stack.append(h('div', { class: 'bubble typing-bubble' }, [
      h('span', { class: 'dot' }), h('span', { class: 'dot' }), h('span', { class: 'dot' }),
    ]));
    // 与 renderMessageEl 相同的行级结构：名字占内容列第一行，头像与气泡同排
    if (view.chatId === 'group') row.append(h('div', { class: 'msg-sender' }, [speakerLabel(speaker)]));
    row.append(avatarEl(speaker, 34));
    row.append(stack);
    view.typingEl = row;
    view.msgArea.append(view.typingEl);
  } else {
    // 更新正在输入的人（群聊中换人）
    view.typingEl.className = `msg-row other typing-row sp-${speaker}`;
    const sender = view.typingEl.querySelector('.msg-sender');
    if (sender && view.chatId === 'group') sender.textContent = speakerLabel(speaker);
  }
  scrollToBottom();
}

function appendMessage(m) {
  if (!view || m.chatId !== view.chatId) return;
  removeLiveBubble();
  // 同 id 已有行 → 原位替换（防御任何上游重复 emit 造成同一消息渲染多份）
  const existing = view.msgArea.querySelector(`[data-id="${CSS.escape(m.id)}"]`);
  if (existing) {
    existing.replaceWith(renderMessageEl(m, view.chatId));
    return;
  }
  const last = view.lastTs;
  if (!last || m.ts - last > 10 * 60 * 1000) view.msgArea.append(daySep(m.ts));
  view.lastTs = m.ts;
  view.msgArea.append(renderMessageEl(m, view.chatId));
  scrollToBottom();
}

function updateComposerState() {
  if (!view) return;
  const busy = isPending(view.chatId);
  const hasText = Boolean(view.input.value.trim());
  if (busy) {
    // 等待回复期间按钮变成「取消」，始终可点
    view.sendBtn.disabled = false;
    view.sendBtn.replaceChildren(icon('close', 18));
    view.sendBtn.title = '取消本轮回复';
  } else {
    view.sendBtn.disabled = !hasText;
    view.sendBtn.replaceChildren(icon('send', 20));
    view.sendBtn.title = '发送';
  }
  view.sendBtn.classList.toggle('busy', busy);
}

async function doSend() {
  if (!view) return;
  const text = view.input.value.trim();
  if (!text) return;
  if (isPending(view.chatId)) {
    cancelRound(view.chatId);
    return;
  }
  // 结构化 @：菜单选择的目标 + 文本兜底解析（@sam/@dean/@所有人/@all）
  const mentions = new Set(view.pendingMentions);
  const t = text.toLowerCase();
  if (/@(所有人|all)/.test(t)) mentions.add('all');
  if (/@sam/.test(t)) mentions.add('sam');
  if (/@dean/.test(t)) mentions.add('dean');
  const quote = view.quoteTarget
    ? { messageId: view.quoteTarget.id, speaker: view.quoteTarget.speaker, content: view.quoteTarget.content, ts: view.quoteTarget.ts }
    : null;
  view.input.value = '';
  autosize();
  view.emojiPanel.classList.remove('show');
  clearQuote();
  hideMentionMenu();
  const r = await sendUserMessage(view.chatId, text, { mentions: [...mentions], quote });
  if (!r.ok && r.error) toast(r.error, 'warn');
  updateComposerState();
}

function clearQuote() {
  if (!view) return;
  view.quoteTarget = null;
  renderQuoteBar();
}

function renderQuoteBar() {
  if (!view) return;
  if (view.quoteBar) { view.quoteBar.remove(); view.quoteBar = null; }
  if (!view.quoteTarget) return;
  const q = view.quoteTarget;
  view.quoteBar = h('div', { class: 'quote-bar' }, [
    avatarEl(q.speaker, 26),
    h('div', { class: 'quote-bar-body' }, [
      h('div', { class: 'quote-bar-title' }, [`正在回复 ${speakerLabel(q.speaker)}`]),
      h('div', { class: 'quote-bar-text' }, [`${String(q.content).slice(0, 48)}${String(q.content).length > 48 ? '…' : ''}`]),
    ]),
    h('button', { class: 'quote-bar-cancel', onclick: clearQuote, title: '取消引用' }, ['✕']),
  ]);
  view.composer.insertBefore(view.quoteBar, view.composerRow);
}

// ---- @ 成员菜单 ----
const MEMBER_ROWS = [
  { id: 'sam', title: 'Sam Winchester', hint: '山姆' },
  { id: 'dean', title: 'Dean Winchester', hint: '迪恩' },
];

function showMentionMenu(matchText) {
  if (!view) return;
  hideMentionMenu();
  const profile = getSettings().profile;
  const rows = MEMBER_ROWS.map((mrow) => {
    const nick = mrow.id === 'sam' ? (getSettings().addresses?.userToSam || '') : (getSettings().addresses?.userToDean || '');
    return {
      ...mrow,
      label: `@${nick && nick.length <= 6 ? nick + ' · ' : ''}${mrow.id === 'sam' ? 'Sam' : 'Dean'}`,
    };
  });
  view.composer.insertBefore(view.mentionMenu = h('div', { class: 'mention-menu' }, [
    ...rows.map((r) => h('div', {
      class: 'mention-row',
      onclick: () => {
        insertMention(r.id, r.title);
        hideMentionMenu();
      },
    }, [
      avatarEl(r.id, 30),
      h('div', { class: 'mention-body' }, [
        h('div', { class: 'mention-label' }, [r.label]),
        h('div', { class: 'mention-sub' }, [r.title]),
      ]),
    ])),
    h('div', {
      class: 'mention-row',
      onclick: () => { insertMention('all', '所有人'); hideMentionMenu(); },
    }, [
      avatarEl('group', 30),
      h('div', { class: 'mention-body' }, [
        h('div', { class: 'mention-label' }, ['@所有人']),
        h('div', { class: 'mention-sub' }, ['两人都会收到，谁自然谁回']),
      ]),
    ]),
  ], null), view.composerRow);
}

function hideMentionMenu() {
  if (view && view.mentionMenu) { view.mentionMenu.remove(); view.mentionMenu = null; }
}

function insertMention(id, display) {
  if (!view) return;
  const t = view.input;
  const pos = t.selectionStart ?? t.value.length;
  // 删掉触发用的 @（含半截输入）
  const before = t.value.slice(0, pos).replace(/@[^@\s]{0,12}$/, '');
  const after = t.value.slice(pos);
  const insert = `@${id === 'all' ? '所有人' : (id === 'sam' ? 'Sam' : 'Dean')} `;
  t.value = before + insert + after;
  const np = (before + insert).length;
  t.focus();
  t.setSelectionRange(np, np);
  view.pendingMentions.add(id);
  autosize();
  updateComposerState();
}

function checkMentionTrigger() {
  if (!view) return;
  const t = view.input;
  const pos = t.selectionStart ?? t.value.length;
  const before = t.value.slice(0, pos);
  const m = before.match(/@([^@\n]{0,12})$/);
  if (m) showMentionMenu(m[1]);
  else hideMentionMenu();
}

function autosize() {
  if (!view) return;
  const t = view.input;
  t.style.height = 'auto';
  t.style.height = `${Math.min(120, t.scrollHeight)}px`;
}

function buildFauxStatusbar() {
  const clock = h('span', { class: 'fsb-time' }, [fmtTime(Date.now())]);
  setInterval(() => { clock.textContent = fmtTime(Date.now()); }, 30000);
  return h('div', { class: 'faux-statusbar' }, [
    h('span', { class: 'fsb-carrier' }, ['Winchester']),
    clock,
    h('span', { class: 'fsb-icons' }, ['▂▄▆ 📶 🔋']),
  ]);
}

export async function renderChatView(container, chatId) {
  destroy();
  setActiveChat(chatId);
  const isGroup = chatId === 'group';
  const settings = getSettings();

  const msgArea = h('main', { class: 'messages', id: 'msgArea' });
  const input = h('textarea', { class: 'composer-input', rows: 1, placeholder: '发消息…', enterkeyhint: 'send' });
  const sendBtn = h('button', { class: 'send-btn', title: '发送' }, [icon('send', 20)]);
  const emojiBtn = h('button', { class: 'icon-btn emoji-btn', title: '表情' }, [icon('emoji', 22)]);
  const emojiPanel = buildEmojiPanel((emoji) => {
    insertEmojiAt(input, emoji);
    autosize();
    updateComposerState();
  });
  const newMsgPill = h('button', { class: 'new-msg-pill', onclick: () => scrollToBottom(true) }, [icon('chevronDown', 13), ' 新消息']);

  const header = h('header', { class: 'chat-header' }, [
    h('button', { class: 'hdr-btn hdr-back', onclick: () => navigate('#/home') }, [
      h('span', { class: 'back-arrow' }, ['‹']),
      h('span', { class: 'back-label' }, ['信息']),
    ]),
    h('div', { class: 'hdr-center', onclick: () => navigate('#/settings/relationship') }, [
      h('img', { class: 'hdr-avatar', src: avatarSrc(isGroup ? 'group' : chatId), alt: '' }),
      h('div', { class: 'hdr-texts' }, [
        h('div', { class: 'hdr-title' }, [HEADERS[chatId].title]),
        h('div', { class: 'hdr-sub' }, [HEADERS[chatId].sub]),
      ]),
    ]),
    h('div', { class: 'hdr-right' }, [
      isGroup ? h('button', {
        class: 'hdr-btn hdr-bystander',
        title: '旁观模式：他们俩自己聊，你随时可以插话（也可以直接发「你们俩聊会儿」）',
        onclick: () => {
          if (isSessionActive()) {
            stopSession('已退出旁观模式');
            toast('旁观模式已关闭', 'ok');
          } else {
            startSession();
            toast('旁观模式：让他们俩聊一会儿，你随时插话', 'ok');
          }
          updateBystanderBtn();
        },
      }, [icon('eye', 16), ' 旁观']) : null,
      h('button', {
        class: 'hdr-btn hdr-nudge',
        title: isGroup ? '让他们俩聊聊天（不需要你发言）' : '让 TA 主动说句话',
        onclick: () => {
          const r = nudge(chatId);
          if (r && !r.ok && r.error) toast(r.error, 'warn');
        },
      }, [icon('chat', 16), isGroup ? ' 聊聊' : ' 说话']),
    ]),
  ]);

  const composerRow = h('div', { class: 'composer-row' }, [
    emojiBtn,
    h('div', { class: 'input-wrap' }, [input]),
    sendBtn,
  ]);
  const composer = h('footer', { class: 'composer' }, [composerRow]);

  const screen = h('div', { class: `screen chat-screen`, dataset: { chat: chatId } }, [
    buildFauxStatusbar(),
    header,
    h('div', { class: 'msg-area-wrap' }, [msgArea, newMsgPill]),
    emojiPanel,
    composer,
  ]);
  container.append(screen);

  view = {
    chatId, msgArea, input, sendBtn, emojiPanel, newMsgPill, composer, composerRow,
    liveEl: null, typingEl: null, lastTs: 0,
    quoteTarget: null,        // 待发送的引用 {id, speaker, content, ts}
    pendingMentions: new Set(), // 结构化 @ 目标（内部 ID）
    quoteBar: null, mentionMenu: null,
  };

  // 渲染历史消息
  const msgs = await getMessages(chatId);
  for (const m of msgs) {
    if (!view.lastTs || m.ts - view.lastTs > 10 * 60 * 1000) msgArea.append(daySep(m.ts));
    view.lastTs = m.ts;
    msgArea.append(renderMessageEl(m, chatId));
  }

  // 恢复滚动位置（新会话则到底部）
  const saved = scrollPos.get(chatId);
  requestAnimationFrame(() => {
    if (saved && saved > 0 && msgArea.scrollHeight > msgArea.clientHeight + 40) {
      msgArea.scrollTop = saved;
    } else {
      msgArea.scrollTop = msgArea.scrollHeight;
    }
  });

  // 空会话提示（本地系统提示，非伪造的 AI 回复）
  if (!msgs.length) {
    const hint = chatId === 'group'
      ? '欢迎来到家庭群聊。直接发消息，或点右上角「🎲 聊聊」让 Sam 和 Dean 先开口。'
      : `这里是和 ${chatId === 'sam' ? 'Sam' : 'Dean'} 的私聊。你们在群聊和另一个私聊里的共同记忆会保留。`;
    msgArea.append(h('div', { class: 'msg-row system' }, [
      h('div', { class: 'sys-bubble sys-info' }, [hint]),
    ]));
  }

  function updateBystanderBtn() {
    const btn = screen.querySelector('.hdr-bystander');
    if (btn) btn.classList.toggle('active', isSessionActive());
  }
  updateBystanderBtn();
  wireSessionEvents((msg, type) => toast(msg, type));

  // 清除未读
  const meta = getChatMeta(chatId);
  if (meta.unread) {
    meta.unread = 0;
    await updateChatMeta(chatId, { unread: 0 });
  }

  // ---- 事件绑定 ----
  sendBtn.addEventListener('click', doSend);
  input.addEventListener('input', () => { autosize(); updateComposerState(); checkMentionTrigger(); });
  input.addEventListener('blur', () => setTimeout(hideMentionMenu, 180));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { hideMentionMenu(); clearQuote(); }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !window.matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      doSend();
    }
  });
  emojiBtn.addEventListener('click', () => {
    view.emojiPanel.classList.toggle('show');
  });
  msgArea.addEventListener('scroll', () => {
    scrollPos.set(chatId, msgArea.scrollTop);
    if (nearBottom()) view.newMsgPill.classList.remove('show');
  });

  updateComposerState();

  cleanup.push(onControllerEvent((ev) => {
    if (ev.chatId !== chatId) return;
    if (ev.type === 'typing') setTyping(ev.speaker);
    else if (ev.type === 'message-added') appendMessage(ev.message);
    else if (ev.type === 'message-updated') {
      const el = view?.msgArea.querySelector(`[data-id="${ev.message?.id}"]`);
      if (el) el.replaceWith(renderMessageEl(ev.message, chatId));
    } else if (ev.type === 'message-removed') {
      view?.msgArea.querySelector(`[data-id="${ev.id}"]`)?.remove();
    }
    else if (ev.type === 'stream-delta') {
      if (ev.speaker && ev.chatId !== 'group') {
        const el = ensureLiveBubble(ev.speaker);
        if (el) {
          el.querySelector('.bubble').textContent = ev.text || '';
          scrollToBottom();
        }
      }
    } else if (ev.type === 'round-start' || ev.type === 'round-end') {
      updateComposerState();
    }
  }));
}

function buildEmojiPanel(insert) {
  const tabs = h('div', { class: 'emoji-tabs' });
  const grid = h('div', { class: 'emoji-grid' });
  const panel = h('div', { class: 'emoji-panel' }, [tabs, grid]);
  const groups = EMOJI_GROUPS;
  let active = 0;
  function show(i) {
    active = i;
    tabs.innerHTML = '';
    grid.innerHTML = '';
    groups.forEach((g, gi) => {
      tabs.append(h('button', {
        class: `emoji-tab ${gi === active ? 'active' : ''}`,
        onclick: () => show(gi),
      }, [g.name]));
    });
    for (const e of groups[active].items) {
      grid.append(h('button', {
        class: 'emoji-item',
        onclick: () => insert(e),
      }, [e]));
    }
  }
  show(0);
  return panel;
}

function insertEmojiAt(input, emoji) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
  const pos = start + emoji.length;
  input.focus();
  input.setSelectionRange(pos, pos);
}

export function destroy() {
  for (const fn of cleanup) fn();
  cleanup = [];
  hideMentionMenu();
  if (view) {
    scrollPos.set(view.chatId, view.msgArea.scrollTop);
    setActiveChat(null);
    view = null;
  }
}

// 调试探针（测试用）
export function _debugView() {
  return view ? { chatId: view.chatId, rows: view.msgArea.querySelectorAll('.msg-row').length } : null;
}
