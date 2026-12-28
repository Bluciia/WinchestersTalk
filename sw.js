// Winchester Family Service Worker
// 策略：
//   - /api/* 一律走网络、绝不缓存、离线绝不伪造响应（聊天失败由应用层明确报错）
//   - 页面导航：网络优先，离线回退缓存的 index.html
//   - 静态资源（src/、样式、人物数据、图标）：网络优先 + 缓存回退（在线永远拿最新）
//   - 缓存版本随部署更新，activate 时清理旧缓存
const CACHE_PREFIX = 'wf-static-';
const CACHE_VERSION = 'v2026-12-28.5-pages';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
const CORE_ASSETS = ['./', './index.html', './manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // POST（聊天/API）永远直连网络
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // 跨源（如分离部署的 API）不归 SW 管
  if (url.pathname.startsWith('/api/')) return; // API 永不缓存、永不兜底

  // 页面导航：网络优先，离线回退 index.html
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE_NAME);
        cache.put('./index.html', fresh.clone()).catch(() => {});
        return fresh;
      } catch {
        const cache = await caches.open(CACHE_NAME);
        const cached = (await cache.match('./index.html')) || (await cache.match('./'));
        if (cached) return cached;
        return new Response('<!DOCTYPE html><meta charset="utf-8"><body style="font-family:sans-serif;padding:40px;text-align:center">离线中，且尚未缓存过本应用。<br>联网打开一次后再试。</body>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  // 静态资源：网络优先 + 缓存回退（在线时始终最新，离线时用缓存）
  event.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh.ok) {
        const cache = await caches.open(CACHE_NAME);
        cache.put(req, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      throw new Error('offline and not cached');
    }
  })());
});
