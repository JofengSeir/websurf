//! Source `color_correction` 实体：解析 Lump 0 字段，并从 Lump 40 pakfile 读取 32³ `.raw` LUT。
//!
//! 上游：`Bsp.entities`（无损原文 `Entities::raw()`）与 `Bsp.pack`（PAKFILE）。
//! 下游：wasm 绑定层的 `BspProcessor::export_color_corrections` 把 [`ColorCorrectionEntity`]
//! 序列化成 JSON 顶层数组交给前端。
//!
//! 关键约定：
//! - `entityIndex` 是实体在 `Entities::iter()` 中的 0 基下标。原文与整体小写视图的切块边界
//!   相同（ASCII 小写化不改变 `{` / `}` / `"`），这里按原文切块并用 `enumerate` 计数。
//! - 实体键名大小写不敏感（地图里常见 `StartDisabled` / `fadeInDuration`），值按原文保留；
//!   `filename` 原样交给 `Packfile::get`（精确匹配失败后回退 ASCII 小写不敏感索引）。
//! - `.raw` 是 32×32×32 个 RGB 三元组，共 [`LUT_BYTE_LEN`] 字节；布局为
//!   `(b * 32 * 32 + g * 32 + r) * 3`（R 变化最快），`lutBase64` 是该字节序列的标准 base64。
//! - 缺键数值按 Source `CColorCorrection` 构造值补默认；缺 LUT、pak 读取错误或长度不符的
//!   实体跳过并 `eprintln!` 警告，不占位、不影响其它实体的 `entityIndex`。

use crate::vbsp::Bsp;
use serde::Serialize;

/// 单轴采样数：Source color correction LUT 固定为 32×32×32。
pub const LUT_SIDE: usize = 32;
/// 每个格子的通道数（RGB）。
pub const LUT_CHANNELS: usize = 3;
/// 合法 `.raw` LUT 的字节数：32 × 32 × 32 × 3 = 98,304。
pub const LUT_BYTE_LEN: usize = LUT_SIDE * LUT_SIDE * LUT_SIDE * LUT_CHANNELS;

/// 导出给前端的单条 `color_correction` 实体。
///
/// `Serialize` 的 camelCase 键名即 Wasm JSON 契约：`entityIndex` / `targetname` / `filename` /
/// `maxweight` / `fadeInDuration` / `fadeOutDuration` / `minfalloff` / `maxfalloff` /
/// `startDisabled` / `lutBase64`。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorCorrectionEntity {
    pub entity_index: usize,
    pub targetname: String,
    pub filename: String,
    pub maxweight: f32,
    pub fade_in_duration: f32,
    pub fade_out_duration: f32,
    pub minfalloff: f32,
    pub maxfalloff: f32,
    pub start_disabled: bool,
    pub lut_base64: String,
}

/// LUT 长度非法的错误（`got` 为实际字节数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LutLengthError {
    pub got: usize,
}

impl std::fmt::Display for LutLengthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "LUT 长度 {} 字节，应为 {} 字节", self.got, LUT_BYTE_LEN)
    }
}

impl std::error::Error for LutLengthError {}

/// 已校验长度的 Source `.raw` 3D LUT，字节顺序与磁盘一致（R 变化最快）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColorCorrectionLut {
    bytes: Vec<u8>,
}

impl ColorCorrectionLut {
    /// 只接受 [`LUT_BYTE_LEN`] 字节的原始 `.raw`。
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self, LutLengthError> {
        if bytes.len() != LUT_BYTE_LEN {
            return Err(LutLengthError { got: bytes.len() });
        }
        Ok(Self { bytes })
    }

    /// 原始字节（即 base64 编码前的载荷）。
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// `(r, g, b)` 在 `.raw` 里的字节偏移：`(b * 32 * 32 + g * 32 + r) * 3`。
    pub fn byte_offset(r: usize, g: usize, b: usize) -> usize {
        (b * LUT_SIDE * LUT_SIDE + g * LUT_SIDE + r) * LUT_CHANNELS
    }

    /// 读取 `(r, g, b)` 处的 RGB；任一分量 ≥ 32 时返回 `None`。
    pub fn texel(&self, r: usize, g: usize, b: usize) -> Option<[u8; 3]> {
        if r >= LUT_SIDE || g >= LUT_SIDE || b >= LUT_SIDE {
            return None;
        }
        let i = Self::byte_offset(r, g, b);
        Some([self.bytes[i], self.bytes[i + 1], self.bytes[i + 2]])
    }

    /// 标准 base64（带 `=` 填充）。
    pub fn to_base64(&self) -> String {
        base64_encode(&self.bytes)
    }
}

/// 解析出的实体字段（尚未读取 LUT）。
#[derive(Debug, Clone, PartialEq)]
struct ColorCorrectionSpec {
    entity_index: usize,
    targetname: String,
    filename: String,
    maxweight: f32,
    fade_in_duration: f32,
    fade_out_duration: f32,
    minfalloff: f32,
    maxfalloff: f32,
    start_disabled: bool,
}

/// 按 `{` 与随后最近的 `}` 切出实体块，与 `Entities::iter` 的扫描规则完全一致（残尾丢弃）。
struct RawEntityBlocks<'a> {
    rest: &'a str,
}

impl<'a> Iterator for RawEntityBlocks<'a> {
    type Item = &'a str;

    fn next(&mut self) -> Option<Self::Item> {
        let open = self.rest.find('{')?;
        let close = self.rest[open..].find('}')?;
        let end = open + close + 1;
        let block = &self.rest[open..end];
        self.rest = &self.rest[end..];
        Some(block)
    }
}

/// 按引号成对扫描块内 `(键, 值)`，与 `RawEntity::properties` 的规则一致（去引号、不转义）。
struct RawProperties<'a> {
    rest: &'a str,
}

impl<'a> Iterator for RawProperties<'a> {
    type Item = (&'a str, &'a str);

    fn next(&mut self) -> Option<Self::Item> {
        let start = self.rest.find('"')? + 1;
        let end = start + self.rest[start..].find('"')?;
        let key = &self.rest[start..end];
        let after_key = &self.rest[end + 1..];
        let start = after_key.find('"')? + 1;
        let end = start + after_key[start..].find('"')?;
        let value = &after_key[start..end];
        self.rest = &after_key[end + 1..];
        Some((key, value))
    }
}

/// Source `CColorCorrection` 构造值：`maxweight=1`，`maxfalloff=1000`，其余为 0 / false。
const DEFAULT_MAXWEIGHT: f32 = 1.0;
const DEFAULT_FADE_IN_DURATION: f32 = 0.0;
const DEFAULT_FADE_OUT_DURATION: f32 = 0.0;
const DEFAULT_MIN_FALLOFF: f32 = 0.0;
const DEFAULT_MAX_FALLOFF: f32 = 1000.0;

/// 解析一个实体块；不是 `color_correction` 时返回 `None`。
///
/// 键名大小写不敏感，重复键取首个（与 `RawEntity::prop` 一致）；值保留原文。
fn parse_color_correction_fields(block: &str, entity_index: usize) -> Option<ColorCorrectionSpec> {
    let mut classname: Option<&str> = None;
    let mut targetname: Option<&str> = None;
    let mut filename: Option<&str> = None;
    let mut maxweight: Option<&str> = None;
    let mut fade_in_duration: Option<&str> = None;
    let mut fade_out_duration: Option<&str> = None;
    let mut minfalloff: Option<&str> = None;
    let mut maxfalloff: Option<&str> = None;
    let mut start_disabled: Option<&str> = None;

    for (key, value) in (RawProperties { rest: block }) {
        let field = if key.eq_ignore_ascii_case("classname") {
            &mut classname
        } else if key.eq_ignore_ascii_case("targetname") {
            &mut targetname
        } else if key.eq_ignore_ascii_case("filename") {
            &mut filename
        } else if key.eq_ignore_ascii_case("maxweight") {
            &mut maxweight
        } else if key.eq_ignore_ascii_case("fadeinduration") {
            &mut fade_in_duration
        } else if key.eq_ignore_ascii_case("fadeoutduration") {
            &mut fade_out_duration
        } else if key.eq_ignore_ascii_case("minfalloff") {
            &mut minfalloff
        } else if key.eq_ignore_ascii_case("maxfalloff") {
            &mut maxfalloff
        } else if key.eq_ignore_ascii_case("startdisabled") {
            &mut start_disabled
        } else {
            continue;
        };
        if field.is_none() {
            *field = Some(value);
        }
    }

    match classname {
        Some(name) if name.eq_ignore_ascii_case("color_correction") => {}
        _ => return None,
    }

    Some(ColorCorrectionSpec {
        entity_index,
        targetname: targetname.unwrap_or("").to_owned(),
        filename: filename.unwrap_or("").to_owned(),
        maxweight: parse_f32_or(maxweight, DEFAULT_MAXWEIGHT),
        fade_in_duration: parse_f32_or(fade_in_duration, DEFAULT_FADE_IN_DURATION),
        fade_out_duration: parse_f32_or(fade_out_duration, DEFAULT_FADE_OUT_DURATION),
        minfalloff: parse_f32_or(minfalloff, DEFAULT_MIN_FALLOFF),
        maxfalloff: parse_f32_or(maxfalloff, DEFAULT_MAX_FALLOFF),
        start_disabled: parse_bool_or_false(start_disabled),
    })
}

/// 非法 / 非有限浮点回落到默认值，避免 `serde_json` 序列化 NaN / inf 失败。
fn parse_f32_or(value: Option<&str>, default: f32) -> f32 {
    value
        .and_then(|raw| raw.trim().parse::<f32>().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(default)
}

/// Source `FIELD_BOOLEAN` 口径：十进制整数非零为真；另接受 `true`（大小写不敏感）。
fn parse_bool_or_false(value: Option<&str>) -> bool {
    let Some(raw) = value else { return false };
    let raw = raw.trim();
    if let Ok(int) = raw.parse::<i64>() {
        return int != 0;
    }
    raw.eq_ignore_ascii_case("true")
}

/// 按 `Entities::iter()` 的下标顺序解析原文里所有 `color_correction` 实体。
fn color_correction_specs(entity_text: &str) -> Vec<ColorCorrectionSpec> {
    RawEntityBlocks { rest: entity_text }
        .enumerate()
        .filter_map(|(entity_index, block)| parse_color_correction_fields(block, entity_index))
        .collect()
}

/// 收集地图中的 `color_correction` 实体并从 `bsp.pack` 加载对应 `.raw` LUT。
///
/// 返回值顺序即实体顺序；被跳过的实体不占位，`entity_index` 始终是原始实体下标。
pub fn collect_color_corrections(bsp: &Bsp) -> Vec<ColorCorrectionEntity> {
    collect_from_text(bsp.entities.raw(), |name| {
        bsp.pack.get(name).map_err(|e| format!("{e:?}"))
    })
}

/// 与 [`collect_color_corrections`] 同一实现，LUT 读取抽成回调以便单测覆盖跳过分支。
fn collect_from_text<F>(entity_text: &str, mut load_lut: F) -> Vec<ColorCorrectionEntity>
where
    F: FnMut(&str) -> Result<Option<Vec<u8>>, String>,
{
    let mut out = Vec::new();
    for spec in color_correction_specs(entity_text) {
        if spec.filename.is_empty() {
            eprintln!(
                "警告: 跳过 color_correction entityIndex={}（targetname={:?}）：缺少 filename",
                spec.entity_index, spec.targetname
            );
            continue;
        }
        let bytes = match load_lut(&spec.filename) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                eprintln!(
                    "警告: 跳过 color_correction entityIndex={}：pakfile 中缺少 LUT {:?}",
                    spec.entity_index, spec.filename
                );
                continue;
            }
            Err(err) => {
                eprintln!(
                    "警告: 跳过 color_correction entityIndex={}：读取 LUT {:?} 失败: {}",
                    spec.entity_index, spec.filename, err
                );
                continue;
            }
        };
        let lut = match ColorCorrectionLut::from_bytes(bytes) {
            Ok(lut) => lut,
            Err(err) => {
                eprintln!(
                    "警告: 跳过 color_correction entityIndex={}：LUT {:?} 长度非法（{}）",
                    spec.entity_index, spec.filename, err
                );
                continue;
            }
        };
        out.push(ColorCorrectionEntity {
            entity_index: spec.entity_index,
            targetname: spec.targetname,
            filename: spec.filename,
            maxweight: spec.maxweight,
            fade_in_duration: spec.fade_in_duration,
            fade_out_duration: spec.fade_out_duration,
            minfalloff: spec.minfalloff,
            maxfalloff: spec.maxfalloff,
            start_disabled: spec.start_disabled,
            lut_base64: lut.to_base64(),
        });
    }
    out
}

/// 标准 base64（`+` / `/` 字母表，带 `=` 填充）。
///
/// wasm-core 不依赖 base64 crate；`lutBase64` 是核心导出契约的一部分，这里给出一份自包含编码。
pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let packed = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((packed >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((packed >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((packed >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(packed & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vbsp::Entities;

    /// 按 `read_entities` 的口径造实体视图：`entities` 整体小写、`raw` 保留原文。
    fn entities_from(text: &str) -> Entities {
        Entities {
            entities: text.to_ascii_lowercase(),
            raw: text.to_string(),
        }
    }

    fn synthetic_lut() -> Vec<u8> {
        let mut raw = vec![0u8; LUT_BYTE_LEN];
        for b in 0..LUT_SIDE {
            for g in 0..LUT_SIDE {
                for r in 0..LUT_SIDE {
                    let i = ColorCorrectionLut::byte_offset(r, g, b);
                    raw[i] = (r * 8) as u8;
                    raw[i + 1] = (g * 8) as u8;
                    raw[i + 2] = (b * 8) as u8;
                }
            }
        }
        raw
    }

    #[test]
    fn lut_byte_offset_uses_source_r_fastest_layout() {
        assert_eq!(ColorCorrectionLut::byte_offset(0, 0, 0), 0);
        assert_eq!(ColorCorrectionLut::byte_offset(1, 0, 0), 3);
        assert_eq!(ColorCorrectionLut::byte_offset(0, 1, 0), 32 * 3);
        assert_eq!(ColorCorrectionLut::byte_offset(0, 0, 1), 32 * 32 * 3);
        assert_eq!(
            ColorCorrectionLut::byte_offset(31, 31, 31),
            LUT_BYTE_LEN - 3
        );

        let raw = synthetic_lut();
        // 逐点核对布局公式：R 快变、G 次之、B 最慢，每格 3 字节。
        for b in 0..LUT_SIDE {
            for g in 0..LUT_SIDE {
                for r in 0..LUT_SIDE {
                    assert_eq!(
                        ColorCorrectionLut::byte_offset(r, g, b),
                        (b * 32 * 32 + g * 32 + r) * 3
                    );
                }
            }
        }
        let lut = ColorCorrectionLut::from_bytes(raw).expect("32³ raw 应通过长度校验");
        assert_eq!(lut.texel(0, 0, 0), Some([0, 0, 0]));
        assert_eq!(lut.texel(1, 0, 0), Some([8, 0, 0]), "R 是快变轴");
        assert_eq!(lut.texel(0, 1, 0), Some([0, 8, 0]), "G 是次快轴");
        assert_eq!(lut.texel(0, 0, 1), Some([0, 0, 8]), "B 是最慢轴");
        assert_eq!(lut.texel(5, 17, 29), Some([40, 136, 232]));
        assert_eq!(lut.texel(31, 31, 31), Some([248, 248, 248]));
        assert_eq!(lut.texel(32, 0, 0), None);
        assert_eq!(lut.texel(0, 32, 0), None);
        assert_eq!(lut.texel(0, 0, 32), None);
    }

    #[test]
    fn lut_length_must_equal_98304_bytes() {
        assert_eq!(LUT_BYTE_LEN, 98_304);
        for len in [0usize, 1, 3, 32 * 32 * 32, LUT_BYTE_LEN - 1, LUT_BYTE_LEN + 1] {
            let err = ColorCorrectionLut::from_bytes(vec![0; len]).expect_err("长度不符应拒绝");
            assert_eq!(err.got, len);
            assert!(err.to_string().contains("98304"));
        }
        let lut = ColorCorrectionLut::from_bytes(vec![0; LUT_BYTE_LEN]).expect("98304 字节应接受");
        assert_eq!(lut.as_bytes().len(), 98_304);
    }

    #[test]
    fn base64_encoding_matches_standard_alphabet_and_padding() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(&[0xfb, 0xff, 0xfe]), "+//+", "使用 + / 标准字母表");

        let encoded = base64_encode(&vec![0u8; LUT_BYTE_LEN]);
        assert_eq!(encoded.len(), 131_072, "98304 字节编码后恰为 131072 字符");
        assert!(encoded.bytes().all(|c| c == b'A'));
    }

    #[test]
    fn parses_entity_fields_case_insensitively_preserving_value_case() {
        let block = concat!(
            "{\n",
            "\"origin\" \"-272 144 -384\"\n",
            "\"targetname\" \"CC_MixedCase\"\n",
            "\"StartDisabled\" \"1\"\n",
            "\"minfalloff\" \"-1\"\n",
            "\"maxweight\" \"0.75\"\n",
            "\"maxfalloff\" \"-1\"\n",
            "\"filename\" \"materials/correction/White_Balance2.RAW\"\n",
            "\"fadeOutDuration\" \"0.5\"\n",
            "\"fadeInDuration\" \"1.25\"\n",
            "\"classname\" \"Color_Correction\"\n",
            "}"
        );
        let spec = parse_color_correction_fields(block, 7).expect("应识别 color_correction");
        assert_eq!(spec.entity_index, 7);
        assert_eq!(spec.targetname, "CC_MixedCase");
        assert_eq!(spec.filename, "materials/correction/White_Balance2.RAW");
        assert_eq!(spec.maxweight, 0.75);
        assert_eq!(spec.fade_in_duration, 1.25);
        assert_eq!(spec.fade_out_duration, 0.5);
        assert_eq!(spec.minfalloff, -1.0);
        assert_eq!(spec.maxfalloff, -1.0);
        assert!(spec.start_disabled);
    }

    #[test]
    fn missing_entity_fields_fall_back_to_source_defaults() {
        let spec = parse_color_correction_fields(
            "{ \"classname\" \"color_correction\" }",
            0,
        )
        .expect("只有 classname 也应识别");
        assert_eq!(spec.targetname, "");
        assert_eq!(spec.filename, "");
        assert_eq!(spec.maxweight, 1.0);
        assert_eq!(spec.fade_in_duration, 0.0);
        assert_eq!(spec.fade_out_duration, 0.0);
        assert_eq!(spec.minfalloff, 0.0);
        assert_eq!(spec.maxfalloff, 1000.0);
        assert!(!spec.start_disabled);

        let bad = parse_color_correction_fields(
            "{ \"classname\" \"color_correction\" \"maxweight\" \"NaN\" \"fadeInDuration\" \"oops\" \"minfalloff\" \"inf\" \"StartDisabled\" \"0\" }",
            1,
        )
        .expect("非法数值不应丢掉实体");
        assert_eq!(bad.maxweight, 1.0);
        assert_eq!(bad.fade_in_duration, 0.0);
        assert_eq!(bad.minfalloff, 0.0);
        assert!(!bad.start_disabled);

        let truthy = parse_color_correction_fields(
            "{ \"classname\" \"color_correction\" \"StartDisabled\" \"2\" }",
            2,
        )
        .expect("非零整数为真");
        assert!(truthy.start_disabled);
        let named_true = parse_color_correction_fields(
            "{ \"classname\" \"color_correction\" \"startdisabled\" \"true\" }",
            3,
        )
        .expect("true 为真");
        assert!(named_true.start_disabled);
    }

    #[test]
    fn non_color_correction_and_malformed_blocks_are_ignored() {
        assert!(parse_color_correction_fields("{ \"classname\" \"logic_auto\" }", 0).is_none());
        assert!(parse_color_correction_fields("{ \"targetname\" \"x\" }", 0).is_none());
        assert!(parse_color_correction_fields("", 0).is_none());
        let truncated = parse_color_correction_fields(
            "{ \"classname\" \"color_correction\" \"broken",
            0,
        )
        .expect("扫描在不成对引号处停止，已读到的 classname 仍生效");
        assert_eq!(truncated.filename, "");
        assert_eq!(truncated.maxweight, 1.0);
    }

    #[test]
    fn duplicate_keys_keep_first_value_like_raw_entity_prop() {
        let spec = parse_color_correction_fields(
            "{ \"classname\" \"color_correction\" \"filename\" \"First.raw\" \"filename\" \"Second.raw\" }",
            0,
        )
        .expect("应识别");
        assert_eq!(spec.filename, "First.raw");
    }

    #[test]
    fn entity_index_matches_entities_iter_enumerate_order() {
        let text = concat!(
            "{ \"classname\" \"worldspawn\" }\n",
            "{ \"classname\" \"light\" \"targetname\" \"L1\" }\n",
            "preamble ignored\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"CC_A\" \"filename\" \"materials/correction/A.raw\" }\n",
            "{ \"classname\" \"logic_auto\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"CC_B\" \"filename\" \"materials/correction/B.raw\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"CC_C\" }"
        );
        let entities = entities_from(text);
        let iter_blocks: Vec<_> = entities.iter().collect();
        assert_eq!(iter_blocks.len(), 6, "Entities::iter 共 6 块");

        let specs = color_correction_specs(entities.raw());
        let indices: Vec<usize> = specs.iter().map(|s| s.entity_index).collect();
        assert_eq!(indices, vec![2, 4, 5]);
        assert_eq!(
            specs.iter().map(|s| s.targetname.as_str()).collect::<Vec<_>>(),
            vec!["CC_A", "CC_B", "CC_C"]
        );
        for spec in &specs {
            assert_eq!(
                iter_blocks[spec.entity_index].prop("classname").unwrap(),
                "color_correction"
            );
        }
        let raw_blocks: Vec<&str> = RawEntityBlocks { rest: entities.raw() }.collect();
        assert_eq!(raw_blocks.len(), iter_blocks.len(), "原文与小写视图块数一致");
        for spec in &specs {
            assert!(
                raw_blocks[spec.entity_index].contains(&format!("\"{}\"", spec.targetname)),
                "entityIndex 应指向原文中的同一实体"
            );
        }
    }

    #[test]
    fn collect_skips_missing_or_invalid_luts_without_shifting_indexes() {
        let text = concat!(
            "{ \"classname\" \"worldspawn\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"good\" \"filename\" \"materials/correction/Good_Case.RAW\" \"maxweight\" \"0.5\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"missing\" \"filename\" \"materials/correction/missing.raw\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"short\" \"filename\" \"materials/correction/short.raw\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"error\" \"filename\" \"materials/correction/error.raw\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"nofile\" }\n",
            "{ \"classname\" \"color_correction\" \"targetname\" \"zero\" \"filename\" \"materials/correction/zero.raw\" }"
        );
        let valid = synthetic_lut();
        let lookups = std::cell::RefCell::new(Vec::<String>::new());
        let result = collect_from_text(text, |name| {
            lookups.borrow_mut().push(name.to_owned());
            match name {
                "materials/correction/Good_Case.RAW" => Ok(Some(valid.clone())),
                "materials/correction/short.raw" => Ok(Some(vec![0; LUT_BYTE_LEN - 1])),
                "materials/correction/error.raw" => Err("zip 损坏".to_owned()),
                "materials/correction/zero.raw" => Ok(Some(vec![0; LUT_BYTE_LEN])),
                _ => Ok(None),
            }
        });
        assert_eq!(
            lookups.borrow().iter().map(String::as_str).collect::<Vec<_>>(),
            vec![
                "materials/correction/Good_Case.RAW",
                "materials/correction/missing.raw",
                "materials/correction/short.raw",
                "materials/correction/error.raw",
                "materials/correction/zero.raw",
            ],
            "filename 原样交给 pak 查找；缺 filename 的实体不触发查找"
        );
        assert_eq!(
            result.iter().map(|e| e.entity_index).collect::<Vec<_>>(),
            vec![1, 6],
            "跳过的实体不占位，后续 entityIndex 不变"
        );
        assert_eq!(result[0].targetname, "good");
        assert_eq!(result[0].filename, "materials/correction/Good_Case.RAW");
        assert_eq!(result[0].maxweight, 0.5);
        assert_eq!(result[0].lut_base64, base64_encode(&valid));
        assert_eq!(result[1].targetname, "zero");
        assert_eq!(result[1].lut_base64.len(), 131_072);
    }

    #[test]
    fn serialized_entity_matches_camel_case_json_contract() {
        let entity = ColorCorrectionEntity {
            entity_index: 7,
            targetname: "cc1".to_owned(),
            filename: "materials/correction/White_Balance2.raw".to_owned(),
            maxweight: 1.0,
            fade_in_duration: 1.0,
            fade_out_duration: 0.5,
            minfalloff: -1.0,
            maxfalloff: -1.0,
            start_disabled: true,
            lut_base64: "Zm9vYmFy".to_owned(),
        };
        let json = serde_json::to_string(&entity).expect("序列化");
        assert_eq!(
            json,
            concat!(
                "{\"entityIndex\":7,\"targetname\":\"cc1\",",
                "\"filename\":\"materials/correction/White_Balance2.raw\",",
                "\"maxweight\":1.0,\"fadeInDuration\":1.0,\"fadeOutDuration\":0.5,",
                "\"minfalloff\":-1.0,\"maxfalloff\":-1.0,\"startDisabled\":true,",
                "\"lutBase64\":\"Zm9vYmFy\"}"
            )
        );
        let array = serde_json::to_string(&vec![entity]).expect("数组序列化");
        assert!(array.starts_with("[{\"entityIndex\":7,"), "顶层必须是数组");
    }

    /// 真实图冒烟：本地有 `test/maps/ze_grau_s3_2.bsp` 时走完整 Bsp::read + pak 查找链路。
    #[test]
    fn real_map_color_correction_entities_resolve_luts() {
        let path = std::path::Path::new("../../test/maps/ze_grau_s3_2.bsp");
        let Ok(bytes) = std::fs::read(path) else {
            return;
        };
        let bsp = Bsp::read(&bytes).expect("ze_grau_s3_2 应可解析");
        let entities = collect_color_corrections(&bsp);
        assert_eq!(entities.len(), 2);

        let cc1 = &entities[0];
        assert_eq!(cc1.entity_index, 194);
        assert_eq!(cc1.targetname, "cc1");
        assert_eq!(cc1.filename, "materials/correction/white_balance2.raw");
        assert_eq!(cc1.maxweight, 1.0);
        assert_eq!(cc1.fade_in_duration, 1.0);
        assert_eq!(cc1.fade_out_duration, 1.0);
        assert_eq!(cc1.minfalloff, -1.0);
        assert_eq!(cc1.maxfalloff, -1.0);
        assert!(cc1.start_disabled);

        let second = &entities[1];
        assert_eq!(second.entity_index, 269);
        assert_eq!(second.targetname, "st3_boss_hanten");
        assert_eq!(
            second.filename,
            "materials/correction/whitedark_hanten2.raw"
        );
        assert_eq!(second.fade_in_duration, 1.0);
        assert_eq!(second.fade_out_duration, 0.5);
        assert!(second.start_disabled);

        for entity in &entities {
            let ent = bsp
                .entities
                .iter()
                .nth(entity.entity_index)
                .expect("entityIndex 应落在 Entities::iter() 范围内");
            assert_eq!(ent.prop("classname").unwrap(), "color_correction");
            assert_eq!(entity.lut_base64.len(), 131_072);
        }
    }
}
