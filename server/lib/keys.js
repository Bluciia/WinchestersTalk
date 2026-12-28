// 运行时 Key 存储（第二阶段补充：修复 Netlify 上"过几分钟 Key 就丢"的问题）
//
// 根因：Netlify Functions 文件系统只读，此前网页保存的 Key 落在 /tmp——
// 函数实例几分钟无请求就被回收，/tmp 随之清空 → 用户被迫反复输入。
//
// 存储后端（自动选择，优先级从高到低）：
//   1. Netlify Blobs（函数运行时内置的 KV，跨实例持久）——部署在 Netlify 时启用
//   2. 本地文件（server/config.local.json，gitignore）
//   3. 内存（最后兜底，仅实例存活期内）
// 环境变量（.env / Netlify env）优先级始终高于任何网页保存值。
// 安全：前端只能写入；任何接口都不回显 Key；Blobs 属于站点私有空间。
import fs from 'node:fs';

let filePath = null;
let blobStore = null;
let backend = 'memory'; // 'file' | 'blobs' | 'memory'
const keys = new Map(); // providerId -> key
let readyPromise = null;

async function loadBlobs() {
  if (!process.env.NETLIFY) return null;
  try {
    const blobs = await import('@netlify/blobs');
    return await blobs.getStore('winchester_keys');
  } catch (e) {
    console.warn('[keys] Netlify Blobs 不可用（回退到临时存储）：', e.message);
    return null;
  }
}

export function initKeys(path) {
  filePath = path;
  readyPromise = (async () => {
    // 1) 本地文件（同步语义，兼容本地开发与测试）
    try {
      if (filePath && fs.existsSync(filePath)) {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        for (const [k, v] of Object.entries(data.keys || {})) {
          if (typeof v === 'string' && v) keys.set(k, v);
        }
        backend = 'file';
      } else if (filePath) {
        backend = 'file';
      }
    } catch (e) {
      console.warn(`[keys] 读取 ${filePath} 失败（忽略）：`, e.message);
    }
    // 2) Netlify Blobs（异步，部署环境优先采用）
    blobStore = await loadBlobs();
    if (blobStore) {
      backend = 'blobs';
      try {
        const list = await blobStore.list();
        for (const { key, value } of list) {
          if (value) keys.set(String(key).replace(/^key:/, ''), String(value));
        }
      } catch (e) {
        console.warn('[keys] Blobs 读取失败：', e.message);
      }
    }
  })();
  return readyPromise;
}

// 每个 API 请求前 await（幂等，只加载一次）
export function ensureKeysReady() {
  return readyPromise || Promise.resolve();
}

export async function setStoredKey(providerId, key) {
  if (key) keys.set(providerId, key);
  else keys.delete(providerId);
  let persistStatus = 'memory';
  if (blobStore) {
    try {
      if (key) await blobStore.set(`key:${providerId}`, key);
      else await blobStore.delete(`key:${providerId}`);
      persistStatus = 'blobs';
    } catch (e) {
      console.warn('[keys] Blobs 写入失败：', e.message);
    }
  }
  if (backend === 'file' && filePath) {
    try {
      fs.writeFileSync(filePath, JSON.stringify({ keys: Object.fromEntries(keys) }, null, 2), { mode: 0o600 });
      persistStatus = 'file';
    } catch (e) {
      console.warn('[keys] 写入失败：', e.message);
    }
  }
  return { persistStatus };
}

export function getStoredKey(providerId) {
  return keys.get(providerId) || '';
}
