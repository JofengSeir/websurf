/** 引擎全局量的结构接口（叶层：只 import 纯类型 `primitives.ts`）。 */
import type { EntityRef } from './primitives.js';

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

/** `CEventQueue` 的最小接口（`eventqueue.h:19-79`）。 `value` 是调用点 clone 后透传的 `Variant`；这里不写类型以免反向依赖 `variant.ts`。 */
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
