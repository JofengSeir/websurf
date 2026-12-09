/** brush 实体「出生时是否实心」的共享判定（Rust ↔ TS 单源契约）。 */

/** Rust `entity_start_solid` 读取的三条 KV 原文；缺省 / `undefined` 等价于 Rust 的 `None`。 */
export interface StartSolidKv {
  spawnflags?: string;
  startdisabled?: string;
  spawnpos?: string;
}

/** 适配器需要的最小实体面（`Entity` 满足它；不 import 实体类，避免环）。 */
export interface StartSolidEntityLike {
  classname: string;
  spawnflags?: number;
  getRaw(key: string): string | undefined;
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/** 按 Rust `raw.trim.parse::<i64>.ok.unwrap_or(0)` 的口径解析 KV。 */
function parseI64(raw: string | undefined): bigint {
  if (raw === undefined) return 0n;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return 0n;
  let value: bigint;
  try {
    value = BigInt(trimmed);
  } catch {
    return 0n;
  }
  return value < I64_MIN || value > I64_MAX ? 0n : value;
}

/** 纯核心：brush 实体出生时是否实心（`true` = 实心）。逐字镜像 Rust `eval_entity_start_solid`： */
export function entityStartSolidRaw(classname: string, kv: StartSolidKv): boolean {
  const flags = parseI64(kv.spawnflags);
  switch (classname) {
    case 'func_wall_toggle':
      return (flags & 1n) === 0n;
    case 'func_brush':
      return parseI64(kv.startdisabled) === 0n;
    case 'func_door':
    case 'func_door_rotating':
    case 'func_water_analog':
      return parseI64(kv.spawnpos) === 0n && (flags & 512n) === 0n;
    default:
      return true;
  }
}

/** 适配器：实体对象是否出生即非实心（`true` = 初始关 / 隐藏）。 */
export function entityStartsNonSolid(entity: StartSolidEntityLike): boolean {
  return !entityStartSolidRaw(entity.classname, {
    spawnflags: entity.getRaw('spawnflags') ?? String(entity.spawnflags ?? 0),
    startdisabled: entity.getRaw('startdisabled'),
    spawnpos: entity.getRaw('spawnpos'),
  });
}
