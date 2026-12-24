/**
 * 统一线性 Source 表面 TSL 材质工厂。
 * 在单一节点图中融合：World Lightmap / `.ppl` / `.vhv` / `ambientCube` / 实例化 `ambientCube` / Fullbright、
 * `WorldVertexTransition`、`$detail`、`$bumpmap`/`$ssbump` 切线扰动法线、动态聚光灯/点光与局部 `$envmap`。
 */
import * as THREE from 'three';
import { MeshBasicNodeMaterial, type Node } from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  attribute,
  cameraPosition,
  clamp,
  cos,
  cross,
  cubeTexture,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  instanceIndex,
  inversesqrt,
  int,
  length,
  max,
  min,
  mix,
  normalWorld,
  normalize,
  positionWorld,
  pow,
  reflect,
  sin,
  smoothstep,
  texture,
  textureSize,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  TSL_DLIGHT_MAX,
  TSL_SPOT_MAX,
  tslAmbientScale,
  tslBakedMix,
  tslBumpStrength,
  tslDLightColor,
  tslDLightCount,
  tslDLightPos,
  tslDLightRange,
  tslDLightScale,
  tslExposure,
  tslLightFloor,
  tslLightGamma,
  tslLightmapFilterMode,
  tslSpotColor,
  tslSpotCosInner,
  tslSpotCosOuter,
  tslSpotCount,
  tslSpotDir,
  tslSpotPos,
  tslSpotRange,
  tslSpotScale,
  tslVhvGain,
  tslVhvLinear,
} from './shared-uniforms.js';

type FNode = Node<'float'>;
type V2Node = Node<'vec2'>;
type V3Node = Node<'vec3'>;
type V4Node = Node<'vec4'>;

export type SourceLightMode =
  | 'lightmap'
  | 'prop-lightmap'
  | 'vertex-lighting'
  | 'ambient-cube'
  | 'instanced-ambient-cube'
  | 'fullbright';

export interface SourceWvtTransform2 {
  center: readonly [number, number];
  scale: readonly [number, number];
  rotate: number;
  translate: readonly [number, number];
}

export interface SourceSurfaceSpec {
  sourceMaterial?: THREE.Material;
  map?: THREE.Texture | null;
  color?: THREE.Color;
  alphaMap?: THREE.Texture | null;
  lightMode: SourceLightMode;
  atlasTexture?: THREE.Texture | null;
  atlasIsHalfFloat?: boolean;
  lightmapChannel?: number;
  propAtlasTexture?: THREE.Texture | null;
  ambientCube?: readonly number[];
  ambientCubeGain?: number;
  instancedCubeTexture?: THREE.DataTexture | null;
  secondMap?: THREE.Texture | null;
  blendModulate?: THREE.Texture | 'base' | null;
  seamlessScale?: number;
  transform2?: SourceWvtTransform2 | null;
  detailMap?: THREE.Texture | null;
  detailScale?: number;
  detailFactor?: number;
  detailMode?: number;
  bumpMap?: THREE.Texture | null;
  bumpStrength?: number;
  ssbump?: boolean;
  envMap?: THREE.CubeTexture | null;
  envmapMaskMode?: 0 | 1 | 2;
  envContrast?: number;
  envSat?: number;
  reflectivity?: number;
}

export interface AmbientCubeUniformHandle {
  value: THREE.Vector3[];
  gain: number;
}

export interface SourceSurfaceBuildResult {
  material: MeshBasicNodeMaterial;
  ambientCubeUniform?: AmbientCubeUniformHandle;
}

const VERTEX_LIGHTING_ATTR = '_vbsp_vlight';
const PROP_LIGHTMAP_UV_ATTR = '_vbsp_proplm_uv';
const WVT_BLEND_ATTR = '_vbsp_blend';

const decompressRgbExp32 = Fn(([texel]: [V4Node]) => {
  const expV = texel.a.mul(255.0).sub(128.0);
  return texel.rgb.mul(pow(2.0, expV));
});

/** 严格非负且权重和恒为 1 的 4-tap Cubic B-Spline 滤波（要求输入为线性 HalfFloat 图集）。 */
function sampleHalfFloatLightmap(atlas: THREE.Texture, lmUv: V2Node): V3Node {
  const atlasNode = texture(atlas);
  const size = vec2(textureSize(atlasNode) as unknown as V2Node);
  const invSize = vec2(1.0).div(max(size, vec2(1.0)));

  const linearSample = atlasNode.sample(lmUv).rgb;

  const tc = lmUv.mul(size).sub(0.5);
  const f = tc.sub(floor(tc));
  const f2 = f.mul(f);
  const f3 = f2.mul(f);
  const oneMinusF = vec2(1.0).sub(f);
  const w0 = oneMinusF.mul(oneMinusF).mul(oneMinusF).div(6.0);
  const w1 = f3.mul(3.0).sub(f2.mul(6.0)).add(4.0).div(6.0);
  const w2 = f3.mul(-3.0).add(f2.mul(3.0)).add(f.mul(3.0)).add(1.0).div(6.0);
  const w3 = f3.div(6.0);

  const s0 = w0.add(w1);
  const s1 = w2.add(w3);
  const t0 = floor(tc).sub(0.5).add(w1.div(max(s0, vec2(1e-4)))).mul(invSize);
  const t1 = floor(tc).add(1.5).add(w3.div(max(s1, vec2(1e-4)))).mul(invSize);

  const c00 = atlasNode.sample(vec2(t0.x, t0.y)).rgb;
  const c10 = atlasNode.sample(vec2(t1.x, t0.y)).rgb;
  const c01 = atlasNode.sample(vec2(t0.x, t1.y)).rgb;
  const c11 = atlasNode.sample(vec2(t1.x, t1.y)).rgb;

  const bicubicSample = c00.mul(s0.x).add(c10.mul(s1.x)).mul(s0.y)
    .add(c01.mul(s0.x).add(c11.mul(s1.x)).mul(s1.y));
  return mix(linearSample, max(vec3(0.0), bicubicSample), clamp(tslLightmapFilterMode, 0.0, 1.0));
}

function sampleRgbExp32Lightmap(atlas: THREE.Texture, lmUv: V2Node): V3Node {
  const atlasNode = texture(atlas);
  const size = vec2(textureSize(atlasNode) as unknown as V2Node);
  const invSize = vec2(1.0).div(max(size, vec2(1.0)));
  const px = lmUv.mul(size).sub(0.5);
  const ipx = floor(px);
  const f = px.sub(ipx);
  const s00 = decompressRgbExp32(atlasNode.sample(ipx.add(vec2(0.5, 0.5)).mul(invSize)));
  const s10 = decompressRgbExp32(atlasNode.sample(ipx.add(vec2(1.5, 0.5)).mul(invSize)));
  const s01 = decompressRgbExp32(atlasNode.sample(ipx.add(vec2(0.5, 1.5)).mul(invSize)));
  const s11 = decompressRgbExp32(atlasNode.sample(ipx.add(vec2(1.5, 1.5)).mul(invSize)));
  return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
}

/** 根据屏幕空间导数构建切线空间并应用 `$bumpmap` 扰动。 */
function buildWorldNormal(
  baseUv: V2Node,
  bumpMap: THREE.Texture | null | undefined,
  bumpStrength: number,
  isTranslucentEnv: boolean,
): { worldN: V3Node; bumpSample: V4Node; bumpXy: V2Node } {
  const dPdx = dFdx(positionWorld);
  const dPdy = dFdy(positionWorld);
  const rawGeoN = cross(dPdx, dPdy);
  const geoLen = length(rawGeoN);
  const fallbackN: V3Node = geoLen.greaterThan(1e-8).select(rawGeoN.div(max(geoLen, 1e-8)), vec3(0.0, 1.0, 0.0));
  const nLen = length(normalWorld);
  const baseN: V3Node = nLen.greaterThan(1e-5).select(normalWorld.div(max(nLen, 1e-5)), fallbackN);

  if (!bumpMap) {
    return { worldN: baseN, bumpSample: vec4(0.5, 0.5, 1.0, 1.0), bumpXy: vec2(0.0) };
  }
  const bumpSample: V4Node = texture(bumpMap, baseUv);
  const bumpXy: V2Node = bumpSample.xy.mul(2.0).sub(1.0);
  const effStrength = float(bumpStrength)
    .mul(tslBumpStrength.div(0.45))
    .mul(isTranslucentEnv ? 1.55 : 1.0);
  const zComp = max(0.05, float(1.0).sub(dot(bumpXy, bumpXy))).sqrt();
  const tanN = normalize(vec3(bumpXy.mul(effStrength), zComp));

  const duv1 = dFdx(baseUv);
  const duv2 = dFdy(baseUv);
  const dp2perp = cross(dPdy, baseN);
  const dp1perp = cross(baseN, dPdx);
  const T = dp2perp.mul(duv1.x).add(dp1perp.mul(duv2.x));
  const B = dp2perp.mul(duv1.y).add(dp1perp.mul(duv2.y));
  const maxTB = max(dot(T, T), dot(B, B));
  const invMax = inversesqrt(maxTB.add(1e-10));
  const validTB = maxTB.greaterThan(1e-12);
  const perturbed = normalize(
    T.mul(invMax).mul(tanN.x).add(B.mul(invMax).mul(tanN.y)).add(baseN.mul(tanN.z)),
  );
  const worldN: V3Node = validTB.select(perturbed, baseN);
  return { worldN, bumpSample, bumpXy };
}

/** 计算动态聚光灯与点光贡献（复用扰动世界法线，消灭平法线硬棱）。 */
const evalDynamicLights = Fn(([wPos, rawN]: [V3Node, V3Node]) => {
  const out = vec3(0.0).toVar();
  If(tslSpotCount.greaterThan(0).or(tslDLightCount.greaterThan(0)), () => {
    const V = normalize(cameraPosition.sub(wPos));
    const N = dot(rawN, V).lessThan(0.0).select(rawN.negate(), rawN).toVar();
    const ndv = max(0.0, dot(N, V));
    const fresnel = float(0.04).add(pow(float(1.0).sub(ndv), 4.0).mul(0.96));

    const spotSum = vec3(0.0).toVar();
    Loop({ start: int(0), end: int(TSL_SPOT_MAX), type: 'int' }, ({ i }) => {
      If(i.lessThan(tslSpotCount.toInt()), () => {
        const sPos = tslSpotPos.element(i) as unknown as V3Node;
        const sDir = tslSpotDir.element(i) as unknown as V3Node;
        const sCol = tslSpotColor.element(i) as unknown as V3Node;
        const sRange = tslSpotRange.element(i) as unknown as FNode;
        const toL = sPos.sub(wPos);
        const d = length(toL);
        If(d.greaterThan(0.001).and(d.lessThan(sRange)), () => {
          const L = toL.div(d);
          const ndl = max(0.0, dot(N, L));
          If(ndl.greaterThan(0.001), () => {
            const attBase = float(1.0).sub(d.div(sRange));
            const att = attBase.mul(attBase);
            const cd = dot(L.negate(), sDir);
            const cone = smoothstep(
              tslSpotCosOuter.element(i) as unknown as FNode,
              tslSpotCosInner.element(i) as unknown as FNode,
              cd,
            );
            const spillR = min(sRange.mul(0.07), 24.0);
            const near = clamp(float(1.0).sub(d.div(spillR)), 0.0, 1.0);
            const fwdMask = smoothstep(-0.1, 0.45, cd);
            const spill = near.mul(near).mul(ndl).mul(fwdMask).mul(0.18);
            const contrib = max(att.mul(cone).mul(ndl), spill);
            const H = normalize(L.add(V));
            const nh = max(0.0, dot(N, H));
            const nh4 = nh.mul(nh).mul(nh).mul(nh);
            const broadSpec = nh4.mul(0.16);
            const tightSpec = nh4.mul(nh4).mul(nh4).mul(nh4).mul(float(0.28).add(fresnel.mul(0.65)));
            spotSum.addAssign(sCol.mul(contrib.mul(float(1.0).add(broadSpec).add(tightSpec))));
          });
        });
      });
    });

    const dlightSum = vec3(0.0).toVar();
    Loop({ start: int(0), end: int(TSL_DLIGHT_MAX), type: 'int' }, ({ i }) => {
      If(i.lessThan(tslDLightCount.toInt()), () => {
        const dPos = tslDLightPos.element(i) as unknown as V3Node;
        const dCol = tslDLightColor.element(i) as unknown as V3Node;
        const dRange = tslDLightRange.element(i) as unknown as FNode;
        const toL = dPos.sub(wPos);
        const d = length(toL);
        If(d.greaterThan(0.001).and(d.lessThan(dRange)), () => {
          const L = toL.div(d);
          const ndl = max(0.0, dot(N, L));
          If(ndl.greaterThan(0.001), () => {
            const attBase = float(1.0).sub(d.div(dRange));
            const H = normalize(L.add(V));
            const nh = max(0.0, dot(N, H));
            const nh4 = nh.mul(nh).mul(nh).mul(nh);
            const dSpec = nh4.mul(nh4).mul(float(0.15).add(fresnel.mul(0.45)));
            dlightSum.addAssign(dCol.mul(attBase.mul(attBase).mul(ndl).mul(float(1.0).add(dSpec)).mul(tslDLightScale)));
          });
        });
      });
    });

    out.assign(min(spotSum.mul(tslSpotScale), vec3(0.6)).add(min(dlightSum, vec3(4.5))));
  });
  return out;
});

function copyRenderState(src: THREE.Material | undefined, dst: MeshBasicNodeMaterial): void {
  if (!src) return;
  const s = src as THREE.Material & {
    alphaTest?: number;
    alphaMap?: THREE.Texture | null;
    depthWrite?: boolean;
    depthTest?: boolean;
    blending?: THREE.Blending;
    polygonOffset?: boolean;
    polygonOffsetFactor?: number;
    polygonOffsetUnits?: number;
    transparent?: boolean;
    opacity?: number;
    side?: THREE.Side;
  };
  if (typeof s.alphaTest === 'number') dst.alphaTest = s.alphaTest;
  if (typeof s.side === 'number') dst.side = s.side;
  if (typeof s.transparent === 'boolean') dst.transparent = s.transparent;
  if (typeof s.opacity === 'number') dst.opacity = s.opacity;
  if (typeof s.depthWrite === 'boolean') dst.depthWrite = s.depthWrite;
  if (dst.transparent) dst.depthWrite = false;
  if (typeof s.depthTest === 'boolean') dst.depthTest = s.depthTest;
  if (typeof s.blending === 'number') dst.blending = s.blending;
  if ((src.userData as { vbsp_additive?: boolean } | undefined)?.vbsp_additive) {
    dst.transparent = true;
    dst.blending = THREE.AdditiveBlending;
    dst.depthWrite = false;
  }
  if (typeof s.polygonOffset === 'boolean') dst.polygonOffset = s.polygonOffset;
  if (typeof s.polygonOffsetFactor === 'number') dst.polygonOffsetFactor = s.polygonOffsetFactor;
  if (typeof s.polygonOffsetUnits === 'number') dst.polygonOffsetUnits = s.polygonOffsetUnits;
  if ((src.userData as { vbsp_wireframe?: boolean } | undefined)?.vbsp_wireframe) {
    dst.wireframe = true;
  }
  dst.name = src.name;
  dst.userData = { ...(src.userData ?? {}) };
}

function applyTransform2(baseUv: V2Node, tf: SourceWvtTransform2 | null | undefined): V2Node {
  if (!tf) return baseUv;
  const c = vec2(tf.center[0], tf.center[1]);
  const shifted = baseUv.sub(c).mul(vec2(tf.scale[0], tf.scale[1]));
  if (Math.abs(tf.rotate) < 1e-6) {
    return shifted.add(c).add(vec2(tf.translate[0], tf.translate[1]));
  }
  const rad = (tf.rotate * Math.PI) / 180;
  const cs = cos(float(rad));
  const sn = sin(float(rad));
  const rot = vec2(
    shifted.x.mul(cs).sub(shifted.y.mul(sn)),
    shifted.x.mul(sn).add(shifted.y.mul(cs)),
  );
  return rot.add(c).add(vec2(tf.translate[0], tf.translate[1]));
}

function stepLike(v: FNode): FNode {
  return smoothstep(0.49, 0.51, v);
}

/** 创建统一线性 Source 表面 TSL `MeshBasicNodeMaterial`。 */
export function createSourceSurfaceMaterial(spec: SourceSurfaceSpec): SourceSurfaceBuildResult {
  const material = new MeshBasicNodeMaterial();
  copyRenderState(spec.sourceMaterial, material);

  const isTranslucentEnv = Boolean(material.transparent && material.blending !== THREE.AdditiveBlending && spec.envMap);
  const baseUv: V2Node = uv(0);
  const baseColor = spec.color ? uniform(spec.color.clone()) : uniform(new THREE.Color(0xffffff));

  // 1) 基底颜色与 WorldVertexTransition
  const baseSample: V4Node = spec.map ? texture(spec.map, baseUv) : vec4(1.0, 1.0, 1.0, 1.0);
  let albedoRgb: V3Node = baseSample.rgb.mul(baseColor);
  let alphaNode: FNode = baseSample.a.mul(float(material.opacity));

  if (spec.alphaMap) {
    alphaNode = alphaNode.mul(texture(spec.alphaMap, baseUv).g);
  }

  if (spec.secondMap) {
    const rawBlend = clamp(attribute(WVT_BLEND_ATTR, 'float'), 0.0, 1.0);
    let blendFactor: FNode = rawBlend;
    if (spec.blendModulate === 'base' && spec.map) {
      const mod = texture(spec.map, baseUv).r;
      blendFactor = smoothstep(mod.sub(0.15), mod.add(0.15), rawBlend);
    } else if (spec.blendModulate && spec.blendModulate !== 'base') {
      const mod = texture(spec.blendModulate, baseUv).r;
      blendFactor = smoothstep(mod.sub(0.15), mod.add(0.15), rawBlend);
    }
    const uv2: V2Node = spec.seamlessScale && spec.seamlessScale > 0
      ? positionWorld.xz.mul(float(spec.seamlessScale))
      : applyTransform2(baseUv, spec.transform2);
    const secondSample = texture(spec.secondMap, uv2);
    albedoRgb = mix(albedoRgb, secondSample.rgb.mul(baseColor), blendFactor);
  }

  // 2) $detail 微细节
  if (spec.detailMap) {
    const scale = spec.detailScale ?? 4.0;
    const factor = float(spec.detailFactor ?? 1.0);
    const detailSample = texture(spec.detailMap, baseUv.mul(scale)).rgb;
    const mode = spec.detailMode ?? 0;
    if (mode === 1) {
      albedoRgb = albedoRgb.add(detailSample.mul(factor));
    } else if (mode === 2) {
      albedoRgb = mix(albedoRgb, detailSample, clamp(factor, 0.0, 1.0));
    } else {
      albedoRgb = albedoRgb.mul(mix(vec3(1.0), detailSample.mul(2.0), clamp(factor, 0.0, 1.0)));
    }
  }

  // 3) 切线空间法线扰动（统一供动态光与环境反射使用）
  const { worldN, bumpSample, bumpXy } = buildWorldNormal(
    baseUv,
    spec.bumpMap,
    spec.bumpStrength ?? 0.45,
    isTranslucentEnv,
  );
  const V = normalize(cameraPosition.sub(positionWorld));
  const ndv = clamp(abs(dot(worldN, V)), 0.0, 1.0);
  const fresnel = float(0.04).add(pow(float(1.0).sub(ndv), 4.0).mul(0.96));

  if (isTranslucentEnv && spec.bumpMap) {
    const grain = dot(bumpXy, vec2(0.75, 0.65));
    const rough = clamp(length(bumpXy), 0.0, 1.0);
    const luma = dot(albedoRgb, vec3(0.299, 0.587, 0.114));
    albedoRgb = mix(vec3(luma), albedoRgb, 0.8).mul(
      clamp(float(1.0).add(grain.mul(0.22)).add(rough.mul(0.08)), 0.78, 1.18),
    );
    alphaNode = clamp(
      mix(alphaNode.mul(0.96), min(alphaNode.mul(1.12), 0.84), smoothstep(0.05, 0.65, fresnel)),
      0.0,
      0.84,
    );
  }

  // 4) 统一烘焙光照项
  let ambientCubeUniform: AmbientCubeUniformHandle | undefined;
  let lightTerm: V3Node = vec3(1.0);

  if (spec.lightMode === 'lightmap' && spec.atlasTexture) {
    const lmUv: V2Node = uv(spec.lightmapChannel ?? 1);
    const decoded = spec.atlasIsHalfFloat
      ? sampleHalfFloatLightmap(spec.atlasTexture, lmUv)
      : sampleRgbExp32Lightmap(spec.atlasTexture, lmUv);
    const lifted = max(decoded, vec3(tslLightFloor));
    const mapped = pow(max(lifted, vec3(0.0)), vec3(float(1.0).div(max(tslLightGamma, 0.001)))).mul(tslExposure);
    lightTerm = mix(vec3(1.0), mapped, stepLike(tslBakedMix));
  } else if (spec.lightMode === 'prop-lightmap' && spec.propAtlasTexture) {
    const propUv = attribute(PROP_LIGHTMAP_UV_ATTR, 'vec2');
    const raw = texture(spec.propAtlasTexture, propUv).rgb.mul(2.0);
    const g = max(tslLightGamma, 0.001);
    const ex = mix(float(2.2).div(g), 1.0, clamp(tslVhvLinear, 0.0, 1.0));
    const mapped = pow(max(raw, vec3(tslLightFloor)), vec3(ex)).mul(tslVhvGain).mul(tslExposure);
    lightTerm = mix(vec3(1.0), mapped, stepLike(tslBakedMix));
  } else if (spec.lightMode === 'vertex-lighting') {
    const vLight = attribute(VERTEX_LIGHTING_ATTR, 'vec3');
    const g = max(tslLightGamma, 0.001);
    const ex = mix(float(2.2).div(g), 1.0, clamp(tslVhvLinear, 0.0, 1.0));
    const mapped = pow(max(vLight, vec3(tslLightFloor)), vec3(ex)).mul(tslVhvGain).mul(tslExposure);
    lightTerm = mix(vec3(1.0), mapped, stepLike(tslBakedMix));
  } else if (spec.lightMode === 'ambient-cube' && spec.ambientCube && spec.ambientCube.length === 18) {
    const gain = Number.isFinite(spec.ambientCubeGain) && (spec.ambientCubeGain ?? 0) > 0
      ? (spec.ambientCubeGain as number)
      : 1.0;
    const vecs = Array.from({ length: 6 }, (_, i) =>
      new THREE.Vector3(
        spec.ambientCube![i * 3] * gain,
        spec.ambientCube![i * 3 + 1] * gain,
        spec.ambientCube![i * 3 + 2] * gain,
      ),
    );
    ambientCubeUniform = { value: vecs, gain };
    const cubeArr = uniformArray(vecs, 'vec3');
    const n = worldN;
    const el = (idx: number) => cubeArr.element(idx) as unknown as V3Node;
    const cx = n.z.lessThan(0.0).select(el(1), el(0)).mul(n.z.mul(n.z));
    const cy = n.x.lessThan(0.0).select(el(3), el(2)).mul(n.x.mul(n.x));
    const cz = n.y.lessThan(0.0).select(el(5), el(4)).mul(n.y.mul(n.y));
    const raw = max(cx.add(cy).add(cz), vec3(0.0));
    const mapped = pow(max(raw, vec3(tslLightFloor)), vec3(float(1.0).div(max(tslLightGamma, 0.001))))
      .mul(tslExposure)
      .mul(tslAmbientScale);
    lightTerm = mix(vec3(1.0), mapped, stepLike(tslBakedMix));
  } else if (spec.lightMode === 'instanced-ambient-cube' && spec.instancedCubeTexture) {
    const cubeTex = texture(spec.instancedCubeTexture);
    const size = vec2(textureSize(cubeTex) as unknown as V2Node);
    const invSize = vec2(1.0).div(max(size, vec2(1.0)));
    const row: FNode = float(instanceIndex).add(0.5).mul(invSize.y);
    const n = worldN;
    const sampleFace = (col: FNode): V3Node =>
      cubeTex.sample(vec2(col.add(0.5).mul(invSize.x), row)).rgb;
    const fx: FNode = n.z.lessThan(0.0).select(float(1.0), float(0.0));
    const fy: FNode = n.x.lessThan(0.0).select(float(3.0), float(2.0));
    const fz: FNode = n.y.lessThan(0.0).select(float(5.0), float(4.0));
    const raw = max(
      sampleFace(fx).mul(n.z.mul(n.z))
        .add(sampleFace(fy).mul(n.x.mul(n.x)))
        .add(sampleFace(fz).mul(n.y.mul(n.y))),
      vec3(0.0),
    );
    const mapped = pow(max(raw, vec3(tslLightFloor)), vec3(float(1.0).div(max(tslLightGamma, 0.001))))
      .mul(tslExposure)
      .mul(tslAmbientScale);
    lightTerm = mix(vec3(1.0), mapped, stepLike(tslBakedMix));
  }

  // 5) 合成漫反射 + 动态光源 + `$envmap` 调制反射
  const dynLight = spec.lightMode === 'fullbright' ? vec3(0.0) : evalDynamicLights(positionWorld, worldN);
  const dynAlbedo: V3Node = spec.lightMode === 'lightmap' ? albedoRgb : albedoRgb.add(vec3(0.12));
  let finalRgb: V3Node = albedoRgb.mul(lightTerm).add(dynLight.mul(dynAlbedo));

  if (spec.envMap) {
    const reflDir = reflect(V.negate(), worldN);
    let envCol: V3Node = cubeTexture(spec.envMap, reflDir).rgb;
    const contrast = spec.envContrast ?? 0.0;
    if (contrast > 0.001) {
      envCol = mix(envCol, envCol.mul(envCol), float(contrast));
    }
    const sat = isTranslucentEnv ? (spec.envSat ?? 1.0) * 0.82 : (spec.envSat ?? 1.0);
    if (Math.abs(sat - 1.0) > 0.001) {
      const envLuma = dot(envCol, vec3(0.299, 0.587, 0.114));
      envCol = mix(vec3(envLuma), envCol, float(sat));
    }
    const maskMode = spec.envmapMaskMode ?? 0;
    const envMask: FNode = maskMode === 2 ? bumpSample.a : maskMode === 1 ? baseSample.a : float(1.0);
    const reflScale = isTranslucentEnv
      ? mix(0.88, 1.65, fresnel)
      : mix(0.4, 1.55, fresnel);
    const reflectivity = float(spec.reflectivity ?? 0.35);
    finalRgb = finalRgb.add(envCol.mul(envMask).mul(reflScale).mul(reflectivity).mul(lightTerm));
  }

  material.colorNode = finalRgb;
  material.opacityNode = alphaNode;
  return { material, ambientCubeUniform };
}
