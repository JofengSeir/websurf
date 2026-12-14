/** L1 仅扫描源码，CI 无需安装依赖。运行时控件和值域另由 L2 验证。 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');
const errors = [];
const spec = read('src/renderer-shared/config/render-panel-spec.ts');
const sections = name => spec.match(new RegExp(`export const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\};`))?.[1] ?? '';
const ids = new Set([...spec.matchAll(/^    id: '([^']+)'/gm)].map(m => m[1]));
const debug = read('apps/debug/src/app.ts');
const practice = read('src/ts-shared/gameplay/practice.ts');
const editor = read('src/ts-shared/input/key-editor.ts');
const observer = read('src/replay/observer/app.ts');
const common = [
  'bspFile', 'spawnSelect', 'respawnBtn', 'yawBindSpeed', 'yawBindSpeedNum', 'showCrosshair',
  'chColor', 'chSize', 'chSizeNum', 'chThickness', 'chThicknessNum', 'chGap', 'chGapNum', 'chOutline', 'chDot',
  'computeRateCap', 'computeRateCapNum', 'resetAllSettings',
];
const training = ['noclipToggle', 'noclipSpeed', 'noclipSpeedNum', 'savepointClearBtn', 'keyReset', 'speedMode', 'showSpeed', 'showKeys', 'showFps'];
// 非业务入口（布局、选择文件、版本）和 debug 已有的异名控件。
const gameChrome = [
  'panelClose', 'panelBuildRev', 'loadMapBtn', 'sensitivity', 'sensitivityNum',
  'predictiveBudget', 'skipWaterRt', 'skipBloom', 'skip3dSkybox', 'skipDecorEffects',
  'lookReset', 'displayReset', 'optimizeReset',
];
const controls = html => [...html.matchAll(/<(?:button|select|input|textarea)\b[^>]*>/gi)].map(([tag]) =>
  tag.match(/\b(?:id|data-preset|data-tab)=["']([^"']+)["']/)?.[1] ?? tag);
const presets = ['balanced', 'competitive', 'quality'];
const declared = new Set([...common, ...training, ...gameChrome, ...presets]);
for (const key of training) if (![practice, editor].some(text => text.includes(`'${key}'`))) errors.push(`缺少共享练习绑定 ${key}`);
for (const key of ['new ReplaySession(', 'new FlyCam(', 'new ReplayPanel(', 'new DemoPanel(', 'setupDisplayPanel();']) {
  if (!observer.includes(key)) errors.push(`共享观察会话缺少 ${key}`);
}
const groups = [...debug.matchAll(/groups: \[([^\]]+)\]/g)].map(m => m[1]).join();
for (const [, id, group] of spec.matchAll(/^    id: '([^']+)',[\s\S]*?^    group: '([^']+)'/gm)) {
  if (!groups.includes(`'${group}'`)) errors.push(`debug 未装配 ${id} 的分组 ${group}`);
}
if (!ids.size || !debug.includes('setupRenderPanel();')) errors.push('debug 渲染面板未装配');
for (const app of ['debug', 'game', 'viewer']) {
  const base = `apps/${app}/src`;
  const files = readdirSync(join(root, base), { recursive: true }).filter(f => f.endsWith('.ts'));
  let source = '';
  for (const f of files) {
    const file = join(base, f);
    const text = read(file);
    source += text;
    for (const [, path] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const target = relative(resolve(root), resolve(root, dirname(file), path)).replaceAll('\\', '/');
      if (target.startsWith('apps/') && !target.startsWith(`apps/${app}/`)) errors.push(`${file} 引用其他端 ${path}`);
    }
  }
  const html = read(`apps/${app}/web/index.html`).replace(/<!--[\s\S]*?-->/g, '');
  const bound = controls(html);
  if (app !== 'viewer') {
    for (const id of [...common, ...training, ...presets]) {
      if (bound.filter(key => key === id).length !== 1) errors.push(`${app} 缺少入口或重复绑定 ${id}`);
    }
    if (!source.includes('bindPractice({') || !source.includes('speedReadout(')) errors.push(`${app} 未接入共享练习功能`);
  }
  if (app !== 'game' && !source.includes('startObserver({')) errors.push(`${app} 缺少共享观察会话`);
  if (app !== 'debug') {
    for (const key of bound) if (app === 'viewer' || !declared.has(key)) errors.push(`${app} 未登记控件 ${key}，请先提供共享实现和 debug 入口`);
    const local = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    if (/createElement\(['"](?:input|select|textarea|button)['"]\)/.test(local)) errors.push(`${app} 动态控件应通过共享面板创建`);
    for (const [, code] of local.matchAll(/['"](Key[A-Z]|Digit\d|F\d+)['"]/g)) {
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
    if (!enabled.includes(id) || !new RegExp(`(?:id|name)="${key}"`).test(html) || !source.includes(key)) {
      errors.push(`${app} 手写控件 ${id} → ${key} 未开放或缺少绑定`);
    }
  }
  console.log(`[profiles] ${app} (${enabled.length}) ${enabled.join(', ')}`);
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
