/** `apps/game` OffscreenCanvas 独立渲染 Worker：持有唯一的 `RenderSession` 与 `BrushEntityVisibility`，在独立线程以自身 `requestAnimationFrame` 驱动 WebGL2 绘制，通过无锁 `SharedArrayBuffer` 读取主线程 1000Hz 视觉相机位姿并回写遥测。 */

/// <reference lib="webworker" />

import { base64ToBytes, fetchWasmBytes } from '../../ts-shared/wasm/loader.js';
import { RenderSession } from '../scene/render-session.js';
import { BrushEntityVisibility } from '../scene/brush-entity-visibility.js';
import { buildSkyboxCubeTexture } from '../environment/skybox.js';
import { reportInjectStatsOnce } from '../scene/inject-stats.js';
import { applyLightingPresentation, applyRenderPrefs, seedRenderPrefsCache } from '../config/render-prefs.js';
import { setOptimizeFlags } from '../config/optimize-flags.js';
import {
  ackRenderFrame,
  createRenderSabViews,
  readRenderPose,
  RENDER_FLAG_HIDDEN,
  RENDER_FLAG_LOW_REFRESH,
  RENDER_FLAG_PRED_READY,
  RENDER_FLAG_RUNNING,
  resetRenderFrameSync,
  writeRenderTelemetry,
  type RenderPoseScratch,
  type RenderSabViews,
  type RenderWorkerInMessage,
  type RenderWorkerOutMessage,
} from '../render/render-sab.js';

export interface RenderWorkerWasmApi {
  initSync(bytes: ArrayBuffer): void;
  mosaicDecode(code: string, scale: number): Uint8Array;
}

/** 安装 OffscreenCanvas 离屏渲染 Worker 逻辑（当前仅 game 可选启用，debug 走主线程渲染；入口文件只负责绑定 wasm 的 `initSync` 与 `mosaic_decode`）。 */
export function installRenderWorker(wasm: RenderWorkerWasmApi): void {
  let session: RenderSession | null = null;
  let brushVisibility: BrushEntityVisibility | null = null;
  let sabViews: RenderSabViews | null = null;
  let sceneReady = false;
  let pendingInjectReport = false;
  let injectReported = false;
  let pendingLaserClips: number[] | null = null;
  let wasmReady = false;
  let initPromise: Promise<void> | null = null;

  const poseScratch: RenderPoseScratch = {
    x: 0,
    y: 100,
    z: 0,
    yawRad: 0,
    pitchRad: 0,
    fovDeg: 73.74,
    prevX: 0,
    prevY: 100,
    prevZ: 0,
    physAccSec: 1,
    physStepSec: 1 / 66,
    writtenAbsMs: 0,
    flags: 0,
  };

  const DT_RING_CAP = 240;
  const dtRing = new Float64Array(DT_RING_CAP);
  let dtWriteIdx = 0;
  let dtCount = 0;
  let lastRafAt = 0;
  let frameCount = 0;
  let emaFps = 0;
  let lastDrawnChunks = 0;
  let lastTotalChunks = 0;
  let workerRafId = 0;
  const hasWorkerRaf = typeof self.requestAnimationFrame === 'function';

  function stopWorkerRaf(): void {
    if (workerRafId !== 0 && typeof self.cancelAnimationFrame === 'function') {
      self.cancelAnimationFrame(workerRafId);
    }
    workerRafId = 0;
  }

  function workerRafTick(now: number): void {
    workerRafId = 0;
    if (!sceneReady || !session || !sabViews) return;
    workerRafId = self.requestAnimationFrame(workerRafTick);
    renderOneFrame(now);
  }

  function startWorkerRaf(): void {
    if (!hasWorkerRaf || workerRafId !== 0 || !sceneReady) return;
    workerRafId = self.requestAnimationFrame(workerRafTick);
  }

  function postOut(msg: RenderWorkerOutMessage): void {
    self.postMessage(msg);
  }

  function renderOneFrame(
    now: number,
    snapshot?: {
      x?: number;
      y?: number;
      z?: number;
      yawRad?: number;
      pitchRad?: number;
      fovDeg?: number;
      flags?: number;
    },
  ): void {
    if (!session || !sabViews || !sceneReady) return;
    const hasSnapshot =
      snapshot !== undefined &&
      typeof snapshot.x === 'number' &&
      typeof snapshot.y === 'number' &&
      typeof snapshot.z === 'number' &&
      typeof snapshot.yawRad === 'number' &&
      typeof snapshot.pitchRad === 'number' &&
      typeof snapshot.fovDeg === 'number' &&
      typeof snapshot.flags === 'number';
    if (!hasSnapshot && !readRenderPose(sabViews, poseScratch)) return;
    const flags = hasSnapshot ? snapshot.flags! : poseScratch.flags;
    if ((flags & RENDER_FLAG_RUNNING) === 0 || (flags & RENDER_FLAG_HIDDEN) !== 0) {
      lastRafAt = 0;
      return;
    }

    if (lastRafAt > 0) {
      const dt = now - lastRafAt;
      if (dt > 0 && dt < 500) {
        dtRing[dtWriteIdx] = dt;
        dtWriteIdx = (dtWriteIdx + 1) % DT_RING_CAP;
        if (dtCount < DT_RING_CAP) dtCount++;
        const instFps = 1000 / dt;
        emaFps = emaFps > 0 ? emaFps * 0.9 + instFps * 0.1 : instFps;
      }
    }
    lastRafAt = now;

    if (hasSnapshot) {
      session.camera.position.set(snapshot.x!, snapshot.y!, snapshot.z!);
      session.camera.rotation.set(snapshot.pitchRad!, snapshot.yawRad!, 0, 'YXZ');
      if (snapshot.fovDeg! > 0 && Math.abs(session.camera.fov - snapshot.fovDeg!) > 1e-4) {
        session.setFov(snapshot.fovDeg!);
      }
    } else {
      const stepSec = poseScratch.physStepSec > 1e-4 ? poseScratch.physStepSec : 1 / 66;
      const elapsedSec = Math.min(
        stepSec,
        Math.max(0, (performance.timeOrigin + performance.now() - poseScratch.writtenAbsMs) / 1000),
      );
      const alpha = Math.max(0, Math.min(1, (poseScratch.physAccSec + elapsedSec) / stepSec));
      session.camera.position.set(
        poseScratch.prevX + (poseScratch.x - poseScratch.prevX) * alpha,
        poseScratch.prevY + (poseScratch.y - poseScratch.prevY) * alpha,
        poseScratch.prevZ + (poseScratch.z - poseScratch.prevZ) * alpha,
      );
      session.camera.rotation.set(poseScratch.pitchRad, poseScratch.yawRad, 0, 'YXZ');
      if (poseScratch.fovDeg > 0 && Math.abs(session.camera.fov - poseScratch.fovDeg) > 1e-4) {
        session.setFov(poseScratch.fovDeg);
      }
    }

    const t0 = performance.now();
    const vis = session.frame({
      updateNearPlane: (flags & RENDER_FLAG_PRED_READY) !== 0,
      lowRefresh: (flags & RENDER_FLAG_LOW_REFRESH) !== 0,
    });
    const frameMs = performance.now() - t0;
    frameCount++;

    if (pendingInjectReport && !injectReported) {
      injectReported = true;
      pendingInjectReport = false;
      reportInjectStatsOnce(session.scene);
    }

    if (vis) {
      lastDrawnChunks = vis.visible;
      lastTotalChunks = vis.visible + vis.culledByDistance + vis.culledByPvs;
    }
    const pvsStats = session.pvsManager?.getStats();
    writeRenderTelemetry(
      sabViews,
      frameCount,
      frameMs,
      emaFps,
      lastDrawnChunks,
      lastTotalChunks,
      vis?.culledByPvs ?? 0,
      pvsStats?.visibleCount ?? 0,
      session.camera.near,
      session.camera.far,
    );
  }

  async function ensureWasm(wasmUrl: string, wasmB64?: string): Promise<void> {
    if (wasmReady) return;
    if (wasmB64) {
      wasm.initSync(base64ToBytes(wasmB64).buffer as ArrayBuffer);
      wasmReady = true;
      return;
    }
    const bytes = await fetchWasmBytes(wasmUrl);
    wasm.initSync(bytes.buffer as ArrayBuffer);
    wasmReady = true;
  }

  self.onmessage = (e: MessageEvent<RenderWorkerInMessage>) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'init') {
      initPromise = (async () => {
        try {
          await ensureWasm(msg.wasmUrl, msg.wasmB64);
          seedRenderPrefsCache(msg.prefs);
          applyRenderPrefs(msg.prefs);
          if (msg.optimize) setOptimizeFlags(msg.optimize);
          sabViews = createRenderSabViews(msg.renderSab);
          resetRenderFrameSync(sabViews);
          session = new RenderSession({
            canvas: msg.canvas,
            width: msg.width,
            height: msg.height,
            dpr: msg.dpr,
            app: 'game',
            backgroundColor: 0x222222,
            mosaic: { decode: wasm.mosaicDecode },
            viewportSource: 'full-window',
            probe: false,
          });
          session.camera.position.set(0, 100, 0);
          postOut({ type: 'ready', glAttrs: session.getContextAttributes() });
        } catch (err) {
          postOut({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        }
      })();
      return;
    }

    if (msg.type === 'load-scene') {
      void (async () => {
        if (initPromise) await initPromise;
        if (!session) {
          postOut({ type: 'scene-error', reqId: msg.reqId, message: 'RenderSession 未初始化' });
          return;
        }
        try {
          sceneReady = false;
          pendingLaserClips = null;
          const skyboxTexture = await buildSkyboxCubeTexture(msg.skyboxFaces);
          const result = await session.loadScene({
            glb: msg.glb,
            pvsJson: msg.pvsJson,
            skyCamera: msg.skyCamera,
            fogParams: msg.fogParams,
            skyboxTexture,
            mosaicManifest: msg.mosaicManifest,
            quality: msg.quality,
            entityIoJson: msg.entityIoJson,
            colorCorrectionsJson: msg.colorCorrectionsJson,
          });
          brushVisibility?.dispose();
          brushVisibility = new BrushEntityVisibility();
          brushVisibility.build(session.scene);
          pendingInjectReport = result.applied;
          injectReported = false;
          lastRafAt = 0;
          sceneReady = true;
          startWorkerRaf();
          if (pendingLaserClips) {
            session.setLaserClipFractions(pendingLaserClips);
          }
          const g = globalThis as {
            __vbspLoadTimings?: Record<string, number>;
            __vbspSubdivPerf?: unknown;
            __vbspVLightPerf?: unknown;
          };
          postOut({
            type: 'scene-loaded',
            reqId: msg.reqId,
            deathThresholdY: result.bbox.min.y,
            applied: result.applied,
            loadTimings: g.__vbspLoadTimings,
            subdivPerf: g.__vbspSubdivPerf,
            vlightPerf: g.__vbspVLightPerf,
          });
        } catch (err) {
          postOut({
            type: 'scene-error',
            reqId: msg.reqId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return;
    }

    if (msg.type === 'dispose-scene') {
      sceneReady = false;
      stopWorkerRaf();
      pendingInjectReport = false;
      injectReported = false;
      pendingLaserClips = null;
      brushVisibility?.dispose();
      brushVisibility = null;
      session?.disposeScene();
      return;
    }

    if (msg.type === 'render') {
      try {
        renderOneFrame(performance.now(), msg);
      } finally {
        if (sabViews) ackRenderFrame(sabViews, msg.seq);
      }
      return;
    }

    if (msg.type === 'resize') {
      if (!session && initPromise) {
        void initPromise.then(() => session?.resize(msg.width, msg.height, msg.dpr));
      } else {
        session?.resize(msg.width, msg.height, msg.dpr);
      }
      return;
    }

    if (msg.type === 'entity-cmd') {
      const c = msg.cmd;
      if (c.kind === 'brush-hidden') brushVisibility?.setEntityHidden(c.entity, c.hidden);
      else if (c.kind === 'brush-offset') {
        brushVisibility?.setEntityOffset(c.entity, c.offset);
        session?.setEntityOffset(c.entity, c.offset);
      } else if (c.kind === 'brush-rotation') {
        brushVisibility?.setEntityRotation(c.entity, c.angles);
        session?.setEntityRotation(c.entity, c.angles);
      } else if (c.kind === 'brush-clone') {
        brushVisibility?.setCloneObserver((entityIndex, group) => {
          session?.registerDynamicEntityGroup(
            entityIndex,
            group as Parameters<NonNullable<typeof session>['registerDynamicEntityGroup']>[1],
          );
        });
        const cloned = brushVisibility?.cloneEntityGroup(c.srcEntity, c.dstEntity, c.offset, c.rotation);
        if (cloned && session) {
          session.registerDynamicEntityGroup(
            c.dstEntity,
            cloned as Parameters<typeof session.registerDynamicEntityGroup>[1],
          );
        }
        session?.cloneExtraEntity(c.srcEntity, c.dstEntity, c.offset, c.anchors, c.rotation, c.pivot, c.lighting);
      } else if (c.kind === 'brush-remove') {
        brushVisibility?.removeEntityGroup(c.entity);
        session?.unregisterDynamicEntityGroup(c.entity);
        session?.removeExtraEntity(c.entity);
      } else if (c.kind === 'sprite-visible') {
        session?.setSpriteVisible(c.entity, c.visible);
      } else if (c.kind === 'beam-width' || c.kind === 'smoke-size' || c.kind === 'smoke-opacity') {
        session?.setEffectSize(c.kind, c.entity, c.size);
      } else if (c.kind === 'beam-visible') {
        session?.setBeamVisible(c.entity, c.visible);
      } else if (c.kind === 'dlight-active') {
        session?.setDynamicLightActive(c.entity, c.active);
      } else if (c.kind === 'lightstyle') {
        session?.setLightStyle(c.style, c.pattern);
      } else if (c.kind === 'particle-active') {
        session?.setParticleActive(c.entity, c.active);
      } else if (c.kind === 'smoke-active') {
        session?.setSmokeActive(c.entity, c.active);
      } else if (c.kind === 'worldtext') {
        session?.setWorldText(c.entity, c.update);
      } else if (c.kind === 'script-overlay') {
        session?.setScriptOverlay(c.material);
      } else if (c.kind === 'color-correction') {
        session?.applyColorCorrectionChange(c.change);
      } else if (c.kind === 'tonemap') {
        session?.applyTonemapChange(c.change);
      } else if (c.kind === 'round-reset') {
        session?.resetRoundVisualState();
      } else if (c.kind === 'laser-clips') {
        pendingLaserClips = c.fractions;
        if (sceneReady) session?.setLaserClipFractions(c.fractions);
      }
      return;
    }

    if (msg.type === 'prefs-cmd') {
      const applyCmd = () => {
        const c = msg.cmd;
        if (c.kind === 'render-prefs') {
          seedRenderPrefsCache(c.prefs);
          applyRenderPrefs(c.prefs);
          session?.setFov(c.prefs.camera.fov);
          session?.setCullDistance(c.prefs.culling.distance);
        } else if (c.kind === 'lighting') {
          applyLightingPresentation(c.patch);
        } else if (c.kind === 'lighting-mode') {
          session?.setLightingMode(c.mode);
        } else if (c.kind === 'fov') {
          session?.setFov(c.fov);
        } else if (c.kind === 'cull-distance') {
          session?.setCullDistance(c.dist);
        } else if (c.kind === 'texture-quality') {
          void session?.applyTextureQuality(c.quality);
        } else if (c.kind === 'optimize-flags') {
          setOptimizeFlags(c.flags);
        }
      };
      if (!session && initPromise) {
        void initPromise.then(applyCmd);
      } else {
        applyCmd();
      }
      return;
    }

    if (msg.type === 'get-stats') {
      const dts: number[] = [];
      const start = (dtWriteIdx - dtCount + DT_RING_CAP) % DT_RING_CAP;
      for (let i = 0; i < dtCount; i++) {
        dts.push(dtRing[(start + i) % DT_RING_CAP]);
      }
      const g = globalThis as {
        __vbspSceneStats?: () => unknown;
        __vbspLoadTimings?: Record<string, number>;
        __vbspSubdivPerf?: unknown;
        __vbspVLightPerf?: unknown;
      };
      postOut({
        type: 'stats',
        reqId: msg.reqId,
        dts,
        sceneStats: g.__vbspSceneStats ? g.__vbspSceneStats() : null,
        loadTimings: g.__vbspLoadTimings,
        subdivPerf: g.__vbspSubdivPerf,
        vlightPerf: g.__vbspVLightPerf,
        drawnChunks: lastDrawnChunks,
        totalChunks: lastTotalChunks,
        frameCount,
        emaFps,
        glAttrs: session?.getContextAttributes(),
        colorCorrection: session?.getColorCorrectionState() ?? null,
      });
    }
  };
}
