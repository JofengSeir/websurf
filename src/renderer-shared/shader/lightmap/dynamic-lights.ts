import * as THREE from 'three';
import { syncTslDLights, syncTslSpotLights, syncTslSpotScale } from '../../tsl/shared-uniforms.js';

// spot 光源（起源 `point_spotlight` / `light_spot`）的有界直接光烘焙 lightmap 只含静态灯的贡献；`point_spotlight` 由引擎运行时生成，烘焙里没有。
const SPOT_MAX = 8;
/** 运行期动态点光源上限（覆盖 `point_spotlight` 命中点光斑与 `light_dynamic` 实体）。 */
const DLIGHT_MAX = 8;

const spotUniforms = {
	vbspSpotCount: { value: 0 },
	vbspSpotPos: { value: Array.from({ length: SPOT_MAX }, () => new THREE.Vector3()) },
	vbspSpotDir: { value: Array.from({ length: SPOT_MAX }, () => new THREE.Vector3(0, -1, 0)) },
	vbspSpotColor: { value: Array.from({ length: SPOT_MAX }, () => new THREE.Color(0, 0, 0)) },
	vbspSpotRange: { value: new Float32Array(SPOT_MAX) },
	vbspSpotCosOuter: { value: new Float32Array(SPOT_MAX) },
	vbspSpotCosInner: { value: new Float32Array(SPOT_MAX) },
	vbspSpotScale: { value: 0.0010 },
	vbspDLightCount: { value: 0 },
	vbspDLightPos: { value: Array.from({ length: DLIGHT_MAX }, () => new THREE.Vector3()) },
	vbspDLightColor: { value: Array.from({ length: DLIGHT_MAX }, () => new THREE.Color(0, 0, 0)) },
	vbspDLightRange: { value: new Float32Array(DLIGHT_MAX) },
	// dlight 强度倍率。
	vbspDLightScale: { value: 0.18 },
};

/** 诊断用：直接改 spot 直接光的全局强度（0 = 关闭）。供页面里做「开灯 / 关灯」的 A/B 截图，不参与正式逻辑。 */
export function setSpotScale(v: number): void {
	spotUniforms.vbspSpotScale.value = v;
	syncTslSpotScale(v);
}
if (typeof window !== 'undefined') {
	(window as unknown as { __vbspSetSpotScale?: (v: number) => void }).__vbspSetSpotScale = setSpotScale;
}

/** 供渲染端每帧/每次可见性更新时调用：填入离相机最近的 spot。 */
export interface SpotLightInput {
	position: [number, number, number];
	direction: [number, number, number];
	color: [number, number, number];
	intensity: number;
	range: number;
	cosOuter: number;
	cosInner: number;
}

export function setSpotLights(list: SpotLightInput[]): void {
	const n = Math.min(SPOT_MAX, list.length);
	for (let i = 0; i < n; i++) {
		const s = list[i];
		spotUniforms.vbspSpotPos.value[i].set(s.position[0], s.position[1], s.position[2]);
		spotUniforms.vbspSpotDir.value[i].set(s.direction[0], s.direction[1], s.direction[2]);
		// 颜色 × 亮度：导出侧 intensity = brightness × 5（来源 `_light` 第 4 个数）。
		spotUniforms.vbspSpotColor.value[i].setRGB(
			s.color[0] * s.intensity,
			s.color[1] * s.intensity,
			s.color[2] * s.intensity,
		);
		spotUniforms.vbspSpotRange.value[i] = s.range;
		spotUniforms.vbspSpotCosOuter.value[i] = s.cosOuter;
		spotUniforms.vbspSpotCosInner.value[i] = s.cosInner;
	}
	spotUniforms.vbspSpotCount.value = n;
	syncTslSpotLights(list);
}

/** 供渲染端：填入 `point_spotlight` 命中点的 dlight（宽而软的光斑）。 */
export interface DLightInput {
	position: [number, number, number];
	color: [number, number, number];
	range: number;
}

export function setDLights(list: DLightInput[]): void {
	const n = Math.min(DLIGHT_MAX, list.length);
	for (let i = 0; i < n; i++) {
		const d = list[i];
		spotUniforms.vbspDLightPos.value[i].set(d.position[0], d.position[1], d.position[2]);
		spotUniforms.vbspDLightColor.value[i].setRGB(d.color[0], d.color[1], d.color[2]);
		spotUniforms.vbspDLightRange.value[i] = d.range;
	}
	spotUniforms.vbspDLightCount.value = n;
	syncTslDLights(list);
}

export {
  SPOT_MAX, DLIGHT_MAX, spotUniforms,
}
