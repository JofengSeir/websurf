import type { EntityBrushVolume, Vec3 } from './types.js';

export const TOUCH_EPS = 1e-4;

/** AABB 相交（带容差）。 */
function aabbOverlap(
  aMin: Vec3, aMax: Vec3, bMin: Vec3, bMax: Vec3,
): boolean {
  return (
    aMin[0] <= bMax[0] + TOUCH_EPS && aMax[0] >= bMin[0] - TOUCH_EPS &&
    aMin[1] <= bMax[1] + TOUCH_EPS && aMax[1] >= bMin[1] - TOUCH_EPS &&
    aMin[2] <= bMax[2] + TOUCH_EPS && aMax[2] >= bMin[2] - TOUCH_EPS
  );
}

/** AABB 与 brush 凸包的分离轴测试（只测凸包各面法线这一组轴）。 */
export function brushIntersectsAabb(brush: EntityBrushVolume, mins: Vec3, maxs: Vec3): boolean {
  if (!aabbOverlap(mins, maxs, brush.mins, brush.maxs)) return false;
  for (const plane of brush.planes) {
    const nx = plane[0], ny = plane[1], nz = plane[2], d = plane[3] ?? 0;
    const px = nx >= 0 ? mins[0] : maxs[0];
    const py = ny >= 0 ? mins[1] : maxs[1];
    const pz = nz >= 0 ? mins[2] : maxs[2];
    if (nx * px + ny * py + nz * pz - d > TOUCH_EPS) return false;
  }
  return true;
}
