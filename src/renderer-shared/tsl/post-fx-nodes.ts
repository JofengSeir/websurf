/**
 * 全屏后处理 Pass 的 TSL 材质工厂集合。
 * 覆盖 `ScreenOverlayFx`、`BloomPostFx` 与 `CinematicPostFx`（含 32³ `color_correction` 3D LUT）。
 */
import * as THREE from 'three';
import { MeshBasicNodeMaterial, type Node } from 'three/webgpu';
import {
  Fn,
  Loop,
  abs,
  clamp,
  cos,
  cross,
  dot,
  exp,
  float,
  floor,
  fract,
  int,
  length,
  max,
  min,
  mix,
  normalize,
  pow,
  screenUV,
  sin,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

type FNode = Node<'float'>;
type V2Node = Node<'vec2'>;

function makeDummy2d(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
}

function makeFullscreenMaterial(): MeshBasicNodeMaterial {
  return new MeshBasicNodeMaterial({
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function ign(p: V2Node): FNode {
  return fract(float(52.9829189).mul(fract(dot(p, vec2(0.06711056, 0.00583715)))));
}

/** 1. VScript 径向色差覆盖层（`ScreenOverlayFx`）。 */
export function createChromaOverlayNodeMaterial() {
  const tDiffuse = texture(makeDummy2d());
  const uCenter = uniform(new THREE.Vector2(0.5, 0.5));
  const uStrength = uniform(0.012);
  const uExponent = uniform(3.0);

  const vUv = screenUV;
  const delta = vUv.sub(uCenter);
  const dist = length(delta);
  const dir = dist.greaterThan(1e-5).select(delta.div(max(dist, 1e-5)), vec2(0.0));
  const offset = pow(dist, uExponent).mul(uStrength);
  const r = tDiffuse.sample(clamp(vUv.add(dir.mul(offset)), vec2(0.0), vec2(1.0))).r;
  const g = tDiffuse.sample(vUv).g;
  const b = tDiffuse.sample(clamp(vUv.sub(dir.mul(offset)), vec2(0.0), vec2(1.0))).b;

  const material = makeFullscreenMaterial();
  material.colorNode = vec3(r, g, b);
  return { material, tDiffuse, uCenter, uStrength, uExponent };
}

/** 2. Bloom 亮部提取（`BloomPostFx` / `CinematicPostFx`）。 */
export function createBloomExtractNodeMaterial() {
  const tInput = texture(makeDummy2d());
  const uThreshold = uniform(0.85);
  const uSoftKnee = uniform(0.45);
  const col = tInput.sample(screenUV).rgb;
  const luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  const contrib = smoothstep(uThreshold.sub(uSoftKnee), uThreshold.add(uSoftKnee), luma);
  const material = makeFullscreenMaterial();
  material.colorNode = col.mul(contrib);
  return { material, tInput, uThreshold, uSoftKnee };
}

/** 3. Bloom 可分离高斯模糊（`BloomPostFx` / `CinematicPostFx`）。 */
export function createBloomBlurNodeMaterial() {
  const tInput = texture(makeDummy2d());
  const uDir = uniform(new THREE.Vector2(1 / 512, 0));
  const vUv = screenUV;
  const c0 = tInput.sample(vUv).rgb.mul(0.227027);
  const c1 = tInput.sample(clamp(vUv.add(uDir.mul(1.384615)), vec2(0.0), vec2(1.0))).rgb
    .add(tInput.sample(clamp(vUv.sub(uDir.mul(1.384615)), vec2(0.0), vec2(1.0))).rgb)
    .mul(0.316216);
  const c2 = tInput.sample(clamp(vUv.add(uDir.mul(3.230769)), vec2(0.0), vec2(1.0))).rgb
    .add(tInput.sample(clamp(vUv.sub(uDir.mul(3.230769)), vec2(0.0), vec2(1.0))).rgb)
    .mul(0.07027);
  const material = makeFullscreenMaterial();
  material.colorNode = c0.add(c1).add(c2);
  return { material, tInput, uDir };
}

/** 4. Bloom 叠加合成（`BloomPostFx`）。 */
export function createBloomCompositeNodeMaterial() {
  const tBloom = texture(makeDummy2d());
  const uStrength = uniform(0.45);
  const col = tBloom.sample(screenUV).rgb.mul(uStrength);
  const material = makeFullscreenMaterial();
  material.transparent = true;
  material.blending = THREE.AdditiveBlending;
  material.colorNode = col;
  material.opacityNode = float(1.0);
  return { material, tBloom, uStrength };
}

/** 4b. Bloom 两级叠加合成（`BloomPostFx.overlay`：near + far 线性→显示空间加法叠合）。 */
export function createBloomOverlayNodeMaterial() {
  const tBloomNear = texture(makeDummy2d());
  const tBloomFar = texture(makeDummy2d());
  const uNearWeight = uniform(0.55);
  const uFarWeight = uniform(0.45);
  const uStrength = uniform(0.3);
  const vUv = screenUV;
  const bloom = tBloomNear.sample(vUv).rgb.mul(uNearWeight)
    .add(tBloomFar.sample(vUv).rgb.mul(uFarWeight));
  const clamped = clamp(bloom, vec3(0.0), vec3(1.0));
  const material = makeFullscreenMaterial();
  material.transparent = true;
  material.blending = THREE.AdditiveBlending;
  material.colorNode = pow(clamped, vec3(1.0 / 2.2)).mul(uStrength);
  material.opacityNode = float(1.0);
  return { material, tBloomNear, tBloomFar, uNearWeight, uFarWeight, uStrength };
}

/** 5. 半分辨率 SSAO 接触阴影（`CinematicPostFx`）。 */
export function createSsaoNodeMaterial() {
  const tDepth = texture(makeDummy2d());
  const uInvRes = uniform(new THREE.Vector2(1 / 640, 1 / 360));
  const uNear = uniform(0.5);
  const uFar = uniform(16000.0);
  const uTanHalfFov = uniform(new THREE.Vector2(1.0, 0.5625));
  const uRadius = uniform(28.0);

  const linearDepth = (d: FNode): FNode => {
    const z = d.mul(2.0).sub(1.0);
    return uNear.mul(uFar).mul(2.0).div(max(1e-4, uFar.add(uNear).sub(z.mul(uFar.sub(uNear)))));
  };
  const viewPosAt = (p: V2Node, linZ: FNode) => {
    const ndc = vec2(p.x.mul(2.0).sub(1.0), float(1.0).sub(p.y).mul(2.0).sub(1.0));
    return vec3(ndc.mul(uTanHalfFov).mul(linZ), linZ.negate());
  };

  const evalSsao = Fn(() => {
    const vUv = screenUV;
    const rawD = tDepth.sample(vUv).r;
    const z = linearDepth(rawD);
    const P = viewPosAt(vUv, z);
    const dx = vec2(uInvRes.x, 0.0);
    const dy = vec2(0.0, uInvRes.y);
    const zR = linearDepth(tDepth.sample(vUv.add(dx)).r);
    const zL = linearDepth(tDepth.sample(vUv.sub(dx)).r);
    const zU = linearDepth(tDepth.sample(vUv.add(dy)).r);
    const zD = linearDepth(tDepth.sample(vUv.sub(dy)).r);
    const dPdx = abs(zR.sub(z)).lessThan(abs(z.sub(zL))).select(
      viewPosAt(vUv.add(dx), zR).sub(P),
      P.sub(viewPosAt(vUv.sub(dx), zL)),
    );
    const dPdy = abs(zU.sub(z)).lessThan(abs(z.sub(zD))).select(
      viewPosAt(vUv.add(dy), zU).sub(P),
      P.sub(viewPosAt(vUv.sub(dy), zD)),
    );
    const N = normalize(cross(dPdx, dPdy));
    const baseAng = ign(vUv.div(max(uInvRes, vec2(1e-5)))).mul(6.2831853);
    const screenRadius = clamp(
      vec2(uRadius.div(max(24.0, z))).div(max(uTanHalfFov, vec2(1e-4))).mul(0.5),
      uInvRes.mul(2.0),
      vec2(0.048),
    );

    const occ = float(0.0).toVar();
    Loop({ start: int(0), end: int(8), type: 'int' }, ({ i }) => {
      const fi = float(i).add(0.5).div(8.0);
      const ang = baseAng.add(float(i).mul(2.3999632));
      const off = vec2(cos(ang), sin(ang)).mul(screenRadius.mul(float(0.28).add(fi.mul(0.72))));
      const suv = clamp(vUv.add(off), vec2(0.002), vec2(0.998));
      const sd = tDepth.sample(suv).r;
      const sz = linearDepth(sd);
      const V = viewPosAt(suv, sz).sub(P);
      const dist = length(V);
      const valid = sd.lessThan(0.9992).and(dist.greaterThan(1e-3)).and(dist.lessThan(uRadius.mul(1.9)));
      const ndv = dot(N, V.div(max(dist, 1e-4)));
      const falloff = float(1.0).sub(smoothstep(uRadius.mul(0.45), uRadius.mul(1.9), dist));
      occ.addAssign(valid.select(max(0.0, ndv.sub(0.22)).mul(falloff), float(0.0)));
    });

    const distFade = float(1.0).sub(smoothstep(1100.0, 2400.0, z));
    const isSky = rawD.greaterThanEqual(0.9992).or(z.greaterThan(2400.0));
    const ao = isSky.select(float(1.0), clamp(float(1.0).sub(occ.div(8.0).mul(1.85).mul(distFade)), 0.3, 1.0));
    const normZ = clamp(z.div(2400.0), 0.0, 1.0);
    return vec3(ao, normZ, 0.0);
  });

  const material = makeFullscreenMaterial();
  material.colorNode = evalSsao();
  return { material, tDepth, uInvRes, uNear, uFar, uTanHalfFov, uRadius };
}

/** 6. 深度边缘保持双边 AO 模糊。 */
export function createBilateralAoNodeMaterial() {
  const tAo = texture(makeDummy2d());
  const uDir = uniform(new THREE.Vector2(1 / 640, 0));
  const vUv = screenUV;
  const center = tAo.sample(vUv).rg;
  const cz = center.g.mul(2400.0);
  const depthTol = max(10.0, cz.mul(0.05));
  let sum: FNode = center.r.mul(0.28);
  let wSum: FNode = float(0.28);
  const weights = [0.2, 0.12, 0.05, 0.02];
  for (let i = 1; i <= 4; i++) {
    const off = uDir.mul(float(i));
    const s1 = tAo.sample(clamp(vUv.add(off), vec2(0.0), vec2(1.0))).rg;
    const s2 = tAo.sample(clamp(vUv.sub(off), vec2(0.0), vec2(1.0))).rg;
    const w1 = float(weights[i - 1]).mul(exp(abs(s1.g.mul(2400.0).sub(cz)).negate().div(depthTol)));
    const w2 = float(weights[i - 1]).mul(exp(abs(s2.g.mul(2400.0).sub(cz)).negate().div(depthTol)));
    sum = sum.add(s1.r.mul(w1).add(s2.r.mul(w2)));
    wSum = wSum.add(w1.add(w2));
  }
  const material = makeFullscreenMaterial();
  material.colorNode = vec3(sum.div(max(1e-4, wSum)), center.g, 0.0);
  return { material, tAo, uDir };
}

/** 7. 屏幕空间太阳丁达尔光柱（Crepuscular God-Rays）。 */
export function createGodRaysNodeMaterial() {
  const tScene = texture(makeDummy2d());
  const tDepth = texture(makeDummy2d());
  const tExposure = texture(makeDummy2d());
  const uExposureEnabled = uniform(0.0);
  const uSunScreenPos = uniform(new THREE.Vector2(0.5, 0.5));
  const uSunColor = uniform(new THREE.Vector3(1.0, 0.94, 0.84));
  const uSunVisibility = uniform(0.0);
  const uDensity = uniform(0.92);
  const uDecay = uniform(0.955);
  const uWeight = uniform(0.065);

  const evalGodRays = Fn(() => {
    const vUv = screenUV;
    const expVal = mix(float(1.0), tExposure.sample(vec2(0.5, 0.5)).r, uExposureEnabled);
    const deltaUv = vUv.sub(uSunScreenPos).mul(uDensity.div(16.0));
    const jitter = ign(vUv.mul(1024.0));
    const curUv = vUv.sub(deltaUv.mul(jitter)).toVar();
    const illum = float(1.0).toVar();
    const accum = vec3(0.0).toVar();
    Loop({ start: int(0), end: int(16), type: 'int' }, () => {
      curUv.subAssign(deltaUv);
      const suv = clamp(curUv, vec2(0.0), vec2(1.0));
      const isSky = smoothstep(0.995, 0.9992, tDepth.sample(suv).r);
      const skyCol = tScene.sample(suv).rgb;
      accum.addAssign(skyCol.mul(isSky).mul(illum).mul(uWeight));
      illum.mulAssign(uDecay);
    });
    return accum.mul(uSunColor).mul(uSunVisibility).mul(expVal);
  });

  const material = makeFullscreenMaterial();
  material.colorNode = evalGodRays();
  return {
    material,
    tScene,
    tDepth,
    tExposure,
    uExposureEnabled,
    uSunScreenPos,
    uSunColor,
    uSunVisibility,
    uDensity,
    uDecay,
    uWeight,
  };
}

/** 8. 亮度采样（自动曝光测量）。 */
export function createLumaDownsampleNodeMaterial() {
  const tScene = texture(makeDummy2d());
  const col = tScene.sample(screenUV).rgb;
  const luma = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
  const material = makeFullscreenMaterial();
  material.colorNode = vec3(luma, luma, luma);
  return { material, tScene };
}

/** 8b. 自动曝光 2×2 区域均值降采样。 */
export function createExposureDownsampleNodeMaterial() {
  const tSrc = texture(makeDummy2d());
  const uDstRes = uniform(new THREE.Vector2(1, 1));
  const invStep = vec2(0.25).div(max(uDstRes, vec2(1.0)));
  const vUv = screenUV;
  const s0 = tSrc.sample(clamp(vUv.add(vec2(invStep.x.negate(), invStep.y.negate())), vec2(0.0), vec2(1.0))).r;
  const s1 = tSrc.sample(clamp(vUv.add(vec2(invStep.x, invStep.y.negate())), vec2(0.0), vec2(1.0))).r;
  const s2 = tSrc.sample(clamp(vUv.add(vec2(invStep.x.negate(), invStep.y)), vec2(0.0), vec2(1.0))).r;
  const s3 = tSrc.sample(clamp(vUv.add(vec2(invStep.x, invStep.y)), vec2(0.0), vec2(1.0))).r;
  const avg = s0.add(s1).add(s2).add(s3).mul(0.25);
  const material = makeFullscreenMaterial();
  material.colorNode = vec3(avg, avg, avg);
  return { material, tSrc, uDstRes };
}

/** 9. GPU 时序自动曝光自适应。 */
export function createExposureAdaptNodeMaterial() {
  const tAvgLog = texture(makeDummy2d());
  const tPrevExp = texture(makeDummy2d());
  const uKeyValue = uniform(0.18);
  const uMinExp = uniform(0.55);
  const uMaxExp = uniform(2.0);
  const uAlpha = uniform(0.0);
  const uSnap = uniform(1.0);
  const avgLum = max(tAvgLog.sample(vec2(0.5, 0.5)).r, 1e-3);
  const prevExp = tPrevExp.sample(vec2(0.5, 0.5)).r;
  const targetExp = clamp(uKeyValue.div(avgLum), uMinExp, uMaxExp);
  const nextExp = mix(mix(prevExp, targetExp, clamp(uAlpha, 0.0, 1.0)), targetExp, clamp(uSnap, 0.0, 1.0));
  const material = makeFullscreenMaterial();
  material.colorNode = vec4(nextExp, targetExp, avgLum, avgLum);
  return { material, tAvgLog, tPrevExp, uKeyValue, uMinExp, uMaxExp, uAlpha, uSnap };
}

/**
 * 10. 电影级最终合成 Pass（含 32³ `color_correction` 三线性 LUT、
 * SSAO、3 级宽域 HDR 泛光、丁达尔光柱、ACES Filmic 色调映射、暗角、色差与 IGN 防色带抖动）。
 */
export function createCinematicCompositeNodeMaterial() {
  const tScene = texture(makeDummy2d());
  const tDepth = texture(makeDummy2d());
  const tExposure = texture(makeDummy2d());
  const tAo = texture(makeDummy2d());
  const tGodRays = texture(makeDummy2d());
  const tBloom0 = texture(makeDummy2d());
  const tBloom1 = texture(makeDummy2d());
  const tBloom2 = texture(makeDummy2d());
  const tColorCorrection = texture(makeDummy2d());

  const uExposureEnabled = uniform(0.0);
  const uAoStrength = uniform(0.0);
  const uGodRayStrength = uniform(0.45);
  const uBloomStrength = uniform(0.22);
  const uVignetteStrength = uniform(0.0);
  const uChromaStrength = uniform(0.0);
  const uAgxEnabled = uniform(1.0);
  const uColorCorrectionWeight = uniform(0.0);

  const vUv = screenUV;
  const delta = vUv.sub(vec2(0.5));
  const dist = length(delta);
  const dir = dist.greaterThan(1e-5).select(delta.div(max(dist, 1e-5)), vec2(0.0));
  const chromaOff = dir.mul(pow(dist, 2.5).mul(uChromaStrength));
  const sceneCol = vec3(
    tScene.sample(clamp(vUv.add(chromaOff), vec2(0.0), vec2(1.0))).r,
    tScene.sample(vUv).g,
    tScene.sample(clamp(vUv.sub(chromaOff), vec2(0.0), vec2(1.0))).b,
  );

  const ao = mix(float(1.0), tAo.sample(vUv).r, uAoStrength);
  const expVal = mix(float(1.0), tExposure.sample(vec2(0.5, 0.5)).r, uExposureEnabled);
  const bloom = tBloom0.sample(vUv).rgb.mul(0.5)
    .add(tBloom1.sample(vUv).rgb.mul(0.32))
    .add(tBloom2.sample(vUv).rgb.mul(0.18));
  const hdr = sceneCol
    .mul(ao)
    .add(bloom.mul(uBloomStrength))
    .add(tGodRays.sample(vUv).rgb.mul(uGodRayStrength))
    .mul(expVal);

  // ACES Filmic 高光滚降
  const a = hdr.mul(hdr.mul(2.51).add(0.03));
  const b = hdr.mul(hdr.mul(2.43).add(0.59)).add(0.14);
  const aces = clamp(a.div(max(b, vec3(1e-4))), vec3(0.0), vec3(1.0));
  const mapped = mix(clamp(hdr, vec3(0.0), vec3(1.0)), aces, smoothstep(0.49, 0.51, uAgxEnabled));

  // 可选 32³ color_correction 2D 条带 LUT（1024×32：32 个 32×32 切片横排）
  const lutR = mapped.r.mul(31.0 / 32.0).add(0.5 / 32.0);
  const lutG = mapped.g.mul(31.0 / 32.0).add(0.5 / 32.0);
  const lutBF = mapped.b.mul(31.0);
  const lutB0 = floor(lutBF);
  const lutB1 = min(lutB0.add(1.0), 31.0);
  const lutFrac = lutBF.sub(lutB0);
  const lutCol0 = tColorCorrection.sample(vec2(lutB0.add(lutR).div(32.0), lutG)).rgb;
  const lutCol1 = tColorCorrection.sample(vec2(lutB1.add(lutR).div(32.0), lutG)).rgb;
  const lutCol = mix(lutCol0, lutCol1, lutFrac);
  const graded = mix(mapped, lutCol, clamp(uColorCorrectionWeight, 0.0, 1.0));

  // 可选暗角
  const vig = float(1.0).sub(smoothstep(0.38, 0.92, dist).mul(uVignetteStrength));
  const dither = ign(floor(vUv.mul(2048.0))).sub(0.5).div(255.0);
  const finalCol = clamp(graded.mul(vig).add(vec3(dither)), vec3(0.0), vec3(1.0));

  const material = makeFullscreenMaterial();
  material.colorNode = finalCol;
  material.opacityNode = float(1.0);
  return {
    material,
    tScene,
    tDepth,
    tExposure,
    tAo,
    tGodRays,
    tBloom0,
    tBloom1,
    tBloom2,
    tColorCorrection,
    uExposureEnabled,
    uAoStrength,
    uGodRayStrength,
    uBloomStrength,
    uVignetteStrength,
    uChromaStrength,
    uAgxEnabled,
    uColorCorrectionWeight,
  };
}
