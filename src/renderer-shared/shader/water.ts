/**
 * Source `Water` 实时渲染调度门面（完全解耦、零延后/零丢弃）：
 * - 底层视觉完全复用经过验证的 `refract-underwater.ts`（半分辨率折射 RT + 硬件 DepthTexture 逐像素岸线水深，同时驱动 `refract.ts` 瀑布/光束材质）
 *   与 `planar-reflect.ts`（单层 512² 斜裁剪平面镜像 RT）。
 * - 彻底移除旧版 560 行延后/丢弃/降频/预测降载调度器（`refrCadence` / `mirrorCadence` / `waterBudgetSaysSkip` / `predThrottled`）。
 * - 仅保留两项无损物理门控：
 *   1. 视锥门控：视野内无水面时不跑水面 Pass（若存在可见 `Refract` 材质则仅补跑折射 RT）；
 *   2. 静止门控：相机未移动且当前可见 RT 均已就绪时直接复用（0 GPU 开销，无画面差异）。
 */
import * as THREE from 'three';
import { optimizeFlag } from '../config/optimize-flags.js';
import {
  readWaterForcePassEscapeHatch,
  type RenderFrameContext,
} from '../scene/render-context.js';
import {
  mirrorPlanes,
  reflOnUniform,
  renderMirrorPlane,
  resetMirrorState,
  type MirrorPlane,
} from './water/planar-reflect.js';
import {
  advanceWaterAnimation,
  cullBeneathMaterials,
  hasRefractionTarget,
  hasVisibleRefractMeshes,
  needsRefractionDepthPass,
  refrOnUniform,
  renderRefraction,
  resetRefractionState,
  updateRefrUniforms,
  visibleWaterHeights,
  waterMaterials,
} from './water/refract-underwater.js';

const g = globalThis as {
  __vbspWaterFrustumGate?: boolean;
  __vbspWaterRtEps?: number;
  __vbspWaterRtCos?: number;
  __vbspWaterStale?: {
    refrStale: boolean;
    mirrorStale: boolean;
    refrOn: number;
    reflOn: number;
    predThrottled: boolean;
  };
};

/** 静止门控阈值：相机几乎未移动/未转向时跳过重复整场景 RT 渲染（0 画面差异）。 */
const RT_MOVE_EPS = 0.5;
const RT_TURN_COS = 0.999999;

const _lastCamPos = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN);
const _lastCamDir = new THREE.Vector3();
const _tmpCamDir = new THREE.Vector3();

let mirrorRenderSeq = 0;
let mirrorPendingLayers = 0;
let skipWaterRtActive = false;
let savedRefrOn = 1;
let savedReflOn = 1;

function syncWaterDiag(): void {
  g.__vbspWaterStale = {
    refrStale: false,
    mirrorStale: false,
    refrOn: refrOnUniform.value,
    reflOn: reflOnUniform.value,
    predThrottled: false,
  };
}

function cameraMoved(camera: THREE.Camera): boolean {
  if (!Number.isFinite(_lastCamPos.x)) return true;
  camera.getWorldDirection(_tmpCamDir);
  const eps = g.__vbspWaterRtEps ?? RT_MOVE_EPS;
  const cos = g.__vbspWaterRtCos ?? RT_TURN_COS;
  return _lastCamPos.distanceTo(camera.position) > eps || _lastCamDir.dot(_tmpCamDir) < cos;
}

function markCameraPose(camera: THREE.Camera): void {
  camera.getWorldDirection(_tmpCamDir);
  _lastCamPos.copy(camera.position);
  _lastCamDir.copy(_tmpCamDir);
}

/** 挑选本帧最需要更新的 1 层可见镜像平面（优先未初始化的平面，其次最久未更新的平面）。 */
function pickMirrorPlane(
  visibleHeights: Set<number> | null,
): { plane: MirrorPlane | null; visibleCount: number } {
  let best: MirrorPlane | null = null;
  let visibleCount = 0;
  for (const p of mirrorPlanes.values()) {
    const key = Math.round(p.height * 100) / 100;
    if (visibleHeights && !visibleHeights.has(key)) continue;
    visibleCount++;
    if (!best) {
      best = p;
      continue;
    }
    const bestUninit = best.rt === null;
    const pUninit = p.rt === null;
    if (pUninit && !bestUninit) {
      best = p;
    } else if (pUninit === bestUninit && p.lastRenderedSeq < best.lastRenderedSeq) {
      best = p;
    }
  }
  return { plane: best, visibleCount };
}

/** 视野内无水面时，若存在可见 `Refract` 材质（瀑布/光束/传送门），仍需刷新共享折射 RT。 */
function renderRefractOnlyPass(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  frame?: RenderFrameContext,
): void {
  if (refrOnUniform.value <= 0.5) return;
  if (!hasVisibleRefractMeshes(camera)) return;
  updateRefrUniforms(camera, renderer, true);
  if (hasRefractionTarget() && !cameraMoved(camera)) return;
  if (frame) frame.heavyPassUsed = true;
  const t0 = performance.now();
  renderRefraction(renderer, scene, camera, true);
  if (frame) frame.lastWaterPassMs = performance.now() - t0;
  markCameraPose(camera);
  syncWaterDiag();
}

export function renderWaterFramePasses(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  frame?: RenderFrameContext,
): void {
  if (frame) frame.lastWaterPassMs = 0;

  if (optimizeFlag('skipWaterRt')) {
    if (!skipWaterRtActive) {
      skipWaterRtActive = true;
      savedRefrOn = refrOnUniform.value;
      savedReflOn = reflOnUniform.value;
      refrOnUniform.value = 0;
      reflOnUniform.value = 0;
      syncWaterDiag();
    }
    if (waterMaterials.size > 0) {
      advanceWaterAnimation();
      cullBeneathMaterials(camera);
    }
    return;
  }

  if (skipWaterRtActive) {
    skipWaterRtActive = false;
    refrOnUniform.value = savedRefrOn;
    reflOnUniform.value = savedReflOn;
    _lastCamPos.set(Number.NaN, Number.NaN, Number.NaN);
    mirrorPendingLayers = 0;
    syncWaterDiag();
  }

  if (waterMaterials.size === 0) {
    renderRefractOnlyPass(renderer, scene, camera, frame);
    return;
  }

  advanceWaterAnimation();
  cullBeneathMaterials(camera);
  if (refrOnUniform.value <= 0.5 && reflOnUniform.value <= 0.5) return;

  // 每帧刷新屏幕空间折射矩阵与视口 uniform，保证相机移动时折射投影严丝合缝。
  updateRefrUniforms(camera, renderer, true);

  const gateOn = g.__vbspWaterFrustumGate !== false;
  const visibleHeights = gateOn ? visibleWaterHeights(camera) : null;
  const forcedPass = frame ? frame.waterForcePass : readWaterForcePassEscapeHatch();

  // 加载期预热通道（`prewarm.ts` 显式指定 `'refr'` 或 `'mirror'`）：直接编译并分配对应 RT。
  if (forcedPass === 'refr' || forcedPass === 'mirror') {
    const t0 = performance.now();
    if (forcedPass === 'refr' && refrOnUniform.value > 0.5) {
      if (frame) frame.heavyPassUsed = true;
      renderRefraction(renderer, scene, camera, !needsRefractionDepthPass(visibleHeights));
    } else if (forcedPass === 'mirror' && reflOnUniform.value > 0.5 && mirrorPlanes.size > 0) {
      const picked = pickMirrorPlane(visibleHeights).plane ?? mirrorPlanes.values().next().value ?? null;
      if (picked) {
        if (frame) frame.heavyPassUsed = true;
        renderMirrorPlane(renderer, scene, camera, picked, waterMaterials);
        picked.lastRenderedSeq = ++mirrorRenderSeq;
      }
    }
    if (frame) frame.lastWaterPassMs = performance.now() - t0;
    syncWaterDiag();
    return;
  }

  if (visibleHeights && visibleHeights.size === 0) {
    renderRefractOnlyPass(renderer, scene, camera, frame);
    return;
  }

  const moved = cameraMoved(camera);
  const { plane: mirrorPlane, visibleCount } =
    reflOnUniform.value > 0.5 ? pickMirrorPlane(visibleHeights) : { plane: null, visibleCount: 0 };

  const needRefr = refrOnUniform.value > 0.5 && (!hasRefractionTarget() || moved);
  const needMirror =
    mirrorPlane !== null && (mirrorPlane.rt === null || moved || mirrorPendingLayers > 0);

  if (!needRefr && !needMirror) return;

  const t0 = performance.now();
  if (needRefr) {
    if (frame) frame.heavyPassUsed = true;
    renderRefraction(renderer, scene, camera, !needsRefractionDepthPass(visibleHeights));
  }
  if (needMirror && mirrorPlane) {
    if (frame) frame.heavyPassUsed = true;
    renderMirrorPlane(renderer, scene, camera, mirrorPlane, waterMaterials);
    mirrorPlane.lastRenderedSeq = ++mirrorRenderSeq;
    if (moved) {
      mirrorPendingLayers = Math.max(0, visibleCount - 1);
    } else if (mirrorPendingLayers > 0) {
      mirrorPendingLayers--;
    }
  }
  if (frame) frame.lastWaterPassMs = performance.now() - t0;
  if (moved) markCameraPose(camera);
  syncWaterDiag();
}

/** 换图/卸载：释放镜像/折射 RT 与本地登记，复位所有水面状态。 */
export function resetWaterShaders(): void {
  resetMirrorState();
  resetRefractionState();
  mirrorRenderSeq = 0;
  mirrorPendingLayers = 0;
  skipWaterRtActive = false;
  savedRefrOn = 1;
  savedReflOn = 1;
  _lastCamPos.set(Number.NaN, Number.NaN, Number.NaN);
  _lastCamDir.set(0, 0, 0);
}

export { applyWaterShaders, waterStats } from './water/refract-underwater.js';
