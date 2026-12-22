/** 将 RGBExp32 Lightmap 图集在上传期一次性解码为线性 RGBA16F DataTexture，供硬件双线性与 4-tap Cubic B-Spline Bicubic 使用。 */
import * as THREE from 'three';
import { create2dCanvas } from '../../render/create-renderer.js';

const HALF_FLOAT_MAX = 65504;

export function decodeRgbExp32AtlasToHalfFloat(atlas: THREE.Texture): THREE.DataTexture | null {
  const img = atlas.image as { width?: number; height?: number } | null | undefined;
  const w = img?.width ?? 0;
  const h = img?.height ?? 0;
  if (!(w > 0 && h > 0)) return null;
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') return null;

  let rgba: Uint8ClampedArray;
  try {
    const canvas = create2dCanvas(w, h) as HTMLCanvasElement | OffscreenCanvas;
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) return null;
    ctx.drawImage(atlas.image as CanvasImageSource, 0, 0, w, h);
    rgba = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return null;
  }

  const pixelCount = w * h;
  const halfData = new Uint16Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const scale = Math.pow(2, rgba[o + 3] - 128) / 255;
    const r = Math.min(HALF_FLOAT_MAX, Math.max(0, rgba[o] * scale));
    const g = Math.min(HALF_FLOAT_MAX, Math.max(0, rgba[o + 1] * scale));
    const b = Math.min(HALF_FLOAT_MAX, Math.max(0, rgba[o + 2] * scale));
    halfData[o] = THREE.DataUtils.toHalfFloat(r);
    halfData[o + 1] = THREE.DataUtils.toHalfFloat(g);
    halfData[o + 2] = THREE.DataUtils.toHalfFloat(b);
    halfData[o + 3] = THREE.DataUtils.toHalfFloat(1.0);
  }

  const tex = new THREE.DataTexture(halfData, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.name = atlas.name || '__vbsp_lightmap_atlas__';
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = atlas.flipY;
  tex.needsUpdate = true;
  tex.userData = { ...(atlas.userData ?? {}), vbspHalfFloat: true };
  return tex;
}
