/**
 * 依赖/导出面一致性门禁。
 *
 * 背景：三端共用仓库根的**唯一** Cargo workspace（物理内核 `websurf-phys` 在共享
 * `src/`，viewer 只依赖 `websurf-wasm-core`）；wasm 导出面因 feature 差异天然不同。
 * 没有机械门禁时，这些差异会静默漂移。本脚本把「允许的
 * 差异」写成显式白名单：
 *   - Cargo workspace 收口：仓库只有根 `Cargo.toml`/`Cargo.lock`（唯一 `target/`）；三端
 *     `apps/<app>/Cargo.toml` 与 `Cargo.lock` 不得复生（各端再声明 [workspace] 会退回 4 套锁 +
 *     4 套 target/，同一批依赖重复编译）；根 `[workspace] members` 必须正好是 6 个（3 个共享
 *     crate + 三端 wasm crate）；
 *   - 物理内核：debug/game 的 crates/wasm/Cargo.toml 必须把 `../../../../src` 接进依赖图——
 *     直接 path 依赖 `websurf-phys`，或经共享 `src/wasm-bindings` crate 的 `phys` feature 间接依赖
 *     （两条路都必须落回同一路径）；
 *     viewer 必须不含 websurf-phys 且不得启用 bindings 的 phys feature；根锁里
 *     `websurf-viewer-wasm` 的依赖表也不得出现 websurf-phys；
 *   - 共享核心 crate：wasm-bindgen/serde/serde_json/js-sys 在唯一根锁内各自只有一个版本
 *     （单源；同名多版本会让三端跑不同工具链，体积/导出面随之漂移）；
 *   - wasm 导出面：期望集由 `src/wasm-bindings` 源码 + 三端 `crates/wasm/Cargo.toml` 的
 *     bindings features **推导**（不手写导出名白名单）：
 *       ① 每端 derived ⊆ actual（golden 逐名，源码声明了但 pkg 没有 = FAIL）；
 *       ② game ⊆ debug（game 独有必须为空）；
 *       ③ debug-only：features 推导差集必须逐名命中（缺一即 FAIL）；推导外多出的导出必须在
 *          DEP_GRAPH_EXPORTS 登记。登记项是**可选**的：出现必须已登记，消失不报错
 *          （依赖图偶然带出的 wasm-bindgen 导出不是契约，其存留随链接 GC 变化）；
 *          physworld_* 由 ⑤ 单独判；
 *       ④ viewer-only：同 ③ 语义；
 *       ⑤ 物理导出（physworld_* 与 PhysWorld）debug/game 一致、viewer 为 0；
 *       ⑥ `.wasm` 体积预算：上界预算 + 最小非空下限（防 feature 泄漏把工具链塞进产品端，
 *          也不惩罚正常的代码瘦身与优化）。
 *   - wasm 字符串契约：三端 wasm 必须含 vbsp_* 6 个注入键 + take_mosaic_manifest/setVmtFallback/
 *     export_entity_io（抓 viewer pkg 漂移）。
 *
 * 缺失口径：Cargo.lock/Cargo.toml 是**入库源码**（源码类门禁没有「无产物」场景），缺失即 FAIL；
 * 仅 `apps/<app>/pkg` 属于构建产物：全缺 ⇒ 打印 SKIP 并 exit 0（CI 未构建 wasm 的 job），部分缺失
 * ⇒ FAIL（存在而判据无法计算）。
 *
 * 用法：`node src/scripts/check-lock-consistency.mjs [--root <dir>]`
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const ROOT = arg('--root', process.cwd());
const APPS = ['debug', 'game', 'viewer'];

const violations = [];
const skips = [];
const fail = (m) => violations.push(m);
const skip = (m) => skips.push(m);

// ── 1) Cargo workspace / 锁文件收口（唯一根 Cargo.toml/Cargo.lock） ────────
/** 根 workspace 成员（相对仓库根，正斜杠）。改成员 = 改架构契约，必须同步本表。 */
const EXPECTED_MEMBERS = [
  'src', // websurf-phys
  'src/wasm-core', // websurf-wasm-core
  'src/wasm-bindings', // websurf-wasm-bindings
  'apps/debug/crates/wasm', // websurf-debug-wasm
  'apps/game/crates/wasm', // websurf-game-wasm
  'apps/viewer/crates/wasm', // websurf-viewer-wasm
];
/** 三端 wasm crate 在根锁里的包名（同一 workspace 不允许同名包）。 */
const WASM_PACKAGES = { debug: 'websurf-debug-wasm', game: 'websurf-game-wasm', viewer: 'websurf-viewer-wasm' };
/** 必须在唯一根锁内单源的共享核心 crate（多版本 = 三端工具链/依赖不一致）。 */
const CORE_CRATES = ['wasm-bindgen', 'serde', 'serde_json', 'js-sys'];
/** 必须 path 依赖共享物理 crate 的 Cargo.toml。 */
const PHYS_PATH_DEP = 'websurf-phys';

/** 解析锁文件：保留每个包的 name/version/依赖名（同名多版本不被折叠）。 */
function parseLock(file) {
  const text = readFileSync(file, 'utf8');
  const pkgs = [];
  for (const block of text.split('[[package]]').slice(1)) {
    const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
    const version = /^\s*version\s*=\s*"([^"]+)"/m.exec(block);
    if (!name || !version) continue;
    const depBlock = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(block);
    // 同名多版本时锁里写作 "name version"，只取包名
    const deps = depBlock ? [...depBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1].split(' ')[0]) : [];
    pkgs.push({ name: name[1], version: version[1], deps: new Set(deps) });
  }
  return pkgs;
}

const rootManifest = join(ROOT, 'Cargo.toml');
const rootLock = join(ROOT, 'Cargo.lock');

// 1.1 唯一 workspace 根：三端不得复生独立 workspace / 独立锁
if (!existsSync(rootManifest)) fail('根 Cargo.toml 不存在（单根 Cargo workspace 是仓库架构约定）');
for (const app of APPS) {
  if (existsSync(join(ROOT, 'apps', app, 'Cargo.toml'))) {
    fail(`apps/${app}/Cargo.toml 复生：三端 wasm crate 是根 workspace 成员，各端不得再声明独立 [workspace]（会退回 4 套 Cargo.lock + 4 套 target/）`);
  }
  if (existsSync(join(ROOT, 'apps', app, 'Cargo.lock'))) {
    fail(`apps/${app}/Cargo.lock 复生：仓库只有根 Cargo.lock（各端目录出现锁文件 = 又跑了独立 workspace 构建）`);
  }
}

// 1.2 根 members 与收口契约一致（6 个：3 共享 crate + 3 端 wasm crate）
if (existsSync(rootManifest)) {
  const manifestCode = readFileSync(rootManifest, 'utf8').replace(/#[^\n]*/g, '');
  const membersBlock = /^\s*members\s*=\s*\[([\s\S]*?)\]/m.exec(manifestCode);
  const members = membersBlock ? [...membersBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1].replace(/\\/g, '/')) : [];
  const missing = EXPECTED_MEMBERS.filter((m) => !members.includes(m));
  const extra = members.filter((m) => !EXPECTED_MEMBERS.includes(m));
  if (members.length === 0) {
    fail('根 Cargo.toml 缺少 [workspace] members');
  } else if (missing.length || extra.length) {
    fail(`根 Cargo.toml members 与收口契约不一致：缺 ${missing.join(',') || '(none)'}；多 ${extra.join(',') || '(none)'}（期望 ${EXPECTED_MEMBERS.length} 个：${EXPECTED_MEMBERS.join(' ')}）`);
  }
}

// 1.3 唯一根锁：三端 wasm 包在册、核心 crate 单源、viewer 依赖表不含物理
if (!existsSync(rootLock)) {
  // 锁文件入库；缺失说明仓库被裁剪/门禁被绕过 ⇒ 不能当成功
  fail('根 Cargo.lock 不存在（源码类门禁：唯一根锁入库，缺失即 FAIL 而非 SKIP）');
} else {
  const pkgs = parseLock(rootLock);
  const byName = new Map();
  for (const p of pkgs) {
    if (!byName.has(p.name)) byName.set(p.name, []);
    byName.get(p.name).push(p.version);
  }
  // 三个 wasm crate 必须在唯一根锁里（收口生效的直接证据）
  for (const app of APPS) {
    if (!byName.has(WASM_PACKAGES[app])) {
      fail(`根 Cargo.lock 缺 wasm crate ${WASM_PACKAGES[app]}（apps/${app}/crates/wasm 未收进根 workspace？）`);
    }
  }
  // 已废弃的共用包名 websurf-wasm 不得复生（同一 workspace 不允许同名包）
  if (byName.has('websurf-wasm')) {
    fail('根 Cargo.lock 仍含 websurf-wasm（旧 debug/game 同名包；两个同名成员无法共存于一个 workspace）');
  }
  if (!byName.has(PHYS_PATH_DEP)) {
    fail(`根 Cargo.lock 不含 ${PHYS_PATH_DEP}（物理内核未接入：debug/game 的 phys feature 断链）`);
  }
  // 共享核心 crate 单源：唯一根锁内恰好一个版本
  const coreVersions = {};
  for (const crate of CORE_CRATES) {
    const versions = [...new Set(byName.get(crate) ?? [])];
    coreVersions[crate] = versions.length ? versions.join('+') : '(absent)';
    if (versions.length === 0) fail(`根 Cargo.lock 缺共享核心 crate ${crate}`);
    else if (versions.length > 1) fail(`共享核心 crate ${crate} 在根 Cargo.lock 出现多版本（${versions.join(', ')}）：三端必须跑同一套工具链`);
  }
  // 单根锁是 feature 并集，故这里判「viewer wasm 包的依赖表」本身；feature 层由下面的 Cargo.toml 检查兜底
  const viewerPkg = pkgs.find((p) => p.name === WASM_PACKAGES.viewer);
  if (viewerPkg && viewerPkg.deps.has(PHYS_PATH_DEP)) {
    fail(`根 Cargo.lock 的 ${WASM_PACKAGES.viewer} 依赖表含 ${PHYS_PATH_DEP}（viewer 无物理是架构约定）`);
  }
  console.log(`[lock] 唯一根 Cargo.lock：${pkgs.length} 包；核心 crate 单源 ` +
    CORE_CRATES.map((c) => `${c}=${coreVersions[c]}`).join(' ') +
    `；根 members 契约 ${EXPECTED_MEMBERS.length} 个（含三端 wasm：${APPS.map((a) => WASM_PACKAGES[a]).join(' / ')}）`);
}

// Cargo.toml 路径依赖（比 lock 更直接：确认物理内核确实接进依赖图）
// 两条合法路径：① app crate 直接 path 依赖 `../../../../src`；② 经共享
// `src/wasm-bindings` 的 `phys` feature 间接依赖。两者都必须落回同一路径，且②还要求
// bindings crate 自身把 `websurf-phys`（path=".."）接在 phys feature 上，避免断链。
const BINDINGS_TOML = join(ROOT, 'src', 'wasm-bindings', 'Cargo.toml');
const bindingsTomlText = existsSync(BINDINGS_TOML) ? readFileSync(BINDINGS_TOML, 'utf8') : '';
const bindingsPhysDep = new RegExp(`${PHYS_PATH_DEP}\\s*=\\s*\\{[^}]*path\\s*=\\s*"\\.\\."`).test(bindingsTomlText);
const bindingsPhysFeature = /^\s*phys\s*=\s*\[[^\]]*dep:websurf-phys/m.test(bindingsTomlText);
for (const app of ['debug', 'game']) {
  const p = join(ROOT, 'apps', app, 'crates', 'wasm', 'Cargo.toml');
  if (!existsSync(p)) { fail(`apps/${app}/crates/wasm/Cargo.toml 不存在`); continue; }
  const text = readFileSync(p, 'utf8');
  const direct = new RegExp(`${PHYS_PATH_DEP}\\s*=\\s*\\{[^}]*path\\s*=\\s*"\\.\\./\\.\\./\\.\\./\\.\\./src"`).test(text);
  const viaBindings = /websurf-wasm-bindings\s*=\s*\{[^}]*path\s*=\s*"\.\.\/\.\.\/\.\.\/\.\.\/src\/wasm-bindings"[^}]*features\s*=\s*\[[^\]]*"phys"/s.test(text);
  if (!direct && !viaBindings) {
    fail(`apps/${app}/crates/wasm/Cargo.toml 既未 path 依赖 ../../../../src（${PHYS_PATH_DEP}），也未经 ../../../../src/wasm-bindings 的 phys feature 接入物理内核`);
  }
  if (viaBindings && !(bindingsPhysDep && bindingsPhysFeature)) {
    fail(`src/wasm-bindings/Cargo.toml 未把 ${PHYS_PATH_DEP}（path=".."）接到 phys feature；apps/${app} 的间接依赖断链`);
  }
}
const viewerToml = join(ROOT, 'apps', 'viewer', 'crates', 'wasm', 'Cargo.toml');
if (existsSync(viewerToml)) {
  // TOML 注释里可能声明「不含 websurf-phys」（设计说明），必须剥注释后判依赖行。
  const tomlCode = readFileSync(viewerToml, 'utf8').replace(/#[^\n]*/g, '');
  if (new RegExp(`^\\s*${PHYS_PATH_DEP}\\s*=`, 'm').test(tomlCode)) {
    fail('apps/viewer/crates/wasm/Cargo.toml 依赖 websurf-phys（viewer 无物理是架构约定）');
  }
  if (/websurf-wasm-bindings\s*=\s*\{[^}]*features\s*=\s*\[[^\]]*"phys"/s.test(tomlCode)) {
    fail('apps/viewer/crates/wasm/Cargo.toml 启用了 bindings 的 phys feature（viewer 无物理是架构约定）');
  }
}

// ── 2) pkg 导出面 + wasm 字符串契约 ─────────────────────────────────────────
// 期望导出面从 bindings 源码按 feature 推导（不手写导出名白名单）：
//   feature → 源文件（feature 启用时 wasm-bindgen 会导出其中的标注项）
//   feature 闭包与 src/wasm-bindings/Cargo.toml 保持一致（glb-lite→glb→core 等）
//   解析规则：`#[wasm_bindgen] impl BspProcessor { pub fn foo }` → bspprocessor_<js_name|foo>；
//            `#[wasm_bindgen(js_name = X)] pub fn bar` → X；其余 `#[wasm_bindgen] pub fn f` → f。
//   `physworld_*` 不走这条推导：它们的唯一闸门是 websurf-phys 的 `phys-debug` feature
//   （12 个仅 debug 的导出），名字只出现在 pkg 的 .d.ts 里，由下面 ⑤ 的白名单逐名精确判
//   （③ 因此跳过 `physworld_*`，不是豁免）。
const BINDINGS_SRC = join(ROOT, 'src', 'wasm-bindings', 'src');
const FEATURE_MODULES = {
  core: ['bsp/common.rs', 'texture.rs'],
  glb: ['bsp/glb.rs'],
  // glb / glb-lite / viewer-export 的 GLB 绑定都在 bsp/glb.rs，三个 feature 共用同一文件，
  // 块级 `#[cfg(feature = …)]` 由 deriveExports 求值过滤。
  'glb-lite': ['bsp/glb.rs'],
  'debug-tools': ['bsp/debug_tools.rs'],
  'viewer-export': ['bsp/glb.rs'],
};
const FEATURE_CLOSURE = {
  core: [],
  phys: ['core'],
  glb: ['core'],
  'glb-lite': ['glb'],
  'debug-tools': ['core', 'phys'],
  'viewer-export': ['core'],
};
/** 依赖图（非 bindings 源码）带进 wasm 的导出，必须单列登记并附来源说明。
 *  ChromaSampling = v_frame（rav1e 依赖链）在 wasm32 上的 `#[wasm_bindgen]` 枚举；
 *  当前只有 debug 的依赖图保留它（game/viewer 无），prod 端不应新增此类项。
 *  语义：可选登记——出现必须已登记，消失不报错（wasm-bindgen 0.2.128 的
 *  `__wasm_bindgen_unstable` 描述符没有 `#[used]`，存留是链接 GC 的副作用，随 workspace
 *  布局 / -C metadata 哈希变化，不是稳定契约）。features 推导差集不享受此豁免。 */
const DEP_GRAPH_EXPORTS = { debug: ['ChromaSampling', '__wbindgen_start'], game: [], viewer: [] };
/** `.wasm` 体积上界预算（字节；`-Oz` 干净构建实测 + ~5% 余量）与最小非空下限。 */
const WASM_SIZE_BUDGET = { debug: 3_750_000, game: 3_600_000, viewer: 3_200_000 };
const WASM_SIZE_MIN = 500_000;
/** wasm-bindgen 生成的固定脚手架导出（三端等价，随 --target web 总会产出）。 */
const WASM_SCAFFOLD = ['BspProcessor', 'InitInput', 'InitOutput', 'SyncInitInput', 'initSync'];

/** 读取三端 crates/wasm/Cargo.toml 里 websurf-wasm-bindings 的 features 列表。 */
function parseBindingsFeatures(app) {
  const p = join(ROOT, 'apps', app, 'crates', 'wasm', 'Cargo.toml');
  if (!existsSync(p)) { fail(`apps/${app}/crates/wasm/Cargo.toml 不存在（features 推导无法计算）`); return []; }
  const code = readFileSync(p, 'utf8').replace(/#[^\n]*/g, '');
  const dep = /websurf-wasm-bindings\s*=\s*\{([^}]*)\}/s.exec(code);
  if (!dep) { fail(`apps/${app}/crates/wasm/Cargo.toml 未依赖 websurf-wasm-bindings（导出面判据无法计算）`); return []; }
  const got = /features\s*=\s*\[([^\]]*)\]/.exec(dep[1]);
  return got ? [...got[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
}

/** feature 名闭包展开（不认识的 feature 名 = 拼写漂移，直接 FAIL）。 */
function expandFeatures(names, app) {
  const out = new Set();
  const visit = (n) => {
    if (out.has(n)) return;
    if (!(n in FEATURE_CLOSURE)) { fail(`apps/${app} 引用了未登记 feature "${n}"（先更新 FEATURE_CLOSURE）`); return; }
    out.add(n);
    for (const d of FEATURE_CLOSURE[n]) visit(d);
  };
  for (const n of names) visit(n);
  return out;
}

/** 掩码 Rust 注释/字符串/字符字面量（保留换行与标识符），供括号匹配使用。 */
function maskRust(text) {
  const out = text.split('');
  const blank = (from, to) => { for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') { const j = text.indexOf('\n', i); const stop = j < 0 ? text.length : j; blank(i, stop); i = stop; continue; }
    if (c === '/' && d === '*') { const j = text.indexOf('*/', i + 2); const stop = j < 0 ? text.length : j + 2; blank(i, stop); i = stop; continue; }
    if (c === 'r' && (d === '"') && !/[\w]/.test(text[i - 1] ?? '')) {
      // 原始字符串 r"..." / r#"..."#（至多两个 #）
      const m = /^r(#*)"/.exec(text.slice(i, i + 5));
      if (m) { const hashes = m[1]; const close = '"' + hashes; const j = text.indexOf(close, i + m[0].length); const stop = j < 0 ? text.length : j + close.length; blank(i, stop); i = stop; continue; }
    }
    if (c === '"') {
      let j = i + 1;
      while (j < text.length) { if (text[j] === '\\') { j += 2; continue; } if (text[j] === '"') { j++; break; } j++; }
      blank(i, j); i = j; continue;
    }
    if (c === "'") {
      const life = /^'[A-Za-z_][\w]*/.exec(text.slice(i));
      if (life) { i += life[0].length; continue; } // 生命周期/标签，保留
      let j = i + 1;
      while (j < text.length) { if (text[j] === '\\') { j += 2; continue; } if (text[j] === "'") { j++; break; } j++; }
      blank(i, j); i = j; continue;
    }
    i++;
  }
  return out.join('');
}

function matchBrace(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth++;
    else if (masked[i] === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** 按顶层逗号切分 cfg 参数（支持嵌套 any/all/not）。 */
function splitCfgArgs(inner) {
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) { out.push(inner.slice(start, i)); start = i + 1; }
  }
  out.push(inner.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 求值 `#[cfg(...)]` 的谓词（只覆盖本项目用到的 feature/any/all/not 子集；未知谓词保守放行）。 */
function evalCfgExpr(expr, features) {
  const t = expr.trim();
  let m;
  if ((m = /^feature\s*=\s*"([^"]+)"$/.exec(t)) !== null) return features.has(m[1]);
  if ((m = /^any\s*\(([\s\S]*)\)$/.exec(t)) !== null) return splitCfgArgs(m[1]).some((e) => evalCfgExpr(e, features));
  if ((m = /^all\s*\(([\s\S]*)\)$/.exec(t)) !== null) return splitCfgArgs(m[1]).every((e) => evalCfgExpr(e, features));
  if ((m = /^not\s*\(([\s\S]*)\)$/.exec(t)) !== null) return !evalCfgExpr(m[1], features);
  return true; // target_arch/test 等：本项目未用于导出面分块，保守放行
}

/** 从 bindings 源码推导某 feature 集应导出的 wasm 名（不含脚手架与 physworld_*）。 */
function deriveExports(features, app) {
  const names = new Set();
  const files = new Set();
  for (const f of features) for (const rel of FEATURE_MODULES[f] ?? []) files.add(rel);
  for (const rel of files) {
    const p = join(BINDINGS_SRC, rel);
    if (!existsSync(p)) { fail(`bindings 源文件缺失：src/wasm-bindings/src/${rel}（${app} 导出面推导失败）`); continue; }
    const raw = readFileSync(p, 'utf8');
    const masked = maskRust(raw);
    // 行号索引（属性求值需要原文，注释/字符串掩码版只能用于结构匹配）
    const lineStarts = [0];
    for (let i = 0; i < raw.length; i++) if (raw[i] === '\n') lineStarts.push(i + 1);
    const lineOf = (idx) => {
      let lo = 0, hi = lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; }
      return lo + 1;
    };
    const rawLines = raw.split('\n');
    // 匹配项上方的连续属性行（`#[cfg(...)]` / `#[wasm_bindgen(...)]` 等；允许夹文档注释）。
    const cfgAllows = (idx) => {
      let l = lineOf(idx) - 2; // 上一行（0-based）
      while (l >= 0) {
        const t = rawLines[l].trim();
        if (t.startsWith('///')) { l--; continue; } // doc 注释可夹在 cfg 与 #[wasm_bindgen] 之间
        if (t.startsWith('#[')) {
          const cm = /^#\[cfg\(([\s\S]*)\)\]$/.exec(t);
          if (cm && !evalCfgExpr(cm[1], features)) return false;
          l--;
          continue;
        }
        break; // 空行 / 普通注释 / 其它内容 → 属性链结束
      }
      return true;
    };
    // 顶层自由函数：属性行在 0 列，函数在 0 列（impl 内方法缩进，不匹配）
    const freeRe = /^#\[wasm_bindgen(?:\(([^)]*)\))?\]\s*$\n(?:^#\[[^\n]*\]\s*$\n)*^pub\s+(?:unsafe\s+)?fn\s+(\w+)/gm;
    for (const m of masked.matchAll(freeRe)) {
      if (!cfgAllows(m.index)) continue;
      const args = m[1] ?? '';
      const jsName = /js_name\s*=\s*(\w+)/.exec(args);
      names.add(jsName ? jsName[1] : m[2]);
    }
    // 导出方法：`#[wasm_bindgen(...)]` + `impl BspProcessor {` 块内的 pub fn
    const implRe = /^#\[wasm_bindgen(?:\(([^)]*)\))?\]\s*$\n(?:^#\[[^\n]*\]\s*$\n)*^impl\s+BspProcessor\s*\{/gm;
    for (const m of masked.matchAll(implRe)) {
      if (!cfgAllows(m.index)) continue;
      const open = masked.indexOf('{', m.index + m[0].length - 1);
      const close = matchBrace(masked, open);
      if (open < 0 || close < 0) { fail(`${rel} 的 impl BspProcessor 块括号不匹配（导出面推导失败）`); continue; }
      const block = masked.slice(open, close + 1);
      for (const fm of block.matchAll(/\bpub\s+fn\s+(\w+)/g)) {
        const before = masked.slice(Math.max(0, open + fm.index - 400), open + fm.index);
        const attr = /#\[wasm_bindgen\(([^)]*)\)\]\s*(?:\n\s*)*$/.exec(before);
        const args = attr ? attr[1] : '';
        const jsName = /js_name\s*=\s*(\w+)/.exec(args);
        names.add('bspprocessor_' + (jsName ? jsName[1] : fm[1]));
      }
    }
  }
  for (const n of WASM_SCAFFOLD) names.add(n);
  if (features.has('phys')) names.add('PhysWorld');
  return names;
}
/** 三端 wasm 都必须含的字符串契约（材质注入键 + 导出入口名）。 */
const WASM_STRING_CONTRACT = [
  'vbsp_water', 'vbsp_additive', 'vbsp_render_color',
  'vbsp_render_mode', 'vbsp_rot_button', 'vbsp_texture_scroll',
  'take_mosaic_manifest', 'setVmtFallback', 'export_entity_io',
  'parse_mtz_index', 'collect_fallback_candidates',
];
const PHYS_EXPORT_RE = /^physworld_|^PhysWorld$/;

const pkgDirs = {};
for (const app of APPS) {
  const dir = join(ROOT, 'apps', app, 'pkg');
  pkgDirs[app] = existsSync(dir) ? dir : null;
}
const pkgPresent = Object.values(pkgDirs).filter(Boolean).length;
const exportSets = {};
const wasmFiles = {};
if (pkgPresent === 0) {
  skip('三端 apps/*/pkg 均不存在（CI 未构建 wasm 的 job；导出面/字符串契约部分跳过）');
} else {
  for (const app of APPS) {
    const dir = pkgDirs[app];
    if (!dir) { fail(`apps/${app}/pkg 缺失而其他端存在（部分缺失时判据无法完整计算）`); continue; }
    const dts = readdirSync(dir).filter((n) => n.endsWith('.d.ts'));
    const wasm = readdirSync(dir).filter((n) => n.endsWith('.wasm'));
    if (dts.length === 0) fail(`apps/${app}/pkg 中没有 .d.ts（导出面判据无法计算）`);
    if (wasm.length === 0) fail(`apps/${app}/pkg 中没有 .wasm（字符串契约判据无法计算）`);
    const names = new Set();
    for (const f of dts) {
      const text = readFileSync(join(dir, f), 'utf8');
      for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
    }
    exportSets[app] = names;
    wasmFiles[app] = wasm.length ? join(dir, wasm[0]) : null;
    if (wasmFiles[app]) {
      try {
        const mod = new WebAssembly.Module(readFileSync(wasmFiles[app]));
        if (WebAssembly.Module.exports(mod).length === 0) {
          fail(`apps/${app}/pkg 的 .wasm 导出表为空`);
        }
      } catch (e) {
        fail(`apps/${app}/pkg 的 .wasm 无法解析为 WebAssembly 模块：${e.message}`);
      }
    }
    if (names.size === 0) fail(`apps/${app}/pkg 的 d.ts 解析出 0 个导出（格式变化，判据无法计算）`);
  }
}

if (pkgPresent > 0 && exportSets.debug && exportSets.game && exportSets.viewer) {
  const sorted = (set) => [...set].sort();
  const derived = {};
  for (const app of APPS) derived[app] = deriveExports(expandFeatures(parseBindingsFeatures(app), app), app);

  // ① golden 逐名：源码声明了就必须出现在 pkg（缺一即 FAIL）
  for (const app of APPS) {
    const missing = sorted(derived[app]).filter((n) => !exportSets[app].has(n));
    for (const n of missing) fail(`${app}: bindings 源码/features 推导出 ${n}，但 pkg 导出面没有（golden 逐名不符）`);
  }

  // ② game ⊆ debug
  const gameOnly = sorted(exportSets.game).filter((n) => !exportSets.debug.has(n));
  for (const n of gameOnly) fail(`wasm 导出面越界：game 有而 debug 没有 ${n}（game 必须是 debug 子集）`);

  // ③ debug-only：features 推导差集严格逐名；依赖图偶然导出为「可选登记」（出现必须已登记，消失不报错）
  //     `physworld_*` 由 websurf-phys 的 `phys-debug` feature 决定（不从本 crate 源码推导），
  //     其 debug-only 差集由 ⑤ 按 12 项白名单精确比对，故 ③ 不重复判。
  const debugOnly = sorted(exportSets.debug).filter((n) => !exportSets.game.has(n));
  const derivedDebugOnly = sorted([...derived.debug].filter((n) => !derived.game.has(n)));
  const missingDebugOnly = derivedDebugOnly.filter((n) => !debugOnly.includes(n));
  for (const n of missingDebugOnly) {
    fail(`features 推导的 debug-only 导出在 pkg 中缺失：${n}（推导差集必须逐名命中；DEP_GRAPH_EXPORTS 不豁免）`);
  }
  const extraDebugOnly = debugOnly.filter((n) => !derivedDebugOnly.includes(n) && !DEP_GRAPH_EXPORTS.debug.includes(n)
    && !/^physworld_/.test(n));
  for (const n of extraDebugOnly) {
    fail(`debug-only 出现 features 推导外的导出：${n}（新差异必须先落到 bindings feature/源码，或登记 DEP_GRAPH_EXPORTS）`);
  }

  // ④ viewer-only：同 ③ 语义（推导差集严格；登记项可选）
  const viewerOnly = sorted(exportSets.viewer).filter((n) => !exportSets.debug.has(n));
  const derivedViewerOnly = sorted([...derived.viewer].filter((n) => !derived.debug.has(n)));
  const missingViewerOnly = derivedViewerOnly.filter((n) => !viewerOnly.includes(n));
  for (const n of missingViewerOnly) {
    fail(`features 推导的 viewer-only 导出在 pkg 中缺失：${n}（推导差集必须逐名命中；DEP_GRAPH_EXPORTS 不豁免）`);
  }
  const extraViewerOnly = viewerOnly.filter((n) => !derivedViewerOnly.includes(n) && !DEP_GRAPH_EXPORTS.viewer.includes(n));
  for (const n of extraViewerOnly) {
    fail(`viewer-only 出现 features 推导外的导出：${n}（新差异必须先落到 bindings feature/源码，或登记 DEP_GRAPH_EXPORTS）`);
  }
  const registeredPresent = {
    debug: DEP_GRAPH_EXPORTS.debug.filter((n) => debugOnly.includes(n)),
    viewer: DEP_GRAPH_EXPORTS.viewer.filter((n) => viewerOnly.includes(n)),
  };

  // ⑤ 物理导出面（physworld_* / PhysWorld；未被 bindings 源码推导覆盖，单独判据）
  //    game 是 debug 的**真子集**：差集必须**精确等于**下面 12 个 phys-debug 门控导出
  //    （websurf-phys 的 `phys-debug` feature，只有 apps/debug 的 `debug-tools` 打开）；
  //    多于或少于 12 项都 FAIL —— 少一项说明门控没生效/误删了公共导出，多一项说明有人把
  //    公共导出也塞进了 cfg，或把 game 在用的方法门控掉。
  //    `physworld_debug_line_trace` 不在差集里：apps/game 的 env_laser 射线截断在调它
  //    （apps/game/src/renderer/renderer-main.ts），它必须两端都有。
  const PHYS_DEBUG_ONLY_EXPORTS = [
    'physworld_debug_collide_attrib',
    'physworld_debug_free_table',
    'physworld_debug_hull',
    'physworld_debug_hull_stats',
    'physworld_debug_normal_escape',
    'physworld_debug_position_probe',
    'physworld_debug_stuck_probe',
    'physworld_debug_trace',
    'physworld_debug_tri_mesh_name',
    'physworld_gate_veto_count',
    'physworld_set_state_ex',
    'physworld_state_full_json',
  ];
  const phys = (app) => sorted(exportSets[app]).filter((n) => PHYS_EXPORT_RE.test(n));
  const physDebug = phys('debug');
  const physGame = phys('game');
  const physViewer = phys('viewer');
  if (physDebug.length === 0) fail('debug wasm 没有 physworld_* 导出（物理内核判据空转）');
  for (const n of physGame.filter((x) => !physDebug.includes(x))) {
    fail(`wasm 导出面越界：game 有而 debug 没有物理导出 ${n}（game 必须是 debug 子集）`);
  }
  const physDebugOnly = physDebug.filter((n) => !physGame.includes(n));
  for (const n of PHYS_DEBUG_ONLY_EXPORTS.filter((x) => !physDebugOnly.includes(x))) {
    fail(`debug 缺 phys-debug 门控导出 ${n}（差集必须精确等于 12 项；检查 phys-debug 是否启用、是否误门控）`);
  }
  for (const n of physDebugOnly.filter((x) => !PHYS_DEBUG_ONLY_EXPORTS.includes(x))) {
    fail(`debug/game 物理导出差集多出 ${n}（差集必须精确等于 12 项门控面；除 debug_line_trace 外的公共导出不得只在一端）`);
  }
  if (physViewer.length !== 0) fail(`viewer wasm 出现物理导出（${physViewer.slice(0, 5).join(',')}…）`);

  // ⑥ .wasm 体积预算（上界预算 + 最小非空下限）
  for (const app of APPS) {
    const f = wasmFiles[app];
    if (!f) continue;
    const size = statSync(f).size;
    const budget = WASM_SIZE_BUDGET[app];
    if (size < WASM_SIZE_MIN || size > budget) {
      fail(`apps/${app} .wasm 体积 ${size} B 超出预算区间 [${WASM_SIZE_MIN}, ${budget}] B（检查 feature 泄漏或构建异常）`);
    }
    const headroom = budget - size;
    console.log(`[lock] ${app} .wasm = ${size} B（上界预算 ${budget} B，余量 ${headroom} B）`);
  }

  console.log(`[lock] 导出面（features 推导）：debug=${derived.debug.size} game=${derived.game.size} viewer=${derived.viewer.size} 项；` +
    `实际 debug=${exportSets.debug.size} game=${exportSets.game.size} viewer=${exportSets.viewer.size}；` +
    `物理导出 debug=${physDebug.length} game=${physGame.length} viewer=${physViewer.length}；` +
    `debug-only=${debugOnly.length}（推导 ${derivedDebugOnly.length}+登记 ${registeredPresent.debug.length}/${DEP_GRAPH_EXPORTS.debug.length}）` +
    `viewer-only=${viewerOnly.length}（推导 ${derivedViewerOnly.length}+登记 ${registeredPresent.viewer.length}/${DEP_GRAPH_EXPORTS.viewer.length}）`);
}

for (const app of APPS) {
  const f = wasmFiles[app];
  if (!f) continue;
  const text = readFileSync(f, 'latin1');
  const missingKeys = WASM_STRING_CONTRACT.filter((k) => !text.includes(k));
  if (missingKeys.length) fail(`apps/${app}/pkg wasm 缺少字符串契约：${missingKeys.join(',')}`);
}
if (pkgPresent) console.log(`[lock] wasm 字符串契约：${WASM_STRING_CONTRACT.length} 个键 × ${pkgPresent} 端已检查`);

// ── 输出 ────────────────────────────────────────────────────────────────────
if (violations.length) {
  console.error(`[lock-consistency] 违规 ${violations.length} 处：`);
  for (const v of violations) console.error('  - ' + v);
  process.exit(1);
}
for (const s of skips) console.log(`[lock-consistency] SKIP：${s}`);
console.log(`[lock-consistency] OK：唯一根 Cargo workspace/锁（三端 Cargo.* 未复生、members 6、核心 crate 单源）/物理内核归属/导出面（bindings features 推导）/pkg 导出面基线（task-81 逐名）/体积区间（task-81 基线 ±3%）/字符串契约均符合登记。${skips.length ? `（含 SKIP 项：${skips.join(';')}）` : ''}`);
