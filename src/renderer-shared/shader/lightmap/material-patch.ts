/**
 * 统一 TSL 表面光照装配层。
 * 将 GLB 图元按光照路径（World Lightmap / `.ppl` / `.vhv` / `ambientCube` / 实例化 `ambientCube` / Fullbright）
 * 统一路由到 `createSourceSurfaceMaterial`，同时挂载 WVT、`$detail`、`$bumpmap` 与 `$envmap`。
 */
import * as THREE from 'three';
import type { GLTF, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  PROP_LIGHTMAP_UV_ATTR,
  VERTEX_LIGHTING_ATTR,
} from './glsl-chunks.js';
import {
  effectivePropCubeGain,
  getReflectionEnvMap,
  readDebugAlbedoOnly,
  readDebugLightmapOnly,
  readDebugTexLinear,
  readVertexLightingOff,
  registerInjectedMaterial,
} from './state.js';
import { decodeRgbExp32AtlasToHalfFloat } from '../../tsl/shared-uniforms.js';
import {
  createSourceSurfaceMaterial,
  type AmbientCubeUniformHandle,
  type SourceSurfaceSpec,
} from '../../tsl/source-surface.js';
import { getCollectedBumpTextureForMaterial } from '../bumpmap.js';
import { getCollectedDetailForMaterial } from '../detail.js';
import { getCollectedWorldTransitionForMaterial } from '../world-transition.js';
import { computeMeshWorldCenter, findNearestLocalCubemap, hasLocalCubemaps } from '../../environment/local-cubemaps.js';

export type LightmapStage =
  | 'auto'
  | 'off'
  | 'broken'
  | 'native'
  | 'channel0'
  | 'channel1'
  | 'noinject';

const LIGHTMAP_STAGES: readonly LightmapStage[] = [
  'off',
  'broken',
  'native',
  'channel0',
  'channel1',
  'noinject',
];

export const LIGHTMAP_UV_CHANNEL_CORRECT = 1;

/** 兼容入口：TSL/WebGPURenderer 输出链路自动遵循 renderer.outputColorSpace。 */
export function installGamma22Output(): void {}

export function readLightmapStage(): LightmapStage {
  const g = globalThis as { __vbspLightmapStage?: unknown };
  const v = g.__vbspLightmapStage;
  return typeof v === 'string' && (LIGHTMAP_STAGES as readonly string[]).includes(v)
    ? (v as LightmapStage)
    : 'auto';
}

export function resolveLightmapUvChannel(): number {
  const stage = readLightmapStage();
  if (stage === 'channel0') return 0;
  if (stage === 'channel1') return 1;
  return LIGHTMAP_UV_CHANNEL_CORRECT;
}

/** 从 GLB 加载 lightmap atlas；支持时一次性解码为线性 HalfFloat 纹理。 */
export async function loadLightmapAtlas(
  parser: GLTFParser,
  gltf: GLTF,
): Promise<THREE.Texture | null> {
  const assetExtras = (gltf.asset?.extras ?? {}) as Record<string, unknown>;
  const sceneExtras = (gltf.scene?.userData?.extras ?? {}) as Record<string, unknown>;
  const assetLightmap = assetExtras.lightmap as { textureIndex?: number } | undefined;
  const sceneLightmap = sceneExtras.lightmap as { textureIndex?: number } | undefined;
  const textureIndex = assetLightmap?.textureIndex ?? sceneLightmap?.textureIndex;

  if (textureIndex === undefined || textureIndex === null || textureIndex < 0) {
    return null;
  }

  let texture: THREE.Texture;
  try {
    texture = await parser.loadTexture(textureIndex);
  } catch (err) {
    console.error('[lightmap-shader] 加载 atlas 纹理失败:', err);
    return null;
  }

  const halfFloat = decodeRgbExp32AtlasToHalfFloat(texture);
  if (halfFloat) {
    halfFloat.userData.__vbspHalfFloat = true;
    texture.dispose();
    return halfFloat;
  }

  texture.name = '__vbsp_lightmap_atlas__';
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

export async function loadPropLightmapAtlases(
  parser: GLTFParser,
  gltf: GLTF,
): Promise<THREE.Texture[]> {
  const assetExtras = (gltf.asset?.extras ?? {}) as Record<string, unknown>;
  const sceneExtras = (gltf.scene?.userData?.extras ?? {}) as Record<string, unknown>;
  const propLm = (assetExtras.propLightmap ?? sceneExtras.propLightmap) as
    | { textureIndex?: number; textureIndices?: number[] }
    | undefined;
  const indices = Array.isArray(propLm?.textureIndices) && propLm.textureIndices.length > 0
    ? propLm.textureIndices.filter((n): n is number => typeof n === 'number' && n >= 0)
    : typeof propLm?.textureIndex === 'number' && propLm.textureIndex >= 0
      ? [propLm.textureIndex]
      : [];
  if (indices.length === 0) return [];
  const out: THREE.Texture[] = [];
  for (let i = 0; i < indices.length; i++) {
    let texture: THREE.Texture;
    try {
      texture = await parser.loadTexture(indices[i]);
    } catch (err) {
      console.error(`[lightmap-shader] 加载 prop lightmap atlas 第 ${i} 页纹理失败:`, err);
      continue;
    }
    texture.name = i === 0 ? '__vbsp_prop_lightmap_atlas__' : `__vbsp_prop_lightmap_atlas_${i}__`;
    texture.colorSpace = THREE.NoColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.generateMipmaps = false;
    texture.flipY = false;
    texture.needsUpdate = true;
    out.push(texture);
  }
  return out;
}

export async function loadPropLightmapAtlas(
  parser: GLTFParser,
  gltf: GLTF,
): Promise<THREE.Texture | null> {
  const pages = await loadPropLightmapAtlases(parser, gltf);
  return pages[0] ?? null;
}

export type AmbientCubeUniform = AmbientCubeUniformHandle;

const ambCubeUniformByMat = new WeakMap<THREE.Material, AmbientCubeUniform>();

export function getAmbientCubeUniform(mat: THREE.Material): AmbientCubeUniform | undefined {
  return ambCubeUniformByMat.get(mat);
}

function resolveEnvMapForMesh(mesh: THREE.Mesh, srcMat: THREE.Material): THREE.CubeTexture | null {
  const ud = (srcMat.userData ?? {}) as Record<string, unknown>;
  const existing = (srcMat as { envMap?: THREE.Texture | null }).envMap;
  if (existing && (existing as THREE.CubeTexture).isCubeTexture) {
    return existing as THREE.CubeTexture;
  }
  if (!ud.vbsp_envmap && !hasLocalCubemaps()) return null;
  if (hasLocalCubemaps()) {
    const center = computeMeshWorldCenter(mesh);
    const local = findNearestLocalCubemap(center);
    if (local?.texture) return local.texture;
  }
  const fallback = getReflectionEnvMap();
  return fallback && (fallback as THREE.CubeTexture).isCubeTexture ? (fallback as THREE.CubeTexture) : null;
}

function surfaceExtrasOf(mesh: THREE.Mesh, srcMat: THREE.Material): Pick<
  SourceSurfaceSpec,
  | 'secondMap'
  | 'blendModulate'
  | 'seamlessScale'
  | 'transform2'
  | 'detailMap'
  | 'detailScale'
  | 'detailFactor'
  | 'detailMode'
  | 'bumpMap'
  | 'ssbump'
  | 'envMap'
  | 'envmapMaskMode'
  | 'envContrast'
  | 'envSat'
  | 'reflectivity'
> {
  const ud = (srcMat.userData ?? {}) as Record<string, unknown>;
  const wvt = getCollectedWorldTransitionForMaterial(srcMat);
  const detail = getCollectedDetailForMaterial(srcMat);
  const bumpMap = getCollectedBumpTextureForMaterial(srcMat);
  const rawEp = ud.vbsp_envmap_params;
  const envContrast = Array.isArray(rawEp) && typeof rawEp[0] === 'number' ? rawEp[0] : 0.0;
  const envSat = Array.isArray(rawEp) && typeof rawEp[1] === 'number' ? rawEp[1] : 1.0;
  const maskMode: 0 | 1 | 2 =
    ud.vbsp_envmap_mask === 'bump_alpha' ? 2 : ud.vbsp_envmap_mask === 'base_alpha' ? 1 : 0;
  const rawEnv = ud.vbsp_envmap as { reflectivity?: number } | undefined;
  const reflectivity =
    typeof rawEnv?.reflectivity === 'number'
      ? rawEnv.reflectivity
      : typeof (srcMat as { reflectivity?: number }).reflectivity === 'number'
        ? (srcMat as { reflectivity?: number }).reflectivity
        : 0.35;

  return {
    secondMap: wvt?.secondMap ?? null,
    blendModulate: wvt?.blendModulate ?? null,
    seamlessScale: wvt?.seamlessScale,
    transform2: wvt?.transform2 ?? null,
    detailMap: detail?.texture ?? null,
    detailScale: detail?.scale,
    detailFactor: detail?.factor,
    detailMode: detail?.mode,
    bumpMap: bumpMap ?? null,
    ssbump: ud.vbsp_ssbump === true,
    envMap: ud.vbsp_envmap ? resolveEnvMapForMesh(mesh, srcMat) : null,
    envmapMaskMode: maskMode,
    envContrast,
    envSat,
    reflectivity,
  };
}

function buildMatKey(
  prefix: string,
  firstOrig: THREE.Material,
  origMap: THREE.Texture | null,
  origColor: THREE.Color,
  extra = '',
): string {
  const s = firstOrig as THREE.Material & {
    alphaTest?: number;
    side?: number;
    depthWrite?: boolean;
    blending?: number;
    alphaMap?: THREE.Texture | null;
  };
  return [
    prefix,
    origMap ? origMap.uuid : '-',
    origColor.getHexString(),
    firstOrig.transparent ? '1' : '0',
    String(firstOrig.opacity ?? 1),
    String(s.alphaTest ?? 0),
    String(s.side ?? 0),
    String(s.depthWrite ?? true),
    String(s.blending ?? THREE.NormalBlending),
    s.alphaMap ? s.alphaMap.uuid : '-',
    (firstOrig.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe ? 'wf' : '-',
    extra,
    JSON.stringify(firstOrig.userData ?? {}),
  ].join('|');
}

function resolvePropLightmapRect(
  mesh: THREE.Mesh,
): { rect: readonly [number, number, number, number]; page: number } | undefined {
  let obj: THREE.Object3D | null = mesh;
  for (let depth = 0; depth < 16 && obj; depth++) {
    const ud = obj.userData as { propLightmapRect?: unknown; propLightmapPage?: unknown };
    const r = ud.propLightmapRect;
    if (Array.isArray(r) && r.length === 4) {
      const rawPage = Number(ud.propLightmapPage ?? 0);
      const page = Number.isInteger(rawPage) && rawPage >= 0 ? rawPage : 0;
      return { rect: [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])], page };
    }
    obj = obj.parent;
  }
  return undefined;
}

function attachPropLightmapUv(
  mesh: THREE.Mesh,
  rect: readonly [number, number, number, number],
): boolean {
  const geom = mesh.geometry as THREE.BufferGeometry | undefined;
  const uv = geom?.getAttribute('uv');
  if (!geom || !uv) return false;
  const cloned = geom.clone();
  const out = new Float32Array(uv.count * 2);
  const [u0, v0, du, dv] = rect;
  for (let i = 0; i < uv.count; i++) {
    const u = Math.min(1, Math.max(0, uv.getX(i)));
    const v = Math.min(1, Math.max(0, uv.getY(i)));
    out[i * 2] = u0 + u * du;
    out[i * 2 + 1] = v0 + v * dv;
  }
  cloned.setAttribute(PROP_LIGHTMAP_UV_ATTR, new THREE.BufferAttribute(out, 2));
  mesh.geometry = cloned;
  return true;
}

function resolveAmbientCube(mesh: THREE.Mesh): unknown {
  let obj: THREE.Object3D | null = mesh;
  for (let depth = 0; depth < 16 && obj; depth++) {
    const c = (obj.userData as { ambientCube?: unknown }).ambientCube;
    if (c !== undefined) return c;
    obj = obj.parent;
  }
  return undefined;
}

function markInjected(mat: THREE.Material): void {
  (mat as unknown as { __vbspLightmapInjected?: boolean }).__vbspLightmapInjected = true;
  registerInjectedMaterial(mat);
}

/** 将 lightmap 及统一线性 TSL 光照材质施加到 `scene` 子树。 */
export function applyLightmapToMeshes(
  scene: THREE.Object3D,
  atlasTexture: THREE.Texture | null,
  propAtlasTextures: THREE.Texture | readonly THREE.Texture[] | null = null,
): number {
  const propAtlases: readonly THREE.Texture[] = Array.isArray(propAtlasTextures)
    ? propAtlasTextures
    : propAtlasTextures
      ? [propAtlasTextures]
      : [];

  if (readLightmapStage() === 'off') {
    console.warn('[lightmap] stage=off（负控）：跳过 lightmap 施加');
    return 0;
  }

  const isNoInjectStage = readLightmapStage() === 'noinject';
  const atlasIsHalfFloat = Boolean(atlasTexture?.userData?.__vbspHalfFloat);
  const lmChannel = resolveLightmapUvChannel();

  let applied = 0;
  let fullbright = 0;
  let vertexLightingRouted = 0;
  let noLightmapRouted = 0;

  const lightmappedCache = new Map<string, THREE.Material>();
  const fullbrightCache = new Map<string, THREE.Material>();
  const vertexLightingCache = new Map<string, THREE.Material>();
  const propLightmapCache = new Map<string, THREE.Material>();

  const isUnlit = (mesh: THREE.Mesh): boolean => {
    const m = mesh.material as THREE.Material | THREE.Material[];
    const first = Array.isArray(m) ? m[0] : m;
    return (first?.userData as { unlit?: unknown } | undefined)?.unlit === true;
  };

  const hasVertexLightingAttr = (mesh: THREE.Mesh): boolean => {
    const g = mesh.geometry as THREE.BufferGeometry | undefined;
    return Boolean(g && g.getAttribute && g.getAttribute(VERTEX_LIGHTING_ATTR));
  };

  const firstMaterialOf = (mesh: THREE.Mesh): THREE.Material => {
    const m = mesh.material as THREE.Material | THREE.Material[];
    return Array.isArray(m) ? m[0] : m;
  };

  const basePropsOf = (firstOrig: THREE.Material) => {
    const origBasic = firstOrig as THREE.MeshBasicMaterial;
    const origMap = origBasic.map ?? null;
    const origColor = origBasic.color?.clone() ?? new THREE.Color(0xffffff);
    const alphaMap = origBasic.alphaMap ?? null;
    return { origMap, origColor, alphaMap };
  };

  const routeFullbright = (mesh: THREE.Mesh): void => {
    const firstOrig = firstMaterialOf(mesh);
    const { origMap, origColor, alphaMap } = basePropsOf(firstOrig);
    const unlit = isUnlit(mesh);

    const instCubes = (mesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh
      ? (mesh.userData as { __vbspInstancedAmbCubes?: Float32Array }).__vbspInstancedAmbCubes
      : undefined;
    if (!unlit && instCubes instanceof Float32Array && instCubes.length >= 18) {
      const count = Math.floor(instCubes.length / 18);
      if (count > 0) {
        const gain = effectivePropCubeGain();
        const texData = new Float32Array(6 * count * 4);
        for (let i = 0; i < count; i++) {
          const srcBase = i * 18;
          const dstBase = i * 24;
          for (let f = 0; f < 6; f++) {
            texData[dstBase + f * 4] = instCubes[srcBase + f * 3] * gain;
            texData[dstBase + f * 4 + 1] = instCubes[srcBase + f * 3 + 1] * gain;
            texData[dstBase + f * 4 + 2] = instCubes[srcBase + f * 3 + 2] * gain;
            texData[dstBase + f * 4 + 3] = 1.0;
          }
        }
        const cubeTex = new THREE.DataTexture(texData, 6, count, THREE.RGBAFormat, THREE.FloatType);
        cubeTex.minFilter = THREE.NearestFilter;
        cubeTex.magFilter = THREE.NearestFilter;
        cubeTex.generateMipmaps = false;
        cubeTex.needsUpdate = true;
        const { material } = createSourceSurfaceMaterial({
          sourceMaterial: firstOrig,
          map: origMap,
          color: origColor,
          alphaMap,
          lightMode: 'instanced-ambient-cube',
          instancedCubeTexture: cubeTex,
          ...surfaceExtrasOf(mesh, firstOrig),
        });
        (material.userData as Record<string, unknown>).__vbspAmbCubeTex = cubeTex;
        markInjected(material);
        mesh.material = material;
        fullbright++;
        return;
      }
    }

    if (!unlit && propAtlases.length > 0) {
      const placement = resolvePropLightmapRect(mesh);
      const pageTex = placement ? propAtlases[placement.page] : undefined;
      if (placement && pageTex && attachPropLightmapUv(mesh, placement.rect)) {
        const key = buildMatKey(`ppl:${placement.page}`, firstOrig, origMap, origColor);
        let mat = propLightmapCache.get(key);
        if (!mat) {
          mat = createSourceSurfaceMaterial({
            sourceMaterial: firstOrig,
            map: origMap,
            color: origColor,
            alphaMap,
            lightMode: 'prop-lightmap',
            propAtlasTexture: pageTex,
            ...surfaceExtrasOf(mesh, firstOrig),
          }).material;
          markInjected(mat);
          propLightmapCache.set(key, mat);
        }
        mesh.material = mat;
        fullbright++;
        return;
      }
    }

    if (!unlit && hasVertexLightingAttr(mesh) && !readVertexLightingOff()) {
      const key = buildMatKey('vhv', firstOrig, origMap, origColor);
      let mat = vertexLightingCache.get(key);
      if (!mat) {
        mat = createSourceSurfaceMaterial({
          sourceMaterial: firstOrig,
          map: origMap,
          color: origColor,
          alphaMap,
          lightMode: 'vertex-lighting',
          ...surfaceExtrasOf(mesh, firstOrig),
        }).material;
        markInjected(mat);
        vertexLightingCache.set(key, mat);
      }
      mesh.material = mat;
      vertexLightingRouted++;
      fullbright++;
      return;
    }

    const rawCube = unlit ? undefined : resolveAmbientCube(mesh);
    if (Array.isArray(rawCube) && rawCube.length === 18) {
      const { material, ambientCubeUniform } = createSourceSurfaceMaterial({
        sourceMaterial: firstOrig,
        map: origMap,
        color: origColor,
        alphaMap,
        lightMode: 'ambient-cube',
        ambientCube: rawCube as number[],
        ambientCubeGain: effectivePropCubeGain(),
        ...surfaceExtrasOf(mesh, firstOrig),
      });
      if (ambientCubeUniform) ambCubeUniformByMat.set(material, ambientCubeUniform);
      markInjected(material);
      mesh.material = material;
      fullbright++;
      return;
    }

    const key = buildMatKey('fb', firstOrig, origMap, origColor);
    let mat = fullbrightCache.get(key);
    if (!mat) {
      mat = createSourceSurfaceMaterial({
        sourceMaterial: firstOrig,
        map: origMap,
        color: origColor,
        alphaMap,
        lightMode: 'fullbright',
        ...surfaceExtrasOf(mesh, firstOrig),
      }).material;
      registerInjectedMaterial(mat);
      fullbrightCache.set(key, mat);
    }
    mesh.material = mat;
    fullbright++;
  };

  scene.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const geom = mesh.geometry as THREE.BufferGeometry;
    if (!geom) return;

    if (isUnlit(mesh)) {
      noLightmapRouted++;
      routeFullbright(mesh);
      return;
    }

    const hlGeom = (geom.userData as { hasLightmap?: unknown } | undefined)?.hasLightmap;
    const hlMesh = (mesh.userData as { hasLightmap?: unknown }).hasLightmap;
    const hasLightmap = hlGeom !== undefined ? hlGeom : hlMesh;
    if (hasLightmap === false || hasLightmap === undefined) {
      noLightmapRouted++;
      routeFullbright(mesh);
      return;
    }

    const hasUv1 = Boolean(geom.getAttribute('uv1'));
    const hasUv2 = Boolean(geom.getAttribute('uv2'));
    if (!hasUv1 && !hasUv2) {
      noLightmapRouted++;
      routeFullbright(mesh);
      return;
    }

    const firstOrig = firstMaterialOf(mesh);
    const debugLightmapOnly = readDebugLightmapOnly();
    const { origMap: rawMap, origColor, alphaMap } = basePropsOf(firstOrig);
    const origMap = debugLightmapOnly ? null : rawMap;
    if (origMap && readDebugTexLinear()) {
      origMap.colorSpace = THREE.LinearSRGBColorSpace;
    }

    const modeTag = isNoInjectStage ? 'noinject' : readDebugAlbedoOnly() ? 'albonly' : 'lm';
    const matKey = buildMatKey(
      modeTag,
      firstOrig,
      origMap,
      debugLightmapOnly ? new THREE.Color(0xffffff) : origColor,
      debugLightmapOnly ? 'lmonly' : 'map',
    );
    let newMat = lightmappedCache.get(matKey);
    if (!newMat) {
      const useLightmap = !isNoInjectStage && !readDebugAlbedoOnly() && atlasTexture !== null;
      const built = createSourceSurfaceMaterial({
        sourceMaterial: firstOrig,
        map: origMap,
        color: debugLightmapOnly ? new THREE.Color(0xffffff) : origColor,
        alphaMap,
        lightMode: useLightmap ? 'lightmap' : 'fullbright',
        atlasTexture: useLightmap ? atlasTexture : null,
        atlasIsHalfFloat,
        lightmapChannel: lmChannel,
        ...surfaceExtrasOf(mesh, firstOrig),
      });
      newMat = built.material;
      if (useLightmap) markInjected(newMat);
      else registerInjectedMaterial(newMat);
      lightmappedCache.set(matKey, newMat);
    }

    mesh.material = newMat;
    applied++;
  });

  // 终扫兜底：把未接管的非 NodeMaterial 统一收敛到 fullbright
  let fallbackRouted = 0;
  scene.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const first = firstMaterialOf(mesh);
    if (!first) return;
    if (
      (first as { isNodeMaterial?: boolean }).isNodeMaterial === true
      || first.type === 'MeshBasicMaterial'
    ) {
      return;
    }
    fallbackRouted++;
    routeFullbright(mesh);
  });

  if (fullbright > 0) {
    console.info(
      `[lightmap] fullbright mesh=${fullbright}（hasLightmap=false=${noLightmapRouted}，`
      + `vhv=${vertexLightingRouted}，兜底=${fallbackRouted}）`,
    );
  }

  return applied;
}

/** 装配后终扫：把任何仍带受光材质（`MeshStandardMaterial` 等）的 mesh 收敛到 fullbright。 */
export function fullbrightUnlitLitMaterials(scene: THREE.Object3D): number {
  let converted = 0;
  const dedup = new Map<string, THREE.Material>();
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const src = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (!src) return;
    if (
      (src as { isNodeMaterial?: boolean }).isNodeMaterial === true
      || src.type === 'MeshBasicMaterial'
      || src.type === 'ShaderMaterial'
      || src.type === 'RawShaderMaterial'
    ) {
      return;
    }
    const origBasic = src as THREE.MeshBasicMaterial;
    const key = `${origBasic.map?.uuid ?? '-'}|${origBasic.color?.getHexString() ?? 'ffffff'}|${src.transparent ? 1 : 0}|${src.opacity}`;
    let mat = dedup.get(key);
    if (!mat) {
      mat = createSourceSurfaceMaterial({
        sourceMaterial: src,
        map: origBasic.map ?? null,
        color: origBasic.color?.clone() ?? new THREE.Color(0xffffff),
        lightMode: 'fullbright',
      }).material;
      dedup.set(key, mat);
    }
    mesh.material = mat;
    converted++;
  });
  return converted;
}
