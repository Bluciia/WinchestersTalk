# 第二阶段开发报告：角色体验与长期记忆系统

日期：2026-12-28（含同日补充任务）｜ 分支：`phase2-memory-ui`（已合并回 `main`）｜ 测试：187 项自动化全过
（129 架构+单元+集成 / 38 浏览器 / 20 端到端；补充任务新增 30 项）

---

# 补充任务报告：API 稳定性、移动端 Key 持久化与语言风格（2026-12-28.2）

## 每个问题的真实根因

**P0 解析失败**：调度器的"期望发言者"被误用作解析白名单——轮到 Sam 时模型让 Dean 说话，Dean 的消息整条被丢；若模型只写了 Dean，整轮报废报「发言者不在允许名单内」。次要因素：'Sam Winchester' 全名、截断的 JSON、单对象返回、拒绝响应全部落进同一个笼统报错。
**P1 手机 Key 丢失**：Netlify Functions 文件系统只读，网页保存的 Key 落在 /tmp——函数实例几分钟无请求即回收，/tmp 清空。（本地 `npm start` 用 config.local.json 文件，不受影响；设置页的保存流程经排查无状态覆盖/异步丢失问题。）
**P2 AI 味**：提示词只有正向风格描述，缺少硬红线；无重复表达检测。

## 修改文件

`src/chat/parse.js`（重写：角色名映射/截断修复/单对象/包装结构/分级错误码 ParseError）、`server/providers/openai.js`（错误分类 auth/quota/rate、refusal/截断识别、原生 JSON 模式+不支持时自动降级重发）、`gemini.js`/`anthropic.js`（refusal/截断识别，Gemini 加 responseMimeType）、`server/core.js`（refused/truncated 事件处理、重试策略收紧、Key Blobs 就绪等待）、`server/lib/keys.js`（Netlify Blobs 持久化，文件/内存降级）、`src/chat/controller.js`（friendlyError 分类映射、错误 meta 存详情、群聊启用 jsonMode）、`src/chat/response.js`（jsonMode 透传、离线 code）、`src/chat/prompt.js`（语言风格红线 + detectStyleNudge 重复表达检测注入）、`data/characters/*.json`（Sam/Dean 专属风格红线）、`src/components/chat-view.js` + `base.css`（友好错误气泡 + 查看错误详情折叠）、`build.mjs`（支持 export class）。

## API 解析改进（兼容矩阵）

| 输入形态 | 处理 |
|---|---|
| 标准数组 / `{"messages":[...]}` / `{"data"...\ "reply"...}` 包装 | ✓ |
| Markdown 代码块、JSON 前后多余文字 | ✓ 剥离 |
| `Sam`/`SAM`/`Sam Winchester`/`Sammy`/山姆/萨姆 → `sam`；Dean 同理 | ✓ 统一映射 |
| 未知发言者（如 Castiel）| 丢弃该条，**不强行映射** |
| 单条消息对象（非数组）| ✓ 包装为一条 |
| 混合有效/空消息 | 保留有效项，保持顺序 |
| emotion/action 等额外字段 | 忽略 |
| max_tokens 截断的 JSON | 截到最后一个完整对象并补闭合 |
| OpenAI refusal / finish_reason=content_filter / Anthropic stop_reason=refusal / Gemini SAFETY | 识别为「模型拒绝」，不重试、不当解析错误 |

原生 Structured Outputs：群聊请求对 OpenAI/DeepSeek/智谱发 `response_format:{"type":"json_object"}`（端点不支持时自动去掉重发一次），Gemini 用 `responseMimeType`；Anthropic 无原生 JSON 模式走兼容解析。

## 错误分类与重试策略

分类：network/timeout/auth/quota/rate_limited/refused/truncated/parse/validation/empty/upstream/offline/unauthorized。气泡显示友好文案（按任务书表格），技术详情存 `meta.errorDetail` + 控制台，气泡上有「查看错误详情」折叠。重试：仅 network/timeout/rate_limited 自动重试一次；auth/quota/refused/parse 类绝不重试；格式错误客户端追加一次修复请求；重试不重复落库（回复仅在解析成功后统一写库），用户消息在失败时保留。

## 手机 Key 持久化测试结果

- 本地文件后端：集成测试「服务重启后网页保存的 Key 仍在」通过（保存→kill→重启→configured=true）。
- Netlify：接入 **Netlify Blobs**（函数运行时内置 KV，无需安装依赖，动态 import + 失败降级 /tmp）。保存后响应会标注「已长期保存，跨实例有效」。诚实说明：Blobs 代码路径无法在本地完整验证（需要真实 Netlify 运行时），逻辑上有文件/内存双降级，最坏情况回到旧行为并提示改用环境变量。**部署后请实测一次：保存 Key → 等 10 分钟 → 刷新设置页看是否仍显示已配置。**
- 浏览器端设置（服务商/模型/令牌）在 IndexedDB，此前已有的持久化测试覆盖。

## 语言风格修改

提示词新增「语言风格红线（最高优先级）」9 条（禁元话语「记一笔/值得记下来/值得纪念/我记住了」、禁金句文学腔、普通小事不升华、对话不闭环、**禁止单字/两字短语单独成消息**、不重复句式、允许无意义闲聊…）；Sam：不总安慰/不总分析/不说教/不堆心理学措辞；Dean：不是每句有笑点/不滥用夸张比喻/该认真能认真。新增 `detectStyleNudge`：每轮扫描最近 10 条 AI 消息，检测到元话语/重复开场白（同开头≥3次）/连续超短消息/问句结尾过多（≥4）时注入「本轮风格提醒」。**语气效果依赖真实模型，需要你实际聊 20 轮感受**——自动化已验证：提醒触发/不触发的判定逻辑（4 项单测）。

## 回归测试结果（187 项全过）

补充任务新增：解析兼容 12 项（含真实链路场景13：全名/大写/截断经 mock API 全流程入库）、错误分类 7 项（refused/quota/auth 不重试、真实智谱端点 auth 分类冒烟）、jsonMode 透传 2 项、friendlyError 映射 5 项、风格检测 4 项、Key 重启持久化 1 项、友好气泡+详情入口 e2e 2 项。期间修复 3 个自身引入的问题：截断修复正则边界、打包器不支持 export class（单文件版白屏）、离线错误码丢失。

## 仍未解决 / 诚实说明

- 语言风格的实际效果取决于模型能力（glm-4.6 通常不错，弱模型可能仍偶发）；建议实测后把高频坏例子发我加进红线
- Blobs 路径待真机 Netlify 验证（见上）
- 「连续聊 20 轮风格检查」「记一笔是否仍频繁」属于真实模型体验项，无法自动化断言

## 1. 新增功能清单

| 功能 | 说明 |
|---|---|
| **记忆可见范围（隐私模型）** | 每条记忆带 scope：`shared`（三人共享）/ `sam`（仅 Sam 知道）/ `dean`（仅 Dean 知道）。群聊产生→共享；私聊产生→默认私密；可在记忆页手动改共享/私密。**过滤做在 buildSystemPrompt 内部（结构性保证），即使调用方传错也不会把私密记忆漏进群聊提示词**（e2e 场景10 验证） |
| **消息管理** | 点击任意消息 → 底部操作面板：复制 / 查看发送者与时间 / 编辑（可选「仅保存」或「保存并重新生成」）/ 撤回（对 AI 隐藏，界面显示撤回样式）/ 删除 / 重新生成 AI 回复（删旧重跑，不产生重复消息，旧回复不再进入上下文） |
| **自动主动聊天** | 设置 → 主动聊天：开关、频率（低/中/高 ≈ 6h/3h/1h）、安静时段（默认 23–8 点）、单次最大消息数（2–6）、「现在聊一轮」按钮。心跳每分钟检查条件（页面可见、不在安静时段、距上次超过间隔、用户近 30 分钟没说话），**全部满足才调用一次 API**；话题记录进冷却列表（48h 内注入 prompt 让模型避开），显示上次主动聊天时间与最近话题 |
| **双人聊天质量指令** | auto/nudge 提示词重写：话题方向（自己的事/家务/跟进用户提过的事）、禁止打招呼式开场、禁止无限互问、聊完自然收尾；「你们自己的生活」独立性段落进入所有提示词 |
| **自然群聊增强** | 调度器新增「两人都暂不回复」：闲聊短句（≤6 字）且未点名时 12% 概率本地跳过 API，给系统提示（不伪造回复）；长消息/点名永不跳过 |
| **互补养育强化** | relationship.json：一人严肃另一人缓和、正事默契共同立场、不同角度关心而非重复关心、不刻意强调「我们是父亲」 |
| **摘要修正机制** | 设置 → 数据管理 → 每个聊天「重建摘要」：删除/编辑大量消息后，按当前记录重新生成摘要，使上下文与实际历史一致 |

## 2. 修改文件清单

**新增**：`src/chat/autochat.js`（心跳调度）、`src/chat/autochat-meta.js`（话题记录，独立模块避免循环依赖）
**修改**：
- `src/memory/store.js` — scope 字段 + `memoryScopeOf`（旧数据按来源推断，免迁移）+ `visibleTo` + `listMemories` scope/knownBy 过滤 + `pickMemories(viewer)`
- `src/chat/prompt.js` — 提示词内隐私过滤（结构性保证）、auto 情境指令、话题冷却注入、独立性段落、隐藏消息排除
- `src/chat/scheduler.js` — 暂不回复分支、`decideAutoChat`/`inQuietHours` 纯函数
- `src/chat/controller.js` — viewer 记忆检索、skip 分支、`editMessage`/`deleteMessageById`/`setMessageHidden`/`regenerateFromMessage`、`runRound` 导出、lastUserTs/autoTopics 记录、`message-updated` 事件
- `src/components/chat-view.js` — 消息点击菜单、编辑弹窗、撤回样式、已编辑标记、message-updated 处理
- `src/components/ui.js` — `actionSheet` 底部面板组件
- `src/components/settings-views.js` — 主动聊天设置页、重建摘要、设置页 8 入口
- `src/components/memory-view.js` — 可见范围列/筛选/编辑、共享说明
- `src/settings/state.js` — `proactive` 默认块（深合并兼容旧数据）
- `src/app.js` — 启动主动聊天心跳
- `data/relationship.json` — 互补养育细则
- 版本 2026-12-28.1（前后端握手同步）

**未动**：皮肤/布局、头像、API 服务商配置、持久化格式（全部增量字段，旧数据读取时兜底）、后端核心 `server/core.js`。

## 3. 记忆系统数据结构（含分层对照）

任务书 A/B/C/D 分层 → 实现映射：
- **A 固定人物记忆** = `data/characters/*.json` + `data/relationship.json`（文件级，聊天不可覆盖）
- **B 用户个人记忆 / C 家庭共同记忆** = IndexedDB `memories` 仓库：
  ```json
  {
    "id": "mem_xxx", "content": "她期中考试进步了十名",
    "sourceChat": "group|sam|dean|manual",   // 来源聊天
    "scope": "shared|sam|dean",              // 谁知道（旧数据无此字段按 sourceChat 推断）
    "people": ["user","sam"],                 // 相关人物（B/C 内容维度）
    "importance": 4, "pinned": false,
    "createdAt": 0, "updatedAt": 0, "lastUsedAt": 0
  }
  ```
- **D 近期对话记忆** = `messages`（各窗口独立）+ 每聊天滚动 `summary`（`summarizedCount` 游标，原文可追溯——压缩不删原始记录）

写入：自动提取沿用第一阶段（重要性过滤 + 去重 + 禁止写入 AI 推测），私聊产物默认私密；读取：`pickMemories(query, topK, viewer)` 按关键词+重要度+时间检索，只注入相关记忆。

## 4. API 调用逻辑

后端零改动（`server/core.js` 未触碰）。前端调用链：用户消息 → 调度器决定发言者（可能 0/1/2 人）→ 按 viewer 检索可见记忆 → 组装提示词（人设+关系+资料+可见记忆+摘要+近期窗口+隐藏消息排除）→ `/api/chat` SSE → JSON 校验/修复 → 逐条落库 → 后台记忆提取+滚动摘要。主动聊天同一链路，仅 trigger=auto 且多话题冷却注入。

## 5. 测试结果（自动化）

- **单元/集成 103**：暂不回复 4 项、主动聊天决策 8 项（含安静时段跨午夜）、记忆可见性 4 项、旧数据推断兼容
- **e2e 16**（真实控制器 + mock 上游）：场景9 消息管理（编辑落库/隐藏不进上下文/重新生成删旧不重复/删除）、场景10 私聊隐私（Sam 私密记忆不出现在群聊与 Dean 提示词、手动共享后群聊可见）、场景11 主动聊天（设置页、立即触发产生 ≥2 条消息、话题冷却记录）
- **浏览器 38**：自检含「私密记忆不泄漏进群聊提示词」反向断言；设置页 8 入口；PWA/离线/皮肤回归全绿
- 期间发现并修复 2 个真实缺陷：`runRound` 未导出导致整页模块图加载失败；隐私过滤依赖调用方（改为提示词内部结构性过滤）

**需真实模型的人工测试**（自动化无法替代，方法如下）：
- 测试 A 人物一致性 / B 自然互动 / C 双人聊天质量：配置 Key 后分别连续聊天观察（调度与提示词层已由自动化保证，语气质量取决于模型）
- 测试 D/E/F 的数据链路已全部自动化覆盖（刷新恢复、隐私隔离、编辑删除、皮肤无损）

## 6. 已知问题与未完成

- 主动聊天频率是「机会间隔」而非定时推送：页面必须打开且可见才会发生（符合任务书「不要求后台轮询」；真·离线推送需要第二阶段之后的消息队列，超出范围）
- 自动聊天决策在函数实例内限流是尽力而为（Netlify 多实例），已有 ACCESS_TOKEN 兜底
- `emotion/action` 结构化字段：示意性质，未实现（当前 JSON 消息结构已校验 speaker/content；新增字段会降低弱模型稳定性，留待需要时加）
- 消息「编辑并重新生成」会删除其后所有消息（含另一角色的），已用确认弹窗明示

## 7. 本地运行与 Netlify

本地：`./start.sh`（与之前完全一致）。Netlify：**git push 即自动重新部署**，无需改任何配置（本阶段后端逻辑未变，仅版本常量更新；网页里保存的 Key 与环境变量不受影响）。


---

# 专项补丁报告：群聊上下文断裂、记忆不同步与消息调度（2026-12-28.3）

## 真实根因（源码审计结论）

1. **并发竞态**：`triggerAutoNow()` 直接调用 `runRound`，不检查进行中的轮次——主动轮可与用户轮并发，两者读取同一份旧历史快照、交错写库（对应症状：回复缺乏逻辑联系、像不同步的历史）。用户消息发送与 `runRound` 启动之间还存在微任务空窗，连发时会漏过并发保护。
2. **缺少顺序与溯源字段**：消息仅靠 `ts` 排序，无 seqNum/turnId/requestId/conversationId——并发场景下顺序与"哪轮产生了哪些回复"均不可靠、不可审计。
3. **用户消息在生成中被拒之门外**：忙时直接报错丢弃发送意图；主动轮不会因用户插话让位，旧轮结果可能插进新一轮语境。
4. **记忆读取确认正常**（`pickMemories(viewer)` 确实发生在每次请求前、群聊只见共享/私聊加自己私密），但**无任何诊断手段**验证，出问题只能截图猜。

（上下文构建入口本身已是统一的 `buildRoundContext`——用户消息/主动/auto/重试/私聊全部经它组装，此部分无需重写。）

## 群聊上下文构建流程（修改后）

```
用户消息 → 立即持久化（权威历史先行）
       ↓
[按会话串行队列] ← 同一会话排队（上限3），不同会话互不阻塞
       ↓
runRound：getMessages（含 seqNum 排序）→ pickMemories(viewer)
       → buildRoundContext（唯一入口：人设+关系+资料+可见记忆+摘要+近30条+隐藏排除）
       → /api/chat（jsonMode）→ 解析/修复
       ↓
逐条落库（带 turnId/requestId；每条揭示前检查：期间有用户新消息？→ 旧轮让位）
       ↓
drainQueue（执行排队轮，读到的是落库后的最新历史）
```

## 请求调度（修改前后）

前：pending Map + 各入口自行判断（auto 无判断；用户忙时报错丢弃；存在 schedule→run 微任务空窗）。
后：`scheduleRound(chatId, trigger, {queueIfBusy})`——**busyChats 同步置位**（无空窗）；用户/重试排队等待，auto/nudge 忙时跳过；每轮 finally 收尾后 drainQueue；同轮多条消息共享 turnId 按序落库；**过期保护**：生成期间出现新的用户消息 → 旧轮停止揭示剩余消息（diag 标记 superseded），排队的新用户轮接着处理。

## 数据结构与兼容

新增字段（全部增量，旧数据读取时兜底）：`conversationId`（=chatId）、`seqNum`（每会话单调递增，内存计数器惰性初始化自现有最大值；旧消息按排序位置补值不回写）、`meta.turnId`/`meta.requestId`。排序策略：双方有 seqNum 用 seqNum，否则回退 ts+id。无需迁移脚本。

## 六组专项测试结果

| 测试 | 方式 | 结果 |
|---|---|---|
| A 连续对话记忆 | **真实 API（DeepSeek）** 完整四轮：排练/十点/晚饭/收尾 | ✅ Dean 记住十点接人、Sam 只问新问题、无矛盾建议、无重复询问（原文见会话记录） |
| B 角色一致性 | 随 A 覆盖（两人接续同一话题） | ✅ |
| C 连续 20 轮 | mock 20+ 轮场景 + 真实 4 轮；seq 单调、上下文 hist 递增（diag 可见 4→10） | ✅（更长的连续体验待日常使用） |
| D 私聊记忆 | e2e 场景10（Sam 私密不进群聊/Dean；手动共享生效） | ✅ |
| E 刷新重进 | e2e 场景7 + browser 38 项（IndexedDB 持久） | ✅ |
| F 并发重复 | e2e 场景14/15（排队串行/忙时跳过/过期让位/顺序单调）+ **真实 API 连发**（seq: u1,u2,d3,s4，rounds=2 无重复） | ✅ |

诊断面板：`#/debug`（每轮 requestId/conversationId/turnId/历史条数/最后 messageId/记忆 ID 及可见范围/摘要长度/结果/耗时，可导出 JSON；不含 Key）。智谱真实端点顺带验证了 quota 分类与"失败不丢用户消息"（四条用户消息在 API 全部失败时完整保留）。

## 已知问题

- **你的智谱账户余额不足**（"余额不足或无可用资源包，请充值"）——本次真实验收用 DeepSeek 完成。充值后可随时切换回来。
- 连续 20 轮以上的语气连续性属体验项，请日常使用中观察；异常可通过 #/debug 导出发我。


---

# 补充模块报告：@ 提及、消息引用与自主对话（2026-12-28.4）

## 核心设计：结构化路由与文本分离

- `meta.mentions`: ['sam'|'dean'|'all']（内部 ID，与显示昵称完全解耦——两人都叫「老爸」也不会混淆）
- `meta.quote`: { messageId, speaker, content(快照≤200), ts }（完整关联关系，非纯文本）
- 两者**独立保存、独立传递**给 API；发送时结构化信息 + 转写注释（`[对话对象：Dean][引用 Sam的消息「…」]`）双通道
- 路由优先级（scheduler.decideGroupReply）：@ 提及 > 引用发送者（仅无 @ 时）> 文本兜底 > 轮换。**引用 Sam + @Dean → Dean 优先，Sam 的被引消息作为上下文**（专项单测验证）
- 称呼歧义处理：以 @ / 引用为准；两者皆无且称呼歧义时，提示词要求结合上下文判断、实在分不清才自然问一次

## AI 引用能力

系统提示注入【可引用消息】列表（近 12 条：id+发送者+摘要）；模型输出可选 `quoteMessageId`，**只接受列表内 id**（非法值丢弃引用保留消息）；落库时解析为完整 quote 快照。提示词约束：只在回应特定消息/澄清误会/延续早话题时使用。

## 自主对话（旁观模式）

- 群聊头部「👁 旁观」开关；**自然语言触发**：「你们俩聊会儿」「我先旁观」「你们继续，不用管我」等（TRIGGER_RE）
- 会话机制：每次爆发 2~4 条（复用 auto 轮），25~45 秒随机间隔继续，**最多 5 个爆发**自然停止；用户任何普通插话立即终止会话（角色转为回应用户）；忙时自动重试不抢轮
- 提示词已含反机械化约束（不轮流发言、不总以问句收尾、允许单人发言与自然结束）

## UI（适配全部皮肤，CSS 变量驱动）

输入 @ 弹出成员菜单（头像+昵称+Winchester 全名区分，含 @所有人）；引用预览条（发送者+摘要+取消）；气泡内引用卡片（**实时解析原消息**：已删除显示「原消息已删除」，点击平滑定位并高亮闪烁）。

## 测试（137 单元/集成 + 38 浏览器 + 27 e2e = 202 项）

- 单测 8 项：@Dean/@Sam/@所有人/仅引用/引用+@不合并/无结构化回落/双人顺序/quoteMessageId 校验
- e2e 场景16：mentions/quote 落库、**诊断确认路由（mentions:["dean"], quoteSpeaker:"sam"）**、删除原消息引用存活、旁观会话自然语言启停
- UI 4 项：@ 菜单弹出/三行成员/插入标记/引用预览条
- 期间修复 2 个真实缺陷：prompt TDZ（usable 提前引用）；**排队轮让位基线错误**（用消息时间戳导致排队中的前轮被后到排队消息误杀 → 改为轮次启动时间，只对生成期间插话让位）

## 已知边界

- 私聊（单角色窗口）无 @/引用（无路由歧义）；模型引用质量依赖模型对 id 列表的使用能力（glm-4.6/deepseek 可用，弱模型会自然省略）
- 旁观模式会话参数（爆发数/间隔）当前为固定值，未做设置界面
