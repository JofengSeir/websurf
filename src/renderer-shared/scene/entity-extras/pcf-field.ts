/** 地图 PCF 顶层的自定义效果场：按 profile 分层发射，渲染成单个 InstancedMesh 加法公告板。 */

import { sourceAnglesToWorldQuat, threeEulerToWorldQuat } from '../../../ts-shared/coords.js';
import * as THREE from 'three';
import { getSharedRefractionUniforms, registerRefractMesh, unregisterRefractMesh } from '../../shader/water/refract-underwater.js';
import type { ParticleEntity, PcfEffectProfile, PcfFade, PcfLayerProfile } from '../particle-profiles.js';

interface RuntimeLayer {
  profile: PcfLayerProfile;
  colorMin: THREE.Color;
  colorMax: THREE.Color;
  fadeTarget?: THREE.Color;
  gain: number;
  accumulator: number;
}

// 连续加法光点按一个直径内的预计重叠数压缩增益，保留稀疏预警、单次爆发和环形轮廓。
function streamGain(layer: PcfLayerProfile): number {
  if (!layer.material?.includes('glow') || !layer.rate || layer.burst || (layer.authoredPool && layer.rate * layer.lifeMin > layer.capacity) || layer.horizontal) return 1;
  const diameter = (layer.sizeMin + layer.sizeMax) / 2;
  const speed = layer.localVelocity
    ? (Math.hypot(...layer.localVelocity[0]) + Math.hypot(...layer.localVelocity[1])) / 2
    : (layer.speedMin + layer.speedMax) / 2;
  // 固定辉光通过多层叠加形成亮核，不参与运动尾迹的密度补偿。
  if (!speed && layer.parentLayer === undefined && !layer.alphaDecay && !layer.gravity?.some(Boolean) && !layer.gravityY) return 1;
  const life = (layer.lifeMin + layer.lifeMax) / 2;
  const span = Math.max(diameter, 2 * layer.spread, speed * life);
  const overlap = Math.min(layer.capacity, layer.rate * life) * diameter / Math.max(1, span);
  return Math.min(1, Math.sqrt(6 / Math.max(1, overlap)));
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
  roll: number;
  r: number;
  g: number;
  b: number;
  alpha: number;
  fadeIn: number;
  fadeOut: number;
  gravityY: number;
  drag: number;
}

function fadeTime(fade: PcfFade, life: number, random: () => number): number {
  const t = fade.min === fade.max ? fade.min : lerp(fade.min, fade.max, random() ** fade.exponent);
  return fade.proportional ? t * life : t;
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

function lerp(min: number, max: number, t: number): number {
  return min + (max - min) * t;
}

/** 缺少原始法线时以环带径向斜率近似扰动，多个粒子共享场景折射纹理。 */
function refractiveRingMaterial(profile: PcfLayerProfile, texture: THREE.Texture): THREE.ShaderMaterial {
  const shared = getSharedRefractionUniforms();
  const mapped = !!(profile.refract && (profile.bitmap || profile.sprite));
  return new THREE.ShaderMaterial({
    defines: mapped ? { PCF_REFRACT_MAP: 1 } : {},
    uniforms: {
      sceneColor: shared.refrTex, enabled: shared.refrOn, screenSize: shared.refrScreen,
      normalTex: { value: mapped ? texture : null },
      amount: { value: profile.refract?.[0] ?? 0 },
      blur: { value: profile.refract?.[1] ?? 0 },
    },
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
      uniform sampler2D normalTex;
      uniform float amount;
      uniform float blur;
      varying vec2 radial;
      varying vec3 tint;
      void main() {
        #ifdef PCF_REFRACT_MAP
        if (enabled < 0.5) discard;
        vec4 normal = texture2D(normalTex, radial * 0.5 + 0.5);
        vec2 slope = normal.rg * 2.0 - 1.0;
        float weight = smoothstep(0.012, 0.055, length(slope)) * normal.a;
        if (weight < 0.001) discard;
        vec2 pixel = 1.0 / max(screenSize, vec2(1.0));
        vec2 uv = clamp(gl_FragCoord.xy * pixel + slope * amount, 0.001, 0.999);
        vec3 color = texture2D(sceneColor, uv).rgb;
        if (blur > 0.0) {
          vec2 d = pixel * min(blur, 4.0);
          color = (color + texture2D(sceneColor, uv + d).rgb + texture2D(sceneColor, uv - d).rgb
            + texture2D(sceneColor, uv + vec2(d.x, -d.y)).rgb
            + texture2D(sceneColor, uv + vec2(-d.x, d.y)).rgb) * 0.2;
        }
        gl_FragColor = vec4(color, weight * max(tint.r, max(tint.g, tint.b)));
        #else
        float slope = (length(radial) - 0.9) * 14.0;
        if (abs(slope) > 1.4) discard;
        float weight = exp(-slope * slope * 2.0);
        float opacity = max(tint.r, max(tint.g, tint.b)) * weight;
        vec2 uv = gl_FragCoord.xy / max(screenSize, vec2(1.0));
        vec2 offset = radial * slope * weight * 0.06;
        vec3 color = enabled > 0.5 ? texture2D(sceneColor, clamp(uv + offset, 0.001, 0.999)).rgb : tint;
        gl_FragColor = vec4(color, opacity * (enabled > 0.5 ? 0.8 : 0.08));
        #endif
      }`,
  });
}

/** 一个 info_particle_system 的可见场。Stop 停止发射，已生成的粒子按各自寿命退出。 */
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
  private readonly rolledQuat = new THREE.Quaternion();
  private readonly cameraQuat = new THREE.Quaternion();
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private readonly color = new THREE.Color();
  private elapsed = 0;
  private readonly orientation = new THREE.Quaternion();
  private readonly trailAxis = new THREE.Vector3();
  private readonly trailAcross = new THREE.Vector3();
  private readonly trailNormal = new THREE.Vector3();
  private readonly velocity = new THREE.Vector3();
  private readonly groundQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  private controlPoints?: PcfEffectField;

  // 每个实例从自身已装配的前序层取控制点，模板克隆之间不共享粒子。
  bindControlPoints(fields: readonly PcfEffectField[]): void {
    const parent = this.layers[0]?.profile.parentLayer;
    if (parent !== undefined) this.controlPoints = fields[parent];
  }

  private activeState = false;
  private trailGain = 1;
  private disposed = false;

  constructor(
    private readonly entity: ParticleEntity,
    private readonly profile: PcfEffectProfile,
    private readonly texture: THREE.Texture,
    fallback = false,
    random: () => number = Math.random,
    autoStart = true,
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
      fadeTarget: layer.colorFade ? new THREE.Color(layer.colorFade[0]) : undefined,
      gain: streamGain(layer),
      accumulator: 0,
    }));
    this.capacity = this.layers.reduce((sum, layer) => sum + Math.max(0, Math.floor(layer.profile.capacity)), 0);
    this.layerCounts = this.layers.map(() => 0);
    const geometry = new THREE.PlaneGeometry(1, 1);
    const refractive = profile.layers.find(l => l.refract || l.material?.includes('particle_ring_refract'));
    const material = refractive ? refractiveRingMaterial(refractive, texture) : new THREE.MeshBasicMaterial({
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
    if (autoStart && entity.startActive !== false) this.activate();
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
    if (this.entity.startActive !== false) copy.activate();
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

  /** 新一轮发射继承当前姿态，旧场留在原处走完寿命。 */
  freshEmitter(): PcfEffectField {
    const next = new PcfEffectField(this.entity, this.profile, this.texture, this.fallback, this.random, false);
    next.mesh.layers.mask = this.mesh.layers.mask;
    next.orientation.copy(this.orientation);
    next.offset.copy(this.offset);
    return next;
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

  /** Stop 只关发射器，已在飞行的粒子继续衰减。 */
  stopEmitting(): void {
    this.activeState = false;
  }

  detach(): void {
    this.stopEmitting();
    this.controlPoints = undefined;
    this.previousOffset.copy(this.offset);
  }

  /** 回合复原和销毁直接清空。 */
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

  get trailProfile(): PcfLayerProfile | undefined {
    const layer = this.layers[0]?.profile;
    return layer?.alphaDecay && layer.colorFade?.[0] === 0 && layer.rate > 0 ? layer : undefined;
  }

  update(dt: number, camera: THREE.Camera, concurrentTrails = 1): void {
    if ((!this.activeState && !this.particles.length) || this.disposed) {
      if (this.mesh.visible || this.mesh.count !== 0) this.deactivate();
      return;
    }
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const before = this.elapsed;
    this.elapsed += step;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      if (this.layers[p.layerIndex].profile.lockToControlPoint) {
        p.x += this.offset.x - this.previousOffset.x;
        p.y += this.offset.y - this.previousOffset.y;
        p.z += this.offset.z - this.previousOffset.z;
      }
      if (!this.advance(p, step)) {
        this.layerCounts[p.layerIndex]--;
        this.particles[i] = this.particles[this.particles.length - 1];
        this.particles.pop();
      }
    }
    for (let i = 0; this.activeState && i < this.layers.length; i++) {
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
      const rate = profile.authoredPool ? profile.rate : Math.min(profile.rate, Math.floor(profile.capacity) / Math.max(window, 1e-6));
      if (!(rate > 0)) continue;
      layer.accumulator += rate * emitting;
      const due = Math.floor(layer.accumulator);
      layer.accumulator -= due;
      for (let n = Math.min(due, Math.floor(profile.capacity) - this.layerCounts[i]) - 1; n >= 0; n--) {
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
    // 同批发射器停止时保持最后的密度补偿，避免残余光点突然变亮。
    if (this.activeState) this.trailGain = 1 / Math.sqrt(Math.max(1, concurrentTrails));
    const trailGain = this.trailGain;
    // 在混合阶段限制密集尾迹的覆盖率，避免仅降低 RGB 后仍被曝光放大。
    if (this.trailProfile && !Array.isArray(this.mesh.material)) {
      this.mesh.material.opacity = Math.min(1, 2 * trailGain);
    }
    camera.getWorldQuaternion(this.cameraQuat);
    for (let i = 0; i < count; i++) {
      const p = this.particles[i];
      const fadeIn = p.fadeIn > 0 ? Math.min(1, p.age / p.fadeIn) : 1;
      const fadeOut = p.fadeOut > 0 ? Math.min(1, Math.max(0, (p.life - p.age) / p.fadeOut)) : 1;
      const runtime = this.layers[p.layerIndex];
      let alpha = p.alpha * runtime.gain
        * (runtime.profile.fadeInEnd ? smooth(fadeIn) : fadeIn)
        * (runtime.profile.fadeOutStart ? smooth(fadeOut) : fadeOut);
      if (runtime.profile.alphaDecay) {
        const [start, end, target] = runtime.profile.alphaDecay;
        const age = p.age / p.life;
        // 倒置或零长度区间表示到达起点即切换到尾部透明度。
        const t = age < start ? 0 : end <= start ? 1 : Math.min(1, (age - start) / (end - start));
        const rise = runtime.profile.alphaRise;
        if (rise && age < start && age < rise[1]) {
          const progress = age <= rise[0] ? 0 : (age - rise[0]) / (rise[1] - rise[0]);
          alpha *= lerp(rise[2], 1, smooth(progress));
        }
        alpha *= lerp(1, target, smooth(t)) * trailGain;
      }
      this.position.set(p.x, p.y, p.z);
      let size = p.size;
      const curves = this.layers[p.layerIndex].profile.radiusScales;
      if (curves?.length) {
        const age = p.age / p.life;
        for (let i = 0; i < curves.length; i++) {
          const [start, end, from, to, bias] = curves[i];
          if (age < start) continue;
          const t = end <= start ? 1 : Math.min(1, (age - start) / (end - start));
          const u = runtime.profile.easedRadiusCurves?.includes(i) ? t * t * (3 - 2 * t)
            : bias > 0 && bias < 1 && bias !== 0.5 ? t ** (Math.log(bias) / Math.log(0.5)) : t;
          size = p.size * Math.max(0, lerp(from, to, u));
        }
      }
      const minSize = runtime.profile.minScreenSize;
      if (minSize && camera.projectionMatrix && camera.matrixWorldInverse) {
        const view = camera.matrixWorldInverse.elements;
        const depth = -(view[2] * p.x + view[6] * p.y + view[10] * p.z + view[14]);
        const projection = camera.projectionMatrix.elements;
        const clipW = projection[15] - projection[11] * depth;
        size = Math.max(size, 2 * minSize * clipW / Math.abs(projection[5]));
      }
      const length = runtime.profile.fixedTrailLength;
      if (length && this.trailAxis.set(p.vx, p.vy, p.vz).lengthSq() > 1e-10) {
        // The particle is the head. Only the width axis turns to face the camera.
        const axis = this.trailAxis.normalize();
        this.position.addScaledVector(axis, -length / 2);
        const view = this.trailNormal;
        if (camera.matrixWorld) view.setFromMatrixPosition(camera.matrixWorld).sub(this.position);
        else view.set(0, 0, 1).applyQuaternion(this.cameraQuat);
        const width = this.trailAcross.crossVectors(axis, view);
        if (width.lengthSq() < 1e-10) {
          view.set(Math.abs(axis.x) < 0.9 ? 1 : 0, Math.abs(axis.x) < 0.9 ? 0 : 1, 0);
          width.crossVectors(axis, view);
        }
        width.normalize();
        this.matrix.makeBasis(width, axis, view.crossVectors(width, axis))
          .scale(this.scale.set(size, length, 1)).setPosition(this.position);
      } else {
        this.scale.set(size, size, 1);
        const facing = runtime.profile.horizontal ? this.groundQuat : this.cameraQuat;
        if (p.roll) this.rolledQuat.set(0, 0, Math.sin(p.roll / 2), Math.cos(p.roll / 2)).premultiply(facing);
        this.matrix.compose(this.position, p.roll ? this.rolledQuat : facing, this.scale);
      }
      this.mesh.setMatrixAt(i, this.matrix);
      this.color.setRGB(p.r, p.g, p.b);
      if (runtime.fadeTarget && runtime.profile.colorFade) {
        const [, start, end] = runtime.profile.colorFade;
        const t = (p.age / p.life - start) / Math.max(1e-6, end - start);
        this.color.lerp(runtime.fadeTarget, Math.min(1, Math.max(0, t)));
      }
      this.color.multiplyScalar(alpha);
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
    this.mesh.dispose();
    this.mesh.geometry.dispose();
    const material = this.mesh.material;
    if (Array.isArray(material)) for (const m of material) m.dispose();
    else material.dispose();
  }

  private advance(p: PcfParticle, step: number): boolean {
    p.age += step;
    if (p.age >= p.life - 1e-8) return false;
    const gravity = this.layers[p.layerIndex].profile.gravity;
    // 梯形积分，避免低帧率下加速下落比伤害窗口提前整帧。
    const vx = p.vx, vy = p.vy, vz = p.vz;
    p.vx += (gravity?.[0] ?? 0) * step;
    p.vy += (gravity?.[1] ?? p.gravityY) * step;
    p.vz += (gravity?.[2] ?? 0) * step;
    if (p.drag > 0) {
      const damping = Math.exp(-p.drag * step);
      p.vx *= damping;
      p.vy *= damping;
      p.vz *= damping;
    }
    p.x += (vx + p.vx) * 0.5 * step;
    p.y += (vy + p.vy) * 0.5 * step;
    p.z += (vz + p.vz) * 0.5 * step;
    return true;
  }

  private spawn(layerIndex: number, age = 0, step = 0): void {
    if (this.disposed || this.particles.length >= this.capacity) return;
    const layer = this.layers[layerIndex];
    const profile = layer.profile;
    const layerCapacity = Math.max(0, Math.floor(profile.capacity));
    if (layerCapacity <= 0 || (this.layerCounts[layerIndex] ?? 0) >= layerCapacity) return;
    const rand = this.random;
    const points = this.controlPoints?.particles;
    const point = points?.length ? points[Math.floor(rand() * points.length)] : undefined;
    if (profile.parentLayer !== undefined && !point) return;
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
    // 位置和径向速度使用同一偏置方向，保持发射器给定的内外半径。
    const radial = this.trailAxis.set(dx, dy, dz);
    if (bias) radial.set(dx * bias[0], dy * bias[1], dz * bias[2]).normalize();
    const box = profile.spawnBox;
    const offX = (profile.spawnOffset?.[0] ?? 0) + (box ? lerp(box[0][0], box[1][0], rand()) : 0);
    const offY = (profile.spawnOffset?.[1] ?? 0) + (box ? lerp(box[0][1], box[1][1], rand()) : 0);
    const offZ = (profile.spawnOffset?.[2] ?? 0) + (box ? lerp(box[0][2], box[1][2], rand()) : 0);
    const back = !profile.lockToControlPoint && step > 0 ? Math.min(1, age / step) : 0;
    const life = lerp(profile.lifeMin, profile.lifeMax, rand() ** (profile.lifetimeExponent ?? 1));
    const particle = {
      layerIndex,
      x: (point ? point.x - point.vx * age : this.originX + lerp(this.offset.x, this.previousOffset.x, back)) + offX + radial.x * spreadRadius,
      y: (point ? point.y - point.vy * age : this.originY + lerp(this.offset.y, this.previousOffset.y, back)) + offY + radial.y * spreadRadius,
      z: (point ? point.z - point.vz * age : this.originZ + lerp(this.offset.z, this.previousOffset.z, back)) + offZ + radial.z * spreadRadius,
      vx: radial.x * speed + velocity.x,
      vy: radial.y * speed + velocity.y,
      vz: radial.z * speed + velocity.z,
      age: 0,
      life,
      roll: profile.rotationDegrees ? lerp(...profile.rotationDegrees, rand()) * Math.PI / 180 : 0,
      size: lerp(profile.sizeMin, profile.sizeMax, rand()),
      r: this.color.r,
      g: this.color.g,
      b: this.color.b,
      alpha: profile.alphaRange ? lerp(...profile.alphaRange, rand()) : profile.alpha,
      fadeIn: profile.fadeInEnd ? fadeTime(profile.fadeInEnd, life, rand) : profile.fadeIn ?? 0,
      fadeOut: profile.fadeOutStart ? life - fadeTime(profile.fadeOutStart, life, rand) : profile.fadeOut ?? 0,
      gravityY: profile.gravityY,
      // PCF 的 drag 为每个参考步的阻尼，换算为按秒积分的指数系数。
      drag: (profile.drag ?? 0) * 30,
    };
    if (!this.advance(particle, age)) return;
    this.particles.push(particle);
    this.layerCounts[layerIndex] += 1;
  }
}
