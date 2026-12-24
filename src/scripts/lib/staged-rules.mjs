/**
 * 预提交机械检查的共享路径与格式规则（由 precheck-staged.mjs 与 check-repo-infra.mjs 共用）。
 */

// 允许入库的 docs 白名单；与 .gitignore 的 docs 放行项保持一致。
export const DOCS_TRACKED_ALLOW = Object.freeze([
  'docs/README.md',
  'docs/render-parity.md',
  'docs/architecture.md',
  'docs/agent-workflow.md',
  'docs/archive/app-capability-plan.md',
]);
const DOCS_TRACKED_ALLOW_SET = new Set(DOCS_TRACKED_ALLOW);

export const GENERATED = [
  /(^|\/)pkg\//,
  /(^|\/)dist\//,
  /^apps\/[^/]+\/web\/[^/]+\.wasm$/,
  /^apps\/[^/]+\/web\/(app|worker|render-worker)\.js$/,
  /^apps\/[^/]+\/web\/websurf(?:_viewer)?_wasm\.js$/,
  /^apps\/[^/]+\/web\/[^/]+\.d\.ts$/,
  /^apps\/[^/]+\/web\/(textures\.mtz|vmts\.json|coi-serviceworker\.js)$/,
  /(^|\/)\.wasm-pack-cache\//,
  /(^|\/)\.tmp\//,
  /(^|\/)\.dsh\//,
  /^(?:TODO|OWNER)\.md$/,
];

/** 判断文件是否属于生成物、本机状态或非白名单 docs。 */
export function isGeneratedPath(file) {
  const normalized = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  if (DOCS_TRACKED_ALLOW_SET.has(normalized)) return false;
  if (normalized === 'docs' || normalized.startsWith('docs/')) return true;
  return GENERATED.some((re) => re.test(normalized));
}

export const SCRIPT_EXT = /\.(cmd|bat|ps1)$/i;
export const NO_BOM_EXT = /\.(ts|tsx|js|mjs|cjs|json|rs|yml|yaml|md|html|css)$/i;
