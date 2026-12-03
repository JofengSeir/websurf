//! `#mosaic v4` 纹理字节码 → PNG 字节（低清还原）。
//!
//! 纯函数：入参是字节码文本，出参是 PNG 字节，函数体内不读写文件。
//!
//! 还原四步：解析字段 → 拼装 宽×高 网格（查 `C[` 调色板 + 叠 `A[` 透明掩码）→
//! 最近邻放大 → `image` 编码 PNG（RGBA）。
//!
//! 调用方（三处）：
//! - `bsp_to_gltf_core::materials` 的 `fallback_texture_png`——导出期把缺失贴图的
//!   回退字节码解成 PNG 嵌进 GLB；
//! - `apps/debug` 与 `apps/game` 的 wasm 层导出 `mosaic_decode`；
//! - 两工程渲染端的 `replaceMapWithMosaic`，固定传 `scale = 8`。
//!
//! 校验范围：调色板色数（1..=8）、格数上限 100000、`R[` 与 `A[` 的字节长度，以及
//! `宽 ≥ 1` / `高 ≥ 1` 与「解出的索引落在调色板区间内」——后两条原先只由编码侧的不变量
//! 保证，但 MTZ 纹理包是外部文件、字节码可能损坏，越界会让 wasm 直接 panic（整个页面挂掉），
//! 故解码侧也各补一道（T-401）。

/// base64url 解码（不要求 `=` 填充）。逐 6 bit 累积、满 8 bit 出一字节，
/// 末尾不足 8 bit 的残余位直接丢弃。遇字母表外字符返回 `None`。
fn unb64(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut nb = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => (c - b'A') as u32,
            b'a'..=b'z' => (c - b'a') as u32 + 26,
            b'0'..=b'9' => (c - b'0') as u32 + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        acc = (acc << 6) | v;
        nb += 6;
        if nb >= 8 {
            nb -= 8;
            out.push((acc >> nb) as u8);
            acc &= (1 << nb) - 1;
        }
    }
    Some(out)
}

/// 6 位十六进制 → RGB。先 `trim`；长度不为 6、或任两位无法按 16 进制解析都返回 `None`。
fn parse_hex(s: &str) -> Option<[u8; 3]> {
    let s = s.trim();
    if s.len() != 6 {
        return None;
    }
    Some([
        u8::from_str_radix(&s[0..2], 16).ok()?,
        u8::from_str_radix(&s[2..4], 16).ok()?,
        u8::from_str_radix(&s[4..6], 16).ok()?,
    ])
}

/// `#mosaic v4` 字节码 → PNG 字节（RGBA，最近邻放大）。
///
/// `scale` 为 0 时按 8 处理（Rust 侧没有默认参数，0 即「取默认值」的约定）。
///
/// 输出宽高一律取 **2 的幂**：长边先按 `长边 × scale` 向上取幂（下限 2），短边按同一
/// 比例缩放后再**各自独立**取幂——两轴取幂不同步，宽高比与网格存在 ≤1 格偏差。
/// 取幂后的尺寸就是 PNG 尺寸；调用方在替换 `map.image` 前会先 `dispose()`。
pub fn code_to_img(code: &str, scale: u32) -> Result<Vec<u8>, String> {
    let scale = if scale == 0 { 8 } else { scale };
    let line = code
        .lines()
        .find(|l| l.starts_with("B["))
        .ok_or_else(|| "未找到 B[ 条目行".to_string())?;

    // 逐字段扫描：先按 ']' 切开，每段再从 '[' 分成「字段名 / 值」；未识别的字段名跳过，
    // 因此字段缺失或多余都不影响解析（B/C/T/A/R 之外的扩展字段被忽略）
    let (mut name, mut w, mut h) = (String::new(), 0u32, 0u32);
    let mut colors: Vec<[u8; 3]> = Vec::new();
    let mut alpha: Option<Vec<u8>> = None;
    let mut packed: Option<Vec<u8>> = None;
    // 全局不透明度：缺 T[ 时按 255（与 encode 侧「< 250 才写」的门限互补）
    let mut opacity: u8 = 255;
    for chunk in line.split(']') {
        let Some((field, rest)) = chunk.split_once('[') else { continue };
        match field {
            "B" => {
                let (names, size) = rest.rsplit_once(':').ok_or("B 缺 WxH")?;
                let (w_s, h_s) = size.split_once('x').ok_or("尺寸应为 WxH")?;
                w = w_s.trim().parse().map_err(|_| "宽非法")?;
                h = h_s.trim().parse().map_err(|_| "高非法")?;
                name = names.split('|').next().unwrap_or("").to_string();
            }
            "C" => {
                colors = rest
                    .split(',')
                    .map(|t| parse_hex(t).ok_or_else(|| "颜色非法".to_string()))
                    .collect::<Result<Vec<_>, _>>()?;
            }
            "T" => {
                opacity = rest
                    .trim()
                    .parse::<u8>()
                    .map_err(|_| "T 数值非法".to_string())?;
            }
            "A" => alpha = Some(unb64(rest).ok_or("A base64 非法")?),
            "R" => packed = Some(unb64(rest).ok_or("R base64 非法")?),
            _ => {}
        }
    }
    if colors.is_empty() || colors.len() > 8 {
        return Err(format!("C 颜色数非法: {}", colors.len()));
    }
    let n = (w * h) as usize;
    if n > 100_000 {
        return Err(format!("网格过大: {w}x{h}"));
    }

    // 位宽由调色板色数反推（与 encode 同一张表）；缺 R[ 时索引保持全 0，
    // 即整幅取 C[ 的首色
    let bits = match colors.len() {
        1 => 0,
        2..=4 => 2,
        _ => 3,
    };
    let mut idx = vec![0u8; n];
    if let Some(p) = &packed {
        if p.len() != (n * bits).div_ceil(8) {
            return Err("R 长度不符".to_string());
        }
        let mut pos = 0usize;
        for v in idx.iter_mut() {
            for _ in 0..bits {
                *v = (*v << 1) | ((p[pos / 8] >> (7 - pos % 8)) & 1);
                pos += 1;
            }
        }
    }
    if let Some(a) = &alpha {
        if a.len() != n.div_ceil(8) {
            return Err("A 长度不符".to_string());
        }
    }

    // 拼装 宽×高 网格：色取 C[索引]，alpha 由 A[ 掩码决定——命中（bit=1）为 0，
    // 否则取全局不透明度；缺 A[ 时全格都用全局不透明度。
    // 尺寸下界：0 宽/0 高会让后面的缩放与采样越界（`w - 1` 下溢、`get_pixel` 越界）
    if w == 0 || h == 0 {
        return Err(format!("图像尺寸为 0: {w}x{h}"));
    }
    let mut grid = image::RgbaImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) as usize;
            let ci = idx[i] as usize;
            let Some(c) = colors.get(ci) else {
                return Err(format!("调色板索引越界: {ci} >= {}", colors.len()));
            };
            let a = match &alpha {
                Some(m) if (m[i / 8] >> (7 - i % 8)) & 1 == 1 => 0u8,
                _ => opacity,
            };
            grid.put_pixel(x, y, image::Rgba([c[0], c[1], c[2], a]));
        }
    }

    // 放大：长边目标 = (长边 × scale) 向上取 2 的幂（下限 2）；短边按同一比例缩放后
    // 各自独立向上取 2 的幂；两轴取幂不同步，比例偏差 ≤1 格
    let long_edge = w.max(h);
    let target = (long_edge * scale).next_power_of_two().max(2);
    let s = target as f64 / long_edge as f64;
    let gw = ((w as f64 * s).round() as u32).next_power_of_two().max(2);
    let gh = ((h as f64 * s).round() as u32).next_power_of_two().max(2);
    let mut big = image::RgbaImage::new(gw, gh);
    for y in 0..gh {
        for x in 0..gw {
            let sx = ((x as f64 / s) as u32).min(w - 1);
            let sy = ((y as f64 / s) as u32).min(h - 1);
            big.put_pixel(x, y, *grid.get_pixel(sx, sy));
        }
    }

    let mut out: Vec<u8> = Vec::new();
    image::DynamicImage::ImageRgba8(big)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|e| format!("保存 PNG 失败: {e}"))?;
    // B[ 里的名字占位：本函数只还原像素，不返回名字
    let _ = name;
    Ok(out)
}

#[cfg(test)]
mod tests {
    //! 测试归属：本文件原本无 #[test]；本模块为 S8 补齐的解码侧测试（含畸形字节码的
    //! 防 panic 校验，不改生产实现）。
    use super::*;
    use image::{DynamicImage, ImageFormat as PngFormat, Rgba, RgbaImage};
    use std::io::Cursor;

    /// 按 (x, y) 生成 RGBA 图。
    fn rgba_image(width: u32, height: u32, f: impl Fn(u32, u32) -> [u8; 4]) -> RgbaImage {
        let mut img = RgbaImage::new(width, height);
        for y in 0..height {
            for x in 0..width {
                img.put_pixel(x, y, Rgba(f(x, y)));
            }
        }
        img
    }

    /// 把合成图编码成 PNG 字节（测试内不落盘）。
    fn png_bytes(img: &RgbaImage) -> Vec<u8> {
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(img.clone())
            .write_to(&mut Cursor::new(&mut out), PngFormat::Png)
            .expect("合成 PNG 编码应成功");
        out
    }

    /// 字节码 → PNG 字节 → RGBA 图。
    fn decode_png(code: &str, scale: u32) -> RgbaImage {
        let png = code_to_img(code, scale).expect("字节码应可还原");
        image::load_from_memory(&png).expect("还原的 PNG 应可解析").to_rgba8()
    }

    /// base64url 解码：空串 → 空字节；6+6 bit 取高 8 位；字母表外字符返回 None。
    #[test]
    fn unb64_decodes_known_groups_and_rejects_alien_chars() {
        assert_eq!(unb64(""), Some(Vec::new()));
        assert_eq!(unb64("AA"), Some(vec![0]));
        // '_' = 63、'w' = 48：12 bit 中取高 8 位 = 0xFF，余 4 bit 丢弃
        assert_eq!(unb64("_w"), Some(vec![0xFF]));
        // 4 字符 = 24 bit = 恰好 3 字节
        assert_eq!(unb64("AwgR"), Some(vec![0x03, 0x08, 0x11]));
        assert_eq!(unb64("!!!"), None);
        assert_eq!(unb64("AB=C"), None, "标准 base64 的 = 不在字母表内");
    }

    /// 6 位十六进制解析：先 trim；长度不为 6 或含非 16 进制字符 → None。
    #[test]
    fn parse_hex_trims_and_validates() {
        assert_eq!(parse_hex(" FF0000 "), Some([255, 0, 0]));
        assert_eq!(parse_hex("00ff00"), Some([0, 255, 0]));
        assert_eq!(parse_hex("FF00"), None);
        assert_eq!(parse_hex("GG0000"), None);
        assert_eq!(parse_hex("FF000"), None);
    }

    /// 用编码侧产出的字节码往返：2 色棋盘 4x4 → scale=1 解码为 4x4，且逐像素配色一致。
    #[test]
    fn code_to_img_roundtrips_encode_output() {
        let img = rgba_image(4, 4, |x, y| {
            if (x + y) % 2 == 0 {
                [255, 0, 0, 255]
            } else {
                [0, 0, 255, 255]
            }
        });
        let code = crate::mosaic::encode::img_to_code(&png_bytes(&img), "checker")
            .expect("棋盘图应可编码");
        let decoded = decode_png(&code, 1);
        assert_eq!(decoded.dimensions(), (4, 4));
        for y in 0..4 {
            for x in 0..4 {
                assert_eq!(decoded.get_pixel(x, y).0, img.get_pixel(x, y).0);
            }
        }
    }

    /// scale = 0 按默认 8 处理：与显式 scale = 8 产出逐字节一致的 PNG。
    #[test]
    fn scale_zero_means_default_eight() {
        let img = rgba_image(2, 2, |_, _| [1, 2, 3, 255]);
        let code = crate::mosaic::encode::img_to_code(&png_bytes(&img), "d")
            .expect("合成图应可编码");
        let zero = code_to_img(&code, 0).expect("scale=0 应取默认 8");
        let eight = code_to_img(&code, 8).expect("scale=8");
        assert_eq!(zero, eight);
        let dims = image::load_from_memory(&zero)
            .expect("还原的 PNG 应可解析")
            .to_rgba8()
            .dimensions();
        assert_eq!(dims, (16, 16));
    }

    /// 畸形 / 截断的 #mosaic 字节码一律返回 Err，不得 panic。
    #[test]
    fn rejects_malformed_bytecodes_without_panic() {
        let cases: &[(&str, &str)] = &[
            ("", "空文本"),
            ("hello", "无 B[ 行"),
            ("#mosaic v4\n", "只有版本行"),
            ("B[name]", "B 缺 WxH"),
            ("B[name:4]", "尺寸缺 x"),
            ("B[name:ax4]C[FFFFFF]", "宽非数字"),
            ("B[name:4xb]C[FFFFFF]", "高非数字"),
            ("B[name:2x2]", "缺调色板"),
            ("B[name:2x2]C[]", "调色板为空"),
            ("B[name:2x2]C[XYZ]", "颜色非 16 进制"),
            ("B[name:2x2]C[000000]T[ff]", "T 非十进制"),
            ("B[name:2x2]C[000000]A[!!]", "A 非 base64url"),
            ("B[name:2x2]C[000000]R[!!]", "R 非 base64url"),
            ("B[name:2x2]C[000000,FFFFFF]R[AAA]", "R 字节数不符"),
            ("B[name:2x2]C[000000,FFFFFF]A[AAA]", "A 字节数不符"),
            ("B[name:0x2]C[FFFFFF]", "宽为 0"),
            ("B[name:2x0]C[FFFFFF]", "高为 0"),
            ("B[name:400x300]C[FFFFFF]", "网格超 100000 上限"),
            (
                "B[name:2x2]C[000000,000001,000002,000003,000004,000005,000006,000007,000008]",
                "调色板超过 8 色",
            ),
            ("B[name:1x1]C[FFFFFF,000000]R[wA]", "调色板索引越界"),
            ("B[name:1x1]C[000000,FFFFFF]R[g]", "R 含字母表外字符"),
        ];
        for (code, why) in cases {
            assert!(code_to_img(code, 1).is_err(), "应拒绝：{why}（{code:?}）");
        }

        // 合法字节码删掉末尾 6 个字符（索引尾部 + 收尾括号）也必须 Err 而不是 panic
        let img = rgba_image(10, 10, |x, y| {
            if (x + y) % 2 == 0 {
                [255, 0, 0, 255]
            } else {
                [0, 0, 255, 255]
            }
        });
        let code = crate::mosaic::encode::img_to_code(&png_bytes(&img), "t")
            .expect("合成图应可编码");
        let cut = &code[..code.len() - 6];
        assert!(code_to_img(cut, 1).is_err(), "截断字节码应报错");
    }

    /// 字段顺序不影响解析（逐段扫描），未知字段被忽略；T[ 还原为所有不透明格的 alpha。
    #[test]
    fn accepts_reordered_fields_and_ignores_unknown() {
        let code = "B[u:2x1]C[FF0000,00FF00]R[AA]T[200]";
        let decoded = decode_png(code, 1);
        assert_eq!(decoded.dimensions(), (2, 2), "短边同样向上取 2 的幂（下限 2）");
        assert_eq!(decoded.pixels().count(), 4);
        for p in decoded.pixels() {
            assert_eq!(p.0, [255, 0, 0, 200]);
        }

        let code = "B[u:1x1]Z[9]C[00FF00]";
        let decoded = decode_png(code, 1);
        assert_eq!(decoded.dimensions(), (2, 2), "1x1 网格在 scale=1 下长边取 2");
        for p in decoded.pixels() {
            assert_eq!(p.0, [0, 255, 0, 255], "缺 T[ 时 alpha 按 255");
        }
    }
}

