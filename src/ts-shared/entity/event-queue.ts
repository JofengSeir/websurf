/** `CEventQueue` 的 1:1 复刻（二叉最小堆实现）。 */
import { type EntityLike, type IEntityList } from './types.js';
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

/** `m_flFireTime = curtime + fireDelay`（cbase.cpp:895-943 的四个 AddEvent 重载）。 */
function normalizeFireDelay(fireDelay: number): number {
  return Number.isFinite(fireDelay) ? fireDelay : 0;
}

/** `now` 非有限时退回当前引擎时间；再不行用 0，保证熔断过滤有确定的比较基准。 */
function normalizeServiceTime(now: number, fallback = 0): number {
  if (Number.isFinite(now)) return now;
  return Number.isFinite(fallback) ? fallback : 0;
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
  trace?: (phase: 'queue' | 'cancel', event: QueuedEvent) => void;
  constructor(
    private readonly now: () => number = () => 0,
    private readonly list?: IEntityList<EntityLike>,
  ) {}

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
    return normalizeServiceTime(this.now() + normalizeFireDelay(fireDelay));
  }

  /** 入堆：O(log Q)。 */
  private insert(ev: QueuedEvent): void {
    const node: HeapNode = { fireTime: ev.fireTime, seq: this.nextSeq++, event: ev };
    this.trace?.('queue', ev);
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

  /** `ServiceEvents`：处理所有 `fireTime <= now` 的事件。每轮从堆顶取（从而同 tick 新事件本 tick 执行）。 */
  serviceEvents(now: number = this.now(), maxEvents = DEFAULT_MAX_EVENTS_PER_SERVICE): number {
    now = normalizeServiceTime(now, this.now());
    let processed = 0;
    while (this.heap.length > 0) {
      const top = this.heap[0];
      if (!(top.fireTime <= now)) break;
      if (maxEvents > 0 && processed >= maxEvents) {
        // 保险丝：只丢弃本次本会派发的到期事件（fireTime <= now），未来事件全部保留。
        // 不能清空整个堆：一次 0 延迟自环会把同一帧 / 后续 tick 的无关延迟输出一起吞掉，
        // 让整张地图的 I/O 静默失效。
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
    const list = this.list;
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
        targetFound = true;
        target.acceptInput(pe.targetInput, pe.activator, pe.caller, pe.value.clone(), pe.outputID);
      }
      if (!targetFound) {
        this.cleanupUniqueClone(pe.targetName, pe.targetInput, pe.activator, pe.caller, pe.value, pe.outputID);
      }
    }
  }

  /** 原名未命中时的回收兜底。不能提前截断实例内部已排队的启停周期，精确命中的 KillHierarchy 仍立即执行。 */
  cleanupUniqueClone(name: string, input: string, activator: EntityLike | null, caller: EntityLike | null, value: Variant, id: number): boolean {
    const list = this.list;
    const root = list?.findHierarchyCleanupTarget?.(name, input);
    if (!root || !list) return false;
    const belongs = (entity: EntityLike | null): boolean => {
      const seen = new Set<EntityLike>();
      while (entity && !seen.has(entity)) {
        if (entity === root) return true;
        seen.add(entity);
        const parent = entity.getString?.('parentname', '').split(',')[0].trim();
        entity = parent ? list.findFirstByName(parent) : null;
      }
      return false;
    };
    const starts = new Set<EntityLike>();
    let end = 0;
    for (const event of this.snapshot()) {
      const action = event.targetInput.toLowerCase();
      if (action !== 'enable' && action !== 'disable' && action !== 'stop') continue;
      if (!belongs(event.caller)) continue;
      const target = event.entTarget ?? (event.targetName === '!self' ? event.caller :
        event.targetName ? list.findFirstByName(event.targetName) : null);
      if (!target || !belongs(target)) continue;
      if (action === 'enable') starts.add(target);
      else if (action === 'stop' || starts.has(target)) end = Math.max(end, event.fireTime);
    }
    const delay = end - this.now();
    if (delay > 0) this.addEventForEntity(root, input, value, delay, activator, caller, id);
    else root.acceptInput(input, activator, caller, value.clone(), id);
    return true;
  }

  /** `CancelEvents(pCaller)`：取消由该实体发出的全部待处理事件（logic_relay 用）。 */
  cancelEvents(caller: EntityLike | null): void {
    this.heap = this.heap.filter(({ event }) => {
      if (event.caller !== caller) return true;
      this.trace?.('cancel', event);
      return false;
    });
    this.heapify();
  }

  cancelEventOn(target: EntityLike, inputName: string): void {
    const key = inputName.toLowerCase();
    this.heap = this.heap.filter(({ event }) => {
      if (event.entTarget !== target || event.targetInput.toLowerCase() !== key) return true;
      this.trace?.('cancel', event);
      return false;
    });
    this.heapify();
  }

  hasEventPending(target: EntityLike, inputName: string): boolean {
    const key = inputName.toLowerCase();
    return this.heap.some(
      (node) => node.event.entTarget === target && node.event.targetInput.toLowerCase() === key,
    );
  }

  clear(): void {
    if (this.trace) for (const event of this.snapshot()) this.trace('cancel', event);
    this.heap.length = 0;
  }
}
