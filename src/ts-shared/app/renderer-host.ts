/**
 * 渲染层宿主的最小结构端口：
 * - `RendererSessionHost`：`RendererMainBase` 实际使用的 `RenderSession` 能力子集；
 * - `RendererBrushVisibilityHost`：基座实际使用的 `BrushEntityVisibility` 能力子集。
 *
 * ts-shared 不反向依赖 renderer-shared；具体实现类型由渲染层通过模块增强登记到 `RendererHostBindings`，
 * 并在 renderer-shared 侧用编译期断言保证实现满足这些端口，签名漂移会在 tsc 报错。
 */
import type { LightingAnchor } from './render-entity-cmd.js';
import type {
  ColorCorrectionChange,
  ThrusterState,
  TonemapChange,
  WorldTextUpdate,
} from '../entity/types.js';
import type { LightingMode } from './lighting-mode.js';

/** 基座可转交给会话的动态实体组最小形状（Three.js Group 与 BrushEntityVisibility 的 GroupLike 均满足）。 */
export interface RendererDynamicGroup {
  readonly position: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    set(x: number, y: number, z: number): void;
  };
  readonly rotation?: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    set(x: number, y: number, z: number): void;
  };
}

/** `RendererMainBase` 依赖的最小渲染会话端口（返回值只保留基座实际消费的部分）。 */
export interface RendererSessionHost {
  getLightingMode(): LightingMode;
  registerDynamicEntityGroup(entityIndex: number, group: RendererDynamicGroup): void;
  unregisterDynamicEntityGroup(entityIndex: number): void;
  setEffectSize(kind: 'beam-width' | 'smoke-size' | 'smoke-opacity', entityIndex: number, size: number): void;
  setWorldText(entityIndex: number, update: Partial<WorldTextUpdate>): void;
  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void;
  setEntityRotation(entityIndex: number, angles: readonly [number, number, number]): void;
  setSpriteVisible(entityIndex: number, visible: boolean): void;
  setBeamVisible(entityIndex: number, visible: boolean): void;
  setDynamicLightActive(entityIndex: number, active: boolean): void;
  setLightStyle(style: number, pattern: string): void;
  setParticleActive(entityIndex: number, active: boolean): void;
  setSmokeActive(entityIndex: number, active: boolean): void;
  setScriptOverlay(material: string | null): void;
  cloneExtraEntity(
    srcIndex: number,
    dstIndex: number,
    offset: readonly [number, number, number],
    anchors?: readonly [number | null, number | null],
    rotation?: readonly [number, number, number],
    pivot?: readonly [number, number, number],
    lighting?: LightingAnchor,
  ): void;
  removeExtraEntity(entityIndex: number): void;
  resetRoundVisualState(): void;
  applyColorCorrectionChange(change: ColorCorrectionChange): void;
  applyTonemapChange(change: TonemapChange): void;
  /** 可选推进器状态钩子；会话尚未实现时基座静默跳过。 */
  setThruster?(entityIndex: number, state: ThrusterState): void;
}

/** `RendererMainBase` 依赖的最小刷子实体显隐/位移端口。 */
export interface RendererBrushVisibilityHost {
  setEntityHidden(entityIndex: number, hidden: boolean): void;
  setEntityOffset(entityIndex: number, offset: [number, number, number]): void;
  setEntityRotation(entityIndex: number, angles: [number, number, number]): void;
  setCloneObserver(observer: ((entityIndex: number, group: RendererDynamicGroup) => void) | null): void;
  cloneEntityGroup(
    srcEntityIndex: number,
    dstEntityIndex: number,
    offset: [number, number, number],
    rotation?: [number, number, number],
  ): RendererDynamicGroup | null;
  removeEntityGroup(entityIndex: number): void;
}

/**
 * 渲染层具体实现类型登记处：renderer-shared 通过模块增强补充 `session` / `brushVisibility` 字段，
 * 使子类继续看到完整类 API；未登记时基座字段回退到最小端口。
 */
export interface RendererHostBindings {}

export type RendererSessionSlot = RendererHostBindings extends { session: infer S } ? S : RendererSessionHost;

export type RendererBrushVisibilitySlot = RendererHostBindings extends { brushVisibility: infer V }
  ? V
  : RendererBrushVisibilityHost;
