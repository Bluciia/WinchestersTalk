// 运行时 Key 存储：网页端填写的 Key 持久化到本机文件。
// - 本地 Node：server/config.local.json（gitignore，不会被提交/导出）
// - Netlify Functions：文件系统只读，/tmp 仅实例存活期内有效（persistStatus='ephemeral'，
//   前端会提示改用环境变量）
// - 前端只能「写入」，任何接口都不会把 Key 返回给前端
// - 环境变量（.env / Netlify 环境变量）优先级高于本存储
import fs from 'node:fs';

let filePath = null;
let ephemeral = false;
const keys = new Map(); // providerId -> key

export function initKeys(path) {
  filePath = path;
  ephemeral = Boolean(process.env.NETLIFY);
  try {
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      for (const [k, v] of Object.entries(data.keys || {})) {
        if (typeof v === 'string' && v) keys.set(k, v);
      }
    }
  } catch (e) {
    console.warn(`[keys] 读取 ${filePath} 失败（忽略）：`, e.message);
  }
}

async function persist() {
  if (!filePath) return 'failed';
  try {
    fs.writeFileSync(filePath, JSON.stringify({ keys: Object.fromEntries(keys) }, null, 2), { mode: 0o600 });
    return ephemeral ? 'ephemeral' : 'file';
  } catch (e) {
    console.warn('[keys] 写入失败：', e.message);
    return 'failed';
  }
}

export async function setStoredKey(providerId, key) {
  if (key) keys.set(providerId, key);
  else keys.delete(providerId);
  const persistStatus = await persist();
  return { persistStatus };
}

export function getStoredKey(providerId) {
  return keys.get(providerId) || '';
}
