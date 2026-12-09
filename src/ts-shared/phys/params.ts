/** 物理参数映射：把各工程的 config 结构映射成 Rust `set_params` 接受的 snake_case 参数对象。 */

/** 物理参数统一入参（两端 config.physics 各自映射）。 */
export interface PhysicsParamsLike {
  gravity: number;
  accelerate: number;
  friction: number;
  stopSpeed: number;
  jumpSpeed: number;
  airAccel: number;
  maxSpeed: number;
  walkSpeed: number;
  crouchSpeed: number;
  autobhop: boolean;
  bhopSpeedClamp: boolean;
}

/** 输入侧参数（两端 config.input 各自映射）。 */
export interface PhysicsInputLike {
  /** Q/E 键 yaw 旋转速度（度/秒，turn bind）。 */
  yawBindSpeed: number;
  /** noclip 自由视角移动速度（HU/s）。 */
  noclipSpeed: number;
}

/** 构造 Rust `set_params` 兼容的参数对象：返回 14 个键且恒为全量（不是 patch），与 Rust 侧可接受的 14 个键一一对应。 */
export function buildPhysicsParams(
  p: PhysicsParamsLike,
  input: PhysicsInputLike,
): Record<string, unknown> {
  return {
    gravity: p.gravity,
    accelerate: p.accelerate,
    friction: p.friction,
    stop_speed: p.stopSpeed,
    jump_height: (p.jumpSpeed * p.jumpSpeed) / (2 * p.gravity),
    air_accelerate: p.airAccel,
    run_speed: p.maxSpeed,
    walk_speed: p.walkSpeed,
    crouch_speed: p.crouchSpeed,
    autobhop: p.autobhop,
    bhop_speed_clamp: p.bhopSpeedClamp,
    // 灵敏度恒为 1：真实灵敏度由输入层乘入角度增量（见 input-layer.ts），
    // 物理侧再乘 1 等于不缩放，故权威端与预测端不会因灵敏度不同而分叉
    sensitivity: 1,
    yaw_bind_speed: input.yawBindSpeed,
    noclip_speed: input.noclipSpeed,
  };
}
