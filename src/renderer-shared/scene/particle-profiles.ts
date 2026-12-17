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
