/** 极简 Source 玩家 AABB 状态演示模型（`viewer` 与 `debug` 共用）。 */
import * as THREE from 'three';

const DEG2RAD = Math.PI / 180;
const BASE_HALF_WIDTH = 16;

export const STAND_REF_COLOR = 0xff4d4d;

export interface PlayerHullGhost {
  root: THREE.Group;
  bottomPlate: THREE.Group;
  topPlate: THREE.Group;
  spine: THREE.Line;
  viewDir: THREE.Group;
  topExt: THREE.Line;
  bottomExt: THREE.Line;
}

export interface PlayerHullPose {
  pos: readonly [number, number, number];
  yawDeg: number;
  pitchDeg: number;
  halfWidth?: number;
  hullHeight: number;
  eyeHeight: number;
  standTopExt: number;
  standBottomExt: number;
}

export interface PlayerHullGhostOptions {
  halfWidth?: number;
  standHeight?: number;
  eyeStand?: number;
  renderOrder?: number;
  depthTest?: boolean;
}

function buildHullPlate(color: number, yOffset: number, depthTest: boolean): THREE.Group {
  const g = new THREE.Group();
  const hw = BASE_HALF_WIDTH;

  const outlineGeo = new THREE.BufferGeometry();
  outlineGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [
        -hw, yOffset, -hw,
        hw, yOffset, -hw,
        hw, yOffset, hw,
        -hw, yOffset, hw,
        -hw, yOffset, -hw,
      ],
      3,
    ),
  );
  const outlineMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest, depthWrite: depthTest });
  g.add(new THREE.Line(outlineGeo, outlineMat));

  const fillGeo = new THREE.PlaneGeometry(hw * 2, hw * 2);
  const fillMat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthTest,
    depthWrite: false,
  });
  const fill = new THREE.Mesh(fillGeo, fillMat);
  fill.rotation.x = -Math.PI / 2;
  fill.position.y = yOffset * 0.6;
  g.add(fill);

  return g;
}

function buildVerticalAxis(color: number, dirY: 1 | -1, depthTest: boolean): THREE.Line {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, dirY, 0], 3));
  return new THREE.Line(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest, depthWrite: depthTest }));
}

/** 构造极简 Source AABB 玩家状态模型（世界轴对齐，仅 `viewDir` 随朝向旋转）。 */
export function buildPlayerHullGhost(color: number, opts: PlayerHullGhostOptions = {}): PlayerHullGhost {
  const halfWidth = opts.halfWidth ?? BASE_HALF_WIDTH;
  const standHeight = opts.standHeight ?? 72;
  const eyeStand = opts.eyeStand ?? 64;
  const depthTest = opts.depthTest ?? true;
  const scaleXZ = halfWidth / BASE_HALF_WIDTH;

  const root = new THREE.Group();

  const bottomPlate = buildHullPlate(color, 0.08, depthTest);
  bottomPlate.scale.set(scaleXZ, 1, scaleXZ);
  root.add(bottomPlate);

  const topPlate = buildHullPlate(color, -0.08, depthTest);
  topPlate.scale.set(scaleXZ, 1, scaleXZ);
  topPlate.position.y = standHeight;
  root.add(topPlate);

  const spine = buildVerticalAxis(color, 1, depthTest);
  spine.scale.y = standHeight;
  root.add(spine);

  const viewDir = new THREE.Group();
  viewDir.position.y = eyeStand;
  const dirGeo = new THREE.BufferGeometry();
  dirGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [
        0, 0, 0, 0, 0, -24,
        0, 0, -24, -4, 0, -19,
        0, 0, -24, 4, 0, -19,
      ],
      3,
    ),
  );
  const dirMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest, depthWrite: depthTest });
  viewDir.add(new THREE.LineSegments(dirGeo, dirMat));
  root.add(viewDir);

  const topExt = buildVerticalAxis(STAND_REF_COLOR, 1, depthTest);
  topExt.visible = false;
  root.add(topExt);

  const bottomExt = buildVerticalAxis(STAND_REF_COLOR, -1, depthTest);
  bottomExt.visible = false;
  root.add(bottomExt);

  const renderOrder = opts.renderOrder;
  root.traverse((c) => {
    c.frustumCulled = false;
    if (renderOrder !== undefined) c.renderOrder = renderOrder;
  });

  return { root, bottomPlate, topPlate, spine, viewDir, topExt, bottomExt };
}

/** 更新极简 AABB 模型的位置、碰撞箱高度、红线延伸与眼高视线朝向。 */
export function updatePlayerHullGhost(rig: PlayerHullGhost, pose: PlayerHullPose): void {
  rig.root.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
  if (pose.halfWidth !== undefined) {
    const s = pose.halfWidth / BASE_HALF_WIDTH;
    rig.bottomPlate.scale.set(s, 1, s);
    rig.topPlate.scale.set(s, 1, s);
  }
  const hullH = pose.hullHeight;
  rig.topPlate.position.y = hullH;
  rig.spine.scale.y = hullH;

  const showTopExt = pose.standTopExt > 0.05;
  rig.topExt.visible = showTopExt;
  if (showTopExt) {
    rig.topExt.position.y = hullH;
    rig.topExt.scale.y = pose.standTopExt;
  }

  const showBottomExt = pose.standBottomExt > 0.05;
  rig.bottomExt.visible = showBottomExt;
  if (showBottomExt) {
    rig.bottomExt.scale.y = pose.standBottomExt;
  }

  rig.viewDir.position.y = pose.eyeHeight;
  rig.viewDir.rotation.set(pose.pitchDeg * DEG2RAD, pose.yawDeg * DEG2RAD, 0, 'YXZ');
  rig.root.updateMatrixWorld(true);
}

/** 按 CS:S 对称蹲起语义计算当前姿态的箱高、红线延伸与默认眼高。 */
export function computeCssHullState(opts: {
  ducked: boolean;
  onGround: boolean;
  standHeight: number;
  duckHeight: number;
  eyeHeight?: number;
}): { hullHeight: number; standTopExt: number; standBottomExt: number; eyeHeight: number } {
  const { ducked, onGround, standHeight, duckHeight } = opts;
  const eyeStand = 64 * (standHeight / 72);
  const eyeDuck = 47 * (duckHeight / 55);
  const eyeHeight = opts.eyeHeight ?? (ducked ? eyeDuck : eyeStand);
  if (!ducked) {
    return { hullHeight: standHeight, standTopExt: 0, standBottomExt: 0, eyeHeight };
  }
  const deltaH = Math.max(0, standHeight - duckHeight);
  if (onGround) {
    return { hullHeight: duckHeight, standTopExt: deltaH, standBottomExt: 0, eyeHeight };
  }
  const half = deltaH * 0.5;
  return { hullHeight: duckHeight, standTopExt: half, standBottomExt: half, eyeHeight };
}

/** 释放模型几何与材质。 */
export function disposePlayerHullGhost(rig: PlayerHullGhost): void {
  rig.root.traverse((child) => {
    const node = child as THREE.Object3D & {
      geometry?: THREE.BufferGeometry;
      material?: THREE.Material | THREE.Material[];
    };
    node.geometry?.dispose();
    const mat = node.material;
    if (Array.isArray(mat)) for (const m of mat) m.dispose();
    else mat?.dispose();
  });
}
