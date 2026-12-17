/** game 端运行时配置：扩展共享配置基座，补齐 game 专属物理参数与地图参数映射。 */

import { LIGHTING_PRESENTATION_DEFAULTS } from '../../../src/renderer-shared/shader/lightmap-shader.js';
import { buildPhysicsParams as sharedBuildPhysicsParams } from '../../../src/ts-shared/phys/params.js';
import { PHYSICS_PARAM_DEFAULTS } from '../../../src/ts-shared/phys/param-defaults.js';
import { productOptimize } from '../../../src/renderer-shared/config/optimize-flags.js';
import { HUD_DEFAULTS } from '../../../src/ts-shared/gameplay/practice.js';
import {
  applyConfigPatch as sharedApplyConfigPatch,
  DEFAULT_BASE_INPUT,
  DEFAULT_BASE_PHYSICS,
  DEFAULT_CROSSHAIR,
  type BaseInputConfig,
  type BasePhysicsConfig,
  type CrosshairConfig,
  type OptimizeConfig,
  type TextureConfig,
} from '../../../src/ts-shared/app/runtime-config.js';

export type { CrosshairConfig, OptimizeConfig, TextureConfig };

export interface PhysicsConfig extends BasePhysicsConfig {
  pushOut: number;
  pushOutOnlyWhenSolid: boolean;
}

export interface InputConfig extends BaseInputConfig {}

export interface PlayerConfig {
  halfWidth: number;
  standHeight: number;
  duckHeight: number;
}

export interface HudConfig {
  showCrosshair: boolean;
  showSpeed: boolean;
  showKeys: boolean;
  showFps: boolean;
  speedMode: 'lateral' | 'lateral-vertical' | 'total';
  crosshair: CrosshairConfig;
  fov: number;
  renderDistance: number;
}

export interface LightingConfig {
  exposure: number;
  lightGamma: number;
  ambientScale: number;
  mode: 'baked' | 'texture';
}

export interface RuntimeConfig {
  lockTickRate: boolean;
  physics: PhysicsConfig;
  input: InputConfig;
  player: PlayerConfig;
  hud: HudConfig;
  texture: TextureConfig;
  lighting: LightingConfig;
  optimize: OptimizeConfig;
}

export const LOCKED_TICK_RATE = PHYSICS_PARAM_DEFAULTS.tickRate;

export const DEFAULT_CONFIG: RuntimeConfig = {
  lockTickRate: false,
  physics: {
    ...DEFAULT_BASE_PHYSICS,
    tickRate: LOCKED_TICK_RATE,
    pushOut: PHYSICS_PARAM_DEFAULTS.pushOut,
    pushOutOnlyWhenSolid: PHYSICS_PARAM_DEFAULTS.pushOutOnlyWhenSolid,
  },
  input: { ...DEFAULT_BASE_INPUT },
  player: { halfWidth: 16, standHeight: 72, duckHeight: 55 },
  hud: {
    showCrosshair: true,
    ...HUD_DEFAULTS,
    fov: 73.74,
    renderDistance: 0,
    crosshair: { ...DEFAULT_CROSSHAIR },
  },
  texture: { quality: 'original' },
  lighting: {
    exposure: LIGHTING_PRESENTATION_DEFAULTS.exposure,
    lightGamma: LIGHTING_PRESENTATION_DEFAULTS.lightGamma,
    ambientScale: 1,
    mode: 'baked',
  },
  optimize: productOptimize('game'),
};

export function createConfig(): RuntimeConfig {
  return structuredClone(DEFAULT_CONFIG);
}

export function applyConfigPatch(
  config: RuntimeConfig,
  section: keyof RuntimeConfig,
  patch: Record<string, unknown>,
): void {
  sharedApplyConfigPatch(config, section, patch);
}

/** 构造 Rust `set_params` 兼容的全量参数对象（主线程单权威物理实例使用）。 */
export function buildPhysicsParams(config: RuntimeConfig): Record<string, unknown> {
  const p = config.physics;
  return {
    ...sharedBuildPhysicsParams(p, config.input),
    push_out: p.pushOut,
    push_out_only_when_solid: p.pushOutOnlyWhenSolid,
  };
}

/** 地图 `servercommand` 的物理参数名 → config 字段名。 */
export const MAP_PARAM_TO_CONFIG: Readonly<Record<string, keyof PhysicsConfig>> = {
  maxSpeed: 'maxSpeed',
  accelerate: 'accelerate',
  airAccelerate: 'airAccel',
  friction: 'friction',
  stopSpeed: 'stopSpeed',
  gravity: 'gravity',
  bhopSpeedClamp: 'bhopSpeedClamp',
};

/** 把一条地图 `servercommand` 物理参数写进 `config.physics`；返回是否认得该参数名。 */
export function applyMapPhysicsParam(config: RuntimeConfig, name: string, value: number | boolean): boolean {
  const field = MAP_PARAM_TO_CONFIG[name];
  if (!field) return false;
  (config.physics as unknown as Record<string, unknown>)[field] = value;
  return true;
}
