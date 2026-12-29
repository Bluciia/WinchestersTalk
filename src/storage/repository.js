// ===== 数据访问层（Repository）=====
// 规则：聊天界面、角色系统、记忆系统、消息调度等业务代码只允许从这里访问持久化数据，
// 不允许直接 import ./db.js（test/run-tests.js 有架构测试强制检查）。
//
// 第一阶段实现：IndexedDB（./db.js，浏览器本地）。
//
// ── Supabase 云同步预留（本阶段不实现，只保证可插拔）──────────────────
// 后续接入 Supabase 时：实现下面契约的适配器（supabase.js），在启动时调用
// setRepository() 切换或组合本地实现。业务层（组件/控制器/记忆逻辑）零改动。
//
// 适配器契约（全部异步，除 newId/dbStatus）：
//   initDB()                  初始化/连接
//   dbStatus()                -> { available, degraded, backend }
//   newId(prefix)             生成唯一 id
//   getMessages(chatId)       -> Message[]（ts 升序）
//   addMessage(msg) / updateMessage(msg) / deleteMessagesOfChat(chatId)
//   get(store,key) / put(store,value,key) / getAll(store) / del(store,key) / clearStore(store)
//   exportAll() / importAll(data) / wipeAll()
//
// 同步与冲突预留：
//   - 用户数据隔离：适配器内部按登录用户分区（Supabase RLS），业务层无感
//   - 同步范围 = exportAll() 的三块：messages / memories / kv（设置、头像、chatMeta）
//   - 冲突处理：message 以 id 幂等 upsert；memory 已有 updatedAt 字段可做 last-write-wins；
//     settings 为单记录，saveSettings 的深合并结构天然支持字段级合并
//   - 离线合并：本地照常走本接口读写；适配器同步时拉取远端，按上述策略合并后回写两端
import * as idb from './db.js';

let impl = idb;

export function setRepository(adapter) {
  if (!adapter || typeof adapter.getMessages !== 'function') {
    throw new Error('repository 适配器不符合契约');
  }
  impl = adapter;
}

export function getRepository() {
  return impl;
}

export function initDB(...a) { return impl.initDB(...a); }
export function dbStatus() {
  const s = impl.dbStatus();
  return { ...s, backend: impl === idb ? 'indexeddb' : (s.backend || 'custom') };
}
export function newId(...a) { return impl.newId(...a); }
export function get(...a) { return impl.get(...a); }
export function put(...a) { return impl.put(...a); }
export function getAll(...a) { return impl.getAll(...a); }
export function del(...a) { return impl.del(...a); }
export function clearStore(...a) { return impl.clearStore(...a); }
export function getMessages(...a) { return impl.getMessages(...a); }
export function addMessage(...a) { return impl.addMessage(...a); }
export function updateMessage(...a) { return impl.updateMessage(...a); }
export function deleteMessagesOfChat(...a) { return impl.deleteMessagesOfChat(...a); }
export function exportAll(...a) { return impl.exportAll(...a); }
export function importAll(...a) { return impl.importAll(...a); }
export function wipeAll(...a) { return impl.wipeAll(...a); }
// blacklist 仓库的契约与 messages/memories 相同（getAll/put/del）
