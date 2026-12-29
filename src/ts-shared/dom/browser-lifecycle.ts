/** 浏览器生命周期通用工具：地图重载防抖调度、关闭确认守卫与跨屏 DPR 轮询。 */

interface MapLoadRequest {
  file: File;
  finish: (loaded: boolean) => void;
}

/** 同一渲染会话串行换图。只排队最后一次选择，在轮到它时才读取文件字节。 */
export function createMapLoader(opts: {
  load: (file: File) => Promise<void>;
  onError: (error: unknown) => void;
  onNoMap: () => void;
  /** 观察端解析失败时可能仍显示原场景，重载应继续指向原文件。 */
  hasPreviousScene?: () => boolean;
  delayMs?: number;
}) {
  let loaded: File | null = null;
  let active: File | null = null;
  let pending: MapLoadRequest | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  async function run(request: MapLoadRequest): Promise<void> {
    active = request.file;
    let success = false;
    try {
      await opts.load(request.file);
      loaded = request.file;
      success = true;
    } catch (error) {
      if (!opts.hasPreviousScene?.()) loaded = null;
      opts.onError(error);
    } finally {
      active = null;
      request.finish(success);
      if (pending) {
        const next = pending;
        pending = null;
        void run(next);
      }
    }
  }

  function open(file: File): Promise<boolean> {
    cancelTimer();
    return new Promise(resolve => {
      const job = { file, finish: resolve };
      if (!active) void run(job);
      else {
        pending?.finish(false);
        pending = job;
      }
    });
  }

  function scheduleReload(): void {
    cancelTimer();
    // 待开始的请求本来就会读取最新配置，不必再排一次。
    if (pending) return;
    timer = setTimeout(() => {
      timer = undefined;
      const file = active ?? loaded;
      if (file) void open(file);
      else opts.onNoMap();
    }, opts.delayMs ?? 250);
  }

  return { open, scheduleReload, get file() { return pending?.file ?? active ?? loaded; } };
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
