/** 位姿：人物脚底位置 + 视角（出生点跳转 / HUD 读数 / 回放相机共用）。 */

export { wrapDeg, bspYawToCsYaw } from '../../ts-shared/phys/angles.js';

/** 位姿：`pos` = [x,y,z] 脚底位置（世界坐标）；`ang` = [yawDeg, pitchDeg]（度）。 */
export interface Pose {
  pos: [number, number, number];
  ang: [number, number];
}

