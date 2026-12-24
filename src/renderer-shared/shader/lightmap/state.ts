import * as THREE from 'three';
import type { LightingMode } from '../../../ts-shared/app/lighting-mode.js';

// 光照模式（面板「预烘焙 / 纯纹理」）
export type { LightingMode } from '../../../ts-shared/app/lighting-mode.js';

/** 当前光照模式（模块级；`applyLightmapToMeshes` 读它）。 */
let lightingMode: LightingMode = 'baked';

const dummyStyleLightmapTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
dummyStyleLightmapTex.needsUpdate = true;

const styleLightmapMapUniform: { value: THREE.Texture } = { value: dummyStyleLightmapTex };
const hasStyleLightmapUniform: { value: number } = { value: 0.0 };

export function setStyleLightmapTexture(tex: THREE.Texture | null): void {
	styleLightmapMapUniform.value = tex ?? dummyStyleLightmapTex;
	hasStyleLightmapUniform.value = tex ? 1.0 : 0.0;
}

export function resetStyleLightmapTexture(): void {
	styleLightmapMapUniform.value = dummyStyleLightmapTex;
	hasStyleLightmapUniform.value = 0.0;
}

/** 光照模式的运行期载体：1 = 预烘焙（吃烘焙项）、0 = 纯纹理（烘焙项恒 1.0）。 */
const bakedMixUniform: { value: number } = { value: 1 };

/** vhv 逐顶点烘焙的伽马处理（调试面板「vhv 线性（去伽马）」）： */
const vhvLinearUniform: { value: number } = { value: 0 };

/** 设置 vhv 项的伽马处理：`true` = 伽马空间直接乘（去 2.2 幂），`false` = 现状。 */
export function setVhvLinear(on: boolean): void {
	vhvLinearUniform.value = on ? 1 : 0;
}

/** 当前 vhv 伽马处理（面板回填用）。 */
export function getVhvLinear(): boolean {
	return vhvLinearUniform.value >= 0.5;
}

/** 设置光照模式：改共享 uniform（下一次绘制即生效）+ 记模式（供 UI / 日志）。 */
export function setLightingMode(mode: LightingMode): void {
	lightingMode = mode === 'texture' ? 'texture' : 'baked';
	bakedMixUniform.value = lightingMode === 'baked' ? 1 : 0;
}

/** 当前光照模式。 */
export function getLightingMode(): LightingMode {
	return lightingMode;
}

/** 全局曝光旋钮。 */
/** world 光照项默认曝光 = 1（外部参照实现平价）。 */
/** 三端唯一的静态光照呈现默认档（SDK 口径：`OVERBRIGHT 2.0f` + 一次屏幕 gamma）。各应用与面板初值都必须取自本对象，不得在 apps/ 里再写一份 —— 发现分叉请改这里。 */
export const LIGHTING_PRESENTATION_DEFAULTS = {
	exposure: 2.0,
	lightGamma: 1.0,
	ambientScale: 1,
	// 逐顶点光照不做任何几何侧重写：直接吃 GLB 的 _VBSP_VLIGHT，
	// 屏 = 贴图 sRGB × vlight（v = 2×byte/255），与引擎口径一致。
} as const;
const LIGHTMAP_EXPOSURE_DEFAULT = LIGHTING_PRESENTATION_DEFAULTS.exposure;

let userExposure = readExposureOverride() ?? LIGHTMAP_EXPOSURE_DEFAULT;
let mapExposureScale = 1.0;
const exposureUniform = { value: userExposure };

/** 光照项 gamma（shadow-lift）。 */
const lightGammaUniform = { value: readGammaOverride() ?? LIGHTING_PRESENTATION_DEFAULTS.lightGamma };

/** 模型（prop）烘焙光照亮度倍率：只作用于 ambient cube 路径（static prop 的静态照明），与 world lightmap 的曝光/γ 相互独立。 */
const ambientScaleUniform = { value: readAmbientScaleOverride() ?? LIGHTING_PRESENTATION_DEFAULTS.ambientScale };

/** 暗部抬升下限（默认 0 = 关闭，外部参照实现平价）。 */
const lightFloorUniform = { value: readLightFloorOverride() ?? 0 };

/** L1 逐顶点烘焙项（vhv）专属增益——默认 1 = 关（数据原样），仅乘 `vbspVertexLightTerm` 里 `pow(_vbsp_vlight, 2.2/γ)` 这一项，不碰 world lightmap / 第 2 级 cube 的量级（第 2 级的量级补偿是数据侧 `PROP_CUBE_GAIN`，与本旋钮无关）。 */
const vhvGainUniform = { value: readVhvGainOverride() ?? 1 };

/** prop 光照基线倍率 = `2^2.2 = 4.5948`（外部参照实现平价）。 */
/** 量级补偿（cube 路径，raw fallback 默认）。 */
const PROP_CUBE_GAIN = 2.44;
/** WorldLights 已烘焙进 prop ambient cube 的路径：实测 max auto exposure 2.0 + cc1 下 2.44 仍偏亮，校准为 1.0。 */
const WORLD_LIGHTS_PROP_CUBE_GAIN = 1.0;
/** 由 RenderSession 按当前地图是否带 WorldLights 在装配前切换；raw fallback 不降档。 */
let worldLightsPropCubeGainActive = false;

/** 装配前告知当前地图的 WorldLights 是否生效（由 RenderSession 在建立 PvsManager 后调用）。 */
export function setWorldLightsPropCubeGainActive(active: boolean): void {
	worldLightsPropCubeGainActive = active;
}

/** 运行期覆盖 prop 量级补偿：`window.__vbspPropCubeGain = 4`（需在加载前注入，因为补偿烘在 cube 上、材质编译时读取）。用于免重建的 A/B。 */
function readPropCubeGainOverride(): number | null {
	const g = globalThis as { __vbspPropCubeGain?: unknown };
	const v = g.__vbspPropCubeGain;
	return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 实际生效的 prop 量级补偿：显式覆盖优先；WorldLights 路径默认 1.0，raw fallback 仍 2.44。 */
function effectivePropCubeGain(): number {
	const override = readPropCubeGainOverride();
	// 2.44 是 render prefs 默认档写入的旧默认值；在 WorldLights 路径它表示「未显式改档」，
	// 自动切到实测校准的 1.0；其它显式值（如 A/B 的 1.0）仍直接覆盖。
	if (override != null && !(worldLightsPropCubeGainActive && override === PROP_CUBE_GAIN)) return override;
	return worldLightsPropCubeGainActive ? WORLD_LIGHTS_PROP_CUBE_GAIN : PROP_CUBE_GAIN;
}

/** 应用共享层默认档（三端 init 的唯一调用点；不要在 apps/ 里逐项写死）。 */
export function applyLightingPresentationDefaults(): void {
	const d = LIGHTING_PRESENTATION_DEFAULTS;
	setExposure(d.exposure);
	setLightGamma(d.lightGamma);
	setAmbientScale(d.ambientScale);
}

/** 免重建 A/B：`window.__vbspVertexLightingOff = true`（需在加载前注入）⇒ 所有 prop 走第 2 级 leaf ambient cube，忽略 `sp_<i>.vhv`。 */
function readVertexLightingOff(): boolean {
	return (globalThis as { __vbspVertexLightingOff?: unknown }).__vbspVertexLightingOff === true;
}

/** 出帧/控制台覆盖：`window.__vbspLightFloor`（默认 0 = 关闭，外部参照实现平价）。 */function readLightFloorOverride(): number | null {
	const g = globalThis as { __vbspLightFloor?: unknown };
	const v = g.__vbspLightFloor;
	return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 设置暗部抬升下限（0 = 关闭）。 */
export function setLightFloor(v: number): void {
	if (Number.isFinite(v) && v >= 0) lightFloorUniform.value = v;
}

/** 诊断：只输出 albedo（贴图原色，不施加 lightmap）——`window.__vbspDebugAlbedoOnly`。 */
function readDebugAlbedoOnly(): boolean {
	return (globalThis as { __vbspDebugAlbedoOnly?: unknown }).__vbspDebugAlbedoOnly === true;
}

/** 诊断：把 albedo 贴图当成线性数据（不做 sRGB→linear 解码）。 */
function readDebugTexLinear(): boolean {
	return (globalThis as { __vbspDebugTexLinear?: unknown }).__vbspDebugTexLinear === true;
}

/** 诊断：只输出 lightmap 项（去掉 albedo）——`window.__vbspDebugLightmapOnly`。 */
function readDebugLightmapOnly(): boolean {
	return (globalThis as { __vbspDebugLightmapOnly?: unknown }).__vbspDebugLightmapOnly === true;
}

/** 出帧 A/B 覆盖值（`window.__vbspLightGamma`）。 */
function readGammaOverride(): number | null {
	const g = globalThis as { __vbspLightGamma?: unknown };
	const v = g.__vbspLightGamma;
	return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 8 ? v : null;
}

/** 设置光照项 gamma（面板 / config 调用；非法值忽略；A/B 覆盖优先）。 */
export function setLightGamma(value: number): void {
	if (!Number.isFinite(value) || value <= 0 || value > 8) return; // 窗口 (0,8]：γ>1 才是抬高暗部，超出窗口的值被忽略（2.2 是常用值）
	if (readGammaOverride() !== null) return;
	lightGammaUniform.value = value;
}

/** 读取当前光照项 gamma（诊断用）。 */
export function getLightGamma(): number {
	return lightGammaUniform.value;
}

/** 出帧 A/B 覆盖值（`window.__vbspExposure`，由 addScriptToEvaluateOnNewDocument 注入）。 */
function readExposureOverride(): number | null {
	const g = globalThis as { __vbspExposure?: unknown };
	const v = g.__vbspExposure;
	return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/** 设置全局曝光（面板 / config 调用；非法值忽略）。 */
export function setExposure(value: number): void {
	if (!Number.isFinite(value) || value <= 0) return;
	// 出帧 A/B 覆盖优先：注入了 `window.__vbspExposure` 时忽略面板/config 写入。
	// 否则面板构造时的 `sendAllPrefs → onSyncExposure(config.lighting.exposure)`
	// 会把注入值立刻冲回 `LIGHTMAP_EXPOSURE_DEFAULT`，使 A/B 各档落在同一帧。
	if (readExposureOverride() !== null) return;
	userExposure = value;
	exposureUniform.value = userExposure * mapExposureScale;
}

/** 地图级 `env_tonemap_controller` 曝光倍率（换图重置为 1.0；与用户曝光滑块相乘）。 */
export function setMapExposureScale(scale: number): void {
	if (!Number.isFinite(scale) || scale <= 0) return;
	if (readExposureOverride() !== null) return;
	mapExposureScale = Math.min(2.0, Math.max(0.25, scale));
	exposureUniform.value = userExposure * mapExposureScale;
}

/** 读取当前地图级 `env_tonemap_controller` 曝光倍率（供不吃 lightmap 的加色自发光材质同步衰减）。 */
export function getMapExposureScale(): number {
	return mapExposureScale;
}

/** 出帧 A/B 覆盖值（`window.__vbspAmbientScale`）。 */
function readAmbientScaleOverride(): number | null {
	const g = globalThis as { __vbspAmbientScale?: unknown };
	const v = g.__vbspAmbientScale;
	return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 运行期覆盖 L1 vhv 项增益：`window.__vbspVhvGain = N`（材质编译期读取，改值需重载地图；与 `readPropCubeGainOverride` 同型）。 */
function readVhvGainOverride(): number | null {
	const g = globalThis as { __vbspVhvGain?: unknown };
	const v = g.__vbspVhvGain;
	return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 设置模型（prop）烘焙光照亮度倍率（面板 / config 调用；非法值忽略）。 */
export function setAmbientScale(value: number): void {
	if (!Number.isFinite(value) || value < 0) return;
	if (readAmbientScaleOverride() !== null) return;
	ambientScaleUniform.value = value;
}

/** 当前地图（主世界）的雾密度上限（1 = 不加限）。 */
let fogMaxDensity = 1;
/** 运行期共享雾密度上限 uniform（零重编切换主世界与 3D 天空盒雾上限）。 */
const fogMaxDensityUniform = { value: 1 };

/** 经过本文件注入的材质（供反射源补挂等使用）。 */
const injectedMaterials = new Set<THREE.Material>();

/** 登记一个注入材质（各处 `onBeforeCompile` 首行调用）。 */
function registerInjectedMaterial(m: THREE.Material): void {
	injectedMaterials.add(m);
}

/** 设置主世界雾密度上限（0..1）：原地更新共享 uniform，无需触发材质重编。 */
export function setFogMaxDensity(v: number): void {
	if (!Number.isFinite(v) || v <= 0) return;
	// 诊断/出帧 A/B 覆盖：`globalThis.__vbspFogMaxDensity`（数字）优先于地图值。
	const ov = (globalThis as { __vbspFogMaxDensity?: unknown }).__vbspFogMaxDensity;
	if (typeof ov === 'number' && Number.isFinite(ov) && ov > 0) v = ov;
	const clamped = Math.min(1, v);
	fogMaxDensity = clamped;
	fogMaxDensityUniform.value = clamped;
	(globalThis as { __vbspFogCap?: number }).__vbspFogCap = clamped;
}

/** 供两遍渲染临时切换当前遍的雾密度上限（不覆写主世界登记值）。 */
export function setActiveFogMaxDensity(v: number): void {
	fogMaxDensityUniform.value = Number.isFinite(v) && v > 0 ? Math.min(1, v) : 1;
}

/** 读取主世界登记的雾密度上限（供天空遍结束后恢复）。 */
export function getMapFogMaxDensity(): number {
	return fogMaxDensity;
}

// env_cubemap 近似反射（VMT `$envmap`）引擎里 `$envmap env_cubemap` 的材质（冰、玻璃、水）亮部主要来自环境反射。
let reflectionEnvMap: THREE.Texture | null = null;

/** 设置反射源（唯一调用方是 `environment/scene-environment.ts`；null 清除）。 */
export function setReflectionEnvMap(tex: THREE.Texture | null): void {
	reflectionEnvMap = tex;
	(globalThis as { __vbspEnvMapReady?: boolean }).__vbspEnvMapReady = tex !== null;
	// 材质通常在天空盒前建好 ⇒ 这里对已登记的注入材质补挂一次（含 userData.vbsp_envmap 与全局覆盖）
	for (const m of injectedMaterials) {
		applyReflectionEnvMap(m, m);
		m.needsUpdate = true;
	}
}

function getReflectionEnvMap(): THREE.Texture | null {
	return reflectionEnvMap;
}

/** 把 VMT 的 `$envmap` 意图落到 three 的 envMap（Basic 材质支持 envMap/reflectivity/combine）。 */
function applyReflectionEnvMap(dst: THREE.Material, src: THREE.Material): void {
	const ov = (globalThis as { __vbspEnvMapAll?: unknown }).__vbspEnvMapAll;
	const raw = (src.userData as { vbsp_envmap?: unknown }).vbsp_envmap;
	const tintVec = Array.isArray(raw) && raw.length >= 3
		? [Number(raw[0]), Number(raw[1]), Number(raw[2])]
		: null;
	const tint = typeof ov === 'number'
		? ov
		: tintVec
			? (tintVec[0] + tintVec[1] + tintVec[2]) / 3
			: null;
	if (tint === null || !Number.isFinite(tint)) return;
	const m = dst as THREE.MeshBasicMaterial;
	if (!reflectionEnvMap) { noteEnvMapMissing(); return; }
	m.envMap = reflectionEnvMap as THREE.CubeTexture;
	// Source 的 $envmap 是叠加在漫反射之上的反射高光（非混入），强度按 tint 缩放后仍须保守：
	// MixOperation + 0.66 会把整个材质混成天空色（大量材质会一起变惨白）。
	m.combine = THREE.AddOperation;
	m.reflectivity = Math.max(0, Math.min(0.5, tint * 0.35));
	if (tintVec) {
		(dst.userData as Record<string, unknown>).__vbspEnvTint = tintVec;
	}
	(globalThis as { __vbspEnvMapApplied?: number }).__vbspEnvMapApplied =
		((globalThis as { __vbspEnvMapApplied?: number }).__vbspEnvMapApplied ?? 0) + 1;
}

/** `$envmap` 材质已登记、但反射源为空时的缺源告警（首次一条 + 累计计数）。 */
function noteEnvMapMissing(): void {
	const g = globalThis as { __vbspEnvMapMissing?: number; __vbspEnvMapMissingWarned?: boolean };
	g.__vbspEnvMapMissing = (g.__vbspEnvMapMissing ?? 0) + 1;
	if (!g.__vbspEnvMapMissingWarned) {
		g.__vbspEnvMapMissingWarned = true;
		console.warn('[lightmap-shader] $envmap 材质已登记但反射源为空（场景未登记天空盒）⇒ 这批材质的反射高光整体缺失');
	}
}

/** 反射源状态只读出口（三端一致性探针与门禁读它；`globalThis.__vbspEnvMap*` 保留兼容）。 */
export function getReflectionEnvMapState(): { ready: boolean; applied: number; missing: number } {
	const g = globalThis as { __vbspEnvMapReady?: boolean; __vbspEnvMapApplied?: number; __vbspEnvMapMissing?: number };
	return { ready: g.__vbspEnvMapReady === true, applied: g.__vbspEnvMapApplied ?? 0, missing: g.__vbspEnvMapMissing ?? 0 };
}

export {
  bakedMixUniform, vhvLinearUniform,
  styleLightmapMapUniform, hasStyleLightmapUniform,
  exposureUniform, lightGammaUniform, ambientScaleUniform,
  lightFloorUniform, vhvGainUniform, effectivePropCubeGain, readVertexLightingOff,
  readDebugAlbedoOnly, readDebugTexLinear, readDebugLightmapOnly, fogMaxDensity, fogMaxDensityUniform,
  registerInjectedMaterial, applyReflectionEnvMap, getReflectionEnvMap,
}
