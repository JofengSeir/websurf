//! `move_rope` / `keyframe_rope` 自定义材质（如 `stringlight`、`kkorangebanner`、`kkpurplebanner`）提取与 GLB 打包。
//!
//! 扫描实体 lump 中全部非默认绳索材质，读取 pakfile 内 VMT 与 `$basetexture` VTF，
//! 解码成 PNG 写入 GLB buffer，并把元数据写入 `asset.extras.vbsp_rope_materials`，
//! 供渲染端把对应绳索绘制成带贴图、`$alphatest`/`$translucent` 与 `$color` 染色的丝带网格。
use crate::bsp_to_gltf_core::convert::pad_byte_vector;
use crate::bsp_to_gltf_core::Error;
use crate::vbsp::Bsp;
use gltf::json as gltf_json;
use gltf::json::image::MimeType;
use gltf::json::validation::USize64;
use gltf::json::{Index, Root};
use image::codecs::png::PngEncoder;
use image::{ColorType, DynamicImage, ImageEncoder};
use std::collections::BTreeSet;

const MAX_ROPE_MATERIALS: usize = 64;

pub struct RopeMaterialExport {
    pub name: String,
    pub image_index: u32,
    pub alpha_test: f32,
    pub translucent: bool,
    pub additive: bool,
    pub ignorez: bool,
    pub color: [f32; 3],
    pub rotate_deg: f32,
    pub scale: [f32; 2],
    pub tex_width: u32,
    pub tex_height: u32,
    pub frame_count: u32,
}

fn normalize_mat_name(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/").to_ascii_lowercase();
    while s.starts_with('/') {
        s.remove(0);
    }
    if let Some(stripped) = s.strip_prefix("materials/") {
        s = stripped.to_string();
    }
    if let Some(stripped) = s.strip_suffix(".vmt") {
        s = stripped.to_string();
    }
    s
}

fn is_default_cable(norm: &str) -> bool {
    norm.is_empty() || norm.starts_with("cable/cable") || norm.starts_with("cable/rope")
}

fn is_custom_sprite_model(norm: &str) -> bool {
    !norm.is_empty() && !norm.ends_with(".spr")
}

/// 从原始实体 lump 文本提取所有 `move_rope` / `keyframe_rope` 的自定义 `RopeMaterial`，
/// 以及 `env_sprite` / `env_sprite_clientside` 的非 `sprites/*` 自定义 VMT 名称。
fn collect_rope_material_names(ent_raw: &str) -> Vec<String> {
    let mut set = BTreeSet::new();
    for block in ent_raw.split('}') {
        let Some(start) = block.find('{') else { continue };
        let body = &block[start + 1..];
        let mut is_rope = false;
        let mut is_sprite = false;
        let mut rope_mat: Option<String> = None;
        let mut sprite_mat: Option<String> = None;
        for line in body.split(['\n', '\r']) {
            let mut quotes = line.split('"');
            let _ = quotes.next();
            let Some(k) = quotes.next() else { continue };
            let _ = quotes.next();
            let Some(v) = quotes.next() else { continue };
            if k.eq_ignore_ascii_case("classname") {
                if v.eq_ignore_ascii_case("move_rope") || v.eq_ignore_ascii_case("keyframe_rope") {
                    is_rope = true;
                } else if v.eq_ignore_ascii_case("env_sprite")
                    || v.eq_ignore_ascii_case("env_sprite_clientside")
                {
                    is_sprite = true;
                }
            } else if k.eq_ignore_ascii_case("ropematerial") {
                let norm = normalize_mat_name(v);
                if !is_default_cable(&norm) {
                    rope_mat = Some(norm);
                }
            } else if k.eq_ignore_ascii_case("model") {
                let norm = normalize_mat_name(v);
                if is_custom_sprite_model(&norm) {
                    sprite_mat = Some(norm);
                }
            }
        }
        if is_rope {
            if let Some(m) = rope_mat {
                set.insert(m);
            }
        } else if is_sprite {
            if let Some(m) = sprite_mat {
                set.insert(m);
            }
        }
    }
    set.into_iter().collect()
}

struct ParsedRopeVmt {
    basetexture: Option<String>,
    alpha_test: f32,
    translucent: bool,
    additive: bool,
    ignorez: bool,
    color: [f32; 3],
    rotate_deg: f32,
    scale: [f32; 2],
}

fn parse_color_vec(val: &str) -> Option<[f32; 3]> {
    let trimmed = val.trim();
    let is_byte_brace = trimmed.starts_with('{');
    let inner = trimmed.trim_matches(|c| c == '[' || c == ']' || c == '{' || c == '}');
    let nums: Vec<f32> = inner
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .collect();
    if nums.len() < 3 {
        return None;
    }
    let scale = if is_byte_brace || nums[0] > 1.0 || nums[1] > 1.0 || nums[2] > 1.0 {
        1.0 / 255.0
    } else {
        1.0
    };
    Some([
        (nums[0] * scale).clamp(0.0, 1.0),
        (nums[1] * scale).clamp(0.0, 1.0),
        (nums[2] * scale).clamp(0.0, 1.0),
    ])
}

fn parse_rope_vmt(vdf: &str) -> ParsedRopeVmt {
    let mut out = ParsedRopeVmt {
        basetexture: None,
        alpha_test: 0.0,
        translucent: false,
        additive: false,
        ignorez: false,
        color: [1.0, 1.0, 1.0],
        rotate_deg: 0.0,
        scale: [1.0, 1.0],
    };
    let mut alphatest_on = false;
    let mut alphatest_ref: Option<f32> = None;

    for raw in vdf.split(['\n', '\r']) {
        let line = match raw.find("//") {
            Some(i) => &raw[..i],
            None => raw,
        }
        .trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(first) = parts.next() else { continue };
        let key = first.trim_matches('"').to_ascii_lowercase();
        let rest = line.get(first.len()..).unwrap_or("").trim();
        let val = if let Some(s) = rest.strip_prefix('"') {
            match s.find('"') {
                Some(end) => &s[..end],
                None => s.trim_matches('"'),
            }
        } else {
            rest.split_whitespace().next().unwrap_or("")
        };

        match key.as_str() {
            "$basetexture" if out.basetexture.is_none() => {
                let v = val.replace('\\', "/").trim_matches('/').to_string();
                if !v.is_empty() {
                    out.basetexture = Some(v);
                }
            }
            "$alphatest" => {
                if !val.is_empty() && val != "0" {
                    alphatest_on = true;
                }
            }
            "$alphatestreference" => {
                if let Ok(v) = val.parse::<f32>() {
                    if v.is_finite() {
                        alphatest_ref = Some(v.clamp(0.05, 0.95));
                    }
                }
            }
            "$translucent" => {
                if !val.is_empty() && val != "0" {
                    out.translucent = true;
                }
            }
            "$additive" => {
                if !val.is_empty() && val != "0" {
                    out.additive = true;
                }
            }
            "$ignorez" => {
                if !val.is_empty() && val != "0" {
                    out.ignorez = true;
                }
            }
            "$color" => {
                if let Some(c) = parse_color_vec(val) {
                    out.color = c;
                }
            }
            "$basetexturetransform" => {
                let toks: Vec<&str> = val.split_whitespace().collect();
                let mut i = 0;
                while i < toks.len() {
                    if toks[i].eq_ignore_ascii_case("rotate") && i + 1 < toks.len() {
                        if let Ok(deg) = toks[i + 1].parse::<f32>() {
                            if deg.is_finite() {
                                out.rotate_deg = deg;
                            }
                        }
                        i += 2;
                    } else if toks[i].eq_ignore_ascii_case("scale") && i + 2 < toks.len() {
                        if let (Ok(sx), Ok(sy)) =
                            (toks[i + 1].parse::<f32>(), toks[i + 2].parse::<f32>())
                        {
                            if sx.is_finite() && sy.is_finite() && sx != 0.0 && sy != 0.0 {
                                out.scale = [sx, sy];
                            }
                        }
                        i += 3;
                    } else {
                        i += 1;
                    }
                }
            }
            _ => {}
        }
    }
    if alphatest_on {
        out.alpha_test = alphatest_ref.unwrap_or(0.5);
    }
    out
}

fn find_pack_file(bsp: &Bsp, rel_no_ext: &str, ext: &str) -> Option<Vec<u8>> {
    let norm = rel_no_ext.trim().replace('\\', "/");
    let mut clean = norm.trim_start_matches('/');
    if clean.get(..10).map_or(false, |s| s.eq_ignore_ascii_case("materials/")) {
        clean = &clean[10..];
    }
    if let Some(cut) = clean.len().checked_sub(ext.len()) {
        if clean.get(cut..).map_or(false, |s| s.eq_ignore_ascii_case(ext)) {
            clean = &clean[..cut];
        }
    }
    let lower = clean.to_lowercase();
    let candidates = [
        format!("materials/{clean}{ext}"),
        format!("materials/{lower}{ext}"),
        format!("materials/{}{ext}", clean.to_uppercase()),
        format!("materials\\{}{ext}", lower.replace('/', "\\")),
    ];
    for path in &candidates {
        if let Ok(Some(bytes)) = bsp.pack.get(path) {
            return Some(bytes);
        }
    }
    None
}

fn decode_vtf_rgba(vtf_bytes: &[u8]) -> Option<(DynamicImage, u32, u32, u32)> {
    let vtf = crate::texture_utils::from_bytes(vtf_bytes).ok()?;
    let frame_count = (vtf.header.frames as u32).clamp(1, 64);
    let first = vtf.highres_image.decode(0).ok()?.into_rgba8();
    let (w, h) = first.dimensions();
    if frame_count <= 1 || w == 0 || h == 0 {
        return Some((DynamicImage::ImageRgba8(first), 1, w, h));
    }
    let mut strip = image::RgbaImage::new(w * frame_count, h);
    let mut decoded_frames = 0u32;
    for frame in 0..frame_count {
        let img = if frame == 0 {
            first.clone()
        } else {
            match vtf.highres_image.decode(frame) {
                Ok(decoded) => decoded.into_rgba8(),
                Err(_) => break,
            }
        };
        if img.dimensions() != (w, h) {
            break;
        }
        image::imageops::overlay(&mut strip, &img, (frame * w) as i64, 0);
        decoded_frames += 1;
    }
    if decoded_frames <= 1 {
        return Some((DynamicImage::ImageRgba8(first), 1, w, h));
    }
    if decoded_frames < frame_count {
        let cropped = image::imageops::crop_imm(&strip, 0, 0, w * decoded_frames, h).to_image();
        return Some((DynamicImage::ImageRgba8(cropped), decoded_frames, w, h));
    }
    Some((DynamicImage::ImageRgba8(strip), frame_count, w, h))
}

pub fn collect_and_push_rope_materials(
    bsp: &Bsp,
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
) -> Vec<RopeMaterialExport> {
    let names = collect_rope_material_names(bsp.entities.raw());
    let mut exports = Vec::new();
    for name in names {
        if exports.len() >= MAX_ROPE_MATERIALS {
            break;
        }
        let Some(vmt_bytes) = find_pack_file(bsp, &name, ".vmt") else {
            continue;
        };
        let vdf_owned = String::from_utf8_lossy(&vmt_bytes);
        let vdf = vdf_owned.trim_start_matches('\u{feff}');
        let parsed = parse_rope_vmt(vdf);
        let Some(ref base_tex) = parsed.basetexture else {
            continue;
        };
        let Some(vtf_bytes) = find_pack_file(bsp, base_tex, ".vtf") else {
            continue;
        };
        let Some((img, frame_count, frame_w, frame_h)) = decode_vtf_rgba(&vtf_bytes) else {
            continue;
        };
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        let mut png_buf = Vec::new();
        if PngEncoder::new(&mut png_buf)
            .write_image(rgba.as_raw(), w, h, ColorType::Rgba8.into())
            .is_err()
        {
            continue;
        }

        let byte_offset = buffer.len() as u64;
        buffer.extend_from_slice(&png_buf);
        pad_byte_vector(buffer);
        let view_idx = gltf.buffer_views.len() as u32;
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(png_buf.len() as u64),
            byte_offset: Some(USize64(byte_offset)),
            byte_stride: None,
            target: None,
            name: Some(format!("rope_mat_{name}")),
            extensions: None,
            extras: Default::default(),
        });
        let img_idx = gltf.images.len() as u32;
        gltf.images.push(gltf_json::Image {
            buffer_view: Some(Index::new(view_idx)),
            mime_type: Some(MimeType("image/png".into())),
            name: Some(format!("rope_mat_{name}")),
            uri: None,
            extensions: None,
            extras: Default::default(),
        });

        exports.push(RopeMaterialExport {
            name,
            image_index: img_idx,
            alpha_test: parsed.alpha_test,
            translucent: parsed.translucent,
            additive: parsed.additive,
            ignorez: parsed.ignorez,
            color: parsed.color,
            rotate_deg: parsed.rotate_deg,
            scale: parsed.scale,
            tex_width: frame_w,
            tex_height: frame_h,
            frame_count,
        });
    }
    exports
}

pub fn inject_rope_materials_json(
    json: &str,
    items: &[RopeMaterialExport],
) -> Result<String, Error> {
    if items.is_empty() {
        return Ok(json.to_string());
    }
    let mut value: serde_json::Value = serde_json::from_str(json)
        .map_err(|e| Error::Other(format!("rope_materials 契约注入：GLB JSON 解析失败: {e}")))?;
    let Some(root) = value.as_object_mut() else {
        return Ok(json.to_string());
    };
    let asset = root
        .entry("asset")
        .or_insert_with(|| serde_json::json!({ "version": "2.0" }));
    let Some(asset_obj) = asset.as_object_mut() else {
        return Ok(json.to_string());
    };
    let extras = asset_obj
        .entry("extras")
        .or_insert_with(|| serde_json::json!({}));
    let Some(extras_obj) = extras.as_object_mut() else {
        return Ok(json.to_string());
    };
    let arr: Vec<serde_json::Value> = items
        .iter()
        .map(|it| {
            serde_json::json!({
                "name": it.name,
                "img": it.image_index,
                "alphaTest": it.alpha_test,
                "translucent": it.translucent,
                "additive": it.additive,
                "ignorez": it.ignorez,
                "color": it.color,
                "rotateDeg": it.rotate_deg,
                "scale": it.scale,
                "texWidth": it.tex_width,
                "texHeight": it.tex_height,
                "frameCount": it.frame_count,
            })
        })
        .collect();
    extras_obj.insert(
        "vbsp_rope_materials".to_string(),
        serde_json::Value::Array(arr),
    );
    serde_json::to_string(&value)
        .map_err(|e| Error::Other(format!("rope_materials 契约注入：GLB JSON 序列化失败: {e}")))
}
