/**
 * 逐顶点烘焙光（`_vbsp_vlight`）空间平滑的几何门控。
 *
 * vhv 是 VRAD 对每个顶点按其法线朝向采样的结果：同一位置上不同朝向的面（盒状柱的棱角）值本就不同，
 * 不同 prop 的平行面也互不相干。平滑/重采样只能在「同一曲面」上进行：法线相近且落在彼此的切平面附近。
 * 否则亮面的高值会被相邻暗面与邻近 prop 的零值稀释（原始字节 80 被抹成 34），
 * 同一棱角处的各面还会被写成同一个颜色。
 *
 * 门控判据在主线程实现与 compute-pool 的 Worker 内核之间必须保持一致，常量由消息体不携带，
 * 改动阈值时需同步 `compute-pool.ts` 中的内联副本。
 */

import type * as THREE from 'three';

/** 两顶点法线点积低于该值视为不同曲面（约 32°）。 */
export const VLIGHT_NORMAL_DOT_MIN = 0.85;

/** 邻居相对查询点切平面的允许偏移 = `min(MAX, RATIO * 距离 + SLACK)`（HU）。 */
export const VLIGHT_PLANE_RATIO = 0.25;
export const VLIGHT_PLANE_SLACK = 4;
export const VLIGHT_PLANE_MAX = 8;

/** 弯曲平滑曲面按法线夹角放宽的切平面偏移上限（HU）。 */
export const VLIGHT_BEND_RATIO = 0.75;
export const VLIGHT_BEND_MAX = 80;

/** 读取单位化法线（长度 `count * 3`）；几何无法线时返回全零，门控据此自动放行。 */
export function readUnitNormals(geom: THREE.BufferGeometry, count: number): Float32Array {
  const out = new Float32Array(count * 3);
  const nrm = geom.getAttribute('normal');
  if (!nrm || nrm.count < count) return out;
  for (let i = 0; i < count; i++) {
    const x = nrm.getX(i);
    const y = nrm.getY(i);
    const z = nrm.getZ(i);
    const len = Math.hypot(x, y, z);
    if (len < 1e-6) continue;
    const inv = 1 / len;
    out[i * 3] = x * inv;
    out[i * 3 + 1] = y * inv;
    out[i * 3 + 2] = z * inv;
  }
  return out;
}

/** 把单位法线量化成 0.25 步长的整数键，用于顶点焊接：位置相同但朝向不同的顶点不合并。 */
export function quantizeNormalKey(nx: number, ny: number, nz: number): number {
  return ((Math.round(nx * 4) + 4) * 9 + (Math.round(ny * 4) + 4)) * 9 + (Math.round(nz * 4) + 4);
}

/** 查询点（法线 n）是否应采纳位于偏移 `(dx,dy,dz)`、法线 `sn` 的样本；`d` 为二者距离。 */
export function vlightGateAccepts(
  nx: number, ny: number, nz: number,
  snx: number, sny: number, snz: number,
  dx: number, dy: number, dz: number, d: number,
): boolean {
  if (nx * nx + ny * ny + nz * nz < 0.5) return true;
  const dot = nx * snx + ny * sny + nz * snz;
  if (dot < VLIGHT_NORMAL_DOT_MIN) return false;
  const flatTol = Math.min(VLIGHT_PLANE_MAX, VLIGHT_PLANE_RATIO * d + VLIGHT_PLANE_SLACK);
  if (snx * snx + sny * sny + snz * snz >= 0.5) {
    // 弯曲平滑曲面上弦向量与平均法线正交，按法线夹角放宽容差；平行分离墙面 dot≈1 仍严格走 flatTol。
    const bendTol = Math.min(VLIGHT_BEND_MAX, d * Math.sqrt(Math.max(0, 1 - dot * dot)) * VLIGHT_BEND_RATIO);
    const tol = Math.max(flatTol, bendTol);
    const ax = nx + snx;
    const ay = ny + sny;
    const az = nz + snz;
    const alen = Math.hypot(ax, ay, az);
    if (alen > 1e-5 && Math.abs((ax * dx + ay * dy + az * dz) / alen) > tol) return false;
  } else if (Math.abs(nx * dx + ny * dy + nz * dz) > flatTol) {
    return false;
  }
  return true;
}
