// 生成 PWA PNG 图标（用 headless 浏览器截图，零依赖）
// 用法：node tools/make-icons.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const SIZES = [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-maskable-512.png', 512, true], // 满版出血，maskable 安全区
  ['apple-touch-icon.png', 180, true],
];

const page = (size, fullBleed) => `<!DOCTYPE html><html><head><style>
  * { margin: 0; padding: 0; }
  html, body { width: ${size}px; height: ${size}px; overflow: hidden; }
  .bg {
    width: ${size}px; height: ${size}px;
    background: linear-gradient(180deg, #6b85a8 0%, #3a5a86 55%, #2f4a68 100%);
    display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, 'PingFang SC', sans-serif;
    font-weight: 700; color: #fff;
    font-size: ${Math.round(size * 0.52)}px;
    text-shadow: 0 ${Math.round(size * 0.01)}px ${Math.round(size * 0.02)}px rgba(0,0,0,.25);
  }
</style></head><body><div class="bg">W</div></body></html>`;

const tmp = `/tmp/wf-icons-${Date.now()}`;
fs.mkdirSync(tmp, { recursive: true });
for (const [name, size, fullBleed] of SIZES) {
  const html = `${tmp}/${name}.html`;
  fs.writeFileSync(html, page(size, fullBleed));
  const out = `${process.cwd()}/${name}`;
  const browser = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    `--window-size=${size},${size}`, `--screenshot=${out}`, `file://${html}`,
  ], { stdio: 'ignore' });
  await new Promise((r) => browser.on('exit', r));
  await sleep(200);
  console.log(`${name}: ${fs.existsSync(out) ? `${(fs.statSync(out).size / 1024).toFixed(1)}KB` : 'FAILED'}`);
}
