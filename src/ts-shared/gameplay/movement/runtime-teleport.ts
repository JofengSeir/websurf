/** 核心运行时传送：把 `entity:teleport` 施加到物理实例，并过滤已被静态链处理的落点。 */
import type { EntityEvent, PlayerPoseCommand, Vec3 } from '../../entity/types.js';

/** 「玩家已经在该落点附近」判定半径（HU）：说明另一条链已经传过，避免重复施加。 */
const ALREADY_APPLIED_RADIUS_HU = 48;
/** 同一落点的去重窗口（ms）：防同一个触发体在连续帧里重复上报。 */
const DEDUPE_WINDOW_MS = 250;
/** 去重时认为「同一落点」的半径（HU）。 */
const DEDUPE_RADIUS_HU = 8;
/** 前 N 次成功传送打日志（之后只计数，避免刷屏）。 */
const LOG_LIMIT = 20;

interface TeleportPayload {
  touch?: unknown;
  entry?: unknown;
  command?: unknown;
  origin?: unknown;
  angles?: unknown;
  velocity?: unknown;
}

interface ParsedTeleport {
  touch?: 'relative' | 'absolute';
  /** 触发实体下标，供物理层按入口共享冷却。 */
  entry?: number;
  pos: Vec3;
  yawDeg?: number;
  pitchDeg?: number;
  velocity?: Vec3;
  command?: PlayerPoseCommand;
}

export interface RuntimeTeleportHost {
  /** 当前主线程物理位置；未建世界或缺席返回 null。 */
  getPlayerState(): { posX: number; posY: number; posZ: number } | null;
  teleport(pos: [number, number, number], yawDeg?: number): void;
  applyPose?(pose: ParsedTeleport): void;
  applyTrigger?(pos: Vec3, yaw: number | undefined, relative: boolean, entry?: number): boolean;
  log(message: string): void;
  /** 测试可替换的时钟；默认 `Date.now`。 */
  now?: () => number;
}

/** 解析 `[x,y,z]`；非有限数字返回 null。 */
function parseVec3(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return null;
    out.push(item);
  }
  return [out[0], out[1], out[2]];
}

/** 解析 `entity:teleport` 载荷：当前格式为 `{origin,angles,velocity}`，同时兼容裸 `[x,y,z]`。 */
export function parseTeleportDetail(detail: string): ParsedTeleport | null {
  let raw: unknown;
  try {
    raw = JSON.parse(detail) as unknown;
  } catch {
    return null;
  }
  const legacy = parseVec3(raw);
  if (legacy) return { pos: legacy };
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw as TeleportPayload;
  const pos = parseVec3(payload.origin);
  if (!pos) return null;
  const entry = typeof payload.entry === 'number' && Number.isInteger(payload.entry) && payload.entry >= 0
    ? payload.entry
    : undefined;
  const angles = payload.angles;
  const command = payload.command;
  if (command === 'origin' || command === 'angles' || command === 'pose') {
    const result: ParsedTeleport = { pos, command };
    if (command !== 'origin') {
      const rotation = parseVec3(angles);
      if (!rotation) return null;
      result.yawDeg = rotation[1];
      // Source 正 pitch 朝下，物理视线正 pitch 朝上。
      const pitch = ((rotation[0] % 360 + 540) % 360) - 180;
      result.pitchDeg = Math.max(-89, Math.min(89, -pitch));
    }
    if (payload.velocity != null) {
      const velocity = parseVec3(payload.velocity);
      if (!velocity) return null;
      result.velocity = velocity;
    }
    return result;
  }
  const touch = payload.touch === 'absolute' || payload.touch === 'relative' ? payload.touch : undefined;
  if (Array.isArray(angles) && angles.length >= 2) {
    const yaw = angles[1];
    if (typeof yaw === 'number' && Number.isFinite(yaw)) return { pos, yawDeg: yaw, touch, entry };
  }
  return { pos, touch, entry };
}

/** 距离（HU）。 */
function distance(a: readonly number[], b: readonly number[]): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.hypot(dx, dy, dz);
}

/** debug / game 共用的运行时传送器；地图切换调用 `onMapLoad` 清空统计与去重窗口。 */
export class RuntimeTeleport {
  private readonly host: RuntimeTeleportHost;
  private readonly now: () => number;
  private applied = 0;
  private skippedRust = 0;
  private skippedDup = 0;
  private lastDest: [number, number, number] | null = null;
  private lastAt = -Infinity;

  constructor(host: RuntimeTeleportHost) {
    this.host = host;
    this.now = host.now ?? (() => Date.now());
  }

  onMapLoad(): void {
    this.applied = 0;
    this.skippedRust = 0;
    this.skippedDup = 0;
    this.lastDest = null;
    this.lastAt = -Infinity;
  }

  /** 处理单个实体事件；非 `entity:teleport` 事件忽略。 */
  onEntityEvent(event: EntityEvent): void {
    if (event.kind !== 'entity:teleport' || !event.detail) return;
    const payload = parseTeleportDetail(event.detail);
    if (!payload) return;
    const { pos, yawDeg } = payload;
    // 显式指令只由脚本执行，不能与物理触碰回报相互去重。
    if (payload.command) {
      if (this.host.applyPose) this.host.applyPose(payload);
      else this.host.teleport(pos, yawDeg);
      this.applied++;
      return;
    }

    // 已经过入口归属判定的动态触碰不按距离猜测，短距离和同点转向也必须生效。
    if (payload.touch && this.host.applyTrigger) {
      if (this.host.applyTrigger(pos, yawDeg, payload.touch === 'relative', payload.entry)) this.applied++;
      else this.skippedDup++;
      return;
    }
    const state = this.host.getPlayerState();
    if (state && distance([state.posX, state.posY, state.posZ], pos) <= ALREADY_APPLIED_RADIUS_HU) {
      this.skippedRust += 1;
      return;
    }

    const now = Number.isFinite(event.time) ? event.time * 1000 : this.now();
    if (this.lastDest && now - this.lastAt <= DEDUPE_WINDOW_MS && distance(this.lastDest, pos) <= DEDUPE_RADIUS_HU) {
      this.skippedDup += 1;
      return;
    }

    this.lastDest = pos;
    this.lastAt = now;
    this.host.teleport(pos, yawDeg);
    this.applied += 1;
    if (this.applied <= LOG_LIMIT) {
      const coords = pos.map((n) => Math.round(n)).join(', ');
      const yawText = yawDeg === undefined ? '' : `，yaw=${yawDeg.toFixed(1)}°`;
      this.host.log(`运行时传送 → [${coords}]${yawText}`);
    }
  }

  statusText(): string {
    return `已施加 ${this.applied} 次，跳过 ${this.skippedRust}（另一链已处理），去重 ${this.skippedDup}`;
  }

  dispose(): void {
    this.onMapLoad();
  }
}
