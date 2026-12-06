/**
 * `CEventQueue` 的 1:1 复刻（二叉最小堆实现）。
 *
 * 对照 Source SDK 2013：
 * - `game/server/eventqueue.h:19-79`（`EventQueuePrioritizedEvent_t` / `CEventQueue`）
 * - `game/server/cbase.cpp:895-1086`（`AddEvent` 四个重载、`ServiceEvents`）
 * - `game/server/gameinterface.cpp:1251-1259`（每服务器帧一次，位于 think 之后）
 *
 * 三个必须保留的引擎硬语义：
 * 1. `m_flFireTime = curtime + fireDelay`；按 fireTime 升序派发，**同 fireTime 按入队
 *    顺序 FIFO**（原实现「严格 > 才 break」的稳定插入即此语义；这里用入队序号做主键
 *    tie-break）。队列内部改用二叉最小堆：入队 O(log Q)、取到期事件 O(log Q)，而原实现
 *    每次插入/派发都要 `splice` 搬移整个数组（O(Q)）。
 * 2. `ServiceEvents` 的目标解析顺序：按名字**遍历全部同名匹配** → 直接指针目标 →
 *    （都没找到时）按 classname **遍历全部匹配** → 全失败只记诊断，不抛错。
 * 3. 每处理完一个事件就**重扫链头**（cbase.cpp:1083-1084）⇒ 同 tick 内由输入处理
 *    函数新产生、`delay=0` 的事件会在**同一次 ServiceEvents 调用**里执行。
 *    副作用：0 延迟自环输出会死循环，这里保留该行为并加一个可配置的防爆上限。
 *
 * `snapshot()` 是调试/测试用的有序副本（按 fireTime、再按入队顺序），不暴露堆内部数组。
 */
import { g_Runtime } from './runtime.js';
import type { EntityLike } from './types.js';
import type { IEntityList } from './interfaces.js';
import { Variant } from './variant.js';

export interface QueuedEvent {
  fireTime: number;
  /** `m_iTarget`；null 表示 `m_pEntTarget` 指针目标。 */
  targetName: string | null;
  targetInput: string;
  activator: EntityLike | null;
  caller: EntityLike | null;
  outputID: number;
  /** `m_pEntTarget`：直接指向目标实体，覆盖名字查找。 */
  entTarget: EntityLike | null;
  value: Variant;
}

/** 0 延迟自环的保险丝；引擎没有它，仅用于宿主不被恶意/损坏地图挂死。设为 0 关闭。 */
export const DEFAULT_MAX_EVENTS_PER_SERVICE = 100_000;

/**
 * `m_flFireTime = curtime + fireDelay`（cbase.cpp:895-943 的四个 AddEvent 重载）。
 *
 * 引擎侧 delay 最终来自 `atof`：损坏 VMF / 脚本可能给出 `NaN` / ±Inf。fireTime
 * 一旦是 `NaN`，插入排序与 `fireTime <= now` 的比较全部为 false，事件既排不到该在的
 * 位置也永远不会被派发，等于冻住整条队列（ROADMAP #20）。入队口把非有限 delay 归一为 0，
 * 语义等价于「立即派发」，与 `atof` 对垃圾输入返回 0 的兜底一致。
 */
function normalizeFireDelay(fireDelay: number): number {
  return Number.isFinite(fireDelay) ? fireDelay : 0;
}

/** `now` 非有限时退回当前引擎时间；再不行用 0，保证熔断过滤有确定的比较基准。 */
function normalizeServiceTime(now: number): number {
  if (Number.isFinite(now)) return now;
  return Number.isFinite(g_Runtime.time) ? g_Runtime.time : 0;
}

/** 堆节点：冗余存 fireTime 与入队序号，避免比较时反复读 `event`。 */
interface HeapNode {
  fireTime: number;
  seq: number;
  event: QueuedEvent;
}

/** 堆序：fireTime 小者优先；同刻按入队序号 FIFO。 */
function heapLess(a: HeapNode, b: HeapNode): boolean {
  if (a.fireTime !== b.fireTime) return a.fireTime < b.fireTime;
  return a.seq < b.seq;
}

export class EventQueue {
  /** 二叉最小堆（0 号是最早到期的节点）。 */
  private heap: HeapNode[] = [];
  /** 入队单调序号：同 fireTime 的 FIFO tie-break。 */
  private nextSeq = 1;

  get pendingCount(): number {
    return this.heap.length;
  }

  /** 按派发顺序（fireTime 升序、同刻按入队顺序）返回只读快照（调试面板 / 测试）。 */
  snapshot(): readonly QueuedEvent[] {
    return this.heap
      .slice()
      .sort((a, b) => (a.fireTime !== b.fireTime ? a.fireTime - b.fireTime : a.seq - b.seq))
      .map((node) => node.event);
  }

  /** 名字重载：`FireOutput` 专用（cbase.cpp:895-913）。 */
  addEventByName(
    target: string,
    input: string,
    value: Variant,
    fireDelay: number,
    activator: EntityLike | null,
    caller: EntityLike | null,
    outputID = 0,
  ): void {
    this.insert({
      fireTime: this.fireTimeFor(fireDelay),
      targetName: target,
      targetInput: input,
      activator,
      caller,
      outputID,
      entTarget: null,
      value: value.clone(),
    });
  }

  /** 指针重载（cbase.cpp:918-936）：relay 的 EnableRefire、branch 的通知等走这条。 */
  addEventForEntity(
    target: EntityLike,
    input: string,
    value: Variant,
    fireDelay: number,
    activator: EntityLike | null,
    caller: EntityLike | null,
    outputID = 0,
  ): void {
    this.insert({
      fireTime: this.fireTimeFor(fireDelay),
      targetName: null,
      targetInput: input,
      activator,
      caller,
      outputID,
      entTarget: target,
      value: value.clone(),
    });
  }

  /** 无参数指针重载（cbase.cpp:938-943）：构造 FIELD_VOID 后转发。 */
  addEventForEntityVoid(
    target: EntityLike,
    input: string,
    fireDelay: number,
    activator: EntityLike | null,
    caller: EntityLike | null,
    outputID = 0,
  ): void {
    this.addEventForEntity(target, input, Variant.void(), fireDelay, activator, caller, outputID);
  }

  /** `curtime + fireDelay`：delay 非有限归一为 0，结果再保证是有限数。 */
  private fireTimeFor(fireDelay: number): number {
    return normalizeServiceTime(g_Runtime.time + normalizeFireDelay(fireDelay));
  }

  /** 入堆：O(log Q)。 */
  private insert(ev: QueuedEvent): void {
    const node: HeapNode = { fireTime: ev.fireTime, seq: this.nextSeq++, event: ev };
    this.heap.push(node);
    this.siftUp(this.heap.length - 1);
  }

  private siftUp(index: number): void {
    const heap = this.heap;
    const node = heap[index];
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (!heapLess(node, heap[parent])) break;
      heap[index] = heap[parent];
      index = parent;
    }
    heap[index] = node;
  }

  private siftDown(index: number): void {
    const heap = this.heap;
    const node = heap[index];
    const len = heap.length;
    for (;;) {
      let child = index * 2 + 1;
      if (child >= len) break;
      const right = child + 1;
      if (right < len && heapLess(heap[right], heap[child])) child = right;
      if (!heapLess(heap[child], node)) break;
      heap[index] = heap[child];
      index = child;
    }
    heap[index] = node;
  }

  private heapify(): void {
    for (let i = (this.heap.length >>> 1) - 1; i >= 0; i--) this.siftDown(i);
  }

  private popRoot(): HeapNode | null {
    const heap = this.heap;
    if (heap.length === 0) return null;
    const root = heap[0];
    const last = heap.pop() as HeapNode;
    if (heap.length > 0) {
      heap[0] = last;
      this.siftDown(0);
    }
    return root;
  }

  /**
   * `ServiceEvents`：处理所有 `fireTime <= now` 的事件。
   * 每轮从堆顶取（从而同 tick 新事件本 tick 执行）。
   */
  serviceEvents(now: number = g_Runtime.time, maxEvents = DEFAULT_MAX_EVENTS_PER_SERVICE): number {
    now = normalizeServiceTime(now);
    let processed = 0;
    while (this.heap.length > 0) {
      const top = this.heap[0];
      if (!(top.fireTime <= now)) break;
      if (maxEvents > 0 && processed >= maxEvents) {
        // 保险丝：只丢弃**本次本会派发**的到期事件（fireTime <= now），未来事件全部保留。
        // 原实现 `events.length = 0` 把同一帧 / 后续 tick 的无关延迟输出一起吞掉，一次
        // 0 延迟自环会让整张地图的 I/O 静默失效（ROADMAP #20）。
        this.heap = this.heap.filter((node) => Number.isFinite(node.fireTime) && node.fireTime > now);
        this.heapify();
        break;
      }
      this.popRoot();
      processed++;
      this.dispatch(top.event);
    }
    return processed;
  }

  private dispatch(pe: QueuedEvent): void {
    // 结构槽只能约束到 EntityRef；装配方（EntitySystem）放的是具体 EntityList<Entity>。
    const list = g_Runtime.entList as IEntityList<EntityLike> | null;
    let targetFound = false;

    if (pe.targetName !== null && list) {
      // "In the context the event, the searching entity is also the caller"（cbase.cpp:1010-1011）
      const searching = pe.caller;
      let target: EntityLike | null = null;
      for (;;) {
        target = list.findEntityByName(target, pe.targetName, searching, pe.activator, pe.caller);
        if (!target) break;
        target.acceptInput(pe.targetInput, pe.activator, pe.caller, pe.value.clone(), pe.outputID);
        targetFound = true;
      }
    }

    if (pe.entTarget !== null) {
      pe.entTarget.acceptInput(pe.targetInput, pe.activator, pe.caller, pe.value.clone(), pe.outputID);
      targetFound = true;
    }

    if (!targetFound && pe.targetName !== null && list) {
      let target: EntityLike | null = null;
      for (;;) {
        target = list.findEntityByClassname(target, pe.targetName);
        if (!target) break;
        target.acceptInput(pe.targetInput, pe.activator, pe.caller, pe.value.clone(), pe.outputID);
      }
    }
  }

  /** `CancelEvents(pCaller)`：取消由该实体发出的全部待处理事件（logic_relay 用）。 */
  cancelEvents(caller: EntityLike | null): void {
    this.heap = this.heap.filter((node) => node.event.caller !== caller);
    this.heapify();
  }

  cancelEventOn(target: EntityLike, inputName: string): void {
    const key = inputName.toLowerCase();
    this.heap = this.heap.filter(
      (node) => !(node.event.entTarget === target && node.event.targetInput.toLowerCase() === key),
    );
    this.heapify();
  }

  hasEventPending(target: EntityLike, inputName: string): boolean {
    const key = inputName.toLowerCase();
    return this.heap.some(
      (node) => node.event.entTarget === target && node.event.targetInput.toLowerCase() === key,
    );
  }

  clear(): void {
    this.heap.length = 0;
  }
}
