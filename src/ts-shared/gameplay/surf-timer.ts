/** 区域驱动的 SurfTimer 状态机（主线 / 分关 / 线性 CP / Bonus 赛道），无区域时回退旧版传送计时。 */
import type { MapZone, MapZoneLayout, ZoneDestination } from './map-zones.js';

export type TimerPhase = 'idle' | 'in_start' | 'running' | 'finished';

export interface TimerSplit {
  index: number;
  label: string;
  timeMs: number;
  stageMs: number;
}

export interface TimerSpawnPose {
  pos: { x: number; y: number; z: number };
  /** 弧度（cs-movement 口径）。 */
  yaw: number;
}

export interface SurfTimerSnapshot {
  phase: TimerPhase;
  hasZones: boolean;
  mapType: 'staged' | 'linear' | 'unknown';
  track: number;
  trackLabel: string;
  elapsedMs: number;
  finishTimeMs: number;
  currentStage: number;
  totalStages: number;
  checkpointCount: number;
  totalCheckpoints: number;
  lastSplitLabel: string;
  lastSplitTimeMs: number;
  lastCheckpointName: string;
  activeFunctionalLabels: string[];
  deaths: number;
  justDied: boolean;
  practiceStage: number | null;
}

interface LegacyCheckpoint {
  t: number;
  pos: { x: number; y: number; z: number };
  name: string;
  yaw: number;
}

function isLegacyEndTarget(name: string): boolean {
  return /(?:^|[^a-zA-Z])end$/i.test(name);
}

function toTimerSpawn(dest?: ZoneDestination): TimerSpawnPose | null {
  if (!dest) return null;
  return {
    pos: { x: dest.pos[0], y: dest.pos[1], z: dest.pos[2] },
    yaw: (dest.yawDeg * Math.PI) / 180,
  };
}

/** 把毫秒格式化为 `MM:SS.mmm`。 */
export function formatTime(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSec = safe / 1000;
  const m = Math.floor(totalSec / 60);
  const s = Math.floor(totalSec % 60);
  const ms3 = Math.floor(safe % 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms3).padStart(3, '0')}`;
}

export class SurfTimer {
  private layout: MapZoneLayout | null = null;
  private phase: TimerPhase = 'idle';
  private track = 0;
  private trackLabel = '主线';
  private startTimeMs = 0;
  private stageStartMs = 0;
  private elapsedMs = 0;
  private finishTimeMs = 0;
  private currentStage = 0;
  private practiceStage: number | null = null;
  private splits: TimerSplit[] = [];
  private reachedCps = new Set<number>();
  private activeZoneIds = new Set<string>();
  private activeStartZoneId: string | null = null;
  private activeFunctionalLabels: string[] = [];
  private deaths = 0;
  private justDied = false;
  private respawnPose: TimerSpawnPose | null = null;
  private initialSpawn: TimerSpawnPose | null = null;
  private legacyCheckpoints: LegacyCheckpoint[] = [];

  setLayout(layout: MapZoneLayout | null): void {
    this.layout = layout;
    this.reset();
  }

  setInitialSpawn(pos: { x: number; y: number; z: number }, yawRad: number): void {
    this.initialSpawn = { pos: { x: pos.x, y: pos.y, z: pos.z }, yaw: yawRad };
  }

  get hasTimingZones(): boolean {
    return (this.layout?.timingZones.length ?? 0) > 0;
  }

  reset(): void {
    this.phase = 'idle';
    this.track = 0;
    this.trackLabel = '主线';
    this.startTimeMs = 0;
    this.stageStartMs = 0;
    this.elapsedMs = 0;
    this.finishTimeMs = 0;
    this.currentStage = 0;
    this.practiceStage = null;
    this.splits = [];
    this.reachedCps.clear();
    this.activeZoneIds.clear();
    this.activeStartZoneId = null;
    this.activeFunctionalLabels = [];
    this.deaths = 0;
    this.justDied = false;
    this.respawnPose = null;
    this.legacyCheckpoints = [];
  }

  /** 区域集合变化时调用（边沿触发：进入 / 离开）。 */
  onZoneState(activeZones: readonly MapZone[], nowMs = performance.now()): void {
    const nextIds = new Set<string>();
    const funcLabels: string[] = [];
    const entered: MapZone[] = [];

    for (const z of activeZones) {
      nextIds.add(z.id);
      if (z.kind === 'autohop' || z.kind === 'nojump' || z.kind === 'nobhop') {
        if (!funcLabels.includes(z.label)) funcLabels.push(z.label);
      }
      if (!this.activeZoneIds.has(z.id)) {
        entered.push(z);
      }
    }
    this.activeFunctionalLabels = funcLabels;

    const exitedStart = this.activeStartZoneId !== null && !nextIds.has(this.activeStartZoneId);
    this.activeZoneIds = nextIds;

    // 1. 处理进入事件
    for (const z of entered) {
      if (z.kind === 'start' || (z.kind === 'stage' && z.index === 1)) {
        this.enterStartZone(z, 0, '主线', this.layout?.mapType === 'staged' ? 1 : 0, null);
        continue;
      }
      if (z.kind === 'bonus_start') {
        const bonusInfo = this.layout?.bonuses.find((b) => b.track === z.track);
        this.enterStartZone(z, z.track, bonusInfo?.name ?? `B${z.track}`, 0, null);
        continue;
      }
      if (z.kind === 'stage' && z.index >= 2) {
        if (this.phase === 'running' && this.track === 0 && this.practiceStage === null) {
          if (z.index > this.currentStage) {
            const total = nowMs - this.startTimeMs;
            const stageMs = nowMs - this.stageStartMs;
            if (!this.splits.some((s) => s.label === `S${this.currentStage}`)) {
              this.splits.push({
                index: this.currentStage,
                label: `S${this.currentStage}`,
                timeMs: total,
                stageMs,
              });
            }
            this.currentStage = z.index;
            this.stageStartMs = nowMs;
            this.respawnPose = toTimerSpawn(z.dest) ?? this.respawnPose;
          }
        } else if (this.phase === 'running' && this.track === 0 && this.practiceStage !== null && z.index > this.practiceStage) {
          this.finishRun(nowMs, `S${this.practiceStage}`);
        } else if (this.phase === 'idle' || this.phase === 'finished') {
          this.enterStartZone(z, 0, `主线 · S${z.index}`, z.index, z.index);
        }
        continue;
      }
      if (z.kind === 'stage_end') {
        if (this.phase === 'running' && this.track === 0 && z.index === this.currentStage) {
          if (this.practiceStage !== null || z === this.layout?.mainEnd) {
            this.finishRun(nowMs, `S${z.index}`);
          } else {
            this.splits.push({
              index: z.index,
              label: `S${z.index}`,
              timeMs: nowMs - this.startTimeMs,
              stageMs: nowMs - this.stageStartMs,
            });
          }
        }
        continue;
      }
      if (z.kind === 'checkpoint' || z.kind === 'bonus_cp') {
        if (this.phase === 'running' && z.track === this.track && !this.reachedCps.has(z.index)) {
          this.reachedCps.add(z.index);
          const total = nowMs - this.startTimeMs;
          this.splits.push({
            index: z.index,
            label: `CP ${z.index}`,
            timeMs: total,
            stageMs: nowMs - this.stageStartMs,
          });
          this.stageStartMs = nowMs;
        }
        continue;
      }
      if ((z.kind === 'end' && this.track === 0) || (z.kind === 'bonus_end' && z.track === this.track)) {
        if (this.phase === 'running') {
          this.finishRun(nowMs, z.kind === 'end' ? '终点' : `${this.trackLabel} 终点`);
        }
      }
    }

    // 2. 离开起点区 → 正式开表
    if (exitedStart && this.phase === 'in_start') {
      this.phase = 'running';
      this.startTimeMs = nowMs;
      this.stageStartMs = nowMs;
      this.elapsedMs = 0;
      this.activeStartZoneId = null;
    }
  }

  private enterStartZone(
    zone: MapZone,
    track: number,
    trackLabel: string,
    stage: number,
    practiceStage: number | null,
  ): void {
    this.phase = 'in_start';
    this.track = track;
    this.trackLabel = trackLabel;
    this.startTimeMs = 0;
    this.stageStartMs = 0;
    this.elapsedMs = 0;
    this.finishTimeMs = 0;
    this.currentStage = stage;
    this.practiceStage = practiceStage;
    this.splits = [];
    this.reachedCps.clear();
    this.activeStartZoneId = zone.id;
    this.respawnPose = toTimerSpawn(zone.dest) ?? this.initialSpawn;
  }

  private finishRun(nowMs: number, finalLabel: string): void {
    const total = this.startTimeMs > 0 ? nowMs - this.startTimeMs : this.elapsedMs;
    const stageMs = this.stageStartMs > 0 ? nowMs - this.stageStartMs : total;
    this.elapsedMs = total;
    this.finishTimeMs = total;
    this.phase = 'finished';
    this.activeStartZoneId = null;
    this.splits.push({
      index: this.splits.length + 1,
      label: finalLabel,
      timeMs: total,
      stageMs,
    });
  }

  /** 无区域老图回退：首次移动开表。 */
  onPlayerMove(nowMs = performance.now()): void {
    if (this.hasTimingZones) return;
    if (this.phase === 'idle') {
      this.phase = 'running';
      this.startTimeMs = nowMs;
    }
  }

  /** 无区域老图回退：传送点记检查点/终点；有区域图仅在无重生落点时补充回退点。 */
  onTeleport(dest: { targetname: string; origin: { x: number; y: number; z: number }; yaw: number }, nowMs = performance.now()): boolean {
    const yawRad = (dest.yaw * Math.PI) / 180;
    if (this.hasTimingZones) {
      if (!this.respawnPose) {
        this.respawnPose = { pos: { x: dest.origin.x, y: dest.origin.y, z: dest.origin.z }, yaw: yawRad };
      }
      return false;
    }
    if (this.phase === 'finished') return false;
    if (isLegacyEndTarget(dest.targetname)) {
      if (this.phase === 'running' && this.startTimeMs > 0) {
        this.elapsedMs += nowMs - this.startTimeMs;
      }
      this.finishTimeMs = this.elapsedMs;
      this.phase = 'finished';
      return true;
    }
    if (!this.legacyCheckpoints.some((c) => c.name === dest.targetname)) {
      this.legacyCheckpoints.push({
        t: this.phase === 'running' && this.startTimeMs > 0 ? this.elapsedMs + (nowMs - this.startTimeMs) : 0,
        pos: { x: dest.origin.x, y: dest.origin.y, z: dest.origin.z },
        name: dest.targetname,
        yaw: yawRad,
      });
    }
    return false;
  }

  onDeath(): void {
    if (this.phase !== 'running') return;
    this.deaths++;
    this.justDied = true;
  }

  consumeJustDied(): boolean {
    const v = this.justDied;
    this.justDied = false;
    return v;
  }

  getRespawnPos(): TimerSpawnPose | null {
    if (this.hasTimingZones) {
      return this.respawnPose ?? this.initialSpawn;
    }
    const cp = this.legacyCheckpoints.length > 0 ? this.legacyCheckpoints[this.legacyCheckpoints.length - 1] : null;
    if (cp) return { pos: cp.pos, yaw: cp.yaw };
    return this.initialSpawn;
  }

  getSnapshot(nowMs = performance.now()): SurfTimerSnapshot {
    let elapsed = this.elapsedMs;
    if (this.phase === 'running' && this.startTimeMs > 0) {
      elapsed += nowMs - this.startTimeMs;
    }
    const lastSplit = this.splits.length > 0 ? this.splits[this.splits.length - 1] : null;
    const totalStages = this.layout?.stages.length ?? 0;
    const totalCps =
      this.track > 0
        ? (this.layout?.bonuses.find((b) => b.track === this.track)?.checkpoints.length ?? 0)
        : (this.layout?.checkpoints.length ?? 0);
    const cpCount = this.hasTimingZones ? this.reachedCps.size : this.legacyCheckpoints.length;
    const lastLegacyCp =
      this.legacyCheckpoints.length > 0 ? this.legacyCheckpoints[this.legacyCheckpoints.length - 1].name : '';

    return {
      phase: this.phase,
      hasZones: this.hasTimingZones,
      mapType: this.layout?.mapType ?? 'unknown',
      track: this.track,
      trackLabel: this.trackLabel,
      elapsedMs: elapsed,
      finishTimeMs: this.finishTimeMs,
      currentStage: this.currentStage,
      totalStages,
      checkpointCount: cpCount,
      totalCheckpoints: totalCps,
      lastSplitLabel: lastSplit?.label ?? '',
      lastSplitTimeMs: lastSplit?.timeMs ?? 0,
      lastCheckpointName: this.hasTimingZones ? (lastSplit?.label ?? '') : lastLegacyCp,
      activeFunctionalLabels: [...this.activeFunctionalLabels],
      deaths: this.deaths,
      justDied: this.justDied,
      practiceStage: this.practiceStage,
    };
  }
}
