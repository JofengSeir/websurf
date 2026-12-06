/**
 * 屏幕后处理：泛光（bloom）——起源式「光效会晕开」的那一层。
 *
 * 为什么需要它（2026-11-15，用户 m13126）：「绝大部分光效在起源里比 websurf 里更亮」。
 * 实测峰值/宽度已对齐（peak 196 vs 194），差距在**亮部外围的软晕面积**——起源是
 * HDR + bloom 后处理，我们之前是直画到画布、亮部在 255 硬截断。
 *
 * 为什么是「叠加式 glow pass」而不是把整个场景渲进离屏缓冲再做后处理：
 * - 本工程的场景材质混了两类：自绘 ShaderMaterial（`lightmap-shader.ts`，按「直接输出
 *   canvas」调过）和 three 内置材质（粒子/激光，输出线性值）。渲进同一个离屏缓冲后，
 *   任何统一的一次 tone/色彩空间变换都会错其中一类（实测整屏发灰 99.95% 像素变化）。
 * - 所以主场景**照旧直画**，只把加色光效单独渲到黑底缓冲（按渲染层 `GLOW_LAYER` 筛）、
 *   模糊成两级晕，最后**加法叠加**到已画好的画面上。这样无论自绘材质怎么调，主画面
 *   一个像素都不变，只有光效周围多出软晕。
 * - 光效是 three 内置材质（MeshBasicMaterial + AdditiveBlending），渲染到
 *   `NoColorSpace` 的缓冲时输出线性值 ⇒ 叠加前做一次线性→sRGB，与直画路径的
 *   `outputColorSpace = SRGBColorSpace` 对齐。
 *
 * 关闭（`strength = 0`）时不跑任何额外 pass，渲染路径与改造前完全一致。
 *
 * 帧预算兜底（Tier2，2026-11-19）：`optimize-flags.ts` 的 `bloomDirect` 打开后，掉槽/降级帧会
 * **整条光晕链**跳过（主画面直出，见 `bloomDirectSkip`）；默认关，关着时本文件的执行路径与改造前一致。
 */
import * as THREE from 'three';
import { optimizeFlag } from '../config/optimize-flags.js';
import {
  clampBudgetLevel,
  clampLastFrameDt,
  readBudgetLevelEscapeHatch,
  readLastFrameDtEscapeHatch,
  type RenderFrameContext,
} from '../scene/render-context.js';

/** 光效专用渲染层：加色光效 mesh 会被切到这一层，泛光 pass 只画它。 */
export const GLOW_LAYER = 2;

/** 泛光参数。 */
export interface BloomParams {
  /** 叠加强度（0 关闭）。 */
  strength: number;
  /** 近晕权重（1/2 分辨率那一级）。 */
  nearWeight: number;
  /** 远晕权重（1/4 分辨率那一级）。 */
  farWeight: number;
}

/**
 * 默认参数：默认开启（0.3）。
 *
 * 取值依据（2026-11-15，boreas 符文坑 `cand_c` 机位，predicate 见 `.tmp/gn_*.png`）：
 * 0.1/0.2/0.35/0.5 四档里 ROI meanL 65.8 → 67.4/69.0/71.3/73.6、fracL250 0.008 →
 * 0.015/0.022/0.039/0.052；0.35 时光晕已明显但边缘仍干净，取 0.3 略保守。
 */
export const DEFAULT_BLOOM_PARAMS: BloomParams = { strength: 0.3, nearWeight: 0.55, farWeight: 0.45 };

/**
 * 亮部提取阈值（线性）。
 *
 * 光效缓冲里只有加色光效，但宽幅烟幕/雾层单像素贡献只有 ~0.03；不筛的话模糊后
 * 会把整屏抬亮。0.3 能滤掉雾层、保留光柱核心与细激光/火花。
 */
const BLOOM_THRESHOLD = 0.3;

/**
 * 运行期调试/测量用覆盖（默认值 = 正式行为，不改参数时与旧版完全一致）。
 *
 * 只为 task-29（终点机位双槽帧）做 A/B 归因/试验用；正常游玩不会设置这些全局。
 * - `__vbspBloomDiv`：光晕缓冲分辨率除数（默认 2；实测 GPU 填充是双槽帧主因，可试 4）。
 * - `__vbspBloomCadence`：强制光效层重画间隔（默认按帧预算等级自动：2 = 隔帧，降级档 4）。
 * - `__vbspBloomBudgetCadence = false`：关闭「按 `__vbspBudgetLevel` 自动降级 cadence」
 *   （A/B 用，强制回到默认的隔帧节奏）。
 * - `__vbspBloomSkipDepth`：跳过光效层的深度预渲（仅测量用：相机静止时深度沿用上一帧）。
 * - `__vbspBloomDirectForce`：Tier2「掉槽跳过整条光晕链」的 A/B 覆盖（`=false` 强制关、`=true` 强制开）。
 * - `__vbspBloomDirect`（诊断，只读）/ `__vbspBloomDirectReset()`：Tier2 捷径的 skipped/passes 计数。
 */
const globalScope = globalThis as Record<string, unknown>;

function envPositiveNumber(name: string, fallback: number): number {
  const value = globalScope[name];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function envFlag(name: string): boolean {
  return globalScope[name] === true;
}

/** 显式 `= false` 时返回 true（供「默认开启、可关」的 A/B 开关用）。 */
function envDisabled(name: string): boolean {
  return globalScope[name] === false;
}

/**
 * 帧预算控制器（task-33 方案 C1，`render-session.ts` 每帧写入）当前降级等级：
 * 0=不降级；1=bloom 光晕降频 + 水面折射/镜面放宽；2=再放宽（2026-11-19 慢机 A/B：
 * 水面 pass 是重载区超槽主因，见 `water.ts` 的 refrCadence/mirrorCadence 注释）。
 *
 * T-P2-1：等级改由调用方传 `RenderFrameContext`（`BloomPostFx.setFrameContext`）；
 * 不传时回落 `globalThis.__vbspBudgetLevel` 逃生舱（外部调试 / CDP）。缺失/非法按 0。
 */
function budgetLevel(frame?: RenderFrameContext | null): number {
  return frame ? clampBudgetLevel(frame.budgetLevel) : readBudgetLevelEscapeHatch();
}

/** 上一帧到本帧的 rAF 间隔（ms）。上下文优先、`__vbspLastFrameDtMs` 兜底；缺失/非法按 0。 */
function lastFrameDt(frame?: RenderFrameContext | null): number {
  return frame ? clampLastFrameDt(frame.lastFrameDtMs) : readLastFrameDtEscapeHatch();
}

/**
 * 漏槽判据：单槽 rAF 间隔 3.125ms（320Hz），>4.8ms 说明上一帧至少丢了一个槽。
 * 与 `render-session.ts` 的帧预算控制器、`water.ts` 的预算兜底同一口径。
 */
export const BLOOM_DIRECT_MISSED_SLOT_MS = 4.8;

/** 「优化处理」Tier2 捷径的判定输入（纯数据：不读全局、不碰渲染器，便于 node 侧单测）。 */
export interface BloomDirectInputs {
  /** 开关 `optimize-flags.ts` 的 `bloomDirect`（默认 false）。 */
  flagOn: boolean;
  /** 上一帧到本帧的 rAF 间隔（ms）；缺失/非法按 0。 */
  lastFrameDtMs?: number;
  /** 帧预算等级 0/1/2（`render-session.ts` 维护）；缺失/非法按 0。 */
  budgetLevel?: number;
  /** A/B 覆盖 `__vbspBloomDirectForce`：false 强制关（逃生舱）、true 强制开（仅验证/测量）。 */
  force?: boolean;
}

/**
 * 本帧是否跳过整条光晕链（Tier2，2026-11-19，owner：「部分舍弃计算，用画面差错换准时提交」）。
 *
 * 为什么能这么省：光晕链（深度预渲 + 光效层 + bright/blur/overlay）是**可选**的画质增强，
 * 慢机重载区里它是掉槽的主要增量之一（bloom 全关实测约省 0.35ms/帧，`.tmp/perf/frame_budget`）；
 * 主画面本来就**直画在画布上**，跳过它 = 直出，画面只少了「光效外围的软晕」。
 *
 * 触发（全部满足）：用户打开 `bloomDirect` && 未被 `__vbspBloomDirectForce=false` 关闭 &&
 * （预算等级 >= 1 || 上一帧漏槽 dt>4.8ms）。
 * 恢复：开关关、或等级回 0 且上一帧没漏槽 ⇒ 下一帧自动走回原路径（恢复帧的 `renderGlow`
 * 会强制重画一次光效缓冲，避免叠加陈旧光晕）。
 * 稳态（320Hz、等级 0、上一帧没漏槽）返回 false，与改造前完全一致；开关默认关 ⇒ 零行为变化。
 */
export function bloomDirectSkip(inputs: BloomDirectInputs): boolean {
  if (inputs.force === false) return false;
  if (inputs.force === true) return true;
  if (!inputs.flagOn) return false;
  const level = typeof inputs.budgetLevel === 'number' && Number.isFinite(inputs.budgetLevel)
    ? Math.max(0, Math.min(2, Math.floor(inputs.budgetLevel)))
    : 0;
  if (level >= 1) return true;
  const dt = typeof inputs.lastFrameDtMs === 'number' && Number.isFinite(inputs.lastFrameDtMs)
    ? inputs.lastFrameDtMs
    : 0;
  return dt > BLOOM_DIRECT_MISSED_SLOT_MS;
}

/** A/B 覆盖：`__vbspBloomDirectForce` 为布尔时优先于开关与信号（逃生舱/验证用）。 */
function bloomDirectForce(): boolean | undefined {
  const value = globalScope['__vbspBloomDirectForce'];
  return typeof value === 'boolean' ? value : undefined;
}

/** `__vbspBloomDirect` 诊断计数（只读；`__vbspBloomDirectReset()` 清零）。 */
export interface BloomDirectStats {
  /** 走捷径（跳过深度预渲/光效层/bright/blur/overlay 整条链）的帧数。 */
  skipped: number;
  /** 照常走光晕链的帧数（含 cadence 复用旧缓冲的帧）。 */
  passes: number;
  /** 当前连续走捷径的帧数（恢复帧据此强制重画光晕，避免叠加陈旧缓冲）。 */
  streak: number;
  /** 本帧判定时读到的预算等级与 rAF 间隔（排查「为什么触发/为什么不触发」）。 */
  level: number;
  dtMs: number;
}

const bloomDirectStats: BloomDirectStats = { skipped: 0, passes: 0, streak: 0, level: 0, dtMs: 0 };
(globalScope as { __vbspBloomDirect?: BloomDirectStats }).__vbspBloomDirect = bloomDirectStats;
(globalScope as { __vbspBloomDirectReset?: () => void }).__vbspBloomDirectReset = () => {
  bloomDirectStats.skipped = 0;
  bloomDirectStats.passes = 0;
};

const VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/** 可分离 9 抽头高斯（权重和 ≈ 1）。 */
const BLUR_FRAGMENT = /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec2 uDirection;
varying vec2 vUv;
void main() {
	vec3 s = texture2D(tDiffuse, vUv).rgb * 0.2270;
	s += (texture2D(tDiffuse, vUv + uDirection * 1.0).rgb + texture2D(tDiffuse, vUv - uDirection * 1.0).rgb) * 0.1945;
	s += (texture2D(tDiffuse, vUv + uDirection * 2.0).rgb + texture2D(tDiffuse, vUv - uDirection * 2.0).rgb) * 0.1216;
	s += (texture2D(tDiffuse, vUv + uDirection * 3.0).rgb + texture2D(tDiffuse, vUv - uDirection * 3.0).rgb) * 0.0540;
	s += (texture2D(tDiffuse, vUv + uDirection * 4.0).rgb + texture2D(tDiffuse, vUv - uDirection * 4.0).rgb) * 0.0162;
	gl_FragColor = vec4(s, 1.0);
}
`;

/** 亮部提取（只保留明显亮于阈值的部分；宽而暗的雾层不会整屏泛白）。 */
const BRIGHT_FRAGMENT = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uThreshold;
varying vec2 vUv;
void main() {
	vec3 c = texture2D(tDiffuse, vUv).rgb;
	float m = max(c.r, max(c.g, c.b));
	float k = smoothstep(uThreshold, uThreshold * 1.6, m);
	gl_FragColor = vec4(c * k, 1.0);
}
`;

/** 叠加：把两级晕（线性）编码到显示空间后**加法**叠到画面。 */
const OVERLAY_FRAGMENT = /* glsl */ `
uniform sampler2D tBloomNear;
uniform sampler2D tBloomFar;
uniform float uNearWeight;
uniform float uFarWeight;
uniform float uStrength;
varying vec2 vUv;

vec3 linearToSrgb(vec3 c) {
	return pow(c, vec3(1.0 / 2.2));
}

void main() {
	vec3 bloom = texture2D(tBloomNear, vUv).rgb * uNearWeight
		+ texture2D(tBloomFar, vUv).rgb * uFarWeight;
	gl_FragColor = vec4(linearToSrgb(clamp(bloom, 0.0, 1.0)) * uStrength, 1.0);
}
`;

/**
 * 泛光后处理实例。
 *
 * 用法（`render-session.ts`）：
 * ```ts
 * // 主场景照旧直画到画布（renderSkyPass）
 * fx.renderGlow(scene, camera);  // 只把加色光效渲到黑底缓冲
 * fx.overlay();                  // 模糊 + 加法叠加到画布
 * ```
 */
export class BloomPostFx {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly baseScene = new THREE.Scene();
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly baseQuad: THREE.Mesh;
  private readonly blurQuad: THREE.Mesh;
  private readonly blurMaterial: THREE.ShaderMaterial;
  private readonly brightMaterial: THREE.ShaderMaterial;
  private readonly overlayMaterial: THREE.ShaderMaterial;
  private glowTarget: THREE.WebGLRenderTarget;
  private nearTarget: THREE.WebGLRenderTarget;
  private nearScratch: THREE.WebGLRenderTarget;
  private farTarget: THREE.WebGLRenderTarget;
  private farScratch: THREE.WebGLRenderTarget;
  private width = 0;
  private height = 0;
  /** 已应用的光晕分辨率除数（`__vbspBloomDiv` 覆盖时用于触发重建）。 */
  private appliedGlowDiv = 2;
  private params: BloomParams;
  /** 深度预渲用的「只写深度」材质（光效层需要墙体深度才能被遮挡）。 */
  private readonly depthOnlyMaterial = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    blending: THREE.NoBlending,
    fog: false,
  });
  private readonly prevMask = new THREE.Layers();
  /** 深度代理专用场景（只放那张合并网格，预渲一趟 1 次 draw）。 */
  private readonly prepassScene = new THREE.Scene();
  /** 静态深度代理（单网格或空间分块组）；有它就代替「整场景 overrideMaterial 预渲」。 */
  private depthProxyRoot: THREE.Object3D | null = null;
  private depthProxyCells: Array<{ mesh: THREE.Mesh; box: THREE.Box3; tris: number; clusters: Uint16Array | null }> = [];
  /**
   * 光效层（含深度预渲）隔帧渲染：偶数帧重画，奇数帧复用上一帧的缓冲。
   *
   * 光晕是低频信号，160Hz 更新已经看不出差别；但这条链在视距 18000 时是 bloom 的主要
   * 开销（深度代理 + 光效层 80~140 draw + CPU 提交 ~0.7ms）。隔帧后平均省一半，
   * 观感差异只在快速移动时的一帧延迟（`.tmp` 下同机位 A/B 截图逐像素一致）。
   *
   * 帧预算控制器（task-33 C1）升到 1 级时改为每 4 帧一次（见 `renderGlow` 注释），A/B
   * 开关 `__vbspBloomBudgetCadence=false`。
   */
  private glowTick = 0;
  private hasRenderedGlow = false;
  private deferStreak = 0;
  /** 仅在 `renderGlow` 真正重画或 RT 尺寸变化后才重跑 bright + 4 趟模糊，复用帧直出 `blurScene`。 */
  private blurDirty = true;
  private readonly _sizeBuf = new THREE.Vector2();
  private readonly _glowFrustum = new THREE.Frustum();
  private readonly _glowProjScreen = new THREE.Matrix4();
  private readonly _glowSphere = new THREE.Sphere();
  private emptyGlowStreak = 0;

  /**
   * 本帧是否跳过整条光晕链（Tier2 `bloomDirect`）：`renderGlow` 开头判定，`overlay` 同帧共享。
   * 必须同帧共享这两次调用——只跳提取不跳叠加会残留上一帧光晕，只跳叠加又白做一趟提取。
   */
  private skipBloomThisFrame = false;
  /** 连续走捷径的帧数；恢复帧据此清零 `glowTick` 强制重画，避免叠加陈旧光晕。 */
  private bloomDirectStreak = 0;
  /**
   * 帧运行期上下文（T-P2-1）。`RenderSession` 在构造后调 `setFrameContext` 注入；
   * null = 还没接上，读预算/dt 时回落 `globalThis.__vbsp*` 逃生舱。
   */
  private frameCtx: RenderFrameContext | null = null;

  constructor(renderer: THREE.WebGLRenderer, params: BloomParams = DEFAULT_BLOOM_PARAMS) {
    this.renderer = renderer;
    this.params = { ...params };
    const type = renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this.glowTarget = this.makeTarget(type, true);
    this.nearTarget = this.makeTarget(type, false);
    this.nearScratch = this.makeTarget(type, false);
    this.farTarget = this.makeTarget(type, false);
    this.farScratch = this.makeTarget(type, false);
    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uDirection: { value: new THREE.Vector2(1, 0) } },
      vertexShader: VERTEX_SHADER,
      fragmentShader: BLUR_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.brightMaterial = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uThreshold: { value: BLOOM_THRESHOLD } },
      vertexShader: VERTEX_SHADER,
      fragmentShader: BRIGHT_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.overlayMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tBloomNear: { value: this.nearTarget.texture },
        tBloomFar: { value: this.farTarget.texture },
        uNearWeight: { value: params.nearWeight },
        uFarWeight: { value: params.farWeight },
        uStrength: { value: params.strength },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: OVERLAY_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      // 叠在已画好的画面上：加法混合 + 不写深度。
      blending: THREE.AdditiveBlending,
      transparent: true,
    });
    this.baseQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blurMaterial);
    this.baseQuad.frustumCulled = false;
    this.baseScene.add(this.baseQuad);
    this.blurQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.overlayMaterial);
    this.blurQuad.frustumCulled = false;
    this.blurScene.add(this.blurQuad);
  }

  private readonly blurScene = new THREE.Scene();

  private makeTarget(type: THREE.TextureDataType, withDepth: boolean): THREE.WebGLRenderTarget {
    const rt = new THREE.WebGLRenderTarget(1, 1, {
      type,
      colorSpace: THREE.NoColorSpace,
      depthBuffer: withDepth,
      stencilBuffer: false,
    });
    rt.texture.minFilter = THREE.LinearFilter;
    rt.texture.magFilter = THREE.LinearFilter;
    return rt;
  }

  /** 接上帧运行期上下文（T-P2-1）。传 null 断开，回到 globalThis 逃生舱读法。 */
  setFrameContext(ctx: RenderFrameContext | null): void {
    this.frameCtx = ctx;
  }

  /** 运行期改参数。 */
  setParams(params: Partial<BloomParams>): void {
    this.params = { ...this.params, ...params };
    (this.overlayMaterial.uniforms.uNearWeight as { value: number }).value = this.params.nearWeight;
    (this.overlayMaterial.uniforms.uFarWeight as { value: number }).value = this.params.farWeight;
    (this.overlayMaterial.uniforms.uStrength as { value: number }).value = this.params.strength;
  }

  get enabled(): boolean {
    return this.params.strength > 0;
  }

  get currentParams(): BloomParams {
    return { ...this.params };
  }

  /** 按渲染器绘制缓冲尺寸重建所有 RT（每帧调用，尺寸没变时是空操作）。 */
  ensureSize(): void {
    const size = this.renderer.getDrawingBufferSize(this._sizeBuf);
    const w = Math.max(1, Math.floor(size.x));
    const h = Math.max(1, Math.floor(size.y));
    const glowDiv = Math.max(1, Math.round(envPositiveNumber('__vbspBloomDiv', 2)));
    if (w === this.width && h === this.height && glowDiv === this.appliedGlowDiv) return;
    this.width = w;
    this.height = h;
    this.appliedGlowDiv = glowDiv;
    this.blurDirty = true;
    this.glowTick = 0;
    this.hasRenderedGlow = false;
    this.deferStreak = 0;
    // 光晕是低频信号，默认用半个分辨率（远处一层再降一半，两级模糊叠加）。
    // 终点机位实测双槽帧是 **GPU 填充**瓶颈（136 draw 的光效层 + 深度代理），降分辨率
    // 直接省填充；模糊半径按分辨率缩放，保持屏幕空间光晕范围不变（见 `blur()`）。
    const farDiv = glowDiv * 2;
    this.glowTarget.setSize(Math.max(1, w / glowDiv), Math.max(1, h / glowDiv));
    this.nearTarget.setSize(Math.max(1, w / glowDiv), Math.max(1, h / glowDiv));
    this.nearScratch.setSize(Math.max(1, w / glowDiv), Math.max(1, h / glowDiv));
    this.farTarget.setSize(Math.max(1, w / farDiv), Math.max(1, h / farDiv));
    this.farScratch.setSize(Math.max(1, w / farDiv), Math.max(1, h / farDiv));
  }

  /**
   * 快速判定当前视野内是否存在至少一个真正可见且未被裁剪的加色光效 mesh，
   * 并返回可见光效到相机的最大距离（无可见光效返回 `-1`；有不裁剪/无包围球光效返回 `Infinity`）。
   * 顺带刷新 `this._glowFrustum` 供后续深度代理分块剔除复用。
   */
  private visibleGlowMaxDist(camera: THREE.Camera, glowMeshes: readonly THREE.Object3D[]): number {
    if (glowMeshes.length === 0) return -1;
    let frustumReady = false;
    const ensureFrustum = (): void => {
      if (frustumReady) return;
      this._glowProjScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this._glowFrustum.setFromProjectionMatrix(this._glowProjScreen);
      frustumReady = true;
    };
    let maxDist = -1;
    const camPos = camera.position;
    for (let i = 0; i < glowMeshes.length; i++) {
      const obj = glowMeshes[i];
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (!cur.visible) break;
        cur = cur.parent;
      }
      if (cur) continue;
      const geom = (obj as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (geom && geom.drawRange && geom.drawRange.count === 0) continue;
      if (obj.frustumCulled !== false && geom) {
        if (!geom.boundingSphere && geom.getAttribute('position')) geom.computeBoundingSphere();
        const bs = geom.boundingSphere;
        if (bs) {
          ensureFrustum();
          this._glowSphere.copy(bs).applyMatrix4(obj.matrixWorld);
          if (!this._glowFrustum.intersectsSphere(this._glowSphere)) continue;
          const d = camPos.distanceTo(this._glowSphere.center) + this._glowSphere.radius;
          if (d > maxDist) maxDist = d;
          continue;
        }
      }
      ensureFrustum();
      maxDist = Number.POSITIVE_INFINITY;
    }
    return maxDist;
  }

  /**
   * 只画加色光效到黑底缓冲（相机层筛选；画完还原相机层与背景/雾）。
   *
   * **先做一遍深度预渲**：光效层单独渲染时缓冲里没有墙体的深度，否则隔着岩壁也能看到
   * 光柱/光球（用户报的「光效穿透实体、很远也看得到」）。所以先用只写深度的材质把整场景
   * 画一遍（跳过光效 mesh 本身，免得透明层互相写深度），再画光效层，让光效被实体正确遮挡。
   */
  renderGlow(
    scene: THREE.Scene,
    camera: THREE.Camera,
    glowMeshes?: readonly THREE.Object3D[],
    pvsRow?: Uint8Array | null,
  ): void {
    if (this.frameCtx) this.frameCtx.lastBloomPassMs = 0;
    if (!this.enabled) return;
    if (optimizeFlag('skipBloom')) {
      this.skipBloomThisFrame = true;
      this.bloomDirectStreak += 1;
      bloomDirectStats.skipped += 1;
      bloomDirectStats.streak = this.bloomDirectStreak;
      return;
    }
    // 预测预算（PB-3）：本帧预计超槽 / 高速弯中让路 ⇒ 整条光晕链直出。与 bloomDirect 同一恢复
    // 口径（连续计数 + 恢复帧清 glowTick 强制重画），避免叠加跳过期间的旧光晕。
    if (this.frameCtx?.predictiveActive && this.frameCtx.predSkipBloom) {
      this.skipBloomThisFrame = true;
      this.bloomDirectStreak += 1;
      bloomDirectStats.skipped += 1;
      bloomDirectStats.streak = this.bloomDirectStreak;
      return;
    }
    const maxGlowDist = glowMeshes !== undefined
      ? this.visibleGlowMaxDist(camera, glowMeshes)
      : Number.POSITIVE_INFINITY;
    if (maxGlowDist < 0) {
      this.skipBloomThisFrame = true;
      this.emptyGlowStreak += 1;
      const statsHost = globalThis as { __vbspBloomBlurStats?: { blurRuns: number; overlayRuns: number; emptySkips: number } };
      const stats = statsHost.__vbspBloomBlurStats ?? (statsHost.__vbspBloomBlurStats = { blurRuns: 0, overlayRuns: 0, emptySkips: 0 });
      stats.emptySkips += 1;
      return;
    }
    if (this.emptyGlowStreak > 0) {
      this.emptyGlowStreak = 0;
      this.glowTick = 0;
      this.blurDirty = true;
      this.hasRenderedGlow = false;
      this.deferStreak = 0;
    }
    // Tier2「优化处理」（2026-11-19）：帧预算紧张时整条光晕链让路。判定必须在最前面——
    // 省掉的是本帧的深度预渲 + 光效层提交 + 下帧 `overlay()` 的 bright/blur/overlay 三趟。
    // 主画面已由 `renderSkyPass` 整幅重画（含 clear）在画布上，跳过 = 直出：不黑屏、无残留。
    // 触发/恢复见 `bloomDirectSkip` 注释；逃生舱 `__vbspBloomDirectForce=false`，开关默认关。
    const level = budgetLevel(this.frameCtx);
    const dt = lastFrameDt(this.frameCtx);
    bloomDirectStats.level = level;
    bloomDirectStats.dtMs = +dt.toFixed(3);
    this.skipBloomThisFrame = bloomDirectSkip({
      flagOn: optimizeFlag('bloomDirect'),
      lastFrameDtMs: dt,
      budgetLevel: level,
      force: bloomDirectForce(),
    });
    if (this.skipBloomThisFrame) {
      this.bloomDirectStreak += 1;
      bloomDirectStats.skipped += 1;
      bloomDirectStats.streak = this.bloomDirectStreak;
      // 不推进 `glowTick`：恢复帧要按「刚重画」处理（见下面的恢复分支）。
      return;
    }
    bloomDirectStats.passes += 1;
    if (this.bloomDirectStreak > 0) {
      // 从捷径恢复的第一帧：清 cadence 计数、强制重画光效缓冲再叠加。否则 cadence 可能
      // 让 `overlay()` 叠上「跳过期间」的旧光晕（快速移动时是可见错位/拖影）。
      this.bloomDirectStreak = 0;
      this.glowTick = 0;
    }
    bloomDirectStats.streak = 0;
    // 隔帧：奇数帧直接复用上一帧画好的光效缓冲（见 glowTick 注释）。
    //
    // task-33 方案 C1 降级点①（本文件）：帧预算控制器升到 level>=1 时，把光效层从
    // 「隔帧（2）」降到「每 4 帧一次」；`overlay()` 仍每帧执行（只复用更旧的光晕缓冲）。
    // 依据（`.tmp/perf/frame_budget` 方案 L1，唯一有同构建 A/B 证据的一级）：
    // bloom 全关时 6.2ms 双槽帧占比 slow6 77.9%→53.3%、约省 0.35ms/帧；降到 1/4 是
    // 「保留光晕、只牺牲快速移动时的更新率」的折中。A/B：`__vbspBloomBudgetCadence=false`
    // 关掉按等级降级；`__vbspBloomCadence` 数值仍可强制指定（仅测量用）。
    const lvl = budgetLevel(this.frameCtx);
    // P3 低刷满帧：60Hz 屏 + 预算 L0（没有降级理由）且预测没要求让路时，光效层不再隔帧
    // （隔帧在 60Hz 上是 30fps 的光晕更新）。高刷屏 / 降级档保持原节拍；
    // `__vbspBloomBudgetCadence=false` 逃生舱仍优先。
    const lowRefreshFullFrame =
      this.frameCtx?.lowRefresh === true && lvl === 0 && this.frameCtx.predSkipBloom !== true;
    const budgetCadence = envDisabled('__vbspBloomBudgetCadence')
      ? 2
      : lowRefreshFullFrame ? 1 : lvl >= 2 ? 6 : lvl >= 1 ? 4 : 2;
    const cadence = Math.max(1, Math.round(envPositiveNumber('__vbspBloomCadence', budgetCadence)));
    const wantRedraw = this.glowTick % cadence === 0;
    const budgetEnabled = !envDisabled('__vbspBudgetOn');
    const forcedEveryFrame = envPositiveNumber('__vbspBloomCadence', 0) === 1;
    if (
      wantRedraw &&
      budgetEnabled &&
      !forcedEveryFrame &&
      this.hasRenderedGlow &&
      (this.frameCtx?.heavyPassUsed === true || dt > 4.6) &&
      this.deferStreak < 2
    ) {
      this.deferStreak += 1;
      return;
    }
    if (this.glowTick++ % cadence !== 0) return;
    this.deferStreak = 0;
    this.hasRenderedGlow = true;
    if (this.frameCtx) this.frameCtx.heavyPassUsed = true;
    // 预测预算（PB-3）：只实测本趟 renderGlow（深度预渲 + 光效层）；overlay 的模糊不计。
    const tBloomPass = performance.now();
    const skipDepth = envFlag('__vbspBloomSkipDepth');
    const background = scene.background;
    const fog = scene.fog;
    this.prevMask.mask = camera.layers.mask;
    scene.background = null;
    scene.fog = null;

    // ① 深度预渲：先把实体深度写进光效缓冲，后面的光效层才能被墙正确遮挡。
    //    有两套实现：
    //    - 有静态深度代理（`setDepthProxy`，正常载图后都有）：按视锥与最远可见光效距离剔除后绘制分块代理；
    //    - 没代理（例如别处单独用本类）：退回旧路径，整场景 overrideMaterial 画一遍。
    camera.layers.mask = 0xffffffff;
    this.renderer.setRenderTarget(this.glowTarget);
    this.renderer.autoClear = true;
    // 跳过深度预渲时必须保留上一帧深度：相机静止时深度内容仍然有效。
    this.renderer.clear(true, !skipDepth, false);
    if (!skipDepth && this.depthProxyRoot) {
      if (glowMeshes === undefined) {
        this._glowProjScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this._glowFrustum.setFromProjectionMatrix(this._glowProjScreen);
      }
      const maxDist = maxGlowDist + 64;
      const camPos = camera.position;
      let drawnCells = 0;
      let drawnTris = 0;
      let totalTris = 0;
      for (let i = 0; i < this.depthProxyCells.length; i++) {
        const cell = this.depthProxyCells[i];
        totalTris += cell.tris;
        let pvsOk = true;
        if (pvsRow && cell.clusters && cell.clusters.length > 0) {
          pvsOk = false;
          const cl = cell.clusters;
          for (let k = 0; k < cl.length; k++) {
            const cid = cl[k];
            if (cid < pvsRow.length && pvsRow[cid] === 1) {
              pvsOk = true;
              break;
            }
          }
        }
        const vis =
          pvsOk &&
          this._glowFrustum.intersectsBox(cell.box) &&
          (!Number.isFinite(maxDist) || cell.box.distanceToPoint(camPos) <= maxDist);
        cell.mesh.visible = vis;
        if (vis) {
          drawnCells++;
          drawnTris += cell.tris;
        }
      }
      (globalScope as { __vbspBloomDepthDrawn?: unknown }).__vbspBloomDepthDrawn = {
        drawnCells,
        totalCells: this.depthProxyCells.length,
        drawnTris,
        totalTris,
      };
      this.renderer.render(this.prepassScene, camera);
    } else if (skipDepth) {
      // 测量路径：跳过整张地图的深度预渲，光效层直接吃上一帧留下的深度。
    } else {
      const hidden: THREE.Object3D[] = [];
      for (const obj of glowMeshes ?? []) {
        if (obj.visible) {
          obj.visible = false;
          hidden.push(obj);
        }
      }
      const override = scene.overrideMaterial;
      scene.overrideMaterial = this.depthOnlyMaterial;
      this.renderer.render(scene, camera);
      scene.overrideMaterial = override;
      for (const obj of hidden) obj.visible = true;
    }

    // ② 光效层：只画 GLOW_LAYER，深度测试相对上面①写好的实体深度。
    //    必须先关 autoClear：render() 默认会清色/深度，一清就把①的预渲深度抹掉，
    //    遮挡等于没做（实测 bloom on/off 在岩壁后仍有 2–4% 差异）。
    camera.layers.set(GLOW_LAYER);
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    this.renderer.render(scene, camera);
    this.renderer.autoClear = prevAutoClear;
    camera.layers.mask = this.prevMask.mask;
    scene.background = background;
    scene.fog = fog;
    this.renderer.setRenderTarget(null);
    if (this.frameCtx) this.frameCtx.lastBloomPassMs = performance.now() - tBloomPass;
    this.blurDirty = true;
  }

  /** 亮部提取 + 两级模糊，最后加法叠加到画布。仅在 `glowTarget` 有更新时重跑前 6 趟模糊。 */
  overlay(destTarget: THREE.WebGLRenderTarget | null = null): void {
    if (!this.enabled) return;
    // 本帧判定在 `renderGlow` 开头算好（同帧两趟共享）：捷径帧连 bright/blur/overlay 三趟都不做。
    // 主画面已是本帧新画的（`renderSkyPass` 每帧 clear + 重画）⇒ 不黑屏；本帧未叠加 ⇒ 无残留。
    if (this.skipBloomThisFrame) return;
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    const statsHost = globalThis as { __vbspBloomBlurStats?: { blurRuns: number; overlayRuns: number; emptySkips: number } };
    const stats = statsHost.__vbspBloomBlurStats ?? (statsHost.__vbspBloomBlurStats = { blurRuns: 0, overlayRuns: 0, emptySkips: 0 });
    const tOverlay = this.frameCtx?.predictiveActive && this.blurDirty ? performance.now() : 0;
    if (this.blurDirty) {
      this.blurDirty = false;
      // 光效缓冲 → 亮部提取 + 1/2
      (this.brightMaterial.uniforms.tDiffuse as { value: THREE.Texture }).value = this.glowTarget.texture;
      this.baseQuad.material = this.brightMaterial;
      this.renderer.setRenderTarget(this.nearTarget);
      this.renderer.render(this.baseScene, this.quadCamera);
      // 近晕模糊
      this.blur(this.nearTarget);
      // 1/4 远晕
      (this.blurMaterial.uniforms.tDiffuse as { value: THREE.Texture }).value = this.nearTarget.texture;
      (this.blurMaterial.uniforms.uDirection as { value: THREE.Vector2 }).value.set(0, 0);
      this.renderer.setRenderTarget(this.farTarget);
      this.renderer.render(this.baseScene, this.quadCamera);
      this.blur(this.farTarget);
      stats.blurRuns += 1;
    }
    stats.overlayRuns += 1;
    // 叠加到画布或指定离屏呈现缓冲（加法混合；不清理已画好的画面）
    this.renderer.setRenderTarget(destTarget);
    this.renderer.render(this.blurScene, this.quadCamera);
    if (tOverlay > 0 && this.frameCtx) {
      this.frameCtx.lastBloomPassMs += performance.now() - tOverlay;
    }
    this.renderer.autoClear = prevAutoClear;
  }

  /**
   * 载图期预热全部深度代理分块 VBO，避免首飞进入新洞穴 PVS 区域时 GPU 现场上传几何造成抖动。
   */
  prewarmDepthProxy(camera: THREE.Camera): void {
    if (!this.enabled || !this.depthProxyRoot || this.depthProxyCells.length === 0) return;
    const prevTarget = this.renderer.getRenderTarget();
    const prevAutoClear = this.renderer.autoClear;
    for (let i = 0; i < this.depthProxyCells.length; i++) {
      const m = this.depthProxyCells[i].mesh;
      m.visible = true;
      m.frustumCulled = false;
    }
    this.renderer.setRenderTarget(this.glowTarget);
    this.renderer.autoClear = true;
    this.renderer.render(this.prepassScene, camera);
    for (let i = 0; i < this.depthProxyCells.length; i++) {
      this.depthProxyCells[i].mesh.frustumCulled = true;
    }
    this.renderer.autoClear = prevAutoClear;
    this.renderer.setRenderTarget(prevTarget);
  }

  private blur(target: THREE.WebGLRenderTarget): void {
    // 步长按分辨率除数缩放：div 越大同样像素数的模糊在屏幕空间越宽，乘 2/div 保持光晕半径。
    const stepScale = 2 / Math.max(1, this.appliedGlowDiv);
    const scratch = target === this.farTarget ? this.farScratch : this.nearScratch;
    (this.blurMaterial.uniforms.tDiffuse as { value: THREE.Texture }).value = target.texture;
    (this.blurMaterial.uniforms.uDirection as { value: THREE.Vector2 }).value.set((1 / target.width) * stepScale, 0);
    this.baseQuad.material = this.blurMaterial;
    this.renderer.setRenderTarget(scratch);
    this.renderer.render(this.baseScene, this.quadCamera);
    (this.blurMaterial.uniforms.tDiffuse as { value: THREE.Texture }).value = scratch.texture;
    (this.blurMaterial.uniforms.uDirection as { value: THREE.Vector2 }).value.set(0, (1 / target.height) * stepScale);
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.baseScene, this.quadCamera);
  }

  /**
   * 设置/替换静态深度代理（建图后调一次；换图时再传新的，`null` 表示退回整场景预渲）。
   * 代理对象会被放进内部专用场景，**不要**再挂到主场景里，否则会被正式渲染一遍。
   */
  setDepthProxy(obj: THREE.Object3D | null): void {
    if (this.depthProxyRoot === obj) return;
    if (this.depthProxyRoot) {
      this.prepassScene.remove(this.depthProxyRoot);
      const mats = new Set<THREE.Material>();
      this.depthProxyRoot.traverse((child) => {
        const m = child as THREE.Mesh;
        if (!m.isMesh) return;
        m.geometry?.dispose();
        const list = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of list) if (mat) mats.add(mat);
      });
      for (const mat of mats) mat.dispose();
    }
    this.depthProxyCells = [];
    this.depthProxyRoot = obj;
    if (obj) {
      obj.updateMatrixWorld(true);
      obj.traverse((child) => {
        const m = child as THREE.Mesh;
        if (!m.isMesh || !m.geometry) return;
        const geom = m.geometry as THREE.BufferGeometry;
        const pos = geom.getAttribute('position');
        if (!pos) return;
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (!geom.boundingBox) return;
        const box = geom.boundingBox.clone().applyMatrix4(m.matrixWorld);
        const tris = Math.floor((geom.index ? geom.index.count : pos.count) / 3);
        const clusters = (m.userData?.vbspDepthClusters as Uint16Array | undefined) ?? null;
        this.depthProxyCells.push({ mesh: m, box, tris, clusters });
      });
      this.prepassScene.add(obj);
    }
  }

  dispose(): void {
    this.setDepthProxy(null);
    this.glowTarget.dispose();
    this.nearTarget.dispose();
    this.nearScratch.dispose();
    this.farTarget.dispose();
    this.farScratch.dispose();
    this.blurMaterial.dispose();
    this.brightMaterial.dispose();
    this.overlayMaterial.dispose();
    (this.baseQuad.geometry as THREE.BufferGeometry).dispose();
    (this.blurQuad.geometry as THREE.BufferGeometry).dispose();
  }
}

/**
 * 把场景里所有「加色光效」mesh 切到 `GLOW_LAYER`，供泛光 pass 单独渲染。
 *
 * 判据是材质 `blending === AdditiveBlending`（光柱 rope/trail、env_laser、sparks、
 * 加色烟幕都属于这一类）；受光面、水面、天空不会被选中，所以亮岩石不会糊进泛光。
 * 例外：mesh 上标了 `userData.vbspNoGlow` 的不参与（例如细激光要「实」不要泛光）。
 * 装配完成后调用一次即可（`render-session.ts`）；命中 mesh 会填进 `out`（供深度预渲跳过），
 * 返回命中的 mesh 数，便于日志核对。
 */
export function markGlowMeshes(root: THREE.Object3D, out?: THREE.Object3D[]): number {
  let count = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.userData.vbspNoGlow) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const additive = mats.some((m) => m && (m as THREE.Material).blending === THREE.AdditiveBlending);
    if (!additive) return;
    mesh.layers.enable(GLOW_LAYER);
    out?.push(mesh);
    count += 1;
  });
  return count;
}

/**
 * 把场景里的实体几何合并成一张「只写深度」的代理网格，专供 bloom 光效层的遮挡预渲。
 *
 * 为什么需要：光效层单独渲染时缓冲里没有墙体深度，否则隔着岩壁也能看到光柱/光球
 * （用户报的「光效穿透实体」）。旧做法是每帧用 overrideMaterial 把整个场景再画一遍，
 * 视距 18000 时可见 400+ 块 ⇒ 400+ 次 draw、单独实测 1.94ms/帧，是 bloom 的大头。
 * 合并成一张静态代理后，预渲只剩 1 次 draw，且深度内容与原来一致（同样的三角形、
 * 同样的世界变换），观感不变。
 *
 * 注意：加色混合的光效自己不收进来（它们本来就不该写深度、也不该互相遮挡）；
 * 代理按「所有块都画」处理——PVS 剔掉的块本来就藏在实体后面，用它们挡光效与真实
 * 遮挡等价，不会出现「隔墙看到光」。
 */
export interface DepthProxyPvsQuery {
  getFaceCluster(face: number): number;
  getClusterAt?(pos: { x: number; y: number; z: number }): number;
}

export function buildDepthProxy(
  root: THREE.Object3D,
  pvs?: DepthProxyPvsQuery | null,
): { mesh: THREE.Object3D; vertices: number; triangles: number; cells: number } | null {
  root.updateWorldMatrix(true, true);
  interface DepthPart {
    geometry: THREE.BufferGeometry;
    matrix: THREE.Matrix4;
  }
  const parts: DepthPart[] = [];
  let vertexCount = 0;
  let indexCount = 0;
  let totalTris = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const partBox = new THREE.Box3();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    // 光效层（加色混合）及透明/不写深度的半透明材质不进深度代理，避免无谓写深度与过度绘制。
    if (mats.some((m) => m && (m as THREE.Material).blending === THREE.AdditiveBlending)) return;
    if (mats.every((m) => !m || (m as THREE.Material).transparent === true || (m as THREE.Material).depthWrite === false)) return;
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const position = geometry.getAttribute('position');
    if (!position || position.count === 0) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (geometry.boundingBox) {
      partBox.copy(geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
      if (partBox.min.x < minX) minX = partBox.min.x;
      if (partBox.min.y < minY) minY = partBox.min.y;
      if (partBox.min.z < minZ) minZ = partBox.min.z;
      if (partBox.max.x > maxX) maxX = partBox.max.x;
      if (partBox.max.y > maxY) maxY = partBox.max.y;
      if (partBox.max.z > maxZ) maxZ = partBox.max.z;
    }
    const index = geometry.getIndex();
    const count = index ? index.count : position.count;
    parts.push({ geometry, matrix: mesh.matrixWorld.clone() });
    vertexCount += position.count;
    indexCount += count;
    totalTris += Math.floor(count / 3);
  });
  if (vertexCount === 0 || indexCount === 0 || totalTris === 0) return null;

  const material = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    blending: THREE.NoBlending,
    fog: false,
  });
  const v = new THREE.Vector3();

  // 小场景（≤16k 三角）保持单网格即可；大场景拆成 8×2×8 空间块，按 PVS + 视锥 + 光效距离剔除。
  if (totalTris <= 16384) {
    const positions = new Float32Array(vertexCount * 3);
    const indices = new Uint32Array(indexCount);
    let vOff = 0;
    let iOff = 0;
    let base = 0;
    for (const part of parts) {
      const position = part.geometry.getAttribute('position') as THREE.BufferAttribute;
      const matrix = part.matrix;
      for (let i = 0; i < position.count; i++) {
        v.fromBufferAttribute(position, i).applyMatrix4(matrix);
        positions[vOff++] = v.x;
        positions[vOff++] = v.y;
        positions[vOff++] = v.z;
      }
      const index = part.geometry.getIndex();
      if (index) {
        for (let i = 0; i < index.count; i++) indices[iOff++] = base + index.getX(i);
      } else {
        for (let i = 0; i < position.count; i++) indices[iOff++] = base + i;
      }
      base += position.count;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = true;
    mesh.name = 'glow-depth-proxy';
    return { mesh, vertices: vertexCount, triangles: totalTris, cells: 1 };
  }

  const NX = 8;
  const NY = 2;
  const NZ = 8;
  const totalCells = NX * NY * NZ;
  const invX = NX / Math.max(1, maxX - minX);
  const invY = NY / Math.max(1, maxY - minY);
  const invZ = NZ / Math.max(1, maxZ - minZ);
  const cellCounts = new Uint32Array(totalCells);
  const cellClusterSets: Array<Set<number> | null> = pvs ? new Array(totalCells).fill(null) : [];
  const cellHasUnmapped = pvs ? new Uint8Array(totalCells) : null;
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const triCenter = new THREE.Vector3();

  const cellOf = (cx: number, cy: number, cz: number): number => {
    const ix = Math.max(0, Math.min(NX - 1, Math.floor((cx - minX) * invX)));
    const iy = Math.max(0, Math.min(NY - 1, Math.floor((cy - minY) * invY)));
    const iz = Math.max(0, Math.min(NZ - 1, Math.floor((cz - minZ) * invZ)));
    return (iz * NY + iy) * NX + ix;
  };

  for (const part of parts) {
    const position = part.geometry.getAttribute('position') as THREE.BufferAttribute;
    const faceAttr = pvs ? (part.geometry.getAttribute('_vbsp_face') as THREE.BufferAttribute | undefined) : undefined;
    const index = part.geometry.getIndex();
    const matrix = part.matrix;
    const tris = Math.floor((index ? index.count : position.count) / 3);
    for (let t = 0; t < tris; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      va.fromBufferAttribute(position, i0).applyMatrix4(matrix);
      vb.fromBufferAttribute(position, i1).applyMatrix4(matrix);
      vc.fromBufferAttribute(position, i2).applyMatrix4(matrix);
      const cx = (va.x + vb.x + vc.x) / 3;
      const cy = (va.y + vb.y + vc.y) / 3;
      const cz = (va.z + vb.z + vc.z) / 3;
      const c = cellOf(cx, cy, cz);
      cellCounts[c]++;
      if (pvs && cellHasUnmapped) {
        let cl = faceAttr ? pvs.getFaceCluster(faceAttr.getX(i0)) : -1;
        if (cl < 0 && pvs.getClusterAt) {
          triCenter.set(cx, cy, cz);
          cl = pvs.getClusterAt(triCenter);
        }
        if (cl >= 0 && cl < 0xffff) {
          let set = cellClusterSets[c];
          if (!set) {
            set = new Set<number>();
            cellClusterSets[c] = set;
          }
          set.add(cl);
        } else {
          cellHasUnmapped[c] = 1;
        }
      }
    }
  }

  const cellBuffers: Array<Float32Array | null> = new Array(totalCells).fill(null);
  const cellOffsets = new Uint32Array(totalCells);
  for (let c = 0; c < totalCells; c++) {
    if (cellCounts[c] > 0) cellBuffers[c] = new Float32Array(cellCounts[c] * 9);
  }

  for (const part of parts) {
    const position = part.geometry.getAttribute('position') as THREE.BufferAttribute;
    const index = part.geometry.getIndex();
    const matrix = part.matrix;
    const tris = Math.floor((index ? index.count : position.count) / 3);
    for (let t = 0; t < tris; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      va.fromBufferAttribute(position, i0).applyMatrix4(matrix);
      vb.fromBufferAttribute(position, i1).applyMatrix4(matrix);
      vc.fromBufferAttribute(position, i2).applyMatrix4(matrix);
      const c = cellOf((va.x + vb.x + vc.x) / 3, (va.y + vb.y + vc.y) / 3, (va.z + vb.z + vc.z) / 3);
      const buf = cellBuffers[c]!;
      let off = cellOffsets[c];
      buf[off++] = va.x; buf[off++] = va.y; buf[off++] = va.z;
      buf[off++] = vb.x; buf[off++] = vb.y; buf[off++] = vb.z;
      buf[off++] = vc.x; buf[off++] = vc.y; buf[off++] = vc.z;
      cellOffsets[c] = off;
    }
  }

  const group = new THREE.Group();
  group.name = 'glow-depth-proxy';
  group.matrixAutoUpdate = false;
  let cells = 0;
  for (let c = 0; c < totalCells; c++) {
    const buf = cellBuffers[c];
    if (!buf) continue;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(buf, 3));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = true;
    mesh.name = `glow-depth-cell-${c}`;
    if (pvs && cellHasUnmapped && !cellHasUnmapped[c]) {
      const set = cellClusterSets[c];
      if (set && set.size > 0) {
        mesh.userData.vbspDepthClusters = Uint16Array.from(set);
      }
    }
    group.add(mesh);
    cells++;
  }
  return { mesh: group, vertices: totalTris * 3, triangles: totalTris, cells };
}
