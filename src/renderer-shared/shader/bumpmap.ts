/** `$bumpmap`（法线贴图）渲染端注入 —— 冰面/岩石/金属的凹凸高光与 Fresnel 质感。 */
import * as THREE from 'three';
import { registerInjection } from './injection-registry.js';
import { computeMeshWorldCenter, findNearestLocalCubemap, hasLocalCubemaps } from '../environment/local-cubemaps.js';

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
	const rawEp = ud.vbsp_envmap_params;
	const envContrast = Array.isArray(rawEp) && typeof rawEp[0] === 'number' ? rawEp[0] : 0.0;
	const envSat = Array.isArray(rawEp) && typeof rawEp[1] === 'number' ? rawEp[1] : 1.0;
	const tag = `${strength.toFixed(3)}|m${maskMode}|t${isTranslucentEnv ? 1 : 0}|c${envContrast.toFixed(2)}|v2`;
	registerInjection(material, 'bumpmap', tag);

	const previous = material.onBeforeCompile;
	material.onBeforeCompile = (shader, renderer) => {
		if (typeof previous === 'function') previous.call(material, shader, renderer);

		const mapChunk = (THREE.ShaderChunk as unknown as Record<string, string>).map_fragment ?? '';
		const uv = /texture2D\(\s*map\s*,\s*([A-Za-z_]\w*)\s*\)/.exec(mapChunk)?.[1] ?? 'vMapUv';
		const envChunk = (THREE.ShaderChunk as unknown as Record<string, string>).envmap_fragment ?? '';

		// 细节注入的定位不能只认 '#include <map_fragment>'：世界过渡（WVT）seamless 模式会把标准 UV 采样整块换掉，最终 shader 里没有这个锚点（bumpmap 在 WVT 之后注册，onBeforeCompile 先跑 WVT）。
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
		shader.uniforms.vbspEnvContrast = { value: envContrast };
		shader.uniforms.vbspEnvSat = { value: envSat };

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
			'uniform float vbspEnvContrast;',
			'uniform float vbspEnvSat;',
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
			'\tfloat vbspEffStrength = vbspBumpTranslucent > 0.5 ? vbspBumpStrength * 1.55 : vbspBumpStrength;',
			'\tvec3 vbspTangentN = normalize(vec3(vbspBumpXy * vbspEffStrength' + (isWvt ? ' * vbspBumpWvt' : '') + ', sqrt(max(0.05, 1.0 - dot(vbspBumpXy, vbspBumpXy)))));',
			'\tvec3 vbspWorldN = vbspPerturbNormal(vbspBumpWPos, ' + uv + ', vbspTangentN);',
			'\tvec3 vbspBumpV = normalize(cameraPosition - vbspBumpWPos);',
			'\tfloat vbspBumpNdotV = clamp(abs(dot(vbspWorldN, vbspBumpV)), 0.0, 1.0);',
			'\tfloat vbspBumpFres = 0.04 + 0.96 * pow(1.0 - vbspBumpNdotV, 4.0);',
			'\tfloat vbspFrostGrain = dot(vbspBumpXy, vec2(0.75, 0.65));',
			'\tif (vbspBumpTranslucent > 0.5) {',
			'\t\t// 还原粗糙磨砂玻璃颗粒感，同时适度收住冷蓝基色避免过艳过亮',
			'\t\tfloat vbspFrostRough = clamp(length(vbspBumpXy), 0.0, 1.0);',
			'\t\tfloat vbspBaseLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));',
			'\t\tdiffuseColor.rgb = mix(vec3(vbspBaseLuma), diffuseColor.rgb, 0.72) * clamp(0.80 + vbspFrostGrain * 0.24 + vbspFrostRough * 0.08, 0.60, 1.02);',
			'\t\tfloat vbspBaseA = diffuseColor.a;',
			'\t\tfloat vbspClearA = vbspBaseA * 0.64;',
			'\t\tfloat vbspGrazeA = min(vbspBaseA * 0.95, 0.78);',
			'\t\tdiffuseColor.a = clamp(mix(vbspClearA, vbspGrazeA, smoothstep(0.05, 0.62, vbspBumpFres)), 0.0, 0.78);',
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
			'\tfloat vbspFrostEnvMod = vbspBumpTranslucent > 0.5 ? clamp(0.76 + vbspFrostGrain * 0.55, 0.42, 1.25) : 1.0;',
			'\tfloat vbspEnvScale = (vbspBumpTranslucent > 0.5 ? mix(0.42, 1.38, vbspBumpFres) * vbspFrostEnvMod : mix(0.40, 1.55, vbspBumpFres)) * vbspEnvMask;',
			'\tvec3 vbspReflect3D = reflect(-vbspBumpV, vbspWorldN);',
			'\tvec3 vbspReflect = normalize(mix(vReflect, vbspReflect3D, clamp(vbspEffStrength * 1.35, 0.0, 1.0)));',
		].join('\n');

		const envToneAdjust = [
			'\tvec3 vbspEnvCol = envColor.rgb;',
			'\tif (vbspEnvContrast > 0.001) { vbspEnvCol = mix(vbspEnvCol, vbspEnvCol * vbspEnvCol, vbspEnvContrast); }',
			'\tfloat vbspEffSat = vbspBumpTranslucent > 0.5 ? vbspEnvSat * 0.72 : vbspEnvSat;',
			'\tif (abs(vbspEffSat - 1.0) > 0.001) { float vbspEnvLuma = dot(vbspEnvCol, vec3(0.299, 0.587, 0.114)); vbspEnvCol = mix(vec3(vbspEnvLuma), vbspEnvCol, vbspEffSat); }',
			// 单通道交给内置 envmap_fragment 按 reflectivity 叠加，避免半透明玻璃双倍叠亮过曝
			'\tenvColor.rgb = vbspEnvCol * vbspEnvScale;',
			'\t#ifdef ENVMAP_BLENDING_MULTIPLY',
		].join('\n');
		if (frag.includes('#include <envmap_fragment>') && envChunk.includes('vReflect')) {
			const inlined = envChunk
				.replace(/vReflect/g, 'vbspReflect')
				.replace('#ifdef ENVMAP_BLENDING_MULTIPLY', envToneAdjust);
			const block = ['#ifdef USE_ENVMAP', envPrep, '#endif', inlined].join('\n');
			frag = frag.replace('#include <envmap_fragment>', block);
		} else if (frag.includes('vec3 reflectVec = vReflect;')) {
			frag = frag
				.replace('vec3 reflectVec = vReflect;', envPrep + '\n\tvec3 reflectVec = vbspReflect;')
				.replace('#ifdef ENVMAP_BLENDING_MULTIPLY', envToneAdjust);
		}

		if (isTranslucentEnv && frag.includes('#include <opaque_fragment>')) {
			const glassSpec = [
				'\tvec3 vbspGlassH1 = normalize(vbspBumpV + normalize(vec3(0.28, 0.86, 0.42)));',
				'\tvec3 vbspGlassH2 = normalize(vbspBumpV + normalize(vec3(-0.40, 0.72, -0.55)));',
				'\tfloat vbspGlassSpec = pow(abs(dot(vbspWorldN, vbspGlassH1)), 96.0) * 0.20 + pow(abs(dot(vbspWorldN, vbspGlassH2)), 72.0) * 0.09;',
				'\toutgoingLight += vec3(0.90, 0.94, 0.98) * vbspGlassSpec * (0.25 + 0.75 * vbspBumpFres);',
			].join('\n');
			frag = frag.replace('#include <opaque_fragment>', glassSpec + '\n\t#include <opaque_fragment>');
		}

		shader.fragmentShader = frag;
	};
	material.needsUpdate = true;
}

const GLASS_NAME_RE = /glass|ice|crystal|window|ramp|panel|plex/i;

/** 无 `$bumpmap` 的半透明玻璃/冰面材质：降低正面乳白不透明度，补充菲涅尔环境反射与清脆玻璃高光。 */
function applyTranslucentGlassToMaterial(material: THREE.Material): void {
	if (patched.has(material)) return;
	patched.add(material);
	registerInjection(material, 'bumpmap', 'glass-fresnel');

	const previous = material.onBeforeCompile;
	material.onBeforeCompile = (shader, renderer) => {
		if (typeof previous === 'function') previous.call(material, shader, renderer);

		const mapAnchor = '#include <map_fragment>';
		const opaqueAnchor = '#include <opaque_fragment>';
		if (!shader.fragmentShader.includes(opaqueAnchor)) return;

		if (!shader.vertexShader.includes('vbspGlassWPos')) {
			shader.vertexShader = shader.vertexShader
				.replace('#include <common>', 'varying vec3 vbspGlassWPos;\n#include <common>')
				.replace(
					'#include <project_vertex>',
					'#include <project_vertex>\n\tvbspGlassWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
				);
		}

		let frag = shader.fragmentShader.replace(
			'#include <common>',
			'varying vec3 vbspGlassWPos;\n#include <common>',
		);

		const glassPrep = [
			'\tvec3 vbspGlassGeoN = cross(dFdx(vbspGlassWPos), dFdy(vbspGlassWPos));',
			'\tfloat vbspGlassNLen = length(vbspGlassGeoN);',
			'\tvec3 vbspGlassN = vbspGlassNLen > 1e-8 ? vbspGlassGeoN / vbspGlassNLen : vec3(0.0, 1.0, 0.0);',
			'\tvec3 vbspGlassV = normalize(cameraPosition - vbspGlassWPos);',
			'\tfloat vbspGlassNdotV = clamp(abs(dot(vbspGlassN, vbspGlassV)), 0.0, 1.0);',
			'\tfloat vbspGlassFres = 0.04 + 0.96 * pow(1.0 - vbspGlassNdotV, 4.0);',
			'\tfloat vbspGlassBaseA = diffuseColor.a;',
			'\tfloat vbspGlassClearA = vbspGlassBaseA * 0.72;',
			'\tfloat vbspGlassGrazeA = min(vbspGlassBaseA * 1.02, 0.82);',
			'\tdiffuseColor.a = clamp(mix(vbspGlassClearA, vbspGlassGrazeA, smoothstep(0.05, 0.60, vbspGlassFres)), 0.0, 0.82);',
		].join('\n');

		if (frag.includes(mapAnchor)) {
			frag = frag.replace(mapAnchor, mapAnchor + '\n' + glassPrep);
		} else if (frag.includes('#include <envmap_fragment>')) {
			frag = frag.replace('#include <envmap_fragment>', glassPrep + '\n\t#include <envmap_fragment>');
		} else if (frag.includes('vec3 reflectVec = vReflect;')) {
			frag = frag.replace('vec3 reflectVec = vReflect;', glassPrep + '\n\tvec3 reflectVec = vReflect;');
		} else {
			frag = frag.replace(opaqueAnchor, glassPrep + '\n\t' + opaqueAnchor);
		}

		const envChunk = (THREE.ShaderChunk as unknown as Record<string, string>).envmap_fragment ?? '';
		if (frag.includes('#include <envmap_fragment>') && envChunk.includes('#ifdef ENVMAP_BLENDING_MULTIPLY')) {
			const inlined = envChunk.replace(
				'#ifdef ENVMAP_BLENDING_MULTIPLY',
				'\tenvColor.rgb *= mix(0.60, 2.50, vbspGlassFres);\n\t#ifdef ENVMAP_BLENDING_MULTIPLY',
			);
			frag = frag.replace('#include <envmap_fragment>', inlined);
		} else if (frag.includes('#ifdef ENVMAP_BLENDING_MULTIPLY')) {
			frag = frag.replace(
				'#ifdef ENVMAP_BLENDING_MULTIPLY',
				'\tenvColor.rgb *= mix(0.60, 2.50, vbspGlassFres);\n\t#ifdef ENVMAP_BLENDING_MULTIPLY',
			);
		}

		const glassSpec = [
			'\tvec3 vbspGlassH1 = normalize(vbspGlassV + normalize(vec3(0.28, 0.86, 0.42)));',
			'\tvec3 vbspGlassH2 = normalize(vbspGlassV + normalize(vec3(-0.40, 0.72, -0.55)));',
			'\tfloat vbspGlassSpec = pow(abs(dot(vbspGlassN, vbspGlassH1)), 88.0) * 0.65 + pow(abs(dot(vbspGlassN, vbspGlassH2)), 64.0) * 0.28;',
			'\toutgoingLight += vec3(0.88, 0.95, 1.0) * vbspGlassSpec * (0.35 + 0.95 * vbspGlassFres);',
		].join('\n');
		frag = frag.replace(opaqueAnchor, glassSpec + '\n\t' + opaqueAnchor);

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
	// 若地图内嵌局部 env_cubemap，先按网格世界中心就近绑定局部 cubemap（同材质跨房间时按 cubemap ID 克隆分桶）
	if (hasLocalCubemaps()) {
		const clonedByKey = new Map<string, THREE.Material>();
		const center = new THREE.Vector3();
		root.traverse((obj) => {
			const mesh = obj as THREE.Mesh;
			if (!mesh.isMesh) return;
			const mats = materialsOf(mesh);
			let computed = false;
			let localCm: { id: number; texture: THREE.CubeTexture } | null = null;
			for (let i = 0; i < mats.length; i++) {
				const m = mats[i];
				if (!m) continue;
				if ((m as unknown as { __vbspWaterInject?: boolean }).__vbspWaterInject === true) continue;
				if ((m as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject === true) continue;
				const ud = (m.userData ?? {}) as Record<string, unknown>;
				if (!(m as THREE.MeshBasicMaterial).envMap && !ud.vbsp_envmap) continue;
				if (!computed) {
					computeMeshWorldCenter(mesh, center);
					localCm = findNearestLocalCubemap(center);
					computed = true;
				}
				if (!localCm) continue;
				const key = `${m.uuid}|cm${localCm.id}`;
				let bound = clonedByKey.get(key);
				if (!bound) {
					bound = m.clone();
					bound.onBeforeCompile = m.onBeforeCompile;
					bound.customProgramCacheKey = m.customProgramCacheKey;
					(bound as THREE.MeshBasicMaterial).envMap = localCm.texture;
					bound.needsUpdate = true;
					clonedByKey.set(key, bound);
				}
				if (Array.isArray(mesh.material)) mesh.material[i] = bound;
				else mesh.material = bound;
			}
		});
	}
	const seen = new Set<THREE.Material>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of materialsOf(mesh)) seen.add(material);
	});
	let applied = 0;
	let glassApplied = 0;
	for (const material of seen) {
		if ((material as unknown as { __vbspWaterInject?: boolean }).__vbspWaterInject === true) continue;
		if ((material as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject === true) continue;
		const ud = (material.userData ?? {}) as Record<string, unknown>;
		const hasEnv = Boolean((material as THREE.MeshBasicMaterial).envMap || ud.vbsp_envmap);
		const isTranslucentGlass =
			material.transparent === true &&
			material.blending !== THREE.AdditiveBlending &&
			material.polygonOffset !== true &&
			(hasEnv || GLASS_NAME_RE.test(material.name ?? ''));
		if ((material as THREE.MeshBasicMaterial).map && hasEnv) {
			const bump = bumpForMaterial(material);
			if (bump) {
				applyBumpToMaterial(material, bump, strengthOverride() ?? DEFAULT_STRENGTH);
				applied++;
				continue;
			}
		}
		if (isTranslucentGlass) {
			applyTranslucentGlassToMaterial(material);
			glassApplied++;
		}
	}
	if (applied > 0 || glassApplied > 0) {
		console.info(`[bumpmap] 法线扰动注入：${applied} 个材质，清透玻璃菲涅尔：${glassApplied} 个材质`);
	}
	return applied;
}
