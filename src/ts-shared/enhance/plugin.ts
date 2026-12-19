/** 增强插件的最小契约（宿主与插件之间的唯一接口）。 */
import type { EntityEvent } from '../entity/types.js';
import type * as THREE from 'three';

/** debug 第一人称叠加层使用的 Three 值集；只公开宿主已复用的类，避免整包命名空间进入入口。 */
export type EnhanceThree = Pick<
  typeof THREE,
  | 'AdditiveBlending'
  | 'BoxGeometry'
  | 'ConeGeometry'
  | 'CylinderGeometry'
  | 'DirectionalLight'
  | 'DoubleSide'
  | 'Group'
  | 'HemisphereLight'
  | 'Mesh'
  | 'MeshBasicMaterial'
  | 'MeshStandardMaterial'
  | 'Object3D'
  | 'OctahedronGeometry'
  | 'PerspectiveCamera'
  | 'Scene'
  | 'SphereGeometry'
  | 'Vector2'
  | 'Vector3'
>;

/** 换图完成时可拿到的地图级上下文（不包含大体积 GLB，避免插件误持有）。 */
export interface EnhanceSceneContext {
  /** 地图文件名（日志/诊断用）。 */
  mapName?: string;
  /** `buildWorldBundle.entityIoJson`：实体 I/O 连接 + 实体体积。 */
  entityIoJson?: string;
  /** `parse_teleports` 的静态传送表（Rust 链用的同一份数据，插件只读）。 */
  teleportJson?: string;
  /** 合并后的渲染场景根（宿主注入，通常是 three 的 `Scene`）。 */
  sceneRoot?: unknown;
  /** 本图主出生点（世界坐标 Y-up，`[x,y,z]`）与朝向（度）。供「死亡后回到出生点」这类插件使用；地图没有可用出生点时为 undefined。 */
  spawn?: readonly number[];
  spawnYawDeg?: number;
}

/** 宿主注入给插件的能力（全部走宿主，插件不认识具体渲染/物理类）。 */
export interface EnhanceRuntime {
  /** 传送到指定位置（脚底原点，Y-up）+ 指定朝向（度）。宿主负责同时写主线程预测物理与权威 Worker（两线必须同参）。 */
  teleport(pos: readonly number[], yawDeg?: number): void;
  /** 当前玩家物理状态（脚底原点 + yaw）；物理未就绪返回 null。 */
  getPlayerState(): { posX: number; posY: number; posZ: number; yaw?: number } | null;
  /** 统一日志前缀（`[enhance]`）；插件不应绕过它直接打 console。 */
  log(message: string): void;
  /** 沿当前第一人称相机视线对最近可受击实体造成一次伤害。未就绪或玩家已死亡时 fired=false。由 debug 宿主注入。 */
  attackFromView(damage: number, reach?: number): EnhanceAttackResult;
  /** debug 专属：注册场景主渲染之后、同一 WebGLRenderer 上的第一人称叠加绘制；传 null 注销。 */
  setFrameOverlay?(callback: EnhanceFrameOverlay | null): void;
  /** debug 宿主复用的 Three 值集；插件用它构建叠加层，避免动态插件把 Three 拖入惰性初始化组。 */
  getThree?(): EnhanceThree;
  /** 当前第一人称视图基（世界坐标 Y-up）。未就绪返回 null。 */
  getViewRay?(): EnhanceViewRay | null;
  /** 从相机中心沿视线对静态世界做一次射线查询。未就绪或未命中返回 null。 */
  raycastView?(maxDistance?: number): EnhanceViewHit | null;
  /** 插件内部状态变化时通知宿主刷新面板状态行（可选）。 */
  refreshStatus?(): void;
}

/** 一次开火尝试的结果；`fired=false` 表示宿主未就绪或玩家已死亡，此时不应扣弹或播放开火反馈。 */
export interface EnhanceAttackResult {
  fired: boolean;
  hit: number;
}

/** 相机视线基：世界坐标 Y-up，向量均为单位长度。供插件在真实 3D 空间摆放弹道与枪口。 */
export interface EnhanceViewRay {
  origin: readonly [number, number, number];
  forward: readonly [number, number, number];
  right: readonly [number, number, number];
  up: readonly [number, number, number];
}

/** 静态世界表面命中点（不包含动态实体，避免弹道依赖物理命中判定）。 */
export interface EnhanceViewHit {
  distance: number;
  point: readonly [number, number, number];
  normal: readonly [number, number, number] | null;
}

/** 只允许使用主线程 WebGLRenderer 的公开绘图接口；调用返回前必须恢复自改的 renderer 状态。 */
export type EnhanceFrameOverlay = (renderer: unknown) => void;

/** 一个增强插件：由工厂函数创建，生命周期由 `EnhanceHost` 管理。 */
export interface EnhancePlugin {
  /** 与 `ENHANCE_FLAGS` 中的 id 一致。 */
  readonly id: string;
  /** 换图完成（实体系统已装配）时调用；插件在这里重置状态、读地图数据。 */
  onMapLoad?(context: EnhanceSceneContext): void;
  /** 实体运行期事件（宿主已过滤掉高频的 `input` 事件）。 */
  onEvent?(event: EntityEvent): void;
  /** 是否已准备好接管主攻击（左键）；未装备、装载前返回 false，让 debug 保留默认攻击。 */
  canUsePrimaryAttack?(): boolean;
  /** 面板/控制台显示的一行状态（诊断用；可选）。 */
  statusText?(): string;
  /** 卸载：释放所有订阅与缓存。 */
  dispose?(): void;
}

/** 插件工厂：宿主按需动态 import 模块后调用，注入 runtime 后返回插件实例。 */
export type EnhancePluginFactory = (runtime: EnhanceRuntime) => Promise<EnhancePlugin>;
