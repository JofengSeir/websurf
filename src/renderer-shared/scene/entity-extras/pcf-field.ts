/** 地图 PCF 顶层的自定义效果场：按 profile 分层发射，渲染成单个 InstancedMesh 加法公告板。 */

import { sourceAnglesToWorldQuat, threeEulerToWorldQuat } from '../../../ts-shared/coords.js';
import * as THREE from 'three';
import { getSharedRefractionUniforms, registerRefractMesh, unregisterRefractMesh } from '../../shader/water/refract-underwater.js';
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

/** 缺少原始法线时以环带径向斜率近似扰动，多个粒子共享场景折射纹理。 */
function refractiveRingMaterial(): THREE.ShaderMaterial {
  const shared = getSharedRefractionUniforms();
  return new THREE.ShaderMaterial({
    uniforms: { sceneColor: shared.refrTex, enabled: shared.refrOn, screenSize: shared.refrScreen },
    transparent: true,
    depthWrite: false,
    vertexShader: `
      varying vec2 radial;
      varying vec3 tint;
      void main() {
        radial = uv * 2.0 - 1.0;
        tint = instanceColor;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D sceneColor;
      uniform float enabled;
      uniform vec2 screenSize;
      varying vec2 radial;
      varying vec3 tint;
      void main() {
        float slope = (length(radial) - 0.9) * 14.0;
        if (abs(slope) > 1.4) discard;
        float weight = exp(-slope * slope * 2.0);
        float opacity = max(tint.r, max(tint.g, tint.b)) * weight;
        vec2 uv = gl_FragCoord.xy / max(screenSize, vec2(1.0));
        vec2 offset = radial * slope * weight * 0.06;
        vec3 color = enabled > 0.5 ? texture2D(sceneColor, clamp(uv + offset, 0.001, 0.999)).rgb : tint;
        gl_FragColor = vec4(color, opacity * (enabled > 0.5 ? 0.8 : 0.08));
      }`,
  });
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
  private elapsed = 0;
  private readonly orientation = new THREE.Quaternion();
  private readonly velocity = new THREE.Vector3();
  private activeState = false;
  private disposed = false;

  constructor(
    private readonly entity: ParticleEntity,
    private readonly profile: PcfEffectProfile,
    private readonly texture: THREE.Texture,
    fallback = false,
    random: () => number = Math.random,
  ) {
    this.entityIndex = entity.entityIndex ?? -1;
    this.fallback = fallback;
    this.profileLabel = profile.label;
    this.random = random;
    this.orientation.fromArray(sourceAnglesToWorldQuat(entity.angles ?? [0, 0, 0]));
    this.layers = profile.layers.map((layer) => ({
      profile: layer,
      colorMin: new THREE.Color(layer.colorMin),
      colorMax: new THREE.Color(layer.colorMax),
      accumulator: 0,
    }));
    this.capacity = this.layers.reduce((sum, layer) => sum + Math.max(0, Math.floor(layer.profile.capacity)), 0);
    this.layerCounts = this.layers.map(() => 0);
    const geometry = new THREE.PlaneGeometry(1, 1);
    const refractive = profile.layers.some(l => l.material?.includes('particle_ring_refract'));
    const material = refractive ? refractiveRingMaterial() : new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: false,
    });
    this.mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, this.capacity));
    if (refractive) registerRefractMesh(this.mesh);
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

  private readonly previousOffset = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();

  cloneAt(index: number, delta: readonly [number, number, number], rotation?: readonly [number, number, number]): PcfEffectField {
    // 模板 delta 已含绕枢轴转动后的出生点位移，后续位移相对此新原点。
    const copy = new PcfEffectField({
      ...this.entity, entityIndex: index, startActive: false,
      origin: [this.originX + delta[0], this.originY + delta[1], this.originZ + delta[2]],
    }, this.profile, this.texture, this.fallback);
    if (rotation) copy.setRotation(rotation);
    if (this.entity.startActive) copy.activate();
    return copy;
  }

  setOffset(offset: readonly [number, number, number]): void {
    this.offset.fromArray(offset);
  }

  setRotation(angles: readonly [number, number, number]): void {
    this.orientation.fromArray(threeEulerToWorldQuat(angles))
      .multiply(new THREE.Quaternion().fromArray(sourceAnglesToWorldQuat(this.entity.angles ?? [0, 0, 0])));
  }

  get active(): boolean {
    return this.activeState;
  }

  get particleCount(): number {
    return this.particles.length;
  }

  /** 激活即清掉上一轮残留并发射每层的初始 burst，保证 Start 的当帧就有可见结果。 */
  activate(): void {
    if (this.disposed) return;
    this.previousOffset.copy(this.offset);
    this.activeState = true;
    this.elapsed = 0;
    this.particles.length = 0;
    this.layerCounts.fill(0);
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i];
      layer.accumulator = layer.profile.rate > 0 ? 1 : 0;
      if ((layer.profile.delay ?? 0) > 0) continue;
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
    const before = this.elapsed;
    this.elapsed += step;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      if (!this.advance(p, step)) {
        this.layerCounts[p.layerIndex]--;
        this.particles[i] = this.particles[this.particles.length - 1];
        this.particles.pop();
      }
    }
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i];
      const profile = layer.profile;
      const start = profile.delay ?? 0;
      const duration = profile.duration ?? 0;
      if (before < start && this.elapsed >= start) {
        for (let n = 0; n < Math.min(profile.burst, profile.capacity); n++) {
          this.spawn(i, this.elapsed - start, step);
        }
      }
      const end = duration > 0 ? start + duration : Infinity;
      const until = Math.min(this.elapsed, end);
      const emitting = until - Math.max(before, start);
      if (profile.rate <= 0 || emitting <= 0) continue;
      // 按最长共存时间分摊有限槽位，避免整批占满后等整批死亡才重新发射。
      const window = Math.min(profile.lifeMax, duration > 0 ? duration : Infinity);
      const rate = Math.min(profile.rate, Math.floor(profile.capacity) / Math.max(window, 1e-6));
      if (!(rate > 0)) continue;
      layer.accumulator += rate * emitting;
      const due = Math.floor(layer.accumulator);
      layer.accumulator -= due;
      for (let n = Math.min(due, profile.capacity) - 1; n >= 0; n--) {
        const age = this.elapsed - until + (layer.accumulator + n) / rate;
        this.spawn(i, age, step);
      }
    }
    this.previousOffset.copy(this.offset);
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
      let size = p.size;
      const curves = this.layers[p.layerIndex].profile.radiusScales;
      if (curves?.length) {
        const age = p.age / p.life;
        for (const [start, end, from, to, bias] of curves) {
          if (age < start) continue;
          const t = end <= start ? 1 : Math.min(1, (age - start) / (end - start));
          const u = bias === 0.5 ? t : t ** (Math.log(Math.max(0.001, Math.min(0.999, bias))) / Math.log(0.5));
          size = p.size * Math.max(0, lerp(from, to, u));
        }
      }
      this.scale.set(size, size, 1);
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
    unregisterRefractMesh(this.mesh);
    this.mesh.geometry.dispose();
    const material = this.mesh.material;
    if (Array.isArray(material)) for (const m of material) m.dispose();
    else material.dispose();
  }

  private advance(p: PcfParticle, step: number): boolean {
    p.age += step;
    if (p.age >= p.life - 1e-8) return false;
    const gravity = this.layers[p.layerIndex].profile.gravity;
    p.vx += (gravity?.[0] ?? 0) * step;
    p.vy += (gravity?.[1] ?? p.gravityY) * step;
    p.vz += (gravity?.[2] ?? 0) * step;
    if (p.drag > 0) {
      const damping = Math.exp(-p.drag * step);
      p.vx *= damping;
      p.vy *= damping;
      p.vz *= damping;
    }
    p.x += p.vx * step;
    p.y += p.vy * step;
    p.z += p.vz * step;
    return true;
  }

  private spawn(layerIndex: number, age = 0, step = 0): void {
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
    const spreadRadius = lerp(profile.spreadMin ?? 0, profile.spread, Math.cbrt(rand()));
    const bias = profile.distanceBias;
    const velocity = this.velocity.set(0, 0, 0);
    if (profile.localVelocity) {
      const [lo, hi] = profile.localVelocity;
      velocity.set(lerp(lo[0], hi[0], rand()), lerp(lo[1], hi[1], rand()), lerp(lo[2], hi[2], rand()))
        .applyQuaternion(this.orientation);
    }
    const speed = lerp(profile.speedMin, profile.speedMax, rand());
    const offX = profile.spawnOffset ? profile.spawnOffset[0] : 0;
    const offY = profile.spawnOffset ? profile.spawnOffset[1] : 0;
    const offZ = profile.spawnOffset ? profile.spawnOffset[2] : 0;
    const back = step > 0 ? Math.min(1, age / step) : 0;
    const particle = {
      layerIndex,
      x: this.originX + lerp(this.offset.x, this.previousOffset.x, back) + offX + dx * spreadRadius * (bias?.[0] ?? 1),
      y: this.originY + lerp(this.offset.y, this.previousOffset.y, back) + offY + dy * spreadRadius * (bias?.[1] ?? 1),
      z: this.originZ + lerp(this.offset.z, this.previousOffset.z, back) + offZ + dz * spreadRadius * (bias?.[2] ?? 1),
      vx: dx * speed + velocity.x,
      vy: dy * speed + velocity.y,
      vz: dz * speed + velocity.z,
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
    };
    if (!this.advance(particle, age)) return;
    this.particles.push(particle);
    this.layerCounts[layerIndex] += 1;
  }
}
