/** 地图区域识别与解析：支持原生 Surf/Momentum FGD 键值、targetname 规则、作者命名 Bonus 配对与老图落点回退。 */
import { bspYawToCsYaw } from '../phys/angles.js';

/** 区域类型：主线起终/分关/检查点、Bonus 起终/检查点、功能区（自动连跳/禁跳/禁连跳）。 */
export type ZoneKind =
  | 'start'
  | 'end'
  | 'stage'
  | 'stage_end'
  | 'checkpoint'
  | 'bonus_start'
  | 'bonus_end'
  | 'bonus_cp'
  | 'autohop'
  | 'nojump'
  | 'nobhop';

/** 世界空间 AABB 体积（Y-up，HU）。 */
export interface ZoneVolume {
  min: [number, number, number];
  max: [number, number, number];
}

/** 区域绑定的传送落点（Y-up，HU + CS yaw 度）。 */
export interface ZoneDestination {
  name: string;
  pos: [number, number, number];
  yawDeg: number;
}

/** 解析后的单个地图区域（同名同语义的多个 trigger_multiple 会合并进 volumes）。 */
export interface MapZone {
  id: string;
  kind: ZoneKind;
  /** 赛道编号：0 = 主线，>= 1 = Bonus。 */
  track: number;
  /** 关号 / CP 号 / Bonus 原始编号。 */
  index: number;
  label: string;
  targetname: string;
  entityIndex: number;
  volumes: ZoneVolume[];
  speedLimit?: number;
  startOnJump?: boolean;
  restartDest?: string;
  lookAngles?: [number, number, number];
  dest?: ZoneDestination;
}

/** Bonus 赛道汇总。 */
export interface BonusTrackInfo {
  track: number;
  key: string;
  name: string;
  startZone?: MapZone;
  endZone?: MapZone;
  checkpoints: MapZone[];
  dest?: ZoneDestination;
}

/** 快捷传送目标（主线起点 / 关卡 / Bonus）。 */
export interface ZoneJumpTarget {
  id: string;
  label: string;
  kind: 'main' | 'stage' | 'bonus';
  track: number;
  index: number;
  pos: [number, number, number];
  yawDeg: number;
}

/** 整张地图的区域识别结果。 */
export interface MapZoneLayout {
  source: 'fgd' | 'trigger_multiple' | 'destinations' | 'none';
  mapType: 'staged' | 'linear' | 'unknown';
  zones: MapZone[];
  timingZones: MapZone[];
  functionalZones: MapZone[];
  mainStart?: MapZone;
  mainEnd?: MapZone;
  stages: MapZone[];
  stageEnds: Record<number, MapZone>;
  checkpoints: MapZone[];
  bonuses: BonusTrackInfo[];
  jumpTargets: ZoneJumpTarget[];
  entityIndices: ReadonlySet<number>;
}

/** 最小实体输入面（兼容 EntitySystem 与离线 BSP 测试）。 */
export interface ZoneEntityLike {
  index: number;
  classname: string;
  targetname: string;
  volumes: readonly { mins: readonly [number, number, number]; maxs: readonly [number, number, number] }[];
  getRaw(key: string): string | undefined;
}

/** 最小传送落点输入面（Y-up，yaw 为 CS 口径度）。 */
export interface ZoneDestLike {
  /** 对应 BSP 实体编号（`teleportJson` 最新契约带 `index`；旧夹具缺省时不参与运行期同步）。 */
  index?: number;
  targetname: string;
  origin: { x: number; y: number; z: number };
  yaw: number;
}

interface RawTeleportJson {
  teleports?: Array<{
    index?: number;
    targetname?: string;
    origin?: [number, number, number];
    angles?: [number, number, number];
  }>;
  triggers?: Array<{ index?: number }>;
}

/** 从 `teleportJson` 解析落点表（Y-up，angles[1] 经 `bspYawToCsYaw` 换算）。 */
export function parseDestinationsFromTeleportJson(teleportJson?: string | null): ZoneDestLike[] {
  if (!teleportJson) return [];
  try {
    const data = JSON.parse(teleportJson) as RawTeleportJson;
    if (!Array.isArray(data.teleports)) return [];
    const out: ZoneDestLike[] = [];
    for (const d of data.teleports) {
      if (!d || typeof d.targetname !== 'string' || !Array.isArray(d.origin) || d.origin.length < 3) continue;
      const yawRaw = Array.isArray(d.angles) && typeof d.angles[1] === 'number' ? d.angles[1] : 0;
      const dest: ZoneDestLike = {
        targetname: d.targetname,
        origin: { x: d.origin[0], y: d.origin[1], z: d.origin[2] },
        yaw: bspYawToCsYaw(yawRaw),
      };
      if (typeof d.index === 'number' && Number.isFinite(d.index) && d.index >= 0) dest.index = d.index;
      out.push(dest);
    }
    return out;
  } catch {
    return [];
  }
}

/** 从 `teleportJson` 解析传送触发器实体编号（按原顺序去重；运行期按编号同步启停/目标/landmark）。 */
export function parseTeleportTriggerIndicesFromJson(teleportJson?: string | null): number[] {
  if (!teleportJson) return [];
  try {
    const data = JSON.parse(teleportJson) as RawTeleportJson;
    if (!Array.isArray(data.triggers)) return [];
    const seen = new Set<number>();
    const out: number[] = [];
    for (const t of data.triggers) {
      if (!t || typeof t.index !== 'number' || !Number.isFinite(t.index) || t.index < 0) continue;
      if (seen.has(t.index)) continue;
      seen.add(t.index);
      out.push(t.index);
    }
    return out;
  } catch {
    return [];
  }
}

/** 判定 AABB 是否与任一区域体积相交（零分配热路径）。 */
export function isAabbIntersectingVolumes(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  volumes: readonly ZoneVolume[],
): boolean {
  for (let i = 0; i < volumes.length; i++) {
    const v = volumes[i];
    if (
      maxX >= v.min[0] && minX <= v.max[0] &&
      maxY >= v.min[1] && minY <= v.max[1] &&
      maxZ >= v.min[2] && minZ <= v.max[2]
    ) {
      return true;
    }
  }
  return false;
}

/** 功能区判定。 */
function classifyFunctionalKind(targetname: string): 'nojump' | 'nobhop' | 'autohop' | null {
  if (/no[_\s-]?jump/i.test(targetname)) return 'nojump';
  if (/no[_\s-]?b?hop/i.test(targetname)) return 'nobhop';
  if (
    /(?:auto[_\s-]?b?hop|enable_autobunnyhop|stripper_auto_bhop|bhop[_\s-]?zone|bhopzone|bhop_platform|(?:^|[_\s-])(?:s\d+|b\d+)_bhop$|^autohop\d*$|(?:^|[_\s-])(?:fall|nikki|puffin|mrt|vay)_?(?:auto)?bhop\d*$)/i.test(
      targetname,
    )
  ) {
    return 'autohop';
  }
  return null;
}

function parseIntOpt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseFloatOpt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

function parseAnglesOpt(raw: string | undefined): [number, number, number] | undefined {
  if (!raw) return undefined;
  const parts = raw.trim().split(/\s+/).map(Number);
  if (parts.length < 2 || !parts.every(Number.isFinite)) return undefined;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function toZoneVolumes(
  volumes: readonly { mins: readonly [number, number, number]; maxs: readonly [number, number, number] }[],
): ZoneVolume[] {
  return volumes.map((v) => ({
    min: [v.mins[0], v.mins[1], v.mins[2]],
    max: [v.maxs[0], v.maxs[1], v.maxs[2]],
  }));
}

interface ParsedTimingCandidate {
  kind: Exclude<ZoneKind, 'autohop' | 'nojump' | 'nobhop'>;
  track: number;
  index: number;
  label: string;
  key: string;
  bonusName?: string;
}

const MAIN_START_RE =
  /^(?:(?:main[_\s-]?)?map[_\s-]?start(?:zone)?|main[_\s-]?start(?:[_\s-]?zone)?|start[_\s-]?zone|zone[_\s-]?start(?:[_\s-]?main)?|timer(?:zone|_?map)?[_\s-]?start(?:zone)?|ksf[_\s-]?start(?:zone)?|mod[_\s-]?map[_\s-]?start|start[_\s-]?trigger|start)$/i;

const MAIN_END_RE =
  /^(?:(?:main[_\s-]?)?map[_\s-]?end(?:zone)?|main[_\s-]?end(?:[_\s-]?zone)?|end[_\s-]?zone(?:[_\s-]?map)?|zone[_\s-]?(?:map[_\s-]?)?end(?:[_\s-]?main)?|timer(?:zone|_?map)?[_\s-]?end(?:zone)?|mod[_\s-]?map[_\s-]?end|end[_\s-]?trigger|end[_\s-]?main|end|finish)$/i;

const NOISE_STAGE_GUARD_RE = /(?:fail|boost|bhop|allow|tele|grav|dmg|sound|fog|door|button|relay|secret)/i;

/** 解析明确命名的主线/分关/CP/数字 Bonus 区域。 */
function classifyNamedTimingZone(name: string): ParsedTimingCandidate | null {
  const trimmed = name.trim();
  if (!trimmed) return null;

  if (MAIN_START_RE.test(trimmed)) {
    return { kind: 'start', track: 0, index: 0, label: '主线起点', key: 'main:start' };
  }
  if (MAIN_END_RE.test(trimmed)) {
    return { kind: 'end', track: 0, index: 0, label: '主线终点', key: 'main:end' };
  }

  // Bonus CP: b1_cp1 / bonus2_checkpoint1
  const bcp = /^(?:b|bonus)[_\s-]?(\d+)[_\s-]?(?:cp|checkpoint)[_\s-]?(\d+)$/i.exec(trimmed);
  if (bcp) {
    const bIdx = Number.parseInt(bcp[1], 10);
    const cpIdx = Number.parseInt(bcp[2], 10);
    return {
      kind: 'bonus_cp',
      track: Math.max(1, bIdx),
      index: cpIdx,
      label: `B${bIdx} CP${cpIdx}`,
      key: `bonus:${bIdx}:cp:${cpIdx}`,
    };
  }

  // 线性 Checkpoint: cp1 / checkpoint 2 / zone_cp1 / cp1_zone / cp1_trigger
  const cp = /^(?:zone[_\s-]?)?(?:cp|checkpoint)[_\s-]?(\d+)(?:[_\s-]?(?:zone|trigger))?$/i.exec(trimmed);
  if (cp) {
    const idx = Number.parseInt(cp[1], 10);
    if (idx >= 1) {
      return { kind: 'checkpoint', track: 0, index: idx, label: `CP ${idx}`, key: `main:cp:${idx}` };
    }
  }

  // Stage End: s6end / stage5_end / s1_endzone / stage 1 endzone
  if (!NOISE_STAGE_GUARD_RE.test(trimmed)) {
    const se = /^(?:stage|s)[_\s-]?(\d+)[_\s-]?end(?:zone)?(?:\s*-[^-]+-)?$/i.exec(trimmed);
    if (se) {
      const idx = Number.parseInt(se[1], 10);
      if (idx >= 1) {
        return { kind: 'stage_end', track: 0, index: idx, label: `S${idx} 终点`, key: `main:stage_end:${idx}` };
      }
    }

    // Stage Start: stage 1 startzone -author- / stage1_start / s1_startzone / startzone_s1 / mod_s2_start / zone_stage2 / s1z
    const ss =
      /^(?:(?:mod|zone)[_\s-]?)?(?:stage|s)[_\s-]?(\d+)(?:[_\s-]?(?:start(?:[_\s-]?zone)?|zone|z))?(?:\s*-[^-]+-)?$/i.exec(
        trimmed,
      ) || /^startzone[_\s-]?(?:stage|s)[_\s-]?(\d+)$/i.exec(trimmed);
    if (ss && !/end/i.test(trimmed)) {
      const idx = Number.parseInt(ss[1], 10);
      if (idx >= 1) {
        return { kind: 'stage', track: 0, index: idx, label: `S${idx}`, key: `main:stage:${idx}` };
      }
    }
  }

  // 数字 Bonus Start/End
  const bPatterns: Array<{ re: RegExp; isEnd: boolean }> = [
    { re: /^(?:zone[_\s-]?|mod[_\s-]?|timer[_\s-]?)?(?:b|bonus)[_\s-]?(\d+)(?:-[a-z0-9]+)?[_\s-]?(?:start(?:[_\s-]?zone)?|s)(?:\s*-[^-]+-)?$/i, isEnd: false },
    { re: /^(?:zone[_\s-]?|mod[_\s-]?|timer[_\s-]?)?(?:b|bonus)[_\s-]?(\d+)(?:-[a-z0-9]+)?[_\s-]?(?:end(?:[_\s-]?zone)?|e)(?:\s*-[^-]+-)?$/i, isEnd: true },
    { re: /^(?:zone[_\s-]?)?start[_\s-]?(?:b|bonus)[_\s-]?(\d+)$/i, isEnd: false },
    { re: /^(?:zone[_\s-]?)?end[_\s-]?(?:b|bonus)[_\s-]?(\d+)$/i, isEnd: true },
    { re: /^tm_b(\d+)[^_\s-]*[_\s-]start$/i, isEnd: false },
    { re: /^tm_b(\d+)[^_\s-]*[_\s-]end$/i, isEnd: true },
  ];
  for (const { re, isEnd } of bPatterns) {
    const m = re.exec(trimmed);
    if (m) {
      const rawIdx = Number.parseInt(m[1], 10);
      const track = rawIdx === 0 ? 1 : rawIdx;
      return {
        kind: isEnd ? 'bonus_end' : 'bonus_start',
        track,
        index: rawIdx,
        label: `B${rawIdx} ${isEnd ? '终点' : '起点'}`,
        key: `bonus:num:${rawIdx}:${isEnd ? 'end' : 'start'}`,
        bonusName: `B${rawIdx}`,
      };
    }
  }

  // 单 Bonus 通用名：bonus_start / bonus_end / startbonus_trigger / endbonus_trigger / timer_bonus_startzone
  if (/^(?:timer[_\s-]?)?bonus[_\s-]?start(?:zone)?$|^startbonus[_\s-]?trigger$/i.test(trimmed)) {
    return { kind: 'bonus_start', track: 1, index: 1, label: 'B1 起点', key: 'bonus:num:1:start', bonusName: 'B1' };
  }
  if (/^(?:timer[_\s-]?)?bonus[_\s-]?end(?:zone)?$|^endbonus[_\s-]?trigger$/i.test(trimmed)) {
    return { kind: 'bonus_end', track: 1, index: 1, label: 'B1 终点', key: 'bonus:num:1:end', bonusName: 'B1' };
  }

  return null;
}

interface PairedCandidate {
  entity: ZoneEntityLike;
  rawPrefix: string;
  normPrefix: string;
  isEnd: boolean;
}

function normalizePairPrefix(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^(?:mod|zone|timer)[_\s-]+/i, '')
    .replace(/(?:[_\s-]?bonus|[_\s-]?b)$/i, '')
    .replace(/[^a-z0-9]/g, '');
}

function parsePairedCandidate(entity: ZoneEntityLike): PairedCandidate | null {
  const t = entity.targetname.trim();
  if (!t || NOISE_STAGE_GUARD_RE.test(t)) return null;
  let m = /^(.+?)[_\s-]?(startzone|start_zone|start\s+zone|start|bz)$/i.exec(t);
  if (m) {
    const norm = normalizePairPrefix(m[1]);
    if (norm.length >= 2) return { entity, rawPrefix: m[1].trim(), normPrefix: norm, isEnd: false };
  }
  m = /^(.+?)[_\s-]?(endzone|end_zone|end\s+zone|end|bend)$/i.exec(t);
  if (m) {
    const norm = normalizePairPrefix(m[1]);
    if (norm.length >= 2) return { entity, rawPrefix: m[1].trim(), normPrefix: norm, isEnd: true };
  }
  return null;
}

function prefixesMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 3 && b.length >= 3) {
    return a.startsWith(b) || b.startsWith(a);
  }
  return false;
}

function formatMapBaseName(mapName: string): string {
  return mapName
    .toLowerCase()
    .replace(/^surf_/, '')
    .replace(/(?:_fix|_ksf|_final|_v\d+)+$/i, '')
    .replace(/[^a-z0-9]/g, '');
}

function isPointInVolumes(x: number, y: number, z: number, volumes: readonly ZoneVolume[]): boolean {
  for (const v of volumes) {
    if (x >= v.min[0] && x <= v.max[0] && y >= v.min[1] && y <= v.max[1] && z >= v.min[2] && z <= v.max[2]) {
      return true;
    }
  }
  return false;
}

function bindDestinationForZone(
  zone: MapZone,
  destinations: readonly ZoneDestLike[],
  bonusHint?: string,
): ZoneDestination | undefined {
  if (destinations.length > 0) {
    // 1. FGD restart_destination 精确匹配
    if (zone.restartDest) {
      const target = zone.restartDest.toLowerCase();
      const hit = destinations.find((d) => d.targetname.toLowerCase() === target);
      if (hit) {
        return { name: hit.targetname, pos: [hit.origin.x, hit.origin.y, hit.origin.z], yawDeg: hit.yaw };
      }
    }

    // 2. 按关卡/Bonus 命名匹配
    const namePatterns: RegExp[] = [];
    if (zone.kind === 'start') {
      namePatterns.push(/^(?:main[_\s-]?)?(?:start|spawn|hub)(?:[_\s-]?(?:dest|destination))?$/i);
    } else if (zone.kind === 'stage') {
      namePatterns.push(
        new RegExp(`^(?:stage|s|lvl|level)[_\\s-]?${zone.index}(?:[_\\s-].*)?$`, 'i'),
      );
    } else if (zone.kind === 'bonus_start') {
      if (bonusHint) {
        const safe = bonusHint.replace(/[^a-z0-9]/gi, '');
        if (safe.length >= 3) namePatterns.push(new RegExp(safe, 'i'));
      }
      namePatterns.push(new RegExp(`^(?:bonus|b)[_\\s-]?${zone.index}(?:[_\\s-].*)?$`, 'i'));
    }
    for (const re of namePatterns) {
      const hit = destinations.find((d) => re.test(d.targetname));
      if (hit) {
        return { name: hit.targetname, pos: [hit.origin.x, hit.origin.y, hit.origin.z], yawDeg: hit.yaw };
      }
    }

    // 3. 空间包含：落点在区域体积内
    const inside = destinations.find((d) => isPointInVolumes(d.origin.x, d.origin.y, d.origin.z, zone.volumes));
    if (inside) {
      return { name: inside.targetname, pos: [inside.origin.x, inside.origin.y, inside.origin.z], yawDeg: inside.yaw };
    }
  }

  // 4. 回退：取首个体积底面中心
  const v = zone.volumes[0];
  if (!v) return undefined;
  const yawDeg = zone.lookAngles ? bspYawToCsYaw(zone.lookAngles[1]) : 0;
  return {
    name: zone.targetname || zone.label,
    pos: [(v.min[0] + v.max[0]) * 0.5, v.min[1] + 4, (v.min[2] + v.max[2]) * 0.5],
    yawDeg,
  };
}

/** 解析整张地图的区域布局（主线 / 关卡 / CP / Bonus / 功能区 / 老图落点回退）。 */
export function parseMapZones(
  entities: readonly ZoneEntityLike[],
  destinations: readonly ZoneDestLike[] = [],
  mapName = '',
): MapZoneLayout {
  const zonesByKey = new Map<string, MapZone>();
  const functionalZones: MapZone[] = [];
  const timingZones: MapZone[] = [];
  const entityIndices = new Set<number>();
  const unclassified: ZoneEntityLike[] = [];
  let hasFgd = false;

  const upsertZone = (
    key: string,
    kind: ZoneKind,
    track: number,
    index: number,
    label: string,
    entity: ZoneEntityLike,
    extras?: Partial<MapZone>,
  ): MapZone => {
    const vols = toZoneVolumes(entity.volumes);
    const existing = zonesByKey.get(key);
    if (existing) {
      existing.volumes.push(...vols);
      entityIndices.add(entity.index);
      return existing;
    }
    const zone: MapZone = {
      id: key,
      kind,
      track,
      index,
      label,
      targetname: entity.targetname,
      entityIndex: entity.index,
      volumes: vols,
      ...extras,
    };
    zonesByKey.set(key, zone);
    entityIndices.add(entity.index);
    if (kind === 'autohop' || kind === 'nojump' || kind === 'nobhop') {
      functionalZones.push(zone);
    } else {
      timingZones.push(zone);
    }
    return zone;
  };

  for (const entity of entities) {
    const cn = entity.classname.toLowerCase();
    if (
      cn !== 'trigger_multiple' &&
      cn !== 'trigger_momentum_timer_start' &&
      cn !== 'trigger_momentum_timer_stop'
    ) {
      continue;
    }
    if (!entity.volumes || entity.volumes.length === 0) continue;

    const tn = entity.targetname.trim();
    const funcKind = tn ? classifyFunctionalKind(tn) : null;
    if (funcKind) {
      const funcLabel = funcKind === 'autohop' ? '自动连跳' : funcKind === 'nojump' ? '禁跳' : '禁连跳';
      upsertZone(`func:${funcKind}`, funcKind, -1, 0, funcLabel, entity);
      continue;
    }

    // Tier 1: 原生 Surf/Momentum FGD 键值
    const trackNum = parseIntOpt(entity.getRaw('track_number'));
    const zoneNum = parseIntOpt(entity.getRaw('zone_number'));
    const speedLimit = parseFloatOpt(entity.getRaw('speed_limit'));
    const startOnJumpRaw = parseIntOpt(entity.getRaw('start_on_jump'));
    const restartDest = entity.getRaw('restart_destination')?.trim() || undefined;
    const lookAngles = parseAnglesOpt(entity.getRaw('look_angles'));
    const fgdExtras: Partial<MapZone> = {
      ...(speedLimit !== undefined ? { speedLimit } : {}),
      ...(startOnJumpRaw !== undefined ? { startOnJump: startOnJumpRaw !== 0 } : {}),
      ...(restartDest !== undefined ? { restartDest } : {}),
      ...(lookAngles !== undefined ? { lookAngles } : {}),
    };

    if (cn === 'trigger_momentum_timer_start') {
      hasFgd = true;
      const trk = trackNum !== undefined && trackNum > 0 ? trackNum : 0;
      const kind = trk > 0 ? 'bonus_start' : 'start';
      upsertZone(
        trk > 0 ? `bonus:num:${trk}:start` : 'main:start',
        kind,
        trk,
        trk > 0 ? trk : 0,
        trk > 0 ? `B${trk} 起点` : '主线起点',
        entity,
        fgdExtras,
      );
      continue;
    }
    if (cn === 'trigger_momentum_timer_stop') {
      hasFgd = true;
      const trk = trackNum !== undefined && trackNum > 0 ? trackNum : 0;
      const kind = trk > 0 ? 'bonus_end' : 'end';
      upsertZone(
        trk > 0 ? `bonus:num:${trk}:end` : 'main:end',
        kind,
        trk,
        trk > 0 ? trk : 0,
        trk > 0 ? `B${trk} 终点` : '主线终点',
        entity,
        fgdExtras,
      );
      continue;
    }

    if (trackNum !== undefined && trackNum >= 0 && (zoneNum !== undefined || /start|end|cp/i.test(tn))) {
      hasFgd = true;
      const named = tn ? classifyNamedTimingZone(tn) : null;
      if (named) {
        upsertZone(named.key, named.kind, named.track, named.index, named.label, entity, fgdExtras);
        continue;
      }
      if (trackNum === 0) {
        if (zoneNum === 1 || /start/i.test(tn)) {
          upsertZone('main:start', 'start', 0, 0, '主线起点', entity, fgdExtras);
        } else if (/end/i.test(tn)) {
          upsertZone('main:end', 'end', 0, 0, '主线终点', entity, fgdExtras);
        } else if (zoneNum !== undefined && zoneNum >= 2) {
          upsertZone(`main:cp:${zoneNum - 1}`, 'checkpoint', 0, zoneNum - 1, `CP ${zoneNum - 1}`, entity, fgdExtras);
        }
        continue;
      }
    }

    // Tier 2: targetname 规则
    if (!tn) continue;
    const named = classifyNamedTimingZone(tn);
    if (named) {
      upsertZone(named.key, named.kind, named.track, named.index, named.label, entity, fgdExtras);
    } else {
      unclassified.push(entity);
    }
  }

  // 第二轮：作者命名配对（如 taiikii_startzone + taiikii_endzone）
  const starts: PairedCandidate[] = [];
  const ends: PairedCandidate[] = [];
  for (const e of unclassified) {
    const cand = parsePairedCandidate(e);
    if (!cand) continue;
    if (cand.isEnd) ends.push(cand);
    else starts.push(cand);
  }

  const usedEnds = new Set<PairedCandidate>();
  const mapBase = formatMapBaseName(mapName);
  let nextBonusTrack = 1;
  for (const z of timingZones) {
    if (z.track >= nextBonusTrack) nextBonusTrack = z.track + 1;
  }

  for (const s of starts) {
    const e = ends.find((cand) => !usedEnds.has(cand) && prefixesMatch(s.normPrefix, cand.normPrefix));
    if (!e) continue;
    usedEnds.add(e);

    const hasMain = timingZones.some((z) => z.kind === 'start' || z.kind === 'end');
    if (!hasMain && mapBase && prefixesMatch(s.normPrefix, mapBase)) {
      upsertZone('main:start', 'start', 0, 0, '主线起点', s.entity);
      upsertZone('main:end', 'end', 0, 0, '主线终点', e.entity);
    } else {
      const track = nextBonusTrack++;
      const cleanName = s.rawPrefix.replace(/[_\s-]+(?:bonus|b)$/i, '').trim() || `B${track}`;
      upsertZone(`bonus:pair:${s.normPrefix}:start`, 'bonus_start', track, track, `B${track} (${cleanName}) 起点`, s.entity);
      upsertZone(`bonus:pair:${s.normPrefix}:end`, 'bonus_end', track, track, `B${track} (${cleanName}) 终点`, e.entity);
    }
  }

  // 汇总主线、分关、CP 与 Bonus
  let mainStart = timingZones.find((z) => z.kind === 'start');
  let mainEnd = timingZones.find((z) => z.kind === 'end');
  const stages = timingZones.filter((z) => z.kind === 'stage').sort((a, b) => a.index - b.index);
  const stageEndsList = timingZones.filter((z) => z.kind === 'stage_end').sort((a, b) => a.index - b.index);
  const stageEnds: Record<number, MapZone> = {};
  for (const se of stageEndsList) stageEnds[se.index] = se;
  const checkpoints = timingZones.filter((z) => z.kind === 'checkpoint').sort((a, b) => a.index - b.index);

  const isStaged = stages.length >= 2 || (stages.length === 1 && stages[0].index >= 2 && Boolean(mainStart));
  let mapType: MapZoneLayout['mapType'] = 'unknown';
  if (isStaged) {
    mapType = 'staged';
    if (mainStart && !stages.some((s) => s.index === 1)) {
      stages.unshift({ ...mainStart, kind: 'stage', index: 1, label: 'S1' });
    } else if (!mainStart && stages.some((s) => s.index === 1)) {
      mainStart = stages.find((s) => s.index === 1);
    }
    if (!mainEnd && stages.length > 0) {
      const maxStage = stages[stages.length - 1].index;
      if (stageEnds[maxStage]) mainEnd = stageEnds[maxStage];
    }
  } else if (mainStart || mainEnd || checkpoints.length > 0) {
    mapType = 'linear';
  }

  // 组装 Bonus 列表
  const bonusMap = new Map<number, BonusTrackInfo>();
  for (const z of timingZones) {
    if (z.track <= 0) continue;
    let info = bonusMap.get(z.track);
    if (!info) {
      const authorMatch = /\(([^)]+)\)/.exec(z.label);
      const name = authorMatch ? `B${z.track} (${authorMatch[1]})` : `B${z.track}`;
      info = { track: z.track, key: `bonus:${z.track}`, name, checkpoints: [] };
      bonusMap.set(z.track, info);
    }
    if (z.kind === 'bonus_start') info.startZone = z;
    else if (z.kind === 'bonus_end') info.endZone = z;
    else if (z.kind === 'bonus_cp') info.checkpoints.push(z);
  }
  const bonuses = [...bonusMap.values()].sort((a, b) => a.track - b.track);
  for (const b of bonuses) b.checkpoints.sort((a, c) => a.index - c.index);

  // 绑定落点
  if (mainStart) mainStart.dest = bindDestinationForZone(mainStart, destinations);
  for (const s of stages) s.dest = bindDestinationForZone(s, destinations);
  for (const b of bonuses) {
    if (b.startZone) {
      const hint = /\(([^)]+)\)/.exec(b.name)?.[1];
      b.startZone.dest = bindDestinationForZone(b.startZone, destinations, hint);
      b.dest = b.startZone.dest;
    }
  }

  // Tier 3: 老图无任何计时 trigger_multiple 时，回退 info_teleport_destination
  let source: MapZoneLayout['source'] = hasFgd
    ? 'fgd'
    : timingZones.length > 0
      ? 'trigger_multiple'
      : 'none';
  const jumpTargets: ZoneJumpTarget[] = [];

  if (timingZones.length === 0 && destinations.length > 0) {
    const destStages: ZoneJumpTarget[] = [];
    const destBonuses: ZoneJumpTarget[] = [];
    let destMain: ZoneJumpTarget | undefined;

    for (const d of destinations) {
      const name = d.targetname.trim();
      if (!name) continue;
      if (/^(?:start|spawn|mapstart|begin|map_start|main_start)(?:[_\s-]?(?:dest|destination))?$/i.test(name) && !destMain) {
        destMain = {
          id: 'dest:main',
          label: `主线起点 (${name})`,
          kind: 'main',
          track: 0,
          index: 0,
          pos: [d.origin.x, d.origin.y, d.origin.z],
          yawDeg: d.yaw,
        };
        continue;
      }
      const sm = /^(?:stage|s|level|lvl)[_\s-]?(\d+)(?:[_\s-]?(?:start|dest|spawn|destination))?$/i.exec(name);
      if (sm) {
        const idx = Number.parseInt(sm[1], 10);
        if (!destStages.some((x) => x.index === idx)) {
          destStages.push({
            id: `dest:stage:${idx}`,
            label: `S${idx} (${name})`,
            kind: 'stage',
            track: 0,
            index: idx,
            pos: [d.origin.x, d.origin.y, d.origin.z],
            yawDeg: d.yaw,
          });
        }
        continue;
      }
      const bm = /^(?:bonus|b)[_\s-]?(\d+)(?:[_\s-]?(?:start|dest|spawn|destination))?$/i.exec(name);
      if (bm) {
        const idx = Number.parseInt(bm[1], 10);
        if (!destBonuses.some((x) => x.index === idx)) {
          destBonuses.push({
            id: `dest:bonus:${idx}`,
            label: `B${idx} (${name})`,
            kind: 'bonus',
            track: idx === 0 ? 1 : idx,
            index: idx,
            pos: [d.origin.x, d.origin.y, d.origin.z],
            yawDeg: d.yaw,
          });
        }
      }
    }

    if (destStages.length > 0 || destBonuses.length > 0) {
      source = 'destinations';
      if (destStages.length >= 2) mapType = 'staged';
      destStages.sort((a, b) => a.index - b.index);
      destBonuses.sort((a, b) => a.index - b.index);
      if (destMain) jumpTargets.push(destMain);
      jumpTargets.push(...destStages, ...destBonuses);
    }
  } else {
    if (mainStart?.dest) {
      jumpTargets.push({
        id: mainStart.id,
        label: mapType === 'staged' ? '主线起点 (S1)' : '主线起点',
        kind: 'main',
        track: 0,
        index: 0,
        pos: mainStart.dest.pos,
        yawDeg: mainStart.dest.yawDeg,
      });
    }
    for (const s of stages) {
      if (!s.dest || (s.index === 1 && mainStart)) continue;
      jumpTargets.push({
        id: s.id,
        label: s.label,
        kind: 'stage',
        track: 0,
        index: s.index,
        pos: s.dest.pos,
        yawDeg: s.dest.yawDeg,
      });
    }
    for (const b of bonuses) {
      if (!b.dest) continue;
      jumpTargets.push({
        id: b.key,
        label: b.name,
        kind: 'bonus',
        track: b.track,
        index: b.track,
        pos: b.dest.pos,
        yawDeg: b.dest.yawDeg,
      });
    }
  }

  return {
    source,
    mapType,
    zones: [...timingZones, ...functionalZones],
    timingZones,
    functionalZones,
    mainStart,
    mainEnd,
    stages,
    stageEnds,
    checkpoints,
    bonuses,
    jumpTargets,
    entityIndices,
  };
}
