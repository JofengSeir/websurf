/** PCF 粒子系统（最小子集）的实体声明与静态效果参数表。 */

/** 一条 `info_particle_system` 实体（已换算到 Y-up 世界坐标）。 */
export interface ParticleEntity {
  effect: string;
  /** 实体块下标（= `vbsp_entity_index`，运行期 Start/Stop 按它寻址）；旧调用方缺省 -1。 */
  entityIndex?: number;
  /** `start_active`（`CParticleSystem::Activate`）：false ⇒ 载入后不发射，等 I/O `Start`。 */
  startActive?: boolean;
  /** 世界坐标（Y-up，HU）。 */
  origin: [number, number, number];
  /** Source angles（pitch yaw roll，度）。 */
  angles: [number, number, number];
}

/** rope 类光柱的模拟/绘制参数（HU、秒）。 */
export interface RopeProfile {
  /** 每秒发射的粒子数（PCF emission_rate）。 */
  rate: number;
  /** 粒子寿命（秒）。 */
  lifetime: number;
  /** 沿 +Y 的加速度（HU/s2；PCF gravity 1000）。 */
  gravity: number;
  /** 粒子相对实体原点的偏移（HU，Y-up）。 */
  spawnOffset: [number, number, number];
  /** 光柱宽度（HU）。 */
  width: number;
  /** 贴图沿长度每格长度（HU；PCF texel_size）。 */
  texelSize: number;
  /** UV 每秒滚动速度（PCF texture_scroll_rate）。 */
  scroll: number;
  /** 整体不透明度。 */
  opacity: number;
}

export const ROPE_PROFILES: Record<string, RopeProfile> = {
  // tendies_endparticle01 的 rope 子层（endparticle05）
  tendies_endparticle01: {
    rate: 8,
    lifetime: 3,
    gravity: 1000,
    spawnOffset: [0, -256, 0],
    width: 1500,
    texelSize: 4096,
    scroll: 0.25,
    opacity: 1,
  },
};

// 符文祭坛（alch）粒子层环的 brush 几何与旋转由 ALCH_SYMBOLS 实体（rot-buttons）负责，见 `.tmp/pcf/ALCH_PARAMS.md`。

/** `render_animated_sprites` 父层：小光点（quad 半宽 = Radius Random，HU）。 */
export interface AlchSpriteLayer {
  /** Radius Random min/max（HU）。 */
  radiusMin: number;
  radiusMax: number;
  /** Lifetime Random min/max（秒）。 */
  lifeMin: number;
  lifeMax: number;
  /** Alpha Random min/max（0..255，运行时 /255）。 */
  alphaMin: number;
  alphaMax: number;
  /** Position Within Sphere Random distance_min/max（HU，整球散布）。 */
  distanceMin: number;
  distanceMax: number;
  /** Movement Basic gravity（HU/s²，世界 +Y）。 */
  gravity: number;
  /** Movement Max Velocity（HU/s）。 */
  maxVelocity: number;
  /** emit_continuously rate（每秒）。 */
  rate: number;
  /** PCF max_particles。 */
  maxParticles: number;
  /** settings color（DPS color，rgb）。 */
  color: number;
}

/** `render_sprite_trail` 子层：水平盘上的一圈淡拖尾。 */
export interface AlchTrailLayer {
  /** 拖尾宽度 = settings radius（HU）。 */
  width: number;
  lifeMin: number;
  lifeMax: number;
  alphaMin: number;
  alphaMax: number;
  /** Position Within Sphere Random distance_min/max（HU，bias [1,1,0] ⇒ 水平盘）。 */
  distanceMin: number;
  distanceMax: number;
  gravity: number;
  maxVelocity: number;
  rate: number;
  maxParticles: number;
  /** render_sprite_trail min/max length（HU）。 */
  trailMin: number;
  trailMax: number;
  color: number;
}

export interface AlchProfile {
  sprite: AlchSpriteLayer;
  trail: AlchTrailLayer;
}

export const ALCH_PROFILES: Record<string, AlchProfile> = {
  // 父层 max 16 / radius 2 / color [209,184,184] / rate 4；子层 max 6 / trail 512–1024。
  tendies_alch01: {
    sprite: {
      radiusMin: 3,
      radiusMax: 6,
      lifeMin: 2,
      lifeMax: 6,
      alphaMin: 55,
      alphaMax: 180,
      distanceMin: 32,
      distanceMax: 96,
      gravity: 999,
      maxVelocity: 64,
      rate: 4,
      maxParticles: 16,
      color: 0xd1b8b8,
    },
    trail: {
      width: 16,
      lifeMin: 1,
      lifeMax: 6,
      alphaMin: 24,
      alphaMax: 32,
      distanceMin: 16,
      distanceMax: 32,
      gravity: 99999,
      maxVelocity: 128,
      rate: 1,
      maxParticles: 6,
      trailMin: 512,
      trailMax: 1024,
      color: 0xffffff,
    },
  },
  // large：sprite lifetime 2–16 / radius 3–9 / sphere 32–64；trail min 777 max 1500。
  tendies_alch01_large: {
    sprite: {
      radiusMin: 3,
      radiusMax: 9,
      lifeMin: 2,
      lifeMax: 16,
      alphaMin: 55,
      alphaMax: 180,
      distanceMin: 32,
      distanceMax: 64,
      gravity: 999,
      maxVelocity: 64,
      rate: 4,
      maxParticles: 16,
      color: 0xd1b8b8,
    },
    trail: {
      width: 16,
      lifeMin: 2,
      lifeMax: 8,
      alphaMin: 24,
      alphaMax: 32,
      distanceMin: 16,
      distanceMax: 32,
      gravity: 99999,
      maxVelocity: 128,
      rate: 1,
      maxParticles: 6,
      trailMin: 777,
      trailMax: 1500,
      color: 0xffffff,
    },
  },
  // smol：sprite radius 0.25–1 / sphere 16–32 / MaxVel 4；trail width 4 / min 128 max 256。
  tendies_alch01_smol: {
    sprite: {
      radiusMin: 0.25,
      radiusMax: 1,
      lifeMin: 2,
      lifeMax: 6,
      alphaMin: 55,
      alphaMax: 180,
      distanceMin: 16,
      distanceMax: 32,
      gravity: 999,
      maxVelocity: 4,
      rate: 4,
      maxParticles: 16,
      color: 0xd1b8b8,
    },
    trail: {
      width: 4,
      lifeMin: 2,
      lifeMax: 8,
      alphaMin: 24,
      alphaMax: 32,
      distanceMin: 1,
      distanceMax: 4,
      gravity: 999,
      maxVelocity: 16,
      rate: 1,
      maxParticles: 6,
      trailMin: 128,
      trailMax: 256,
      color: 0xffffff,
    },
  },
};

export interface GlowBoxFallSpec {
  /** Y-up 水平发射半宽（X/Z）与下落垂直跨度（HU）。 */
  halfX: number;
  halfZ: number;
  fallHeight: number;
  speedMin: number;
  speedMax: number;
  sizeMin: number;
  sizeMax: number;
  alphaMin: number;
  alphaMax: number;
}

export interface GlowProfile {
  size: number;
  color: number;
  count: number;
  boxFall?: GlowBoxFallSpec;
}

/** 其余辉光/降雪效果（`tendies_snow01` 参数取自内嵌 `tendies_particles.pcf`）。 */
export const GLOW_PROFILES: Record<string, GlowProfile> = {
  tendies_snow01: {
    size: 24,
    color: 0xffffff,
    count: 256,
    boxFall: {
      halfX: 4096,
      halfZ: 512,
      fallHeight: 6000,
      speedMin: 256,
      speedMax: 512,
      sizeMin: 16,
      sizeMax: 32,
      alphaMin: 55 / 255,
      alphaMax: 180 / 255,
    },
  },
};

export interface PcfFade {
  min: number;
  max: number;
  exponent: number;
  proportional: boolean;
}

function readFade(f?: PcfFade): PcfFade | undefined {
  return f && Number.isFinite(f.min) && Number.isFinite(f.max) &&
    Number.isFinite(f.exponent) && f.exponent >= 0 && typeof f.proportional === 'boolean' ? f : undefined;
}

/**
 * 地图 PCF 里 `render_animated_sprites` / `render_sprites` / `render_rope` 的近似层参数。
 * 坐标按引擎 Y-up；尺寸、初速、加速度分别用 HU、HU/s、HU/s²。
 * 这是有意的低成本近似：保留每个自定义效果的色调、寿命和运动方向，不逐节点复刻子发射器与曲线。
 */
export interface PcfLayerProfile {
  material?: string;
  spriteImage?: string;
  minScreenSize?: number;
  lockToControlPoint?: boolean;
  authoredPool?: boolean;
  /** VMT 折射强度（有符号）和模糊半径。 */
  refract?: [number, number];
  bitmap?: ImageBitmap;
  /** 归一化淡入、淡出区间以及对应的起始、末端透明度。 */
  alphaRise?: [number, number, number];
  alphaDecay?: [number, number, number];
  colorFade?: [number, number, number];
  horizontal?: boolean;
  parentLayer?: number;
  spawnBox?: [[number, number, number], [number, number, number]];
  /** 归一化起止时间、起止倍率、偏置。 */
  rotationDegrees?: [number, number];
  lifetimeExponent?: number;
  alphaRange?: [number, number];
  fixedTrailLength?: number;
  easedRadiusCurves?: number[];
  radiusScales?: [number, number, number, number, number][];
  colorMin: number;
  colorMax: number;
  sizeMin: number;
  sizeMax: number;
  lifeMin: number;
  lifeMax: number;
  /** 活跃期间每秒追加发射的粒子数。 */
  rate: number;
  /** 每次 Start / 初态激活立即发射的粒子数。 */
  burst: number;
  /** 为这一层预留的最大活跃粒子上限。 */
  capacity: number;
  speedMin: number;
  speedMax: number;
  /** 出生点在原点周围球内的最大半径。 */
  spread: number;
  /** 出生点相对实体原点的固定偏移（Y-up，HU）。 */
  spawnOffset?: [number, number, number];
  localVelocity?: [[number, number, number], [number, number, number]];
  gravity?: [number, number, number];
  distanceBias?: [number, number, number];
  spreadMin?: number;
  delay?: number;
  duration?: number;
  sprite?: { width: number; height: number; rgba: string };
  gravityY: number;
  drag?: number;
  /** 基础不透明度（0..1），再加淡入淡出包络。 */
  alpha: number;
  fadeInEnd?: PcfFade;
  fadeOutStart?: PcfFade;
  /** 内置配置和旧 GLB 的淡入、淡出持续秒数。 */
  fadeIn?: number;
  fadeOut?: number;
}

export interface PcfEffectProfile {
  label: string;
  layers: readonly PcfLayerProfile[];
}

/** 两张地图 PCF 中 11 个顶层自定义效果的可见近似；未列出的 effect 交给显式兜底。 */
export const PCF_PROFILES: Record<string, PcfEffectProfile> = {
  custom_particle_001: {
    label: 'pebble dust and green sparks',
    layers: [
      { colorMin: 0x5c341e, colorMax: 0xab805e, sizeMin: 4, sizeMax: 13, lifeMin: 3, lifeMax: 6, rate: 20, burst: 32, capacity: 100, speedMin: 18, speedMax: 70, spread: 55, gravityY: -100, drag: 0.05, alpha: 0.5, fadeIn: 0.1, fadeOut: 1.2 },
      { colorMin: 0x4cff51, colorMax: 0x8dffb0, sizeMin: 3, sizeMax: 8, lifeMin: 0.25, lifeMax: 0.7, rate: 6, burst: 14, capacity: 24, speedMin: 40, speedMax: 150, spread: 20, gravityY: -120, alpha: 0.8, fadeOut: 0.2 },
      { colorMin: 0x6b6158, colorMax: 0x9a8c7d, sizeMin: 25, sizeMax: 50, lifeMin: 2, lifeMax: 4, rate: 6, burst: 8, capacity: 30, speedMin: 10, speedMax: 35, spread: 30, gravityY: 20, alpha: 0.16, fadeIn: 0.2, fadeOut: 1.5 },
    ],
  },
  custom_particle_002: {
    label: 'green rings with yellow cloud and sparks',
    layers: [
      { colorMin: 0x00e205, colorMax: 0x029502, sizeMin: 22, sizeMax: 54, lifeMin: 1.8, lifeMax: 3, rate: 24, burst: 24, capacity: 90, speedMin: 50, speedMax: 140, spread: 25, gravityY: 150, drag: 0.08, alpha: 0.28, fadeIn: 0.05, fadeOut: 0.6 },
      { colorMin: 0xe5e050, colorMax: 0x25a000, sizeMin: 3, sizeMax: 9, lifeMin: 0.4, lifeMax: 1, rate: 12, burst: 16, capacity: 40, speedMin: 60, speedMax: 200, spread: 10, gravityY: 100, alpha: 0.7, fadeOut: 0.2 },
      { colorMin: 0xeaff00, colorMax: 0xa8ff79, sizeMin: 18, sizeMax: 42, lifeMin: 0.8, lifeMax: 2, rate: 6, burst: 5, capacity: 24, speedMin: 5, speedMax: 30, spread: 20, gravityY: 20, alpha: 0.16, fadeOut: 0.5 },
    ],
  },
  custom_particle_003: {
    label: 'rising green ring waves',
    layers: [
      { colorMin: 0x00e205, colorMax: 0x029502, sizeMin: 18, sizeMax: 60, lifeMin: 1.5, lifeMax: 3, rate: 18, burst: 26, capacity: 80, speedMin: 50, speedMax: 130, spread: 25, gravityY: 150, drag: 0.085, alpha: 0.3, fadeOut: 0.7 },
    ],
  },
  custom_particle_011: {
    label: 'green bokeh clouds',
    layers: [
      { colorMin: 0x20c000, colorMax: 0x037e00, sizeMin: 18, sizeMax: 80, lifeMin: 0.6, lifeMax: 1.3, rate: 9, burst: 6, capacity: 40, speedMin: 5, speedMax: 40, spread: 2, gravityY: 3, drag: 0.25, alpha: 0.28, fadeOut: 0.25 },
    ],
  },
  custom_particle_013: {
    label: 'cyan burst with yellow sparks and teal smoke',
    layers: [
      { colorMin: 0x00e5ff, colorMax: 0xb9f7ff, sizeMin: 18, sizeMax: 40, lifeMin: 0.15, lifeMax: 0.4, rate: 0, burst: 24, capacity: 24, speedMin: 40, speedMax: 170, spread: 20, gravityY: 0, alpha: 0.8, fadeOut: 0.15 },
      { colorMin: 0xe5e050, colorMax: 0x25a000, sizeMin: 3, sizeMax: 10, lifeMin: 0.2, lifeMax: 0.6, rate: 0, burst: 36, capacity: 36, speedMin: 120, speedMax: 380, spread: 8, gravityY: 200, alpha: 0.9, fadeOut: 0.2 },
      { colorMin: 0x0cc4c2, colorMax: 0x5e65f3, sizeMin: 22, sizeMax: 58, lifeMin: 0.7, lifeMax: 1.4, rate: 0, burst: 22, capacity: 22, speedMin: 25, speedMax: 100, spread: 35, gravityY: 30, drag: 0.08, alpha: 0.3, fadeOut: 0.6 },
      { colorMin: 0x007dff, colorMax: 0x91d8ed, sizeMin: 6, sizeMax: 16, lifeMin: 0.3, lifeMax: 0.8, rate: 0, burst: 16, capacity: 16, speedMin: 80, speedMax: 260, spread: 20, gravityY: -40, alpha: 0.6, fadeOut: 0.25 },
    ],
  },
  custom_particle_025: {
    label: 'purple rings and violet sparkle',
    layers: [
      { colorMin: 0x631996, colorMax: 0x701686, sizeMin: 36, sizeMax: 90, lifeMin: 2.4, lifeMax: 4, rate: 4, burst: 4, capacity: 20, speedMin: 8, speedMax: 50, spread: 110, gravityY: 0, drag: 0.04, alpha: 0.45, fadeIn: 0.4, fadeOut: 0.8 },
      { colorMin: 0xdbb3e8, colorMax: 0xd68eed, sizeMin: 3, sizeMax: 10, lifeMin: 0.6, lifeMax: 1.2, rate: 10, burst: 8, capacity: 20, speedMin: 20, speedMax: 90, spread: 20, gravityY: 0, drag: 0.1, alpha: 0.65, fadeIn: 0.3, fadeOut: 0.4 },
      { colorMin: 0xead0f4, colorMax: 0xead0f4, sizeMin: 18, sizeMax: 34, lifeMin: 0.8, lifeMax: 1.5, rate: 3, burst: 3, capacity: 6, speedMin: 0, speedMax: 10, spread: 6, gravityY: 0, alpha: 0.18, fadeOut: 0.4 },
    ],
  },
  custom_particle_026: {
    label: 'green-yellow soft glow',
    layers: [
      { colorMin: 0x8eff43, colorMax: 0x00ffae, sizeMin: 16, sizeMax: 40, lifeMin: 0.4, lifeMax: 1, rate: 28, burst: 10, capacity: 70, speedMin: 10, speedMax: 50, spread: 8, gravityY: 150, drag: 0.002, alpha: 0.38, fadeIn: 0.05, fadeOut: 0.3 },
    ],
  },
  custom_particle_027: {
    label: 'purple bats with dark energy trail',
    layers: [
      { colorMin: 0x6a2ccc, colorMax: 0xe14bff, sizeMin: 5, sizeMax: 16, lifeMin: 1.5, lifeMax: 3.5, rate: 28, burst: 16, capacity: 120, speedMin: 20, speedMax: 110, spread: 20, gravityY: 24, drag: 0.03, alpha: 0.65, fadeIn: 0.1, fadeOut: 0.5 },
      { colorMin: 0x333333, colorMax: 0x5f5f5f, sizeMin: 5, sizeMax: 16, lifeMin: 1.5, lifeMax: 3, rate: 8, burst: 10, capacity: 36, speedMin: 25, speedMax: 80, spread: 15, gravityY: 10, alpha: 0.5, fadeIn: 0.1, fadeOut: 0.5 },
    ],
  },
  custom_particle_029: {
    label: 'tan-green spark burst',
    layers: [
      { colorMin: 0x757c3b, colorMax: 0xd3cccc, sizeMin: 3, sizeMax: 9, lifeMin: 0.35, lifeMax: 0.65, rate: 0, burst: 40, capacity: 40, speedMin: 140, speedMax: 340, spread: 14, gravityY: -40, alpha: 0.55, fadeOut: 0.2 },
    ],
  },
  custom_particle_030: {
    label: 'final cyan-green blast',
    layers: [
      { colorMin: 0x8eff43, colorMax: 0x00ffaa, sizeMin: 18, sizeMax: 46, lifeMin: 0.5, lifeMax: 1.2, rate: 24, burst: 36, capacity: 70, speedMin: 30, speedMax: 150, spread: 15, gravityY: 150, drag: 0.02, alpha: 0.45, fadeOut: 0.35 },
      { colorMin: 0x57f5e5, colorMax: 0x45ed7e, sizeMin: 8, sizeMax: 26, lifeMin: 0.4, lifeMax: 1, rate: 20, burst: 54, capacity: 80, speedMin: 180, speedMax: 520, spread: 8, gravityY: -500, drag: 0.05, alpha: 0.75, fadeOut: 0.25 },
      { colorMin: 0x02fbe1, colorMax: 0x00ff54, sizeMin: 12, sizeMax: 44, lifeMin: 0.3, lifeMax: 0.8, rate: 10, burst: 44, capacity: 70, speedMin: 150, speedMax: 480, spread: 10, gravityY: -100, drag: 0.04, alpha: 0.55, fadeOut: 0.25 },
    ],
  },
  custom_particle_034: {
    label: 'drifting green-red fireflies',
    layers: [
      { colorMin: 0x11ca34, colorMax: 0xff0000, sizeMin: 4, sizeMax: 12, lifeMin: 2, lifeMax: 4, rate: 30, burst: 24, capacity: 80, speedMin: 3, speedMax: 20, spread: 300, gravityY: -15, drag: 0.02, alpha: 0.7, fadeIn: 0.2, fadeOut: 0.6 },
    ],
  },
};

/** 不在 PCF 表内的 effect 也必须显眼可见；该命名效果属于游戏内置库，这里用暖色爆炸近似。 */
export const PCF_FALLBACK_PROFILE: PcfEffectProfile = {
  label: 'fallback warm explosion',
  layers: [
    { colorMin: 0xfff2cc, colorMax: 0xff7a1a, sizeMin: 10, sizeMax: 30, lifeMin: 0.3, lifeMax: 0.9, rate: 0, burst: 30, capacity: 30, speedMin: 80, speedMax: 280, spread: 12, gravityY: -120, alpha: 0.85, fadeOut: 0.2 },
    { colorMin: 0x5c4b3f, colorMax: 0x9a8473, sizeMin: 24, sizeMax: 60, lifeMin: 0.8, lifeMax: 1.8, rate: 0, burst: 16, capacity: 16, speedMin: 20, speedMax: 70, spread: 20, gravityY: 50, drag: 0.07, alpha: 0.28, fadeOut: 0.6 },
    { colorMin: 0xffd27a, colorMax: 0x47e2ff, sizeMin: 3, sizeMax: 9, lifeMin: 0.5, lifeMax: 1.1, rate: 6, burst: 12, capacity: 18, speedMin: 60, speedMax: 220, spread: 10, gravityY: -60, alpha: 0.65, fadeOut: 0.35 },
  ],
};

/** 从 GLB `asset.extras.vbsp_pcf_profiles` 解码地图 pakfile 真实 PCF 效果表（键统一小写）。 */
export function collectMapPcfProfiles(gltf: unknown): Map<string, PcfEffectProfile> {
  const out = new Map<string, PcfEffectProfile>();
  const g = gltf as {
    asset?: { extras?: { vbsp_pcf_profiles?: unknown } };
    parser?: { json?: { asset?: { extras?: { vbsp_pcf_profiles?: unknown } } } };
  } | null;
  const raw = g?.asset?.extras?.vbsp_pcf_profiles ?? g?.parser?.json?.asset?.extras?.vbsp_pcf_profiles;
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const entry = v as { label?: unknown; layers?: unknown } | null;
    if (!entry || !Array.isArray(entry.layers) || entry.layers.length === 0) continue;
    const layers: PcfLayerProfile[] = [];
    for (const rawLayer of entry.layers) {
      const l = rawLayer as Partial<PcfLayerProfile> | null;
      if (!l || typeof l.colorMin !== 'number' || typeof l.colorMax !== 'number') continue;
      layers.push({
        material: typeof l.material === 'string' ? l.material : undefined,
        minScreenSize: typeof l.minScreenSize === 'number' && l.minScreenSize > 0 && l.minScreenSize <= 1 ? l.minScreenSize : undefined,
        authoredPool: l.authoredPool === true,
        lockToControlPoint: l.lockToControlPoint === true,
        spriteImage: typeof l.spriteImage === 'string' ? l.spriteImage : undefined,
        refract: Array.isArray(l.refract) && l.refract.length === 2 && l.refract.every(Number.isFinite)
          ? l.refract : undefined,
        fadeInEnd: readFade(l.fadeInEnd),
        fadeOutStart: readFade(l.fadeOutStart),
        alphaRise: Array.isArray(l.alphaRise) && l.alphaRise.length === 3 && l.alphaRise.every(Number.isFinite)
          ? l.alphaRise : undefined,
        alphaDecay: Array.isArray(l.alphaDecay) && l.alphaDecay.length === 3 && l.alphaDecay.every(Number.isFinite)
          ? l.alphaDecay : undefined,
        colorFade: Array.isArray(l.colorFade) && l.colorFade.length === 3 && l.colorFade.every(Number.isFinite)
          ? l.colorFade : undefined,
        horizontal: l.horizontal === true,
        parentLayer: Number.isInteger(l.parentLayer) && l.parentLayer! >= 0 && l.parentLayer! < layers.length
          ? l.parentLayer : undefined,
        spawnBox: Array.isArray(l.spawnBox) && l.spawnBox.length === 2 && l.spawnBox.every(validVector)
          ? l.spawnBox : undefined,
        rotationDegrees: Array.isArray(l.rotationDegrees) && l.rotationDegrees.length === 2 && l.rotationDegrees.every(Number.isFinite)
          ? l.rotationDegrees : undefined,
        alphaRange: Array.isArray(l.alphaRange) && l.alphaRange.length === 2 && l.alphaRange.every(a => a >= 0 && a <= 1 && Number.isFinite(a))
          ? l.alphaRange : undefined,
        lifetimeExponent: typeof l.lifetimeExponent === 'number' && Number.isFinite(l.lifetimeExponent) && l.lifetimeExponent > 0
          ? l.lifetimeExponent : undefined,
        fixedTrailLength: typeof l.fixedTrailLength === 'number' && Number.isFinite(l.fixedTrailLength) && l.fixedTrailLength > 0
          ? l.fixedTrailLength : undefined,
        easedRadiusCurves: Array.isArray(l.easedRadiusCurves)
          ? l.easedRadiusCurves.filter(i => Number.isInteger(i) && i >= 0) : undefined,
        radiusScales: Array.isArray(l.radiusScales) ? l.radiusScales.filter(
          curve => Array.isArray(curve) && curve.length === 5 && curve.every(Number.isFinite),
        ) : undefined,
        colorMin: l.colorMin,
        colorMax: l.colorMax,
        sizeMin: typeof l.sizeMin === 'number' && Number.isFinite(l.sizeMin) ? l.sizeMin : 4,
        sizeMax: typeof l.sizeMax === 'number' && Number.isFinite(l.sizeMax) ? l.sizeMax : 8,
        lifeMin: typeof l.lifeMin === 'number' && Number.isFinite(l.lifeMin) ? l.lifeMin : 0.5,
        lifeMax: typeof l.lifeMax === 'number' && Number.isFinite(l.lifeMax) ? l.lifeMax : 1.5,
        rate: typeof l.rate === 'number' && Number.isFinite(l.rate) ? l.rate : 0,
        burst: typeof l.burst === 'number' && Number.isFinite(l.burst) ? l.burst : 0,
        capacity: typeof l.capacity === 'number' && Number.isFinite(l.capacity) ? l.capacity : 64,
        speedMin: typeof l.speedMin === 'number' && Number.isFinite(l.speedMin) ? l.speedMin : 0,
        speedMax: typeof l.speedMax === 'number' && Number.isFinite(l.speedMax) ? l.speedMax : 0,
        spread: typeof l.spread === 'number' && Number.isFinite(l.spread) ? l.spread : 8,
        delay: Number.isFinite(l.delay) ? l.delay : undefined,
        duration: Number.isFinite(l.duration) ? l.duration : undefined,
        spreadMin: Number.isFinite(l.spreadMin) ? l.spreadMin : undefined,
        distanceBias: validVector(l.distanceBias) ? l.distanceBias : undefined,
        gravity: validVector(l.gravity) ? l.gravity : undefined,
        localVelocity: Array.isArray(l.localVelocity) && l.localVelocity.length === 2 &&
          l.localVelocity.every(validVector) ? l.localVelocity : undefined,
        sprite: l.sprite && typeof l.sprite.rgba === 'string' && Number.isInteger(l.sprite.width) &&
          Number.isInteger(l.sprite.height) && l.sprite.width > 0 && l.sprite.height > 0 &&
          l.sprite.width * l.sprite.height <= 65536 ? l.sprite : undefined,
        spawnOffset: Array.isArray(l.spawnOffset) && l.spawnOffset.length === 3
          ? [Number(l.spawnOffset[0]) || 0, Number(l.spawnOffset[1]) || 0, Number(l.spawnOffset[2]) || 0]
          : undefined,
        gravityY: typeof l.gravityY === 'number' && Number.isFinite(l.gravityY) ? l.gravityY : 0,
        drag: typeof l.drag === 'number' && Number.isFinite(l.drag) ? l.drag : undefined,
        alpha: typeof l.alpha === 'number' && Number.isFinite(l.alpha) ? l.alpha : 0.75,
        fadeIn: typeof l.fadeIn === 'number' && Number.isFinite(l.fadeIn) ? l.fadeIn : undefined,
        fadeOut: typeof l.fadeOut === 'number' && Number.isFinite(l.fadeOut) ? l.fadeOut : undefined,
      });
    }
    if (layers.length > 0) {
      out.set(k.trim().toLowerCase(), {
        label: typeof entry.label === 'string' ? entry.label : `pcf:${k}`,
        layers,
      });
    }
  }
  return out;
}

/** 与场景共享 MTZ 包。只解码内嵌图像，缺失或解码失败时保留程序化材质。 */
export async function loadMapPcfProfiles(gltf: unknown): Promise<Map<string, PcfEffectProfile>> {
  const profiles = collectMapPcfProfiles(gltf);
  if (typeof createImageBitmap !== 'function') return profiles;
  const pending = new Map<string, Promise<ImageBitmap | undefined>>();
  async function decode(code: string, normal: boolean): Promise<ImageBitmap | undefined> {
    const [, format, payload] = /^#img v1 ([awp]) [01] ([\w-]+={0,2})$/.exec(code) ?? [];
    if (!payload) return;
    try {
      const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
      const type = format === 'a' ? 'image/avif' : format === 'w' ? 'image/webp' : 'image/png';
      return await createImageBitmap(new Blob([bytes], { type }), {
        imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: normal ? 'none' : 'default',
      });
    } catch { return undefined; }
  }
  await Promise.all([...profiles.values()].flatMap(profile => profile.layers.map(async layer => {
    const code = layer.spriteImage;
    if (!code || layer.sprite) return;
    const key = layer.refract ? 'normal:' + code : code;
    if (!pending.has(key)) pending.set(key, decode(code, !!layer.refract));
    layer.bitmap = await pending.get(key);
  })));
  return profiles;
}

/** 查询 effect 的可见近似：优先地图 pakfile PCF，其次静态表，最后显式兜底。 */
export function resolvePcfProfile(
  effect: string,
  mapProfiles?: ReadonlyMap<string, PcfEffectProfile>,
): { profile: PcfEffectProfile; fallback: boolean } {
  const fromMap = mapProfiles?.get(effect.trim().toLowerCase());
  if (fromMap) return { profile: fromMap, fallback: false };
  if (Object.prototype.hasOwnProperty.call(PCF_PROFILES, effect)) {
    return { profile: PCF_PROFILES[effect], fallback: false };
  }
  return { profile: PCF_FALLBACK_PROFILE, fallback: true };
}


function validVector(v: unknown): boolean {
  return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
}
