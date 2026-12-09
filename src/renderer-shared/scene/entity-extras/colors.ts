/** 实体颜色解析（`entity-extras` 共用）。 */

import * as THREE from 'three';

function clampUnit(value: number): number {
  return Math.min(255, Math.max(0, value)) / 255;
}

/** 解析 `"r g b"` 颜色键 + `renderamt`，写入 `out`（线性空间）并返回它。 */
export function parseEntityColor(
  rawRgb: string | undefined,
  rawAmount: string | undefined,
  out: THREE.Color,
  fallbackRgb: readonly [number, number, number] = [255, 255, 255],
): THREE.Color {
  let r = fallbackRgb[0];
  let g = fallbackRgb[1];
  let b = fallbackRgb[2];
  if (rawRgb) {
    const parts = rawRgb.trim().split(/\s+/).map((v) => Number(v));
    if (parts.length === 3 && parts.every((v) => Number.isFinite(v))) {
      r = parts[0];
      g = parts[1];
      b = parts[2];
    }
  }
  let amount = 255;
  if (rawAmount) {
    const value = Number.parseFloat(rawAmount);
    if (Number.isFinite(value)) amount = value;
  }
  const k = clampUnit(amount);
  out.setRGB(clampUnit(r) * k, clampUnit(g) * k, clampUnit(b) * k, THREE.SRGBColorSpace);
  return out;
}
