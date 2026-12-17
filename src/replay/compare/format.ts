/**
 * 比对读数统一的纯格式化工具（无 DOM / Three.js 依赖）。
 *
 * 全部页面读数共用同一套十进制舍入：先由 roundTo 得到显示数值，再拼文本；
 * 通用成对数值（formatValuePair）与成对时长（formatDurationPair）的差值、
 * 判词只由已舍入的 A/B 值相减得出，保证同屏显示的 A/B 与差值在同一小数位下算得通。
 * 非有限输入在文本 helper 中统一显示破折号占位，避免把 NaN / Infinity 当成读数展示。
 */

/** 成对时长判词：B 相对 A 更慢（用时更长）/ 更快（用时更短）/ 持平 / 数据不可用。 */
export type DurationVerdict = 'slower' | 'faster' | 'even' | 'unknown';

/** formatDurationPair 的返回值；文本与数值均由同一组舍入整数推导。 */
export interface DurationPairFormat {
  /** A 用时按 decimals 舍入后的数值。 */
  aSec: number;
  /** B 用时按 decimals 舍入后的数值。 */
  bSec: number;
  /** B − A 的差值，与 aText / bText 同一小数位下严格可减得。 */
  deltaSec: number;
  /** 无单位固定小数文本，如 `39.44`。 */
  aText: string;
  bText: string;
  /** 带符号差值文本（无单位），如 `+0.22` / `-1.20` / `0.00`。 */
  deltaText: string;
  verdict: DurationVerdict;
  /** 完整判词：`B 比 A 慢 0.22 s` / `B 比 A 快 1.20 s` / `B 与 A 总耗时持平` / `用时数据不可用`。 */
  verdictText: string;
}

/**
 * formatValuePair 的返回值：成对数值、由已舍入值相减得到的差值及对应文本。
 * 供逐帧速度、摘要均值、能量细项等所有 A/B 成对读数共用，避免 raw delta 与显示值各舍入各的。
 */
export interface ValuePairFormat {
  /** 两侧都能完成舍入且差值可由安全整数相减时 true；非有限输入或缩放溢出为 false。 */
  available: boolean;
  /** A 按 decimals 舍入后的数值。 */
  aValue: number;
  /** B 按 decimals 舍入后的数值。 */
  bValue: number;
  /** 由已舍入 A/B 相减得到的 B − A（不是对原始差值二次舍入）。 */
  deltaValue: number;
  /** A 的无符号固定小数文本（无单位）。 */
  aText: string;
  /** B 的无符号固定小数文本（无单位）。 */
  bText: string;
  /** 带符号的 B − A 固定小数文本（无单位），如 `+0.22` / `-83` / `0`；不可用时为占位符。 */
  deltaText: string;
  /** |B − A| 的无符号固定小数文本（无单位），供不带符号的判词/幅度措辞使用；不可用时为占位符。 */
  deltaAbsText: string;
}

/** 非有限输入的统一占位文本。 */
export const NOT_AVAILABLE_TEXT = '—';

function normalizeDecimals(decimals: number): number {
  if (!Number.isFinite(decimals)) return 0;
  return Math.max(0, Math.min(12, Math.trunc(decimals)));
}

/** 按最短十进制表示移动小数点，绕开二进制浮点的乘法误差（如 1.005 * 100）。 */
function shiftDecimal(absValue: number, exp: number): number {
  const text = absValue.toString();
  const eIdx = text.indexOf('e');
  if (eIdx >= 0) {
    const base = text.slice(0, eIdx);
    const power = Number(text.slice(eIdx + 1));
    return Number(`${base}e${power + exp}`);
  }
  return Number(`${text}e${exp}`);
}

/** 把已舍入的数值转成指定小数位下的有符号整数；超出可精确表达范围时返回 null。 */
function toScaledInt(value: number, decimals: number): number | null {
  const shifted = shiftDecimal(Math.abs(value), decimals);
  if (!Number.isFinite(shifted)) return null;
  const rounded = Math.round(shifted);
  if (!Number.isSafeInteger(rounded)) return null;
  return value < 0 ? -rounded : rounded;
}

/**
 * 按十进制半值远离零舍入到指定小数位（0–12 位）。
 * 先按最高显示精度（12 位小数）吸收累计计时产生的二进制尾差（如 39.434999999999995 → 39.435），
 * 再做十进制半值舍入；清理窗口仅 1e-12，不会提前舍入 0.4996 这类真实边界。
 * 非有限输入按 0 处理，-0 归一化为 0；极大到无法再表示小数时原样返回。
 */
export function roundTo(value: number, decimals = 0): number {
  if (!Number.isFinite(value)) return 0;
  const d = normalizeDecimals(decimals);
  const absValue = Math.abs(value);
  const cleaned = Number(absValue.toFixed(12));
  const stable = Number.isFinite(cleaned) ? cleaned : absValue;
  const shifted = shiftDecimal(stable, d);
  if (!Number.isFinite(shifted)) return value === 0 ? 0 : value;
  const roundedInt = Math.round(shifted);
  const rounded = (value < 0 ? -roundedInt : roundedInt) / 10 ** d;
  if (!Number.isFinite(rounded)) return value;
  return rounded === 0 ? 0 : rounded;
}

/** 固定小数位文本（无正号、无千分位）；非有限输入返回占位符。 */
export function formatFixed(value: number, decimals = 0): string {
  if (!Number.isFinite(value)) return NOT_AVAILABLE_TEXT;
  const d = normalizeDecimals(decimals);
  return roundTo(value, d).toFixed(d);
}

/** 带正负号的固定小数文本（正数加 `+`，负数带 `-`，舍入为 0 不带号），unit 原样拼在末尾。 */
export function formatSignedFixed(value: number, decimals = 0, unit = ''): string {
  if (!Number.isFinite(value)) return NOT_AVAILABLE_TEXT;
  const d = normalizeDecimals(decimals);
  const rounded = roundTo(value, d);
  const magnitude = formatFixed(Math.abs(rounded), d);
  if (rounded > 0) return `+${magnitude}${unit}`;
  if (rounded < 0) return `-${magnitude}${unit}`;
  return `${magnitude}${unit}`;
}

/** A 正式跑段相对秒数（0 = 起跑）的统一显示：固定小数位 + `s`，默认两位小数。 */
export function formatRunSeconds(seconds: number, decimals = 2, withUnit = true): string {
  if (!Number.isFinite(seconds)) return NOT_AVAILABLE_TEXT;
  const text = formatFixed(seconds, decimals);
  return withUnit ? `${text}s` : text;
}

/** 地图名显示：空或纯空白显示「未记录」，否则保留 trim 后的原始大小写。 */
export function formatMapName(map: string | null | undefined): string {
  const trimmed = (map ?? '').trim();
  return trimmed || '未记录';
}

/** 成对时长（A/B 用时 + 判词差值）：用同一舍入整数相减，保证显示算术一致。 */
export function formatDurationPair(aSec: number, bSec: number, decimals = 2): DurationPairFormat {
  if (!Number.isFinite(aSec) || !Number.isFinite(bSec)) {
    return {
      aSec: 0,
      bSec: 0,
      deltaSec: 0,
      aText: NOT_AVAILABLE_TEXT,
      bText: NOT_AVAILABLE_TEXT,
      deltaText: NOT_AVAILABLE_TEXT,
      verdict: 'unknown',
      verdictText: '用时数据不可用',
    };
  }
  const d = normalizeDecimals(decimals);
  const aRounded = roundTo(aSec, d);
  const bRounded = roundTo(bSec, d);
  const aInt = toScaledInt(aRounded, d);
  const bInt = toScaledInt(bRounded, d);
  if (aInt === null || bInt === null) {
    return {
      aSec: aRounded,
      bSec: bRounded,
      deltaSec: 0,
      aText: formatFixed(aRounded, d),
      bText: formatFixed(bRounded, d),
      deltaText: NOT_AVAILABLE_TEXT,
      verdict: 'unknown',
      verdictText: '用时数据不可用',
    };
  }
  const deltaInt = bInt - aInt;
  const deltaSec = deltaInt / 10 ** d;
  const verdict: DurationVerdict = deltaInt > 0 ? 'slower' : deltaInt < 0 ? 'faster' : 'even';
  const verdictText = verdict === 'slower'
    ? `B 比 A 慢 ${formatFixed(deltaSec, d)} s`
    : verdict === 'faster'
      ? `B 比 A 快 ${formatFixed(-deltaSec, d)} s`
      : 'B 与 A 总耗时持平';
  return {
    aSec: aRounded,
    bSec: bRounded,
    deltaSec,
    aText: formatFixed(aRounded, d),
    bText: formatFixed(bRounded, d),
    deltaText: formatSignedFixed(deltaSec, d),
    verdict,
    verdictText,
  };
}

/** 带符号时间差（秒），如 `+0.22 s` / `-0.15 s` / `0.00 s`。 */
export function formatDeltaTime(seconds: number, decimals = 2): string {
  return formatSignedFixed(seconds, decimals, ' s');
}

/** 带符号速度差（u/s），如 `-49 u/s` / `+12 u/s` / `0 u/s`。 */
export function formatDeltaSpeed(speed: number, decimals = 0): string {
  return formatSignedFixed(speed, decimals, ' u/s');
}

/** 带符号机械能差（相对百分比），如 `-0.9%` / `+1.2%` / `0.0%`。 */
export function formatDeltaEnergyPct(pct: number, decimals = 1): string {
  return formatSignedFixed(pct, decimals, '%');
}

/**
 * 通用成对数值格式化（默认 0 位小数）：A/B 先按 decimals 舍入，再用同一小数位的缩放整数
 * 相减得到 deltaValue；aText/bText/deltaText 均无单位，由调用方按该指标拼单位。
 * 非有限输入或超出安全整数范围导致无法得出差值时，available=false、数值归零、文本显示占位符。
 */
export function formatValuePair(a: number, b: number, decimals = 0): ValuePairFormat {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return {
      available: false,
      aValue: 0,
      bValue: 0,
      deltaValue: 0,
      aText: NOT_AVAILABLE_TEXT,
      bText: NOT_AVAILABLE_TEXT,
      deltaText: NOT_AVAILABLE_TEXT,
      deltaAbsText: NOT_AVAILABLE_TEXT,
    };
  }
  const d = normalizeDecimals(decimals);
  const aValue = roundTo(a, d);
  const bValue = roundTo(b, d);
  const aText = formatFixed(aValue, d);
  const bText = formatFixed(bValue, d);
  const aInt = toScaledInt(aValue, d);
  const bInt = toScaledInt(bValue, d);
  const deltaInt = aInt === null || bInt === null ? null : bInt - aInt;
  if (deltaInt === null || !Number.isSafeInteger(deltaInt)) {
    return {
      available: false,
      aValue,
      bValue,
      deltaValue: 0,
      aText,
      bText,
      deltaText: NOT_AVAILABLE_TEXT,
      deltaAbsText: NOT_AVAILABLE_TEXT,
    };
  }
  const rawDelta = deltaInt / 10 ** d;
  const deltaValue = rawDelta === 0 ? 0 : rawDelta;
  return {
    available: true,
    aValue,
    bValue,
    deltaValue,
    aText,
    bText,
    deltaText: formatSignedFixed(deltaValue, d),
    deltaAbsText: formatFixed(Math.abs(deltaValue), d),
  };
}
