// API 地址配置（本地/线上、单文件部署共用）。
// 业务代码禁止硬编码 localhost 或任何域名，一律通过 apiUrl() 拼接。
// 优先级：构建时注入（window.__WF_API_BASE__）> 用户在设置中填写（localStorage）> 同源相对路径。

const LS_KEY = 'wf_api_base';

// 前端期望的后端版本（与 server/lib/version.js 保持一致，有集成测试校验）。
// 不一致 = 后端是旧进程，提示重启。
export const EXPECTED_SERVER_VERSION = '2026-12-29.4';

// 前端构建版本（与 sw.js 的 CACHE_VERSION 编号同步 bump；启动日志与设置页可见，
// 用于确认线上浏览器实际运行的代码版本——排查「改了但没生效」类缓存问题）。
export const APP_VERSION = '2026-12-29.7';

function normalize(v) {
  return String(v || '').trim().replace(/\/+$/, '');
}

export function getApiBase() {
  if (typeof window === 'undefined') return '';
  const injected = window.__WF_API_BASE__ || '';
  if (injected) return normalize(injected);
  try {
    return normalize(localStorage.getItem(LS_KEY) || '');
  } catch {
    return ''; // 隐私模式等 localStorage 不可用
  }
}

export function setApiBase(value) {
  const v = normalize(value);
  try {
    if (v) localStorage.setItem(LS_KEY, v);
    else localStorage.removeItem(LS_KEY);
  } catch { /* 忽略 */ }
  return v;
}

export function apiUrl(path) {
  const base = getApiBase();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

// ---------- 访问令牌（部署在公网时防止接口被滥用；与后端 ACCESS_TOKEN 环境变量一致）----------
const TOKEN_KEY = 'wf_access_token';

export function getAccessToken() {
  try {
    return (localStorage.getItem(TOKEN_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function setAccessToken(value) {
  const v = String(value || '').trim();
  try {
    if (v) localStorage.setItem(TOKEN_KEY, v);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* 忽略 */ }
  return v;
}

// 所有 API 请求统一携带的头
export function apiHeaders(extra = {}) {
  const token = getAccessToken();
  return {
    ...(token ? { 'X-Access-Token': token } : {}),
    ...extra,
  };
}
