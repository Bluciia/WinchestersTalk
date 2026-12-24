// 模型输出解析（纯函数，可在 Node 中单测）

export function extractJSONText(raw) {
  let t = String(raw || '').trim();
  // 去掉 markdown 代码围栏
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const arrStart = t.indexOf('[');
  const objStart = t.indexOf('{');
  let start = -1;
  let endCh = '';
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    start = arrStart; endCh = ']';
  } else if (objStart !== -1) {
    start = objStart; endCh = '}';
  } else {
    return null;
  }
  const end = t.lastIndexOf(endCh);
  if (end <= start) return null;
  return t.slice(start, end + 1);
}

export function tryParseJSONLoose(s) {
  try { return JSON.parse(s); } catch { /* 继续 */ }
  try { return JSON.parse(s.replace(/,\s*([\]}])/g, '$1')); } catch { /* 继续 */ }
  return undefined;
}

function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

// 群聊输出校验：必须解析出 allowed 内的发言者与非空内容，否则抛错触发修复重试
export function parseGroupMessages(raw, allowed) {
  const allowedSet = new Set(allowed);
  const snippet = extractJSONText(raw);
  if (!snippet) throw new Error('模型输出中未找到 JSON');
  const data = tryParseJSONLoose(snippet);
  if (data === undefined) throw new Error('模型输出的 JSON 无法解析');
  const arr = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : null;
  if (!arr) throw new Error('JSON 结构不符合预期（应为数组或 {messages:[...]}）');
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const sp = String(item.speaker ?? '').trim().toLowerCase();
    if (!allowedSet.has(sp)) continue; // 丢弃替用户发言或名单外的发言者
    const content = String(item.content ?? item.text ?? '').trim();
    if (!content) continue;
    out.push({ speaker: sp, content });
    if (out.length >= 6) break;
  }
  if (!out.length) throw new Error('没有合法消息（发言者不在允许名单内或内容为空）');
  return out;
}

// 记忆提取输出解析（宽松，失败返回空数组，不阻塞聊天）
export function parseMemoryJSON(raw) {
  const snippet = extractJSONText(raw);
  if (!snippet) return [];
  const data = tryParseJSONLoose(snippet);
  if (data === undefined) return [];
  const arr = Array.isArray(data) ? data : Array.isArray(data?.memories) ? data.memories : null;
  if (!arr) return [];
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ content: item.trim(), importance: 3, people: [] });
      continue;
    }
    if (item && typeof item === 'object') {
      const content = String(item.content ?? item.text ?? '').trim();
      if (!content) continue;
      out.push({
        content: content.slice(0, 500),
        importance: clampInt(item.importance, 1, 5, 3),
        people: Array.isArray(item.people) ? item.people.map(String).slice(0, 6) : [],
      });
    }
  }
  return out.slice(0, 6);
}

// 私聊连发消息：用 ||| 分隔
export function splitPrivateMessages(text) {
  const parts = String(text || '').split('|||').map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts.slice(0, 4) : [];
}
