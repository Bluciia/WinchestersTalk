// 记忆检索打分（纯函数，可在 Node 中单测）
// 中文用字符二元组，拉丁字母用单词，兼顾两类文本的粗糙关键词匹配

export function tokenize(text) {
  const t = String(text || '').toLowerCase();
  const tokens = new Set();
  // 拉丁单词与数字
  for (const w of t.match(/[a-z0-9]{2,}/g) || []) tokens.add(w);
  // CJK 二元组
  const cjk = t.match(/[一-鿿]/g) || [];
  if (cjk.length === 1) tokens.add(cjk[0]);
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk[i] + cjk[i + 1]);
  return tokens;
}

export function overlapScore(queryTokens, textTokens) {
  if (!queryTokens.size || !textTokens.size) return 0;
  let hit = 0;
  for (const q of queryTokens) if (textTokens.has(q)) hit++;
  return hit / Math.sqrt(queryTokens.size);
}

export function jaccard(aTokens, bTokens) {
  if (!aTokens.size || !bTokens.size) return 0;
  let inter = 0;
  for (const a of aTokens) if (bTokens.has(a)) inter++;
  return inter / (aTokens.size + bTokens.size - inter);
}

const HALF_YEAR = 1000 * 60 * 60 * 24 * 182;

// score = 关键词相关度 * 3 + 重要度 * 0.5 + 新近度衰减（半年内线性）
export function scoreMemory(memory, queryTokens, now = Date.now()) {
  const memTokens = tokenize(memory.content);
  const relevance = overlapScore(queryTokens, memTokens);
  const importance = Number(memory.importance) || 3;
  const t = Number(memory.lastUsedAt || memory.createdAt) || 0;
  const age = Math.max(0, now - t);
  const recency = Math.max(0, 1 - age / HALF_YEAR);
  return relevance * 3 + importance * 0.5 + recency * 0.6;
}
