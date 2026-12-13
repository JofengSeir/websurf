/** Source `WindowImposter` 假天空盒着色器：单次 cubemap 视线方向采样，零额外 Pass。 */
import * as THREE from 'three';
import { decodeGltfImageBitmap, sliceStripToCubeTexture, type GltfImageParserLike } from '../environment/local-cubemaps.js';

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
      const cubeTex = sliceStripToCubeTexture(rawImg, size);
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

const VERT_SHADER = /* glsl */ `
varying vec3 vWorldDir;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldDir = wp.xyz - cameraPosition;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG_SHADER = /* glsl */ `
uniform samplerCube tEnvMap;
varying vec3 vWorldDir;
void main() {
  vec3 dir = normalize(vWorldDir);
  vec4 texel = textureCube(tEnvMap, vec3(-dir.x, dir.y, dir.z));
  gl_FragColor = vec4(texel.rgb, 1.0);
  #include <colorspace_fragment>
}
`;

/** 将带有 `vbsp_window_imposter` 元数据的材质替换为视线方向 cubemap 采样着色器。 */
export function applyWindowImposterShaders(root: THREE.Object3D): number {
  if (imposterTextures.size === 0) return 0;
  const cache = new Map<number, THREE.ShaderMaterial>();
  let replaced = 0;

  const convert = (mat: THREE.Material): THREE.Material => {
    const meta = readImposterMeta(mat);
    if (!meta) return mat;
    const tex = imposterTextures.get(meta.img);
    if (!tex) return mat;
    let shaderMat = cache.get(meta.img);
    if (!shaderMat) {
      shaderMat = new THREE.ShaderMaterial({
        uniforms: { tEnvMap: { value: tex } },
        vertexShader: VERT_SHADER,
        fragmentShader: FRAG_SHADER,
        side: mat.side,
        fog: false,
        toneMapped: false,
        depthWrite: true,
      });
      shaderMat.name = mat.name || `window-imposter-${meta.img}`;
      shaderMat.userData = { ...(mat.userData ?? {}), unlit: true };
      cache.set(meta.img, shaderMat);
    }
    replaced++;
    return shaderMat;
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
