/** 地图 PCF 顶层的自定义效果场：按 profile 分层发射，渲染成单个 InstancedMesh 加法公告板。 */

import * as THREE from 'three';
import type { ParticleEntity, PcfEffectProfile, PcfLayerProfile } from '../particle-profiles.js';

interface RuntimeLayer {
  profile: PcfLayerProfile;
  colorMin: THREE.Color;
  colorMax: THREE.Color;
  accumulator: number;
}

interface PcfParticle {
  layerIndex: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  size: number;
  r: number;
  g: number;
  b: number;
  alpha: number;
  fadeIn: number;
  fadeOut: number;
  gravityY: number;
  drag: number;
}

function lerp(min: number, max: number, t: number): number {
  return min + (max - min) * t;
}

/** 一个 info_particle_system 的可见场；Start 激活并立即发射，Stop 清空并隐藏。 */
export class PcfEffectField {
  readonly entityIndex: number;
  readonly fallback: boolean;
  readonly profileLabel: string;
  readonly capacity: number;
  readonly mesh: THREE.InstancedMesh;
  private readonly layers: RuntimeLayer[];
  private readonly particles: PcfParticle[] = [];
  private readonly layerCounts: number[];
  private readonly random: () => number;
  private readonly cameraQuat = new THREE.Quaternion();
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private readonly color = new THREE.Color();
  private activeState = false;
  private disposed = false;

  constructor(
    entity: ParticleEntity,
    profile: PcfEffectProfile,
    texture: THREE.Texture,
    fallback = false,
    random: () => number = Math.random,
  ) {
    this.entityIndex = entity.entityIndex ?? -1;
    this.fallback = fallback;
    this.profileLabel = profile.label;
    this.random = random;
    this.layers = profile.layers.map((layer) => ({
      profile: layer,
      colorMin: new THREE.Color(layer.colorMin),
      colorMax: new THREE.Color(layer.colorMax),
      accumulator: 0,
    }));
    this.capacity = this.layers.reduce((sum, layer) => sum + Math.max(0, Math.floor(layer.profile.capacity)), 0);
    this.layerCounts = this.layers.map(() => 0);
    const geometry = new THREE.PlaneGeometry(1, 1);
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: false,
    });
    this.mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, this.capacity));
    this.mesh.name = `pcf-field-${this.entityIndex}`;
    this.mesh.renderOrder = 10;
    this.mesh.frustumCulled = true;
    this.mesh.visible = false;
    this.mesh.userData.pcfEntityIndex = this.entityIndex;
    this.mesh.userData.pcfFallback = fallback;
    // InstancedMesh 需要先分配实例颜色缓冲；实例的透明度以颜色预乘写入。
    this.mesh.setColorAt(0, new THREE.Color(0, 0, 0));
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.originX = entity.origin[0];
    this.originY = entity.origin[1];
    this.originZ = entity.origin[2];
    if (entity.startActive !== false) this.activate();
  }

  private readonly originX: number;
  private readonly originY: number;
  private readonly originZ: number;

  get active(): boolean {
    return this.activeState;
  }

  get particleCount(): number {
    return this.particles.length;
  }

  /** 激活即清掉上一轮残留并发射每层的初始 burst，保证 Start 的当帧就有可见结果。 */
  activate(): void {
    if (this.disposed) return;
    this.activeState = true;
    this.particles.length = 0;
    this.layerCounts.fill(0);
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i];
      layer.accumulator = layer.profile.rate > 0 ? 1 : 0;
      const burst = Math.max(0, Math.floor(layer.profile.burst));
      for (let n = 0; n < burst; n++) this.spawn(i);
    }
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  /** Stop / 初态关闭：立即清空模拟并隐藏；下一次激活重新触发 burst。 */
  deactivate(): void {
    this.activeState = false;
    this.particles.length = 0;
    this.layerCounts.fill(0);
    for (const layer of this.layers) layer.accumulator = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  collapse(): void {
    this.deactivate();
  }

  update(dt: number, camera: THREE.Camera): void {
    if (!this.activeState || this.disposed) {
      if (this.mesh.visible || this.mesh.count !== 0) this.deactivate();
      return;
    }
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i];
      if (layer.profile.rate <= 0 || step === 0) continue;
      layer.accumulator += layer.profile.rate * step;
      let spawnBudget = Math.min(this.capacity, Math.floor(layer.accumulator));
      layer.accumulator -= spawnBudget;
      while (spawnBudget > 0) {
        this.spawn(i);
        spawnBudget -= 1;
      }
      if (layer.accumulator > 1) layer.accumulator = 1;
    }
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += step;
      if (p.age >= p.life) {
        this.layerCounts[p.layerIndex] = Math.max(0, this.layerCounts[p.layerIndex] - 1);
        this.particles[i] = this.particles[this.particles.length - 1];
        this.particles.pop();
        continue;
      }
      p.vy += p.gravityY * step;
      if (p.drag > 0) {
        const damping = Math.exp(-p.drag * step);
        p.vx *= damping;
        p.vy *= damping;
        p.vz *= damping;
      }
      p.x += p.vx * step;
      p.y += p.vy * step;
      p.z += p.vz * step;
    }
    const count = this.particles.length;
    if (count === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }
    camera.getWorldQuaternion(this.cameraQuat);
    for (let i = 0; i < count; i++) {
      const p = this.particles[i];
      const fadeIn = p.fadeIn > 0 ? Math.min(1, p.age / p.fadeIn) : 1;
      const fadeOut = p.fadeOut > 0 ? Math.min(1, Math.max(0, (p.life - p.age) / p.fadeOut)) : 1;
      const alpha = p.alpha * fadeIn * fadeOut;
      this.position.set(p.x, p.y, p.z);
      this.scale.set(p.size, p.size, 1);
      this.matrix.compose(this.position, this.cameraQuat, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
      this.color.setRGB(p.r * alpha, p.g * alpha, p.b * alpha);
      this.mesh.setColorAt(i, this.color);
    }
    this.mesh.count = count;
    this.mesh.computeBoundingSphere();
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.mesh.visible = true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.deactivate();
    this.mesh.geometry.dispose();
    const material = this.mesh.material;
    if (Array.isArray(material)) for (const m of material) m.dispose();
    else material.dispose();
  }

  private spawn(layerIndex: number): void {
    if (this.disposed || this.particles.length >= this.capacity) return;
    const layer = this.layers[layerIndex];
    const profile = layer.profile;
    const layerCapacity = Math.max(0, Math.floor(profile.capacity));
    if (layerCapacity <= 0 || (this.layerCounts[layerIndex] ?? 0) >= layerCapacity) return;
    const rand = this.random;
    const colorT = rand();
    this.color.copy(layer.colorMin).lerp(layer.colorMax, colorT);
    const dirZ = rand() * 2 - 1;
    const phi = rand() * Math.PI * 2;
    const planar = Math.sqrt(Math.max(0, 1 - dirZ * dirZ));
    const dx = planar * Math.cos(phi);
    const dy = dirZ;
    const dz = planar * Math.sin(phi);
    const spreadRadius = profile.spread * Math.cbrt(rand());
    const speed = lerp(profile.speedMin, profile.speedMax, rand());
    const offX = profile.spawnOffset ? profile.spawnOffset[0] : 0;
    const offY = profile.spawnOffset ? profile.spawnOffset[1] : 0;
    const offZ = profile.spawnOffset ? profile.spawnOffset[2] : 0;
    this.particles.push({
      layerIndex,
      x: this.originX + offX + dx * spreadRadius,
      y: this.originY + offY + dy * spreadRadius,
      z: this.originZ + offZ + dz * spreadRadius,
      vx: dx * speed,
      vy: dy * speed,
      vz: dz * speed,
      age: 0,
      life: lerp(profile.lifeMin, profile.lifeMax, rand()),
      size: lerp(profile.sizeMin, profile.sizeMax, rand()),
      r: this.color.r,
      g: this.color.g,
      b: this.color.b,
      alpha: profile.alpha,
      fadeIn: profile.fadeIn ?? 0,
      fadeOut: profile.fadeOut ?? 0,
      gravityY: profile.gravityY,
      drag: profile.drag ?? 0,
    });
    this.layerCounts[layerIndex] += 1;
  }
}
