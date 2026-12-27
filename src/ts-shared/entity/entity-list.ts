/** `CGlobalEntityList` 的 1:1 复刻（引擎侧全局实体链表 + 名字查找）。 */
import type { Entity } from './base-entity.js';
import { type EntityLike } from './types.js';

function asciiFoldUp(c: number): number {
  return c >= 97 && c <= 122 ? c - 32 : -1;
}
function asciiFoldDown(c: number): number {
  return c >= 65 && c <= 90 ? c + 32 : -1;
}

/** `NamesMatch(pszQuery, string_t nameToMatch)`（baseentity.cpp:3450-3486）。 */
export function namesMatch(query: string, name: string | null): boolean {
  if (name === null) return query === '' || query === '*';
  let i = 0;
  while (i < name.length && i < query.length) {
    const cName = name.charCodeAt(i);
    const cQuery = query.charCodeAt(i);
    if (cName === cQuery || asciiFoldDown(cName) === cQuery || asciiFoldUp(cName) === cQuery) {
      i++;
      continue;
    }
    break;
  }
  if (i === query.length && i === name.length) return true;
  // 只支持末尾 `*` 通配：按 `*` 前的 query 前缀匹配，大小写不敏感。
  return query[i] === '*';
}

/** 把名字折成索引 key：只把 A-Z 折成 a-z（与 `NamesMatch` 的 ASCII 折叠一致）。 */
function indexKey(name: string): string {
  return name.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** 有序 key 表里第一个 `>= key` 的位置。 */
function lowerBound(keys: readonly string[], key: string): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid] < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 桶内按链表序号升序存放；返回第一个序号 `> startSeq` 的实体。 */
function bucketFirstAfter(
  bucket: readonly Entity[],
  seqs: ReadonlyMap<Entity, number>,
  startSeq: number,
): Entity | null {
  let lo = 0;
  let hi = bucket.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const seq = seqs.get(bucket[mid]);
    if (seq === undefined || seq <= startSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo < bucket.length ? bucket[lo] : null;
}

/** 按链表序号把实体插进桶（维护升序；refresh 复用旧序号时也能落回正确位置）。 */
function bucketInsert(
  bucket: Entity[],
  entity: Entity,
  seq: number,
  seqs: ReadonlyMap<Entity, number>,
): void {
  let lo = 0;
  let hi = bucket.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const other = seqs.get(bucket[mid]);
    if (other !== undefined && other < seq) lo = mid + 1;
    else hi = mid;
  }
  bucket.splice(lo, 0, entity);
}

interface NameRecord {
  targetname: string;
  classname: string;
}

export class EntityList {
  constructor(private readonly player: () => Entity | null = () => null) {}

  /** `CEntInfo` 链表：实体按地图加载顺序排列，不可随意排序。 */
  readonly entities: Entity[] = [];

  // 名字索引（内部实现细节；对外语义与线性扫描完全一致）
  /** targetname（非空才建索引）→ 同名字体（按链表序号升序）。 */
  private readonly targetIndex = new Map<string, Entity[]>();
  /** classname → 同类实体（含空 classname，供 `*` 通配匹配）。 */
  private readonly classIndex = new Map<string, Entity[]>();
  /** 两个索引的 key 有序表，用于 `*` 通配的前缀区间扫描。 */
  private readonly targetKeys: string[] = [];
  private readonly classKeys: string[] = [];
  /** 实体 → 单调递增的链表序号（等价于 `entities` 里的位置）。 */
  private readonly seqs = new Map<Entity, number>();
  /** 建索引时的名字快照：字段被就地改写后（玩家伪实体复位）用它摘除旧索引项。 */
  private readonly records = new Map<Entity, NameRecord>();
  private nextSeq = 1;

  private readonly cloneNames = new WeakMap<Entity, { original: string; fixed: string }>();

  add(entity: Entity, cloneSuffix = ''): void {
    if (cloneSuffix && entity.targetname.endsWith(cloneSuffix)) {
      const fixed = indexKey(entity.targetname);
      this.cloneNames.set(entity, { original: fixed.slice(0, -cloneSuffix.length), fixed });
    }
    this.entities.push(entity);
    const seq = this.nextSeq++;
    this.seqs.set(entity, seq);
    const targetname = entity.targetname ?? '';
    const classname = entity.classname ?? '';
    this.records.set(entity, { targetname, classname });
    this.insertIndexed(entity, targetname, classname, seq);
  }

  remove(entity: Entity): void {
    const i = this.entities.indexOf(entity);
    if (i < 0) return;
    this.entities.splice(i, 1);
    this.unindex(entity);
  }

  /** 批量删除（实体系统删除列表用）：单次遍历重建链表并摘除索引，避免逐个 `remove` 的 O(N×D) 搬移。链表的相对顺序保持不变。 */
  removeMany(entities: Iterable<Entity>): void {
    const doomed = new Set(entities);
    if (doomed.size === 0) return;
    const kept: Entity[] = [];
    for (const entity of this.entities) {
      if (doomed.has(entity)) this.unindex(entity);
      else kept.push(entity);
    }
    this.entities.length = 0;
    for (const entity of kept) this.entities.push(entity);
  }

  clear(): void {
    this.entities.length = 0;
    this.targetIndex.clear();
    this.classIndex.clear();
    this.targetKeys.length = 0;
    this.classKeys.length = 0;
    this.seqs.clear();
    this.records.clear();
    this.nextSeq = 1;
  }

  get count(): number {
    return this.entities.length;
  }

  /** 实体名字 / classname 被就地改写后同步索引（保持原链表序号）。目前唯一调用点是 `EntitySystem.resetPlayerEntity`（玩家伪实体不在任何地图块里）。 */
  refresh(entity: Entity): void {
    const seq = this.seqs.get(entity);
    if (seq === undefined) return;
    const record = this.records.get(entity);
    if (record) this.unindexNames(entity, record);
    const targetname = entity.targetname ?? '';
    const classname = entity.classname ?? '';
    this.records.set(entity, { targetname, classname });
    this.insertIndexed(entity, targetname, classname, seq);
  }

  /** `FindEntityByName`（entitylist.cpp:583-623）。 */
  findEntityByName(
    startEntity: EntityLike | null,
    name: string,
    searchingEntity: EntityLike | null,
    activator: EntityLike | null,
    caller: EntityLike | null,
  ): Entity | null {
    if (!name || name.length === 0) return null;
    if (name[0] === '!') {
      return startEntity === null
        ? this.findEntityProcedural(name, searchingEntity, activator, caller)
        : null;
    }
    const startSeq = this.startSeqOf(startEntity);
    const candidate = this.firstInNameIndex(this.targetIndex, this.targetKeys, name, startSeq);
    if (candidate !== null) {
      if (namesMatch(name, candidate.targetname)) return candidate;
    } else if (name.indexOf('*') < 0) {
      return null;
    }
    // 兜底（索引语义与 NamesMatch 在含字面 * 的病态名字上可能分叉）：退回线性扫描。
    return this.scanByName(startEntity, name);
  }

  /** `FindEntityByClassname`（entitylist.cpp:482-505）；与按名查找同构。 */
  findEntityByClassname(startEntity: EntityLike | null, name: string): Entity | null {
    if (!name || name.length === 0) return null;
    const startSeq = this.startSeqOf(startEntity);
    const candidate = this.firstInNameIndex(this.classIndex, this.classKeys, name, startSeq);
    if (candidate !== null) {
      if (namesMatch(name, candidate.classname)) return candidate;
    } else if (name.indexOf('*') < 0) {
      return null;
    }
    const from = startEntity === null ? 0 : this.entities.indexOf(startEntity as Entity) + 1;
    for (let i = from < 0 ? 0 : from; i < this.entities.length; i++) {
      const ent = this.entities[i];
      if (namesMatch(name, ent.classname)) return ent;
    }
    return null;
  }

  /** 便捷封装：按名字找第一个（相当于 `FindEntityByName(NULL, ...)`）。 */
  findFirstByName(name: string): Entity | null {
    return this.findEntityByName(null, name, null, null, null);
  }

  /** 外部清理输出可能仍引用模板原名。只允许唯一的真实克隆，普通 I/O 保持实例隔离。 */
  findHierarchyCleanupTarget(name: string, input: string): Entity | null {
    if (input.toLowerCase() !== 'killhierarchy' || !name || name.startsWith('!') || name.includes('*')) return null;
    const key = indexKey(name);
    let match: Entity | null = null;
    for (const entity of this.entities) {
      const clone = this.cloneNames.get(entity);
      if (clone?.original !== key || indexKey(entity.targetname) !== clone.fixed) continue;
      if (match) return null;
      match = entity;
    }
    return match;
  }

  /** `FindEntityGeneric`（entitylist.cpp:953-963）：先名字再 classname。 */
  findEntityGeneric(startEntity: EntityLike | null, name: string): Entity | null {
    return (
      this.findEntityByName(startEntity, name, null, null, null) ??
      this.findEntityByClassname(startEntity, name)
    );
  }

  /** `FindEntityProcedural`（entitylist.cpp:515-573）。 */
  findEntityProcedural(
    name: string,
    searchingEntity: EntityLike | null,
    activator: EntityLike | null,
    caller: EntityLike | null,
  ): Entity | null {
    if (name[0] !== '!') return null;
    switch (name.slice(1).toLowerCase()) {
      case 'player':
      case 'pvsplayer':
      case 'picker':
        // 结构槽只能约束到 EntityRef；装配方放的是具体 Entity。
        return this.player();
      case 'activator':
        return (activator as Entity | null) ?? null;
      case 'caller':
        return (caller as Entity | null) ?? null;
      case 'self':
        return (searchingEntity as Entity | null) ?? null;
      default:
        // SDK 里是 Warning + Assert；宿主侧静默忽略无效名。
        return null;
    }
  }

  // 索引维护

  private insertIndexed(entity: Entity, targetname: string, classname: string, seq: number): void {
    if (targetname) this.insertName(this.targetIndex, this.targetKeys, targetname, entity, seq);
    this.insertName(this.classIndex, this.classKeys, classname, entity, seq);
  }

  private insertName(
    index: Map<string, Entity[]>,
    keys: string[],
    name: string,
    entity: Entity,
    seq: number,
  ): void {
    const key = indexKey(name);
    const bucket = index.get(key);
    if (bucket) {
      bucketInsert(bucket, entity, seq, this.seqs);
      return;
    }
    index.set(key, [entity]);
    const at = lowerBound(keys, key);
    keys.splice(at, 0, key);
  }

  private removeName(
    index: Map<string, Entity[]>,
    keys: string[],
    name: string,
    entity: Entity,
  ): void {
    const key = indexKey(name);
    const bucket = index.get(key);
    if (!bucket) return;
    const at = bucket.indexOf(entity);
    if (at < 0) return;
    bucket.splice(at, 1);
    if (bucket.length > 0) return;
    index.delete(key);
    const keyAt = lowerBound(keys, key);
    if (keys[keyAt] === key) keys.splice(keyAt, 1);
  }

  private unindexNames(entity: Entity, record: NameRecord): void {
    if (record.targetname) this.removeName(this.targetIndex, this.targetKeys, record.targetname, entity);
    this.removeName(this.classIndex, this.classKeys, record.classname, entity);
  }

  private unindex(entity: Entity): void {
    const record = this.records.get(entity);
    if (record) {
      this.unindexNames(entity, record);
      this.records.delete(entity);
    }
    this.seqs.delete(entity);
  }

  private startSeqOf(startEntity: EntityLike | null): number {
    if (startEntity === null) return 0;
    return this.seqs.get(startEntity as Entity) ?? 0;
  }

  /** 索引查询：返回链表序号在 `startSeq` 之后、名字匹配 `name` 的最近实体。 */
  private firstInNameIndex(
    index: Map<string, Entity[]>,
    keys: string[],
    name: string,
    startSeq: number,
  ): Entity | null {
    const star = name.indexOf('*');
    if (star < 0) {
      const bucket = index.get(indexKey(name));
      return bucket ? bucketFirstAfter(bucket, this.seqs, startSeq) : null;
    }
    // NamesMatch 的 `*` 实际等价于前缀通配：名字以 `*` 前的 query 前缀开头（`*` 之后的 query 字符被忽略）。在有序 key 表上取前缀区间，各桶的最小序号里再取全局最小。
    const prefix = indexKey(name.slice(0, star));
    let best: Entity | null = null;
    let bestSeq = Number.POSITIVE_INFINITY;
    for (let i = lowerBound(keys, prefix); i < keys.length; i++) {
      const key = keys[i];
      if (!key.startsWith(prefix)) break;
      const bucket = index.get(key);
      if (!bucket) continue;
      const candidate = bucketFirstAfter(bucket, this.seqs, startSeq);
      if (candidate === null) continue;
      const seq = this.seqs.get(candidate);
      if (seq !== undefined && seq < bestSeq) {
        best = candidate;
        bestSeq = seq;
      }
    }
    return best;
  }

  /** 线性兜底：从 `startEntity` 的下一个开始按链表顺序返回首个 `namesMatch` 命中的实体（`startEntity` 为 null 时从表头开始）。 */
  private scanByName(startEntity: EntityLike | null, name: string): Entity | null {
    const from = startEntity === null ? 0 : this.entities.indexOf(startEntity as Entity) + 1;
    for (let i = from < 0 ? 0 : from; i < this.entities.length; i++) {
      const ent = this.entities[i];
      if (!ent.targetname) continue; // 无 m_iName 的实体跳过
      if (namesMatch(name, ent.targetname)) return ent;
    }
    return null;
  }
}
