/**
 * 产物级共享指纹门禁。
 *
 * 背景：`src/renderer-shared` + `src/ts-shared` 是唯一实现源，但三端 app.js/worker.js 是各自
 * esbuild 产物（`git ls-files apps` 对生成物 0 命中）。本脚本解析 esbuild 产出的
 * `// <path>` 模块注释，从「真的进了 bundle 的模块」层面证明三端共用同一份共享层，
 * 并抓两类分叉：
 *   1) 共享模块在 debug/game app.js 中文本不再一致（数字后缀归一化只允许白名单模块）；
 *   2) 物理/权威模块被误打进 viewer（viewer 无物理是已定架构）。
 *
 * 判据（全部满足才 exit 0）：
 *   - 六个产物 app.js/worker.js 要么全缺（打印 SKIP，exit 0，CI 未构建场景），要么全在；
 *     部分缺失视为「产物存在但判据无法完整计算」⇒ FAIL；
 *   - 必需指纹矩阵（见 REQUIRED）：每端每产物必须含指定共享模块；
 *   - CORE_MODULES：三端 app.js 在归一化 build rev 与 esbuild 顶层数字重命名后缀后必须一致；
 *   - debug/game app.js 共同共享模块同样在归一化 build rev 与数字重命名后缀后比对
 *     （`KNOWN_CONTENT_DIFF_ALLOW` 为已知非数字内容差异的显式登记，仅作跳过并做「登记仍有效」反空转）；
 *   - 单端独有共享模块必须正好等于 APP_ONLY_ALLOW（出现新独有模块 = 新分叉）；
 *   - viewer 产物不得含 FORBIDDEN_IN_VIEWER；
 *   - build 版本号（`RENDER_REV`）自检：产物里不得残留未替换的 `__WEBSURF_BUILD_REV__`
 *     （worker 漏配 esbuild define 时运行期会静默回退 'dev'）；跨端文本比对前把带打包时间的
 *     rev 字面量归一化为占位符（三端各自打包时间不同属正常，不构成共享层分叉）；
 *   - 同一模块在同一产物类型（app/worker）跨端行数差 >15% 打印 WARN；差异 >2× 且未在
 *     `LINE_COUNT_ALLOW` 登记 ⇒ FAIL（阈值理由：同一个模块在同类产物中行数应基本不变，
 *     >15% 已说明树摇/条件分支变化，>2× 基本等于不同实现）。
 *
 * 用法：`node src/scripts/check-shared-artifacts.mjs [--root <dir>]`（--root 供反向样本）。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const ROOT = arg('--root', process.cwd());
const APPS = ['debug', 'game', 'viewer'];
const KINDS = ['app', 'worker'];
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

const violations = [];
const warnings = [];
const fail = (msg) => violations.push(msg);
const warn = (msg) => warnings.push(msg);

/**
 * esbuild 为避免顶层重名会给标识符加数字后缀（px2/scene2/renderSession2），并在解构/对象简写处
 * 展开为 `{ fill: fill2 }`。跨端文本比对时默认归一化数字后缀与同名简写展开，只拦截真正的语义/内容分叉。
 */
const normNumeric = (lines) => lines
  .map((l) => l
    .replace(/([A-Za-z_$][\w$]*?)(\d+)\b/g, '$1')
    .replace(/(^|[{,])(\s*)([A-Za-z_$][\w$]*)\s*:\s*\3(?=\s*[,}=]|$)/g, '$1$2$3'))
  .join('\n');
const rawText = (lines) => lines.join('\n');

/**
 * 打包版本号（`src/scripts/lib/build-rev.mjs`）：本地打包时间 + 短哈希 + 可选 `-dirty-6hex`。
 * 三端各自 `build:ts` 时间不同 ⇒ `render-session.ts` 里的 rev 字面量必然不同；
 * 比对前归一化成占位符，避免把「正常的时间差」误判成共享层分叉。
 */
const BUILD_REV_RE = /20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})-[0-9a-f]{7,}(?:-dirty-[0-9a-f]{6})?/g;
const BUILD_REV_PLACEHOLDER = '<WEBSURF_BUILD_REV>';
let revNormalized = 0;
const normBuildRev = (text) =>
  text.replace(BUILD_REV_RE, () => {
    revNormalized += 1;
    return BUILD_REV_PLACEHOLDER;
  });
const comparableText = (lines) => normBuildRev(rawText(lines));
/** 数字后缀 + rev 双重归一化（两个差异可能同时出现在同一模块里）。 */
const normNumericRev = (lines) => normNumeric(lines.map((l) => normBuildRev(l)));

/** 从产物文本提取 `// <path>` 注释分隔的模块段。返回 Map<repo 相对路径, 行数组>。 */
function parseModules(text, app) {
  const lines = text.split('\n');
  const marks = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.startsWith('// ')) continue;
    const p = l.slice(3).trim();
    if (!/[./]/.test(p) || p.length > 220) continue;
    if (/^[A-Za-z0-9_$-]+$/.test(p)) continue;
    if (!/\.(ts|js|mjs|cjs|json|html|css)$/.test(p) && !p.startsWith('pkg/')) continue;
    marks.push({ i, p });
  }
  const mods = new Map();
  for (let k = 0; k < marks.length; k++) {
    const start = marks[k].i;
    const end = k + 1 < marks.length ? marks[k + 1].i : lines.length;
    // 归一化路径：`../../` = 仓库相对；`src/...` = app 相对；node_modules 同理
    const raw = marks[k].p;
    let repoPath;
    if (raw.startsWith('../../')) repoPath = raw.slice(6);
    else if (raw.startsWith('../')) repoPath = raw.slice(3);
    else if (raw.startsWith('src/') || raw.startsWith('node_modules/')) repoPath = `apps/${app}/${raw}`;
    else repoPath = raw;
    mods.set(repoPath, lines.slice(start, end));
  }
  return mods;
}

// ── 1) 产物清单（全缺 SKIP；部分缺失 FAIL）──────────────────────────────────
const art = {};
for (const app of APPS) {
  for (const kind of KINDS) {
    const file = join(ROOT, 'apps', app, 'web', `${kind}.js`);
    if (existsSync(file)) {
      const text = readFileSync(file, 'latin1');
      art[`${app}/${kind}`] = { file, size: statSync(file).size, mods: parseModules(text, app), text };
    }
  }
}
const keys = Object.keys(art);
if (keys.length === 0) {
  console.log('[shared-artifacts] SKIP：apps/{debug,game,viewer}/web/{app,worker}.js 均不存在（未构建产物，CI 无产物场景）。');
  process.exit(0);
}
const EXPECTED_KEYS = APPS.flatMap((a) => KINDS.map((k) => `${a}/${k}`));
const missing = EXPECTED_KEYS.filter((k) => !art[k]);
if (missing.length) {
  fail(`产物部分缺失：${missing.join(', ')}（全缺才 SKIP；部分缺失时判据无法完整计算，必须 FAIL）`);
}
for (const k of keys) {
  if (art[k].mods.size === 0) fail(`${k}: 解析不到任何 esbuild 模块注释（产物格式变化或不是 esbuild 输出）`);
}

// ── 1.5) build rev 注入自检：残留 `__WEBSURF_BUILD_REV__` 标识符 = esbuild define 漏配 ──
const uninjected = keys.filter((k) => art[k].text.includes('__WEBSURF_BUILD_REV__'));
if (uninjected.length) {
  fail(`build rev 未注入（产物里残留 __WEBSURF_BUILD_REV__ 标识符，运行期 RENDER_REV 会回退 'dev'）：` +
    `${uninjected.join(', ')}（worker 须走 src/scripts/build-worker.mjs，不能直接跑 esbuild）`);
}

// ── 2) 判据常量 ────────────────────────────────────────────────────────────
const REQUIRED = {
  'debug/app': [
    'src/replay/observer/app.ts',
    'src/replay/session.ts',
    'src/ts-shared/gameplay/practice.ts',
    'src/renderer-shared/scene/render-session.ts',
    'src/renderer-shared/environment/post-fx.ts',
    'src/renderer-shared/shader/water.ts',
    'src/ts-shared/entity/entity-system.ts',
    'src/ts-shared/gameplay/entity-gameplay.ts',
    'src/renderer-shared/scene/lasers.ts',
    'src/renderer-shared/scene/particles.ts',
    'src/ts-shared/app/config-sync.ts',
  ],
  'debug/worker': ['src/ts-shared/app/bsp-worker-handler.ts', 'src/replay/worker-handler.ts'],
  'game/app': [
    'src/ts-shared/gameplay/practice.ts',
    'src/renderer-shared/scene/render-session.ts',
    'src/renderer-shared/environment/post-fx.ts',
    'src/renderer-shared/shader/water.ts',
    'src/ts-shared/entity/entity-system.ts',
    'src/ts-shared/gameplay/entity-gameplay.ts',
    'src/renderer-shared/scene/lasers.ts',
    'src/renderer-shared/scene/particles.ts',
    'src/ts-shared/app/config-sync.ts',
  ],
  'game/worker': ['src/ts-shared/app/bsp-worker-handler.ts'],
  'viewer/app': [
    'src/replay/observer/app.ts',
    'src/replay/session.ts',
    'src/renderer-shared/scene/render-session.ts',
    'src/renderer-shared/environment/post-fx.ts',
    'src/renderer-shared/shader/water.ts',
    'src/ts-shared/entity/entity-system.ts',
    'src/renderer-shared/scene/lasers.ts',
    'src/renderer-shared/scene/particles.ts',
  ],
  'viewer/worker': ['src/renderer-shared/config/render-prefs.ts', 'src/replay/worker-handler.ts'],
};

/** 三端 app.js 必须一致的共享渲染/数据核心。 */
const CORE_MODULES = [
  'src/renderer-shared/scene/assemble-scene.ts',
  'src/renderer-shared/scene/visibility-controller.ts',
  'src/renderer-shared/scene/water-merge.ts',
  'src/renderer-shared/scene/lasers.ts',
  'src/renderer-shared/scene/particles.ts',
  'src/renderer-shared/scene/texture-quality.ts',
  'src/renderer-shared/shader/water.ts',
  'src/renderer-shared/environment/post-fx.ts',
  'src/renderer-shared/environment/scene-environment.ts',
  'src/renderer-shared/camera/near-plane.ts',
  'src/ts-shared/entity/entity-system.ts',
  'src/ts-shared/entity/host.ts',
  'src/ts-shared/entity/classes/triggers.ts',
  'src/ts-shared/materials/vmt-fallback.ts',
];

/**
 * debug/game app.js 共同共享模块允许的已知「非数字」内容差异（产物级：条件分支/摇树，
 * 非实现分叉）。登记时必须写清原因；条目若已无差异 ⇒ FAIL（白名单过期）。
 */
const KNOWN_CONTENT_DIFF_ALLOW = new Map([
  ['src/ts-shared/app/profile.ts', 'debug 引用 mode/observing/simulating，game 仅引用 preferences（esbuild 摇树裁剪差异）'],
  ['src/ts-shared/wasm/loader.ts', 'debug 走内嵌 wasm（__VBSP_WASM_B64__）分支，产物级条件差异'],
  ['src/renderer-shared/camera/pose-entry.ts', 'debug 多 poseHold 注入点（回放/飞行相机）'],
  ['src/ts-shared/app/dom-helpers.ts', 'debug 经 replay 引用通用 DOM 构造器，game 引用 optDom（esbuild 摇树裁剪差异）'],
  ['src/ts-shared/app/play-session.ts', 'game 额外引用 createAttackFeedback / createKeyHudController / createSpeedHudController（esbuild 摇树裁剪差异）'],
]);

/** 允许只出现在个别端 app.js 的共享模块（白名单，出现新的独有模块即分叉）。 */
const APP_ONLY_ALLOW = {
  'src/renderer-shared/render/render-sab.ts': ['game'],
  'src/renderer-shared/worker/render-worker-client.ts': ['game'],
  'src/ts-shared/app/perf-diag.ts': ['game'],
  'src/ts-shared/app/control-prefs.ts': ['game'],
  'src/ts-shared/input/input-layer.ts': ['debug', 'game'],
  'src/ts-shared/input/mouse-buffer.ts': ['debug', 'game'],
  'src/ts-shared/input/pointer-lock.ts': ['debug', 'game'],
  'src/ts-shared/phys/constants.ts': ['debug', 'game'],
  'src/renderer-shared/scene/inject-stats.ts': ['game'],
  'src/ts-shared/gameplay/surf-timer.ts': ['debug'],
  // 物理参数持久化：目前只有 debug 物理面板接入；game 的物理参数随面板
  // 持久化走 apps/game/src/panel/panel-controller.ts 的 vbsp:panelPrefs，不引用本模块。
  // 若 game/viewer 将来接入同一存档格式，必须删除本登记（回到跨端一致性比对）。
  'src/ts-shared/phys/param-prefs.ts': ['debug'],
  // 极简 Source AABB 玩家状态模型：viewer 与 debug 录制路线共用，game 不展示路线幽灵。
  'src/renderer-shared/scene/player-hull-ghost.ts': ['debug'],
  // 武器原型（控制器、第一人称 92FS 枪模与弹药状态）：当前暂留 debug 阶段验证，待定型后再决定是否下放 game / viewer。
  'src/ts-shared/app/weapon-controller.ts': ['debug'],
  'src/renderer-shared/weapon/pistol.json': ['debug'],
  'src/renderer-shared/weapon/pistol-model.ts': ['debug'],
  'src/renderer-shared/weapon/weapon-visuals.ts': ['debug'],
  'src/renderer-shared/weapon/world-weapon-visuals.ts': ['debug'],
  'src/ts-shared/gameplay/weapons/weapon-simulation.ts': ['debug'],
  'src/ts-shared/gameplay/weapons/weapon-state.ts': ['debug'],
  // ZE 进攻路线仅 debug 按需挂载（侧栏开关），不进 game/viewer 产物以节省空间。
  'src/ts-shared/gameplay/ze-route/ze-route.ts': ['debug'],
  'src/ts-shared/gameplay/ze-route/ze-route-session.ts': ['debug'],
  'src/ts-shared/gameplay/ze-route/ze-route-nav.ts': ['debug'],
  'src/ts-shared/gameplay/ze-route/ze-route-world.ts': ['debug'],
  'src/ts-shared/gameplay/ze-route/ze-route-reachability.ts': ['debug'],
  'src/ts-shared/gameplay/ze-route/ze-route-structure.ts': ['debug'],
  'src/renderer-shared/scene/ze-route-overlay.ts': ['debug'],
};

/** viewer 不得包含的物理/权威实现（viewer 无物理是架构约定）。 */
const FORBIDDEN_IN_VIEWER = [
  'src/ts-shared/gameplay/entity-gameplay.ts',
  'src/ts-shared/phys/world-builder.ts',
  'src/ts-shared/input/key-mask.ts',
];

/**
 * 同一模块同类型产物跨端行数差异登记（超过 15% 时白名单可抑制 WARN；>2× 未登记会 FAIL）。
 * maxRatio 用于让「已知且可解释」的差异保持静默。
 */
const LINE_COUNT_ALLOW = new Map([
  ['src/ts-shared/wasm/loader.ts', { maxRatio: 1.4, reason: 'debug 内嵌 wasm 分支只在 debug 产物展开' }],
  ['src/ts-shared/app/play-session.ts', { maxRatio: 3.2, reason: 'game 额外引用 HUD/开火反馈控制器，debug 摇树裁剪后仅保留拖放/出生点/QE/帧循环' }],
  ['src/ts-shared/app/dom-helpers.ts', { maxRatio: 4.5, reason: 'debug/viewer 引用通用 DOM 构造器，game 摇树裁剪后仅保留 optDom/状态栏/准星辅助' }],
]);
const LINE_WARN_RATIO = 1.15;
const LINE_FAIL_RATIO = 2.0;

// ── 3) 必需指纹 ─────────────────────────────────────────────────────────────
for (const [key, artifact] of Object.entries(art)) {
  if (!key.startsWith('game/') && !key.startsWith('viewer/')) continue;
  for (const path of artifact.mods.keys()) {
    if (path.startsWith('src/debug-tools/') || (key.startsWith('game/') && path.startsWith('src/replay/'))) {
      fail(`${key}: 误打包 ${path}`);
    }
  }
}
for (const [k, modules] of Object.entries(REQUIRED)) {
  const a = art[k];
  if (!a) continue; // 缺失已在上方记 violation
  for (const m of modules) if (!a.mods.has(m)) fail(`${k}: 缺少共享模块 ${m}（该共享步骤没有进产物）`);
}

// ── 4) 三端 CORE 模块一致（默认归一化 build rev 与 esbuild 数字重命名后缀）──
let numericNormalizedCount = 0;
for (const m of CORE_MODULES) {
  const parts = APPS.map((app) => {
    const a = art[`${app}/app`];
    return a && a.mods.has(m) ? a.mods.get(m) : null;
  });
  const absent = APPS.filter((app, i) => parts[i] === null);
  if (absent.length) {
    fail(`CORE 模块 ${m}: 未进入 ${absent.join(',')} 的 app.js（三端必须都包含）`);
    continue;
  }
  const raws = parts.map(comparableText);
  if (new Set(raws).size === 1) continue; // 逐字节相同（rev 字面量已归一化）
  const norms = parts.map(normNumericRev);
  if (new Set(norms).size !== 1) {
    fail(`CORE 模块 ${m}: 三端 app.js 归一化数字重命名后仍不一致（${norms.map(sha).join(' / ')}）⇒ 共享层可能已分叉`);
  } else {
    numericNormalizedCount++;
  }
}

// ── 5) debug/game 共享模块一致 + 单端独有白名单 ─────────────────────────────
const dApp = art['debug/app'];
const gApp = art['game/app'];
const contentDiffStale = new Set(KNOWN_CONTENT_DIFF_ALLOW.keys());
if (dApp && gApp) {
  const sharedPaths = (mods) => [...mods.keys()].filter((p) => /^src\/(renderer-shared|ts-shared)\//.test(p));
  const dSet = new Set(sharedPaths(dApp.mods));
  const gSet = new Set(sharedPaths(gApp.mods));
  for (const p of new Set([...dSet, ...gSet])) {
    const inD = dSet.has(p);
    const inG = gSet.has(p);
    if (inD && inG) {
      const raws = [comparableText(dApp.mods.get(p)), comparableText(gApp.mods.get(p))];
      if (raws[0] === raws[1]) continue;
      const norms = [normNumericRev(dApp.mods.get(p)), normNumericRev(gApp.mods.get(p))];
      if (norms[0] === norms[1]) {
        numericNormalizedCount++;
        continue;
      }
      if (KNOWN_CONTENT_DIFF_ALLOW.has(p)) {
        contentDiffStale.delete(p);
        continue;
      }
      fail(`${p}: debug/game app.js 归一化数字重命名后仍不一致且未登记已知差异白名单（${sha(norms[0])} / ${sha(norms[1])}）`);
    } else {
      const only = inD ? 'debug' : 'game';
      const allowed = APP_ONLY_ALLOW[p];
      if (!allowed || !allowed.includes(only)) fail(`${p}: 只进入了 ${only} app.js（单端独有共享模块未登记白名单）`);
    }
  }
  // 白名单里的模块必须仍然只出现在登记的那端（防白名单过期后静默放过反向分叉）
  for (const [p, apps] of Object.entries(APP_ONLY_ALLOW)) {
    const actual = [dSet.has(p) ? 'debug' : null, gSet.has(p) ? 'game' : null].filter(Boolean);
    if (actual.join(',') !== apps.join(',')) fail(`${p}: 单端出现情况与白名单不符（白名单 ${apps.join(',')}，实际 ${actual.join(',') || '无'}）`);
  }
}

// ── 6) 白名单反空转：登记了但已无差异 = 过期登记，必须删 ────────────────────
for (const m of contentDiffStale) fail(`KNOWN_CONTENT_DIFF_ALLOW 条目已无差异：${m}（登记过期，请删除）`);

// ── 7) 同一模块同类型产物跨端行数差（WARN；>2× 且未登记 ⇒ FAIL）─────────────
const lineCount = {}; // key: "app|src/..." -> { debug: n, game: n, viewer: n }
for (const app of APPS) {
  for (const kind of KINDS) {
    const a = art[`${app}/${kind}`];
    if (!a) continue;
    for (const [p, lines] of a.mods) {
      if (!/^src\/(renderer-shared|ts-shared)\//.test(p)) continue;
      const k = `${kind}|${p}`;
      if (!lineCount[k]) lineCount[k] = {};
      lineCount[k][app] = lines.length;
    }
  }
}
for (const [k, byApp] of Object.entries(lineCount)) {
  const ends = Object.entries(byApp);
  if (ends.length < 2) continue;
  const [kind, p] = k.split('|');
  const nums = ends.map(([, n]) => n);
  const ratio = Math.max(...nums) / Math.min(...nums);
  const allow = LINE_COUNT_ALLOW.get(p);
  const detail = ends.map(([a, n]) => `${a}:${n}`).join(' ');
  if (allow && ratio <= allow.maxRatio) continue;
  if (ratio > LINE_FAIL_RATIO) {
    fail(`${kind} 产物 ${p} 跨端行数比 ${ratio.toFixed(2)}× > ${LINE_FAIL_RATIO}×（${detail}）⇒ 疑似实现分叉；确认无问题请登记 LINE_COUNT_ALLOW`);
  } else if (ratio > LINE_WARN_RATIO) {
    warn(`${kind} 产物 ${p} 跨端行数比 ${ratio.toFixed(2)}×（${detail}）`);
  }
}

// ── 8) viewer 不得含物理/权威实现 ───────────────────────────────────────────
for (const k of ['viewer/app', 'viewer/worker']) {
  const a = art[k];
  if (!a) continue;
  for (const m of FORBIDDEN_IN_VIEWER) if (a.mods.has(m)) fail(`${k}: 出现了物理/权威模块 ${m}（viewer 无物理是架构约定）`);
}

// ── 9) rev 归一化反空转：一个带时间戳的 rev 都没看到 ⇒ 注入链路可能断了 ────
if (revNormalized === 0) {
  warn('六个产物中未发现带打包时间的 build rev 字面量（可能未注入或构建环境无 git，RENDER_REV 会显示 dev）');
}

// ── 输出 ────────────────────────────────────────────────────────────────────
if (warnings.length) {
  console.error(`[shared-artifacts] WARN ${warnings.length} 处（不阻断）：`);
  for (const w of warnings) console.error('  - ' + w);
}
if (violations.length) {
  console.error(`[shared-artifacts] 违规 ${violations.length} 处：`);
  for (const v of violations) console.error('  - ' + v);
  process.exit(1);
}
const modsSummary = keys.map((k) => `${k}=${art[k].mods.size}`).join(' ');
console.log(`[shared-artifacts] OK：六产物共享指纹一致（${modsSummary}）；核心用例 ${CORE_MODULES.length} 个跨端一致` +
  `（其中 ${numericNormalizedCount} 处仅数字后缀差异已自动归一化）；debug/game 已知内容差异 ${KNOWN_CONTENT_DIFF_ALLOW.size} 个；` +
  `rev 归一化 ${revNormalized} 处；行数差 WARN ${warnings.length} 处；viewer 无物理模块。`);
