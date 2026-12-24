/** debug 与 game 共用的主线程/RenderWorker 场景加载载荷。 */
import type { SkyboxFacePng } from './skybox-extract.js';

export interface SceneDataMessage {
  type: 'scene-data';
  /** GLB 二进制（`buildWorldBundle` 产出）。 */
  glb: ArrayBuffer;
  /** 出生点 JSON（`spawn_points`）。 */
  spawnJson: string;
  /** PVS JSON（主线程渲染剔除）。 */
  pvsJson: string;
  metadata: {
    mapName: string;
    numFaces: number;
    numVertices: number;
    numBrushes: number;
    numModels: number;
  };
  /** 初始出生点（Y-up）。 */
  spawn: { x: number; y: number; z: number; yawDeg: number };
  glbSizeKb: number;
  numSpawnPoints: number;
  hasPvs: boolean;
  /** 纹理画质 manifest：`{ 纹理名(小写 basetexture): mosaic 第 4 版字节码 }` JSON。 */
  mosaicManifest?: string;
  skyboxTexture?: import('three').CubeTexture | null;
  /** Render Worker 模式下直接传 6 面 PNG 字节，在 Worker 内解码 CubeTexture。 */
  skyboxFaces?: SkyboxFacePng[] | null;
  /** 地图线性雾（`env_fog_controller`）；无控制器为 null。 */
  fogParams?: { color: number; start: number; end: number; maxDensity: number } | null;
  /** 3D 天空盒的 `sky_camera` 参数；无则不加天空层。 */
  skyCamera?: {
    origin: [number, number, number];
    scale: number;
    fog?: { enable: boolean; color: number; start: number; end: number; maxDensity?: number } | null;
  } | null;
  /** Source 实体 I/O 无损数据（`buildWorldBundle` 的 `entityIoJson`）。 */
  entityIoJson?: string;
  /** `color_correction` LUT 列表（`buildWorldBundle` 的 `colorCorrectionsJson`）。 */
  colorCorrectionsJson?: string;
  /** 传送网络 JSON（`buildWorldBundle` 的 `teleportJson`）：共享实体层同步传送目的地与区域布局用。 */
  teleportJson?: string;
  /** 载入的地图名（共享实体层解析区域布局；缺省时回退 `metadata.mapName`）。 */
  mapName?: string;
  /** debug 端调试可视化用字段（可选）。 */
  brushJson?: string;
  triJson?: string;
  phyBevelsJson?: string;
  missingTextures?: string[];
  diagonal?: number;
  maxCull?: number;
  defaultCull?: number;
  deathThresholdY?: number;
}
