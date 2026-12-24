/** 顶层运行期：把 SDK 的「地图加载 → Spawn → Activate → 服务器帧」串成一条链。 */
import { Entity, TICK_NEVER_THINK, type CloneEntitySpec, type EntityRuntime } from './base-entity.js';
import { EventQueue, DEFAULT_MAX_EVENTS_PER_SERVICE } from './event-queue.js';
import { makeOutput } from './entity-io.js';
import { EntityList } from './entity-list.js';
import { g_Runtime, resetRuntime } from './types.js';
import { firstProp, parseEntityBlocks, stripHammerDuplicateSuffix, type KeyValuePair } from './map-data.js';
import { entityStartsNonSolid } from './start-solid.js';
import { Variant } from './variant.js';
import type {
  EntityBrushVolume,
  EntityEvent,
  EntityEventData,
  EntityHost,
  EntityIoPayload,
  EntityVolume,
  PlayerState,
  Vec3,
} from './types.js';
import { getClass, installEntityClasses, invokeEndTouch, invokeStartTouch, invokeTouch, resolveClassChain } from './classes/index.js';
import { globalStates, mapLoad, type MapLoadType } from './classes/logic.js';
import { ENV_ENTITY_MAKER_AUTOSPAWN, registryFor, type TemplateSummary } from './template-registry.js';
import { threeEulerToWorldQuat, worldQuatRotate } from '../coords.js';

const TOUCH_EPS = 1e-4;

/** touch broadphase 的均匀网格 cell 边长（HU）。 */
const TOUCH_GRID_CELL = 128;

/** 单个实体横跨 cell 数超过该值（超大 trigger）时不入网格，每帧直接视为可能接触。 */
const TOUCH_GRID_MAX_CELLS_PER_ENTITY = 4096;

/** `func_wall_toggle` 继承 `func_brush` 的 Enable/Disable/Toggle 语义，跨回合同样保留启停态。 */
function keepsRoundBrushState(entity: Entity): boolean {
  const classname = entity.classname.toLowerCase();
  return classname === 'func_brush' || classname === 'func_wall_toggle';
}

/** 归一化射线与 AABB 的最近正向交点距离（slab 法）；未命中或超出 `maxDist` 返回 null。 */
function rayAabbHit(origin: Vec3, dir: Vec3, mins: Vec3, maxs: Vec3, maxDist: number): number | null {
  let tmin = 0;
  let tmax = maxDist;
  for (let axis = 0; axis < 3; axis++) {
    const o = origin[axis];
    const d = dir[axis];
    if (Math.abs(d) < 1e-9) {
      // 平行于该轴：起点不在 slab 内则永不相交。
      if (o < mins[axis] || o > maxs[axis]) return null;
      continue;
    }
    let t1 = (mins[axis] - o) / d;
    let t2 = (maxs[axis] - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  return tmin;
}

export interface EntitySystemOptions {
  host: EntityHost;
  /** 未建模实体的 `On*` 键是否动态注册输出（默认 true，宿主扩展）。 */
  allowDynamicOutputs?: boolean;
  /** 每次 ServiceEvents 的事件上限（默认 100000；0 = 不限）。 */
  maxEventsPerService?: number;
  /** `logic_auto` 的地图加载类型（默认 newgame + multiplayer）。 */
  loadType?: MapLoadType;
  multiplayer?: boolean;
  roundRestart?: boolean;
  onEvent?: (event: EntityEvent) => void;
  /** 新实体（含模板/`point_template` 克隆）执行 `spawn()` 前的同步回调；用于在出生输出触发脚本输入前装载该实体的 VScript 作用域。 */
  onEntitySpawned?: (entity: Entity, system: EntitySystem) => void;
  /** 新实体执行 `spawn()` 之后、`activate()` 之前同步回调；用于在早期输出读到被 `spawn()` 重置的跨回合状态前恢复它。 */
  onEntitySpawnedPost?: (entity: Entity, system: EntitySystem) => void;
  log?: (message: string) => void;
}

export interface EntitySystemStats {
  entityCount: number;
  classCounts: Record<string, number>;
  outputConnections: number;
  volumeEntities: number;
  pendingEvents: number;
  dynamicOutputs: number;
  time: number;
}

/** AABB 相交（带容差）。 */
function aabbOverlap(
  aMin: Vec3, aMax: Vec3, bMin: Vec3, bMax: Vec3,
): boolean {
  return (
    aMin[0] <= bMax[0] + TOUCH_EPS && aMax[0] >= bMin[0] - TOUCH_EPS &&
    aMin[1] <= bMax[1] + TOUCH_EPS && aMax[1] >= bMin[1] - TOUCH_EPS &&
    aMin[2] <= bMax[2] + TOUCH_EPS && aMax[2] >= bMin[2] - TOUCH_EPS
  );
}

/** AABB 与 brush 凸包的分离轴测试（只测凸包各面法线这一组轴）。 */
export function brushIntersectsAabb(brush: EntityBrushVolume, mins: Vec3, maxs: Vec3): boolean {
  if (!aabbOverlap(mins, maxs, brush.mins, brush.maxs)) return false;
  for (const plane of brush.planes) {
    const nx = plane[0], ny = plane[1], nz = plane[2], d = plane[3] ?? 0;
    const px = nx >= 0 ? mins[0] : maxs[0];
    const py = ny >= 0 ? mins[1] : maxs[1];
    const pz = nz >= 0 ? mins[2] : maxs[2];
    if (nx * px + ny * py + nz * pz - d > TOUCH_EPS) return false;
  }
  return true;
}

/** 实体是否声明了 touch 生命周期（决定它是否进入每帧几何扫描）。 */
function hasTouchBehaviour(entity: Entity): boolean {
  return entity.classChain.some((c) => !!(c.touch || c.startTouch || c.endTouch));
}

/** 实体是否声明了 +use 交互（决定它是否进入 pickUseFromView 与高亮遍历）。 */
function hasUseBehaviour(entity: Entity): boolean {
  return entity.classChain.some((c) => typeof c.use === 'function');
}

/**
 * 玩家枪械能实际扣血的破坏物：Source `CBreakable::Spawn` / `CPhysBox::Spawn` 把
 * `health<=0` 或 `SF_BREAK_TRIGGER_ONLY(1)` 的实体设为 DAMAGE_NO / DAMAGE_EVENTS_ONLY，
 * 普通子弹不能减血。零血 physbox 在地图里常被拿来做门框、载具或脚本载体，必须排除，
 * 否则 25 点伤害走 RemoveHealth 会一枪把它们打碎。
 */
function isDamageableBreakable(entity: Entity): boolean {
  const cls = entity.classname;
  if (cls !== 'func_breakable' && cls !== 'func_physbox' && cls !== 'func_physbox_multiplayer') return false;
  if (entity.getNumber('health', 0) <= 0) return false;
  return !entity.hasSpawnFlags(1);
}

/** 地图实体运行期。零 `three` / 零 DOM 依赖，可直接在 Node 里跑地图 I/O 夹具。 */
/** 诊断事件缓冲上限。 `emit` 每个输入/副作用都会 push 一条，而 `events` 只在 `unload` 清空；长会话下会无限增长（观测模式下这些事件大多被丢弃），造成堆占用与 GC 抖动。 */
const MAX_DIAG_EVENTS = 1024;

export class EntitySystem implements EntityRuntime {
  readonly host: EntityHost;
  readonly allowDynamicOutputs: boolean;
  readonly eventQueue = new EventQueue();
  readonly entList = new EntityList();
  readonly events: EntityEvent[] = [];

  private readonly options: EntitySystemOptions;
  private loadType: MapLoadType;
  private multiplayer: boolean;
  private roundRestart: boolean;
  /** `EntityIoPayload.scripts` 的当前地图副本（归一化文件名由消费方匹配）。 */
  private mapScripts: Readonly<Record<string, string>> = {};
  private readonly deletion = new Set<Entity>();
  private playerEntity: Entity;
  private readonly botActors: Entity[] = [];
  private touchCandidates: Entity[] = [];
  private useCandidates: Entity[] = [];
  private readonly activeThinkers = new Set<Entity>();
  private readonly dueThinkers: Entity[] = [];
  private readonly entityByIndex = new Map<number, Entity>();
  private readonly _touchMins: Vec3 = [0, 0, 0];
  private readonly _touchMaxs: Vec3 = [0, 0, 0];
  private touchStamp = 0;
  // touch broadphase（静态均匀网格；候选顺序 = touchCandidates 下标 = 事件顺序）
  /** cell key → touchCandidates 下标列表。 */
  private touchGrid: Map<number, number[]> | null = null;
  private touchGridMinX = 0;
  private touchGridMinY = 0;
  private touchGridMinZ = 0;
  private touchGridNx = 0;
  private touchGridNy = 0;
  private touchGridNz = 0;
  /** 本帧「可能接触」的候选标记（值 = touchStamp），避免每帧清零。 */
  private touchMarks: Uint32Array | null = null;
  /** 横跨 cell 过多而退出网格的候选下标。 */
  private touchUnindexed: number[] = [];
  private dynamicOutputCount = 0;
  private staticEntityCount = 0;
  private nextDynamicIndex = 0;
  private readonly boundResolveByName = (name: string): Entity | null => this.entList.findFirstByName(name);
  private statsStructDirty = true;
  private cachedEntityCount = -1;
  private cachedDynOutputs = -1;
  private cachedClassCounts: Record<string, number> = {};
  private cachedOutputConnections = 0;
  private cachedVolumeEntities = 0;

  constructor(options: EntitySystemOptions) {
    installEntityClasses();
    this.options = options;
    this.host = options.host;
    this.allowDynamicOutputs = options.allowDynamicOutputs ?? true;
    this.loadType = options.loadType ?? 'newgame';
    this.multiplayer = options.multiplayer ?? true;
    this.roundRestart = options.roundRestart ?? false;
    // `player` 的空注册类由地图层提供；玩家生命与队伍是运行期伪实体的通用键值。
    // 在构造链缓存前就地补 keyfields，使 resetPlayerEntity 的默认值重建也覆盖它们。
    const playerClass = getClass('player');
    if (playerClass) {
      const keyfields = [...(playerClass.keyfields ?? [])];
      const names = new Set(keyfields.map((def) => def.name.toLowerCase()));
      if (!names.has('teamnum')) keyfields.push({ name: 'teamnum', type: 'int', defaultValue: 3 });
      if (!names.has('health')) keyfields.push({ name: 'health', type: 'int', defaultValue: 100 });
      playerClass.keyfields = keyfields;
    }
    this.bindGlobals();
    // SDK 里玩家是全局实体表的一员，但没有地图实体块；用 -1 作为伪序号。
    this.playerEntity = new Entity(-1, 'player', [], resolveClassChain('player'), this);
    this.entList.add(this.playerEntity);
    this.entityByIndex.set(this.playerEntity.index, this.playerEntity);
    g_Runtime.player = this.playerEntity;
  }

  /** 当前地图的脚本文件表（键为 pak 内相对路径，值为 UTF-8 源码）。 */
  get scripts(): Readonly<Record<string, string>> {
    return this.mapScripts;
  }

  /** 当前地图加载语义；回合重载前由宿主改回 roundRestart 等字段。 */
  get loadOptions(): { loadType: MapLoadType; multiplayer: boolean; roundRestart: boolean } {
    return { loadType: this.loadType, multiplayer: this.multiplayer, roundRestart: this.roundRestart };
  }

  setLoadOptions(next: { loadType?: MapLoadType; multiplayer?: boolean; roundRestart?: boolean }): void {
    if (next.loadType !== undefined) this.loadType = next.loadType;
    if (next.multiplayer !== undefined) this.multiplayer = next.multiplayer;
    if (next.roundRestart !== undefined) this.roundRestart = next.roundRestart;
    this.options.loadType = this.loadType;
    this.options.multiplayer = this.multiplayer;
    this.options.roundRestart = this.roundRestart;
  }

  onThinkChanged(entity: Entity, active: boolean): void {
    if (active) this.activeThinkers.add(entity);
    else this.activeThinkers.delete(entity);
  }

  suppressTemplateSource(entity: Entity): void {
    entity.clearThink();
    entity.clearContextThinks();
    this.eventQueue.cancelEvents(entity);
    for (const other of [...entity.touchLinks.keys()]) {
      entity.touchLinks.delete(other);
    }
    for (const alive of this.entList.entities) {
      alive.touchLinks.delete(entity);
    }
    entity.disabled = true;
    entity.triggerSolidFlag = false;
    this.entList.remove(entity);
    this.entityByIndex.delete(entity.index);
    if (this.touchCandidates.length > 0) {
      this.touchCandidates = this.touchCandidates.filter((e) => e !== entity);
    }
    if (this.useCandidates.length > 0) {
      this.useCandidates = this.useCandidates.filter((e) => e !== entity);
    }
    this.statsStructDirty = true;
  }

  spawnClonedEntities(specs: readonly CloneEntitySpec[]): Entity[] {
    if (specs.length === 0) return [];
    const created: Entity[] = [];
    let touchAdded = false;

    for (const spec of specs) {
      const dstIndex = this.nextDynamicIndex++;
      const fixedProps = fixupEntityProps(spec.props, spec.suffix, spec.memberNames);
      const chain = resolveClassChain(spec.classname, (m) => this.log(m));
      const entity = new Entity(dstIndex, spec.classname, fixedProps, chain, this);
      entity.volumes = spec.rotation
        ? transformVolumes(spec.volumes, spec.origin, spec.delta, spec.rotation)
        : translateVolumes(spec.volumes, spec.delta);
      entity.parseMapData(fixedProps);
      entity.origin = [
        spec.origin[0] + spec.delta[0],
        spec.origin[1] + spec.delta[1],
        spec.origin[2] + spec.delta[2],
      ];
      if (spec.rotation) entity.set('templateRotationRad', spec.rotation);
      if (spec.angles) {
        entity.angles = [spec.angles[0], spec.angles[1], spec.angles[2]];
        const formatted = spec.angles.map((n) => String(Number(n.toFixed(6)))).join(' ');
        for (const p of entity.props) {
          if (stripHammerDuplicateSuffix(p.key).toLowerCase() === 'angles') p.value = formatted;
        }
      }
      fixupEntityOutputs(entity, spec.suffix, spec.memberNames);
      this.entList.add(entity);
      this.entityByIndex.set(entity.index, entity);
      created.push(entity);
    }

    // Preserve Names 允许多列车同时保留相同的轨道名。实例内引用优先，外部 I/O 仍用全局名字。
    if (created.some(e => e.classname === 'func_tracktrain')) {
      const tracks = new Map<string, Entity>();
      for (const e of created) {
        if (e.classname === 'path_track' && e.targetname) tracks.set(e.targetname.toLowerCase(), e);
      }
      for (const e of created) {
        if (e.classname === 'func_tracktrain') e.set('instanceTracks', tracks);
      }
    }
    for (let i = 0; i < created.length; i++) {
      const spec = specs[i];
      if (spec.hasVisualOrPhys) {
        this.host.cloneBrushEntity?.(spec.srcIndex, created[i].index, spec.delta, spec.rotation);
      }
    }

    // 整个批次先建立脚本作用域，再开始执行任何实体的 spawn 输出；克隆体的出生脚本可能回查同批实体。
    for (const entity of created) this.options.onEntitySpawned?.(entity, this);
    for (const entity of created) {
      entity.spawn();
      this.options.onEntitySpawnedPost?.(entity, this);
    }
    for (const entity of created) entity.activate();

    for (let i = 0; i < created.length; i++) {
      const entity = created[i];
      const spec = specs[i];
      if (spec.hasVisualOrPhys) {
        const cls = entity.classname.toLowerCase();
        if (cls.startsWith('prop_dynamic') || cls.startsWith('prop_physics')) {
          if (entity.getBool('startdisabled', false)) {
            this.host.setPropVisible?.(entity.index, false);
          }
        } else if (
          !entity.getBool('brushOn', true) ||
          (!entity.getBool('doorMotionReady', false) &&
            !entity.getBool('brushRotationReady', false) &&
            entityStartsNonSolid(entity))
        ) {
          this.host.setBrushEnabled?.(entity.index, false);
        }
      }
      if (entity.volumes.length > 0 && hasTouchBehaviour(entity)) {
        this.touchCandidates.push(entity);
        touchAdded = true;
      }
      if (hasUseBehaviour(entity)) {
        this.useCandidates.push(entity);
      }
    }

    if (touchAdded) this.buildTouchIndex();
    this.statsStructDirty = true;
    this.emit({ kind: 'entity:clonedBatch', detail: String(created.length) });
    return created;
  }

  refreshEntityIndex(entity: Entity): void {
    this.entList.refresh(entity);
  }

  // EntityRuntime 实现
  now(): number {
    return g_Runtime.time;
  }
  getPlayer(): Entity | null {
    return this.playerEntity;
  }
  removeEntity(entity: Entity): void {
    this.deletion.add(entity);
  }
  log(message: string): void {
    if (/^dynamic output /.test(message)) this.dynamicOutputCount++;
    this.options.log?.(message);
  }
  emit(event: {
    kind: string;
    detail?: string;
    /** `detail` 的结构化镜像（热路径消费方优先读它，避免 50Hz 字符串解析）。 */
    data?: EntityEventData;
    activatorName?: string;
    entityIndex?: number;
    classname?: string;
    targetname?: string;
  }): void {
    const full: EntityEvent = {
      kind: event.kind,
      entityIndex: event.entityIndex ?? -1,
      classname: event.classname ?? '',
      targetname: event.targetname ?? '',
      activatorName: event.activatorName,
      detail: event.detail,
      time: g_Runtime.time,
      data: event.data,
    };
    this.events.push(full);
    // 摊还截断：攒到 2×上限再一次削回上限，单条摊还 O(1)，避免高频 emit 下每次搬移整个数组（O(n²)）；
    // 长度始终不超过 2×上限，仍保留最近 MAX_DIAG_EVENTS 条供诊断。
    if (this.events.length >= MAX_DIAG_EVENTS * 2) {
      this.events.splice(0, this.events.length - MAX_DIAG_EVENTS);
    }
    this.options.onEvent?.(full);
  }

  /** 把模块级全局量重新指向本系统。 */
  bindGlobals(): void {
    g_Runtime.eventQueue = this.eventQueue;
    g_Runtime.entList = this.entList;
    g_Runtime.player = this.playerEntity ?? null;
    g_Runtime.resolveEntityByName = this.boundResolveByName;
  }

  // 地图加载
  /** 解析无损实体原文 + brush 体积，按 SDK 顺序 Spawn → Activate。 `volumes[].index` 与 `parseEntityBlocks` 的块序号一一对应。 */
  load(payload: EntityIoPayload | string): void {
    this.bindGlobals();
    const data: EntityIoPayload = typeof payload === 'string'
      ? JSON.parse(payload) as EntityIoPayload
      : payload;

    // Source 跨回合持久化：回合重开时保留 globalStates、func_brush 启停态与 worldspawn 的 OnUser1..4 输出。
    const persistedGlobals = this.roundRestart ? new Map(globalStates) : null;
    const persistedBrushes = this.roundRestart ? new Map<number, boolean>() : null;
    const persistedWorldOutputs = this.roundRestart ? new Map<string, ReturnType<ReturnType<typeof makeOutput>['getActionList']>>() : null;
    if (persistedBrushes) {
      for (const entity of this.entList.entities) {
        if (keepsRoundBrushState(entity) && entity.index >= 0 && entity.index < this.staticEntityCount) {
          persistedBrushes.set(entity.index, entity.getBool('brushOn', !entity.disabled));
        }
      }
    }
    if (persistedWorldOutputs) {
      const world = this.entityByIndex.get(0);
      if (world && world.classname.toLowerCase() === 'worldspawn') {
        for (const key of ['onuser1', 'onuser2', 'onuser3', 'onuser4']) {
          const out = world.outputs.get(key);
          if (!out) continue;
          const remaining = out.getActionList().filter((c) => c.timesToFire !== 0);
          if (remaining.length > 0) persistedWorldOutputs.set(key, [...remaining]);
        }
      }
    }
    this.unload();
    if (persistedGlobals) {
      for (const [k, v] of persistedGlobals) globalStates.set(k, v);
    } else {
      globalStates.clear();
    }
    mapLoad.type = this.loadType;
    mapLoad.multiplayer = this.multiplayer;
    mapLoad.roundRestart = this.roundRestart;
    this.mapScripts = Object.fromEntries(
      Object.entries(data.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );

    const volumes = new Map<number, EntityVolume>();
    for (const v of data.volumes ?? []) volumes.set(v.index, v);

    const blocks = parseEntityBlocks(data.entities_text ?? '');
    this.staticEntityCount = blocks.length;
    this.nextDynamicIndex = blocks.length;
    for (let index = 0; index < blocks.length; index++) {
      const pairs = blocks[index];
      if (pairs.length === 0) continue;
      const classname = firstProp(pairs, 'classname') ?? '';
      const chain = resolveClassChain(classname, (m) => this.log(m));
      const entity = new Entity(index, classname, pairs, chain, this);
      const volume = volumes.get(index);
      if (volume) {
        entity.volumes = volume.brushes;
        // 没有 origin 键的 brush 实体用 Rust 算出的 model origin（已是 Y-up）。
        if (firstProp(pairs, 'origin') === undefined) entity.origin = [...volume.origin] as Vec3;
      }
      entity.parseMapData(pairs);
      this.entList.add(entity);
      this.entityByIndex.set(entity.index, entity);
    }

    // SDK：全部实体 Spawn 完，再全部 Activate（filter_multi 要在 Activate 里找齐子 filter）。
    const all = [...this.entList.entities];
    for (const entity of all) this.options.onEntitySpawned?.(entity, this);
    for (const entity of all) {
      entity.spawn();
      this.options.onEntitySpawnedPost?.(entity, this);
    }
    if (persistedBrushes && persistedBrushes.size > 0) {
      for (const [idx, enabled] of persistedBrushes) {
        const brush = this.entityByIndex.get(idx);
        if (!brush || !keepsRoundBrushState(brush)) continue;
        if (brush.getBool('brushOn', true) !== enabled) {
          brush.set('brushOn', enabled);
          brush.disabled = !enabled;
          this.host.setBrushEnabled?.(brush.index, enabled);
        }
      }
    }
    if (persistedWorldOutputs && persistedWorldOutputs.size > 0) {
      const world = this.entityByIndex.get(0);
      if (world && world.classname.toLowerCase() === 'worldspawn') {
        for (const [key, conns] of persistedWorldOutputs) {
          let out = world.outputs.get(key);
          if (!out) {
            out = makeOutput('event');
            world.outputs.set(key, out);
          }
          for (let i = conns.length - 1; i >= 0; i--) out.addEventAction(conns[i]);
        }
      }
    }
    for (const entity of all) entity.activate();

    // point_template 成员摘除与蓝图快照：必须在全部实体 Spawn + Activate 之后做。
    const registry = registryFor(this);
    registry.scan(all);
    // env_entity_maker 的 AUTOSPAWN：SDK 在 Activate 里生成第一份实例；被模板摘除的
    // maker 已不在 entList 中，只遍历仍在世界中的 maker。
    for (const entity of [...this.entList.entities]) {
      if (entity.disabled || entity.classname.toLowerCase() !== 'env_entity_maker') continue;
      if (!entity.hasSpawnFlags(ENV_ENTITY_MAKER_AUTOSPAWN)) continue;
      entity.acceptInput('ForceSpawn', null, null, Variant.void(), 0);
    }

    const active = this.entList.entities;
    this.touchCandidates = active.filter((e) => e.volumes.length > 0 && hasTouchBehaviour(e));
    this.useCandidates = active.filter((e) => hasUseBehaviour(e));
    this.touchStamp = 0;
    this.buildTouchIndex();
    this.statsStructDirty = true;
  }

  /** 卸载地图：保留玩家伪实体，其余状态全部复位。 */
  unload(): void {
    this.bindGlobals();
    // 先释放模板登记（成员引用不能跨图存活），再清实体表。
    registryFor(this).reset();
    for (const entity of this.entList.entities) entity.touchLinks.clear();
    this.entList.clear();
    this.entList.add(this.playerEntity);
    this.entityByIndex.clear();
    this.entityByIndex.set(this.playerEntity.index, this.playerEntity);
    this.resetPlayerEntity();
    this.deletion.clear();
    this.eventQueue.clear();
    this.activeThinkers.clear();
    this.dueThinkers.length = 0;
    this.botActors.length = 0;
    this.touchCandidates = [];
    this.useCandidates = [];
    this.touchStamp = 0;
    this.touchGrid = null;
    this.touchMarks = null;
    this.touchUnindexed = [];
    this.events.length = 0;
    this.dynamicOutputCount = 0;
    this.staticEntityCount = 0;
    this.nextDynamicIndex = 0;
    this.statsStructDirty = true;
    globalStates.clear();
    this.mapScripts = {};
    g_Runtime.time = 0;
  }

  /** 把玩家伪实体复位到构造后的空白状态。 */
  private resetPlayerEntity(): void {
    const player = this.playerEntity;
    player.targetname = '';
    player.hammerid = '';
    player.spawnflags = 0;
    player.origin = [0, 0, 0];
    player.angles = [0, 0, 0];
    player.model = '';
    player.props.length = 0;
    player.volumes = [];
    player.disabled = false;
    player.markedForDeletion = false;
    player.triggerSolidFlag = true;
    player.nextThink = TICK_NEVER_THINK;
    player.thinkFn = null;
    player.clearContextThinks();
    player.touchingEntities.length = 0;
    player.touchLinks.clear();
    player.touchStamp = 0;
    player.checkUntouch = false;
    // fields/outputs 在构造时按 classChain 的 keyfields/outputs 预建：清空后按同一规则
    // 重建，既恢复默认值，也丢掉地图动态写入的键与输出连接。
    player.fields.clear();
    player.outputs.clear();
    for (const cls of player.classChain) {
      for (const def of cls.outputs ?? []) {
        const name = def.name.toLowerCase();
        if (!player.outputs.has(name)) player.outputs.set(name, makeOutput(def.kind));
      }
      for (const def of cls.keyfields ?? []) {
        if (def.defaultValue !== undefined && !player.fields.has(def.name.toLowerCase())) {
          player.fields.set(def.name.toLowerCase(), def.defaultValue);
        }
      }
    }
    // 注册类缺失时也维持玩家生命/队伍默认键；已存在的动态值（如 AddOutput health）不被覆盖。
    if (!player.fields.has('teamnum')) player.fields.set('teamnum', 3);
    if (!player.fields.has('health')) player.fields.set('health', 100);
    // targetname 在这里被写回 ''：实体名字索引（entity-list.ts）要同步摘掉原名字，
    // 否则下一张图 `findFirstByName` 还能命中这个跨图残留的玩家伪实体。
    this.entList.refresh(player);
  }

  /** 释放全局量（测试 / 热重载）。 */
  dispose(): void {
    this.unload();
    resetRuntime();
  }

  // 服务器帧
  /** 推进一帧。`dt` 单位秒；所有延迟、think、timer 都以 `g_Runtime.time` 为基准。返回本帧 ServiceEvents 处理的事件数，便于宿主观测 I/O 活跃度。 */
  frame(dt: number, touchState?: PlayerState): number {
    this.bindGlobals();
    g_Runtime.time += Math.max(0, dt);
    const now = g_Runtime.time;

    this.cleanupDeleteList();
    // Physics_RunThinkFunctions：只扫描有待执行 think 的活跃集合并按实体序号快照执行，
    // 避免 1000Hz 下每步复制并遍历全图数千实体。
    if (this.activeThinkers.size > 0) {
      this.dueThinkers.length = 0;
      for (const entity of this.activeThinkers) {
        if (entity.hasDueThink(now)) {
          this.dueThinkers.push(entity);
        }
      }
      if (this.dueThinkers.length > 0) {
        if (this.dueThinkers.length > 1) {
          this.dueThinkers.sort((a, b) => a.index - b.index);
        }
        const due = this.dueThinkers.slice();
        this.dueThinkers.length = 0;
        for (let i = 0; i < due.length; i++) {
          due[i].serviceThink(now);
        }
      }
    }
    this.serviceTouch(touchState);
    const processed = this.eventQueue.serviceEvents(now, this.options.maxEventsPerService ?? DEFAULT_MAX_EVENTS_PER_SERVICE);
    this.cleanupDeleteList();
    return processed;
  }

  /** 不推进时间，只把当前到期事件跑完（加载后立刻冲一次 logic_auto 之外的链）。 */
  serviceEventsNow(): number {
    this.bindGlobals();
    return this.eventQueue.serviceEvents(g_Runtime.time, this.options.maxEventsPerService ?? DEFAULT_MAX_EVENTS_PER_SERVICE);
  }

  /** 重建 touch broadphase 网格：把每个候选所有 brush 的 AABB 并集（外扩 `TOUCH_EPS`，与 `aabbOverlap` 容差对齐）落进静态均匀网格。 */
  private buildTouchIndex(): void {
    this.touchGrid = null;
    this.touchMarks = null;
    this.touchUnindexed = [];
    const candidates = this.touchCandidates;
    const count = candidates.length;
    if (count === 0) return;
    const boxes = new Float64Array(count * 6);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let indexed = 0;
    for (let order = 0; order < count; order++) {
      const volumes = candidates[order].volumes;
      if (volumes.length === 0) continue;
      let bx0 = Infinity;
      let by0 = Infinity;
      let bz0 = Infinity;
      let bx1 = -Infinity;
      let by1 = -Infinity;
      let bz1 = -Infinity;
      for (const brush of volumes) {
        if (brush.mins[0] < bx0) bx0 = brush.mins[0];
        if (brush.mins[1] < by0) by0 = brush.mins[1];
        if (brush.mins[2] < bz0) bz0 = brush.mins[2];
        if (brush.maxs[0] > bx1) bx1 = brush.maxs[0];
        if (brush.maxs[1] > by1) by1 = brush.maxs[1];
        if (brush.maxs[2] > bz1) bz1 = brush.maxs[2];
      }
      if (!(bx0 <= bx1)) continue;
      const base = order * 6;
      // AABB 外扩 TOUCH_EPS：aabbOverlap 允许 1e-4 的贴边穿透，索引盒必须覆盖这一点。
      boxes[base] = bx0 - TOUCH_EPS;
      boxes[base + 1] = by0 - TOUCH_EPS;
      boxes[base + 2] = bz0 - TOUCH_EPS;
      boxes[base + 3] = bx1 + TOUCH_EPS;
      boxes[base + 4] = by1 + TOUCH_EPS;
      boxes[base + 5] = bz1 + TOUCH_EPS;
      if (boxes[base] < minX) minX = boxes[base];
      if (boxes[base + 1] < minY) minY = boxes[base + 1];
      if (boxes[base + 2] < minZ) minZ = boxes[base + 2];
      if (boxes[base + 3] > maxX) maxX = boxes[base + 3];
      if (boxes[base + 4] > maxY) maxY = boxes[base + 4];
      if (boxes[base + 5] > maxZ) maxZ = boxes[base + 5];
      indexed++;
    }
    if (indexed === 0) return;
    const cell = TOUCH_GRID_CELL;
    const nx = Math.floor((maxX - minX) / cell) + 1;
    const ny = Math.floor((maxY - minY) / cell) + 1;
    const nz = Math.floor((maxZ - minZ) / cell) + 1;
    this.touchGridMinX = minX;
    this.touchGridMinY = minY;
    this.touchGridMinZ = minZ;
    this.touchGridNx = nx;
    this.touchGridNy = ny;
    this.touchGridNz = nz;
    const grid = new Map<number, number[]>();
    for (let order = 0; order < count; order++) {
      const cand = candidates[order];
      if (cand.volumes.length === 0) continue;
      // 带 parentname 的动态触发器（如 Boss 伤害区、移动激光、旋转机关）会离开出生格，直接常驻 unindexed 避免漏检。
      if (cand.getString('parentname', '').trim().length > 0) {
        this.touchUnindexed.push(order);
        continue;
      }
      const base = order * 6;
      if (boxes[base] === Infinity) continue;
      const cx0 = Math.floor((boxes[base] - minX) / cell);
      const cy0 = Math.floor((boxes[base + 1] - minY) / cell);
      const cz0 = Math.floor((boxes[base + 2] - minZ) / cell);
      const cx1 = Math.floor((boxes[base + 3] - minX) / cell);
      const cy1 = Math.floor((boxes[base + 4] - minY) / cell);
      const cz1 = Math.floor((boxes[base + 5] - minZ) / cell);
      const cellCount = (cx1 - cx0 + 1) * (cy1 - cy0 + 1) * (cz1 - cz0 + 1);
      if (cellCount > TOUCH_GRID_MAX_CELLS_PER_ENTITY) {
        this.touchUnindexed.push(order);
        continue;
      }
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          for (let cz = cz0; cz <= cz1; cz++) {
            const key = (cx * ny + cy) * nz + cz;
            let bucket = grid.get(key);
            if (!bucket) {
              bucket = [];
              grid.set(key, bucket);
            }
            bucket.push(order);
          }
        }
      }
    }
    this.touchGrid = grid;
    this.touchMarks = new Uint32Array(count);
  }

  /** 把本帧玩家 AABB 覆盖到的候选（保守超集）打上 touchStamp 标记。 */
  private markTouchCandidates(mins: Vec3, maxs: Vec3): void {
    const marks = this.touchMarks;
    if (!marks) return;
    const stamp = this.touchStamp;
    for (const order of this.touchUnindexed) marks[order] = stamp;
    const grid = this.touchGrid;
    if (!grid) return;
    const cell = TOUCH_GRID_CELL;
    const nx = this.touchGridNx;
    const ny = this.touchGridNy;
    const nz = this.touchGridNz;
    let x0 = Math.floor((mins[0] - this.touchGridMinX) / cell);
    let y0 = Math.floor((mins[1] - this.touchGridMinY) / cell);
    let z0 = Math.floor((mins[2] - this.touchGridMinZ) / cell);
    let x1 = Math.floor((maxs[0] - this.touchGridMinX) / cell);
    let y1 = Math.floor((maxs[1] - this.touchGridMinY) / cell);
    let z1 = Math.floor((maxs[2] - this.touchGridMinZ) / cell);
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (z0 < 0) z0 = 0;
    if (x1 > nx - 1) x1 = nx - 1;
    if (y1 > ny - 1) y1 = ny - 1;
    if (z1 > nz - 1) z1 = nz - 1;
    if (x0 > x1 || y0 > y1 || z0 > z1) return;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        for (let cz = z0; cz <= z1; cz++) {
          const bucket = grid.get((cx * ny + cy) * nz + cz);
          if (!bucket) continue;
          for (const order of bucket) marks[order] = stamp;
        }
      }
    }
  }

  private cleanupDeleteList(): void {
    if (this.deletion.size === 0) return;
    const doomed = this.deletion;
    // 删除前补发 EndTouch（SDK 在 UTIL_Remove 的 touchlink 清理里做）。
    for (const entity of doomed) {
      for (const other of [...entity.touchLinks.keys()]) {
        invokeEndTouch(entity, other);
        entity.touchLinks.delete(other);
      }
    }
    // 单次遍历摘 link：避免每个被删实体各扫一遍 `entList.entities`（O(N×D)）。
    for (const alive of this.entList.entities) {
      if (alive.touchLinks.size === 0) continue;
      for (const entity of doomed) alive.touchLinks.delete(entity);
    }
    for (const entity of doomed) {
      this.activeThinkers.delete(entity);
      this.entityByIndex.delete(entity.index);
      if (entity.index >= this.staticEntityCount) {
        this.host.removeBrushEntity?.(entity.index);
      } else {
        const cls = entity.classname.toLowerCase();
        if (
          entity.volumes.length > 0
          && !entity.classChain.some((c) => c.name === 'trigger')
        ) {
          // 静态 brush 没有可移除的克隆组；只摘逻辑会让母版继续挡路，必须同时关闭碰撞与显隐。
          this.host.setBrushEnabled?.(entity.index, false);
        } else if (cls.startsWith('prop_dynamic') || cls.startsWith('prop_physics')) {
          // Kill 同步移除实体所属的 PHY 凸体，普通 TurnOff 仍只隐藏模型。
          if (cls.startsWith('prop_dynamic') && entity.getRaw('solid')?.trim() === '6') {
            this.host.setBrushEnabled?.(entity.index, false);
          }
          this.host.setPropVisible?.(entity.index, false);
        } else if (cls.startsWith('env_sprite')) {
          this.host.setSpriteVisible?.(entity.index, false);
        } else if (cls === 'info_particle_system') {
          this.host.setParticleActive?.(entity.index, false);
        } else if (cls === 'env_beam' || cls === 'env_laser') {
          this.host.setBeamVisible?.(entity.index, false);
        } else if (cls === 'light_dynamic') {
          this.host.setDynamicLightActive?.(entity.index, false);
        } else if (
          cls === 'env_smoketrail' || cls === 'env_smokestack' || cls === 'env_steam'
          || cls === 'func_smokevolume' || cls === 'func_dustcloud'
        ) {
          this.host.setSmokeActive?.(entity.index, false);
        }
      }
    }
    // 批量删链表：一次重建代替 D 次 `splice` 搬移；名字索引同步摘除。
    this.entList.removeMany(doomed);
    if (this.touchCandidates.length > 0) {
      this.touchCandidates = this.touchCandidates.filter((e) => !doomed.has(e));
    }
    if (this.useCandidates.length > 0) {
      this.useCandidates = this.useCandidates.filter((e) => !doomed.has(e));
    }
    this.deletion.clear();
    this.statsStructDirty = true;
    // 候选集变了：网格里的下标失效，重建（含 marks 数组）。
    this.buildTouchIndex();
  }

  /** 注册一个轻量测试人物实体（如 debug T 人物），使其参与 trigger_* 与 filter_activator_team 判定。 */
  addBotActor(team: number, origin: Vec3, health = 100, targetname = ''): Entity {
    const idx = this.nextDynamicIndex++;
    const chain = resolveClassChain('player', (m) => this.log(m));
    const actor = new Entity(idx, 'player', [], chain, this);
    actor.targetname = targetname;
    actor.origin = [origin[0], origin[1], origin[2]];
    actor.set('teamnum', team);
    actor.set('health', health);
    this.entList.add(actor);
    this.entityByIndex.set(actor.index, actor);
    this.botActors.push(actor);
    this.statsStructDirty = true;
    return actor;
  }

  /** 把运行期发生位移的 trigger（如动态 SetParent / Boss 推进器带动的伤害区）纳入常驻检测，防止离开静态网格后失效。 */
  markTouchEntityDynamic(entityIndex: number): void {
    if (!this.touchGrid) return;
    const order = this.touchCandidates.findIndex((e) => e.index === entityIndex);
    if (order < 0) return;
    if (!this.touchUnindexed.includes(order)) this.touchUnindexed.push(order);
  }

  setBotActorHealth(entityIndex: number, health: number): void {
    const actor = this.entityByIndex.get(entityIndex);
    if (!actor || actor === this.playerEntity) return;
    actor.set('health', Math.max(0, health));
  }

  setBotActorOrigin(entityIndex: number, origin: Vec3): void {
    const actor = this.entityByIndex.get(entityIndex);
    if (!actor || actor === this.playerEntity) return;
    actor.origin[0] = origin[0];
    actor.origin[1] = origin[1];
    actor.origin[2] = origin[2];
  }

  getBotActorHealth(entityIndex: number): number | null {
    const actor = this.entityByIndex.get(entityIndex);
    if (!actor || actor === this.playerEntity) return null;
    return actor.getNumber('health', 0);
  }

  getBotActorState(entityIndex: number): { health: number; origin: [number, number, number] } | null {
    const actor = this.entityByIndex.get(entityIndex);
    if (!actor || actor === this.playerEntity) return null;
    return {
      health: actor.getNumber('health', 0),
      origin: [actor.origin[0], actor.origin[1], actor.origin[2]],
    };
  }

  clearBotActors(): number {
    const count = this.botActors.length;
    if (count === 0) return 0;
    for (const actor of this.botActors) {
      for (const candidate of this.touchCandidates) {
        if (candidate.touchLinks.delete(actor)) invokeEndTouch(candidate, actor);
      }
      actor.markedForDeletion = true;
      this.entityByIndex.delete(actor.index);
      this.entList.remove(actor);
    }
    this.botActors.length = 0;
    this.statsStructDirty = true;
    return count;
  }

  private servicePhysicsTouches(): void {
    // 无接收物理实体的触发器时直接早退，零额外开销。
    let hasPhysicsTrigger = false;
    for (const c of this.touchCandidates) {
      if (!c.markedForDeletion && !c.disabled && c.triggerSolidFlag && (c.spawnflags & (0x08 | 0x40)) !== 0) {
        hasPhysicsTrigger = true;
        break;
      }
    }
    if (!hasPhysicsTrigger) return;
    for (const e of this.entList.entities) {
      if (e.markedForDeletion || !e.getBool('movetypePhysics', false) || e.volumes.length === 0) continue;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (const v of e.volumes) {
        if (v.mins[0] < minX) minX = v.mins[0];
        if (v.mins[1] < minY) minY = v.mins[1];
        if (v.mins[2] < minZ) minZ = v.mins[2];
        if (v.maxs[0] > maxX) maxX = v.maxs[0];
        if (v.maxs[1] > maxY) maxY = v.maxs[1];
        if (v.maxs[2] > maxZ) maxZ = v.maxs[2];
      }
      this.serviceActorTouch(e, true, [minX, minY, minZ], [maxX, maxY, maxZ]);
    }
  }

  private serviceActorTouch(actor: Entity, alive: boolean, mins: Vec3, maxs: Vec3): void {
    this.touchStamp++;
    this.markTouchCandidates(mins, maxs);
    const marks = this.touchMarks;
    const stamp = this.touchStamp;
    for (let order = 0; order < this.touchCandidates.length; order++) {
      const entity = this.touchCandidates[order];
      if (entity.markedForDeletion) continue;
      const link = entity.touchLinks.get(actor);
      if (marks !== null && marks[order] !== stamp && !link) continue;
      const solid = entity.triggerSolidFlag && !entity.disabled;
      let touching = false;
      if (solid && alive) {
        for (const brush of entity.volumes) {
          if (brushIntersectsAabb(brush, mins, maxs)) { touching = true; break; }
        }
      }
      if (touching) {
        if (!link) {
          entity.touchLinks.set(actor, { stamp: this.touchStamp, startTouch: true });
          invokeStartTouch(entity, actor);
        } else {
          link.stamp = this.touchStamp;
          link.startTouch = false;
        }
        invokeTouch(entity, actor);
      } else if (link) {
        entity.touchLinks.delete(actor);
        invokeEndTouch(entity, actor);
      }
    }
  }

  /** `PhysicsTouchTriggers` 的宿主等价物：用 touchStamp 帧心跳维护 touchlink。 */
  private serviceTouch(touchState?: PlayerState): void {
    const state = touchState ?? this.host.getPlayerState();
    this.playerEntity.origin[0] = state.origin[0];
    this.playerEntity.origin[1] = state.origin[1];
    this.playerEntity.origin[2] = state.origin[2];
    const mins = this._touchMins;
    mins[0] = state.origin[0] + state.hullMins[0];
    mins[1] = state.origin[1] + state.hullMins[1];
    mins[2] = state.origin[2] + state.hullMins[2];
    const maxs = this._touchMaxs;
    maxs[0] = state.origin[0] + state.hullMaxs[0];
    maxs[1] = state.origin[1] + state.hullMaxs[1];
    maxs[2] = state.origin[2] + state.hullMaxs[2];
    this.serviceActorTouch(this.playerEntity, state.alive, mins, maxs);
    if (this.botActors.length > 0) {
      for (const actor of this.botActors) {
        if (actor.markedForDeletion) continue;
        const bMins: Vec3 = [actor.origin[0] - 16, actor.origin[1], actor.origin[2] - 16];
        const bMaxs: Vec3 = [actor.origin[0] + 16, actor.origin[1] + 72, actor.origin[2] + 16];
        this.serviceActorTouch(actor, actor.isAlive(), bMins, bMaxs);
      }
    }
    this.servicePhysicsTouches();
    // 接触判定使用 tick 前 AABB；随后同帧事件与脚本读玩家 origin 时必须看到 post-tick 状态。
    if (touchState !== undefined) {
      const post = this.host.getPlayerState();
      for (let axis = 0; axis < 3; axis++) {
        this.playerEntity.origin[axis] = post.origin[axis];
        mins[axis] = post.origin[axis] + post.hullMins[axis];
        maxs[axis] = post.origin[axis] + post.hullMaxs[axis];
      }
    }
  }

  // 宿主注入入口
  /** 按名字把一个输入投递到事件队列（与地图输出走同一条 ServiceEvents 路径）。 */
  queueInput(
    targetName: string,
    inputName: string,
    value: Variant = Variant.void(),
    activator: Entity | null = null,
    caller: Entity | null = null,
    delay = 0,
  ): void {
    this.bindGlobals();
    this.eventQueue.addEventByName(targetName, inputName, value, delay, activator, caller);
  }

  /** 立即对全部同名匹配派发输入（跳过事件队列，供宿主 UI / 调试注入）。 */
  acceptInputOn(
    targetName: string,
    inputName: string,
    value: Variant = Variant.void(),
    activator: Entity | null = null,
    caller: Entity | null = null,
  ): number {
    this.bindGlobals();
    let count = 0;
    let cur: Entity | null = null;
    for (;;) {
      cur = this.entList.findEntityByName(cur, targetName, null, activator, caller);
      if (!cur) break;
      cur.acceptInput(inputName, activator, caller, value.clone(), 0);
      count++;
    }
    return count;
  }

  /** 玩家 `+use` 的选靶部分：从视线（眼睛位置 + 方向）选最近的可交互实体，不触发。 */
  /** 所有实现了 `+use` 的实体子集（预建索引，供 pickUseFromView / debug 可视化只读遍历）。 */
  get useEntities(): readonly Entity[] {
    return this.useCandidates;
  }

  pickUseFromView(eye: Vec3, dir: Vec3, reach = 80): Entity | null {
    this.bindGlobals();
    if (this.useCandidates.length === 0) return null;
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (!Number.isFinite(len) || len < 1e-6) return null;
    const d: Vec3 = [dir[0] / len, dir[1] / len, dir[2] / len];
    let best: Entity | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.useCandidates.length; i++) {
      const entity = this.useCandidates[i];
      if (entity === this.playerEntity || entity.disabled || entity.volumes.length === 0) continue;
      for (let j = 0; j < entity.volumes.length; j++) {
        const brush = entity.volumes[j];
        const hit = rayAabbHit(eye, d, brush.mins, brush.maxs, reach);
        if (hit !== null && hit < bestDist) {
          bestDist = hit;
          best = entity;
        }
      }
    }
    return best;
  }

  /** 玩家 `+use`：从视线（眼睛位置 + 方向）选最近的可交互实体并调 `CBaseEntity::Use`。 */
  useFromView(eye: Vec3, dir: Vec3, reach = 80): number {
    const best = this.pickUseFromView(eye, dir, reach);
    if (!best) return 0;
    this.useEntity(best);
    return 1;
  }

  /** 按实体对象触发 `CBaseEntity::Use`（F 键选靶后由宿主调用）。 */
  useEntity(entity: Entity): void {
    this.bindGlobals();
    entity.use(this.playerEntity, this.playerEntity, 0);
  }

  /** 射击射线与调试线框共用同一套受击资格判定。 */
  isDamageTarget(entity: Entity): boolean {
    if (entity === this.playerEntity || entity.markedForDeletion || entity.disabled) return false;
    if (!entity.volumes.length || entity.getBool('broken', false)) return false;
    return isDamageableBreakable(entity) || (entity.classname === 'func_button' && entity.hasSpawnFlags(512));
  }

  pickDamageableFromView(eye: Vec3, dir: Vec3, reach = 4096): Entity | null {
    this.bindGlobals();
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (!Number.isFinite(len) || len < 1e-6) return null;
    const d: Vec3 = [dir[0] / len, dir[1] / len, dir[2] / len];
    let best: Entity | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const entity of this.entList.entities) {
      if (!this.isDamageTarget(entity)) continue;
      const yaw = entity.getNumber('visualYawRad', 0);
      let rayEye = eye;
      let rayDir = d;
      if (Math.abs(yaw) > 1e-4) {
        const c = Math.cos(yaw);
        const s = Math.sin(yaw);
        const ox = entity.origin[0];
        const oz = entity.origin[2];
        const rx = eye[0] - ox;
        const rz = eye[2] - oz;
        rayEye = [ox + rx * c - rz * s, eye[1], oz + rx * s + rz * c];
        rayDir = [d[0] * c - d[2] * s, d[1], d[0] * s + d[2] * c];
      }
      for (let j = 0; j < entity.volumes.length; j++) {
        const brush = entity.volumes[j];
        const hit = rayAabbHit(rayEye, rayDir, brush.mins, brush.maxs, reach);
        if (hit !== null && hit < bestDist) {
          bestDist = hit;
          best = entity;
        }
      }
    }
    return best;
  }

  /** 玩家射击造成伤害：命中破坏物/Boss 触发 `RemoveHealth`（联动 `OnTakeDamage`/`OnHealthChanged`/`OnBreak`），命中射击按钮触发 `OnDamaged` 与按压。 */
  damageFromView(eye: Vec3, dir: Vec3, amount = 25, reach = 4096): number {
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    const best = this.pickDamageableFromView(eye, dir, reach);
    if (!best) return 0;
    if (best.classname === 'func_button') {
      best.fire('OnDamaged', this.playerEntity, best);
      best.use(this.playerEntity, this.playerEntity, 0);
      return 1;
    }
    best.acceptInput('RemoveHealth', this.playerEntity, this.playerEntity, Variant.fromFloat(amount), 0);
    return 1;
  }

  /** 玩家 `+use`：直接调 `CBaseEntity::Use`，不经 AcceptInput。 */
  useByName(name: string): number {
    this.bindGlobals();
    let count = 0;
    let cur: Entity | null = null;
    for (;;) {
      cur = this.entList.findEntityByName(cur, name, null, null, null);
      if (!cur) break;
      cur.use(this.playerEntity, this.playerEntity, 0);
      count++;
    }
    return count;
  }

  getEntity(index: number): Entity | undefined {
    return this.entityByIndex.get(index);
  }
  get player(): Entity {
    return this.playerEntity;
  }
  get time(): number {
    return g_Runtime.time;
  }

  /** 本图被单实例接管的模板成员是否仍处于摘除态（EntityGameplay 装载期同步镜像用）。 */
  suppressedBrushIndices(): number[] {
    return registryFor(this).suppressedBrushIndices();
  }

  /** 诊断用：导出当前地图已接管的 `point_template` 蓝图与成员清单。 */
  inspectTemplates() {
    return registryFor(this).inspectTemplates();
  }

  /** 模板接管概况（诊断 / 测试）：managed 与多站点未接管清单。 */
  templateStats(): TemplateSummary {
    return registryFor(this).summary();
  }

  stats(): EntitySystemStats {
    if (
      this.statsStructDirty ||
      this.cachedEntityCount !== this.entList.count ||
      this.cachedDynOutputs !== this.dynamicOutputCount
    ) {
      const classCounts: Record<string, number> = {};
      let outputConnections = 0;
      let volumeEntities = 0;
      for (const entity of this.entList.entities) {
        classCounts[entity.classname] = (classCounts[entity.classname] ?? 0) + 1;
        for (const out of entity.outputs.values()) outputConnections += out.numberOfElements();
        if (entity.volumes.length > 0) volumeEntities++;
      }
      this.cachedClassCounts = classCounts;
      this.cachedOutputConnections = outputConnections;
      this.cachedVolumeEntities = volumeEntities;
      this.cachedEntityCount = this.entList.count;
      this.cachedDynOutputs = this.dynamicOutputCount;
      this.statsStructDirty = false;
    }
    return {
      entityCount: this.entList.count,
      classCounts: this.cachedClassCounts,
      outputConnections: this.cachedOutputConnections,
      volumeEntities: this.cachedVolumeEntities,
      pendingEvents: this.eventQueue.pendingCount,
      dynamicOutputs: this.dynamicOutputCount,
      time: g_Runtime.time,
    };
  }
}

/** 无副作用宿主，供 viewer / 单元测试使用；`player` 可直接改坐标后再 `frame`。 */
export function createRecordingHost(initial?: Partial<PlayerState>): {
  host: EntityHost;
  player: PlayerState;
  calls: {
    teleports: Array<{ origin: Vec3; angles: Vec3 | null; velocity: Vec3 | null }>;
    commands: string[];
    clientCommands: string[];
    texts: Array<{ message: string; params: Record<string, string | number> }>;
    damage: Array<{ amount: number; damageType: number }>;
    brushEnabled: Array<[number, boolean]>;
    brushCloned: Array<{ src: number; dst: number; offset: Vec3 }>;
    brushRemoved: number[];
    scripts: string[];
  };
} {
  const player: PlayerState = {
    origin: [0, 0, 0],
    velocity: [0, 0, 0],
    angles: [0, 0, 0],
    hullMins: [-16, -36, -16],
    hullMaxs: [16, 36, 16],
    onGround: true,
    alive: true,
    ...initial,
  };
  const calls = {
    teleports: [] as Array<{ origin: Vec3; angles: Vec3 | null; velocity: Vec3 | null }>,
    commands: [] as string[],
    clientCommands: [] as string[],
    texts: [] as Array<{ message: string; params: Record<string, string | number> }>,
    damage: [] as Array<{ amount: number; damageType: number }>,
    brushEnabled: [] as Array<[number, boolean]>,
    brushCloned: [] as Array<{ src: number; dst: number; offset: Vec3 }>,
    brushRemoved: [] as number[],
    scripts: [] as string[],
  };
  const host: EntityHost = {
    getPlayerState: () => player,
    teleportPlayer: (origin, angles, velocity) => {
      calls.teleports.push({ origin: [...origin] as Vec3, angles, velocity });
      player.origin = [...origin] as Vec3;
      if (angles) player.angles = [...angles] as Vec3;
      if (velocity) player.velocity = [...velocity] as Vec3;
    },
    addPlayerVelocity: (delta) => {
      player.velocity = [
        player.velocity[0] + delta[0],
        player.velocity[1] + delta[1],
        player.velocity[2] + delta[2],
      ];
    },
    setPlayerBaseVelocity: (value) => {
      if (value) player.velocity = [...value] as Vec3;
    },
    damagePlayer: (amount, damageType) => calls.damage.push({ amount, damageType }),
    showGameText: (message, params) => calls.texts.push({ message, params }),
    runServerCommand: (command) => calls.commands.push(command),
    runClientCommand: (command) => calls.clientCommands.push(command),
    setBrushEnabled: (index, enabled) => calls.brushEnabled.push([index, enabled]),
    cloneBrushEntity: (src, dst, offset) => calls.brushCloned.push({ src, dst, offset: [...offset] as Vec3 }),
    removeBrushEntity: (index) => calls.brushRemoved.push(index),
    evalScript: (code) => calls.scripts.push(code),
  };
  return { host, player, calls };
}

const ENTITY_REF_KEYS = new Set([
  'parentname',
  'target',
  'filtername',
  'entitytemplate',
  'lightingorigin',
  'attachname',
  'attach1',
  'attach2',
  'lasertarget',
  'lightningstart',
  'lightningend',
  'measuretarget',
  'measurereference',
  'targetreference',
]);

function translateVolumes(volumes: readonly EntityBrushVolume[], delta: Vec3): EntityBrushVolume[] {
  const [dx, dy, dz] = delta;
  return volumes.map((v) => ({
    mins: [v.mins[0] + dx, v.mins[1] + dy, v.mins[2] + dz],
    maxs: [v.maxs[0] + dx, v.maxs[1] + dy, v.maxs[2] + dz],
    planes: v.planes.map((p) => [
      p[0],
      p[1],
      p[2],
      (p[3] ?? 0) + p[0] * dx + p[1] * dy + p[2] * dz,
    ]),
  }));
}

/** 平移 + 绕源实体 origin 的刚体旋转（与模板 `CreateInstance` 的成员变换一致）。 */
function transformVolumes(
  volumes: readonly EntityBrushVolume[],
  origin: Vec3,
  delta: Vec3,
  rotation: Vec3,
): EntityBrushVolume[] {
  const q = threeEulerToWorldQuat(rotation);
  const dest: Vec3 = [origin[0] + delta[0], origin[1] + delta[1], origin[2] + delta[2]];
  return volumes.map((v) => {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let xi = 0; xi < 2; xi++) {
      for (let yi = 0; yi < 2; yi++) {
        for (let zi = 0; zi < 2; zi++) {
          const p = worldQuatRotate(q, [
            (xi ? v.maxs[0] : v.mins[0]) - origin[0],
            (yi ? v.maxs[1] : v.mins[1]) - origin[1],
            (zi ? v.maxs[2] : v.mins[2]) - origin[2],
          ]);
          const x = p[0] + dest[0], y = p[1] + dest[1], z = p[2] + dest[2];
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (z < minZ) minZ = z;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          if (z > maxZ) maxZ = z;
        }
      }
    }
    return {
      mins: [minX, minY, minZ],
      maxs: [maxX, maxY, maxZ],
      planes: v.planes.map((p) => {
        const n = worldQuatRotate(q, [p[0], p[1], p[2]]);
        const d = p[3] ?? 0;
        return [
          n[0], n[1], n[2],
          d - p[0] * origin[0] - p[1] * origin[1] - p[2] * origin[2]
            + n[0] * dest[0] + n[1] * dest[1] + n[2] * dest[2],
        ];
      }),
    };
  });
}

function fixupEntityProps(
  props: readonly KeyValuePair[],
  suffix: string,
  memberNames: ReadonlySet<string>,
): KeyValuePair[] {
  if (!suffix) return props.map((p) => ({ key: p.key, value: p.value }));
  return props.map((p) => {
    const keyLower = stripHammerDuplicateSuffix(p.key).toLowerCase();
    const trimmed = p.value.trim();
    if (keyLower === 'targetname' && trimmed) {
      return { key: p.key, value: p.value + suffix };
    }
    if (
      (ENTITY_REF_KEYS.has(keyLower) || /^template(0[1-9]|1[0-6])$/.test(keyLower)) &&
      trimmed &&
      !trimmed.startsWith('!') &&
      memberNames.has(trimmed.toLowerCase())
    ) {
      return { key: p.key, value: trimmed + suffix };
    }
    return { key: p.key, value: p.value };
  });
}

function fixupEntityOutputs(
  entity: Entity,
  suffix: string,
  memberNames: ReadonlySet<string>,
): void {
  if (!suffix) return;
  for (const out of entity.outputs.values()) {
    for (const action of out.getActionList()) {
      const target = action.target?.trim();
      if (!target || target.startsWith('!')) continue;
      if (memberNames.has(target.toLowerCase())) {
        action.target = target + suffix;
      }
    }
  }
}
