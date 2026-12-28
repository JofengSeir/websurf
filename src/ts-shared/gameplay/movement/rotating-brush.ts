import { interpolateBrushEuler, threeEulerToWorldQuat, worldEulerRad, type WorldEulerRad, type WorldVec3 } from '../../coords.js';
import type { GameplayPhysLike } from '../entity-gameplay.js';

const REST = worldEulerRad(0, 0, 0);

/** 大角度分段扫掠。只提交物理中间姿态，I/O 与呈现仍只发布一次最终姿态。 */
export function moveRotatingBrush(
  phys: GameplayPhysLike, entity: number, pivot: WorldVec3,
  previous: WorldEulerRad | undefined, next: WorldEulerRad,
): void {
  if (!phys.move_brush_rotation) {
    phys.set_brush_rotation?.(entity, pivot[0], pivot[1], pivot[2], next[0], next[1], next[2]);
    return;
  }
  const from = previous ?? REST;
  const span = Math.abs(next[0] - from[0]) + Math.abs(next[1] - from[1]) + Math.abs(next[2] - from[2]);
  const limit = Math.PI / 36;
  let steps = Math.ceil(span / limit);
  if (span >= Math.PI / 2) {
    // 欧拉角换支不表示真的转了一整圈，按四元数短弧长度划分。
    const a = threeEulerToWorldQuat(from), b = threeEulerToWorldQuat(next);
    const dot = Math.abs(a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]);
    steps = Math.ceil(2 * Math.acos(Math.min(1, dot)) / limit);
  }
  for (let i = 1; i < steps; i++) {
    phys.move_brush_rotation(entity, pivot[0], pivot[1], pivot[2], ...interpolateBrushEuler(from, next, i / steps));
  }
  phys.move_brush_rotation(entity, pivot[0], pivot[1], pivot[2], next[0], next[1], next[2]);
}
