/** 实体颜色解析（`entity-extras` 共用）。 */

import * as THREE from 'three';

function clampUnit(value: number): number {
  return Math.min(255, Math.max(0, value)) / 255;
}

/**
 * 解析 `r g b [a]`（通道 0..255；缺省分量按 255，与 Source 的 `sscanf("%d %d %d %d")` 同口径），
 * 把 rgb 乘 `renderamt/255` 后写入 `out`（线性空间），返回 0..1 的 alpha。
 */
export function parseEntityColorAlpha(
  rawColor: string | undefined,
  rawAmount: string | undefined,
  out: THREE.Color,
  fallbackRgb: readonly [number, number, number] = [255, 255, 255],
): number {
  let r = fallbackRgb[0];
  let g = fallbackRgb[1];
  let b = fallbackRgb[2];
  let a = 255;
  const trimmed = rawColor?.trim() ?? '';
  if (trimmed.length > 0) {
    const parts = trimmed.split(/\s+/).map((v) => Number(v));
    if (parts.length <= 4 && parts.every((v) => Number.isFinite(v))) {
      r = parts[0];
      g = parts[1] ?? 255;
      b = parts[2] ?? 255;
      a = parts[3] ?? 255;
    }
  }
  let amount = 255;
  if (rawAmount) {
    const value = Number.parseFloat(rawAmount);
    if (Number.isFinite(value)) amount = value;
  }
  const k = clampUnit(amount);
  out.setRGB(clampUnit(r) * k, clampUnit(g) * k, clampUnit(b) * k, THREE.SRGBColorSpace);
  return clampUnit(a);
}

/** 解析 `r g b [a]` 颜色键（忽略 alpha）+ `renderamt`，写入 `out`（线性空间）并返回它；需要 alpha 时用 `parseEntityColorAlpha`。 */
export function parseEntityColor(
  rawRgb: string | undefined,
  rawAmount: string | undefined,
  out: THREE.Color,
  fallbackRgb: readonly [number, number, number] = [255, 255, 255],
): THREE.Color {
  parseEntityColorAlpha(rawRgb, rawAmount, out, fallbackRgb);
  return out;
}
