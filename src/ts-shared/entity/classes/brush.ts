/** brush 实体与可交互实体家族。对照 Source SDK 2013： */
import type { Entity, EntityClass } from '../base-entity.js';
import { parseVec3 } from '../map-data.js';
import { entityStartSolidRaw } from '../start-solid.js';
import { FIELD_FLOAT, FIELD_STRING, FIELD_VOID } from '../variant.js';
import { fire, fireValue, input } from './common.js';
import { registerClass } from './registry.js';

const SF_BUTTON = {
  DONTMOVE: 1,
  TOGGLE: 32,
  TOUCH_ACTIVATES: 256,
  DAMAGE_ACTIVATES: 512,
  USE_ACTIVATES: 1024,
  LOCKED: 2048,
  SPARK_IF_OFF: 4096,
  JIGGLE_ON_USE_LOCKED: 8192,
};

const TS_AT_BOTTOM = 0;
const TS_GOING_UP = 1;
const TS_AT_TOP = 2;
const TS_GOING_DOWN = 3;

// func_button
function moveButton(entity: Entity, target: 0 | 1, done: (e: Entity) => void): void {
  const movedir = entity.getRaw('movedir');
  const direction = movedir && !entity.hasSpawnFlags(SF_BUTTON.DONTMOVE)
    ? doorMoveDirection(parseVec3(movedir)) : null;
  const distance = doorMoveDistance(doorModelSize(entity.volumes), direction, entity.getNumber('lip', 4));
  if (!direction || distance <= 0) {
    entity.setThink(done, target ? 0.1 : 0);
    return;
  }
  const start = entity.getNumber('buttonProgress', 0);
  const duration = doorTravelSeconds(distance, entity.getNumber('speed', 40), target - start);
  const began = entity.runtime.now();
  const tick = (e: Entity): void => {
    const t = duration > 0 ? Math.min(1, (e.runtime.now() - began) / duration) : 1;
    const progress = start + (target - start) * t;
    e.set('buttonProgress', progress);
    e.runtime.host.setBrushOffset?.(e.index, doorMoveOffset(direction, distance, progress));
    if (t >= 1) done(e);
    else e.setThink(tick, 1 / 64);
  };
  entity.setThink(tick, Math.min(duration, 1 / 64));
}

function buttonReturn(entity: Entity): void {
  entity.set('toggleState', TS_GOING_DOWN);
  moveButton(entity, 0, (e) => {
    e.set('toggleState', TS_AT_BOTTOM);
    fire(e, 'OnOut', e.get<Entity | null>('activator') ?? null);
  });
}

function buttonActivate(entity: Entity, activator: Entity | null): void {
  entity.set('activator', activator);
  entity.set('toggleState', TS_GOING_UP);
  moveButton(entity, 1, (e) => {
    e.set('toggleState', TS_AT_TOP);
    fire(e, 'OnIn', e.get<Entity | null>('activator') ?? null);
    const stayPushed = e.getNumber('wait', 1) === -1 || e.hasSpawnFlags(SF_BUTTON.TOGGLE);
    if (!stayPushed) e.setThink(buttonReturn, e.getNumber('wait', 1));
  });
}

/** `CBaseButton::Press`（buttons.cpp:210-263）。 */
function press(entity: Entity, activator: Entity | null, code: 'press' | 'activate' | 'return'): void {
  const state = entity.getNumber('toggleState', TS_AT_BOTTOM);
  if (code === 'press' && (state === TS_GOING_UP || state === TS_GOING_DOWN)) return;
  if (code === 'activate' && (state === TS_GOING_UP || state === TS_AT_TOP)) return;
  if (code === 'return' && (state === TS_GOING_DOWN || state === TS_AT_BOTTOM)) return;
  if (entity.getBool('locked', false)) return; // locked 只播音，不发输出

  if ((code === 'press' && state === TS_AT_TOP) || (code === 'return' && (state === TS_AT_TOP || state === TS_GOING_UP))) {
    fire(entity, 'OnPressed', activator);
    buttonReturn(entity);
  } else if (code === 'press' || (code === 'activate' && (state === TS_AT_BOTTOM || state === TS_GOING_DOWN))) {
    fire(entity, 'OnPressed', activator);
    buttonActivate(entity, activator);
  }
}

export const FuncButtonClass: EntityClass = {
  name: 'func_button',
  base: 'base_toggle',
  brush: true,
  spawnFlags: SF_BUTTON,
  keyfields: [
    { name: 'wait', type: 'float', defaultValue: 0 },
    { name: 'speed', type: 'float', defaultValue: 0 },
    { name: 'lip', type: 'float', defaultValue: 0 },
    { name: 'health', type: 'int', defaultValue: 0 },
    { name: 'locked', type: 'bool', defaultValue: false },
  ],
  inputs: [
    { name: 'Lock', type: FIELD_VOID, handler: (e) => e.set('locked', true) },
    { name: 'Unlock', type: FIELD_VOID, handler: (e) => e.set('locked', false) },
    input('Press', FIELD_VOID, (e, d) => press(e, d.activator as Entity | null, 'press')),
    input('PressIn', FIELD_VOID, (e, d) => press(e, d.activator as Entity | null, 'activate')),
    input('PressOut', FIELD_VOID, (e, d) => press(e, d.activator as Entity | null, 'return')),
  ],
  outputs: [
    { name: 'OnDamaged', kind: 'event' },
    { name: 'OnPressed', kind: 'event' },
    { name: 'OnUseLocked', kind: 'event' },
    { name: 'OnIn', kind: 'event' },
    { name: 'OnOut', kind: 'event' },
  ],
  spawn: (e) => {
    if (e.getNumber('speed', 0) === 0) e.set('speed', 40);
    if (e.getNumber('wait', 0) === 0) e.set('wait', 1);
    if (e.getNumber('lip', 0) === 0) e.set('lip', 4);
    e.set('toggleState', TS_AT_BOTTOM);
    e.set('locked', e.hasSpawnFlags(SF_BUTTON.LOCKED));
  },
  use: (e, activator) => {
    if (e.getBool('locked', false)) {
      // OnUseLocked 带 0.5s 节流（buttons.cpp:495-507）
      const last = e.getNumber('lastUseLocked', -1);
      if (e.runtime.now() - last > 0.5) {
        e.set('lastUseLocked', e.runtime.now());
        fire(e, 'OnUseLocked', activator);
      }
      return;
    }
    press(e, activator, 'press');
  },
  // CBaseButton::Spawn 里 SetTouch(&CBaseButton::ButtonTouch)：只有 Touch，
  // 没有 StartTouch/EndTouch。touch 引擎每帧对接触中的实体调它，press 自带状态去重。
  touch: (e, other) => {
    if (!e.hasSpawnFlags(SF_BUTTON.TOUCH_ACTIVATES)) return;
    if (!other.isPlayer()) return;
    press(e, other, 'press');
  },
};

// func_door
const SF_DOOR_NO_AUTO_RETURN = 32;
const SF_DOOR_START_OPEN_OBSOLETE = 512;

/** 移动 brush 的动画步长（秒）：20ms 一次，与 tick 对齐；只影响平滑度，不影响总时长。 */
const MOVE_STEP_SECONDS = 1 / 1000;

// func_door 平移换算（Source SDK 2013 `game/server/doors.cpp`） `CBaseDoor::Spawn`：`AngleVectors(movedir)` →

/** 三维向量（只读入参；返回值为新数组）。 */
export type DoorVec3 = readonly [number, number, number];

/** `EntityBrushVolume` 的结构子集：Y-up 世界 AABB（这里只用 AABB）。 */
export interface DoorBrushBox {
  readonly mins: DoorVec3;
  readonly maxs: DoorVec3;
}

/** BSP `movedir` 角度（`pitch yaw roll`，度）→ Y-up 单位向量。 */
export function doorMoveDirection(angles: readonly number[] | null | undefined): [number, number, number] | null {
  if (!angles || angles.length < 3) return null;
  const pitchDeg = angles[0];
  const yawDeg = angles[1];
  if (!Number.isFinite(pitchDeg) || !Number.isFinite(yawDeg)) return null;
  const pitch = (pitchDeg * Math.PI) / 180;
  const yaw = (yawDeg * Math.PI) / 180;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const forward: [number, number, number] = [cp * cy, cp * sy, -sp];
  return [forward[1], forward[2], forward[0]];
}

/** 实体全部 brush 的并集尺寸（Y-up 世界 AABB 的 `max - min`）。 */
export function doorModelSize(volumes: readonly DoorBrushBox[] | null | undefined): [number, number, number] | null {
  if (!volumes || volumes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const volume of volumes) {
    const mins = volume?.mins;
    const maxs = volume?.maxs;
    if (!mins || !maxs) continue;
    for (let axis = 0; axis < 3; axis += 1) {
      const a = mins[axis];
      const b = maxs[axis];
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      if (axis === 0) {
        if (lo < minX) minX = lo;
        if (hi > maxX) maxX = hi;
      } else if (axis === 1) {
        if (lo < minY) minY = lo;
        if (hi > maxY) maxY = hi;
      } else {
        if (lo < minZ) minZ = lo;
        if (hi > maxZ) maxZ = hi;
      }
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ)) return null;
  return [maxX - minX, maxY - minY, maxZ - minZ];
}

/** Source 的 `DotProductAbs(m_vecMoveDir, vecOBB) - m_flLip`，结果钳到 `>= 0`。 */
export function doorMoveDistance(
  size: DoorVec3 | null | undefined,
  direction: DoorVec3 | null | undefined,
  lip: number,
): number {
  if (!size || !direction) return 0;
  const projection = Math.abs(direction[0] * size[0] + direction[1] * size[1] + direction[2] * size[2]);
  const lipValue = Number.isFinite(lip) ? lip : 0;
  const distance = projection - lipValue;
  return distance > 0 ? distance : 0;
}

/** Source `if (m_flSpeed == 0) m_flSpeed = 100`；非有限/负数同样回落到 100（HU/s）。 */
export function doorMoveSpeed(speed: number): number {
  return Number.isFinite(speed) && speed > 0 ? speed : 100;
}

/** 走一段进度需要的秒数：`distance * |deltaProgress| / speed`。 */
export function doorTravelSeconds(distance: number, speed: number, deltaProgress = 1): number {
  const travel = Number.isFinite(distance) ? Math.abs(distance) : 0;
  const delta = Number.isFinite(deltaProgress) ? Math.min(1, Math.max(0, Math.abs(deltaProgress))) : 1;
  return (travel * delta) / doorMoveSpeed(speed);
}

/** `progress`（0 = BSP 出生位 pos1，1 = pos2）对应的绝对位移（Y-up，HU）。 */
export function doorMoveOffset(
  direction: DoorVec3 | null | undefined,
  distance: number,
  progress: number,
): [number, number, number] {
  if (!direction) return [0, 0, 0];
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  const travel = (Number.isFinite(distance) ? distance : 0) * p;
  return [direction[0] * travel, direction[1] * travel, direction[2] * travel];
}

/** 把门板移到 `progress`（0 = 门洞 pos1，1 = 开位 pos2）。 */
function doorApplyOffset(entity: Entity, progress: number): void {
  const direction = entity.get<[number, number, number]>('doorMoveDir');
  const distance = entity.getNumber('doorMoveDistance', 0);
  entity.set('doorProgress', progress);
  entity.runtime.host.setBrushOffset?.(entity.index, doorMoveOffset(direction, distance, progress));
}

/** 20ms 步进推门，走完调用 `done`（Source `LinearMove` + `SetMoveDone`）。 */
function doorAnimate(entity: Entity, to: number, done: () => void): void {
  const from = entity.getNumber('doorProgress', 0);
  const duration = doorTravelSeconds(
    entity.getNumber('doorMoveDistance', 0),
    entity.getNumber('speed', 100),
    to - from,
  );
  if (!(duration > 0.05)) {
    doorApplyOffset(entity, to);
    done();
    return;
  }
  const startTime = entity.runtime.now();
  const step = (self: Entity): void => {
    const elapsed = self.runtime.now() - startTime;
    const t = Math.min(1, Math.max(0, Number.isFinite(elapsed) ? elapsed / duration : 1));
    doorApplyOffset(self, from + (to - from) * t);
    if (t < 1) self.setThink(step, MOVE_STEP_SECONDS);
    else done();
  };
  entity.setThink(step, 0);
}

/** `func_door` 的平移参数（Source `CBaseDoor::Spawn`，doors.cpp:1005-1130）。 */
function doorSetupMotion(entity: Entity, startOpen: boolean): boolean {
  entity.set('doorMotionReady', false);
  if (entity.classname !== 'func_door') return false;
  const label = `func_door #${entity.index}${entity.targetname ? ` (${entity.targetname})` : ''}`;
  const rawMovedir = entity.getRaw('movedir');
  if (rawMovedir === undefined || rawMovedir.trim() === '') {
    entity.runtime.log(`${label} 缺 movedir，回退 0.1s 隐藏近似`);
    return false;
  }
  const direction = doorMoveDirection(entity.get<[number, number, number]>('movedir'));
  if (!direction) {
    entity.runtime.log(`${label} movedir 非法，回退 0.1s 隐藏近似`);
    return false;
  }
  const size = doorModelSize(entity.volumes);
  if (!size || (size[0] === 0 && size[1] === 0 && size[2] === 0)) {
    entity.runtime.log(`${label} 无 brush 体积，回退 0.1s 隐藏近似`);
    return false;
  }
  const lip = entity.getNumber('lip', 0);
  const distance = doorMoveDistance(size, direction, lip);
  if (!(distance > 0)) {
    entity.runtime.log(`${label} 行程为 0（size=${size.join(',')} lip=${lip}），回退 0.1s 隐藏近似`);
    return false;
  }
  entity.set('doorMoveDir', direction);
  entity.set('doorMoveDistance', distance);
  entity.set('doorMotionReady', true);
  entity.set('doorProgress', startOpen ? 1 : 0);
  entity.runtime.host.setBrushEnabled?.(entity.index, true);
  if (startOpen) doorApplyOffset(entity, 1);
  return true;
}

function doorHitBottom(entity: Entity): void {
  entity.set('toggleState', TS_AT_BOTTOM);
  if (entity.hasSpawnFlags(SF_DOOR_START_OPEN_OBSOLETE)) fire(entity, 'OnFullyOpen', entity.get<Entity | null>('activator') ?? null);
  else fire(entity, 'OnFullyClosed', entity.get<Entity | null>('activator') ?? null);
}

function doorGoDown(entity: Entity): void {
  entity.set('toggleState', TS_GOING_DOWN);
  fire(entity, 'OnClose', entity);
  if (entity.getBool('doorMotionReady', false)) {
    doorAnimate(entity, 0, () => doorHitBottom(entity));
    return;
  }
  entity.setThink(doorHitBottom, 0.1);
  entity.runtime.host.setBrushEnabled?.(entity.index, true);
}

function doorHitTop(entity: Entity): void {
  entity.set('toggleState', TS_AT_TOP);
  if (!entity.hasSpawnFlags(SF_DOOR_NO_AUTO_RETURN)) {
    const wait = entity.getNumber('wait', 3);
    if (wait !== -1) entity.setThink(doorGoDown, wait);
  }
  if (entity.hasSpawnFlags(SF_DOOR_START_OPEN_OBSOLETE)) fire(entity, 'OnFullyClosed', entity);
  else fire(entity, 'OnFullyOpen', entity);
  // 真实平移的门到顶后仍然实心（碰撞 brush 已随位移走），只有回退的隐藏近似才需要「隐藏」。
  if (!entity.getBool('doorMotionReady', false)) entity.runtime.host.setBrushEnabled?.(entity.index, false);
}

function doorGoUp(entity: Entity): void {
  entity.set('toggleState', TS_GOING_UP);
  fire(entity, 'OnOpen', entity);
  if (entity.getBool('doorMotionReady', false)) doorAnimate(entity, 1, () => doorHitTop(entity));
  else entity.setThink(doorHitTop, 0.1);
}

export const FuncDoorClass: EntityClass = {
  name: 'func_door',
  base: 'base_toggle',
  brush: true,
  spawnFlags: {
    NO_AUTO_RETURN: SF_DOOR_NO_AUTO_RETURN,
    START_OPEN_OBSOLETE: SF_DOOR_START_OPEN_OBSOLETE,
    PTOUCH: 256,
    PUSE: 1024,
  },
  keyfields: [
    { name: 'wait', type: 'float', defaultValue: 3 },
    { name: 'speed', type: 'float', defaultValue: 100 },
    { name: 'lip', type: 'float', defaultValue: 0 },
    { name: 'locked', type: 'bool', defaultValue: false },
    // Source 的 `movedir` 是角度（`pitch yaw roll`），不是位移向量；由本文件的
    // `doorMoveDirection` 用 `AngleVectors` 的 forward 转成 Y-up 单位向量。默认值只为让 `get` 有形状，
    // 是否真的平移以 `getRaw('movedir')` 是否存在为准（缺键的门回退隐藏近似）。
    { name: 'movedir', type: 'vec3', defaultValue: [0, 0, 0] as [number, number, number] },
  ],
  inputs: [
    input('Open', FIELD_VOID, (e, d) => {
      const state = e.getNumber('toggleState', TS_AT_BOTTOM);
      if (state === TS_AT_TOP || state === TS_GOING_UP) return;
      if (e.getBool('locked', false)) return;
      e.set('activator', d.activator as Entity | null);
      doorGoUp(e);
    }),
    input('Close', FIELD_VOID, (e, d) => {
      // Close 不受锁限制（doors.cpp:821-825）
      if (e.getNumber('toggleState', TS_AT_BOTTOM) !== TS_AT_BOTTOM) {
        e.set('activator', d.activator as Entity | null);
        doorGoDown(e);
      }
    }),
    input('Toggle', FIELD_VOID, (e, d) => {
      if (e.getBool('locked', false)) return;
      const state = e.getNumber('toggleState', TS_AT_BOTTOM);
      e.set('activator', d.activator as Entity | null);
      if (state === TS_AT_BOTTOM) doorGoUp(e);
      else if (state === TS_AT_TOP) doorGoDown(e);
    }),
    { name: 'Lock', type: FIELD_VOID, handler: (e) => e.set('locked', true) },
    { name: 'Unlock', type: FIELD_VOID, handler: (e) => e.set('locked', false) },
    { name: 'SetSpeed', type: FIELD_FLOAT, key: 'speed' },
    { name: 'SetToggleState', type: FIELD_FLOAT, key: 'toggleState' },
  ],
  outputs: [
    { name: 'OnBlockedOpening', kind: 'event' },
    { name: 'OnBlockedClosing', kind: 'event' },
    { name: 'OnUnblockedOpening', kind: 'event' },
    { name: 'OnUnblockedClosing', kind: 'event' },
    { name: 'OnFullyClosed', kind: 'event' },
    { name: 'OnFullyOpen', kind: 'event' },
    { name: 'OnClose', kind: 'event' },
    { name: 'OnOpen', kind: 'event' },
    { name: 'OnLockedUse', kind: 'event' },
  ],
  spawn: (e) => {
    // 出生位置（Source `CBaseDoor::Spawn`）：`spawnpos=1` 与 START_OPEN_OBSOLETE=512 都让门出生在 pos2（开位）并停在 TS_AT_TOP；`spawnpos=0` 出生在 pos1（BSP 几何原位）。
    const rawSpawnpos = e.getRaw('spawnpos');
    const spawnpos = rawSpawnpos === undefined ? e.getNumber('spawnpos', 0) : Number.parseFloat(rawSpawnpos) || 0;
    const startOpen = spawnpos !== 0 || e.hasSpawnFlags(SF_DOOR_START_OPEN_OBSOLETE);
    e.set('toggleState', startOpen ? TS_AT_TOP : TS_AT_BOTTOM);
    e.set('locked', e.getBool('locked', false));
    // `func_door`：按 movedir/lip/speed 真实平移，出生即实心（开着的门也看得见、有碰撞）；
    // 拿不到方向或体积时回退「0.1s 后整块隐藏/显形」，并由 EntityGameplay 在出生时隐藏。
    // `func_door_rotating` / `func_water_analog` 共用本类的 spawn 与 inputs，但不参与平移。
    doorSetupMotion(e, startOpen);
  },
  use: (e, activator) => {
    if (e.getBool('locked', false)) { fire(e, 'OnLockedUse', activator); return; }
    // DoorTouch：按当前状态走 Open / Close
    const state = e.getNumber('toggleState', TS_AT_BOTTOM);
    e.set('activator', activator);
    if (state === TS_AT_BOTTOM) doorGoUp(e);
    else if (state === TS_AT_TOP) doorGoDown(e);
  },
};

// func_brush / func_wall_toggle（Enable/Disable/Toggle 三件套）
function brushSetEnabled(entity: Entity, enabled: boolean, applyHost = true): void {
  if (entity.getBool('brushOn', true) === enabled) return;
  entity.set('brushOn', enabled);
  entity.disabled = !enabled;
  if (applyHost) entity.runtime.host.setBrushEnabled?.(entity.index, enabled);
}

export const FuncBrushClass: EntityClass = {
  name: 'func_brush',
  base: 'base',
  brush: true,
  keyfields: [
    { name: 'StartDisabled', type: 'int', defaultValue: 0 },
    { name: 'Solidity', type: 'int', defaultValue: 0 },
    { name: 'solidbsp', type: 'bool', defaultValue: false },
    { name: 'excludednpc', type: 'string', defaultValue: '' },
    { name: 'invert_exclusion', type: 'bool', defaultValue: false },
  ],
  inputs: [
    { name: 'Enable', type: FIELD_VOID, handler: (e) => brushSetEnabled(e, true) },
    { name: 'Disable', type: FIELD_VOID, handler: (e) => brushSetEnabled(e, false) },
    input('Toggle', FIELD_VOID, (e) => brushSetEnabled(e, !e.getBool('brushOn', true))),
    { name: 'SetExcluded', type: FIELD_STRING, key: 'excludednpc' },
  ],
  spawn: (e) => {
    // 出生即关的规则只有一份：`src/ts-shared/entity/start-solid.ts`（逐字镜像 Rust `render_bundle::eval_entity_start_solid`）。
    brushSetEnabled(e, entityStartSolidRaw(e.classname, {
      spawnflags: e.getRaw('spawnflags'),
      startdisabled: e.getRaw('startdisabled'),
      spawnpos: e.getRaw('spawnpos'),
    }), false);
  },
};

export const FuncWallToggleClass: EntityClass = {
  name: 'func_wall_toggle',
  base: 'func_brush',
  brush: true,
  spawnFlags: { START_OFF: 1 },
  inputs: [{ name: 'Toggle', type: FIELD_VOID, handler: (e) => brushSetEnabled(e, !e.getBool('brushOn', true)) }],
};

// func_movelinear / func_rotating / func_breakable

/** func_movelinear 一个完整行程的时长（秒）。 */
function moveLinearDuration(entity: Entity): number {
  const distance = entity.getNumber('movedistance', 0);
  const speed = entity.getNumber('speed', 0);
  if (distance > 0 && speed > 0) return distance / speed;
  return 0.1;
}

/** `func_movelinear` 的移动方向（Y-up，单位向量）。 */
function moveLinearDirection(entity: Entity): [number, number, number] {
  const stored = entity.get<[number, number, number]>('movedir');
  const angles: [number, number, number] = stored && stored.length === 3 && stored.every(Number.isFinite)
    ? stored
    : [0, 0, 0];
  const pitch = (angles[0] * Math.PI) / 180;
  const yaw = (angles[1] * Math.PI) / 180;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const forward: [number, number, number] = [cp * cy, cp * sy, -sp];
  return [forward[1], forward[2], forward[0]];
}

/** 把 `progress`（0 = 关闭端 pos1，1 = 打开端 pos2）写成实体 brush 的绝对位移。 */
function moveLinearApplyOffset(entity: Entity, progress: number): void {
  const distance = entity.getNumber('movedistance', 0);
  const startPosition = entity.getNumber('startposition', 0);
  const [dx, dy, dz] = moveLinearDirection(entity);
  const offset = distance * (progress - startPosition);
  entity.set('moveLinearProgress', progress);
  entity.runtime.host.setBrushOffset?.(entity.index, [dx * offset, dy * offset, dz * offset]);
}

/** 用 `setThink` 每 20ms 推进一步；到点调用 `done`（Source `SetMoveDone` 的定时器语义）。 */
function moveLinearAnimate(entity: Entity, from: number, to: number, done: () => void): void {
  const duration = moveLinearDuration(entity) * Math.abs(to - from);
  entity.clearThink();
  entity.set('moveLinearGoal', to);
  entity.set('moveLinearDone', done);
  if (!(duration > 0)) {
    moveLinearApplyOffset(entity, to);
    done();
    return;
  }
  const startTime = entity.runtime.now();
  const step = (self: Entity): void => {
    const elapsed = self.runtime.now() - startTime;
    const t = Math.min(1, Math.max(0, Number.isFinite(elapsed) ? elapsed / duration : 1));
    moveLinearApplyOffset(self, from + (to - from) * t);
    if (t < 1) self.setThink(step, MOVE_STEP_SECONDS);
    else done();
  };
  entity.setThink(step, 0);
}

/** Open：状态机 TS_GOING_UP → TS_AT_TOP，走完才 fire OnFullyOpen（Source MoveDone 语义）。 */
function moveLinearOpen(entity: Entity, activator: Entity | null): void {
  const state = entity.getNumber('toggleState', TS_AT_BOTTOM);
  if (entity.getNumber('moveLinearProgress', 0) === 1 || (state === TS_GOING_UP && entity.getNumber('moveLinearGoal', 1) === 1)) return;
  entity.set('toggleState', TS_GOING_UP);
  entity.set('activator', activator);
  fire(entity, 'OnOpen', activator);
  const from = entity.getNumber('moveLinearProgress', entity.getNumber('startposition', 0));
  moveLinearAnimate(entity, from, 1, () => {
    entity.set('toggleState', TS_AT_TOP);
    // 到位输出以移动体自身为 !activator，发出 Open 的中继此时可能已经删除。
    fire(entity, 'OnFullyOpen', entity);
  });
}

/** Close：状态机 TS_GOING_DOWN → TS_AT_BOTTOM，走完才 fire OnFullyClosed。 */
function moveLinearClose(entity: Entity, activator: Entity | null): void {
  const state = entity.getNumber('toggleState', TS_AT_BOTTOM);
  if (entity.getNumber('moveLinearProgress', 0) === 0 || (state === TS_GOING_DOWN && entity.getNumber('moveLinearGoal', 0) === 0)) return;
  entity.set('toggleState', TS_GOING_DOWN);
  entity.set('activator', activator);
  fire(entity, 'OnClose', activator);
  const from = entity.getNumber('moveLinearProgress', entity.getNumber('startposition', 0));
  moveLinearAnimate(entity, from, 0, () => {
    entity.set('toggleState', TS_AT_BOTTOM);
    fire(entity, 'OnFullyClosed', entity);
  });
}

export const FuncMovelinearClass: EntityClass = {
  name: 'func_movelinear',
  base: 'base_toggle',
  brush: true,
  keyfields: [
    { name: 'movedir', type: 'vec3', defaultValue: [0, 0, 0] as [number, number, number] },
    { name: 'movedistance', type: 'float', defaultValue: 0 },
    { name: 'speed', type: 'float', defaultValue: 0 },
    { name: 'StartPosition', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    input('Open', FIELD_VOID, (e, d) => moveLinearOpen(e, d.activator as Entity | null)),
    input('Close', FIELD_VOID, (e, d) => moveLinearClose(e, d.activator as Entity | null)),
    input('Toggle', FIELD_VOID, (e, d) => {
      const state = e.getNumber('toggleState', TS_AT_BOTTOM);
      if (state === TS_AT_BOTTOM) moveLinearOpen(e, d.activator as Entity | null);
      else if (state === TS_AT_TOP) moveLinearClose(e, d.activator as Entity | null);
    }),
    input('SetSpeed', FIELD_FLOAT, (e, data) => {
      e.set('speed', data.value.float());
      const from = e.getNumber('moveLinearProgress', 0);
      const to = e.getNumber('moveLinearGoal', from);
      const done = e.get<() => void>('moveLinearDone');
      if (done && from !== to) moveLinearAnimate(e, from, to, done);
    }),
    {
      name: 'SetPosition',
      type: FIELD_FLOAT,
      handler: (e, data) => {
        const value = Math.min(1, Math.max(0, data.value.float()));
        const from = e.getNumber('moveLinearProgress', 0);
        e.set('toggleState', value > from ? TS_GOING_UP : TS_GOING_DOWN);
        moveLinearAnimate(e, from, value, () => {
          e.set('toggleState', value >= 1 ? TS_AT_TOP : TS_AT_BOTTOM);
          if (value !== from && (value === 1 || value === 0)) {
            fire(e, value === 1 ? 'OnFullyOpen' : 'OnFullyClosed', e);
          }
        });
      },
    },
  ],
  outputs: [
    { name: 'OnFullyOpen', kind: 'event' },
    { name: 'OnFullyClosed', kind: 'event' },
    { name: 'OnOpen', kind: 'event' },
    { name: 'OnClose', kind: 'event' },
  ],
  spawn: (e) => {
    // 出生姿态：BSP 几何固定在实体 origin；`StartPosition` 决定实体出生在 pos1(0) 还是
    // pos2(1)。
    // 无 `movedistance` 的自定义实体在这里是 0 偏移，不会产生额外几何写入。
    const startPosition = Math.min(1, Math.max(0, e.getNumber('startposition', 0)));
    e.set('moveLinearProgress', startPosition);
    e.set('toggleState', startPosition >= 0.5 ? TS_AT_TOP : TS_AT_BOTTOM);
    if (e.getNumber('movedistance', 0) > 0) moveLinearApplyOffset(e, startPosition);
  },
};

// 旋转驱动换算（Source SDK 2013）«func_rotating»：game/server/bmodels.cpp:673-692（轴）/ 718-731（maxspeed、START_ON）/ 971 （SetLocalAngularVelocity）/ 1097-1131（常速 think）/ 1229-1337（输入）。
export type RotatingVec3 = readonly [number, number, number];

const SF_ROTATE_START_ON = 1;
const SF_ROTATE_BACKWARDS = 2;
/** 名叫 Z_AXIS，实际是绕 Source X 轴。 */
const SF_ROTATE_Z_AXIS = 4;
/** 名叫 X_AXIS，实际是绕 Source Y 轴。 */
const SF_ROTATE_X_AXIS = 8;
const SF_ROTATE_ACCDCC = 16;
const SF_ROTATE_HURT = 32;
const SF_ROTATE_NOT_SOLID = 64;

const SF_ROTDOOR_START_OPEN_OBSOLETE = 1;
const SF_ROTDOOR_BACKWARDS = 2;
const SF_ROTDOOR_NONSOLID_TO_PLAYER = 4;
const SF_ROTDOOR_PASSABLE = 8;
const SF_ROTDOOR_ONEWAY = 16;
const SF_ROTDOOR_NO_AUTO_RETURN = 32;
const SF_ROTDOOR_ROLL = 64;
const SF_ROTDOOR_PITCH = 128;
const SF_ROTDOOR_PUSE = 256;
const SF_ROTDOOR_PTOUCH = 1024;
const SF_ROTDOOR_LOCKED = 2048;

/** «func_rotating» 的旋转轴（three 轴序，单位向量；BACKWARDS 已取负）。 */
export function funcRotatingAxis(spawnflags: number): [number, number, number] {
  const flags = Number.isFinite(spawnflags) ? spawnflags | 0 : 0;
  let axis: [number, number, number];
  if ((flags & SF_ROTATE_Z_AXIS) !== 0) axis = [0, 0, 1];
  else if ((flags & SF_ROTATE_X_AXIS) !== 0) axis = [1, 0, 0];
  else axis = [0, 1, 0];
  return (flags & SF_ROTATE_BACKWARDS) !== 0 ? [-axis[0], -axis[1], -axis[2]] : axis;
}

/** Source «fabs(maxspeed); if (== 0) 100»（bmodels.cpp:718-722）；非有限值同样回落 100（度/秒）。 */
export function rotatingSpeedLimit(maxspeed: number): number {
  if (!Number.isFinite(maxspeed) || maxspeed === 0) return 100;
  return Math.abs(maxspeed);
}

/** 累计角度（度）转弧度；非有限值按 0（避免把 NaN 写进渲染组）。 */
export function rotatingDegreesToRadians(degrees: number): number {
  return (Number.isFinite(degrees) ? degrees : 0) * (Math.PI / 180);
}

/** 单轴角位移 → three 欧拉角三元组（弧度）。 */
export function axisAngleEuler(
  axis: RotatingVec3 | null | undefined,
  radians: number,
): [number, number, number] {
  const angle = Number.isFinite(radians) ? radians : 0;
  if (!axis) return [0, 0, 0];
  return [
    (Number.isFinite(axis[0]) ? axis[0] : 0) * angle,
    (Number.isFinite(axis[1]) ? axis[1] : 0) * angle,
    (Number.isFinite(axis[2]) ? axis[2] : 0) * angle,
  ];
}

/** «func_door_rotating» 的旋转轴（three 轴序；BACKWARDS 已取负）。 */
export function rotDoorAxis(spawnflags: number): [number, number, number] {
  const flags = Number.isFinite(spawnflags) ? spawnflags | 0 : 0;
  let axis: [number, number, number];
  if ((flags & SF_ROTDOOR_ROLL) !== 0) axis = [0, 0, 1];
  else if ((flags & SF_ROTDOOR_PITCH) !== 0) axis = [1, 0, 0];
  else axis = [0, 1, 0];
  return (flags & SF_ROTDOOR_BACKWARDS) !== 0 ? [-axis[0], -axis[1], -axis[2]] : axis;
}

/** 旋转门速度（度/秒）：SDK «if (m_flSpeed == 0) 100»（doors.cpp:293-296）；负值/非有限回落 100。 */
export function rotDoorSpeed(speed: number): number {
  return Number.isFinite(speed) && speed > 0 ? speed : 100;
}

/** 旋转门在进度 «progress»（0 = 出生角，1 = 目标角）时的 three 欧拉角（弧度）。 */
export function rotDoorAngleEuler(
  axis: RotatingVec3 | null | undefined,
  distanceDegrees: number,
  progress: number,
): [number, number, number] {
  const distance = Number.isFinite(distanceDegrees) ? distanceDegrees : 0;
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  return axisAngleEuler(axis, rotatingDegreesToRadians(distance * p));
}

// func_rotating（持续旋转）

function rotatingApply(entity: Entity): void {
  const axis = entity.get<[number, number, number]>('rotatingAxis') ?? [0, 1, 0];
  const degrees = entity.getNumber('rotatingDegrees', 0);
  entity.runtime.host.setBrushRotation?.(entity.index, axisAngleEuler(axis, rotatingDegreesToRadians(degrees)));
}

/** 20ms 步进：先按「瞬时 / ACCDCC」语义推进速度，再按 speed*dt 积分角度。 */
function rotatingStep(entity: Entity): void {
  const now = entity.runtime.now();
  const last = entity.getNumber('rotatingLastTime', now);
  const dt = Math.min(0.25, Math.max(0, now - last));
  entity.set('rotatingLastTime', now);
  const maxspeed = entity.getNumber('rotatingMaxSpeed', 100);
  const friction = entity.getNumber('rotatingFanFriction', 1);
  let speed = entity.getNumber('rotatingSpeed', 0);
  const target = entity.getNumber('rotatingTarget', 0);
  if (entity.hasSpawnFlags(SF_ROTATE_ACCDCC)) {
    const sameDirection = speed === 0 || target === 0 || (speed > 0) === (target > 0);
    const perSecond = (sameDirection ? 0.2 : 0.1) * maxspeed * friction * 10;
    const delta = perSecond * dt;
    if (speed < target) speed = Math.min(target, speed + delta);
    else if (speed > target) speed = Math.max(target, speed - delta);
  } else {
    speed = target;
  }
  entity.set('rotatingSpeed', speed);
  // 连续转轴有明确的有向行程。先保留整圈和转向，再由物理层细分短弧。
  const start = entity.getNumber('rotatingDegrees', 0);
  const travel = speed * dt;
  if (!Number.isFinite(travel)) return;
  const steps = Math.max(1, Math.min(256, Math.ceil(Math.abs(travel) / 90)));
  for (let i = 1; i <= steps; i++) {
    const degrees = start + travel * i / steps;
    entity.set('rotatingDegrees', ((degrees % 360) + 360) % 360);
    rotatingApply(entity);
  }
  if (speed !== 0 || target !== 0) entity.setThink(rotatingStep, MOVE_STEP_SECONDS);
}

/** 启动 think 链；重复调用不会叠加（setThink 覆盖同一 thinkFn）。 */
function rotatingWake(entity: Entity): void {
  entity.set('rotatingLastTime', entity.runtime.now());
  entity.setThink(rotatingStep, 0);
}

function rotatingStart(entity: Entity): void {
  entity.set('rotatingTarget', entity.getNumber('rotatingMaxSpeed', 100));
  rotatingWake(entity);
}

function rotatingStop(entity: Entity): void {
  entity.set('rotatingTarget', 0);
  rotatingWake(entity);
}

/** Source 的 m_bReversed 落到轴上：翻转旋转方向，不改速度大小。 */
function rotatingSetDirection(entity: Entity, forward: boolean): void {
  const base = entity.get<[number, number, number]>('rotatingBaseAxis') ?? [0, 1, 0];
  const prev = entity.get<[number, number, number]>('rotatingAxis');
  const next = forward ? base : [-base[0], -base[1], -base[2]];
  // 轴反向时保留当前姿态，下一拍才开始反向积分。
  if (prev && prev.some((v, i) => v !== next[i])) entity.set('rotatingDegrees', -entity.getNumber('rotatingDegrees', 0));
  entity.set('rotatingAxis', next);
}

export const FuncRotatingClass: EntityClass = {
  name: 'func_rotating',
  base: 'base',
  brush: true,
  spawnFlags: {
    START_ON: SF_ROTATE_START_ON,
    BACKWARDS: SF_ROTATE_BACKWARDS,
    Z_AXIS: SF_ROTATE_Z_AXIS,
    X_AXIS: SF_ROTATE_X_AXIS,
    ACCDCC: SF_ROTATE_ACCDCC,
    HURT: SF_ROTATE_HURT,
    NOT_SOLID: SF_ROTATE_NOT_SOLID,
  },
  keyfields: [
    // Source 的 speed 键在 spawn 期被无条件清零（bmodels.cpp:744），真正的速度上限是 maxspeed；
    // fanfriction 按百分比 /100（0 → 1，bmodels.cpp:665-668）。
    { name: 'maxspeed', type: 'float', defaultValue: 0 },
    { name: 'fanfriction', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    input('Start', FIELD_VOID, (e) => rotatingStart(e)),
    input('Stop', FIELD_VOID, (e) => rotatingStop(e)),
    input('Reverse', FIELD_VOID, (e) => {
      const axis = e.get<[number, number, number]>('rotatingAxis') ?? [0, 1, 0];
      rotatingSetDirection(e, axis.some(v => v < 0));
      e.set('rotatingTarget', Math.abs(e.getNumber('rotatingSpeed', 0)));
      rotatingWake(e);
    }),
    input('Toggle', FIELD_VOID, (e) => {
      // bmodels.cpp:1327-1337：m_flSpeed > 0 才停；反向旋转时 Toggle 仍走「启动」。
      if (e.getNumber('rotatingSpeed', 0) > 0) rotatingStop(e);
      else rotatingStart(e);
    }),
    input('StartForward', FIELD_VOID, (e) => {
      rotatingSetDirection(e, true);
      rotatingStart(e);
    }),
    input('StartBackward', FIELD_VOID, (e) => {
      rotatingSetDirection(e, false);
      rotatingStart(e);
    }),
    input('SetSpeed', FIELD_FLOAT, (e, d) => {
      // bmodels.cpp:1300-1337：value 是比例（0..1），负值表示反向；clamp 后乘 maxspeed。
      const value = d.value.float();
      if (value !== 0) rotatingSetDirection(e, (value > 0) !== e.hasSpawnFlags(SF_ROTATE_BACKWARDS));
      const ratio = Number.isFinite(value) ? Math.min(1, Math.max(0, Math.abs(value))) : 0;
      e.set('rotatingTarget', ratio * e.getNumber('rotatingMaxSpeed', 100));
      rotatingWake(e);
    }),
  ],
  spawn: (e) => {
    const maxspeed = rotatingSpeedLimit(e.getNumber('maxspeed', 0));
    const rawFan = e.getRaw('fanfriction');
    const fan = rawFan === undefined ? 0 : Number.parseFloat(rawFan);
    e.set('rotatingMaxSpeed', maxspeed);
    e.set('rotatingFanFriction', Number.isFinite(fan) && fan > 0 ? fan / 100 : 1);
    // base 轴不含 BACKWARDS，供 StartForward/StartBackward/SetSpeed 切方向时复用。
    e.set('rotatingBaseAxis', funcRotatingAxis(e.spawnflags & ~SF_ROTATE_BACKWARDS));
    e.set('rotatingAxis', funcRotatingAxis(e.spawnflags));
    e.set('rotatingSpeed', 0);
    e.set('rotatingTarget', 0);
    e.set('rotatingDegrees', 0);
    e.set('rotatingLastTime', e.runtime.now());
    // START_ON：SDK 在 0.2s 后调一次 Use（bmodels.cpp:727-731），即从静止启动；
    // 无该旗标的实体保持静止，等 Start / Toggle 输入。
    if (e.hasSpawnFlags(SF_ROTATE_START_ON)) e.setThink(rotatingStart, 0.2);
  },
  use: (e) => {
    if (e.getNumber('rotatingSpeed', 0) > 0) rotatingStop(e);
    else rotatingStart(e);
  },
};

// func_door_rotating（按角度插值的旋转门）

function rotDoorApply(entity: Entity, progress: number): void {
  const a = entity.get<[number, number, number]>('rotDoorAngleA') ?? [0, 0, 0];
  const b = entity.get<[number, number, number]>('rotDoorAngleB') ?? [0, 0, 0];
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  entity.set('rotDoorProgress', p);
  entity.runtime.host.setBrushRotation?.(entity.index, [
    a[0] + (b[0] - a[0]) * p,
    a[1] + (b[1] - a[1]) * p,
    a[2] + (b[2] - a[2]) * p,
  ]);
}

/** 20ms 角度插值（SDK AngularMove：时长 = 角行程 / speed，subs.cpp:268-301）。 */
function rotDoorAnimate(entity: Entity, to: number, done: () => void): void {
  const from = entity.getNumber('rotDoorProgress', 0);
  const duration = doorTravelSeconds(
    entity.getNumber('rotDoorDistance', 0),
    rotDoorSpeed(entity.getNumber('speed', 100)),
    to - from,
  );
  if (!(duration > 0.05)) {
    rotDoorApply(entity, to);
    done();
    return;
  }
  const startTime = entity.runtime.now();
  const step = (self: Entity): void => {
    const elapsed = self.runtime.now() - startTime;
    const t = Math.min(1, Math.max(0, Number.isFinite(elapsed) ? elapsed / duration : 1));
    rotDoorApply(self, from + (to - from) * t);
    if (t < 1) self.setThink(step, MOVE_STEP_SECONDS);
    else done();
  };
  entity.setThink(step, 0);
}

function rotDoorHitTop(entity: Entity): void {
  entity.set('toggleState', TS_AT_TOP);
  // doors.cpp:1052-1059：START_OPEN_OBSOLETE 的物理开位在角度的「低端」，输出语义相反。
  const inverted = entity.hasSpawnFlags(SF_ROTDOOR_START_OPEN_OBSOLETE);
  fire(entity, inverted ? 'OnFullyClosed' : 'OnFullyOpen', entity);
  if (!entity.hasSpawnFlags(SF_ROTDOOR_NO_AUTO_RETURN)) {
    const wait = entity.getNumber('wait', 3);
    if (wait !== -1) entity.setThink(rotDoorGoDown, wait);
  }
}

function rotDoorHitBottom(entity: Entity): void {
  entity.set('toggleState', TS_AT_BOTTOM);
  const inverted = entity.hasSpawnFlags(SF_ROTDOOR_START_OPEN_OBSOLETE);
  fire(entity, inverted ? 'OnFullyOpen' : 'OnFullyClosed', entity);
}

function rotDoorGoUp(entity: Entity): void {
  if (entity.getNumber('toggleState', TS_AT_BOTTOM) === TS_AT_TOP) return;
  entity.set('toggleState', TS_GOING_UP);
  fire(entity, 'OnOpen', entity);
  rotDoorAnimate(entity, 1, () => rotDoorHitTop(entity));
}

function rotDoorGoDown(entity: Entity): void {
  entity.set('toggleState', TS_GOING_DOWN);
  fire(entity, 'OnClose', entity);
  rotDoorAnimate(entity, 0, () => rotDoorHitBottom(entity));
}

export const FuncDoorRotatingClass: EntityClass = {
  name: 'func_door_rotating',
  base: 'base_toggle',
  brush: true,
  spawnFlags: {
    START_OPEN_OBSOLETE: SF_ROTDOOR_START_OPEN_OBSOLETE,
    BACKWARDS: SF_ROTDOOR_BACKWARDS,
    NONSOLID_TO_PLAYER: SF_ROTDOOR_NONSOLID_TO_PLAYER,
    PASSABLE: SF_ROTDOOR_PASSABLE,
    ONEWAY: SF_ROTDOOR_ONEWAY,
    NO_AUTO_RETURN: SF_ROTDOOR_NO_AUTO_RETURN,
    ROTATE_ROLL: SF_ROTDOOR_ROLL,
    ROTATE_PITCH: SF_ROTDOOR_PITCH,
    PUSE: SF_ROTDOOR_PUSE,
    PTOUCH: SF_ROTDOOR_PTOUCH,
    LOCKED: SF_ROTDOOR_LOCKED,
  },
  keyfields: [
    { name: 'distance', type: 'float', defaultValue: 90 },
    { name: 'speed', type: 'float', defaultValue: 100 },
    { name: 'wait', type: 'float', defaultValue: 3 },
    { name: 'locked', type: 'bool', defaultValue: false },
  ],
  inputs: [
    input('Open', FIELD_VOID, (e, d) => {
      const state = e.getNumber('toggleState', TS_AT_BOTTOM);
      if (state === TS_AT_TOP || state === TS_GOING_UP) return;
      if (e.getBool('locked', false)) return;
      e.set('activator', d.activator as Entity | null);
      rotDoorGoUp(e);
    }),
    input('Close', FIELD_VOID, (e, d) => {
      // Close 不受锁限制（doors.cpp:821-825）。
      if (e.getNumber('toggleState', TS_AT_BOTTOM) === TS_AT_BOTTOM) return;
      e.set('activator', d.activator as Entity | null);
      rotDoorGoDown(e);
    }),
    input('Toggle', FIELD_VOID, (e, d) => {
      if (e.getBool('locked', false)) return;
      const state = e.getNumber('toggleState', TS_AT_BOTTOM);
      e.set('activator', d.activator as Entity | null);
      if (state === TS_AT_BOTTOM) rotDoorGoUp(e);
      else if (state === TS_AT_TOP) rotDoorGoDown(e);
    }),
    { name: 'Lock', type: FIELD_VOID, handler: (e) => e.set('locked', true) },
    { name: 'Unlock', type: FIELD_VOID, handler: (e) => e.set('locked', false) },
    // doors.cpp:888-891：InputSetSpeed 直接赋值（度/秒），负值同样写入。
    { name: 'SetSpeed', type: FIELD_FLOAT, key: 'speed' },
    { name: 'SetToggleState', type: FIELD_FLOAT, key: 'toggleState' },
  ],
  outputs: [
    { name: 'OnBlockedOpening', kind: 'event' },
    { name: 'OnBlockedClosing', kind: 'event' },
    { name: 'OnUnblockedOpening', kind: 'event' },
    { name: 'OnUnblockedClosing', kind: 'event' },
    { name: 'OnFullyClosed', kind: 'event' },
    { name: 'OnFullyOpen', kind: 'event' },
    { name: 'OnClose', kind: 'event' },
    { name: 'OnOpen', kind: 'event' },
    { name: 'OnLockedUse', kind: 'event' },
  ],
  spawn: (e) => {
    const flags = e.spawnflags;
    const axis = rotDoorAxis(flags);
    const rawDistance = e.getNumber('distance', 90);
    // 缺 distance 时 Source 会 angle1==angle2；这里 90° 兜底，保证开合有可见行程。
    const distance = Number.isFinite(rawDistance) && rawDistance !== 0 ? Math.abs(rawDistance) : 90;
    e.set('rotDoorDistance', distance);
    e.set('speed', rotDoorSpeed(e.getNumber('speed', 0)));
    e.set('locked', e.getBool('locked', false) || e.hasSpawnFlags(SF_ROTDOOR_LOCKED));
    const angle = axisAngleEuler(axis, rotatingDegreesToRadians(distance));
    const rawSpawnpos = e.getRaw('spawnpos');
    const spawnpos = rawSpawnpos === undefined ? e.getNumber('spawnpos', 0) : Number.parseFloat(rawSpawnpos) || 0;
    if (e.hasSpawnFlags(SF_ROTDOOR_START_OPEN_OBSOLETE)) {
      // doors.cpp:1376-1389：交换 angle1/angle2 并翻转 moveAng；AT_BOTTOM 落在物理开位，
      // Open 反而朝 angle2=出生角走（Source 旧式旗标的反转语义，按 SDK 原样复刻）。
      e.set('rotDoorAngleA', angle);
      e.set('rotDoorAngleB', [0, 0, 0]);
      e.set('toggleState', TS_AT_BOTTOM);
      e.set('rotDoorProgress', 0);
    } else if (spawnpos !== 0) {
      // doors.cpp:1390-1396：spawnpos=1 直接 Teleport 到 angle2 并停在 AT_TOP。
      e.set('rotDoorAngleA', [0, 0, 0]);
      e.set('rotDoorAngleB', angle);
      e.set('toggleState', TS_AT_TOP);
      e.set('rotDoorProgress', 1);
    } else {
      e.set('rotDoorAngleA', [0, 0, 0]);
      e.set('rotDoorAngleB', angle);
      e.set('toggleState', TS_AT_BOTTOM);
      e.set('rotDoorProgress', 0);
    }
    // 旋转门几何始终可见（不参与门的 0.1s 隐藏近似），EntityGameplay 据此跳过初态隐藏。
    e.set('brushRotationReady', true);
    e.set('activator', null);
    rotDoorApply(e, e.getNumber('rotDoorProgress', 0));
  },
  use: (e, activator) => {
    if (e.getBool('locked', false)) {
      fire(e, 'OnLockedUse', activator);
      return;
    }
    const state = e.getNumber('toggleState', TS_AT_BOTTOM);
    e.set('activator', activator);
    if (state === TS_AT_BOTTOM) rotDoorGoUp(e);
    else if (state === TS_AT_TOP) rotDoorGoDown(e);
  },
};

export const FuncBreakableClass: EntityClass = {
  name: 'func_breakable',
  base: 'base',
  brush: true,
  keyfields: [
    { name: 'health', type: 'int', defaultValue: 1 },
    { name: 'material', type: 'int', defaultValue: 0 },
    { name: 'explodemagnitude', type: 'float', defaultValue: 0 },
  ],
  spawn: (e) => {
    // 起始生命只决定承伤上限；零生命实体保持零血，后续 AddHealth 才能把它加回正值。
    e.set('maxHealth', Math.max(e.getNumber('health', 1), 1));
    e.set('broken', false);
  },
  inputs: [
    input('Break', FIELD_VOID, (e, d) => {
      breakBreakable(e, d.activator as Entity | null);
    }),
    {
      name: 'SetHealth',
      type: FIELD_FLOAT,
      handler: (e, d) => updateBreakableHealth(e, d.value.float(), d.activator as Entity | null),
    },
    {
      name: 'AddHealth',
      type: FIELD_FLOAT,
      handler: (e, d) => updateBreakableHealth(e, e.getNumber('health', 0) + d.value.float(), d.activator as Entity | null, true),
    },
    {
      name: 'RemoveHealth',
      type: FIELD_FLOAT,
      handler: (e, d) => updateBreakableHealth(e, e.getNumber('health', 0) - d.value.float(), d.activator as Entity | null, true),
    },
  ],
  outputs: [
    { name: 'OnBreak', kind: 'event' },
    { name: 'OnHealthChanged', kind: 'float' },
    { name: 'OnTakeDamage', kind: 'event' },
  ],
};

/** 破坏只发生一次；禁用 brush 碰撞/显隐，并同步清理挂接在它上面的视觉子模型（如 NPC/Boss 的 prop_dynamic）。 */
function breakBreakable(entity: Entity, activator: Entity | null): void {
  if (entity.getBool('broken', false)) return;
  entity.set('broken', true);
  entity.runtime.host.setBrushEnabled?.(entity.index, false);
  fire(entity, 'OnBreak', activator);
  if (entity.targetname) {
    const parentKey = entity.targetname.toLowerCase();
    for (const child of [...(entity.runtime.entList?.entities ?? [])]) {
      if (child === entity || child.markedForDeletion) continue;
      if (child.getString('parentname', '').trim().toLowerCase() !== parentKey) continue;
      const cls = child.classname.toLowerCase();
      if (
        cls.startsWith('prop_dynamic')
        || cls.startsWith('prop_physics')
        || cls.startsWith('env_sprite')
        || cls === 'info_particle_system'
      ) {
        child.kill();
      }
    }
  }
}

/** 与 `CBreakable::UpdateHealth` 对齐：变化时按最大生命归一化通知，非正生命触发破坏。 */
function updateBreakableHealth(
  entity: Entity,
  newHealth: number,
  activator: Entity | null,
  damage = false,
): void {
  if (entity.getBool('broken', false)) return;
  const oldHealth = entity.getNumber('health', 0);
  if (!Number.isFinite(newHealth) || newHealth === oldHealth) return;
  if (damage && newHealth < oldHealth) fire(entity, 'OnTakeDamage', activator);
  entity.set('health', newHealth);
  const maxHealth = entity.getNumber('maxHealth', 1);
  const ratio = Math.max(0, Math.min(1, newHealth / (maxHealth > 0 ? maxHealth : 1)));
  fireValue(entity, 'OnHealthChanged', ratio, activator);
  if (newHealth <= 0) breakBreakable(entity, activator);
}

/** 纯几何 / 无 I/O 的 brush 实体：仍注册为 brush 类，保证体积可查询。 */
const PLAIN_BRUSH = [
  'func_wall', 'func_illusionary',
  'func_areaportal', 'func_occluder', 'func_dustcloud',
  'func_precipitation', 'func_lod', 'func_ladderendpoint', 'func_buyzone',
  'func_bomb_target', 'func_hostage_rescue', 'func_nobuild', 'func_nogrenades',
  'func_smokevolume', 'func_soundscape', 'func_detail', 'func_viscluster',
  'func_instance', 'func_vehicleclip', 'func_clip_vphysics', 'func_guntarget',
];

// func_conveyor
export const FuncConveyorClass: EntityClass = {
  name: 'func_conveyor',
  base: 'base_toggle',
  brush: true,
  keyfields: [
    { name: 'movedir', type: 'vec3', defaultValue: [0, 0, 0] },
    { name: 'speed', type: 'float', defaultValue: 0 },
  ],
  inputs: [
    {
      name: 'ToggleDirection',
      type: FIELD_VOID,
      handler: (e) => {
        e.set('speed', -e.getNumber('speed', 0));
      },
    },
    { name: 'SetSpeed', type: FIELD_FLOAT, key: 'speed' },
  ],
  spawn: (e) => {
    const rawMovedir = e.getRaw('movedir');
    const dir = rawMovedir ? doorMoveDirection(parseVec3(rawMovedir)) : null;
    e.set('conveyorDir', dir ?? [0, 0, 1]);
  },
};

// path_track & func_tracktrain
const TRACKTRAIN_DT = 1 / 64;

function trackTrainEmitOffset(entity: Entity): void {
  const spawn = entity.spawnOrigin ?? entity.get<readonly [number, number, number]>('trainSpawnOrigin');
  if (!spawn) return;
  const dx = entity.origin[0] - spawn[0];
  const dy = entity.origin[1] - spawn[1];
  const dz = entity.origin[2] - spawn[2];
  // Entity.origin 与 spawnOrigin 均已由 parseMapData 换算为 Y-up 坐标。
  entity.runtime.host.setBrushOffset?.(entity.index, [dx, dy, dz]);
}

function trackTrainResolveTrack(entity: Entity, name: string): Entity | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const own = entity.get<Map<string, Entity>>('instanceTracks')?.get(trimmed.toLowerCase());
  if (own) return own.markedForDeletion ? null : own;
  return (entity.runtime.entList?.findFirstByName(trimmed) as Entity | null) ?? null;
}

function trackTrainStep(entity: Entity): void {
  if (entity.markedForDeletion || !entity.getBool('trainMoving', false)) {
    entity.clearThink();
    return;
  }
  const next = entity.get<Entity | null>('trainNextTrack');
  if (!next || next.markedForDeletion) {
    entity.set('trainMoving', false);
    entity.clearThink();
    return;
  }
  const speed = Math.abs(entity.getNumber('trainSpeed', 100));
  const now = entity.runtime.now();
  const elapsed = Math.max(0, now - entity.getNumber('trainLastTime', now));
  entity.set('trainLastTime', now);
  if (!(speed > 0)) {
    entity.setThink(() => trackTrainStep(entity), TRACKTRAIN_DT);
    return;
  }
  const dx = next.origin[0] - entity.origin[0];
  const nextY = next.origin[1] + entity.getNumber('height', 0);
  const dy = nextY - entity.origin[1];
  const dz = next.origin[2] - entity.origin[2];
  const dist = Math.hypot(dx, dy, dz);
  const move = speed * elapsed;
  if (dist <= move || dist <= 1e-4) {
    entity.origin = [next.origin[0], nextY, next.origin[2]];
    entity.set('trainCurrentTrack', next);
    const nextName = next.getString('target', '');
    const following = trackTrainResolveTrack(entity, nextName);
    entity.set('trainNextTrack', following);
    trackTrainEmitOffset(entity);
    next.fire('OnPass', entity, next);
    if (entity.markedForDeletion || !following || following === next) {
      entity.set('trainMoving', false);
      entity.clearThink();
      return;
    }
  } else {
    const k = move / dist;
    entity.origin = [
      entity.origin[0] + dx * k,
      entity.origin[1] + dy * k,
      entity.origin[2] + dz * k,
    ];
    trackTrainEmitOffset(entity);
  }
  entity.setThink(() => trackTrainStep(entity), TRACKTRAIN_DT);
}

function trackTrainStart(entity: Entity): void {
  const cur = entity.get<Entity | null>('trainCurrentTrack');
  let next = entity.get<Entity | null>('trainNextTrack');
  if (!next && cur) {
    next = trackTrainResolveTrack(entity, cur.getString('target', ''));
    entity.set('trainNextTrack', next);
  }
  if (!next) return;
  if (entity.getBool('trainMoving', false)) return;
  entity.set('trainLastTime', entity.runtime.now());
  entity.set('trainMoving', true);
  entity.setThink(() => trackTrainStep(entity), TRACKTRAIN_DT);
}

export const PathTrackClass: EntityClass = {
  name: 'path_track',
  base: 'point',
  keyfields: [
    { name: 'target', type: 'string', defaultValue: '' },
    { name: 'speed', type: 'float', defaultValue: 0 },
    { name: 'orientationtype', type: 'int', defaultValue: 1 },
    { name: 'altpath', type: 'string', defaultValue: '' },
  ],
  outputs: [{ name: 'OnPass', kind: 'event' }],
};

export const FuncTrackTrainClass: EntityClass = {
  name: 'func_tracktrain',
  base: 'base_toggle',
  brush: true,
  keyfields: [
    { name: 'target', type: 'string', defaultValue: '' },
    { name: 'speed', type: 'float', defaultValue: 100 },
    { name: 'startspeed', type: 'float', defaultValue: 0 },
    { name: 'height', type: 'float', defaultValue: 0 },
    { name: 'wheels', type: 'float', defaultValue: 50 },
    { name: 'orientationtype', type: 'int', defaultValue: 1 },
  ],
  inputs: [
    input('StartForward', FIELD_VOID, (e) => trackTrainStart(e)),
    input('StartBackward', FIELD_VOID, (e) => trackTrainStart(e)),
    input('Resume', FIELD_VOID, (e) => trackTrainStart(e)),
    input('Stop', FIELD_VOID, (e) => {
      e.set('trainMoving', false);
      e.clearThink();
    }),
    input('SetSpeed', FIELD_FLOAT, (e, d) => {
      const maxSpeed = Math.abs(e.getNumber('trainMaxSpeed', 100)) || 100;
      const frac = Math.min(1, Math.max(-1, d.value.float()));
      e.set('trainSpeed', Math.abs(frac) * maxSpeed);
      if (frac !== 0) trackTrainStart(e);
    }),
    input('SetSpeedReal', FIELD_FLOAT, (e, d) => {
      const spd = Math.abs(d.value.float());
      e.set('trainSpeed', spd);
      if (spd > 0) trackTrainStart(e);
    }),
    input('TeleportToPathTrack', FIELD_STRING, (e, d) => {
      const track = trackTrainResolveTrack(e, d.value.string());
      if (!track) return;
      e.origin = [track.origin[0], track.origin[1] + e.getNumber('height', 0), track.origin[2]];
      e.set('trainCurrentTrack', track);
      e.set('trainNextTrack', trackTrainResolveTrack(e, track.getString('target', '')));
      trackTrainEmitOffset(e);
      track.fire('OnPass', e, track);
    }),
  ],
  spawn: (e) => {
    const maxSpeed = Math.abs(e.getNumber('speed', 100)) || 100;
    const startSpeed = Math.abs(e.getNumber('startspeed', 0)) || maxSpeed;
    e.set('trainSpawnOrigin', [e.origin[0], e.origin[1], e.origin[2]] as const);
    e.set('trainMaxSpeed', maxSpeed);
    e.set('trainSpeed', startSpeed);
    e.set('trainMoving', false);
    e.set('trainCurrentTrack', null);
    e.set('trainNextTrack', null);
  },
  activate: (e) => {
    if (e.markedForDeletion) return;
    const first = trackTrainResolveTrack(e, e.getString('target', ''));
    if (!first) return;
    e.origin = [first.origin[0], first.origin[1] + e.getNumber('height', 0), first.origin[2]];
    e.set('trainCurrentTrack', first);
    e.set('trainNextTrack', trackTrainResolveTrack(e, first.getString('target', '')));
    trackTrainEmitOffset(e);
    first.fire('OnPass', e, first);
    // 轨道解析后才能起步。speed 是速度上限，单独设置它的列车仍需等待启动输入。
    if (e.getNumber('startspeed', 0) > 0) trackTrainStart(e);
  },
};

export function registerBrushClasses(): void {
  for (const cls of [
    FuncButtonClass, FuncDoorClass, FuncBrushClass, FuncWallToggleClass,
    FuncMovelinearClass, FuncRotatingClass, FuncBreakableClass, FuncConveyorClass,
    PathTrackClass, FuncTrackTrainClass,
  ]) registerClass(cls);
  // 旋转门有独立的角度状态机（doors.cpp CRotDoor），不能复用 func_door 的平移/0.1s 隐藏近似。
  registerClass(FuncDoorRotatingClass);
  registerClass({ ...FuncDoorClass, name: 'func_water_analog' });
  registerClass({ ...FuncButtonClass, name: 'func_rot_button' });
  registerClass({ ...FuncButtonClass, name: 'momentary_rot_button' });
  // 物理实体保留生命与破坏 I/O，继承同一份实现并补齐重力/运动开关输入（供浮空 Boss 等 physbox 使用）。
  const physboxInputs = [
    ...(FuncBreakableClass.inputs ?? []),
    input('DisableGravity', FIELD_VOID, (e) => e.set('gravityEnabled', false)),
    input('EnableGravity', FIELD_VOID, (e) => e.set('gravityEnabled', true)),
    input('DisableMotion', FIELD_VOID, (e) => e.set('motionEnabled', false)),
    input('EnableMotion', FIELD_VOID, (e) => e.set('motionEnabled', true)),
    input('Wake', FIELD_VOID, (e) => e.set('motionEnabled', true)),
  ];
  for (const name of ['func_physbox', 'func_physbox_multiplayer']) {
    registerClass({
      ...FuncBreakableClass,
      name,
      base: FuncBreakableClass.name,
      inputs: physboxInputs,
      spawn: (e) => {
        FuncBreakableClass.spawn?.(e);
        e.set('movetypePhysics', true);
      },
    });
  }
  registerClass({
    name: 'func_dustmotes', base: 'base', brush: true,
    inputs: [
      input('TurnOn', FIELD_VOID, e => e.runtime.host.setSmokeActive?.(e.index, true)),
      input('TurnOff', FIELD_VOID, e => e.runtime.host.setSmokeActive?.(e.index, false)),
    ],
  });
  for (const name of PLAIN_BRUSH) registerClass({ name, base: 'base', brush: true });
}
