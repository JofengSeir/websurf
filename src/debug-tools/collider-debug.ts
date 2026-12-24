/** WebSurf — 碰撞体可视化（debug 工程专用）。 */

import * as THREE from 'three';
import type { Brush, TriMesh } from '../ts-shared/world/collision-types.js';
import type { ZoneKind } from '../ts-shared/gameplay/map-zones.js';
import type { DebugRuntimeConfig as RuntimeConfig } from './types.js';
import type { DebugTeleportTrigger as TeleportTrigger } from './types.js';

/** 地图区域线框条目（Y-up AABB，由 `renderer-main` 从 `MapZoneLayout` 注入）。 */
export interface MapZoneBoxView {
	kind: ZoneKind;
	label: string;
	min: { x: number; y: number; z: number };
	max: { x: number; y: number; z: number };
}

/** 实体层 `trigger_*` 体积（世界 AABB，Y-up）：由 `renderer-main` 从实体运行时收集后注入。传送触发器不进这里（走 `TeleportTrigger` 那条更精确的凸包路径）。 */
export interface EntityTriggerBoxView {
	classname: string;
	targetname: string;
	min: { x: number; y: number; z: number };
	max: { x: number; y: number; z: number };
}

/** Y 向视野窗口的上下扩展量（HU）：脚底以下与本人体高以上各留这么多。 */
const DEBUG_Y_EXTENT = 300;
/** 实体碰撞箱单帧最多装配的 brush 数（超出按收集顺序截断）。 */
const MAX_DEBUG_COLLIDERS = 800;
/** 实体碰撞箱的重建限流周期（帧）：计数累加到该值才重建一次。 */
const REBUILD_INTERVAL = 6;
/** 模型三角形线框（.phy / 可视网格）共用的重建限流周期（帧），比 brush 更长。 */
const TRI_REBUILD_INTERVAL = 30;
/** 触发器线框的相机移动阈值平方（HU²）：`triggerViewDistance > 0` 时内容随相机 XZ 变化，移动超过该距离才重建；`<= 0`（全量）时内容与相机无关，只在数据/开关变化时重建。 */
const TRIGGER_CAM_MOVE_SQ = 0.25;
/** 可视网格线框的线段数上限（每个三角形 3 条边，达到即停止收集）。 */
const MAX_TRI_LINES = 12_000;
/** 实体碰撞箱半透明填充的不透明度（0-1）。只在相机落入某个 brush 内部时生成。 */
const FILL_OPACITY = 0.09;

/** 顶点色（RGB，0..1），写入 Float32BufferAttribute 的 color 属性。 */
interface RgbColor {
	r: number;
	g: number;
	b: number;
}

const COLOR_GROUND: RgbColor = { r: 0.1, g: 1.0, b: 0.1 };
const COLOR_SLOPE: RgbColor = { r: 1.0, g: 0.9, b: 0.1 };
const COLOR_WALL: RgbColor = { r: 1.0, g: 0.2, b: 0.1 };
/** 触发碰撞箱：未禁用 + 对玩家生效 + destIndex >= 0（青）。 */
const COLOR_TRIGGER_LINKED: RgbColor = { r: 0.2, g: 0.8, b: 0.9 };
/** 触发碰撞箱：未禁用 + 对玩家生效 + destIndex < 0（紫）。 */
const COLOR_TRIGGER_ORPHAN: RgbColor = { r: 0.6, g: 0.2, b: 0.9 };
/** 触发碰撞箱：startDisabled 为真（灰）；优先于其余三色判定。 */
const COLOR_TRIGGER_DISABLED: RgbColor = { r: 0.5, g: 0.5, b: 0.5 };
/** 触发碰撞箱：未禁用但 spawnflags 既无 Clients 也无 Everything（橙）。 */
const COLOR_TRIGGER_NON_PLAYER: RgbColor = { r: 1.0, g: 0.6, b: 0.2 };
/** 实体层 `trigger_push` 加速板体积（绿）：站上去会被设置速度。 */
const COLOR_ENTITY_TRIGGER_PUSH: RgbColor = { r: 0.2, g: 1.0, b: 0.35 };
/** 实体层其它带体积的 trigger（黄）：trigger_multiple / hurt / gravity 等。 */
const COLOR_ENTITY_TRIGGER_OTHER: RgbColor = { r: 1.0, g: 0.85, b: 0.3 };

function zoneColorForKind(kind: ZoneKind): RgbColor {
	switch (kind) {
		case 'start':
		case 'bonus_start':
			return { r: 0.15, g: 0.95, b: 0.35 };
		case 'end':
		case 'stage_end':
		case 'bonus_end':
			return { r: 1.0, g: 0.22, b: 0.22 };
		case 'stage':
			return { r: 0.25, g: 0.65, b: 1.0 };
		case 'checkpoint':
		case 'bonus_cp':
			return { r: 1.0, g: 0.85, b: 0.15 };
		case 'autohop':
			return { r: 0.15, g: 0.95, b: 0.95 };
		case 'nojump':
		case 'nobhop':
			return { r: 0.9, g: 0.25, b: 0.95 };
	}
}

/** `.phy` 生成补面的颜色（品红）：与 BSP 原生 bevel 的白分开两路。 */
const PHY_BEVEL_COLOR = 0xff33ff;
/** `.phy` 生成补面的填充不透明度（0-1）。 */
const PHY_BEVEL_FILL_OPACITY = 0.16;

/** spawnflags 位：1 = Clients、64 = Everything（与 TeleportManager 的两条判据同值）。 */
const SPAWNFLAG_CLIENTS = 0x01;
const SPAWNFLAG_EVERYTHING = 0x40;

// 凸包重建：从 brush 平面列表还原真实碰撞几何（线框与填充共用）

/** 三平面交点"落在凸包内侧"的校验容差（HU；WASM 侧同判据取 1.0）。 */
const HULL_EPS = 0.5;
/** 顶点"落在某平面上"的判定容差（HU）：仅用于把凸包顶点归到已由 `isRealFace` 放行的面上，不参与"是不是面"的判断（那是物理侧 `plane_is_real_face` 的职责）。 */
const FACE_EPS = 0.5;
/** 顶点去重阈值（HU²）：间距小于 0.1 HU 视为同一顶点。 */
const VERT_DUP_SQ = 0.01;

/** 凸包判定只用到法线与距离两个字段，故 `Brush.planes` 与 `TeleportTrigger.planes` 可以共用同一套算法。 */
interface PlaneLike {
	normal: { x: number; y: number; z: number };
	dist: number;
}

/** 三平面求交（克莱默法则）；行列式绝对值 < 1e-6（近共面或平行）时返回 null。 */
function planeIntersect(
	p1: PlaneLike,
	p2: PlaneLike,
	p3: PlaneLike,
): [number, number, number] | null {
	const n1 = p1.normal;
	const n2 = p2.normal;
	const n3 = p3.normal;
	const c23 = [
		n2.y * n3.z - n2.z * n3.y,
		n2.z * n3.x - n2.x * n3.z,
		n2.x * n3.y - n2.y * n3.x,
	];
	const det = n1.x * c23[0] + n1.y * c23[1] + n1.z * c23[2];
	if (Math.abs(det) < 1e-6) return null;
	const c31 = [
		n3.y * n1.z - n3.z * n1.y,
		n3.z * n1.x - n3.x * n1.z,
		n3.x * n1.y - n3.y * n1.x,
	];
	const c12 = [
		n1.y * n2.z - n1.z * n2.y,
		n1.z * n2.x - n1.x * n2.z,
		n1.x * n2.y - n1.y * n2.x,
	];
	const inv = 1 / det;
	return [
		(c23[0] * p1.dist + c31[0] * p2.dist + c12[0] * p3.dist) * inv,
		(c23[1] * p1.dist + c31[1] * p2.dist + c12[1] * p3.dist) * inv,
		(c23[2] * p1.dist + c31[2] * p2.dist + c12[2] * p3.dist) * inv,
	];
}

/** 从 brush 平面重建凸包顶点：枚举全部三平面组合求交，保留对所有平面都满足 dot(n,p)-dist <= `HULL_EPS` 的交点，再按 `VERT_DUP_SQ` 去重（线性扫描，未用空间哈希）。 */
export function computeBrushHull(brush: Brush): [number, number, number][] {
	const ps = brush.planes;
	if (ps.length < 4) return [];
	const verts: [number, number, number][] = [];
	for (let i = 0; i < ps.length; i++) {
		for (let j = i + 1; j < ps.length; j++) {
			for (let k = j + 1; k < ps.length; k++) {
				const v = planeIntersect(ps[i], ps[j], ps[k]);
				if (!v) continue;
				let ok = true;
				for (const p of ps) {
					if (p.normal.x * v[0] + p.normal.y * v[1] + p.normal.z * v[2] - p.dist > HULL_EPS) {
						ok = false;
						break;
					}
				}
				if (!ok) continue;
				// 去重：与已收顶点逐个比距离（brush 顶点数少，O(m²) 足够）
				let dup = false;
				for (const ev of verts) {
					const dx = ev[0] - v[0];
					const dy = ev[1] - v[1];
					const dz = ev[2] - v[2];
					if (dx * dx + dy * dy + dz * dz < VERT_DUP_SQ) {
						dup = true;
						break;
					}
				}
				if (!dup) verts.push(v);
			}
		}
	}
	return verts;
}

/** 一个面的凸多边形：顶点下标序列 + 该面法线。法线原样复用 brush plane 的法线，不重新归一化（朝向由上游 `export_brushes_planes` 保证朝外）。 */
interface OrderedFace {
	/** 构成该面的顶点下标（按绕法线的极角升序）。 */
	face: number[];
	/** 该面的平面法线（朝外，直接取自 brush plane）。 */
	normal: { x: number; y: number; z: number };
}

/** 对 brush 的每个平面，收集落在该平面上的顶点下标（|d| < `FACE_EPS`），按绕法线的极角排序成凸多边形，并带上该平面法线。 */
function orderedFaces(
	brush: Brush,
	verts: [number, number, number][],
): OrderedFace[] {
	const faces: OrderedFace[] = [];
	for (const p of brush.planes) {
		// 物理侧的真实面闸门：false 明确不是面；undefined 表示该平面没带标志
		// （触发器那条路），此时不因缺字段而放行——按「未知即不画」处理，与本页整体纪律一致。
		if (p.isRealFace !== true) continue;
		const n = p.normal;
		// 收集落在该平面上的顶点（含共线点）
		const face: number[] = [];
		for (let vi = 0; vi < verts.length; vi++) {
			const v = verts[vi];
			const d = n.x * v[0] + n.y * v[1] + n.z * v[2] - p.dist;
			if (Math.abs(d) < FACE_EPS) face.push(vi);
		}
		if (face.length < 3) continue;
		// 顶点算术平均，作为极角排序的原点
		let cx = 0, cy = 0, cz = 0;
		for (const vi of face) {
			cx += verts[vi][0];
			cy += verts[vi][1];
			cz += verts[vi][2];
		}
		const inv = 1 / face.length;
		cx *= inv;
		cy *= inv;
		cz *= inv;
		// 面内正交基 (u, v)：取与法线夹角较大的坐标轴做 Gram-Schmidt 得 u，再令 v = n × u
		const refDir: [number, number, number] =
			Math.abs(n.x) < 0.9 ? [1, 0, 0] : [0, 1, 0];
		const dotRn = refDir[0] * n.x + refDir[1] * n.y + refDir[2] * n.z;
		let ux = refDir[0] - dotRn * n.x;
		let uy = refDir[1] - dotRn * n.y;
		let uz = refDir[2] - dotRn * n.z;
		const ulen = Math.sqrt(ux * ux + uy * uy + uz * uz);
		if (ulen < 1e-6) continue;
		ux /= ulen;
		uy /= ulen;
		uz /= ulen;
		const vx = n.y * uz - n.z * uy;
		const vy = n.z * ux - n.x * uz;
		const vz = n.x * uy - n.y * ux;
		// 按 atan2(u 分量, v 分量) 升序排成凸多边形
		const angled: { vi: number; ang: number }[] = face.map((vi) => {
			const va = verts[vi];
			const dx = va[0] - cx;
			const dy = va[1] - cy;
			const dz = va[2] - cz;
			return {
				vi,
				ang: Math.atan2(dx * ux + dy * uy + dz * uz, dx * vx + dy * vy + dz * vz),
			};
		});
		angled.sort((a, b) => a.ang - b.ang);
		faces.push({ face: angled.map((a) => a.vi), normal: { x: n.x, y: n.y, z: n.z } });
	}
	return faces;
}

/** 按单条面法线取色（Y-up，法线朝外）： */
function classifyNormal(
	normal: { x: number; y: number; z: number },
	groundAngleCos: number,
	slideAngleCos: number,
): RgbColor {
	const ny = normal.y;
	if (ny > groundAngleCos) return COLOR_GROUND;
	if (ny > slideAngleCos) return COLOR_SLOPE;
	return COLOR_WALL;
}

/** 凸多边形（平面内 [u, v] 坐标）沿一条 AABB 半空间裁剪（Sutherland–Hodgman 单步）。 */
function clipPolyAxis(
	poly: [number, number][],
	ux: number, uy: number, uz: number,
	vx: number, vy: number, vz: number,
	px: number, py: number, pz: number,
	axis: 'x' | 'y' | 'z',
	sign: 1 | -1,
	bound: number,
): [number, number][] {
	const world = (pt: [number, number]): [number, number, number] => [
		px + ux * pt[0] + vx * pt[1],
		py + uy * pt[0] + vy * pt[1],
		pz + uz * pt[0] + vz * pt[1],
	];
	const ai = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
	const side = (pt: [number, number]): number => {
		const w = world(pt);
		return sign * w[ai] - sign * bound;
	};
	const out: [number, number][] = [];
	for (let i = 0; i < poly.length; i++) {
		const cur = poly[i];
		const nxt = poly[(i + 1) % poly.length];
		const dCur = side(cur);
		const dNxt = side(nxt);
		if (dCur <= 0) out.push(cur);
		if ((dCur < 0 && dNxt > 0) || (dCur > 0 && dNxt < 0)) {
			const t = dCur / (dCur - dNxt);
			out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
		}
	}
	return out;
}

/** 把凸包按面画成线框：每个面沿其有序顶点闭合连边（相邻顶点两两成段，末点连回首点）。 */
export function pushBrushWireframe(
	positions: number[],
	colors: number[],
	brush: Brush,
	verts: [number, number, number][],
	classify: (normal: { x: number; y: number; z: number }) => RgbColor,
): void {
	const faces = orderedFaces(brush, verts);
	for (const { face, normal } of faces) {
		const color = classify(normal);
		const len = face.length;
		for (let i = 0; i < len; i++) {
			const a = verts[face[i]];
			const b = verts[face[(i + 1) % len]];
			positions.push(a[0], a[1], a[2], b[0], b[1], b[2]);
			colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
		}
	}
}

/** 判断点是否在 brush 内部：对全部平面满足 dot(n,p)-dist <= 1.0 才算内部。 */
function isPointInsideBrush(
	pos: { x: number; y: number; z: number },
	brush: Brush,
): boolean {
	for (const p of brush.planes) {
		const d = p.normal.x * pos.x + p.normal.y * pos.y + p.normal.z * pos.z - p.dist;
		if (d > 1.0) return false;
	}
	return true;
}

/** 把凸包填充成实心三角形：每个面以首顶点为扇心做扇形三角化，与线框共用 `orderedFaces`，故填充边界与描边逐面重合，便于分辨内外。颜色同样按面法线经 `classify` 取，与描边逐面一致。 */
function pushBrushFill(
	positions: number[],
	colors: number[],
	brush: Brush,
	verts: [number, number, number][],
	classify: (normal: { x: number; y: number; z: number }) => RgbColor,
): void {
	const faces = orderedFaces(brush, verts);
	for (const { face, normal } of faces) {
		if (face.length < 3) continue;
		const color = classify(normal);
		const anchor = verts[face[0]];
		for (let i = 1; i < face.length - 1; i++) {
			const b = verts[face[i]];
			const c = verts[face[i + 1]];
			positions.push(
				anchor[0], anchor[1], anchor[2],
				b[0], b[1], b[2],
				c[0], c[1], c[2],
			);
			colors.push(
				color.r, color.g, color.b,
				color.r, color.g, color.b,
				color.r, color.g, color.b,
			);
		}
	}
}

/** 把 AABB 的 12 条棱推入 positions/colors（单色；凸包退化或触发器无平面时用它回退）。 */
export function pushAabbEdges(
	positions: number[],
	colors: number[],
	min: { x: number; y: number; z: number },
	max: { x: number; y: number; z: number },
	color: RgbColor,
): void {
	const { r, g, b: blue } = color;
	const x0 = min.x;
	const y0 = min.y;
	const z0 = min.z;
	const x1 = max.x;
	const y1 = max.y;
	const z1 = max.z;

	const corners: [number, number, number][] = [
		[x0, y0, z0],
		[x1, y0, z0],
		[x1, y0, z1],
		[x0, y0, z1],
		[x0, y1, z0],
		[x1, y1, z0],
		[x1, y1, z1],
		[x0, y1, z1],
	];

	const edges: [number, number][] = [
		[0, 1], [1, 2], [2, 3], [3, 0],
		[4, 5], [5, 6], [6, 7], [7, 4],
		[0, 4], [1, 5], [2, 6], [3, 7],
	];

	for (const [a, b] of edges) {
		const pa = corners[a];
		const pb = corners[b];
		positions.push(pa[0], pa[1], pa[2], pb[0], pb[1], pb[2]);
		colors.push(r, g, blue, r, g, blue);
	}
}

// `.phy` 生成补面：数据形状 + AABB 截面画法

/** 一条生成补面（`export_model_phy_bevels` 的 `planes` 元素，11 个数）： `[nx, ny, nz, d, kind, ax, ay, az, bx, by, bz]` —— 平面（法线朝外、HU、世界空间）+ 类别（`0` = box bevel / `1` = edge bevel）+ 来源边两端点（box bevel 写 0）。 */
export type PhyBevelPlane = [
	number, number, number, number, number, number, number, number, number, number, number,
];

/** `.phy` 凸体的生成补面条目（`export_model_phy_bevels` 的 JSON 形状）：一块凸体一条。 */
export interface PhyBevelPiece {
	name: string;
	min: [number, number, number];
	max: [number, number, number];
	box: number;
	edge: number;
	rejected: number;
	planes: PhyBevelPlane[];
}

/** 平面被 AABB 截出的截面多边形（世界坐标，沿法线外移 `offset` HU）；与 AABB 不相交返回 null。 */
function planeAabbSection(
	normal: { x: number; y: number; z: number },
	dist: number,
	min: { x: number; y: number; z: number },
	max: { x: number; y: number; z: number },
	offset: number,
): [number, number, number][] | null {
	const radius = Math.hypot(max.x - min.x, max.y - min.y, max.z - min.z) / 2;
	const cx = (min.x + max.x) / 2;
	const cy = (min.y + max.y) / 2;
	const cz = (min.z + max.z) / 2;
	// 截面中心 = AABB 中心在该平面上的投影
	const dn = normal.x * cx + normal.y * cy + normal.z * cz - dist;
	const px = cx - normal.x * dn;
	const py = cy - normal.y * dn;
	const pz = cz - normal.z * dn;
	// 平面内正交基：参考轴取与法线分量最小的坐标轴 —— 单位法线的最小分量必然 < 1，
	// 参考轴才保证与法线不平行、叉积非零。box bevel 全是轴向法线（如 (0,1,0)），若按
	// 「最同向」选轴，叉积恒为零、截面退化成一个点，所有 box bevel 都画不出来。
	const absX = Math.abs(normal.x);
	const absY = Math.abs(normal.y);
	const absZ = Math.abs(normal.z);
	const ref: [number, number, number] =
		absX <= absY && absX <= absZ ? [1, 0, 0] : absY <= absZ ? [0, 1, 0] : [0, 0, 1];
	let ux = normal.y * ref[2] - normal.z * ref[1];
	let uy = normal.z * ref[0] - normal.x * ref[2];
	let uz = normal.x * ref[1] - normal.y * ref[0];
	const ul = Math.hypot(ux, uy, uz) || 1;
	ux /= ul;
	uy /= ul;
	uz /= ul;
	const vx = normal.y * uz - normal.z * uy;
	const vy = normal.z * ux - normal.x * uz;
	const vz = normal.x * uy - normal.y * ux;
	// 初始四边形（覆盖半径 radius），逐条 AABB 半空间裁剪（Sutherland–Hodgman）
	let poly: [number, number][] = [
		[-radius, -radius],
		[radius, -radius],
		[radius, radius],
		[-radius, radius],
	];
	const axes: ['x' | 'y' | 'z', 1 | -1][] = [
		['x', 1], ['x', -1], ['y', 1], ['y', -1], ['z', 1], ['z', -1],
	];
	for (const [axis, sign] of axes) {
		const bound = sign === 1 ? max[axis] : min[axis];
		poly = clipPolyAxis(poly, ux, uy, uz, vx, vy, vz, px, py, pz, axis, sign, bound);
		if (poly.length < 3) return null; // 平面与 AABB 不相交
	}
	return poly.map(([a, b]) => [
		px + ux * a + vx * b + normal.x * offset,
		py + uy * a + vy * b + normal.y * offset,
		pz + uz * a + vz * b + normal.z * offset,
	]);
}

/** 把截面多边形写进描边（逐边两个端点）与填充（扇形三角化）缓冲；截面是凸多边形。 */
function pushSection(
	world: [number, number, number][],
	outline: number[],
	fill: number[],
): void {
	for (let i = 0; i < world.length; i++) {
		const a = world[i];
		const b = world[(i + 1) % world.length];
		outline.push(a[0], a[1], a[2], b[0], b[1], b[2]);
	}
	for (let i = 1; i < world.length - 1; i++) {
		fill.push(world[0][0], world[0][1], world[0][2]);
		fill.push(world[i][0], world[i][1], world[i][2]);
		fill.push(world[i + 1][0], world[i + 1][1], world[i + 1][2]);
	}
}

// 碰撞体可视化管理器

/** 碰撞体可视化：六个 Group 与六个开关，由 `renderer-main` 的每帧循环驱动。 */
export class ColliderDebug {
	/** 由 `init` 注入的场景引用；`dispose` 置回 null，是 `update` 是否工作的总开关。 */
	private scene: THREE.Scene | null = null;
	/** 实体碰撞箱：凸包线框 + 相机在内部时的半透明填充（受 showSolids 控制）。 */
	private solidGroup: THREE.Group | null = null;
	/** .phy 三角形线框（橙，受 showPhy 控制）。 */
	private phyGroup: THREE.Group | null = null;
	/** 可视网格三角形线框（紫，受 showVis 控制）。 */
	private visGroup: THREE.Group | null = null;
	/** 触发器线框（按触发类型着色，受 showTriggers 控制）。 */
	private triggerGroup: THREE.Group | null = null;
	/** bevel 辅助碰撞面（白）：画的是 bevel 平面被 brush AABB 截出的截面（半透明填充 + 描边），与实体面线框（solidGroup，按法线分类取色）区分开。 */
	private bevelGroup: THREE.Group | null = null;
	/** `.phy` 生成补面（品红）：画法与 `bevelGroup` 同一套（平面被该块自身 AABB 截出的截面）。 */
	private phyBevelGroup: THREE.Group | null = null;
	/** 地图区域框线组（起点绿 / 终点红 / 关卡蓝 / CP 黄 / 功能区青紫）。 */
	private zoneGroup: THREE.Group | null = null;
	private showZoneBoxes = false;
	private zoneDirty = true;
	private zoneBoxes: readonly MapZoneBoxView[] = [];
	/** 实体碰撞箱开关。 */
	private showSolids = false;
	/** 实体碰撞箱可视距离（HU，XZ 平面内点到 brush AABB 的距离；<= 0 = 全量）。 */
	private brushViewDistance = 512;
	/** 触发器开关。 */
	private showTriggers = false;
	/** 加速板（`trigger_push`）体积线框开关：与传送触发器分开控制（会话内，默认开）。 */
	private showPushTriggers = true;
	/** 其它实体 trigger 体积（`trigger_multiple` 等）线框开关：与传送触发器分开控制（默认开）。 */
	private showOtherTriggers = true;
	/** bevel 辅助碰撞面开关（默认关）：独立于 showSolids，可视距离复用 brushViewDistance。 */
	private showBevel = false;
	/** `.phy` 生成补面开关（默认关）：独立于 showBevel，可视距离复用 phyViewDistance。 */
	private showPhyBevel = false;
	/** 触发器可视距离（HU；<= 0 = 全量）。 */
	private triggerViewDistance = 0;
	/** .phy 三角形开关（橙色线框）。 */
	private showPhy = false;
	/** 可视网格三角形开关（紫色线框）。 */
	private showVis = false;
	/** .phy 可视距离（HU；<= 0 = 全量）。初始化后由 config.debug.phyViewDistance 覆盖。 */
	private phyViewDistance = 2048;
	/** 可视网格可视距离（HU）。本路径没有"全量"分支：取 0 时仅相机落在 mesh AABB 内才通过粗筛。 */
	private visViewDistance = 512;
	/** 模型三角形需立即重建标记：`setTriDebugFlags` 检测到开关或距离变化时置位。 */
	private phyDirty = false;
	/** 实体碰撞箱重建限流计数（只在开关打开时累加）。 */
	private frameCounter = 0;
	/** 模型三角形重建限流计数（.phy 与可视网格共用）。 */
	private triFrameCounter = 0;
	/** 触发器线框需立即重建标记：注入数据或触发器开关/可视距离变化时置位。 */
	private triggerDirty = true;
	/** 上次重建触发器线框时的相机位置；为 null 表示还未建过（本次必重建）。 */
	private lastTriggerCam: THREE.Vector3 | null = null;
	/** 触发器列表（`renderer-main` 由 `TeleportManager.getTriggers` 注入，非 Worker 来源）。 */
	private triggers: readonly TeleportTrigger[] = [];
	/** 实体层 trigger 体积（`trigger_push` 等；传送触发器不走这里）。 */
	private entityTriggerBoxes: readonly EntityTriggerBoxView[] = [];
	/** 模型三角形网格（`renderer-main` 用 `buildWorldBundle` 的 triJson 注入）。 */
	private triMeshes: TriMesh[] = [];
	/** `.phy` 生成补面（`renderer-main` 用 `buildWorldBundle` 的 phyBevelsJson 注入）。 */
	private phyBevels: PhyBevelPiece[] = [];

	/** 建 5 个 Group（visible 全为 false）并挂到 scene；不清除既有 Group，重复调用会再挂一组。 */
	init(scene: THREE.Scene): void {
		this.scene = scene;
		// 新场景首帧必须重建一次触发器线框（Group 刚刚创建，内容为空）
		this.triggerDirty = true;
		this.lastTriggerCam = null;
		this.solidGroup = new THREE.Group();
		this.solidGroup.name = '__vbsp_collider_debug__';
		this.solidGroup.visible = false;
		scene.add(this.solidGroup);

		this.phyGroup = new THREE.Group();
		this.phyGroup.name = '__model_phy_collider_debug__';
		this.phyGroup.visible = false;
		scene.add(this.phyGroup);

		this.visGroup = new THREE.Group();
		this.visGroup.name = '__model_vis_collider_debug__';
		this.visGroup.visible = false;
		scene.add(this.visGroup);

		this.triggerGroup = new THREE.Group();
		this.triggerGroup.name = '__vbsp_trigger_debug__';
		this.triggerGroup.visible = false;
		scene.add(this.triggerGroup);

		this.bevelGroup = new THREE.Group();
		this.bevelGroup.name = '__vbsp_bevel_debug__';
		this.bevelGroup.visible = false;
		scene.add(this.bevelGroup);

		this.phyBevelGroup = new THREE.Group();
		this.phyBevelGroup.name = '__model_phy_bevel_debug__';
		this.phyBevelGroup.visible = false;
		scene.add(this.phyBevelGroup);

		this.zoneGroup = new THREE.Group();
		this.zoneGroup.name = '__map_zone_debug__';
		this.zoneGroup.visible = this.showZoneBoxes;
		this.zoneDirty = true;
		scene.add(this.zoneGroup);
	}

	/** 注入模型三角形网格，并置 `phyDirty`、把限流计数推到上限，使下次 `update` 立即重建。 */
	setTriMeshes(meshes: TriMesh[]): void {
		this.triMeshes = meshes;
		this.phyDirty = true;
		this.triFrameCounter = TRI_REBUILD_INTERVAL;
	}

	/** 注入触发器列表；同时把实体碰撞箱的限流计数推到上限（触发器本身每帧重建，无需提示）。 */
	setTriggers(triggers: readonly TeleportTrigger[]): void {
		this.triggers = triggers;
		// 把限流计数推到上限：下一次 update 立即重建实体碰撞箱
		this.frameCounter = REBUILD_INTERVAL;
		// 触发器线框默认不逐帧重建，数据变化必须显式置脏
		this.triggerDirty = true;
	}

	/** 注入实体层 trigger 体积（`trigger_push` 加速板 / `trigger_multiple` 等）。 */
	setEntityTriggerBoxes(boxes: readonly EntityTriggerBoxView[]): void {
		this.entityTriggerBoxes = boxes;
		this.triggerDirty = true;
	}

	/** 注入地图区域框线列表（起点/终点/关卡/CP/功能区）。 */
	setMapZoneBoxes(boxes: readonly MapZoneBoxView[]): void {
		this.zoneBoxes = boxes;
		this.zoneDirty = true;
	}

	/** 开关地图区域框线显示。 */
	setZoneBoxesVisible(visible: boolean): void {
		this.showZoneBoxes = visible;
		if (this.zoneGroup) {
			this.zoneGroup.visible = visible;
			if (!visible) this.clearGroup(this.zoneGroup);
		}
		if (visible) this.zoneDirty = true;
	}

	/** 设置实体 trigger 线框的两类语义开关（加速板 / 其它）。 */
	setEntityTriggerVisibility(showPush: boolean, showOther: boolean): void {
		this.showPushTriggers = showPush;
		this.showOtherTriggers = showOther;
		this.refreshTriggerGroupVisibility();
		this.frameCounter = REBUILD_INTERVAL;
		this.triggerDirty = true;
	}

	/** 按三组开关的并集决定 triggerGroup 的可见性；全关时清空内容。 */
	private refreshTriggerGroupVisibility(): void {
		const group = this.triggerGroup;
		if (!group) return;
		const any = this.showTriggers || this.showPushTriggers || this.showOtherTriggers;
		group.visible = any;
		if (!any) this.clearGroup(group);
	}

	/** 设置实体碰撞箱/触发器开关与各自可视距离（distance 传 undefined 表示保持原值）；关闭时清空对应 Group。 */
	setDebugFlags(
		showSolids: boolean,
		showTriggers: boolean,
		triggerViewDistance?: number,
		brushViewDistance?: number,
	): void {
		// 触发器开关/可视距离变化必须置脏（触发器重建按脏检查 + 相机移动阈值触发，不逐帧重建）
		if (
			this.showTriggers !== showTriggers ||
			(triggerViewDistance !== undefined && this.triggerViewDistance !== triggerViewDistance)
		) {
			this.triggerDirty = true;
		}
		this.showSolids = showSolids;
		this.showTriggers = showTriggers;
		if (triggerViewDistance !== undefined) {
			this.triggerViewDistance = triggerViewDistance;
		}
		if (brushViewDistance !== undefined) {
			this.brushViewDistance = brushViewDistance;
		}
		if (this.solidGroup) {
			this.solidGroup.visible = showSolids;
			if (!showSolids) this.clearGroup(this.solidGroup);
		}
		if (this.triggerGroup) {
			this.refreshTriggerGroupVisibility();
		}
		this.frameCounter = REBUILD_INTERVAL;
	}

	/** 设置 bevel 辅助碰撞面线框（白）开关。开启或关闭都把限流计数推到上限，下一次 `update` 必定重建/清空一次；可视距离复用 `brushViewDistance`。 */
	setBevelVisible(showBevel: boolean): void {
		this.showBevel = showBevel;
		if (this.bevelGroup) {
			this.bevelGroup.visible = showBevel;
			if (!showBevel) this.clearGroup(this.bevelGroup);
		}
		this.frameCounter = REBUILD_INTERVAL;
	}

	/** 设置 `.phy` 生成补面（品红）开关。限流计数同样推到上限，故本次调用后下一次 `update` 必定重建/清空一次；可视距离复用 `phyViewDistance`（与 `.phy` 三角形线框同一条）。 */
	setPhyBevelVisible(showPhyBevel: boolean): void {
		this.showPhyBevel = showPhyBevel;
		if (this.phyBevelGroup) {
			this.phyBevelGroup.visible = showPhyBevel;
			if (!showPhyBevel) this.clearGroup(this.phyBevelGroup);
		}
		this.triFrameCounter = TRI_REBUILD_INTERVAL;
	}

	/** 注入 `.phy` 生成补面数据，并置 `phyDirty`、把限流计数推到上限，使下次 `update` 立即重建。 */
	setPhyBevels(pieces: PhyBevelPiece[]): void {
		this.phyBevels = pieces;
		this.phyDirty = true;
		this.triFrameCounter = TRI_REBUILD_INTERVAL;
	}

	/** 设置两条模型三角形线框（.phy 橙 / 可视网格紫）的开关与可视距离。 */
	setTriDebugFlags(
		showPhy: boolean,
		showVis: boolean,
		phyViewDistance: number,
		visViewDistance: number,
	): void {
		if (
			this.showPhy !== showPhy ||
			this.showVis !== showVis ||
			this.phyViewDistance !== phyViewDistance ||
			this.visViewDistance !== visViewDistance
		) {
			this.phyDirty = true;
		}
		this.showPhy = showPhy;
		this.showVis = showVis;
		this.phyViewDistance = phyViewDistance;
		this.visViewDistance = visViewDistance;
		if (this.phyGroup) {
			this.phyGroup.visible = showPhy;
			if (!showPhy) this.clearGroup(this.phyGroup);
		}
		if (this.visGroup) {
			this.visGroup.visible = showVis;
			if (!showVis) this.clearGroup(this.visGroup);
		}
		this.triFrameCounter = TRI_REBUILD_INTERVAL;
	}

	/** 每帧入口：按四个开关分别重建四类内容，顺序为实体碰撞箱 → 模型三角形 → 触发器。 */
	update(
		cameraPos: THREE.Vector3,
		colliders: Brush[],
		config: RuntimeConfig,
	): boolean {
		if (!this.scene) return false;
		let rebuilt = false;

		// 1. 实体碰撞箱 + bevel 辅助面：共用限流计数（bevel 的筛选口径与 solids 相同），
		// 达到 REBUILD_INTERVAL 才真正重建
		if ((this.showSolids || this.showBevel) && this.solidGroup) {
			this.frameCounter++;
			if (this.frameCounter >= REBUILD_INTERVAL) {
				this.frameCounter = 0;
				if (this.showSolids && this.solidGroup) {
					this.rebuildSolids(cameraPos, colliders, config);
				}
				if (this.showBevel && this.bevelGroup) {
					this.rebuildBevel(cameraPos, colliders);
				}
				rebuilt = true;
			}
		}

		// 1.5 模型三角形线框：.phy 与可视网格共用限流计数与 phyDirty，
		// 两条路径各自再检查自己的开关与 Group（.phy 生成补面同属这一节拍）
		if (
			(this.showPhy || this.showVis || this.showPhyBevel) &&
			(this.phyGroup || this.visGroup || this.phyBevelGroup)
		) {
			this.triFrameCounter++;
			if (this.phyDirty || this.triFrameCounter >= TRI_REBUILD_INTERVAL) {
				this.triFrameCounter = 0;
				this.phyDirty = false;
				if (this.showPhy && this.phyGroup) this.rebuildPhyTriangles(cameraPos);
				if (this.showVis && this.visGroup) this.rebuildVisTriangles(cameraPos);
				if (this.showPhyBevel && this.phyBevelGroup) this.rebuildPhyBevels(cameraPos);
				rebuilt = true;
			}
		}

		// 2. 触发区线框：三组开关任一打开时按需重建（脏标记 / 可视距离下的相机移动），
		// 触发区内容与相机的耦合只在 triggerViewDistance > 0 的 XZ 粗筛。
		if (
			(this.showTriggers || this.showPushTriggers || this.showOtherTriggers) &&
			this.triggerGroup &&
			this.needsTriggerRebuild(cameraPos)
		) {
			this.rebuildTriggers(cameraPos);
			rebuilt = true;
		}

		// 3. 地图区域框线：全量绘制，仅在开关或数据变化时重建
		if (this.showZoneBoxes && this.zoneGroup && this.zoneDirty) {
			this.rebuildZoneBoxes();
			rebuilt = true;
		}

		return rebuilt;
	}

	/** 开关中任一为真即返回 true；`renderer-main` 据此决定本帧是否调用 `update`。 */
	get hasDebugWork(): boolean {
		return (
			this.showSolids ||
			this.showBevel ||
			this.showPhyBevel ||
			this.showTriggers ||
			this.showPushTriggers ||
			this.showOtherTriggers ||
			this.showPhy ||
			this.showVis ||
			this.showZoneBoxes
		);
	}

	/** 重建实体碰撞箱：清空 Group → 筛出附近的 brush → 逐个重建凸包线框；相机落在某个 brush 内部时再为该 brush 追加一层半透明填充面（填充面先加入 Group，线框后加入）。 */
	private rebuildSolids(
		cameraPos: THREE.Vector3,
		colliders: Brush[],
		config: RuntimeConfig,
	): void {
		this.clearGroup(this.solidGroup!);

		if (colliders.length === 0) return;

		const pos = cameraPos;
		const playerHeight = config.player.standHeight;
		const feetY = pos.y - playerHeight + config.player.eyeOffset;
		const minY = feetY - DEBUG_Y_EXTENT;
		const maxY = feetY + playerHeight + DEBUG_Y_EXTENT;
		const full = this.brushViewDistance <= 0;
		const radiusSq = this.brushViewDistance * this.brushViewDistance;

		// 距离筛选：XZ 取点到 brush AABB 的最近点算距离，Y 取 [minY, maxY] 窗口；全量模式跳过 XZ 判据。
		// distSq 必须真算：上限截断前按它排序取最近的——colliders 是地图序不是距离序，
		// 排序键若恒 0，截断保留的就是数组靠前的，视距拉远后相机附近的 brush 反而被截掉
		const nearby: { brush: Brush; distSq: number }[] = [];
		for (const brush of colliders) {
			let distSq = 0;
			if (!full) {
				const nx = Math.max(brush.min.x, Math.min(pos.x, brush.max.x));
				const nz = Math.max(brush.min.z, Math.min(pos.z, brush.max.z));
				const dx = pos.x - nx;
				const dz = pos.z - nz;
				distSq = dx * dx + dz * dz;
				if (distSq > radiusSq) continue;
			}
			if (brush.max.y < minY || brush.min.y > maxY) continue;
			nearby.push({ brush, distSq });
		}

		if (nearby.length === 0) return;

		// 超出上限时按 distSq 升序取最近的 MAX_DEBUG_COLLIDERS 个
		if (nearby.length > MAX_DEBUG_COLLIDERS) {
			nearby.sort((a, b) => a.distSq - b.distSq);
			nearby.length = MAX_DEBUG_COLLIDERS;
		}

		const groundAngleCos = Math.cos(config.physics.groundAngle);
		const slideAngleCos = Math.cos(config.physics.slideAngle);
		// 逐面分类：每个面按自身法线取色，同一 brush 的不同面可各得其色
		// （整 brush 单一颜色只出现在下面的 AABB 回退路径）
		const classify = (normal: { x: number; y: number; z: number }) =>
			classifyNormal(normal, groundAngleCos, slideAngleCos);

		const positions: number[] = [];
		const colors: number[] = [];
		const fillPositions: number[] = [];
		const fillColors: number[] = [];

		for (const { brush } of nearby) {
			// 凸包顶点 >= 4 → 逐面线框（真实碰撞几何边）；顶点 < 4 → 回退 AABB 棱（单色）
			// AABB 回退色取全部平面法线 y 的最大值送入同一个 classify（无平面时留哨兵 -2，落墙色）
			const hull = computeBrushHull(brush);
			if (hull.length >= 4) {
				pushBrushWireframe(positions, colors, brush, hull, classify);
				// 仅相机在该 brush 内部（容差 1.0 HU）时才生成填充，提示"身处固体内部"
				if (isPointInsideBrush(pos, brush)) {
					pushBrushFill(fillPositions, fillColors, brush, hull, classify);
				}
			} else {
				const dominant = { x: 0, y: -2, z: 0 };
				for (const plane of brush.planes) {
					if (plane.normal.y > dominant.y) dominant.y = plane.normal.y;
				}
				const color = classify(dominant);
				pushAabbEdges(positions, colors, brush.min, brush.max, color);
			}
		}

		// 填充面先加入 Group、线框后加入；depthWrite=false 且双面，不遮挡描边、内部视角也可见
		if (fillPositions.length > 0) {
			const fgeom = new THREE.BufferGeometry();
			fgeom.setAttribute('position', new THREE.Float32BufferAttribute(fillPositions, 3));
			fgeom.setAttribute('color', new THREE.Float32BufferAttribute(fillColors, 3));
			const fmat = new THREE.MeshBasicMaterial({
				vertexColors: true,
				transparent: true,
				opacity: FILL_OPACITY,
				side: THREE.DoubleSide, // 双面：相机在凸包内部时填充仍可见
				depthWrite: false,
			});
			this.solidGroup!.add(new THREE.Mesh(fgeom, fmat));
		}

		if (positions.length === 0) return;

		const geom = new THREE.BufferGeometry();
		geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
		geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
		const mat = new THREE.LineBasicMaterial({
			vertexColors: true,
			transparent: true,
			opacity: 0.6,
			depthTest: true,
		});
		this.solidGroup!.add(new THREE.LineSegments(geom, mat));
	}

	/** 重建 bevel 辅助碰撞面线框（白）：对附近 brush 的每一条 `isBevel` 平面，画 该平面被 brush AABB 截出的截面（沿法线外移 0.5 HU），半透明填充 + 描边。 */
	private rebuildBevel(cameraPos: THREE.Vector3, colliders: Brush[]): void {
		this.clearGroup(this.bevelGroup!);
		if (colliders.length === 0) return;

		const pos = cameraPos;
		const full = this.brushViewDistance <= 0;
		const radiusSq = this.brushViewDistance * this.brushViewDistance;
		// 距离必须真算进 distSq：上限截断前要按它排序——colliders 是地图序不是距离序，
		// 视距拉远后若按数组序截断，名额会被远处的 brush 占满、相机附近的反而被截掉。
		const nearby: { brush: Brush; distSq: number }[] = [];
		for (const brush of colliders) {
			const nx = Math.max(brush.min.x, Math.min(pos.x, brush.max.x));
			const nz = Math.max(brush.min.z, Math.min(pos.z, brush.max.z));
			const dx = pos.x - nx;
			const dz = pos.z - nz;
			const distSq = dx * dx + dz * dz;
			if (!full && distSq > radiusSq) continue;
			nearby.push({ brush, distSq });
		}
		if (nearby.length > MAX_DEBUG_COLLIDERS) {
			nearby.sort((a, b) => a.distSq - b.distSq);
			nearby.length = MAX_DEBUG_COLLIDERS;
		}

		const outline: number[] = [];
		const fill: number[] = [];
		let bevelPlanes = 0;
		let drawn = 0;
		const OFFSET = 0.5; // 沿法线外移量（HU）：让截面与实体表面脱开、可见
		for (const { brush } of nearby) {
			for (const plane of brush.planes) {
				if (plane.isBevel !== true) continue;
				// 与同 brush 某条非 bevel 平面共面的 bevel 不画（VBSP 的 edge bevel 偶尔与既有真实面同面，画出来像「实体面上贴了张白纸」）。
				const n = plane.normal;
				const dupOfReal = brush.planes.some(
					(q) =>
						q.isBevel !== true &&
						Math.abs(q.normal.x - n.x) < 1e-4 &&
						Math.abs(q.normal.y - n.y) < 1e-4 &&
						Math.abs(q.normal.z - n.z) < 1e-4 &&
						Math.abs(q.dist - plane.dist) < 0.1,
				);
				if (dupOfReal) continue;
				bevelPlanes++;
				const section = planeAabbSection(n, plane.dist, brush.min, brush.max, OFFSET);
				if (!section) continue; // 平面与 AABB 不相交（凸半空间交截为空）
				drawn++;
				pushSection(section, outline, fill);
			}
		}

		if (fill.length > 0) {
			const fgeom = new THREE.BufferGeometry();
			fgeom.setAttribute('position', new THREE.Float32BufferAttribute(fill, 3));
			const fmat = new THREE.MeshBasicMaterial({
				color: 0xffffff,
				transparent: true,
				opacity: 0.14,
				side: THREE.DoubleSide,
				depthWrite: false,
			});
			this.bevelGroup!.add(new THREE.Mesh(fgeom, fmat));
		}
		if (outline.length > 0) {
			const geom = new THREE.BufferGeometry();
			geom.setAttribute('position', new THREE.Float32BufferAttribute(outline, 3));
			const mat = new THREE.LineBasicMaterial({
				color: 0xffffff,
				transparent: true,
				opacity: 0.9,
				depthTest: false, // 始终可见：辅助面语义上是覆盖层
			});
			this.bevelGroup!.add(new THREE.LineSegments(geom, mat));
			console.log(
				`[collider-debug] bevel 重建: 距离=${this.brushViewDistance} brush=${nearby.length} bevel平面=${bevelPlanes} 截面=${drawn} 三角形=${fill.length / 9}`,
			);
		}
	}

	/** 重建 `.phy` 生成补面（品红）：数据是 `export_model_phy_bevels` 的逐块条目（`phys::hull_bevels` = VBSP `AddBrushBevels` 的移植产物）。 */
	private rebuildPhyBevels(cameraPos: THREE.Vector3): void {
		this.clearGroup(this.phyBevelGroup!);
		if (this.phyBevels.length === 0) return;

		const pos = cameraPos;
		const full = this.phyViewDistance <= 0;
		const radiusSq = this.phyViewDistance * this.phyViewDistance;
		const nearby: { piece: PhyBevelPiece; distSq: number }[] = [];
		for (const piece of this.phyBevels) {
			const nx = Math.max(piece.min[0], Math.min(pos.x, piece.max[0]));
			const nz = Math.max(piece.min[2], Math.min(pos.z, piece.max[2]));
			const dx = pos.x - nx;
			const dz = pos.z - nz;
			const distSq = dx * dx + dz * dz;
			if (!full && distSq > radiusSq) continue;
			nearby.push({ piece, distSq });
		}
		if (nearby.length > MAX_DEBUG_COLLIDERS) {
			nearby.sort((a, b) => a.distSq - b.distSq);
			nearby.length = MAX_DEBUG_COLLIDERS;
		}

		const outline: number[] = [];
		const fill: number[] = [];
		let edgePlanes = 0;
		let drawn = 0;
		// 窄条半宽（HU）= 站立盒半宽：盒的足迹落在棱两侧各 16 HU 之内，这条带就是该面在碰撞里
		// 真正接住盒的作用域；沿法线再外移 0.5 HU 避免与实体面 z-fight。
		const HALF = 16;
		const OFFSET = 0.5;
		for (const { piece } of nearby) {
			for (const p of piece.planes) {
				const [nx, ny, nz, _d, kind, ax, ay, az, bx, by, bz] = p;
				if (kind !== 1) continue; // box bevel（= 该块 AABB 的轴向面）不画：那是"包裹框"观感的来源
				edgePlanes++;
				// 来源边方向
				const dx = bx - ax;
				const dy = by - ay;
				const dz = bz - az;
				const dl = Math.hypot(dx, dy, dz);
				if (dl < 1e-6) continue;
				const ux = dx / dl;
				const uy = dy / dl;
				const uz = dz / dl;
				// 面内、垂直于棱的方向（窄条的宽度方向）
				let wx = ny * uz - nz * uy;
				let wy = nz * ux - nx * uz;
				let wz = nx * uy - ny * ux;
				const wl = Math.hypot(wx, wy, wz);
				if (wl < 1e-6) continue;
				wx /= wl;
				wy /= wl;
				wz /= wl;
				const ox = nx * OFFSET;
				const oy = ny * OFFSET;
				const oz = nz * OFFSET;
				const corners: [number, number, number][] = [
					[ax + wx * HALF + ox, ay + wy * HALF + oy, az + wz * HALF + oz],
					[bx + wx * HALF + ox, by + wy * HALF + oy, bz + wz * HALF + oz],
					[bx - wx * HALF + ox, by - wy * HALF + oy, bz - wz * HALF + oz],
					[ax - wx * HALF + ox, ay - wy * HALF + oy, az - wz * HALF + oz],
				];
				drawn++;
				pushSection(corners, outline, fill);
			}
		}

		if (fill.length > 0) {
			const fgeom = new THREE.BufferGeometry();
			fgeom.setAttribute('position', new THREE.Float32BufferAttribute(fill, 3));
			const fmat = new THREE.MeshBasicMaterial({
				color: PHY_BEVEL_COLOR,
				transparent: true,
				opacity: PHY_BEVEL_FILL_OPACITY,
				side: THREE.DoubleSide,
				depthWrite: false,
			});
			this.phyBevelGroup!.add(new THREE.Mesh(fgeom, fmat));
		}
		if (outline.length > 0) {
			const geom = new THREE.BufferGeometry();
			geom.setAttribute('position', new THREE.Float32BufferAttribute(outline, 3));
			const mat = new THREE.LineBasicMaterial({
				color: PHY_BEVEL_COLOR,
				transparent: true,
				opacity: 0.9,
				depthTest: false, // 始终可见：辅助面语义上是覆盖层
			});
			this.phyBevelGroup!.add(new THREE.LineSegments(geom, mat));
		}
		console.log(
			`[collider-debug] .phy 生成补面重建: 距离=${this.phyViewDistance} 块=${nearby.length} edge面=${edgePlanes} 窄条=${drawn} 三角形=${fill.length / 9}`,
		);
	}

	/** 重建 .phy 三角形线框（橙色，每三角形 3 条边，不做数量上限）。 */
	private rebuildPhyTriangles(cameraPos: THREE.Vector3): void {
		const group = this.phyGroup!;
		this.clearGroup(group);
		if (this.triMeshes.length === 0) return;

		const pos = cameraPos;
		const full = this.phyViewDistance <= 0;
		const radiusSq = this.phyViewDistance * this.phyViewDistance;

		const phyPos: number[] = [];
		for (const mesh of this.triMeshes) {
			if (mesh.surfaceprop === undefined) continue; // 仅 .phy 来源（可视网格的 TriMesh 没有 surfaceprop 字段）
			if (!full) {
				// mesh AABB 的 XZ 粗筛（Y-up 下水平面即 x/z 两轴）
				const nx = Math.max(mesh.min[0], Math.min(pos.x, mesh.max[0]));
				const nz = Math.max(mesh.min[2], Math.min(pos.z, mesh.max[2]));
				const dx = pos.x - nx;
				const dz = pos.z - nz;
				if (dx * dx + dz * dz > radiusSq) continue;
			}
			for (const [a, b, c] of mesh.indices) {
				const va = mesh.vertices[a];
				const vb = mesh.vertices[b];
				const vc = mesh.vertices[c];
				phyPos.push(va[0], va[1], va[2], vb[0], vb[1], vb[2]);
				phyPos.push(vb[0], vb[1], vb[2], vc[0], vc[1], vc[2]);
				phyPos.push(vc[0], vc[1], vc[2], va[0], va[1], va[2]);
			}
		}
		console.log(
			`[collider-debug] phy 重建: 距离=${this.phyViewDistance} 三角形=${phyPos.length / 18}`,
		);

		this.addTriLines(phyPos, 0xff8c00, group); // 橙色：模型自带 .phy 碰撞网格
	}

	/** 重建可视网格三角形线框（紫色，独立 Group，不影响 .phy 线框）。 */
	private rebuildVisTriangles(cameraPos: THREE.Vector3): void {
		const group = this.visGroup!;
		this.clearGroup(group);
		if (this.triMeshes.length === 0) return;

		const pos = cameraPos;
		const radiusSq = this.visViewDistance * this.visViewDistance;

		const visPos: number[] = []; // 可视网格顶点流（紫色）
		let triCount = 0;

		// `MAX_TRI_LINES` 是「先到先得」的截断：候选 mesh 先按 XZ 距离由近到远排序，但同一 mesh 内按三角形原顺序收集、到顶就 break——配额用尽后，同 mesh 剩余三角形与更远 mesh 的线框都会被丢弃。
		const candidates = this.triMeshes
			.filter((m) => m.surfaceprop === undefined)
			.map((m) => {
				const nx = Math.max(m.min[0], Math.min(pos.x, m.max[0]));
				const nz = Math.max(m.min[2], Math.min(pos.z, m.max[2]));
				const dx = pos.x - nx;
				const dz = pos.z - nz;
				return { mesh: m, d2: dx * dx + dz * dz };
			})
			.sort((a, b) => a.d2 - b.d2);
		for (const { mesh, d2 } of candidates) {
			if (triCount * 3 >= MAX_TRI_LINES) break;
			if (d2 > radiusSq) continue;

			for (const [a, b, c] of mesh.indices) {
				if (triCount * 3 >= MAX_TRI_LINES) break;
				const va = mesh.vertices[a];
				const vb = mesh.vertices[b];
				const vc = mesh.vertices[c];
				// 三角形自身的 XZ 包围盒粗筛（比 mesh 级更紧）
				const tMinX = Math.min(va[0], vb[0], vc[0]);
				const tMaxX = Math.max(va[0], vb[0], vc[0]);
				const tMinZ = Math.min(va[2], vb[2], vc[2]);
				const tMaxZ = Math.max(va[2], vb[2], vc[2]);
				const cxp = Math.max(tMinX, Math.min(pos.x, tMaxX));
				const czp = Math.max(tMinZ, Math.min(pos.z, tMaxZ));
				const dxp = pos.x - cxp;
				const dzp = pos.z - czp;
				if (dxp * dxp + dzp * dzp > radiusSq) continue;
				visPos.push(va[0], va[1], va[2], vb[0], vb[1], vb[2]);
				visPos.push(vb[0], vb[1], vb[2], vc[0], vc[1], vc[2]);
				visPos.push(vc[0], vc[1], vc[2], va[0], va[1], va[2]);
				triCount++;
			}
		}

		if (visPos.length === 0) return;
		console.log(
			`[collider-debug] vis 重建: 距离=${this.visViewDistance} 三角形=${visPos.length / 18}`,
		);
		this.addTriLines(visPos, 0xaa66ff, group); // 紫色：可视模型网格
	}

	/** 往指定 Group 追加一组三角形线框。 */
	private addTriLines(positions: number[], color: number, group: THREE.Group): void {
		if (positions.length === 0) return;
		const geom = new THREE.BufferGeometry();
		geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
		const mat = new THREE.LineBasicMaterial({
			color,
			depthTest: false, // 不参与深度测试：不被 brush 线框或几何遮挡
		});
		group.add(new THREE.LineSegments(geom, mat));
	}

	/** 触发器线框是否需要重建：数据/开关变化（`triggerDirty`）立即重建；`triggerViewDistance > 0` 时内容随相机 XZ 变化，相机移动超过 `TRIGGER_CAM_MOVE_SQ` 也重建一次；全量模式与相机无关。 */
	private needsTriggerRebuild(cameraPos: THREE.Vector3): boolean {
		if (this.triggerDirty) return true;
		if (this.triggerViewDistance <= 0) return false;
		const last = this.lastTriggerCam;
		if (!last) return true;
		const dx = cameraPos.x - last.x;
		const dz = cameraPos.z - last.z;
		return dx * dx + dz * dz >= TRIGGER_CAM_MOVE_SQ;
	}

	/** 重建触发器线框：清空 Group → 按 `triggerViewDistance` 做 AABB 的 XZ 粗筛（<= 0 = 全量）→ 按触发类型定色 → 有 >= 4 个凸包平面且能解出 >= 4 个顶点时画凸包线框，否则画 AABB 棱。 */
	private rebuildTriggers(cameraPos: THREE.Vector3): void {
		this.clearGroup(this.triggerGroup!);
		// 本次重建已覆盖最新数据与相机位置：清脏、记下相机位置供下次移动阈值比较
		this.triggerDirty = false;
		if (!this.lastTriggerCam) this.lastTriggerCam = new THREE.Vector3();
		this.lastTriggerCam.copy(cameraPos);
		const anyEnabled = this.showTriggers || this.showPushTriggers || this.showOtherTriggers;
		if (!anyEnabled) return;
		if (this.triggers.length === 0 && this.entityTriggerBoxes.length === 0) return;

		const pos = cameraPos;
		const full = this.triggerViewDistance <= 0;
		const radiusSq = this.triggerViewDistance * this.triggerViewDistance;

		const positions: number[] = [];
		const colors: number[] = [];

		// 实体层 trigger 体积（加速板等）：整体 AABB 线框，push 绿、其它黄。
		// 先于传送触发器绘制；颜色一眼可分：青/紫/橙/灰=传送类，绿/黄=实体逻辑类。
		for (const box of this.entityTriggerBoxes) {
			const isPush = box.classname === 'trigger_push';
			if (isPush ? !this.showPushTriggers : !this.showOtherTriggers) continue;
			if (!full) {
				const nx = Math.max(box.min.x, Math.min(pos.x, box.max.x));
				const nz = Math.max(box.min.z, Math.min(pos.z, box.max.z));
				const dx = pos.x - nx;
				const dz = pos.z - nz;
				if (dx * dx + dz * dz > radiusSq) continue;
			}
			const color =
				isPush
					? COLOR_ENTITY_TRIGGER_PUSH
					: COLOR_ENTITY_TRIGGER_OTHER;
			pushAabbEdges(positions, colors, box.min, box.max, color);
		}

		if (this.showTriggers) {
		for (const trigger of this.triggers) {
			if (!trigger.mins || !trigger.maxs) continue;
			if (!full) {
				// 触发器 AABB 的 XZ 粗筛（无 mins/maxs 的触发器不参与）
				const nx = Math.max(trigger.mins.x, Math.min(pos.x, trigger.maxs.x));
				const nz = Math.max(trigger.mins.z, Math.min(pos.z, trigger.maxs.z));
				const dx = pos.x - nx;
				const dz = pos.z - nz;
				if (dx * dx + dz * dz > radiusSq) continue;
			}

			let color: RgbColor;
			if (trigger.startDisabled) {
				color = COLOR_TRIGGER_DISABLED;
			} else {
				const sf = trigger.spawnflags;
				if ((sf & SPAWNFLAG_CLIENTS) === 0 && (sf & SPAWNFLAG_EVERYTHING) === 0) {
					color = COLOR_TRIGGER_NON_PLAYER;
				} else if (trigger.destIndex < 0) {
					color = COLOR_TRIGGER_ORPHAN;
				} else {
					color = COLOR_TRIGGER_LINKED;
				}
			}
			// 有 >= 4 个凸包平面即按平面重建凸包（楔形/斜面触发器显示真实形状），解不出顶点再回退 AABB。
			if (trigger.planes && trigger.planes.length >= 4) {
				const brushLike: Brush = {
					planes: trigger.planes.map((p) => ({ ...p, isRealFace: true })),
					min: trigger.mins,
					max: trigger.maxs,
				};
				const hull = computeBrushHull(brushLike);
				if (hull.length >= 4) {
					// 触发器整只一个颜色：classify 恒返回上面选定的触发类型色
					pushBrushWireframe(positions, colors, brushLike, hull, () => color);
				} else {
					pushAabbEdges(positions, colors, trigger.mins, trigger.maxs, color);
				}
			} else {
				pushAabbEdges(positions, colors, trigger.mins, trigger.maxs, color);
			}
		}
		}

		if (positions.length === 0) return;

		const geom = new THREE.BufferGeometry();
		geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
		geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
		const mat = new THREE.LineBasicMaterial({
			vertexColors: true,
			transparent: true,
			opacity: 0.8,
			depthTest: false, // 不参与深度测试：不被遮挡
		});
		this.triggerGroup!.add(new THREE.LineSegments(geom, mat));
	}

	/** 重建地图区域框线（AABB 12 棱 + 地面投影底面半透明填充）。 */
	private rebuildZoneBoxes(): void {
		const group = this.zoneGroup!;
		this.clearGroup(group);
		this.zoneDirty = false;
		if (!this.showZoneBoxes || this.zoneBoxes.length === 0) return;

		const linePos: number[] = [];
		const lineCol: number[] = [];
		const fillPos: number[] = [];
		const fillCol: number[] = [];

		for (const box of this.zoneBoxes) {
			const c = zoneColorForKind(box.kind);
			pushAabbEdges(linePos, lineCol, box.min, box.max, c);
			const y = box.min.y + 0.5;
			fillPos.push(
				box.min.x, y, box.min.z,
				box.max.x, y, box.min.z,
				box.max.x, y, box.max.z,
				box.min.x, y, box.min.z,
				box.max.x, y, box.max.z,
				box.min.x, y, box.max.z,
			);
			for (let i = 0; i < 6; i++) fillCol.push(c.r, c.g, c.b);
		}

		if (fillPos.length > 0) {
			const fgeom = new THREE.BufferGeometry();
			fgeom.setAttribute('position', new THREE.Float32BufferAttribute(fillPos, 3));
			fgeom.setAttribute('color', new THREE.Float32BufferAttribute(fillCol, 3));
			const fmat = new THREE.MeshBasicMaterial({
				vertexColors: true,
				transparent: true,
				opacity: 0.14,
				side: THREE.DoubleSide,
				depthWrite: false,
			});
			group.add(new THREE.Mesh(fgeom, fmat));
		}

		if (linePos.length > 0) {
			const lgeom = new THREE.BufferGeometry();
			lgeom.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
			lgeom.setAttribute('color', new THREE.Float32BufferAttribute(lineCol, 3));
			const lmat = new THREE.LineBasicMaterial({
				vertexColors: true,
				transparent: true,
				opacity: 0.9,
				depthTest: false,
			});
			group.add(new THREE.LineSegments(lgeom, lmat));
		}
	}

	/** 逐个摘除 Group 的子对象并 dispose 其 geometry 与 material（材质数组逐项）；不改 Group 的 visible。 */
	private clearGroup(group: THREE.Group): void {
		for (let i = group.children.length - 1; i >= 0; i--) {
			const child = group.children[i];
			group.remove(child);
			const obj = child as THREE.Mesh | THREE.LineSegments;
			if (obj.geometry) obj.geometry.dispose();
			if (obj.material) {
				const mat = obj.material as THREE.Material | THREE.Material[];
				if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
				else mat.dispose();
			}
		}
	}

	/** 清空全部 6 个 Group 的内容。保留 Group 本身与 scene 引用，也不改六个开关字段。 */
	clearAll(): void {
		if (this.solidGroup) this.clearGroup(this.solidGroup);
		if (this.bevelGroup) this.clearGroup(this.bevelGroup);
		if (this.phyBevelGroup) this.clearGroup(this.phyBevelGroup);
		if (this.phyGroup) this.clearGroup(this.phyGroup);
		if (this.visGroup) this.clearGroup(this.visGroup);
		if (this.triggerGroup) this.clearGroup(this.triggerGroup);
		if (this.zoneGroup) this.clearGroup(this.zoneGroup);
	}

	/** 清空 6 个 Group、从 scene 摘除并置空全部引用（含 scene）。之后 `update` 因 scene 为 null 恒返回 false；六个开关字段保持不变，`hasDebugWork` 仍可为 true。 */
	dispose(): void {
		this.clearAll();
		if (this.scene) {
			if (this.solidGroup) this.scene.remove(this.solidGroup);
			if (this.bevelGroup) this.scene.remove(this.bevelGroup);
			if (this.phyBevelGroup) this.scene.remove(this.phyBevelGroup);
			if (this.phyGroup) this.scene.remove(this.phyGroup);
			if (this.visGroup) this.scene.remove(this.visGroup);
			if (this.triggerGroup) this.scene.remove(this.triggerGroup);
			if (this.zoneGroup) this.scene.remove(this.zoneGroup);
		}
		this.scene = null;
		this.solidGroup = null;
		this.bevelGroup = null;
		this.phyBevelGroup = null;
		this.phyGroup = null;
		this.visGroup = null;
		this.triggerGroup = null;
		this.zoneGroup = null;
		// 松开大体量模型数据引用（GPU 缓冲已由 clearAll 释放；这里是 CPU 侧数组残留）。
		this.triMeshes = [];
		this.phyBevels = [];
	}
}
