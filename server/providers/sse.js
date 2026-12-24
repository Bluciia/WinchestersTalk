// 上游 SSE 响应解析：把 fetch Response 的流拆成 data 行回调
export async function eachSSEResponse(response, onData) {
  if (!response.body) throw new Error('上游未返回响应体');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data) onData(data);
        }
      }
    }
    const rest = buffer.trim();
    if (rest.startsWith('data:')) {
      const data = rest.slice(5).trim();
      if (data) onData(data);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }
}

// 读取完整错误响应文本（尽量提取可读 message）
export async function readErrorMessage(response) {
  let text = '';
  try { text = await response.text(); } catch { /* noop */ }
  if (!text) return `上游返回 HTTP ${response.status}`;
  try {
    const j = JSON.parse(text);
    const m = j?.error?.message || j?.error?.msg || j?.message || j?.msg;
    if (m) return String(m);
  } catch { /* 非 JSON */ }
  return text.slice(0, 500);
}
