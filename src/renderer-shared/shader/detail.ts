/** Source `$detail` 微细节纹理注入 —— 近距离提升混凝土/岩石/冰面/金属表面锐度。 */
import * as THREE from 'three';
import { registerInjection } from './injection-registry.js';

const DETAIL_KEY = 'vbsp_detail';

interface DetailExtras {
	tex: number;
	scale?: number;
	factor?: number;
	mode?: number;
}

interface DetailEntry {
	texture: THREE.Texture;
	scale: number;
	factor: number;
	mode: number;
}

const detailByKey = new Map<string, DetailEntry>();
const detailPatched = new WeakSet<THREE.Material>();

interface TextureDependencyParser {
	getDependency(type: string, index: number): Promise<unknown>;
}

function detailMaterialsOf(mesh: THREE.Mesh): THREE.Material[] {
	return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function detailKeyOf(material: THREE.Material): string {
	const map = (material as THREE.MeshBasicMaterial).map;
	return map ? 'tex:' + map.uuid : 'mat:' + material.uuid;
}

function readDetailExtras(material: THREE.Material): DetailExtras | null {
	const raw = (material.userData as Record<string, unknown> | undefined)?.[DETAIL_KEY];
	if (!raw || typeof raw !== 'object') return null;
	const rec = raw as Partial<DetailExtras>;
	if (typeof rec.tex !== 'number') return null;
	return {
		tex: rec.tex,
		scale: typeof rec.scale === 'number' && rec.scale > 0 ? rec.scale : 4.0,
		factor: typeof rec.factor === 'number' ? Math.max(0, Math.min(2, rec.factor)) : 1.0,
		mode: typeof rec.mode === 'number' ? Math.max(0, Math.round(rec.mode)) : 0,
	};
}

export async function collectDetailTextures(
	gltf: unknown,
	root: THREE.Object3D,
	maxAnisotropy = 1,
): Promise<number> {
	const parser = (gltf as { parser?: TextureDependencyParser } | null)?.parser;
	if (!parser) return 0;
	const wanted = new Map<string, DetailExtras>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of detailMaterialsOf(mesh)) {
			const ex = readDetailExtras(material);
			if (ex) wanted.set(detailKeyOf(material), ex);
		}
	});
	const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
	const loadedByIndex = new Map<number, THREE.Texture>();
	let collected = 0;
	for (const [key, ex] of wanted) {
		try {
			let texture = loadedByIndex.get(ex.tex);
			if (!texture) {
				const loaded = (await parser.getDependency('texture', ex.tex)) as THREE.Texture | null;
				if (!loaded) continue;
				loaded.colorSpace = THREE.NoColorSpace;
				loaded.wrapS = THREE.RepeatWrapping;
				loaded.wrapT = THREE.RepeatWrapping;
				if (aniso > 1 && loaded.anisotropy < aniso) {
					loaded.anisotropy = aniso;
				}
				loaded.needsUpdate = true;
				loadedByIndex.set(ex.tex, loaded);
				texture = loaded;
			}
			detailByKey.set(key, {
				texture,
				scale: ex.scale ?? 4.0,
				factor: ex.factor ?? 1.0,
				mode: ex.mode ?? 0,
			});
			collected++;
		} catch {
			// 解析失败则跳过细节纹理
		}
	}
	return collected;
}

export function applyDetailToMaterial(material: THREE.Material, entry: DetailEntry): void {
	if (detailPatched.has(material)) return;
	detailPatched.add(material);
	registerInjection(material, 'detail', `${entry.scale.toFixed(2)}|${entry.factor.toFixed(2)}|${entry.mode}`);
	const previous = material.onBeforeCompile;
	material.onBeforeCompile = (shader, webglRenderer) => {
		if (typeof previous === 'function') previous.call(material, shader, webglRenderer);
		const mapChunk = (THREE.ShaderChunk as unknown as Record<string, string>).map_fragment ?? '';
		const uv = /texture2D\(\s*map\s*,\s*([A-Za-z_]\w*)\s*\)/.exec(mapChunk)?.[1] ?? 'vMapUv';
		shader.uniforms.vbspDetailTex = { value: entry.texture };
		shader.uniforms.vbspDetailScale = { value: entry.scale };
		shader.uniforms.vbspDetailFactor = { value: entry.factor };
		shader.uniforms.vbspDetailMode = { value: entry.mode };
		const decls = [
			'uniform sampler2D vbspDetailTex;',
			'uniform float vbspDetailScale;',
			'uniform float vbspDetailFactor;',
			'uniform float vbspDetailMode;',
		].join('\n');
		// WVT 地形在 detail 前注入：seamless 模式移除了 `#include <map_fragment>`，普通 WVT 也应作用在双贴图混合后的漫反射色上
		const wvtMixAnchor = 'diffuseColor.rgb = mix(diffuseColor.rgb, vbspSecondColor, vbspFinalBlend);';
		const mapAnchor = '#include <map_fragment>';
		const useWvtAnchor = shader.fragmentShader.includes(wvtMixAnchor);
		const anchor = useWvtAnchor ? wvtMixAnchor : mapAnchor;
		if (!shader.fragmentShader.includes(anchor)) return;
		const useTri = useWvtAnchor && shader.fragmentShader.includes('vbspSampleTri');
		const sampleExpr = useTri
			? 'vbspSampleTri(vbspDetailTex, vbspTriP * vbspDetailScale, vbspTriW)'
			: 'texture2D(vbspDetailTex, ' + uv + ' * vbspDetailScale)';
		const isUnlitAdditive = entry.mode === 5 || entry.mode === 6;
		const opaqueAnchor = '#include <opaque_fragment>';
		if (isUnlitAdditive && shader.fragmentShader.includes(opaqueAnchor)) {
			const unlitBlock = [
				'\t{',
				'\t\tvec4 vbspD = ' + sampleExpr + ';',
				'\t\tvec3 vbspDetailAdd = pow(max(vbspD.rgb, vec3(0.0)), vec3(2.2));',
				'\t\toutgoingLight += vbspDetailAdd * vbspDetailFactor;',
				'\t}',
				'\t' + opaqueAnchor,
			].join('\n');
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', decls + '\n#include <common>')
				.replace(opaqueAnchor, unlitBlock);
			return;
		}
		const block = [
			anchor,
			'\t{',
			'\t\tvec4 vbspD = ' + sampleExpr + ';',
			'\t\tif (vbspDetailMode < 0.5) {',
			'\t\t\tvec3 vbspDetailMul = clamp(pow(max(vbspD.rgb * 2.0, vec3(0.0)), vec3(2.2)), vec3(0.25), vec3(2.0));',
			'\t\t\tdiffuseColor.rgb *= mix(vec3(1.0), vbspDetailMul, clamp(vbspDetailFactor, 0.0, 1.0));',
			'\t\t} else if (vbspDetailMode < 1.5 || (vbspDetailMode > 4.5 && vbspDetailMode < 6.5)) {',
			'\t\t\tvec3 vbspDetailAdd = pow(max(vbspD.rgb, vec3(0.0)), vec3(2.2));',
			'\t\t\tdiffuseColor.rgb += vbspDetailAdd * vbspDetailFactor;',
			'\t\t} else {',
			'\t\t\tvec3 vbspDetailLin = pow(max(vbspD.rgb, vec3(0.0)), vec3(2.2));',
			'\t\t\tdiffuseColor.rgb = mix(diffuseColor.rgb, vbspDetailLin, clamp(vbspD.a * vbspDetailFactor, 0.0, 1.0));',
			'\t\t}',
			'\t}',
		].join('\n');
		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', decls + '\n#include <common>')
			.replace(anchor, block);
	};
	material.needsUpdate = true;
}

export function resetDetailTextures(): void {
	const disposed = new Set<THREE.Texture>();
	for (const entry of detailByKey.values()) {
		if (!disposed.has(entry.texture)) {
			entry.texture.dispose();
			disposed.add(entry.texture);
		}
	}
	detailByKey.clear();
}

export function applyDetailShaders(root: THREE.Object3D): number {
	if ((globalThis as { __vbspDetailOff?: unknown }).__vbspDetailOff === true) return 0;
	const seen = new Set<THREE.Material>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of detailMaterialsOf(mesh)) seen.add(material);
	});
	let applied = 0;
	for (const material of seen) {
		if ((material as unknown as { __vbspWaterInject?: boolean }).__vbspWaterInject === true) continue;
		if ((material as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject === true) continue;
		if (!(material as THREE.MeshBasicMaterial).map) continue;
		const entry = detailByKey.get(detailKeyOf(material));
		if (!entry) continue;
		applyDetailToMaterial(material, entry);
		applied++;
	}
	if (applied > 0) {
		console.info(`[detail] $detail 微细节纹理注入：${applied} 个材质`);
	}
	return applied;
}
