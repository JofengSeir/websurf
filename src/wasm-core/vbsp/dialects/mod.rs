//! Source BSP 方言隔离层：区分 CS:S（v19/v20）、CS:GO（v21）与 Strata Source（v25）。

pub mod csgo;
pub mod css;
pub(crate) mod legacy;
pub mod strata;

use crate::vbsp::data::StaticPropLump;
use crate::vbsp::error::UnsupportedLumpVersion;
use binrw::{BinResult, Endian};
use std::io::{Read, Seek};

/// 已识别的 BSP 方言（在 `Bsp::read` 入口由文件版本与 `sprp` 版本共同确定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BspDialect {
    Css,
    Csgo,
    Strata,
}

/// 方言能力矩阵：供上游导出与渲染/物理按能力分派，避免各处散落版本号猜判。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DialectCapabilities {
    pub supports_static_prop_scale: bool,
    pub supports_prop_diffuse_modulation: bool,
    pub supports_v1_inline_leaf_ambient: bool,
}

impl BspDialect {
    pub const fn as_str(self) -> &'static str {
        match self {
            BspDialect::Css => "css",
            BspDialect::Csgo => "csgo",
            BspDialect::Strata => "strata",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            BspDialect::Css => "CS:S",
            BspDialect::Csgo => "CS:GO",
            BspDialect::Strata => "Strata Source",
        }
    }

    /// 依据 BSP 主版本号与 `sprp` game lump 版本判定方言。v25 单独走 Strata 布局。
    pub const fn detect(bsp_version: u32, sprp_version: Option<u16>) -> Self {
        if bsp_version == 25 {
            BspDialect::Strata
        } else if bsp_version >= 21 || matches!(sprp_version, Some(11)) {
            BspDialect::Csgo
        } else {
            BspDialect::Css
        }
    }

    pub const fn capabilities(self) -> DialectCapabilities {
        match self {
            BspDialect::Css => css::capabilities(),
            BspDialect::Csgo => csgo::capabilities(),
            BspDialect::Strata => strata::capabilities(),
        }
    }
}

/// 按 `sprp` 记录版本分派到对应方言解析器。
pub fn read_static_prop_record<R: Read + Seek>(
    version: u16,
    reader: &mut R,
    endian: Endian,
) -> BinResult<StaticPropLump> {
    match version {
        4 | 5 | 6 | 7 | 10 => css::read_static_prop(version, reader, endian),
        11 => csgo::read_static_prop(reader, endian),
        13 => strata::read_static_prop(reader, endian),
        _ => Err(binrw::Error::Custom {
            err: Box::new(UnsupportedLumpVersion {
                lump_type: "static props",
                version,
            }),
            pos: reader.stream_position().unwrap_or(0),
        }),
    }
}

/// 按 BSP 主版本选择 leaf 记录字节宽度（CS:GO 固定 32 B；CS:S v19 可能带内联 24 B ambient）。
pub fn leaf_record_size(bsp_version: u32, lump_len: usize, max_leaf_index: i32) -> usize {
    if bsp_version >= 21 {
        csgo::leaf_record_size()
    } else {
        css::leaf_record_size(lump_len, max_leaf_index)
    }
}

/// 按方言判定某实体类在玩家物理中是否永久无碰撞。
pub fn entity_is_non_solid(dialect: BspDialect, classname: &str) -> bool {
    if classname.starts_with("trigger_")
        || matches!(
            classname,
            "func_illusionary"
                | "func_occluder"
                | "func_dustmotes"
                | "func_areaportal"
                | "func_precipitation"
                | "func_dustcloud"
                | "func_smokevolume"
                | "func_lod"
                | "func_buyzone"
        )
    {
        return true;
    }
    match dialect {
        BspDialect::Css => css::is_extra_non_solid(classname),
        BspDialect::Csgo => csgo::is_extra_non_solid(classname),
        BspDialect::Strata => strata::is_extra_non_solid(classname),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_css_and_csgo_dialects() {
        assert_eq!(BspDialect::detect(19, Some(4)), BspDialect::Css);
        assert_eq!(BspDialect::detect(20, Some(6)), BspDialect::Css);
        assert_eq!(BspDialect::detect(20, Some(10)), BspDialect::Css);
        assert_eq!(BspDialect::detect(20, Some(11)), BspDialect::Csgo);
        assert_eq!(BspDialect::detect(21, Some(10)), BspDialect::Csgo);
        assert_eq!(BspDialect::detect(21, Some(11)), BspDialect::Csgo);
        assert_eq!(BspDialect::detect(25, Some(13)), BspDialect::Strata);
        assert_eq!(BspDialect::detect(25, None), BspDialect::Strata);
        assert_eq!(BspDialect::Css.as_str(), "css");
        assert_eq!(BspDialect::Csgo.as_str(), "csgo");
        assert_eq!(BspDialect::Strata.as_str(), "strata");
    }
}
