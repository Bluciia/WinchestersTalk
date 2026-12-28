// Anthropic Claude Messages API 适配器
import { ChatError } from '../lib/http.js';
import { readErrorMessage } from './sse.js';

const DEFAULT_BASE = 'https://api.anthropic.com';
const API_VERSION = '2023-06-01';

const NAME_MAP = { sam: 'Sam', dean: 'Dean' };

// Anthropic 要求 system 单独传，messages 以 user 开头且角色交替；
// 连续同角色的消息合并，assistant 角色带说话人前缀以区分 Sam / Dean。
function buildMessages(messages) {
  const merged = [];
  for (const m of messages) {
    const content = String(m.content ?? '');
    const text = m.role === 'assistant' && m.speaker
      ? `${NAME_MAP[m.speaker] || m.speaker}: ${content}`
      : content;
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) {
      last.content += `\n\n${text}`;
    } else {
      merged.push({ role: m.role, content: text });
    }
  }
  while (merged.length && merged[0].role !== 'user') {
    // 开头若是 assistant 历史则丢掉（API 要求 user 开头）
    merged.shift();
  }
  if (!merged.length) merged.push({ role: 'user', content: '（开始聊天）' });
  return merged;
}

async function* stream({ apiKey, baseUrl, model, system, messages, maxTokens, temperature, signal }) {
  let base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  if (!/\/v\d+$/.test(base)) base = `${base}/v1`;
  const url = `${base}/messages`;

  const body = {
    model,
    system,
    max_tokens: Math.max(64, Math.min(16000, maxTokens || 1024)),
    temperature,
    stream: true,
    messages: buildMessages(messages),
  };

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': API_VERSION,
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

  let inputTokens = 0;
  let outputTokens = 0;
  let lastStop = '';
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
        if (!data) continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        const type = j.type;
        if (type === 'content_block_delta') {
          const text = j.delta?.text;
          if (typeof text === 'string' && text) yield { type: 'delta', text };
        } else if (type === 'message_start') {
          inputTokens = j.message?.usage?.input_tokens || inputTokens;
        } else if (type === 'message_delta') {
          outputTokens = j.usage?.output_tokens || outputTokens;
          const sr = j.delta?.stop_reason;
          if (sr === 'refusal') lastStop = 'refusal';
          if (sr === 'max_tokens') lastStop = 'max_tokens';
        } else if (type === 'error') {
          throw new ChatError(j.error?.message || '上游流式返回错误', { code: 'upstream_stream' });
        }
      }
    }
  } catch (e) {
    if (e instanceof ChatError) throw e;
    if (signal?.aborted) throw new ChatError('请求已取消', { code: 'aborted' });
    throw new ChatError(`流式读取中断：${e.message}`, { code: 'stream_broken' });
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }
  if (lastStop === 'refusal') yield { type: 'refusal', text: 'refusal' };
  if (lastStop === 'max_tokens') yield { type: 'truncated' };
  yield { type: 'usage', input: inputTokens, output: outputTokens };
}

export const anthropicProvider = {
  id: 'anthropic',
  label: 'Anthropic Claude',
  envKey: 'ANTHROPIC_API_KEY',
  defaultBaseUrl: DEFAULT_BASE,
  defaultModel: 'claude-sonnet-4-5',
  models: ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-haiku-4-5', 'claude-3-7-sonnet-latest'],
  stream,
};
