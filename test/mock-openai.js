// 测试专用：模拟 OpenAI 兼容上游服务器（SSE 流式）。
// 只被 test/run-tests.js 使用，与应用功能无关，绝不在应用内伪造角色回复。
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 4311);

let failOnceCounter = 0;

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function sendSSE(res, events, usage = { prompt_tokens: 10, completion_tokens: 5 }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  for (const text of events) {
    res.write(sseChunk({ choices: [{ index: 0, delta: { content: text } }] }));
  }
  res.write(sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }));
  res.write('data: [DONE]\n\n');
  res.end();
}

// Gemini 形状的 SSE（candidates.content.parts + usageMetadata）
function sendGeminiSSE(res, events) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  for (const text of events) {
    res.write(sseChunk({ candidates: [{ content: { parts: [{ text }] } }] }));
  }
  res.write(sseChunk({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }));
  res.end();
}

function sendAny(res, isGemini, events) {
  if (isGemini) return sendGeminiSSE(res, events);
  return sendSSE(res, events);
}

const server = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0];
  const isGemini = /\/models\/[^/]+:streamGenerateContent$/.test(pathname);
  // 接受任意版本前缀的 OpenAI 兼容端点 + Gemini 形状端点
  const isOpenAI = /\/v\d+\/chat\/completions$/.test(pathname);
  if (req.method !== 'POST' || (!isOpenAI && !isGemini)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'not found' } }));
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let json = {};
    try { json = JSON.parse(body); } catch { /* noop */ }
    const model = json.model || '';
    const sys = String(json.messages?.[0]?.content || '') + String(json.system || '');
    const lastContent = (json.messages || []).filter((m) => m.role === 'user').pop()?.content || '';

    // 按系统提示词识别请求类型，返回对应形状的数据
    if (sys.includes('记忆管理器')) {
      return sendAny(res, isGemini, ['{"memories":[{"content":"她在测试对话里提到了樱桃派","importance":4,"people":["user"]}]}']);
    }
    if (sys.includes('压缩')) {
      return sendAny(res, isGemini, ['测试摘要：一家人讨论了晚餐和周末计划。']);
    }
    if (model === 'auth-fail') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided (mock)' } }));
    }
    if (model === 'fail-once') {
      // 奇数次请求返回 500，偶数次成功——服务端会重试一次，因此测试里必然先失败后成功
      failOnceCounter += 1;
      if (failOnceCounter % 2 === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'mock upstream 500 (odd attempt)' } }));
      }
    }
    if (model === 'network-down') {
      res.destroy();
      return;
    }
    if (model === 'bad-json') {
      // 第一次输出非 JSON；修复请求（包含重发指令）时输出合法 JSON
      if (String(lastContent).includes('不是合法的 JSON')) {
        return sendAny(res, isGemini, ['[{"speaker":"sam","content":"修好了"}]']);
      }
      return sendAny(res, isGemini, ['哎呀我觉得今天天气不错', '，适合出去兜风。']);
    }
    if (model === 'group-model') {
      return sendAny(res, isGemini, ['[{"speaker":"sam","content":"第一条"},{"speaker":"dean","content":"第二条"}]']);
    }
    if (model === 'two-slow') {
      // 两条长消息：客户端逐条揭示有 ~900ms 间隔，用于测试过期请求让位
      const long1 = '调度测试首条消息' + '内容填充'.repeat(12);
      const long2 = '调度测试次条消息' + '内容填充'.repeat(12);
      return sendAny(res, isGemini, [`[{"speaker":"sam","content":"${long1}"},{"speaker":"dean","content":"${long2}"}]`]);
    }
    if (model === 'flood-dup') {
      // 极端场景：返回6条完全相同的消息
      const m = JSON.stringify({speaker:'dean',content:'没生气，就是不想你小小年纪就学我这套'});
      return sendAny(res, isGemini, ['[' + Array(6).fill(m).join(',') + ']']);
    }
    if (model === 'flood-priv') {
      // 私聊极端场景：流式输出重复 ||| 分段
      return sendAny(res, isGemini, ['重复内容|||重复内容|||重复内容|||重复内容|||重复内容|||重复内容']);
    }
    if (model === 'repeat-old') {
      // 主动聊天复读机：无论上下文如何，每次都返回同一段「啤酒/肋排/牛奶」对话
      // （模拟生产环境不同时间旁观生成相同对话的模型行为）
      return sendAny(res, isGemini, ['[{"speaker":"dean","content":"Sammy，肋排腌上了。你那瓶啤酒还捎不捎？"},{"speaker":"sam","content":"捎。我这就往回走。"},{"speaker":"dean","content":"路上顺便看一眼牛奶还有没有，没了带一盒回来"}]']);
    }
    if (model === 'auto-fresh') {
      // 主动聊天新内容（与全文件其他 mock 内容不重叠，供新颖性闸门场景使用）
      return sendAny(res, isGemini, ['[{"speaker":"sam","content":"车库的工具箱我理好了，缺一卷电工胶带"},{"speaker":"dean","content":"知道了，明天补货的时候一起带上"}]']);
    }
    if (model === 'bl-violate') {
      // 默认返回含违禁表达的 JSON；看到 BLACKLIST-RETRY 标记后返回干净内容
      if (String(sys).includes('BLACKLIST-RETRY')) {
        return sendAny(res, isGemini, ['[{"speaker":"dean","content":"换过的干净说法"}]']);
      }
      return sendAny(res, isGemini, ['[{"speaker":"dean","content":"这账我得跟你算算，上次那顿饭你赖掉了"}]']);
    }
    if (model === 'dup-model') {
      // 同轮完全重复的条目（模型抖动）：客户端应幂等只落一条
      return sendAny(res, isGemini, ['[{"speaker":"dean","content":"完全相同的重复消息"},{"speaker":"dean","content":"完全相同的重复消息"},{"speaker":"dean","content":"完全相同的重复消息"}]']);
    }
    if (model === 'fancy-speakers') {
      // 全名/大写/空消息混排：应保留两条有效消息且保持顺序
      return sendAny(res, isGemini, ['[{"speaker":"Sam Winchester","content":"全名回复","emotion":"gentle"},{"speaker":"DEAN","content":""},{"speaker":"sam","content":"小写回复"}]']);
    }
    if (model === 'truncated-json') {
      // 模拟 max_tokens 截断：JSON 没写完
      return sendAny(res, isGemini, ['[{"speaker":"sam","content":"截断前内容"},{"speaker":"dean","content":"第二']);
    }
    if (model === 'single-object') {
      return sendAny(res, isGemini, ['{"speaker":"dean","content":"单对象回复"}']);
    }
    if (model === 'wrapped-text') {
      return sendAny(res, isGemini, ['好的，以下是回复：\n[{"speaker":"sam","content":"包裹JSON"}]\n希望有帮助']);
    }
    if (model === 'refuse-me') {
      // OpenAI 形式的 refusal 字段
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
      res.write(sseChunk({ choices: [{ index: 0, delta: { refusal: '内容不合适' } }] }));
      res.end();
      return;
    }
    if (model === 'quota-out') {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'insufficient quota (mock)' } }));
    }
    if (model === 'rate-quota') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'You exceeded your current quota (mock)' } }));
    }
    if (model === 'empty-model') {
      return sendAny(res, isGemini, ['']);
    }
    // 默认：把收到的最后一条用户消息回显（附带 response_format 标记，验证 jsonMode 透传）
    const jm = json.response_format ? 'jsonmode:' : '';
    return sendAny(res, isGemini, [`${jm}echo:${String(lastContent).slice(0, 40)}`]);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-openai] listening on http://127.0.0.1:${PORT}`);
});
