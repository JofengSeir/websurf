/** 物理路径幽灵回放控制器（时间轴、A/B 区间、变速循环播放与状态查询）。 */

import type { PathGhostSample, PathRecorder } from './path-recorder.js';

export interface PathGhostStatus {
  visible: boolean;
  playing: boolean;
  speed: number;
  loop: boolean;
  ratio: number;
  elapsedMs: number;
  durationMs: number;
  renderIndex: number;
  renderCount: number;
  tickIndex: number;
  tickCount: number;
  renderPosture: string;
  tickPosture: string;
  gapHu: number | null;
  rangeStartMs: number | null;
  rangeEndMs: number | null;
}

export class PathGhostSession {
  private tMs: number | null = null;
  private playing = false;
  private lastMs = 0;
  private speed = 1;
  private loop = true;
  private rangeA: number | null = null;
  private rangeB: number | null = null;

  constructor(
    private readonly recorder: PathRecorder,
    private readonly markDirty: () => void,
  ) {}

  private bounds(range: { startMs: number; endMs: number }): { minMs: number; maxMs: number } {
    const minMs = this.rangeA !== null
      ? Math.max(range.startMs, Math.min(range.endMs, this.rangeA))
      : range.startMs;
    const rawMax = this.rangeB !== null
      ? Math.max(range.startMs, Math.min(range.endMs, this.rangeB))
      : range.endMs;
    const maxMs = rawMax > minMs ? rawMax : range.endMs;
    return { minMs, maxMs };
  }

  private currentTMs(range: { startMs: number; endMs: number }): number {
    if (this.tMs === null) return range.endMs;
    return Math.max(range.startMs, Math.min(range.endMs, this.tMs));
  }

  sync(): { render: PathGhostSample | null; tick: PathGhostSample | null } {
    const range = this.recorder.timeRange();
    if (!range) return this.recorder.updateGhostsAt(null, { hideWhileRecording: true });
    const tMs = this.currentTMs(range);
    return this.recorder.updateGhostsAt(tMs, { hideWhileRecording: true });
  }

  onRecordStart(): void {
    this.playing = false;
    this.sync();
  }

  onRecordStop(): void {
    const range = this.recorder.timeRange();
    this.tMs = range ? range.endMs : null;
    this.playing = false;
    this.sync();
  }

  reset(): void {
    this.playing = false;
    this.tMs = null;
    this.rangeA = null;
    this.rangeB = null;
  }

  stepFrame(now: number): boolean {
    if (!this.playing) return false;
    const range = this.recorder.timeRange();
    if (!range || range.durationMs <= 0 || this.recorder.isRecording) {
      this.playing = false;
      return false;
    }
    const dtMs = Math.max(0, Math.min(100, now - this.lastMs));
    this.lastMs = now;
    const { minMs, maxMs } = this.bounds(range);
    let nextT = this.currentTMs(range) + dtMs * this.speed;
    if (nextT >= maxMs) {
      if (this.loop && maxMs > minMs) {
        const span = maxMs - minMs;
        nextT = minMs + ((nextT - minMs) % span);
      } else {
        nextT = maxMs;
        this.playing = false;
      }
    } else if (nextT < minMs) {
      nextT = minMs;
    }
    this.tMs = nextT;
    this.sync();
    return true;
  }

  setVisible(visible: boolean): void {
    this.recorder.setGhostVisible(visible);
    this.sync();
    this.markDirty();
  }

  setRatio(ratio: number): void {
    this.playing = false;
    const range = this.recorder.timeRange();
    if (range) {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
      this.tMs = range.startMs + range.durationMs * clamped;
    }
    this.sync();
    this.markDirty();
  }

  setElapsedMs(elapsedMs: number): void {
    this.playing = false;
    const range = this.recorder.timeRange();
    if (range) {
      const clamped = Math.max(0, Math.min(range.durationMs, Number.isFinite(elapsedMs) ? elapsedMs : range.durationMs));
      this.tMs = range.startMs + clamped;
    }
    this.sync();
    this.markDirty();
  }

  step(line: 'render' | 'tick', delta: number): boolean {
    this.playing = false;
    const range = this.recorder.timeRange();
    if (!range) return false;
    const nextT = this.recorder.stepTimeFrom(line, this.currentTMs(range), delta);
    if (nextT === null) return false;
    this.tMs = nextT;
    this.sync();
    this.markDirty();
    return true;
  }

  seekEdge(edge: 'start' | 'end'): void {
    this.playing = false;
    const range = this.recorder.timeRange();
    if (!range) return;
    const { minMs, maxMs } = this.bounds(range);
    this.tMs = edge === 'start' ? minMs : maxMs;
    this.sync();
    this.markDirty();
  }

  setSpeed(speed: number): void {
    if (!Number.isFinite(speed)) return;
    this.speed = Math.max(0.05, Math.min(4, speed));
  }

  setLoop(loop: boolean): void {
    this.loop = loop;
  }

  setRangeA(): void {
    const range = this.recorder.timeRange();
    if (!range) return;
    const cur = this.currentTMs(range);
    this.rangeA = cur;
    if (this.rangeB !== null && this.rangeB <= cur) this.rangeB = null;
  }

  setRangeB(): void {
    const range = this.recorder.timeRange();
    if (!range) return;
    const cur = this.currentTMs(range);
    this.rangeB = cur;
    if (this.rangeA !== null && this.rangeA >= cur) this.rangeA = null;
  }

  clearRange(): void {
    this.rangeA = null;
    this.rangeB = null;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  togglePlay(): boolean {
    const range = this.recorder.timeRange();
    if (!range || range.durationMs <= 0 || this.recorder.isRecording) {
      this.playing = false;
      return false;
    }
    if (this.playing) {
      this.playing = false;
      return false;
    }
    const { minMs, maxMs } = this.bounds(range);
    const cur = this.currentTMs(range);
    this.tMs = cur >= maxMs - 0.5 || cur < minMs ? minMs : cur;
    this.playing = true;
    this.lastMs = performance.now();
    this.sync();
    this.markDirty();
    return true;
  }

  getStatus(): PathGhostStatus {
    const range = this.recorder.timeRange();
    const durationMs = range?.durationMs ?? 0;
    const tMs = range ? this.currentTMs(range) : null;
    const elapsedMs = range && tMs !== null ? Math.max(0, tMs - range.startMs) : 0;
    const ratio = durationMs > 0 ? Math.max(0, Math.min(1, elapsedMs / durationMs)) : 1;
    const samples = this.sync();
    const fmt = (s: PathGhostSample | null): string =>
      !s ? '无' : s.ducked ? (s.onGround ? '地面蹲' : '空中蹲') : s.onGround ? '地面站' : '空中站';
    const gapHu = samples.render && samples.tick
      ? Math.hypot(
          samples.render.pos[0] - samples.tick.pos[0],
          samples.render.pos[1] - samples.tick.pos[1],
          samples.render.pos[2] - samples.tick.pos[2],
        )
      : null;
    return {
      visible: this.recorder.isGhostVisible(),
      playing: this.playing,
      speed: this.speed,
      loop: this.loop,
      ratio,
      elapsedMs,
      durationMs,
      renderIndex: tMs !== null ? this.recorder.nodeIndexAt('render', tMs) : -1,
      renderCount: this.recorder.nodeCount('render'),
      tickIndex: tMs !== null ? this.recorder.nodeIndexAt('tick', tMs) : -1,
      tickCount: this.recorder.nodeCount('tick'),
      renderPosture: fmt(samples.render),
      tickPosture: fmt(samples.tick),
      gapHu,
      rangeStartMs: range && this.rangeA !== null ? Math.max(0, this.rangeA - range.startMs) : null,
      rangeEndMs: range && this.rangeB !== null ? Math.max(0, this.rangeB - range.startMs) : null,
    };
  }
}
