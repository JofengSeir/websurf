/** `env_beam` 的加法光束（直线与闭环光带）。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from './entity-blocks.js';
import { sourceToWorld, threeEulerToWorldQuat, worldQuatRotate } from '../../ts-shared/coords.js';
import { parseEntityColor } from './colors.js';

/** `BoltWidth` 缺失时的宽度（HU，Source 默认 2）。 */
const DEFAULT_BOLT_WIDTH = 2;
/** 画在透明光效层最后（lasers 13 之后）。 */
const BEAM_RENDER_ORDER = 14;

/** `env_beam` 发光能量束着色器：支持 `SF_BEAM_SHADEIN`/`SF_BEAM_SHADEOUT` 雾化淡出尾迹、炽热白核与动态能量脉动（单 draw call）。 */
const BEAM_VERT = /* glsl */ `
attribute vec4 aBeamParams;
attribute vec3 aCenter;
uniform float uViewportHeight;
varying float vCoverage;
varying vec2 vUv;
varying vec4 vColor;
varying vec4 vParams;
void main() {
	vUv = uv;
	vColor = color;
	vParams = aBeamParams;
	vec4 view = modelViewMatrix * vec4(position, 1.0);
	vec3 side = mat3(modelViewMatrix) * (position - aCenter);
	// 远处窄光带至少覆盖一组像素，片元亮度仍按实际覆盖率衰减。
	float pixels = length(side.xy) * uViewportHeight * projectionMatrix[1][1] / max(0.001, -view.z);
	vCoverage = min(1.0, pixels / 3.0);
	view.xyz += side * (1.0 / max(vCoverage, 0.001) - 1.0);
	gl_Position = projectionMatrix * view;
}
`;

const BEAM_FRAG = /* glsl */ `
uniform float uTime;
varying float vCoverage;
varying vec2 vUv;
varying vec4 vColor;
varying vec4 vParams;
void main() {
	float d = abs(vUv.x * 2.0 - 1.0);
	float edge = max(0.0, 1.0 - d * d);
	// 沿光束轴向柔和收口，消除在墙面/锚点处的硬切边界。
	float endFade = smoothstep(0.0, 0.04, vUv.y) * (1.0 - smoothstep(0.96, 1.0, vUv.y));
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
	if (shadeIn < 0.0) {
		// 闭环在标称宽度内形成连续亮带，外侧半宽只保留渐隐。
		float band = 1.0 - smoothstep(0.32, 0.72, d);
		float halo = 0.55 * edge * edge;
		float radiance = (band + halo) * pulse;
		vec3 tint = mix(vColor.rgb, max(vColor.rgb, vec3(1.0)), 0.6 * band);
		// 加法混合已使用源透明度，亮度曲线只应用一次。
		gl_FragColor = vec4(tint * max(radiance, 1.0), min(radiance, 1.0) * vCoverage);
		return;
	} else if (shadeIn > 0.5 || shadeOut > 0.5) {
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
	gl_FragColor = vec4(col, intensity * vCoverage);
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
  /** SF_BEAM_RING 的两个锚点是圆的直径端点。 */
  ring?: boolean;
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
    out.push({ start, end, width, color, entityIndex, ring: (spawnflags & 8) !== 0, visible: (spawnflags & 1) !== 0, scrollRate, noiseAmplitude, shadeIn, shadeOut });
  }
  return out;
}

interface DynamicBeamEntry {
  anchors?: readonly [number | null, number | null];
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  positions: Float32Array;
  baseStart: THREE.Vector3;
  baseEnd: THREE.Vector3;
  start: THREE.Vector3;
  end: THREE.Vector3;
  width: number;
  ring: boolean;
  hasShade: boolean;
  visible: boolean;
}

const circle = Array.from({ length: 96 }, (_, i) => {
  const angle = i * Math.PI * 2 / 96;
  return { cos: Math.cos(angle), sin: Math.sin(angle) };
});

function makeBeamGeometry(beams: readonly BeamEntity[]) {
  const offsets = [0];
  for (const beam of beams) offsets.push(offsets[offsets.length - 1] + (beam.ring ? circle.length * 2 : 4));
  const count = offsets[beams.length];
  const positions = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4);
  const beamParams = new Float32Array(count * 4);
  const indices: number[] = [];
  beams.forEach((beam, i) => {
    const v = offsets[i];
    if (beam.ring) {
      // 闭环没有首尾，沿轴取中点以避开端点淡出。
      for (let j = v; j < offsets[i + 1]; j += 2) {
        const next = j + 2 === offsets[i + 1] ? v : j + 2;
        uvs.set([0, 0.5, 1, 0.5], j * 2);
        indices.push(j, j + 1, next + 1, j, next + 1, next);
      }
    } else {
      uvs.set([0, 0, 1, 0, 1, 1, 0, 1], v * 2);
      indices.push(v, v + 1, v + 2, v, v + 2, v + 3);
    }
    const color = [beam.color.r, beam.color.g, beam.color.b, 1];
    const params = [beam.scrollRate ?? 0, beam.noiseAmplitude ?? 0, beam.ring ? -1 : beam.shadeIn ? 1 : 0, beam.shadeOut ? 1 : 0];
    for (let j = v; j < offsets[i + 1]; j++) {
      colors.set(color, j * 4);
      beamParams.set(params, j * 4);
    }
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aCenter', new THREE.BufferAttribute(new Float32Array(positions.length), 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
  geometry.setAttribute('aBeamParams', new THREE.BufferAttribute(beamParams, 4));
  geometry.setIndex(indices);
  return { geometry, positions, offsets };
}

function uploadBeamPositions(geometry: THREE.BufferGeometry): void {
  const positions = geometry.getAttribute('position') as THREE.BufferAttribute;
  const centers = geometry.getAttribute('aCenter') as THREE.BufferAttribute;
  for (let i = 0; i < positions.array.length; i += 6) {
    for (let axis = i; axis < i + 3; axis++) {
      centers.array[axis] = centers.array[axis + 3] = (positions.array[axis] + positions.array[axis + 3]) * 0.5;
    }
  }
  positions.needsUpdate = centers.needsUpdate = true;
}

export class Beams {
  readonly root = new THREE.Group();
  readonly count: number;
  private readonly beams: BeamEntity[];
  private readonly baseStarts: THREE.Vector3[];
  private readonly baseEnds: THREE.Vector3[];
  private readonly followers = new Map<number, Set<DynamicBeamEntry>>();
  private readonly startVisible: boolean[];
  private readonly baseWidths: number[];
  private readonly visible: Uint8Array;
  private readonly slotByEntity = new Map<number, number>();
  private readonly dynamicBeams = new Map<number, DynamicBeamEntry>();
  private readonly movedSlots = new Set<number>();
  private positionsDirty = false;
  private readonly texture: THREE.Texture | null;
  private readonly geometry: THREE.BufferGeometry | null;
  private readonly material: THREE.ShaderMaterial | null;
  private readonly positions: Float32Array;
  private readonly offsets: number[];
  private readonly radiusAxis = new THREE.Vector3();
  private readonly crossAxis = new THREE.Vector3();
  private readonly tangent = new THREE.Vector3();
  private readonly point = new THREE.Vector3();

  private writeRing(out: Float32Array, vertex: number, beam: Pick<BeamEntity, 'start' | 'end' | 'width'>): void {
    const { start, end, width } = beam;
    const a = this.radiusAxis.subVectors(end, start).multiplyScalar(0.5);
    // 第二条半径水平且垂直于直径，保留近竖直直径在 XZ 上的朝向。
    const b = this.crossAxis.set(-a.z, 0, a.x);
    if (b.lengthSq() < 1e-12) b.set(1, 0, 0);
    b.setLength(a.length());
    for (const { cos, sin } of circle) {
      const p = this.point.copy(start).addScaledVector(a, 1 + cos).addScaledVector(b, sin);
      this.tangent.copy(b).multiplyScalar(cos).addScaledVector(a, -sin);
      const side = this.perp.crossVectors(this.rayAt(p), this.tangent);
      if (side.lengthSq() < 1e-12) side.copy(a).multiplyScalar(cos).addScaledVector(b, sin);
      // 闭环的两侧为柔光预留空间，不改变中心线半径。
      side.setLength(width);
      p.sub(side).toArray(out, vertex * 3);
      p.addScaledVector(side, 2).toArray(out, vertex * 3 + 3);
      vertex += 2;
    }
  }
  private readonly viewDir = new THREE.Vector3();
  private readonly eye = new THREE.Vector3();
  private readonly lastEye = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN);
  private readonly ray = new THREE.Vector3();
  private perspective = false;
  private lastPerspective = false;

  private rayAt(point: THREE.Vector3): THREE.Vector3 {
    return this.perspective ? this.ray.subVectors(point, this.eye) : this.viewDir;
  }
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
    this.baseWidths = beams.map((b) => b.width);
    this.count = beams.length;
    this.visible = new Uint8Array(beams.length);
    for (let i = 0; i < beams.length; i++) {
      this.visible[i] = beams[i].visible === false ? 0 : 1;
      const entityIndex = beams[i].entityIndex;
      if (entityIndex !== undefined) this.slotByEntity.set(entityIndex, i);
    }
    this.root.name = 'entity-beams';
    const { geometry, positions, offsets } = makeBeamGeometry(beams);
    this.positions = positions;
    this.offsets = offsets;
    this.texture = null;
    this.geometry = geometry;
    const material = new THREE.ShaderMaterial({
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uViewportHeight: { value: 1 },
      },
      vertexColors: true,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: false,
    });
    const viewport = new THREE.Vector4();
    material.onBeforeRender = renderer => {
      material.uniforms.uViewportHeight.value = renderer.getCurrentViewport(viewport).w;
    };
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

  resetRoundState(): void {
    for (let i = 0; i < this.beams.length; i++) {
      const beam = this.beams[i];
      beam.start.copy(this.baseStarts[i]);
      beam.end.copy(this.baseEnds[i]);
      beam.width = this.baseWidths[i];
      this.visible[i] = this.startVisible[i] ? 1 : 0;
    }
    this.movedSlots.clear();
    this.startClusters = this.endClusters = null;
    this.positionsDirty = true;
  }

  setWidth(entityIndex: number, size: number): void {
    const dyn = this.dynamicBeams.get(entityIndex);
    if (dyn) dyn.width = size;
    const slot = this.slotByEntity.get(entityIndex);
    if (slot !== undefined) {
      this.beams[slot].width = size;
      this.positionsDirty = true;
    }
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    const followers = this.followers.get(entityIndex);
    if (followers) for (const beam of followers) {
      if (beam.anchors?.[0] === entityIndex) beam.start.copy(beam.baseStart).add(this.beamDir.fromArray(offset));
      if (beam.anchors?.[1] === entityIndex) beam.end.copy(beam.baseEnd).add(this.beamDir.fromArray(offset));
    }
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
      if (dyn.anchors?.[0] == null) dyn.start.set(dyn.baseStart.x + offset[0], dyn.baseStart.y + offset[1], dyn.baseStart.z + offset[2]);
      if (dyn.anchors?.[1] == null) dyn.end.set(dyn.baseEnd.x + offset[0], dyn.baseEnd.y + offset[1], dyn.baseEnd.z + offset[2]);
    }
  }

  cloneEntity(
    srcIndex: number,
    dstIndex: number,
    offset: readonly [number, number, number],
    anchors?: readonly [number | null, number | null],
    rotation?: readonly [number, number, number],
    pivot?: readonly [number, number, number],
  ): boolean {
    const srcSlot = this.slotByEntity.get(srcIndex);
    if (srcSlot === undefined || !this.material) return false;
    if (this.dynamicBeams.has(dstIndex)) this.removeEntity(dstIndex);
    const src = this.beams[srcSlot];
    const delta = new THREE.Vector3(offset[0], offset[1], offset[2]);
    const baseStart = this.baseStarts[srcSlot].clone();
    const baseEnd = this.baseEnds[srcSlot].clone();
    if (rotation && pivot) {
      const q = threeEulerToWorldQuat([rotation[0], rotation[1], rotation[2]]);
      const rotate = (v: THREE.Vector3): void => {
        const r = worldQuatRotate(q, [v.x - pivot[0], v.y - pivot[1], v.z - pivot[2]]);
        v.set(r[0] + pivot[0], r[1] + pivot[1], r[2] + pivot[2]);
      };
      rotate(baseStart);
      rotate(baseEnd);
    }
    baseStart.add(delta);
    baseEnd.add(delta);
    const { geometry, positions } = makeBeamGeometry([src]);
    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.layers.mask = this.root.layers.mask;
    mesh.frustumCulled = false;
    mesh.renderOrder = BEAM_RENDER_ORDER;
    mesh.userData.vbspNoCull = true;
    const visible = this.startVisible[srcSlot];
    mesh.visible = visible;
    this.root.add(mesh);
    const entry: DynamicBeamEntry = {
      anchors,
      mesh,
      geometry,
      positions,
      baseStart,
      baseEnd,
      start: baseStart.clone(),
      end: baseEnd.clone(),
      width: src.width,
      ring: !!src.ring,
      hasShade: Boolean(src.shadeIn || src.shadeOut),
      visible,
    };
    this.dynamicBeams.set(dstIndex, entry);
    for (const id of anchors ?? []) {
      if (id == null) continue;
      let group = this.followers.get(id);
      if (!group) this.followers.set(id, group = new Set());
      group.add(entry);
    }
    return true;
  }

  removeEntity(entityIndex: number): boolean {
    const dyn = this.dynamicBeams.get(entityIndex);
    if (!dyn) return false;
    this.root.remove(dyn.mesh);
    dyn.geometry.dispose();
    for (const id of dyn.anchors ?? []) {
      if (id == null) continue;
      const group = this.followers.get(id);
      group?.delete(dyn);
      if (!group?.size) this.followers.delete(id);
    }
    this.dynamicBeams.delete(entityIndex);
    return true;
  }

  /** 透视投影按每条光束处的视线加宽，避免屏幕边缘的光束侧对相机而消失。 */
  update(
    camera: THREE.Camera,
    pvs: { isVisible(clusterId: number): boolean; getClusterAt(pos: { x: number; y: number; z: number }): number } | null = null,
  ): void {
    if (this.beams.length === 0 && this.dynamicBeams.size === 0) return;
    if (this.material) this.material.uniforms.uTime.value = performance.now() * 0.001;
    camera.getWorldDirection(this.viewDir);
    this.perspective = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    this.eye.setFromMatrixPosition(camera.matrixWorld);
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
        if (dyn.ring) {
          this.writeRing(dyn.positions, 0, dyn);
          uploadBeamPositions(dyn.geometry);
          dyn.mesh.visible = true;
          continue;
        }
        this.beamDir.multiplyScalar(1 / len);
        this.perp.crossVectors(this.rayAt(dyn.start), this.beamDir);
        if (this.perp.lengthSq() < 1e-8) this.perp.set(1, 0, 0);
        this.perp.normalize().multiplyScalar(dyn.width * (dyn.hasShade ? 1.65 : 1) * 0.5);
        const { x: px, y: py, z: pz } = this.perp;
        const s = dyn.start;
        const e = dyn.end;
        dyn.positions[0] = s.x - px; dyn.positions[1] = s.y - py; dyn.positions[2] = s.z - pz;
        dyn.positions[3] = s.x + px; dyn.positions[4] = s.y + py; dyn.positions[5] = s.z + pz;
        dyn.positions[6] = e.x + px; dyn.positions[7] = e.y + py; dyn.positions[8] = e.z + pz;
        dyn.positions[9] = e.x - px; dyn.positions[10] = e.y - py; dyn.positions[11] = e.z - pz;
        uploadBeamPositions(dyn.geometry);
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
      && this.perspective === this.lastPerspective
      && (this.perspective ? this.eye.equals(this.lastEye) : this.viewDir.dot(this.lastViewDir) > 0.999999)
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
      const v = this.offsets[i];
      if (pvsCulled || !(length > 1e-3)) {
        // 退化或 PVS 不可见光束：塌成零面积。
        for (let vert = 0; vert < this.offsets[i + 1] - v; vert++) {
          const p = (v + vert) * 3;
          this.positions[p] = beam.start.x;
          this.positions[p + 1] = beam.start.y;
          this.positions[p + 2] = beam.start.z;
        }
        continue;
      }
      if (beam.ring) {
        this.writeRing(this.positions, v, beam);
        continue;
      }
      this.beamDir.multiplyScalar(1 / length);
      this.perp.crossVectors(this.rayAt(beam.start), this.beamDir);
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
      uploadBeamPositions(this.geometry);
    }
    if (this.mesh) this.mesh.visible = true;
    this.lastViewDir.copy(this.viewDir);
    this.lastEye.copy(this.eye);
    this.lastPerspective = this.perspective;
    this.lastVisHash = visHash;
    this.lastVisibleCount = visibleCount;
  }

  dispose(): void {
    for (const dyn of this.dynamicBeams.values()) dyn.geometry.dispose();
    this.followers.clear();
    this.dynamicBeams.clear();
    this.geometry?.dispose();
    this.material?.dispose();
    this.texture?.dispose();
    this.root.clear();
  }
}
