/**
 * 三端及未来删减端的共享能力清单（单一真相源，L1 门禁 `check-app-profiles.mjs` 直接读取本文件）。
 *
 * 铁律：
 * 1. 任何面向删减端（game / viewer / 未来新增端）的产品功能必须先落在 `src/` 并在此登记；
 * 2. 任意删减端声明的能力集合必须是 `debug` 的子集（`slim ⊆ debug`），确保在 debug 内可见可用；
 * 3. 删减端 `apps/<slim>/src/` 保持薄壳，允许存在的源码文件由 `SLIM_APP_SHELL_FILES` 显式列明。
 */

export interface FeatureSpec {
  /** 共享实现入口路径（相对仓库根，必须位于 `src/` 下）。 */
  readonly entry: string;
  /** 端源码内用于确认真实挂载的调用/引用锚点。 */
  readonly anchor: string;
}

export const FEATURE_REGISTRY = {
  renderPanel: {
    entry: 'src/renderer-shared/config/render-panel-ui.ts',
    anchor: 'buildRenderPanel(',
  },
  scenario: {
    entry: 'src/ts-shared/scenario/player.ts',
    anchor: 'bindScenarioPlayer(',
  },
  practice: {
    entry: 'src/ts-shared/gameplay/practice.ts',
    anchor: 'bindPractice(',
  },
  chatOverlay: {
    entry: 'src/ts-shared/dom/chat-overlay.ts',
    anchor: 'ChatOverlay',
  },
  observer: {
    entry: 'src/replay/observer/app.ts',
    anchor: 'startObserver(',
  },
  deployFreshness: {
    entry: 'src/ts-shared/app/deploy-freshness.ts',
    anchor: 'installDeployFreshness(',
  },
  featurePanels: {
    entry: 'src/ts-shared/app/feature-panels.ts',
    anchor: 'mountFeaturePanels(',
  },
  zeRouteGuide: {
    entry: 'src/renderer-shared/scene/ze-route-overlay.ts',
    anchor: 'createZeRouteOverlay(',
  },
} as const satisfies Record<string, FeatureSpec>;

export type FeatureId = keyof typeof FEATURE_REGISTRY;

/** 各端启用的共享能力子集；任意删减端都必须是 `debug` 的子集。 */
export const APP_FEATURES: Record<string, readonly FeatureId[]> = {
  debug: ['renderPanel', 'practice', 'scenario', 'chatOverlay', 'observer', 'deployFreshness', 'featurePanels', 'zeRouteGuide'],
  game: ['renderPanel', 'practice', 'scenario', 'chatOverlay', 'deployFreshness', 'featurePanels'],
  viewer: ['observer'],
};

/** 删减端 `apps/<slim>/src/` 允许存在的薄壳 `.ts` 文件清单（新增业务功能请落入 `src/` 并注册到 `FEATURE_REGISTRY`）。 */
export const SLIM_APP_SHELL_FILES: Record<string, readonly string[]> = {
  game: [
    'app.ts',
    'config/index.ts',
    'input/input-bridge.ts',
    'panel/panel-controller.ts',
    'renderer/renderer-main.ts',
    'worker/main.ts',
    'worker/render-worker.ts',
  ],
  viewer: [
    'app.ts',
    'worker/main.ts',
  ],
};
