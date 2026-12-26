/** 把实体层与物理世界接到纯 TS VScript 子集运行时；本文件只做坐标换算与宿主回调接线。 */
import type { Entity } from '../entity/base-entity.js';
import type { EntitySystem } from '../entity/entity-system.js';
import { effectiveSourceAngles } from '../entity/classes/logic.js';
import { sourceAnglesToWorldQuat, worldQuatConjugate, worldQuatMultiply, worldQuatToThreeEuler } from '../coords.js';
import { Variant } from '../entity/variant.js';
import { PointWorldTextClass, worldTextSnapshot } from '../entity/classes/extras.js';
import { bspYawToCsYaw } from '../phys/angles.js';
import { createVScriptRuntime, type VScriptAdapter, type VScriptOptions, type VScriptResult, type VScriptRuntime } from './vscript/index.js';
import type { VScriptVector } from './vscript/values.js';

/** 玩家伪实体下标为 -1；VScript 句柄要求非负，这里用保留高位值作稳定句柄并在边界换回真实实体。 */
export const VSCRIPT_PLAYER_HANDLE = 0x3fffffff;

/** 只有视线查询需要的最小物理能力；缺方法时视为无遮挡。 */
export interface VScriptTraceWorld {
  debug_line_trace?(
    sx: number, sy: number, sz: number,
    ex: number, ey: number, ez: number,
  ): ArrayLike<number> | null;
}

export interface EntityVScriptRuntimeOptions extends VScriptOptions {
  getPhys?: () => VScriptTraceWorld | null | undefined;
  /** 玩家 `SetAbsVelocity` 写回物理线（Y-up）。 */
  onPlayerVelocity?: (velocity: [number, number, number]) => void;
  /** 玩家 `SetScriptOverlayMaterial` 写回屏幕覆盖层。 */
  onScriptOverlay?: (material: string | null) => void;
  /** `ScriptPrintMessageChatAll` 写回地图聊天栏。 */
  onChatMessage?: (message: string) => void;
  /** VScript Think 回调每次执行后的结果通知。 */
  onThinkResult?: (result: VScriptResult) => void;
  log?: (message: string) => void;
}

/** VScript 的 Source Z-up 坐标 → 项目 Y-up。 */
function sourceToYup(v: VScriptVector): [number, number, number] {
  return [v.y, v.z, v.x];
}

/** Vector 运算允许除零，写回实体前拒绝 NaN/Infinity，避免污染物理与传送目标。 */
function isFiniteSourceVector(v: VScriptVector): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

/** 项目 Y-up → VScript Source Z-up。 */
function yupToSource(v: readonly [number, number, number]): VScriptVector {
  return { x: v[2]!, y: v[0]!, z: v[1]! };
}

export interface TraceVolume {
  mins: readonly number[];
  maxs: readonly number[];
}

/**
 * Source `TraceLine(..., ignore)` 会排除 ignore 实体的碰撞。物理线的零体积线段查询暂不接受排除列表，
 * 而 moving_npc 等脚本从自身 physbox 内部出发：把起点推进到被忽略实体包围盒之外，再向原终点追踪。
 * 返回推进后的起点及它占原线段的 fraction；起点不在任何 volume 内时返回 null。
 */
export function advanceTraceStartIgnoringVolumes(
  start: readonly [number, number, number],
  end: readonly [number, number, number],
  volumes: readonly TraceVolume[],
): { start: [number, number, number]; fraction: number } | null {
  const delta = [end[0] - start[0], end[1] - start[1], end[2] - start[2]] as const;
  let insideAny = false;
  let exitFraction = 0;
  for (const volume of volumes) {
    let inside = true;
    for (let axis = 0; axis < 3; axis++) {
      if (start[axis] < volume.mins[axis]! || start[axis] > volume.maxs[axis]!) {
        inside = false;
        break;
      }
    }
    if (!inside) continue;
    insideAny = true;
    let exit: number = Number.POSITIVE_INFINITY;
    for (let axis = 0; axis < 3; axis++) {
      const d = delta[axis];
      if (Math.abs(d) < 1e-9) continue;
      const edge = d > 0 ? volume.maxs[axis]! : volume.mins[axis]!;
      exit = Math.min(exit, (edge - start[axis]) / d);
    }
    if (Number.isFinite(exit)) exitFraction = Math.max(exitFraction, exit);
  }
  if (!insideAny) return null;
  if (exitFraction >= 1) return { start: [end[0], end[1], end[2]], fraction: 1 };
  // 留出微小余量，避免浮点误差仍把起点判在 brush 面上。
  const fraction = Math.min(1, exitFraction + 1e-4);
  return {
    start: [
      start[0] + delta[0] * fraction,
      start[1] + delta[1] * fraction,
      start[2] + delta[2] * fraction,
    ],
    fraction,
  };
}

function handleOf(entity: Entity): number {
  return entity.index < 0 ? VSCRIPT_PLAYER_HANDLE : entity.index;
}

export function createEntityVScriptRuntime(
  system: EntitySystem,
  options: EntityVScriptRuntimeOptions = {},
): VScriptRuntime {
  const entityFor = (handle: number): Entity => {
    if (handle === VSCRIPT_PLAYER_HANDLE || handle === -1) {
      const player = system.getPlayer() ?? system.getEntity(-1);
      if (player) return player;
      throw new Error(`VScript: player is unavailable (handle ${handle})`);
    }
    if (!Number.isInteger(handle) || handle < 0) throw new Error(`VScript: invalid entity handle ${handle}`);
    const entity = system.getEntity(handle);
    if (!entity) throw new Error(`VScript: entity handle ${handle} does not exist`);
    return entity;
  };
  // 实体可能在输出排队后被 Kill/移除；已失效的 activator/caller 按无上下文处理，避免阻断事件目标脚本。
  const optionalEntityFor = (handle: number | null): Entity | null => {
    if (handle === null) return null;
    try {
      const entity = entityFor(handle);
      return entity.markedForDeletion ? null : entity;
    } catch {
      return null;
    }
  };
  const scanNext = (previousIndex: number | null, predicate: (entity: Entity, handle: number) => boolean): number | null => {
    let best: number | null = null;
    const floor = previousIndex === null ? -Infinity : previousIndex;
    for (const entity of system.entList.entities) {
      if (entity.markedForDeletion) continue;
      const handle = handleOf(entity);
      if (handle <= floor) continue;
      if (best !== null && handle >= best) continue;
      if (predicate(entity, handle)) best = handle;
    }
    return best;
  };
  const spawnOrigins = new WeakMap<Entity, [number, number, number]>();
  const thinkTokens = new WeakMap<Entity, number>();
  let runtimeRef: VScriptRuntime | null = null;
  const baselineOrigin = (entity: Entity): [number, number, number] => {
    // 脚本首次执行前父级可能已移动，物理和渲染都相对实例出生位置接收位移。
    if (entity.spawnOrigin) return entity.spawnOrigin;
    let base = spawnOrigins.get(entity);
    if (!base) {
      base = [entity.origin[0], entity.origin[1], entity.origin[2]];
      spawnOrigins.set(entity, base);
    }
    return base;
  };
  const findNearest = (
    origin: VScriptVector,
    maxRadius: number,
    predicate: (entity: Entity) => boolean,
  ): number | null => {
    if (!Number.isFinite(maxRadius) || maxRadius < 0) return null;
    const cx = origin.y, cy = origin.z, cz = origin.x;
    let bestDistSq = maxRadius * maxRadius;
    let bestHandle: number | null = null;
    for (const entity of system.entList.entities) {
      if (entity.markedForDeletion || !predicate(entity)) continue;
      const dx = entity.origin[0] - cx;
      const dy = entity.origin[1] - cy;
      const dz = entity.origin[2] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 <= bestDistSq) {
        bestDistSq = d2;
        bestHandle = handleOf(entity);
      }
    }
    return bestHandle;
  };
  const adapter: VScriptAdapter = {
    findByName(previousIndex, targetName) {
      return scanNext(previousIndex, (entity) => entity.nameMatches(targetName));
    },
    findByClassname(previousIndex, classname) {
      return scanNext(previousIndex, (entity) => entity.classMatches(classname));
    },
    findInSphere(previousIndex, origin, radius) {
      const cx = origin.y, cy = origin.z, cz = origin.x;
      const r2 = radius * radius;
      if (!Number.isFinite(r2)) return null;
      const limit = Math.max(0, r2);
      return scanNext(previousIndex, (entity) => {
        const dx = entity.origin[0] - cx;
        const dy = entity.origin[1] - cy;
        const dz = entity.origin[2] - cz;
        return dx * dx + dy * dy + dz * dz <= limit;
      });
    },
    findByNameWithin(previousIndex, targetName, origin, radius) {
      const cx = origin.y, cy = origin.z, cz = origin.x;
      const r2 = radius * radius;
      if (!Number.isFinite(r2)) return null;
      const limit = Math.max(0, r2);
      return scanNext(previousIndex, (entity) => {
        if (!entity.nameMatches(targetName)) return false;
        const dx = entity.origin[0] - cx;
        const dy = entity.origin[1] - cy;
        const dz = entity.origin[2] - cz;
        return dx * dx + dy * dy + dz * dz <= limit;
      });
    },
    findByClassnameWithin(previousIndex, classname, origin, radius) {
      const cx = origin.y, cy = origin.z, cz = origin.x;
      const r2 = radius * radius;
      if (!Number.isFinite(r2)) return null;
      const limit = Math.max(0, r2);
      return scanNext(previousIndex, (entity) => {
        if (!entity.classMatches(classname)) return false;
        const dx = entity.origin[0] - cx;
        const dy = entity.origin[1] - cy;
        const dz = entity.origin[2] - cz;
        return dx * dx + dy * dy + dz * dz <= limit;
      });
    },
    findByNameNearest(targetName, origin, maxRadius) {
      return findNearest(origin, maxRadius, (entity) => entity.nameMatches(targetName));
    },
    findByClassnameNearest(classname, origin, maxRadius) {
      return findNearest(origin, maxRadius, (entity) => entity.classMatches(classname));
    },
    getClassname(entityIndex) {
      return entityFor(entityIndex).classname;
    },
    getName(entityIndex) {
      return entityFor(entityIndex).targetname;
    },
    getTeam(entityIndex) {
      const entity = entityFor(entityIndex);
      return entity.getNumber('teamnum', entity.isPlayer() ? 3 : 0);
    },
    getHealth(entityIndex) {
      const entity = entityFor(entityIndex);
      return entity.getNumber('health', entity.isPlayer() ? 100 : 0);
    },
    setHealth(entityIndex, health) {
      const entity = entityFor(entityIndex);
      if (Number.isFinite(health)) entity.set('health', Math.max(0, health));
    },
    getOrigin(entityIndex) {
      return yupToSource(entityFor(entityIndex).origin);
    },
    getMoveParent(entityIndex) {
      const entity = entityFor(entityIndex);
      const name = entity.getString('parentname', '').split(',')[0].trim();
      const parent = name && system.entList.findFirstByName(name);
      return parent && !parent.markedForDeletion ? handleOf(parent) : null;
    },
    getAngles(entityIndex) {
      const entity = entityFor(entityIndex);
      if (entity.isPlayer()) {
        const a = system.host.getPlayerState().angles;
        return { x: a[0], y: a[1], z: a[2] };
      }
      const a = effectiveSourceAngles(entity);
      return { x: a[0], y: a[1], z: a[2] };
    },
    getVelocity(entityIndex) {
      const entity = entityFor(entityIndex);
      if (entity.isPlayer()) {
        return yupToSource(system.host.getPlayerState().velocity);
      }
      const v = entity.get<[number, number, number]>('velocity');
      return v && v.length >= 3 ? yupToSource(v) : { x: 0, y: 0, z: 0 };
    },
    keyValueFromString(entityIndex, key, value) {
      const entity = entityFor(entityIndex);
      const changed = entity.keyValue(key, value);
      if (changed && entity.classChain.includes(PointWorldTextClass)) {
        system.host.setWorldText?.(entity.index, worldTextSnapshot(entity));
      }
    },
    scheduleInput(entityIndex, input, value, delaySeconds, activatorIndex, callerIndex) {
      if (entityIndex === null) return;
      const target = entityFor(entityIndex);
      if (target.markedForDeletion) return;
      const activator = optionalEntityFor(activatorIndex);
      const caller = optionalEntityFor(callerIndex);
      const delay = Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds) : 0;
      const param = value.length > 0 ? Variant.fromString(value) : Variant.void();
      system.eventQueue.addEventForEntity(target, input, param, delay, activator, caller);
    },
    scheduleInputByName(targetName, input, value, delaySeconds, activatorIndex, callerIndex) {
      const activator = optionalEntityFor(activatorIndex);
      const caller = optionalEntityFor(callerIndex);
      const delay = Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds) : 0;
      const param = value.length > 0 ? Variant.fromString(value) : Variant.void();
      system.eventQueue.addEventByName(targetName, input, param, delay, activator, caller);
    },
    precacheScriptSound(soundName, _entityIndex) {
      void soundName;
    },
    isValid(entityIndex) {
      try {
        const entity = entityFor(entityIndex);
        return !entity.markedForDeletion;
      } catch {
        return false;
      }
    },
    destroy(entityIndex) {
      const entity = entityFor(entityIndex);
      if (entity.isPlayer() || entity.markedForDeletion) return;
      entity.markedForDeletion = true;
      system.removeEntity(entity);
    },
    now() {
      return system.now();
    },
    chatMessage(message) {
      options.onChatMessage?.(message);
    },
    traceLine(start, end, ignoreIndex) {
      if (!isFiniteSourceVector(start) || !isFiniteSourceVector(end)) {
        options.log?.('VScript: 忽略非有限的 TraceLine');
        return 1;
      }
      const world = options.getPhys?.();
      if (!world || typeof world.debug_line_trace !== 'function') return 1;
      const originalStart = sourceToYup(start);
      const e = sourceToYup(end);
      let s = originalStart;
      let progressed = 0;
      if (ignoreIndex !== null) {
        const ignored = entityFor(ignoreIndex);
        if (!ignored.isPlayer() && ignored.volumes.length > 0) {
          const advanced = advanceTraceStartIgnoringVolumes(s, e, ignored.volumes);
          if (advanced) {
            if (advanced.fraction >= 1) return 1;
            s = advanced.start;
            progressed = advanced.fraction;
          }
        }
      }
      const result = world.debug_line_trace(s[0], s[1], s[2], e[0], e[1], e[2]);
      if (!result || result.length === 0) return 1;
      const fraction = Number(result[0]);
      if (!Number.isFinite(fraction)) return 1;
      const clamped = Math.min(1, Math.max(0, fraction));
      return progressed > 0 ? progressed + (1 - progressed) * clamped : clamped;
    },
    setOrigin(entityIndex, origin) {
      const entity = entityFor(entityIndex);
      if (!isFiniteSourceVector(origin)) {
        options.log?.('VScript: 忽略非有限的 SetOrigin');
        return;
      }
      const next = sourceToYup(origin);
      if (entity.isPlayer()) {
        entity.origin = next;
        system.host.teleportPlayer(next, null, null, 'origin');
        return;
      }
      const base = baselineOrigin(entity);
      entity.origin = next;
      if (entity.index >= 0) {
        system.host.setBrushOffset?.(entity.index, [next[0] - base[0], next[1] - base[1], next[2] - base[2]]);
      }
    },
    setAngles(entityIndex, angles) {
      const entity = entityFor(entityIndex);
      if (!isFiniteSourceVector(angles)) {
        options.log?.('VScript: 忽略非有限的 SetAngles');
        return;
      }
      const base = entity.spawnAngles ?? entity.angles;
      entity.angles = [angles.x, angles.y, angles.z];
      if (entity.isPlayer()) {
        system.host.teleportPlayer(entity.origin, [angles.x, bspYawToCsYaw(angles.y), angles.z], null, 'angles');
        return;
      }
      if (entity.index >= 0) {
        const relative = worldQuatMultiply(sourceAnglesToWorldQuat(entity.angles), worldQuatConjugate(sourceAnglesToWorldQuat(base)));
        system.host.setBrushRotation?.(entity.index, worldQuatToThreeEuler(relative));
      }
    },
    setAbsVelocity(entityIndex, velocity) {
      const entity = entityFor(entityIndex);
      if (!isFiniteSourceVector(velocity)) {
        options.log?.('VScript: 忽略非有限的 SetAbsVelocity');
        return;
      }
      const yup = sourceToYup(velocity);
      entity.set('velocity', yup);
      if (entity.isPlayer()) {
        options.onPlayerVelocity?.(yup);
      }
    },
    setScriptOverlayMaterial(entityIndex, material) {
      const entity = entityFor(entityIndex);
      const normalized = material && material.trim().length > 0 ? material : null;
      entity.set('scriptoverlaymaterial', normalized ?? '');
      if (entity.isPlayer()) {
        options.onScriptOverlay?.(normalized);
      }
    },
    setThinkFunction(entityIndex, funcName) {
      const entity = entityFor(entityIndex);
      if (entity.markedForDeletion) return;
      const token = (thinkTokens.get(entity) ?? 0) + 1;
      thinkTokens.set(entity, token);
      if (!funcName) {
        entity.setContextThink('vscript', null);
        return;
      }
      const schedule = (delay: number): void => {
        entity.setContextThink('vscript', (ent) => {
          if (ent.markedForDeletion || thinkTokens.get(ent) !== token || !runtimeRef) return;
          const result = runtimeRef.callFunction(entityIndex, funcName, []);
          options.onThinkResult?.(result);
          if (ent.markedForDeletion || thinkTokens.get(ent) !== token) return;
          if (!result.ok) return;
          const ret = result.value;
          let nextDelay = 0.1;
          if (typeof ret === 'number' && Number.isFinite(ret)) {
            if (ret < 0) return;
            nextDelay = Math.max(0.015, ret);
          }
          schedule(nextDelay);
        }, delay);
      };
      schedule(0.1);
    },
    log(message, entityIndex) {
      options.log?.(`[VScript ${entityIndex}] ${message}`);
    },
  };
  runtimeRef = createVScriptRuntime(adapter, { limits: options.limits, rng: options.rng });
  return runtimeRef;
}
