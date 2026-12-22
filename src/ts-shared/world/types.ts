/** PVS 共享类型：`parse_pvs_data` 输出的 JSON 形状。 */

/** BSP 树内部节点（用于 cluster 定位）。 */
export interface WasmPvsNode {
  /** 分割平面法线（已旋转为 Y-up）。`plane_index` 越界时 Rust 侧回落到默认平面 `{0,0,1}`。 */
  normal: [number, number, number];
  /** 分割平面 dist（标量，旋转不变；默认平面时为 0）。 */
  dist: number;
  /** 子节点索引 `[front, back]`，负值表示 leaf（`~index` 取 leaf 索引）。 */
  children: [number, number];
}

/** BSP 叶子节点。 */
export interface WasmPvsLeaf {
  /** 所属 cluster id（负值表示固体 leaf）。 */
  cluster: number;
  /** AABB min（已旋转为 Y-up，i16 精度）。 */
  mins: [number, number, number];
  /** AABB max（已旋转为 Y-up，i16 精度）。 */
  maxs: [number, number, number];
  /** 是否为固体 leaf（cluster < 0）。 */
  isSolid: boolean;
  /** leaf flags（`area_and_flags` 高 7 位）；`0x01`=SKY、`0x04`=SKY2D。 */
  flags?: number;
}

/** `WORLD_LIGHTS(_HDR)` 的一条世界光；坐标保留 Source Z-up，强度与衰减为原始值。 */
export interface WasmPvsWorldLight {
  origin: [number, number, number];
  intensity: [number, number, number];
  normal: [number, number, number];
  cluster: number;
  /** emittype：1 point、2 spotlight、3 skylight。 */
  kind: number;
  style: number;
  /** 聚光灯的内外锥余弦和衰减指数。旧 PVS 数据缺失时不补聚光灯。 */
  stopdot?: number;
  stopdot2?: number;
  exponent?: number;
  radius: number;
  constantAttn: number;
  linearAttn: number;
  quadraticAttn: number;
}

/** `parse_pvs_data` 返回的 JSON 顶层结构。 */
export interface WasmPvsData {
  /** 根节点索引（Rust 侧硬编码为 `0`）。TS 侧无消费点：`PvsManager` 一律从索引 0 起步。 */
  rootNode: number;
  /** BSP 树内部节点列表。 */
  nodes: WasmPvsNode[];
  /** 叶子节点列表（保持原始 BSP 顺序，与 node.children 索引对应）。 */
  leaves: WasmPvsLeaf[];
  /** face → cluster 映射（首非固体簇，供只读首簇的消费方使用），长度 = face 总数，初值全为 `-1`。 */
  faceClusters: number[];
  /** 完整 LUMP_LEAFFACES 的 face → 多 cluster CSR 偏移表（长度 = face 数 + 1，可选）。 */
  faceClusterOffsets?: number[];
  /** 完整 LUMP_LEAFFACES 的 face → 多 cluster CSR 数据表（可选）。 */
  faceClusterIds?: number[];
  /** 预解码的 PVS 位图，标准 base64，解出长度 = `clusterCount × bytesPerRow`。 */
  pvsBitsBase64: string;
  /** cluster 总数（`u32`）。 */
  clusterCount: number;
  /** 每个 cluster 行的字节数 = `ceil(clusterCount / 8)`。 */
  bytesPerRow: number;
  /** 每 leaf 25 字节（valid + 6×RGBExp32）紧凑 ambient cube 表，base64 编码；缺省或空串即不可用。 */
  leafAmbientB64?: string;
  /** 世界光列表（Source 坐标）；缺省时运行期只使用 leaf ambient。 */
  worldLights?: WasmPvsWorldLight[];
  /** 天空遮挡 brush 的 CSR 偏移（长度 = brush 数 + 1，指向 `skyOccluderSidesB64` 的侧下标）；缺省则不做 skylight。 */
  skyOccluderOffsets?: number[];
  /** 天空遮挡侧平面，base64 little-endian f32：每侧 5 个 `[nx,ny,nz,dist,isSky]`（Source 坐标，外法线）。 */
  skyOccluderSidesB64?: string;
}
