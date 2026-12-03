/**
 * 输入层：把设备像素增量与 Q/E 转向折算成物理层消费的等效鼠标增量。
 *
 * 上下游：各工程 `app.ts` 的输入段（`bindAdaptiveMouseDelta` 绑定的鼠标事件与逐帧 Q/E 检查）
 * 调用本模块，再把结果经 `feedInput` 交给主线程物理线（物理只有这一份输入，角度单一来源）。
 *
 * 两条口径（不可混用）：
 * - 真实鼠标：原始像素增量**先乘 `sensitivity`**再钳制 → `layerMouseDelta`
 * - Q/E 转向：折算成等效像素增量，**不乘 `sensitivity`**（角速度是固定值）→ `qeEquivalentDx`
 *
 * 为什么灵敏度只在这一层乘：物理侧的 `sensitivity` 参数被
 * `src/ts-shared/phys/params.ts` 的 `buildPhysicsParams` 固定写死为 `1`，真实灵敏度
 * 只在这里乘入一次。这样改灵敏度不会让权威端与预测端拿到不同的物理参数。
 * Rust 侧 `PhysWorld::step_core` 仍会乘 `params.sensitivity`，此时值为 1、等于不缩放。
 */

/** 增量钳制上限（像素）。先乘灵敏度再钳制，所以原始上限之外还需要这一层兜底。 */
export const INPUT_CLAMP = 1000;

/** cs-movement 的 m_yaw（度/像素）。与 Rust `player::M_YAW` 数值相同，两侧各自持有字面量。 */
export const M_YAW = 0.022;

/** 原始鼠标像素增量 → 乘 `sensitivity` → 逐轴钳到 ±`INPUT_CLAMP`。不做取整。 */
export function layerMouseDelta(
  rawDx: number,
  rawDy: number,
  sensitivity: number,
): { dx: number; dy: number } {
  return {
    dx: Math.max(-INPUT_CLAMP, Math.min(INPUT_CLAMP, rawDx * sensitivity)),
    dy: Math.max(-INPUT_CLAMP, Math.min(INPUT_CLAMP, rawDy * sensitivity)),
  };
}

/**
 * Q/E 转向 → 等效鼠标像素增量（单帧量，正 = 右转）：`yawBindSpeed / M_YAW × dtF`。
 *
 * 折算后与真实鼠标走同一通道，因此 Q/E 也不需要物理侧额外处理。同样钳到
 * ±`INPUT_CLAMP`；按 144Hz（`dtF ≈ 6.94ms`）与 `yawBindSpeed = 720` 估算单帧约 227px，
 * 正常配置下不会触顶。
 */
export function qeEquivalentDx(yawBindSpeed: number, dtF: number): number {
  return Math.max(
    -INPUT_CLAMP,
    Math.min(INPUT_CLAMP, (yawBindSpeed / M_YAW) * dtF),
  );
}
/**
 * 自适应鼠标增量绑定：`pointerrawupdate` 优先，自动回退 `mousemove`。
 *
 * 为什么：`pointerrawupdate` 比 `mousemove` 更早、更高频地交付原始增量（Chrome 安全上下文
 * 可用）；一旦它真的产出过增量，就必须停用 `mousemove`，否则同一次鼠标移动会被两条事件各计
 * 一次、灵敏度翻倍。game/debug 原先各抄了一份同样的锁存逻辑，这里收成一份共享实现；
 * Pointer Lock 变化时调用 `resetRawLatch()` 复位锁存。
 */
export interface AdaptiveMouseEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  /** `window` 上有；自动探测 `pointerrawupdate` 时同时要求安全上下文。 */
  isSecureContext?: boolean;
}

export interface AdaptiveMouseDeltaOptions {
  /** 有增量时回调（原始像素增量，未乘灵敏度；调用方自行缩放入队）。 */
  onDelta(movementX: number, movementY: number): void;
  /** 事件到达时求值：false 直接丢弃（未锁定 / 回放中等）。 */
  isActive(): boolean;
  /** 事件目标，默认 `window`（单测可注入假目标）。 */
  target?: AdaptiveMouseEventTarget;
  /** 是否走 `pointerrawupdate`；默认按目标上的属性 + 安全上下文自动探测。 */
  rawUpdateSupported?: boolean;
}

export interface AdaptiveMouseDeltaBinding {
  /** 复位「`pointerrawupdate` 已接管」锁存（Pointer Lock 变化时调用）。 */
  resetRawLatch(): void;
  /** 解绑全部监听。 */
  dispose(): void;
}

export function bindAdaptiveMouseDelta(opts: AdaptiveMouseDeltaOptions): AdaptiveMouseDeltaBinding {
  const target = opts.target ?? (window as unknown as AdaptiveMouseEventTarget);
  const rawSupported =
    opts.rawUpdateSupported ?? ('onpointerrawupdate' in target && Boolean(target.isSecureContext));
  let rawMouseActive = false;
  const onRaw = (event: Event): void => {
    if (!opts.isActive()) return;
    const pe = event as PointerEvent;
    if (pe.movementX === 0 && pe.movementY === 0) return;
    rawMouseActive = true;
    opts.onDelta(pe.movementX, pe.movementY);
  };
  const onMove = (event: Event): void => {
    if (!opts.isActive() || rawMouseActive) return;
    const me = event as MouseEvent;
    opts.onDelta(me.movementX, me.movementY);
  };
  if (rawSupported) target.addEventListener('pointerrawupdate', onRaw);
  target.addEventListener('mousemove', onMove);
  return {
    resetRawLatch(): void {
      rawMouseActive = false;
    },
    dispose(): void {
      if (rawSupported) target.removeEventListener('pointerrawupdate', onRaw);
      target.removeEventListener('mousemove', onMove);
    },
  };
}
