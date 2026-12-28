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

/** 世界坐标 Y-up 的旋转四元数 `[x, y, z, w]`（右手系，与 three.js 一致）。 */
export type WorldQuat = readonly [number, number, number, number];

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function worldQuatMultiply(a: WorldQuat, b: WorldQuat): WorldQuat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export function worldQuatConjugate(q: WorldQuat): WorldQuat {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** 用四元数旋转向量（`q * v * q⁻¹`）。 */
export function worldQuatRotate(q: WorldQuat, v: readonly [number, number, number]): [number, number, number] {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

/** Source 实体 `angles`（度，`[pitch, yaw, roll]`）→ Y-up 世界旋转。
 * 与渲染端 `angles_to_quat` 同序：`yaw * pitch * roll`（R = Ry·Rx·Rz）。 */
export function sourceAnglesToWorldQuat(angles: readonly [number, number, number]): WorldQuat {
  const hx = (angles[0] * DEG_TO_RAD) / 2;
  const hy = (angles[1] * DEG_TO_RAD) / 2;
  const hz = (angles[2] * DEG_TO_RAD) / 2;
  const qx: WorldQuat = [Math.sin(hx), 0, 0, Math.cos(hx)];
  const qy: WorldQuat = [0, Math.sin(hy), 0, Math.cos(hy)];
  const qz: WorldQuat = [0, 0, Math.sin(hz), Math.cos(hz)];
  return worldQuatMultiply(worldQuatMultiply(qy, qx), qz);
}

function clampUnit(v: number): number {
  return v < -1 ? -1 : v > 1 ? 1 : v;
}

/** Y-up 世界旋转 → Source `[pitch, yaw, roll]`（度）；与 `sourceAnglesToWorldQuat` 互逆（同一万向锁分支约定）。 */
export function worldQuatToSourceAngles(q: WorldQuat): [number, number, number] {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const r00 = 1 - 2 * (y * y + z * z);
  const r02 = 2 * (x * z + w * y);
  const r10 = 2 * (x * y + w * z);
  const r11 = 1 - 2 * (x * x + z * z);
  const r12 = 2 * (y * z - w * x);
  const r20 = 2 * (x * z - w * y);
  const r22 = 1 - 2 * (x * x + y * y);
  const pitch = Math.asin(clampUnit(-r12));
  if (Math.abs(r12) < 0.9999999) {
    return [pitch * RAD_TO_DEG, Math.atan2(r02, r22) * RAD_TO_DEG, Math.atan2(r10, r11) * RAD_TO_DEG];
  }
  return [pitch * RAD_TO_DEG, Math.atan2(-r20, r00) * RAD_TO_DEG, 0];
}

/** three.js `Euler(x, y, z, 'XYZ')`（弧度）→ 四元数（R = Rx·Ry·Rz）。 */
export function threeEulerToWorldQuat(euler: readonly [number, number, number]): WorldQuat {
  const hx = euler[0] / 2, hy = euler[1] / 2, hz = euler[2] / 2;
  const qx: WorldQuat = [Math.sin(hx), 0, 0, Math.cos(hx)];
  const qy: WorldQuat = [0, Math.sin(hy), 0, Math.cos(hy)];
  const qz: WorldQuat = [0, 0, Math.sin(hz), Math.cos(hz)];
  return worldQuatMultiply(worldQuatMultiply(qx, qy), qz);
}

/** 四元数 → three.js `Euler(x, y, z, 'XYZ')`（弧度）；与 `threeEulerToWorldQuat` 一致。 */
export function worldQuatToThreeEuler(q: WorldQuat): WorldEulerRad {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const m13 = 2 * (x * z + w * y);
  const m23 = 2 * (y * z - w * x);
  const m33 = 1 - 2 * (x * x + y * y);
  const m12 = 2 * (x * y - w * z);
  const m11 = 1 - 2 * (y * y + z * z);
  const m32 = 2 * (y * z + w * x);
  const m22 = 1 - 2 * (x * x + z * z);
  const ey = Math.asin(clampUnit(m13));
  if (Math.abs(m13) < 0.9999999) {
    return worldEulerRad(Math.atan2(-m23, m33), ey, Math.atan2(-m12, m11));
  }
  return worldEulerRad(Math.atan2(m32, m22), ey, 0);
}

/** 父子旋转分解在 ±π 和 XYZ 奇点附近可能换支，跨支时沿四元数短弧插值。 */
export function interpolateBrushEuler(
  from: [number, number, number], to: [number, number, number], t: number,
): [number, number, number] {
  if (t === 0) return from;
  if (t === 1) return to;
  const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2];
  if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < Math.PI &&
      Number(dx !== 0) + Number(dy !== 0) + Number(dz !== 0) <= 1) {
    return [from[0] + t * dx, from[1] + t * dy, from[2] + t * dz];
  }
  const a = threeEulerToWorldQuat(from), b = threeEulerToWorldQuat(to);
  const dot = a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3];
  const theta = Math.acos(Math.min(1, Math.abs(dot)));
  const sin = Math.sin(theta);
  const u = sin < 1e-6 ? 1 - t : Math.sin((1 - t) * theta) / sin;
  const v = (dot < 0 ? -1 : 1) * (sin < 1e-6 ? t : Math.sin(t * theta) / sin);
  const x = u*a[0] + v*b[0], y = u*a[1] + v*b[1], z = u*a[2] + v*b[2], w = u*a[3] + v*b[3];
  const len = Math.hypot(x, y, z, w);
  return worldQuatToThreeEuler([x / len, y / len, z / len, w / len]);
}

/** 地图实体保留 Source 角度，位置在解析边界已转换为 Y-up。 */
export type SourceAnglesDeg = [number, number, number] & { readonly __angleUnit: 'source-deg' };
export type WorldEulerRad = [number, number, number] & { readonly __angleUnit: 'world-xyz-rad' };
export type WorldOffset = [number, number, number] & { readonly __coordSpace: 'world-offset' };

export function sourceAnglesDeg(pitch: number, yaw: number, roll: number): SourceAnglesDeg {
  return [pitch, yaw, roll] as SourceAnglesDeg;
}

export function worldEulerRad(x: number, y: number, z: number): WorldEulerRad {
  return [x, y, z] as WorldEulerRad;
}

/** 克隆位移按成员自身原点计算。仅偏离原点的几何需要再绕该点旋转。 */
export function worldOffset(x: number, y: number, z: number): WorldOffset {
  return [x, y, z] as WorldOffset;
}

export function offsetBetween(from: WorldVec3, to: WorldVec3): WorldOffset {
  return worldOffset(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
}

export interface EntityFrame {
  worldOrigin: WorldVec3;
  sourceAnglesDeg: SourceAnglesDeg;
}

/** 从测量/模板参考系到落点参考系。点包含平移，朝向只组合旋转。 */
export function mapEntityFrame(from: EntityFrame, to: EntityFrame, targetScale = 1) {
  const rotation = worldQuatMultiply(
    sourceAnglesToWorldQuat(to.sourceAnglesDeg),
    worldQuatConjugate(sourceAnglesToWorldQuat(from.sourceAnglesDeg)),
  );
  const scale = targetScale || 1;
  return {
    rotation,
    point(position: WorldVec3): WorldVec3 {
      const v = worldQuatRotate(rotation, [
        position[0] - from.worldOrigin[0],
        position[1] - from.worldOrigin[1],
        position[2] - from.worldOrigin[2],
      ]);
      return worldVec3(to.worldOrigin[0] + v[0] / scale, to.worldOrigin[1] + v[1] / scale, to.worldOrigin[2] + v[2] / scale);
    },
    orientation(angles: EntityFrame['sourceAnglesDeg']): WorldQuat {
      return worldQuatMultiply(rotation, sourceAnglesToWorldQuat(angles));
    },
  };
}
