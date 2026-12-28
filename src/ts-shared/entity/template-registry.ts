/** point_template 蓝图快照、母版摘除与多实例动态克隆。 */
import type { CloneEntitySpec, Entity, EntityRuntime } from './base-entity.js';
import { namesMatch } from './entity-list.js';
import type { KeyValuePair } from './map-data.js';
import type { EntityBrushVolume, Vec3 } from './types.js';
import {
  mapEntityFrame, offsetBetween, sourceAnglesDeg,
  worldVec3,
  worldQuatToSourceAngles,
  worldQuatToThreeEuler,
} from '../coords.js';

/** SF_POINTTEMPLATE_DONTREMOVE_TEMPLATEENTITIES（point_template.cpp）。 */
export const SPAWNFLAG_DONTREMOVE_TEMPLATE_ENTITIES = 0x0001;
/** SF_POINTTEMPLATE_PRESERVE_NAMES（point_template.cpp）：不追加 `&XXXX` 后缀。 */
export const SPAWNFLAG_PRESERVE_NAMES = 0x0002;
/** env_entity_maker 的 AUTOSPAWN（env_entity_maker.cpp:SF_ENV_ENTITY_MAKER_AUTOSPAWN）。 */
export const ENV_ENTITY_MAKER_AUTOSPAWN = 0x0001;

export type TemplateMemberKind = 'brush' | 'trigger' | 'logic';

interface TemplateMemberBlueprint {
  readonly srcIndex: number;
  readonly classname: string;
  readonly props: readonly KeyValuePair[];
  readonly volumes: readonly EntityBrushVolume[];
  readonly origin: Vec3;
  /** Source `angles`（度，pitch/yaw/roll），模板快照时的静态朝向。 */
  readonly angles: Vec3;
  readonly targetname: string;
  readonly kind: TemplateMemberKind;
  readonly hasVisualOrPhys: boolean;
}

interface ManagedTemplate {
  readonly publicNames: ReadonlySet<string>;
  readonly templateName: string;
  readonly templateOrigin: Vec3;
  readonly templateAngles: Vec3;
  readonly preserveNames: boolean;
  readonly members: readonly TemplateMemberBlueprint[];
}

/** 一次装载的接管概况（诊断 / 测试）。 */
export interface TemplateSummary {
  /** 已建立蓝图并接管的模板 targetname。 */
  managed: string[];
  /** 多站点未接管清单（统一克隆后恒为空）。 */
  skippedMultiSite: string[];
  /** spawnflags bit0 置位、按 SDK 保留原件（仍可克隆）的模板。 */
  skippedKeepMembers: string[];
  /** 被接管模板的成员实体总数。 */
  managedMembers: number;
  /** 当前仍处于摘除状态的 brush 成员下标数。 */
  suppressedBrushes: number;
  /** 出生时被摘除出 entList 的母版实体总数。 */
  suppressedMembers: number;
  /** 出生时被摘除出 entList 且带 volumes 的母版实体数。 */
  suppressedVolumeMembers: number;
  /** 累计通过 ForceSpawn 克隆生成的实例批次数。 */
  spawnedInstances: number;
}

const EMPTY_SUMMARY: TemplateSummary = {
  managed: [],
  skippedMultiSite: [],
  skippedKeepMembers: [],
  managedMembers: 0,
  suppressedBrushes: 0,
  suppressedMembers: 0,
  suppressedVolumeMembers: 0,
  spawnedInstances: 0,
};

const registries = new WeakMap<EntityRuntime, TemplateRegistry>();

/** 取某个运行期实例的模板登记表（装载期由 EntitySystem 创建并 scan）。 */
export function registryFor(runtime: EntityRuntime): TemplateRegistry {
  let registry = registries.get(runtime);
  if (!registry) {
    registry = new TemplateRegistry(runtime);
    registries.set(runtime, registry);
  }
  return registry;
}

/** point_template::InputForceSpawn / CreateInstance：按蓝图克隆一组新实例。
 * `spawnOrigin`/`spawnAngles` 缺省 = 模板自身 `GetAbsOrigin/GetAbsAngles`（原地实例，delta 为单位变换）。 */
export function forceSpawnTemplate(template: Entity, spawnOrigin?: Vec3, spawnAngles?: Vec3): boolean {
  return registryFor(template.runtime).forceSpawn(template, spawnOrigin, spawnAngles);
}

export class TemplateRegistry {
  private readonly runtime: EntityRuntime;
  private readonly blueprints = new Map<Entity, ManagedTemplate>();
  private readonly blueprintsByName = new Map<string, ManagedTemplate>();
  private readonly suppressedBrushes = new Set<number>();
  private instanceCounter = 0;
  private spawnedInstances = 0;
  private summaryData: TemplateSummary = EMPTY_SUMMARY;

  constructor(runtime: EntityRuntime) {
    this.runtime = runtime;
  }

  /** 换图 / 卸载：清空蓝图与计数（实体对象由 EntitySystem 自己回收）。 */
  reset(): void {
    this.blueprints.clear();
    this.blueprintsByName.clear();
    this.suppressedBrushes.clear();
    this.instanceCounter = 0;
    this.spawnedInstances = 0;
    this.summaryData = EMPTY_SUMMARY;
  }

  /** 装载期扫描（在全部实体 Spawn + Activate 之后调用，才能拿到正确的出生状态）。 */
  scan(entities: readonly Entity[]): void {
    this.reset();
    const names = buildNameIndex(entities);
    const outputTargets = new Set<string>();
    for (const entity of entities) {
      for (const out of entity.outputs.values()) {
        for (const action of out.getActionList()) if (action.target) outputTargets.add(action.target.trim().toLowerCase());
      }
    }
    const managed: string[] = [];
    const skippedKeepMembers: string[] = [];
    const toSuppress = new Set<Entity>();
    let managedMembers = 0;

    for (const template of entities) {
      if (!isClassname(template, 'point_template')) continue;
      const name = template.targetname.trim();
      if (!name) continue;
      const members = resolveMembers(template, names);
      if (members.length === 0) continue;

      const blueprints: TemplateMemberBlueprint[] = members.map((entity) => {
        const kind = memberKind(entity);
        return {
          srcIndex: entity.index,
          classname: entity.classname,
          props: entity.props.map((p) => ({ key: p.key, value: p.value })),
          volumes: cloneVolumes(entity.volumes),
          origin: [entity.origin[0], entity.origin[1], entity.origin[2]],
          angles: [entity.angles[0], entity.angles[1], entity.angles[2]],
          targetname: entity.targetname.trim(),
          kind,
          hasVisualOrPhys: hasVisualOrPhysChannel(entity, kind),
        };
      });

      // 外部逻辑按原名点火的入口须保留名字。组内互引仍按实例隔离，避免多份模板串联。
      const publicNames = new Set(blueprints.map(m => m.targetname.toLowerCase()).filter(n => outputTargets.has(n)));
      for (const member of members) {
        for (const out of member.outputs.values()) {
          for (const action of out.getActionList()) if (action.target) publicNames.delete(action.target.trim().toLowerCase());
        }
        for (const { key, value } of member.props) {
          if (key.toLowerCase() !== 'targetname') publicNames.delete(value.trim().toLowerCase());
        }
      }
      const entry: ManagedTemplate = {
        publicNames,
        templateName: name,
        templateOrigin: [template.origin[0], template.origin[1], template.origin[2]],
        templateAngles: [template.angles[0], template.angles[1], template.angles[2]],
        preserveNames: template.hasSpawnFlags(SPAWNFLAG_PRESERVE_NAMES),
        members: blueprints,
      };
      this.blueprints.set(template, entry);
      const key = foldName(name);
      if (!this.blueprintsByName.has(key)) {
        this.blueprintsByName.set(key, entry);
      }

      managedMembers += blueprints.length;
      managed.push(name);

      // SDK CPointTemplate::ShouldRemoveTemplateEntities：bit0 置位 ⇒ 保留原件，但仍可克隆。
      if (template.hasSpawnFlags(SPAWNFLAG_DONTREMOVE_TEMPLATE_ENTITIES)) {
        skippedKeepMembers.push(name);
      } else {
        for (const entity of members) {
          toSuppress.add(entity);
        }
      }
    }

    let suppressedMembers = 0;
    let suppressedVolumeMembers = 0;
    for (const entity of toSuppress) {
      const kind = memberKind(entity);
      if (kind === 'brush') {
        this.suppressedBrushes.add(entity.index);
        this.runtime.host.setBrushEnabled?.(entity.index, false);
        const cls = entity.classname.toLowerCase();
        if (cls.startsWith('env_sprite')) {
          this.runtime.host.setSpriteVisible?.(entity.index, false);
        } else if (cls === 'env_beam' || cls === 'env_laser' || cls === 'point_spotlight' || cls === 'beam_spotlight') {
          this.runtime.host.setBeamVisible?.(entity.index, false);
        } else if (cls === 'light_dynamic') {
          this.runtime.host.setDynamicLightActive?.(entity.index, false);
        } else if (cls === 'info_particle_system') {
          this.runtime.host.setParticleActive?.(entity.index, false);
        } else if (
          cls === 'env_smoketrail' || cls === 'env_smokestack' || cls === 'env_steam'
          || cls === 'func_smokevolume' || cls === 'func_dustcloud'
        ) {
          this.runtime.host.setSmokeActive?.(entity.index, false);
        }
      }
      suppressedMembers += 1;
      if (entity.volumes.length > 0) suppressedVolumeMembers += 1;
      this.runtime.suppressTemplateSource?.(entity);
    }

    this.summaryData = {
      managed,
      skippedMultiSite: [],
      skippedKeepMembers,
      managedMembers,
      suppressedBrushes: this.suppressedBrushes.size,
      suppressedMembers,
      suppressedVolumeMembers,
      spawnedInstances: 0,
    };
    if (managed.length > 0) {
      this.runtime.log(
        '[point_template] 蓝图接管 ' + managed.length + ' 个模板 / ' + managedMembers + ' 个成员；' +
        '摘除母版 ' + suppressedMembers + ' 个',
      );
    }
  }

  /** `CPointTemplate::CreateInstance(spawnOrigin, spawnAngles)`：
   * 刚体变换 `R = Qspawn · Qtemplate⁻¹`；每个成员原点绕模板原点转 + 平移，朝向乘同一 R，体积同变。 */
  forceSpawn(template: Entity, spawnOriginArg?: Vec3, spawnAnglesArg?: Vec3): boolean {
    const entry = this.lookupBlueprint(template);
    if (!entry) return false;

    const spawnOrigin = spawnOriginArg ?? template.origin;
    const spawnAngles = spawnAnglesArg ?? template.angles;
    const frame = mapEntityFrame(
      { worldOrigin: worldVec3(...entry.templateOrigin), sourceAnglesDeg: sourceAnglesDeg(...entry.templateAngles) },
      { worldOrigin: worldVec3(...spawnOrigin), sourceAnglesDeg: sourceAnglesDeg(...spawnAngles) },
    );
    const deltaRot = worldQuatToThreeEuler(frame.rotation);
    const hasRotation = Math.abs(deltaRot[0]) > 1e-7 || Math.abs(deltaRot[1]) > 1e-7 || Math.abs(deltaRot[2]) > 1e-7;

    let suffix = '';
    if (!entry.preserveNames) {
      this.instanceCounter += 1;
      suffix = '&' + String(this.instanceCounter).padStart(4, '0');
    }

    const memberNames = new Set<string>();
    for (const m of entry.members) {
      if (m.targetname && !entry.publicNames.has(m.targetname.toLowerCase())) memberNames.add(m.targetname.toLowerCase());
    }

    const specs: CloneEntitySpec[] = entry.members.map((m) => {
      const origin = worldVec3(...m.origin);
      const delta = offsetBetween(origin, frame.point(origin));
      const newAngles = hasRotation
        ? worldQuatToSourceAngles(frame.orientation(sourceAnglesDeg(...m.angles)))
        : m.angles;
      return {
        srcIndex: m.srcIndex,
        classname: m.classname,
        props: m.props,
        volumes: m.volumes,
        origin: m.origin,
        delta,
        suffix,
        memberNames,
        hasVisualOrPhys: m.hasVisualOrPhys,
        angles: newAngles as Vec3,
        rotation: hasRotation ? deltaRot : undefined,
      };
    });

    this.runtime.spawnClonedEntities?.(specs);
    this.spawnedInstances += 1;
    return true;
  }

  /** 仍处于「出生摘除」状态的 brush 成员下标（EntityGameplay 装载期同步渲染/物理镜像）。 */
  suppressedBrushIndices(): number[] {
    return [...this.suppressedBrushes];
  }

  summary(): TemplateSummary {
    return {
      ...this.summaryData,
      suppressedBrushes: this.suppressedBrushes.size,
      spawnedInstances: this.spawnedInstances,
    };
  }

  /** 诊断用：导出已登记的 `point_template` 蓝图及成员清单（供 debug 控制台排查未生成神器/实体）。 */
  inspectTemplates(): Array<{
    templateName: string;
    templateOrigin: Vec3;
    preserveNames: boolean;
    members: Array<{
      srcIndex: number;
      classname: string;
      targetname: string;
      origin: Vec3;
      kind: TemplateMemberKind;
      model: string;
      parent: string;
    }>;
  }> {
    const out = [];
    for (const entry of this.blueprints.values()) {
      out.push({
        templateName: entry.templateName,
        templateOrigin: [entry.templateOrigin[0], entry.templateOrigin[1], entry.templateOrigin[2]] as Vec3,
        preserveNames: entry.preserveNames,
        members: entry.members.map((m) => {
          let model = '';
          let parent = '';
          for (const p of m.props) {
            const k = p.key.toLowerCase();
            if (!model && k === 'model') model = p.value;
            else if (!parent && k === 'parentname') parent = p.value;
          }
          return {
            srcIndex: m.srcIndex,
            classname: m.classname,
            targetname: m.targetname,
            origin: [m.origin[0], m.origin[1], m.origin[2]] as Vec3,
            kind: m.kind,
            model,
            parent,
          };
        }),
      });
    }
    return out;
  }

  private lookupBlueprint(template: Entity): ManagedTemplate | undefined {
    const direct = this.blueprints.get(template);
    if (direct) return direct;
    const rawName = template.targetname.trim().replace(/&\d{4}$/, '');
    if (!rawName) return undefined;
    return this.blueprintsByName.get(foldName(rawName));
  }
}

function cloneVolumes(volumes: readonly EntityBrushVolume[]): EntityBrushVolume[] {
  return volumes.map((v) => ({
    mins: [v.mins[0], v.mins[1], v.mins[2]],
    maxs: [v.maxs[0], v.maxs[1], v.maxs[2]],
    planes: v.planes.map((p) => p.slice()),
  }));
}

function hasVisualOrPhysChannel(entity: Entity, kind: TemplateMemberKind): boolean {
  if (kind === 'brush') return true;
  const model = (entity.getRaw('model') ?? entity.model ?? '').trim();
  return model.startsWith('*') && entity.volumes.length > 0;
}

/** 名字索引：等值名 → 实体列表（实体顺序 = `entities` 数组顺序）；通配查询回退线性扫描。 */
interface NameIndex {
  readonly entities: readonly Entity[];
  readonly exact: Map<string, Entity[]>;
}

/** 折 key：只把 A-Z 折成 a-z，与 `namesMatch` 的 ASCII 大小写折叠一致。 */
function foldName(name: string): string {
  return name.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function buildNameIndex(entities: readonly Entity[]): NameIndex {
  const exact = new Map<string, Entity[]>();
  for (const entity of entities) {
    const targetname = entity.targetname;
    if (!targetname) continue;
    const key = foldName(targetname);
    const bucket = exact.get(key);
    if (bucket) bucket.push(entity);
    else exact.set(key, [entity]);
  }
  return { entities, exact };
}

/** 按 NamesMatch 解析名字（含末尾 *）：对应 SDK 的 FindEntityByName 遍历。 */
function entitiesNamed(names: NameIndex, query: string): Entity[] {
  if (query.indexOf('*') < 0) {
    const bucket = names.exact.get(foldName(query));
    return bucket ? bucket.slice() : [];
  }
  const out: Entity[] = [];
  for (const entity of names.entities) {
    if (entity.targetname && namesMatch(query, entity.targetname)) out.push(entity);
  }
  return out;
}

/** 汇总 Template01..16 的成员实体（同名多实体全部登记，与 SDK 的循环查找一致）。 */
function resolveMembers(template: Entity, names: NameIndex): Entity[] {
  const members: Entity[] = [];
  const seen = new Set<Entity>();
  for (let i = 1; i <= 16; i++) {
    const key = 'Template' + String(i).padStart(2, '0');
    const name = template.getString(key, '').trim();
    if (!name) continue;
    for (const hit of entitiesNamed(names, name)) {
      if (hit === template || seen.has(hit)) continue;
      seen.add(hit);
      members.push(hit);
    }
  }
  return members;
}

function isClassname(entity: Entity, classname: string): boolean {
  return entity.classname.toLowerCase() === classname;
}

/** 成员类型判定（决定摘除/恢复用哪条通道）： */
function memberKind(entity: Entity): TemplateMemberKind {
  if (entity.classChain.some((cls) => cls.name === 'trigger')) return 'trigger';
  if (entity.volumes.length > 0) return 'brush';
  const model = (entity.getRaw('model') ?? entity.model ?? '').trim();
  if (model && !model.startsWith('*')) return 'brush';
  const classname = entity.classname.toLowerCase();
  if (
    classname.startsWith('func_') || classname.startsWith('prop_') || classname.startsWith('weapon_') ||
    classname === 'env_sprite' || classname === 'env_sprite_clientside' ||
    classname === 'env_beam' || classname === 'env_laser' || classname === 'light_dynamic' ||
    classname === 'info_particle_system' || classname === 'point_spotlight' || classname === 'beam_spotlight' ||
    classname === 'env_smoketrail' || classname === 'env_smokestack' || classname === 'env_steam' ||
    classname === 'func_smokevolume' || classname === 'func_dustcloud'
  ) {
    return 'brush';
  }
  return 'logic';
}
