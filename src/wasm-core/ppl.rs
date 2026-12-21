//! `prop_static` 的逐 texel 预烘焙光照图（`texelslighting_<idx>.ppl`）解析与图集打包。
//!
//! 对齐 Source `public/materialsystem/hardwaretexels.h` 的 `HardwareTexels::FileHeader_t`（v0）与
//! `MeshHeader_t` 布局。仅抽取 LOD0 块，并按自适应降 mip 的货架装箱合成为单张 RGB8 PNG 图集，
//! 使渲染端以共享材质一次采样、零重复网格完成渲染。

use std::collections::HashMap;

use gltf_json::image::MimeType;
use gltf_json::texture::Texture;
use gltf_json::validation::USize64;
use gltf_json::Index;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder};

/// 单张静态道具 lightmap 图集的边长上限、最大页数与单块最小边长。
const MAX_ATLAS_SIDE: u32 = 4096;
const MAX_ATLAS_PAGES: usize = 4;
const MIN_TILE_SIDE: u32 = 16;
/// 每个 tile 四周的 clamp 扩边像素数，避免线性过滤跨块渗色。
const TILE_PAD: u32 = 1;

/// 单个 `texelslighting_<idx>.ppl` 的 LOD0 原始 mip 链。
#[derive(Debug, Clone)]
pub struct PropTexelLightmap {
    pub checksum: u32,
    pub format: u32,
    pub width: u32,
    pub height: u32,
    raw_mips: Vec<u8>,
}

/// 打包后的单页静态道具 lightmap 图集（紧凑 RGB8）。
#[derive(Debug, Clone)]
pub struct PropLightmapPage {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    pub prop_count: usize,
}

/// 打包后的多页静态道具 lightmap 图集。
#[derive(Debug, Clone)]
pub struct PropLightmapAtlas {
    pub pages: Vec<PropLightmapPage>,
    pub prop_count: usize,
}

/// 单个静态道具在多页 lightmap 图集中的页索引与归一化 UV 子矩形 `[u0, v0, du, dv]`。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PropLightmapPlacement {
    pub page: u32,
    pub rect: [f32; 4],
}

fn read_i32(b: &[u8], off: usize) -> Option<i32> {
    b.get(off..off + 4)
        .map(|s| i32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn read_u32(b: &[u8], off: usize) -> Option<u32> {
    b.get(off..off + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

/// 支持的 Source `ImageFormat` 对应的每像素字节数。
fn format_bpp(format: u32) -> Option<usize> {
    match format {
        5 => Some(1),                 // I8
        2 | 3 => Some(3),             // RGB888 / BGR888
        0 | 1 | 10 | 12 => Some(4),   // RGBA8888 / ABGR8888 / BGRX8888 / BGRA8888
        _ => None,
    }
}

fn decode_pixel_rgb(format: u32, s: &[u8]) -> [u8; 3] {
    match format {
        5 => [s[0], s[0], s[0]],
        2 | 0 => [s[0], s[1], s[2]],
        3 | 10 | 12 => [s[2], s[1], s[0]],
        1 => [s[3], s[2], s[1]],
        _ => [0, 0, 0],
    }
}

/// 解析 `.ppl` 字节并取出 LOD0 块；结构异常、格式不支持或 mip0 全零时返回 `None`。
pub fn parse_ppl(bytes: &[u8]) -> Option<PropTexelLightmap> {
    if bytes.len() < 32 {
        return None;
    }
    let version = read_i32(bytes, 0)?;
    if version != 0 {
        return None;
    }
    let checksum = read_u32(bytes, 4)?;
    let format = read_u32(bytes, 8)?;
    let bpp = format_bpp(format)?;
    let mesh_count = read_i32(bytes, 12)?;
    if mesh_count <= 0 || mesh_count > 4096 {
        return None;
    }

    for k in 0..mesh_count as usize {
        let p = 32 + k * 32;
        let lod = read_u32(bytes, p)?;
        let offset = read_u32(bytes, p + 4)? as usize;
        let data_len = read_u32(bytes, p + 8)? as usize;
        let width = read_u32(bytes, p + 12)?;
        let height = read_u32(bytes, p + 16)?;
        if lod != 0 {
            continue;
        }
        if width == 0 || height == 0 || width > 4096 || height > 4096 {
            return None;
        }
        let mip0_bytes = (width as usize).checked_mul(height as usize)?.checked_mul(bpp)?;
        if data_len < mip0_bytes {
            return None;
        }
        let end = offset.checked_add(data_len)?;
        let raw = bytes.get(offset..end)?;
        let mip0 = &raw[..mip0_bytes];
        let has_nonzero = mip0.chunks_exact(bpp).any(|px| {
            let rgb = decode_pixel_rgb(format, px);
            rgb[0] != 0 || rgb[1] != 0 || rgb[2] != 0
        });
        if !has_nonzero {
            return None;
        }
        return Some(PropTexelLightmap {
            checksum,
            format,
            width,
            height,
            raw_mips: raw.to_vec(),
        });
    }
    None
}

impl PropTexelLightmap {
    /// 计算第 `mip` 层的尺寸 `(w, h)`（至少为 1）。
    pub fn mip_dims(&self, mip: u32) -> (u32, u32) {
        let mut w = self.width;
        let mut h = self.height;
        for _ in 0..mip {
            w = (w >> 1).max(1);
            h = (h >> 1).max(1);
        }
        (w, h)
    }

    /// 取出指定 `mip` 层的紧凑 RGB8 像素；超出可用链时回退到最粗可用层。
    pub fn mip_rgb(&self, mip: u32) -> Option<(u32, u32, Vec<u8>)> {
        let bpp = format_bpp(self.format)?;
        let mut w = self.width;
        let mut h = self.height;
        let mut off = 0usize;
        let mut last_valid: Option<(u32, u32, usize, usize)> = None;

        for level in 0..=mip {
            let len = (w as usize).checked_mul(h as usize)?.checked_mul(bpp)?;
            let end = off.checked_add(len)?;
            if end > self.raw_mips.len() {
                break;
            }
            last_valid = Some((w, h, off, end));
            if level == mip || (w == 1 && h == 1) {
                break;
            }
            off = end;
            w = (w >> 1).max(1);
            h = (h >> 1).max(1);
        }

        let (tw, th, start, end) = last_valid?;
        let slice = &self.raw_mips[start..end];
        let mut out = Vec::with_capacity((tw * th * 3) as usize);
        for px in slice.chunks_exact(bpp) {
            out.extend_from_slice(&decode_pixel_rgb(self.format, px));
        }
        Some((tw, th, out))
    }
}

struct PlacedSlot {
    entry_idx: usize,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

struct ShelfPageState {
    cur_x: u32,
    cur_y: u32,
    shelf_h: u32,
    used_w: u32,
    placed: Vec<PlacedSlot>,
}

impl ShelfPageState {
    fn new() -> Self {
        Self {
            cur_x: 0,
            cur_y: 0,
            shelf_h: 0,
            used_w: 0,
            placed: Vec::new(),
        }
    }

    fn try_place(&mut self, entry_idx: usize, tw: u32, th: u32, max_w: u32, max_h: u32) -> bool {
        let sw = tw + TILE_PAD * 2;
        let sh = th + TILE_PAD * 2;
        if sw > max_w || sh > max_h {
            return false;
        }
        let (mut cx, mut cy, mut shelf_h) = (self.cur_x, self.cur_y, self.shelf_h);
        if cx + sw > max_w {
            let Some(next_y) = cy.checked_add(shelf_h) else {
                return false;
            };
            cy = next_y;
            cx = 0;
            shelf_h = 0;
        }
        if cy + sh > max_h {
            return false;
        }
        self.placed.push(PlacedSlot {
            entry_idx,
            x: cx,
            y: cy,
            w: tw,
            h: th,
        });
        self.cur_x = cx + sw;
        self.cur_y = cy;
        self.shelf_h = shelf_h.max(sh);
        self.used_w = self.used_w.max(self.cur_x);
        true
    }
}

fn pack_shelves_multi(
    dims: &[(u32, u32)],
    max_w: u32,
    max_h: u32,
    max_pages: usize,
) -> Option<Vec<(Vec<PlacedSlot>, u32, u32)>> {
    let mut order: Vec<usize> = (0..dims.len()).collect();
    order.sort_by(|&a, &b| {
        dims[b]
            .1
            .cmp(&dims[a].1)
            .then_with(|| dims[b].0.cmp(&dims[a].0))
            .then_with(|| a.cmp(&b))
    });

    let mut pages: Vec<ShelfPageState> = Vec::new();
    for idx in order {
        let (tw, th) = dims[idx];
        let mut placed = false;
        for page in &mut pages {
            if page.try_place(idx, tw, th, max_w, max_h) {
                placed = true;
                break;
            }
        }
        if !placed {
            if pages.len() >= max_pages {
                return None;
            }
            let mut new_page = ShelfPageState::new();
            if !new_page.try_place(idx, tw, th, max_w, max_h) {
                return None;
            }
            pages.push(new_page);
        }
    }

    Some(
        pages
            .into_iter()
            .map(|p| {
                let used_h = p.cur_y + p.shelf_h;
                (p.placed, p.used_w, used_h)
            })
            .collect(),
    )
}

fn write_tile_with_clamp_border(
    atlas: &mut [u8],
    atlas_w: u32,
    slot_x: u32,
    slot_y: u32,
    tile_w: u32,
    tile_h: u32,
    rgb: &[u8],
) {
    let put = |buf: &mut [u8], x: u32, y: u32, c: [u8; 3]| {
        let o = ((y * atlas_w + x) * 3) as usize;
        buf[o] = c[0];
        buf[o + 1] = c[1];
        buf[o + 2] = c[2];
    };
    let sample = |x: u32, y: u32| -> [u8; 3] {
        let o = ((y * tile_w + x) * 3) as usize;
        [rgb[o], rgb[o + 1], rgb[o + 2]]
    };

    for y in 0..tile_h {
        let row_src = (y * tile_w * 3) as usize;
        let row_dst = (((slot_y + TILE_PAD + y) * atlas_w + slot_x + TILE_PAD) * 3) as usize;
        let row_bytes = (tile_w * 3) as usize;
        atlas[row_dst..row_dst + row_bytes].copy_from_slice(&rgb[row_src..row_src + row_bytes]);
        let left = sample(0, y);
        let right = sample(tile_w - 1, y);
        put(atlas, slot_x, slot_y + TILE_PAD + y, left);
        put(atlas, slot_x + TILE_PAD + tile_w, slot_y + TILE_PAD + y, right);
    }
    for x in 0..tile_w {
        let top = sample(x, 0);
        let bot = sample(x, tile_h - 1);
        put(atlas, slot_x + TILE_PAD + x, slot_y, top);
        put(atlas, slot_x + TILE_PAD + x, slot_y + TILE_PAD + tile_h, bot);
    }
    put(atlas, slot_x, slot_y, sample(0, 0));
    put(atlas, slot_x + TILE_PAD + tile_w, slot_y, sample(tile_w - 1, 0));
    put(atlas, slot_x, slot_y + TILE_PAD + tile_h, sample(0, tile_h - 1));
    put(
        atlas,
        slot_x + TILE_PAD + tile_w,
        slot_y + TILE_PAD + tile_h,
        sample(tile_w - 1, tile_h - 1),
    );
}

/// 将多个 static prop 的 `.ppl` 打包进多页 RGB8 图集（最多 4 页 4096×4096，超限时自适应降 mip）。
/// 返回 `(图集, prop_idx -> PropLightmapPlacement)`。
pub fn pack_prop_lightmaps(
    entries: &[(usize, PropTexelLightmap)],
) -> Option<(PropLightmapAtlas, HashMap<usize, PropLightmapPlacement>)> {
    if entries.is_empty() {
        return None;
    }
    let mut mips = vec![0u32; entries.len()];
    let mut dims: Vec<(u32, u32)> = entries
        .iter()
        .map(|(_, lm)| (lm.width, lm.height))
        .collect();

    let packed_pages = loop {
        if let Some(res) = pack_shelves_multi(&dims, MAX_ATLAS_SIDE, MAX_ATLAS_SIDE, MAX_ATLAS_PAGES)
        {
            break res;
        }
        let max_dim = dims
            .iter()
            .map(|&(w, h)| w.max(h))
            .filter(|&d| d > MIN_TILE_SIDE)
            .max()?;
        for (i, (_, lm)) in entries.iter().enumerate() {
            if dims[i].0.max(dims[i].1) == max_dim {
                mips[i] += 1;
                dims[i] = lm.mip_dims(mips[i]);
            }
        }
    };

    let mut pages = Vec::with_capacity(packed_pages.len());
    let mut rects = HashMap::with_capacity(entries.len());

    for (placed, used_w, used_h) in packed_pages {
        let page_idx = pages.len() as u32;
        let atlas_w = used_w.max(16).next_power_of_two().min(MAX_ATLAS_SIDE);
        let atlas_h = used_h.max(16).next_power_of_two().min(MAX_ATLAS_SIDE);
        let mut pixels = vec![0u8; (atlas_w as usize) * (atlas_h as usize) * 3];
        let mut page_prop_count = 0usize;

        for slot in placed {
            let (prop_idx, ref lm) = entries[slot.entry_idx];
            let Some((tw, th, rgb)) = lm.mip_rgb(mips[slot.entry_idx]) else {
                continue;
            };
            if tw == 0 || th == 0 || tw > slot.w || th > slot.h {
                continue;
            }
            write_tile_with_clamp_border(&mut pixels, atlas_w, slot.x, slot.y, tw, th, &rgb);
            rects.insert(
                prop_idx,
                PropLightmapPlacement {
                    page: page_idx,
                    rect: [
                        (slot.x + TILE_PAD) as f32 / atlas_w as f32,
                        (slot.y + TILE_PAD) as f32 / atlas_h as f32,
                        tw as f32 / atlas_w as f32,
                        th as f32 / atlas_h as f32,
                    ],
                },
            );
            page_prop_count += 1;
        }

        if page_prop_count > 0 {
            pages.push(PropLightmapPage {
                width: atlas_w,
                height: atlas_h,
                pixels,
                prop_count: page_prop_count,
            });
        }
    }

    if rects.is_empty() || pages.is_empty() {
        return None;
    }

    Some((
        PropLightmapAtlas {
            pages,
            prop_count: rects.len(),
        },
        rects,
    ))
}

/// 将静态道具多页 lightmap 图集逐页以 RGB8 PNG 写入 GLB，返回每页 `(texture_index, width, height, prop_count)`。
pub fn push_prop_lightmap_atlas_textures(
    buffer: &mut Vec<u8>,
    gltf: &mut gltf_json::Root,
    atlas: &PropLightmapAtlas,
) -> Result<Vec<(u32, u32, u32, usize)>, String> {
    if atlas.pages.is_empty() {
        return Ok(Vec::new());
    }
    let sampler_index = gltf.samplers.len() as u32;
    gltf.samplers.push(gltf_json::texture::Sampler {
        mag_filter: Some(gltf_json::validation::Checked::Valid(
            gltf_json::texture::MagFilter::Linear,
        )),
        min_filter: Some(gltf_json::validation::Checked::Valid(
            gltf_json::texture::MinFilter::Linear,
        )),
        wrap_s: gltf_json::validation::Checked::Valid(
            gltf_json::texture::WrappingMode::ClampToEdge,
        ),
        wrap_t: gltf_json::validation::Checked::Valid(
            gltf_json::texture::WrappingMode::ClampToEdge,
        ),
        name: Some("prop_lightmap_atlas_sampler".to_string()),
        extensions: None,
        extras: Default::default(),
    });

    let mut out = Vec::with_capacity(atlas.pages.len());
    for (page_idx, page) in atlas.pages.iter().enumerate() {
        let mut png_buf = Vec::new();
        let encoder =
            PngEncoder::new_with_quality(&mut png_buf, CompressionType::Fast, FilterType::Sub);
        encoder
            .write_image(
                &page.pixels,
                page.width,
                page.height,
                ColorType::Rgb8.into(),
            )
            .map_err(|e| format!("prop lightmap atlas 第 {page_idx} 页 PNG 编码失败: {e}"))?;

        let start = buffer.len() as u64;
        buffer.extend_from_slice(&png_buf);
        let byte_length = buffer.len() as u64 - start;
        while buffer.len() % 4 != 0 {
            buffer.push(0);
        }

        let name = if page_idx == 0 {
            "prop_lightmap_atlas".to_string()
        } else {
            format!("prop_lightmap_atlas_{page_idx}")
        };

        let view_index = gltf.buffer_views.len() as u32;
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(byte_length),
            byte_offset: Some(USize64(start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: Some(name.clone()),
            target: None,
        });

        let image_index = gltf.images.len() as u32;
        gltf.images.push(gltf_json::Image {
            buffer_view: Some(Index::new(view_index)),
            mime_type: Some(MimeType("image/png".into())),
            name: Some(name.clone()),
            uri: None,
            extensions: None,
            extras: Default::default(),
        });

        let texture_index = gltf.textures.len() as u32;
        gltf.textures.push(Texture {
            name: Some(name),
            sampler: Some(Index::new(sampler_index)),
            source: Index::new(image_index),
            extensions: None,
            extras: Default::default(),
        });
        out.push((texture_index, page.width, page.height, page.prop_count));
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_ppl(format: u32, w: u32, h: u32, mip0: &[u8], mip1: &[u8]) -> Vec<u8> {
        let mut out = vec![0u8; 512];
        out[0..4].copy_from_slice(&0i32.to_le_bytes());
        out[4..8].copy_from_slice(&0x1234_5678u32.to_le_bytes());
        out[8..12].copy_from_slice(&format.to_le_bytes());
        out[12..16].copy_from_slice(&1i32.to_le_bytes());
        out[32..36].copy_from_slice(&0u32.to_le_bytes());
        out[36..40].copy_from_slice(&512u32.to_le_bytes());
        let data_len = (mip0.len() + mip1.len()) as u32;
        out[40..44].copy_from_slice(&data_len.to_le_bytes());
        out[44..48].copy_from_slice(&w.to_le_bytes());
        out[48..52].copy_from_slice(&h.to_le_bytes());
        out.extend_from_slice(mip0);
        out.extend_from_slice(mip1);
        out
    }

    #[test]
    fn parses_i8_and_rgb888_with_mips() {
        let i8_bytes = build_ppl(5, 4, 4, &[20u8; 16], &[10u8; 4]);
        let lm = parse_ppl(&i8_bytes).expect("valid I8 ppl");
        assert_eq!(lm.checksum, 0x1234_5678);
        let (w0, h0, rgb0) = lm.mip_rgb(0).expect("mip0");
        assert_eq!((w0, h0), (4, 4));
        assert_eq!(&rgb0[0..3], &[20, 20, 20]);
        let (w1, h1, rgb1) = lm.mip_rgb(1).expect("mip1");
        assert_eq!((w1, h1), (2, 2));
        assert_eq!(&rgb1[0..3], &[10, 10, 10]);

        let rgb_bytes = build_ppl(2, 2, 2, &[10, 20, 30, 0, 0, 0, 0, 0, 0, 40, 50, 60], &[]);
        let lm2 = parse_ppl(&rgb_bytes).expect("valid RGB888 ppl");
        let (_, _, rgb) = lm2.mip_rgb(0).expect("mip0");
        assert_eq!(&rgb[0..3], &[10, 20, 30]);
        assert_eq!(&rgb[9..12], &[40, 50, 60]);
    }

    #[test]
    fn rejects_bad_version_and_all_zero() {
        let mut bad = build_ppl(5, 2, 2, &[1, 2, 3, 4], &[]);
        bad[0] = 1;
        assert!(parse_ppl(&bad).is_none());

        let zero = build_ppl(5, 2, 2, &[0, 0, 0, 0], &[]);
        assert!(parse_ppl(&zero).is_none());
    }

    #[test]
    fn packs_with_clamp_border_and_returns_rects() {
        let a = parse_ppl(&build_ppl(5, 4, 4, &[42u8; 16], &[])).unwrap();
        let b = parse_ppl(&build_ppl(2, 2, 2, &[10, 20, 30, 10, 20, 30, 10, 20, 30, 10, 20, 30], &[])).unwrap();
        let (atlas, rects) = pack_prop_lightmaps(&[(7, a), (9, b)]).expect("atlas");
        assert_eq!(atlas.prop_count, 2);
        assert_eq!(atlas.pages.len(), 1);
        assert_eq!(rects.len(), 2);
        let p7 = rects[&7];
        assert_eq!(p7.page, 0);
        assert!(p7.rect[2] > 0.0 && p7.rect[3] > 0.0);
        // 核对扩边像素已 clamp。
        assert_eq!(&atlas.pages[0].pixels[0..3], &[42, 42, 42]);
    }

    #[test]
    fn packs_into_multiple_pages_before_dropping_mips() {
        let mut entries = Vec::new();
        for i in 0..5usize {
            let lm = PropTexelLightmap {
                checksum: i as u32,
                format: 5,
                width: 1920,
                height: 1920,
                raw_mips: vec![128u8; 1920 * 1920],
            };
            entries.push((i, lm));
        }
        let (atlas, rects) = pack_prop_lightmaps(&entries).expect("multi-page atlas");
        assert!(atlas.pages.len() >= 2, "expected multiple pages, got {}", atlas.pages.len());
        assert_eq!(atlas.prop_count, 5);
        assert_eq!(rects.len(), 5);
        for i in 0..5usize {
            let p = rects[&i];
            let page = &atlas.pages[p.page as usize];
            assert_eq!((p.rect[2] * page.width as f32).round() as u32, 1920);
            assert_eq!((p.rect[3] * page.height as f32).round() as u32, 1920);
        }
    }
}
