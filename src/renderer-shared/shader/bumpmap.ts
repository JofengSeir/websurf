/** `$bumpmap`（法线贴图）纹理收集与查询模块；实际法线扰动已并入 TSL `createSourceSurfaceMaterial`。 */
import * as THREE from 'three';

const BUMP_TEXTURE_KEY = 'vbsp_bumpmap';
const bumpByTexIndex = new Map<number, THREE.Texture>();
const bumpByFallbackKey = new Map<string, THREE.Texture>();

interface TextureDependencyParser {
  getDependency(type: string, index: number): Promise<unknown>;
}

function materialsOf(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function keyOf(material: THREE.Material): string {
  const map = (material as THREE.MeshBasicMaterial).map;
  return map ? 'tex:' + map.uuid : 'mat:' + material.uuid;
}

export function getCollectedBumpTextureForMaterial(material: THREE.Material): THREE.Texture | undefined {
  const idx = (material.userData as Record<string, unknown> | undefined)?.[BUMP_TEXTURE_KEY];
  if (typeof idx === 'number') {
    const byIdx = bumpByTexIndex.get(idx);
    if (byIdx) return byIdx;
  }
  return bumpByFallbackKey.get(keyOf(material));
}

export function getCollectedBumpTexture(index: number): THREE.Texture | undefined {
  return bumpByTexIndex.get(index);
}

export async function collectBumpTextures(
  gltf: unknown,
  root: THREE.Object3D,
  maxAnisotropy = 1,
): Promise<number> {
  const parser = (gltf as { parser?: TextureDependencyParser } | null)?.parser;
  if (!parser) return 0;
  const wanted = new Map<string, number>();
  const wantedIndices = new Set<number>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const material of materialsOf(mesh)) {
      const index = (material.userData as Record<string, unknown> | undefined)?.[BUMP_TEXTURE_KEY];
      if (typeof index === 'number') {
        wanted.set(keyOf(material), index);
        wantedIndices.add(index);
      }
    }
  });
  const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
  let collected = 0;
  for (const index of wantedIndices) {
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
      bumpByTexIndex.set(index, texture);
      collected++;
    } catch {
      // 解析失败则退回无凹凸细节
    }
  }
  for (const [key, index] of wanted) {
    const tex = bumpByTexIndex.get(index);
    if (tex) bumpByFallbackKey.set(key, tex);
  }
  return collected;
}

/** 兼容入口：凹凸法线扰动已统一并入 TSL `createSourceSurfaceMaterial`。 */
export function applyBumpToMaterial(
  _material: THREE.Material,
  _bump: THREE.Texture,
  _strength?: number,
): void {}

/** 兼容入口：凹凸法线扰动已统一并入 TSL `createSourceSurfaceMaterial`。 */
export function applyBumpShaders(_root: THREE.Object3D): number {
  return 0;
}

export function resetBumpTextures(): void {
  bumpByTexIndex.clear();
  bumpByFallbackKey.clear();
}
