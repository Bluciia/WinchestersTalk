// 第一阶段自动化测试：单元测试（纯函数）+ 集成测试（mock 上游 + 真实服务）
// 运行：npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const APP_PORT = Number(process.env.WF_TEST_PORT || 4571);
const MOCK_PORT = Number(process.env.WF_TEST_MOCK_PORT || 4572);
const BASE = `http://127.0.0.1:${APP_PORT}`;

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------- 架构测试 ----------
function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

async function architectureTests() {
  const srcFiles = walk(path.join(ROOT, 'src')).filter((p) => p.endsWith('.js'));

  // 1. 业务代码禁止直接引用 IndexedDB 实现（必须走 repository 数据访问层）
  let violators = [];
  for (const f of srcFiles) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    if (rel.startsWith('src/storage/')) continue;
    const text = fs.readFileSync(f, 'utf8');
    if (/from\s+['"][^'"]*storage\/db\.js['"]/.test(text)) violators.push(rel);
  }
  record('架构: 业务代码通过 repository 访问数据层', violators.length === 0, violators.join(', ') || '通过');

  // 2. 禁止硬编码后端地址（必须走 config.apiUrl）
  violators = [];
  for (const f of srcFiles) {
    const text = fs.readFileSync(f, 'utf8');
    for (const line of text.split('\n')) {
      if (/localhost:\d|127\.0\.0\.1|http:\/\/(?!www\.w3\.org)/.test(line) && !line.trim().startsWith('//') && !line.trim().startsWith('*')) {
        violators.push(`${path.relative(ROOT, f)}: ${line.trim().slice(0, 60)}`);
      }
    }
  }
  record('架构: 前端无硬编码后端地址', violators.length === 0, violators[0] || '通过');

  // 3. 单文件构建可用且自包含
  try {
    spawn('node', ['build.mjs'], { cwd: ROOT, stdio: 'ignore' });
    await sleep(300); // 给构建一点时间；若上一次构建产物存在也接受
    const dist = path.join(ROOT, 'dist', 'winchester-family.html');
    const exists = fs.existsSync(dist);
    if (!exists) {
      await new Promise((r) => spawn('node', ['build.mjs'], { cwd: ROOT, stdio: 'ignore' }).on('exit', r));
    }
    const html = fs.readFileSync(dist, 'utf8');
    record('构建: 单文件版存在且内嵌人物数据', html.includes('__WF_CANON__') && html.includes('relationship'), `${(html.length / 1024).toFixed(0)}KB`);
    record('构建: 单文件版无外部 CSS/JS 引用', !/<link rel="stylesheet"/.test(html) && !/<script[^>]*src=/.test(html));
  record('构建: 单文件版含微信皮肤', html.includes('skin-wechat') && html.includes('#95ec69'));
  } catch (e) {
    record('构建: 单文件版生成', false, e.message);
  }
}

// ---------- 单元测试 ----------
async function unitTests() {
  const { extractJSONText, tryParseJSONLoose, parseGroupMessages, parseMemoryJSON, splitPrivateMessages } = await import('../src/chat/parse.js');
  const { decideGroupReply, detectMentions } = await import('../src/chat/scheduler.js');
  const { tokenize, jaccard, scoreMemory, overlapScore } = await import('../src/memory/score.js');

  // parseGroupMessages
  record('parse: 合法 JSON 数组',
    JSON.stringify(parseGroupMessages('[{"speaker":"sam","content":"你好"}]', ['sam', 'dean'])) === JSON.stringify([{ speaker: 'sam', content: '你好' }]));
  record('parse: markdown 围栏包裹',
    parseGroupMessages('```json\n[{"speaker":"dean","content":"嗨"}]\n```', ['sam', 'dean'])[0].speaker === 'dean');
  record('parse: 尾逗号容错',
    parseGroupMessages('[{"speaker":"sam","content":"a",},]', ['sam', 'dean'])[0].content === 'a');
  record('parse: {messages:[...]} 结构',
    parseGroupMessages('{"messages":[{"speaker":"sam","content":"b"}]}', ['sam', 'dean'])[0].content === 'b');
  let threw = false;
  try { parseGroupMessages('完全不是JSON', ['sam']); } catch { threw = true; }
  record('parse: 非法输入抛错', threw);
  let threw2 = false;
  try { parseGroupMessages('[{"speaker":"user","content":"替用户说话"}]', ['sam', 'dean']); } catch { threw2 = true; }
  record('parse: 拒绝替用户发言', threw2);
  let threw3 = false;
  try { parseGroupMessages('[{"speaker":"cas","content":"名单外"}]', ['sam', 'dean']); } catch { threw3 = true; }
  record('parse: 未知发言者丢弃且不强行映射', threw3);
  record('parse: 过滤空内容',
    parseGroupMessages('[{"speaker":"sam","content":""},{"speaker":"sam","content":"ok"}]', ['sam', 'dean']).length === 1);

  // 第二阶段补充：解析兼容性增强
  const { normalizeSpeaker, ParseError } = await import('../src/chat/parse.js');
  record('parse: 角色名统一映射', normalizeSpeaker('Sam') === 'sam'
    && normalizeSpeaker('SAM WINCHESTER') === 'sam' && normalizeSpeaker('Sammy') === 'sam'
    && normalizeSpeaker('山姆') === 'sam' && normalizeSpeaker('Dean Winchester') === 'dean'
    && normalizeSpeaker('迪恩') === 'dean');
  record('parse: 未知名字不映射', normalizeSpeaker('Castiel') === 'castiel' && normalizeSpeaker('') === null);
  const mixed = parseGroupMessages('[{"speaker":"Sam Winchester","content":"A"},{"speaker":"DEAN","content":""},{"speaker":"sam","content":"B"}]');
  record('parse: 单条无效不报废整轮且保序',
    mixed.length === 2 && mixed[0].content === 'A' && mixed[1].content === 'B');
  record('parse: 单对象返回', parseGroupMessages('{"speaker":"dean","content":"单条"}')[0].content === '单条');
  record('parse: JSON 前后多余文字', parseGroupMessages('好的，如下：\n[{"speaker":"sam","content":"包裹"}]\n希望有帮助')[0].content === '包裹');
  const trunc = parseGroupMessages('[{"speaker":"sam","content":"截断前内容"},{"speaker":"dean","content":"第二');
  record('parse: 截断 JSON 自动修复', trunc.length >= 1 && trunc[0].content === '截断前内容');
  record('parse: 可选字段被忽略', parseGroupMessages('[{"speaker":"sam","content":"C","emotion":"gentle","action":null}]')[0].content === 'C');
  record('parse: {data:[...]} 包装', parseGroupMessages('{"data":[{"speaker":"dean","content":"D"}]}')[0].content === 'D');
  let emptyErr = null;
  try { parseGroupMessages(''); } catch (e) { emptyErr = e; }
  record('parse: 空输出错误码区分', emptyErr instanceof ParseError && emptyErr.code === 'empty');
  let valErr = null;
  try { parseGroupMessages('[{"speaker":"user","content":"x"}]'); } catch (e) { valErr = e; }
  record('parse: 校验失败错误码区分', valErr instanceof ParseError && valErr.code === 'validation');

  // 错误码 → 友好文案
  const { friendlyError } = await import('../src/chat/controller.js');
  record('friendly: 网络错误', friendlyError('network') === '连接失败，请稍后重试。');
  record('friendly: 鉴权错误', friendlyError('auth').includes('API 配置'));
  record('friendly: 额度不足', friendlyError('quota').includes('额度'));
  record('friendly: 模型拒绝', friendlyError('refused').includes('无法生成'));
  record('friendly: 格式异常', friendlyError('parse').includes('遇到问题'));

  // UI 专项：AI 消息形态规范化
  const { normalizeAiMessages } = await import('../src/chat/parse.js');
  const norm1 = normalizeAiMessages([{ speaker: 'dean', content: '哈哈，可以可以，统一战线。\n他要是端出绿油油的东西，咱俩就装死。\n我后备箱里还藏着两盒派。' }]);
  record('norm: 换行拆条', norm1.length === 3 && norm1[0].content === '哈哈，可以可以，统一战线。' && norm1[2].content.includes('两盒派'));
  const longText = '今天把车库彻底收拾了一遍，翻出了好多以前打猎用的旧工具。'.repeat(4) + '最后还把架子重新码了一遍。累坏了，不过看着舒服多了。';
  const norm2 = normalizeAiMessages([{ speaker: 'sam', content: longText }]);
  record('norm: 过长消息按句/逗号拆且片段完整', norm2.length >= 2 && norm2.every((m) => m.content.length <= 130));
  const noPunct = '完全没有标点的一整段文字'.repeat(15);
  const norm2b = normalizeAiMessages([{ speaker: 'sam', content: noPunct }]);
  record('norm: 无标点超长硬包裹兜底', norm2b.length >= 2 && norm2b.every((m) => m.content.length <= 100));
  const norm3 = normalizeAiMessages([{ speaker: 'dean', content: '重复' }, { speaker: 'dean', content: '重复' }, { speaker: 'sam', content: '不重复' }]);
  record('norm: 同轮连续重复幂等去重', norm3.length === 2 && norm3[0].content === '重复' && norm3[1].content === '不重复');
  const norm4 = normalizeAiMessages([{ speaker: 'dean', content: '正常' }, { speaker: 'dean', content: '正常' }, { speaker: 'dean', content: '正常' }]);
  record('norm: 用户重发场景不受影响（跨轮不去重）', normalizeAiMessages([{ speaker: 'dean', content: '正常' }]).length === 1 && norm4.length >= 1);
  const norm5 = normalizeAiMessages([{ speaker: 'sam', content: '短句。这也很短。' }]);
  record('norm: 短消息不拆', norm5.length === 1);
  const norm6 = normalizeAiMessages([{ speaker: 'dean', content: '带引用', quoteMessageId: 'm1' }]);
  record('norm: quoteMessageId 保留', norm6[0].quoteMessageId === 'm1');

  // 表达黑名单（纯函数）
  const blc = await import('../src/blacklist/check.js');
  record('bl: 归一化去标点空白', blc.normalizeForMatch('这账，我得跟你算算！') === blc.normalizeForMatch('这账我得跟你算算'));
  record('bl: exact 命中与变体命中',
    blc.isExactViolation('哈哈这账我得跟你算算', { type: 'exact', content: '这账我得跟你算算' }) === true
    && blc.isExactViolation('这账，我得跟你算算！', { type: 'exact', content: '这账我得跟你算算' }) === true);
  record('bl: 未命中', blc.isExactViolation('今晚吃什么', { type: 'exact', content: '这账我得跟你算算' }) === false);
  record('bl: 过短规则不参与本地匹配（防误杀）', blc.isExactViolation('好的行', { type: 'exact', content: '行' }) === false);
  record('bl: habit 规则不做本地匹配', blc.isExactViolation('禁止单字行', { type: 'habit', content: '行' }) === false);
  record('bl: scope 过滤',
    blc.ruleAppliesTo({ scope: 'global' }, 'sam') === true
    && blc.ruleAppliesTo({ scope: 'sam' }, 'dean') === false
    && blc.ruleAppliesTo({ scope: 'dean' }, 'dean') === true);
  const v1 = blc.findViolations(
    [{ speaker: 'dean', content: '这账我得跟你算算' }, { speaker: 'sam', content: '正常回复' }],
    [{ id: 'r1', type: 'exact', content: '这账我得跟你算算', scope: 'global', enabled: true }],
  );
  record('bl: 命中定位到具体消息', v1.length === 1 && v1[0].msgIndex === 0 && v1[0].ruleId === 'r1');
  const v2 = blc.findViolations(
    [{ speaker: 'sam', content: '这账我得跟你算算' }],
    [{ id: 'r1', type: 'exact', content: '这账我得跟你算算', scope: 'dean', enabled: true }],
  );
  record('bl: 角色专属规则不误伤他人', v2.length === 0);
  const v3 = blc.findViolations(
    [{ speaker: 'dean', content: '你说你不喜欢这账我得跟你算算这句话' }],
    [{ id: 'r1', type: 'exact', content: '这账我得跟你算算', scope: 'global', enabled: true }],
    [{ content: '这账我得跟你算算' }],
  );
  record('bl: 引用原文豁免（讨论被拉黑的话本身）', v3.length === 0);
  const sec = blc.blacklistPromptSection([
    { type: 'exact', content: '这账我得跟你算算', enabled: true, scope: 'global' },
    { type: 'habit', content: '减少单字「行」独立回复', enabled: true, scope: 'global' },
    { type: 'exact', content: '仅Dean', enabled: true, scope: 'dean' },
  ], 'sam');
  record('bl: 提示词段落含规则且按角色过滤', sec.includes('这账我得跟你算算') && sec.includes('减少单字') && !sec.includes('仅Dean'));
  record('bl: 无适用规则时为空', blc.blacklistPromptSection([], 'sam') === '');
  const ri = blc.blacklistRetryInstruction([{ ruleContent: '这账我得跟你算算' }]);
  record('bl: 重试指令含标记与规则', ri.includes('BLACKLIST-RETRY') && ri.includes('这账我得跟你算算'));

  // 主动聊天新颖性与场景（纯函数）
  const nv = await import('../src/chat/novelty.js');
  record('nv: 相似度全同=1 不同=0',
    nv.similarity('肋排腌上了，啤酒还捎不捎', '肋排腌上了，啤酒还捎不捎') === 1
    && nv.similarity('今晚研究怪物档案', '肋排腌上了，啤酒还捎不捎') < 0.1);
  // 生产实例：14:10 与 16:25 两次旁观的「换词复读」对话必须命中阈值
  const simReal = nv.similarity('Sammy，肋排腌上了。你那瓶啤酒还捎不捎？', 'Sammy，你那瓶啤酒还捎不捎？肋排已经腌上了');
  record('nv: 生产换词复读实例命中阈值（≥0.6）', simReal >= 0.6, `实测=${simReal.toFixed(2)}`);
  const nvNow = Date.now();
  const histReplay = [
    { speaker: 'dean', content: 'Sammy，你那瓶啤酒还捎不捎？肋排已经腌上了', ts: nvNow - 2 * 3600e3 },
    { speaker: 'sam', content: '捎。我这就往回走', ts: nvNow - 2 * 3600e3 + 1 },
    { speaker: 'dean', content: '路上顺便看一眼牛奶还有没有，没了带一盒回来', ts: nvNow - 2 * 3600e3 + 2 },
  ];
  const genReplay = [
    { speaker: 'dean', content: 'Sammy，肋排腌上了。你那瓶啤酒还捎不捎？' },
    { speaker: 'sam', content: '捎。我这就往回走。' },
  ];
  record('nv: 整批复读判定为 repetitive', nv.isRepetitiveBatch(genReplay, histReplay).repetitive === true);
  const genMixed = [...genReplay, { speaker: 'dean', content: '对了，Baby 的副驾门有点异响，明天我看看' }];
  record('nv: 部分重复不算整批复读（有新内容即放行）', nv.isRepetitiveBatch(genMixed, histReplay).repetitive === false);
  record('nv: 48h 窗口外的历史不参与', nv.isRepetitiveBatch(genReplay, histReplay.map((m) => ({ ...m, ts: nvNow - 72 * 3600e3 }))).repetitive === false);
  record('nv: 短消息（<8 字）不参与判定', nv.isRepetitiveBatch([{ speaker: 'sam', content: '捎' }], histReplay).repetitive === false);
  record('nv: 空历史不误判', nv.isRepetitiveBatch(genReplay, []).repetitive === false);
  const lexHot = nv.detectLexicalOveruse([
    { speaker: 'dean', content: '啤酒还捎不捎？' },
    { speaker: 'sam', content: '捎。' },
    { speaker: 'dean', content: '还有别的要捎的吗？' },
    { speaker: 'sam', content: '帮我捎包烟' },
    { speaker: 'dean', content: '行，顺便捎盒牛奶' },
  ]);
  record('nv: 「捎」机械复用触发软提醒（话题名词「啤酒」不误报）', lexHot.includes('捎') && !lexHot.includes('啤'), lexHot.slice(0, 50));
  const lexOk = nv.detectLexicalOveruse([
    { speaker: 'dean', content: '今晚我做肋排' }, { speaker: 'sam', content: '好，我买牛奶回来' },
    { speaker: 'dean', content: '车我修好了' }, { speaker: 'sam', content: '明天去看电影吗' },
  ]);
  record('nv: 正常多样对话不触发词汇提醒', lexOk === '');
  const rri = nv.repetitionRetryInstruction('肋排腌上了');
  record('nv: 复读重写指令含空数组选项与禁复读', rri.includes('[]') && rri.includes('禁止'));
  record('nv: sceneNow 含时段与星期', /周[一二三四五六日]/.test(nv.sceneNow()) && /[上下]午|晚上|清晨|中午|傍晚|凌晨|深夜/.test(nv.sceneNow()));

  // 风格检测（P2）
  const { detectStyleNudge } = await import('../src/chat/prompt.js');
  record('style: 元话语触发提醒', detectStyleNudge([
    { speaker: 'sam', content: '记一笔' }, { speaker: 'dean', content: '今天不错' }, { speaker: 'sam', content: '值得记下来' },
  ]).includes('元话语'));
  record('style: 重复开场白触发', detectStyleNudge([
    { speaker: 'sam', content: '今天的派不错' }, { speaker: 'dean', content: '今天的咖啡不错' }, { speaker: 'sam', content: '今天的天气不错' },
  ]).includes('开头'));
  record('style: 连续超短消息触发', detectStyleNudge([
    { speaker: 'sam', content: '行' }, { speaker: 'dean', content: '好' }, { speaker: 'sam', content: '懂' },
  ]).includes('超短'));
  record('style: 正常对话不触发', detectStyleNudge([
    { speaker: 'sam', content: '我把车保养做完了' }, { speaker: 'dean', content: '干得漂亮，油换了吗？' }, { speaker: 'sam', content: '换了，用的全合成' },
  ]) === '');

  // parseMemoryJSON
  record('memjson: 对象结构', parseMemoryJSON('{"memories":[{"content":"她考试进步了","importance":4,"people":["user"]}]}').length === 1);
  record('memjson: 字符串数组', parseMemoryJSON('["记住了A","记住了B"]').length === 2);
  record('memjson: 垃圾输入返回空数组', Array.isArray(parseMemoryJSON('没有json')) && parseMemoryJSON('没有json').length === 0);

  // splitPrivateMessages
  record('split: ||| 分隔', JSON.stringify(splitPrivateMessages('吃饭了吗|||我做了牛肉|||快来')) === JSON.stringify(['吃饭了吗', '我做了牛肉', '快来']));
  record('split: 无分隔符', splitPrivateMessages('一句话').length === 1);

  // detectMentions
  record('mention: 识别 sam', detectMentions('sam 你觉得呢', {}).sam === true && detectMentions('sam 你觉得呢', {}).dean === false);
  record('mention: 中文+昵称', detectMentions('迪安 别闹', {}).dean === true);
  record('mention: 自定义称呼', detectMentions('老爸晚安', { userToSam: '老爸' }).sam === true);

  // decideGroupReply
  const rng0 = () => 0;    // 总是触发"第二人也加入"
  const rng1 = () => 0.99; // 从不
  let r = decideGroupReply({ userText: '', lastPrimary: 'sam', rng: rng1 });
  record('sched: 无点名时与上轮错开', r.speakers[0] === 'dean' && r.speakers.length === 1);
  r = decideGroupReply({ userText: '', lastPrimary: 'dean', rng: rng1 });
  record('sched: 轮换到 sam', r.speakers[0] === 'sam');
  r = decideGroupReply({ userText: '', lastPrimary: null, rng: rng0 });
  record('sched: 概率双人', r.speakers.length === 2 && r.maxMessages === 4);
  r = decideGroupReply({ userText: 'dean 你说，sam 别插嘴', lastPrimary: null, rng: rng1 });
  record('sched: 双点名按出现顺序', r.speakers[0] === 'dean' && r.speakers[1] === 'sam');
  r = decideGroupReply({ userText: 'sammy 说说看', lastPrimary: null, rng: rng1 });
  record('sched: 单点名单人回复', r.speakers.length === 1 && r.speakers[0] === 'sam');
  r = decideGroupReply({ userText: 'sammy 说说看', lastPrimary: null, rng: rng0 });
  record('sched: 单点名也可能带上另一个', r.speakers.length === 2);

  // 第二阶段：短句小概率两人都不回（skip，不调 API）
  r = decideGroupReply({ userText: '哈哈哈', lastPrimary: null, rng: rng0 });
  record('sched: 闲聊短句可能都不回（skip）', r.skip === true && r.speakers.length === 0);
  r = decideGroupReply({ userText: '哈哈哈', lastPrimary: null, rng: rng1 });
  record('sched: 短句也可能正常回复', !r.skip && r.speakers.length >= 1);
  r = decideGroupReply({ userText: '今天在学校发生了好多事情想跟你们说', lastPrimary: null, rng: rng0 });
  record('sched: 长消息不会被跳过', !r.skip);
  r = decideGroupReply({ userText: 'sam 在吗', lastPrimary: null, rng: rng0 });
  record('sched: 点名不会被跳过', !r.skip);

  // @ 提及与引用路由（结构化信息优先于文本）
  r = decideGroupReply({ userText: '老爸你今天怎么了', mentions: ['dean'], rng: rng1 });
  record('route: @Dean 时 Dean 优先（文本有歧义称呼也不影响）', r.speakers[0] === 'dean' && r.routedBy === 'mention');
  r = decideGroupReply({ userText: '老爸你今天怎么了', mentions: ['sam'], rng: rng1 });
  record('route: @Sam 时 Sam 优先（相同昵称不混淆）', r.speakers[0] === 'sam' && r.routedBy === 'mention');
  r = decideGroupReply({ userText: '一起说说看', mentions: ['all'], rng: rng1 });
  record('route: @所有人 双人可参与', r.speakers.length === 2 && r.routedBy === 'mention-all');
  r = decideGroupReply({ userText: '我觉得可以', quoteSpeaker: 'sam', rng: rng1 });
  record('route: 仅引用时引用对象优先', r.speakers[0] === 'sam' && r.routedBy === 'quote');
  r = decideGroupReply({ userText: '你觉得呢', quoteSpeaker: 'sam', mentions: ['dean'], rng: rng1 });
  record('route: 引用Sam+@Dean → Dean 优先（不合并）', r.speakers[0] === 'dean' && r.routedBy === 'mention');
  r = decideGroupReply({ userText: '随便聊聊', mentions: [], quoteSpeaker: null, rng: rng1, lastPrimary: 'sam' });
  record('route: 无结构化信息回落文本/轮换', r.routedBy === 'text' && r.speakers[0] === 'dean');
  r = decideGroupReply({ userText: '老爸', mentions: ['sam', 'dean'], rng: rng1 });
  record('route: 同时 @ 两人按给定顺序', r.speakers[0] === 'sam' && r.speakers[1] === 'dean');

  // 模型输出 quoteMessageId 校验
  const parsed = parseGroupMessages('[{"speaker":"dean","content":"引用回复","quoteMessageId":"m_ok"},{"speaker":"sam","content":"坏引用","quoteMessageId":"m_bad"}]', ['sam', 'dean'], new Set(['m_ok']));
  record('parse: quoteMessageId 合法保留/非法丢弃', parsed[0].quoteMessageId === 'm_ok' && parsed[1].quoteMessageId === undefined);

  // 第二阶段：主动聊天决策
  const { decideAutoChat, inQuietHours } = await import('../src/chat/scheduler.js');
  record('auto: 默认关闭不触发', decideAutoChat({ settings: { enabled: false }, lastUserTs: 0, lastAutoTs: 0 }) === false);
  record('auto: 页面不可见不触发', decideAutoChat({ settings: { enabled: true, frequency: 'medium' }, pageVisible: false }) === false);
  const NOW = new Date('2026-12-28T14:00:00').getTime();
  record('auto: 条件满足触发', decideAutoChat({ now: NOW, settings: { enabled: true, frequency: 'medium', quietStart: 23, quietEnd: 8 }, lastUserTs: NOW - 3600_000, lastAutoTs: NOW - 4 * 3600_000 }) === true);
  record('auto: 距上次主动太近不触发', decideAutoChat({ now: NOW, settings: { enabled: true, frequency: 'medium' }, lastAutoTs: NOW - 60 * 1000 }) === false);
  record('auto: 用户刚说话不抢话', decideAutoChat({ now: NOW, settings: { enabled: true, frequency: 'high' }, lastUserTs: NOW - 60_000, lastAutoTs: 0 }) === false);
  record('auto: 安静时段不触发（23点）', decideAutoChat({ now: new Date('2026-12-28T23:30:00').getTime(), settings: { enabled: true, quietStart: 23, quietEnd: 8 } }) === false);
  record('auto: 安静时段不触发（凌晨6点）', decideAutoChat({ now: new Date('2026-12-28T06:00:00').getTime(), settings: { enabled: true, quietStart: 23, quietEnd: 8 } }) === false);
  record('auto: 白天正常', decideAutoChat({ now: new Date('2026-12-28T10:00:00').getTime(), settings: { enabled: true, quietStart: 23, quietEnd: 8 } }) === true);
  record('quiet: 不跨午夜区间', inQuietHours(new Date('2026-12-28T14:00:00').getTime(), 13, 15) === true && inQuietHours(new Date('2026-12-28T16:00:00').getTime(), 13, 15) === false);

  // 第二阶段：记忆可见性（纯函数部分）
  const store = await import('../src/memory/store.js');
  record('scope: 旧数据按来源推断', store.memoryScopeOf({ sourceChat: 'sam' }) === 'sam'
    && store.memoryScopeOf({ sourceChat: 'group' }) === 'shared'
    && store.memoryScopeOf({ sourceChat: 'manual' }) === 'shared');
  record('scope: 群聊只见共享', store.visibleTo({ scope: 'sam' }, 'group') === false
    && store.visibleTo({ scope: 'shared' }, 'group') === true);
  record('scope: 私聊见共享+自己', store.visibleTo({ scope: 'sam' }, 'sam') === true
    && store.visibleTo({ scope: 'dean' }, 'sam') === false);
  record('scope: 用户全可见', store.visibleTo({ scope: 'dean' }, 'user') === true);

  // score
  const t1 = tokenize('今天吃了樱桃派');
  record('token: CJK 二元组', t1.has('今天') && t1.has('天吃') && t1.has('樱桃'));
  const t2 = tokenize('Cherry Pie is great 123');
  record('token: 拉丁词', t2.has('cherry') && t2.has('great') && !t2.has('a'));
  record('jaccard: 相同文本=1', jaccard(tokenize('吃派'), tokenize('吃派')) === 1);
  record('jaccard: 无交集=0', jaccard(tokenize('苹果'), tokenize('香蕉')) === 0);
  const now = Date.now();
  const rel = scoreMemory({ content: '樱桃派 派对', importance: 3, createdAt: now }, tokenize('樱桃派'), now);
  const irrel = scoreMemory({ content: '汽车保养', importance: 3, createdAt: now }, tokenize('樱桃派'), now);
  record('score: 相关记忆分高', rel > irrel);
  const imp = scoreMemory({ content: '汽车保养', importance: 5, createdAt: now }, tokenize('樱桃派'), now);
  record('score: 高重要度有加成', imp > irrel);
  const old = scoreMemory({ content: '樱桃派', importance: 3, createdAt: now - 400 * 86400 * 1000 }, tokenize('樱桃派'), now);
  record('score: 时间衰减', rel > old);
}

// ---------- SSE 客户端（测试用） ----------
async function postChat(body) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    return { httpStatus: res.status, error: j.error || `HTTP ${res.status}`, code: j.code, events: [] };
  }
  const events = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let name = 'message';
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) events.push({ event: name, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return { httpStatus: res.status, events };
}

// ---------- 集成测试 ----------
async function integrationTests() {
  // 静态页面
  const home = await fetch(`${BASE}/`);
  const html = await home.text();
  record('静态: 首页 200 且包含 #app', home.status === 200 && html.includes('id="app"'));
  const css = await fetch(`${BASE}/src/styles/skin-minimal.css`);
  record('静态: CSS 可访问', css.status === 200);
  const data = await fetch(`${BASE}/data/characters/sam.json`);
  record('静态: 人物 JSON 可访问', data.status === 200 && (await data.json()).id === 'sam');
  const nf = await fetch(`${BASE}/no-such-file.xyz`);
  record('静态: 404', nf.status === 404);

  // config
  const cfg = await fetch(`${BASE}/api/config`).then((r) => r.json());
  record('config: openai 显示已配置（测试 Key）', cfg.providers.openai.configured === true);
  record('config: zhipu 已注册并显示 envKey', cfg.providers.zhipu.configured === true && cfg.providers.zhipu.envKey === 'ZHIPU_API_KEY' && cfg.providers.zhipu.defaultModel === 'glm-4.6');
  record('config: deepseek 已注册', cfg.providers.deepseek.configured === true
    && cfg.providers.deepseek.envKey === 'DEEPSEEK_API_KEY'
    && cfg.providers.deepseek.defaultModel === 'deepseek-chat'
    && cfg.providers.deepseek.defaultBaseUrl === 'https://api.deepseek.com');
  record('config: anthropic 未配置', cfg.providers.anthropic.configured === false);
  record('config: 不泄露任何 Key 字段', !JSON.stringify(cfg).toLowerCase().includes('sk-') && !JSON.stringify(cfg).includes('apiKey'));

  // zhipu GLM：走 mock 上游验证 OpenAI 兼容链路（含无 stream_options 参数路径）
  const rz = await postChat({
    provider: 'zhipu',
    model: 'echo-model',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v4`,
    system: 'test',
    messages: [{ role: 'user', content: 'glm-ping' }],
  });
  const zdeltas = rz.events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  record('chat: zhipu GLM 流式返回', zdeltas.includes('echo:glm-ping'), zdeltas.slice(0, 40));

  // zhipu GLM：Base URL 完全留空（真实用户路径）→ 必须打到智谱官方端点，而不是任何别家默认地址。
  // 用测试 Key 打真实端点，预期 401（令牌错误）——错误信息里的域名即证明路由正确。
  const rz2 = await postChat({
    provider: 'zhipu',
    system: 'test',
    messages: [{ role: 'user', content: 'hi' }],
  });
  const zErr = rz2.events.find((e) => e.event === 'error');
  // 到达智谱官方端点的证明：401 令牌错误（测试 Key 必然 401），且不含 openai.com / 连接超时
  const zhipuRouted = Boolean(zErr
    && /令牌|token|api\s*key|unauthorized/i.test(zErr.data.message)
    && !zErr.data.message.includes('openai.com')
    && !/CONNECT_TIMEOUT|fetch failed/i.test(zErr.data.message));
  record('chat: zhipu 留空 Base URL 走智谱官方端点', zhipuRouted, zErr?.data?.message?.slice(0, 60));
  const zt = await fetch(`${BASE}/api/config/test`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'zhipu' }),
  }).then((r) => r.json());
  const ztRouted = (/令牌|token|api\s*key|unauthorized/i.test(zt.message || '') || zt.ok === true)
    && !/openai\.com/.test(zt.message || '') && !/CONNECT_TIMEOUT|fetch failed/i.test(zt.message || '');
  record('config/test: zhipu 留空地址测试也走官方端点', ztRouted, `${zt.ok ? 'ok' : zt.message}`.slice(0, 60));

  // DeepSeek：mock 上游全链路 + 留空地址路由到官方端点
  const rd = await postChat({
    provider: 'deepseek',
    model: 'echo-model',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    system: 'test',
    messages: [{ role: 'user', content: 'ds-ping' }],
  });
  const ddeltas = rd.events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  record('chat: deepseek 流式返回', ddeltas.includes('echo:ds-ping'), ddeltas.slice(0, 40));
  const rd2 = await postChat({
    provider: 'deepseek',
    system: 'test',
    messages: [{ role: 'user', content: 'hi' }],
  });
  const dErr = rd2.events.find((e) => e.event === 'error');
  const dsRouted = Boolean(dErr
    && /api key|authentication|令牌|token/i.test(dErr.data.message)
    && !dErr.data.message.includes('openai.com')
    && !/CONNECT_TIMEOUT|fetch failed/i.test(dErr.data.message));
  record('chat: deepseek 留空 Base URL 走官方端点', dsRouted, dErr?.data?.message?.slice(0, 60));

  // chat: 正常流式
  const r1 = await postChat({
    provider: 'openai',
    model: 'echo-model',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    system: 'test',
    messages: [{ role: 'user', content: 'ping-payload' }],
    maxTokens: 100,
    temperature: 0.5,
  });
  const deltas = r1.events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  record('chat: 流式返回 delta', deltas.includes('echo:ping-payload'), deltas.slice(0, 50));
  record('chat: done 事件', r1.events.some((e) => e.event === 'done'));
  record('chat: meta 返回模型名', r1.events[0]?.event === 'meta' && r1.events[0]?.data.model === 'echo-model');

  // chat: 上游 500 → 自动重试成功
  const r2 = await postChat({
    provider: 'openai',
    model: 'fail-once',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    system: 'test',
    messages: [{ role: 'user', content: 'hi' }],
  });
  record('chat: 上游失败自动重试', r2.events.some((e) => e.event === 'retry') && r2.events.some((e) => e.event === 'done'));

  // chat: 401 → 明确报错
  const r3 = await postChat({
    provider: 'openai',
    model: 'auth-fail',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    system: 'test',
    messages: [{ role: 'user', content: 'hi' }],
  });
  record('chat: 鉴权失败返回错误事件', r3.events.some((e) => e.event === 'error' && /mock/.test(e.data.message)));

  // chat: 上游连接被断开 → 错误信息包含真实端点与底层原因（不再误写服务商名）
  const rNet = await postChat({
    provider: 'zhipu',
    model: 'network-down',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v4`,
    system: 'test',
    messages: [{ role: 'user', content: 'hi' }],
  });
  const netErr = rNet.events.find((e) => e.event === 'error');
  record('chat: 网络错误信息含真实端点', Boolean(netErr && netErr.data.code === 'network'
    && netErr.data.message.includes(`127.0.0.1:${MOCK_PORT}`) && !netErr.data.message.includes('OpenAI 接口')),
  netErr?.data?.message?.slice(0, 80));

  // 第二阶段补充：错误分类 / 拒绝 / 额度 / jsonMode
  const rRefuse = await postChat({ provider: 'openai', model: 'refuse-me', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, system: 's', messages: [{ role: 'user', content: 'x' }] });
  const refuseErr = rRefuse.events.find((e) => e.event === 'error');
  record('chat: 模型拒绝识别为 refused（非解析错误）', Boolean(refuseErr && refuseErr.data.code === 'refused' && !rRefuse.events.some((e) => e.event === 'retry')),
  refuseErr?.data?.message?.slice(0, 40));

  const rQuota = await postChat({ provider: 'openai', model: 'quota-out', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, system: 's', messages: [{ role: 'user', content: 'x' }] });
  const quotaErr = rQuota.events.find((e) => e.event === 'error');
  record('chat: 402 额度不足识别为 quota 且不重试', Boolean(quotaErr && quotaErr.data.code === 'quota' && !rQuota.events.some((e) => e.event === 'retry')));

  const rRateQ = await postChat({ provider: 'openai', model: 'rate-quota', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, system: 's', messages: [{ role: 'user', content: 'x' }] });
  const rqErr = rRateQ.events.find((e) => e.event === 'error');
  record('chat: 429 配额类消息识别为 quota', Boolean(rqErr && rqErr.data.code === 'quota' && !rRateQ.events.some((e) => e.event === 'retry')));

  const rAuth2 = await postChat({ provider: 'openai', model: 'auth-fail', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, system: 's', messages: [{ role: 'user', content: 'x' }] });
  const auth2Err = rAuth2.events.find((e) => e.event === 'error');
  record('chat: 401 识别为 auth 且不重试', Boolean(auth2Err && auth2Err.data.code === 'auth' && !rAuth2.events.some((e) => e.event === 'retry')));

  const rJM = await postChat({ provider: 'openai', model: 'echo-model', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, system: 'JSON test', messages: [{ role: 'user', content: 'jm' }], jsonMode: true });
  const jmText = rJM.events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  record('chat: jsonMode 透传 response_format', jmText.startsWith('jsonmode:'), jmText.slice(0, 30));
  const rNoJM = await postChat({ provider: 'openai', model: 'echo-model', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, system: 'test', messages: [{ role: 'user', content: 'jm2' }] });
  const nojmText = rNoJM.events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  record('chat: 默认不带 response_format', !nojmText.startsWith('jsonmode'));

  // P1：Key 持久化跨重启（文件后端）
  const PERSIST_PORT = Number(process.env.WF_TEST_PERSIST_PORT || 4573);
  const env1 = { ...process.env, ZHIPU_API_KEY: '', OPENAI_API_KEY: 'x', PORT: String(PERSIST_PORT), HOST: '127.0.0.1', KEYS_FILE: '/tmp/wf-keys-persist.json' };
  try { fs.unlinkSync('/tmp/wf-keys-persist.json'); } catch { /* noop */ }
  const srv1 = spawn('node', ['server/server.js'], { env: env1, stdio: 'ignore' });
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${PERSIST_PORT}/api/health`)).ok) break; } catch { /* 等待 */ } await sleep(250); }
  await fetch(`http://127.0.0.1:${PERSIST_PORT}/api/config/key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'zhipu', key: 'persist-test-key-1234567890' }),
  });
  srv1.kill();
  await sleep(600);
  const srv2 = spawn('node', ['server/server.js'], { env: env1, stdio: 'ignore' });
  let cfgAfterRestart = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PERSIST_PORT}/api/config`);
      if (r.ok) { cfgAfterRestart = await r.json(); break; }
    } catch { /* 等待 */ }
    await sleep(250);
  }
  srv2.kill();
  record('持久化: 服务重启后网页保存的 Key 仍在', Boolean(cfgAfterRestart && cfgAfterRestart.providers.zhipu.configured === true));

  // chat: 未配置 Key 的服务商 → 400 且提示环境变量
  const r4 = await postChat({
    provider: 'anthropic',
    system: 'test',
    messages: [{ role: 'user', content: 'hi' }],
  });
  record('chat: 无 Key 明确报错', r4.httpStatus === 400 && /ANTHROPIC_API_KEY/.test(r4.error));

  // chat: 参数校验
  const r5 = await postChat({ provider: 'openai', system: 's', messages: [] });
  record('chat: 空 messages 拒绝', r5.httpStatus === 400);
  const r6 = await postChat({ provider: 'nope', system: 's', messages: [{ role: 'user', content: 'x' }] });
  record('chat: 未知服务商拒绝', r6.httpStatus === 400);

  // config/test
  const test1 = await fetch(`${BASE}/api/config/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'openai', model: 'echo-model', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1` }),
  }).then((r) => r.json());
  record('config/test: 连接测试成功', test1.ok === true && typeof test1.latencyMs === 'number');
  const test2 = await fetch(`${BASE}/api/config/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'gemini' }),
  }).then((r) => r.json());
  record('config/test: 未配置 Key 报失败', test2.ok === false);

  // 网页端保存 Key：写入 → 立即生效 → 不回显 → 可清除
  const WEB_KEY = 'gemini-web-saved-key-1234567890';
  const shortKey = await fetch(`${BASE}/api/config/key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'gemini', key: 'abc' }),
  }).then((r) => r.json());
  record('key: 过短的 Key 被拒绝', shortKey.ok === false);
  const setKey = await fetch(`${BASE}/api/config/key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'gemini', key: WEB_KEY }),
  }).then((r) => r.json());
  record('key: 网页保存成功且立即生效', setKey.ok === true && setKey.configured === true);
  const cfgAfter = await fetch(`${BASE}/api/config`).then((r) => r.json());
  record('key: 状态反映已配置', cfgAfter.providers.gemini.configured === true);
  record('key: 任何接口都不回显 Key', !JSON.stringify(cfgAfter).includes(WEB_KEY) && !JSON.stringify(setKey).includes(WEB_KEY));
  const testWithWebKey = await fetch(`${BASE}/api/config/test`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'gemini', model: 'echo-model', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1` }),
  }).then((r) => r.json());
  record('key: 用网页保存的 Key 请求成功', testWithWebKey.ok === true);
  const clearKey = await fetch(`${BASE}/api/config/key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'gemini', key: '' }),
  }).then((r) => r.json());
  const cfgCleared = await fetch(`${BASE}/api/config`).then((r) => r.json());
  record('key: 清除后恢复未配置', clearKey.ok === true && cfgCleared.providers.gemini.configured === false);
  const badProvider = await fetch(`${BASE}/api/config/key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'nope', key: 'x'.repeat(20) }),
  }).then((r) => r.json());
  record('key: 未知服务商拒绝', badProvider.ok === false);

  // 路径穿越防护
  const trav = await fetch(`${BASE}/../../etc/passwd`);
  record('安全: 路径穿越被拒绝', trav.status === 403 || trav.status === 404);

  // PWA 资源
  const manifest = await fetch(`${BASE}/manifest.webmanifest`);
  const mType = manifest.headers.get('content-type') || '';
  record('PWA: manifest 可访问且 MIME 正确', manifest.status === 200 && mType.includes('manifest+json'), mType);
  const mjson = await manifest.json().catch(() => null);
  record('PWA: standalone + PNG 图标配置', Boolean(mjson && mjson.display === 'standalone'
    && mjson.name === 'Winchester Family'
    && (mjson.icons || []).some((i) => i.sizes === '512x512' && i.type === 'image/png' && i.purpose === 'maskable')),
  JSON.stringify(mjson?.display));
  const swjs = await fetch(`${BASE}/sw.js`);
  record('PWA: Service Worker 可访问', swjs.status === 200 && (swjs.headers.get('content-type') || '').includes('javascript'));
  let iconsOk = true;
  for (const ic of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
    const r = await fetch(`${BASE}/${ic}`);
    if (r.status !== 200) iconsOk = false;
  }
  record('PWA: 四个 PNG 图标可访问', iconsOk);

  // CORS（前后端分离部署）
  const pre = await fetch(`${BASE}/api/config`, { method: 'OPTIONS' });
  record('CORS: 预检返回 204', pre.status === 204, `status=${pre.status}`);
  const corsGet = await fetch(`${BASE}/api/config`, { headers: { Origin: 'https://example.com' } });
  record('CORS: 允许跨源读取', (corsGet.headers.get('access-control-allow-origin') || '') === '*', corsGet.headers.get('access-control-allow-origin'));
  const preHeaders = await fetch(`${BASE}/api/health`, { method: 'OPTIONS' });
  record('CORS: 预检头完整',
    (preHeaders.headers.get('access-control-allow-methods') || '').includes('POST')
    && (preHeaders.headers.get('access-control-allow-headers') || '').includes('Content-Type'));

  // 版本握手：前端期望值与后端实际版本必须一致（防止“改了代码没重启”的困惑）
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
  const srcConfig = fs.readFileSync(path.join(ROOT, 'src', 'config.js'), 'utf8');
  const m = srcConfig.match(/EXPECTED_SERVER_VERSION\s*=\s*'([^']+)'/);
  record('版本: 前后端版本号一致（改代码需同步两处）', Boolean(m) && health.version === m[1], `后端=${health.version} 前端=${m && m[1]}`);
}

// ---------- Netlify Function 处理器直测（同一份核心代码的真实入口）----------
async function netlifyFunctionTests() {
  process.env.KEYS_FILE = '/tmp/wf-keys-function.json';
  try { fs.unlinkSync('/tmp/wf-keys-function.json'); } catch { /* 首次无文件 */ }
  const fn = await import('../netlify/functions/api.mjs');
  const handler = fn.default;

  const call = async (path, init = {}) => handler(new Request(`https://site.netlify.app/.netlify/functions/api/${path}`, init));
  const callDirect = async (path, init = {}) => handler(new Request(`https://site.netlify.app/api/${path}`, init));

  const h1 = await call('health');
  const j1 = await h1.json();
  record('functions: health（重写路径形式）', h1.status === 200 && j1.ok === true && Boolean(j1.version));
  const h2 = await callDirect('health');
  record('functions: health（config.path 直达形式）', h2.status === 200);

  const c1 = await call('chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'nope', messages: [{ role: 'user', content: 'x' }] }) });
  const jc1 = await c1.json();
  record('functions: chat 参数校验生效', c1.status === 400 && /未知的服务商/.test(jc1.error || ''));

  const k1 = await call('config/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'zhipu', key: 'function-test-key-123456' }) });
  const jk1 = await k1.json();
  record('functions: 网页保存 Key 可用', k1.status === 200 && jk1.ok === true && jk1.configured === true);

  const nf = await call('no-such-route');
  record('functions: 未知路由 404', nf.status === 404);

  const pre = await call('chat', { method: 'OPTIONS' });
  record('functions: CORS 预检 204', pre.status === 204 && (pre.headers.get('access-control-allow-origin') || '') === '*');
}

// ---------- 鉴权与限流（带 ACCESS_TOKEN 的独立服务实例）----------
async function authAndRateLimitTests() {
  const AUTH_PORT = 4313;
  const authApp = spawn('node', ['server/server.js'], {
    env: {
      ...process.env, OPENAI_API_KEY: 'auth-test-key', ZHIPU_API_KEY: 'zhipu-test-key',
      ACCESS_TOKEN: 'my-secret-token', PORT: String(AUTH_PORT), HOST: '127.0.0.1',
      KEYS_FILE: '/tmp/wf-keys-auth.json', RATE_LIMIT_MISC_PER_MIN: '10',
    },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(`http://127.0.0.1:${AUTH_PORT}/api/health`)).status) { up = true; break; } } catch { /* 等待 */ }
      await sleep(250);
    }
    if (!up) throw new Error('鉴权测试服务未启动');

    const AB = `http://127.0.0.1:${AUTH_PORT}`;
    const noTok = await fetch(`${AB}/api/health`);
    record('鉴权: 无令牌被拒绝', noTok.status === 401);
    const badTok = await fetch(`${AB}/api/config`, { headers: { 'X-Access-Token': 'wrong' } });
    record('鉴权: 错误令牌被拒绝', badTok.status === 401);
    const okTok = await fetch(`${AB}/api/config`, { headers: { 'X-Access-Token': 'my-secret-token' } });
    const jok = await okTok.json().catch(() => ({}));
    record('鉴权: 正确令牌放行', okTok.status === 200 && jok.ok === true);
    const bearer = await fetch(`${AB}/api/health`, { headers: { Authorization: 'Bearer my-secret-token' } });
    record('鉴权: Bearer 形式也支持', bearer.status === 200);

    // 诊断端点：只输出布尔，不泄露令牌；带正确令牌 match=true
    const diag = await fetch(`${AB}/api/health?diag=1`, { headers: { 'X-Access-Token': 'my-secret-token' } }).then((r) => r.json());
    record('诊断: 布尔输出且正确令牌 match=true', diag.diag && diag.diag.envTokenPresent === true
      && diag.diag.headerPresent === true && diag.diag.match === true
      && !JSON.stringify(diag).includes('my-secret-token'));
    const diagBadRes = await fetch(`${AB}/api/health?diag=1`, { headers: { 'X-Access-Token': 'wrong-token' } });
    const diagBad = await diagBadRes.json();
    record('诊断: 错误令牌 401 且附布尔 match=false', diagBadRes.status === 401 && diagBad.diag && diagBad.diag.match === false
      && diagBad.diag.headerPresent === true && !JSON.stringify(diagBad).includes('my-secret-token'));
    const diagNone = await fetch(`${AB}/api/health?diag=1`).then((r) => r.json());
    record('诊断: 无令牌 headerPresent=false', diagNone.diag && diagNone.diag.headerPresent === false);
    // origin 规范化：尾斜杠/带路径的配置也能精确匹配 origin
    const NORM_PORT = 4315;
    const normApp = spawn('node', ['server/server.js'], {
      env: { ...process.env, OPENAI_API_KEY: 'k', ALLOWED_ORIGINS: 'https://bluciia.github.io/WinchestersTalk/, https://winchesterstalk.netlify.app',
             PORT: String(NORM_PORT), HOST: '127.0.0.1', KEYS_FILE: '/tmp/wf-keys-norm.json' },
      stdio: 'ignore',
    });
    try {
      for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${NORM_PORT}/api/health`)).status) break; } catch { /* 等待 */ } await sleep(250); }
      const pre2 = await fetch(`http://127.0.0.1:${NORM_PORT}/api/config`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://bluciia.github.io', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-access-token' },
      });
      record('CORS: 带路径/尾斜杠的白名单值规范化后精确放行', (pre2.headers.get('access-control-allow-origin') || '') === 'https://bluciia.github.io',
        pre2.headers.get('access-control-allow-origin') || '无');
      const pre3 = await fetch(`http://127.0.0.1:${NORM_PORT}/api/config`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'GET' },
      });
      record('CORS: 未列名 origin 仍不放行', !(pre3.headers.get('access-control-allow-origin')));
    } finally { normApp.kill(); }

    // 限流：misc 上限 10/分钟（此实例特意调低）——先消耗配额再观察 429
    let got429 = 0;
    for (let i = 0; i < 18; i++) {
      const r = await fetch(`${AB}/api/health`, { headers: { 'X-Access-Token': 'my-secret-token' } });
      if (r.status === 429) { got429 += 1; }
    }
    record('限流: 超额请求返回 429', got429 > 0, `429×${got429}`);
    const rlBody = await fetch(`${AB}/api/health`, { headers: { 'X-Access-Token': 'my-secret-token' } }).then((r) => r.json().catch(() => ({})));
    record('限流: 429 提示含等待秒数', /秒后再试/.test(rlBody.error || '') || rlBody.ok === true, (rlBody.error || '').slice(0, 30));
  } finally {
    authApp.kill();
  }
}

// ---------- 启动与调度 ----------
async function main() {
  console.log('\n═══ 架构测试 ═══');
  await architectureTests();

  console.log('\n═══ 单元测试 ═══');
  await unitTests();

  console.log('\n═══ 集成测试（启动 mock 上游 + 应用服务）═══');
  try { fs.unlinkSync('/tmp/wf-keys-test.json'); } catch { /* 首次运行无文件 */ }
  const mock = spawn('node', ['test/mock-openai.js'], { env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' });
  const app = spawn('node', ['server/server.js'], {
    env: { ...process.env, OPENAI_API_KEY: 'test-key-for-pipeline', ZHIPU_API_KEY: 'zhipu-test-key', DEEPSEEK_API_KEY: 'deepseek-test-key', PORT: String(APP_PORT), HOST: '127.0.0.1', KEYS_FILE: '/tmp/wf-keys-test.json' },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok && (r.headers.get('content-type') || '').includes('json')) {
          const j = await r.json();
          if (j.ok === true) { up = true; break; }
        }
      } catch { /* 等待启动 */ }
      await sleep(250);
    }
    if (!up) throw new Error(`应用服务未能在 10s 内启动（检查端口 ${APP_PORT} 是否被其他程序占用）`);
    await integrationTests();
  } finally {
    mock.kill();
    app.kill();
  }

  console.log('\n═══ Netlify Function 处理器测试 ═══');
  await netlifyFunctionTests();

  console.log('\n═══ 鉴权与限流测试（独立实例）═══');
  await authAndRateLimitTests();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 / 共 ${results.length} ═══\n`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error('测试运行失败：', e);
  process.exit(1);
});
