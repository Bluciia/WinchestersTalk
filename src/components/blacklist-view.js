// 表达黑名单管理页（#/blacklist）：列表 / 新增 / 编辑 / 删除 / 停用 / 搜索 / 筛选
import { h, toast, confirmDialog, modal, fmtFull, icon } from './ui.js';
import { listRules, addRule, updateRule, deleteRule } from '../blacklist/store.js';
import { navigate } from '../router.js';

const TYPE_LABELS = { exact: '具体表达', habit: '表达习惯' };
const SCOPE_LABELS = { global: '全局', sam: '仅 Sam', dean: '仅 Dean' };

let filterState = { search: '', type: '', scope: '' };

function editModal(rule, onSaved) {
  const isNew = !rule;
  const content = h('textarea', { class: 'input', rows: 2, placeholder: isNew ? '要禁止的表达或规则，例如：这账我得跟你算算' : '' }, [rule?.content || '']);
  const type = h('select', { class: 'input' }, [
    h('option', { value: 'exact', selected: !rule || rule.type === 'exact' }, ['具体表达（禁止这句话及其变体）']),
    h('option', { value: 'habit', selected: rule?.type === 'habit' }, ['表达习惯（禁止一类说话方式）']),
  ]);
  const scope = h('select', { class: 'input' }, [
    h('option', { value: 'global', selected: !rule || rule.scope === 'global' }, ['全局（Sam 和 Dean）']),
    h('option', { value: 'sam', selected: rule?.scope === 'sam' }, ['仅 Sam']),
    h('option', { value: 'dean', selected: rule?.scope === 'dean' }, ['仅 Dean']),
  ]);
  const note = h('input', { class: 'input', type: 'text', value: rule?.note || '', placeholder: '补充说明（可选，帮模型理解约束范围）' });

  modal({
    title: isNew ? '添加黑名单规则' : '编辑规则',
    body: h('div', { class: 'mem-form' }, [
      h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['规则内容']), content]),
      h('div', { class: 'field-row' }, [
        h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['类型']), type]),
        h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['适用范围']), scope]),
      ]),
      h('div', { class: 'field' }, [h('label', { class: 'field-label' }, ['说明']), note]),
    ]),
    actions: [
      { label: '取消' },
      {
        label: '保存',
        class: 'btn-primary',
        onClick: async () => {
          const text = content.value.trim();
          if (!text) { toast('规则内容不能为空', 'warn'); return true; }
          const data = { content: text, type: type.value, scope: scope.value, note: note.value.trim() };
          if (isNew) await addRule(data);
          else await updateRule(rule.id, data);
          toast('已保存，下次生成即生效', 'ok');
          onSaved();
        },
      },
    ],
  });
  setTimeout(() => content.focus(), 50);
}

async function renderList(wrap) {
  wrap.innerHTML = '';
  const rules = await listRules({
    search: filterState.search || undefined,
    type: filterState.type || undefined,
    scope: filterState.scope || undefined,
  });
  const disabledCount = rules.filter((r) => !r.enabled).length;
  wrap.append(h('div', { class: 'mem-stats' }, [
    `共 ${rules.length} 条规则${disabledCount ? ` · 停用 ${disabledCount}` : ''}`,
  ]));
  if (!rules.length) {
    wrap.append(h('div', { class: 'mem-empty' }, [
      '还没有黑名单规则。',
      h('div', { class: 'type-desc' }, ['聊天里点消息 →「加入表达黑名单」，或点右上角手动添加。']),
    ]));
    return;
  }
  for (const r of rules) {
    wrap.append(h('div', { class: `mem-card ${r.enabled ? '' : 'disabled-rule'}` }, [
      h('div', { class: 'mem-content' }, [r.content]),
      h('div', { class: 'mem-meta' }, [
        h('span', { class: 'mem-src' }, [TYPE_LABELS[r.type] || r.type]),
        h('span', { class: 'mem-scope' }, [SCOPE_LABELS[r.scope] || r.scope]),
        h('span', {}, [fmtFull(r.createdAt)]),
        r.note ? h('span', { class: 'mem-imp-note' }, [r.note]) : null,
      ]),
      h('div', { class: 'mem-actions' }, [
        h('button', {
          class: `btn btn-small ${r.enabled ? '' : 'btn-primary-ghost'}`,
          onclick: async () => { await updateRule(r.id, { enabled: !r.enabled }); renderList(wrap); },
        }, [r.enabled ? '停用' : '启用']),
        h('button', { class: 'btn btn-small', onclick: () => editModal(r, () => renderList(wrap)) }, ['编辑']),
        h('button', {
          class: 'btn btn-small btn-danger-ghost',
          onclick: async () => {
            const ok = await confirmDialog('删除这条规则？删除后该表达不再受限。', { danger: true, okLabel: '删除' });
            if (ok) { await deleteRule(r.id); toast('已删除', 'ok'); renderList(wrap); }
          },
        }, ['删除']),
      ]),
    ]));
  }
}

export function renderBlacklistView(container) {
  const listWrap = h('div', { class: 'mem-list' });
  const searchInput = h('input', {
    class: 'input mem-search', type: 'search', placeholder: '搜索规则…',
    oninput: () => { filterState.search = searchInput.value.trim(); renderList(listWrap); },
  });
  const typeSelect = h('select', {
    class: 'input mem-filter',
    onchange: () => { filterState.type = typeSelect.value; renderList(listWrap); },
  }, [
    h('option', { value: '' }, ['全部类型']),
    h('option', { value: 'exact' }, ['具体表达']),
    h('option', { value: 'habit' }, ['表达习惯']),
  ]);
  const scopeSelect = h('select', {
    class: 'input mem-filter',
    onchange: () => { filterState.scope = scopeSelect.value; renderList(listWrap); },
  }, [
    h('option', { value: '' }, ['全部范围']),
    h('option', { value: 'global' }, ['全局']),
    h('option', { value: 'sam' }, ['仅 Sam']),
    h('option', { value: 'dean' }, ['仅 Dean']),
  ]);

  container.append(h('div', { class: 'screen memory-screen' }, [
    h('header', { class: 'chat-header' }, [
      h('button', { class: 'hdr-btn hdr-back', onclick: () => navigate('#/settings') }, [
        h('span', { class: 'back-arrow' }, ['‹']),
        h('span', { class: 'back-label' }, ['返回']),
      ]),
      h('div', { class: 'hdr-center' }, [
        h('div', { class: 'hdr-texts' }, [h('div', { class: 'hdr-title' }, ['表达黑名单'])]),
      ]),
      h('div', { class: 'hdr-right' }, [
        h('button', { class: 'hdr-btn', title: '添加规则', onclick: () => editModal(null, () => renderList(listWrap)) }, [icon('plus', 15), ' 添加']),
      ]),
    ]),
    h('main', { class: 'settings-body mem-body' }, [
      h('div', { class: 'mem-toolbar' }, [searchInput, typeSelect, scopeSelect]),
      listWrap,
    ]),
  ]));
  renderList(listWrap);
}
