/** 记录域角度工具（纯函数，无副作用）：角度归一与 pitch 限幅的统一出口。 */

import { PITCH_LIMIT_DEG } from './support/constants.js';

/** 角度归一到 [0, 360)：直接复用 `src/ts-shared/phys/angles.ts` 的 wrapDeg。 */
export { wrapDeg } from '../ts-shared/phys/angles.js';

/** pitch 限幅到 ±PITCH_LIMIT_DEG（89°）；非有限值（NaN、±Inf）返回 0。 */
export function clampPitch(d: number): number {
  if (!Number.isFinite(d)) return 0;
  return Math.max(-PITCH_LIMIT_DEG, Math.min(PITCH_LIMIT_DEG, d));
}
