/** debug-tools 内部使用的结构类型声明（与 debug 端真实结构逐字段一致，零反向依赖 apps/debug/）。 */
import type { Vec3 } from '../ts-shared/world/collision-types.js';

export interface DebugInputConfig {
  sensitivity: number;
  pitchLimit: number;
  mouseAccel?: number;
  invertY?: boolean;
}

export interface DebugRuntimeConfig {
  physics: {
    surfaceSlipSlope?: number;
    maxSlope?: number;
    groundAngle: number;
    slideAngle: number;
  };
  player: {
    radius: number;
    standHeight: number;
    duckHeight: number;
    eyeOffset: number;
    halfWidth?: number;
  };
  debug?: {
    showSolidColliders?: boolean;
    showPhyColliders?: boolean;
    showVisColliders?: boolean;
    showTriggers?: boolean;
    showBevelPlanes?: boolean;
    showPhyBevels?: boolean;
    colliderRange?: number;
  };
}

export interface DebugTeleportTrigger {
  index: number;
  classname: string;
  target: string;
  origin: Vec3;
  model: string | null;
  mins: Vec3 | null;
  maxs: Vec3 | null;
  planes?: Array<{ normal: Vec3; dist: number }> | null;
  destIndex: number;
  spawnflags: number;
  startDisabled?: boolean;
}

export interface DebugPlaneInfo {
  type: 'mesh' | 'solid' | 'ladder' | 'trigger';
  distance: number;
  point: [number, number, number];
  normal: [number, number, number] | null;
  planeDist: number | null;
  brushIndex: number;
  meshName?: string;
  materialName?: string;
  bspFace?: number | null;
  sourceTri?: number;
  textureName?: string;
  meshMeta?: {
    isTools: boolean;
    isNodraw: boolean;
    hasTexture: boolean;
    isWater: boolean;
    isTrans: boolean;
    isLightEmissive: boolean;
  };
  triggerTarget?: string;
  triggerDestIdx?: number;
  triggerClassname?: string;
  triggerSpawnflags?: number;
  triggerStartDisabled?: boolean;
}
