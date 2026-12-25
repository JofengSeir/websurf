/** 传送门数据在 TS 侧的解析与判定实现：把 `BspProcessor::parse_teleports` 产出的 JSON 拆成「目的地表 + 触发器表」，并给出三种触发模式的进入判定。 */

import type { Vec3 } from '../physics/math/vec3.js';
import { type WasmTeleportReport } from './types.js';
import { bspYawToCsYaw } from '../../ts-shared/phys/angles.js';

const TRIGGER_RADIUS = 64;
const TRIGGER_COOLDOWN = 0.5;

export type TeleportTriggerMode =
  | 'every-frame'
  | 'start-touch'
  | 'start-touch-grounded';

export interface TeleportDestination {
  index: number;
  targetname: string;
  origin: Vec3;
  angles: [number, number, number];
  yaw: number;
}

export interface TeleportTrigger {
  index: number;
  classname: string;
  target: string;
  origin: Vec3;
  model: string | null;
  mins: Vec3 | null;
  maxs: Vec3 | null;
  planes?: { normal: Vec3; dist: number }[] | null;
  destIndex: number;
  spawnflags: number;
  startDisabled: boolean;
}

export class TeleportManager {
  private readonly triggers: TeleportTrigger[] = [];
  private readonly destinations: TeleportDestination[] = [];
  private cooldown = 0;
  private readonly insideStates: boolean[];
  private triggerMode: TeleportTriggerMode = 'start-touch';
  private groundedFrames = 0;
  private groundedFramesRequired = 1;

  constructor(wasmJson: string) {
    const data: WasmTeleportReport = JSON.parse(wasmJson);

    for (const d of data.teleports) {
      this.destinations.push({
        index: d.index,
        targetname: d.targetname,
        origin: { x: d.origin[0], y: d.origin[1], z: d.origin[2] },
        angles: d.angles,
        yaw: bspYawToCsYaw(d.angles[1]),
      });
    }

    // 与 Rust TeleportManager::check 对齐：同名目的地按实体顺序取首个（并非末个），
    // 名字比较忽略 ASCII 大小写。
    const destByName = new Map<string, number>();
    this.destinations.forEach((d, i) => {
      const key = d.targetname.toLowerCase();
      if (key.trim() && !destByName.has(key)) destByName.set(key, i);
    });

    for (const t of data.triggers) {
      const destIdx = destByName.get(t.target.toLowerCase()) ?? -1;
      this.triggers.push({
        index: t.index,
        classname: t.classname,
        target: t.target,
        origin: { x: t.origin[0], y: t.origin[1], z: t.origin[2] },
        model: t.model,
        mins: t.model_mins ? { x: t.model_mins[0], y: t.model_mins[1], z: t.model_mins[2] } : null,
        maxs: t.model_maxs ? { x: t.model_maxs[0], y: t.model_maxs[1], z: t.model_maxs[2] } : null,
        planes: t.model_planes
          ? t.model_planes.map((p) => ({
              normal: { x: p[0], y: p[1], z: p[2] },
              dist: p[3],
            }))
          : null,
        destIndex: destIdx,
        spawnflags: t.spawnflags ?? 1,
        startDisabled: t.start_disabled ?? false,
      });
    }

    this.insideStates = new Array(this.triggers.length).fill(false);
  }

  setTriggerMode(mode: TeleportTriggerMode): void {
    if (this.triggerMode === mode) return;
    this.triggerMode = mode;
    for (let i = 0; i < this.insideStates.length; i++) {
      this.insideStates[i] = false;
    }
    this.cooldown = 0;
  }

  setGroundedFramesRequired(frames: number): void {
    const clamped = Math.max(1, Math.min(30, Math.floor(frames)));
    if (this.groundedFramesRequired === clamped) return;
    this.groundedFramesRequired = clamped;
  }

  onTeleported(): void {
    for (let i = 0; i < this.insideStates.length; i++) {
      this.insideStates[i] = false;
    }
  }

  checkTeleport(pos: Vec3, dt: number, onGround: boolean = false): TeleportDestination | null {
    const wasGrounded = this.groundedFrames >= this.groundedFramesRequired;

    if (onGround) {
      this.groundedFrames = Math.min(this.groundedFrames + 1, this.groundedFramesRequired + 1);
    } else {
      this.groundedFrames = 0;
    }

    if (this.cooldown > 0) {
      this.cooldown -= dt;
      if (this.triggerMode !== 'every-frame') {
        this.updateInsideStates(pos);
      }
      return null;
    }

    const SPAWNFLAG_CLIENTS = 0x01;
    const SPAWNFLAG_EVERYTHING = 0x40;

    for (let i = 0; i < this.triggers.length; i++) {
      const trigger = this.triggers[i];
      if (trigger.startDisabled) continue;
      const sf = trigger.spawnflags;
      if ((sf & SPAWNFLAG_CLIENTS) === 0 && (sf & SPAWNFLAG_EVERYTHING) === 0) continue;
      if (trigger.destIndex < 0) continue;

      const nowInside = this.isPlayerInTrigger(pos, trigger);

      let shouldFire = false;
      if (this.triggerMode === 'every-frame') {
        shouldFire = nowInside;
      } else if (this.triggerMode === 'start-touch') {
        const wasInside = this.insideStates[i];
        shouldFire = nowInside && !wasInside;
      } else {
        const grounded = this.groundedFrames >= this.groundedFramesRequired;
        shouldFire = nowInside && !wasGrounded && grounded;
      }

      this.insideStates[i] = nowInside;

      if (shouldFire) {
        this.cooldown = TRIGGER_COOLDOWN;
        return this.destinations[trigger.destIndex] ?? null;
      }
    }
    return null;
  }

  private updateInsideStates(pos: Vec3): void {
    for (let i = 0; i < this.triggers.length; i++) {
      this.insideStates[i] = this.isPlayerInTrigger(pos, this.triggers[i]);
    }
  }

  private isPlayerInTrigger(pos: Vec3, trigger: TeleportTrigger): boolean {
    if (trigger.planes && trigger.planes.length > 0) {
      for (const p of trigger.planes) {
        const d =
          p.normal.x * pos.x + p.normal.y * pos.y + p.normal.z * pos.z - p.dist;
        if (d > 0.001) return false;
      }
      return true;
    }
    if (trigger.mins && trigger.maxs) {
      return (
        pos.x >= trigger.mins.x && pos.x <= trigger.maxs.x &&
        pos.y >= trigger.mins.y && pos.y <= trigger.maxs.y &&
        pos.z >= trigger.mins.z && pos.z <= trigger.maxs.z
      );
    }
    const dx = pos.x - trigger.origin.x;
    const dy = pos.y - trigger.origin.y;
    const dz = pos.z - trigger.origin.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    return distSq <= TRIGGER_RADIUS * TRIGGER_RADIUS;
  }

  get triggerCount(): number {
    return this.triggers.length;
  }

  getTriggers(): readonly TeleportTrigger[] {
    return this.triggers;
  }

  get destCount(): number {
    return this.destinations.length;
  }

  resetCooldown(): void {
    this.cooldown = 0;
  }
}
