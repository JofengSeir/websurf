/** Source `$detail` 微细节纹理收集与查询模块；实际叠加已并入 TSL `createSourceSurfaceMaterial`。 */
import * as THREE from 'three';

const DETAIL_KEY = 'vbsp_detail';

interface DetailExtras {
  tex: number;
  scale?: number;
  factor?: number;
  mode?: number;
}

export interface DetailEntry {
  texture: THREE.Texture;
  scale: number;
  factor: number;
  mode: number;
}

const detailByKey = new Map<string, DetailEntry>();

interface TextureDependencyParser {
  getDependency(type: string, index: number): Promise<unknown>;
}

function detailMaterialsOf(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function detailKeyOf(material: THREE.Material): string {
  const map = (material as THREE.MeshBasicMaterial).map;
  return map ? 'tex:' + map.uuid : 'mat:' + material.uuid;
}

function readDetailExtras(material: THREE.Material): DetailExtras | null {
  const raw = (material.userData as Record<string, unknown> | undefined)?.[DETAIL_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Partial<DetailExtras>;
  if (typeof rec.tex !== 'number') return null;
  return {
    tex: rec.tex,
    scale: typeof rec.scale === 'number' && rec.scale > 0 ? rec.scale : 4.0,
    factor: typeof rec.factor === 'number' ? Math.max(0, Math.min(2, rec.factor)) : 1.0,
    mode: typeof rec.mode === 'number' ? Math.max(0, Math.round(rec.mode)) : 0,
  };
}

export function getCollectedDetailForMaterial(material: THREE.Material): DetailEntry | undefined {
  return detailByKey.get(detailKeyOf(material));
}

export async function collectDetailTextures(
  gltf: unknown,
  root: THREE.Object3D,
  maxAnisotropy = 1,
): Promise<number> {
  const parser = (gltf as { parser?: TextureDependencyParser } | null)?.parser;
  if (!parser) return 0;
  const wanted = new Map<string, DetailExtras>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const material of detailMaterialsOf(mesh)) {
      const ex = readDetailExtras(material);
      if (ex) wanted.set(detailKeyOf(material), ex);
    }
  });
  const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
  const loadedByIndex = new Map<number, THREE.Texture>();
  let collected = 0;
  for (const [key, ex] of wanted) {
    try {
      let texture = loadedByIndex.get(ex.tex);
      if (!texture) {
        const loaded = (await parser.getDependency('texture', ex.tex)) as THREE.Texture | null;
        if (!loaded) continue;
        loaded.colorSpace = THREE.NoColorSpace;
        loaded.wrapS = THREE.RepeatWrapping;
        loaded.wrapT = THREE.RepeatWrapping;
        if (aniso > 1 && loaded.anisotropy < aniso) {
          loaded.anisotropy = aniso;
        }
        loaded.needsUpdate = true;
        loadedByIndex.set(ex.tex, loaded);
        texture = loaded;
      }
      detailByKey.set(key, {
        texture,
        scale: ex.scale ?? 4.0,
        factor: ex.factor ?? 1.0,
        mode: ex.mode ?? 0,
      });
      collected++;
    } catch {
      // 解析失败则跳过细节纹理
    }
  }
  return collected;
}

/** 兼容入口：`$detail` 叠加已统一并入 TSL `createSourceSurfaceMaterial`。 */
export function applyDetailToMaterial(_material: THREE.Material, _entry: DetailEntry): void {}

/** 兼容入口：`$detail` 叠加已统一并入 TSL `createSourceSurfaceMaterial`。 */
export function applyDetailShaders(_root: THREE.Object3D): number {
  return 0;
}

export function resetDetailTextures(): void {
  detailByKey.clear();
}
