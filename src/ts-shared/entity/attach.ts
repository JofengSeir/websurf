/** 三端共用的「实体运行期装配器」。 */
import { EntitySystem } from './entity-system.js';
import type { Entity } from './base-entity.js';
import { createObservingHost } from './host.js';
import type { MapLoadType } from './classes/logic.js';
import type { EntityEvent, EntityEventData, PlayerState, ThrusterState, WorldTextUpdate } from './types.js';

/** `entity:damage` 的结构化载荷；数值与 detail 的 `amount/type` 镜像一致。 */
export interface EntityDamageEventData extends EntityEventData {
  amount: number;
  damageType: number;
}

export interface WorldTextEventData extends EntityEventData {
  entity: number;
  update: WorldTextUpdate;
}

export interface ThrusterEventData extends EntityEventData {
  entity: number;
  state: ThrusterState;
}

export interface AttachEntityOptions {
  beforeLoad?: (system: EntitySystem) => void;
  ownsTeleport?(entity: number, target: string): boolean;
  /** `buildWorldBundle.entityIoJson`；缺省 / 空串 ⇒ 不装配。 */
  entityIoJson?: string;
  /** 每帧由宿主读取的真实玩家状态（Y-up）。 */
  getPlayerState(): PlayerState;
  /** 尚未加载时的地图加载语义；重载同一地图时由调用方更新 roundRestart。 */
  loadType?: MapLoadType;
  multiplayer?: boolean;
  roundRestart?: boolean;
  /** I/O 输入、宿主副作用请求的统一观测回调。 */
  onEvent?: (event: EntityEvent) => void;
  /** 每个新实体（含模板克隆）在 `spawn()` 前接到其所属 `EntitySystem`；供脚本宿主在出生输出前装载作用域。 */
  onEntitySpawned?: (entity: Entity, system: EntitySystem) => void;
  /** 每个新实体在 `spawn()` 后、`activate()` 前的同步回调。 */
  onEntitySpawnedPost?: (entity: Entity, system: EntitySystem) => void;
  onEntityRemoved?: (index: number) => void;
  /** 实体层诊断日志（未建模类 / 未处理输入），默认丢弃。 */
  log?: (message: string) => void;
  /** 装配失败时的告警出口；默认 `console.warn`。 */
  warn?: (message: string, error: unknown) => void;
}

/** 缺省诊断出口：只打印低频、能证明 I/O 链真的在跑的事件，每个 kind 每秒最多一条。每次 `AcceptInput` 都会产生 `kind: 'input'` 事件，量很大，故不在白名单内。 */
const DIAG_KINDS = new Set([
  'vscript', 'servercommand', 'clientcommand', 'game_text', 'env_fade', 'tonemap',
  'entity:teleport', 'entity:damage', 'entity:unhandled',
]);

function createConsoleSink(): (event: EntityEvent) => void {
  const lastAt = new Map<string, number>();
  return (event) => {
    if (!DIAG_KINDS.has(event.kind)) return;
    const now = Date.now();
    if (now - (lastAt.get(event.kind) ?? 0) < 1000) return;
    lastAt.set(event.kind, now);
    console.info(`[entity-io] ${event.kind}${event.detail ? ` ${event.detail}` : ''}`);
  };
}

/** 装配一个 `EntitySystem`；`entityIoJson` 缺失或抛错时返回 null（宿主自行跳过 frame）。 */
export function attachEntitySystem(options: AttachEntityOptions): EntitySystem | null {
  if (!options.entityIoJson) return null;
  let system: EntitySystem | null = null;
  const consoleSink = createConsoleSink();
  const emit = (event: EntityEvent): void => {
    options.onEvent?.(event);
    consoleSink(event);
  };
  // `data` 是 detail 字符串的结构化镜像：热路径（brush / sprite / particle / prop / velocity）
  // 顺带给出数值，消费方据此跳过字符串 + 正则解析；detail 仍照旧生成（日志 / 外部观察兼容）。
  const effect = (kind: string, detail: string, data?: EntityEventData): void => {
    emit({ kind, detail, data, entityIndex: -1, classname: '', targetname: '', time: system?.time ?? 0 });
  };
  const host = createObservingHost(options.getPlayerState, {
    // 载荷带上 angles/velocity：核心运行时传送（`entity:teleport` 消费方）需要朝向才能按
    // Source 语义落点；消费方同时兼容仅带裸 origin 的载荷。
    teleport: (origin, angles, velocity, command, touch, entry) => effect('entity:teleport', JSON.stringify({ origin, angles, velocity, command, touch, entry })),
    addVelocity: (v) => effect('entity:addVelocity', JSON.stringify(v), { x: v[0], y: v[1], z: v[2] }),
    baseVelocity: (v) => effect('entity:baseVelocity', JSON.stringify(v), v ? { x: v[0], y: v[1], z: v[2] } : undefined),
    gravity: (v) => effect('entity:gravity', String(v)),
    speedMod: (speed, suppressJump) => effect('entity:speedmod', `${speed}:${suppressJump}`),
    damage: (amount, type) => effect('entity:damage', `${amount}/${type}`, {
      amount,
      damageType: type,
    } as EntityDamageEventData),
    removePlayer: () => effect('entity:removePlayer', ''),
    gameText: (message, params) => effect('game_text', JSON.stringify({ message, ...params })),
    // 载荷带上颜色：核心运行时淡屏（`env_fade` 消费方）要用 rendercolor/renderamt 才能按参数
    // 呈现过场渐变；消费方同时兼容裸数字三元组 `duration/hold/flags` 载荷（颜色按黑色处理）。
    fade: (color, duration, hold, flags) => effect('env_fade', JSON.stringify({ color, duration, hold, flags })),
    serverCommand: (c) => effect('servercommand', c),
    clientCommand: (c) => effect('clientcommand', c),
    playSound: (s, i) => effect('sound:play', `${i}:${s}`),
    stopSound: (s, i) => effect('sound:stop', `${i}:${s}`),
    brushEnabled: (i, on) => effect('brush', `${i}:${on}`, { entity: i, on }),
    // 移动 brush 的绝对位移（相对 BSP 出生位置，Y-up）。载荷用逗号分隔的定点小数，
    // 与 brush 开关同一「`<实体下标>:<值>`」约定，消费方在 EntityGameplay 解析。
    brushOffset: (i, o) => effect('brush:offset', `${i}:${o[0]},${o[1]},${o[2]}`, { entity: i, x: o[0], y: o[1], z: o[2] }),
    // 旋转 brush 的 three 欧拉角（弧度，绕实体 origin）；与位移同一「`<下标>:<x>,<y>,<z>`」载荷。
    brushRotation: (i, a) => effect('brush:rotation', `${i}:${a[0]},${a[1]},${a[2]}`, { entity: i, x: a[0], y: a[1], z: a[2] }),
    brushClone: (src, dst, o, rotation) => effect('brush:clone', `${src}->${dst}:${o[0]},${o[1]},${o[2]}`, {
      srcEntity: src,
      entity: dst,
      x: o[0], y: o[1], z: o[2],
      rotation: rotation ? [rotation[0], rotation[1], rotation[2]] : undefined,
    }),
    brushRemove: (i) => effect('brush:remove', String(i), { entity: i }),
    // sprite / 粒子的可见性与发射开关，沿用同一「`<实体下标>:<bool>`」载荷约定。
    spriteVisible: (i, on) => effect('sprite', `${i}:${on}`, { entity: i, on }),
    beamVisible: (i, on) => effect('beam', `${i}:${on}`, { entity: i, on }),
    dynamicLightActive: (i, on) => effect('dlight', `${i}:${on}`, { entity: i, on }),
    lightStyle: (style, pattern) => effect('lightstyle', `${style}:${pattern}`, { style, pattern }),
    particleActive: (i, on) => effect('particle', `${i}:${on}`, { entity: i, on }),
    smokeActive: (i, on) => effect('smoke', `${i}:${on}`, { entity: i, on }),
    propVisible: (i, on) => effect('prop', `${i}:${on}`, { entity: i, on }),
    propCollision: (i, on) => effect('prop:collision', `${i}:${on}`, { entity: i, on }),
    script: (code, ctx) => effect('vscript', `${ctx.kind}:${code}`, {
      isPlayer: ctx.entity.classname === 'player',
      code,
      scriptKind: ctx.kind,
      entityRef: ctx.entity,
      activator: ctx.activator,
      caller: ctx.caller,
    }),
    terminateScriptScope: (i) => effect('vscript:terminate', String(i)),
    setWorldText: (i, update: WorldTextUpdate) =>
      effect('entity:worldText', JSON.stringify(update), { entity: i, update } as WorldTextEventData),
    setThruster: (i, state: ThrusterState) =>
      effect('entity:thruster', JSON.stringify(state), { entity: i, state } as ThrusterEventData),
    colorCorrection: (i, action, weight) =>
      effect(
        'color_correction',
        weight === undefined ? `${i}:${action}` : `${i}:${action}:${weight}`,
        { entity: i, action, weight },
      ),
    tonemap: (change) => effect('tonemap', JSON.stringify(change)),
    endRound: (delay) => effect('entity:endRound', delay !== undefined ? String(delay) : ''),
  });
  if (options.ownsTeleport) host.ownsTeleport = options.ownsTeleport;
  try {
    system = new EntitySystem({
      host,
      onEvent: emit,
      log: options.log,
      loadType: options.loadType,
      multiplayer: options.multiplayer,
      roundRestart: options.roundRestart,
      onEntitySpawned: options.onEntitySpawned,
      onEntitySpawnedPost: options.onEntitySpawnedPost,
      onEntityRemoved: options.onEntityRemoved,
    });
    options.beforeLoad?.(system);
    system.load(options.entityIoJson);
    const stats = system.stats();
    console.info(
      `[entity-io] 已装配：实体 ${stats.entityCount}（${Object.keys(stats.classCounts).length} 类）` +
      ` I/O 连接 ${stats.outputConnections} 带体积 ${stats.volumeEntities}`,
    );
    return system;
  } catch (e) {
    system?.dispose();
    (options.warn ?? ((m, err) => console.warn(m, err)))('[entity-io] 装配失败，本图不启用 Source 实体运行期:', e);
    return null;
  }
}
