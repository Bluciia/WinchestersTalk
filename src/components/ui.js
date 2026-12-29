// DOM 构建与通用 UI 组件：h() / toast / modal / confirm / 图标 / 头像 / 时间格式化

// ---------- 底部操作面板（移动端友好：消息点击菜单） ----------
export function actionSheet({ title, items, onCancel }) {
  const mask = h('div', { class: 'sheet-mask' });
  const sheet = h('div', { class: 'action-sheet' }, [
    title ? h('div', { class: 'sheet-title' }, [title]) : null,
    ...items.map((it) => h('button', {
      class: `sheet-item ${it.danger ? 'danger' : ''}`,
      disabled: it.disabled ? true : false,
      onclick: () => {
        mask.remove();
        if (it.onClick) it.onClick();
      },
    }, [it.label])),
    h('button', { class: 'sheet-item sheet-cancel', onclick: () => { mask.remove(); if (onCancel) onCancel(); } }, ['取消']),
  ]);
  mask.append(sheet);
  mask.addEventListener('click', (e) => { if (e.target === mask) { mask.remove(); if (onCancel) onCancel(); } });
  document.body.append(mask);
  return mask;
}

export function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v; // 仅限内部静态内容
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children).flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

// ---------- toast ----------
let toastWrap = null;
export function toast(message, type = 'info', ms = 2600) {
  if (!toastWrap) {
    toastWrap = h('div', { class: 'toast-wrap' });
    document.body.append(toastWrap);
  }
  const t = h('div', { class: `toast toast-${type}` }, [message]);
  toastWrap.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 350); }, ms);
}

// ---------- modal ----------
export function modal({ title, body, actions = [], onClose }) {
  const mask = h('div', { class: 'modal-mask' });
  const box = h('div', { class: 'modal-box' }, [
    title ? h('div', { class: 'modal-title' }, [title]) : null,
    h('div', { class: 'modal-body' }, [body]),
    actions.length ? h('div', { class: 'modal-actions' },
      actions.map((a) => h('button', {
        class: `btn ${a.class || ''}`,
        onclick: async () => {
          if (a.onClick) {
            const keep = await a.onClick();
            if (keep === true) return;
          }
          mask.remove();
          if (onClose) onClose();
        },
      }, [a.label]))) : null,
  ]);
  mask.append(box);
  mask.addEventListener('click', (e) => { if (e.target === mask) { mask.remove(); if (onClose) onClose(); } });
  document.body.append(mask);
  return mask;
}

export function confirmDialog(message, { danger = false, okLabel = '确定' } = {}) {
  return new Promise((resolve) => {
    modal({
      title: message,
      body: '',
      actions: [
        { label: '取消', onClick: () => resolve(false) },
        { label: okLabel, class: danger ? 'btn-danger' : 'btn-primary', onClick: () => resolve(true) },
      ],
      onClose: () => resolve(false),
    });
  });
}

export function promptDialog(message, { initial = '', placeholder = '', multiline = false } = {}) {
  return new Promise((resolve) => {
    const input = multiline
      ? h('textarea', { class: 'input', rows: 4, placeholder }, [initial])
      : h('input', { class: 'input', type: 'text', value: initial, placeholder });
    modal({
      title: message,
      body: h('div', {}, [input]),
      actions: [
        { label: '取消', onClick: () => resolve(null) },
        { label: '确定', class: 'btn-primary', onClick: () => resolve(input.value) },
      ],
      onClose: () => resolve(null),
    });
    setTimeout(() => input.focus(), 50);
  });
}

// ---------- 头像 ----------
const AVATAR_DEFAULTS = {
  sam: { letter: 'S', c1: '#5b7fa6', c2: '#2f4a63' },
  dean: { letter: 'D', c1: '#7ba05b', c2: '#3f5a2a' },
  user: { letter: '你', c1: '#a08a6b', c2: '#5f4f38' },
  group: { letter: 'W', c1: '#6d6a8f', c2: '#3b3950' },
};

export function defaultAvatarDataURI(kind) {
  const d = AVATAR_DEFAULTS[kind] || AVATAR_DEFAULTS.user;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${d.c1}"/><stop offset="1" stop-color="${d.c2}"/></linearGradient></defs><rect width="96" height="96" rx="14" fill="url(#g)"/><text x="48" y="61" font-family="-apple-system,'PingFang SC','Microsoft YaHei',sans-serif" font-size="38" font-weight="600" fill="#ffffff" text-anchor="middle">${d.letter}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function avatarEl(kind, size = 40) {
  const src = avatarSrc(kind);
  return h('img', { class: 'avatar', src, alt: '', style: { width: `${size}px`, height: `${size}px` } });
}

export function avatarSrc(kind) {
  // 由 settings-bridge 注入（避免循环依赖）
  return avatarOverride(kind) || defaultAvatarDataURI(kind);
}

let avatarOverride = (kind) => null;
export function setAvatarResolver(fn) { avatarOverride = fn; }

// 把上传的图片压缩成 dataURL
export function fileToAvatarDataURI(file, max = 192) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('不是有效的图片文件'));
      img.onload = () => {
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const hh = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = hh;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, hh);
        ctx.drawImage(img, 0, 0, w, hh);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---------- 时间 ----------
export function fmtTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtDayTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return `今天 ${fmtTime(ts)}`;
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  if (sameDay(d, yest)) return `昨天 ${fmtTime(ts)}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${fmtTime(ts)}`;
}

export function fmtListTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function fmtFull(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${fmtTime(ts)}`;
}

// ---------- 简单图标（inline SVG，返回 DOM 元素） ----------
export function icon(name, size = 22) {
  const paths = {
    back: '<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    settings: '<circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.8v3M12 18.2v3M21.2 12h-3M5.8 12h-3M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1M18.5 18.5l-2.1-2.1M7.6 7.6L5.5 5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    brain: '<path d="M9 4.5a3 3 0 0 0-3 3c-1.4.4-2.3 1.6-2.3 3 0 1 .5 2 1.3 2.5-.2.4-.3.9-.3 1.4a3 3 0 0 0 3 3c.4 1.2 1.5 2 2.8 2V4.5zM15 4.5a3 3 0 0 1 3 3c1.4.4 2.3 1.6 2.3 3 0 1-.5 2-1.3 2.5.2.4.3.9.3 1.4a3 3 0 0 1-3 3c-.4 1.2-1.5 2-2.8 2V4.5z" fill="none" stroke="currentColor" stroke-width="1.7"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="3.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="9" r="1.3" fill="currentColor"/><circle cx="15" cy="15" r="1.3" fill="currentColor"/><circle cx="15" cy="9" r="1.3" fill="currentColor"/><circle cx="9" cy="15" r="1.3" fill="currentColor"/>',
    send: '<path d="M4 12l16-7-5.5 16-3-6.5L4 12z" fill="currentColor"/>',
    emoji: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="9.2" cy="10" r="1.2" fill="currentColor"/><circle cx="14.8" cy="10" r="1.2" fill="currentColor"/><path d="M8.5 14.2c.9 1.2 2.1 1.8 3.5 1.8s2.6-.6 3.5-1.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    close: '<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
    plus: '<path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    edit: '<path d="M4 20l4.5-1L20 7.5 16.5 4 5 15.5 4 20z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    trash: '<path d="M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    pin: '<path d="M12 3l2.5 5.5L20 10l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-1.5L12 3z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
    retry: '<path d="M4 12a8 8 0 1 1 2.3 5.7M4 12V6m0 6h6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    export: '<path d="M12 15V4m0 0l-4 4m4-4l4 4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    import: '<path d="M12 4v11m0 0l-4-4m4 4l4-4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    eye: '<path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="1.8"/>',
    chat: '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-4 3.5V16H6a2 2 0 0 1-2-2V6z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    chevronDown: '<path d="M6 9.5l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  };
  const el = document.createElement('span');
  el.className = 'ic';
  el.style.display = 'inline-flex';
  el.style.lineHeight = '1';
  el.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || ''}</svg>`;
  return el;
}
