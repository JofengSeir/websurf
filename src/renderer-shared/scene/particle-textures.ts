/** PCF 粒子系统使用的程序化 Canvas2D 贴图生成器。 */

import * as THREE from 'three';
import { create2dCanvas } from '../render/create-renderer.js';

/** 光柱横截面贴图：按 `laser01.vtf` 的 RGB 阶梯剖面重建（不是高斯软边）。 */
export function makeBeamTexture(): THREE.Texture {
  const width = 64;
  const height = 64;
  const canvas = create2dCanvas(width, height);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return new THREE.Texture();
  const img = ctx.createImageData(width, height);
  // V≥0.375 的基础阶梯剖面（U 升序，RGB 取自 laser01 贴图；线性插值，黑带保留）。
  const base: Array<[number, number, number, number]> = [
    [0.0, 115, 89, 123],
    [0.045, 115, 89, 123],
    [0.065, 156, 139, 164],
    [0.095, 239, 239, 247],
    [0.135, 239, 239, 247],
    [0.165, 156, 139, 164],
    [0.20, 115, 89, 123],
    [0.26, 35, 27, 38],
    [0.39, 12, 9, 12],
    [0.50, 0, 0, 0],
    [0.68, 0, 0, 0],
    [0.71, 5, 5, 5],
    [0.84, 16, 12, 16],
    [1.0, 58, 45, 66],
  ];
  const ladder = (u: number): [number, number, number] => {
    if (u <= base[0][0]) return [base[0][1], base[0][2], base[0][3]];
    for (let i = 1; i < base.length; i++) {
      const [u1, r1, g1, b1] = base[i];
      const [u0, r0, g0, b0] = base[i - 1];
      if (u <= u1) {
        const t = (u - u0) / Math.max(1e-6, u1 - u0);
        return [r0 + (r1 - r0) * t, g0 + (g1 - g0) * t, b0 + (b1 - b0) * t];
      }
    }
    const last = base[base.length - 1];
    return [last[1], last[2], last[3]];
  };
  // 亮带（阶梯带）：平台 + 线性边缘（近似 bloom 后的平顶亮核，而不是三角尖峰——
  // 三角剖面在 90% 阈值处只剩亮带宽度的 20%，涨 w90 太慢、还会顺带撑宽 60/40% 肩部）。
  const band = (u: number, center: number, half: number): number => {
    const d = Math.abs(u - center);
    const edge = half * 0.4;
    if (d <= half - edge) return 1;
    if (d >= half) return 0;
    return (half - d) / edge;
  };
  for (let y = 0; y < height; y++) {
    const v = y / (height - 1);
    // laser01 的三条 V 带（原图亮带位置约 U=0.23 / 0.36 / 0.11）；三条带
    // 统一取 U=0.355：各自错位会让各层亮核在横截面上叠加成 ±400 HU 的宽肩
    // （w60/w40 265/485 HU 偏宽），统一后亮核叠在同一处、V 向仍保留三段颜色变化。
    const c = v < 0.125 ? { u: 0.355, rgb: [206, 182, 214] } : v < 0.375 ? { u: 0.355, rgb: [247, 235, 255] } : { u: 0.355, rgb: [239, 239, 247] };
    for (let x = 0; x < width; x++) {
      const u = x / (width - 1);
      const [br, bg2, bb] = ladder(u);
      // 亮带半宽：laser01 原图亮带只有 1–2 px（平铺到 1500 HU 宽的光柱上会细成发丝）；实机里 bloom 会把多条细亮带晕开，这里把亮带加宽到「肉眼可见的阶梯」宽度。
      const t = band(u, c.u, 0.14);
      const i = (y * width + x) * 4;
      img.data[i] = Math.round(Math.max(br, c.rgb[0] * t));
      img.data[i + 1] = Math.round(Math.max(bg2, c.rgb[1] * t));
      img.data[i + 2] = Math.round(Math.max(bb, c.rgb[2] * t));
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 柱体外围的体积雾贴图：横向中间亮、两侧平滑归零，纵向上下淡出，用作加法公告板。 */
export function makeHazeTexture(): THREE.Texture {
  const w = 128;
  const h = 256;
  const canvas = create2dCanvas(w, h);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return new THREE.Texture();
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const vFade = Math.pow(v, 0.7);
    for (let x = 0; x < w; x++) {
      const u = (x / (w - 1)) * 2 - 1;
      const uFade = Math.exp(-Math.pow(u / 0.42, 2));
      const a = Math.min(1, uFade * vFade);
      const i = (y * w + x) * 4;
      img.data[i] = 235;
      img.data[i + 1] = 225;
      img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** rope halo 层贴图：横向软边亮条（U 方向渐变、V 方向恒定）。平铺到 ribbon 上作为宽度方向的柔光轮廓，V 恒定可避免 halo 层出现横向纹理接缝。 */
export function makeSoftBarTexture(): THREE.Texture {
  const width = 64;
  const height = 8;
  const canvas = create2dCanvas(width, height);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return new THREE.Texture();
  const img = ctx.createImageData(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = x / (width - 1);
      const f = Math.abs(u * 2 - 1);
      let a: number;
      if (f <= 0.08) a = 1;
      else if (f <= 0.26) a = 1 - ((f - 0.08) / 0.18) * 0.60;
      else if (f <= 0.40) a = 0.40 * (1 - (f - 0.26) / 0.14);
      else a = 0;
      const i = (y * width + x) * 4;
      img.data[i] = 210;
      img.data[i + 1] = 204;
      img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(255 * Math.max(0, Math.min(1, a)));
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 辉光 sprite 贴图：白色径向渐变（中心 1 → 边缘 0），供 `render_animated_sprites` 类光点、 baseGlow、motes、flare 与 alch 粒子使用；参考 `particle_glow_03/04` 的观感：亮核 + 快速衰减的柔边。 */
export function makeGlowTexture(): THREE.Texture {
  const size = 64;
  const canvas = create2dCanvas(size, size);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return new THREE.Texture();
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0.0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.18, 'rgba(255,255,255,0.62)');
  gradient.addColorStop(0.42, 'rgba(255,255,255,0.30)');
  gradient.addColorStop(0.72, 'rgba(255,255,255,0.08)');
  gradient.addColorStop(1.0, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 柱底「白热光球」的 sprite 贴图。 */
export function makeBallTexture(): THREE.Texture {
  const size = 128;
  const canvas = create2dCanvas(size, size);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return new THREE.Texture();
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0.0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.34, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.5, 'rgba(255,244,252,0.55)');
  gradient.addColorStop(0.72, 'rgba(240,220,255,0.18)');
  gradient.addColorStop(1.0, 'rgba(220,200,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
