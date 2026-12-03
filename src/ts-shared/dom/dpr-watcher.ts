/**
 * 跨屏 DPR 轮询器：三端共用的 `devicePixelRatio` 变化检测。
 *
 * 为什么需要它：把窗口拖到不同 DPI 的显示器时，浏览器只改 `devicePixelRatio`，**不派发
 * `resize`**（窗口的 CSS 像素尺寸可能完全没变），所以靠 `resize` 事件无法感知跨屏。三端原先
 * 各自在帧循环里手写「每 N 帧读一次 dpr、变了就 resize」的计数逻辑（game/debug 逐字重复，
 * viewer 在 HUD tick 里反查 renderer pixelRatio），这里收成一份。
 *
 * 本模块是纯逻辑：不依赖 Three / DOM 事件，`getDpr` 可注入（单测传假值即可），`poll()` 由各端
 * 的 rAF 循环调用。默认每 30 次 poll 才真正读一次 dpr（约 0.25–0.5s），避免每帧读属性。
 */

/** 默认每多少次 `poll()` 才真正读一次 `devicePixelRatio`。 */
export const DPR_CHECK_EVERY_DEFAULT = 30;

/** 读取当前 dpr 的默认实现（无 DOM 的宿主退化为 1）。 */
function defaultGetDpr(): number {
  return globalThis.devicePixelRatio || 1;
}

/** `createDprWatcher` 的返回值。 */
export interface DprWatcher {
  /** 由帧循环调用：每 `checkEvery` 次才读一次 dpr；读到变化就回调并返回 true。 */
  poll(): boolean;
  /** 最近一次读到的 dpr（构造时先读一次，保证有初值）。 */
  current(): number;
}

/**
 * 创建 dpr 轮询器。
 *
 * @param onChange dpr 变化时回调（参数为新 dpr；调用方按需重设画布/渲染器尺寸）
 * @param checkEvery 每多少次 `poll()` 读一次 dpr（默认 30；非法值按 1 处理）
 * @param getDpr dpr 读取函数（默认读 `globalThis.devicePixelRatio`；单测注入假值）
 */
export function createDprWatcher(
  onChange: (dpr: number) => void,
  checkEvery: number = DPR_CHECK_EVERY_DEFAULT,
  getDpr: () => number = defaultGetDpr,
): DprWatcher {
  const every = Math.max(1, Math.floor(checkEvery));
  let last = getDpr();
  let counter = 0;
  return {
    poll(): boolean {
      counter += 1;
      if (counter < every) return false;
      counter = 0;
      const cur = getDpr();
      if (cur === last) return false;
      last = cur;
      onChange(cur);
      return true;
    },
    current(): number {
      return last;
    },
  };
}
