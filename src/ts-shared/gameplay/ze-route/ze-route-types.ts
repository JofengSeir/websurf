/** ZE 路线共享数据契约：实体、锚点、运行期世界快照、局部寻路与多段规划结果。纯类型，不依赖 DOM/Three/WASM。 */

export type ZeVec3 = [number, number, number];
export type ZeTeamFilter = 't' | 'ct' | 'other';

export interface ZeBoxVolume {
  readonly mins: ZeVec3;
  readonly maxs: ZeVec3;
}

/** `EntitySystem` 中参与路线解析的最小实体面（测试可用普通对象模拟）。 */
export interface ZeRouteEntity {
  readonly index: number;
  readonly classname: string;
  readonly targetname?: string;
  readonly origin: readonly number[];
  readonly disabled?: boolean;
  readonly markedForDeletion?: boolean;
  /** 触发实体运行期开关（Toggle 只翻该字段，不改 disabled）。缺省按 true 处理。 */
  readonly triggerSolidFlag?: boolean;
  readonly volumes?: readonly ZeBoxVolume[];
  getRaw(key: string): string | undefined;
  get?(key: string): unknown;
  getNumber?(key: string, fallback?: number): number;
}

export interface ZeRoutePlayer {
  readonly pos: readonly number[];
  readonly team: number;
  readonly alive: boolean;
  readonly entityIndex?: number;
}

export interface ZeRouteAnchor {
  pos: ZeVec3;
  label: string;
  kind: 't-spawn' | 't-teleport' | 't-player' | 'ct-spawn' | 'ct-teleport' | 'human';
  entityIndex?: number;
}

export interface ZeRouteScan {
  isZe: boolean;
  tAnchor: ZeRouteAnchor | null;
  /** 人类候选目标，按优先级排列（显式 CT 传送落点优先于 CT 出生点）。 */
  ctAnchors: ZeRouteAnchor[];
  tChanged: boolean;
}

export type ZeTraceLine = (
  sx: number, sy: number, sz: number,
  ex: number, ey: number, ez: number,
) => ArrayLike<number>;

/** 碰撞查询能力集合：`line` 必选（等价 debug_line_trace），`hull`/`probe` 可选（debug_trace/debug_position_probe）。 */
export interface ZeTraceRuntime {
  readonly line: ZeTraceLine;
  readonly hull?: ZeTraceLine;
  readonly probe?: (x: number, y: number, z: number) => ArrayLike<number>;
}

export type ZePathStatus = 'searching' | 'found' | 'failed' | 'truncated';
export type ZePathFailure = 'no-trace' | 'invalid-endpoint' | 'no-floor-start' | 'no-floor-goal' | 'exhausted' | 'budget';

export interface ZePathProgress {
  status: ZePathStatus;
  failure?: ZePathFailure;
  expanded: number;
  path: ZeVec3[] | null;
  start: ZeVec3 | null;
  goal: ZeVec3 | null;
  traceCount?: number;
  /** 压缩后路径中由跳跃跨过的边（索引指向 path）；默认无跳跃时省略。 */
  jumps?: ZePathJump[];
}

export interface ZePathSearchOptions {
  cellSize?: number;
  stepUp?: number;
  maxDrop?: number;
  margin?: number;
  maxExpanded?: number;
  initialDrop?: number;
  goalRadius?: number;
  goalHeight?: number;
  /** 允许的跳跃抬升/落点高差上限（HU）；0 表示禁用跳跃（默认）。 */
  jumpUp?: number;
  /** 平地起跳到同高度落点的最大水平距离（HU，按默认 250 HU/s 地面速度折算）；0 表示禁用跳跃。 */
  maxJumpDistance?: number;
  /** 跳跃最高点高度（HU）；省略用 Source 默认 52.5625，随运行时跳跃设置变化。 */
  jumpApex?: number;
  /** 重力加速度（HU/s²）；省略用 Source 默认 800，随运行时重力设置变化。 */
  jumpGravity?: number;
}

/** 路径上一条跳跃边：从 path[from] 跳到 path[to]，kind=up 为抬升上台沿，gap 为跨缺口/下落。 */
export interface ZePathJump {
  readonly from: number;
  readonly to: number;
  readonly kind: 'up' | 'gap';
}

export type ZeNavNetworkEdgeKind = 'walk' | 'fall' | 'jump';

/** 可通行 nav 网络的一条有向转移边：普通步行、自然下落或跳跃。 */
export interface ZeNavNetworkEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: ZeNavNetworkEdgeKind;
  readonly jump?: 'up' | 'gap';
}

/** 从指定起点按碰撞验证洪泛得到的全量可达 nav 网络（不是单条最短路）。 */
export interface ZeNavNetwork {
  readonly start: ZeVec3 | null;
  readonly nodes: readonly ZeVec3[];
  readonly edges: readonly ZeNavNetworkEdge[];
  readonly expanded: number;
  /** false 表示调用方给了节点上限并提前截断；默认不截断。 */
  readonly complete: boolean;
}

/** 运行期传送门快照（一条 trigger_teleport -> 目标实体的当前边）。 */
export interface ZeWorldPortal {
  readonly triggerIndex: number;
  readonly triggerName: string;
  readonly allowT: boolean;
  readonly allowCt: boolean;
  readonly teamConfidence: 'explicit' | 'unknown';
  readonly enabled: boolean;
  /** RTV/投票/战斗 Boss 等特殊传送：不作为常规路线边。 */
  readonly special: boolean;
  readonly targetName: string;
  readonly destinationIndex: number | null;
  readonly destinationName: string;
  readonly destinationPos: ZeVec3 | null;
  readonly entryBoxes: readonly ZeBoxVolume[];
  readonly origin: ZeVec3;
}

/** 一次扫描得到的 ZE 世界快照；`revision` 覆盖传送启用/目标/落点与动态碰撞实体状态。 */
export interface ZeWorldSnapshot {
  readonly mapName: string;
  readonly isZe: boolean;
  readonly revision: string;
  readonly tSpawns: readonly ZeVec3[];
  readonly ctSpawns: readonly ZeVec3[];
  readonly portals: readonly ZeWorldPortal[];
}
