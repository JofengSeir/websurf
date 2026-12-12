/**
 * Source `Water` 材质运行时入口（Water V2 单通道 Opaque-First 架构）。
 *
 * 旧版「3~4 趟整场景 RT + 隔帧/预算跳过/预测降载」已整体下线：
 *   - 加载期 `applyWaterShaders` 直接将 `vbsp_water` 材质转化为独立轻量 `ShaderMaterial`，
 *     预烘焙每顶点水深 `aWaterDepth`，并将主世界水面网格迁入独立 `WATER_LAYER`。
 *   - 运行期主通道不透明绘制完成后，`renderSkyPass` 紧接调用 `renderWaterV2Overlay`，
 *     通过单次 GPU 显存内 `copyFramebufferToTexture` + 仅画水面网格实现每帧 0 延后、0 丢弃的
 *     实时折射 + 轻量 SSR 倒影 + Beer-Lambert 水深吸收。
 */
import type * as THREE from 'three';
import { optimizeFlag } from '../config/optimize-flags.js';
import type { RenderFrameContext } from '../scene/render-context.js';
import {
  advanceWaterV2Animation,
  applyWaterV2,
  prewarmWaterV2,
  renderWaterV2Overlay,
  resetWaterV2,
  WATER_LAYER,
  waterV2Stats,
} from './water/water-v2.js';

const g = globalThis as {
  __vbspWaterStale?: {
    refrStale: boolean;
    mirrorStale: boolean;
    refrOn: number;
    reflOn: number;
    predThrottled: boolean;
    mode: 'v2-single-pass';
  };
};

/**
 * 帧前水体钩子（保持与 RenderSession 的调用契约）。
 * Water V2 不再执行整场景预渲染 RT Pass，仅推进时钟与同步诊断状态；
 * 实际水面绘制在主不透明通道之后由 `renderWaterV2Overlay` 完成。
 */
export function renderWaterFramePasses(
  _renderer: THREE.WebGLRenderer,
  _scene: THREE.Scene,
  _camera: THREE.Camera,
  frame?: RenderFrameContext,
): void {
  if (frame) frame.lastWaterPassMs = 0;
  advanceWaterV2Animation();
  const realtime = !optimizeFlag('skipWaterRt');
  g.__vbspWaterStale = {
    refrStale: false,
    mirrorStale: false,
    refrOn: realtime ? 1 : 0,
    reflOn: realtime ? 1 : 0,
    predThrottled: false,
    mode: 'v2-single-pass',
  };
}

/** 换图/卸载：清空 Water V2 登记与帧缓冲纹理。 */
export function resetWaterShaders(): void {
  resetWaterV2();
  delete g.__vbspWaterStale;
}

/** 加载期入口：将带 `vbsp_water` 元数据的材质转化为 Water V2。 */
export function applyWaterShaders(root: THREE.Object3D, opts?: { registerPlanes?: boolean }): number {
  return applyWaterV2(root, opts);
}

/** 诊断统计（兼容旧 waterStats 签名）。 */
export function waterStats(): { count: number; meshes: number; realtime: boolean } {
  return waterV2Stats();
}

export { prewarmWaterV2, renderWaterV2Overlay, WATER_LAYER };
