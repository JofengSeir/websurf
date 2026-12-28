import type { Entity, EntityClass } from '../base-entity.js';
import type { Vec3 } from '../types.js';
import { FIELD_FLOAT, FIELD_STRING, FIELD_VOID } from '../variant.js';
import { fire, input } from './common.js';
import {
  interpolateBrushEuler, offsetBetween, sourceAnglesDeg, sourceAnglesToWorldQuat, threeEulerToWorldQuat,
  worldQuatConjugate, worldQuatMultiply, worldQuatToThreeEuler, worldVec3, type WorldEulerRad,
} from '../../coords.js';

const NO_PITCH = 1, NO_CONTROL = 2, FIXED_ORIENTATION = 16;
const DISABLED = 1, ALT_REVERSE = 4, DISABLE_CONTROL = 8, TELEPORT = 16, ALTERNATE = 0x8000;
const MOVEMENT_STEP = 0.001;

function resolve(train: Entity, name: string): Entity | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  const track = train.get<Map<string, Entity>>('instanceTracks')?.get(key)
    ?? train.runtime.entList?.findFirstByName(key);
  return track && track.classname === 'path_track' && !track.markedForDeletion ? track : null;
}

function neighbor(train: Entity, node: Entity, reverse: boolean): Entity | null {
  if (node.getBool('alternate', node.hasSpawnFlags(ALTERNATE)) && node.hasSpawnFlags(ALT_REVERSE) === reverse) {
    const alt = resolve(train, node.getString('altpath'));
    if (alt) return alt;
  }
  if (!reverse) return resolve(train, node.getString('target'));
  // 倒车时优先使用同一模板的反向链接。仅在首次反查节点时扫描。
  // 外部轨道可被多个模板实例共用，不能把某一批的来路写到公共节点。
  const local = train.get<Map<string, Entity>>('instanceTracks');
  let links = train.get<WeakMap<Entity, Entity>>('reverseLinks');
  if (!links) train.set('reverseLinks', links = new WeakMap());
  const previous = links.get(node);
  if (previous && !previous.markedForDeletion) return previous;
  const tracks = train.runtime.entList?.entities ?? [];
  for (const candidates of local?.size ? [local.values(), tracks] : [tracks]) {
    for (const other of candidates) {
      if (other === node || other.markedForDeletion || other.classname !== 'path_track') continue;
      if (resolve(train, other.getString('target')) === node || resolve(train, other.getString('altpath')) === node) {
        links.set(node, other);
        return other;
      }
    }
  }
  return null;
}

function blocked(track: Entity | null): boolean {
  return !track || track.markedForDeletion || track.getBool('pathDisabled', track.hasSpawnFlags(DISABLED));
}

function atHeight(train: Entity, node: Entity): Vec3 {
  return [node.origin[0], node.origin[1] + train.getNumber('height'), node.origin[2]];
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function facePath(train: Entity, a: Vec3, b: Vec3, reverse: boolean): WorldEulerRad | null {
  const sign = reverse ? -1 : 1;
  const x = sign * (b[0] - a[0]), y = sign * (b[1] - a[1]), z = sign * (b[2] - a[2]);
  const flat = Math.hypot(x, z);
  if (flat < 1e-6) return null;
  const pitch = train.hasSpawnFlags(NO_PITCH) ? 0 : -Math.atan2(y, flat);
  return worldQuatToThreeEuler(sourceAnglesToWorldQuat(sourceAnglesDeg(
    pitch * 180 / Math.PI, Math.atan2(x, z) * 180 / Math.PI, 0,
  )));
}

function nodeFacing(train: Entity, node: Entity, reverse: boolean, fallback: WorldEulerRad): WorldEulerRad {
  if (node.getNumber('orientationtype', 1) === 2) {
    const [pitch, yaw, roll] = node.angles;
    return worldQuatToThreeEuler(sourceAnglesToWorldQuat(sourceAnglesDeg(train.hasSpawnFlags(NO_PITCH) ? 0 : pitch, yaw, roll)));
  }
  const next = neighbor(train, node, reverse);
  return next ? facePath(train, node.origin, next.origin, reverse) ?? fallback : fallback;
}

function orient(train: Entity, from: Entity, to: Entity, reverse: boolean): void {
  const mode = train.getNumber('orientationtype', 1);
  if (train.hasSpawnFlags(FIXED_ORIENTATION) || mode === 0) return;
  let facing: WorldEulerRad | Vec3 | null;
  if (mode === 1) {
    // 轮距沿轨道量取，前端能越过当前段，倒车时车头仍朝正向。
    const span = train.getNumber('wheels', 50);
    let left = span > 0 ? span : 100;
    let node = to, start = train.origin, end = atHeight(train, node);
    for (let n = 0; n < 64; n++) {
      const len = distance(start, end);
      if (len >= left) {
        end = [0, 1, 2].map(i => start[i] + (end[i] - start[i]) * left / len) as Vec3;
        break;
      }
      const following = neighbor(train, node, reverse);
      if (!following || following === node || following.hasSpawnFlags(TELEPORT)) break;
      left -= len;
      node = following;
      start = end;
      end = atHeight(train, node);
    }
    facing = facePath(train, train.origin, end, reverse);
  } else {
    const fallback = facePath(train, from.origin, to.origin, reverse)
      ?? worldQuatToThreeEuler(sourceAnglesToWorldQuat(train.spawnAngles ?? train.angles));
    const t = Math.min(1, distance(atHeight(train, from), train.origin) / Math.max(1e-6, distance(from.origin, to.origin)));
    facing = interpolateBrushEuler(nodeFacing(train, from, reverse, fallback), nodeFacing(train, to, reverse, fallback),
      mode === 3 ? t * t * (3 - 2 * t) : t);
  }
  if (!facing) return;
  const old = train.get<Vec3>('trainFacing');
  if (old && facing.every((angle, i) => Math.abs(angle - old[i]) < 1e-8)) return;
  train.set('trainFacing', facing);
  const relative = worldQuatMultiply(threeEulerToWorldQuat(facing),
    worldQuatConjugate(sourceAnglesToWorldQuat(train.spawnAngles ?? train.angles)));
  train.runtime.host.setBrushRotation?.(train.index, worldQuatToThreeEuler(relative));
}

function publish(train: Entity): void {
  if (train.spawnOrigin) train.runtime.host.setBrushOffset?.(train.index,
    offsetBetween(worldVec3(...train.spawnOrigin), worldVec3(...train.origin)));
}

function arrive(train: Entity, node: Entity, teleport = false): void {
  train.set('trainCurrentTrack', node);
  train.set('trainNextTrack', null);
  train.origin = teleport ? [...node.origin] : atHeight(train, node);
  publish(train);
  if (teleport) {
    fire(node, 'OnTeleport', train);
    return;
  }
  if (node.hasSpawnFlags(DISABLE_CONTROL)) train.set('noControl', true);
  const speed = Math.abs(node.getNumber('speed'));
  if (speed && train.getBool('noControl')) train.set('trainSpeed', speed);
  fire(node, 'OnPass', train);
}

function stop(train: Entity): void {
  train.set('trainMoving', false);
  train.clearThink();
}

function setReverse(train: Entity, reverse: boolean): void {
  if (reverse === train.getBool('trainReverse')) return;
  const from = train.get<Entity>('trainCurrentTrack'), to = train.get<Entity>('trainNextTrack');
  // 段中反向只交换端点，不把车瞬移到节点。
  if (from && to) {
    train.set('trainCurrentTrack', to);
    train.set('trainNextTrack', from);
  }
  train.set('trainReverse', reverse);
}

function step(train: Entity): void {
  if (train.markedForDeletion || !train.getBool('trainMoving')) return stop(train);
  const now = train.runtime.now();
  let remaining = Math.max(0, now - train.getNumber('trainLastTime', now));
  train.set('trainLastTime', now);
  const reverse = train.getBool('trainReverse');
  // 到站后用剩余时间继续走，节点限速从到达时生效。限制重合点和传送回路。
  for (let hops = 0; remaining > 1e-9; hops++) {
    const from = train.get<Entity>('trainCurrentTrack');
    if (!from || from.markedForDeletion || hops >= 128) return stop(train);
    const to = train.get<Entity>('trainNextTrack') ?? neighbor(train, from, reverse);
    const speed = train.getNumber('trainSpeed');
    if (!to || to === from || blocked(to) || !(speed > 0)) return stop(train);
    const target = atHeight(train, to);
    const length = distance(train.origin, target);
    const teleport = to.hasSpawnFlags(TELEPORT);
    if (!teleport && length > speed * remaining + 1e-7) {
      train.set('trainNextTrack', to);
      const k = speed * remaining / length;
      for (let i = 0; i < 3; i++) train.origin[i] += (target[i] - train.origin[i]) * k;
      publish(train);
      orient(train, from, to, reverse);
      break;
    }
    arrive(train, to, teleport);
    orient(train, from, to, reverse);
    fire(train, 'OnNextPoint', to);
    if (!teleport) remaining -= length / speed;
    if (!neighbor(train, to, reverse)) return stop(train);
  }
  train.setThink(step, MOVEMENT_STEP);
}

function drive(train: Entity, speed: number): void {
  if (!(speed > 0)) return stop(train);
  train.set('trainSpeed', speed);
  if (train.getBool('trainMoving') || !train.get<Entity>('trainCurrentTrack')) return;
  train.set('trainLastTime', train.runtime.now());
  train.set('trainMoving', true);
  train.setThink(step, MOVEMENT_STEP);
  fire(train, 'OnStart', train);
}

function maxSpeed(e: Entity): number { return e.getNumber('trainMaxSpeed', 100); }

export const PathTrackClass: EntityClass = {
  name: 'path_track', base: 'point',
  keyfields: [
    { name: 'target', type: 'string', defaultValue: '' },
    { name: 'speed', type: 'float', defaultValue: 0 },
    { name: 'orientationtype', type: 'int', defaultValue: 1 },
    { name: 'altpath', type: 'string', defaultValue: '' },
  ],
  inputs: [
    input('EnablePath', FIELD_VOID, e => e.set('pathDisabled', false)),
    input('DisablePath', FIELD_VOID, e => e.set('pathDisabled', true)),
    input('TogglePath', FIELD_VOID, e => e.set('pathDisabled', !blocked(e))),
    input('EnableAlternatePath', FIELD_VOID, e => e.set('alternate', true)),
    input('DisableAlternatePath', FIELD_VOID, e => e.set('alternate', false)),
    input('ToggleAlternatePath', FIELD_VOID, e => e.set('alternate', !e.getBool('alternate', e.hasSpawnFlags(ALTERNATE)))),
    input('InPass', FIELD_VOID, (e, d) => fire(e, 'OnPass', d.activator as Entity | null)),
    input('InTeleport', FIELD_VOID, (e, d) => fire(e, 'OnTeleport', d.activator as Entity | null)),
  ],
  outputs: [{ name: 'OnPass', kind: 'event' }, { name: 'OnTeleport', kind: 'event' }],
};

export const FuncTrackTrainClass: EntityClass = {
  name: 'func_tracktrain', base: 'base_toggle', brush: true,
  keyfields: [
    { name: 'target', type: 'string', defaultValue: '' },
    { name: 'speed', type: 'float', defaultValue: 100 },
    { name: 'startspeed', type: 'float', defaultValue: 0 },
    { name: 'height', type: 'float', defaultValue: 0 },
    { name: 'wheels', type: 'float', defaultValue: 50 },
    { name: 'orientationtype', type: 'int', defaultValue: 1 },
  ],
  inputs: [
    input('StartForward', FIELD_VOID, e => { setReverse(e, false); drive(e, maxSpeed(e)); }),
    input('StartBackward', FIELD_VOID, e => { setReverse(e, true); drive(e, maxSpeed(e)); }),
    input('Reverse', FIELD_VOID, e => setReverse(e, !e.getBool('trainReverse'))),
    input('Resume', FIELD_VOID, e => drive(e, e.getNumber('trainSpeed', maxSpeed(e)))),
    input('Stop', FIELD_VOID, stop),
    input('Toggle', FIELD_VOID, e => drive(e, e.getBool('trainMoving') ? 0 : maxSpeed(e))),
    input('SetSpeed', FIELD_FLOAT, (e, d) => drive(e, maxSpeed(e) * Math.min(1, d.value.float()))),
    input('SetSpeedDir', FIELD_FLOAT, (e, d) => {
      const value = d.value.float();
      setReverse(e, value < 0);
      drive(e, maxSpeed(e) * Math.min(1, Math.abs(value)));
    }),
    input('SetSpeedReal', FIELD_FLOAT, (e, d) => drive(e, Math.min(maxSpeed(e), d.value.float()))),
    input('TeleportToPathTrack', FIELD_STRING, (e, d) => {
      const node = resolve(e, d.value.string());
      if (!node) return;
      arrive(e, node, true);
      const reverse = e.getBool('trainReverse');
      const next = neighbor(e, node, reverse);
      if (next) orient(e, node, next, reverse);
    }),
  ],
  outputs: [{ name: 'OnStart', kind: 'event' }, { name: 'OnNextPoint', kind: 'event' }],
  spawn: e => {
    const max = Math.abs(e.getNumber('speed', 100)) || 100;
    e.set('trainMaxSpeed', max);
    e.set('trainSpeed', Math.abs(e.getNumber('startspeed')) || max);
    e.set('noControl', e.hasSpawnFlags(NO_CONTROL));
  },
  activate: e => {
    const first = resolve(e, e.getString('target'));
    if (!first || e.markedForDeletion) return;
    arrive(e, first);
    const next = neighbor(e, first, false);
    if (next) orient(e, first, next, false);
    if (e.getNumber('startspeed') > 0 || (first.getNumber('speed') && e.getBool('noControl'))) {
      drive(e, e.getNumber('trainSpeed'));
    }
  },
};
