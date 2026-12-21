/** 场景装配前置段（scene builder）：GLB 字节 → three 场景子树。 */
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { loadLightmapAtlas, loadPropLightmapAtlases, applyLightmapToMeshes, getLightingMode } from '../shader/lightmap-shader.js';
import { collectPunctualSpots } from './spot-beams.js';
import { tagBrushEntityOwners } from './scene-optimizer.js';
import { registerVbspDxtPlugin, type DxtCapabilities } from './dxt-texture.js';

/** GLB 字节 → GLTF：直接零拷贝交由 `parseAsync` 解析，避免 Blob / ObjectURL 的 3× 峰值拷贝。 */
async function loadGlb(glbBytes: ArrayBuffer, dxtCaps?: DxtCapabilities): Promise<GLTF> {
  const loader = new GLTFLoader();
  registerVbspDxtPlugin(loader, dxtCaps ?? { s3tc: false, s3tcSrgb: false });
  return await loader.parseAsync(glbBytes, '');
}

/** 清零 GLB 根子节点的 rotation（有非零分量才写并立即刷新该子树的矩阵），最后整体更新 matrixWorld。在包围盒与分块计算前调用，保证后面的世界变换基准一致。 */
function resetRootRotations(gltf: GLTF): void {
  for (const child of gltf.scene.children) {
    if (child.rotation.x !== 0 || child.rotation.y !== 0 || child.rotation.z !== 0) {
      child.rotation.set(0, 0, 0);
      child.updateMatrixWorld();
    }
  }
  gltf.scene.updateMatrixWorld(true);
}

/** GLB 字节 → 装配好的地图子场景（尚未挂进主场景）。 */
export async function buildMapScene(
  glb: ArrayBuffer,
  opts?: { dxtCaps?: DxtCapabilities },
): Promise<{
  gltf: GLTF;
  scene: THREE.Scene;
  bbox: THREE.Box3;
  maxDim: number;
}> {
  const gltf = await loadGlb(glb, opts?.dxtCaps);
  const scene = new THREE.Scene();
  scene.userData.isBspModel = true;
  resetRootRotations(gltf);
  scene.add(gltf.scene);
  // brush 实体身份盖到后代 mesh 的 userData 上：必须在任何 reparent（天空区抽取等）前做完，
  // 否则父链一断，合并后的来源表就答不出「这段三角形来自哪个实体」（见 tagBrushEntityOwners）。
  const taggedBrushMeshes = tagBrushEntityOwners(scene);
  if (taggedBrushMeshes > 0) console.info(`[merge] brush 实体身份标注：${taggedBrushMeshes} 个 mesh`);
  scene.updateMatrixWorld(true);
  const bbox = new THREE.Box3().setFromObject(scene);
  const size = bbox.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);

  // 中和 GLTFLoader 解析出的 KHR_lights_punctual 光源（必须在挂进主场景前）。
  const spots = collectPunctualSpots((gltf.parser as unknown as { json?: unknown })?.json);
  const lightsToRemove: THREE.Object3D[] = [];
  scene.traverse((obj) => {
    if ((obj as THREE.Light).isLight) lightsToRemove.push(obj);
  });
  for (const l of lightsToRemove) l.removeFromParent();
  if (lightsToRemove.length > 0) {
    console.info(
      `[lights] GLB 携带 punctual 光源 ${lightsToRemove.length} 盏 → **已从场景树摘除**（不是仅 visible=false）。` +
        '烘焙 lightmap 已含其贡献（VRAD），运行时再打会重复计光；' +
        '且 2000+ 盏会把受光材质的 uniform 推到 1024 上限 ⇒ program 无效 ⇒ 该批 mesh 一个像素都不画。',
    );
  }
  // 但 `point_spotlight` 这类「引擎运行时才生成光柱」的灯，烘焙里没有可见部分：
  // 把数据留在 userData，由装配层在合并之后用加法混合锥面画出来
  // （不能在这里加进 mapRoot：合并会把该 Group 的 mesh 一起并进块几何）。
  if (spots.length > 0) {
    scene.userData.punctualSpots = spots;
    console.info(`[lights] spot 光源 ${spots.length} 盏（point_spotlight=${spots.filter((s) => s.beamWidth != null).length}）→ 交由装配层画可见光柱。`);
  }

  return { gltf, scene, bbox, maxDim };
}

/** 施加离线烘焙静态光照（lightmap atlas）。 */
export async function applyLightmap(scene: THREE.Scene, gltf: GLTF): Promise<boolean> {
  try {
    // atlas 在两种光照模式下都要加载：模式只是片元里的共享 uniform 分支（`vbspBakedMix`），
    // 纯纹理模式下若不带 atlas，面板切回预烘焙就得重建场景
    const __m = (globalThis as { __vbspLoadTimings?: Record<string, number> }).__vbspLoadTimings;
    const __t = performance.now();
    const atlas = await loadLightmapAtlas(gltf.parser, gltf);
    const propAtlases = await loadPropLightmapAtlases(gltf.parser, gltf);
    if (__m) __m.atlasLoad = +(performance.now() - __t).toFixed(1);
    if (!atlas) {
      console.info('[lightmap] GLB 未携带 atlas（asset.extras.lightmap 缺失），跳过静态光照');
      return false;
    }
    const __t2 = performance.now();
    const applied = applyLightmapToMeshes(scene, atlas, propAtlases);
    if (__m) __m.applyToMeshes = +(performance.now() - __t2).toFixed(1);
    const image = atlas?.image as { width?: number; height?: number } | undefined;
    // 这里不做注入生效性统计：本函数在建场景时调用，three 还没编译材质，onBeforeCompile 尚未
    // 回填注入记录 ⇒ 统计只会得到全 0。统计放到首帧渲染之后，见 renderer-main 的 tick 里的
    // reportInjectStatsOnce，口径与 __vbspFrameProbe.lightmapState 一致。
    console.info(
      `[lightmap] 光照模式=${getLightingMode()}，atlas ${image?.width ?? 0}×${image?.height ?? 0}，施加 mesh=${applied}`,
    );
    if (applied === 0) {
      console.warn('[lightmap] atlas 存在但未施加到任何 mesh（无 TEXCOORD_1 或 hasLightmap 全为 false）');
    }
    // 首帧后统一统计（幂等；由 renderer-main 的 tick 调用）：这里只回报施加结果
    return applied > 0;
  } catch (err) {
    console.error('[lightmap] 施加离线烘焙光照失败:', err);
    return false;
  }
}
