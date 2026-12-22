/** `env_beam` 的加法光束（面向相机的四边形带）。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from '../particles.js';
import { sourceToWorld } from '../../../ts-shared/coords.js';
import { parseEntityColor } from './colors.js';

/** `BoltWidth` 缺失时的宽度（HU，Source 默认 2）。 */
const DEFAULT_BOLT_WIDTH = 2;
/** 画在透明光效层最后（lasers 13 之后）。 */
const BEAM_RENDER_ORDER = 14;

/** `env_beam` 发光能量束着色器：支持 `SF_BEAM_SHADEIN`/`SF_BEAM_SHADEOUT` 雾化淡出尾迹、炽热白核与动态能量脉动（单 draw call）。 */
const BEAM_VERT = /* glsl */ `
attribute vec4 aBeamParams;
varying vec2 vUv;
varying vec4 vColor;
varying vec4 vParams;
void main() {
	vUv = uv;
	vColor = color;
	vParams = aBeamParams;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const BEAM_FRAG = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying vec4 vColor;
varying vec4 vParams;
void main() {
	float d = abs(vUv.x * 2.0 - 1.0);
	float edge = max(0.0, 1.0 - d * d);
	// 沿光束轴向柔和收口，消除在墙面/锚点处的硬切边界。
	float endFade = smoothstep(0.0, 0.04, vUv.y) * smoothstep(1.0, 0.96, vUv.y);
	float scroll = vParams.x;
	float noiseAmp = vParams.y;
	float shadeIn = vParams.z;
	float shadeOut = vParams.w;
	float wave = sin(vUv.y * 18.0 - uTime * (2.6 + scroll * 0.45)) * 0.5 + 0.5;
	float ripple = sin(vUv.y * 41.0 + uTime * (4.2 + scroll * 0.7)) * 0.5 + 0.5;
	float pulse = mix(1.0, 0.78 + 0.22 * (wave * 0.65 + ripple * 0.35), clamp(0.28 + noiseAmp * 0.06, 0.28, 0.85));

	float shadeFade = 1.0;
	if (shadeIn > 0.5) shadeFade *= pow(clamp(vUv.y, 0.0, 1.0), 1.35);
	if (shadeOut > 0.5) shadeFade *= pow(clamp(1.0 - vUv.y, 0.0, 1.0), 1.35);

	float intensity;
	float coreMix;
	if (shadeIn > 0.5 || shadeOut > 0.5) {
		float mistFlow = uTime * (1.2 + scroll * 0.08);
		float m1 = sin(vUv.y * 14.0 - mistFlow + vUv.x * 5.0) * 0.5 + 0.5;
		float m2 = cos(vUv.y * 27.0 + mistFlow * 0.7 - vUv.x * 7.5) * 0.5 + 0.5;
		float mistNoise = 0.68 + 0.32 * (m1 * 0.6 + m2 * 0.4);
		float hotCore = exp(-d * d * 24.0) * pow(shadeFade, 1.65) * 0.90;
		float mist = pow(edge, 1.45) * pow(shadeFade, 0.72) * mistNoise * 0.58;
		intensity = (hotCore + mist) * endFade * pulse;
		coreMix = clamp(hotCore * 0.75, 0.0, 0.75);
	} else {
		float hotCore = exp(-d * d * 18.0) * 0.85;
		float outerPlasma = pow(edge, 1.85) * 0.65;
		intensity = (hotCore + outerPlasma) * endFade * pulse;
		coreMix = clamp(hotCore * 0.72, 0.0, 0.72);
	}
	if (intensity <= 0.002) discard;

	vec3 baseCol = vColor.rgb;
	vec3 col = mix(baseCol, max(baseCol, vec3(1.0)), coreMix) * intensity;
	gl_FragColor = vec4(col, intensity);
}
`;

/** 一条 `env_beam`（两端已换算到 Y-up 世界坐标）。 */
export interface BeamEntity {
  start: THREE.Vector3;
  end: THREE.Vector3;
  /** 视觉全宽（HU）。 */
  width: number;
  /** 线性空间颜色（`rendercolor × renderamt/255`）。 */
  color: THREE.Color;
  /** 实体块下标（运行期 `TurnOn`/`TurnOff` 寻址）；手动构造可省略。 */
  entityIndex?: number;
  /** 初始可见性（`spawnflags & 1` 等同 `SF_BEAM_STARTON`）；省略按可见处理。 */
  visible?: boolean;
  /** Source `TextureScroll` 流动速率。 */
  scrollRate?: number;
  /** Source `NoiseAmplitude` 扰动幅度。 */
  noiseAmplitude?: number;
  /** `SF_BEAM_SHADEIN` (bit 7 = 128)：起点渐入。 */
  shadeIn?: boolean;
  /** `SF_BEAM_SHADEOUT` (bit 8 = 256)：终点雾化渐出。 */
  shadeOut?: boolean;
}

/** 从实体键值块里收集 `env_beam`。 */
export function collectBeamEntities(blocks: EntityBlockRecords): BeamEntity[] {
  /** `targetname` → 世界坐标（同名取第一个）。 */
  const origins = new Map<string, [number, number, number]>();
  for (const block of blocks) {
    const name = (block['targetname'] ?? '').trim();
    if (name.length === 0 || origins.has(name)) continue;
    const src = parseVec3(block['origin'], [0, 0, 0]);
    // Source Z-up → 引擎 Y-up：world = (src.y, src.z, src.x)。
    origins.set(name, sourceToWorld(src));
  }
  const out: BeamEntity[] = [];
  for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
    const block = blocks[entityIndex];
    if (block['classname'] !== 'env_beam') continue;
    const ownSrc = parseVec3(block['origin'], [0, 0, 0]);
    const ownW = sourceToWorld(ownSrc);
    const own = new THREE.Vector3(ownW[0], ownW[1], ownW[2]);
    const startName = (block['LightningStart'] ?? '').trim();
    const endName = (block['LightningEnd'] ?? '').trim();
    const startOrigin = startName.length > 0 ? origins.get(startName) : undefined;
    const endOrigin = endName.length > 0 ? origins.get(endName) : undefined;
    const start = startOrigin
      ? new THREE.Vector3(startOrigin[0], startOrigin[1], startOrigin[2])
      : own.clone();
    let end: THREE.Vector3;
    if (endOrigin) {
      end = new THREE.Vector3(endOrigin[0], endOrigin[1], endOrigin[2]);
    } else {
      const targetSrc = parseVec3(block['targetpoint'], [Number.NaN, Number.NaN, Number.NaN]);
      end = Number.isFinite(targetSrc[0])
        ? new THREE.Vector3(targetSrc[1], targetSrc[2], targetSrc[0])
        : start.clone().add(new THREE.Vector3(0, 0, -64));
    }
    if (!(start.distanceTo(end) > 1e-3)) continue;
    const widthRaw = Number.parseFloat(block['BoltWidth'] ?? '');
    const width = Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : DEFAULT_BOLT_WIDTH;
    const color = new THREE.Color();
    parseEntityColor(block['rendercolor'], block['renderamt'], color);
    const hdrRaw = Number.parseFloat(block['hdrcolorscale'] ?? block['HDRColorScale'] ?? '');
    if (Number.isFinite(hdrRaw) && hdrRaw > 0) {
      color.multiplyScalar(Math.max(0.5, Math.min(2.2, hdrRaw)));
    }
    const spawnflags = Number.parseInt(block['spawnflags'] ?? '0', 10);
    const scrollRate = Number.parseFloat(block['TextureScroll'] ?? block['texturescroll'] ?? '0') || 0;
    const noiseAmplitude = Number.parseFloat(block['NoiseAmplitude'] ?? block['noiseamplitude'] ?? '0') || 0;
    const shadeIn = (spawnflags & 128) !== 0;
    const shadeOut = (spawnflags & 256) !== 0;
    out.push({ start, end, width, color, entityIndex, visible: (spawnflags & 1) !== 0, scrollRate, noiseAmplitude, shadeIn, shadeOut });
  }
  return out;
}

interface DynamicBeamEntry {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  positions: Float32Array;
  baseStart: THREE.Vector3;
  baseEnd: THREE.Vector3;
  start: THREE.Vector3;
  end: THREE.Vector3;
  width: number;
  hasShade: boolean;
  visible: boolean;
}

/** 一整类 `env_beam`：所有光束一个加法 ribbon mesh，1 次 draw；每帧按视线重写加宽方向。 */
export class Beams {
  readonly root = new THREE.Group();
  readonly count: number;
  private readonly beams: BeamEntity[];
  private readonly baseStarts: THREE.Vector3[];
  private readonly baseEnds: THREE.Vector3[];
  private readonly startVisible: boolean[];
  private readonly visible: Uint8Array;
  private readonly slotByEntity = new Map<number, number>();
  private readonly dynamicBeams = new Map<number, DynamicBeamEntry>();
  private readonly movedSlots = new Set<number>();
  private positionsDirty = false;
  private readonly texture: THREE.Texture | null;
  private readonly geometry: THREE.BufferGeometry | null;
  private readonly material: THREE.ShaderMaterial | null;
  private readonly positions: Float32Array;
  private readonly viewDir = new THREE.Vector3();
  private readonly beamDir = new THREE.Vector3();
  private readonly perp = new THREE.Vector3();
  private startClusters: Int32Array | null = null;
  private endClusters: Int32Array | null = null;
  private mesh: THREE.Mesh | null = null;
  private readonly lastViewDir = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN);
  private lastVisHash = -1;
  private lastVisibleCount = -1;

  constructor(beams: BeamEntity[]) {
    this.beams = beams;
    this.baseStarts = beams.map((b) => b.start.clone());
    this.baseEnds = beams.map((b) => b.end.clone());
    this.startVisible = beams.map((b) => b.visible !== false);
    this.count = beams.length;
    this.visible = new Uint8Array(beams.length);
    for (let i = 0; i < beams.length; i++) {
      this.visible[i] = beams[i].visible === false ? 0 : 1;
      const entityIndex = beams[i].entityIndex;
      if (entityIndex !== undefined) this.slotByEntity.set(entityIndex, i);
    }
    this.root.name = 'entity-beams';
    const quads = Math.max(1, beams.length);
    this.positions = new Float32Array(quads * 12);
    const colors = new Float32Array(quads * 16);
    const uvs = new Float32Array(quads * 8);
    const beamParams = new Float32Array(quads * 16);
    const indices: number[] = [];
    for (let q = 0; q < quads; q++) {
      const v = q * 4;
      const uvOffset = q * 8;
      // 顶点顺序 p0/p1/p2/p3 = 起点-半宽 / 起点+半宽 / 终点+半宽 / 终点-半宽。
      uvs[uvOffset] = 0;
      uvs[uvOffset + 1] = 0;
      uvs[uvOffset + 2] = 1;
      uvs[uvOffset + 3] = 0;
      uvs[uvOffset + 4] = 1;
      uvs[uvOffset + 5] = 1;
      uvs[uvOffset + 6] = 0;
      uvs[uvOffset + 7] = 1;
      indices.push(v, v + 1, v + 2, v, v + 2, v + 3);
      if (q < beams.length) {
        const color = beams[q].color;
        const scroll = beams[q].scrollRate ?? 0;
        const noise = beams[q].noiseAmplitude ?? 0;
        const shadeIn = beams[q].shadeIn ? 1 : 0;
        const shadeOut = beams[q].shadeOut ? 1 : 0;
        const colorOffset = q * 16;
        for (let vert = 0; vert < 4; vert++) {
          const c = colorOffset + vert * 4;
          colors[c] = color.r;
          colors[c + 1] = color.g;
          colors[c + 2] = color.b;
          colors[c + 3] = 1;
          beamParams[c] = scroll;
          beamParams[c + 1] = noise;
          beamParams[c + 2] = shadeIn;
          beamParams[c + 3] = shadeOut;
        }
      }
    }
    this.texture = null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
    geometry.setAttribute('aBeamParams', new THREE.BufferAttribute(beamParams, 4));
    geometry.setIndex(indices);
    geometry.setDrawRange(0, quads * 6);
    this.geometry = geometry;
    const material = new THREE.ShaderMaterial({
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: {
        uTime: { value: 0 },
      },
      vertexColors: true,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: false,
    });
    this.material = material;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = BEAM_RENDER_ORDER;
    mesh.userData.vbspNoCull = true;
    this.mesh = mesh;
    this.root.add(mesh);
  }

  get draws(): number {
    let n = this.visible.some((on) => on !== 0) ? 1 : 0;
    for (const dyn of this.dynamicBeams.values()) if (dyn.mesh.visible) n++;
    return n;
  }

  /** 当前开启的 beam 数。 */
  get visibleCount(): number {
    let n = 0;
    for (let i = 0; i < this.visible.length; i++) if (this.visible[i] !== 0) n++;
    for (const dyn of this.dynamicBeams.values()) if (dyn.visible) n++;
    return n;
  }

  /** 运行期 `TurnOn` / `TurnOff` / `Toggle`；非 env_beam 下标返回 false。 */
  setEntityVisible(entityIndex: number, visible: boolean): boolean {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) {
      this.visible[slot] = visible ? 1 : 0;
      return true;
    }
    const dyn = this.dynamicBeams.get(entityIndex);
    if (dyn) {
      dyn.visible = visible;
      dyn.mesh.visible = visible;
      return true;
    }
    return false;
  }

  /** 当前可见性；非 env_beam 下标返回 null。 */
  isEntityVisible(entityIndex: number): boolean | null {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) return this.visible[slot] !== 0;
    const dyn = this.dynamicBeams.get(entityIndex);
    return dyn ? dyn.visible : null;
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) {
      const bs = this.baseStarts[slot];
      const be = this.baseEnds[slot];
      this.beams[slot].start.set(bs.x + offset[0], bs.y + offset[1], bs.z + offset[2]);
      this.beams[slot].end.set(be.x + offset[0], be.y + offset[1], be.z + offset[2]);
      this.movedSlots.add(slot);
      this.positionsDirty = true;
      return;
    }
    const dyn = this.dynamicBeams.get(entityIndex);
    if (dyn) {
      dyn.start.set(dyn.baseStart.x + offset[0], dyn.baseStart.y + offset[1], dyn.baseStart.z + offset[2]);
      dyn.end.set(dyn.baseEnd.x + offset[0], dyn.baseEnd.y + offset[1], dyn.baseEnd.z + offset[2]);
    }
  }

  cloneEntity(srcIndex: number, dstIndex: number, offset: readonly [number, number, number]): boolean {
    const srcSlot = this.slotByEntity.get(srcIndex);
    if (srcSlot === undefined || !this.material) return false;
    if (this.dynamicBeams.has(dstIndex)) this.removeEntity(dstIndex);
    const src = this.beams[srcSlot];
    const delta = new THREE.Vector3(offset[0], offset[1], offset[2]);
    const baseStart = this.baseStarts[srcSlot].clone().add(delta);
    const baseEnd = this.baseEnds[srcSlot].clone().add(delta);
    const positions = new Float32Array(12);
    const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const colors = new Float32Array(16);
    const beamParams = new Float32Array(16);
    const scroll = src.scrollRate ?? 0;
    const noise = src.noiseAmplitude ?? 0;
    const shadeIn = src.shadeIn ? 1 : 0;
    const shadeOut = src.shadeOut ? 1 : 0;
    for (let vert = 0; vert < 4; vert++) {
      const c = vert * 4;
      colors[c] = src.color.r;
      colors[c + 1] = src.color.g;
      colors[c + 2] = src.color.b;
      colors[c + 3] = 1;
      beamParams[c] = scroll;
      beamParams[c + 1] = noise;
      beamParams[c + 2] = shadeIn;
      beamParams[c + 3] = shadeOut;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
    geometry.setAttribute('aBeamParams', new THREE.BufferAttribute(beamParams, 4));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.frustumCulled = false;
    mesh.renderOrder = BEAM_RENDER_ORDER;
    mesh.userData.vbspNoCull = true;
    const visible = this.startVisible[srcSlot];
    mesh.visible = visible;
    this.root.add(mesh);
    this.dynamicBeams.set(dstIndex, {
      mesh,
      geometry,
      positions,
      baseStart,
      baseEnd,
      start: baseStart.clone(),
      end: baseEnd.clone(),
      width: src.width,
      hasShade: Boolean(src.shadeIn || src.shadeOut),
      visible,
    });
    return true;
  }

  removeEntity(entityIndex: number): boolean {
    const dyn = this.dynamicBeams.get(entityIndex);
    if (!dyn) return false;
    this.root.remove(dyn.mesh);
    dyn.geometry.dispose();
    this.dynamicBeams.delete(entityIndex);
    return true;
  }

  /** 每帧按视线方向重写加宽方向（`Cross(viewForward, beamDir)`），与 `lasers.ts` 同口径，并按 PVS 剔除不可见房间光束。 */
  update(
    camera: THREE.Camera,
    pvs: { isVisible(clusterId: number): boolean; getClusterAt(pos: { x: number; y: number; z: number }): number } | null = null,
  ): void {
    if (this.beams.length === 0 && this.dynamicBeams.size === 0) return;
    if (this.material) this.material.uniforms.uTime.value = performance.now() * 0.001;
    camera.getWorldDirection(this.viewDir);
    if (this.dynamicBeams.size > 0) {
      for (const dyn of this.dynamicBeams.values()) {
        const pvsCulled = pvs !== null && (() => {
          const sc = pvs.getClusterAt(dyn.start);
          const ec = pvs.getClusterAt(dyn.end);
          return sc >= 0 && ec >= 0 && !pvs.isVisible(sc) && !pvs.isVisible(ec);
        })();
        this.beamDir.subVectors(dyn.end, dyn.start);
        const len = this.beamDir.length();
        if (!dyn.visible || pvsCulled || !(len > 1e-3)) {
          dyn.mesh.visible = false;
          continue;
        }
        this.beamDir.multiplyScalar(1 / len);
        this.perp.crossVectors(this.viewDir, this.beamDir);
        if (this.perp.lengthSq() < 1e-8) this.perp.set(1, 0, 0);
        this.perp.normalize().multiplyScalar(dyn.width * (dyn.hasShade ? 1.65 : 1) * 0.5);
        const { x: px, y: py, z: pz } = this.perp;
        const s = dyn.start;
        const e = dyn.end;
        dyn.positions[0] = s.x - px; dyn.positions[1] = s.y - py; dyn.positions[2] = s.z - pz;
        dyn.positions[3] = s.x + px; dyn.positions[4] = s.y + py; dyn.positions[5] = s.z + pz;
        dyn.positions[6] = e.x + px; dyn.positions[7] = e.y + py; dyn.positions[8] = e.z + pz;
        dyn.positions[9] = e.x - px; dyn.positions[10] = e.y - py; dyn.positions[11] = e.z - pz;
        (dyn.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
        dyn.mesh.visible = true;
      }
    }
    if (this.beams.length === 0) return;
    if (pvs && !this.startClusters) {
      this.startClusters = new Int32Array(this.beams.length);
      this.endClusters = new Int32Array(this.beams.length);
      for (let i = 0; i < this.beams.length; i++) {
        this.startClusters[i] = pvs.getClusterAt(this.beams[i].start);
        this.endClusters[i] = pvs.getClusterAt(this.beams[i].end);
      }
      this.movedSlots.clear();
    } else if (pvs && this.startClusters && this.endClusters && this.movedSlots.size > 0) {
      for (const slot of this.movedSlots) {
        this.startClusters[slot] = pvs.getClusterAt(this.beams[slot].start);
        this.endClusters[slot] = pvs.getClusterAt(this.beams[slot].end);
      }
      this.movedSlots.clear();
    }
    let visHash = 0;
    let visibleCount = 0;
    for (let i = 0; i < this.beams.length; i++) {
      const beam = this.beams[i];
      const pvsCulled =
        this.visible[i] === 0
        || (pvs !== null
          && this.startClusters !== null
          && this.endClusters !== null
          && this.startClusters[i] >= 0
          && this.endClusters[i] >= 0
          && !pvs.isVisible(this.startClusters[i])
          && !pvs.isVisible(this.endClusters[i]));
      if (!pvsCulled && beam.start.distanceToSquared(beam.end) > 1e-6) {
        visibleCount++;
        visHash = (visHash * 31 + (i + 1)) | 0;
      }
    }
    if (visibleCount === 0) {
      if (this.mesh) this.mesh.visible = false;
      this.lastVisHash = visHash;
      this.lastVisibleCount = 0;
      this.positionsDirty = false;
      return;
    }
    if (
      !this.positionsDirty
      && visHash === this.lastVisHash
      && visibleCount === this.lastVisibleCount
      && this.viewDir.dot(this.lastViewDir) > 0.999999
    ) {
      if (this.mesh) this.mesh.visible = true;
      return;
    }
    this.positionsDirty = false;
    for (let i = 0; i < this.beams.length; i++) {
      const beam = this.beams[i];
      const pvsCulled =
        this.visible[i] === 0
        || (pvs !== null
          && this.startClusters !== null
          && this.endClusters !== null
          && this.startClusters[i] >= 0
          && this.endClusters[i] >= 0
          && !pvs.isVisible(this.startClusters[i])
          && !pvs.isVisible(this.endClusters[i]));
      this.beamDir.subVectors(beam.end, beam.start);
      const length = this.beamDir.length();
      const v = i * 4;
      if (pvsCulled || !(length > 1e-3)) {
        // 退化或 PVS 不可见光束：塌成零面积。
        for (let vert = 0; vert < 4; vert++) {
          const p = (v + vert) * 3;
          this.positions[p] = beam.start.x;
          this.positions[p + 1] = beam.start.y;
          this.positions[p + 2] = beam.start.z;
        }
        continue;
      }
      this.beamDir.multiplyScalar(1 / length);
      this.perp.crossVectors(this.viewDir, this.beamDir);
      if (this.perp.lengthSq() < 1e-8) {
        // 视线与梁几乎平行：退化成一个方向（保证有面积，不产生 NaN）。
        this.perp.set(1, 0, 0);
      }
      this.perp.normalize().multiplyScalar(beam.width * 0.5);
      const { x: px, y: py, z: pz } = this.perp;
      const s = beam.start;
      const e = beam.end;
      const write = (vert: number, x: number, y: number, z: number): void => {
        const offset = (v + vert) * 3;
        this.positions[offset] = x;
        this.positions[offset + 1] = y;
        this.positions[offset + 2] = z;
      };
      write(0, s.x - px, s.y - py, s.z - pz);
      write(1, s.x + px, s.y + py, s.z + pz);
      write(2, e.x + px, e.y + py, e.z + pz);
      write(3, e.x - px, e.y - py, e.z - pz);
    }
    if (this.geometry) {
      (this.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    }
    if (this.mesh) this.mesh.visible = true;
    this.lastViewDir.copy(this.viewDir);
    this.lastVisHash = visHash;
    this.lastVisibleCount = visibleCount;
  }

  dispose(): void {
    for (const dyn of this.dynamicBeams.values()) dyn.geometry.dispose();
    this.dynamicBeams.clear();
    this.geometry?.dispose();
    this.material?.dispose();
    this.texture?.dispose();
    this.root.clear();
  }
}
