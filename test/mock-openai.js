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
    if (model === 'empty-model') {
      return sendAny(res, isGemini, ['']);
    }
    // 默认：把收到的最后一条用户消息回显，验证传输链路
    return sendAny(res, isGemini, [`echo:${String(lastContent).slice(0, 40)}`]);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-openai] listening on http://127.0.0.1:${PORT}`);
});
