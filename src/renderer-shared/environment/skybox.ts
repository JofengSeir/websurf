/** 天空盒（2D cubemap）：把 BSP 的 worldspawn.skyname 与 pakfile 内 6 面 skybox 素材解析成一组 PNG，并装配成 Three.js 的 CubeTexture 作为 scene.background。 */
import * as THREE from 'three';
import { create2dCanvas } from '../render/create-renderer.js';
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

/** 极面（up / dn）相对 GL 立方体贴图约定需要面内旋转的顺时针 90° 圈数。 */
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