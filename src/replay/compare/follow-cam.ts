/**
 * 第三人称导播跟随相机：围绕目标状态模型环绕、滚轮缩放与指数阻尼惯性跟随。
 *
 * 所有输入事件（滚轮、未锁鼠标拖拽）只入队不直接写相机；统一在渲染帧 `update(dt, ...)` 内消费。
 */

import * as THREE from 'three';
import { DEG2RAD, EYE_STAND, MOUSE_SENS, PITCH_LIMIT } from '../support/constants.js';
import type { ComparePose } from './metrics.js';

export const DIRECTOR_DEFAULT_DIST = 220;
export const DIRECTOR_MIN_DIST = 60;
export const DIRECTOR_MAX_DIST = 950;
const PITCH_MIN = -82 * DEG2RAD;
const PITCH_MAX = 82 * DEG2RAD;
const DEFAULT_PITCH = -16 * DEG2RAD;

const TAU_LOOK = 0.08;
const TAU_CAM = 0.14;
const TAU_ORBIT = 0.075;
const TAU_ZOOM = 0.10;

const TELEPORT_SNAP_DIST = 450;
const SWITCH_GLIDE_MAX_DIST = 2000;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function expAlpha(dt: number, tau: number): number {
  if (!(dt > 0) || !(tau > 0)) return 1;
  return 1 - Math.exp(-dt / tau);
}

function wrapAngleRad(rad: number): number {
  let a = ((rad + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  if (a === -Math.PI) a = Math.PI;
  return a;
}

function lookCenter(pose: ComparePose, out: THREE.Vector3): THREE.Vector3 {
  const h = Math.max(24, pose.hullHeight * 0.62);
  return out.set(pose.pos[0], pose.pos[1] + h, pose.pos[2]);
}

export class DirectorFollowCam {
  private initialized = false;
  private targetYaw = 0;
  private targetPitch = DEFAULT_PITCH;
  private targetDist = DIRECTOR_DEFAULT_DIST;
  private smoothYaw = 0;
  private smoothPitch = DEFAULT_PITCH;
  private smoothDist = DIRECTOR_DEFAULT_DIST;

  private readonly smoothLook = new THREE.Vector3();
  private readonly smoothCamPos = new THREE.Vector3();
  private readonly lastTargetPos = new THREE.Vector3();
  private readonly tmpLook = new THREE.Vector3();
  private readonly tmpDesiredCam = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();

  private pendingDragDx = 0;
  private pendingDragDy = 0;
  private pendingWheel = 0;

  private dragging = false;
  private dragMoved = false;
  private justDragged = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private lastDragX = 0;
  private lastDragY = 0;

  attach(canvas: HTMLCanvasElement, isFollowing: () => boolean): void {
    canvas.addEventListener('wheel', (e) => {
      if (!isFollowing()) return;
      e.preventDefault();
      this.pendingWheel += clamp(e.deltaY / 100, -3, 3);
    }, { passive: false });

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !isFollowing() || document.pointerLockElement === canvas) return;
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.lastDragX = e.clientX;
      this.lastDragY = e.clientY;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* 忽略不支持 pointer capture 的环境 */
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      if (!isFollowing() || document.pointerLockElement === canvas) {
        this.dragging = false;
        return;
      }
      const dx = e.clientX - this.lastDragX;
      const dy = e.clientY - this.lastDragY;
      this.lastDragX = e.clientX;
      this.lastDragY = e.clientY;
      this.pendingDragDx += dx;
      this.pendingDragDy += dy;
      if (!this.dragMoved && Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY) > 4) {
        this.dragMoved = true;
      }
    });

    const endDrag = (e: PointerEvent): void => {
      if (!this.dragging) return;
      this.dragging = false;
      if (this.dragMoved) this.justDragged = true;
      try {
        if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* 忽略 */
      }
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  }

  /** 消费一次拖拽释放标记，避免未锁鼠标拖拽环绕松手时顺带触发画布点击/锁鼠标。 */
  consumeJustDragged(): boolean {
    const v = this.justDragged;
    this.justDragged = false;
    return v;
  }

  /** 测试与调试辅助：直接向队列注入滚轮增量（正 = 拉远，负 = 拉近）。 */
  queueWheel(delta: number): void {
    this.pendingWheel += delta;
  }

  reset(): void {
    this.initialized = false;
    this.pendingDragDx = 0;
    this.pendingDragDy = 0;
    this.pendingWheel = 0;
    this.dragging = false;
    this.dragMoved = false;
    this.justDragged = false;
  }

  beginFollow(
    targetPose: ComparePose,
    currentCamera: THREE.PerspectiveCamera,
    preserveOrbit: boolean,
  ): void {
    const look = lookCenter(targetPose, this.tmpLook);
    if (!preserveOrbit || !this.initialized) {
      this.targetYaw = targetPose.yawDeg * DEG2RAD;
      this.smoothYaw = this.targetYaw;
      this.targetPitch = DEFAULT_PITCH;
      this.smoothPitch = DEFAULT_PITCH;
      this.targetDist = DIRECTOR_DEFAULT_DIST;
      this.smoothDist = DIRECTOR_DEFAULT_DIST;
      this.smoothLook.copy(look);
      if (currentCamera.position.distanceTo(look) <= SWITCH_GLIDE_MAX_DIST) {
        this.smoothCamPos.copy(currentCamera.position);
      } else {
        this.computeOrbitCamPos(this.smoothLook, this.smoothYaw, this.smoothPitch, this.smoothDist, this.smoothCamPos);
      }
    } else if (this.smoothLook.distanceTo(look) > SWITCH_GLIDE_MAX_DIST) {
      this.smoothLook.copy(look);
      this.computeOrbitCamPos(this.smoothLook, this.smoothYaw, this.smoothPitch, this.smoothDist, this.smoothCamPos);
    }
    this.lastTargetPos.copy(look);
    this.pendingDragDx = 0;
    this.pendingDragDy = 0;
    this.pendingWheel = 0;
    this.initialized = true;
  }

  update(
    dt: number,
    targetPose: ComparePose,
    lockedMouseDelta: readonly [number, number],
    mouseSensScale: number,
    camera: THREE.PerspectiveCamera,
  ): { feetPos: THREE.Vector3; yawRad: number; pitchRad: number } {
    const desiredLook = lookCenter(targetPose, this.tmpLook);
    if (!this.initialized) {
      this.beginFollow(targetPose, camera, false);
    }

    const dx = lockedMouseDelta[0] + this.pendingDragDx * mouseSensScale;
    const dy = lockedMouseDelta[1] + this.pendingDragDy * mouseSensScale;
    this.pendingDragDx = 0;
    this.pendingDragDy = 0;

    this.targetYaw -= dx * MOUSE_SENS;
    this.targetPitch = clamp(this.targetPitch - dy * MOUSE_SENS, PITCH_MIN, PITCH_MAX);

    if (this.pendingWheel !== 0) {
      this.targetDist = clamp(
        this.targetDist * Math.pow(1.12, this.pendingWheel),
        DIRECTOR_MIN_DIST,
        DIRECTOR_MAX_DIST,
      );
      this.pendingWheel = 0;
    }

    // 传送瞬移保护：目标单帧跳变过大时同步平移相机与注视点，避免穿墙拉扯
    if (desiredLook.distanceTo(this.lastTargetPos) > TELEPORT_SNAP_DIST) {
      this.tmpDir.subVectors(desiredLook, this.lastTargetPos);
      this.smoothLook.add(this.tmpDir);
      this.smoothCamPos.add(this.tmpDir);
    }
    this.lastTargetPos.copy(desiredLook);

    const aOrbit = expAlpha(dt, TAU_ORBIT);
    const aZoom = expAlpha(dt, TAU_ZOOM);
    const aLook = expAlpha(dt, TAU_LOOK);
    const aCam = expAlpha(dt, TAU_CAM);

    this.smoothYaw += wrapAngleRad(this.targetYaw - this.smoothYaw) * aOrbit;
    this.smoothPitch += (this.targetPitch - this.smoothPitch) * aOrbit;
    this.smoothDist += (this.targetDist - this.smoothDist) * aZoom;

    this.smoothLook.lerp(desiredLook, aLook);
    this.computeOrbitCamPos(this.smoothLook, this.smoothYaw, this.smoothPitch, this.smoothDist, this.tmpDesiredCam);
    this.smoothCamPos.lerp(this.tmpDesiredCam, aCam);

    this.tmpDir.subVectors(this.smoothLook, this.smoothCamPos);
    const horiz = Math.hypot(this.tmpDir.x, this.tmpDir.z);
    const actualYaw = Math.atan2(-this.tmpDir.x, -this.tmpDir.z);
    const actualPitch = clamp(Math.atan2(this.tmpDir.y, Math.max(horiz, 1e-4)), -PITCH_LIMIT, PITCH_LIMIT);

    camera.position.copy(this.smoothCamPos);
    camera.rotation.set(actualPitch, actualYaw, 0, 'YXZ');

    return {
      feetPos: new THREE.Vector3(this.smoothCamPos.x, this.smoothCamPos.y - EYE_STAND, this.smoothCamPos.z),
      yawRad: actualYaw,
      pitchRad: actualPitch,
    };
  }

  private computeOrbitCamPos(
    look: THREE.Vector3,
    yaw: number,
    pitch: number,
    dist: number,
    out: THREE.Vector3,
  ): THREE.Vector3 {
    const cp = Math.cos(pitch);
    return out.set(
      look.x + Math.sin(yaw) * cp * dist,
      look.y - Math.sin(pitch) * dist,
      look.z + Math.cos(yaw) * cp * dist,
    );
  }
}
