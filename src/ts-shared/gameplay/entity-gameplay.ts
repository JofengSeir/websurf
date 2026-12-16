/** 实体运行期 → 物理 / 权威 Worker 的副作用宿主（三端共享装配）。 */
import { attachEntitySystem } from '../entity/attach.js';
import type { Entity } from '../entity/base-entity.js';
import { entityStartsNonSolid } from '../entity/start-solid.js';
import { DEFAULT_HULL_MAXS, DEFAULT_HULL_MINS, playerStateFromRaw, type RawPlayerState } from '../entity/host.js';
import type { EntitySystem, EntitySystemStats } from '../entity/entity-system.js';
import type { EntityEvent, PlayerState } from '../entity/types.js';
import { mapCvarsToPhysicsParams } from '../phys/map-cvars.js';
import { PANEL_TO_RUST } from '../phys/param-names.js';
import { evalPlayerVScriptOverlay, evalPlayerVScriptVelocity } from './vscript-velocity.js';
import {
  isAabbIntersectingVolumes,
  parseDestinationsFromTeleportJson,
  parseMapZones,
  type MapZone,
  type MapZoneLayout,
} from './map-zones.js';

/** 宿主需要的最小物理面（`PhysWorld` 的相关子集；各方法都可缺省，缺省即跳过该副作用）。 */
export interface GameplayPhysLike {
  add_velocity?(vx: number, vy: number, vz: number): void;
  set_velocity?(vx: number, vy: number, vz: number): void;
  set_push_velocity?(vx: number, vy: number, vz: number): void;
  set_max_horizontal_speed?(cap: number): void;
  set_jump_height?(height: number): void;
  set_teleport_player_name?(name: string): void;
  set_teleport_filter_enabled?(enabled: boolean): void;
  /** 通用参数写入（地图 `servercommand` 映射出的 `sv_airaccelerate` 等；JSON 是 `set_params` 的 snake_case patch）。 */
  set_params?(json: string): void;
  /** 运行期切换实体 brush 的碰撞（`func_wall_toggle` / `func_door` 的 Open/Close）。 */
  set_brush_solid?(entity: number, solid: boolean): boolean;
  /** 运行期平移实体 brush（`func_movelinear` / 门）：`offset` 是相对 BSP 出生位置的绝对位移（Y-up，HU）。 */
  set_brush_offset?(entity: number, x: number, y: number, z: number): number;
  /** 查询实体 brush 当前位移（诊断/重放用；实现缺失时返回 null）。 */
  brush_offset?(entity: number): Float64Array | null;
  /** 查询实体 brush 当前是否实心（诊断/重放用；实现缺失时视为实心）。 */
  brush_solid?(entity: number): boolean;
  /** 运行期开关某个实体的传送触发区域（`trigger_teleport` 的 `Enable`/`Disable`）。 */
  set_teleport_enabled?(entity: number, enabled: boolean): boolean;
  /** 查询实体传送区域当前是否启用（诊断/重放用；实现缺失时视为未知）。 */
  teleport_enabled?(entity: number): boolean;
  /** 运行期克隆动态实体 brush / 梯子到新实体下标并平移。 */
  clone_brush_entity?(srcEntity: number, dstEntity: number, ox: number, oy: number, oz: number): number;
  /** 运行期移除动态克隆实体的 brush / 梯子。 */
  remove_brush_entity?(entity: number): number;
}

/** 带体积的 trigger（可视化 / 调试用）；与 debug `ColliderDebug` 的 `EntityTriggerBoxView` 同形。 */
export interface EntityTriggerVolumeView {
  classname: string;
  targetname: string;
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
}

export interface EntityGameplayOptions {
  /** 当前玩家物理状态（每帧读；实体 touch / 区域判定都用它）。 */
  getPlayerState: () => RawPlayerState;
  /** 当前物理线；物理未就绪时返回 null（此时只跑实体、不施加副作用）。 */
  getPhys: () => GameplayPhysLike | null;
  /** 起跳高度默认值（HU）；缺省 57（对应 gravity 800 / jumpSpeed 302）。 */
  defaultJumpHeight?: number;
  /** 面板默认自动连跳开关（用于离开 autohop_zone 时恢复）。 */
  defaultAutobhop?: boolean;
  /** 面板默认连跳限速开关（用于离开 nobhop_zone / autohop_zone 时恢复）。 */
  defaultBhopSpeedClamp?: boolean;
  /** 地图区域解析完成回调（含无区域老图的落点回退结果）。 */
  onZonesLoaded?: (layout: MapZoneLayout) => void;
  /** 玩家当前所在区域集合变化回调。 */
  onActiveZonesChange?: (activeZones: readonly MapZone[]) => void;
  /** 实体事件的观测出口（debug 面板用；不赋值也无副作用）。 */
  onEntityEvent?: (event: EntityEvent) => void;
  /** 地图聊天文本（`point_servercommand` / `point_clientcommand` 的 `say ...`）。 */
  onChatMessage?: (text: string) => void;
  /** 速度副作用；`add` = 一次性冲量，`set` = 覆盖（加速板非 ONCE 语义）。 */
  onPlayerVelocity?: (velocity: [number, number, number], mode: 'add' | 'set') => void;
  /** 地图 `sv_maxvelocity` 速度上限（HU/s，水平）。 */
  onSpeedCapChange?: (cap: number) => void;
  /** 用户横向限速（HU/s；`0`/缺省 = 关闭，只跟随地图 `sv_maxvelocity`）。 */
  initialUserSpeedCap?: number;
  /** 跳跃增幅区内/外的起跳高度变化。 */
  onJumpHeightChange?: (height: number) => void;
  /** 玩家屏幕覆盖层材质变化（VScript `SetScriptOverlayMaterial`，如 `chroma` / `null`）。 */
  onScriptOverlayChange?: (material: string | null) => void;
  /** 玩家 targetname 变化（传送 filter 门控用；首次为空串也会回调一次）。 */
  onPlayerNameChange?: (name: string) => void;
  /** 地图 `servercommand` 映射出的物理参数（`name` 是物理面板参数名）。 */
  onMapPhysicsParam?: (name: string, value: number | boolean) => void;
  /** 实体 brush 碰撞状态变化（`func_wall_toggle` / `func_door` 开关）。调试端用它同步几何可见性；game 端可忽略（纯视觉）。 */
  onBrushSolidChange?: (entity: number, solid: boolean) => void;
  /** 移动 brush（`func_movelinear` / 门）的绝对位移变化（相对 BSP 出生位置，Y-up）。 */
  onBrushOffsetChange?: (entity: number, offset: [number, number, number]) => void;
  /** 旋转 brush（`func_rotating` / `func_door_rotating`）的欧拉角变化（three 轴序，Y-up，弧度，绕实体 BSP origin）。 */
  onBrushRotationChange?: (entity: number, angles: [number, number, number]) => void;
  /** `env_sprite` 的 ShowSprite / HideSprite / ToggleSprite 可见性变化。 */
  onSpriteVisibleChange?: (entity: number, visible: boolean) => void;
  /** `info_particle_system` 的 Start / Stop 发射开关。 */
  onParticleActiveChange?: (entity: number, active: boolean) => void;
  /** `prop_dynamic` 的 TurnOn / TurnOff 可见性变化（含载入时 `StartDisabled` 的初态）。只表示「该不该画」，不动碰撞：SDK 的 `EF_NODRAW` 不影响 solid。 */
  onPropVisibleChange?: (entity: number, visible: boolean) => void;
  /** 运行期克隆动态实体 brush / prop 几何。 */
  onBrushClone?: (srcEntity: number, dstEntity: number, offset: [number, number, number]) => void;
  /** 运行期移除动态克隆实体的 brush / prop 几何。 */
  onBrushRemove?: (entity: number) => void;
}

/** 浮点比较阈值：跳高目标值只在跨过 1e-6 时下发。 */
const JUMP_HEIGHT_EPS = 1e-6;
/** CS:S 默认 `sv_maxvelocity`（HU/s，三轴独立钳制）。 */
const DEFAULT_SV_MAXVELOCITY = 3500;
/** 蹲姿碰撞箱高度（HU，与 `src/phys/player.rs` 的 `DEFAULT_HULL_DUCK_HEIGHT` 同值）。 */
const DUCK_HULL_HEIGHT = 55;

/** 玩家是否处于蹲姿。`RawPlayerState`（`entity/host.ts`）的类型面只有站姿字段，但接口约定是「直接透传 `PhysWorld.state`」：运行期它带 `ducked`（`src/phys/mod.rs` 的状态 JSON），所以这里按可选字段读取。 */
function isDucked(st: RawPlayerState): boolean {
  return (st as RawPlayerState & { ducked?: boolean }).ducked === true;
}

/** 解析实体层 `entity:addVelocity` / `entity:baseVelocity` 的 JSON 载荷（`[x,y,z]`）。 */
function parseVelocityDetail(detail: string | undefined): [number, number, number] | null {
  if (!detail || detail === 'null') return null;
  try {
    const v = JSON.parse(detail) as unknown;
    if (!Array.isArray(v) || v.length !== 3) return null;
    if (!v.every((x): x is number => typeof x === 'number' && Number.isFinite(x))) return null;
    return [v[0], v[1], v[2]];
  } catch {
    return null;
  }
}

/** 解析实体层 `sprite` / `particle` / `prop` 事件载荷 `<entityIndex>:<true|false>`。 */
function parseToggleDetail(detail: string | undefined): { entity: number; on: boolean } | null {
  if (!detail) return null;
  const m = /^(-?\d+):(true|false)$/.exec(detail);
  if (!m) return null;
  const entity = Number.parseInt(m[1], 10);
  if (!Number.isInteger(entity) || entity < 0) return null;
  return { entity, on: m[2] === 'true' };
}

/** 热路径事件（brush / brush:offset / brush:rotation / sprite / particle / prop / velocity）的「结构化数据优先」读取：优先用事件 `data`，缺失时回退 `detail` 字符串解析。 */
function toggleFromEvent(event: EntityEvent): { entity: number; on: boolean } | null {
  const data = event.data;
  if (data) {
    const { entity, on } = data;
    if (typeof entity === 'number' && Number.isInteger(entity) && entity >= 0 && typeof on === 'boolean') {
      return { entity, on };
    }
  }
  return parseToggleDetail(event.detail);
}

/** `brush:offset` / `brush:rotation` 的结构化数据优先读取（三值必须是有限数）。 */
function vec3FromEvent(event: EntityEvent): { entity: number; values: [number, number, number] } | null {
  const data = event.data;
  if (data) {
    const { entity, x, y, z } = data;
    if (
      typeof entity === 'number' && Number.isInteger(entity) && entity >= 0 &&
      typeof x === 'number' && Number.isFinite(x) &&
      typeof y === 'number' && Number.isFinite(y) &&
      typeof z === 'number' && Number.isFinite(z)
    ) {
      return { entity, values: [x, y, z] };
    }
  }
  return parseBrushVec3Detail(event.detail);
}

/** `entity:addVelocity` / `entity:baseVelocity` 的结构化数据优先读取。 */
function velocityFromEvent(event: EntityEvent): [number, number, number] | null {
  const data = event.data;
  if (data) {
    const { x, y, z } = data;
    if (
      typeof x === 'number' && Number.isFinite(x) &&
      typeof y === 'number' && Number.isFinite(y) &&
      typeof z === 'number' && Number.isFinite(z)
    ) {
      return [x, y, z];
    }
  }
  return parseVelocityDetail(event.detail);
}

/** `brush` 开关（实心 = data.on）。 */
function solidFromEvent(event: EntityEvent): { entity: number; solid: boolean } | null {
  const toggle = toggleFromEvent(event);
  return toggle ? { entity: toggle.entity, solid: toggle.on } : null;
}

/** `brush:offset` 的结构化数据优先读取。 */
function offsetFromEvent(event: EntityEvent): { entity: number; offset: [number, number, number] } | null {
  const parsed = vec3FromEvent(event);
  return parsed ? { entity: parsed.entity, offset: parsed.values } : null;
}

/** `brush:rotation` 的结构化数据优先读取。 */
function rotationFromEvent(event: EntityEvent): { entity: number; angles: [number, number, number] } | null {
  const parsed = vec3FromEvent(event);
  return parsed ? { entity: parsed.entity, angles: parsed.values } : null;
}

/** `brush:offset` / `brush:rotation` 共用的 `<下标>:<x>,<y>,<z>` 解析（三值都必须是有限数）。 */
function parseBrushVec3Detail(
  detail: string | undefined,
): { entity: number; values: [number, number, number] } | null {
  if (!detail) return null;
  const m = /^(-?\d+):(-?[\d.eE+-]+),(-?[\d.eE+-]+),(-?[\d.eE+-]+)$/.exec(detail);
  if (!m) return null;
  const entity = Number.parseInt(m[1], 10);
  if (!Number.isInteger(entity) || entity < 0) return null;
  const values: [number, number, number] = [Number(m[2]), Number(m[3]), Number(m[4])];
  if (!values.every((v) => Number.isFinite(v))) return null;
  return { entity, values };
}

/** 从实体层 `servercommand` / `clientcommand` 的 detail 里解析聊天文本。 */
export function parseSayCommand(detail: string | undefined): string | null {
  if (!detail) return null;
  const m = /^say(?:_team)?\s+(.+)$/i.exec(detail.trim());
  if (!m) return null;
  let text = m[1].trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  text = text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 0 ? text : null;
}

/** 实体副作用宿主：`load` 装配、`update(dt)` 每帧推进、`dispose` 释放。 */
export class EntityGameplay {
  private entitySystem: EntitySystem | null = null;
  private readonly options: EntityGameplayOptions;
  /** 起跳高度默认值（HU）；面板 `jumpSpeed` 应用时由 {@link setDefaultJumpHeight} 更新。 */
  private defaultJumpHeight: number;
  /** 上次看到的物理实例；换图后主线程会建全新 `PhysWorld`，按实例镜像的状态需要重放。 */
  private physRef: GameplayPhysLike | null = null;
  /** 当前激活的屏幕覆盖层材质（VScript `SetScriptOverlayMaterial`）。 */
  private scriptOverlay: string | null = null;
  /** `func_conveyor` 表面传送带体积列表。 */
  private conveyors: {
    entity: Entity;
    min: [number, number, number];
    max: [number, number, number];
  }[] = [];
  /** 带体积的 trigger 列表（debug 碰撞可视化用；game 端可忽略）。 */
  private triggerBoxes: EntityTriggerVolumeView[] = [];
  /** 最近一次下发的水平速度上限 / 跳高（null = 还没下发过）。 */
  private speedCap: number | null = null;
  /** 地图 `sv_maxvelocity` 给的上限（null = 地图没设过）。 */
  private mapSpeedCap: number | null = null;
  /** 用户设置项 `physics.maxHorizontalSpeed`（null = 关闭，只跟随地图）。 */
  private userSpeedCap: number | null = null;
  private jumpHeight: number | null = null;
  private speedModScale = 1;
  private speedModSuppressJump = false;
  private gravityScale = 1;
  private baseGravity = 800;
  private defaultAutobhop: boolean;
  private defaultBhopSpeedClamp: boolean;
  private autobhopApplied: boolean | null = null;
  private bhopClampApplied: boolean | null = null;
  private inNoJumpZone = false;
  private zoneLayoutCache: MapZoneLayout | null = null;
  private lastActiveZoneSig = '';
  /** 已镜像给权威侧的玩家名与 filter 开关（`null` = 还没同步过）。 */
  private playerNamePushed: string | null = null;
  private teleportFilterPushed: boolean | null = null;
  /** 实体 brush 的实心状态镜像（`entity → solid`）：只记录运行期变化过的实体。 */
  private brushSolid = new Map<number, boolean>();
  /** 移动 brush 的位移镜像（`entity → [x,y,z]` 绝对位移）：与 `brushSolid` 同理，实体层动态加载后、物理实例建立前发生的事件要先记下来，`update` 换实例时重放。 */
  private brushOffset = new Map<number, [number, number, number]>();
  /** 旋转 brush 的角度镜像（`entity → [x,y,z]` three 欧拉角，弧度）：旋转只走渲染线，没有物理副作用；换图/重建渲染索引后由宿主按它重放。 */
  private brushRotation = new Map<number, [number, number, number]>();
  /** 传送触发器的启用状态镜像（`entity → enabled`）：地图 `trigger_teleport` 的 `StartDisabled` 在 Rust 建表时只决定初值，运行期 `Enable`/`Disable` 需要本层同步到 `TeleportManager`（否则实体层开了、物理静态表仍是关的，玩家永远传不过去）。 */
  private teleportEnabled = new Map<number, boolean>();
  /** `parentname` 父子关系（`父实体下标 → 子实体下标[]`）：`func_movelinear` 平台移动时，挂在它下面的 prop/brush（矿车、车轮、灯光、旋转体…）要跟着平移。 */
  private childrenByParent = new Map<number, number[]>();
  /** 运行期克隆出的实体镜像（`dstEntity → { src, offset }`）：物理实例换代时按它重放。 */
  private brushClones = new Map<number, { src: number; offset: [number, number, number] }>();
  /** 预索引 `trigger_teleport*` 实体列表，避免每步遍历全图数千实体。 */
  private teleportTriggerEntities: Entity[] = [];
  /** 当前模拟步复用的玩家状态（由 `update(dt, rawState)` 注入，避免同拍多次跨 WASM 调 `phys.state`）。 */
  private stepPlayerState: RawPlayerState | null = null;
  private readonly playerStateBuf: PlayerState = {
    origin: [0, 0, 0],
    velocity: [0, 0, 0],
    angles: [0, 0, 0],
    hullMins: [...DEFAULT_HULL_MINS],
    hullMaxs: [...DEFAULT_HULL_MAXS],
    onGround: false,
    alive: true,
  };

  private readPlayerStateIntoBuf(raw: RawPlayerState): PlayerState {
    const b = this.playerStateBuf;
    b.origin[0] = raw.posX;
    b.origin[1] = raw.posY;
    b.origin[2] = raw.posZ;
    b.velocity[0] = raw.velX ?? 0;
    b.velocity[1] = raw.velY ?? 0;
    b.velocity[2] = raw.velZ ?? 0;
    b.angles[0] = raw.pitch ?? 0;
    b.angles[1] = raw.yaw ?? 0;
    b.angles[2] = 0;
    b.onGround = raw.onGround ?? false;
    b.alive = raw.alive ?? true;
    // 碰撞箱与实体 touch / `autohop_zone` 判定同口径：蹲姿上界取蹲箱高（碰撞箱瞬时切换），
    // 站立保持默认 72 HU。布局与 Rust `Player::maxs` 一致（origin 在脚底，高度 72 / 55）。
    b.hullMaxs[1] = isDucked(raw) ? DUCK_HULL_HEIGHT : DEFAULT_HULL_MAXS[1];
    return b;
  }

  constructor(options: EntityGameplayOptions) {
    this.options = options;
    this.defaultJumpHeight = options.defaultJumpHeight ?? 52.5625;
    this.defaultAutobhop = options.defaultAutobhop ?? true;
    this.defaultBhopSpeedClamp = options.defaultBhopSpeedClamp ?? false;
    const initialCap = options.initialUserSpeedCap;
    if (initialCap != null && Number.isFinite(initialCap) && initialCap > 0) {
      this.userSpeedCap = initialCap;
    }
  }

  /** 当前下发的水平速度上限（诊断/测试用）。 */
  get speedCapApplied(): number | null {
    return this.speedCap;
  }

  /** 设置用户横向限速（`0`/负数/`null` = 关闭，此时只跟随地图 `sv_maxvelocity`）。 */
  setUserSpeedCap(cap: number | null): void {
    this.userSpeedCap = cap != null && Number.isFinite(cap) && cap > 0 ? cap : null;
    this.applyEffectiveSpeedCap();
  }

  /** 按「地图值 ∩ 用户值」重算生效上限并下发渲染物理线 + 权威侧（均未设置时回落 CS:S 默认 3500）。 */
  private applyEffectiveSpeedCap(): void {
    const mapCap = this.mapSpeedCap;
    const userCap = this.userSpeedCap;
    let effective: number;
    if (mapCap != null && userCap != null) effective = Math.min(mapCap, userCap);
    else if (mapCap != null) effective = mapCap;
    else if (userCap != null) effective = userCap;
    else effective = DEFAULT_SV_MAXVELOCITY;
    if (!Number.isFinite(effective) || effective <= 0) return;
    this.speedCap = effective;
    this.options.getPhys()?.set_max_horizontal_speed?.(effective);
    this.options.onSpeedCapChange?.(effective);
  }

  /** 把已生效的上限重放到当前物理实例（宿主/物理实例重建用；不重复通知权威侧）。 */
  private pushSpeedCapToPhys(): void {
    if (this.speedCap == null) return;
    this.options.getPhys()?.set_max_horizontal_speed?.(this.speedCap);
  }

  /** 将 `player_speedmod` 的移速倍率落到物理参数（run/walk/crouch 同比例缩放）。 */
  private pushSpeedModToPhys(phys: GameplayPhysLike | null): void {
    if (!phys?.set_params) return;
    const s = this.speedModScale;
    phys.set_params(JSON.stringify({
      run_speed: 250 * s,
      walk_speed: 130 * s,
      crouch_speed: 85 * s,
    }));
  }

  /** 更新起跳高度默认值（HU）：面板 `jumpSpeed` 应用时由宿主端按 `jumpSpeed²/(2·gravity)` 重算后调用。 */
  setDefaultJumpHeight(height: number): void {
    if (!Number.isFinite(height) || height <= 0) return;
    this.defaultJumpHeight = height;
  }

  /** 更新面板默认自动连跳开关（离开 autohop_zone 时恢复此值）。 */
  setDefaultAutobhop(enabled: boolean): void {
    this.defaultAutobhop = enabled;
  }

  /** 更新面板默认连跳限速开关（离开 nobhop_zone / autohop_zone 时恢复此值）。 */
  setDefaultBhopSpeedClamp(enabled: boolean): void {
    this.defaultBhopSpeedClamp = enabled;
  }

  /** 更新面板基准重力（HU/s²，用于 entity:gravity 倍数乘法）。 */
  setBaseGravity(gravity: number): void {
    if (!Number.isFinite(gravity)) return;
    this.baseGravity = gravity;
  }

  /** 当前地图的区域解析结果（未装载时为 null）。 */
  zoneLayout(): MapZoneLayout | null {
    return this.zoneLayoutCache;
  }

  /** 当前下发的起跳高度（诊断/测试用）。 */
  get jumpHeightApplied(): number | null {
    return this.jumpHeight;
  }

  /** 实体系统本体（debug 面板/诊断需要；未装配为 null）。 */
  get system(): EntitySystem | null {
    return this.entitySystem;
  }

  /** 玩家 `+use`：从视线选最近的可交互实体并触发（`func_button` / `func_door` 等）。 */
  useFromView(eye: [number, number, number], dir: [number, number, number], reach = 80): number {
    const picked = this.entitySystem?.pickUseFromView(eye, dir, reach) ?? null;
    if (!picked) return 0;
    this.entitySystem?.useEntity(picked);
    return 1;
  }

  /** 只选靶不触发（调试可视化用）：返回视线内最近可交互实体的 BSP 下标，-1 = 没有。 */
  pickUseFromView(eye: [number, number, number], dir: [number, number, number], reach = 80): number {
    const picked = this.entitySystem?.pickUseFromView(eye, dir, reach) ?? null;
    return picked ? picked.index : -1;
  }

  /** 按 BSP 下标触发实体 `Use`（F 键选靶后调用）；实体不存在返回 false。 */
  useEntity(index: number): boolean {
    const entity = this.entitySystem?.getEntity(index);
    if (!entity) return false;
    this.entitySystem?.useEntity(entity);
    return true;
  }

  /** 换图装载：装配实体系统、收集 trigger 体积与地图区域；换图时自动释放旧实例。 */
  load(entityIoJson?: string | null, teleportJson?: string | null, mapName?: string): void {
    this.entitySystem?.dispose();
    // 换图/重装实体前先清空上一张图的运行期镜像与地图级覆盖： `attachEntitySystem` 内会同步执行实体 `spawn`
    this.jumpHeight = null;
    this.autobhopApplied = null;
    this.bhopClampApplied = null;
    this.inNoJumpZone = false;
    this.zoneLayoutCache = null;
    this.lastActiveZoneSig = '';
    this.speedModScale = 1;
    this.speedModSuppressJump = false;
    this.gravityScale = 1;
    if (this.scriptOverlay !== null) {
      this.scriptOverlay = null;
      this.options.onScriptOverlayChange?.(null);
    }
    // 换图后地图 `sv_maxvelocity` 会重新下发；这里只清地图值，用户设置项（userSpeedCap）保留。
    this.mapSpeedCap = null;
    this.brushSolid.clear();
    this.brushOffset.clear();
    this.brushRotation.clear();
    this.teleportEnabled.clear();
    this.childrenByParent.clear();
    this.brushClones.clear();
    this.teleportTriggerEntities = [];
    this.stepPlayerState = null;
    this.entitySystem = attachEntitySystem({
      entityIoJson: entityIoJson ?? undefined,
      getPlayerState: () =>
        this.stepPlayerState
          ? this.readPlayerStateIntoBuf(this.stepPlayerState)
          : playerStateFromRaw(this.options.getPlayerState()),
      onEvent: (event) => this.onEntityEvent(event),
    });
    this.collectTriggerVolumes();
    const dests = parseDestinationsFromTeleportJson(teleportJson);
    this.zoneLayoutCache = parseMapZones(this.entitySystem?.entList.entities ?? [], dests, mapName ?? '');
    this.options.onZonesLoaded?.(this.zoneLayoutCache);
    // 出生即「关」的 brush（START_OFF 墙 / StartDisabled 的 func_brush / 拿不到 movedir 的回退门）：Rust 侧建物理世界时已按 `start_solid=false` 排除碰撞，但渲染层没有事件就不会藏几何，于是会出现「能穿过去但看着是关着的门/墙」。
    const attached = this.entitySystem;
    if (attached) {
      for (const entity of attached.entList.entities) {
        if (entity.getBool('doorMotionReady', false)) continue;
        if (entity.getBool('brushRotationReady', false)) continue;
        if (!entityStartsNonSolid(entity)) continue;
        this.brushSolid.set(entity.index, false);
        this.options.onBrushSolidChange?.(entity.index, false);
      }
      // point_template 成员出生摘除（template-registry.ts）：brush 成员的隐藏/非实心
      // 同步进镜像；物理实例晚于本调用建立时由 update 重放。
      for (const index of attached.suppressedBrushIndices()) {
        this.brushSolid.set(index, false);
        this.options.onBrushSolidChange?.(index, false);
      }
      // `prop_dynamic` 的 `StartDisabled` 是纯视觉隐藏（props.cpp:1927-1930 AddEffects(EF_NODRAW)），
      // 在 SDK 里碰撞照旧：所以只发可见性回调，绝不能写进 brushSolid / onBrushSolidChange。
      for (const entity of attached.entList.entities) {
        if ((entity.classname ?? '').toLowerCase() !== 'prop_dynamic') continue;
        if (!entity.getBool('startdisabled', false)) continue;
        this.options.onPropVisibleChange?.(entity.index, false);
      }
      // `parentname` 父子图：本层据此把父 brush 的位移传播给后代（详细动机见字段注释）。
      const byName = new Map<string, number[]>();
      for (const entity of attached.entList.entities) {
        const name = entity.targetname?.toLowerCase();
        if (!name) continue;
        const list = byName.get(name);
        if (list) list.push(entity.index);
        else byName.set(name, [entity.index]);
      }
      for (const entity of attached.entList.entities) {
        const parentName = entity.getRaw('parentname')?.trim().toLowerCase();
        if (!parentName) continue;
        for (const parent of byName.get(parentName) ?? []) {
          const kids = this.childrenByParent.get(parent);
          if (kids) kids.push(entity.index);
          else this.childrenByParent.set(parent, [entity.index]);
        }
      }
      if (this.childrenByParent.size > 0 && this.brushOffset.size > 0) {
        for (const [entity, offset] of [...this.brushOffset]) {
          this.propagateBrushOffsetToDescendants(entity, offset);
        }
      }
      for (const entity of attached.entList.entities) {
        if (entity.classname.startsWith('trigger_teleport')) {
          this.teleportTriggerEntities.push(entity);
        }
      }
    }
    // 立即按「地图值 ∩ 用户值」重放一次生效限速（地图值若在实体装配期已由 `servercommand sv_maxvelocity` 写入，则这里直接取两者较小者）。
    this.applyEffectiveSpeedCap();
  }

  /** 每帧推进：实体 I/O → 跳跃增幅区 → 玩家名门控。物理未就绪时只跑实体。 */
  update(dt: number, rawState?: RawPlayerState): void {
    if (!this.entitySystem) return;
    this.stepPlayerState = rawState ?? null;
    try {
      this.entitySystem.frame(dt);
      const phys = this.options.getPhys();
      if (phys !== this.physRef) {
        this.physRef = phys;
        if (phys) {
          // 换图后主线程是全新 `PhysWorld` 实例（`load` 时它还不存在，见 loadScene →
          // buildPredictionWorld 的顺序）：按实例镜像的状态整体重放一次。跳高置 null 让
          // `updateAutohopZoneJump` 用当前基线重发；玩家名/filter 也要重新推。
          this.jumpHeight = null;
          this.autobhopApplied = null;
          this.bhopClampApplied = null;
          this.pushSpeedCapToPhys();
          if (Math.abs(this.speedModScale - 1) > 1e-6) {
            this.pushSpeedModToPhys(phys);
          }
          if (Math.abs(this.gravityScale - 1) > 1e-6) {
            phys.set_params?.(JSON.stringify({ gravity: this.baseGravity * this.gravityScale }));
          }
          this.playerNamePushed = null;
          this.teleportFilterPushed = null;
          // 先重放克隆体，再重放 solid/offset/teleport。
          for (const [dst, spec] of this.brushClones) {
            phys.clone_brush_entity?.(spec.src, dst, spec.offset[0], spec.offset[1], spec.offset[2]);
          }
          // brush 开关镜像重放：`load` 时物理实例还不存在（见 loadScene →
          // buildPredictionWorld 顺序），期间发生的 `func_wall_toggle` / 门事件要补到新世界。
          for (const [entity, solid] of this.brushSolid) {
            phys.set_brush_solid?.(entity, solid);
          }
          // 移动 brush 位移镜像重放：电梯/移动平台在 `load` 后、物理实例建立前就已被
          // 地图 I/O 设过位置（例如出生即开启的门；movelinear 的初相位也走同一镜像）。
          for (const [entity, offset] of this.brushOffset) {
            phys.set_brush_offset?.(entity, offset[0], offset[1], offset[2]);
          }
          // 传送区开关镜像重放：`load` 后、物理实例建立前发生的阶段推进
          // （`tp_stage01/02` 的 Enable）要补到新世界。
          for (const [entity, enabled] of this.teleportEnabled) {
            phys.set_teleport_enabled?.(entity, enabled);
          }
        }
      }
      // 实体层 `trigger_teleport` 的 Enable/Disable → Rust 静态传送表（每帧只在状态变化时下发）。
      this.syncTeleportTriggers(phys);
      const st = rawState ?? this.options.getPlayerState();
      this.updateMapZones(st, phys);
      this.syncJumpHeight(phys);
      this.updateConveyors(dt, st, phys);
      this.syncPlayerName(phys);
    } finally {
      this.stepPlayerState = null;
    }
  }

  /** 实体运行期统计（实体浏览器 / 诊断面板）。 */
  entityStats(): EntitySystemStats | null {
    return this.entitySystem?.stats() ?? null;
  }

  /** 玩家实体当前 targetname（坐标/名称镜像，仅供诊断）。 */
  playerName(): string {
    return this.entitySystem?.getPlayer()?.targetname ?? '';
  }

  /** 带体积的 trigger 列表（含加速板/其它；不含传送，传送由各端自己的可视化绘制）。 */
  entityTriggerBoxes(): EntityTriggerVolumeView[] {
    return this.triggerBoxes;
  }

  /** 实体 brush 当前实心状态（运行期改过的才有记录；出生态由 Rust 决定）。 */
  brushSolidOf(entity: number): boolean | undefined {
    return this.brushSolid.get(entity);
  }

  /** 移动 brush 当前位移（运行期移动过的才有记录；初相位由实体层事件在 load 期建立）。 */
  brushOffsetOf(entity: number): [number, number, number] | undefined {
    return this.brushOffset.get(entity);
  }

  /** 遍历运行期改过实心状态的实体 brush（entity → 当前是否实心）。渲染侧在「可见性管理权交接」时用它重放几何隐藏/恢复，避免与插件实例状态错位。 */
  forEachBrushSolid(callback: (entity: number, solid: boolean) => void): void {
    for (const [entity, solid] of this.brushSolid) callback(entity, solid);
  }

  /** 实体传送区当前启用状态（运行期同步过的才有记录；初态由 Rust `start_disabled` 决定）。 */
  teleportEnabledOf(entity: number): boolean | undefined {
    return this.teleportEnabled.get(entity);
  }

  /** 把实体层 `trigger_teleport` 的启用状态同步到 Rust 静态传送表。 */
  private syncTeleportTriggers(phys: GameplayPhysLike | null): void {
    const list = this.teleportTriggerEntities;
    if (list.length === 0) return;
    for (let i = 0; i < list.length; i++) {
      const entity = list[i];
      if (entity.markedForDeletion) continue;
      const enabled = !entity.disabled;
      if (this.teleportEnabled.get(entity.index) === enabled) continue;
      this.teleportEnabled.set(entity.index, enabled);
      phys?.set_teleport_enabled?.(entity.index, enabled);
    }
  }

  /** 卸载：释放实体系统并清空缓存。 */
  dispose(): void {
    this.entitySystem?.dispose();
    this.entitySystem = null;
    this.conveyors = [];
    if (this.scriptOverlay !== null) {
      this.scriptOverlay = null;
      this.options.onScriptOverlayChange?.(null);
    }
    this.triggerBoxes = [];
    this.teleportTriggerEntities = [];
    this.stepPlayerState = null;
    this.jumpHeight = null;
    this.autobhopApplied = null;
    this.bhopClampApplied = null;
    this.inNoJumpZone = false;
    this.zoneLayoutCache = null;
    this.lastActiveZoneSig = '';
    this.speedCap = null;
    this.mapSpeedCap = null;
    this.physRef = null;
    this.playerNamePushed = null;
    this.teleportFilterPushed = null;
    this.brushSolid.clear();
    this.brushOffset.clear();
    this.brushRotation.clear();
    this.teleportEnabled.clear();
    this.childrenByParent.clear();
    this.brushClones.clear();
  }

  // 事件 → 物理/权威

  private onEntityEvent(event: EntityEvent): void {
    // trigger_push 一类速度副作用：观测宿主只 emit，在这里落到物理线。
    if (event.kind === 'entity:addVelocity') {
      const v = velocityFromEvent(event);
      if (v) this.applyPlayerVelocity(v, 'add');
    } else if (event.kind === 'entity:baseVelocity') {
      const v = velocityFromEvent(event);
      if (v) this.applyPlayerVelocity(v, 'set');
    } else if (event.kind === 'entity:gravity') {
      const g = Number.parseFloat(event.detail ?? '');
      if (Number.isFinite(g)) {
        this.gravityScale = Math.max(-20, Math.min(40, g));
        this.options.getPhys()?.set_params?.(JSON.stringify({ gravity: this.baseGravity * this.gravityScale }));
      }
    } else if (event.kind === 'entity:speedmod') {
      const parts = (event.detail ?? '').split(':');
      const speed = Number.parseFloat(parts[0] ?? '1');
      const suppressJump = parts[1] === 'true';
      if (Number.isFinite(speed) && speed > 0) {
        this.speedModScale = speed;
        this.speedModSuppressJump = suppressJump;
        const phys = this.options.getPhys();
        this.pushSpeedModToPhys(phys);
        if (phys) {
          const targetJump = suppressJump ? 0 : this.defaultJumpHeight;
          this.jumpHeight = targetJump;
          phys.set_jump_height?.(targetJump);
          this.options.onJumpHeightChange?.(targetJump);
        }
      }
    } else if (event.kind === 'servercommand') {
      // 地图脚本的 `servercommand`（logic_auto OnMapSpawn 等）：目前只认速度上限 `sv_maxvelocity`——surf 图靠它把满速抬到 3500/10000。
      this.applyServerCommand(event.detail ?? '');
      // 同一通道还会携带 `say *...*`（倒计时 / 关卡提示）：chat 与物理参数互斥，
      // 解析不出聊天文本就当作普通 servercommand 已处理完。
      const chat = parseSayCommand(event.detail);
      if (chat) this.options.onChatMessage?.(chat);
    } else if (event.kind === 'clientcommand') {
      // `point_clientcommand` 的 `say`（少数地图用客户端命令打聊天）。
      const chat = parseSayCommand(event.detail);
      if (chat) this.options.onChatMessage?.(chat);
    } else if (event.kind === 'brush') {
      // 实体层 brush 开关（`func_wall_toggle` Toggle、`func_door` 开门/关门）：
      // 落到物理线对应实体 brush 的碰撞开关；物理实例未就绪时先记镜像，建立后重放。
      // 渲染几何不在这一步处理（可见性/动画由宿主另接，见 `onBrushSolidChange`）。
      const brush = solidFromEvent(event);
      if (brush) {
        this.brushSolid.set(brush.entity, brush.solid);
        this.options.getPhys()?.set_brush_solid?.(brush.entity, brush.solid);
        this.options.onBrushSolidChange?.(brush.entity, brush.solid);
      }
    } else if (event.kind === 'brush:offset') {
      // 移动 brush 的几何位移（`func_movelinear` / 门）：物理碰撞与渲染几何必须同步。
      const moved = offsetFromEvent(event);
      if (moved) {
        this.applyBrushOffset(moved.entity, moved.offset);
        this.propagateBrushOffsetToDescendants(moved.entity, moved.offset);
      }
    } else if (event.kind === 'brush:rotation') {
      // 旋转 brush（`func_rotating` / 旋转门）：只写渲染组，物理碰撞保持出生姿态
      // （`World::trace` 尚不支持凸体旋转）。
      const rotated = rotationFromEvent(event);
      if (rotated) this.applyBrushRotation(rotated.entity, rotated.angles);
    } else if (event.kind === 'sprite') {
      // `env_sprite` 的 ShowSprite / HideSprite / ToggleSprite（Sprite.cpp:590-602）。
      const v = toggleFromEvent(event);
      if (v) this.options.onSpriteVisibleChange?.(v.entity, v.on);
    } else if (event.kind === 'particle') {
      // `info_particle_system` 的 Start / Stop（particle_system.cpp:117-118）。
      const v = toggleFromEvent(event);
      if (v) this.options.onParticleActiveChange?.(v.entity, v.on);
    } else if (event.kind === 'prop') {
      // `prop_dynamic` 的 TurnOn / TurnOff；与 brush 分开，避免误关碰撞。
      const v = toggleFromEvent(event);
      if (v) this.options.onPropVisibleChange?.(v.entity, v.on);
    } else if (event.kind === 'brush:clone') {
      const data = event.data;
      if (
        data &&
        typeof data.srcEntity === 'number' &&
        typeof data.entity === 'number' &&
        typeof data.x === 'number' &&
        typeof data.y === 'number' &&
        typeof data.z === 'number'
      ) {
        const offset: [number, number, number] = [data.x, data.y, data.z];
        this.brushClones.set(data.entity, { src: data.srcEntity, offset });
        this.options.getPhys()?.clone_brush_entity?.(data.srcEntity, data.entity, offset[0], offset[1], offset[2]);
        this.options.onBrushClone?.(data.srcEntity, data.entity, offset);
      }
    } else if (event.kind === 'brush:remove') {
      const entity = event.data?.entity;
      if (typeof entity === 'number') {
        this.brushClones.delete(entity);
        this.brushSolid.delete(entity);
        this.brushOffset.delete(entity);
        this.brushRotation.delete(entity);
        this.teleportEnabled.delete(entity);
        this.childrenByParent.delete(entity);
        this.options.getPhys()?.remove_brush_entity?.(entity);
        this.options.onBrushRemove?.(entity);
      }
    } else if (event.kind === 'entity:clonedBatch') {
      this.refreshDynamicClonedIndices();
    } else if (event.kind === 'vscript' && event.data?.isPlayer && event.data.code) {
      const st = this.stepPlayerState ?? this.options.getPlayerState();
      const v = evalPlayerVScriptVelocity(event.data.code, [st.velX ?? 0, st.velY ?? 0, st.velZ ?? 0]);
      if (v) {
        this.options.getPhys()?.set_velocity?.(v[0], v[1], v[2]);
        this.options.onPlayerVelocity?.(v, 'set');
      }
      const overlay = evalPlayerVScriptOverlay(event.data.code);
      if (overlay && overlay.material !== this.scriptOverlay) {
        this.scriptOverlay = overlay.material;
        this.options.onScriptOverlayChange?.(overlay.material);
      }
    }
    this.options.onEntityEvent?.(event);
  }

  /** 克隆批次落地后增量刷新 `childrenByParent` 与 `teleportTriggerEntities`。 */
  private refreshDynamicClonedIndices(): void {
    const entities = this.entitySystem?.entList.entities;
    if (!entities) return;
    this.childrenByParent.clear();
    const byName = new Map<string, number[]>();
    const tpSeen = new Set(this.teleportTriggerEntities);
    for (const entity of entities) {
      const name = entity.targetname?.toLowerCase();
      if (name) {
        const list = byName.get(name);
        if (list) list.push(entity.index);
        else byName.set(name, [entity.index]);
      }
      if (entity.classname.startsWith('trigger_teleport') && !tpSeen.has(entity)) {
        this.teleportTriggerEntities.push(entity);
        tpSeen.add(entity);
      }
    }
    for (const entity of entities) {
      const parentName = entity.getRaw('parentname')?.trim().toLowerCase();
      if (!parentName) continue;
      for (const parent of byName.get(parentName) ?? []) {
        const kids = this.childrenByParent.get(parent);
        if (kids) kids.push(entity.index);
        else this.childrenByParent.set(parent, [entity.index]);
      }
    }
  }

  /** 把某实体的绝对位移同时落到镜像、物理线与宿主渲染回调。 `update` 在物理实例换代时按镜像重放，所以这里必须先写镜像再下发。 */
  private applyBrushOffset(entity: number, offset: [number, number, number]): void {
    this.brushOffset.set(entity, offset);
    const phys = this.options.getPhys();
    phys?.set_brush_offset?.(entity, offset[0], offset[1], offset[2]);
    this.options.onBrushOffsetChange?.(entity, offset);
  }

  /** 把某实体的旋转同时落到镜像与宿主渲染回调（旋转没有物理 setter：碰撞不随旋转）。渲染索引重建后由宿主按 `brushRotation` 镜像重放；这里不重复写事件队列。 */
  private applyBrushRotation(entity: number, angles: [number, number, number]): void {
    this.brushRotation.set(entity, angles);
    this.options.onBrushRotationChange?.(entity, angles);
  }

  /** 沿 `parentname` 父子图把父实体的位移传播给所有后代（含多级：平台→旋转体→车轮）。 */
  private propagateBrushOffsetToDescendants(entity: number, offset: [number, number, number]): void {
    if (this.childrenByParent.size === 0) return;
    const visited = new Set<number>([entity]);
    const stack: number[] = [entity];
    while (stack.length > 0) {
      const parent = stack.pop() as number;
      const children = this.childrenByParent.get(parent);
      if (!children) continue;
      for (const child of children) {
        if (visited.has(child)) continue;
        visited.add(child);
        this.applyBrushOffset(child, offset);
        stack.push(child);
      }
    }
  }

  /** 诊断用：某实体的直接 `parentname` 子实体下标（无则空数组）。 */
  entityChildren(entity: number): readonly number[] {
    return this.childrenByParent.get(entity) ?? [];
  }

  /** 把实体层上报的速度副作用同时施加到物理线并转发给权威 Worker。 */
  private applyPlayerVelocity(velocity: [number, number, number], mode: 'add' | 'set'): void {
    const phys = this.options.getPhys();
    if (mode === 'set') {
      phys?.set_push_velocity?.(velocity[0], velocity[1], velocity[2]);
    } else {
      phys?.add_velocity?.(velocity[0], velocity[1], velocity[2]);
    }
    this.options.onPlayerVelocity?.(velocity, mode);
  }

  /** 处理地图脚本下发的 `servercommand`（`logic_auto OnMapSpawn → point_servercommand`）。 */
  private applyServerCommand(command: string): void {
    for (const line of command.split(/[;\n]/)) {
      const m = /^\s*sv_maxvelocity\s+(-?\d+(?:\.\d+)?)\s*$/i.exec(line);
      if (m) {
        const cap = Number(m[1]);
        if (!Number.isFinite(cap)) continue;
        // 地图值先记下，再与用户设置项取小（见 `setUserSpeedCap`）——用户只能收紧。
        this.mapSpeedCap = cap > 0 ? cap : null;
        this.applyEffectiveSpeedCap();
        continue;
      }
      for (const { name, value } of mapCvarsToPhysicsParams(line)) {
        const rustName = PANEL_TO_RUST[name];
        if (rustName) {
          this.options.getPhys()?.set_params?.(JSON.stringify({ [rustName]: value }));
        }
        this.options.onMapPhysicsParam?.(name, value);
      }
    }
  }

  /** 每帧检测玩家所在地图区域，驱动功能区物理（nojump / nobhop / autohop）并广播区域边沿变化。 */
  private updateMapZones(st: RawPlayerState, phys: GameplayPhysLike | null): void {
    const layout = this.zoneLayoutCache;
    if (!layout || layout.zones.length === 0) return;

    const px0 = st.posX + DEFAULT_HULL_MINS[0];
    const px1 = st.posX + DEFAULT_HULL_MAXS[0];
    const py0 = st.posY + DEFAULT_HULL_MINS[1];
    const py1 = st.posY + (isDucked(st) ? DUCK_HULL_HEIGHT : DEFAULT_HULL_MAXS[1]);
    const pz0 = st.posZ + DEFAULT_HULL_MINS[2];
    const pz1 = st.posZ + DEFAULT_HULL_MAXS[2];

    let inNoJump = false;
    let inAutohop = false;
    let inNoBhop = false;
    const active: MapZone[] = [];
    let sig = '';

    for (let i = 0; i < layout.zones.length; i++) {
      const z = layout.zones[i];
      if (!isAabbIntersectingVolumes(px0, py0, pz0, px1, py1, pz1, z.volumes)) continue;
      active.push(z);
      sig += z.id + '|';
      if (z.kind === 'nojump') inNoJump = true;
      else if (z.kind === 'autohop') inAutohop = true;
      else if (z.kind === 'nobhop') inNoBhop = true;
    }

    this.inNoJumpZone = inNoJump;
    if (phys?.set_params) {
      const targetAutobhop = inAutohop ? true : this.defaultAutobhop;
      const targetClamp = inAutohop ? false : (inNoBhop ? true : this.defaultBhopSpeedClamp);
      if (this.autobhopApplied !== targetAutobhop || this.bhopClampApplied !== targetClamp) {
        this.autobhopApplied = targetAutobhop;
        this.bhopClampApplied = targetClamp;
        phys.set_params(JSON.stringify({ autobhop: targetAutobhop, bhop_speed_clamp: targetClamp }));
      }
    }

    if (sig !== this.lastActiveZoneSig) {
      this.lastActiveZoneSig = sig;
      this.options.onActiveZonesChange?.(active);
    }
  }

  /** 同步起跳高度（受 `player_speedmod` 禁跳、`nojump_zone` 与面板 `defaultJumpHeight` 控制）。 */
  private syncJumpHeight(phys: GameplayPhysLike | null): void {
    if (!phys) return;
    const target = this.speedModSuppressJump || this.inNoJumpZone ? 0 : this.defaultJumpHeight;
    if (this.jumpHeight !== null && Math.abs(this.jumpHeight - target) < JUMP_HEIGHT_EPS) return;
    this.jumpHeight = target;
    phys.set_jump_height?.(target);
    this.options.onJumpHeightChange?.(target);
  }

  /** 表面传送带（`func_conveyor`）：玩家站在其顶面时沿 `movedir` 加速至 `speed`。 */
  private updateConveyors(dt: number, st: RawPlayerState, phys: GameplayPhysLike | null): void {
    if (!phys || !st.onGround || this.conveyors.length === 0 || !(dt > 0)) return;
    const px0 = st.posX + DEFAULT_HULL_MINS[0];
    const px1 = st.posX + DEFAULT_HULL_MAXS[0];
    const pz0 = st.posZ + DEFAULT_HULL_MINS[2];
    const pz1 = st.posZ + DEFAULT_HULL_MAXS[2];
    for (const c of this.conveyors) {
      if (c.entity.markedForDeletion) continue;
      if (st.posY < c.max[1] - 4 || st.posY > c.max[1] + 4) continue;
      if (px1 < c.min[0] || px0 > c.max[0] || pz1 < c.min[2] || pz0 > c.max[2]) continue;
      const dir = c.entity.get<[number, number, number]>('conveyorDir');
      const rawSpeed = c.entity.getNumber('speed', 0);
      if (!dir || rawSpeed === 0) continue;
      const pushDir: [number, number, number] = rawSpeed < 0 ? [-dir[0], -dir[1], -dir[2]] : dir;
      const targetSpeed = Math.abs(rawSpeed);
      const curProj = (st.velX ?? 0) * pushDir[0] + (st.velY ?? 0) * pushDir[1] + (st.velZ ?? 0) * pushDir[2];
      if (curProj < targetSpeed) {
        const delta = Math.min(targetSpeed - curProj, targetSpeed * Math.min(1, dt * 10));
        phys.add_velocity?.(pushDir[0] * delta, pushDir[1] * delta, pushDir[2] * delta);
      }
      break;
    }
  }

  /** 把玩家实体当前 targetname 同步给权威侧（变化才回调）。 */
  private syncPlayerName(phys: GameplayPhysLike | null): void {
    const name = this.entitySystem?.getPlayer()?.targetname ?? '';
    // 主线程物理与权威 Worker 必须同参：两侧各自跑 teleport.check，名门控分叉会让
    // 「权威回卷了、画面没回卷」或反之（渲染侧没有反向同步传送的通道）。
    const filterEnabled =
      (globalThis as unknown as { __vbspTeleportFilterOff?: boolean }).__vbspTeleportFilterOff !== true;
    if (name === this.playerNamePushed && filterEnabled === this.teleportFilterPushed) return;
    this.playerNamePushed = name;
    this.teleportFilterPushed = filterEnabled;
    phys?.set_teleport_player_name?.(name);
    phys?.set_teleport_filter_enabled?.(filterEnabled);
    this.options.onPlayerNameChange?.(name);
  }

  /** 收集实体运行时里带体积的 `trigger_*`（排除 `trigger_teleport*`：传送触发器由各端自己的凸包可视化绘制）与 `func_conveyor` 体积。 */
  private collectTriggerVolumes(): void {
    const boxes: EntityTriggerVolumeView[] = [];
    const conveyors: {
      entity: Entity;
      min: [number, number, number];
      max: [number, number, number];
    }[] = [];
    const entities = this.entitySystem?.entList.entities ?? [];
    for (const entity of entities) {
      if (entity.classname === 'func_conveyor') {
        for (const volume of entity.volumes) {
          conveyors.push({
            entity,
            min: [volume.mins[0], volume.mins[1], volume.mins[2]],
            max: [volume.maxs[0], volume.maxs[1], volume.maxs[2]],
          });
        }
        continue;
      }
      if (!entity.classname.startsWith('trigger')) continue;
      if (entity.classname.startsWith('trigger_teleport')) continue;
      for (const volume of entity.volumes) {
        boxes.push({
          classname: entity.classname,
          targetname: entity.targetname,
          min: { x: volume.mins[0], y: volume.mins[1], z: volume.mins[2] },
          max: { x: volume.maxs[0], y: volume.maxs[1], z: volume.maxs[2] },
        });
      }
    }
    this.triggerBoxes = boxes;
    this.conveyors = conveyors;
  }
}
