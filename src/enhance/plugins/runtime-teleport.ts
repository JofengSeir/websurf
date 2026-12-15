/** 增强插件：运行时传送。 */
import type { EnhancePlugin, EnhanceRuntime } from '../../ts-shared/enhance/plugin.js';
import type { EntityEvent } from '../../ts-shared/entity/types.js';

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

/** 解析 `entity:teleport` 载荷：当前格式为 `{origin,angles,velocity}`，同时兼容裸 `[x,y,z]`；本仓发送方只发结构化载荷，确认不再有裸数组来源后可删兼容分支。 */
function parseTeleportDetail(detail: string): { pos: [number, number, number]; yawDeg?: number } | null {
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

export function createRuntimeTeleportPlugin(runtime: EnhanceRuntime): EnhancePlugin {
  let applied = 0;
  let skippedRust = 0;
  let skippedDup = 0;
  let lastDest: [number, number, number] | null = null;
  let lastAt = -Infinity;

  const reset = (): void => {
    applied = 0;
    skippedRust = 0;
    skippedDup = 0;
    lastDest = null;
    lastAt = -Infinity;
  };

  return {
    id: 'runtime-teleport',

    onMapLoad(): void {
      reset();
    },

    onEvent(event: EntityEvent): void {
      if (event.kind !== 'entity:teleport' || !event.detail) return;
      const payload = parseTeleportDetail(event.detail);
      if (!payload) return;
      const { pos, yawDeg } = payload;

      // 去重 1：玩家已经落在目标点附近 ⇒ 这次传送已由另一条链（Rust 静态链 /
      // 同帧重叠触发体）施加过，不重复。
      const state = runtime.getPlayerState();
      if (state && distance([state.posX, state.posY, state.posZ], pos) <= ALREADY_APPLIED_RADIUS_HU) {
        skippedRust += 1;
        return;
      }

      // 去重 2：同一落点在短窗口内只施加一次（重叠传送体/连续帧 touch）。
      const now = Date.now();
      if (lastDest && now - lastAt <= DEDUPE_WINDOW_MS && distance(lastDest, pos) <= DEDUPE_RADIUS_HU) {
        skippedDup += 1;
        return;
      }

      lastDest = pos;
      lastAt = now;
      runtime.teleport(pos, yawDeg);
      applied += 1;
      if (applied <= LOG_LIMIT) {
        const coords = pos.map((n) => Math.round(n)).join(', ');
        const yawText = yawDeg === undefined ? '' : `，yaw=${yawDeg.toFixed(1)}°`;
        runtime.log(`运行时传送 → [${coords}]${yawText}`);
      }
    },

    statusText(): string {
      return `已施加 ${applied} 次，跳过 ${skippedRust}（另一链已处理），去重 ${skippedDup}`;
    },

    dispose(): void {
      reset();
    },
  };
}
