//! BSP 解析：把整份 `.bsp` 字节组装成一份已校验的 [`Bsp`]。
//!
//! 上游：各工程 `crates/wasm` 的导出层把字节切片交给 `Bsp::read`
//! （`apps/debug/crates/wasm/src/lib.rs`、`apps/game/crates/wasm/src/lib.rs`、
//! `apps/viewer/crates/wasm/src/lib.rs` 均有 `vbsp::Bsp::read` 调用点）。
//! 下游：本文件驱动 `bspfile.rs`（按 lump 取字节）与 `reader.rs`（按记录读出结构），
//! 产出的 `Bsp` 再交给 `bsp_to_gltf_core`（GLB 与 lightmap 图集）、`model_integrator`
//! （静态道具放置）、`mosaic`（纹理清单）以及各工程导出层的 brush / PVS / teleport JSON。
//!
//! 职责：① `BspFile::new` 校验头部与 64 项 lump 目录；② 按固定顺序逐个 lump 取值并解析进
//! `Bsp` 的对应字段；③ 在 LDR / HDR 两条光照 lump 里择一并复核解压后字节数；
//! ④ 收尾跑 `validate` 做跨表索引检查。
//!
//! 关键不变量与坑（逐条取值口径写在各方法上，这里只列踩了会错的）：
//! - **nodes 必须先于 leaves 读**：`read_leaves` 的记录大小（32 B 或 56 B）由 BSP 树实际引用的
//!   最大 leaf 索引决定，而这个索引只能从 `nodes` 的负 `children` 反推。
//! - **leaf 表不能排序**：`Node::children` 存的是按位取反的 leaf 绝对下标，重排会让树遍历落到
//!   错误的 leaf；cluster 分组在 `clusters()` 调用时按需排序，不常驻第二份副本。
//! - 叶环境光的索引和样本必须成对，优先与实际使用的光照 lump 同模式。
//! - 四条叶环境光 lump 走 `unwrap_or_default()`：读失败与"该图没有这条 lump"都落成空 `Vec`，
//!   调用方无法区分这两者。
//! - `AMBIENT_SCALE` 是本模块内 prop ambient cube 唯一的量级乘子。
//!
//! 边界：只做解析、组装与跨表校验；不解释各 lump 的内部布局（那是 `data/**` 的职责），
//! 不做几何与光照计算——`prop_ambient_cube` 是唯一对外的查询例外。
//!
//! 测试归属：本文件含 `test_leaf_clusters`（钉 `Leaves::clusters` 的分组语义）、
//! `tf2_file`（`#[ignore]`，要求工作目录下存在本地 BSP 文件）、
//! `vbsp_leaf_at_handles_cyclic_nodes_without_infinite_loop`（畸形节点环不得死循环）与
//! 世界光补光的点光/天光/PVS 测试（`world_light_*`）。
//!
//! 来源：本模块是 crates.io `vbsp` 0.6.0 的本地分叉（`Cargo.toml` 依赖表内没有 `vbsp` 条目）。

// 本模块保留完整的 BSP 解析面，其中一部分项没有被三个工程取用（`handle/mod.rs` 同样声明）。
#![allow(dead_code)]

mod bspfile;
pub mod data;
pub mod dialects;
pub mod error;
mod handle;
mod reader;

use crate::vbsp::bspfile::LumpType;
pub use crate::vbsp::data::TextureFlags;
pub use crate::vbsp::data::Vector;
pub use crate::vbsp::data::*;
pub use crate::vbsp::dialects::{BspDialect, DialectCapabilities};

/// prop ambient cube 的**唯一量级旋钮**：对 `decode_linear_ambient` 的结果统一乘它。
///
/// 当前值 `1.0`，即按 `data/game.rs` 的 `decode_linear_ambient` 原值输出（mantissa × 2^exp，不除 255）。
/// 读取点只有两处，都在 `ambient_cube_at_point` 内：中性灰兜底 `NEUTRAL_AMBIENT` 与六个面的写出。
pub(crate) const AMBIENT_SCALE: f32 = 1.0;

/// 无 ambient 数据时的中性灰兜底（18 个分量同值）：解码域是 mantissa × 2^exp（不除 255），固定常数
/// 0.0109 再乘 `AMBIENT_SCALE`，使没有数据的 prop / 实体与有数据的落在同一量级。
const NEUTRAL_AMBIENT: [f32; 18] = [AMBIENT_SCALE * 0.0109; 18];

/// 世界光中参与本地补光的光源类型（Source `emittype_t`）。
const WORLD_LIGHT_POINT: i32 = 1;
const WORLD_LIGHT_SPOTLIGHT: i32 = 2;
const WORLD_LIGHT_SKYLIGHT: i32 = 3;
/// 只有带 SKY / SKY2D 标记的 leaf 才接受天光直射。
const LEAF_SKY_FLAGS: u8 = 0x01 | 0x04;
/// 天光强度乘子；点光不使用它，避免改变已烘焙的局部光照量级。
const SKYLIGHT_SCALE: f32 = 1.0;
/// 点光对单面贡献低于该值时跳过。
const WORLD_LIGHT_MIN_CONTRIBUTION: f32 = 0.0002;
/// 对齐 Source `engine/gl_drawlights.cpp` 的 `LIGHT_MIN_LIGHT_VALUE` 与纯常数衰减兜底半径。
const LIGHT_MIN_LIGHT_VALUE: f32 = 0.03;
const CONSTANT_ATTN_FALLBACK_RADIUS: f32 = 2000.0;
/// 单采样点叠加的世界光数量上限（对齐 Source 引擎默认 `r_worldlights 4`）。
const MAX_WORLD_LIGHTS: usize = 4;
/// 天空遮挡只认可这些 brush side：Source 的 sky 纹理名（不区分大小写）或 SURF_SKY/SKY2D 标记。
const SKY_TEXTURE_NAME: &str = "TOOLS/TOOLSSKYBOX";
/// 纯 trigger 体积不参与天空遮挡（天空射线按 Source `MASK_SOLID_BRUSHONLY` 的实心口径）。
const TRIGGER_TEXTURE_NAME: &str = "TOOLS/TOOLSTRIGGER";

/// 天空遮挡凸体的一侧：外法线 + 平面常数 `dist`（内部满足 `normal·x <= dist`）+ 是否天空材质。
/// 与 [`Bsp::sky_occluder_sides`] 同布局，WASM 导出与 TS `getLitAmbientCubeAt` 共用同一份判定。
#[derive(Debug, Clone, Copy)]
pub struct SkyOccluderSide {
    pub normal: [f32; 3],
    pub dist: f32,
    pub is_sky: bool,
}

/// 世界光的角度响应；HalfLambert 为 `saturate(NDotL * 0.5 + 0.5)^2`。
#[derive(Clone, Copy)]
enum WorldLightAngleModel {
    Lambert,
    HalfLambert,
}
const WORLD_LIGHT_ANGLE_MODEL: WorldLightAngleModel = WorldLightAngleModel::Lambert;
use crate::vbsp::error::ValidationError;
pub use crate::vbsp::handle::Handle;
use binrw::io::Cursor;
use binrw::{BinRead, BinReaderExt};
use bspfile::BspFile;
pub use error::{BspError, StringError};
use lzma_rs::decompress::{Options, UnpackedSize};
use reader::LumpReader;
use std::cmp::min;
use std::ops::Deref;

/// 本模块统一的返回类型：`Result<T, BspError>`。
///
/// 失败原因的分类见 `error.rs`：字节读不出来是 `MalformedData` / `IO`，
/// 文件完整但内容不成立是 `Validation`。
pub type BspResult<T> = Result<T, BspError>;

/// leaf 表：只保存**原始下标顺序**的一份 `leaves`。
///
/// `Leaf` 固定 32 B（`data/mod.rs` 的编译期断言）；cluster 分组视图只在调用 `clusters()`
/// 时临时排序，不再常驻第二份副本。
#[derive(Debug, Clone)]
pub struct Leaves {
    /// 原始顺序的 leaves（与文件中的下标一一对应）；`Deref` / 三种 `IntoIterator` 都读它。
    ///
    /// **不能重排**：`Node::children` 里的 leaf 项是按位取反的绝对下标，
    /// 排序会让 `Bsp::leaf_at` 与 `Bsp::prop_ambient_cube` 的树遍历落到错误的 leaf。
    leaves: Vec<Leaf>,
}

impl Leaves {
    /// 建表：原样保存传入的 leaves，不做克隆或排序。
    pub fn new(leaves: Vec<Leaf>) -> Self {
        Leaves { leaves }
    }

    /// 按原始顺序迭代（与 `Deref` 到 `[Leaf]` 看到的是同一份数据）。
    pub fn iter(&self) -> impl Iterator<Item = &Leaf> {
        self.into_iter()
    }

    /// 按原始顺序可变迭代；`clusters()` 每次调用都从当前 `leaves` 现算，不存在第二份副本。
    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut Leaf> {
        self.into_iter()
    }

    /// 取回原始顺序的 `Vec<Leaf>`。
    pub fn into_inner(self) -> Vec<Leaf> {
        self.leaves
    }

    /// 按 cluster 分组迭代：外层每项是一个 cluster，内层是该 cluster 的 leaves。
    ///
    /// 每次调用临时收集并排序 `&Leaf`，调用结束即释放；生产路径不调用它，唯一调用是
    /// `test_leaf_clusters`。排序不稳定，故同 cluster 内的相对顺序无保证。
    pub fn clusters(&self) -> impl Iterator<Item = std::vec::IntoIter<&Leaf>> {
        let mut sorted: Vec<&Leaf> = self.leaves.iter().collect();
        sorted.sort_unstable_by_key(|leaf| leaf.cluster);
        let mut groups: Vec<Vec<&Leaf>> = Vec::new();
        for leaf in sorted {
            match groups.last_mut() {
                Some(group) if group[0].cluster == leaf.cluster => group.push(leaf),
                _ => groups.push(vec![leaf]),
            }
        }
        groups.into_iter().map(|group| group.into_iter())
    }
}

/// 钉住 `clusters()` 的分组结果：按 cluster 排序后，cluster 0 → `[0, 1]`、cluster 1 → `[2]`、
/// cluster 2 → `[3, 4]`（断言里的数字是各 leaf 的 `contents`，即构造顺序）。
#[test]
fn test_leaf_clusters() {
    let leaves: Leaves = vec![
        Leaf {
            contents: 0,
            cluster: 0,
            ..Default::default()
        },
        Leaf {
            contents: 1,
            cluster: 0,
            ..Default::default()
        },
        Leaf {
            contents: 2,
            cluster: 1,
            ..Default::default()
        },
        Leaf {
            contents: 3,
            cluster: 2,
            ..Default::default()
        },
        Leaf {
            contents: 4,
            cluster: 2,
            ..Default::default()
        },
    ]
    .into();

    let clustered: Vec<Vec<i32>> = leaves
        .clusters()
        .map(|cluster| cluster.map(|leaf| leaf.contents).collect())
        .collect();
    assert_eq!(vec![vec![0, 1], vec![2], vec![3, 4]], clustered);
}

/// 与 `Leaves::new` 同义：转换时原样保存 leaves。
impl From<Vec<Leaf>> for Leaves {
    fn from(other: Vec<Leaf>) -> Self {
        Self::new(other)
    }
}

/// 解引用到**原始顺序**的 `[Leaf]`：`len()` / `get()` / `iter()` 都由此生效（各工程用的是这些）。
impl Deref for Leaves {
    type Target = [Leaf];

    fn deref(&self) -> &Self::Target {
        &self.leaves
    }
}

/// 消费式迭代：按原始顺序移出 leaves。
impl IntoIterator for Leaves {
    type Item = Leaf;
    type IntoIter = <Vec<Leaf> as IntoIterator>::IntoIter;

    fn into_iter(self) -> Self::IntoIter {
        self.leaves.into_iter()
    }
}

/// 借用迭代：按原始顺序，与 `Leaves::iter` 同一份数据。
impl<'a> IntoIterator for &'a Leaves {
    type Item = &'a Leaf;
    type IntoIter = <&'a [Leaf] as IntoIterator>::IntoIter;

    fn into_iter(self) -> Self::IntoIter {
        self.leaves[..].iter()
    }
}

/// 可变借用迭代：按原始顺序。
impl<'a> IntoIterator for &'a mut Leaves {
    type Item = &'a mut Leaf;
    type IntoIter = <&'a mut [Leaf] as IntoIterator>::IntoIter;

    fn into_iter(self) -> Self::IntoIter {
        self.leaves.iter_mut()
    }
}

/// 光照 lump 的择一结果：`LumpType::Lighting` 与 `LumpType::LightingHdr` 取其一后的样本字节。
///
/// `data` 是**解压后**的原始字节——`BspFile::get_lump` 里 `match lump.ident`：`0` 直接借用
/// 原始切片，`_` 才走 LZMA 解压。按 `ColorRgbExp32` 样本序列切分：4 B/样本，
/// R/G/B 尾数各 1 B + 共享指数 1 B，解码在 `data/game.rs` 的 `decode_linear`。
///
/// 两条 lump 的目录项另存成 `ldr` / `hdr`：这样"选了哪条、那条压没压缩、解压后多长"都能直接读到，
/// 不必为落选的那条再解压一份缓冲。
///
/// 样本布局与 LDR/HDR 择一规则对齐外部参照实现。
#[derive(Debug, Clone)]
pub struct LightingLump {
    /// 样本是否取自 `LumpType::LightingHdr`。
    pub is_hdr: bool,
    /// 解压后的完整字节；长度必须是 4 的整数倍（`Bsp::read` 已强制）。
    pub data: Vec<u8>,
    /// `LumpType::Lighting` 的目录项快照（与 `is_hdr` 一起构成选择证据）。
    pub ldr: LightingLumpSource,
    /// `LumpType::LightingHdr` 的目录项快照。
    pub hdr: LightingLumpSource,
}

/// 一条光照 lump 的目录项快照：只留元数据，不持有第二份字节缓冲。
///
/// 字段就是 `BspFile::lump_entry` 返回的目录项原值。`ident != 0` 表示该 lump 被 Source LZMA
/// 封装，此时 `ident` 是**解压后**长度（判断与解压都在 `BspFile::get_lump` 里）。
#[derive(Debug, Clone, Copy, Default)]
pub struct LightingLumpSource {
    /// 盘上长度（LZMA 时是压缩流长度）。**不是**解压后长度。
    pub dir_length: u32,
    /// `0` = 未压缩；非 0 = LZMA 封装，且该值等于解压后字节数。
    pub ident: u32,
}

impl LightingLumpSource {
    /// 该 lump 解压后的字节数：`ident != 0` 取 `ident`，否则取 `dir_length`。
    ///
    /// 一切按字节数算的容量（样本数、luxel 预算、缓冲大小）都必须以它为分母：
    /// 压缩 lump 的 `dir_length` 只是压缩流长度，与 `LightingLump::decompressed_bytes` 不是同一口径
    /// ——`Bsp::read` 收尾的自检正是拿这两者比对。
    pub fn decompressed_length(&self) -> u64 {
        if self.ident != 0 {
            self.ident as u64
        } else {
            self.dir_length as u64
        }
    }

    /// 该 lump 是否被 LZMA 封装（即 `ident != 0`）；`Bsp::read` 据此挑选报错变体。
    pub fn is_compressed(&self) -> bool {
        self.ident != 0
    }

    /// 盘上长度为 0，即这条 lump 没有数据。
    ///
    /// 注意光照择一判的是 `BspFile::get_lump` 取回的**字节**是否为空（即解压后长度），
    /// 不是本方法；本仓没有调用点。
    pub fn is_empty(&self) -> bool {
        self.dir_length == 0
    }
}

impl LightingLump {
    /// 样本数 = 解压后字节数 / 4（`ColorRgbExp32` 4 B/样本）。
    ///
    /// 整数除法：`Bsp::read` 已拒绝字节数不能被 4 整除的 lump，所以这里不会静默丢余数。
    /// `bsp_to_gltf_core/lightmap.rs` 用它当 luxel 预算的分母。
    pub fn sample_count(&self) -> u64 {
        (self.data.len() / 4) as u64
    }

    /// 实际持有的解压后字节数（= `data.len()`）。
    ///
    /// `Bsp::read` 要求它等于所选目录项的 `LightingLumpSource::decompressed_length()`，
    /// 不等即返回 `BspError::UnexpectedCompressedLumpSize` / `UnexpectedUncompressedLumpSize`。
    pub fn decompressed_bytes(&self) -> u64 {
        self.data.len() as u64
    }

    /// 选了哪条 lump 的可读标签：`"hdr"` 或 `"ldr"`；调用方把它写进报错与导出信息。
    pub fn chosen_kind(&self) -> &'static str {
        if self.is_hdr {
            "hdr"
        } else {
            "ldr"
        }
    }
}

// 内存注记：各字段是各自独立的 `Vec`（`leaves` 还额外持一份排序副本），逐字段遍历会多次跳 cache line；
// 若要内联存储，这里是改造点。
/// 一份解析完成、已通过 `validate` 的 BSP。
///
/// `#[non_exhaustive]`：外部 crate 不能用结构体字面量构造；crate 内也只有 `Bsp::read` 组装它。
/// 字段基本都是 `pub`，但常规读取路径是 `Bsp` 上的句柄访问器（`leaf` / `plane` / `face` / `node` /
/// `displacement`）与 `models()` / `textures()` / `static_props()` 这些迭代器；
/// 直接读字段的主要是各工程 `crates/wasm` 的 brush / PVS / teleport 导出路径。
///
/// 同一份数据存在两套口径：`faces` 与 `faces_hdr` 是两张面表，
/// 叶环境光也有 `leaf_ambient_lighting` / `leaf_ambient_lighting_hdr` 两组；
/// 选哪一套由使用方按各自的择一规则决定。
#[derive(Debug)]
#[non_exhaustive]
pub struct Bsp {
    /// 魔数四字节（`v`/`b`/`s`/`p`）。lump 目录**不**保留在这里——它只存在于 `BspFile` 内部。
    pub header: Header,
    /// 实体文本；`reader.rs` 的 `read_entities` 已整体转小写，键值解析在 `data/entity.rs`。
    pub entities: Entities,
    /// 纹理元数据表（宽高、名称表下标、反射率）。
    pub textures_data: Vec<TextureData>,
    /// 每条一个：UV 变换向量 + `flags` + 指向 `textures_data` 的下标。
    pub textures_info: Vec<TextureInfo>,
    /// 纹理名在 `texture_string_data` 里的**字节**偏移（`validate` 按字节长度查界，不是按条数）。
    pub texture_string_tables: Vec<i32>,
    /// 纹理名缓冲区，`\0` 分隔；取名单条时按偏移切到下一个 `\0`。
    pub texture_string_data: String,
    /// 平面表（`normal` + `dist`），被 `nodes` 与 `faces` 引用。
    pub planes: Vec<Plane>,
    /// BSP 树节点：`children[i] >= 0` 是节点下标，`< 0` 时 `!children[i]` 是 `leaves` 的下标；下标 0 是根。
    pub nodes: Vec<Node>,
    /// leaf 表（原始顺序 + 按 cluster 排序的副本两套视图）。
    pub leaves: Leaves,
    /// leaf → face 下标表；`Handle<Leaf>::faces` 按 `Leaf::first_leaf_face` / `leaf_face_count` 切它。
    pub leaf_faces: Vec<LeafFace>,
    /// leaf → brush 下标表；本仓无读取方，`validate` 也不检查它。
    pub leaf_brushes: Vec<LeafBrush>,
    /// 模型表；下标 0 是世界模型（`bsp_to_gltf_core/convert.rs` 的 `bsp_models` 取 `models().next()`，
    /// 取不到即报 `No world model`）。
    pub models: Vec<Model>,
    /// 刷子（凸体）表；`brush_sides` 按 `Brush::brush_side` / `num_brush_sides` 切。
    pub brushes: Vec<Brush>,
    /// 刷子面表。
    pub brush_sides: Vec<BrushSide>,
    /// 顶点表（Source 坐标）。
    pub vertices: Vec<Vertex>,
    /// 边表：`start_index` / `end_index` 是 `vertices` 下标，方向由引用它的 `surface_edges` 决定。
    pub edges: Vec<Edge>,
    /// 面 → 边的索引表；`edge` 带符号，`edge_index()` 取绝对值、符号即方向。
    pub surface_edges: Vec<SurfaceEdge>,
    /// `FACES`(7) 面表：`first_edge` / `num_edges` 切 `surface_edges`，`light_offset` 切光照 lump（4 B/样本）。
    pub faces: Vec<Face>,
    /// `FACES_HDR`(58) 面表；空表示该图没有独立的 HDR 面表。
    ///
    /// 选它要与光照 lump 的选择保持一致：`bsp_to_gltf_core/lightmap.rs` 的 `lightmap_faces`
    /// 只在"选了 HDR 光照**且**本表非空"时用它，且要求两张面表条目数相等，否则显式报错
    /// ——否则 `light_offset` 会错位，读出来的每面光照都落在错误的位置。
    pub faces_hdr: Vec<Face>,
    pub overlays: Vec<Overlay>,
    /// 光照 lump（`LumpType::Lighting` / `LumpType::LightingHdr` 二选一）；两条都空时为 `None`。
    pub lighting: Option<LightingLump>,
    /// `ORIGINAL_FACES`(27) 面表（BSP 切分前的原始面）。
    ///
    /// 只有字段与读取流程，本仓没有遍历它的访问器——`Bsp::original_faces` 迭代的是 `faces`。
    pub original_faces: Vec<Face>,
    /// 可见性数据；`pvs_offsets` / `pas_offsets` 是相对 `data` **起点**的偏移（`reader.rs` 的 `read_visdata`）。
    pub vis_data: VisData,
    /// displacement 信息表（被 `Face::displacement_info` 引用）。
    pub displacements: Vec<DisplacementInfo>,
    /// displacement 顶点表（位移量），由 `DisplacementInfo` 的区间字段切。
    pub displacement_vertices: Vec<DisplacementVertex>,
    /// displacement 三角表。
    pub displacement_triangles: Vec<DisplacementTriangle>,
    /// 顶点法线表：私有字段，只有 `validate` 用它（检查索引落在表内），没有对外访问器。
    vertex_normals: Vec<VertNormal>,
    /// 顶点法线索引表：同上，私有且只被 `validate` 使用。
    vertex_normal_indices: Vec<VertNormalIndex>,
    /// 静态道具 game lump（`data/game.rs` 里 `PropStaticGameLump::ID = b"sprp"`）：
    /// 模型名字典、放置表与道具叶表。
    pub static_props: PropStaticGameLump,
    /// `LEAF_AMBIENT_LIGHTING`(56) 的 LDR 采样表；空 = 该图没有这条 lump **或**读取失败。
    pub leaf_ambient_lighting: Vec<LeafAmbientSample>,
    /// `LEAF_AMBIENT_LIGHTING_HDR`(55) 的 HDR 采样表；空 = 该图没有这条 lump **或**读取失败。
    pub leaf_ambient_lighting_hdr: Vec<LeafAmbientSample>,
    /// `LEAF_AMBIENT_INDEX`(52)：每 leaf 的采样区间（LDR 组）。
    pub leaf_ambient_indices: Vec<LeafAmbientIndex>,
    /// `LEAF_AMBIENT_INDEX_HDR`(51)：每 leaf 的采样区间（HDR 组）。
    pub leaf_ambient_indices_hdr: Vec<LeafAmbientIndex>,
    /// `WORLD_LIGHTS_HDR`(54) 非空时取它，否则取 `WORLD_LIGHTS`(15)；缺失或读取失败为空。
    pub world_lights: Vec<WorldLight>,
    /// 天空遮挡 brush 的侧平面区间：`sky_occluder_sides[offsets[i]..offsets[i + 1]]` 为第 i 个实心 brush。
    /// 只收 `BrushFlags::SOLID` 的 brush，并跳过纯 `TOOLS/TOOLSTRIGGER` 体积。
    pub sky_occluder_offsets: Vec<u32>,
    /// 展平的天空遮挡 brush 侧平面（Source 坐标，外法线；`is_sky` 来自该侧纹理）。
    /// `parse_pvs_data` 原样导出给 TS，Rust 的 [`Bsp::sky_visible_from`] 也读同一份数据。
    pub sky_occluder_sides: Vec<SkyOccluderSide>,
    /// `PAKFILE`(40) 解出的 zip 包：模型三件套、VMT/VTF、逐顶点光照 `.vhv` 都从这里取。
    pub pack: Packfile,
    /// BSP 文件头中的主版本号（19/20 = CS:S，21 = CS:GO）。
    pub version: u32,
    /// 解析入口判定的方言标识（供上游导出与渲染/物理按能力分派）。
    pub dialect: BspDialect,
}

impl Bsp {
    /// 解析整份 BSP：建 `BspFile` → 逐 lump 取值 → 择一光照 lump → 组装 `Bsp` → 校验。
    ///
    /// 读取顺序（与字段依赖绑定，改序会改语义）：
    /// 1. `BspFile::new`：校验魔数 `VBSP` 与版本 19..=29，并读出 64 项 lump 目录；
    /// 2. `Entities` → `TextureData` → `TextureInfo` → `TextureDataStringTable` →
    ///    `TextureDataStringData`（最后一条走 `get_lump` + `String::from_utf8`，非 UTF-8 返回 `BspError::String`）；
    /// 3. `Planes` → `Nodes`；
    /// 4. 从 `nodes` 的负 `children` 取反求最大值得到 `max_leaf_index`（一个负 child 都没有时为 `-1`），
    ///    再读 `Leaves`——**`read_leaves` 的记录大小（32 B 或 56 B）由这个索引决定，所以 nodes 必须先读完**；
    /// 5. `LeafFaces` / `LeafBrushes` / `Models` / `Brushes` / `BrushSides` / `Vertices` / `Edges` /
    ///    `SurfaceEdges` / `Faces` / `FacesHdr`；
    /// 6. 光照 lump 择一并自检（见下）；
    /// 7. `OriginalFaces` / `Visibility`（走 `read_visdata`）/ displacement 三表 / 顶点法线两表；
    /// 8. `GameLump` 头 → `GameLumpHeader::find` 找 `PropStaticGameLump`（ID `sprp`）得 `static_props`
    ///    （找不到即 `ValidationError::NoStaticPropLump`）；
    ///    `PakFile` 交给 `Packfile::read` 建 zip；
    /// 9. 四条叶环境光 lump（`LeafAmbientLightingHdr` / `LeafAmbientLighting` / `LeafAmbientIndexHdr` /
    ///    `LeafAmbientIndex`），读取失败一律 `unwrap_or_default()` 落成空 `Vec`；
    /// 10. 组装 `Bsp`，最后跑 `validate`。
    ///
    /// 光照 lump 择一规则（先判 HDR 那条）：`get_lump(LightingHdr)` 的**字节非空** ⇒ 采用 HDR
    /// （`is_hdr = true`）；否则再看 `get_lump(Lighting)`：非空 ⇒ 采用 LDR，为空 ⇒ `lighting = None`。
    /// 判的是 `get_lump` 返回的**长度**（已解压），不是目录项 `dir_length`，也不与 LDR 比长度；
    /// HDR 非空时不会去解压 LDR。选定后再自检两条：解压后字节数必须等于所选目录项的
    /// `decompressed_length()`（不等时按 `is_compressed()` 返回 `UnexpectedCompressedLumpSize` 或
    /// `UnexpectedUncompressedLumpSize`），且必须是 4 的整数倍（否则 `InvalidLumpSize`，
    /// `element_size = 4`）。
    ///
    /// 失败：头部、lump 越界、记录长度不整除、跨表索引校验失败都直接返回 `BspError`，
    /// 没有兼容降级分支；`Bsp` 只有本方法一个组装点。
    pub fn read(data: &[u8]) -> BspResult<Self> {
        let bsp_file = BspFile::new(data)?;
        // 早期几何解析只依赖主版本；v25 的 Strata 布局必须在这里就分开。
        let layout_dialect = BspDialect::detect(bsp_file.version(), None);

        let entities = bsp_file.lump_reader(LumpType::Entities)?.read_entities()?;
        let textures_data = bsp_file
            .lump_reader(LumpType::TextureData)?
            .read_vec(|r| r.read())?;
        let textures_info = bsp_file
            .lump_reader(LumpType::TextureInfo)?
            .read_vec(|r| r.read())?;
        let texture_string_tables = bsp_file
            .lump_reader(LumpType::TextureDataStringTable)?
            .read_vec(|r| r.read())?;
        let texture_string_data = String::from_utf8(
            bsp_file
                .get_lump(LumpType::TextureDataStringData)?
                .into_owned(),
        )
        .map_err(|e| BspError::String(StringError::NonUTF8(e.utf8_error())))?;
        let planes = bsp_file
            .lump_reader(LumpType::Planes)?
            .read_vec(|r| r.read())?;
        let nodes = {
            let mut r = bsp_file.lump_reader(LumpType::Nodes)?;
            if layout_dialect == BspDialect::Strata {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_nodes(&mut r)?
            }
        };
        // 自适应 leaf 记录大小要用它：取所有负 child（leaf 侧）里取反后的最大下标
        let max_leaf_index = nodes
            .iter()
            .flat_map(|node: &Node| node.children)
            .filter(|c| *c < 0)
            .map(|c| !c)
            .max()
            .unwrap_or(-1);
        let leaves = {
            let mut r = bsp_file.lump_reader(LumpType::Leaves)?;
            let raw = if layout_dialect == BspDialect::Strata && r.version() == 2 {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_leaves(&mut r, max_leaf_index, bsp_file.version())?
            };
            Leaves::new(raw)
        };
        let leaf_faces = {
            let mut r = bsp_file.lump_reader(LumpType::LeafFaces)?;
            if layout_dialect == BspDialect::Strata {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_leaf_faces(&mut r)?
            }
        };
        let leaf_brushes = {
            let mut r = bsp_file.lump_reader(LumpType::LeafBrushes)?;
            if layout_dialect == BspDialect::Strata {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_leaf_brushes(&mut r)?
            }
        };
        let models = bsp_file
            .lump_reader(LumpType::Models)?
            .read_vec(|r| r.read())?;
        let brushes = bsp_file
            .lump_reader(LumpType::Brushes)?
            .read_vec(|r| r.read())?;
        let brush_sides = {
            let mut r = bsp_file.lump_reader(LumpType::BrushSides)?;
            if layout_dialect == BspDialect::Strata {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_brush_sides(&mut r)?
            }
        };
        let vertices = bsp_file
            .lump_reader(LumpType::Vertices)?
            .read_vec(|r| r.read())?;
        let edges = {
            let mut r = bsp_file.lump_reader(LumpType::Edges)?;
            if layout_dialect == BspDialect::Strata {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_edges(&mut r)?
            }
        };
        let surface_edges = bsp_file
            .lump_reader(LumpType::SurfaceEdges)?
            .read_vec(|r| r.read())?;
        let faces_is_strata_v2 = layout_dialect == BspDialect::Strata
            && bsp_file.lump_entry(LumpType::Faces).version == 2;
        let faces = {
            let mut r = bsp_file.lump_reader(LumpType::Faces)?;
            if faces_is_strata_v2 {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_faces(&mut r)?
            }
        };
        // FACES_HDR(58)：独立于 FACES 的 HDR 面表；读法与 Faces 相同（失败即向上返回）。
        let faces_hdr = {
            let mut r = bsp_file.lump_reader(LumpType::FacesHdr)?;
            if faces_is_strata_v2 && r.version() == 2 {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_faces(&mut r)?
            }
        };
        let overlays = if layout_dialect == BspDialect::Strata {
            bsp_file
                .lump_reader(LumpType::Overlays)
                .and_then(|mut r| dialects::strata::read_overlays(&mut r))
                .unwrap_or_default()
        } else {
            bsp_file
                .lump_reader(LumpType::Overlays)
                .and_then(|mut r| Ok(r.read_vec(|r| r.read())?))
                .unwrap_or_default()
        };
        // 光照 lump 择一：先取 HDR 字节，非空即采用；为空再看 LDR，LDR 也空则 lighting 为 None。
        // get_lump 已按 ident 做过 LZMA 解压，所以这里判的是解压后长度（不是目录项 dir_length），
        // 也不与 LDR 比长短。两条 lump 的目录项同时留档，使"选了哪条、那条压没压缩"可直接读出。
        let ldr_entry = bsp_file.lump_entry(LumpType::Lighting);
        let hdr_entry = bsp_file.lump_entry(LumpType::LightingHdr);
        let ldr_source = LightingLumpSource {
            dir_length: ldr_entry.length,
            ident: ldr_entry.ident,
        };
        let hdr_source = LightingLumpSource {
            dir_length: hdr_entry.length,
            ident: hdr_entry.ident,
        };
        let lighting = {
            let hdr_raw = bsp_file.get_lump(LumpType::LightingHdr)?;
            if !hdr_raw.is_empty() {
                Some(LightingLump {
                    is_hdr: true,
                    data: hdr_raw.into_owned(),
                    ldr: ldr_source,
                    hdr: hdr_source,
                })
            } else {
                let ldr_raw = bsp_file.get_lump(LumpType::Lighting)?;
                if ldr_raw.is_empty() {
                    None
                } else {
                    Some(LightingLump {
                        is_hdr: false,
                        data: ldr_raw.into_owned(),
                        ldr: ldr_source,
                        hdr: hdr_source,
                    })
                }
            }
        };
        // 自检两条：① 解压后字节数等于所选目录项声明的解压后长度（未压缩的 lump 同样要等于
        // dir_length，只有报错变体按 is_compressed() 二分）；② 长度是 4 的整数倍（4 B/样本）。
        if let Some(lighting) = &lighting {
            let (source, lump_type) = if lighting.is_hdr {
                (hdr_source, LumpType::LightingHdr)
            } else {
                (ldr_source, LumpType::Lighting)
            };
            let declared = source.decompressed_length();
            if lighting.decompressed_bytes() != declared {
                let got = lighting.decompressed_bytes() as u32;
                let expected = declared as u32;
                return Err(if source.is_compressed() {
                    BspError::UnexpectedCompressedLumpSize { got, expected }
                } else {
                    BspError::UnexpectedUncompressedLumpSize { got, expected }
                });
            }
            if lighting.decompressed_bytes() % 4 != 0 {
                return Err(BspError::InvalidLumpSize {
                    lump: lump_type,
                    element_size: 4,
                    lump_size: lighting.decompressed_bytes() as usize,
                });
            }
        }
        let original_faces = {
            let mut r = bsp_file.lump_reader(LumpType::OriginalFaces)?;
            if faces_is_strata_v2 {
                r.read_vec(|r| r.read())?
            } else {
                dialects::legacy::read_faces(&mut r)?
            }
        };
        let vis_data = bsp_file.lump_reader(LumpType::Visibility)?.read_visdata()?;
        let displacements = {
            let mut r = bsp_file.lump_reader(LumpType::DisplacementInfo)?;
            if layout_dialect == BspDialect::Strata {
                dialects::strata::read_displacements(&mut r)?
            } else {
                dialects::legacy::read_displacements(&mut r)?
            }
        };
        let displacement_vertices = bsp_file
            .lump_reader(LumpType::DisplacementVertices)?
            .read_vec(|r| r.read())?;
        let displacement_triangles = bsp_file
            .lump_reader(LumpType::DisplacementTris)?
            .read_vec(|r| r.read())?;
        let vertex_normals = bsp_file
            .lump_reader(LumpType::VertNormals)?
            .read_vec(|r| r.read())?;
        let vertex_normal_indices = bsp_file
            .lump_reader(LumpType::VertNormalIndices)?
            .read_vec(|r| r.read())?;
        let game_lumps: GameLumpHeader = bsp_file.lump_reader(LumpType::GameLump)?.read()?;
        let pack = Packfile::read(bsp_file.lump_reader(LumpType::PakFile)?.into_data())?;

        let static_props: PropStaticGameLump = game_lumps
            .find(data)
            .ok_or(ValidationError::NoStaticPropLump)??;
        // Leaf ambient light：HDR 组先读、LDR 组后读，lump 缺失或读取失败都落成空 vec。
        let leaf_ambient_lighting_hdr = bsp_file
            .lump_reader(LumpType::LeafAmbientLightingHdr)
            .and_then(|mut r| r.read_vec(|r| r.read()))
            .unwrap_or_default();
        let leaf_ambient_lighting = bsp_file
            .lump_reader(LumpType::LeafAmbientLighting)
            .and_then(|mut r| r.read_vec(|r| r.read()))
            .unwrap_or_default();
        let read_ambient_indices = |lump: LumpType| {
            bsp_file
                .lump_reader(lump)
                .and_then(|mut r| {
                    if layout_dialect == BspDialect::Strata {
                        Ok(r.read_vec(|r| r.read())?)
                    } else {
                        dialects::legacy::read_leaf_ambient_indices(&mut r)
                    }
                })
                .unwrap_or_default()
        };
        let leaf_ambient_indices_hdr = read_ambient_indices(LumpType::LeafAmbientIndexHdr);
        let leaf_ambient_indices = read_ambient_indices(LumpType::LeafAmbientIndex);
        let read_lights = |lump| {
            bsp_file
                .lump_reader(lump)
                .and_then(|mut r| {
                    if layout_dialect == BspDialect::Strata && r.version() == 2 {
                        dialects::strata::read_world_lights(&mut r)
                    } else {
                        r.read_world_lights()
                    }
                })
                .unwrap_or_else(|err| {
                    eprintln!("跳过无效的 {lump:?}: {err}");
                    Vec::new()
                })
        };
        let mut world_lights = read_lights(LumpType::WorldLightsHdr);
        let is_world_lights_hdr = !world_lights.is_empty();
        if !is_world_lights_hdr {
            world_lights = read_lights(LumpType::WorldLights);
        }
        normalize_world_lights(&mut world_lights, is_world_lights_hdr);
        let (sky_occluder_offsets, sky_occluder_sides) = build_sky_occluders(
            &brushes,
            &brush_sides,
            &planes,
            &textures_info,
            &textures_data,
            &texture_string_tables,
            &texture_string_data,
        );

        let bsp_version = bsp_file.version();
        let dialect = BspDialect::detect(bsp_version, Some(static_props.version));

        let bsp = Bsp {
            header: bsp_file.header().clone(),
            version: bsp_version,
            dialect,
            entities,
            textures_data,
            textures_info,
            texture_string_tables,
            texture_string_data,
            planes,
            nodes,
            leaves,
            leaf_faces,
            leaf_brushes,
            models,
            brushes,
            brush_sides,
            vertices,
            edges,
            surface_edges,
            faces,
            faces_hdr,
            overlays,
            lighting,
            original_faces,
            vis_data,
            displacements,
            displacement_vertices,
            displacement_triangles,
            vertex_normals,
            vertex_normal_indices,
            static_props,
            leaf_ambient_lighting,
            leaf_ambient_lighting_hdr,
            leaf_ambient_indices,
            leaf_ambient_indices_hdr,
            world_lights,
            sky_occluder_offsets,
            sky_occluder_sides,
            pack,
        };
        bsp.validate()?;
        Ok(bsp)
    }

    /// prop 静态环境光：查该 prop 采样点的 6 面 ambient cube，返回线性 RGB 的 18 个 float
    /// （face 序 `[+X, -X, +Y, -Y, +Z, -Z]`，每面 3 个分量，见 `data/game.rs` 的 `LeafAmbientSample::cube`）。
    ///
    /// 取值链，任何一步不成立都退回中性灰 `NEUTRAL_AMBIENT`：
    /// - `prop_index` 越界 / 该图没有静态道具 → `NEUTRAL_AMBIENT`；
    /// - 查询点：`StaticPropLump::flags` 的 `0x2` 位置位时取 `lighting_origin`，否则取 `origin`；
    ///   直接拿这三个 Source 坐标分量，不做坐标旋转；
    /// - 叶环境光表选择与 PVS 导出共用 [`Self::leaf_ambient_tables`]；
    /// - leaf 定位走 **BSP 树遍历**：从 `nodes[0]` 起，`plane.normal · p - plane.dist >= 0` 走
    ///   `children[0]`，否则走 `children[1]`，遇到负 child 取 `!child` 当 leaf 下标；最多循环 256 次，
    ///   用尽仍未落到 leaf 即放弃（按 leaf bounds 线性筛选会命中相邻 leaf，故不这么做）；
    /// - leaf 内多采样点：把样本的 `x`/`y`/`z`（各 0..255）按该 leaf 的 `mins`/`maxs` 线性映射成
    ///   世界位置，取与查询点**距离平方最小**的一条，不做插值；
    /// - 每面 `decode_linear_ambient()`（mantissa × 2^exp，不除 255）后统一乘 `AMBIENT_SCALE`。
    ///
    /// 返回类型是 `Option<[f32; 18]>`，但当前实现**每条路径都返回 `Some`**：
    /// 全 `NEUTRAL_AMBIENT` 的 18 个分量就是"没有 ambient 数据"的表示，`None` 从未被构造。
    /// 查询点定好后委托 [`Self::ambient_cube_at_point`]（实体放置模型也走同一个函数）。
    ///
    /// 索引前提：叶环境光的采样表与区间表都走 `get`，越界只跳过；但树遍历里的
    /// `self.nodes[node_idx]` 与 `self.planes[node.plane_index]` 是**直接下标**，
    /// 依赖 `validate` 已确认节点表非空、且节点引用的平面与子节点都在表内。
    pub fn prop_ambient_cube(&self, prop_index: usize) -> Option<[f32; 18]> {
        let Some(prop) = self.static_props.props.props.get(prop_index) else {
            return Some(NEUTRAL_AMBIENT);
        };
        let use_lighting_origin = (prop.flags.bits() & 0x2) != 0;
        let lo = prop.lighting_origin;
        let origin = prop.origin;
        let p = if use_lighting_origin {
            [lo.x, lo.y, lo.z]
        } else {
            [origin.x, origin.y, origin.z]
        };
        self.lit_ambient_cube_at_point(p)
    }

    /// Source 坐标（**不旋转、不做 `map_coords`**）→ 该点所在 leaf 在 `Bsp::leaves` 里的下标。
    ///
    /// 走 **BSP 树遍历**：从 `nodes[0]` 起，`plane.normal · p - plane.dist >= 0` 走
    /// `children[0]`，否则 `children[1]`，遇到负 child 取 `!child` 当 leaf 下标；**最多循环 256 次**，
    /// 用尽仍未落到 leaf 即返回 `None`。判定与 [`Self::leaf_at`] 同一套（`leaf_at` 也有步数上限
    /// 并返回 `None`；本方法保留固定 256 次的更紧上限，供「取不到就放弃」的光照兜底使用）。
    pub fn leaf_index_at_point(&self, p: [f32; 3]) -> Option<usize> {
        let mut node_idx: i32 = 0;
        for _ in 0..256 {
            let node = &self.nodes[node_idx as usize];
            let plane = &self.planes[node.plane_index as usize];
            let side = plane.normal.x * p[0] + plane.normal.y * p[1] + plane.normal.z * p[2]
                - plane.dist;
            let child = if side >= 0.0 { node.children[0] } else { node.children[1] };
            if child >= 0 {
                node_idx = child;
            } else {
                return Some((!child) as usize);
            }
        }
        None
    }

    /// 在单个 Source 坐标点采样所在 leaf 的最近 6 面 ambient cube，
    /// 同时返回命中的 leaf 下标供世界光判定使用；落在实心/无采样 leaf 时返回 `None`。
    fn sample_leaf_ambient_at(
        &self,
        p: [f32; 3],
        indices: &[LeafAmbientIndex],
        samples: &[LeafAmbientSample],
    ) -> Option<([f32; 18], usize)> {
        let li = self.leaf_index_at_point(p)?;
        let index = indices.get(li)?;
        if index.ambient_sample_count == 0 {
            return None;
        }
        let leaf = self.leaves.get(li)?;
        let mut best: Option<(f32, usize)> = None;
        for k in 0..index.ambient_sample_count as usize {
            let Some(s) = samples.get(index.first_ambient_sample as usize + k) else {
                continue;
            };
            let rel = [s.x as f32 / 255.0, s.y as f32 / 255.0, s.z as f32 / 255.0];
            let mut d2 = 0.0f32;
            for a in 0..3 {
                let w = leaf.mins[a] as f32 + rel[a] * (leaf.maxs[a] as f32 - leaf.mins[a] as f32);
                let dd = w - p[a];
                d2 += dd * dd;
            }
            if best.map_or(true, |(bd, _)| d2 < bd) {
                best = Some((d2, index.first_ambient_sample as usize + k));
            }
        }
        let (_, si) = best?;
        let s = samples.get(si)?;
        let mut out = [0f32; 18];
        for (j, face) in s.cube.iter().enumerate() {
            let v = face.decode_linear_ambient();
            out[j * 3] = v[0] * AMBIENT_SCALE;
            out[j * 3 + 1] = v[1] * AMBIENT_SCALE;
            out[j * 3 + 2] = v[2] * AMBIENT_SCALE;
        }
        Some((out, li))
    }

    /// 仅有 LDR 光图的地图也可能带完整的 HDR 占位表。只在配对表缺失时跨模式回退，保留真实黑样本。
    pub fn leaf_ambient_tables(&self) -> (&[LeafAmbientIndex], &[LeafAmbientSample]) {
        let hdr = !self.leaf_ambient_indices_hdr.is_empty() && !self.leaf_ambient_lighting_hdr.is_empty();
        let ldr = !self.leaf_ambient_indices.is_empty() && !self.leaf_ambient_lighting.is_empty();
        if hdr && (!ldr || self.lighting.as_ref().is_none_or(|light| light.is_hdr)) {
            (&self.leaf_ambient_indices_hdr, &self.leaf_ambient_lighting_hdr)
        } else {
            (&self.leaf_ambient_indices, &self.leaf_ambient_lighting)
        }
    }

    /// 采样 leaf ambient 并保留命中 leaf 下标；没有环境光数据时返回中性灰和 `None`。
    fn ambient_cube_with_leaf_at_point(&self, p: [f32; 3]) -> Option<([f32; 18], Option<usize>)> {
        let (indices, samples) = self.leaf_ambient_tables();
        if indices.is_empty() || samples.is_empty() {
            return Some((NEUTRAL_AMBIENT, None));
        }
        const PROBE_OFFSETS: &[[f32; 3]] = &[
            [0.0, 0.0, 0.0],
            [0.0, 0.0, 8.0],
            [0.0, 0.0, 16.0],
            [0.0, 0.0, 24.0],
            [0.0, 0.0, 36.0],
            [0.0, 0.0, 48.0],
            [0.0, 0.0, -16.0],
            [0.0, 0.0, -32.0],
            [16.0, 0.0, 8.0],
            [-16.0, 0.0, 8.0],
            [0.0, 16.0, 8.0],
            [0.0, -16.0, 8.0],
            [32.0, 0.0, 16.0],
            [-32.0, 0.0, 16.0],
            [0.0, 32.0, 16.0],
            [0.0, -32.0, 16.0],
        ];
        for off in PROBE_OFFSETS {
            let probe = [p[0] + off[0], p[1] + off[1], p[2] + off[2]];
            if let Some((cube, leaf)) = self.sample_leaf_ambient_at(probe, indices, samples) {
                return Some((cube, Some(leaf)));
            }
        }
        Some((NEUTRAL_AMBIENT, None))
    }

    /// Source 坐标（**不旋转、不做 `map_coords`**）→ 该点所在 leaf 的最近采样 6 面 ambient cube。
    ///
    /// 实体放置模型（`prop_dynamic` 等）没有 `sp_<i>.vhv` 烘焙产物，只能按「实体 origin 所在 leaf」取
    /// 第 2 级光照；与 `prop_ambient_cube` 共用同一段树遍历 / 最近采样 / 解码。
    /// 贴地/贴墙/倒挂天花板的模型 origin 常落在实心 leaf（`ambient_sample_count == 0`），此时按
    /// 源引擎 Z-up 邻域偏移（优先抬高 +Z，再试天花板 -Z 与四周 ±X/±Y）寻找最近空气 leaf。
    pub fn ambient_cube_at_point(&self, p: [f32; 3]) -> Option<[f32; 18]> {
        self.ambient_cube_with_leaf_at_point(p).map(|(cube, _)| cube)
    }

    /// 从 `point` 沿 `direction` 做天空遮挡射线：只穿过空气，**首次**进入的实心 brush 必须命中天空侧
    /// （`TOOLS/TOOLSSKYBOX` 或 SURF_SKY/SKY2D）才算见到天空；未命中任何实心 brush 时按被封闭处理（false）。
    ///
    /// 用实心 brush 的侧平面做凸体射线裁剪，取所有 brush 里最近的进入点；起点在实心 brush 内直接判 false
    /// （Source trace 的 start-solid 语义）。leaf 的 SKY 位只做快速淘汰，不能替代本判定——leaf 的包围盒
    /// 可能延伸到天空面，而实际射线被内部实心几何（如 `CS_ITALY/BLACK`、`TOOLS/TOOLSNODRAW` detail）挡住。
    pub fn sky_visible_from(&self, point: [f32; 3], direction: [f32; 3]) -> bool {
        let len_sq = direction[0] * direction[0]
            + direction[1] * direction[1]
            + direction[2] * direction[2];
        if !(len_sq > 1e-12) {
            return false;
        }
        let inv = 1.0 / len_sq.sqrt();
        let d = [direction[0] * inv, direction[1] * inv, direction[2] * inv];
        let offsets = &self.sky_occluder_offsets;
        let sides = &self.sky_occluder_sides;
        if offsets.len() < 2 || sides.is_empty() {
            return false;
        }
        let mut best_t = f32::INFINITY;
        let mut best_is_sky = false;
        for pair in offsets.windows(2) {
            let Some(brush_sides) = sides.get(pair[0] as usize..pair[1] as usize) else {
                continue;
            };
            let mut t_enter = f32::NEG_INFINITY;
            let mut t_exit = f32::INFINITY;
            let mut enter_is_sky = false;
            let mut overlaps = true;
            for side in brush_sides {
                let n = side.normal;
                let denom = n[0] * d[0] + n[1] * d[1] + n[2] * d[2];
                let numer = side.dist - (n[0] * point[0] + n[1] * point[1] + n[2] * point[2]);
                if denom.abs() < 1e-20 {
                    if numer < 0.0 {
                        overlaps = false;
                        break;
                    }
                    continue;
                }
                let t = numer / denom;
                if denom < 0.0 {
                    if t > t_enter {
                        t_enter = t;
                        enter_is_sky = side.is_sky;
                    }
                } else if t < t_exit {
                    t_exit = t;
                }
                if t_enter > t_exit {
                    overlaps = false;
                    break;
                }
            }
            if !overlaps || t_exit < 0.0 {
                continue;
            }
            if t_enter < 0.0 {
                return false;
            }
            if t_enter < best_t {
                best_t = t_enter;
                best_is_sky = enter_is_sky;
            }
        }
        best_is_sky
    }

    /// 线段 `from -> to` 是否未被实心 brush 遮挡；无遮挡几何数据时按放行（true）处理。
    pub fn segment_unoccluded(&self, from: [f32; 3], to: [f32; 3]) -> bool {
        let offsets = &self.sky_occluder_offsets;
        let sides = &self.sky_occluder_sides;
        if offsets.len() < 2 || sides.is_empty() {
            return true;
        }
        let delta = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
        let dist_sq = delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2];
        if !(dist_sq > 1e-8) {
            return true;
        }
        let dist = dist_sq.sqrt();
        let inv = 1.0 / dist;
        let d = [delta[0] * inv, delta[1] * inv, delta[2] * inv];
        let eps = 1.0f32.min(dist * 0.01);
        for pair in offsets.windows(2) {
            let Some(brush_sides) = sides.get(pair[0] as usize..pair[1] as usize) else {
                continue;
            };
            let mut t_enter = f32::NEG_INFINITY;
            let mut t_exit = f32::INFINITY;
            let mut overlaps = true;
            for side in brush_sides {
                let n = side.normal;
                let denom = n[0] * d[0] + n[1] * d[1] + n[2] * d[2];
                let numer = side.dist - (n[0] * from[0] + n[1] * from[1] + n[2] * from[2]);
                if denom.abs() < 1e-20 {
                    if numer < 0.0 {
                        overlaps = false;
                        break;
                    }
                    continue;
                }
                let t = numer / denom;
                if denom < 0.0 {
                    if t > t_enter {
                        t_enter = t;
                    }
                } else if t < t_exit {
                    t_exit = t;
                }
                if t_enter > t_exit {
                    overlaps = false;
                    break;
                }
            }
            if overlaps && t_exit > eps && t_enter < dist - eps {
                return false;
            }
        }
        true
    }

    /// 在 leaf ambient cube 上叠加 `WORLD_LIGHTS` 的局部点光与天光，返回线性 RGB 六面 cube。
    ///
    /// 点光按强度 × 衰减与角度权重写入每个面；天光同时要求 leaf 带 SKY/SKY2D 标记、且从采样点沿
    /// `-skylight.normal` 的遮挡射线真正命中天空（见 [`Self::sky_visible_from`]）。
    /// 世界光为空时结果与 [`Self::ambient_cube_at_point`] 完全一致。
    pub fn lit_ambient_cube_at_point(&self, p: [f32; 3]) -> Option<[f32; 18]> {
        let (mut cube, leaf_index) = self.ambient_cube_with_leaf_at_point(p)?;
        if self.world_lights.is_empty() {
            return Some(cube);
        }
        let leaf = leaf_index.and_then(|index| self.leaves.get(index));
        let target_cluster = leaf.map_or(-1, |leaf| leaf.cluster as i32);
        let pvs_row = self.pvs_row_for_cluster(target_cluster);
        let leaf_flags = leaf.map_or(0, Leaf::flags);
        self.apply_world_lights(
            &mut cube,
            p,
            &self.world_lights,
            pvs_row.as_deref(),
            leaf_flags,
        );
        Some(cube)
    }

    /// 解出 `target_cluster` 的一行 PVS 位图；簇号或偏移无效时返回 `None`（按未知处理）。
    fn pvs_row_for_cluster(&self, target_cluster: i32) -> Option<Vec<u8>> {
        let cluster_count = self.vis_data.cluster_count;
        let target = usize::try_from(target_cluster).ok()?;
        if target >= cluster_count as usize {
            return None;
        }
        let offset = *self.vis_data.pvs_offsets.get(target)?;
        let offset = usize::try_from(offset).ok()?;
        if offset >= self.vis_data.data.len() {
            return None;
        }
        let bytes_per_row = (cluster_count as usize + 7) / 8;
        let mut row = vec![0u8; bytes_per_row];
        decode_pvs_row(
            &self.vis_data.data,
            offset,
            cluster_count,
            bytes_per_row,
            0,
            &mut row,
        );
        Some(row)
    }

    /// PVS 位图明确不可见时返回 false；位图缺失或光簇号无效时按未知放行。
    fn pvs_row_allows(row: Option<&[u8]>, light_cluster: i32) -> bool {
        let Some(row) = row else {
            return true;
        };
        let Ok(cluster) = usize::try_from(light_cluster) else {
            return true;
        };
        row.get(cluster / 8)
            .map_or(true, |byte| (byte & (1 << (cluster % 8))) != 0)
    }

    fn angle_weight(cos_angle: f32) -> f32 {
        match WORLD_LIGHT_ANGLE_MODEL {
            WorldLightAngleModel::Lambert => cos_angle.max(0.0),
            WorldLightAngleModel::HalfLambert => {
                let half = (0.5 + 0.5 * cos_angle).clamp(0.0, 1.0);
                half * half
            }
        }
    }

    fn apply_world_lights(
        &self,
        cube: &mut [f32; 18],
        p: [f32; 3],
        lights: &[WorldLight],
        pvs_row: Option<&[u8]>,
        leaf_flags: u8,
    ) {
        const FACE_NORMALS: [[f32; 3]; 6] = [
            [1.0, 0.0, 0.0],
            [-1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, -1.0, 0.0],
            [0.0, 0.0, 1.0],
            [0.0, 0.0, -1.0],
        ];
        let mut candidates: Vec<(f32, usize, [f32; 3], [f32; 3])> = Vec::new();
        for (idx, light) in lights.iter().enumerate() {
            if light.style != 0 {
                continue;
            }
            match light.kind {
                WORLD_LIGHT_POINT | WORLD_LIGHT_SPOTLIGHT => {
                    if !Self::pvs_row_allows(pvs_row, light.cluster) {
                        continue;
                    }
                    let delta = [
                        light.origin[0] - p[0],
                        light.origin[1] - p[1],
                        light.origin[2] - p[2],
                    ];
                    let dist_sq = delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2];
                    let radius = if light.radius >= 1.0 {
                        light.radius
                    } else {
                        compute_world_light_radius(light, false)
                    };
                    if dist_sq > radius * radius {
                        continue;
                    }
                    let dist = dist_sq.sqrt();
                    if dist < 1e-4 {
                        continue;
                    }
                    let attenuation = light.constant_attn
                        + light.linear_attn * dist
                        + light.quadratic_attn * dist_sq;
                    if attenuation <= 1e-12 {
                        continue;
                    }
                    let mut falloff = 1.0 / attenuation;
                    if light.kind == WORLD_LIGHT_SPOTLIGHT {
                        let [x, y, z] = light.normal;
                        let cosine = -(delta[0] * x + delta[1] * y + delta[2] * z) / dist;
                        if cosine < light.stopdot2 {
                            continue;
                        }
                        if cosine < light.stopdot {
                            let t = (cosine - light.stopdot2) / (light.stopdot - light.stopdot2);
                            falloff *= t.powf(light.exponent.max(0.0));
                        }
                    }
                    let peak = light.intensity[0]
                        .max(light.intensity[1])
                        .max(light.intensity[2]);
                    let strength = peak * falloff;
                    if strength < WORLD_LIGHT_MIN_CONTRIBUTION {
                        continue;
                    }
                    if !self.segment_unoccluded(p, light.origin) {
                        continue;
                    }
                    let dir = [delta[0] / dist, delta[1] / dist, delta[2] / dist];
                    let color = [
                        light.intensity[0] * falloff,
                        light.intensity[1] * falloff,
                        light.intensity[2] * falloff,
                    ];
                    candidates.push((strength, idx, dir, color));
                }
                WORLD_LIGHT_SKYLIGHT => {
                    if leaf_flags & LEAF_SKY_FLAGS == 0 {
                        continue;
                    }
                    let normal = light.normal;
                    let len_sq = normal[0] * normal[0]
                        + normal[1] * normal[1]
                        + normal[2] * normal[2];
                    if len_sq <= 1e-12 {
                        continue;
                    }
                    let len = len_sq.sqrt();
                    let sky_direction = [-normal[0] / len, -normal[1] / len, -normal[2] / len];
                    if !self.sky_visible_from(p, sky_direction) {
                        continue;
                    }
                    let peak = light.intensity[0]
                        .max(light.intensity[1])
                        .max(light.intensity[2]);
                    let strength = peak * SKYLIGHT_SCALE;
                    if strength < WORLD_LIGHT_MIN_CONTRIBUTION {
                        continue;
                    }
                    let color = [
                        light.intensity[0] * SKYLIGHT_SCALE,
                        light.intensity[1] * SKYLIGHT_SCALE,
                        light.intensity[2] * SKYLIGHT_SCALE,
                    ];
                    candidates.push((strength, idx, sky_direction, color));
                }
                _ => {}
            }
        }
        candidates.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        for (_, _, dir, color) in candidates.into_iter().take(MAX_WORLD_LIGHTS) {
            for (face, face_normal) in FACE_NORMALS.iter().enumerate() {
                let cos_angle = face_normal[0] * dir[0]
                    + face_normal[1] * dir[1]
                    + face_normal[2] * dir[2];
                let weight = Self::angle_weight(cos_angle);
                if weight <= 0.0 {
                    continue;
                }
                for channel in 0..3 {
                    cube[face * 3 + channel] += weight * color[channel];
                }
            }
        }
    }


    /// 按下标取 leaf 句柄；越界返回 `None`。
    ///
    /// 句柄借用整个 `Bsp`（`Handle::new(self, leaf)`），所以它存活期间 `Bsp` 不能被可变借用。
    pub fn leaf(&self, n: usize) -> Option<Handle<'_, Leaf>> {
        self.leaves.get(n).map(|leaf| Handle::new(self, leaf))
    }

    /// 按下标取平面句柄；越界返回 `None`。
    pub fn plane(&self, n: usize) -> Option<Handle<'_, Plane>> {
        self.planes.get(n).map(|plane| Handle::new(self, plane))
    }

    /// 按下标取面句柄（`FACES`(7) 表，不含 `faces_hdr`）；越界返回 `None`。
    pub fn face(&self, n: usize) -> Option<Handle<'_, Face>> {
        self.faces.get(n).map(|face| Handle::new(self, face))
    }

    /// 按下标取树节点句柄；越界返回 `None`。
    pub fn node(&self, n: usize) -> Option<Handle<'_, Node>> {
        self.nodes.get(n).map(|node| Handle::new(self, node))
    }

    /// 按下标取 displacement 句柄；越界返回 `None`（负数转 `usize` 后同样落空）。
    pub fn displacement(&self, n: usize) -> Option<Handle<'_, DisplacementInfo>> {
        self.displacements
            .get(n)
            .map(|displacement| Handle::new(self, displacement))
    }

    /// 按下标取 displacement 顶点句柄；越界返回 `None`。只被 `Handle<DisplacementInfo>` 使用。
    fn displacement_vertex(&self, n: usize) -> Option<Handle<'_, DisplacementVertex>> {
        self.displacement_vertices
            .get(n)
            .map(|vert| Handle::new(self, vert))
    }

    /// 取根节点（`nodes[0]`）；`nodes` 为空时返回 `None`（不 panic）。
    pub fn root_node(&self) -> Option<Handle<'_, Node>> {
        self.node(0)
    }

    /// 迭代全部模型，顺序即 `models` 的顺序（下标 0 是世界模型）。
    pub fn models(&self) -> impl Iterator<Item = Handle<'_, Model>> {
        self.models.iter().map(move |m| Handle::new(self, m))
    }

    /// 迭代全部纹理信息（`textures_info`），不是"某个模型用到的纹理"。
    pub fn textures(&self) -> impl Iterator<Item = Handle<'_, TextureInfo>> {
        self.textures_info.iter().map(move |m| Handle::new(self, m))
    }

    /// 求点所在的 leaf：从根节点起，`dot >= plane.dist` 走 `children[0]`（正面）、否则走
    /// `children[1]`（背面），遇到负 child 取 `!child` 当 leaf 下标。
    ///
    /// `point` 用 Source 坐标，不做旋转。任何一步落空（根缺失 / 平面缺失 / 节点越界 /
    /// leaf 越界）或步数超过 `nodes.len() + 1` 时返回 `None`，不 panic。
    /// 判定与 `prop_ambient_cube` 的树遍历一致。
    pub fn leaf_at(&self, point: Vector) -> Option<Handle<'_, Leaf>> {
        let mut current = self.root_node()?;
        let mut steps = 0usize;

        loop {
            if steps > self.nodes.len() {
                return None;
            }
            steps += 1;

            let plane = current.plane()?;
            let dot: f32 = point
                .iter()
                .zip(plane.normal.iter())
                .map(|(a, b)| a * b)
                .sum();

            let [front, back] = current.children;

            let next = if dot < plane.dist { back } else { front };

            if next < 0 {
                return self.leaf((!next) as usize);
            }
            current = self.node(next as usize)?;
        }
    }

    /// 迭代全部静态道具（`static_props.props.props`），顺序即放置表顺序。
    ///
    /// 该顺序与 `prop_ambient_cube` 的 `prop_index` 对齐——三工程导出层用 `enumerate()` 取下标，
    /// 再把同一序号交给 `prop_ambient_cube` 取环境光。本方法同时被 `validate` 用来检查
    /// `prop_type` 是否落在模型名字典内。
    pub fn static_props(&self) -> impl Iterator<Item = Handle<'_, StaticPropLump>> {
        self.static_props
            .props
            .props
            .iter()
            .map(|lump| Handle::new(self, lump))
    }

    /// 迭代面表。
    ///
    /// 实现读的是 `self.faces`（`FACES`(7)），**不是**同名的 `original_faces` 字段
    /// ——`original_faces` 只有字段与读取流程，本仓没有遍历它的访问器。
    pub fn original_faces(&self) -> impl Iterator<Item = Handle<'_, Face>> {
        self.faces.iter().map(move |face| Handle::new(self, face))
    }

    /// 跨表索引自检，`Bsp::read` 组装完成后调用一次。
    ///
    /// 逐条检查的关系（括号里是 `ReferenceOutOfRange` 的 `source_` / `target` 标签）：
    /// face→displacement、displacement→face、face→surface_edge（取 `first_edge + num_edges - 1`）、
    /// surface_edge→edge、edge→vertex（仅被 faces 引用的边）、displacement→displacement（角邻居与边邻居两处）、
    /// face→texture_info、texture_info→texture_data、textures_data→texture_string_tables、
    /// texture_string_tables→texture_string_data（按**字节**长度）、node→plane、node→node、
    /// node→leaf、static prop→模型名、顶点法线索引→顶点法线表。
    ///
    /// 另加两条整体条件：`nodes` 非空（否则 `NoRootNode`）、带 displacement 的面必须正好 4 条边
    /// （否则 `NonSquareDisplacement(num_edges)`）。
    ///
    /// **不覆盖**：`models` 的 face 区间、`leaf_faces` / `leaf_brushes` 的区间、`faces` 的
    /// `plane_num`，以及任何"取一次下标"之外的语义一致性——这些由读取方自行承担。
    fn validate(&self) -> BspResult<()> {
        self.validate_indexes(
            self.faces
                .iter()
                .filter_map(|face| face.displacement_index()),
            &self.displacements,
            "face",
            "displacement",
        )?;
        self.validate_indexes(
            self.displacements
                .iter()
                .map(|displacement| displacement.map_face),
            &self.faces,
            "displacement",
            "face",
        )?;
        self.validate_indexes(
            self.faces
                .iter()
                .map(|face| face.first_edge + face.num_edges as i32 - 1),
            &self.surface_edges,
            "face",
            "surface_edge",
        )?;
        self.validate_indexes(
            self.surface_edges.iter().map(|edge| edge.edge_index()),
            &self.edges,
            "surface_edge",
            "edge",
        )?;
        // 只校验被 `faces` 实际引用的边：VBSP 保留 `edges[0]` 为哨兵槽，部分编译/优化工具
        // 会在未引用的边槽写入 `u16::MAX`（65535），不应因此拒绝整张合法地图。
        self.validate_indexes(
            self.faces
                .iter()
                .flat_map(|face| {
                    let start = face.first_edge.max(0) as usize;
                    let end = start
                        .saturating_add(face.num_edges.max(0) as usize)
                        .min(self.surface_edges.len());
                    self.surface_edges[start..end].iter()
                })
                .filter_map(|se| self.edges.get(se.edge_index() as usize))
                .flat_map(|edge| [edge.start_index, edge.end_index]),
            &self.vertices,
            "edge",
            "vertex",
        )?;
        self.validate_indexes(
            self.displacements
                .iter()
                .flat_map(|displacement| &displacement.corner_neighbours)
                .flat_map(|corner| corner.neighbours()),
            &self.displacements,
            "displacement",
            "displacement",
        )?;
        self.validate_indexes(
            self.displacements
                .iter()
                .flat_map(|displacement| &displacement.edge_neighbours)
                .flat_map(|edge| edge.iter())
                .map(|sub| sub.neighbour_index),
            &self.displacements,
            "displacement",
            "displacement",
        )?;
        self.validate_indexes(
            self.faces.iter().map(|face| face.texture_info),
            &self.textures_info,
            "face",
            "texture_info",
        )?;
        self.validate_indexes(
            self.textures_info
                .iter()
                .map(|texture| texture.texture_data_index),
            &self.textures_data,
            "texture_info",
            "texture_data",
        )?;
        self.validate_indexes(
            self.textures_data
                .iter()
                .map(|texture| texture.name_string_table_id),
            &self.texture_string_tables,
            "textures_data",
            "texture_string_tables",
        )?;
        self.validate_indexes(
            self.texture_string_tables.iter().copied(),
            self.texture_string_data.as_bytes(),
            "texture_string_tables",
            "texture_string_data",
        )?;
        self.validate_indexes(
            self.nodes.iter().map(|node| node.plane_index),
            &self.planes,
            "node",
            "plane",
        )?;
        self.validate_indexes(
            self.nodes
                .iter()
                .flat_map(|node| node.children)
                .filter(|index| *index >= 0),
            &self.nodes,
            "node",
            "node",
        )?;
        self.validate_indexes(
            self.nodes
                .iter()
                .flat_map(|node| node.children)
                .filter_map(|index| (index < 0).then_some(!index)),
            &self.leaves,
            "node",
            "leaf",
        )?;
        self.validate_indexes(
            self.static_props().map(|prop| prop.prop_type),
            &self.static_props.dict.name,
            "static props",
            "static prop models",
        )?;
        self.validate_indexes(
            self.vertex_normal_indices.iter().map(|i| i.index),
            &self.vertex_normals,
            "vertex normal indices",
            "vertex normals",
        )?;

        if self.nodes.is_empty() {
            return Err(ValidationError::NoRootNode.into());
        }

        for face in &self.faces {
            if face.displacement_index().is_some() && face.num_edges != 4 {
                return Err(ValidationError::NonSquareDisplacement(face.num_edges).into());
            }
        }

        Ok(())
    }

    /// 通用查界：**逐项**检查所有下标非负，再取最大值转 `usize` 在 `list` 里取一次；
    /// 失败即返回 `ValidationError::ReferenceOutOfRange { source_, target, index, size }`。
    ///
    /// 负下标必须先逐项用 `i64` 判负：只取 `max()` 再转 `usize` 时，负下标只有在**恰好是
    /// 最大值**时才暴露；只要同一关系里还有一个正下标，负项就被藏过去，下游 `as usize`
    /// 会把它变成巨大下标（越界 panic 或读到错误数据）。判负后再沿用「取最大值查一次」的
    /// 越界检查——非最大的正越界项不会被发现。空迭代器直接返回 `Ok`。
    fn validate_indexes<'b, Index: Into<i64>, Indexes: Iterator<Item = Index>, T: 'b>(
        &'b self,
        indexes: Indexes,
        list: &[T],
        source: &'static str,
        target: &'static str,
    ) -> BspResult<()> {
        let mut max: Option<i64> = None;
        for index in indexes {
            let raw: i64 = index.into();
            if raw < 0 {
                return Err(ValidationError::ReferenceOutOfRange {
                    source_: source,
                    target,
                    index: raw,
                    size: list.len(),
                }
                .into());
            }
            if max.is_none_or(|current| raw > current) {
                max = Some(raw);
            }
        }
        let Some(max) = max else {
            return Ok(());
        };
        usize::try_from(max)
            .ok()
            .and_then(|index| list.get(index))
            .ok_or_else(|| ValidationError::ReferenceOutOfRange {
                source_: source,
                target,
                index: max,
                size: list.len(),
            })?;
        Ok(())
    }
}


/// 取 `textures_data[i]` 的纹理名：`name_string_table_id` → `texture_string_tables` 的字节偏移 →
/// 在 `texture_string_data` 里截到第一个 NUL。任一跳越界返回 `None`。
fn texture_data_name<'a>(
    textures_data: &[TextureData],
    texture_string_tables: &[i32],
    texture_string_data: &'a str,
    texture_data_index: i32,
) -> Option<&'a str> {
    let data = textures_data.get(usize::try_from(texture_data_index).ok()?)?;
    let table_index = usize::try_from(data.name_string_table_id).ok()?;
    let offset = usize::try_from(*texture_string_tables.get(table_index)?).ok()?;
    let rest = texture_string_data.get(offset..)?;
    let end = rest.find('\0').unwrap_or(rest.len());
    Some(&rest[..end])
}

/// brush side 的纹理是否命中给定名字（不区分大小写）或（仅天空）SURF_SKY/SKY2D 标记。
fn brush_side_texture_matches(
    side: &BrushSide,
    textures_info: &[TextureInfo],
    textures_data: &[TextureData],
    texture_string_tables: &[i32],
    texture_string_data: &str,
    name: &str,
) -> bool {
    let Some(info) = usize::try_from(side.texture_info)
        .ok()
        .and_then(|index| textures_info.get(index))
    else {
        return false;
    };
    if name == SKY_TEXTURE_NAME && info.flags.intersects(TextureFlags::SKY | TextureFlags::SKY2D) {
        return true;
    }
    texture_data_name(
        textures_data,
        texture_string_tables,
        texture_string_data,
        info.texture_data_index,
    )
    .is_some_and(|resolved| resolved.eq_ignore_ascii_case(name))
}

/// 从 BSP 表构建天空遮挡几何：只保留实心 brush（`BrushFlags::SOLID`），跳过纯 `TOOLS/TOOLSTRIGGER`
/// 体积（Source 天空射线不命中 trigger）。每个侧记录外法线、`dist` 与是否天空侧；`offsets` 为 CSR 偏移。
fn build_sky_occluders(
    brushes: &[Brush],
    brush_sides: &[BrushSide],
    planes: &[Plane],
    textures_info: &[TextureInfo],
    textures_data: &[TextureData],
    texture_string_tables: &[i32],
    texture_string_data: &str,
) -> (Vec<u32>, Vec<SkyOccluderSide>) {
    let mut offsets = vec![0u32];
    let mut sides = Vec::new();
    for brush in brushes {
        if !brush.flags.contains(BrushFlags::SOLID) {
            continue;
        }
        let start = brush.brush_side as usize;
        let count = brush.num_brush_sides as usize;
        let Some(end) = start.checked_add(count) else {
            continue;
        };
        let Some(slice) = brush_sides.get(start..end) else {
            continue;
        };
        if slice.is_empty() {
            continue;
        }
        let matches = |side: &BrushSide, name: &str| {
            brush_side_texture_matches(
                side,
                textures_info,
                textures_data,
                texture_string_tables,
                texture_string_data,
                name,
            )
        };
        if slice.iter().all(|side| matches(side, TRIGGER_TEXTURE_NAME)) {
            continue;
        }
        let mut pending = Vec::with_capacity(slice.len());
        let mut valid = true;
        for side in slice {
            let Some(plane) = planes.get(side.plane as usize) else {
                valid = false;
                break;
            };
            pending.push(SkyOccluderSide {
                normal: [plane.normal.x, plane.normal.y, plane.normal.z],
                dist: plane.dist,
                is_sky: matches(side, SKY_TEXTURE_NAME),
            });
        }
        if !valid {
            continue;
        }
        sides.extend_from_slice(&pending);
        offsets.push(sides.len() as u32);
    }
    (offsets, sides)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 端到端冒烟：从当前工作目录读一个本地 BSP 文件并跑通 `Bsp::read`。
    ///
    /// 默认 `#[ignore]`：该文件不随仓库分发，且用的是相对路径（要求测试时的工作目录里就有它）。
    /// 断言只有"解析不返回 `Err`"，不校验任何字段值。
    #[test]
    #[ignore = "需要本地 koth_bagel_rc2a.bsp（未随仓库分发）"]
    fn tf2_file() {
        use std::fs::read;

        let data = read("koth_bagel_rc2a.bsp").unwrap();

        Bsp::read(&data).unwrap();
    }

    /// 构造一棵只有根节点、且根的两个 child 都指回自己的畸形树：
    /// 遍历必须靠步数上限退出并返回 `None`，不能死循环。
    #[test]
    fn vbsp_leaf_at_handles_cyclic_nodes_without_infinite_loop() {
        let empty_zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()))
            .finish()
            .expect("empty zip")
            .into_inner();
        let bsp = Bsp {
            header: Header {
                v: b'V',
                b: b'B',
                s: b'S',
                p: b'P',
            },
            version: 20,
            dialect: BspDialect::Css,
            entities: Entities {
                entities: String::new(),
                raw: String::new(),
            },
            textures_data: Vec::new(),
            textures_info: Vec::new(),
            texture_string_tables: Vec::new(),
            texture_string_data: String::new(),
            planes: vec![Plane {
                normal: Vector {
                    x: 0.0,
                    y: 0.0,
                    z: 1.0,
                },
                dist: 0.0,
                ty: 0,
            }],
            nodes: vec![Node {
                plane_index: 0,
                children: [0, 0],
                mins: [0.0; 3],
                maxs: [0.0; 3],
                first_face: 0,
                face_count: 0,
                area: 0,
                padding: 0,
            }],
            leaves: Leaves::new(vec![Leaf::default()]),
            leaf_faces: Vec::new(),
            leaf_brushes: Vec::new(),
            models: Vec::new(),
            brushes: Vec::new(),
            brush_sides: Vec::new(),
            vertices: Vec::new(),
            edges: Vec::new(),
            surface_edges: Vec::new(),
            faces: Vec::new(),
            faces_hdr: Vec::new(),
            overlays: Vec::new(),
            lighting: None,
            original_faces: Vec::new(),
            vis_data: VisData::default(),
            displacements: Vec::new(),
            displacement_vertices: Vec::new(),
            displacement_triangles: Vec::new(),
            vertex_normals: Vec::new(),
            vertex_normal_indices: Vec::new(),
            static_props: PropStaticGameLump {
                version: 10,
                dict: StaticPropDictLump {
                    entries: 0,
                    name: Vec::new(),
                },
                leaf: StaticPropLeafLump {
                    entries: 0,
                    leaves: Vec::new(),
                },
                props: StaticPropLumps {
                    entries: 0,
                    props: Vec::new(),
                },
            },
            leaf_ambient_lighting: Vec::new(),
            leaf_ambient_lighting_hdr: Vec::new(),
            leaf_ambient_indices: Vec::new(),
            leaf_ambient_indices_hdr: Vec::new(),
            world_lights: Vec::new(),
            sky_occluder_offsets: Vec::new(),
            sky_occluder_sides: Vec::new(),
            pack: Packfile::read(std::borrow::Cow::Owned(empty_zip)).expect("empty packfile"),
        };

        assert!(bsp
            .leaf_at(Vector {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            })
            .is_none());
    }

    #[test]
    fn validate_ignores_unreferenced_sentinel_edges_but_rejects_face_referenced_ones() {
        let mut bsp = Bsp {
            header: unsafe { std::mem::zeroed() },
            version: 20,
            dialect: BspDialect::Css,
            entities: Entities { raw: String::new(), entities: String::new() },
            textures_data: Vec::new(),
            textures_info: Vec::new(),
            planes: Vec::new(),
            nodes: Vec::new(),
            leaves: Leaves { leaves: Vec::new() },
            leaf_faces: Vec::new(),
            leaf_brushes: Vec::new(),
            models: Vec::new(),
            brushes: Vec::new(),
            brush_sides: Vec::new(),
            vertices: Vec::new(),
            edges: Vec::new(),
            surface_edges: Vec::new(),
            faces: Vec::new(),
            lighting: None,
            original_faces: Vec::new(),
            vis_data: VisData::default(),
            displacements: Vec::new(),
            displacement_vertices: Vec::new(),
            displacement_triangles: Vec::new(),
            vertex_normals: Vec::new(),
            vertex_normal_indices: Vec::new(),
            static_props: PropStaticGameLump {
                version: 10,
                dict: StaticPropDictLump { entries: 0, name: Vec::new() },
                leaf: StaticPropLeafLump { entries: 0, leaves: Vec::new() },
                props: StaticPropLumps { entries: 0, props: Vec::new() },
            },
            pack: Packfile::read(std::borrow::Cow::Owned(vec![
                0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            ]))
            .expect("empty packfile"),
            texture_string_tables: Vec::new(),
            texture_string_data: String::new(),
            leaf_ambient_lighting: Vec::new(),
            leaf_ambient_lighting_hdr: Vec::new(),
            leaf_ambient_indices: Vec::new(),
            leaf_ambient_indices_hdr: Vec::new(),
            world_lights: Vec::new(),
            sky_occluder_offsets: Vec::new(),
            sky_occluder_sides: Vec::new(),
            faces_hdr: Vec::new(),
            overlays: Vec::new(),
        };
        // 安全：以下 vbsp::data POD 结构体全零初始化在测试中合法
        unsafe {
            bsp.nodes.push(std::mem::zeroed());
            bsp.planes.push(std::mem::zeroed());
            bsp.leaves.leaves.push(std::mem::zeroed());
            bsp.textures_info.push(std::mem::zeroed());
            bsp.textures_data.push(std::mem::zeroed());
        }
        bsp.texture_string_tables.push(0);
        bsp.texture_string_data = "\0".to_string();
        bsp.vertices.push(Vertex { position: Vector { x: 0.0, y: 0.0, z: 0.0 } });
        bsp.vertices.push(Vertex { position: Vector { x: 1.0, y: 0.0, z: 0.0 } });
        bsp.edges = vec![
            Edge { start_index: u32::MAX, end_index: u32::MAX },
            Edge { start_index: 0, end_index: 1 },
            Edge { start_index: u32::MAX, end_index: 0 },
        ];
        bsp.surface_edges = unsafe {
            vec![
                std::mem::transmute::<i32, SurfaceEdge>(1),
                std::mem::transmute::<i32, SurfaceEdge>(2),
            ]
        };
        let mut face: Face = unsafe { std::mem::zeroed() };
        face.first_edge = 0;
        face.num_edges = 1;
        face.displacement_info = -1;
        bsp.faces.push(face);

        assert!(bsp.validate().is_ok(), "未被引用的哨兵边不应拒绝整张地图");

        bsp.faces[0].num_edges = 2;
        let err = bsp.validate().unwrap_err();
        assert!(matches!(
            err,
            BspError::Validation(ValidationError::ReferenceOutOfRange {
                source_: "edge",
                target: "vertex",
                index: 4294967295,
                size: 2,
            })
        ));
    }

    fn empty_test_bsp() -> Bsp {
        let empty_zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()))
            .finish()
            .expect("empty zip")
            .into_inner();
        Bsp {
            header: Header { v: b'V', b: b'B', s: b'S', p: b'P' },
            version: 20,
            dialect: BspDialect::Css,
            entities: Entities { entities: String::new(), raw: String::new() },
            textures_data: Vec::new(),
            textures_info: Vec::new(),
            texture_string_tables: Vec::new(),
            texture_string_data: String::new(),
            planes: Vec::new(),
            nodes: Vec::new(),
            leaves: Leaves::new(Vec::new()),
            leaf_faces: Vec::new(),
            leaf_brushes: Vec::new(),
            models: Vec::new(),
            brushes: Vec::new(),
            brush_sides: Vec::new(),
            vertices: Vec::new(),
            edges: Vec::new(),
            surface_edges: Vec::new(),
            faces: Vec::new(),
            faces_hdr: Vec::new(),
            overlays: Vec::new(),
            lighting: None,
            original_faces: Vec::new(),
            vis_data: VisData::default(),
            displacements: Vec::new(),
            displacement_vertices: Vec::new(),
            displacement_triangles: Vec::new(),
            vertex_normals: Vec::new(),
            vertex_normal_indices: Vec::new(),
            static_props: PropStaticGameLump {
                version: 10,
                dict: StaticPropDictLump { entries: 0, name: Vec::new() },
                leaf: StaticPropLeafLump { entries: 0, leaves: Vec::new() },
                props: StaticPropLumps { entries: 0, props: Vec::new() },
            },
            leaf_ambient_lighting: Vec::new(),
            leaf_ambient_lighting_hdr: Vec::new(),
            leaf_ambient_indices: Vec::new(),
            leaf_ambient_indices_hdr: Vec::new(),
            world_lights: Vec::new(),
            sky_occluder_offsets: Vec::new(),
            sky_occluder_sides: Vec::new(),
            pack: Packfile::read(std::borrow::Cow::Owned(empty_zip)).expect("empty packfile"),
        }
    }

    fn push_test_box(
        planes: &mut Vec<Plane>,
        brush_sides: &mut Vec<BrushSide>,
        brushes: &mut Vec<Brush>,
        mins: [f32; 3],
        maxs: [f32; 3],
        texture_info: i32,
        flags: BrushFlags,
    ) {
        let box_planes = [
            (1.0, 0.0, 0.0, maxs[0]),
            (-1.0, 0.0, 0.0, -mins[0]),
            (0.0, 1.0, 0.0, maxs[1]),
            (0.0, -1.0, 0.0, -mins[1]),
            (0.0, 0.0, 1.0, maxs[2]),
            (0.0, 0.0, -1.0, -mins[2]),
        ];
        let side_start = brush_sides.len() as u32;
        for (x, y, z, dist) in box_planes {
            let plane = planes.len() as u32;
            planes.push(Plane { normal: Vector { x, y, z }, dist, ty: 0 });
            brush_sides.push(BrushSide {
                plane,
                texture_info,
                displacement_info: -1,
                bevel: 0,
                thin: 0,
                padding: 0,
            });
        }
        brushes.push(Brush {
            brush_side: side_start,
            num_brush_sides: 6,
            flags,
        });
    }

    /// 最小世界：z>=0 的 leaf 0 带 0x01 SKY flag；z=100..110 为天空 brush，可选 z=40..50 的实心
    /// 天花板与 z=60..70 的 trigger 体积；世界光只有一盏向上（normal=-Z）的 skylight。
    fn build_test_sky_world(blocking_ceiling: bool, include_trigger: bool) -> Bsp {
        let names = ["CS_ITALY/BLACK", "TOOLS/TOOLSSKYBOX", "TOOLS/TOOLSTRIGGER"];
        let mut texture_string_data = String::new();
        let mut texture_string_tables = Vec::new();
        for name in names {
            texture_string_tables.push(texture_string_data.len() as i32);
            texture_string_data.push_str(name);
            texture_string_data.push('\0');
        }
        let textures_data: Vec<TextureData> = (0..names.len())
            .map(|i| TextureData {
                reflectivity: Vector { x: 1.0, y: 1.0, z: 1.0 },
                name_string_table_id: i as i32,
                width: 64,
                height: 64,
                view_width: 0,
                view_height: 0,
            })
            .collect();
        let textures_info: Vec<TextureInfo> = (0..names.len())
            .map(|i| TextureInfo {
                texture_transforms_u: [0.0; 4],
                texture_transforms_v: [0.0; 4],
                light_map_scale: [0.0; 4],
                light_map_transform: [0.0; 4],
                flags: TextureFlags::empty(),
                texture_data_index: i as i32,
            })
            .collect();
        let mut planes = vec![Plane {
            normal: Vector { x: 0.0, y: 0.0, z: 1.0 },
            dist: 0.0,
            ty: 0,
        }];
        let mut brush_sides = Vec::new();
        let mut brushes = Vec::new();
        push_test_box(&mut planes, &mut brush_sides, &mut brushes, [0.0, 0.0, 100.0], [10.0, 10.0, 110.0], 1, BrushFlags::SOLID);
        if blocking_ceiling {
            push_test_box(&mut planes, &mut brush_sides, &mut brushes, [0.0, 0.0, 40.0], [10.0, 10.0, 50.0], 0, BrushFlags::SOLID);
        }
        if include_trigger {
            push_test_box(&mut planes, &mut brush_sides, &mut brushes, [0.0, 0.0, 60.0], [10.0, 10.0, 70.0], 2, BrushFlags::SOLID);
        }
        let (sky_occluder_offsets, sky_occluder_sides) = build_sky_occluders(
            &brushes,
            &brush_sides,
            &planes,
            &textures_info,
            &textures_data,
            &texture_string_tables,
            &texture_string_data,
        );
        let mut bsp = empty_test_bsp();
        bsp.textures_data = textures_data;
        bsp.textures_info = textures_info;
        bsp.texture_string_tables = texture_string_tables;
        bsp.texture_string_data = texture_string_data;
        bsp.planes = planes;
        bsp.brush_sides = brush_sides;
        bsp.brushes = brushes;
        bsp.sky_occluder_offsets = sky_occluder_offsets;
        bsp.sky_occluder_sides = sky_occluder_sides;
        let mut leaf = Leaf::default();
        leaf.cluster = 0;
        leaf.area = 0x1ff;
        leaf.leaf_flags = 0x01;
        leaf.mins = [-1000.0, -1000.0, -1000.0];
        leaf.maxs = [1000.0, 1000.0, 1000.0];
        bsp.leaves = Leaves::new(vec![leaf]);
        bsp.nodes = vec![Node {
            plane_index: 0,
            children: [-1, -1],
            mins: [-1000.0, -1000.0, -1000.0],
            maxs: [1000.0, 1000.0, 1000.0],
            first_face: 0,
            face_count: 0,
            area: 0,
            padding: 0,
        }];
        bsp.leaf_ambient_indices = vec![LeafAmbientIndex { ambient_sample_count: 1, first_ambient_sample: 0 }];
        bsp.leaf_ambient_lighting = vec![LeafAmbientSample {
            cube: [ColorRgbExp32 { r: 0, g: 0, b: 0, exponent: 0 }; 6],
            x: 128,
            y: 128,
            z: 128,
            _padding: 0,
        }];
        bsp.world_lights = vec![test_world_light(WORLD_LIGHT_SKYLIGHT)];
        bsp
    }

    fn test_world_light(kind: i32) -> WorldLight {
        WorldLight {
            origin: [10.0, 0.0, 0.0],
            intensity: [1.0, 2.0, 3.0],
            normal: [0.0, 0.0, -1.0],
            cluster: 0,
            kind,
            style: 0,
            stopdot: 0.0,
            stopdot2: 0.0,
            exponent: 0.0,
            radius: 0.0,
            constant_attn: 1.0,
            linear_attn: 0.0,
            quadratic_attn: 0.0,
            flags: 0,
            texinfo: 0,
            owner: 0,
        }
    }

    fn assert_cube_close(actual: &[f32], expected: &[f32]) {
        assert_eq!(actual.len(), expected.len());
        for (i, (a, e)) in actual.iter().zip(expected).enumerate() {
            assert!((a - e).abs() < 1e-5, "cube[{i}]: {a} != {e}");
        }
    }

    #[test]
    fn world_light_spot_applies_cone_before_ranking() {
        let bsp = empty_test_bsp();
        let mut light = test_world_light(WORLD_LIGHT_SPOTLIGHT);
        light.stopdot = 1.0;
        light.stopdot2 = 0.5;
        light.exponent = 2.0;
        for (cosine, expected) in [(1.0f32, 1.0), (0.75, 0.25), (-1.0, 0.0)] {
            light.normal = [-cosine, (1.0 - cosine * cosine).sqrt(), 0.0];
            let mut cube = [0.0; 18];
            bsp.apply_world_lights(&mut cube, [0.0; 3], std::slice::from_ref(&light), None, 0);
            assert_cube_close(&cube[..3], &[expected, 2.0 * expected, 3.0 * expected]);
        }
    }

    #[test]
    fn world_light_point_uses_lambert_and_honors_radius_and_style() {
        let bsp = empty_test_bsp();
        let mut cube = [0.0f32; 18];
        let light = test_world_light(WORLD_LIGHT_POINT);
        bsp.apply_world_lights(&mut cube, [0.0, 0.0, 0.0], &[light.clone()], None, 0);
        let mut expected = [0.0f32; 18];
        expected[0..3].copy_from_slice(&[1.0, 2.0, 3.0]);
        assert_cube_close(&cube, &expected);

        let mut outside = [0.0f32; 18];
        let mut small = light.clone();
        small.radius = 5.0;
        bsp.apply_world_lights(&mut outside, [0.0, 0.0, 0.0], &[small], None, 0);
        assert_cube_close(&outside, &[0.0f32; 18]);

        let mut styled = [0.0f32; 18];
        let mut flicker = light;
        flicker.style = 1;
        bsp.apply_world_lights(&mut styled, [0.0, 0.0, 0.0], &[flicker], None, 0);
        assert_cube_close(&styled, &[0.0f32; 18]);
    }

    #[test]
    fn world_light_point_blocked_by_solid_wall_brush() {
        let mut bsp = build_test_sky_world(true, false);
        let p = [5.0, 5.0, 0.0];
        let mut blocked_light = test_world_light(WORLD_LIGHT_POINT);
        blocked_light.origin = [5.0, 5.0, 80.0];
        assert!(!bsp.segment_unoccluded(p, blocked_light.origin));
        let mut blocked_cube = [0.0f32; 18];
        bsp.apply_world_lights(&mut blocked_cube, p, &[blocked_light], None, 0);
        assert_cube_close(&blocked_cube, &[0.0f32; 18]);

        let mut open_light = test_world_light(WORLD_LIGHT_POINT);
        open_light.origin = [5.0, 5.0, 20.0];
        assert!(bsp.segment_unoccluded(p, open_light.origin));
        let mut open_cube = [0.0f32; 18];
        bsp.apply_world_lights(&mut open_cube, p, &[open_light], None, 0);
        assert_cube_close(&open_cube[12..15], &[1.0, 2.0, 3.0]);
        for face in 0..4 {
            assert_cube_close(&open_cube[face * 3..face * 3 + 3], &[0.0, 0.0, 0.0]);
        }
        bsp.world_lights.clear();
    }

    #[test]
    fn world_light_caps_at_top_four_strongest_lights() {
        let bsp = empty_test_bsp();
        let intensities = [0.1f32, 0.2, 0.3, 0.4, 0.5, 0.6];
        let lights: Vec<WorldLight> = intensities
            .iter()
            .map(|&v| {
                let mut l = test_world_light(WORLD_LIGHT_POINT);
                l.origin = [10.0, 0.0, 0.0];
                l.intensity = [v, v, v];
                l
            })
            .collect();
        let mut cube = [0.0f32; 18];
        bsp.apply_world_lights(&mut cube, [0.0, 0.0, 0.0], &lights, None, 0);
        // 仅最强 4 盏（0.6 + 0.5 + 0.4 + 0.3 = 1.8）叠加。
        assert_cube_close(&cube[0..3], &[1.8, 1.8, 1.8]);
        assert_cube_close(&cube[3..18], &[0.0f32; 15]);
    }

    #[test]
    fn world_light_skylight_requires_sky_ray_not_only_sky_leaf_flag() {
        let p = [5.0, 5.0, 0.0];
        let light = test_world_light(WORLD_LIGHT_SKYLIGHT);

        // 无 SKY flag：即使天空射线畅通也不叠加天光。
        let mut ground = build_test_sky_world(false, false);
        for leaf in ground.leaves.iter_mut() {
            leaf.leaf_flags = 0;
        }
        let mut ground_cube = [0.0f32; 18];
        ground.apply_world_lights(&mut ground_cube, p, &[light.clone()], None, 0);
        assert_cube_close(&ground_cube, &[0.0f32; 18]);

        // leaf flags=SKY 且头顶是真正的 TOOLS/TOOLSSKYBOX：透传天光（Lambert 仅照亮 +Z 顶面）。
        let open = build_test_sky_world(false, true);
        assert!(open.sky_visible_from(p, [0.0, 0.0, 1.0]), "天空 brush 应可见（纯 trigger 体积不算遮挡）");
        let mut sky_cube = [0.0f32; 18];
        open.apply_world_lights(&mut sky_cube, p, &[light.clone()], None, 0x01);
        for face in 0..4 {
            assert_cube_close(&sky_cube[face * 3..face * 3 + 3], &[0.0, 0.0, 0.0]);
        }
        assert_cube_close(&sky_cube[12..15], &[1.0, 2.0, 3.0]);
        assert_cube_close(&sky_cube[15..18], &[0.0, 0.0, 0.0]);

        // leaf flags=SKY 但头顶被实心 CS_ITALY/BLACK 挡住：不得叠加天光。
        let blocked = build_test_sky_world(true, true);
        assert!(!blocked.sky_visible_from(p, [0.0, 0.0, 1.0]), "实心天花板应挡住天空射线");
        let mut blocked_cube = [0.0f32; 18];
        blocked.apply_world_lights(&mut blocked_cube, p, &[light.clone()], None, 0x01);
        assert_cube_close(&blocked_cube, &[0.0f32; 18]);

        // SKY2D（0x04）与 SKY 同口径；遮挡数据缺失时 fail-closed。
        let mut sky2d_bsp = build_test_sky_world(false, false);
        for leaf in sky2d_bsp.leaves.iter_mut() {
            leaf.leaf_flags = 0x04;
        }
        let mut sky2d = [0.0f32; 18];
        sky2d_bsp.apply_world_lights(&mut sky2d, p, &[light.clone()], None, 0x04);
        assert!(sky2d[12] > 0.0);
        let empty = empty_test_bsp();
        assert!(!empty.sky_visible_from(p, [0.0, 0.0, 1.0]));
        let mut no_geometry = [0.0f32; 18];
        empty.apply_world_lights(&mut no_geometry, p, &[light], None, 0x01);
        assert_cube_close(&no_geometry, &[0.0f32; 18]);
    }

    #[test]
    fn leaf_ambient_follows_lightmap_mode_and_falls_back_as_a_pair() {
        let mut bsp = build_test_sky_world(false, false);
        bsp.leaf_ambient_indices_hdr = bsp.leaf_ambient_indices.clone();
        bsp.leaf_ambient_lighting_hdr = bsp.leaf_ambient_lighting.clone();
        bsp.lighting = Some(LightingLump {
            is_hdr: false, data: vec![0; 4], ldr: Default::default(), hdr: Default::default(),
        });
        assert!(std::ptr::eq(bsp.leaf_ambient_tables().1, bsp.leaf_ambient_lighting.as_slice()));
        bsp.lighting.as_mut().unwrap().is_hdr = true;
        assert!(std::ptr::eq(bsp.leaf_ambient_tables().1, bsp.leaf_ambient_lighting_hdr.as_slice()));
        bsp.leaf_ambient_indices_hdr.clear();
        assert!(std::ptr::eq(bsp.leaf_ambient_tables().1, bsp.leaf_ambient_lighting.as_slice()));
    }

    #[test]
    fn lit_ambient_cube_at_point_blocks_skylight_under_solid_ceiling_for_sky_leaf() {
        let p = [5.0, 5.0, 0.0];
        let blocked = build_test_sky_world(true, false);
        let cube = blocked.lit_ambient_cube_at_point(p).expect("nearest leaf ambient sample");
        assert_cube_close(&cube, &[0.0f32; 18]);

        let open = build_test_sky_world(false, false);
        let lit = open.lit_ambient_cube_at_point(p).expect("nearest leaf ambient sample");
        for face in 0..4 {
            assert_cube_close(&lit[face * 3..face * 3 + 3], &[0.0, 0.0, 0.0]);
        }
        assert_cube_close(&lit[12..15], &[1.0, 2.0, 3.0]);
    }

    #[test]
    fn world_light_pvs_row_culls_only_explicitly_hidden_clusters() {
        let row = [0b0000_0010u8];
        assert!(!Bsp::pvs_row_allows(Some(&row), 0));
        assert!(Bsp::pvs_row_allows(Some(&row), 1));
        assert!(Bsp::pvs_row_allows(Some(&row), 999));
        assert!(Bsp::pvs_row_allows(Some(&row), -1));
        assert!(Bsp::pvs_row_allows(None, 0));
    }

    #[test]
    fn compute_world_light_radius_matches_source_cutoff() {
        // 纯常数衰减 + radius=0：按 Source 兜底到 2000 HU。
        let mut constant = test_world_light(WORLD_LIGHT_POINT);
        constant.radius = 0.0;
        constant.constant_attn = 1.0;
        constant.linear_attn = 0.0;
        constant.quadratic_attn = 0.0;
        assert!((compute_world_light_radius(&constant, false) - 2000.0).abs() < 1e-4);
        assert!((compute_world_light_radius(&constant, true) - 2000.0).abs() < 1e-4);

        // 显式 radius >= 1 原样保留。
        let mut explicit = constant.clone();
        explicit.radius = 320.0;
        assert!((compute_world_light_radius(&explicit, false) - 320.0).abs() < 1e-4);

        // 线性衰减：LDR 与 HDR 阈值差 2 倍。
        let mut linear = test_world_light(WORLD_LIGHT_POINT);
        linear.intensity = [3.0, 0.0, 0.0];
        linear.constant_attn = 0.0;
        linear.linear_attn = 1.0;
        linear.quadratic_attn = 0.0;
        assert!((compute_world_light_radius(&linear, false) - 100.0).abs() < 1e-3);
        assert!((compute_world_light_radius(&linear, true) - 200.0).abs() < 1e-3);

        // 二次衰减：取正根。
        let mut quad = test_world_light(WORLD_LIGHT_POINT);
        quad.intensity = [3.0, 0.0, 0.0];
        quad.constant_attn = 0.0;
        quad.linear_attn = 0.0;
        quad.quadratic_attn = 1.0;
        assert!((compute_world_light_radius(&quad, false) - 10.0).abs() < 1e-3);
        assert!((compute_world_light_radius(&quad, true) - 200.0f32.sqrt()).abs() < 1e-3);

        // apply_world_lights：5000 HU 处纯常数衰减点光被 2000 HU 剔除，1000 HU 处保留。
        let bsp = empty_test_bsp();
        let mut far = constant.clone();
        far.origin = [5000.0, 0.0, 0.0];
        let mut far_cube = [0.0f32; 18];
        bsp.apply_world_lights(&mut far_cube, [0.0, 0.0, 0.0], &[far], None, 0);
        assert_cube_close(&far_cube, &[0.0f32; 18]);

        let mut near = constant;
        near.origin = [1000.0, 0.0, 0.0];
        let mut near_cube = [0.0f32; 18];
        bsp.apply_world_lights(&mut near_cube, [0.0, 0.0, 0.0], &[near], None, 0);
        assert_cube_close(&near_cube[0..3], &[1.0, 2.0, 3.0]);
    }
}

/// 按 Source `engine/gl_drawlights.cpp` 的 `ComputeLightRadius` 计算世界光有效半径。
pub fn compute_world_light_radius(light: &WorldLight, is_hdr: bool) -> f32 {
    if light.radius >= 1.0 {
        return light.radius;
    }
    let min_light = if is_hdr {
        LIGHT_MIN_LIGHT_VALUE * 0.5
    } else {
        LIGHT_MIN_LIGHT_VALUE
    };
    let intensity = (light.intensity[0] * light.intensity[0]
        + light.intensity[1] * light.intensity[1]
        + light.intensity[2] * light.intensity[2])
        .sqrt();
    if light.quadratic_attn == 0.0 {
        if light.linear_attn == 0.0 {
            CONSTANT_ATTN_FALLBACK_RADIUS
        } else {
            ((intensity / min_light - light.constant_attn) / light.linear_attn).max(0.0)
        }
    } else {
        let a = light.quadratic_attn;
        let b = light.linear_attn;
        let c = light.constant_attn - intensity / min_light;
        let discrim = b * b - 4.0 * a * c;
        if discrim < 0.0 {
            CONSTANT_ATTN_FALLBACK_RADIUS
        } else {
            ((-b + discrim.sqrt()) / (2.0 * a)).max(0.0)
        }
    }
}

/// 对齐 Source `engine/modelloader.cpp` 的 `Mod_LoadWorldlights` 归一化衰减与半径。
fn normalize_world_lights(lights: &mut [WorldLight], is_hdr: bool) {
    for light in lights.iter_mut() {
        if light.kind == WORLD_LIGHT_SPOTLIGHT {
            if light.constant_attn == 0.0 && light.linear_attn == 0.0 && light.quadratic_attn == 0.0 {
                light.quadratic_attn = 1.0;
            }
            if light.exponent == 0.0 {
                light.exponent = 1.0;
            }
        } else if light.kind == WORLD_LIGHT_POINT
            && light.constant_attn == 0.0
            && light.linear_attn == 0.0
            && light.quadratic_attn == 0.0
        {
            light.quadratic_attn = 1.0;
        }
        if light.radius < 1.0 {
            light.radius = compute_world_light_radius(light, is_hdr);
        }
    }
}

/// 解 Source 封装的 LZMA 块：头部 12 B（4 B 魔数 `LZMA` + 4 B 解压后长度 + 4 B 压缩流长度）
/// 之后才是 LZMA 流本身。
///
/// `expected_length` 是调用方声明的解压后长度（`BspFile::get_lump` 传目录项 `ident`，
/// `data/game.rs` 传 game lump 的 `length`）。失败条件：头部魔数不符 → `LumpDecompressError`；
/// `data` 短于 `lzma_size + 12` → `UnexpectedCompressedLumpSize`；解压结果长度不等于
/// `expected_length` → `UnexpectedUncompressedLumpSize`——最后这条是权威判据，前面的容量预留只是提示。
///
/// 解压选项固定为：`unpacked_size` 取头部声明的长度、`allow_incomplete = false`（流被截断即失败）、
/// 不限内存。输出缓冲预留 `min(expected_length + 8, 8 MiB)`：`+8` 对应 `data/game.rs` 解压后追加的
/// 8 字节填充，8 MiB 上限用于挡住坏头声明的超大长度。
fn lzma_decompress_with_header(data: &[u8], expected_length: usize) -> Result<Vec<u8>, BspError> {
    // 预留量见上方说明；最终长度由函数末尾的 output.len() 判定
    let mut output: Vec<u8> = Vec::with_capacity(min(expected_length + 8, 8 * 1024 * 1024));
    let mut cursor = Cursor::new(data);
    if b"LZMA" != &<[u8; 4]>::read(&mut cursor)? {
        return Err(BspError::LumpDecompressError(
            lzma_rs::error::Error::LzmaError("Invalid lzma header".into()),
        ));
    }
    let actual_size: u32 = cursor.read_le()?;
    let lzma_size: u32 = cursor.read_le()?;
    if data.len() < lzma_size as usize + 12 {
        return Err(BspError::UnexpectedCompressedLumpSize {
            got: data.len() as u32,
            expected: lzma_size,
        });
    }
    lzma_rs::lzma_decompress_with_options(
        &mut cursor,
        &mut output,
        &Options {
            unpacked_size: UnpackedSize::UseProvided(Some(actual_size as u64)),
            allow_incomplete: false,
            memlimit: None,
        },
    )
    .map_err(BspError::LumpDecompressError)?;
    if output.len() != expected_length {
        return Err(BspError::UnexpectedUncompressedLumpSize {
            got: output.len() as u32,
            expected: expected_length as u32,
        });
    }
    Ok(output)
}
