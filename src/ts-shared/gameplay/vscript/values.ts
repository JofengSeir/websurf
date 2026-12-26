/** VScript 运行期值、闭包帧与字符串化/相等语义；供解释器与公开类型共用。 */

import type { Stmt } from './parser.js';
import { VScriptLimitError } from './errors.js';

export interface VScriptVector {
  x: number;
  y: number;
  z: number;
}

export interface VScriptArray {
  readonly __vscript: 'array';
  readonly items: VScriptValue[];
}

export interface VScriptTable {
  readonly __vscript: 'table';
  readonly slots: Map<string, VScriptValue>;
}

export interface VScriptRootTable {
  readonly __vscript: 'root';
  readonly slots: Map<string, VScriptValue>;
}

export interface VScriptEntityHandle {
  readonly __vscript: 'entity';
  readonly index: number;
}

export interface VScriptBuiltin {
  readonly __vscript: 'builtin';
  readonly name: string;
}

export interface VMContext {
  readonly selfIndex: number;
  readonly activatorIndex: number | null;
  readonly callerIndex: number | null;
}

export interface VMFrame {
  constants?: Set<string>;
  readonly locals: Map<string, VScriptValue>;
  readonly parent: VMFrame | null;
  thisValue: VScriptValue;
  readonly context: VMContext;
}

export interface VScriptFunction {
  readonly __vscript: 'function';
  readonly name: string;
  readonly params: readonly string[];
  readonly body: readonly Stmt[];
  readonly closureFrame: VMFrame | null;
  readonly filename: string | null;
  readonly line: number;
  readonly column: number;
}

export interface VScriptScope {
  readonly entityIndex: number;
  readonly slots: Map<string, VScriptValue>;
  readonly chunkFrame: VMFrame;
  filename: string | null;
}

export type VScriptValue =
  | null
  | boolean
  | number
  | string
  | VScriptVector
  | VScriptArray
  | VScriptTable
  | VScriptRootTable
  | VScriptEntityHandle
  | VScriptBuiltin
  | VScriptFunction;

export function makeVector(x: number, y: number, z: number): VScriptVector {
  return { x, y, z };
}

export function cloneVector(v: VScriptVector): VScriptVector {
  return { x: v.x, y: v.y, z: v.z };
}

export function makeArray(items: VScriptValue[] = []): VScriptArray {
  return { __vscript: 'array', items };
}

export function makeTable(): VScriptTable {
  return { __vscript: 'table', slots: new Map() };
}

export function makeEntityHandle(index: number): VScriptEntityHandle {
  return { __vscript: 'entity', index };
}

export function isVector(v: VScriptValue): v is VScriptVector {
  return typeof v === 'object' && v !== null && !('__vscript' in v) &&
    typeof (v as { x?: unknown }).x === 'number' &&
    typeof (v as { y?: unknown }).y === 'number' &&
    typeof (v as { z?: unknown }).z === 'number';
}

export function isArray(v: VScriptValue): v is VScriptArray {
  return typeof v === 'object' && v !== null && (v as { __vscript?: unknown }).__vscript === 'array';
}

export function isTable(v: VScriptValue): v is VScriptTable {
  return typeof v === 'object' && v !== null && (v as { __vscript?: unknown }).__vscript === 'table';
}

export function isRootTable(v: VScriptValue): v is VScriptRootTable {
  return typeof v === 'object' && v !== null && (v as { __vscript?: unknown }).__vscript === 'root';
}

export function isTableLike(v: VScriptValue): v is VScriptTable | VScriptRootTable {
  return isTable(v) || isRootTable(v);
}

export function isEntity(v: VScriptValue): v is VScriptEntityHandle {
  return typeof v === 'object' && v !== null && (v as { __vscript?: unknown }).__vscript === 'entity';
}

export function isBuiltin(v: VScriptValue): v is VScriptBuiltin {
  return typeof v === 'object' && v !== null && (v as { __vscript?: unknown }).__vscript === 'builtin';
}

export function isFunction(v: VScriptValue): v is VScriptFunction {
  return typeof v === 'object' && v !== null && (v as { __vscript?: unknown }).__vscript === 'function';
}

/** Squirrel 风格真值：忽略显式 boolean，只认 null/false/0/NaN/空串为假。 */
export function isTruthy(v: VScriptValue): boolean {
  if (v === null || v === false || v === '') return false;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  return true;
}

/** 0.00/7.50 等浮点按 %.14g 式有效位输出并展开指数，避免 0.30000000000000004 之类尾差。 */
export function formatNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (value === Infinity) return 'inf';
  if (value === -Infinity) return '-inf';
  if (value === 0) return '0';
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  const rounded = Number(value.toPrecision(14));
  if (Number.isInteger(rounded) && Math.abs(rounded) < 1e15) return String(rounded);
  const text = String(rounded);
  if (!/[eE]/.test(text)) return text;
  return expandExponent(text);
}

function expandExponent(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (!match) return text;
  const sign = match[1] ?? '';
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const exponent = Number(match[4] ?? '0');
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exponent;
  if (pointPos <= 0) return sign + '0.' + '0'.repeat(-pointPos) + digits;
  if (pointPos >= digits.length) return sign + digits + '0'.repeat(pointPos - digits.length);
  return sign + digits.slice(0, pointPos) + '.' + digits.slice(pointPos);
}

interface StringifyBuffer {
  readonly parts: string[];
  length: number;
  readonly maxLength: number;
}

interface StringifyState {
  readonly active: Set<object>;
  readonly shared: Map<object, number> | null;
  readonly cache: Map<object, string | null>;
  cacheBytes: number;
  readonly maxCacheBytes: number;
  cycleHits: number;
  readonly limit: number;
}

function isContainerValue(v: VScriptValue): v is VScriptArray | VScriptTable | VScriptRootTable {
  return isArray(v) || isTableLike(v);
}

/** 统计每个容器被图内不同节点引用的次数，只走一遍共享与环，避免为 DAG 展开做预遍历。 */
function countSharedContainers(root: VScriptArray | VScriptTable | VScriptRootTable): Map<object, number> {
  const counts = new Map<object, number>();
  const visited = new Set<object>();
  const stack: Array<VScriptArray | VScriptTable | VScriptRootTable> = [root];
  counts.set(root, 1);
  visited.add(root);
  const mark = (value: VScriptValue): void => {
    if (!isContainerValue(value)) return;
    counts.set(value, (counts.get(value) ?? 0) + 1);
    if (!visited.has(value)) {
      visited.add(value);
      stack.push(value);
    }
  };
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isArray(node)) {
      for (const item of node.items) mark(item);
    } else {
      for (const value of node.slots.values()) mark(value);
    }
  }
  return counts;
}

function appendStringifyPart(buf: StringifyBuffer, text: string, limit: number): void {
  if (text.length > buf.maxLength - buf.length) {
    throw new VScriptLimitError(`string length limit exceeded (${limit})`);
  }
  if (text.length > 0) {
    buf.parts.push(text);
    buf.length += text.length;
  }
}

function emitContainer(
  v: VScriptArray | VScriptTable | VScriptRootTable,
  buf: StringifyBuffer,
  state: StringifyState,
): void {
  if (isArray(v)) {
    appendStringifyPart(buf, '[', state.limit);
    for (let i = 0; i < v.items.length; i++) {
      if (i > 0) appendStringifyPart(buf, ', ', state.limit);
      emitValue(v.items[i]!, buf, state);
    }
    appendStringifyPart(buf, ']', state.limit);
    return;
  }
  appendStringifyPart(buf, '{ ', state.limit);
  let first = true;
  for (const [key, value] of v.slots) {
    if (!first) appendStringifyPart(buf, ', ', state.limit);
    first = false;
    appendStringifyPart(buf, key, state.limit);
    appendStringifyPart(buf, ' = ', state.limit);
    emitValue(value, buf, state);
  }
  appendStringifyPart(buf, ' }', state.limit);
}

function emitValue(v: VScriptValue, buf: StringifyBuffer, state: StringifyState): void {
  if (v === null) {
    appendStringifyPart(buf, 'null', state.limit);
    return;
  }
  switch (typeof v) {
    case 'string':
      appendStringifyPart(buf, v, state.limit);
      return;
    case 'number':
      appendStringifyPart(buf, formatNumber(v), state.limit);
      return;
    case 'boolean':
      appendStringifyPart(buf, v ? 'true' : 'false', state.limit);
      return;
    case 'object':
      break;
  }
  if (isVector(v)) {
    appendStringifyPart(buf, `Vector(${formatNumber(v.x)}, ${formatNumber(v.y)}, ${formatNumber(v.z)})`, state.limit);
    return;
  }
  if (state.active.has(v)) {
    appendStringifyPart(buf, '<cycle>', state.limit);
    state.cycleHits++;
    return;
  }
  if (!isContainerValue(v)) {
    let text: string;
    if (isEntity(v)) text = `entity:${v.index}`;
    else if (isBuiltin(v)) text = `builtin:${v.name}`;
    else if (isFunction(v)) text = `function:${v.name}`;
    else text = '<object>';
    appendStringifyPart(buf, text, state.limit);
    return;
  }
  const shared = state.shared !== null && (state.shared.get(v) ?? 0) > 1;
  if (shared) {
    if (state.cache.has(v)) {
      const cached = state.cache.get(v)!;
      if (cached !== null) {
        appendStringifyPart(buf, cached, state.limit);
        return;
      }
    } else if (state.cacheBytes < state.maxCacheBytes) {
      const local: StringifyBuffer = {
        parts: [],
        length: 0,
        maxLength: buf.maxLength - buf.length,
      };
      const hitsBefore = state.cycleHits;
      state.active.add(v);
      try {
        emitContainer(v, local, state);
      } finally {
        state.active.delete(v);
      }
      const text = local.parts.join('');
      appendStringifyPart(buf, text, state.limit);
      if (state.cycleHits === hitsBefore) {
        if (state.cacheBytes + text.length <= state.maxCacheBytes) {
          state.cache.set(v, text);
          state.cacheBytes += text.length;
        } else {
          state.cache.set(v, null);
        }
      }
      return;
    }
  }
  state.active.add(v);
  try {
    emitContainer(v, buf, state);
  } finally {
    state.active.delete(v);
  }
}

/**
 * 字符串化时按 limit 边构造边计数，超限立即抛 VScriptLimitError；limit 缺省为 Infinity。
 * 共享且本次展开不含环的容器会缓存结果，带 <cycle> 的上下文相关结果不缓存。
 */
export function valueToString(v: VScriptValue, seen?: Set<object>, limit: number = Infinity): string {
  const active = seen ?? new Set<object>();
  const shared = isContainerValue(v) && !active.has(v) ? countSharedContainers(v) : null;
  const out: StringifyBuffer = { parts: [], length: 0, maxLength: limit };
  const state: StringifyState = {
    active,
    shared,
    cache: new Map(),
    cacheBytes: 0,
    maxCacheBytes: limit,
    cycleHits: 0,
    limit,
  };
  emitValue(v, out, state);
  return out.parts.join('');
}

/** 数值/布尔/null/字符串按值比较，向量逐分量比较，实体句柄按实体下标比较，内建值按名称比较，数组/表/闭包按引用比较。 */
export function valueEquals(a: VScriptValue, b: VScriptValue): boolean {
  if (a === b) return true;
  if (isEntity(a) && isEntity(b)) return a.index === b.index;
  if (isBuiltin(a) && isBuiltin(b)) return a.name === b.name;
  if (isVector(a) && isVector(b)) {
    return a.x === b.x && a.y === b.y && a.z === b.z;
  }
  return false;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
