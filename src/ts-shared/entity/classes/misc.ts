/** 地图脚本最常用的「输出目标」实体族。对照 Source SDK 2013： */
import type { Entity, EntityClass } from '../base-entity.js';
import { brushIntersectsAabb } from '../brush-intersection.js';
import { FIELD_INTEGER, FIELD_FLOAT, FIELD_STRING, FIELD_VOID } from '../variant.js';
import { bspYawToCsYaw } from '../../phys/angles.js';
import { fire, fireValue, input } from './common.js';
import { registerClass } from './registry.js';
import { type Color32, type Vec3 } from '../types.js';

const DEG2RAD = Math.PI / 180;

/** `CGameText::Display`（maprules.cpp:313-345）。 */
function displayGameText(entity: Entity, activator: Entity | null): void {
  const host = entity.runtime.host;
  if (!host.showGameText) return;
  const color = entity.getString('color', '');
  const nums = (color.match(/\d+/g) ?? []).map((n) => Number.parseInt(n, 10));
  host.showGameText(entity.getString('message', '') || entity.getRaw('message') || '', {
    channel: entity.getNumber('channel', 0),
    x: entity.getNumber('x', -1),
    y: entity.getNumber('y', -1),
    effect: entity.getNumber('effect', 0),
    fadein: entity.getNumber('fadein', 0),
    fadeout: entity.getNumber('fadeout', 0),
    holdtime: entity.getNumber('holdtime', 0),
    fxtime: entity.getNumber('fxtime', 0),
    r1: nums[0] ?? 255,
    g1: nums[1] ?? 255,
    b1: nums[2] ?? 255,
    a1: nums[3] ?? 255,
    activator: activator?.targetname ?? '',
  });
}

export const GameTextClass: EntityClass = {
  name: 'game_text',
  base: 'point',
  keyfields: [
    { name: 'message', type: 'string', defaultValue: '' },
    { name: 'channel', type: 'int', defaultValue: 0 },
    { name: 'x', type: 'float', defaultValue: -1 },
    { name: 'y', type: 'float', defaultValue: -1 },
    { name: 'effect', type: 'int', defaultValue: 0 },
    { name: 'fadein', type: 'float', defaultValue: 0 },
    { name: 'fadeout', type: 'float', defaultValue: 0 },
    { name: 'holdtime', type: 'float', defaultValue: 0 },
    { name: 'fxtime', type: 'float', defaultValue: 0 },
    // CGameText::KeyValue 把 color 解析进 hudtextparms_t；这里保留原文，Display 时解析。
    { name: 'color', type: 'string', defaultValue: '' },
    { name: 'color2', type: 'string', defaultValue: '' },
  ],
  inputs: [
    input('Display', FIELD_VOID, (e, d) => displayGameText(e, d.activator as Entity | null)),
  ],
};

/** `EnvFade.cpp:55-60` 的 spawnflags 与 `screenfade.h` 的 FFADE_* 位。 */
const SF_FADE_IN = 0x0001;
const SF_FADE_MODULATE = 0x0002;
const SF_FADE_ONLYONE = 0x0004;
const SF_FADE_STAYOUT = 0x0008;
const FFADE_IN = 0x0001;
const FFADE_OUT = 0x0002;
const FFADE_MODULATE = 0x0004;
const FFADE_STAYOUT = 0x0008;
const FFADE_PURGE = 0x0010;

export const EnvFadeClass: EntityClass = {
  name: 'env_fade',
  base: 'point',
  spawnFlags: {
    FADE_IN: SF_FADE_IN,
    FADE_MODULATE: SF_FADE_MODULATE,
    FADE_ONLYONE: SF_FADE_ONLYONE,
    FADE_STAYOUT: SF_FADE_STAYOUT,
  },
  keyfields: [
    { name: 'duration', type: 'float', defaultValue: 0 },
    { name: 'holdtime', type: 'float', defaultValue: 0 },
    { name: 'ReverseFadeDuration', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    input('Fade', FIELD_VOID, (e, d) => {
      let flags = e.hasSpawnFlags(SF_FADE_IN) ? FFADE_IN : FFADE_OUT;
      if (e.hasSpawnFlags(SF_FADE_MODULATE)) flags |= FFADE_MODULATE;
      if (e.hasSpawnFlags(SF_FADE_STAYOUT)) flags |= FFADE_STAYOUT;
      // ONLYONE 只对 activator 淡入淡出；否则全员并带 FFADE_PURGE（EnvFade.cpp:86-99）。
      if (!e.hasSpawnFlags(SF_FADE_ONLYONE)) flags |= FFADE_PURGE;
      const c = e.get<Color32>('rendercolor') ?? { r: 0, g: 0, b: 0, a: 255 };
      const alpha = e.getNumber('renderamt', 255);
      e.runtime.host.fadeScreen?.(
        { r: c.r, g: c.g, b: c.b, a: alpha },
        e.getNumber('duration', 0),
        e.getNumber('holdtime', 0),
        flags,
      );
      e.fire('OnBeginFade', d.activator, e);
    }),
    input('FadeReverse', FIELD_VOID, (e, d) => {
      // 反向淡入淡出：与普通 Fade 方向相反，持续时间用 ReverseFadeDuration。
      let flags = e.hasSpawnFlags(SF_FADE_IN) ? FFADE_OUT : FFADE_IN;
      if (e.hasSpawnFlags(SF_FADE_MODULATE)) flags |= FFADE_MODULATE;
      if (e.hasSpawnFlags(SF_FADE_STAYOUT)) flags |= FFADE_STAYOUT;
      if (!e.hasSpawnFlags(SF_FADE_ONLYONE)) flags |= FFADE_PURGE;
      const c = e.get<Color32>('rendercolor') ?? { r: 0, g: 0, b: 0, a: 255 };
      const alpha = e.getNumber('renderamt', 255);
      const reverseDuration = e.getNumber('reversefadeduration', 0);
      e.runtime.host.fadeScreen?.(
        { r: c.r, g: c.g, b: c.b, a: alpha },
        reverseDuration > 0 ? reverseDuration : e.getNumber('duration', 0),
        e.getNumber('holdtime', 0),
        flags,
      );
      e.fire('OnBeginFade', d.activator, e);
    }),
  ],
  outputs: [{ name: 'OnBeginFade', kind: 'event' }],
};

/** `CPointServerCommand` / `CPointClientCommand`（client.cpp:630-680）。 */
export const PointServerCommandClass: EntityClass = {
  name: 'point_servercommand',
  base: 'point',
  inputs: [
    { name: 'Command', type: FIELD_STRING, handler: (e, d) => e.runtime.host.runServerCommand?.(d.value.string()) },
  ],
};
export const PointClientCommandClass: EntityClass = {
  name: 'point_clientcommand',
  base: 'point',
  inputs: [
    { name: 'Command', type: FIELD_STRING, handler: (e, d) => e.runtime.host.runClientCommand?.(d.value.string()) },
  ],
};

/** `CAmbientGeneric`（sound.cpp:209-250）；宿主只负责播放/停止，音量/音调作为状态保留。 */
export const AmbientGenericClass: EntityClass = {
  name: 'ambient_generic',
  base: 'point',
  keyfields: [
    { name: 'message', type: 'string', defaultValue: '' },
    { name: 'radius', type: 'float', defaultValue: 0 },
    { name: 'SourceEntityName', type: 'string', defaultValue: '' },
    { name: 'volume', type: 'float', defaultValue: 1 },
    { name: 'pitch', type: 'float', defaultValue: 100 },
  ],
  inputs: [
    input('PlaySound', FIELD_VOID, (e) => {
      e.set('playing', true);
      e.runtime.host.playSound?.(e.getString('message', ''), e.index);
    }),
    input('StopSound', FIELD_VOID, (e) => {
      e.set('playing', false);
      e.runtime.host.stopSound?.(e.getString('message', ''), e.index);
    }),
    input('ToggleSound', FIELD_VOID, (e) => {
      const on = !e.getBool('playing', false);
      e.set('playing', on);
      const name = e.getString('message', '');
      if (on) e.runtime.host.playSound?.(name, e.index);
      else e.runtime.host.stopSound?.(name, e.index);
    }),
    { name: 'Pitch', type: FIELD_FLOAT, key: 'pitch' },
    { name: 'Volume', type: FIELD_FLOAT, key: 'volume' },
    { name: 'FadeIn', type: FIELD_FLOAT, handler: (e, d) => e.set('fadeIn', d.value.float()) },
    { name: 'FadeOut', type: FIELD_FLOAT, handler: (e, d) => e.set('fadeOut', d.value.float()) },
  ],
};

/** 纯点实体：没有 I/O，但必须进全局实体表，`trigger_teleport.target` / `landmark` 靠它们的 origin。 */
const POINT_TARGETS = [
  'info_target', 'info_teleport_destination', 'info_landmark', 'info_null',
  'info_player_start', 'info_player_deathmatch', 'info_player_terrorist',
  'info_player_counterterrorist', 'info_node', 'info_node_hint',
  'info_map_parameters', 'info_lighting',
  'worldspawn', 'env_sky', 'sky_camera', 'env_sun',
  'point_viewcontrol', 'point_posecontroller', 'point_energy_ball',
];

/** 有 I/O 但宿主不做表现/AI 的实体：保留基类行为，保证连接链不断。 */
const PLAIN_MISC = [
  'env_shake', 'env_spark', 'env_smokestack', 'env_rockettrail',
  'env_message', 'env_hudhint', 'env_instructor_hint',
  'env_texturetoggle', 'env_projectedtexture', 'env_lightglow',
  'logic_choreographed_scene', 'logic_scene_list_manager',
  'game_player_equip', 'game_player_hurt',
  'game_score',
  'point_give_ammo',
  'func_precipitation_blocker', 'math_colorblind',
];

/** `game_round_win`：触发后通过宿主结束当前回合进入重开延时。 */
export const GameRoundWinClass: EntityClass = {
  name: 'game_round_win',
  base: 'point',
  keyfields: [
    { name: 'TeamNum', type: 'int', defaultValue: 0 },
    { name: 'force_map_reset', type: 'bool', defaultValue: true },
  ],
  inputs: [
    input('RoundWin', FIELD_VOID, (e, d) => {
      fire(e, 'OnRoundWin', d.activator as Entity | null);
      e.runtime.host.endRound?.();
    }),
    { name: 'SetTeam', type: FIELD_FLOAT, key: 'teamnum' },
  ],
  outputs: [{ name: 'OnRoundWin', kind: 'event' }],
};

/** `game_end`：触发后结束当前回合。 */
export const GameEndClass: EntityClass = {
  name: 'game_end',
  base: 'point',
  inputs: [
    input('EndGame', FIELD_VOID, (e) => e.runtime.host.endRound?.()),
  ],
};

/** `point_hurt`：对玩家与范围内测试人物结算；设 `DamageTarget` 时忽略半径。*/
function applyPointHurt(entity: Entity, activator: Entity | null): void {
  const player = entity.runtime.getPlayer();
  const rawDamage = entity.getNumber('damage', 0);
  const effectiveDamage = (rawDamage <= 0 ? 2 : rawDamage) * 0.5;
  const damageType = entity.getNumber('damagetype', 0);
  const targetName = (entity.getString('damagetarget', '') || entity.getRaw('damagetarget') || '').trim();
  const rawRadius = entity.getNumber('damageradius', 0);
  const radius = rawRadius <= 0 ? 128 : rawRadius;
  const radiusSq = radius * radius;

  if (player && player.isAlive()) {
    let hit = false;
    if (targetName.length > 0) {
      const lower = targetName.toLowerCase();
      if (lower === '!player') hit = true;
      else if (lower === '!activator') hit = activator === player;
      else hit = player.nameMatches(targetName);
    } else {
      const state = entity.runtime.host.getPlayerState();
      const dx = state.origin[0] - entity.origin[0];
      const dy = state.origin[1] - entity.origin[1];
      const dz = state.origin[2] - entity.origin[2];
      hit = dx * dx + dy * dy + dz * dz <= radiusSq;
    }
    if (hit) entity.runtime.host.damagePlayer(effectiveDamage, damageType);
  }

  for (const actor of entity.runtime.entList?.entities ?? []) {
    if (actor === player || actor.classname !== 'player' || !actor.isAlive()) continue;
    let hit = false;
    if (targetName.length > 0) {
      const lower = targetName.toLowerCase();
      if (lower === '!activator') hit = activator === actor;
      else if (lower !== '!player') hit = actor.nameMatches(targetName);
    } else {
      const dx = actor.origin[0] - entity.origin[0];
      const dy = (actor.origin[1] + 36) - entity.origin[1];
      const dz = actor.origin[2] - entity.origin[2];
      hit = dx * dx + dy * dy + dz * dz <= radiusSq;
    }
    if (hit) {
      actor.set('health', Math.max(0, actor.getNumber('health', 100) - effectiveDamage));
    }
  }
}

function pointHurtTick(entity: Entity): void {
  if (!entity.getBool('hurton', false) || entity.markedForDeletion) return;
  applyPointHurt(entity, entity.get<Entity | null>('__hurtActivator') ?? null);
  const rawDelay = entity.getNumber('damagedelay', 0);
  const delay = rawDelay <= 0 ? 0.1 : rawDelay;
  entity.setThink(pointHurtTick, delay);
}

export const PointHurtClass: EntityClass = {
  name: 'point_hurt',
  base: 'point',
  keyfields: [
    { name: 'Damage', type: 'float', defaultValue: 5 },
    { name: 'DamageRadius', type: 'float', defaultValue: 256 },
    { name: 'DamageDelay', type: 'float', defaultValue: 1 },
    { name: 'DamageType', type: 'int', defaultValue: 0 },
    { name: 'DamageTarget', type: 'string', defaultValue: '' },
  ],
  inputs: [
    input('Hurt', FIELD_VOID, (e, d) => applyPointHurt(e, d.activator as Entity | null)),
    input('TurnOn', FIELD_VOID, (e, d) => {
      e.set('hurton', true);
      e.set('__hurtActivator', d.activator as Entity | null);
      e.setThink(pointHurtTick, 0);
    }),
    input('TurnOff', FIELD_VOID, (e) => {
      e.set('hurton', false);
      e.clearThink();
    }),
    input('Toggle', FIELD_VOID, (e, d) => {
      const on = !e.getBool('hurton', false);
      e.set('hurton', on);
      if (on) {
        e.set('__hurtActivator', d.activator as Entity | null);
        e.setThink(pointHurtTick, 0);
      } else {
        e.clearThink();
      }
    }),
  ],
};

/** `point_teleport` 的 `SF_TELEPORT_TO_SPAWN_POS`：Activate 时改存目标的出生位姿。 */
const SF_TELEPORT_TO_SPAWN_POS = 0x0001;

/**
 * `gEntList.FindEntityByName(NULL, name, self, activator, caller)` 的目标解析。
 * `!player` / `!activator` / `!caller` / `!self` 是过程式名字，不依赖实体表；其余名字交给全局实体表。
 */
function findTeleportTarget(
  rawName: string,
  self: Entity | null,
  activator: Entity | null,
  caller: Entity | null,
  localPlayer: Entity | null,
): Entity | null {
  const name = rawName.trim();
  if (!name) return null;
  const lower = name.toLowerCase();
  if (lower === '!player') return localPlayer;
  if (lower === '!activator') return activator;
  if (lower === '!caller') return caller;
  if (lower === '!self') return self;
  const list = self?.runtime.entList;
  return list ? list.findEntityByName(null, name, self, activator, caller) : null;
}

/** Source `CPointTeleport::EntityMayTeleport`：有 move parent 的目标拒绝传送；项目没有载具战斗角色例外。 */
function hasMoveParent(target: Entity): boolean {
  return target.getString('parentname', '').trim().length > 0;
}

const teleportBaselines = new WeakMap<Entity, Vec3>();

/** 非玩家目标按出生基准发绝对位移（与 brush 位移宿主的基准一致），重复传送不累积漂移。 */
function teleportBaseline(target: Entity): Vec3 {
  let base = teleportBaselines.get(target);
  if (!base) {
    const spawn = target.spawnOrigin;
    base = spawn ? [spawn[0], spawn[1], spawn[2]] : [target.origin[0], target.origin[1], target.origin[2]];
    teleportBaselines.set(target, base);
  }
  return base;
}

/** 保存 `point_teleport` 使用的位姿：origin 为 Y-up 世界坐标，angles 为原始 Source `[pitch, yaw, roll]`。 */
function saveTeleportPose(entity: Entity, origin: readonly number[], angles: readonly number[]): void {
  entity.set('__teleportOrigin', [origin[0], origin[1], origin[2]]);
  entity.set('__teleportAngles', [angles[0], angles[1], angles[2]]);
}

function savedTeleportPose(entity: Entity): { origin: Vec3; angles: Vec3 } {
  const origin = entity.get<Vec3>('__teleportOrigin');
  const angles = entity.get<Vec3>('__teleportAngles');
  return {
    origin: origin && origin.length >= 3
      ? [origin[0], origin[1], origin[2]]
      : [entity.origin[0], entity.origin[1], entity.origin[2]],
    angles: angles && angles.length >= 3
      ? [angles[0], angles[1], angles[2]]
      : [entity.angles[0], entity.angles[1], entity.angles[2]],
  };
}

/**
 * `point_teleport`：把目标实体（或玩家）传送到保存的位姿。
 * 默认保存本点实体的 origin/angles；带 `SF_TELEPORT_TO_SPAWN_POS` 时在 Activate 改存目标的出生位姿。
 * 有 parentname 的目标（`EntityMayTeleport` 拒绝）既不保存也不传送。
 */
export const PointTeleportClass: EntityClass = {
  name: 'point_teleport',
  base: 'point',
  keyfields: [
    { name: 'target', type: 'string', defaultValue: '' },
  ],
  activate: (e) => {
    saveTeleportPose(e, e.origin, e.angles);
    if (!e.hasSpawnFlags(SF_TELEPORT_TO_SPAWN_POS)) return;
    const target = findTeleportTarget(
      e.getString('target', '') || e.getRaw('target') || '',
      null,
      null,
      null,
      e.runtime.getPlayer(),
    );
    if (!target) {
      e.runtime.log(`${e.classname}.Activate: teleport target not found`);
      e.remove();
      return;
    }
    if (hasMoveParent(target)) {
      e.runtime.log(`${e.classname}.Activate: can't teleport parented target ${target.targetname || target.classname}`);
      return;
    }
    if (target.isPlayer()) {
      const state = e.runtime.host.getPlayerState();
      saveTeleportPose(e, state.origin, [state.angles[0], bspYawToCsYaw(state.angles[1]), state.angles[2]]);
    } else {
      saveTeleportPose(e, target.origin, target.angles);
    }
  },
  inputs: [
    input('Teleport', FIELD_VOID, (e, d) => {
      const target = findTeleportTarget(
        e.getString('target', '') || e.getRaw('target') || '',
        e,
        d.activator as Entity | null,
        d.caller as Entity | null,
        e.runtime.getPlayer(),
      );
      if (!target) return;
      if (hasMoveParent(target)) {
        e.runtime.log(`${e.classname}: can't teleport parented target ${target.targetname || target.classname}`);
        return;
      }
      const pose = savedTeleportPose(e);
      const host = e.runtime.host;
      if (target.isPlayer()) {
        host.teleportPlayer(pose.origin, [pose.angles[0], bspYawToCsYaw(pose.angles[1]), pose.angles[2]], null, 'pose');
        return;
      }
      // 非玩家目标：先让宿主按出生基准同步碰撞/渲染（并回写 origin），再回写实体自身的位姿。
      const base = teleportBaseline(target);
      host.setBrushOffset?.(target.index, [
        pose.origin[0] - base[0],
        pose.origin[1] - base[1],
        pose.origin[2] - base[2],
      ]);
      host.setBrushRotation?.(target.index, [
        pose.angles[0] * DEG2RAD,
        pose.angles[1] * DEG2RAD,
        pose.angles[2] * DEG2RAD,
      ]);
      target.origin = [pose.origin[0], pose.origin[1], pose.origin[2]];
      target.angles = [pose.angles[0], pose.angles[1], pose.angles[2]];
    }),
  ],
};

/** `player_speedmod`：`ModifySpeed` 改玩家移速倍率，`spawnflags & 4`（`SF_SPEEDMOD_SUPPRESS_JUMP`）在速率非 1 时禁用跳跃。 */
const PlayerSpeedModClass: EntityClass = {
  name: 'player_speedmod',
  base: 'point',
  inputs: [
    {
      name: 'ModifySpeed',
      type: FIELD_FLOAT,
      handler: (e, d) => {
        const raw = d.value.float();
        const speed = Number.isFinite(raw) && raw > 0 ? raw : 1;
        const suppressJump = (e.spawnflags & 4) !== 0 && Math.abs(speed - 1) > 1e-6;
        e.runtime.host.setPlayerSpeedMod?.(speed, suppressJump);
      },
    },
  ],
};

/** `env_beam`：`SF_BEAM_STARTON` 与光束装配的 `spawnflags & 1` 同口径。 */
const SF_BEAM_STARTON = 0x0001;
export const EnvBeamClass: EntityClass = {
  name: 'env_beam',
  base: 'point',
  spawnFlags: {
    START_ON: SF_BEAM_STARTON,
  },
  inputs: [
    input('Width', FIELD_FLOAT, (e, d) => {
      const width = d.value.float();
      if (Number.isFinite(width) && width >= 0) {
        e.runtime.emit({ kind: 'beam-width', entityIndex: e.index, detail: String(width) });
      }
    }),
    input('TurnOn', FIELD_VOID, (e) => {
      e.set('beamactive', true);
      e.runtime.host.setBeamVisible?.(e.index, true);
    }),
    input('TurnOff', FIELD_VOID, (e) => {
      e.set('beamactive', false);
      e.runtime.host.setBeamVisible?.(e.index, false);
    }),
    input('Toggle', FIELD_VOID, (e) => {
      const on = !e.getBool('beamactive', e.hasSpawnFlags(SF_BEAM_STARTON));
      e.set('beamactive', on);
      e.runtime.host.setBeamVisible?.(e.index, on);
    }),
  ],
};

/** `env_laser` 与 `env_beam` 共用 TurnOn/TurnOff/Toggle；渲染端按实体下标在 `LaserBeams` 中切显隐。 */
export const EnvLaserClass: EntityClass = {
  name: 'env_laser',
  base: 'point',
  spawnFlags: {
    START_ON: SF_BEAM_STARTON,
  },
  inputs: EnvBeamClass.inputs,
};

function spotlightClass(name: string): EntityClass {
  const set = (e: Entity, on: boolean) => {
    e.set('beamactive', on);
    e.runtime.host.setBeamVisible?.(e.index, on);
  };
  return {
    name, base: 'point',
    inputs: [
      ...['LightOn', 'TurnOn'].map(key => input(key, FIELD_VOID, e => set(e, true))),
      ...['LightOff', 'TurnOff'].map(key => input(key, FIELD_VOID, e => set(e, false))),
      input('Toggle', FIELD_VOID, e => set(e, !e.getBool('beamactive', e.hasSpawnFlags(SF_BEAM_STARTON)))),
    ],
  };
}

const GameZonePlayerClass: EntityClass = {
  name: 'game_zone_player',
  base: 'base',
  brush: true,
  inputs: [input('CountPlayersInZone', FIELD_VOID, (zone, data) => {
    // 缺少区域几何时不能把所有玩家误判为区域外。
    if (!zone.volumes.length) return;
    const local = zone.runtime.getPlayer();
    const state = zone.runtime.host.getPlayerState();
    let inside = 0, outside = 0;
    for (const actor of zone.runtime.entList?.entities ?? []) {
      if (!actor.isPlayer() || !actor.isAlive() || actor.markedForDeletion) continue;
      const pos = actor === local ? state.origin : actor.origin;
      const lo = actor === local ? state.hullMins : [-16, 0, -16];
      const hi = actor === local ? state.hullMaxs : [16, 72, 16];
      const mins = pos.map((v, i) => v + lo[i]) as Vec3;
      const maxs = pos.map((v, i) => v + hi[i]) as Vec3;
      const hit = zone.volumes.some(v => brushIntersectsAabb(v, mins, maxs));
      if (hit) inside++;
      else outside++;
      fire(zone, hit ? 'OnPlayerInZone' : 'OnPlayerOutZone', actor);
    }
    fireValue(zone, 'PlayersInCount', inside, data.activator as Entity | null);
    fireValue(zone, 'PlayersOutCount', outside, data.activator as Entity | null);
  })],
  outputs: [
    { name: 'OnPlayerInZone', kind: 'event' }, { name: 'OnPlayerOutZone', kind: 'event' },
    { name: 'PlayersInCount', kind: 'int' }, { name: 'PlayersOutCount', kind: 'int' },
  ],
};

export function registerMiscClasses(): void {
  for (const cls of [
    GameTextClass, EnvFadeClass, PointServerCommandClass,
    PointClientCommandClass, AmbientGenericClass, PlayerSpeedModClass, EnvBeamClass, EnvLaserClass, spotlightClass('point_spotlight'), spotlightClass('beam_spotlight'),
    GameZonePlayerClass, GameRoundWinClass, GameEndClass, PointHurtClass, PointTeleportClass,
  ]) registerClass(cls);
  for (const name of POINT_TARGETS) registerClass({ name, base: 'point' });
  for (const name of PLAIN_MISC) registerClass({ name, base: 'point' });
  // 生命值由玩法层同步，和 AddOutput health 共用无敌与死亡判定。
  registerClass({ name: 'player', base: 'base', inputs: [
    input('SetHealth', FIELD_INTEGER, (player, data) => player.set('health', Math.max(0, data.value.int()))),
  ] });
}

/** 玩家 `+use` 的引擎路径是 `CBaseEntity::Use(...)`，不经过 AcceptInput 的 `Use` 输入 （后者只是把 outputID 当 USE_TYPE 转发到这里）。 */
export function invokeUse(entity: Entity, activator: Entity | null, caller: Entity | null, useType = 0): void {
  entity.use(activator, caller, useType);
}
