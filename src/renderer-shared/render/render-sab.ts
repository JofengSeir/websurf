/** 主线程 ↔ OffscreenCanvas 渲染 Worker 的无锁 SharedArrayBuffer 通道与消息协议。 */

import type { RenderLightingPrefs, RenderPrefs } from '../config/render-prefs.js';
import type { OptimizeFlags } from '../config/optimize-flags.js';
import type { FogParams } from '../environment/fog-controller.js';
import type { SkyCameraParams } from '../environment/miniature-sky.js';
import type { SkyboxFacePng } from '../environment/skybox.js';
import type { LightingMode } from '../shader/lightmap-shader.js';
import type { ColorCorrectionChange, TonemapChange, WorldTextUpdate } from '../../ts-shared/entity/types.js';

export const RENDER_SAB_BYTES = 256;

export const RENDER_FLAG_PRED_READY = 1;
export const RENDER_FLAG_RUNNING = 2;
export const RENDER_FLAG_HIDDEN = 4;
export const RENDER_FLAG_LOW_REFRESH = 8;

export interface RenderGlAttrs {
  alpha: boolean;
  antialias: boolean;
  desynchronized: boolean;
}

const SLOT_FRAME_REQ = 48;
const SLOT_FRAME_ACK = 49;

export interface RenderSabViews {
  i32: Int32Array;
  f64: Float64Array;
}

export interface RenderPoseScratch {
  x: number;
  y: number;
  z: number;
  yawRad: number;
  pitchRad: number;
  fovDeg: number;
  prevX: number;
  prevY: number;
  prevZ: number;
  physAccSec: number;
  physStepSec: number;
  writtenAbsMs: number;
  flags: number;
}

export interface RenderTelemetryScratch {
  frameCount: number;
  lastFrameMs: number;
  emaFps: number;
  drawnChunks: number;
  totalChunks: number;
  pvsHidden: number;
  pvsClusters: number;
  nearPlane: number;
  farPlane: number;
}

export function createRenderSabViews(sab: SharedArrayBuffer): RenderSabViews {
  return {
    i32: new Int32Array(sab),
    f64: new Float64Array(sab),
  };
}

export function writeRenderPose(
  v: RenderSabViews,
  x: number,
  y: number,
  z: number,
  yawRad: number,
  pitchRad: number,
  fovDeg: number,
  prevX: number,
  prevY: number,
  prevZ: number,
  physAccSec: number,
  physStepSec: number,
  writtenAbsMs: number,
  flags: number,
): void {
  const seq = Atomics.load(v.i32, 0);
  Atomics.store(v.i32, 0, (seq + 1) | 1);
  v.f64[1] = x;
  v.f64[2] = y;
  v.f64[3] = z;
  v.f64[4] = yawRad;
  v.f64[5] = pitchRad;
  v.f64[6] = fovDeg;
  v.f64[7] = prevX;
  v.f64[8] = prevY;
  v.f64[9] = prevZ;
  v.f64[10] = physAccSec;
  v.f64[11] = physStepSec;
  v.f64[12] = writtenAbsMs;
  v.i32[26] = flags;
  Atomics.store(v.i32, 0, seq + 2);
}

export function readRenderPose(v: RenderSabViews, out: RenderPoseScratch): boolean {
  for (let tries = 0; tries < 8; tries++) {
    const s1 = Atomics.load(v.i32, 0);
    if ((s1 & 1) !== 0) continue;
    const x = v.f64[1];
    const y = v.f64[2];
    const z = v.f64[3];
    const yawRad = v.f64[4];
    const pitchRad = v.f64[5];
    const fovDeg = v.f64[6];
    const prevX = v.f64[7];
    const prevY = v.f64[8];
    const prevZ = v.f64[9];
    const physAccSec = v.f64[10];
    const physStepSec = v.f64[11];
    const writtenAbsMs = v.f64[12];
    const flags = v.i32[26];
    const s2 = Atomics.load(v.i32, 0);
    if (s1 === s2) {
      out.x = x;
      out.y = y;
      out.z = z;
      out.yawRad = yawRad;
      out.pitchRad = pitchRad;
      out.fovDeg = fovDeg;
      out.prevX = prevX;
      out.prevY = prevY;
      out.prevZ = prevZ;
      out.physAccSec = physAccSec;
      out.physStepSec = physStepSec;
      out.writtenAbsMs = writtenAbsMs;
      out.flags = flags;
      return true;
    }
  }
  return false;
}

export function writeRenderTelemetry(
  v: RenderSabViews,
  frameCount: number,
  lastFrameMs: number,
  emaFps: number,
  drawnChunks: number,
  totalChunks: number,
  pvsHidden: number,
  pvsClusters: number,
  nearPlane: number,
  farPlane: number,
): void {
  const seq = Atomics.load(v.i32, 32);
  Atomics.store(v.i32, 32, (seq + 1) | 1);
  v.f64[17] = frameCount;
  v.f64[18] = lastFrameMs;
  v.f64[19] = emaFps;
  v.i32[40] = drawnChunks;
  v.i32[41] = totalChunks;
  v.i32[42] = pvsHidden;
  v.i32[43] = pvsClusters;
  v.f64[22] = nearPlane;
  v.f64[23] = farPlane;
  Atomics.store(v.i32, 32, seq + 2);
}

export function readRenderTelemetry(v: RenderSabViews, out: RenderTelemetryScratch): boolean {
  for (let tries = 0; tries < 8; tries++) {
    const s1 = Atomics.load(v.i32, 32);
    if ((s1 & 1) !== 0) continue;
    const frameCount = v.f64[17];
    const lastFrameMs = v.f64[18];
    const emaFps = v.f64[19];
    const drawnChunks = v.i32[40];
    const totalChunks = v.i32[41];
    const pvsHidden = v.i32[42];
    const pvsClusters = v.i32[43];
    const nearPlane = v.f64[22];
    const farPlane = v.f64[23];
    const s2 = Atomics.load(v.i32, 32);
    if (s1 === s2) {
      out.frameCount = frameCount;
      out.lastFrameMs = lastFrameMs;
      out.emaFps = emaFps;
      out.drawnChunks = drawnChunks;
      out.totalChunks = totalChunks;
      out.pvsHidden = pvsHidden;
      out.pvsClusters = pvsClusters;
      out.nearPlane = nearPlane;
      out.farPlane = farPlane;
      return true;
    }
  }
  return false;
}

export function isRenderWorkerBusy(v: RenderSabViews): boolean {
  return Atomics.load(v.i32, SLOT_FRAME_REQ) !== Atomics.load(v.i32, SLOT_FRAME_ACK);
}

export function requestRenderFrame(v: RenderSabViews): number {
  return Atomics.add(v.i32, SLOT_FRAME_REQ, 1) + 1;
}

export function ackRenderFrame(v: RenderSabViews, seq: number): void {
  Atomics.store(v.i32, SLOT_FRAME_ACK, seq);
}

export function resetRenderFrameSync(v: RenderSabViews): void {
  Atomics.store(v.i32, SLOT_FRAME_REQ, 0);
  Atomics.store(v.i32, SLOT_FRAME_ACK, 0);
}

export type RenderEntityCmd =
  | { kind: 'brush-hidden'; entity: number; hidden: boolean }
  | { kind: 'brush-offset'; entity: number; offset: [number, number, number] }
  | { kind: 'brush-rotation'; entity: number; angles: [number, number, number] }
  | { kind: 'brush-clone'; srcEntity: number; dstEntity: number; anchors?: readonly [number | null, number | null]; offset: [number, number, number]; rotation?: [number, number, number]; pivot?: [number, number, number] }
  | { kind: 'brush-remove'; entity: number }
  | { kind: 'sprite-visible'; entity: number; visible: boolean }
  | { kind: 'beam-width' | 'smoke-size' | 'smoke-opacity'; entity: number; size: number }
  | { kind: 'beam-visible'; entity: number; visible: boolean }
  | { kind: 'dlight-active'; entity: number; active: boolean }
  | { kind: 'lightstyle'; style: number; pattern: string }
  | { kind: 'particle-active'; entity: number; active: boolean }
  | { kind: 'smoke-active'; entity: number; active: boolean }
  | { kind: 'worldtext'; entity: number; update: WorldTextUpdate }
  | { kind: 'script-overlay'; material: string | null }
  | { kind: 'color-correction'; change: ColorCorrectionChange }
  | { kind: 'tonemap'; change: TonemapChange }
  | { kind: 'round-reset' }
  | { kind: 'laser-clips'; fractions: number[] };

export type RenderPrefsCmd =
  | { kind: 'render-prefs'; prefs: RenderPrefs }
  | { kind: 'lighting'; patch: Partial<RenderLightingPrefs> }
  | { kind: 'lighting-mode'; mode: LightingMode }
  | { kind: 'fov'; fov: number }
  | { kind: 'cull-distance'; dist: number }
  | { kind: 'texture-quality'; quality: 'original' | 'mini' }
  | { kind: 'optimize-flags'; flags: Partial<OptimizeFlags> };

export type RenderWorkerInMessage =
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      renderSab: SharedArrayBuffer;
      width: number;
      height: number;
      dpr: number;
      wasmUrl: string;
      wasmB64?: string;
      prefs: RenderPrefs;
      optimize?: OptimizeFlags;
    }
  | {
      type: 'load-scene';
      reqId: number;
      glb: ArrayBuffer;
      pvsJson: string;
      skyCamera: SkyCameraParams | null;
      fogParams: FogParams | null;
      skyboxFaces: SkyboxFacePng[] | null;
      mosaicManifest: Record<string, string> | null;
      quality: 'original' | 'mini';
      entityIoJson: string | null;
      colorCorrectionsJson: string | null;
    }
  | { type: 'dispose-scene' }
  | { type: 'resize'; width: number; height: number; dpr?: number }
  | {
      type: 'render';
      seq: number;
      x?: number;
      y?: number;
      z?: number;
      yawRad?: number;
      pitchRad?: number;
      fovDeg?: number;
      flags?: number;
    }
  | { type: 'entity-cmd'; cmd: RenderEntityCmd }
  | { type: 'prefs-cmd'; cmd: RenderPrefsCmd }
  | { type: 'get-stats'; reqId: number };

export type RenderWorkerOutMessage =
  | { type: 'ready'; glAttrs?: RenderGlAttrs }
  | {
      type: 'scene-loaded';
      reqId: number;
      deathThresholdY: number;
      applied: boolean;
      loadTimings?: Record<string, number>;
      subdivPerf?: unknown;
      vlightPerf?: unknown;
    }
  | { type: 'scene-error'; reqId: number; message: string }
  | {
      type: 'stats';
      reqId: number;
      dts: number[];
      sceneStats: unknown;
      loadTimings?: Record<string, number>;
      subdivPerf?: unknown;
      vlightPerf?: unknown;
      drawnChunks: number;
      totalChunks: number;
      frameCount: number;
      emaFps: number;
      glAttrs?: RenderGlAttrs;
      colorCorrection?: unknown;
    }
  | { type: 'error'; message: string };
