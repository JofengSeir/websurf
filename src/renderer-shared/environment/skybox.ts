/**
 * 天空盒（2D cubemap）：把 BSP 的 worldspawn.skyname 与 pakfile 内 6 面 skybox 素材解析成
 * 一组 PNG，并装配成 Three.js 的 CubeTexture 作为 scene.background。
 *
 * 数据来源：BspProcessor.parse_entities()（取 skyname）与
 * BspProcessor.read_pakfile_file('materials/skybox/<skyname><suffix>.vmt') → $basetexture
 * → materials/<base>.vtf → decode_vtf_to_png（由调用方注入）。
 *
 * 轴映射：世界顶点由 `bsp_to_gltf_core` 的 `map_coords` 写成 `[y,z,x]`，渲染端还清掉 GLB 根节点
 * 的 90°Y 旋转 ⇒ Three 轴 = (X←SourceY, Y←SourceZ, Z←SourceX)；Source 六面因此落到 pz/nz/px/nx/py/ny。
 *
 * 边界：只读字节、不联网；PNG 解码与纹理上传在浏览器侧完成（createImageBitmap）。
 */
import * as THREE from 'three';
import { create2dCanvas } from '../render/canvas-compat.js';
import {
  collectSkyboxFaces,
  skynameFromEntities,
  type SkyboxFacePng,
  type SkyboxProcessorLike,
  type SkyboxSlot,
} from '../../ts-shared/world/skybox-extract.js';

export { collectSkyboxFaces, skynameFromEntities };
export type { SkyboxFacePng, SkyboxProcessorLike, SkyboxSlot };

/** CubeTexture 的槽序（three 固定 px,nx,py,ny,pz,nz）。 */
const SLOT_ORDER: readonly SkyboxSlot[] = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];

/** 极面（up / dn）相对 GL 立方体贴图约定需要**面内旋转**的顺时针 90° 圈数。 */
const POLE_TURNS_CW: Partial<Record<SkyboxSlot, number>> = { py: 1, ny: 3 };

/** 把 6 面 PNG 装配成 CubeTexture（按固定槽序）；面不全或解码失败返回 null。 */
export async function buildSkyboxCubeTexture(
  faces: SkyboxFacePng[] | null | undefined,
): Promise<THREE.CubeTexture | null> {
  if (!faces || faces.length !== 6) return null;
  const bySlot = new Map(faces.map((f) => [f.slot, f.png] as const));
  const images: (ImageBitmap | HTMLCanvasElement | OffscreenCanvas)[] = [];
  try {
    for (const slot of SLOT_ORDER) {
      const png = bySlot.get(slot);
      if (!png) return null;
      const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: 'image/png' }));
      const turns = POLE_TURNS_CW[slot] ?? 0;
      images.push(turns ? rotateBitmap(bitmap, turns) : bitmap);
    }
  } catch {
    return null;
  }
  const texture = new THREE.CubeTexture(images);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}


/** 把位图按顺时针 90° 的整数倍转进一张画布（CubeTexture 的六个面源可以是 canvas / OffscreenCanvas）。 */
function rotateBitmap(src: ImageBitmap, turnsCw: number): HTMLCanvasElement | OffscreenCanvas {
  const swap = turnsCw % 2 !== 0;
  const canvas = create2dCanvas(swap ? src.height : src.width, swap ? src.width : src.height);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return canvas;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((turnsCw * Math.PI) / 2);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return canvas;
}