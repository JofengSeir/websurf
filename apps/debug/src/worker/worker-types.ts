/**
 * debug 端共享类型声明：物理面板快照、准星命中信息与场景加载载荷。
 *
 * D3 起 debug Worker 只做 BSP Loader，不再有 Worker 消息协议；本文件只保留
 * 主线程内部/主线程产物用到的结构。`KeyState` 直接复用共享层单源。
 */

export type { KeyState } from '../../../../src/ts-shared/auth/shared-state.js';

/**
 * 物理参数快照（参数/碰撞箱变更后由 InputBridge 回传，面板渲染用）。
 *
 * `params` 逐项来自 `PARAM_DEFS`（11 个物理参数 + `tickRate`）；主线程
 * `renderPhysicsSnapshot` 用它回填控件。
 */
export interface PhysicsSnapshotMessage {
  type: 'physics-snapshot';
  params: Array<{ name: string; value: number | boolean; source: string }>;
  hull: {
    halfWidth: number;
    standHeight: number;
    duckHeight: number;
    source: string;
    isDefault: boolean;
  };
  autoRestoreHull: boolean;
}

/**
 * 准星射线检测结果（hover 查看模型 / 实体平面 / 触发面）。
 *
 * 全程在主线程内：`plane-inspector.ts` 构造，`renderer-main.ts` 的
 * `getPlaneInfo` 取出，`app.ts` 的 `formatPlaneInfo` 渲染成文本。
 */
export interface PlaneInfo {
  type: 'mesh' | 'solid' | 'ladder' | 'trigger';
  distance: number;
  point: [number, number, number];
  normal: [number, number, number] | null;
  planeDist: number | null;
  brushIndex: number;
  // ── mesh 信息（type='mesh'）──
  meshName?: string;
  materialName?: string;
  bspFace?: number | null;
  sourceTri?: number;
  textureName?: string;
  meshMeta?: {
    isTools: boolean;
    isNodraw: boolean;
    hasTexture: boolean;
    isWater: boolean;
    isTrans: boolean;
    isLightEmissive: boolean;
  };
  // ── trigger 信息（type='trigger'）──
  triggerTarget?: string;
  triggerDestIdx?: number;
  triggerClassname?: string;
  triggerSpawnflags?: number;
  triggerStartDisabled?: boolean;
}

/**
 * 主线程解析 BSP 后交给渲染器的场景数据（主线程本地结构，不过线程）。
 */
export interface SceneDataMessage {
  type: 'scene-data';
  glb: ArrayBuffer;
  /** 碰撞体 JSON（WASM 侧 brushes，主线程转成渲染物理世界）。 */
  brushJson: string;
  /** 模型可视网格的三角形碰撞 JSON（缺省即不带该部分）。 */
  triJson?: string;
  /** `.phy` 凸体的生成补面 JSON（只服务第六路线框显示，缺省即不带）。 */
  phyBevelsJson?: string;
  /** 纹理画质 manifest：`{ 纹理名(小写 basetexture): mosaic 字节码 }` JSON。 */
  mosaicManifest?: string;
  missingTextures?: string[];
  skyboxTexture?: import('three').CubeTexture | null;
  fogParams?: { color: number; start: number; end: number; maxDensity: number } | null;
  skyCamera?: {
    origin: [number, number, number];
    scale: number;
    fog?: { enable: boolean; color: number; start: number; end: number } | null;
  } | null;
  spawnJson: string;
  pvsJson: string;
  teleportJson: string;
  /** Source 实体 I/O 无损数据（`buildWorldBundle` 的 `entityIoJson`）。 */
  entityIoJson?: string;
  metadata: {
    mapName: string;
    numFaces: number;
    numVertices: number;
    numBrushes: number;
    numModels: number;
  };
  spawn: { x: number; y: number; z: number; yawDeg: number };
  diagonal: number;
  maxCull: number;
  defaultCull: number;
  glbSizeKb: number;
  numSpawnPoints: number;
  hasPvs: boolean;
  deathThresholdY: number;
}
