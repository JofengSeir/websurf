/** brush 映射层：把 `BspProcessor::export_brushes_planes` 产出的 `WasmBrush[]` JSON 映射成 cs-movement 形状的 brush。 */

import type { Vec3 } from '../physics/math/vec3.js';
import type { Brush, LadderVolume, Plane } from '../../ts-shared/world/collision-types.js';
import { type WasmBrush, type WasmBrushPlane } from './types.js';

function computeLadderFacing(planes: Plane[]): Vec3 {
  if (planes.length === 0) {
    return { x: 0, y: 0, z: 1 };
  }

  let bestPlane = planes[0];
  let bestHoriz = -1;
  for (const p of planes) {
    const horiz = Math.sqrt(p.normal.x * p.normal.x + p.normal.z * p.normal.z);
    if (horiz > bestHoriz) {
      bestHoriz = horiz;
      bestPlane = p;
    }
  }

  let fx = bestPlane.normal.x;
  let fz = bestPlane.normal.z;
  const len = Math.sqrt(fx * fx + fz * fz);
  if (len > 1e-6) {
    fx /= len;
    fz /= len;
  } else {
    fx = 0;
    fz = 1;
  }
  return { x: fx, y: 0, z: fz };
}

export interface AdaptedBrushes {
  solids: Brush[];
  ladders: LadderVolume[];
  stats: AdaptBrushStats;
}

export interface AdaptBrushStats {
  total: number;
  solids: number;
  ladders: number;
  skipped: number;
  skipReasons: {
    notSolidNotLadder: number;
    emptyPlanes: number;
    tooFewPlanes: number;
    invalidAabb: number;
  };
}

const MIN_PLANES_PER_BRUSH = 4;
const MIN_AABB_SIZE = 0.001;

export function adaptBrushes(wasmJson: string): AdaptedBrushes {
  const data: WasmBrush[] = JSON.parse(wasmJson);

  const solids: Brush[] = [];
  const ladders: LadderVolume[] = [];
  const stats: AdaptBrushStats = {
    total: data.length,
    solids: 0,
    ladders: 0,
    skipped: 0,
    skipReasons: {
      emptyPlanes: 0,
      tooFewPlanes: 0,
      invalidAabb: 0,
      notSolidNotLadder: 0,
    },
  };

  for (const wb of data) {
    if (!wb.is_solid && !wb.is_ladder) {
      stats.skipped++;
      stats.skipReasons.notSolidNotLadder++;
      continue;
    }

    if (!wb.planes || wb.planes.length === 0) {
      stats.skipped++;
      stats.skipReasons.emptyPlanes++;
      continue;
    }
    if (wb.planes.length < MIN_PLANES_PER_BRUSH) {
      stats.skipped++;
      stats.skipReasons.tooFewPlanes++;
      continue;
    }

    const aabbValid =
      wb.max[0] - wb.min[0] > MIN_AABB_SIZE &&
      wb.max[1] - wb.min[1] > MIN_AABB_SIZE &&
      wb.max[2] - wb.min[2] > MIN_AABB_SIZE;
    if (!aabbValid) {
      stats.skipped++;
      stats.skipReasons.invalidAabb++;
      continue;
    }

    const planes: Plane[] = wb.planes.map((wp: WasmBrushPlane) => ({
      normal: { x: wp.normal[0], y: wp.normal[1], z: wp.normal[2] },
      dist: wp.dist,
      isRealFace: wp.is_real_face,
      isBevel: wp.is_bevel,
    }));

    const min: Vec3 = { x: wb.min[0], y: wb.min[1], z: wb.min[2] };
    const max: Vec3 = { x: wb.max[0], y: wb.max[1], z: wb.max[2] };

    if (wb.is_ladder) {
      const facing = computeLadderFacing(planes);
      ladders.push({ planes, min, max, facing });
      stats.ladders++;
    } else {
      solids.push({ planes, min, max });
      stats.solids++;
    }
  }

  return { solids, ladders, stats };
}
