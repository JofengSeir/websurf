/** 逐原子单元（BSP face / 位移面 / 合并子模型）PVS 过滤（不拆 mesh）。 */
import * as THREE from 'three';
import { LOD_FAR, LOD_PVS_HIDDEN } from './visibility-controller.js';
import { MERGE_SOURCE_TABLE_KEY, type MergeSourceTable } from './scene-optimizer.js';

/** 装载期求几何法线与长边采样的临时向量。 */
const scratchA = new THREE.Vector3();
const scratchB = new THREE.Vector3();
const scratchC = new THREE.Vector3();
const scratchE1 = new THREE.Vector3();
const scratchE2 = new THREE.Vector3();
const scratchP = new THREE.Vector3();
const scratchN = new THREE.Vector3();

/** 长边内插采样阈值（HU）：边长超过该值时沿边补采中间点，防止跨多 visleaf 的大三角因质心落入不可见簇被误剔。 */
const LONG_EDGE_STEP = 256;
const LONG_EDGE_STEP_SQ = LONG_EDGE_STEP * LONG_EDGE_STEP;
const LONG_EDGE_MAX_SAMPLES = 8;

/** 只用到这些查询，避免把 PvsManager 的实现类型拖进来。 */
export interface PvsFilterQuery {
  getFaceCluster(face: number): number;
  /** 遍历 `LUMP_LEAFFACES` 中引用该 face 的全部非固体 cluster（缺省时回退 `getFaceCluster`）。 */
  forEachFaceCluster?(face: number, fn: (cluster: number) => void): void;
  isVisible(clusterId: number): boolean;
  /** 几何采样：按世界坐标查所在 leaf 的 cluster。 */
  getClusterAt?(pos: { x: number; y: number; z: number }): number;
  /** 当前可见集的稠密位图（下标 = cluster，1 = 可见；`PvsManager.visibleRow`）。 */
  visibleRow?(): Uint8Array | null;
  readonly visibleRowVersion?: number;
}

/** 每块记：三角形 → 原子单元（BSP face / 合并子模型）、单元 → cluster CSR、原始 index 备份、输出 index、分组归属。 */
interface ClusterIndexState {
  /** 三角形总数。 */
  tris: number;
  /** 原子单元总数（同一 `_vbsp_face` 或同一 `MergeSourceTable` 子模型共享一个单元）。 */
  unitCount: number;
  /** 每个三角形所属的原子单元下标。 */
  triUnit: Uint32Array;
  /** CSR：单元 u 关联的 cluster 位于 `unitClusterIds[unitClusterOffsets[u]..unitClusterOffsets[u+1])`。 */
  unitClusterOffsets: Uint32Array;
  unitClusterIds: Uint16Array;
  /** CSR：单元 u 包含的三角形位于 `unitTriIds[unitTriOffsets[u]..unitTriOffsets[u+1])`。 */
  unitTriOffsets: Uint32Array;
  unitTriIds: Uint32Array;
  origIndex: Uint32Array;
  outIndex: Uint32Array;
  attr: THREE.BufferAttribute;
  /** group 划分：每组的 materialIndex 与它包含的三角形编号（保持原顺序）。 */
  groups: { materialIndex: number; tris: Uint32Array }[];
  /** 上次重建时的相机 cluster（-1 = 还没建过）。 */
  lastCluster: number;
  /** 上次重建后可见三角形数。 */
  visTris: number;
  /** 该块用到的 cluster 去重表（装载期生成）。运行期用「可见签名」判断要不要重建。 */
  clusters: Uint16Array;
  /** 上次重建时的可见签名（FNV-1a）；0 = 还没算过。 */
  sig: number;
  /** 单 group（整块单材质槽）块的增量重建状态。 */
  incremental?: IncrementalState;
  /** 多 group 块重排后的槽位 → 原始三角形下标映射（供诊断反查 mergeSourceTable）。 */
  multiSlotTri?: Int32Array;
  /** 上次更新时对应的全局可见行版本（`rowVersion`）；-1 表示还没按行更新过。 */
  rowVersion: number;
}

/** 单 group 块的增量重建状态：cluster → 原子单元倒排 + 输出缓冲里的位置索引。 */
interface IncrementalState {
  /** outIndex 里每个位置放的三角形序号。 */
  posOfTri: Int32Array;
  /** 每个 outIndex 槽位放的三角形序号（与 visTris 前缀配合）。 */
  slotTri: Int32Array;
  /** 该块用到的 cluster，升序（只用来二分「本帧翻位」的那几个 cluster）。 */
  clusterKeys: Uint16Array;
  /** CSR 倒排：clusterKeys[i] 关联的单元在 `clusterUnitIds[clusterUnitOffsets[i]..clusterUnitOffsets[i+1])`。 */
  clusterUnitOffsets: Uint32Array;
  clusterUnitIds: Uint32Array;
  /** 每帧按 epoch 去重（同一单元可能被多个翻位 cluster 命中）。 */
  unitMarks: Uint32Array;
  /** 该块的单 group materialIndex（重建 groups 时用）。 */
  materialIndex: number;
}

export interface ClusterIndexStats {
  prepared: number;
  skipped: number;
  /** 跳过原因分项（诊断：为什么没进过滤）。 */
  reasons: Record<string, number>;
  tris: number;
  preparedMs: number;
}

// 可见行差分缓存（每个 renderer 进程一份）
let lastRow: Uint8Array | null = null;
/** 行版本号：每次可见行变化 +1（增量块按「上次更新时的版本」判断差分是否连续）。 */
let rowVersion = 0;
let lastSeenPvs: PvsFilterQuery | null = null;
let lastSeenRowVer = -1;
const clusterRebuildDiag = { rebuilt: 0, skipped: 0, flipped: 0, total: 0, ms: 0, pvsRow: 0 };
/** 自上次快照以来翻位的 cluster。 */
const pendingChanged: number[] = [];
/** 本帧临时收集翻位 cluster 的复用缓冲，避免每帧分配。 */
const scratchChanged: number[] = [];
/** true = 快照刚建立 / 长度变化，必须全量重建。 */
let pendingFull = true;
/** 增量翻位去重用的 epoch（每帧 +1，避免每帧清 marks 数组）。 */
let flipEpoch = 0;
/** 装载期建倒排用的 cluster→局部下标临时表（65536 项，建完复位，避免每块 256KB 常驻）。 */
const probeIndex = new Int32Array(0x10000).fill(-1);
/** 多 group 全量重建时复用的每单元可见性暂存表。 */
let scratchUnitVis = new Uint8Array(0);

/** 更新可见行快照并计算差分。必须在 applyClusterIndex 的每帧开头调用一次。 */
function refreshRowDiff(row: Uint8Array | null, pvs: PvsFilterQuery): void {
  if (!row) {
    if (lastRow) lastRow = null;
    lastSeenPvs = null;
    lastSeenRowVer = -1;
    pendingChanged.length = 0;
    pendingFull = true;
    return;
  }
  const ver = typeof pvs.visibleRowVersion === 'number' ? pvs.visibleRowVersion : -1;
  if (
    ver >= 0 &&
    pvs === lastSeenPvs &&
    ver === lastSeenRowVer &&
    lastRow !== null &&
    lastRow.length === row.length
  ) {
    return;
  }
  if (!lastRow || lastRow.length !== row.length || lastSeenPvs !== pvs) {
    lastRow = new Uint8Array(row.length);
    lastRow.set(row);
    lastSeenPvs = pvs;
    lastSeenRowVer = ver;
    pendingChanged.length = 0;
    pendingFull = true;
    rowVersion++;
    return;
  }
  const list = scratchChanged;
  list.length = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    if (lastRow[i] !== v) {
      lastRow[i] = v;
      list.push(i);
    }
  }
  lastSeenPvs = pvs;
  lastSeenRowVer = ver;
  if (list.length > 0) {
    pendingChanged.length = 0;
    for (let i = 0; i < list.length; i++) pendingChanged.push(list[i]);
    pendingFull = false;
    rowVersion++;
  }
}

/** 升序 Uint16 表里二分查找（找不到返回 -1）。 */
function locateCluster(keys: Uint16Array, id: number): number {
  let lo = 0;
  let hi = keys.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = keys[mid];
    if (v === id) return mid;
    if (v < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** 单个原子单元在当前可见行下是否要画（关联的任一 cluster 可见即整单元可见；空集合说明纯虚空，直接剔除）。 */
function unitVisible(
  st: ClusterIndexState,
  u: number,
  row: Uint8Array | null,
  pvs: PvsFilterQuery,
): boolean {
  const start = st.unitClusterOffsets[u];
  const end = st.unitClusterOffsets[u + 1];
  const ids = st.unitClusterIds;
  if (row) {
    for (let i = start; i < end; i++) {
      const c = ids[i];
      if (c < row.length && row[c] === 1) return true;
    }
    return false;
  }
  for (let i = start; i < end; i++) {
    if (pvs.isVisible(ids[i])) return true;
  }
  return false;
}

/** 装载期：给单 group 块建「cluster → 原子单元」倒排。 */
function buildIncremental(
  tris: number,
  unitCount: number,
  unitClusterOffsets: Uint32Array,
  unitClusterIds: Uint16Array,
  clusters: Uint16Array,
  materialIndex: number,
): IncrementalState {
  const clusterKeys = Uint16Array.from(clusters);
  clusterKeys.sort();
  const k = clusterKeys.length;
  for (let i = 0; i < k; i++) probeIndex[clusterKeys[i]] = i;
  const counts = new Uint32Array(k);
  for (let u = 0; u < unitCount; u++) {
    const start = unitClusterOffsets[u];
    const end = unitClusterOffsets[u + 1];
    for (let i = start; i < end; i++) {
      const idx = probeIndex[unitClusterIds[i]];
      if (idx >= 0) counts[idx]++;
    }
  }
  const clusterUnitOffsets = new Uint32Array(k + 1);
  for (let i = 0; i < k; i++) clusterUnitOffsets[i + 1] = clusterUnitOffsets[i] + counts[i];
  const clusterUnitIds = new Uint32Array(clusterUnitOffsets[k]);
  const cursor = clusterUnitOffsets.slice(0, k);
  for (let u = 0; u < unitCount; u++) {
    const start = unitClusterOffsets[u];
    const end = unitClusterOffsets[u + 1];
    for (let i = start; i < end; i++) {
      const idx = probeIndex[unitClusterIds[i]];
      if (idx >= 0) clusterUnitIds[cursor[idx]++] = u;
    }
  }
  for (let i = 0; i < k; i++) probeIndex[clusterKeys[i]] = -1;
  const posOfTri = new Int32Array(tris);
  const slotTri = new Int32Array(tris);
  for (let t = 0; t < tris; t++) {
    posOfTri[t] = t;
    slotTri[t] = t;
  }
  return {
    posOfTri,
    slotTri,
    clusterKeys,
    clusterUnitOffsets,
    clusterUnitIds,
    unitMarks: new Uint32Array(unitCount),
    materialIndex,
  };
}

/**
 * 同一单元的三角形总是同时可见，且 CSR 按原三角形编号升序填充、无重复。
 * 两端之差就能判定整段是否连续。大段直接复制索引，双向表仍保留逐面拾取与移除能力。
 */
function appendUnit(st: ClusterIndexState, inc: IncrementalState, start: number, end: number, pos: number): number {
  const { origIndex, outIndex, unitTriIds } = st;
  const { posOfTri, slotTri } = inc;
  const count = end - start;
  const first = unitTriIds[start];
  if (count >= 32 && unitTriIds[end - 1] === first + count - 1) {
    outIndex.set(origIndex.subarray(first * 3, (first + count) * 3), pos * 3);
    for (let i = 0; i < count; i++) {
      posOfTri[first + i] = pos + i;
      slotTri[pos + i] = first + i;
    }
    return pos + count;
  }
  for (let i = start; i < end; i++) {
    const t = unitTriIds[i];
    const s = t * 3;
    outIndex[pos * 3] = origIndex[s];
    outIndex[pos * 3 + 1] = origIndex[s + 1];
    outIndex[pos * 3 + 2] = origIndex[s + 2];
    posOfTri[t] = pos;
    slotTri[pos++] = t;
  }
  return pos;
}

/** 增量：把三角形从可见前缀里 swap-remove（O(1)，不整体压缩）。 */
function removeTri(
  inc: IncrementalState,
  outIndex: Uint32Array,
  t: number,
  visTris: number,
): number {
  const pos = inc.posOfTri[t];
  const last = visTris - 1;
  if (pos !== last) {
    const lastTri = inc.slotTri[last];
    const from = last * 3;
    const to = pos * 3;
    outIndex[to] = outIndex[from];
    outIndex[to + 1] = outIndex[from + 1];
    outIndex[to + 2] = outIndex[from + 2];
    inc.slotTri[pos] = lastTri;
    inc.posOfTri[lastTri] = pos;
  }
  inc.slotTri[last] = -1;
  inc.posOfTri[t] = -1;
  return last;
}

/** 单 group 块的全量重建（首次 / 行不连续 / 无可见行时用）。 */
function rebuildIncrementalFull(
  st: ClusterIndexState,
  row: Uint8Array | null,
  pvs: PvsFilterQuery,
): void {
  const inc = st.incremental;
  if (!inc) return;
  const { unitCount, unitTriOffsets } = st;
  inc.posOfTri.fill(-1);
  inc.slotTri.fill(-1);
  let n = 0;
  for (let u = 0; u < unitCount; u++) {
    if (!unitVisible(st, u, row, pvs)) continue;
    n = appendUnit(st, inc, unitTriOffsets[u], unitTriOffsets[u + 1], n);
  }
  st.visTris = n;
}

interface FlipResult {
  dirty: boolean;
  minPos: number;
  maxPos: number;
  changedDrawRange: boolean;
}

/** 增量：只翻本帧变了的 cluster 名下的原子单元，并记录 outIndex 实际被改写的最小/最大槽位。 */
function flipChangedClusters(
  st: ClusterIndexState,
  row: Uint8Array | null,
  pvs: PvsFilterQuery,
  changed: readonly number[],
  epoch: number,
): FlipResult {
  const inc = st.incremental;
  if (!inc) return { dirty: false, minPos: 0, maxPos: -1, changedDrawRange: false };
  const { outIndex, unitTriOffsets, unitTriIds } = st;
  const prevVisTris = st.visTris;
  let visTris = prevVisTris;
  let dirty = false;
  let minPos = Number.POSITIVE_INFINITY;
  let maxPos = -1;
  for (let ci = 0; ci < changed.length; ci++) {
    const slot = locateCluster(inc.clusterKeys, changed[ci]);
    if (slot < 0) continue;
    const uEnd = inc.clusterUnitOffsets[slot + 1];
    for (let k: number = inc.clusterUnitOffsets[slot]; k < uEnd; k++) {
      const u = inc.clusterUnitIds[k];
      if (inc.unitMarks[u] === epoch) continue;
      inc.unitMarks[u] = epoch;
      const on = unitVisible(st, u, row, pvs);
      const tStart = unitTriOffsets[u];
      const tEnd = unitTriOffsets[u + 1];
      if (tStart === tEnd || (inc.posOfTri[unitTriIds[tStart]] >= 0) === on) continue;
      if (on) {
        minPos = Math.min(minPos, visTris);
        visTris = appendUnit(st, inc, tStart, tEnd, visTris);
        maxPos = Math.max(maxPos, visTris - 1);
        dirty = true;
        continue;
      }
      for (let ti = tStart; ti < tEnd; ti++) {
        const t = unitTriIds[ti];
        const pos = inc.posOfTri[t];
        visTris = removeTri(inc, outIndex, t, visTris);
        if (pos !== visTris) {
          dirty = true;
          if (pos < minPos) minPos = pos;
          if (pos > maxPos) maxPos = pos;
        }
      }
    }
  }
  st.visTris = visTris;
  return { dirty, minPos, maxPos, changedDrawRange: visTris !== prevVisTris };
}

/** 沿指定偏移序列在一点附近采首个非固体 cluster。 */
function probeOffsets(
  x: number,
  y: number,
  z: number,
  nx: number,
  ny: number,
  nz: number,
  offsets: readonly number[],
  get: (p: { x: number; y: number; z: number }) => number,
): number {
  for (let i = 0; i < offsets.length; i++) {
    const off = offsets[i];
    scratchP.set(x + nx * off, y + ny * off, z + nz * off);
    const c = get(scratchP);
    if (c >= 0) return c;
  }
  return -1;
}

const FRONT_OFFSETS = [8, 32, 0, -8, -32] as const;
const BACK_OFFSETS = [-8, -32, 0, 8, 32] as const;
const VERT_OFFSETS = [4, -4, 0] as const;
const EDGE_OFFSETS = [8, -8, 0] as const;
const FALLBACK_OFFSETS = [0, 8, -8, 32, -32, 96, -96] as const;

/** 沿长边内部按步长补采 cluster（仅边长 > 256 HU 时触发）。 */
function sampleLongEdge(
  a: THREE.Vector3,
  b: THREE.Vector3,
  nx: number,
  ny: number,
  nz: number,
  get: (p: { x: number; y: number; z: number }) => number,
  out: Set<number>,
): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dy * dy + dz * dz;
  if (lenSq <= LONG_EDGE_STEP_SQ) return;
  const steps = Math.min(LONG_EDGE_MAX_SAMPLES, Math.floor(Math.sqrt(lenSq) / LONG_EDGE_STEP));
  const inv = 1 / (steps + 1);
  for (let s = 1; s <= steps; s++) {
    const f = s * inv;
    const c = probeOffsets(a.x + dx * f, a.y + dy * f, a.z + dz * f, nx, ny, nz, EDGE_OFFSETS, get);
    if (c >= 0 && c < 0xffff) out.add(c);
  }
}

/** `_vbsp_face` 顶点属性 → face 号 → cluster。没有该属性时放弃（不猜）。 */
function faceAttrOf(geom: THREE.BufferGeometry): THREE.BufferAttribute | null {
  const a = geom.getAttribute('_vbsp_face');
  return a instanceof THREE.BufferAttribute ? a : null;
}

/** 半透明/水面块由逐面排序接管 index，不能被这里改写。 */
function isSortedPerFace(mesh: THREE.Mesh): boolean {
  const mat = mesh.material;
  const list = Array.isArray(mat) ? mat : [mat];
  return list.some((m) => (m as THREE.Material | undefined)?.transparent === true);
}

/** 装载期：给跨 cluster 的块建立「原子单元（BSP face / 位移面 / 合并子模型）→ cluster 集合」索引。 */
export function prepareClusterIndex(
  items: readonly { mesh: THREE.Mesh; clusterIds: number[] }[],
  pvs: PvsFilterQuery,
  minTris = 2,
): ClusterIndexStats {
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const stats: ClusterIndexStats = { prepared: 0, skipped: 0, tris: 0, preparedMs: 0, reasons: {} };
  const why = (k: string): void => {
    stats.skipped++;
    stats.reasons[k] = (stats.reasons[k] ?? 0) + 1;
  };
  for (const item of items) {
    const mesh = item.mesh;
    if ((mesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh) { why('instanced'); continue; }
    const geom = mesh.geometry as THREE.BufferGeometry | undefined;
    if (!geom) { why('geom'); continue; }
    const existing = (mesh.userData as { clusterIndex?: ClusterIndexState }).clusterIndex;
    if (existing) {
      stats.prepared++;
      stats.tris += existing.tris;
      continue;
    }
    const index = geom.index;
    const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos) { why('pos'); continue; }
    if (isSortedPerFace(mesh)) { why('transparent'); continue; }
    const tris = Math.floor((index ? index.count : pos.count) / 3);
    if (tris < minTris) { why('small'); continue; }
    const faces = faceAttrOf(geom);
    // 单 cluster 的块没有泄漏面，不需要过滤（省下重建开销）。
    if (item.clusterIds.length < 2) { why('onecluster'); continue; }

    const get = pvs.getClusterAt ? pvs.getClusterAt.bind(pvs) : null;
    if (!faces && !get) {
      why('noface');
      continue;
    }

    const origIndex = new Uint32Array(tris * 3);
    for (let t = 0; t < tris; t++) {
      const s = t * 3;
      origIndex[s] = index ? index.getX(s) : s;
      origIndex[s + 1] = index ? index.getX(s + 1) : s + 1;
      origIndex[s + 2] = index ? index.getX(s + 2) : s + 2;
    }

    const mergeTable = geom.userData?.[MERGE_SOURCE_TABLE_KEY] as MergeSourceTable | undefined;
    const subRanges: readonly (readonly [number, number])[] =
      mergeTable && mergeTable.ranges.length > 0
        ? mergeTable.ranges.map((r) => [
            Math.max(0, Math.floor(r.start / 3)),
            Math.min(tris, Math.floor((r.start + r.count) / 3)),
          ] as const)
        : ([[0, tris]] as const);

    // 1) 把三角形归组为原子可见单元：
    //    - 有 `_vbsp_face`：同一 BSP face（含同一位移面的全部 128 个三角、同一 brush/func_detail 面）为一个单元，
    //      符合 Source 引擎按 face / CDispInfo 整体判可见的语义，绝不在位移面或大面上抠洞。
    //    - 无 `_vbsp_face` 但有合并来源表（如合并的 prop_static）：同一来源子模型为一个单元，不把单个道具拦腰切开。
    //    - 其余无来源表的块：退回逐三角单元。
    const triUnit = new Uint32Array(tris);
    const unitFaceIds: number[] = [];
    let unitCount = 0;
    if (faces) {
      const faceToUnit = new Map<number, number>();
      for (let t = 0; t < tris; t++) {
        const faceId = faces.getX(origIndex[t * 3]);
        if (faceId >= 0) {
          let u = faceToUnit.get(faceId);
          if (u === undefined) {
            u = unitCount++;
            faceToUnit.set(faceId, u);
            unitFaceIds.push(faceId);
          }
          triUnit[t] = u;
        } else {
          const u = unitCount++;
          unitFaceIds.push(-1);
          triUnit[t] = u;
        }
      }
    } else if (mergeTable && mergeTable.ranges.length > 0) {
      triUnit.fill(0xffffffff);
      for (const [from, to] of subRanges) {
        if (to <= from) continue;
        const u = unitCount++;
        unitFaceIds.push(-1);
        for (let t = from; t < to; t++) triUnit[t] = u;
      }
      for (let t = 0; t < tris; t++) {
        if (triUnit[t] === 0xffffffff) {
          triUnit[t] = unitCount++;
          unitFaceIds.push(-1);
        }
      }
    } else {
      unitCount = tris;
      for (let t = 0; t < tris; t++) {
        triUnit[t] = t;
        unitFaceIds.push(-1);
      }
    }

    // 整块只有一个原子单元（例如单个未合并位移面或单个 prop_static）：整块可见性与块级完全等价，无需拆分索引。
    if (unitCount <= 1) {
      why('oneunit');
      continue;
    }

    // 2) 为每个原子单元收集全部 cluster（LUMP_LEAFFACES 完整列表 + 质心/顶点/长边采样并集）。
    const unitSets: Set<number>[] = Array.from({ length: unitCount }, () => new Set<number>());
    if (faces) {
      for (let u = 0; u < unitCount; u++) {
        const fid = unitFaceIds[u];
        if (fid < 0) continue;
        const set = unitSets[u];
        if (pvs.forEachFaceCluster) {
          pvs.forEachFaceCluster(fid, (c) => {
            if (c >= 0 && c < 0xffff) set.add(c);
          });
        } else {
          const c = pvs.getFaceCluster(fid);
          if (c >= 0 && c < 0xffff) set.add(c);
        }
      }
    }

    if (get) {
      const nrm = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
      const mw = mesh.matrixWorld;
      const vertUnitMark = new Int32Array(pos.count);
      const hasFaces = faces !== null;
      for (let t = 0; t < tris; t++) {
        const u = triUnit[t];
        const set = unitSets[u];
        const s = t * 3;
        const ia = origIndex[s];
        const ib = origIndex[s + 1];
        const ic = origIndex[s + 2];
        scratchA.fromBufferAttribute(pos, ia).applyMatrix4(mw);
        scratchB.fromBufferAttribute(pos, ib).applyMatrix4(mw);
        scratchC.fromBufferAttribute(pos, ic).applyMatrix4(mw);

        scratchN.set(0, 1, 0);
        if (nrm) {
          scratchN.fromBufferAttribute(nrm, ia).transformDirection(mw);
          if (scratchN.lengthSq() < 1e-6) scratchN.set(0, 1, 0);
          else scratchN.normalize();
        } else {
          scratchE1.subVectors(scratchB, scratchA);
          scratchE2.subVectors(scratchC, scratchA);
          scratchN.crossVectors(scratchE1, scratchE2);
          if (scratchN.lengthSq() < 1e-12) scratchN.set(0, 1, 0);
          else scratchN.normalize();
        }
        const nx = scratchN.x;
        const ny = scratchN.y;
        const nz = scratchN.z;

        const cx = (scratchA.x + scratchB.x + scratchC.x) / 3;
        const cy = (scratchA.y + scratchB.y + scratchC.y) / 3;
        const cz = (scratchA.z + scratchB.z + scratchC.z) / 3;

        if (hasFaces) {
          const cn = probeOffsets(cx, cy, cz, nx, ny, nz, FRONT_OFFSETS, get);
          if (cn >= 0 && cn < 0xffff) set.add(cn);
          const cn2 = probeOffsets(cx, cy, cz, nx, ny, nz, BACK_OFFSETS, get);
          if (cn2 >= 0 && cn2 < 0xffff) set.add(cn2);
        } else {
          const c0 = probeOffsets(cx, cy, cz, nx, ny, nz, FALLBACK_OFFSETS, get);
          if (c0 >= 0 && c0 < 0xffff) set.add(c0);
          const c1 = probeOffsets(cx + nx * 96, cy + ny * 96, cz + nz * 96, nx, ny, nz, FALLBACK_OFFSETS, get);
          if (c1 >= 0 && c1 < 0xffff) set.add(c1);
          const c2 = probeOffsets(cx - nx * 96, cy - ny * 96, cz - nz * 96, nx, ny, nz, FALLBACK_OFFSETS, get);
          if (c2 >= 0 && c2 < 0xffff) set.add(c2);
        }

        // 顶点采样（按 (vertex, unit) 去重）：确保跨多 visleaf 的位移面与大三角拿到端点的 cluster。
        const mark = u + 1;
        if (vertUnitMark[ia] !== mark) {
          vertUnitMark[ia] = mark;
          const cv = probeOffsets(scratchA.x, scratchA.y, scratchA.z, nx, ny, nz, VERT_OFFSETS, get);
          if (cv >= 0 && cv < 0xffff) set.add(cv);
        }
        if (vertUnitMark[ib] !== mark) {
          vertUnitMark[ib] = mark;
          const cv = probeOffsets(scratchB.x, scratchB.y, scratchB.z, nx, ny, nz, VERT_OFFSETS, get);
          if (cv >= 0 && cv < 0xffff) set.add(cv);
        }
        if (vertUnitMark[ic] !== mark) {
          vertUnitMark[ic] = mark;
          const cv = probeOffsets(scratchC.x, scratchC.y, scratchC.z, nx, ny, nz, VERT_OFFSETS, get);
          if (cv >= 0 && cv < 0xffff) set.add(cv);
        }

        // 长边中段补采：巨型墙面/滑坡三角（>256 HU）中段穿过可见走廊时也能被正确纳入。
        sampleLongEdge(scratchA, scratchB, nx, ny, nz, get, set);
        sampleLongEdge(scratchB, scratchC, nx, ny, nz, get, set);
        sampleLongEdge(scratchC, scratchA, nx, ny, nz, get, set);
      }
    }

    // 3) 子模型继承：同一源子模型内部分单元落进虚空（集合为空）时，继承同子模型内其余有效单元的 cluster。
    for (const [from, to] of subRanges) {
      if (to <= from) continue;
      let hasEmpty = false;
      const inherited: number[] = [];
      const seen = new Set<number>();
      for (let t = from; t < to; t++) {
        const s = unitSets[triUnit[t]];
        if (s.size === 0) {
          hasEmpty = true;
        } else if (inherited.length < 8) {
          for (const c of s) {
            if (!seen.has(c)) {
              seen.add(c);
              inherited.push(c);
              if (inherited.length >= 8) break;
            }
          }
        }
      }
      if (hasEmpty && inherited.length > 0) {
        for (let t = from; t < to; t++) {
          const s = unitSets[triUnit[t]];
          if (s.size === 0) {
            for (let i = 0; i < inherited.length; i++) s.add(inherited[i]);
          }
        }
      }
    }

    // 一半以上三角形定不到位 ⇒ 映射不可信，宁可整块按块级处理。
    let unmappedTris = 0;
    for (let t = 0; t < tris; t++) {
      if (unitSets[triUnit[t]].size === 0) unmappedTris++;
    }
    if (unmappedTris > tris * 0.5) {
      stats.skipped++;
      continue;
    }

    // 4) 压成紧凑 CSR：unit → clusters、unit → tris、全局去重 clusters。
    const unitClusterOffsets = new Uint32Array(unitCount + 1);
    const uniq = new Set<number>();
    for (let u = 0; u < unitCount; u++) {
      const s = unitSets[u];
      unitClusterOffsets[u + 1] = unitClusterOffsets[u] + s.size;
      for (const c of s) uniq.add(c);
    }
    const unitClusterIds = new Uint16Array(unitClusterOffsets[unitCount]);
    for (let u = 0; u < unitCount; u++) {
      let k = unitClusterOffsets[u];
      for (const c of unitSets[u]) unitClusterIds[k++] = c;
    }

    const unitTriCounts = new Uint32Array(unitCount);
    for (let t = 0; t < tris; t++) unitTriCounts[triUnit[t]]++;
    const unitTriOffsets = new Uint32Array(unitCount + 1);
    for (let u = 0; u < unitCount; u++) unitTriOffsets[u + 1] = unitTriOffsets[u] + unitTriCounts[u];
    const unitTriIds = new Uint32Array(tris);
    const triCursor = unitTriOffsets.slice(0, unitCount);
    for (let t = 0; t < tris; t++) {
      const u = triUnit[t];
      unitTriIds[triCursor[u]++] = t;
    }

    const clusters = new Uint16Array(uniq.size);
    let ci = 0;
    for (const c of uniq) clusters[ci++] = c;

    // 按 geometry.groups 切成「materialIndex + 三角形列表」。没有 groups 就是单一材质。
    const rawGroups = geom.groups.length > 0 ? geom.groups : [{ start: 0, count: index ? index.count : pos.count, materialIndex: 0 }];
    const groups: { materialIndex: number; tris: Uint32Array }[] = [];
    for (const g of rawGroups) {
      const from = Math.max(0, Math.floor(g.start / 3));
      const to = Math.min(tris, Math.floor((g.start + g.count) / 3));
      if (to <= from) continue;
      const list = new Uint32Array(to - from);
      for (let t = from; t < to; t++) list[t - from] = t;
      groups.push({ materialIndex: g.materialIndex ?? 0, tris: list });
    }
    if (groups.length === 0) { why('nogroup'); continue; }

    const outIndex = new Uint32Array(tris * 3);
    outIndex.set(origIndex);
    const attr = new THREE.BufferAttribute(outIndex, 1);
    attr.setUsage(THREE.DynamicDrawUsage);
    geom.setIndex(attr);
    const singleGroup = groups.length === 1 && groups[0].tris.length === tris;
    const incremental = singleGroup
      ? buildIncremental(tris, unitCount, unitClusterOffsets, unitClusterIds, clusters, groups[0].materialIndex)
      : undefined;
    const state: ClusterIndexState = {
      tris,
      unitCount,
      triUnit,
      unitClusterOffsets,
      unitClusterIds,
      unitTriOffsets,
      unitTriIds,
      origIndex,
      outIndex,
      attr,
      groups,
      lastCluster: -1,
      visTris: tris,
      clusters,
      sig: 0,
      incremental,
      rowVersion: -1,
    };
    // 索引状态持有当前网格的缓冲，不能随 Object3D.clone 序列化到模板实例。
    Object.defineProperty(mesh.userData, 'clusterIndex', {
      value: state, writable: true, configurable: true, enumerable: false,
    });
    stats.prepared++;
    stats.tris += tris;
  }
  stats.preparedMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
  return stats;
}

/** 排队增量 GPU 索引切片上传：合并未消费的 updateRanges，防止帧间未渲染时被清空丢切片。 */
function queueIndexUpload(attr: THREE.BufferAttribute, start: number, count: number): void {
  if (count <= 0) return;
  const maxCount = attr.count;
  const clampedStart = Math.max(0, Math.min(start, maxCount));
  const clampedEnd = Math.max(clampedStart, Math.min(start + count, maxCount));
  if (clampedEnd <= clampedStart) return;
  if (typeof attr.addUpdateRange === 'function' && Array.isArray(attr.updateRanges)) {
    if (attr.updateRanges.length > 0) {
      let lo = clampedStart;
      let hi = clampedEnd;
      for (let i = 0; i < attr.updateRanges.length; i++) {
        const r = attr.updateRanges[i];
        if (r.start < lo) lo = r.start;
        const rEnd = r.start + r.count;
        if (rEnd > hi) hi = rEnd;
      }
      lo = Math.max(0, Math.min(lo, maxCount));
      hi = Math.max(lo, Math.min(hi, maxCount));
      attr.clearUpdateRanges();
      attr.addUpdateRange(lo, hi - lo);
    } else {
      attr.addUpdateRange(clampedStart, clampedEnd - clampedStart);
    }
  }
  attr.needsUpdate = true;
}

/** 运行期：相机 cluster 变了才重建 index。 */
export function applyClusterIndex(
  items: readonly { mesh: THREE.Mesh }[],
  pvs: PvsFilterQuery,
  camCluster: number,
): number {
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  let rebuilt = 0;
  let skipped = 0;
  let flipped = 0;
  const row = pvs.visibleRow ? pvs.visibleRow() : null;
  refreshRowDiff(row, pvs);
  const epoch = ++flipEpoch;
  for (const item of items) {
    const st = (item.mesh.userData as { clusterIndex?: ClusterIndexState }).clusterIndex;
    if (!st) continue;
    // 整块已隐藏时保留旧索引和行版本。回到可见区后由版本连续性决定增量或全量，
    // 不能按 mesh.visible 跳过，因为上一帧可见三角为零的块也要能再次出现。
    const level = item.mesh.userData.lodLevel;
    if (level === LOD_FAR || level === LOD_PVS_HIDDEN) {
      skipped++;
      continue;
    }
    if (st.lastCluster === camCluster) continue;
    const geom = item.mesh.geometry;
    const inc = st.incremental;
    if (inc) {
      if (row && st.lastCluster !== -1 && st.rowVersion === rowVersion) {
        st.lastCluster = camCluster;
        skipped++;
        continue;
      }
      const canFlip =
        row !== null && !pendingFull && st.lastCluster !== -1 && st.rowVersion === rowVersion - 1;
      if (canFlip) {
        const res = flipChangedClusters(st, row, pvs, pendingChanged, epoch);
        flipped++;
        if (res.dirty && st.visTris > 0) {
          queueIndexUpload(st.attr, res.minPos * 3, (res.maxPos - res.minPos + 1) * 3);
        }
      } else {
        rebuildIncrementalFull(st, row, pvs);
        rebuilt++;
        if (st.visTris > 0) {
          queueIndexUpload(st.attr, 0, st.visTris * 3);
        }
      }
      st.lastCluster = camCluster;
      st.rowVersion = rowVersion;
      geom.setDrawRange(0, st.visTris * 3);
      item.mesh.visible = st.visTris > 0 && item.mesh.userData.lodLevel === 0;
      continue;
    }
    if (row && st.lastCluster !== -1 && st.clusters.length > 0) {
      let sig = 0x811c9dc5;
      const cl = st.clusters;
      for (let i = 0; i < cl.length; i++) {
        const c = cl[i];
        sig ^= c < row.length ? row[c] : 0;
        sig = Math.imul(sig, 0x01000193);
      }
      sig >>>= 0;
      if (sig === st.sig && st.sig !== 0) {
        st.lastCluster = camCluster;
        st.rowVersion = rowVersion;
        skipped++;
        continue;
      }
      st.sig = sig;
    }
    if (scratchUnitVis.length < st.unitCount) {
      scratchUnitVis = new Uint8Array(st.unitCount);
    }
    for (let u = 0; u < st.unitCount; u++) {
      scratchUnitVis[u] = unitVisible(st, u, row, pvs) ? 1 : 0;
    }
    const { triUnit, origIndex, outIndex, attr, groups } = st;
    if (!st.multiSlotTri || st.multiSlotTri.length !== st.tris) {
      st.multiSlotTri = new Int32Array(st.tris);
    }
    const multiSlotTri = st.multiSlotTri;
    let n = 0;
    geom.clearGroups();
    for (const g of groups) {
      const start = n;
      for (let i = 0; i < g.tris.length; i++) {
        const t = g.tris[i];
        if (scratchUnitVis[triUnit[t]] === 1) {
          multiSlotTri[n / 3] = t;
          const s = t * 3;
          outIndex[n++] = origIndex[s];
          outIndex[n++] = origIndex[s + 1];
          outIndex[n++] = origIndex[s + 2];
        }
      }
      if (n > start) geom.addGroup(start, n - start, g.materialIndex);
    }
    st.visTris = n / 3;
    st.lastCluster = camCluster;
    st.rowVersion = rowVersion;
    if (n > 0) {
      queueIndexUpload(attr, 0, n);
    }
    geom.setDrawRange(0, n);
    item.mesh.visible = st.visTris > 0 && item.mesh.userData.lodLevel === 0;
    rebuilt++;
  }
  clusterRebuildDiag.rebuilt = rebuilt;
  clusterRebuildDiag.skipped = skipped;
  clusterRebuildDiag.flipped = flipped;
  clusterRebuildDiag.total = items.length;
  clusterRebuildDiag.ms = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
  clusterRebuildDiag.pvsRow = row ? row.length : 0;
  (globalThis as { __vbspClusterRebuild?: unknown }).__vbspClusterRebuild = clusterRebuildDiag;
  return rebuilt;
}

/** 把 PVS 过滤重排后的 `faceIndex` 还原为原始未过滤三角形下标；无过滤状态时原样返回。 */
export function resolveOriginalFaceIndex(
  mesh: THREE.Mesh,
  faceIndex: number | null | undefined,
): number | null | undefined {
  if (faceIndex == null || faceIndex < 0) return faceIndex;
  const st = (mesh.userData as { clusterIndex?: ClusterIndexState } | undefined)?.clusterIndex;
  if (!st) return faceIndex;
  if (st.incremental) {
    if (faceIndex < st.incremental.slotTri.length && st.incremental.slotTri[faceIndex] >= 0) {
      return st.incremental.slotTri[faceIndex];
    }
  } else if (st.multiSlotTri && faceIndex < st.multiSlotTri.length && st.multiSlotTri[faceIndex] >= 0) {
    return st.multiSlotTri[faceIndex];
  }
  return faceIndex;
}

/** 关掉 PVS 时把逐单元 index 还原成原始全量。 */
export function restoreClusterIndex(items: readonly { mesh: THREE.Mesh }[]): number {
  let restored = 0;
  for (const item of items) {
    const st = (item.mesh.userData as { clusterIndex?: ClusterIndexState }).clusterIndex;
    if (!st) continue;
    const geom = item.mesh.geometry;
    const total = st.origIndex.length;
    if (st.lastCluster === -1 && st.visTris === total / 3) continue;
    st.outIndex.set(st.origIndex);
    if (st.incremental) {
      const inc = st.incremental;
      const tris = st.tris;
      for (let t = 0; t < tris; t++) {
        inc.posOfTri[t] = t;
        inc.slotTri[t] = t;
      }
      st.visTris = tris;
    }
    geom.clearGroups();
    let start = 0;
    for (const g of st.groups) {
      const count = g.tris.length * 3;
      if (count > 0) geom.addGroup(start, count, g.materialIndex);
      start += count;
    }
    if (typeof st.attr.clearUpdateRanges === 'function') st.attr.clearUpdateRanges();
    st.attr.needsUpdate = true;
    st.visTris = total / 3;
    st.lastCluster = -1;
    st.rowVersion = -1;
    st.sig = 0;
    geom.setDrawRange(0, total);
    item.mesh.visible = item.mesh.userData.lodLevel === 0;
    restored++;
  }
  return restored;
}

/** 相机 cluster 变化后需要重建的块数（诊断用）。 */
export function clusterIndexStates(items: readonly { mesh: THREE.Mesh }[]): number {
  let n = 0;
  for (const item of items) if ((item.mesh.userData as { clusterIndex?: unknown }).clusterIndex) n++;
  return n;
}
