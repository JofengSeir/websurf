/** 飞行轨迹录制 / 复播 / 预览状态机（从 debug RendererMain 解耦的独立控制器）。 */

import {
  FlightPathRecorder,
  type FlightFileMeta,
  type FlightLoadResult,
  type FlightPathStatus,
} from './flight-path.js';
import { FlightPathVisuals } from './flight-path-visuals.js';
import { formatFlightTrailLabel, type FlightStatusSnapshot } from './flight-status.js';

const DEG2RAD = Math.PI / 180;

export interface FlightPoseHold {
  x: number;
  y: number;
  z: number;
  yawRad: number;
  pitchRad: number;
}

export interface FlightPlaybackSnapshot {
  tMs: number;
  durationMs: number;
  speed: number;
  loop: boolean;
  paused: boolean;
}

export interface FlightSessionHost {
  getPoseHold(): FlightPoseHold | null;
  setPoseHold(hold: FlightPoseHold | null): void;
  clearPendingInput(): void;
  markNeedsRender(): void;
  showFlightStatus(): boolean;
}

interface FlightPlaybackState {
  tMs: number;
  speed: number;
  loop: boolean;
  paused: boolean;
  lastWallMs: number;
  holdBackup: FlightPoseHold | null;
}

export class FlightSessionController {
  readonly recorder = new FlightPathRecorder();
  readonly visuals = new FlightPathVisuals();
  private mapName = '';
  private previewRatio = 1;
  private playback: FlightPlaybackState | null = null;

  constructor(private readonly host: FlightSessionHost) {}

  syncVisuals(): void {
    const hideActive = this.recorder.isRecording || this.playback !== null;
    const label = this.host.showFlightStatus() ? formatFlightTrailLabel(this.getStatusSnapshot()) : null;
    this.visuals.update(this.recorder, this.previewRatio, hideActive, label);
  }

  rebuildTrail(): void {
    this.visuals.rebuildTrail(this.recorder);
  }

  startRecording(): void {
    this.stopPlayback();
    this.recorder.start(performance.now());
    this.visuals.rebuildTrail(this.recorder);
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  stopRecording(): void {
    this.recorder.stop();
    this.previewRatio = 1;
    this.visuals.rebuildTrail(this.recorder);
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  isRecording(): boolean {
    return this.recorder.isRecording;
  }

  clear(): void {
    this.stopPlayback();
    this.recorder.clear();
    this.previewRatio = 1;
    this.visuals.rebuildTrail(this.recorder);
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  getMapName(): string {
    return this.mapName;
  }

  setMapName(name: string): string {
    this.mapName = name;
    return this.mapName;
  }

  getStatus(): FlightPathStatus {
    return this.recorder.status();
  }

  getStatusSnapshot(): FlightStatusSnapshot {
    const status = this.recorder.status();
    const preview = this.getPreviewStatus();
    return {
      recording: status.recording,
      count: status.count,
      durationMs: status.durationMs,
      playback: this.getPlayback(),
      preview: { ratio: preview.ratio, tMs: preview.tMs, durationMs: preview.durationMs },
    };
  }

  exportJson(meta: FlightFileMeta = {}): string {
    return this.recorder.toJson({ map: this.mapName, ...meta });
  }

  loadJson(text: string): FlightLoadResult {
    const result = this.recorder.loadJson(text);
    this.previewRatio = 1;
    this.visuals.rebuildTrail(this.recorder);
    this.syncVisuals();
    this.host.markNeedsRender();
    return result;
  }

  play(opts: { speed?: number; loop?: boolean } = {}): boolean {
    if (this.recorder.count === 0) return false;
    this.playback = {
      tMs: 0,
      speed: Math.max(0.05, Math.min(opts.speed ?? 1, 16)),
      loop: opts.loop === true,
      paused: false,
      lastWallMs: performance.now(),
      holdBackup: this.host.getPoseHold(),
    };
    this.host.clearPendingInput();
    this.syncVisuals();
    this.host.markNeedsRender();
    return true;
  }

  pause(): void {
    if (this.playback) this.playback.paused = true;
  }

  resume(): void {
    const pb = this.playback;
    if (!pb) return;
    pb.paused = false;
    pb.lastWallMs = performance.now();
  }

  seek(tMs: number): void {
    const duration = this.recorder.durationMs;
    const t = Math.max(0, Math.min(Number.isFinite(tMs) ? tMs : 0, duration));
    const now = performance.now();
    const pb = this.playback;
    if (pb) {
      pb.tMs = t;
      pb.paused = true;
      pb.lastWallMs = now;
    } else {
      this.playback = {
        tMs: t,
        speed: 1,
        loop: false,
        paused: true,
        lastWallMs: now,
        holdBackup: this.host.getPoseHold(),
      };
    }
    this.host.clearPendingInput();
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  stopPlayback(): void {
    const pb = this.playback;
    if (!pb) return;
    this.playback = null;
    this.host.setPoseHold(pb.holdBackup);
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  setVisualVisible(visible: boolean): void {
    this.visuals.setVisible(visible);
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  setPreviewRatio(ratio: number): void {
    this.previewRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
    this.syncVisuals();
    this.host.markNeedsRender();
  }

  getPreviewStatus(): { visible: boolean; ratio: number; tMs: number; durationMs: number } {
    const durationMs = this.recorder.durationMs;
    return {
      visible: this.visuals.isVisible(),
      ratio: this.previewRatio,
      tMs: durationMs * this.previewRatio,
      durationMs,
    };
  }

  isPlaying(): boolean {
    return this.playback !== null;
  }

  setSpeed(speed: number): void {
    const pb = this.playback;
    if (!pb || !Number.isFinite(speed)) return;
    pb.speed = Math.max(0.05, Math.min(speed, 16));
  }

  setLoop(loop: boolean): void {
    if (this.playback) this.playback.loop = loop;
  }

  getPlayback(): FlightPlaybackSnapshot | null {
    const pb = this.playback;
    if (!pb) return null;
    return {
      tMs: pb.tMs,
      durationMs: this.recorder.durationMs,
      speed: pb.speed,
      loop: pb.loop,
      paused: pb.paused,
    };
  }

  advancePlayback(nowMs: number): void {
    const pb = this.playback;
    if (!pb) return;
    const duration = this.recorder.durationMs;
    if (!pb.paused) {
      pb.tMs += Math.max(0, nowMs - pb.lastWallMs) * pb.speed;
      pb.lastWallMs = nowMs;
      if (pb.tMs >= duration) {
        if (pb.loop && duration > 0) pb.tMs = pb.tMs % duration;
        else {
          pb.tMs = duration;
          pb.paused = true;
        }
      }
    }
    this.host.clearPendingInput();
    const sample = this.recorder.sampleAt(pb.tMs);
    if (!sample) {
      this.stopPlayback();
      return;
    }
    this.host.setPoseHold({
      x: sample.x,
      y: sample.y,
      z: sample.z,
      yawRad: sample.yaw * DEG2RAD,
      pitchRad: sample.pitch * DEG2RAD,
    });
    this.host.markNeedsRender();
  }

  sampleIfRecording(nowMs: number, pose: { pos: [number, number, number]; yawDeg: number; pitchDeg: number } | null): void {
    if (this.recorder.isRecording && pose) {
      this.recorder.add(nowMs, pose.pos[0], pose.pos[1], pose.pos[2], pose.yawDeg, pose.pitchDeg);
    }
  }
}
