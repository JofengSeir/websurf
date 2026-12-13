/** Source `TextureScroll` 与 `AnimatedTexture` proxy 的每帧推进（UV 偏移 / filmstrip 切帧）。 */
import * as THREE from 'three';

export interface AnimatedTextureState {
  frames: number;
  fps: number;
  elapsed: number;
  lastFrame: number;
}

export interface TextureScrollEntry {
  /** 被共享的贴图实例（同一贴图只推进一次）。 */
  map: THREE.Texture;
  /** 每秒滚动的 UV 周期数，`[u, v]`（纯动画贴图时为 `[0, 0]`）。 */
  rate: [number, number];
  /** 多帧 VTF filmstrip 动画状态（`vbsp_animated_texture`）。 */
  anim?: AnimatedTextureState;
}

interface ScrollExtras {
  vbsp_texture_scroll?: [number, number];
  vbsp_animated_texture?: { frames?: number; fps?: number };
}

function readScrollRate(material: THREE.Material): [number, number] | null {
  const raw = (material.userData as ScrollExtras | undefined)?.vbsp_texture_scroll;
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [u, v] = raw;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  if (u === 0 && v === 0) return null;
  return [u, v];
}

function readAnimatedTexture(material: THREE.Material): { frames: number; fps: number } | null {
  const raw = (material.userData as ScrollExtras | undefined)?.vbsp_animated_texture;
  if (!raw || typeof raw !== 'object') return null;
  const frames = typeof raw.frames === 'number' ? Math.floor(raw.frames) : 0;
  const fps = typeof raw.fps === 'number' ? raw.fps : 0;
  if (frames <= 1 || !Number.isFinite(fps) || fps <= 0) return null;
  return { frames, fps };
}

/** 收集场景里所有声明了 `TextureScroll` 或 `AnimatedTexture` 的贴图。 */
export function collectTextureScrolls(root: THREE.Object3D): TextureScrollEntry[] {
  const seen = new Set<THREE.Texture>();
  const out: TextureScrollEntry[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      const rate = readScrollRate(material);
      const animMeta = readAnimatedTexture(material);
      if (!rate && !animMeta) continue;
      const map = (material as THREE.MeshBasicMaterial).map;
      if (!map || seen.has(map)) continue;
      seen.add(map);
      map.wrapS = THREE.RepeatWrapping;
      map.wrapT = THREE.RepeatWrapping;
      if (animMeta) {
        map.repeat.set(1, 1 / animMeta.frames);
        map.offset.y = 0;
        map.needsUpdate = true;
        out.push({
          map,
          rate: rate ?? [0, 0],
          anim: { frames: animMeta.frames, fps: animMeta.fps, elapsed: 0, lastFrame: 0 },
        });
      } else if (rate) {
        map.needsUpdate = true;
        out.push({ map, rate });
      }
    }
  });
  return out;
}

/** 推进所有滚动贴图与多帧动画贴图的 offset。 */
export function updateTextureScrolls(entries: readonly TextureScrollEntry[], dt: number): void {
  if (dt <= 0) return;
  for (const entry of entries) {
    const { map, rate, anim } = entry;
    if (anim) {
      anim.elapsed += dt;
      const frame = Math.floor(anim.elapsed * anim.fps) % anim.frames;
      if (frame !== anim.lastFrame) {
        anim.lastFrame = frame;
        map.offset.y = frame / anim.frames;
      }
      if (rate[0] !== 0) {
        map.offset.x = (map.offset.x + rate[0] * dt) % 1;
      }
    } else {
      map.offset.x = (map.offset.x + rate[0] * dt) % 1;
      map.offset.y = (map.offset.y + rate[1] * dt) % 1;
    }
  }
}
