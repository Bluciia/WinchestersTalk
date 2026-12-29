// 单文件打包器：把前端（ES Modules + CSS + 人物数据）内联为一个独立 HTML。
// 输出：dist/winchester-family.html
// 用法：npm run build   （可选 WF_API_BASE=https://api.example.com npm run build 预置后端地址）
//
// 实现说明：项目代码风格受控（具名 import / 声明式 export，无 default 导出），
// 打包器按模块注册表（CommonJS 风格 factory）拼接，并禁止循环依赖。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const ENTRY = 'src/app.js';
const OUT_DIR = path.join(ROOT, 'dist');
const OUT_FILE = path.join(OUT_DIR, 'winchester-family.html');

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------- 1. 收集模块 ----------
const modules = new Map(); // id -> { code, deps: [{id, names, dyn}] }

function resolveSpec(fromId, spec) {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromId), spec));
}

function addModule(id) {
  if (modules.has(id)) return;
  let code = read(id);
  const deps = [];

  // 动态 import('...') → __require('...')（注册表同步取模块，await 兼容）
  code = code.replace(/import\((['"])([^'"]+)\1\)/g, (_m, _q, spec) => {
    const dep = resolveSpec(id, spec);
    deps.push({ id: dep, dyn: true });
    return `__require(${JSON.stringify(dep)})`;
  });

  // 静态 import { a, b as c } from '...'（别名转成解构语法 c: b）
  code = code.replace(/^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?\s*$/gm, (_m, names, spec) => {
    const destructured = names.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        // import { a as b } → const { a: b }（导出名 a 绑定到本地名 b）
        const m = s.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
        return m ? `${m[1]}: ${m[2]}` : s;
      });
    deps.push({ id: resolveSpec(id, spec), names: destructured });
    return '';
  });

  // 命名空间 import * as X from '...'
  code = code.replace(/^import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"];?\s*$/gm, (_m, name, spec) => {
    deps.push({ id: resolveSpec(id, spec), names: [], ns: name });
    return '';
  });

  if (/^\s*import\s/m.test(code)) throw new Error(`${id}：存在打包器不支持的 import 形式（仅支持具名导入）`);
  if (/^\s*export\s+default/m.test(code)) throw new Error(`${id}：不支持 export default`);
  if (/^\s*export\s*\{/m.test(code)) throw new Error(`${id}：不支持 export { } 列表`);

  // export 声明 → 普通声明，收集导出名
  const exportNames = [];
  code = code.replace(/^export\s+(async\s+function|function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm, (_m, kw, name) => {
    exportNames.push(name);
    return `${kw} ${name}`;
  });

  modules.set(id, { code, deps, exportNames });

  for (const d of deps) addModule(d.id);
}

addModule(ENTRY);

// ---------- 2. 循环依赖检测 ----------
function detectCycles() {
  const state = new Map(); // id -> 0 visiting | 1 done
  const stack = [];
  function visit(id) {
    if (state.get(id) === 1) return;
    if (state.get(id) === 0) {
      throw new Error(`检测到循环依赖：${[...stack.slice(stack.indexOf(id)), id].join(' → ')}
请把共享逻辑抽到独立模块（如 src/router.js 的做法）。`);
    }
    state.set(id, 0);
    stack.push(id);
    for (const d of modules.get(id).deps) visit(d.id);
    stack.pop();
    state.set(id, 1);
  }
  for (const id of modules.keys()) visit(id);
}
detectCycles();

// ---------- 3. 生成模块代码 ----------
const parts = [];
parts.push(`
const __modules = {};
const __cache = {};
function register(id, factory) { __modules[id] = factory; }
function __require(id) {
  if (__cache[id]) return __cache[id].exports;
  const factory = __modules[id];
  if (!factory) throw new Error('模块不存在: ' + id);
  const module = { exports: {} };
  __cache[id] = module;
  factory(module.exports, __require);
  return module.exports;
}
`);

for (const [id, m] of modules) {
  const requireLines = m.deps
    .filter((d) => !d.dyn && (d.names.length || d.ns))
    .map((d) => d.ns
      ? `const ${d.ns} = __require(${JSON.stringify(d.id)});`
      : `const { ${d.names.join(', ')} } = __require(${JSON.stringify(d.id)});`)
    .join('\n');
  parts.push(`
register(${JSON.stringify(id)}, function (exports, __require) {
${requireLines}
${m.code}
Object.assign(exports, { ${m.exportNames.join(', ')} });
});
`);
}

// 执行入口模块（相当于浏览器加载 ESM 入口）
parts.push(`\n__require(${JSON.stringify(ENTRY)});\n`);

const bundle = parts.join('\n').replace(/<\/script/gi, '<\\/script');

// ---------- 4. 内嵌资源 ----------
const css = [
  'src/styles/base.css',
  'src/styles/skin-classic-ios.css',
  'src/styles/skin-retro.css',
  'src/styles/skin-minimal.css',
  'src/styles/skin-wechat.css',
].map(read).join('\n');

const canon = {
  sam: JSON.parse(read('data/characters/sam.json')),
  dean: JSON.parse(read('data/characters/dean.json')),
  relationship: JSON.parse(read('data/relationship.json')),
};

const injectedApiBase = (process.env.WF_API_BASE || '').replace(/['"\\<>]/g, '');
const buildInfo = {
  builtAt: new Date().toISOString(),
  entry: ENTRY,
  modules: modules.size,
};

// ---------- 5. 组装 HTML ----------
let html = read('index.html');
html = html.replace(/<link rel="stylesheet" href="[^"]+"\s*\/?>\s*/g, '');
html = html.replace(/<script type="module" src="[^"]+"><\/script>/, () =>
  `<script>
window.__WF_CANON__ = ${JSON.stringify(canon)};
window.__WF_BUILD__ = ${JSON.stringify(buildInfo)};
${injectedApiBase ? `window.__WF_API_BASE__ = ${JSON.stringify(injectedApiBase)};` : ''}
</script>
<style>
${css}
</style>
<script type="module">
${bundle}
</script>`);

html = `<!-- Winchester Family 单文件版 | 构建时间 ${buildInfo.builtAt} | ${modules.size} 个模块 -->
${html}`;

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, html);
const size = (fs.statSync(OUT_FILE).size / 1024).toFixed(1);
console.log(`✅ 已生成 dist/winchester-family.html（${size} KB，${modules.size} 个模块）`);
if (!injectedApiBase) {
  console.log('   提示：部署到与后端不同的域名时，在应用「设置 → AI 服务商 → 服务器地址」填写后端地址；');
  console.log('   或构建时预置：WF_API_BASE=https://api.example.com npm run build');
}
