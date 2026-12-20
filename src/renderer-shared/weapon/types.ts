/** 第一人称武器控制器与各端渲染器之间的最小契约（不暴露具体渲染器类）。 */

/** 当前第一人称视图基（世界坐标 Y-up，向量均为单位长度）。 */
export interface ViewRay {
  origin: readonly [number, number, number];
  forward: readonly [number, number, number];
  right: readonly [number, number, number];
  up: readonly [number, number, number];
}

/** 视线对静态世界的命中点；未命中或无世界碰撞时为 null。 */
export interface ViewHit {
  distance: number;
  point: readonly [number, number, number];
  normal: readonly [number, number, number] | null;
}

/** 一次开火尝试；fired=false 表示未就绪或玩家已死亡，此时不扣弹也不反馈。 */
export interface AttackResult {
  fired: boolean;
  hit: number;
}

/** 主线程渲染器在场景绘制后的第一人称叠加绘制回调；必须恢复自改的 renderer 状态。 */
export type FrameOverlay = (renderer: unknown) => void;

/** 武器三维叠加层由端内渲染器创建；控制器只依赖这个接口，方便单测替换。 */
export interface WeaponVisualsLike {
  setActive(active: boolean): void;
  reset(): void;
  fire(side: number, hit: boolean, view: ViewRay | null, surface: ViewHit | null): void;
  render(renderer: unknown): void;
  dispose(): void;
}
