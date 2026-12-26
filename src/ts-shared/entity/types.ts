/** Source 实体系统 —— 叶层数据结构、引擎全局量、公共类型与宿主接口（零内部 import，确保实体层无环）。 */

export type Vec3 = [number, number, number];

export interface Color32 {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** `variant_t` 里 `FIELD_EHANDLE` 值的可携带部分（避免与 Entity 类循环依赖）。 */
export interface EntityRef {
  readonly targetname: string;
  readonly classname: string;
  /** 运行期实体下标；仅脚本上下文等需要按实例定位的引用携带。 */
  readonly index?: number;
}

/** `CGlobalEntityList` 的最小接口（`entitylist.cpp:482-623`）。 */
export interface IEntityList<E extends EntityRef = EntityRef> {
  findEntityByName(
    startEntity: E | null,
    name: string,
    searchingEntity: E | null,
    activator: E | null,
    caller: E | null,
  ): E | null;
  findEntityByClassname(startEntity: E | null, name: string): E | null;
  findFirstByName(name: string): E | null;
}

/** `CEventQueue` 的最小接口（`eventqueue.h:19-79`）。`value` 是调用点 clone 后透传的 `Variant`。 */
export interface IEventQueue {
  addEventByName(
    target: string,
    input: string,
    value: unknown,
    fireDelay: number,
    activator: EntityRef | null,
    caller: EntityRef | null,
    outputID?: number,
  ): void;
  addEventForEntityVoid(
    target: EntityRef,
    input: string,
    fireDelay: number,
    activator: EntityRef | null,
    caller: EntityRef | null,
    outputID?: number,
  ): void;
  cancelEvents(caller: EntityRef | null): void;
}

/** 引擎全局量。对应 SDK 里的 `g_EventQueue`、`gEntList`、`gpGlobals->curtime`、`UTIL_PlayerByIndex(1)`。 */
export interface RuntimeGlobals {
  eventQueue: IEventQueue | null;
  entList: IEntityList | null;
  /** `!player` / `!picker` 的解析结果；viewer 这类无玩家端可为 null。 */
  player: EntityRef | null;
  /** `gpGlobals->curtime`（秒）。由 `EntitySystem.frame` 推进。 */
  time: number;
  /** `STRING` → 实体；`variant_t::Convert(FIELD_EHANDLE)` 用。 */
  resolveEntityByName: ((name: string) => EntityRef | null) | null;
}

export const g_Runtime: RuntimeGlobals = {
  eventQueue: null,
  entList: null,
  player: null,
  time: 0,
  resolveEntityByName: null,
};

/** 测试/重置用：把全局量恢复成未装配状态。 */
export function resetRuntime(): void {
  g_Runtime.eventQueue = null;
  g_Runtime.entList = null;
  g_Runtime.player = null;
  g_Runtime.time = 0;
  g_Runtime.resolveEntityByName = null;
}

export type FieldType =
  | 'void'
  | 'float'
  | 'string'
  | 'vector'
  | 'position_vector'
  | 'integer'
  | 'boolean'
  | 'short'
  | 'character'
  | 'color32'
  | 'ehandle'
  | 'input';

/** `Variant` 的结构接口，供类型层引用而无需反向 import `variant.ts`。 */
export interface VariantLike {
  fieldType(): FieldType;
  bool(): boolean;
  int(): number;
  float(): number;
  stringID(): string | null;
  string(): string;
  vector3D(): Vec3;
  color32(): Color32;
  entity(): EntityRef | null;
  setVoid(): this;
  setBool(v: boolean): this;
  setString(v: string | null): this;
  setInt(v: number): this;
  setFloat(v: number): this;
  setEntity(v: EntityRef | null): this;
  setVector3D(v: Vec3): this;
  setPositionVector3D(v: Vec3): this;
  setColor32(r: number, g: number, b: number, a?: number): this;
  setFromField(ftype: FieldType, data: unknown): this;
  clone(): VariantLike;
  convert(newType: FieldType): boolean;
  toString(): string;
}

/** 引擎 `CBaseEntity` 的最小接口，供 I/O 层引用，不依赖具体类实现。 */
export interface EntityLike extends EntityRef {
  acceptInput(
    name: string,
    activator: EntityLike | null,
    caller: EntityLike | null,
    value: VariantLike,
    outputID: number,
  ): boolean;
}

/** `inputdata_t`：输入处理函数收到的上下文。 */
export interface InputData {
  /** 触发这条链路的原始实体（沿 I/O 链一路透传）。 */
  activator: EntityLike | null;
  /** 直接发出这条输入的实体（通常是上一个实体）。 */
  caller: EntityLike | null;
  /** 参数；`AcceptInput` 已按输入声明类型转换好。 */
  value: VariantLike;
  /** `CEventAction::m_iIDStamp`；`Use` 输入会把它当 USE_TYPE 用。 */
  outputID: number;
}

/** 玩家/世界在宿主侧的可读写状态（Y-up 世界坐标，与 `src/phys` 一致）。 */
export interface PlayerState {
  origin: Vec3;
  velocity: Vec3;
  /** 度：`[pitch, yaw, roll]`。 */
  angles: Vec3;
  /** 玩家碰撞盒相对 origin 的偏移。 */
  hullMins: Vec3;
  hullMaxs: Vec3;
  onGround: boolean;
  alive: boolean;
}

/** `point_worldtext` 运行期文本/样式快照；字段与实体键同名同义。 */
export interface WorldTextUpdate {
  message: string;
  textsize: number;
  textSpacingX: number;
  textSpacingY: number;
  orientation: number;
  font: number;
  rainbow: boolean;
  color: string;
}

/** `phys_thruster` 的运行期推力状态（`Activate`/`Deactivate`/`AddOutput force|angles` 归并后的有效值）。 */
export interface ThrusterState {
  active: boolean;
  force: number;
  angles: Vec3;
  /** Source `spawnflags`：决定线性力/扭矩、局部朝向与偏移。 */
  flags?: number;
}

/** `color_correction` 的输入动作。 */
export type ColorCorrectionAction = 'enable' | 'disable' | 'setweight';

/** `color_correction` 运行期变化：`weight` 仅 `setweight` 携带（新的 maxweight）。 */
export interface ColorCorrectionChange {
  entity: number;
  action: ColorCorrectionAction;
  weight?: number;
}

/** `env_tonemap_controller` 运行期曝光/泛光变化。 */
export interface TonemapChange {
  minExposure?: number | null;
  maxExposure?: number | null;
  bloomScale?: number | null;
  resetExposure?: boolean;
  resetBloom?: boolean;
}

/** 主动修改玩家位姿的指令，未指定时沿用触碰传送路径。 */
export type PlayerPoseCommand = 'origin' | 'angles' | 'pose';

/** 宿主必须提供的世界副作用。缺省方法表示「该端不实现这类表现」，实体逻辑照常走到调用点，只是没有可见效果（与 SDK 里 server-only 端的降级一致）。 */
export interface EntityHost {
  ownsTeleport?(entity: number, target: string): boolean;
  getPlayerState(): PlayerState;
  /** `CTriggerTeleport::Touch` 的 Teleport；`angles`/`velocity` 为 null 表示保留原值。 */
  teleportPlayer(origin: Vec3, angles: Vec3 | null, velocity: Vec3 | null, command?: PlayerPoseCommand): void;
  /** `ApplyAbsVelocityImpulse`（trigger_push 的 PUSH_ONCE 路径）。 */
  addPlayerVelocity(delta: Vec3): void;
  /** `SetBaseVelocity`（trigger_push 常规路径）；null = 清除 basevelocity。 */
  setPlayerBaseVelocity(value: Vec3 | null): void;
  /** `CTriggerHurt::HurtEntity`；负数为治疗。 */
  damagePlayer(amount: number, damageType: number): void;
  /** `UTIL_Remove(player)`（trigger_remove）。 */
  removePlayer?(): void;
  /** `game_text` / `CGameText::Display`。 */
  showGameText?(message: string, params: Record<string, string | number>): void;
  /** `env_fade` / `UTIL_ScreenFade`。 */
  fadeScreen?(color: Color32, duration: number, hold: number, flags: number): void;
  /** `point_servercommand` / `engine->ServerCommand`。 */
  runServerCommand?(command: string): void;
  /** `point_clientcommand` / `engine->ClientCommand`。 */
  runClientCommand?(command: string): void;
  /** VScript 执行钩子（`CBaseEntity::InputRunScript*` / `InputCallScriptFunction`）。 */
  evalScript?(
    code: string,
    context: {
      kind: 'code' | 'file' | 'function';
      entity: EntityRef;
      activator: EntityRef | null;
      caller: EntityRef | null;
    },
  ): void;
  /** `CBaseEntity::TerminateScriptScope`。 */
  terminateScriptScope?(entityIndex: number): void;
  /** `ambient_generic` 等声音实体的播放。 */
  playSound?(soundName: string, entityIndex: number): void;
  stopSound?(soundName: string, entityIndex: number): void;
  /** brush 实体的 Enable/Disable 视觉与碰撞开关。 */
  setBrushEnabled?(entityIndex: number, enabled: boolean): void;
  /** 运行期平移实体 brush 的几何/碰撞（`func_movelinear`、`func_door` 等移动 brush）。 */
  setBrushOffset?(entityIndex: number, offset: Vec3): void;
  /** 运行期旋转实体 brush 的渲染几何（`func_rotating` / `func_door_rotating`）。 */
  setBrushRotation?(entityIndex: number, angles: Vec3): void;
  /** 运行期克隆模板成员的 brush / prop 几何与碰撞体到新实体下标并平移 `offset`；
   * `rotation` 为相对模板的 three 欧拉 XYZ（弧度），绕源实体 origin 旋转。 */
  cloneBrushEntity?(srcEntityIndex: number, dstEntityIndex: number, offset: Vec3, rotation?: Vec3): void;
  /** 运行期移除动态克隆实体的 brush / prop 几何与碰撞体。 */
  removeBrushEntity?(entityIndex: number): void;
  /** `trigger_gravity` 改玩家重力倍数；不实现时该 trigger 只记录状态。 */
  setPlayerGravity?(value: number): void;
  /** `player_speedmod` 的 ModifySpeed 速率倍率与禁跳（`spawnflags & 4`）开关。 */
  setPlayerSpeedMod?(speed: number, suppressJump: boolean): void;
  /** `env_sprite` 的 ShowSprite / HideSprite / ToggleSprite（`Sprite.cpp:590-602`）。 */
  setSpriteVisible?(entityIndex: number, visible: boolean): void;
  /** `env_beam` 的 TurnOn / TurnOff / Toggle。 */
  setBeamVisible?(entityIndex: number, visible: boolean): void;
  /** `light_dynamic` 的 TurnOn / TurnOff / Toggle。 */
  setDynamicLightActive?(entityIndex: number, active: boolean): void;
  /** `light` / `light_spot` / `light_glspot` / `light_environment` 的多样式光照更新。 */
  setLightStyle?(style: number, pattern: string): void;
  /** `info_particle_system` 的 Start / Stop（`particle_system.cpp:117-118`）。 */
  setParticleActive?(entityIndex: number, active: boolean): void;
  /** `env_smoketrail` / `env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud` 的启停。 */
  setSmokeActive?(entityIndex: number, active: boolean): void;
  /** `prop_dynamic` 的 TurnOn / TurnOff（`props.cpp:1927-1930` 的 `EF_NODRAW`）。 */
  setPropVisible?(entityIndex: number, visible: boolean): void;
  /** `point_worldtext` 运行期文本或样式更新（`SetText` 输入、VScript `__KeyValueFromString` 等）。 */
  setWorldText?(entityIndex: number, update: WorldTextUpdate): void;
  /** `phys_thruster` 运行期有效推力变化；由宿主把它施加到所附着实体。 */
  setThruster?(entityIndex: number, state: ThrusterState): void;
  /** `color_correction` 的 Enable / Disable / SetWeight（`weight` 为 SetWeight 的新 maxweight）。 */
  setColorCorrection?(entityIndex: number, action: ColorCorrectionAction, weight?: number): void;
  /** `env_tonemap_controller` 的运行期曝光与泛光变更。 */
  setTonemap?(change: TonemapChange): void;
  /** `game_round_win` / `game_end` 触发回合结束，进入结束延时后重开下一回合。 */
  endRound?(delay?: number): void;
  /** 诊断日志（默认丢弃）。 */
  log?(message: string): void;
}

/** Rust `render_bundle::EntityBrushVolume` 的 JSON 形状。 */
export interface EntityBrushVolume {
  mins: Vec3;
  maxs: Vec3;
  /** `[nx, ny, nz, dist]`，法线朝外，内部 `dot(n,p) - dist <= 0`。 */
  planes: number[][];
}

/** Rust `render_bundle::EntityVolume` 的 JSON 形状。 */
export interface EntityVolume {
  index: number;
  model: string;
  origin: Vec3;
  brushes: EntityBrushVolume[];
}

/** `BspProcessor.export_entity_io` 的 JSON 形状。 */
export interface EntityIoPayload {
  /** entities lump 无损原文（保留大小写、重复键、ESC 分隔的 I/O 串）。 */
  entities_text: string;
  volumes: EntityVolume[];
  /** 地图 pakfile 内的 `.nut` VScript 原文（键为 pak 内路径）。 */
  scripts?: Record<string, string>;
}

/** `EntityEvent.detail` 的结构化镜像（可选）。 */
export interface EntityEventData {
  /** 实体下标（`entityIndex` 数组下标语义）。 */
  entity?: number;
  /** 克隆事件（`brush:clone`）的源模板实体下标。 */
  srcEntity?: number;
  /** 开关类事件的目标状态。 */
  on?: boolean;
  /** 向量类事件（位移 / 旋转 / 速度）的三个分量。 */
  x?: number;
  y?: number;
  z?: number;
  /** `brush:clone` 的刚体旋转（three 欧拉 XYZ，弧度）；缺省 = 无旋转。 */
  rotation?: number[];
  /** `vscript` 事件：接收脚本的实体是否为玩家及脚本文本。 */
  isPlayer?: boolean;
  code?: string;
  /** `vscript` 输入种类：RunScriptCode / RunScriptFile / CallScriptFunction。 */
  scriptKind?: 'code' | 'file' | 'function';
  /** `vscript` 事件的作用实体与调用上下文（含运行期实体下标，供脚本定位 self/activator/caller）。 */
  entityRef?: EntityRef;
  activator?: EntityRef | null;
  caller?: EntityRef | null;
  /** `color_correction` 事件的动作与 SetWeight 权重。 */
  action?: ColorCorrectionAction;
  weight?: number;
  /** `lightstyle` 事件的光照样式编号（32..63）与样式字符串。 */
  style?: number;
  pattern?: string;
}

/** 一个实体被宿主观测到的事件，用于 debug HUD / 回放 / 计时状态机。 */
export interface EntityEvent {
  kind: string;
  entityIndex: number;
  classname: string;
  targetname: string;
  activatorName?: string;
  detail?: string;
  time: number;
  /** `detail` 的结构化镜像：消费方优先用它，避免解析字符串。 */
  data?: EntityEventData;
}
