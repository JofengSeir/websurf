/** 地图可拾取武器：`weapon_elite` 靠近玩家时发出一次 `OnPlayerPickup`。 */
import type { Entity, EntityClass } from '../base-entity.js';
import type { PlayerState } from '../types.js';
import { fire } from './common.js';
import { registerClass } from './registry.js';

/** 靠近判定沿玩家碰撞盒外表面量取；收紧到 44 HU，避免隔太远就自动吸走。 */
export const WEAPON_PICKUP_RADIUS = 44;
/** 拾取轮询间隔，控制在两帧物理内仍能及时响应。 */
export const WEAPON_PICKUP_POLL_INTERVAL = 0.05;
/** 主动丢枪后的防秒捡冷却（秒），与 CS 丢枪体验一致。 */
export const WEAPON_DROP_COOLDOWN = 1.5;

function isFiniteVec(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length >= 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

/** 实体锚点；缺失或损坏的 origin 回退到首个有效 brush 体积中心，再退到原点。 */
export function weaponPickupOrigin(entity: Entity): [number, number, number] {
  if (isFiniteVec(entity.origin)) return [entity.origin[0], entity.origin[1], entity.origin[2]];
  for (const volume of entity.volumes ?? []) {
    if (!isFiniteVec(volume.mins) || !isFiniteVec(volume.maxs)) continue;
    return [
      (volume.mins[0] + volume.maxs[0]) / 2,
      (volume.mins[1] + volume.maxs[1]) / 2,
      (volume.mins[2] + volume.maxs[2]) / 2,
    ];
  }
  return [0, 0, 0];
}

/** 点到玩家 AABB 的最短欧氏距离；玩家位置或碰撞盒不合法时返回 `Infinity`。 */
export function playerPickupDistance(player: PlayerState, point: readonly [number, number, number]): number {
  if (!isFiniteVec(player?.origin)) return Infinity;
  const mins = isFiniteVec(player.hullMins) ? player.hullMins : [0, 0, 0];
  const maxs = isFiniteVec(player.hullMaxs) ? player.hullMaxs : [0, 0, 0];
  let sum = 0;
  for (let axis = 0; axis < 3; axis++) {
    const lo = player.origin[axis] + mins[axis];
    const hi = player.origin[axis] + maxs[axis];
    const min = Math.min(lo, hi);
    const max = Math.max(lo, hi);
    const delta = point[axis] < min ? min - point[axis] : point[axis] > max ? point[axis] - max : 0;
    sum += delta * delta;
  }
  return Math.sqrt(sum);
}

/** 每张图的武器表；以运行时对象为键，避免测试并行装载不同地图时互相串表。 */
const pickupWeaponsByRuntime = new WeakMap<object, Map<number, Entity>>();
/** 玩家当前手持的地图武器集合（与 pickupWeapons 同生命周期）。 */
const heldWeaponsByRuntime = new WeakMap<object, Set<Entity>>();

function pickupWeapons(runtime: object): Map<number, Entity> {
  let weapons = pickupWeaponsByRuntime.get(runtime);
  if (!weapons) {
    weapons = new Map();
    pickupWeaponsByRuntime.set(runtime, weapons);
  }
  return weapons;
}

function heldWeapons(runtime: object): Set<Entity> {
  let held = heldWeaponsByRuntime.get(runtime);
  if (!held) {
    held = new Set();
    heldWeaponsByRuntime.set(runtime, held);
  }
  return held;
}

function hasActiveHeldWeapon(runtime: object): boolean {
  const held = heldWeaponsByRuntime.get(runtime);
  if (!held || held.size === 0) return false;
  for (const ent of [...held]) {
    if (ent.markedForDeletion || !ent.getBool('picked', false) || ent.getString('parentname', '').toLowerCase() !== '!player') {
      held.delete(ent);
    }
  }
  return held.size > 0;
}

/** 主动丢弃当前手持的全部地图武器：解除 `!player` 绑定并放回地面，冷却后可重新拾取。 */
export function dropHeldMapWeapons(runtime: object, dropOrigin: readonly [number, number, number]): Entity[] {
  const held = heldWeaponsByRuntime.get(runtime);
  if (!held || held.size === 0) return [];
  const dropped: Entity[] = [];
  for (const entity of [...held]) {
    held.delete(entity);
    if (entity.markedForDeletion) continue;
    entity.set('picked', false);
    entity.set('parentname', '');
    entity.set('dropCooldownUntil', entity.runtime.now() + WEAPON_DROP_COOLDOWN);
    entity.origin = [dropOrigin[0], dropOrigin[1], dropOrigin[2]];
    registerWeaponPickup(entity);
    dropped.push(entity);
  }
  return dropped;
}

/**
 * 共享一次 50ms 扫描，而不是给每个可拾取武器各挂一个 think。
 * 新回合重载复用同一个 EntitySystem；同下标的新实体替换旧对象时清空旧表，避免旧回合武器被再次拾取。
 */
function registerWeaponPickup(entity: Entity): void {
  if (entity.getBool('picked', false) || !entity.getBool('canbepickedup', true)) return;
  const weapons = pickupWeapons(entity.runtime);
  const previous = weapons.get(entity.index);
  if (previous && previous !== entity) {
    weapons.clear();
    heldWeaponsByRuntime.get(entity.runtime)?.clear();
  }
  weapons.set(entity.index, entity);
  const anchor = entity.runtime.getPlayer();
  if (anchor) anchor.setContextThink('weapon_pickup_sweep', runWeaponPickupSweep, WEAPON_PICKUP_POLL_INTERVAL);
}

/** 以玩家伪实体为固定锚点；它在回合重载后仍存在，并且不会被拾取/删除。 */
function runWeaponPickupSweep(anchor: Entity): void {
  const weapons = pickupWeaponsByRuntime.get(anchor.runtime);
  if (!weapons) return;
  const playerEntity = anchor.runtime.getPlayer();
  const player = anchor.runtime.host.getPlayerState();
  if (!playerEntity || playerEntity.markedForDeletion) return;
  const now = anchor.runtime.now();
  let hasPending = false;
  for (const [index, entity] of weapons) {
    if (entity.markedForDeletion || entity.getBool('picked', false)) {
      weapons.delete(index);
      continue;
    }
    if (!entity.getBool('canbepickedup', true)) continue;
    hasPending = true;
    if (entity.disabled || player?.alive === false) continue;
    if (entity.getNumber('dropCooldownUntil', 0) > now) continue;
    // 手里已持有地图武器/神器时不再自动抢捡地上的另一把，需先按 G 丢出再捡。
    if (hasActiveHeldWeapon(anchor.runtime)) continue;
    if (playerPickupDistance(player, weaponPickupOrigin(entity)) > WEAPON_PICKUP_RADIUS) continue;
    // 先落标记再发输出：输出链里的同步输入或查询不会再触发第二次拾取。
    entity.set('picked', true);
    // Source 拾取后武器自动绑定到持有者，挂在武器下的神器模型/按钮/特效随玩家移动。
    entity.set('parentname', '!player');
    heldWeapons(anchor.runtime).add(entity);
    fire(entity, 'OnPlayerPickup', playerEntity);
    // 只上报拾取事实；是否装备、弹匣与 HUD 等玩法由核心武器控制器决定。
    entity.runtime.emit({
      kind: 'weapon:picked',
      detail: entity.classname,
      entityIndex: entity.index,
      classname: entity.classname,
      targetname: entity.targetname,
      activatorName: playerEntity.targetname,
    });
  }
  if (hasPending) anchor.setContextThink('weapon_pickup_sweep', runWeaponPickupSweep, WEAPON_PICKUP_POLL_INTERVAL);
}

/** 常用 CS:S / ZE 可拾取武器类名（神器/道具常见载体，全部共享同一靠近拾取与 `OnPlayerPickup` 语义）。 */
export const WEAPON_PICKUP_CLASSES = [
  'weapon_elite',
  'weapon_deagle',
  'weapon_glock',
  'weapon_usp',
  'weapon_usp_silencer',
  'weapon_p228',
  'weapon_hkp2000',
  'weapon_p250',
  'weapon_fiveseven',
  'weapon_tec9',
  'weapon_cz75a',
  'weapon_knife',
  'weapon_hegrenade',
  'weapon_flashbang',
  'weapon_smokegrenade',
  'weapon_molotov',
  'weapon_incgrenade',
  'weapon_decoy',
  'weapon_c4',
  'weapon_ak47',
  'weapon_m4a1',
  'weapon_m4a1_silencer',
  'weapon_awp',
  'weapon_scout',
  'weapon_galil',
  'weapon_famas',
  'weapon_sg552',
  'weapon_aug',
  'weapon_sg550',
  'weapon_g3sg1',
  'weapon_mp5navy',
  'weapon_tmp',
  'weapon_mac10',
  'weapon_ump45',
  'weapon_p90',
  'weapon_bizon',
  'weapon_m3',
  'weapon_xm1014',
  'weapon_negev',
  'weapon_m249',
] as const;

function makeWeaponPickupClass(name: string): EntityClass {
  return {
    name,
    base: 'point',
    keyfields: [{ name: 'canbepickedup', type: 'bool', defaultValue: true }],
    outputs: [{ name: 'OnPlayerPickup', kind: 'event' }],
    spawn: (e) => {
      e.set('picked', false);
      registerWeaponPickup(e);
    },
  };
}

/** 点实体；`CanBePickedUp` 关闭时不启动轮询，拾取状态写入 `picked` 供脚本读取。 */
export const WeaponEliteClass: EntityClass = makeWeaponPickupClass('weapon_elite');

export function registerWeaponClasses(): void {
  registerClass(WeaponEliteClass);
  for (const name of WEAPON_PICKUP_CLASSES) {
    if (name !== 'weapon_elite') registerClass(makeWeaponPickupClass(name));
  }
}
