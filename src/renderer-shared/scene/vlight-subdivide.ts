/** 逐顶点烘焙光（`_vbsp_vlight`）的分段线性条带修复：按网格尺度做均匀细分。 */

import * as THREE from 'three';
import {
  allocF64,
  allocI32,
  canUseComputePool,
  canUseSharedMemory,
  computePool,
} from './compute-pool.js';
import {
  quantizeNormalKey,
  readUnitNormals,
  vlightGateAccepts,
} from './vlight-gate.js';

/** 中位边长超过该值（HU）才细分。 */
const SUBDIV_EDGE_L1 = 96;
const SUBDIV_EDGE_L2 = 256;
/** 单个几何最多细分出的索引数，防爆。 */
const SUBDIV_MAX_INDICES = 600_000;
/** 重采样半径 = clamp(RESAMPLE_EDGE_SCALE × 中位边长, MIN, MAX)；兼顾小道具局部细节与大边长坡道跨段连续性。 */
const RESAMPLE_RADIUS_MIN = 48;
const RESAMPLE_RADIUS_MAX = 1200;
const RESAMPLE_EDGE_SCALE = 2.5;

function medianEdge(geom: THREE.BufferGeometry, triCount: number): number {
  const pos = geom.getAttribute('position');
  const idx = geom.getIndex();
  if (!pos || !idx) return 0;
  const step = Math.max(1, Math.floor(triCount / 200));
  const edges: number[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  for (let t = 0; t + 2 < idx.count; t += 3 * step) {
    const i0 = idx.getX(t);
    const i1 = idx.getX(t + 1);
    const i2 = idx.getX(t + 2);
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1);
    edges.push(a.distanceTo(b));
    a.fromBufferAttribute(pos, i1);
    b.fromBufferAttribute(pos, i2);
    edges.push(a.distanceTo(b));
  }
  if (edges.length === 0) return 0;
  edges.sort((x, y) => x - y);
  return edges[Math.floor(edges.length / 2)];
}

/** 小零件能主导合批后的边数。按面积补偿采样范围，保持原细分级别，避免曲面边缘新增顶点采到不连续的邻域。 */
function resampleScale(geom: THREE.BufferGeometry, triCount: number, median: number): number {
  if (median > SUBDIV_EDGE_L1 || triCount * 16 > SUBDIV_MAX_INDICES) return median;
  const pos = geom.getAttribute('position');
  const idx = geom.getIndex()!;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const areas = new Float64Array(triCount);
  const c = new THREE.Vector3();
  let total = 0;
  for (let i = 0; i < triCount; i++) {
    a.fromBufferAttribute(pos, idx.getX(i * 3));
    b.fromBufferAttribute(pos, idx.getX(i * 3 + 1));
    c.fromBufferAttribute(pos, idx.getX(i * 3 + 2));
    areas[i] = b.sub(a).cross(c.sub(a)).length();
    total += areas[i];
  }
  let remaining = total / 2;
  for (const area of areas.sort()) {
    remaining -= area;
    if (remaining > 0) continue;
    const scale = Math.sqrt(area);
    return scale > SUBDIV_EDGE_L1 ? scale : median;
  }
  return median;
}

/** 统一 1→4 细分一层：每个三角形按三边中点拆成 4 个，属性线性插值。 */
function subdivideOnce(geom: THREE.BufferGeometry): boolean {
  const idx = geom.getIndex();
  const pos = geom.getAttribute('position');
  if (!idx || !pos) return false;

  const attrs: THREE.BufferAttribute[] = [];
  for (const name of Object.keys(geom.attributes)) {
    const attr = geom.getAttribute(name);
    if (!(attr instanceof THREE.BufferAttribute)) return false;
    if (!(attr.array instanceof Float32Array)) return false;
    attrs.push(attr);
  }
  if (attrs.length === 0) return false;

  const oldCount = pos.count;
  const totalItems = attrs.reduce((n, a) => n + a.itemSize, 0);
  const midCache = new Map<number, number>();
  const newVals: Float32Array[] = [];

  const midOf = (i0: number, i1: number): number => {
    const lo = Math.min(i0, i1);
    const hi = Math.max(i0, i1);
    const key = lo * oldCount + hi;
    const hit = midCache.get(key);
    if (hit !== undefined) return hit;
    const vi = oldCount + newVals.length;
    const vals = new Float32Array(totalItems);
    let o = 0;
    for (const attr of attrs) {
      for (let k = 0; k < attr.itemSize; k++) {
        vals[o++] = (attr.getComponent(lo, k) + attr.getComponent(hi, k)) * 0.5;
      }
    }
    newVals.push(vals);
    midCache.set(key, vi);
    return vi;
  };

  const out = new Uint32Array(idx.count * 4);
  let w = 0;
  const triCount = Math.floor(idx.count / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = idx.getX(t * 3);
    const i1 = idx.getX(t * 3 + 1);
    const i2 = idx.getX(t * 3 + 2);
    const m01 = midOf(i0, i1);
    const m12 = midOf(i1, i2);
    const m20 = midOf(i2, i0);
    out[w++] = i0; out[w++] = m01; out[w++] = m20;
    out[w++] = m01; out[w++] = i1; out[w++] = m12;
    out[w++] = m20; out[w++] = m12; out[w++] = i2;
    out[w++] = m01; out[w++] = m12; out[w++] = m20;
  }

  const newCount = oldCount + newVals.length;
  for (const attr of attrs) {
    const n = attr.itemSize;
    const arr = new Float32Array(newCount * n);
    arr.set(attr.array as Float32Array, 0);
    const dst = (oldCount * n) | 0;
    let o = dst;
    for (let j = 0; j < newVals.length; j++) {
      const vals = newVals[j];
      let src = 0;
      for (const a2 of attrs) {
        if (a2 === attr) {
          for (let k = 0; k < n; k++) arr[o++] = vals[src + k];
          break;
        }
        src += a2.itemSize;
      }
    }
    attr.array = arr;
    // BufferAttribute 的 count 在构造时按数组长度定型，换数组必须同步（类型上标了 readonly）
    (attr as unknown as { count: number }).count = newCount;
    attr.needsUpdate = true;
  }

  // 法线中点要重新归一化
  const nrm = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (nrm) {
    const v = new THREE.Vector3();
    for (let i = oldCount; i < newCount; i++) {
      v.fromBufferAttribute(nrm, i).normalize();
      nrm.setXYZ(i, v.x, v.y, v.z);
    }
  }

  geom.setIndex(new THREE.BufferAttribute(out, 1));
  // 组区间按 4 倍平移（组边界落在三角形边界上时严格成立）
  const groups = geom.groups.map((g) => ({ ...g }));
  geom.clearGroups();
  for (const g of groups) geom.addGroup(g.start * 4, g.count * 4, g.materialIndex);
  geom.boundingSphere = null;
  geom.boundingBox = null;
  return true;
}

/** 返回细分层数（0 表示没动）。 */
export function subdivideVertexLit(geom: THREE.BufferGeometry): number {
  const gs = globalThis as {
    __vbspSubdivPerf?: {
      chunks: number; median: number; capture: number; resample: number; levels0: number; levelsN: number;
    };
  };
  const perf = (gs.__vbspSubdivPerf ??= { chunks: 0, median: 0, capture: 0, resample: 0, levels0: 0, levelsN: 0 });
  const vAttr = geom.getAttribute('_vbsp_vlight');
  const idx = geom.getIndex();
  const pos = geom.getAttribute('position');
  if (!vAttr || !idx || !pos) return 0;

  const triCount = Math.floor(idx.count / 3);
  if (triCount === 0) return 0;
  const tm = performance.now();
  const edge = medianEdge(geom, triCount);
  perf.median += performance.now() - tm;
  const levels = edge > SUBDIV_EDGE_L2 ? 2 : edge > SUBDIV_EDGE_L1 ? 1 : 0;

  // 不细分不等于不用管：细密网格上的 vhv 仍可能是硬边（s3_ramp1b 这类）。
  // 没有新增顶点时也做一次重采样，等价于「按真实空间尺度做一次连续核平滑」。
  if (levels === 0) {
    perf.levels0++;
    const tc = performance.now();
    const sparse = captureSparseFast(geom, readUnitNormals(geom, pos.count));
    perf.capture += performance.now() - tc;
    if (sparse.count > 1) {
      const tr = performance.now();
      resampleFast(geom, sparse, resampleScale(geom, triCount, edge));
      perf.resample += performance.now() - tr;
    }
    perf.chunks++;
    if (perf.chunks % 100 === 0) console.info('[subdiv-perf] ' + JSON.stringify(perf));
    return 0;
  }
  perf.levelsN++;
  if (triCount * 16 ** levels > SUBDIV_MAX_INDICES) return 0;

  const tc = performance.now();
  const sparse = captureSparseFast(geom, readUnitNormals(geom, pos.count));
  perf.capture += performance.now() - tc;
  let done = 0;
  for (let l = 0; l < levels; l++) {
    if (!subdivideOnce(geom)) break;
    done++;
  }
  // 细分本身只是把同一张线性插值切得更碎，视觉不变；必须重采样才有效：
  // 按细分前稀疏顶点的值做同曲面半径加权平均，得到连续的场，再写到细分后的每个顶点上。
  if (done > 0) {
    const tr = performance.now();
    resampleFast(geom, sparse, edge);
    perf.resample += performance.now() - tr;
  }

  // 合并来源区间表跟着放大（诊断/单模型渲染依赖它）
  const table = geom.userData?.websurfMergeSourceTable as
    | { ranges?: { start: number; count: number }[] }
    | undefined;
  if (done > 0 && table?.ranges) {
    const f = 4 ** done;
    for (const r of table.ranges) {
      r.start *= f;
      r.count *= f;
    }
  }
  perf.chunks++;
  if (perf.chunks % 100 === 0) console.info('[subdiv-perf] ' + JSON.stringify(perf));
  return done;
}

// 重采样实现（主线程路径与 Worker 批量路径共用同一门控判据）。

interface SparseFast {
  count: number;
  sx: Float64Array;
  sy: Float64Array;
  sz: Float64Array;
  sr: Float64Array;
  sg: Float64Array;
  sb: Float64Array;
  snx: Float64Array;
  sny: Float64Array;
  snz: Float64Array;
}

function emptySparseFast(): SparseFast {
  const e = () => new Float64Array(0);
  return { count: 0, sx: e(), sy: e(), sz: e(), sr: e(), sg: e(), sb: e(), snx: e(), sny: e(), snz: e() };
}

/** 细分前的稀疏样本：按「位置 + 量化法线」焊接，棱角处不同朝向的面各保留自己的值。 */
function captureSparseFast(geom: THREE.BufferGeometry, nrm: Float32Array): SparseFast {
  const pos = geom.getAttribute('position');
  const col = geom.getAttribute('_vbsp_vlight');
  if (!pos || !col) return emptySparseFast();
  const n = pos.count;
  if (n === 0) return emptySparseFast();
  const sx = new Float64Array(n);
  const sy = new Float64Array(n);
  const sz = new Float64Array(n);
  const sr = new Float64Array(n);
  const sg = new Float64Array(n);
  const sb = new Float64Array(n);
  const snx = new Float64Array(n);
  const sny = new Float64Array(n);
  const snz = new Float64Array(n);
  const qx = new Int32Array(n);
  const qy = new Int32Array(n);
  const qz = new Int32Array(n);
  const qn = new Int32Array(n);
  const weld = new Map<number, number[]>();
  const posIA = (pos as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
  const colIA = (col as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
  const pa =
    !posIA && pos.itemSize === 3 && pos.array instanceof Float32Array
      ? (pos.array as Float32Array)
      : null;
  const ca =
    !colIA && col.itemSize === 3 && col.array instanceof Float32Array
      ? (col.array as Float32Array)
      : null;
  let m = 0;
  for (let i = 0; i < n; i++) {
    const x = pa ? pa[i * 3] : pos.getX(i);
    const y = pa ? pa[i * 3 + 1] : pos.getY(i);
    const z = pa ? pa[i * 3 + 2] : pos.getZ(i);
    const nx = nrm[i * 3];
    const ny = nrm[i * 3 + 1];
    const nz = nrm[i * 3 + 2];
    const ex = Math.round(x * 2);
    const ey = Math.round(y * 2);
    const ez = Math.round(z * 2);
    const en = quantizeNormalKey(nx, ny, nz);
    const h = (Math.imul(ex, 0x9e3779b1) ^ Math.imul(ey, 0x85ebca77) ^ Math.imul(ez, 0xc2b2ae3d) ^ Math.imul(en, 0x27d4eb2f)) >>> 0;
    const bucket = weld.get(h);
    let found = false;
    if (bucket !== undefined) {
      for (let t = 0; t < bucket.length; t++) {
        const c = bucket[t];
        if (qx[c] === ex && qy[c] === ey && qz[c] === ez && qn[c] === en) {
          found = true;
          break;
        }
      }
    }
    if (found) continue;
    const arr = bucket ?? [];
    if (bucket === undefined) weld.set(h, arr);
    arr.push(m);
    qx[m] = ex;
    qy[m] = ey;
    qz[m] = ez;
    qn[m] = en;
    sx[m] = x;
    sy[m] = y;
    sz[m] = z;
    snx[m] = nx;
    sny[m] = ny;
    snz[m] = nz;
    sr[m] = ca ? ca[i * 3] : col.getX(i);
    sg[m] = ca ? ca[i * 3 + 1] : col.getY(i);
    sb[m] = ca ? ca[i * 3 + 2] : col.getZ(i);
    m++;
  }
  return {
    count: m,
    sx: sx.subarray(0, m),
    sy: sy.subarray(0, m),
    sz: sz.subarray(0, m),
    sr: sr.subarray(0, m),
    sg: sg.subarray(0, m),
    sb: sb.subarray(0, m),
    snx: snx.subarray(0, m),
    sny: sny.subarray(0, m),
    snz: snz.subarray(0, m),
  };
}

/** 细分后的顶点去重表：结果只依赖 (位置, 法线, 原值)，每个唯一组合只算一次再按 `rep` 写回。 */
interface RepTable {
  rep: Int32Array;
  count: number;
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  r: Float64Array;
  g: Float64Array;
  b: Float64Array;
  nx: Float64Array;
  ny: Float64Array;
  nz: Float64Array;
}

function buildRepTable(geom: THREE.BufferGeometry, nrm: Float32Array): RepTable | null {
  const col = geom.getAttribute('_vbsp_vlight');
  const pos = geom.getAttribute('position');
  if (!col || !pos) return null;
  const n = pos.count;
  const posIA = (pos as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
  const colIA = (col as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
  const pa =
    !posIA && pos.itemSize === 3 && pos.array instanceof Float32Array
      ? (pos.array as Float32Array)
      : null;
  const ca =
    !colIA && col.itemSize === 3 && col.array instanceof Float32Array
      ? (col.array as Float32Array)
      : null;
  const t: RepTable = {
    rep: new Int32Array(n),
    count: 0,
    x: new Float64Array(n),
    y: new Float64Array(n),
    z: new Float64Array(n),
    r: new Float64Array(n),
    g: new Float64Array(n),
    b: new Float64Array(n),
    nx: new Float64Array(n),
    ny: new Float64Array(n),
    nz: new Float64Array(n),
  };
  const buckets = new Map<number, number[]>();
  const tmpF = new Float32Array(9);
  const tmpU = new Uint32Array(tmpF.buffer);
  for (let i = 0; i < n; i++) {
    const x = pa ? pa[i * 3] : pos.getX(i);
    const y = pa ? pa[i * 3 + 1] : pos.getY(i);
    const z = pa ? pa[i * 3 + 2] : pos.getZ(i);
    const cr = ca ? ca[i * 3] : col.getX(i);
    const cg = ca ? ca[i * 3 + 1] : col.getY(i);
    const cb = ca ? ca[i * 3 + 2] : col.getZ(i);
    const nx = nrm[i * 3];
    const ny = nrm[i * 3 + 1];
    const nz = nrm[i * 3 + 2];
    tmpF[0] = x; tmpF[1] = y; tmpF[2] = z; tmpF[3] = cr; tmpF[4] = cg; tmpF[5] = cb;
    tmpF[6] = nx; tmpF[7] = ny; tmpF[8] = nz;
    const h = (Math.imul(tmpU[0], 73856093)
      ^ Math.imul(tmpU[1], 19349663)
      ^ Math.imul(tmpU[2], 83492791)
      ^ Math.imul(tmpU[3], 50331653)
      ^ Math.imul(tmpU[4], 16777619)
      ^ Math.imul(tmpU[5], 2654435761)
      ^ Math.imul(tmpU[6], 40503)
      ^ Math.imul(tmpU[7], 69069)
      ^ Math.imul(tmpU[8], 1103515245)) >>> 0;
    const bucket = buckets.get(h);
    let found = -1;
    if (bucket !== undefined) {
      for (let k = 0; k < bucket.length; k++) {
        const c = bucket[k];
        if (Object.is(t.x[c], x) && Object.is(t.y[c], y) && Object.is(t.z[c], z)
          && Object.is(t.r[c], cr) && Object.is(t.g[c], cg) && Object.is(t.b[c], cb)
          && Object.is(t.nx[c], nx) && Object.is(t.ny[c], ny) && Object.is(t.nz[c], nz)) { found = c; break; }
      }
    }
    if (found >= 0) { t.rep[i] = found; continue; }
    const c = t.count++;
    t.rep[i] = c;
    t.x[c] = x; t.y[c] = y; t.z[c] = z;
    t.r[c] = cr; t.g[c] = cg; t.b[c] = cb;
    t.nx[c] = nx; t.ny[c] = ny; t.nz[c] = nz;
    if (bucket !== undefined) bucket.push(c); else buckets.set(h, [c]);
  }
  return t;
}

function buildSampleCells(sparse: SparseFast, invR: number): Map<number, number[]> {
  const cells = new Map<number, number[]>();
  for (let s = 0; s < sparse.count; s++) {
    const k = vlightCellKey(
      Math.floor(sparse.sx[s] * invR),
      Math.floor(sparse.sy[s] * invR),
      Math.floor(sparse.sz[s] * invR),
    );
    let arr = cells.get(k);
    if (!arr) {
      arr = [];
      cells.set(k, arr);
    }
    arr.push(s);
  }
  return cells;
}

function vlightCellKey(gx: number, gy: number, gz: number): number {
  return (gx + 2048) * 4194304 + (gy + 2048) * 2048 + (gz + 2048);
}

/** 半径加权重采样：只采纳与查询顶点同一曲面（法线相近、近切平面）的稀疏样本。 */
function resampleFast(geom: THREE.BufferGeometry, sparse: SparseFast, edge: number): void {
  const col = geom.getAttribute('_vbsp_vlight');
  const pos = geom.getAttribute('position');
  if (!col || !pos || sparse.count === 0) return;
  const R = Math.min(RESAMPLE_RADIUS_MAX, Math.max(RESAMPLE_RADIUS_MIN, edge * RESAMPLE_EDGE_SCALE));
  const invR = 1 / R;
  const { sx, sy, sz, sr, sg, sb, snx, sny, snz } = sparse;
  const cells = buildSampleCells(sparse, invR);

  const offsets = new Int32Array(27);
  {
    let w = 0;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) offsets[w++] = dx * 4194304 + dy * 2048 + dz;
  }
  const cache = new Map<number, Int32Array>();
  const tab = buildRepTable(geom, readUnitNormals(geom, pos.count));
  if (!tab) return;
  const { rep, count: repCount } = tab;

  const outR = new Float64Array(repCount);
  const outG = new Float64Array(repCount);
  const outB = new Float64Array(repCount);
  const safeR2 = (R * 1.000001) * (R * 1.000001);
  for (let q = 0; q < repCount; q++) {
    const x = tab.x[q];
    const y = tab.y[q];
    const z = tab.z[q];
    const nx = tab.nx[q];
    const ny = tab.ny[q];
    const nz = tab.nz[q];
    const baseKey = vlightCellKey(Math.floor(x * invR), Math.floor(y * invR), Math.floor(z * invR));
    let cand = cache.get(baseKey);
    if (cand === undefined) {
      const list: number[] = [];
      for (let k = 0; k < 27; k++) {
        const arr = cells.get(baseKey + offsets[k]);
        if (!arr) continue;
        for (let t = 0; t < arr.length; t++) list.push(arr[t]);
      }
      cand = Int32Array.from(list);
      cache.set(baseKey, cand);
    }
    let wr = 0;
    let wg = 0;
    let wb = 0;
    let wsum = 0;
    for (let k = 0; k < cand.length; k++) {
      const s = cand[k];
      const dx = sx[s] - x;
      const dy = sy[s] - y;
      const dz = sz[s] - z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > safeR2) continue;
      const d = Math.sqrt(d2);
      if (d >= R) continue;
      if (!vlightGateAccepts(nx, ny, nz, snx[s], sny[s], snz[s], dx, dy, dz, d)) continue;
      const e = 1 - d * invR;
      const w = e * e;
      wr += sr[s] * w;
      wg += sg[s] * w;
      wb += sb[s] * w;
      wsum += w;
    }
    if (wsum > 0) {
      const inv = 1 / wsum;
      outR[q] = wr * inv;
      outG[q] = wg * inv;
      outB[q] = wb * inv;
    } else {
      outR[q] = tab.r[q];
      outG[q] = tab.g[q];
      outB[q] = tab.b[q];
    }
  }
  const ca = col.itemSize === 3 && col.array instanceof Float32Array && !(col as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute
    ? (col.array as Float32Array) : null;
  for (let i = 0; i < pos.count; i++) {
    const q = rep[i];
    if (ca) {
      ca[i * 3] = outR[q];
      ca[i * 3 + 1] = outG[q];
      ca[i * 3 + 2] = outB[q];
    } else {
      col.setXYZ(i, outR[q], outG[q], outB[q]);
    }
  }
  col.needsUpdate = true;
  const ud = geom.userData as { __vlResampled?: number };
  ud.__vlResampled = ud.__vlResampled ?? 0;
  ud.__vlResampled += 1;
}

export interface PreparedVLightResample {
  geom: THREE.BufferGeometry;
  done: number;
  R: number;
  sx: Float64Array;
  sy: Float64Array;
  sz: Float64Array;
  sr: Float64Array;
  sg: Float64Array;
  sb: Float64Array;
  snx: Float64Array;
  sny: Float64Array;
  snz: Float64Array;
  cellKeys: Float64Array;
  cellStarts: Int32Array;
  cellSamples: Int32Array;
  rep: Int32Array;
  repCount: number;
  repX: Float64Array;
  repY: Float64Array;
  repZ: Float64Array;
  repR: Float64Array;
  repG: Float64Array;
  repB: Float64Array;
  repNx: Float64Array;
  repNy: Float64Array;
  repNz: Float64Array;
  outR: Float64Array;
  outG: Float64Array;
  outB: Float64Array;
}

export function prepareSubdivideVertexLit(geom: THREE.BufferGeometry): PreparedVLightResample | null {
  const vAttr = geom.getAttribute('_vbsp_vlight');
  const idx = geom.getIndex();
  const pos = geom.getAttribute('position');
  if (!vAttr || !idx || !pos) return null;
  const triCount = Math.floor(idx.count / 3);
  if (triCount === 0) return null;

  const gs = globalThis as {
    __vbspSubdivPerf?: {
      chunks: number; median: number; capture: number; resample: number; levels0: number; levelsN: number;
    };
  };
  const perf = (gs.__vbspSubdivPerf ??= { chunks: 0, median: 0, capture: 0, resample: 0, levels0: 0, levelsN: 0 });
  const tm = performance.now();
  const edge = medianEdge(geom, triCount);
  perf.median += performance.now() - tm;
  const levels = edge > SUBDIV_EDGE_L2 ? 2 : edge > SUBDIV_EDGE_L1 ? 1 : 0;

  let done = 0;
  let fastSparse: SparseFast;
  if (levels === 0) {
    perf.levels0++;
    const tc = performance.now();
    fastSparse = captureSparseFast(geom, readUnitNormals(geom, pos.count));
    perf.capture += performance.now() - tc;
  } else {
    perf.levelsN++;
    if (triCount * 16 ** levels > SUBDIV_MAX_INDICES) return null;
    const tc = performance.now();
    fastSparse = captureSparseFast(geom, readUnitNormals(geom, pos.count));
    perf.capture += performance.now() - tc;
    for (let l = 0; l < levels; l++) {
      if (!subdivideOnce(geom)) break;
      done++;
    }
    const table = geom.userData?.websurfMergeSourceTable as
      | { ranges?: { start: number; count: number }[] }
      | undefined;
    if (done > 0 && table?.ranges) {
      const f = 4 ** done;
      for (const r of table.ranges) {
        r.start *= f;
        r.count *= f;
      }
    }
  }

  if (levels > 0 && done === 0) {
    perf.chunks++;
    return null;
  }

  if (fastSparse.count <= 1) {
    perf.chunks++;
    return null;
  }

  const posAfter = geom.getAttribute('position');
  if (!posAfter) return null;
  const scale = levels === 0 ? resampleScale(geom, triCount, edge) : edge;
  const R = Math.min(RESAMPLE_RADIUS_MAX, Math.max(RESAMPLE_RADIUS_MIN, scale * RESAMPLE_EDGE_SCALE));
  const invR = 1 / R;
  const count = fastSparse.count;
  const cells = buildSampleCells(fastSparse, invR);

  const cellCount = cells.size;
  const cellKeys = allocF64(cellCount);
  const cellStarts = allocI32(cellCount + 1);
  const cellSamples = allocI32(count);
  let ci = 0;
  let si = 0;
  for (const [k, arr] of cells) {
    cellKeys[ci] = k;
    cellStarts[ci] = si;
    for (let t = 0; t < arr.length; t++) cellSamples[si++] = arr[t];
    ci++;
  }
  cellStarts[cellCount] = si;

  const copy = (src: Float64Array, len: number): Float64Array => {
    const dst = allocF64(len);
    dst.set(src.subarray(0, len));
    return dst;
  };

  const tab = buildRepTable(geom, readUnitNormals(geom, posAfter.count));
  if (!tab) return null;
  const rc = tab.count;

  return {
    geom,
    done,
    R,
    sx: copy(fastSparse.sx, count),
    sy: copy(fastSparse.sy, count),
    sz: copy(fastSparse.sz, count),
    sr: copy(fastSparse.sr, count),
    sg: copy(fastSparse.sg, count),
    sb: copy(fastSparse.sb, count),
    snx: copy(fastSparse.snx, count),
    sny: copy(fastSparse.sny, count),
    snz: copy(fastSparse.snz, count),
    cellKeys, cellStarts, cellSamples,
    rep: tab.rep,
    repCount: rc,
    repX: copy(tab.x, rc),
    repY: copy(tab.y, rc),
    repZ: copy(tab.z, rc),
    repR: copy(tab.r, rc),
    repG: copy(tab.g, rc),
    repB: copy(tab.b, rc),
    repNx: copy(tab.nx, rc),
    repNy: copy(tab.ny, rc),
    repNz: copy(tab.nz, rc),
    outR: allocF64(rc),
    outG: allocF64(rc),
    outB: allocF64(rc),
  };
}

export function applyResampleOutput(p: PreparedVLightResample): void {
  const col = p.geom.getAttribute('_vbsp_vlight');
  if (!col) return;
  const n = p.rep.length;
  const colIA = (col as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
  const ca = !colIA && col.itemSize === 3 && col.array instanceof Float32Array
    ? (col.array as Float32Array) : null;
  for (let i = 0; i < n; i++) {
    const q = p.rep[i];
    const r = p.outR[q];
    const g = p.outG[q];
    const b = p.outB[q];
    if (ca) {
      ca[i * 3] = r;
      ca[i * 3 + 1] = g;
      ca[i * 3 + 2] = b;
    } else {
      col.setXYZ(i, r, g, b);
    }
  }
  col.needsUpdate = true;
  const ud = p.geom.userData as { __vlResampled?: number };
  ud.__vlResampled = ud.__vlResampled ?? 0;
  ud.__vlResampled += 1;
}

export async function subdivideVertexLitBatch(geoms: THREE.BufferGeometry[]): Promise<number> {
  if (geoms.length === 0) return 0;
  if (!canUseComputePool()) {
    let total = 0;
    for (const g of geoms) total += subdivideVertexLit(g);
    return total;
  }

  const t0 = performance.now();
  const prepared: PreparedVLightResample[] = [];
  let totalSubdivided = 0;
  for (const g of geoms) {
    const p = prepareSubdivideVertexLit(g);
    if (p) {
      prepared.push(p);
      totalSubdivided += p.done;
    }
  }

  if (prepared.length === 0) return totalSubdivided;

  const sab = canUseSharedMemory();
  const SHARD_SIZE = 4096;
  const tasks: Array<{
    payload: Record<string, unknown>;
    jobIdx: number;
  }> = [];

  for (let j = 0; j < prepared.length; j++) {
    const p = prepared[j];
    for (let qStart = 0; qStart < p.repCount; qStart += SHARD_SIZE) {
      const qEnd = Math.min(p.repCount, qStart + SHARD_SIZE);
      tasks.push({
        jobIdx: j,
        payload: {
          kind: 'vlight-resample',
          sab,
          sx: p.sx, sy: p.sy, sz: p.sz, sr: p.sr, sg: p.sg, sb: p.sb,
          snx: p.snx, sny: p.sny, snz: p.snz,
          cellKeys: p.cellKeys, cellStarts: p.cellStarts, cellSamples: p.cellSamples,
          repX: p.repX, repY: p.repY, repZ: p.repZ, repR: p.repR, repG: p.repG, repB: p.repB,
          repNx: p.repNx, repNy: p.repNy, repNz: p.repNz,
          outR: p.outR, outG: p.outG, outB: p.outB,
          R: p.R,
          qStart,
          qEnd,
        },
      });
    }
  }

  const results = await computePool.runTasks<
    Record<string, unknown>,
    { sab: boolean; qStart?: number; qEnd?: number; sR?: Float64Array; sG?: Float64Array; sB?: Float64Array }
  >(tasks.map((t) => ({ payload: t.payload })));

  if (!sab) {
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || r.sab || r.qStart === undefined || !r.sR || !r.sG || !r.sB) continue;
      const p = prepared[tasks[i].jobIdx];
      p.outR.set(r.sR, r.qStart);
      p.outG.set(r.sG, r.qStart);
      p.outB.set(r.sB, r.qStart);
    }
  }

  for (const p of prepared) {
    applyResampleOutput(p);
  }

  const gs = globalThis as {
    __vbspSubdivPerf?: {
      chunks: number; median: number; capture: number; resample: number; levels0: number; levelsN: number;
    };
  };
  if (gs.__vbspSubdivPerf) {
    gs.__vbspSubdivPerf.resample += performance.now() - t0;
    gs.__vbspSubdivPerf.chunks += prepared.length;
  }

  return totalSubdivided;
}
