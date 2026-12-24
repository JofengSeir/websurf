/** 3D 天空盒（起源「微缩景观」）：地图自带的天空区图元 + 一台随玩家 1/scale 移动的第二相机；`sky_camera` 实体解析与参数类型在 ts-shared/world/sky-camera.ts，经本模块保留原导出路径。 */
import * as THREE from 'three';
import type { SkyCameraParams } from '../../ts-shared/world/sky-camera.js';

export { skyCameraFromEntities } from '../../ts-shared/world/sky-camera.js';
export type { SkyCameraParams, SkyFogParams } from '../../ts-shared/world/sky-camera.js';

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
