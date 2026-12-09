/** 场景环境的唯一登记入口。 */
import * as THREE from 'three';
import { setReflectionEnvMap } from '../shader/lightmap-shader.js';
import { applyMapFog, type MapFogParams } from './render-sky-pass.js';

/** 三端统一的清屏回落色（与 `apps/game`、`apps/viewer` 的 `0x222222` 同值；`apps/debug` 的 `lighting.bgColor` 默认同值）。 */
export const SCENE_BACKGROUND_FALLBACK = 0x222222;

/** 一次环境登记的入参：只写出现的字段（`background: null` = 清空背景，与「不出现」不同）。 */
export interface SceneEnvironmentInput {
  /** 背景：天空盒立方体贴图 / 纯色 / null（清空）。 */
  background?: THREE.Texture | THREE.Color | null;
  /** `$envmap` 材质的反射源（通常与背景是同一张天空盒 CubeTexture）；null = 清空源。 */
  skyboxReflection?: THREE.Texture | null;
  /** 地图线性雾（`env_fog_controller`）；null = 摘雾。 */
  fog?: MapFogParams | null;
}

/** 场景环境的登记状态（只读出口给一致性探针与负向自测用）。 */
export interface SceneEnvironmentState {
  /** 最近一次登记的背景（贴图或纯色）。 */
  background: THREE.Texture | THREE.Color | null;
  /** 最近一次登记的纯色回落值。 */
  colorFallback: THREE.Color;
  /** 是否登记过天空盒（决定纯色回落是否真的写进 `scene.background`）。 */
  hasSkybox: boolean;
  /** 最近一次登记的反射源。 */
  reflection: THREE.Texture | null;
  /** 最近一次登记的雾参数（雾实例由 `render-sky-pass.ts` 建）。 */
  fogParams: MapFogParams | null;
}

const states = new WeakMap<THREE.Scene, SceneEnvironmentState>();

function stateOf(scene: THREE.Scene): SceneEnvironmentState {
  let st = states.get(scene);
  if (!st) {
    st = {
      background: scene.background ?? null,
      colorFallback: new THREE.Color(SCENE_BACKGROUND_FALLBACK),
      hasSkybox: false,
      reflection: null,
      fogParams: null,
    };
    states.set(scene, st);
  }
  return st;
}

/** 只读状态（副本；改返回值不影响登记状态）。 */
export function getSceneEnvironmentState(scene: THREE.Scene): SceneEnvironmentState {
  const st = stateOf(scene);
  return { ...st, colorFallback: st.colorFallback.clone() };
}

/** 登记场景环境（逐字段合并）。顺序固定：背景 → 反射源 → 雾。 */
export function setSceneEnvironment(scene: THREE.Scene, env: SceneEnvironmentInput): SceneEnvironmentState {
  const st = stateOf(scene);
  if ('background' in env) {
    st.background = env.background ?? null;
    st.hasSkybox = st.background instanceof THREE.CubeTexture;
    scene.background = st.background;
  }
  if ('skyboxReflection' in env) {
    st.reflection = env.skyboxReflection ?? null;
    setReflectionEnvMap(st.reflection);
  }
  if ('fog' in env) {
    st.fogParams = env.fog ?? null;
    applyMapFog(scene, st.fogParams);
  }
  return getSceneEnvironmentState(scene);
}

/** 登记纯色回落背景（灯光配置的 `lighting.bgColor` 走这里）。 */
export function setSceneBackgroundColor(scene: THREE.Scene, color: number | THREE.Color): void {
  const st = stateOf(scene);
  st.colorFallback = color instanceof THREE.Color ? color.clone() : new THREE.Color(color);
  if (!st.hasSkybox) {
    st.background = st.colorFallback;
    scene.background = st.background;
  }
}

/** 换图 / 卸载：清背景（可选释放贴图）+ 清反射源 + 摘雾。 */
export function clearSceneEnvironment(
  scene: THREE.Scene,
  opts: { disposeBackground?: boolean; background?: THREE.Texture | THREE.Color | null } = {},
): void {
  const st = stateOf(scene);
  if (opts.disposeBackground && scene.background instanceof THREE.Texture) scene.background.dispose();
  st.background = opts.background !== undefined ? opts.background : st.colorFallback;
  st.hasSkybox = st.background instanceof THREE.CubeTexture;
  scene.background = st.background;
  st.reflection = null;
  setReflectionEnvMap(null);
  st.fogParams = null;
  applyMapFog(scene, null);
}
