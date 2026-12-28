/** `light_dynamic` 运行期动态点光源控制器：支持 Source `lightstyle` 闪烁、父实体跟随与 `TurnOn`/`TurnOff`/`Toggle`。 */

import * as THREE from 'three';

import { parseVec3, type EntityBlockRecords } from './entity-blocks.js';
import { sourceToWorld } from '../../ts-shared/coords.js';
import type { DLightInput } from '../shader/lightmap-shader.js';

/** Source Engine `lightstyle` 0..11 闪烁序列（`a`=0 .. `m`=1.0 .. `z`=2.0，10Hz 采样）。 */
const LIGHTSTYLE_PATTERNS: readonly string[] = [
  'm', // 0: normal
  'mmnmmommommnonmmonqnmmo', // 1: flicker A
  'abcdefghijklmnopqrstuvwxyzyxwvutsrqponmlkjihgfedcba', // 2: slow strong pulse
  'mmmmmaaaaammmmmaaaaaabcdefgabcdefg', // 3: candle A
  'mamamamamama', // 4: fast strobe
  'jklmnopqrstuvwxyzyxwvutsrqponmlkj', // 5: gentle pulse
  'nmonqnmomnmomomno', // 6: flicker B
  'mmmaaaabcdefgmmmmaaaammmaamm', // 7: candle B
  'mmmaaammmaaammmabcdefaaaammmmabcdefmmmaaaa', // 8: candle C
  'aaaaaaaazzzzzzzz', // 9: slow strobe
  'mmamammmmammamamaaamammma', // 10: fluorescent flicker
  'abcdefghijklmnopqrrqponmlkjihgfedcba', // 11: slow pulse not fade to black
];

interface DynamicLightEntry {
  entityIndex: number;
  baseOrigin: THREE.Vector3;
  baseColor: [number, number, number];
  range: number;
  style: number;
  startActive: boolean;
  active: boolean;
  ancestors: number[];
  directOffset: [number, number, number] | null;
  out: DLightInput;
}

function kv(block: Record<string, string>, lowerKey: string, exactKey?: string): string | undefined {
  return block[lowerKey] ?? (exactKey ? block[exactKey] : undefined);
}

function parseSourceOrigin(raw: string | undefined): THREE.Vector3 {
  const [x, y, z] = sourceToWorld(parseVec3(raw, [0, 0, 0]));
  return new THREE.Vector3(x, y, z);
}

/** 从实体键值块收集 `light_dynamic` 实体。 */
export class DynamicPointLights {
  readonly count: number;
  private readonly entries: DynamicLightEntry[] = [];
  private readonly byEntity = new Map<number, DynamicLightEntry>();
  private readonly byAncestor = new Map<number, DynamicLightEntry[]>();
  private readonly ancestorPivot = new Map<number, THREE.Vector3>();
  private readonly offsets = new Map<number, readonly [number, number, number]>();
  private readonly rotations = new Map<number, readonly [number, number, number]>();
  private readonly activeList: DLightInput[] = [];
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpPivot = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'XYZ');
  private readonly tmpQuat = new THREE.Quaternion();
  private elapsed = 0;

  constructor(blocks: EntityBlockRecords) {
    const byTargetName = new Map<string, number>();
    for (let i = 0; i < blocks.length; i++) {
      const tn = (blocks[i]?.targetname ?? '').trim().toLowerCase();
      if (tn && !byTargetName.has(tn)) byTargetName.set(tn, i);
    }

    for (let entityIndex = 0; entityIndex < blocks.length; entityIndex++) {
      const block = blocks[entityIndex];
      if ((block['classname'] ?? '').toLowerCase() !== 'light_dynamic') continue;

      const baseOrigin = parseSourceOrigin(kv(block, 'origin'));
      const distRaw = Number.parseFloat(kv(block, 'distance') ?? '');
      const range = Number.isFinite(distRaw) && distRaw > 0 ? Math.min(2048, Math.max(32, distRaw)) : 256;
      const brightRaw = Number.parseFloat(kv(block, 'brightness') ?? '');
      // Source `light_dynamic` brightness 典型范围 0..8（指数级或线性系数），折算到 dlight 线性增益。
      const brightExp = Number.isFinite(brightRaw) ? Math.max(-4, Math.min(8, brightRaw)) : 1;
      const brightGain = Math.min(2.0, Math.max(0.2, Math.pow(2, brightExp * 0.22)));

      const lightParts = (kv(block, '_light') ?? '255 255 255 200').trim().split(/\s+/).map(Number);
      const r = Number.isFinite(lightParts[0]) ? Math.max(0, Math.min(255, lightParts[0])) / 255 : 1;
      const g = Number.isFinite(lightParts[1]) ? Math.max(0, Math.min(255, lightParts[1])) / 255 : 1;
      const b = Number.isFinite(lightParts[2]) ? Math.max(0, Math.min(255, lightParts[2])) / 255 : 1;
      const alphaScale = Number.isFinite(lightParts[3]) ? Math.max(0.15, Math.min(1.5, lightParts[3] / 200)) : 1;
      const c = new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
      const k = brightGain * alphaScale * 0.45;
      const baseColor: [number, number, number] = [c.r * k, c.g * k, c.b * k];

      const styleRaw = Number.parseInt(kv(block, 'style') ?? '0', 10);
      const style = Number.isFinite(styleRaw) && styleRaw >= 0 && styleRaw < LIGHTSTYLE_PATTERNS.length ? styleRaw : 0;

      // 解析 parentname 祖先链（用于跟随神器、火把、移动矿车等）。
      const ancestors: number[] = [];
      let curParent = (kv(block, 'parentname') ?? '').trim().toLowerCase();
      const visited = new Set<number>();
      for (let depth = 0; depth < 16 && curParent; depth++) {
        const idx = byTargetName.get(curParent);
        if (idx === undefined || visited.has(idx)) break;
        visited.add(idx);
        ancestors.push(idx);
        if (!this.ancestorPivot.has(idx)) {
          this.ancestorPivot.set(idx, parseSourceOrigin(blocks[idx]?.origin));
        }
        curParent = (blocks[idx]?.parentname ?? '').trim().toLowerCase();
      }
      ancestors.reverse();

      const entry: DynamicLightEntry = {
        entityIndex,
        baseOrigin,
        baseColor,
        range,
        style,
        startActive: true,
        active: true,
        ancestors,
        directOffset: null,
        out: {
          position: [baseOrigin.x, baseOrigin.y, baseOrigin.z],
          color: [baseColor[0], baseColor[1], baseColor[2]],
          range,
        },
      };
      this.entries.push(entry);
      this.byEntity.set(entityIndex, entry);
      for (const ancIdx of ancestors) {
        let list = this.byAncestor.get(ancIdx);
        if (!list) {
          list = [];
          this.byAncestor.set(ancIdx, list);
        }
        list.push(entry);
      }
    }
    this.count = this.entries.length;
  }

  setEntityActive(entityIndex: number, active: boolean): boolean {
    const entry = this.byEntity.get(entityIndex);
    if (!entry) return false;
    entry.active = active;
    return true;
  }

  isEntityActive(entityIndex: number): boolean | null {
    const entry = this.byEntity.get(entityIndex);
    return entry ? entry.active : null;
  }

  cloneEntity(srcIndex: number, dstIndex: number, offset: readonly [number, number, number]): boolean {
    const src = this.byEntity.get(srcIndex);
    if (!src) return false;
    if (this.byEntity.has(dstIndex)) this.removeEntity(dstIndex);
    const baseOrigin = src.baseOrigin.clone().add(new THREE.Vector3(offset[0], offset[1], offset[2]));
    const entry: DynamicLightEntry = {
      entityIndex: dstIndex,
      baseOrigin,
      baseColor: [src.baseColor[0], src.baseColor[1], src.baseColor[2]],
      range: src.range,
      style: src.style,
      startActive: src.startActive,
      active: src.startActive,
      ancestors: [],
      directOffset: null,
      out: {
        position: [baseOrigin.x, baseOrigin.y, baseOrigin.z],
        color: [src.baseColor[0], src.baseColor[1], src.baseColor[2]],
        range: src.range,
      },
    };
    this.entries.push(entry);
    this.byEntity.set(dstIndex, entry);
    return true;
  }

  removeEntity(entityIndex: number): boolean {
    const entry = this.byEntity.get(entityIndex);
    if (!entry) return false;
    this.byEntity.delete(entityIndex);
    const idx = this.entries.indexOf(entry);
    if (idx >= 0) this.entries.splice(idx, 1);
    for (const ancIdx of entry.ancestors) {
      const list = this.byAncestor.get(ancIdx);
      if (!list) continue;
      const pos = list.indexOf(entry);
      if (pos >= 0) list.splice(pos, 1);
      if (list.length === 0) this.byAncestor.delete(ancIdx);
    }
    this.offsets.delete(entityIndex);
    this.rotations.delete(entityIndex);
    return true;
  }

  resetRoundState(): void {
    this.offsets.clear();
    this.rotations.clear();
    this.elapsed = 0;
    for (const entry of this.entries) {
      entry.active = entry.startActive;
      entry.directOffset = null;
      this.recomputePosition(entry);
    }
  }

  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    const direct = this.byEntity.get(entityIndex);
    if (direct) {
      direct.directOffset = [offset[0], offset[1], offset[2]];
      direct.out.position[0] = direct.baseOrigin.x + offset[0];
      direct.out.position[1] = direct.baseOrigin.y + offset[1];
      direct.out.position[2] = direct.baseOrigin.z + offset[2];
    }
    const affected = this.byAncestor.get(entityIndex);
    if (!affected) return;
    this.offsets.set(entityIndex, [offset[0], offset[1], offset[2]]);
    for (const entry of affected) this.recomputePosition(entry);
  }

  setEntityRotation(entityIndex: number, angles: readonly [number, number, number]): void {
    const affected = this.byAncestor.get(entityIndex);
    if (!affected) return;
    this.rotations.set(entityIndex, [angles[0], angles[1], angles[2]]);
    for (const entry of affected) this.recomputePosition(entry);
  }

  private recomputePosition(entry: DynamicLightEntry): void {
    // 玩法层推送的实体绝对位移已包含父级运动，不能再按出生时的祖先链计算。
    if (entry.directOffset) return;
    const pos = this.tmpPos.copy(entry.baseOrigin);
    let prevOx = 0;
    let prevOy = 0;
    let prevOz = 0;
    for (const ancIdx of entry.ancestors) {
      const off = this.offsets.get(ancIdx);
      const ox = off ? off[0] : 0;
      const oy = off ? off[1] : 0;
      const oz = off ? off[2] : 0;
      pos.x += ox - prevOx;
      pos.y += oy - prevOy;
      pos.z += oz - prevOz;
      prevOx = ox;
      prevOy = oy;
      prevOz = oz;
      const rot = this.rotations.get(ancIdx);
      if (rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0)) {
        const pivot = this.ancestorPivot.get(ancIdx);
        if (pivot) {
          this.tmpPivot.set(pivot.x + ox, pivot.y + oy, pivot.z + oz);
        } else {
          this.tmpPivot.set(ox, oy, oz);
        }
        this.tmpEuler.set(rot[0], rot[1], rot[2], 'XYZ');
        this.tmpQuat.setFromEuler(this.tmpEuler);
        pos.sub(this.tmpPivot).applyQuaternion(this.tmpQuat).add(this.tmpPivot);
      }
    }
    entry.out.position[0] = pos.x;
    entry.out.position[1] = pos.y;
    entry.out.position[2] = pos.z;
  }

  /** 每帧推进闪烁样式并返回当前活跃的 `DLightInput` 列表（零分配复用）。 */
  update(dt: number): readonly DLightInput[] {
    this.elapsed += Math.max(0, Math.min(0.1, dt));
    const list = this.activeList;
    list.length = 0;
    const step = Math.floor(this.elapsed * 10);
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (!e.active) continue;
      let mod = 1.0;
      if (e.style > 0) {
        const pat = LIGHTSTYLE_PATTERNS[e.style];
        const ch = pat.charCodeAt(step % pat.length);
        mod = Math.max(0, (ch - 97) / 12);
      }
      if (mod <= 0.01) continue;
      e.out.color[0] = e.baseColor[0] * mod;
      e.out.color[1] = e.baseColor[1] * mod;
      e.out.color[2] = e.baseColor[2] * mod;
      list.push(e.out);
    }
    return list;
  }
}
