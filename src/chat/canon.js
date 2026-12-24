// 人物固定资料（data/*.json）加载与缓存
// 单文件版：构建时内嵌为 window.__WF_CANON__，不再发网络请求
let cache = null;

export async function loadCanon() {
  if (cache) return cache;
  if (typeof window !== 'undefined' && window.__WF_CANON__) {
    cache = window.__WF_CANON__;
    return cache;
  }
  const [sam, dean, relationship] = await Promise.all([
    fetch('./data/characters/sam.json').then((r) => r.json()),
    fetch('./data/characters/dean.json').then((r) => r.json()),
    fetch('./data/relationship.json').then((r) => r.json()),
  ]);
  cache = { sam, dean, relationship };
  return cache;
}

export function getCanon() {
  return cache;
}

export const CHATS = {
  group: { id: 'group', title: 'Winchester Family', kind: 'group' },
  sam: { id: 'sam', title: 'Sam Winchester', kind: 'private' },
  dean: { id: 'dean', title: 'Dean Winchester', kind: 'private' },
};

export function isChatId(id) {
  return id === 'group' || id === 'sam' || id === 'dean';
}

export function speakerName(speaker) {
  if (speaker === 'user') return '我';
  if (speaker === 'sam') return 'Sam';
  if (speaker === 'dean') return 'Dean';
  return '系统';
}
