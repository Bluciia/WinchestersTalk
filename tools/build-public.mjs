// 生成 Netlify 发布目录 public/（纯静态：前端 + PWA 资源；不含后端与测试）
// 可选环境变量：WF_API_BASE（前后端分离时预置 API 地址；同域 Functions 部署无需设置）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');

fs.rmSync(PUB, { recursive: true, force: true });
fs.mkdirSync(PUB, { recursive: true });

const COPY = [
  'index.html', 'manifest.webmanifest', 'sw.js', 'icon.svg',
  'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png',
];
const DIRS = ['src', 'data'];

for (const f of COPY) {
  fs.copyFileSync(path.join(ROOT, f), path.join(PUB, f));
}
for (const d of DIRS) {
  fs.cpSync(path.join(ROOT, d), path.join(PUB, d), { recursive: true });
}

// 可选：预置 API 地址（写入 index.html 的全局变量）
const apiBase = (process.env.WF_API_BASE || '').replace(/["'<>]/g, '');
if (apiBase) {
  const idx = path.join(PUB, 'index.html');
  let html = fs.readFileSync(idx, 'utf8');
  html = html.replace('<head>', `<head>\n<script>window.__WF_API_BASE__ = ${JSON.stringify(apiBase)};</script>`);
  fs.writeFileSync(idx, html);
  console.log(`已预置 API 地址：${apiBase}`);
}

const count = fs.readdirSync(PUB).length;
console.log(`✅ public/ 已生成（顶层 ${count} 项）。Functions 目录不在发布目录中。`);
