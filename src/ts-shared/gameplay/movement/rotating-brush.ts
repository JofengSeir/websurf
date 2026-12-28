import { worldQuatMultiply, worldQuatConjugate, worldQuatRotate, interpolateBrushEuler, threeEulerToWorldQuat, worldEulerRad, type WorldEulerRad, type WorldVec3 } from '../../coords.js';
import type { GameplayPhysLike } from '../entity-gameplay.js';

export interface BrushOrbit {
  center: WorldVec3;
  offset: [number, number, number];
}

const REST = worldEulerRad(0, 0, 0);

/** 大角度分段扫掠。只提交物理中间姿态，I/O 与呈现仍只发布一次最终姿态。 */
export function moveRotatingBrush(
  phys: GameplayPhysLike, entity: number, pivot: WorldVec3,
  previous: WorldEulerRad | undefined, next: WorldEulerRad, contactRadius = 0, orbit?: BrushOrbit,
): void {
  if (!phys.move_brush_rotation && !(orbit && phys.move_brush_pose)) {
    phys.set_brush_rotation?.(entity, pivot[0], pivot[1], pivot[2], next[0], next[1], next[2]);
    return;
  }
  const from = previous ?? REST;
  const span = Math.abs(next[0] - from[0]) + Math.abs(next[1] - from[1]) + Math.abs(next[2] - from[2]);
  // 弦高 r·(1−cos(θ/2)) 限制为 1/32 世界单位，避免长臂远端沿弦漏过玩家。
  // 以最终半径向量反推各中间位置，整条子树共用本次驱动轴，不能逐级绕直接父节点重复转动。
  if (orbit) contactRadius = Math.max(contactRadius, Math.hypot(
    pivot[0] + orbit.offset[0] - orbit.center[0], pivot[1] + orbit.offset[1] - orbit.center[1],
    pivot[2] + orbit.offset[2] - orbit.center[2]));
  const radius = Number.isFinite(contactRadius) ? Math.min(131072, Math.max(1, contactRadius)) : 1;
  const limit = Math.min(Math.PI / 36, 2 * Math.acos(1 - 1 / (32 * radius)));
  let steps = Math.ceil(span / limit);
  if (steps > 1) {
    // 欧拉角换支不表示真的转了一整圈，按四元数短弧长度划分。
    const a = threeEulerToWorldQuat(from), b = threeEulerToWorldQuat(next);
    const dot = Math.abs(a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]);
    steps = Math.ceil(2 * Math.acos(Math.min(1, dot)) / limit);
  }
  if (orbit && phys.move_brush_pose) {
    const { center, offset } = orbit;
    if (steps > 1) {
      const inverse = worldQuatConjugate(threeEulerToWorldQuat(next));
      const arm: [number, number, number] = [
        pivot[0] + offset[0] - center[0], pivot[1] + offset[1] - center[1], pivot[2] + offset[2] - center[2],
      ];
      for (let i = 1; i < steps; i++) {
        const rotation = interpolateBrushEuler(from, next, i / steps);
        const r = worldQuatRotate(worldQuatMultiply(threeEulerToWorldQuat(rotation), inverse), arm);
        phys.move_brush_pose(entity, pivot[0], pivot[1], pivot[2], ...rotation,
          center[0] + r[0] - pivot[0], center[1] + r[1] - pivot[1], center[2] + r[2] - pivot[2]);
      }
    }
    phys.move_brush_pose(entity, pivot[0], pivot[1], pivot[2], next[0], next[1], next[2], ...offset);
    return;
  }
  if (!phys.move_brush_rotation) return;
  for (let i = 1; i < steps; i++) {
    phys.move_brush_rotation(entity, pivot[0], pivot[1], pivot[2], ...interpolateBrushEuler(from, next, i / steps));
  }
  phys.move_brush_rotation(entity, pivot[0], pivot[1], pivot[2], next[0], next[1], next[2]);
}
