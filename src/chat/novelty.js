// 主动聊天新颖性与生活场景（纯函数，可在 Node 中单测）
// 解决两类生产问题：
// 1. 不同时间旁观时生成几乎相同的对话（换词复读）——结构化判定 + 重写/静默
// 2. 短窗口内同一实词被机械复用（如「捎」连用 5 次）——软性提醒，不禁止

// 归一化：NFC、去零宽、去空白与标点符号、小写
export function normText(s) {
  return String(s || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

// 中日韩字符 bigram 集合（短文本退化为单字集合）
export function bigrams(s) {
  const t = normText(s);
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
  if (!set.size && t.length) set.add(t);
  return set;
}

// Jaccard 相似度（0~1）：换词复读（句式相同换几个词）通常落在 0.5~0.8
export function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

// 判定一批生成消息是否与近期历史「整批复读」：
// 所有非琐碎消息（归一化后 ≥8 字）都在近期历史里找到高相似近亲 → repetitive
export function isRepetitiveBatch(generated, recentMessages, opts = {}) {
  const { now = Date.now(), windowMs = 48 * 60 * 60 * 1000, sim = 0.6 } = opts;
  const gen = (generated || [])
    .map((m) => String(m.content || ''))
    .filter((c) => normText(c).length >= 8);
  if (!gen.length) return { repetitive: false, matched: 0, total: 0, sample: '' };
  const hist = (recentMessages || [])
    .filter((m) => m.speaker !== 'system' && !m.meta?.hidden && m.ts && now - m.ts < windowMs)
    .map((m) => String(m.content || ''))
    .filter((c) => normText(c).length >= 8)
    .slice(-60);
  if (!hist.length) return { repetitive: false, matched: 0, total: gen.length, sample: '' };
  let matched = 0;
  let sample = '';
  for (const g of gen) {
    const hit = hist.some((h) => similarity(g, h) >= sim);
    if (hit) {
      matched++;
      if (!sample) sample = normText(g).slice(0, 24);
    }
  }
  return { repetitive: matched === gen.length && matched > 0, matched, total: gen.length, sample };
}

// 复读重写指令（注入 system 末尾；允许模型自觉输出空数组 = 选择沉默）
export function repetitionRetryInstruction(sample) {
  return [
    '【重复警告（最高优先级）】你刚才准备说的话与最近已经说过的内容几乎相同'
      + (sample ? `（例如「${sample}」）` : '')
      + '。禁止换几个词再讲一遍同样的场景。',
    '这次必须二选一：(a) 推进真实进展——之前聊的事有了新变化、东西买回来了、计划改了，围绕新进展说话；'
      + '(b) 换一个完全不同的方向（另一个生活话题、另一件正在做的事）。',
    '如果确实没有任何值得说的新内容，输出空数组 []——安静比复读好。',
  ].join('\n');
}

// ---------- 词汇机械复用检测（软提醒，不禁止） ----------
// 虚词与高频日常字不参与统计，避免误伤
const STOP_CHARS = new Set((
  '的了是我你您他她它咱俩们呢吧啊呀哦哈嘛么吗嗯哼诶欸这那个有哪些不没在也就还又再都被把和跟与对从至上下去回来要会能行好说看想知晚今明大中小的着得去过吧呢嘛'
  + '吃吃喝回家里玩干啥怎么因为这个所以但是然后如果现在时间东西'
).split(''));

// 近期 AI 消息里同一实词出现比例过高 → 生成软提醒
// 返回 '' 或提醒文本；不删除词汇、不硬禁，只引导自然换用
// 关键区分：话题名词（啤酒/肋排——总在同一个固定词组里出现）是正常的话题延续，不提醒；
// 只有用法多样的虚高频字（「捎」出现在 捎不捎/要捎/帮我捎 等不同搭配里）才算机械复用。
export function detectLexicalOveruse(recentMessages, opts = {}) {
  const aiMsgs = (recentMessages || [])
    .filter((m) => (m.speaker === 'sam' || m.speaker === 'dean') && m.content && !m.meta?.hidden)
    .slice(-12);
  if (aiMsgs.length < 3) return '';
  // 阈值随窗口变大：至少 4 条，且约一半消息都用了才算「机械复用」
  const minCount = Math.max(opts.minCount || 4, Math.ceil(aiMsgs.length / 2));
  const freq = new Map();       // char -> 出现在几条消息里
  const contexts = new Map();   // char -> { occ, uniq:Set(邻域) }
  aiMsgs.forEach((m, mi) => {
    const t = normText(m.content);
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (STOP_CHARS.has(ch) || /[a-z0-9]/.test(ch)) continue;
      let e = contexts.get(ch);
      if (!e) { e = { msgs: new Set(), occ: 0, uniq: new Set() }; contexts.set(ch, e); }
      e.msgs.add(mi);
      e.occ += 1;
      e.uniq.add((t[i - 1] || '^') + '_' + ch + '_' + (t[i + 1] || '$'));
    }
  });
  for (const [ch, e] of contexts) freq.set(ch, e.msgs.size);
  const hot = [...freq.entries()]
    .filter(([c, n]) => {
      if (n < minCount) return false;
      const e = contexts.get(c);
      const diversity = e.occ ? e.uniq.size / e.occ : 0;
      return diversity >= 0.5; // 搭配单一（固定词组）→ 话题名词，放行
    })
    .sort((a, b) => b[1] - a[1])
    .slice(0, opts.topN || 2);
  if (!hot.length) return '';
  const words = hot.map(([c, n]) => `「${c}」（${n} 条消息里出现）`).join('、');
  return '最近的对话里' + words + '用得太频繁：本轮换成生活中自然的其他说法（同义、改句式都可以），'
    + '正常的呼应重复可以保留，不要为了避重复硬造生僻词';
}

// ---------- 当前时间场景行 ----------
export function sceneNow(now = Date.now()) {
  const d = new Date(now);
  const h = d.getHours();
  const bucket = h < 5 ? '凌晨' : h < 8 ? '清晨' : h < 11 ? '上午' : h < 13 ? '中午'
    : h < 17 ? '下午' : h < 19 ? '傍晚' : h < 23 ? '晚上' : '深夜';
  const wd = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 周${wd} ${bucket} ${pad(h)}:${pad(d.getMinutes())}`;
}
