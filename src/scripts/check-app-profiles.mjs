/** L1 仅扫描源码，CI 无需安装依赖。运行时控件和值域另由 L2 验证。 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');
const errors = [];
const spec = read('src/renderer-shared/config/render-panel-spec.ts');
const manifest = read('src/ts-shared/app/feature-manifest.ts');
const sections = name => spec.match(new RegExp(`export const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\};`))?.[1] ?? '';
const ids = new Set([...spec.matchAll(/^    id: '([^']+)'/gm)].map(m => m[1]));
const debug = read('apps/debug/src/app.ts');
const practice = read('src/ts-shared/gameplay/practice.ts');
const editor = read('src/ts-shared/input/key-editor.ts');
const observer = read('src/replay/observer/app.ts');

// 解析 feature-manifest.ts：自动发现 apps/*，校验 slim ⊆ debug、真实挂载与删减端薄壳白名单。
const parseManifestBlock = name => manifest.match(new RegExp(`export const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\}(?:\\s+as const[^;]*)?;`))?.[1] ?? '';
const featureRegistry = new Map();
for (const [, id, body] of parseManifestBlock('FEATURE_REGISTRY').matchAll(/^  (\w+):\s*\{([\s\S]*?)^  \},/gm)) {
  const entry = body.match(/entry:\s*'([^']+)'/)?.[1] ?? '';
  const anchor = body.match(/anchor:\s*'([^']+)'/)?.[1] ?? '';
  featureRegistry.set(id, { entry, anchor });
  if (!entry.startsWith('src/') || !existsSync(join(root, entry))) {
    errors.push(`feature-manifest 能力 ${id} 的入口缺失或不在 src/ 下：${entry}`);
  }
  if (!anchor) errors.push(`feature-manifest 能力 ${id} 缺少挂载锚点 anchor`);
}
const parseStringListMap = block => {
  const out = new Map();
  for (const [, app, items] of block.matchAll(/^  (\w+):\s*\[([\s\S]*?)\],/gm)) {
    out.set(app, [...items.matchAll(/'([^']+)'/g)].map(m => m[1]));
  }
  return out;
};
const appFeatures = parseStringListMap(parseManifestBlock('APP_FEATURES'));
const slimShellFiles = parseStringListMap(parseManifestBlock('SLIM_APP_SHELL_FILES'));
const discoveredApps = readdirSync(join(root, 'apps'), { withFileTypes: true })
  .filter(ent => ent.isDirectory() && existsSync(join(root, 'apps', ent.name, 'src')))
  .map(ent => ent.name)
  .sort();
const debugFeatureSet = new Set(appFeatures.get('debug') ?? []);
if (!debugFeatureSet.size) errors.push('feature-manifest 缺少 debug 能力清单');
for (const app of discoveredApps) {
  const declaredFeatures = appFeatures.get(app);
  if (!declaredFeatures) {
    errors.push(`apps/${app} 未在 src/ts-shared/app/feature-manifest.ts 的 APP_FEATURES 中登记`);
    continue;
  }
  if (new Set(declaredFeatures).size !== declaredFeatures.length) {
    errors.push(`feature-manifest 中 ${app} 存在重复能力声明`);
  }
  for (const fid of declaredFeatures) {
    if (!featureRegistry.has(fid)) errors.push(`feature-manifest 中 ${app} 引用了未注册能力 ${fid}`);
    if (app !== 'debug' && !debugFeatureSet.has(fid)) {
      errors.push(`删减端 ${app} 声明的能力 ${fid} 未包含在 debug 清单中（违反 slim ⊆ debug 铁律）`);
    }
  }
  if (app !== 'debug' && !slimShellFiles.has(app)) {
    errors.push(`删减端 apps/${app} 未在 feature-manifest.ts 的 SLIM_APP_SHELL_FILES 中登记薄壳文件清单`);
  }
}

const common = [
  'bspFile', 'spawnSelect', 'respawnBtn', 'resetAllSettings',
];
const training = ['noclipToggle', 'noclipSpeed', 'noclipSpeedNum', 'savepointClearBtn', 'keyReset', 'speedMode', 'showSpeed', 'showKeys', 'showFps'];
// 共享面板槽位（由 feature-panels.ts 按端自动注入控件，消灭两端手写 HTML 与异名 ID）。
const featureSlots = ['look', 'noclip', 'savepoint', 'practiceHud', 'keybinds', 'crosshair', 'optimize'];
// 非业务入口（纯布局外壳、文件选择、版本与分模块重置按钮；异名控件白名单已清零）。
const gameChrome = [
  'panelClose', 'panelBuildRev', 'loadMapBtn',
  'lookReset', 'displayReset', 'optimizeReset',
];
const controls = html => [...html.matchAll(/<(?:button|select|input|textarea)\b[^>]*>/gi)].map(([tag]) =>
  tag.match(/\b(?:id|data-preset|data-tab)=["']([^"']+)["']/)?.[1] ?? tag);
const slots = html => [...html.matchAll(/\bdata-feature-slot=["']([^"']+)["']/g)].map(m => m[1]);
const declared = new Set([...common, ...training, ...gameChrome]);
for (const key of training) if (![practice, editor].some(text => text.includes(`'${key}'`))) errors.push(`缺少共享练习绑定 ${key}`);
for (const key of ['new ReplaySession(', 'new FlyCam(', 'new ReplayPanel(', 'new DemoPanel(', 'new ComparePanel(', 'setupDisplayPanel();']) {
  if (!observer.includes(key)) errors.push(`共享观察会话缺少 ${key}`);
}
const groups = [...debug.matchAll(/groups: \[([^\]]+)\]/g)].map(m => m[1]).join();
for (const [, id, group] of spec.matchAll(/^    id: '([^']+)',[\s\S]*?^    group: '([^']+)'/gm)) {
  if (!groups.includes(`'${group}'`)) errors.push(`debug 未装配 ${id} 的分组 ${group}`);
}
if (!ids.size || !debug.includes('setupRenderPanel();')) errors.push('debug 渲染面板未装配');
const stripComments = text => text.replace(
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
  m => (m.startsWith('/') ? '' : m),
);
const stripCommentsAndStrings = text => text.replace(
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
  '',
);
for (const app of discoveredApps) {
  const base = `apps/${app}/src`;
  const files = readdirSync(join(root, base), { recursive: true })
    .map(f => String(f).replaceAll('\\', '/'))
    .filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  let codeOnly = '';
  let codeNoStrings = '';
  const importedTargets = new Set();
  for (const f of files) {
    const file = join(base, f);
    const text = read(file);
    const stripped = stripComments(text);
    codeOnly += `${stripped}\n`;
    codeNoStrings += `${stripCommentsAndStrings(text)}\n`;
    for (const [, path] of stripped.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)) {
      if (!path.startsWith('.')) continue;
      const target = relative(resolve(root), resolve(root, dirname(file), path))
        .replaceAll('\\', '/')
        .replace(/\.(?:js|ts|mjs)$/, '');
      if (target.startsWith('apps/') && !target.startsWith(`apps/${app}/`)) errors.push(`${file} 引用其他端 ${path}`);
      importedTargets.add(target);
    }
  }
  // 校验 feature-manifest 声明的每项能力在端内真实导入并挂载（去注释与字面量，防注释/字符串伪装绕过）。
  for (const fid of appFeatures.get(app) ?? []) {
    const feat = featureRegistry.get(fid);
    if (!feat) continue;
    const entryStem = feat.entry.replace(/\.(?:js|ts|mjs)$/, '');
    if (!importedTargets.has(entryStem)) {
      errors.push(`${app} 在 feature-manifest 中声明了能力 ${fid}，但源码未导入共享入口 ${feat.entry}`);
    }
    if (feat.anchor && !codeNoStrings.includes(feat.anchor)) {
      errors.push(`${app} 在 feature-manifest 中声明了能力 ${fid}，但源码未挂载锚点 ${feat.anchor}`);
    }
  }
  // 校验删减端薄壳白名单：防绕过 src/ 直接在 apps/<slim>/src/ 下新建业务模块。
  if (app !== 'debug' && slimShellFiles.has(app)) {
    const allowed = new Set(slimShellFiles.get(app));
    for (const f of files) {
      if (!allowed.has(f)) {
        errors.push(`删减端 apps/${app}/src/${f} 不在 SLIM_APP_SHELL_FILES 白名单中——新功能请落入 src/ 并在 feature-manifest.ts 中同时向 debug 与 ${app} 注册`);
      }
    }
  }
  const html = read(`apps/${app}/web/index.html`).replace(/<!--[\s\S]*?-->/g, '');
  const bound = controls(html);
  const boundSlots = slots(html);
  if (app === 'debug' || app === 'game') {
    for (const id of common) {
      if (bound.filter(key => key === id).length !== 1) errors.push(`${app} 缺少入口或重复绑定 ${id}`);
    }
    for (const slot of featureSlots) {
      if (boundSlots.filter(key => key === slot).length !== 1) errors.push(`${app} 缺少或重复声明共享面板槽位 data-feature-slot="${slot}"`);
    }
    if (!codeNoStrings.includes('bindPractice({') || !codeNoStrings.includes('speedReadout(')) errors.push(`${app} 未接入共享练习功能`);
  }
  if ((app === 'debug' || app === 'viewer') && !codeNoStrings.includes('startObserver({')) errors.push(`${app} 缺少共享观察会话`);
  if (app !== 'debug') {
    for (const key of bound) if (app === 'viewer' || !declared.has(key)) errors.push(`${app} 未登记控件 ${key}，请先提供共享实现和 debug 入口`);
    if (/createElement\(['"](?:input|select|textarea|button)['"]\)/.test(codeOnly)) errors.push(`${app} 动态控件应通过共享面板创建`);
    for (const [, code] of codeOnly.matchAll(/['"](Key[A-Z]|Digit\d|F\d+)['"]/g)) {
      if (app !== 'game' || !['KeyF', 'KeyM'].includes(code)) errors.push(`${app} 端内独有快捷键 ${code}`);
    }
  }
  const manual = sections('MANUAL_RENDER').match(new RegExp(`${app}: \\{([^}]*)\\}`))?.[1];
  const product = sections('PRODUCT_RENDER').match(new RegExp(`${app}: \\[([^\\]]*)\\]`))?.[1];
  const enabled = app === 'debug' ? [...ids] : [...(product ?? '').matchAll(/'([^']+)'/g)].map(m => m[1]);
  if (manual == null || !enabled.length) errors.push(`${app} 缺少开放清单或手写映射`);
  if (new Set(enabled).size !== enabled.length) errors.push(`${app} 重复开放设置`);
  for (const id of enabled) if (!ids.has(id)) errors.push(`${app} 独有设置 ${id}`);
  for (const [, id, key] of (manual ?? '').matchAll(/(\w+): '([^']+)'/g)) {
    if (!enabled.includes(id) || !new RegExp(`(?:id|name)="${key}"`).test(html) || !codeOnly.includes(key)) {
      errors.push(`${app} 手写控件 ${id} → ${key} 未开放或缺少绑定`);
    }
  }
  console.log(`[profiles] ${app} (render=${enabled.length}, features=${(appFeatures.get(app) ?? []).length}) ${enabled.join(', ')}`);
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
