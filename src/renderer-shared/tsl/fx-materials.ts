/**
 * 独立特效与特殊几何的 TSL 材质工厂集合。
 * 覆盖 `WindowImposter`、河流水面兜底、`Refract` 以及 `point_spotlight` 的光柱/浮尘/灯头眩光。
 */
import * as THREE from 'three';
import { MeshBasicNodeMaterial, PointsNodeMaterial, SpriteNodeMaterial } from 'three/webgpu';
import {
  abs,
  attribute,
  cameraPosition,
  cameraViewMatrix,
  clamp,
  cos,
  cross,
  cubeTexture,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  fract,
  inversesqrt,
  length,
  max,
  min,
  mix,
  modelViewMatrix,
  modelWorldMatrix,
  normalWorld,
  normalize,
  pointUV,
  positionLocal,
  positionWorld,
  pow,
  reflect,
  screenUV,
  sin,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

/** `WindowImposter` 假天空盒 cubemap 材质。 */
export function createWindowImposterNodeMaterial(cubeTex: THREE.CubeTexture): MeshBasicNodeMaterial {
  const material = new MeshBasicNodeMaterial();
  const dir = normalize(positionWorld.sub(cameraPosition));
  material.colorNode = cubeTexture(cubeTex, dir).rgb;
  material.side = THREE.FrontSide;
  return material;
}

/** 河流水面无 `Water` 元数据时的兜底 TSL 材质。 */
export function createRiverFallbackNodeMaterial(srcMap: THREE.Texture | null): {
  material: MeshBasicNodeMaterial;
  timeUniform: { value: number };
} {
  const uTime = uniform(0);
  const uDeep = uniform(new THREE.Color(0x3d6b78));
  const uShallow = uniform(new THREE.Color(0xc2e2e8));
  const uAlpha = uniform(0.58);

  const rawN = cross(dFdx(positionWorld), dFdy(positionWorld));
  const nLen = length(rawN);
  const nW = nLen.greaterThan(1e-8).select(rawN.div(max(nLen, 1e-8)), vec3(0.0, 1.0, 0.0));
  const viewW = normalize(cameraPosition.sub(positionWorld));
  const ndv = abs(dot(nW, viewW));
  const fres = pow(float(1.0).sub(ndv), 3.0);

  let col = mix(uDeep, uShallow, clamp(fres.mul(0.85), 0.0, 1.0));
  if (srcMap) {
    const baseUv = uv(0);
    const flow = vec2(
      sin(uTime.mul(0.08).add(baseUv.y.mul(7.0))),
      cos(uTime.mul(0.06).add(baseUv.x.mul(5.0))),
    ).mul(0.012);
    const tex = texture(srcMap, baseUv.add(flow)).rgb;
    col = mix(col, col.mul(1.15).add(tex.mul(0.06)), 0.6);
  }
  const alpha = mix(uAlpha, min(1.0, uAlpha.add(0.4)), fres);

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  material.colorNode = col;
  material.opacityNode = alpha;
  return { material, timeUniform: uTime };
}

export interface RefractNodeOptions {
  normalMap?: THREE.Texture | null;
  refractTexture?: THREE.Texture | null;
  envMap?: THREE.CubeTexture | null;
  envTint?: readonly [number, number, number];
  tint?: readonly [number, number, number];
  amount?: number;
  scale?: readonly [number, number];
  scroll?: readonly [number, number];
}

/** Source `Refract` 材质（瀑布 / 河流 / 棱镜玻璃）。 */
export function createRefractNodeMaterial(opts: RefractNodeOptions) {
  const uTime = uniform(0);
  const uRefrOn = uniform(opts.refractTexture ? 1.0 : 0.0);
  const uHasEnv = uniform(opts.envMap ? 1.0 : 0.0);
  const uAmount = uniform(opts.amount ?? 0.08);
  const uScale = uniform(new THREE.Vector2(opts.scale?.[0] ?? 1, opts.scale?.[1] ?? 1));
  const uScroll = uniform(new THREE.Vector2(opts.scroll?.[0] ?? 0, opts.scroll?.[1] ?? 0));
  const uTint = uniform(new THREE.Color(opts.tint?.[0] ?? 1, opts.tint?.[1] ?? 1, opts.tint?.[2] ?? 1));
  const uEnvTint = uniform(
    new THREE.Color(opts.envTint?.[0] ?? 1, opts.envTint?.[1] ?? 1, opts.envTint?.[2] ?? 1),
  );

  const dummyRefr = opts.refractTexture ?? new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  const refrNode = texture(dummyRefr);
  const dummyCube = opts.envMap ?? new THREE.CubeTexture();
  const envNode = cubeTexture(dummyCube);

  const uvBase = uv(0).mul(uScale);
  const isFlowing = (opts.scroll?.[0] ?? 0) !== 0 || (opts.scroll?.[1] ?? 0) !== 0;
  const uv0 = uvBase.add(uScroll.mul(uTime));
  const uv1 = uvBase.mul(1.43).add(uScroll.mul(uTime.mul(1.28))).add(vec2(0.19, 0.37));

  const n0 = opts.normalMap
    ? texture(opts.normalMap, uv0).xyz.mul(2.0).sub(1.0)
    : vec3(
        sin(uv0.x.mul(12.0).add(uv0.y.mul(6.0))).mul(0.25),
        cos(uv0.y.mul(14.0).sub(uv0.x.mul(5.0))).mul(0.25),
        0.92,
      );
  const nTan = isFlowing
    ? normalize(
        mix(
          n0,
          opts.normalMap
            ? texture(opts.normalMap, uv1).xyz.mul(2.0).sub(1.0)
            : vec3(cos(uv1.x.mul(16.0)).mul(0.2), sin(uv1.y.mul(18.0)).mul(0.2), 0.94),
          0.28,
        ),
      )
    : normalize(n0);
  const slope = nTan.xy;

  const dPdx = dFdx(positionWorld);
  const dPdy = dFdy(positionWorld);
  const geoN = cross(dPdx, dPdy);
  const geoLen = length(geoN);
  const baseGeoN = geoLen.greaterThan(1e-8).select(geoN.div(max(geoLen, 1e-8)), vec3(0.0, 1.0, 0.0));
  const nLen = length(normalWorld);
  const rawN = nLen.greaterThan(1e-5).select(normalWorld.div(max(nLen, 1e-5)), baseGeoN);
  const V = normalize(cameraPosition.sub(positionWorld));
  const N = dot(rawN, V).lessThan(0.0).select(rawN.negate(), rawN);

  const duv1 = dFdx(uvBase);
  const duv2 = dFdy(uvBase);
  const dp2perp = cross(dPdy, N);
  const dp1perp = cross(N, dPdx);
  const T = dp2perp.mul(duv1.x).add(dp1perp.mul(duv2.x));
  const B = dp2perp.mul(duv1.y).add(dp1perp.mul(duv2.y));
  const tbMax = max(dot(T, T), dot(B, B));
  const invMax = inversesqrt(tbMax.add(1e-10));
  const disturb = float(isFlowing ? 0.45 : 0.65);
  const Nw = normalize(
    N.add(T.mul(invMax).mul(slope.x.mul(disturb))).add(B.mul(invMax).mul(slope.y.mul(disturb))),
  );
  const ndv = clamp(dot(Nw, V), 0.0, 1.0);
  const fres = float(0.04).add(pow(float(1.0).sub(ndv), isFlowing ? 4.0 : 3.2).mul(0.96));

  const viewN = cameraViewMatrix.mul(vec4(Nw, 0.0)).xy;
  const refrOffset = isFlowing
    ? slope.mul(clamp(uAmount, 0.02, 0.25).mul(0.45))
    : viewN.mul(clamp(uAmount, 0.02, 1.0).mul(0.19));
  const refrCol = refrNode.sample(clamp(screenUV.add(refrOffset), vec2(0.002), vec2(0.998))).rgb.mul(uTint);

  const reflDir = reflect(V.negate(), Nw);
  const envCol = envNode.sample(reflDir).rgb.mul(uEnvTint);
  const baseCol = mix(uTint.mul(0.35), refrCol, uRefrOn);
  const finalCol = mix(baseCol, envCol, fres.mul(uHasEnv));

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  material.colorNode = finalCol;
  material.opacityNode = clamp(mix(float(0.65), float(0.95), fres), 0.2, 1.0);

  return {
    material,
    timeUniform: uTime,
    setRefractTexture(tex: THREE.Texture | null) {
      if (tex) {
        refrNode.value = tex;
        uRefrOn.value = 1.0;
      } else {
        uRefrOn.value = 0.0;
      }
    },
    setEnvMap(tex: THREE.CubeTexture | null) {
      if (tex) {
        envNode.value = tex;
        uHasEnv.value = 1.0;
      } else {
        uHasEnv.value = 0.0;
      }
    },
  };
}

export interface SpotBeamNodeOptions {
  color: THREE.Color;
  direction: THREE.Vector3;
  peak: number;
  seed: number;
}

/** 3D 体积光柱 TSL 材质（对应 `spot-beams.ts` 的 `BEAM_VERT`/`BEAM_FRAG`）。 */
export function createSpotBeamNodeMaterial(opts: SpotBeamNodeOptions) {
  const uColor = uniform(opts.color.clone());
  const uSpotDir = uniform(opts.direction.clone().normalize());
  const uPeak = uniform(opts.peak);
  const uTime = uniform(0);
  const uSeed = uniform(opts.seed);

  const toCam = cameraPosition.sub(positionWorld);
  const camDist = max(1.0, length(toCam));
  const viewDir = toCam.div(camDist);
  const ndv = abs(dot(normalize(normalWorld), viewDir));
  const edgeSoft = smoothstep(0.0, 0.08, ndv);
  const coreColumn = pow(ndv, 3.0).mul(0.74);
  const outerMist = pow(ndv, 1.35).mul(0.42);
  const profile = coreColumn.add(outerMist).mul(edgeSoft);

  const fwdScatter = pow(max(0.0, dot(normalize(uSpotDir), viewDir)), 2.2);
  const mieBoost = float(1.0).add(fwdScatter.mul(0.85));

  const drift = uTime.mul(0.16);
  const hazeA = sin(
    positionWorld.x.mul(0.015)
      .add(positionWorld.z.mul(0.013))
      .add(positionWorld.y.mul(0.011))
      .sub(drift)
      .add(uSeed.mul(6.2831)),
  );
  const hazeB = cos(
    positionWorld.z.mul(0.021)
      .sub(positionWorld.x.mul(0.018))
      .add(positionWorld.y.mul(0.009))
      .add(drift.mul(0.7)),
  );
  const airMist = float(0.9).add(hazeA.mul(hazeB).mul(0.1));

  const vAlong = uv(0).y;
  const mouthRamp = smoothstep(0.0, 0.008, vAlong);
  const axialFalloff = float(1.0)
    .div(float(1.0).add(vAlong.mul(1.85)))
    .mul(float(1.0).sub(smoothstep(0.68, 1.0, vAlong).mul(0.75)));
  const nearHotCore = exp(vAlong.mul(-3.6)).mul(pow(ndv, 2.0));
  const camFade = smoothstep(8.0, 48.0, camDist);

  const a = uPeak.mul(profile).mul(mieBoost).mul(airMist).mul(mouthRamp).mul(axialFalloff).mul(camFade);
  const tint = mix(
    uColor,
    vec3(1.0),
    clamp(nearHotCore.mul(0.62).add(coreColumn.mul(0.2)).add(fwdScatter.mul(0.16)), 0.0, 0.78),
  );

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  material.colorNode = tint.mul(a);
  material.opacityNode = float(1.0);
  return { material, timeUniform: uTime };
}

export interface SpotMotesNodeOptions {
  color: THREE.Color;
  length: number;
  halfStart: number;
  halfEnd: number;
}

/** 光柱内部受光悬浮微尘 `PointsNodeMaterial`。 */
export function createSpotMotesNodeMaterial(opts: SpotMotesNodeOptions) {
  const uTime = uniform(0);
  const uColor = uniform(opts.color.clone());
  const uLength = uniform(opts.length);
  const uHalfStart = uniform(opts.halfStart);
  const uHalfEnd = uniform(opts.halfEnd);

  const moteParams = attribute('aMoteParams', 'vec3');
  const radNorm = positionLocal.x;
  const angle = positionLocal.y.add(uTime.mul(moteParams.x));
  const along = fract(positionLocal.z.add(uTime.mul(moteParams.y)));
  const y = along.mul(uLength);
  const coneR = mix(uHalfStart, uHalfEnd, along);
  const r = radNorm.mul(coneR).mul(0.92);
  const localPos = vec3(cos(angle).mul(r), y, sin(angle).mul(r));

  const mvPos = modelViewMatrix.mul(vec4(localPos, 1.0));
  const dist = max(12.0, mvPos.z.negate());
  const radialFade = float(1.0).sub(smoothstep(0.45, 1.0, radNorm));
  const axialFade = smoothstep(0.02, 0.12, along).mul(float(1.0).sub(smoothstep(0.75, 1.0, along)));
  const twinkle = float(0.65).add(sin(uTime.mul(1.4).add(moteParams.z.mul(6.2831))).mul(0.35));
  const moteAlpha = radialFade
    .mul(axialFade)
    .mul(twinkle)
    .mul(smoothstep(20.0, 70.0, dist))
    .mul(float(1.0).sub(smoothstep(900.0, 2200.0, dist)));

  const d = length((pointUV as unknown as ReturnType<typeof vec2>).sub(vec2(0.5))).mul(2.0);
  const soft = pow(max(0.0, float(1.0).sub(d)), 2.2);

  const material = new PointsNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    alphaTest: 0.01,
  });
  material.positionNode = localPos;
  material.sizeNode = clamp(moteParams.z.mul(2.6).add(1.4).mul(float(220.0).div(dist)), 1.2, 5.5);
  material.colorNode = mix(uColor, vec3(1.0), 0.45).mul(0.55);
  material.opacityNode = soft.mul(moteAlpha);
  return { material, timeUniform: uTime };
}

/** 射灯灯头柔和眩光 `SpriteNodeMaterial`。 */
export function createSpotGlareNodeMaterial(color: THREE.Color, peak = 1.0) {
  const uColor = uniform(color.clone());
  const uPeak = uniform(peak);
  const originW = modelWorldMatrix.mul(vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  const dist = length(cameraPosition.sub(originW));
  const camFade = smoothstep(10.0, 56.0, dist);
  const d = length(uv(0).sub(vec2(0.5))).mul(2.0);
  const core = exp(d.mul(d).mul(-12.0));
  const halo = exp(d.mul(-3.2)).mul(0.35);
  const a = min(vec3(3.0), mix(uColor, vec3(1.0), core.mul(0.7)).mul(core.add(halo).mul(uPeak).mul(camFade)));

  const material = new SpriteNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  material.colorNode = a;
  material.opacityNode = float(1.0);
  return { material };
}
