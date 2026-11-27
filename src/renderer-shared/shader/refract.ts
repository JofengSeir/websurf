/**
 * Source `Refract` 着色器通用渲染实现（瀑布 / 河流 / 折射玻璃）。
 *
 * 数据来源：Rust 侧将 `Refract` VMT 的 `$normalmap` / `$refractamount` / `$refracttint` /
 * `$bluramount` / `$scale` / `TextureScroll` / `$envmaptint` 写进 glTF 材质 extras `vbsp_refract`。
 *
 * 复用 `water/refract-underwater.ts` 维护的共享屏幕空间折射 RT（`refrTex`），并通过
 * `registerRefractMesh` 让折射 pass 自动隐藏本批网格避免自采样。
 */
import * as THREE from 'three';
import { getReflectionEnvMap } from './lightmap/state.js';
import { getSharedRefractionUniforms, registerRefractMesh } from './water/refract-underwater.js';

const REFRACT_KEY = 'vbsp_refract';

interface RefractExtras {
	normalTex?: number | null;
	refractAmount?: number;
	refractTint?: [number, number, number];
	blurAmount?: number;
	scale?: [number, number];
	scroll?: [number, number];
	envmapTint?: [number, number, number] | null;
}

const normalTexByIndex = new Map<number, THREE.Texture>();
const activeTimeUniforms: Array<{ value: number }> = [];
const activeEnvMaterials: Array<{ mat: THREE.ShaderMaterial; wantsEnv: boolean }> = [];

interface TextureDependencyParser {
	getDependency(type: string, index: number): Promise<unknown>;
}

function refractMaterialsOf(mesh: THREE.Mesh): THREE.Material[] {
	return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function readRefractExtras(material: THREE.Material): RefractExtras | null {
	const raw = (material.userData as Record<string, unknown> | undefined)?.[REFRACT_KEY];
	if (!raw || typeof raw !== 'object') return null;
	return raw as RefractExtras;
}

export async function collectRefractTextures(
	gltf: unknown,
	root: THREE.Object3D,
	maxAnisotropy = 1,
): Promise<number> {
	const parser = (gltf as { parser?: TextureDependencyParser } | null)?.parser;
	if (!parser) return 0;
	const wanted = new Set<number>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		for (const material of refractMaterialsOf(mesh)) {
			const ex = readRefractExtras(material);
			if (ex && typeof ex.normalTex === 'number') wanted.add(ex.normalTex);
		}
	});
	const aniso = Math.max(1, Math.min(8, Math.floor(maxAnisotropy || 1)));
	let collected = 0;
	for (const index of wanted) {
		if (normalTexByIndex.has(index)) continue;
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
			normalTexByIndex.set(index, texture);
			collected++;
		} catch {
			// 解析失败时走程序化法线回退
		}
	}
	return collected;
}

const REFRACT_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vWPos;
void main() {
	vUv = uv;
	vec4 wp = modelMatrix * vec4(position, 1.0);
	vWPos = wp.xyz;
	gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const REFRACT_FRAG = /* glsl */ `
uniform sampler2D uNormalMap;
uniform float uHasNormal;
uniform sampler2D uRefrTex;
uniform float uRefrOn;
uniform vec2 uRefrScreen;
uniform samplerCube uEnvMap;
uniform float uHasEnv;
uniform vec3 uEnvTint;
uniform vec3 uTint;
uniform float uAmount;
uniform float uBlur;
uniform vec2 uScale;
uniform vec2 uScroll;
uniform float uTime;
varying vec2 vUv;
varying vec3 vWPos;

void main() {
	vec2 uvBase = vUv * uScale;
	vec2 uv0 = uvBase + uScroll * uTime;
	vec2 uv1 = uvBase * 1.43 + uScroll * (uTime * 1.28) + vec2(0.19, 0.37);

	vec3 n0 = uHasNormal > 0.5
		? texture2D(uNormalMap, uv0).xyz * 2.0 - 1.0
		: vec3(sin(uv0.x * 12.0 + uv0.y * 6.0) * 0.25, cos(uv0.y * 14.0 - uv0.x * 5.0) * 0.25, 0.92);
	vec3 n1 = uHasNormal > 0.5
		? texture2D(uNormalMap, uv1).xyz * 2.0 - 1.0
		: vec3(cos(uv1.x * 16.0) * 0.2, sin(uv1.y * 18.0) * 0.2, 0.94);
	vec3 nTan = normalize(mix(n0, n1, 0.28));
	vec2 slope = nTan.xy;
	float crest = clamp(length(slope), 0.0, 1.0);

	// 屏幕空间导数世界法线（BSP 世界几何没有 vertex normal）
	vec3 dPdx = dFdx(vWPos);
	vec3 dPdy = dFdy(vWPos);
	vec3 geoN = cross(dPdx, dPdy);
	float geoLen = length(geoN);
	vec3 N = geoLen > 1e-8 ? geoN / geoLen : vec3(0.0, 1.0, 0.0);
	vec3 V = normalize(cameraPosition - vWPos);
	if (dot(N, V) < 0.0) N = -N;

	// 用切线斜率近似扰动世界法线用于高光与 Fresnel
	vec3 upRef = abs(N.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
	vec3 T = normalize(cross(upRef, N));
	vec3 B = cross(N, T);
	vec3 Nw = normalize(N + T * slope.x * 0.45 + B * slope.y * 0.45);
	float ndv = clamp(dot(Nw, V), 0.0, 1.0);
	float fres = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);

	vec3 outColor;
	float outAlpha;
	if (uRefrOn > 0.5) {
		vec2 screenUv = gl_FragCoord.xy / max(uRefrScreen, vec2(1.0));
		float disp = clamp(uAmount, 0.02, 0.25) * 0.45;
		vec2 refrUv = clamp(screenUv + slope * disp, vec2(0.002), vec2(0.998));
		vec3 refrRaw = texture2D(uRefrTex, refrUv).rgb;
		if (uBlur > 0.5) {
			vec2 stepUv = vec2(2.0 / max(uRefrScreen.x, 1.0), 2.0 / max(uRefrScreen.y, 1.0));
			vec3 blurSum = refrRaw
				+ texture2D(uRefrTex, clamp(refrUv + vec2(stepUv.x, 0.0), vec2(0.002), vec2(0.998))).rgb
				+ texture2D(uRefrTex, clamp(refrUv - vec2(stepUv.x, 0.0), vec2(0.002), vec2(0.998))).rgb
				+ texture2D(uRefrTex, clamp(refrUv + vec2(0.0, stepUv.y), vec2(0.002), vec2(0.998))).rgb
				+ texture2D(uRefrTex, clamp(refrUv - vec2(0.0, stepUv.y), vec2(0.002), vec2(0.998))).rgb;
			refrRaw = blurSum * 0.2;
		}
		// 解码线性空间折射内容，避免双伽马泛白
		vec3 refrLin = pow(max(refrRaw, vec3(0.0)), vec3(2.2)) * uTint;

		// 瀑布/水流表面水雾与波纹高光：波峰与掠射处呈柔和银白透亮水纹
		vec3 lightH = normalize(V + vec3(0.30, 0.85, 0.35));
		float spec = pow(max(dot(Nw, lightH), 0.0), 32.0) * 0.34;
		float mist = smoothstep(0.14, 0.65, crest) * 0.24 + fres * 0.14;
		vec3 waterMist = vec3(0.64, 0.70, 0.76);

		outColor = mix(refrLin, waterMist, clamp(mist, 0.0, 0.44)) + vec3(spec);
		if (uHasEnv > 0.5) {
			vec3 rVec = reflect(-V, Nw);
			vec3 envCol = textureCube(uEnvMap, rVec).rgb * uEnvTint;
			outColor += envCol * fres * 0.32;
		}
		outAlpha = clamp(0.78 + crest * 0.14 + fres * 0.10, 0.68, 0.96);
	} else {
		// 无折射 RT 时的干净兜底：半透明流动水纹 + Fresnel 边缘高光
		vec3 baseFlow = mix(vec3(0.16, 0.24, 0.28), vec3(0.55, 0.64, 0.70), smoothstep(0.15, 0.65, crest) * 0.65 + fres * 0.35);
		outColor = baseFlow * uTint;
		outAlpha = clamp(0.28 + crest * 0.24 + fres * 0.32, 0.22, 0.85);
	}

	gl_FragColor = vec4(outColor, outAlpha);
	#include <colorspace_fragment>
}
`;

function makeRefractMaterial(src: THREE.Material, ex: RefractExtras): THREE.ShaderMaterial {
	const shared = getSharedRefractionUniforms();
	const normalTex = typeof ex.normalTex === 'number' ? (normalTexByIndex.get(ex.normalTex) ?? null) : null;
	const envMap = getReflectionEnvMap();
	const envTint = Array.isArray(ex.envmapTint) && ex.envmapTint.length >= 3
		? new THREE.Vector3(ex.envmapTint[0], ex.envmapTint[1], ex.envmapTint[2])
		: new THREE.Vector3(0.5, 0.5, 0.5);
	const tint = Array.isArray(ex.refractTint) && ex.refractTint.length >= 3
		? new THREE.Vector3(ex.refractTint[0], ex.refractTint[1], ex.refractTint[2])
		: new THREE.Vector3(1, 1, 1);
	const timeU = { value: 0 };
	activeTimeUniforms.push(timeU);

	const mat = new THREE.ShaderMaterial({
		uniforms: {
			uNormalMap: { value: normalTex },
			uHasNormal: { value: normalTex ? 1 : 0 },
			uRefrTex: shared.refrTex,
			uRefrOn: shared.refrOn,
			uRefrScreen: shared.refrScreen,
			uEnvMap: { value: envMap },
			uHasEnv: { value: envMap && ex.envmapTint ? 1 : 0 },
			uEnvTint: { value: envTint },
			uTint: { value: tint },
			uAmount: { value: typeof ex.refractAmount === 'number' ? ex.refractAmount : 0.085 },
			uBlur: { value: typeof ex.blurAmount === 'number' ? ex.blurAmount : 0 },
			uScale: { value: new THREE.Vector2(ex.scale?.[0] ?? 1, ex.scale?.[1] ?? 1) },
			uScroll: { value: new THREE.Vector2(ex.scroll?.[0] ?? 0, ex.scroll?.[1] ?? 0) },
			uTime: timeU,
		},
		vertexShader: REFRACT_VERT,
		fragmentShader: REFRACT_FRAG,
		transparent: true,
		depthWrite: false,
		side: src.side === THREE.DoubleSide ? THREE.DoubleSide : THREE.DoubleSide,
	});
	mat.name = src.name;
	mat.userData = { ...(src.userData ?? {}) };
	(mat as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject = true;
	activeEnvMaterials.push({ mat, wantsEnv: Boolean(ex.envmapTint) });
	return mat;
}

export function advanceRefractAnimation(): void {
	if (activeTimeUniforms.length === 0) return;
	const t = typeof performance !== 'undefined' ? performance.now() / 1000 : 0;
	for (let i = 0; i < activeTimeUniforms.length; i++) {
		activeTimeUniforms[i].value = t;
	}
	const env = getReflectionEnvMap();
	if (env) {
		for (let i = 0; i < activeEnvMaterials.length; i++) {
			const entry = activeEnvMaterials[i];
			if (entry.wantsEnv && entry.mat.uniforms.uEnvMap.value !== env) {
				entry.mat.uniforms.uEnvMap.value = env;
				entry.mat.uniforms.uHasEnv.value = 1;
			}
		}
	}
}

export function resetRefractTextures(): void {
	for (const tex of normalTexByIndex.values()) {
		tex.dispose();
	}
	normalTexByIndex.clear();
	activeTimeUniforms.length = 0;
	activeEnvMaterials.length = 0;
}

export function applyRefractShaders(root: THREE.Object3D): number {
	if ((globalThis as { __vbspRefractOff?: unknown }).__vbspRefractOff === true) return 0;
	const replacements = new Map<THREE.Material, THREE.ShaderMaterial>();
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		const mats = refractMaterialsOf(mesh);
		for (const m of mats) {
			if (!m || replacements.has(m)) continue;
			if ((m as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject) continue;
			const ex = readRefractExtras(m);
			if (!ex) continue;
			replacements.set(m, makeRefractMaterial(m, ex));
		}
	});
	if (replacements.size === 0) return 0;
	let slots = 0;
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		const mats = refractMaterialsOf(mesh);
		let hasRefract = false;
		for (let i = 0; i < mats.length; i++) {
			const repl = replacements.get(mats[i]);
			if (!repl) continue;
			if (Array.isArray(mesh.material)) mesh.material[i] = repl;
			else mesh.material = repl;
			hasRefract = true;
			slots++;
		}
		if (hasRefract) registerRefractMesh(mesh);
	});
	if (slots > 0) {
		console.info(`[refract] Refract 着色器注入：${replacements.size} 材质 / ${slots} 槽`);
	}
	return slots;
}
