/**
 * 两遍法（主世界 + 3D 天空层）与地图雾的**唯一实现**（T-454 P7）。
 *
 * 为什么有这一层：三端此前各写一遍同一段骨架（`apps/{debug,game}/src/renderer/renderer-main.ts` 的
 * `renderFrame`、`apps/viewer/src/core/scene.ts` 的 `render`），逐行同构、差异只在字段名与注释；
 * 天空行为回归无人守（分叉点 B11），雾上限也因此出现三条路径（B16）。
 *
 * 顺序即契约（起源 `CSkyboxView::DrawInternal`）：
 *   ① 同步天空相机（`syncSkyCamera`）→ 天空遍的雾换成 `sky_camera` 自己的参数
 *      （start/end × 1/scale，引擎 `Enable3dSkyboxFog`；`fogenable` 为假时天空区一点雾都不吃）
 *      → `renderer.clear()` 清后台缓冲 → 天空相机画「2D 天空盒背景 + 天空层图元」；
 *   ② `clearDepth()` 后摘掉 `scene.background`，主相机画主世界——**必须**摘背景，否则 three 的
 *      背景 pass 会把第 ① 遍整片盖掉；画完还原背景与主图雾。无 3D 天空盒时退回单遍。
 *
 * 边界：
 *   - 本模块不认识 BSP/PVS，也不管天空层怎么合并（那是 `scene/assemble-scene.ts` 的事）；
 *     三端只把自己的天空状态传进来，`skyFog` 由本模块惰性建并回传，调用方存回自己的字段。
 *   - 雾上限（`setFogMaxDensity`）的唯一调用入口在本模块：`createMapFog` / `applyMapFog`
 *     统一「建雾 + 设上限」的取值口径（缺省 1），`environment/light-manager.ts` 的 `setFog`
 *     也走 `createMapFog`，故 `apps/**` 不得再直接 import 该函数。
 */
import * as THREE from 'three';
import { optimizeFlag } from '../config/optimize-flags.js';
import { setFogMaxDensity } from '../shader/lightmap-shader.js';
import { syncSkyCamera, type SkyCameraParams } from './miniature-sky.js';

/** 地图线性雾参数（`env_fog_controller`）；三端 `fogParams` 的结构同形。 */
export interface MapFogParams {
  color: number;
  start: number;
  end: number;
  /** 雾因子上限（0..1）；缺省 1 = 不加夹取。 */
  maxDensity: number;
}

/** 一帧两遍法所需的全部状态：渲染器/场景/主相机 + 本端自己的天空层引用。 */
export interface SkyPassInput {
  renderer: THREE.WebGLRenderer | null;
  scene: THREE.Scene | null;
  camera: THREE.PerspectiveCamera | null;
  /** 天空相机（`createSkyCamera`）；为 null 表示无 3D 天空盒。 */
  skyCamera: THREE.PerspectiveCamera | null;
  /** 天空层组（`assembleScene` 的 `skyGroup`）；为 null 表示无 3D 天空盒。 */
  skyGroup: THREE.Object3D | null;
  /** `sky_camera` 参数（origin/scale/雾）；为 null 表示无 3D 天空盒。 */
  skyParams: SkyCameraParams | null;
  /** 上一次本函数回传的天空遍雾实例（无则传 null，本函数按需新建）。 */
  skyFog: THREE.Fog | null;
}

/**
 * 雾浓度倍率（T-696）：>1 更浓。地图雾是 `THREE.Fog` 的**距离雾**（没有 density 字段），
 * 所以实现为 `near/far` 同除倍率（雾更早合上）；原来那个 `setFogMaxDensity` 只是**上限**
 * （`fogMaxDensityDefine` 只在 <1 时才发 `#define FOG_MAX_DENSITY`），表达不了"更浓"。
 * 改倍率即时生效：基准 near/far 存在 `fog.userData.vbspFogBase`，遍历已登记场景重算。
 */
let fogScale = 1;
/** 已挂雾场景 → 基准 near/far（three 的 Fog 类型不暴露这两个字段，故基准值自己存）。 */
const fogBases = new Map<THREE.Scene, { near: number; far: number }>();

/** 把倍率写到某个场景的雾上（three 的 Fog 类型未声明 near/far，这里按结构取）。 */
function writeScaledFog(scene: THREE.Scene, base: { near: number; far: number }): void {
  const f = scene.fog as unknown as { near: number; far: number } | null;
  if (!f) return;
  f.near = base.near / fogScale;
  f.far = base.far / fogScale;
}

/** 设置雾浓度倍率并即时重算已挂雾的场景（<=0 / 非有限数按 1 处理）。 */
export function setFogScale(v: number): void {
  const next = Number.isFinite(v) && v > 0 ? v : 1;
  fogScale = next;
  for (const [s, base] of fogBases) writeScaledFog(s, base);
}

export function fogScaleValue(): number {
  return fogScale;
}

// 渲染档改动（applyRenderExtras）经此钩子即时推倍率，避免共享层反向依赖渲染模块
(globalThis as { __vbspApplyFogScale?: (v: number) => void }).__vbspApplyFogScale = setFogScale;

/**
 * 建地图线性雾并设置雾上限（**不**挂场景）：雾上限的唯一取值口径在这里。
 * 返回新建的雾实例（无参数时为 null），供 `LightManager` 之类需要自己持有实例的调用方使用。
 */
export function createMapFog(params: MapFogParams | null | undefined): THREE.Fog | null {
  setFogMaxDensity(params?.maxDensity ?? 1);
  if (!params) return null;
  // 缩放只在挂场景时写（基准值按场景存），建实例这一层给出同样的初始值
  return new THREE.Fog(params.color, params.start / fogScale, params.end / fogScale);
}

/** 装配期的地图雾入口：建雾（含上限）并挂到 `scene.fog`，返回实例供调用方留档。 */
export function applyMapFog(scene: THREE.Scene, params: MapFogParams | null | undefined): THREE.Fog | null {
  const fog = createMapFog(params);
  scene.fog = fog;
  // 登记/注销场景基准值，供 setFogScale 即时重算（换图无雾时移除）
  if (fog && params) { fogBases.set(scene, { near: params.start, far: params.end }); writeScaledFog(scene, { near: params.start, far: params.end }); }
  else fogBases.delete(scene);
  return fog;
}

let lastSkyMs = 0;
let lastMainMs = 0;

/** 返回最近一次 `renderSkyPass` 实测的天空遍与主世界遍耗时（ms），供预测预算器分项 EMA 使用。 */
export function lastSkyPassTiming(): { skyMs: number; mainMs: number } {
  return { skyMs: lastSkyMs, mainMs: lastMainMs };
}

/**
 * 画一帧：有 3D 天空盒走两遍法，否则单遍。渲染器/场景/主相机任一缺失即整帧不画。
 * 返回本帧使用的天空遍雾实例（惰性新建），调用方应存回自己的字段供下一帧复用。
 */
export function renderSkyPass(input: SkyPassInput): THREE.Fog | null {
  const { renderer, scene, camera, skyCamera, skyGroup, skyParams } = input;
  let skyFog = input.skyFog;
  if (!renderer || !scene || !camera) return skyFog;
  const dbg = (globalThis as { __vbspDrawDebug?: { on?: boolean } }).__vbspDrawDebug?.on;
  const measure = Boolean(dbg) || optimizeFlag('predictiveBudget');
  if (!skyCamera || !skyGroup || !skyParams || optimizeFlag('skip3dSkybox')) {
    renderer.autoClear = true;
    const tMain = measure ? performance.now() : 0;
    renderer.render(scene, camera);
    const mainMs = measure ? performance.now() - tMain : 0;
    lastSkyMs = 0;
    lastMainMs = mainMs;
    if (dbg) {
      (globalThis as { __vbspPassDraws?: unknown }).__vbspPassDraws = {
        sky: 0,
        skyTris: 0,
        main: renderer.info.render.calls,
        mainTris: renderer.info.render.triangles,
      };
      (globalThis as { __vbspPassTimes?: unknown }).__vbspPassTimes = {
        sky: 0,
        main: +mainMs.toFixed(2),
      };
    }
    return skyFog;
  }
  syncSkyCamera(skyCamera, camera, skyParams);
  const background = scene.background;
  const mapFog = scene.fog;
  const skyFogParams = skyParams.fog;
  if (skyFogParams?.enable) {
    if (!skyFog) skyFog = new THREE.Fog(0xffffff, 0, 1);
    skyFog.color.setHex(skyFogParams.color);
    skyFog.near = skyFogParams.start / skyParams.scale;
    skyFog.far = skyFogParams.end / skyParams.scale;
    scene.fog = skyFog;
  } else {
    scene.fog = null;
  }
  renderer.autoClear = false;
  renderer.clear();
  const tSky = measure ? performance.now() : 0;
  renderer.render(scene, skyCamera);
  const skyMs = measure ? performance.now() - tSky : 0;
  // 分段 draw 计数（仅 `__vbspDrawDebug.on` 时写）：天空遍和主遍各画了多少 —— three 每次
  // `render()` 都会重置 `info.render.calls`，只有在这里夹住才能分别读到。
  if (dbg) {
    (globalThis as { __vbspPassDraws?: unknown }).__vbspPassDraws = {
      sky: renderer.info.render.calls,
      skyTris: renderer.info.render.triangles,
    };
  }
  scene.fog = mapFog;
  renderer.clearDepth();
  scene.background = null;
  const tMain = measure ? performance.now() : 0;
  renderer.render(scene, camera);
  const mainMs = measure ? performance.now() - tMain : 0;
  lastSkyMs = skyMs;
  lastMainMs = mainMs;
  if (dbg) {
    const prev = (globalThis as { __vbspPassDraws?: { sky?: number; skyTris?: number } }).__vbspPassDraws;
    (globalThis as { __vbspPassDraws?: unknown }).__vbspPassDraws = {
      sky: prev?.sky ?? 0,
      skyTris: prev?.skyTris ?? 0,
      main: renderer.info.render.calls,
      mainTris: renderer.info.render.triangles,
    };
    (globalThis as { __vbspPassTimes?: unknown }).__vbspPassTimes = {
      sky: +skyMs.toFixed(2),
      main: +mainMs.toFixed(2),
    };
  }
  scene.background = background;
  return skyFog;
}