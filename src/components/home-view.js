// 首页：三个聊天入口 + 记忆 / 设置
import { h, avatarEl, fmtListTime, icon } from './ui.js';
import { getSettings, getChatMeta } from '../settings/state.js';
import { getMessages } from '../storage/repository.js';
import { speakerName } from '../chat/canon.js';
import { navigate } from '../router.js';

const CHAT_ORDER = ['group', 'sam', 'dean'];
const SUBTITLES = {
  group: 'Sam · Dean · 你',
  sam: '只有你和 Sam',
  dean: '只有你和 Dean',
};

export async function renderHome(container) {
  const settings = getSettings();
  const list = h('div', { class: 'chat-list' });

  for (const chatId of CHAT_ORDER) {
    const msgs = await getMessages(chatId);
    const last = msgs[msgs.length - 1];
    const meta = getChatMeta(chatId);
    const unread = meta.unread || 0;
    const title = chatId === 'group' ? 'Winchester Family' : chatId === 'sam' ? 'Sam Winchester' : 'Dean Winchester';
    let preview = '还没有消息，打个招呼吧';
    let time = '';
    if (last) {
      preview = last.speaker === 'system' ? last.content.replace(/^⚠\s*/, '⚠ ') : last.content;
      if (chatId === 'group' && (last.speaker === 'sam' || last.speaker === 'dean')) {
        preview = `${speakerName(last.speaker)}：${last.content}`;
      }
      time = fmtListTime(last.ts);
    }
    const item = h('div', {
      class: `chat-item ${unread ? 'has-unread' : ''}`,
      dataset: { chat: chatId },
      onclick: () => navigate(`#/chat/${chatId}`),
    }, [
      avatarEl(chatId === 'group' ? 'group' : chatId, 52),
      h('div', { class: 'chat-item-body' }, [
        h('div', { class: 'ci-row1' }, [
          h('span', { class: 'ci-name' }, [title]),
          h('span', { class: 'ci-time' }, [time]),
        ]),
        h('div', { class: 'ci-row2' }, [
          h('span', { class: 'ci-preview' }, [preview]),
          unread ? h('span', { class: 'ci-badge' }, [String(unread)]) : null,
        ]),
        h('div', { class: 'ci-sub' }, [SUBTITLES[chatId]]),
      ]),
    ]);
    list.append(item);
  }

  container.append(
    h('header', { class: 'home-header' }, [
      h('div', { class: 'home-title' }, ['Winchester Family']),
      h('div', { class: 'home-actions' }, [
        h('button', { class: 'icon-btn', title: '家庭记忆', onclick: () => navigate('#/memory') }, [icon('brain', 21)]),
        h('button', { class: 'icon-btn', title: '设置', onclick: () => navigate('#/settings') }, [icon('settings', 21)]),
      ]),
    ]),
    list,
  );
}
