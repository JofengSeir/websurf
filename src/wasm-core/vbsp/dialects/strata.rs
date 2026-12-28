//! Strata Source（BSP v25）方言：更宽的节点/树叶/面记录与 `prps` v13 静态道具。
//!
//! 与 CS:S/CS:GO 的差异集中在记录宽度与字段类型；几何消费者仍消费 `data` 里的统一结构。

use super::DialectCapabilities;
use crate::vbsp::data::{
    Angles, DisplacementCornerNeighbour, DisplacementInfo, DisplacementNeighbour, Overlay,
    SolidType, StaticPropLump, StaticPropLumpFlags, Vector, WorldLight,
};
use crate::vbsp::reader::LumpReader;
use crate::vbsp::BspResult;
use binrw::io::Cursor;
use binrw::{BinRead, BinResult, Endian};
use std::borrow::Cow;
use std::io::{Read, Seek};

type Lump<'a> = LumpReader<Cursor<Cow<'a, [u8]>>>;

pub const fn capabilities() -> DialectCapabilities {
    DialectCapabilities {
        supports_static_prop_scale: true,
        supports_prop_diffuse_modulation: true,
        supports_v1_inline_leaf_ambient: false,
    }
}

pub fn is_extra_non_solid(_classname: &str) -> bool {
    false
}

/// v25 的 `DISPINFO` 为 232 B：`map_face` 是 u32，邻接块扩到 144 B（本仓不解释该块）。
#[derive(Debug, BinRead)]
struct DisplacementInfoStrata {
    start_position: Vector,
    displacement_vertex_start: i32,
    displacement_triangle_tag_start: i32,
    power: i32,
    minimum_tesselation: i32,
    smoothing_angle: f32,
    contents: i32,
    map_face: u32,
    lightmap_alpha_start: i32,
    lightmap_sample_position_start: i32,
    neighbours: [u8; 144],
    allowed_vertices: [u32; 10],
}

impl From<DisplacementInfoStrata> for DisplacementInfo {
    fn from(v: DisplacementInfoStrata) -> Self {
        let _ = v.neighbours;
        DisplacementInfo {
            start_position: v.start_position,
            displacement_vertex_start: v.displacement_vertex_start,
            displacement_triangle_tag_start: v.displacement_triangle_tag_start,
            power: v.power,
            minimum_tesselation: v.minimum_tesselation,
            smoothing_angle: v.smoothing_angle,
            contents: v.contents,
            map_face: v.map_face,
            lightmap_alpha_start: v.lightmap_alpha_start,
            lightmap_sample_position_start: v.lightmap_sample_position_start,
            edge_neighbours: std::array::from_fn(|_| DisplacementNeighbour::default()),
            corner_neighbours: std::array::from_fn(|_| DisplacementCornerNeighbour::default()),
            allowed_vertices: v.allowed_vertices,
        }
    }
}

pub fn read_displacements(r: &mut Lump) -> BspResult<Vec<DisplacementInfo>> {
    Ok(r.read_vec(|r| r.read::<DisplacementInfoStrata>())?
        .into_iter()
        .map(DisplacementInfo::from)
        .collect())
}

/// v25 的 `WORLDLIGHTS(_HDR)` v2：与 CS:GO HDR 一样是 100 B，type 为 u16，后跟 2 B 附加位。
#[derive(Debug, BinRead)]
struct WorldLightStrata {
    origin: [f32; 3],
    intensity: [f32; 3],
    normal: [f32; 3],
    shadow_cast_offset: [f32; 3],
    cluster: i32,
    kind: u16,
    kind_extra: u16,
    style: i32,
    stopdot: f32,
    stopdot2: f32,
    exponent: f32,
    radius: f32,
    constant_attn: f32,
    linear_attn: f32,
    quadratic_attn: f32,
    flags: i32,
    texinfo: i32,
    owner: i32,
}

impl From<WorldLightStrata> for WorldLight {
    fn from(v: WorldLightStrata) -> Self {
        let _ = (v.shadow_cast_offset, v.kind_extra);
        WorldLight {
            origin: v.origin,
            intensity: v.intensity,
            normal: v.normal,
            cluster: v.cluster,
            kind: v.kind as i32,
            style: v.style,
            stopdot: v.stopdot,
            stopdot2: v.stopdot2,
            exponent: v.exponent,
            radius: v.radius,
            constant_attn: v.constant_attn,
            linear_attn: v.linear_attn,
            quadratic_attn: v.quadratic_attn,
            flags: v.flags,
            texinfo: v.texinfo,
            owner: v.owner,
        }
    }
}

pub fn read_world_lights(r: &mut Lump) -> BspResult<Vec<WorldLight>> {
    Ok(r.read_vec(|r| r.read::<WorldLightStrata>())?
        .into_iter()
        .map(WorldLight::from)
        .collect())
}

/// v25 overlay（356 B）：texinfo 是 i32 且 face/render-order 后带 2 B 对齐。
#[derive(Debug, BinRead)]
struct OverlayStrata {
    id: i32,
    tex_info: i32,
    face_count_and_render_order: u16,
    padding: u16,
    ofaces: [i32; 64],
    u: [f32; 2],
    v: [f32; 2],
    uv_points: [[f32; 3]; 4],
    origin: [f32; 3],
    basis_normal: [f32; 3],
}

impl From<OverlayStrata> for Overlay {
    fn from(v: OverlayStrata) -> Self {
        let _ = v.padding;
        Overlay {
            id: v.id,
            tex_info: v.tex_info as i16,
            face_count_and_render_order: v.face_count_and_render_order,
            ofaces: v.ofaces,
            u: v.u,
            v: v.v,
            uv_points: v.uv_points,
            origin: v.origin,
            basis_normal: v.basis_normal,
        }
    }
}

pub fn read_overlays(r: &mut Lump) -> BspResult<Vec<Overlay>> {
    Ok(r.read_vec(|r| r.read::<OverlayStrata>())?
        .into_iter()
        .map(Overlay::from)
        .collect())
}

/// `prps` v13（88 B）：V10CSGO 布局 + 三轴非均匀缩放；没有 CS:GO V11 的 uniform scale。
#[derive(Debug, BinRead)]
struct StaticPropLumpV13 {
    origin: Vector,
    angles: Angles,
    prop_type: u16,
    first_leaf: u16,
    leaf_count: u16,
    solid: SolidType,
    flags: u8,
    skin: i32,
    fade_min_distance: f32,
    fade_max_distance: f32,
    lighting_origin: Vector,
    forced_fade_scale: f32,
    min_cpu_level: u8,
    max_cpu_level: u8,
    min_gpu_level: u8,
    max_gpu_level: u8,
    diffuse_modulation: u32,
    disable_x360: u8,
    unknown: [u8; 3],
    flags_ex: i32,
    scale: Vector,
}

fn valid_scale(v: f32) -> f32 {
    if v.is_finite() && v > 0.0 { v } else { 1.0 }
}

impl From<StaticPropLumpV13> for StaticPropLump {
    fn from(v: StaticPropLumpV13) -> Self {
        let _ = (v.disable_x360, v.unknown, v.min_cpu_level, v.max_cpu_level);
        let scale = Vector {
            x: valid_scale(v.scale.x),
            y: valid_scale(v.scale.y),
            z: valid_scale(v.scale.z),
        };
        let mut prop = StaticPropLump::new(
            v.origin,
            v.angles,
            v.prop_type,
            v.first_leaf,
            v.leaf_count,
            v.solid,
            v.skin,
            v.fade_min_distance,
            v.fade_max_distance,
            v.lighting_origin,
            v.forced_fade_scale,
            0,
            0,
            StaticPropLumpFlags::from_bits_truncate(v.flags as u32 | ((v.flags_ex as u32) << 8)),
            [0, 0],
            scale.x,
            v.diffuse_modulation.to_le_bytes(),
        );
        prop.scale = scale;
        prop
    }
}

pub(super) fn read_static_prop<R: Read + Seek>(
    reader: &mut R,
    endian: Endian,
) -> BinResult<StaticPropLump> {
    let raw = StaticPropLumpV13::read_options(reader, endian, ())?;
    Ok(StaticPropLump::from(raw))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn v13_reads_non_uniform_scale_and_extended_flags() {
        let mut buf = vec![0u8; 88];
        buf[24..26].copy_from_slice(&3u16.to_le_bytes()); // prop type
        buf[26..28].copy_from_slice(&4u16.to_le_bytes()); // first leaf
        buf[28..30].copy_from_slice(&5u16.to_le_bytes()); // leaf count
        buf[31] = 0x08; // flags
        buf[32..36].copy_from_slice(&7i32.to_le_bytes()); // skin
        buf[60..64].copy_from_slice(&[1, 2, 3, 4]); // CPU/GPU levels
        buf[64..68].copy_from_slice(&0x11223344u32.to_le_bytes()); // diffuse modulation
        buf[72..76].copy_from_slice(&0x01i32.to_le_bytes()); // flagsEx (bit maps to 0x100)
        buf[76..80].copy_from_slice(&2.0f32.to_le_bytes());
        buf[80..84].copy_from_slice(&3.0f32.to_le_bytes());
        buf[84..88].copy_from_slice(&4.0f32.to_le_bytes());

        let mut reader = Cursor::new(buf);
        let prop = read_static_prop(&mut reader, Endian::Little).expect("v13 prop");
        assert_eq!(reader.position(), 88);
        assert_eq!(prop.prop_type, 3);
        assert_eq!(prop.first_leaf, 4);
        assert_eq!(prop.leaf_count, 5);
        assert_eq!(prop.skin, 7);
        assert_eq!(prop.flags.bits(), 0x0108);
        assert_eq!(prop.diffuse_modulation, 0x11223344u32.to_le_bytes());
        assert_eq!((prop.scale.x, prop.scale.y, prop.scale.z), (2.0, 3.0, 4.0));
        assert_eq!(prop.uniform_scale, 2.0);
    }

    #[test]
    fn world_light_v2_reads_u16_kind_without_shifting_attenuation() {
        let mut buf = vec![0u8; 100];
        buf[48..52].copy_from_slice(&7i32.to_le_bytes()); // cluster
        buf[52..54].copy_from_slice(&1u16.to_le_bytes()); // emit_point
        buf[54..56].copy_from_slice(&0x0101u16.to_le_bytes()); // trailing v2 bits
        buf[76..80].copy_from_slice(&1.0f32.to_le_bytes()); // constant_attn
        buf[88..92].copy_from_slice(&2i32.to_le_bytes()); // flags

        let mut reader = Cursor::new(buf);
        let raw = WorldLightStrata::read_le(&mut reader).expect("v2 world light");
        assert_eq!(reader.position(), 100);
        let light = WorldLight::from(raw);
        assert_eq!(light.cluster, 7);
        assert_eq!(light.kind, 1);
        assert_eq!(light.constant_attn, 1.0);
        assert_eq!(light.linear_attn, 0.0);
        assert_eq!(light.flags, 2);
    }
}
