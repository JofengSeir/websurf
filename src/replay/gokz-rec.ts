/** KSF/gokz `.rec` 二进制原生解析（ksf.surf 回放文件格式，与 Shavit `.replay` 完全不同）。 */

import { applyClipTransform } from './build.js';
import { computeDuckTrack } from './duck.js';
import { clampPitch, wrapDeg } from './helpers.js';
import type { Clip, ReplayHeaderMeta, RuleConfig } from './types.js';

/** v2 魔数（i32）：帧固定 10 cell（40 B），无扩展块。 */
export const GOKZ_REC_MAGIC_V2 = 2;

/** v3 魔数（i32）：自描述帧宽 + 可跳过的扩展块。 */
export const GOKZ_REC_MAGIC_V3 = 3;

/** 嗅探窗口：头部判定最多用到第 6 个 i32（v3 的扩展块 cell 数，字节 20..24）。 */
export const GOKZ_REC_SNIFF_BYTES = 24;

/** tickrate 兜底（tick/s）：文件不含该字段，KSF CSS 服为 66.67（= 200/3）；csgo/cs2 的 `.rec` 不适用该值，须由调用方传入实际 tickrate。 */
export const GOKZ_FALLBACK_TICKRATE = 200 / 3;

/** bookmark 记录定长（字节）：3 个 i32（frame/type/index，区域事件）+ 2 个 64-cell 打包字符串；字符串跳过不读。 */
const BOOKMARK_BYTES = 524;

/** bookmark 数量上限（嗅探与解析共用的合法性界）。 */
const BOOKMARK_MAX = 4096;

/** 区域事件：离开起点区（起跑 / 分阶段起跑，index 1 为正式起跑）。 */
export const GOKZ_ZONE_START = 3;

/** 区域事件：进入检查点或阶段区（type 1）；进入终点区（type 2，index 99）与进入起点区（index 1）。 */
export const GOKZ_ZONE_STAGE = 1;
export const GOKZ_ZONE_END = 2;

/** 终点区事件的 index：type 2 且 index 99 记作抵达终点。 */
export const GOKZ_END_INDEX = 99;

/** 帧间位移超过该值（HU）视为传送（结束后垃圾帧 / 阶段传送标记帧）。 */
export const GOKZ_TELEPORT_DISTANCE = 1500;

/** 没有终点事件时从末帧向前最多剔除的垃圾帧数。 */
const END_FALLBACK_FRAMES = 8;

export interface GokzZoneEvent {
  frame: number;
  type: number;
  index: number;
}

/** 单帧 cell 数上限（合法性界；已见值 = 18）。 */
const TICK_CELLS_MAX = 4096;

/** 从字节切片读小端 i32。 */
function i32At(bytes: Uint8Array, off: number): number {
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24));
}

/** 嗅探：魔数为 2/3，且头部的 tick 数、bookmark 数（与 v3 的帧宽、扩展块 cell 数）落在合法界内。 */
export function looksLikeGokzRec(head: Uint8Array): boolean {
  if (head.length < GOKZ_REC_SNIFF_BYTES) return false;
  const magic = i32At(head, 0);
  if (magic !== GOKZ_REC_MAGIC_V2 && magic !== GOKZ_REC_MAGIC_V3) return false;
  const tickCount = i32At(head, 8);
  const bookMarkCount = i32At(head, 12);
  if (tickCount < 0 || tickCount > 0x40000000) return false;
  if (bookMarkCount < 0 || bookMarkCount > BOOKMARK_MAX) return false;
  if (magic === GOKZ_REC_MAGIC_V3) {
    const tickCells = i32At(head, 16);
    const extCells = i32At(head, 20);
    if (tickCells < 10 || tickCells > TICK_CELLS_MAX) return false;
    if (extCells < 0 || extCells > TICK_CELLS_MAX) return false;
  }
  return true;
}

/** File 形态的嗅探（Worker 与主线程两条导入路径共用）：只切片读前 `GOKZ_REC_SNIFF_BYTES` 字节；切片或读取抛错时按「不是 .rec」返回 false。 */
export async function fileLooksLikeGokzRec(file: File): Promise<boolean> {
  try {
    const head = new Uint8Array(await file.slice(0, GOKZ_REC_SNIFF_BYTES).arrayBuffer());
    return looksLikeGokzRec(head);
  } catch {
    return false;
  }
}

export interface GokzRecParseOptions {
  /** 时间戳兜底（Unix 秒）：头部没有 timestamp 字段，导入路径传 `File.lastModified / 1000`。 */
  timestampFallback?: number | null;
  /** tick/s：文件不含 tickrate，必须由调用方给或落 `GOKZ_FALLBACK_TICKRATE`；非有限正数按兜底处理并写 warning。 */
  tickrate?: number;
  /** 坐标映射切换：语义与 Shavit 路径一致（缺省 = [y,z,x] + yaw+180 + −pitch；`raw` 直读）。 */
  mapping?: {
    axesMode?: 'shavit' | 'raw';
    yawMode?: 'shavit' | 'raw';
  };
}

export interface GokzRecParseResult {
  meta: ReplayHeaderMeta;
  /** 保留帧数（原文件 0..终点帧；终点后的结束后帧与垃圾传送帧已丢弃）。 */
  count: number;
  /** t(i) = (i − 起跑帧) / tickrate（秒）；起跑帧为 0，prerun 帧为负。 */
  t: Float64Array;
  /** 位置，3 × count；轴序由 `mapping.axesMode` 决定（缺省 = [y,z,x]）。 */
  pos: Float32Array;
  /** 朝向，3 × count，每帧 [yaw, pitch, roll]；映射缺省 = wrap(yaw+180)、−pitch、roll 0。 */
  ang: Float32Array;
  /** 帧内原生世界速度，3 × count，HU/s；轴序同 pos。 */
  vel: Float32Array;
  /** 逐帧按键位掩码（帧内 cell 0 的 i32 原样存入，Source IN_* 位）。 */
  buttons: Int32Array;
  /** 合法区域事件（按 frame 升序）；起止帧由这些事件推导，见 `meta.preFrames` / `meta.frameCount`。 */
  events: GokzZoneEvent[];
  /** 非致命问题的文本：tickrate 估算、帧区多出的字节、数值非有限的帧计数。 */
  warnings: string[];
}

/** 解析 KSF/gokz `.rec`：只做解码与坐标/时间映射，不构造 Clip （UI 导入链路在 `clipFromGokzRec` 里转会 Clip）。数据结构非法时抛错；非致命问题进 warnings。 */
export function parseGokzRec(
  data: ArrayBuffer | ArrayBufferView,
  opts: GokzRecParseOptions = {},
): GokzRecParseResult {
  const dv = ArrayBuffer.isView(data)
    ? new DataView(data.buffer, data.byteOffset, data.byteLength)
    : new DataView(data);
  const warnings: string[] = [];
  const head = new Uint8Array(dv.buffer, dv.byteOffset, Math.min(dv.byteLength, GOKZ_REC_SNIFF_BYTES));
  if (!looksLikeGokzRec(head)) {
    throw new Error('不是有效的 KSF .rec 文件（头部魔数不是 2/3 或头部字段越界）');
  }
  const magic = dv.getInt32(0, true);
  const tickCountHead = dv.getInt32(8, true);
  const bookMarkCount = dv.getInt32(12, true);
  const tickCells = magic === GOKZ_REC_MAGIC_V3 ? dv.getInt32(16, true) : 10;
  const extCells = magic === GOKZ_REC_MAGIC_V3 ? dv.getInt32(20, true) : 0;

  // 头部没有 tickrate 字段：调用方给的值不可用时按 KSF CSS 兜底并写 warning
  const rateRaw = opts.tickrate;
  let tickrate: number;
  if (rateRaw != null && Number.isFinite(rateRaw) && rateRaw > 0) {
    tickrate = rateRaw;
  } else {
    tickrate = GOKZ_FALLBACK_TICKRATE;
    warnings.push(`.rec 头部没有 tickrate 字段，时间轴按 ${GOKZ_FALLBACK_TICKRATE.toFixed(2)} tick/s 估算（KSF CSS）`);
  }

  // 头部长度：V2 = magic(4) + reserved(4) + tickCount(4) + bookmarkCount(4) = 16 B；
  // V3 再追加 tickCells / extCells 两个 i32 → 24 B。V2 必须按 16 B 起算，否则帧区起点后移 8 B。
  const headerBytes = magic === GOKZ_REC_MAGIC_V3 ? 24 : 16;
  const blocksStart = headerBytes + extCells * 4;
  const firstTickOffset = blocksStart + bookMarkCount * BOOKMARK_BYTES;
  const tickBytes = tickCells * 4;
  // 官方 reader 的口径：帧区实有帧数与头部声明不一致时以实有为准（容忍 lead-in 帧）
  const framesOnDisk = Math.floor((dv.byteLength - firstTickOffset) / tickBytes);
  if (framesOnDisk < tickCountHead) {
    throw new Error(
      `文件被截断：帧区需要 ${tickCountHead} tick × ${tickBytes} B（从字节 ${firstTickOffset} 起），文件只装得下 ${Math.max(framesOnDisk, 0)} tick`,
    );
  }
  const framesAvailable = framesOnDisk !== tickCountHead ? framesOnDisk : tickCountHead;
  if (framesOnDisk !== tickCountHead) {
    warnings.push(`头部声明 ${tickCountHead} tick、帧区实有 ${framesOnDisk} tick，按实有帧数解析`);
  }
  if (dv.byteLength > firstTickOffset + framesAvailable * tickBytes) {
    warnings.push(`文件末尾多出 ${dv.byteLength - (firstTickOffset + framesAvailable * tickBytes)} 字节（已忽略）`);
  }

  // 书签即区域事件：起跑 = 离开起点区（优先 index 1），终点 = 进入终点区（优先 index 99）；
  // 起跑前帧保留为 prerun，终点后的结束后帧与垃圾传送帧丢弃。
  const events = parseZoneEvents(dv, blocksStart, bookMarkCount, framesAvailable);
  const ends = events.filter((e) => e.type === GOKZ_ZONE_END && e.index !== 1);
  const endEvent = ends.find((e) => e.index === GOKZ_END_INDEX) ?? ends[ends.length - 1] ?? null;
  const endFrame = endEvent
    ? endEvent.frame
    : findEndWithoutEvent(dv, firstTickOffset, tickBytes, framesAvailable);
  const starts = events.filter((e) => e.type === GOKZ_ZONE_START);
  const startEvent = starts.find((e) => e.index === 1) ?? starts[0] ?? null;
  const headerStart = bookMarkCount > 0 && blocksStart + 4 <= dv.byteLength ? dv.getInt32(blocksStart, true) : 0;
  let startFrame = 0;
  if (startEvent) startFrame = startEvent.frame;
  else if (headerStart > 0 && headerStart < endFrame) startFrame = headerStart;
  if (endFrame <= startFrame) {
    throw new Error(`.rec 书签起止帧无效：起跑帧 ${startFrame}，终点帧 ${endFrame}`);
  }
  const count = endFrame + 1;
  const runFrames = endFrame - startFrame + 1;

  const meta: ReplayHeaderMeta = {
    version: magic,
    format: magic === GOKZ_REC_MAGIC_V3 ? 'gokz3' : 'gokz2',
    map: '',
    style: 0,
    track: 0,
    preFrames: startFrame,
    frameCount: runFrames,
    postFrames: 0,
    totalFrames: count,
    time: (endFrame - startFrame) / tickrate,
    steamId: null,
    steamIdDisplay: null,
    tickrate,
    zoneOffset: [0, 0],
    stage: 0,
    timestamp: opts.timestampFallback ?? null,
    offsetsLength: 0,
  };

  const mapping = {
    axes: opts.mapping?.axesMode === 'raw' ? ('raw' as const) : ('shavit' as const),
    yaw: opts.mapping?.yawMode === 'raw' ? ('raw' as const) : ('shavit' as const),
  };
  const decoded = decodeFrames(dv, firstTickOffset, count, tickBytes, mapping, warnings);

  const t = new Float64Array(count);
  for (let i = 0; i < count; i++) t[i] = (i - startFrame) / tickrate;

  return { meta, count, t, ...decoded, events, warnings };
}

/** 读取书签区里的合法区域事件（帧号在帧数内、type ∈ {1,2,3}），按帧号稳定排序。 */
function parseZoneEvents(dv: DataView, blocksStart: number, blockCount: number, frameCount: number): GokzZoneEvent[] {
  const events: GokzZoneEvent[] = [];
  const maxBlocks = Math.min(blockCount, Math.max(0, Math.floor((dv.byteLength - blocksStart) / BOOKMARK_BYTES)));
  for (let i = 0; i < maxBlocks; i++) {
    const o = blocksStart + i * BOOKMARK_BYTES;
    const frame = dv.getInt32(o, true);
    const type = dv.getInt32(o + 4, true);
    const index = dv.getInt32(o + 8, true);
    if (frame < 0 || frame >= frameCount) continue;
    if (type !== GOKZ_ZONE_START && type !== GOKZ_ZONE_STAGE && type !== GOKZ_ZONE_END) continue;
    events.push({ frame, type, index });
  }
  events.sort((a, b) => a.frame - b.frame);
  return events;
}

/** 原文件帧 i 的位置 cell（x/y/z，未映射坐标）。 */
function rawPosAt(dv: DataView, framesStart: number, tickBytes: number, i: number): [number, number, number] | null {
  const o = framesStart + i * tickBytes;
  if (o < 0 || o + 16 > dv.byteLength) return null;
  const p: [number, number, number] = [dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true), dv.getFloat32(o + 12, true)];
  return p.every(Number.isFinite) ? p : null;
}

/** 没有终点事件时：以末帧为终点，向前最多剔除 `END_FALLBACK_FRAMES` 帧传送垃圾（与前一帧距离超过阈值或数值无效）。 */
function findEndWithoutEvent(dv: DataView, framesStart: number, tickBytes: number, frameCount: number): number {
  let end = frameCount - 1;
  let guard = END_FALLBACK_FRAMES;
  while (end > 1 && guard-- > 0) {
    const cur = rawPosAt(dv, framesStart, tickBytes, end);
    const prev = rawPosAt(dv, framesStart, tickBytes, end - 1);
    if (cur && prev) {
      const d = Math.hypot(cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]);
      if (d <= GOKZ_TELEPORT_DISTANCE) break;
    }
    end--;
  }
  return end;
}

/** 帧解码 + 坐标映射。帧内 pos / angles / vel 出现非有限值时沿用上一帧的值（首帧前值为 0）并计数，计数在返回前写入 warnings。只读前 10 cell（v3 的余量 cell 不读、不产出）。 */
function decodeFrames(
  dv: DataView,
  firstTickOffset: number,
  n: number,
  tickBytes: number,
  mapping: { axes: 'shavit' | 'raw'; yaw: 'shavit' | 'raw' },
  warnings: string[],
): { pos: Float32Array; ang: Float32Array; vel: Float32Array; buttons: Int32Array } {
  const pos = new Float32Array(n * 3);
  const ang = new Float32Array(n * 3);
  const vel = new Float32Array(n * 3);
  const buttons = new Int32Array(n);
  let badPos = 0;
  let badAng = 0;
  let badVel = 0;
  let prevPos: [number, number, number] = [0, 0, 0];
  let prevAng: [number, number, number] = [0, 0, 0];
  let prevVel: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < n; i++) {
    const base = firstTickOffset + i * tickBytes;
    buttons[i] = dv.getInt32(base, true);
    const sx = dv.getFloat32(base + 4, true);
    const sy = dv.getFloat32(base + 8, true);
    const sz = dv.getFloat32(base + 12, true);
    const pitch = dv.getFloat32(base + 16, true);
    const yaw = dv.getFloat32(base + 20, true);
    const vx = dv.getFloat32(base + 28, true);
    const vy = dv.getFloat32(base + 32, true);
    const vz = dv.getFloat32(base + 36, true);

    if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz)) {
      const p: [number, number, number] = mapping.axes === 'raw' ? [sx, sy, sz] : [sy, sz, sx];
      pos[i * 3] = p[0];
      pos[i * 3 + 1] = p[1];
      pos[i * 3 + 2] = p[2];
      prevPos = p;
    } else {
      badPos++;
      pos[i * 3] = prevPos[0];
      pos[i * 3 + 1] = prevPos[1];
      pos[i * 3 + 2] = prevPos[2];
    }

    if (Number.isFinite(pitch) && Number.isFinite(yaw)) {
      const a: [number, number, number] =
        mapping.yaw === 'raw' ? [yaw, pitch, 0] : [wrapDeg(yaw + 180), clampPitch(-pitch), 0];
      ang[i * 3] = a[0];
      ang[i * 3 + 1] = a[1];
      ang[i * 3 + 2] = a[2];
      prevAng = a;
    } else {
      badAng++;
      ang[i * 3] = prevAng[0];
      ang[i * 3 + 1] = prevAng[1];
      ang[i * 3 + 2] = prevAng[2];
    }

    if (Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz)) {
      const v: [number, number, number] = mapping.axes === 'raw' ? [vx, vy, vz] : [vy, vz, vx];
      vel[i * 3] = v[0];
      vel[i * 3 + 1] = v[1];
      vel[i * 3 + 2] = v[2];
      prevVel = v;
    } else {
      badVel++;
      vel[i * 3] = prevVel[0];
      vel[i * 3 + 1] = prevVel[1];
      vel[i * 3 + 2] = prevVel[2];
    }
  }

  if (badPos > 0) warnings.push(`${badPos} 帧位置数值无效（NaN/Inf），已沿用上一帧的值`);
  if (badAng > 0) warnings.push(`${badAng} 帧视角数值无效（NaN/Inf），已沿用上一帧的值`);
  if (badVel > 0) warnings.push(`${badVel} 帧速度数值无效（NaN/Inf），已沿用上一帧的值`);
  return { pos, ang, vel, buttons };
}

/** 解析结果 → `Clip`：拷贝定型数组（后续 `applyClipTransform` 就地改写，parsed 保持原样可复用），按 pos 算 bbox、按帧内原生 vel 算 maxSpeed、按末帧 t 算 duration。 */
export function clipFromGokzRec(
  name: string,
  parsed: GokzRecParseResult,
  rule: RuleConfig,
): { clip: Clip; warnings: string[] } {
  const n = parsed.count;
  const t = parsed.t.slice();
  const pos = parsed.pos.slice();
  const ang = parsed.ang.slice();
  const vel = parsed.vel.slice();
  const buttons = parsed.buttons.slice();
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let maxSpeed = 0;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      const v = pos[i * 3 + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
    const sp = Math.hypot(vel[i * 3], vel[i * 3 + 1], vel[i * 3 + 2]);
    if (sp > maxSpeed) maxSpeed = sp;
  }
  if (n === 0) {
    min[0] = min[1] = min[2] = 0;
    max[0] = max[1] = max[2] = 0;
  }

  const { ducked, onGround, eyeHeight, profile } = computeDuckTrack({
    count: n,
    t,
    pos,
    vel,
    buttons,
    flags: null,
  });

  const clip: Clip = {
    id: `clip-${Date.now().toString(36)}`,
    name,
    count: n,
    t,
    pos,
    ang,
    vel,
    duration: n > 0 ? t[n - 1] : 0,
    bbox: { min, max },
    maxSpeed,
    resolvedPath: '.rec',
    rule,
    buttons,
    ducked,
    onGround,
    eyeHeight,
    duckProfile: profile,
    meta: parsed.meta,
  };
  applyClipTransform(clip, rule.transform);
  return { clip, warnings: parsed.warnings };
}
