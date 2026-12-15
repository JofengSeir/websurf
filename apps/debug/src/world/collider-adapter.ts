/** brush 映射层：把 `BspProcessor::export_brushes_planes`（`apps/debug/crates/wasm/src/lib.rs`）产出的 `WasmBrush[]` JSON 映射成 cs-movement 形状的 brush。 */

import type { Vec3 } from '../physics/math/vec3.js';
import type { Brush, LadderVolume, Plane } from '../../../../src/ts-shared/world/collision-types.js';
import { type WasmBrush, type WasmBrushPlane } from './types.js';

// ladder 面朝向

/** 求 ladder brush 的可攀爬面朝向（水平，y 分量恒为 0）。 */
function computeLadderFacing(planes: Plane[]): Vec3 {
  if (planes.length === 0) {
    return { x: 0, y: 0, z: 1 }; // 无平面：回退 +Z
  }

  let bestPlane = planes[0];
  let bestHoriz = -1;
  for (const p of planes) {
    // 水平度 = 法线在 XZ 平面的投影长度
    const horiz = Math.sqrt(p.normal.x * p.normal.x + p.normal.z * p.normal.z);
    if (horiz > bestHoriz) {
      bestHoriz = horiz;
      bestPlane = p;
    }
  }

  // 取水平分量归一化，丢弃 Y 分量
  let fx = bestPlane.normal.x;
  let fz = bestPlane.normal.z;
  const len = Math.sqrt(fx * fx + fz * fz);
  if (len > 1e-6) {
    fx /= len;
    fz /= len;
  } else {
    // 选中面接近水平（法线接近竖直）：回退 +Z
    fx = 0;
    fz = 1;
  }
  return { x: fx, y: 0, z: fz };
}

// 主转换函数

/** `adaptBrushes` 的产出：两张 brush 表加转换统计。 */
export interface AdaptedBrushes {
  /** SOLID brush 表（`is_ladder` 为假的那些）。 */
  solids: Brush[];
  /** LADDER brush 表（`is_ladder` 为真，附 `computeLadderFacing` 算出的 `facing`）。 */
  ladders: LadderVolume[];
  /** 转换统计；当前 TS 侧无消费点。 */
  stats: AdaptBrushStats;
}

/** 转换统计：总量、两类产出量与四类跳过原因的计数。 */
export interface AdaptBrushStats {
  /** 输入 `WasmBrush[]` 的长度。 */
  total: number;
  /** 写入 `solids` 的数量。 */
  solids: number;
  /** 写入 `ladders` 的数量。 */
  ladders: number;
  /** 被跳过的总数 = `skipReasons` 四项之和。 */
  skipped: number;
  /** 跳过原因明细，按闸门顺序；每个 brush 至多计入一项（命中即 `continue`）。 */
  skipReasons: {
    /** `is_solid` 与 `is_ladder` 同时为假。 */
    notSolidNotLadder: number;
    /** `planes` 缺失或长度为 0。 */
    emptyPlanes: number;
    /** `planes.length < MIN_PLANES_PER_BRUSH`。 */
    tooFewPlanes: number;
    /** AABB 至少有一轴 `max - min <= MIN_AABB_SIZE`。 */
    invalidAabb: number;
  };
}

/** 平面数下限：低于它的 brush 视为退化，跳过（阈值与上游 `export_brushes_planes` 的 `bsp_planes.len < 4` 相同，但闸门位置不同——上游在收集 brush_sides 之后、本文件在该 JSON 的平面数组上）。 */
const MIN_PLANES_PER_BRUSH = 4;

/** AABB 有效性下限（HU）：三轴都要求 `max - min` 严格大于它。 */
const MIN_AABB_SIZE = 0.001;

/** 把 `export_brushes_planes` 的 `WasmBrush[]` JSON 映射成 cs-movement 形状的 brush。 */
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
    // 闸门一：两个标志都为假
    if (!wb.is_solid && !wb.is_ladder) {
      stats.skipped++;
      stats.skipReasons.notSolidNotLadder++;
      continue;
    }

    // 闸门二：平面数组缺失或为空
    if (!wb.planes || wb.planes.length === 0) {
      stats.skipped++;
      stats.skipReasons.emptyPlanes++;
      continue;
    }
    // 闸门三：平面数低于下限
    if (wb.planes.length < MIN_PLANES_PER_BRUSH) {
      stats.skipped++;
      stats.skipReasons.tooFewPlanes++;
      continue;
    }

    // 闸门四：AABB 三轴都必须严格大于 MIN_AABB_SIZE
    const aabbValid =
      wb.max[0] - wb.min[0] > MIN_AABB_SIZE &&
      wb.max[1] - wb.min[1] > MIN_AABB_SIZE &&
      wb.max[2] - wb.min[2] > MIN_AABB_SIZE;
    if (!aabbValid) {
      stats.skipped++;
      stats.skipReasons.invalidAabb++;
      continue;
    }

    // 平面逐项直映（坐标与法线方向已在 Rust 端处理完） `isRealFace` 一并直传、不在此处重算：它由物理侧按凸包顶点数 + 多边形面积判定，是「这张面是否影响运动」的唯一权威。渲染端要画物理面时只认它。
    const planes: Plane[] = wb.planes.map((wp: WasmBrushPlane) => ({
      normal: { x: wp.normal[0], y: wp.normal[1], z: wp.normal[2] },
      dist: wp.dist,
      isRealFace: wp.is_real_face,
      isBevel: wp.is_bevel,
    }));

    // AABB 逐轴直映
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

