/** debug 端运行时配置：扩展共享配置基座，补齐调试可视化与完整参数段。 */

import { OPTIMIZE_DEFAULTS, productOptimize } from '../../../src/renderer-shared/config/optimize-flags.js';
import { mode } from '../../../src/ts-shared/app/profile.js';
import { HUD_DEFAULTS, type SpeedMode } from '../../../src/ts-shared/gameplay/practice.js';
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
  colliderSource: 'auto' | 'visual' | 'phy';
  groundAngle: number;
  slideAngle: number;
}

export interface PlayerConfig {
  radius: number;
  standHeight: number;
  duckHeight: number;
  eyeOffset: number;
}

export interface LodConfig {
  cullDistance: number;
}

export interface LightingConfig {
  ambientColor: number;
  ambientIntensity: number;
  hemiSkyColor: number;
  hemiGroundColor: number;
  hemiIntensity: number;
  dirColor: number;
  dirIntensity: number;
  dirAzimuth: number;
  dirElevation: number;
  bgColor: number;
  mode: 'baked' | 'texture';
}

export interface InputConfig extends BaseInputConfig {
  pitchLimit: number;
}

export interface HudConfig {
  speedMode: SpeedMode;
  showSpeed: boolean;
  showKeys: boolean;
  showFps: boolean;
  visible: boolean;
  showCrosshair: boolean;
  crosshair: CrosshairConfig;
}

export interface DebugConfig {
  showSolids: boolean;
  showBevel: boolean;
  showPhyBevel: boolean;
  brushViewDistance: number;
  showTriggers: boolean;
  triggerViewDistance: number;
  showPhy: boolean;
  phyViewDistance: number;
  showVis: boolean;
  visViewDistance: number;
  showPlaneInfo: boolean;
  showFlightStatus: boolean;
}

export interface RuntimeConfig {
  physics: PhysicsConfig;
  player: PlayerConfig;
  lod: LodConfig;
  lighting: LightingConfig;
  input: InputConfig;
  hud: HudConfig;
  debug: DebugConfig;
  optimize: OptimizeConfig;
  texture: TextureConfig;
}

export const DEFAULT_CONFIG: RuntimeConfig = {
  physics: {
    ...DEFAULT_BASE_PHYSICS,
    colliderSource: 'auto',
    groundAngle: (30 * Math.PI) / 180,
    slideAngle: (70 * Math.PI) / 180,
  },
  player: { radius: 16, standHeight: 72, duckHeight: 55, eyeOffset: 8 },
  lod: { cullDistance: 0 },
  lighting: {
    ambientColor: 0xffffff,
    ambientIntensity: 0,
    hemiSkyColor: 0xb0c4de,
    hemiGroundColor: 0x404030,
    hemiIntensity: 0,
    dirColor: 0xfff4e0,
    dirIntensity: 0,
    dirAzimuth: 45,
    dirElevation: 45,
    bgColor: 0x222222,
    mode: 'baked',
  },
  input: { ...DEFAULT_BASE_INPUT, pitchLimit: 89 },
  hud: {
    ...HUD_DEFAULTS,
    showKeys: mode === 'game',
    visible: true,
    showCrosshair: true,
    crosshair: { ...DEFAULT_CROSSHAIR },
  },
  debug: {
    showSolids: false,
    showBevel: false,
    showPhyBevel: false,
    brushViewDistance: 512,
    showTriggers: false,
    triggerViewDistance: 0,
    showPhy: false,
    phyViewDistance: 4096,
    showVis: false,
    visViewDistance: 1024,
    showPlaneInfo: false,
    showFlightStatus: true,
  },
  optimize: mode === 'game' ? productOptimize('game') : { ...OPTIMIZE_DEFAULTS },
  texture: { quality: 'original' },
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
