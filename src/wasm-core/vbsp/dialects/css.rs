//! CS:S（BSP v19 / v20）方言解析规则：`sprp` V4 / V5 / V6 / V7 / V10 与 leaf 宽度判定。

use super::DialectCapabilities;
use crate::vbsp::data::{SolidType, StaticPropLump, StaticPropLumpFlags};
use crate::vbsp::{Angles, Vector};
use binrw::{BinRead, BinResult, Endian};
use bitflags::bitflags;
use std::io::{Read, Seek};
#[cfg(test)]
use std::mem::size_of;

pub const fn capabilities() -> DialectCapabilities {
    DialectCapabilities {
        supports_static_prop_scale: false,
        supports_prop_diffuse_modulation: false,
        supports_v1_inline_leaf_ambient: true,
    }
}

/// CS:S v19 可能采用 56 B（32 B Leaf + 24 B 内联 ambient）；v20 通常为 32 B。
pub fn leaf_record_size(lump_len: usize, max_leaf_index: i32) -> usize {
    const LEAF_V1_SIZE: usize = 56;
    let n56 = lump_len / LEAF_V1_SIZE;
    if lump_len % LEAF_V1_SIZE == 0 && (max_leaf_index as usize) < n56 {
        LEAF_V1_SIZE
    } else {
        32
    }
}

pub fn is_extra_non_solid(_classname: &str) -> bool {
    false
}

/// V4..V7/V10 静态道具记录读取入口。
pub fn read_static_prop<R: Read + Seek>(
    version: u16,
    reader: &mut R,
    endian: Endian,
) -> BinResult<StaticPropLump> {
    match version {
        4 => StaticPropLumpV4::read_options(reader, endian, ()).map(StaticPropLump::from),
        5 => StaticPropLumpV5::read_options(reader, endian, ()).map(StaticPropLump::from),
        6 => StaticPropLumpV6::read_options(reader, endian, ()).map(StaticPropLump::from),
        7 | 10 => StaticPropLumpV10::read_options(reader, endian, ()).map(StaticPropLump::from),
        _ => unreachable!("css::read_static_prop 仅接收 V4/V5/V6/V7/V10"),
    }
}

#[derive(BinRead, Debug, Clone, Copy)]
struct StaticPropLumpFlagsV6(u8);

bitflags! {
    impl StaticPropLumpFlagsV6: u8 {
        const FLAG_FADES = 0x1;
        const USE_LIGHTING_ORIGIN = 0x2;
        const NO_DRAW = 0x4;
        const IGNORE_NORMALS = 0x8;
        const NO_SHADOW = 0x10;
        const SCREEN_SPACE_FADE = 0x20;
        const NO_PER_VERTEX_LIGHTING = 0x40;
        const NO_SELF_SHADOWING = 0x80;
    }
}

impl From<StaticPropLumpFlagsV6> for StaticPropLumpFlags {
    fn from(v6: StaticPropLumpFlagsV6) -> Self {
        StaticPropLumpFlags::from_bits_truncate(v6.bits().into())
    }
}

#[derive(BinRead)]
struct StaticPropLumpV4 {
    pub origin: Vector,
    pub angles: Angles,
    pub prop_type: u16,
    pub first_leaf: u16,
    pub leaf_count: u16,
    pub solid: SolidType,
    pub flags: StaticPropLumpFlagsV6,
    pub skin: i32,
    pub fade_min_distance: f32,
    pub fade_max_distance: f32,
    pub lighting_origin: Vector,
}

#[derive(BinRead)]
struct StaticPropLumpV5 {
    pub origin: Vector,
    pub angles: Angles,
    pub prop_type: u16,
    pub first_leaf: u16,
    pub leaf_count: u16,
    pub solid: SolidType,
    pub flags: StaticPropLumpFlagsV6,
    pub skin: i32,
    pub fade_min_distance: f32,
    pub fade_max_distance: f32,
    pub lighting_origin: Vector,
    pub forced_fade_scale: f32,
}

#[derive(BinRead)]
struct StaticPropLumpV6 {
    pub origin: Vector,
    pub angles: Angles,
    pub prop_type: u16,
    pub first_leaf: u16,
    pub leaf_count: u16,
    pub solid: SolidType,
    pub flags: StaticPropLumpFlagsV6,
    pub skin: i32,
    pub fade_min_distance: f32,
    pub fade_max_distance: f32,
    pub lighting_origin: Vector,
    pub forced_fade_scale: f32,
    pub min_dx_level: u16,
    pub max_dx_level: u16,
}

#[derive(BinRead)]
struct StaticPropLumpV10 {
    pub origin: Vector,
    pub angles: Angles,
    pub prop_type: u16,
    pub first_leaf: u16,
    pub leaf_count: u16,
    #[br(pad_after = 1)]
    pub solid: SolidType,
    pub skin: i32,
    pub fade_min_distance: f32,
    pub fade_max_distance: f32,
    pub lighting_origin: Vector,
    pub forced_fade_scale: f32,
    pub min_dx_level: u16,
    pub max_dx_level: u16,
    pub flags: StaticPropLumpFlags,
    pub lightmap_resolution: [u16; 2],
}

impl From<StaticPropLumpV4> for StaticPropLump {
    fn from(from: StaticPropLumpV4) -> Self {
        StaticPropLump::new(
            from.origin,
            from.angles,
            from.prop_type,
            from.first_leaf,
            from.leaf_count,
            from.solid,
            from.skin,
            from.fade_min_distance,
            from.fade_max_distance,
            from.lighting_origin,
            1.0,
            0,
            0,
            from.flags.into(),
            [0, 0],
            1.0,
            [255, 255, 255, 255],
        )
    }
}

impl From<StaticPropLumpV5> for StaticPropLump {
    fn from(from: StaticPropLumpV5) -> Self {
        StaticPropLump::new(
            from.origin,
            from.angles,
            from.prop_type,
            from.first_leaf,
            from.leaf_count,
            from.solid,
            from.skin,
            from.fade_min_distance,
            from.fade_max_distance,
            from.lighting_origin,
            from.forced_fade_scale,
            0,
            0,
            from.flags.into(),
            [0, 0],
            1.0,
            [255, 255, 255, 255],
        )
    }
}

impl From<StaticPropLumpV6> for StaticPropLump {
    fn from(from: StaticPropLumpV6) -> Self {
        StaticPropLump::new(
            from.origin,
            from.angles,
            from.prop_type,
            from.first_leaf,
            from.leaf_count,
            from.solid,
            from.skin,
            from.fade_min_distance,
            from.fade_max_distance,
            from.lighting_origin,
            from.forced_fade_scale,
            from.min_dx_level,
            from.max_dx_level,
            from.flags.into(),
            [0, 0],
            1.0,
            [255, 255, 255, 255],
        )
    }
}

impl From<StaticPropLumpV10> for StaticPropLump {
    fn from(from: StaticPropLumpV10) -> Self {
        StaticPropLump::new(
            from.origin,
            from.angles,
            from.prop_type,
            from.first_leaf,
            from.leaf_count,
            from.solid,
            from.skin,
            from.fade_min_distance,
            from.fade_max_distance,
            from.lighting_origin,
            from.forced_fade_scale,
            from.min_dx_level,
            from.max_dx_level,
            from.flags,
            from.lightmap_resolution,
            1.0,
            [255, 255, 255, 255],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn read_zero_bytes<T: for<'a> BinRead<Args<'a> = ()>>() {
        let buf = [0u8; 512];
        let mut reader = Cursor::new(&buf[..]);
        let _ = T::read_le(&mut reader).expect("zero bytes should deserialize");
        assert_eq!(reader.position() as usize, size_of::<T>());
    }

    #[test]
    fn css_static_prop_record_sizes() {
        read_zero_bytes::<StaticPropLumpV4>();
        read_zero_bytes::<StaticPropLumpV5>();
        read_zero_bytes::<StaticPropLumpV6>();
        read_zero_bytes::<StaticPropLumpV10>();
    }

    #[test]
    fn css_leaf_record_size_distinguishes_inline_ambient() {
        assert_eq!(leaf_record_size(56 * 4, 3), 56);
        assert_eq!(leaf_record_size(56 * 4, 4), 32);
        assert_eq!(leaf_record_size(32 * 5, 4), 32);
    }
}
