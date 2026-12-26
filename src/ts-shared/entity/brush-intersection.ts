import { threeEulerToWorldQuat, worldQuatConjugate, worldQuatRotate } from '../coords.js';
import type { Entity } from './base-entity.js';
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

/** 归一化射线与 AABB 的最近正向交点距离（slab 法）；未命中或超出 `maxDist` 返回 null。 */
function rayBrushHit(origin: Vec3, dir: Vec3, brush: EntityBrushVolume, maxDist: number): number | null {
  const { mins, maxs } = brush;
  let tmin = 0;
  let tmax = maxDist;
  for (let axis = 0; axis < 3; axis++) {
    const o = origin[axis];
    const d = dir[axis];
    if (Math.abs(d) < 1e-9) {
      // 平行于该轴：起点不在 slab 内则永不相交。
      if (o < mins[axis] || o > maxs[axis]) return null;
      continue;
    }
    let t1 = (mins[axis] - o) / d;
    let t2 = (maxs[axis] - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  // AABB 只做粗筛。凸包内部满足 n·p <= dist，平面缺失时保留盒判定。
  for (const [x, y, z, dist] of brush.planes) {
    const gap = dist - x * origin[0] - y * origin[1] - z * origin[2];
    const rate = x * dir[0] + y * dir[1] + z * dir[2];
    if (Math.abs(rate) < 1e-9) {
      if (gap < -TOUCH_EPS) return null;
    } else if (rate < 0) tmin = Math.max(tmin, gap / rate);
    else tmax = Math.min(tmax, gap / rate);
    if (tmin > tmax + TOUCH_EPS) return null;
  }
  return tmin;
}

export function rayEntityHit(entity: Entity, eye: Vec3, direction: Vec3, reach: number): number | null {
  // 触发区的平面已经转到世界空间。其余刷体只需撤销模板生成后的旋转增量。
  const angles = entity.get<Vec3>('brushRotationRad');
  let origin = eye, dir = direction;
  if (angles && !entity.classname.startsWith('trigger')) {
    const inverse = worldQuatConjugate(threeEulerToWorldQuat(angles));
    const [x, y, z] = entity.origin;
    const offset = worldQuatRotate(inverse, [eye[0] - x, eye[1] - y, eye[2] - z]);
    origin = [x + offset[0], y + offset[1], z + offset[2]];
    dir = worldQuatRotate(inverse, direction);
  }
  let best: number | null = null;
  for (const brush of entity.volumes) {
    const hit = rayBrushHit(origin, dir, brush, best ?? reach);
    if (hit !== null && (best === null || hit < best)) best = hit;
  }
  return best;
}
