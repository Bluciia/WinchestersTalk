// 表达黑名单：CRUD 与按角色查询（IndexedDB blacklist 仓库，与消息/记忆完全隔离）
import { getAll, put, del, newId } from '../storage/repository.js';

const TYPES = ['exact', 'habit'];
const SCOPES = ['global', 'sam', 'dean'];

export async function listRules(filter = {}) {
  let rows = await getAll('blacklist');
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (filter.type) rows = rows.filter((r) => r.type === filter.type);
  if (filter.scope) rows = rows.filter((r) => r.scope === filter.scope);
  if (filter.enabled !== undefined) rows = rows.filter((r) => Boolean(r.enabled) === Boolean(filter.enabled));
  if (filter.search) {
    const q = String(filter.search).toLowerCase();
    rows = rows.filter((r) => (r.content || '').toLowerCase().includes(q) || (r.note || '').toLowerCase().includes(q));
  }
  return rows;
}

export async function addRule({ content, type = 'exact', scope = 'global', enabled = true, note = '', sourceMessageId = '' }) {
  const text = String(content || '').trim();
  if (!text) throw new Error('规则内容不能为空');
  const rule = {
    id: newId('bl'),
    content: text.slice(0, 500),
    type: TYPES.includes(type) ? type : 'exact',
    scope: SCOPES.includes(scope) ? scope : 'global',
    enabled: Boolean(enabled),
    note: String(note || '').slice(0, 300),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceMessageId: sourceMessageId ? String(sourceMessageId).slice(0, 64) : '',
  };
  await put('blacklist', rule);
  return rule;
}

export async function updateRule(id, patch) {
  const rows = await getAll('blacklist');
  const rule = rows.find((r) => r.id === id);
  if (!rule) throw new Error('规则不存在');
  if (patch.content !== undefined) {
    const text = String(patch.content).trim();
    if (!text) throw new Error('规则内容不能为空');
    rule.content = text.slice(0, 500);
  }
  if (patch.type !== undefined && TYPES.includes(patch.type)) rule.type = patch.type;
  if (patch.scope !== undefined && SCOPES.includes(patch.scope)) rule.scope = patch.scope;
  if (patch.enabled !== undefined) rule.enabled = Boolean(patch.enabled);
  if (patch.note !== undefined) rule.note = String(patch.note).slice(0, 300);
  rule.updatedAt = Date.now();
  await put('blacklist', rule);
  return rule;
}

export async function deleteRule(id) {
  await del('blacklist', id);
}

// 每轮生成前调用：取所有启用规则（即时生效——不缓存）
export async function getActiveRules() {
  const rows = await getAll('blacklist');
  return rows.filter((r) => r.enabled !== false);
}
