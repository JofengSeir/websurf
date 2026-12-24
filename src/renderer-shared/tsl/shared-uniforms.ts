/**
 * 跨全场景共享的 TSL 响应式 Uniform 与 RGBExp32 → HalfFloat 图集解码器。
 * 口径与 `src/renderer-shared/shader/lightmap/state.ts` 及 `dynamic-lights.ts` 保持一致。
 */
import * as THREE from 'three';
import { uniform, uniformArray } from 'three/tsl';
import { create2dCanvas } from '../render/create-renderer.js';

export const TSL_SPOT_MAX = 8;
export const TSL_DLIGHT_MAX = 8;

export interface TslSpotLightInput {
  position: readonly [number, number, number];
  direction: readonly [number, number, number];
  color: readonly [number, number, number];
  intensity: number;
  range: number;
  cosOuter: number;
  cosInner: number;
}

export interface TslDLightInput {
  position: readonly [number, number, number];
  color: readonly [number, number, number];
  range: number;
}

// 静态光照呈现默认参数
export const tslExposure = uniform(2.0);
export const tslLightGamma = uniform(1.0);
export const tslLightFloor = uniform(0.0);
export const tslBakedMix = uniform(1.0);
export const tslAmbientScale = uniform(1.0);
export const tslVhvGain = uniform(1.0);
export const tslVhvLinear = uniform(0.0);
export const tslFogMaxDensity = uniform(1.0);
/** 0 = 硬件双线性，1 = 4-tap Catmull-Rom Bicubic（仅在 HalfFloat 图集下生效）。 */
export const tslLightmapFilterMode = uniform(0.0);
export const tslBumpStrength = uniform(0.45);
export const tslBumpDetail = uniform(0.55);

// 动态聚光灯 / 点光共享数组
export const tslSpotCount = uniform(0);
export const tslSpotPos = uniformArray(
  Array.from({ length: TSL_SPOT_MAX }, () => new THREE.Vector3()),
  'vec3',
);
export const tslSpotDir = uniformArray(
  Array.from({ length: TSL_SPOT_MAX }, () => new THREE.Vector3(0, -1, 0)),
  'vec3',
);
export const tslSpotColor = uniformArray(
  Array.from({ length: TSL_SPOT_MAX }, () => new THREE.Vector3(0, 0, 0)),
  'vec3',
);
export const tslSpotRange = uniformArray(Array.from({ length: TSL_SPOT_MAX }, () => 0), 'float');
export const tslSpotCosOuter = uniformArray(Array.from({ length: TSL_SPOT_MAX }, () => 0), 'float');
export const tslSpotCosInner = uniformArray(Array.from({ length: TSL_SPOT_MAX }, () => 0), 'float');
export const tslSpotScale = uniform(0.001);

export const tslDLightCount = uniform(0);
export const tslDLightPos = uniformArray(
  Array.from({ length: TSL_DLIGHT_MAX }, () => new THREE.Vector3()),
  'vec3',
);
export const tslDLightColor = uniformArray(
  Array.from({ length: TSL_DLIGHT_MAX }, () => new THREE.Vector3(0, 0, 0)),
  'vec3',
);
export const tslDLightRange = uniformArray(Array.from({ length: TSL_DLIGHT_MAX }, () => 0), 'float');
export const tslDLightScale = uniform(0.18);

export function syncTslExposure(v: number): void {
  if (Number.isFinite(v)) tslExposure.value = Math.max(0, v);
}

export function syncTslLightGamma(v: number): void {
  if (Number.isFinite(v) && v > 0) tslLightGamma.value = v;
}

export function syncTslLightFloor(v: number): void {
  if (Number.isFinite(v) && v >= 0) tslLightFloor.value = v;
}

export function syncTslBakedMix(on: boolean): void {
  tslBakedMix.value = on ? 1.0 : 0.0;
}

export function syncTslAmbientScale(v: number): void {
  if (Number.isFinite(v) && v >= 0) tslAmbientScale.value = v;
}

export function syncTslVhvGain(v: number): void {
  if (Number.isFinite(v) && v >= 0) tslVhvGain.value = v;
}

export function syncTslVhvLinear(on: boolean): void {
  tslVhvLinear.value = on ? 1.0 : 0.0;
}

export function syncTslFogMaxDensity(v: number): void {
  if (Number.isFinite(v)) tslFogMaxDensity.value = Math.max(0, Math.min(1, v));
}

export function syncTslLightmapFilterMode(mode: 0 | 1): void {
  tslLightmapFilterMode.value = mode === 1 ? 1.0 : 0.0;
}

export function syncTslBumpStrength(v: number): void {
  if (Number.isFinite(v) && v >= 0) tslBumpStrength.value = v;
}

export function syncTslBumpDetail(v: number): void {
  if (Number.isFinite(v) && v >= 0) tslBumpDetail.value = v;
}

export function syncTslSpotScale(v: number): void {
  if (Number.isFinite(v) && v >= 0) tslSpotScale.value = v;
}

export function syncTslSpotLights(list: readonly TslSpotLightInput[]): void {
  const n = Math.min(TSL_SPOT_MAX, list.length);
  const posArr = tslSpotPos.array as THREE.Vector3[];
  const dirArr = tslSpotDir.array as THREE.Vector3[];
  const colArr = tslSpotColor.array as THREE.Vector3[];
  const rangeArr = tslSpotRange.array as number[];
  const outerArr = tslSpotCosOuter.array as number[];
  const innerArr = tslSpotCosInner.array as number[];
  for (let i = 0; i < n; i++) {
    const s = list[i];
    posArr[i].set(s.position[0], s.position[1], s.position[2]);
    dirArr[i].set(s.direction[0], s.direction[1], s.direction[2]);
    colArr[i].set(
      s.color[0] * s.intensity,
      s.color[1] * s.intensity,
      s.color[2] * s.intensity,
    );
    rangeArr[i] = s.range;
    outerArr[i] = s.cosOuter;
    innerArr[i] = s.cosInner;
  }
  tslSpotCount.value = n;
}

export function syncTslDLights(list: readonly TslDLightInput[]): void {
  const n = Math.min(TSL_DLIGHT_MAX, list.length);
  const posArr = tslDLightPos.array as THREE.Vector3[];
  const colArr = tslDLightColor.array as THREE.Vector3[];
  const rangeArr = tslDLightRange.array as number[];
  for (let i = 0; i < n; i++) {
    const d = list[i];
    posArr[i].set(d.position[0], d.position[1], d.position[2]);
    colArr[i].set(d.color[0], d.color[1], d.color[2]);
    rangeArr[i] = d.range;
  }
  tslDLightCount.value = n;
}

function readRgbaPixelsFromTexture(
  atlas: THREE.Texture,
): { data: Uint8Array | Uint8ClampedArray; width: number; height: number } | null {
  const img = atlas.image as
    | { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number }
    | null
    | undefined;
  if (!img) return null;
  const width = Math.floor(img.width ?? 0);
  const height = Math.floor(img.height ?? 0);
  if (width <= 0 || height <= 0) return null;
  if (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) {
    if (img.data.byteLength < width * height * 4) return null;
    return { data: img.data, width, height };
  }
  try {
    const canvas = create2dCanvas(width, height);
    const ctx = canvas.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) return null;
    ctx.drawImage(atlas.image as CanvasImageSource, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return { data: imageData.data, width, height };
  } catch {
    return null;
  }
}

/**
 * 将 `RGBExp32` RGBA8 光照图集一次性解码为线性 `HalfFloat` `DataTexture`。
 * 上传后可直接使用硬件 `LinearFilter`（1 tap）或 4-tap 硬件 Bicubic。
 */
export function decodeRgbExp32AtlasToHalfFloat(atlas: THREE.Texture): THREE.DataTexture | null {
  const src = readRgbaPixelsFromTexture(atlas);
  if (!src) return null;
  const count = src.width * src.height;
  const out = new Uint16Array(count * 4);
  const oneHalf = THREE.DataUtils.toHalfFloat(1.0);
  for (let i = 0; i < count; i++) {
    const si = i * 4;
    const exp = src.data[si + 3] - 128;
    const scale = Math.pow(2.0, exp) / 255.0;
    const r = Math.min(65504, Math.max(0, src.data[si] * scale));
    const g = Math.min(65504, Math.max(0, src.data[si + 1] * scale));
    const b = Math.min(65504, Math.max(0, src.data[si + 2] * scale));
    out[si] = THREE.DataUtils.toHalfFloat(r);
    out[si + 1] = THREE.DataUtils.toHalfFloat(g);
    out[si + 2] = THREE.DataUtils.toHalfFloat(b);
    out[si + 3] = oneHalf;
  }
  const tex = new THREE.DataTexture(out, src.width, src.height, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.name = '__vbsp_lightmap_atlas_f16__';
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = atlas.flipY;
  tex.needsUpdate = true;
  return tex;
}
