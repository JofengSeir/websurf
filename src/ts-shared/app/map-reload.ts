/** 三端统一的地图重载防抖调度器（原在 debug / game / viewer 各自复制粘贴的 scheduleMapReload）：把批量写入 `apply === 'rebuild'` 渲染项的多次触发合并为一次地图重建（默认 250ms），无已载入地图时通过 `onNoMap` 如实提示。 */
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
