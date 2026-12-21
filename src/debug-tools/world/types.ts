/** debug 侧 WASM 导出 JSON 的类型面。 */

export interface WasmTriMesh {
  name: string;
  vertices: [number, number, number][];
  indices: [number, number, number][];
  min: [number, number, number];
  max: [number, number, number];
}

export interface WasmBrushPlane {
  normal: [number, number, number];
  dist: number;
  is_real_face: boolean;
  is_bevel: boolean;
}

export interface WasmBrush {
  planes: WasmBrushPlane[];
  min: [number, number, number];
  max: [number, number, number];
  is_ladder: boolean;
  is_solid: boolean;
}

export interface WasmSpawnPoint {
  classname: string;
  origin: [number, number, number];
  angles: [number, number, number];
  origin_raw: string;
  angles_raw: string | null;
}

export interface WasmSpawnReport {
  spawn_points: WasmSpawnPoint[];
  total: number;
  primary: number | null;
}

export interface WasmTeleportDest {
  index: number;
  targetname: string;
  origin: [number, number, number];
  angles: [number, number, number];
  origin_raw: string;
  angles_raw: string | null;
}

export interface WasmTeleportTrigger {
  index: number;
  classname: string;
  target: string;
  origin: [number, number, number];
  model: string | null;
  model_mins: [number, number, number] | null;
  model_maxs: [number, number, number] | null;
  model_planes?: [number, number, number, number][] | null;
  spawnflags: number;
  start_disabled: boolean;
  origin_raw: string;
  model_raw: string | null;
}

export interface WasmTeleportLink {
  trigger_idx: number;
  dest_idx: number;
}

export interface WasmTeleportReport {
  teleports: WasmTeleportDest[];
  triggers: WasmTeleportTrigger[];
  links: WasmTeleportLink[];
  total_triggers: number;
  total_dests: number;
  total_links: number;
  orphan_triggers: number;
  orphan_dests: number;
}

export type { WasmPvsNode, WasmPvsLeaf, WasmPvsData } from '../../ts-shared/world/types.js';

export interface WasmBspMetadata {
  schema_version: number;
  magic: string;
  map_name: string;
  num_models: number;
  num_faces: number;
  num_original_faces: number;
  num_vertices: number;
  num_edges: number;
  num_textures_data: number;
  num_textures_info: number;
  num_displacements: number;
  num_entities: number;
  num_static_props: number;
  num_brushes: number;
  num_leaves: number;
  num_nodes: number;
  packed_files: number;
}

export interface ColliderFilter {
  include_ladder?: boolean;
  include_solid?: boolean;
  min_brush_volume?: number;
  skip_sky?: boolean;
  skip_nodraw?: boolean;
}

export const DEFAULT_COLLIDER_FILTER: Required<ColliderFilter> = {
  include_ladder: true,
  include_solid: true,
  min_brush_volume: 0,
  skip_sky: false,
  skip_nodraw: false,
};
