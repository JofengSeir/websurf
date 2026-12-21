/** 玩家控制与 HUD 偏好还原：从持久化快照恢复仍开放的个人设置（hud、input、computeRateCap、optimize）。 */

import { COMPUTE_CAP_MAX, COMPUTE_CAP_MIN } from './compute-cap.js';
import { SPEED_MODES } from '../gameplay/practice.js';
import {
  mergeOptimizeFlags,
  productOptimize,
  type OptimizeFlags,
} from '../../renderer-shared/config/optimize-flags.js';

export const HUD_KEYS = ['showCrosshair', 'showSpeed', 'showKeys', 'showFps'] as const;
type SpeedModeKey = keyof typeof SPEED_MODES;

export interface RestorableControlConfig {
  hud: {
    showCrosshair: boolean;
    showSpeed: boolean;
    showKeys: boolean;
    showFps: boolean;
    speedMode: SpeedModeKey;
    crosshair: {
      color: string;
      size: number;
      thickness: number;
      gap: number;
      outline: boolean;
      dot: boolean;
    };
  };
  input: {
    sensitivity: number;
    yawBindSpeed: number;
    noclipSpeed: number;
  };
  physics: {
    computeRateCap: number;
  };
  optimize: OptimizeFlags;
}

/** 还原面板偏好（hud、input、physics.computeRateCap、optimize）；兼容旧面板偏好档（`__version === 2`）。 */
export function restoreControlPrefs(
  config: RestorableControlConfig,
  raw: unknown,
  app: 'game' | 'viewer' = 'game',
): void {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as Partial<RestorableControlConfig>;
  for (const key of HUD_KEYS) {
    const value = data.hud?.[key];
    if (typeof value === 'boolean') config.hud[key] = value;
  }
  const speedMode = data.hud?.speedMode;
  if (speedMode && Object.hasOwn(SPEED_MODES, speedMode)) config.hud.speedMode = speedMode;
  const ch = data.hud?.crosshair;
  if (ch && typeof ch === 'object') {
    if (typeof ch.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(ch.color)) config.hud.crosshair.color = ch.color;
    for (const [key, min, max] of [['size', 1, 20], ['thickness', 1, 8], ['gap', 0, 16]] as const) {
      const value = ch[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        config.hud.crosshair[key] = Math.round(Math.max(min, Math.min(max, value)));
      }
    }
    if (typeof ch.outline === 'boolean') config.hud.crosshair.outline = ch.outline;
    if (typeof ch.dot === 'boolean') config.hud.crosshair.dot = ch.dot;
  }
  for (const [key, min, max] of [['sensitivity', 0.1, 5], ['yawBindSpeed', 0, 720], ['noclipSpeed', 200, 3000]] as const) {
    const value = data.input?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) config.input[key] = Math.max(min, Math.min(max, value));
  }
  const cap = data.physics?.computeRateCap;
  if (typeof cap === 'number' && Number.isFinite(cap)) {
    config.physics.computeRateCap = Math.round(Math.max(COMPUTE_CAP_MIN, Math.min(COMPUTE_CAP_MAX, cap)));
  }
  config.optimize = mergeOptimizeFlags(productOptimize(app), data.optimize);
}
