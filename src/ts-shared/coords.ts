/**
 * Source Z-up ↔ 引擎/Three.js/glTF Y-up 的唯一坐标系转换模块（叶层，零内部依赖）。
 *
 * 轴序约定（正交循环置换，det = +1，保持右手系）：
 * - `X_world = Y_source`
 * - `Y_world = Z_source`
 * - `Z_world = X_source`
 */

/** 显式标记为 Source 引擎 Z-up 坐标系的向量。 */
export type SourceVec3 = readonly [number, number, number] & { readonly __coordSpace: 'source-z-up' };

/** 显式标记为引擎/Three.js/glTF Y-up 坐标系的向量。 */
export type WorldVec3 = readonly [number, number, number] & { readonly __coordSpace: 'world-y-up' };

export function sourceVec3(x: number, y: number, z: number): SourceVec3 {
  return [x, y, z] as unknown as SourceVec3;
}

export function worldVec3(x: number, y: number, z: number): WorldVec3 {
  return [x, y, z] as unknown as WorldVec3;
}

/** Source Z-up `[x, y, z]` → Y-up `[y, z, x]`。 */
export function sourceToWorld(v: readonly [number, number, number]): [number, number, number] {
  return [v[1], v[2], v[0]];
}

/** Y-up `[x, y, z]` → Source Z-up `[z, x, y]`。 */
export function worldToSource(v: readonly [number, number, number]): [number, number, number] {
  return [v[2], v[0], v[1]];
}

export function sourceToWorldTyped(v: SourceVec3): WorldVec3 {
  return [v[1], v[2], v[0]] as unknown as WorldVec3;
}

export function worldToSourceTyped(v: WorldVec3): SourceVec3 {
  return [v[2], v[0], v[1]] as unknown as SourceVec3;
}

function normalizeSignedYaw(deg: number): number {
  let yaw = deg % 360;
  if (yaw > 180) yaw -= 360;
  if (yaw <= -180) yaw += 360;
  return yaw === 0 ? 0 : yaw;
}

/** Source 视角（`pitch` 下俯为正，`yaw` 相对 +X）→ 引擎相机姿态（`pitch` 上仰为正）。 */
export function sourceAnglesToWorldPose(pitchDeg: number, yawDeg: number): { yawDeg: number; pitchDeg: number } {
  return {
    yawDeg: normalizeSignedYaw(yawDeg + 180),
    pitchDeg: pitchDeg === 0 ? 0 : -pitchDeg,
  };
}

/** 引擎相机姿态 → Source 视角（`sourceAnglesToWorldPose` 逆变换）。 */
export function worldPoseToSourceAngles(yawDeg: number, pitchDeg: number): { pitchDeg: number; yawDeg: number } {
  return {
    pitchDeg: pitchDeg === 0 ? 0 : -pitchDeg,
    yawDeg: normalizeSignedYaw(yawDeg - 180),
  };
}
