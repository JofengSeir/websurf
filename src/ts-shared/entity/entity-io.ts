/** `CEventAction` / `CBaseEntityOutput` / `COutput*` 家族的 1:1 复刻。 */
import { type IEventQueue, type EntityLike, type VariantLike } from './types.js';
import {
  FIELD_BOOLEAN,
  FIELD_COLOR32,
  FIELD_EHANDLE,
  FIELD_FLOAT,
  FIELD_INPUT,
  FIELD_INTEGER,
  FIELD_STRING,
  FIELD_VECTOR,
  type FieldType,
  Variant,
  atof,
  atoi,
} from './variant.js';

/** `EVENT_FIRE_ALWAYS`（entityoutput.h:20）。 */
export const EVENT_FIRE_ALWAYS = -1;

/** ESC：Hammer 用它分隔 I/O 字段，让参数里可以带逗号（entitydefs.h:19）。 */
export const VMF_IOPARAM_STRING_DELIMITER = '\x1b';

type ActionFields = Pick<EventAction, 'target' | 'targetInput' | 'parameter' | 'delay' | 'timesToFire'>;

/** 静态分析复用运行时字段语义，不分配运行期 outputID。 */
export function parseActionFields(actionData: string, fields: ActionFields = {
  target: null, targetInput: null, parameter: null, delay: 0, timesToFire: EVENT_FIRE_ALWAYS,
}): ActionFields {
  // cbase.cpp:133-138：串里出现 ESC 就用 ESC，否则退化为逗号。
  const delim = actionData.includes(VMF_IOPARAM_STRING_DELIMITER)
    ? VMF_IOPARAM_STRING_DELIMITER
    : ',';
  const tok = actionData.split(delim);
  const at = (i: number): string => (i < tok.length ? tok[i] : '');

  fields.target = at(0) || null;
  fields.targetInput = at(1) || 'Use';
  fields.parameter = at(2) || null;
  fields.delay = at(3) ? atof(at(3)) : 0;
  fields.timesToFire = (at(4) ? atoi(at(4)) : 0) || EVENT_FIRE_ALWAYS;
  return fields;
}

/** 一条输出连接（`CEventAction`）。 */
export class EventAction {
  /** `m_iTarget`，null = NULL_STRING。 */
  target: string | null = null;
  /** `m_iTargetInput`，null = NULL_STRING（空构造时保持 null）。 */
  targetInput: string | null = null;
  /** `m_iParameter`，null = NULL_STRING ⇒ 不覆盖默认参数。 */
  parameter: string | null = null;
  /** `m_flDelay`。 */
  delay = 0;
  /** `m_nTimesToFire`，-1 = 无限。 */
  timesToFire: number = EVENT_FIRE_ALWAYS;
  /** `m_iIDStamp`：传给 `AcceptInput` 的 outputID。 */
  readonly idStamp: number;

  private static s_iNextIDStamp = 0;

  constructor(actionData?: string | null) {
    this.idStamp = ++EventAction.s_iNextIDStamp;
    if (actionData === null || actionData === undefined) return;

    parseActionFields(actionData, this);
  }

  /** 测试用：复位静态 ID 计数器（SDK 的 s_iNextIDStamp 每个进程一份）。 */
  static resetIdStamp(): void {
    EventAction.s_iNextIDStamp = 0;
  }
}

/** `CBaseEntityOutput`。`m_ActionList` 用数组表示，头插即 `unshift`。 */
export class EntityOutput {
  constructor(private readonly queue?: IEventQueue) {}

  /** `m_Value`：输出对象存的默认参数。 */
  protected value: Variant = new Variant();
  /** `m_ActionList`（单链表，头插）。 */
  protected actionList: EventAction[] = [];

  /** `ParseEventAction` → `AddEventAction(new CEventAction(...))`。 */
  parseEventAction(eventData: string): void {
    this.addEventAction(new EventAction(eventData));
  }

  /** `AddEventAction`：头插（cbase.cpp:439-443）。 */
  addEventAction(action: EventAction): void {
    this.actionList.unshift(action);
  }

  removeEventAction(action: EventAction): void {
    const i = this.actionList.indexOf(action);
    if (i >= 0) this.actionList.splice(i, 1);
  }

  deleteAllElements(): void {
    this.actionList.length = 0;
  }

  numberOfElements(): number {
    return this.actionList.length;
  }

  getMaxDelay(): number {
    let max = 0;
    for (const a of this.actionList) if (a.delay > max) max = a.delay;
    return max;
  }

  getFirstAction(): EventAction | null {
    return this.actionList[0] ?? null;
  }

  /** 只读快照（调试/可视化用）：取当前链表全部连接。 */
  getActionList(): readonly EventAction[] {
    return this.actionList;
  }

  /** 当前默认参数（调试 / 测试用）。 */
  currentValue(): Variant {
    return this.value.clone();
  }

  /** `CBaseEntityOutput::FireOutput`（cbase.cpp:306-418）。遍历时按 `m_nTimesToFire` 递减，归零即当场从链表删除（没有 mark-for-delete）。 */
  fireOutput(
    value: VariantLike,
    activator: EntityLike | null,
    caller: EntityLike | null,
    fDelay = 0,
  ): void {
    let i = 0;
    while (i < this.actionList.length) {
      const ev = this.actionList[i];
      const q = this.queue;
      const target = ev.target ?? '';
      const input = ev.targetInput ?? '';

      if (ev.parameter === null) {
        // 无参数覆盖：用传入 value，delay = action.delay + fDelay
        q?.addEventByName(target, input, value.clone(), ev.delay + fDelay, activator, caller, ev.idStamp);
      } else {
        // 参数覆盖：新 FIELD_STRING，完全丢弃 value；delay 不加 fDelay
        const override = Variant.fromString(ev.parameter);
        q?.addEventByName(target, input, override, ev.delay, activator, caller, ev.idStamp);
      }

      let remove = false;
      // 只有正次数才递减：-1（EVENT_FIRE_ALWAYS）本来就永不耗尽；<= -2 是损坏 VMF 的
      // 负值（atoi 原样保留），继续递减会无限下溢、连接永远删不掉。
      if (ev.timesToFire > 0) {
        ev.timesToFire--;
        if (ev.timesToFire === 0) remove = true;
      }
      if (remove) this.actionList.splice(i, 1);
      else i++;
    }
  }
}

/** `COutputEvent`：`FireOutput` 传 FIELD_VOID，不读 `m_Value`（cbase.cpp:426-431）。 */
export class OutputEvent extends EntityOutput {
  fire(activator: EntityLike | null, caller: EntityLike | null, fDelay = 0): void {
    this.fireOutput(Variant.void(), activator, caller, fDelay);
  }
}

/** `CEntityOutputTemplate<Type, fieldType>`：`Init` 只写值，`Set` 写值并 fire。子类决定默认参数的类型。 */
export class OutputTyped extends EntityOutput {
  constructor(private readonly outType: FieldType, queue?: IEventQueue) {
    super(queue);
  }

  init(value: unknown): void {
    this.value = new Variant().setFromField(this.outType, value);
  }

  set(value: unknown, activator: EntityLike | null, caller: EntityLike | null): void {
    this.value = new Variant().setFromField(this.outType, value);
    this.fireOutput(this.value.clone(), activator, caller);
  }

  get(): unknown {
    switch (this.outType) {
      case FIELD_FLOAT:
        return this.value.float();
      case FIELD_INTEGER:
        return this.value.int();
      case FIELD_STRING:
        return this.value.string();
      case FIELD_BOOLEAN:
        return this.value.bool();
      case FIELD_VECTOR:
        return this.value.vector3D();
      case FIELD_COLOR32:
        return this.value.color32();
      case FIELD_EHANDLE:
        return this.value.entity();
      default:
        return this.value.clone();
    }
  }
}

/** `COutputFloat` / `COutputInt` / ... 的工厂，与 SDK typedef 一一对应。 */
export function makeOutput(kind: OutputKind, queue?: IEventQueue): EntityOutput {
  switch (kind) {
    case 'event':
      return new OutputEvent(queue);
    case 'float':
      return new OutputTyped(FIELD_FLOAT, queue);
    case 'int':
      return new OutputTyped(FIELD_INTEGER, queue);
    case 'string':
      return new OutputTyped(FIELD_STRING, queue);
    case 'vector':
      return new OutputTyped(FIELD_VECTOR, queue);
    case 'color32':
      return new OutputTyped(FIELD_COLOR32, queue);
    case 'ehandle':
      return new OutputTyped(FIELD_EHANDLE, queue);
    case 'variant':
      // COutputVariant = CEntityOutputTemplate<variant_t, FIELD_INPUT>。
      // SDK 的 variant_t::Set 没有 FIELD_INPUT 分支 ⇒ 落 default ⇒ FIELD_VOID（见 variant.ts 注释）。
      return new OutputTyped(FIELD_INPUT, queue);
    default:
      return new OutputEvent(queue);
  }
}

export type OutputKind =
  | 'event'
  | 'float'
  | 'int'
  | 'string'
  | 'vector'
  | 'color32'
  | 'ehandle'
  | 'variant';

/** 便于类实现里 fire 带参数的输出（`OutputTyped.set` 的类型安全包装）。 */
export function fireTyped(
  output: EntityOutput,
  value: unknown,
  activator: EntityLike | null,
  caller: EntityLike | null,
): void {
  if (output instanceof OutputTyped) output.set(value, activator, caller);
  else if (output instanceof OutputEvent) output.fire(activator, caller);
  else output.fireOutput(Variant.fromString(String(value ?? '')), activator, caller);
}
