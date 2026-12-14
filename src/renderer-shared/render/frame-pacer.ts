import type { RendererContextAttrs } from './create-renderer.js';

export interface FramePacerOptions {
  renderMode: 'worker' | 'main';
}

export interface FramePacerTickInfo {
  overshootSec: number;
  isLowRefresh: boolean;
}

export interface FramePacerSnapshot {
  renderMode: 'worker' | 'main';
  glAttrs: RendererContextAttrs | null;
  lowRefreshDisplay: boolean;
  rafCount: number;
  rafDt: { p50: number; p95: number; p99: number; max: number };
  lastOvershootMs: number;
}

const PACER_DT_RING_CAP = 240;
const PACER_LOW_REFRESH_MS = 10.5;
const PACER_LOW_REFRESH_MIN_SAMPLES = 8;
// 连续稳定的周期才视为切屏，排除载图等偶发长帧。
const PACER_SWITCH_MAX_MS = 25;
const PACER_SWITCH_TOLERANCE = 0.15;

/** 记录 rAF 节奏，提供相机回溯时间与低刷判定。绘制由宿主在当前帧直接提交。 */
export class FramePacer {
  private readonly renderMode: 'worker' | 'main';
  private readonly rafDtRing = new Float64Array(PACER_DT_RING_CAP);
  private rafDtWriteIdx = 0;
  private rafDtCount = 0;
  private lastRafNow = 0;
  private rafEmaMs = 0;
  private rafEmaSamples = 0;
  private candidateMs = 0;
  private candidateCount = 0;
  private lastOvershootMs = 0;
  private glAttrs: RendererContextAttrs | null = null;
  private readonly tickInfo: FramePacerTickInfo = {
    overshootSec: 0,
    isLowRefresh: false,
  };

  constructor(opts: FramePacerOptions) {
    this.renderMode = opts.renderMode;
  }

  setGlAttrs(attrs: RendererContextAttrs | null): void {
    this.glAttrs = attrs;
  }

  resetTiming(): void {
    this.lastRafNow = 0;
    this.candidateCount = 0;
  }

  get isLowRefresh(): boolean {
    return this.rafEmaSamples >= PACER_LOW_REFRESH_MIN_SAMPLES && this.rafEmaMs > PACER_LOW_REFRESH_MS;
  }

  beginRaf(rafNowMs: number, frameNowMs: number, physStepSec = 0): FramePacerTickInfo {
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

    const elapsed = frameNowMs - rafNowMs;
    const overshootSec = physStepSec > 0 && elapsed > 0 && elapsed < 50
      ? Math.min(elapsed / 1000, physStepSec * 1.5) : 0;
    this.lastOvershootMs = overshootSec * 1000;
    this.tickInfo.overshootSec = overshootSec;
    this.tickInfo.isLowRefresh = this.isLowRefresh;
    return this.tickInfo;
  }

  private updateRafPeriod(dt: number): void {
    // 320 → 60 Hz 不能一直按掉帧丢弃，切回高刷也要尽快恢复高刷预算。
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

  snapshot(): FramePacerSnapshot {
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
      rafCount: this.rafDtCount,
      rafDt: { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: pick(1) },
      lastOvershootMs: +this.lastOvershootMs.toFixed(2),
    };
  }
}

export function installPacingDiag(pacer: FramePacer): void {
  (globalThis as { __vbspPacing?: () => FramePacerSnapshot }).__vbspPacing = () => pacer.snapshot();
}
