/** 地上未拾取 `weapon_*` 实体的三维世界模型（仅 debug 预览使用，无需外部 MDL 资产）。 */
import * as THREE from 'three';

export interface WorldWeaponEntry {
  readonly index: number;
  readonly classname: string;
  readonly targetname: string;
  readonly origin: readonly [number, number, number];
  readonly angles: readonly [number, number, number];
  readonly isMapItem: boolean;
}

const DEG2RAD = Math.PI / 180;

interface WorldWeaponMaterials {
  slide: THREE.MeshStandardMaterial;
  frame: THREE.MeshStandardMaterial;
  grip: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  ringWeapon: THREE.MeshBasicMaterial;
  ringItem: THREE.MeshBasicMaterial;
}

function createMaterials(): WorldWeaponMaterials {
  return {
    slide: new THREE.MeshStandardMaterial({ color: 0x9aa6b4, metalness: 0.72, roughness: 0.32 }),
    frame: new THREE.MeshStandardMaterial({ color: 0x2b313a, metalness: 0.5, roughness: 0.48 }),
    grip: new THREE.MeshStandardMaterial({ color: 0x5c3c24, metalness: 0.1, roughness: 0.78 }),
    accent: new THREE.MeshStandardMaterial({ color: 0x4fd1c5, emissive: 0x1a5b56, emissiveIntensity: 0.6, roughness: 0.3 }),
    ringWeapon: new THREE.MeshBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false }),
    ringItem: new THREE.MeshBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false }),
  };
}

function buildPistolMesh(mats: WorldWeaponMaterials): THREE.Group {
  const g = new THREE.Group();
  const slide = new THREE.Mesh(new THREE.BoxGeometry(14, 2.8, 2.2), mats.slide);
  slide.position.set(1, 2.4, 0);
  const frame = new THREE.Mesh(new THREE.BoxGeometry(11.5, 1.8, 2.0), mats.frame);
  frame.position.set(0.2, 0.8, 0);
  const grip = new THREE.Mesh(new THREE.BoxGeometry(3.2, 6.4, 2.1), mats.grip);
  grip.position.set(-4.2, -2.5, 0);
  grip.rotation.z = -0.22;
  const sight = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.7, 0.7), mats.accent);
  sight.position.set(7.2, 4.0, 0);
  g.add(slide, frame, grip, sight);
  return g;
}

function buildWeaponMesh(classname: string, isMapItem: boolean, mats: WorldWeaponMaterials): THREE.Group {
  const root = new THREE.Group();
  const cls = classname.toLowerCase();
  if (cls === 'weapon_elite') {
    const left = buildPistolMesh(mats);
    left.position.set(0, 0, -4.2);
    left.rotation.x = Math.PI * 0.5;
    left.rotation.z = 0.2;
    const right = buildPistolMesh(mats);
    right.position.set(0, 0, 4.2);
    right.rotation.x = -Math.PI * 0.5;
    right.rotation.z = -0.2;
    root.add(left, right);
  } else if (cls === 'weapon_knife') {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(14, 1.8, 0.5), mats.slide);
    blade.position.set(4, 0, 0);
    const handle = new THREE.Mesh(new THREE.BoxGeometry(7, 2.2, 1.4), mats.grip);
    handle.position.set(-5.5, 0, 0);
    root.add(blade, handle);
  } else if (/ak47|m4a1|awp|scout|galil|famas|sg552|aug|p90|mp5|m249|negev|xm1014|m3/.test(cls)) {
    const body = new THREE.Mesh(new THREE.BoxGeometry(28, 3.6, 2.4), mats.frame);
    const barrel = new THREE.Mesh(new THREE.BoxGeometry(14, 1.4, 1.4), mats.slide);
    barrel.position.set(18, 0.4, 0);
    const stock = new THREE.Mesh(new THREE.BoxGeometry(10, 4.2, 2.2), mats.grip);
    stock.position.set(-16, -0.8, 0);
    root.add(body, barrel, stock);
  } else {
    const pistol = buildPistolMesh(mats);
    pistol.rotation.x = Math.PI * 0.5;
    root.add(pistol);
  }

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(11, 14, 24),
    isMapItem ? mats.ringItem : mats.ringWeapon,
  );
  ring.rotation.x = -Math.PI * 0.5;
  ring.position.y = -4.5;
  root.add(ring);
  return root;
}

/** 维护场景中全部未拾取 `weapon_*` 的三维世界模型。 */
export class WorldWeaponVisuals {
  private readonly root = new THREE.Group();
  private readonly mats = createMaterials();
  private readonly items = new Map<number, { group: THREE.Group; classname: string; isMapItem: boolean }>();
  private attachedScene: THREE.Scene | null = null;

  constructor() {
    this.root.name = 'websurf_world_weapons';
  }

  attach(scene: THREE.Scene | null): void {
    if (this.attachedScene === scene) return;
    if (this.attachedScene) this.attachedScene.remove(this.root);
    this.attachedScene = scene;
    if (scene) scene.add(this.root);
  }

  sync(entries: readonly WorldWeaponEntry[], nowMs: number): void {
    const seen = new Set<number>();
    const bob = Math.sin(nowMs * 0.0032) * 1.6;
    const spin = (nowMs * 0.0009) % (Math.PI * 2);

    for (const entry of entries) {
      seen.add(entry.index);
      let rec = this.items.get(entry.index);
      if (!rec || rec.classname !== entry.classname || rec.isMapItem !== entry.isMapItem) {
        if (rec) this.root.remove(rec.group);
        const group = buildWeaponMesh(entry.classname, entry.isMapItem, this.mats);
        this.root.add(group);
        rec = { group, classname: entry.classname, isMapItem: entry.isMapItem };
        this.items.set(entry.index, rec);
      }
      rec.group.position.set(entry.origin[0], entry.origin[1] + 6 + bob, entry.origin[2]);
      rec.group.rotation.y = entry.angles[1] * DEG2RAD + spin;
    }

    for (const [idx, rec] of this.items) {
      if (seen.has(idx)) continue;
      this.root.remove(rec.group);
      this.items.delete(idx);
    }
  }

  clear(): void {
    for (const rec of this.items.values()) this.root.remove(rec.group);
    this.items.clear();
  }

  dispose(): void {
    this.clear();
    if (this.attachedScene) this.attachedScene.remove(this.root);
    this.attachedScene = null;
    this.mats.slide.dispose();
    this.mats.frame.dispose();
    this.mats.grip.dispose();
    this.mats.accent.dispose();
    this.mats.ringWeapon.dispose();
    this.mats.ringItem.dispose();
  }
}
