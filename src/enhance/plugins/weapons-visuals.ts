/** debug 枪械第一人称叠加层：双持手枪、枪口闪光、曳光与命中火花，全部使用三维几何。 */
import type * as THREE from 'three';
import type { EnhanceThree, EnhanceViewHit, EnhanceViewRay } from '../../ts-shared/enhance/plugin.js';

export type ThreeNamespace = EnhanceThree;

const GUN_VIEW_FOV = 58;
const TRACER_LIFE_SECONDS = 0.12;
const HIT_LIFE_SECONDS = 0.2;
const FLASH_LIFE_SECONDS = 0.09;
const TRACER_FALLBACK_LENGTH = 60;
const TRACER_MAX_LENGTH = 260;
const TRACER_RADIUS = 0.018;

interface GunRig {
  root: THREE.Group;
  muzzle: THREE.Object3D;
  flash: THREE.Group;
  flashMaterials: [THREE.MeshBasicMaterial, THREE.MeshBasicMaterial];
  basePosition: THREE.Vector3;
  baseRotation: THREE.Euler;
  recoil: number;
  flashStarted: number;
}

interface TimedEffect {
  object: THREE.Object3D;
  materials: THREE.MeshBasicMaterial[];
  started: number;
  life: number;
  kind: 'tracer' | 'hit';
  baseScale: number;
}

interface OverlayRenderer {
  getSize(target: THREE.Vector2): THREE.Vector2;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
}

const addBox = (
  three: ThreeNamespace,
  parent: THREE.Object3D,
  material: THREE.Material,
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
): THREE.Mesh => {
  const mesh = new three.Mesh(new three.BoxGeometry(width, height, depth), material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
};

const disposeTree = (root: THREE.Object3D): void => {
  const materials = new Set<THREE.Material>();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (mesh.isMesh !== true) return;
    mesh.geometry.dispose();
    const material = mesh.material;
    if (Array.isArray(material)) {
      for (const item of material) materials.add(item);
    } else {
      materials.add(material);
    }
  });
  for (const material of materials) material.dispose();
};

/** 生命周期由枪械插件持有；所有时间只用 performance.now 毫秒，便于 live 测试冻结。 */
export class WeaponVisuals {
  private readonly three: ThreeNamespace;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly gunRoot: THREE.Group;
  private readonly guns: GunRig[] = [];
  private readonly effects: TimedEffect[] = [];
  private readonly size: THREE.Vector2;
  private lastNow = 0;
  private active = false;
  private disposed = false;

  constructor(three: ThreeNamespace) {
    this.three = three;
    this.scene = new three.Scene();
    this.camera = new three.PerspectiveCamera(GUN_VIEW_FOV, 16 / 9, 0.01, 5000);
    this.gunRoot = new three.Group();
    this.size = new three.Vector2();
    const metal = new this.three.MeshStandardMaterial({ color: 0x34414e, metalness: 0.35, roughness: 0.34 });
    const slide = new this.three.MeshStandardMaterial({ color: 0x7b8c9d, metalness: 0.42, roughness: 0.27 });
    const dark = new this.three.MeshStandardMaterial({ color: 0x121a21, metalness: 0.2, roughness: 0.5 });
    const grip = new this.three.MeshStandardMaterial({ color: 0x302017, metalness: 0.05, roughness: 0.82 });
    const gripPanel = new this.three.MeshStandardMaterial({ color: 0x6a4a2f, metalness: 0.05, roughness: 0.74 });
    const brass = new this.three.MeshStandardMaterial({ color: 0xd6b56a, metalness: 0.65, roughness: 0.32 });

    const hemi = new this.three.HemisphereLight(0xd8efff, 0x202127, 2.1);
    this.scene.add(hemi);
    const key = new this.three.DirectionalLight(0xffffff, 2.8);
    key.position.set(0.35, 0.8, 0.7);
    this.scene.add(key);
    const rim = new this.three.DirectionalLight(0x86bde8, 1.3);
    rim.position.set(-0.6, 0.2, -0.3);
    this.scene.add(rim);

    this.scene.add(this.gunRoot);
    this.guns.push(this.buildGun(-1, metal, slide, dark, grip, gripPanel, brass));
    this.guns.push(this.buildGun(1, metal, slide, dark, grip, gripPanel, brass));
    this.gunRoot.visible = false;
  }

  private buildGun(
    side: -1 | 1,
    metal: THREE.Material,
    slide: THREE.Material,
    dark: THREE.Material,
    grip: THREE.Material,
    gripPanel: THREE.Material,
    brass: THREE.Material,
  ): GunRig {
    const root = new this.three.Group();
    // 两把枪分别占据画面下方左右角，枪口朝画面中心略收。
    root.position.set(side * 0.43, -0.235, -0.62);
    root.rotation.set(0.055, side * 0.15, side * 0.04);
    this.gunRoot.add(root);

    addBox(this.three, root, metal, 0.082, 0.05, 0.25, 0, -0.008, -0.25);
    addBox(this.three, root, slide, 0.088, 0.082, 0.37, 0, 0.062, -0.28);
    addBox(this.three, root, dark, 0.07, 0.014, 0.33, 0, 0.108, -0.28);
    addBox(this.three, root, dark, 0.01, 0.032, 0.25, -0.047, 0.054, -0.25);
    addBox(this.three, root, dark, 0.01, 0.032, 0.25, 0.047, 0.054, -0.25);
    addBox(this.three, root, brass, 0.012, 0.008, 0.045, 0, 0.113, -0.19);
    addBox(this.three, root, dark, 0.045, 0.032, 0.08, 0, -0.04, -0.4);

    const barrel = new this.three.Mesh(new this.three.CylinderGeometry(0.017, 0.017, 0.12, 12), metal);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.07, -0.55);
    root.add(barrel);
    const muzzleRing = new this.three.Mesh(new this.three.CylinderGeometry(0.023, 0.023, 0.026, 12), dark);
    muzzleRing.rotation.x = Math.PI / 2;
    muzzleRing.position.set(0, 0.07, -0.6);
    root.add(muzzleRing);

    const gripMesh = addBox(this.three, root, grip, 0.07, 0.19, 0.098, 0, -0.14, -0.19);
    gripMesh.rotation.x = -0.18;
    const leftPanel = addBox(this.three, root, gripPanel, 0.005, 0.13, 0.07, -0.037, -0.14, -0.19);
    leftPanel.rotation.x = -0.18;
    const rightPanel = addBox(this.three, root, gripPanel, 0.005, 0.13, 0.07, 0.037, -0.14, -0.19);
    rightPanel.rotation.x = -0.18;
    addBox(this.three, root, dark, 0.074, 0.012, 0.1, 0, -0.235, -0.165);
    addBox(this.three, root, dark, 0.012, 0.03, 0.014, 0, -0.044, -0.225);
    addBox(this.three, root, dark, 0.026, 0.012, 0.022, 0, 0.122, -0.125);
    addBox(this.three, root, slide, 0.012, 0.014, 0.028, 0, 0.122, -0.45);

    const muzzle = new this.three.Object3D();
    muzzle.position.set(0, 0.07, -0.62);
    root.add(muzzle);

    const flash = new this.three.Group();
    const flashCore = new this.three.MeshBasicMaterial({
      color: 0xfff0c4,
      transparent: true,
      opacity: 0.95,
      blending: this.three.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const flashCone = new this.three.MeshBasicMaterial({
      color: 0xffb04b,
      transparent: true,
      opacity: 0.86,
      blending: this.three.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      side: this.three.DoubleSide,
      toneMapped: false,
    });
    const core = new this.three.Mesh(new this.three.SphereGeometry(0.045, 10, 6), flashCore);
    core.renderOrder = 21;
    flash.add(core);
    const cone = new this.three.Mesh(new this.three.ConeGeometry(0.052, 0.22, 8, 1, true), flashCone);
    cone.rotation.x = -Math.PI / 2;
    cone.position.z = -0.082;
    cone.renderOrder = 21;
    flash.add(cone);
    flash.position.copy(muzzle.position);
    flash.visible = false;
    root.add(flash);

    const basePosition = root.position.clone();
    const baseRotation = root.rotation.clone();
    return {
      root,
      muzzle,
      flash,
      flashMaterials: [flashCore, flashCone],
      basePosition,
      baseRotation,
      recoil: 0,
      flashStarted: 0,
    };
  }

  /** 激活后叠加层才持有 GPU 几何；关枪、换图前用 reset 清理所有瞬时效果。 */
  setActive(active: boolean): void {
    if (this.disposed) return;
    this.active = active;
    this.gunRoot.visible = active;
    if (!active) this.resetEffects();
  }

  reset(): void {
    this.active = false;
    this.gunRoot.visible = false;
    this.lastNow = 0;
    for (const gun of this.guns) {
      gun.recoil = 0;
      gun.flashStarted = 0;
      gun.flash.visible = false;
      gun.root.position.copy(gun.basePosition);
      gun.root.rotation.copy(gun.baseRotation);
    }
    this.resetEffects();
  }

  private resetEffects(): void {
    for (const effect of this.effects) {
      this.scene.remove(effect.object);
      disposeTree(effect.object);
    }
    this.effects.length = 0;
    for (const gun of this.guns) {
      gun.flash.visible = false;
      gun.flashStarted = 0;
    }
  }

  private now(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  /** 插件确认本次真的发射后调用；`surface` 只用于决定弹道落点，不参与伤害判定。 */
  fire(side: number, hit: boolean, view: EnhanceViewRay | null, surface: EnhanceViewHit | null): void {
    if (this.disposed || !this.active) return;
    const gun = this.guns[side === 1 ? 1 : 0];
    const started = this.now();
    gun.recoil = 1;
    gun.flashStarted = started;
    gun.flash.visible = true;
    gun.flash.scale.setScalar(0.92 + (side === 1 ? 0.08 : 0));
    gun.flash.rotation.z = side === 1 ? 0.4 : -0.5;

    let end = new this.three.Vector3(0, 0, -TRACER_FALLBACK_LENGTH);
    let sparkAt: [number, number, number] | null = null;
    let sparkDepth = 0;
    if (surface !== null) {
      if (view !== null) {
        const dx = surface.point[0] - view.origin[0];
        const dy = surface.point[1] - view.origin[1];
        const dz = surface.point[2] - view.origin[2];
        const x = dx * view.right[0] + dy * view.right[1] + dz * view.right[2];
        const y = dx * view.up[0] + dy * view.up[1] + dz * view.up[2];
        const depth = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2];
        if (Number.isFinite(depth) && depth > 0.3) {
          end = new this.three.Vector3(x, y, -Math.min(depth, TRACER_MAX_LENGTH));
          sparkAt = [x, y, -depth];
          sparkDepth = depth;
        }
      } else {
        const length = Math.min(surface.distance, TRACER_MAX_LENGTH);
        if (Number.isFinite(length) && length > 0.3) {
          end = new this.three.Vector3(0, 0, -length);
          sparkAt = [0, 0, -length];
          sparkDepth = length;
        }
      }
    }

    this.gunRoot.updateMatrixWorld(true);
    const muzzle = new this.three.Vector3();
    gun.muzzle.getWorldPosition(muzzle);
    this.spawnTracer(muzzle, end, started);
    if (hit) this.spawnSpark(sparkAt ?? [end.x, end.y, end.z], started, sparkDepth);
  }

  private spawnTracer(start: THREE.Vector3, end: THREE.Vector3, started: number): void {
    const material = new this.three.MeshBasicMaterial({
      color: 0xffdf9b,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const geometry = new this.three.CylinderGeometry(0.35, 1, 1, 6, 1, true);
    const mesh = new this.three.Mesh(geometry, material);
    mesh.renderOrder = 20;
    const direction = end.clone().sub(start);
    const length = direction.length();
    if (!(length > 0.01)) {
      material.dispose();
      geometry.dispose();
      return;
    }
    const radius = TRACER_RADIUS;
    mesh.scale.set(radius, length, radius);
    mesh.position.copy(start).add(end).multiplyScalar(0.5);
    mesh.quaternion.setFromUnitVectors(new this.three.Vector3(0, 1, 0), direction.multiplyScalar(1 / length));
    this.scene.add(mesh);
    this.effects.push({
      object: mesh,
      materials: [material],
      started,
      life: TRACER_LIFE_SECONDS,
      kind: 'tracer',
      baseScale: 1,
    });
  }

  private spawnSpark(position: readonly [number, number, number], started: number, depth: number): void {
    const group = new this.three.Group();
    const farScale = Math.max(1, depth / 8);
    const outerMaterial = new this.three.MeshBasicMaterial({
      color: 0xffa94f,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const innerMaterial = new this.three.MeshBasicMaterial({
      color: 0xfff3cf,
      transparent: true,
      opacity: 1,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const outer = new this.three.Mesh(new this.three.OctahedronGeometry(0.075, 0), outerMaterial);
    outer.renderOrder = 22;
    const inner = new this.three.Mesh(new this.three.OctahedronGeometry(0.032, 0), innerMaterial);
    inner.renderOrder = 23;
    group.add(outer, inner);
    group.position.set(position[0], position[1], position[2]);
    group.scale.setScalar(0.45 * farScale);
    this.scene.add(group);
    this.effects.push({
      object: group,
      materials: [outerMaterial, innerMaterial],
      started,
      life: HIT_LIFE_SECONDS,
      kind: 'hit',
      baseScale: 0.45 * farScale,
    });
  }

  /** 仅在 debug 主渲染之后调用。自省渲染器接口，测试里的最小对象不会触发渲染。 */
  render(renderer: unknown): void {
    if (this.disposed || !this.active) return;
    const gl = renderer as Partial<OverlayRenderer> | null;
    if (!gl || typeof gl.getSize !== 'function' || typeof gl.render !== 'function') return;
    gl.getSize(this.size);
    if (!(this.size.x > 0) || !(this.size.y > 0)) return;
    const aspect = this.size.x / this.size.y;
    if (Math.abs(this.camera.aspect - aspect) > 0.0001) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }
    const now = this.now();
    const dt = this.lastNow > 0 ? Math.min(0.05, Math.max(0, (now - this.lastNow) / 1000)) : 0;
    this.lastNow = now;

    for (const gun of this.guns) {
      gun.recoil = Math.max(0, gun.recoil - dt * 11);
      gun.root.position.copy(gun.basePosition);
      gun.root.position.z += gun.recoil * 0.05;
      gun.root.position.y += gun.recoil * 0.016;
      gun.root.rotation.copy(gun.baseRotation);
      gun.root.rotation.x += gun.recoil * 0.055;

      if (gun.flashStarted !== 0) {
        const progress = (now - gun.flashStarted) / 1000 / FLASH_LIFE_SECONDS;
        if (progress >= 1) {
          gun.flash.visible = false;
          gun.flashStarted = 0;
        } else {
          const fade = 1 - Math.max(0, progress);
          gun.flashMaterials[0].opacity = 0.95 * fade;
          gun.flashMaterials[1].opacity = 0.86 * fade;
          const scale = 0.88 + Math.max(0, progress) * 0.3;
          gun.flash.scale.setScalar(scale);
        }
      }
    }

    for (let i = this.effects.length - 1; i >= 0; i -= 1) {
      const effect = this.effects[i]!;
      const progress = (now - effect.started) / 1000 / effect.life;
      if (progress >= 1) {
        this.scene.remove(effect.object);
        disposeTree(effect.object);
        this.effects.splice(i, 1);
        continue;
      }
      const fade = Math.max(0, 1 - progress);
      if (effect.kind === 'tracer') {
        effect.materials[0]!.opacity = 0.9 * fade;
      } else {
        effect.materials[0]!.opacity = 0.95 * fade;
        effect.materials[1]!.opacity = fade;
        effect.object.scale.setScalar(effect.baseScale * (1 + Math.max(0, progress) * 1.25));
        effect.object.rotation.z = progress * 1.8;
      }
    }

    gl.render(this.scene, this.camera);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.resetEffects();
    disposeTree(this.scene);
    this.scene.clear();
    this.gunRoot.clear();
    this.guns.length = 0;
  }
}
