/** CS:S / CS:GO 大气烟雾、蒸汽与尘云实体统一渲染器：`env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud`（单 draw call 柔和云团合批）。 */

import { isSmokeClass, smokeStartsActive } from '../../ts-shared/entity/smoke.js';
import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from './entity-blocks.js';
import { BillboardQuadBatch, billboardBasisOf, type BillboardBasis } from './billboard-batch.js';
import { parseEntityColor } from './colors.js';
import type { DustVolumeBox } from './dustmotes.js';
import type { EntityExtrasPvs } from './visibility.js';
import { makeSmokeCloudTexture } from './textures.js';
import {
  sourceAnglesDeg, sourceAnglesToWorldQuat, sourceToWorld, threeEulerToWorldQuat, worldQuatRotate,
  worldEulerRad, worldToSource, type WorldEulerRad,
} from '../../ts-shared/coords.js';

const SMOKE_RENDER_ORDER = 11;
const MAX_TOTAL_PUFFS = 420;
const MAX_PER_EMITTER = 56;
// 动态烟尾可能同时标示多条伤害轨迹，独立预留满密度实例，避免先发的烟团耗尽静态预算。
const DYNAMIC_PUFF_CAPACITY = 32 * MAX_PER_EMITTER;
const MIN_PER_EMITTER = 6;
const CLOUD_UV = { u0: 0, u1: 0.5, v0: 0, v1: 1 };
const TRAIL_UV = { u0: 0.5, u1: 1, v0: 0, v1: 1 };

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
  pivot?: [number, number, number];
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
  const angles = sourceAnglesDeg(...parseVec3(anglesRaw, [0, 0, 0]));
  return worldQuatRotate(sourceAnglesToWorldQuat(angles), [0, 0, 1]);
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
    if (!isSmokeClass(cls)) continue;
    const active = smokeStartsActive(cls, kv(block, 'initialstate', 'InitialState'), kv(block, 'startdisabled', 'StartDisabled'));

    if (cls === 'env_smokestack' || cls === 'env_steam') {
      const src = parseVec3(kv(block, 'origin'), [0, 0, 0]);
      const origin = sourceToWorld(src);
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
      const [windX, , windZ] = sourceToWorld([Math.cos(windRad) * windSpeed, Math.sin(windRad) * windSpeed, 0]);
      const twist = numKv(block, 'twist', 'Twist', 0);
      const dir = anglesToYupDir(kv(block, 'angles'), [0, 1, 0]);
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
        active,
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
        windX,
        windZ,
        twist,
        distMax: 3200,
        color1,
        color2: color1.clone(),
        alpha,
      });
    } else if (cls === 'env_smoketrail') {
      const src = parseVec3(kv(block, 'origin'), [0, 0, 0]);
      const origin = sourceToWorld(src);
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
      const alpha = Math.min(1, Math.max(0, opacity));
      out.push({
        entityIndex,
        kind: 'smoketrail',
        active,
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
        pivot: sourceToWorld(parseVec3(kv(block, 'origin'), worldToSource([cx, cy, cz]))),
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
        pivot: sourceToWorld(parseVec3(kv(block, 'origin'), worldToSource([cx, cy, cz]))),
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
  baseOrigin: [number, number, number];
  baseDir: [number, number, number];
  offset: THREE.Vector3;
  arm: THREE.Vector3;
  orientation: THREE.Quaternion;
  initialActive: boolean;
  initialAlpha: number;
  initialSize: number;
  slotStart: number;
  puffs: PuffSeed[];
  clonePuffs: PuffSeed[];
  /** 每个烟尾实例独占发射历史，模板只共享不可变的随机种子。 */
  trail?: { origin: [number, number, number]; size: number; alpha: number;
    dir: VolumetricSmokeEmitter['dir']; sideA: CompiledSmokeEmitter['sideA']; sideB: CompiledSmokeEmitter['sideB'] }[];
  lastUpdate?: number;
  lastOrigin?: [number, number, number];
  startedAt?: number;
  stoppedAt?: number;
  pauses?: [number, number][];
  detached?: boolean;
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
  private batch: BillboardQuadBatch;
  private detachedSlots = 0;
  private hasTailReserve = false;
  private readonly basis: BillboardBasis = { rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 };
  private readonly spin: BillboardBasis = { ...this.basis };
  private readonly trailTint = new THREE.Color();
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
      return Math.min(MAX_PER_EMITTER, Math.max(MIN_PER_EMITTER, Math.round(e.rate * e.lifetime * (e.kind === 'smoketrail' ? 1 : 0.45))));
    });
    const totalDesired = desired.reduce((a, b) => a + b, 0);
    const scale = totalDesired > MAX_TOTAL_PUFFS ? MAX_TOTAL_PUFFS / totalDesired : 1;

    let totalSlots = 0;
    for (let i = 0; i < emitters.length; i++) {
      const e = emitters[i];
      const n = Math.max(4, Math.floor(desired[i] * scale));
      const rng = mulberry32(e.entityIndex * 1597334677 + 31);
      const puffs: PuffSeed[] = [];
      // 模板副本使用独立预算，按发射率与寿命还原烟尾密度。
      const seedCount = e.kind === 'smoketrail' ? desired[i] : n;
      for (let p = 0; p < seedCount; p++) {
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
        baseOrigin: [...e.origin], baseDir: [...e.dir],
        offset: new THREE.Vector3(), orientation: new THREE.Quaternion(),
        arm: new THREE.Vector3(...e.origin).sub(new THREE.Vector3(...(e.pivot ?? e.origin))),
        initialActive: e.active,
        initialAlpha: e.alpha,
        initialSize: e.startSize,
        slotStart: totalSlots,
        puffs: seedCount === n ? puffs : puffs.slice(0, n),
        clonePuffs: puffs,
        sideA: ortho.a,
        sideB: ortho.b,
        cluster: null,
        wasVisible: true,
      };
      this.emitters.push(compiled);
      this.byEntity.set(e.entityIndex, compiled);
      totalSlots += n;
    }

    this.batch = new BillboardQuadBatch(this.texture, totalSlots + DYNAMIC_PUFF_CAPACITY, SMOKE_RENDER_ORDER, 'normal');
    this.batch.mesh.name = 'volumetric-smoke-batch';
    this.root.add(this.batch.mesh);
  }

  get draws(): number {
    return this.emitters.length > 0 ? this.batch.draws : 0;
  }

  resetRoundState(): void {
    for (let i = this.emitters.length - 1; i >= this.count; i--) {
      this.byEntity.delete(this.emitters[i].emitter.entityIndex);
      this.releaseAt(i);
    }
    for (const item of this.emitters) {
      item.emitter.active = item.initialActive;
      item.emitter.alpha = item.initialAlpha;
      item.emitter.startSize = item.initialSize;
      this.setEntityOffset(item.emitter.entityIndex, [0, 0, 0]);
      this.setEntityRotation(item.emitter.entityIndex, worldEulerRad(0, 0, 0));
      item.trail = item.lastOrigin = item.lastUpdate = undefined;
      item.stoppedAt = item.pauses = undefined;
      item.startedAt = this.elapsed;
    }
  }

  setOpacity(index: number, opacity: number): void {
    const item = this.byEntity.get(index);
    if (item && Number.isFinite(opacity)) item.emitter.alpha = Math.min(1, Math.max(0, opacity));
  }

  setStartSize(entityIndex: number, size: number): void {
    const item = this.byEntity.get(entityIndex);
    if (item) item.emitter.startSize = size;
  }

  setEntityActive(entityIndex: number, active: boolean): boolean {
    const item = this.byEntity.get(entityIndex);
    if (!item) return false;
    if (item.emitter.active === active) return true;
    if (!item.emitter.box) {
      if (active) {
        if (item.stoppedAt !== undefined && this.elapsed - item.stoppedAt < item.emitter.lifetime) {
          if (this.elapsed > item.stoppedAt) (item.pauses ??= []).push([item.stoppedAt, this.elapsed]);
        } else {
          item.startedAt = this.elapsed;
          item.trail = item.lastOrigin = item.lastUpdate = item.pauses = undefined;
        }
        item.stoppedAt = undefined;
      } else if (item.lastUpdate !== undefined) {
        item.stoppedAt = this.elapsed;
      }
    }
    item.emitter.active = active;
    return true;
  }

  isEntityActive(entityIndex: number): boolean | null {
    const item = this.byEntity.get(entityIndex);
    return item ? item.emitter.active : null;
  }

  // Template suppression changes live state only. Each clone starts from the authored state.
  cloneEntity(
    src: number,
    dst: number,
    offset: readonly [number, number, number],
    rotation?: readonly [number, number, number],
    pivot?: readonly [number, number, number],
  ): boolean {
    const source = this.byEntity.get(src);
    if (!source || src === dst) return false;
    if (this.byEntity.has(dst) && !this.removeEntity(dst)) return false;
    const last = this.emitters[this.emitters.length - 1];
    const slotStart = last.slotStart + last.puffs.length;
    const firstClone = this.emitters[this.count];
    if (firstClone) {
      const required = slotStart + source.clonePuffs.length - firstClone.slotStart;
      if (required - this.detachedSlots > DYNAMIC_PUFF_CAPACITY || required > 2 * DYNAMIC_PUFF_CAPACITY) return false;
      // 只有收尾跨批重叠才增配一批槽位，常态仍用原预算。下一帧按槽位重绘全部可见烟团。
      if (required > DYNAMIC_PUFF_CAPACITY && !this.hasTailReserve) {
        const old = this.batch;
        this.batch = new BillboardQuadBatch(this.texture, firstClone.slotStart + 2 * DYNAMIC_PUFF_CAPACITY, SMOKE_RENDER_ORDER, 'normal');
        this.batch.mesh.name = old.mesh.name;
        this.batch.mesh.layers.mask = old.mesh.layers.mask;
        this.root.remove(old.mesh);
        this.root.add(this.batch.mesh);
        old.dispose();
        this.hasTailReserve = true;
      }
    }
    const origin: [number, number, number] = [
      source.baseOrigin[0] + offset[0], source.baseOrigin[1] + offset[1], source.baseOrigin[2] + offset[2],
    ];
    const emitter = { ...source.emitter, entityIndex: dst, active: source.initialActive, origin, dir: source.baseDir };
    const arm = pivot && emitter.box
      ? new THREE.Vector3(...source.baseOrigin).sub(new THREE.Vector3(...pivot)) : source.arm;
    const clone: CompiledSmokeEmitter = {
      ...source, emitter, puffs: source.clonePuffs, trail: undefined, lastUpdate: undefined, lastOrigin: undefined, startedAt: this.elapsed,
      stoppedAt: undefined, pauses: undefined,
      baseOrigin: [...origin], arm, offset: new THREE.Vector3(), orientation: new THREE.Quaternion(),
      slotStart, cluster: null, wasVisible: true,
    };
    this.emitters.push(clone);
    this.byEntity.set(dst, clone);
    this.setEntityRotation(dst, rotation ? worldEulerRad(...rotation) : worldEulerRad(0, 0, 0));
    return true;
  }

  removeEntity(index: number): boolean {
    const item = this.byEntity.get(index);
    if (!item) return false;
    const pos = this.emitters.indexOf(item, this.count);
    if (pos < 0) return false;
    this.setEntityActive(index, false);
    this.byEntity.delete(index);
    if (item.stoppedAt !== undefined && this.elapsed - item.stoppedAt < item.emitter.lifetime) {
      item.detached = true;
      this.detachedSlots += item.puffs.length;
    } else {
      this.releaseAt(pos);
    }
    return true;
  }

  private releaseAt(pos: number): void {
    const item = this.emitters[pos];
    if (item.detached) this.detachedSlots -= item.puffs.length;
    this.emitters.splice(pos, 1);
    let end = item.slotStart;
    for (let i = pos; i < this.emitters.length; i++) {
      const moved = this.emitters[i];
      moved.slotStart = end;
      moved.wasVisible = true;
      end += moved.puffs.length;
    }
    for (let i = 0; i < item.puffs.length; i++) this.batch.collapseAt(end + i);
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    const item = this.byEntity.get(entityIndex);
    if (!item) return;
    item.offset.fromArray(offset);
    this.updateOrigin(item);
  }

  setEntityRotation(entityIndex: number, angles: WorldEulerRad): void {
    const item = this.byEntity.get(entityIndex);
    if (!item) return;
    const q = threeEulerToWorldQuat(angles);
    item.orientation.fromArray(q);
    item.emitter.dir = worldQuatRotate(q, item.baseDir);
    const basis = orthoBasis(item.baseDir);
    item.sideA = worldQuatRotate(q, basis.a);
    item.sideB = worldQuatRotate(q, basis.b);
    this.updateOrigin(item);
  }

  private readonly local = new THREE.Vector3();

  private updateOrigin(item: CompiledSmokeEmitter): void {
    // 子实体偏移已含公转，只旋转体积中心相对自身枢轴的偏心量。
    this.local.copy(item.arm).applyQuaternion(item.orientation).sub(item.arm).add(item.offset);
    const [x, y, z] = item.baseOrigin;
    item.emitter.origin[0] = x + this.local.x;
    item.emitter.origin[1] = y + this.local.y;
    item.emitter.origin[2] = z + this.local.z;
    item.cluster = null;
  }

  update(camera: THREE.Camera, pvs: EntityExtrasPvs | null = null, dt = 1 / 64): void {
    if (this.emitters.length === 0) return;
    if (Number.isFinite(dt) && dt > 0) this.elapsed += dt;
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

      const draining = entry.stoppedAt !== undefined && t - entry.stoppedAt < e.lifetime;
      if (entry.detached && !draining) {
        this.releaseAt(i--);
        continue;
      }
      if (entry.pauses) {
        while (entry.pauses.length && entry.pauses[0][1] <= t - e.lifetime) entry.pauses.shift();
        if (!entry.pauses.length) entry.pauses = undefined;
      }
      let visible = e.active || draining;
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
          entry.lastOrigin = undefined;
        }
        continue;
      }
      entry.wasVisible = true;

      if (e.box) {
        const spanX = Math.max(1, e.box.maxs[0] - e.box.mins[0]);
        const spanY = Math.max(1, e.box.maxs[1] - e.box.mins[1]);
        const spanZ = Math.max(1, e.box.maxs[2] - e.box.mins[2]);
        for (let p = 0; p < entry.puffs.length; p++) {
          const pf = entry.puffs[p];
          const phase = (pf.phase0 + t / e.lifetime) % 1;
          const lifeFade = Math.sin(Math.PI * phase);
          const drift = e.speed * (phase - 0.5);
          this.local.set((pf.u0 - 0.5) * spanX, (pf.v0 - 0.5) * spanY, (pf.w0 - 0.5) * spanZ)
            .applyQuaternion(entry.orientation);
          const px = e.origin[0] + this.local.x + Math.cos(pf.spreadAngle + t * 0.25) * drift;
          const py = e.origin[1] + this.local.y + Math.sin(pf.spreadAngle * 0.7 + t * 0.18) * drift * 0.5;
          const pz = e.origin[2] + this.local.z + Math.sin(pf.spreadAngle + t * 0.25) * drift;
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
            CLOUD_UV,
          );
        }
      } else if (e.kind === 'smoketrail') {
        this.writeTrail(entry, distFade);
      } else {
        entry.lastUpdate = t;
        for (let p = 0; p < entry.puffs.length; p++) {
          const pf = entry.puffs[p];
          const phase = (pf.phase0 + t / e.lifetime) % 1;
          const age = phase * e.lifetime;
          if (!this.wasEmitting(entry, age)) {
            this.batch.collapseAt(entry.slotStart + p);
            continue;
          }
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
            CLOUD_UV,
          );
        }
      }
    }
    this.batch.end(true);
  }

  /** 相位循环只代表候选出生时刻。停发期间不能生成新烟团，重新开启也不补发。 */
  private wasEmitting(entry: CompiledSmokeEmitter, age: number): boolean {
    const birth = this.elapsed - age;
    if (entry.startedAt !== undefined && birth < entry.startedAt - 1e-8) return false;
    if (entry.stoppedAt !== undefined && birth > entry.stoppedAt + 1e-8) return false;
    return !entry.pauses?.some(([start, end]) => birth > start + 1e-8 && birth < end);
  }

  private writeTrail(entry: CompiledSmokeEmitter, distFade: number): void {
    const { emitter: e, puffs } = entry;
    const trail = entry.trail ??= puffs.map(() => ({ origin: [...e.origin] as [number, number, number], size: e.startSize, alpha: e.alpha, dir: e.dir, sideA: entry.sideA, sideB: entry.sideB }));
    const elapsed = this.elapsed - (entry.lastUpdate ?? this.elapsed);
    const previous = entry.lastOrigin ??= [...e.origin];
    entry.lastUpdate = this.elapsed;
    const basis = this.basis;
    // 从新到旧绘制，收缩的深色烟芯覆盖外层。相位回绕时才从发射器取新的位置与尺寸。
    const duration = this.elapsed - (entry.startedAt ?? 0);
    const cycle = duration / e.lifetime * puffs.length;
    const first = (puffs.length - Math.floor(cycle) % puffs.length) % puffs.length;
    for (let p = 0; p < puffs.length; p++) {
      const index = (first + p) % puffs.length;
      const seed = puffs[index];
      const particle = trail[index];
      const phase = (p + cycle % 1) / puffs.length;
      const age = phase * e.lifetime;
      if (p > cycle || !this.wasEmitting(entry, age)) {
        this.batch.collapseAt(entry.slotStart + p);
        continue;
      }
      if (age < elapsed) {
        // 一帧中可能发射多颗粒子，按各自出生时刻采样，避免高速移动时叠成断点。
        const t = age / elapsed;
        for (let axis = 0; axis < 3; axis++) {
          particle.origin[axis] = e.origin[axis] + (previous[axis] - e.origin[axis]) * t;
        }
        particle.size = e.startSize;
        particle.alpha = e.alpha;
        particle.dir = e.dir;
        particle.sideA = entry.sideA;
        particle.sideB = entry.sideB;
      }
      const angle = seed.spreadAngle + age * (seed.u0 - 0.5);
      const ca = Math.cos(angle), sa = Math.sin(angle);
      const spin = this.spin;
      spin.rx = basis.rx * ca + basis.ux * sa;
      spin.ry = basis.ry * ca + basis.uy * sa;
      spin.rz = basis.rz * ca + basis.uz * sa;
      spin.ux = basis.ux * ca - basis.rx * sa;
      spin.uy = basis.uy * ca - basis.ry * sa;
      spin.uz = basis.uz * ca - basis.rz * sa;
      const radial = (e.baseSpread + e.spreadSpeed * age) * seed.spreadMag;
      const travel = e.speed * age;
      const size = (particle.size + (e.endSize - particle.size) * phase) * seed.sizeJitter;
      // CSmokeParticle 按剩余寿命衰减出生色的 RGB 字节，透明度独立走正弦包络。
      const tint = this.trailTint.copy(e.color1).convertLinearToSRGB()
        .multiplyScalar(1 - phase).convertSRGBToLinear();
      this.batch.billboardAt(
        entry.slotStart + p,
        particle.origin[0] + particle.dir[0] * travel + radial * (particle.sideA[0] * ca + particle.sideB[0] * sa),
        particle.origin[1] + particle.dir[1] * travel + radial * (particle.sideA[1] * ca + particle.sideB[1] * sa),
        particle.origin[2] + particle.dir[2] * travel + radial * (particle.sideA[2] * ca + particle.sideB[2] * sa),
        size, size, spin,
        tint.r, tint.g, tint.b,
        particle.alpha * Math.sin(Math.PI * phase) * distFade,
        TRAIL_UV,
      );
    }
    for (let axis = 0; axis < 3; axis++) previous[axis] = e.origin[axis];
  }

  dispose(): void {
    this.batch.dispose();
    this.texture.dispose();
    this.root.clear();
  }
}
