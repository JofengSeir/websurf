/** `env_sprite` / `env_sprite_clientside` 的 billboard 渲染（支持通用光晕与自定义 VMT 贴图）。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from '../particles.js';
import { sourceToWorld } from '../../../ts-shared/coords.js';
import { BillboardQuadBatch, billboardBasisOf, type BillboardBasis, type BillboardBlend } from './billboard-batch.js';
import { parseEntityColor } from './colors.js';
import { spriteStartsVisible } from './entity-state.js';
import type { RopeTextureSpec } from './ropes.js';
import { makeGlowTexture } from './textures.js';

/** `sprites/*` 的世界基准尺寸（HU）：近似值，按模型家族常见纹理边长给出。找不到的模型退回 `DEFAULT_SPRITE_BASE_SIZE`。 */
const MODEL_BASE_SIZE: Record<string, number> = {
  'sprites/glow01.spr': 64,
  'sprites/glow07.vmt': 128,
  'sprites/light_glow02.vmt': 64,
  'sprites/glow_test01b.vmt': 128,
  'sprites/glow.vmt': 64,
  'sprites/halo.vmt': 128,
};

const DEFAULT_SPRITE_BASE_SIZE = 64;
/** 画在透明光效层（lasers 13）前；同层内加法与顺序无关。 */
const SPRITE_RENDER_ORDER = 12;
const SPRITE_IGNOREZ_RENDER_ORDER = 20;

function normalizeSpriteModelName(raw: string): string {
  let s = raw.trim().replace(/\\/g, '/').toLowerCase();
  while (s.startsWith('/')) s = s.slice(1);
  if (s.startsWith('materials/')) s = s.slice('materials/'.length);
  if (s.endsWith('.vmt')) s = s.slice(0, -4);
  return s;
}

/** 一条 `env_sprite`（已换算到 Y-up 世界坐标）。 */
export interface SpriteEntity {
  /** 实体块下标（= `vbsp_entity_index`，运行期 ShowSprite/HideSprite 按它寻址）。 */
  entityIndex: number;
  /** `CSprite::Spawn` 的初态（见 `entity-state.ts`）：有 targetname 且未置 bit0 ⇒ false。 */
  startVisible: boolean;
  /** 世界坐标（Y-up，HU）。 */
  origin: [number, number, number];
  /** 世界宽度（HU，= 纹理/模型基准宽 × `scale`）。 */
  width: number;
  /** 世界高度（HU，= 纹理/模型基准高 × `scale`）。 */
  height: number;
  /** 线性空间颜色（`rendercolor × renderamt/255`）。 */
  color: THREE.Color;
  /** `model` 键原文（仅用于诊断/面板）。 */
  model: string;
  /** 归一化后的材质名（用于在 `customMaterials` 表中查自定义贴图）。 */
  normalizedModel: string;
  /** Source `rendermode`（4 = TransAlpha，5 = Additive，9 = WorldGlow）。 */
  rendermode: number;
  /** VMT `$ignorez 1`：忽略深度测试并豁免 PVS 遮挡剔除。 */
  ignorez: boolean;
  /** 多帧 VTF 动画帧数（单帧为 1）。 */
  frameCount: number;
  /** 单帧纹理宽（像素，用于半 texel UV 内缩避免邻帧渗色）。 */
  texWidth: number;
  /** 动画帧率（fps，来源 `framerate` 键）。 */
  framerate: number;
}

/** 从实体键值块里收集 `env_sprite` / `env_sprite_clientside`。 */
export function collectSpriteEntities(
  blocks: EntityBlockRecords,
  customMaterials?: Map<string, RopeTextureSpec>,
): SpriteEntity[] {
  const out: SpriteEntity[] = [];
  for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
    const block = blocks[entityIndex];
    const cls = block['classname'];
    if (cls !== 'env_sprite' && cls !== 'env_sprite_clientside') continue;
    const src = parseVec3(block['origin'], [0, 0, 0]);
    const model = (block['model'] ?? '').trim();
    const normalizedModel = normalizeSpriteModelName(model);
    const scaleRaw = Number.parseFloat(block['scale'] ?? '');
    const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;
    const rendermodeRaw = Number.parseInt(block['rendermode'] ?? '0', 10);
    const rendermode = Number.isFinite(rendermodeRaw) ? rendermodeRaw : 0;

    const customSpec = customMaterials?.get(normalizedModel);
    let baseW = MODEL_BASE_SIZE[model] ?? DEFAULT_SPRITE_BASE_SIZE;
    let baseH = baseW;
    if (customSpec) {
      baseW = customSpec.texWidth > 0 ? customSpec.texWidth : 256;
      baseH = customSpec.texHeight > 0 ? customSpec.texHeight : baseW;
    }
    const fpsRaw = Number.parseFloat(block['framerate'] ?? '10');
    const framerate = Number.isFinite(fpsRaw) && fpsRaw > 0 ? Math.min(60, Math.max(0.1, fpsRaw)) : 10;

    const color = new THREE.Color();
    parseEntityColor(block['rendercolor'], block['renderamt'], color);
    const hdrRaw = Number.parseFloat(block['hdrcolorscale'] ?? block['HDRColorScale'] ?? '');
    const hdrScale = Number.isFinite(hdrRaw) && hdrRaw > 0 ? Math.min(2.0, Math.max(0.2, hdrRaw)) : 1;
    if (hdrScale !== 1) color.multiplyScalar(hdrScale);

    // Source Z-up → 引擎 Y-up：world = (src.y, src.z, src.x)。
    out.push({
      entityIndex,
      startVisible: spriteStartsVisible(block),
      origin: sourceToWorld(src),
      width: baseW * scale,
      height: baseH * scale,
      color,
      model,
      normalizedModel,
      rendermode,
      ignorez: customSpec?.ignorez === true,
      frameCount: customSpec?.frameCount ?? 1,
      texWidth: baseW,
      framerate,
    });
  }
  return out;
}

interface SpriteBatchGroup {
  batch: BillboardQuadBatch;
  /** 指向 `SpriteGlows.entities` 的下标列表（与 batch 槽位 1:1 对应）。 */
  entityIndices: number[];
}

interface DynamicSpriteEntry {
  sprite: THREE.Sprite;
  material: THREE.SpriteMaterial;
  baseOrigin: [number, number, number];
  origin: [number, number, number];
  width: number;
  height: number;
  rendermode: number;
  visible: boolean;
}

/** 一整类 `env_sprite`：通用光晕合 1 个加法 quad batch，每种自定义 VMT 贴图各自合 1 个 quad batch。 */
export class SpriteGlows {
  readonly root = new THREE.Group();
  /** 采到的实体数（含尺寸为 0 的，仍算「已覆盖」）。 */
  readonly count: number;
  private readonly entities: SpriteEntity[];
  private readonly baseOrigins: [number, number, number][];
  private readonly customMaterials?: Map<string, RopeTextureSpec>;
  /** 每个实体的当前可见性（初值来自 `startVisible`，之后由 I/O 改）。 */
  private readonly visible: boolean[];
  /** `entityIndex → entities 数组下标`；运行期 ShowSprite/HideSprite 用。 */
  private readonly slotByEntity = new Map<number, number>();
  private readonly dynamicSprites = new Map<number, DynamicSpriteEntry>();
  private readonly movedSlots = new Set<number>();
  private positionsDirty = false;
  private glowTexture: THREE.Texture | null;
  private readonly groups: SpriteBatchGroup[] = [];
  private readonly basis: BillboardBasis = { rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
  private readonly lastBasis: BillboardBasis = { rx: Number.NaN, ry: Number.NaN, rz: Number.NaN, ux: Number.NaN, uy: Number.NaN, uz: Number.NaN };
  private lastVisHash = -1;
  private lastVisibleSprites = -1;
  private elapsed = 0;
  private lastAnimHash = -1;
  private clusters: Int32Array | null = null;

  constructor(entities: SpriteEntity[], customMaterials?: Map<string, RopeTextureSpec>) {
    this.entities = entities;
    this.baseOrigins = entities.map((e) => [e.origin[0], e.origin[1], e.origin[2]]);
    this.customMaterials = customMaterials;
    this.count = entities.length;
    this.visible = entities.map((e) => e.startVisible);
    for (let i = 0; i < entities.length; i++) this.slotByEntity.set(entities[i].entityIndex, i);
    this.root.name = 'entity-sprites';

    const glowIndices: number[] = [];
    const customBuckets = new Map<string, { spec: RopeTextureSpec; blend: BillboardBlend; alphaTest: number; ignorez: boolean; indices: number[] }>();

    for (let i = 0; i < entities.length; i++) {
      const e = entities[i];
      const spec = customMaterials?.get(e.normalizedModel);
      if (!spec) {
        glowIndices.push(i);
        continue;
      }
      const isAdditive = spec.additive || e.rendermode === 5 || e.rendermode === 9;
      const blend: BillboardBlend = isAdditive ? 'additive' : 'normal';
      const alphaTest = !isAdditive && (spec.alphaTest > 0 || e.rendermode === 4)
        ? (spec.alphaTest > 0 ? spec.alphaTest : 0.5)
        : 0;
      const ignorez = e.ignorez;
      const key = `${e.normalizedModel}|${blend}|${alphaTest.toFixed(2)}|${ignorez ? 1 : 0}`;
      let bucket = customBuckets.get(key);
      if (!bucket) {
        bucket = { spec, blend, alphaTest, ignorez, indices: [] };
        customBuckets.set(key, bucket);
      }
      bucket.indices.push(i);
    }

    if (glowIndices.length > 0) {
      this.glowTexture = makeGlowTexture();
      const batch = new BillboardQuadBatch(
        this.glowTexture,
        glowIndices.length,
        SPRITE_RENDER_ORDER,
        'additive',
      );
      this.root.add(batch.mesh);
      this.groups.push({ batch, entityIndices: glowIndices });
    } else {
      this.glowTexture = null;
    }

    for (const bucket of customBuckets.values()) {
      const batch = new BillboardQuadBatch(
        bucket.spec.texture,
        bucket.indices.length,
        bucket.ignorez ? SPRITE_IGNOREZ_RENDER_ORDER : SPRITE_RENDER_ORDER,
        bucket.blend,
        bucket.alphaTest,
        bucket.ignorez,
        true,
      );
      this.root.add(batch.mesh);
      this.groups.push({ batch, entityIndices: bucket.indices });
    }
  }

  get draws(): number {
    let total = 0;
    for (const g of this.groups) total += g.batch.draws;
    for (const dyn of this.dynamicSprites.values()) if (dyn.sprite.visible) total++;
    return total;
  }

  /** 当前点亮（未被 HideSprite/TurnOff 关掉）的 sprite 数。 */
  get visibleCount(): number {
    let n = 0;
    for (const on of this.visible) if (on) n++;
    for (const dyn of this.dynamicSprites.values()) if (dyn.visible) n++;
    return n;
  }

  private ensureGlowTexture(): THREE.Texture {
    if (!this.glowTexture) this.glowTexture = makeGlowTexture();
    return this.glowTexture;
  }

  /** 运行期 `ShowSprite` / `HideSprite` / `ToggleSprite`；未知下标返回 false。 */
  setEntityVisible(entityIndex: number, visible: boolean): boolean {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) {
      this.visible[slot] = visible;
      return true;
    }
    const dyn = this.dynamicSprites.get(entityIndex);
    if (dyn) {
      dyn.visible = visible;
      dyn.sprite.visible = visible;
      return true;
    }
    return false;
  }

  isEntityVisible(entityIndex: number): boolean | null {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) return this.visible[slot];
    const dyn = this.dynamicSprites.get(entityIndex);
    return dyn ? dyn.visible : null;
  }

  resetRoundState(): void {
    for (let i = 0; i < this.entities.length; i++) {
      const entity = this.entities[i];
      this.visible[i] = entity.startVisible;
      for (let axis = 0; axis < 3; axis++) entity.origin[axis] = this.baseOrigins[i][axis];
    }
    this.movedSlots.clear();
    this.clusters = null;
    this.positionsDirty = true;
    this.elapsed = 0;
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) {
      const base = this.baseOrigins[slot];
      const entity = this.entities[slot];
      entity.origin[0] = base[0] + offset[0];
      entity.origin[1] = base[1] + offset[1];
      entity.origin[2] = base[2] + offset[2];
      this.movedSlots.add(slot);
      this.positionsDirty = true;
      return;
    }
    const dyn = this.dynamicSprites.get(entityIndex);
    if (dyn) {
      dyn.origin[0] = dyn.baseOrigin[0] + offset[0];
      dyn.origin[1] = dyn.baseOrigin[1] + offset[1];
      dyn.origin[2] = dyn.baseOrigin[2] + offset[2];
      dyn.sprite.position.set(dyn.origin[0], dyn.origin[1], dyn.origin[2]);
    }
  }

  cloneEntity(srcIndex: number, dstIndex: number, offset: readonly [number, number, number]): boolean {
    const srcSlot = this.slotByEntity.get(srcIndex);
    if (srcSlot === undefined) return false;
    if (this.dynamicSprites.has(dstIndex)) this.removeEntity(dstIndex);
    const src = this.entities[srcSlot];
    const srcBase = this.baseOrigins[srcSlot];
    const spec = this.customMaterials?.get(src.normalizedModel);
    const isAdditive = !spec || spec.additive || src.rendermode === 5 || src.rendermode === 9;
    const alphaTest = spec && !isAdditive && (spec.alphaTest > 0 || src.rendermode === 4)
      ? (spec.alphaTest > 0 ? spec.alphaTest : 0.5)
      : 0;
    const map = spec ? spec.texture : this.ensureGlowTexture();
    const material = new THREE.SpriteMaterial({
      map,
      color: src.color.clone(),
      blending: isAdditive ? THREE.AdditiveBlending : THREE.NormalBlending,
      transparent: true,
      depthTest: !src.ignorez,
      depthWrite: false,
      toneMapped: false,
      alphaTest,
    });
    const sprite = new THREE.Sprite(material);
    sprite.renderOrder = src.ignorez ? SPRITE_IGNOREZ_RENDER_ORDER : SPRITE_RENDER_ORDER;
    sprite.userData.vbspNoCull = true;
    sprite.visible = src.startVisible;
    const baseOrigin: [number, number, number] = [
      srcBase[0] + offset[0],
      srcBase[1] + offset[1],
      srcBase[2] + offset[2],
    ];
    const origin: [number, number, number] = [baseOrigin[0], baseOrigin[1], baseOrigin[2]];
    sprite.position.set(origin[0], origin[1], origin[2]);
    sprite.scale.set(Math.max(0, src.width), Math.max(0, src.height), 1);
    this.root.add(sprite);
    this.dynamicSprites.set(dstIndex, {
      sprite,
      material,
      baseOrigin,
      origin,
      width: src.width,
      height: src.height,
      rendermode: src.rendermode,
      visible: src.startVisible,
    });
    return true;
  }

  removeEntity(entityIndex: number): boolean {
    const dyn = this.dynamicSprites.get(entityIndex);
    if (!dyn) return false;
    this.root.remove(dyn.sprite);
    dyn.material.dispose();
    this.dynamicSprites.delete(entityIndex);
    return true;
  }

  update(
    camera: THREE.Camera,
    pvs: { isVisible(clusterId: number): boolean; getClusterAt(pos: { x: number; y: number; z: number }): number } | null = null,
    dt = 0,
  ): void {
    if (dt > 0 && Number.isFinite(dt)) this.elapsed += Math.min(0.1, dt);
    if (pvs && !this.clusters) {
      this.clusters = new Int32Array(this.entities.length);
      for (let i = 0; i < this.entities.length; i++) {
        const o = this.entities[i].origin;
        this.clusters[i] = pvs.getClusterAt({ x: o[0], y: o[1], z: o[2] });
      }
      this.movedSlots.clear();
    } else if (pvs && this.clusters && this.movedSlots.size > 0) {
      for (const slot of this.movedSlots) {
        const o = this.entities[slot].origin;
        this.clusters[slot] = pvs.getClusterAt({ x: o[0], y: o[1], z: o[2] });
      }
      this.movedSlots.clear();
    }
    const camPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    if (this.dynamicSprites.size > 0) {
      for (const dyn of this.dynamicSprites.values()) {
        const pvsCulled = pvs !== null && (() => {
          const cluster = pvs.getClusterAt({ x: dyn.origin[0], y: dyn.origin[1], z: dyn.origin[2] });
          return cluster >= 0 && !pvs.isVisible(cluster);
        })();
        dyn.sprite.visible = dyn.visible && !pvsCulled;
        if (!dyn.sprite.visible) continue;
        let w = Math.max(0, dyn.width);
        let h = Math.max(0, dyn.height);
        if (dyn.rendermode === 3 || dyn.rendermode === 9) {
          const dist = Math.hypot(dyn.origin[0] - camPos.x, dyn.origin[1] - camPos.y, dyn.origin[2] - camPos.z);
          const distBoost = 1 + Math.min(1.6, dist / 900);
          w *= distBoost;
          h *= distBoost;
        }
        dyn.sprite.scale.set(w, h, 1);
      }
    }
    billboardBasisOf(camera, this.basis);
    let visHash = 0;
    let animHash = 0;
    let visCount = 0;
    for (let i = 0; i < this.entities.length; i++) {
      const pvsCulled = !this.entities[i].ignorez && pvs !== null && this.clusters !== null && this.clusters[i] >= 0 && !pvs.isVisible(this.clusters[i]);
      if (this.visible[i] && !pvsCulled) {
        visCount++;
        visHash = (visHash * 31 + (i + 1)) | 0;
        const fc = this.entities[i].frameCount;
        if (fc > 1) {
          const frame = Math.floor(this.elapsed * this.entities[i].framerate) % fc;
          animHash = (animHash * 31 + frame + 1) | 0;
        }
      }
    }
    const b = this.basis;
    const lb = this.lastBasis;
    const basisSame =
      Math.abs(b.rx - lb.rx) < 1e-6
      && Math.abs(b.ry - lb.ry) < 1e-6
      && Math.abs(b.rz - lb.rz) < 1e-6
      && Math.abs(b.ux - lb.ux) < 1e-6
      && Math.abs(b.uy - lb.uy) < 1e-6
      && Math.abs(b.uz - lb.uz) < 1e-6;
    const animChanged = animHash !== this.lastAnimHash;
    if (!this.positionsDirty && !animChanged && visHash === this.lastVisHash && visCount === this.lastVisibleSprites && (visCount === 0 || basisSame)) {
      return;
    }

    const visChanged = this.positionsDirty || visHash !== this.lastVisHash;
    this.positionsDirty = false;
    for (const group of this.groups) {
      group.batch.begin();
      for (let slot = 0; slot < group.entityIndices.length; slot++) {
        const i = group.entityIndices[slot];
        const entity = this.entities[i];
        const pvsCulled = !entity.ignorez && pvs !== null && this.clusters !== null && this.clusters[i] >= 0 && !pvs.isVisible(this.clusters[i]);
        if (!this.visible[i] || pvsCulled) {
          group.batch.collapseAt(slot);
          continue;
        }
        let halfW = Math.max(0, entity.width) * 0.5;
        let halfH = Math.max(0, entity.height) * 0.5;
        // Source rendermode 3 (Glow) / 9 (WorldGlow)：远距适度保底缩放，避免路灯光晕在远处缩成亚像素闪烁。
        if (entity.rendermode === 3 || entity.rendermode === 9) {
          const dist = Math.hypot(
            entity.origin[0] - camPos.x,
            entity.origin[1] - camPos.y,
            entity.origin[2] - camPos.z,
          );
          const distBoost = 1 + Math.min(1.6, dist / 900);
          halfW *= distBoost;
          halfH *= distBoost;
        }
        const uv = entity.frameCount > 1
          ? (() => {
              const fc = entity.frameCount;
              const frame = Math.floor(this.elapsed * entity.framerate) % fc;
              const stripW = Math.max(1, entity.texWidth * fc);
              const pad = 0.5 / stripW;
              return {
                u0: frame / fc + pad,
                v0: 1,
                u1: (frame + 1) / fc - pad,
                v1: 0,
              };
            })()
          : undefined;
        group.batch.billboardAt(
          slot,
          entity.origin[0],
          entity.origin[1],
          entity.origin[2],
          halfW,
          halfH,
          this.basis,
          entity.color.r,
          entity.color.g,
          entity.color.b,
          1,
          uv,
        );
      }
      group.batch.end(visChanged, animChanged);
    }

    this.lastVisHash = visHash;
    this.lastAnimHash = animHash;
    this.lastVisibleSprites = visCount;
    lb.rx = b.rx; lb.ry = b.ry; lb.rz = b.rz;
    lb.ux = b.ux; lb.uy = b.uy; lb.uz = b.uz;
  }

  dispose(): void {
    for (const g of this.groups) g.batch.dispose();
    for (const dyn of this.dynamicSprites.values()) dyn.material.dispose();
    this.dynamicSprites.clear();
    this.glowTexture?.dispose();
    this.root.clear();
  }
}
