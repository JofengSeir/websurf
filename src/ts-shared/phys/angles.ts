/** 角度换算的 TS 侧唯一实现：`wrapDeg` 与 `bspYawToCsYaw`。 */

/** 角度归一到 `[0,360)`；结果为 `-0` 时归一为 `+0`。 */
export function wrapDeg(d: number): number {
  return (((d % 360) + 360) % 360) || 0;
}

/** BSP 出生点实体 Source yaw → cs-movement yaw：`wrap(bspYaw + 180)`。 */
export function bspYawToCsYaw(bspYaw: number): number {
  return wrapDeg(bspYaw + 180);
}
