//! CS:GO（BSP v21 / `sprp` V11）方言解析规则。

use super::DialectCapabilities;
use crate::vbsp::data::{SolidType, StaticPropLump, StaticPropLumpFlags};
use crate::vbsp::{Angles, Vector};
use binrw::{BinRead, BinResult, Endian};
use std::io::{Read, Seek};

pub const fn capabilities() -> DialectCapabilities {
    DialectCapabilities {
        supports_static_prop_scale: true,
        supports_prop_diffuse_modulation: true,
        supports_v1_inline_leaf_ambient: false,
    }
}

/// CS:GO BSP v21 固定使用 32 B Leaf 记录（环境光走独立 lump）。
pub const fn leaf_record_size() -> usize {
    32
}

pub fn is_extra_non_solid(_classname: &str) -> bool {
    false
}

/// CS:GO V11 静态道具记录读取入口。
pub fn read_static_prop<R: Read + Seek>(
    reader: &mut R,
    endian: Endian,
) -> BinResult<StaticPropLump> {
    StaticPropLumpV11::read_options(reader, endian, ()).map(StaticPropLump::from)
}

/// V11 记录（80 B）：相对 V10 将 `flags` 提前到 `skin` 之前，并新增 `uniform_scale` 与 `diff_modulation`。
#[derive(BinRead)]
struct StaticPropLumpV11 {
    pub origin: Vector,
    pub angles: Angles,
    pub prop_type: u16,
    pub first_leaf: u16,
    pub leaf_count: u16,
    #[br(pad_after = 1)]
    pub solid: SolidType,
    pub flags: StaticPropLumpFlags,
    pub skin: i32,
    pub fade_min_distance: f32,
    pub fade_max_distance: f32,
    pub lighting_origin: Vector,
    pub forced_fade_scale: f32,
    pub min_dx_level: u16,
    pub max_dx_level: u16,
    pub min_gpu_level: u16,
    pub max_gpu_level: u16,
    pub diff_modulation: u32,
    pub uniform_scale: f32,
}

impl From<StaticPropLumpV11> for StaticPropLump {
    fn from(from: StaticPropLumpV11) -> Self {
        let uniform_scale = if from.uniform_scale.is_finite() && from.uniform_scale > 0.0 {
            from.uniform_scale
        } else {
            1.0
        };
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
            [0, 0],
            uniform_scale,
            from.diff_modulation.to_le_bytes(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn csgo_v11_parses_uniform_scale_and_diffuse_modulation() {
        let mut buf = vec![0u8; 80];
        // diff_modulation at offset 72 (u32 LE): R=10, G=20, B=30, A=255
        buf[72..76].copy_from_slice(&[10, 20, 30, 255]);
        // uniform_scale at offset 76 (f32 LE): 1.5
        buf[76..80].copy_from_slice(&1.5f32.to_le_bytes());

        let mut reader = Cursor::new(&buf[..]);
        let prop = read_static_prop(&mut reader, Endian::Little).expect("V11 should parse");
        assert_eq!(reader.position(), 80);
        assert_eq!(prop.uniform_scale, 1.5);
        assert_eq!(prop.diffuse_modulation, [10, 20, 30, 255]);
    }

    #[test]
    fn csgo_v11_normalizes_zero_scale_to_one() {
        let buf = [0u8; 80];
        let mut reader = Cursor::new(&buf[..]);
        let prop = read_static_prop(&mut reader, Endian::Little).expect("V11 zero should parse");
        assert_eq!(reader.position(), 80);
        assert_eq!(prop.uniform_scale, 1.0);
    }
}
