// IndexedDB 封装：三个对象仓库 kv / messages / memories
// 打开失败时降级为内存模式（页面刷新丢数据，但不崩溃），并通过 db.available 暴露状态。
const DB_NAME = 'winchester-family';
const DB_VERSION = 2;

const STORES = ['kv', 'messages', 'memories', 'blacklist'];

let db = null;
let degraded = false;
const memory = new Map(); // 降级用: store -> Map(key -> value)
let seq = 0;

function memStore(name) {
  if (!memory.has(name)) memory.set(name, new Map());
  return memory.get(name);
}

export function dbStatus() {
  return { available: !degraded, degraded };
}

export async function initDB() {
  if (db || degraded) return db;
  if (typeof indexedDB === 'undefined') {
    degraded = true;
    return null;
  }
  return new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      degraded = true;
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains('kv')) {
        database.createObjectStore('kv');
      }
      if (!database.objectStoreNames.contains('messages')) {
        const s = database.createObjectStore('messages', { keyPath: 'id' });
        s.createIndex('byChat', 'chatId');
      }
      if (!database.objectStoreNames.contains('memories')) {
        const s = database.createObjectStore('memories', { keyPath: 'id' });
        s.createIndex('byCreated', 'createdAt');
      }
      if (!database.objectStoreNames.contains('blacklist')) {
        // 表达黑名单（第二阶段）：独立于消息/记忆的规则仓库
        database.createObjectStore('blacklist', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      db = req.result;
      db.onversionchange = () => { try { db.close(); } catch { /* noop */ } db = null; };
      resolve(db);
    };
    req.onerror = () => { degraded = true; resolve(null); };
    req.onblocked = () => { degraded = true; resolve(null); };
  });
}

function tx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('IndexedDB 不可用'));
    let t;
    try {
      t = db.transaction(store, mode);
    } catch (e) {
      return reject(e);
    }
    const os = t.objectStore(store);
    let result;
    try {
      result = fn(os);
    } catch (e) {
      return reject(e);
    }
    t.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
    t.onerror = () => reject(t.error || new Error('IndexedDB 事务失败'));
    t.onabort = () => reject(t.error || new Error('IndexedDB 事务中止'));
  });
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------- 通用 CRUD（自动路由到内存降级） ----------
export async function put(store, value, key) {
  if (!STORES.includes(store)) throw new Error(`未知仓库：${store}`);
  if (degraded || !db) {
    const k = key ?? value?.id;
    memStore(store).set(k, value);
    return value;
  }
  await tx(store, 'readwrite', (os) => os.put(value, key));
  return value;
}

export async function get(store, key) {
  if (degraded || !db) return memStore(store).get(key);
  const os = db.transaction(store).objectStore(store);
  return reqToPromise(os.get(key));
}

export async function del(store, key) {
  if (degraded || !db) { memStore(store).delete(key); return; }
  await tx(store, 'readwrite', (os) => os.delete(key));
}

export async function clearStore(store) {
  if (degraded || !db) { memStore(store).clear(); return; }
  await tx(store, 'readwrite', (os) => os.clear());
}

export async function getAll(store) {
  if (degraded || !db) return [...memStore(store).values()];
  const os = db.transaction(store).objectStore(store);
  return reqToPromise(os.getAll());
}

// ---------- 消息 ----------
export function newId(prefix = 'm') {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export async function addMessage(msg) {
  const full = {
    ...msg,
    id: msg.id || newId('m'),
    // 第二阶段专项：会话与顺序字段（旧消息无这些字段，读取时兜底）
    conversationId: msg.conversationId || msg.chatId,
    seqNum: await nextSeq(msg.chatId),
  };
  await put('messages', full);
  return full;
}

export async function updateMessage(msg) {
  await put('messages', msg);
  return msg;
}

// 每个聊天的单调递增序号（内存缓存，首次从现有数据初始化）
const seqCounters = new Map();
async function nextSeq(chatId) {
  if (!seqCounters.has(chatId)) {
    const all = await getAll('messages');
    const max = all
      .filter((m) => m.chatId === chatId)
      .reduce((a, m) => Math.max(a, Number(m.seqNum) || 0), 0);
    seqCounters.set(chatId, max);
  }
  const n = (seqCounters.get(chatId) || 0) + 1;
  seqCounters.set(chatId, n);
  return n;
}

export async function getMessages(chatId) {
  const all = await getAll('messages');
  const rows = all.filter((m) => m.chatId === chatId);
  // 排序：双方都有 seqNum 用 seqNum（真实写入顺序）；旧数据回退 ts+id。
  // 读取时给旧消息补 seqNum（基于排序位置，不回写，保持兼容）。
  const sorted = rows.sort((a, b) => {
    const as = Number(a.seqNum) || 0;
    const bs = Number(b.seqNum) || 0;
    if (as && bs) return as - bs;
    return (a.ts - b.ts) || String(a.id).localeCompare(String(b.id));
  });
  let max = sorted.reduce((a, m) => Math.max(a, Number(m.seqNum) || 0), 0);
  for (const m of sorted) {
    if (!m.seqNum) { max += 1; m.seqNum = max; }
  }
  return sorted;
}

export async function deleteMessagesOfChat(chatId) {
  const msgs = await getMessages(chatId);
  for (const m of msgs) await del('messages', m.id);
  seqCounters.delete(chatId);
  return msgs.length;
}

// ---------- 导入 / 导出 / 清空 ----------
// kv 仓库使用 out-of-line key，需要用游标把 key 一起取出来
export async function exportKvPairs() {
  if (degraded || !db) {
    return [...memStore('kv').entries()];
  }
  return new Promise((resolve, reject) => {
    const out = [];
    const t = db.transaction('kv');
    const req = t.objectStore('kv').openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        out.push([cursor.key, cursor.value]);
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

export async function exportAll() {
  return {
    app: 'winchester-family',
    version: DB_VERSION,
    exportedAt: new Date().toISOString(),
    kv: Object.fromEntries(await exportKvPairs()),
    messages: await getAll('messages'),
    memories: await getAll('memories'),
    blacklist: await getAll('blacklist'),
  };
}

export async function importAll(data) {
  if (!data || data.app !== 'winchester-family') throw new Error('不是本应用的备份文件');
  if (!Array.isArray(data.messages) || !Array.isArray(data.memories)) throw new Error('备份文件结构不完整');
  await clearStore('kv');
  await clearStore('messages');
  await clearStore('memories');
  await clearStore('blacklist');
  const kv = data.kv || {};
  for (const [k, v] of Object.entries(kv)) await put('kv', v, k);
  for (const m of data.messages) {
    if (m && m.id && m.chatId) await put('messages', { ...m, id: String(m.id), ts: Number(m.ts) || Date.now() });
  }
  for (const m of data.memories) {
    if (m && m.id) await put('memories', m);
  }
  for (const b of data.blacklist || []) {
    if (b && b.id) await put('blacklist', b);
  }
}

export async function wipeAll() {
  for (const s of STORES) await clearStore(s);
}
