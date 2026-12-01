/**
 * 回放的 3D 呈现层：为每条轨道建一组「轨迹线 + tick 数据点 + 幽灵实体 + 起终点标记」。
 *
 * 职责边界：本文件只把采样结果写进 `three` 对象，不做时间换算（在
 * `apps/viewer/src/replay/tracks.ts` 的 `TrackSet`）、不管播放状态（在
 * `apps/viewer/src/replay/player.ts` 的 `ReplayPlayer`）、不建面板控件。
 *
 * 关键不变量：
 * - 每条轨道的五个对象都**独立** `scene.add`（不成组），显隐逐个设置，故每次重建都必须
 *   把旧对象全部移除，否则场景里会残留上一批轨迹；
 * - 采样坐标的语义是**脚底**（viewer 为 Y-up）：轨迹线与 tick 点抬高 8 HU 画，起终点标记抬高 16 HU；
 * - `Track.visible` 与三个显示开关的关系——轨迹线受 `showTrail`、tick 点受 `showTickNodes`、
 *   幽灵受 `showGhost`，三者的位姿/可见性都再与 `Track.visible` 相与；只有幽灵会因
 *   「第一人称且正是跟随目标」额外隐藏（它贴在相机上会挡满屏），轨迹线、tick 点与起终点标记不受影响。
 *
 * 交互方：每个回放会话（`apps/viewer/src/replay/session.ts` 的 `ReplaySession`）持有一个实例，
 * 由会话在轨道变化时调 `setTracks`、在帧循环里每帧调 `update`；`Timeline` 的三个复选框经
 * `setTrailVisible` / `setGhostVisible` / `setTickNodesVisible` 写三个开关位。
 */

import * as THREE from 'three';
import {
  DEG2RAD,
  EYE_STAND,
  HULL_HALF_WIDTH,
  HULL_STAND_HEIGHT,
} from '../core/constants.js';
import type { ViewerScene } from '../core/scene.js';
import type { Clip, Track, TrackSample } from './types.js';
import type { PlayMode } from './player.js';

/** 轨迹线抽稀上限（点数）：`stride = max(1, ceil(clip.count / 本值))`，采样点数 = `floor((clip.count − 1) / stride) + 1`，恒不超过本值。 */
const MAX_TRAIL_POINTS = 40000;

/** 极简起源 AABB 碰撞箱幽灵：世界轴对齐的底/顶面方形轮廓 + 单根中心高度竖线 + 眼高视线箭头 + 蹲伏态站立身高参考红线。 */
export interface GhostRig {
  root: THREE.Group;
  topPlate: THREE.Group;
  spine: THREE.Line;
  viewDir: THREE.Group;
  topExt: THREE.Line;
  bottomExt: THREE.Line;
}

interface TrackObjects {
  trackId: string;
  trail: THREE.Line;
  /** 每帧一个方点的 tick 数据点（`Clip.count` 个点，不抽稀）。 */
  tickNodes: THREE.Points;
  ghost: GhostRig;
  startMark: THREE.Mesh;
  endMark: THREE.Mesh;
}

export class ReplayVisuals {
  /** 轨迹线总开关（时间轴的「轨迹线」复选框写它）。 */
  showTrail = true;
  /** 幽灵总开关（时间轴的「幽灵」复选框写它）。 */
  showGhost = true;
  /** tick 数据点总开关（时间轴的「tick 点」复选框写它）。 */
  showTickNodes = true;

  /**
   * **按轨道的 tick 点开关**（覆写全局 `showTickNodes`）。
   *
   * 为什么需要它：`showTickNodes` 是**本实例内全局单份**的，而录像会话按人物逐个开关
   * tick 点（详情里的复选框）—— 没有这条覆盖，「关掉某一个人的点」会把本会话全部轨道的
   * 点一起关掉。记录会话继续用全局开关（它那条时间轴上的复选框）。
   * 两个会话各有自己的实例，故两边即使轨道 id 重名（都从 `track-1` 起）也不会串。
   */
  private readonly tickByTrack = new Map<string, boolean>();

  /** 已建对象表，下标与 `setTracks` 传入的顺序一致；`update` 靠 `trackId` 找回对应项。 */
  private objects: TrackObjects[] = [];

  /**
   * **本会话是否上场**。
   *
   * 记录（`.replay`）与录像（`.dem`）各持一个实例、各自只建自己那条链路的轨道对象，两个实例
   * 的对象都留在同一个 `three` 场景里；切换 tab 只改这个开关，**不销毁另一边的几何**
   * （切回来即刻可见，也不必为几十万采样点重建 BufferGeometry）。
   * 为假时 `update` 直接把全部对象熄灭后返回。
   */
  private active = true;

  constructor(private readonly scene: ViewerScene) {}

  /** 本会话上场 / 下场；上场时立刻按当前采样重算一次显隐，不等下一帧。 */
  setActive(on: boolean, samples?: readonly TrackSample[], mode: PlayMode = 'first', followId: string | null = null): void {
    this.active = on;
    if (on) this.update(samples ?? [], mode, followId);
    else this.hideAll();
  }

  /** 把本会话的全部对象熄灭（下场时调用）。 */
  private hideAll(): void {
    for (const o of this.objects) {
      o.trail.visible = false;
      o.tickNodes.visible = false;
      o.ghost.root.visible = false;
      o.startMark.visible = false;
      o.endMark.visible = false;
    }
  }

  /** 按传入顺序整体重建：先 `clear` 再逐条建。`Clip.count = 0` 的轨道被跳过（建不出几何）。 */
  setTracks(tracks: readonly Track[]): void {
    this.clear();
    for (const track of tracks) {
      const objs = buildTrackObjects(track);
      if (!objs) continue;
      for (const o of [objs.trail, objs.tickNodes, objs.ghost.root, objs.startMark, objs.endMark]) this.scene.add(o);
      this.objects.push(objs);
    }
    if (!this.active) this.hideAll();
  }

  /**
   * 每帧更新：先用采样数组与 `Track.visible` 定各对象显隐，再更新幽灵位姿、蹲/站包络高度与眼高视线。
   * 采样表里找不到该轨道时按可见处理（对象与轨道集不同步的过渡帧）；没有采样则不写位姿、隐藏幽灵。
   * Source 玩家碰撞箱是世界轴对齐 AABB，故 `ghost.root` 只写位置不旋转，只有眼高处的 `viewDir` 按 `'YXZ'` 旋转。
   */
  update(samples: readonly TrackSample[], mode: PlayMode, followId: string | null): void {
    if (!this.active) {
      this.hideAll();
      return;
    }
    for (const o of this.objects) {
      const entry = samples.find((s) => s.track.id === o.trackId);
      const visible = entry ? entry.track.visible : true;
      o.trail.visible = this.showTrail && visible;
      // **总开关是权威**：`showTickNodes`（时间轴「tick 点」复选框）与「这条轨道自己有没有被关掉」
      // 是**相与**关系。早先写成 `tickByTrack.get(...) ?? showTickNodes`（覆写），而录像会话每次切人都会
      // 写一条 per-track 的「显示」⇒ 总开关**永远轮不到**生效，那个复选框点了没反应（owner 实测：像装饰品）。
      o.tickNodes.visible = this.showTickNodes && (this.tickByTrack.get(o.trackId) ?? true) && visible;
      o.startMark.visible = visible;
      o.endMark.visible = visible;

      const hideGhost = !this.showGhost || !visible || (mode === 'first' && o.trackId === followId);
      const sample = entry?.sample ?? null;
      if (!sample || hideGhost) {
        o.ghost.root.visible = false;
        continue;
      }
      o.ghost.root.visible = true;
      o.ghost.root.position.set(sample.pos[0], sample.pos[1], sample.pos[2]);
      const hullH = sample.hullHeight;
      o.ghost.topPlate.position.y = hullH;
      o.ghost.spine.scale.y = hullH;
      const showTopExt = sample.standTopExt > 0.05;
      o.ghost.topExt.visible = showTopExt;
      if (showTopExt) {
        o.ghost.topExt.position.y = hullH;
        o.ghost.topExt.scale.y = sample.standTopExt;
      }
      const showBottomExt = sample.standBottomExt > 0.05;
      o.ghost.bottomExt.visible = showBottomExt;
      if (showBottomExt) {
        o.ghost.bottomExt.scale.y = sample.standBottomExt;
      }
      o.ghost.viewDir.position.y = sample.eyeHeight;
      o.ghost.viewDir.rotation.set(
        sample.ang[1] * DEG2RAD,
        sample.ang[0] * DEG2RAD,
        0,
        'YXZ',
      );
    }
  }

  /** 轨迹线总开关（时间轴复选框的回调）。 */
  setTrailVisible(v: boolean): void {
    this.showTrail = v;
  }

  /** 幽灵总开关（时间轴复选框的回调）。 */
  setGhostVisible(v: boolean): void {
    this.showGhost = v;
  }

  /** tick 数据点总开关（时间轴复选框的回调）。 */
  /** 设置**某一条轨道**的 tick 点显隐（录像页按人物逐个设置）。 */
  setTickNodesVisibleFor(trackId: string, v: boolean): void {
    this.tickByTrack.set(trackId, v);
  }

  setTickNodesVisible(v: boolean): void {
    this.showTickNodes = v;
  }

  /** 移除并释放全部已建对象，随后清空对象表。 */
  clear(): void {
    for (const o of this.objects) {
      for (const obj of [o.trail, o.tickNodes, o.ghost.root, o.startMark, o.endMark]) {
        this.scene.remove(obj);
        disposeTree(obj);
      }
    }
    this.objects = [];
  }
}

/**
 * 建一条轨道的五个对象；`Clip.count = 0` 时返回 null（起终点标记取不到帧，几何无法成型）。
 * 起点标记画在首帧、终点标记画在末帧，横坐标与纵坐标分别取 `clip.pos` 与 `clip.pos + 16`。
 */
function buildTrackObjects(track: Track): TrackObjects | null {
  const clip = track.clip;
  if (clip.count === 0) return null;

  const trail = buildTrail(clip, track.color);
  const tickNodes = buildTickNodes(clip, track.color);
  const ghost = buildGhost(track.color);

  const startMark = buildMark(track.color, 14, 0.95);
  const endMark = buildMark(track.color, 9, 0.55);
  startMark.position.set(clip.pos[0], clip.pos[1] + 16, clip.pos[2]);
  const last = (clip.count - 1) * 3;
  endMark.position.set(clip.pos[last], clip.pos[last + 1] + 16, clip.pos[last + 2]);

  return { trackId: track.id, trail, tickNodes, ghost, startMark, endMark };
}

/**
 * 抽稀后的轨迹线：`stride = max(1, ceil(total / MAX_TRAIL_POINTS))`（`total = clip.count`），
 * 采样点数 `count = floor((total − 1) / stride) + 1`（恒 ≤ MAX_TRAIL_POINTS），按 stride 取样，
 * 每个点抬高 8 HU；取满后把末点覆盖到最后一格，保证收尾连到终点。
 * 材质走 `LineBasicMaterial`（半透明 0.85），并关掉视锥剔除。
 */
function buildTrail(clip: Clip, color: number): THREE.Line {
  const total = clip.count;
  const stride = Math.max(1, Math.ceil(total / MAX_TRAIL_POINTS));
  const count = Math.floor((total - 1) / stride) + 1;
  const arr = new Float32Array(count * 3);
  let w = 0;
  for (let i = 0; i < total && w < count; i += stride) {
    arr[w * 3] = clip.pos[i * 3];
    arr[w * 3 + 1] = clip.pos[i * 3 + 1] + 8;
    arr[w * 3 + 2] = clip.pos[i * 3 + 2];
    w++;
  }
  // 末点补齐（保证收尾连到终点）
  if (w === count && count > 1) {
    const last = (total - 1) * 3;
    arr[(count - 1) * 3] = clip.pos[last];
    arr[(count - 1) * 3 + 1] = clip.pos[last + 1] + 8;
    arr[(count - 1) * 3 + 2] = clip.pos[last + 2];
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85 });
  const line = new THREE.Line(geo, mat);
  line.frustumCulled = false;
  return line;
}

/** tick 数据点：逐帧一个顶点（不抽稀，tick 密度即信息量），抬高 8 HU 画；点材质 size 5、开 sizeAttenuation，故近大远小。 */
function buildTickNodes(clip: Clip, color: number): THREE.Points {
  const total = clip.count;
  const arr = new Float32Array(total * 3);
  for (let i = 0; i < total; i++) {
    arr[i * 3] = clip.pos[i * 3];
    arr[i * 3 + 1] = clip.pos[i * 3 + 1] + 8;
    arr[i * 3 + 2] = clip.pos[i * 3 + 2];
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  // 无贴图的 THREE.Points 渲染为方块——与 debug 权威帧方点同款观感
  const mat = new THREE.PointsMaterial({
    color,
    size: 5,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.9,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  return pts;
}
/** 极简起源玩家 AABB 碰撞轮廓板：32×32 HU 线框 + 淡淡半透明填充面（`yOffset` 用于防贴地/贴顶 Z-fighting）。 */
function buildHullPlate(color: number, yOffset: number): THREE.Group {
  const g = new THREE.Group();
  const hw = HULL_HALF_WIDTH;

  const outlineGeo = new THREE.BufferGeometry();
  outlineGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [
        -hw, yOffset, -hw,
        hw, yOffset, -hw,
        hw, yOffset, hw,
        -hw, yOffset, hw,
      ],
      3,
    ),
  );
  const outlineMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 });
  g.add(new THREE.LineLoop(outlineGeo, outlineMat));

  const fillGeo = new THREE.PlaneGeometry(hw * 2, hw * 2);
  const fillMat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const fill = new THREE.Mesh(fillGeo, fillMat);
  fill.rotation.x = -Math.PI / 2;
  fill.position.y = yOffset * 0.6;
  g.add(fill);

  return g;
}

const STAND_REF_COLOR = 0xff4d4d;

/**
 * 幽灵实体：极简世界轴对齐 Source AABB 碰撞轮廓（32×32 HU 占地与头顶面积，站立 72 HU / 蹲伏按引擎档 55 或 54 HU）——
 * 底面方框 + 顶面方框 + 单根中心高度竖线 + 眼高视线箭头 + 蹲伏时向不按蹲状态延伸的红色中心轴参考线。
 */
export function buildGhost(color: number): GhostRig {
  const root = new THREE.Group();

  const bottomPlate = buildHullPlate(color, 0.08);
  root.add(bottomPlate);

  const topPlate = buildHullPlate(color, -0.08);
  topPlate.position.y = HULL_STAND_HEIGHT;
  root.add(topPlate);

  const spineGeo = new THREE.BufferGeometry();
  spineGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 1, 0], 3));
  const spineMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 });
  const spine = new THREE.Line(spineGeo, spineMat);
  spine.scale.y = HULL_STAND_HEIGHT;
  root.add(spine);

  const viewDir = new THREE.Group();
  viewDir.position.y = EYE_STAND;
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
  const dirMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 });
  viewDir.add(new THREE.LineSegments(dirGeo, dirMat));
  root.add(viewDir);

  const topExtGeo = new THREE.BufferGeometry();
  topExtGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 1, 0], 3));
  const topExt = new THREE.Line(
    topExtGeo,
    new THREE.LineBasicMaterial({ color: STAND_REF_COLOR, transparent: true, opacity: 0.9 }),
  );
  topExt.visible = false;
  root.add(topExt);

  const bottomExtGeo = new THREE.BufferGeometry();
  bottomExtGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, -1, 0], 3));
  const bottomExt = new THREE.Line(
    bottomExtGeo,
    new THREE.LineBasicMaterial({ color: STAND_REF_COLOR, transparent: true, opacity: 0.9 }),
  );
  bottomExt.visible = false;
  root.add(bottomExt);

  root.traverse((c) => {
    c.frustumCulled = false;
  });

  return { root, topPlate, spine, viewDir, topExt, bottomExt };
}

/** 起终点标记：球体（半径与不透明度由调用方给，起点大而亮、终点小而暗），位置由调用方设。 */
function buildMark(color: number, radius: number, opacity: number): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(radius, 16, 12),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity }),
  );
}

/**
 * 释放子树的几何体与材质：**不按类型判**——`Mesh` / `Line` / `Points` 都带 `geometry` + `material`，
 * 按「有没有」释放即可，故轨迹线（`THREE.Line`）与 tick 数据点（`THREE.Points`）同样被释放。
 */
function disposeTree(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    // 不按类型判：Mesh / Line / Points 都带 geometry + material，按「有没有」释放（T-121）
    const node = child as THREE.Object3D & { geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
    node.geometry?.dispose();
    const mat = node.material;
    if (Array.isArray(mat)) for (const m of mat) m.dispose();
    else mat?.dispose();
  });
}
