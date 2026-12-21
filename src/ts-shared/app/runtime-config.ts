/** debug 与 game 共用的运行时配置基座：公共配置结构、默认值与按段合并工具。 */

import { PHYSICS_PARAM_DEFAULTS } from '../phys/param-defaults.js';
import { COMPUTE_CAP_DEFAULT } from './compute-cap.js';
import { HUD_DEFAULTS, type SpeedMode } from '../gameplay/practice.js';
import type { OptimizeFlags } from '../../renderer-shared/config/optimize-flags.js';

export interface BasePhysicsConfig {
  mode: 'physics' | 'noclip';
  tickRate: number;
  computeRateCap: number;
  maxHorizontalSpeed: number;
  gravity: number;
  jumpSpeed: number;
  maxSpeed: number;
  friction: number;
  accelerate: number;
  airAccel: number;
  stopSpeed: number;
  autobhop: boolean;
  walkSpeed: number;
  crouchSpeed: number;
  bhopSpeedClamp: boolean;
}

export interface BaseInputConfig {
  sensitivity: number;
  yawBindSpeed: number;
  noclipSpeed: number;
}

export interface BasePlayerConfig {
  halfWidth: number;
  standHeight: number;
  duckHeight: number;
}

export interface CrosshairConfig {
  color: string;
  size: number;
  thickness: number;
  gap: number;
  outline: boolean;
  dot: boolean;
}

export interface BaseHudConfig {
  speedMode: SpeedMode;
  showSpeed: boolean;
  showKeys: boolean;
  showFps: boolean;
  showCrosshair: boolean;
  crosshair: CrosshairConfig;
}

export interface TextureConfig {
  quality: 'original' | 'mini';
}

export interface OptimizeConfig extends OptimizeFlags {}

export const DEFAULT_BASE_PHYSICS: BasePhysicsConfig = {
  mode: 'physics',
  tickRate: PHYSICS_PARAM_DEFAULTS.tickRate,
  computeRateCap: COMPUTE_CAP_DEFAULT,
  maxHorizontalSpeed: PHYSICS_PARAM_DEFAULTS.maxHorizontalSpeed,
  gravity: PHYSICS_PARAM_DEFAULTS.gravity,
  jumpSpeed: 290,
  maxSpeed: PHYSICS_PARAM_DEFAULTS.maxSpeed,
  friction: PHYSICS_PARAM_DEFAULTS.friction,
  accelerate: PHYSICS_PARAM_DEFAULTS.accelerate,
  airAccel: PHYSICS_PARAM_DEFAULTS.airAccelerate,
  stopSpeed: PHYSICS_PARAM_DEFAULTS.stopSpeed,
  autobhop: PHYSICS_PARAM_DEFAULTS.autobhop,
  walkSpeed: PHYSICS_PARAM_DEFAULTS.walkSpeed,
  crouchSpeed: PHYSICS_PARAM_DEFAULTS.crouchSpeed,
  bhopSpeedClamp: PHYSICS_PARAM_DEFAULTS.bhopSpeedClamp,
};

export const DEFAULT_BASE_INPUT: BaseInputConfig = {
  sensitivity: 1.5,
  yawBindSpeed: 210,
  noclipSpeed: 800,
};

export const DEFAULT_BASE_PLAYER: BasePlayerConfig = {
  halfWidth: 16,
  standHeight: 72,
  duckHeight: 55,
};

export const DEFAULT_CROSSHAIR: CrosshairConfig = {
  color: '#4ade80',
  size: 6,
  thickness: 2,
  gap: 4,
  outline: true,
  dot: false,
};

export const DEFAULT_BASE_HUD: BaseHudConfig = {
  ...HUD_DEFAULTS,
  showCrosshair: true,
  crosshair: { ...DEFAULT_CROSSHAIR },
};

/** 按段浅合并 patch：段不存在或非对象时静默返回。 */
export function applyConfigPatch<T extends object>(
  config: T,
  section: keyof T,
  patch: Record<string, unknown>,
): void {
  const target = config[section];
  if (!target || typeof target !== 'object') return;
  Object.assign(target, patch);
}
