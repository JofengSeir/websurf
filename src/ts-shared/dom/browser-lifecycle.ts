/** 浏览器生命周期通用工具：地图重载防抖调度、关闭确认守卫与跨屏 DPR 轮询。 */

/** 地图重载防抖调度器选项：把批量写入 `apply === 'rebuild'` 渲染项的多次触发合并为一次地图重建（默认 250ms）。 */
export interface MapReloadSchedulerOptions<T> {
  getFile: () => T | null;
  onReload: (file: T) => void | Promise<void>;
  onNoMap?: () => void;
  delayMs?: number;
}

export function createMapReloadScheduler<T>(opts: MapReloadSchedulerOptions<T>): {
  schedule: () => void;
  cancel: () => void;
} {
  const delayMs = opts.delayMs ?? 250;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const schedule = (): void => {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      const file = opts.getFile();
      if (!file) {
        opts.onNoMap?.();
        return;
      }
      void opts.onReload(file);
    }, delayMs);
  };
  return { schedule, cancel };
}

/** 关闭确认（`beforeunload`）的唯一判据。 */
export interface CloseGuardState {
  /** 已装载地图（三端各自的「当前地图」状态）。 */
  hasMap: boolean;
  /** 记录 / 录像回放会话进行中（仅 viewer 会传）。 */
  hasSession?: boolean;
}

/** 是否该在关闭 / 刷新时弹确认框。 */
export function shouldConfirmClose(state: CloseGuardState): boolean {
  return state.hasMap || state.hasSession === true;
}

/** 统一在 window 上注册 beforeunload 关闭确认守卫，返回卸载函数。 */
export function installCloseGuard(getState: () => CloseGuardState, beforeCheck?: () => void): () => void {
  const onBeforeUnload = (e: BeforeUnloadEvent): void => {
    beforeCheck?.();
    if (!shouldConfirmClose(getState())) return;
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => window.removeEventListener('beforeunload', onBeforeUnload);
}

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

/** 创建跨屏 DPR 轮询器：三端共用的 `devicePixelRatio` 变化检测。 */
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
