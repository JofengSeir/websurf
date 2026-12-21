/** 枪械第一人称叠加层：双持贝瑞塔 92FS 程序化三维枪模、套筒后坐、抛壳、多瓣枪口焰与命中火花。 */
import * as THREE from 'three';
import type { ViewHit, ViewRay } from './types.js';

export type ThreeNamespace = typeof THREE;

const GUN_VIEW_FOV = 56;
const TRACER_LIFE_SECONDS = 0.11;
const HIT_LIFE_SECONDS = 0.22;
const FLASH_LIFE_SECONDS = 0.085;
const SHELL_LIFE_SECONDS = 0.55;
const TRACER_FALLBACK_LENGTH = 60;
const TRACER_MAX_LENGTH = 260;
const TRACER_RADIUS = 0.015;
const SLIDE_BLOWBACK_Z = 0.068;

interface GunRig {
  side: -1 | 1;
  root: THREE.Group;
  slide: THREE.Group;
  hammer: THREE.Mesh;
  muzzle: THREE.Object3D;
  ejectionPort: THREE.Object3D;
  flash: THREE.Group;
  flashMaterials: THREE.MeshBasicMaterial[];
  muzzleLight: THREE.PointLight;
  basePosition: THREE.Vector3;
  baseRotation: THREE.Euler;
  recoil: number;
  slideKick: number;
  flashStarted: number;
}

interface TimedEffect {
  object: THREE.Object3D;
  materials: THREE.Material[];
  started: number;
  life: number;
  kind: 'tracer' | 'hit' | 'shell';
  baseScale: number;
  velocity?: THREE.Vector3;
  angularVelocity?: THREE.Vector3;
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
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.Mesh => {
  const mesh = new three.Mesh(new three.BoxGeometry(width, height, depth), material);
  mesh.position.set(x, y, z);
  if (rx !== 0 || ry !== 0 || rz !== 0) mesh.rotation.set(rx, ry, rz);
  parent.add(mesh);
  return mesh;
};

const addCylinder = (
  three: ThreeNamespace,
  parent: THREE.Object3D,
  material: THREE.Material,
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments: number,
  x: number,
  y: number,
  z: number,
  rx = Math.PI / 2,
  ry = 0,
  rz = 0,
): THREE.Mesh => {
  const mesh = new three.Mesh(
    new three.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments),
    material,
  );
  mesh.position.set(x, y, z);
  mesh.rotation.set(rx, ry, rz);
  parent.add(mesh);
  return mesh;
};

/** 生成横向拉丝金属纹理（无 DOM 环境返回 null，退化为纯色 PBR 材质）。 */
function makeBrushedMetalTexture(
  three: ThreeNamespace,
  baseHex: string,
  streakAlpha: number,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const canvas = document.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 128, 128);
  let seed = 1337;
  const rand = (): number => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let y = 0; y < 128; y += 1) {
    const bright = rand() > 0.5 ? 255 : 0;
    ctx.fillStyle = `rgba(${bright},${bright},${bright},${(rand() * streakAlpha).toFixed(3)})`;
    ctx.fillRect(0, y, 128, 1);
  }
  const tex = new three.CanvasTexture(canvas);
  tex.wrapS = three.RepeatWrapping;
  tex.wrapT = three.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

/** 生成菱形防滑纹握把纹理（无 DOM 环境返回 null）。 */
function makeCheckeredGripTexture(three: ThreeNamespace): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const canvas = document.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#3b281c';
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = 'rgba(18, 10, 6, 0.72)';
  ctx.lineWidth = 2;
  for (let i = -128; i < 256; i += 8) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 128, 128);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i + 128, 0);
    ctx.lineTo(i, 128);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(130, 92, 60, 0.28)';
  ctx.lineWidth = 1;
  for (let i = -128; i < 256; i += 8) {
    ctx.beginPath();
    ctx.moveTo(i + 2, 0);
    ctx.lineTo(i + 130, 128);
    ctx.stroke();
  }
  const tex = new three.CanvasTexture(canvas);
  tex.wrapS = three.RepeatWrapping;
  tex.wrapT = three.RepeatWrapping;
  tex.repeat.set(2, 3);
  tex.needsUpdate = true;
  return tex;
}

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
  for (const material of materials) {
    const std = material as THREE.MeshStandardMaterial;
    std.map?.dispose();
    std.bumpMap?.dispose();
    std.roughnessMap?.dispose();
    material.dispose();
  }
};

/** 生命周期由武器控制器持有；所有时间只用 performance.now 毫秒，便于 live 测试冻结。 */
export class WeaponVisuals {
  private readonly three: ThreeNamespace;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly gunRoot: THREE.Group;
  private readonly guns: GunRig[] = [];
  private readonly effects: TimedEffect[] = [];
  private readonly size: THREE.Vector2;
  private readonly shellMaterial: THREE.MeshStandardMaterial;
  private lastNow = 0;
  private active = false;
  private showModel = true;
  private showEffects = true;
  private reloading = false;
  private reloadBlend = 0;
  private shotIndex = 0;
  private disposed = false;

  constructor(three: ThreeNamespace = THREE) {
    this.three = three;
    this.scene = new three.Scene();
    this.camera = new three.PerspectiveCamera(GUN_VIEW_FOV, 16 / 9, 0.01, 5000);
    this.gunRoot = new three.Group();
    this.size = new three.Vector2();

    const slideTex = makeBrushedMetalTexture(three, '#9aa8b6', 0.14);
    const frameTex = makeBrushedMetalTexture(three, '#2b343e', 0.08);
    const gripTex = makeCheckeredGripTexture(three);

    const frameMat = new this.three.MeshStandardMaterial({
      color: 0x2a333d,
      map: frameTex ?? undefined,
      metalness: 0.45,
      roughness: 0.42,
    });
    const slideMat = new this.three.MeshStandardMaterial({
      color: 0x9aa8b6,
      map: slideTex ?? undefined,
      metalness: 0.72,
      roughness: 0.24,
    });
    const chromeMat = new this.three.MeshStandardMaterial({
      color: 0xd9e1e8,
      metalness: 0.88,
      roughness: 0.16,
    });
    const darkMat = new this.three.MeshStandardMaterial({
      color: 0x11171d,
      metalness: 0.3,
      roughness: 0.56,
    });
    const gripBaseMat = new this.three.MeshStandardMaterial({
      color: 0x201915,
      metalness: 0.08,
      roughness: 0.84,
    });
    const gripPanelMat = new this.three.MeshStandardMaterial({
      color: 0x7b5438,
      map: gripTex ?? undefined,
      bumpMap: gripTex ?? undefined,
      bumpScale: 0.004,
      metalness: 0.05,
      roughness: 0.78,
    });
    const brassMat = new this.three.MeshStandardMaterial({
      color: 0xdcb864,
      metalness: 0.82,
      roughness: 0.26,
    });
    const sightDotMat = new this.three.MeshBasicMaterial({
      color: 0xdfffe8,
      toneMapped: false,
    });
    const safetyRedMat = new this.three.MeshStandardMaterial({
      color: 0xd93636,
      metalness: 0.15,
      roughness: 0.4,
    });
    this.shellMaterial = new this.three.MeshStandardMaterial({
      color: 0xe2bc62,
      metalness: 0.85,
      roughness: 0.24,
      transparent: true,
      opacity: 1,
    });

    // 三点摄影棚布光：顶部冷白天光 + 右上主光 + 左后冷蓝轮廓光，突出金属倒角与拉丝质感。
    const hemi = new this.three.HemisphereLight(0xdceeff, 0x1b1e24, 2.0);
    this.scene.add(hemi);
    const key = new this.three.DirectionalLight(0xfff6ea, 3.1);
    key.position.set(0.45, 0.9, 0.75);
    this.scene.add(key);
    const fill = new this.three.DirectionalLight(0x9bc4e8, 1.15);
    fill.position.set(-0.7, 0.35, 0.2);
    this.scene.add(fill);
    const rim = new this.three.DirectionalLight(0x7ab8f0, 1.5);
    rim.position.set(0, 0.45, -0.8);
    this.scene.add(rim);

    this.scene.add(this.gunRoot);
    const palette = {
      frameMat,
      slideMat,
      chromeMat,
      darkMat,
      gripBaseMat,
      gripPanelMat,
      brassMat,
      sightDotMat,
      safetyRedMat,
    };
    this.guns.push(this.buildGun(-1, palette));
    this.guns.push(this.buildGun(1, palette));
    this.gunRoot.visible = false;
  }

  private buildGun(
    side: -1 | 1,
    mats: {
      frameMat: THREE.Material;
      slideMat: THREE.Material;
      chromeMat: THREE.Material;
      darkMat: THREE.Material;
      gripBaseMat: THREE.Material;
      gripPanelMat: THREE.Material;
      brassMat: THREE.Material;
      sightDotMat: THREE.Material;
      safetyRedMat: THREE.Material;
    },
  ): GunRig {
    const t = this.three;
    const root = new t.Group();
    // 两把贝瑞塔位于画面左右下角，枪口向准星方向微微内收，外侧自然微倾。
    root.position.set(side * 0.4, -0.23, -0.61);
    root.rotation.set(0.05, side * 0.165, side * 0.055);
    this.gunRoot.add(root);

    // ── 1) 下机匣与防尘盖（带 M9A1 战术导轨槽与海狸尾护手）──
    addBox(t, root, mats.frameMat, 0.068, 0.04, 0.34, 0, -0.002, -0.27);
    // 防尘盖前端斜切倒角与下导轨齿
    addBox(t, root, mats.frameMat, 0.064, 0.022, 0.13, 0, -0.024, -0.375);
    for (let i = 0; i < 3; i += 1) {
      addBox(t, root, mats.darkMat, 0.054, 0.006, 0.012, 0, -0.036, -0.335 - i * 0.028);
    }
    // 海狸尾（beavertail）与套筒座后延
    addBox(t, root, mats.frameMat, 0.06, 0.024, 0.055, 0, -0.006, -0.088, -0.18, 0, 0);
    // 两侧分解杆与空仓挂机钮
    addBox(t, root, mats.darkMat, 0.008, 0.014, 0.036, -side * 0.037, 0.004, -0.27);
    addBox(t, root, mats.darkMat, 0.008, 0.01, 0.055, -side * 0.037, 0.012, -0.185);
    addCylinder(t, root, mats.darkMat, 0.007, 0.007, 0.074, 8, 0, -0.004, -0.27, 0, 0, Math.PI / 2);

    // ── 2) 扳机护圈与弯曲扳机 ──
    addBox(t, root, mats.frameMat, 0.028, 0.01, 0.095, 0, -0.074, -0.265);
    addBox(t, root, mats.frameMat, 0.028, 0.056, 0.012, 0, -0.048, -0.312, 0.22, 0, 0);
    addBox(t, root, mats.frameMat, 0.028, 0.032, 0.012, 0, -0.06, -0.218, -0.15, 0, 0);
    // 扳机本体（两段微弯）
    addBox(t, root, mats.darkMat, 0.01, 0.024, 0.01, 0, -0.034, -0.258, 0.28, 0, 0);
    addBox(t, root, mats.darkMat, 0.01, 0.022, 0.009, 0, -0.052, -0.252, -0.35, 0, 0);

    // ── 3) 外露击锤（开火时向后压）──
    const hammer = addBox(t, root, mats.darkMat, 0.014, 0.032, 0.022, 0, 0.026, -0.088, -0.45, 0, 0);

    // ── 4) 标志性外露不锈钢枪管、内膛黑孔与复进簧导杆 ──
    addCylinder(t, root, mats.chromeMat, 0.0165, 0.0165, 0.34, 16, 0, 0.048, -0.375);
    // 枪口倒角环与深色枪膛内孔
    addCylinder(t, root, mats.darkMat, 0.019, 0.019, 0.016, 16, 0, 0.048, -0.538);
    addCylinder(t, root, mats.darkMat, 0.011, 0.011, 0.012, 12, 0, 0.048, -0.545);
    // 下方复进簧导杆露头
    addCylinder(t, root, mats.darkMat, 0.009, 0.009, 0.11, 10, 0, 0.016, -0.445);
    // 抛壳口内可见的黄铜弹膛提示
    addBox(t, root, mats.brassMat, 0.022, 0.014, 0.046, 0, 0.05, -0.235);

    // ── 5) 独立套筒组（开火时沿 +Z 瞬时后坐，露出顶部开口与枪管）──
    const slide = new t.Group();
    root.add(slide);
    // 套筒后段实心块
    addBox(t, slide, mats.slideMat, 0.072, 0.056, 0.125, 0, 0.044, -0.152);
    // 套筒中段左右侧壁（贝瑞塔 92FS 标志性顶部大开口，留出中间暴露不锈钢枪管）
    addBox(t, slide, mats.slideMat, 0.016, 0.052, 0.21, -0.028, 0.042, -0.32);
    addBox(t, slide, mats.slideMat, 0.016, 0.052, 0.21, 0.028, 0.042, -0.32);
    // 套筒顶部两侧倒角斜边
    addBox(t, slide, mats.slideMat, 0.012, 0.012, 0.34, -0.027, 0.071, -0.265, 0, 0, -0.45);
    addBox(t, slide, mats.slideMat, 0.012, 0.012, 0.34, 0.027, 0.071, -0.265, 0, 0, 0.45);
    // 套筒前端桥接块（包覆准星下方）
    addBox(t, slide, mats.slideMat, 0.068, 0.052, 0.062, 0, 0.044, -0.455);
    addBox(t, slide, mats.slideMat, 0.056, 0.014, 0.06, 0, 0.072, -0.455);
    // 套筒后部双侧防滑锯齿（6 道凹槽）
    for (let i = 0; i < 6; i += 1) {
      const z = -0.115 - i * 0.013;
      addBox(t, slide, mats.darkMat, 0.004, 0.036, 0.005, -0.0365, 0.043, z);
      addBox(t, slide, mats.darkMat, 0.004, 0.036, 0.005, 0.0365, 0.043, z);
    }
    // 套筒后部双侧保险拨片 + 红色解锁圆点
    addBox(t, slide, mats.darkMat, 0.012, 0.014, 0.032, -0.04, 0.052, -0.125, -0.25, 0, 0);
    addBox(t, slide, mats.darkMat, 0.012, 0.014, 0.032, 0.04, 0.052, -0.125, -0.25, 0, 0);
    addBox(t, slide, mats.safetyRedMat, 0.004, 0.007, 0.007, -0.0365, 0.052, -0.148);
    addBox(t, slide, mats.safetyRedMat, 0.004, 0.007, 0.007, 0.0365, 0.052, -0.148);
    // U 形照门（双侧发光氚光点）与片状准星（单点）
    addBox(t, slide, mats.darkMat, 0.014, 0.016, 0.018, -0.016, 0.08, -0.105);
    addBox(t, slide, mats.darkMat, 0.014, 0.016, 0.018, 0.016, 0.08, -0.105);
    addBox(t, slide, mats.darkMat, 0.044, 0.006, 0.018, 0, 0.074, -0.105);
    addBox(t, slide, mats.sightDotMat, 0.005, 0.005, 0.002, -0.016, 0.082, -0.095);
    addBox(t, slide, mats.sightDotMat, 0.005, 0.005, 0.002, 0.016, 0.082, -0.095);
    addBox(t, slide, mats.darkMat, 0.009, 0.018, 0.024, 0, 0.084, -0.466);
    addBox(t, slide, mats.sightDotMat, 0.005, 0.005, 0.002, 0, 0.087, -0.453);

    // ── 6) 握把、菱形防滑贴片、银色螺丝与弹匣底板 ──
    addBox(t, root, mats.gripBaseMat, 0.062, 0.185, 0.092, 0, -0.118, -0.168, -0.22, 0, 0);
    addBox(t, root, mats.gripPanelMat, 0.008, 0.142, 0.072, -0.033, -0.118, -0.168, -0.22, 0, 0);
    addBox(t, root, mats.gripPanelMat, 0.008, 0.142, 0.072, 0.033, -0.118, -0.168, -0.22, 0, 0);
    // 握把两侧银色内六角螺丝（每侧 2 颗）
    for (const sx of [-0.0375, 0.0375]) {
      addCylinder(t, root, mats.chromeMat, 0.006, 0.006, 0.004, 6, sx, -0.075, -0.178, 0, 0, Math.PI / 2);
      addCylinder(t, root, mats.chromeMat, 0.006, 0.006, 0.004, 6, sx, -0.16, -0.158, 0, 0, Math.PI / 2);
    }
    // 弹匣底座与挂绳环
    addBox(t, root, mats.darkMat, 0.068, 0.016, 0.1, 0, -0.212, -0.144, -0.22, 0, 0);
    addBox(t, root, mats.chromeMat, 0.064, 0.004, 0.094, 0, -0.203, -0.146, -0.22, 0, 0);

    // ── 7) 枪口锚点、抛壳口锚点与多瓣星形枪口焰 + 动态瞬时火光 ──
    const muzzle = new t.Object3D();
    muzzle.position.set(0, 0.048, -0.555);
    root.add(muzzle);

    const ejectionPort = new t.Object3D();
    ejectionPort.position.set(side * 0.02, 0.072, -0.235);
    root.add(ejectionPort);

    const flash = new t.Group();
    const flashCoreMat = new t.MeshBasicMaterial({
      color: 0xfff6d4,
      transparent: true,
      opacity: 0.96,
      blending: t.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const flashPetalMat = new t.MeshBasicMaterial({
      color: 0xffab3e,
      transparent: true,
      opacity: 0.88,
      blending: t.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      side: t.DoubleSide,
      toneMapped: false,
    });
    const flashConeMat = new t.MeshBasicMaterial({
      color: 0xff7b24,
      transparent: true,
      opacity: 0.72,
      blending: t.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      side: t.DoubleSide,
      toneMapped: false,
    });

    const core = new t.Mesh(new t.SphereGeometry(0.036, 10, 8), flashCoreMat);
    core.renderOrder = 22;
    flash.add(core);

    // 4 瓣交叉星形侧向燃气火焰（贝瑞塔开火时的星芒效果）
    for (let i = 0; i < 4; i += 1) {
      const petal = new t.Mesh(new t.ConeGeometry(0.022, 0.135, 5, 1, true), flashPetalMat);
      petal.rotation.z = (i * Math.PI) / 2 + Math.PI / 4;
      petal.position.set(
        Math.cos(petal.rotation.z + Math.PI / 2) * 0.045,
        Math.sin(petal.rotation.z + Math.PI / 2) * 0.045,
        -0.015,
      );
      petal.renderOrder = 21;
      flash.add(petal);
    }
    const cone = new t.Mesh(new t.ConeGeometry(0.044, 0.24, 8, 1, true), flashConeMat);
    cone.rotation.x = -Math.PI / 2;
    cone.position.z = -0.1;
    cone.renderOrder = 21;
    flash.add(cone);

    flash.position.copy(muzzle.position);
    flash.visible = false;
    root.add(flash);

    const muzzleLight = new t.PointLight(0xffb454, 0, 1.4, 2);
    muzzleLight.position.set(0, 0.075, -0.58);
    root.add(muzzleLight);

    return {
      side,
      root,
      slide,
      hammer,
      muzzle,
      ejectionPort,
      flash,
      flashMaterials: [flashCoreMat, flashPetalMat, flashConeMat],
      muzzleLight,
      basePosition: root.position.clone(),
      baseRotation: root.rotation.clone(),
      recoil: 0,
      slideKick: 0,
      flashStarted: 0,
    };
  }

  /** 激活后叠加层才渲染；关枪、换图前用 reset 清理所有瞬时效果。 */
  setActive(active: boolean): void {
    if (this.disposed) return;
    this.active = active;
    this.gunRoot.visible = active && this.showModel;
    if (!active) {
      this.reloading = false;
      this.reloadBlend = 0;
      this.resetEffects();
    }
  }

  /** 调试开关：单独显隐第一人称枪模（不卸载控制器）。 */
  setModelVisible(visible: boolean): void {
    if (this.disposed) return;
    this.showModel = visible;
    this.gunRoot.visible = this.active && this.showModel;
  }

  /** 调试开关：控制枪口焰、抛壳、弹道与命中火花。 */
  setEffectsEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.showEffects = enabled;
    if (!enabled) this.resetEffects();
  }

  /** 切换换弹姿态（下压微倾双枪，换弹结束平滑回位）。 */
  setReloading(reloading: boolean): void {
    if (this.disposed) return;
    this.reloading = reloading;
  }

  reset(): void {
    this.active = false;
    this.reloading = false;
    this.reloadBlend = 0;
    this.gunRoot.visible = false;
    this.lastNow = 0;
    for (const gun of this.guns) {
      gun.recoil = 0;
      gun.slideKick = 0;
      gun.flashStarted = 0;
      gun.flash.visible = false;
      gun.muzzleLight.intensity = 0;
      gun.slide.position.set(0, 0, 0);
      gun.hammer.rotation.x = -0.45;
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
      gun.muzzleLight.intensity = 0;
    }
  }

  private now(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  /** 控制器确认本次真的发射后调用；`surface` 只用于决定弹道落点，不参与伤害判定。 */
  fire(side: number, hit: boolean, view: ViewRay | null, surface: ViewHit | null): void {
    if (this.disposed || !this.active) return;
    const gun = this.guns[side === 1 ? 1 : 0];
    const started = this.now();
    this.shotIndex += 1;
    gun.recoil = 1;
    gun.slideKick = 1;
    if (!this.showEffects) return;
    gun.flashStarted = started;
    gun.flash.visible = true;
    gun.flash.scale.setScalar(0.9 + ((this.shotIndex % 3) * 0.08));
    // 每枪随机化星芒滚转角，避免连射枪口焰静止感。
    gun.flash.rotation.z = (this.shotIndex * 1.17) % (Math.PI * 2);
    gun.muzzleLight.intensity = 4.2;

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
    this.spawnShell(gun, started);
    if (hit) this.spawnSpark(sparkAt ?? [end.x, end.y, end.z], started, sparkDepth);
  }

  private spawnShell(gun: GunRig, started: number): void {
    const pos = new this.three.Vector3();
    gun.ejectionPort.getWorldPosition(pos);
    const mat = this.shellMaterial.clone();
    const mesh = new this.three.Mesh(new this.three.CylinderGeometry(0.0055, 0.0058, 0.022, 8), mat);
    mesh.position.copy(pos);
    mesh.rotation.set(0.4, 0.2, gun.side * 0.6);
    this.scene.add(mesh);
    const spread = ((this.shotIndex % 5) - 2) * 0.04;
    this.effects.push({
      object: mesh,
      materials: [mat],
      started,
      life: SHELL_LIFE_SECONDS,
      kind: 'shell',
      baseScale: 1,
      velocity: new this.three.Vector3(gun.side * (0.48 + Math.abs(spread)), 0.56 + spread * 0.5, 0.14),
      angularVelocity: new this.three.Vector3(14, gun.side * 11, 18),
    });
  }

  private spawnTracer(start: THREE.Vector3, end: THREE.Vector3, started: number): void {
    const material = new this.three.MeshBasicMaterial({
      color: 0xffe4a3,
      transparent: true,
      opacity: 0.88,
      blending: this.three.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const geometry = new this.three.CylinderGeometry(0.25, 1, 1, 6, 1, true);
    const mesh = new this.three.Mesh(geometry, material);
    mesh.renderOrder = 20;
    const direction = end.clone().sub(start);
    const length = direction.length();
    if (!(length > 0.01)) {
      material.dispose();
      geometry.dispose();
      return;
    }
    mesh.scale.set(TRACER_RADIUS, length, TRACER_RADIUS);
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
      color: 0xffa33f,
      transparent: true,
      opacity: 0.95,
      blending: this.three.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const innerMaterial = new this.three.MeshBasicMaterial({
      color: 0xfff6d9,
      transparent: true,
      opacity: 1,
      blending: this.three.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const core = new this.three.Mesh(new this.three.OctahedronGeometry(0.036, 0), innerMaterial);
    core.renderOrder = 23;
    group.add(core);
    // 6 道放射状命中火星片
    for (let i = 0; i < 6; i += 1) {
      const shard = new this.three.Mesh(new this.three.ConeGeometry(0.014, 0.11, 4, 1, true), outerMaterial);
      const ang = (i * Math.PI) / 3 + (this.shotIndex % 3) * 0.35;
      shard.rotation.z = ang;
      shard.position.set(Math.cos(ang + Math.PI / 2) * 0.045, Math.sin(ang + Math.PI / 2) * 0.045, 0);
      shard.renderOrder = 22;
      group.add(shard);
    }
    group.position.set(position[0], position[1], position[2]);
    group.scale.setScalar(0.42 * farScale);
    this.scene.add(group);
    this.effects.push({
      object: group,
      materials: [outerMaterial, innerMaterial],
      started,
      life: HIT_LIFE_SECONDS,
      kind: 'hit',
      baseScale: 0.42 * farScale,
    });
  }

  /** 在主渲染之后叠加绘制第一人称枪械；自省渲染器接口，测试里的最小对象不会触发渲染。 */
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

    // 换弹姿态平滑过渡
    const targetReload = this.reloading ? 1 : 0;
    const step = dt > 0 ? Math.min(1, dt * 8) : 1;
    this.reloadBlend += (targetReload - this.reloadBlend) * step;
    const reloadEase = this.reloadBlend * this.reloadBlend * (3 - 2 * this.reloadBlend);

    // 轻微呼吸晃动（幅度克制，不干扰瞄准）
    const tSec = now / 1000;
    const breathY = Math.sin(tSec * 2.1) * 0.0045;
    const breathX = Math.cos(tSec * 1.05) * 0.003;

    for (const gun of this.guns) {
      gun.recoil = Math.max(0, gun.recoil - dt * 9.5);
      gun.slideKick = Math.max(0, gun.slideKick - dt * 19);
      const kickEase = gun.recoil * gun.recoil;

      gun.slide.position.z = gun.slideKick * SLIDE_BLOWBACK_Z;
      gun.hammer.rotation.x = -0.45 - gun.slideKick * 0.45;

      gun.root.position.copy(gun.basePosition);
      gun.root.position.x += breathX * gun.side - reloadEase * gun.side * 0.05;
      gun.root.position.y += breathY + kickEase * 0.018 - reloadEase * 0.18;
      gun.root.position.z += kickEase * 0.058 + reloadEase * 0.06;

      gun.root.rotation.copy(gun.baseRotation);
      gun.root.rotation.x += kickEase * 0.14 - reloadEase * 0.45;
      gun.root.rotation.z += kickEase * gun.side * 0.06 - reloadEase * gun.side * 0.25;

      if (gun.flashStarted !== 0) {
        const progress = (now - gun.flashStarted) / 1000 / FLASH_LIFE_SECONDS;
        if (progress >= 1) {
          gun.flash.visible = false;
          gun.flashStarted = 0;
          gun.muzzleLight.intensity = 0;
        } else {
          const fade = 1 - Math.max(0, progress);
          gun.flashMaterials[0]!.opacity = 0.96 * fade;
          gun.flashMaterials[1]!.opacity = 0.88 * fade;
          gun.flashMaterials[2]!.opacity = 0.72 * fade * fade;
          gun.muzzleLight.intensity = 4.2 * fade * fade;
          gun.flash.scale.setScalar(0.85 + Math.max(0, progress) * 0.35);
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
        (effect.materials[0] as THREE.MeshBasicMaterial).opacity = 0.88 * fade;
      } else if (effect.kind === 'shell') {
        if (effect.velocity && effect.angularVelocity && dt > 0) {
          effect.velocity.y -= 3.2 * dt;
          effect.object.position.addScaledVector(effect.velocity, dt);
          effect.object.rotation.x += effect.angularVelocity.x * dt;
          effect.object.rotation.y += effect.angularVelocity.y * dt;
          effect.object.rotation.z += effect.angularVelocity.z * dt;
        }
        (effect.materials[0] as THREE.MeshStandardMaterial).opacity = progress > 0.7 ? (1 - progress) / 0.3 : 1;
      } else {
        (effect.materials[0] as THREE.MeshBasicMaterial).opacity = 0.95 * fade;
        (effect.materials[1] as THREE.MeshBasicMaterial).opacity = fade;
        effect.object.scale.setScalar(effect.baseScale * (1 + Math.max(0, progress) * 1.4));
        effect.object.rotation.z = progress * 2.1;
      }
    }

    gl.render(this.scene, this.camera);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.reloading = false;
    this.resetEffects();
    this.shellMaterial.dispose();
    disposeTree(this.scene);
    this.scene.clear();
    this.gunRoot.clear();
    this.guns.length = 0;
  }
}
