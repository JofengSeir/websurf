/** 离线烘焙静态光照的 three.js 侧落地：RGBExp32 图集解码着色器注入 + prop 三级光照路由。 */

export {
  VBSP_DECOMPRESS_LIGHTMAP_SAMPLE,
  VBSP_APPLY_LIGHTMAP,
  VBSP_LIGHTMAP_UNIFORM_DECLS,
  VBSP_AMBIENT_UNIFORM_DECLS,
  VERTEX_LIGHTING_ATTR,
} from './lightmap/glsl-chunks.js';

export { smoothVertexLighting, smoothVertexLightingBatch } from './lightmap/vertex-lighting.js';

export { setSpotScale, setSpotLights, setDLights } from './lightmap/dynamic-lights.js';
export type { SpotLightInput, DLightInput } from './lightmap/dynamic-lights.js';

export {
  installGamma22Output,
  readLightmapStage,
  LIGHTMAP_UV_CHANNEL_CORRECT,
  resolveLightmapUvChannel,
  loadLightmapAtlas,
  loadPropLightmapAtlas,
  loadPropLightmapAtlases,
  applyLightmapToMeshes,
  fullbrightUnlitLitMaterials,
} from './lightmap/material-patch.js';
export type { LightmapStage } from './lightmap/material-patch.js';

export {
  setVhvLinear,
  getVhvLinear,
  setStyleLightmapTexture,
  resetStyleLightmapTexture,
  setLightingMode,
  getLightingMode,
  LIGHTING_PRESENTATION_DEFAULTS,
  applyLightingPresentationDefaults,
  setLightFloor,
  setLightGamma,
  getLightGamma,
  setExposure,
  setMapExposureScale,
  setAmbientScale,
  setFogMaxDensity,
  setActiveFogMaxDensity,
  getMapFogMaxDensity,
  setWorldLightsPropCubeGainActive,
  setReflectionEnvMap,
  getReflectionEnvMapState,
} from './lightmap/state.js';
export type { LightingMode } from './lightmap/state.js';
