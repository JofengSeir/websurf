/** `func_dustmotes` 体积漂浮微尘粒子（单个加法 `BillboardQuadBatch` 合批，零额外 pass）。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from './entity-blocks.js';
import { BillboardQuadBatch, billboardBasisOf, type BillboardBasis } from './billboard-batch.js';
import { parseEntityColor } from './colors.js';
import type { EntityExtrasPvs } from './visibility.js';
import { makeGlowTexture } from './textures.js';

/** 与 `env_sprite` 同层（加法混合与顺序无关）。 */
const DUST_RENDER_ORDER = 12;
/** 全图微尘总粒子上限（1 次 draw call，锁定 320fps 预算）。 */
const MAX_TOTAL_MOTES = 384;
const MAX_PER_VOLUME = 128;
const MIN_PER_VOLUME = 6;
/** 加法混合下压低单颗亮度，避免 4 个重叠体积在拱门处洗白。 */
const ADDITIVE_GAIN = 0.34;

/** 实体体积在引擎 Y-up 世界空间中的包围盒。 */
export interface DustVolumeBox {
  mins: [number, number, number];
  maxs: [number, number, number];
}

/** 从 `entityIoJson` 提取全部 brush 实体体积的 Y-up 世界包围盒（`entityIndex → AABB`）。 */
export function parseEntityVolumeBoxes(entityIoJson?: string | null): Map<number, DustVolumeBox> {
  const out = new Map<number, DustVolumeBox>();
  if (!entityIoJson) return out;
  try {
    const payload = JSON.parse(entityIoJson) as {
      volumes?: Array<{
        index?: number;
        brushes?: Array<{ mins?: number[]; maxs?: number[] }>;
      }>;
    };
    const vols = payload.volumes;
    if (!Array.isArray(vols)) return out;
    for (const v of vols) {
      if (typeof v?.index !== 'number' || !Array.isArray(v.brushes) || v.brushes.length === 0) {
        continue;
      }
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (const b of v.brushes) {
        if (!Array.isArray(b?.mins) || !Array.isArray(b?.maxs) || b.mins.length < 3 || b.maxs.length < 3) {
          continue;
        }
        if (b.mins[0] < minX) minX = b.mins[0];
        if (b.mins[1] < minY) minY = b.mins[1];
        if (b.mins[2] < minZ) minZ = b.mins[2];
        if (b.maxs[0] > maxX) maxX = b.maxs[0];
        if (b.maxs[1] > maxY) maxY = b.maxs[1];
        if (b.maxs[2] > maxZ) maxZ = b.maxs[2];
      }
      if (Number.isFinite(minX) && Number.isFinite(maxX)) {
        out.set(v.index, {
          mins: [minX, minY, minZ],
          maxs: [maxX, maxY, maxZ],
        });
      }
    }
  } catch {
    // 非法 JSON 静默忽略
  }
  return out;
}

export interface DustMoteVolume {
  entityIndex: number;
  mins: [number, number, number];
  maxs: [number, number, number];
  center: [number, number, number];
  radius: number;
  color: THREE.Color;
  spawnRate: number;
  sizeMin: number;
  sizeMax: number;
  lifetimeMin: number;
  lifetimeMax: number;
  speedMax: number;
  distMax: number;
  frozen: boolean;
  active?: boolean;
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

/** 从实体键值块收集启用的 `func_dustmotes` 体积。 */
export function collectDustMoteVolumes(
  blocks: EntityBlockRecords,
  volumeBoxes?: Map<number, DustVolumeBox>,
): DustMoteVolume[] {
  const out: DustMoteVolume[] = [];
  for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
    const block = blocks[entityIndex];
    const cls = (block['classname'] ?? '').toLowerCase();
    if (cls !== 'func_dustmotes') continue;
    const active = (kv(block, 'startdisabled', 'StartDisabled') ?? '0').trim() !== '1';

    let mins: [number, number, number];
    let maxs: [number, number, number];
    const box = volumeBoxes?.get(entityIndex);
    if (box) {
      mins = box.mins;
      maxs = box.maxs;
    } else {
      const originRaw = kv(block, 'origin');
      if (!originRaw) continue;
      const src = parseVec3(originRaw, [0, 0, 0]);
      // Source Z-up → 引擎 Y-up：(y, z, x)
      const cx = src[1];
      const cy = src[2];
      const cz = src[0];
      mins = [cx - 64, cy - 64, cz - 64];
      maxs = [cx + 64, cy + 64, cz + 64];
    }

    const cx = (mins[0] + maxs[0]) * 0.5;
    const cy = (mins[1] + maxs[1]) * 0.5;
    const cz = (mins[2] + maxs[2]) * 0.5;
    const dx = Math.max(1, maxs[0] - mins[0]) * 0.5;
    const dy = Math.max(1, maxs[1] - mins[1]) * 0.5;
    const dz = Math.max(1, maxs[2] - mins[2]) * 0.5;
    const radius = Math.sqrt(dx * dx + dy * dy + dz * dz);

    const color = new THREE.Color();
    parseEntityColor(kv(block, 'color', 'Color'), kv(block, 'alpha', 'Alpha'), color);

    const spawnRate = Math.max(1, numKv(block, 'spawnrate', 'SpawnRate', 12));
    const sizeMin = Math.max(0.5, numKv(block, 'sizemin', 'SizeMin', 4));
    const sizeMax = Math.max(sizeMin, numKv(block, 'sizemax', 'SizeMax', 12));
    const lifetimeMin = Math.max(0.5, numKv(block, 'lifetimemin', 'LifetimeMin', 3));
    const lifetimeMax = Math.max(lifetimeMin, numKv(block, 'lifetimemax', 'LifetimeMax', 5));
    const speedMax = Math.max(0, numKv(block, 'speedmax', 'SpeedMax', 16));
    const distMax = Math.max(128, numKv(block, 'distmax', 'DistMax', 2048));
    const frozen = (kv(block, 'frozen', 'Frozen') ?? '0').trim() === '1';

    out.push({
      entityIndex,
      mins,
      maxs,
      center: [cx, cy, cz],
      radius,
      color,
      spawnRate,
      sizeMin,
      sizeMax,
      lifetimeMin,
      lifetimeMax,
      speedMax,
      distMax,
      frozen,
      active,
    });
  }
  return out;
}

interface MoteParticle {
  u0: number;
  v0: number;
  w0: number;
  vx: number;
  vy: number;
  vz: number;
  halfSize: number;
  life: number;
  phase0: number;
  swayFreq: number;
  swayPhase: number;
}

interface CompiledVolume {
  vol: DustMoteVolume;
  initialActive: boolean;
  slotStart: number;
  particles: MoteParticle[];
  spanX: number;
  spanY: number;
  spanZ: number;
  /** 体积中心所在 PVS cluster；null = 未查询。 */
  cluster: number | null;
  wasVisible: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 全部 `func_dustmotes` 体积共享 1 个加法 `BillboardQuadBatch`（1 次 draw call）。 */
export class DustMotes {
  readonly root = new THREE.Group();
  readonly count: number;
  private readonly texture: THREE.Texture;
  private readonly batch: BillboardQuadBatch;
  private readonly volumes: CompiledVolume[] = [];
  private readonly basis: BillboardBasis = { rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
  private readonly camPos = new THREE.Vector3();
  private elapsed = 0;

  resetRoundState(): void {
    for (const entry of this.volumes) entry.vol.active = entry.initialActive;
  }

  setEntityActive(index: number, active: boolean): boolean {
    const entry = this.volumes.find(v => v.vol.entityIndex === index);
    if (!entry) return false;
    entry.vol.active = active;
    return true;
  }

  constructor(vols: DustMoteVolume[]) {
    this.root.name = 'entity-extras:dustmotes';
    this.count = vols.length;
    this.texture = makeGlowTexture();

    // 先按各体积的 spawnRate × 平均寿命估算粒子数，超全局上限时按比例压缩。
    const desired = vols.map((v) => {
      const avgLife = (v.lifetimeMin + v.lifetimeMax) * 0.5;
      return Math.min(MAX_PER_VOLUME, Math.max(MIN_PER_VOLUME, Math.round(v.spawnRate * avgLife * 0.28)));
    });
    const sumDesired = desired.reduce((a, b) => a + b, 0);
    const scale = sumDesired > MAX_TOTAL_MOTES ? MAX_TOTAL_MOTES / sumDesired : 1;

    let totalSlots = 0;
    for (let i = 0; i < vols.length; i++) {
      const vol = vols[i];
      const n = Math.max(2, Math.floor(desired[i] * scale));
      const rng = mulberry32(vol.entityIndex * 2654435761 + 17);
      const particles: MoteParticle[] = [];
      for (let p = 0; p < n; p++) {
        const life = vol.lifetimeMin + (vol.lifetimeMax - vol.lifetimeMin) * rng();
        const size = vol.sizeMin + (vol.sizeMax - vol.sizeMin) * rng();
        const spd = vol.frozen ? 0 : vol.speedMax * (0.25 + 0.75 * rng());
        // Source c_func_dust.cpp 口径：func_dustmotes 粒子为三维各向同性随机漂移，不强加向上浮力。
        const theta = rng() * Math.PI * 2;
        const uz = rng() * 2 - 1;
        const rHoriz = Math.sqrt(Math.max(0, 1 - uz * uz));
        particles.push({
          u0: rng(),
          v0: rng(),
          w0: rng(),
          vx: Math.cos(theta) * rHoriz * spd,
          vy: uz * spd,
          vz: Math.sin(theta) * rHoriz * spd,
          halfSize: size * 0.5,
          life,
          phase0: rng(),
          swayFreq: 0.45 + rng() * 0.7,
          swayPhase: rng() * Math.PI * 2,
        });
      }
      this.volumes.push({
        vol,
        initialActive: vol.active !== false,
        slotStart: totalSlots,
        particles,
        spanX: Math.max(1, vol.maxs[0] - vol.mins[0]),
        spanY: Math.max(1, vol.maxs[1] - vol.mins[1]),
        spanZ: Math.max(1, vol.maxs[2] - vol.mins[2]),
        cluster: null,
        wasVisible: true,
      });
      totalSlots += n;
    }

    this.batch = new BillboardQuadBatch(
      this.texture,
      Math.max(1, totalSlots),
      DUST_RENDER_ORDER,
      'additive',
    );
    this.batch.mesh.name = 'dustmotes-batch';
    this.root.add(this.batch.mesh);
  }

  get draws(): number {
    return this.volumes.length > 0 ? this.batch.draws : 0;
  }

  update(camera: THREE.Camera, pvs: EntityExtrasPvs | null = null, dt = 1 / 64): void {
    if (this.volumes.length === 0) return;
    this.elapsed += Math.max(0, Math.min(0.1, dt));
    const t = this.elapsed;

    billboardBasisOf(camera, this.basis);
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    const camX = this.camPos.x;
    const camY = this.camPos.y;
    const camZ = this.camPos.z;

    this.batch.begin();
    for (let i = 0; i < this.volumes.length; i++) {
      const entry = this.volumes[i];
      const vol = entry.vol;

      // 1. PVS 体积剔除
      let visible = vol.active !== false;
      if (pvs) {
        if (entry.cluster === null) {
          entry.cluster = pvs.getClusterAt({
            x: vol.center[0],
            y: vol.center[1],
            z: vol.center[2],
          });
        }
        if (entry.cluster >= 0 && !pvs.isVisible(entry.cluster)) {
          visible = false;
        }
      }

      // 2. DistMax 距离剔除与平滑淡出
      let distFade = 1;
      if (visible) {
        const dx = vol.center[0] - camX;
        const dy = vol.center[1] - camY;
        const dz = vol.center[2] - camZ;
        const maxD = vol.distMax + vol.radius;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > maxD * maxD) {
          visible = false;
        } else {
          const dist = Math.sqrt(distSq);
          const fadeStart = maxD * 0.75;
          if (dist > fadeStart) {
            distFade = Math.max(0, 1 - (dist - fadeStart) / Math.max(1, maxD - fadeStart));
          }
        }
      }

      if (!visible) {
        if (entry.wasVisible) {
          for (let p = 0; p < entry.particles.length; p++) {
            this.batch.collapseAt(entry.slotStart + p);
          }
          entry.wasVisible = false;
        }
        continue;
      }
      entry.wasVisible = true;

      const baseR = vol.color.r * ADDITIVE_GAIN * distFade;
      const baseG = vol.color.g * ADDITIVE_GAIN * distFade;
      const baseB = vol.color.b * ADDITIVE_GAIN * distFade;
      const minX = vol.mins[0];
      const minY = vol.mins[1];
      const minZ = vol.mins[2];

      for (let p = 0; p < entry.particles.length; p++) {
        const pt = entry.particles[p];
        const phase = (pt.phase0 + t / pt.life) % 1;
        const lifeFade = Math.sin(Math.PI * phase);
        const age = phase * pt.life;

        let u = (pt.u0 + (pt.vx * age) / entry.spanX) % 1;
        if (u < 0) u += 1;
        let v = (pt.v0 + (pt.vy * age) / entry.spanY) % 1;
        if (v < 0) v += 1;
        let w = (pt.w0 + (pt.vz * age) / entry.spanZ) % 1;
        if (w < 0) w += 1;

        const sway = vol.frozen ? 0 : Math.sin(t * pt.swayFreq + pt.swayPhase) * 3.5;
        const px = minX + u * entry.spanX + sway;
        const py = minY + v * entry.spanY;
        const pz = minZ + w * entry.spanZ + sway * 0.6;

        this.batch.billboardAt(
          entry.slotStart + p,
          px,
          py,
          pz,
          pt.halfSize,
          pt.halfSize,
          this.basis,
          baseR * lifeFade,
          baseG * lifeFade,
          baseB * lifeFade,
          1,
        );
      }
    }
    this.batch.end(true);
  }

  dispose(): void {
    this.batch.dispose();
    this.texture.dispose();
    this.root.clear();
  }
}
