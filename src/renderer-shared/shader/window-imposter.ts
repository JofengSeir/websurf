/** Source `WindowImposter` 假天空盒着色器：单次 cubemap 视线方向采样，零额外 Pass。 */
import * as THREE from 'three';
import { decodeGltfImageBitmap, type GltfImageParserLike } from '../environment/local-cubemaps.js';
import { create2dCanvas } from '../render/create-renderer.js';
import { createWindowImposterNodeMaterial } from '../tsl/fx-materials.js';

interface WindowImposterMeta {
  img: number;
  size: number;
}

interface GltfLike {
  parser?: GltfImageParserLike;
}

const imposterTextures = new Map<number, THREE.CubeTexture>();

function readImposterMeta(mat: THREE.Material | null | undefined): WindowImposterMeta | null {
  const raw = (mat?.userData as { vbsp_window_imposter?: unknown } | undefined)
    ?.vbsp_window_imposter as { img?: unknown; size?: unknown } | undefined;
  if (!raw || typeof raw.img !== 'number' || typeof raw.size !== 'number') return null;
  return { img: raw.img, size: raw.size };
}

/** 换图时释放全部 `WindowImposter` cubemap 纹理。 */
export function resetWindowImposterTextures(): void {
  for (const tex of imposterTextures.values()) {
    tex.dispose();
  }
  imposterTextures.clear();
}

/** 从 GLB 收集并解码所有 `WindowImposter` 假天空盒 cubemap（早于 lightmap 执行）。 */
export async function collectWindowImposterTextures(
  gltf: unknown,
  root: THREE.Object3D,
): Promise<number> {
  resetWindowImposterTextures();
  const parser = (gltf as GltfLike | null)?.parser;
  if (!parser) return 0;

  const needed = new Map<number, number>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const meta = readImposterMeta(m);
      if (meta && !needed.has(meta.img)) {
        needed.set(meta.img, meta.size);
      }
    }
  });
  if (needed.size === 0) return 0;

  let loaded = 0;
  for (const [imgIdx, size] of needed.entries()) {
    try {
      const rawImg = await decodeGltfImageBitmap(parser, imgIdx);
      if (!rawImg) continue;
      const cubeTex = sliceRawStripToCubeTexture(rawImg, size);
      rawImg.close();
      if (!cubeTex) continue;
      imposterTextures.set(imgIdx, cubeTex);
      loaded++;
    } catch (err) {
      console.warn(`[window-imposter] cubemap 解码失败 (img=${imgIdx}):`, err);
    }
  }
  if (loaded > 0) {
    console.info(`[window-imposter] 已加载 ${loaded} 张假天空盒 cubemap`);
  }
  return loaded;
}

/** 原始 6 面条带（`[+X,-X,+Y,-Y,+Z,-Z]`，零面内旋转）切进 CubeTexture，与 Valve `WindowImposter` D3D/WebGL `texCUBE` 口径严格一致。 */
function sliceRawStripToCubeTexture(img: CanvasImageSource, size: number): THREE.CubeTexture | null {
  if (!Number.isFinite(size) || size <= 0) return null;
  const faces: (HTMLCanvasElement | OffscreenCanvas)[] = [];
  for (let slot = 0; slot < 6; slot++) {
    const canvas = create2dCanvas(size, size);
    const ctx = canvas.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) return null;
    ctx.drawImage(img, slot * size, 0, size, size, 0, 0, size, size);
    faces.push(canvas);
  }
  const tex = new THREE.CubeTexture(faces);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** 将带有 `vbsp_window_imposter` 元数据的材质替换为视线方向 cubemap 采样 TSL 节点材质。 */
export function applyWindowImposterShaders(root: THREE.Object3D): number {
  if (imposterTextures.size === 0) return 0;
  const cache = new Map<number, THREE.Material>();
  let replaced = 0;

  const convert = (mat: THREE.Material): THREE.Material => {
    const meta = readImposterMeta(mat);
    if (!meta) return mat;
    const tex = imposterTextures.get(meta.img);
    if (!tex) return mat;
    let nodeMat = cache.get(meta.img);
    if (!nodeMat) {
      const m = createWindowImposterNodeMaterial(tex);
      m.side = mat.side;
      m.fog = false;
      m.toneMapped = false;
      m.depthWrite = true;
      m.name = mat.name || `window-imposter-${meta.img}`;
      m.userData = { ...(mat.userData ?? {}), unlit: true };
      nodeMat = m;
      cache.set(meta.img, nodeMat);
    }
    replaced++;
    return nodeMat;
  };

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (Array.isArray(mesh.material)) {
      let changed = false;
      const next = mesh.material.map((m) => {
        const out = convert(m);
        if (out !== m) changed = true;
        return out;
      });
      if (changed) mesh.material = next;
    } else if (mesh.material) {
      const out = convert(mesh.material);
      if (out !== mesh.material) mesh.material = out;
    }
  });
  return replaced;
}
