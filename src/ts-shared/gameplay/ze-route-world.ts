/**
 * ZE 运行期世界快照：扫描传送触发器、当前目标落点与动态碰撞实体。
 * 快照只依赖实体当前可见状态（启用态、运行期字段改动后的 target/origin、门/移动 brush 的位移与状态），
 * revision 汇总会影响路线规划的字段，供上层缓存做失效判断。纯逻辑，不依赖 DOM/Three/WASM。
 */

import type {
  ZeBoxVolume,
  ZeRouteEntity,
  ZeVec3,
  ZeWorldPortal,
  ZeWorldSnapshot,
} from './ze-route-types.js';

const TELEPORT_PREFIX = 'trigger_teleport';
/** 传送触发器缺少 brush volumes 时，用 origin 为中心的 24 HU 小盒作为入口范围。 */
const FALLBACK_ENTRY_HALF_EXTENT = 12;

/** 会改变碰撞体位置/可碰撞状态的动态实体类前缀（func_door 同时覆盖 func_door_rotating）。 */
const DYNAMIC_COLLISION_PREFIXES = [
  'func_door',
  'func_movelinear',
  'func_brush',
  'func_breakable',
  'func_physbox',
  'func_tracktrain',
  'func_wall_toggle',
] as const;

/**
 * 按实体类别取会影响碰撞的运行期状态字段：门/线性移动的进度与状态机、brush 开关、破坏与物理运动开关。
 * 位移类变化也会落在 origin/angles/volumes 上（轨道车即只靠 origin）；这里补齐原地状态切换与隐藏近似。
 */
function dynamicStateKeys(cls: string): readonly string[] {
  if (cls.startsWith('func_door')) return ['doorProgress', 'rotDoorProgress', 'toggleState'];
  if (cls.startsWith('func_movelinear')) return ['moveLinearProgress', 'moveLinearGoal', 'toggleState'];
  if (cls.startsWith('func_brush')) return ['brushOn'];
  if (cls.startsWith('func_wall_toggle')) return ['brushOn'];
  if (cls.startsWith('func_breakable')) return ['broken'];
  if (cls.startsWith('func_physbox')) return ['broken', 'motionEnabled', 'gravityEnabled'];
  return [];
}

const TEAM_TERRORIST = 2;
const TEAM_COUNTER_TERRORIST = 3;

interface TeamAccess {
  readonly allowT: boolean;
  readonly allowCt: boolean;
  readonly teamConfidence: 'explicit' | 'unknown';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function lowerClass(entity: ZeRouteEntity): string {
  return text(entity.classname).toLowerCase();
}

function readRaw(entity: ZeRouteEntity, key: string): string | undefined {
  try {
    const value = entity.getRaw(key);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 运行期字段优先（AddOutput 等输入只改字段、不改原始键值）；没有该字段时退回地图原始键。 */
function fieldText(entity: ZeRouteEntity, key: string): string {
  try {
    if (typeof entity.get === 'function') {
      const value = entity.get(key);
      if (typeof value === 'string') return value.trim();
    }
  } catch {
    /* 退回原始键值 */
  }
  return text(readRaw(entity, key));
}

/** 读取运行期数值：字段（含 AddOutput/SetTeam 改写）优先于 getNumber 再退到原始键。 */
function fieldNumber(entity: ZeRouteEntity, key: string): number | null {
  try {
    if (typeof entity.get === 'function') {
      const value = entity.get(key);
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  } catch {
    /* 退回 getNumber/原始键值 */
  }
  try {
    if (typeof entity.getNumber === 'function') {
      const value = entity.getNumber(key, Number.NaN);
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  } catch {
    /* 退回原始键值 */
  }
  const rawText = text(readRaw(entity, key));
  if (rawText !== '') {
    const parsed = Number(rawText);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function finiteVec(pos: readonly number[] | null | undefined): ZeVec3 | null {
  if (!pos || pos.length < 3) return null;
  const x = Number(pos[0]);
  const y = Number(pos[1]);
  const z = Number(pos[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

/** 地图名判断：去目录与 .bsp 后缀，按 `ze` 词元识别 ZE，排除 surf 词元。 */
export function isZeMapName(mapName: string): boolean {
  const name = text(mapName).toLowerCase().replace(/\\/g, '/').split('/').pop()?.replace(/\.bsp$/i, '') ?? '';
  return /(?:^|[_-])ze(?:[_-]|$)/.test(name) && !/(?:^|[_-])surf(?:[_-]|$)/.test(name);
}

/** 仅识别常见阵营过滤器名称（filter_T/filter_zm/filter_human 等），作为无显式 team filter 时的弱提示。 */
function weakTeamFromFilterName(name: string): 't' | 'ct' | null {
  const lower = name.trim().toLowerCase();
  if (!lower) return null;
  const t = /^(?:filter[_-]?)?(?:zombie|zombies|zm|t|terror|terrorists?)(?:[_-]|\d|$)/.test(lower);
  const ct = /^(?:filter[_-]?)?(?:human|humans|ct|counter-?terror(?:ists?)?|survivors?)(?:[_-]|\d|$)/.test(lower);
  if (t && !ct) return 't';
  if (ct && !t) return 'ct';
  return null;
}

/**
 * 阵营可用性：
 * - 解析到 filter_activator_team 且 filterteam/teamnum 有有效队伍（2=T、3=CT，其余显式队伍两者皆否）优先；
 * - 无 filter 或无法判定时两者皆可用、confidence=unknown（不因名称缺少 token 丢弃边）；
 * - 常见 filter 名称只做弱回退，confidence 仍为 unknown。
 */
function classifyTeamAccess(
  filterName: string,
  aliveByName: ReadonlyMap<string, ZeRouteEntity>,
): TeamAccess {
  const unknown: TeamAccess = { allowT: true, allowCt: true, teamConfidence: 'unknown' };
  if (!filterName) return unknown;

  const filter = aliveByName.get(filterName.toLowerCase());
  if (filter && lowerClass(filter) === 'filter_activator_team') {
    const filterTeam = fieldNumber(filter, 'filterteam');
    const teamNum = fieldNumber(filter, 'teamnum');
    let team: number | null = null;
    if (filterTeam !== null && filterTeam >= 1) team = filterTeam;
    else if (teamNum !== null && teamNum >= 1) team = teamNum;
    if (team !== null) {
      return {
        allowT: team === TEAM_TERRORIST,
        allowCt: team === TEAM_COUNTER_TERRORIST,
        teamConfidence: 'explicit',
      };
    }
  }

  const weak = weakTeamFromFilterName(filterName);
  if (weak === 't') return { allowT: true, allowCt: false, teamConfidence: 'unknown' };
  if (weak === 'ct') return { allowT: false, allowCt: true, teamConfidence: 'unknown' };
  return unknown;
}

function entryBoxesOf(entity: ZeRouteEntity, origin: ZeVec3): ZeBoxVolume[] {
  const boxes: ZeBoxVolume[] = [];
  const volumes = Array.isArray(entity.volumes) ? entity.volumes : [];
  for (const volume of volumes) {
    const mins = finiteVec(volume?.mins);
    const maxs = finiteVec(volume?.maxs);
    if (!mins || !maxs) continue;
    boxes.push({ mins, maxs });
  }
  if (boxes.length > 0) return boxes;
  const half = FALLBACK_ENTRY_HALF_EXTENT;
  return [{
    mins: [origin[0] - half, origin[1] - half, origin[2] - half],
    maxs: [origin[0] + half, origin[1] + half, origin[2] + half],
  }];
}

/** RTV 投票或 Boss 战/回环传送：不作为常规路线边。rtv 按词元匹配避免误伤普通名称中的连续字母，boss 按子串匹配。 */
function isSpecialName(name: string): boolean {
  if (!name) return false;
  const tokenized = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (/(?:^|[^a-z])rtv(?:[^a-z]|$)/.test(tokenized)) return true;
  return tokenized.includes('boss');
}

function isDynamicCollisionClass(cls: string): boolean {
  return DYNAMIC_COLLISION_PREFIXES.some((prefix) => cls.startsWith(prefix));
}

function runtimeValue(entity: ZeRouteEntity, key: string): unknown {
  try {
    if (typeof entity.get === 'function') {
      const value = entity.get(key);
      if (value !== undefined) return value;
    }
  } catch {
    /* 退回原始键值 */
  }
  return readRaw(entity, key);
}

function numberToken(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (value === Number.POSITIVE_INFINITY) return 'inf';
  if (value === Number.NEGATIVE_INFINITY) return '-inf';
  return value === 0 ? '0' : String(value);
}

function vecToken(vec: readonly number[] | null): string {
  if (!vec) return '-';
  return `${numberToken(vec[0])},${numberToken(vec[1])},${numberToken(vec[2])}`;
}

function boxesToken(boxes: readonly ZeBoxVolume[]): string {
  return boxes.map((box) => `${vecToken(box.mins)};${vecToken(box.maxs)}`).join('/');
}

function stateToken(value: unknown): string {
  if (value === undefined) return '-';
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return numberToken(value);
  if (typeof value === 'string') return JSON.stringify(value.trim());
  if (typeof value === 'object') {
    const idx = (value as { index?: unknown }).index;
    if (typeof idx === 'number' && Number.isFinite(idx)) return `#${idx}`;
    const vec = finiteVec(value as readonly number[]);
    if (vec) return vecToken(vec);
  }
  return '-';
}

function anglesToken(entity: ZeRouteEntity): string {
  const angles = finiteVec((entity as { readonly angles?: readonly number[] }).angles);
  if (angles) return vecToken(angles);
  const raw = text(readRaw(entity, 'angles'));
  return raw ? JSON.stringify(raw) : '-';
}

/** FNV-1a 双通道 64 位散列：跨平台确定、无依赖、输出 16 位十六进制。 */
function hashRevision(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h1 ^= h1 >>> 15;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  h1 = Math.imul(h1 ^ (h2 >>> 16), 0x85ebca6b);
  h2 = Math.imul(h2 ^ (h1 >>> 13), 0xc2b2ae35);
  h1 ^= h2 >>> 16;
  h2 ^= h1 >>> 16;
  const a = (h1 >>> 0).toString(16).padStart(8, '0');
  const b = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${a}${b}`;
}

function canonicalRevision(
  mapName: string,
  portals: readonly ZeWorldPortal[],
  portalFilterNames: readonly string[],
  dynamic: readonly ZeRouteEntity[],
): string {
  const lines: string[] = ['ze-world/1', `map:${JSON.stringify(mapName)}`];
  for (let i = 0; i < portals.length; i++) {
    const portal = portals[i];
    lines.push([
      'p',
      String(portal.triggerIndex),
      portal.enabled ? '1' : '0',
      portal.allowT ? '1' : '0',
      portal.allowCt ? '1' : '0',
      portal.teamConfidence,
      portal.special ? '1' : '0',
      JSON.stringify(portalFilterNames[i] ?? ''),
      JSON.stringify(portal.triggerName),
      JSON.stringify(portal.targetName),
      portal.destinationIndex === null ? '-' : String(portal.destinationIndex),
      JSON.stringify(portal.destinationName),
      vecToken(portal.destinationPos),
      vecToken(portal.origin),
      boxesToken(portal.entryBoxes),
    ].join('|'));
  }
  for (const entity of dynamic) {
    const states = dynamicStateKeys(lowerClass(entity)).map(
      (key) => `${key.toLowerCase()}=${stateToken(runtimeValue(entity, key))}`,
    ).join(',');
    lines.push([
      'd',
      String(entity.index),
      lowerClass(entity),
      vecToken(finiteVec(entity.origin)),
      anglesToken(entity),
      entity.disabled ? '1' : '0',
      entity.markedForDeletion ? '1' : '0',
      states,
    ].join('|'));
  }
  return lines.join('\n');
}

function mapLooksZe(portals: readonly ZeWorldPortal[]): boolean {
  let hasT = false;
  let hasCt = false;
  for (const portal of portals) {
    if (portal.allowT && !portal.allowCt) hasT = true;
    else if (portal.allowCt && !portal.allowT) hasCt = true;
    if (hasT && hasCt) return true;
  }
  return false;
}

/**
 * 扫描当前实体表得到 ZE 世界快照：
 * - 传送候选只含未删除的 trigger_teleport*，enabled 为当前运行期启用态；
 * - 目标按当前 target 名称（运行期字段优先）匹配任意类别的命名实体，要求 origin 有限，取首个存活者；
 * - tSpawns/ctSpawns 保持实体顺序；
 * - revision 覆盖地图名、全部 portal 字段与动态碰撞实体状态，稳态重复扫描结果一致。
 */
export function scanZeWorld(
  entities: readonly ZeRouteEntity[],
  mapName: string,
): ZeWorldSnapshot {
  const tSpawns: ZeVec3[] = [];
  const ctSpawns: ZeVec3[] = [];
  const triggers: ZeRouteEntity[] = [];
  const dynamic: ZeRouteEntity[] = [];
  const aliveByName = new Map<string, ZeRouteEntity>();
  const destinationByName = new Map<string, ZeRouteEntity>();

  for (const entity of entities) {
    if (!entity || typeof entity.classname !== 'string') continue;
    const cls = lowerClass(entity);
    const name = text(entity.targetname).toLowerCase();
    const deleted = !!entity.markedForDeletion;

    if (!deleted && name) {
      if (!aliveByName.has(name)) aliveByName.set(name, entity);
      if (!destinationByName.has(name)) {
        const origin = finiteVec(entity.origin);
        if (origin) destinationByName.set(name, entity);
      }
    }

    if (!deleted) {
      if (cls === 'info_player_terrorist') {
        const origin = finiteVec(entity.origin);
        if (origin) tSpawns.push(origin);
      } else if (cls === 'info_player_counterterrorist') {
        const origin = finiteVec(entity.origin);
        if (origin) ctSpawns.push(origin);
      } else if (cls.startsWith(TELEPORT_PREFIX)) {
        triggers.push(entity);
      }
    }

    if (isDynamicCollisionClass(cls)) dynamic.push(entity);
  }

  const portals: ZeWorldPortal[] = [];
  const portalFilterNames: string[] = [];
  for (const trigger of triggers) {
    const triggerName = text(trigger.targetname);
    const targetName = fieldText(trigger, 'target');
    const filterName = fieldText(trigger, 'filtername');
    const team = classifyTeamAccess(filterName, aliveByName);
    portalFilterNames.push(filterName);
    const destination = targetName ? destinationByName.get(targetName.toLowerCase()) : undefined;
    const destinationPos = destination ? finiteVec(destination.origin) : null;
    const origin = finiteVec(trigger.origin) ?? ([0, 0, 0] as ZeVec3);
    const destinationName = destination ? text(destination.targetname) : targetName;
    portals.push({
      triggerIndex: trigger.index,
      triggerName,
      allowT: team.allowT,
      allowCt: team.allowCt,
      teamConfidence: team.teamConfidence,
      enabled: !trigger.disabled && !trigger.markedForDeletion && trigger.triggerSolidFlag !== false,
      special: isSpecialName(triggerName) || isSpecialName(targetName) || isSpecialName(destinationName),
      targetName,
      destinationIndex: destination ? destination.index : null,
      destinationName,
      destinationPos: destinationPos ? [destinationPos[0], destinationPos[1], destinationPos[2]] : null,
      entryBoxes: entryBoxesOf(trigger, origin),
      origin,
    });
  }

  const named = text(mapName);
  const isZe = named ? isZeMapName(mapName) : mapLooksZe(portals);
  const revision = hashRevision(canonicalRevision(mapName, portals, portalFilterNames, dynamic));
  return { mapName, isZe, revision, tSpawns, ctSpawns, portals };
}
