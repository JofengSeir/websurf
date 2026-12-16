/** 物理路径记录器：把两条物理计算线的脚底中心点轨迹各记成一串节点，供 debug 面板绘制、统计与导出。 */
import * as THREE from 'three';
import {
  buildPlayerHullGhost,
  computeCssHullState,
  disposePlayerHullGhost,
  updatePlayerHullGhost,
  type PlayerHullGhost,
} from '../renderer-shared/scene/player-hull-ghost.js';

/** 路径节点。 */
export interface PathPoint {
  /** 时间戳（ms）：调用方传入的 `performance.now`；tick 节点另经非递减钳制。 */
  t: number;
  /** 脚底中心坐标（HU）——`PhysWorld` 状态的三元组原样，不做任何换算。 */
  x: number;
  y: number;
  z: number;
  /** 残差（HU）：权威位置与发布位置的差；当前调用点恒传 `undefined`，导出 CSV 该列为空。 */
  residual?: number;
  /** 垂距（HU）：该 tick 点到渲染折线的最短距离；仅当 `perpDistAt` 返回有限值时才存在。 */
  perp?: number;
  /** 该 render 节点是在记录状态下落点的（绘制/导出/计数只看它）。 `addRender` 在未记录期直接早退，故该字段当前恒为 true——保留给导出过滤的形状兼容。 */
  rec?: boolean;
  /** 以下字段只在记录期节点上出现，用于离线逐帧重放与 3D 人物状态模型回放： */
  /** 该步结束后的速度（HU/s，PhysWorld 原样）。 */
  vx?: number;
  vy?: number;
  vz?: number;
  /** 该步结束后是否着地（0/1）。 */
  g?: number;
  /** 本步使用的按键掩码（与 `KEY_MASK` 同源）。 */
  k?: number;
  /** 本步推进的物理步长（秒）。 */
  dt?: number;
  /** 本步结束后的朝向（度，PhysWorld 原样）：离线重放时 `wishdir` 由它决定，缺了就复现不了移动。 */
  yaw?: number;
  pitch?: number;
  /** 当前眼高（HU，相对脚底）。 */
  eye?: number;
  /** 是否处于蹲伏碰撞箱态（0/1）。 */
  duck?: number;
}

/** 路径人物状态模型采样结果。 */
export interface PathGhostSample {
  t: number;
  pos: [number, number, number];
  yawDeg: number;
  pitchDeg: number;
  onGround: boolean;
  ducked: boolean;
  hullHeight: number;
  eyeHeight: number;
  standTopExt: number;
  standBottomExt: number;
}

/** 一组距离值的分布统计（HU）。 */
export interface DistStats {
  /** 样本数。 */
  n: number;
  /** 算术平均。 */
  mean: number;
  /** 最近秩中位数。 */
  p50: number;
  /** 最近秩 95 分位。 */
  p95: number;
  /** 最大值。 */
  max: number;
}

/** 空统计：n=0，其余字段为 0（不是 NaN，便于 UI 直接 `toFixed`）。`distStats` 在空输入时返回的就是这个模块级对象本身（同一引用，调用方只读）。 */
const EMPTY_STATS: DistStats = { n: 0, mean: 0, p50: 0, p95: 0, max: 0 };

/** 最近秩分位数 `sorted[min(n-1, floor(n*q))]`。 `sorted` 须已升序；空数组返回 0。 */
function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/** 距离分布统计（mean/中位/p95/最大）：先复制再升序排序，O(n log n)；空输入返回 `EMPTY_STATS`。 */
function distStats(values: number[]): DistStats {
  if (!values.length) return EMPTY_STATS;
  const sorted = values.slice().sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  return {
    n: sorted.length,
    mean: sum / sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

/** 折线形状自检统计（面板显示，见 `PathRecorder.shapeStats`）。 */
export interface PathShapeStats {
  total: number;
  axis: number;
  hard45: number;
  drawnLen: number;
  directLen: number;
  lenRatio: number;
}

/** 三组路径距离统计（HU），口径不同、不可互相替代（见 `PathRecorder.deviStats`）。 */
export interface PathDeviStats {
  n: number;
  mean: number;
  max: number;
  green: number;
  yellow: number;
  red: number;
  perp: DistStats;
  residual: DistStats;
}

/** 渲染物理线颜色（青）。 */
const RENDER_COLOR = 0x22d3ee;
/** tick 物理线的线与节点方点颜色（琥珀）。 */
const TICK_COLOR = 0xf59e0b;
/** 偏差梳颜色（洋红）：每段连一个 tick 节点与其同时刻的渲染位置。 */
const DEVI_COLOR = 0xff3bd0;
/** 每个缓冲的初始顶点容量；写满时由 `LineBuffer.grow` 翻倍。 */
const INITIAL_CAP = 8192;

/** 缓冲绘制模式：`'line'` 节点直连、`'points'` 节点标记、`'segments'` 顶点成对成段。 */
type BufMode = 'line' | 'points' | 'segments';

/** 跳变阈值（HU）：相邻节点距离超过它就不连线——既不画线段，也不把该段算进垂距候选与形状自检。传送/重生会造成远超此值的位移，连起来是一条横跨地图的假直线。 */
const JUMP_BREAK = 100;

/** 面板垂距的近似时间窗（ms，单侧）。 */
const PERP_WINDOW_MS = 250;

/** tick 段按折角着色，只有两档：≤20° 保持 tick 线本色（琥珀），>20° 染红标出硬折角。返回顶点色三元组（0..1 的分量）。 */
function turnColor(deg: number): [number, number, number] {
  if (deg <= 20) return [0.96, 0.62, 0.04]; // 琥珀 = TICK_COLOR 分量除以 255
  return [1.0, 0.15, 0.15]; // 红：>20° 的硬折角
}

/** 偏差梳按偏差大小分级着色（HU）：≤10 绿、≤30 黄、>30 红；门限与 `deviGreen`/`deviYellow`/`deviRed` 计数一致。 */
function deviColor(hu: number): [number, number, number] {
  if (hu <= 10) return [0.15, 0.85, 0.4]; // 绿：小偏差
  if (hu <= 30) return [1.0, 0.85, 0.15]; // 黄：中等偏差
  return [1.0, 0.15, 0.15]; // 红：大偏差
}

/** 两点距离是否超过 `JUMP_BREAK`（跳变：传送/重生）。 */
function isJump(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) > JUMP_BREAK;
}

/** 三点折角（度，0 = 共线）：取 `a→b` 与 `b→c` 两段的夹角；任一段长度 < 1e-9 时返回 0。余弦先钳位到 [-1, 1] 再 `acos`，避免浮点越界得到 NaN。 */
function turnDeg(
  a: { x: number; y: number; z: number },
  b: { x: number; y: number; z: number },
  c: { x: number; y: number; z: number },
): number {
  const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
  const vx = c.x - b.x, vy = c.y - b.y, vz = c.z - b.z;
  const lu = Math.hypot(ux, uy, uz), lv = Math.hypot(vx, vy, vz);
  if (lu < 1e-9 || lv < 1e-9) return 0;
  const cos = (ux * vx + uy * vy + uz * vz) / (lu * lv);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

/** 单条线的动态顶点缓冲：预分配 + 写满翻倍 + `setDrawRange` 增量绘制。 */
class LineBuffer {
  /** 挂到组里的绘制对象（`Line` / `LineSegments` / `Points`）。 */
  readonly object: THREE.Object3D;
  /** 与 `object` 同源的材质（`LineBasicMaterial` 或 `PointsMaterial`），`dispose` 用。 */
  private readonly mat: THREE.Material;
  /** 顶点坐标数组（长度 = 容量 × 3），翻倍时整体换新数组。 */
  private pos: Float32Array;
  private attr: THREE.BufferAttribute;
  /** 顶点色数组；仅 `useColors` 为真时创建。 */
  private col: Float32Array | null = null;
  private colAttr: THREE.BufferAttribute | null = null;
  private readonly geo: THREE.BufferGeometry;
  /** 已写入的顶点数。 */
  private count = 0;

  constructor(color: number, renderOrder: number, mode: BufMode = 'line', pointSize = 4, useColors = false) {
    this.pos = new Float32Array(INITIAL_CAP * 3);
    this.attr = new THREE.BufferAttribute(this.pos, 3);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', this.attr);
    if (useColors) {
      this.col = new Float32Array(INITIAL_CAP * 3);
      this.colAttr = new THREE.BufferAttribute(this.col, 3);
      this.colAttr.setUsage(THREE.DynamicDrawUsage);
      this.geo.setAttribute('color', this.colAttr);
    }
    this.geo.setDrawRange(0, 0);
    if (mode === 'points') {
      // 节点标记：PointsMaterial 不吃光照；sizeAttenuation=false 使屏幕尺寸恒定，depthTest=false 使其不被遮挡
      const pmat = new THREE.PointsMaterial({
        color,
        size: pointSize,
        sizeAttenuation: false,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: 0.95,
      });
      this.object = new THREE.Points(this.geo, pmat);
      this.mat = pmat;
    } else {
      const mat = new THREE.LineBasicMaterial({
        color: useColors ? 0xffffff : color,
        vertexColors: useColors,
        // 'segments' 模式（tick 段与偏差梳）关深度测试：这些线就是用来读数值的，不能被墙挡住
        depthTest: mode !== 'segments',
        depthWrite: false,
        transparent: true,
        opacity: 0.95,
      });
      this.object = mode === 'segments' ? new THREE.LineSegments(this.geo, mat) : new THREE.Line(this.geo, mat);
      this.mat = mat;
    }
    // 路径可横跨整张图：关掉视锥/包围球剔除，避免整条线被一次性剔掉
    this.object.frustumCulled = false;
    this.object.renderOrder = renderOrder;
    this.object.name = 'phys-path-line';
  }

  /** 已写入的顶点数（`'segments'` 下 = 段数 × 2）。 */
  get length(): number {
    return this.count;
  }

  /** 容量翻倍。`BufferAttribute` 不能改底层数组长度，故新建数组 + 新建 attribute 再挂回几何体； `drawRange` 存在几何体上，替换 attribute 不影响它。 */
  private grow(): void {
    const cap = this.pos.length / 3;
    const next = new Float32Array(cap * 2 * 3);
    next.set(this.pos);
    this.pos = next;
    this.attr = new THREE.BufferAttribute(this.pos, 3);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', this.attr);
    if (this.col) {
      const nc = new Float32Array(cap * 2 * 3);
      nc.set(this.col);
      this.col = nc;
      this.colAttr = new THREE.BufferAttribute(this.col, 3);
      this.colAttr.setUsage(THREE.DynamicDrawUsage);
      this.geo.setAttribute('color', this.colAttr);
    }
  }

  /** 追加一个顶点（写满则先 `grow`）。 */
  push(x: number, y: number, z: number, rgb?: [number, number, number]): void {
    if (this.count >= this.pos.length / 3) this.grow();
    const o = this.count * 3;
    this.pos[o] = x;
    this.pos[o + 1] = y;
    this.pos[o + 2] = z;
    if (this.col && rgb) {
      this.col[o] = rgb[0];
      this.col[o + 1] = rgb[1];
      this.col[o + 2] = rgb[2];
    }
    this.count++;
    this.geo.setDrawRange(0, this.count);
    // 只回传本次写入的 3 个分量（addUpdateRange）：只置 needsUpdate 会让整块属性（容量按需翻倍，
    // 可达上万顶点）每个 tick 全量重传。three r165 的 WebGLAttributes 会按 updateRanges 分块上传。
    this.attr.addUpdateRange(o, 3);
    this.attr.needsUpdate = true;
    if (this.colAttr) {
      this.colAttr.addUpdateRange(o, 3);
      this.colAttr.needsUpdate = true;
    }
  }

  /** 压入一段（成对顶点，同色）——`'segments'` 模式用；两顶点各走一次 `push`，调用方按跳变与否决定整段压不压（不压即自然断开）。 */
  pushPair(
    a: [number, number, number],
    b: [number, number, number],
    rgb: [number, number, number],
  ): void {
    this.push(a[0], a[1], a[2], rgb);
    this.push(b[0], b[1], b[2], rgb);
  }

  /** 计数与绘制范围归零（不释放数组、不清颜色槽、不动 attribute）。 */
  clear(): void {
    this.count = 0;
    this.geo.setDrawRange(0, 0);
  }

  /** 前 `count` 个顶点的坐标视图（`subarray`，与内部缓冲共享内存）：只读使用；`grow` 重新分配后先前返回的视图失效。 */
  positions(): Float32Array {
    return this.pos.subarray(0, this.count * 3);
  }

  /** 释放几何体与材质（不释放坐标/颜色数组，也不把对象从组里摘除）。 */
  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}

/** 两条物理线的路径记录器：一个场景组 + 四个绘制缓冲 + 两份节点真值 + 统计累加量。 */
export class PathRecorder {
  /** 挂进场景的组（两条线 + tick 节点方点 + 偏差梳四个对象），组名固定 `'phys-path'`。 */
  readonly group = new THREE.Group();
  /** render 线的绘制缓冲（分段、固定色；节点真值是 `renderNodes`）。 */
  private readonly renderBuf = new LineBuffer(RENDER_COLOR, 3, 'segments');
  /** tick 线的绘制缓冲（分段、顶点色按折角；计数与导出用 `tickNodes`）。 */
  private readonly tickBuf = new LineBuffer(TICK_COLOR, 2, 'segments', 4, true);
  /** tick 节点方点缓冲（`'points'` 模式，屏幕尺寸恒定，跳变点也会落点）。 */
  private readonly tickDots = new LineBuffer(TICK_COLOR, 4, 'points', 4);
  /** 偏差梳缓冲（分段、顶点色按偏差分级）。 */
  private readonly deviBuf = new LineBuffer(DEVI_COLOR, 5, 'segments', 4, true);
  /** 两条线对应的极简 Source AABB 人物状态模型（渲染=青，tick=琥珀，穿透遮挡）。 */
  private readonly renderGhost: PlayerHullGhost = buildPlayerHullGhost(RENDER_COLOR, { renderOrder: 6, depthTest: false });
  private readonly tickGhost: PlayerHullGhost = buildPlayerHullGhost(TICK_COLOR, { renderOrder: 7, depthTest: false });
  private tickVisible = true;
  private dotsVisible = true;
  private ghostVisible = true;
  private hull = { halfWidth: 16, standHeight: 72, duckHeight: 55 };
  /** render 线节点真值：含未记录期 append 的节点（绘制/导出/垂距参照都读这份）。 */
  private renderNodes: PathPoint[] = [];
  /** 记录期落点的 render 节点数（= `counts.render`；见 `addRender`）。 */
  private recordedRenderCount = 0;
  /** tick 线节点真值（也是导出与统计的口径）。 */
  private tickNodes: PathPoint[] = [];
  /** 每个 tick 节点是否发生跳变（与 `tickNodes` 同长，供延后结算偏差梳跳过跳变）。 */
  private tickJumped: boolean[] = [];
  /** 尚未结算偏差梳的首个 `tickNodes` 下标。 */
  private pendingDeviIdx = 0;
  /** 尚未结算垂距（需等 `renderNodes` 覆盖 `t + PERP_WINDOW_MS`）的首个 `tickNodes` 下标。 */
  private pendingPerpIdx = 0;
  /** 分段绘制用：上一个已记录的 render 节点；未记录时不更新，跳变时照常前移（只跳过连线）。 */
  private prevRender: PathPoint | null = null;
  /** 最近两个已落点的 tick 节点：着色需要 `prevTick2 → prevTick1 → p` 三点折角。 */
  private prevTick1: PathPoint | null = null;
  private prevTick2: PathPoint | null = null;
  /** 记录开关：`start`/`stop` 写，`addTick`/`addRender`/导出/计数读。 */
  private recording = false;
  /** 统计缓存版本号：`addTick`/`clear` 改动数据时自增；面板 10Hz 轮询据此复用上次结果。 */
  private statsVersion = 0;
  /** `deviStats` 缓存（版本未变时直接复用，跳过两个 O(n log n) 排序）。 */
  private deviCache: { version: number; value: PathDeviStats } | null = null;
  /** `shapeStats` 缓存（版本未变时直接复用，跳过绘制缓冲全量扫描）。 */
  private shapeCache: { version: number; value: PathShapeStats } | null = null;
  /** 上一个已记录的固定步号（本地单调 `tickSeq`，自 0 起；-1 为哨兵，与任何真实步号都不等）。 */
  private lastTickVa = -1;
  /** 上一个 tick 节点的时间戳（非递减守卫）。 */
  private lastTickT = Number.NEGATIVE_INFINITY;
  /** 偏差梳累加量（HU）：和、计数、最大值（均为时间对齐偏差）。 */
  private deviSum = 0;
  private deviCount = 0;
  private deviMax = 0;
  /** 偏差梳分级计数（≤10 / ≤30 / >30 HU，门限与 `deviColor` 一致）。 */
  private deviGreen = 0;
  private deviYellow = 0;
  private deviRed = 0;
  /** 折线形状自检的累加量（面板实时显示）：用于判定画出来的折线是否被展开成轴对齐阶梯。 */
  private segTotal = 0;
  private segAxis = 0;
  private segHard45 = 0;
  /** 非跳变 tick 段的节点间距之和（与绘制缓冲实际长度比 → 是否被展开成阶梯）。 */
  private segDirectLen = 0;

  /** 建组（组名 `'phys-path'`）并把绘制对象与人物状态模型挂入。 */
  constructor() {
    this.group.name = 'phys-path';
    this.deviBuf.object.visible = false;
    this.renderGhost.root.visible = false;
    this.tickGhost.root.visible = false;
    this.group.add(
      this.renderBuf.object,
      this.tickBuf.object,
      this.tickDots.object,
      this.deviBuf.object,
      this.renderGhost.root,
      this.tickGhost.root,
    );
  }

  /** 同步当前碰撞箱三围（半宽/站高/蹲高，HU）。 */
  setHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    if (Number.isFinite(halfWidth) && halfWidth > 0) this.hull.halfWidth = halfWidth;
    if (Number.isFinite(standHeight) && standHeight > 0) this.hull.standHeight = standHeight;
    if (Number.isFinite(duckHeight) && duckHeight > 0) this.hull.duckHeight = duckHeight;
  }

  /** 是否正在记录（读 `recording` 开关）。 */
  get isRecording(): boolean {
    return this.recording;
  }

  /** 开始记录。不清空已有节点（便于分多段累加；要清空请显式调 `clear`）。同时把 `lastTickVa` 置 -1：停/启之间会跨过重生或换图，下一个物理步必须无条件落点。 */
  start(): void {
    this.recording = true;
    // 重新开始会跨越重生/换图：把步号哨兵复位，使下一个物理步无条件记一次
    this.lastTickVa = -1;
  }

  /** 停止记录（已落点保留，`start` 后继续累加到同一份数据），并结算末尾尚未对齐的偏差统计。 */
  stop(): void {
    this.recording = false;
    this.settlePendingTicks(true);
  }

  /** 点数统计（UI 显示用；均为节点数，不是绘制顶点数）。 `render` = 记录期落点数（未记录期 `addRender` 直接早退，见 `addRender`）； `tick` = tick 节点数。 */
  counts(): { render: number; tick: number } {
    return { render: this.recordedRenderCount, tick: this.tickNodes.length };
  }

  /** 记一个渲染物理节点。调用点 `apps/debug/src/renderer/renderer-main.ts` 在每个物理步里调一次（`predPhys.tick` 之后读 `predPhys.state`）。 */
  addRender(
    t: number,
    x: number,
    y: number,
    z: number,
    extra?: {
      vx?: number; vy?: number; vz?: number; g?: number; k?: number; dt?: number;
      yaw?: number; pitch?: number; eye?: number; duck?: number;
    },
  ): void {
    if (!this.recording) return;
    const p: PathPoint = { t, x, y, z, rec: true };
    if (extra) {
      p.vx = extra.vx;
      p.vy = extra.vy;
      p.vz = extra.vz;
      p.g = extra.g;
      p.k = extra.k;
      p.dt = extra.dt;
      p.yaw = extra.yaw;
      p.pitch = extra.pitch;
      p.eye = extra.eye;
      p.duck = extra.duck;
    }
    this.recordedRenderCount++;
    const prev = this.prevRender;
    if (prev && !isJump(prev, p)) this.renderBuf.pushPair([prev.x, prev.y, prev.z], [x, y, z], [0, 0, 0]);
    this.prevRender = p;
    this.renderNodes.push(p);
    this.settlePendingTicks(false);
  }

  /** 记一个 tick 物理节点（主线程物理的固定步）。仅当 `va` 变化才落点；未在记录时直接返回，连 `lastTickVa` 也不更新。 */
  addTick(
    va: number,
    t: number,
    x: number,
    y: number,
    z: number,
    residual?: number,
    extra?: { yaw?: number; pitch?: number; g?: number; eye?: number; duck?: number },
  ): void {
    if (!this.recording) return;
    if (va === this.lastTickVa) return;
    this.lastTickVa = va;
    // 非递减钳制（见 lastTickT）：本文件不判断 t 的来源，只保证导出与二分查找所需的升序
    if (t < this.lastTickT) t = this.lastTickT;
    else this.lastTickT = t;
    const p: PathPoint = { t, x, y, z };
    if (residual !== undefined && Number.isFinite(residual)) p.residual = residual;
    if (extra) {
      p.yaw = extra.yaw;
      p.pitch = extra.pitch;
      p.g = extra.g;
      p.eye = extra.eye;
      p.duck = extra.duck;
    }
    const p1 = this.prevTick1;
    const p2 = this.prevTick2;
    // 跳变那一拍两线会因时序差异短暂拉开很远，那不是物理分歧：排除它，否则偏差统计与着色被传送污染
    const jumped = p1 !== null && isJump(p1, p);
    if (p1 && !jumped) {
      // 段 (p1→p) 的颜色取 p1 处的折角（由 p2→p1→p 决定；无 p2 时按 0° 处理）
      const turn = p2 ? turnDeg(p2, p1, p) : 0;
      this.tickBuf.pushPair([p1.x, p1.y, p1.z], [x, y, z], turnColor(turn));
      // 形状自检：轴对齐段占比 + 硬折角段占比（都只统计非跳变段）
      const dx = Math.abs(x - p1.x), dy = Math.abs(y - p1.y), dz = Math.abs(z - p1.z);
      const L = Math.hypot(dx, dy, dz);
      this.segTotal++;
      if (L > 1e-6 && Math.max(dx, dy, dz) / L > 0.99) this.segAxis++;
      if (turn > 45) this.segHard45++;
      this.segDirectLen += L;
    }
    this.prevTick2 = this.prevTick1;
    this.prevTick1 = p;
    this.tickDots.push(x, y, z);
    this.tickNodes.push(p);
    this.tickJumped.push(jumped);
    this.settlePendingTicks(false);
    // 数据变了：统计缓存失效（面板下次轮询重算）
    this.statsVersion++;
  }

  /** 等 `renderNodes` 覆盖到 `tick.t` 后再结算偏差梳，等覆盖到 `tick.t + PERP_WINDOW_MS` 后再结算垂距，避免刚落点时采不到后续渲染段造成假滞后。 */
  private settlePendingTicks(flushAll: boolean): void {
    const rn = this.renderNodes;
    if (rn.length === 0) return;
    const latestRenderT = rn[rn.length - 1].t;
    while (this.pendingDeviIdx < this.tickNodes.length) {
      const idx = this.pendingDeviIdx;
      const tp = this.tickNodes[idx];
      if (!flushAll && tp.t > latestRenderT) break;
      if (!this.tickJumped[idx]) {
        const r = this.sampleRenderAt(tp.t);
        if (r) {
          const d = Math.hypot(tp.x - r.x, tp.y - r.y, tp.z - r.z);
          this.deviBuf.pushPair([tp.x, tp.y, tp.z], [r.x, r.y, r.z], deviColor(d));
          this.deviSum += d;
          this.deviCount++;
          if (d > this.deviMax) this.deviMax = d;
          if (d <= 10) this.deviGreen++;
          else if (d <= 30) this.deviYellow++;
          else this.deviRed++;
        }
      }
      this.pendingDeviIdx++;
      this.statsVersion++;
    }
    while (this.pendingPerpIdx < this.tickNodes.length) {
      const idx = this.pendingPerpIdx;
      const tp = this.tickNodes[idx];
      if (!flushAll && tp.t + PERP_WINDOW_MS > latestRenderT) break;
      if (!this.tickJumped[idx]) {
        const perp = this.perpDistAt(tp.t, tp.x, tp.y, tp.z);
        if (Number.isFinite(perp)) tp.perp = perp;
      }
      this.pendingPerpIdx++;
      this.statsVersion++;
    }
  }

  /** 在渲染节点链上按 `t` 线性插值出位置（偏差梳用）。 */
  private sampleRenderAt(t: number): { x: number; y: number; z: number } | null {
    const n = this.renderNodes.length;
    if (n === 0) return null;
    const a0 = this.renderNodes[0];
    const b0 = this.renderNodes[n - 1];
    if (t <= a0.t) return { x: a0.x, y: a0.y, z: a0.z };
    if (t >= b0.t) return { x: b0.x, y: b0.y, z: b0.z };
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (this.renderNodes[m].t <= t) lo = m;
      else hi = m;
    }
    const a = this.renderNodes[lo];
    const b = this.renderNodes[hi];
    if (isJump(a, b)) {
      const pick = t - a.t <= b.t - t ? a : b;
      return { x: pick.x, y: pick.y, z: pick.z };
    }
    const f = (t - a.t) / Math.max(b.t - a.t, 1e-6);
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
  }

  /** 垂距（面板用，近似）：点 p 到渲染折线的最短距离，d = min over 合格线段 |p − proj_clamped(p, seg)|，合格线段 = 长度 ≤ `JUMP_BREAK`（更长的段被跳过，零长段也跳过）。 */
  private perpDistAt(t: number, x: number, y: number, z: number): number {
    const R = this.renderNodes;
    const n = R.length;
    if (n < 2) return NaN;
    const t0 = t - PERP_WINDOW_MS;
    const t1 = t + PERP_WINDOW_MS;
    // 二分：取最后一个 t < t0 的节点作为起点，使跨越窗口左界的线段也参与
    let lo = 0;
    let hi = n - 1;
    let start = 0;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (R[m].t < t0) {
        start = m;
        lo = m + 1;
      } else {
        hi = m - 1;
      }
    }
    let best = Infinity;
    for (let i = start; i + 1 < n; i++) {
      const a = R[i];
      const b = R[i + 1];
      if (b.t > t1) break;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const l2 = dx * dx + dy * dy + dz * dz;
      if (l2 < 1e-12) continue; // 零长段没有方向，跳过（离线脚本对同一情形也跳过）
      if (l2 > JUMP_BREAK * JUMP_BREAK) continue; // 超过跳变阈值：渲染器不连线，此处也不算候选
      let s = ((x - a.x) * dx + (y - a.y) * dy + (z - a.z) * dz) / l2;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const d = Math.hypot(x - (a.x + dx * s), y - (a.y + dy * s), z - (a.z + dz * s));
      if (d < best) best = d;
    }
    return best;
  }

  /** 折线形状自检（面板显示）。 */
  shapeStats(): PathShapeStats {
    const cached = this.shapeCache;
    if (cached && cached.version === this.statsVersion) return cached.value;
    const p = this.tickBuf.positions();
    let drawnLen = 0;
    for (let i = 0; i + 1 < this.tickBuf.length; i += 2) {
      const o = i * 3;
      const q = (i + 1) * 3;
      drawnLen += Math.hypot(p[q] - p[o], p[q + 1] - p[o + 1], p[q + 2] - p[o + 2]);
    }
    const value: PathShapeStats = {
      total: this.segTotal,
      axis: this.segAxis,
      hard45: this.segHard45,
      drawnLen,
      directLen: this.segDirectLen,
      lenRatio: this.segDirectLen > 1e-6 ? drawnLen / this.segDirectLen : 1,
    };
    this.shapeCache = { version: this.statsVersion, value };
    return value;
  }

  /** 三个距离量的统计（HU），分开返回、不可互相替代： */
  deviStats(): PathDeviStats {
    const cached = this.deviCache;
    if (cached && cached.version === this.statsVersion) return cached.value;
    const value: PathDeviStats = {
      n: this.deviCount,
      mean: this.deviCount ? this.deviSum / this.deviCount : 0,
      max: this.deviMax,
      green: this.deviGreen,
      yellow: this.deviYellow,
      red: this.deviRed,
      perp: this.perpStats(),
      residual: this.residualStats(),
    };
    this.deviCache = { version: this.statsVersion, value };
    return value;
  }

  /** 垂距分布（HU）：只取已写入 `perp` 的 tick 节点，故 `n` 可小于 tick 点数；近似窗见 `perpDistAt`。 */
  perpStats(): DistStats {
    const vals: number[] = [];
    for (const p of this.tickNodes) if (p.perp !== undefined) vals.push(p.perp);
    return distStats(vals);
  }

  /** 残差分布（HU）：只取已写入 `residual` 的 tick 节点；本仓调用点恒传 `undefined`，故当前为 `n=0` 的空统计。 */
  residualStats(): DistStats {
    const vals: number[] = [];
    for (const p of this.tickNodes) if (p.residual !== undefined) vals.push(p.residual);
    return distStats(vals);
  }

  /** 清空两份节点数组、四个绘制缓冲与全部统计累加量，并把 `prevRender`/两个 `prevTick`、 `lastTickVa`、`lastTickT` 复位到初值；不改 `recording`（清数据不改变记录状态）。 */
  clear(): void {
    this.renderBuf.clear();
    this.tickBuf.clear();
    this.tickDots.clear();
    this.deviBuf.clear();
    this.renderNodes.length = 0;
    this.recordedRenderCount = 0;
    this.tickNodes.length = 0;
    this.tickJumped.length = 0;
    this.pendingDeviIdx = 0;
    this.pendingPerpIdx = 0;
    this.prevRender = null;
    this.prevTick1 = null;
    this.prevTick2 = null;
    this.lastTickVa = -1;
    this.lastTickT = Number.NEGATIVE_INFINITY; // 非递减守卫同步复位（见 lastTickT）
    this.deviSum = 0;
    this.deviCount = 0;
    this.deviMax = 0;
    this.deviGreen = 0;
    this.deviYellow = 0;
    this.deviRed = 0;
    this.segTotal = 0;
    this.segAxis = 0;
    this.segHard45 = 0;
    this.segDirectLen = 0;
    // 统计缓存作废（版本自增 + 清空缓存对象）
    this.statsVersion++;
    this.deviCache = null;
    this.shapeCache = null;
    this.renderGhost.root.visible = false;
    this.tickGhost.root.visible = false;
  }

  /** 控制两条路径人物状态模型的总显隐开关。 */
  setGhostVisible(visible: boolean): void {
    this.ghostVisible = visible;
    if (!visible) {
      this.renderGhost.root.visible = false;
      this.tickGhost.root.visible = false;
    }
  }

  isGhostVisible(): boolean {
    return this.ghostVisible;
  }

  /** 已记录轨迹的时间范围（ms）；无任何节点时返回 null。 */
  timeRange(): { startMs: number; endMs: number; durationMs: number } | null {
    let startMs = Infinity;
    let endMs = -Infinity;
    if (this.renderNodes.length > 0) {
      startMs = Math.min(startMs, this.renderNodes[0].t);
      endMs = Math.max(endMs, this.renderNodes[this.renderNodes.length - 1].t);
    }
    if (this.tickNodes.length > 0) {
      startMs = Math.min(startMs, this.tickNodes[0].t);
      endMs = Math.max(endMs, this.tickNodes[this.tickNodes.length - 1].t);
    }
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    return { startMs, endMs, durationMs: Math.max(0, endMs - startMs) };
  }

  /** 指定线路已记录的节点总数。 */
  nodeCount(line: 'render' | 'tick'): number {
    return (line === 'render' ? this.renderNodes : this.tickNodes).length;
  }

  /** 返回 `tMs` 所在或之前最近节点的 0-based 下标；无节点返回 -1。 */
  nodeIndexAt(line: 'render' | 'tick', tMs: number): number {
    const nodes = line === 'render' ? this.renderNodes : this.tickNodes;
    const n = nodes.length;
    if (n === 0) return -1;
    if (tMs <= nodes[0].t + 1e-4) return 0;
    if (tMs >= nodes[n - 1].t - 1e-4) return n - 1;
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (nodes[m].t <= tMs + 1e-4) lo = m + 1;
      else hi = m - 1;
    }
    return Math.max(0, Math.min(n - 1, hi));
  }

  /** 返回指定下标节点的时间戳（ms）；无节点返回 null。 */
  nodeTimeAt(line: 'render' | 'tick', index: number): number | null {
    const nodes = line === 'render' ? this.renderNodes : this.tickNodes;
    if (nodes.length === 0) return null;
    const clamped = Math.max(0, Math.min(nodes.length - 1, Math.trunc(index)));
    return nodes[clamped].t;
  }

  /** 从 `currentTMs` 按指定线路向前或向后步进 `delta` 个节点，返回目标时间戳（ms）。 */
  stepTimeFrom(line: 'render' | 'tick', currentTMs: number, delta: number): number | null {
    const nodes = line === 'render' ? this.renderNodes : this.tickNodes;
    const n = nodes.length;
    if (n === 0) return null;
    if (delta === 0) {
      return nodes[Math.max(0, this.nodeIndexAt(line, currentTMs))].t;
    }
    if (delta > 0) {
      let lo = 0;
      let hi = n - 1;
      let firstAfter = -1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (nodes[m].t > currentTMs + 1e-4) {
          firstAfter = m;
          hi = m - 1;
        } else {
          lo = m + 1;
        }
      }
      if (firstAfter < 0) return nodes[n - 1].t;
      return nodes[Math.min(n - 1, firstAfter + delta - 1)].t;
    }
    let lo = 0;
    let hi = n - 1;
    let lastBefore = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (nodes[m].t < currentTMs - 1e-4) {
        lastBefore = m;
        lo = m + 1;
      } else {
        hi = m - 1;
      }
    }
    if (lastBefore < 0) return nodes[0].t;
    return nodes[Math.max(0, lastBefore + delta + 1)].t;
  }

  /** 按时间戳 `tMs` 采样指定线路的人物位置、朝向与蹲/站碰撞状态（跳变段自动对齐端点不插值）。 */
  samplePoseAt(line: 'render' | 'tick', tMs: number): PathGhostSample | null {
    const nodes = line === 'render' ? this.renderNodes : this.tickNodes;
    const n = nodes.length;
    if (n === 0) return null;

    let a: PathPoint;
    let b: PathPoint;
    let f = 0;
    if (tMs <= nodes[0].t) {
      a = b = nodes[0];
    } else if (tMs >= nodes[n - 1].t) {
      a = b = nodes[n - 1];
    } else {
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (nodes[m].t <= tMs) lo = m;
        else hi = m;
      }
      a = nodes[lo];
      b = nodes[hi];
      if (isJump(a, b)) {
        const pick = tMs - a.t <= b.t - tMs ? a : b;
        a = b = pick;
      } else {
        f = (tMs - a.t) / Math.max(b.t - a.t, 1e-6);
      }
    }

    const nearest = f <= 0.5 ? a : b;
    const px = a.x + (b.x - a.x) * f;
    const py = a.y + (b.y - a.y) * f;
    const pz = a.z + (b.z - a.z) * f;

    const yawA = a.yaw ?? 0;
    const yawB = b.yaw ?? yawA;
    let dYaw = (yawB - yawA) % 360;
    if (dYaw > 180) dYaw -= 360;
    if (dYaw <= -180) dYaw += 360;
    const yawDeg = yawA + dYaw * f;
    const pitchA = a.pitch ?? 0;
    const pitchB = b.pitch ?? pitchA;
    const pitchDeg = pitchA + (pitchB - pitchA) * f;

    const onGround = (nearest.g ?? 0) !== 0;
    const eyeStand = 64 * (this.hull.standHeight / 72);
    const eyeDuck = 47 * (this.hull.duckHeight / 55);
    const eyeA = a.eye ?? eyeStand;
    const eyeB = b.eye ?? eyeA;
    const rawEye = eyeA + (eyeB - eyeA) * f;

    let ducked: boolean;
    if (nearest.duck !== undefined) {
      ducked = nearest.duck !== 0;
    } else if (!onGround) {
      ducked = rawEye < (eyeStand + eyeDuck) * 0.5;
    } else {
      ducked = rawEye < eyeStand - 0.1 || ((nearest.k ?? 0) & 32) !== 0;
    }

    const hullState = computeCssHullState({
      ducked,
      onGround,
      standHeight: this.hull.standHeight,
      duckHeight: this.hull.duckHeight,
      eyeHeight: rawEye,
    });

    return {
      t: a.t + (b.t - a.t) * f,
      pos: [px, py, pz],
      yawDeg,
      pitchDeg,
      onGround,
      ducked,
      ...hullState,
    };
  }

  /** 按给定时间戳更新两条路径的极简 AABB 人物状态模型。 */
  updateGhostsAt(
    tMs: number | null,
    opts?: { hideWhileRecording?: boolean },
  ): { render: PathGhostSample | null; tick: PathGhostSample | null } {
    if (!this.ghostVisible || tMs === null || (opts?.hideWhileRecording && this.recording)) {
      this.renderGhost.root.visible = false;
      this.tickGhost.root.visible = false;
      return { render: null, tick: null };
    }
    const renderSample = this.renderBuf.object.visible ? this.samplePoseAt('render', tMs) : null;
    const tickSample = this.tickBuf.object.visible ? this.samplePoseAt('tick', tMs) : null;
    const nearlyCoincident = Boolean(
      renderSample &&
      tickSample &&
      Math.hypot(
        renderSample.pos[0] - tickSample.pos[0],
        renderSample.pos[1] - tickSample.pos[1],
        renderSample.pos[2] - tickSample.pos[2],
      ) < 1.0,
    );
    if (renderSample) {
      this.renderGhost.root.visible = true;
      updatePlayerHullGhost(this.renderGhost, {
        pos: renderSample.pos,
        yawDeg: renderSample.yawDeg,
        pitchDeg: renderSample.pitchDeg,
        halfWidth: this.hull.halfWidth + (nearlyCoincident ? 0.8 : 0),
        hullHeight: renderSample.hullHeight,
        eyeHeight: renderSample.eyeHeight,
        standTopExt: renderSample.standTopExt,
        standBottomExt: renderSample.standBottomExt,
      });
    } else {
      this.renderGhost.root.visible = false;
    }

    if (tickSample) {
      this.tickGhost.root.visible = true;
      updatePlayerHullGhost(this.tickGhost, {
        pos: tickSample.pos,
        yawDeg: tickSample.yawDeg,
        pitchDeg: tickSample.pitchDeg,
        halfWidth: this.hull.halfWidth,
        hullHeight: tickSample.hullHeight,
        eyeHeight: tickSample.eyeHeight,
        standTopExt: tickSample.standTopExt,
        standBottomExt: tickSample.standBottomExt,
      });
    } else {
      this.tickGhost.root.visible = false;
    }
    return { render: renderSample, tick: tickSample };
  }

  /** 单独控制 render 线显隐（关掉密集的 render 线，tick 线的折角更容易看清）。 */
  setRenderVisible(visible: boolean): void {
    this.renderBuf.object.visible = visible;
  }

  /** 单独控制 tick 线显隐：线与节点方点一起切换（保留 `dotsVisible` 独立偏好）。 */
  setTickVisible(visible: boolean): void {
    this.tickVisible = visible;
    this.tickBuf.object.visible = visible;
    this.tickDots.object.visible = visible && this.dotsVisible;
  }
  /** 单独控制偏差梳显隐。 */
  setDeviVisible(visible: boolean): void {
    this.deviBuf.object.visible = visible;
  }

  /** 单独控制 tick 节点方点显隐（方点密集时会在屏幕上连成链，可只留线）。 */
  setDotsVisible(visible: boolean): void {
    this.dotsVisible = visible;
    this.tickDots.object.visible = this.tickVisible && visible;
  }

  /** 导出 JSON。 */
  toJson(meta?: Record<string, unknown>): string {
    return JSON.stringify(
      {
        schema: 'websurf-debug/phys-path@1',
        generatedAt: new Date().toISOString(),
        unit: 'HU',
        point: 'feet-center (PhysWorld origin: posX/posY/posZ)',
        sampling:
          'render = 主线程 predPhys 每个 rAF 物理步一个节点；' +
          'tick = 主线程物理每个固定步一个节点（本地单调步号变化）',
        timebase:
          'render.t = 调用方传入的 performance.now()（主线程渲染时钟）；' +
          'tick.t = 调用方传入的 performance.now()（addTick 只做非递减钳制）',
        drawing:
          `3D 绘制为分段直线（跳变 >${JUMP_BREAK} HU 处断开），` +
          'tick 段按折角着色，只有两档：≤20° 保持 tick 线本色（琥珀）、>20° 染红标出硬折角。本导出为未做任何展开的原始节点',
        meta: meta ?? {},
        summary: this.deviStats(),
        render: this.renderNodes.filter((p) => p.rec).map((p) => {
          const out: Record<string, number> = { t: p.t, x: p.x, y: p.y, z: p.z };
          // 逐步状态（速度/着地/按键/步长）：有就带上，供离线逐帧重放；
          // 调用方未提供时字段缺席，消费方需按可选字段读取。
          if (p.vx !== undefined) { out.vx = p.vx; out.vy = p.vy as number; out.vz = p.vz as number; }
          if (p.g !== undefined) out.g = p.g;
          if (p.k !== undefined) out.k = p.k;
          if (p.dt !== undefined) out.dt = p.dt;
          if (p.yaw !== undefined) { out.yaw = p.yaw; out.pitch = p.pitch as number; }
          return out;
        }),
        tick: this.tickNodes.map((p) =>
          p.residual === undefined
            ? { t: p.t, x: p.x, y: p.y, z: p.z }
            : { t: p.t, x: p.x, y: p.y, z: p.z, residual: p.residual },
        ),
      },
      null,
      0,
    );
  }

  /** 导出 CSV：首行表头 `line,t_ms,x_hu,y_hu,z_hu,residual_hu`；随后先 render 行（只含 `rec` 为真的记录期节点，残差列留空）再 tick 行（无残差时同样留空）。 */
  toCsv(): string {
    const rows: string[] = ['line,t_ms,x_hu,y_hu,z_hu,residual_hu'];
    for (const p of this.renderNodes) {
      if (!p.rec) continue;
      rows.push(`render,${p.t.toFixed(3)},${p.x},${p.y},${p.z},`);
    }
    for (const p of this.tickNodes) {
      const r = p.residual === undefined ? '' : p.residual.toFixed(3);
      rows.push(`tick,${p.t.toFixed(3)},${p.x},${p.y},${p.z},${r}`);
    }
    return rows.join('\n');
  }

  /** 释放 render 线与 tick 线的几何体与材质；tick 节点方点与偏差梳两个缓冲不在其中。本仓无调用点。 */
  dispose(): void {
    this.renderBuf.dispose();
    this.tickBuf.dispose();
    this.tickDots.dispose();
    this.deviBuf.dispose();
    disposePlayerHullGhost(this.renderGhost);
    disposePlayerHullGhost(this.tickGhost);
  }
}
