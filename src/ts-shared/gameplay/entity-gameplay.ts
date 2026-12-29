/** 实体运行期 → 物理 / 权威 Worker 的副作用宿主（三端共享装配）。 */
import {
  attachEntitySystem,
  type EntityDamageEventData,
  type ThrusterEventData,
  type WorldTextEventData,
} from '../entity/attach.js';
import type { Entity } from '../entity/base-entity.js';
import { PHYSICS_PARAM_DEFAULTS } from '../phys/param-defaults.js';
import { passesTriggerFilters } from '../entity/classes/base.js';
import {
  SF_THRUSTER_FORCE,
  SF_THRUSTER_IGNORE_POS,
  SF_THRUSTER_LOCAL_ORIENTATION,
  SF_THRUSTER_TORQUE,
  thrusterDirection,
} from '../entity/classes/thrusters.js';
import type { MapLoadType } from '../entity/classes/logic.js';
import { dropHeldMapWeapons } from '../entity/classes/weapons.js';
import { OutputTyped } from '../entity/entity-io.js';
import { BrushState } from './movement/brush-state.js';
import { entityStartsNonSolid } from '../entity/start-solid.js';
import { Variant } from '../entity/variant.js';
import { DEFAULT_HULL_MAXS, DEFAULT_HULL_MINS, type RawPlayerState } from '../entity/host.js';
import type { EntitySystem, EntitySystemStats } from '../entity/entity-system.js';
import type { ColorCorrectionChange, EntityEvent, PlayerState, ThrusterState, TonemapChange, WorldTextUpdate } from '../entity/types.js';
import { mapCvarsToPhysicsParams } from '../phys/map-cvars.js';
import { PANEL_TO_RUST } from '../phys/param-names.js';
import { threeEulerToWorldQuat, worldQuatConjugate, worldQuatMultiply, worldQuatRotate, worldQuatToThreeEuler, worldEulerRad, worldVec3, type WorldEulerRad, type WorldQuat } from '../coords.js';
import { effectiveSourceAngles } from '../entity/classes/logic.js';
import { moveRotatingBrush, type BrushOrbit } from './movement/rotating-brush.js';
import { ParentLinks } from './movement/parent-links.js';
import { ParentBinding } from './movement/parent-binding.js';
import { PlayerLifecycle } from './player-lifecycle.js';
import { RoundController, type RoundState, type RoundTransitionKind } from './round-controller.js';
import type { VScriptInvocation, VScriptResult, VScriptRuntime } from './vscript/types.js';
import { createEntityVScriptRuntime, type VScriptTraceWorld } from './vscript-entity-adapter.js';
import { evalPlayerVScriptOverlay, evalPlayerVScriptVelocity } from './vscript-velocity.js';
import {
  isAabbIntersectingVolumes,
  parseDestinationsFromTeleportJson,
  parseMapZones,
  parseTeleportTriggerIndicesFromJson,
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

/** `overridescript` 是历届 Source 物理对象的逗号键值属性；推进器驱动的 brush 沿用 damping/rotdamping/gravity。 */
function thrusterDamping(entity: Entity): { linear: number; angular: number; noGravity: boolean } {
  let linear = THRUSTER_DAMPING_PER_SECOND;
  let angular = THRUSTER_TURN_DAMPING_PER_SECOND;
  let noGravity = false;
  const tokens = (entity.getRaw('overridescript') ?? '').split(',');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const key = tokens[i].trim().toLowerCase();
    const value = Number(tokens[i + 1].trim());
    if (!Number.isFinite(value) || value < 0) continue;
    if (key === 'damping') linear = value;
    else if (key === 'rotdamping') angular = value;
    else if (key === 'gravity' && value === 0) noGravity = true;
  }
  return { linear, angular, noGravity };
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
  move_crusher?(entity: number, x: number, y: number, z: number): boolean;
  /** 查询实体 brush 当前位移（诊断/重放用；实现缺失时返回 null）。 */
  brush_offset?(entity: number): Float64Array | null;
  /** 查询实体 brush 当前是否实心（诊断/重放用；实现缺失时视为实心）。 */
  brush_solid?(entity: number): boolean;
  /** 运行期开关某个实体的传送触发区域（`trigger_teleport` 的 `Enable`/`Disable`）。 */
  set_teleport_enabled?(entity: number, enabled: boolean): boolean;
  continue_teleport?(): boolean;
  owns_teleport?(entity: number, target: string): boolean;
  set_brush_rotation?(entity: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number): void;
  move_brush_pose?(entity: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number,
    x: number, y: number, z: number): void;
  move_brush_rotation?(entity: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number): void;
  set_teleport_rotation?(entity: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number): void;
  /** 查询实体传送区域当前是否启用（诊断/重放用；实现缺失时视为未知）。 */
  teleport_enabled?(entity: number): boolean;
  /** 运行期更新传送目的地实体坐标（`AddOutput origin`；目的地由 teleport JSON 的实体编号识别）。 */
  set_teleport_destination_origin?(entity: number, x: number, y: number, z: number): boolean;
  set_teleport_destination_yaw?(entity: number, sourceYawDeg: number): boolean;
  /** 运行期同步目的地实体是否存活（Kill 后 false；重开复原 true），同名目的地按实体顺序回退。 */
  set_teleport_destination_active?(entity: number, active: boolean): boolean;
  /** 运行期同步目的地实体 targetname（`AddOutput targetname`；入口按实时名字解析）。 */
  set_teleport_destination_name?(entity: number, targetname: string): boolean;
  /** 运行期更新 `trigger_teleport` 目标落点名（`AddOutput target` / `SetRemoteDestination`）。 */
  set_teleport_target?(entity: number, target: string): boolean;
  /** 运行期更新或清空 `trigger_teleport` 的 `landmark` 世界坐标（`AddOutput landmark`）。 */
  set_teleport_landmark?(entity: number, hasLandmark: boolean, x: number, y: number, z: number): boolean;
  /** 运行期克隆动态实体 brush / 梯子到新实体下标并平移。 */
  clone_brush_entity?(srcEntity: number, dstEntity: number, ox: number, oy: number, oz: number): number;
  clone_brush_entity_rotated?(src: number, dst: number, ox: number, oy: number, oz: number,
    px: number, py: number, pz: number, rx: number, ry: number, rz: number): number;
  /** 运行期移除动态克隆实体的 brush / 梯子。 */
  remove_brush_entity?(entity: number): number;
  /** 零体积线段扫掠（返回 `[fraction, nx, ny, nz]`），供动态 physbox 重力落地检测。 */
  debug_line_trace?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): Float64Array;
}

/** 可见但无物理碰撞的 brush 实体（`func_brush` Never Solid、非实体门/线性移动体/旋转体/幻影刷子）。 */
function entityIsVisibleNonSolid(entity: Entity): boolean {
  const cls = entity.classname.toLowerCase();
  if (cls === 'func_illusionary') return true;
  if (cls === 'func_brush') return entity.getNumber('solidity', 0) === 1;
  if (cls === 'func_movelinear' || cls === 'func_tracktrain' || cls === 'func_door') return (entity.spawnflags & 8) !== 0;
  if (cls === 'func_door_rotating') return (entity.spawnflags & 12) !== 0;
  if (cls === 'func_rotating') return (entity.spawnflags & 64) !== 0;
  return false;
}

/** 带体积的 trigger（可视化 / 调试用）；与 debug `ColliderDebug` 的 `EntityTriggerBoxView` 同形。 */
export interface EntityTriggerVolumeView {
  classname: string;
  targetname: string;
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
}

export const BASE_MOVE_SPEEDS: Record<'run_speed' | 'walk_speed' | 'crouch_speed', number> = {
  run_speed: PHYSICS_PARAM_DEFAULTS.maxSpeed,
  walk_speed: PHYSICS_PARAM_DEFAULTS.walkSpeed,
  crouch_speed: PHYSICS_PARAM_DEFAULTS.crouchSpeed,
};

export interface EntityGameplayOptions {
  beforeEntityLoad?: (system: EntitySystem) => void;
  /** 宿主持有的未乘地图倍率的面板值，随参数补丁更新。 */
  baseSpeeds?: Readonly<typeof BASE_MOVE_SPEEDS>;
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
  /** 回合/关卡切换通知（供装备栏按下一回合/复原当前关/重载地图做保活或清空）。 */
  onRoundTransition?: (kind: RoundTransitionKind, info: { roundNumber: number; playerAlive: boolean }) => void;
  /** point_worldtext 的运行期文本/样式覆盖。 */
  onWorldTextChange?: (entity: number, update: WorldTextUpdate) => void;
  /** phys_thruster 的有效推力状态变化。 */
  onThrusterChange?: (entity: number, state: ThrusterState) => void;
  /** `color_correction` 的 Enable / Disable / SetWeight（渲染端 LUT 权重状态机）。 */
  onColorCorrectionChange?: (change: ColorCorrectionChange) => void;
  /** `env_tonemap_controller` 运行期曝光/泛光变化。 */
  onTonemapChange?: (change: TonemapChange) => void;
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
  /** 刷体启停和模型隐藏合并后的显示状态，与物理碰撞独立。 */
  onBrushVisibleChange?: (entity: number, visible: boolean) => void;
  /** 移动 brush（`func_movelinear` / 门）的绝对位移变化（相对 BSP 出生位置，Y-up）。 */
  onBrushOffsetChange?: (entity: number, offset: [number, number, number]) => void;
  /** 旋转 brush（`func_rotating` / `func_door_rotating`）的欧拉角变化（three 轴序，Y-up，弧度，绕实体 BSP origin）。 */
  onBrushRotationChange?: (entity: number, angles: [number, number, number]) => void;
  /** `env_sprite` 的 ShowSprite / HideSprite / ToggleSprite 可见性变化。 */
  onSpriteVisibleChange?: (entity: number, visible: boolean) => void;
  /** `env_beam` 的 TurnOn / TurnOff / Toggle 可见性变化。 */
  onBeamVisibleChange?: (entity: number, visible: boolean) => void;
  /** `light_dynamic` 的 TurnOn / TurnOff / Toggle 启停变化。 */
  onDynamicLightActiveChange?: (entity: number, active: boolean) => void;
  /** `light` / `light_spot` / `light_glspot` / `light_environment` 的多样式光照更新。 */
  onLightStyleChange?: (style: number, pattern: string) => void;
  /** `info_particle_system` 的 Start / Stop 发射开关。 */
  onParticleActiveChange?: (entity: number, active: boolean) => void;
  /** `env_smoketrail` / `env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud` 启停。 */
  onSmokeActiveChange?: (entity: number, active: boolean) => void;
  /** 运行期克隆动态实体 brush / prop 几何；`rotation` 为相对模板的 three 欧拉 XYZ 弧度。 */
  onBrushClone?: (srcEntity: number, dstEntity: number, offset: [number, number, number], rotation?: [number, number, number]) => void;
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
  /** 同地图原地硬重载（复原全部场景与实体而不重新解析 BSP）。 */
  private pendingMapRestart = false;
  /** 待倒计时结束后执行的 mp_restartgame 整图重开标记。 */
  private pendingScheduledMapRestart = false;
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
  private readonly brushes = new BrushState();
  /** 移动 brush 的位移镜像（`entity → [x,y,z]` 绝对位移）：与刷体启停 同理，实体层动态加载后、物理实例建立前发生的事件要先记下来，`update` 换实例时重放。 */
  private brushOffset = new Map<number, [number, number, number]>();
  /** 移动 brush 实时速度估计（HU/s），用于站在矿车/电梯上起跳时继承平台惯性。 */
  private brushVelocity = new Map<number, [number, number, number]>();
  private rotatedThisStep = false;
  private orbitMovedThisStep = new Set<number>();
  private brushMovedThisStep = new Set<number>();
  private stepDt = 0;
  private standingPlatformVel: [number, number, number] = [0, 0, 0];
  private wasOnGround = false;

  /** 本拍是否实际移动了任意实体刷子（供 `player-presentation` 决定是否回读载客后的玩家坐标）。 */
  get movedBrushThisStep(): boolean {
    return this.rotatedThisStep || this.brushMovedThisStep.size > 0;
  }
  private landingPending = false;
  notifyTeleport(): void {
    this.landingPending = true;
    this.invalidatePlayerState();
  }

  private playerRevision = 0;
  get playerStateRevision(): number {
    return this.playerRevision;
  }
  /** 物理写入后通知呈现层。跨回合保持递增，以覆盖同一步内的重生。 */
  invalidatePlayerState(): void {
    this.playerRevision++;
  }

  private writePlayerVelocity(
    phys: GameplayPhysLike | null,
    method: 'set_velocity' | 'set_push_velocity' | 'add_velocity',
    x: number, y: number, z: number,
  ): void {
    if (!phys?.[method]) return;
    phys[method](x, y, z);
    this.invalidatePlayerState();
  }
  /** `phys_thruster` 下发表：推进器实体下标 → 依附的 brush 目标与当前推力方向。 */
  private thrusterBindings = new Map<number, ThrusterBinding>();
  /** 装配期（`entitySystem` 尚未挂接）收到的推进器状态；挂接完成后补建绑定。 */
  private pendingThrusters = new Map<number, ThrusterState>();
  /** 被推进器驱动的 brush 运动状态（实体下标 → 位移/速度）；与 `brushOffset` 同步并通过物理位移下发。 */
  private drivenBrushes = new Map<number, DrivenBrushBody>();
  private dynamicPhysboxes: number[] = [];
  private fallingWeapons = new Map<number, { vel: [number, number, number] }>();
  /** 旋转 brush 的角度镜像（`entity → [x,y,z]` three 欧拉角，弧度）：旋转只走渲染线，没有物理副作用；换图/重建渲染索引后由宿主按它重放。 */
  private brushRotation = new Map<number, WorldEulerRad>();
  /** 传送触发器的启用状态镜像（`entity → enabled`）：地图 `trigger_teleport` 的 `StartDisabled` 在 Rust 建表时只决定初值，运行期 `Enable`/`Disable` 需要本层同步到 `TeleportManager`（否则实体层开了、物理静态表仍是关的，玩家永远传不过去）。 */
  private teleportEnabled = new Map<number, boolean>();
  /** `parentname` 父子关系（`父实体下标 → 子实体下标[]`）：`func_movelinear` 平台移动时，挂在它下面的 prop/brush（矿车、车轮、灯光、旋转体…）要跟着平移。 */
  private readonly links = new ParentLinks();
  private readonly childrenByParent = this.links.children;
  /** 实体出生时的基准 origin 与体积 AABB，供位移同步回写逻辑坐标与射线/触发盒。 */
  private entityBaseCoords = new WeakMap<Entity, { origin: [number, number, number]; volumes: { mins: [number, number, number]; maxs: [number, number, number]; planeN: [number, number, number][]; planeD: number[] }[] }>();
  /** 挂在 `!player` 上的子实体相对玩家的基准偏移（神器按钮、特效、maker 等）。 */
  private playerParentDelta = new WeakMap<Entity, [number, number, number]>();
  private readonly parentBindings = new WeakMap<Entity, ParentBinding>();
  private readonly heldWeaponBaseYaw = new WeakMap<Entity, { baseYawRad: number; hasChildOffset: boolean }>();
  /** 运行期克隆出的实体镜像（`dstEntity → { src, offset, rotation? }`）：物理实例换代时按它重放。 */
  private brushClones = new Map<number, { src: number; offset: [number, number, number]; rotation?: [number, number, number] }>();
  /** 模板刚体克隆带来的基础旋转（three 欧拉 XYZ 弧度）；动态旋转需以它为左基底合成。 */
  private brushRotationBase = new Map<number, WorldEulerRad>();
  /** 传送触发器实体编号（teleport JSON 的触发区编号并集实体表中的 trigger_teleport*），按编号同步，模板摘除后也能关闭 Rust 表项。 */
  private teleportTriggerIndices: number[] = [];
  /** teleport JSON 中的目的地实体编号（含同名重复与非标准目的实体），运行期同步不按 classname 白名单过滤。 */
  private teleportDestIndices: number[] = [];
  private teleportTargetCache = new Map<number, string>();
  private teleportDestOriginCache = new Map<number, [number, number, number]>();
  private teleportDestYawCache = new Map<number, number>();
  private teleportDestNameCache = new Map<number, string>();
  private teleportDestActiveCache = new Map<number, boolean>();
  private teleportLandmarkCache = new Map<number, [number, number, number] | null>();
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
    phys.set_params(JSON.stringify(this.withMovementScales(this.options.baseSpeeds ?? BASE_MOVE_SPEEDS)));
  }

  /** 面板可只更新部分参数，倍率仅作用于本次传入的字段。 */
  withMovementScales(params: Record<string, unknown>): Record<string, unknown> {
    if (this.speedModScale === 1 && this.gravityScale === 1) return params;
    const patch = { ...params };
    for (const key of Object.keys(BASE_MOVE_SPEEDS)) {
      if (typeof patch[key] === 'number') patch[key] *= this.speedModScale;
    }
    if (typeof patch.gravity === 'number') patch.gravity *= this.gravityScale;
    return patch;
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

  /** 玩家 `+use`：优先从视线选最近的可交互实体，未命中时回退触发手持神器枪绑定的 `func_button`。 */
  useFromView(eye: [number, number, number], dir: [number, number, number], reach = 80): number {
    const picked = this.entitySystem?.pickUseFromView(eye, dir, reach) ?? this.findHeldWeaponButton();
    if (!picked) return 0;
    this.entitySystem?.useEntity(picked);
    return 1;
  }

  /** 只选靶不触发（调试可视化用）：返回视线内最近可交互实体的 BSP 下标，-1 = 没有。 */
  pickUseFromView(eye: [number, number, number], dir: [number, number, number], reach = 80): number {
    const picked = this.entitySystem?.pickUseFromView(eye, dir, reach) ?? this.findHeldWeaponButton();
    return picked ? picked.index : -1;
  }

  /** 查找当前绑定在玩家手持 `weapon_*` 下的可用 `func_button`（ZE 神器按 F 释放技能）。 */
  private findHeldWeaponButton(): Entity | null {
    const system = this.entitySystem;
    if (!system) return null;
    for (const ent of system.entList.entities) {
      if (ent.markedForDeletion || !ent.classname.toLowerCase().startsWith('weapon_')) continue;
      if (ent.getString('parentname', '').trim().toLowerCase() !== '!player') continue;
      const stack = [...(this.childrenByParent.get(ent.index) ?? [])];
      const visited = new Set<number>([ent.index]);
      while (stack.length > 0) {
        const idx = stack.pop() as number;
        if (visited.has(idx)) continue;
        visited.add(idx);
        const child = system.getEntity(idx);
        if (!child || child.markedForDeletion) continue;
        if (!child.disabled && !child.getBool('locked', false) && child.classname.toLowerCase() === 'func_button') return child;
        for (const next of this.childrenByParent.get(idx) ?? []) stack.push(next);
      }
    }
    return null;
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

  /** 换图装载：装配实体系统、收集 trigger 体积与地图区域；换图时自动释放旧实例。 */
  load(entityIoJson?: string | null, teleportJson?: string | null, mapName?: string): void {
    const roundReload = this.pendingRoundRestart;
    const mapRestart = this.pendingMapRestart;
    const inPlaceReload = roundReload || mapRestart;
    // 同图复用 PhysWorld，必须在新实体复用编号、重放初值之前释放旧副本。
    if (inPlaceReload) {
      for (const index of this.brushClones.keys()) this.removeBrushClone(index);
    }
    const previousNonSolid = inPlaceReload
      ? [...this.brushes.enabled].filter(([, solid]) => !solid).map(([index]) => index)
      : [];
    if (inPlaceReload) {
      for (const index of this.brushes.nonBlocking) {
        if (this.entitySystem?.getEntity(index)?.classname.startsWith('prop_')) previousNonSolid.push(index);
      }
    }
    const previousMoved = inPlaceReload ? [...this.brushOffset.keys()] : [];
    const previousRotated = inPlaceReload ? [...this.brushRotation.keys()] : [];
    const previousHiddenProps = inPlaceReload ? [...this.brushes.hiddenProps] : [];
    const roundLevelCounter = roundReload ? this.snapshotLevelCounter() : null;
    this.pendingRoundRestart = false;
    this.pendingMapRestart = false;
    this.pendingScheduledMapRestart = false;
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
    const restoreSpeed = this.speedModScale !== 1;
    const restoreGravity = this.gravityScale !== 1;
    this.speedModScale = 1;
    this.speedModSuppressJump = false;
    this.gravityScale = 1;
    if (inPlaceReload && (restoreSpeed || restoreGravity)) {
      const phys = this.options.getPhys();
      if (restoreSpeed) this.pushSpeedModToPhys(phys);
      if (restoreGravity) phys?.set_params?.(JSON.stringify({ gravity: this.baseGravity }));
    }
    if (this.scriptOverlay !== null) {
      this.scriptOverlay = null;
      this.options.onScriptOverlayChange?.(null);
    }
    // 换图后地图 `sv_maxvelocity` 会重新下发；这里只清地图值，用户设置项（userSpeedCap）保留。
    this.mapSpeedCap = null;
    this.brushes.clear();
    this.brushOffset.clear();
    this.brushVelocity.clear();
    this.brushMovedThisStep.clear();
    this.orbitMovedThisStep.clear();
    this.rotatedThisStep = false;
    this.standingPlatformVel = [0, 0, 0];
    this.wasOnGround = false;
    this.brushRotation.clear();
    this.brushRotationBase.clear();
    this.thrusterBindings.clear();
    this.pendingThrusters.clear();
    this.drivenBrushes.clear();
    this.dynamicPhysboxes = [];
    this.fallingWeapons.clear();
    this.teleportEnabled.clear();
    this.teleportTargetCache.clear();
    this.teleportDestOriginCache.clear();
    this.teleportDestYawCache.clear();
    this.teleportDestNameCache.clear();
    this.teleportDestActiveCache.clear();
    this.teleportLandmarkCache.clear();
    this.links.clear();
    this.brushClones.clear();
    if (mapRestart) this.physRef = null;
    this.teleportTriggerIndices = [];
    this.teleportDestIndices = [];
    this.stepPlayerState = null;
    if (!roundReload) this.scriptDispatchSystem = null;
    const loadType = this.options.loadType ?? 'newgame';
    const multiplayer = this.options.multiplayer ?? true;
    let attached: EntitySystem | null;
    if (roundReload && this.entitySystem && entityIoJson) {
      // 同图重开保留实体系统实例；重新执行 spawn/activate，使 logic_auto 再次 OnMultiNewRound。
      attached = this.entitySystem;
      attached.setLoadOptions({ loadType, multiplayer, roundRestart: true });
      this.options.beforeEntityLoad?.(attached);
      attached.load(entityIoJson);
    } else {
      attached = attachEntitySystem({
        beforeLoad: this.options.beforeEntityLoad,
        ownsTeleport: (index, target) => this.options.getPhys()?.owns_teleport?.(index, target) ?? false,
        entityIoJson: entityIoJson ?? undefined,
        getPlayerState: () => {
          if (this.stepPlayerState) return this.readPlayerStateIntoBuf(this.stepPlayerState);
          const raw = this.options.getPlayerState();
          return this.fillPlayerState(this.playerStateBuf, raw);
        },
        onEvent: (event) => this.onEntityEvent(event),
        onEntitySpawned: (entity, system) => this.onEntitySpawned(entity, system),
        onEntitySpawnedPost: (entity) => this.onEntitySpawnedPost(entity),
        onEntityRemoved: (index) => {
          this.links.remove(index);
          this.releaseScriptScope(index);
        },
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
    this.teleportDestIndices = dests
      .map((d) => d.index)
      .filter((index): index is number => typeof index === 'number');
    const triggerIndices = new Set(parseTeleportTriggerIndicesFromJson(teleportJson));
    for (const entity of attached?.entList.entities ?? []) {
      if (entity.classname.startsWith('trigger_teleport')) triggerIndices.add(entity.index);
    }
    this.teleportTriggerIndices = [...triggerIndices];
    this.zoneLayoutCache = parseMapZones(attached?.entList.entities ?? [], dests, mapName ?? '');
    this.options.onZonesLoaded?.(this.zoneLayoutCache);
    // 出生即「关」的 brush（START_OFF 墙 / StartDisabled 的 func_brush / 拿不到 movedir 的回退门）：Rust 侧建物理世界时已按 `start_solid=false` 排除碰撞，但渲染层没有事件就不会藏几何，于是会出现「能穿过去但看着是关着的门/墙」。
    if (attached) {
      const initPhys = this.options.getPhys();
      for (const entity of attached.entList.entities) {
        this.registerPhysbox(entity);
        if (entity.volumes.length > 0 && entityIsVisibleNonSolid(entity)) {
          this.brushes.nonBlocking.add(entity.index);
          initPhys?.set_brush_solid?.(entity.index, false);
        }
        if (entity.getBool('doorMotionReady', false)) continue;
        if (entity.getBool('brushRotationReady', false)) continue;
        // spawn 后已经恢复的跨回合开关优先于 BSP 的出生默认值。
        if (this.brushes.enabled.has(entity.index) || !entityStartsNonSolid(entity)) continue;
        this.applyBrushEnabled(entity.index, false, inPlaceReload ? initPhys : null);
      }
      // point_template 成员出生摘除（template-registry.ts）：brush 成员的隐藏/非实心
      // 同步进镜像；物理实例晚于本调用建立时由 update 重放。
      for (const index of attached.suppressedBrushIndices()) {
        this.applyBrushEnabled(index, false, inPlaceReload ? initPhys : null);
      }
      // 回合重开复用的是同一个 PhysWorld，只调用 `respawn()` 复位玩家；上一回合被 Kill / Break
      // 直接关掉的静态 brush 不会因重建实体而重新变实。若本回合的初始状态没有再次把它标成非实心，
      // 就把碰撞和显示一起恢复，避免重开后的同位置出现"看不见的墙"。模板摘除和 START_OFF 的项
      // 已在上面的循环写入 false，因此这里只处理新回合没有盖戳的旧非实心项。
      const phys = inPlaceReload ? this.options.getPhys() : null;
      if (previousNonSolid.length > 0) {
        for (const index of previousNonSolid) {
          if (!attached.getEntity(index) || this.brushes.enabled.has(index)) continue;
          this.applyBrushEnabled(index, true, phys);
        }
      }
      if (previousMoved.length > 0) {
        for (const index of previousMoved) {
          if (!attached.getEntity(index) || this.brushOffset.has(index)) continue;
          phys?.set_brush_offset?.(index, 0, 0, 0);
          this.options.onBrushOffsetChange?.(index, [0, 0, 0]);
        }
      }
      if (previousRotated.length > 0) {
        for (const index of previousRotated) {
          if (!attached.getEntity(index) || this.brushRotation.has(index)) continue;
          phys?.set_teleport_rotation?.(index, 0, 0, 0, 0, 0, 0);
          phys?.set_brush_rotation?.(index, 0, 0, 0, 0, 0, 0);
          this.options.onBrushRotationChange?.(index, [0, 0, 0]);
        }
      }
      // StartDisabled 只隐藏模型，保留碰撞。
      for (const entity of attached.entList.entities) {
        if (!(entity.classname ?? '').toLowerCase().startsWith('prop_dynamic')) continue;
        if (!entity.getBool('startdisabled', false)) continue;
        this.brushes.hiddenProps.add(entity.index);
        this.options.onBrushVisibleChange?.(entity.index, false);
      }
      if (previousHiddenProps.length > 0) {
        for (const index of previousHiddenProps) {
          if (this.brushes.hiddenProps.has(index)) continue;
          this.options.onBrushVisibleChange?.(index, this.brushes.visible(index));
        }
      }
      // `parentname` 父子图：本层据此把父 brush 的位移传播给后代（详细动机见字段注释）。
      for (const entity of attached.entList.entities) {
        const parent = entity.moveParent();
        if (parent) this.links.attach(entity.index, parent.index);
      }
      if (this.childrenByParent.size > 0 && this.brushOffset.size > 0) {
        for (const entity of [...this.brushOffset.keys()]) {
          this.propagateBrushMotion(entity);
        }
      }
      // 回合重开 / 原地重载复用同一 PhysWorld：必须立即把初始开关、目标、落点与 landmark 复位，
      // 防止下一回合第 1 拍 phys.tick 先于 update() 误触上一回合残留的传送区。
      const livePhys = this.options.getPhys();
      if (livePhys && inPlaceReload) {
        this.syncTeleportTriggers(livePhys, true);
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
    this.stepDt = dt;
    this.brushMovedThisStep.clear();
    this.orbitMovedThisStep.clear();
    this.rotatedThisStep = false;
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
            this.clonePhysicsBrush(phys, spec.src, dst, spec.offset, spec.rotation);
          }
          // brush 开关镜像重放：`load` 时物理实例还不存在（见 loadScene →
          // buildPredictionWorld 顺序），期间发生的 `func_wall_toggle` / 门事件要补到新世界。
          this.forEachBrushSolid((entity, solid) => phys.set_brush_solid?.(entity, solid));
          // 移动 brush 位移镜像重放：电梯/移动平台在 `load` 后、物理实例建立前就已被
          // 地图 I/O 设过位置（例如出生即开启的门；movelinear 的初相位也走同一镜像）。
          for (const [entity, offset] of this.brushOffset) {
            phys.set_brush_offset?.(entity, offset[0], offset[1], offset[2]);
          }
          for (const index of this.brushRotation.keys()) {
            const ent = this.entitySystem.getEntity(index);
            const rotation = ent?.get<WorldEulerRad>('brushRotationRad');
            if (ent && rotation && !ent.classname.startsWith('trigger')) {
              phys.set_brush_rotation?.(index, ...this.baseCoordsOf(ent).origin, rotation[0], rotation[1], rotation[2]);
            }
          }
          // 传送区开关镜像重放：`load` 后、物理实例建立前发生的阶段推进
          // （`tp_stage01/02` 的 Enable）要补到新世界。
          for (const index of this.teleportTriggerIndices) {
            const ent = this.entitySystem.getEntity(index);
            const rotation = ent?.get<WorldEulerRad>('brushRotationRad');
            if (ent && rotation) phys.set_teleport_rotation?.(index, ...this.baseCoordsOf(ent).origin, rotation[0], rotation[1], rotation[2]);
          }
          for (const [entity, enabled] of this.teleportEnabled) {
            phys.set_teleport_enabled?.(entity, enabled);
          }
          for (const [entity, active] of this.teleportDestActiveCache) {
            phys.set_teleport_destination_active?.(entity, active);
          }
          for (const [entity, name] of this.teleportDestNameCache) {
            phys.set_teleport_destination_name?.(entity, name);
          }
          for (const [entity, yaw] of this.teleportDestYawCache) {
            phys.set_teleport_destination_yaw?.(entity, yaw);
          }
          for (const [entity, origin] of this.teleportDestOriginCache) {
            phys.set_teleport_destination_origin?.(entity, origin[0], origin[1], origin[2]);
          }
          for (const [entity, target] of this.teleportTargetCache) {
            phys.set_teleport_target?.(entity, target);
          }
          for (const [entity, lm] of this.teleportLandmarkCache) {
            if (lm) phys.set_teleport_landmark?.(entity, true, lm[0], lm[1], lm[2]);
            else phys.set_teleport_landmark?.(entity, false, 0, 0, 0);
          }
        }
      }
      this.reportPlayerLifecycle();
      this.stepThrusterDrivenBrushes(dt);
      this.stepFallingWeapons(dt);
      let st = postRaw;
      this.syncDynamicParents(st);
      // 本拍未再移动的刷子速度归零，并在离地起跳瞬间把所站平台速度叠加到玩家速度。
      for (const idx of [...this.brushVelocity.keys()]) {
        if (!this.brushMovedThisStep.has(idx)) this.brushVelocity.delete(idx);
      }
      this.updatePlatformJumpInertia(preState ?? postRaw, postRaw, phys);
      // 实体层 `trigger_teleport` 的 Enable/Disable → Rust 静态传送表（每帧只在状态变化时下发）。
      this.syncTeleportTriggers(phys);
      // 仅重查落点的玩家触碰，不重跑计时、全图 think、机器人或物理积分。
      if (this.landingPending && phys?.continue_teleport) {
        for (let hop = 0; this.landingPending && hop < 32; hop++) {
          this.landingPending = false;
          this.stepPlayerState = st = this.options.getPlayerState();
          const landed = this.readPlayerStateIntoBuf(st);
          this.syncPlayerName(phys);
          if (phys.continue_teleport()) this.notifyTeleport();
          this.entitySystem.serviceLandingTouch(landed);
          this.syncTeleportTriggers(phys);
        }
        this.stepPlayerState = st = this.options.getPlayerState();
      }
      this.updateMapZones(st, phys);
      this.syncJumpHeight(phys);
      this.updateConveyors(dt, st, phys);
      this.syncPlayerName(phys);
      const roundTick = this.roundStateMachine.tick(dt);
      if (roundTick.restarted) {
        if (this.pendingScheduledMapRestart) this.restartMap();
        else this.restartRound('next-round');
      } else this.publishRoundState();
      this.reportPlayerLifecycle();
    } finally {
      this.landingPending = false;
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
    const signature = [state.phase, state.roundNumber, state.freezeTime, state.roundTime, state.roundEndDelay, state.fallDamageScale, state.paused].join('|');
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
          this.writePlayerVelocity(this.options.getPhys(), 'set_velocity', velocity[0], velocity[1], velocity[2]);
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
  private releaseScriptScope(index: number): void {
    this.vscriptRuntime?.terminateScope(index);
    this.loadedScriptEntities.delete(index);
  }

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

  /** 到点重开或手动切关：物理复位，同一实体系统重走 OnMultiNewRound，保留跨回合关卡进度。 */
  private restartRound(kind: 'next-round' | 'reset-stage' = 'next-round'): boolean {
    const system = this.entitySystem;
    const source = this.entityIoSource;
    if (!system || !source) return false;
    const playerAlive = this.playerLifecycleState.alive;
    try {
      this.options.onRoundTransition?.(kind, { roundNumber: this.roundStateMachine.roundNumber, playerAlive });
      this.pendingRoundRestart = true;
      this.options.getPhys()?.respawn?.();
      this.invalidatePlayerState();
      this.load(source, this.teleportJsonSource, this.mapNameSource || undefined);
      return true;
    } catch (error) {
      this.pendingRoundRestart = false;
      console.warn('[entity-gameplay] round restart failed:', error);
      return false;
    }
  }

  /** 主动开始下一回合：回合号 +1，保留关卡计数器/持久化状态与存活玩家装备。 */
  startNextRound(): boolean {
    if (!this.entitySystem || !this.entityIoSource) return false;
    this.roundStateMachine.startNextRound();
    return this.restartRound('next-round');
  }

  /** 对回合状态机施加一次手动操作（调试面板用）；操作返回 true 时强制发布新状态。 */
  controlRound(action: (controller: RoundController) => boolean): boolean {
    const changed = action(this.roundStateMachine);
    if (changed) this.publishRoundState(true);
    return changed;
  }

  /** 复原当前关卡：保持回合号与跨关进度不变，仅复位本关动态实体、场景与本关内新拾取装备。 */
  resetCurrentStage(): boolean {
    if (!this.entitySystem || !this.entityIoSource) return false;
    this.roundStateMachine.restartCurrentRound();
    return this.restartRound('reset-stage');
  }

  /** 原地重载地图（归零回合数）：不重新解析 BSP/GLB，清空关卡进度、全局状态与全部装备并回到第 1 回合。 */
  restartMap(): boolean {
    const source = this.entityIoSource;
    if (!this.entitySystem || !source) return false;
    const playerAlive = this.playerLifecycleState.alive;
    try {
      this.options.onRoundTransition?.('restart-map', { roundNumber: 1, playerAlive });
      this.pendingMapRestart = true;
      this.options.getPhys()?.respawn?.();
      this.invalidatePlayerState();
      this.load(source, this.teleportJsonSource, this.mapNameSource || undefined);
      return true;
    } catch (error) {
      this.pendingMapRestart = false;
      console.warn('[entity-gameplay] map restart failed:', error);
      return false;
    }
  }

  /** 当前 ZE 关卡计数器值（未识别时返回 null，供调试面板展示）。 */
  levelCounterValue(): number | null {
    return this.snapshotLevelCounter()?.value ?? null;
  }

  /** 实体运行期统计（实体浏览器 / 诊断面板）。 */
  entityStats(): EntitySystemStats | null {
    return this.entitySystem?.stats() ?? null;
  }

  /** 玩家实体当前 targetname（坐标/名称镜像，仅供诊断）。 */
  playerName(): string {
    return this.entitySystem?.getPlayer()?.targetname ?? '';
  }

  /** 玩家当前阵营（2=T 僵尸，3=CT 人类）。 */
  getPlayerTeam(): number {
    return this.playerLifecycleState.team;
  }

  /** 手动切换玩家阵营（立即同步实体 filter_activator_team 与 Rust 静态传送阵营门控）。 */
  setPlayerTeam(team: number): boolean {
    const next = team === 2 ? 2 : 3;
    this.playerLifecycleState.setTeam(next);
    const player = this.entitySystem?.getPlayer();
    if (player) player.set('teamnum', next);
    this.reportedTeam = null;
    this.playerTeamPushed = null;
    this.reportPlayerLifecycle();
    return true;
  }

  /** 仅 debug：向实体系统注册一个测试人物实体（如 T 阵营假人），使其触发地图 trigger_* 与阵营过滤。 */
  addBotActor(team: number, origin: [number, number, number], health = 100, targetname = ''): number | null {
    const actor = this.entitySystem?.addBotActor(team, origin, health, targetname);
    return actor ? actor.index : null;
  }

  setBotActorHealth(entityIndex: number, health: number): void {
    this.entitySystem?.setBotActorHealth(entityIndex, health);
  }

  setBotActorOrigin(entityIndex: number, origin: [number, number, number]): void {
    this.entitySystem?.setBotActorOrigin(entityIndex, origin);
  }

  getBotActorHealth(entityIndex: number): number | null {
    return this.entitySystem?.getBotActorHealth(entityIndex) ?? null;
  }

  getBotActorState(entityIndex: number): { health: number; origin: [number, number, number] } | null {
    return this.entitySystem?.getBotActorState(entityIndex) ?? null;
  }

  clearBotActors(): number {
    return this.entitySystem?.clearBotActors() ?? 0;
  }

  /** 带体积的 trigger 列表（含加速板/其它；不含传送，传送由各端自己的可视化绘制）。 */
  entityTriggerBoxes(): EntityTriggerVolumeView[] {
    return this.triggerBoxes;
  }

  /** 实体 brush 当前实心状态（运行期改过的才有记录；出生态由 Rust 决定）。 */
  brushSolidOf(entity: number): boolean | undefined {
    return this.brushes.solidOverride(entity);
  }

  /** 移动 brush 当前位移（运行期移动过的才有记录；初相位由实体层事件在 load 期建立）。 */
  brushOffsetOf(entity: number): [number, number, number] | undefined {
    return this.brushOffset.get(entity);
  }

  /** 重放物理碰撞覆盖，包含可见但可穿过的刷体。 */
  forEachBrushSolid(callback: (entity: number, solid: boolean) => void): void {
    this.brushes.forEachSolid(callback);
  }

  /** 实体传送区当前启用状态（运行期同步过的才有记录；初态由 Rust `start_disabled` 决定）。 */
  teleportEnabledOf(entity: number): boolean | undefined {
    return this.teleportEnabled.get(entity);
  }

  /**
   * 把实体层的传送触发器（开关 / target / landmark）与目的地（存活 / targetname / origin）
   * 同步到 Rust 传送表。目的地按 teleport JSON 的实体编号追踪，包含同名重复项与非标准
   * 目的实体；Kill 后下发 active=false，重开重载由实体系统重建并全量重放。
   */
  private syncTeleportTriggers(phys: GameplayPhysLike | null, force = false): void {
    const system = this.entitySystem;
    const destIndices = this.teleportDestIndices;
    for (let i = 0; i < destIndices.length; i++) {
      const index = destIndices[i];
      const dest = system?.getEntity(index);
      const active = !!dest && !dest.markedForDeletion;
      const prevActive = this.teleportDestActiveCache.get(index);
      if (force || prevActive !== active) {
        this.teleportDestActiveCache.set(index, active);
        phys?.set_teleport_destination_active?.(index, active);
      }
      if (!dest) continue;
      const name = (dest.targetname ?? '').trim();
      const prevName = this.teleportDestNameCache.get(index);
      if (force || prevName === undefined || prevName !== name) {
        this.teleportDestNameCache.set(index, name);
        phys?.set_teleport_destination_name?.(index, name);
      }
      const yaw = dest.get('brushRotationRad') ? effectiveSourceAngles(dest)[1] : dest.angles[1];
      if (force || this.teleportDestYawCache.get(index) !== yaw) {
        this.teleportDestYawCache.set(index, yaw);
        phys?.set_teleport_destination_yaw?.(index, yaw);
      }
      const ox = dest.origin[0];
      const oy = dest.origin[1];
      const oz = dest.origin[2];
      const prevOrigin = this.teleportDestOriginCache.get(index);
      if (force || !prevOrigin
        || Math.abs(prevOrigin[0] - ox) > 1e-4
        || Math.abs(prevOrigin[1] - oy) > 1e-4
        || Math.abs(prevOrigin[2] - oz) > 1e-4) {
        this.teleportDestOriginCache.set(index, [ox, oy, oz]);
        phys?.set_teleport_destination_origin?.(index, ox, oy, oz);
      }
    }
    const list = this.teleportTriggerIndices;
    if (list.length === 0) return;
    const entList = system?.entList;
    for (let i = 0; i < list.length; i++) {
      const index = list[i];
      const entity = system?.getEntity(index);
      // 静态传送体仍驻留在 PhysWorld，Kill 后也要同步关闭并保留重建时的镜像。
      // 实体层触发条件是 disabled=false 且 triggerSolidFlag=true（Toggle 只翻后者）；模板摘除的
      // 源触发器不在 entityByIndex 中，同样按不存在处理为 false。
      const enabled = !!entity && !entity.markedForDeletion && !entity.disabled && entity.triggerSolidFlag;
      if (force || this.teleportEnabled.get(index) !== enabled) {
        this.teleportEnabled.set(index, enabled);
        phys?.set_teleport_enabled?.(index, enabled);
      }
      if (!entity || entity.markedForDeletion) continue;
      const rawTarget = entity.get<string>('target');
      const requested = (rawTarget !== undefined ? String(rawTarget) : (entity.getRaw('target') ?? '')).trim();
      // 非静态落点由实体层处理。断开原生同名后备项，避免一次触碰先跳到错误实例。
      const first = requested && entList?.findFirstByName(requested);
      const target = first && !this.teleportDestActiveCache.has(first.index) ? '' : requested;
      const prevTarget = this.teleportTargetCache.get(index);
      if (force || prevTarget !== target) {
        this.teleportTargetCache.set(index, target);
        phys?.set_teleport_target?.(index, target);
      }
      const rawLm = entity.get<string>('landmark');
      const lmName = (rawLm !== undefined ? String(rawLm) : (entity.getRaw('landmark') ?? '')).trim();
      const lmEnt = lmName && entList ? entList.findFirstByName(lmName) : null;
      const nextLm: [number, number, number] | null = lmEnt ? [lmEnt.origin[0], lmEnt.origin[1], lmEnt.origin[2]] : null;
      const prevLm = this.teleportLandmarkCache.get(index);
      const lmChanged = force || prevLm === undefined
        || (prevLm === null) !== (nextLm === null)
        || (prevLm !== null && nextLm !== null && (
          Math.abs(prevLm[0] - nextLm[0]) > 1e-4
          || Math.abs(prevLm[1] - nextLm[1]) > 1e-4
          || Math.abs(prevLm[2] - nextLm[2]) > 1e-4
        ));
      if (lmChanged) {
        this.teleportLandmarkCache.set(index, nextLm);
        if (nextLm) phys?.set_teleport_landmark?.(index, true, nextLm[0], nextLm[1], nextLm[2]);
        else phys?.set_teleport_landmark?.(index, false, 0, 0, 0);
      }
    }
  }

  /** 卸载：释放实体系统并清空缓存。 */
  dispose(): void {
    this.entitySystem?.dispose();
    this.entitySystem = null;
    this.scriptDispatchSystem = null;
    this.conveyors = [];
    if (this.scriptOverlay !== null) {
      this.scriptOverlay = null;
      this.options.onScriptOverlayChange?.(null);
    }
    this.triggerBoxes = [];
    this.teleportTriggerIndices = [];
    this.teleportDestIndices = [];
    this.teleportTargetCache.clear();
    this.teleportDestOriginCache.clear();
    this.teleportDestYawCache.clear();
    this.teleportDestNameCache.clear();
    this.teleportDestActiveCache.clear();
    this.teleportLandmarkCache.clear();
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
    this.brushes.clear();
    this.brushOffset.clear();
    this.brushRotation.clear();
    this.brushRotationBase.clear();
    this.thrusterBindings.clear();
    this.pendingThrusters.clear();
    this.drivenBrushes.clear();
    this.dynamicPhysboxes = [];
    this.fallingWeapons.clear();
    this.teleportEnabled.clear();
    this.links.clear();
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
    } else if (event.kind === 'color_correction') {
      const data = event.data;
      if (
        data &&
        typeof data.entity === 'number' &&
        (data.action === 'enable' || data.action === 'disable' || data.action === 'setweight' || data.action === 'remove')
      ) {
        const change: ColorCorrectionChange = { entity: data.entity, action: data.action };
        if (data.action === 'enable' || data.action === 'disable') {
          // AddOutput 可以在同一局里重写淡入淡出时长。
          const entity = this.entitySystem?.getEntity(data.entity);
          const duration = entity?.getNumber(data.action === 'enable' ? 'fadeInDuration' : 'fadeOutDuration');
          if (duration !== undefined && duration >= 0 && Number.isFinite(duration)) change.duration = duration;
        }
        if (typeof data.weight === 'number' && Number.isFinite(data.weight)) change.weight = data.weight;
        this.options.onColorCorrectionChange?.(change);
      }
    } else if (event.kind === 'tonemap') {
      if (event.detail) {
        try {
          const parsed = JSON.parse(event.detail) as TonemapChange;
          if (parsed && typeof parsed === 'object') this.options.onTonemapChange?.(parsed);
        } catch {
          // 忽略畸形 tonemap 事件载荷
        }
      }
    } else if (event.kind === 'vscript:terminate') {
      const index = Number.parseInt(event.detail ?? '', 10);
      if (Number.isInteger(index) && index >= 0) this.releaseScriptScope(index);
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
      // 渲染几何不在这一步处理（可见性/动画由宿主另接，见 `onBrushVisibleChange`）。
      const brush = solidFromEvent(event);
      if (brush) {
        this.applyBrushEnabled(brush.entity, brush.solid, this.options.getPhys());
      }
    } else if (event.kind === 'brush:offset') {
      // 移动 brush 的几何位移（`func_movelinear` / 门）：物理碰撞与渲染几何必须同步。
      const moved = offsetFromEvent(event);
      if (moved) {
        const ent = this.entitySystem?.getEntity(moved.entity);
        let offset = moved.offset;
        if (ent && (ent.classname === 'func_door' || ent.classname === 'func_movelinear')) {
          // 门的行程是局部量，不能在父体公转后覆盖世界位移。
          const base = ent.get<[number, number, number]>('templateRotationRad');
          if (base) offset = worldQuatRotate(threeEulerToWorldQuat(base), offset);
          const parentName = ent.getString('parentname', '');
          const previousTravel = ent.get<[number, number, number]>('localTravel');
          ent.set('localTravel', offset);
          if (parentName) {
            const parent = ent.moveParent();
            const binding = this.parentBindings.get(ent);
            if (parent && !parent.isPlayer()) {
              offset = binding?.parent === parent
                ? binding.resolve(ent, worldVec3(...this.baseCoordsOf(ent).origin), this.brushRotation.get(parent.index) ?? worldEulerRad(0, 0, 0)).offset
                : this.attachedOffset(parent, ent);
            }
          } else if (previousTravel) {
            // 解除挂接后沿最后的世界朝向收回，不能跳回出生时的直线。
            const angles = ent.get<WorldEulerRad>('brushRotationRad');
            const previous = this.brushOffset.get(ent.index);
            if (angles && previous) {
              const delta = worldQuatRotate(threeEulerToWorldQuat(angles), [
                offset[0] - previousTravel[0], offset[1] - previousTravel[1], offset[2] - previousTravel[2],
              ]);
              offset = [previous[0] + delta[0], previous[1] + delta[1], previous[2] + delta[2]];
            }
          }
        }
        const damage = ent?.classname === 'func_movelinear' ? Number(ent.getRaw('blockdamage'))
          : ent?.classname === 'func_door' ? Number(ent.getRaw('dmg')) : 0;
        const crush = Number.isFinite(damage) && damage > 0;
        const blocked = this.applyBrushOffset(moved.entity, offset, crush);
        const childBlocked = this.propagateBrushMotion(moved.entity, false, crush);
        if (blocked || childBlocked) this.entitySystem?.host.damagePlayer(damage, 1);
      }
    } else if (event.kind === 'brush:rotation') {
      const rotated = rotationFromEvent(event);
      if (rotated) {
        this.applyBrushRotation(rotated.entity, worldEulerRad(...rotated.angles));
        this.propagateBrushMotion(rotated.entity, true);
      }
    } else if (event.kind === 'sprite') {
      // `env_sprite` 的 ShowSprite / HideSprite / ToggleSprite（Sprite.cpp:590-602）。
      const v = toggleFromEvent(event);
      if (v) this.options.onSpriteVisibleChange?.(v.entity, v.on);
    } else if (event.kind === 'beam') {
      // `env_beam` 的 TurnOn / TurnOff / Toggle。
      const v = toggleFromEvent(event);
      if (v) this.options.onBeamVisibleChange?.(v.entity, v.on);
    } else if (event.kind === 'dlight') {
      // `light_dynamic` 的 TurnOn / TurnOff / Toggle。
      const v = toggleFromEvent(event);
      if (v) this.options.onDynamicLightActiveChange?.(v.entity, v.on);
    } else if (event.kind === 'lightstyle') {
      const data = event.data as { style?: unknown; pattern?: unknown } | undefined;
      if (data && typeof data.style === 'number' && typeof data.pattern === 'string') {
        this.options.onLightStyleChange?.(data.style, data.pattern);
      }
    } else if (event.kind === 'particle') {
      // `info_particle_system` 的 Start / Stop（particle_system.cpp:117-118）。
      const v = toggleFromEvent(event);
      if (v) this.options.onParticleActiveChange?.(v.entity, v.on);
    } else if (event.kind === 'smoke') {
      const v = toggleFromEvent(event);
      if (v) this.options.onSmokeActiveChange?.(v.entity, v.on);
    } else if (event.kind === 'prop:collision') {
      const v = toggleFromEvent(event);
      if (v) {
        if (v.on) this.brushes.nonBlocking.delete(v.entity);
        else this.brushes.nonBlocking.add(v.entity);
        this.options.getPhys()?.set_brush_solid?.(v.entity, this.brushes.collides(v.entity));
      }
    } else if (event.kind === 'prop') {
      // `prop_dynamic` 的 TurnOn / TurnOff；与 brush 分开，避免误关碰撞。
      const v = toggleFromEvent(event);
      if (v) {
        if (v.on) this.brushes.hiddenProps.delete(v.entity);
        else this.brushes.hiddenProps.add(v.entity);
        this.options.onBrushVisibleChange?.(v.entity, this.brushes.visible(v.entity));
      }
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
        const r = data.rotation;
        const rotation: WorldEulerRad | undefined = Array.isArray(r) && r.length === 3
          && Number.isFinite(r[0]) && Number.isFinite(r[1]) && Number.isFinite(r[2])
          ? worldEulerRad(r[0], r[1], r[2])
          : undefined;
        this.brushClones.set(data.entity, rotation ? { src: data.srcEntity, offset, rotation } : { src: data.srcEntity, offset });
        if (rotation) {
          this.brushRotation.set(data.entity, rotation);
          this.brushRotationBase.set(data.entity, rotation);
        }
        this.clonePhysicsBrush(this.options.getPhys(), data.srcEntity, data.entity, offset, rotation);
        this.options.onBrushClone?.(data.srcEntity, data.entity, offset, rotation);
      }
    } else if (event.kind === 'brush:remove') {
      const entity = event.data?.entity;
      if (typeof entity === 'number') this.removeBrushClone(entity);
    } else if (event.kind === 'entity:clonedBatch') {
      this.refreshDynamicClonedIndices(event.data?.clones ?? []);
    } else if (event.kind === 'vscript' && event.data?.isPlayer && event.data.code) {
      const st = this.stepPlayerState ?? this.options.getPlayerState();
      const v = evalPlayerVScriptVelocity(event.data.code, [st.velX ?? 0, st.velY ?? 0, st.velZ ?? 0]);
      if (v) {
        this.writePlayerVelocity(this.options.getPhys(), 'set_velocity', v[0], v[1], v[2]);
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

  private clonePhysicsBrush(phys: GameplayPhysLike | null, src: number, dst: number,
    offset: [number, number, number], rotation?: [number, number, number]): void {
    const child = this.entitySystem?.getEntity(dst);
    const pivot = child?.spawnOrigin ?? child?.origin;
    if (rotation && pivot && phys?.clone_brush_entity_rotated) {
      phys.clone_brush_entity_rotated(src, dst, ...offset, ...pivot, ...rotation);
    } else {
      phys?.clone_brush_entity?.(src, dst, ...offset);
    }
  }

  private registerPhysbox(entity: Entity): void {
    if (entity.markedForDeletion || !entity.volumes.length || (entity.spawnflags & 32768) !== 0) return;
    if (entity.classname === 'func_physbox' || entity.classname === 'func_physbox_multiplayer') {
      this.dynamicPhysboxes.push(entity.index);
    }
  }

  /** 批次已完整入链，按名字索引连接父级，避免每次生成都重建全图和重放所有位移。 */
  private refreshDynamicClonedIndices(indices: readonly number[]): void {
    const system = this.entitySystem;
    if (!system) return;
    const parents = new Set<number>();
    const batch = new Set(indices);
    for (const index of indices) {
      const entity = system.getEntity(index);
      if (!entity || entity.markedForDeletion) continue;
      this.registerPhysbox(entity);
      if (entity.volumes.length > 0 && !this.brushes.nonBlocking.has(entity.index) && entityIsVisibleNonSolid(entity)) {
        this.brushes.nonBlocking.add(entity.index);
        this.options.getPhys()?.set_brush_solid?.(entity.index, false);
      }
      const parentName = entity.getRaw('parentname')?.trim();
      if (!parentName) continue;
      const parent = entity.moveParent();
      if (parent) {
        // 外部转轴已参与 maker 的世界变换。以出生瞬间为基准，只继承后续运动。
        if (!batch.has(parent.index) && !this.parentBindings.has(entity)
          && (this.brushRotation.has(parent.index) || this.brushOffset.has(parent.index))) {
          this.parentBindings.set(entity, new ParentBinding(parent, entity,
            this.brushRotation.get(parent.index) ?? worldEulerRad(0, 0, 0), this.brushRotation.get(index) ?? worldEulerRad(0, 0, 0)));
        }
        this.links.attach(index, parent.index);
        parents.add(parent.index);
      }
    }
    for (const parent of parents) {
      const rotate = this.brushRotation.has(parent);
      if (rotate || this.brushOffset.has(parent)) this.propagateBrushMotion(parent, rotate);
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
    if (this.thrusterBindings.size === 0 && this.drivenBrushes.size === 0 && this.dynamicPhysboxes.length === 0) return;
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
    for (let i = this.dynamicPhysboxes.length - 1; i >= 0; i--) {
      const idx = this.dynamicPhysboxes[i];
      const ent = system.getEntity(idx);
      if (!ent || ent.markedForDeletion || ent.volumes.length === 0) {
        this.dynamicPhysboxes.splice(i, 1);
        continue;
      }
      if ((ent.spawnflags & 32768) !== 0 || !ent.getBool('motionEnabled', true)) continue;
      targets.add(idx);
    }
    for (const target of targets) {
      const force = forces.get(target);
      const torque = torques.get(target) ?? 0;
      const targetEntity = system.getEntity(target);
      if (!targetEntity || targetEntity.markedForDeletion) {
        this.drivenBrushes.delete(target);
        continue;
      }
      let body = this.drivenBrushes.get(target);
      const firstStep = !body;
      if (!body) {
        const clsLowerInit = targetEntity.classname.toLowerCase();
        const isPhysbox = clsLowerInit === 'func_physbox' || clsLowerInit === 'func_physbox_multiplayer';
        if (!force && torque === 0 && !isPhysbox) continue;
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
      if (!targetEntity.getBool('motionEnabled', true)) continue;
      const decay = Math.exp(-body.linearDamping * step);
      const clsLower = targetEntity.classname.toLowerCase();
      const phys = this.options.getPhys();
      const physCfg = thrusterDamping(targetEntity);
      const gravityAllowed = targetEntity.getBool('gravityEnabled', true) && !physCfg.noGravity;
      const applyGravity = (clsLower === 'func_physbox' || clsLower === 'func_physbox_multiplayer')
        && (targetEntity.spawnflags & 32768) === 0
        && gravityAllowed
        && targetEntity.volumes.length > 0
        && typeof phys?.debug_line_trace === 'function'
        && !(force && Math.abs(force[1]) > 1);
      const applyWorldCollision = applyGravity;
      for (let k = 0; k < 3; k++) {
        if (k === 1 && applyGravity) continue;
        let v = body.velocity[k] * decay;
        if (force) v += force[k] * THRUSTER_ACCEL_PER_FORCE * step;
        body.velocity[k] = v;
      }
      const hSpeedSq = body.velocity[0] * body.velocity[0] + body.velocity[2] * body.velocity[2];
      if (hSpeedSq > THRUSTER_MAX_SPEED * THRUSTER_MAX_SPEED) {
        const scale = THRUSTER_MAX_SPEED / Math.sqrt(hSpeedSq);
        body.velocity[0] *= scale;
        body.velocity[2] *= scale;
      }
      let dx = body.velocity[0] * step;
      let dz = body.velocity[2] * step;
      let dy = body.velocity[1] * step;
      if (applyWorldCollision && phys?.debug_line_trace) {
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const v of targetEntity.volumes) {
          if (v.mins[0] < minX) minX = v.mins[0];
          if (v.mins[1] < minY) minY = v.mins[1];
          if (v.mins[2] < minZ) minZ = v.mins[2];
          if (v.maxs[0] > maxX) maxX = v.maxs[0];
          if (v.maxs[1] > maxY) maxY = v.maxs[1];
          if (v.maxs[2] > maxZ) maxZ = v.maxs[2];
        }
        const cx = (minX + maxX) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const halfR = Math.max(8, Math.min(28, Math.max(maxX - minX, maxZ - minZ) * 0.45));
        const wasSolid = this.brushes.collides(target);
        if (wasSolid) phys.set_brush_solid?.(target, false);
        try {
          // 1) 水平墙体碰撞（腰高探测）：撞墙时剔除法向分量沿墙滑动，避免穿墙/穿陡坡。
          const hMove = Math.hypot(dx, dz);
          if (hMove > 1e-4) {
            const dirX = dx / hMove;
            const dirZ = dz / hMove;
            const probe = halfR + hMove;
            const wall = phys.debug_line_trace(cx, minY + 28, cz, cx + dirX * probe, minY + 28, cz + dirZ * probe);
            if (wall && wall.length >= 4 && wall[0] < 1) {
              const nx = wall[1];
              const nz = wall[3];
              const vn = body.velocity[0] * nx + body.velocity[2] * nz;
              if (vn < 0) {
                body.velocity[0] -= vn * nx;
                body.velocity[2] -= vn * nz;
              }
              dx = body.velocity[0] * step;
              dz = body.velocity[2] * step;
            }
          }
          // 2) 斜坡攀爬 + 重力落地：从头顶高度向下探地，避免单面雪地/位移曲面穿进地下；过陡则阻挡水平前进。
          if (applyGravity) {
            const stepUp = 36;
            const boxH = maxY - minY;
            const bodyTop = boxH < 64
              ? maxY - Math.min(2, boxH * 0.25)
              : Math.max(maxY, minY + 64);
            // 模板锚点可能高于薄物理底座。首次探地从可纠正的浅埋范围上方入射，
            // 避免整块底座生成在地面内时，射线从实心内部出发而漏掉平台顶面。
            const rayTop = firstStep ? Math.max(bodyTop, minY + stepUp + 1) : bodyTop;
            const rayBottom = minY - 512;
            const raySpan = rayTop - rayBottom;
            const hit = phys.debug_line_trace(cx + dx, rayTop, cz + dz, cx + dx, rayBottom, cz + dz);
            const frac = hit && hit.length >= 1 ? hit[0] : 1;
            if (frac < 1) {
              const floorY = rayTop - frac * raySpan;
              const diff = floorY - minY;
              if (diff > stepUp) {
                dx = 0;
                dz = 0;
                body.velocity[0] = 0;
                body.velocity[2] = 0;
                dy = 0;
                body.velocity[1] = 0;
              } else if (diff >= -2 && body.velocity[1] <= 0) {
                dy = diff;
                body.velocity[1] = 0;
              } else if (diff < -2) {
                body.velocity[1] = Math.max(-1200, body.velocity[1] - this.baseGravity * step);
                dy = body.velocity[1] * step;
                if (dy <= diff) {
                  dy = diff;
                  body.velocity[1] = 0;
                }
              }
            } else {
              body.velocity[1] = Math.max(-1200, body.velocity[1] - this.baseGravity * step);
              dy = body.velocity[1] * step;
            }
          }
        } finally {
          if (wasSolid) phys.set_brush_solid?.(target, true);
        }
      }
      const movedSq = dx * dx + dy * dy + dz * dz;
      const speedSq = body.velocity[0] * body.velocity[0] + body.velocity[1] * body.velocity[1] + body.velocity[2] * body.velocity[2];
      if (movedSq > 1e-8 || speedSq > 1e-6) {
        body.offset[0] += dx;
        body.offset[1] += dy;
        body.offset[2] += dz;
        const offset: [number, number, number] = [body.offset[0], body.offset[1], body.offset[2]];
        this.applyBrushOffset(target, offset);
        this.propagateBrushMotion(target);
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
        const deltaStep = angularVelocity * step;
        // GLB 节点已烘焙初始朝向，brushRotation 存相对增量弧度（从 0 起步）。
        const nextYaw = (((current ? current[1] : 0) + deltaStep) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
        targetEntity.angles[1] = ((((targetEntity.angles[1] + deltaStep * RAD2DEG) % 360) + 360) % 360);
        const nextAngles = worldEulerRad(
          current ? current[0] : 0,
          nextYaw,
          current ? current[2] : 0,
        );
        this.setBrushRotationTotal(target, nextAngles);
        this.propagateBrushMotion(target, true);
      }
      if (speedSq <= 1e-6 && !force && angularSpeed <= 1e-4 && torque === 0) {
        body.angularVelocity = 0;
        this.drivenBrushes.delete(target);
      }
    }
  }

  /** 懒记录实体出生基准坐标与体积（AABB/平面法线/平面常量），供平移与运行时旋转无漂移回写。 */
  private baseCoordsOf(ent: Entity): {
    origin: [number, number, number];
    volumes: { mins: [number, number, number]; maxs: [number, number, number]; planeN: [number, number, number][]; planeD: number[] }[];
  } {
    let base = this.entityBaseCoords.get(ent);
    if (!base) {
      const srcOrigin = ent.spawnOrigin ?? ent.origin;
      base = {
        origin: [srcOrigin[0], srcOrigin[1], srcOrigin[2]],
        volumes: ent.volumes.map((v) => ({
          mins: [v.mins[0], v.mins[1], v.mins[2]],
          maxs: [v.maxs[0], v.maxs[1], v.maxs[2]],
          planeN: v.planes.map((p) => [p[0], p[1], p[2]] as [number, number, number]),
          planeD: v.planes.map((p) => p[3] ?? 0),
        })),
      };
      this.entityBaseCoords.set(ent, base);
    }
    return base;
  }

  /**
   * 运行时旋转父级（A3 旋转机关等）的触发体必须同步世界凸包：实体层 touch 用
   * `volumes[].planes` 做实际判定，只改 origin 会让伤害/触碰区域停在未旋转的出生盒子。
   * 非 trigger 的体积不在此改写（伤害射线逆变换到刷体空间，避免双重旋转）。
   * `brushRotationRad` 是相对模板基底旋转的增量；模板基底已烘焙进 base 体积。
   */
  private writeTriggerVolumes(
    ent: Entity,
    base: ReturnType<EntityGameplay['baseCoordsOf']>,
    offset: [number, number, number],
  ): void {
    const count = Math.min(ent.volumes.length, base.volumes.length);
    const rotation = ent.get<WorldEulerRad>('brushRotationRad');
    const rotated = !!rotation && (Math.abs(rotation[0]) > 1e-6 || Math.abs(rotation[1]) > 1e-6 || Math.abs(rotation[2]) > 1e-6);
    const q = rotated ? threeEulerToWorldQuat(rotation!) : null;
    const o = base.origin;
    const cx = o[0] + offset[0];
    const cy = o[1] + offset[1];
    const cz = o[2] + offset[2];
    for (let i = 0; i < count; i++) {
      const bv = base.volumes[i];
      const tv = ent.volumes[i];
      if (!q) {
        tv.mins[0] = bv.mins[0] + offset[0];
        tv.mins[1] = bv.mins[1] + offset[1];
        tv.mins[2] = bv.mins[2] + offset[2];
        tv.maxs[0] = bv.maxs[0] + offset[0];
        tv.maxs[1] = bv.maxs[1] + offset[1];
        tv.maxs[2] = bv.maxs[2] + offset[2];
        const planeCount = Math.min(tv.planes.length, bv.planeN.length);
        for (let j = 0; j < planeCount; j++) {
          const p = tv.planes[j];
          const n = bv.planeN[j];
          p[0] = n[0];
          p[1] = n[1];
          p[2] = n[2];
          p[3] = bv.planeD[j] + n[0] * offset[0] + n[1] * offset[1] + n[2] * offset[2];
        }
        continue;
      }
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let xi = 0; xi < 2; xi++) {
        for (let yi = 0; yi < 2; yi++) {
          for (let zi = 0; zi < 2; zi++) {
            const r = worldQuatRotate(q, [
              (xi ? bv.maxs[0] : bv.mins[0]) - o[0],
              (yi ? bv.maxs[1] : bv.mins[1]) - o[1],
              (zi ? bv.maxs[2] : bv.mins[2]) - o[2],
            ]);
            const x = cx + r[0];
            const y = cy + r[1];
            const z = cz + r[2];
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (z < minZ) minZ = z;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            if (z > maxZ) maxZ = z;
          }
        }
      }
      tv.mins[0] = minX; tv.mins[1] = minY; tv.mins[2] = minZ;
      tv.maxs[0] = maxX; tv.maxs[1] = maxY; tv.maxs[2] = maxZ;
      const planeCount = Math.min(tv.planes.length, bv.planeN.length);
      for (let j = 0; j < planeCount; j++) {
        const n = bv.planeN[j];
        const rn = worldQuatRotate(q, n);
        const d0 = bv.planeD[j];
        const p = tv.planes[j];
        p[0] = rn[0];
        p[1] = rn[1];
        p[2] = rn[2];
        p[3] = d0
          - (n[0] * o[0] + n[1] * o[1] + n[2] * o[2])
          + (rn[0] * cx + rn[1] * cy + rn[2] * cz);
      }
    }
  }

  /** 玩家站在移动刷子上时记录平台速度，离地起跳瞬间叠加到玩家速度（Source baseVelocity 惯性）。 */
  private updatePlatformJumpInertia(
    pre: RawPlayerState,
    post: RawPlayerState,
    phys: GameplayPhysLike | null,
  ): void {
    const system = this.entitySystem;
    const onGround = post.onGround === true;
    if (onGround && system) {
      let matched: [number, number, number] | null = null;
      for (const [idx, vel] of this.brushVelocity) {
        if (!this.brushes.collides(idx)) continue;
        // 公转引起的水平速度由物理碰撞点给出，不能再额外叠加子实体原点的位移。
        const rotating = this.orbitMovedThisStep.has(idx);
        const ent = system.getEntity(idx);
        if (!ent || ent.markedForDeletion || ent.volumes.length === 0) continue;
        if (ent.classname.toLowerCase().startsWith('trigger')) continue;
        for (const v of ent.volumes) {
          if (Math.abs(post.posY - v.maxs[1]) <= 4
            && post.posX >= v.mins[0] - 18 && post.posX <= v.maxs[0] + 18
            && post.posZ >= v.mins[2] - 18 && post.posZ <= v.maxs[2] + 18) {
            matched = rotating ? [0, vel[1], 0] : vel;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) {
        this.standingPlatformVel = [matched[0], matched[1], matched[2]];
      } else {
        this.standingPlatformVel = [0, 0, 0];
      }
    } else if (!onGround && (this.wasOnGround || pre.onGround === true)) {
      const [vx, vy, vz] = this.standingPlatformVel;
      if (Math.hypot(vx, vz) > 1 || vy > 1) {
        this.writePlayerVelocity(phys, 'add_velocity', vx, Math.max(0, vy), vz);
      }
      this.standingPlatformVel = [0, 0, 0];
    } else if (!onGround) {
      this.standingPlatformVel = [0, 0, 0];
    }
    this.wasOnGround = onGround;
  }

  /** 启用时恢复显示，装饰刷体仍允许穿过。复用物理世界时必须在首次 tick 前同步。 */
  private applyBrushEnabled(entity: number, enabled: boolean, phys: GameplayPhysLike | null): void {
    this.brushes.enabled.set(entity, enabled);
    phys?.set_brush_solid?.(entity, this.brushes.collides(entity));
    this.options.onBrushVisibleChange?.(entity, this.brushes.visible(entity));
  }

  private removeBrushClone(entity: number): void {
    // 长寿命转轴会反复产生短寿命子体，及时移除反向引用，避免每拍遍历已销毁的实例。
    this.links.remove(entity);
    this.brushClones.delete(entity);
    this.brushes.remove(entity);
    this.brushOffset.delete(entity);
    this.brushVelocity.delete(entity);
    this.brushMovedThisStep.delete(entity);
    this.orbitMovedThisStep.delete(entity);
    this.brushRotation.delete(entity);
    this.brushRotationBase.delete(entity);
    this.teleportEnabled.delete(entity);
    this.options.getPhys()?.remove_brush_entity?.(entity);
    this.options.onBrushRemove?.(entity);
  }

  /** 把某实体的绝对位移同时落到逻辑坐标/体积、镜像、物理线与宿主渲染回调。 */
  private applyBrushOffset(entity: number, offset: [number, number, number], crush = false, poseApplied = false): boolean {
    const prev = this.brushOffset.get(entity);
    if (this.stepDt > 1e-6) {
      const dx = offset[0] - (prev ? prev[0] : 0);
      const dy = offset[1] - (prev ? prev[1] : 0);
      const dz = offset[2] - (prev ? prev[2] : 0);
      if (Math.abs(dx) > 1e-5 || Math.abs(dy) > 1e-5 || Math.abs(dz) > 1e-5) {
        const ivx = dx / this.stepDt;
        const ivy = dy / this.stepDt;
        const ivz = dz / this.stepDt;
        const old = this.brushVelocity.get(entity);
        this.brushVelocity.set(
          entity,
          old
            ? [old[0] * 0.55 + ivx * 0.45, old[1] * 0.55 + ivy * 0.45, old[2] * 0.55 + ivz * 0.45]
            : [ivx, ivy, ivz],
        );
        this.brushMovedThisStep.add(entity);
        if (poseApplied) this.orbitMovedThisStep.add(entity);
      }
    }
    this.brushOffset.set(entity, offset);
    const ent = this.entitySystem?.getEntity(entity);
    if (ent && !ent.isPlayer()) {
      const base = this.baseCoordsOf(ent);
      ent.origin[0] = base.origin[0] + offset[0];
      ent.origin[1] = base.origin[1] + offset[1];
      ent.origin[2] = base.origin[2] + offset[2];
      const count = Math.min(ent.volumes.length, base.volumes.length);
      if (ent.classname.startsWith('trigger')) {
        this.writeTriggerVolumes(ent, base, offset);
      } else {
        for (let i = 0; i < count; i++) {
          const bv = base.volumes[i];
          const tv = ent.volumes[i];
          tv.mins[0] = bv.mins[0] + offset[0];
          tv.mins[1] = bv.mins[1] + offset[1];
          tv.mins[2] = bv.mins[2] + offset[2];
          tv.maxs[0] = bv.maxs[0] + offset[0];
          tv.maxs[1] = bv.maxs[1] + offset[1];
          tv.maxs[2] = bv.maxs[2] + offset[2];
          const planeCount = Math.min(tv.planes.length, bv.planeD.length);
          for (let j = 0; j < planeCount; j++) {
            const p = tv.planes[j];
            p[3] = bv.planeD[j] + p[0] * offset[0] + p[1] * offset[1] + p[2] * offset[2];
          }
        }
      }
      if (count > 0 && ent.classname.startsWith('trigger')) {
        this.entitySystem?.markTouchEntityDynamic(entity);
      }
    }
    const phys = this.options.getPhys();
    let blocked = false;
    if (crush && phys?.move_crusher) blocked = phys.move_crusher(entity, ...offset);
    else if (!poseApplied) phys?.set_brush_offset?.(entity, offset[0], offset[1], offset[2]);
    this.options.onBrushOffsetChange?.(entity, offset);
    return blocked;
  }

  /** 同步运行期动态 `SetParent`（含 `!player` 神器绑定与具名父体跟随）及 `ClearParent`。 */
  private syncDynamicParents(st: RawPlayerState): void {
    const system = this.entitySystem;
    if (!system) return;
    for (const ent of system.entList.entities) {
      if (ent.isPlayer() || ent.markedForDeletion) continue;
      const rawParent = ent.getString('parentname', '').trim();
      if (!rawParent) {
        this.links.attach(ent.index);
        this.playerParentDelta.delete(ent);
        this.parentBindings.delete(ent);
        continue;
      }
      const lower = rawParent.toLowerCase();
      if (lower === '!player') {
        this.links.attach(ent.index);
        this.parentBindings.delete(ent);
        const isHeldWeapon = ent.classname.toLowerCase().startsWith('weapon_');
        const base = this.baseCoordsOf(ent);
        let nextOff: [number, number, number];
        if (isHeldWeapon) {
          const yawRad = (st.yaw ?? 0) * DEG2RAD;
          let info = this.heldWeaponBaseYaw.get(ent);
          if (!info) {
            let bestDistSq = 0;
            let bestRx = 0;
            let bestRz = 0;
            for (const childIdx of this.childrenByParent.get(ent.index) ?? []) {
              const childEnt = system.getEntity(childIdx);
              if (!childEnt || childEnt.isPlayer()) continue;
              const childBase = this.baseCoordsOf(childEnt).origin;
              const rx = childBase[0] - base.origin[0];
              const rz = childBase[2] - base.origin[2];
              const d2 = rx * rx + rz * rz;
              if (d2 > bestDistSq) {
                bestDistSq = d2;
                bestRx = rx;
                bestRz = rz;
              }
            }
            const hasChildOffset = bestDistSq >= 1;
            // 用子实体在 Hammer 中相对 weapon_* 的实际水平方向求初始 Three yaw，
            // 避免因 weapon_* 自身 angles 与子模型摆放朝向不一致导致 90°/180° 偏转。
            const baseYawRad = hasChildOffset
              ? Math.atan2(-bestRx, -bestRz)
              : (ent.angles[1] - 90) * DEG2RAD;
            info = { baseYawRad, hasChildOffset };
            this.heldWeaponBaseYaw.set(ent, info);
          }
          // 与 CS:S 一致：当子实体自身已有 Hammer 前方偏移时，把 weapon_* 锚定在玩家轴心 (posX, posZ)，
          // 这样整个神器围绕玩家视角轴心公转，而不会绕前方偏移点打转；若子实体与 weapon_* 水平重合，再补 28 HU 前推。
          const fwdDist = info.hasChildOffset ? 0 : 28;
          const fwdX = -Math.sin(yawRad) * fwdDist;
          const fwdZ = -Math.cos(yawRad) * fwdDist;
          nextOff = [
            st.posX + fwdX - base.origin[0],
            st.posY + 4 - base.origin[1],
            st.posZ + fwdZ - base.origin[2],
          ];
          const deltaYaw = yawRad - info.baseYawRad;
          const rotAngles = worldEulerRad(0, deltaYaw, 0);
          const prevOff = this.brushOffset.get(ent.index);
          const prevRot = this.brushRotation.get(ent.index);
          const offChanged = !prevOff || Math.abs(prevOff[0] - nextOff[0]) > 1e-3 || Math.abs(prevOff[1] - nextOff[1]) > 1e-3 || Math.abs(prevOff[2] - nextOff[2]) > 1e-3;
          const rotChanged = !prevRot || Math.abs(prevRot[1] - deltaYaw) > 1e-3;
          // 先落旋转再落位移，确保 propagateBrushMotion 用最新 yaw 计算子体公转偏移。
          if (rotChanged) {
            this.applyBrushRotation(ent.index, rotAngles);
          }
          if (offChanged || rotChanged) {
            this.applyBrushOffset(ent.index, nextOff);
            this.propagateBrushMotion(ent.index);
          }
          if (rotChanged) {
            this.propagateBrushMotion(ent.index, true);
          }
          continue;
        } else {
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
          nextOff = [
            st.posX + delta[0] - base.origin[0],
            st.posY + delta[1] - base.origin[1],
            st.posZ + delta[2] - base.origin[2],
          ];
        }
        const prev = this.brushOffset.get(ent.index);
        if (!prev || Math.abs(prev[0] - nextOff[0]) > 1e-3 || Math.abs(prev[1] - nextOff[1]) > 1e-3 || Math.abs(prev[2] - nextOff[2]) > 1e-3) {
          this.applyBrushOffset(ent.index, nextOff);
          this.propagateBrushMotion(ent.index);
        }
        continue;
      }
      this.playerParentDelta.delete(ent);
      const parentEnt = ent.moveParent();
      if (!parentEnt || parentEnt === ent || parentEnt.markedForDeletion) {
        this.links.attach(ent.index);
        this.parentBindings.delete(ent);
        continue;
      }
      const reattached = this.links.attach(ent.index, parentEnt.index);
      if (!this.links.owns(parentEnt.index, ent.index)) continue;
      let parentRot = this.brushRotation.get(parentEnt.index);
      let desiredOff: [number, number, number];
      if (reattached || this.parentBindings.has(ent) || (ent.getRaw('parentname') ?? '').trim().toLowerCase() !== lower) {
        let binding = this.parentBindings.get(ent);
        const angles = parentRot ?? worldEulerRad(0, 0, 0);
        if (binding?.parent !== parentEnt) {
          binding = new ParentBinding(parentEnt, ent, angles, this.brushRotation.get(ent.index) ?? worldEulerRad(0, 0, 0));
          this.parentBindings.set(ent, binding);
        }
        const pose = binding.resolve(ent, worldVec3(...this.baseCoordsOf(ent).origin), angles);
        parentRot = pose.angles;
        desiredOff = pose.offset;
      } else {
        this.parentBindings.delete(ent);
        if (!this.brushOffset.has(parentEnt.index) && !parentRot) continue;
        parentRot = this.attachedRotation(parentEnt, ent);
        desiredOff = this.attachedOffset(parentEnt, ent);
      }
      const prev = this.brushOffset.get(ent.index);
      const prevRot = this.brushRotation.get(ent.index);
      const moved = !prev || desiredOff.some((v, i) => Math.abs(v - prev[i]) > 1e-3);
      const rotated = !!parentRot && (!prevRot || parentRot.some((v, i) => Math.abs(v - prevRot[i]) > 1e-3));
      if (parentRot && rotated) this.setInheritedRotation(ent, parentRot);
      if (moved) this.applyBrushOffset(ent.index, desiredOff);
      if (moved || rotated) this.propagateBrushMotion(ent.index, rotated);
    }
  }

  /** 「动态旋转」来自 func_rotating / 旋转门，角度自 0 起算；模板克隆有基础旋转时先左乘该基底。 */
  private applyBrushRotation(entity: number, angles: WorldEulerRad): void {
    const ent = this.entitySystem?.getEntity(entity);
    if (ent) {
      const parent = ent.moveParent();
      const previousLocal = ent.get<WorldEulerRad>('localRotationRad');
      ent.set('localRotationRad', angles);
      if (parent) {
        const binding = this.parentBindings.get(ent);
        const rotation = binding?.parent === parent
          ? binding.resolve(ent, worldVec3(...this.baseCoordsOf(ent).origin), this.brushRotation.get(parent.index) ?? worldEulerRad(0, 0, 0)).angles
          : this.attachedRotation(parent, ent);
        this.setInheritedRotation(ent, rotation);
        return;
      }
      // 解除父级时冻结世界基底，后续自转只追加本地角的变化。
      if (ent.getBool('inheritedRotation')) {
        const last = this.brushRotation.get(entity);
        if (last) {
          const inverse = worldQuatConjugate(threeEulerToWorldQuat(previousLocal ?? [0, 0, 0]));
          ent.set('detachedBasis', worldQuatMultiply(threeEulerToWorldQuat(last), inverse));
        }
        ent.set('inheritedRotation', false);
      }
      const basis = ent.get<WorldQuat>('detachedBasis');
      if (basis) {
        this.setBrushRotationTotal(entity, worldQuatToThreeEuler(worldQuatMultiply(basis, threeEulerToWorldQuat(angles))));
        return;
      }
    }
    const base = this.brushRotationBase.get(entity);
    if (!base) {
      this.setBrushRotationTotal(entity, angles);
      return;
    }
    this.setBrushRotationTotal(entity, worldQuatToThreeEuler(
      worldQuatMultiply(threeEulerToWorldQuat(angles), threeEulerToWorldQuat(base)),
    ));
  }

  private setInheritedRotation(child: Entity, angles: WorldEulerRad, orbit?: BrushOrbit): void {
    child.set('inheritedRotation', true);
    this.setBrushRotationTotal(child.index, angles, orbit);
  }

  /** 同步绝对旋转到逻辑体积、物理刷体、传送入口和渲染镜像。 */
  private setBrushRotationTotal(entity: number, angles: WorldEulerRad, orbit?: BrushOrbit): void {
    if (this.stepDt > 0) this.rotatedThisStep = true;
    this.brushRotation.set(entity, angles);
    const ent = this.entitySystem?.getEntity(entity);
    if (ent && !ent.isPlayer()) {
      // angles 与命中体积在克隆时已经变换过，逻辑层只叠加实例化之后的增量。
      const base = ent.get<[number, number, number]>('templateRotationRad');
      const delta = base ? worldQuatToThreeEuler(worldQuatMultiply(
        threeEulerToWorldQuat(angles), worldQuatConjugate(threeEulerToWorldQuat(base)),
      )) : angles;
      const previous = ent.get<WorldEulerRad>('brushRotationRad');
      ent.set('brushRotationRad', delta);
      if (ent.classname.startsWith('trigger')) {
        const coords = this.baseCoordsOf(ent);
        this.writeTriggerVolumes(ent, coords, this.brushOffset.get(entity) ?? [0, 0, 0]);
        if (ent.classname.startsWith('trigger_teleport')) {
          this.options.getPhys()?.set_teleport_rotation?.(entity, ...coords.origin, delta[0], delta[1], delta[2]);
        }
      } else {
        const phys = this.options.getPhys();
        if (phys) {
          const st = this.stepPlayerState;
          // 当前世界原点已含平移。盒顶、盒底和水平半宽都需落在采样半径内。
          const radius = st && (ent.volumes.length || ent.getString('model').startsWith('*')) && !this.brushes.nonBlocking.has(entity)
            ? Math.hypot(st.posX - ent.origin[0], st.posY - ent.origin[1], st.posZ - ent.origin[2]) + Math.hypot(...DEFAULT_HULL_MAXS)
            : 0;
          moveRotatingBrush(phys, entity, worldVec3(...this.baseCoordsOf(ent).origin), previous, delta, radius, orbit);
        }
      }
    }
    this.options.onBrushRotationChange?.(entity, angles);
  }

  /** 以直接父体为枢轴，旋转出生相对位置与自身行程，再叠加父体的世界位移。 */
  private attachedOffset(parent: Entity, child: Entity): [number, number, number] {
    const offset = this.brushOffset.get(parent.index) ?? [0, 0, 0];
    const travel = child.get<[number, number, number]>('localTravel') ?? [0, 0, 0];
    const rotation = parent.get<WorldEulerRad>('brushRotationRad');
    if (!rotation) return [offset[0] + travel[0], offset[1] + travel[1], offset[2] + travel[2]];
    const a = this.baseCoordsOf(parent).origin;
    const b = this.baseCoordsOf(child).origin;
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const r = worldQuatRotate(threeEulerToWorldQuat(rotation), [dx + travel[0], dy + travel[1], dz + travel[2]]);
    return [offset[0] + r[0] - dx, offset[1] + r[1] - dy, offset[2] + r[2] - dz];
  }

  /** 固定父子关系中，父级只传递出生后的旋转增量，子级还要保留自身转动和模板基底。 */
  private attachedRotation(parent: Entity, child: Entity): WorldEulerRad {
    const inherited = parent.get<WorldEulerRad>('brushRotationRad');
    const local = child.get<[number, number, number]>('localRotationRad');
    const base = child.get<[number, number, number]>('templateRotationRad');
    if (!local && !base) return inherited ?? worldEulerRad(0, 0, 0);
    let q = threeEulerToWorldQuat(local ?? [0, 0, 0]);
    if (base) q = worldQuatMultiply(threeEulerToWorldQuat(base), q);
    if (inherited) q = worldQuatMultiply(threeEulerToWorldQuat(inherited), q);
    return worldQuatToThreeEuler(q);
  }

  private propagateBrushMotion(entity: number, rotate = false, crush = false): boolean {
    if (!this.entitySystem || !this.childrenByParent.has(entity)) return false;
    let blocked = false;
    const visited = new Set<number>([entity]);
    const stack = [entity];
    const driver = rotate && !crush && this.options.getPhys()?.move_brush_pose && this.entitySystem.getEntity(entity);
    const center = driver ? worldVec3(...driver.origin) : undefined;
    while (stack.length) {
      const parent = this.entitySystem.getEntity(stack.pop()!);
      if (!parent) continue;
      const angles = rotate && this.brushRotation.get(parent.index);
      for (const index of this.childrenByParent.get(parent.index) ?? []) {
        if (visited.has(index)) continue;
        visited.add(index);
        const child = this.entitySystem.getEntity(index);
        if (!child || child.isPlayer() || child.markedForDeletion) continue;
        if (child.moveParent() !== parent) continue;
        const binding = this.parentBindings.get(child);
        const pose = binding?.parent === parent
          ? binding.resolve(child, worldVec3(...this.baseCoordsOf(child).origin), this.brushRotation.get(parent.index) ?? worldEulerRad(0, 0, 0))
          : undefined;
        const offset = pose?.offset ?? this.attachedOffset(parent, child);
        const orbit = center && angles && !child.classname.startsWith('trigger') ? { center, offset } : undefined;
        if (angles) this.setInheritedRotation(child, pose?.angles ?? this.attachedRotation(parent, child), orbit);
        if (this.applyBrushOffset(index, offset, crush, !!orbit)) blocked = true;
        stack.push(index);
      }
    }
    return blocked;
  }

  /** 诊断用：某实体的直接 `parentname` 子实体下标（无则空数组）。 */
  entityChildren(entity: number): readonly number[] {
    return this.childrenByParent.get(entity) ?? [];
  }

  /** 诊断用：导出当前存活实体清单（供 debug F12 控制台查询）。 */
  inspectEntities(): Array<{
    index: number;
    classname: string;
    targetname: string;
    origin: [number, number, number];
    angles: [number, number, number];
    parent: string;
    model: string;
    disabled: boolean;
    picked?: boolean;
    solid?: boolean;
    offset?: [number, number, number];
    rotation?: [number, number, number];
    children: readonly number[];
  }> {
    const system = this.entitySystem;
    if (!system) return [];
    const out = [];
    for (const ent of system.entList.entities) {
      if (ent.markedForDeletion || ent.isPlayer()) continue;
      const isWeapon = (ent.classname ?? '').startsWith('weapon_');
      const solid = this.brushSolidOf(ent.index);
      out.push({
        index: ent.index,
        classname: ent.classname ?? '',
        targetname: ent.targetname ?? '',
        origin: [ent.origin[0], ent.origin[1], ent.origin[2]] as [number, number, number],
        angles: [ent.angles[0], ent.angles[1], ent.angles[2]] as [number, number, number],
        parent: ent.getString('parentname', ''),
        model: ent.model || ent.getRaw('model') || '',
        disabled: Boolean(ent.disabled),
        ...(isWeapon ? { picked: ent.getBool('picked', false) } : {}),
        ...(solid !== undefined ? { solid } : {}),
        ...(this.brushOffset.has(ent.index) ? { offset: this.brushOffset.get(ent.index) } : {}),
        ...(this.brushRotation.has(ent.index) ? { rotation: this.brushRotation.get(ent.index) } : {}),
        children: this.childrenByParent.get(ent.index) ?? [],
      });
    }
    return out;
  }

  /** 诊断用：导出当前地图全部 `point_template` 蓝图及成员清单（供 debug F12 控制台查询）。 */
  inspectTemplates() {
    return this.entitySystem?.inspectTemplates() ?? [];
  }

  /** 诊断用：查询所有指向或来自 `keyword` 的实体 I/O 输出连接（用于追踪神器/门/Boss 触发链）。 */
  inspectIO(keyword: string): Array<{
    idx: number;
    classname: string;
    name: string;
    output: string;
    value: string;
  }> {
    const system = this.entitySystem;
    if (!system) return [];
    const q = String(keyword ?? '').trim().toLowerCase();
    const out: Array<{ idx: number; classname: string; name: string; output: string; value: string }> = [];
    for (const ent of system.entList.entities) {
      if (ent.markedForDeletion || ent.isPlayer()) continue;
      const srcName = (ent.targetname ?? '').toLowerCase();
      const srcMatch = q.length > 0 && srcName.includes(q);
      for (const p of ent.props) {
        if (!/^On[A-Z0-9]/.test(p.key)) continue;
        if (!q || srcMatch || p.value.toLowerCase().includes(q)) {
          out.push({
            idx: ent.index,
            classname: ent.classname ?? '',
            name: ent.targetname ?? '',
            output: p.key,
            value: p.value,
          });
        }
      }
    }
    return out;
  }

  /** 丢弃当前手持的地图武器，把武器及其绑定的神器模型/按钮/特效一起落到玩家前方地面，冷却后可重新拾取。 */
  dropHeldWeapons(): number {
    const system = this.entitySystem;
    if (!system) return 0;
    const st = this.stepPlayerState ?? this.options.getPlayerState();
    const yawRad = (st.yaw ?? 0) * DEG2RAD;
    const dirX = -Math.sin(yawRad);
    const dirZ = -Math.cos(yawRad);
    const dropOrigin: [number, number, number] = [
      st.posX + dirX * 32,
      st.posY + 36,
      st.posZ + dirZ * 32,
    ];
    const dropped = dropHeldMapWeapons(system, dropOrigin);
    for (const ent of dropped) {
      const base = this.baseCoordsOf(ent);
      const dropOff: [number, number, number] = [
        dropOrigin[0] - base.origin[0],
        dropOrigin[1] - base.origin[1],
        dropOrigin[2] - base.origin[2],
      ];
      this.applyBrushOffset(ent.index, dropOff);
      this.propagateBrushMotion(ent.index);
      this.fallingWeapons.set(ent.index, {
        vel: [(st.velX ?? 0) * 0.4 + dirX * 180, Math.max(40, (st.velY ?? 0) * 0.3 + 90), (st.velZ ?? 0) * 0.4 + dirZ * 180],
      });
    }
    return dropped.length;
  }

  /** 推进丢弃枪械的抛物线重力与落地碰撞，直到平稳落到地面或被重新拾取。 */
  private stepFallingWeapons(dt: number): void {
    if (this.fallingWeapons.size === 0 || !(dt > 0)) return;
    const system = this.entitySystem;
    const phys = this.options.getPhys();
    if (!system || !phys?.debug_line_trace) {
      this.fallingWeapons.clear();
      return;
    }
    const step = Math.min(dt, 0.05);
    for (const [idx, body] of [...this.fallingWeapons.entries()]) {
      const ent = system.getEntity(idx);
      if (!ent || ent.markedForDeletion || ent.getBool('picked', false)) {
        this.fallingWeapons.delete(idx);
        continue;
      }
      body.vel[1] = Math.max(-1400, body.vel[1] - this.baseGravity * step);
      const ox = ent.origin[0];
      const oy = ent.origin[1];
      const oz = ent.origin[2];
      let nx = ox + body.vel[0] * step;
      let ny = oy + body.vel[1] * step;
      let nz = oz + body.vel[2] * step;
      const hMove = Math.hypot(nx - ox, nz - oz);
      if (hMove > 1e-4) {
        const wall = phys.debug_line_trace(ox, oy + 6, oz, nx, oy + 6, nz);
        if (wall && wall.length >= 1 && wall[0] < 1) {
          const frac = Math.max(0, wall[0] - 0.05);
          nx = ox + (nx - ox) * frac;
          nz = oz + (nz - oz) * frac;
          body.vel[0] *= -0.25;
          body.vel[2] *= -0.25;
        }
      }
      let landed = false;
      const rayTop = Math.max(oy + 24, ny + 24);
      const rayBottom = Math.min(oy, ny) - 8;
      const floor = phys.debug_line_trace(nx, rayTop, nz, nx, rayBottom, nz);
      if (floor && floor.length >= 1 && floor[0] < 1 && body.vel[1] <= 0) {
        const floorY = rayTop - floor[0] * (rayTop - rayBottom);
        if (ny <= floorY + 2) {
          ny = floorY + 2;
          body.vel[0] = 0;
          body.vel[1] = 0;
          body.vel[2] = 0;
          landed = true;
        }
      }
      const base = this.baseCoordsOf(ent);
      const nextOff: [number, number, number] = [nx - base.origin[0], ny - base.origin[1], nz - base.origin[2]];
      this.applyBrushOffset(idx, nextOff);
      this.propagateBrushMotion(idx);
      if (landed || ny < -32768) this.fallingWeapons.delete(idx);
    }
  }

  /** 列出当前在地上未拾取的 `weapon_*` 实体（供渲染层绘制三维世界枪模）。 */
  inspectWorldWeapons(): Array<{
    index: number;
    classname: string;
    targetname: string;
    origin: [number, number, number];
    angles: [number, number, number];
    isMapItem: boolean;
  }> {
    const system = this.entitySystem;
    if (!system) return [];
    const out = [];
    for (const ent of system.entList.entities) {
      if (ent.markedForDeletion || ent.disabled || ent.isPlayer()) continue;
      const cls = (ent.classname ?? '').toLowerCase();
      if (!cls.startsWith('weapon_')) continue;
      if (ent.getBool('picked', false)) continue;
      out.push({
        index: ent.index,
        classname: ent.classname,
        targetname: ent.targetname ?? '',
        origin: [ent.origin[0], ent.origin[1], ent.origin[2]] as [number, number, number],
        angles: [ent.angles[0], ent.angles[1], ent.angles[2]] as [number, number, number],
        isMapItem: Boolean(ent.targetname?.trim()),
      });
    }
    return out;
  }

  /** 诊断用：等价于 Source 的 `ent_fire <target> <input> [param]`，手动触发实体输入。 */
  fireEntityInput(target: string, inputName: string, param = ''): number {
    const system = this.entitySystem;
    if (!system) return 0;
    const player = system.getPlayer();
    const matches: Entity[] = [];
    for (
      let cur = system.entList.findEntityByName(null, target, player, player, null);
      cur;
      cur = system.entList.findEntityByName(cur, target, player, player, null)
    ) {
      matches.push(cur);
    }
    const value = param.length > 0 ? Variant.fromString(param) : Variant.void();
    for (const ent of matches) {
      ent.acceptInput(inputName, player, player, value, 0);
    }
    return matches.length;
  }

  /** 把实体层上报的速度副作用同时施加到物理线并转发给权威 Worker。 */
  private applyPlayerVelocity(velocity: [number, number, number], mode: 'add' | 'set'): void {
    const phys = this.options.getPhys();
    this.writePlayerVelocity(phys, mode === 'set' ? 'set_push_velocity' : 'add_velocity', ...velocity);
    this.options.onPlayerVelocity?.(velocity, mode);
  }

  /** 处理地图脚本下发的 `servercommand`（`logic_auto OnMapSpawn → point_servercommand`）。 */
  private applyServerCommand(command: string): void {
    const roundChanged = this.roundStateMachine.applyServerCommand(command);
    for (const line of command.split(/[;\n]/)) {
      const restartMatch = /^\s*mp_restartgame\s+(\d+(?:\.\d+)?)\s*$/i.exec(line);
      if (restartMatch) {
        const delay = Math.max(0, Number(restartMatch[1]));
        if (Number.isFinite(delay)) {
          this.pendingScheduledMapRestart = true;
          if (this.roundStateMachine.endRound(delay)) this.publishRoundState(true);
        }
        continue;
      }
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

  /** 表面传送带（`func_conveyor`）：支持平直与倾斜滑道，玩家处于其表面区间时沿 `movedir` 加速至 `speed`。 */
  private updateConveyors(dt: number, st: RawPlayerState, phys: GameplayPhysLike | null): void {
    if (!phys || this.conveyors.length === 0 || !(dt > 0)) return;
    const px0 = st.posX + DEFAULT_HULL_MINS[0];
    const px1 = st.posX + DEFAULT_HULL_MAXS[0];
    const pz0 = st.posZ + DEFAULT_HULL_MINS[2];
    const pz1 = st.posZ + DEFAULT_HULL_MAXS[2];
    for (const c of this.conveyors) {
      if (c.entity.markedForDeletion) continue;
      const vol = c.entity.volumes[0];
      const minX = vol ? vol.mins[0] : c.min[0];
      const minY = vol ? vol.mins[1] : c.min[1];
      const minZ = vol ? vol.mins[2] : c.min[2];
      const maxX = vol ? vol.maxs[0] : c.max[0];
      const maxY = vol ? vol.maxs[1] : c.max[1];
      const maxZ = vol ? vol.maxs[2] : c.max[2];
      if (st.posY < minY - 6 || st.posY > maxY + (st.onGround ? 8 : 14)) continue;
      if (px1 < minX || px0 > maxX || pz1 < minZ || pz0 > maxZ) continue;
      const dir = c.entity.get<[number, number, number]>('conveyorDir');
      const rawSpeed = c.entity.getNumber('speed', 0);
      if (!dir || rawSpeed === 0) continue;
      const pushDir: [number, number, number] = rawSpeed < 0 ? [-dir[0], -dir[1], -dir[2]] : dir;
      const targetSpeed = Math.abs(rawSpeed);
      const curProj = (st.velX ?? 0) * pushDir[0] + (st.velY ?? 0) * pushDir[1] + (st.velZ ?? 0) * pushDir[2];
      if (curProj < targetSpeed) {
        const delta = Math.min(targetSpeed - curProj, targetSpeed * Math.min(1, dt * 10));
        this.writePlayerVelocity(phys, 'add_velocity', pushDir[0] * delta, pushDir[1] * delta, pushDir[2] * delta);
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
