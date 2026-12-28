// 家庭记忆：增删改查 + 检索 + 可见性（scope）
// scope（第二阶段）：
//   'shared' 三人共享（群聊产生/用户手动标记共享）
//   'sam'    仅 Sam 知道（Sam 私聊产生，默认私密）
//   'dean'   仅 Dean 知道（Dean 私聊产生，默认私密）
// 旧数据无 scope 字段 → 按 sourceChat 推断，读取时兜底，无需迁移脚本。
import { getAll, put, del, newId } from '../storage/repository.js';
import { tokenize, jaccard, scoreMemory } from './score.js';

const SOURCE_LABELS = {
  group: '群聊',
  sam: 'Sam 私聊',
  dean: 'Dean 私聊',
  manual: '手动添加',
};

const SCOPE_LABELS = {
  shared: '三人共享',
  sam: '仅 Sam 知道',
  dean: '仅 Dean 知道',
};

export function sourceLabel(sourceChat) {
  return SOURCE_LABELS[sourceChat] || String(sourceChat || '未知来源');
}

export function scopeLabel(scope) {
  return SCOPE_LABELS[scope] || '三人共享';
}

// 解析记忆的可见范围（兼容旧数据）
export function memoryScopeOf(m) {
  if (m.scope === 'sam' || m.scope === 'dean' || m.scope === 'shared') return m.scope;
  if (m.sourceChat === 'sam') return 'sam';
  if (m.sourceChat === 'dean') return 'dean';
  return 'shared';
}

// viewer：'group'（群聊上下文，只能看共享）| 'sam' | 'dean' | 'user'（记忆管理页，全可见）
export function visibleTo(m, viewer) {
  const s = memoryScopeOf(m);
  if (s === 'shared') return true;
  if (viewer === 'user') return true;
  return s === viewer;
}

export async function listMemories(filter = {}) {
  let rows = await getAll('memories');
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (filter.source) rows = rows.filter((m) => m.sourceChat === filter.source);
  if (filter.pinnedOnly) rows = rows.filter((m) => m.pinned);
  if (filter.minImportance) rows = rows.filter((m) => (Number(m.importance) || 3) >= filter.minImportance);
  if (filter.scope) rows = rows.filter((m) => memoryScopeOf(m) === filter.scope);
  // knownBy：查看某个角色知道什么（'sam'|'dean' → 共享 + 该角色私密）
  if (filter.knownBy === 'sam' || filter.knownBy === 'dean') {
    rows = rows.filter((m) => visibleTo(m, filter.knownBy));
  }
  if (filter.search) {
    const q = String(filter.search).toLowerCase();
    rows = rows.filter((m) => (m.content || '').toLowerCase().includes(q));
  }
  return rows;
}

export async function addMemory({ content, sourceChat = 'manual', people = [], importance = 3, pinned = false, tags = [], scope, category }) {
  const text = String(content || '').trim();
  if (!text) throw new Error('记忆内容不能为空');
  const mem = {
    id: newId('mem'),
    content: text.slice(0, 2000),
    sourceChat,
    // 旧调用不传 scope 时按来源聊天推断（私聊默认私密，群聊/手动默认共享）
    scope: (scope === 'sam' || scope === 'dean' || scope === 'shared')
      ? scope
      : (sourceChat === 'sam' ? 'sam' : sourceChat === 'dean' ? 'dean' : 'shared'),
    category: category === 'user' || category === 'family' ? category : '',
    people: (Array.isArray(people) ? people : []).map(String).slice(0, 6),
    importance: Math.max(1, Math.min(5, Number(importance) || 3)),
    pinned: Boolean(pinned),
    tags: (Array.isArray(tags) ? tags : []).map(String).slice(0, 8),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastUsedAt: 0,
  };
  await put('memories', mem);
  return mem;
}

export async function updateMemory(id, patch) {
  const rows = await getAll('memories');
  const mem = rows.find((m) => m.id === id);
  if (!mem) throw new Error('记忆不存在');
  if (patch.content !== undefined) mem.content = String(patch.content).trim().slice(0, 2000);
  if (patch.importance !== undefined) mem.importance = Math.max(1, Math.min(5, Number(patch.importance) || 3));
  if (patch.pinned !== undefined) mem.pinned = Boolean(patch.pinned);
  if (patch.sourceChat !== undefined) mem.sourceChat = String(patch.sourceChat);
  if (patch.scope !== undefined) {
    if (!['shared', 'sam', 'dean'].includes(patch.scope)) throw new Error('无效的可见范围');
    mem.scope = patch.scope;
  }
  if (patch.people !== undefined) mem.people = (Array.isArray(patch.people) ? patch.people : []).map(String).slice(0, 6);
  mem.updatedAt = Date.now();
  if (!mem.content) throw new Error('记忆内容不能为空');
  await put('memories', mem);
  return mem;
}

export async function deleteMemory(id) {
  await del('memories', id);
}

// 检索：置顶记忆直接带上（有上限），其余按 关键词+重要度+时间 打分取 topK
// viewer：注入哪个上下文（group 只见共享；sam/dean 见共享+自己私密；user 全见）
export async function pickMemories(queryText, topK = 10, viewer = 'user') {
  let all = await getAll('memories');
  if (viewer !== 'user') all = all.filter((m) => visibleTo(m, viewer));
  if (!all.length) return [];
  const now = Date.now();
  const qTokens = tokenize(queryText);
  const pinned = all.filter((m) => m.pinned).slice(0, 15);
  const rest = all
    .filter((m) => !m.pinned)
    .map((m) => ({ m, s: scoreMemory(m, qTokens, now) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, Math.max(0, topK - Math.min(pinned.length, topK)))
    .map((x) => x.m);
  const chosen = [...pinned, ...rest];
  // 更新使用时间（不阻塞）
  const touched = Date.now();
  for (const m of chosen) {
    m.lastUsedAt = touched;
    put('memories', m).catch(() => {});
  }
  return chosen;
}

export async function findDuplicate(content, threshold = 0.75) {
  const tokens = tokenize(content);
  if (!tokens.size) return null;
  const all = await getAll('memories');
  for (const m of all) {
    if (jaccard(tokens, tokenize(m.content)) >= threshold) return m;
  }
  return null;
}

export async function memoryStats() {
  const all = await getAll('memories');
  return {
    total: all.length,
    pinned: all.filter((m) => m.pinned).length,
    bySource: Object.keys(SOURCE_LABELS).reduce((acc, k) => {
      acc[k] = all.filter((m) => m.sourceChat === k).length;
      return acc;
    }, {}),
  };
}
