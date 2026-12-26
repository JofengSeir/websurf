/** `move_rope` / `keyframe_rope` 的绳索（`NextKey` 链 + `Slack` 下垂 + 自定义 `RopeMaterial` 丝带贴图）。 */

import * as THREE from 'three';
import type { EntityExtrasPvs } from './visibility.js';

import { parseVec3, type EntityBlockRecords } from './entity-blocks.js';
import { getMapExposureScale } from '../shader/lightmap/state.js';

/** 一条绳段（含宽度与贴图平铺倍率）。 */
export interface RopeSegment {
  start: THREE.Vector3;
  end: THREE.Vector3;
  /** `Slack` 键（Source 单位）；缺失/非法按 0。 */
  slack: number;
  nodes: number;
  /** `RopeMaterial` 原文。 */
  material: string;
  /** `Width` 键（Source 单位，缺省 2）。 */
  width: number;
  /** `TextureScale` 键（贴图沿绳长平铺倍率，缺省 1）。 */
  textureScale: number;
}

/** 一条 `NextKey` 链（相邻点之间各一段）。 */
export interface RopeChain {
  segments: RopeSegment[];
}

export interface RopeCollectResult {
  chains: RopeChain[];
  /** 参与链的 `move_rope`/`keyframe_rope` 实体数（= 验收口径的 rope 计数）。 */
  entityCount: number;
  /** 绳段数（链内相邻点对数）。 */
  segmentCount: number;
}

/** 从 GLB `asset.extras.vbsp_rope_materials` 解码后的绳索自定义材质。 */
export interface RopeTextureSpec {
  texture: THREE.Texture;
  alphaTest: number;
  translucent: boolean;
  additive: boolean;
  ignorez: boolean;
  color: [number, number, number];
  rotateDeg: number;
  scale: [number, number];
  texWidth: number;
  texHeight: number;
  frameCount: number;
}

interface RopeMaterialEntryJson {
  name?: string;
  img?: number;
  alphaTest?: number;
  translucent?: boolean;
  additive?: boolean;
  ignorez?: boolean;
  color?: [number, number, number];
  rotateDeg?: number;
  scale?: [number, number];
  texWidth?: number;
  texHeight?: number;
  frameCount?: number;
}

interface GltfLike {
  asset?: { extras?: { vbsp_rope_materials?: unknown } };
  parser?: {
    json?: {
      asset?: { extras?: { vbsp_rope_materials?: unknown } };
      images?: Array<{ bufferView?: number; mimeType?: string }>;
    };
    getDependency(type: string, index: number): Promise<unknown>;
  };
}

/** 防病态数据：链最多走这么多跳。 */
const MAX_CHAIN_HOPS = 64;
/** 每段采样点数 = clamp(span / 48, 8, 64)。 */
const SAMPLE_STEP_HU = 48;
const MIN_SAMPLES = 8;
const MAX_SAMPLES = 64;

interface RopeEntity {
  index: number;
  block: Record<string, string>;
  origin: THREE.Vector3;
}

/** 大小写不敏感读实体键（Source 地图同时存在 `Slack`/`slack`、`RopeMaterial`/`ropematerial`）。 */
function propCI(block: Record<string, string>, lowerKey: string): string | undefined {
  if (lowerKey in block) return block[lowerKey];
  for (const k of Object.keys(block)) {
    if (k.toLowerCase() === lowerKey) return block[k];
  }
  return undefined;
}

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeRopeMaterialKey(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
    .replace(/^materials\//, '')
    .replace(/\.vmt$/, '');
}

/** 从 GLB 解码全部自定义 `RopeMaterial` 贴图（如串灯 `stringlight`、剪纸拉花 `kkorangebanner`）。 */
export async function collectRopeMaterials(
  gltf: unknown,
): Promise<Map<string, RopeTextureSpec>> {
  const result = new Map<string, RopeTextureSpec>();
  const g = gltf as GltfLike | null;
  const rawList =
    g?.asset?.extras?.vbsp_rope_materials ?? g?.parser?.json?.asset?.extras?.vbsp_rope_materials;
  const parser = g?.parser;
  if (!Array.isArray(rawList) || rawList.length === 0 || !parser) {
    console.info('[ropes] GLB 未携带自定义绳索材质 (vbsp_rope_materials)');
    return result;
  }

  for (const raw of rawList) {
    const item = raw as RopeMaterialEntryJson | null;
    if (!item || typeof item.name !== 'string' || typeof item.img !== 'number') continue;
    try {
      const imgDef = parser.json?.images?.[item.img];
      const bvIndex = imgDef?.bufferView;
      if (typeof bvIndex !== 'number') continue;
      const ab = (await parser.getDependency('bufferView', bvIndex)) as ArrayBuffer | null;
      if (!ab) continue;
      const img = await createImageBitmap(new Blob([ab], { type: imgDef?.mimeType || 'image/png' }));
      const tex = new THREE.Texture(img as TexImageSource);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.needsUpdate = true;
      const col = Array.isArray(item.color) && item.color.length >= 3
        ? ([item.color[0], item.color[1], item.color[2]] as [number, number, number])
        : ([1, 1, 1] as [number, number, number]);
      const sc = Array.isArray(item.scale) && item.scale.length >= 2
        ? ([item.scale[0], item.scale[1]] as [number, number])
        : ([1, 1] as [number, number]);
      result.set(normalizeRopeMaterialKey(item.name), {
        texture: tex,
        alphaTest: typeof item.alphaTest === 'number' && item.alphaTest > 0 ? item.alphaTest : 0,
        translucent: item.translucent === true,
        additive: item.additive === true,
        ignorez: item.ignorez === true,
        color: col,
        rotateDeg: typeof item.rotateDeg === 'number' && Number.isFinite(item.rotateDeg) ? item.rotateDeg : 0,
        scale: sc,
        texWidth:
          typeof item.texWidth === 'number' && item.texWidth > 0
            ? item.texWidth
            : img.width || 128,
        texHeight:
          typeof item.texHeight === 'number' && item.texHeight > 0
            ? item.texHeight
            : img.height || 128,
        frameCount: typeof item.frameCount === 'number' && item.frameCount >= 1 ? Math.floor(item.frameCount) : 1,
      });
    } catch (err) {
      console.warn(`[ropes] 绳索材质解码失败 (${item.name}):`, err);
    }
  }
  if (result.size > 0) {
    console.info(`[ropes] 已加载 ${result.size} 种自定义绳索材质:`, [...result.keys()]);
  }
  return result;
}

/** 收集 `NextKey` 链；悬空/自指/超跳数都就地截断。 */
export function collectRopeChains(blocks: EntityBlockRecords): RopeCollectResult {
  const entities: RopeEntity[] = [];
  const byTarget = new Map<string, number>();
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    const cls = (block['classname'] ?? '').toLowerCase();
    if (cls !== 'move_rope' && cls !== 'keyframe_rope') continue;
    const src = parseVec3(block['origin'], [0, 0, 0]);
    const localIndex = entities.length;
    entities.push({
      index,
      block,
      // Source Z-up → 引擎 Y-up：world = (src.y, src.z, src.x)。
      origin: new THREE.Vector3(src[1], src[2], src[0]),
    });
    const name = (propCI(block, 'targetname') ?? '').trim();
    if (name.length > 0 && !byTarget.has(name)) byTarget.set(name, localIndex);
  }

  const chains: RopeChain[] = [];
  const used = new Set<number>();
  const emittedEdges = new Set<string>();
  let segmentCount = 0;
  for (let start = 0; start < entities.length; start++) {
    if ((entities[start].block['classname'] ?? '').toLowerCase() !== 'move_rope') continue;
    const chain: RopeChain = { segments: [] };
    const visited = new Set<number>([start]);
    used.add(start);
    let current = entities[start];
    let currentIdx = start;
    for (let hop = 0; hop < MAX_CHAIN_HOPS; hop++) {
      const nextName = (propCI(current.block, 'nextkey') ?? '').trim();
      if (nextName.length === 0) break;
      const nextIndex = byTarget.get(nextName);
      if (nextIndex === undefined || visited.has(nextIndex)) break;
      const ropeEdgeKey = `${currentIdx}->${nextIndex}`;
      if (emittedEdges.has(ropeEdgeKey)) break;
      emittedEdges.add(ropeEdgeKey);
      visited.add(nextIndex);
      used.add(nextIndex);
      const next = entities[nextIndex];
      const type = propCI(current.block, 'type');
      chain.segments.push({
        start: current.origin.clone(),
        end: next.origin.clone(),
        slack: Number.parseInt(propCI(current.block, 'slack') ?? '0', 10) || 0,
        nodes: type == null ? 5 : Number(type) === 0 ? 10 : Number(type) === 1 ? 4 : 2,
        material: (propCI(current.block, 'ropematerial') ?? '').trim(),
        width: parsePositiveFloat(propCI(current.block, 'width'), 2),
        textureScale: parsePositiveFloat(propCI(current.block, 'texturescale'), 1),
      });
      current = next;
      currentIdx = nextIndex;
    }
    if (chain.segments.length > 0) {
      chains.push(chain);
      segmentCount += chain.segments.length;
    }
  }
  return { chains, entityCount: used.size, segmentCount };
}

/** 绳段颜色（线性空间）：`cable/cable` 深棕、`cable/rope2` 浅棕。 */
function ropeColor(material: string): THREE.Color {
  const key = normalizeRopeMaterialKey(material);
  if (key.includes('rope2')) return new THREE.Color(0xa8834f);
  if (key.includes('cable')) return new THREE.Color(0x7a5a3c);
  return new THREE.Color(0x8a7a64);
}

/** Source 的 Slack 带 100 HU 偏置。按 50 Hz 约束松弛求静态绳形，端点固定，短绳不允许负弹簧长度。 */
export function settleRope({ start, end, nodes, slack }: RopeSegment): THREE.CatmullRomCurve3 {
  const last = nodes - 1;
  const rest = Math.max(0, Math.floor(start.distanceTo(end)) + slack - 100) / last;
  const points = Array.from({ length: nodes }, (_, i) => start.clone().lerp(end, i / last));
  const prev = points.map(p => p.clone());
  const delta = new THREE.Vector3();
  for (let step = 0; step < 200 && last > 1 && rest > 0; step++) {
    for (let i = 1; i < last; i++) {
      delta.subVectors(points[i], prev[i]);
      prev[i].copy(points[i]);
      points[i].addScaledVector(delta, 0.98);
      points[i].y -= 0.5 * 1500 / (50 * 50);
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < last; i++) {
        delta.subVectors(points[i + 1], points[i]);
        const len = delta.length();
        if (len <= rest) continue;
        delta.multiplyScalar(0.5 * (1 - rest / len));
        points[i].add(delta);
        points[i + 1].sub(delta);
      }
      points[0].copy(start);
      points[last].copy(end);
    }
  }
  return new THREE.CatmullRomCurve3(points);
}

interface RopeRange {
  start: number;
  count: number;
  points: THREE.Vector3[];
  clusters?: number[];
}

/** 绳索按材质合批，同一批内按绳段保留 PVS 索引区间。 */
export class Ropes {
  readonly root = new THREE.Group();
  readonly chains: number;
  readonly segmentCount: number;
  private readonly lineGeometry: THREE.BufferGeometry | null;
  private readonly lineMaterial: THREE.MeshBasicMaterial | null;
  private readonly batches: { geometry: THREE.BufferGeometry; indices: number[]; ranges: RopeRange[] }[] = [];
  private lastPvs: EntityExtrasPvs | null = null;
  private rowVersion?: number;
  private readonly ribbonGeometries: THREE.BufferGeometry[] = [];
  private readonly ribbonMaterials: THREE.MeshBasicMaterial[] = [];
  private readonly ownedTextures: THREE.Texture[] = [];

  constructor(chains: RopeChain[], ropeMaterials?: Map<string, RopeTextureSpec>) {
    this.chains = chains.length;
    this.root.name = 'entity-ropes';
    const linePositions: number[] = [];
    const lineColors: number[] = [];
    const lineIndices: number[] = [];
    const lineRanges: RopeRange[] = [];
    const ribbonBuckets = new Map<
      string,
      { spec: RopeTextureSpec; positions: number[]; uvs: number[]; indices: number[]; ranges: RopeRange[] }
    >();
    let segmentCount = 0;

    if (ropeMaterials) {
      for (const spec of ropeMaterials.values()) {
        this.ownedTextures.push(spec.texture);
      }
    }

    for (const chain of chains) {
      for (const segment of chain.segments) {
        const span = segment.start.distanceTo(segment.end);
        if (!(span > 1e-3)) continue;
        const samples = Math.min(
          MAX_SAMPLES,
          Math.max(MIN_SAMPLES, Math.round(span / SAMPLE_STEP_HU)),
        );
        const curve = settleRope(segment);
        const points = curve.getPoints(samples);
        const matKey = normalizeRopeMaterialKey(segment.material);
        const spec = ropeMaterials?.get(matKey);

        if (spec) {
          let bucket = ribbonBuckets.get(matKey);
          if (!bucket) {
            bucket = { spec, positions: [], uvs: [], indices: [], ranges: [] };
            ribbonBuckets.set(matKey, bucket);
          }
          const halfH = Math.max(1, segment.width) * 0.5;
          // Source `c_rope.cpp` 口径：默认分辨率 4 px/HU，`TextureScale` 越大贴图沿绳长越拉伸，
          // 故单次平铺长度 = `(m_TextureHeight / 4) * TextureScale`（与 `Width` 无关）。
          const texHeight = spec.texHeight > 0 ? spec.texHeight : 128;
          const tileLen = Math.max(4, (texHeight / 4) * segment.textureScale);
          const rot90 = Math.abs(Math.round(spec.rotateDeg / 90)) % 2 === 1;
          // `$basetexturetransform` 先缩放再旋转：沿绳轴在旋转前始终是 V（`scale[1]`）。
          const alongScale = Math.max(0.25, Math.abs(spec.scale[1]));
          const baseVertex = bucket.positions.length / 3;
          bucket.ranges.push({ start: bucket.indices.length, count: samples * 6, points });
          let cumDist = 0;
          let prevX = 0;
          let prevY = 0;
          let prevZ = 0;
          for (let sample = 0; sample <= samples; sample++) {
            const { x, y, z } = points[sample];
            if (sample > 0) {
              cumDist += Math.hypot(x - prevX, y - prevY, z - prevZ);
            }
            prevX = x;
            prevY = y;
            prevZ = z;
            const along = (cumDist / tileLen) * alongScale;
            bucket.positions.push(x, y + halfH, z, x, y - halfH, z);
            if (rot90) {
              bucket.uvs.push(along, 0.0, along, 1.0);
            } else {
              bucket.uvs.push(0.0, along, 1.0, along);
            }
            if (sample > 0) {
              const i0 = baseVertex + (sample - 1) * 2;
              const i1 = i0 + 1;
              const i2 = i0 + 2;
              const i3 = i0 + 3;
              bucket.indices.push(i0, i1, i2, i2, i1, i3);
            }
          }
          segmentCount++;
          continue;
        }

        const color = ropeColor(segment.material);
        const tube = new THREE.TubeGeometry(curve, samples, segment.width / 2, 5, false);
        const base = linePositions.length / 3;
        const index = tube.getIndex()!;
        lineRanges.push({ start: lineIndices.length, count: index.count, points });
        for (let i = 0; i < index.count; i++) lineIndices.push(base + index.getX(i));
        const pos = tube.getAttribute('position');
        for (let i = 0; i < pos.count; i++) {
          linePositions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
          lineColors.push(color.r, color.g, color.b);
        }
        tube.dispose();
        segmentCount++;
      }
    }
    this.segmentCount = segmentCount;

    if (linePositions.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(linePositions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(lineColors, 3));
      geometry.setIndex(lineIndices);
      this.batches.push({ geometry, indices: lineIndices, ranges: lineRanges });
      const material = new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: false,
        depthWrite: true,
        fog: false,
        toneMapped: false,
      });
      this.lineGeometry = geometry;
      this.lineMaterial = material;
      const lines = new THREE.Mesh(geometry, material);
      lines.frustumCulled = false;
      lines.userData.vbspNoCull = true;
      this.root.add(lines);
    } else {
      this.lineGeometry = null;
      this.lineMaterial = null;
    }

    for (const [matKey, bucket] of ribbonBuckets.entries()) {
      if (bucket.indices.length === 0) continue;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
      geom.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2));
      geom.setIndex(bucket.indices);
      this.batches.push({ geometry: geom, indices: bucket.indices, ranges: bucket.ranges });
      const spec = bucket.spec;
      const isTranslucent = spec.translucent || spec.additive;
      const tint = new THREE.Color().setRGB(
        spec.color[0],
        spec.color[1],
        spec.color[2],
        THREE.SRGBColorSpace,
      );
      if (spec.color[0] < 0.99 || spec.color[1] < 0.99 || spec.color[2] < 0.99) {
        tint.multiplyScalar(Math.max(0.45, Math.min(1.0, getMapExposureScale() * 0.9)));
      }
      const mat = new THREE.MeshBasicMaterial({
        map: spec.texture,
        color: tint,
        side: THREE.DoubleSide,
        alphaTest: spec.alphaTest > 0 ? spec.alphaTest : 0,
        transparent: isTranslucent,
        depthWrite: !isTranslucent,
        blending: spec.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
        fog: false,
        toneMapped: false,
      });
      mat.name = `rope-ribbon:${matKey}`;
      this.ribbonGeometries.push(geom);
      this.ribbonMaterials.push(mat);
      const mesh = new THREE.Mesh(geom, mat);
      mesh.frustumCulled = false;
      mesh.userData.vbspNoCull = true;
      this.root.add(mesh);
    }
  }

  updateVisibility(pvs: EntityExtrasPvs | null): void {
    if (this.lastPvs === pvs && (!pvs || (this.rowVersion !== undefined && this.rowVersion === pvs.visibleRowVersion))) return;
    for (const { geometry, indices, ranges } of this.batches) {
      const index = geometry.getIndex()!;
      let count = 0;
      for (const range of ranges) {
        if (pvs) {
          if (pvs !== this.lastPvs || !range.clusters) {
            range.clusters = [...new Set(range.points.map(p => pvs.getClusterAt(p)).filter(c => c >= 0))];
          }
          if (range.clusters.length && !range.clusters.some(c => pvs.isVisible(c))) continue;
        }
        for (let i = 0; i < range.count; i++) index.setX(count++, indices[range.start + i]);
      }
      geometry.setDrawRange(0, count);
      index.needsUpdate = true;
    }
    this.lastPvs = pvs;
    this.rowVersion = pvs?.visibleRowVersion;
  }

  get draws(): number {
    return (this.lineGeometry ? 1 : 0) + this.ribbonGeometries.length;
  }

  dispose(): void {
    this.lineGeometry?.dispose();
    this.lineMaterial?.dispose();
    for (const g of this.ribbonGeometries) g.dispose();
    for (const m of this.ribbonMaterials) m.dispose();
    for (const t of this.ownedTextures) t.dispose();
    this.ribbonGeometries.length = 0;
    this.ribbonMaterials.length = 0;
    this.ownedTextures.length = 0;
    this.root.clear();
    this.batches.length = 0;
  }
}
