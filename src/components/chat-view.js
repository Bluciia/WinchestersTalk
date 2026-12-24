// 聊天窗口：消息渲染 / 流式气泡 / 输入区 / 表情 / 正在输入 / 滚动位置
import { h, avatarEl, avatarSrc, icon, fmtTime, toast } from './ui.js';
import { getSettings, getChatMeta, updateChatMeta } from '../settings/state.js';
import { getMessages } from '../storage/repository.js';
import { onControllerEvent, sendUserMessage, nudge, cancelRound, retryRound, isPending, setActiveChat } from '../chat/controller.js';
import { navigate } from '../router.js';
import { EMOJI_GROUPS } from './emoji.js';

const scrollPos = new Map(); // chatId -> scrollTop
let cleanup = [];
let view = null; // 当前聊天视图状态

const HEADERS = {
  group: { title: 'Winchester Family', sub: 'Sam · Dean · 你' },
  sam: { title: 'Sam Winchester', sub: 'iMessage' },
  dean: { title: 'Dean Winchester', sub: 'iMessage' },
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
    }
    row.append(inner);
    return row;
  }
  const mine = m.speaker === 'user';
  const isGroup = chatId === 'group';
  const stack = h('div', { class: 'msg-stack' });
  if (!mine && isGroup) stack.append(h('div', { class: 'msg-sender' }, [speakerLabel(m.speaker)]));
  stack.append(h('div', { class: 'bubble' }, [m.content]));
  stack.append(h('div', { class: `msg-meta ${mine ? 'tick' : ''}` }, [fmtTime(m.ts)]));
  const row = h('div', { class: `msg-row ${mine ? 'mine' : 'other'} sp-${m.speaker}`, dataset: { id: m.id } });
  if (!mine && isGroup) row.append(avatarEl(m.speaker, 34));
  row.append(stack);
  return row;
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
    view.typingEl = h('div', { class: `msg-row other typing-row sp-${speaker}` });
    const stack = h('div', { class: 'msg-stack' });
    if (view.chatId === 'group') stack.append(h('div', { class: 'msg-sender' }, [speakerLabel(speaker)]));
    stack.append(h('div', { class: 'bubble typing-bubble' }, [
      h('span', { class: 'dot' }), h('span', { class: 'dot' }), h('span', { class: 'dot' }),
    ]));
    if (view.chatId === 'group') view.typingEl.append(avatarEl(speaker, 34));
    view.typingEl.append(stack);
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
  view.input.value = '';
  autosize();
  view.emojiPanel.classList.remove('show');
  const r = await sendUserMessage(view.chatId, text);
  if (!r.ok && r.error) toast(r.error, 'warn');
  updateComposerState();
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
  const input = h('textarea', { class: 'composer-input', rows: 1, placeholder: isGroup ? '发消息…' : 'iMessage', enterkeyhint: 'send' });
  const sendBtn = h('button', { class: 'send-btn', title: '发送' }, [icon('send', 20)]);
  const emojiBtn = h('button', { class: 'icon-btn emoji-btn', title: '表情' }, [icon('emoji', 22)]);
  const emojiPanel = buildEmojiPanel((emoji) => {
    insertEmojiAt(input, emoji);
    autosize();
    updateComposerState();
  });
  const newMsgPill = h('button', { class: 'new-msg-pill', onclick: () => scrollToBottom(true) }, ['↓ 新消息']);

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
      h('button', {
        class: 'hdr-btn hdr-nudge',
        title: isGroup ? '让他们俩聊聊天（不需要你发言）' : `让 TA 主动说句话`,
        onclick: () => {
          const r = nudge(chatId);
          if (r && !r.ok && r.error) toast(r.error, 'warn');
        },
      }, [isGroup ? '🎲 聊聊' : '💬']),
    ]),
  ]);

  const composer = h('footer', { class: 'composer' }, [
    emojiBtn,
    h('div', { class: 'input-wrap' }, [input]),
    sendBtn,
  ]);

  const screen = h('div', { class: `screen chat-screen`, dataset: { chat: chatId } }, [
    buildFauxStatusbar(),
    header,
    h('div', { class: 'msg-area-wrap' }, [msgArea, newMsgPill]),
    emojiPanel,
    composer,
  ]);
  container.append(screen);

  view = {
    chatId, msgArea, input, sendBtn, emojiPanel, newMsgPill,
    liveEl: null, typingEl: null, lastTs: 0,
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

  // 清除未读
  const meta = getChatMeta(chatId);
  if (meta.unread) {
    meta.unread = 0;
    await updateChatMeta(chatId, { unread: 0 });
  }

  // ---- 事件绑定 ----
  sendBtn.addEventListener('click', doSend);
  input.addEventListener('input', () => { autosize(); updateComposerState(); });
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
    else if (ev.type === 'message-removed') {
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
