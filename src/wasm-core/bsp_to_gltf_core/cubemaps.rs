//! BSP 内嵌局部 `env_cubemap`（`materials/maps/<map>/c<x>_<y>_<z>.vtf`）提取与 GLB 打包。
//!
//! Source 引擎把每个 `env_cubemap` 烘焙成 6 面（VTF 7.1–7.4 附带第 7 面球面回退）32×32 DXT1/DXT5 VTF，
//! 并以世界坐标命名放进 pakfile。本模块在 GLB 导出阶段把 LDR cubemap 解码成 `6*W × H` PNG 条带写入
//! GLB 二进制缓冲，并把坐标与图像索引注入 `asset.extras.vbsp_cubemaps`，供渲染端按最近邻绑定局部反射。
use crate::bsp_to_gltf_core::convert::{map_coords, pad_byte_vector};
use crate::bsp_to_gltf_core::Error;
use crate::texture_utils::image::{f16_to_f32, hdr_to_srgb_u8, ImageFormat};
use crate::texture_utils::vtf::VTF;
use crate::vbsp::Bsp;
use gltf::json as gltf_json;
use gltf::json::image::MimeType;
use gltf::json::validation::USize64;
use gltf::json::{Index, Root};
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use texpresso::Format;

/// 单张地图最多打包的局部 cubemap 数量上限（32×32×6 PNG 约 3–5 KB/张，64 张 < 300 KB）。
const MAX_LOCAL_CUBEMAPS: usize = 64;

/// VTF 头部 `TEXTUREFLAGS_ENVMAP` 位（0x4000）。
const VTF_FLAG_ENVMAP: u32 = 0x4000;

/// Source cubemap 面序 `[0=rt, 1=lf, 2=bk, 3=ft, 4=up, 5=dn]` → Three.js `[px, nx, py, ny, pz, nz]`。
const SOURCE_TO_THREE_FACE: [usize; 6] = [1, 0, 4, 5, 3, 2];

/// 写入 `asset.extras.vbsp_cubemaps` 的单条局部 cubemap 元数据。
pub struct CubemapExport {
    /// `map_coords` 变换后的位置（Root 局部空间）；`None` 表示 `cubemapdefault.vtf` 兜底。
    pub pos: Option<[f32; 3]>,
    pub path: Option<String>,
    pub image_index: u32,
    pub size: u32,
}

/// 从 `materials/maps/<map>/c<x>_<y>_<z>.vtf` 解析 Source 世界坐标；跳过 `.hdr.vtf`。
fn parse_cubemap_path(path: &str) -> Option<Option<[f32; 3]>> {
    let norm = path.replace('\\', "/");
    let low = norm.to_ascii_lowercase();
    if !low.starts_with("materials/maps/") || !low.ends_with(".vtf") || low.ends_with(".hdr.vtf") {
        return None;
    }
    let file = low.rsplit('/').next()?;
    if file == "cubemapdefault.vtf" {
        return Some(None);
    }
    let stem = file.strip_prefix('c')?.strip_suffix(".vtf")?;
    let mut parts = stem.split('_');
    let x: f32 = parts.next()?.parse().ok()?;
    let y: f32 = parts.next()?.parse().ok()?;
    let z: f32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(Some([x, y, z]))
}

/// 解码单个 cubemap 面（mip 0）为 `w × h × 4` RGBA8。
fn decode_cubemap_face(fmt: &ImageFormat, bytes: &[u8], w: usize, h: usize) -> Option<Vec<u8>> {
    match fmt {
        ImageFormat::Dxt1 | ImageFormat::Dxt1Onebitalpha => {
            let mut out = vec![0u8; w * h * 4];
            Format::Bc1.decompress(bytes, w, h, &mut out);
            Some(out)
        }
        ImageFormat::Dxt3 => {
            let mut out = vec![0u8; w * h * 4];
            Format::Bc2.decompress(bytes, w, h, &mut out);
            Some(out)
        }
        ImageFormat::Dxt5 => {
            let mut out = vec![0u8; w * h * 4];
            Format::Bc3.decompress(bytes, w, h, &mut out);
            Some(out)
        }
        ImageFormat::Rgba8888 if bytes.len() == w * h * 4 => Some(bytes.to_vec()),
        ImageFormat::Bgra8888 if bytes.len() == w * h * 4 => {
            let mut out = bytes.to_vec();
            for px in out.chunks_exact_mut(4) {
                px.swap(0, 2);
            }
            Some(out)
        }
        ImageFormat::Rgb888 if bytes.len() == w * h * 3 => {
            let mut out = Vec::with_capacity(w * h * 4);
            for px in bytes.chunks_exact(3) {
                out.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
            Some(out)
        }
        ImageFormat::Bgr888 if bytes.len() == w * h * 3 => {
            let mut out = Vec::with_capacity(w * h * 4);
            for px in bytes.chunks_exact(3) {
                out.extend_from_slice(&[px[2], px[1], px[0], 255]);
            }
            Some(out)
        }
        ImageFormat::Rgb565 if bytes.len() == w * h * 2 => {
            let mut out = Vec::with_capacity(w * h * 4);
            for px in bytes.chunks_exact(2) {
                let v = u16::from_le_bytes([px[0], px[1]]);
                let r5 = ((v >> 11) & 0x1F) as u8;
                let g6 = ((v >> 5) & 0x3F) as u8;
                let b5 = (v & 0x1F) as u8;
                out.extend_from_slice(&[
                    (r5 << 3) | (r5 >> 2),
                    (g6 << 2) | (g6 >> 4),
                    (b5 << 3) | (b5 >> 2),
                    255,
                ]);
            }
            Some(out)
        }
        ImageFormat::Rgba16161616f if bytes.len() == w * h * 8 => {
            let mut out = Vec::with_capacity(w * h * 4);
            for px in bytes.chunks_exact(8) {
                let r = f16_to_f32(u16::from_le_bytes([px[0], px[1]]));
                let g = f16_to_f32(u16::from_le_bytes([px[2], px[3]]));
                let b = f16_to_f32(u16::from_le_bytes([px[4], px[5]]));
                // Source HDR cubemap（Rgba16161616f）的 A 通道通常未用且为 0.0；
                // cubemap 恒为不透明，必须强制 A=255，否则浏览器 Canvas 2D drawImage 会按 alpha=0 把整张天空盒画成纯黑。
                out.extend_from_slice(&[
                    hdr_to_srgb_u8(r),
                    hdr_to_srgb_u8(g),
                    hdr_to_srgb_u8(b),
                    255,
                ]);
            }
            Some(out)
        }
        _ => None,
    }
}

/// 把一张 cubemap VTF 解码成 `6*W × H` RGBA8 横向条带（Three.js `[px,nx,py,ny,pz,nz]` 顺序）。
fn decode_cubemap_strip(vtf_bytes: &[u8]) -> Option<(u32, Vec<u8>)> {
    decode_cubemap_strip_capped(vtf_bytes, 256, 256)
}

/// 通用 cubemap VTF 解码：允许更大源分辨率（如 `WindowImposter` 的 1024×1024 HDR cubemap），
/// 当源边长超过 `cap_out_size` 时用箱式 2× 下采样到不超过 `cap_out_size`（保证横向条带 `6*W <= 4096`）。
pub(crate) fn decode_cubemap_strip_raw(
    vtf_bytes: &[u8],
    max_src_size: usize,
    cap_out_size: usize,
) -> Option<(u32, Vec<u8>)> {
    decode_cubemap_strip_inner(vtf_bytes, max_src_size, cap_out_size, false)
}

pub(crate) fn decode_cubemap_strip_capped(
    vtf_bytes: &[u8],
    max_src_size: usize,
    cap_out_size: usize,
) -> Option<(u32, Vec<u8>)> {
    decode_cubemap_strip_inner(vtf_bytes, max_src_size, cap_out_size, true)
}

fn decode_cubemap_strip_inner(
    vtf_bytes: &[u8],
    max_src_size: usize,
    cap_out_size: usize,
    permute_to_yup: bool,
) -> Option<(u32, Vec<u8>)> {
    let vtf = VTF::read(vtf_bytes).ok()?;
    let hdr = &vtf.header;
    if (hdr.flags & VTF_FLAG_ENVMAP) == 0 {
        return None;
    }
    let w = hdr.width as usize;
    let h = hdr.height as usize;
    if w == 0 || w != h || w > max_src_size {
        return None;
    }
    let fmt = &hdr.highres_image_format;
    let face_size = fmt.frame_size(w as u32, h as u32).ok()? as usize;
    if face_size == 0 {
        return None;
    }

    let mut mip_sum: usize = 0;
    for m in 0..hdr.mipmap_count as u32 {
        let mw = (w as u32).checked_shr(m).unwrap_or(0).max(1);
        let mh = (h as u32).checked_shr(m).unwrap_or(0).max(1);
        mip_sum = mip_sum.checked_add(fmt.frame_size(mw, mh).ok()? as usize)?;
    }
    let rem = vtf_bytes.len().saturating_sub(hdr.header_size as usize);
    let num_faces: usize = if hdr.version[0] == 7 && hdr.version[1] < 5 && rem >= mip_sum.saturating_mul(7) {
        7
    } else {
        6
    };
    let mip0_total = num_faces.checked_mul(face_size)?;
    if vtf_bytes.len() < mip0_total {
        return None;
    }
    let mip0_start = vtf_bytes.len() - mip0_total;

    let mut faces: Vec<Vec<u8>> = Vec::with_capacity(6);
    for f in 0..6 {
        let start = mip0_start + f * face_size;
        let slice = vtf_bytes.get(start..start + face_size)?;
        faces.push(decode_cubemap_face(fmt, slice, w, h)?);
    }

    let mut out_w = w;
    while out_w > cap_out_size && out_w % 2 == 0 {
        let next = out_w / 2;
        for face in &mut faces {
            let mut down = vec![0u8; next * next * 4];
            for y in 0..next {
                for x in 0..next {
                    let i00 = ((y * 2) * out_w + (x * 2)) * 4;
                    let i10 = i00 + 4;
                    let i01 = ((y * 2 + 1) * out_w + (x * 2)) * 4;
                    let i11 = i01 + 4;
                    let dst = (y * next + x) * 4;
                    for c in 0..4 {
                        let sum = face[i00 + c] as u16
                            + face[i10 + c] as u16
                            + face[i01 + c] as u16
                            + face[i11 + c] as u16;
                        down[dst + c] = ((sum + 2) / 4) as u8;
                    }
                }
            }
            *face = down;
        }
        out_w = next;
    }

    let strip_w = out_w * 6;
    let mut strip = vec![0u8; strip_w * out_w * 4];
    let order: [usize; 6] = if permute_to_yup {
        SOURCE_TO_THREE_FACE
    } else {
        [0, 1, 2, 3, 4, 5]
    };
    for (slot, &src_face) in order.iter().enumerate() {
        let src = &faces[src_face];
        for row in 0..out_w {
            let src_off = row * out_w * 4;
            let dst_off = (row * strip_w + slot * out_w) * 4;
            strip[dst_off..dst_off + out_w * 4].copy_from_slice(&src[src_off..src_off + out_w * 4]);
        }
    }
    // 所有 cubemap 面均恒为不透明，统一把 A 通道置 255（避免 DXT5/RGBA8888/FP16 的 0 alpha 在 drawImage 切片时变纯黑）。
    for px in strip.chunks_exact_mut(4) {
        px[3] = 255;
    }
    Some((out_w as u32, strip))
}

/// 扫描 BSP pakfile 内嵌的 LDR cubemap，将 PNG 条带写入 GLB buffer 并返回元数据列表。
pub fn collect_and_push_cubemaps(
    bsp: &Bsp,
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
) -> Vec<CubemapExport> {
    // 只打包实际引用的命名反射图，不能把它们当作全图默认探针。
    let named: std::collections::HashSet<String> = gltf.materials.iter().filter_map(|m| {
        let raw = m.extras.as_ref()?.get();
        if !raw.contains("vbsp_envmap_path") { return None; }
        let obj: serde_json::Value = serde_json::from_str(raw).ok()?;
        Some(obj.get("vbsp_envmap_path")?.as_str()?.to_owned())
    }).collect();
    let zip = bsp.pack.clone().into_zip();
    let entries: Vec<(String, Option<[f32; 3]>)> = {
        let Ok(guard) = zip.lock() else {
            return Vec::new();
        };
        let mut list: Vec<(String, Option<[f32; 3]>)> = guard
            .file_names()
            .filter_map(|name| {
                let pos = parse_cubemap_path(name);
                (pos.is_some() || named.contains(&name.to_ascii_lowercase()))
                    .then(|| (name.to_owned(), pos.flatten()))
            })
            .collect();
        list.sort_by_cached_key(|(name, _)| (!named.contains(&name.to_ascii_lowercase()), name.clone()));
        list
    };

    let mut exports: Vec<CubemapExport> = Vec::new();
    for (name, src_pos) in entries {
        if exports.len() >= MAX_LOCAL_CUBEMAPS {
            break;
        }
        let Ok(Some(vtf_bytes)) = bsp.pack.get(&name) else {
            continue;
        };
        let Some((size, strip_rgba)) = decode_cubemap_strip(&vtf_bytes) else {
            continue;
        };

        let mut png_buf = Vec::new();
        let encoder = PngEncoder::new(&mut png_buf);
        if encoder
            .write_image(&strip_rgba, size * 6, size, ColorType::Rgba8.into())
            .is_err()
        {
            continue;
        }

        let buffer_start = buffer.len() as u64;
        buffer.extend_from_slice(&png_buf);
        let byte_length = buffer.len() as u64 - buffer_start;
        pad_byte_vector(buffer);

        let view_index = gltf.buffer_views.len() as u32;
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(byte_length),
            byte_offset: Some(USize64(buffer_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: Some(format!("cubemap_{}", exports.len())),
            target: None,
        });

        let image_index = gltf.images.len() as u32;
        gltf.images.push(gltf_json::Image {
            buffer_view: Some(Index::new(view_index)),
            mime_type: Some(MimeType("image/png".into())),
            name: Some(format!("cubemap_{}", exports.len())),
            uri: None,
            extensions: None,
            extras: Default::default(),
        });

        exports.push(CubemapExport {
            path: named.get(&name.to_ascii_lowercase()).cloned(),
            pos: src_pos.map(map_coords),
            image_index,
            size,
        });
    }
    exports
}

/// 将局部 cubemap 清单注入 `asset.extras.vbsp_cubemaps`。
pub fn inject_cubemaps_json(json: &str, cubemaps: &[CubemapExport]) -> Result<String, Error> {
    if cubemaps.is_empty() {
        return Ok(json.to_string());
    }
    let mut value: serde_json::Value = serde_json::from_str(json)
        .map_err(|e| Error::Other(format!("cubemaps 契约注入：GLB JSON 解析失败: {e}")))?;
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
    let items: Vec<serde_json::Value> = cubemaps
        .iter()
        .map(|c| {
            serde_json::json!({
                "pos": c.pos,
                "path": c.path,
                "img": c.image_index,
                "size": c.size,
            })
        })
        .collect();
    extras_obj.insert("vbsp_cubemaps".to_string(), serde_json::Value::Array(items));
    serde_json::to_string(&value)
        .map_err(|e| Error::Other(format!("cubemaps 契约注入：GLB JSON 序列化失败: {e}")))
}
