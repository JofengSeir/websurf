import * as THREE from 'three';
import type { EntitySystem } from '../ts-shared/entity/entity-system.js';
import type { Entity } from '../ts-shared/entity/base-entity.js';
import { computeBrushHull, pushAabbEdges, pushBrushWireframe } from './collider-debug.js';
import { damageTargetLabel } from './damage-target-health.js';

function buildLines(entity: Entity): THREE.LineSegments {
  const positions: number[] = [], colors: number[] = [];
  const white = { r: 1, g: 1, b: 1 };
  const vec = ([x, y, z]: number[]) => ({ x, y, z });
  for (const volume of entity.volumes) {
    const brush = {
      min: vec(volume.mins), max: vec(volume.maxs),
      planes: volume.planes.map(p => ({ normal: vec(p), dist: p[3], isRealFace: true })),
    };
    const hull = computeBrushHull(brush);
    if (hull.length >= 4) pushBrushWireframe(positions, colors, brush, hull, () => white);
    else pushAabbEdges(positions, colors, brush.min, brush.max, white);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.translate(-entity.origin[0], -entity.origin[1], -entity.origin[2]);
  geo.computeBoundingBox();
  const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
    transparent: true, depthWrite: false, depthTest: false, toneMapped: false, fog: false,
  }));
  lines.name = 'damage-target-' + entity.index;
  lines.renderOrder = 10000;
  return lines;
}

export class DamageTargetLines {
  enabled = false;
  showHealth = false;
  private readonly labels = new Map<Entity, HTMLDivElement>();
  private readonly anchor = new THREE.Vector3();
  private readonly lines = new Map<Entity, THREE.LineSegments>();
  private readonly dir = new THREE.Vector3();

  update(scene: THREE.Scene, camera: THREE.Camera, system?: EntitySystem | null, host?: HTMLElement | null): boolean {
    if ((!this.enabled && !this.showHealth) || !system) {
      const dirty = this.lines.size > 0;
      if (dirty) this.clear();
      return dirty;
    }
    const eye = camera.position;
    const d = camera.getWorldDirection(this.dir);
    const picked = system.pickDamageableFromView([eye.x, eye.y, eye.z], [d.x, d.y, d.z]);
    const hadLines = this.lines.size > 0;
    for (const line of this.lines.values()) line.visible = false;
    for (const entity of system.entList.entities) {
      if (!system.isDamageTarget(entity)) continue;
      if (entity !== picked && !entity.volumes.some(({ mins, maxs }) => {
        const dx = Math.max(0, mins[0] - eye.x, eye.x - maxs[0]);
        const dy = Math.max(0, mins[1] - eye.y, eye.y - maxs[1]);
        const dz = Math.max(0, mins[2] - eye.z, eye.z - maxs[2]);
        return dx * dx + dy * dy + dz * dz <= 4096 * 4096;
      })) continue;
      let line = this.lines.get(entity);
      if (!line) {
        line = buildLines(entity);
        scene.add(line);
        this.lines.set(entity, line);
      }
      line.visible = true;
      (line.material as THREE.LineBasicMaterial).visible = this.enabled;
      line.position.fromArray(entity.origin);
      const rotation = entity.get<[number, number, number]>('brushRotationRad');
      line.rotation.set(rotation?.[0] ?? 0, rotation?.[1] ?? 0, rotation?.[2] ?? 0);
      (line.material as THREE.LineBasicMaterial).color.setHex(entity === picked ? 0x36ff68 : 0xff3895);
      let label = this.labels.get(entity);
      if (!host || !this.showHealth) {
        label?.remove();
        this.labels.delete(entity);
        continue;
      }
      const box = line.geometry.boundingBox!;
      const anchor = box.getCenter(this.anchor);
      anchor.y = box.max.y;
      anchor.applyQuaternion(line.quaternion).add(line.position).project(camera);
      if (Math.abs(anchor.x) > 1 || Math.abs(anchor.y) > 1 || Math.abs(anchor.z) > 1) {
        if (label) label.hidden = true;
        continue;
      }
      if (!label) {
        label = document.createElement('div');
        label.className = 'damage-target-health';
        this.labels.set(entity, label);
        host.append(label);
      }
      label.hidden = false;
      label.style.left = (anchor.x + 1) * 50 + '%';
      label.style.top = 'max(30px, ' + (1 - anchor.y) * 50 + '%)';
      label.classList.toggle('picked', entity === picked);
      const text = damageTargetLabel(system, entity);
      if (label.textContent !== text) label.textContent = text;
    }
    for (const [entity, line] of this.lines) if (!line.visible) this.remove(entity, line);
    return hadLines || this.lines.size > 0;
  }

  private remove(entity: Entity, line: THREE.LineSegments): void {
    this.labels.get(entity)?.remove();
    this.labels.delete(entity);
    line.removeFromParent();
    line.geometry.dispose();
    (line.material as THREE.Material).dispose();
    this.lines.delete(entity);
  }

  clear(): void {
    for (const [entity, line] of this.lines) this.remove(entity, line);
  }
}
