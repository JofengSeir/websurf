import type { RendererContextAttrs } from './create-renderer.js';
import { readRenderPrefs } from '../config/render-prefs.js';

export type LowLatencyMode = 'off' | 'latent';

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
  preparePose?(nowMs: number, overshootSec: number): void;
  submitMain(): boolean;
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
  gpuQueue: unknown;
}

const PACER_DT_RING_CAP = 240;
const PACER_LOW_REFRESH_MS = 10.5;
const PACER_LOW_REFRESH_MIN_SAMPLES = 8;
// 仅用接近常见显示周期的连续样本重新锁定，避免把载图卡顿当成可等待的帧预算。
const PACER_SWITCH_MAX_MS = 25;
const PACER_SWITCH_TOLERANCE = 0.15;
const PACER_LATENT_MAX_DELAY_MS = 10;
const PACER_LATENT_MARGIN_MS = 3.5;

/** 三端共享的帧步调与低延迟呈递控制器（`game` / `debug` / `viewer` 共用）： */
export class FramePacer {
  private readonly renderMode: 'worker' | 'main';
  private readonly supportsLatent: boolean;
  private readonly rafDtRing = new Float64Array(PACER_DT_RING_CAP);
  private rafDtWriteIdx = 0;
  private rafDtCount = 0;
  private lastRafNow = 0;
  private rafEmaMs = 0;
  private rafEmaSamples = 0;
  private candidateMs = 0;
  private candidateCount = 0;
  private lastOvershootMs = 0;
  private maxOvershootSec = 0;
  private peakFrameMs = 2.5;
  private lastLatentDelayMs = 0;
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
    this.candidateCount = 0;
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
        this.updateRafPeriod(dt);
      } else {
        this.candidateCount = 0;
      }
    }
    this.lastRafNow = rafNowMs;

    this.maxOvershootSec = physStepSec && physStepSec > 0 ? physStepSec * 1.5 : 0;
    const overshootSec = this.overshootAt(frameNowMs);
    this.lastOvershootMs = overshootSec * 1000;

    const lowRefresh = this.isLowRefresh;
    const mode = this.resolveMode(lowRefresh);
    this.activeMode = mode;

    this.tickInfo.overshootSec = alignedOvershoot(overshootSec);
    this.tickInfo.isLowRefresh = lowRefresh;
    this.tickInfo.mode = mode;
    return this.tickInfo;
  }

  /** 晚采样时重新计算实际经过的时间，合并的 rAF 以最新帧时间戳为准。 */
  private overshootAt(sampleNowMs: number): number {
    const elapsed = sampleNowMs - this.lastRafNow;
    return elapsed > 0 && elapsed < 50 ? Math.min(elapsed / 1000, this.maxOvershootSec) : 0;
  }

  private updateRafPeriod(dt: number): void {
    // 320 → 60 Hz 不能一直按掉帧丢弃，切回高刷也要尽快停止沿用旧的晚采样预算。
    const faster = dt * 1.8 < this.rafEmaMs;
    if (this.rafEmaSamples >= 4 && (dt > this.rafEmaMs * 1.8 || faster)) {
      if (dt > PACER_SWITCH_MAX_MS) {
        this.candidateCount = 0;
        return;
      }
      // 增加预算要求新周期稳定。缩短预算时允许高刷下的单帧、双帧间隔交替出现。
      const consistent = faster
        ? this.candidateMs < this.rafEmaMs
        : Math.abs(dt - this.candidateMs) <= this.candidateMs * PACER_SWITCH_TOLERANCE;
      if (this.candidateCount === 0 || !consistent) {
        this.candidateMs = dt;
        this.candidateCount = 1;
        return;
      }
      this.candidateCount++;
      this.candidateMs += (dt - this.candidateMs) / this.candidateCount;
      if (this.candidateCount < 3) return;
      this.rafEmaMs = this.candidateMs;
    } else {
      this.rafEmaMs = this.rafEmaSamples === 0 ? dt : this.rafEmaMs * 0.9 + dt * 0.1;
    }
    this.candidateCount = 0;
    this.rafEmaSamples++;
  }

  dispatch(hooks: FramePacerDispatchHooks): void {
    if (this.activeMode === 'latent' && this.supportsLatent) {
      const delayMs = Math.floor(
        Math.max(0, Math.min(PACER_LATENT_MAX_DELAY_MS, this.rafEmaMs - this.peakFrameMs - PACER_LATENT_MARGIN_MS)),
      );
      if (delayMs >= 2 && hooks.canRun()) {
        this.lastLatentDelayMs = delayMs;
        this.pendingTimers.push(
          setTimeout(() => {
            if (!hooks.canRun()) return;
            const sampleNow = performance.now();
            hooks.preparePose?.(sampleNow, alignedOvershoot(this.overshootAt(sampleNow)));
            hooks.submitMain();
          }, delayMs),
        );
        return;
      }
      this.lastLatentDelayMs = 0;
      hooks.submitMain();
      return;
    }

    this.lastLatentDelayMs = 0;
    hooks.submitMain();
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
      gpuQueue: (globalThis as { __vbspGpuQueue?: unknown }).__vbspGpuQueue ?? null,
      ...extra,
    };
  }

  private resolveMode(_isLowRefresh: boolean): LowLatencyMode {
    const ovGlobal = (globalThis as { __vbspLowLatencyMode?: unknown }).__vbspLowLatencyMode;
    const ov = typeof ovGlobal === 'string' ? ovGlobal : readRenderPrefs().debug.pacerMode;
    if (ov === 'latent') return this.supportsLatent ? 'latent' : 'off';
    return 'off';
  }
}

function alignedOvershoot(overshootSec: number): number {
  return (globalThis as { __vbspOvershootAlign?: boolean }).__vbspOvershootAlign === false ? 0 : overshootSec;
}

export function installPacingDiag(pacer: FramePacer, extra?: () => Record<string, unknown>): void {
  (globalThis as { __vbspPacing?: () => unknown }).__vbspPacing = () =>
    pacer.snapshot(extra ? extra() : undefined);
}
