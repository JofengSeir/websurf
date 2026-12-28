//! CS:S / CS:GO 旧记录布局到统一解析结构的转换。
//!
//! 旧方言的记录宽度与 `data` 中字段加宽后的 Rust 结构不同，因此必须用独立线框结构读取，
//! 不能直接靠 `size_of::<Node>()` 等类型尺寸切段。

use crate::vbsp::data::{
    BrushSide, DisplacementCornerNeighbour, DisplacementInfo, DisplacementNeighbour, Edge, Face,
    Leaf, LeafAmbientIndex, LeafBrush, LeafFace, Node, Vector,
};
use crate::vbsp::reader::LumpReader;
use crate::vbsp::BspResult;
use binrw::io::Cursor;
use binrw::{BinRead, BinReaderExt};
use std::borrow::Cow;
use std::io::Read;

type Lump<'a> = LumpReader<Cursor<Cow<'a, [u8]>>>;

#[derive(Debug, BinRead)]
struct Node32 {
    plane_index: i32,
    children: [i32; 2],
    mins: [i16; 3],
    maxs: [i16; 3],
    first_face: u16,
    face_count: u16,
    area: i16,
    padding: i16,
}

impl From<Node32> for Node {
    fn from(v: Node32) -> Self {
        Node {
            plane_index: v.plane_index,
            children: v.children,
            mins: v.mins.map(f32::from),
            maxs: v.maxs.map(f32::from),
            first_face: v.first_face as u32,
            face_count: v.face_count as u32,
            area: v.area,
            padding: v.padding,
        }
    }
}

pub(crate) fn read_nodes(r: &mut Lump) -> BspResult<Vec<Node>> {
    Ok(r.read_vec(|r| r.read::<Node32>())?.into_iter().map(Node::from).collect())
}

#[derive(Debug, BinRead)]
struct Leaf32 {
    contents: i32,
    cluster: i16,
    area_and_flags: i16,
    mins: [i16; 3],
    maxs: [i16; 3],
    first_leaf_face: u16,
    leaf_face_count: u16,
    first_leaf_brush: u16,
    leaf_brush_count: u16,
    leaf_watter_data_id: i16,
    padding: u16,
}

impl From<Leaf32> for Leaf {
    fn from(v: Leaf32) -> Self {
        let area_flags = v.area_and_flags as u16;
        Leaf {
            contents: v.contents,
            cluster: v.cluster as i32,
            area: area_flags & 0x1ff,
            leaf_flags: (area_flags >> 9) & 0x7f,
            mins: v.mins.map(f32::from),
            maxs: v.maxs.map(f32::from),
            first_leaf_face: v.first_leaf_face as u32,
            leaf_face_count: v.leaf_face_count as u32,
            first_leaf_brush: v.first_leaf_brush as u32,
            leaf_brush_count: v.leaf_brush_count as u32,
            leaf_watter_data_id: v.leaf_watter_data_id as i32,
        }
    }
}

/// v19 的 56 B 树叶是 32 B Leaf + 24 B 内联 ambient，调用方按 `leaf_record_size` 选宽。
pub(crate) fn read_leaves<R: BinReaderExt + Read>(
    r: &mut LumpReader<R>,
    max_leaf_index: i32,
    bsp_version: u32,
) -> BspResult<Vec<Leaf>> {
    const LEAF_V1_SIZE: usize = 56;
    let record_size = super::leaf_record_size(bsp_version, r.length(), max_leaf_index);
    if record_size != LEAF_V1_SIZE {
        return Ok(r
            .read_vec(|r| r.read::<Leaf32>())?
            .into_iter()
            .map(Leaf::from)
            .collect());
    }
    let mut entries = Vec::with_capacity(r.length() / LEAF_V1_SIZE);
    for _ in 0..(r.length() / LEAF_V1_SIZE) {
        entries.push(Leaf::from(r.read::<Leaf32>()?));
        let _ambient: [u8; 24] = r.read()?;
    }
    Ok(entries)
}

#[derive(Debug, BinRead)]
struct Face56 {
    plane_num: u16,
    side: u8,
    on_node: u8,
    first_edge: i32,
    num_edges: i16,
    texture_info: i16,
    displacement_info: i16,
    surface_fog_volume_id: u16,
    styles: [u8; 4],
    light_offset: i32,
    area: f32,
    light_map_texture_min: [i32; 2],
    light_map_texture_size: [i32; 2],
    original_face: i32,
    primitive_count: u16,
    first_primitive_index: u16,
    smoothing_groups: u32,
}

impl From<Face56> for Face {
    fn from(v: Face56) -> Self {
        Face {
            plane_num: v.plane_num as u32,
            side: v.side,
            on_node: v.on_node,
            first_edge: v.first_edge,
            num_edges: v.num_edges as i32,
            texture_info: v.texture_info as i32,
            displacement_info: v.displacement_info as i32,
            surface_fog_volume_id: v.surface_fog_volume_id as u32,
            styles: v.styles,
            light_offset: v.light_offset,
            area: v.area,
            light_map_texture_min: v.light_map_texture_min,
            light_map_texture_size: v.light_map_texture_size,
            original_face: v.original_face,
            primitive_count: v.primitive_count as u32,
            first_primitive_index: v.first_primitive_index as u32,
            smoothing_groups: v.smoothing_groups,
        }
    }
}

pub(crate) fn read_faces(r: &mut Lump) -> BspResult<Vec<Face>> {
    Ok(r.read_vec(|r| r.read::<Face56>())?.into_iter().map(Face::from).collect())
}

#[derive(Debug, BinRead)]
struct Edge4 {
    start_index: u16,
    end_index: u16,
}

impl From<Edge4> for Edge {
    fn from(v: Edge4) -> Self {
        Self {
            start_index: v.start_index as u32,
            end_index: v.end_index as u32,
        }
    }
}

pub(crate) fn read_edges(r: &mut Lump) -> BspResult<Vec<Edge>> {
    Ok(r.read_vec(|r| r.read::<Edge4>())?.into_iter().map(Edge::from).collect())
}

#[derive(Debug, BinRead)]
struct LeafFace16 {
    face: u16,
}

impl From<LeafFace16> for LeafFace {
    fn from(v: LeafFace16) -> Self {
        Self { face: v.face as u32 }
    }
}

pub(crate) fn read_leaf_faces(r: &mut Lump) -> BspResult<Vec<LeafFace>> {
    Ok(r.read_vec(|r| r.read::<LeafFace16>())?
        .into_iter()
        .map(LeafFace::from)
        .collect())
}

#[derive(Debug, BinRead)]
struct LeafBrush16 {
    brush: u16,
}

impl From<LeafBrush16> for LeafBrush {
    fn from(v: LeafBrush16) -> Self {
        Self { brush: v.brush as u32 }
    }
}

pub(crate) fn read_leaf_brushes(r: &mut Lump) -> BspResult<Vec<LeafBrush>> {
    Ok(r.read_vec(|r| r.read::<LeafBrush16>())?
        .into_iter()
        .map(LeafBrush::from)
        .collect())
}

#[derive(Debug, BinRead)]
struct BrushSide8 {
    plane: u16,
    texture_info: i16,
    displacement_info: i16,
    // CS:GO 将最后两个字节拆成 bevel 和 thin，旧版 0/1 短整数的高字节为零。
    bevel: u8,
    thin: u8,
}

impl From<BrushSide8> for BrushSide {
    fn from(v: BrushSide8) -> Self {
        Self {
            plane: v.plane as u32,
            texture_info: v.texture_info as i32,
            displacement_info: v.displacement_info as i32,
            bevel: v.bevel,
            thin: v.thin,
            padding: 0,
        }
    }
}

pub(crate) fn read_brush_sides(r: &mut Lump) -> BspResult<Vec<BrushSide>> {
    Ok(r.read_vec(|r| r.read::<BrushSide8>())?
        .into_iter()
        .map(BrushSide::from)
        .collect())
}

/// v19/v20/v21 的 176 B `DISPINFO`：`map_face` 是 u16，后面固定 2 B 对齐填充。
/// 该填充不保证为 0，不能并进 u32 读取。
#[derive(Debug, BinRead)]
pub(crate) struct DisplacementInfoLegacy {
    start_position: Vector,
    displacement_vertex_start: i32,
    displacement_triangle_tag_start: i32,
    power: i32,
    minimum_tesselation: i32,
    smoothing_angle: f32,
    contents: i32,
    map_face: u16,
    padding: u16,
    lightmap_alpha_start: i32,
    lightmap_sample_position_start: i32,
    edge_neighbours: [DisplacementNeighbour; 4],
    corner_neighbours: [DisplacementCornerNeighbour; 4],
    allowed_vertices: [u32; 10],
}

impl From<DisplacementInfoLegacy> for DisplacementInfo {
    fn from(v: DisplacementInfoLegacy) -> Self {
        let _ = v.padding;
        DisplacementInfo {
            start_position: v.start_position,
            displacement_vertex_start: v.displacement_vertex_start,
            displacement_triangle_tag_start: v.displacement_triangle_tag_start,
            power: v.power,
            minimum_tesselation: v.minimum_tesselation,
            smoothing_angle: v.smoothing_angle,
            contents: v.contents,
            map_face: v.map_face as u32,
            lightmap_alpha_start: v.lightmap_alpha_start,
            lightmap_sample_position_start: v.lightmap_sample_position_start,
            edge_neighbours: v.edge_neighbours,
            corner_neighbours: v.corner_neighbours,
            allowed_vertices: v.allowed_vertices,
        }
    }
}

pub(crate) fn read_displacements(r: &mut Lump) -> BspResult<Vec<DisplacementInfo>> {
    Ok(r.read_vec(|r| r.read::<DisplacementInfoLegacy>())?
        .into_iter()
        .map(DisplacementInfo::from)
        .collect())
}

#[derive(Debug, BinRead)]
struct LeafAmbientIndex4 {
    ambient_sample_count: u16,
    first_ambient_sample: u16,
}

impl From<LeafAmbientIndex4> for LeafAmbientIndex {
    fn from(v: LeafAmbientIndex4) -> Self {
        Self {
            ambient_sample_count: v.ambient_sample_count as u32,
            first_ambient_sample: v.first_ambient_sample as u32,
        }
    }
}

pub(crate) fn read_leaf_ambient_indices(r: &mut Lump) -> BspResult<Vec<LeafAmbientIndex>> {
    Ok(r.read_vec(|r| r.read::<LeafAmbientIndex4>())?
        .into_iter()
        .map(LeafAmbientIndex::from)
        .collect())
}
