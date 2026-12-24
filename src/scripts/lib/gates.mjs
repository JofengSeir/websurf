/**
 * 全仓门禁单一注册表：按层级归类全部静态契约、逻辑单测、类型打包与 Rust/WASM 门禁。
 * `verify.mjs` 按层级调度（L1/L2 同层无副作用门禁自动并行，L3/L4 按依赖顺序执行）。
 */

export const APPS = ['debug', 'game', 'viewer'];

/** L1：纯源码静态架构与契约门禁（毫秒级、零副作用、可全并行）。 */
export const L1_STATIC_GATES = [
  { id: 'profiles', kind: 'node', label: 'App capability profiles', args: ['src/scripts/check-app-profiles.mjs'] },
  { id: 'arch', kind: 'node', label: 'Architecture invariants (check-architecture.mjs)', args: ['src/scripts/check-architecture.mjs'] },
  { id: 'render-parity', kind: 'node', label: 'Render parity gate (check-render-parity.mjs)', args: ['src/scripts/check-render-parity.mjs'] },
  { id: 'visual-loop', kind: 'node', label: 'Visual loop contract (check-visual-loop.mjs)', args: ['src/scripts/check-visual-loop.mjs'] },
  { id: 'shader-anchors', kind: 'node', label: 'Shader anchors gate (check-shader-anchors.mjs)', args: ['src/scripts/check-shader-anchors.mjs'] },
  { id: 'config-sync', kind: 'node', label: 'Config sync contract (check-config-sync-contract.mjs)', args: ['src/scripts/check-config-sync-contract.mjs'] },
  { id: 'comment-hygiene', kind: 'node', label: 'Comment hygiene gate (check-comment-hygiene.mjs)', args: ['src/scripts/check-comment-hygiene.mjs'] },
  { id: 'repo-infra', kind: 'node', label: 'Repo infra & CI contracts (check-repo-infra.mjs)', args: ['src/scripts/check-repo-infra.mjs'] },
  { id: 'entity-cycles', kind: 'node', label: 'Entity import cycles (check-entity-cycles.mjs)', args: ['src/scripts/check-entity-cycles.mjs'] },
  { id: 'lock-consistency', kind: 'node', label: 'Lock & workspace baseline (check-lock-consistency.mjs)', args: ['src/scripts/check-lock-consistency.mjs'] },
  { id: 'viewer-wasm-src', kind: 'node', label: 'Viewer WASM source contract (check-wasm-api --source-only)', args: ['apps/viewer/scripts/check-wasm-api.mjs', '--source-only'] },
];

/** L2：TS 共享内核单测与实体 I/O 行为门禁（~1s、无跨用例状态写盘、可并行）。 */
export const L2_LOGIC_TESTS = [
  { id: 'ts-shared', kind: 'node', label: 'TS shared unit tests (test-ts-shared.mjs)', args: ['src/scripts/test-ts-shared.mjs'] },
  { id: 'ze-route', kind: 'node', label: 'ZE route guide tests (test-ze-route.mjs)', args: ['src/scripts/test-ze-route.mjs'] },
  { id: 'ze-route-nav', kind: 'node', label: 'ZE route nav tests (test-ze-route-nav.mjs)', args: ['src/scripts/test-ze-route-nav.mjs'] },
  { id: 'ze-route-world', kind: 'node', label: 'ZE route world tests (test-ze-route-world.mjs)', args: ['src/scripts/test-ze-route-world.mjs'] },
  { id: 'entity-io', kind: 'node', label: 'Entity I/O selftest (check-entity-io.mjs)', args: ['src/scripts/check-entity-io.mjs'] },
  { id: 'start-solid', kind: 'node', label: 'Entity start_solid contract (check-entity-start-solid.mjs)', args: ['src/scripts/check-entity-start-solid.mjs'] },
  { id: 'vscript', kind: 'node', label: 'VScript interpreter tests (test-vscript.mjs)', args: ['src/scripts/test-vscript.mjs'] },
];

/** L3a：三端 TypeScript 类型检查（支持 `--skip-wasm` 忽略未生成的 `pkg/websurf*` 导入）。 */
export function buildTypecheckSteps() {
  return APPS.map((app) => ({
    id: `tsc-${app}`,
    kind: 'tsc',
    app,
    label: `apps/${app} typecheck`,
  }));
}

/** L3b：三端 TS 产物构建 + 共享产物指纹一致性门禁。 */
export function buildTsBundleSteps() {
  return [
    ...APPS.map((app) => ({
      id: `build-ts-${app}`,
      kind: 'npm',
      label: `apps/${app} build:ts`,
      args: ['--prefix', `apps/${app}`, 'run', 'build:ts'],
    })),
    {
      id: 'shared-artifacts',
      kind: 'node',
      label: 'Shared artifacts gate (check-shared-artifacts.mjs)',
      args: ['src/scripts/check-shared-artifacts.mjs'],
    },
  ];
}
