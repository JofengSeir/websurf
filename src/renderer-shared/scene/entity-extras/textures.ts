/** `entity-extras` 的程序化贴图（不依赖 PAK / mtz：实体 lump 里只有贴图路径，实际 `.spr`/`.vmt`/`.vtf` 不在本工程的资产管线里）。 */

import * as THREE from 'three';
import { create2dCanvas } from '../../render/create-renderer.js';

/** 径向光晕：物理反平方白炽核心 + 米氏大气软尾（无圆盘硬边）。 */
export function makeGlowTexture(size = 128): THREE.Texture {
  const canvas = create2dCanvas(size, size);
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.Texture();
  const image = ctx.createImageData(size, size);
  const half = (size - 1) * 0.5;
  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const r2 = dx * dx + dy * dy;
      const edge = Math.max(0, 1 - r2);
      const edge2 = edge * edge;
      const invSqCore = (1 / (1 + r2 * 30)) * 0.58;
      const mieVeil = Math.exp(-r2 * 3.1) * 0.42;
      const falloff = r2 >= 1 ? 0 : (invSqCore + mieVeil) * edge2;
      const alpha = Math.round(Math.min(1, falloff) * 255);
      const offset = (y * size + x) * 4;
      image.data[offset] = 255;
      image.data[offset + 1] = 255;
      image.data[offset + 2] = 255;
      image.data[offset + 3] = alpha;
    }
  }
  ctx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** 光束横截面：U 向双层高斯+幂次柔边剖面、V 向恒定。 */
export function makeBeamTexture(width = 64, height = 8): THREE.Texture {
  const canvas = create2dCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.Texture();
  const image = ctx.createImageData(width, height);
  for (let x = 0; x < width; x++) {
    const u = ((x + 0.5) / width) * 2 - 1;
    const profile = 0.55 * Math.exp(-u * u * 7.5) + 0.45 * Math.pow(Math.max(0, 1 - u * u), 2.2);
    const alpha = Math.round(Math.min(1, profile) * 255);
    for (let y = 0; y < height; y++) {
      const offset = (y * width + x) * 4;
      image.data[offset] = 255;
      image.data[offset + 1] = 255;
      image.data[offset + 2] = 255;
      image.data[offset + 3] = alpha;
    }
  }
  ctx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

function hash2d(ix: number, iy: number): number {
  const h = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}

function valueNoise2d(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2d(ix, iy);
  const b = hash2d(ix + 1, iy);
  const c = hash2d(ix, iy + 1);
  const d = hash2d(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm2d(x: number, y: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  for (let o = 0; o < 4; o++) {
    sum += valueNoise2d(x * freq, y * freq) * amp;
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

/** 四倍频 FBM 体积云团烟雾贴图（供 `env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud` 使用，具备自然蓬松云絮与半球顶光层次）。 */
export function makeSmokeCloudTexture(size = 128): THREE.Texture {
  const canvas = create2dCanvas(size * 2, size);
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.Texture();
  const image = ctx.createImageData(size * 2, size);
  const half = (size - 1) * 0.5;
  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const r2 = dx * dx + dy * dy;
      const edge = Math.max(0, 1 - r2);
      if (edge <= 0) continue;
      // 4-octave FBM 塑造自然翻涌的烟雾云絮，外缘平滑归零无矩形接缝。
      const n = fbm2d(dx * 2.4 + 4.3, dy * 2.4 + 7.1);
      const detail = fbm2d(dx * 5.2 + 11.7, dy * 5.2 + 2.9);
      const radial = Math.exp(-r2 * 1.85) * edge * edge;
      const density = radial * (0.48 + 0.62 * n + 0.18 * detail);
      const alpha = Math.round(Math.min(1, density) * 255);
      // 伪半球自阴影：云团顶部与外缘略微受光提亮，底部微沉，呈现立体厚度。
      const hemi = Math.max(-1, Math.min(1, -dy * 0.75 + (n - 0.5) * 0.7));
      const shade = Math.round(224 + 31 * (hemi * 0.5 + 0.5));
      const offset = (y * size * 2 + x) * 4;
      image.data[offset] = shade;
      image.data[offset + 1] = shade;
      image.data[offset + 2] = shade;
      image.data[offset + 3] = alpha;
      // 图集右侧为拖尾粒子，保留较宽的云絮边缘与透明空隙。
      const trail = offset + size * 4;
      const puff = Math.max(0, Math.min(1, (n * 0.6 + detail * 0.4 - 0.28) * 3.5));
      image.data[trail] = image.data[trail + 1] = image.data[trail + 2] = 255;
      image.data[trail + 3] = Math.round(255 * puff * edge);
    }
  }
  ctx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
