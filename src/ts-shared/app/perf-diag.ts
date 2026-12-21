/** 低帧自检与帧间隔环形统计：仅在持续低帧时输出 GPU/视口/内存诊断，正常运行时零日志与零分配。 */

export interface LowFpsMonitor {
  /** 每帧记录一次帧间隔（ms）。 */
  recordFrameDelta(deltaMs: number): void;
  /** 每秒 FPS 采样后调用：低于阈值时累积连续低帧次数并在达标时输出诊断，否则清零连续计数。 */
  reportSample(fps: number, now: number): void;
}

export interface LowFpsMonitorOptions {
  /** 仅在场景就绪后触发诊断（加载/合并期掉帧不误报）。 */
  isSceneReady: () => boolean;
  /** 可选 FPS 显示元素，告警时写入悬停诊断详情与告警图标。 */
  getFpsEl?: () => HTMLElement | null;
  /** 低帧告警阈值（默认 50 FPS）。 */
  thresholdFps?: number;
  /** 连续低帧秒数阈值（默认 3）。 */
  streakThreshold?: number;
  /** 两次诊断输出的最小间隔（ms，默认 8000）。 */
  cooldownMs?: number;
  /** 帧间隔环形缓冲长度（默认 120）。 */
  bufferSize?: number;
}

export function createLowFpsMonitor(opts: LowFpsMonitorOptions): LowFpsMonitor {
  const thresholdFps = opts.thresholdFps ?? 50;
  const streakThreshold = opts.streakThreshold ?? 3;
  const cooldownMs = opts.cooldownMs ?? 8000;
  const bufferSize = opts.bufferSize ?? 120;

  let lowFpsWarnedAt = 0;
  let lowFpsStreak = 0;
  const frameDeltas = new Float64Array(bufferSize);
  const sortedFrameDeltas = new Float64Array(bufferSize);
  let frameDeltaAt = 0;
  let frameDeltaCount = 0;

  return {
    recordFrameDelta(deltaMs: number): void {
      frameDeltas[frameDeltaAt] = deltaMs;
      frameDeltaAt = (frameDeltaAt + 1) % frameDeltas.length;
      if (frameDeltaCount < frameDeltas.length) frameDeltaCount++;
    },
    reportSample(fps: number, now: number): void {
      if (fps >= thresholdFps) {
        lowFpsStreak = 0;
        return;
      }
      if (!opts.isSceneReady()) return;
      lowFpsStreak++;
      if (lowFpsStreak < streakThreshold || now - lowFpsWarnedAt < cooldownMs) return;
      lowFpsWarnedAt = now;
      lowFpsStreak = 0;

      const count = frameDeltaCount;
      const sorted = sortedFrameDeltas.subarray(0, count);
      sorted.set(frameDeltas.subarray(0, count));
      sorted.sort();
      const median = count ? sorted[Math.floor(count / 2)] : 0;

      let gpu = '?';
      try {
        const canvas = document.querySelector('canvas');
        const gl = canvas?.getContext('webgl2') as WebGL2RenderingContext | null;
        const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
        gpu = dbg ? String(gl!.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : 'unmasked-unavailable';
      } catch {
        /* 无法读取 WebGL 调试信息时忽略 */
      }

      const canvas = document.querySelector('canvas');
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
      const info = {
        fps,
        frameMs: +median.toFixed(2),
        gpu,
        canvas: canvas ? `${canvas.width}x${canvas.height}` : 'none',
        cssSize: `${innerWidth}x${innerHeight}`,
        dpr: devicePixelRatio,
        visible: document.visibilityState,
        focused: document.hasFocus(),
        heapMB: mem ? +(mem.usedJSHeapSize / 1048576).toFixed(0) : undefined,
      };
      console.warn('[perf] 低帧自检', info);
      const fpsEl = opts.getFpsEl?.() ?? null;
      if (fpsEl) {
        const hint = /swiftshader|software|basic render/i.test(info.gpu)
          ? '软件渲染（浏览器没启用 GPU：设置 → 系统和性能 → 使用硬件加速 → 重启浏览器）'
          : /intel/i.test(info.gpu)
            ? '核显渲染'
            : info.visible !== 'visible'
              ? '页面在后台被限帧'
              : !info.focused
                ? '窗口未聚焦（浏览器可能限帧）'
                : `GPU: ${info.gpu}`;
        fpsEl.title = `${JSON.stringify(info, null, 2)}\n${hint}`;
        fpsEl.textContent = `${fps} FPS ⚠`;
      }
    },
  };
}
