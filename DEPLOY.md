# 部署指南：GitHub Pages（前端）+ Netlify（API 后端）

> **当前架构（2026-12-28 起）**：前端 = GitHub Pages（公开仓库，Actions 自动构建部署）；
> 后端 = Netlify Functions（保留原有站点，仅作 API）。Netlify 原站同时保留为回滚入口。
>
> **✅ 2026-12-29 E2 迁移验证通过（线上实测）**：
> - 日常访问入口（推荐）：**https://bluciia.github.io/WinchestersTalk/**
> - API（Netlify 保留职责，仅 /api/*）：**https://winchesterstalk.netlify.app**
> - 已验证：CORS 预检与响应均放行 `https://bluciia.github.io`（ACCESS_TOKEN 鉴权下 401 正常）；
>   子路径下 manifest/SW/IndexedDB/模块加载全部正常（线上无头浏览器 10/10 冒烟）；
>   前端无硬编码域名；Key 与令牌不出现在任何公开构建产物中。
> - Netlify 静态站点原样保留：旧域名可访问、可回滚，但其浏览器存储与新域名互相独立。

## ⚡ Pages 迁移一次性设置

1. **仓库 Settings → Secrets and variables → Actions** 添加 Secret：
   - `API_BASE` = 你的 Netlify 站点地址（如 `https://winchester-api.netlify.app`，公开信息）
   - ⚠️ **绝不要**把 `ACCESS_TOKEN` 放进 Actions——令牌只属于 Netlify 环境变量和用户浏览器
2. **仓库 Settings → Pages → Source 选「GitHub Actions」**
3. push 到 main → Actions 自动构建（`tools/build-public.mjs` + API 地址注入）并部署
4. **Netlify 环境变量确认**（Site configuration → Environment variables）：
   - `ACCESS_TOKEN`（必须——仓库公开后这是防滥用的唯一闸门）
   - `ALLOWED_ORIGINS` = Pages 域名（本项目实测值：`https://bluciia.github.io`；多个用逗号分隔，可同时保留 Netlify 域名）
   - AI 服务商 Key（ZHIPU_API_KEY 等）
   - 改完点 Deploys → Trigger deploy
5. 手机打开 Pages 网址 → 设置页「访问令牌」填 ACCESS_TOKEN → 测试连接

## 📦 旧数据迁移（IndexedDB 与域名绑定）

新域名 = 新的浏览器存储空间，旧聊天记录不会自动跟来：
1. 旧站（Netlify 域名）→ 设置 → 数据管理 → **导出 JSON**
2. 新站（Pages 域名）→ 设置 → 数据管理 → **导入 JSON**（消息/记忆含可见范围/设置全部恢复，已实测）

## 🔄 回滚方式

Netlify 原站完全未动，随时可继续用旧域名访问（数据也还在旧域名的浏览器存储里）。
如需彻底回滚 Pages：仓库 Settings → Pages → Source 改回 None，或 revert 推送工作流的提交。

---

# （历史）GitHub + Netlify 单站部署指南

架构：**GitHub 私有仓库 → Netlify 自动构建部署 → 手机浏览器 / 添加到主屏幕使用**。
后端是 Netlify Functions（Serverless），没有需要维护的常驻服务器；AI Key 只存在 Netlify 环境变量里，永远不会进入前端代码或 Git 仓库。

---

## 一、上传到 GitHub（一次性）

```bash
cd winchester-family
git init
git add .
git commit -m "Winchester Family"
# 在 GitHub 网页上新建一个 **Private** 仓库（推荐私有），然后：
git remote add origin https://github.com/你的用户名/你的仓库名.git
git push -u origin main
```

已在 `.gitignore` 里排除、**不会**进入仓库的东西：
- `.env`（本地 Key）、`server/config.local.json`（网页保存的 Key）
- `dist/`、`public/`（构建产物，Netlify 会自己构建）
- 你的聊天记录（存在你自己手机的浏览器 IndexedDB 里，与仓库无关）

## 二、Netlify 部署（一次性，约 5 分钟）

1. 打开 [app.netlify.com](https://app.netlify.com) → **Add new site → Import an existing project** → 授权 GitHub → 选中你的私有仓库
2. 构建设置会自动读取 `netlify.toml`（发布目录 `public`、Functions 目录 `netlify/functions`、构建命令 `node tools/build-public.mjs`），**不用改任何东西**，点 Deploy
3. 等待部署完成，得到 `https://随机名.netlify.app` 网址（可在 Site settings 改名，或绑自己的域名——Netlify 自动配 HTTPS）

之后**每次 `git push`，Netlify 自动重新部署**，无需任何手动操作。

## 三、配置环境变量（Site configuration → Environment variables）

| 变量 | 必填 | 说明 |
|---|---|---|
| `ZHIPU_API_KEY` | 二选一 | 智谱 Key（open.bigmodel.cn 获取） |
| `DEEPSEEK_API_KEY` | 二选一 | DeepSeek Key（platform.deepseek.com 获取） |
| `ACCESS_TOKEN` | **强烈建议** | **接口访问令牌**：设置后所有 `/api/*` 都要求携带，防止别人用你的网址白嫖你的 Key。自己定一串随机字符（如 `openssl rand -hex 16`） |
| `RATE_LIMIT_CHAT_PER_MIN` | 可选 | 聊天接口限流，默认 30 次/分钟 |
| `RATE_LIMIT_MISC_PER_MIN` | 可选 | 其他接口限流，默认 120 次/分钟 |
| `ALLOWED_ORIGINS` | 可选 | CORS 白名单，默认 `*`（有 ACCESS_TOKEN 时可不设） |

改完环境变量需要 **Deploy → Trigger deploy** 一次才生效。

**关于在网页里保存 Key**：Netlify 的 Functions 文件系统是只读的，网页保存的 Key 只在实例存活期内有效（界面会明确提示）。**正式使用请把 Key 配到环境变量**，网页保存仅作临时验证。

## 四、手机上使用

1. 手机浏览器打开你的 Netlify 网址
2. **设置 → AI 服务商**：
   - 「访问令牌」填你设的 `ACCESS_TOKEN`（没设就留空）
   - 服务器地址留空（同域部署，自动找到 Functions）
3. 测试连接 ✓ → 开聊
4. **添加到主屏幕**（PWA）：
   - Android Chrome：菜单 ⋮ → **安装应用 / 添加到主屏幕**
   - iOS Safari：分享按钮 → **添加到主屏幕**
   - 点图标 = 独立窗口启动，无地址栏

> iOS 注意：一直从主屏幕图标进入（Safari 和主屏 App 存储独立）；卸载会清数据，定期用 设置 → 数据管理 导出 JSON 备份。

## 五、API 安全说明

- **Key 安全**：Key 只存在 Netlify 环境变量（服务端），前端代码、Git 仓库、浏览器均不包含；`/api/config` 只返回「已配置/未配置」布尔值，任何接口都不会回显 Key。
- **访问认证**：设置 `ACCESS_TOKEN` 后，前端所有 API 请求自动携带 `X-Access-Token` 头；令牌错误一律 401。不设置则任何人可用（仅建议本地 `npm start` 时这样做）。
- **限流**：每 IP 聊天 30 次/分钟、其他 120 次/分钟（可调）。Functions 多实例下限流是尽力而为，重要场合请在 `ACCESS_TOKEN` 之上再叠 [Netlify 侧的 WAF/限流](https://docs.netlify.com/rate-limits/)。
- **传输**：全程 HTTPS（Netlify 自动）。
- **隐私**：聊天记录只在你的设备（IndexedDB），不上传 GitHub、不写入静态文件。

## 六、本地开发与测试（可选）

```bash
./start.sh        # 本地跑同一份代码（server/server.js 与 Netlify Functions 共用 server/core.js）
npm test          # 86 项：架构 + 单元 + 集成 + Functions 处理器直测 + 鉴权限流
node test/browser-test.js   # 38 项浏览器测试（含 PWA / 离线）
node test/browser-e2e.js    # 12 项端到端验收
```

本地与线上行为一致：同一份核心代码（`server/core.js`），有集成测试保证两端路由/错误/流式一致。

## 七、部署后验收清单

- [ ] 手机浏览器打开网址，聊天界面完整、无横向滚动
- [ ] 设置里填访问令牌后，后端状态条变绿（✓ 后端已连接）
- [ ] 发消息能收到 Sam/Dean 回复（Key 配置正确）
- [ ] 添加到主屏幕，图标正确、独立窗口启动
- [ ] 软键盘弹出时输入框可见
- [ ] 杀掉重进，聊天记录还在
- [ ] 飞行模式：页面能打开（SW 缓存）、有离线横幅、发消息明确报错
- [ ] 电脑浏览器访问正常（桌面居中布局）

## 八、本地单文件版（与 Netlify 部署无关的备用形态）

`npm run build` 生成 `dist/winchester-family.html`（单文件、无完整 PWA），可放任意静态主机，
在设置里填「服务器地址」指向你的 Netlify 网址即可复用同一个后端。
