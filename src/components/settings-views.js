// 设置界面：总览 + 用户资料 / 关系与称呼 / 头像 / 外观皮肤 / API / 数据 / 高级
import { h, toast, avatarEl, avatarSrc, defaultAvatarDataURI, fileToAvatarDataURI, confirmDialog, icon } from './ui.js';
import { getSettings, saveSettings } from '../settings/state.js';
import { getCanon } from '../chat/canon.js';
import { navigate, reload } from '../router.js';
import { exportAll, importAll, wipeAll, deleteMessagesOfChat, getMessages } from '../storage/repository.js';
import { updateChatMeta } from '../settings/state.js';
import { getApiBase, setApiBase, apiUrl, EXPECTED_SERVER_VERSION, getAccessToken, setAccessToken, apiHeaders } from '../config.js';
import { autoChatStatus } from '../chat/autochat-meta.js';
import { maybeSummarize } from '../memory/summary.js';

const SUBTITLES = {
  profile: '用户资料',
  relationship: '关系与称呼',
  avatars: '头像',
  appearance: '外观与皮肤',
  api: 'AI 服务商',
  proactive: '主动聊天',
  blacklist: '表达黑名单',
  data: '数据管理',
  advanced: '高级设置',
};

function field(labelText, inputEl, hint) {
  return h('div', { class: 'field' }, [
    h('label', { class: 'field-label' }, [labelText]),
    inputEl,
    hint ? h('div', { class: 'field-hint' }, [hint]) : null,
  ]);
}

function textField(value, placeholder = '', multiline = false) {
  return multiline
    ? h('textarea', { class: 'input', rows: 3, placeholder }, [value || ''])
    : h('input', { class: 'input', type: 'text', value: value || '', placeholder });
}

function saveBar(onSave) {
  return h('div', { class: 'save-bar' }, [
    h('button', {
      class: 'btn btn-primary',
      onclick: async () => { await onSave(); toast('已保存', 'ok'); },
    }, ['保存']),
  ]);
}

function settingsShell(container, sub, bodyEl) {
  container.append(
    h('div', { class: 'screen settings-screen' }, [
      h('header', { class: 'chat-header' }, [
        h('button', { class: 'hdr-btn hdr-back', onclick: () => navigate(sub ? '#/settings' : '#/home') }, [
          h('span', { class: 'back-arrow' }, ['‹']),
          h('span', { class: 'back-label' }, ['返回']),
        ]),
        h('div', { class: 'hdr-center' }, [
          h('div', { class: 'hdr-texts' }, [
            h('div', { class: 'hdr-title' }, [sub ? SUBTITLES[sub] : '设置']),
          ]),
        ]),
        h('div', { class: 'hdr-right' }),
      ]),
      h('main', { class: 'settings-body' }, [bodyEl]),
    ]),
  );
}

// ---------- 总览 ----------
export function renderSettingsHub(container) {
  const s = getSettings();
  const items = [
    ...Object.entries(SUBTITLES).map(([id, label]) => ({
      label,
      onclick: () => navigate(`#/settings/${id}`),
      right: '',
    })),
  ];
  const skinNames = { 'classic-ios': 'Classic iOS', retro: 'Retro Messages', minimal: 'Minimal', wechat: '微信' };
  items[3].right = skinNames[s.appearance.skin] || s.appearance.skin;
  items[4].right = s.apiPrefs.provider;
  items[5].right = s.proactive?.enabled ? '已开启' : '已关闭';

  const list = h('div', { class: 'settings-list' }, items.map((it) => h('div', {
    class: 'settings-item',
    onclick: it.onclick,
  }, [
    h('span', {}, [it.label]),
    h('span', { class: 'si-right' }, [it.right, ' ›']),
  ])));

  settingsShell(container, null, list);
}

// ---------- 用户资料 ----------
export function renderProfileSettings(container) {
  const s = getSettings();
  const p = s.profile;
  const inputs = {
    name: textField(p.name, '例如：小温'),
    nickname: textField(p.nickname, '他们平时怎么叫你'),
    age: textField(p.age, '例如：16'),
    personality: textField(p.personality, '例如：外冷内热，嘴硬', true),
    appearance: textField(p.appearance, '可选', true),
    interests: textField(p.interests, '例如：吉他、恐怖片、烘焙', true),
    background: textField(p.background, '学校 / 工作 / 日常生活', true),
    extra: textField(p.extra, '任何想让他们知道的', true),
  };
  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['所有字段都可留空。留空 = 他们不知道，不会替你虚构。']),
    ...[
      ['姓名', 'name'], ['昵称', 'nickname'], ['年龄', 'age'], ['性格', 'personality'],
      ['外貌描述', 'appearance'], ['兴趣爱好', 'interests'], ['生活背景', 'background'], ['其他', 'extra'],
    ].map(([label, key]) => field(label, inputs[key])),
    saveBar(async () => {
      await saveSettings({ profile: Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value.trim()])) });
    }),
  ]);
  settingsShell(container, 'profile', body);
}

// ---------- 关系与称呼 ----------
export function renderRelationshipSettings(container) {
  const canon = getCanon();
  const s = getSettings();
  const rel = s.relationship;
  const defaults = canon?.relationship?.addressDefaults || {};
  const types = canon?.relationship?.types || {};

  const typeCards = h('div', { class: 'type-cards' });
  const customBox = h('textarea', { class: 'input', rows: 3, placeholder: '描述你和 Sam、Dean 的关系（用于替换默认设定）' }, [rel.customText || '']);
  const customField = h('div', { class: `field custom-rel ${rel.type === 'custom' ? '' : 'hidden'}` }, [
    h('label', { class: 'field-label' }, ['自定义关系描述']),
    customBox,
  ]);

  for (const [id, def] of Object.entries(types)) {
    const selected = rel.type === id;
    typeCards.append(h('div', {
      class: `type-card ${selected ? 'selected' : ''}`,
      onclick: () => {
        rel.type = id;
        typeCards.querySelectorAll('.type-card').forEach((c) => c.classList.remove('selected'));
        typeCards.querySelector(`[data-type="${id}"]`)?.classList.add('selected');
        customField.classList.toggle('hidden', id !== 'custom');
      },
      dataset: { type: id },
    }, [
      h('div', { class: 'type-name' }, [def.label]),
      h('div', { class: 'type-desc' }, [def.description || '']),
    ]));
  }

  const a = s.addresses;
  const inputs = {
    samToUser: textField(a.samToUser, defaults.samToUser || '小家伙'),
    deanToUser: textField(a.deanToUser, defaults.deanToUser || '小甜心'),
    userToSam: textField(a.userToSam, defaults.userToSam || 'Sam'),
    userToDean: textField(a.userToDean, defaults.userToDean || 'Dean'),
    samDeanEachOther: textField(a.samDeanEachOther, defaults.samDeanEachOther || ''),
  };

  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['默认关系：用户是 Sam 和 Dean 共同抚养的女儿。可以在这里修改，人物核心性格不受影响。']),
    field('家庭关系', typeCards),
    customField,
    h('div', { class: 'section-title' }, ['称呼']),
    field('Sam 对你的称呼', inputs.samToUser, '留空使用默认'),
    field('Dean 对你的称呼', inputs.deanToUser, '留空使用默认'),
    field('你对 Sam 的称呼', inputs.userToSam, '留空使用默认'),
    field('你对 Dean 的称呼', inputs.userToDean, '留空使用默认'),
    field('Sam 和 Dean 彼此的称呼', inputs.samDeanEachOther, '留空使用默认'),
    saveBar(async () => {
      await saveSettings({
        relationship: { type: rel.type, customText: customBox.value.trim() },
        addresses: Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value.trim()])),
      });
    }),
  ]);
  settingsShell(container, 'relationship', body);
}

// ---------- 头像 ----------
export function renderAvatarSettings(container) {
  const s = getSettings();
  const cards = h('div', { class: 'avatar-cards' });
  const kinds = [
    ['user', '你', s.profile.name || ''],
    ['sam', 'Sam Winchester', ''],
    ['dean', 'Dean Winchester', ''],
  ];
  for (const [kind, label, sub] of kinds) {
    const preview = h('div', { class: 'avatar-preview' }, [avatarEl(kind, 72)]);
    const fileInput = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        const dataURI = await fileToAvatarDataURI(file);
        s.avatars[kind] = dataURI;
        await saveSettings({ avatars: s.avatars });
        preview.innerHTML = '';
        preview.append(avatarEl(kind, 72));
        toast('头像已更新', 'ok');
      } catch (e) {
        toast(e.message, 'error');
      }
      fileInput.value = '';
    });
    cards.append(h('div', { class: 'avatar-card' }, [
      preview,
      h('div', { class: 'avatar-meta' }, [
        h('div', { class: 'type-name' }, [label]),
        sub ? h('div', { class: 'type-desc' }, [sub]) : null,
        h('div', { class: 'avatar-actions' }, [
          h('button', { class: 'btn btn-small', onclick: () => fileInput.click() }, ['上传图片']),
          h('button', {
            class: 'btn btn-small',
            onclick: async () => {
              s.avatars[kind] = null;
              await saveSettings({ avatars: s.avatars });
              preview.innerHTML = '';
              preview.append(avatarEl(kind, 72));
              toast('已恢复默认头像', 'ok');
            },
          }, ['恢复默认']),
        ]),
      ]),
      fileInput,
    ]));
  }
  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['头像与人物设定完全分离：换头像不会影响人物性格和记忆。建议用方形图片，会自动压缩。']),
    cards,
  ]);
  settingsShell(container, 'avatars', body);
}

// ---------- 外观 ----------
export function renderAppearanceSettings(container) {
  const s = getSettings();
  const skins = [
    { id: 'classic-ios', name: 'Classic iOS', desc: '早期 iPhone 短信：蓝渐变导航栏 + 蓝色气泡 + 拟物按钮 + 仿真状态栏', bg: 'linear-gradient(180deg,#3a5a86,#8fa5c0)', bubble: 'linear-gradient(180deg,#8ec3f3,#3e7fcb)' },
    { id: 'retro', name: 'Retro Messages', desc: '复古短信：绿气泡 + 灰白气泡 + 传统圆角按钮', bg: 'linear-gradient(180deg,#4a7bb5,#3b66a0)', bubble: 'linear-gradient(180deg,#8be05a,#4cb924)' },
    { id: 'minimal', name: 'Minimal', desc: '现代 iMessage：白底大量留白 + 灰阶气泡 + 悬浮按钮', bg: '#ffffff', bubble: '#8e8e93' },
    { id: 'wechat', name: '微信', desc: 'iPhone 微信经典：#EDEDED 背景 + 白/绿气泡 + 扁平导航', bg: '#ededed', bubble: '#95ec69' },
  ];
  const cards = h('div', { class: 'skin-cards' });
  for (const sk of skins) {
    const selected = s.appearance.skin === sk.id;
    cards.append(h('div', {
      class: `skin-card ${selected ? 'selected' : ''}`,
      dataset: { skin: sk.id },
      onclick: async () => {
        await saveSettings({ appearance: { skin: sk.id } });
        document.body.className = `skin-${sk.id}`;
        cards.querySelectorAll('.skin-card').forEach((c) => c.classList.remove('selected'));
        cards.querySelector(`[data-skin="${sk.id}"]`).classList.add('selected');
        toast(`已切换到 ${sk.name}`, 'ok');
      },
    }, [
      h('div', { class: 'skin-preview' }, [
        h('div', { class: 'skin-preview-bar', style: { background: sk.bg } }),
        h('div', { class: 'skin-preview-body' }, [
          h('div', { class: 'mini-bubble in' }),
          h('div', { class: 'mini-bubble out', style: { background: sk.bubble } }),
        ]),
      ]),
      h('div', { class: 'type-name' }, [sk.name]),
      h('div', { class: 'type-desc' }, [sk.desc]),
    ]));
  }
  const c = s.appearance.custom || {};
  const customInputs = {
    bg: h('input', { class: 'input', type: 'text', value: c.bg || '', placeholder: '例如 #f5f0e8 或 CSS 颜色/渐变（留空恢复默认）' }),
    bubbleOut: h('input', { class: 'input', type: 'text', value: c.bubbleOut || '', placeholder: '我方气泡颜色（留空恢复默认）' }),
    bubbleIn: h('input', { class: 'input', type: 'text', value: c.bubbleIn || '', placeholder: '对方气泡颜色（留空恢复默认）' }),
    font: h('input', { class: 'input', type: 'text', value: c.font || '', placeholder: '字体（留空恢复默认），例如 Georgia' }),
  };
  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['皮肤只改外观，聊天记录、人物设定和记忆完全不受影响。选择持久保存。']),
    cards,
    h('div', { class: 'section-title' }, ['自定义扩展（实验性）']),
    field('聊天背景', customInputs.bg, '颜色值或 CSS 渐变，会覆盖当前皮肤的背景'),
    field('我方气泡颜色', customInputs.bubbleOut),
    field('对方气泡颜色', customInputs.bubbleIn),
    field('字体', customInputs.font),
    saveBar(async () => {
      await saveSettings({ appearance: { custom: {
        bg: customInputs.bg.value.trim(),
        bubbleOut: customInputs.bubbleOut.value.trim(),
        bubbleIn: customInputs.bubbleIn.value.trim(),
        font: customInputs.font.value.trim(),
      } } });
      applyCustomOverrides();
    }),
  ]);
  settingsShell(container, 'appearance', body);
}

export function applyCustomOverrides() {
  const c = getSettings().appearance.custom || {};
  const root = document.documentElement.style;
  const set = (prop, v) => { if (v) root.setProperty(prop, v); else root.removeProperty(prop); };
  set('--chat-bg-override', c.bg || '');
  set('--bubble-out-bg-override', c.bubbleOut || '');
  set('--bubble-in-bg-override', c.bubbleIn || '');
  const cleanFont = (c.font || '').replace(/["'<>{};]/g, '').trim();
  set('--app-font', cleanFont
    ? `'${cleanFont}', -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif`
    : '');
}

// ---------- API ----------
export async function renderApiSettings(container) {
  const s = getSettings();
  let config = null;
  try {
    config = await fetch(apiUrl('/api/config'), { headers: apiHeaders() }).then((r) => r.json());
  } catch { /* 服务异常也能打开界面 */ }

  // ---- 后端连接状态指示（一眼看出 Key 保存失败的原因）----
  const backendStatus = h('div', { class: `backend-status ${config ? 'ok' : 'bad'}` }, ['正在检查后端连接…']);
  const checkBackend = async () => {
    const base = getApiBase();
    const shownUrl = base || '同源（当前网站地址）';
    try {
      const r = await fetch(apiUrl('/api/health'), { signal: AbortSignal.timeout(4000), headers: apiHeaders() });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 || j.code === 'unauthorized') {
        backendStatus.className = 'backend-status bad';
        let msg = '✗ 后端要求访问令牌——请在下方「访问令牌」填写和后端 ACCESS_TOKEN 一致的值';
        // 401 响应自带安全诊断布尔（区分 令牌未填 / 后端未设 / 不匹配），不含令牌内容
        const d = j.diag;
        if (d) {
          if (!d.envTokenPresent) msg = '✗ 后端没有配置 ACCESS_TOKEN 环境变量（到 Netlify 环境变量里添加后重新部署）';
          else if (!d.headerPresent) msg = '✗ 请求没有携带令牌——「访问令牌」输入框是空的，填写后会自动重试';
          else if (!d.match) msg = '✗ 令牌不匹配：浏览器已携带令牌，但与后端 ACCESS_TOKEN 不一致（注意复制时不要带引号/空格；改过 Netlify 环境变量要重新 Deploy）';
          else msg = '✓ 令牌匹配但请求仍被拒——请把这条信息反馈给开发者';
        }
        backendStatus.textContent = msg;
        return false;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (j.version && j.version !== EXPECTED_SERVER_VERSION) {
        backendStatus.className = 'backend-status warn';
        backendStatus.textContent = `⚠ 后端已连接但是旧版本（${j.version}，需要 ${EXPECTED_SERVER_VERSION}）——Netlify 会自动重新部署，稍等片刻刷新本页；本地则重启 ./start.sh`;
        return true;
      }
      backendStatus.className = 'backend-status ok';
      backendStatus.textContent = `✓ 后端已连接（${shownUrl}，版本 ${j.version || '未知'}）`;
      return true;
    } catch {
      backendStatus.className = 'backend-status bad';
      const isFile = location.protocol === 'file:';
      backendStatus.textContent = isFile
        ? `✗ 连不上后端——你正在用「本地文件」方式打开单文件版：请先运行 npm start，然后把启动日志里打印的地址（形如 192.168.x.x:3000，前面加上协议）填到下方「服务器地址」，或直接用那个地址打开本应用`
        : `✗ 连不上后端（${shownUrl}）——请检查：1) 本地使用需运行 npm start；2) Netlify 部署需确认已发布；3) 手机和电脑网络是否可达`;
      return false;
    }
  };
  checkBackend();

  // 「当前用于聊天的服务商」大字状态行——选了谁一目了然
  const currentProviderLine = h('div', { class: 'current-provider' }, ['']);

  const apiBaseInput = h('input', {
    class: 'input', type: 'text', value: getApiBase(),
    placeholder: '留空 = 与当前网站同源；前后端分离时填后端地址，如 https://api.example.com',
  });
  // 修改服务器地址后立即重新检查
  apiBaseInput.addEventListener('change', () => {
    setApiBase(apiBaseInput.value);
    checkBackend();
  });
  const accessTokenInput = h('input', {
    class: 'input access-token-input', type: 'password', autocomplete: 'off', value: getAccessToken(),
    placeholder: '留空 = 后端未开启接口保护；部署时设置了 ACCESS_TOKEN 才需要填',
  });
  accessTokenInput.addEventListener('change', () => {
    setAccessToken(accessTokenInput.value);
    checkBackend();
  });

  const provCards = h('div', { class: 'type-cards' });
  const modelInput = h('input', { class: 'input', type: 'text', list: 'model-list', value: s.apiPrefs.model || '', placeholder: '留空使用服务商默认模型' });
  const datalist = h('datalist', { id: 'model-list' });
  const baseUrlInput = h('input', { class: 'input', type: 'text', value: s.apiPrefs.baseUrl || '', placeholder: '留空使用官方地址；兼容服务商可填转发地址' });
  // 「实际请求地址」——显示当前组合真正会请求的端点；自定义 Base URL 会标红并给恢复按钮
  const endpointLine = h('div', { class: 'endpoint-line' }, ['']);
  const updateEndpointLine = () => {
    const meta = providerMeta[selected];
    if (!meta) { endpointLine.textContent = ''; return; }
    const override = baseUrlInput.value.trim();
    const effective = override || meta.defaultBaseUrl;
    endpointLine.innerHTML = '';
    if (override && override !== meta.defaultBaseUrl) {
      endpointLine.className = 'endpoint-line bad';
      endpointLine.append(
        `⚠ 实际请求地址：${effective}（正在使用自定义 Base URL，请求会被发到这个地址）`,
        h('button', {
          class: 'btn btn-small btn-primary-ghost',
          style: { margin: '6px 6px 0 0' },
          onclick: async () => {
            baseUrlInput.value = '';
            updateEndpointLine();
            await saveSettings({ apiPrefs: { baseUrl: '' } });
            toast('已恢复官方地址', 'ok');
          },
        }, ['恢复官方地址']),
      );
    } else {
      endpointLine.className = 'endpoint-line ok';
      endpointLine.textContent = `实际请求地址：${effective}`;
    }
  };
  baseUrlInput.addEventListener('input', updateEndpointLine);
  const tempInput = h('input', { class: 'input', type: 'range', min: '0', max: '2', step: '0.1', value: String(s.apiPrefs.temperature) });
  const tempVal = h('span', { class: 'range-val' }, [String(s.apiPrefs.temperature)]);
  tempInput.addEventListener('input', () => { tempVal.textContent = tempInput.value; });
  const tokensInput = h('input', { class: 'input', type: 'number', min: '64', max: '16000', step: '64', value: String(s.apiPrefs.maxTokens) });

  const testBtn = h('button', { class: 'btn' }, ['测试连接']);
  const testResult = h('div', { class: 'test-result' }, ['Key 保存在本机后端（前端读不到），网页里粘贴即可，无需改任何文件。']);
  // 选中未配置的服务商、但别家已配置时，给出醒目提醒（最常见的坑：Key 存错了服务商名下）
  const mismatchNote = h('div', { class: 'backend-status bad hidden' }, []);

  // 网页端直接保存 API Key（写入后端，立即生效）
  const keyInput = h('input', {
    class: 'input api-key-input', type: 'password', autocomplete: 'off',
    placeholder: '粘贴 API Key',
  });
  const keySaveBtn = h('button', { class: 'btn btn-primary' }, ['保存 Key']);
  const keyClearBtn = h('button', { class: 'btn btn-danger-ghost' }, ['清除']);
  const keyResult = h('div', { class: 'test-result' }, []);
  const keyHintEl = h('div', { class: 'field-hint' }, ['']);

  let selected = s.apiPrefs.provider;
  const providerMeta = config?.providers || {};

  const refreshConfig = async () => {
    try {
      const cfg = await fetch(apiUrl('/api/config'), { headers: apiHeaders() }).then((r) => r.json());
      Object.assign(providerMeta, cfg.providers || {});
    } catch { /* 保持原状 */ }
    renderCards();
  };

  const saveKey = async (value) => {
    keyResult.className = 'test-result';
    keyResult.textContent = '保存中…';
    try {
      const res = await fetch(apiUrl('/api/config/key'), {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ provider: selected, key: value }),
      });
      const j = await res.json();
      keyResult.textContent = j.ok ? `✅ ${j.message}` : `❌ ${j.message || j.error}`;
      keyResult.className = `test-result ${j.ok ? 'ok' : 'err'}`;
      if (j.ok) {
        keyInput.value = '';
        await refreshConfig();
        await checkBackend();
      }
    } catch (e) {
      keyResult.className = 'test-result err';
      if (e.name === 'TypeError' || /load failed|failed to fetch|networkerror/i.test(e.message)) {
        keyResult.textContent = `❌ 保存失败：连不上后端（请求地址 ${apiUrl('/api/config/key')}）。看上方红字「后端连接状态」的提示解决后重试`;
      } else if (e.name === 'TimeoutError' || /aborted|timeout/i.test(e.message)) {
        keyResult.textContent = '❌ 保存失败：请求超时，后端没有响应';
      } else {
        keyResult.textContent = `❌ 保存失败：${e.message}`;
      }
    }
  };
  keySaveBtn.addEventListener('click', () => {
    const v = keyInput.value.trim();
    if (!v) { keyResult.textContent = '❌ 请先粘贴 Key'; keyResult.className = 'test-result err'; return; }
    saveKey(v);
  });
  keyClearBtn.addEventListener('click', async () => {
    const ok = await confirmDialog(`确定清除${providerMeta[selected]?.label || selected}的 Key 吗？`, { danger: true, okLabel: '清除' });
    if (ok) saveKey('');
  });

  const selectProvider = (id, label) => {
    if (selected === id) return;
    selected = id;
    modelInput.value = '';
    baseUrlInput.value = ''; // Base URL 是服务商专属的，切换时必须清掉，否则会把新服务商的请求劫持到旧地址
    refreshDatalist();
    renderCards();
    updateEndpointLine();
    // 点卡片立即生效并持久化（不需要再点底部「保存」）——
    // 否则用户以为切换了，聊天仍用旧服务商
    saveSettings({ apiPrefs: { provider: id, model: '', baseUrl: '' } })
      .then(() => toast(`已切换到 ${label}（立即生效）`, 'ok'))
      .catch(() => {});
  };

  const renderCards = () => {
    provCards.innerHTML = '';
    for (const [id, meta] of Object.entries(providerMeta)) {
      provCards.append(h('div', {
        class: `type-card ${id === selected ? 'selected' : ''}`,
        dataset: { provider: id },
        onclick: () => selectProvider(id, meta.label),
      }, [
        h('div', { class: 'type-name' }, [meta.label, meta.configured
          ? h('span', { class: 'badge-ok' }, ['Key 已配置'])
          : h('span', { class: 'badge-no' }, ['Key 未配置'])]),
        h('div', { class: 'type-desc' }, [
          `默认模型：${meta.defaultModel}`,
          meta.baseUrlHint ? `｜${meta.baseUrlHint}` : '',
        ].join('')),
      ]));
    }
    if (!Object.keys(providerMeta).length) {
      provCards.append(h('div', { class: 'settings-note' }, ['无法获取后端配置（服务可能未启动）。']));
    }
    const selMeta = providerMeta[selected];
    if (selMeta) {
      keyHintEl.textContent = selMeta.configured
        ? `${selMeta.label} 的 Key 已配置；上面输入新值可以更换。`
        : `${selMeta.label} 还没有 Key：在上面粘贴并保存即可（高级用法：.env 环境变量，优先级更高）。`;
      currentProviderLine.textContent = `当前用于聊天的服务商：${selMeta.label}${selMeta.configured ? '' : '（还没有 Key）'}`;
      currentProviderLine.className = `current-provider ${selMeta.configured ? 'ok' : 'bad'}`;
    }
    // 服务商/Key 错配提醒（一键切换）
    const configuredOther = Object.values(providerMeta).find((m) => m.configured && m.id !== selected);
    if (configuredOther && selMeta && !selMeta.configured) {
      mismatchNote.classList.remove('hidden');
      mismatchNote.innerHTML = '';
      mismatchNote.append(
        `⚠ 当前选中的「${selMeta.label}」没有 Key，但「${configuredOther.label}」已经配置了 Key。`,
        h('button', {
          class: 'btn btn-small btn-primary-ghost',
          style: { marginTop: '8px' },
          onclick: () => selectProvider(configuredOther.id, configuredOther.label),
        }, [`一键切换到 ${configuredOther.label}`]),
      );
    } else {
      mismatchNote.classList.add('hidden');
    }
  };
  const refreshDatalist = () => {
    datalist.innerHTML = '';
    for (const m of providerMeta[selected]?.models || []) {
      datalist.append(h('option', { value: m }));
    }
  };
  renderCards();
  refreshDatalist();
  updateEndpointLine();

  testBtn.addEventListener('click', async () => {
    testResult.textContent = '测试中…';
    testResult.className = 'test-result';
    try {
      const res = await fetch(apiUrl('/api/config/test'), {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ provider: selected, model: modelInput.value.trim() || undefined, baseUrl: baseUrlInput.value.trim() || undefined }),
      });
      const j = await res.json();
      testResult.className = `test-result ${j.ok ? 'ok' : 'err'}`;
      if (!j.ok && j.code === 'network') {
        const others = Object.values(providerMeta).filter((m) => m.configured && m.id !== selected);
        testResult.textContent = '';
        testResult.append(h('span', {}, [`❌ ${j.message}——这家服务商的接口从当前网络访问不到（OpenAI/Claude 在国内通常无法直连）。`]));
        if (others.length) {
          for (const o of others) {
            testResult.append(h('button', {
              class: 'btn btn-small btn-primary-ghost',
              style: { margin: '6px 6px 0 0' },
              onclick: () => selectProvider(o.id, o.label),
            }, [`→ 切换到 ${o.label} 并重试`]));
          }
        } else {
          testResult.append(h('span', {}, ['请点选上方「智谱 GLM」卡片后再测试。']));
        }
        return;
      }
      testResult.textContent = j.ok ? `✅ ${j.message}` : `❌ ${j.message || j.error}`;
    } catch (e) {
      testResult.className = 'test-result err';
      if (e.name === 'TypeError' || /load failed|failed to fetch|networkerror/i.test(e.message)) {
        testResult.textContent = '❌ 连不上后端：看上方「后端连接状态」红字的提示';
      } else {
        testResult.textContent = `❌ 请求失败：${e.message}`;
      }
    }
  });

  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['支持智谱 GLM / DeepSeek / OpenAI / Anthropic Claude / Google Gemini。选一家，粘贴 Key，点「测试连接」确认，就能开聊。']),
    backendStatus,
    currentProviderLine,
    mismatchNote,
    field('服务器地址', apiBaseInput, '本地默认留空即可。单文件版或前后端分离部署时，填后端服务的完整地址（修改后自动重新检测连接）'),
    field('访问令牌（可选）', accessTokenInput, '公网部署防滥用用：与后端环境变量 ACCESS_TOKEN 一致；填错会提示 401（修改后自动重新检测）'),
    field('服务商', provCards),
    h('div', { class: 'field' }, [
      h('label', { class: 'field-label' }, ['API Key（粘贴后点保存，立即生效）']),
      h('div', { class: 'key-row' }, [keyInput, keySaveBtn, keyClearBtn]),
      keyHintEl,
    ]),
    keyResult,
    modelInput, datalist,
    field('模型', modelInput, '可手动输入任意模型名'),
    field('API Base URL（可选）', baseUrlInput, '仅在服务商兼容时填写，例如 OpenAI 兼容转发'),
    endpointLine,
    field('温度（回复随机性）', h('div', { class: 'range-row' }, [tempInput, tempVal])),
    field('单次最大生成长度（tokens）', tokensInput),
    h('div', { class: 'save-bar' }, [
      testBtn,
      h('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          setApiBase(apiBaseInput.value);
          await saveSettings({ apiPrefs: {
            provider: selected,
            model: modelInput.value.trim(),
            baseUrl: baseUrlInput.value.trim(),
            temperature: Number(tempInput.value) || 0.8,
            maxTokens: Number(tokensInput.value) || 800,
          } });
          toast('已保存', 'ok');
        },
      }, ['保存']),
    ]),
    testResult,
  ]);
  settingsShell(container, 'api', body);
}

// ---------- 主动聊天 ----------
export function renderProactiveSettings(container) {
  const s = getSettings();
  const p = s.proactive || {};
  const enabledCheck = h('input', { type: 'checkbox', id: 'proactive-enabled' });
  enabledCheck.checked = Boolean(p.enabled);
  const freqSelect = h('select', { class: 'input' }, [
    h('option', { value: 'low', selected: p.frequency === 'low' }, ['低（约每 6 小时一次机会）']),
    h('option', { value: 'medium', selected: p.frequency === 'medium' || !p.frequency }, ['中（约每 3 小时一次机会）']),
    h('option', { value: 'high', selected: p.frequency === 'high' }, ['高（约每 1 小时一次机会）']),
  ]);
  const qs = h('input', { class: 'input', type: 'number', min: '0', max: '23', value: String(p.quietStart ?? 23) });
  const qe = h('input', { class: 'input', type: 'number', min: '0', max: '23', value: String(p.quietEnd ?? 8) });
  const maxMsgs = h('input', { class: 'input', type: 'number', min: '2', max: '6', value: String(p.maxMessages ?? 4) });

  const statusBox = h('div', { class: 'settings-note' }, ['']);
  const refreshStatus = () => {
    const st = autoChatStatus();
    const last = st.lastAutoTs ? fmtFull(st.lastAutoTs) : '还没有过';
    const topics = st.topics.length ? st.topics.map((t) => t.topic.slice(0, 18)).join('；') : '（无）';
    statusBox.textContent = `上次主动聊天：${last}｜最近话题：${topics}\n机制：页面打开且可见时，每分钟检查一次条件（开关/频率/安静时段/用户最近是否说话），全部满足才会调用一次 API——不会后台刷屏，也不会因为你打开网页就无限冒消息。`;
    statusBox.style.whiteSpace = 'pre-line';
  };
  refreshStatus();

  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, [
      '开启后，Sam 和 Dean 会在符合条件时自己在群里聊几句（聊他们自己的事、家务安排、或跟进你提过的事），不消耗你的注意力，也不会打扰你说话。手动触发随时可用：群聊右上角「🎲 聊聊」。',
    ]),
    h('label', { class: 'check-row' }, [enabledCheck, h('span', {}, ['启用自动主动聊天'])]),
    field('频率', freqSelect, '满足其他条件时，两次主动聊天之间的最小间隔'),
    h('div', { class: 'field-row' }, [
      field('安静时段开始（时）', qs),
      field('安静时段结束（时）', qe),
    ]),
    field('单次最大消息数', maxMsgs, '一次主动聊天最多几条消息，聊完自然收尾'),
    h('div', { class: 'save-bar' }, [
      h('button', {
        class: 'btn',
        onclick: async () => {
          toast('让他们现在聊一轮…');
          const { triggerAutoNow } = await import('../chat/autochat.js');
          triggerAutoNow();
          setTimeout(refreshStatus, 4000);
        },
      }, ['现在聊一轮（立即触发）']),
      h('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          await saveSettings({ proactive: {
            enabled: enabledCheck.checked,
            frequency: freqSelect.value,
            quietStart: Number(qs.value) || 0,
            quietEnd: Number(qe.value) || 0,
            maxMessages: Number(maxMsgs.value) || 4,
          } });
          refreshStatus();
          toast('已保存', 'ok');
        },
      }, ['保存']),
    ]),
    statusBox,
  ]);
  settingsShell(container, 'proactive', body);
}

// ---------- 数据管理 ----------
export function renderDataSettings(container) {
  const exportBtn = h('button', { class: 'btn' }, [h('span', { class: 'btn-ic' }, [icon('export', 16)]), '导出全部数据（JSON）']);
  exportBtn.addEventListener('click', async () => {
    try {
      const data = await exportAll();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = h('a', { href: URL.createObjectURL(blob), download: `winchester-family-backup-${new Date().toISOString().slice(0, 10)}.json` });
      a.click();
      URL.revokeObjectURL(a.href);
      toast('已导出（不含 API Key，Key 只在后端）', 'ok');
    } catch (e) { toast(`导出失败：${e.message}`, 'error'); }
  });

  const importInput = h('input', { type: 'file', accept: '.json,application/json', class: 'hidden' });
  importInput.addEventListener('change', async () => {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    const ok = await confirmDialog('导入会覆盖当前所有聊天记录、记忆和设置（API Key 不受影响）。确定继续？', { danger: true, okLabel: '覆盖导入' });
    if (!ok) { importInput.value = ''; return; }
    try {
      const text = await file.text();
      await importAll(JSON.parse(text));
      toast('导入完成，即将刷新…', 'ok');
      setTimeout(() => reload(), 900);
    } catch (e) {
      toast(`导入失败：${e.message}`, 'error');
    }
    importInput.value = '';
  });

  const clearChats = h('div', { class: 'btn-col' }, [
    h('div', { class: 'section-title' }, ['清空单个聊天（保留记忆）']),
    ...[['group', '群聊'], ['sam', 'Sam 私聊'], ['dean', 'Dean 私聊']].map(([chatId, label]) => h('button', {
      class: 'btn btn-danger-ghost',
      onclick: async () => {
        const ok = await confirmDialog(`确定清空 ${label} 的全部消息记录吗？共同记忆不受影响。`, { danger: true, okLabel: '清空' });
        if (!ok) return;
        await deleteMessagesOfChat(chatId);
        await updateChatMeta(chatId, { summary: '', summarizedCount: 0 });
        toast(`已清空 ${label}`, 'ok');
      },
    }, [`清空 ${label}`])),
    h('div', { class: 'section-title' }, ['重建对话摘要（删除/编辑大量消息后使用）']),
    h('div', { class: 'field-hint' }, ['删除消息不会自动改写已生成的摘要。如果你删改了很多历史消息，点这里按当前记录重新生成摘要，让 AI 的上下文与实际历史一致。']),
    ...[['group', '群聊'], ['sam', 'Sam 私聊'], ['dean', 'Dean 私聊']].map(([chatId, label]) => h('button', {
      class: 'btn',
      onclick: async () => {
        toast(`正在重建 ${label} 摘要…`);
        await updateChatMeta(chatId, { summary: '', summarizedCount: 0 });
        const r = await maybeSummarize(chatId);
        toast(r ? `${label} 摘要已重建` : `${label} 消息量还不多，暂不需要摘要`, 'ok');
      },
    }, [`重建 ${label} 摘要`])),
  ]);

  const wipeBtn = h('button', { class: 'btn btn-danger' }, ['删除全部本地数据']);
  wipeBtn.addEventListener('click', async () => {
    const ok1 = await confirmDialog('将删除所有聊天记录、记忆、设置（不可恢复，API Key 在后端不受影响）。', { danger: true, okLabel: '继续' });
    if (!ok1) return;
    const ok2 = await confirmDialog('真的全部删除吗？再确认一次。', { danger: true, okLabel: '全部删除' });
    if (!ok2) return;
    await wipeAll();
    toast('已清空，即将刷新…', 'ok');
    setTimeout(() => reload(), 900);
  });

  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['所有数据都存在这台设备的浏览器 IndexedDB 里。导出的 JSON 不包含 API Key。']),
    h('div', { class: 'btn-col' }, [exportBtn, h('button', { class: 'btn', onclick: () => importInput.click() }, [h('span', { class: 'btn-ic' }, [icon('import', 16)]), '导入备份'])]),
    importInput,
    clearChats,
    h('div', { class: 'section-title danger' }, ['危险操作']),
    wipeBtn,
  ]);
  settingsShell(container, 'data', body);
}

// ---------- 高级 ----------
export function renderAdvancedSettings(container) {
  const adv = getSettings().advanced;
  const inputs = {
    contextMessages: h('input', { class: 'input', type: 'number', min: '6', max: '100', value: String(adv.contextMessages) }),
    memoryTopK: h('input', { class: 'input', type: 'number', min: '0', max: '30', value: String(adv.memoryTopK) }),
    extractMode: h('select', { class: 'input' }, [
      h('option', { value: 'auto', selected: adv.extractMode === 'auto' }, ['auto：跳过过短消息（推荐）']),
      h('option', { value: 'always', selected: adv.extractMode === 'always' }, ['always：每条用户消息都提取']),
      h('option', { value: 'off', selected: adv.extractMode === 'off' }, ['off：关闭自动提取（只能手动添加记忆）']),
    ]),
    extractMaxTokens: h('input', { class: 'input', type: 'number', min: '100', max: '2000', value: String(adv.extractMaxTokens) }),
    summaryThreshold: h('input', { class: 'input', type: 'number', min: '10', max: '200', value: String(adv.summaryThreshold) }),
    requestTimeoutMs: h('input', { class: 'input', type: 'number', min: '15000', max: '600000', step: '5000', value: String(adv.requestTimeoutMs) }),
  };
  const body = h('div', {}, [
    h('div', { class: 'settings-note' }, ['这些参数影响每次 API 请求的大小和成本。不明白就保持默认。']),
    field('上下文消息条数', inputs.contextMessages, '每次请求携带的近期消息数量，其余用摘要代替'),
    field('注入记忆条数上限', inputs.memoryTopK, '每次请求附带的家庭共同记忆最大条数（置顶记忆始终附带）'),
    field('自动记忆提取', inputs.extractMode, '提取是独立的小请求，失败不影响聊天'),
    field('记忆提取输出上限', inputs.extractMaxTokens),
    field('摘要触发阈值', inputs.summaryThreshold, '未摘要消息超过该值的 1.5 倍时自动压缩成摘要'),
    field('请求超时（毫秒）', inputs.requestTimeoutMs),
    saveBar(async () => {
      await saveSettings({ advanced: {
        contextMessages: Number(inputs.contextMessages.value) || 30,
        memoryTopK: Number(inputs.memoryTopK.value) || 10,
        extractMode: inputs.extractMode.value,
        extractMaxTokens: Number(inputs.extractMaxTokens.value) || 350,
        summaryThreshold: Number(inputs.summaryThreshold.value) || 40,
        requestTimeoutMs: Number(inputs.requestTimeoutMs.value) || 180000,
      } });
    }),
  ]);
  settingsShell(container, 'advanced', body);
}

export const SETTINGS_VIEWS = {
  profile: renderProfileSettings,
  relationship: renderRelationshipSettings,
  avatars: renderAvatarSettings,
  appearance: renderAppearanceSettings,
  api: renderApiSettings,
  proactive: renderProactiveSettings,
  data: renderDataSettings,
  advanced: renderAdvancedSettings,
};
