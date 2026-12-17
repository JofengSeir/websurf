/**
 * 录像比对的 3D 叠加呈现层。
 *
 * 包含两类对象：
 * 1. A / B 两条轨迹当前帧的人物碰撞体模型（同时显示两个状态，颜色沿用各自轨道配色）；
 * 2. 当前播放帧 A → B 的位置偏差参考连线（时间码黄）。
 * 两条轨迹线归回放原生 ReplayVisuals 绘制，这里不再叠加第二条轨迹。
 */
import * as THREE from 'three';
import type { ReplaySceneHost } from '../visuals.js';
import {
  buildPlayerHullGhost,
  disposePlayerHullGhost,
  updatePlayerHullGhost,
  type PlayerHullGhost,
} from '../../renderer-shared/scene/player-hull-ghost.js';
import {
  compareFrameAtClockTime,
  type CompareFrame,
  type ReplayComparison,
} from './metrics.js';

const COLOR_CONNECTOR = 0xe6c35c;

export class CompareVisuals {
  private comparison: ReplayComparison | null = null;
  private enabled = true;
  private active = true;
  private connectorLine: THREE.Line | null = null;
  private connectorPos: Float32Array | null = null;
  private ghostA: PlayerHullGhost | null = null;
  private ghostB: PlayerHullGhost | null = null;
  private lastClockTime = 0;
  private lastFrame: CompareFrame | null = null;
  /** 最近一次写入模型/连线几何的帧标识；时钟在帧内变化时跳过重复矩阵与顶点更新。 */
  private lastAppliedKey = '';

  constructor(private readonly scene: ReplaySceneHost) {}

  setComparison(cmp: ReplayComparison | null, colorA = 0xe6c35c, colorB = 0xe8e8e4): void {
    this.clear();
    this.comparison = cmp;
    if (!cmp || cmp.frames.length < 2) return;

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
    this.connectorLine.visible = false;
    this.scene.add(this.connectorLine);

    this.ghostA = buildPlayerHullGhost(colorA);
    this.ghostB = buildPlayerHullGhost(colorB);
    this.ghostA.root.visible = false;
    this.ghostB.root.visible = false;
    this.scene.add(this.ghostA.root);
    this.scene.add(this.ghostB.root);

    this.lastAppliedKey = '';
    this.updateCursor(this.lastClockTime);
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.applyFrame(this.lastFrame);
  }

  setActive(on: boolean): void {
    this.active = on;
    this.applyFrame(this.lastFrame);
  }

  /** 更新当前帧；调用方可传入已算好的帧，避免与面板读数重复求值。 */
  updateCursor(clockTime: number, frame?: CompareFrame | null): void {
    this.lastClockTime = clockTime;
    if (!this.comparison) {
      this.lastFrame = null;
      return;
    }
    const f = frame !== undefined ? frame : compareFrameAtClockTime(this.comparison, clockTime);
    this.lastFrame = f;
    this.applyFrame(f);
  }

  /** 按当前帧刷新两具模型与偏差连线；帧未变时只同步显隐。 */
  private applyFrame(f: CompareFrame | null): void {
    if (this.ghostA) this.ghostA.root.visible = this.active && f !== null;
    if (this.ghostB) this.ghostB.root.visible = this.active && f !== null;

    if (f && this.lastAppliedKey !== `${f.indexA}:${f.indexB}`) {
      if (this.ghostA) {
        updatePlayerHullGhost(this.ghostA, {
          pos: f.poseA.pos,
          yawDeg: f.poseA.yawDeg,
          pitchDeg: f.poseA.pitchDeg,
          hullHeight: f.poseA.hullHeight,
          eyeHeight: f.poseA.eyeHeight,
          standTopExt: f.poseA.standTopExt,
          standBottomExt: f.poseA.standBottomExt,
        });
      }
      if (this.ghostB) {
        updatePlayerHullGhost(this.ghostB, {
          pos: f.poseB.pos,
          yawDeg: f.poseB.yawDeg,
          pitchDeg: f.poseB.pitchDeg,
          hullHeight: f.poseB.hullHeight,
          eyeHeight: f.poseB.eyeHeight,
          standTopExt: f.poseB.standTopExt,
          standBottomExt: f.poseB.standBottomExt,
        });
      }
      if (this.connectorLine && this.connectorPos) {
        this.connectorPos[0] = f.posA[0];
        this.connectorPos[1] = f.posA[1] + 2;
        this.connectorPos[2] = f.posA[2];
        this.connectorPos[3] = f.posB[0];
        this.connectorPos[4] = f.posB[1] + 2;
        this.connectorPos[5] = f.posB[2];
        (this.connectorLine.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
        this.connectorLine.geometry.computeBoundingSphere();
      }
      this.lastAppliedKey = `${f.indexA}:${f.indexB}`;
    }

    if (this.connectorLine) {
      this.connectorLine.visible = this.enabled && this.active && f !== null && f.dist3d >= 1;
    }
  }

  clear(): void {
    if (this.connectorLine) {
      this.scene.remove(this.connectorLine);
      this.connectorLine.geometry.dispose();
      (this.connectorLine.material as THREE.Material).dispose();
      this.connectorLine = null;
    }
    this.connectorPos = null;
    if (this.ghostA) {
      this.scene.remove(this.ghostA.root);
      disposePlayerHullGhost(this.ghostA);
      this.ghostA = null;
    }
    if (this.ghostB) {
      this.scene.remove(this.ghostB.root);
      disposePlayerHullGhost(this.ghostB);
      this.ghostB = null;
    }
    this.comparison = null;
    this.lastFrame = null;
    this.lastAppliedKey = '';
  }

  dispose(): void {
    this.clear();
  }
}
