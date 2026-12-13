//! BSP 内嵌局部 `env_cubemap`（`materials/maps/<map>/c<x>_<y>_<z>.vtf`）提取与 GLB 打包。
//!
//! Source 引擎把每个 `env_cubemap` 烘焙成 6 面（VTF 7.1–7.4 附带第 7 面球面回退）32×32 DXT1/DXT5 VTF，
//! 并以世界坐标命名放进 pakfile。本模块在 GLB 导出阶段把 LDR cubemap 解码成 `6*W × H` PNG 条带写入
//! GLB 二进制缓冲，并把坐标与图像索引注入 `asset.extras.vbsp_cubemaps`，供渲染端按最近邻绑定局部反射。
use crate::bsp_to_gltf_core::convert::{map_coords, pad_byte_vector};
use crate::bsp_to_gltf_core::Error;
use crate::texture_utils::image::ImageFormat;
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
        _ => None,
    }
}

/// 把一张 LDR cubemap VTF 解码成 `6*W × H` RGBA8 横向条带（Three.js `[px,nx,py,ny,pz,nz]` 顺序）。
fn decode_cubemap_strip(vtf_bytes: &[u8]) -> Option<(u32, Vec<u8>)> {
    let vtf = VTF::read(vtf_bytes).ok()?;
    let hdr = &vtf.header;
    if (hdr.flags & VTF_FLAG_ENVMAP) == 0 {
        return None;
    }
    let w = hdr.width as usize;
    let h = hdr.height as usize;
    if w == 0 || w != h || w > 256 {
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

    let strip_w = w * 6;
    let mut strip = vec![0u8; strip_w * h * 4];
    for (slot, &src_face) in SOURCE_TO_THREE_FACE.iter().enumerate() {
        let src = &faces[src_face];
        for row in 0..h {
            let src_off = row * w * 4;
            let dst_off = (row * strip_w + slot * w) * 4;
            strip[dst_off..dst_off + w * 4].copy_from_slice(&src[src_off..src_off + w * 4]);
        }
    }
    Some((w as u32, strip))
}

/// 扫描 BSP pakfile 内嵌的 LDR cubemap，将 PNG 条带写入 GLB buffer 并返回元数据列表。
pub fn collect_and_push_cubemaps(
    bsp: &Bsp,
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
) -> Vec<CubemapExport> {
    let zip = bsp.pack.clone().into_zip();
    let entries: Vec<(String, Option<[f32; 3]>)> = {
        let Ok(guard) = zip.lock() else {
            return Vec::new();
        };
        let mut list: Vec<(String, Option<[f32; 3]>)> = guard
            .file_names()
            .filter_map(|name| parse_cubemap_path(name).map(|pos| (name.to_string(), pos)))
            .collect();
        list.sort_by(|a, b| a.0.cmp(&b.0));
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
                "img": c.image_index,
                "size": c.size,
            })
        })
        .collect();
    extras_obj.insert("vbsp_cubemaps".to_string(), serde_json::Value::Array(items));
    serde_json::to_string(&value)
        .map_err(|e| Error::Other(format!("cubemaps 契约注入：GLB JSON 序列化失败: {e}")))
}
