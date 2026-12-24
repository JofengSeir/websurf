/**
 * Source `Water` 实时水面 TSL 材质工厂。
 * 忠实迁移 `src/renderer-shared/shader/water/glsl.ts`：三层互质尺度 + 域扭曲 DuDv 波纹、
 * 远距抗平铺、平面镜像反射、折射畸变、线性水深岸线雾与水下视角雾色。
 */
import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  abs,
  cameraPosition,
  clamp,
  cos,
  dot,
  exp,
  float,
  fract,
  length,
  max,
  mix,
  normalWorld,
  normalize,
  positionWorld,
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

export interface WaterNodeOptions {
  dudvTexture: THREE.Texture;
  mirrorTexture?: THREE.Texture | null;
  refractTexture?: THREE.Texture | null;
  depthTexture?: THREE.Texture | null;
  fogColor?: number;
  baseColor?: number;
  scatterColor?: number;
  refractTint?: number;
  rippleScale?: number;
  bumpScale?: readonly [number, number];
  bumpRotate?: number;
  scroll1?: readonly [number, number];
  scroll2?: readonly [number, number];
  frameCount?: number;
  reflStrength?: number;
  distort?: number;
  refractAmount?: number;
  depthRange?: number;
  shoreWidth?: number;
  nearAlpha?: number;
  farAlpha?: number;
  shadeStrength?: number;
}

export interface WaterNodeHandles {
  material: MeshBasicNodeMaterial;
  uniforms: {
    time: { value: number };
    textureMatrix: { value: THREE.Matrix4 };
    reflOn: { value: number };
    refrOn: { value: number };
    depthTexOn: { value: number };
    dudvOn: { value: number };
    frameA: { value: number };
    frameB: { value: number };
    frameMix: { value: number };
    frameOn: { value: number };
    fogMax: { value: number };
  };
  setMirrorTexture(tex: THREE.Texture | null): void;
  setRefractTexture(tex: THREE.Texture | null): void;
  setDepthTexture(tex: THREE.Texture | null): void;
}

export function createWaterNodeMaterial(opts: WaterNodeOptions): WaterNodeHandles {
  const uTime = uniform(0);
  const uTexMat = uniform(new THREE.Matrix4());
  const uReflOn = uniform(opts.mirrorTexture ? 1.0 : 0.0);
  const uRefrOn = uniform(opts.refractTexture ? 1.0 : 0.0);
  const uDepthTexOn = uniform(opts.depthTexture ? 1.0 : 0.0);
  const uDudvOn = uniform(1.0);
  const uFrameA = uniform(0.0);
  const uFrameB = uniform(0.0);
  const uFrameInv = uniform(1.0 / Math.max(1, opts.frameCount ?? 1));
  const uFrameMix = uniform(0.0);
  const uFrameOn = uniform(0.0);
  const uFogMax = uniform(0.75);

  const uFog = uniform(new THREE.Color(opts.fogColor ?? 0x1a3340));
  const uBaseColor = uniform(new THREE.Color(opts.baseColor ?? 0x265466));
  const uScatter = uniform(new THREE.Color(opts.scatterColor ?? 0x3b7b8f));
  const uRefractTint = uniform(new THREE.Color(opts.refractTint ?? 0xd8f0f4));
  const uRippleScale = uniform(opts.rippleScale ?? 0.008);
  const uBumpScale = uniform(new THREE.Vector2(opts.bumpScale?.[0] ?? 1, opts.bumpScale?.[1] ?? 1));
  const uBumpRotate = uniform(opts.bumpRotate ?? 0);
  const uScroll1 = uniform(new THREE.Vector2(opts.scroll1?.[0] ?? 0.02, opts.scroll1?.[1] ?? 0.01));
  const uScroll2 = uniform(new THREE.Vector2(opts.scroll2?.[0] ?? -0.015, opts.scroll2?.[1] ?? 0.02));
  const uReflStrength = uniform(opts.reflStrength ?? 0.72);
  const uDistort = uniform(opts.distort ?? 0.035);
  const uRefractAmt = uniform(opts.refractAmount ?? 0.045);
  const uDepthRange = uniform(opts.depthRange ?? 180.0);
  const uShoreWidth = uniform(opts.shoreWidth ?? 24.0);
  const uNearAlpha = uniform(opts.nearAlpha ?? 0.35);
  const uFarAlpha = uniform(opts.farAlpha ?? 0.92);
  const uShadeStrength = uniform(opts.shadeStrength ?? 0.35);

  const dudvNode = texture(opts.dudvTexture);
  const dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  const mirrorNode = texture(opts.mirrorTexture ?? dummyTex);
  const refrNode = texture(opts.refractTexture ?? dummyTex);
  const depthNode = texture(opts.depthTexture ?? dummyTex);

  // 三层互质尺度 + 域扭曲 DuDv 波纹
  const duv = positionWorld.xz.mul(uRippleScale);
  const frameUv = (p: typeof duv, frame: typeof uFrameA) => {
    const t = fract(p);
    return vec2(t.x, t.y.mul(uFrameInv).add(frame));
  };
  const scaled = vec2(duv.x.mul(uBumpScale.x), duv.y.mul(uBumpScale.y));
  const cs = cos(uBumpRotate);
  const sn = sin(uBumpRotate);
  const base = vec2(scaled.x.mul(cs).sub(scaled.y.mul(sn)), scaled.x.mul(sn).add(scaled.y.mul(cs)));

  const rot37 = vec2(base.x.mul(0.7986).sub(base.y.mul(0.6018)), base.x.mul(0.6018).add(base.y.mul(0.7986)));
  const rotN61 = vec2(base.x.mul(0.4848).add(base.y.mul(0.8746)), base.x.mul(-0.8746).add(base.y.mul(0.4848)));

  const uv2 = rotN61.mul(0.143).add(uScroll2.mul(uTime)).add(vec2(0.007, 0.013).mul(uTime));
  const n2A = dudvNode.sample(frameUv(uv2, uFrameA)).rg;
  const n2B = dudvNode.sample(frameUv(uv2, uFrameB)).rg;
  const n2 = mix(n2A, n2B, uFrameMix.mul(uFrameOn));
  const warp = n2.sub(0.5).mul(0.16);

  const uv0 = base.add(vec2(0.017, -0.013).mul(uTime)).add(warp);
  const uv1 = rot37.mul(0.371).add(uScroll1.mul(uTime)).add(vec2(-0.011, 0.009).mul(uTime)).add(warp.mul(0.65));

  const n0 = mix(
    dudvNode.sample(frameUv(uv0, uFrameA)).rg,
    dudvNode.sample(frameUv(uv0, uFrameB)).rg,
    uFrameMix.mul(uFrameOn),
  );
  const n1 = mix(
    dudvNode.sample(frameUv(uv1, uFrameA)).rg,
    dudvNode.sample(frameUv(uv1, uFrameB)).rg,
    uFrameMix.mul(uFrameOn),
  );

  const dist = length(cameraPosition.sub(positionWorld));
  const fineFade = float(1.0).sub(smoothstep(400.0, 2200.0, dist).mul(0.72));
  const nearMix = n0.mul(0.4).add(n1.mul(0.35)).add(n2.mul(0.25));
  const farMix = n1.mul(0.52).add(n2.mul(0.48));
  const slope = mix(farMix, nearMix, fineFade).sub(0.5).mul(2.0).mul(uDudvOn);

  // 波纹法线与方向高光
  const lightDir = normalize(vec3(0.45, 0.72, 0.53));
  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const rippleN = normalize(vec3(slope.x.mul(0.42), 1.0, slope.y.mul(0.42)));
  const geomN = dot(normalWorld, viewDir).lessThan(0.0).select(normalWorld.negate(), normalWorld);
  const N = normalize(mix(geomN, rippleN, 0.65));
  const ndv = clamp(abs(dot(N, viewDir)), 0.0, 1.0);
  const fres = float(0.02).add(pow(float(1.0).sub(ndv), 5.0).mul(0.98));

  const halfVec = normalize(lightDir.add(viewDir));
  const spec = pow(max(0.0, dot(N, halfVec)), 72.0).mul(uShadeStrength).mul(0.85);
  const diff = max(0.0, dot(N, lightDir)).mul(0.3).add(0.7);

  // 平面镜像反射
  const mirrorUv4 = uTexMat.mul(vec4(positionWorld, 1.0));
  const mirrorProj = vec2(
    mirrorUv4.x.div(max(mirrorUv4.w, float(1e-4))),
    float(1.0).sub(mirrorUv4.y.div(max(mirrorUv4.w, float(1e-4)))),
  );
  const reflCol = mirrorNode.sample(clamp(mirrorProj.add(slope.mul(uDistort)), vec2(0.002), vec2(0.998))).rgb;

  // 折射畸变与岸线水深雾
  const refrUv = clamp(screenUV.add(slope.mul(uRefractAmt)), vec2(0.002), vec2(0.998));
  const rawDepth = depthNode.sample(screenUV).r;
  const approxDepth = clamp(rawDepth.mul(uDepthRange), 0.0, uDepthRange);
  const waterFog = clamp(float(1.0).sub(exp(approxDepth.negate().div(max(uDepthRange.mul(0.45), 1.0)))), 0.0, uFogMax);
  const refrCol = refrNode.sample(refrUv).rgb.mul(uRefractTint);
  const bodyCol = mix(mix(uBaseColor, uScatter, float(1.0).sub(ndv)), uFog, waterFog);
  const refracted = mix(bodyCol, refrCol, uRefrOn.mul(float(1.0).sub(waterFog.mul(0.75))));

  const reflWeight = clamp(fres.mul(uReflStrength), 0.0, 0.92).mul(uReflOn);
  const surfaceCol = mix(refracted.mul(diff), reflCol, reflWeight).add(vec3(spec));

  const shoreFade = smoothstep(0.0, max(uShoreWidth, 1.0), approxDepth);
  const alphaBase = mix(uNearAlpha, uFarAlpha, clamp(mix(float(0.6), shoreFade, uDepthTexOn), 0.0, 1.0));

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  material.colorNode = surfaceCol;
  material.opacityNode = clamp(mix(alphaBase, float(0.98), fres.mul(0.6)), 0.08, 1.0);

  return {
    material,
    uniforms: {
      time: uTime,
      textureMatrix: uTexMat,
      reflOn: uReflOn,
      refrOn: uRefrOn,
      depthTexOn: uDepthTexOn,
      dudvOn: uDudvOn,
      frameA: uFrameA,
      frameB: uFrameB,
      frameMix: uFrameMix,
      frameOn: uFrameOn,
      fogMax: uFogMax,
    },
    setMirrorTexture(tex: THREE.Texture | null) {
      if (tex) {
        mirrorNode.value = tex;
        uReflOn.value = 1.0;
      } else {
        uReflOn.value = 0.0;
      }
    },
    setRefractTexture(tex: THREE.Texture | null) {
      if (tex) {
        refrNode.value = tex;
        uRefrOn.value = 1.0;
      } else {
        uRefrOn.value = 0.0;
      }
    },
    setDepthTexture(tex: THREE.Texture | null) {
      if (tex) {
        depthNode.value = tex;
        uDepthTexOn.value = 1.0;
      } else {
        uDepthTexOn.value = 0.0;
      }
    },
  };
}
