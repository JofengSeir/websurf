import { SPOT_MAX, DLIGHT_MAX } from './dynamic-lights.js';

// GLSL 片段：RGBExp32 解码 + 手写双线性采样

/** 解码单个 RGBExp32 样本（只被 `VBSP_APPLY_LIGHTMAP` 调用）。 */
export const VBSP_DECOMPRESS_LIGHTMAP_SAMPLE = /* glsl */ `
vec3 vbsp_DecompressLightmapSample(vec4 texel) {
	float expV = texel.a * 255.0 - 128.0;
	return texel.rgb * pow(2.0, expV);
}
`;

/** 采样线性 RGBA16F 或回退解码 RGBExp32 光图，返回光照项（不含 albedo）。 */
export const VBSP_APPLY_LIGHTMAP = /* glsl */ `
vec3 vbsp_ApplyLightmap(sampler2D atlas, vec2 uv) {
	// 纯纹理模式（vbspBakedMix = 0）：**整条采样直接跳过**，返回 1.0 ⇒ 调用方那行
	// indirectDiffuse += light × albedo 退化成 += albedo（外部参照实现 white 兜底口径）。
	//
	// 为什么是**运行时 uniform 分支**而不是"切模式重换材质"：uniform 分支在所有片元上一致（无 divergent
	// 波前分裂），GPU 只跑活的那一侧 ⇒ **既不采 atlas、也不算解码**，同时**零重编译、零场景重建**
	// ⇒ 面板切换不打断输入/物理，也不会让移动中的帧时间跳变（这正是面板小字承诺的语义）。
	// 反之若靠 material.lightMap = null + needsUpdate 切，要重编几百个 program（冻结 1.4~2.5 s）。
	if (vbspBakedMix < 0.5) {
		return vec3(1.0);
	}
	vec2 atlasSize = vbsp_AtlasSize;
	vec2 invSize = 1.0 / atlasSize;
	vec3 decoded;
	if (vbspHalfFloatAtlas > 0.5) {
		// 线性 RGBA16F 直接走硬件双线性，确保共面 BSP 面接缝处 C0 连续。
		decoded = texture2D(atlas, uv).rgb;
	} else {
		vec2 px = uv * atlasSize - 0.5;
		vec2 ipx = floor(px);
		vec2 f = px - ipx;
		vec3 s00 = vbsp_DecompressLightmapSample(texture2D(atlas, (ipx + vec2(0.5, 0.5)) * invSize));
		vec3 s10 = vbsp_DecompressLightmapSample(texture2D(atlas, (ipx + vec2(1.5, 0.5)) * invSize));
		vec3 s01 = vbsp_DecompressLightmapSample(texture2D(atlas, (ipx + vec2(0.5, 1.5)) * invSize));
		vec3 s11 = vbsp_DecompressLightmapSample(texture2D(atlas, (ipx + vec2(1.5, 1.5)) * invSize));
		vec3 s0 = mix(s00, s10, f.x);
		vec3 s1 = mix(s01, s11, f.x);
		decoded = mix(s0, s1, f.y);
	}
	// 先提升 lightmap 项（display gamma），再乘 exposure；**albedo 由调用方乘**。
	//
	// vbspLightFloor（暗部抬升下限）：把**几乎为零**的 luxel 抬到可见阈，消除「暗处纯黑、
	// 拖爆 exposure 也救不回」——下限是**加法**，而 0 乘任何数仍是 0。
	// 只影响 lightmap 值远小于 floor 的极暗区，中亮部与渐变完全不受影响（不是常数提亮）。
	if (vbspHasStyleLightmap > 0.5) {
		decoded += texture2D(vbspStyleLightmapMap, uv).rgb;
	}
	vec3 lifted = max(decoded, vec3(vbspLightFloor));
	return pow(max(lifted, vec3(0.0)), vec3(1.0 / max(vbspLightGamma, 0.001))) * vbspExposure;
}
`;

/** 光照项 `uniform` 声明的唯一事实来源。 */
export const VBSP_LIGHTMAP_UNIFORM_DECLS = [
	'uniform vec2 vbsp_AtlasSize;',
	'uniform float vbspExposure;',
	'uniform float vbspLightGamma;',
	'uniform float vbspLightFloor;',
	'uniform float vbspBakedMix;',
	'uniform float vbspHalfFloatAtlas;',
	'uniform sampler2D vbspStyleLightmapMap;',
	'uniform float vbspHasStyleLightmap;',
];

/** ambient cube 路径在 `VBSP_LIGHTMAP_UNIFORM_DECLS` 之外额外需要的声明： `vbspAmbCube[6]`（`vec3` 数组，值 = 6 个 `THREE.Vector3`）与 `vbspAmbientScale: float`（← `ambientScaleUniform`）。 */
export const VBSP_AMBIENT_UNIFORM_DECLS = [
	'uniform vec3 vbspAmbCube[6];',
	'uniform float vbspAmbientScale;',
];

/** 第 1 级 prop 光照（逐顶点预烘焙）的几何属性名，取的是运行期键名。 */
export const VERTEX_LIGHTING_ATTR = '_vbsp_vlight';

/** 静态道具逐 texel 光照图集（`.ppl`）的几何 UV 属性名。 */
export const PROP_LIGHTMAP_UV_ATTR = '_vbsp_proplm_uv';

/** three `envmap_fragment` chunk 的原始 include 锚点（r170+ 已把 cube X 轴翻转并入 envMapRotation，无 flipEnvMap）。 */
const ENVMAP_INCLUDE_SRC = '#include <envmap_fragment>';

/** 命名反射图已有自身亮度，按材质 tint 独立叠加。局部探针沿用各光照路径的调制。 */
const ENVMAP_MODULATED = (termExpr: string): string =>
	[
		'#ifdef USE_ENVMAP',
		'\tvec3 reflectVec = vReflect;',
		'\t#ifdef ENVMAP_TYPE_CUBE',
		'\t\tvec4 envColor = textureCube( envMap, envMapRotation * reflectVec );',
		'\t#else',
		'\t\tvec4 envColor = vec4( 0.0 );',
		'\t#endif',
		'\t#ifdef ENVMAP_BLENDING_MULTIPLY',
		'\t\toutgoingLight = mix( outgoingLight, outgoingLight * envColor.xyz, clamp( specularStrength * reflectivity * ' +
			termExpr +
			', 0.0, 1.0 ) );',
		'\t#elif defined( ENVMAP_BLENDING_ADD )',
		'\t#ifdef VBSP_NAMED_ENVMAP',
		'\t\toutgoingLight += envColor.xyz * specularStrength * vbspNamedTint;',
		'\t#else',
		'\t\toutgoingLight += envColor.xyz * specularStrength * reflectivity * ' + termExpr + ';',
		'\t#endif',
		'\t#endif',
		'#endif',
	].join('\n');

// 注入用的替换锚点与替换文本。

const SPOT_FRAG_DECLS = `
uniform int vbspSpotCount;
uniform vec3 vbspSpotPos[${SPOT_MAX}];
uniform vec3 vbspSpotDir[${SPOT_MAX}];
uniform vec3 vbspSpotColor[${SPOT_MAX}];
uniform float vbspSpotRange[${SPOT_MAX}];
uniform float vbspSpotCosOuter[${SPOT_MAX}];
uniform float vbspSpotCosInner[${SPOT_MAX}];
uniform float vbspSpotScale;
uniform int vbspDLightCount;
uniform vec3 vbspDLightPos[${DLIGHT_MAX}];
uniform vec3 vbspDLightColor[${DLIGHT_MAX}];
uniform float vbspDLightRange[${DLIGHT_MAX}];
uniform float vbspDLightScale;
varying vec3 vbspSpotWPos;
varying vec3 vbspSpotWNorm;

vec3 vbspSpotLight(vec3 P) {
	if (vbspSpotCount <= 0 && vbspDLightCount <= 0) return vec3(0.0);
	vec3 N = dot(vbspSpotWNorm, vbspSpotWNorm) > 1e-6 ? normalize(vbspSpotWNorm) : normalize(cross(dFdx(P), dFdy(P)));
	vec3 V = normalize(cameraPosition - P);
	if (dot(N, V) < 0.0) N = -N;
	float ndv = max(0.0, dot(N, V));
	// Schlick 菲涅尔掠射增强：贴近掠射角时在地面、金属和木箱边缘自然形成物理光泽反光。
	float fresnel = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
	vec3 spotSum = vec3(0.0);
	for (int i = 0; i < ${SPOT_MAX}; i++) {
		if (i >= vbspSpotCount) break;
		vec3 toL = vbspSpotPos[i] - P;
		float d = length(toL);
		if (d <= 0.001 || d > vbspSpotRange[i]) continue;
		vec3 L = toL / d;
		float ndl = max(0.0, dot(N, L));
		if (ndl <= 0.001) continue;
		float att = 1.0 - d / vbspSpotRange[i];
		att *= att;
		float cd = dot(-L, vbspSpotDir[i]);
		float cone = smoothstep(vbspSpotCosOuter[i], vbspSpotCosInner[i], cd);
		// 克制的灯座前向近场柔光：仅照亮灯口前方极近表面，防止红绿车载灯穿透车体或在侧面糊出色斑。
		float spillR = min(vbspSpotRange[i] * 0.07, 24.0);
		float near = clamp(1.0 - d / spillR, 0.0, 1.0);
		float fwdMask = smoothstep(-0.10, 0.45, cd);
		float spill = near * near * ndl * fwdMask * 0.18;
		float contrib = max(att * cone * ndl, spill);
		if (contrib <= 0.001) continue;
		vec3 H = normalize(L + V);
		float nh = max(0.0, dot(N, H));
		float nh2 = nh * nh;
		float nh4 = nh2 * nh2;
		// 双瓣物理微表面高光：宽柔粗糙光泽 + 菲涅尔调制的锐利高光芯。
		float broadSpec = nh4 * 0.16;
		float tightSpec = nh4 * nh4 * nh4 * nh4 * (0.28 + 0.65 * fresnel);
		spotSum += vbspSpotColor[i] * (contrib * (1.0 + broadSpec + tightSpec));
	}
	vec3 dlightSum = vec3(0.0);
	for (int i = 0; i < ${DLIGHT_MAX}; i++) {
		if (i >= vbspDLightCount) break;
		vec3 toL = vbspDLightPos[i] - P;
		float d = length(toL);
		if (d <= 0.001 || d > vbspDLightRange[i]) continue;
		vec3 L = toL / d;
		float ndl = max(0.0, dot(N, L));
		if (ndl <= 0.001) continue;
		float att = 1.0 - d / vbspDLightRange[i];
		float att2 = (att * att) / (1.0 + 2.0 * (d / vbspDLightRange[i]));
		vec3 H = normalize(L + V);
		float nh = max(0.0, dot(N, H));
		float nh4 = nh * nh * nh * nh;
		float dSpec = nh4 * nh4 * (0.15 + 0.45 * fresnel);
		dlightSum += vbspDLightColor[i] * (att2 * ndl * (1.0 + dSpec) * vbspDLightScale);
	}
	// spot 限幅到 0.60 防贴图过曝；动态点光收敛到 1.6，保留高亮层次不把墙面洗白。
	return min(spotSum * vbspSpotScale, vec3(0.60)) + min(dlightSum, vec3(1.6));
}
`;

const SPOT_VERT_DECL = 'varying vec3 vbspSpotWPos;\nvarying vec3 vbspSpotWNorm;\n';

const BASIC_INLINE_LIGHTMAP_SRC =
	'vec4 lightMapTexel = texture2D( lightMap, vLightMapUv );\n\t\treflectedLight.indirectDiffuse += lightMapTexel.rgb * lightMapIntensity * RECIPROCAL_PI;';

const BASIC_INLINE_LIGHTMAP_REPLACEMENT =
	'reflectedLight.indirectDiffuse += vbsp_ApplyLightmap(lightMap, vLightMapUv);';

const CHUNK_LIGHTMAP_INCLUDE = '#include <lightmap_fragment>';
const CHUNK_LIGHTMAP_REPLACEMENT =
	'reflectedLight.indirectDiffuse += vbsp_ApplyLightmap(lightMap, vLightMapUv);';

// 输出编码：纯 γ2.2，替换 three 的分段 sRGB

/** 输出编码的替换目标与替换文本（`COLORSPACE_CHUNK_NAME` / `GAMMA22_OUTPUT`）。 */
const COLORSPACE_CHUNK_NAME = 'colorspace_fragment';
/**
 * 纯 γ2.2 输出：仅把负值夹到 0，不设上限；>1 的线性高光经 γ2.2 后仍 >1，
 * 留给 HDR 后处理（曝光 / Bloom / 色调映射）处理。
 */
const GAMMA22_OUTPUT = [
	'gl_FragColor.rgb = pow(max(gl_FragColor.rgb, vec3(0.0)), vec3(1.0 / 2.2));',
].join('\n');
/** 与 `BASIC_INLINE_LIGHTMAP_SRC` 对应的失配字面量：把 three 源码里分行的两行拼成一行（去掉了中间的换行与两个制表符）⇒ `String.prototype.replace` 命中 0 次 ⇒ 注入静默失效。 */
const BASIC_INLINE_LIGHTMAP_SRC_LEGACY_MISMATCH =
	'vec4 lightMapTexel = texture2D( lightMap, vLightMapUv );reflectedLight.indirectDiffuse += lightMapTexel.rgb * lightMapIntensity * RECIPROCAL_PI;';
// 雾密度上限（`env_fog_controller` 的 `fogmaxdensity`）

/** three 线性雾分支里那句的唯一可定位片段（短串，不依赖缩进形式）。 */
const FOG_SMOOTHSTEP = 'float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );';

/** 夹取版：只在编译期定义了 `FOG_MAX_DENSITY` 的程序里生效，其余走 `#else` 原式。 */
const FOG_SMOOTHSTEP_CAPPED =
	'#ifdef FOG_MAX_DENSITY\n\t\tfloat fogFactor = min( smoothstep( fogNear, fogFar, vFogDepth ), vbspFogMaxDensity );\n#else\n\t\tfloat fogFactor = smoothstep( fogNear, fogFar, vFogDepth );\n#endif';

export {
  ENVMAP_INCLUDE_SRC, ENVMAP_MODULATED, SPOT_FRAG_DECLS, SPOT_VERT_DECL,
  BASIC_INLINE_LIGHTMAP_SRC, BASIC_INLINE_LIGHTMAP_REPLACEMENT, CHUNK_LIGHTMAP_INCLUDE,
  CHUNK_LIGHTMAP_REPLACEMENT, COLORSPACE_CHUNK_NAME, GAMMA22_OUTPUT,
  BASIC_INLINE_LIGHTMAP_SRC_LEGACY_MISMATCH, FOG_SMOOTHSTEP, FOG_SMOOTHSTEP_CAPPED,
}
