/** 多核计算 Worker 池（`src/renderer-shared/scene/compute-pool.ts`）： */

import {
  VLIGHT_BEND_MAX,
  VLIGHT_BEND_RATIO,
  VLIGHT_NORMAL_DOT_MIN,
  VLIGHT_PLANE_MAX,
  VLIGHT_PLANE_RATIO,
  VLIGHT_PLANE_SLACK,
} from './vlight-gate.js';

export function getComputeWorkerCount(): number {
  const g = globalThis as { __vbspMultiCoreOff?: boolean; __vbspComputeWorkers?: unknown };
  if (g.__vbspMultiCoreOff === true) return 0;
  if (typeof g.__vbspComputeWorkers === 'number' && Number.isFinite(g.__vbspComputeWorkers)) {
    return Math.max(0, Math.min(16, Math.floor(g.__vbspComputeWorkers)));
  }
  const hc = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
    ? navigator.hardwareConcurrency
    : 4;
  return Math.max(1, Math.min(8, hc - 2));
}

export function canUseComputePool(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    getComputeWorkerCount() >= 2
  );
}

export function canUseSharedMemory(): boolean {
  return (
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true &&
    typeof SharedArrayBuffer !== 'undefined'
  );
}

/** 分配 Float64Array（SAB 可用时背靠 SharedArrayBuffer）。 */
export function allocF64(len: number): Float64Array {
  if (canUseSharedMemory()) {
    return new Float64Array(new SharedArrayBuffer(len * 8));
  }
  return new Float64Array(len);
}

/** 分配 Int32Array（SAB 可用时背靠 SharedArrayBuffer）。 */
export function allocI32(len: number): Int32Array {
  if (canUseSharedMemory()) {
    return new Int32Array(new SharedArrayBuffer(len * 4));
  }
  return new Int32Array(len);
}

/** 分配 Float32Array（SAB 可用时背靠 SharedArrayBuffer）。 */
export function allocF32(len: number): Float32Array {
  if (canUseSharedMemory()) {
    return new Float32Array(new SharedArrayBuffer(len * 4));
  }
  return new Float32Array(len);
}

const WORKER_SCRIPT = /* js */ `
'use strict';

// ── Kernel 1: vlight-resample (bit-exact with resampleFast) ──────────────────
function runVLightResample(msg) {
  const {
    sx, sy, sz, sr, sg, sb, snx, sny, snz,
    cellKeys, cellStarts, cellSamples,
    repX, repY, repZ, repR, repG, repB, repNx, repNy, repNz,
    outR, outG, outB,
    R, qStart, qEnd,
  } = msg;
  const invR = 1 / R;
  const safeR2 = (R * 1.000001) * (R * 1.000001);
  const cellCount = cellKeys.length;
  const cellMap = new Map();
  for (let i = 0; i < cellCount; i++) {
    cellMap.set(cellKeys[i], i);
  }
  const offsets = new Int32Array(27);
  {
    let w = 0;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) offsets[w++] = dx * 4194304 + dy * 2048 + dz;
  }
  const cache = new Map();

  for (let q = qStart; q < qEnd; q++) {
    const x = repX[q];
    const y = repY[q];
    const z = repZ[q];
    const nx = repNx[q];
    const ny = repNy[q];
    const nz = repNz[q];
    const gated = nx * nx + ny * ny + nz * nz >= 0.5;
    const baseKey =
      (Math.floor(x * invR) + 2048) * 4194304 +
      (Math.floor(y * invR) + 2048) * 2048 +
      (Math.floor(z * invR) + 2048);
    let cand = cache.get(baseKey);
    if (cand === undefined) {
      const list = [];
      for (let k = 0; k < 27; k++) {
        const ci = cellMap.get(baseKey + offsets[k]);
        if (ci === undefined) continue;
        const cs = cellStarts[ci];
        const ce = cellStarts[ci + 1];
        for (let t = cs; t < ce; t++) list.push(cellSamples[t]);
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
      if (gated) {
        const dot = nx * snx[s] + ny * sny[s] + nz * snz[s];
        if (dot < ${VLIGHT_NORMAL_DOT_MIN}) continue;
        const flatTol = Math.min(${VLIGHT_PLANE_MAX}, ${VLIGHT_PLANE_RATIO} * d + ${VLIGHT_PLANE_SLACK});
        if (snx[s] * snx[s] + sny[s] * sny[s] + snz[s] * snz[s] >= 0.5) {
          const bendTol = Math.min(${VLIGHT_BEND_MAX}, d * Math.sqrt(Math.max(0, 1 - dot * dot)) * ${VLIGHT_BEND_RATIO});
          const tol = Math.max(flatTol, bendTol);
          const ax = nx + snx[s];
          const ay = ny + sny[s];
          const az = nz + snz[s];
          const alen = Math.hypot(ax, ay, az);
          if (alen > 1e-5 && Math.abs((ax * dx + ay * dy + az * dz) / alen) > tol) continue;
        } else if (Math.abs(nx * dx + ny * dy + nz * dz) > flatTol) {
          continue;
        }
      }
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
      outR[q] = repR[q];
      outG[q] = repG[q];
      outB[q] = repB[q];
    }
  }
  if (msg.sab) {
    return { res: { sab: true }, transfer: [] };
  }
  const len = qEnd - qStart;
  const sR = outR.slice(qStart, qEnd);
  const sG = outG.slice(qStart, qEnd);
  const sB = outB.slice(qStart, qEnd);
  return {
    res: { sab: false, qStart, qEnd, sR, sG, sB, len },
    transfer: [sR.buffer, sG.buffer, sB.buffer],
  };
}

// ── Kernel 2: vlight-smooth (bit-exact with smoothVertexLightingFast) ─────────
function runVLightSmooth(msg) {
  const { pos, vlight, nrm } = msg;
  const n = Math.floor(pos.length / 3);
  if (n < 2) {
    return { res: { outVlight: vlight, changed: 0, skipped: true }, transfer: [vlight.buffer] };
  }
  const r = 16;
  const r2 = r * r;
  const rep = new Int32Array(n);
  const ux = [];
  const uy = [];
  const uz = [];
  const qx = [];
  const qy = [];
  const qz = [];
  const qn = [];
  const unx = [];
  const uny = [];
  const unz = [];
  const firstVertex = [];
  const weld = new Map();
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    const ex = Math.round(x * 100);
    const ey = Math.round(y * 100);
    const ez = Math.round(z * 100);
    const nx = nrm[i * 3];
    const ny = nrm[i * 3 + 1];
    const nz = nrm[i * 3 + 2];
    const en = ((Math.round(nx * 4) + 4) * 9 + (Math.round(ny * 4) + 4)) * 9 + (Math.round(nz * 4) + 4);
    const h = (Math.imul(ex, 0x9e3779b1) ^ Math.imul(ey, 0x85ebca77) ^ Math.imul(ez, 0xc2b2ae3d) ^ Math.imul(en, 0x27d4eb2f)) >>> 0;
    let bucket = weld.get(h);
    let u = -1;
    if (bucket !== undefined) {
      for (let t = 0; t < bucket.length; t++) {
        const c = bucket[t];
        if (qx[c] === ex && qy[c] === ey && qz[c] === ez && qn[c] === en) {
          u = c;
          break;
        }
      }
    } else {
      bucket = [];
      weld.set(h, bucket);
    }
    if (u < 0) {
      u = ux.length;
      bucket.push(u);
      ux.push(x); uy.push(y); uz.push(z);
      qx.push(ex); qy.push(ey); qz.push(ez); qn.push(en);
      unx.push(nx); uny.push(ny); unz.push(nz);
      firstVertex.push(i);
    }
    rep[i] = u;
  }
  const m = ux.length;
  if (m > 80000) {
    return { res: { outVlight: vlight, changed: 0, skipped: true }, transfer: [vlight.buffer] };
  }

  const key = (gx, gy, gz) => (gx + 1024) * 4194304 + (gy + 1024) * 2048 + (gz + 1024);
  const cellOf = (v) => Math.floor(v / r);
  const grid = new Map();
  for (let u = 0; u < m; u++) {
    const k = key(cellOf(ux[u]), cellOf(uy[u]), cellOf(uz[u]));
    let list = grid.get(k);
    if (list) list.push(u);
    else grid.set(k, [u]);
  }

  const MAX_NEIGHBORS = 128;
  const nbrStart = new Int32Array(m + 1);
  let nbrCap = Math.max(1024, m * 4);
  let nbrCount = 0;
  let nbrV = new Int32Array(nbrCap);
  let nbrW = new Float64Array(nbrCap);
  const growNeighbors = (need) => {
    if (need <= nbrCap) return;
    let cap = nbrCap;
    while (cap < need) cap *= 2;
    const nv = new Int32Array(cap);
    nv.set(nbrV.subarray(0, nbrCount));
    const nw = new Float64Array(cap);
    nw.set(nbrW.subarray(0, nbrCount));
    nbrV = nv;
    nbrW = nw;
    nbrCap = cap;
  };
  for (let u = 0; u < m; u++) {
    nbrStart[u] = nbrCount;
    const x = ux[u];
    const y = uy[u];
    const z = uz[u];
    const gx = cellOf(x);
    const gy = cellOf(y);
    const gz = cellOf(z);
    const qnx = unx[u];
    const qny = uny[u];
    const qnz = unz[u];
    const qGated = qnx * qnx + qny * qny + qnz * qnz >= 0.5;
    let taken = 0;
    gather: for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = grid.get(key(gx + dx, gy + dy, gz + dz));
          if (!list) continue;
          for (let t = 0; t < list.length; t++) {
            const v = list[t];
            if (v === u) continue;
            const ddx = ux[v] - x;
            const ddy = uy[v] - y;
            const ddz = uz[v] - z;
            const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
            if (d2 >= r2) continue;
            const dd = Math.sqrt(d2);
            if (qGated) {
              const vnx = unx[v];
              const vny = uny[v];
              const vnz = unz[v];
              const dot = qnx * vnx + qny * vny + qnz * vnz;
              if (dot < ${VLIGHT_NORMAL_DOT_MIN}) continue;
              const flatTol = Math.min(${VLIGHT_PLANE_MAX}, ${VLIGHT_PLANE_RATIO} * dd + ${VLIGHT_PLANE_SLACK});
              if (vnx * vnx + vny * vny + vnz * vnz >= 0.5) {
                const bendTol = Math.min(${VLIGHT_BEND_MAX}, dd * Math.sqrt(Math.max(0, 1 - dot * dot)) * ${VLIGHT_BEND_RATIO});
                const tol = Math.max(flatTol, bendTol);
                const ax = qnx + vnx;
                const ay = qny + vny;
                const az = qnz + vnz;
                const alen = Math.hypot(ax, ay, az);
                if (alen > 1e-5 && Math.abs((ax * ddx + ay * ddy + az * ddz) / alen) > tol) continue;
              } else if (Math.abs(qnx * ddx + qny * ddy + qnz * ddz) > flatTol) {
                continue;
              }
            }
            const ww = 1 - dd / r;
            growNeighbors(nbrCount + 1);
            nbrV[nbrCount] = v;
            nbrW[nbrCount] = ww;
            nbrCount++;
            if (++taken >= MAX_NEIGHBORS) break gather;
          }
        }
      }
    }
  }
  nbrStart[m] = nbrCount;

  let src = new Float32Array(m * 3);
  for (let u = 0; u < m; u++) {
    const i = firstVertex[u];
    src[u * 3] = vlight[i * 3];
    src[u * 3 + 1] = vlight[i * 3 + 1];
    src[u * 3 + 2] = vlight[i * 3 + 2];
  }
  let dst = new Float32Array(m * 3);
  const t0 = performance.now();
  for (let pass = 0; pass < 2; pass++) {
    for (let u = 0; u < m; u++) {
      let w = 1;
      let cr = src[u * 3];
      let cg = src[u * 3 + 1];
      let cb = src[u * 3 + 2];
      const s = nbrStart[u];
      const e = nbrStart[u + 1];
      for (let k = s; k < e; k++) {
        const ww = nbrW[k];
        const v = nbrV[k];
        w += ww;
        cr += ww * src[v * 3];
        cg += ww * src[v * 3 + 1];
        cb += ww * src[v * 3 + 2];
      }
      dst[u * 3] = cr / w;
      dst[u * 3 + 1] = cg / w;
      dst[u * 3 + 2] = cb / w;
    }
    const t = src;
    src = dst;
    dst = t;
    if (performance.now() - t0 > 80) break;
  }

  let changed = 0;
  for (let i = 0; i < n; i++) {
    const u = rep[i];
    const r0 = src[u * 3];
    const g0 = src[u * 3 + 1];
    const b0 = src[u * 3 + 2];
    if (
      Math.abs(r0 - vlight[i * 3]) +
      Math.abs(g0 - vlight[i * 3 + 1]) +
      Math.abs(b0 - vlight[i * 3 + 2]) > 0.004
    ) {
      changed++;
    }
    vlight[i * 3] = r0;
    vlight[i * 3 + 1] = g0;
    vlight[i * 3 + 2] = b0;
  }
  return {
    res: { outVlight: vlight, changed, skipped: false },
    transfer: [vlight.buffer],
  };
}

// ── Kernel 3: pvs-assign (bit-exact with VisibilityController.assignClusters) ─
const NORMAL_LADDER = [4, 16, 32, 64, 96, 144, 192];
const PROBE_OFFSETS = [
  [24, 0, 0], [-24, 0, 0], [0, 24, 0], [0, -24, 0], [0, 0, 24], [0, 0, -24],
  [96, 0, 0], [-96, 0, 0], [0, 96, 0], [0, -96, 0], [0, 0, 96], [0, 0, -96],
  [192, 0, 0], [-192, 0, 0], [0, 192, 0], [0, -192, 0], [0, 0, 192], [0, 0, -192],
];

function flatGetClusterAt(nodePlanes, nodeChildren, leafClusters, x, y, z) {
  const nodeCount = nodeChildren.length >> 1;
  if (nodeCount === 0) return -1;
  let nodeIdx = 0;
  let depth = 0;
  while (nodeIdx >= 0 && depth < 256) {
    depth++;
    if (nodeIdx >= nodeCount) return -1;
    const pBase = nodeIdx * 4;
    const d =
      nodePlanes[pBase] * x +
      nodePlanes[pBase + 1] * y +
      nodePlanes[pBase + 2] * z -
      nodePlanes[pBase + 3];
    const childIdx = d > 0 ? nodeChildren[nodeIdx * 2] : nodeChildren[nodeIdx * 2 + 1];
    if (childIdx < 0) {
      const leafIdx = ~childIdx;
      if (leafIdx < 0 || leafIdx >= leafClusters.length) return -1;
      return leafClusters[leafIdx];
    }
    nodeIdx = childIdx;
  }
  return -1;
}

function runPvsAssign(msg) {
  const { nodePlanes, nodeChildren, leafClusters, items } = msg;
  const results = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const { itemIndex, pos, nrm, index, mw, bbox } = it;
    const m0 = mw[0], m1 = mw[1], m2 = mw[2], m4 = mw[4], m5 = mw[5], m6 = mw[6],
          m8 = mw[8], m9 = mw[9], m10 = mw[10], m12 = mw[12], m13 = mw[13], m14 = mw[14];
    const set = new Set();
    const posCount = pos ? Math.floor(pos.length / 3) : 0;

    if (pos && posCount > 0) {
      for (let i = 0; i < posCount; i++) {
        const nx = nrm ? nrm[i * 3] : 0;
        const ny = nrm ? nrm[i * 3 + 1] : 1;
        const nz = nrm ? nrm[i * 3 + 2] : 0;
        const vx = pos[i * 3];
        const vy = pos[i * 3 + 1];
        const vz = pos[i * 3 + 2];
        let cl = -1;
        for (let k = 0; k < 3; k++) {
          const off = k === 0 ? 4 : k === 1 ? -4 : 0;
          const lx = vx + nx * off;
          const ly = vy + ny * off;
          const lz = vz + nz * off;
          const wx = m0 * lx + m4 * ly + m8 * lz + m12;
          const wy = m1 * lx + m5 * ly + m9 * lz + m13;
          const wz = m2 * lx + m6 * ly + m10 * lz + m14;
          cl = flatGetClusterAt(nodePlanes, nodeChildren, leafClusters, wx, wy, wz);
          if (cl >= 0) break;
        }
        if (cl >= 0) set.add(cl);
      }
    }

    if (set.size === 0 && pos && posCount > 0) {
      const step = Math.max(1, Math.floor(posCount / 32));
      for (let i = 0; i < posCount; i += step) {
        const nx = nrm ? nrm[i * 3] : 0;
        const ny = nrm ? nrm[i * 3 + 1] : 1;
        const nz = nrm ? nrm[i * 3 + 2] : 0;
        const vx = pos[i * 3];
        const vy = pos[i * 3 + 1];
        const vz = pos[i * 3 + 2];
        let cl = -1;
        for (let oi = 0; oi < NORMAL_LADDER.length; oi++) {
          const off = NORMAL_LADDER[oi];
          for (let si = 0; si < 2; si++) {
            const s = si === 0 ? off : -off;
            const lx = vx + nx * s;
            const ly = vy + ny * s;
            const lz = vz + nz * s;
            const wx = m0 * lx + m4 * ly + m8 * lz + m12;
            const wy = m1 * lx + m5 * ly + m9 * lz + m13;
            const wz = m2 * lx + m6 * ly + m10 * lz + m14;
            cl = flatGetClusterAt(nodePlanes, nodeChildren, leafClusters, wx, wy, wz);
            if (cl >= 0) break;
          }
          if (cl >= 0) break;
        }
        if (cl >= 0) set.add(cl);
      }
    }

    if (set.size === 0 && pos && posCount > 0) {
      const triCount = index ? Math.floor(index.length / 3) : Math.floor(posCount / 3);
      if (triCount > 0) {
        const stepT = Math.max(1, Math.floor(triCount / 64));
        for (let t = 0; t < triCount; t += stepT) {
          const i0 = index ? index[t * 3] : t * 3;
          const i1 = index ? index[t * 3 + 1] : t * 3 + 1;
          const i2 = index ? index[t * 3 + 2] : t * 3 + 2;
          const ax = pos[i0 * 3], ay = pos[i0 * 3 + 1], az = pos[i0 * 3 + 2];
          const bx = pos[i1 * 3], by = pos[i1 * 3 + 1], bz = pos[i1 * 3 + 2];
          const cx2 = pos[i2 * 3], cy2 = pos[i2 * 3 + 1], cz2 = pos[i2 * 3 + 2];
          const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
          const e2x = cx2 - ax, e2y = cy2 - ay, e2z = cz2 - az;
          let nx = e1y * e2z - e1z * e2y;
          let ny = e1z * e2x - e1x * e2z;
          let nz = e1x * e2y - e1y * e2x;
          const len = Math.hypot(nx, ny, nz) || 1;
          nx /= len; ny /= len; nz /= len;
          const gx = (ax + bx + cx2) / 3;
          const gy = (ay + by + cy2) / 3;
          const gz = (az + bz + cz2) / 3;
          let cl = -1;
          const offs = [2, 8, 24, 64, 192];
          for (let oi = 0; oi < offs.length; oi++) {
            const off = offs[oi];
            for (let si = 0; si < 2; si++) {
              const s = si === 0 ? off : -off;
              const lx = gx + nx * s;
              const ly = gy + ny * s;
              const lz = gz + nz * s;
              const wx = m0 * lx + m4 * ly + m8 * lz + m12;
              const wy = m1 * lx + m5 * ly + m9 * lz + m13;
              const wz = m2 * lx + m6 * ly + m10 * lz + m14;
              cl = flatGetClusterAt(nodePlanes, nodeChildren, leafClusters, wx, wy, wz);
              if (cl >= 0) break;
            }
            if (cl >= 0) break;
          }
          if (cl >= 0) set.add(cl);
        }
      }
    }

    if (set.size === 0 && bbox) {
      // Transform local bbox corners to world AABB
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const bx0 = bbox[0], by0 = bbox[1], bz0 = bbox[2];
      const bx1 = bbox[3], by1 = bbox[4], bz1 = bbox[5];
      for (let c = 0; c < 8; c++) {
        const lx = (c & 1) ? bx1 : bx0;
        const ly = (c & 2) ? by1 : by0;
        const lz = (c & 4) ? bz1 : bz0;
        const wx = m0 * lx + m4 * ly + m8 * lz + m12;
        const wy = m1 * lx + m5 * ly + m9 * lz + m13;
        const wz = m2 * lx + m6 * ly + m10 * lz + m14;
        if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
      }
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const pts = [
        [cx, cy, cz],
        [minX, minY, minZ], [minX, minY, maxZ],
        [minX, maxY, minZ], [minX, maxY, maxZ],
        [maxX, minY, minZ], [maxX, minY, maxZ],
        [maxX, maxY, minZ], [maxX, maxY, maxZ],
        [cx, minY, cz], [cx, maxY, cz],
        [minX, cy, cz], [maxX, cy, cz],
        [cx, cy, minZ], [cx, cy, maxZ],
      ];
      for (let pi = 0; pi < pts.length; pi++) {
        const px = pts[pi][0], py = pts[pi][1], pz = pts[pi][2];
        let cl = flatGetClusterAt(nodePlanes, nodeChildren, leafClusters, px, py, pz);
        if (cl < 0) {
          for (let oi = 0; oi < PROBE_OFFSETS.length; oi++) {
            const o = PROBE_OFFSETS[oi];
            cl = flatGetClusterAt(nodePlanes, nodeChildren, leafClusters, px + o[0], py + o[1], pz + o[2]);
            if (cl >= 0) break;
          }
        }
        if (cl >= 0) set.add(cl);
      }
    }

    results.push({ itemIndex, clusterIds: Array.from(set) });
  }
  return { res: { results }, transfer: [] };
}

self.onmessage = (e) => {
  const msg = e.data;
  try {
    let out;
    if (msg.kind === 'vlight-resample') out = runVLightResample(msg);
    else if (msg.kind === 'vlight-smooth') out = runVLightSmooth(msg);
    else if (msg.kind === 'pvs-assign') out = runPvsAssign(msg);
    else throw new Error('Unknown compute kernel: ' + msg.kind);
    self.postMessage({ id: msg.id, ok: true, res: out.res }, out.transfer);
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
`;

interface PoolWorker {
  worker: Worker;
  busy: boolean;
}

class ComputePool {
  private workers: PoolWorker[] = [];
  private blobUrl: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;

  private ensureWorkers(count: number): PoolWorker[] {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.workers.length >= count) return this.workers;
    if (!this.blobUrl) {
      this.blobUrl = URL.createObjectURL(new Blob([WORKER_SCRIPT], { type: 'text/javascript' }));
    }
    while (this.workers.length < count) {
      const worker = new Worker(this.blobUrl);
      this.workers.push({ worker, busy: false });
    }
    return this.workers;
  }

  private scheduleIdleCleanup(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, 10_000);
  }

  dispose(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const w of this.workers) {
      try {
        w.worker.terminate();
      } catch {
        // ignore
      }
    }
    this.workers = [];
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }

  async runTasks<TReq extends Record<string, unknown>, TRes>(
    tasks: Array<{ payload: TReq; transfer?: Transferable[] }>,
  ): Promise<TRes[]> {
    if (tasks.length === 0) return [];
    const maxWorkers = Math.min(getComputeWorkerCount(), tasks.length);
    const pool = this.ensureWorkers(maxWorkers);
    const results = new Array<TRes>(tasks.length);
    let nextTask = 0;

    await new Promise<void>((resolve, reject) => {
      let active = 0;
      let failed = false;

      const dispatchNext = (pw: PoolWorker): void => {
        if (failed) return;
        if (nextTask >= tasks.length) {
          if (active === 0) resolve();
          return;
        }
        const taskIdx = nextTask++;
        const task = tasks[taskIdx];
        const id = this.nextId++;
        pw.busy = true;
        active++;

        const onMsg = (e: MessageEvent<{ id: number; ok: boolean; res?: TRes; error?: string }>) => {
          const d = e.data;
          if (!d || d.id !== id) return;
          pw.worker.removeEventListener('message', onMsg);
          pw.worker.removeEventListener('error', onErr);
          pw.busy = false;
          active--;
          if (!d.ok) {
            failed = true;
            reject(new Error(d.error || 'Compute worker task failed'));
            return;
          }
          results[taskIdx] = d.res as TRes;
          dispatchNext(pw);
        };
        const onErr = (ev: ErrorEvent) => {
          pw.worker.removeEventListener('message', onMsg);
          pw.worker.removeEventListener('error', onErr);
          pw.busy = false;
          active--;
          failed = true;
          reject(new Error(ev.message || 'Compute worker error'));
        };

        pw.worker.addEventListener('message', onMsg);
        pw.worker.addEventListener('error', onErr);
        const msg = { ...task.payload, id };
        if (task.transfer && task.transfer.length > 0) {
          pw.worker.postMessage(msg, task.transfer);
        } else {
          pw.worker.postMessage(msg);
        }
      };

      for (let i = 0; i < maxWorkers; i++) {
        dispatchNext(pool[i]);
      }
    });

    this.scheduleIdleCleanup();
    return results;
  }
}

export const computePool = new ComputePool();
