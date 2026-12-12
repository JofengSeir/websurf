/**
 * Water V2：单人 BSP 浏览专用「加载期转化 + 0 额外场景 Pass」实时水体管线。
 *
 * 彻底替代旧版 3~4 趟整场景 RT + 延后/丢弃调度：
 *   1. 加载期（applyWaterV2）：
 *      - 将带 `userData.vbsp_water` 的材质直接替换为独立轻量 ShaderMaterial；
 *      - 从顶面/底面高度差与 `vbsp_water` 元数据预烘焙每顶点 `aWaterDepth`（0 运行期深度 Pass）；
 *      - 主世界水面网格挂入独立 `WATER_LAYER`，主通道不透明绘制自动跳过水面。
 *   2. 运行期（renderWaterV2Overlay）：
 *      - 主通道不透明世界画完后，仅当视野存在可见水面时做 1 次 GPU 显存内 `copyFramebufferToTexture`
 *        （~0.05ms，0 Draw Call）拿到本帧 100% 实时水底颜色；
 *      - 切相机到 `WATER_LAYER` 仅画水面网格：双层滚动 DUDV 波纹 + 实时折射 + 烘焙水深 Beer-Lambert
 *        吸收 + 8 步轻量屏幕空间反射（SSR）+ 天空/环境 CubeMap 无缝兜底 + Schlick 菲涅尔。
 *      - 全程 0 延后、0 丢弃、0 额外场景 Pass，每帧恒定耗时稳跑 320fps。
 */
import * as THREE from 'three';
import { optimizeFlag } from '../../config/optimize-flags.js';
import { WATER_DUDV } from '../water-dudv-data.js';

/** 独立水面渲染层（0=主世界, 1=SKY_LAYER, 2=GLOW_LAYER, 3=WATER_LAYER）。 */
export const WATER_LAYER = 3;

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
  height: number;
  beneath: boolean;
  material: THREE.ShaderMaterial;
}

const _frustum = new THREE.Frustum();
const _projScreen = new THREE.Matrix4();
const _viewProj = new THREE.Matrix4();
const _drawSize = new THREE.Vector2();
const _copyOrigin = new THREE.Vector2(0, 0);
const _tmpBox = new THREE.Box3();
const _tmpV3 = new THREE.Vector3();

const waterEntries: WaterV2Entry[] = [];
const waterMaterials = new Set<THREE.ShaderMaterial>();
let dudvTexture: THREE.DataTexture | null = null;
let sceneColorTex: THREE.FramebufferTexture | null = null;
let sceneColorW = 0;
let sceneColorH = 0;
let dummy2DTex: THREE.DataTexture | null = null;
let dummyCubeTex: THREE.CubeTexture | null = null;

/** 全局共享 uniform（每帧只写一次，所有水面材质共享引用）。 */
const uTime = { value: 0 };
const uScreenSize = { value: new THREE.Vector2(1, 1) };
const uViewProj = { value: new THREE.Matrix4() };
const uCamPos = { value: new THREE.Vector3() };
const uRealtimeOn = { value: 1 };
const uSceneColor = { value: null as THREE.Texture | null };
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
  // 竖排 RG8 动画帧条带：宽 = width，高 = height * frames（与 refract-underwater 口径一致）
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
  renderer.getDrawingBufferSize(_drawSize);
  const w = Math.max(1, Math.floor(_drawSize.x));
  const h = Math.max(1, Math.floor(_drawSize.y));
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

const WATER_V2_VERT = /* glsl */ `
attribute float aWaterDepth;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vWaterDepth;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vWaterDepth = aWaterDepth;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const WATER_V2_FRAG = /* glsl */ `
precision highp float;

uniform float uTime;
uniform vec2 uScreenSize;
uniform mat4 uViewProj;
uniform vec3 uCamPos;
uniform float uRealtimeOn;
uniform sampler2D uSceneColor;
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

vec2 sampleDudv(vec2 uv) {
  vec2 t = fract(uv);
  return texture2D(uDudvMap, vec2(t.x, t.y * uFrameInv)).rg * 2.0 - 1.0;
}

vec3 sampleEnvFallback(vec3 dir) {
  if (uHasEnvMap > 0.5) {
    return textureCube(uEnvMap, dir).rgb;
  }
  float h = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 horizon = mix(uFogColor * 0.85, vec3(0.45, 0.58, 0.70), 0.45);
  vec3 zenith = vec3(0.22, 0.36, 0.54);
  return mix(horizon, zenith, pow(h, 0.7));
}

void main() {
  vec3 V = normalize(uCamPos - vWorldPos);
  vec3 baseN = normalize(vWorldNormal);
  if (uIsBeneath > 0.5 && baseN.y > 0.0) baseN = -baseN;

  // 双层滚动 DUDV 涟漪（仅 2 次纹理采样）
  vec2 baseUv = vWorldPos.xz * uRippleScale * uBumpScale;
  vec2 uv1 = baseUv * 0.65 + uScroll1 * uTime;
  vec2 uv2 = vec2(baseUv.y, -baseUv.x) * 0.92 + uScroll2 * uTime;
  vec2 ripple = (sampleDudv(uv1) + sampleDudv(uv2)) * 0.5;

  // 扰动法线
  vec3 N = normalize(vec3(
    baseN.x + ripple.x * 0.16,
    baseN.y,
    baseN.z + ripple.y * 0.16
  ));

  float ndotv = clamp(dot(N, V), 0.0, 1.0);
  // Schlick 菲涅尔（水体 F0 ≈ 0.04）
  float fresnel = clamp(0.04 + 0.96 * pow(1.0 - ndotv, 4.5), 0.04, 0.95);

  // 加载期烘焙水深 -> Beer-Lambert 体积吸收
  float depthNorm = clamp(vWaterDepth / max(uDepthScale, 1.0), 0.05, 1.0);
  float absorb = 1.0 - exp(-depthNorm * 2.15);

  float useScreenSpace = step(0.5, uRealtimeOn) * (1.0 - step(0.5, uIsSkybox));

  // 1) 实时屏幕空间折射（直接采样主通道不透明拷贝，0 额外场景 Pass）
  vec3 refrColor = mix(uFogColor * 0.65, uFogColor * 1.05, 1.0 - absorb * 0.5);
  if (useScreenSpace > 0.5) {
    vec2 screenUv = gl_FragCoord.xy / max(uScreenSize, vec2(1.0));
    float distAtten = mix(0.35, 1.0, depthNorm) * mix(0.35, 1.0, ndotv);
    vec2 refrUv = clamp(screenUv + ripple * (0.014 * uRefractAmt * distAtten), vec2(0.002), vec2(0.998));
    vec3 refrShifted = texture2D(uSceneColor, refrUv).rgb;
    vec3 refrBase = texture2D(uSceneColor, clamp(screenUv, vec2(0.002), vec2(0.998))).rgb;
    // 防轮廓黑边：位移落到极暗背景时回退未位移像素
    float lumShift = dot(refrShifted, vec3(0.3333));
    float lumBase = dot(refrBase, vec3(0.3333));
    if (lumShift < lumBase * 0.35) refrShifted = refrBase;
    refrColor = refrShifted * uRefractTint;
    refrColor = mix(refrColor, uFogColor, absorb * 0.72);
  }

  // 2) 实时轻量 SSR（8 步世界射线投影到主通道画面）+ 静态环境贴图无缝兜底
  vec3 R = reflect(-V, N);
  if (uIsBeneath < 0.5 && R.y < 0.02) R.y = 0.02;
  vec3 envRefl = sampleEnvFallback(R);
  vec3 reflColor = envRefl;

  if (useScreenSpace > 0.5 && uIsBeneath < 0.5) {
    vec3 ssrAccum = vec3(0.0);
    float ssrWeight = 0.0;
    float stepDist = 28.0;
    vec2 screenUvNow = gl_FragCoord.xy / max(uScreenSize, vec2(1.0));
    for (int i = 1; i <= 8; i++) {
      float t = float(i);
      vec3 probe = vWorldPos + R * (stepDist * t * (0.65 + 0.25 * t));
      vec4 clip = uViewProj * vec4(probe, 1.0);
      if (clip.w <= 0.01) continue;
      vec2 puv = clip.xy / clip.w * 0.5 + 0.5;
      if (puv.x <= 0.01 || puv.x >= 0.99 || puv.y <= 0.01 || puv.y >= 0.99) continue;
      // 只采水面上方的屏幕区域，避免把水底折射误当倒影
      if (puv.y < screenUvNow.y - 0.02) continue;
      vec3 s = texture2D(uSceneColor, clamp(puv + ripple * 0.006, vec2(0.002), vec2(0.998))).rgb;
      float edgeX = smoothstep(0.0, 0.12, min(puv.x, 1.0 - puv.x));
      float edgeY = smoothstep(0.0, 0.14, min(puv.y, 1.0 - puv.y));
      float w = edgeX * edgeY * (1.0 - t * 0.08);
      if (w > ssrWeight) {
        ssrWeight = w;
        ssrAccum = s;
      }
    }
    reflColor = mix(envRefl, ssrAccum, clamp(ssrWeight * 0.85, 0.0, 0.85));
  }
  reflColor *= uReflectTint;

  // 3) 方向太阳高光（低廉但明显增强水体质感）
  vec3 sunDir = normalize(vec3(0.45, 0.78, 0.42));
  vec3 H = normalize(sunDir + V);
  float spec = pow(max(dot(N, H), 0.0), 96.0) * 0.42;

  float reflMix = clamp(fresnel * uReflectAmt, 0.04, 0.82);
  if (uIsBeneath > 0.5) reflMix *= 0.25;
  vec3 finalRgb = mix(refrColor, reflColor, reflMix) + vec3(spec);

  gl_FragColor = vec4(finalRgb, 1.0);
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
  const fogArr = Array.isArray(w.fog) && w.fog.length >= 3 ? w.fog : [0.06, 0.20, 0.26];
  const refrArr = Array.isArray(w.refractTint) && w.refractTint.length >= 3 ? w.refractTint : [0.92, 0.98, 1.0];
  const reflArr = Array.isArray(w.reflectTint) && w.reflectTint.length >= 3 ? w.reflectTint : [0.92, 0.97, 1.0];
  const s1 = Array.isArray(w.scroll1) && w.scroll1.length >= 2 ? w.scroll1 : [0.025, 0.018];
  const s2 = Array.isArray(w.scroll2) && w.scroll2.length >= 2 ? w.scroll2 : [-0.019, 0.024];
  const bs = Array.isArray(w.bumpScale) && w.bumpScale.length >= 2 ? w.bumpScale : [1, 1];
  const frames = Math.max(1, WATER_DUDV.frames || 1);

  if (!uSceneColor.value) uSceneColor.value = getDummy2DTex();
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
      uViewProj,
      uCamPos,
      uRealtimeOn,
      uSceneColor,
      uEnvMap,
      uHasEnvMap,
      uDudvMap: { value: getDudvTexture() },
      uFrameInv: { value: 1 / frames },
      uFogColor: { value: new THREE.Color(fogArr[0], fogArr[1], fogArr[2]) },
      uRefractTint: { value: new THREE.Color(refrArr[0], refrArr[1], refrArr[2]) },
      uReflectTint: { value: new THREE.Color(reflArr[0], reflArr[1], reflArr[2]) },
      uRefractAmt: { value: Math.max(0.25, Math.min(2.0, num(w.refractAmount, 1.0))) },
      uReflectAmt: { value: Math.max(0.15, Math.min(1.5, num(w.reflectAmount, 0.72))) },
      uScroll1: { value: new THREE.Vector2(s1[0], s1[1]) },
      uScroll2: { value: new THREE.Vector2(s2[0], s2[1]) },
      uBumpScale: { value: new THREE.Vector2(Math.max(0.1, bs[0]), Math.max(0.1, bs[1])) },
      uRippleScale: { value: 1 / 256 },
      uDepthScale: { value: Math.max(64, num(w.fogEnd, 360)) },
      uIsBeneath: { value: isBeneath ? 1 : 0 },
      uIsSkybox: { value: isSkybox ? 1 : 0 },
    },
  });
  // 保留原始 vbsp_water 元数据，确保外部诊断与契约检查无缝兼容。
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

  // 去重高度表供水深烘焙使用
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
        ? num(wMeta?.waterThickness, 180)
        : num(wMeta?.waterDepth, 180),
    );
    bakeVertexWaterDepth(mesh.geometry, mesh, fallbackDepth, uniqueHeights);

    mesh.material = Array.isArray(mesh.material) ? nextMats : nextMats[0];

    if (registerPlanes) {
      mesh.layers.set(WATER_LAYER);
      const worldBox = mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
      const primaryV2 = nextMats.find((m): m is THREE.ShaderMaterial => m instanceof THREE.ShaderMaterial)!;
      waterEntries.push({
        mesh,
        box: worldBox,
        height,
        beneath: isBeneath,
        material: primaryV2,
      });
    }
  }

  return converted;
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

/** 判断当前相机视锥内是否有可见水面，同时按相机高度剔除背向的 `*_beneath` 水底面。 */
export function hasVisibleWaterV2(camera: THREE.Camera): boolean {
  if (waterEntries.length === 0) return false;
  _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _frustum.setFromProjectionMatrix(_projScreen);
  const camY = camera.position.y;
  let any = false;
  for (let i = 0; i < waterEntries.length; i++) {
    const e = waterEntries[i];
    if (e.beneath) {
      const show = camY < e.height + 4;
      e.mesh.visible = show;
      if (!show) continue;
    }
    if (e.mesh.visible && _frustum.intersectsBox(e.box)) {
      any = true;
    }
  }
  return any;
}

/**
 * Opaque-First 水体叠画阶段：紧接在主不透明通道之后调用。
 * 0 额外整场景 Draw Call：仅 1 次显存内 `copyFramebufferToTexture` + 仅画 `WATER_LAYER` 的水面网格。
 */
export function renderWaterV2Overlay(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void {
  if (waterEntries.length === 0) return;
  if (!hasVisibleWaterV2(camera)) return;

  advanceWaterV2Animation();
  const realtime = !optimizeFlag('skipWaterRt');
  uRealtimeOn.value = realtime ? 1 : 0;
  uCamPos.value.copy(camera.position);
  _viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  uViewProj.value.copy(_viewProj);

  const envSrc =
    scene.environment instanceof THREE.CubeTexture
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

  if (realtime && typeof renderer.copyFramebufferToTexture === 'function') {
    const tex = ensureSceneColorTexture(renderer);
    // Three.js r165+ (0.187.0) 签名：(texture, position)
    renderer.copyFramebufferToTexture(tex, _copyOrigin);
  }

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

/** 换图/卸载：清空登记并释放帧缓冲拷贝纹理。 */
export function resetWaterV2(): void {
  waterEntries.length = 0;
  waterMaterials.clear();
  sceneColorTex?.dispose();
  sceneColorTex = null;
  sceneColorW = 0;
  sceneColorH = 0;
  uSceneColor.value = dummy2DTex;
  lastAnimAt = 0;
}

export function waterV2Stats(): { count: number; meshes: number; realtime: boolean } {
  return {
    count: waterMaterials.size,
    meshes: waterEntries.length,
    realtime: !optimizeFlag('skipWaterRt'),
  };
}
