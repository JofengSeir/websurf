/** 实体运行期事件载荷的无状态解析辅助（结构化 data 优先，缺省回退 detail 字符串）。 */

import type { RawPlayerState } from '../entity/host.js';
import type { EntityEvent } from '../entity/types.js';

/** 玩家是否处于蹲姿。`RawPlayerState`（`entity/host.ts`）的类型面只有站姿字段，但接口约定是「直接透传 `PhysWorld.state`」：运行期它带 `ducked`（`src/phys/mod.rs` 的状态 JSON），所以这里按可选字段读取。 */
export function isDucked(st: RawPlayerState): boolean {
  return (st as RawPlayerState & { ducked?: boolean }).ducked === true;
}

/** 解析实体层 `entity:addVelocity` / `entity:baseVelocity` 的 JSON 载荷（`[x,y,z]`）。 */
export function parseVelocityDetail(detail: string | undefined): [number, number, number] | null {
  if (!detail || detail === 'null') return null;
  try {
    const v = JSON.parse(detail) as unknown;
    if (!Array.isArray(v) || v.length !== 3) return null;
    if (!v.every((x): x is number => typeof x === 'number' && Number.isFinite(x))) return null;
    return [v[0], v[1], v[2]];
  } catch {
    return null;
  }
}

/** 解析实体层 `sprite` / `particle` / `prop` 事件载荷 `<entityIndex>:<true|false>`。 */
export function parseToggleDetail(detail: string | undefined): { entity: number; on: boolean } | null {
  if (!detail) return null;
  const m = /^(-?\d+):(true|false)$/.exec(detail);
  if (!m) return null;
  const entity = Number.parseInt(m[1], 10);
  if (!Number.isInteger(entity) || entity < 0) return null;
  return { entity, on: m[2] === 'true' };
}

/** 热路径事件（brush / brush:offset / brush:rotation / sprite / particle / prop / velocity）的「结构化数据优先」读取：优先用事件 `data`，缺失时回退 `detail` 字符串解析。 */
export function toggleFromEvent(event: EntityEvent): { entity: number; on: boolean } | null {
  const data = event.data;
  if (data) {
    const { entity, on } = data;
    if (typeof entity === 'number' && Number.isInteger(entity) && entity >= 0 && typeof on === 'boolean') {
      return { entity, on };
    }
  }
  return parseToggleDetail(event.detail);
}

/** `brush:offset` / `brush:rotation` 共用的 `<下标>:<x>,<y>,<z>` 解析（三值都必须是有限数）。 */
export function parseBrushVec3Detail(
  detail: string | undefined,
): { entity: number; values: [number, number, number] } | null {
  if (!detail) return null;
  const m = /^(-?\d+):(-?[\d.eE+-]+),(-?[\d.eE+-]+),(-?[\d.eE+-]+)$/.exec(detail);
  if (!m) return null;
  const entity = Number.parseInt(m[1], 10);
  if (!Number.isInteger(entity) || entity < 0) return null;
  const values: [number, number, number] = [Number(m[2]), Number(m[3]), Number(m[4])];
  if (!values.every((v) => Number.isFinite(v))) return null;
  return { entity, values };
}

/** `brush:offset` / `brush:rotation` 的结构化数据优先读取（三值必须是有限数）。 */
export function vec3FromEvent(event: EntityEvent): { entity: number; values: [number, number, number] } | null {
  const data = event.data;
  if (data) {
    const { entity, x, y, z } = data;
    if (
      typeof entity === 'number' && Number.isInteger(entity) && entity >= 0 &&
      typeof x === 'number' && Number.isFinite(x) &&
      typeof y === 'number' && Number.isFinite(y) &&
      typeof z === 'number' && Number.isFinite(z)
    ) {
      return { entity, values: [x, y, z] };
    }
  }
  return parseBrushVec3Detail(event.detail);
}

/** `entity:addVelocity` / `entity:baseVelocity` 的结构化数据优先读取。 */
export function velocityFromEvent(event: EntityEvent): [number, number, number] | null {
  const data = event.data;
  if (data) {
    const { x, y, z } = data;
    if (
      typeof x === 'number' && Number.isFinite(x) &&
      typeof y === 'number' && Number.isFinite(y) &&
      typeof z === 'number' && Number.isFinite(z)
    ) {
      return [x, y, z];
    }
  }
  return parseVelocityDetail(event.detail);
}

/** `brush` 开关（实心 = data.on）。 */
export function solidFromEvent(event: EntityEvent): { entity: number; solid: boolean } | null {
  const toggle = toggleFromEvent(event);
  return toggle ? { entity: toggle.entity, solid: toggle.on } : null;
}

/** `brush:offset` 的结构化数据优先读取。 */
export function offsetFromEvent(event: EntityEvent): { entity: number; offset: [number, number, number] } | null {
  const parsed = vec3FromEvent(event);
  return parsed ? { entity: parsed.entity, offset: parsed.values } : null;
}

/** `brush:rotation` 的结构化数据优先读取。 */
export function rotationFromEvent(event: EntityEvent): { entity: number; angles: [number, number, number] } | null {
  const parsed = vec3FromEvent(event);
  return parsed ? { entity: parsed.entity, angles: parsed.values } : null;
}

/** 从实体层 `servercommand` / `clientcommand` 的 detail 里解析聊天文本。 */
export function parseSayCommand(detail: string | undefined): string | null {
  if (!detail) return null;
  const m = /^say(?:_team)?\s+(.+)$/i.exec(detail.trim());
  if (!m) return null;
  let text = m[1].trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  text = text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 0 ? text : null;
}
