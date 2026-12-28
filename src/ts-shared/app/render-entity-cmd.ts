/** 主线程 → 渲染 Worker 的实体同步命令（纯类型；渲染 SAB 协议与共享基座共用）。 */
import type { ColorCorrectionChange, TonemapChange, WorldTextUpdate } from '../entity/types.js';

import type { WorldVec3 } from '../coords.js';

export interface LightingAnchor {
  entity: number;
  origin: WorldVec3;
}

export type RenderEntityCmd =
  | { kind: 'brush-hidden'; entity: number; hidden: boolean }
  | { kind: 'brush-offset'; entity: number; offset: [number, number, number] }
  | { kind: 'brush-rotation'; entity: number; angles: [number, number, number] }
  | { kind: 'brush-clone'; lighting?: LightingAnchor; srcEntity: number; dstEntity: number; anchors?: readonly [number | null, number | null]; offset: [number, number, number]; rotation?: [number, number, number]; pivot?: [number, number, number] }
  | { kind: 'brush-remove'; entity: number }
  | { kind: 'sprite-visible'; entity: number; visible: boolean }
  | { kind: 'beam-width' | 'smoke-size' | 'smoke-opacity'; entity: number; size: number }
  | { kind: 'beam-visible'; entity: number; visible: boolean }
  | { kind: 'dlight-active'; entity: number; active: boolean }
  | { kind: 'lightstyle'; style: number; pattern: string }
  | { kind: 'particle-active'; entity: number; active: boolean }
  | { kind: 'smoke-active'; entity: number; active: boolean }
  | { kind: 'worldtext'; entity: number; update: WorldTextUpdate }
  | { kind: 'script-overlay'; material: string | null }
  | { kind: 'color-correction'; change: ColorCorrectionChange }
  | { kind: 'tonemap'; change: TonemapChange }
  | { kind: 'round-reset' }
  | { kind: 'laser-clips'; fractions: number[] };
