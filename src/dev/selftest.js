// 浏览器级自检：通过 ?selftest=1 触发，在真实 DOM/IndexedDB 环境里跑关键链路。
// 结果渲染到 #selftest-output（供 headless Chrome dump-dom 或人工查看）。
import { initDB, dbStatus, addMessage, getMessages, del, put, get, getAll, wipeAll } from '../storage/repository.js';
import { loadSettings, saveSettings, getSettings } from '../settings/state.js';
import { loadCanon, getCanon } from '../chat/canon.js';
import { buildSystemPrompt } from '../chat/prompt.js';
import { parseGroupMessages } from '../chat/parse.js';
import { defaultAvatarDataURI } from '../components/ui.js';
import { addMemory, listMemories, deleteMemory } from '../memory/store.js';
import { h } from '../components/ui.js';

async function test(name, fn) {
  try {
    const detail = await fn();
    return { name, ok: true, detail: detail || '' };
  } catch (e) {
    return { name, ok: false, detail: e.message };
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

export async function runSelfTestMode(appEl) {
  const results = [];
  const t0 = Date.now();

  results.push(await test('IndexedDB 初始化', async () => {
    await initDB();
    assert(!dbStatus().degraded, 'IndexedDB 降级（浏览器不支持或被禁用）');
    return 'ok';
  }));

  results.push(await test('设置读写回环', async () => {
    await loadSettings();
    const before = JSON.stringify(getSettings());
    await saveSettings({});
    await loadSettings();
    assert(JSON.stringify(getSettings()) === before, '设置回环后不一致');
    return 'ok';
  }));

  results.push(await test('人物资料加载（canon）', async () => {
    await loadCanon();
    const c = getCanon();
    assert(c.sam.id === 'sam' && c.dean.id === 'dean' && c.relationship.types.daughter, 'canon 结构不完整');
    return `sam/dean/relationship ✓`;
  }));

  results.push(await test('三个聊天窗口消息隔离', async () => {
    const stamp = `selftest_${Date.now()}`;
    const saved = [];
    for (const chat of ['group', 'sam', 'dean']) {
      saved.push(await addMessage({ chatId: chat, speaker: 'user', content: `${stamp}_${chat}`, ts: Date.now(), status: 'ok' }));
    }
    for (const chat of ['group', 'sam', 'dean']) {
      const msgs = await getMessages(chat);
      assert(msgs.some((m) => m.content === `${stamp}_${chat}`), `${chat} 缺少自己的消息`);
      for (const other of ['group', 'sam', 'dean']) {
        if (other === chat) continue;
        assert(!msgs.some((m) => m.content === `${stamp}_${other}`), `${chat} 混入了 ${other} 的消息`);
      }
    }
    // 第二阶段专项：会话字段与单调顺序
    for (const chat of ['group', 'sam', 'dean']) {
      const ms = await getMessages(chat);
      for (let i = 1; i < ms.length; i++) {
        assert((ms[i].seqNum || 0) >= (ms[i - 1].seqNum || 0), chat + ' seqNum 非单调');
      }
      for (const m of ms) assert(m.conversationId === m.chatId || m.conversationId === undefined, 'conversationId 不一致');
    }
    const turnMsg = await addMessage({ chatId: 'sam', speaker: 'sam', content: '自检turnId', ts: Date.now(), status: 'ok', meta: { turnId: 't_selftest' } });
    assert(turnMsg.meta?.turnId === 't_selftest' && Number.isFinite(turnMsg.seqNum), 'turnId/seqNum 未落库');
    await del('messages', turnMsg.id);
    for (const m of saved) await del('messages', m.id);
    return '增删与隔离 ✓';
  }));

  results.push(await test('系统提示词构建（群聊）', async () => {
    await loadCanon();
    const sys = buildSystemPrompt({
      mode: 'group',
      canon: getCanon(),
      memories: [
        { content: '她期中考试进步了', sourceChat: 'group', scope: 'shared', createdAt: Date.now(), importance: 4, people: ['user'] },
        { content: '只告诉Sam的秘密情报', sourceChat: 'sam', scope: 'sam', createdAt: Date.now(), importance: 5 },
      ],
      summary: '',
      trigger: { kind: 'user' },
      allowedSpeakers: ['sam', 'dean'],
      maxMessages: 3,
    });
    assert(sys.includes('Winchester Family'), '缺少群聊场景');
    assert(sys.includes('speaker'), '缺少 JSON 输出格式说明');
    assert(sys.includes('emoji 使用规则'), '缺少 emoji 使用规则');
    assert(sys.includes('她期中考试进步了'), '缺少共享记忆注入');
    assert(!sys.includes('只告诉Sam的秘密情报'), '私密记忆泄漏进了群聊提示词');
    assert(sys.includes('你们自己的生活'), '缺少人物独立性段落');
    return `${sys.length} 字符`;
  }));

  results.push(await test('系统提示词构建（Sam 私聊，含摘要）', async () => {
    const sys = buildSystemPrompt({
      mode: 'sam',
      canon: getCanon(),
      memories: [],
      summary: '[2026-12-01 前] 大家讨论了感恩节计划。',
      trigger: { kind: 'user' },
      allowedSpeakers: ['sam'],
    });
    assert(sys.includes('Sam Winchester'), '缺少 Sam 人设');
    assert(sys.includes('感恩节计划'), '缺少摘要');
    assert(sys.includes('|||'), '缺少私聊连发格式说明');
    assert(!sys.includes('speaker":"'), '私聊不应要求 JSON 输出');
    return `${sys.length} 字符`;
  }));

  results.push(await test('群聊 JSON 校验（浏览器内）', async () => {
    const msgs = parseGroupMessages('```json\n[{"speaker":"dean","content":"测试"}]\n```', ['sam', 'dean']);
    assert(msgs.length === 1 && msgs[0].speaker === 'dean');
    return 'ok';
  }));

  results.push(await test('记忆 CRUD 与来源', async () => {
    const mem = await addMemory({ content: `自检记忆_${Date.now()}`, sourceChat: 'sam', importance: 4, people: ['user', 'sam'] });
    const listed = await listMemories({ source: 'sam' });
    assert(listed.some((m) => m.id === mem.id), '列表中找不到新记忆');
    await deleteMemory(mem.id);
    const after = await listMemories({});
    assert(!after.some((m) => m.id === mem.id), '删除失败');
    return 'ok';
  }));

  results.push(await test('表达黑名单 CRUD 与持久化', async () => {
    const store = await import('../blacklist/store.js');
    const r = await store.addRule({ content: '自检黑名单规则' + Date.now(), type: 'exact', scope: 'sam' });
    const listed = await store.listRules({});
    assert(listed.some((x) => x.id === r.id), '列表中找不到新规则');
    await store.updateRule(r.id, { enabled: false });
    const active = await store.getActiveRules();
    assert(!active.some((x) => x.id === r.id), '停用后仍在启用列表');
    await store.deleteRule(r.id);
    const after = await store.listRules({});
    assert(!after.some((x) => x.id === r.id), '删除失败');
    return 'ok';
  }));

  results.push(await test('默认头像生成', async () => {
    for (const k of ['sam', 'dean', 'user', 'group']) {
      const uri = defaultAvatarDataURI(k);
      assert(uri.startsWith('data:image/svg+xml'), `${k} 头像不是 SVG dataURI`);
    }
    return 'ok';
  }));

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const line = `SELFTEST RESULT: ${passed}/${results.length} passed${failed ? ` — FAILED` : ' — ALL OK'}`;
  console.log(line);

  const pre = h('pre', { id: 'selftest-output', style: 'white-space:pre-wrap;font:13px monospace;padding:20px;' }, [
    line + '\n\n' + results.map((r) => `${r.ok ? '✅' : '❌'} ${r.name} ${r.detail}`).join('\n'),
  ]);
  appEl.innerHTML = '';
  appEl.append(pre);
}
