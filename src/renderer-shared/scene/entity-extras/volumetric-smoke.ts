/** CS:S / CS:GO 大气烟雾、蒸汽与尘云实体统一渲染器：`env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud`（单 draw call 柔和云团合批）。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from '../particles.js';
import { BillboardQuadBatch, billboardBasisOf, type BillboardBasis } from './billboard-batch.js';
import { parseEntityColor } from './colors.js';
import type { DustVolumeBox } from './dustmotes.js';
import type { EntityExtrasPvs } from './index.js';
import { makeSmokeCloudTexture } from './textures.js';

const SMOKE_RENDER_ORDER = 11;
const MAX_TOTAL_PUFFS = 420;
const MAX_PER_EMITTER = 56;
const MIN_PER_EMITTER = 6;

export type SmokeEmitterKind = 'smokestack' | 'steam' | 'smoketrail' | 'smokevolume' | 'dustcloud';

export interface VolumetricSmokeEmitter {
  entityIndex: number;
  kind: SmokeEmitterKind;
  active: boolean;
  /** 发射源或体积中心（Y-up）。 */
  origin: [number, number, number];
  /** 发射方向（单位向量，Y-up；体积类为 [0, 1, 0]）。 */
  dir: [number, number, number];
  /** 体积类包围盒（Y-up）；点发射类为 null。 */
  box: DustVolumeBox | null;
  baseSpread: number;
  spreadSpeed: number;
  speed: number;
  startSize: number;
  endSize: number;
  lifetime: number;
  rate: number;
  windX: number;
  windZ: number;
  twist: number;
  distMax: number;
  color1: THREE.Color;
  color2: THREE.Color;
  alpha: number;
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

function anglesToYupDir(anglesRaw: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!anglesRaw) return fallback;
  const [pitchDeg, yawDeg] = parseVec3(anglesRaw, [0, 0, 0]);
  const p = (pitchDeg * Math.PI) / 180;
  const y = (yawDeg * Math.PI) / 180;
  const cp = Math.cos(p);
  const srcX = cp * Math.cos(y);
  const srcY = cp * Math.sin(y);
  const srcZ = -Math.sin(p);
  const len = Math.hypot(srcY, srcZ, srcX) || 1;
  return [srcY / len, srcZ / len, srcX / len];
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

/** 从实体键值块收集 `env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud`。 */
export function collectVolumetricSmokeEmitters(
  blocks: EntityBlockRecords,
  volumeBoxes?: Map<number, DustVolumeBox>,
): VolumetricSmokeEmitter[] {
  const out: VolumetricSmokeEmitter[] = [];
  for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
    const block = blocks[entityIndex];
    const cls = (block['classname'] ?? '').toLowerCase();
    if (
      cls !== 'env_smokestack'
      && cls !== 'env_steam'
      && cls !== 'env_smoketrail'
      && cls !== 'func_smokevolume'
      && cls !== 'func_dustcloud'
    ) {
      continue;
    }

    if (cls === 'env_smokestack' || cls === 'env_steam') {
      const src = parseVec3(kv(block, 'origin'), [0, 0, 0]);
      const origin: [number, number, number] = [src[1], src[2], src[0]];
      const initialState = (kv(block, 'initialstate', 'InitialState') ?? '1').trim() !== '0';
      const speed = Math.max(8, numKv(block, 'speed', 'Speed', cls === 'env_steam' ? 120 : 30));
      const jetLength = Math.max(24, numKv(block, 'jetlength', 'JetLength', cls === 'env_steam' ? 80 : 180));
      const lifetime = Math.max(0.4, Math.min(12, jetLength / speed));
      const startSize = Math.max(2, numKv(block, 'startsize', 'StartSize', cls === 'env_steam' ? 8 : 20));
      const endSize = Math.max(startSize, numKv(block, 'endsize', 'EndSize', cls === 'env_steam' ? 28 : 50));
      const spreadSpeed = Math.max(0, numKv(block, 'spreadspeed', 'SpreadSpeed', 15));
      const baseSpread = Math.max(0, numKv(block, 'basespread', 'BaseSpread', cls === 'env_steam' ? 4 : 20));
      const rate = Math.max(1, numKv(block, 'rate', 'Rate', cls === 'env_steam' ? 26 : 16));
      const windSpeed = numKv(block, 'windspeed', 'WindSpeed', 0);
      const windAngleDeg = numKv(block, 'windangle', 'WindAngle', 0);
      const windRad = (windAngleDeg * Math.PI) / 180;
      const twist = numKv(block, 'twist', 'Twist', 0);
      const dir = cls === 'env_steam'
        ? anglesToYupDir(kv(block, 'angles'), [0, 1, 0])
        : anglesToYupDir(kv(block, 'angles'), [0, 1, 0]);
      // env_smokestack 默认向上飘升（未设 angles 时为 0 0 0，在 Source 中烟囱仍竖直向上）。
      const finalDir: [number, number, number] =
        cls === 'env_smokestack' && (!kv(block, 'angles') || kv(block, 'angles')?.trim() === '0 0 0')
          ? [0, 1, 0]
          : dir;
      const color1 = new THREE.Color();
      parseEntityColor(kv(block, 'rendercolor'), undefined, color1, [200, 205, 212]);
      const amtRaw = numKv(block, 'renderamt', 'renderamt', cls === 'env_steam' ? 140 : 165);
      const alpha = Math.min(0.65, Math.max(0.06, (amtRaw / 255) * 0.55));
      out.push({
        entityIndex,
        kind: cls === 'env_steam' ? 'steam' : 'smokestack',
        active: initialState,
        origin,
        dir: finalDir,
        box: null,
        baseSpread,
        spreadSpeed,
        speed,
        startSize,
        endSize,
        lifetime,
        rate,
        windX: Math.sin(windRad) * windSpeed,
        windZ: Math.cos(windRad) * windSpeed,
        twist,
        distMax: 3200,
        color1,
        color2: color1.clone(),
        alpha,
      });
    } else if (cls === 'env_smoketrail') {
      const src = parseVec3(kv(block, 'origin'), [0, 0, 0]);
      const origin: [number, number, number] = [src[1], src[2], src[0]];
      const minSpd = Math.max(0, numKv(block, 'minspeed', 'minspeed', 15));
      const maxSpd = Math.max(minSpd, numKv(block, 'maxspeed', 'maxspeed', 25));
      const speed = (minSpd + maxSpd) * 0.5;
      const lifetime = Math.max(0.05, Math.min(10, numKv(block, 'lifetime', 'lifetime', 2.5)));
      const startSize = Math.max(1, numKv(block, 'startsize', 'startsize', 15));
      const endSize = Math.max(1, numKv(block, 'endsize', 'endsize', 45));
      const rate = Math.max(2, numKv(block, 'spawnrate', 'spawnrate', 16));
      const spawnRadius = Math.max(0, numKv(block, 'spawnradius', 'spawnradius', 8));
      const color1 = new THREE.Color();
      const color2 = new THREE.Color();
      parseEntityColor(kv(block, 'startcolor', 'startcolor'), undefined, color1, [160, 165, 175]);
      parseEntityColor(kv(block, 'endcolor', 'endcolor'), undefined, color2, [90, 95, 105]);
      const opacity = numKv(block, 'opacity', 'opacity', 0.5);
      const alpha = Math.min(0.45, Math.max(0.06, opacity * 0.45));
      out.push({
        entityIndex,
        kind: 'smoketrail',
        active: true,
        origin,
        dir: [0, 1, 0],
        box: null,
        baseSpread: spawnRadius,
        spreadSpeed: speed > 0 ? 10 : 0,
        speed,
        startSize,
        endSize,
        lifetime,
        rate,
        windX: 0,
        windZ: 0,
        twist: speed > 0 ? 12 : 0,
        distMax: 2800,
        color1,
        color2,
        alpha,
      });
    } else if (cls === 'func_smokevolume') {
      const box = volumeBoxes?.get(entityIndex);
      if (!box) continue;
      const active = (kv(block, 'startdisabled', 'StartDisabled') ?? '0').trim() !== '1';
      const cx = (box.mins[0] + box.maxs[0]) * 0.5;
      const cy = (box.mins[1] + box.maxs[1]) * 0.5;
      const cz = (box.mins[2] + box.maxs[2]) * 0.5;
      const drawWidth = Math.max(16, Math.min(240, numKv(block, 'particledrawwidth', 'ParticleDrawWidth', 120)));
      const moveSpeed = Math.max(0, numKv(block, 'movementspeed', 'MovementSpeed', 10));
      const density = Math.max(0.05, Math.min(1, numKv(block, 'density', 'Density', 1)));
      const color1 = new THREE.Color();
      const color2 = new THREE.Color();
      parseEntityColor(kv(block, 'color1', 'Color1'), undefined, color1, [160, 165, 175]);
      parseEntityColor(kv(block, 'color2', 'Color2'), undefined, color2, [120, 128, 140]);
      out.push({
        entityIndex,
        kind: 'smokevolume',
        active,
        origin: [cx, cy, cz],
        dir: [0, 1, 0],
        box,
        baseSpread: 0,
        spreadSpeed: moveSpeed,
        speed: moveSpeed,
        startSize: drawWidth * 0.85,
        endSize: drawWidth * 1.15,
        lifetime: 6.5,
        rate: 10,
        windX: 0,
        windZ: 0,
        twist: numKv(block, 'rotationspeed', 'RotationSpeed', 10),
        distMax: 3600,
        color1,
        color2,
        alpha: Math.min(0.45, Math.max(0.08, density * 0.32)),
      });
    } else if (cls === 'func_dustcloud') {
      const box = volumeBoxes?.get(entityIndex);
      if (!box) continue;
      const active = (kv(block, 'startdisabled', 'StartDisabled') ?? '0').trim() !== '1';
      const cx = (box.mins[0] + box.maxs[0]) * 0.5;
      const cy = (box.mins[1] + box.maxs[1]) * 0.5;
      const cz = (box.mins[2] + box.maxs[2]) * 0.5;
      const sizeMin = Math.max(8, numKv(block, 'sizemin', 'SizeMin', 64));
      const sizeMax = Math.max(sizeMin, Math.min(320, numKv(block, 'sizemax', 'SizeMax', 140)));
      const lifeMin = Math.max(1, numKv(block, 'lifetimemin', 'LifetimeMin', 3));
      const lifeMax = Math.max(lifeMin, numKv(block, 'lifetimemax', 'LifetimeMax', 6));
      const speedMax = Math.max(0, numKv(block, 'speedmax', 'SpeedMax', 14));
      const distMax = Math.max(256, numKv(block, 'distmax', 'DistMax', 2400));
      const color1 = new THREE.Color();
      parseEntityColor(kv(block, 'color', 'Color'), undefined, color1, [160, 155, 145]);
      const alphaRaw = numKv(block, 'alpha', 'Alpha', 45);
      const alpha = Math.min(0.42, Math.max(0.05, (alphaRaw / 255) * 0.72));
      out.push({
        entityIndex,
        kind: 'dustcloud',
        active,
        origin: [cx, cy, cz],
        dir: [0, 1, 0],
        box,
        baseSpread: 0,
        spreadSpeed: speedMax,
        speed: speedMax,
        startSize: sizeMin,
        endSize: sizeMax,
        lifetime: (lifeMin + lifeMax) * 0.5,
        rate: Math.max(4, numKv(block, 'spawnrate', 'SpawnRate', 24)),
        windX: 0,
        windZ: 0,
        twist: 0,
        distMax,
        color1,
        color2: color1.clone(),
        alpha,
      });
    }
  }
  return out;
}

interface PuffSeed {
  phase0: number;
  u0: number;
  v0: number;
  w0: number;
  spreadAngle: number;
  spreadMag: number;
  colorMix: number;
  sizeJitter: number;
}

interface CompiledSmokeEmitter {
  emitter: VolumetricSmokeEmitter;
  slotStart: number;
  puffs: PuffSeed[];
  /** 正交基向量，用于点发射类垂直于 dir 的扩散。 */
  sideA: [number, number, number];
  sideB: [number, number, number];
  cluster: number | null;
  wasVisible: boolean;
}

function orthoBasis(dir: readonly [number, number, number]): {
  a: [number, number, number];
  b: [number, number, number];
} {
  const ref = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let ax = dir[1] * ref[2] - dir[2] * ref[1];
  let ay = dir[2] * ref[0] - dir[0] * ref[2];
  let az = dir[0] * ref[1] - dir[1] * ref[0];
  const aLen = Math.hypot(ax, ay, az) || 1;
  ax /= aLen; ay /= aLen; az /= aLen;
  const bx = dir[1] * az - dir[2] * ay;
  const by = dir[2] * ax - dir[0] * az;
  const bz = dir[0] * ay - dir[1] * ax;
  return { a: [ax, ay, az], b: [bx, by, bz] };
}

export class VolumetricSmoke {
  readonly root = new THREE.Group();
  readonly count: number;
  private readonly emitters: CompiledSmokeEmitter[] = [];
  private readonly byEntity = new Map<number, CompiledSmokeEmitter>();
  private readonly texture: THREE.Texture;
  private readonly batch: BillboardQuadBatch;
  private readonly basis: BillboardBasis = { rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
  private readonly camPos = new THREE.Vector3();
  private elapsed = 0;

  constructor(emitters: VolumetricSmokeEmitter[]) {
    this.root.name = 'entity-extras:volumetric-smoke';
    this.count = emitters.length;
    this.texture = makeSmokeCloudTexture(128);

    const desired = emitters.map((e) => {
      if (e.box) {
        const vol =
          Math.max(32, e.box.maxs[0] - e.box.mins[0])
          * Math.max(32, e.box.maxs[1] - e.box.mins[1])
          * Math.max(32, e.box.maxs[2] - e.box.mins[2]);
        const est = Math.round(Math.cbrt(vol) / 14);
        return Math.min(MAX_PER_EMITTER, Math.max(MIN_PER_EMITTER, est));
      }
      return Math.min(MAX_PER_EMITTER, Math.max(MIN_PER_EMITTER, Math.round(e.rate * e.lifetime * 0.45)));
    });
    const totalDesired = desired.reduce((a, b) => a + b, 0);
    const scale = totalDesired > MAX_TOTAL_PUFFS ? MAX_TOTAL_PUFFS / totalDesired : 1;

    let totalSlots = 0;
    for (let i = 0; i < emitters.length; i++) {
      const e = emitters[i];
      const n = Math.max(4, Math.floor(desired[i] * scale));
      const rng = mulberry32(e.entityIndex * 1597334677 + 31);
      const puffs: PuffSeed[] = [];
      for (let p = 0; p < n; p++) {
        puffs.push({
          phase0: (p + rng() * 0.7) / n,
          u0: rng(),
          v0: rng(),
          w0: rng(),
          spreadAngle: rng() * Math.PI * 2,
          spreadMag: 0.3 + 0.7 * rng(),
          colorMix: rng(),
          sizeJitter: 0.8 + 0.4 * rng(),
        });
      }
      const ortho = orthoBasis(e.dir);
      const compiled: CompiledSmokeEmitter = {
        emitter: e,
        slotStart: totalSlots,
        puffs,
        sideA: ortho.a,
        sideB: ortho.b,
        cluster: null,
        wasVisible: true,
      };
      this.emitters.push(compiled);
      this.byEntity.set(e.entityIndex, compiled);
      totalSlots += n;
    }

    this.batch = new BillboardQuadBatch(this.texture, Math.max(1, totalSlots), SMOKE_RENDER_ORDER, 'normal');
    this.batch.mesh.name = 'volumetric-smoke-batch';
    this.root.add(this.batch.mesh);
  }

  get draws(): number {
    return this.emitters.length > 0 ? this.batch.draws : 0;
  }

  setEntityActive(entityIndex: number, active: boolean): boolean {
    const item = this.byEntity.get(entityIndex);
    if (!item) return false;
    item.emitter.active = active;
    return true;
  }

  isEntityActive(entityIndex: number): boolean | null {
    const item = this.byEntity.get(entityIndex);
    return item ? item.emitter.active : null;
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    const item = this.byEntity.get(entityIndex);
    if (!item) return;
    const base = item.emitter as VolumetricSmokeEmitter & { baseOrigin?: [number, number, number] };
    if (!base.baseOrigin) {
      base.baseOrigin = [item.emitter.origin[0], item.emitter.origin[1], item.emitter.origin[2]];
    }
    item.emitter.origin[0] = base.baseOrigin[0] + offset[0];
    item.emitter.origin[1] = base.baseOrigin[1] + offset[1];
    item.emitter.origin[2] = base.baseOrigin[2] + offset[2];
    item.cluster = null;
  }

  update(camera: THREE.Camera, pvs: EntityExtrasPvs | null = null, dt = 1 / 64): void {
    if (this.emitters.length === 0) return;
    this.elapsed += Math.max(0, Math.min(0.1, dt));
    const t = this.elapsed;

    billboardBasisOf(camera, this.basis);
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    const camX = this.camPos.x;
    const camY = this.camPos.y;
    const camZ = this.camPos.z;

    this.batch.begin();
    for (let i = 0; i < this.emitters.length; i++) {
      const entry = this.emitters[i];
      const e = entry.emitter;

      let visible = e.active;
      if (visible && pvs) {
        if (entry.cluster === null) {
          entry.cluster = pvs.getClusterAt({ x: e.origin[0], y: e.origin[1], z: e.origin[2] });
        }
        if (entry.cluster >= 0 && !pvs.isVisible(entry.cluster)) visible = false;
      }

      let distFade = 1;
      if (visible) {
        const dx = e.origin[0] - camX;
        const dy = e.origin[1] - camY;
        const dz = e.origin[2] - camZ;
        const dist = Math.hypot(dx, dy, dz);
        if (dist > e.distMax) {
          visible = false;
        } else if (dist > e.distMax * 0.72) {
          distFade = Math.max(0, 1 - (dist - e.distMax * 0.72) / (e.distMax * 0.28));
        }
      }

      if (!visible) {
        if (entry.wasVisible) {
          for (let p = 0; p < entry.puffs.length; p++) {
            this.batch.collapseAt(entry.slotStart + p);
          }
          entry.wasVisible = false;
        }
        continue;
      }
      entry.wasVisible = true;

      if (e.box) {
        const minX = e.box.mins[0];
        const minY = e.box.mins[1];
        const minZ = e.box.mins[2];
        const spanX = Math.max(1, e.box.maxs[0] - minX);
        const spanY = Math.max(1, e.box.maxs[1] - minY);
        const spanZ = Math.max(1, e.box.maxs[2] - minZ);
        for (let p = 0; p < entry.puffs.length; p++) {
          const pf = entry.puffs[p];
          const phase = (pf.phase0 + t / e.lifetime) % 1;
          const lifeFade = Math.sin(Math.PI * phase);
          const drift = e.speed * (phase - 0.5);
          const px = minX + pf.u0 * spanX + Math.cos(pf.spreadAngle + t * 0.25) * drift;
          const py = minY + pf.v0 * spanY + Math.sin(pf.spreadAngle * 0.7 + t * 0.18) * drift * 0.5;
          const pz = minZ + pf.w0 * spanZ + Math.sin(pf.spreadAngle + t * 0.25) * drift;
          const halfSize = (e.startSize + (e.endSize - e.startSize) * phase) * 0.5 * pf.sizeJitter;
          const r = e.color1.r + (e.color2.r - e.color1.r) * pf.colorMix;
          const g = e.color1.g + (e.color2.g - e.color1.g) * pf.colorMix;
          const b = e.color1.b + (e.color2.b - e.color1.b) * pf.colorMix;
          this.batch.billboardAt(
            entry.slotStart + p,
            px,
            py,
            pz,
            halfSize,
            halfSize,
            this.basis,
            r,
            g,
            b,
            e.alpha * lifeFade * distFade,
          );
        }
      } else {
        for (let p = 0; p < entry.puffs.length; p++) {
          const pf = entry.puffs[p];
          const phase = (pf.phase0 + t / e.lifetime) % 1;
          const age = phase * e.lifetime;
          // 快速淡入 + 尾部柔和消散
          const fadeIn = Math.min(1, phase / 0.16);
          const fadeOut = Math.pow(Math.max(0, 1 - phase), 1.35);
          const lifeFade = fadeIn * fadeOut;

          const angle = pf.spreadAngle + (e.twist * Math.PI * age) / 180;
          const radial = (e.baseSpread + e.spreadSpeed * age) * pf.spreadMag;
          const ca = Math.cos(angle) * radial;
          const sa = Math.sin(angle) * radial;
          const travel = e.speed * age;

          const px = e.origin[0] + e.dir[0] * travel + entry.sideA[0] * ca + entry.sideB[0] * sa + e.windX * age;
          const py = e.origin[1] + e.dir[1] * travel + entry.sideA[1] * ca + entry.sideB[1] * sa;
          const pz = e.origin[2] + e.dir[2] * travel + entry.sideA[2] * ca + entry.sideB[2] * sa + e.windZ * age;
          const halfSize = (e.startSize + (e.endSize - e.startSize) * phase) * 0.5 * pf.sizeJitter;

          this.batch.billboardAt(
            entry.slotStart + p,
            px,
            py,
            pz,
            halfSize,
            halfSize,
            this.basis,
            e.color1.r,
            e.color1.g,
            e.color1.b,
            e.alpha * lifeFade * distFade,
          );
        }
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
