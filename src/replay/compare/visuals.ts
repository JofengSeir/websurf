/**
 * 录像比对的 3D 叠加呈现层（导演工作台克制配色：灰绿更快 / 场记白持平 / REC 红更慢）。
 *
 * 包含两类对象：
 * 1. 按实时快慢与掉能着色的对比轨 B 细线（vertexColors）；
 * 2. 当前播放帧 A → B 的位置偏差参考连线（时间码黄）。
 */
import * as THREE from 'three';
import type { ReplaySceneHost } from '../visuals.js';
import { frameAtClockTime, type ReplayComparison } from './metrics.js';

const COLOR_FASTER = new THREE.Color(0x8cc98f);
const COLOR_EVEN = new THREE.Color(0xe8e8e4);
const COLOR_SLOWER = new THREE.Color(0xe05548);
const COLOR_CONNECTOR = 0xe6c35c;

export class CompareVisuals {
  private comparison: ReplayComparison | null = null;
  private enabled = true;
  private active = true;
  private trailLine: THREE.Line | null = null;
  private connectorLine: THREE.Line | null = null;
  private connectorPos: Float32Array | null = null;

  constructor(private readonly scene: ReplaySceneHost) {}

  setComparison(cmp: ReplayComparison | null): void {
    this.clear();
    this.comparison = cmp;
    if (!cmp || cmp.frames.length < 2) return;

    const n = cmp.frames.length;
    const positions = new Float32Array(n * 3);
    const colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const f = cmp.frames[i];
      const o = i * 3;
      positions[o] = f.posB[0];
      positions[o + 1] = f.posB[1] + 1.5;
      positions[o + 2] = f.posB[2];
      const c = f.pace === 'faster' ? COLOR_FASTER : f.pace === 'slower' ? COLOR_SLOWER : COLOR_EVEN;
      colors[o] = c.r;
      colors[o + 1] = c.g;
      colors[o + 2] = c.b;
    }

    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    trailGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const trailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      depthTest: true,
    });
    this.trailLine = new THREE.Line(trailGeo, trailMat);
    this.trailLine.renderOrder = 3;
    this.scene.add(this.trailLine);

    this.connectorPos = new Float32Array(6);
    const connGeo = new THREE.BufferGeometry();
    connGeo.setAttribute('position', new THREE.BufferAttribute(this.connectorPos, 3));
    const connMat = new THREE.LineBasicMaterial({
      color: COLOR_CONNECTOR,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
    });
    this.connectorLine = new THREE.Line(connGeo, connMat);
    this.connectorLine.renderOrder = 5;
    this.scene.add(this.connectorLine);

    this.syncVisibility();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.syncVisibility();
  }

  setActive(on: boolean): void {
    this.active = on;
    this.syncVisibility();
  }

  updateCursor(clockTime: number): void {
    if (!this.comparison || !this.connectorLine || !this.connectorPos) return;
    const shown = this.enabled && this.active;
    if (!shown) {
      this.connectorLine.visible = false;
      return;
    }
    const f = frameAtClockTime(this.comparison.frames, clockTime);
    if (!f || f.dist3d < 1) {
      this.connectorLine.visible = false;
      return;
    }
    this.connectorPos[0] = f.posA[0];
    this.connectorPos[1] = f.posA[1] + 2;
    this.connectorPos[2] = f.posA[2];
    this.connectorPos[3] = f.posB[0];
    this.connectorPos[4] = f.posB[1] + 2;
    this.connectorPos[5] = f.posB[2];
    (this.connectorLine.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    this.connectorLine.geometry.computeBoundingSphere();
    this.connectorLine.visible = true;
  }

  private syncVisibility(): void {
    const shown = this.enabled && this.active;
    if (this.trailLine) this.trailLine.visible = shown;
    if (this.connectorLine && !shown) this.connectorLine.visible = false;
  }

  clear(): void {
    if (this.trailLine) {
      this.scene.remove(this.trailLine);
      this.trailLine.geometry.dispose();
      (this.trailLine.material as THREE.Material).dispose();
      this.trailLine = null;
    }
    if (this.connectorLine) {
      this.scene.remove(this.connectorLine);
      this.connectorLine.geometry.dispose();
      (this.connectorLine.material as THREE.Material).dispose();
      this.connectorLine = null;
    }
    this.connectorPos = null;
  }

  dispose(): void {
    this.clear();
  }
}
