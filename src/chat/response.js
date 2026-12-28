// 统一 API 客户端：POST /api/chat，解析后端 SSE 流
// 返回 { text, usage }；出错抛出 Error（message 面向用户可读）
import { getSettings } from '../settings/state.js';
import { apiUrl, apiHeaders } from '../config.js';

export async function streamChat({ system, messages, maxTokens, temperature, signal, onDelta, onRetry, jsonMode = false }) {
  const prefs = getSettings().apiPrefs;
  const adv = getSettings().advanced;

  // 离线前置检查：明确报错，绝不伪造回复
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const e = new Error('当前处于离线状态——联网后再发送');
    e.code = 'offline';
    throw e;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(15000, adv.requestTimeoutMs || 180000));
  if (signal) {
    if (signal.aborted) { clearTimeout(timeout); throw new Error('请求已取消'); }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let res;
  try {
    res = await fetch(apiUrl('/api/chat'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        provider: prefs.provider,
        model: prefs.model || undefined,
        baseUrl: prefs.baseUrl || undefined,
        system,
        messages,
        maxTokens: maxTokens ?? prefs.maxTokens,
        temperature: temperature ?? prefs.temperature,
        jsonMode,
      }),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timeout);
    if (controller.signal.aborted) throw new Error('请求超时或已取消，请重试');
    if (e.name === 'TypeError' || /load failed|failed to fetch/i.test(e.message)) {
      throw new Error(`连不上后端（${apiUrl('/api/chat')}）：请确认 npm start 正在运行；如果用单文件版或前后端分开部署，去「设置 → AI 服务商」填写服务器地址`);
    }
    throw new Error(`请求失败：${e.message}`);
  }

  if (!res.ok) {
    clearTimeout(timeout);
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      if (j.error) msg = j.error;
    } catch { /* noop */ }
    throw new Error(msg);
  }
  if (!res.body) {
    clearTimeout(timeout);
    throw new Error('本地服务未返回数据流');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let usage = null;
  let done = false;
  let streamError = null;

  const handleEvent = (eventName, dataStr) => {
    let data;
    try { data = JSON.parse(dataStr); } catch { data = {}; }
    if (eventName === 'delta' && typeof data.text === 'string') {
      text += data.text;
      if (onDelta) onDelta(data.text, text);
    } else if (eventName === 'usage') {
      usage = data;
    } else if (eventName === 'retry') {
      if (onRetry) onRetry(data);
    } else if (eventName === 'done') {
      done = true;
    } else if (eventName === 'error') {
      streamError = new Error(data.message || '请求失败');
      streamError.code = data.code;
      streamError.partial = Boolean(data.partial);
      done = true;
    }
  };

  try {
    for (;;) {
      const { done: readDone, value } = await reader.read();
      if (readDone) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      // SSE 事件以空行分隔
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let eventName = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) handleEvent(eventName, dataLines.join('\n'));
      }
    }
  } catch (e) {
    if (controller.signal.aborted) throw new Error('请求超时或已取消，请重试');
    throw new Error(`数据流中断：${e.message}`);
  } finally {
    clearTimeout(timeout);
    try { reader.releaseLock(); } catch { /* noop */ }
  }

  if (streamError) {
    if (streamError.code === 'network') {
      streamError.message += '。（这家服务商当前网络访问不到：OpenAI/Claude 在国内通常无法直连；如果你用的是智谱 Key，去 设置 → AI 服务商 点选「智谱 GLM」再试）';
    }
    throw streamError;
  }
  if (!done && !text) throw new Error('连接中断，未收到任何数据');
  return { text, usage };
}
