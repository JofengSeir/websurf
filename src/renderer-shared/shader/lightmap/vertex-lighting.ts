import * as THREE from 'three';
import { VERTEX_LIGHTING_ATTR } from './glsl-chunks.js';
import { canUseComputePool, computePool } from '../../scene/compute-pool.js';
import {
	quantizeNormalKey,
	readUnitNormals,
	vlightGateAccepts,
} from '../../scene/vlight-gate.js';

/** `_vbsp_vlight` 去接缝的采样半径（HU）。 */
const VLIGHT_SMOOTH_RADIUS = 16;

/** 连续核平滑的遍数：两遍足以把 3 倍跳变压到 <10%，再多次会明显改变整体明暗。 */
const VLIGHT_SMOOTH_PASSES = 2;

/** 逐顶点预烘焙光照（`_VBSP_VLIGHT`）的去分段接缝：对每个顶点取 `R` 半径内顶点的距离加权平均（自身权重 1），跑 {@link VLIGHT_SMOOTH_PASSES} 遍。 */
export function smoothVertexLighting(geom: THREE.BufferGeometry): number {
	return smoothVertexLightingFast(geom);
}

/** 同曲面去接缝平滑：焊接键 = 位置 + 量化法线（棱角处不同朝向的面互不合并），邻居须法线相近且落在查询点切平面附近；邻居表只构建一次并存下权重，平滑各遍不重算 sqrt。 */
function smoothVertexLightingFast(geom: THREE.BufferGeometry): number {
	const attr = geom.getAttribute(VERTEX_LIGHTING_ATTR) as THREE.BufferAttribute | undefined;
	const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
	if (!attr || !pos) return 0;
	const n = pos.count;
	if (n < 2) return 0;
	const nrm = readUnitNormals(geom, n);
	const r = VLIGHT_SMOOTH_RADIUS;
	const r2 = r * r;
	// 分项计时（收益归因用；`__vbspVLightPerf` 可读累计值）
	const gp = globalThis as {
		__vbspVLightPerf?: {
			chunks: number; weld: number; grid: number; nbr: number; pass: number; write: number;
			mSum: number; eSum: number; nSum: number;
		};
	};
	const perf = (gp.__vbspVLightPerf ??= { chunks: 0, weld: 0, grid: 0, nbr: 0, pass: 0, write: 0, mSum: 0, eSum: 0, nSum: 0 });
	const tA = performance.now();

	// 1) 位置焊接（量化与基准实现相同）
	const rep = new Int32Array(n);
	const ux: number[] = [];
	const uy: number[] = [];
	const uz: number[] = [];
	const qx: number[] = [];
	const qy: number[] = [];
	const qz: number[] = [];
	const qn: number[] = [];
	const unx: number[] = [];
	const uny: number[] = [];
	const unz: number[] = [];
	const firstVertex: number[] = [];
	const weld = new Map<number, number[]>();
	for (let i = 0; i < n; i++) {
		const x = pos.getX(i);
		const y = pos.getY(i);
		const z = pos.getZ(i);
		const ex = Math.round(x * 100);
		const ey = Math.round(y * 100);
		const ez = Math.round(z * 100);
		const nx = nrm[i * 3];
		const ny = nrm[i * 3 + 1];
		const nz = nrm[i * 3 + 2];
		const en = quantizeNormalKey(nx, ny, nz);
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
			ux.push(x);
			uy.push(y);
			uz.push(z);
			qx.push(ex);
			qy.push(ey);
			qz.push(ez);
			qn.push(en);
			unx.push(nx);
			uny.push(ny);
			unz.push(nz);
			firstVertex.push(i);
		}
		rep[i] = u;
	}
	const m = ux.length;
	if (m > 80000) return 0;

	const tB = performance.now();
	perf.weld += tB - tA;

	// 2) 空间桶（与基准实现同键）
	const key = (gx: number, gy: number, gz: number): number =>
		(gx + 1024) * 4194304 + (gy + 1024) * 2048 + (gz + 1024);
	const cellOf = (v: number): number => Math.floor(v / r);
	const grid = new Map<number, number[]>();
	for (let u = 0; u < m; u++) {
		const k = key(cellOf(ux[u]), cellOf(uy[u]), cellOf(uz[u]));
		const list = grid.get(k);
		if (list) list.push(u);
		else grid.set(k, [u]);
	}

	const tC = performance.now();
	perf.grid += tC - tB;

	// 3) 邻居表（顺序/权重/上限与基准实现的 gather 相同）
	const MAX_NEIGHBORS = 128;
	const nbrStart = new Int32Array(m + 1);
	let nbrCap = Math.max(1024, m * 4);
	let nbrCount = 0;
	let nbrV = new Int32Array(nbrCap);
	let nbrW = new Float64Array(nbrCap);
	const growNeighbors = (need: number): void => {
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
						if (!vlightGateAccepts(qnx, qny, qnz, unx[v], uny[v], unz[v], ddx, ddy, ddz, dd)) continue;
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
	const tD = performance.now();
	perf.nbr += tD - tC;

	// 4) 两遍平滑（双缓冲、算术顺序与基准实现相同）
	let src = new Float32Array(m * 3);
	for (let u = 0; u < m; u++) {
		const i = firstVertex[u];
		src[u * 3] = attr.getX(i);
		src[u * 3 + 1] = attr.getY(i);
		src[u * 3 + 2] = attr.getZ(i);
	}
	let dst = new Float32Array(m * 3);
	const t0 = performance.now();
	for (let pass = 0; pass < VLIGHT_SMOOTH_PASSES; pass++) {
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

	const tE = performance.now();
	perf.pass += tE - tD;

	// 5) 写回 + changed 统计（与基准实现相同判定）
	let changed = 0;
	for (let i = 0; i < n; i++) {
		const u = rep[i];
		if (
			Math.abs(src[u * 3] - attr.getX(i)) +
			Math.abs(src[u * 3 + 1] - attr.getY(i)) +
			Math.abs(src[u * 3 + 2] - attr.getZ(i)) > 0.004) {
			changed++;
		}
		attr.setXYZ(i, src[u * 3], src[u * 3 + 1], src[u * 3 + 2]);
	}
	if (changed > 0) attr.needsUpdate = true;
	const tF = performance.now();
	perf.write += tF - tE;
	perf.chunks++;
	perf.mSum += m;
	perf.eSum += nbrCount;
	perf.nSum += n;
	if (perf.chunks % 100 === 0) console.info('[vlight-perf] ' + JSON.stringify(perf));
	return changed;
}

/** 批量并行平滑：当 ComputePool 可用且几何数 >= 2 时，把各几何的 `position` / `_vbsp_vlight` 拷贝到 Worker 池并行跑 `smoothVertexLightingFast`，再写回属性。 */
export async function smoothVertexLightingBatch(geoms: THREE.BufferGeometry[]): Promise<number> {
	if (geoms.length === 0) return 0;
	if (!canUseComputePool() || geoms.length < 2) {
		let total = 0;
		for (const geom of geoms) total += smoothVertexLighting(geom);
		return total;
	}

	const tasks: Array<{
		geom: THREE.BufferGeometry;
		attr: THREE.BufferAttribute;
		payload: Record<string, unknown>;
		transfer: Transferable[];
	}> = [];
	let syncChanged = 0;

	for (const geom of geoms) {
		const attr = geom.getAttribute(VERTEX_LIGHTING_ATTR) as THREE.BufferAttribute | undefined;
		const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
		if (!attr || !pos || pos.count < 2) continue;
		const posIA = (pos as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
		const colIA = (attr as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
		if (posIA || colIA || !(pos.array instanceof Float32Array) || !(attr.array instanceof Float32Array)) {
			syncChanged += smoothVertexLighting(geom);
			continue;
		}
		const n = pos.count;
		const posCopy = new Float32Array(n * 3);
		posCopy.set(pos.array.subarray(0, n * 3));
		const vlightCopy = new Float32Array(n * 3);
		vlightCopy.set(attr.array.subarray(0, n * 3));
		const nrmCopy = readUnitNormals(geom, n);
		tasks.push({
			geom,
			attr,
			payload: { kind: 'vlight-smooth', pos: posCopy, vlight: vlightCopy, nrm: nrmCopy },
			transfer: [posCopy.buffer, vlightCopy.buffer, nrmCopy.buffer],
		});
	}

	if (tasks.length === 0) return syncChanged;

	const t0 = performance.now();
	const results = await computePool.runTasks<
		Record<string, unknown>,
		{ outVlight: Float32Array; changed: number; skipped: boolean }
	>(tasks.map((t) => ({ payload: t.payload, transfer: t.transfer })));

	let totalChanged = syncChanged;
	for (let i = 0; i < tasks.length; i++) {
		const r = results[i];
		if (!r || r.skipped) continue;
		const { attr } = tasks[i];
		if (r.changed > 0) {
			(attr.array as Float32Array).set(r.outVlight);
			attr.needsUpdate = true;
			totalChanged += r.changed;
		}
	}

	const gp = globalThis as {
		__vbspVLightPerf?: {
			chunks: number; weld: number; grid: number; nbr: number; pass: number; write: number;
			mSum: number; eSum: number; nSum: number;
		};
	};
	const perf = (gp.__vbspVLightPerf ??= { chunks: 0, weld: 0, grid: 0, nbr: 0, pass: 0, write: 0, mSum: 0, eSum: 0, nSum: 0 });
	perf.chunks += tasks.length;
	perf.pass += performance.now() - t0;

	return totalChanged;
}
