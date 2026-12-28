// Google Gemini 适配器（generativelanguage.googleapis.com，SSE 流式）
import { ChatError } from '../lib/http.js';
import { readErrorMessage } from './sse.js';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const NAME_MAP = { sam: 'Sam', dean: 'Dean' };

function buildContents(messages) {
  const merged = [];
  for (const m of messages) {
    const content = String(m.content ?? '');
    const text = m.role === 'assistant' && m.speaker
      ? `${NAME_MAP[m.speaker] || m.speaker}: ${content}`
      : content;
    const role = m.role === 'assistant' ? 'model' : 'user';
    const last = merged[merged.length - 1];
    if (last && last.role === role) {
      last.parts[0].text += `\n\n${text}`;
    } else {
      merged.push({ role, parts: [{ text }] });
    }
  }
  return merged;
}

async function* stream({ apiKey, baseUrl, model, system, messages, maxTokens, temperature, signal, jsonMode = false }) {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: buildContents(messages),
    generationConfig: {
      maxOutputTokens: Math.max(64, Math.min(32000, maxTokens || 1024)),
      temperature,
      // 原生 Structured Outputs（Gemini responseMimeType）
      ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
    },
  };

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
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
        if (j.error) {
          throw new ChatError(j.error.message || '上游流式返回错误', { code: 'upstream_stream' });
        }
        const cand = j.candidates?.[0];
        const parts = cand?.content?.parts;
        if (Array.isArray(parts)) {
          for (const p of parts) {
            if (typeof p.text === 'string' && p.text) yield { type: 'delta', text: p.text };
          }
        }
        // 拒绝：安全拦截 / 截断：达到 token 上限
        const fr = cand?.finishReason;
        if (fr === 'SAFETY' || fr === 'PROHIBITED' || fr === 'BLOCKLIST' || fr === 'RECITATION' || j.promptFeedback?.blockReason) {
          yield { type: 'refusal', text: j.promptFeedback?.blockReason || fr };
        } else if (fr === 'MAX_TOKENS') {
          yield { type: 'truncated' };
        }
        if (j.usageMetadata) {
          inputTokens = j.usageMetadata.promptTokenCount || inputTokens;
          outputTokens = j.usageMetadata.candidatesTokenCount || outputTokens;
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
  yield { type: 'usage', input: inputTokens, output: outputTokens };
}

export const geminiProvider = {
  id: 'gemini',
  label: 'Google Gemini',
  envKey: 'GEMINI_API_KEY',
  defaultBaseUrl: DEFAULT_BASE,
  defaultModel: 'gemini-2.5-flash',
  models: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
  stream,
};
