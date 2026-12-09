/** Source `TextureScroll` proxy 的每帧推进（UV 周期/秒）。 */
import * as THREE from 'three';

export interface TextureScrollEntry {
  /** 被共享的贴图实例（同一贴图只推进一次）。 */
  map: THREE.Texture;
  /** 每秒滚动的 UV 周期数，`[u, v]`。 */
  rate: [number, number];
}

interface ScrollExtras {
  vbsp_texture_scroll?: [number, number];
}

function readScrollRate(material: THREE.Material): [number, number] | null {
  const raw = (material.userData as ScrollExtras | undefined)?.vbsp_texture_scroll;
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [u, v] = raw;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  if (u === 0 && v === 0) return null;
  return [u, v];
}

/** 收集场景里所有声明了 `TextureScroll` 的贴图。 */
export function collectTextureScrolls(root: THREE.Object3D): TextureScrollEntry[] {
  const seen = new Set<THREE.Texture>();
  const out: TextureScrollEntry[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      const rate = readScrollRate(material);
      if (!rate) continue;
      const map = (material as THREE.MeshBasicMaterial).map;
      if (!map || seen.has(map)) continue;
      seen.add(map);
      map.wrapS = THREE.RepeatWrapping;
      map.wrapT = THREE.RepeatWrapping;
      map.needsUpdate = true;
      out.push({ map, rate });
    }
  });
  return out;
}

/** 推进所有滚动贴图的 offset。 */
export function updateTextureScrolls(entries: readonly TextureScrollEntry[], dt: number): void {
  if (dt <= 0) return;
  for (const entry of entries) {
    const { map, rate } = entry;
    map.offset.x = (map.offset.x + rate[0] * dt) % 1;
    map.offset.y = (map.offset.y + rate[1] * dt) % 1;
  }
}
