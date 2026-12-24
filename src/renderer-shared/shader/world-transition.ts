/** `WorldVertexTransition` 纹理收集与查询模块；实际双贴图混合已并入 TSL `createSourceSurfaceMaterial`。 */
import * as THREE from 'three';

const SECOND_TEXTURE_KEY = 'vbsp_basetexture2';
const TRANSFORM2_KEY = 'vbsp_basetexturetransform2';
const BLENDMOD_KEY = 'vbsp_blendmodulate';
const SEAMLESS_KEY = 'vbsp_seamless_scale';

export interface WvtUvTransform {
  center: [number, number];
  scale: [number, number];
  rotate: number;
  translate: [number, number];
}

export interface WorldTransitionOptions {
  blendModulate?: THREE.Texture | 'base' | null;
  seamlessScale?: number;
  ssbumpTex?: THREE.Texture | null;
  transform2?: WvtUvTransform | null;
}

export interface WorldTransitionData {
  secondMap: THREE.Texture;
  blendModulate?: THREE.Texture | 'base' | null;
  seamlessScale?: number;
  transform2?: WvtUvTransform | null;
}

function parseTransform2(raw: unknown): WvtUvTransform | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const c = Array.isArray(obj.center) && obj.center.length === 2 ? obj.center : [0.5, 0.5];
  const s = Array.isArray(obj.scale) && obj.scale.length === 2 ? obj.scale : [1, 1];
  const r = typeof obj.rotate === 'number' && Number.isFinite(obj.rotate) ? obj.rotate : 0;
  const t = Array.isArray(obj.translate) && obj.translate.length === 2 ? obj.translate : [0, 0];
  const cx = Number(c[0]), cy = Number(c[1]);
  const sx = Number(s[0]), sy = Number(s[1]);
  const tx = Number(t[0]), ty = Number(t[1]);
  if (![cx, cy, sx, sy, tx, ty].every(Number.isFinite)) return null;
  if (Math.abs(sx - 1) < 1e-6 && Math.abs(sy - 1) < 1e-6 && Math.abs(r) < 1e-6 && Math.abs(tx) < 1e-6 && Math.abs(ty) < 1e-6) {
    return null;
  }
  return { center: [cx, cy], scale: [sx, sy], rotate: r, translate: [tx, ty] };
}

const wvtSecondByFirstTexture = new Map<string, THREE.Texture>();
const wvtSecondByIndex = new Map<number, THREE.Texture>();
const wvtBlendModByIndex = new Map<number, THREE.Texture>();

interface WvtTextureDependencyParser {
  getDependency(type: string, index: number): Promise<unknown>;
}

function wvtMaterialsOf(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function wvtKeyOf(material: THREE.Material): string {
  const map = (material as THREE.MeshBasicMaterial).map;
  return map ? 'tex:' + map.uuid : 'mat:' + material.uuid;
}

export function getCollectedWorldTransitionForMaterial(material: THREE.Material): WorldTransitionData | undefined {
  const ud = (material.userData ?? {}) as Record<string, unknown>;
  const secondIdx = ud[SECOND_TEXTURE_KEY];
  const secondMap =
    (typeof secondIdx === 'number' ? wvtSecondByIndex.get(secondIdx) : undefined)
    ?? wvtSecondByFirstTexture.get(wvtKeyOf(material));
  if (!secondMap) return undefined;

  const bmRaw = ud[BLENDMOD_KEY];
  const blendModulate: THREE.Texture | 'base' | null =
    bmRaw === 'base'
      ? 'base'
      : typeof bmRaw === 'number'
        ? (wvtBlendModByIndex.get(bmRaw) ?? null)
        : null;
  const seamlessRaw = ud[SEAMLESS_KEY];
  const seamlessScale =
    typeof seamlessRaw === 'number' && Number.isFinite(seamlessRaw) && seamlessRaw > 0
      ? seamlessRaw
      : undefined;
  const transform2 = seamlessScale ? null : parseTransform2(ud[TRANSFORM2_KEY]);
  return { secondMap, blendModulate, seamlessScale, transform2 };
}

export async function collectWorldTransitionTextures(
  gltf: unknown,
  root: THREE.Object3D,
  maxAnisotropy = 1,
): Promise<number> {
  const parser = (gltf as { parser?: WvtTextureDependencyParser } | null)?.parser;
  if (!parser) return 0;
  const wantedSecond = new Map<string, number>();
  const wantedSecondIdx = new Set<number>();
  const wantedBlendModIdx = new Set<number>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const material of wvtMaterialsOf(mesh)) {
      const ud = material.userData as Record<string, unknown> | undefined;
      const index = ud?.[SECOND_TEXTURE_KEY];
      if (typeof index === 'number') {
        wantedSecond.set(wvtKeyOf(material), index);
        wantedSecondIdx.add(index);
      }
      const bmIndex = ud?.[BLENDMOD_KEY];
      if (typeof bmIndex === 'number') wantedBlendModIdx.add(bmIndex);
    }
  });
  const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
  let collected = 0;
  for (const index of wantedSecondIdx) {
    try {
      const texture = (await parser.getDependency('texture', index)) as THREE.Texture | null;
      if (!texture) continue;
      if (aniso > 1 && texture.anisotropy < aniso) {
        texture.anisotropy = aniso;
        texture.needsUpdate = true;
      }
      wvtSecondByIndex.set(index, texture);
      collected++;
    } catch {
      // 解析失败只说明这张第二贴图用不上，画面退回第一贴图
    }
  }
  for (const [key, index] of wantedSecond) {
    const tex = wvtSecondByIndex.get(index);
    if (tex) wvtSecondByFirstTexture.set(key, tex);
  }
  for (const index of wantedBlendModIdx) {
    try {
      const texture = (await parser.getDependency('texture', index)) as THREE.Texture | null;
      if (!texture) continue;
      if (aniso > 1 && texture.anisotropy < aniso) {
        texture.anisotropy = aniso;
        texture.needsUpdate = true;
      }
      wvtBlendModByIndex.set(index, texture);
    } catch {
      // 退回线性混合
    }
  }
  return collected;
}

/** 兼容入口：`WorldVertexTransition` 已统一并入 TSL `createSourceSurfaceMaterial`。 */
export function applyWorldTransitionToMaterial(
  _material: THREE.Material,
  _second: THREE.Texture,
  _opts?: WorldTransitionOptions,
): void {}

/** 兼容入口：`WorldVertexTransition` 已统一并入 TSL `createSourceSurfaceMaterial`。 */
export function applyWorldTransitionShaders(_root: THREE.Object3D): number {
  return 0;
}

export function resetWorldTransitionTextures(): void {
  wvtSecondByFirstTexture.clear();
  wvtSecondByIndex.clear();
  wvtBlendModByIndex.clear();
}
