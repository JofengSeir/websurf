import { parseEntityBlocks as parseEntityBlocksShared, type KeyValuePair } from '../../ts-shared/entity/map-data.js';

/** 一次解析后的实体键值块（每块「首键优先」的扁平 key/value 记录）。 */
export type EntityBlockRecords = Array<Record<string, string>>;

/** 把 `KeyValuePair[][]`（`src/ts-shared/entity/map-data.ts` 的解析结果）合并成键值记录：块顺序不变、块内重复键保留首次出现的值（首键优先）。 */
function toEntityBlockRecords(blocks: readonly KeyValuePair[][]): EntityBlockRecords {
  const out: EntityBlockRecords = [];
  for (const pairs of blocks) {
    const rec: Record<string, string> = {};
    for (const { key, value } of pairs) {
      if (!(key in rec)) rec[key] = value;
    }
    out.push(rec);
  }
  return out;
}

/** 解析 Source `.ent`/`entities_text` 的键值块（`{ "key" "value" ... }`），供粒子与激光共用。 */
export function parseEntityBlocks(text: string): EntityBlockRecords {
  return toEntityBlockRecords(parseEntityBlocksShared(text));
}

/** 解析 `entityIoJson`（`{ entities_text, volumes, ... }`）一次，得到全部实体键值记录。 */
export function parseEntityIoBlocks(entityIoJson?: string | null): EntityBlockRecords {
  if (!entityIoJson) return [];
  try {
    const payload = JSON.parse(entityIoJson) as { entities_text?: string };
    return parseEntityBlocks(payload.entities_text ?? '');
  } catch {
    return [];
  }
}

/** collector 兼容入口：既接受原始 `entityIoJson` 字符串，也接受已解析好的实体键值记录。 */
export function resolveEntityBlocks(
  source?: string | EntityBlockRecords | null,
): EntityBlockRecords {
  if (!source) return [];
  return typeof source === 'string' ? parseEntityIoBlocks(source) : source;
}

export function parseVec3(raw: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!raw) return fallback;
  const parts = raw.trim().split(/\s+/).map((v) => Number(v));
  if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) return fallback;
  return [parts[0], parts[1], parts[2]];
}
