/** WebSurf — 准星射线检测器（debug 工程主线程） */

import * as THREE from 'three';
import { lookupMergeSource } from '../renderer-shared/scene/scene-optimizer.js';
import { resolveOriginalFaceIndex } from '../renderer-shared/scene/cluster-filter.js';
import type { Brush } from '../ts-shared/world/collision-types.js';
import type { DebugPlaneInfo as PlaneInfo } from './types.js';
import type { DebugTeleportTrigger as TeleportTrigger } from './types.js';

/** `cast` 的 `maxDistance` 默认值（HU）。线上调用方不传该参数，故实际取此值。 */
const DEFAULT_MAX_DISTANCE = 8192;
/** `castBrush` 的比较容差，两处量纲不同：判平面朝向时比 `dot(n, dir)`（无量纲），判「origin 在平面外侧」时比 `dot(n, origin) - plane.dist`（HU）。 */
const EPS = 0.01;

/** 准星射线检测器：无构造参数、无可调状态，命中结果按次返回。跨调用复用的只有两个临时对象（`_raycaster`、`_hitPoint`），故同一实例不可重入。 */
export class PlaneInspector {
	/** 复用向量：承载 brush / trigger 两段的命中点，免去每次调用新建。 */
	private readonly _hitPoint = new THREE.Vector3();
	/** 复用 Raycaster：mesh 段每次重设 origin/dir/far，`near` 保持构造缺省。 */
	private readonly _raycaster = new THREE.Raycaster();
	private readonly _boxHit = new THREE.Vector3();
	private readonly _worldBox = new THREE.Box3();
	private readonly _candidates: Array<{ mesh: THREE.Mesh; tSq: number }> = [];

	/** 跑完四段候选取最近命中；四段全落空返回 `null`。 */
	cast(
		origin: THREE.Vector3,
		dir: THREE.Vector3,
		scene: THREE.Object3D | null,
		solids: Brush[],
		ladders: Brush[],
		triggers: TeleportTrigger[],
		maxDistance: number = DEFAULT_MAX_DISTANCE,
	): PlaneInfo | null {
		let best: PlaneInfo | null = null;
		let bestDist = maxDistance;

		// ① mesh 段：先跑，故距离相等时由它占住 bestDist
		if (scene) {
			const hit = this.castMesh(scene, origin, dir, maxDistance);
			if (hit && hit.distance < bestDist) {
				best = hit;
				bestDist = hit.distance;
			}
		}

		// ② solid 碰撞体：以当前 bestDist 为上界逐个精交
		for (let i = 0; i < solids.length; i++) {
			const brush = solids[i];
			const hit = this.castBrush(brush, i, 'solid', origin, dir, bestDist);
			if (hit && hit.distance < bestDist) {
				best = hit;
				bestDist = hit.distance;
			}
		}

		// ③ ladder 碰撞体：同上，命中类型区分成 'ladder'
		for (let i = 0; i < ladders.length; i++) {
			const brush = ladders[i];
			const hit = this.castBrush(brush, i, 'ladder', origin, dir, bestDist);
			if (hit && hit.distance < bestDist) {
				best = hit;
				bestDist = hit.distance;
			}
		}

		// ④ 传送触发器：只做 AABB 求交；无包围盒的触发器由上面的 continue 拦下
		for (let i = 0; i < triggers.length; i++) {
			const trigger = triggers[i];
			if (!trigger.mins || !trigger.maxs) continue;
			const hit = this.castTriggerAABB(trigger, i, origin, dir, bestDist);
			if (hit && hit.distance < bestDist) {
				best = hit;
				bestDist = hit.distance;
			}
		}

		return best;
	}

	/** mesh 段：设 `far = maxDist` 后对整个子树求交，取命中集第一项组装 `PlaneInfo`。 */
	private castMesh(
		scene: THREE.Object3D,
		origin: THREE.Vector3,
		dir: THREE.Vector3,
		maxDist: number,
	): PlaneInfo | null {
		this._raycaster.set(origin, dir);
		this._raycaster.far = maxDist;
		const maxDistSq = maxDist * maxDist;
		const candidates = this._candidates;
		candidates.length = 0;

		const collect = (obj: THREE.Object3D): void => {
			if (!obj.visible) return;
			if ((obj as THREE.Mesh).isMesh) {
				const mesh = obj as THREE.Mesh;
				const geom = mesh.geometry as THREE.BufferGeometry | undefined;
				if (geom) {
					// 实例位移在 instanceMatrix 中，模板几何的包围盒不包含它。
					const bounds = (mesh as THREE.InstancedMesh).isInstancedMesh ? mesh as THREE.InstancedMesh : geom;
					if (!bounds.boundingBox) bounds.computeBoundingBox();
					if (bounds.boundingBox) {
						this._worldBox.copy(bounds.boundingBox).applyMatrix4(mesh.matrixWorld);
						if (this._worldBox.containsPoint(origin)) {
							candidates.push({ mesh, tSq: 0 });
						} else if (this._raycaster.ray.intersectBox(this._worldBox, this._boxHit)) {
							const tSq = origin.distanceToSquared(this._boxHit);
							if (tSq <= maxDistSq) candidates.push({ mesh, tSq });
						}
					} else {
						candidates.push({ mesh, tSq: 0 });
					}
				}
			}
			const children = obj.children;
			for (let i = 0; i < children.length; i++) collect(children[i]);
		};
		collect(scene);
		if (candidates.length === 0) return null;

		candidates.sort((a, b) => a.tSq - b.tSq);
		let bestHit: THREE.Intersection | null = null;
		let bestDist = maxDist;
		for (let i = 0; i < candidates.length; i++) {
			const cand = candidates[i];
			if (cand.tSq >= bestDist * bestDist) break;
			this._raycaster.far = bestDist;
			const hits = this._raycaster.intersectObject(cand.mesh, false);
			if (hits.length > 0 && hits[0].distance < bestDist) {
				bestHit = hits[0];
				bestDist = hits[0].distance;
			}
		}
		candidates.length = 0;
		if (!bestHit) return null;

		const hit = bestHit;
		const mesh = hit.object as THREE.Mesh;
		// 元数据写在合并期：块 mesh 由 renderer-main 的 optimizeScene 新建、不带 name/userData，
		// 真正被指到的来源几何（名 + collectMetadata 的分类元数据）按 `faceIndex` 存在几何上。
		// 未被合并的 mesh（多材质烘焙保留、或分块开关关闭）没有这张表，退回读 mesh 自身。
		const originalFace = resolveOriginalFaceIndex(mesh, hit.faceIndex);
		const source = lookupMergeSource(mesh.geometry, originalFace);
		const meta = (source?.vbsp ?? mesh.userData?.vbsp) as
			| {
					isTools?: boolean;
					isNodraw?: boolean;
					hasTexture?: boolean;
					isWater?: boolean;
					isTrans?: boolean;
					isLightEmissive?: boolean;
					textureName?: string;
					materialName?: string;
			  }
			| undefined;

		return {
			type: 'mesh',
			distance: hit.distance,
			point: [hit.point.x, hit.point.y, hit.point.z],
			normal: hit.face
				? [hit.face.normal.x, hit.face.normal.y, hit.face.normal.z]
				: null,
			planeDist: null,
			brushIndex: -1,
			// 名字优先级：命中的来源几何名 → mesh 自身名 → 兜底串
			meshName: source?.meshName || mesh.name || '(unnamed mesh)',
			bspFace: source?.faceIndex ?? null,
			sourceTri:
				source && originalFace != null
					? Math.floor((originalFace * 3 - source.start) / 3)
					: -1,
			materialName: meta?.materialName ?? '',
			textureName: meta?.textureName ?? '',
			// 六项分类标记缺一即按 false 填；meta 整体缺失时 meshMeta 写 undefined
			meshMeta: meta
				? {
						isTools: meta.isTools ?? false,
						isNodraw: meta.isNodraw ?? false,
						hasTexture: meta.hasTexture ?? false,
						isWater: meta.isWater ?? false,
						isTrans: meta.isTrans ?? false,
						isLightEmissive: meta.isLightEmissive ?? false,
					}
				: undefined,
		};
	}

	/** brush 段：ray-AABB 粗筛 + ray-convex-polyhedron 精交。 */
	private castBrush(
		brush: Brush,
		brushIndex: number,
		brushType: 'solid' | 'ladder',
		origin: THREE.Vector3,
		dir: THREE.Vector3,
		maxDist: number,
	): PlaneInfo | null {
		// 粗筛：AABB 未命中，或入口参数已越过当前距离上界（标量无分配）
		if (Number.isNaN(rayAabbTmin(origin, dir, brush.min, brush.max, maxDist))) return null;

		// 精交：两个参数 + 进入面信息各自跟踪（法线/距离留给返回的 PlaneInfo）
		let tEnter = -Infinity;
		let tExit = +Infinity;
		let enterNormalX = 0;
		let enterNormalY = 0;
		let enterNormalZ = 0;
		let enterDist = 0;
		let exitNormalX = 0;
		let exitNormalY = 0;
		let exitNormalZ = 0;
		let exitDist = 0;

		for (const plane of brush.planes) {
			const n = plane.normal;
			const denom = n.x * dir.x + n.y * dir.y + n.z * dir.z;
			const distToOrigin =
				n.x * origin.x + n.y * origin.y + n.z * origin.z;
			const t = (plane.dist - distToOrigin) / denom;

			if (denom < -EPS) {
				// 朝平面内侧：候选进入面（取最大 t）
				if (t > tEnter) {
					tEnter = t;
					enterNormalX = n.x;
					enterNormalY = n.y;
					enterNormalZ = n.z;
					enterDist = plane.dist;
				}
			} else if (denom > EPS) {
				// 朝平面外侧：候选离开面（取最小 t，同时记下该平面数据供"起点在内"时返回）
				if (t < tExit) {
					tExit = t;
					exitNormalX = n.x;
					exitNormalY = n.y;
					exitNormalZ = n.z;
					exitDist = plane.dist;
				}
			} else {
				// 与该平面平行：origin 在外侧 ⇒ 整条射线都在 brush 外
				if (distToOrigin > plane.dist + EPS) {
					return null;
				}
			}
		}

		// 拒绝：进入晚于离开（未穿过），或出口在相机背后（tExit 为负）
		if (tEnter > tExit || tExit < 0) return null;

		// 命中面：入口面（起点在 brush 外）或出口面（起点在 brush 内）
		let t: number;
		let hitNormalX: number;
		let hitNormalY: number;
		let hitNormalZ: number;
		let planeDist: number;
		if (tEnter > 0) {
			t = tEnter;
			hitNormalX = enterNormalX;
			hitNormalY = enterNormalY;
			hitNormalZ = enterNormalZ;
			planeDist = enterDist;
		} else {
			t = tExit;
			// 出口面：法线与 plane.dist 一起取反，保持 n·point = planeDist 且朝向射线来向
			hitNormalX = -exitNormalX;
			hitNormalY = -exitNormalY;
			hitNormalZ = -exitNormalZ;
			planeDist = -exitDist;
		}
		if (t > maxDist) return null;

		this._hitPoint.set(
			origin.x + dir.x * t,
			origin.y + dir.y * t,
			origin.z + dir.z * t,
		);

		return {
			type: brushType,
			normal: [hitNormalX, hitNormalY, hitNormalZ],
			planeDist,
			distance: t,
			point: [this._hitPoint.x, this._hitPoint.y, this._hitPoint.z],
			brushIndex,
		};
	}

	/** trigger 段：ray-AABB（slab 法）求入口/出口参数，并记下取得 `tmin` 的轴与方向符号，用来拼出入口面法线。 */
	private castTriggerAABB(
		trigger: TeleportTrigger,
		triggerIndex: number,
		origin: THREE.Vector3,
		dir: THREE.Vector3,
		maxDist: number,
	): PlaneInfo | null {
		const mins = trigger.mins!;
		const maxs = trigger.maxs!;

		// slab 法求交，同时记录取到 tmin 的轴与符号（拼入口面法线用）；标量展开避免每帧分配数组
		let tmin = -Infinity;
		let tmax = +Infinity;
		let enterAxis = -1; // 0=x, 1=y, 2=z；三轴全平行时保持 -1
		let enterSign = 0; // 与 enterAxis 配套：+1 朝 +轴，-1 朝 -轴

		for (let i = 0; i < 3; i++) {
			const oi = i === 0 ? origin.x : i === 1 ? origin.y : origin.z;
			const di = i === 0 ? dir.x : i === 1 ? dir.y : dir.z;
			const mni = i === 0 ? mins.x : i === 1 ? mins.y : mins.z;
			const mxi = i === 0 ? maxs.x : i === 1 ? maxs.y : maxs.z;
			if (Math.abs(di) < 1e-8) {
				// 该轴平行：origin 必须落在这一对 slab 之间
				if (oi < mni || oi > mxi) return null;
			} else {
				let t1 = (mni - oi) / di;
				let t2 = (mxi - oi) / di;
				let sign1 = -1; // 与 t1（mins 面）配套：法线朝 -轴
				let sign2 = +1; // 与 t2（maxs 面）配套：法线朝 +轴
				if (t1 > t2) {
					const tmp = t1;
					t1 = t2;
					t2 = tmp;
					const ts = sign1;
					sign1 = sign2;
					sign2 = ts;
				}
				if (t1 > tmin) {
					tmin = t1;
					enterAxis = i;
					enterSign = sign1;
				}
				if (t2 < tmax) {
					tmax = t2;
				}
				if (tmin > tmax) return null;
			}
		}

		if (tmin > maxDist) return null;
		// tmin 非正表示起点在盒内：改用 tmax（出口）作命中距离
		const t = tmin > 0 ? tmin : tmax;
		if (t < 0 || t > maxDist) return null;

		// 入口面法线：只有 enterAxis 一个分量非零
		const normal: [number, number, number] = [0, 0, 0];
		if (enterAxis >= 0) {
			normal[enterAxis] = enterSign * (tmin > 0 ? 1 : -1);
		}

		this._hitPoint.set(
			origin.x + dir.x * t,
			origin.y + dir.y * t,
			origin.z + dir.z * t,
		);

		// planeDist 按定义取 dot(normal, 命中点)；法线为零向量时结果为 0
		const planeDist =
			normal[0] * this._hitPoint.x +
			normal[1] * this._hitPoint.y +
			normal[2] * this._hitPoint.z;

		return {
			type: 'trigger',
			normal,
			planeDist,
			distance: t,
			point: [this._hitPoint.x, this._hitPoint.y, this._hitPoint.z],
			brushIndex: triggerIndex,
			// 五项触发器信息原样透传（缺省由 worker-types 的 PlaneInfo 标注）
			triggerTarget: trigger.target,
			triggerDestIdx: trigger.destIndex,
			triggerClassname: trigger.classname,
			triggerSpawnflags: trigger.spawnflags,
			triggerStartDisabled: trigger.startDisabled,
		};
	}
}

// 射线求交辅助（与类实例无关的纯函数）

/** ray-AABB 求交（slab 法，无堆分配），返回 `tmin`（命中且 `tmin <= maxDist`）或 `NaN`（未命中/超距）。 */
function rayAabbTmin(
	origin: THREE.Vector3,
	dir: THREE.Vector3,
	min: { x: number; y: number; z: number },
	max: { x: number; y: number; z: number },
	maxDist: number,
): number {
	let tmin = -Infinity;
	let tmax = +Infinity;

	// X 轴
	if (Math.abs(dir.x) < 1e-8) {
		if (origin.x < min.x || origin.x > max.x) return Number.NaN;
	} else {
		const inv = 1 / dir.x;
		let t1 = (min.x - origin.x) * inv;
		let t2 = (max.x - origin.x) * inv;
		if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
		if (t1 > tmin) tmin = t1;
		if (t2 < tmax) tmax = t2;
		if (tmin > tmax) return Number.NaN;
	}

	// Y 轴
	if (Math.abs(dir.y) < 1e-8) {
		if (origin.y < min.y || origin.y > max.y) return Number.NaN;
	} else {
		const inv = 1 / dir.y;
		let t1 = (min.y - origin.y) * inv;
		let t2 = (max.y - origin.y) * inv;
		if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
		if (t1 > tmin) tmin = t1;
		if (t2 < tmax) tmax = t2;
		if (tmin > tmax) return Number.NaN;
	}

	// Z 轴
	if (Math.abs(dir.z) < 1e-8) {
		if (origin.z < min.z || origin.z > max.z) return Number.NaN;
	} else {
		const inv = 1 / dir.z;
		let t1 = (min.z - origin.z) * inv;
		let t2 = (max.z - origin.z) * inv;
		if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
		if (t1 > tmin) tmin = t1;
		if (t2 < tmax) tmax = t2;
		if (tmin > tmax) return Number.NaN;
	}

	return tmin <= maxDist ? tmin : Number.NaN;
}
