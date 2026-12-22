/**
 * 从地图实体原文解析 `env_tonemap_controller` 的自动曝光范围与 bloom 倍率。
 *
 * 初始状态取 `logic_auto` 的 `OnMapSpawn` 输出（引擎里后列的输出先触发，首个相关设置最终生效）；
 * `logic_relay`/`trigger_*` 等后续事件输出只在生成期完全没有配置对应类别时作兜底，
 * 避免把 `st3_boss_kill` 这类中后期事件的范围从开局就套到整张图上。
 *
 * 曝光唯一来源是 `TonemapExposureParams.minExposure/maxExposure/bloomScale`；
 * 旧调用方的 `scale/min/max` 兼容字段不参与 CinematicPostFx 路径，不得再乘到曝光上。
 */

import {
  parseEntityBlocks,
  stripHammerDuplicateSuffix,
  type KeyValuePair,
} from '../../ts-shared/entity/map-data.js';

/** 曝光与 bloom 的唯一权威参数，直接交给 CinematicPostFx。 */
export interface TonemapExposureParams {
  /** 自动曝光下限（线性曝光倍率）；未显式设置或值为 0 时为默认 0.55。 */
  minExposure: number;
  /** 自动曝光上限；未显式设置或值为 0 时为默认 2.0（Source 引擎标准）。 */
  maxExposure: number;
  /** 叠加到后处理基础 bloom 强度上的倍率；未显式设置时为中性值 1.0，显式 0 表示关闭 bloom。 */
  bloomScale: number;
}

/**
 * 向后兼容的完整结果。新调用方只读 `TonemapExposureParams` 的曝光字段；
 * 启用 CinematicPostFx 时 `setMapExposureScale` 必须固定 `1.0`，旧 `scale` 只留给不经后处理的绘制路径。
 */
export interface TonemapExposureInfo extends TonemapExposureParams {
  /**
   * @deprecated 兼容字段：旧地图曝光预乘倍率，仅显式上限小于 1 时按折算式给出，否则 1.0。
   * 已由 minExposure/maxExposure + CinematicPostFx 承担曝光，不得再次相乘。
   */
  scale: number;
  /** @deprecated 兼容字段：显式且为正的自动曝光下限；最终下限请读 minExposure。 */
  min: number | null;
  /** @deprecated 兼容字段：显式且为正的自动曝光上限；最终上限请读 maxExposure。 */
  max: number | null;
}

export const DEFAULT_TONEMAP_MIN_EXPOSURE = 0.55;
export const DEFAULT_TONEMAP_MAX_EXPOSURE = 2.0;
export const DEFAULT_TONEMAP_BLOOM_SCALE = 1.0;

interface ParsedOutput {
  target: string;
  input: string;
  param: string;
}

interface TonemapState {
  customMin: number | null;
  customMax: number | null;
  bloom: number;
  exposureTouched: boolean;
  bloomTouched: boolean;
}

const INPUT_SET_MIN = 'setautoexposuremin';
const INPUT_SET_MAX = 'setautoexposuremax';
const INPUT_DEFAULT_EXPOSURE = 'usedefaultautoexposure';
const INPUT_SET_BLOOM = 'setbloomscale';
const INPUT_DEFAULT_BLOOM = 'usedefaultbloomscale';
const HANDLED_INPUTS = new Set<string>([
  INPUT_SET_MIN,
  INPUT_SET_MAX,
  INPUT_DEFAULT_EXPOSURE,
  INPUT_SET_BLOOM,
  INPUT_DEFAULT_BLOOM,
]);

/** 同名重复键以最后一次 KeyValue 为准（与 Source 逐键赋值一致）。 */
function lastField(pairs: readonly KeyValuePair[], lowerKey: string): string | null {
  let found: string | null = null;
  for (const { key, value } of pairs) {
    if (key.trim().toLowerCase() === lowerKey) found = value;
  }
  return found;
}

/** 输出串优先用 ESC 分隔（允许参数里带逗号），否则按逗号分隔。 */
function parseOutput(raw: string): ParsedOutput | null {
  const sep = raw.includes('\u001b') ? '\u001b' : ',';
  const parts = raw.split(sep);
  if (parts.length < 2) return null;
  const target = parts[0].trim().toLowerCase();
  const input = parts[1].trim().toLowerCase();
  if (!target || !input) return null;
  return { target, input, param: parts[2] ?? '' };
}

/**
 * `UseDefault*` 是 Source 的 FIELD_VOID 输入。空参数/1 为真；
 * 显式 0（以及常见的 false 写法）视为不发生重置，避免把 Hammer 里留空的传参误判成关闭默认。
 */
function voidParamEnabled(raw: string): boolean {
  const text = raw.trim().toLowerCase();
  if (text === '') return true;
  if (text === '0' || text === 'false' || text === 'no' || text === 'off') return false;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric !== 0 : true;
}

function parsePositive(raw: string): number | null {
  const value = Number.parseFloat(raw.trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

function createState(): TonemapState {
  return {
    customMin: null,
    customMax: null,
    bloom: DEFAULT_TONEMAP_BLOOM_SCALE,
    exposureTouched: false,
    bloomTouched: false,
  };
}

/** 应用单条输出；`SetAutoExposureMin/Max` 收到 0 或非法值时清除该侧自定义值，回落到默认范围。 */
function applyOutput(state: TonemapState, out: ParsedOutput): void {
  switch (out.input) {
    case INPUT_SET_MIN:
      state.exposureTouched = true;
      state.customMin = parsePositive(out.param);
      break;
    case INPUT_SET_MAX:
      state.exposureTouched = true;
      state.customMax = parsePositive(out.param);
      break;
    case INPUT_DEFAULT_EXPOSURE:
      if (voidParamEnabled(out.param)) {
        state.customMin = null;
        state.customMax = null;
        state.exposureTouched = true;
      }
      break;
    case INPUT_SET_BLOOM: {
      state.bloomTouched = true;
      const value = Number.parseFloat(out.param.trim());
      if (Number.isFinite(value) && value >= 0) state.bloom = value;
      break;
    }
    case INPUT_DEFAULT_BLOOM:
      if (voidParamEnabled(out.param)) {
        state.bloom = DEFAULT_TONEMAP_BLOOM_SCALE;
        state.bloomTouched = true;
      }
      break;
    default:
      break;
  }
}

function defaultInfo(): TonemapExposureInfo {
  return {
    minExposure: DEFAULT_TONEMAP_MIN_EXPOSURE,
    maxExposure: DEFAULT_TONEMAP_MAX_EXPOSURE,
    bloomScale: DEFAULT_TONEMAP_BLOOM_SCALE,
    scale: 1.0,
    min: null,
    max: null,
  };
}

/** 后处理关闭时直画路径遵循地图 `env_tonemap_controller` 曝光约束的倍率换算。 */
export function computeDirectMapExposureScale(
  minExposure: number | null,
  maxExposure: number | null,
): number {
  if (maxExposure !== null && maxExposure < 1.0) {
    const rawScale = minExposure !== null && minExposure > 0
      ? Math.sqrt(minExposure * maxExposure)
      : maxExposure;
    return Math.min(1.0, Math.max(0.25, rawScale));
  }
  if (minExposure !== null && minExposure > 1.0) {
    const rawScale = maxExposure !== null && maxExposure > minExposure
      ? Math.sqrt(minExposure * maxExposure)
      : minExposure;
    return Math.min(2.5, Math.max(1.0, rawScale));
  }
  return 1.0;
}

function resolveTonemapExposure(
  entityIoJson: string | null | undefined,
): TonemapExposureInfo {
  if (!entityIoJson) return defaultInfo();
  let entText = entityIoJson;
  try {
    const parsed: unknown = JSON.parse(entityIoJson);
    if (typeof parsed === 'string') {
      entText = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const text = (parsed as { entities_text?: unknown }).entities_text;
      if (typeof text === 'string') entText = text;
    }
  } catch {
    // 输入本身是实体原文，直接走文本解析。
  }

  const blocks = parseEntityBlocks(entText);
  const tonemapTargets = new Set<string>();
  for (const pairs of blocks) {
    const cls = (lastField(pairs, 'classname') ?? '').trim().toLowerCase();
    if (cls !== 'env_tonemap_controller') continue;
    const name = (lastField(pairs, 'targetname') ?? '').trim().toLowerCase();
    if (name) tonemapTargets.add(name);
  }
  if (tonemapTargets.size === 0) return defaultInfo();

  const spawnOutputs: ParsedOutput[] = [];
  const eventOutputs: ParsedOutput[] = [];
  for (const pairs of blocks) {
    const cls = (lastField(pairs, 'classname') ?? '').trim().toLowerCase();
    if (cls === 'env_tonemap_controller') continue;
    for (const { key: rawKey, value: rawValue } of pairs) {
      const outputKey = stripHammerDuplicateSuffix(rawKey.trim()).toLowerCase();
      if (!outputKey.startsWith('on')) continue;
      const out = parseOutput(rawValue);
      if (!out || !tonemapTargets.has(out.target) || !HANDLED_INPUTS.has(out.input)) continue;
      if (cls === 'logic_auto' && outputKey === 'onmapspawn') spawnOutputs.push(out);
      else eventOutputs.push(out);
    }
  }

  const state = createState();
  // Source 的 CEventAction 链表头插：实体原文里靠前的输出后触发，同帧内最终生效。
  for (let i = spawnOutputs.length - 1; i >= 0; i--) applyOutput(state, spawnOutputs[i]);
  const primaryExposureTouched = state.exposureTouched;
  const primaryBloomTouched = state.bloomTouched;
  // 生成期未配置的类别才用其它实体的输出兜底；已由 OnMapSpawn 明确设置（含置 0/默认）的不受中后期事件影响。
  if (!primaryExposureTouched || !primaryBloomTouched) {
    for (let i = eventOutputs.length - 1; i >= 0; i--) {
      const out = eventOutputs[i];
      const isExposure = out.input !== INPUT_SET_BLOOM && out.input !== INPUT_DEFAULT_BLOOM;
      if (isExposure ? primaryExposureTouched : primaryBloomTouched) continue;
      applyOutput(state, out);
    }
  }

  let minExposure = state.customMin ?? DEFAULT_TONEMAP_MIN_EXPOSURE;
  let maxExposure = state.customMax ?? DEFAULT_TONEMAP_MAX_EXPOSURE;
  if (minExposure > maxExposure) {
    if (state.customMin !== null && state.customMax !== null) {
      const low = maxExposure;
      maxExposure = minExposure;
      minExposure = low;
    } else if (state.customMax !== null) {
      minExposure = maxExposure;
    } else {
      maxExposure = minExposure;
    }
  }

  const legacyMin = state.customMin;
  const legacyMax = state.customMax;
  const scale = computeDirectMapExposureScale(legacyMin, legacyMax);

  return {
    minExposure,
    maxExposure,
    bloomScale: state.bloom,
    scale,
    min: legacyMin,
    max: legacyMax,
  };
}

/**
 * 解析自动曝光与 bloom 的唯一权威参数；结果不含旧 `scale`，避免与 CinematicPostFx 重复乘曝光。
 * 入参支持 `{ entities_text }` JSON、JSON 字符串或裸实体原文。
 */
export function tonemapExposureFromEntityIo(
  entityIoJson: string | null | undefined,
): TonemapExposureParams {
  const { minExposure, maxExposure, bloomScale } = resolveTonemapExposure(entityIoJson);
  return { minExposure, maxExposure, bloomScale };
}

/**
 * 兼容入口：返回带旧 `scale/min/max` 的完整结果。
 * 启用 CinematicPostFx 的调用方应改用 {@link tonemapExposureFromEntityIo}，并固定 `setMapExposureScale(1.0)`。
 * @deprecated 新调用方使用 {@link tonemapExposureFromEntityIo}，避免携带旧 map scale。
 */
export function tonemapExposureScaleFromEntityIo(
  entityIoJson: string | null | undefined,
): TonemapExposureInfo {
  return resolveTonemapExposure(entityIoJson);
}

/** @deprecated 等价于 {@link tonemapExposureScaleFromEntityIo}；新代码请用 {@link tonemapExposureFromEntityIo}。 */
export const parseTonemapExposure = tonemapExposureScaleFromEntityIo;
