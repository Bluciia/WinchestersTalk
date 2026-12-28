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

// HTTP 状态 → 错误分类（auth/quota/rate/upstream），重试策略据此决定
function classifyStatus(status, msgText) {
  const m = String(msgText || '').toLowerCase();
  if (status === 401 || status === 403) return { code: 'auth', retryable: false };
  if (status === 402) return { code: 'quota', retryable: false };
  if (status === 429) {
    if (/quota|insufficient|余额|欠费|充值/.test(m)) return { code: 'quota', retryable: false };
    return { code: 'rate_limited', retryable: true };
  }
  if (status >= 500) return { code: 'upstream', retryable: true };
  return { code: 'upstream', retryable: false };
}

// 通用 OpenAI 兼容流式请求（OpenAI / Zhipu GLM / DeepSeek / 各类兼容转发共用）
// streamOptions: 是否携带 stream_options.include_usage（部分兼容端点不接受该参数）
// jsonMode: 尝试原生 Structured Outputs；端点不支持时自动去掉该参数重发一次
async function* stream(opts) {
  const { apiKey, baseUrl, model, system, messages, maxTokens, temperature, signal, streamOptions = true, jsonMode = false } = opts;
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const url = `${base}/chat/completions`;

  const makeBody = (withJsonMode) => {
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
    if (withJsonMode) body.response_format = { type: 'json_object' };
    return body;
  };

  const doFetch = (body) => fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  let response;
  try {
    response = await doFetch(makeBody(jsonMode));
    // 端点不支持 response_format → 去掉后重发一次（未输出任何内容前，安全）
    if (!response.ok && jsonMode && response.status === 400) {
      const peek = await response.clone().text().catch(() => '');
      if (/response_format|json_object|json mode/i.test(peek)) {
        response = await doFetch(makeBody(false));
      }
    }
  } catch (e) {
    if (signal?.aborted) throw new ChatError('请求已取消', { code: 'aborted' });
    const cause = e.cause?.code || e.cause?.message || e.message || '未知原因';
    throw new ChatError(`无法连接到 ${url}（${cause}）`, { code: 'network', retryable: true });
  }

  if (!response.ok) {
    const msg = await readErrorMessage(response);
    const cls = classifyStatus(response.status, msg);
    throw new ChatError(msg, { status: response.status, ...cls });
  }

  let usage = null;
  let truncated = false;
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
          const cls = classifyStatus(response.status || 500, j.error.message);
          throw new ChatError(j.error.message || '上游流式返回错误', { code: cls.code === 'upstream' ? 'upstream_stream' : cls.code, retryable: false });
        }
        const choice = j.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === 'string' && delta) yield { type: 'delta', text: delta };
        // 模型拒绝（OpenAI refusal 字段）
        if (choice?.delta?.refusal || choice?.message?.refusal) {
          yield { type: 'refusal', text: String(choice.delta?.refusal || choice.message?.refusal) };
        }
        if (choice?.finish_reason === 'content_filter') {
          yield { type: 'refusal', text: 'content_filter' };
        }
        if (choice?.finish_reason === 'length') truncated = true;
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
  if (truncated) yield { type: 'truncated' };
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
