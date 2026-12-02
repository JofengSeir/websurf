/**
 * 玩家按键状态与位掩码（与 Rust `KEY_MASK` 一致；debug / game 共用）。
 */

export interface KeyState {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  jump: boolean;
  duck: boolean;
  /** Shift 键：noclip 模式=冲刺倍率，physics 模式映射到 input.walk（慢走）。 */
  sprint: boolean;
  /** R 键：重生（cs-movement input.reset）。 */
  reset: boolean;
  /** 滚轮连跳（chasemod 风格 bhop）：本帧是否有滚轮 +jump 脉冲。 */
  wheelJump: boolean;
  /** Q 键：yaw 左旋（turn bind）。 */
  yawLeft: boolean;
  /** E 键：yaw 右旋（turn bind）。 */
  yawRight: boolean;
}

/** 按键位掩码（与 Rust `KEY_MASK` 一致）。 */
export const KEY_MASK = {
  forward: 1,
  backward: 2,
  left: 4,
  right: 8,
  jump: 16,
  duck: 32,
  sprint: 64,
  reset: 128,
  wheelJump: 256,
  yawLeft: 512,
  yawRight: 1024,
} as const;

export function keysToMask(keys: KeyState): number {
  let m = 0;
  if (keys.forward) m |= KEY_MASK.forward;
  if (keys.backward) m |= KEY_MASK.backward;
  if (keys.left) m |= KEY_MASK.left;
  if (keys.right) m |= KEY_MASK.right;
  if (keys.jump) m |= KEY_MASK.jump;
  if (keys.duck) m |= KEY_MASK.duck;
  if (keys.sprint) m |= KEY_MASK.sprint;
  if (keys.reset) m |= KEY_MASK.reset;
  if (keys.wheelJump) m |= KEY_MASK.wheelJump;
  if (keys.yawLeft) m |= KEY_MASK.yawLeft;
  if (keys.yawRight) m |= KEY_MASK.yawRight;
  return m;
}

export function maskToKeys(mask: number): KeyState {
  return {
    forward: (mask & KEY_MASK.forward) !== 0,
    backward: (mask & KEY_MASK.backward) !== 0,
    left: (mask & KEY_MASK.left) !== 0,
    right: (mask & KEY_MASK.right) !== 0,
    jump: (mask & KEY_MASK.jump) !== 0,
    duck: (mask & KEY_MASK.duck) !== 0,
    sprint: (mask & KEY_MASK.sprint) !== 0,
    reset: (mask & KEY_MASK.reset) !== 0,
    wheelJump: (mask & KEY_MASK.wheelJump) !== 0,
    yawLeft: (mask & KEY_MASK.yawLeft) !== 0,
    yawRight: (mask & KEY_MASK.yawRight) !== 0,
  };
}
