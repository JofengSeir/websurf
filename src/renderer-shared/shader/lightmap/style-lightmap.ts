/** BSP 多样式光照层（lightstyle 1..63）的 WSLS v1 解码、实时权重评估与 RGBA16F 动态叠加图集。 */
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { EntityBlockRecords } from '../../scene/particles.js';
import { resetStyleLightmapTexture, setStyleLightmapTexture } from './state.js';

const HALF_FLOAT_MAX = 65504;
const STYLE_RATE_HZ = 10;
const SF_LIGHT_START_OFF = 1;
const LIGHT_CLASSNAMES = new Set(['light', 'light_spot', 'light_glspot', 'light_environment']);

/** Source SDK `lights.cpp` 的内建光样式表（0..12）。 */
export const DEFAULT_LIGHTSTYLE_PATTERNS: readonly string[] = [
  'm', // 0 normal
  'mmnmmommommnonmmonqnmmo', // 1 FLICKER (first variety)
  'abcdefghijklmnopqrstuvwxyzyxwvutsrqponmlkjihgfedcba', // 2 SLOW STRONG PULSE
  'mmmmmaaaaammmmmaaaaaabcdefgabcdefg', // 3 CANDLE (first variety)
  'mamamamamama', // 4 FAST STROBE
  'jklmnopqrstuvwxyzyxwvutsrqponmlkj', // 5 GENTLE PULSE 1
  'nmonqnmomnmomomno', // 6 FLICKER (second variety)
  'mmmaaaabcdefgmmmmaaaammmaamm', // 7 CANDLE (second variety)
  'mmmaaammmaaammmabcdefaaaammmmabcdefmmmaaaa', // 8 CANDLE (third variety)
  'aaaaaaaazzzzzzzz', // 9 SLOW STROBE (fourth variety)
  'mmamammmmammamamaaamammma', // 10 FLUORESCENT FLICKER
  'abcdefghijklmnopqrrqponmlkjihgfedcba', // 11 SLOW PULSE NOT FADE TO BLACK
  'm', // 12 normal
];

/** 预计算的 `2^e / 255` 查找表（索引为原始 u8 指数，`0..127` 为正，`128..255` 为 `-128..-1`）。 */
const EXP_POW2_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const e = i < 128 ? i : i - 256;
  EXP_POW2_LUT[i] = Math.pow(2, e) / 255;
}

export interface StylePatchView {
  style: number;
  x: number;
  y: number;
  width: number;
  height: number;
  data: Uint8Array;
}

export interface ParsedStyleLightmap {
  version: number;
  styleCount: number;
  totalPatches: number;
  patchesByStyle: Map<number, StylePatchView[]>;
}

interface FaceStyleLayer {
  style: number;
  data: Uint8Array;
}

export interface FaceStyleGroup {
  x: number;
  y: number;
  width: number;
  height: number;
  layers: FaceStyleLayer[];
}

export function getDefaultLightstylePattern(style: number): string {
  return DEFAULT_LIGHTSTYLE_PATTERNS[style] ?? 'm';
}

/** 按 Source 10 Hz 口径将样式字符串求值为线性权重（`'a'=0`, `'m'=1`, `'z'=25/12`）。 */
export function evaluateLightStylePattern(pattern: string, timeSec: number): number {
  if (!pattern || pattern.length === 0) return 1.0;
  const idx = Math.floor(Math.max(0, timeSec) * STYLE_RATE_HZ) % pattern.length;
  const code = pattern.charCodeAt(idx) | 32; // ASCII tolower
  const delta = Math.max(0, Math.min(25, code - 97));
  return delta / 12.0;
}

/** 解析 Rust 导出的 `WSLS` v1 二进制块（零拷贝视图指向原 buffer）。 */
export function parseWslsBuffer(input: ArrayBuffer | Uint8Array): ParsedStyleLightmap | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) return null;
  if (bytes[0] !== 0x57 || bytes[1] !== 0x53 || bytes[2] !== 0x4c || bytes[3] !== 0x53) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== 1) return null;
  const styleCount = view.getUint16(6, true);
  const totalPatches = view.getUint32(8, true);

  let offset = 12;
  const patchesByStyle = new Map<number, StylePatchView[]>();
  let parsedPatches = 0;

  for (let si = 0; si < styleCount; si++) {
    if (offset + 8 > bytes.byteLength) return null;
    const style = view.getUint8(offset);
    const patchCount = view.getUint32(offset + 4, true);
    offset += 8;

    const list: StylePatchView[] = [];
    for (let pi = 0; pi < patchCount; pi++) {
      if (offset + 8 > bytes.byteLength) return null;
      const x = view.getUint16(offset, true);
      const y = view.getUint16(offset + 2, true);
      const width = view.getUint16(offset + 4, true);
      const height = view.getUint16(offset + 6, true);
      offset += 8;
      const dataLen = width * height * 4;
      if (offset + dataLen > bytes.byteLength) return null;
      const data = bytes.subarray(offset, offset + dataLen);
      offset += dataLen;
      list.push({ style, x, y, width, height, data });
      parsedPatches++;
    }
    patchesByStyle.set(style, list);
  }

  if (parsedPatches !== totalPatches) return null;
  return { version, styleCount, totalPatches, patchesByStyle };
}

/** 扫描实体 lump 中 `style >= 32` 的光源初始状态（用于非 gameplay 端如 viewer 及复位基准）。 */
export function extractInitialStylePatterns(
  entityBlocks: EntityBlockRecords | null | undefined,
): Map<number, string> {
  const out = new Map<number, string>();
  if (!entityBlocks || entityBlocks.length === 0) return out;

  for (const block of entityBlocks) {
    let cn = '';
    let style = 0;
    let defaultStyle = 0;
    let spawnflags = 0;
    let pattern = '';
    for (const [k, v] of Object.entries(block)) {
      if (typeof v !== 'string') continue;
      const kl = k.toLowerCase();
      if (kl === 'classname') cn = v.toLowerCase();
      else if (kl === 'style') style = Number.parseInt(v, 10) || 0;
      else if (kl === 'defaultstyle') defaultStyle = Number.parseInt(v, 10) || 0;
      else if (kl === 'spawnflags') spawnflags = Number.parseInt(v, 10) || 0;
      else if (kl === 'pattern') pattern = v;
    }
    if (!LIGHT_CLASSNAMES.has(cn)) continue;
    if (style < 32 || style >= 64) continue;
    const basePattern = pattern || (defaultStyle > 0 ? getDefaultLightstylePattern(defaultStyle) : 'm');
    const initial = (spawnflags & SF_LIGHT_START_OFF) !== 0 ? 'a' : basePattern;
    out.set(style, initial);
  }
  return out;
}

/** 合成单个面矩形内全部活跃样式层到 RGBA16F 目标缓冲区，并夹紧拷贝四周 1 px 扩边。 */
export function compositeFaceStyleGroup(
  group: FaceStyleGroup,
  weights: Float32Array | readonly number[],
  halfData: Uint16Array,
  atlasWidth: number,
  atlasHeight: number,
): void {
  const { x, y, width, height, layers } = group;
  if (width <= 0 || height <= 0 || layers.length === 0) return;

  const toHalf = THREE.DataUtils.toHalfFloat;
  const pxCount = width * height;
  const sumR = new Float32Array(pxCount);
  const sumG = new Float32Array(pxCount);
  const sumB = new Float32Array(pxCount);

  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li];
    const w = weights[layer.style] ?? 0;
    if (w <= 0) continue;
    const data = layer.data;
    for (let i = 0; i < pxCount; i++) {
      const o = i * 4;
      const scale = EXP_POW2_LUT[data[o + 3]] * w;
      sumR[i] += data[o] * scale;
      sumG[i] += data[o + 1] * scale;
      sumB[i] += data[o + 2] * scale;
    }
  }

  for (let t = 0; t < height; t++) {
    const dy = y + t;
    if (dy < 0 || dy >= atlasHeight) continue;
    const rowBase = dy * atlasWidth;
    for (let s = 0; s < width; s++) {
      const dx = x + s;
      if (dx < 0 || dx >= atlasWidth) continue;
      const i = t * width + s;
      const r = Math.min(HALF_FLOAT_MAX, Math.max(0, sumR[i]));
      const g = Math.min(HALF_FLOAT_MAX, Math.max(0, sumG[i]));
      const b = Math.min(HALF_FLOAT_MAX, Math.max(0, sumB[i]));
      const dst = (rowBase + dx) * 4;
      halfData[dst] = toHalf(r);
      halfData[dst + 1] = toHalf(g);
      halfData[dst + 2] = toHalf(b);
      halfData[dst + 3] = toHalf(1.0);
    }
  }

  // 复制 1 px 扩边（上/下/左/右 + 四角），避免硬件双线性与 B 样条采样到相邻面或黑边。
  const copyPx = (sx: number, sy: number, tx: number, ty: number): void => {
    if (sx < 0 || sx >= atlasWidth || sy < 0 || sy >= atlasHeight) return;
    if (tx < 0 || tx >= atlasWidth || ty < 0 || ty >= atlasHeight) return;
    const sOff = (sy * atlasWidth + sx) * 4;
    const tOff = (ty * atlasWidth + tx) * 4;
    halfData[tOff] = halfData[sOff];
    halfData[tOff + 1] = halfData[sOff + 1];
    halfData[tOff + 2] = halfData[sOff + 2];
    halfData[tOff + 3] = halfData[sOff + 3];
  };

  for (let s = 0; s < width; s++) {
    copyPx(x + s, y, x + s, y - 1);
    copyPx(x + s, y + height - 1, x + s, y + height);
  }
  for (let t = 0; t < height; t++) {
    copyPx(x, y + t, x - 1, y + t);
    copyPx(x + width - 1, y + t, x + width, y + t);
  }
  copyPx(x, y, x - 1, y - 1);
  copyPx(x + width - 1, y, x + width, y - 1);
  copyPx(x, y + height - 1, x - 1, y + height);
  copyPx(x + width - 1, y + height - 1, x + width, y + height);
}

export class LightStyleController {
  private atlasWidth = 0;
  private atlasHeight = 0;
  private groups: FaceStyleGroup[] = [];
  private styleToGroups = new Map<number, number[]>();
  private initialPatterns = new Map<number, string>();
  private patterns = new Map<number, string>();
  private lastWeights = new Float32Array(64).fill(-1);
  private halfData: Uint16Array | null = null;
  private texture: THREE.DataTexture | null = null;
  private active = false;
  private totalPatches = 0;

  async load(gltf: GLTF, entityBlocks?: EntityBlockRecords | null): Promise<boolean> {
    this.dispose();

    const assetExtras = (gltf.asset?.extras ?? {}) as Record<string, unknown>;
    const lm = assetExtras.lightmap as {
      atlasWidth?: number;
      atlasHeight?: number;
      styles?: { bufferView?: number; styleIds?: number[]; patchCount?: number };
    } | undefined;
    const bvIndex = lm?.styles?.bufferView;
    const width = lm?.atlasWidth ?? 0;
    const height = lm?.atlasHeight ?? 0;

    if (typeof bvIndex !== 'number' || bvIndex < 0 || width <= 0 || height <= 0) {
      resetStyleLightmapTexture();
      return false;
    }

    let rawBuf: ArrayBuffer;
    try {
      rawBuf = await gltf.parser.getDependency('bufferView', bvIndex);
    } catch (err) {
      console.warn('[lightmap-styles] 读取 lightmap_styles bufferView 失败:', err);
      resetStyleLightmapTexture();
      return false;
    }

    const parsed = parseWslsBuffer(rawBuf);
    if (!parsed || parsed.totalPatches === 0) {
      console.warn('[lightmap-styles] WSLS v1 解析失败或为空');
      resetStyleLightmapTexture();
      return false;
    }

    this.atlasWidth = width;
    this.atlasHeight = height;
    this.totalPatches = parsed.totalPatches;

    const groupMap = new Map<string, number>();
    for (const [style, patches] of parsed.patchesByStyle) {
      const indices: number[] = [];
      for (const p of patches) {
        const key = `${p.x},${p.y},${p.width},${p.height}`;
        let gi = groupMap.get(key);
        if (gi === undefined) {
          gi = this.groups.length;
          groupMap.set(key, gi);
          this.groups.push({ x: p.x, y: p.y, width: p.width, height: p.height, layers: [] });
        }
        this.groups[gi].layers.push({ style, data: p.data });
        indices.push(gi);
      }
      this.styleToGroups.set(style, indices);
    }

    const spawned = extractInitialStylePatterns(entityBlocks);
    for (const style of this.styleToGroups.keys()) {
      const pat = style < 32 ? getDefaultLightstylePattern(style) : (spawned.get(style) ?? 'm');
      this.initialPatterns.set(style, pat);
      this.patterns.set(style, pat);
    }

    this.halfData = new Uint16Array(width * height * 4);
    const tex = new THREE.DataTexture(this.halfData, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
    tex.name = '__vbsp_style_lightmap_atlas__';
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.flipY = false;
    tex.needsUpdate = true;

    this.texture = tex;
    this.active = true;
    this.lastWeights.fill(-1);
    this.update(0);
    setStyleLightmapTexture(tex);
    this.installDiagnostic();
    return true;
  }

  setPattern(style: number, pattern: string): boolean {
    if (!Number.isInteger(style) || style < 1 || style >= 64) return false;
    this.patterns.set(style, pattern);
    return true;
  }

  update(timeSec: number): boolean {
    if (!this.active || !this.texture || !this.halfData) return false;

    const changedStyles: number[] = [];
    for (const style of this.styleToGroups.keys()) {
      const pat = this.patterns.get(style) ?? 'm';
      const nextW = evaluateLightStylePattern(pat, timeSec);
      if (Math.abs(nextW - this.lastWeights[style]) > 1e-4) {
        this.lastWeights[style] = nextW;
        changedStyles.push(style);
      }
    }
    if (changedStyles.length === 0) return false;

    const dirtyGroups = new Set<number>();
    for (const style of changedStyles) {
      const list = this.styleToGroups.get(style);
      if (!list) continue;
      for (const gi of list) dirtyGroups.add(gi);
    }
    for (const gi of dirtyGroups) {
      compositeFaceStyleGroup(this.groups[gi], this.lastWeights, this.halfData, this.atlasWidth, this.atlasHeight);
    }
    this.texture.needsUpdate = true;
    return true;
  }

  reset(): void {
    this.patterns.clear();
    for (const [k, v] of this.initialPatterns) {
      this.patterns.set(k, v);
    }
    this.lastWeights.fill(-1);
  }

  dispose(): void {
    if (this.texture) {
      this.texture.dispose();
      this.texture = null;
    }
    this.halfData = null;
    this.groups = [];
    this.styleToGroups.clear();
    this.initialPatterns.clear();
    this.patterns.clear();
    this.lastWeights.fill(-1);
    this.atlasWidth = 0;
    this.atlasHeight = 0;
    this.totalPatches = 0;
    this.active = false;
    resetStyleLightmapTexture();
    const g = globalThis as { __vbspLightStyles?: unknown };
    if (g.__vbspLightStyles) delete g.__vbspLightStyles;
  }

  private installDiagnostic(): void {
    const g = globalThis as { __vbspLightStyles?: Record<string, unknown> };
    g.__vbspLightStyles = {
      info: () => ({
        active: this.active,
        atlasWidth: this.atlasWidth,
        atlasHeight: this.atlasHeight,
        styleIds: Array.from(this.styleToGroups.keys()).sort((a, b) => a - b),
        styleCount: this.styleToGroups.size,
        totalPatches: this.totalPatches,
        groupCount: this.groups.length,
        patterns: Object.fromEntries(this.patterns.entries()),
        weights: Object.fromEntries(
          Array.from(this.styleToGroups.keys()).sort((a, b) => a - b).map((s) => [s, this.lastWeights[s]]),
        ),
      }),
      setPattern: (style: number, pattern: string) => {
        const ok = this.setPattern(style, pattern);
        if (ok) this.update(performance.now() * 0.001);
        return ok;
      },
      reset: () => {
        this.reset();
        this.update(performance.now() * 0.001);
      },
      getWeights: () =>
        Object.fromEntries(
          Array.from(this.styleToGroups.keys()).sort((a, b) => a - b).map((s) => [s, this.lastWeights[s]]),
        ),
    };
  }
}
