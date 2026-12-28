/** 触发器家族。对照 `game/server/triggers.cpp`： */
import type { Entity, EntityClass } from '../base-entity.js';
import { FIELD_FLOAT, FIELD_STRING, FIELD_VOID } from '../variant.js';
import { fire, findByName, fireValue, input, scheduleRemove } from './common.js';
import {
  SF_TRIGGER,
  baseTriggerEndTouch,
  baseTriggerStartTouch,
  defaultWait,
  passesTriggerFilters,
  removeSoon,
} from './base.js';
import { registerClass } from './registry.js';
import { effectiveSourceAngles } from './logic.js';
import { sourceToWorld } from '../../coords.js';
import { bspYawToCsYaw } from '../../phys/angles.js';
import type { Vec3 } from '../types.js';

const DEG2RAD = Math.PI / 180;

/** Source `AngleVectors(pushdir)` → Y-up 世界方向（BSP `[x,y,z] → [y,z,x]`）。 */
export function pushDirToYup(angles: Vec3): Vec3 {
  const pitch = angles[0] * DEG2RAD;
  const yaw = angles[1] * DEG2RAD;
  const cp = Math.cos(pitch);
  const fx = cp * Math.cos(yaw);
  const fy = cp * Math.sin(yaw);
  const fz = -Math.sin(pitch);
  return [fy, fz, fx];
}

// trigger_multiple / trigger_once
/** `CTriggerMultiple::ActivateMultiTrigger`（triggers.cpp:973-998）。 */
function activateMultiTrigger(entity: Entity, activator: Entity): void {
  if (entity.hasPendingThink()) return; // 唯一的冷却判据：GetNextThink > curtime
  entity.set('__activator', activator);
  fire(entity, 'OnTrigger', activator);

  const wait = entity.getNumber('wait', 0);
  if (wait > 0) {
    entity.setThink(() => entity.clearThink(), wait);
  } else {
    // 不在 touch 回调里直接删自己；SetTouch(NULL) + 0.1s 后 SUB_Remove
    entity.set('touchDisabled', true);
    scheduleRemove(entity, 0.1);
  }
}

export const TriggerMultipleClass: EntityClass = {
  name: 'trigger_multiple',
  base: 'trigger',
  outputs: [{ name: 'OnTrigger', kind: 'event' }],
  spawn: (e) => {
    e.set('wait', defaultWait(e, 0.2));
  },
  touch: (e, other) => {
    if (e.getBool('touchDisabled', false)) return;
    if (!passesTriggerFilters(e, other)) return;
    activateMultiTrigger(e, other);
  },
};

export const TriggerOnceClass: EntityClass = {
  name: 'trigger_once',
  base: 'trigger_multiple',
  // SDK 2013 没有 CTriggerOnce::MultiTouch 重写，只是把 m_flWait 强制 -1
  // ⇒ 继承 MultiTouch → 走 m_flWait <= 0 分支 → 0.1s 后 SUB_Remove。
  spawn: (e) => {
    e.set('wait', -1);
  },
};

// trigger_hurt
const TRIGGER_HURT_FORGIVE_TIME = 3.0;

function hurtEntity(entity: Entity, other: Entity, damage: number): boolean {
  if (!other.isAlive() || !passesTriggerFilters(entity, other)) return false;
  if (other === entity.runtime.getPlayer()) {
    entity.runtime.host.damagePlayer(damage, entity.getNumber('damagetype', 0));
  } else if (other.classname === 'player') {
    const nextHp = Math.max(0, other.getNumber('health', 100) - damage);
    other.set('health', nextHp);
  }
  if (other.isPlayer()) fire(entity, 'OnHurtPlayer', other);
  else fire(entity, 'OnHurt', other);
  const hurt = entity.get<Set<Entity>>('__hurtEntities') ?? new Set<Entity>();
  hurt.add(other);
  entity.set('__hurtEntities', hurt);
  return true;
}

/** `CTriggerHurt::HurtAllTouchers`（triggers.cpp:835-888）：遍历 touchlink，不是 touchingEntities。 */
function hurtAllTouchers(entity: Entity, dt: number): number {
  const damage = entity.getNumber('damage', 0) * dt;
  entity.get<Set<Entity>>('__hurtEntities')?.clear();
  let count = 0;
  for (const other of entity.touchLinks.keys()) {
    if (!other || other.markedForDeletion) continue;
    if (hurtEntity(entity, other, damage)) count++;
  }
  if (entity.getNumber('damagemodel', 0) === 1) {
    if (count === 0) {
      if (entity.runtime.now() > entity.getNumber('__dmgResetTime', 0)) {
        entity.set('damage', entity.getNumber('__originalDamage', 0));
      }
    } else {
      const cap = entity.getNumber('damagecap', 20);
      entity.set('damage', Math.min(entity.getNumber('damage', 0) * 2, cap));
      entity.set('__dmgResetTime', entity.runtime.now() + TRIGGER_HURT_FORGIVE_TIME);
    }
  }
  return count;
}

export const TriggerHurtClass: EntityClass = {
  name: 'trigger_hurt',
  base: 'trigger',
  keyfields: [
    { name: 'damage', type: 'float', defaultValue: 0 },
    { name: 'damagecap', type: 'float', defaultValue: 20 },
    { name: 'damagetype', type: 'int', defaultValue: 0 },
    { name: 'damagemodel', type: 'int', defaultValue: 0 },
    { name: 'nodmgforce', type: 'bool', defaultValue: false },
  ],
  inputs: [
    { name: 'SetDamage', type: FIELD_FLOAT, key: 'damage' },
  ],
  outputs: [
    { name: 'OnHurt', kind: 'event' },
    { name: 'OnHurtPlayer', kind: 'event' },
  ],
  spawn: (e) => {
    e.set('__originalDamage', e.getNumber('damage', 0));
    e.set('__hurtEntities', new Set<Entity>());
    e.clearThink();
  },
  touch: (e) => {
    // Touch 不直接伤害，只启动 0.5s 的 think（triggers.cpp:893-900）
    if (e.thinkFn !== null) return;
    const tick = (self: Entity): void => {
      const n = hurtAllTouchers(self, 0.5);
      if (n > 0) self.setThink(tick, 0.5);
      else self.clearThink();
    };
    e.setThink(tick, 0);
  },
  endTouch: (e, other) => {
    // 从未受伤的实体离开时补一次半额伤害，然后才调 BaseClass::EndTouch
    if (passesTriggerFilters(e, other)) {
      const hurt = e.get<Set<Entity>>('__hurtEntities');
      if (!hurt?.has(other)) hurtEntity(e, other, e.getNumber('damage', 0) * 0.5);
    }
    baseTriggerEndTouch(e, other);
  },
};

// trigger_teleport
const SF_TELEPORT_PRESERVE_ANGLES = 0x20;

/** `CTriggerTeleport::Touch`（triggers.cpp:2388-2452）。 */
function teleportTouch(entity: Entity, other: Entity): void {
  if (!passesTriggerFilters(entity, other)) return;
  if (!other.isPlayer()) return;

  const rawTarget = entity.get<string>('target');
  const targetName = rawTarget !== undefined ? String(rawTarget) : (entity.getRaw('target') ?? '');
  // 已编入物理世界的入口由同一条链负责命中、过滤和冷却，动态入口仍走实体系统。
  if (other === entity.runtime.getPlayer() && entity.runtime.host.ownsTeleport?.(entity.index, targetName.trim())) return;
  if (entity.classname === 'trigger_teleport_relative' && entity.getRaw('teleportoffset') !== undefined) {
    const offset = sourceToWorld(entity.get<Vec3>('teleportoffset') ?? [0, 0, 0]);
    const pos: Vec3 = [other.origin[0] + offset[0], other.origin[1] + offset[1], other.origin[2] + offset[2]];
    if (other === entity.runtime.getPlayer()) {
      entity.runtime.host.teleportPlayer(pos, null, null, undefined, 'relative', entity.index);
      entity.runtime.emit({ kind: 'teleport', detail: entity.targetname || entity.classname });
    } else other.origin = pos;
    return;
  }
  const target = findByName(targetName.trim(), entity);
  if (!target) return;

  const rawLandmark = entity.get<string>('landmark');
  const landmarkName = rawLandmark !== undefined ? String(rawLandmark) : (entity.getRaw('landmark') ?? '');
  const landmark = landmarkName ? findByName(landmarkName, entity) : null;

  const isLocalPlayer = other === entity.runtime.getPlayer();
  const state = entity.runtime.host.getPlayerState();
  const pos: Vec3 = [target.origin[0], target.origin[1], target.origin[2]];

  if (landmark) {
    // 用接触判定的 pre-tick 原点（playerEntity.origin），不能用 host.getPlayerState() 的 post-tick 值：
    // 物理 tick 已先按 landmark 偏移传送过一次，post 原点已经是落点；再用它减 landmark 会把
    // 同一段偏移加第二遍（st3_last_tp_3 会被甩到地图外）。
    const srcOrigin = other.origin;
    // 保持相对 landmark 的偏移，角度与速度都不改
    pos[0] += srcOrigin[0] - landmark.origin[0];
    pos[1] += srcOrigin[1] - landmark.origin[1];
    pos[2] += srcOrigin[2] - landmark.origin[2];
  } else if (isLocalPlayer) {
    // "origin in center, not at feet": tmp.z -= WorldAlignMins.z（Y-up 用 hullMins[1]）
    pos[1] -= state.hullMins[1];
  }

  if (!isLocalPlayer) {
    other.origin[0] = pos[0];
    other.origin[1] = pos[1];
    other.origin[2] = pos[2];
    return;
  }

  const preserve = !landmark && entity.hasSpawnFlags(SF_TELEPORT_PRESERVE_ANGLES);
  // target.angles 是 Source `[pitch,yaw,roll]`；宿主 yaw 走项目唯一换算
  // （src/ts-shared/phys/angles.ts::bspYawToCsYaw = wrap(yaw + 180)）。
  const absolute = effectiveSourceAngles(target);
  const angles: Vec3 | null = landmark || preserve
    ? null
    : [absolute[0], bspYawToCsYaw(absolute[1]), absolute[2]];
  // BUGBUG: SDK 明确注释 pVelocity = NULL，不清零速度
  entity.runtime.host.teleportPlayer(pos, angles, null, undefined, landmark ? 'relative' : 'absolute', entity.index);
  entity.runtime.emit({ kind: 'teleport', detail: target.targetname || target.classname });
}

export const TriggerTeleportClass: EntityClass = {
  name: 'trigger_teleport',
  base: 'trigger',
  keyfields: [
    { name: 'landmark', type: 'string', defaultValue: '' },
    { name: 'teleportoffset', type: 'vec3', defaultValue: [0, 0, 0] as Vec3 },
  ],
  inputs: [
    input('SetRemoteDestination', FIELD_STRING, (e, d) => {
      e.set('target', d.value.string());
    }),
  ],
  // SDK 里 CTriggerTeleport::Spawn 只调 InitTrigger，不调 BaseClass::Spawn
  touch: teleportTouch,
};

/** `trigger_teleport_relative` / `_random`：几何与家族一致，目标解析由宿主按需扩展。 */
export const TriggerTeleportRelativeClass: EntityClass = {
  name: 'trigger_teleport_relative',
  base: 'trigger_teleport',
};
export const TriggerTeleportRandomClass: EntityClass = {
  name: 'trigger_teleport_random',
  base: 'trigger_teleport',
};

// trigger_push
export const TriggerPushClass: EntityClass = {
  name: 'trigger_push',
  base: 'trigger',
  keyfields: [
    { name: 'pushdir', type: 'vec3', defaultValue: [0, 0, 0] as Vec3 },
    { name: 'alternateticksfix', type: 'float', defaultValue: 1 },
  ],
  spawn: (e) => {
    if (e.getNumber('speed', 0) === 0) e.set('speed', 100);
    const dir = e.get<Vec3>('pushdir') ?? [0, 0, 0];
    e.set('__pushDir', pushDirToYup(dir));
  },
  // 接触「回合」开始：先走基类登记 touchingEntities 并 fire OnStartTouch/OnStartTouchAll，再清掉该实体上一次接触留下的已施加标记。
  startTouch: (e, other) => {
    baseTriggerStartTouch(e, other);
    e.get<Set<Entity>>('__pushedEntities')?.delete(other);
    if (other === e.runtime.getPlayer()) e.set('__pushApplied', false);
  },
  touch: (e, other) => {
    if (e.getBool('touchDisabled', false)) return;
    if (!passesTriggerFilters(e, other)) return;
    if (!other.isPlayer()) return;
    const dir = e.get<Vec3>('__pushDir') ?? [0, 0, 0];
    const speed = e.getNumber('speed', 100);
    const isLocalPlayer = other === e.runtime.getPlayer();
    const applyInitialPush = (): void => {
      if (isLocalPlayer) {
        e.runtime.host.addPlayerVelocity([dir[0] * speed, dir[1] * speed, dir[2] * speed]);
      } else {
        const step = Math.min(180, Math.max(24, speed * 0.18));
        other.origin[0] += dir[0] * step;
        other.origin[1] += Math.max(0, dir[1] * step * 0.35);
        other.origin[2] += dir[2] * step;
      }
    };
    if (e.hasSpawnFlags(SF_TRIGGER.PUSH_ONCE)) {
      applyInitialPush();
      e.set('touchDisabled', true);
      removeSoon(e);
      return;
    }
    let pushed = e.get<Set<Entity>>('__pushedEntities');
    if (!pushed) {
      pushed = new Set<Entity>();
      e.set('__pushedEntities', pushed);
    }
    if (!pushed.has(other)) {
      pushed.add(other);
      if (isLocalPlayer) e.set('__pushApplied', true);
      applyInitialPush();
      return;
    }
    // 持续停留在非 PUSH_ONCE 加速带/风道内时，若地面摩擦或逆向移动使沿推力方向速度低于 speed，
    // 持续补足至 speed，避免加速带只生效一次；若已在 speed 及以上则不额外叠加速度。
    if (isLocalPlayer) {
      const vel = e.runtime.host.getPlayerState().velocity;
      const curProj = vel[0] * dir[0] + vel[1] * dir[1] + vel[2] * dir[2];
      if (curProj < speed - 1e-3) {
        const boost = Math.min(speed - curProj, Math.max(10, speed * 0.15));
        e.runtime.host.addPlayerVelocity([dir[0] * boost, dir[1] * boost, dir[2] * boost]);
      }
    }
  },
  endTouch: (e, other) => {
    e.get<Set<Entity>>('__pushedEntities')?.delete(other);
    if (other === e.runtime.getPlayer()) e.set('__pushApplied', null);
    baseTriggerEndTouch(e, other);
  },
};

// 其余常见 trigger
export const TriggerRemoveClass: EntityClass = {
  name: 'trigger_remove',
  base: 'trigger',
  // m_OnRemove 在 SDK 2013 里注册了但从不 fire（triggers.cpp:618/624）
  outputs: [{ name: 'OnRemove', kind: 'event' }],
  touch: (e, other) => {
    if (!passesTriggerFilters(e, other)) return;
    if (other === e.runtime.getPlayer()) e.runtime.host.removePlayer?.();
    else if (other.classname === 'player') other.set('health', 0);
    else other.remove();
  },
};

export const TriggerGravityClass: EntityClass = {
  name: 'trigger_gravity',
  base: 'trigger',
  touch: (e, other) => {
    if (other !== e.runtime.getPlayer()) return;
    const g = e.getNumber('gravity', 1);
    e.runtime.host.setPlayerBaseVelocity?.(null);
    e.runtime.host.log?.(`gravity=${g}`);
    e.set('__gravityApplied', g);
    // 宿主可通过 `setPlayerGravity` 覆盖；缺省时只记录状态。
    e.runtime.host.setPlayerGravity?.(g);
  },
};

export const TriggerImpactClass: EntityClass = {
  name: 'trigger_impact',
  base: 'trigger',
  keyfields: [
    { name: 'Magnitude', type: 'float', defaultValue: 0 },
    { name: 'Noise', type: 'float', defaultValue: 0 },
    { name: 'Viewkick', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    { name: 'SetMagnitude', type: FIELD_FLOAT, key: 'magnitude' },
    input('Impact', FIELD_VOID, (e, d) => {
      const dir = pushDirToYup(e.angles);
      const mag = e.getNumber('magnitude', 0);
      fireValue(e, 'ImpactForce', [dir[0] * mag, dir[1] * mag, dir[2] * mag], d.activator as Entity | null);
      if (e.runtime.host.addPlayerVelocity) {
        e.runtime.host.addPlayerVelocity([dir[0] * mag, dir[1] * mag, dir[2] * mag]);
      }
      const on = (self: Entity): void => {
        self.disabled = true;
        self.triggerSolidFlag = false;
      };
      e.disabled = false;
      e.triggerSolidFlag = true;
      e.setThink(on, 0.1);
    }),
  ],
  outputs: [{ name: 'ImpactForce', kind: 'vector' }],
  spawn: (e) => {
    e.disabled = true;
    e.triggerSolidFlag = false;
  },
};

/** 只带通用 touch 输出的 trigger：SDK 里它们各有专门行为，这里至少保证 I/O 连接不丢。 */
const PLAIN_TRIGGERS = [
  'trigger_changelevel',
  'trigger_autosave',
  'trigger_togglesave',
  'trigger_playermovement',
  'trigger_proximity',
  'trigger_look',
  'trigger_cdaudio',
  'trigger_waterydeath',
  'trigger_vphysics_motion',
  'trigger_apply_impulse',
  'trigger_serverragdoll',
  'trigger_soundscape',
  'trigger_tracktrain',
];

export function registerTriggerClasses(): void {
  registerClass(TriggerMultipleClass);
  registerClass(TriggerOnceClass);
  registerClass(TriggerHurtClass);
  registerClass(TriggerTeleportClass);
  registerClass(TriggerTeleportRelativeClass);
  registerClass(TriggerTeleportRandomClass);
  registerClass(TriggerPushClass);
  registerClass(TriggerRemoveClass);
  registerClass(TriggerGravityClass);
  registerClass(TriggerImpactClass);

  for (const name of PLAIN_TRIGGERS) {
    registerClass({ name, base: 'trigger', brush: true });
  }
  // `trigger` 本身由 base.ts 注册为 BaseTriggerClass（LINK_ENTITY_TO_CLASS(trigger, CBaseTrigger)）。
}
