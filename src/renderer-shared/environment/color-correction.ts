/** Source `color_correction` 的 32³ `.raw` LUT：解析、纹理布局、采样坐标与 Enable/Disable/SetWeight 权重状态机。 */
import * as THREE from 'three';
import type { ColorCorrectionChange } from '../../ts-shared/entity/types.js';

/** LUT 每轴格数（Source 固定 32）。 */
export const COLOR_CORRECTION_LUT_SIZE = 32;
/** 一条 `.raw` LUT 的字节数：32³ × RGB。 */
export const COLOR_CORRECTION_RAW_BYTES =
  COLOR_CORRECTION_LUT_SIZE * COLOR_CORRECTION_LUT_SIZE * COLOR_CORRECTION_LUT_SIZE * 3;
/** 2D 纹理宽度：32 片 × 每片 32 列（x = b*32 + r）。 */
export const COLOR_CORRECTION_TEXTURE_WIDTH = COLOR_CORRECTION_LUT_SIZE * COLOR_CORRECTION_LUT_SIZE;
/** 2D 纹理高度：g 轴。 */
export const COLOR_CORRECTION_TEXTURE_HEIGHT = COLOR_CORRECTION_LUT_SIZE;
/** 最大权重：合成器按 `mix(color, lutColor, weight)` 使用，超过 1 会外推故夹到 [0,1]。 */
export const COLOR_CORRECTION_MAX_WEIGHT = 1;

/** `export_color_corrections()` JSON 数组的一项（与 Rust 导出字段同名同义）。 */
export interface ColorCorrectionSourceEntry {
  entityIndex: number;
  targetname?: string;
  filename?: string;
  maxweight?: number;
  fadeInDuration?: number;
  fadeOutDuration?: number;
  minfalloff?: number;
  maxfalloff?: number;
  startDisabled?: boolean;
  lutBase64?: string;
}

/** 单个实体的权重快照（调试/验收读）。 */
export interface ColorCorrectionEntryState {
  entityIndex: number;
  targetname: string;
  filename: string;
  maxWeight: number;
  fadeInDuration: number;
  fadeOutDuration: number;
  minFalloff: number;
  maxFalloff: number;
  enabled: boolean;
  currentWeight: number;
  targetWeight: number;
  hasLut: boolean;
}

/** `__vbspColorCorrectionState()` / `__vbspPostFx.getColorCorrectionState()` 的返回形状。 */
export interface ColorCorrectionDebugState {
  /** `__vbspColorCorrection !== false`（默认 true）。 */
  killSwitch: boolean;
  /** 当前生效实体是否持有可采样 LUT。 */
  hasLut: boolean;
  /** 本图载入并持有 LUT 纹理的条目数（含未激活的）。 */
  lutCount: number;
  entityIndex: number | null;
  targetname: string;
  filename: string;
  currentWeight: number;
  targetWeight: number;
  maxweight: number;
  /** 实际送入合成器的权重：killSwitch 关闭时为 0。 */
  weight: number;
  entries: ColorCorrectionEntryState[];
}

/** 当前帧实际送入合成器的 LUT 与权重。 */
export interface ColorCorrectionRenderState {
  texture: THREE.Texture | null;
  weight: number;
  entityIndex: number | null;
}

// 字面默认：模块初始化时把未定义的全局开关写成 true（不覆盖调用方已设的 false）。
const colorCorrectionGlobal = globalThis as { __vbspColorCorrection?: unknown };
if (colorCorrectionGlobal.__vbspColorCorrection === undefined) colorCorrectionGlobal.__vbspColorCorrection = true;

/** `window.__vbspColorCorrection` 默认 true；只有显式 false 才关闭。 */
export function isColorCorrectionKillSwitchOn(): boolean {
  return (globalThis as { __vbspColorCorrection?: unknown }).__vbspColorCorrection !== false;
}

/** 无 LUT / 未载图时的空状态（同一形状，便于验收脚本无条件读取）。 */
export function emptyColorCorrectionState(
  killSwitch: boolean = isColorCorrectionKillSwitchOn(),
): ColorCorrectionDebugState {
  return {
    killSwitch,
    hasLut: false,
    lutCount: 0,
    entityIndex: null,
    targetname: '',
    filename: '',
    currentWeight: 0,
    targetWeight: 0,
    maxweight: 0,
    weight: 0,
    entries: [],
  };
}

/** Source `.raw` 字节下标：idx = (b*32*32 + g*32 + r)*3 + channel，R 最快。 */
export function colorCorrectionRawIndex(r: number, g: number, b: number, channel = 0): number {
  return (b * COLOR_CORRECTION_LUT_SIZE * COLOR_CORRECTION_LUT_SIZE + g * COLOR_CORRECTION_LUT_SIZE + r) * 3 + channel;
}

/** 单轴归一化坐标 → 32 格纹素中心坐标 `(c*31+0.5)/32`（半 texel 偏移，线性过滤）。 */
export function colorCorrectionTexelCoord(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  return (clamped * (COLOR_CORRECTION_LUT_SIZE - 1) + 0.5) / COLOR_CORRECTION_LUT_SIZE;
}

/**
 * 32³ 归一化坐标（片内 r/g）在 1024×32 2D 纹理上的 (u,v)：x = b*32 + r，y = g。
 * 片内用 `(c*31+0.5)/32` 的半 texel 偏移；片间 b 轴由调用方（shader）对相邻两片手动 lerp。
 */
export function colorCorrectionTextureUv(r: number, g: number, bSlice: number): [number, number] {
  return [
    (bSlice + colorCorrectionTexelCoord(r)) / COLOR_CORRECTION_LUT_SIZE,
    colorCorrectionTexelCoord(g),
  ];
}

/**
 * 把 98304 字节 `.raw` 展开成 1024×32 RGBA8 纹理数据：
 * 像素 (x = b*32 + r, y = g) ← raw[(b*32*32 + g*32 + r)*3 .. +2]，alpha=255。
 */
export function buildColorCorrectionTextureData(raw: Uint8Array): Uint8Array {
  if (raw.length !== COLOR_CORRECTION_RAW_BYTES) {
    throw new Error(
      `color_correction .raw 长度必须为 ${COLOR_CORRECTION_RAW_BYTES} 字节，实际 ${raw.length}`,
    );
  }
  const size = COLOR_CORRECTION_LUT_SIZE;
  const width = COLOR_CORRECTION_TEXTURE_WIDTH;
  const out = new Uint8Array(width * COLOR_CORRECTION_TEXTURE_HEIGHT * 4);
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const src = (b * size * size + g * size + r) * 3;
        const dst = (g * width + (b * size + r)) * 4;
        out[dst] = raw[src];
        out[dst + 1] = raw[src + 1];
        out[dst + 2] = raw[src + 2];
        out[dst + 3] = 255;
      }
    }
  }
  return out;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** 读 RGBA8 纹理数据在某像素的 RGB（归一化 0..1）。 */
function readTexel(tex: Uint8Array, x: number, y: number): [number, number, number] {
  const i = (y * COLOR_CORRECTION_TEXTURE_WIDTH + x) * 4;
  return [tex[i] / 255, tex[i + 1] / 255, tex[i + 2] / 255];
}

/** 片内（固定 b 切片）r/g 轴线性过滤；镜像 GPU 对 1024×32 纹理的 bilinear 采样。 */
function sampleSliceBilinear(tex: Uint8Array, bSlice: number, rTexel: number, gTexel: number): [number, number, number] {
  const x = bSlice * COLOR_CORRECTION_LUT_SIZE + rTexel;
  const y = gTexel;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(COLOR_CORRECTION_TEXTURE_WIDTH - 1, x0 + 1);
  const y1 = Math.min(COLOR_CORRECTION_TEXTURE_HEIGHT - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const c00 = readTexel(tex, x0, y0);
  const c10 = readTexel(tex, x1, y0);
  const c01 = readTexel(tex, x0, y1);
  const c11 = readTexel(tex, x1, y1);
  const out: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const top = c00[ch] + (c10[ch] - c00[ch]) * fx;
    const bottom = c01[ch] + (c11[ch] - c01[ch]) * fx;
    out[ch] = top + (bottom - top) * fy;
  }
  return out;
}

/**
 * 合成器 LUT 采样的 CPU 镜像：先对 b 的相邻两片（b0/b1）各做 r/g 双线性过滤，再沿 b 轴线性混合。
 * 与 COMPOSITE_FRAG 里的 `sampleColorCorrection` 使用同一组半 texel 坐标。
 */
export function sampleColorCorrectionTexture(
  textureRgba: Uint8Array,
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const rr = clamp01(r) * (COLOR_CORRECTION_LUT_SIZE - 1);
  const gg = clamp01(g) * (COLOR_CORRECTION_LUT_SIZE - 1);
  const bb = clamp01(b) * (COLOR_CORRECTION_LUT_SIZE - 1);
  const b0 = Math.min(COLOR_CORRECTION_LUT_SIZE - 1, Math.floor(bb));
  const b1 = Math.min(COLOR_CORRECTION_LUT_SIZE - 1, b0 + 1);
  const fb = bb - b0;
  const c0 = sampleSliceBilinear(textureRgba, b0, rr, gg);
  if (fb <= 0) return c0;
  const c1 = sampleSliceBilinear(textureRgba, b1, rr, gg);
  return [
    c0[0] + (c1[0] - c0[0]) * fb,
    c0[1] + (c1[1] - c0[1]) * fb,
    c0[2] + (c1[2] - c0[2]) * fb,
  ];
}

/** 直接对 Source 布局 `.raw` 做三线性插值的参考采样（归一化 0..1）。 */
export function sampleColorCorrectionRaw(
  raw: Uint8Array,
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const size = COLOR_CORRECTION_LUT_SIZE;
  const rr = clamp01(r) * (size - 1);
  const gg = clamp01(g) * (size - 1);
  const bb = clamp01(b) * (size - 1);
  const r0 = Math.min(size - 1, Math.floor(rr));
  const g0 = Math.min(size - 1, Math.floor(gg));
  const b0 = Math.min(size - 1, Math.floor(bb));
  const r1 = Math.min(size - 1, r0 + 1);
  const g1 = Math.min(size - 1, g0 + 1);
  const b1 = Math.min(size - 1, b0 + 1);
  const fr = rr - r0;
  const fg = gg - g0;
  const fb = bb - b0;
  const out: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const at = (ri: number, gi: number, bi: number): number =>
      raw[colorCorrectionRawIndex(ri, gi, bi, ch)] / 255;
    const c00 = at(r0, g0, b0) + (at(r1, g0, b0) - at(r0, g0, b0)) * fr;
    const c10 = at(r0, g1, b0) + (at(r1, g1, b0) - at(r0, g1, b0)) * fr;
    const c01 = at(r0, g0, b1) + (at(r1, g0, b1) - at(r0, g0, b1)) * fr;
    const c11 = at(r0, g1, b1) + (at(r1, g1, b1) - at(r0, g1, b1)) * fr;
    const c0 = c00 + (c10 - c00) * fg;
    const c1 = c01 + (c11 - c01) * fg;
    out[ch] = c0 + (c1 - c0) * fb;
  }
  return out;
}

/** 解码标准 base64 的 98304 字节 LUT；长度或编码非法返回 null。 */
export function decodeColorCorrectionLutBase64(text: unknown): Uint8Array | null {
  if (typeof text !== 'string') return null;
  const clean = text.trim();
  if (clean.length === 0) return null;
  const atobFn = (globalThis as { atob?: (data: string) => string }).atob;
  if (typeof atobFn !== 'function') return null;
  let binary: string;
  try {
    binary = atobFn(clean);
  } catch {
    return null;
  }
  if (binary.length !== COLOR_CORRECTION_RAW_BYTES) return null;
  const out = new Uint8Array(COLOR_CORRECTION_RAW_BYTES);
  for (let i = 0; i < out.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function createColorCorrectionTexture(raw: Uint8Array, entityIndex: number): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    buildColorCorrectionTextureData(raw),
    COLOR_CORRECTION_TEXTURE_WIDTH,
    COLOR_CORRECTION_TEXTURE_HEIGHT,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  texture.name = `color-correction-${entityIndex}`;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.unpackAlignment = 1;
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
}

interface ColorCorrectionEntry {
  entityIndex: number;
  targetname: string;
  filename: string;
  maxWeight: number;
  fadeInDuration: number;
  fadeOutDuration: number;
  minFalloff: number;
  maxFalloff: number;
  enabled: boolean;
  initialEnabled: boolean;
  initialMaxWeight: number;
  transitionDuration?: number;
  /** 0..1 的渐变量；currentWeight = maxWeight × fade。 */
  fade: number;
  targetFade: number;
  texture: THREE.DataTexture | null;
}

function finiteOr(value: unknown, fallback: number, min = -Infinity): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback;
}

/**
 * 多实体 LUT 权重管理器：每个实体维护 enabled / maxWeight / fade；
 * 共用一张按相对权重混合的 LUT；调试面板用权重最大的实体标识当前组合。
 * `minfalloff` / `maxfalloff` 仅保留在状态里：导出载荷不带实体 origin，无法做距离衰减。
 */
export class ColorCorrectionManager {
  private entries: ColorCorrectionEntry[] = [];
  private readonly byEntity = new Map<number, ColorCorrectionEntry>();
  private disposed = false;
  private mixed: THREE.DataTexture | null = null;
  private readonly layers: { data: Uint8Array; weight: number }[] = [];
  private dirty = true;

  constructor(
    sourceEntries: readonly ColorCorrectionSourceEntry[] = [],
    warn: (message: string) => void = () => {},
  ) {
    for (const source of sourceEntries) this.addEntry(source, warn);
    this.entries.sort((a, b) => a.entityIndex - b.entityIndex);
  }

  static fromJson(
    json: string | null | undefined,
    warn: (message: string) => void = () => {},
  ): ColorCorrectionManager {
    if (!json) return new ColorCorrectionManager([]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      warn(`[color-correction] 载荷不是合法 JSON，本图不启用: ${err instanceof Error ? err.message : String(err)}`);
      return new ColorCorrectionManager([]);
    }
    if (!Array.isArray(parsed)) {
      warn('[color-correction] 载荷不是数组，本图不启用');
      return new ColorCorrectionManager([]);
    }
    return new ColorCorrectionManager(parsed as ColorCorrectionSourceEntry[], warn);
  }

  private addEntry(source: ColorCorrectionSourceEntry, warn: (message: string) => void): void {
    if (!source || typeof source !== 'object') {
      warn('[color-correction] 忽略非对象条目');
      return;
    }
    const entityIndex = source.entityIndex;
    if (typeof entityIndex !== 'number' || !Number.isInteger(entityIndex) || entityIndex < 0) {
      warn(`[color-correction] 忽略非法 entityIndex: ${String(entityIndex)}`);
      return;
    }
    if (this.byEntity.has(entityIndex)) {
      warn(`[color-correction] 忽略重复 entityIndex: ${entityIndex}`);
      return;
    }
    const raw = decodeColorCorrectionLutBase64(source.lutBase64);
    if (!raw) {
      warn(`[color-correction] entity ${entityIndex} 的 lutBase64 非 98304 字节标准 base64，忽略`);
      return;
    }
    const startDisabled = source.startDisabled === true;
    const enabled = !startDisabled;
    const entry: ColorCorrectionEntry = {
      entityIndex,
      targetname: typeof source.targetname === 'string' ? source.targetname : '',
      filename: typeof source.filename === 'string' ? source.filename : '',
      maxWeight: clamp01(finiteOr(source.maxweight, 1)),
      initialMaxWeight: clamp01(finiteOr(source.maxweight, 1)),
      fadeInDuration: finiteOr(source.fadeInDuration, 0, 0),
      fadeOutDuration: finiteOr(source.fadeOutDuration, 0, 0),
      minFalloff: finiteOr(source.minfalloff, 0),
      maxFalloff: finiteOr(source.maxfalloff, 1000),
      enabled,
      initialEnabled: enabled,
      fade: enabled ? 1 : 0,
      targetFade: enabled ? 1 : 0,
      texture: createColorCorrectionTexture(raw, entityIndex),
    };
    this.entries.push(entry);
    this.byEntity.set(entityIndex, entry);
  }

  /** 本图载入并持有 LUT 的实体数。 */
  get size(): number {
    return this.entries.length;
  }

  /** 推进渐变量（秒）。首帧/非法 dt 传 0 或非正数即可跳过。 */
  update(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    for (const entry of this.entries) {
      if (entry.fade === entry.targetFade) continue;
      this.dirty = true;
      if (entry.fade < entry.targetFade) {
        const duration = entry.transitionDuration ?? entry.fadeInDuration;
        entry.fade = duration <= 0 ? entry.targetFade : Math.min(entry.targetFade, entry.fade + dt / duration);
      } else {
        const duration = entry.transitionDuration ?? entry.fadeOutDuration;
        entry.fade = duration <= 0 ? entry.targetFade : Math.max(entry.targetFade, entry.fade - dt / duration);
      }
      if (Math.abs(entry.targetFade - entry.fade) < 1e-9) entry.fade = entry.targetFade;
    }
  }

  /** 处理 Enable / Disable / SetWeight；实体不存在或权重非法返回 false。 */
  applyCommand(change: ColorCorrectionChange): boolean {
    const entry = this.byEntity.get(change.entity);
    if (!entry) return false;
    this.dirty = true;
    if (change.action === 'remove') {
      entry.enabled = false;
      entry.targetFade = entry.fade = 0;
      return true;
    }
    if (change.action === 'enable') {
      entry.enabled = true;
      entry.targetFade = 1;
      entry.transitionDuration = finiteOr(change.duration, entry.fadeInDuration, 0);
      if (entry.transitionDuration <= 0) entry.fade = 1;
      return true;
    }
    if (change.action === 'disable') {
      entry.enabled = false;
      entry.targetFade = 0;
      entry.transitionDuration = finiteOr(change.duration, entry.fadeOutDuration, 0);
      if (entry.transitionDuration <= 0) entry.fade = 0;
      return true;
    }
    if (change.action === 'setweight') {
      if (typeof change.weight !== 'number' || !Number.isFinite(change.weight)) return false;
      entry.maxWeight = clamp01(change.weight);
      return true;
    }
    return false;
  }

  private activeEntry(): ColorCorrectionEntry | null {
    let best: ColorCorrectionEntry | null = null;
    let bestWeight = 0;
    for (const entry of this.entries) {
      if (!entry.texture) continue;
      const weight = entry.maxWeight * entry.fade;
      if (weight > bestWeight + 1e-9) {
        best = entry;
        bestWeight = weight;
      }
    }
    if (best) return best;
    // 权重全为 0 时，已 Enable 且正在淡入（或 maxweight=0）的实体仍作为当前生效实体，
    // 让调试快照能读到 entityIndex/targetWeight；完全 Disable 后回到 null。
    for (const entry of this.entries) {
      if (!entry.texture || !entry.enabled) continue;
      if (!best || entry.maxWeight > best.maxWeight + 1e-9) best = entry;
    }
    return best;
  }

  /** 当前应送入合成器的 LUT 纹理与权重。 */
  getRenderState(): ColorCorrectionRenderState {
    const active = this.activeEntry();
    if (!active) return { texture: null, weight: 0, entityIndex: null };
    let total = 0;
    let count = 0;
    for (const entry of this.entries) {
      const weight = entry.maxWeight * entry.fade;
      if (!entry.texture || weight <= 0) continue;
      total += weight;
      count++;
    }
    if (count < 2) return { texture: active.texture, weight: clamp01(total), entityIndex: active.entityIndex };
    if (!this.mixed || this.dirty) {
      this.mixed ??= createColorCorrectionTexture(new Uint8Array(COLOR_CORRECTION_RAW_BYTES), -1);
      const out = this.mixed.image.data as Uint8Array;
      let n = 0;
      for (const entry of this.entries) {
        const weight = entry.maxWeight * entry.fade;
        if (!entry.texture || weight <= 0) continue;
        const data = entry.texture.image.data as Uint8Array;
        const layer = this.layers[n++] ??= { data, weight: 0 };
        layer.data = data;
        layer.weight = weight / total;
      }
      // 所有源纹理均为不透明 RGBA。只在权重发生变化时重算，最后一步再量化。
      for (let i = 0; i < out.length; i += 4) {
        let r = 0, g = 0, b = 0;
        for (let j = 0; j < n; j++) {
          const { data, weight } = this.layers[j];
          r += data[i] * weight;
          g += data[i + 1] * weight;
          b += data[i + 2] * weight;
        }
        out[i] = Math.round(r);
        out[i + 1] = Math.round(g);
        out[i + 2] = Math.round(b);
      }
      this.mixed.needsUpdate = true;
      this.dirty = false;
    }
    return { texture: this.mixed, weight: clamp01(total), entityIndex: active.entityIndex };
  }

  /** 调试/验收快照；`killSwitch` 为 false 时 `weight` 归零而内部状态保留。 */
  getDebugState(killSwitch: boolean = isColorCorrectionKillSwitchOn()): ColorCorrectionDebugState {
    const active = this.activeEntry();
    const currentWeight = active ? clamp01(active.maxWeight * active.fade) : 0;
    return {
      killSwitch,
      hasLut: active?.texture != null,
      lutCount: this.entries.filter((entry) => entry.texture != null).length,
      entityIndex: active?.entityIndex ?? null,
      targetname: active?.targetname ?? '',
      filename: active?.filename ?? '',
      currentWeight,
      targetWeight: active ? (active.enabled ? active.maxWeight : 0) : 0,
      maxweight: active ? active.maxWeight : 0,
      weight: killSwitch ? clamp01(this.entries.reduce((sum, e) => sum + e.maxWeight * e.fade, 0)) : 0,
      entries: this.entries.map((entry) => ({
        entityIndex: entry.entityIndex,
        targetname: entry.targetname,
        filename: entry.filename,
        maxWeight: entry.maxWeight,
        fadeInDuration: entry.fadeInDuration,
        fadeOutDuration: entry.fadeOutDuration,
        minFalloff: entry.minFalloff,
        maxFalloff: entry.maxFalloff,
        enabled: entry.enabled,
        currentWeight: clamp01(entry.maxWeight * entry.fade),
        targetWeight: entry.enabled ? entry.maxWeight : 0,
        hasLut: entry.texture != null,
      })),
    };
  }

  /** 回合重开时瞬时恢复全部 LUT 的初始启停态与最大权重。 */
  resetToInitialState(): void {
    this.dirty = true;
    for (const entry of this.entries) {
      entry.transitionDuration = undefined;
      entry.enabled = entry.initialEnabled;
      entry.maxWeight = entry.initialMaxWeight;
      const initialFade = entry.initialEnabled ? 1 : 0;
      entry.fade = initialFade;
      entry.targetFade = initialFade;
    }
  }

  /** 释放全部 LUT 纹理并清空状态（换图 / dispose 调用；幂等）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mixed?.dispose();
    this.mixed = null;
    this.layers.length = 0;
    for (const entry of this.entries) {
      entry.texture?.dispose();
      entry.texture = null;
    }
    this.entries = [];
    this.byEntity.clear();
  }
}
