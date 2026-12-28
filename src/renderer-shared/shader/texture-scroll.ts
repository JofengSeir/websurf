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
export function collectTextureScrolls(...roots: Array<THREE.Object3D | null | undefined>): TextureScrollEntry[] {
  const seen = new Set<THREE.Texture>();
  const out: TextureScrollEntry[] = [];
  for (const root of roots) {
    if (!root) continue;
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
  }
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

/** Source `Sine` proxy 写 `$alpha` 的单条动画（素材通常为 SkyClouds/StreetlightGlow 等待机光效）。 */
export interface SineAlphaAnimation {
  material: THREE.Material;
  /** 动画前的有效透明度（已含加色/半透明档的兼容压低）。 */
  maxOpacity: number;
  period: number;
  phase: number;
  min: number;
  max: number;
  elapsed: number;
}

interface SineAlphaExtras {
  vbsp_sine_alpha?: { period?: unknown; phase?: unknown; min?: unknown; max?: unknown };
}

function readSineAlpha(material: THREE.Material): Omit<SineAlphaAnimation, 'material' | 'maxOpacity' | 'elapsed'> | null {
  const raw = (material.userData as SineAlphaExtras | undefined)?.vbsp_sine_alpha;
  if (!raw || typeof raw !== 'object') return null;
  const { period, phase, min, max } = raw;
  if (
    typeof period !== 'number' || !Number.isFinite(period) || period <= 0 ||
    typeof phase !== 'number' || !Number.isFinite(phase) ||
    typeof min !== 'number' || !Number.isFinite(min) ||
    typeof max !== 'number' || !Number.isFinite(max)
  ) return null;
  return { period, phase, min, max };
}

/** 收集场景里所有声明了 `vbsp_sine_alpha` 的材质（按材质实例去重）。 */
export function collectSineAlphaAnimations(...roots: Array<THREE.Object3D | null | undefined>): SineAlphaAnimation[] {
  const seen = new Set<THREE.Material>();
  const out: SineAlphaAnimation[] = [];
  for (const root of roots) {
    if (!root) continue;
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        if (!material || seen.has(material)) continue;
        const params = readSineAlpha(material);
        if (!params) continue;
        seen.add(material);
        out.push({
          material,
          // Source 的 Sine 写 `$alpha` 会覆盖 VMT 基值；基值为 0（maz/moon 的 `$alpha 0`）时不能把峰值也压成 0。
          maxOpacity: Number.isFinite(material.opacity) && material.opacity > 0 ? material.opacity : 1,
          ...params,
          elapsed: 0,
        });
      }
    });
  }
  return out;
}

/** 推进所有 Sine alpha 动画；值按 Source 口径 `min + (max-min)*(0.5+0.5*sin)` 后夹到 [0,1]。 */
export function updateSineAlphaAnimations(entries: readonly SineAlphaAnimation[], dt: number): void {
  if (dt <= 0) return;
  for (const entry of entries) {
    entry.elapsed += dt;
    const wave = Math.sin((entry.elapsed / entry.period + entry.phase) * Math.PI * 2);
    const alpha = entry.min + (entry.max - entry.min) * (0.5 + 0.5 * wave);
    entry.material.opacity = Math.max(0, Math.min(1, alpha)) * entry.maxOpacity;
  }
}
