/** Source `env_laser` 光束的 three.js 实现。 */

import * as THREE from 'three';
import { create2dCanvas } from '../render/create-renderer.js';

import { parseVec3, resolveEntityBlocks, type EntityBlockRecords } from '../effects/entity-blocks.js';

/** 屏幕空间最小全宽（px）：细梁在远处不足 1 px 时会随机闪烁甚至整条消失，这里按到梁中点的距离反算最小半宽保证 1 px。只保证可见，不加宽、不产生软边。 */
const LASER_MIN_CORE_PX = 1;
/** 亮度补偿：Source 侧链是 `rendercolor/255 × renderamt/255` 的加法色（`kRenderTransAdd`），本工程再经过 sRGB→线性→屏幕编码，峰值亮度低于起源同机位的观感，用该系数拉回。 */
const LASER_CORE_BOOST = 2;
/** 中距亮度增益：near/far 距离段已对齐起源观感，只有中距（≈600 HU）偏暗约 14%，按距离分段补偿并在远端淡出。 */
const LASER_MID_GAIN = 1.15;
const LASER_MID_GAIN_RAMP_IN_HU = 300;
const LASER_MID_GAIN_FULL_HU = 450;
const LASER_MID_GAIN_FADE_START_HU = 1200;
const LASER_MID_GAIN_RAMP_OUT_HU = 1500;

export function raycastSolidFraction(
  worldRoot: THREE.Object3D,
  start: THREE.Vector3,
  end: THREE.Vector3,
  ray: THREE.Raycaster = new THREE.Raycaster(),
  dir: THREE.Vector3 = new THREE.Vector3(),
  normalMat: THREE.Matrix3 = new THREE.Matrix3(),
  hitNormal: THREE.Vector3 = new THREE.Vector3(),
): number {
  dir.subVectors(end, start);
  const length = dir.length();
  if (length < 0.5) return 1;
  dir.multiplyScalar(1 / length);
  ray.set(start, dir);
  ray.near = 0.5;
  ray.far = Math.max(0.5, length - 0.5);
  const hits = ray.intersectObject(worldRoot, true);
  const hit = hits.find((h) => {
    if (!isVisibleInHierarchy(h.object) || isNonSolidSurface(h)) return false;
    if (h.face?.normal) {
      hitNormal.copy(h.face.normal).applyMatrix3(normalMat.getNormalMatrix(h.object.matrixWorld)).normalize();
      if (Math.abs(dir.dot(hitNormal)) < 0.05) return false;
    }
    return true;
  });
  return hit ? Math.max(0, Math.min(1, hit.distance / length)) : 1;
}

/** 一条 `env_laser`（两头坐标已换到 Y-up 世界坐标）。 */
export interface LaserBeam {
  /** 对应地图实体下标，与 `env_beam` 共用的运行期显隐通道按它路由。 */
  readonly entityIndex: number;
  /** `SF_BEAM_STARTON`：地图初始是否点亮；运行期开关由 `LaserBeams.setEntityVisible` 控制。 */
  readonly startOn: boolean;
  /** start 实体 origin（世界坐标，HU）。 */
  readonly start: THREE.Vector3;
  /** `LaserTarget` 指向的 endpoint origin（世界坐标，HU）。 */
  readonly end: THREE.Vector3;
  /** 被墙面截断后的终点（`trace` 更新）。 */
  readonly clippedEnd: THREE.Vector3;
  /** `width` key（HU）；视觉全宽 = 2×width。 */
  readonly width: number;
  /** `TextureScroll`：贴图 V 周期/秒（本图可见的 12 条都是 0）。 */
  readonly scrollRate: number;
  /** 加法色：rendercolor/255 × renderamt/255。 */
  readonly color: THREE.Color;
  /** `trace` 命中的材质名（诊断用；未命中为 undefined）。 */
  hitMaterial?: string;
}

/** Source 的 `sprites/laserbeam.spr` 实际对应材质 `materials/sprites/laserbeam.vmt` → `sprites/laserbeam.vtf`（32×64 DXT1，VTF 7.1）。 */
/** 可见宽度由 `sprites/laserbeam.vtf`（32×64 DXT1）的 U 向亮度剖面决定：满亮平台 37.5%、半亮带 62.5%、≥10% 到 90.6%。 */
const LASER_VISIBLE_HALF_FRACTION = 0.625; // 半亮带 / 四边形全宽

/** 激光的视锥/距离剔除上限（HU，地图剔除档的上限量级）。 */
const LASER_CULL_DISTANCE = 18000;
function makeLaserTexture(): THREE.Texture {
  const size = 64;
  const canvas = create2dCanvas(size, size);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return new THREE.Texture();
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      const d = Math.abs(u - 0.5) * 2; // 0 = 梁心，1 = 四边形边缘
      // 炽热能量核 + 柔和等离子外晕（保持 0.625 半亮可读宽度，消除 1-bit 硬切锯齿）。
      const edge = Math.max(0, 1 - d * d);
      const hotCore = Math.exp(-d * d * 24.0);
      const bodyGlow = Math.exp(-Math.pow(d / LASER_VISIBLE_HALF_FRACTION, 2.6) * 0.693) * edge;
      const profile = Math.min(1, hotCore * 0.72 + bodyGlow * 0.78);
      const l = Math.round(profile * 255);
      const i = (y * size + x) * 4;
      img.data[i] = l;
      img.data[i + 1] = l;
      img.data[i + 2] = l;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 从 `entityIoJson`（或已解析的实体块）里收集 `env_laser`；默认只返回初始点亮的束。 */
export function collectLaserBeams(
  entityIoJsonOrBlocks?: string | EntityBlockRecords | null,
  includeInactive = false,
): LaserBeam[] {
  const blocks = resolveEntityBlocks(entityIoJsonOrBlocks);
  // 先建 targetname → origin 索引，env_laser 的 LaserTarget 指向 endpoint 锚点的 targetname。
  const targets = new Map<string, THREE.Vector3>();
  for (const block of blocks) {
    const name = block['targetname'];
    if (!name) continue;
    const origin = block['origin'];
    if (!origin) continue;
    const src = parseVec3(origin, [0, 0, 0]);
    // Source Z-up → 引擎 Y-up：world = (src.y, src.z, src.x)
    targets.set(name, new THREE.Vector3(src[1], src[2], src[0]));
  }
  const beams: LaserBeam[] = [];
  for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
    const block = blocks[entityIndex];
    if (block['classname'] !== 'env_laser') continue;
    const spawnflags = Number.parseInt(block['spawnflags'] ?? '0', 10);
    const startOn = (spawnflags & 0x0001) !== 0;
    // 运行期还需要处理 TurnOn/TurnOff，因此装配路径会保留初始熄灭的束。
    if (!includeInactive && !startOn) continue;
    const targetName = block['LaserTarget'];
    if (!targetName) continue;
    const end = targets.get(targetName);
    if (!end) continue;
    const src = parseVec3(block['origin'], [0, 0, 0]);
    const start = new THREE.Vector3(src[1], src[2], src[0]);
    const rawWidth = block['width'] ?? '1';
    const width = Math.max(0.001, Number.parseFloat(rawWidth) || 1);
    const scrollRate = Number.parseFloat(block['TextureScroll'] ?? '0') || 0;
    const rgb = parseVec3(block['rendercolor'], [255, 255, 255]);
    const amount = Math.max(0, Math.min(255, Number.parseInt(block['renderamt'] ?? '255', 10) || 255));
    const k = amount / 255;
    const color = new THREE.Color().setRGB(
      (rgb[0] / 255) * k,
      (rgb[1] / 255) * k,
      (rgb[2] / 255) * k,
      THREE.SRGBColorSpace,
    );
    beams.push({
      entityIndex,
      startOn,
      start,
      end: end.clone(),
      clippedEnd: end.clone(),
      width,
      scrollRate,
      color,
    });
  }
  return beams;
}

/** 判断对象及其祖先是否都可见（射线只应命中可见几何，见 `trace` 注释）。 */
export function isVisibleInHierarchy(object: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = object;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

/** 非实体表面：`env_laser` 的 trace 走 `MASK_SOLID`，水面、触发体、clip 刷、nodraw、天空盒都不参与命中；而 `Raycaster` 会命中它们的 mesh，导致梁被提前截断（用户报的「坡上该有的光线没画出来」多半就是这类误截）。 */
export function isNonSolidSurface(hit: THREE.Intersection): boolean {
  const mesh = hit.object as THREE.Mesh;
  const material = mesh.material;
  if (!material) return false;
  const mat = Array.isArray(material) ? material[hit.face?.materialIndex ?? 0] : material;
  return typeof mat?.name === 'string' && /water|trigger|tools[\\/]|nodraw|clip|sky/i.test(mat.name);
}

/** 渲染层：一个 BatchMesh（每束 Core + Glow 共 8 顶点 4 三角），每帧按相机重建面向相机的窄带。 */
export class LaserBeams {
  readonly root = new THREE.Group();
  private readonly beams: LaserBeam[];
  /** 实体下标 → 当前是否点亮；初始状态来自 `spawnflags & SF_BEAM_STARTON`。 */
  private readonly visibleByEntity = new Map<number, boolean>();
  private readonly geometry: THREE.BufferGeometry;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly material: THREE.MeshBasicMaterial;
  private readonly mesh: THREE.Mesh;
  private readonly texture: THREE.Texture;
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpPerp = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpMid = new THREE.Vector3();
  private readonly _cullProj = new THREE.Matrix4();
  private readonly _cullFrustum = new THREE.Frustum();
  private readonly _cullSphere = new THREE.Sphere();
  private elapsed = 0;
  /** 上一帧写光束缓冲时的相机/换帧状态：完全相同时跳过逐束重写与 3 次 VBO 全量上传。 */
  private readonly _lastKey = new Float64Array(20);
  private _lastKeyValid = false;
  /** 有任意一束 `TextureScroll ≠ 0` 时 UV 随 `elapsed` 每帧变化，脏检查必须纳入时间。 */
  private readonly hasScroll: boolean;

  constructor(beams: LaserBeam[]) {
    this.root.name = 'env-lasers';
    this.beams = beams;
    for (const beam of beams) this.visibleByEntity.set(beam.entityIndex, beam.startOn);
    this.hasScroll = beams.some((beam) => beam.scrollRate !== 0);
    this.texture = makeLaserTexture();
    const vertsPerBeam = 4;
    this.positions = new Float32Array(beams.length * vertsPerBeam * 3);
    this.colors = new Float32Array(beams.length * vertsPerBeam * 3);
    const uvs = new Float32Array(beams.length * vertsPerBeam * 2);
    const indices: number[] = [];
    for (let i = 0; i < beams.length; i++) {
      const v = i * vertsPerBeam;
      // 四角顺序：start+perp, start-perp, end-perp, end+perp（U 横跨宽度，V 沿长度）
      uvs.set([0, 0, 1, 0, 1, 1, 0, 1], i * vertsPerBeam * 2);
      indices.push(v, v + 1, v + 2, v, v + 2, v + 3);
      const c = beams[i].color;
      for (let k = 0; k < 4; k++) {
        // 忠实颜色 × 亮度补偿（几何宽度仍是 2×width，见 LASER_CORE_BOOST）。
        this.colors.set([c.r * LASER_CORE_BOOST, c.g * LASER_CORE_BOOST, c.b * LASER_CORE_BOOST], (i * vertsPerBeam + k) * 3);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    this.geometry = geometry;
    this.material = new THREE.MeshBasicMaterial({
      map: this.texture,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: false,
      vertexColors: true,
    });
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 13;
    // 细激光要「实」不要泛光：不参与 bloom 光效层，保持清晰的加法亮线。
    this.mesh.userData.vbspNoGlow = true;
    this.root.add(this.mesh);
  }

  resetRoundState(): void {
    for (const beam of this.beams) this.setEntityVisible(beam.entityIndex, beam.startOn);
  }

  /** 运行期开关一条 `env_laser`（与 `env_beam` 的 `setBeamVisible` 同语义）。 */
  setEntityVisible(entityIndex: number, visible: boolean): boolean {
    if (!this.visibleByEntity.has(entityIndex)) return false;
    if (this.visibleByEntity.get(entityIndex) === visible) return true;
    this.visibleByEntity.set(entityIndex, visible);
    // 已写入的顶点/颜色/UV 必须在下一次 update 重算，不能命中静态帧缓存。
    this._lastKeyValid = false;
    return true;
  }

  /** 诊断与测试用：查询某个实体下标当前是否点亮；不是本管理器持有的 env_laser 返回 null。 */
  isEntityVisible(entityIndex: number): boolean | null {
    return this.visibleByEntity.get(entityIndex) ?? null;
  }

  /** 对场景几何做一次 `UTIL_TraceLine` 等价截断（12 条梁，静态地图只需一次）。 */
  trace(
    worldRoot: THREE.Object3D | null,
    physTrace?: (start: THREE.Vector3, end: THREE.Vector3) => number,
  ): void {
    // 截断变了 ⇒ 下一帧必须重算光束顶点，作废静态帧脏检查。
    this._lastKeyValid = false;
    const dir = new THREE.Vector3();
    const hitNormal = new THREE.Vector3();
    const normalMat = new THREE.Matrix3();
    for (const beam of this.beams) {
      dir.subVectors(beam.end, beam.start);
      const length = dir.length();
      if (length < 0.1) {
        beam.clippedEnd.copy(beam.end);
        beam.hitMaterial = undefined;
        continue;
      }
      dir.multiplyScalar(1 / length);
      if (physTrace) {
        const frac = physTrace(beam.start, beam.end);
        if (frac >= 0 && frac < 1) {
          beam.clippedEnd.copy(beam.start).addScaledVector(dir, Math.max(0, length * frac - 0.5));
          beam.hitMaterial = '(phys)';
        } else {
          beam.clippedEnd.copy(beam.end);
          beam.hitMaterial = undefined;
        }
        continue;
      }
      if (!worldRoot) return;
      const ray = new THREE.Raycaster();
      ray.set(beam.start, dir);
      ray.near = 0.5;
      ray.far = Math.max(0.5, length - 0.5);
      const hits = ray.intersectObject(worldRoot, true);
      const hit = hits.find((h) => {
        if (!isVisibleInHierarchy(h.object) || isNonSolidSurface(h)) return false;
        if (h.face?.normal) {
          hitNormal.copy(h.face.normal).applyMatrix3(normalMat.getNormalMatrix(h.object.matrixWorld)).normalize();
          if (Math.abs(dir.dot(hitNormal)) < 0.05) return false;
        }
        return true;
      });
      if (hit) {
        beam.clippedEnd.copy(beam.start).addScaledVector(dir, hit.distance);
        const mat = (hit.object as THREE.Mesh).material;
        const first = Array.isArray(mat) ? mat[hit.face?.materialIndex ?? 0] : mat;
        beam.hitMaterial = typeof first?.name === 'string' ? first.name : '(anon)';
      } else {
        beam.clippedEnd.copy(beam.end);
        beam.hitMaterial = undefined;
      }
    }
  }

  /** 直接应用外部（如主线程物理世界）预计算好的截断比例数组，保证 Render Worker 与主线程 100% 等价。 */
  applyClipFractions(fractions: readonly number[]): void {
    // 截断变了 ⇒ 下一帧必须重算光束顶点，作废静态帧脏检查。
    this._lastKeyValid = false;
    const dir = new THREE.Vector3();
    const count = Math.min(this.beams.length, fractions.length);
    for (let i = 0; i < count; i++) {
      const beam = this.beams[i];
      dir.subVectors(beam.end, beam.start);
      const length = dir.length();
      if (length < 0.1) {
        beam.clippedEnd.copy(beam.end);
        beam.hitMaterial = undefined;
        continue;
      }
      dir.multiplyScalar(1 / length);
      const frac = fractions[i];
      if (frac >= 0 && frac < 1) {
        beam.clippedEnd.copy(beam.start).addScaledVector(dir, Math.max(0, length * frac - 0.5));
        beam.hitMaterial = '(phys)';
      } else {
        beam.clippedEnd.copy(beam.end);
        beam.hitMaterial = undefined;
      }
    }
  }

  update(dt: number, camera: THREE.Camera, viewportHeight?: number): void {
    this.elapsed += dt;
    camera.getWorldDirection(this.tmpForward);
    const forward = this.tmpForward;
    const dir = this.tmpDir;
    const perp = this.tmpPerp;
    const fallback = this.tmpUp;
    const mid = this.tmpMid;
    const pa = this.positions;
    const viewH =
      viewportHeight && viewportHeight > 0
        ? viewportHeight
        : typeof window !== 'undefined' && window.innerHeight > 0
          ? window.innerHeight
          : 900;
    const persp = camera as THREE.PerspectiveCamera;
    const fovRad = persp.isPerspectiveCamera ? (persp.fov * Math.PI) / 180 : Math.PI / 3;
    const focalPx = viewH / 2 / Math.tan(fovRad / 2);
    const camPos = camera.position;
    const dbg = globalThis as { __vbspLaserCullOff?: boolean };
    const cullOff = dbg.__vbspLaserCullOff === true;
    // 静态帧脏检查：相机矩阵/投影/视口/滚动 UV/剔除开关都没变、且截断没有重新 trace 过时，
    // 逐束重算出的 position/color/uv 与上一帧逐字节相同 ⇒ 跳过重写与 3 次 VBO 全量上传。
    if (this._lastKeyValid) {
      const key = this._lastKey;
      const mw = camera.matrixWorld.elements;
      let same = cullOff === key[19] > 0.5 && viewH === key[17];
      if (same && (this.hasScroll ? this.elapsed : 0) !== key[18]) same = false;
      if (same && camera.projectionMatrix.elements[5] !== key[16]) same = false;
      if (same) {
        for (let i = 0; i < 16; i++) {
          if (mw[i] !== key[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) return;
    }
    // 激光是实体挂件（不在合并块里），块级 PVS/距离剔除管不到 ⇒ 这里按「束的包围球」做
    // 视锥 + 距离粗剔除：看不见的束直接退化成零面积，不产生可见像素也不额外占 draw。
    // `__vbspLaserCullOff` 是诊断口，关掉剔除做 A/B 用。
    this._cullFrustum.setFromProjectionMatrix(this._cullProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const collapse = (base: number, start: THREE.Vector3): void => {
      for (let k = 0; k < 4; k++) {
        const off = (base + k) * 3;
        pa[off] = start.x;
        pa[off + 1] = start.y;
        pa[off + 2] = start.z;
      }
    };
    const uvAttr = this.geometry.getAttribute('uv') as THREE.BufferAttribute;
    let visibleCount = 0;
    for (let i = 0; i < this.beams.length; i++) {
      const beam = this.beams[i];
      const base = i * 4;
      if (this.visibleByEntity.get(beam.entityIndex) !== true) {
        collapse(base, beam.start);
        continue;
      }
      dir.subVectors(beam.clippedEnd, beam.start);
      const length = dir.length();
      if (length < 0.1) {
        // 退化梁：四个顶点都收到起点，不可见
        collapse(base, beam.start);
        continue;
      }
      dir.multiplyScalar(1 / length);
      mid.addVectors(beam.start, beam.clippedEnd).multiplyScalar(0.5);
      const midDist = Math.max(1, mid.distanceTo(camPos));
      const beamRadius = length * 0.5 + Math.max(4, beam.width * 2);
      if (!cullOff && midDist - beamRadius > LASER_CULL_DISTANCE) {
        collapse(base, beam.start);
        continue;
      }
      this._cullSphere.center.copy(mid);
      this._cullSphere.radius = beamRadius;
      if (!cullOff && !this._cullFrustum.intersectsSphere(this._cullSphere)) {
        collapse(base, beam.start);
        continue;
      }
      visibleCount++;
      // ComputeBeamPerpendicular: perp = normalize(Cross(viewForward, beamDir))
      perp.crossVectors(forward, dir);
      if (perp.lengthSq() < 1e-6) perp.copy(fallback);
      else perp.normalize();
      // DrawSegs: m_flWidth = width*2，CBeamSegDraw 偏移 ±m_flWidth*0.5 ⇒ 半宽 = width。
      const pxPerHU = focalPx / midDist;
      // 远处不足 1 px 时用屏幕空间下限反算半宽（只保证可见，不是泛光软边）。
      const minHalfHU = (LASER_MIN_CORE_PX * 0.5) / Math.max(1e-4, pxPerHU);
      const halfCore = Math.max(beam.width, minHalfHU);
      const writeQuad = (vertBase: number, half: number): void => {
        const b = vertBase * 3;
        // 0=start+perp, 1=start-perp, 2=end-perp, 3=end+perp
        pa[b] = beam.start.x + perp.x * half;
        pa[b + 1] = beam.start.y + perp.y * half;
        pa[b + 2] = beam.start.z + perp.z * half;
        pa[b + 3] = beam.start.x - perp.x * half;
        pa[b + 4] = beam.start.y - perp.y * half;
        pa[b + 5] = beam.start.z - perp.z * half;
        pa[b + 6] = beam.clippedEnd.x - perp.x * half;
        pa[b + 7] = beam.clippedEnd.y - perp.y * half;
        pa[b + 8] = beam.clippedEnd.z - perp.z * half;
        pa[b + 9] = beam.clippedEnd.x + perp.x * half;
        pa[b + 10] = beam.clippedEnd.y + perp.y * half;
        pa[b + 11] = beam.clippedEnd.z + perp.z * half;
      };
      writeQuad(base, halfCore);
      // 中距增益：300→450 HU 平滑升到 1.15，1200→1500 HU 平滑回到 1（near/far 不变）。
      const midIn = Math.min(1, Math.max(0, (midDist - LASER_MID_GAIN_RAMP_IN_HU) / (LASER_MID_GAIN_FULL_HU - LASER_MID_GAIN_RAMP_IN_HU)));
      const midOut = Math.min(1, Math.max(0, (midDist - LASER_MID_GAIN_FADE_START_HU) / (LASER_MID_GAIN_RAMP_OUT_HU - LASER_MID_GAIN_FADE_START_HU)));
      const midGain = 1 + (LASER_MID_GAIN - 1) * (midIn * (1 - midOut));
      const c = beam.color;
      // 顶点色逐帧写（中距增益依赖相机距离）：忠实颜色 × 亮度补偿 × midGain。
      const cr = c.r * LASER_CORE_BOOST * midGain;
      const cg = c.g * LASER_CORE_BOOST * midGain;
      const cb = c.b * LASER_CORE_BOOST * midGain;
      for (let k = 0; k < 4; k++) {
        const off = (base + k) * 3;
        this.colors[off] = cr;
        this.colors[off + 1] = cg;
        this.colors[off + 2] = cb;
      }
      const v0 = beam.scrollRate * this.elapsed;
      const v1 = v0 + length / 100;
      uvAttr.setXY(base, 0, v0);
      uvAttr.setXY(base + 1, 1, v0);
      uvAttr.setXY(base + 2, 1, v1);
      uvAttr.setXY(base + 3, 0, v1);
    }
    // 记下本帧的写入条件：下一帧若完全相同就直接复用缓冲（跳过重写与 3 次上传）。
    const key = this._lastKey;
    const mw = camera.matrixWorld.elements;
    for (let i = 0; i < 16; i++) key[i] = mw[i];
    key[16] = camera.projectionMatrix.elements[5];
    key[17] = viewH;
    key[18] = this.hasScroll ? this.elapsed : 0;
    key[19] = cullOff ? 1 : 0;
    this._lastKeyValid = true;
    if (visibleCount === 0) {
      this.mesh.visible = false;
      return;
    }
    uvAttr.needsUpdate = true;
    (this.geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    (this.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    this.mesh.visible = true;
  }

  /** 诊断：可见梁数量与截断后的总长度（HU）。 */
  stats(): { beams: number; clipped: number; length: number } {
    let clipped = 0;
    let length = 0;
    for (const beam of this.beams) {
      const full = beam.start.distanceTo(beam.end);
      const cut = beam.start.distanceTo(beam.clippedEnd);
      length += cut;
      if (cut < full - 0.5) clipped++;
    }
    return { beams: this.beams.length, clipped, length: Math.round(length) };
  }

  /** 逐条诊断：全长/实画长度/命中材质（排查「该有的梁缺失」用）。 */
  detail(): Array<{ full: number; drawn: number; hit: string | null }> {
    return this.beams.map((beam) => ({
      full: Math.round(beam.start.distanceTo(beam.end)),
      drawn: Math.round(beam.start.distanceTo(beam.clippedEnd)),
      hit: beam.hitMaterial ?? null,
    }));
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
    this.root.clear();
  }
}
