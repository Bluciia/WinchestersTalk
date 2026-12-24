// 本地开发服务器：静态文件 + 把 /api/* 适配给平台无关核心 server/core.js
// （Netlify 部署不用本文件，见 netlify/functions/api.mjs）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './lib/env.js';
import { providers, providerApiKey } from './providers/index.js';
import { SERVER_VERSION } from './lib/version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

loadEnv(path.join(ROOT, '.env'));
const { handleApiRequest } = await import('./core.js');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
};

function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': stat.size,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

// Node req → Web Request（POST 先缓冲，2MB 上限）
// 注意：不能用 req 的 close 事件判断断开（请求体读完后它也会触发）；
// 用 res 的提前断开（正常结束时 writableEnded，不触发 abort）
async function toWebRequest(req, res) {
  const base = `http://${req.headers.host || 'localhost'}${req.url}`;
  const headers = { ...req.headers };
  delete headers.host;
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  let body;
  if (req.method === 'POST' || req.method === 'PUT') {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        req.destroy();
        const r = new Response(JSON.stringify({ error: '请求体过大' }), { status: 413, headers: { 'Content-Type': 'application/json' } });
        return { webReq: null, early: r };
      }
      chunks.push(c);
    }
    body = Buffer.concat(chunks);
  }
  return { webReq: new Request(base, { method: req.method, headers, body, signal: abort.signal }), early: null };
}

// Web Response → Node res（流式透传，SSE 逐块写出）
async function sendWebResponse(res, webRes) {
  const headers = {};
  webRes.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(webRes.status, headers);
  if (!webRes.body) return res.end();
  const reader = webRes.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } finally {
    res.end();
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  if (pathname.startsWith('/api/') || pathname.endsWith('/api')) {
    toWebRequest(req, res)
      .then(async ({ webReq, early }) => {
        if (early) return sendWebResponse(res, early);
        const webRes = await handleApiRequest(webReq);
        await sendWebResponse(res, webRes);
      })
      .catch((e) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ error: e.message || '服务器内部错误' }));
      });
    return;
  }
  serveStatic(pathname, res);
});

server.listen(PORT, HOST, () => {
  const keySummary = Object.values(providers)
    .map((p) => `${p.label}: ${providerApiKey(p) ? '已配置 ✓' : '未配置 ✗'}`)
    .join('  |  ');
  console.log('──────────────────────────────────────────────');
  console.log(`  Winchester Family 已启动（后端版本 ${SERVER_VERSION}）`);
  console.log(`  本机访问:   http://localhost:${PORT}`);
  if (HOST === '0.0.0.0') {
    try {
      const ifs = os.networkInterfaces();
      const addrs = [];
      for (const list of Object.values(ifs)) {
        for (const a of list || []) {
          if (a.family === 'IPv4' && !a.internal) addrs.push(a.address);
        }
      }
      for (const a of addrs) console.log(`  局域网访问: http://${a}:${PORT}  （手机用这个）`);
    } catch { /* noop */ }
  }
  console.log(`  API Key 状态: ${keySummary}`);
  if (!Object.values(providers).some((p) => providerApiKey(p))) {
    console.log('  ⚠ 尚未配置任何 API Key：打开网页 → 设置 → AI 服务商，直接粘贴 Key 即可（也可编辑 .env）。');
  }
  console.log('──────────────────────────────────────────────');
});
