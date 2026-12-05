import type { RendererContextAttrs } from './create-renderer.js';

export type LowLatencyMode = 'off' | 'latent' | 'subframe';

export interface FramePacerOptions {
  renderMode: 'worker' | 'main';
  supportsLatent?: boolean;
}

export interface FramePacerTickInfo {
  overshootSec: number;
  isLowRefresh: boolean;
  mode: LowLatencyMode;
}

export interface FramePacerDispatchHooks {
  canRun(): boolean;
  preparePose?(nowMs: number): void;
  submitMain(): boolean;
  submitSubframe?(): boolean;
}

export interface FramePacerSnapshot {
  renderMode: 'worker' | 'main';
  glAttrs: RendererContextAttrs | null;
  lowRefreshDisplay: boolean;
  lowLatencyMode: LowLatencyMode;
  rafCount: number;
  rafDt: { p50: number; p95: number; p99: number; max: number };
  lastOvershootMs: number;
  peakFrameMs: number;
  lastLatentDelayMs: number;
  subFramesSubmitted: number;
  gpuQueue: unknown;
}

const PACER_DT_RING_CAP = 240;
const PACER_LOW_REFRESH_MS = 10.5;
const PACER_LOW_REFRESH_MIN_SAMPLES = 8;
const PACER_LATENT_MAX_DELAY_MS = 6;
const PACER_LATENT_MARGIN_MS = 7.0;
const PACER_SUBFRAME_MAX_PEAK_MS = 4.5;
const PACER_SUBFRAME_MARGIN_MS = 7.0;

/**
 * 三端共享的帧步调与低延迟呈递控制器（`game` / `debug` / `viewer` 共用）：
 * - 统一采集 rAF 帧间隔分布与低刷（60–90Hz）识别；
 * - 统一计算 rAF 唤醒过冲补偿（overshootSec）；
 * - 统一管理 60Hz 低延迟呈递策略（`latent` 晚采样 / `subframe` 帧中插帧 / `off`）与峰值耗时保护；
 * - 统一输出 `globalThis.__vbspPacing()` 诊断快照。
 */
export class FramePacer {
  private readonly renderMode: 'worker' | 'main';
  private readonly supportsLatent: boolean;
  private readonly rafDtRing = new Float64Array(PACER_DT_RING_CAP);
  private rafDtWriteIdx = 0;
  private rafDtCount = 0;
  private lastRafNow = 0;
  private rafEmaMs = 0;
  private rafEmaSamples = 0;
  private lastOvershootMs = 0;
  private peakFrameMs = 2.5;
  private lastLatentDelayMs = 0;
  private subFramesSubmitted = 0;
  private activeMode: LowLatencyMode = 'off';
  private glAttrs: RendererContextAttrs | null = null;
  private readonly pendingTimers: Array<ReturnType<typeof setTimeout>> = [];
  private readonly tickInfo: FramePacerTickInfo = {
    overshootSec: 0,
    isLowRefresh: false,
    mode: 'off',
  };

  constructor(opts: FramePacerOptions) {
    this.renderMode = opts.renderMode;
    this.supportsLatent = Boolean(opts.supportsLatent);
  }

  setGlAttrs(attrs: RendererContextAttrs | null): void {
    this.glAttrs = attrs;
  }

  recordFrameCost(frameMs: number): void {
    if (!Number.isFinite(frameMs) || frameMs <= 0) return;
    const clamped = Math.max(1, Math.min(12, frameMs));
    this.peakFrameMs =
      clamped > this.peakFrameMs ? clamped : this.peakFrameMs * 0.96 + clamped * 0.04;
  }

  cancelPending(): void {
    for (let i = 0; i < this.pendingTimers.length; i++) {
      clearTimeout(this.pendingTimers[i]);
    }
    this.pendingTimers.length = 0;
  }

  resetTiming(): void {
    this.cancelPending();
    this.lastRafNow = 0;
  }

  get isLowRefresh(): boolean {
    return this.rafEmaSamples >= PACER_LOW_REFRESH_MIN_SAMPLES && this.rafEmaMs > PACER_LOW_REFRESH_MS;
  }

  beginRaf(rafNowMs: number, frameNowMs: number, physStepSec?: number): FramePacerTickInfo {
    this.cancelPending();
    if (this.lastRafNow > 0) {
      const dt = rafNowMs - this.lastRafNow;
      if (dt > 0 && dt < 500) {
        this.rafDtRing[this.rafDtWriteIdx] = dt;
        this.rafDtWriteIdx = (this.rafDtWriteIdx + 1) % PACER_DT_RING_CAP;
        if (this.rafDtCount < PACER_DT_RING_CAP) this.rafDtCount++;
        this.rafEmaMs = this.rafEmaSamples === 0 ? dt : this.rafEmaMs * 0.9 + dt * 0.1;
        this.rafEmaSamples++;
      }
    }
    this.lastRafNow = rafNowMs;

    let overshootSec = 0;
    if (typeof physStepSec === 'number' && physStepSec > 0) {
      const diffMs = frameNowMs - rafNowMs;
      if (diffMs > 0 && diffMs < 50) {
        overshootSec = Math.min(diffMs / 1000, physStepSec * 1.5);
      }
    }
    this.lastOvershootMs = overshootSec * 1000;

    const lowRefresh = this.isLowRefresh;
    const mode = this.resolveMode(lowRefresh);
    this.activeMode = mode;

    this.tickInfo.overshootSec = overshootSec;
    this.tickInfo.isLowRefresh = lowRefresh;
    this.tickInfo.mode = mode;
    return this.tickInfo;
  }

  dispatch(hooks: FramePacerDispatchHooks): void {
    if (this.activeMode === 'latent' && this.supportsLatent) {
      const delayMs = Math.floor(
        Math.max(0, Math.min(PACER_LATENT_MAX_DELAY_MS, this.rafEmaMs - this.peakFrameMs - PACER_LATENT_MARGIN_MS)),
      );
      this.lastLatentDelayMs = delayMs;
      if (delayMs >= 2 && hooks.canRun()) {
        this.pendingTimers.push(
          setTimeout(() => {
            if (!hooks.canRun()) return;
            hooks.preparePose?.(performance.now());
            hooks.submitMain();
          }, delayMs),
        );
        return;
      }
      hooks.submitMain();
      return;
    }

    this.lastLatentDelayMs = 0;
    hooks.submitMain();

    if (
      this.activeMode === 'subframe' &&
      hooks.submitSubframe &&
      hooks.canRun() &&
      this.peakFrameMs < PACER_SUBFRAME_MAX_PEAK_MS
    ) {
      const offset = Math.round(this.rafEmaMs * 0.45);
      if (offset >= 4 && offset <= this.rafEmaMs - PACER_SUBFRAME_MARGIN_MS) {
        this.pendingTimers.push(
          setTimeout(() => {
            if (!hooks.canRun() || this.peakFrameMs >= 5.5) return;
            hooks.preparePose?.(performance.now());
            if (hooks.submitSubframe!()) this.subFramesSubmitted++;
          }, offset),
        );
      }
    }
  }

  snapshot(extra?: Record<string, unknown>): FramePacerSnapshot & Record<string, unknown> {
    const arr: number[] = [];
    const start = (this.rafDtWriteIdx - this.rafDtCount + PACER_DT_RING_CAP) % PACER_DT_RING_CAP;
    for (let i = 0; i < this.rafDtCount; i++) {
      arr.push(this.rafDtRing[(start + i) % PACER_DT_RING_CAP]);
    }
    arr.sort((a, b) => a - b);
    const pick = (p: number): number =>
      arr.length ? +arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(2) : 0;

    return {
      renderMode: this.renderMode,
      glAttrs: this.glAttrs,
      lowRefreshDisplay: this.isLowRefresh,
      lowLatencyMode: this.activeMode,
      rafCount: this.rafDtCount,
      rafDt: { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: pick(1) },
      lastOvershootMs: +this.lastOvershootMs.toFixed(2),
      peakFrameMs: +this.peakFrameMs.toFixed(2),
      lastLatentDelayMs: this.lastLatentDelayMs,
      subFramesSubmitted: this.subFramesSubmitted,
      gpuQueue: (globalThis as { __vbspGpuQueue?: unknown }).__vbspGpuQueue ?? null,
      ...extra,
    };
  }

  private resolveMode(isLowRefresh: boolean): LowLatencyMode {
    if (!isLowRefresh) return 'off';
    const ov = (globalThis as { __vbspLowLatencyMode?: unknown }).__vbspLowLatencyMode;
    if (ov === 'off') return 'off';
    if (ov === 'subframe') return 'subframe';
    if (ov === 'latent') return this.supportsLatent ? 'latent' : 'off';
    return this.supportsLatent ? 'latent' : 'off';
  }
}

export function installPacingDiag(pacer: FramePacer, extra?: () => Record<string, unknown>): void {
  (globalThis as { __vbspPacing?: () => unknown }).__vbspPacing = () =>
    pacer.snapshot(extra ? extra() : undefined);
}
