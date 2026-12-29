// ============================================================
// 平台无关的 API 核心：输入 Web Request，输出 Web Response。
// 两种宿主共用同一份代码（保证行为一致、测试互通）：
//   1. 本地 Node（server/server.js 适配）
//   2. Netlify Functions（netlify/functions/api.mjs 直接透传）
// 职责：路由 / CORS / 访问令牌认证 / 限流 / SSE 流式 / 业务接口
// ============================================================
import { ChatError, sleep } from './lib/http.js';
import { initKeys, setStoredKey, ensureKeysReady } from './lib/keys.js';
import { SERVER_VERSION } from './lib/version.js';
import { getProvider, providerApiKey, providerStatus } from './providers/index.js';

// 网页保存的 Key：本地→文件；Netlify→Blobs（跨实例持久）/tmp 兜底
initKeys(process.env.KEYS_FILE || (process.env.NETLIFY ? '/tmp/wf-keys-fallback.json' : new URL('./config.local.json', import.meta.url).pathname));

// 规范化：容忍常见的配置格式错误（尾斜杠、误带路径），仍按 origin 精确匹配，不放宽安全
function normalizeOrigin(v) {
  try {
    const u = new URL(String(v).trim());
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(v || '').trim().replace(/\/+$/, '');
  }
}
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map((s) => normalizeOrigin(s))
  .filter(Boolean);

// ---------- 工具 ----------
function corsHeaders(request) {
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Token, Authorization',
    'Access-Control-Max-Age': '86400',
  };
  const origin = request.headers.get('origin') || '';
  if (ALLOWED_ORIGINS.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && ALLOWED_ORIGINS.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h.Vary = 'Origin';
  }
  return h;
}

function jsonResponse(request, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request),
      ...extra,
    },
  });
}

// 提取 /api/ 之后的子路径（兼容 /api/x 与 /.netlify/functions/api/x 两种挂载）
function apiSubPath(pathname) {
  const i = pathname.indexOf('/api/');
  if (i !== -1) return pathname.slice(i + 5);
  if (pathname.endsWith('/api')) return '';
  return null;
}

function clamp(n, lo, hi, dflt) {
  const v = Number(n);
  if (!Number.isFinite(v)) return dflt;
  return Math.max(lo, Math.min(hi, v));
}

// ---------- 限流（实例内固定窗口；serverless 多实例下是尽力而为，外层可叠 Netlify 侧限制）----------
const buckets = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.resetAt) {
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
    if (buckets.size > 5000) { // 防内存膨胀
      for (const [k, v] of buckets) if (now > v.resetAt) buckets.delete(k);
    }
  }
  b.count += 1;
  return { ok: b.count <= limit, resetAt: b.resetAt };
}

// ---------- SSE 聊天（与本地版行为完全一致：meta/delta/usage/retry/done/error）----------
async function* withTimeout(gen, idleMs, totalMs) {
  const start = Date.now();
  const it = gen[Symbol.asyncIterator]();
  for (;;) {
    const remain = totalMs - (Date.now() - start);
    if (remain <= 0) throw new ChatError('请求总时长超时', { code: 'timeout', retryable: true });
    const wait = Math.max(500, Math.min(idleMs, remain));
    let timer;
    const timeoutP = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ChatError(`等待响应超时（${Math.round(wait / 1000)}s 无数据）`, { code: 'timeout', retryable: true })), wait);
    });
    let step;
    try {
      step = await Promise.race([it.next(), timeoutP]);
    } finally {
      clearTimeout(timer);
    }
    if (step.done) return;
    yield step.value;
  }
}

function chatStreamResponse(request, body) {
  const p = getProvider(body?.provider);
  if (!p) return jsonResponse(request, { error: `未知的服务商：${body?.provider}（可选 zhipu / deepseek / openai / anthropic / gemini）` }, 400);
  const key = providerApiKey(p);
  if (!key) {
    return jsonResponse(request, {
      error: `${p.label} 的 API Key 未配置：在网页「设置 → AI 服务商」粘贴保存，或在部署环境配置环境变量 ${p.envKey}。`,
      code: 'no_api_key',
    }, 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return jsonResponse(request, { error: 'messages 不能为空' }, 400);
  }
  const system = String(body.system ?? '');
  if (system.length > 200_000) return jsonResponse(request, { error: 'system 提示词过长' }, 400);

  const messages = body.messages.slice(-200).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    speaker: typeof m.speaker === 'string' ? m.speaker.slice(0, 32) : undefined,
    content: String(m.content ?? '').slice(0, 60_000),
  }));
  const model = String(body.model || p.defaultModel).slice(0, 120);
  const baseUrl = String(body.baseUrl || p.defaultBaseUrl || '').slice(0, 500) || undefined;
  const maxTokens = clamp(body.maxTokens, 64, 16000, 800);
  const temperature = clamp(body.temperature, 0, 2, 0.8);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event, data) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch { closed = true; }
      };
      const onAbort = () => { closed = true; };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      send('meta', { provider: p.id, model });
      const idleMs = Number(process.env.IDLE_TIMEOUT_MS || 90_000);
      const totalMs = Number(process.env.TOTAL_TIMEOUT_MS || 300_000);
      const state = { emitted: false };
      const maxAttempts = 2;
      let lastErr = null;

      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            const gen = p.stream({ apiKey: key, baseUrl, model, system, messages, maxTokens, temperature, signal: request.signal, jsonMode: body.jsonMode === true });
            let refused = '';
            let truncated = false;
            for await (const ev of withTimeout(gen, idleMs, totalMs)) {
              if (closed) break;
              if (ev.type === 'delta' && ev.text) { state.emitted = true; send('delta', { text: ev.text }); }
              else if (ev.type === 'usage') send('usage', { input: ev.input, output: ev.output });
              else if (ev.type === 'refusal') refused = refused || ev.text || 'refusal';
              else if (ev.type === 'truncated') truncated = true;
            }
            if (closed) { controller.close(); return; }
            // 模型明确拒绝（安全审核等）：不重试、不当作格式错误
            if (refused && !state.emitted) {
              send('error', { message: `模型拒绝了这次请求（${refused}）`, code: 'refused', status: 200, partial: false });
              controller.close();
              return;
            }
            // 截断且一个字都没吐出来：提示加长生成长度
            if (truncated && !state.emitted) {
              send('error', { message: '输出被截断（达到生成长度上限且没有内容）——可在设置中调大生成长度', code: 'truncated', status: 200, partial: false });
              controller.close();
              return;
            }
            if (truncated) send('notice', { type: 'truncated' }); // 有部分内容：交给客户端解析（会自动修复截断的 JSON）
            send('done', { attempts: attempt, model, provider: p.id, truncated });
            controller.close();
            return;
          } catch (e) {
            lastErr = e;
            const aborted = request.signal?.aborted;
            // 重试策略：仅网络/超时/限流可重试一次；鉴权、额度、拒绝、格式类错误绝不重试
            const canRetry = !state.emitted && !closed && !aborted
              && (e.retryable === true || e.code === 'timeout' || e.code === 'network')
              && attempt < maxAttempts;
            if (canRetry) {
              send('retry', { attempt, message: `第 ${attempt} 次请求失败（${e.message}），正在重试…` });
              await sleep(700);
              continue;
            }
            break;
          }
        }
        if (closed) { try { controller.close(); } catch { /* noop */ } return; }
        const err = lastErr instanceof ChatError ? lastErr : new ChatError(lastErr?.message || '未知错误');
        send('error', { message: err.message, code: err.code || 'error', status: err.status || 500, partial: state.emitted });
        controller.close();
      } catch (e) {
        try { controller.close(); } catch { /* noop */ }
      } finally {
        request.signal?.removeEventListener('abort', onAbort);
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      ...corsHeaders(request),
    },
  });
}

// ---------- 连接测试 ----------
async function configTestResponse(request, body) {
  const p = getProvider(body?.provider);
  if (!p) return jsonResponse(request, { ok: false, message: `未知服务商：${body?.provider}` }, 400);
  const key = providerApiKey(p);
  if (!key) {
    return jsonResponse(request, { ok: false, code: 'no_api_key', message: `${p.label} 的 API Key 未配置（${p.envKey} 或网页保存）` }, 400);
  }
  const model = String(body.model || p.defaultModel).slice(0, 120);
  const baseUrl = String(body.baseUrl || p.defaultBaseUrl || '').slice(0, 500) || undefined;
  const start = Date.now();
  try {
    let got = '';
    for await (const ev of p.stream({
      apiKey: key, baseUrl, model,
      system: 'You are a connectivity test. Reply with the single word: pong',
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 16, temperature: 0,
      signal: AbortSignal.timeout(30_000),
    })) {
      if (ev.type === 'delta' && ev.text) got += ev.text;
      if (got.length > 40) break;
    }
    return jsonResponse(request, {
      ok: true, provider: p.id, model, latencyMs: Date.now() - start,
      sample: got.trim().slice(0, 40) || '（模型返回了空内容，但连接成功）',
      message: `连接成功（${Date.now() - start}ms）`,
    });
  } catch (e) {
    return jsonResponse(request, {
      ok: false, provider: p.id, model, latencyMs: Date.now() - start,
      message: e.message || '连接失败', code: e.code || 'error',
    });
  }
}

// ---------- 主入口 ----------
export async function handleApiRequest(request) {
  await ensureKeysReady(); // Blobs 异步加载（幂等；本地文件已在 init 同步读取）
  const url = new URL(request.url);
  const sub = apiSubPath(url.pathname);
  if (sub === null) {
    return jsonResponse(request, { error: `路径不是 /api/*：${url.pathname}` }, 404);
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  // 访问令牌认证：环境变量 ACCESS_TOKEN 设置后，所有 /api/* 都需要携带
  const required = (process.env.ACCESS_TOKEN || '').trim();
  if (required) {
    const got = request.headers.get('x-access-token')
      || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (got !== required) {
      // 附带安全诊断布尔（仅存在性/匹配，无令牌内容），便于前端定位问题
      const diag = {
        envTokenPresent: required.length > 0,
        headerPresent: Boolean(request.headers.get('x-access-token') || request.headers.get('authorization')),
        headerNonEmpty: got.length > 0,
        match: false,
      };
      return jsonResponse(request, { error: '访问令牌缺失或不正确：在应用「设置 → AI 服务商 → 访问令牌」填写', code: 'unauthorized', diag }, 401);
    }
  }

  // 限流（按 IP + 类别；serverless 实例内尽力而为）
  const ip = request.headers.get('x-nf-client-connection-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'local';
  const isChat = sub === 'chat';
  const chatLimit = Number(process.env.RATE_LIMIT_CHAT_PER_MIN || 30);
  const miscLimit = Number(process.env.RATE_LIMIT_MISC_PER_MIN || 120);
  const rl = rateLimit(`${ip}:${isChat ? 'chat' : 'misc'}`, isChat ? chatLimit : miscLimit, 60_000);
  if (!rl.ok) {
    const wait = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
    return jsonResponse(request, { error: `请求太频繁，请 ${wait} 秒后再试`, code: 'rate_limited' }, 429, { 'Retry-After': String(wait) });
  }

  const route = `${request.method} ${sub}`;
  try {
    if (route === 'GET health') {
      const base = { ok: true, ts: Date.now(), version: SERVER_VERSION };
      if (url.searchParams.get('diag') === '1') {
        const envTok = (process.env.ACCESS_TOKEN || '').trim();
        const reqTok = request.headers.get('x-access-token')
          || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
        // 只输出存在性/长度布尔与匹配结果，不输出任何可还原令牌的信息
        base.diag = {
          envTokenPresent: envTok.length > 0,
          envTokenNonEmpty: envTok.length > 0,
          headerPresent: Boolean(request.headers.get('x-access-token') || request.headers.get('authorization')),
          headerNonEmpty: reqTok.length > 0,
          match: envTok.length > 0 && reqTok.length > 0 && envTok === reqTok,
          corsAllowAll: ALLOWED_ORIGINS.includes('*'),
          corsEntries: ALLOWED_ORIGINS.length, // 白名单条目数（不含值本身）
        };
      }
      return jsonResponse(request, base);
    }
    if (route === 'GET config') {
      return jsonResponse(request, { ok: true, providers: providerStatus() });
    }
    if (route === 'POST chat') {
      const body = await request.json().catch(() => ({}));
      return chatStreamResponse(request, body);
    }
    if (route === 'POST config/test') {
      const body = await request.json().catch(() => ({}));
      return await configTestResponse(request, body);
    }
    if (route === 'POST config/key') {
      const body = await request.json().catch(() => ({}));
      const p = getProvider(body?.provider);
      if (!p) return jsonResponse(request, { ok: false, message: `未知服务商：${body?.provider}` }, 400);
      const key = String(body.key || '').trim();
      if (key && key.length < 8) {
        return jsonResponse(request, { ok: false, message: '这个 Key 太短了，请检查是否复制完整' }, 400);
      }
      const { persistStatus } = await setStoredKey(p.id, key);
      const msgBase = key ? 'Key 已保存，立即生效（无需重启）' : 'Key 已清除';
      let extra = '';
      if (persistStatus === 'blobs') extra = '（已长期保存，跨实例有效）';
      else if (persistStatus === 'file') extra = '（保存在本机后端文件）';
      else extra = `——注意：当前环境无法持久保存网页填写的 Key，实例回收后会失效，建议配置到环境变量 ${p.envKey}`;
      return jsonResponse(request, {
        ok: true, provider: p.id, configured: Boolean(providerApiKey(p)),
        persisted: persistStatus !== 'memory',
        ephemeral: persistStatus === 'memory',
        message: msgBase + extra,
      });
    }
    return jsonResponse(request, { error: `未定义的接口：${route}` }, 404);
  } catch (e) {
    return jsonResponse(request, { error: e.message || '服务器内部错误', status: e.status || 500 }, e.status || 500);
  }
}
