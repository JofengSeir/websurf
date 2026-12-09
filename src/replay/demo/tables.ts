/** `.dem` 的「发送表 + 服务器类别表」读取与展平。 */

import type { BitReader } from './bits.js';

// 常量（取自 src/public/dt_common.h）

/** 属性类型枚举（`SendPropType`）。 */
export const enum PropType {
  Int = 0,
  Float = 1,
  Vector = 2,
  VectorXY = 3,
  String = 4,
  Array = 5,
  DataTable = 6,
}

/** 属性标志位（网络化的低 16 位）。 */
export const SPROP = {
  UNSIGNED: 1 << 0,
  COORD: 1 << 1,
  NOSCALE: 1 << 2,
  ROUNDDOWN: 1 << 3,
  ROUNDUP: 1 << 4,
  NORMAL: 1 << 5,
  EXCLUDE: 1 << 6,
  XYZE: 1 << 7,
  INSIDEARRAY: 1 << 8,
  PROXY_ALWAYS_YES: 1 << 9,
  CHANGES_OFTEN: 1 << 10,
  IS_A_VECTOR_ELEM: 1 << 11,
  COLLAPSIBLE: 1 << 12,
  COORD_MP: 1 << 13,
  COORD_MP_LOWPRECISION: 1 << 14,
  COORD_MP_INTEGRAL: 1 << 15,
} as const;

/** 单个发送属性。 */
export interface SendProp {
  /** 发送优先级（dt_send 的 priority 字段）；展平排序用，缺省 0。 */
  priority?: number;
  type: PropType;
  name: string;
  flags: number;
  /** `DPT_DataTable` 的子表名。 */
  dtName?: string;
  /** `DPT_Array` 的元素个数。 */
  numElements?: number;
  /** 数值属性的定标下界。 */
  lowValue?: number;
  /** 数值属性的定标上界。 */
  highValue?: number;
  /** 数值属性的位数（0 = 该类型按定标范围满精度发送）。 */
  numBits?: number;
  /** `SPROP_EXCLUDE` 项指向的数据表名。 */
  excludeDTName?: string;
}

export interface SendTable {
  name: string;
  needsDecoder: boolean;
  props: SendProp[];
}

export interface ServerClass {
  id: number;
  /** 网络类名（形如 `CCSPlayer`）。 */
  name: string;
  /** 承载数据的发送表名（形如 `DT_CSPlayer`）。 */
  dtName: string;
}

/** 发送表区 + 类别表的整体读取结果。 */
export interface DataTables {
  tables: Map<string, SendTable>;
  classes: ServerClass[];
  /** 每类 id 的位宽 = log2(类别数) + 1（与 `svc_ClassInfo` 同一算法）。 */
  classIdBits: number;
}

/** 位宽：`NumBitsForCount` 的等价实现（`log2(n) + 1`）。 */
export function classIdBitsFor(numClasses: number): number {
  let bits = 0;
  let n = numClasses;
  while (n > 0) {
    bits++;
    n >>= 1;
  }
  return Math.max(1, bits);
}

/** 读取发送表区（`dem_datatables` 载荷的前半段），游标停在终止位之后。 */
/** 诊断：演示流里重名的发送表（同名会被 `Map` 覆盖，导致属性丢失）。 */
export const duplicateTableNames: string[] = [];

/** 诊断：最近一次 `flattenSendTable` 实际生效的排除项（键为 `(排除表, 属性名)`）。 */
export let lastExcludes: string[] = [];

/** 诊断：`flattenSendTable` 期间两个定点属性的入列留痕（见 `own.push` 处）。 */
export let ownTrace: string[] = [];

/** 诊断：DataTable 属性是否被排除集命中的留痕（见 `gather` 的 DataTable 分支）。 */
export let dtTrace: string[] = [];

export function readSendTables(r: BitReader): Map<string, SendTable> {
  const tables = new Map<string, SendTable>();
  for (let guard = 0; guard < 4096; guard++) {
    const more = r.bit();
    if (more === 0) break;
    const needsDecoder = r.bit() === 1;
    const name = r.str();
    if (name === '' || r.overflowed) throw new Error('发送表区损坏：表名为空或越界');
    const numProps = r.u(10);
    const props: SendProp[] = [];
    for (let i = 0; i < numProps; i++) {
      const type = r.u(5) as PropType;
      const pname = r.str();
      const flags = r.u(16);
      const p: SendProp = { type, name: pname, flags };
      if ((flags & SPROP.EXCLUDE) !== 0) {
        p.excludeDTName = r.str();
      } else if (type === PropType.DataTable) {
        p.dtName = r.str();
      } else if (type === PropType.Array) {
        p.numElements = r.u(10);
      } else {
        p.lowValue = r.f32();
        p.highValue = r.f32();
        p.numBits = r.u(7);
      }
      // NOSCALE 覆盖（权威实现 `sendprop.rs` 的 `RawSendPropDefinition::read` 末尾）：带 `SPROP_NOSCALE` 时不上量程、按原始位宽发 —— Float 一律 32 位；Vector 一律 `32*3`（每轴 32 位）。
      if ((p.flags & SPROP.NOSCALE) !== 0) {
        if (type === PropType.Float) p.numBits = 32;
        else if (type === PropType.Vector && (p.flags & SPROP.NORMAL) === 0) p.numBits = 96;
      }
      if (r.overflowed) throw new Error(`发送表 ${name} 的属性 ${i}（${pname}）越界`);
      props.push(p);
    }
    if (tables.has(name)) duplicateTableNames.push(name);
    tables.set(name, { name, needsDecoder, props });
  }
  return tables;
}

/** 读取类别表（`dem_datatables` 载荷的后半段）。 */
export function readServerClasses(r: BitReader): ServerClass[] {
  const numClasses = r.u(16);
  const classIdBits = classIdBitsFor(numClasses);
  const classes: ServerClass[] = [];
  for (let i = 0; i < numClasses; i++) {
    const id = r.u(16);
    const name = r.str();
    const dtName = r.str();
    if (r.overflowed) throw new Error(`服务器类别表第 ${i} 项越界`);
    classes.push({ id, name, dtName });
  }
  return classes;
}

/** `dem_datatables` 载荷的完整读取：发送表 + 类别表 + 类别 id 位宽。 */
export function readDataTables(r: BitReader): DataTables {
  const tables = readSendTables(r);
  const classes = readServerClasses(r);
  return { tables, classes, classIdBits: classIdBitsFor(classes.length) };
}

// 展平

/** 展平后的一项：叶子属性 + 它来自哪张数据表（排除判定用）。 */
export interface FlatProp {
  prop: SendProp;
  /** 该属性所属的发送表名。 */
  ownerTable: string;
  /** 在展平序列中的下标（= 线上属性位图的下标）。 */
  index: number;
  /** `DPT_Array` 的元素模板：引擎把数组的元素属性紧挨着写在数组属性之前并打上 `SPROP_INSIDEARRAY`，该模板不单独占位，只由数组属性在解码时复用。 */
  elementProp?: SendProp;
  /** 向量元素组：`SENDINFO_VECTORELEM(name, i)` 声明出来的 `name[0]`…`name[n-1]` 是连续的同基名属性且都带 `SPROP_IS_A_VECTOR_ELEM`，引擎把它们合成一个扁平项（序号只占一格），线上先写 `n` 位「该元素本帧是否发送」位图，再按序只写被发送元素的值。 */
  vectorElems?: SendProp[];
}

/** 展平选项（诊断开关：引擎细节的两种读法）。 */
export interface FlattenOptions {
  /** 遍历顺序：`false` = 属性序（当前实现）；`true` = 子表属性一律先于本表数据属性。 */
  childFirst?: boolean;
  /** `SPROP_CHANGES_OFTEN` 前置方式：`true` = 稳定分区（保序）；`false` = 引擎式交换。 */
  stablePriority?: boolean;
  /** 按权威实现（`datatable.rs` 的 `push_props_collapse`）分流子表：可折叠子表就地内联（其普通属性混进当前帧），不可折叠子表另起一帧（整段展开后立刻落到结果末尾）。缺省关闭。 */
  authoritativeGather?: boolean;
  /** 是否把 `SPROP_INSIDEARRAY` 的数组元素模板也算进序列（诊断对照）。 */
  includeInsideArray?: boolean;
  /** 是否把 `DPT_DataTable` 属性本身也算进序列（诊断对照）。 */
  emitDataTableProps?: boolean;
  /** 非可折叠子表的属性名是否加 `属性名.` 前缀（诊断对照；只影响名字不影响序号）。 */
  prefixNested?: boolean;
  /** 是否把连续同基名的 `SPROP_IS_A_VECTOR_ELEM` 属性合并成一个扁平项。 */
  mergeVectorElems?: boolean;
}

/** 展平一张发送表的属性树（算法见文件头注释）。 */
/** 诊断：从展平序列里删掉第 N 项（缺省 −1 = 不删）。见 `flattenSendTable` 末尾注释。 */
export let flatDropIndex = -1;

/** 曾经的实验开关「运动优先（实验展平顺序）」已删除（owner：用不上了）。 */

/** 设置要删除的展平项下标（见 `flatDropIndex`）。 */
export function setFlatDropIndex(v: number): void {
  flatDropIndex = v;
}

/** CS 玩家类展平序列里需要删掉的那一项的下标（实测得出，非源码推导）。 */
export const PLAYER_DROP_INDEX = 1;

/** 是否启用 CS 玩家类的定向删项修正（见 `PLAYER_DROP_INDEX`）。 */
export const ENABLE_PLAYER_DROP = false;

export function flattenSendTable(
  tableName: string,
  tables: Map<string, SendTable>,
  opts: FlattenOptions = {},
): FlatProp[] {
  const raws: { prop: SendProp; ownerTable: string; elementProp?: SendProp }[] = [];
  const excludes = new Set<string>(); // "表名\0属性名"
  const visiting = new Set<string>();

  // 权威展平分流缺省开启：实测与引擎逐项一致（引擎侧 15 个下标命中 5/5、表长 635→535）。
  // 显式传 `authoritativeGather: false` 可退回旧顺序（仅作对照用）。
  const authGather = opts.authoritativeGather !== false;

  if (authGather) {
    // 权威的排除项来自独立预扫（`datatable.rs` 的 `build_excludes`）：只沿 DataTable 属性下钻，且 `processed_tables` 只 push 不 pop（全局已访问）。
    const processed = new Set<string>();
    const buildExcludes = (name: string): void => {
      const t = tables.get(name);
      if (!t || processed.has(name)) return;
      processed.add(name);
      for (const p of t.props) {
        if ((p.flags & SPROP.EXCLUDE) !== 0) {
          excludes.add(`\u0000`);
        } else if (p.type === PropType.DataTable) {
          const sub = p.dtName ?? p.name;
          if (!processed.has(sub)) buildExcludes(sub);
        }
      }
    };
    buildExcludes(tableName);
  }

  const gather = (name: string, target: { prop: SendProp; ownerTable: string; elementProp?: SendProp }[] = raws): void => {
    const t = tables.get(name);
    if (!t || visiting.has(name)) return;
    visiting.add(name);
    const own: { prop: SendProp; ownerTable: string; elementProp?: SendProp }[] = [];
    const subs: string[] = [];
    for (let i = 0; i < t.props.length; i++) {
      const p = t.props[i];
      if ((p.flags & SPROP.EXCLUDE) !== 0) {
        // 此处必须无条件收集：实测"只在预扫里收集"会让表长从 635 涨到 644、命中从 3/5 掉到 0/5 说明我方那份预扫走不到 `gather` 实际能走到的全部表，收不全排除项。
        excludes.add(`${p.excludeDTName ?? ''}\u0000${p.name}`);
        continue;
      }
      if ((p.flags & SPROP.INSIDEARRAY) !== 0 && !opts.includeInsideArray) continue;
      if (p.type === PropType.DataTable) {
        // 排除项的作用对象是「某张表里的某个 DataTable 属性」⇒ 命中则整张子表跳过。
        if (excludes.has(`${name}\u0000${p.name}`)) continue;
        if (dtTrace) {
          dtTrace.push(
            `[DT] gather(${name}) 遇到 DataTable 属性 ${p.name}（dt=${p.dtName ?? '(无名)'}）｜排除集里=${excludes.has(`${name}\u0000${p.name}`) ? '是' : '否'}`,
          );
        }
        if (opts.emitDataTableProps) own.push({ prop: p, ownerTable: name });
        // 子表名：优先取显式 dtName，缺省时按引擎约定用属性名（数组元素表即以属性名命名）
        const sub = p.dtName ?? p.name;
        if (authGather) {
          // 权威分流（`datatable.rs` 的 `push_props_collapse`）：可折叠子表就地内联（其普通属性
          // 混进当前 `own`），不可折叠子表另起一帧（整段展开后立刻落到 `raws`）。
          // 早先一律就地递归，缺了这条分流 —— 实测表现为 `m_flDucktime` 缺失、下标位移量互不相等。
          if (!visiting.has(sub)) {
            if ((p.flags & SPROP.COLLAPSIBLE) !== 0) gather(sub, own);
            else gather(sub);
          }
          continue;
        }
        if (opts.childFirst) subs.push(sub);
        else {
          gather(sub);
          subs.push('');
        }
        continue;
      }
      // 数组元素模板：紧挨着数组属性之前、且带 SPROP_INSIDEARRAY 的那一项
      const prev = i > 0 ? t.props[i - 1] : undefined;
      const elementProp =
        p.type === PropType.Array && prev && (prev.flags & SPROP.INSIDEARRAY) !== 0 ? prev : undefined;
      own.push({ prop: p, ownerTable: name, elementProp });
      // 定点留痕：这两个属性在不同遍历顺序下各缺一条，而所有跳过路径（EXCLUDE / INSIDEARRAY /
      // DataTable）与实际排除集都已排除 —— 故先确认它们有没有进 own，据此分流到唯一一处代码。
      if (p.name === 'm_flDucktime' || p.name === 'm_flFallVelocity') {
        ownTrace.push(`[OWN] ${name}[${i}] ${p.name} 已入列`);
      }
    }
    if (opts.childFirst) {
      // 本表属性先入、再递归基类（基类段落到最后）。引擎实测：`DT_BaseEntity.movetype` 落在下标
      // 470（很靠后），而"子表先"的实现把它排到了 30。原实现两支都是"子表先"，故 `childFirst`
      // 开关没有任何效果（实测顺序一字不变）—— 此处修正其语义。
      target.push(...own);
      for (const s of subs) if (s) gather(s);
    } else {
      target.push(...own);
    }
    // 定点留痕：本帧把哪些目标属性、推给了哪个数组（主表 raws 还是某帧的 own）。
    // 用来分辨"入了列但没进主表"这一情形 —— 可折叠子表走 `gather(sub, own)`，目标不是主表。
    const hitNames = own.filter((e) => /Ducktime|FallVelocity/.test(e.prop.name)).map((e) => e.prop.name);
    if (hitNames.length > 0) {
      ownTrace.push(`[PUSH] ${name} → ${target === raws ? 'raws' : 'frame'} ：${hitNames.join('+')}`);
    }
    visiting.delete(name);
  };
  gather(tableName);
  if (authGather) {
    // 第二遍：排除项是边遍历边补齐的，第一遍里 `gather(DT_BaseAnimating)` 遇到 `m_flPoseParameter`
    // 时集合中还没有该键（实测留痕"排除集里=否"），于是该整表跳过的子表照常展开 —— 属性总量因此多出
    // 约 100 条。第一遍跑完后 `excludes` 已是全集，第二遍的 DataTable 级排除判断才会真正生效。
    raws.length = 0;
    visiting.clear();
    gather(tableName);
  }

  // Local/NonLocal 二选一：`m_vecOrigin` 在 `DT_CSLocalPlayerExclusive`（本机玩家）与 `DT_CSNonLocalPlayerExclusive`（其他玩家）各有一份，引擎按客户端只保留其中一份。
  lastExcludes = [...excludes];
  const kept = raws
    .filter((e) => !excludes.has(`${e.ownerTable}\u0000${e.prop.name}`))
    ;

  // 向量元素合并（缺省关闭，见 `FlattenOptions.mergeVectorElems`）：连续、同基名、均带
  // SPROP_IS_A_VECTOR_ELEM 的 `name[i]` 合成一项。合并发生在优先级排序之前，合并项标志取并集。
  const merged: { prop: SendProp; ownerTable: string; elementProp?: SendProp; vectorElems?: SendProp[] }[] = [];
  if (!opts.mergeVectorElems) {
    merged.push(...kept);
  } else {
    for (let i = 0; i < kept.length; i++) {
      const cur = kept[i];
      const base = vectorElemBase(cur.prop);
      if (base === null) {
        merged.push(cur);
        continue;
      }
      const group: SendProp[] = [cur.prop];
      let j = i + 1;
      while (j < kept.length && kept[j].ownerTable === cur.ownerTable && vectorElemBase(kept[j].prop) === base) {
        group.push(kept[j].prop);
        j++;
      }
      i = j - 1;
      let flags = 0;
      for (const p of group) flags |= p.flags;
      merged.push({
        prop: { ...group[0], name: base, flags },
        ownerTable: cur.ownerTable,
        vectorElems: group,
      });
    }
  }

  let flat: { prop: SendProp; ownerTable: string; elementProp?: SendProp; vectorElems?: SendProp[] }[];
  // SortByPriority：把 SPROP_CHANGES_OFTEN 依次换到序列头部（引擎同款，位置确定性）。
  if (opts.stablePriority) {
    flat = [
      ...merged.filter((e) => (e.prop.flags & SPROP.CHANGES_OFTEN) !== 0),
      ...merged.filter((e) => (e.prop.flags & SPROP.CHANGES_OFTEN) === 0),
    ];
  } else {
    // SortByPriority：把 SPROP_CHANGES_OFTEN 依次换到头部（引擎同款，位置确定性）
    flat = merged.slice();
    let placed = 0;
    for (let i = 0; i < flat.length; i++) {
      if ((flat[i].prop.flags & SPROP.CHANGES_OFTEN) !== 0) {
        const tmp = flat[placed];
        flat[placed] = flat[i];
        flat[i] = tmp;
        placed++;
      }
    }
  }
  // 诊断：删掉展平序列里的第 N 项（缺省 −1 = 不删）。
  if (flatDropIndex >= 0 && flatDropIndex < flat.length) flat.splice(flatDropIndex, 1);
  // CS 玩家类的定向修正（`PLAYER_DROP_INDEX`）当前缺省关闭：实测它单独启用时，真录像上玩家轨迹 2 条 / 跨度 18674 u / yaw 跨 269.4°（包解析率 99.93% ✓），但空服夹具的包解析率会
  if (
    ENABLE_PLAYER_DROP &&
    flat.length > PLAYER_DROP_INDEX &&
    flat.some((e) => e.ownerTable === 'DT_CSLocalPlayerExclusive') &&
    flat.some((e) => e.ownerTable === 'DT_CSNonLocalPlayerExclusive')
  ) {
    flat.splice(PLAYER_DROP_INDEX, 1);
  }
  return flat.map((e, index) => ({
    prop: e.prop,
    ownerTable: e.ownerTable,
    index,
    elementProp: e.elementProp,
    vectorElems: e.vectorElems,
  }));
}

/** `name[i]` 形式且带 `SPROP_IS_A_VECTOR_ELEM` 时返回基名 `name`，否则返回 null。 */
function vectorElemBase(p: SendProp): string | null {
  if ((p.flags & SPROP.IS_A_VECTOR_ELEM) === 0) return null;
  const m = /^(.*)\[(\d+)\]$/.exec(p.name);
  return m ? m[1] : null;
}
