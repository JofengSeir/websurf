/**
 * 独立双轨比对会话：持有自己的主时钟、A/B 槽位、轨迹呈现与比对 3D 叠加层。
 *
 * 与「记录」会话（`sessions.replay`）完全隔离：修改记录页的轨道、偏移或坐标映射不会影响比对，
 * 比对页的播放、跳转与显隐也不会污染记录页。
 */

import type { Pose } from '../support/pose.js';
import { ReplayPlayer } from '../player.js';
import { ReplayVisuals, type ReplaySceneHost } from '../visuals.js';
import type { Clip, Track } from '../types.js';
import {
  compareFrameAtClockTime,
  comparePosesAtClockTime,
  computeReplayComparison,
  resolveReplayMapInfo,
  type CompareAlignMode,
  type CompareFrame,
  type ComparePose,
  type CompareRenderPoses,
  type ReplayComparison,
  type ReplayMapInfo,
} from './metrics.js';
import { CompareVisuals } from './visuals.js';

export type CompareSide = 'A' | 'B';

export const DEFAULT_COMPARE_COLOR_A = 0xe6c35c;
export const DEFAULT_COMPARE_COLOR_B = 0x4fb3c4;

export class CompareSession {
  readonly player = new ReplayPlayer();
  readonly trailVisuals: ReplayVisuals;
  readonly visuals: CompareVisuals;

  private slotA: Track | null = null;
  private slotB: Track | null = null;
  private alignMode: CompareAlignMode = 'time';
  private mapConfirmSame = false;
  private spatialTrusted = false;
  private mapInfoValue: ReplayMapInfo | null = null;
  private comparison: ReplayComparison | null = null;
  private lastFrame: CompareFrame | null = null;
  private lastPoses: CompareRenderPoses | null = null;
  private active = false;

  private showTrailValue = true;
  private showTickNodesValue = true;
  private showModelsValue = true;
  private showConnectorValue = true;
  private followSideValue: CompareSide | null = null;

  private readonly listeners = new Set<() => void>();

  constructor(
    scene: ReplaySceneHost,
    private readonly host: HTMLElement,
  ) {
    this.player.mode = 'third';
    this.player.loop = true;
    this.trailVisuals = new ReplayVisuals(scene);
    this.trailVisuals.setGhostsSuppressed(true);
    this.trailVisuals.setActive(false);
    this.visuals = new CompareVisuals(scene);
    this.visuals.setActive(false);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }

  get isActive(): boolean {
    return this.active;
  }

  get ready(): boolean {
    return this.comparison !== null;
  }

  get currentComparison(): ReplayComparison | null {
    return this.comparison;
  }

  get currentFrame(): CompareFrame | null {
    return this.lastFrame;
  }

  get mapInfo(): ReplayMapInfo | null {
    return this.mapInfoValue;
  }

  get isSpatialTrusted(): boolean {
    return this.spatialTrusted;
  }

  get currentAlignMode(): CompareAlignMode {
    return this.alignMode;
  }

  get isMapConfirmSame(): boolean {
    return this.mapConfirmSame;
  }

  get showTrail(): boolean {
    return this.showTrailValue;
  }

  get showTickNodes(): boolean {
    return this.showTickNodesValue;
  }

  get showModels(): boolean {
    return this.showModelsValue;
  }

  get showConnector(): boolean {
    return this.showConnectorValue;
  }

  get followSide(): CompareSide | null {
    return this.followSideValue;
  }

  setFollowSide(side: CompareSide | null): void {
    const next = side !== null && this.comparison !== null ? side : null;
    if (this.followSideValue === next) return;
    this.followSideValue = next;
    this.emitChange();
  }

  toggleFollowSide(side: CompareSide): void {
    this.setFollowSide(this.followSideValue === side ? null : side);
  }

  getFollowPose(): ComparePose | null {
    if (!this.followSideValue) return null;
    if (this.lastPoses) {
      return this.followSideValue === 'A' ? this.lastPoses.poseA : this.lastPoses.poseB;
    }
    if (!this.lastFrame) return null;
    return this.followSideValue === 'A' ? this.lastFrame.poseA : this.lastFrame.poseB;
  }

  getSlot(side: CompareSide): Track | null {
    return side === 'A' ? this.slotA : this.slotB;
  }

  nextEmptySlot(): CompareSide {
    return this.slotA === null ? 'A' : 'B';
  }

  setSlotClip(side: CompareSide, clip: Clip, name?: string, color?: number): void {
    const existing = this.getSlot(side);
    const defaultColor = side === 'A' ? DEFAULT_COMPARE_COLOR_A : DEFAULT_COMPARE_COLOR_B;
    const track: Track = {
      id: 'cmp-' + side,
      name: name ?? clip.name,
      color: color ?? existing?.color ?? defaultColor,
      clip,
      offset: 0,
      visible: existing?.visible ?? true,
    };
    if (side === 'A') this.slotA = track;
    else this.slotB = track;
    this.mapConfirmSame = false;
    this.rebuild();
  }

  copyFromTrack(side: CompareSide, src: Track): void {
    const existing = this.getSlot(side);
    const other = this.getSlot(side === 'A' ? 'B' : 'A');
    const defaultColor = side === 'A' ? DEFAULT_COMPARE_COLOR_A : DEFAULT_COMPARE_COLOR_B;
    let color = existing?.color ?? src.color;
    if (other && color === other.color) {
      color = defaultColor === other.color ? (side === 'A' ? DEFAULT_COMPARE_COLOR_B : DEFAULT_COMPARE_COLOR_A) : defaultColor;
    }
    this.setSlotClip(side, src.clip, src.name, color);
  }

  clearSlot(side: CompareSide): void {
    if (side === 'A') this.slotA = null;
    else this.slotB = null;
    this.mapConfirmSame = false;
    this.rebuild();
  }

  clearAll(): void {
    this.slotA = null;
    this.slotB = null;
    this.mapConfirmSame = false;
    this.rebuild();
  }

  swapSlots(): void {
    if (!this.slotA && !this.slotB) return;
    const prevA = this.slotA;
    const prevB = this.slotB;
    this.slotA = prevB ? { ...prevB, id: 'cmp-A' } : null;
    this.slotB = prevA ? { ...prevA, id: 'cmp-B' } : null;
    if (this.followSideValue === 'A') this.followSideValue = 'B';
    else if (this.followSideValue === 'B') this.followSideValue = 'A';
    this.rebuild();
  }

  setSlotColor(side: CompareSide, color: number): void {
    const slot = this.getSlot(side);
    if (!slot || slot.color === color) return;
    slot.color = color;
    this.rebuild();
  }

  setSlotVisible(side: CompareSide, visible: boolean): void {
    const slot = this.getSlot(side);
    if (!slot || slot.visible === visible) return;
    slot.visible = visible;
    this.visuals.setSideVisible(side, visible);
    const pt = this.player.tracks.tracks.find((t) => t.id === slot.id);
    if (pt) pt.visible = visible;
    this.trailVisuals.update(this.player.sampleAll(), 'third', null);
    this.emitChange();
  }

  setAlignMode(mode: CompareAlignMode): void {
    if (this.alignMode === mode) return;
    this.alignMode = mode;
    this.rebuild();
  }

  setMapConfirmSame(on: boolean): void {
    if (this.mapConfirmSame === on) return;
    this.mapConfirmSame = on;
    this.rebuild();
  }

  setTrailVisible(on: boolean): void {
    this.showTrailValue = on;
    this.trailVisuals.setTrailVisible(on);
    this.trailVisuals.update(this.player.sampleAll(), 'third', null);
    this.emitChange();
  }

  setTickNodesVisible(on: boolean): void {
    this.showTickNodesValue = on;
    this.trailVisuals.setTickNodesVisible(on);
    this.trailVisuals.update(this.player.sampleAll(), 'third', null);
    this.emitChange();
  }

  setModelsVisible(on: boolean): void {
    this.showModelsValue = on;
    this.visuals.setModelsVisible(on);
    this.emitChange();
  }

  setConnectorVisible(on: boolean): void {
    this.showConnectorValue = on;
    this.visuals.setEnabled(on);
    this.emitChange();
  }

  private rebuild(): void {
    this.player.tracks.clear();
    const present: Track[] = [];
    if (this.slotA) present.push(this.slotA);
    if (this.slotB) present.push(this.slotB);
    for (const slot of present) {
      const added = this.player.tracks.add(slot.clip, slot.name);
      added.id = slot.id;
      added.color = slot.color;
      added.offset = 0;
      added.visible = slot.visible;
    }
    this.player.mode = 'third';

    const paired = this.slotA !== null && this.slotB !== null;
    this.mapInfoValue = paired && this.slotA && this.slotB
      ? resolveReplayMapInfo(this.slotA, this.slotB)
      : null;
    this.spatialTrusted = this.mapInfoValue !== null && (
      this.mapInfoValue.mapStatus === 'same'
      || (this.mapInfoValue.mapStatus === 'unknown' && this.mapConfirmSame)
    );
    this.comparison = paired && this.slotA && this.slotB
      ? computeReplayComparison(this.slotA, this.slotB, this.alignMode, this.spatialTrusted)
      : null;

    this.player.clearFocus();
    if (this.comparison) {
      this.player.rangeStart = this.comparison.clockStartA;
      this.player.rangeEnd = Math.max(this.comparison.clockEndA, this.comparison.clockStartA + 1e-6);
      this.player.seek(Math.max(this.player.rangeStart, Math.min(this.player.rangeStop, this.player.time)));
    } else {
      this.followSideValue = null;
      this.player.pause();
      this.player.rangeStart = 0;
      this.player.rangeEnd = 0;
      this.player.time = 0;
    }

    this.trailVisuals.setTracks(this.player.tracks.tracks);
    this.trailVisuals.setTrailVisible(this.showTrailValue);
    this.trailVisuals.setTickNodesVisible(this.showTickNodesValue);
    this.trailVisuals.setActive(this.active, this.player.sampleAll(), 'third', null);

    this.visuals.setSpatialEnabled(this.spatialTrusted);
    this.visuals.setComparison(
      this.comparison,
      this.slotA?.color ?? DEFAULT_COMPARE_COLOR_A,
      this.slotB?.color ?? DEFAULT_COMPARE_COLOR_B,
    );
    this.visuals.setEnabled(this.showConnectorValue);
    this.visuals.setModelsVisible(this.showModelsValue);
    this.visuals.setSideVisible('A', this.slotA?.visible ?? true);
    this.visuals.setSideVisible('B', this.slotB?.visible ?? true);
    this.visuals.setActive(this.active);

    this.refreshFrame();
    this.emitChange();
  }

  private refreshFrame(): void {
    if (!this.comparison) {
      this.lastFrame = null;
      this.lastPoses = null;
      this.visuals.updateCursor(this.player.time, null, null);
      return;
    }
    this.lastFrame = compareFrameAtClockTime(this.comparison, this.player.time);
    this.lastPoses = comparePosesAtClockTime(this.comparison, this.player.time);
    this.visuals.updateCursor(this.player.time, this.lastFrame, this.lastPoses);
  }

  activate(): void {
    if (this.active) return;
    this.active = true;
    this.host.classList.add('active');
    this.trailVisuals.setActive(true, this.player.sampleAll(), 'third', null);
    this.visuals.setActive(true);
    this.refreshFrame();
    this.emitChange();
  }

  deactivate(): void {
    if (!this.active) return;
    this.active = false;
    this.player.pause();
    this.host.classList.remove('active');
    this.trailVisuals.setActive(false);
    this.visuals.setActive(false);
    this.emitChange();
  }

  tick(dt: number): void {
    if (!this.active) return;
    this.player.update(dt);
    this.trailVisuals.update(this.player.sampleAll(), 'third', null);
    this.refreshFrame();
  }

  seek(clockTimeSec: number): void {
    if (!this.comparison) return;
    const clamped = Math.max(this.comparison.clockStartA, Math.min(this.comparison.clockEndA, clockTimeSec));
    this.player.seek(clamped);
    this.trailVisuals.update(this.player.sampleAll(), 'third', null);
    this.refreshFrame();
  }

  seekRatio(ratio: number): void {
    if (!this.comparison) return;
    const r = Math.max(0, Math.min(1, ratio));
    const target = this.comparison.clockStartA + r * (this.comparison.clockEndA - this.comparison.clockStartA);
    this.seek(target);
  }

  stepFrames(delta: number): void {
    if (!this.comparison) return;
    this.player.stepFrames(delta);
    const clamped = Math.max(this.comparison.clockStartA, Math.min(this.comparison.clockEndA, this.player.time));
    if (clamped !== this.player.time) this.player.seek(clamped);
    this.trailVisuals.update(this.player.sampleAll(), 'third', null);
    this.refreshFrame();
  }

  /** 计算把相机定位到当前帧 A/B 附近第三人称俯瞰的位姿。 */
  focusPose(): Pose | null {
    const poseA = this.lastPoses?.poseA ?? this.lastFrame?.poseA;
    const poseB = this.lastPoses?.poseB ?? this.lastFrame?.poseB;
    if (!poseA || !poseB) return null;
    const dist3d = this.lastPoses?.dist3d ?? this.lastFrame?.dist3d ?? 0;
    const useMid = this.spatialTrusted && dist3d < 1200;
    const tx = useMid ? (poseA.pos[0] + poseB.pos[0]) * 0.5 : poseA.pos[0];
    const ty = useMid ? (poseA.pos[1] + poseB.pos[1]) * 0.5 : poseA.pos[1];
    const tz = useMid ? (poseA.pos[2] + poseB.pos[2]) * 0.5 : poseA.pos[2];
    const yawRad = (poseA.yawDeg * Math.PI) / 180;
    const dist = 260;
    const camX = tx + Math.sin(yawRad) * dist;
    const camY = ty + 110;
    const camZ = tz + Math.cos(yawRad) * dist;
    return {
      pos: [camX, camY, camZ],
      ang: [poseA.yawDeg, -18],
    };
  }
}
