// 模型输出解析（纯函数，可在 Node 中单测）
// 设计原则：节奏控制在提示词层，解析层尽量容纳模型的合法变体；
// 一条消息异常只丢那一条，不报废整轮；未知发言者不强行映射。
export class ParseError extends Error {
  constructor(message, code = 'parse') {
    super(message);
    this.name = 'ParseError';
    this.code = code;
  }
}

// ---------- 发言者名称统一映射 ----------
const SPEAKER_ALIASES = {
  sam: 'sam',
  'sam winchester': 'sam',
  sammy: 'sam',
  萨姆: 'sam',
  山姆: 'sam',
  dean: 'dean',
  'dean winchester': 'dean',
  迪恩: 'dean',
  迪安: 'dean',
};

export function normalizeSpeaker(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (SPEAKER_ALIASES[s]) return SPEAKER_ALIASES[s];
  // 容错：大小写混乱（如 "SAM" / "Sam Winchester"）
  for (const [alias, id] of Object.entries(SPEAKER_ALIASES)) {
    if (alias !== id && s === alias) return id;
  }
  return s || null;
}

// ---------- JSON 提取与容错 ----------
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
  if (end > start) return t.slice(start, end + 1);
  // 没有闭合括号：可能被 max_tokens 截断 → 截到最后一个完整对象再补括号
  return repairTruncated(t.slice(start));
}

// 截断修复：保留到最后一个完整对象（以 `"} 结尾），去掉悬挂逗号，补闭合括号
function repairTruncated(fragment) {
  if (!fragment) return null;
  const idx = fragment.lastIndexOf('"}'); // 最后一个「字符串闭合+对象闭合」
  if (idx === -1) return null;
  let candidate = fragment.slice(0, idx + 2);
  candidate = candidate.replace(/,\s*$/, '');
  if (candidate.startsWith('[')) return `${candidate}]`;
  return candidate; // 单对象本身已闭合的情形
}

export function tryParseJSONLoose(s) {
  if (s == null) return undefined;
  try { return JSON.parse(s); } catch { /* 继续 */ }
  try { return JSON.parse(String(s).replace(/,\s*([\]}])/g, '$1')); } catch { /* 继续 */ }
  return undefined;
}

function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

function messageFromObject(item) {
  if (!item || typeof item !== 'object') return null;
  const sp = normalizeSpeaker(item.speaker ?? item.name ?? item.role ?? item.who);
  if (!sp) return null;
  if (sp === 'user' || sp === '我') return null; // 不替用户发言
  if (sp !== 'sam' && sp !== 'dean') return null; // 未知发言者：丢弃该条，不强行映射
  const content = String(item.content ?? item.text ?? item.message ?? '').trim();
  if (!content) return null;
  const out = { speaker: sp, content };
  // 模型可选的引用：只在后续校验（quotableMap 存在且含此 id）时保留
  const qid = item.quoteMessageId ?? item.quoteId ?? item.replyTo;
  if (qid && typeof qid === 'string') out.quoteMessageId = qid.slice(0, 64);
  return out;
}

// 群聊输出解析：容错优先，绝不因单条异常报废整轮。
// allowed 参数仅用于提示词层的节奏提示，这里固定接受 sam/dean（模型临时换人属正常）。
// quotableIds：本轮上下文中可被引用的消息 id 集合（模型输出 quoteMessageId 时校验用）。
export function parseGroupMessages(raw, allowed = ['sam', 'dean'], quotableIds = null) {
  void allowed;
  const text = String(raw || '').trim();
  if (!text) throw new ParseError('模型返回了空内容', 'empty');

  const snippet = extractJSONText(text);
  if (!snippet) {
    // 整段没有 JSON 结构：可能是拒绝话术或纯文本
    throw new ParseError(text.length <= 80 ? `模型输出了纯文本而非 JSON：${text}` : '模型输出中没有找到 JSON', 'parse');
  }
  const data = tryParseJSONLoose(snippet);
  if (data === undefined) throw new ParseError('JSON 解析失败（可能被截断且无法修复）', 'parse');

  // 兼容：数组 / 单对象 / {messages:[...]} / {data:[...]} / {reply:[...]}
  let arr = null;
  if (Array.isArray(data)) arr = data;
  else if (typeof data === 'object') {
    if (data.speaker || data.content) arr = [data];
    else for (const key of ['messages', 'data', 'reply', 'replies', 'result']) {
      if (Array.isArray(data[key])) { arr = data[key]; break; }
    }
  }
  if (!arr) throw new ParseError('JSON 结构不符合预期（应为数组/单条消息/messages 列表）', 'parse');

  const out = [];
  let dropped = 0;
  const quotSet = quotableIds instanceof Set ? quotableIds : (Array.isArray(quotableIds) ? new Set(quotableIds) : null);
  for (const item of arr) {
    if (typeof item === 'string') {
      // 纯字符串数组：无法归属发言者，丢弃
      dropped += 1;
      continue;
    }
    const msg = messageFromObject(item);
    if (msg) {
      // 引用校验：id 不在可引用集合里 → 丢弃引用保留消息
      if (msg.quoteMessageId && (!quotSet || !quotSet.has(msg.quoteMessageId))) {
        delete msg.quoteMessageId;
      }
      out.push(msg);
      if (out.length >= 6) break;
    } else {
      dropped += 1;
    }
  }
  if (!out.length) {
    throw new ParseError(
      dropped ? `所有消息都无效（发言者无法识别或内容为空，共 ${dropped} 条）` : '没有解析出任何消息',
      dropped ? 'validation' : 'empty',
    );
  }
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
  return out.slice(0, 4);
}

// 私聊连发消息：用 ||| 分隔
export function splitPrivateMessages(text) {
  const parts = String(text || '').split('|||').map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts.slice(0, 4) : [];
}

// ---------- AI 消息形态规范化（日常短信习惯）----------
// 1) 气泡内换行 → 按行拆成多条独立消息（模型违反「禁换行」时的兜底）
// 2) 过长消息（>MAX_SPLIT_LEN）→ 按句末标点切分，句子保持完整、短句向后合并（不产生碎片）
// 3) 同轮内连续完全相同的消息（speaker+content）→ 幂等去重（模型抖动；不针对用户消息）
const MAX_SPLIT_LEN = 88;

export function normalizeAiMessages(msgs) {
  const out = [];
  for (const m of msgs) {
    // Unicode NFC 归一化：合并组合字符、统一不可见变体（防模型输出的隐形差异绕过 ===）
    const raw = String(m.content || '').replace(/\r/g, '').normalize('NFC').replace(/[\u200B-\u200D\uFEFF\u2060]/g, '').trim();
    if (!raw) continue;
    // 1) 换行拆条
    let parts = raw.includes('\n')
      ? raw.split(/\n+/).map((s) => s.trim()).filter(Boolean)
      : [raw];
    // 2) 过长按句子拆（保留句末标点；碎片向后合并）
    const expanded = [];
    for (const p of parts) {
      if (p.length <= MAX_SPLIT_LEN) { expanded.push(p); continue; }
      // 三级切分：句末标点 → 逗号 → 硬包裹（仅在完全无标点时）
      const units = [];
      for (const sent of (p.match(/[^。！？!?…；]+[。！？!?…；]*/g) || [p])) {
        if (sent.length <= MAX_SPLIT_LEN * 1.6) { units.push(sent); continue; }
        for (const cl of (sent.match(/[^，,]+[，,]?/g) || [sent])) {
          if (cl.length <= 120) { units.push(cl); continue; }
          for (let i = 0; i < cl.length; i += MAX_SPLIT_LEN) units.push(cl.slice(i, i + MAX_SPLIT_LEN));
        }
      }
      let buf = '';
      for (const u of units) {
        if (buf && (buf + u).length > MAX_SPLIT_LEN) { expanded.push(buf.trim()); buf = u; }
        else buf += u;
      }
      if (buf.trim()) expanded.push(buf.trim());
    }
    for (const c of expanded) {
      const prev = out[out.length - 1];
      if (prev && prev.speaker === m.speaker && prev.content === c) continue; // 连续重复幂等
      out.push({ speaker: m.speaker, content: c, ...(m.quoteMessageId ? { quoteMessageId: m.quoteMessageId } : {}) });
    }
  }
  return out.slice(0, 4);
}
