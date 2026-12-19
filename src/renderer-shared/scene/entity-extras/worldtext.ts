/** 地图 point_worldtext 的纹理图集、运行期更新与朝向基选择。 */

import * as THREE from 'three';
import { parseVec3, type EntityBlockRecords } from '../particles.js';
import {
  BillboardQuadBatch,
  billboardBasisOf,
  type BillboardBasis,
  type BillboardUv,
} from './billboard-batch.js';
import { parseEntityColorAlpha } from './colors.js';
import type { WorldTextUpdate } from '../../../ts-shared/entity/types.js';

const WORLDTEXT_RENDER_ORDER = 11;
const DEFAULT_TEXT_SIZE = 10;
const DEG_TO_RAD = Math.PI / 180;
const ATLAS_WIDTH = 2048;
const ATLAS_PAD = 4;
const MIN_PX_HEIGHT = 24;
const MAX_PX_HEIGHT = 160;
const MAX_ATLAS_HEIGHT = 4096;

const FONT_STACKS = [
  '"Segoe UI", "Microsoft YaHei", Arial, sans-serif',
  'Georgia, "Times New Roman", serif',
  '"Courier New", Consolas, monospace',
  'Impact, "Arial Black", sans-serif',
] as const;

/** 地图中的一个文本实体；字段保留地图键的原始单位，颜色在线性空间，`alpha` 为 0..1。 */
export interface WorldTextEntity {
  entityIndex: number;
  origin: [number, number, number];
  /** 地图 `angles` 键（Source pitch/yaw/roll，度）；`orientation` 为 0 时的实体自身朝向。 */
  angles: [number, number, number];
  message: string;
  textSize: number;
  color: THREE.Color;
  alpha: number;
  textSpacingX: number;
  textSpacingY: number;
  orientation: number;
  font: number;
  rainbow: boolean;
}

interface MeasuredText {
  entity: WorldTextEntity;
  px: number;
  font: string;
  lines: string[];
  spacingPx: number;
  lineStepPx: number;
  width: number;
  height: number;
}

interface WorldTextQuad {
  entity: WorldTextEntity;
  x: number;
  y: number;
  z: number;
  halfWidth: number;
  halfHeight: number;
  color: THREE.Color;
  /** 实体自身朝向基（`orientation` 0）；1/2 每帧改用相机基。 */
  ownBasis: BillboardBasis;
  uv: BillboardUv;
}

function parseFinite(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFlag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/**
 * `orientation` 0 的实体自身朝向：按 Source `AngleVectors` 由 `angles` 取 right 与 up，
 * 再把 Source Z-up 向量按 (y, z, x) 换到本工程 Y-up 世界（与实体 origin 的换轴同口径）。
 */
export function worldTextEntityBasis(
  angles: readonly [number, number, number],
  out: BillboardBasis,
): BillboardBasis {
  const sp = Math.sin(angles[0] * DEG_TO_RAD);
  const cp = Math.cos(angles[0] * DEG_TO_RAD);
  const sy = Math.sin(angles[1] * DEG_TO_RAD);
  const cy = Math.cos(angles[1] * DEG_TO_RAD);
  const sr = Math.sin(angles[2] * DEG_TO_RAD);
  const cr = Math.cos(angles[2] * DEG_TO_RAD);
  const rx = -sr * sp * cy + cr * sy;
  const ry = -sr * sp * sy - cr * cy;
  const rz = -sr * cp;
  const ux = cr * sp * cy + sr * sy;
  const uy = cr * sp * sy - sr * cy;
  const uz = cr * cp;
  out.rx = ry;
  out.ry = rz;
  out.rz = rx;
  out.ux = uy;
  out.uy = uz;
  out.uz = ux;
  return out;
}

function nextPow2(value: number): number {
  let result = 1;
  while (result < value) result *= 2;
  return result;
}

/** 文本实体对应的像素字号（受图集上下限约束）。 */
export function worldTextPixelHeight(textSize: number): number {
  return Math.min(MAX_PX_HEIGHT, Math.max(MIN_PX_HEIGHT, Math.round(textSize * 4)));
}

/** 字体编号按现有粗体样式选择稳定的无外部字体栈。 */
export function worldTextFontCss(textSize: number, font: number): string {
  const stack = FONT_STACKS[Math.abs(Math.trunc(font)) % FONT_STACKS.length] ?? FONT_STACKS[0];
  return `600 ${worldTextPixelHeight(textSize)}px ${stack}`;
}

export function collectWorldTextEntities(blocks: EntityBlockRecords): WorldTextEntity[] {
  const result: WorldTextEntity[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.classname !== 'point_worldtext') continue;
    const src = parseVec3(block.origin, [0, 0, 0]);
    const srcAngles = parseVec3(block.angles, [0, 0, 0]);
    const parsedSize = parseFinite(block.textsize, DEFAULT_TEXT_SIZE);
    const textSize = parsedSize > 0 ? parsedSize : DEFAULT_TEXT_SIZE;
    const color = new THREE.Color();
    const alpha = parseEntityColorAlpha(block.color ?? block.rendercolor, block.renderamt, color);
    result.push({
      entityIndex: i,
      origin: [src[1], src[2], src[0]],
      angles: [srcAngles[0], srcAngles[1], srcAngles[2]],
      message: (block.message ?? '').trim(),
      textSize,
      color,
      alpha,
      textSpacingX: parseFinite(block.textspacingX, 0),
      textSpacingY: parseFinite(block.textspacingY, 0),
      orientation: Math.trunc(parseFinite(block.orientation, 0)),
      font: Math.trunc(parseFinite(block.font, 0)),
      rainbow: parseFlag(block.rainbow),
    });
  }
  return result;
}

type Canvas2dLike = HTMLCanvasElement | OffscreenCanvas;
type Canvas2dContextLike = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** 同时兼容主线程与 OffscreenCanvas 渲染 Worker：Worker 中无 document，优先用 OffscreenCanvas。 */
function createCanvas2d(width: number, height: number): { canvas: Canvas2dLike; ctx: Canvas2dContextLike } | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  return null;
}

function glyphs(text: string): string[] {
  return Array.from(text);
}

function lineWidthPx(ctx: Canvas2dContextLike, line: string, spacingPx: number): number {
  if (spacingPx === 0) return ctx.measureText(line).width;
  const chars = glyphs(line);
  let width = 0;
  for (const char of chars) width += ctx.measureText(char).width;
  return width + Math.max(0, chars.length - 1) * spacingPx;
}

function drawCenteredLine(
  ctx: Canvas2dContextLike,
  line: string,
  centerX: number,
  centerY: number,
  spacingPx: number,
  px: number,
): void {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(2, px / 10);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.fillStyle = '#ffffff';
  if (spacingPx === 0) {
    ctx.strokeText(line, centerX, centerY);
    ctx.fillText(line, centerX, centerY);
    return;
  }
  const chars = glyphs(line);
  const widths = chars.map((char) => ctx.measureText(char).width);
  const total = widths.reduce((sum, width) => sum + width, 0) + Math.max(0, chars.length - 1) * spacingPx;
  let cursor = centerX - total / 2;
  for (let i = 0; i < chars.length; i++) {
    const width = widths[i];
    const charCenter = cursor + width / 2;
    ctx.strokeText(chars[i], charCenter, centerY);
    ctx.fillText(chars[i], charCenter, centerY);
    cursor += width + spacingPx;
  }
}

/** 一组有运行时可变文本的公告板；更新文本或排版参数时按需重建软图集。 */
export class WorldTexts {
  readonly root = new THREE.Group();
  readonly count: number;
  private readonly entities: WorldTextEntity[];
  private readonly slots = new Map<number, number>();
  private texture: THREE.Texture | null = null;
  private batch: BillboardQuadBatch | null = null;
  private quads: WorldTextQuad[] = [];
  private readonly basis: BillboardBasis = { rx: 0, ry: 0, rz: 0, ux: 0, uy: 0, uz: 0 };
  private readonly uprightBasis: BillboardBasis = { rx: 0, ry: 0, rz: 0, ux: 0, uy: 0, uz: 0 };
  private readonly lastBasis: BillboardBasis = { rx: NaN, ry: NaN, rz: NaN, ux: NaN, uy: NaN, uz: NaN };
  private readonly scratchColor = new THREE.Color();
  private textDirty = true;
  private elapsed = 0;

  constructor(entities: readonly WorldTextEntity[]) {
    this.entities = entities.map((entity) => ({
      ...entity,
      origin: [...entity.origin] as [number, number, number],
      angles: [...entity.angles] as [number, number, number],
      color: entity.color.clone(),
    }));
    this.count = this.entities.length;
    for (let i = 0; i < this.entities.length; i++) this.slots.set(this.entities[i].entityIndex, i);
    this.rebuild();
  }

  get draws(): number {
    return this.batch ? 1 : 0;
  }

  /** 当前可绘制文本的四边形数。 */
  get visibleTextCount(): number {
    return this.quads.length;
  }

  /** 修改一个实体下标对应的文本样式；未知下标不分配资源并返回 false。 */
  setEntityText(entityIndex: number, update: Partial<WorldTextUpdate>): boolean {
    const slot = this.slots.get(entityIndex);
    if (slot === undefined) return false;
    const entity = this.entities[slot];
    let needsAtlas = false;
    let needsUpload = false;
    if (update.message !== undefined && update.message !== entity.message) {
      entity.message = update.message;
      needsAtlas = true;
    }
    if (update.textsize !== undefined) {
      const next = Number(update.textsize);
      if (Number.isFinite(next) && next > 0 && next !== entity.textSize) {
        entity.textSize = next;
        needsAtlas = true;
      }
    }
    if (update.textSpacingX !== undefined) {
      const next = Number(update.textSpacingX);
      if (Number.isFinite(next) && next !== entity.textSpacingX) {
        entity.textSpacingX = next;
        needsAtlas = true;
      }
    }
    if (update.textSpacingY !== undefined) {
      const next = Number(update.textSpacingY);
      if (Number.isFinite(next) && next !== entity.textSpacingY) {
        entity.textSpacingY = next;
        needsAtlas = true;
      }
    }
    if (update.font !== undefined) {
      const next = Number(update.font);
      if (Number.isFinite(next) && Math.trunc(next) !== entity.font) {
        entity.font = Math.trunc(next);
        needsAtlas = true;
      }
    }
    if (update.orientation !== undefined) {
      const next = Math.trunc(Number(update.orientation));
      if (Number.isFinite(next) && next !== entity.orientation) {
        entity.orientation = next;
        needsUpload = true;
      }
    }
    if (update.color !== undefined) {
      const alpha = parseEntityColorAlpha(update.color, undefined, this.scratchColor);
      if (!entity.color.equals(this.scratchColor) || alpha !== entity.alpha) {
        entity.color.copy(this.scratchColor);
        entity.alpha = alpha;
        needsUpload = true;
      }
    }
    if (update.rainbow !== undefined && update.rainbow !== entity.rainbow) {
      entity.rainbow = update.rainbow;
      needsUpload = true;
    }
    if (needsAtlas) this.rebuild();
    else if (needsUpload) this.textDirty = true;
    return true;
  }

  /**
   * 每帧推进：`orientation` 1 取相机基（正对屏幕）；2 取相机 right + 世界 Y（屏幕朝向但竖直对齐）；
   * 其余（含 0）取实体 `angles` 的自身朝向。文本中心始终在实体 origin。
   */
  update(camera: THREE.Camera, dt = 1 / 64): void {
    if (!this.batch) return;
    billboardBasisOf(camera, this.basis);
    const basisSame =
      Math.abs(this.basis.rx - this.lastBasis.rx) < 1e-6 &&
      Math.abs(this.basis.ry - this.lastBasis.ry) < 1e-6 &&
      Math.abs(this.basis.rz - this.lastBasis.rz) < 1e-6 &&
      Math.abs(this.basis.ux - this.lastBasis.ux) < 1e-6 &&
      Math.abs(this.basis.uy - this.lastBasis.uy) < 1e-6 &&
      Math.abs(this.basis.uz - this.lastBasis.uz) < 1e-6;
    let rainbow = false;
    for (let i = 0; i < this.quads.length; i++) {
      const quad = this.quads[i];
      if (quad.entity.rainbow) {
        rainbow = true;
        quad.color.setHSL((this.elapsed * 0.5 + i * 0.11) % 1, 1, 0.6);
      } else {
        quad.color.copy(quad.entity.color);
      }
    }
    if (rainbow) {
      const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
      this.elapsed = (this.elapsed + step) % 1000;
    }
    if (basisSame && !this.textDirty && !rainbow) return;
    this.batch.begin();
    for (let i = 0; i < this.quads.length; i++) {
      const quad = this.quads[i];
      let basis: BillboardBasis;
      if (quad.entity.orientation === 1) {
        basis = this.basis;
      } else if (quad.entity.orientation === 2) {
        const rb = this.uprightBasis;
        rb.rx = this.basis.rx;
        rb.ry = this.basis.ry;
        rb.rz = this.basis.rz;
        rb.ux = 0;
        rb.uy = 1;
        rb.uz = 0;
        basis = rb;
      } else {
        basis = quad.ownBasis;
      }
      this.batch.billboardAt(
        i,
        quad.x,
        quad.y,
        quad.z,
        quad.halfWidth,
        quad.halfHeight,
        basis,
        quad.color.r,
        quad.color.g,
        quad.color.b,
        quad.entity.alpha,
        quad.uv,
      );
    }
    this.batch.end(true);
    this.textDirty = false;
    Object.assign(this.lastBasis, this.basis);
  }

  dispose(): void {
    this.releaseBatch();
    this.quads = [];
    this.textDirty = true;
  }

  private releaseBatch(): void {
    if (this.batch) {
      this.root.remove(this.batch.mesh);
      this.batch.dispose();
    }
    this.batch = null;
    this.texture?.dispose();
    this.texture = null;
    this.root.clear();
    this.lastBasis.rx = NaN;
  }

  private rebuild(): void {
    this.releaseBatch();
    this.quads = [];
    this.textDirty = true;
    const drawable = this.entities.filter((entity) => entity.message.length > 0);
    if (drawable.length === 0) return;
    const measure = createCanvas2d(1, 1);
    if (!measure) return;
    const measureCtx = measure.ctx;
    const measured: MeasuredText[] = [];
    for (const entity of drawable) {
      const px = worldTextPixelHeight(entity.textSize);
      const font = worldTextFontCss(entity.textSize, entity.font);
      measureCtx.font = font;
      const spacingPx = entity.textSpacingX * (px / entity.textSize);
      const spacingYPx = entity.textSpacingY * (px / entity.textSize);
      const lines = entity.message.split('\n');
      let width = 0;
      for (const line of lines) {
        width = Math.max(width, lineWidthPx(measureCtx, line, spacingPx));
      }
      const height = lines.length * px + Math.max(0, lines.length - 1) * spacingYPx;
      measured.push({
        entity,
        px,
        font,
        lines,
        spacingPx,
        lineStepPx: px + spacingYPx,
        width: Math.ceil(width) + ATLAS_PAD * 2,
        height: Math.ceil(height) + ATLAS_PAD * 2,
      });
    }
    let cursorX = 0;
    let cursorY = 0;
    let rowHeight = 0;
    for (const item of measured) {
      if (cursorX > 0 && cursorX + item.width > ATLAS_WIDTH) {
        cursorX = 0;
        cursorY += rowHeight;
        rowHeight = 0;
      }
      cursorX += item.width;
      rowHeight = Math.max(rowHeight, item.height);
    }
    const usedHeight = cursorY + rowHeight;
    if (usedHeight <= 0) return;
    const atlasHeight = Math.min(MAX_ATLAS_HEIGHT, Math.max(64, nextPow2(usedHeight)));
    const surface = createCanvas2d(ATLAS_WIDTH, atlasHeight);
    if (!surface) return;
    const { canvas, ctx } = surface;
    cursorX = 0;
    cursorY = 0;
    rowHeight = 0;
    for (const item of measured) {
      if (cursorX > 0 && cursorX + item.width > ATLAS_WIDTH) {
        cursorX = 0;
        cursorY += rowHeight;
        rowHeight = 0;
      }
      const x = cursorX;
      const y = cursorY;
      cursorX += item.width;
      rowHeight = Math.max(rowHeight, item.height);
      ctx.font = item.font;
      const centerX = x + item.width / 2;
      for (let lineIndex = 0; lineIndex < item.lines.length; lineIndex++) {
        const centerY = y + item.height / 2 + (lineIndex - (item.lines.length - 1) / 2) * item.lineStepPx;
        drawCenteredLine(ctx, item.lines[lineIndex], centerX, centerY, item.spacingPx, item.px);
      }
      const worldHeight = item.entity.textSize * (item.height / item.px);
      const worldWidth = worldHeight * (item.width / item.height);
      const ownBasis: BillboardBasis = { rx: 0, ry: 0, rz: 0, ux: 0, uy: 0, uz: 0 };
      worldTextEntityBasis(item.entity.angles, ownBasis);
      this.quads.push({
        entity: item.entity,
        x: item.entity.origin[0],
        y: item.entity.origin[1],
        z: item.entity.origin[2],
        halfWidth: worldWidth / 2,
        halfHeight: worldHeight / 2,
        color: item.entity.color.clone(),
        ownBasis,
        uv: {
          u0: (x + 1) / ATLAS_WIDTH,
          u1: (x + item.width - 1) / ATLAS_WIDTH,
          v0: 1 - (y + item.height - 1) / atlasHeight,
          v1: 1 - (y + 1) / atlasHeight,
        },
      });
    }
    this.texture = new THREE.CanvasTexture(canvas as unknown as HTMLCanvasElement);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.batch = new BillboardQuadBatch(this.texture, this.quads.length, WORLDTEXT_RENDER_ORDER, 'normal');
    this.root.add(this.batch.mesh);
    this.lastBasis.rx = NaN;
  }
}
