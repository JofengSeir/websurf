//! VTF 图像数据层：[`VTFImage`]（VTF 里一张图——低清图或高清帧——的字节视图）与像素格式桥接。
//!
//! 上游：`texture_utils/mod.rs` 的 `from_bytes` 组装 [`VTFImage`]——头来自 [`super::vtf`]，
//! 字节切片借用整份 VTF 缓冲（本文件不读文件、不持有缓冲）；帧的字节定位消费 `vtf.rs`
//! 的 `get_offset`。
//! 下游：`get_frame` / `decode` 产像素数据，`mod.rs` 据此得到 `DynamicImage` 再交调用方编 PNG。
//!
//! 职责：① [`ImageFormat`] 描述 VTF 像素格式（判别值来自 VTF 头，`TryFromPrimitive` 兜异常值），
//! 块压缩类经 `texpresso` 解成 RGBA8（`decode_dxt`）；② BGR(A) → RGB(A) 通道重排；
//! ③ 帧级只读访问——`bytes`/`offset` 私有，取像素只能走 `get_frame` / `decode`。
use crate::texture_utils::vtf::VTFHeader;
use crate::texture_utils::vtf::get_offset;
use crate::texture_utils::Error;
pub use image::{DynamicImage, ImageBuffer, Pixel};
use num_enum::TryFromPrimitive;
use std::ops::Deref;
use std::vec::Vec;
use texpresso::Format;

/// VTF 里一张图（低清图或高清图）的视图：头 + 格式 + 图幅 + 借用的字节切片 + 起始偏移。
///
/// `bytes` 与 `offset` 私有，取像素只能经 `get_frame` / `decode`；`header` 是整份头的克隆
/// （帧偏移计算要用到 `mipmap_count` / `frames` / `depth`）。
#[derive(Debug)]
pub struct VTFImage<'a> {
    /// 整份 VTF 头的克隆（低清图与高清图各持一份）。
    pub header: VTFHeader,
    /// 这张图的像素格式。
    pub format: ImageFormat,
    /// 图宽（像素）。低清图由头里的 `u8` 字段加宽而来。
    pub width: u16,
    /// 图高（像素）。
    pub height: u16,
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> VTFImage<'a> {
    /// 组装一个视图。`offset` 是这张图在 `bytes` 里的起始字节位置。
    ///
    /// 不做任何校验：`offset` 越界、格式与实际数据不符都留到 `get_frame` / `decode` 暴露。
    pub fn new(
        header: VTFHeader,
        format: ImageFormat,
        width: u16,
        height: u16,
        bytes: &'a [u8],
        offset: usize,
    ) -> VTFImage<'a> {
        VTFImage {
            header,
            format,
            width,
            height,
            bytes,
            offset,
        }
    }

    /// 取第 `frame` 帧的**原始字节**（未解码），长度 = `frame_size(width, height)`。
    ///
    /// 起始位置 = 本视图的 `offset` + `get_offset(header, format, frame, 0, 0, 0)`，
    /// 即 face / slice / mip 层都取 0。格式不支持时返回 `Err`；**切片越界时返回
    /// `Err(InvalidImageData)`，不 panic**——损坏或截断的 VTF 字节可能短于头部声明的长度，
    /// 越界切片在 wasm 里会变成 `unreachable`，把调用方「先 crate、再本模块」的两路回退整条打断。
    pub fn get_frame(&self, frame: u32) -> Result<&[u8], Error> {
        self.get_mip_bytes(frame, 0)
    }

    /// 取第 `frame` 帧第 `mip_level` 层的**原始字节**（未解码）。
    pub fn get_mip_bytes(&self, frame: u32, mip_level: u32) -> Result<&[u8], Error> {
        let mw = (self.width as u32).checked_shr(mip_level).unwrap_or(0).max(1);
        let mh = (self.height as u32).checked_shr(mip_level).unwrap_or(0).max(1);
        let frame_size = self.format.frame_size(mw, mh)? as usize;
        let base: usize =
            self.offset + get_offset(&self.header, &self.format, frame, 0, 0, mip_level as i32)? as usize;
        let end = base.checked_add(frame_size).ok_or(Error::InvalidImageData)?;
        self.bytes.get(base..end).ok_or(Error::InvalidImageData)
    }

    /// 用 `texpresso` 把一块 BC 数据解成 `width × height × 4` 的 **RGBA8** 缓冲。
    ///
    /// 输出固定 4 通道，与 `variant` 是 BC1 还是 BC2/BC3 无关。不校验 `bytes` 长度，也不
    /// 校验它是否真的是 `variant` 对应的块数据。
    fn decode_dxt(&self, bytes: &[u8], variant: Format) -> Result<Vec<u8>, Error> {
        let mut output: Vec<u8> = vec![0; self.width as usize * self.height as usize * 4];
        variant.decompress(
            bytes,
            self.width as usize,
            self.height as usize,
            &mut output,
        );
        Ok(output)
    }

    /// 把裸缓冲按 `width × height` 包成 `DynamicImage`。
    ///
    /// `ImageBuffer::from_raw` 返回 `None`（缓冲长度不足以放下这么多像素）时给
    /// `InvalidImageData`。像素类型与容器由调用点传进来的构造函数决定
    /// （`DynamicImage::ImageRgba8` → `Rgba<u8>`，`ImageRgb8` → `Rgb<u8>`）。
    fn image_from_buffer<P, Container, F>(
        &self,
        buffer: Container,
        format: F,
    ) -> Result<DynamicImage, Error>
    where
        P: Pixel + 'static,
        P::Subpixel: 'static,
        Container: Deref<Target = [P::Subpixel]>,
        F: FnOnce(ImageBuffer<P, Container>) -> DynamicImage,
    {
        ImageBuffer::from_raw(self.width as u32, self.height as u32, buffer)
            .map(format)
            .ok_or(Error::InvalidImageData)
    }

    /// 解码第 `frame` 帧为 `DynamicImage`。
    ///
    /// 有分支的格式共 12 个：
    /// - `Dxt1` 与 `Dxt1Onebitalpha` → BC1、`Dxt3` → BC2、`Dxt5` → BC3，结果都是 RGBA8；
    /// - `Rgba8888` 原样按 RGBA8；`Rgb888` 原样按 RGB8；
    /// - `Bgr888` 按 3 字节块交换 B/R（`convert_bgr`）后按 `ImageRgb8` 解释，缓冲与像素类型
    ///   恰好匹配；
    /// - `Bgra8888` 按 4 字节块交换 B/R（`convert_bgra`，得到 RGBA 布局）后按 **`ImageRgba8`**
    ///   解释——4 通道缓冲不能配 `ImageRgb8`：`ImageBuffer::from_raw` 只查「够用」不查「恰好」，
    ///   多出的 25% 容量会滞留容器，PNG 编码按 `color()` 算期望长度即 panic；
    /// - `Bgrx8888` 同样交换 B/R，并把未使用的 X 字节置为不透明 255；
    /// - `Ia88`（2 B/像素、`[I][A]`）与 `Bgra4444`（小端 u16、位序 `A4R4G4B4`、4 位按 `v*17` 展宽）
    ///   各有一臂，输出同为 RGBA8；
    /// - `I8`（1 B/像素灰度）与 `Uv88`（2 B/像素 `[U][V]`，中值 128 表示 0）各有一臂：前者
    ///   r=g=b=I、a=255，后者 r=U、g=V、b=128、a=255。两者都只是**近似**呈现，目的是让这两类贴图
    ///   落成占位色；
    /// - 其余格式（未列表的全部）→ `UnsupportedImageFormat`。
    ///
    /// 不做：不选 mip 层（固定 0）、不做色彩空间转换、不处理 Bluescreen 变体。
    pub fn decode(&self, frame: u32) -> Result<DynamicImage, Error> {
        let bytes = self.get_frame(frame)?;
        match self.format {
            ImageFormat::Dxt1 => {
                let buf = self.decode_dxt(bytes, Format::Bc1)?;
                self.image_from_buffer(buf, DynamicImage::ImageRgba8)
            }
            ImageFormat::Dxt1Onebitalpha => {
                let buf = self.decode_dxt(bytes, Format::Bc1)?;
                self.image_from_buffer(buf, DynamicImage::ImageRgba8)
            }
            ImageFormat::Dxt3 => {
                let buf = self.decode_dxt(bytes, Format::Bc2)?;
                self.image_from_buffer(buf, DynamicImage::ImageRgba8)
            }
            ImageFormat::Dxt5 => {
                let buf = self.decode_dxt(bytes, Format::Bc3)?;
                self.image_from_buffer(buf, DynamicImage::ImageRgba8)
            }
            ImageFormat::Rgba8888 => {
                self.image_from_buffer(bytes.to_vec(), DynamicImage::ImageRgba8)
            }
            ImageFormat::Rgb888 => self.image_from_buffer(bytes.to_vec(), DynamicImage::ImageRgb8),
            ImageFormat::Bgr888 => {
                let mut bgr = bytes.to_vec();
                convert_bgr(&mut bgr);
                self.image_from_buffer(bgr, DynamicImage::ImageRgb8)
            }
            ImageFormat::Bgra8888 => {
                let mut bgra = bytes.to_vec();
                convert_bgra(&mut bgra);
                self.image_from_buffer(bgra, DynamicImage::ImageRgba8)
            }
            // `Bgrx8888`：4 字节/像素，内存序 B,G,R,X；X 是填充字节不是 alpha。
            ImageFormat::Bgrx8888 => {
                let mut bgrx = bytes.to_vec();
                convert_bgra(&mut bgrx);
                for px in bgrx.chunks_exact_mut(4) {
                    px[3] = 255;
                }
                self.image_from_buffer(bgrx, DynamicImage::ImageRgba8)
            }
            // `Abgr8888`（判别值 1）：4 字节/像素，**内存序 A,B,G,R** —— 与 `Bgra8888` 不是
            // 同一件事（后者是 B,G,R,A）。整像素反转即得 RGBA8。
            ImageFormat::Abgr8888 => {
                let mut abgr = bytes.to_vec();
                for px in abgr.chunks_exact_mut(4) {
                    px.reverse();
                }
                self.image_from_buffer(abgr, DynamicImage::ImageRgba8)
            }
            // `Argb8888`（判别值 11）：4 字节/像素，**内存序 A,R,G,B**，左旋一个字节即得 RGBA8。
            ImageFormat::Argb8888 => {
                let mut argb = bytes.to_vec();
                for px in argb.chunks_exact_mut(4) {
                    px.rotate_left(1);
                }
                self.image_from_buffer(argb, DynamicImage::ImageRgba8)
            }
            // `Ia88`：2 字节/像素（8 位强度 + 8 位 alpha），字节序 `[I][A]`（同 D3D `A8L8`）。
            // 输出统一成 RGBA8（r=g=b=I），与其余分支同一容器口径。
            ImageFormat::Ia88 => {
                let n = self.width as usize * self.height as usize;
                let mut rgba = Vec::with_capacity(n * 4);
                for px in bytes.chunks_exact(2).take(n) {
                    rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
                self.image_from_buffer(rgba, DynamicImage::ImageRgba8)
            }
            // `Bgra4444`：2 字节/像素的小端 u16、4 位/通道，位序同 D3D `A4R4G4B4`
            // （bit0-3=B、4-7=G、8-11=R、12-15=A）。4 位按 `v * 17` 展成 8 位（= v/15*255 四舍五入）。
            ImageFormat::Bgra4444 => {
                let n = self.width as usize * self.height as usize;
                let mut rgba = Vec::with_capacity(n * 4);
                for px in bytes.chunks_exact(2).take(n) {
                    let v = u16::from_le_bytes([px[0], px[1]]);
                    rgba.push((((v >> 8) & 0xF) as u8) * 17);
                    rgba.push((((v >> 4) & 0xF) as u8) * 17);
                    rgba.push(((v & 0xF) as u8) * 17);
                    rgba.push((((v >> 12) & 0xF) as u8) * 17);
                }
                self.image_from_buffer(rgba, DynamicImage::ImageRgba8)
            }
            // `I8`：1 字节/像素的灰度，无 alpha 通道；输出统一成 RGBA8（r=g=b=I、a=255）。
            ImageFormat::I8 => {
                let n = self.width as usize * self.height as usize;
                let mut rgba = Vec::with_capacity(n * 4);
                for &i in bytes.iter().take(n) {
                    rgba.extend_from_slice(&[i, i, i, 255]);
                }
                self.image_from_buffer(rgba, DynamicImage::ImageRgba8)
            }
            // `Uv88`：2 字节/像素的 `[U][V]`（中值 128 表示 0，本是 DUDV 扰动图格式）。没有第三
            // 通道与 alpha，按中性值补齐（b=128）——当基色贴图看是灰蓝噪声，但比占位色接近原意。
            ImageFormat::Uv88 => {
                let n = self.width as usize * self.height as usize;
                let mut rgba = Vec::with_capacity(n * 4);
                for px in bytes.chunks_exact(2).take(n) {
                    rgba.extend_from_slice(&[px[0], px[1], 128, 255]);
                }
                self.image_from_buffer(rgba, DynamicImage::ImageRgba8)
            }
            // `Rgb565`：2 字节/像素小端 u16（bit11-15=R5、bit5-10=G6、bit0-4=B5）。
            ImageFormat::Rgb565 => {
                let n = self.width as usize * self.height as usize;
                let mut rgb = Vec::with_capacity(n * 3);
                for px in bytes.chunks_exact(2).take(n) {
                    let v = u16::from_le_bytes([px[0], px[1]]);
                    let r5 = ((v >> 11) & 0x1F) as u8;
                    let g6 = ((v >> 5) & 0x3F) as u8;
                    let b5 = (v & 0x1F) as u8;
                    rgb.push((r5 << 3) | (r5 >> 2));
                    rgb.push((g6 << 2) | (g6 >> 4));
                    rgb.push((b5 << 3) | (b5 >> 2));
                }
                self.image_from_buffer(rgb, DynamicImage::ImageRgb8)
            }
            // `Rgba16161616f`：8 字节/像素（4 × IEEE 754 binary16 浮点 HDR），经 ACES Filmic + γ2.2 映射成 sRGB RGBA8。
            ImageFormat::Rgba16161616f => {
                let n = self.width as usize * self.height as usize;
                let mut rgba = Vec::with_capacity(n * 4);
                for px in bytes.chunks_exact(8).take(n) {
                    let r = f16_to_f32(u16::from_le_bytes([px[0], px[1]]));
                    let g = f16_to_f32(u16::from_le_bytes([px[2], px[3]]));
                    let b = f16_to_f32(u16::from_le_bytes([px[4], px[5]]));
                    let a = f16_to_f32(u16::from_le_bytes([px[6], px[7]]));
                    rgba.push(hdr_to_srgb_u8(r));
                    rgba.push(hdr_to_srgb_u8(g));
                    rgba.push(hdr_to_srgb_u8(b));
                    rgba.push((a.clamp(0.0, 1.0) * 255.0 + 0.5) as u8);
                }
                self.image_from_buffer(rgba, DynamicImage::ImageRgba8)
            }
            _ => Err(Error::UnsupportedImageFormat(self.format)),
        }
    }
}

/// IEEE 754 binary16（半精度浮点）转 `f32`（用于 `Rgba16161616f` HDR 贴图与 cubemap）。
pub(crate) fn f16_to_f32(bits: u16) -> f32 {
    let sign = ((bits & 0x8000) as u32) << 16;
    let exp = ((bits >> 10) & 0x1F) as u32;
    let mant = (bits & 0x03FF) as u32;
    let f32_bits = if exp == 0 {
        if mant == 0 {
            sign
        } else {
            let mut m = mant;
            let mut e: i32 = -14;
            while (m & 0x0400) == 0 {
                m <<= 1;
                e -= 1;
            }
            m &= 0x03FF;
            sign | (((e + 127) as u32) << 23) | (m << 13)
        }
    } else if exp == 31 {
        sign | 0x7F80_0000 | (mant << 13)
    } else {
        sign | ((exp + 112) << 23) | (mant << 13)
    };
    f32::from_bits(f32_bits)
}

/// 线性 HDR 分量 → sRGB 8-bit（ACES Filmic 柔和压制高光同时保住中灰与暗部，避免天空云层硬截断）。
pub(crate) fn hdr_to_srgb_u8(v: f32) -> u8 {
    if !v.is_finite() || v <= 0.0 {
        return 0;
    }
    let mapped = ((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14)).clamp(0.0, 1.0);
    let srgb = mapped.powf(1.0 / 2.2);
    (srgb * 255.0 + 0.5).clamp(0.0, 255.0) as u8
}

/// 就地交换 3 字节/像素缓冲里每像素的 `[0]` 与 `[2]`（B ↔ R）。
///
/// 用 `chunks_exact_mut(3)` 按像素对齐：不能沿用 4 字节块版（`convert_bgra`），否则块边界
/// 会跨像素，交换结果交错错乱。
fn convert_bgr(bgr: &mut [u8]) {
    for px in bgr.chunks_exact_mut(3) {
        px.swap(0, 2);
    }
}

/// 就地交换 4 字节/像素缓冲里每像素的 `[0]` 与 `[2]`（B ↔ R），A 通道原位保留。
///
/// 用 `chunks_exact_mut(4)`：长度不是 4 的倍数时，末尾不足 4 字节的尾巴**不处理**。
fn convert_bgra(bgra: &mut [u8]) {
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
}

/// VTF 头里的图像格式枚举：判别值就是文件里写的 `i16`——`None = -1`，其余从
/// `Rgba8888 = 0` 顺序递增到 `Uvlx8888 = 26`（共 28 个变体）。
///
/// `TryFromPrimitive`：判别值不在表内时给出 `TryFromPrimitiveError`，由
/// `texture_utils::Error` 转成 `InvalidImageFormat`；`Display` 输出变体名。
#[derive(Debug, Clone, Copy, PartialEq, TryFromPrimitive)]
#[repr(i16)]
pub enum ImageFormat {
    None = -1,
    Rgba8888 = 0,
    Abgr8888,
    Rgb888,
    Bgr888,
    Rgb565,
    I8,
    Ia88,
    P8,
    A8,
    Rgb888Bluescreen,
    Bgr888Bluescreen,
    Argb8888,
    Bgra8888,
    Dxt1,
    Dxt3,
    Dxt5,
    Bgrx8888,
    Bgr565,
    Bgrx5551,
    Bgra4444,
    Dxt1Onebitalpha,
    Bgra5551,
    Uv88,
    Uvwq8888,
    Rgba16161616f,
    Rgba16161616,
    Uvlx8888,
}

impl std::fmt::Display for ImageFormat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl ImageFormat {
    /// 单帧字节数（**不含 mip**，按传入的 `width × height` 直接算）。
    ///
    /// 表内口径：`None` → 0；`Rgba8888` / `Abgr8888` / `Argb8888` / `Bgra8888` → `w*h*4`；
    /// `Rgb888` / `Bgr888` → `w*h*3`；`Rgb565` / `Ia88` / `Uv88` → `w*h*2`；`I8` / `A8` → `w*h`；
    /// `Rgba16161616f` / `Rgba16161616` → `w*h*8`；`Dxt1` → 每个 4×4 块 8B；
    /// `Dxt3` / `Dxt5` → 每个 4×4 块 16B；`Bgrx8888` 同 4 字节格式 → `w*h*4`。
    ///
    /// 块数按 `((w + 3) / 4) * ((h + 3) / 4)` 向上取整，边长不是 4 的倍数时按整块算。
    /// 表外格式（`Dxt1Onebitalpha`、`P8`、`Bgrx5551` 等）→ `UnsupportedImageFormat`。
    pub fn frame_size(&self, width: u32, height: u32) -> Result<u32, Error> {
        match self {
            ImageFormat::None => Ok(0),
            ImageFormat::Rgba8888 => Ok(width * height * 4),
            ImageFormat::Abgr8888 => Ok(width * height * 4),
            ImageFormat::Rgb888 => Ok(width * height * 3),
            ImageFormat::Bgr888 => Ok(width * height * 3),
            ImageFormat::Rgb565 => Ok(width * height * 2),
            ImageFormat::Bgra4444 => Ok(width * height * 2),
            ImageFormat::Uv88 => Ok(width * height * 2),
            ImageFormat::I8 => Ok(width * height),
            ImageFormat::Ia88 => Ok(width * height * 2),
            ImageFormat::A8 => Ok(width * height),
            ImageFormat::Argb8888 => Ok(width * height * 4),
            ImageFormat::Bgra8888 => Ok(width * height * 4),
            ImageFormat::Bgrx8888 => Ok(width * height * 4),
            ImageFormat::Dxt1 | ImageFormat::Dxt1Onebitalpha => {
                Ok(((width + 3) / 4) * ((height + 3) / 4) * 8)
            }
            ImageFormat::Dxt3 => Ok(((width + 3) / 4) * ((height + 3) / 4) * 16),
            ImageFormat::Dxt5 => Ok(((width + 3) / 4) * ((height + 3) / 4) * 16),
            ImageFormat::Rgba16161616f => Ok(width * height * 8),
            ImageFormat::Rgba16161616 => Ok(width * height * 8),
            _ => Err(Error::UnsupportedImageFormat(*self)),
        }
    }
}

#[cfg(test)]
mod tests {
    //! 测试归属：本文件覆盖图像数据层（帧定位与逐格式解码），只读生产接口。
    use super::{convert_bgr, convert_bgra, ImageFormat, VTFImage};
    use crate::texture_utils::vtf::{ResourceList, VTFHeader};
    use crate::texture_utils::Error;
    use image::DynamicImage;

    /// 构造一份最小头：frames = 1、mipmap_count = 1、depth = 1，偏移计算退化为 0。
    fn header_with(width: u16, height: u16, format: ImageFormat) -> VTFHeader {
        VTFHeader {
            signature: VTFHeader::SIGNATURE,
            version: [7, 1],
            header_size: 64,
            width,
            height,
            flags: 0,
            frames: 1,
            first_frame: 0,
            reflectivity: [0.0, 0.0, 0.0],
            bumpmap_scale: 1.0,
            highres_image_format: format,
            mipmap_count: 1,
            lowres_image_format: ImageFormat::Dxt1,
            lowres_image_width: 0,
            lowres_image_height: 0,
            depth: 1,
            resources: ResourceList::empty(),
        }
    }

    /// 组装一个偏移为 0 的图像视图。
    fn image_view<'a>(
        format: ImageFormat,
        width: u16,
        height: u16,
        bytes: &'a [u8],
    ) -> VTFImage<'a> {
        VTFImage::new(
            header_with(width, height, format),
            format,
            width,
            height,
            bytes,
            0,
        )
    }

    /// DynamicImage → 逐像素 RGBA（Rgb8 图自动补 alpha = 255）。
    fn rgba_pixels(img: DynamicImage) -> Vec<[u8; 4]> {
        img.to_rgba8().pixels().map(|p| p.0).collect()
    }

    /// RGBA8888：原样保留四通道。
    #[test]
    fn rgba8888_keeps_channels() {
        let img = image_view(ImageFormat::Rgba8888, 1, 1, &[1, 2, 3, 4])
            .decode(0)
            .expect("RGBA8888 应可解码");
        assert_eq!(rgba_pixels(img), vec![[1, 2, 3, 4]]);
    }

    /// BGRA8888：内存序 B,G,R,A → 只交换 B/R，A 原位保留。
    #[test]
    fn bgra8888_swaps_red_and_blue_only() {
        let img = image_view(ImageFormat::Bgra8888, 1, 1, &[10, 20, 30, 40])
            .decode(0)
            .expect("BGRA8888 应可解码");
        assert_eq!(rgba_pixels(img), vec![[30, 20, 10, 40]]);
    }

    /// BGRX8888：B/R 交换，未使用的 X 字节被忽略并输出不透明 alpha。
    #[test]
    fn bgrx8888_swaps_red_blue_and_forces_opaque_alpha() {
        let img = image_view(ImageFormat::Bgrx8888, 1, 1, &[10, 20, 30, 0])
            .decode(0)
            .expect("BGRX8888 应可解码");
        assert_eq!(rgba_pixels(img), vec![[30, 20, 10, 255]]);
        assert_eq!(
            ImageFormat::Bgrx8888.frame_size(2, 3).expect("BGRX8888 应有帧长"),
            24
        );
    }

    /// RGB888：三通道原样，输出补不透明 alpha。
    #[test]
    fn rgb888_keeps_rgb_and_adds_opaque_alpha() {
        let img = image_view(ImageFormat::Rgb888, 1, 1, &[7, 8, 9])
            .decode(0)
            .expect("RGB888 应可解码");
        assert_eq!(rgba_pixels(img), vec![[7, 8, 9, 255]]);
    }

    /// BGR888：内存序 B,G,R → 交换 B/R 后按 RGB 解释。
    #[test]
    fn bgr888_swaps_red_and_blue() {
        let img = image_view(ImageFormat::Bgr888, 1, 1, &[3, 2, 1])
            .decode(0)
            .expect("BGR888 应可解码");
        assert_eq!(rgba_pixels(img), vec![[1, 2, 3, 255]]);
    }

    /// ABGR8888 / ARGB8888：整像素重排到 RGBA。
    #[test]
    fn abgr_and_argb_reorder_to_rgba() {
        // Abgr8888：内存序 A,B,G,R
        let abgr = image_view(ImageFormat::Abgr8888, 1, 1, &[40, 30, 20, 10])
            .decode(0)
            .expect("ABGR8888 应可解码");
        assert_eq!(rgba_pixels(abgr), vec![[10, 20, 30, 40]]);
        // Argb8888：内存序 A,R,G,B
        let argb = image_view(ImageFormat::Argb8888, 1, 1, &[40, 10, 20, 30])
            .decode(0)
            .expect("ARGB8888 应可解码");
        assert_eq!(rgba_pixels(argb), vec![[10, 20, 30, 40]]);
    }

    /// 合成 1x1 帧的解码结果。
    #[test]
    fn synthetic_frames_decode_to_expected_rgba() {
        assert_eq!(
            rgba_pixels(image_view(ImageFormat::Ia88, 1, 1, &[100, 200]).decode(0).unwrap()),
            vec![[100, 100, 100, 200]]
        );
        assert_eq!(
            rgba_pixels(image_view(ImageFormat::I8, 1, 1, &[77]).decode(0).unwrap()),
            vec![[77, 77, 77, 255]]
        );
        assert_eq!(
            rgba_pixels(image_view(ImageFormat::Uv88, 1, 1, &[10, 20]).decode(0).unwrap()),
            vec![[10, 20, 128, 255]]
        );
        // A4R4G4B4：A=0xF、R=0xF、G=0、B=0 → 小端 u16 = 0xFF00 → 字节 [0x00, 0xFF]
        assert_eq!(
            rgba_pixels(image_view(ImageFormat::Bgra4444, 1, 1, &[0x00, 0xFF]).decode(0).unwrap()),
            vec![[255, 0, 0, 255]]
        );
        assert_eq!(
            rgba_pixels(image_view(ImageFormat::Rgb565, 1, 1, &[0xE0, 0x07]).decode(0).unwrap()),
            vec![[0, 255, 0, 255]]
        );
    }

    /// DXT1：单块 color0 = 0xF800（565 纯红）> color1 = 0x001F（纯蓝）→ 4 色不透明模式，
    /// 4 字节索引全 0 → 16 个像素都取 color0。
    #[test]
    fn dxt1_single_block_decodes_to_color0() {
        let block: [u8; 8] = [0x00, 0xF8, 0x1F, 0x00, 0x00, 0x00, 0x00, 0x00];
        let img = image_view(ImageFormat::Dxt1, 4, 4, &block)
            .decode(0)
            .expect("DXT1 单块应可解码");
        let pixels = rgba_pixels(img);
        assert_eq!(pixels.len(), 16);
        assert!(
            pixels.iter().all(|p| *p == [255, 0, 0, 255]),
            "实际首像素：{:?}",
            pixels[0]
        );
    }

    /// get_frame 返回精确切片；缓冲短于声明尺寸或偏移越界时返回 Err(InvalidImageData)。
    #[test]
    fn get_frame_returns_exact_slice_and_rejects_out_of_bounds() {
        let bytes = [1u8, 2, 3, 4];
        let view = image_view(ImageFormat::Rgba8888, 1, 1, &bytes);
        assert_eq!(view.get_frame(0).unwrap().to_vec(), vec![1, 2, 3, 4]);

        let short = [1u8, 2, 3];
        let view = image_view(ImageFormat::Rgba8888, 1, 1, &short);
        assert!(matches!(view.get_frame(0), Err(Error::InvalidImageData)));

        let view = VTFImage::new(
            header_with(1, 1, ImageFormat::Rgba8888),
            ImageFormat::Rgba8888,
            1,
            1,
            &bytes,
            64,
        );
        assert!(matches!(view.get_frame(0), Err(Error::InvalidImageData)));
        assert!(matches!(view.decode(0), Err(Error::InvalidImageData)));
    }

    /// 尺寸表外格式与「尺寸表有、解码无分支」的格式都返回 Err，不得 panic。
    #[test]
    fn unsupported_formats_return_err_not_panic() {
        let view = image_view(ImageFormat::P8, 1, 1, &[0u8; 8]);
        assert!(matches!(
            view.get_frame(0),
            Err(Error::UnsupportedImageFormat(ImageFormat::P8))
        ));

        let view = image_view(ImageFormat::A8, 1, 1, &[0u8; 1]);
        assert!(matches!(
            view.decode(0),
            Err(Error::UnsupportedImageFormat(ImageFormat::A8))
        ));
    }

    /// 通道重排辅助函数按整像素块处理，尾部不足一块的字节不处理。
    #[test]
    fn convert_helpers_align_to_pixel_blocks() {
        let mut bgr = vec![1u8, 2, 3, 4, 5, 6];
        convert_bgr(&mut bgr);
        assert_eq!(bgr, vec![3, 2, 1, 6, 5, 4]);

        let mut bgr_tail = vec![1u8, 2, 3, 9];
        convert_bgr(&mut bgr_tail);
        assert_eq!(bgr_tail, vec![3, 2, 1, 9]);

        let mut bgra = vec![1u8, 2, 3, 4];
        convert_bgra(&mut bgra);
        assert_eq!(bgra, vec![3, 2, 1, 4]);
    }
}

