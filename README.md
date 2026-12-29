# The Winchester Family 🚗🎸🐺

基于《Supernatural》（邪恶力量）原作人物的本地私人家庭聊天模拟器。Sam 与 Dean 共同抚养你（默认设定），三人拥有群聊和两个独立私聊，共享家庭记忆。

> 仅供个人使用。同人作品，与原剧出品方无关。

---

## 一、快速开始

要求：Node.js ≥ 18（无需安装任何 npm 依赖，无需前端构建环境，**不用编辑任何配置文件**）。

```bash
./start.sh        # 或 npm start
```

打开 `http://localhost:3000`（手机用启动日志里打印的局域网地址），然后：

1. 进入「设置 → AI 服务商」
2. 选服务商（默认智谱 GLM）
3. **在网页里直接粘贴 API Key → 点「保存 Key」**（立即生效，无需重启）
4. 点「测试连接」确认 ✓，回去开聊

Key 保存在本机后端的一个文件里（`server/config.local.json`，不会提交、不会导出、前端读不到）。不碰命令行也能完成全部配置。

<details>
<summary>高级：用 .env 环境变量（可选，优先级更高）</summary>

```bash
cp .env.example .env   # 填 ZHIPU_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY 之一
npm start              # 改 .env 需要重启
```
适合服务器部署或想覆盖网页保存的 Key 时使用。
</details>

## 一·五、单文件版（可选）

```bash
npm run build    # 生成 dist/winchester-family.html（约 180KB，一个文件搞定）
```

单文件版把全部 JS/CSS/人物资料内嵌，**双击即可用任意静态服务器打开**（也可发给朋友托管）：

- 后端 API 地址在应用内「设置 → AI 服务商 → 服务器地址」填写（存在本设备，不进聊天数据）；
- 或构建时预置：`WF_API_BASE=https://api.example.com npm run build`；
- 直接双击用 `file://` 打开也能启动（进入不保存数据的降级模式），正式使用请挂在任意 http(s) 静态服务下——包括本项目的 `npm start`（访问 `/dist/winchester-family.html`）。

## 二、API 配置说明

| 服务商 | 环境变量 | 获取地址 | 默认模型 |
|---|---|---|---|
| 智谱 GLM | `ZHIPU_API_KEY` | open.bigmodel.cn/usercenter/apikeys | glm-4.6 |
| DeepSeek | `DEEPSEEK_API_KEY` | platform.deepseek.com/api_keys | deepseek-chat |
| OpenAI | `OPENAI_API_KEY` | platform.openai.com/api-keys | gpt-4o-mini |
| Anthropic Claude | `ANTHROPIC_API_KEY` | console.anthropic.com | claude-sonnet-4-5 |
| Google Gemini | `GEMINI_API_KEY` | aistudio.google.com/apikey | gemini-2.5-flash |

- **默认服务商为智谱 GLM**。Key 直接在网页设置里粘贴保存即可；上表的 `.env` 环境变量是可选的高级方式（优先级更高）。
- GLM 国内端点 `https://open.bigmodel.cn/api/paas/v4` 为默认；用国际版（bigmodel 申请的 Key 通用，z.ai 端点不同）时，在「设置 → AI 服务商 → API Base URL」填 `https://api.z.ai/api/paas/v4`。DeepSeek 端点 `https://api.deepseek.com`（国内直连，一般无需填写），模型 deepseek-chat（对话）/ deepseek-reasoner（推理）。
- **Key 只存在后端 `.env` 中**，前端浏览器永远拿不到，导出数据也不包含。
- 服务商/模型/Base URL 在应用内「设置 → AI 服务商」选择，可随时切换并**测试连接**。
- 使用 OpenAI 兼容转发（第三方中转）时，填写 Base URL 即可。
- 可选环境变量：`PORT`（默认 3000）、`HOST`（默认 0.0.0.0，手机访问用；只想本机用就改 127.0.0.1）、`ALLOWED_ORIGINS`（CORS 白名单，默认 `*`）、`IDLE_TIMEOUT_MS`、`TOTAL_TIMEOUT_MS`。
- 修改 `.env` 后需要重启服务。

### 线上部署：GitHub + Netlify（正式方案，无需自己的服务器）

后端为 **Netlify Functions**（Serverless），与本地 Node 服务器共用同一份核心代码 `server/core.js`（有测试保证行为一致）。Key 存 Netlify 环境变量；可设 `ACCESS_TOKEN` 访问令牌防止公网滥用（前端设置页填写）；每 IP 限流。

`git push` 即自动重新部署；前端发布目录 `public` 由 `tools/build-public.mjs` 构建；`netlify.toml` 已就绪。

**当前架构：前端 GitHub Pages + 后端 Netlify Functions（迁移设置、数据迁移与回滚见 [DEPLOY.md](DEPLOY.md)）。**

> **📱 日常使用请访问（推荐入口）：https://bluciia.github.io/WinchestersTalk/**
> Pages 承担全部静态托管（公开仓库免费、不限量）；Netlify 只保留 `/api/*`（AI 请求中继 + 服务端密钥），
> 以降低 Netlify Credits 消耗。旧 Netlify 域名仍可访问（互为回滚），但**两边浏览器存储互相独立**——
> 切换入口前请先在旧站「设置 → 数据管理 → 导出」，再到 Pages 站导入（详见 DEPLOY.md）。

<details>
<summary>备用：自有服务器部署（VPS/Nginx）</summary>

后端 `node server/server.js`（pm2/systemd 守护），HTTPS 由 Nginx/Caddy 反代终止（SSE 需 `proxy_buffering off`）；前端把 `index.html + src/ + data/ + PWA 资源` 放静态目录，或 `npm run build` 用单文件版。API 地址在设置页或 `WF_API_BASE` 构建注入；`ALLOWED_ORIGINS` 收紧 CORS。

</details>

### PWA 支持（已实现）

- `manifest.webmanifest`：standalone、竖屏、主题色/启动色、PNG 图标（含 maskable）+ apple-touch-icon；
- **Service Worker（sw.js）已上线**：静态资源网络优先 + 缓存回退，API 永不缓存；离线时应用仍可打开，顶部显示离线横幅，发消息明确报错、绝不伪造回复；
- 手机安装：Android Chrome「添加到主屏幕」、iOS Safari 分享 → 添加到主屏幕；
- **正式部署（公网 HTTPS + 手机安装）完整指南见 [DEPLOY.md](DEPLOY.md)**。

### 数据层与 Supabase 云同步预留

所有业务代码（聊天界面、角色系统、记忆系统、消息调度）只通过 **`src/storage/repository.js` 数据访问层**读写持久化数据（有架构测试强制检查，禁止绕过直连 IndexedDB）。当前实现为 IndexedDB。

后续接 Supabase 时：实现同契约的适配器并 `setRepository()` 注入即可，业务层零改动。已预留的设计（见 repository.js 头部注释）：用户数据隔离（RLS）、聊天/记忆/资料/设置全量同步范围、冲突处理（消息 id 幂等、记忆 updatedAt、设置字段级深合并）、离线本地写 + 同步时双向合并。

## 三、功能一览

- **三个聊天窗口**：Winchester Family 群聊 / Sam 私聊 / Dean 私聊，记录独立保存、独立滚动位置，互不串消息。
- **群聊调度器**：谁该回复由内容决定——点名谁谁回、没点名就轮换、不强制两人都说话；兄弟可以互相接话。右上角「🎲 聊聊」让两人自己开话题（不需要你发言）。
- **跨聊天记忆**：私聊和群聊的重要事情沉淀为「家庭共同记忆」，Sam 和 Dean 都能想起，并保留来源（哪段聊天、什么时候、谁相关）与隐私分寸——私聊说的事不会被逐字搬到群聊。
- **记忆管理**：查看/搜索/筛选/手动添加/编辑/删除/置顶，自动提取可在高级设置中调节或关闭。
- **记忆隐私（第二阶段）**：每条记忆分「三人共享 / 仅 Sam 知道 / 仅 Dean 知道」——私聊说的事默认私密，不会漏进群聊或另一位私聊（过滤内建于提示词组装层，有 e2e 保证）；可随时手动改成共享或私密。
- **消息管理（第二阶段）**：点任意消息 → 复制 / 编辑（可连带重新生成）/ 撤回（对 AI 隐藏）/ 删除 / 重新生成 AI 回复。
- **主动聊天（第二阶段）**：设置 → 主动聊天。Sam 和 Dean 条件满足时自己聊几句（自己的事/家务/跟进你提过的事），带频率、安静时段、单次上限、话题冷却与「现在聊一轮」按钮；页面不可见绝不调用。
- **滚动摘要**：历史过长时自动压缩为摘要进入上下文（替代完整历史，控制成本）。
- **人物设定**：`data/characters/*.json` 独立维护，原作向，时间线截止第十二季。
- **用户人设**：资料、关系（女儿/妹妹/家人/朋友/自定义）、五组称呼、三位成员头像（上传/重置）全部可改，留空不虚构。
- **三套皮肤**：Classic iOS（拟物蓝）、Retro Messages（绿气泡）、Minimal（现代灰阶）；换皮肤不影响任何数据；另有背景/气泡/字体自定义接口。
- **数据**：全部存浏览器 IndexedDB，刷新/关机不丢；支持 JSON 导入导出。
- **手机端**：390px 视口无横向溢出，软键盘适配（visualViewport + interactive-widget），触屏优先。

## 四、文件结构

```
winchester-family/
├── index.html                 # 入口页面（开发版）
├── package.json               # 无第三方依赖；scripts: start / build / test
├── build.mjs                  # 单文件打包器 → dist/winchester-family.html
├── start.sh                   # 一键本地启动
├── manifest.webmanifest       # PWA 清单（standalone/图标/主题色）
├── sw.js                      # Service Worker（静态缓存 + 离线，API 永不缓存）
├── icon.svg + icon-*.png      # 应用图标（SVG + 192/512/maskable/apple-touch PNG）
├── DEPLOY.md                  # GitHub+Netlify 部署 + 手机安装 + API 安全说明
├── netlify.toml               # Netlify 配置（publish=public, functions）
├── netlify/functions/api.mjs  # Netlify Function 入口（与本地共用 server/core.js）
├── tools/build-public.mjs     # 生成 public/ 发布目录
├── .env.example               # API Key 配置模板
├── server/                    # Node 后端（零依赖，可独立部署）
│   ├── server.js              # 静态文件 + API 路由 + CORS + 启动日志
│   ├── lib/
│   │   ├── env.js             # .env 加载（Key 只在这里进内存）
│   │   └── http.js            # JSON/SSE 工具、ChatError、超时控制
│   ├── api/
│   │   ├── chat.js            # POST /api/chat：统一流式接口 + 重试
│   │   └── config.js          # GET /api/config、POST /api/config/test
│   └── providers/             # 服务商适配层（新增服务商只需加一个文件）
│       ├── index.js           #   注册表
│       ├── openai.js          #   OpenAI 兼容（含 gpt-5/o 系列参数适配）
│       ├── anthropic.js       #   Claude Messages API
│       ├── gemini.js          #   Gemini streamGenerateContent
│       └── sse.js             #   上游 SSE 解析
├── src/                       # 前端（ES Modules，无构建步骤）
│   ├── app.js                 # 启动流程 + 键盘适配
│   ├── router.js              # hash 路由（零依赖，断开视图↔入口循环）
│   ├── config.js              # API 地址管理（本地/线上/单文件统一）
│   ├── storage/
│   │   ├── repository.js      # ★ 数据访问层（Supabase 适配器注入口）
│   │   └── db.js              # IndexedDB 实现（含内存降级）
│   ├── settings/state.js      # 设置状态（默认值/深合并/持久化）
│   ├── chat/
│   │   ├── canon.js           # 人物资料加载（单文件版读内嵌数据）
│   │   ├── controller.js      # 聊天控制器（发送/流式/落库/事件）
│   │   ├── prompt.js          # 系统提示词组装（人设+关系+记忆+摘要+格式）
│   │   ├── scheduler.js       # 群聊调度（纯函数）
│   │   ├── response.js        # SSE 客户端
│   │   └── parse.js           # 模型输出 JSON 校验/修复（纯函数）
│   ├── memory/
│   │   ├── store.js           # 记忆 CRUD + 检索
│   │   ├── score.js           # 关键词+重要度+时间打分（纯函数）
│   │   ├── extract.js         # 自动记忆提取（轻量二次请求）
│   │   └── summary.js         # 滚动摘要
│   ├── components/            # 界面
│   │   ├── home-view.js       #   聊天列表
│   │   ├── chat-view.js       #   聊天窗口（气泡/流式/输入/表情）
│   │   ├── settings-views.js  #   设置七页
│   │   ├── memory-view.js     #   记忆管理
│   │   ├── emoji.js / ui.js   #   表情数据 / DOM·弹窗·toast·图标
│   ├── dev/selftest.js        # ?selftest=1 浏览器自检
│   └── styles/                # base.css + 三套皮肤（CSS 变量隔离）
├── data/
│   ├── characters/sam.json    # Sam 人设（原作向，截止 S12）
│   ├── characters/dean.json   # Dean 人设
│   └── relationship.json      # 伴侣式搭档/共同养育/聊天节奏/隐私规则/关系类型/默认称呼
└── test/
    ├── run-tests.js           # 架构 + 单元 + 集成测试（npm test）
    ├── browser-test.js        # 浏览器结构测试 + 单文件版验证 + 截图
    ├── browser-e2e.js         # 端到端验收（mock 上游 + 真实控制器全链路）
    └── mock-openai.js         # 测试专用 mock 上游（不属于应用功能）

dist/winchester-family.html   # npm run build 产物（单文件版，不入库）
```

## 五、使用提示

- **第一次聊天**：直接发消息即可。群聊也可以先点「🎲 聊聊」听他们兄弟俩斗嘴。
- **想让他俩记住事**：正常聊天即可，重要的事会自动进入家庭记忆；不确定就去「🧠 家庭记忆」看，那里也能手动添加和置顶。
- **保密**：明确说「别告诉 Dean」——Sam 会守住（隐私规则写进了提示词）。
- **省钱**：上下文条数、记忆条数、生成长度都在「设置 → 高级」可调；打开聊天窗口不会触发任何 API 请求。
- **换皮肤**：设置 → 外观与皮肤，随时切换，数据不动。

## 六、测试

```bash
npm test                     # 63 项：架构约束 + 单元 + 集成（含 CORS/重试/安全/智谱/网页填 Key）
node test/browser-test.js    # 22 项：浏览器结构 + 皮肤 + 单文件版 + Key 保存 UI
node test/browser-e2e.js     # 12 项：端到端验收（真实控制器全链路）
```

详细结果见 `TEST_REPORT.md`。

## 七、常见问题

- **发送后报「API Key 未配置」**：`.env` 没填对应服务商的 Key，或改完没重启 `npm start`。
- **模型输出格式错误**：群聊要求 JSON，模型偶尔不听话——系统会自动重试修复一次，仍失败则显示错误气泡，点「重试」即可，不会崩溃。
- **手机上键盘遮挡输入框**：安卓 Chrome 自动适配；个别浏览器若仍有问题，把「设置 → 高级 → 请求超时」旁边不管用的话反馈即可（这是个已知的兼容面）。
- **数据在哪**：全在浏览器 IndexedDB（本机）。清理浏览器数据会删掉它，记得用「设置 → 数据管理」导出备份。
