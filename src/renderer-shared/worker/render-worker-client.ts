/** OffscreenCanvas 渲染 Worker 客户端代理：封装 SAB 同步、异步场景装载、偏好/实体命令转发与渲染探针。 */

import type * as THREE from 'three';
import {
  createRenderSabViews,
  readRenderTelemetry,
  RENDER_FLAG_HIDDEN,
  RENDER_FLAG_LOW_REFRESH,
  RENDER_FLAG_PRED_READY,
  RENDER_FLAG_RUNNING,
  RENDER_SAB_BYTES,
  resetRenderFrameSync,
  writeRenderPose,
  type RenderEntityCmd,
  type RenderPrefsCmd,
  type RenderSabViews,
  type RenderTelemetryScratch,
  type RenderWorkerInMessage,
  type RenderWorkerOutMessage,
} from '../render/render-sab.js';
import { readRenderPrefs, type RenderPrefs } from '../config/render-prefs.js';
import { optimizeFlags, type OptimizeFlags } from '../config/optimize-flags.js';
import type { FramePacer } from '../render/frame-pacer.js';
import type { SceneDataMessage } from '../../ts-shared/world/scene-data.js';

export interface RenderWorkerInitOptions {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  dpr: number;
  workerUrl: string;
  wasmUrl: string;
  pacer: FramePacer;
}

export interface RenderWorkerPoseState {
  camera: THREE.PerspectiveCamera | null;
  predReady: boolean;
  running: boolean;
  isLowRefresh: boolean;
  cameraCur: { x: number; y: number; z: number } | null;
  cameraPrev: { x: number; y: number; z: number } | null;
  holdPoint: unknown;
  simClockRunning: boolean;
  simClockPendingMs: number;
  physicsAccumulator: number;
  physicsTickHz: number;
}

export class RenderWorkerClient {
  private worker: Worker | null = null;
  private sab: SharedArrayBuffer | null = null;
  private sabViews: RenderSabViews | null = null;
  private reqId = 1;
  private hidden = false;
  private sceneWaiters = new Map<number, { res: (v: { deathThresholdY: number; applied: boolean }) => void; rej: (e: Error) => void }>();
  private statsWaiters = new Map<number, (v: unknown) => void>();
  private readonly telemetryScratch: RenderTelemetryScratch = {
    frameCount: 0,
    lastFrameMs: 0,
    emaFps: 0,
    drawnChunks: 0,
    totalChunks: 0,
    pvsHidden: 0,
    pvsClusters: 0,
    nearPlane: 7,
    farPlane: 100000,
  };

  init(opts: RenderWorkerInitOptions): void {
    this.sab = new SharedArrayBuffer(RENDER_SAB_BYTES);
    this.sabViews = createRenderSabViews(this.sab);
    resetRenderFrameSync(this.sabViews);
    const offscreen = opts.canvas.transferControlToOffscreen();
    const worker = new Worker(opts.workerUrl, { type: 'module' });
    this.worker = worker;
    worker.onmessage = (e: MessageEvent<RenderWorkerOutMessage>) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        if (msg.glAttrs) opts.pacer.setGlAttrs(msg.glAttrs);
      } else if (msg.type === 'scene-loaded') {
        const g = globalThis as {
          __vbspLoadTimings?: Record<string, number>;
          __vbspSubdivPerf?: unknown;
          __vbspVLightPerf?: unknown;
        };
        if (msg.loadTimings) g.__vbspLoadTimings = msg.loadTimings;
        if (msg.subdivPerf) g.__vbspSubdivPerf = msg.subdivPerf;
        if (msg.vlightPerf) g.__vbspVLightPerf = msg.vlightPerf;
        const w = this.sceneWaiters.get(msg.reqId);
        if (w) {
          this.sceneWaiters.delete(msg.reqId);
          w.res({ deathThresholdY: msg.deathThresholdY, applied: msg.applied });
        }
      } else if (msg.type === 'scene-error') {
        const w = this.sceneWaiters.get(msg.reqId);
        if (w) {
          this.sceneWaiters.delete(msg.reqId);
          w.rej(new Error(msg.message));
        }
      } else if (msg.type === 'stats') {
        const w = this.statsWaiters.get(msg.reqId);
        if (w) {
          this.statsWaiters.delete(msg.reqId);
          w(msg);
        }
      } else if (msg.type === 'error') {
        console.error('[render-worker] 错误:', msg.message);
      }
    };
    const initMsg: RenderWorkerInMessage = {
      type: 'init',
      canvas: offscreen,
      renderSab: this.sab,
      width: opts.width,
      height: opts.height,
      dpr: opts.dpr,
      wasmUrl: opts.wasmUrl,
      prefs: readRenderPrefs(),
      optimize: { ...optimizeFlags() },
    };
    worker.postMessage(initMsg, [offscreen]);
    (globalThis as { __vbspWorkerStats?: () => Promise<unknown> }).__vbspWorkerStats = () => this.getStats();
    (globalThis as { __vbspRenderProbe?: { snapshot: () => unknown } }).__vbspRenderProbe = {
      snapshot: () => {
        if (this.sabViews) readRenderTelemetry(this.sabViews, this.telemetryScratch);
        return {
          scope: 'game',
          renderMode: 'worker',
          prefs: readRenderPrefs(),
          cull: { distance: 0, auto: 0, configured: readRenderPrefs().culling.distance },
          pvs: {
            enabled: readRenderPrefs().culling.pvs,
            pvsHidden: this.telemetryScratch.pvsHidden,
            clusters: this.telemetryScratch.pvsClusters,
          },
          telemetry: { ...this.telemetryScratch },
        };
      },
    };
  }

  loadScene(
    data: SceneDataMessage,
    mosaicManifest: Record<string, string> | null,
    quality: 'original' | 'mini',
  ): Promise<{ deathThresholdY: number; applied: boolean }> {
    if (!this.worker) return Promise.reject(new Error('render worker not initialized'));
    const reqId = this.reqId++;
    return new Promise<{ deathThresholdY: number; applied: boolean }>((res, rej) => {
      this.sceneWaiters.set(reqId, { res, rej });
      const transfer: Transferable[] = [data.glb];
      if (data.skyboxFaces) {
        for (const f of data.skyboxFaces) {
          if (f.png.byteOffset === 0 && f.png.byteLength === f.png.buffer.byteLength) {
            transfer.push(f.png.buffer);
          }
        }
      }
      const msg: RenderWorkerInMessage = {
        type: 'load-scene',
        reqId,
        glb: data.glb,
        pvsJson: data.pvsJson,
        skyCamera: data.skyCamera ?? null,
        fogParams: data.fogParams ?? null,
        skyboxFaces: data.skyboxFaces ?? null,
        mosaicManifest,
        quality,
        entityIoJson: data.entityIoJson ?? null,
        colorCorrectionsJson: data.colorCorrectionsJson ?? null,
      };
      this.worker!.postMessage(msg, transfer);
    });
  }

  disposeScene(): void {
    this.worker?.postMessage({ type: 'dispose-scene' } satisfies RenderWorkerInMessage);
  }

  resize(width: number, height: number, dpr?: number): void {
    this.worker?.postMessage({ type: 'resize', width, height, dpr } satisfies RenderWorkerInMessage);
  }

  sendEntityCmd(cmd: RenderEntityCmd): void {
    this.worker?.postMessage({ type: 'entity-cmd', cmd } satisfies RenderWorkerInMessage);
  }

  sendPrefsCmd(cmd: RenderPrefsCmd): void {
    this.worker?.postMessage({ type: 'prefs-cmd', cmd } satisfies RenderWorkerInMessage);
  }

  syncRenderPrefs(prefs: RenderPrefs): void {
    this.sendPrefsCmd({ kind: 'render-prefs', prefs });
  }

  sendOptimizeFlags(flags: Partial<OptimizeFlags>): void {
    this.sendPrefsCmd({ kind: 'optimize-flags', flags });
  }

  getRenderedFrameCount(): number | null {
    if (!this.sabViews) return null;
    if (!readRenderTelemetry(this.sabViews, this.telemetryScratch)) return null;
    return this.telemetryScratch.frameCount;
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
  }

  getStats(): Promise<unknown> {
    if (!this.worker) return Promise.resolve(null);
    const reqId = this.reqId++;
    return new Promise((res) => {
      this.statsWaiters.set(reqId, res);
      this.worker!.postMessage({ type: 'get-stats', reqId } satisfies RenderWorkerInMessage);
    });
  }

  syncPoseToSab(state: RenderWorkerPoseState): void {
    if (!this.sabViews || !state.camera) return;
    let flags = 0;
    if (state.predReady) flags |= RENDER_FLAG_PRED_READY;
    if (state.running) flags |= RENDER_FLAG_RUNNING;
    if (this.hidden) flags |= RENDER_FLAG_HIDDEN;
    if (state.isLowRefresh) flags |= RENDER_FLAG_LOW_REFRESH;
    const writtenAbsMs = performance.timeOrigin + performance.now();
    if (state.cameraCur && state.cameraPrev && !state.holdPoint && state.simClockRunning) {
      const physStepSec = 1 / state.physicsTickHz;
      const physAccSec = state.physicsAccumulator + state.simClockPendingMs / 1000;
      writeRenderPose(
        this.sabViews,
        state.cameraCur.x,
        state.cameraCur.y,
        state.cameraCur.z,
        state.camera.rotation.y,
        state.camera.rotation.x,
        state.camera.fov,
        state.cameraPrev.x,
        state.cameraPrev.y,
        state.cameraPrev.z,
        physAccSec,
        physStepSec,
        writtenAbsMs,
        flags,
      );
      return;
    }
    writeRenderPose(
      this.sabViews,
      state.camera.position.x,
      state.camera.position.y,
      state.camera.position.z,
      state.camera.rotation.y,
      state.camera.rotation.x,
      state.camera.fov,
      state.camera.position.x,
      state.camera.position.y,
      state.camera.position.z,
      1,
      1,
      writtenAbsMs,
      flags,
    );
  }
}
