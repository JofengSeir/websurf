/**
 * 帧运行期上下文（T-P2-1）：把帧预算等级、上一帧帧时这些「每帧变、跨模块读」的值
 * 从 `globalThis.__vbsp*` 隐式总线收口成显式对象，由 `RenderSession` 持有并作为参数下传。
 *
 * ## 为什么
 *
 * 原先 `render-session.ts` 每帧往 `globalThis` 写 `__vbspBudgetLevel` / `__vbspLastFrameDtMs`，
 * `water.ts` 与 `post-fx.ts` 各自读——数据流不可追、读点分散，也没有类型约束（谁都能写任意值）。
 * 收口后：**生产读点只认参数**；`globalThis` 只在「没拿到上下文」时当逃生舱（CDP / 外部调试脚本），
 * 以及末梢的**只写**诊断镜像。
 *
 * ## 边界（本卡只收口 5 个键，其余 ~189 个 `__vbsp*` 不动）
 *
 * - `waterInject` 是**材质对象上的标志**（`water.ts` 写 `material.__vbspWaterInject`、
 *   `bumpmap.ts` 读），不是 globalThis 总线。字段留着只为让上下文完整描述一帧的水面输入，
 *   运行期不从它读值，末梢镜像也不带它。
 * - `outputGamma22` 是**载入前**逃生舱：`lightmap-shader.ts` 在 import 时就要决定往源码里
 *   塞哪段输出编码，那时还没有 RenderSession，所以只提供 `outputGamma22Enabled()` 给着色器
 *   模块调用，不走运行期传递。
 * - `waterForcePass` 是预热专用：运行期恒 undefined，预热帧临时置 'mirror'。
 *
 * `RenderSession` 末梢调 `mirrorFrameContext()` 把快照并进 `globalThis.__vbspDebug`，并继续写
 * 旧的三个全局键（`drop-recorder.ts` 与外部 CDP 脚本还在读），但生产逻辑不再读回。
 */

/** 帧预算最大等级（0=正常，1=降级，2=重载）。 */
export const MAX_BUDGET_LEVEL = 2;

/** 一帧的运行期上下文。字段由 `RenderSession.frame()` 每帧更新。 */
export interface RenderFrameContext {
  /** 当前帧预算等级，夹在 0..MAX_BUDGET_LEVEL（见 `clampBudgetLevel`）。 */
  budgetLevel: number;
  /** 上一帧的 dt（ms）；0 = 未知（预热后首帧 / 非法值）。 */
  lastFrameDtMs: number;
  /**
   * 低刷屏（≈60Hz）判定：`RenderSession` 用平滑后的帧间隔得出，仅在 `budgetLevel === 0` 时
   * 让水体/泛光跑满帧。**单帧瞬态**，和预测字段一样不进 `__vbspDebug` 镜像。
   */
  lowRefresh: boolean;
  /** 预热逃生舱：本帧只跑指定的一趟水面整场景 RT。运行期 undefined。 */
  waterForcePass?: 'refr' | 'mirror';
  /** 跨通道错峰令牌：本帧已执行过重型离屏渲染或大规模索引重建，后续可选通道顺延 1 帧。 */
  heavyPassUsed: boolean;
  /** 预测预算（PB-2）：本帧是否启用前瞻预算控制器（开关、负载表与 PVS 齐备时才为 true）。 */
  predictiveActive: boolean;
  /** 预测预算：本帧跳过水面整场景 RT（预计超槽 或 高速弯中让路）。 */
  predSkipWaterRt: boolean;
  /** 预测预算：本帧抑制「每 12 帧强跑一次水面 RT」的强制补跑。 */
  predSuppressWaterForce: boolean;
  /** 预测预算：本帧跳过泛光重画窗口。 */
  predSkipBloom: boolean;
  /** 上一帧水面 pass 实测耗时（ms）；0 = 未知/本帧没跑。 */
  lastWaterPassMs: number;
  /** 上一帧泛光 pass 实测耗时（ms）；0 = 未知/本帧没跑。 */
  lastBloomPassMs: number;
  /** 水面材质的注入标志（材质对象级，见文件头「边界」）。 */
  waterInject: boolean;
  /** 输出是否走 gamma 2.2 编码（载入前决定，见文件头「边界」）。 */
  outputGamma22: boolean;
}

/**
 * 新上下文：预算 0、dt 未知、无强制 pass、预测预算全关。
 * 预测字段是**单帧瞬态**：每帧由 `RenderSession.frame()` 写入、被水面/泛光读一次，
 * 因此不参与 `mirrorFrameContext()` 的只写镜像。
 */
export function createRenderFrameContext(): RenderFrameContext {
  return {
    budgetLevel: 0,
    lastFrameDtMs: 0,
    lowRefresh: false,
    heavyPassUsed: false,
    predictiveActive: false,
    predSkipWaterRt: false,
    predSuppressWaterForce: false,
    predSkipBloom: false,
    lastWaterPassMs: 0,
    lastBloomPassMs: 0,
    waterInject: false,
    outputGamma22: true,
  };
}

/** 预算等级归一化：非有限数 → 0；否则向下取整并夹 0..2（与原 `water.ts` 内联逻辑一致）。 */
export function clampBudgetLevel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_BUDGET_LEVEL, Math.floor(value)));
}

/** 上一帧 dt 归一化：非有限 / 非正 → 0（0 = 未知，预算判断按「没掉槽」处理）。 */
export function clampLastFrameDt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/** 逃生舱：`__vbspBudgetLevel`——没有上下文时的回落入口。 */
export function readBudgetLevelEscapeHatch(): number {
  return clampBudgetLevel((globalThis as { __vbspBudgetLevel?: unknown }).__vbspBudgetLevel);
}

/** 逃生舱：`__vbspLastFrameDtMs`——没有上下文时的回落入口。 */
export function readLastFrameDtEscapeHatch(): number {
  return clampLastFrameDt((globalThis as { __vbspLastFrameDtMs?: unknown }).__vbspLastFrameDtMs);
}

/** 逃生舱：`__vbspWaterForcePass`（只认 'refr'/'mirror'，其余当 undefined）。 */
export function readWaterForcePassEscapeHatch(): 'refr' | 'mirror' | undefined {
  const v = (globalThis as { __vbspWaterForcePass?: unknown }).__vbspWaterForcePass;
  return v === 'refr' || v === 'mirror' ? v : undefined;
}

/**
 * 输出是否走 gamma 2.2 编码。**只在模块载入期读一次**（`lightmap-shader.ts` 拼源码时）；
 * `render-prefs.ts` 的 `applyRenderDebugSwitches` 必须在建材质之前写这个开关。
 */
export function outputGamma22Enabled(): boolean {
  return (globalThis as { __vbspOutputGamma22?: unknown }).__vbspOutputGamma22 !== false;
}

/**
 * 末梢镜像（**只写**）：把本帧的运行期字段并进 `globalThis.__vbspDebug`，并继续写旧的
 * `__vbspBudgetLevel` / `__vbspLastFrameDtMs` / `__vbspWaterForcePass`——`drop-recorder.ts`
 * 与外部 CDP 脚本还在读，生产逻辑不再读回。
 *
 * 零分配约定（本卡）：`__vbspDebug` 已存在时**原地更新**两个字段（复用同一对象），不再每帧
 * `Object.assign` 出快照对象；只镜像「每帧真的会变」的两项，`lowRefresh` 等单帧瞬态字段
 * 与预测字段一律不进镜像（`test-ts-shared.mjs` 有断言）。
 *
 * `__vbspWaterForcePass` 是预热专用键（运行期应为 undefined）：只在有值时写，无值且键存在时
 * 清一次——稳态下不再每帧 `delete`，避免 V8 隐藏类去优化。
 */
export function mirrorFrameContext(ctx: RenderFrameContext): void {
  const g = globalThis as {
    __vbspBudgetLevel?: number;
    __vbspLastFrameDtMs?: number;
    __vbspWaterForcePass?: 'refr' | 'mirror';
    __vbspDebug?: Record<string, unknown>;
  };
  g.__vbspBudgetLevel = ctx.budgetLevel;
  g.__vbspLastFrameDtMs = ctx.lastFrameDtMs;
  const debug = g.__vbspDebug;
  if (debug && typeof debug === 'object') {
    debug.budgetLevel = ctx.budgetLevel;
    debug.lastFrameDtMs = ctx.lastFrameDtMs;
  } else {
    g.__vbspDebug = { budgetLevel: ctx.budgetLevel, lastFrameDtMs: ctx.lastFrameDtMs };
  }
  if (ctx.waterForcePass) {
    g.__vbspWaterForcePass = ctx.waterForcePass;
  } else if (g.__vbspWaterForcePass !== undefined) {
    delete g.__vbspWaterForcePass;
  }
}
