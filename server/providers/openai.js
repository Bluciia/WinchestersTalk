// OpenAI 兼容 Chat Completions 适配器（支持自定义 Base URL 的兼容服务商）
import { ChatError } from '../lib/http.js';
import { eachSSEResponse, readErrorMessage } from './sse.js';

const DEFAULT_BASE = 'https://api.openai.com/v1';

function mapMessages(system, messages) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: String(m.content) });
    } else {
      const msg = { role: 'assistant', content: String(m.content) };
      // 群聊中带 speaker 标记，帮助模型区分两个角色
      if (m.speaker && /^[a-zA-Z0-9_-]{1,32}$/.test(m.speaker)) msg.name = m.speaker;
      out.push(msg);
    }
  }
  return out;
}

// 通用 OpenAI 兼容流式请求（OpenAI / Zhipu GLM / 各类兼容转发共用）
// streamOptions: 是否携带 stream_options.include_usage（部分兼容端点不接受该参数）
async function* stream({ apiKey, baseUrl, model, system, messages, maxTokens, temperature, signal, streamOptions = true }) {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const url = `${base}/chat/completions`;

  const body = {
    model,
    messages: mapMessages(system, messages),
    stream: true,
  };
  // 新系列模型（o1/o3/o4/gpt-5…）要求 max_completion_tokens，且不支持自定义 temperature
  const newSeries = /^(o\d|gpt-5)/i.test(model);
  if (newSeries) {
    body.max_completion_tokens = maxTokens;
  } else {
    body.max_tokens = maxTokens;
    body.temperature = temperature;
  }
  if (streamOptions) body.stream_options = { include_usage: true };

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw new ChatError('请求已取消', { code: 'aborted' });
    const cause = e.cause?.code || e.cause?.message || e.message || '未知原因';
    throw new ChatError(`无法连接到 ${url}（${cause}）`, { code: 'network', retryable: true });
  }

  if (!response.ok) {
    const msg = await readErrorMessage(response);
    throw new ChatError(msg, {
      status: response.status,
      code: 'upstream',
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    });
  }

  let usage = null;
  let buffer = '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) {
          throw new ChatError(j.error.message || '上游流式返回错误', { code: 'upstream_stream', retryable: false });
        }
        const delta = j.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) yield { type: 'delta', text: delta };
        if (j.usage) usage = j.usage;
      }
    }
  } catch (e) {
    if (e instanceof ChatError) throw e;
    if (signal?.aborted) throw new ChatError('请求已取消', { code: 'aborted' });
    throw new ChatError(`流式读取中断：${e.message}`, { code: 'stream_broken', retryable: false });
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }
  if (usage) yield { type: 'usage', input: usage.prompt_tokens, output: usage.completion_tokens };
}

export { stream as openAICompatibleStream };

export const openaiProvider = {
  id: 'openai',
  label: 'OpenAI',
  envKey: 'OPENAI_API_KEY',
  envKeys: ['OPENAI_API_KEY'],
  defaultBaseUrl: DEFAULT_BASE,
  defaultModel: 'gpt-4o-mini',
  models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'gpt-5-mini', 'gpt-5'],
  stream,
};
