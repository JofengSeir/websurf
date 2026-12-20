/** 地图参数驱动的现代全链路光影后处理管线：HalfFloat HDR 场景缓冲 + DepthTexture + SSAO 接触阴影 + 屏幕空间太阳丁达尔光柱（Crepuscular God-Rays）+ 多级全场景宽域 HDR 泛光 + 米氏大气前向散射 + 电影级色调合成与防色带抖动。 */
import * as THREE from 'three';
import { parseVec3, type EntityBlockRecords } from '../scene/particles.js';

export interface MapAtmosphereParams {
	/** 是否存在有效太阳/天空主光源（来自 `env_sun` 或 `light_environment`）。 */
	hasSun: boolean;
	/** 从观察者指向太阳的单位方向（Y-up）。 */
	sunDir: [number, number, number];
	/** 太阳主光线性色温。 */
	sunColor: [number, number, number];
	/** 太阳相对亮度强度（0..2，遵循地图 `_light` / `HDRColorScale`）。 */
	sunIntensity: number;
	/** 地图雾起始/终止距离（HU）与雾色（来自 `env_fog_controller`）。 */
	fogEnabled: boolean;
	fogStart: number;
	fogEnd: number;
	fogColor: [number, number, number];
	fogMaxDensity: number;
}

export const DEFAULT_MAP_ATMOSPHERE: MapAtmosphereParams = {
	hasSun: false,
	sunDir: [0.35, 0.82, 0.45],
	sunColor: [1.0, 0.94, 0.84],
	sunIntensity: 0.0,
	fogEnabled: false,
	fogStart: 500,
	fogEnd: 6000,
	fogColor: [0.55, 0.62, 0.70],
	fogMaxDensity: 0.65,
};

function kv(block: Record<string, string>, lowerKey: string, exactKey?: string): string | undefined {
	return block[lowerKey] ?? (exactKey ? block[exactKey] : undefined);
}

function numKv(block: Record<string, string>, lowerKey: string, fallback: number): number {
	const raw = block[lowerKey];
	if (raw === undefined) return fallback;
	const v = Number.parseFloat(raw);
	return Number.isFinite(v) ? v : fallback;
}

/** Source `pitch yaw`（度）→ Y-up 单位方向向量。 */
function dirFromSourceAngles(pitchDeg: number, yawDeg: number): [number, number, number] {
	const p = (pitchDeg * Math.PI) / 180;
	const y = (yawDeg * Math.PI) / 180;
	const cp = Math.cos(p);
	const sx = cp * Math.cos(y);
	const sy = cp * Math.sin(y);
	const sz = -Math.sin(p);
	const len = Math.hypot(sy, sz, sx) || 1;
	return [sy / len, sz / len, sx / len];
}

function parseRgbLinear(raw: string | undefined, fallback: [number, number, number]): { color: [number, number, number]; intensity: number } {
	if (!raw) return { color: fallback, intensity: 1.0 };
	const parts = raw.trim().split(/\s+/).map(Number);
	if (parts.length < 3 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1]) || !Number.isFinite(parts[2])) {
		return { color: fallback, intensity: 1.0 };
	}
	const c = new THREE.Color().setRGB(
		Math.min(255, Math.max(0, parts[0])) / 255,
		Math.min(255, Math.max(0, parts[1])) / 255,
		Math.min(255, Math.max(0, parts[2])) / 255,
		THREE.SRGBColorSpace,
	);
	const bright = parts.length >= 4 && Number.isFinite(parts[3]) ? Math.max(0, parts[3]) : 255;
	return { color: [c.r, c.g, c.b], intensity: Math.min(2.0, Math.max(0.15, bright / 320)) };
}

/** 从 BSP 实体 lump 提取地图太阳与大气散射参数（优先 `env_sun`，其次 `light_environment`，同步读取 `env_fog_controller`）。 */
export function extractMapAtmosphere(blocks: EntityBlockRecords | null | undefined): MapAtmosphereParams {
	const out: MapAtmosphereParams = {
		...DEFAULT_MAP_ATMOSPHERE,
		sunDir: [...DEFAULT_MAP_ATMOSPHERE.sunDir],
		sunColor: [...DEFAULT_MAP_ATMOSPHERE.sunColor],
		fogColor: [...DEFAULT_MAP_ATMOSPHERE.fogColor],
	};
	if (!blocks || blocks.length === 0) return out;

	// 仅当 BSP 显式放置了 `env_sun` 时才启用太阳丁达尔光柱、米氏太阳散射与太阳镜头光斑；
	// 仅有 `light_environment` 的夜空/月景/室内/抽象图绝不凭空在空天空伪造一颗假太阳。
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		const cls = (block['classname'] ?? '').toLowerCase();
		if (cls === 'env_sun') {
			const angles = parseVec3(kv(block, 'angles'), [0, 0, 0]);
			const pitchRaw = kv(block, 'pitch');
			const pitch = pitchRaw !== undefined && Number.isFinite(Number.parseFloat(pitchRaw))
				? Number.parseFloat(pitchRaw)
				: angles[0];
			const useAngles = (kv(block, 'use_angles') ?? '0').trim() === '1';
			const dir = dirFromSourceAngles(useAngles ? angles[0] : -Math.abs(pitch), angles[1]);
			if (dir[1] < -0.05) {
				dir[0] = -dir[0];
				dir[1] = -dir[1];
				dir[2] = -dir[2];
			}
			const parsed = parseRgbLinear(kv(block, 'rendercolor'), [1.0, 0.94, 0.84]);
			const hdrScale = Math.min(2.0, Math.max(0.3, numKv(block, 'hdrcolorscale', 1.0)));
			out.hasSun = true;
			out.sunDir = dir;
			out.sunColor = parsed.color;
			out.sunIntensity = Math.min(1.6, 0.85 * hdrScale);
		} else if (cls === 'env_fog_controller') {
			const enabled = (kv(block, 'fogenable') ?? '0').trim() === '1';
			const parsed = parseRgbLinear(kv(block, 'fogcolor'), [0.55, 0.62, 0.70]);
			out.fogEnabled = enabled;
			out.fogStart = Math.max(0, numKv(block, 'fogstart', 500));
			out.fogEnd = Math.max(out.fogStart + 200, numKv(block, 'fogend', 5000));
			out.fogColor = parsed.color;
			out.fogMaxDensity = Math.min(1.0, Math.max(0.05, numKv(block, 'fogmaxdensity', 0.75)));
		}
	}
	return out;
}

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/** 半分辨率 SSAO：从主场景 DepthTexture 重建视图空间位置与表面法线，8 方向黄金角螺旋核 + Interleaved Gradient Noise 旋转。 */
const SSAO_FRAG = /* glsl */ `
uniform sampler2D tDepth;
uniform vec2 uInvRes;
uniform float uNear;
uniform float uFar;
uniform vec2 uTanHalfFov;
uniform float uRadius;
varying vec2 vUv;

float linearDepth(float d) {
	float z = d * 2.0 - 1.0;
	return (2.0 * uNear * uFar) / max(1e-4, uFar + uNear - z * (uFar - uNear));
}

vec3 viewPosAt(vec2 uv, float linZ) {
	vec2 ndc = uv * 2.0 - 1.0;
	return vec3(ndc * uTanHalfFov * linZ, -linZ);
}

float ign(vec2 p) {
	return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
	float rawD = texture2D(tDepth, vUv).r;
	if (rawD >= 0.9992) {
		gl_FragColor = vec4(1.0, 1.0, 0.0, 1.0);
		return;
	}
	float z = linearDepth(rawD);
	float normZ = clamp(z / 2400.0, 0.0, 1.0);
	if (z > 2400.0) {
		gl_FragColor = vec4(1.0, 1.0, 0.0, 1.0);
		return;
	}
	vec3 P = viewPosAt(vUv, z);
	vec2 dx = vec2(uInvRes.x, 0.0);
	vec2 dy = vec2(0.0, uInvRes.y);
	float zR = linearDepth(texture2D(tDepth, vUv + dx).r);
	float zL = linearDepth(texture2D(tDepth, vUv - dx).r);
	float zU = linearDepth(texture2D(tDepth, vUv + dy).r);
	float zD = linearDepth(texture2D(tDepth, vUv - dy).r);
	vec3 dPdx = abs(zR - z) < abs(z - zL) ? (viewPosAt(vUv + dx, zR) - P) : (P - viewPosAt(vUv - dx, zL));
	vec3 dPdy = abs(zU - z) < abs(z - zD) ? (viewPosAt(vUv + dy, zU) - P) : (P - viewPosAt(vUv - dy, zD));
	vec3 N = normalize(cross(dPdx, dPdy));

	float baseAng = ign(gl_FragCoord.xy) * 6.2831853;
	// 屏幕空间采样半径随距离反比缩放，并限制像素范围防止缓存抖动。
	vec2 screenRadius = clamp(vec2(uRadius / max(24.0, z)) / uTanHalfFov * 0.5, uInvRes * 2.0, vec2(0.048));
	float occ = 0.0;
	const int SAMPLES = 8;
	for (int i = 0; i < SAMPLES; i++) {
		float fi = (float(i) + 0.5) / float(SAMPLES);
		float ang = baseAng + float(i) * 2.3999632;
		vec2 off = vec2(cos(ang), sin(ang)) * (screenRadius * (0.28 + 0.72 * fi));
		vec2 suv = clamp(vUv + off, vec2(0.002), vec2(0.998));
		float sd = texture2D(tDepth, suv).r;
		if (sd >= 0.9992) continue;
		float sz = linearDepth(sd);
		vec3 S = viewPosAt(suv, sz);
		vec3 V = S - P;
		float dist = length(V);
		if (dist < 1e-3 || dist > uRadius * 1.9) continue;
		float ndv = dot(N, V / dist);
		float rangeFalloff = 1.0 - smoothstep(uRadius * 0.45, uRadius * 1.9, dist);
		// 提高平面自遮蔽阈值，保证大面积平坦地面/墙面零暗带，仅在真实凹角与接触缝生效。
		occ += max(0.0, ndv - 0.22) * rangeFalloff;
	}
	float distFade = 1.0 - smoothstep(1100.0, 2400.0, z);
	float ao = clamp(1.0 - (occ / float(SAMPLES)) * 1.85 * distFade, 0.30, 1.0);
	// 在 G 通道写入线性归一化深度而非非线性 rawD，避免 16-bit HalfFloat 深度量化在平地上切出水平暗线。
	gl_FragColor = vec4(ao, normZ, 0.0, 1.0);
}
`;

/** 深度边缘保持双边模糊（使用线性归一化深度，消除 fp16 量化暗带同时锁定物体轮廓不漏边）。 */
const BILATERAL_AO_FRAG = /* glsl */ `
uniform sampler2D tAo;
uniform vec2 uDir;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;

void main() {
	vec2 center = texture2D(tAo, vUv).rg;
	float cz = center.g * 2400.0;
	float sum = center.r * 0.28;
	float wSum = 0.28;
	float weights[4];
	weights[0] = 0.20;
	weights[1] = 0.12;
	weights[2] = 0.05;
	weights[3] = 0.02;
	float depthTol = max(10.0, cz * 0.05);
	for (int i = 1; i <= 4; i++) {
		vec2 off = uDir * float(i);
		vec2 s1 = texture2D(tAo, clamp(vUv + off, vec2(0.0), vec2(1.0))).rg;
		vec2 s2 = texture2D(tAo, clamp(vUv - off, vec2(0.0), vec2(1.0))).rg;
		float w1 = weights[i - 1] * exp(-abs(s1.g * 2400.0 - cz) / depthTol);
		float w2 = weights[i - 1] * exp(-abs(s2.g * 2400.0 - cz) / depthTol);
		sum += s1.r * w1 + s2.r * w2;
		wSum += w1 + w2;
	}
	gl_FragColor = vec4(sum / max(1e-4, wSum), center.g, 0.0, 1.0);
}
`;

/** 屏幕空间太阳丁达尔光柱（Crepuscular God-Rays）：用 DepthTexture 区分真实天空透光隙与前景遮挡物，32 步带抖动径向步进。 */
const GODRAYS_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform vec2 uSunScreenPos;
uniform vec3 uSunColor;
uniform float uSunVisibility;
uniform float uDensity;
uniform float uDecay;
uniform float uWeight;
varying vec2 vUv;

float ign(vec2 p) {
	return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
	if (uSunVisibility <= 0.002) {
		gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
		return;
	}
	const int STEPS = 40;
	vec2 delta = (vUv - uSunScreenPos) * (uDensity / float(STEPS));
	// 限制最大步长，防止太阳在屏幕边缘外极远处时步进跨度过大。
	float maxStep = 0.030;
	float stepLen = length(delta);
	if (stepLen > maxStep) delta *= (maxStep / stepLen);

	float jitter = ign(gl_FragCoord.xy);
	vec2 uv = vUv - delta * jitter;
	float illumDecay = 1.0;
	vec3 accum = vec3(0.0);

	for (int i = 0; i < STEPS; i++) {
		uv -= delta;
		if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) break;
		float d = texture2D(tDepth, uv).r;
		// 仅真正明亮的太阳/高光天空像素才参与丁达尔散射（零底噪偏置，绝不在暗天空上硬画假光团与辐射黑片）。
		float skyMask = smoothstep(0.9970, 0.9995, d);
		if (skyMask > 0.01) {
			vec3 sc = pow(max(texture2D(tScene, uv).rgb, vec3(0.0)), vec3(2.2));
			float luma = dot(sc, vec3(0.2126, 0.7152, 0.0722));
			float bright = smoothstep(0.58, 1.20, luma);
			if (bright > 0.005) {
				float sunDist = length(uv - uSunScreenPos);
				float radial = exp(-sunDist * 2.1);
				accum += mix(sc, uSunColor, 0.28) * (skyMask * bright * radial * illumDecay * uWeight);
			}
		}
		illumDecay *= uDecay;
	}
	// 柔和限幅防止逆光天空过曝死白。
	vec3 rays = accum * uSunVisibility;
	rays = rays / (1.0 + rays * 0.85);
	gl_FragColor = vec4(rays, 1.0);
}
`;

/** 全场景 HDR Karis 平均抑噪 + 软膝盖高光提取（消除细边高光闪烁与萤火虫噪点）。 */
const SCENE_BRIGHT_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform vec2 uInvRes;
uniform float uThreshold;
uniform float uKnee;
varying vec2 vUv;

vec3 sampleLinear(vec2 uv) {
	return pow(max(texture2D(tScene, clamp(uv, vec2(0.0), vec2(1.0))).rgb, vec3(0.0)), vec3(2.2));
}

float karisWeight(vec3 c) {
	return 1.0 / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)));
}

void main() {
	vec2 o = uInvRes * 0.75;
	vec3 c0 = sampleLinear(vUv);
	vec3 c1 = sampleLinear(vUv + vec2(-o.x, -o.y));
	vec3 c2 = sampleLinear(vUv + vec2(o.x, -o.y));
	vec3 c3 = sampleLinear(vUv + vec2(-o.x, o.y));
	vec3 c4 = sampleLinear(vUv + vec2(o.x, o.y));
	float w0 = karisWeight(c0) * 0.40;
	float w1 = karisWeight(c1) * 0.15;
	float w2 = karisWeight(c2) * 0.15;
	float w3 = karisWeight(c3) * 0.15;
	float w4 = karisWeight(c4) * 0.15;
	vec3 c = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 + c4 * w4) / max(1e-4, w0 + w1 + w2 + w3 + w4);
	float br = max(c.r, max(c.g, c.b));
	float rq = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
	rq = (rq * rq) / max(1e-4, 4.0 * uKnee);
	float contrib = max(rq, br - uThreshold) / max(br, 1e-4);
	vec3 outCol = min(c * contrib, vec3(2.5));
	gl_FragColor = vec4(outCol, 1.0);
}
`;

/** 可分离 9 抽头宽域高斯模糊（支持水平/垂直各向异性拉伸以呈现柔和镜头光晕）。 */
const GAUSS_BLUR_FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec2 uDir;
varying vec2 vUv;
void main() {
	vec3 s = texture2D(tDiffuse, vUv).rgb * 0.2270;
	s += (texture2D(tDiffuse, vUv + uDir * 1.0).rgb + texture2D(tDiffuse, vUv - uDir * 1.0).rgb) * 0.1945;
	s += (texture2D(tDiffuse, vUv + uDir * 2.0).rgb + texture2D(tDiffuse, vUv - uDir * 2.0).rgb) * 0.1216;
	s += (texture2D(tDiffuse, vUv + uDir * 3.0).rgb + texture2D(tDiffuse, vUv - uDir * 3.0).rgb) * 0.0540;
	s += (texture2D(tDiffuse, vUv + uDir * 4.0).rgb + texture2D(tDiffuse, vUv - uDir * 4.0).rgb) * 0.0162;
	gl_FragColor = vec4(s, 1.0);
}
`;

/** 最终电影级光学合成：线性光空间叠加 SSAO + 太阳米氏前向大气散射 + 丁达尔 God-Rays + 三级宽域 HDR 泛光 + 色差 + 电影高光滚降 + 自然暗角 + 防色带抖动。 */
const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform sampler2D tAo;
uniform sampler2D tGodRays;
uniform sampler2D tBloom0;
uniform sampler2D tBloom1;
uniform sampler2D tBloom2;
uniform float uNear;
uniform float uFar;
uniform float uAoStrength;
uniform float uGodRayStrength;
uniform float uBloomStrength;
uniform float uMieStrength;
uniform float uVignetteStrength;
uniform float uChromaStrength;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec2 uSunScreenPos;
uniform float uSunFlareStrength;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamForward;
uniform vec2 uTanHalfFov;
uniform float uFogStart;
uniform float uFogEnd;
varying vec2 vUv;

float linearDepth(float d) {
	float z = d * 2.0 - 1.0;
	return (2.0 * uNear * uFar) / max(1e-4, uFar + uNear - z * (uFar - uNear));
}

float ign(vec2 p) {
	return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
	vec3 sceneRaw;
	if (uChromaStrength > 0.0001) {
		vec2 delta = vUv - vec2(0.5);
		float dist = length(delta);
		vec2 dir = dist > 1e-5 ? delta / dist : vec2(0.0);
		float offset = pow(dist, 3.0) * uChromaStrength;
		sceneRaw.r = texture2D(tScene, clamp(vUv + dir * offset, 0.0, 1.0)).r;
		sceneRaw.g = texture2D(tScene, vUv).g;
		sceneRaw.b = texture2D(tScene, clamp(vUv - dir * offset, 0.0, 1.0)).b;
	} else {
		sceneRaw = texture2D(tScene, vUv).rgb;
	}

	// 从 γ2.2 回到线性光空间进行物理光学合成。
	vec3 col = pow(max(sceneRaw, vec3(0.0)), vec3(2.2));
	float rawD = texture2D(tDepth, vUv).r;
	float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));

	// ① 亮度保护的 SSAO 接触阴影：强化墙角与物体接缝立体感，绝不弄脏亮部与发光体。
	if (uAoStrength > 0.001 && rawD < 0.9992) {
		float ao = texture2D(tAo, vUv).r;
		float aoWeight = uAoStrength * (1.0 - smoothstep(0.28, 0.95, luma));
		col *= mix(1.0, ao, aoWeight);
	}

	// ② 地图太阳驱动的米氏前向大气散射（Mie In-Scattering）：逆光远景自然浮现柔和阳光空气感。
	if (uMieStrength > 0.001) {
		vec2 ndc = vUv * 2.0 - 1.0;
		vec3 rayDir = normalize(uCamForward + uCamRight * (ndc.x * uTanHalfFov.x) + uCamUp * (ndc.y * uTanHalfFov.y));
		float cosTheta = max(0.0, dot(rayDir, uSunDir));
		// Henyey-Greenstein 近似前向散射瓣（g ≈ 0.76）。
		float miePhase = pow(cosTheta, 5.0) * 0.65 + pow(cosTheta, 18.0) * 0.35;
		float linZ = rawD >= 0.9992 ? uFogEnd : linearDepth(rawD);
		float aerialDist = smoothstep(uFogStart * 0.35, max(uFogStart + 600.0, uFogEnd * 0.85), linZ);
		// 天空本身已有原图太阳，米氏散射主要作用于建筑远景与地平线空气层。
		float skyDamp = rawD >= 0.9992 ? 0.32 : 1.0;
		col += uSunColor * (miePhase * aerialDist * skyDamp * uMieStrength);
	}

	// ③ 屏幕空间太阳丁达尔光柱（Crepuscular God-Rays）+ 真实遮挡感知的柔和镜头光晕。
	if (uGodRayStrength > 0.001) {
		vec3 rays = texture2D(tGodRays, vUv).rgb;
		col += rays * uGodRayStrength;
	}
	if (uSunFlareStrength > 0.001) {
		// 5 点区域深度探针：太阳掠过柱子/屋檐边缘时镜头光斑丝滑渐隐，消除单像素闪烁。
		vec2 sp = clamp(uSunScreenPos, vec2(0.015), vec2(0.985));
		float sunClear = (
			smoothstep(0.9965, 0.9994, texture2D(tDepth, sp).r) * 0.40 +
			smoothstep(0.9965, 0.9994, texture2D(tDepth, sp + vec2(0.006, 0.0)).r) * 0.15 +
			smoothstep(0.9965, 0.9994, texture2D(tDepth, sp - vec2(0.006, 0.0)).r) * 0.15 +
			smoothstep(0.9965, 0.9994, texture2D(tDepth, sp + vec2(0.0, 0.008)).r) * 0.15 +
			smoothstep(0.9965, 0.9994, texture2D(tDepth, sp - vec2(0.0, 0.008)).r) * 0.15
		);
		if (sunClear > 0.01) {
			vec2 axis = vec2(0.5) - uSunScreenPos;
			vec2 p1 = uSunScreenPos + axis * 0.55;
			vec2 p2 = uSunScreenPos + axis * 1.38;
			float aspect = uTanHalfFov.x / max(0.1, uTanHalfFov.y);
			vec2 d1 = (vUv - p1) * vec2(aspect, 1.0);
			vec2 d2 = (vUv - p2) * vec2(aspect, 1.0);
			float ghost1 = exp(-dot(d1, d1) * 180.0) * 0.22;
			float ghost2 = exp(-dot(d2, d2) * 58.0) * 0.14;
			vec3 flareCol = uSunColor * vec3(1.0, 0.96, 0.84) * ghost1 + mix(uSunColor, vec3(0.75, 0.95, 0.72), 0.35) * ghost2;
			col += flareCol * (sunClear * uSunFlareStrength);
		}
	}

	// ④ 全场景三级宽域 HDR 电影泛光（近核 + 中晕 + 广域大气扩散）。
	if (uBloomStrength > 0.001) {
		vec3 b0 = texture2D(tBloom0, vUv).rgb;
		vec3 b1 = texture2D(tBloom1, vUv).rgb;
		vec3 b2 = texture2D(tBloom2, vUv).rgb;
		vec3 bloom = b0 * 0.42 + b1 * 0.36 + b2 * 0.22;
		col += bloom * uBloomStrength;
	}

	// ⑤ AgX 风格电影级高光滚降：保留 0..0.80 原图中间调反差，高光沿自然路径柔和退饱和向白色过渡（无色相漂移）。
	float peak = max(col.r, max(col.g, col.b));
	if (peak > 0.80) {
		float over = peak - 0.80;
		float comp = 0.80 + (over * 0.20) / (over + 0.20);
		vec3 scaled = col * (comp / peak);
		float desat = clamp(over / (over + 1.35), 0.0, 0.48);
		col = mix(scaled, vec3(comp), desat);
	}

	// ⑥ 极轻微的自然光学暗角（聚焦中心视野，保持画面通透）。
	if (uVignetteStrength > 0.001) {
		vec2 centered = vUv - vec2(0.5);
		float vig = 1.0 - dot(centered, centered) * uVignetteStrength;
		col *= clamp(vig, 0.78, 1.0);
	}

	// 编码回 γ2.2 并叠加 8-bit 三角抖动消除天空/暗部色带。
	vec3 srgb = pow(max(col, vec3(0.0)), vec3(1.0 / 2.2));
	float dither = (ign(gl_FragCoord.xy) - 0.5) / 255.0;
	gl_FragColor = vec4(clamp(srgb + dither, 0.0, 1.0), 1.0);
}
`;

export interface CinematicPostFxDebug {
	ssao?: number;
	godRays?: number;
	sceneBloom?: number;
	mie?: number;
	vignette?: number;
}

const globalHost = globalThis as Record<string, unknown>;

/** 全链路电影级光影后处理管理器。 */
export class CinematicPostFx {
	private readonly renderer: THREE.WebGLRenderer;
	private readonly quadScene = new THREE.Scene();
	private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
	private readonly quadMesh: THREE.Mesh;

	private sceneTarget: THREE.WebGLRenderTarget | null = null;
	private aoTarget: THREE.WebGLRenderTarget | null = null;
	private aoScratch: THREE.WebGLRenderTarget | null = null;
	private godRaysTarget: THREE.WebGLRenderTarget | null = null;
	private bloom0: THREE.WebGLRenderTarget | null = null;
	private bloom0Scratch: THREE.WebGLRenderTarget | null = null;
	private bloom1: THREE.WebGLRenderTarget | null = null;
	private bloom1Scratch: THREE.WebGLRenderTarget | null = null;
	private bloom2: THREE.WebGLRenderTarget | null = null;
	private bloom2Scratch: THREE.WebGLRenderTarget | null = null;

	private readonly ssaoMat: THREE.ShaderMaterial;
	private readonly bilateralAoMat: THREE.ShaderMaterial;
	private readonly godRaysMat: THREE.ShaderMaterial;
	private readonly brightMat: THREE.ShaderMaterial;
	private readonly blurMat: THREE.ShaderMaterial;
	private readonly compositeMat: THREE.ShaderMaterial;

	private width = 0;
	private height = 0;
	private atmosphere: MapAtmosphereParams = { ...DEFAULT_MAP_ATMOSPHERE };

	private readonly sizeBuf = new THREE.Vector2();
	private readonly camRight = new THREE.Vector3();
	private readonly camUp = new THREE.Vector3();
	private readonly camForward = new THREE.Vector3();
	private readonly sunWorldPt = new THREE.Vector3();
	private readonly sunDirVec = new THREE.Vector3();

	constructor(renderer: THREE.WebGLRenderer) {
		this.renderer = renderer;

		this.ssaoMat = new THREE.ShaderMaterial({
			vertexShader: FULLSCREEN_VERT,
			fragmentShader: SSAO_FRAG,
			uniforms: {
				tDepth: { value: null },
				uInvRes: { value: new THREE.Vector2(1 / 640, 1 / 360) },
				uNear: { value: 1 },
				uFar: { value: 18000 },
				uTanHalfFov: { value: new THREE.Vector2(1, 1) },
				uRadius: { value: 36.0 },
			},
			depthTest: false,
			depthWrite: false,
			blending: THREE.NoBlending,
		});

		this.bilateralAoMat = new THREE.ShaderMaterial({
			vertexShader: FULLSCREEN_VERT,
			fragmentShader: BILATERAL_AO_FRAG,
			uniforms: {
				tAo: { value: null },
				uDir: { value: new THREE.Vector2(1 / 640, 0) },
				uNear: { value: 1 },
				uFar: { value: 18000 },
			},
			depthTest: false,
			depthWrite: false,
			blending: THREE.NoBlending,
		});

		this.godRaysMat = new THREE.ShaderMaterial({
			vertexShader: FULLSCREEN_VERT,
			fragmentShader: GODRAYS_FRAG,
			uniforms: {
				tScene: { value: null },
				tDepth: { value: null },
				uSunScreenPos: { value: new THREE.Vector2(0.5, 0.5) },
				uSunColor: { value: new THREE.Vector3(1.0, 0.94, 0.84) },
				uSunVisibility: { value: 0.0 },
				uDensity: { value: 0.92 },
				uDecay: { value: 0.955 },
				uWeight: { value: 0.065 },
			},
			depthTest: false,
			depthWrite: false,
			blending: THREE.NoBlending,
		});

		this.brightMat = new THREE.ShaderMaterial({
			vertexShader: FULLSCREEN_VERT,
			fragmentShader: SCENE_BRIGHT_FRAG,
			uniforms: {
				tScene: { value: null },
				uInvRes: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
				uThreshold: { value: 0.72 },
				uKnee: { value: 0.28 },
			},
			depthTest: false,
			depthWrite: false,
			blending: THREE.NoBlending,
		});

		this.blurMat = new THREE.ShaderMaterial({
			vertexShader: FULLSCREEN_VERT,
			fragmentShader: GAUSS_BLUR_FRAG,
			uniforms: {
				tDiffuse: { value: null },
				uDir: { value: new THREE.Vector2(1 / 640, 0) },
			},
			depthTest: false,
			depthWrite: false,
			blending: THREE.NoBlending,
		});

		this.compositeMat = new THREE.ShaderMaterial({
			vertexShader: FULLSCREEN_VERT,
			fragmentShader: COMPOSITE_FRAG,
			uniforms: {
				tScene: { value: null },
				tDepth: { value: null },
				tAo: { value: null },
				tGodRays: { value: null },
				tBloom0: { value: null },
				tBloom1: { value: null },
				tBloom2: { value: null },
				uNear: { value: 1 },
				uFar: { value: 18000 },
				uAoStrength: { value: 0.56 },
				uGodRayStrength: { value: 0.72 },
				uBloomStrength: { value: 0.34 },
				uMieStrength: { value: 0.14 },
				uVignetteStrength: { value: 0.24 },
				uChromaStrength: { value: 0.0 },
				uSunDir: { value: new THREE.Vector3(0.35, 0.82, 0.45) },
				uSunColor: { value: new THREE.Vector3(1.0, 0.94, 0.84) },
				uSunScreenPos: { value: new THREE.Vector2(0.5, 0.5) },
				uSunFlareStrength: { value: 0.0 },
				uCamRight: { value: new THREE.Vector3(1, 0, 0) },
				uCamUp: { value: new THREE.Vector3(0, 1, 0) },
				uCamForward: { value: new THREE.Vector3(0, 0, -1) },
				uTanHalfFov: { value: new THREE.Vector2(1, 1) },
				uFogStart: { value: 500 },
				uFogEnd: { value: 6000 },
			},
			depthTest: false,
			depthWrite: false,
			blending: THREE.NoBlending,
		});

		this.quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeMat);
		this.quadMesh.frustumCulled = false;
		this.quadScene.add(this.quadMesh);
	}

	/** 是否启用电影级全链路后处理（仅 WebGL2 支持 DepthTexture + HalfFloat；控制台设 `__vbspCinematicPostFx = false` 可一键 A/B 关闭）。 */
	get enabled(): boolean {
		if (!this.renderer.capabilities.isWebGL2) return false;
		return globalHost['__vbspCinematicPostFx'] !== false;
	}

	/** 载图后注入当前地图的太阳与雾语义参数。 */
	setAtmosphere(params: MapAtmosphereParams): void {
		this.atmosphere = {
			...params,
			sunDir: [...params.sunDir],
			sunColor: [...params.sunColor],
			fogColor: [...params.fogColor],
		};
	}

	private makeRt(w: number, h: number, type: THREE.TextureDataType, withDepthTexture: boolean): THREE.WebGLRenderTarget {
		const rt = new THREE.WebGLRenderTarget(w, h, {
			type,
			format: THREE.RGBAFormat,
			colorSpace: THREE.NoColorSpace,
			minFilter: THREE.LinearFilter,
			magFilter: THREE.LinearFilter,
			depthBuffer: withDepthTexture,
			stencilBuffer: false,
		});
		if (withDepthTexture) {
			const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
			depthTex.format = THREE.DepthFormat;
			depthTex.minFilter = THREE.NearestFilter;
			depthTex.magFilter = THREE.NearestFilter;
			rt.depthTexture = depthTex;
		}
		return rt;
	}

	private ensureTargets(): boolean {
		this.renderer.getDrawingBufferSize(this.sizeBuf);
		const w = Math.max(2, Math.floor(this.sizeBuf.x));
		const h = Math.max(2, Math.floor(this.sizeBuf.y));
		if (w === this.width && h === this.height && this.sceneTarget) return true;
		this.disposeTargets();
		this.width = w;
		this.height = h;
		const type = this.renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;
		const w2 = Math.max(1, Math.floor(w / 2));
		const h2 = Math.max(1, Math.floor(h / 2));
		const w4 = Math.max(1, Math.floor(w / 4));
		const h4 = Math.max(1, Math.floor(h / 4));
		const w8 = Math.max(1, Math.floor(w / 8));
		const h8 = Math.max(1, Math.floor(h / 8));

		this.sceneTarget = this.makeRt(w, h, type, true);
		this.aoTarget = this.makeRt(w2, h2, type, false);
		this.aoScratch = this.makeRt(w2, h2, type, false);
		this.godRaysTarget = this.makeRt(w2, h2, type, false);
		this.bloom0 = this.makeRt(w2, h2, type, false);
		this.bloom0Scratch = this.makeRt(w2, h2, type, false);
		this.bloom1 = this.makeRt(w4, h4, type, false);
		this.bloom1Scratch = this.makeRt(w4, h4, type, false);
		this.bloom2 = this.makeRt(w8, h8, type, false);
		this.bloom2Scratch = this.makeRt(w8, h8, type, false);
		return true;
	}

	/** 绑定主场景离屏 HDR 缓冲（带 DepthTexture）；返回缓冲句柄供后续 bloom 叠加使用。 */
	beginScenePass(): THREE.WebGLRenderTarget | null {
		if (!this.enabled) return null;
		this.ensureTargets();
		if (!this.sceneTarget) return null;
		this.renderer.setRenderTarget(this.sceneTarget);
		return this.sceneTarget;
	}

	private runBlurPass(
		srcTex: THREE.Texture,
		target: THREE.WebGLRenderTarget,
		scratch: THREE.WebGLRenderTarget,
		xStretch = 1.0,
	): void {
		(this.blurMat.uniforms.tDiffuse as { value: THREE.Texture }).value = srcTex;
		(this.blurMat.uniforms.uDir as { value: THREE.Vector2 }).value.set((xStretch / target.width) * 1.35, 0);
		this.quadMesh.material = this.blurMat;
		this.renderer.setRenderTarget(scratch);
		this.renderer.render(this.quadScene, this.quadCamera);

		(this.blurMat.uniforms.tDiffuse as { value: THREE.Texture }).value = scratch.texture;
		(this.blurMat.uniforms.uDir as { value: THREE.Vector2 }).value.set(0, 1.35 / target.height);
		this.renderer.setRenderTarget(target);
		this.renderer.render(this.quadScene, this.quadCamera);
	}

	/** 执行 SSAO → 屏幕空间太阳丁达尔光柱 → 3 级全场景 HDR 宽域泛光 → 最终物理合成到屏幕。 */
	present(
		camera: THREE.PerspectiveCamera,
		chromaActive = false,
		outputTarget: THREE.WebGLRenderTarget | null = null,
	): void {
		if (
			!this.sceneTarget ||
			!this.sceneTarget.depthTexture ||
			!this.aoTarget ||
			!this.aoScratch ||
			!this.godRaysTarget ||
			!this.bloom0 ||
			!this.bloom0Scratch ||
			!this.bloom1 ||
			!this.bloom1Scratch ||
			!this.bloom2 ||
			!this.bloom2Scratch
		) {
			return;
		}
		const prevAutoClear = this.renderer.autoClear;
		this.renderer.autoClear = false;

		const dbg = (globalHost['__vbspPostFxDebug'] as CinematicPostFxDebug | undefined) ?? {};
		const aoStrength = typeof dbg.ssao === 'number' ? dbg.ssao : 0.36;
		const godRayBase = typeof dbg.godRays === 'number' ? dbg.godRays : 0.45;
		const sceneBloomStrength = typeof dbg.sceneBloom === 'number' ? dbg.sceneBloom : 0.32;
		const mieBase = typeof dbg.mie === 'number' ? dbg.mie : 0.10;
		const vignetteStrength = typeof dbg.vignette === 'number' ? dbg.vignette : 0.20;

		const near = Math.max(0.1, camera.near);
		const far = Math.max(near + 10, camera.far);
		const tanHalfY = Math.tan((camera.fov * Math.PI) / 360);
		const tanHalfX = tanHalfY * (camera.aspect || this.width / Math.max(1, this.height));

		// ① 半分辨率 SSAO + 深度感知双边模糊
		if (aoStrength > 0.001) {
			(this.ssaoMat.uniforms.tDepth as { value: THREE.Texture }).value = this.sceneTarget.depthTexture;
			(this.ssaoMat.uniforms.uInvRes as { value: THREE.Vector2 }).value.set(1 / this.aoTarget.width, 1 / this.aoTarget.height);
			(this.ssaoMat.uniforms.uNear as { value: number }).value = near;
			(this.ssaoMat.uniforms.uFar as { value: number }).value = far;
			(this.ssaoMat.uniforms.uTanHalfFov as { value: THREE.Vector2 }).value.set(tanHalfX, tanHalfY);
			this.quadMesh.material = this.ssaoMat;
			this.renderer.setRenderTarget(this.aoTarget);
			this.renderer.render(this.quadScene, this.quadCamera);

			// 水平 + 垂直双边滤波
			(this.bilateralAoMat.uniforms.uNear as { value: number }).value = near;
			(this.bilateralAoMat.uniforms.uFar as { value: number }).value = far;
			(this.bilateralAoMat.uniforms.tAo as { value: THREE.Texture }).value = this.aoTarget.texture;
			(this.bilateralAoMat.uniforms.uDir as { value: THREE.Vector2 }).value.set(1.2 / this.aoTarget.width, 0);
			this.quadMesh.material = this.bilateralAoMat;
			this.renderer.setRenderTarget(this.aoScratch);
			this.renderer.render(this.quadScene, this.quadCamera);

			(this.bilateralAoMat.uniforms.tAo as { value: THREE.Texture }).value = this.aoScratch.texture;
			(this.bilateralAoMat.uniforms.uDir as { value: THREE.Vector2 }).value.set(0, 1.2 / this.aoTarget.height);
			this.renderer.setRenderTarget(this.aoTarget);
			this.renderer.render(this.quadScene, this.quadCamera);
		}

		// ② 地图太阳驱动的屏幕空间丁达尔光柱（Crepuscular God-Rays）
		camera.updateMatrixWorld();
		this.camRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
		this.camUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
		this.camForward.setFromMatrixColumn(camera.matrixWorld, 2).negate().normalize();

		let sunVis = 0;
		const atm = this.atmosphere;
		if (atm.hasSun && godRayBase > 0.001) {
			this.sunDirVec.set(atm.sunDir[0], atm.sunDir[1], atm.sunDir[2]).normalize();
			const sunDot = this.camForward.dot(this.sunDirVec);
			if (sunDot > 0.05) {
				this.sunWorldPt.copy(camera.position).addScaledVector(this.sunDirVec, 10000);
				this.sunWorldPt.project(camera);
				const sx = this.sunWorldPt.x * 0.5 + 0.5;
				const sy = this.sunWorldPt.y * 0.5 + 0.5;
				// 太阳在屏幕外太远时平滑淡出，屏幕内及边缘附近保持完整光柱。
				const edgeDist = Math.max(Math.abs(sx - 0.5), Math.abs(sy - 0.5));
				const screenMask = 1.0 - THREE.MathUtils.smoothstep(edgeDist, 0.72, 1.45);
				const angleMask = THREE.MathUtils.smoothstep(sunDot, 0.08, 0.55);
				sunVis = screenMask * angleMask * Math.min(1.4, Math.max(0.45, atm.sunIntensity));
				(this.godRaysMat.uniforms.uSunScreenPos as { value: THREE.Vector2 }).value.set(sx, sy);
			}
		}
		if (sunVis > 0.002) {
			(this.godRaysMat.uniforms.tScene as { value: THREE.Texture }).value = this.sceneTarget.texture;
			(this.godRaysMat.uniforms.tDepth as { value: THREE.Texture }).value = this.sceneTarget.depthTexture;
			(this.godRaysMat.uniforms.uSunColor as { value: THREE.Vector3 }).value.set(
				atm.sunColor[0],
				atm.sunColor[1],
				atm.sunColor[2],
			);
			(this.godRaysMat.uniforms.uSunVisibility as { value: number }).value = sunVis;
			this.quadMesh.material = this.godRaysMat;
			this.renderer.setRenderTarget(this.godRaysTarget);
			this.renderer.render(this.quadScene, this.quadCamera);
			// 轻量丝滑柔化：消除高对比遮挡边缘的径向步进颗粒，让自然圣光如丝绸般连贯。
			this.runBlurPass(this.godRaysTarget.texture, this.godRaysTarget, this.bloom0Scratch, 1.0);
		}

		// ③ 全场景三级宽域 HDR 电影泛光（含轻微水平镜头晕拉伸）
		if (sceneBloomStrength > 0.001) {
			(this.brightMat.uniforms.tScene as { value: THREE.Texture }).value = this.sceneTarget.texture;
			(this.brightMat.uniforms.uInvRes as { value: THREE.Vector2 }).value.set(1 / Math.max(1, this.width), 1 / Math.max(1, this.height));
			this.quadMesh.material = this.brightMat;
			this.renderer.setRenderTarget(this.bloom0);
			this.renderer.render(this.quadScene, this.quadCamera);

			this.runBlurPass(this.bloom0.texture, this.bloom0, this.bloom0Scratch, 1.15);
			this.runBlurPass(this.bloom0.texture, this.bloom1, this.bloom1Scratch, 1.45);
			this.runBlurPass(this.bloom1.texture, this.bloom2, this.bloom2Scratch, 1.75);
		}

		// ④ 最终物理光合成输出
		const cu = this.compositeMat.uniforms;
		(cu.tScene as { value: THREE.Texture }).value = this.sceneTarget.texture;
		(cu.tDepth as { value: THREE.Texture }).value = this.sceneTarget.depthTexture;
		(cu.tAo as { value: THREE.Texture }).value = this.aoTarget.texture;
		(cu.tGodRays as { value: THREE.Texture }).value = this.godRaysTarget.texture;
		(cu.tBloom0 as { value: THREE.Texture }).value = this.bloom0.texture;
		(cu.tBloom1 as { value: THREE.Texture }).value = this.bloom1.texture;
		(cu.tBloom2 as { value: THREE.Texture }).value = this.bloom2.texture;
		(cu.uNear as { value: number }).value = near;
		(cu.uFar as { value: number }).value = far;
		(cu.uAoStrength as { value: number }).value = aoStrength;
		(cu.uGodRayStrength as { value: number }).value = sunVis > 0.002 ? godRayBase : 0.0;
		(cu.uBloomStrength as { value: number }).value = sceneBloomStrength;
		(cu.uMieStrength as { value: number }).value = atm.hasSun ? mieBase * Math.min(1.4, Math.max(0.4, atm.sunIntensity)) : 0.0;
		(cu.uVignetteStrength as { value: number }).value = vignetteStrength;
		(cu.uChromaStrength as { value: number }).value = chromaActive ? 0.012 : 0.0;
		(cu.uSunDir as { value: THREE.Vector3 }).value.set(atm.sunDir[0], atm.sunDir[1], atm.sunDir[2]).normalize();
		(cu.uSunColor as { value: THREE.Vector3 }).value.set(atm.sunColor[0], atm.sunColor[1], atm.sunColor[2]);
		const sunUv = this.godRaysMat.uniforms.uSunScreenPos.value as THREE.Vector2;
		(cu.uSunScreenPos as { value: THREE.Vector2 }).value.copy(sunUv);
		const inScreen = sunUv.x >= 0.02 && sunUv.x <= 0.98 && sunUv.y >= 0.02 && sunUv.y <= 0.98;
		(cu.uSunFlareStrength as { value: number }).value = sunVis > 0.05 && inScreen ? sunVis * 0.24 : 0.0;
		(cu.uCamRight as { value: THREE.Vector3 }).value.copy(this.camRight);
		(cu.uCamUp as { value: THREE.Vector3 }).value.copy(this.camUp);
		(cu.uCamForward as { value: THREE.Vector3 }).value.copy(this.camForward);
		(cu.uTanHalfFov as { value: THREE.Vector2 }).value.set(tanHalfX, tanHalfY);
		(cu.uFogStart as { value: number }).value = atm.fogEnabled ? atm.fogStart : 700;
		(cu.uFogEnd as { value: number }).value = atm.fogEnabled ? atm.fogEnd : 6500;

		this.quadMesh.material = this.compositeMat;
		this.renderer.setRenderTarget(outputTarget);
		this.renderer.render(this.quadScene, this.quadCamera);
		this.renderer.autoClear = prevAutoClear;
	}

	private disposeTargets(): void {
		this.sceneTarget?.depthTexture?.dispose();
		this.sceneTarget?.dispose();
		this.aoTarget?.dispose();
		this.aoScratch?.dispose();
		this.godRaysTarget?.dispose();
		this.bloom0?.dispose();
		this.bloom0Scratch?.dispose();
		this.bloom1?.dispose();
		this.bloom1Scratch?.dispose();
		this.bloom2?.dispose();
		this.bloom2Scratch?.dispose();
		this.sceneTarget = null;
		this.aoTarget = null;
		this.aoScratch = null;
		this.godRaysTarget = null;
		this.bloom0 = null;
		this.bloom0Scratch = null;
		this.bloom1 = null;
		this.bloom1Scratch = null;
		this.bloom2 = null;
		this.bloom2Scratch = null;
	}

	dispose(): void {
		this.disposeTargets();
		this.ssaoMat.dispose();
		this.bilateralAoMat.dispose();
		this.godRaysMat.dispose();
		this.brightMat.dispose();
		this.blurMat.dispose();
		this.compositeMat.dispose();
		this.quadMesh.geometry.dispose();
	}
}
