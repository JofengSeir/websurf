/** `KHR_lights_punctual` 里 spot 光源的可见光柱 + 灯头光晕 + 运行期父级跟随。 */
import * as THREE from 'three';
import {
	sourceAnglesDeg, sourceAnglesToWorldQuat, sourceToWorldTyped, sourceVec3, worldQuatRotate,
	type WorldEulerRad, type WorldOffset,
} from '../../ts-shared/coords.js';
import type { EntityBlockRecords } from '../effects/entity-blocks.js';

export interface PunctualSpot {
	position: [number, number, number];
	/** 单位向量，指向光线前进方向（glTF 坐标）。 */
	direction: [number, number, number];
	color: [number, number, number];
	intensity: number;
	range: number;
	innerConeAngle: number;
	outerConeAngle: number;
	/** 起源 `point_spotlight` 的 `spotlightwidth`（HU）；其余 spot 为 null。 */
	beamWidth: number | null;
	/** 起源 `point_spotlight` 的 `spotlightlength`（HU）；其余 spot 为 null。 */
	beamLength: number | null;
	/** BSP 实体枚举下标；缺失时为 null。 */
	entityIndex: number | null;
	/** 父实体 targetname（如车载旋转/平移动台）；缺失时为 null。 */
	parentName: string | null;
	/** `point_spotlight` spawnflags（bit0=Start On, bit1=No Dynamic Light）；缺失时为 null。 */
	spawnFlags: number | null;
}

const MAX_BEAM_WIDTH = 102.3;
/** 3D 体积丁达尔圆台径向与轴向分段数。 */
const BEAM_RADIAL_SEGMENTS = 48;
const BEAM_AXIAL_SEGMENTS = 12;
/** 3D 体积丁达尔圆台单壁基准亮度（轻薄通透大气雾感，避免遮挡背景文字与墙面）。 */
const BEAM_PEAK = 0.15;
/** 每根静态体积光柱内部散布的受光浮尘粒子数。 */
const MOTES_PER_BEAM = 44;

/** 从 GLB 的 `KHR_lights_punctual` 扩展里取出 spot 光源数据。 */
export function collectPunctualSpots(json: unknown): PunctualSpot[] {
	const root = json as {
		extensions?: { KHR_lights_punctual?: { lights?: unknown[] } };
		nodes?: { extensions?: { KHR_lights_punctual?: { light?: number } }; translation?: number[] }[];
	};
	const lights = root?.extensions?.KHR_lights_punctual?.lights;
	if (!Array.isArray(lights)) return [];

	const nodeByLight = new Map<number, { translation?: number[] }>();
	for (const node of root?.nodes ?? []) {
		const idx = node?.extensions?.KHR_lights_punctual?.light;
		if (typeof idx === 'number') nodeByLight.set(idx, node);
	}
	// 诊断：记录 GLB 里的光源总数/类型分布，便于在页面上核对导出是否生效。
	(globalThis as unknown as { __vbspGltfLightStats?: unknown }).__vbspGltfLightStats = {
		total: lights.length,
		types: lights.reduce<Record<string, number>>((acc, l) => {
			const t = String((l as { type?: string })?.type ?? '?');
			acc[t] = (acc[t] ?? 0) + 1;
			return acc;
		}, {}),
		hasBeamFields: lights.filter((l) => typeof (l as { vbspSpotlightWidth?: unknown })?.vbspSpotlightWidth === 'number').length,
	};

	const out: PunctualSpot[] = [];
	for (let i = 0; i < lights.length; i++) {
		const raw = lights[i] as Record<string, unknown> | null;
		if (!raw || raw.type !== 'spot') continue;
		const node = nodeByLight.get(i);
		const t = node?.translation;
		const position: [number, number, number] =
			Array.isArray(t) && t.length === 3
				? [Number(t[0]) || 0, Number(t[1]) || 0, Number(t[2]) || 0]
				: [0, 0, 0];
		const dRaw = raw.direction as number[] | undefined;
		const direction: [number, number, number] =
			Array.isArray(dRaw) && dRaw.length === 3 ? [Number(dRaw[0]), Number(dRaw[1]), Number(dRaw[2])] : [0, -1, 0];
		const dLen = Math.hypot(direction[0], direction[1], direction[2]) || 1;
		const dir: [number, number, number] = [direction[0] / dLen, direction[1] / dLen, direction[2] / dLen];

		const colorRaw = (raw.color as number[] | undefined) ?? [1, 1, 1];
		const spot = (raw.spot as { innerConeAngle?: number; outerConeAngle?: number } | undefined) ?? {};
		out.push({
			position,
			direction: dir,
			color: [Number(colorRaw[0]) || 0, Number(colorRaw[1]) || 0, Number(colorRaw[2]) || 0],
			intensity: Number(raw.intensity) || 1,
			range: Number(raw.range) || 500,
			innerConeAngle: Number(spot.innerConeAngle) || 0,
			outerConeAngle: Number(spot.outerConeAngle) || Math.PI / 4,
			beamWidth: typeof raw.vbspSpotlightWidth === 'number' ? raw.vbspSpotlightWidth : null,
			beamLength: typeof raw.vbspSpotlightLength === 'number' ? raw.vbspSpotlightLength : null,
			entityIndex: typeof raw.vbspEntityIndex === 'number' ? raw.vbspEntityIndex : null,
			parentName: typeof raw.vbspParentName === 'string' && raw.vbspParentName !== '' ? raw.vbspParentName : null,
			spawnFlags: typeof raw.vbspSpawnFlags === 'number' ? raw.vbspSpawnFlags : null,
		});
	}
	return out;
}

/** 真 3D 体积光柱顶点：传出世界位置、圆台法线与沿光轴进度。 */
const BEAM_VERT = `
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vAlong;
void main() {
	vAlong = uv.y;
	vec4 world = modelMatrix * vec4(position, 1.0);
	vWorldPos = world.xyz;
	vWorldNormal = normalize(mat3(modelMatrix) * normal);
	gl_Position = projectionMatrix * viewMatrix * world;
}
`;

/** 轻薄通透的 3D 体积光柱片元：宽柔径向消融 + 严格归零的轴向衰减 + 逆光米氏散射 + 正对光轴渐隐。 */
const BEAM_FRAG = `
uniform vec3 uColor;
uniform vec3 uSpotDir;
uniform float uPeak;
uniform float uTime;
uniform float uSeed;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vAlong;
void main() {
	vec3 toCam = cameraPosition - vWorldPos;
	float camDist = max(1.0, length(toCam));
	vec3 viewDir = toCam / camDist;
	// 宽柔径向消融：切线边缘平缓归零，消除硬边纸筒轮廓。
	float ndv = abs(dot(normalize(vWorldNormal), viewDir));
	float edgeSoft = smoothstep(0.0, 0.36, ndv);
	if (edgeSoft <= 0.001) discard;
	float coreShaft = pow(ndv, 3.8) * 0.68;
	float softMist = pow(ndv, 2.0) * 0.32;
	float profile = (coreShaft + softMist) * edgeSoft;

	// 正对光轴时渐隐锥壁，避免直视光源看到空心圆环。
	float axisAlign = abs(dot(normalize(uSpotDir), viewDir));
	float barrelFade = 1.0 - smoothstep(0.72, 0.96, axisAlign);

	// 面对光源（逆光迎射）时空气悬浮微粒的米氏前向散射增强。
	float fwdScatter = pow(max(0.0, dot(normalize(uSpotDir), viewDir)), 2.2);
	float mieBoost = 1.0 + fwdScatter * 0.65;

	// 极细腻连续的 3D 空气薄雾流动。
	float drift = uTime * 0.16;
	float hazeA = sin(vWorldPos.x * 0.015 + vWorldPos.z * 0.013 + vWorldPos.y * 0.011 - drift + uSeed * 6.2831);
	float hazeB = cos(vWorldPos.z * 0.021 - vWorldPos.x * 0.018 + vWorldPos.y * 0.009 + drift * 0.7);
	float airMist = 0.92 + 0.08 * (hazeA * hazeB);

	// 灯口柔和渐入 + 末端严格归零的指数衰减，消除末端圆环光圈。
	float mouthRamp = smoothstep(0.0, 0.07, vAlong);
	float endFade = pow(1.0 - smoothstep(0.15, 1.0, vAlong), 2.2);
	float axialFalloff = exp(-vAlong * 1.85) * endFade;
	float nearHotCore = exp(-vAlong * 3.6) * pow(ndv, 2.0);
	float camFade = smoothstep(8.0, 48.0, camDist);

	float a = uPeak * profile * barrelFade * mieBoost * airMist * mouthRamp * axialFalloff * camFade;
	if (a <= 0.001) discard;
	vec3 tint = mix(uColor, vec3(1.0), clamp(nearHotCore * 0.36 + coreShaft * 0.14 + fwdScatter * 0.12, 0.0, 0.48));
	gl_FragColor = vec4(tint * a, 1.0);
}
`;

/** 光柱内部受光悬浮微尘顶点：粒子在光锥体内缓慢漂浮循环，亮度随径向深度与轴向距离自然调制。 */
const MOTES_VERT = `
attribute vec3 aMoteParams;
uniform float uTime;
uniform float uLength;
uniform float uHalfStart;
uniform float uHalfEnd;
varying float vMoteAlpha;
void main() {
	// position.xyz 存放 (径向比例 0..1, 初始方位角 0..2pi, 轴向进度 0..1)
	float radNorm = position.x;
	float angle = position.y + uTime * aMoteParams.x;
	float along = fract(position.z + uTime * aMoteParams.y);
	float y = along * uLength;
	float coneR = mix(uHalfStart, uHalfEnd, along);
	float r = radNorm * coneR * 0.92;
	vec3 localPos = vec3(cos(angle) * r, y, sin(angle) * r);
	vec4 mvPos = modelViewMatrix * vec4(localPos, 1.0);
	float dist = max(12.0, -mvPos.z);
	float radialFade = 1.0 - smoothstep(0.45, 1.0, radNorm);
	float axialFade = smoothstep(0.02, 0.12, along) * (1.0 - smoothstep(0.75, 1.0, along));
	float twinkle = 0.65 + 0.35 * sin(uTime * 1.4 + aMoteParams.z * 6.2831);
	vMoteAlpha = radialFade * axialFade * twinkle * smoothstep(20.0, 70.0, dist) * (1.0 - smoothstep(900.0, 2200.0, dist));
	gl_PointSize = clamp((aMoteParams.z * 2.6 + 1.4) * (220.0 / dist), 1.2, 5.5);
	gl_Position = projectionMatrix * mvPos;
}
`;

/** 受光浮尘片元：柔和圆形光点。 */
const MOTES_FRAG = `
uniform vec3 uColor;
uniform float uGain;
varying float vMoteAlpha;
void main() {
	vec2 p = gl_PointCoord * 2.0 - 1.0;
	float r2 = dot(p, p);
	if (r2 >= 1.0) discard;
	float dotGlow = exp(-r2 * 6.5) * (1.0 - r2);
	float a = dotGlow * vMoteAlpha * uGain;
	if (a <= 0.004) discard;
	vec3 col = mix(uColor, vec3(1.0), 0.42) * a;
	gl_FragColor = vec4(col, a);
}
`;

/** 物理光学灯头眩光顶点：侧看克制紧凑，近距离直视光源轴向时自然展开大气光幕与镜头晕（Optical Veiling Glare）。 */
const GLARE_VERT = `
uniform vec3 uSpotDir;
uniform float uAspect;
varying vec2 vUv;
varying float vFacing;
varying float vBulb;
varying float vGlare;
varying float vClose;
varying float vCamFade;
void main() {
	vUv = uv;
	vec4 worldOrigin = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
	vec3 toCam = cameraPosition - worldOrigin.xyz;
	float dist = max(1.0, length(toCam));
	vec3 viewDir = toCam / dist;
	vFacing = dot(normalize(uSpotDir), viewDir);
	vClose = smoothstep(380.0, 40.0, dist);
	vCamFade = smoothstep(4.0, 18.0, dist);
	vec4 clip = projectionMatrix * viewMatrix * worldOrigin;
	if (clip.w <= 0.1) {
		vBulb = 0.0;
		vGlare = 0.0;
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	vec2 ndc = clip.xy / clip.w;
	float aimFactor = exp(-dot(ndc, ndc) * 1.45);
	float fwd = max(0.0, vFacing);
	vBulb = pow(fwd, 1.35);
	vGlare = pow(fwd, 2.4) * (0.30 + 0.70 * aimFactor);
	// 放大广告牌包络，为宽域米氏大气光幕留足归零空间，避免边缘被裁出可见光圈。
	float distScale = clamp(240.0 / (dist + 180.0), 0.10, 0.72);
	float scale = mix(0.24 * distScale, 0.50 * distScale + 0.08 * vClose, vGlare);
	vec2 halfExt = vec2(scale / max(0.5, uAspect), scale);
	gl_Position = vec4(ndc + position.xy * 2.0 * halfExt, 0.0, 1.0);
}
`;

/** 物理光学灯头眩光片元：HDR 白炽热核（自然驱动全场景 3 级 HDR 泛光）+ 米氏大气光幕 + 直视克制镜头衍射晕环。 */
const GLARE_FRAG = `
uniform vec3 uColor;
uniform float uGain;
uniform float uVis;
uniform float uSeed;
varying vec2 vUv;
varying float vFacing;
varying float vBulb;
varying float vGlare;
varying float vClose;
varying float vCamFade;
void main() {
	if (uVis <= 0.002) discard;
	vec2 p = vUv * 2.0 - 1.0;
	float r2 = dot(p, p);
	if (r2 >= 1.0) discard;
	float r = sqrt(r2);
	float edge = 1.0 - r2;
	float edge2 = edge * edge;

	// 近距离正视光源的光学增益（侧看时自动回落，不干扰正常环境）
	float directDazzle = vGlare * (0.40 + 0.65 * vClose);

	// 三层平滑指数米氏散射核：在 r -> 1 处 C2 光滑归零，消除硬边光圈。
	float core = exp(-r * 16.0) * (0.65 + 0.75 * vBulb + 0.40 * directDazzle);
	float midHalo = exp(-r * 5.2) * (0.28 + 0.28 * vBulb + 0.18 * directDazzle) * edge;
	float mieVeil = exp(-r * 2.1) * (0.14 + 0.22 * directDazzle) * edge2 * edge;

	float sideBase = mix(0.32, 0.78, smoothstep(-0.35, 0.35, vFacing));
	float mainIntensity = core * (0.50 + 0.50 * sideBase) + midHalo * (0.45 + 0.55 * sideBase) + mieVeil;
	vec3 coreTint = mix(uColor, vec3(1.0), clamp(core * 0.72, 0.0, 0.85));
	vec3 col = min(coreTint * mainIntensity * uGain * vCamFade * uVis, vec3(2.8));
	if (max(col.r, max(col.g, col.b)) <= 0.002) discard;
	gl_FragColor = vec4(col, 1.0);
}
`;

export interface SpotDLightEntry {
	position: [number, number, number];
	color: [number, number, number];
	range: number;
}

interface RigEntry {
	spot: PunctualSpot;
	dlight: SpotDLightEntry | null;
	beam: THREE.Mesh;
	glare: THREE.Mesh;
	baseOrigin: THREE.Vector3;
	baseDir: THREE.Vector3;
	length: number;
	headLight: SpotDLightEntry | null;
	offset: WorldOffset | null;
	rotation: WorldEulerRad | null;
	cloned: boolean;
	baseVisible: boolean;
	cluster: number;
	visTarget: number;
	visCurrent: number;
	lastCheckAt: number;
}

function parseOriginTuple(raw: unknown): THREE.Vector3 {
	if (typeof raw !== 'string') return new THREE.Vector3();
	const p = raw.trim().split(/\s+/).map(Number);
	if (p.length < 3 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
		return new THREE.Vector3();
	}
	return new THREE.Vector3(...sourceToWorldTyped(sourceVec3(p[0], p[1], p[2])));
}

/** 实体层已合成全部父级变换。渲染按自身编号接收绝对偏移和总旋转。 */
export class SpotBeamRig {
	private readonly entries: RigEntry[] = [];
	private readonly byEntity = new Map<number, RigEntry>();
	constructor(private readonly group: THREE.Group) {}
	private readonly tmpPos = new THREE.Vector3();
	private readonly tmpDir = new THREE.Vector3();
	private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'XYZ');
	private readonly tmpQuat = new THREE.Quaternion();
	private readonly upAxis = new THREE.Vector3(0, 1, 0);
	private readonly camForward = new THREE.Vector3();
	private readonly tmpTarget = new THREE.Vector3();
	private cursor = 0;
	private lastOcclAt = 0;

	/** @internal 装配期登记一条射灯实例。 */
	addEntry(entry: RigEntry): void {
		this.group.add(entry.beam, entry.glare);
		this.entries.push(entry);
		if (entry.spot.entityIndex !== null) this.byEntity.set(entry.spot.entityIndex, entry);
	}

	/** 切灯或增删实例时更新候选集，关灯不占用最近光源名额。 */
	refreshLights(): void {
		const spots: PunctualSpot[] = [];
		const dlights: SpotDLightEntry[] = [];
		for (const entry of this.entries) {
			if (!entry.baseVisible) continue;
			spots.push(entry.spot);
			if (entry.dlight) dlights.push(entry.dlight);
			if (entry.headLight) dlights.push(entry.headLight);
		}
		this.group.userData.spots = spots;
		this.group.userData.dlights = dlights;
	}

	allSpots(): PunctualSpot[] {
		return this.entries.map(entry => entry.spot);
	}

	cloneEntity(src: number, dst: number, offset: WorldOffset, rotation?: WorldEulerRad): boolean {
		const source = this.byEntity.get(src);
		if (!source || this.byEntity.has(dst)) return false;
		// 不复用母版出生位置的墙面截断，也不继承模板隐藏状态。
		const origin = source.baseOrigin.clone().add(new THREE.Vector3(...offset));
		const entry = createSpotEntry({
			...source.spot, entityIndex: dst, position: origin.toArray(), direction: source.baseDir.toArray(),
		}, null, dst);
		entry.cloned = true;
		entry.rotation = rotation ?? null;
		for (const key of ['beam', 'glare'] as const) {
			const name = key === 'beam' ? 'uPeak' : 'uGain';
			const obj = entry[key];
			(obj.material as THREE.ShaderMaterial).uniforms[name].value =
				(source[key].material as THREE.ShaderMaterial).uniforms[name].value;
		}
		this.addEntry(entry);
		this.recompute(entry);
		this.refreshLights();
		return true;
	}

	removeEntity(index: number): boolean {
		const entry = this.byEntity.get(index);
		if (!entry?.cloned) return false;
		this.byEntity.delete(index);
		this.entries.splice(this.entries.indexOf(entry), 1);
		for (const obj of [entry.beam, entry.glare]) {
			obj.removeFromParent();
			obj.traverse(child => {
				if (child instanceof THREE.Mesh || child instanceof THREE.Points) {
					child.geometry.dispose();
					for (const mat of Array.isArray(child.material) ? child.material : [child.material]) mat.dispose();
				}
			});
		}
		this.refreshLights();
		return true;
	}

	resetRound(): void {
		for (const entry of [...this.entries]) {
			if (entry.cloned) {
				this.removeEntity(entry.spot.entityIndex!);
				continue;
			}
			entry.offset = entry.rotation = null;
			entry.baseVisible = ((entry.spot.spawnFlags ?? 1) & 1) !== 0;
			entry.beam.visible = entry.glare.visible = entry.baseVisible;
			entry.visCurrent = entry.visTarget = entry.baseVisible ? 1 : 0;
			entry.lastCheckAt = 0;
			this.recompute(entry);
		}
		this.refreshLights();
	}

	/** 运行期 `LightOn`/`LightOff`/`TurnOn`/`TurnOff`/`Toggle` 开关 `point_spotlight`。 */
	setEntityVisible(entityIndex: number, visible: boolean): boolean {
		const entry = this.byEntity.get(entityIndex);
		if (!entry) return false;
		if (entry.baseVisible === visible) return true;
		entry.baseVisible = visible;
		entry.beam.visible = entry.glare.visible = visible;
		entry.visTarget = entry.visCurrent = visible ? 1 : 0;
		this.refreshLights();
		return true;
	}

	isEntityVisible(entityIndex: number): boolean | null {
		return this.byEntity.get(entityIndex)?.baseVisible ?? null;
	}

	/** 节流视线遮挡检测（走 Rust WASM 物理空间网格，每帧最多 1 次，冷却 ≥80ms）+ PVS 可见性剔除。 */
	updateOcclusion(
		camera: THREE.Camera,
		physTrace: ((start: THREE.Vector3, end: THREE.Vector3) => number) | null,
		nowMs: number,
		pvs: { isVisible(clusterId: number): boolean; getClusterAt(p: { x: number; y: number; z: number }): number } | null = null,
	): void {
		const dt = this.lastOcclAt > 0 ? Math.min(0.1, (nowMs - this.lastOcclAt) / 1000) : 1 / 60;
		this.lastOcclAt = nowMs;
		const len = this.entries.length;
		if (len === 0) return;

		const aspect = (camera as THREE.PerspectiveCamera).aspect || 16 / 9;
		camera.getWorldPosition(this.tmpPos);
		camera.getWorldDirection(this.camForward);
		let checked = false;
		for (let step = 0; step < len; step++) {
			const idx = (this.cursor + step) % len;
			const entry = this.entries[idx];
			if (!entry.baseVisible || entry.spot.intensity <= 0) {
				entry.beam.visible = false;
				entry.glare.visible = false;
				entry.visTarget = 0;
				entry.visCurrent = 0;
				continue;
			}
			const gp = entry.glare.position;
			if (pvs) {
				let cl = entry.cluster;
				if (cl === -2) {
					cl = pvs.getClusterAt(gp);
					entry.cluster = cl;
				}
				if (cl >= 0 && !pvs.isVisible(cl)) {
					entry.beam.visible = false;
					entry.glare.visible = false;
					entry.visTarget = 0;
					continue;
				}
			}
			const dx = gp.x - this.tmpPos.x;
			const dy = gp.y - this.tmpPos.y;
			const dz = gp.z - this.tmpPos.z;
			const distSq = dx * dx + dy * dy + dz * dz;
			const fwd = dx * this.camForward.x + dy * this.camForward.y + dz * this.camForward.z;
			const sd = entry.spot.direction;
			const ex = gp.x + sd[0] * entry.length - this.tmpPos.x;
			const ey = gp.y + sd[1] * entry.length - this.tmpPos.y;
			const ez = gp.z + sd[2] * entry.length - this.tmpPos.z;
			const fwdEnd = ex * this.camForward.x + ey * this.camForward.y + ez * this.camForward.z;
			const maxBeamRange = 3000 + entry.length;
			const beamDistSq = Math.min(distSq, ex * ex + ey * ey + ez * ez);
			entry.beam.visible = !((fwd <= -32 && fwdEnd <= -32) || beamDistSq > maxBeamRange * maxBeamRange);
			entry.glare.visible = true;
			if (distSq > 3000 * 3000 || fwd <= 0) {
				entry.visTarget = 0;
				continue;
			}
			if (!physTrace) {
				entry.visTarget = 1;
				continue;
			}
			if (!checked && nowMs - entry.lastCheckAt >= 80) {
				entry.lastCheckAt = nowMs;
				checked = true;
				this.cursor = (idx + 1) % len;
				this.tmpTarget.set(gp.x + sd[0] * 4, gp.y + sd[1] * 4, gp.z + sd[2] * 4);
				const frac = physTrace(this.tmpPos, this.tmpTarget);
				entry.visTarget = frac < 0.96 ? 0 : 1;
			}
		}

		const timeSec = nowMs * 0.001;
		const alpha = 1 - Math.exp(-dt * 18.0);
		for (const entry of this.entries) {
			if (entry.beam.visible) {
				const beamMat = entry.beam.material as THREE.ShaderMaterial;
				if (beamMat.uniforms?.uTime) beamMat.uniforms.uTime.value = timeSec;
				const motesMat = entry.beam.userData.motesMat as THREE.ShaderMaterial | undefined;
				if (motesMat?.uniforms?.uTime) motesMat.uniforms.uTime.value = timeSec;
			}
			if (!entry.glare.visible) continue;
			entry.visCurrent += (entry.visTarget - entry.visCurrent) * alpha;
			if (entry.visCurrent <= 0.002) {
				entry.glare.visible = false;
				continue;
			}
			const glareMat = entry.glare.material as THREE.ShaderMaterial;
			if (glareMat.uniforms?.uVis) glareMat.uniforms.uVis.value = entry.visCurrent;
			if (glareMat.uniforms?.uAspect) glareMat.uniforms.uAspect.value = aspect;
		}
	}

	attachEntityHierarchy(entityBlocks: EntityBlockRecords): void {
		for (const entry of this.entries) {
			if (entry.spot.entityIndex !== null) {
				const rec = entityBlocks[entry.spot.entityIndex];
				if (rec) {
					const amtRaw = Number.parseFloat(rec['renderamt'] ?? '');
					const amt = Number.isFinite(amtRaw) ? Math.min(255, Math.max(0, amtRaw)) / 255 : 1;
					const hdrRaw = Number.parseFloat(rec['hdrcolorscale'] ?? rec['HDRColorScale'] ?? '');
					const hdrScale = Number.isFinite(hdrRaw) && hdrRaw > 0 ? Math.min(2.0, Math.max(0.25, hdrRaw)) : 1;
					const vehicleScale = entry.spot.parentName ? 0.55 : 1.0;
					const gain = amt * hdrScale * vehicleScale;
					const beamMat = entry.beam.material as THREE.ShaderMaterial;
					if (beamMat.uniforms?.uPeak) beamMat.uniforms.uPeak.value = BEAM_PEAK * gain;
					const glareMat = entry.glare.material as THREE.ShaderMaterial;
					if (glareMat.uniforms?.uGain) glareMat.uniforms.uGain.value = gain;
				}
			}
		}
	}

	setEntityOffset(entityIndex: number, offset: WorldOffset): void {
		const entry = this.byEntity.get(entityIndex);
		if (!entry) return;
		entry.offset = offset;
		this.recompute(entry);
	}

	setEntityRotation(entityIndex: number, angles: WorldEulerRad): void {
		const entry = this.byEntity.get(entityIndex);
		if (!entry) return;
		entry.rotation = angles;
		this.recompute(entry);
	}

	private recompute(entry: RigEntry): void {
		const pos = this.tmpPos.copy(entry.baseOrigin);
		const dir = this.tmpDir.copy(entry.baseDir);
		const off = entry.offset;
		if (off) pos.set(pos.x + off[0], pos.y + off[1], pos.z + off[2]);
		if (entry.rotation) {
			const [rx, ry, rz] = entry.rotation;
			this.tmpEuler.set(rx, ry, rz, 'XYZ');
			dir.applyQuaternion(this.tmpQuat.setFromEuler(this.tmpEuler)).normalize();
		}
		entry.cluster = -2;
		entry.beam.position.copy(pos);
		entry.beam.quaternion.setFromUnitVectors(this.upAxis, dir);
		entry.beam.updateMatrix();
		entry.beam.updateMatrixWorld(true);
		const beamMat = entry.beam.material as THREE.ShaderMaterial;
		if (beamMat.uniforms?.uSpotDir) {
			(beamMat.uniforms.uSpotDir.value as THREE.Vector3).copy(dir);
		}
		entry.glare.position.copy(pos);
		entry.glare.updateMatrix();
		entry.glare.updateMatrixWorld(true);
		const glareMat = entry.glare.material as THREE.ShaderMaterial;
		if (glareMat.uniforms?.uSpotDir) {
			(glareMat.uniforms.uSpotDir.value as THREE.Vector3).copy(dir);
		}
		entry.spot.position[0] = pos.x;
		entry.spot.position[1] = pos.y;
		entry.spot.position[2] = pos.z;
		entry.spot.direction[0] = dir.x;
		entry.spot.direction[1] = dir.y;
		entry.spot.direction[2] = dir.z;
		if (entry.headLight) {
			entry.headLight.position[0] = pos.x + dir.x * 10;
			entry.headLight.position[1] = pos.y + dir.y * 10 + 4;
			entry.headLight.position[2] = pos.z + dir.z * 10;
		}
		if (entry.dlight) {
			entry.dlight.position[0] = pos.x + dir.x * entry.length;
			entry.dlight.position[1] = pos.y + dir.y * entry.length + 6;
			entry.dlight.position[2] = pos.z + dir.z * entry.length;
		}
	}
}

/** 沿光线找光柱被什么挡住（墙），用来决定末端半宽、长度与 dlight 位置。 */
function traceBeamHit(
	origin: THREE.Vector3,
	dir: THREE.Vector3,
	length: number,
	root: THREE.Object3D | null,
): { length: number; point: THREE.Vector3 } {
	const end = origin.clone().addScaledVector(dir, length);
	if (!root) return { length, point: end };
	const ray = new THREE.Raycaster(origin.clone().addScaledVector(dir, 2), dir.clone(), 0, length + 2);
	const hits = ray.intersectObject(root, true);
	for (const h of hits) {
		if (h.distance > 2) {
			const d = Math.min(length, Math.max(24, h.distance));
			return { length: d, point: origin.clone().addScaledVector(dir, d) };
		}
	}
	return { length, point: end };
}

/** 建「可见光柱 + 灯头光晕」。 */
export function buildSpotBeams(spots: PunctualSpot[], root: THREE.Object3D | null = null): THREE.Group | null {
	if (spots.length === 0) return null;
	const group = new THREE.Group();
	group.name = 'vbspSpotBeams';
	group.renderOrder = 10;

	const rig = new SpotBeamRig(group);
	let count = 0;
	for (const spot of spots) {
		// 静态烘焙 light_spot 不占运行期光源名额。
		if (spot.beamWidth !== null) rig.addEntry(createSpotEntry(spot, root, ++count));
	}
	if (!count) return null;
	rig.refreshLights();
	group.userData.rig = rig;
	return group;
}

function createSpotEntry(s: PunctualSpot, root: THREE.Object3D | null, count: number): RigEntry {
	const up = new THREE.Vector3(0, 1, 0);
	const startsOff = s.spawnFlags !== null && (s.spawnFlags & 1) === 0;
	const noDLight = s.spawnFlags !== null && (s.spawnFlags & 2) !== 0;
	const axis = new THREE.Vector3(s.direction[0], s.direction[1], s.direction[2]).normalize();
	const origin = new THREE.Vector3(s.position[0], s.position[1], s.position[2]);
	const maxLength = Math.max(48, s.beamLength ?? Math.min(s.range, 900));
	// 动态挂接射灯会随载体离开出生房间，不做出生位一次性射线永久截断，由场景深度自然遮挡墙体。
	const hit = s.parentName ? null : traceBeamHit(origin, axis, maxLength, root);
	const length = hit ? hit.length : maxLength;
	const hitPoint = hit ? hit.point : origin.clone().addScaledVector(axis, length);
	const width = Math.min(MAX_BEAM_WIDTH, s.beamWidth as number);
	const isVehicleSpot = s.parentName !== null;
	// 静态路灯/环境光柱：收拢灯口贴合灯头，适当放宽末端包络使软边缘自然消融。
	const halfStart = isVehicleSpot
		? Math.max(1.5, Math.min(4.0, width * 0.08))
		: Math.max(2.0, Math.min(6.0, width * 0.06));
	const halfEnd = isVehicleSpot
		? Math.max(halfStart + 10, (width * 0.45) * (0.35 + 0.65 * (length / maxLength)))
		: Math.max(halfStart + 36, (width * 1.25) * (0.45 + 0.55 * (length / maxLength)));
	const color = new THREE.Color(s.color[0], s.color[1], s.color[2]);
	let dlight: SpotDLightEntry | null = null;
	let headLight: SpotDLightEntry | null = null;
	if (!noDLight) {
		const k = Math.min(1.8, Math.max(0.45, s.intensity / 750)) * (isVehicleSpot ? 0.55 : 1.0);
		dlight = {
			position: [hitPoint.x, hitPoint.y + 6, hitPoint.z],
			color: [s.color[0] * k, s.color[1] * k, s.color[2] * k],
			range: Math.max(56, (isVehicleSpot ? 3.0 : 4.8) * halfEnd),
		};
		// 静态灯具灯口补一圈紧凑的局部溢光池，照亮灯座四周的地面/墙面（避免贴地射灯像悬浮灰点）。
		if (!isVehicleSpot) {
			const mk = k * 0.62;
			headLight = {
				position: [origin.x + axis.x * 10, origin.y + axis.y * 10 + 4, origin.z + axis.z * 10],
				color: [s.color[0] * mk, s.color[1] * mk, s.color[2] * mk],
				range: Math.max(72, halfStart * 5.6),
			};
		}
	}

	// 构建真 3D 开放圆台体积网格（沿本地 +Y，径向 32 × 轴向 10）。
	const vertPositions: number[] = [];
	const vertNormals: number[] = [];
	const vertUvs: number[] = [];
	const vertIndices: number[] = [];
	const slopeY = -(halfEnd - halfStart) / Math.max(1, length);
	const stride = BEAM_RADIAL_SEGMENTS + 1;
	for (let a = 0; a <= BEAM_AXIAL_SEGMENTS; a++) {
		const t = a / BEAM_AXIAL_SEGMENTS;
		const y = t * length;
		const radius = halfStart + (halfEnd - halfStart) * t;
		for (let r = 0; r <= BEAM_RADIAL_SEGMENTS; r++) {
			const u = r / BEAM_RADIAL_SEGMENTS;
			const theta = u * Math.PI * 2;
			const cs = Math.cos(theta);
			const sn = Math.sin(theta);
			vertPositions.push(cs * radius, y, sn * radius);
			const nLen = Math.hypot(cs, slopeY, sn) || 1;
			vertNormals.push(cs / nLen, slopeY / nLen, sn / nLen);
			vertUvs.push(u, t);
		}
		if (a < BEAM_AXIAL_SEGMENTS) {
			const row0 = a * stride;
			const row1 = (a + 1) * stride;
			for (let r = 0; r < BEAM_RADIAL_SEGMENTS; r++) {
				vertIndices.push(row0 + r, row1 + r, row0 + r + 1, row0 + r + 1, row1 + r, row1 + r + 1);
			}
		}
	}
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertPositions, 3));
	geometry.setAttribute('normal', new THREE.Float32BufferAttribute(vertNormals, 3));
	geometry.setAttribute('uv', new THREE.Float32BufferAttribute(vertUvs, 2));
	geometry.setIndex(vertIndices);

	const spotSeed = ((s.entityIndex ?? count) * 1.6180339) % 1.0;
	const material = new THREE.ShaderMaterial({
		uniforms: {
			uColor: { value: color },
			uSpotDir: { value: axis.clone() },
			uPeak: { value: BEAM_PEAK * (isVehicleSpot ? 0.42 : 1.0) },
			uTime: { value: 0 },
			uSeed: { value: spotSeed },
		},
		vertexShader: BEAM_VERT,
		fragmentShader: BEAM_FRAG,
		transparent: true,
		depthWrite: false,
		depthTest: true,
		blending: THREE.AdditiveBlending,
		side: THREE.FrontSide,
		fog: false,
	});

	const beam = new THREE.Mesh(geometry, material);
	beam.position.copy(origin);
	beam.quaternion.setFromUnitVectors(up, axis);
	beam.frustumCulled = false;
	beam.renderOrder = 10;
	beam.visible = !startsOff;

	// 为静态体积光柱挂载内部受光悬浮微尘粒子，增强空气体积感。
	if (!isVehicleSpot) {
		const motePos = new Float32Array(MOTES_PER_BEAM * 3);
		const moteParams = new Float32Array(MOTES_PER_BEAM * 3);
		let seedState = ((s.entityIndex ?? count) + 1) * 2654435761 >>> 0;
		const nextRand = (): number => {
			seedState = (seedState * 1664525 + 1013904223) >>> 0;
			return seedState / 4294967296;
		};
		for (let m = 0; m < MOTES_PER_BEAM; m++) {
			motePos[m * 3] = Math.sqrt(nextRand());
			motePos[m * 3 + 1] = nextRand() * Math.PI * 2;
			motePos[m * 3 + 2] = nextRand();
			moteParams[m * 3] = (nextRand() - 0.5) * 0.28;
			moteParams[m * 3 + 1] = (nextRand() - 0.35) * 0.032;
			moteParams[m * 3 + 2] = nextRand();
		}
		const moteGeo = new THREE.BufferGeometry();
		moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3));
		moteGeo.setAttribute('aMoteParams', new THREE.BufferAttribute(moteParams, 3));
		const moteMat = new THREE.ShaderMaterial({
			uniforms: {
				uColor: { value: color },
				uTime: { value: 0 },
				uLength: { value: length },
				uHalfStart: { value: halfStart },
				uHalfEnd: { value: halfEnd },
				uGain: { value: 0.72 },
			},
			vertexShader: MOTES_VERT,
			fragmentShader: MOTES_FRAG,
			transparent: true,
			depthWrite: false,
			depthTest: true,
			blending: THREE.AdditiveBlending,
			fog: false,
		});
		const motes = new THREE.Points(moteGeo, moteMat);
		motes.frustumCulled = false;
		motes.renderOrder = 11;
		motes.userData.vbspNoGlow = true;
		beam.add(motes);
		beam.userData.motesMat = moteMat;
	}

	// 灯头光学炫光（depthTest=false + 节流 LOS uVis 遮挡 + vbspNoGlow 保留锐利星芒与色散月牙弧）。
	const glareGeo = new THREE.BufferGeometry();
	glareGeo.setAttribute(
		'position',
		new THREE.Float32BufferAttribute([
			-0.5, -0.5, 0,
			0.5, -0.5, 0,
			-0.5, 0.5, 0,
			0.5, 0.5, 0,
		], 3),
	);
	glareGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
	glareGeo.setIndex([0, 1, 2, 1, 3, 2]);
	const glareMat = new THREE.ShaderMaterial({
		uniforms: {
			uColor: { value: color },
			uSpotDir: { value: axis.clone() },
			uAspect: { value: 16 / 9 },
			uGain: { value: 1.0 },
			uVis: { value: 1.0 },
			uSeed: { value: ((s.entityIndex ?? count) * 1.6180339) % 1.0 },
		},
		vertexShader: GLARE_VERT,
		fragmentShader: GLARE_FRAG,
		transparent: true,
		depthWrite: false,
		depthTest: false,
		blending: THREE.AdditiveBlending,
		side: THREE.FrontSide,
		fog: false,
	});
	const glare = new THREE.Mesh(glareGeo, glareMat);
	glare.position.copy(origin);
	glare.frustumCulled = false;
	glare.renderOrder = 15;
	glare.userData.vbspNoGlow = true;
	glare.visible = !startsOff;

	return {
		spot: s,
		dlight,
		beam,
		glare,
		baseOrigin: origin.clone(),
		baseDir: axis.clone(),
		length,
		headLight, offset: null, rotation: null, cloned: false,
		baseVisible: !startsOff,
		cluster: -2,
		visTarget: 1,
		visCurrent: 1,
		lastCheckAt: 0,
	};
}

/** 从实体键值块补充收集 CS:S `beam_spotlight`（未在 GLB KHR_lights_punctual 导出的体积光柱实体）。 */
export function collectBeamSpotlightsFromBlocks(blocks: EntityBlockRecords): PunctualSpot[] {
	const out: PunctualSpot[] = [];
	for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
		const block = blocks[entityIndex];
		if ((block['classname'] ?? '').toLowerCase() !== 'beam_spotlight') continue;
		const origin = parseOriginTuple(block['origin']);
		const angParts = (block['angles'] ?? '0 0 0').trim().split(/\s+/).map(Number);
		const angle = (i: number) => Number.isFinite(angParts[i]) ? angParts[i] : 0;
		const angles = sourceAnglesDeg(angle(0), angle(1), angle(2));
		const direction = worldQuatRotate(sourceAnglesToWorldQuat(angles), [0, 0, 1]);
		const colParts = (block['rendercolor'] ?? '255 255 255').trim().split(/\s+/).map(Number);
		const r = (Number.isFinite(colParts[0]) ? Math.min(255, Math.max(0, colParts[0])) : 255) / 255;
		const g = (Number.isFinite(colParts[1]) ? Math.min(255, Math.max(0, colParts[1])) : 255) / 255;
		const b = (Number.isFinite(colParts[2]) ? Math.min(255, Math.max(0, colParts[2])) : 255) / 255;
		const c = new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
		const widthRaw = Number.parseFloat(block['spotlightwidth'] ?? '');
		const lengthRaw = Number.parseFloat(block['spotlightlength'] ?? '');
		const flagsRaw = Number.parseInt(block['spawnflags'] ?? '0', 10);
		const parent = (block['parentname'] ?? '').trim();
		out.push({
			position: [origin.x, origin.y, origin.z],
			direction,
			color: [c.r, c.g, c.b],
			intensity: 600,
			range: Number.isFinite(lengthRaw) && lengthRaw > 0 ? lengthRaw : 500,
			innerConeAngle: Math.PI / 12,
			outerConeAngle: Math.PI / 4,
			beamWidth: Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : 50,
			beamLength: Number.isFinite(lengthRaw) && lengthRaw > 0 ? lengthRaw : 500,
			entityIndex,
			parentName: parent || null,
			spawnFlags: Number.isFinite(flagsRaw) ? flagsRaw : 1,
		});
	}
	return out;
}
