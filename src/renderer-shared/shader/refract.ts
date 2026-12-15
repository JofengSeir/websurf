/** Source `Refract` 着色器通用渲染实现（瀑布 / 河流 / 折射玻璃）。 */
import * as THREE from 'three';
import { getReflectionEnvMap } from './lightmap/state.js';
import { computeMeshWorldCenter, findNearestLocalCubemap } from '../environment/local-cubemaps.js';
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
const activeEnvMaterials: Array<{ mat: THREE.ShaderMaterial; wantsEnv: boolean; hasLocalEnv: boolean }> = [];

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
#ifdef USE_VERT_NORMAL
varying vec3 vWorldN;
#endif
void main() {
	vUv = uv;
	vec4 wp = modelMatrix * vec4(position, 1.0);
	vWPos = wp.xyz;
	#ifdef USE_VERT_NORMAL
		vWorldN = normalize(mat3(modelMatrix) * normal);
	#endif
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
#ifdef USE_VERT_NORMAL
varying vec3 vWorldN;
#endif

void main() {
	vec2 uvBase = vUv * uScale;
	bool isFlowing = length(uScroll) > 1e-4;
	vec2 uv0 = uvBase + uScroll * uTime;
	vec2 uv1 = uvBase * 1.43 + uScroll * (uTime * 1.28) + vec2(0.19, 0.37);

	vec3 n0 = uHasNormal > 0.5
		? texture2D(uNormalMap, uv0).xyz * 2.0 - 1.0
		: vec3(sin(uv0.x * 12.0 + uv0.y * 6.0) * 0.25, cos(uv0.y * 14.0 - uv0.x * 5.0) * 0.25, 0.92);
	vec3 nTan;
	if (isFlowing) {
		vec3 n1 = uHasNormal > 0.5
			? texture2D(uNormalMap, uv1).xyz * 2.0 - 1.0
			: vec3(cos(uv1.x * 16.0) * 0.2, sin(uv1.y * 18.0) * 0.2, 0.94);
		nTan = normalize(mix(n0, n1, 0.28));
	} else {
		nTan = normalize(n0);
	}
	vec2 slope = nTan.xy;
	float crest = clamp(length(slope), 0.0, 1.0);

	vec3 dPdx = dFdx(vWPos);
	vec3 dPdy = dFdy(vWPos);
	vec3 geoN = cross(dPdx, dPdy);
	float geoLen = length(geoN);
	vec3 baseGeoN = geoLen > 1e-8 ? geoN / geoLen : vec3(0.0, 1.0, 0.0);
	#ifdef USE_VERT_NORMAL
		float vnLen = length(vWorldN);
		vec3 N = vnLen > 1e-6 ? vWorldN / vnLen : baseGeoN;
	#else
		vec3 N = baseGeoN;
	#endif
	vec3 V = normalize(cameraPosition - vWPos);
	if (dot(N, V) < 0.0) N = -N;

	vec2 duv1 = dFdx(uvBase);
	vec2 duv2 = dFdy(uvBase);
	vec3 dp2perp = cross(dPdy, N);
	vec3 dp1perp = cross(N, dPdx);
	vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
	vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
	float tbMax = max(dot(T, T), dot(B, B));
	if (tbMax > 1e-10) {
		float invMax = inversesqrt(tbMax);
		T *= invMax;
		B *= invMax;
	} else {
		vec3 upRef = abs(N.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
		T = normalize(cross(upRef, N));
		B = cross(N, T);
	}
	vec3 Nw = normalize(N + T * slope.x * (isFlowing ? 0.45 : 0.65) + B * slope.y * (isFlowing ? 0.45 : 0.65));
	float ndv = clamp(dot(Nw, V), 0.0, 1.0);
	float fres = 0.04 + 0.96 * pow(1.0 - ndv, isFlowing ? 4.0 : 3.2);

	vec3 outColor;
	float outAlpha;
	if (uRefrOn > 0.5) {
		vec2 screenUv = gl_FragCoord.xy / max(uRefrScreen, vec2(1.0));
		vec2 refrOffset;
		if (isFlowing) {
			refrOffset = slope * (clamp(uAmount, 0.02, 0.25) * 0.45);
		} else {
			// Source Refract：按视图空间 3D 扰动法线做立体棱镜折射（拉出锐利暗岩/雪洞纵纹）
			vec2 viewN = (viewMatrix * vec4(Nw, 0.0)).xy;
			refrOffset = viewN * (clamp(uAmount, 0.02, 1.0) * 0.19);
		}
		vec2 refrUv = clamp(screenUv + refrOffset, vec2(0.002), vec2(0.998));
		vec3 refrRaw;
		if (isFlowing) {
			refrRaw = texture2D(uRefrTex, refrUv).rgb;
			if (uBlur > 0.5) {
				vec2 stepUv = vec2(2.0 / max(uRefrScreen.x, 1.0), 2.0 / max(uRefrScreen.y, 1.0));
				vec3 blurSum = refrRaw
					+ texture2D(uRefrTex, clamp(refrUv + vec2(stepUv.x, 0.0), vec2(0.002), vec2(0.998))).rgb
					+ texture2D(uRefrTex, clamp(refrUv - vec2(stepUv.x, 0.0), vec2(0.002), vec2(0.998))).rgb
					+ texture2D(uRefrTex, clamp(refrUv + vec2(0.0, stepUv.y), vec2(0.002), vec2(0.998))).rgb
					+ texture2D(uRefrTex, clamp(refrUv - vec2(0.0, stepUv.y), vec2(0.002), vec2(0.998))).rgb;
				refrRaw = blurSum * 0.2;
			}
		} else {
			// 静态冰晶去模糊并做极微弱色散（3 次采样，比 5 次模糊更省且晶莹锐利）
			float rCh = texture2D(uRefrTex, clamp(screenUv + refrOffset * 0.97, vec2(0.002), vec2(0.998))).r;
			float gCh = texture2D(uRefrTex, refrUv).g;
			float bCh = texture2D(uRefrTex, clamp(screenUv + refrOffset * 1.03, vec2(0.002), vec2(0.998))).b;
			refrRaw = vec3(rCh, gCh, bCh);
		}
		vec3 refrLin = pow(max(refrRaw, vec3(0.0)), vec3(2.2)) * uTint;

		if (isFlowing) {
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
			// 透明冰块光学模型：清澈锐利折射（极轻微冰蓝吸收）+ 无色纯白电介质 Fresnel 反射与锐利镜面高光。
			float iceFres = 0.03 + 0.97 * pow(1.0 - ndv, 3.8);
			float edgeRim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 4.0);
			vec3 L1 = normalize(vec3(0.25, 0.88, 0.40));
			vec3 L2 = normalize(vec3(-0.45, 0.65, -0.60));
			float specSharp = pow(max(dot(Nw, normalize(V + L1)), 0.0), 180.0) * 0.65
				+ pow(max(dot(Nw, normalize(V + L2)), 0.0), 110.0) * 0.26;
			// 仅在折射吸收里保留一丝若有似无的冰蓝，不给反射与高光染色
			outColor = refrLin * mix(vec3(1.0), vec3(0.94, 0.975, 1.0), 0.35 + 0.35 * iceFres);
			if (uHasEnv > 0.5) {
				vec3 rVec = reflect(-V, Nw);
				vec3 envLin = pow(max(textureCube(uEnvMap, rVec).rgb, vec3(0.0)), vec3(2.2));
				float envLuma = dot(envLin, vec3(0.299, 0.587, 0.114));
				vec3 envClear = mix(vec3(envLuma), envLin, 0.35);
				vec3 envPunch = mix(envClear, envClear * envClear * 1.35, 0.32) * uEnvTint;
				outColor += envPunch * (0.03 + iceFres * 0.48);
			}
			outColor += vec3(0.95, 0.98, 1.0) * (edgeRim * 0.14) + vec3(0.99, 0.995, 1.0) * specSharp;
			outAlpha = 1.0;
		}
	} else {
		if (isFlowing) {
			vec3 baseFlow = mix(vec3(0.16, 0.24, 0.28), vec3(0.55, 0.64, 0.70), smoothstep(0.15, 0.65, crest) * 0.65 + fres * 0.35);
			outColor = baseFlow * uTint;
			outAlpha = clamp(0.32 + crest * 0.24 + fres * 0.32, 0.26, 0.88);
		} else {
			// 高速/跳过折射 RT 时的静态冰晶回退：清透核心 + 菲涅尔边缘反光 + 锐利晶面高光。
			float iceFres = 0.02 + 0.98 * pow(1.0 - ndv, 4.2);
			float edgeRim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.6);
			vec3 L1 = normalize(vec3(0.25, 0.88, 0.40));
			vec3 L2 = normalize(vec3(-0.45, 0.65, -0.60));
			float specSharp = pow(max(dot(Nw, normalize(V + L1)), 0.0), 120.0) * 0.85
				+ pow(max(dot(Nw, normalize(V + L2)), 0.0), 96.0) * 0.40;
			float specBroad = pow(max(dot(Nw, normalize(V + L1)), 0.0), 28.0) * 0.18;
			float facetSparkle = pow(clamp(crest, 0.0, 1.0), 2.4) * (0.16 + 0.35 * iceFres);
			vec3 crystalTint = mix(vec3(0.86, 0.95, 1.0), uTint, 0.35);
			vec3 iceBase = mix(vec3(0.16, 0.26, 0.36), vec3(0.50, 0.68, 0.82), iceFres * 0.65 + edgeRim * 0.35);
			outColor = iceBase * uTint + crystalTint * (edgeRim * 0.30 + facetSparkle * 0.32)
				+ mix(vec3(0.92, 0.97, 1.0), crystalTint, 0.25) * (specSharp + specBroad);
			if (uHasEnv > 0.5) {
				vec3 rVec = reflect(-V, Nw);
				outColor += textureCube(uEnvMap, rVec).rgb * uEnvTint * (0.10 + iceFres * 0.65);
			}
			outAlpha = clamp(0.14 + iceFres * 0.46 + edgeRim * 0.18 + specSharp * 0.25, 0.12, 0.72);
		}
	}

	gl_FragColor = vec4(outColor, outAlpha);
	#include <colorspace_fragment>
}
`;

function makeRefractMaterial(
	src: THREE.Material,
	ex: RefractExtras,
	hasVertNormal: boolean,
	localEnvMap: THREE.CubeTexture | null,
): THREE.ShaderMaterial {
	const shared = getSharedRefractionUniforms();
	const normalTex = typeof ex.normalTex === 'number' ? (normalTexByIndex.get(ex.normalTex) ?? null) : null;
	const envMap = localEnvMap ?? getReflectionEnvMap();
	const scrollX = ex.scroll?.[0] ?? 0;
	const scrollY = ex.scroll?.[1] ?? 0;
	const isStaticModel = Math.hypot(scrollX, scrollY) <= 1e-4 && hasVertNormal;
	const hasExplicitEnv = Boolean(ex.envmapTint);
	const wantsEnv = hasExplicitEnv || isStaticModel;
	const envTint = Array.isArray(ex.envmapTint) && ex.envmapTint.length >= 3
		? new THREE.Vector3(ex.envmapTint[0], ex.envmapTint[1], ex.envmapTint[2])
		: (isStaticModel ? new THREE.Vector3(0.38, 0.46, 0.54) : new THREE.Vector3(0.5, 0.5, 0.5));
	const tint = Array.isArray(ex.refractTint) && ex.refractTint.length >= 3
		? new THREE.Vector3(ex.refractTint[0], ex.refractTint[1], ex.refractTint[2])
		: new THREE.Vector3(1, 1, 1);
	const timeU = { value: 0 };
	activeTimeUniforms.push(timeU);
	const defines: Record<string, string> = {};
	if (hasVertNormal) defines.USE_VERT_NORMAL = '';

	const mat = new THREE.ShaderMaterial({
		defines,
		uniforms: {
			uNormalMap: { value: normalTex },
			uHasNormal: { value: normalTex ? 1 : 0 },
			uRefrTex: shared.refrTex,
			uRefrOn: shared.refrOn,
			uRefrScreen: shared.refrScreen,
			uEnvMap: { value: envMap },
			uHasEnv: { value: envMap && wantsEnv ? 1 : 0 },
			uEnvTint: { value: envTint },
			uTint: { value: tint },
			uAmount: { value: typeof ex.refractAmount === 'number' ? ex.refractAmount : 0.085 },
			uBlur: { value: typeof ex.blurAmount === 'number' ? ex.blurAmount : 0 },
			uScale: { value: new THREE.Vector2(ex.scale?.[0] ?? 1, ex.scale?.[1] ?? 1) },
			uScroll: { value: new THREE.Vector2(scrollX, scrollY) },
			uTime: timeU,
		},
		vertexShader: REFRACT_VERT,
		fragmentShader: REFRACT_FRAG,
		transparent: true,
		depthWrite: isStaticModel,
		side: isStaticModel ? THREE.FrontSide : THREE.DoubleSide,
	});
	mat.name = src.name;
	mat.userData = { ...(src.userData ?? {}) };
	// 被整槽替换下的材质不再被任何 mesh 引用；挂到替换材质的 userData 上，交给 `disposeObject`
	// 在换图时递归释放（连同它的贴图槽位），否则每次换图都会在显存里留下残留材质与贴图。
	(mat.userData as Record<string, unknown>).__vbspReplacedMaterial = src;
	(mat as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject = true;
	activeEnvMaterials.push({ mat, wantsEnv, hasLocalEnv: localEnvMap !== null });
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
			if (entry.wantsEnv && !entry.hasLocalEnv && entry.mat.uniforms.uEnvMap.value !== env) {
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
	const replacements = new Map<string, THREE.ShaderMaterial>();
	const hasNormAttr = (mesh: THREE.Mesh): boolean =>
		Boolean((mesh.geometry as THREE.BufferGeometry | undefined)?.getAttribute('normal'));
	let slots = 0;
	root.traverse((obj) => {
		const mesh = obj as THREE.Mesh;
		if (!mesh.isMesh) return;
		const mats = refractMaterialsOf(mesh);
		const hasNorm = hasNormAttr(mesh);
		let hasRefract = false;
		let meshCenter: THREE.Vector3 | null = null;
		for (let i = 0; i < mats.length; i++) {
			const m = mats[i];
			if (!m) continue;
			if ((m as unknown as { __vbspRefractInject?: boolean }).__vbspRefractInject) {
				hasRefract = true;
				continue;
			}
			const ex = readRefractExtras(m);
			if (!ex) continue;
			if (!meshCenter) meshCenter = computeMeshWorldCenter(mesh);
			const localCm = findNearestLocalCubemap(meshCenter);
			const key = `${m.uuid}|n${hasNorm ? 1 : 0}|cm${localCm?.id ?? -1}`;
			let repl = replacements.get(key);
			if (!repl) {
				repl = makeRefractMaterial(m, ex, hasNorm, localCm?.texture ?? null);
				replacements.set(key, repl);
			}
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
