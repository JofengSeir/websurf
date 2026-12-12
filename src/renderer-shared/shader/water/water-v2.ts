/**
 * Water V2.2：单人 BSP 浏览专用「加载期转化 + 预热零卡顿 + 单趟轻量平面反射 + 0 折射/深度场景 Pass」实时水体管线。
 *
 *   1. 加载期（applyWaterV2 + prewarmWaterV2）：
 *      - 将带 `userData.vbsp_water` 的材质直接替换为独立轻量 ShaderMaterial，并烘焙每顶点 `aWaterDepth`；
 *      - 主世界水面网格迁入独立 `WATER_LAYER`，主通道不透明绘制与镜像相机自动跳过水面；
 *      - `prewarmWaterV2` 在载图预热期提前编译水体着色器、分配 `FramebufferTexture` 与 `384²` 镜像 RT，
 *        彻底消除首次进入大水域 PVS 时的 200ms 编译/分配卡顿。
 *   2. 运行期（renderWaterV2Overlay）：
 *      - 折射：0 额外场景 Pass，仅 1 次显存内 `copyFramebufferToTexture` 获取本帧实时水底；
 *      - 反射：仅当视野内存在可见水面时，对最近主水层跑 1 趟 `384²` 斜裁剪平面镜像 RT，并做 γ2.2 解码
 *        （与 `material-patch.ts` 的全局 γ2.2 输出对齐，杜绝二次提亮发白/水银感）；
 *      - 叠画：切相机到 `WATER_LAYER` 仅画水面网格（1/64 细腻三层 DUDV 波纹 + 通透折射 + 节制菲涅尔倒影）。
 */
import * as THREE from 'three';
import { optimizeFlag } from '../../config/optimize-flags.js';
import { WATER_DUDV } from '../water-dudv-data.js';
import { applyObliqueWaterClip } from './planar-reflect.js';

/** 独立水面渲染层（0=主世界, 1=SKY_LAYER, 2=GLOW_LAYER, 3=WATER_LAYER）。 */
export const WATER_LAYER = 3;

/** 单趟轻量平面反射 RT 分辨率（384² ≈ 旧版 1024² 的 1/7 填充量，叠加 DUDV 波纹后清晰且极轻）。 */
const WATER_V2_MIRROR_SIZE = 384;

interface WaterExtras {
  fog?: [number, number, number];
  refractTint?: [number, number, number];
  reflectTint?: [number, number, number];
  refractAmount?: number;
  reflectAmount?: number;
  aboveWater?: boolean;
  fogStart?: number;
  fogEnd?: number;
  scroll1?: [number, number];
  scroll2?: [number, number];
  scale?: [number, number];
  bumpScale?: [number, number];
  bumpRotate?: number;
  waterDepth?: number | null;
  waterThickness?: number;
}

interface WaterV2Entry {
  mesh: THREE.Mesh;
  box: THREE.Box3;
  center: THREE.Vector3;
  height: number;
  beneath: boolean;
  material: THREE.ShaderMaterial;
}

const _frustum = new THREE.Frustum();
const _projScreen = new THREE.Matrix4();
const _drawSize = new THREE.Vector2();
const _copyOrigin = new THREE.Vector2(0, 0);
const _tmpBox = new THREE.Box3();
const _tmpV3 = new THREE.Vector3();
const _mirrorDir = new THREE.Vector3();
const _mirrorLook = new THREE.Vector3();
const _mirrorUp = new THREE.Vector3();
const _biasMat = new THREE.Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 0.5, 0.5,
  0, 0, 0, 1,
);

const waterEntries: WaterV2Entry[] = [];
const waterMaterials = new Set<THREE.ShaderMaterial>();
let dudvTexture: THREE.DataTexture | null = null;
let sceneColorTex: THREE.FramebufferTexture | null = null;
let sceneColorW = 0;
let sceneColorH = 0;
let mirrorRT: THREE.WebGLRenderTarget | null = null;
const mirrorCam = new THREE.PerspectiveCamera();
let dummy2DTex: THREE.DataTexture | null = null;
let dummyCubeTex: THREE.CubeTexture | null = null;

/** 全局共享 uniform（每帧只写一次，所有水面材质在构造后重新绑定同一引用）。 */
const uTime = { value: 0 };
const uScreenSize = { value: new THREE.Vector2(1, 1) };
const uCamPos = { value: new THREE.Vector3() };
const uRealtimeOn = { value: 1 };
const uSceneColor = { value: null as THREE.Texture | null };
const uMirrorMap = { value: null as THREE.Texture | null };
const uMirrorMatrix = { value: new THREE.Matrix4() };
const uHasMirror = { value: 0 };
const uMirrorPlaneY = { value: 0 };
const uEnvMap = { value: null as THREE.CubeTexture | null };
const uHasEnvMap = { value: 0 };

let lastAnimAt = 0;

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function readWater(m: THREE.Material | null | undefined): WaterExtras | null {
  if (!m) return null;
  const w = (m.userData as { vbsp_water?: WaterExtras } | undefined)?.vbsp_water;
  return w && typeof w === 'object' ? w : null;
}

function srgbColor(rgb: readonly [number, number, number]): THREE.Color {
  const c = new THREE.Color();
  c.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
  return c;
}

function getDudvTexture(): THREE.DataTexture {
  if (dudvTexture) return dudvTexture;
  const { width, height, frames, rg8Base64 } = WATER_DUDV;
  const bin = typeof atob === 'function' ? atob(rg8Base64) : '';
  const totalBytes = width * height * frames * 2;
  const data = new Uint8Array(totalBytes);
  if (bin.length >= totalBytes) {
    for (let i = 0; i < totalBytes; i++) data[i] = bin.charCodeAt(i);
  } else {
    data.fill(128);
  }
  const tex = new THREE.DataTexture(data, width, height * frames, THREE.RGFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  dudvTexture = tex;
  return tex;
}

function getDummy2DTex(): THREE.DataTexture {
  if (dummy2DTex) return dummy2DTex;
  const tex = new THREE.DataTexture(new Uint8Array([32, 64, 80, 255]), 1, 1, THREE.RGBAFormat);
  tex.needsUpdate = true;
  dummy2DTex = tex;
  return tex;
}

function getDummyCubeTex(): THREE.CubeTexture {
  if (dummyCubeTex) return dummyCubeTex;
  const c = new Uint8Array([90, 125, 155, 255]);
  const face = new THREE.DataTexture(c, 1, 1, THREE.RGBAFormat);
  face.needsUpdate = true;
  const cube = new THREE.CubeTexture([face, face, face, face, face, face]);
  cube.needsUpdate = true;
  dummyCubeTex = cube;
  return cube;
}

function ensureSceneColorTexture(renderer: THREE.WebGLRenderer): THREE.FramebufferTexture {
  const activeRt = typeof renderer.getRenderTarget === 'function' ? renderer.getRenderTarget() : null;
  let w: number;
  let h: number;
  if (activeRt && activeRt.width > 0 && activeRt.height > 0) {
    w = Math.max(1, Math.floor(activeRt.width));
    h = Math.max(1, Math.floor(activeRt.height));
  } else {
    renderer.getDrawingBufferSize(_drawSize);
    w = Math.max(1, Math.floor(_drawSize.x));
    h = Math.max(1, Math.floor(_drawSize.y));
  }
  if (!sceneColorTex || sceneColorW !== w || sceneColorH !== h) {
    sceneColorTex?.dispose();
    sceneColorTex = new THREE.FramebufferTexture(w, h);
    sceneColorTex.minFilter = THREE.LinearFilter;
    sceneColorTex.magFilter = THREE.LinearFilter;
    sceneColorTex.generateMipmaps = false;
    sceneColorW = w;
    sceneColorH = h;
    uSceneColor.value = sceneColorTex;
  }
  uScreenSize.value.set(w, h);
  return sceneColorTex;
}

function ensureMirrorRT(): THREE.WebGLRenderTarget {
  if (!mirrorRT) {
    mirrorRT = new THREE.WebGLRenderTarget(WATER_V2_MIRROR_SIZE, WATER_V2_MIRROR_SIZE, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    uMirrorMap.value = mirrorRT.texture;
  }
  return mirrorRT;
}

function renderDominantPlanarMirror(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  planeHeight: number,
  envSrc: THREE.CubeTexture | null,
): void {
  const rt = ensureMirrorRT();
  const persp = camera as THREE.PerspectiveCamera;
  mirrorCam.position.set(camera.position.x, 2 * planeHeight - camera.position.y, camera.position.z);
  camera.getWorldDirection(_mirrorDir);
  _mirrorLook.copy(camera.position).add(_mirrorDir);
  _mirrorLook.y = 2 * planeHeight - _mirrorLook.y;
  _mirrorUp.set(0, 1, 0).applyQuaternion(camera.quaternion);
  _mirrorUp.y = -_mirrorUp.y;
  mirrorCam.up.copy(_mirrorUp);
  mirrorCam.lookAt(_mirrorLook);
  mirrorCam.near = persp.near ?? 1;
  mirrorCam.far = persp.far ?? 18000;
  mirrorCam.fov = persp.fov ?? 75;
  mirrorCam.aspect = persp.aspect ?? 1;
  mirrorCam.layers.mask = camera.layers.mask;
  mirrorCam.layers.disable(WATER_LAYER);
  mirrorCam.updateMatrixWorld();
  mirrorCam.projectionMatrix.copy(persp.projectionMatrix);

  uMirrorMatrix.value.copy(_biasMat).multiply(mirrorCam.projectionMatrix).multiply(mirrorCam.matrixWorldInverse);
  applyObliqueWaterClip(mirrorCam, planeHeight, camera.position.y);

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const prevBg = scene.background;
  try {
    renderer.setRenderTarget(rt);
    renderer.autoClear = true;
    if (envSrc) scene.background = envSrc;
    renderer.render(scene, mirrorCam);
  } finally {
    scene.background = prevBg;
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
  }
  uMirrorMap.value = rt.texture;
  uMirrorPlaneY.value = planeHeight;
  uHasMirror.value = 1;
}

const WATER_V2_VERT = /* glsl */ `
attribute float aWaterDepth;
uniform mat4 uMirrorMatrix;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vWaterDepth;
varying vec4 vMirrorUv;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vWaterDepth = aWaterDepth;
  vMirrorUv = uMirrorMatrix * wp;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const WATER_V2_FRAG = /* glsl */ `
precision highp float;

uniform float uTime;
uniform vec2 uScreenSize;
uniform vec3 uCamPos;
uniform float uRealtimeOn;
uniform sampler2D uSceneColor;
uniform sampler2D uMirrorMap;
uniform float uHasMirror;
uniform float uMirrorPlaneY;
uniform samplerCube uEnvMap;
uniform float uHasEnvMap;
uniform sampler2D uDudvMap;
uniform float uFrameInv;

uniform vec3 uFogColor;
uniform vec3 uRefractTint;
uniform vec3 uReflectTint;
uniform float uRefractAmt;
uniform float uReflectAmt;
uniform vec2 uScroll1;
uniform vec2 uScroll2;
uniform vec2 uBumpScale;
uniform float uRippleScale;
uniform float uDepthScale;
uniform float uIsBeneath;
uniform float uIsSkybox;

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vWaterDepth;
varying vec4 vMirrorUv;

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

vec2 sampleDudv(vec2 uv) {
  vec2 t = fract(uv);
  return texture2D(uDudvMap, vec2(t.x, t.y * uFrameInv)).rg * 2.0 - 1.0;
}

vec3 sampleEnv(vec3 dir) {
  if (uHasEnvMap > 0.5) {
    return textureCube(uEnvMap, dir).rgb;
  }
  float h = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 horizon = mix(uFogColor * 0.9, vec3(0.14, 0.24, 0.36), 0.45);
  vec3 zenith = vec3(0.05, 0.11, 0.22);
  return mix(horizon, zenith, pow(h, 0.65));
}

void main() {
  vec3 V = normalize(uCamPos - vWorldPos);
  vec3 baseN = normalize(vWorldNormal);
  if (uIsBeneath > 0.5) {
    if (baseN.y > 0.0) baseN = -baseN;
  } else {
    if (baseN.y < 0.0) baseN = -baseN;
  }

  // 细腻三层滚动 DUDV 涟漪（1/64 贴合 Source 水波尺度，避免粗块水银斑）
  vec2 baseUv = vWorldPos.xz * uRippleScale * uBumpScale;
  vec2 uv0 = baseUv + vec2(0.016, -0.012) * uTime;
  vec2 uv1 = vec2(baseUv.x + baseUv.y, baseUv.y - baseUv.x) * 0.18 + uScroll1 * uTime;
  vec2 uv2 = vec2(baseUv.y, -baseUv.x) * 0.48 + uScroll2 * uTime;
  vec2 ripple = (sampleDudv(uv0) + sampleDudv(uv1) + sampleDudv(uv2)) * 0.3333;

  // 温和扰动法线（保持水面通透柔和，不产生金属/水银硬边）
  vec3 N = normalize(vec3(
    baseN.x + ripple.x * 0.14,
    baseN.y,
    baseN.z + ripple.y * 0.14
  ));

  float smoothNdotV = clamp(abs(dot(baseN, V)), 0.0, 1.0);
  float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
  // 节制菲涅尔：保留水下透视感，掠射角自然增强倒影（上限 0.42，杜绝水银镜面）
  float fresnelBase = 0.10 + 0.72 * pow(1.0 - smoothNdotV, 3.0);
  float fresnelWave = 0.10 + 0.72 * pow(1.0 - ndotv, 3.0);
  float fresnel = clamp(mix(fresnelBase, fresnelWave, 0.25), 0.10, 0.80);

  // 加载期烘焙水深 -> 柔和体积吸收
  float depthNorm = clamp(vWaterDepth / max(uDepthScale, 1.0), 0.08, 1.0);
  float absorb = 1.0 - exp(-depthNorm * 1.25);

  float useRealtime = step(0.5, uRealtimeOn) * (1.0 - step(0.5, uIsSkybox));
  vec2 screenUv = gl_FragCoord.xy / max(uScreenSize, vec2(1.0));

  // 1) 实时屏幕空间折射（透明透底为主，水雾轻染色）
  vec3 refrColor = mix(uFogColor * 0.65, uFogColor * 1.05, 1.0 - absorb * 0.45);
  if (useRealtime > 0.5) {
    float refrScale = clamp(0.007 + uRefractAmt * 0.008, 0.006, 0.018);
    float distAtten = mix(0.45, 1.0, depthNorm) * mix(0.45, 1.0, smoothNdotV);
    vec2 refrUv = clamp(screenUv + ripple * (refrScale * distAtten), vec2(0.002), vec2(0.998));
    vec3 refrShifted = srgbToLinear(texture2D(uSceneColor, refrUv).rgb);
    vec3 refrBase = srgbToLinear(texture2D(uSceneColor, clamp(screenUv, vec2(0.002), vec2(0.998))).rgb);
    float lumShift = dot(refrShifted, vec3(0.299, 0.587, 0.114));
    float lumBase = dot(refrBase, vec3(0.299, 0.587, 0.114));
    float edgeFallback = smoothstep(lumBase * 0.25, lumBase * 0.55 + 0.001, lumShift);
    vec3 refrSample = mix(refrBase, refrShifted, edgeFallback);
    refrColor = refrSample * uRefractTint;
    refrColor = mix(refrColor, uFogColor, clamp(absorb * 0.34, 0.08, 0.38));
  }

  // 2) 真实平面镜像反射（注意：全场景 lightmap 已做 γ2.2 输出，mirrorRT 必须 srgbToLinear 解码防二次提亮水银感）
  vec3 R = reflect(-V, N);
  if (uIsBeneath < 0.5 && R.y < 0.03) R.y = 0.03;
  vec3 envRefl = sampleEnv(normalize(R));
  vec3 reflColor = envRefl;

  if (useRealtime > 0.5 && uHasMirror > 0.5 && uIsBeneath < 0.5 && vMirrorUv.w > 0.01) {
    float planeMatch = 1.0 - smoothstep(10.0, 48.0, abs(vWorldPos.y - uMirrorPlaneY));
    if (planeMatch > 0.001) {
      float reflDistort = clamp(0.006 + uReflectAmt * 0.006, 0.005, 0.013);
      vec2 muv = vMirrorUv.xy / max(1e-4, vMirrorUv.w);
      vec2 muvDistorted = clamp(muv + ripple * reflDistort, vec2(0.002), vec2(0.998));
      vec3 mirrorColor = srgbToLinear(texture2D(uMirrorMap, muvDistorted).rgb);
      float edgeX = smoothstep(0.0, 0.04, min(muv.x, 1.0 - muv.x));
      float edgeY = smoothstep(0.0, 0.04, min(muv.y, 1.0 - muv.y));
      reflColor = mix(envRefl, mirrorColor, planeMatch * edgeX * edgeY);
    }
  }
  reflColor *= uReflectTint;

  // 3) 细腻水光高光
  vec3 sunDir = normalize(vec3(0.45, 0.78, 0.42));
  vec3 H = normalize(sunDir + V);
  float spec = pow(max(dot(N, H), 0.0), 128.0) * 0.22;

  float reflMix = clamp(fresnel * 0.48, 0.08, 0.42);
  if (uIsBeneath > 0.5) reflMix *= 0.20;
  vec3 finalRgb = mix(refrColor, reflColor, reflMix) + vec3(spec);

  gl_FragColor = vec4(linearToSrgb(clamp(finalRgb, 0.0, 1.0)), 1.0);
}
`;

function bakeVertexWaterDepth(
  geom: THREE.BufferGeometry,
  mesh: THREE.Mesh,
  fallbackDepth: number,
  lowerPlanes: readonly number[],
): void {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos) return;
  const count = pos.count;
  const depths = new Float32Array(count);
  mesh.updateMatrixWorld();
  const mw = mesh.matrixWorld;
  for (let i = 0; i < count; i++) {
    _tmpV3.fromBufferAttribute(pos, i).applyMatrix4(mw);
    let d = fallbackDepth;
    if (lowerPlanes.length > 0) {
      let nearest = -Infinity;
      for (let k = 0; k < lowerPlanes.length; k++) {
        const py = lowerPlanes[k];
        if (py < _tmpV3.y - 2 && py > nearest) nearest = py;
      }
      if (nearest > -Infinity) d = Math.max(24, Math.min(800, _tmpV3.y - nearest));
    }
    depths[i] = d;
  }
  geom.setAttribute('aWaterDepth', new THREE.BufferAttribute(depths, 1));
}

function createWaterV2Material(
  src: THREE.Material,
  w: WaterExtras,
  isBeneath: boolean,
  isSkybox: boolean,
): THREE.ShaderMaterial {
  const fogArr: [number, number, number] =
    Array.isArray(w.fog) && w.fog.length >= 3 ? [w.fog[0], w.fog[1], w.fog[2]] : [0.06, 0.20, 0.26];
  const refrArr: [number, number, number] =
    Array.isArray(w.refractTint) && w.refractTint.length >= 3
      ? [w.refractTint[0], w.refractTint[1], w.refractTint[2]]
      : [0.94, 0.98, 1.0];
  const reflArr: [number, number, number] =
    Array.isArray(w.reflectTint) && w.reflectTint.length >= 3
      ? [w.reflectTint[0], w.reflectTint[1], w.reflectTint[2]]
      : [0.95, 0.98, 1.0];
  const s1 = Array.isArray(w.scroll1) && w.scroll1.length >= 2 ? w.scroll1 : [0.032, 0.022];
  const s2 = Array.isArray(w.scroll2) && w.scroll2.length >= 2 ? w.scroll2 : [-0.024, 0.029];
  const bs = Array.isArray(w.bumpScale) && w.bumpScale.length >= 2 ? w.bumpScale : [1, 1];
  const frames = Math.max(1, WATER_DUDV.frames || 1);

  if (!uSceneColor.value) uSceneColor.value = getDummy2DTex();
  if (!uMirrorMap.value) uMirrorMap.value = getDummy2DTex();
  if (!uEnvMap.value) uEnvMap.value = getDummyCubeTex();

  const mat = new THREE.ShaderMaterial({
    name: src.name || 'water_v2',
    vertexShader: WATER_V2_VERT,
    fragmentShader: WATER_V2_FRAG,
    side: src.side,
    transparent: false,
    depthTest: true,
    depthWrite: true,
    uniforms: {
      uTime,
      uScreenSize,
      uCamPos,
      uRealtimeOn,
      uSceneColor,
      uMirrorMap,
      uMirrorMatrix,
      uHasMirror,
      uMirrorPlaneY,
      uEnvMap,
      uHasEnvMap,
      uDudvMap: { value: getDudvTexture() },
      uFrameInv: { value: 1 / frames },
      uFogColor: { value: srgbColor(fogArr) },
      uRefractTint: { value: srgbColor(refrArr) },
      uReflectTint: { value: srgbColor(reflArr) },
      uRefractAmt: { value: Math.max(0.15, Math.min(2.0, num(w.refractAmount, 0.65))) },
      uReflectAmt: { value: Math.max(0.15, Math.min(2.0, num(w.reflectAmount, 0.65))) },
      uScroll1: { value: new THREE.Vector2(s1[0], s1[1]) },
      uScroll2: { value: new THREE.Vector2(s2[0], s2[1]) },
      uBumpScale: { value: new THREE.Vector2(Math.max(0.1, bs[0]), Math.max(0.1, bs[1])) },
      uRippleScale: { value: 1 / 64 },
      uDepthScale: { value: Math.max(96, num(w.fogEnd, 360)) },
      uIsBeneath: { value: isBeneath ? 1 : 0 },
      uIsSkybox: { value: isSkybox ? 1 : 0 },
    },
  });

  // Three.js ShaderMaterial 构造器会深拷贝 uniforms，必须重新挂回全局共享 uniform 引用
  mat.uniforms.uTime = uTime;
  mat.uniforms.uScreenSize = uScreenSize;
  mat.uniforms.uCamPos = uCamPos;
  mat.uniforms.uRealtimeOn = uRealtimeOn;
  mat.uniforms.uSceneColor = uSceneColor;
  mat.uniforms.uMirrorMap = uMirrorMap;
  mat.uniforms.uMirrorMatrix = uMirrorMatrix;
  mat.uniforms.uHasMirror = uHasMirror;
  mat.uniforms.uMirrorPlaneY = uMirrorPlaneY;
  mat.uniforms.uEnvMap = uEnvMap;
  mat.uniforms.uHasEnvMap = uHasEnvMap;

  mat.userData = { ...(src.userData ?? {}), vbsp_water: w, vbspWaterV2: true };
  (mat as unknown as { __vbspWaterInject?: boolean }).__vbspWaterInject = true;
  waterMaterials.add(mat);
  return mat;
}

/** 加载期一次性转化：烘焙水深顶点属性、替换独立 ShaderMaterial、将主世界水面切到 WATER_LAYER。 */
export function applyWaterV2(root: THREE.Object3D, opts?: { registerPlanes?: boolean }): number {
  const registerPlanes = opts?.registerPlanes !== false;
  const candidates: Array<{ mesh: THREE.Mesh; mats: THREE.Material[]; height: number }> = [];
  const allPlaneHeights: number[] = [];

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (!mats.some((m) => readWater(m) !== null)) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
    mesh.updateMatrixWorld();
    _tmpBox.copy(mesh.geometry.boundingBox!).applyMatrix4(mesh.matrixWorld);
    const height = (_tmpBox.min.y + _tmpBox.max.y) * 0.5;
    allPlaneHeights.push(height);
    candidates.push({ mesh, mats, height });
  });

  if (candidates.length === 0) return 0;

  const uniqueHeights: number[] = [];
  for (const h of allPlaneHeights) {
    if (!uniqueHeights.some((u) => Math.abs(u - h) < 2)) uniqueHeights.push(h);
  }

  const matMap = new Map<THREE.Material, THREE.ShaderMaterial>();
  let converted = 0;

  for (const item of candidates) {
    const { mesh, mats, height } = item;
    let firstWater: WaterExtras | null = null;
    let isBeneath = false;

    const nextMats = mats.map((m) => {
      const w = readWater(m);
      if (!w) return m;
      if (!firstWater) firstWater = w;
      const beneath = /beneath/i.test(m.name) || w.aboveWater === false;
      if (beneath) isBeneath = true;
      let v2 = matMap.get(m);
      if (!v2) {
        v2 = createWaterV2Material(m, w, beneath, !registerPlanes);
        matMap.set(m, v2);
        converted++;
      }
      return v2;
    });

    const wMeta = firstWater as WaterExtras | null;
    const fallbackDepth = Math.max(
      24,
      num(wMeta?.waterThickness, 0) > 4
        ? num(wMeta?.waterThickness, 160)
        : num(wMeta?.waterDepth, 108),
    );
    bakeVertexWaterDepth(mesh.geometry, mesh, fallbackDepth, uniqueHeights);

    mesh.material = Array.isArray(mesh.material) ? nextMats : nextMats[0];

    if (registerPlanes) {
      mesh.layers.set(WATER_LAYER);
      const worldBox = mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
      const center = worldBox.getCenter(new THREE.Vector3());
      const primaryV2 = nextMats.find((m): m is THREE.ShaderMaterial => m instanceof THREE.ShaderMaterial)!;
      waterEntries.push({
        mesh,
        box: worldBox,
        center,
        height,
        beneath: isBeneath,
        material: primaryV2,
      });
    }
  }

  return converted;
}

/**
 * 载图期水体预热：提前完成 Water V2 着色器编译、DUDV 上传、`FramebufferTexture` 显存分配与
 * `mirrorRT` FBO 创建/首渲，消除首次进入大水域 PVS 时的 200ms 级同步卡顿。
 */
export function prewarmWaterV2(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void {
  if (waterEntries.length === 0) return;
  const envSrc =
    scene.environment instanceof THREE.CubeTexture
      ? scene.environment
      : scene.background instanceof THREE.CubeTexture
        ? scene.background
        : null;

  if (typeof renderer.copyFramebufferToTexture === 'function') {
    const tex = ensureSceneColorTexture(renderer);
    renderer.copyFramebufferToTexture(tex, _copyOrigin);
  }

  const firstPlane = waterEntries.find((e) => !e.beneath) ?? waterEntries[0];
  if (
    firstPlane &&
    typeof renderer.setRenderTarget === 'function' &&
    typeof renderer.getRenderTarget === 'function'
  ) {
    renderDominantPlanarMirror(renderer, scene, camera, firstPlane.height, envSrc);
  }

  // 显式在 WATER_LAYER 上编译/首渲一次水体程序，避免首次看到水面时触发 ANGLE/D3D11 着色器编译卡顿
  const prevMask = camera.layers.mask;
  const prevAutoClear = renderer.autoClear;
  const prevBg = scene.background;
  try {
    camera.layers.set(WATER_LAYER);
    renderer.autoClear = false;
    scene.background = null;
    if (typeof renderer.compile === 'function') {
      renderer.compile(scene, camera);
    }
    renderer.render(scene, camera);
  } finally {
    scene.background = prevBg;
    renderer.autoClear = prevAutoClear;
    camera.layers.mask = prevMask;
  }
}

/** 推进水面动画时钟（每帧极轻更新）。 */
export function advanceWaterV2Animation(): void {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (lastAnimAt > 0) {
    const dt = Math.min(0.1, Math.max(0, (now - lastAnimAt) / 1000));
    uTime.value += dt;
  }
  lastAnimAt = now;
}

/** 找出视野内可见水面，并挑出距离相机最近的上方水层作为本帧唯一平面反射目标。 */
function findVisibleWater(camera: THREE.Camera): { anyVisible: boolean; dominantHeight: number | null } {
  if (waterEntries.length === 0) return { anyVisible: false, dominantHeight: null };
  _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _frustum.setFromProjectionMatrix(_projScreen);
  const camY = camera.position.y;
  let anyVisible = false;
  let bestHeight: number | null = null;
  let bestDistSq = Infinity;

  for (let i = 0; i < waterEntries.length; i++) {
    const e = waterEntries[i];
    if (e.beneath) {
      const show = camY < e.height - 0.5;
      e.mesh.visible = show;
      if (!show) continue;
    }
    if (e.mesh.visible && _frustum.intersectsBox(e.box)) {
      anyVisible = true;
      if (!e.beneath && camY > e.height - 1) {
        const dSq = camera.position.distanceToSquared(e.center);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestHeight = e.height;
        }
      }
    }
  }
  return { anyVisible, dominantHeight: bestHeight };
}

/** 判断当前相机视锥内是否有可见水面。 */
export function hasVisibleWaterV2(camera: THREE.Camera): boolean {
  return findVisibleWater(camera).anyVisible;
}

/**
 * Opaque-First 水体叠画阶段：紧接在主不透明通道之后调用。
 * 1) 1 次显存内 `copyFramebufferToTexture` 获取本帧实时水底折射；
 * 2) 仅对最近可见主水层渲染 1 趟 `384²` 斜裁剪平面反射 RT（0 延迟、0 丢弃）；
 * 3) 仅画 `WATER_LAYER` 的水面网格。
 */
export function renderWaterV2Overlay(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  envCube?: THREE.CubeTexture | null,
): void {
  if (waterEntries.length === 0) return;
  const { anyVisible, dominantHeight } = findVisibleWater(camera);
  if (!anyVisible) return;

  advanceWaterV2Animation();
  const realtime = !optimizeFlag('skipWaterRt');
  uRealtimeOn.value = realtime ? 1 : 0;
  uCamPos.value.copy(camera.position);

  const envSrc =
    envCube instanceof THREE.CubeTexture
      ? envCube
      : scene.environment instanceof THREE.CubeTexture
        ? scene.environment
        : scene.background instanceof THREE.CubeTexture
          ? scene.background
          : null;
  if (envSrc) {
    uEnvMap.value = envSrc;
    uHasEnvMap.value = 1;
  } else {
    uEnvMap.value = getDummyCubeTex();
    uHasEnvMap.value = 0;
  }

  // 1) 先在当前主通道绑定的帧缓冲上拷贝实时不透明水底颜色
  if (realtime && typeof renderer.copyFramebufferToTexture === 'function') {
    const tex = ensureSceneColorTexture(renderer);
    renderer.copyFramebufferToTexture(tex, _copyOrigin);
  }

  // 2) 对最近可见主水层执行单趟 384² 斜裁剪平面镜像 RT
  uHasMirror.value = 0;
  if (
    realtime &&
    dominantHeight !== null &&
    typeof renderer.setRenderTarget === 'function' &&
    typeof renderer.getRenderTarget === 'function'
  ) {
    renderDominantPlanarMirror(renderer, scene, camera, dominantHeight, envSrc);
  }

  // 3) 叠画 WATER_LAYER 水面网格
  const prevMask = camera.layers.mask;
  const prevAutoClear = renderer.autoClear;
  const prevBg = scene.background;
  camera.layers.set(WATER_LAYER);
  renderer.autoClear = false;
  scene.background = null;
  renderer.render(scene, camera);
  scene.background = prevBg;
  renderer.autoClear = prevAutoClear;
  camera.layers.mask = prevMask;
}

/** 换图/卸载：清空登记并释放帧缓冲与平面镜像 RT。 */
export function resetWaterV2(): void {
  waterEntries.length = 0;
  waterMaterials.clear();
  sceneColorTex?.dispose();
  sceneColorTex = null;
  sceneColorW = 0;
  sceneColorH = 0;
  mirrorRT?.dispose();
  mirrorRT = null;
  uSceneColor.value = dummy2DTex;
  uMirrorMap.value = dummy2DTex;
  uHasMirror.value = 0;
  uEnvMap.value = dummyCubeTex;
  uHasEnvMap.value = 0;
  lastAnimAt = 0;
}

export function waterV2Stats(): { count: number; meshes: number; realtime: boolean } {
  return {
    count: waterMaterials.size,
    meshes: waterEntries.length,
    realtime: !optimizeFlag('skipWaterRt'),
  };
}
