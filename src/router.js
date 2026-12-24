// hash 路由（零依赖）。
// 独立成模块的原因：app.js 与各视图互相引用会造成循环依赖，
// 单文件打包与后续 PWA/懒加载都会受影响。
const listeners = new Set();

export function navigate(hash) {
  if (location.hash === hash) {
    route();
  } else {
    location.hash = hash;
  }
}

export function reload() {
  location.reload();
}

export function onRoute(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function route() {
  for (const fn of listeners) {
    try { fn(location.hash); } catch (e) { console.error(e); }
  }
}

export function startRouter() {
  window.addEventListener('hashchange', route);
}
