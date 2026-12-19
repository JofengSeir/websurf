/** 实体运行期 → 物理 / 权威 Worker 的副作用宿主（三端共享装配）。 */
import {
  attachEntitySystem,
  type EntityDamageEventData,
  type ThrusterEventData,
  type WorldTextEventData,
} from '../entity/attach.js';
import type { Entity } from '../entity/base-entity.js';
import { passesTriggerFilters } from '../entity/classes/base.js';
import {
  SF_THRUSTER_FORCE,
  SF_THRUSTER_IGNORE_POS,
  SF_THRUSTER_LOCAL_ORIENTATION,
  SF_THRUSTER_TORQUE,
  thrusterDirection,
} from '../entity/classes/thrusters.js';
import type { MapLoadType } from '../entity/classes/logic.js';
import { OutputTyped } from '../entity/entity-io.js';
import { entityStartsNonSolid } from '../entity/start-solid.js';
import { DEFAULT_HULL_MAXS, DEFAULT_HULL_MINS, type RawPlayerState } from '../entity/host.js';
import type { EntitySystem, EntitySystemStats } from '../entity/entity-system.js';
import type { EntityEvent, PlayerState, ThrusterState, WorldTextUpdate } from '../entity/types.js';
import { mapCvarsToPhysicsParams } from '../phys/map-cvars.js';
import { PANEL_TO_RUST } from '../phys/param-names.js';
import { PlayerLifecycle } from './player-lifecycle.js';
import { RoundController, type RoundState } from './round-controller.js';
import type { VScriptInvocation, VScriptResult, VScriptRuntime } from './vscript/types.js';
import { createEntityVScriptRuntime, type VScriptTraceWorld } from './vscript-entity-adapter.js';
import { evalPlayerVScriptOverlay, evalPlayerVScriptVelocity } from './vscript-velocity.js';
import {
  isAabbIntersectingVolumes,
  parseDestinationsFromTeleportJson,
  parseMapZones,
  type MapZone,
  type MapZoneLayout,
} from './map-zones.js';
import {
  isDucked,
  offsetFromEvent,
  parseSayCommand,
  rotationFromEvent,
  solidFromEvent,
  toggleFromEvent,
  velocityFromEvent,
} from './entity-event-parsers.js';
import { WeaponController, type AttackOutcome, type WeaponHudState } from './weapon-controller.js';

export { parseSayCommand } from './entity-event-parsers.js';

/** `phys_thruster` 推力换算：力单位 → 推进刷子加速度，带阻尼与限速，避免脚本每拍改力导致速度失控。 */
const THRUSTER_ACCEL_PER_FORCE = 0.2;
const THRUSTER_DAMPING_PER_SECOND = 2;
const THRUSTER_MAX_SPEED = 450;
const THRUSTER_MAX_STEP = 0.1;
/** 推进器偏移（HU）× 力 → 绕 Y 轴的角加速度（rad/s²）；32×32 盒体的 Iy/m=(32²+32²)/12，再乘线性推力的 0.2 归一化。 */
const THRUSTER_TURN_ACCEL_PER_TORQUE = 0.00117;
const THRUSTER_TURN_DAMPING_PER_SECOND = 2;
const THRUSTER_MAX_TURN_SPEED = 8;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
/** `trigger_hurt.damage` 达到此值视为整队清场：地图用被 Enable 的致命 hurt 代替玩家被全歼。 */
const LETHAL_TRIGGER_HURT_DAMAGE = 1_000_000;
/** ZE 地图的关卡阶段计数器；Source 在 OnMapSpawn → GetValue 时才切 logic_case。 */
const ROUND_LEVEL_COUNTER_NAME = 'level_counter';

interface LevelCounterSnapshot {
  entityIndex: number;
  value: number;
  hitMin: boolean;
  hitMax: boolean;
}

interface ThrusterBinding {
  attachName: string;
  target: number | null;
  active: boolean;
  force: number;
  /** 推进器本地朝向（Source pitch/yaw → 项目 Y-up 单位向量）。 */
  direction: [number, number, number];
  flags: number;
  /** 推进器相对附着目标的偏移，已转到目标的本地坐标系（HU）；用于 FORCE 无扭矩或 TORQUE 计算。 */
  localOffset: [number, number, number] | null;
}

interface DrivenBrushBody {
  offset: [number, number, number];
  velocity: [number, number, number];
  angularVelocity: number;
  linearDamping: number;
  angularDamping: number;
}

/** 绕项目 +Y 旋转（three 的 Y 欧拉角）；保持 Source yaw 的正方向。 */
function rotateAroundY(v: readonly [number, number, number], radians: number): [number, number, number] {
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
}

/** `overridescript` 是历届 Source 物理对象的逗号键值属性；推进器驱动的 brush 沿用 damping/rotdamping。 */
function thrusterDamping(entity: Entity): { linear: number; angular: number } {
  let linear = THRUSTER_DAMPING_PER_SECOND;
  let angular = THRUSTER_TURN_DAMPING_PER_SECOND;
  const tokens = (entity.getRaw('overridescript') ?? '').split(',');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const key = tokens[i].trim().toLowerCase();
    const value = Number(tokens[i + 1].trim());
    if (!Number.isFinite(value) || value < 0) continue;
    if (key === 'damping') linear = value;
    else if (key === 'rotdamping') angular = value;
  }
  return { linear, angular };
}

/** 可注入的 VScript 运行时面；ze-script 的运行时实现按实体下标执行脚本。 */
export type VScriptRuntimeLike = VScriptRuntime;

/** 宿主需要的最小物理面（`PhysWorld` 的相关子集；各方法都可缺省，缺省即跳过该副作用）。 */
export interface GameplayPhysLike {
  /** 把玩家队伍同步到物理侧（T/CT 语义由物理实现决定）。 */
  set_player_team?(team: number): void;
  /** 回合重开时让物理侧回到出生点并清空速度。 */
  respawn?(): void;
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
  /** 首次装载的实体地图加载语义；默认 newgame / multiplayer=true / roundRestart=false。 */
  loadType?: MapLoadType;
  multiplayer?: boolean;
  roundRestart?: boolean;
  /** 可选 VScript 运行时；未注入时若地图带 pak 脚本则自动装配默认运行时。 */
  vscriptRuntime?: VScriptRuntimeLike | null;
  /** 每次脚本装载/调用后的结果（含失败诊断）；用于宿主观测与验证。 */
  onVScriptResult?: (result: VScriptResult) => void;
  /** 玩家生命/存活变化（伤害、治疗、死亡、回合重生）。 */
  onPlayerHealthChange?: (health: number, alive: boolean) => void;
  /** 玩家队伍变化（SetTeam/AddOutput teamnum 或回合重生）。 */
  onPlayerTeamChange?: (team: number) => void;
  /** 回合阶段、回合序号或计时设置变化；逐帧剩余时间从 `roundState` 读取。 */
  onRoundStateChange?: (state: RoundState) => void;
  /** point_worldtext 的运行期文本/样式覆盖。 */
  onWorldTextChange?: (entity: number, update: WorldTextUpdate) => void;
  /** phys_thruster 的有效推力状态变化。 */
  onThrusterChange?: (entity: number, state: ThrusterState) => void;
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
  /** `env_beam` 的 TurnOn / TurnOff / Toggle 可见性变化。 */
  onBeamVisibleChange?: (entity: number, visible: boolean) => void;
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

/** 实体副作用宿主：`load` 装配、`update(dt)` 每帧推进、`dispose` 释放。 */
export class EntityGameplay {
  /** 玩家与实体接触判定需要 tick 前状态；player-presentation 据此传入第三参。 */
  readonly requiresPreTickState = true;
  private readonly weaponState = new WeaponController();
  private entitySystem: EntitySystem | null = null;
  private readonly options: EntityGameplayOptions;
  private vscriptRuntime: VScriptRuntimeLike | null;
  /** 自动装配运行时绑定的实体系统；换图释放旧系统时据此丢弃旧运行时。 */
  private autoVScriptSystem: EntitySystem | null = null;
  /** `attachEntitySystem` 尚在 load 回调中时 `entitySystem` 还没赋值；脚本上下文即时查活体用这个系统。 */
  private scriptDispatchSystem: EntitySystem | null = null;
  /** 当前运行时已装载过 `vscripts` 的实体下标；避免同地图 spawn 钩子与载入后补扫重复执行顶层脚本。 */
  private readonly loadedScriptEntities = new Set<number>();
  private vscriptAutoDisabled = false;
  private playerLifecycleState = new PlayerLifecycle();
  private roundStateMachine = new RoundController();
  /** 同地图回合重载沿用同一 EntitySystem，只把加载语义改为 roundRestart。 */
  private pendingRoundRestart = false;
  /** 回合重开前快照的 Level_Counter 状态；新一局克隆体 spawn 完成后、activate 前同步恢复。 */
  private pendingLevelCounter: LevelCounterSnapshot | null = null;
  private entityIoSource: string | null = null;
  private teleportJsonSource: string | null = null;
  private mapNameSource = '';
  private readonly preTickStateBuf: PlayerState = {
    origin: [0, 0, 0],
    velocity: [0, 0, 0],
    angles: [0, 0, 0],
    hullMins: [...DEFAULT_HULL_MINS],
    hullMaxs: [...DEFAULT_HULL_MAXS],
    onGround: false,
    alive: true,
  };
  private reportedHealth: number | null = null;
  private reportedAlive: boolean | null = null;
  private reportedTeam: number | null = null;
  private reportedRoundSig = '';
  private playerTeamPushed: number | null = null;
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
  /** `phys_thruster` 下发表：推进器实体下标 → 依附的 brush 目标与当前推力方向。 */
  private thrusterBindings = new Map<number, ThrusterBinding>();
  /** 装配期（`entitySystem` 尚未挂接）收到的推进器状态；挂接完成后补建绑定。 */
  private pendingThrusters = new Map<number, ThrusterState>();
  /** 被推进器驱动的 brush 运动状态（实体下标 → 位移/速度）；与 `brushOffset` 同步并通过物理位移下发。 */
  private drivenBrushes = new Map<number, DrivenBrushBody>();
  /** 旋转 brush 的角度镜像（`entity → [x,y,z]` three 欧拉角，弧度）：旋转只走渲染线，没有物理副作用；换图/重建渲染索引后由宿主按它重放。 */
  private brushRotation = new Map<number, [number, number, number]>();
  /** 传送触发器的启用状态镜像（`entity → enabled`）：地图 `trigger_teleport` 的 `StartDisabled` 在 Rust 建表时只决定初值，运行期 `Enable`/`Disable` 需要本层同步到 `TeleportManager`（否则实体层开了、物理静态表仍是关的，玩家永远传不过去）。 */
  private teleportEnabled = new Map<number, boolean>();
  /** `parentname` 父子关系（`父实体下标 → 子实体下标[]`）：`func_movelinear` 平台移动时，挂在它下面的 prop/brush（矿车、车轮、灯光、旋转体…）要跟着平移。 */
  private childrenByParent = new Map<number, number[]>();
  /** 实体出生时的基准 origin 与体积 AABB，供位移同步回写逻辑坐标与射线/触发盒。 */
  private entityBaseCoords = new WeakMap<Entity, { origin: [number, number, number]; volumes: { mins: [number, number, number]; maxs: [number, number, number] }[] }>();
  /** 挂在 `!player` 上的子实体相对玩家的基准偏移（神器按钮、特效、maker 等）。 */
  private playerParentDelta = new WeakMap<Entity, [number, number, number]>();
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

  private fillPlayerState(b: PlayerState, raw: RawPlayerState): PlayerState {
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
    b.alive = (raw.alive ?? true) && this.playerLifecycleState.alive;
    // 碰撞箱与实体 touch / `autohop_zone` 判定同口径：蹲姿上界取蹲箱高（碰撞箱瞬时切换），
    // 站立保持默认 72 HU。布局与 Rust `Player::maxs` 一致（origin 在脚底，高度 72 / 55）。
    b.hullMaxs[1] = isDucked(raw) ? DUCK_HULL_HEIGHT : DEFAULT_HULL_MAXS[1];
    return b;
  }

  private readPlayerStateIntoBuf(raw: RawPlayerState): PlayerState {
    return this.fillPlayerState(this.playerStateBuf, raw);
  }

  constructor(options: EntityGameplayOptions) {
    this.options = options;
    this.vscriptRuntime = options.vscriptRuntime ?? null;
    this.defaultJumpHeight = options.defaultJumpHeight ?? 52.5625;
    this.defaultAutobhop = options.defaultAutobhop ?? true;
    this.defaultBhopSpeedClamp = options.defaultBhopSpeedClamp ?? false;
    const initialCap = options.initialUserSpeedCap;
    if (initialCap != null && Number.isFinite(initialCap) && initialCap > 0) {
      this.userSpeedCap = initialCap;
    }
  }

  /** 回合状态机（只读查询优先走 `roundState`）；状态变化由 `onRoundStateChange` 通知。 */
  get roundController(): RoundController {
    return this.roundStateMachine;
  }

  /** 玩家生命/队伍模型；外部 AddOutput 同步后这里反映规范值。 */
  get playerLifecycle(): PlayerLifecycle {
    return this.playerLifecycleState;
  }

  get roundState(): RoundState {
    return this.roundStateMachine.state;
  }

  get playerHealth(): number { return this.playerLifecycleState.health; }
  get playerAlive(): boolean { return this.playerLifecycleState.alive; }
  get playerTeam(): number { return this.playerLifecycleState.team; }
  get fallDamageScale(): number { return this.roundStateMachine.fallDamageScale; }

  /** 当前实体地图的 pak 脚本表（重载后为新实体系统的副本）。 */
  get scripts(): Readonly<Record<string, string>> {
    return this.entitySystem?.scripts ?? {};
  }

  /** 安装/替换 VScript 运行时；非空时清空旧 scope 并挂载当前地图实体的 vscripts。 */
  setVScriptRuntime(runtime: VScriptRuntimeLike | null): void {
    this.vscriptAutoDisabled = runtime === null;
    // 调用方显式持有后不再由换图释放自动实例。
    this.autoVScriptSystem = null;
    if (this.vscriptRuntime === runtime) return;
    this.vscriptRuntime = runtime;
    this.loadedScriptEntities.clear();
    if (runtime === null) return;
    runtime.reset();
    this.preloadScripts();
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

  /** 玩家射击选靶（返回视线内最近可受击实体的 BSP 下标，-1 = 无）。 */
  pickDamageableFromView(eye: [number, number, number], dir: [number, number, number], reach = 4096): number {
    const picked = this.entitySystem?.pickDamageableFromView(eye, dir, reach) ?? null;
    return picked ? picked.index : -1;
  }

  /** 玩家射击造成伤害（左键开火：打 Boss `func_physbox*`、打碎 `func_breakable`、触发射击 `func_button`）。 */
  damageFromView(eye: [number, number, number], dir: [number, number, number], amount = 25, reach = 4096): number {
    if (!this.playerLifecycleState.alive) return 0;
    return this.entitySystem?.damageFromView(eye, dir, amount, reach) ?? 0;
  }

  /**
   * 玩家左键开火：已有枪械时按当前武器规格扣弹并计算伤害，空仓/换弹/冷却中不吞后续点击。
   * 尚未拾取枪械时保留原来的 25 点徒手射击。`fired=false` 时调用方不应播放命中/开火反馈。
   */
  attackFromView(eye: [number, number, number], dir: [number, number, number], fallbackDamage = 25, reach = 4096): AttackOutcome {
    if (!this.playerLifecycleState.alive) return { fired: false, hit: 0 };
    if (this.weaponState.equipped) {
      const spec = this.weaponState.consumeShot();
      if (!spec) return { fired: false, hit: 0 };
      return { fired: true, hit: this.entitySystem?.damageFromView(eye, dir, spec.damage, reach) ?? 0 };
    }
    return { fired: true, hit: this.entitySystem?.damageFromView(eye, dir, fallbackDamage, reach) ?? 0 };
  }

  /** 当前武器 HUD 数据；未装备枪械时为 null。 */
  getWeaponHud(): WeaponHudState | null {
    return this.weaponState.hud;
  }

  /** 主动换弹（右键）；不可换弹时返回 false。 */
  reloadWeapon(): boolean {
    return this.weaponState.reload();
  }

  /** 换图装载：装配实体系统、收集 trigger 体积与地图区域；换图时自动释放旧实例。 */
  load(entityIoJson?: string | null, teleportJson?: string | null, mapName?: string): void {
    const roundReload = this.pendingRoundRestart;
    const previousNonSolid = roundReload
      ? [...this.brushSolid].filter(([, solid]) => !solid).map(([index]) => index)
      : [];
    const roundLevelCounter = roundReload ? this.snapshotLevelCounter() : null;
    this.pendingRoundRestart = false;
    this.pendingLevelCounter = roundLevelCounter;
    this.entityIoSource = entityIoJson ?? null;
    this.teleportJsonSource = teleportJson ?? null;
    this.mapNameSource = mapName ?? '';
    if (roundReload) {
      this.playerLifecycleState.respawn(3);
      this.physRef = null;
    } else {
      this.entitySystem?.dispose();
      this.entitySystem = null;
      if (this.autoVScriptSystem !== null) {
        this.vscriptRuntime = null;
        this.autoVScriptSystem = null;
      }
      this.playerLifecycleState = new PlayerLifecycle();
      this.roundStateMachine = new RoundController();
    }
    // 作用域必须在 spawn 输出前存在：回合重开保留共享 Root Table（::），换图才整机重置。
    this.loadedScriptEntities.clear();
    if (roundReload && typeof this.vscriptRuntime?.resetScopes === 'function') {
      this.vscriptRuntime.resetScopes();
    } else {
      this.vscriptRuntime?.reset();
    }
    this.reportedHealth = null;
    this.reportedAlive = null;
    this.reportedTeam = null;
    this.reportedRoundSig = '';
    this.playerTeamPushed = null;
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
    this.weaponState.reset();
    if (this.scriptOverlay !== null) {
      this.scriptOverlay = null;
      this.options.onScriptOverlayChange?.(null);
    }
    // 换图后地图 `sv_maxvelocity` 会重新下发；这里只清地图值，用户设置项（userSpeedCap）保留。
    this.mapSpeedCap = null;
    this.brushSolid.clear();
    this.brushOffset.clear();
    this.brushRotation.clear();
    this.thrusterBindings.clear();
    this.pendingThrusters.clear();
    this.drivenBrushes.clear();
    this.teleportEnabled.clear();
    this.childrenByParent.clear();
    this.brushClones.clear();
    this.teleportTriggerEntities = [];
    this.stepPlayerState = null;
    if (!roundReload) this.scriptDispatchSystem = null;
    const loadType = this.options.loadType ?? 'newgame';
    const multiplayer = this.options.multiplayer ?? true;
    let attached: EntitySystem | null;
    if (roundReload && this.entitySystem && entityIoJson) {
      // 同图重开保留实体系统实例；重新执行 spawn/activate，使 logic_auto 再次 OnMultiNewRound。
      attached = this.entitySystem;
      attached.setLoadOptions({ loadType, multiplayer, roundRestart: true });
      attached.load(entityIoJson);
    } else {
      attached = attachEntitySystem({
        entityIoJson: entityIoJson ?? undefined,
        getPlayerState: () => {
          if (this.stepPlayerState) return this.readPlayerStateIntoBuf(this.stepPlayerState);
          const raw = this.options.getPlayerState();
          return this.fillPlayerState(this.playerStateBuf, raw);
        },
        onEvent: (event) => this.onEntityEvent(event),
        onEntitySpawned: (entity, system) => this.onEntitySpawned(entity, system),
        onEntitySpawnedPost: (entity) => this.onEntitySpawnedPost(entity),
        loadType,
        multiplayer,
        roundRestart: this.options.roundRestart ?? false,
      });
      this.entitySystem = attached;
    }
    if (this.pendingThrusters.size > 0) {
      for (const [index, state] of this.pendingThrusters) this.updateThrusterBinding(index, state);
      this.pendingThrusters.clear();
    }
    this.scriptDispatchSystem = attached;
    this.ensureVScriptRuntime(attached);
    if (!attached && this.autoVScriptSystem !== null) {
      this.vscriptRuntime = null;
      this.autoVScriptSystem = null;
      this.loadedScriptEntities.clear();
    }
    this.collectTriggerVolumes();
    const dests = parseDestinationsFromTeleportJson(teleportJson);
    this.zoneLayoutCache = parseMapZones(attached?.entList.entities ?? [], dests, mapName ?? '');
    this.options.onZonesLoaded?.(this.zoneLayoutCache);
    // 出生即「关」的 brush（START_OFF 墙 / StartDisabled 的 func_brush / 拿不到 movedir 的回退门）：Rust 侧建物理世界时已按 `start_solid=false` 排除碰撞，但渲染层没有事件就不会藏几何，于是会出现「能穿过去但看着是关着的门/墙」。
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
      // 回合重开复用的是同一个 PhysWorld，只调用 `respawn()` 复位玩家；上一回合被 Kill / Break
      // 直接关掉的静态 brush 不会因重建实体而重新变实。若本回合的初始状态没有再次把它标成非实心，
      // 就把碰撞和显示一起恢复，避免重开后的同位置出现"看不见的墙"。模板摘除和 START_OFF 的项
      // 已在上面的循环写入 false，因此这里只处理新回合没有盖戳的旧非实心项。
      if (previousNonSolid.length > 0) {
        const phys = this.options.getPhys();
        for (const index of previousNonSolid) {
          if (!attached.getEntity(index) || this.brushSolid.has(index)) continue;
          this.brushSolid.set(index, true);
          phys?.set_brush_solid?.(index, true);
          this.options.onBrushSolidChange?.(index, true);
        }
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
    this.syncPlayerLifecycle();
    this.reportPlayerLifecycle();
    this.publishRoundState(true);
    // 立即按「地图值 ∩ 用户值」重放一次生效限速（地图值若在实体装配期已由 `servercommand sv_maxvelocity` 写入，则这里直接取两者较小者）。
    this.applyEffectiveSpeedCap();
  }

  /**
   * 每帧推进：实体 I/O → 跳跃增幅区 → 玩家名门控 → 回合计时。物理未就绪时只跑实体。
   * `preState` 是 tick 前的玩家状态，仅用于 trigger 接触判定；脚本和其余逻辑读 post-tick 状态。
   * 旧调用方省略第三参时，接触判定退回当前（post）状态。
   */
  update(dt: number, rawState?: RawPlayerState, preState?: RawPlayerState): void {
    if (!this.entitySystem) return;
    const postRaw = rawState ?? this.options.getPlayerState();
    this.syncPlayerLifecycle();
    this.stepPlayerState = postRaw;
    this.readPlayerStateIntoBuf(postRaw);
    if (preState) this.fillPlayerState(this.preTickStateBuf, preState);
    try {
      this.entitySystem.frame(dt, preState ? this.preTickStateBuf : undefined);
      this.syncPlayerLifecycle();
      const phys = this.options.getPhys();
      if (phys !== this.physRef) {
        this.physRef = phys;
        if (phys) {
          this.playerTeamPushed = null;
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
      this.reportPlayerLifecycle();
      this.weaponState.update(dt);
      this.stepThrusterDrivenBrushes(dt);
      const st = postRaw;
      this.syncDynamicParents(st);
      // 实体层 `trigger_teleport` 的 Enable/Disable → Rust 静态传送表（每帧只在状态变化时下发）。
      this.syncTeleportTriggers(phys);
      this.updateMapZones(st, phys);
      this.syncJumpHeight(phys);
      this.updateConveyors(dt, st, phys);
      this.syncPlayerName(phys);
      const roundTick = this.roundStateMachine.tick(dt);
      if (roundTick.restarted) this.restartRound();
      else this.publishRoundState();
      this.reportPlayerLifecycle();
    } finally {
      this.stepPlayerState = null;
    }
  }

  /** 吸收伪实体上由 AddOutput / 脚本写入的 health 与 teamnum，并把规范值写回实体字段。 */
  private syncPlayerLifecycle(): void {
    const player = this.entitySystem?.getPlayer();
    if (!player) return;
    const changes = this.playerLifecycleState.syncFromEntity(player);
    if (changes.teamChanged) this.reportedTeam = null;
  }

  /** 仅在玩家生命/队伍或回合阶段、设置真正变化时通知宿主；逐帧倒计时由宿主读取 `roundState`。 */
  private reportPlayerLifecycle(): void {
    const life = this.playerLifecycleState;
    const diedThisStep = this.reportedAlive === true && !life.alive;
    if (this.reportedHealth !== life.health || this.reportedAlive !== life.alive) {
      this.reportedHealth = life.health;
      this.reportedAlive = life.alive;
      this.options.onPlayerHealthChange?.(life.health, life.alive);
    }
    // 单人死亡边沿：冻结期也可能被地图脚本/触发伤害杀死；冻结期同样进入结束倒计时，
    // 否则这次边沿会被吞掉，玩家要等到整轮计时（可能 20 分钟）耗尽才复活。
    if (diedThisStep && this.roundStateMachine.phase !== 'ended') {
      if (this.roundStateMachine.endRound()) this.publishRoundState();
    }
    if (this.reportedTeam !== life.team) {
      this.reportedTeam = life.team;
      this.options.onPlayerTeamChange?.(life.team);
    }
    const phys = this.options.getPhys();
    if (phys && typeof phys.set_player_team === 'function' && this.playerTeamPushed !== life.team) {
      this.playerTeamPushed = life.team;
      phys.set_player_team(life.team);
    }
  }

  private publishRoundState(force = false): void {
    const state = this.roundStateMachine.state;
    const signature = [state.phase, state.roundNumber, state.freezeTime, state.roundTime, state.roundEndDelay, state.fallDamageScale].join('|');
    if (!force && signature === this.reportedRoundSig) return;
    this.reportedRoundSig = signature;
    this.options.onRoundStateChange?.(state);
  }

  /** 在 pak scripts 表里按完整路径或 basename（大小写不敏感）解析脚本源。 */
  private resolveScriptSource(filename: string, scripts: Readonly<Record<string, string>> = this.entitySystem?.scripts ?? {}): string | null {
    const normalize = (value: string) => value.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    const wanted = normalize(filename);
    if (!wanted) return null;
    const wantedBase = wanted.slice(wanted.lastIndexOf('/') + 1);
    let basenameMatch: string | null = null;
    for (const [key, source] of Object.entries(scripts)) {
      const candidate = normalize(key);
      const candidateBase = candidate.slice(candidate.lastIndexOf('/') + 1);
      if (candidate === wanted || candidate.endsWith('/' + wanted)) return source;
      if (basenameMatch === null && candidateBase === wantedBase) basenameMatch = source;
    }
    return basenameMatch;
  }

  /** 地图带 pak 脚本且调用方未显式禁用时，自动装配默认 VScript 运行时并在重装后重载作用域。 */
  private ensureVScriptRuntime(system: EntitySystem | null, preload = true): void {
    if (!system) return;
    if (this.vscriptRuntime === null && this.options.vscriptRuntime === undefined
      && !this.vscriptAutoDisabled && Object.keys(system.scripts).length > 0) {
      this.vscriptRuntime = createEntityVScriptRuntime(system, {
        getPhys: () => this.options.getPhys() as unknown as VScriptTraceWorld | null,
        onPlayerVelocity: (velocity) => {
          this.options.getPhys()?.set_velocity?.(velocity[0], velocity[1], velocity[2]);
          this.options.onPlayerVelocity?.(velocity, 'set');
        },
        onScriptOverlay: (material) => {
          if (material !== this.scriptOverlay) {
            this.scriptOverlay = material;
            this.options.onScriptOverlayChange?.(material);
          }
        },
        onChatMessage: (message) => this.options.onChatMessage?.(message),
        onThinkResult: (result) => this.reportVScript(result),
        log: (message) => console.warn(`[entity-gameplay] ${message}`),
      });
      this.autoVScriptSystem = system;
      this.loadedScriptEntities.clear();
    }
    if (!this.vscriptRuntime) return;
    if (preload) this.preloadScripts();
  }

  /** 在 `EntitySystem` 的 spawn 钩子里先建立作用域；模板克隆的出生输出因此能调用脚本函数。 */
  private onEntitySpawned(entity: Entity, system: EntitySystem): void {
    this.scriptDispatchSystem = system;
    this.ensureVScriptRuntime(system, false);
    this.loadEntityScripts(entity, system);
  }

  /** `spawn()` 之后、`activate()` 之前同步恢复；地图的 `logic_auto` 在下次 think 的 0.2s 后才 `GetValue`。 */
  private onEntitySpawnedPost(entity: Entity): void {
    const pending = this.pendingLevelCounter;
    if (!pending || entity.index !== pending.entityIndex || !this.isLevelCounterEntity(entity)) return;
    const out = entity.output('OutValue');
    if (!(out instanceof OutputTyped)) return;
    out.init(pending.value);
    entity.set('hitMin', pending.hitMin);
    entity.set('hitMax', pending.hitMax);
    // 只恢复上一回合存活的计数器一次，避免同回合后来动态生成的同名计数器再次吃旧快照。
    this.pendingLevelCounter = null;
  }

  /** 回合重开前快照 ZE 关卡计数器（`OutValue` 本地值、hit 锁存）；不触发输出。 */
  private snapshotLevelCounter(): LevelCounterSnapshot | null {
    const system = this.entitySystem;
    if (!system) return null;
    for (const entity of system.entList.entities) {
      if (!this.isLevelCounterEntity(entity)) continue;
      const out = entity.output('OutValue');
      if (out instanceof OutputTyped) {
        const value = out.get();
        if (typeof value === 'number' && Number.isFinite(value)) {
          return {
            entityIndex: entity.index,
            value,
            hitMin: entity.getBool('hitMin', false),
            hitMax: entity.getBool('hitMax', false),
          };
        }
      }
    }
    return null;
  }

  /** 计数器通常由 point_template 克隆（targetname 可能带 `&NNNN`），地图还会把 classname 改成 info_target；以 classChain 认类。 */
  private isLevelCounterEntity(entity: Entity): boolean {
    const name = (entity.targetname ?? '').toLowerCase().replace(/&\d{4}$/, '');
    if (name !== ROUND_LEVEL_COUNTER_NAME) return false;
    return entity.classChain.some((cls) => cls.name === 'math_counter');
  }

  private reportVScript(result: VScriptResult | null): void {
    if (result) this.options.onVScriptResult?.(result);
  }

  /** 给带原始 `vscripts` 键的实体装载脚本作用域；同一实体只执行一次顶层。 */
  private loadEntityScripts(entity: Entity, system: EntitySystem | null = this.entitySystem): void {
    const runtime = this.vscriptRuntime;
    if (!runtime || !system || this.loadedScriptEntities.has(entity.index)) return;
    const raw = entity.getRaw('vscripts');
    if (!raw) return;
    this.loadedScriptEntities.add(entity.index);
    for (const token of raw.split(/[\s,;]+/)) {
      if (!token) continue;
      const source = this.resolveScriptSource(token, system.scripts);
      if (source !== null) this.reportVScript(runtime.loadScript(entity.index, source, { filename: token }));
    }
    const thinkFn = entity.getRaw('thinkfunction')?.trim();
    if (thinkFn) {
      this.reportVScript(runtime.runScriptCode(entity.index, `AddThinkToEnt(self, ${JSON.stringify(thinkFn)})`));
    }
  }

  /** 补装载未经过 spawn 钩子的带脚本实体（已装载者跳过，不重复执行顶层）。 */
  private preloadScripts(): void {
    const runtime = this.vscriptRuntime;
    const system = this.entitySystem;
    if (!runtime || !system) return;
    for (const entity of system.entList.entities) this.loadEntityScripts(entity, system);
  }

  private handleNonPlayerScript(event: EntityEvent): void {
    const runtime = this.vscriptRuntime;
    if (!runtime) return;
    const data = event.data;
    if (!data || data.isPlayer) return;
    const index = data.entityRef?.index;
    if (typeof index !== 'number') return;
    const kind = data.scriptKind ?? 'code';
    const code = data.code ?? '';
    const context: VScriptInvocation = {
      activatorIndex: this.liveScriptContextIndex(data.activator?.index),
      callerIndex: this.liveScriptContextIndex(data.caller?.index),
    };
    let result: VScriptResult | null = null;
    if (kind === 'function') result = runtime.callFunction(index, code, [], context);
    else if (kind === 'file') {
      const source = this.resolveScriptSource(code);
      if (source !== null) result = runtime.loadScript(index, source, { filename: code });
    } else result = runtime.runScriptCode(index, code, context);
    this.reportVScript(result);
  }

  /** 排队脚本的 activator/caller 可能已被 Kill；运行时拒绝失效下标，这里按无上下文传递。 */
  private liveScriptContextIndex(index: number | undefined): number | null {
    if (typeof index !== 'number') return null;
    const entity = (this.entitySystem ?? this.scriptDispatchSystem)?.getEntity(index);
    return entity && !entity.markedForDeletion ? index : null;
  }

  /** 到点重开：物理复位，同一实体系统重新加载地图并触发 OnMultiNewRound，再全量重放运行期镜像。 */
  private restartRound(): void {
    const system = this.entitySystem;
    const source = this.entityIoSource;
    if (!system || !source) return;
    try {
      this.pendingRoundRestart = true;
      this.options.getPhys()?.respawn?.();
      this.load(source, this.teleportJsonSource, this.mapNameSource || undefined);
    } catch (error) {
      this.pendingRoundRestart = false;
      console.warn('[entity-gameplay] round restart failed:', error);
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
    this.weaponState.reset();
    this.scriptDispatchSystem = null;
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
    this.thrusterBindings.clear();
    this.pendingThrusters.clear();
    this.drivenBrushes.clear();
    this.teleportEnabled.clear();
    this.childrenByParent.clear();
    this.brushClones.clear();
    this.pendingRoundRestart = false;
    this.pendingLevelCounter = null;
    this.entityIoSource = null;
    this.teleportJsonSource = null;
    this.mapNameSource = '';
    this.reportedHealth = null;
    this.reportedAlive = null;
    this.reportedTeam = null;
    this.reportedRoundSig = '';
    this.playerTeamPushed = null;
    if (this.autoVScriptSystem !== null) {
      this.vscriptRuntime = null;
      this.autoVScriptSystem = null;
    }
    this.loadedScriptEntities.clear();
    this.playerLifecycleState = new PlayerLifecycle();
    this.roundStateMachine = new RoundController();
  }

  // 事件 → 物理/权威

  private onEntityEvent(event: EntityEvent): void {
    // 伤害 -> 玩家生命模型 -> 伪实体 health；负数治疗也走同一通道。物理侧死亡状态在下一 tick 由 lifecycle 合并。
    if (event.kind === 'entity:damage') {
      const data = event.data as EntityDamageEventData | undefined;
      const parsed = Number.parseFloat((event.detail ?? '').split('/')[0] ?? '');
      const amount = typeof data?.amount === 'number' ? data.amount : parsed;
      if (Number.isFinite(amount) && amount !== 0) {
        this.syncPlayerLifecycle();
        this.playerLifecycleState.damage(amount);
        this.syncPlayerLifecycle();
        this.reportPlayerLifecycle();
      }
    } else if (event.kind === 'weapon:picked') {
      this.weaponState.equip(event.classname);
    } else if (event.kind === 'entity:removePlayer') {
      this.syncPlayerLifecycle();
      this.playerLifecycleState.removePlayer();
      this.syncPlayerLifecycle();
      this.reportPlayerLifecycle();
    } else if (event.kind === 'trigger:enabled') {
      this.handleTriggerEnabled(event);
    } else if (event.kind === 'entity:endRound') {
      const parsed = event.detail ? Number.parseFloat(event.detail) : Number.NaN;
      const delay = Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
      if (this.roundStateMachine.endRound(delay)) {
        this.publishRoundState(true);
      }
    } else if (event.kind === 'entity:worldText') {
      const data = event.data as WorldTextEventData | undefined;
      if (data && typeof data.entity === 'number' && data.update) this.options.onWorldTextChange?.(data.entity, data.update);
    } else if (event.kind === 'entity:thruster') {
      const data = event.data as ThrusterEventData | undefined;
      if (data && typeof data.entity === 'number' && data.state) {
        if (this.entitySystem) this.updateThrusterBinding(data.entity, data.state);
        else this.pendingThrusters.set(data.entity, data.state);
        this.options.onThrusterChange?.(data.entity, data.state);
      }
    } else if (event.kind === 'vscript:terminate') {
      const index = Number.parseInt(event.detail ?? '', 10);
      if (Number.isInteger(index) && index >= 0 && this.vscriptRuntime?.terminateScope(index)) {
        this.loadedScriptEntities.delete(index);
      }
    // trigger_push 一类速度副作用：观测宿主只 emit，在这里落到物理线。
    } else if (event.kind === 'entity:addVelocity') {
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
    } else if (event.kind === 'beam') {
      // `env_beam` 的 TurnOn / TurnOff / Toggle。
      const v = toggleFromEvent(event);
      if (v) this.options.onBeamVisibleChange?.(v.entity, v.on);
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
    } else if (event.kind === 'vscript' && event.data) {
      this.handleNonPlayerScript(event);
    }
    this.options.onEntityEvent?.(event);
  }

  /** ZE 地图用致命 `trigger_hurt` 清场代替「僵尸方全灭」；Enable 到致命 hurt 时进入回合结束倒计时。 */
  private handleTriggerEnabled(event: EntityEvent): void {
    if ((event.classname ?? '').toLowerCase() !== 'trigger_hurt') return;
    if (this.roundStateMachine.phase === 'ended') return;
    const entity = this.entitySystem?.getEntity(event.entityIndex);
    if (!entity) return;
    const damage = entity.getNumber('damage', 0);
    if (!Number.isFinite(damage) || damage < LETHAL_TRIGGER_HURT_DAMAGE) return;
    const player = this.entitySystem?.getPlayer();
    if (player && passesTriggerFilters(entity, player)) {
      const st = this.stepPlayerState ?? this.options.getPlayerState();
      const px0 = st.posX + DEFAULT_HULL_MINS[0];
      const px1 = st.posX + DEFAULT_HULL_MAXS[0];
      const py0 = st.posY + DEFAULT_HULL_MINS[1];
      const py1 = st.posY + (isDucked(st) ? DUCK_HULL_HEIGHT : DEFAULT_HULL_MAXS[1]);
      const pz0 = st.posZ + DEFAULT_HULL_MINS[2];
      const pz1 = st.posZ + DEFAULT_HULL_MAXS[2];
      for (const brush of entity.volumes) {
        if (px1 < brush.mins[0] || px0 > brush.maxs[0]) continue;
        if (py1 < brush.mins[1] || py0 > brush.maxs[1]) continue;
        if (pz1 < brush.mins[2] || pz0 > brush.maxs[2]) continue;
        return;
      }
    }
    if (this.roundStateMachine.endRound()) this.publishRoundState(true);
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

  /** 解析 phys_thruster 依附的 brush 目标名；重名时取第一个存活实体。 */
  private resolveThrusterAttach(name: string, selfIndex: number): number | null {
    const target = name.trim().toLowerCase();
    if (!target) return null;
    const entities = this.entitySystem?.entList.entities;
    if (!entities) return null;
    for (const entity of entities) {
      if (entity.index === selfIndex || entity.markedForDeletion) continue;
      if ((entity.targetname ?? '').trim().toLowerCase() === target) return entity.index;
    }
    return null;
  }

  /** 记录推进器的有效状态与依附目标；目标名来自 attach1/parentname，目标实体可晚于推进器事件出现。 */
  private updateThrusterBinding(entityIndex: number, state: ThrusterState): void {
    const system = this.entitySystem;
    if (!system) return;
    const source = system.getEntity(entityIndex);
    if (!source) return;
    const attachName = (source.getString('attach1', '') || source.getString('parentname', '') || source.getString('thrusterattach', '')).trim();
    const flags = typeof state.flags === 'number' && Number.isFinite(state.flags) ? state.flags : source.spawnflags;
    let binding = this.thrusterBindings.get(entityIndex);
    if (!binding) {
      binding = { attachName, target: null, active: false, force: 0, direction: [0, 0, 0], flags: 0, localOffset: null };
      this.thrusterBindings.set(entityIndex, binding);
    }
    const targetEntity = binding.target !== null ? system.getEntity(binding.target) : undefined;
    if (binding.attachName !== attachName || !targetEntity || targetEntity.markedForDeletion) {
      binding.attachName = attachName;
      binding.target = this.resolveThrusterAttach(attachName, entityIndex);
      binding.localOffset = null;
    }
    binding.active = state.active === true;
    binding.force = Number.isFinite(state.force) ? state.force : 0;
    binding.flags = flags | 0;
    const direction = thrusterDirection(state.angles);
    binding.direction = [direction[0], direction[1], direction[2]];
  }

  /** 每帧按 Source `phys_thruster` 的 FORCE/TORQUE 位把依附 brush 积分成平移与 yaw 旋转，并同步物理/渲染。 */
  private stepThrusterDrivenBrushes(dt: number): void {
    if (this.thrusterBindings.size === 0 && this.drivenBrushes.size === 0) return;
    const step = Math.min(Math.max(dt, 0), THRUSTER_MAX_STEP);
    if (!(step > 0)) return;
    const system = this.entitySystem;
    if (!system) return;
    for (const [thruster, binding] of [...this.thrusterBindings]) {
      const source = system.getEntity(thruster);
      if (!source || source.markedForDeletion) {
        this.thrusterBindings.delete(thruster);
        continue;
      }
      if (binding.target === null) binding.target = this.resolveThrusterAttach(binding.attachName, thruster);
    }
    const forces = new Map<number, [number, number, number]>();
    const torques = new Map<number, number>();
    for (const [thruster, binding] of this.thrusterBindings) {
      if (!binding.active || binding.target === null || binding.force === 0) continue;
      const targetEntity = system.getEntity(binding.target);
      if (!targetEntity || targetEntity.markedForDeletion) continue;
      const source = system.getEntity(thruster);
      if (!source) continue;
      const sourceBase = this.baseCoordsOf(source).origin;
      const targetBase = this.baseCoordsOf(targetEntity).origin;
      if (!binding.localOffset) {
        const localYaw = this.brushRotation.get(binding.target)?.[1] ?? targetEntity.angles[1] * DEG2RAD;
        binding.localOffset = rotateAroundY(
          [sourceBase[0] - targetBase[0], sourceBase[1] - targetBase[1], sourceBase[2] - targetBase[2]],
          -localYaw,
        );
      }
      const targetYaw = this.brushRotation.get(binding.target)?.[1] ?? targetEntity.angles[1] * DEG2RAD;
      const local = (binding.flags & SF_THRUSTER_LOCAL_ORIENTATION) !== 0;
      const direction = local ? rotateAroundY(binding.direction, targetYaw) : binding.direction;
      if ((binding.flags & SF_THRUSTER_FORCE) !== 0) {
        let sum = forces.get(binding.target);
        if (!sum) {
          sum = [0, 0, 0];
          forces.set(binding.target, sum);
        }
        for (let k = 0; k < 3; k++) sum[k] += direction[k] * binding.force;
      }
      if ((binding.flags & SF_THRUSTER_TORQUE) !== 0) {
        const offset = (binding.flags & SF_THRUSTER_IGNORE_POS) !== 0
          ? ([0, 0, 0] as [number, number, number])
          : rotateAroundY(binding.localOffset, targetYaw);
        // (r × F) 的 Y 分量；正 yaw 从 +Z 转向 +X（Source 逆时针方向）。
        const torque = (offset[2] * direction[0] - offset[0] * direction[2]) * binding.force;
        torques.set(binding.target, (torques.get(binding.target) ?? 0) + torque);
      }
    }
    const targets = new Set<number>([...this.drivenBrushes.keys(), ...forces.keys(), ...torques.keys()]);
    for (const target of targets) {
      const force = forces.get(target);
      const torque = torques.get(target) ?? 0;
      const targetEntity = system.getEntity(target);
      if (!targetEntity || targetEntity.markedForDeletion) {
        this.drivenBrushes.delete(target);
        continue;
      }
      let body = this.drivenBrushes.get(target);
      if (!body) {
        if (!force && torque === 0) continue;
        const existing = this.brushOffset.get(target) ?? [0, 0, 0];
        const damping = thrusterDamping(targetEntity);
        body = {
          offset: [existing[0], existing[1], existing[2]],
          velocity: [0, 0, 0],
          angularVelocity: 0,
          linearDamping: damping.linear,
          angularDamping: damping.angular,
        };
        this.drivenBrushes.set(target, body);
      }
      const decay = Math.exp(-body.linearDamping * step);
      let speedSq = 0;
      for (let k = 0; k < 3; k++) {
        let v = body.velocity[k] * decay;
        if (force) v += force[k] * THRUSTER_ACCEL_PER_FORCE * step;
        body.velocity[k] = v;
        speedSq += v * v;
      }
      if (speedSq > THRUSTER_MAX_SPEED * THRUSTER_MAX_SPEED) {
        const scale = THRUSTER_MAX_SPEED / Math.sqrt(speedSq);
        for (let k = 0; k < 3; k++) body.velocity[k] *= scale;
        speedSq = THRUSTER_MAX_SPEED * THRUSTER_MAX_SPEED;
      }
      if (speedSq > 1e-6) {
        body.offset[0] += body.velocity[0] * step;
        body.offset[1] += body.velocity[1] * step;
        body.offset[2] += body.velocity[2] * step;
        const offset: [number, number, number] = [body.offset[0], body.offset[1], body.offset[2]];
        this.applyBrushOffset(target, offset);
        this.propagateBrushOffsetToDescendants(target, offset);
      } else if (!force) {
        body.velocity[0] = 0;
        body.velocity[1] = 0;
        body.velocity[2] = 0;
      }
      const angularDecay = Math.exp(-body.angularDamping * step);
      const angularVelocity = Math.max(
        -THRUSTER_MAX_TURN_SPEED,
        Math.min(
          THRUSTER_MAX_TURN_SPEED,
          body.angularVelocity * angularDecay + torque * THRUSTER_TURN_ACCEL_PER_TORQUE * step,
        ),
      );
      body.angularVelocity = angularVelocity;
      const angularSpeed = Math.abs(angularVelocity);
      if (angularSpeed > 1e-4 || torque !== 0) {
        const current = this.brushRotation.get(target);
        const baseAngles = targetEntity.angles;
        const currentYaw = current ? current[1] : baseAngles[1] * DEG2RAD;
        const yawDeg = ((((currentYaw + angularVelocity * step) * RAD2DEG) % 360) + 360) % 360;
        targetEntity.angles[1] = yawDeg;
        this.applyBrushRotation(target, [
          current ? current[0] : baseAngles[0] * DEG2RAD,
          yawDeg * DEG2RAD,
          current ? current[2] : baseAngles[2] * DEG2RAD,
        ]);
      }
      if (speedSq <= 1e-6 && !force && angularSpeed <= 1e-4 && torque === 0) {
        body.angularVelocity = 0;
        this.drivenBrushes.delete(target);
      }
    }
  }

  /** 懒记录实体出生基准坐标与体积 AABB，供平移后无漂移回写。 */
  private baseCoordsOf(ent: Entity): { origin: [number, number, number]; volumes: { mins: [number, number, number]; maxs: [number, number, number] }[] } {
    let base = this.entityBaseCoords.get(ent);
    if (!base) {
      base = {
        origin: [ent.origin[0], ent.origin[1], ent.origin[2]],
        volumes: ent.volumes.map((v) => ({
          mins: [v.mins[0], v.mins[1], v.mins[2]],
          maxs: [v.maxs[0], v.maxs[1], v.maxs[2]],
        })),
      };
      this.entityBaseCoords.set(ent, base);
    }
    return base;
  }

  /** 把某实体的绝对位移同时落到逻辑坐标/体积、镜像、物理线与宿主渲染回调。 */
  private applyBrushOffset(entity: number, offset: [number, number, number]): void {
    this.brushOffset.set(entity, offset);
    const ent = this.entitySystem?.getEntity(entity);
    if (ent && !ent.isPlayer()) {
      const base = this.baseCoordsOf(ent);
      ent.origin[0] = base.origin[0] + offset[0];
      ent.origin[1] = base.origin[1] + offset[1];
      ent.origin[2] = base.origin[2] + offset[2];
      const count = Math.min(ent.volumes.length, base.volumes.length);
      for (let i = 0; i < count; i++) {
        const bv = base.volumes[i];
        const tv = ent.volumes[i];
        tv.mins[0] = bv.mins[0] + offset[0];
        tv.mins[1] = bv.mins[1] + offset[1];
        tv.mins[2] = bv.mins[2] + offset[2];
        tv.maxs[0] = bv.maxs[0] + offset[0];
        tv.maxs[1] = bv.maxs[1] + offset[1];
        tv.maxs[2] = bv.maxs[2] + offset[2];
      }
    }
    const phys = this.options.getPhys();
    phys?.set_brush_offset?.(entity, offset[0], offset[1], offset[2]);
    this.options.onBrushOffsetChange?.(entity, offset);
  }

  /** 同步运行期动态 `SetParent`（含 `!player` 神器绑定与具名父体跟随）及 `ClearParent`。 */
  private syncDynamicParents(st: RawPlayerState): void {
    const system = this.entitySystem;
    if (!system) return;
    for (const ent of system.entList.entities) {
      if (ent.isPlayer() || ent.markedForDeletion) continue;
      const rawParent = ent.getString('parentname', '').trim();
      if (!rawParent) {
        this.playerParentDelta.delete(ent);
        continue;
      }
      const lower = rawParent.toLowerCase();
      if (lower === '!player' || lower === '!activator') {
        let delta = this.playerParentDelta.get(ent);
        if (!delta) {
          const attach = ent.getString('parentattachment', '').trim();
          const dx = ent.origin[0] - st.posX;
          const dy = ent.origin[1] - st.posY;
          const dz = ent.origin[2] - st.posZ;
          const dist = Math.hypot(dx, dy, dz);
          delta = attach || !Number.isFinite(dist) || dist > 128 ? [0, 42, 0] : [dx, dy, dz];
          this.playerParentDelta.set(ent, delta);
        }
        const base = this.baseCoordsOf(ent);
        const nextOff: [number, number, number] = [
          st.posX + delta[0] - base.origin[0],
          st.posY + delta[1] - base.origin[1],
          st.posZ + delta[2] - base.origin[2],
        ];
        const prev = this.brushOffset.get(ent.index);
        if (!prev || Math.abs(prev[0] - nextOff[0]) > 1e-3 || Math.abs(prev[1] - nextOff[1]) > 1e-3 || Math.abs(prev[2] - nextOff[2]) > 1e-3) {
          this.applyBrushOffset(ent.index, nextOff);
          this.propagateBrushOffsetToDescendants(ent.index, nextOff);
        }
        continue;
      }
      this.playerParentDelta.delete(ent);
      const parentEnt = system.entList.findEntityByName(null, rawParent, null, null, null);
      if (!parentEnt || parentEnt === ent || parentEnt.markedForDeletion) continue;
      const parentOff = this.brushOffset.get(parentEnt.index);
      if (!parentOff) continue;
      const prev = this.brushOffset.get(ent.index);
      if (!prev || Math.abs(prev[0] - parentOff[0]) > 1e-3 || Math.abs(prev[1] - parentOff[1]) > 1e-3 || Math.abs(prev[2] - parentOff[2]) > 1e-3) {
        this.applyBrushOffset(ent.index, [parentOff[0], parentOff[1], parentOff[2]]);
        this.propagateBrushOffsetToDescendants(ent.index, parentOff);
      }
    }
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
    const roundChanged = this.roundStateMachine.applyServerCommand(command);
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
    if (roundChanged) this.publishRoundState(true);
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
