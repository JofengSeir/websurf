/** Source `Refract` 着色器通用渲染实现（基于 TSL `createRefractNodeMaterial`）。 */
import * as THREE from 'three';
import { getReflectionEnvMap } from './lightmap/state.js';
import { computeMeshWorldCenter, findNearestLocalCubemap } from '../environment/local-cubemaps.js';
import { getSharedRefractionUniforms, registerRefractMesh } from './water/refract-underwater.js';
import { createRefractNodeMaterial } from '../tsl/fx-materials.js';

const REFRACT_KEY = 'vbsp_refract';

interface RefractExtras {
  normalTex?: number | null;
  refractAmount?: number;
  refractTint?: [number, number, number];
  blurAmount?: number;
  scale?: [number, number];
  scroll?: [number, number];
  envmapTint?: [number, number, number] | null;
}

interface ActiveRefractHandle {
  timeUniform: { value: number };
  setRefractTexture(tex: THREE.Texture | null): void;
  setEnvMap(tex: THREE.CubeTexture | null): void;
  wantsEnv: boolean;
  hasLocalEnv: boolean;
  lastEnv: THREE.Texture | null;
  lastRefr: THREE.Texture | null;
}

const normalTexByIndex = new Map<number, THREE.Texture>();
const activeHandles: ActiveRefractHandle[] = [];

interface TextureDependencyParser {
  getDependency(type: string, index: number): Promise<unknown>;
}

function refractMaterialsOf(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function readRefractExtras(material: THREE.Material): RefractExtras | null {
  const raw = (material.userData as Record<string, unknown> | undefined)?.[REFRACT_KEY];
  if (!raw || typeof raw !== 'object') return null;
  return raw as RefractExtras;
}

export async function collectRefractTextures(
  gltf: unknown,
  root: THREE.Object3D,
  maxAnisotropy = 1,
): Promise<number> {
  const parser = (gltf as { parser?: TextureDependencyParser } | null)?.parser;
  if (!parser) return 0;
  const wanted = new Set<number>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const material of refractMaterialsOf(mesh)) {
      const ex = readRefractExtras(material);
      if (ex && typeof ex.normalTex === 'number') wanted.add(ex.normalTex);
    }
  });
  const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
  let collected = 0;
  for (const index of wanted) {
    if (normalTexByIndex.has(index)) continue;
    try {
      const texture = (await parser.getDependency('texture', index)) as THREE.Texture | null;
      if (!texture) continue;
      texture.colorSpace = THREE.NoColorSpace;
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      if (aniso > 1 && texture.anisotropy < aniso) {
        texture.anisotropy = aniso;
      }
      texture.needsUpdate = true;
      normalTexByIndex.set(index, texture);
      collected++;
    } catch {
      // 解析失败时走程序化法线回退
    }
  }
  return collected;
}

function makeRefractMaterial(
  src: THREE.Material,
  ex: RefractExtras,
  hasVertNormal: boolean,
  localEnvMap: THREE.CubeTexture | null,
): THREE.Material {
  const shared = getSharedRefractionUniforms();
  const normalTex = typeof ex.normalTex === 'number' ? (normalTexByIndex.get(ex.normalTex) ?? null) : null;
  const envMapRaw = localEnvMap ?? getReflectionEnvMap();
  const envMap = envMapRaw && (envMapRaw as THREE.CubeTexture).isCubeTexture ? (envMapRaw as THREE.CubeTexture) : null;
  const scrollX = ex.scroll?.[0] ?? 0;
  const scrollY = ex.scroll?.[1] ?? 0;
  const isStaticModel = Math.hypot(scrollX, scrollY) <= 1e-4 && hasVertNormal;
  const hasExplicitEnv = Boolean(ex.envmapTint);
  const wantsEnv = hasExplicitEnv || isStaticModel;
  const envTint: [number, number, number] = Array.isArray(ex.envmapTint) && ex.envmapTint.length >= 3
    ? [ex.envmapTint[0], ex.envmapTint[1], ex.envmapTint[2]]
    : (isStaticModel ? [0.38, 0.46, 0.54] : [0.5, 0.5, 0.5]);
  const tint: [number, number, number] = Array.isArray(ex.refractTint) && ex.refractTint.length >= 3
    ? [ex.refractTint[0], ex.refractTint[1], ex.refractTint[2]]
    : [1, 1, 1];

  const built = createRefractNodeMaterial({
    normalMap: normalTex,
    refractTexture: shared.refrTex.value,
    envMap: wantsEnv ? envMap : null,
    envTint,
    tint,
    amount: typeof ex.refractAmount === 'number' ? ex.refractAmount : 0.085,
    scale: [ex.scale?.[0] ?? 1, ex.scale?.[1] ?? 1],
    scroll: [scrollX, scrollY],
  });

  const mat = built.material;
  mat.depthWrite = isStaticModel;
  mat.side = isStaticModel ? THREE.FrontSide : THREE.DoubleSide;
  mat.name = src.name;
  mat.userData = { ...(src.userData ?? {}), __vbspReplacedMaterial: src };
  (mat as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject = true;

  activeHandles.push({
    timeUniform: built.timeUniform,
    setRefractTexture: built.setRefractTexture,
    setEnvMap: built.setEnvMap,
    wantsEnv,
    hasLocalEnv: localEnvMap !== null,
    lastEnv: wantsEnv ? envMap : null,
    lastRefr: shared.refrTex.value,
  });
  return mat;
}

export function advanceRefractAnimation(): void {
  if (activeHandles.length === 0) return;
  const t = typeof performance !== 'undefined' ? performance.now() / 1000 : 0;
  const shared = getSharedRefractionUniforms();
  const curRefr = shared.refrOn.value > 0.5 ? shared.refrTex.value : null;
  const envRaw = getReflectionEnvMap();
  const envCube = envRaw && (envRaw as THREE.CubeTexture).isCubeTexture ? (envRaw as THREE.CubeTexture) : null;

  for (let i = 0; i < activeHandles.length; i++) {
    const h = activeHandles[i];
    h.timeUniform.value = t;
    if (h.lastRefr !== curRefr) {
      h.setRefractTexture(curRefr);
      h.lastRefr = curRefr;
    }
    if (h.wantsEnv && !h.hasLocalEnv && envCube && h.lastEnv !== envCube) {
      h.setEnvMap(envCube);
      h.lastEnv = envCube;
    }
  }
}

export function resetRefractTextures(): void {
  for (const tex of normalTexByIndex.values()) {
    tex.dispose();
  }
  normalTexByIndex.clear();
  activeHandles.length = 0;
}

export function applyRefractShaders(root: THREE.Object3D): number {
  if ((globalThis as { __vbspRefractOff?: unknown }).__vbspRefractOff === true) return 0;
  const replacements = new Map<string, THREE.Material>();
  const hasNormAttr = (mesh: THREE.Mesh): boolean =>
    Boolean((mesh.geometry as THREE.BufferGeometry | undefined)?.getAttribute('normal'));
  let slots = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = refractMaterialsOf(mesh);
    const hasNorm = hasNormAttr(mesh);
    let hasRefract = false;
    let meshCenter: THREE.Vector3 | null = null;
    for (let i = 0; i < mats.length; i++) {
      const m = mats[i];
      if (!m) continue;
      if ((m as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject) {
        hasRefract = true;
        continue;
      }
      const ex = readRefractExtras(m);
      if (!ex) continue;
      if (!meshCenter) meshCenter = computeMeshWorldCenter(mesh);
      const localCm = findNearestLocalCubemap(meshCenter);
      const key = `${m.uuid}|n${hasNorm ? 1 : 0}|cm${localCm?.id ?? -1}`;
      let repl = replacements.get(key);
      if (!repl) {
        repl = makeRefractMaterial(m, ex, hasNorm, localCm?.texture ?? null);
        replacements.set(key, repl);
      }
      if (Array.isArray(mesh.material)) mesh.material[i] = repl;
      else mesh.material = repl;
      hasRefract = true;
      slots++;
    }
    if (hasRefract) registerRefractMesh(mesh);
  });
  if (slots > 0) {
    console.info(`[refract] Refract TSL 材质替换：${replacements.size} 材质 / ${slots} 槽`);
  }
  return slots;
}
