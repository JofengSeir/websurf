/** BSP 内嵌局部 `env_cubemap` 加载与最近邻查询（数据来自 `gltf.asset.extras.vbsp_cubemaps`）。 */
import * as THREE from 'three';
import { create2dCanvas } from '../render/create-renderer.js';

interface CubemapEntryJson {
	path?: string | null;
	pos?: [number, number, number] | null;
	img?: number;
	size?: number;
}

interface LocalCubemapRecord {
	id: number;
	pos: THREE.Vector3 | null;
	texture: THREE.CubeTexture;
}

export interface GltfImageParserLike {
	json?: { images?: Array<{ bufferView?: number; mimeType?: string }> };
	getDependency(type: string, index: number): Promise<unknown>;
}

interface GltfLike {
	asset?: { extras?: { vbsp_cubemaps?: unknown } };
	parser?: GltfImageParserLike;
}

/** 从 GLB `images[imgIndex]` 的 `bufferView` 解码 `ImageBitmap`（绕开 Three.js `getDependency('image')` 的递归栈溢出）。 */
export async function decodeGltfImageBitmap(
	parser: GltfImageParserLike,
	imgIndex: number,
): Promise<ImageBitmap | null> {
	const imgDef = parser.json?.images?.[imgIndex];
	const bvIndex = imgDef?.bufferView;
	if (typeof bvIndex !== 'number') return null;
	const ab = (await parser.getDependency('bufferView', bvIndex)) as ArrayBuffer | null;
	if (!ab) return null;
	const blob = new Blob([ab], { type: imgDef?.mimeType || 'image/png' });
	return createImageBitmap(blob, { premultiplyAlpha: 'none' });
}

/** 极面（槽 2=py, 3=ny）顺时针 90° 旋转圈数，与 `skybox.ts` 保持同一约定。 */
const POLE_TURNS_CW: Record<number, number> = { 2: 1, 3: 3 };

let localCubemaps: LocalCubemapRecord[] = [];
const namedCubemaps = new Map<string, LocalCubemapRecord>();

export function findNamedCubemap(path: unknown): LocalCubemapRecord | undefined {
	return typeof path === 'string' ? namedCubemaps.get(path) : undefined;
}
let defaultLocalCubemap: LocalCubemapRecord | null = null;

export function sliceStripToCubeTexture(
	img: CanvasImageSource,
	size: number,
): THREE.CubeTexture | null {
	if (!Number.isFinite(size) || size <= 0) return null;
	const faces: (HTMLCanvasElement | OffscreenCanvas)[] = [];
	for (let slot = 0; slot < 6; slot++) {
		const canvas = create2dCanvas(size, size);
		const ctx = canvas.getContext('2d') as
			| CanvasRenderingContext2D
			| OffscreenCanvasRenderingContext2D
			| null;
		if (!ctx) return null;
		const turns = POLE_TURNS_CW[slot] ?? 0;
		if (turns) {
			ctx.save();
			ctx.translate(size / 2, size / 2);
			ctx.rotate((turns * Math.PI) / 2);
			ctx.drawImage(img, slot * size, 0, size, size, -size / 2, -size / 2, size, size);
			ctx.restore();
		} else {
			ctx.drawImage(img, slot * size, 0, size, size, 0, 0, size, size);
		}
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

/** 从 GLB 收集并解码全部局部 `env_cubemap`，返回成功加载的数量。 */
export async function collectLocalCubemaps(
	gltf: unknown,
	root: THREE.Object3D,
): Promise<number> {
	resetLocalCubemaps();
	const g = gltf as GltfLike | null;
	const rawList = g?.asset?.extras?.vbsp_cubemaps;
	const parser = g?.parser;
	if (!Array.isArray(rawList) || rawList.length === 0 || !parser) return 0;

	root.updateMatrixWorld(true);
	let loaded = 0;
	for (let i = 0; i < rawList.length; i++) {
		const item = rawList[i] as CubemapEntryJson | null;
		if (!item || typeof item.img !== 'number' || typeof item.size !== 'number') continue;
		try {
			const rawImg = await decodeGltfImageBitmap(parser, item.img);
			if (!rawImg) continue;
			const texture = sliceStripToCubeTexture(rawImg, item.size);
			rawImg.close();
			if (!texture) continue;
			let pos: THREE.Vector3 | null = null;
			if (Array.isArray(item.pos) && item.pos.length >= 3) {
				pos = new THREE.Vector3(item.pos[0], item.pos[1], item.pos[2]).applyMatrix4(
					root.matrixWorld,
				);
			}
			const rec: LocalCubemapRecord = { id: loaded, pos, texture };
			if (item.path) namedCubemaps.set(item.path, rec);
			if (pos) {
				localCubemaps.push(rec);
			} else if (!item.path && !defaultLocalCubemap) {
				defaultLocalCubemap = rec;
			}
			loaded++;
		} catch {
			// 单张 cubemap 解码失败不影响其余反射
		}
	}
	if (loaded > 0) {
		console.info(
			`[cubemap] 已加载 ${localCubemaps.length} 张局部 env_cubemap${defaultLocalCubemap ? ' + 默认兜底' : ''}`,
		);
	}
	return loaded;
}

export function hasLocalCubemaps(): boolean {
	return localCubemaps.length > 0 || defaultLocalCubemap !== null || namedCubemaps.size > 0;
}

/** 查找距离给定世界坐标最近的局部 cubemap；无局部数据时返回 null（调用方回落全局天空盒）。 */
export function findNearestLocalCubemap(
	worldPos: THREE.Vector3,
): { id: number; texture: THREE.CubeTexture } | null {
	let best: LocalCubemapRecord | null = null;
	let bestD2 = Infinity;
	for (let i = 0; i < localCubemaps.length; i++) {
		const rec = localCubemaps[i];
		if (!rec.pos) continue;
		const d2 = rec.pos.distanceToSquared(worldPos);
		if (d2 < bestD2) {
			bestD2 = d2;
			best = rec;
		}
	}
	const chosen = best ?? defaultLocalCubemap;
	return chosen ? { id: chosen.id, texture: chosen.texture } : null;
}

/** 计算网格世界空间包围盒中心，供局部 cubemap 最近邻查询。 */
export function computeMeshWorldCenter(mesh: THREE.Mesh, out = new THREE.Vector3()): THREE.Vector3 {
	const geom = mesh.geometry as THREE.BufferGeometry | undefined;
	if (geom) {
		if (!geom.boundingBox) geom.computeBoundingBox();
		if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
			geom.boundingBox.getCenter(out);
			mesh.updateWorldMatrix(true, false);
			return out.applyMatrix4(mesh.matrixWorld);
		}
	}
	mesh.updateWorldMatrix(true, false);
	return out.setFromMatrixPosition(mesh.matrixWorld);
}

/** 换图时释放全部局部 cubemap 纹理。 */
export function resetLocalCubemaps(): void {
	for (const rec of namedCubemaps.values()) {
		if (!rec.pos) rec.texture.dispose();
	}
	namedCubemaps.clear();
	for (const rec of localCubemaps) {
		rec.texture.dispose();
	}
	if (defaultLocalCubemap) {
		defaultLocalCubemap.texture.dispose();
	}
	localCubemaps = [];
	defaultLocalCubemap = null;
}
