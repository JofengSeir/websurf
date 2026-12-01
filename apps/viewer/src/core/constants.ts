/**
 * viewer 全局常量单点（`EYE_STAND` 除外——那一条从共享层再导出）。
 *
 * 单位口径：
 * - 角度：`DEG2RAD` 是换算因子；`FOV` 与 `PITCH_LIMIT_DEG` 用度；
 *   `PITCH_LIMIT` 用弧度（`FlyCam` 消费）。
 * - 长度：一律 HU。`EYE_STAND` 站立眼高、`CAMERA_*` 相机裁剪面、`FLY_SPEED*` 每秒位移。
 * - 鼠标：`MOUSE_SENS` 单位 rad/px（`FlyCam.update` 把像素增量换成弧度）；
 *   `MOUSE_MAX_DELTA` 单位 px，是**单次事件**的绝对值上限（`FlyCam.delta`）。
 *
 * 跨工程对齐（逐值核对 apps/game 与 apps/debug 的同名量）：
 * `FOV` 73.6 对齐 `apps/game/src/config.ts` 的 `fov` 默认值；`CAMERA_FAR_SCALE` 100 对齐
 * `apps/game/src/renderer/renderer-main.ts` 的 `far = maxDim * 100`；近平面三参数
 * （near 下限 0.05、探测距离 100、收缩系数 0.3）2026-10-03 起由渲染共享层
 * `src/renderer-shared/camera/near-plane.ts` 的默认值承载（数值与这里曾写的一致），本文件
 * 不再重复声明；`CAMERA_INIT_NEAR` 0.1、`CAMERA_INIT_FAR` 100000 与 `BG_COLOR` 0x222222
 * 只属本工程。
 *
 * 消费点：`apps/viewer/src/core/scene.ts`（相机、背景、near/far）、
 * `apps/viewer/src/core/fly.ts`（速度、灵敏度、pitch 限幅）、
 * `apps/viewer/src/replay/helpers.ts`（`PITCH_LIMIT_DEG`）。
 */

export const DEG2RAD = Math.PI / 180;

/**
 * 站立眼高（HU）。`pos` 为脚底，相机 y = `pos.y + EYE_STAND`。
 *
 * 本文件**不持有该字面量**：只从共享单点 `src/ts-shared/phys/constants.ts` 再导出，
 * 使 `apps/viewer/src/core/fly.ts` 与 `apps/viewer/src/core/pose.ts` 的既有 import 路径
 * `./constants.js` 保持不变。共享层该值须与 Rust 权威 `src/phys/player.rs` 的 `EYE_STAND`
 * 逐位相等，这一点由 `src/scripts/check-shared-sync.mjs`（已随 T-653 移除） 的 eye-stand 子检查强制。
 */
export { EYE_STAND } from '../../../../src/ts-shared/phys/constants.js';

/** CS:GO 站立眼高（HU，相对脚底）。 */
export const CSGO_EYE_STAND = 64.09;
/** CS:GO 蹲姿眼高（HU，相对脚底）。 */
export const CSGO_EYE_DUCK = 46.04;
/** CS:GO 蹲姿碰撞箱高度（HU）。 */
export const CSGO_HULL_DUCK_HEIGHT = 54;
/** 蹲姿眼高（HU，相对脚底，兼容旧导入 = CSGO_EYE_DUCK）。 */
export const EYE_DUCK = CSGO_EYE_DUCK;
/** 地面站/蹲视角过渡时长（秒）。与 `src/phys/player.rs` 的 `DUCK_LERP_TIME` 一致。 */
export const DUCK_LERP_TIME = 0.2;
/** 玩家碰撞箱半宽（HU，X/Z 共用，总占宽 32×32）。与 `src/phys/player.rs` 的 `DEFAULT_HULL_HALF_WIDTH` 一致。 */
export const HULL_HALF_WIDTH = 16;
/** 站立碰撞箱高度（HU）。与 `src/phys/player.rs` 的 `DEFAULT_HULL_STAND_HEIGHT` 一致。 */
export const HULL_STAND_HEIGHT = 72;
/** 蹲姿碰撞箱高度（HU，CS:GO 口径，兼容旧导入 = CSGO_HULL_DUCK_HEIGHT）。 */
export const HULL_DUCK_HEIGHT = CSGO_HULL_DUCK_HEIGHT;
/** CS:S 站立眼高（HU，相对脚底）。 */
export const CSS_EYE_STAND = 64;
/** CS:S 蹲姿眼高（HU，相对脚底）。 */
export const CSS_EYE_DUCK = 47;
/** CS:S 蹲姿碰撞箱高度（HU）。 */
export const CSS_HULL_DUCK_HEIGHT = 55;

/** 垂直视野角（度）：`ViewerScene` 构造 `THREE.PerspectiveCamera` 时传入（73.74° = 起源 fov_desired 90°）。 */
export const FOV = 73.74;
/** 相机初始 near / far（HU）：构造时传入，地图挂载后由 `ViewerScene.fitCamera` 重设。 */
export const CAMERA_INIT_NEAR = 0.1;
export const CAMERA_INIT_FAR = 100000;
/** 地图加载后 far = maxDim × 此值（T-454 P3b 起唯一来源是共享 `camera/scene-camera.ts`，此处只再导出）。 */
export { CAMERA_FAR_SCALE } from '../../../../src/renderer-shared/camera/scene-camera.js';
/** 无 3D 天空盒时的清屏色：与 debug / game 同值（`0x222222` 中性深灰），2026-10-10 对齐。 */
export const BG_COLOR = 0x222222;

/** 自由飞行速度（HU/s）：`FlyCam.update` 每帧位移 = 归一化方向 × 速度 × dt；`FLY_SPEED_FAST` 为 ×4（按住左右 Shift）。 */
export const FLY_SPEED = 500;
export const FLY_SPEED_FAST = FLY_SPEED * 4;

/** 鼠标灵敏度（rad/px）：`FlyCam.update` 把累加的像素增量乘上它得到弧度增量（yaw 与 pitch 同一系数）。 */
export const MOUSE_SENS = 0.0022;
export const PITCH_LIMIT = 89 * DEG2RAD;
/**
 * 单次 mousemove 增量的绝对值上限（px），在 `FlyCam.delta` 里逐事件削平。
 * 与「指针锁定后丢弃第一个 mousemove」不是同一机制——后者由 `FlyCam.discardNextMouse`
 * 承担（在 `pointerlockchange` 时置位），不比较像素阈值。
 */
export const MOUSE_MAX_DELTA = 1000;

/** pitch 硬限幅（度）：`apps/viewer/src/replay/helpers.ts` 的 `clampPitch` 用它收敛玩家朝向。 */
export const PITCH_LIMIT_DEG = 89;
