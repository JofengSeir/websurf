/** 地图物理推进器：把 `phys_thruster` 的开关与 `AddOutput force|angles` 归并为宿主可施加的状态。 */
import type { Entity, EntityClass } from '../base-entity.js';
import type { ThrusterState, Vec3 } from '../types.js';
import { FIELD_STRING, FIELD_VOID } from '../variant.js';
import { input } from './common.js';
import { registerClass } from './registry.js';

/** `phys_thruster` 的 Start On 位；地图脚本驱动的推进器不带此位，出生时保持关闭。 */
export const SF_THRUSTER_START_ON = 0x0001;
/** `SF_THRUST_FORCE`：把推力施加为线性力。 */
export const SF_THRUSTER_FORCE = 0x0002;
/** `SF_THRUST_TORQUE`：把推力施加为绕附着点偏移产生的扭矩。 */
export const SF_THRUSTER_TORQUE = 0x0004;
/** `SF_THRUST_LOCAL_ORIENTATION`：方向随附着实体的当前朝向旋转。 */
export const SF_THRUSTER_LOCAL_ORIENTATION = 0x0008;
/** `SF_THRUST_MASS_INDEPENDENT`：Source 中用于按质量放大推力；本实现对驱动物体统一使用归一化加速度。 */
export const SF_THRUSTER_MASS_INDEPENDENT = 0x0010;
/** `SF_THRUST_IGNORE_POS`：忽略推进器相对附着实体的偏移，不产生扭矩。 */
export const SF_THRUSTER_IGNORE_POS = 0x0020;

function finiteAngles(raw: unknown): Vec3 {
  if (!Array.isArray(raw)) return [0, 0, 0];
  const component = (i: number): number => (Number.isFinite(raw[i]) ? raw[i] : 0);
  return [component(0), component(1), component(2)];
}

/** 有意义的状态快照，用于过滤重复的宿主回调；数组必须复制，避免外部改写内部记录。 */
interface ThrusterSnapshot {
  active: boolean;
  force: number;
  angles: Vec3;
  flags: number;
  /** 生效的依附目标名（`attach1` 优先，其次 `parentname`）；它变化时宿主必须重新解析依附目标。 */
  attach: string;
}

const published = new WeakMap<Entity, ThrusterSnapshot>();

function sameSnapshot(a: ThrusterSnapshot, b: ThrusterSnapshot): boolean {
  return (
    a.active === b.active &&
    a.force === b.force &&
    a.flags === b.flags &&
    a.angles[0] === b.angles[0] &&
    a.angles[1] === b.angles[1] &&
    a.angles[2] === b.angles[2] &&
    a.attach === b.attach
  );
}

/** `angles` 是 Source 的欧拉角 `[pitch, yaw, roll]`（度），只取 pitch/yaw 求推进方向，roll 不影响向量。 */
export function thrusterDirection(angles: readonly number[] | null | undefined): Vec3 {
  if (!angles || angles.length < 2) return [0, 0, 0];
  const pitchDeg = angles[0];
  const yawDeg = angles[1];
  if (!Number.isFinite(pitchDeg) || !Number.isFinite(yawDeg)) return [0, 0, 0];
  const pitch = (pitchDeg * Math.PI) / 180;
  const yaw = (yawDeg * Math.PI) / 180;
  const cp = Math.cos(pitch);
  const forward: [number, number, number] = [cp * Math.cos(yaw), cp * Math.sin(yaw), -Math.sin(pitch)];
  // BSP 的 Source Z-up 向量转项目的 Y-up `[y, z, x]`。
  return [forward[1], forward[2], forward[0]];
}

function syncThruster(entity: Entity, active: boolean): void {
  const force = entity.getNumber('force', 0);
  const angles = finiteAngles(entity.angles);
  const flags = entity.spawnflags;
  const attach = (entity.getString('attach1', '') || entity.getString('parentname', '')).trim();
  // 这些字段是脚本/宿主读取合并结果及依附对象的稳定入口；entity.angles 仍是原始欧拉角。
  entity.set('thrusteractive', active);
  entity.set('thrusterforce', force);
  entity.set('thrusterangles', angles);
  entity.set('thrusterflags', flags);
  entity.set('thrusterattach', attach);
  const next: ThrusterSnapshot = { active, force, angles, flags, attach };
  const previous = published.get(entity);
  if (previous && sameSnapshot(previous, next)) return;
  // 先记录再回调：宿主在回调里回读或重入相同输入时不会收到重复状态。
  published.set(entity, { active, force, angles: [angles[0], angles[1], angles[2]], flags, attach });
  const state: ThrusterState = { active, force, angles: [angles[0], angles[1], angles[2]], flags };
  entity.runtime.host.setThruster?.(entity.index, state);
}

/** `AddOutput` 复用实体的 keyValue 解析与副作用；状态键没有独立 datamap 入口。 */
function addOutput(entity: Entity, raw: string): void {
  const split = raw.indexOf(' ');
  if (split < 0) {
    entity.runtime.log('AddOutput input fired with bad string');
    return;
  }
  const key = raw.slice(0, split);
  const value = raw.slice(split + 1).replace(/:/g, ',');
  entity.keyValue(key, value);
  // angles 由 Entity.keyValue 直接写进 entity.angles；force 写进 keyfield，二者在此合流。
  syncThruster(entity, entity.getBool('thrusteractive', false));
}

/** 点实体。`force` 是标量，方向取 `angles`；出生时按 Start On 位发布初态，此后只在有效状态变化时通知宿主。 */
export const PhysThrusterClass: EntityClass = {
  name: 'phys_thruster',
  base: 'point',
  keyfields: [
    { name: 'force', type: 'float', defaultValue: 0 },
    { name: 'attach1', type: 'string', defaultValue: '' },
    { name: 'parentname', type: 'string', defaultValue: '' },
  ],
  inputs: [
    input('Activate', FIELD_VOID, (e) => syncThruster(e, true)),
    input('Deactivate', FIELD_VOID, (e) => syncThruster(e, false)),
    input('AddOutput', FIELD_STRING, (e, d) => addOutput(e, d.value.string())),
  ],
  spawn: (e) => {
    syncThruster(e, e.hasSpawnFlags(SF_THRUSTER_START_ON));
  },
};

export function registerThrusterClasses(): void {
  registerClass(PhysThrusterClass);
}
