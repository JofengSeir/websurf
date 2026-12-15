/**
 * 预提交机械检查的共享路径与格式规则（由 precheck-staged.mjs 与 check-repo-infra.mjs 共用）。
 */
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
  /^docs\//,
];

export const SCRIPT_EXT = /\.(cmd|bat|ps1)$/i;
export const NO_BOM_EXT = /\.(ts|tsx|js|mjs|cjs|json|rs|yml|yaml|md|html|css)$/i;
