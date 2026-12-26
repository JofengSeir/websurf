/** `env_lightglow`（体积光晕）与 `env_sun`（天空太阳圆盘与大气日晕），合并为单个加法 quad batch。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from './entity-blocks.js';
import { BillboardQuadBatch, billboardBasisOf, type BillboardBasis } from './billboard-batch.js';
import { parseEntityColor } from './colors.js';
import type { EntityExtrasPvs } from './visibility.js';
import { makeGlowTexture } from './textures.js';

const LIGHTGLOW_RENDER_ORDER = 12;

export interface LightGlowEntity {
  entityIndex: number;
  origin: [number, number, number];
  halfWidth: number;
  halfHeight: number;
  minDist: number;
  maxDist: number;
  outerMaxDist: number;
  color: THREE.Color;
  visible: boolean;
}

export interface SunEntity {
  entityIndex: number;
  /** 从观察者指向太阳的单位向量（Y-up）。 */
  dir: [number, number, number];
  /** 太阳本体半角尺寸（相对距离倍率）。 */
  discScale: number;
  /** 外层大气日晕半角尺寸。 */
  overlayScale: number;
  discColor: THREE.Color;
  overlayColor: THREE.Color;
}

function kv(block: Record<string, string>, lowerKey: string, exactKey?: string): string | undefined {
  return block[lowerKey] ?? (exactKey ? block[exactKey] : undefined);
}

function numKv(block: Record<string, string>, lowerKey: string, exactKey: string, fallback: number): number {
  const raw = kv(block, lowerKey, exactKey);
  if (raw === undefined) return fallback;
  const v = Number.parseFloat(raw);
  return Number.isFinite(v) ? v : fallback;
}

/** Source `pitch yaw roll`（度）→ 指向太阳的 Y-up 单位向量。 */
function sunDirectionFromAngles(pitchDeg: number, yawDeg: number): [number, number, number] {
  const p = (pitchDeg * Math.PI) / 180;
  const y = (yawDeg * Math.PI) / 180;
  // Source forward: (cos(p)*cos(y), cos(p)*sin(y), -sin(p))；映射至 Y-up (srcY, srcZ, srcX)。
  const cp = Math.cos(p);
  const srcX = cp * Math.cos(y);
  const srcY = cp * Math.sin(y);
  const srcZ = -Math.sin(p);
  const len = Math.hypot(srcY, srcZ, srcX) || 1;
  return [srcY / len, srcZ / len, srcX / len];
}

/** 从实体键值块收集 `env_lightglow` 与 `env_sun`。 */
export function collectLightGlowsAndSuns(blocks: EntityBlockRecords): {
  glows: LightGlowEntity[];
  suns: SunEntity[];
} {
  const glows: LightGlowEntity[] = [];
  const suns: SunEntity[] = [];

  for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
    const block = blocks[entityIndex];
    const cls = (block['classname'] ?? '').toLowerCase();
    if (cls === 'env_lightglow') {
      const src = parseVec3(block['origin'], [0, 0, 0]);
      const vSize = Math.max(4, numKv(block, 'verticalglowsize', 'VerticalGlowSize', 30));
      const hSize = Math.max(4, numKv(block, 'horizontalglowsize', 'HorizontalGlowSize', 30));
      const minDist = Math.max(0, numKv(block, 'mindist', 'MinDist', 500));
      const maxDist = Math.max(minDist + 1, numKv(block, 'maxdist', 'MaxDist', 0));
      const outerMaxDist = Math.max(0, numKv(block, 'outermaxdist', 'OuterMaxDist', 0));
      const color = new THREE.Color();
      parseEntityColor(kv(block, 'rendercolor'), kv(block, 'renderamt'), color);
      const hdrRaw = numKv(block, 'hdrcolorscale', 'HDRColorScale', 1);
      const hdrScale = Math.min(2.0, Math.max(0.2, hdrRaw));
      // env_lightglow 是柔和大气光晕，轻微压低峰值防止多灯重叠洗白。
      color.multiplyScalar(hdrScale * 0.62);
      glows.push({
        entityIndex,
        origin: [src[1], src[2], src[0]],
        halfWidth: hSize,
        halfHeight: vSize,
        minDist,
        maxDist: numKv(block, 'maxdist', 'MaxDist', 0) > 0 ? maxDist : 0,
        outerMaxDist,
        color,
        visible: true,
      });
    } else if (cls === 'env_sun') {
      const angles = parseVec3(kv(block, 'angles'), [0, 0, 0]);
      const pitchRaw = kv(block, 'pitch');
      const pitch = pitchRaw !== undefined && Number.isFinite(Number.parseFloat(pitchRaw))
        ? Number.parseFloat(pitchRaw)
        : angles[0];
      // env_sun 的 pitch/angles 通常指向「太阳照射方向」或太阳所在方位；use_angles=1 时直接沿 angles 指向太阳。
      const useAngles = (kv(block, 'use_angles') ?? '0').trim() === '1';
      const dir = sunDirectionFromAngles(useAngles ? angles[0] : -Math.abs(pitch), angles[1]);
      // 确保太阳位于地平线上方（避免部分地图 pitch 符号约定相反导致太阳落到地底）。
      if (dir[1] < -0.05) {
        dir[0] = -dir[0];
        dir[1] = -dir[1];
        dir[2] = -dir[2];
      }
      const size = Math.max(4, Math.min(120, numKv(block, 'size', 'size', 16)));
      const overlaySize = Math.max(size, Math.min(240, numKv(block, 'overlaysize', 'overlaysize', size * 2.2)));
      const hdrScale = Math.min(2.0, Math.max(0.25, numKv(block, 'hdrcolorscale', 'HDRColorScale', 1)));
      const discColor = new THREE.Color();
      parseEntityColor(kv(block, 'rendercolor'), undefined, discColor, [255, 240, 210]);
      discColor.multiplyScalar(hdrScale * 0.85);
      const overlayColor = new THREE.Color();
      parseEntityColor(kv(block, 'overlaycolor'), undefined, overlayColor, [255, 225, 180]);
      overlayColor.multiplyScalar(hdrScale * 0.32);
      suns.push({
        entityIndex,
        dir,
        discScale: size * 0.0022,
        overlayScale: overlaySize * 0.0042,
        discColor,
        overlayColor,
      });
    }
  }
  return { glows, suns };
}

/** `env_lightglow` + `env_sun` 统一渲染器（1 次加法 draw call）。 */
export class LightGlows {
  readonly root = new THREE.Group();
  readonly glowCount: number;
  readonly sunCount: number;
  private readonly glows: LightGlowEntity[];
  private readonly suns: SunEntity[];
  private readonly slotByEntity = new Map<number, number>();
  private readonly texture: THREE.Texture;
  private readonly batch: BillboardQuadBatch;
  private readonly basis: BillboardBasis = { rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
  private readonly camPos = new THREE.Vector3();
  private clusters: Int32Array | null = null;

  constructor(glows: LightGlowEntity[], suns: SunEntity[]) {
    this.glows = glows;
    this.suns = suns;
    this.glowCount = glows.length;
    this.sunCount = suns.length;
    this.root.name = 'entity-extras:lightglows';
    for (let i = 0; i < glows.length; i++) {
      this.slotByEntity.set(glows[i].entityIndex, i);
    }
    // 每个 env_sun 占 2 槽（太阳本体 + 外圈大气散射日晕）。
    const capacity = Math.max(1, glows.length + suns.length * 2);
    this.texture = makeGlowTexture(128);
    this.batch = new BillboardQuadBatch(this.texture, capacity, LIGHTGLOW_RENDER_ORDER, 'additive');
    this.batch.mesh.name = 'lightglows-batch';
    this.root.add(this.batch.mesh);
  }

  get draws(): number {
    return this.glowCount + this.sunCount > 0 ? this.batch.draws : 0;
  }

  setEntityVisible(entityIndex: number, visible: boolean): boolean {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot === undefined) return false;
    this.glows[slot].visible = visible;
    return true;
  }

  update(camera: THREE.Camera, pvs: EntityExtrasPvs | null = null): void {
    if (this.glows.length === 0 && this.suns.length === 0) return;
    if (pvs && !this.clusters && this.glows.length > 0) {
      this.clusters = new Int32Array(this.glows.length);
      for (let i = 0; i < this.glows.length; i++) {
        const o = this.glows[i].origin;
        this.clusters[i] = pvs.getClusterAt({ x: o[0], y: o[1], z: o[2] });
      }
    }

    billboardBasisOf(camera, this.basis);
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    const cx = this.camPos.x;
    const cy = this.camPos.y;
    const cz = this.camPos.z;
    const farDist = Math.min(24000, ((camera as THREE.PerspectiveCamera).far || 18000) * 0.72);

    this.batch.begin();
    for (let i = 0; i < this.glows.length; i++) {
      const g = this.glows[i];
      const pvsCulled = pvs !== null && this.clusters !== null && this.clusters[i] >= 0 && !pvs.isVisible(this.clusters[i]);
      if (!g.visible || pvsCulled) {
        this.batch.collapseAt(i);
        continue;
      }
      const dx = g.origin[0] - cx;
      const dy = g.origin[1] - cy;
      const dz = g.origin[2] - cz;
      const dist = Math.hypot(dx, dy, dz);

      // Source CEnvLightGlow 距离衰减语义：MinDist 内平滑淡出，OuterMaxDist 外淡出。
      let fade = 1.0;
      if (g.minDist > 0 && dist < g.minDist) {
        const t = Math.max(0, Math.min(1, dist / g.minDist));
        fade *= t * t;
      }
      if (g.outerMaxDist > g.maxDist && dist > g.maxDist) {
        const t = 1 - Math.max(0, Math.min(1, (dist - g.maxDist) / (g.outerMaxDist - g.maxDist)));
        fade *= t;
      } else if (g.maxDist > 0 && g.outerMaxDist <= 0 && dist > g.maxDist) {
        fade = 0;
      }
      if (fade <= 0.005) {
        this.batch.collapseAt(i);
        continue;
      }
      this.batch.billboardAt(
        i,
        g.origin[0],
        g.origin[1],
        g.origin[2],
        g.halfWidth,
        g.halfHeight,
        this.basis,
        g.color.r * fade,
        g.color.g * fade,
        g.color.b * fade,
        1,
      );
    }

    const sunBase = this.glows.length;
    for (let i = 0; i < this.suns.length; i++) {
      const s = this.suns[i];
      const sx = cx + s.dir[0] * farDist;
      const sy = cy + s.dir[1] * farDist;
      const sz = cz + s.dir[2] * farDist;
      const rDisc = farDist * s.discScale;
      const rHalo = farDist * s.overlayScale;
      this.batch.billboardAt(
        sunBase + i * 2,
        sx,
        sy,
        sz,
        rHalo,
        rHalo,
        this.basis,
        s.overlayColor.r,
        s.overlayColor.g,
        s.overlayColor.b,
        1,
      );
      this.batch.billboardAt(
        sunBase + i * 2 + 1,
        sx,
        sy,
        sz,
        rDisc,
        rDisc,
        this.basis,
        s.discColor.r,
        s.discColor.g,
        s.discColor.b,
        1,
      );
    }
    this.batch.end(true);
  }

  dispose(): void {
    this.batch.dispose();
    this.texture.dispose();
    this.root.clear();
  }
}
