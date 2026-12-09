/** 跨屏 DPR 轮询器：三端共用的 `devicePixelRatio` 变化检测。 */

/** 默认每多少次 `poll` 才真正读一次 `devicePixelRatio`。 */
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

/** 创建 dpr 轮询器。 */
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
