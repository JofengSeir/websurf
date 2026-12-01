/**
 * `apps/debug` 相机飞行轨迹（`FlightPathRecorder`）的 3D 可视化：
 * 紫色脚底轨迹线 + 同款极简 Source AABB 人物状态模型。
 *
 * 规则：在飞行录制中或飞行复播中自动隐藏，确保不遮挡第一人称录制与 `__vbspFlight.seek()` 截图。
 */
import * as THREE from 'three';
import {
  buildPlayerHullGhost,
  disposePlayerHullGhost,
  updatePlayerHullGhost,
  type PlayerHullGhost,
} from '../../../../src/renderer-shared/scene/player-hull-ghost.js';
import type { FlightPathRecorder } from './flight-path.js';

const FLIGHT_COLOR = 0xc084fc;

export class FlightPathVisuals {
  readonly group = new THREE.Group();
  private readonly ghost: PlayerHullGhost = buildPlayerHullGhost(FLIGHT_COLOR, { renderOrder: 6 });
  private trail: THREE.Line | null = null;
  private visible = true;
  private hull = { halfWidth: 16, standHeight: 72, duckHeight: 55 };

  constructor() {
    this.group.name = 'flight-path-visuals';
    this.ghost.root.visible = false;
    this.group.add(this.ghost.root);
  }

  setHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    if (Number.isFinite(halfWidth) && halfWidth > 0) this.hull.halfWidth = halfWidth;
    if (Number.isFinite(standHeight) && standHeight > 0) this.hull.standHeight = standHeight;
    if (Number.isFinite(duckHeight) && duckHeight > 0) this.hull.duckHeight = duckHeight;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) this.group.visible = false;
  }

  isVisible(): boolean {
    return this.visible;
  }

  private eyeStand(): number {
    return 64 * (this.hull.standHeight / 72);
  }

  /** 根据飞行样本重建 3D 轨迹线（以脚底高度 `y - eyeStand` 绘制）。 */
  rebuildTrail(recorder: FlightPathRecorder): void {
    if (this.trail) {
      this.group.remove(this.trail);
      this.trail.geometry.dispose();
      (this.trail.material as THREE.Material).dispose();
      this.trail = null;
    }
    const samples = recorder.getSamples();
    if (samples.length < 2) return;
    const eye = this.eyeStand();
    const arr = new Float32Array(samples.length * 3);
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      arr[i * 3] = s.x;
      arr[i * 3 + 1] = s.y - eye;
      arr[i * 3 + 2] = s.z;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const mat = new THREE.LineBasicMaterial({
      color: FLIGHT_COLOR,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    line.renderOrder = 3;
    this.trail = line;
    this.group.add(line);
  }

  /** 更新显隐与预览时刻的人物模型位姿；录/播期间自动隐藏。 */
  update(recorder: FlightPathRecorder, previewRatio: number, hideActive: boolean): void {
    if (!this.visible || hideActive || recorder.count === 0) {
      this.group.visible = false;
      this.ghost.root.visible = false;
      return;
    }
    const r = Math.max(0, Math.min(1, previewRatio));
    const tMs = recorder.durationMs * r;
    const sample = recorder.sampleAt(tMs);
    if (!sample) {
      this.group.visible = false;
      this.ghost.root.visible = false;
      return;
    }
    const eye = this.eyeStand();
    this.group.visible = true;
    this.ghost.root.visible = true;
    updatePlayerHullGhost(this.ghost, {
      pos: [sample.x, sample.y - eye, sample.z],
      yawDeg: sample.yaw,
      pitchDeg: sample.pitch,
      halfWidth: this.hull.halfWidth,
      hullHeight: this.hull.standHeight,
      eyeHeight: eye,
      standTopExt: 0,
      standBottomExt: 0,
    });
  }

  dispose(): void {
    if (this.trail) {
      this.group.remove(this.trail);
      this.trail.geometry.dispose();
      (this.trail.material as THREE.Material).dispose();
      this.trail = null;
    }
    disposePlayerHullGhost(this.ghost);
  }
}
