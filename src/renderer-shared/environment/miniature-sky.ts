/** 3D 天空盒（起源「微缩景观」）：地图自带的天空区图元 + 一台随玩家 1/scale 移动的第二相机。 */
import * as THREE from 'three';

/** `sky_camera` 自己的天空盒雾（引擎 `CSkyboxView::Enable3dSkyboxFog` 的取值来源）。 */
export interface SkyFogParams {
	enable: boolean;
	color: number;
	start: number;
	end: number;
	/** 天空盒雾密度上限（`sky_camera` 的 `fogmaxdensity`，0..1；缺省 1 = 不加限）。 */
	maxDensity?: number;
}

/** `sky_camera` 换算出的参数（origin 已按导出轴约定转成 Three 坐标）。 */
export interface SkyCameraParams {
	origin: [number, number, number];
	scale: number;
	/** 天空盒雾；缺键或 `fogenable` 为假时天空遍不吃雾。 */
	fog?: SkyFogParams | null;
}

/** 从 `sky_camera` 键值取天空盒雾；`fogenable` 缺省即未启用（与引擎的 bool 键值缺省一致）。 */
function skyFogFromProps(props: Record<string, string> | undefined): SkyFogParams | null {
	if (!props) return null;
	const rgb = (props.fogcolor ?? '').trim().split(/\s+/).map(Number);
	const color =
		rgb.length >= 3 && rgb.every((v) => Number.isFinite(v))
			? ((rgb[0] & 0xff) << 16) | ((rgb[1] & 0xff) << 8) | (rgb[2] & 0xff)
			: 0xffffff;
	const start = Number.parseFloat(props.fogstart ?? '0');
	const end = Number.parseFloat(props.fogend ?? '0');
	const md = Number.parseFloat(props.fogmaxdensity ?? '1');
	const maxDensity = Number.isFinite(md) && md > 0 ? Math.min(1, md) : 1;
	return {
		enable: /^1$/.test((props.fogenable ?? '').trim()),
		color,
		start: Number.isFinite(start) ? start : 0,
		end: Number.isFinite(end) ? end : 0,
		maxDensity,
	};
}

/** 从 `parse_entities` 的 JSON 取 `sky_camera`；无该实体或 origin/scale 非法返回 null。 */
export function skyCameraFromEntities(entitiesJson: string): SkyCameraParams | null {
	try {
		const parsed: unknown = JSON.parse(entitiesJson);
		const list = (Array.isArray(parsed) ? parsed : ((parsed as { entities?: unknown[] }).entities ?? [])) as Array<{
			classname?: string;
			props?: Record<string, string>;
		}>;
		for (const e of list) {
			if (e?.classname !== 'sky_camera') continue;
			const o = (e.props?.origin ?? '').trim().split(/\s+/).map(Number);
			if (o.length < 3 || o.some((v) => !Number.isFinite(v))) continue;
			const s = Number.parseFloat(e.props?.scale ?? '16');
			return {
				origin: [o[1], o[2], o[0]],
				scale: Number.isFinite(s) && s > 0 ? s : 16,
				fog: skyFogFromProps(e.props),
			};
		}
	} catch {
		// 非法 JSON 只说明没有天空盒，不影响地图渲染
	}
	return null;
}
/** 天空层：3D 天空盒图元只挂这一层——主相机看不到它，天空相机只看它。 */
export const SKY_LAYER = 1;

/** 建天空相机：投影每帧由 `syncSkyCamera` 从主相机抄，这里只定层与名字。 */
export function createSkyCamera(): THREE.PerspectiveCamera {
	const cam = new THREE.PerspectiveCamera();
	cam.name = 'SkyCamera';
	cam.layers.set(SKY_LAYER);
	return cam;
}

/** 每帧同步天空相机（起源 `CSkyboxView::DrawInternal` 的位姿算法）。 */
export function syncSkyCamera(sky: THREE.PerspectiveCamera, main: THREE.PerspectiveCamera, params: SkyCameraParams): void {
	sky.fov = main.fov;
	sky.aspect = main.aspect;
	sky.near = main.near;
	sky.far = main.far;
	sky.zoom = main.zoom;
	sky.updateProjectionMatrix();
	const s = params.scale;
	sky.position.set(
		params.origin[0] + main.position.x / s,
		params.origin[1] + main.position.y / s,
		params.origin[2] + main.position.z / s,
	);
	sky.quaternion.copy(main.quaternion);
	sky.updateMatrixWorld(true);
}

/** 把天空区图元摘进天空层（起源 3D 天空盒的几何侧）：起源的天空区图元不参与主视图，由天空相机单独渲染。 */
export function extractSkyArea(mapRoot: THREE.Object3D, isSkyMesh: (mesh: THREE.Mesh) => boolean): THREE.Group | null {
	mapRoot.updateMatrixWorld(true);
	const picked: THREE.Mesh[] = [];
	mapRoot.traverse((o) => {
		const m = o as THREE.Mesh;
		if (m.isMesh && m.geometry && isSkyMesh(m)) picked.push(m);
	});
	if (picked.length === 0) return null;
	const group = new THREE.Group();
	group.name = 'MiniatureSky';
	group.userData.isMiniatureSky = true;
	group.updateMatrixWorld(true);
	for (const mesh of picked) {
		group.attach(mesh);
		mesh.layers.set(SKY_LAYER);
	}
	return group;
}
