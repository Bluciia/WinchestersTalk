// 家庭记忆管理：查看 / 添加 / 编辑 / 删除 / 置顶 / 筛选 / 来源展示
import { h, toast, confirmDialog, modal, fmtFull } from './ui.js';
import { listMemories, addMemory, updateMemory, deleteMemory, memoryStats, sourceLabel } from '../memory/store.js';
import { navigate } from '../router.js';

const PEOPLE_LABELS = { user: '我', sam: 'Sam', dean: 'Dean' };

let filterState = { source: '', search: '', pinnedOnly: false, minImportance: 0 };

function peopleText(m) {
  const arr = (m.people || []).map((p) => PEOPLE_LABELS[p] || p);
  return arr.length ? arr.join('、') : '';
}

function importanceStars(n) {
  return '★'.repeat(n || 0) + '☆'.repeat(5 - (n || 0));
}

function editModal(mem, onSaved) {
  const isNew = !mem;
  const content = h('textarea', { class: 'input', rows: 3, placeholder: '例如：她的期中考试进步了十名（2026年12月）' }, [mem?.content || '']);
  const importance = h('select', { class: 'input' }, [1, 2, 3, 4, 5].map((n) => h('option', {
    value: String(n),
    selected: (mem?.importance || 3) === n,
  }, [`${n} ${importanceStars(n)}`])));
  const source = h('select', { class: 'input' }, [
    h('option', { value: 'manual', selected: !mem || mem.sourceChat === 'manual' }, ['手动添加']),
    h('option', { value: 'group', selected: mem?.sourceChat === 'group' }, ['来自群聊']),
    h('option', { value: 'sam', selected: mem?.sourceChat === 'sam' }, ['来自 Sam 私聊']),
    h('option', { value: 'dean', selected: mem?.sourceChat === 'dean' }, ['来自 Dean 私聊']),
  ]);
  const people = h('input', { class: 'input', type: 'text', value: (mem?.people || []).join(','), placeholder: '相关人物，逗号分隔：user,sam,dean' });
  const pinned = h('input', { type: 'checkbox', id: 'mem-pinned' });
  pinned.checked = Boolean(mem?.pinned);

  const body = h('div', { class: 'mem-form' }, [
    h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['记忆内容']), content]),
    h('div', { class: 'field-row' }, [
      h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['重要度']), importance]),
      h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['来源']), source]),
    ]),
    h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['相关人物']), people]),
    h('label', { class: 'check-row' }, [pinned, h('span', {}, ['重要记忆（置顶，每次对话都会参考）'])]),
  ]);

  modal({
    title: isNew ? '添加家庭记忆' : '编辑记忆',
    body,
    actions: [
      { label: '取消' },
      {
        label: '保存',
        class: 'btn-primary',
        onClick: async () => {
          const text = content.value.trim();
          if (!text) { toast('记忆内容不能为空', 'warn'); return true; }
          const data = {
            content: text,
            importance: Number(importance.value) || 3,
            sourceChat: source.value,
            people: people.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
            pinned: pinned.checked,
          };
          if (isNew) await addMemory(data);
          else await updateMemory(mem.id, data);
          toast('已保存', 'ok');
          onSaved();
        },
      },
    ],
  });
}

async function renderList(wrap) {
  wrap.innerHTML = '';
  const [memories, stats] = await Promise.all([
    listMemories({
      source: filterState.source || undefined,
      search: filterState.search || undefined,
      pinnedOnly: filterState.pinnedOnly || undefined,
      minImportance: filterState.minImportance || undefined,
    }),
    memoryStats(),
  ]);

  wrap.append(h('div', { class: 'mem-stats' }, [
    `共 ${stats.total} 条记忆 · 置顶 ${stats.pinned} · 群聊 ${stats.bySource.group || 0} · Sam私聊 ${stats.bySource.sam || 0} · Dean私聊 ${stats.bySource.dean || 0} · 手动 ${stats.bySource.manual || 0}`,
  ]));

  if (!memories.length) {
    wrap.append(h('div', { class: 'mem-empty' }, [
      '还没有符合条件的记忆。',
      h('div', { class: 'type-desc' }, ['和 Sam、Dean 聊天时会自动沉淀重要的事；也可以点右上角手动添加。']),
    ]));
    return;
  }

  for (const m of memories) {
    wrap.append(h('div', { class: `mem-card ${m.pinned ? 'pinned' : ''}` }, [
      h('div', { class: 'mem-content' }, [m.content]),
      h('div', { class: 'mem-meta' }, [
        h('span', { class: 'mem-src' }, [sourceLabel(m.sourceChat)]),
        h('span', {}, [fmtFull(m.createdAt)]),
        h('span', { class: 'mem-imp' }, [importanceStars(m.importance)]),
        peopleText(m) ? h('span', {}, [peopleText(m)]) : null,
      ]),
      h('div', { class: 'mem-actions' }, [
        h('button', {
          class: `btn btn-small ${m.pinned ? 'btn-primary-ghost' : ''}`,
          title: m.pinned ? '取消置顶' : '置顶为重要记忆',
          onclick: async () => { await updateMemory(m.id, { pinned: !m.pinned }); renderList(wrap); },
        }, [m.pinned ? '★ 已置顶' : '☆ 置顶']),
        h('button', { class: 'btn btn-small', onclick: () => editModal(m, () => renderList(wrap)) }, ['编辑']),
        h('button', {
          class: 'btn btn-small btn-danger-ghost',
          onclick: async () => {
            const ok = await confirmDialog('删除这条记忆？', { danger: true, okLabel: '删除' });
            if (ok) { await deleteMemory(m.id); toast('已删除', 'ok'); renderList(wrap); }
          },
        }, ['删除']),
      ]),
    ]));
  }
}

export function renderMemoryView(container) {
  const listWrap = h('div', { class: 'mem-list' });
  const searchInput = h('input', {
    class: 'input mem-search',
    type: 'search',
    placeholder: '搜索记忆…',
    oninput: () => { filterState.search = searchInput.value.trim(); renderList(listWrap); },
  });
  const sourceSelect = h('select', {
    class: 'input mem-filter',
    onchange: () => { filterState.source = sourceSelect.value; renderList(listWrap); },
  }, [
    h('option', { value: '' }, ['全部来源']),
    h('option', { value: 'group' }, ['群聊']),
    h('option', { value: 'sam' }, ['Sam 私聊']),
    h('option', { value: 'dean' }, ['Dean 私聊']),
    h('option', { value: 'manual' }, ['手动添加']),
  ]);
  const pinnedCheck = h('input', { type: 'checkbox', id: 'pinned-only', onchange: () => { filterState.pinnedOnly = pinnedCheck.checked; renderList(listWrap); } });

  container.append(h('div', { class: 'screen memory-screen' }, [
    h('header', { class: 'chat-header' }, [
      h('button', { class: 'hdr-btn hdr-back', onclick: () => navigate('#/home') }, [
        h('span', { class: 'back-arrow' }, ['‹']),
        h('span', { class: 'back-label' }, ['返回']),
      ]),
      h('div', { class: 'hdr-center' }, [
        h('div', { class: 'hdr-texts' }, [h('div', { class: 'hdr-title' }, ['家庭共同记忆'])]),
      ]),
      h('div', { class: 'hdr-right' }, [
        h('button', { class: 'hdr-btn', title: '添加记忆', onclick: () => editModal(null, () => renderList(listWrap)) }, ['＋ 添加']),
      ]),
    ]),
    h('main', { class: 'settings-body mem-body' }, [
      h('div', { class: 'settings-note' }, [
        '这些记忆在群聊和两个私聊之间共享，Sam 和 Dean 都能想起。来源决定他们提起时的分寸。',
      ]),
      h('div', { class: 'mem-toolbar' }, [searchInput, sourceSelect, h('label', { class: 'check-row small' }, [pinnedCheck, h('span', {}, ['只看置顶'])])]),
      listWrap,
    ]),
  ]));

  renderList(listWrap);
}
