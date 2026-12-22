/** 三端渲染呈现档的唯一来源。 */
import { preferences, simulating } from '../../ts-shared/app/profile.js';
import { renderItemsFor } from './render-panel-spec.js';
import {
  LIGHTING_PRESENTATION_DEFAULTS,
  setExposure,
  setLightGamma,
  setAmbientScale,

  setLightingMode,
  setLightFloor,
  setFogMaxDensity,
  type LightingMode,
  type LightmapStage,
} from '../shader/lightmap-shader.js';

/** 迁移来源的共用存储键（只读取、不写入；`apps/**` 不得出现这个字面量）。 */
export const LEGACY_RENDER_PREFS_KEY = 'vbsp:renderPrefs';

/** 按端作用域的键前缀：实际键 = 前缀 + `<viewer|debug|game>`。 */
export const RENDER_PREFS_KEY_PREFIX = LEGACY_RENDER_PREFS_KEY + ':';

/** 三端作用域（每端一份档，互不影响）。 */
export type RenderPrefsScope = 'viewer' | 'debug' | 'game';
const SCOPES: readonly string[] = ['viewer', 'debug', 'game'];

/** 判不出所属端时的兜底作用域（只读默认档、不迁移）。 */
export const RENDER_PREFS_FALLBACK_SCOPE = 'shared';

let scopeCache: string | null = null;

/** 本端作用域：① 各端 `web/index.html` 注入的 `globalThis.__VBSP_APP__`（最可靠）；② URL 路径里的 `/viewer|/debug|/game` 段（dev 与部署都命中）；③ `'shared'`。 */
export function renderPrefsScope(): string {
  if (scopeCache) return scopeCache;
  let injected = '';
  try {
    const g = globalThis as { __VBSP_APP__?: unknown };
    if (typeof g.__VBSP_APP__ === 'string') injected = g.__VBSP_APP__;
  } catch {
    /* 无 globalThis：忽略 */
  }
  let fromPath = '';
  try {
    const m = /\/(viewer|debug|game)(?:\/|$)/.exec(location.pathname);
    if (m) fromPath = m[1];
  } catch {
    /* 无 location（worker 等）：忽略 */
  }
  scopeCache = SCOPES.includes(injected) ? injected : SCOPES.includes(fromPath) ? fromPath : RENDER_PREFS_FALLBACK_SCOPE;
  return scopeCache;
}

/** 本端的存储键（`vbsp:renderPrefs:<scope>`）。 */
export function renderPrefsKey(): string {
  return RENDER_PREFS_KEY_PREFIX + renderPrefsScope();
}

/** 结构版本：字段增删时递增；版本不符按「丢弃存档、用默认档」处理（与面板偏好同口径）。 */
export const RENDER_PREFS_VERSION = 8;

/** 只读兼容的旧键（迁移来源；待不再需要迁移旧存档后可删）：[0] = game 面板旧档（game 作用域迁移用）。 */
export const LEGACY_PREFS_KEYS = ['vbsp:panelPrefs', 'vbsp:uiPrefs'] as const;

/** 画质档（与 `scene/texture-quality.ts` 的 mosaic 数据源选择同义）。 */
export type TextureQualityPref = 'original' | 'mini';

/** 呈现档（静态光照三档 + 模式）。 */
export interface RenderLightingPrefs {
  exposure: number;
  lightGamma: number;
  ambientScale: number;
  mode: LightingMode;
}

/** 面板可调、但不属于既有四段的渲染项。 */
export interface RenderExtrasPrefs {
  lightFloor: number;
  propCubeGain: number;
  bumpStrength: number;
  bumpDetail: number;
  fogMaxDensity: number;
  /** 雾浓度倍率：>1 更浓。 */
  fogScale: number;
  nearPlaneScale: number;
}

export const RENDER_EXTRAS_DEFAULTS: RenderExtrasPrefs = {
  lightFloor: 0,
  propCubeGain: 2.44,
  bumpStrength: 0.35,
  bumpDetail: 0.6,
  fogMaxDensity: 0,
  fogScale: 1,
  nearPlaneScale: 1,
};

/** 电影级后处理档（仅 debug 面板开放，全部 live 即时生效）。 */
export interface RenderPostFxPrefs {
  enabled: boolean;
  autoExposure: boolean;
  keyValue: number;
  colorCorrection: boolean;
  bloomGain: number;
  ssao: number;
  vignette: number;
  godRays: number;
  mie: number;
  agx: boolean;
}

export const RENDER_POST_FX_DEFAULTS: RenderPostFxPrefs = {
  enabled: true,
  autoExposure: true,
  keyValue: 0.18,
  colorCorrection: true,
  bloomGain: 1.0,
  ssao: 0,
  vignette: 0,
  godRays: 0,
  mie: 0,
  agx: false,
};

export interface RenderPresentPrefs {
  antialias: boolean;
}

export const RENDER_PRESENT_DEFAULTS: RenderPresentPrefs = {
  antialias: false,
};

/** debug 端「排查开关」档。 */
export interface RenderDebugPrefs {
  lightmapStage: LightmapStage;
  outputGamma22: boolean;
  vertexLightingOff: boolean;
  bumpOff: boolean;
  worldTransitionOff: boolean;
  envMapAll: boolean;
  lightView: 'normal' | 'albedo' | 'lightmap';
  texLinear: boolean;
  fullbrightNames: string;
}

export const RENDER_DEBUG_DEFAULTS: RenderDebugPrefs = {
  lightmapStage: 'auto',
  outputGamma22: true,
  vertexLightingOff: false,
  bumpOff: false,
  worldTransitionOff: false,
  envMapAll: false,
  lightView: 'normal',
  texLinear: false,
  fullbrightNames: '',
};

/** 全部合法光照阶段（与 `lightmap-shader.ts` 的 `LightmapStage` 同集合；用于归一到合法值）。 */
const LIGHTMAP_STAGES: readonly LightmapStage[] = ['auto', 'off', 'broken', 'native', 'channel0', 'channel1', 'noinject'];

export interface RenderPrefs {
  version: number;
  lighting: RenderLightingPrefs;
  textureQuality: TextureQualityPref;
  culling: { distance: number; pvs: boolean };
  camera: { fov: number };
  extras: RenderExtrasPrefs;
  postFx: RenderPostFxPrefs;
  present: RenderPresentPrefs;
  debug: RenderDebugPrefs;
}

/** 写入用补丁（逐段合并，缺省字段保持原值）。 */
export interface RenderPrefsPatch {
  lighting?: Partial<RenderLightingPrefs>;
  textureQuality?: TextureQualityPref;
  culling?: Partial<RenderPrefs['culling']>;
  camera?: Partial<RenderPrefs['camera']>;
  extras?: Partial<RenderExtrasPrefs>;
  postFx?: Partial<RenderPostFxPrefs>;
  present?: Partial<RenderPresentPrefs>;
  debug?: Partial<RenderDebugPrefs>;
}

/** 相机 FOV 默认值（度，垂直 vFOV）：73.74° = 起源 `fov_desired 90`（4:3 基准水平 90° → 16:9 水平 106.26°）。 */
export const RENDER_DEFAULT_FOV = 73.74;

/** 剔除距离默认值：0 = 自动（PVS 开 = 18000 HU 的距离场，PVS 关 = `maxDim × 0.25`）。 */
export const RENDER_DEFAULT_CULL_DISTANCE = 0;

/** PVS 剔除默认值：开。 */
export const RENDER_DEFAULT_PVS = true;

/** 共享层默认档（唯一来源是 `LIGHTING_PRESENTATION_DEFAULTS`，本函数只补 mode 与其余档位）。 */
export function defaultRenderPrefs(): RenderPrefs {
  return {
    version: RENDER_PREFS_VERSION,
    lighting: {
      ...LIGHTING_PRESENTATION_DEFAULTS,
      mode: 'baked',
    },
    textureQuality: 'original',
    culling: { distance: RENDER_DEFAULT_CULL_DISTANCE, pvs: RENDER_DEFAULT_PVS },
    camera: { fov: RENDER_DEFAULT_FOV },
    extras: { ...RENDER_EXTRAS_DEFAULTS },
    postFx: { ...RENDER_POST_FX_DEFAULTS },
    present: { ...RENDER_PRESENT_DEFAULTS },
    debug: { ...RENDER_DEBUG_DEFAULTS },
  };
}

const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);

const stage = (v: unknown, fallback: LightmapStage): LightmapStage =>
  typeof v === 'string' && (LIGHTMAP_STAGES as readonly string[]).includes(v) ? (v as LightmapStage) : fallback;

const quality = (v: unknown, fallback: TextureQualityPref): TextureQualityPref =>
  v === 'original' || v === 'mini' ? v : fallback;

/** 把任意来源（localStorage 存档 / 旧键）归一到合法结构：缺项与类型不符一律回落默认值。 */
function normalize(raw: unknown): RenderPrefs {
  const d = defaultRenderPrefs();
  const o = (raw ?? {}) as Record<string, unknown>;
  const l = (o.lighting ?? {}) as Record<string, unknown>;
  const c = (o.culling ?? {}) as Record<string, unknown>;
  const cam = (o.camera ?? {}) as Record<string, unknown>;
  const ex = (o.extras ?? {}) as Record<string, unknown>;
  const pf = (o.postFx ?? {}) as Record<string, unknown>;
  const pr = (o.present ?? {}) as Record<string, unknown>;
  const db = (o.debug ?? {}) as Record<string, unknown>;
  return {
    version: RENDER_PREFS_VERSION,
    lighting: {
      exposure: num(l.exposure, d.lighting.exposure),
      lightGamma: num(l.lightGamma, d.lighting.lightGamma),
      ambientScale: num(l.ambientScale, d.lighting.ambientScale),
      mode: l.mode === 'texture' ? 'texture' : 'baked',
    },
    textureQuality: quality(o.textureQuality, d.textureQuality),
    culling: { distance: num(c.distance, d.culling.distance), pvs: bool(c.pvs, d.culling.pvs) },
    camera: { fov: num(cam.fov, d.camera.fov) },
    extras: {
      lightFloor: num(ex.lightFloor, d.extras.lightFloor),
      propCubeGain: num(ex.propCubeGain, d.extras.propCubeGain),
      bumpStrength: num(ex.bumpStrength, d.extras.bumpStrength),
      bumpDetail: num(ex.bumpDetail, d.extras.bumpDetail),
      fogMaxDensity: num(ex.fogMaxDensity, d.extras.fogMaxDensity),
      fogScale: num(ex.fogScale, d.extras.fogScale) > 0 ? num(ex.fogScale, d.extras.fogScale) : d.extras.fogScale,
      // 缩放系数必须为正，否则 near 会退化成 0/负值把整个场景裁掉
      nearPlaneScale: num(ex.nearPlaneScale, d.extras.nearPlaneScale) > 0 ? num(ex.nearPlaneScale, d.extras.nearPlaneScale) : d.extras.nearPlaneScale,
    },
    postFx: {
      enabled: bool(pf.enabled, d.postFx.enabled),
      autoExposure: bool(pf.autoExposure, d.postFx.autoExposure),
      keyValue: num(pf.keyValue, d.postFx.keyValue) > 0 ? num(pf.keyValue, d.postFx.keyValue) : d.postFx.keyValue,
      colorCorrection: bool(pf.colorCorrection, d.postFx.colorCorrection),
      bloomGain: Math.max(0, num(pf.bloomGain, d.postFx.bloomGain)),
      ssao: Math.max(0, num(pf.ssao, d.postFx.ssao)),
      vignette: Math.max(0, num(pf.vignette, d.postFx.vignette)),
      godRays: Math.max(0, num(pf.godRays, d.postFx.godRays)),
      mie: Math.max(0, num(pf.mie, d.postFx.mie)),
      agx: bool(pf.agx, d.postFx.agx),
    },
    present: {
      antialias: bool(pr.antialias, d.present.antialias),
    },
    debug: {
      lightmapStage: stage(db.lightmapStage, d.debug.lightmapStage),
      outputGamma22: bool(db.outputGamma22, d.debug.outputGamma22),
      vertexLightingOff: bool(db.vertexLightingOff, d.debug.vertexLightingOff),
      bumpOff: bool(db.bumpOff, d.debug.bumpOff),
      worldTransitionOff: bool(db.worldTransitionOff, d.debug.worldTransitionOff),
      envMapAll: bool(db.envMapAll, d.debug.envMapAll),
      // 兼容拆分存储的两个布尔开关（`albedoOnly` / `lightmapOnly`）；两者冲突或已有 `lightView` 时以 `lightView` 为准，否则恢复正常材质。
      lightView: db.lightView === 'albedo' || db.lightView === 'lightmap' ? db.lightView
        : db.lightView === undefined && db.albedoOnly === true && !db.lightmapOnly ? 'albedo'
        : db.lightView === undefined && db.lightmapOnly === true && !db.albedoOnly ? 'lightmap' : 'normal',
      texLinear: bool(db.texLinear, d.debug.texLinear),
      fullbrightNames: typeof db.fullbrightNames === 'string' ? db.fullbrightNames : d.debug.fullbrightNames,
    },
  };
}

/** 存档档的内存缓存（按键区分）与落盘合并。 */
const FLUSH_MS = 180;
let cacheKey: string | null = null;
let cachePrefs: RenderPrefs | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let cachedFpPrefs: RenderPrefs | null = null;
let cachedFpValue = '';
let deepLinkSearch: string | null = null;
let deepLinkCached: RenderPrefs | null = null;

function cacheFor(): RenderPrefs | null {
  return cacheKey === renderPrefsKey() ? cachePrefs : null;
}

function putCache(p: RenderPrefs): void {
  cacheKey = renderPrefsKey();
  cachePrefs = p;
  if (p !== cachedFpPrefs) cachedFpPrefs = null;
}

/** 立刻落盘（迁移这类一次性写入走它，避免「写完就关页面」丢掉）。 */
function writeRawNow(p: RenderPrefs): void {
  putCache(p);
  try {
    const scope = renderPrefsScope();
    const raw = readRaw(renderPrefsKey()) as Partial<RenderPrefs> | null;
    const stored = raw?.version === RENDER_PREFS_VERSION ? normalize(raw) : defaultRenderPrefs();
    preferences().setItem(renderPrefsKey(), JSON.stringify(projectRenderPrefs(scope, p, stored)));
  } catch (err) {
    console.warn('[render-prefs] 保存失败:', err);
  }
}

/** 渲染 Worker 启动/同步用：直接把主线程快照写入内存缓存，不碰 localStorage。 */
export function seedRenderPrefsCache(p: RenderPrefs): void {
  putCache(p);
}

/** 合并落盘：180ms 内的连续写入只落最后一次。 */
export function flushRenderPrefs(): void {
  if (flushTimer === null) return;
  clearTimeout(flushTimer);
  flushTimer = null;
  if (cachePrefs) writeRawNow(cachePrefs);
}

function readRaw(key: string): unknown {
  try {
    const raw = preferences().getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch (err) {
    console.warn('[render-prefs] 读取 ' + key + ' 失败:', err);
    return null;
  }
}

function writeRaw(p: RenderPrefs): void {
  putCache(p);
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(flushRenderPrefs, FLUSH_MS);
}

// 页面隐藏/卸载时把合并中的最后一次写入冲出去（不依赖 beforeunload 是否弹框）
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('pagehide', flushRenderPrefs);
  globalThis.addEventListener('visibilitychange', () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushRenderPrefs();
  });
  globalThis.addEventListener('storage', (e) => {
    const ev = e as { key?: string | null };
    if (!simulating && (ev.key === null || ev.key === undefined || ev.key === renderPrefsKey())) {
      cacheKey = null;
      cachePrefs = null;
      cachedFpPrefs = null;
    }
  });
}

/** `ambientScale === 0` 复位：0 本身是合法的滑块位置，但旧共用档里被置 0 会传染三端（prop 全黑），故加载时按污染复位。 */
function repairPoisonedLighting(p: RenderPrefs): { prefs: RenderPrefs; repaired: boolean } {
  if (p.lighting.ambientScale !== 0) return { prefs: p, repaired: false };
  return {
    prefs: { ...p, lighting: { ...p.lighting, ambientScale: defaultRenderPrefs().lighting.ambientScale } },
    repaired: true,
  };
}

/** 旧档迁移（只有 game 作用域会真的搬）：旧共用键 → 面板旧档 `vbsp:panelPrefs` → null（默认档）。 */
function migrateLegacy(): RenderPrefs | null {
  if (renderPrefsScope() !== 'game') return null;
  const shared = readRaw(LEGACY_RENDER_PREFS_KEY) as Record<string, unknown> | null;
  if (shared && shared.version === RENDER_PREFS_VERSION) {
    const { prefs, repaired } = repairPoisonedLighting(normalize(shared));
    writeRawNow(prefs); // 迁移是一次性写入：立刻落盘
    console.info(
      '[render-prefs] 已把旧共用键 ' + LEGACY_RENDER_PREFS_KEY + ' 迁移到 ' + renderPrefsKey() +
        (repaired ? '（ambientScale=0 判为污染，已复位 ' + prefs.lighting.ambientScale + '）' : ''),
    );
    return prefs;
  }
  return migrateGamePanelPrefs();
}

/** game 面板旧档里语义相同的字段：lighting / hud.fov / hud.renderDistance / texture.quality。 */
function migrateGamePanelPrefs(): RenderPrefs | null {
  const panel = readRaw(LEGACY_PREFS_KEYS[0]) as Record<string, unknown> | null;
  if (!panel) return null;
  const base = defaultRenderPrefs();
  let touched = false;
  const section = (o: Record<string, unknown> | null, name: string): Record<string, unknown> => {
    const s = o && o[name];
    return s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
  };
  const panelLighting = section(panel, 'lighting');
  if (Object.keys(panelLighting).length) {
    base.lighting = normalize({ lighting: panelLighting }).lighting;
    touched = true;
  }
  const panelHud = section(panel, 'hud');
  if (panelHud.fov !== undefined) {
    base.camera.fov = num(panelHud.fov, base.camera.fov);
    touched = true;
  }
  if (panelHud.renderDistance !== undefined) {
    base.culling.distance = num(panelHud.renderDistance, base.culling.distance);
    touched = true;
  }
  const panelTexture = section(panel, 'texture');
  if (panelTexture.quality !== undefined) {
    base.textureQuality = quality(panelTexture.quality, base.textureQuality);
    touched = true;
  }
  if (!touched) return null;
  const { prefs, repaired } = repairPoisonedLighting(base);
  writeRaw(prefs);
  console.info(
    '[render-prefs] 已从 ' + LEGACY_PREFS_KEYS[0] + ' 迁移呈现档到 ' + renderPrefsKey() +
      (repaired ? '（ambientScale=0 判为污染，已复位 ' + prefs.lighting.ambientScale + '）' : ''),
  );
  return prefs;
}

/** 加载时只覆盖开放项；保存时把未开放项留在旧档中，便于回退。只在缓存边界执行。 */
export function projectRenderPrefs(scope: string, source: RenderPrefs, base = defaultRenderPrefs()): RenderPrefs {
  if (scope !== 'game' && scope !== 'viewer') return source;
  for (const item of renderItemsFor(scope)) {
    if (!item.pref) continue;
    let value = readPrefsPath(source, item.pref);
    if (typeof value === 'number') value = Math.max(item.min ?? -Infinity, Math.min(item.max ?? Infinity, value));
    const patch = prefsPathPatch(item.pref, value);
    if (patch.textureQuality) base.textureQuality = patch.textureQuality;
    for (const section of ['camera', 'lighting', 'culling', 'extras', 'postFx', 'present'] as const) {
      if (patch[section]) Object.assign(base[section], patch[section]);
    }
  }
  return base;
}

function loadStored(): RenderPrefs {
  const cached = cacheFor();
  if (cached) return cached; // 内存缓存优先：拖动中的最新值不必等落盘
  const raw = readRaw(renderPrefsKey()) as Record<string, unknown> | null;
  let p: RenderPrefs;
  if (raw && raw.version === RENDER_PREFS_VERSION) {
    p = normalize(raw);
  } else {
    if (raw) console.warn('[render-prefs] 存档版本 ' + String(raw.version) + ' ≠ ' + RENDER_PREFS_VERSION + '，改用默认档');
    p = migrateLegacy() ?? defaultRenderPrefs();
  }
  p = projectRenderPrefs(renderPrefsScope(), p);
  putCache(p);
  return p;
}

/** 深链覆盖的查询参数名：`?prefs=default` 或 `?prefs=<base64(JSON)>`（D1=A）。 */
export const RENDER_PREFS_QUERY = 'prefs';

/** 取档来源（诊断行与三端一致性门禁据此判断覆盖是否真的生效）。 */
let deepLinkActive = false;

/** base64（标准与 URL 安全两种字符集都收）→ UTF-8 文本。 */
function decodeBase64(b64: string): string {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** 深链覆盖：`?prefs=default` 强制默认档；`?prefs=<base64(JSON)>` 强制指定档（经 `normalize` 归一）。 */
function deepLinkPrefs(): RenderPrefs | null {
  if (typeof location === 'undefined' || typeof atob !== 'function') {
    deepLinkActive = false;
    return null;
  }
  const search = location.search;
  if (search === deepLinkSearch) {
    deepLinkActive = deepLinkCached !== null;
    return deepLinkCached;
  }
  deepLinkSearch = search;
  let raw: string | null = null;
  try { raw = new URLSearchParams(search).get(RENDER_PREFS_QUERY); } catch {
    deepLinkCached = null;
    deepLinkActive = false;
    return null;
  }
  if (!raw) {
    deepLinkCached = null;
    deepLinkActive = false;
    return null;
  }
  if (raw === 'default') {
    deepLinkCached = defaultRenderPrefs();
    deepLinkActive = true;
    return deepLinkCached;
  }
  try {
    const p = normalize(JSON.parse(decodeBase64(raw)) as unknown);
    deepLinkCached = p;
    deepLinkActive = true;
    return p;
  } catch (err) {
    console.warn('[render-prefs] ?' + RENDER_PREFS_QUERY + '= 解析失败，忽略深链覆盖:', err);
    deepLinkCached = null;
    deepLinkActive = false;
    return null;
  }
}

/** 取生效档：深链覆盖优先，其次存档档。 */
function load(): RenderPrefs {
  return deepLinkPrefs() ?? loadStored();
}

/** 档指纹：四段生效值归一后的 FNV-1a 32 位短哈希（8 位十六进制，三端同格式）。 */
export function renderPrefsFingerprint(p: RenderPrefs): string {
  const key = JSON.stringify([
    p.lighting.exposure, p.lighting.lightGamma, p.lighting.ambientScale, p.lighting.mode,
    p.textureQuality,
    p.culling.distance, p.culling.pvs,
    p.camera.fov,
    p.extras.lightFloor, p.extras.propCubeGain, p.extras.bumpStrength,
    p.extras.bumpDetail, p.extras.fogMaxDensity, p.extras.fogScale, p.extras.nearPlaneScale,
    p.postFx.enabled, p.postFx.autoExposure, p.postFx.keyValue, p.postFx.colorCorrection,
    p.postFx.bloomGain, p.postFx.ssao, p.postFx.vignette, p.postFx.godRays, p.postFx.mie, p.postFx.agx,
    p.present.antialias,
    p.debug.lightmapStage, p.debug.outputGamma22, p.debug.vertexLightingOff, p.debug.bumpOff,
    p.debug.worldTransitionOff, p.debug.envMapAll, p.debug.lightView, p.debug.texLinear, p.debug.fullbrightNames,
  ]);
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

let logged = false;

/** 读生效档。首次调用会打一行三端逐字相同的生效值（页面级一次，用于判据比对）。注意：读是纯函数式的（不做隐式落盘）；落盘只发生在 `writeRenderPrefs` 与旧键迁移。 */
export function readRenderPrefs(): RenderPrefs {
  const p = load();
  if (!logged) {
    logged = true;
    console.info(describeRenderPrefs(p));
  }
  if (p !== cachedFpPrefs) {
    cachedFpValue = renderPrefsFingerprint(p);
    cachedFpPrefs = p;
  }
  const g = globalThis as { __vbspRenderPrefsFp?: string; __vbspRenderPrefsSource?: string };
  g.__vbspRenderPrefsFp = cachedFpValue;
  g.__vbspRenderPrefsSource = deepLinkActive ? 'deep-link' : 'storage';
  return p;
}

/** 写入（逐段合并）并返回落盘后的完整档；调用方只有代表用户写入的那一端（game 面板 / debug 画质档）。 */
export function writeRenderPrefs(patch: RenderPrefsPatch): RenderPrefs {
  const cur = loadStored(); // 深链覆盖不落盘：写入一律以存档档为基准
  const next = projectRenderPrefs(renderPrefsScope(), normalize({
    ...cur,
    ...patch,
    lighting: { ...cur.lighting, ...(patch.lighting ?? {}) },
    culling: { ...cur.culling, ...(patch.culling ?? {}) },
    camera: { ...cur.camera, ...(patch.camera ?? {}) },
    extras: { ...cur.extras, ...(patch.extras ?? {}) },
    postFx: { ...cur.postFx, ...(patch.postFx ?? {}) },
    present: { ...cur.present, ...(patch.present ?? {}) },
    debug: { ...cur.debug, ...(patch.debug ?? {}) },
  }));
  if (patch.present !== undefined) writeRawNow(next);
  else writeRaw(next);
  return next;
}

/** 把档里的静态光照项施加到共享着色器（三端 init 的唯一调用点）。 */
export function applyRenderPrefs(p: RenderPrefs): void {
  applyLightingPresentation(p.lighting);
  setLightingMode(p.lighting.mode);
  applyRenderExtras(p.extras);
  applyRenderPostFx(p.postFx);
}

/** 把后处理档实时写入 `CinematicPostFx` 读取的全局配置槽。 */
export function applyRenderPostFx(pf: RenderPostFxPrefs): void {
  const g = globalThis as Record<string, unknown>;
  g.__vbspCinematicPostFx = pf.enabled;
  g.__vbspAutoExposure = pf.autoExposure;
  g.__vbspColorCorrection = pf.colorCorrection;
  g.__vbspPostFxPrefs = {
    keyValue: pf.keyValue,
    bloomGain: pf.bloomGain,
    ssao: pf.ssao,
    vignette: pf.vignette,
    godRays: pf.godRays,
    mie: pf.mie,
    agx: pf.agx,
  };
}

/** 施加 `extras`：有 setter 的走 setter（`lightFloor` / `fogMaxDensity`），只有 global 覆盖口的（`propCubeGain` / `bumpStrength` / `bumpDetail`）写 globalThis——它们本来就在「加载前注入」这一层，面板改完提示「需重新加载地图」即可生效；`nearPlaneScale` 无全局口，由相机侧每帧读档。 */
export function applyRenderExtras(e: RenderExtrasPrefs): void {
  setLightFloor(e.lightFloor);
  setFogMaxDensity(e.fogMaxDensity);
  const g = globalThis as {
    __vbspPropCubeGain?: number;
    __vbspBumpStrength?: number;
    __vbspBumpDetail?: number;
  };
  g.__vbspPropCubeGain = e.propCubeGain;
  g.__vbspBumpStrength = e.bumpStrength;
  g.__vbspBumpDetail = e.bumpDetail;
  // 雾浓度倍率：场景雾由 scene-environment 装配，那边会挂一个即时应用钩子（换场景时重新挂）
  const hook = (globalThis as { __vbspApplyFogScale?: (v: number) => void }).__vbspApplyFogScale;
  if (typeof hook === 'function') hook(e.fogScale);
}

/** 面板用：按 \`a.b\` 路径读档字段（读不到时返回 0，控件至少不会是 NaN）。有它面板就不必各写一份「路径 → 字段」的映射（三端同一份规格表）。 */
export function readPrefsPath(p: RenderPrefs, path: string): number | boolean | string {
  const o = p as unknown as Record<string, unknown>;
  const dot = path.indexOf('.');
  if (dot < 0) {
    const v = o[path];
    return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? v : 0;
  }
  const seg = o[path.slice(0, dot)] as Record<string, unknown> | undefined;
  const v = seg ? seg[path.slice(dot + 1)] : undefined;
  return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? v : 0;
}

/** 面板用：按 \`a.b\` 路径生成写补丁（四段之外的顶层字段按 textureQuality 处理）。 */
export function prefsPathPatch(path: string, value: number | boolean | string): RenderPrefsPatch {
  const dot = path.indexOf('.');
  if (dot < 0) return { textureQuality: value } as RenderPrefsPatch;
  const key = path.slice(0, dot);
  const leaf = path.slice(dot + 1);
  if (key === 'lighting') return { lighting: { [leaf]: value } as never };
  if (key === 'culling') return { culling: { [leaf]: value } as never };
  if (key === 'camera') return { camera: { [leaf]: value } as never };
  if (key === 'postFx') return { postFx: { [leaf]: value } as never };
  if (key === 'present') return { present: { [leaf]: value } as never };
  if (key === 'debug') return { debug: { [leaf]: value } as never };
  return { extras: { [leaf]: value } as never };
}

/** debug 排查开关的单行摘要（只列非默认项；默认档返回空串），供 `describeRenderPrefs` 的真机核对用。 */
function debugSwitchesSummary(d: RenderDebugPrefs): string {
  const parts: string[] = [];
  if (d.lightmapStage !== RENDER_DEBUG_DEFAULTS.lightmapStage) parts.push('stage=' + d.lightmapStage);
  if (d.outputGamma22 !== RENDER_DEBUG_DEFAULTS.outputGamma22) parts.push('g22=' + (d.outputGamma22 ? 'on' : 'off'));
  if (d.vertexLightingOff) parts.push('noVLight');
  if (d.bumpOff) parts.push('noBump');
  if (d.worldTransitionOff) parts.push('noWorldTrans');
  if (d.envMapAll) parts.push('envAll');
  if (d.lightView !== 'normal') parts.push('view=' + d.lightView);
  if (d.texLinear) parts.push('texLinear');
  if (d.fullbrightNames) parts.push('fullbright=' + d.fullbrightNames);
  return parts.join(',');
}

/** 生效值的单行描述（三端同格式；判据直接比对这一行）。 */
export function describeRenderPrefs(p: RenderPrefs): string {
  const l = p.lighting;
  return (
    '[render-prefs] 生效：exposure=' +
    l.exposure +
    ' lightGamma=' +
    l.lightGamma +
    ' ambientScale=' +
    l.ambientScale +
    ' mode=' +
    l.mode +
    ' quality=' +
    p.textureQuality +
    ' fov=' +
    p.camera.fov +
    ' cull=' +
    p.culling.distance +
    '（0=自动） pvs=' +
    (p.culling.pvs ? 'on' : 'off') +
    ' fp=' +
    renderPrefsFingerprint(p) +
    ' lightFloor=' +
    p.extras.lightFloor +
    ' cubeGain=' +
    p.extras.propCubeGain +
    ' bump=' +
    p.extras.bumpStrength +
    '/' +
    p.extras.bumpDetail +
    ' fogMax=' +
    p.extras.fogMaxDensity +
    ' fogScale=' +
    p.extras.fogScale +
    ' nearScale=' +
    p.extras.nearPlaneScale +
    (p.present.antialias ? ' aa=on' : ' aa=off') +
    ' source=' +
    (deepLinkActive ? 'deep-link' : 'storage') +
    // debug 排查开关只列「非默认」项，便于真机核对「改了之后刷新还在不在」
    ' dbg=' +
    (debugSwitchesSummary(p.debug) || '-') +
    ' scope=' +
    renderPrefsScope()
  );
}

/** 把 debug 排查开关装回 globalThis（必须在渲染器建材质前调用——这些都是材质编译期读取的口）。 */
export function applyRenderDebugSwitches(d: RenderDebugPrefs): void {
  const g = globalThis as Record<string, unknown>;
  if (d.lightmapStage === 'auto') delete g.__vbspLightmapStage;
  else g.__vbspLightmapStage = d.lightmapStage;
  // 布尔项显式写：实现里多处判 `=== true` / `=== false`，「未设置」与「关」语义不同必须能区分
  g.__vbspOutputGamma22 = d.outputGamma22;
  g.__vbspVertexLightingOff = d.vertexLightingOff;
  g.__vbspBumpOff = d.bumpOff;
  g.__vbspWorldTransitionOff = d.worldTransitionOff;
  g.__vbspEnvMapAll = d.envMapAll;
  g.__vbspDebugAlbedoOnly = d.lightView === 'albedo';
  g.__vbspDebugLightmapOnly = d.lightView === 'lightmap';
  g.__vbspDebugTexLinear = d.texLinear;
  const names = d.fullbrightNames.split(',').map((s) => s.trim()).filter(Boolean);
  if (names.length) g.__vbspFullbrightNames = names;
  else delete g.__vbspFullbrightNames;
}

export function applyLightingPresentation(patch: Partial<RenderLightingPrefs>): void {
  if (patch.exposure !== undefined) setExposure(patch.exposure);
  if (patch.lightGamma !== undefined) setLightGamma(patch.lightGamma);
  if (patch.ambientScale !== undefined) setAmbientScale(patch.ambientScale);

}
