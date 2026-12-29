// 表达黑名单：匹配与提示词组装（纯函数，可单测）
// 设计：
//   - exact 规则 → 本地归一化子串匹配（生成前注入 + 生成后检查兜底）
//   - habit / semantic 规则 → 仅生成前注入（语义约束交给模型，不做本地误判）
//   - 最小长度阈值防普通词语误匹配；引用豁免防止复述被拉黑内容误触发

// 归一化：去空白、去标点、小写——覆盖绝大多数"语言变体"（加语气词/换标点）
export function normalizeForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[.,，,!?！?;；:：'"“”‘’。・…—\-~·*#]+/gu, '')
    .replace(/[（）()\[\]【】{}<>《》]/g, '');
}

const MIN_NEEDLE = 2; // 归一化后少于 2 字符的规则不参与本地匹配（防"好""行"类误杀）

export function isExactViolation(content, rule) {
  if (!rule || rule.type !== 'exact') return false;
  const needle = normalizeForMatch(rule.content);
  if (needle.length < MIN_NEEDLE) return false;
  const hay = normalizeForMatch(content);
  if (!hay) return false;
  return hay.includes(needle);
}

export function ruleAppliesTo(rule, speaker) {
  if (!rule) return false;
  if (rule.scope === 'global') return true;
  return rule.scope === speaker;
}

/**
 * 检查一组生成消息是否违反黑名单。
 * @param {Array<{speaker:string, content:string}>} messages
 * @param {Array} rules 已启用的规则
 * @param {Array<{content:string}>} [quotes] 本轮引用的原文（豁免复述）
 * @returns {Array<{msgIndex:number, ruleId:string, ruleContent:string, excerpt:string}>}
 */
export function findViolations(messages, rules, quotes = []) {
  const quoteNorms = quotes.map((q) => normalizeForMatch(q.content)).filter(Boolean);
  const out = [];
  rules.forEach((rule) => {
    if (!rule.enabled) return;
    if (rule.type !== 'exact') return;
    messages.forEach((m, i) => {
      if (!ruleAppliesTo(rule, m.speaker)) return;
      const hay = normalizeForMatch(m.content);
      const needle = normalizeForMatch(rule.content);
      if (needle.length < MIN_NEEDLE || !hay.includes(needle)) return;
      // 豁免：命中片段来自本轮引用的原文（角色在复述/讨论被引内容）
      if (quoteNorms.some((qn) => qn.includes(needle) && qn.length >= needle.length)) {
        // 引用原文本身包含该表达 → 这条命中可能是合法复述，跳过
        return;
      }
      const idx = hay.indexOf(needle);
      out.push({
        msgIndex: i,
        ruleId: rule.id,
        ruleContent: rule.content,
        excerpt: m.content.slice(0, 30),
      });
    });
  });
  return out;
}

// 生成前注入的提示词段落（exact + habit 一并交给模型；exact 附带变体规避要求）
export function blacklistPromptSection(rules, viewer) {
  const applicable = (rules || []).filter((r) => r.enabled && ruleAppliesTo(r, viewer));
  if (!applicable.length) return '';
  const exacts = applicable.filter((r) => r.type === 'exact');
  const habits = applicable.filter((r) => r.type === 'habit');
  const lines = [
    '【表达黑名单（最高优先级语言约束，用户亲自设定）】',
    '- 以下表达严禁出现在你的消息里，包括明显的语言变体（换标点、加语气词、调语序后本质相同也算）',
    '- 不要用同义词替换来规避，也不要为避开而产生不自然的表达——换一种正常的说法即可',
    '- 不影响你的性格和正常语义；被问到这些话本身时可以自然讨论，但不要主动使用',
  ];
  if (exacts.length) {
    lines.push('禁止的具体表达：');
    for (const r of exacts) lines.push(`- ${r.content}${r.note ? `（${r.note}）` : ''}`);
  }
  if (habits.length) {
    lines.push('禁止的表达习惯：');
    for (const r of habits) lines.push(`- ${r.content}${r.note ? `（${r.note}）` : ''}`);
  }
  return lines.join('\n');
}

// 生成后重试时附加的强约束（带标记，测试 mock 可识别）
export function blacklistRetryInstruction(violations) {
  const items = [...new Set(violations.map((v) => v.ruleContent))].slice(0, 5);
  return [
    '【黑名单重试 BLACKLIST-RETRY】你上一条输出包含了用户明令禁止的表达，这是最高优先级违规。',
    `再次禁止出现（含变体）：${items.join('；')}`,
    '请重新输出，语义可以保持，但换用完全不同的自然说法。',
  ].join('\n');
}
