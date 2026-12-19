/** 地图可拾取武器：`weapon_elite` 靠近玩家时发出一次 `OnPlayerPickup`。 */
import type { Entity, EntityClass } from '../base-entity.js';
import type { PlayerState } from '../types.js';
import { fire } from './common.js';
import { registerClass } from './registry.js';

/** 靠近判定沿玩家碰撞盒外表面量取，避免站在脚下的玩家因武器悬空而漏拾取。 */
export const WEAPON_PICKUP_RADIUS = 64;
/** 拾取轮询间隔，控制在两帧物理内仍能及时响应。 */
export const WEAPON_PICKUP_POLL_INTERVAL = 0.05;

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

function pickupWeapons(runtime: object): Map<number, Entity> {
  let weapons = pickupWeaponsByRuntime.get(runtime);
  if (!weapons) {
    weapons = new Map();
    pickupWeaponsByRuntime.set(runtime, weapons);
  }
  return weapons;
}

/**
 * 共享一次 50ms 扫描，而不是给每个可拾取武器各挂一个 think。
 * 新回合重载复用同一个 EntitySystem；同下标的新实体替换旧对象时清空旧表，避免旧回合武器被再次拾取。
 */
function registerWeaponPickup(entity: Entity): void {
  if (entity.getBool('picked', false) || !entity.getBool('canbepickedup', true)) return;
  const weapons = pickupWeapons(entity.runtime);
  const previous = weapons.get(entity.index);
  if (previous && previous !== entity) weapons.clear();
  weapons.set(entity.index, entity);
  const anchor = entity.runtime.getPlayer();
  if (anchor) anchor.setThink(runWeaponPickupSweep, WEAPON_PICKUP_POLL_INTERVAL);
}

/** 以玩家伪实体为固定锚点；它在回合重载后仍存在，并且不会被拾取/删除。 */
function runWeaponPickupSweep(anchor: Entity): void {
  const weapons = pickupWeaponsByRuntime.get(anchor.runtime);
  if (!weapons) return;
  const playerEntity = anchor.runtime.getPlayer();
  const player = anchor.runtime.host.getPlayerState();
  if (!playerEntity || playerEntity.markedForDeletion) return;
  let hasPending = false;
  for (const [index, entity] of weapons) {
    if (entity.markedForDeletion || entity.getBool('picked', false)) {
      weapons.delete(index);
      continue;
    }
    if (!entity.getBool('canbepickedup', true)) continue;
    hasPending = true;
    if (entity.disabled || player?.alive === false) continue;
    if (playerPickupDistance(player, weaponPickupOrigin(entity)) > WEAPON_PICKUP_RADIUS) continue;
    // 先落标记再发输出：输出链里的同步输入或查询不会再触发第二次拾取。
    entity.set('picked', true);
    fire(entity, 'OnPlayerPickup', playerEntity);
    // 只上报拾取事实；是否装备、弹匣与 HUD 等玩法由具体端/插件自行决定。
    entity.runtime.emit({
      kind: 'weapon:picked',
      detail: entity.classname,
      entityIndex: entity.index,
      classname: entity.classname,
      targetname: entity.targetname,
      activatorName: playerEntity.targetname,
    });
  }
  if (hasPending) anchor.setThink(runWeaponPickupSweep, WEAPON_PICKUP_POLL_INTERVAL);
}

/** 常用 ZE 可拾取武器类名（神器/道具常见载体，全部共享同一靠近拾取与 `OnPlayerPickup` 语义）。 */
export const WEAPON_PICKUP_CLASSES = [
  'weapon_elite',
  'weapon_deagle',
  'weapon_glock',
  'weapon_usp_silencer',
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
  'weapon_p90',
  'weapon_bizon',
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
