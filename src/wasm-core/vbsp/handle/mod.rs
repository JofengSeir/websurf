//! BSP 记录的只读句柄（`Handle`）：把"某条记录"与"它所属的 `Bsp`"打包成一个可解引用的值。
//!
//! 上游：`vbsp/mod.rs` 的 `Bsp` 造句柄——单条用 `leaf` / `plane` / `face` / `node` / `displacement`，
//! 批量用 `models()` / `textures()` / `static_props()`。
//! 下游：`bsp_to_gltf_core/convert.rs`（模型 → GLB 图元：`model.faces()` → `is_visible()` /
//! `vertex_positions()`，纹理坐标走 `TextureInfo::uv`）、`mosaic/manifest.rs`（面 → 纹理名清单）、
//! 三工程 `crates/wasm` 的静态道具导出（`static_props()` 的 `model()` / `origin` / `angles()` / `skin`）。
//!
//! 职责：把"记录 → 其它表"的取值规则集中在一处：① 下标解引用（`Face::texture_info` → `textures_info`、
//! `Node::plane_index` → `planes`、`TextureData::name_string_table_id` → 纹理名字节）；
//! ② 表区间迭代（`Model::faces` 按 `first_face` / `face_count` 切 `faces`，`Leaf::faces` 按
//! `first_leaf_face` / `leaf_face_count` 切 `leaf_faces`）；③ displacement 面的细分与三角化；
//! ④ 纹理 UV 求值。
//!
//! 关键不变量与坑：
//! - 句柄同时持 `&Bsp` 与 `&T`，两者**共用同一个生命周期参数**：`Handle::new(bsp: &'a Bsp, data: &'a T)`。
//!   因此句柄存活期间 `Bsp` 整体处于不可变借用，拿不到 `&mut Bsp`；`data` 也一定活在 `Bsp` 内。
//! - 读表方式不统一，失败行为因此分三类：`TextureInfo::texture_data`、`Face::texture`、
//!   `Face::normal`、`StaticPropLump::model` 是**直接下标**（越界 panic）；
//!   `Face::vertices` / `vertex_indexes` 是 `get(..).unwrap()`（同样 panic）；
//!   `Leaf::faces`、`DisplacementInfo` 的邻居与顶点则用 `filter_map` / `flat_map` **静默丢弃**越界项，
//!   于是迭代出的条数可以少于记录里声明的条数。
//! - 表区间切片（`Model::faces`、`Leaf::faces`）不做长度检查，越界即 panic。`Bsp::validate` 覆盖
//!   face→texture_info、texture_info→texture_data、node→plane、node→leaf、edge→vertex、
//!   static prop→模型名，但**不覆盖** model→faces、leaf→leaf_faces、face→plane。
//! - `DisplacementInfo::corner_positions` 要求对应面恰好 4 个顶点（`ArrayVec<_, 4>` + `try_into`）；
//!   细分顶点数是 `(2^power + 1)^2`，`triangulated_displaced_vertices` 按引擎扇形细分
//!   （`TesselateDisplacement`）直接下标取点，顶点缺失即 panic 而不是少出三角形。
//! - `Leaf::visible_set` 走 `VisData::visible_clusters`，那里对 `pvs_offsets`、`data` 与结果位图
//!   都是直接下标：调用方须保证 `cluster < pvs_offsets.len()`，且所有 leaf 的
//!   `cluster < VisData::cluster_count`。
//!
//! 边界：只读访问。不改 `Bsp`、不缓存、不做校验（校验在 `Bsp::read` 收尾的 `validate`），
//! 也不解析 lump 字节（那是 `reader.rs` 与 `data/**` 的职责）。
//!
//! 测试归属：本文件内联 1 个 `#[test]`，覆盖 disp info 的贴图坐标到单位方形 UV 的映射。

// 本模块与 `vbsp/mod.rs` 一样保留完整解析面，其中一部分项没有被三个工程取用。
#![allow(dead_code)]

use crate::vbsp::data::*;
use crate::vbsp::Bsp;
enum Either<L, R> {
    Left(L),
    Right(R),
}

impl<L, R> Iterator for Either<L, R>
where
    L: Iterator,
    R: Iterator<Item = L::Item>,
{
    type Item = L::Item;
    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Either::Left(l) => l.next(),
            Either::Right(r) => r.next(),
        }
    }
    #[inline]
    fn size_hint(&self) -> (usize, Option<usize>) {
        match self {
            Either::Left(l) => l.size_hint(),
            Either::Right(r) => r.size_hint(),
        }
    }
}
use ahash::RandomState;
use std::fmt::{Debug, Formatter};
use std::hash::BuildHasher;
use std::hash::{Hash, Hasher};
use std::ops::Deref;

/// 一条 BSP 记录 + 它所属的 `Bsp`，成对打包的只读句柄。
///
/// 为什么必须带 `bsp`：记录里存的是**别的表的绝对下标**（`Face::texture_info`、`Node::plane_index`、
/// `TextureData::name_string_table_id`、`SurfaceEdge::edge` 等），只有拿到 `Bsp` 才能把下标解成数据。
///
/// 生命周期：`bsp` 与 `data` 共用同一个 `'a`（见 `Handle::new`），所以 `data` 一定是 `bsp` 内部的
/// 一条记录，句柄不会比 `Bsp` 活得久。`Deref` 到 `T`，字段可以像普通引用一样读。
pub struct Handle<'a, T> {
    bsp: &'a Bsp,
    data: &'a T,
}

/// `Debug` 只打印 `data`，`bsp` 由 `finish_non_exhaustive` 略去（否则会打印整棵树）。
impl<T: Debug> Debug for Handle<'_, T> {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Handle")
            .field("data", self.data)
            .finish_non_exhaustive()
    }
}

/// 克隆的是两个引用，所以 `T` 不需要实现 `Clone`。
impl<T> Clone for Handle<'_, T> {
    fn clone(&self) -> Self {
        Handle { ..*self }
    }
}

/// 取出内部记录引用，生命周期取 `'a` 而不是 `&self`：句柄本身被丢弃后该引用仍然有效。
impl<'a, T> AsRef<T> for Handle<'a, T> {
    fn as_ref(&self) -> &'a T {
        self.data
    }
}

/// 解引用到记录本体：字段读取与记录类型上的方法都由此生效。
impl<T> Deref for Handle<'_, T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        self.data
    }
}

impl<'a, T> Handle<'a, T> {
    /// 把一条记录与它所属的 `Bsp` 打包。
    ///
    /// `bsp` 必须是 `data` 所在的那个 `Bsp`：本函数不校验这一点，两个参数同生命周期也只是
    /// 编译期约束。传错会让此后所有下标解引用都指向错误的表。
    pub fn new(bsp: &'a Bsp, data: &'a T) -> Self {
        Handle { bsp, data }
    }
}

impl<'a> Handle<'a, Model> {
    /// 组成该模型的面：按 `first_face..first_face + face_count` 切 `Bsp::faces`（`FACES`(7)）。
    ///
    /// 切片不做长度检查，区间越界即 panic，而 `Bsp::validate` **不覆盖** `models` 的区间——
    /// 调用方要自行确认该区间落在面表内。这里也**不**按 `FACES_HDR` 切换：HDR 面表由
    /// `bsp_to_gltf_core/lightmap.rs` 的 `lightmap_faces` 单独选。
    pub fn faces(&self) -> impl Iterator<Item = Handle<'a, Face>> {
        let start = self.first_face as usize;
        let end = start + self.face_count as usize;
        let bsp = self.bsp;

        bsp.faces[start..end]
            .iter()
            .map(move |face| Handle::new(bsp, face))
    }

    /// 纹理迭代器，语义是"全地图纹理"而不是"该模型用到的纹理"：直接转调 `Bsp::textures()`，与 `self` 无关。
    pub fn textures(&self) -> impl Iterator<Item = Handle<'_, TextureInfo>> {
        self.bsp.textures()
    }
}

impl Handle<'_, Node> {
    /// 分割该节点的平面（`Node::plane_index` → `Bsp::planes`）；下标越界返回 `None`。
    pub fn plane(&self) -> Option<Handle<'_, Plane>> {
        self.bsp.plane(self.plane_index as _)
    }
}

impl<'a> Handle<'a, Leaf> {
    /// 该 leaf 可见的其它 leaf；`cluster < 0`（不参与 PVS 的 leaf）返回 `None`。
    ///
    /// 结果**含自身**（`leaf.cluster == cluster` 恒判可见），并且只对 `cluster > 0` 的候选查 PVS
    /// 位图，其余一律判不可见。
    ///
    /// 越界风险集中在 `VisData::visible_clusters`：它按 `pvs_offsets[cluster]` 取行、
    /// 按 `data[offset..]` 取压缩缓冲、结果位图又按 `leaf.cluster` 索引，三处都没有长度检查。
    /// 所以调用方须保证 `cluster` 落在 `pvs_offsets` 内，且所有 leaf 的 `cluster` 小于
    /// `VisData::cluster_count`。
    pub fn visible_set(&self) -> Option<impl Iterator<Item = Handle<'a, Leaf>>> {
        let cluster = self.cluster;
        let bsp = self.bsp;

        if cluster < 0 {
            None
        } else {
            let visible_clusters = bsp.vis_data.visible_clusters(cluster);
            Some(
                bsp.leaves
                    .iter()
                    .filter(move |leaf| {
                        if leaf.cluster == cluster {
                            true
                        } else if leaf.cluster > 0 {
                            visible_clusters[leaf.cluster as u64]
                        } else {
                            false
                        }
                    })
                    .map(move |leaf| Handle { bsp, data: leaf }),
            )
        }
    }

    /// 该 leaf 引用的面：按 `first_leaf_face..first_leaf_face + leaf_face_count` 切 `Bsp::leaf_faces`。
    ///
    /// 两处失败行为不同：切片越界 panic；切出来的 `LeafFace::face` 越界则被 `filter_map` 丢掉，
    /// 所以迭代出的面数可以少于 `leaf_face_count`。这两个区间都不在 `Bsp::validate` 的覆盖范围内。
    pub fn faces(&self) -> impl Iterator<Item = Handle<'a, Face>> {
        let start = self.first_leaf_face as usize;
        let end = start + self.leaf_face_count as usize;
        let bsp = self.bsp;
        bsp.leaf_faces[start..end]
            .iter()
            .filter_map(move |leaf_face| bsp.face(leaf_face.face as usize))
    }
}

impl<'a> Handle<'a, TextureInfo> {
    /// 该 texture_info 指向的纹理元数据（`texture_data_index` → `Bsp::textures_data`）。
    ///
    /// 直接下标，越界 panic；`Bsp::validate` 已覆盖 texture_info→texture_data 这一条。
    pub fn texture_data(&self) -> Handle<'a, TextureData> {
        Handle::new(
            self.bsp,
            &self.bsp.textures_data[self.data.texture_data_index as usize],
        )
    }

    /// 纹理名，转调 `Handle<TextureData>::name`（从字符串表里取 `\0` 前的一段）。
    pub fn name(&self) -> &'a str {
        self.texture_data().name()
    }

    /// 该纹理确定的 3 字节调试色（同名恒定，见 `Handle<TextureData>::debug_color`）。
    pub fn debug_color(&self) -> [u8; 3] {
        self.texture_data().debug_color()
    }

    /// 水平 UV：`(u[0..3] · pos + u[3]) / 宽`，一次线性变换，不做 clamp。
    ///
    /// 分母取 `textures_data` 的 `width`（不是 `view_width`）；该值为 0 时结果是 `inf` / `NaN`，
    /// 本方法不做除零保护。
    pub fn u(&self, pos: Vector) -> f32 {
        (self.texture_transforms_u[0] * pos.x
            + self.texture_transforms_u[1] * pos.y
            + self.texture_transforms_u[2] * pos.z
            + self.texture_transforms_u[3])
            / self.texture_data().width as f32
    }

    /// 垂直 UV：与 `u` 同式，改用 `texture_transforms_v` 与 `textures_data` 的 `height`。
    pub fn v(&self, pos: Vector) -> f32 {
        (self.texture_transforms_v[0] * pos.x
            + self.texture_transforms_v[1] * pos.y
            + self.texture_transforms_v[2] * pos.z
            + self.texture_transforms_v[3])
            / self.texture_data().height as f32
    }

    /// `[u(pos), v(pos)]`；两次变换各自查一次 `texture_data()`（没有缓存）。
    pub fn uv(&self, pos: Vector) -> [f32; 2] {
        [self.u(pos), self.v(pos)]
    }
}

impl<'a> Handle<'a, TextureData> {
    /// 纹理名：`name_string_table_id` 是 `texture_string_data` 里的**字节**偏移，从该处切到
    /// 下一个 `\0`；找不到 `\0` 就取到末尾。
    ///
    /// 取偏移表用的是直接下标，切字符串用的是按字节切片，两者越界都会 panic；偏移落在多字节字符
    /// 中间同样 panic。`Bsp::validate` 只保证该偏移小于 `texture_string_data` 的**字节长度**。
    pub fn name(&self) -> &'a str {
        let start = self.bsp.texture_string_tables[self.name_string_table_id as usize] as usize;
        let part = &self.bsp.texture_string_data[start..];
        if let Some((s, _)) = part.split_once('\0') {
            s
        } else {
            part
        }
    }

    /// 该纹理名哈希出的 3 字节调试色：用 `RandomState::with_seeds(0, 0, 0, 0)` 建哈希器，
    /// 取 64 位哈希**大端**前 3 字节。
    ///
    /// 种子写死，所以同一个名字在本仓任何进程、任何平台上都得到同一颜色（不是随机色）。
    pub fn debug_color(&self) -> [u8; 3] {
        let mut name_hasher = RandomState::with_seeds(0, 0, 0, 0).build_hasher();
        self.name().hash(&mut name_hasher);
        let name_hash = name_hasher.finish().to_be_bytes();
        [name_hash[0], name_hash[1], name_hash[2]]
    }
}



impl<'a> Handle<'a, Face> {
    /// 该面的纹理信息（`texture_info` → `Bsp::textures_info`）；下标越界返回 `None`。
    pub fn texture(&self) -> Option<Handle<'a, TextureInfo>> {
        self.bsp
            .textures_info
            .get(self.texture_info as usize)
            .map(|texture_info| Handle {
                bsp: self.bsp,
                data: texture_info,
            })
    }

    /// 组成该面的顶点：`vertex_indexes()` 的每个下标查一次 `Bsp::vertices`，越界项被丢弃。
    pub fn vertices(&self) -> impl Iterator<Item = &'a Vertex> + 'a {
        let bsp = self.bsp;
        self.vertex_indexes()
            .filter_map(move |vert_index| bsp.vertices.get(vert_index as usize))
    }

    /// 组成该面的顶点下标（指向 `Bsp::vertices`），沿面的边走一圈。
    ///
    /// 三步查表，任何一步越界只跳过该边：`first_edge..first_edge + num_edges` 取 `surface_edges`、
    /// `SurfaceEdge::edge_index()`（取绝对值）取 `edges`、再按 `SurfaceEdge::direction()` 在边的
    /// `start_index` / `end_index` 之间二选一。
    ///
    /// 产出的是**逐边**的原始 `u16` 下标，未去重：一条边只贡献一个顶点，
    /// 所以相邻三角形共用的顶点会在结果里重复出现。
    pub fn vertex_indexes(&self) -> impl Iterator<Item = u16> + 'a {
        let bsp = self.bsp;
        // 先把遍历范围夹到实际表长：畸形 `first_edge`/`num_edges` 不会造成超长空转。
        let start = self.data.first_edge.max(0) as usize;
        let count = self.data.num_edges.max(0) as usize;
        let end = start.saturating_add(count).min(bsp.surface_edges.len());
        (start..end).filter_map(move |surface_edge| {
            let surface_edge = bsp.surface_edges.get(surface_edge as usize)?;
            let edge = bsp.edges.get(surface_edge.edge_index() as usize)?;
            Some(match surface_edge.direction() {
                EdgeDirection::FirstToLast => edge.start_index,
                EdgeDirection::LastToFirst => edge.end_index,
            })
        })
    }

    /// 该面第一条边的方向（`surface_edges[first_edge]`）；越界返回 `None`。
    pub fn edge_direction(&self) -> Option<EdgeDirection> {
        self.bsp
            .surface_edges
            .get(self.first_edge as usize)
            .map(|surface_edge| surface_edge.direction())
    }

    /// 该面是否应当渲染：纹理 `flags` 与 `SKY2D | SKY | TRIGGER | HINT | SKIP | NODRAW` 的交集为空。
    ///
    /// 判据取自 `TextureInfo::flags`；取不到 texture_info 时按不可见处理。
    pub fn is_visible(&self) -> bool {
        let Some(texture) = self.texture() else {
            return false;
        };
        !texture.flags.intersects(
            TextureFlags::SKY2D
                | TextureFlags::SKY
                | TextureFlags::TRIGGER
                | TextureFlags::HINT
                | TextureFlags::SKIP
                | TextureFlags::NODRAW,
        )
    }

    /// 三角扇剖分：取前两个顶点当基准，此后每读一个顶点就与"上一个"和"第一个"组成一个三角形。
    ///
    /// 只适用于顶点已按序排列的凸面。顶点不足 3 个时返回空迭代器（不 panic）。
    /// 产出三角形的顶点顺序是 `[c, b, a]`（与输入遍历顺序相反）。
    pub fn triangulate(&self) -> impl Iterator<Item = [Vector; 3]> + 'a {
        let mut vertices = self.vertices();

        let Some(a) = vertices.next() else {
            return Either::Left(std::iter::empty());
        };
        let Some(mut b) = vertices.next() else {
            return Either::Left(std::iter::empty());
        };

        Either::Right(vertices.map(move |c| {
            let points = [c.position, b.position, a.position];
            b = c;
            points
        }))
    }

    /// 该面挂的 displacement（`displacement_info` 为负时 `None`）。
    ///
    /// 走 `Bsp::displacement`，越界只是 `None`，不 panic。
    pub fn displacement(&self) -> Option<Handle<'a, DisplacementInfo>> {
        self.bsp.displacement(self.displacement_info as usize)
    }

    /// 面的顶点位置序列：有 displacement 时用细分后叠加位移的顶点，否则用三角剖分展平的顶点。
    ///
    /// 两条分支都**按三角形展平**（每个三角形 3 个点，共用顶点会重复出现），没有去重，
    /// 也不是"面的唯一顶点集合"——直接拿去当顶点数组会得到重复点。
    pub fn vertex_positions(&self) -> impl Iterator<Item = Vector> + 'a {
        self.displacement()
            .map(|displacement| displacement.triangulated_displaced_vertices())
            .map(Either::Left)
            .unwrap_or_else(|| Either::Right(self.triangulate().flatten()))
    }

    /// 与 `vertex_positions()` **逐项对齐**的贴图 UV 投影基准位置：
    /// 位移面取未位移的细分基准面位置（按起源 SDK `builddisp.cpp` 口径，主贴图 UV 由四角基准面
    /// 双线性插值决定，避免曲化位移面用位移后坐标投影产生拉伸与接缝错位）；普通面与 `vertex_positions()` 相同。
    pub fn vertex_uv_positions(&self) -> impl Iterator<Item = Vector> + 'a {
        self.displacement()
            .map(|displacement| displacement.triangulated_base_vertices())
            .map(Either::Left)
            .unwrap_or_else(|| Either::Right(self.triangulate().flatten()))
    }

    /// 与 `vertex_positions()` **逐项对齐**的 `WorldVertexTransition` 混合权重（0..1，越大越
    /// 偏向 `$basetexture2`）：位移面按细分网格取 `DisplacementVertex.alpha / 255`；其余面恒 0
    /// （brush 面的混合权重本仓无数据来源 ⇒ 只用第一贴图，与现状一致）。
    ///
    /// 与 `vertex_positions()` 同一套三角化顺序，故两者可安全逐项配对。
    pub fn vertex_blend_alphas(&self) -> impl Iterator<Item = f32> + 'a {
        match self.displacement() {
            Some(displacement) => Either::Left(displacement.triangulated_blend_alphas()),
            None => Either::Right(std::iter::repeat(0.0f32).take(self.vertex_positions().count())),
        }
    }

    /// 与 `vertex_positions()` **逐项对齐**的位移面细分网格 UV（`[0,1]`；非位移面恒 `None`）。
    ///
    /// 口径照起源 SDK 的 `builddisp.cpp`：位移面的 lightmap 采样块是 `(sizeU+1)×(sizeV+1)` 的
    /// **规则网格**，四个角的 luxel 坐标恒为 `(0.5,0.5)`、`(0.5,V+0.5)`、`(U+0.5,V+0.5)`、
    /// `(U+0.5,0.5)`（`CCoreDispSurface::CalcLuxelCoords`），网格点由
    /// `CCoreDispInfo::CalcDispSurfCoords` 在四角之间**双线性插值**得到。把该坐标按「面矩形内缩
    /// 半像素」归一化后，这串坐标正好退化成**单位方格**：`u = j/steps`（`j` 沿角 0→3 的边）、
    /// `v = i/steps`（`i` 沿角 0→1 的边），其中 `steps = 2^power`、`i`/`j` 即 `subdivided_face`
    /// 的 x/y。
    ///
    /// 为什么不能用投影：位移顶点的世界位置已被法线方向推走，投到 lightmap 轴上会漂出本面的
    /// 矩形（如 `surf_boreas` 68.9% 的 lightmapped 图元越界、最远 49 个纹素）⇒ 采到相邻面的
    /// 光照贴图，或（落在图集空白处时）采到纯黑。消费点是
    /// `bsp_to_gltf_core/convert.rs` 的 `push_bsp_face_bsp`。
    pub fn vertex_grid_uv(&self) -> impl Iterator<Item = Option<(f32, f32)>> + 'a {
        match self.displacement() {
            None => Either::Right(std::iter::repeat(None).take(self.vertex_positions().count())),
            Some(displacement) => {
                let steps = 2usize.pow(displacement.power.max(0) as u32);
                // 与 `triangulated_displaced_vertices()` 同一条细分序列（引擎扇形细分）
                let out: Vec<Option<(f32, f32)>> = displacement
                    .tessellated_grid()
                    .into_iter()
                    .map(|(gx, gy)| Some(disp_grid_uv(gx, gy, steps)))
                    .collect();
                Either::Left(out.into_iter())
            }
        }
    }

    /// 面的平面法线（`plane_num` → `Bsp::planes`）；下标越界返回 `None`。
    pub fn normal(&self) -> Option<Vector> {
        self.bsp
            .plane(self.plane_num as usize)
            .map(|plane| plane.normal)
    }
}


impl<'a> Handle<'a, DisplacementInfo> {
    /// 四条边上的子邻居：`edge_neighbours` 是 `[DisplacementNeighbour; 4]`，每条边最多 2 个，
    /// 空槽由 `DisplacementNeighbour::iter` 滤掉。产出的是子邻居本身，不是它指向的 displacement。
    pub fn edge_neighbours(&self) -> impl Iterator<Item = Handle<'a, DisplacementSubNeighbour>> {
        self.data
            .edge_neighbours
            .iter()
            .flat_map(|edge| edge.iter())
            .map(|sub| Handle::new(self.bsp, sub))
    }

    /// 四个角的邻居 displacement；`neighbour_index` 越界的项被 `filter_map` 丢弃，
    /// 因此条数可以少于记录里声明的角邻居数。
    pub fn corner_neighbours(&self) -> impl Iterator<Item = Handle<'a, DisplacementInfo>> {
        self.data
            .corner_neighbours
            .iter()
            .flat_map(|corner| corner.neighbours())
            .filter_map(|id| self.bsp.displacement(id as usize))
    }

    /// 该 displacement 引用的位移顶点：区间是
    /// `displacement_vertex_start..displacement_vertex_start + vertex_count()`，越界项被丢弃。
    ///
    /// `vertex_count()` = `(2^power + 1)^2`，与 `subdivided_face` 的点数一致——两侧靠这个等式对齐。
    pub fn displacement_vertices(&self) -> impl Iterator<Item = Handle<'a, DisplacementVertex>> {
        (self.displacement_vertex_start..(self.displacement_vertex_start + self.vertex_count()))
            .flat_map(|i| self.bsp.displacement_vertex(i as usize))
    }

    /// 该 displacement 挂在哪个面上（`map_face`）；越界返回 `None`。
    pub fn face(&self) -> Option<Handle<'a, Face>> {
        self.bsp.face(self.map_face as usize)
    }

    /// 四个角点的位置：先取该面的 4 个顶点，再旋转数组，使第 0 个是离 `start_position` 最近的那个。
    ///
    /// 面不存在或顶点数不是正好 4 个时返回 `None`（不 panic）。
    ///
    /// 选点按 `point - start_position` 这个**向量**的 `PartialOrd`（即 `length_squared()`）取最小，
    /// 与原实现一致；`total_cmp` 只用于让 NaN 也有确定顺序。
    fn corner_positions(&self) -> Option<[Vector; 4]> {
        let face = self.face()?;
        let vertices: Vec<_> = face.vertices().take(4).collect();
        if vertices.len() != 4 {
            return None;
        }
        let mut corner_positions: [Vector; 4] = [
            vertices[0].position,
            vertices[1].position,
            vertices[2].position,
            vertices[3].position,
        ];

        // `Vector` 的 `PartialOrd` 按 `length_squared()` 比较（见 data::Vector），必须保持一致
        let start_index = corner_positions
            .iter()
            .copied()
            .map(|point| point - self.start_position)
            .enumerate()
            .min_by(|(_a, a_pos), (_b, b_pos)| a_pos.length_squared().total_cmp(&b_pos.length_squared()))?
            .0;

        corner_positions.rotate_left(start_index);
        Some(corner_positions)
    }

    /// 细分后的基准网格：`steps = 2^power + 1`，按 `x` 外层、`y` 内层产出 `steps × steps` 个点。
    ///
    /// 两条对边（角 0→1、角 3→2）先按 `step_scale = 1/(steps - 1)` 等分，再把同一 `x` 上的两点之间
    /// 等分取 `y`，得到双线性插值点（不含位移量）。`power` 每加 1，点数按平方增长。
    fn subdivided_face(&self) -> impl Iterator<Item = Vector> + 'a {
        let steps = 2usize.pow(self.power as u32) + 1;
        let Some(corner_positions) = self.corner_positions() else {
            return Either::Left(std::iter::empty());
        };

        let step_scale = 1.0 / (steps as f32 - 1.0);
        let edge_intervals = [
            (corner_positions[1] - corner_positions[0]) * step_scale,
            (corner_positions[2] - corner_positions[3]) * step_scale,
        ];

        Either::Right(
            (0..steps)
                .flat_map(move |x| (0..steps).map(move |y| (x, y)))
                .map(move |(x, y)| {
                    let edge_positions = [
                        corner_positions[0] + edge_intervals[0] * x as f32,
                        corner_positions[3] + edge_intervals[1] * x as f32,
                    ];
                    let segment_interval = (edge_positions[1] - edge_positions[0]) * step_scale;
                    edge_positions[0] + (segment_interval * y as f32)
                }),
        )
    }

    /// 基准网格点 + 对应位移量：`zip(displacement_vertices(), subdivided_face())`。
    ///
    /// 两边长度不一致时以**短的一边**为准（`zip` 截断），不报错——位移顶点缺失会让结果静默变少。
    pub fn displaced_vertices(&self) -> impl Iterator<Item = Vector> + 'a {
        self.displacement_vertices()
            .zip(self.subdivided_face())
            .map(move |(displacement, base_pos)| base_pos + displacement.displacement())
    }

    /// 引擎的细分三角形序列：每项是网格坐标 `(gx, gy)`，每个三角形 3 个、共用顶点重复出现。
    ///
    /// 按起源 `TesselateDisplacement`（`public/disp_tesselate.h`）复现：四叉树自根向下，每个节点用
    /// `g_TesselateWinding` 的 8 个环绕点绕节点中心成扇（8 个三角形/扇）；环绕点里 4 个对角点是
    /// 子节点中心，按 `allowed_vertices` 判活——活的才递归，死的当普通点、扇在此断开。
    /// 所有环绕点同样受掩码约束（相邻位移 power 不同时，引擎据此粗化细边）。
    ///
    /// 网格下标口径：`flat = gx * side + gy`（与 `subdivided_face` 的展平顺序一致）。
    fn tessellated_grid(&self) -> Vec<(usize, usize)> {
        let power = self.power.max(0) as usize;
        if power == 0 {
            // 2×2 网格（1 格）：无子节点，直接给该格的两个三角形
            return vec![(0, 0), (1, 0), (0, 1), (1, 0), (1, 1), (0, 1)];
        }
        let side = 2usize.pow(power as u32) + 1;
        let mut out = Vec::with_capacity((side - 1) * (side - 1) * 6);
        let mid = (side - 1) / 2;
        self.tessellate_node(mid, mid, 0, power, side, &mut out);
        out
    }

    /// 一个节点（中心 `(cx, cy)`、层级 `level`）的扇形细分：先递归活着的子节点，再给本节点成扇。
    fn tessellate_node(
        &self,
        cx: usize,
        cy: usize,
        level: usize,
        power: usize,
        side: usize,
        out: &mut Vec<(usize, usize)>,
    ) {
        let vert_inc = 1usize << (power - level - 1);
        let leaf = level + 1 >= power;
        let mut child_active = [false; 4];
        if !leaf {
            let half = vert_inc / 2;
            for (i, (sx, sy)) in [(-1isize, -1isize), (1, -1), (-1, 1), (1, 1)].iter().enumerate() {
                let nx = (cx as isize + sx * half as isize) as usize;
                let ny = (cy as isize + sy * half as isize) as usize;
                child_active[i] = self.vertex_allowed(nx * side + ny);
                if child_active[i] {
                    self.tessellate_node(nx, ny, level + 1, power, side, out);
                }
            }
        }
        // `g_TesselateWinding` 的 8 个环绕点（末项是首项重复，用来收口）
        const RING: [(isize, isize); 9] = [
            (1, -1), (0, -1), (-1, -1), (-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1),
        ];
        let mut prev: Option<(usize, usize)> = None;
        for (dx, dy) in RING {
            let gx = (cx as isize + dx * vert_inc as isize) as usize;
            let gy = (cy as isize + dy * vert_inc as isize) as usize;
            if dx != 0 && dy != 0 && !leaf {
                let idx = match (dx > 0, dy > 0) {
                    (false, false) => 0,
                    (true, false) => 1,
                    (false, true) => 2,
                    (true, true) => 3,
                };
                if child_active[idx] {
                    prev = None;
                    continue;
                }
            }
            if !self.vertex_allowed(gx * side + gy) {
                continue;
            }
            if let Some(p) = prev {
                out.push(p);
                out.push((gx, gy));
                out.push((cx, cy));
            }
            prev = Some((gx, gy));
        }
    }

    /// `allowed_vertices`（10 个 u32 = 320 位）第 `flat` 位是否为 1；越界按不允许处理。
    fn vertex_allowed(&self, flat: usize) -> bool {
        let word = flat >> 5;
        word < self.allowed_vertices.len() && (self.allowed_vertices[word] >> (flat & 31)) & 1 == 1
    }

    /// 与 `vertex_positions()` 逐项对齐的细分三角形顶点位置序列。
    pub fn triangulated_displaced_vertices(&self) -> impl Iterator<Item = Vector> + 'a {
        let vertices: Vec<_> = self.displaced_vertices().collect();
        let side = 2usize.pow(self.power.max(0) as u32) + 1;
        self.tessellated_grid()
            .into_iter()
            .filter_map(move |(gx, gy)| vertices.get(gx * side + gy).copied())
    }

    /// 与 `triangulated_displaced_vertices()` **同序**的未位移基准网格顶点位置序列，
    /// 供主贴图 UV 投影使用（与 Source `builddisp.cpp` 四角双线性 UV 一致）。
    pub fn triangulated_base_vertices(&self) -> impl Iterator<Item = Vector> + 'a {
        let vertices: Vec<_> = self.subdivided_face().collect();
        let side = 2usize.pow(self.power.max(0) as u32) + 1;
        self.tessellated_grid()
            .into_iter()
            .filter_map(move |(gx, gy)| vertices.get(gx * side + gy).copied())
    }

    /// 与 `triangulated_displaced_vertices()` **同序**的混合权重：网格顶点的
    /// `DisplacementVertex.alpha` 归一化（源数据是 0..255 的字节量级），按同一序列展平。
    pub fn triangulated_blend_alphas(&self) -> impl Iterator<Item = f32> + 'a {
        let alphas: Vec<f32> = self.displacement_vertices().map(|d| d.alpha / 255.0).collect();
        let side = 2usize.pow(self.power.max(0) as u32) + 1;
        self.tessellated_grid()
            .into_iter()
            .filter_map(move |(gx, gy)| alphas.get(gx * side + gy).copied())
    }
}


impl<'a> Handle<'a, DisplacementSubNeighbour> {
    /// 该子邻居指向的 displacement（`neighbour_index`）；越界返回 `None`。
    pub fn displacement(&self) -> Option<Handle<'a, DisplacementInfo>> {
        self.bsp.displacement(self.data.neighbour_index as usize)
    }
}


/// 位移面细分网格坐标 `(i, j)` → 该面的**单位方格** lightmap UV `(u, v)`（见
/// `Handle::<Face>::vertex_grid_uv` 的口径）。
///
/// `i` 沿角 0→1 的边、对应图集 **V**；`j` 沿角 0→3 的边、对应图集 **U**；`steps = 2^power`
/// 是网格的格数（`steps + 1` 个点）。抽成纯函数只为让「角点落到 0/1」这条约定可被单测钉住。
fn disp_grid_uv(i: usize, j: usize, steps: usize) -> (f32, f32) {
    let oo = 1.0f32 / steps.max(1) as f32;
    (j as f32 * oo, i as f32 * oo)
}


impl<'a> Handle<'a, StaticPropLump> {
    /// 该道具的模型路径：`prop_type` 是 `static_props.dict.name` 的下标（直接下标，越界 panic）。
    ///
    /// `Bsp::validate` 已覆盖 static prop→模型名这条关系。同一个类型还有另一个 impl 块
    /// （`data/mod.rs` 的 `as_prop_placement`），不在本文件里。
    pub fn model(&self) -> &'a str {
        self.bsp.static_props.dict.name[self.prop_type as usize].as_str()
    }
}

#[cfg(test)]
mod tests {
    use super::disp_grid_uv;

    /// 位移网格的四个角必须落到单位方格的四个角：`i=0/j=0 → (0,0)`（`u=j/2^power`、`v=i/2^power`）。
    /// `i` 与 `j` 不可互换——`i` 走角 0→1（图集 V）、`j` 走角 0→3（图集 U）。
    #[test]
    fn disp_grid_uv_maps_corners_to_unit_square() {
        assert_eq!(disp_grid_uv(0, 0, 8), (0.0, 0.0));
        assert_eq!(disp_grid_uv(8, 0, 8), (0.0, 1.0));
        assert_eq!(disp_grid_uv(0, 8, 8), (1.0, 0.0));
        assert_eq!(disp_grid_uv(8, 8, 8), (1.0, 1.0));
        assert_eq!(disp_grid_uv(4, 4, 8), (0.5, 0.5));
        assert_eq!(disp_grid_uv(2, 6, 8), (0.75, 0.25));
        // 与 power 无关地铺满单位方格
        assert_eq!(disp_grid_uv(1, 1, 1), (1.0, 1.0));
        assert_eq!(disp_grid_uv(0, 0, 1), (0.0, 0.0));
    }
}