import type * as THREE from 'three';
import { SKY_LAYER } from '../../environment/miniature-sky.js';
import type { PcfEffectField } from './pcf-field.js';

/** 实体索引只指向当前发射器。已脱离实体的粒子仅受自身寿命与回合边界约束。 */
export class PcfEmitters {
  readonly fields: PcfEffectField[] = [];
  readonly byEntity = new Map<number, PcfEffectField[]>();
  private readonly clones = new Set<number>();
  private readonly tails = new Set<PcfEffectField>();
  private readonly trailCounts = new Map<NonNullable<PcfEffectField['trailProfile']>, number>();

  constructor(private readonly root: THREE.Group) {}

  add(field: PcfEffectField): void {
    const layers = this.byEntity.get(field.entityIndex) ?? [];
    field.bindControlPoints(layers);
    layers.push(field);
    this.byEntity.set(field.entityIndex, layers);
    this.fields.push(field);
    this.root.add(field.mesh);
  }

  clone(src: number, dst: number, delta: readonly [number, number, number], rotation?: readonly [number, number, number]): boolean {
    const sources = this.byEntity.get(src);
    if (!sources || src === dst || (this.byEntity.has(dst) && !this.clones.has(dst))) return false;
    this.remove(dst);
    this.clones.add(dst);
    for (const source of sources) {
      const copy = source.cloneAt(dst, delta, rotation);
      copy.mesh.layers.mask = source.mesh.layers.mask;
      this.add(copy);
    }
    return true;
  }

  private release(field: PcfEffectField): void {
    this.root.remove(field.mesh);
    field.dispose();
  }

  private retire(field: PcfEffectField): void {
    field.detach();
    this.tails.add(field);
  }

  remove(index: number, immediate = false): boolean {
    if (!this.clones.delete(index)) return false;
    this.byEntity.delete(index);
    for (let i = this.fields.length - 1; i >= 0; i--) {
      const field = this.fields[i];
      if (field.entityIndex !== index) continue;
      this.fields.splice(i, 1);
      if (!immediate && field.mesh.visible && field.particleCount) this.retire(field);
      else this.release(field);
    }
    return true;
  }

  setActive(index: number, active: boolean): void {
    const layers = this.byEntity.get(index);
    if (!layers) return;
    for (let i = 0; i < layers.length; i++) {
      let field = layers[i];
      if (!active) {
        field.stopEmitting();
        continue;
      }
      if (field.active) continue;
      // 同帧反复启停尚未绘制的 burst 时直接复用，避免分配无意义的尾迹。
      if (field.mesh.visible && field.particleCount) {
        const next = field.freshEmitter();
        this.fields[this.fields.indexOf(field)] = next;
        layers[i] = next;
        this.root.add(next.mesh);
        this.retire(field);
        field = next;
      }
      field.bindControlPoints(layers);
      field.activate();
    }
  }

  update(dt: number, camera: THREE.Camera, skyCamera?: THREE.Camera): void {
    this.trailCounts.clear();
    for (const field of this.fields) {
      const key = field.trailProfile;
      if (key && field.active) this.trailCounts.set(key, (this.trailCounts.get(key) ?? 0) + 1);
    }
    for (const field of this.fields) {
      if (!field.active && !field.particleCount) continue;
      const key = field.trailProfile;
      field.update(dt, skyCamera && field.mesh.layers.isEnabled(SKY_LAYER) ? skyCamera : camera,
        key ? this.trailCounts.get(key) : 1);
    }
    for (const tail of this.tails) {
      tail.update(dt, skyCamera && tail.mesh.layers.isEnabled(SKY_LAYER) ? skyCamera : camera);
      if (tail.particleCount) continue;
      this.tails.delete(tail);
      this.release(tail);
    }
  }

  reset(): void {
    for (const index of this.clones) this.remove(index, true);
    for (const tail of this.tails) this.release(tail);
    this.tails.clear();
  }

  dispose(): void {
    this.reset();
    for (const field of this.fields) this.release(field);
    this.fields.length = 0;
    this.byEntity.clear();
    this.trailCounts.clear();
  }
}
