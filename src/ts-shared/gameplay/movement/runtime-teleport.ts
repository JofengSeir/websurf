/** 核心运行时传送：把 `entity:teleport` 施加到物理实例，并过滤已被静态链处理的落点。 */
import type { EntityEvent } from '../../entity/types.js';

/** 「玩家已经在该落点附近」判定半径（HU）：说明另一条链已经传过，避免重复施加。 */
const ALREADY_APPLIED_RADIUS_HU = 48;
/** 同一落点的去重窗口（ms）：防同一个触发体在连续帧里重复上报。 */
const DEDUPE_WINDOW_MS = 250;
/** 去重时认为「同一落点」的半径（HU）。 */
const DEDUPE_RADIUS_HU = 8;
/** 前 N 次成功传送打日志（之后只计数，避免刷屏）。 */
const LOG_LIMIT = 20;

interface TeleportPayload {
  origin?: unknown;
  angles?: unknown;
  velocity?: unknown;
}

export interface RuntimeTeleportHost {
  /** 当前主线程物理位置；未建世界或缺席返回 null。 */
  getPlayerState(): { posX: number; posY: number; posZ: number } | null;
  teleport(pos: [number, number, number], yawDeg?: number): void;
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
export function parseTeleportDetail(detail: string): { pos: [number, number, number]; yawDeg?: number } | null {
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
  const angles = payload.angles;
  if (Array.isArray(angles) && angles.length >= 2) {
    const yaw = angles[1];
    if (typeof yaw === 'number' && Number.isFinite(yaw)) return { pos, yawDeg: yaw };
  }
  return { pos };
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

    const state = this.host.getPlayerState();
    if (state && distance([state.posX, state.posY, state.posZ], pos) <= ALREADY_APPLIED_RADIUS_HU) {
      this.skippedRust += 1;
      return;
    }

    const now = this.now();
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
