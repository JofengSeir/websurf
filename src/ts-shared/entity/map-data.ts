/** `CEntityMapData` 视角的实体文本解析。 */
import { sourceToWorld } from '../coords.js';

export interface KeyValuePair {
  key: string;
  value: string;
}

/** Hammer 允许 `OnTrigger#1` / `OnTrigger#2` 表示重复键；引擎把 `#` 及之后整段截掉。 */
export function stripHammerDuplicateSuffix(key: string): string {
  const i = key.indexOf('#');
  return i < 0 ? key : key.slice(0, i);
}

/** 按引号成对扫描一个块内的 `"key" "value"` 序列，保留顺序与重复键。 */
export function parseKeyValuePairs(block: string): KeyValuePair[] {
  const pairs: KeyValuePair[] = [];
  let p = 0;
  for (;;) {
    const k1 = block.indexOf('"', p);
    if (k1 < 0) break;
    const k2 = block.indexOf('"', k1 + 1);
    if (k2 < 0) break;
    const v1 = block.indexOf('"', k2 + 1);
    if (v1 < 0) break;
    const v2 = block.indexOf('"', v1 + 1);
    if (v2 < 0) break;
    pairs.push({ key: block.slice(k1 + 1, k2), value: block.slice(v1 + 1, v2) });
    p = v2 + 1;
  }
  return pairs;
}

/** 从 `{` 起找与之配对的 `}`；引号内的花括号不算边界。找不到返回 -1。 */
function findBlockEnd(text: string, open: number): number {
  let quoted = false;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === '}') return i;
  }
  return -1;
}

/** 把 entities lump 原文切成实体块（每块一组有序 keyvalue）。 */
export function parseEntityBlocks(text: string): KeyValuePair[][] {
  const out: KeyValuePair[][] = [];
  let cursor = 0;
  for (;;) {
    const open = text.indexOf('{', cursor);
    if (open < 0) break;
    const close = findBlockEnd(text, open);
    if (close < 0) break;
    out.push(parseKeyValuePairs(text.slice(open + 1, close)));
    cursor = close + 1;
  }
  return out;
}

/** 取首个匹配键（大小写不敏感）；SDK `RawEntity::prop` 的等价物。 */
export function firstProp(pairs: readonly KeyValuePair[], key: string): string | undefined {
  const lower = key.toLowerCase();
  for (const p of pairs) if (p.key.toLowerCase() === lower) return p.value;
  return undefined;
}

/** 解析 `"x y z"` 形式的向量；分量缺失按 0。 */
export function parseVec3(raw: string | undefined): [number, number, number] {
  if (!raw) return [0, 0, 0];
  const nums = raw.match(/-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!nums) return [0, 0, 0];
  return [
    nums[0] !== undefined ? Number.parseFloat(nums[0]) : 0,
    nums[1] !== undefined ? Number.parseFloat(nums[1]) : 0,
    nums[2] !== undefined ? Number.parseFloat(nums[2]) : 0,
  ];
}

/** BSP Z-up `[x,y,z]` → 项目物理 Y-up `[y,z,x]`（委托 `src/ts-shared/coords.ts`）。 */
export function bspVec3ToYup(v: [number, number, number]): [number, number, number] {
  return sourceToWorld(v);
}
