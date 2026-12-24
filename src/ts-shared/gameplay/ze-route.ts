/** ZE 攻击路线公共外观：锚点跟踪、人类目标筛选与类型/寻路导出。运行期世界由 `ze-route-world.ts` 扫描，局部步行由 `ze-route-nav.ts` 计算。 */

import { scanZeWorld, isZeMapName } from './ze-route-world.js';
import { ZePathSearch } from './ze-route-nav.js';
import type {
  ZeRouteAnchor, ZeRouteEntity, ZeRoutePlayer, ZeRouteScan,
  ZeVec3, ZeWorldSnapshot, ZeWorldPortal,
} from './ze-route-types.js';
export { isZeMapName, scanZeWorld, ZePathSearch };
export type {
  ZeBoxVolume, ZeRouteAnchor, ZeRouteEntity, ZeRoutePlayer, ZeRouteScan,
  ZeTraceLine, ZeTraceRuntime, ZeVec3, ZeWorldSnapshot, ZeWorldPortal,
  ZeTeamFilter, ZePathStatus, ZePathFailure, ZePathProgress, ZePathSearchOptions,
} from './ze-route-types.js';

const TELEPORT_JUMP_DISTANCE = 192;
const TELEPORT_MATCH_RADIUS = 240;
const SPAWN_LABEL_LIMIT = 44;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function initial(entity: ZeRouteEntity): boolean {
  return !entity.disabled && !entity.markedForDeletion;
}

function shortLabel(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length > SPAWN_LABEL_LIMIT ? trimmed.slice(0, SPAWN_LABEL_LIMIT - 1) + '…' : trimmed;
}

function finiteVec(pos: readonly number[] | null | undefined): ZeVec3 | null {
  if (!pos || pos.length < 3) return null;
  const x = Number(pos[0]); const y = Number(pos[1]); const z = Number(pos[2]);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
}

function entityOrigin(entity: ZeRouteEntity): ZeVec3 | null {
  return finiteVec(entity.origin);
}

function isZeMapFromSnapshot(mapName: string, entities: readonly ZeRouteEntity[]): boolean {
  return scanZeWorld(entities, mapName).isZe;
}

export function isZeMap(mapName: string, entities: readonly ZeRouteEntity[]): boolean {
  return isZeMapFromSnapshot(mapName, entities);
}

/** 折线总长度（HU）。 */
export function zePolylineLength(points: readonly (readonly number[])[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]; const b = points[i];
    total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  return total;
}

/** 传送目的候选：当前已解析 portal 的落点 + 场景里常见 destination 类实体当前 origin。 */
function collectTeleportDestinations(
  entities: readonly ZeRouteEntity[],
  portals: readonly ZeWorldPortal[],
): Array<{ name: string; pos: ZeVec3; index: number }> {
  const out: Array<{ name: string; pos: ZeVec3; index: number }> = [];
  const seen = new Set<string>();
  const add = (name: string, pos: ZeVec3 | null, index: number): void => {
    if (!pos) return;
    const key = `${index}|${pos.map(v => v.toFixed(1)).join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name, pos, index });
  };
  for (const portal of portals) {
    if (portal.special) continue;
    add(portal.destinationName || portal.triggerName, portal.destinationPos, portal.destinationIndex ?? -1);
  }
  for (const entity of entities) {
    if (entity.markedForDeletion) continue;
    const cls = entity.classname.toLowerCase();
    if (cls !== 'info_teleport_destination' && cls !== 'info_target' && cls !== 'point_spotlight') continue;
    add(text(entity.targetname), entityOrigin(entity), entity.index);
  }
  return out;
}

/**
 * 跟踪当前 T 阵营传送落点：
 * - 初始锚点用 `info_player_terrorist` 出生点（开局已启用的传送区不算新激活）；
 * - 运行期允许 T 使用的传送区从禁用变为启用（或目标改写）时，起点切到其当前落点；
 * - 落点 origin 被 `AddOutput origin` 改写时随坐标更新；禁用后回退到上一个仍启用的落点；
 * - T 玩家实际短距/长距跃迁到某个落点时，起点跟随玩家落点；
 * - 显式 CT-only / 名称含 RTV、Boss 的特殊传送不参与 T 起点。
 */
export class ZeAnchorTracker {
  private entitiesRef: readonly ZeRouteEntity[] | null = null;
  private prevEnabled = new Map<number, boolean>();
  private prevTarget = new Map<number, string>();
  private activeT = new Map<number, number>();
  private activeCt = new Map<number, number>();
  private sequence = 0;
  private playerTeleport: (ZeRouteAnchor & { seq: number }) | null = null;
  private prevPlayerPos: ZeVec3 | null = null;
  private freshEntities = true;
  private lastTKey = '';

  reset(): void {
    this.entitiesRef = null;
    this.prevEnabled.clear();
    this.prevTarget.clear();
    this.activeT.clear();
    this.activeCt.clear();
    this.sequence = 0;
    this.playerTeleport = null;
    this.prevPlayerPos = null;
    this.freshEntities = true;
    this.lastTKey = '';
  }

  update(
    entities: readonly ZeRouteEntity[],
    player: ZeRoutePlayer | null,
    mapName: string,
    snapshot?: ZeWorldSnapshot,
  ): ZeRouteScan {
    const world = snapshot ?? scanZeWorld(entities, mapName);
    if (this.entitiesRef !== entities) {
      this.entitiesRef = entities;
      this.prevEnabled.clear();
      this.prevTarget.clear();
      this.activeT.clear();
      this.activeCt.clear();
      this.sequence = 0;
      this.playerTeleport = null;
      this.prevPlayerPos = null;
      this.freshEntities = true;
      this.lastTKey = '';
    }
    if (!world.isZe) {
      this.lastTKey = '';
      return { isZe: false, tAnchor: null, ctAnchors: [], tChanged: false };
    }

    const byIndex = new Map<number, ZeWorldPortal>();
    for (const portal of world.portals) byIndex.set(portal.triggerIndex, portal);
    const fresh = this.freshEntities;
    for (const portal of world.portals) {
      const idx = portal.triggerIndex;
      const known = this.prevEnabled.has(idx);
      const prevEnabled = known ? this.prevEnabled.get(idx) === true : fresh ? portal.enabled : false;
      const targetKey = `${portal.destinationIndex ?? ''}:${portal.targetName}`;
      const prevTarget = known ? (this.prevTarget.get(idx) ?? '') : fresh ? targetKey : '';
      const activated = portal.enabled && !portal.special
        && (!prevEnabled || prevTarget !== targetKey);
      if (!portal.enabled || portal.special) {
        this.activeT.delete(idx);
        this.activeCt.delete(idx);
      } else if (activated) {
        const seq = ++this.sequence;
        if (portal.allowT) this.activeT.set(idx, seq);
        if (portal.allowCt && !portal.allowT) this.activeCt.set(idx, seq);
      }
      this.prevEnabled.set(idx, portal.enabled);
      this.prevTarget.set(idx, targetKey);
    }
    for (const idx of [...this.prevEnabled.keys()]) {
      if (byIndex.has(idx)) continue;
      this.prevEnabled.delete(idx);
      this.prevTarget.delete(idx);
      this.activeT.delete(idx);
      this.activeCt.delete(idx);
    }
    // 已不在快照里的 portal 或已禁用/失去 T 权限的边不能继续作为锚点。
    for (const idx of [...this.activeT.keys()]) {
      const p = byIndex.get(idx);
      if (!p || !p.enabled || !p.allowT || p.special) this.activeT.delete(idx);
    }
    for (const idx of [...this.activeCt.keys()]) {
      const p = byIndex.get(idx);
      if (!p || !p.enabled || !p.allowCt || p.allowT || p.special) this.activeCt.delete(idx);
    }
    this.freshEntities = false;

    this.trackPlayerTeleport(entities, world.portals, player);

    let tPortal: (ZeRouteAnchor & { seq: number }) | null = null;
    for (const [idx, seq] of this.activeT) {
      const portal = byIndex.get(idx);
      const pos = portal?.destinationPos;
      if (!portal || !pos) continue;
      if (!tPortal || seq > tPortal.seq) {
        tPortal = {
          pos: [pos[0], pos[1], pos[2]],
          label: shortLabel(portal.destinationName || portal.triggerName, 'T 传送落点'),
          kind: 't-teleport',
          entityIndex: portal.destinationIndex ?? undefined,
          seq,
        };
      }
    }

    const tSpawn = this.spawnAnchor(world.tSpawns, entities, 't-spawn');
    let tAnchor: ZeRouteAnchor | null = null;
    const playerSeq = this.playerTeleport?.seq ?? -1;
    const portalSeq = tPortal ? tPortal.seq : -1;
    if (this.playerTeleport && playerSeq > portalSeq) {
      const { seq: _seq, ...anchor } = this.playerTeleport;
      tAnchor = anchor;
    } else if (tPortal) {
      const { seq: _seq, ...anchor } = tPortal;
      tAnchor = anchor;
    } else {
      tAnchor = tSpawn;
    }

    const ctAnchors: ZeRouteAnchor[] = [];
    const ctOrder = [...this.activeCt.entries()].sort((a, b) => b[1] - a[1]);
    for (const [idx] of ctOrder) {
      const portal = byIndex.get(idx);
      const pos = portal?.destinationPos;
      if (!portal || !pos) continue;
      ctAnchors.push({
        pos: [pos[0], pos[1], pos[2]],
        label: shortLabel(portal.destinationName || portal.triggerName, 'CT 传送落点'),
        kind: 'ct-teleport',
        entityIndex: portal.destinationIndex ?? undefined,
      });
    }
    const ctSpawn = this.spawnAnchor(world.ctSpawns, entities, 'ct-spawn');
    if (ctSpawn) ctAnchors.push(ctSpawn);

    const key = tAnchor ? `${tAnchor.kind}|${tAnchor.label}|${tAnchor.pos.map(v => v.toFixed(1)).join(',')}` : '';
    const tChanged = key !== this.lastTKey;
    this.lastTKey = key;
    return { isZe: true, tAnchor, ctAnchors, tChanged };
  }

  private spawnAnchor(spawns: readonly ZeVec3[], entities: readonly ZeRouteEntity[], kind: 't-spawn' | 'ct-spawn'): ZeRouteAnchor | null {
    if (spawns.length > 0) {
      const p = spawns[0];
      return { pos: [p[0], p[1], p[2]], label: kind === 't-spawn' ? 'T 出生点' : 'CT 出生点', kind };
    }
    for (const entity of entities) {
      if (!initial(entity)) continue;
      const cls = entity.classname.toLowerCase();
      if (cls !== 'info_player_start' && cls !== 'info_player_teamspawn') continue;
      const pos = entityOrigin(entity);
      if (!pos) continue;
      return { pos, label: shortLabel(text(entity.targetname), kind === 't-spawn' ? 'T 出生点' : 'CT 出生点'), kind, entityIndex: entity.index };
    }
    return null;
  }

  private trackPlayerTeleport(
    entities: readonly ZeRouteEntity[],
    portals: readonly ZeWorldPortal[],
    player: ZeRoutePlayer | null,
  ): void {
    const pos = player ? finiteVec(player.pos) : null;
    if (!pos) {
      this.prevPlayerPos = null;
      return;
    }
    if (player && player.alive && player.team === 2) {
      const prev = this.prevPlayerPos;
      if (prev && Math.hypot(pos[0] - prev[0], pos[1] - prev[1], pos[2] - prev[2]) > TELEPORT_JUMP_DISTANCE) {
        const destinations = collectTeleportDestinations(entities, portals);
        let nearest: { name: string; index: number; pos: ZeVec3; dist: number } | null = null;
        for (const dest of destinations) {
          if (dest.index < 0 && dest.name === '') continue;
          const dist = Math.hypot(pos[0] - dest.pos[0], pos[1] - dest.pos[1], pos[2] - dest.pos[2]);
          if (dist <= TELEPORT_MATCH_RADIUS && (!nearest || dist < nearest.dist)) {
            nearest = { name: dest.name, index: dest.index, pos, dist };
          }
        }
        if (nearest) {
          this.playerTeleport = {
            pos: nearest.pos,
            label: shortLabel(nearest.name, 'T 玩家传送'),
            kind: 't-player',
            entityIndex: nearest.index >= 0 ? nearest.index : undefined,
            seq: ++this.sequence,
          };
        }
      }
    }
    this.prevPlayerPos = pos;
  }
}

/** 收集人类目标：本地 CT 玩家与场景中存活的 CT 玩家/Bot；本地 T 玩家不作为进攻目标。 */
export function collectZeHumanTargets(
  entities: readonly ZeRouteEntity[],
  local: ZeRoutePlayer | null,
): ZeRouteAnchor[] {
  const out: ZeRouteAnchor[] = [];
  if (local && local.alive && local.team === 3) {
    const pos = finiteVec(local.pos);
    if (pos) out.push({ pos, label: '当前人类（玩家）', kind: 'human', entityIndex: local.entityIndex });
  }
  for (const entity of entities) {
    if (entity.classname.toLowerCase() !== 'player') continue;
    if (entity.markedForDeletion || entity.disabled) continue;
    if (local && (entity.index === local.entityIndex || (local.team === 3 && local.alive && samePoint(entity.origin, local.pos)))) continue;
    const runtimeNumber = (key: string): number | null => {
      try {
        if (typeof entity.get === 'function') {
          const value = entity.get(key);
          if (value !== undefined && value !== null && value !== '') {
            const n = Number(value); if (Number.isFinite(n)) return n;
          }
        }
      } catch { /* 回退原始键 */ }
      try {
        if (typeof entity.getNumber === 'function') {
          const n = Number(entity.getNumber(key, NaN)); if (Number.isFinite(n)) return n;
        }
      } catch { /* 回退原始键 */ }
      try { const n = Number(entity.getRaw(key)); return Number.isFinite(n) ? n : null; } catch { return null; }
    };
    if (runtimeNumber('teamnum') !== 3) continue;
    const health = runtimeNumber('health');
    if (health !== null && health <= 0) continue;
    const pos = finiteVec(entity.origin);
    if (!pos) continue;
    out.push({ pos, label: shortLabel(text(entity.targetname), `人类 #${entity.index}`), kind: 'human', entityIndex: entity.index });
  }
  return out;
}

function samePoint(a: readonly number[], b: readonly number[]): boolean {
  return Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0)) < 4;
}

// 保持旧导入路径的类型与工具可达。
export function zeIsZeMapName(mapName: string): boolean { return isZeMapName(mapName); }
