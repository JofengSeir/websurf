/** 供场景扩展图元（sprite / beam / lightglow / smoke）做 PVS 房间剔除的最小查询接口。 */
export interface EntityExtrasPvs {
  readonly visibleRowVersion?: number;
  isVisible(clusterId: number): boolean;
  getClusterAt(pos: { x: number; y: number; z: number }): number;
}
