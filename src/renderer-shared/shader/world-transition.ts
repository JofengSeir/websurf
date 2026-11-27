/**
 * `WorldVertexTransition`（双贴图地形混合，起源引擎的岩石/雪混合）渲染端注入。
 *
 * 支持：
 * - `$basetexture2` + 顶点权重 `_VBSP_BLEND`
 * - `$blendmodulatetexture`（锐利裂隙/大理石纹理过渡）
 * - `$seamless_scale`（世界空间三平面无拉伸投影）
 * - `$ssbump`（自阴影凹凸微起伏调制，无镜面/假太阳噪点）
 */
import * as THREE from 'three';
import { getCollectedBumpTexture } from './bumpmap.js';
import { registerInjection } from './injection-registry.js';

const SECOND_TEXTURE_KEY = 'vbsp_basetexture2';
const BLENDMOD_KEY = 'vbsp_blendmodulate';
const SEAMLESS_KEY = 'vbsp_seamless_scale';
const SSBUMP_KEY = 'vbsp_ssbump';
const BUMP_KEY = 'vbsp_bumpmap';
const BLEND_ATTR = '_vbsp_blend';

const wvtSecondByFirstTexture = new Map<string, THREE.Texture>();
const wvtSecondByIndex = new Map<number, THREE.Texture>();
const wvtBlendModByIndex = new Map<number, THREE.Texture>();
const wvtPatched = new WeakSet<THREE.Material>();

interface WvtTextureDependencyParser {
	getDependency(type: string, index: number): Promise<unknown>;
}

function wvtMaterialsOf(mesh: THREE.Mesh): THREE.Material[] {
	return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function wvtKeyOf(material: THREE.Material): string {
	const map = (material as THREE.MeshBasicMaterial).map;
	return map ? 'tex:' + map.uuid : 'mat:' + material.uuid;
}

export async function collectWorldTransitionTextures(
	gltf: unknown,
	root: THREE.Object3D,
	maxAnisotropy = 1,
): Promise<number> {
	const parser = (gltf as { parser?: WvtTextureDependencyParser } | null)?.parser;
	if (!parser) return 0;
	const wantedSecond = new Map<string, number>();
	const wantedSecondIdx = new Set<number>();
	const wantedBlendModIdx = new Set<number>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of wvtMaterialsOf(mesh)) {
			const ud = material.userData as Record<string, unknown> | undefined;
			const index = ud?.[SECOND_TEXTURE_KEY];
			if (typeof index === 'number') {
				wantedSecond.set(wvtKeyOf(material), index);
				wantedSecondIdx.add(index);
			}
			const bmIndex = ud?.[BLENDMOD_KEY];
			if (typeof bmIndex === 'number') wantedBlendModIdx.add(bmIndex);
		}
	});
	const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
	let collected = 0;
	for (const index of wantedSecondIdx) {
		try {
			const texture = (await parser.getDependency('texture', index)) as THREE.Texture | null;
			if (!texture) continue;
			if (aniso > 1 && texture.anisotropy < aniso) {
				texture.anisotropy = aniso;
				texture.needsUpdate = true;
			}
			wvtSecondByIndex.set(index, texture);
			collected++;
		} catch {
			// 解析失败只说明这张第二贴图用不上，画面退回「只用第一贴图」
		}
	}
	for (const [key, index] of wantedSecond) {
		const tex = wvtSecondByIndex.get(index);
		if (tex) wvtSecondByFirstTexture.set(key, tex);
	}
	for (const index of wantedBlendModIdx) {
		try {
			const texture = (await parser.getDependency('texture', index)) as THREE.Texture | null;
			if (!texture) continue;
			if (aniso > 1 && texture.anisotropy < aniso) {
				texture.anisotropy = aniso;
				texture.needsUpdate = true;
			}
			wvtBlendModByIndex.set(index, texture);
		} catch {
			// 退回线性混合
		}
	}
	return collected;
}

export interface WorldTransitionOptions {
	blendModulate?: THREE.Texture | 'base' | null;
	seamlessScale?: number;
	ssbumpTex?: THREE.Texture | null;
}

export function applyWorldTransitionToMaterial(
	material: THREE.Material,
	second: THREE.Texture,
	opts: WorldTransitionOptions = {},
): void {
	if (wvtPatched.has(material)) return;
	wvtPatched.add(material);

	const blendMod = opts.blendModulate ?? null;
	const seamlessScale =
		typeof opts.seamlessScale === 'number' && Number.isFinite(opts.seamlessScale) && opts.seamlessScale > 0
			? opts.seamlessScale
			: 0;
	const ssbumpTex = opts.ssbumpTex ?? null;

	const baseMap = (material as THREE.MeshBasicMaterial).map;
	const blendModMode = blendMod === 'base' ? 'B' : blendMod ? 'T' : '0';
	const blendModSrgb =
		blendMod === 'base'
			? baseMap?.colorSpace === THREE.SRGBColorSpace
			: Boolean(blendMod && blendMod.colorSpace === THREE.SRGBColorSpace);
	const variant = `bm${blendModMode}${blendModSrgb ? 's' : 'l'}|sm${seamlessScale > 0 ? 1 : 0}|ss${ssbumpTex ? 1 : 0}`;
	registerInjection(material, 'world-transition', variant);

	const previous = material.onBeforeCompile;
	material.onBeforeCompile = (shader, webglRenderer) => {
		if (typeof previous === 'function') previous.call(material, shader, webglRenderer);
		shader.uniforms.vbspSecondTex = { value: second };
		if (blendMod && blendMod !== 'base') {
			shader.uniforms.vbspBlendModTex = { value: blendMod };
		}
		if (seamlessScale > 0) {
			shader.uniforms.vbspSeamlessScale = { value: seamlessScale };
		}
		if (ssbumpTex) {
			shader.uniforms.vbspSsBumpTex = { value: ssbumpTex };
		}

		const blendDecl = [
			'attribute float ' + BLEND_ATTR + ';',
			'varying float vbspBlend;',
			...(seamlessScale > 0 ? ['varying vec3 vbspWvtWPos;'] : []),
		].join('\n');
		const blendCopy = [
			'#include <begin_vertex>',
			'\tvbspBlend = ' + BLEND_ATTR + ';',
			...(seamlessScale > 0 ? ['\tvbspWvtWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;'] : []),
		].join('\n');
		shader.vertexShader = shader.vertexShader
			.replace('#include <common>', blendDecl + '\n#include <common>')
			.replace('#include <begin_vertex>', blendCopy);

		const mapChunk = (THREE.ShaderChunk as unknown as Record<string, string>).map_fragment ?? '';
		const uv = /texture2D\(\s*map\s*,\s*([A-Za-z_]\w*)\s*\)/.exec(mapChunk)?.[1] ?? 'vMapUv';

		const fragDecls = [
			'varying float vbspBlend;',
			'uniform sampler2D vbspSecondTex;',
			...(blendMod && blendMod !== 'base' ? ['uniform sampler2D vbspBlendModTex;'] : []),
			...(seamlessScale > 0
				? [
						'varying vec3 vbspWvtWPos;',
						'uniform float vbspSeamlessScale;',
						'vec3 vbspWvtTriWeights(vec3 wPos) {',
						'	vec3 n = cross(dFdx(wPos), dFdy(wPos));',
						'	float l = length(n);',
						'	n = l > 1e-8 ? abs(n / l) : vec3(0.0, 1.0, 0.0);',
						'	vec3 w = n * n;',
						'	return w / max(w.x + w.y + w.z, 1e-5);',
						'}',
						'vec4 vbspSampleTri(sampler2D tex, vec3 p, vec3 w) {',
						'	return texture2D(tex, vec2(p.z, -p.y)) * w.x',
						'		 + texture2D(tex, vec2(p.x, p.z)) * w.y',
						'		 + texture2D(tex, vec2(p.x, -p.y)) * w.z;',
						'}',
					]
				: []),
			...(ssbumpTex ? ['uniform sampler2D vbspSsBumpTex;'] : []),
		].join('\n');

		const fragLines: string[] = [];
		if (seamlessScale > 0) {
			fragLines.push(
				'vec3 vbspTriW = vbspWvtTriWeights(vbspWvtWPos);',
				'vec3 vbspTriP = vbspWvtWPos * vbspSeamlessScale;',
				'#ifdef USE_MAP',
				'\tvec4 vbspBaseSample = vbspSampleTri(map, vbspTriP, vbspTriW);',
				'\tdiffuseColor *= vbspBaseSample;',
				'#else',
				'\tvec4 vbspBaseSample = vec4(1.0);',
				'#endif',
				'vec3 vbspSecondColor = vbspSampleTri(vbspSecondTex, vbspTriP, vbspTriW).rgb;',
			);
		} else {
			fragLines.push(
				'#include <map_fragment>',
				'vec4 vbspBaseSample = diffuseColor;',
				'vec3 vbspSecondColor = texture2D(vbspSecondTex, ' + uv + ').rgb;',
			);
		}

		if (blendMod) {
			if (blendMod === 'base') {
				fragLines.push('vec3 vbspModSample = vbspBaseSample.rgb;');
			} else if (seamlessScale > 0) {
				fragLines.push('vec3 vbspModSample = vbspSampleTri(vbspBlendModTex, vbspTriP, vbspTriW).rgb;');
			} else {
				fragLines.push('vec3 vbspModSample = texture2D(vbspBlendModTex, ' + uv + ').rgb;');
			}
			fragLines.push(
				'float vbspRawB = clamp(vbspBlend, 0.0, 1.0);',
				blendModSrgb
					? 'vec2 vbspModRg = pow(clamp(vbspModSample.rg, vec2(0.0), vec2(1.0)), vec2(1.0 / 2.2));'
					: 'vec2 vbspModRg = clamp(vbspModSample.rg, vec2(0.0), vec2(1.0));',
				'float vbspModMin = max(0.0, vbspModRg.g - vbspModRg.r);',
				'float vbspModMax = max(vbspModMin + 0.002, vbspModRg.g + vbspModRg.r);',
				'float vbspFinalBlend = vbspRawB <= 0.001 ? 0.0 : (vbspRawB >= 0.999 ? 1.0 : smoothstep(vbspModMin, vbspModMax, vbspRawB));',
			);
		} else {
			fragLines.push('float vbspFinalBlend = clamp(vbspBlend, 0.0, 1.0);');
		}

		fragLines.push('diffuseColor.rgb = mix(diffuseColor.rgb, vbspSecondColor, vbspFinalBlend);');

		if (ssbumpTex) {
			if (seamlessScale > 0) {
				fragLines.push('vec3 vbspSsSample = vbspSampleTri(vbspSsBumpTex, vbspTriP, vbspTriW).rgb;');
			} else {
				fragLines.push('vec3 vbspSsSample = texture2D(vbspSsBumpTex, ' + uv + ').rgb;');
			}
			fragLines.push(
				'float vbspSsLum = dot(vbspSsSample, vec3(0.3333));',
				'float vbspSsRelief = clamp(vbspSsLum / 0.70, 0.45, 1.32);',
				'diffuseColor.rgb *= mix(1.0, vbspSsRelief, (1.0 - vbspFinalBlend) * 0.72);',
			);
		}

		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', fragDecls + '\n#include <common>')
			.replace('#include <map_fragment>', fragLines.join('\n\t'));
	};
	material.needsUpdate = true;
}

export function resetWorldTransitionTextures(): void {
	const disposed = new Set<THREE.Texture>();
	for (const texture of wvtSecondByFirstTexture.values()) {
		if (!disposed.has(texture)) {
			texture.dispose();
			disposed.add(texture);
		}
	}
	for (const texture of wvtSecondByIndex.values()) {
		if (!disposed.has(texture)) {
			texture.dispose();
			disposed.add(texture);
		}
	}
	for (const texture of wvtBlendModByIndex.values()) {
		if (!disposed.has(texture)) {
			texture.dispose();
			disposed.add(texture);
		}
	}
	wvtSecondByFirstTexture.clear();
	wvtSecondByIndex.clear();
	wvtBlendModByIndex.clear();
}

export function applyWorldTransitionShaders(root: THREE.Object3D): number {
	if ((globalThis as { __vbspWorldTransitionOff?: unknown }).__vbspWorldTransitionOff === true) return 0;
	const seen = new Set<THREE.Material>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of wvtMaterialsOf(mesh)) seen.add(material);
	});
	let applied = 0;
	for (const material of seen) {
		const ud = (material.userData ?? {}) as Record<string, unknown>;
		const secIdx = ud[SECOND_TEXTURE_KEY];
		const second =
			(typeof secIdx === 'number' ? wvtSecondByIndex.get(secIdx) : undefined) ??
			wvtSecondByFirstTexture.get(wvtKeyOf(material));
		if (!second) continue;
		const bmRaw = ud[BLENDMOD_KEY];
		const blendModulate: THREE.Texture | 'base' | null =
			bmRaw === 'base'
				? 'base'
				: typeof bmRaw === 'number'
					? (wvtBlendModByIndex.get(bmRaw) ?? null)
					: null;
		const seamlessScale = typeof ud[SEAMLESS_KEY] === 'number' ? (ud[SEAMLESS_KEY] as number) : 0;
		const bumpIdx = ud[BUMP_KEY];
		const ssbumpTex =
			ud[SSBUMP_KEY] === true && typeof bumpIdx === 'number'
				? (getCollectedBumpTexture(bumpIdx) ?? null)
				: null;
		applyWorldTransitionToMaterial(material, second, {
			blendModulate,
			seamlessScale,
			ssbumpTex,
		});
		applied++;
	}
	console.info('[world-transition] 双贴图地形混合：登记贴图 ' + wvtSecondByFirstTexture.size + ' 张，注入材质 ' + applied + ' 个');
	return applied;
}
