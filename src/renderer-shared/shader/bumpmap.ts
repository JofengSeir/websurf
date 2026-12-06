/**
 * `$bumpmap`（法线贴图）渲染端注入 —— 冰面/岩石/金属的凹凸高光与 Fresnel 质感（T-627 / T-454 P8）。
 *
 * 1. 修复了此前链在 `ENVMAP_MODULATED` 之后时 `.replace('#include <envmap_fragment>', ...)` 静默命不中的问题：
 *    同时兼容原始 `#include <envmap_fragment>` 与已展开的 `vec3 reflectVec = vReflect;`。
 * 2. 使用片元屏幕空间导数（`dFdx`/`dFdy`）构造安全切线空间（TBN），无需额外顶点 TANGENT 属性即可
 *    将法线图转入世界空间并做 3D `reflect(-V, Nw)` 扰动 + Fresnel 边缘高光 + 方向性微高光。
 * 3. 对半透明反射材质（如 `ice_transparent`、玻璃）应用视角相关的 Fresnel 透射/边缘厚度调制：
 *    正视更通透、掠射更有冰晶/玻璃光泽与边缘实体感。
 * 4. 支持 `$normalmapalphaenvmapmask` / `$basealphaenvmapmask` 环境反射遮罩。
 */
import * as THREE from 'three';
import { registerInjection } from './injection-registry.js';

const BUMP_TEXTURE_KEY = 'vbsp_bumpmap';
const bumpByTexIndex = new Map<number, THREE.Texture>();
const bumpByFallbackKey = new Map<string, THREE.Texture>();
const patched = new WeakSet<THREE.Material>();
const DEFAULT_STRENGTH = 0.45;
const DEFAULT_DETAIL = 0.55;

function strengthOverride(): number | null {
	const v = (globalThis as { __vbspBumpStrength?: unknown }).__vbspBumpStrength;
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function detailOverride(): number | null {
	const v = (globalThis as { __vbspBumpDetail?: unknown }).__vbspBumpDetail;
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

interface TextureDependencyParser {
	getDependency(type: string, index: number): Promise<unknown>;
}

function materialsOf(mesh: THREE.Mesh): THREE.Material[] {
	return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function keyOf(material: THREE.Material): string {
	const map = (material as THREE.MeshBasicMaterial).map;
	return map ? 'tex:' + map.uuid : 'mat:' + material.uuid;
}

function bumpForMaterial(material: THREE.Material): THREE.Texture | undefined {
	const idx = (material.userData as Record<string, unknown> | undefined)?.[BUMP_TEXTURE_KEY];
	if (typeof idx === 'number') {
		const byIdx = bumpByTexIndex.get(idx);
		if (byIdx) return byIdx;
	}
	return bumpByFallbackKey.get(keyOf(material));
}

export async function collectBumpTextures(
	gltf: unknown,
	root: THREE.Object3D,
	maxAnisotropy = 1,
): Promise<number> {
	const parser = (gltf as { parser?: TextureDependencyParser } | null)?.parser;
	if (!parser) return 0;
	const wanted = new Map<string, number>();
	const wantedIndices = new Set<number>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of materialsOf(mesh)) {
			const index = (material.userData as Record<string, unknown> | undefined)?.[BUMP_TEXTURE_KEY];
			if (typeof index === 'number') {
				wanted.set(keyOf(material), index);
				wantedIndices.add(index);
			}
		}
	});
	const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
	let collected = 0;
	for (const index of wantedIndices) {
		try {
			const texture = (await parser.getDependency('texture', index)) as THREE.Texture | null;
			if (!texture) continue;
			texture.colorSpace = THREE.NoColorSpace;
			texture.wrapS = THREE.RepeatWrapping;
			texture.wrapT = THREE.RepeatWrapping;
			if (aniso > 1 && texture.anisotropy < aniso) {
				texture.anisotropy = aniso;
			}
			texture.needsUpdate = true;
			bumpByTexIndex.set(index, texture);
			collected++;
		} catch {
			// 解析失败则退回无凹凸细节
		}
	}
	for (const [key, index] of wanted) {
		const tex = bumpByTexIndex.get(index);
		if (tex) bumpByFallbackKey.set(key, tex);
	}
	return collected;
}

/** 给单个材质链上安全 TBN 法线扰动与 Fresnel 反射调制注入。 */
export function applyBumpToMaterial(
	material: THREE.Material,
	bump: THREE.Texture,
	strength = DEFAULT_STRENGTH,
): void {
	if (patched.has(material)) return;
	patched.add(material);
	const ud = (material.userData ?? {}) as Record<string, unknown>;
	const maskMode = ud.vbsp_envmap_mask === 'bump_alpha' ? 2 : ud.vbsp_envmap_mask === 'base_alpha' ? 1 : 0;
	const isTranslucentEnv =
		material.transparent === true &&
		material.blending !== THREE.AdditiveBlending &&
		Boolean((material as THREE.MeshBasicMaterial).envMap || ud.vbsp_envmap);
	const tag = `${strength.toFixed(3)}|m${maskMode}|t${isTranslucentEnv ? 1 : 0}`;
	registerInjection(material, 'bumpmap', tag);

	const previous = material.onBeforeCompile;
	material.onBeforeCompile = (shader, renderer) => {
		if (typeof previous === 'function') previous.call(material, shader, renderer);

		const mapChunk = (THREE.ShaderChunk as unknown as Record<string, string>).map_fragment ?? '';
		const uv = /texture2D\(\s*map\s*,\s*([A-Za-z_]\w*)\s*\)/.exec(mapChunk)?.[1] ?? 'vMapUv';
		const envChunk = (THREE.ShaderChunk as unknown as Record<string, string>).envmap_fragment ?? '';

		// 细节注入的定位不能只认 '#include <map_fragment>'：世界过渡（WVT）seamless 模式会把标准 UV
		// 采样整块换掉，最终 shader 里没有这个锚点（bumpmap 在 WVT 之后注册，onBeforeCompile 先跑 WVT）。
		// 旧实现此时 replace 静默失败，而下面的 envPrep 仍引用 vbspBumpSample / vbspBumpFres /
		// vbspBumpWvt ⇒ GLSL 编译失败、材质变黑。这里按锚点可用性分级定位：
		//   1) 标准管线：#include <map_fragment>（原位置不变）；
		//   2) WVT seamless：世界过渡恒会插入的 mix 行 —— 此时 diffuseColor 已是最终基础色，
		//      只在它之后做法线扰动/Fresnel，绝不能再采样 map；
		//   3) 兜底：#include <opaque_fragment> 之前（basic 管线 map 之后，uv 变量可用）。
		// 三个锚点都找不到就直接放弃注入，宁可不加细节，也不产出编译不过的 shader。
		const mapAnchor = '#include <map_fragment>';
		const wvtMixAnchor = 'diffuseColor.rgb = mix(diffuseColor.rgb, vbspSecondColor, vbspFinalBlend);';
		const envAnchor = '#include <envmap_fragment>';
		const opaqueAnchor = '#include <opaque_fragment>';
		const hasMapAnchor = shader.fragmentShader.includes(mapAnchor);
		const hasWvtAnchor = !hasMapAnchor && shader.fragmentShader.includes(wvtMixAnchor);
		const hasEnvAnchor = !hasMapAnchor && !hasWvtAnchor && shader.fragmentShader.includes(envAnchor);
		const hasOpaqueAnchor =
			!hasMapAnchor && !hasWvtAnchor && !hasEnvAnchor && shader.fragmentShader.includes(opaqueAnchor);
		if (!hasMapAnchor && !hasWvtAnchor && !hasEnvAnchor && !hasOpaqueAnchor) return;

		shader.uniforms.vbspBumpTex = { value: bump };
		shader.uniforms.vbspBumpStrength = { value: strength };
		shader.uniforms.vbspBumpDetail = { value: detailOverride() ?? DEFAULT_DETAIL };
		shader.uniforms.vbspBumpMaskMode = { value: maskMode };
		shader.uniforms.vbspBumpTranslucent = { value: isTranslucentEnv ? 1 : 0 };

		// 顶点传递世界坐标供片元 dFdx/dFdy 求切线空间与 Fresnel 视线方向
		if (!shader.vertexShader.includes('vbspBumpWPos')) {
			shader.vertexShader = shader.vertexShader
				.replace('#include <common>', 'varying vec3 vbspBumpWPos;\n#include <common>')
				.replace(
					'#include <project_vertex>',
					'#include <project_vertex>\n\tvbspBumpWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
				);
		}

		const bumpDecls = [
			'varying vec3 vbspBumpWPos;',
			'uniform sampler2D vbspBumpTex;',
			'uniform float vbspBumpStrength;',
			'uniform float vbspBumpDetail;',
			'uniform float vbspBumpMaskMode;',
			'uniform float vbspBumpTranslucent;',
			'vec3 vbspPerturbNormal(vec3 wPos, vec2 uvCoord, vec3 tangentN) {',
			'	vec3 dPdx = dFdx(wPos);',
			'	vec3 dPdy = dFdy(wPos);',
			'	vec3 geoN = cross(dPdx, dPdy);',
			'	float geoLen = length(geoN);',
			'	vec3 N = geoLen > 1e-8 ? geoN / geoLen : vec3(0.0, 1.0, 0.0);',
			'	vec2 duv1 = dFdx(uvCoord);',
			'	vec2 duv2 = dFdy(uvCoord);',
			'	vec3 dp2perp = cross(dPdy, N);',
			'	vec3 dp1perp = cross(N, dPdx);',
			'	vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;',
			'	vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;',
			'	float invmax = inversesqrt(max(dot(T, T), dot(B, B)) + 1e-10);',
			'	if (!all(greaterThan(vec2(dot(T, T), dot(B, B)), vec2(1e-12)))) return N;',
			'	mat3 tbn = mat3(T * invmax, B * invmax, N);',
			'	return normalize(tbn * tangentN);',
			'}',
		].join('\n');

		const isWvt = shader.fragmentShader.includes('vbspBlend');
		const detailLines = [
			'\tvec4 vbspBumpSample = texture2D(vbspBumpTex, ' + uv + ');',
			'\tvec2 vbspBumpXy = vbspBumpSample.xy * 2.0 - 1.0;',
			...(isWvt ? ['\tfloat vbspBumpWvt = 1.0 - clamp(vbspBlend, 0.0, 1.0);'] : []),
			'\tvec3 vbspTangentN = normalize(vec3(vbspBumpXy * vbspBumpStrength' + (isWvt ? ' * vbspBumpWvt' : '') + ', sqrt(max(0.05, 1.0 - dot(vbspBumpXy, vbspBumpXy)))));',
			'\tvec3 vbspWorldN = vbspPerturbNormal(vbspBumpWPos, ' + uv + ', vbspTangentN);',
			'\tvec3 vbspBumpV = normalize(cameraPosition - vbspBumpWPos);',
			'\tfloat vbspBumpNdotV = clamp(abs(dot(vbspWorldN, vbspBumpV)), 0.0, 1.0);',
			'\tfloat vbspBumpFres = 0.04 + 0.96 * pow(1.0 - vbspBumpNdotV, 4.0);',
			'\tif (vbspBumpTranslucent > 0.5) {',
			'\t\tdiffuseColor.a = clamp(diffuseColor.a * mix(0.55, 1.18, smoothstep(0.04, 0.52, vbspBumpFres)), 0.10, 0.96);',
			'\t}',
		].join('\n');

		let frag = shader.fragmentShader.replace('#include <common>', bumpDecls + '\n#include <common>');
		if (hasMapAnchor) {
			frag = frag.replace(mapAnchor, mapAnchor + '\n' + detailLines);
		} else if (hasWvtAnchor) {
			// WVT seamless：diffuseColor 已被混成最终基础色，细节块只做扰动/反射调制，不再采样 map
			frag = frag.replace(wvtMixAnchor, wvtMixAnchor + '\n' + detailLines);
		} else if (hasEnvAnchor) {
			// 兜底一：插在 envmap 之前 —— 下面的 envPrep 就替换在这个锚点上，必须让它更晚出现
			frag = frag.replace(envAnchor, detailLines + '\n\t' + envAnchor);
		} else {
			frag = frag.replace(opaqueAnchor, detailLines + '\n\t' + opaqueAnchor);
		}

		const envPrep = [
			'\tfloat vbspEnvMask = vbspBumpMaskMode > 1.5 ? vbspBumpSample.a : (vbspBumpMaskMode > 0.5 ? diffuseColor.a : 1.0);',
			...(isWvt ? ['\tvbspEnvMask *= vbspBumpWvt;'] : []),
			'\tfloat vbspEnvScale = mix(0.40, 1.55, vbspBumpFres) * vbspEnvMask;',
			'\tvec3 vbspReflect3D = reflect(-vbspBumpV, vbspWorldN);',
			'\tvec3 vbspReflect = normalize(mix(vReflect, vbspReflect3D, clamp(vbspBumpStrength * 1.4, 0.0, 1.0)));',
		].join('\n');

		if (frag.includes('#include <envmap_fragment>') && envChunk.includes('vReflect')) {
			const inlined = envChunk
				.replace(/vReflect/g, 'vbspReflect')
				.replace(
					'#ifdef ENVMAP_BLENDING_MULTIPLY',
					'\tenvColor.rgb *= vbspEnvScale;\n\t#ifdef ENVMAP_BLENDING_MULTIPLY',
				);
			const block = ['#ifdef USE_ENVMAP', envPrep, '#endif', inlined].join('\n');
			frag = frag.replace('#include <envmap_fragment>', block);
		} else if (frag.includes('vec3 reflectVec = vReflect;')) {
			frag = frag
				.replace('vec3 reflectVec = vReflect;', envPrep + '\n\tvec3 reflectVec = vbspReflect;')
				.replace(
					'#ifdef ENVMAP_BLENDING_MULTIPLY',
					'\tenvColor.rgb *= vbspEnvScale;\n\t#ifdef ENVMAP_BLENDING_MULTIPLY',
				);
		}

		shader.fragmentShader = frag;
	};
	material.needsUpdate = true;
}

export function getCollectedBumpTexture(index: number): THREE.Texture | undefined {
	return bumpByTexIndex.get(index);
}

export function resetBumpTextures(): void {
	const disposed = new Set<THREE.Texture>();
	for (const texture of bumpByTexIndex.values()) {
		if (!disposed.has(texture)) {
			texture.dispose();
			disposed.add(texture);
		}
	}
	for (const texture of bumpByFallbackKey.values()) {
		if (!disposed.has(texture)) {
			texture.dispose();
			disposed.add(texture);
		}
	}
	bumpByTexIndex.clear();
	bumpByFallbackKey.clear();
}

export function applyBumpShaders(root: THREE.Object3D): number {
	if ((globalThis as { __vbspBumpOff?: unknown }).__vbspBumpOff === true) return 0;
	const seen = new Set<THREE.Material>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of materialsOf(mesh)) seen.add(material);
	});
	let applied = 0;
	for (const material of seen) {
		if ((material as unknown as { __vbspWaterInject?: boolean }).__vbspWaterInject === true) continue;
		if ((material as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject === true) continue;
		if (!(material as THREE.MeshBasicMaterial).map) continue;
		const ud = (material.userData ?? {}) as Record<string, unknown>;
		if (!(material as THREE.MeshBasicMaterial).envMap && !ud.vbsp_envmap) continue;
		const bump = bumpForMaterial(material);
		if (!bump) continue;
		applyBumpToMaterial(material, bump, strengthOverride() ?? DEFAULT_STRENGTH);
		applied++;
	}
	if (applied > 0) {
		console.info(`[bumpmap] 法线扰动注入：${applied} 个材质`);
	}
	return applied;
}
