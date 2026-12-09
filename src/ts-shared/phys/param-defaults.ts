/** 物理参数默认值的唯一来源。 */

/** 物理可调参数的默认值；键名与 debug 面板 `PARAM_DEFS` 的 `name` 对齐。 */
export const PHYSICS_PARAM_DEFAULTS = {
  /** 地速上限（HU/s）→ Rust `run_speed`。 */
  maxSpeed: 250,
  /** 速度上限用户覆盖（HU/s，三轴独立钳制）：0 = 跟随地图 `sv_maxvelocity`（无设置时默认 CS:S 3500）。 */
  maxHorizontalSpeed: 0,
  /** 走路速度（HU/s，Shift 慢走）→ Rust `walk_speed`。 */
  walkSpeed: 130,
  /** 蹲走速度（HU/s）→ Rust `crouch_speed`。 */
  crouchSpeed: 85,
  /** 空中加速上限 → Rust `air_accelerate`。 */
  airAccelerate: 150,
  /** 重力加速度（HU/s²）→ Rust `gravity`。 */
  gravity: 800,
  /** 地面加速系数 → Rust `accelerate`。 */
  accelerate: 10,
  /** 地面摩擦系数 → Rust `friction`。 */
  friction: 4,
  /** 停速阈值（HU/s，CS:S 默认 75）→ Rust `stop_speed`。 */
  stopSpeed: 75,
  /** 跳跃高度（HU，CS:S 默认 290²/(2·800) = 52.5625）；Rust 侧实际收到的是由它反算的起跳速度。 */
  jumpHeight: 52.5625,
  /** 自动连跳（按住跳跃键持续起跳）→ Rust `autobhop`。 */
  autobhop: true,
  /** 连跳速度钳制（false = 允许连跳加速，对应 CS:S Surf `sv_enablebunnyhopping 1`）→ Rust `bhop_speed_clamp`。 */
  bhopSpeedClamp: false,
  /** 物理模拟频率（Hz，CS:S Surf 标准 66）；JS 驱动层参数，不进 Rust。 */
  tickRate: 66,
  /** 撞到面后沿法线推开的距离（HU）→ Rust `push_out`；仅 debug 面板可调。 */
  pushOut: 0.1,
  /** 只在起点已嵌入时才推开 → Rust `push_out_only_when_solid`；仅 debug 面板可调。 */
  pushOutOnlyWhenSolid: true,
} as const;

/** 默认碰撞箱（HU）：与 `src/phys/player.rs` 的 DEFAULT_HULL_* 常量同值。 */
export const DEFAULT_HULL = {
  halfWidth: 16,
  standHeight: 72,
  duckHeight: 55,
} as const;
