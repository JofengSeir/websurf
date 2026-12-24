import * as THREE from 'three';
import type { GLTF, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { registerInjection } from '../injection-registry.js';
import { outputGamma22Enabled } from '../../scene/render-context.js';
import { decodeRgbExp32AtlasToHalfFloat } from './half-float-atlas.js';
import {
  BASIC_INLINE_LIGHTMAP_REPLACEMENT,
  BASIC_INLINE_LIGHTMAP_SRC,
  BASIC_INLINE_LIGHTMAP_SRC_LEGACY_MISMATCH,
  CHUNK_LIGHTMAP_INCLUDE,
  CHUNK_LIGHTMAP_REPLACEMENT,
  COLORSPACE_CHUNK_NAME,
  ENVMAP_INCLUDE_SRC,
  ENVMAP_MODULATED,
  FOG_SMOOTHSTEP,
  FOG_SMOOTHSTEP_CAPPED,
  GAMMA22_OUTPUT,
  SPOT_FRAG_DECLS,
  SPOT_VERT_DECL,
  VBSP_AMBIENT_UNIFORM_DECLS,
  VBSP_APPLY_LIGHTMAP,
  VBSP_DECOMPRESS_LIGHTMAP_SAMPLE,
  VBSP_LIGHTMAP_UNIFORM_DECLS,
  PROP_LIGHTMAP_UV_ATTR,
  VERTEX_LIGHTING_ATTR,
} from './glsl-chunks.js';
import { spotUniforms } from './dynamic-lights.js';
import {
  ambientScaleUniform,
  styleLightmapMapUniform,
  hasStyleLightmapUniform,
  applyReflectionEnvMap,
  bakedMixUniform,
  effectivePropCubeGain,
  exposureUniform,
  fogMaxDensity,
  fogMaxDensityUniform,
  lightFloorUniform,
  lightGammaUniform,
  readDebugAlbedoOnly,
  readDebugLightmapOnly,
  readDebugTexLinear,
  readVertexLightingOff,
  registerInjectedMaterial,
  vhvGainUniform,
  vhvLinearUniform,
	getMapExposureScale,
} from './state.js';

// A/B 开关（排查用）：`globalThis.__vbspOutputGamma22 === false` ⇒ 保留 three 的分段 sRGB。
// 读函数在 `scene/render-context.ts`（读点单一；这里是载入期逃生舱，
// 早于 RenderSession 存在，所以不走运行期上下文传递）。

/** 全局安装 γ2.2 输出编码：把 three 的 `colorspace_fragment` 块内容整体换掉。 */
export function installGamma22Output(): void {
	if (!outputGamma22Enabled()) return;
	const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
	if (chunks[COLORSPACE_CHUNK_NAME] !== GAMMA22_OUTPUT) {
		chunks[COLORSPACE_CHUNK_NAME] = GAMMA22_OUTPUT;
	}
}

// 模块加载即安装：早于任何材质编译 ⇒ 首个 program 就带 γ2.2 出口。
installGamma22Output();

// 出帧对照的阶段开关（仅诊断通道读取；正常游玩取兜底值 auto）

/** 出帧对照的阶段开关，读自 `globalThis.__vbspLightmapStage`。 */
export type LightmapStage =
	| 'auto'
	| 'off'
	| 'broken'
	| 'native'
	| 'channel0'
	| 'channel1'
	| 'noinject';

/** 全部合法 stage 取值（不含兜底值 `auto`）；读取端用它校验全局字段。 */
const LIGHTMAP_STAGES: readonly LightmapStage[] = [
	'off',
	'broken',
	'native',
	'channel0',
	'channel1',
	'noinject',
];

/** 读取全局阶段开关；无 `window`、字段类型不对或值不在 `LIGHTMAP_STAGES` 里都返回 `auto`。 */
export function readLightmapStage(): LightmapStage {
	const g = globalThis as { __vbspLightmapStage?: unknown };
	const v = g.__vbspLightmapStage;
	return typeof v === 'string' && (LIGHTMAP_STAGES as readonly string[]).includes(v)
		? (v as LightmapStage)
		: 'auto';
}

/** lightmap 采样应使用的 UV 通道号（正确值 = 1）。 */
export const LIGHTMAP_UV_CHANNEL_CORRECT = 1;

/** 解析本次运行应使用的 lightmap UV 通道。 `channel0` / `channel1` 两个 stage 是出帧对照的正负控开关： */
export function resolveLightmapUvChannel(): number {
	const stage = readLightmapStage();
	if (stage === 'channel0') return 0;
	if (stage === 'channel1') return 1;
	return LIGHTMAP_UV_CHANNEL_CORRECT;
}

// Atlas 加载

/** 从 GLB 的 lightmap extras 加载图集纹理。 */
export async function loadLightmapAtlas(
	parser: GLTFParser,
	gltf: GLTF,
): Promise<THREE.Texture | null> {
	// textureIndex 有两个可选位置：asset.extras.lightmap 与 scene.userData.extras.lightmap
	const assetExtras = (gltf.asset?.extras ?? {}) as Record<string, unknown>;
	const sceneExtras = (gltf.scene?.userData?.extras ?? {}) as Record<string, unknown>;
	const assetLightmap = assetExtras.lightmap as { textureIndex?: number } | undefined;
	const sceneLightmap = sceneExtras.lightmap as { textureIndex?: number } | undefined;
	const textureIndex = assetLightmap?.textureIndex ?? sceneLightmap?.textureIndex;

	if (textureIndex === undefined || textureIndex === null || textureIndex < 0) {
		return null;
	}

	let texture: THREE.Texture;
	try {
		texture = await parser.loadTexture(textureIndex);
	} catch (err) {
		console.error('[lightmap-shader] 加载 atlas 纹理失败:', err);
		return null;
	}

	texture.name = '__vbsp_lightmap_atlas__';
	texture.colorSpace = THREE.NoColorSpace;
	texture.minFilter = THREE.NearestFilter;
	texture.magFilter = THREE.NearestFilter;
	texture.generateMipmaps = false;
	texture.needsUpdate = true;

	const halfFloat = decodeRgbExp32AtlasToHalfFloat(texture);
	if (halfFloat) {
		texture.dispose();
		return halfFloat;
	}
	return texture;
}

/** 从 GLB 的 `asset.extras.propLightmap` 加载多页静态道具逐 texel 光照图集。 */
export async function loadPropLightmapAtlases(
	parser: GLTFParser,
	gltf: GLTF,
): Promise<THREE.Texture[]> {
	const assetExtras = (gltf.asset?.extras ?? {}) as Record<string, unknown>;
	const sceneExtras = (gltf.scene?.userData?.extras ?? {}) as Record<string, unknown>;
	const propLm = (assetExtras.propLightmap ?? sceneExtras.propLightmap) as
		| { textureIndex?: number; textureIndices?: number[] }
		| undefined;
	const indices = Array.isArray(propLm?.textureIndices) && propLm.textureIndices.length > 0
		? propLm.textureIndices.filter((n): n is number => typeof n === 'number' && n >= 0)
		: typeof propLm?.textureIndex === 'number' && propLm.textureIndex >= 0
			? [propLm.textureIndex]
			: [];
	if (indices.length === 0) return [];
	const out: THREE.Texture[] = [];
	for (let i = 0; i < indices.length; i++) {
		let texture: THREE.Texture;
		try {
			texture = await parser.loadTexture(indices[i]);
		} catch (err) {
			console.error(`[lightmap-shader] 加载 prop lightmap atlas 第 ${i} 页纹理失败:`, err);
			continue;
		}
		texture.name = i === 0 ? '__vbsp_prop_lightmap_atlas__' : `__vbsp_prop_lightmap_atlas_${i}__`;
		texture.colorSpace = THREE.NoColorSpace;
		texture.minFilter = THREE.LinearFilter;
		texture.magFilter = THREE.LinearFilter;
		texture.wrapS = THREE.ClampToEdgeWrapping;
		texture.wrapT = THREE.ClampToEdgeWrapping;
		texture.generateMipmaps = false;
		texture.flipY = false;
		texture.needsUpdate = true;
		out.push(texture);
	}
	return out;
}

/** 从 GLB 的 `asset.extras.propLightmap` 加载静态道具逐 texel 光照图集首页（兼容入口）。 */
export async function loadPropLightmapAtlas(
	parser: GLTFParser,
	gltf: GLTF,
): Promise<THREE.Texture | null> {
	const pages = await loadPropLightmapAtlases(parser, gltf);
	return pages[0] ?? null;
}

// 应用 lightmap 到 mesh

/** 把 lightmap 施加到 `scene` 子树里的全部 mesh：逐图元路由到四条光照路径之一，并把原材质换成注入过 shader 的 `MeshBasicMaterial`。 */
export function applyLightmapToMeshes(
	scene: THREE.Object3D,
	atlasTexture: THREE.Texture | null,
	propAtlasTextures: THREE.Texture | readonly THREE.Texture[] | null = null,
): number {
	const propAtlases: readonly THREE.Texture[] = Array.isArray(propAtlasTextures)
		? propAtlasTextures
		: propAtlasTextures
			? [propAtlasTextures]
			: [];
	// 负控阶段 `off`：完全不施加 lightmap（不换材质、不注入）——
	// 用于出帧对照证明「黑屏确由 lightmap 缺失造成」。
	if (readLightmapStage() === 'off') {
		console.warn('[lightmap] stage=off（负控）：跳过 lightmap 施加，画面预期回到无烘焙光照状态');
		return 0;
	}
	// `off` 不可比：它连材质都不换（分块与 draw 与其余帧不同），不能充当「移除注入 ⇒ 应变暗」
	// 的负控；该负控由 `noinject` 承担（材质照换、仅跳过注入，见下方注入处）。
	const isNoInjectStage = readLightmapStage() === 'noinject';

	// 两种光照模式在这里走同一条路：材质一律按「带烘焙项」构建并注入，模式差异只由共享
	// uniform `vbspBakedMix` 在片元里决定（纯纹理时烘焙项分支直接返回 1.0）。
	// 不按模式分叉建材质的原因：分叉后纯纹理模式的材质没有注入，面板切回预烘焙只能重建场景。

	const atlasImg = atlasTexture?.image as { width?: number; height?: number } | undefined;
	const atlasW = atlasImg?.width || 0;
	const atlasH = atlasImg?.height || 0;
	const atlasSize = new THREE.Vector2(atlasW, atlasH);

	let applied = 0;
	// fullbright 统一路径计数：无 lightmap 的图元换 Basic、输出贴图原色。
	let fullbright = 0;

	// 材质去重（性能关键） `optimizeScene` 的块内合并按材质实例恒等分组（`new Map<THREE.Material, …>`）⇒若每个 mesh 各拿一个新材质实例，合并完全失效。因此把「参数完全相同」的新材质
	const lightmappedCache = new Map<string, THREE.MeshBasicMaterial>();
	const fullbrightCache = new Map<string, THREE.MeshBasicMaterial>();
	/** 第 1 级（逐顶点预烘焙）材质的共享缓存。 */
	const vertexLightingCache = new Map<string, THREE.MeshBasicMaterial>();
	/** 第 0 级（静态道具 `.ppl` 逐 texel 光照图集）材质的共享缓存。 */
	const propLightmapCache = new Map<string, THREE.MeshBasicMaterial>();
	/** 走第 1 级（逐顶点烘焙）的 mesh 数（诊断口径）。 */
	let vertexLightingRouted = 0;
	/** 因 `hasLightmap !== true`（只有中性占位 UV）而改走 fullbright 的图元数（诊断口径）。 */
	let noLightmapRouted = 0;

	/** fullbright 的唯一收敛点（三个入口共用：`hasLightmap !== true` / 无 lightmap UV / 装配后终扫兜底）。 */
	const routeFullbright = (mesh: THREE.Mesh): void => {
		const unlit = isUnlit(mesh);
		const instCubes = (mesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh
			? (mesh.userData as { __vbspInstancedAmbCubes?: Float32Array }).__vbspInstancedAmbCubes
			: undefined;
		if (!unlit && instCubes instanceof Float32Array && instCubes.length >= 18) {
			applyInstancedAmbientCube(mesh, instCubes);
			fullbright++;
			return;
		}
		if (!unlit && propAtlases.length > 0) {
			const placement = resolvePropLightmapRect(mesh);
			const pageTex = placement ? propAtlases[placement.page] : undefined;
			if (placement && pageTex && attachPropLightmapUv(mesh, placement.rect)) {
				mesh.material = acquirePropLightmapMaterial(mesh, pageTex, placement.page);
				fullbright++;
				return;
			}
		}
		if (!unlit && hasVertexLightingAttr(mesh) && !readVertexLightingOff()) {
			// 第 1 级：逐顶点预烘焙（数据在几何上 ⇒ 材质全场景共享）。
			mesh.material = acquireVertexLightingMaterial(mesh);
			vertexLightingRouted++;
			fullbright++;
			return;
		}
		const rawCube = unlit ? undefined : resolveAmbientCube(mesh);
		// 第 2 级：leaf ambient cube（逐 prop uniform ⇒ 材质不可复用）。
		// 沿用实例化 cube 路径的同一量级补偿：由 applyAmbientCubeIfAny 把 cube 的 18 个
		// 分量乘 effectivePropCubeGain（默认 PROP_CUBE_GAIN）后再写入 uniform。
		const usableCube = Array.isArray(rawCube) && rawCube.length === 18;
		const targetMat = usableCube ? applyFullbrightBasic(mesh) : acquireFullbrightMaterial(mesh);
		if (!usableCube) mesh.material = targetMat;
		if (usableCube) applyAmbientCubeIfAny(mesh, targetMat, effectivePropCubeGain());
		fullbright++;
	};

	/** 几何是否带第 1 级逐顶点烘焙属性（值来自 GLB 的 `_VBSP_VLIGHT`，见 `VERTEX_LIGHTING_ATTR`）。 */
	const hasVertexLightingAttr = (mesh: THREE.Mesh): boolean => {
		const g = mesh.geometry as THREE.BufferGeometry | undefined;
		return !!g && !!g.getAttribute && !!g.getAttribute(VERTEX_LIGHTING_ATTR);
	};

	/** 第 1 级（逐顶点烘焙）材质的共享缓存：属性在几何上 ⇒ 所有这类 mesh 共用同一个材质，既能保住 `optimizeScene` 的按材质合并，也避免逐 prop 材质实例爆炸。 */
	const acquireVertexLightingMaterial = (mesh: THREE.Mesh): THREE.MeshBasicMaterial => {
		const origMat = mesh.material as THREE.Material | THREE.Material[];
		const firstOrig = Array.isArray(origMat) ? origMat[0] : origMat;
		const origBasic = firstOrig as THREE.MeshBasicMaterial;
		const origMap = (origBasic as unknown as { map?: THREE.Texture | null }).map ?? null;
		const origColor =
			(origBasic as unknown as { color?: THREE.Color }).color?.clone() ??
			new THREE.Color(0xffffff);
		const transparent = (firstOrig as THREE.Material).transparent ?? false;
		const opacity = (firstOrig as THREE.Material).opacity ?? 1;
		const key = [
			origMap ? origMap.uuid : '-',
			origColor.getHexString(),
			transparent ? '1' : '0',
			String(opacity),
			// alpha 相关状态必须进键：否则仅 alphaTest/side 不同的材质会共用同一个替换材质
			String((firstOrig as THREE.Material & { alphaTest?: number }).alphaTest ?? 0),
			String((firstOrig as THREE.Material & { side?: number }).side ?? 0),
			String((firstOrig as THREE.Material & { depthWrite?: boolean }).depthWrite ?? true),
		String((firstOrig as THREE.Material & { blending?: number }).blending ?? THREE.NormalBlending),
		(firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap
			? ((firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap as THREE.Texture).uuid
			: '-',
			String((firstOrig as THREE.Material & { blending?: number }).blending ?? THREE.NormalBlending),
			(firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap
				? ((firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap as THREE.Texture).uuid
				: '-',
			// `Wireframe` 着色器标记也必须进键（线框与实体面不能共用同一替换材质）
			(firstOrig.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe ? 'wf' : '-',
			// extras 整块进键：水面材质靠 userData.vbsp_water 注入，若只按 map/颜色/透明度
			// 去重，boreas 的 water01 与 water_pure_beneath（同色同透明度）会共用一个材质 ⇒
			// 后者拿到前者的参数（甚至被当成非水材质）。vbsp_envmap / unlit 同理。
			JSON.stringify(firstOrig.userData ?? {}),
		].join('|');
		let mat = vertexLightingCache.get(key);
		if (!mat) {
			mat = new THREE.MeshBasicMaterial({ map: origMap, color: origColor });
			mat.name = firstOrig.name;
			copyMaterialRenderState(firstOrig, mat); // 含 alphaTest/alphaMap/side/depthWrite/blending/unlit
			applyVertexLightingShader(mat);
			vertexLightingCache.set(key, mat);
		}
		return mat;
	};

	const acquirePropLightmapMaterial = (
		mesh: THREE.Mesh,
		propAtlas: THREE.Texture,
		pageIndex: number,
	): THREE.MeshBasicMaterial => {
		const origMat = mesh.material as THREE.Material | THREE.Material[];
		const firstOrig = Array.isArray(origMat) ? origMat[0] : origMat;
		const origBasic = firstOrig as THREE.MeshBasicMaterial;
		const origMap = (origBasic as unknown as { map?: THREE.Texture | null }).map ?? null;
		const origColor =
			(origBasic as unknown as { color?: THREE.Color }).color?.clone() ??
			new THREE.Color(0xffffff);
		const transparent = (firstOrig as THREE.Material).transparent ?? false;
		const opacity = (firstOrig as THREE.Material).opacity ?? 1;
		const key = [
			'p' + String(pageIndex),
			origMap ? origMap.uuid : '-',
			origColor.getHexString(),
			transparent ? '1' : '0',
			String(opacity),
			String((firstOrig as THREE.Material & { alphaTest?: number }).alphaTest ?? 0),
			String((firstOrig as THREE.Material & { side?: number }).side ?? 0),
			String((firstOrig as THREE.Material & { depthWrite?: boolean }).depthWrite ?? true),
			String((firstOrig as THREE.Material & { blending?: number }).blending ?? THREE.NormalBlending),
			(firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap
				? ((firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap as THREE.Texture).uuid
				: '-',
			(firstOrig.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe ? 'wf' : '-',
			JSON.stringify(firstOrig.userData ?? {}),
		].join('|');
		let mat = propLightmapCache.get(key);
		if (!mat) {
			mat = new THREE.MeshBasicMaterial({ map: origMap, color: origColor });
			mat.name = firstOrig.name;
			copyMaterialRenderState(firstOrig, mat);
			applyPropLightmapShader(mat, propAtlas);
			propLightmapCache.set(key, mat);
		}
		return mat;
	};

	/** GLB `material.extras.unlit`（VMT 的 UnlitGeneric / `$selfillum`）⇒ 走全亮，不吃任何光照。 */
	const isUnlit = (mesh: THREE.Mesh): boolean => {
		const m = mesh.material as THREE.Material | THREE.Material[];
		const first = Array.isArray(m) ? m[0] : m;
		return (first?.userData as { unlit?: unknown } | undefined)?.unlit === true;
	};

	/** 无 lightmap 图元的共享材质（按原材质参数去重；带 cube 的 prop 不走这里）。 */
	const acquireFullbrightMaterial = (mesh: THREE.Mesh): THREE.MeshBasicMaterial => {
	const origMat = mesh.material as THREE.Material | THREE.Material[];
	const firstOrig = Array.isArray(origMat) ? origMat[0] : origMat;
	const origBasic = firstOrig as THREE.MeshBasicMaterial;
	const origMap = (origBasic as unknown as { map?: THREE.Texture | null }).map ?? null;
	const origColor =
		(origBasic as unknown as { color?: THREE.Color }).color?.clone() ?? new THREE.Color(0xffffff);
	const transparent = (firstOrig as THREE.Material).transparent ?? false;
	const opacity = (firstOrig as THREE.Material).opacity ?? 1;
	const key = [
		origMap ? origMap.uuid : '-',
		origColor.getHexString(),
		transparent ? '1' : '0',
		String(opacity),
		// alpha 相关状态必须进键（同 vertexLightingCache 的理由）
		String((firstOrig as THREE.Material & { alphaTest?: number }).alphaTest ?? 0),
		String((firstOrig as THREE.Material & { side?: number }).side ?? 0),
		String((firstOrig as THREE.Material & { depthWrite?: boolean }).depthWrite ?? true),
		String((firstOrig as THREE.Material & { blending?: number }).blending ?? THREE.NormalBlending),
		(firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap
			? ((firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap as THREE.Texture).uuid
			: '-',
		(firstOrig.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe ? 'wf' : '-',
		// 同 vertexLightingCache：extras 整块进键，避免不同水材质/反射参数被并成一个。
		JSON.stringify(firstOrig.userData ?? {}),
	].join('|');
	let mat = fullbrightCache.get(key);
	if (!mat) {
		mat = new THREE.MeshBasicMaterial({ map: origMap, color: origColor });
		mat.name = firstOrig.name;
		copyMaterialRenderState(firstOrig, mat); // 含 alphaTest/alphaMap/side/depthWrite/blending/unlit
		fullbrightCache.set(key, mat);
	}
	return mat;
	};

	scene.traverse((obj) => {
		if (!(obj as THREE.Mesh).isMesh) return;
		const mesh = obj as THREE.Mesh;
		const geom = mesh.geometry as THREE.BufferGeometry;
		if (!geom) return;

		// 第 1 级逐顶点烘焙：先消掉条带之间的光照跳变（否则 Gouraud 会画成硬边）。只对带该属性的几何生效；无属性时零开销。逐顶点光照去接缝统一在合并之后做（见 render-session 的 mergeMain）：

		// `extras.unlit === true`（Source `UnlitGeneric` / `UnlitTwoTexture` / `WindowImposter`）：
		// 即使世界面带有 lightmap UV 也不得吃烘焙光照，避免 90° 盒体接缝产生明暗硬切。
		if (isUnlit(mesh)) {
			noLightmapRouted++;
			routeFullbright(mesh);
			return;
		}

		// `extras.hasLightmap === false` 表示该图元只有中性占位 UV，不得施加 lightmap。
		const hlGeom = (geom.userData as { hasLightmap?: unknown } | undefined)?.hasLightmap;
		const hlMesh = (mesh.userData as { hasLightmap?: unknown }).hasLightmap;
		const hasLightmap = hlGeom !== undefined ? hlGeom : hlMesh;
		if (hasLightmap === false || hasLightmap === undefined) {
			// 占位 UV 面 ⇒ 外部参照实现口径：white 兜底 = 贴图原色 fullbright prop 图元带 node extras.ambientCube
			noLightmapRouted++;
			routeFullbright(mesh);
			return;
		}

		// 检测 uv1 / uv2
		const hasUv1 = !!geom.getAttribute('uv1');
		const hasUv2 = !!geom.getAttribute('uv2');
		if (!hasUv1 && !hasUv2) {
			// 无 lightmap UV ⇒ 同上，fullbright 贴图原色（不吃三点光、不吃环境光）
			noLightmapRouted++;
			routeFullbright(mesh);
			return;
		}

		// UV 通道：不复制 uv1 → uv2。

		// 保留原材质的 map / color / transparent / opacity 等
		const origMat = mesh.material as THREE.Material | THREE.Material[];
		const firstOrig = Array.isArray(origMat) ? origMat[0] : origMat;
		const origBasic = firstOrig as THREE.MeshBasicMaterial;
		// 诊断开关（出帧脚本 `--debug-lightmap`）：去掉 albedo（map=null + color=white），
		// 只输出 lightmap 项本身 ⇒ 用于判定「画面暗是烘焙数据暗，还是 albedo/管线暗」。
		const debugLightmapOnly = readDebugLightmapOnly();
		const origMap = debugLightmapOnly
			? null
			: ((origBasic as unknown as { map?: THREE.Texture | null }).map ?? null);
		const origColor =
			(origBasic as unknown as { color?: THREE.Color }).color?.clone() ??
			new THREE.Color(0xffffff);
		const origTransparent = (firstOrig as THREE.Material).transparent ?? false;
		const origOpacity = (firstOrig as THREE.Material).opacity ?? 1;

		if (origMap && readDebugTexLinear()) {
			// 诊断：断言贴图像素已是线性 ⇒ 不再让 three 做 sRGB→linear 解码
			origMap.colorSpace = THREE.LinearSRGBColorSpace;
		}

		// 材质去重（见函数上方 lightmappedCache 注释）
		// 键必须覆盖「会改变材质或注入结果」的全部输入：map / color / transparent /
		// opacity / 两个诊断档位。
		const matKey = [
			origMap ? origMap.uuid : '-',
			debugLightmapOnly ? '#ffffff' : origColor.getHexString(),
			origTransparent ? '1' : '0',
			String(origOpacity),
			// alpha 相关状态必须进键（world 侧也有 $alphatest 格栅 / $translucent 玻璃）
			String((firstOrig as THREE.Material & { alphaTest?: number }).alphaTest ?? 0),
			String((firstOrig as THREE.Material & { side?: number }).side ?? 0),
			String((firstOrig as THREE.Material & { depthWrite?: boolean }).depthWrite ?? true),
		String((firstOrig as THREE.Material & { blending?: number }).blending ?? THREE.NormalBlending),
		(firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap
			? ((firstOrig as THREE.Material & { alphaMap?: THREE.Texture | null }).alphaMap as THREE.Texture).uuid
			: '-',
			String((firstOrig as THREE.Material & { blending?: number }).blending ?? THREE.NormalBlending),
			// `Wireframe` 着色器标记：线框与实体面不能共用同一个替换材质
			(firstOrig.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe ? 'wf' : '-',
			String((firstOrig.userData as { vbsp_basetexture2?: unknown } | undefined)?.vbsp_basetexture2 ?? '-'),
			String((firstOrig.userData as { vbsp_blendmodulate?: unknown } | undefined)?.vbsp_blendmodulate ?? '-'),
			String((firstOrig.userData as { vbsp_seamless_scale?: unknown } | undefined)?.vbsp_seamless_scale ?? '-'),
			(firstOrig.userData as { vbsp_ssbump?: boolean } | undefined)?.vbsp_ssbump ? 'ssb' : '-',
			String((firstOrig.userData as { vbsp_bumpmap?: unknown } | undefined)?.vbsp_bumpmap ?? '-'),
			JSON.stringify((firstOrig.userData as { vbsp_detail?: unknown } | undefined)?.vbsp_detail ?? null),
			String((firstOrig.userData as { vbsp_envmap_mask?: unknown } | undefined)?.vbsp_envmap_mask ?? '-'),
			JSON.stringify((firstOrig.userData as { vbsp_envmap?: unknown } | undefined)?.vbsp_envmap ?? null),
			JSON.stringify((firstOrig.userData as { vbsp_refract?: unknown } | undefined)?.vbsp_refract ?? null),
			debugLightmapOnly ? 'lmonly' : 'map',
			isNoInjectStage ? 'noinject' : readDebugAlbedoOnly() ? 'albonly' : 'inject',
		].join('|');
		let newMat = lightmappedCache.get(matKey);
		if (!newMat) {
			newMat = new THREE.MeshBasicMaterial({
				map: origMap,
				color: debugLightmapOnly ? new THREE.Color(0xffffff) : origColor,
				lightMap: readDebugAlbedoOnly() ? null : atlasTexture,
				lightMapIntensity: 1,
			});
			newMat.name = firstOrig.name;
			newMat.transparent = origTransparent;
			newMat.opacity = origOpacity;
			// 世界图元同样必须继承 alpha 相关状态（`$alphatest` 的格栅/铁丝网、
			// `$translucent` 的玻璃都在 world 侧有实例）
			copyMaterialRenderState(firstOrig, newMat);
			// 注入 RGBExp32 解码着色器（只在新建材质时执行一次；共享实例复用注入结果）。
			if (!isNoInjectStage && !readDebugAlbedoOnly()) {
				injectLightmapShader(newMat, atlasSize);
			}
			lightmappedCache.set(matKey, newMat);
		}

		// lightmap UV 通道：不显式设置就是 three 默认的 0 = 用漫反射 uv 采样（见 resolveLightmapUvChannel 注释）。
		atlasTexture!.channel = resolveLightmapUvChannel();

		mesh.material = newMat;
		applied++;
	});

	// 兜底：未被上面三条分支（`hasLightmap === false` / `=== true` 且带 uv1 / 无 uv1&uv2）接管的图元不能保留原材质，统一换成 fullbright 材质。
	let fallbackRouted = 0;
	scene.traverse((obj) => {
		if (!(obj as THREE.Mesh).isMesh) return;
		const mesh = obj as THREE.Mesh;
		const m = mesh.material as THREE.Material | THREE.Material[];
		const first = Array.isArray(m) ? m[0] : m;
		if (!first) return;
		// 已被本函数换过的（Basic）不再处理
		if ((first as THREE.Material).type === 'MeshBasicMaterial') return;
		fallbackRouted++;
		routeFullbright(mesh);
	});

	if (fullbright > 0) {
		console.info(
			`[lightmap] fullbright（无 lightmap 图元统一贴图原色，外部参照实现 white 兜底口径）mesh=${fullbright}` +
				`；其中 hasLightmap=false（中性占位 UV，必须跳过 lightmap 注入）=${noLightmapRouted}` +
				`；第 1 级逐顶点预烘焙（sp_<i>.vhv → _VBSP_VLIGHT）=${vertexLightingRouted}` +
				`；漏网兜底（非 Basic 原材质，含 unlit prop）=${fallbackRouted}`,
		);
	}

	return applied;
}

/** 装配后终扫：把任何仍带受光材质（`MeshStandardMaterial` 等）的 mesh 收敛到 fullbright。 */
export function fullbrightUnlitLitMaterials(scene: THREE.Object3D): number {
	let converted = 0;
	const dedup = new Map<string, THREE.MeshBasicMaterial>();
	scene.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		const cur = mesh.material as THREE.Material | THREE.Material[];
		const list = Array.isArray(cur) ? cur : [cur];
		let touched = false;
		const next = list.map((m) => {
			if (!m || m.type === 'MeshBasicMaterial') return m;
			const src = m as THREE.MeshBasicMaterial;
			const srcMap = (src as unknown as { map?: THREE.Texture | null }).map ?? null;
			const srcColor = src.color ? src.color.getHexString() : 'ffffff';
			const s = src as THREE.Material & {
				alphaTest?: number;
				alphaMap?: THREE.Texture | null;
				side?: number;
				depthWrite?: boolean;
				blending?: THREE.Blending;
			};
			const key = [
				srcMap?.uuid ?? '-',
				srcColor,
				src.transparent ? 1 : 0,
				src.opacity,
				s.alphaTest ?? 0,
				s.side ?? 0,
				s.depthWrite ?? true ? 1 : 0,
				s.blending ?? THREE.NormalBlending,
				s.alphaMap?.uuid ?? '-',
				(src.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe ? 'wf' : '-',
				JSON.stringify(src.userData ?? {}),
			].join('|');
			let basic = dedup.get(key);
			if (!basic) {
				basic = new THREE.MeshBasicMaterial({
					map: srcMap,
					color: src.color ? src.color.clone() : new THREE.Color(0xffffff),
				});
				basic.name = m.name;
				copyMaterialRenderState(m, basic);
				dedup.set(key, basic);
			}
			touched = true;
			return basic;
		});
		if (!touched) return;
		mesh.material = Array.isArray(cur) ? next : next[0];
		converted++;
		{
			const g = (globalThis as { __vbspFullbrightNames?: string[] }).__vbspFullbrightNames
				?? ((globalThis as unknown as { __vbspFullbrightNames: string[] }).__vbspFullbrightNames = []);
			if (g.length < 12) g.push((mesh.name || '(anon)') + '@' + (list[0]?.name || '?'));
		}
	});
	const fbn = (globalThis as { __vbspFullbrightNames?: string[] }).__vbspFullbrightNames;
	if (converted > 0 && fbn?.length) console.info('[lightmap] 终扫点名：' + fbn.join(' ｜ '));
	return converted;
}

/** 在 MeshBasicMaterial.onBeforeCompile 注入 RGBExp32 解码 + 手动双线性 shader： main 前插入两个函数、添加 uniform vbsp_AtlasSize、替换内联 lightmap 采样为 vbsp_ApplyLightmap，并防御性兼容 lightmap_fragment chunk。 */
function injectLightmapShader(
	material: THREE.MeshBasicMaterial,
	atlasSize: THREE.Vector2,
): void {
	// uniform 值需每次重编译重新设置（Three.js 不自动保留自定义 uniform）
	const uniformValue = { value: atlasSize.clone() };
	material.onBeforeCompile = (shader) => {
		shader.uniforms.vbsp_AtlasSize = uniformValue;
		shader.uniforms.vbspExposure = exposureUniform; registerInjectedMaterial(material); registerInjection(material, 'lightmap', String(fogMaxDensity));
		shader.uniforms.vbspLightGamma = lightGammaUniform;
		shader.uniforms.vbspLightFloor = lightFloorUniform;
		// 模式开关的运行期载体（全场景共享同一对象，见 `bakedMixUniform`）
		shader.uniforms.vbspBakedMix = bakedMixUniform;
		shader.uniforms.vbspHalfFloatAtlas = { value: material.lightMap?.userData?.vbspHalfFloat === true ? 1.0 : 0.0 };
		shader.uniforms.vbspStyleLightmapMap = styleLightmapMapUniform;
		shader.uniforms.vbspHasStyleLightmap = hasStyleLightmapUniform;
		shader.uniforms.vbspFogMaxDensity = fogMaxDensityUniform;
		(material as unknown as { __vbspLightmapUniformBound?: boolean }).__vbspLightmapUniformBound =
			true;

		const frag = shader.fragmentShader;
		const stage = readLightmapStage();

		// `native`：不替换任何东西，让 three 原生 lightmap 路径生效。
		if (stage === 'native') {
			// `applied: null`：刻意不是 `false` —— native 按设计"跳过注入"，既非成功也非失败。
			(material as unknown as { __vbspLightmapInject?: unknown }).__vbspLightmapInject = {
				stage,
				inlineHits: 0,
				chunkHits: 0,
				changed: false,
				applied: null,
				skipped: true,
				note: 'native 阶段：跳过自定义注入，保留 three 原生 lightmap 采样',
			};
			return;
		}

		// `broken`：故意用失配字面量（拼成一行）→ 预期命中 0（根因负控）
		const inlineSrc =
			stage === 'broken' ? BASIC_INLINE_LIGHTMAP_SRC_LEGACY_MISMATCH : BASIC_INLINE_LIGHTMAP_SRC;

		// 命中数统计：真计数（`split.length - 1`），与 `replace` 同语义。
		const before = frag;
		const inlineHits = frag.split(inlineSrc).length - 1;
		const chunkHits = frag.split(CHUNK_LIGHTMAP_INCLUDE).length - 1;

		// 插入函数定义（在 void main 前）
		const injected = VBSP_DECOMPRESS_LIGHTMAP_SAMPLE + '\n' + VBSP_APPLY_LIGHTMAP + '\n';

		// 先替换内联 lightmap 块（MeshBasicMaterial 实际路径）
		let updated = frag.replace(inlineSrc, BASIC_INLINE_LIGHTMAP_REPLACEMENT);
		// 兼容 chunk include 路径（防御性）
		updated = updated.replace(CHUNK_LIGHTMAP_INCLUDE, CHUNK_LIGHTMAP_REPLACEMENT);

		const changed = updated !== before;
		// 注入是否真的进了 shader —— 两条通道取或，且文本确实变了：只看内联通道会误报：three 若改走 `#include <lightmap_fragment>`
		const applied = (inlineHits > 0 || chunkHits > 0) && changed;

		// `broken` 的 `applied === false` 是设计预期（它故意用失配字面量证明
		// "字面量失配 ⇒ 注入静默失效 ⇒ 画面压暗"这条因果链），故单独归类，不算失败。
		const expectedFail = stage === 'broken';
		const record = {
			stage,
			inlineHits,
			chunkHits,
			changed,
			applied,
			expectedFail,
			fragLen: frag.length,
		};

		(
			material as unknown as {
				__vbspLightmapInject?: unknown;
				__vbspLightmapInjected?: boolean;
			}
		).__vbspLightmapInject = record;
		if (applied) {
			(
				material as unknown as { __vbspLightmapInjected?: boolean }
			).__vbspLightmapInjected = true;
		}

		if (!applied && !expectedFail) {
			const message =
				'[lightmap-shader] 注入未生效：fragment 里既没有内联 lightmap 块也没有 ' +
				'<lightmap_fragment> include（three 版本漂移？）——' +
				`内联命中=${inlineHits}、include 命中=${chunkHits}、stage=${stage}。` +
				'地图将只剩贴图、无烘焙光照。';
			// 字面量失配只让片元回落到原生采样路径（画面压暗、日志仍打成功），故此处除写 `__vbspLightmapInject` 外还置 `__vbspLightmapInjectFailed` 并抛错：除 `broken`（预期失败）外
			(
				globalThis as { __vbspLightmapInjectFailed?: boolean }
			).__vbspLightmapInjectFailed = true;
			throw new Error(message);
		}
		if (!applied && expectedFail) {
			// 负控：预期失败 —— 只记录、不抛（否则 `--stage broken` 直接崩溃、产不出对照帧）。
			(
				globalThis as { __vbspLightmapInjectExpectedFail?: boolean }
			).__vbspLightmapInjectExpectedFail = true;
			console.warn(
				`[lightmap-shader] stage=broken（负控，预期失败）：失配字面量命中 0 次 ⇒ 注入未生效。` +
					`内联命中=${inlineHits}、include 命中=${chunkHits}。`,
			);
		}

		// 插入函数定义 + uniform 声明（vbspExposure 与 atlasSize 并列，曝光旋钮）
		updated = VBSP_LIGHTMAP_UNIFORM_DECLS.join('\n') + '\n' + injected + updated;

		// spot 直接光：声明 + 在 lightmap 项之后累加（无 spot 时 count=0，循环体直接 break，零开销）。
		updated = SPOT_FRAG_DECLS + updated;
		// 在外层作用域声明 vbspLmTerm，并在 lightmap 调用处写入，使后续 ENVMAP_MODULATED('vbspLmTerm') 可用，
		// 避免世界面 $envmap 在暗洞内叠加未受烘焙光照调制的室外天空盒。
		updated = updated.replace(
			'#include <map_fragment>',
			'#include <map_fragment>\n\tvec3 vbspLmTerm = vec3(1.0);',
		);
		// 内联路径与 `#include <lightmap_fragment>` 路径最终都会换成同一句
		// `... += vbsp_ApplyLightmap(...)`；不能按内联原文找（chunk 路径下它已不在），
		// 必须按这个稳定调用点追加，否则 spot 项会被静默丢掉。
		const APPLY_LIGHTMAP_CALL = 'reflectedLight.indirectDiffuse += vbsp_ApplyLightmap(lightMap, vLightMapUv);';
		updated = updated
			.replace(
				APPLY_LIGHTMAP_CALL,
				'vbspLmTerm = vbsp_ApplyLightmap(lightMap, vLightMapUv);\n\treflectedLight.indirectDiffuse += vbspLmTerm;\n\treflectedLight.indirectDiffuse += vbspSpotLight(vbspSpotWPos);',
			)
			.replace(ENVMAP_INCLUDE_SRC, ENVMAP_MODULATED('vbspLmTerm'));
		// 挂上 spot 光 uniform（与 `vbspSpotLight` 注入配对）。
		shader.uniforms = Object.assign(shader.uniforms, spotUniforms);
		shader.vertexShader =
			SPOT_VERT_DECL +
			shader.vertexShader.replace(
				'#include <project_vertex>',
				'#include <project_vertex>\n\tvbspSpotWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\n\tvbspSpotWNorm = normalize( mat3( modelMatrix ) * normal );',
			);

		shader.fragmentShader = fogMaxDensityDefine() + updated;
	};
	material.needsUpdate = true;
}

/** 无 lightmap 图元的 fullbright 统一路径。 */
function applyFullbrightBasic(mesh: THREE.Mesh): THREE.MeshBasicMaterial {
	const origMat = mesh.material as THREE.Material | THREE.Material[];
	const firstOrig = Array.isArray(origMat) ? origMat[0] : origMat;
	const origBasic = firstOrig as THREE.MeshBasicMaterial;
	const origMap = (origBasic as unknown as { map?: THREE.Texture | null }).map ?? null;
	const origColor =
		(origBasic as unknown as { color?: THREE.Color }).color?.clone() ?? new THREE.Color(0xffffff);
	const newMat = new THREE.MeshBasicMaterial({
		map: origMap,
		color: origColor,
	});
	copyMaterialRenderState(firstOrig, newMat);
	mesh.material = newMat;
	return newMat;
}

/** 把渲染状态从原材质拷到替换材质（`MeshBasicMaterial`）。 */
function copyMaterialRenderState(src: THREE.Material | undefined, dst: THREE.MeshBasicMaterial): void {
	if (!src) return;
	const s = src as THREE.Material & {
		alphaTest?: number;
		alphaMap?: THREE.Texture | null;
		depthWrite?: boolean;
		depthTest?: boolean;
		blending?: THREE.Blending;
		polygonOffset?: boolean;
		polygonOffsetFactor?: number;
		polygonOffsetUnits?: number;
	};
	if (typeof s.alphaTest === 'number') dst.alphaTest = s.alphaTest;
	if (s.alphaMap) dst.alphaMap = s.alphaMap;
	if (typeof s.side === 'number') dst.side = s.side;
	if (typeof s.transparent === 'boolean') dst.transparent = s.transparent;
	if (typeof s.opacity === 'number') dst.opacity = s.opacity;
	if (typeof s.depthWrite === 'boolean') dst.depthWrite = s.depthWrite;
	// 透明材质不写深度：GLTFLoader 对 BLEND 只置 transparent，depthWrite 仍是 true；
	// 写深度会让后画的透明面互相遮挡，冰/玻璃叠层看起来像实心。
	if (dst.transparent) dst.depthWrite = false;
	if (typeof s.depthTest === 'boolean') dst.depthTest = s.depthTest;
	if (typeof s.blending === 'number') dst.blending = s.blending;
	// `extras.vbsp_additive`（Source `$additive 1`）：加色混合，`dst = dst + src`。
	if ((src.userData as { vbsp_additive?: boolean } | undefined)?.vbsp_additive) {
		dst.transparent = true;
		dst.blending = THREE.AdditiveBlending;
		dst.depthWrite = false;
		// 仅当同时声明 `$vertexalpha 1`（如 boreas 8 层位移烟幕，BSP 导出无顶点 alpha）时压到 0.10 避免叠白；
		// 普通 `$additive 1`（发光蝴蝶翅膀、香料颗粒等）按地图 tonemap 曝光衰减，避免双面叠层过曝发黄。
		if ((src.userData as { vbsp_vertexalpha?: boolean } | undefined)?.vbsp_vertexalpha) {
			dst.opacity = 0.10;
		} else {
			const addGain = Math.max(0.45, Math.min(0.85, getMapExposureScale() * 0.85));
			dst.opacity = Math.min(dst.opacity, addGain);
		}
	}
	if (typeof s.polygonOffset === 'boolean') dst.polygonOffset = s.polygonOffset;
	if (typeof s.polygonOffsetFactor === 'number') dst.polygonOffsetFactor = s.polygonOffsetFactor;
	if (typeof s.polygonOffsetUnits === 'number') dst.polygonOffsetUnits = s.polygonOffsetUnits;
	// unlit 旗标（`extras.unlit`）与其它 GLB 附加信息：整块浅拷，避免诊断口径失真
	dst.userData = { ...(src.userData ?? {}) };
	// `extras.vbsp_wireframe`（Source `Wireframe` 着色器：只画多边形边线）⇒ 用 three 的线框渲染复现。
	// 不置 `wireframe` 时该图元按实心面绘制。
	if ((src.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe) {
		dst.wireframe = true;
	}
	// `alphaTest > 0` 时 three 需要 `transparent` 与材质的 alphaTest 语义配合：
	// glTF 的 MASK 材质是 `transparent=false` + `alphaTest=cutoff`（GLTFLoader 的赋值形态），
	// 这里保持原样即可（three 对 alphaTest 的处理与 transparent 独立）。
	registerInjectedMaterial(dst);
	applyReflectionEnvMap(dst, src);
}

/** 第 1 级 prop 光照：逐顶点预烘焙（VRAD 的 `sp_<idx>.vhv`）→ 几何属性 `_VBSP_VLIGHT`。 */
function applyVertexLightingShader(mat: THREE.MeshBasicMaterial): void {
	mat.onBeforeCompile = (shader) => {
		shader.uniforms.vbspExposure = exposureUniform;
		shader.uniforms.vbspLightGamma = lightGammaUniform; registerInjectedMaterial(mat); registerInjection(mat, 'vertex-lighting', String(fogMaxDensity));
		shader.uniforms.vbspBakedMix = bakedMixUniform; shader.uniforms.vbspLightFloor = lightFloorUniform; shader.uniforms.vbspAmbientScale = ambientScaleUniform;
		// vhv 项专属增益（默认 1 = 关；试档旋钮，不参与任何默认观感）
		shader.uniforms.vbspVhvGain = vhvGainUniform;
		// 调试面板：vhv 项的伽马处理（0 = pow(2.2)，1 = 伽马空间直接乘）
		shader.uniforms.vbspVhvLinear = vhvLinearUniform;
		shader.uniforms.vbspFogMaxDensity = fogMaxDensityUniform;
		shader.uniforms = Object.assign(shader.uniforms, spotUniforms);
		// 声明必须来自共享常量（守卫断言"注入单元自洽"）
		const decls = [...VBSP_LIGHTMAP_UNIFORM_DECLS, 'uniform float vbspAmbientScale;', 'uniform float vbspVhvGain;', 'uniform float vbspVhvLinear;'].join('\n');
		// ⚠️ 这个数组进的是 fragment shader ⇒ 不能出现 `attribute` （GLSL 里 `attribute` 仅限 vertex 阶段，出现在 fragment 里时编译报 `'attribute' : Illegal use of reserved word` ⇒ program 无效 ⇒ 模型不渲染）。
		const fn = [
			'varying vec3 vbspVLight;',
			'vec3 vbspVertexLightTerm() {',
			// 纯纹理模式：逐顶点烘焙项恒 1.0（= 贴图原色），与 world 路径同一开关语义
			'	if (vbspBakedMix < 0.5) { return vec3(1.0); }',
			'	float g = max(vbspLightGamma, 0.001);',
			// 第 1 级只有 vhv 一项（cube 项已随重建层一起删除；不叠 cube 是为了不把间接光算两次）
			// ex = 2.2/g（把 vhv 当线性光）或 1（Source 语义：vhv 是伽马空间乘数，直接乘）。
			'	float ex = mix(2.2 / g, 1.0, clamp(vbspVhvLinear, 0.0, 1.0));',
			'	return pow(max(vbspVLight, vec3(vbspLightFloor)), vec3(ex)) * vbspVhvGain * vbspExposure;',
			'}',
		].join('\n');
		const vs = shader.vertexShader;
		const vsA = vs.replace(
			'#include <common>',
			SPOT_VERT_DECL + 'attribute vec3 ' + VERTEX_LIGHTING_ATTR + ';\nvarying vec3 vbspVLight;\n#include <common>',
		);
		const vsB0 =
			vsA !== vs
				? vsA.replace(
						'#include <begin_vertex>',
						'#include <begin_vertex>\n\tvbspVLight = ' + VERTEX_LIGHTING_ATTR + ';',
					)
				: vsA;
		const vsB =
			vsB0 !== vsA
				? vsB0.replace(
						'#include <project_vertex>',
						'#include <project_vertex>\n\tvbspSpotWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\n\tvbspSpotWNorm = normalize( mat3( modelMatrix ) * normal );',
					)
				: vsB0;
		const vsChanged = vsB !== vs;
		const fs = shader.fragmentShader;
		const mulSrc = 'reflectedLight.indirectDiffuse *= diffuseColor.rgb;';
		const fsA = fs
			.replace('#include <common>', SPOT_FRAG_DECLS + '\n' + decls + '\n' + fn + '\n#include <common>')
			.replace(
				mulSrc,
				mulSrc.slice(0, -1) + ' * vbspVertexLightTerm();\n\treflectedLight.indirectDiffuse += vbspSpotLight(vbspSpotWPos) * (diffuseColor.rgb + vec3(0.12));',
			)
			// `$envmap` 反射要被烘焙光照调制，见 `ENVMAP_MODULATED` 说明
			.replace(ENVMAP_INCLUDE_SRC, ENVMAP_MODULATED('vbspVertexLightTerm()'));
		const fsChanged = fsA !== fs;
		const applied = vsChanged && fsChanged;
		(mat as unknown as { __vbspVertexLightingInject?: unknown }).__vbspVertexLightingInject = {
			applied,
			vsChanged,
			fsChanged,
		};
		if (!applied) {
			console.error(
				'[vertex-lighting] 注入未生效：vs=' + vsChanged + ' fs=' + fsChanged,
			);
			return;
		}
		shader.vertexShader = vsB;
		shader.fragmentShader = fogMaxDensityDefine() + fsA;
	};
	mat.needsUpdate = true;
}

export interface AmbientCubeUniform {
	value: THREE.Vector3[];
	/** 创建 uniform 时已乘入 value 的量级补偿；动态重采样写回时须再次乘入。 */
	gain: number;
}

/**
 * 材质 → 可变 leaf ambient cube uniform 映射（WeakMap 而非 `mat.userData`）：
 * Three.js 的 `mat.clone()` 会对 `userData` 执行 `JSON.parse(JSON.stringify(...))`，
 * 把 `THREE.Vector3[]` 退化成无 `.set()` 方法的纯对象，导致 `DynamicAmbientTracker.update`
 * 在动态实体移动时逐帧抛出 `TypeError: u.value[j].set is not a function`。
 */
const ambCubeUniformByMat = new WeakMap<THREE.Material, AmbientCubeUniform>();

export function getAmbientCubeUniform(mat: THREE.Material): AmbientCubeUniform | undefined {
	return ambCubeUniformByMat.get(mat);
}

/** 保留注入链和程序缓存键，但每份材质独占可写的六向光照。 */
export function cloneLitMaterial(source: THREE.Material): THREE.Material {
	const copy = source.clone();
	if (source.defines) copy.defines = { ...source.defines };
	const cube = getAmbientCubeUniform(source);
	copy.customProgramCacheKey = () => source.customProgramCacheKey();
	if (!cube) {
		copy.onBeforeCompile = source.onBeforeCompile;
		return copy;
	}
	const own = { gain: cube.gain, value: cube.value.map(v => v.clone()) };
	ambCubeUniformByMat.set(copy, own);
	copy.onBeforeCompile = (shader, renderer) => {
		source.onBeforeCompile(shader, renderer);
		shader.uniforms.vbspAmbCube = own;
	};
	return copy;
}

/** prop 静态光照：leaf ambient cube（6 面线性 RGB）按法线平方加权乘入 fullbright 材质；`ambientGain` 是 cube 路径共享的量级补偿。 */
function applyAmbientCubeIfAny(mesh: THREE.Mesh, mat: THREE.MeshBasicMaterial, ambientGain = 1): void {
	// cube 写在 node extras 上（`src/wasm-core/model_integrator/mod.rs` 里把 `ambient_cube` 写成 `extras.ambientCube` 的那一段），而 mul
	const cube = resolveAmbientCube(mesh);
	// 命中统计（首帧后由 renderer-main 的 reportInjectStatsOnce 打日志）：
	// hit/miss 按 mesh 调用计；nodes 按独立 cube 引用去重（= 带 cube 的 prop node 数）
	const st = ((globalThis as { __vbspAmbientStats?: { hit: number; miss: number; nodes: Set<unknown> } })
		.__vbspAmbientStats ??= { hit: 0, miss: 0, nodes: new Set<unknown>() });
	if (!Array.isArray(cube) || cube.length !== 18) {
		st.miss++;
		return;
	}
	st.hit++;
	st.nodes.add(cube);
	const gain = Number.isFinite(ambientGain) && ambientGain > 0 ? ambientGain : 1;
	const uniformValue: AmbientCubeUniform = {
		value: Array.from({ length: 6 }, (_, i) =>
			new THREE.Vector3(cube[i * 3] * gain, cube[i * 3 + 1] * gain, cube[i * 3 + 2] * gain),
		),
		gain,
	};
	// 暴露可变 uniform 向量数组：动态实体移出室内后由 DynamicAmbientTracker 平滑原地更新，免重编译。
	ambCubeUniformByMat.set(mat, uniformValue);
	mat.onBeforeCompile = (shader) => {
		shader.uniforms.vbspAmbCube = uniformValue;
		shader.uniforms.vbspExposure = exposureUniform; registerInjectedMaterial(mat); registerInjection(mat, 'ambient-cube', String(fogMaxDensity));
		shader.uniforms.vbspLightGamma = lightGammaUniform;
		shader.uniforms.vbspLightFloor = lightFloorUniform;
		shader.uniforms.vbspAmbientScale = ambientScaleUniform;
		shader.uniforms.vbspBakedMix = bakedMixUniform;
		shader.uniforms.vbspFogMaxDensity = fogMaxDensityUniform;
		shader.uniforms = Object.assign(shader.uniforms, spotUniforms);
		const vs = shader.vertexShader;
		const vsA = vs.replace(
			'#include <common>',
			SPOT_VERT_DECL + 'varying vec3 vbspWNormal;\n#include <common>',
		);
		const vsB0 =
			vsA !== vs
				? vsA.replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvbspWNormal = normalize( mat3( modelMatrix ) * normal );')
				: vsA;
		const vsB =
			vsB0 !== vsA
				? vsB0.replace('#include <project_vertex>', '#include <project_vertex>\n\tvbspSpotWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\n\tvbspSpotWNorm = normalize( mat3( modelMatrix ) * normal );')
				: vsB0;
		const vsChanged = vsB !== vs;
		const fs = shader.fragmentShader;
		const ambFn = [
			// ⚠️ 声明必须来自共享常量（不是手写副本）：本路径的 `vbspAmbientWeight`
			// 读了 `vbspLightFloor`，手写声明时漏掉它 ⇒ fragment 编译失败 ⇒ 带 cube 的 prop
			// 与水/远地面全部不渲染（症状：模型完全透明但有碰撞）。
			...VBSP_LIGHTMAP_UNIFORM_DECLS,
			...VBSP_AMBIENT_UNIFORM_DECLS,
			'varying vec3 vbspWNormal;',
			"vec3 vbspAmbientRaw() {",
			"	vec3 n = normalize( vbspWNormal );",
			"	vec3 c = vec3( 0.0 );",
			// Source 轴由 Three 世界轴换回（Sx=n.z, Sy=n.x, Sz=n.y），再按面序 +X/-X/+Y/-Y/+Z/-Z 加权。
			"	c += vbspAmbCube[ n.z < 0.0 ? 1 : 0 ] * ( n.z * n.z );",
			"	c += vbspAmbCube[ n.x < 0.0 ? 3 : 2 ] * ( n.x * n.x );",
			"	c += vbspAmbCube[ n.y < 0.0 ? 5 : 4 ] * ( n.y * n.y );",
			"	return max(c, vec3(0.0));",
			"}",
			// ⚠️ 显示 gamma 只能套在光照项上（与 `vbsp_ApplyLightmap` 同因）： `reflectedLight.indirectDiffuse *= diffuseColor.rgb` 之后，indirectDi
			"vec3 vbspAmbientWeight() {",
			// 纯纹理模式：ambient cube 项恒 1.0（不吃烘焙光照），与另两条路径同一开关
			"	if (vbspBakedMix < 0.5) { return vec3(1.0); }",
			// 下限（加法）：同 `vbsp_ApplyLightmap` —— 纯黑必须靠加法解决，倍率救不回 0。
			"	return pow( max(vbspAmbientRaw(), vec3(vbspLightFloor)), vec3(1.0 / max(vbspLightGamma, 0.001)) ) * vbspExposure * vbspAmbientScale;",
			"}",
		].join('\n');
		const mulSrc =
			'reflectedLight.indirectDiffuse *= diffuseColor.rgb;';
		const fsA = fs
			.replace('#include <common>', SPOT_FRAG_DECLS + '\n' + ambFn + '\n#include <common>')
			.replace(
				mulSrc,
				mulSrc.slice(0, -1) + ' * vbspAmbientWeight();\n\treflectedLight.indirectDiffuse += vbspSpotLight(vbspSpotWPos) * (diffuseColor.rgb + vec3(0.12));',
			)
			// 同上：`$envmap` 反射要被第 2 级 ambient 光照调制
			.replace(ENVMAP_INCLUDE_SRC, ENVMAP_MODULATED('vbspAmbientWeight()'));
		const fsChanged = fsA !== fs;
		const applied = vsChanged && fsChanged;
		(
			mat as unknown as { __vbspAmbientInject?: unknown }
		).__vbspAmbientInject = { applied, vsChanged, fsChanged };
		if (!applied) {
			// 不静默：three 版本漂移导致锚点失配时明确报出（fullbright 兜底仍可渲染）
			console.error('[ambient-cube] 注入未生效：vs=' + vsChanged + ' fs=' + fsChanged);
			return;
		}
		shader.vertexShader = vsB;
		shader.fragmentShader = fogMaxDensityDefine() + fsA;
	};
	mat.needsUpdate = true;
}

/** 实例化静态道具的第 2 级 ambientCube 路径：把本批 N 个实例的 6 面 RGB（18 float/实例）打进 `6 × N` 的 `RGBA32F` DataTexture，在 vertex shader */
function applyInstancedAmbientCube(mesh: THREE.Mesh, rawCubes: Float32Array): void {
	const count = Math.floor(rawCubes.length / 18);
	if (count <= 0) {
		applyFullbrightBasic(mesh);
		return;
	}
	const gain = effectivePropCubeGain();
	const texData = new Float32Array(6 * count * 4);
	for (let i = 0; i < count; i++) {
		const srcBase = i * 18;
		const dstBase = i * 24;
		for (let f = 0; f < 6; f++) {
			texData[dstBase + f * 4] = rawCubes[srcBase + f * 3] * gain;
			texData[dstBase + f * 4 + 1] = rawCubes[srcBase + f * 3 + 1] * gain;
			texData[dstBase + f * 4 + 2] = rawCubes[srcBase + f * 3 + 2] * gain;
			texData[dstBase + f * 4 + 3] = 1.0;
		}
	}
	const cubeTex = new THREE.DataTexture(texData, 6, count, THREE.RGBAFormat, THREE.FloatType);
	cubeTex.minFilter = THREE.NearestFilter;
	cubeTex.magFilter = THREE.NearestFilter;
	cubeTex.generateMipmaps = false;
	cubeTex.needsUpdate = true;

	const mat = applyFullbrightBasic(mesh);
	(mat.userData as Record<string, unknown>).__vbspAmbCubeTex = cubeTex;
	mat.customProgramCacheKey = () => 'vbsp-inst-ambcube-fogcap';
	const cubeTexUniform = { value: cubeTex };

	mat.onBeforeCompile = (shader) => {
		shader.uniforms.vbspAmbCubeTex = cubeTexUniform;
		shader.uniforms.vbspExposure = exposureUniform;
		registerInjectedMaterial(mat);
		registerInjection(mat, 'ambient-cube', String(fogMaxDensity));
		shader.uniforms.vbspLightGamma = lightGammaUniform;
		shader.uniforms.vbspLightFloor = lightFloorUniform;
		shader.uniforms.vbspAmbientScale = ambientScaleUniform;
		shader.uniforms.vbspBakedMix = bakedMixUniform;
		shader.uniforms.vbspFogMaxDensity = fogMaxDensityUniform;
		shader.uniforms = Object.assign(shader.uniforms, spotUniforms);

		const vs = shader.vertexShader;
		const vsA = vs.replace(
			'#include <common>',
			SPOT_VERT_DECL + 'uniform sampler2D vbspAmbCubeTex;\nvarying vec3 vbspInstAmbRaw;\n#include <common>',
		);
		const vsB0 =
			vsA !== vs
				? vsA.replace(
						'#include <begin_vertex>',
						[
							'#include <begin_vertex>',
							'\tmat4 vbspInstMat = modelMatrix;',
							'\t#ifdef USE_INSTANCING',
							'\tvbspInstMat = modelMatrix * instanceMatrix;',
							'\t#endif',
							'\tvec3 vbspWN = normalize( mat3( vbspInstMat ) * normal );',
							'\tvec3 vbspAmbC = vec3( 0.0 );',
							'\tvbspAmbC += texelFetch( vbspAmbCubeTex, ivec2( vbspWN.z < 0.0 ? 1 : 0, gl_InstanceID ), 0 ).rgb * ( vbspWN.z * vbspWN.z );',
							'\tvbspAmbC += texelFetch( vbspAmbCubeTex, ivec2( vbspWN.x < 0.0 ? 3 : 2, gl_InstanceID ), 0 ).rgb * ( vbspWN.x * vbspWN.x );',
							'\tvbspAmbC += texelFetch( vbspAmbCubeTex, ivec2( vbspWN.y < 0.0 ? 5 : 4, gl_InstanceID ), 0 ).rgb * ( vbspWN.y * vbspWN.y );',
							'\tvbspInstAmbRaw = max( vbspAmbC, vec3( 0.0 ) );',
						].join('\n'),
					)
				: vsA;
		const vsB =
			vsB0 !== vsA
				? vsB0.replace(
						'#include <project_vertex>',
						'#include <project_vertex>\n\tvbspSpotWPos = ( vbspInstMat * vec4( transformed, 1.0 ) ).xyz;\n\tvbspSpotWNorm = normalize( mat3( vbspInstMat ) * normal );',
					)
				: vsB0;
		const vsChanged = vsB !== vs;

		const fs = shader.fragmentShader;
		const ambFn = [
			...VBSP_LIGHTMAP_UNIFORM_DECLS,
			'uniform float vbspAmbientScale;',
			'varying vec3 vbspInstAmbRaw;',
			'vec3 vbspAmbientWeight() {',
			'\tif (vbspBakedMix < 0.5) { return vec3(1.0); }',
			'\treturn pow( max(vbspInstAmbRaw, vec3(vbspLightFloor)), vec3(1.0 / max(vbspLightGamma, 0.001)) ) * vbspExposure * vbspAmbientScale;',
			'}',
		].join('\n');
		const mulSrc = 'reflectedLight.indirectDiffuse *= diffuseColor.rgb;';
		const fsA = fs
			.replace('#include <common>', SPOT_FRAG_DECLS + '\n' + ambFn + '\n#include <common>')
			.replace(
				mulSrc,
				mulSrc.slice(0, -1) +
					' * vbspAmbientWeight();\n\treflectedLight.indirectDiffuse += vbspSpotLight(vbspSpotWPos) * (diffuseColor.rgb + vec3(0.12));',
			)
			.replace(ENVMAP_INCLUDE_SRC, ENVMAP_MODULATED('vbspAmbientWeight()'));
		const fsChanged = fsA !== fs;
		if (!vsChanged || !fsChanged) {
			console.error('[instanced-ambient-cube] 注入未生效：vs=' + vsChanged + ' fs=' + fsChanged);
			return;
		}
		shader.vertexShader = vsB;
		shader.fragmentShader = fogMaxDensityDefine() + fsA;
	};
	mat.needsUpdate = true;
}

/** 从 Mesh 自身向上找 propLightmapRect 与 propLightmapPage（静态道具 `.ppl` 多页图集归一化子矩形）。 */
function resolvePropLightmapRect(
	mesh: THREE.Mesh,
): { rect: readonly [number, number, number, number]; page: number } | undefined {
	let obj: THREE.Object3D | null = mesh;
	for (let depth = 0; depth < 16 && obj; depth++) {
		const ud = obj.userData as { propLightmapRect?: unknown; propLightmapPage?: unknown };
		const r = ud.propLightmapRect;
		if (Array.isArray(r) && r.length === 4) {
			const rawPage = Number(ud.propLightmapPage ?? 0);
			const page = Number.isInteger(rawPage) && rawPage >= 0 ? rawPage : 0;
			return { rect: [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])], page };
		}
		obj = obj.parent;
	}
	return undefined;
}

/** 浅克隆几何并挂载映射到图集子矩形的 `_vbsp_proplm_uv` 属性，避免同模型多实例互覆。 */
function attachPropLightmapUv(
	mesh: THREE.Mesh,
	rect: readonly [number, number, number, number],
): boolean {
	const geom = mesh.geometry as THREE.BufferGeometry | undefined;
	const uv = geom?.getAttribute('uv');
	if (!geom || !uv) return false;
	const cloned = geom.clone();
	const out = new Float32Array(uv.count * 2);
	const [u0, v0, du, dv] = rect;
	for (let i = 0; i < uv.count; i++) {
		const u = Math.min(1, Math.max(0, uv.getX(i)));
		const v = Math.min(1, Math.max(0, uv.getY(i)));
		out[i * 2] = u0 + u * du;
		out[i * 2 + 1] = v0 + v * dv;
	}
	cloned.setAttribute(PROP_LIGHTMAP_UV_ATTR, new THREE.BufferAttribute(out, 2));
	mesh.geometry = cloned;
	return true;
}

/** 第 0 级 prop 光照：逐 texel 预烘焙图集（`texelslighting_<idx>.ppl`）。 */
function applyPropLightmapShader(mat: THREE.MeshBasicMaterial, propAtlas: THREE.Texture): void {
	const propAtlasUniform = { value: propAtlas };
	mat.onBeforeCompile = (shader) => {
		shader.uniforms.vbspPropLightmap = propAtlasUniform;
		shader.uniforms.vbspExposure = exposureUniform;
		shader.uniforms.vbspLightGamma = lightGammaUniform;
		registerInjectedMaterial(mat);
		registerInjection(mat, 'prop-lightmap', String(fogMaxDensity));
		shader.uniforms.vbspBakedMix = bakedMixUniform;
		shader.uniforms.vbspLightFloor = lightFloorUniform;
		shader.uniforms.vbspAmbientScale = ambientScaleUniform;
		shader.uniforms.vbspVhvGain = vhvGainUniform;
		shader.uniforms.vbspVhvLinear = vhvLinearUniform;
		shader.uniforms.vbspFogMaxDensity = fogMaxDensityUniform;
		shader.uniforms = Object.assign(shader.uniforms, spotUniforms);
		const decls = [
			...VBSP_LIGHTMAP_UNIFORM_DECLS,
			'uniform float vbspAmbientScale;',
			'uniform float vbspVhvGain;',
			'uniform float vbspVhvLinear;',
			'uniform sampler2D vbspPropLightmap;',
		].join('\n');
		const fn = [
			'varying vec2 vbspPropLmUv;',
			'vec3 vbspPropLightmapTerm() {',
			'	if (vbspBakedMix < 0.5) { return vec3(1.0); }',
			'	float g = max(vbspLightGamma, 0.001);',
			'	vec3 raw = texture2D(vbspPropLightmap, vbspPropLmUv).rgb * 2.0;',
			'	float ex = mix(2.2 / g, 1.0, clamp(vbspVhvLinear, 0.0, 1.0));',
			'	return pow(max(raw, vec3(vbspLightFloor)), vec3(ex)) * vbspVhvGain * vbspExposure;',
			'}',
		].join('\n');
		const vs = shader.vertexShader;
		const vsA = vs.replace(
			'#include <common>',
			SPOT_VERT_DECL + 'attribute vec2 ' + PROP_LIGHTMAP_UV_ATTR + ';\nvarying vec2 vbspPropLmUv;\n#include <common>',
		);
		const vsB0 =
			vsA !== vs
				? vsA.replace(
						'#include <begin_vertex>',
						'#include <begin_vertex>\n\tvbspPropLmUv = ' + PROP_LIGHTMAP_UV_ATTR + ';',
					)
				: vsA;
		const vsB =
			vsB0 !== vsA
				? vsB0.replace(
						'#include <project_vertex>',
						'#include <project_vertex>\n\tvbspSpotWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\n\tvbspSpotWNorm = normalize( mat3( modelMatrix ) * normal );',
					)
				: vsB0;
		const vsChanged = vsB !== vs;
		const fs = shader.fragmentShader;
		const mulSrc = 'reflectedLight.indirectDiffuse *= diffuseColor.rgb;';
		const fsA = fs
			.replace('#include <common>', SPOT_FRAG_DECLS + '\n' + decls + '\n' + fn + '\n#include <common>')
			.replace(
				mulSrc,
				mulSrc.slice(0, -1) + ' * vbspPropLightmapTerm();\n\treflectedLight.indirectDiffuse += vbspSpotLight(vbspSpotWPos) * (diffuseColor.rgb + vec3(0.12));',
			)
			.replace(ENVMAP_INCLUDE_SRC, ENVMAP_MODULATED('vbspPropLightmapTerm()'));
		const fsChanged = fsA !== fs;
		if (!vsChanged || !fsChanged) {
			console.error('[prop-lightmap] 注入未生效：vs=' + vsChanged + ' fs=' + fsChanged);
			return;
		}
		shader.vertexShader = vsB;
		shader.fragmentShader = fogMaxDensityDefine() + fsA;
	};
	mat.needsUpdate = true;
}

/** 从 Mesh 自身向上找 ambientCube（一路回溯到根；多层 Group 的 extras 在最外层节点上）。固定只回溯 2 层会漏掉层级更深的 prop。 */
function resolveAmbientCube(mesh: THREE.Mesh): unknown {
	let obj: THREE.Object3D | null = mesh;
	for (let depth = 0; depth < 16 && obj; depth++) {
		const c = (obj.userData as { ambientCube?: unknown }).ambientCube;
		if (c !== undefined) return c;
		obj = obj.parent;
	}
	return undefined;
}
/** 注入材质的雾密度上限宏与运行期 uniform 声明（主世界与 3D 天空盒共享程序、每遍独立切上限）。 */
function fogMaxDensityDefine(): string {
	(globalThis as { __vbspFogDefine?: string }).__vbspFogDefine = 'UNIFORM:' + fogMaxDensityUniform.value;
	return '#define FOG_MAX_DENSITY\nuniform float vbspFogMaxDensity;\n';
}

/** 全局安装夹取式 `fog_fragment`（幂等；未定义该宏的程序不受影响）。 */
function installFogMaxDensity(): void {
	const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
	const cur = chunks.fog_fragment;
	if (cur && !cur.includes('FOG_MAX_DENSITY')) {
		chunks.fog_fragment = cur.replace(FOG_SMOOTHSTEP, FOG_SMOOTHSTEP_CAPPED);
	(globalThis as { __vbspFogChunkPatched?: boolean }).__vbspFogChunkPatched = Boolean(chunks.fog_fragment && chunks.fog_fragment.includes('FOG_MAX_DENSITY'));
	}
}
installFogMaxDensity();
