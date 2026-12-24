/** 第一人称武器控制器与各端渲染器之间的最小契约（不暴露具体渲染器类）。 */
import type { EntityEvent } from '../../ts-shared/entity/types.js';
import type { RoundTransitionKind } from '../../ts-shared/gameplay/round-controller.js';
import type { InventoryItem } from '../../ts-shared/gameplay/weapon-state.js';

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
  setReloading?(reloading: boolean): void;
  setModelVisible?(visible: boolean): void;
  setEffectsEnabled?(enabled: boolean): void;
  render(renderer: unknown): void;
  dispose(): void;
}

/** 调试武器面板读取的只读状态快照。 */
export interface WeaponSnapshot {
  loaded: boolean;
  equipped: boolean;
  reloading: boolean;
  magazine: number;
  magazineSize: number;
  infiniteAmmo: boolean;
  showModel: boolean;
  showEffects: boolean;
  items: readonly InventoryItem[];
}

/** `RendererMainBase` 与 `debug` 武器控制器之间的结构接口，避免未开放武器功能的端引入控制器实现。 */
export interface WeaponControllerLike {
  onMapLoad(): void;
  onRoundTransition?(kind: RoundTransitionKind, playerAlive: boolean): void;
  onEntityEvent(event: EntityEvent): void;
  canUsePrimaryAttack(): boolean;
  statusText(): string;
  grantDebugWeapon(): boolean;
  reloadWeapon(): boolean;
  unequipWeapon(): boolean;
  testFireVisual(): boolean;
  setVisualOptions(opts: { showModel?: boolean; showEffects?: boolean }): void;
  setInfiniteAmmo?(enabled: boolean): void;
  getSnapshot(): WeaponSnapshot;
  setOnStateChange(cb: (() => void) | null): void;
  dispose(): void;
}
