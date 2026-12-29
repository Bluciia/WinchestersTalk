// 开发者诊断面板（#/debug）：查看每次 API 请求实际读取的消息/记忆/调度状态
import { h, toast } from './ui.js';
import { getDiagnostics, clearDiagnostics, _debugInfo } from '../chat/controller.js';
import { navigate } from '../router.js';
import { APP_VERSION } from '../config.js';
import { get } from '../storage/repository.js';

function fmt(ts) {
  const d = new Date(ts || 0);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function renderDebugView(container) {
  const listWrap = h('div', { class: 'mem-list' });
  const render = () => {
    const diags = getDiagnostics();
    const info = _debugInfo();
    listWrap.innerHTML = '';
    listWrap.append(h('div', { class: 'mem-stats' }, [
      `前端版本：${APP_VERSION}｜调度状态：pending=${JSON.stringify(info.pending)}（含排队）｜诊断条目 ${diags.length} 条（不含 Key；刷新后从本地库回填最近 30 轮）`,
    ]));
    // 内存为空（刚刷新）→ 从 IndexedDB 回填持久化的诊断镜像，跨刷新可查
    if (!diags.length) {
      get('kv', 'diag:recent').then((saved) => {
        if (saved && Array.isArray(saved) && saved.length && !getDiagnostics().length) {
          listWrap.append(h('div', { class: 'settings-note' }, [`（下列 ${saved.length} 条是刷新前的历史轮次，回填自本地库）`]));
          for (const d of saved) {
            listWrap.append(h('details', { class: 'mem-card' }, [
              h('summary', { style: { cursor: 'pointer', fontWeight: '600' } }, [
                `${fmt(d.startedAt)} [${d.kind}] ${d.conversationId} → ${JSON.stringify(d.speakers)} · ${d.result} · ${d.durationMs}ms`,
              ]),
              h('pre', { style: { fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '8px 0 0' } }, [
                JSON.stringify(d, null, 2),
              ]),
            ]));
          }
        }
      }).catch(() => { /* noop */ });
    }
    if (!diags.length) {
      listWrap.append(h('div', { class: 'mem-empty' }, ['还没有请求记录。去聊几句再回来。']));
      return;
    }
    for (const d of diags) {
      listWrap.append(h('details', { class: 'mem-card' }, [
        h('summary', { style: { cursor: 'pointer', fontWeight: '600' } }, [
          `${fmt(d.startedAt)} [${d.kind}] ${d.conversationId} → ${JSON.stringify(d.speakers)} · ${d.result} · ${d.durationMs}ms`,
        ]),
        h('pre', { style: { fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '8px 0 0' } }, [
          JSON.stringify(d, null, 2),
        ]),
      ]));
    }
  };
  render();

  container.append(h('div', { class: 'screen memory-screen' }, [
    h('header', { class: 'chat-header' }, [
      h('button', { class: 'hdr-btn hdr-back', onclick: () => navigate('#/home') }, [
        h('span', { class: 'back-arrow' }, ['‹']),
        h('span', { class: 'back-label' }, ['返回']),
      ]),
      h('div', { class: 'hdr-center' }, [
        h('div', { class: 'hdr-texts' }, [h('div', { class: 'hdr-title' }, ['诊断日志'])]),
      ]),
      h('div', { class: 'hdr-right' }, [
        h('button', {
          class: 'hdr-btn',
          onclick: async () => {
            const text = JSON.stringify(getDiagnostics(), null, 2);
            try {
              await navigator.clipboard.writeText(text);
              toast('诊断 JSON 已复制', 'ok');
            } catch {
              const blob = new Blob([text], { type: 'application/json' });
              const a = h('a', { href: URL.createObjectURL(blob), download: 'wf-diagnostics.json' });
              a.click();
            }
          },
        }, ['导出']),
        h('button', {
          class: 'hdr-btn',
          onclick: () => { clearDiagnostics(); render(); toast('已清空', 'ok'); },
        }, ['清空']),
      ]),
    ]),
    h('main', { class: 'settings-body mem-body' }, [
      h('div', { class: 'settings-note' }, [
        '每轮 API 请求的完整轨迹：requestId / conversationId / turnId / 读取的历史消息数与最后一条 messageId / 使用的记忆 ID 及其可见范围 / 摘要长度 / 结果与耗时。可用于验证 Sam 和 Dean 是否读取了相同的群聊历史、是否有过期或重复请求。点条目展开原始 JSON。',
      ]),
      listWrap,
    ]),
  ]));
}
