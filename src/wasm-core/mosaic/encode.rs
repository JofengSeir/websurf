//! PNG 字节 → `#mosaic v4` 纹理字节码文本（低清马赛克压缩）。
//!
//! 纯函数：入参是 PNG 字节，出参是字节码字符串，函数体内不读写文件。
//!
//! 编码五步（顺序即下文代码顺序）：
//! 1. **缩放**：长边钳到 50，短边同比例取整（各不小于 1）。缩放系数取
//!    `min(50 / 长边, 1)`，因此原图长边不超过 50 时不会放大。
//! 2. **降采样**：每格做盒式平均，但只累加 `alpha ≥ 128` 的像素；一格内一个都没有
//!    则记 `vis = false`（不可见格），其格色保持 `(0,0,0)`，还原时由透明掩码丢弃。
//!    同时记下可见格的格内平均 alpha，供第 5 步的全局系数使用。
//! 3. **调色板**：按 `通道 >> 2` 建 18bit 键、共 `64³` 个桶的直方图（只统计可见格），
//!    按格数降序、同数按桶键升序取前 8 桶，桶色取桶内各通道均值；再对可见格按
//!    平方欧氏距离做最近色重映射。
//! 4. **打包**：格索引按 `MSB-first` 行主序位打包；1 色 0 bit、2~4 色 2 bit、
//!    5~8 色 3 bit。透明掩码每格 1 bit，`bit = 1` 表示该格不可见。
//! 5. **编码**：base64url（无 `=` 填充）。
//!
//! 输出格式：`#mosaic v4\n` + `B[名字:宽x高]C[调色板]`，按需追加
//! `T[全局不透明度]` / `A[透明掩码]` / `R[索引]`，末尾补一个换行。
//!
//! 调用方（三处，均直通本函数）：
//! - `mosaic::manifest` 的 `texture_to_code`（`src/wasm-core/mosaic/manifest.rs`），
//!   由 `build_mosaic_manifest` 逐张调用，产出整图 manifest 的 `纹理名 → 字节码` 表；
//! - `apps/game` 与 `apps/debug` 的 wasm 层导出 `mosaic_encode`；
//! - 同上两个 `crates/wasm/src/lib.rs` 的 `export_mosaic_manifest`，为模型贴图逐张调用。
//!
//! 边界：不解析 VMT/VTF、不读盘——贴图加载由调用方完成（见 `manifest` 模块）。

/// base64url 字母表：`A-Z`、`a-z`、`0-9` 之后接 `-`(62) 与 `_`(63)。
/// 不写 `=` 填充，还原侧 `decode::unb64` 也不要求填充。
const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// 3 字节 → 4 字符的 base64url 编码，高位在前。
/// 末组不足 3 字节时按实际字节数写出 2 或 3 个字符，不补 `=`。
fn b64(data: &[u8]) -> String {
    let mut s = String::new();
    for c in data.chunks(3) {
        let n = ((c[0] as u32) << 16)
            | ((*c.get(1).unwrap_or(&0) as u32) << 8)
            | *c.get(2).unwrap_or(&0) as u32;
        s.push(B64[((n >> 18) & 63) as usize] as char);
        s.push(B64[((n >> 12) & 63) as usize] as char);
        if c.len() > 1 {
            s.push(B64[((n >> 6) & 63) as usize] as char);
        }
        if c.len() > 2 {
            s.push(B64[(n & 63) as usize] as char);
        }
    }
    s
}

/// RGB → 6 位大写十六进制（无 `0x` / `#` 前缀），与 `decode::parse_hex` 对称。
fn hex(c: [u8; 3]) -> String {
    format!("{:02X}{:02X}{:02X}", c[0], c[1], c[2])
}

/// PNG 字节 → `#mosaic v4` 字节码文本。
///
/// 仅当 `image::load_from_memory` 无法识别入参时报 `Err`（错误串以「打开图片失败」开头）；
/// 之后全是纯计算，一律返回 `Ok`——包括全透明图（退化成单色黑调色板）。
///
/// `name` 原样写进 `B[` 条目的名字段。还原侧 `decode::code_to_img` 会解析出它，随后即丢弃
/// （该函数末尾 `let _ = name;`），因此它只影响文本内容，不影响还原结果。
///
/// 输出可被 `decode::code_to_img` 还原；字段顺序与尾部换行同 `mosaic::mtz` 内联的
/// `render_bytecode`（详见函数末尾注释）。
pub fn img_to_code(png: &[u8], name: &str) -> Result<String, String> {
    let img = image::load_from_memory(png)
        .map_err(|e| format!("打开图片失败: {e}"))?
        .to_rgba8();
    Ok(img_to_code_rgba(&img, name))
}

/// 同上，但**直接吃已解码的图像**，省掉一次 PNG 往返。
///
/// 为什么需要：`img_to_code` 的入参是 PNG 字节，而调用方手里往往已经有解码好的图
/// （`mosaic/manifest.rs` 的 `texture_to_code` 甚至要先 `write_to(Png)` 编一遍再传进来）。
/// 编一张 4096×4096 的 PNG 要秒级，而本函数最终只用把图缩到 **≤50 像素** —— 这个往返纯属浪费。
///
/// 判据：同一张图走 `img_to_code`（先编码成 PNG）与走本函数，必须产出**逐字节相同**的字节码。
pub fn img_to_code_dyn(img: &image::DynamicImage, name: &str) -> String {
    match img.as_rgba8() {
        // 常见情形（VTF 解码产物就是 Rgba8）直接借用，不复制整张图
        Some(rgba) => img_to_code_rgba(rgba, name),
        None => img_to_code_rgba(&img.to_rgba8(), name),
    }
}

/// `img_to_code` 与 `img_to_code_dyn` 的公共实现：**已解码的 RGBA 图** → 字节码文本。
fn img_to_code_rgba(img: &image::RgbaImage, name: &str) -> String {
    let (tw, th) = (img.width(), img.height());

    // 缩放：长边压到 50，短边同比取整；sc ≤ 1 故只缩不放，两轴各保底 1 格
    let max = 50u32;
    let sc = (max as f64 / tw.max(th) as f64).min(1.0);
    let gw = ((tw as f64 * sc).round() as u32).max(1);
    let gh = ((th as f64 * sc).round() as u32).max(1);
    let n = (gw * gh) as usize;

    // 盒式降采样：格色只累加 alpha ≥ 128 的像素，格 alpha 取其均值；
    // 一格内无此类像素则 vis=false（不可见格），格色留 (0,0,0) 由透明掩码丢弃
    let mut cells = vec![(0u8, 0u8, 0u8); n];
    let mut vis = vec![false; n];
    let mut cell_alpha = vec![0u8; n];
    for cy in 0..gh {
        for cx in 0..gw {
            let (x0, y0) = (cx * tw / gw, cy * th / gh);
            let x1 = (((cx + 1) * tw / gw).max(x0 + 1)).min(tw);
            let y1 = (((cy + 1) * th / gh).max(y0 + 1)).min(th);
            let (mut r, mut g, mut b, mut a, mut m) = (0u64, 0u64, 0u64, 0u64, 0u64);
            for y in y0..y1 {
                for x in x0..x1 {
                    let p = img.get_pixel(x, y);
                    if p[3] >= 128 {
                        r += p[0] as u64;
                        g += p[1] as u64;
                        b += p[2] as u64;
                        a += p[3] as u64;
                        m += 1;
                    }
                }
            }
            let i = (cy * gw + cx) as usize;
            if m > 0 {
                cells[i] = ((r / m) as u8, (g / m) as u8, (b / m) as u8);
                cell_alpha[i] = (a / m) as u8;
                vis[i] = true;
            }
        }
    }

    // 调色板：6bit/通道直方图（键 18bit，共 64³ 桶）→ 按格数降序、同数按桶键升序取前 8 桶
    // → 桶色取桶内各通道均值（质心）→ 可见格逐格最近色重映射（平方欧氏距离）
    let mut hist: Vec<(u32, u64, u64, u64)> = vec![(0, 0, 0, 0); 64 * 64 * 64];
    for (i, &c) in cells.iter().enumerate() {
        if !vis[i] {
            continue;
        }
        let k = ((c.0 >> 2) as usize) << 12 | ((c.1 >> 2) as usize) << 6 | (c.2 >> 2) as usize;
        hist[k].0 += 1;
        hist[k].1 += c.0 as u64;
        hist[k].2 += c.1 as u64;
        hist[k].3 += c.2 as u64;
    }
    let mut order: Vec<usize> = (0..hist.len()).filter(|&k| hist[k].0 > 0).collect();
    order.sort_by(|&a, &b| hist[b].0.cmp(&hist[a].0).then(a.cmp(&b)));
    // 全图一个可见格都没有时退化为单色黑调色板（bits=0，不写 R[）
    let colors: Vec<[u8; 3]> = if order.is_empty() {
        vec![[0, 0, 0]]
    } else {
        order[..order.len().min(8).max(1)]
            .iter()
            .map(|&b| {
                let h = hist[b];
                [(h.1 / h.0 as u64) as u8, (h.2 / h.0 as u64) as u8, (h.3 / h.0 as u64) as u8]
            })
            .collect()
    };
    let mut idx = vec![0u8; n];
    for (i, &c) in cells.iter().enumerate() {
        if !vis[i] {
            continue;
        }
        let mut best = 0usize;
        let mut bd = u32::MAX;
        for (j, col) in colors.iter().enumerate() {
            let d = ((c.0 as i32 - col[0] as i32).pow(2)
                + (c.1 as i32 - col[1] as i32).pow(2)
                + (c.2 as i32 - col[2] as i32).pow(2)) as u32;
            if d < bd {
                bd = d;
                best = j;
            }
        }
        idx[i] = best as u8;
    }

    // 索引位打包：每格 bits 位、高位在前、按行主序连续排布，位流再按 MSB-first 分字节；
    // bits=0（单色调色板）时整段跳过，还原侧索引恒为 0
    let bits = match colors.len() {
        1 => 0,
        2..=4 => 2,
        _ => 3,
    };
    let mut packed = vec![0u8; (n * bits).div_ceil(8)];
    if bits > 0 {
        let mut pos = 0usize;
        for &v in &idx {
            for k in (0..bits).rev() {
                if (v >> k) & 1 == 1 {
                    packed[pos / 8] |= 1 << (7 - pos % 8);
                }
                pos += 1;
            }
        }
    }

    // 透明掩码：每格 1 bit，bit=1 表示不可见（还原时 alpha=0）；整段全 0 时省略该字段
    let alpha: Vec<u8> = (0..n.div_ceil(8))
        .map(|i| {
            (0..8).fold(0u8, |acc, b| {
                let p = i * 8 + b;
                if p < n && !vis[p] {
                    acc | (1 << (7 - b))
                } else {
                    acc
                }
            })
        })
        .collect();

    // 全局不透明度：C[ 只有 RGB、A[ 只有 0/1，两者都无法表达半透明。这里取全体可见格
    // 格 alpha 的均值作全局系数，还原时赋给所有不透明格（见 decode::code_to_img）。
    // 可见格的格 alpha 由 alpha ≥ 128 的像素求均值而来，故必 ≥128；写出门限为 < 250，
    // 即实际写出的值落在 128..=249；缺该字段时还原侧按 255 处理。
    let opacity: u8 = {
        let mut sum = 0u64;
        let mut cnt = 0u64;
        for i in 0..n {
            if vis[i] {
                sum += cell_alpha[i] as u64;
                cnt += 1;
            }
        }
        if cnt > 0 { (sum / cnt) as u8 } else { 255 }
    };

    // 输出字节码：字段顺序 B → C → T → A → R。
    // src/wasm-core/mosaic/mtz.rs 的 render_bytecode 用同一套字段顺序与尾部换行，
    // 差别是它多一个 G[签名]（插在 T 与 A 之间），本函数不产出该字段。
    let mut line = format!("B[{name}:{gw}x{gh}]C[");
    line.push_str(&colors.iter().map(|c| hex(*c)).collect::<Vec<_>>().join(","));
    line.push(']');
    if opacity < 250 {
        line.push_str(&format!("T[{opacity}]"));
    }
    if alpha.iter().any(|&b| b != 0) {
        line.push_str(&format!("A[{}]", b64(&alpha)));
    }
    if bits > 0 {
        line.push_str(&format!("R[{}]", b64(&packed)));
    }
    // 尾换行是格式的一部分（不是排版）：mtz 侧的 render_bytecode 同样以换行收尾
    format!("#mosaic v4\n{line}\n")
}

#[cfg(test)]
mod tests {
    //! 测试归属：本文件原本无 #[test]；本模块为 S8 补齐的编码侧测试（只调用公开纯函数，
    //! 不改生产实现）。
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

    /// 从字节码文本里取 B[ 条目的 宽x高。
    fn dims_of(code: &str) -> (u32, u32) {
        let line = code.lines().find(|l| l.starts_with("B[")).expect("应含 B[ 行");
        let rest = line.strip_prefix("B[").expect("B[ 前缀");
        let size = rest.rsplit_once(':').expect("B 应含 名字:尺寸").1;
        let size = size.split(']').next().expect("尺寸段");
        let (w, h) = size.split_once('x').expect("尺寸应为 WxH");
        (w.parse().expect("宽"), h.parse().expect("高"))
    }

    /// 字节码 → PNG 字节 → RGBA 图（复用真实解码路径）。
    fn decode_png(code: &str, scale: u32) -> RgbaImage {
        let png = crate::mosaic::decode::code_to_img(code, scale).expect("字节码应可还原");
        image::load_from_memory(&png).expect("还原的 PNG 应可解析").to_rgba8()
    }

    /// 同一张图走 img_to_code（先编码 PNG）与走 img_to_code_dyn（已解码图）必须逐字节一致；
    /// 覆盖单色、4 色、8 色、100x50 非正方形与全透明五种输入。
    #[test]
    fn img_to_code_and_dyn_are_byte_identical() {
        let cases: Vec<(&str, RgbaImage)> = vec![
            ("solid", rgba_image(8, 8, |_, _| [10, 20, 30, 255])),
            (
                "four_color",
                rgba_image(4, 4, |x, y| match (x / 2, y / 2) {
                    (0, 0) => [255, 0, 0, 255],
                    (0, _) => [0, 255, 0, 255],
                    (_, 0) => [0, 0, 255, 255],
                    _ => [255, 255, 0, 255],
                }),
            ),
            (
                "eight_color",
                rgba_image(8, 8, |x, _| {
                    [(x * 32) as u8, (255 - x * 32) as u8, (x * 16) as u8, 255]
                }),
            ),
            (
                "non_square",
                rgba_image(100, 50, |x, y| {
                    [((x * 5) % 256) as u8, ((y * 5) % 256) as u8, 128, 255]
                }),
            ),
            (
                "fully_transparent",
                rgba_image(12, 7, |x, y| {
                    [200, 100, 50, if (x + y) % 2 == 0 { 0 } else { 10 }]
                }),
            ),
        ];
        for (name, img) in cases {
            let png = png_bytes(&img);
            let decoded = image::load_from_memory(&png).expect("合成 PNG 应可解析");
            let from_png = img_to_code(&png, "textures/case").expect("PNG 应可编码");
            let from_dyn = img_to_code_dyn(&decoded, "textures/case");
            assert_eq!(from_png, from_dyn, "case={name} 两条入口必须逐字节一致");
            assert!(from_png.starts_with("#mosaic v4\n"), "case={name} 缺版本行");
            assert!(from_png.ends_with('\n'), "case={name} 尾换行是格式的一部分");
            assert!(from_png.contains("B[textures/case:"), "case={name}");
        }
    }

    /// 编码 → 解码往返：网格尺寸、PNG 取幂后的尺寸与调色板保真（单色 / 4 色 / 非正方形）。
    #[test]
    fn encode_decode_roundtrip_sizes_and_palette() {
        // 单色 4x4：网格 4x4；scale=8 → 长边 32，全部像素回到原色
        let solid = rgba_image(4, 4, |_, _| [255, 0, 0, 255]);
        let code = img_to_code(&png_bytes(&solid), "solid").expect("单色图应可编码");
        assert_eq!(dims_of(&code), (4, 4));
        let decoded = decode_png(&code, 8);
        assert_eq!(decoded.dimensions(), (32, 32));
        for p in decoded.pixels() {
            assert_eq!(p.0, [255, 0, 0, 255]);
        }

        // 4 色 2x2：网格 2x2；scale=1 → 2x2，解码图逐像素回到原 4 色（最近色重映射无偏差）
        let quad = rgba_image(2, 2, |x, y| match (x, y) {
            (0, 0) => [255, 0, 0, 255],
            (1, 0) => [0, 255, 0, 255],
            (0, 1) => [0, 0, 255, 255],
            _ => [255, 255, 0, 255],
        });
        let code = img_to_code(&png_bytes(&quad), "quad").expect("4 色图应可编码");
        assert_eq!(dims_of(&code), (2, 2));
        let decoded = decode_png(&code, 1);
        assert_eq!(decoded.dimensions(), (2, 2));
        for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            assert_eq!(decoded.get_pixel(x, y).0, quad.get_pixel(x, y).0);
        }

        // 100x50 非正方形：长边缩到 50 → 网格 50x25；scale=2 → 长边 128、短边 64（各自向上取 2 的幂）
        let wide = rgba_image(100, 50, |x, y| [(x * 2) as u8, (y * 5) as u8, 64, 255]);
        let code = img_to_code(&png_bytes(&wide), "wide").expect("非正方形图应可编码");
        assert_eq!(dims_of(&code), (50, 25));
        let decoded = decode_png(&code, 2);
        assert_eq!(decoded.dimensions(), (128, 64));
    }

    /// 半透明与全透明输入：T[ 只在全局不透明度 < 250 时写出；全透明图退化为单色黑，
    /// 透明掩码每格都是 1（不可见）故仍写出 A[，单色调色板不写 R[；解码侧把 T[200] 还原到所有
    /// 不透明格的 alpha。
    #[test]
    fn encode_writes_opacity_and_transparency_mask_conditionally() {
        let translucent = rgba_image(4, 4, |_, _| [50, 60, 70, 200]);
        let code = img_to_code(&png_bytes(&translucent), "t").expect("半透明图应可编码");
        assert!(code.contains("T[200]"), "格 alpha 均值 200 应写出 T[200]：{code}");
        assert!(!code.contains("A["), "全可见时不应写透明掩码：{code}");
        let decoded = decode_png(&code, 1);
        for p in decoded.pixels() {
            assert_eq!(p.0, [50, 60, 70, 200]);
        }

        // 全透明：所有格 vis=false → 单色黑调色板、无 A[ / R[ 字段；缺 T[ 时解码按 255
        let clear = rgba_image(6, 6, |_, _| [1, 2, 3, 0]);
        let code = img_to_code(&png_bytes(&clear), "clear").expect("全透明图应可编码");
        assert!(code.contains("C[000000]"), "全透明应退化为单色黑：{code}");
        assert!(code.contains("A["), "每格都不可见 → 掩码非 0，必须写出：{code}");
        assert!(!code.contains("R["), "单色调色板不写索引：{code}");
        let decoded = decode_png(&code, 1);
        assert_eq!(decoded.dimensions(), (8, 8));
        for p in decoded.pixels() {
            assert_eq!(p.0, [0, 0, 0, 0], "透明掩码命中 → alpha 归 0");
        }
    }

    /// 非图片字节必须返回 Err（错误串以「打开图片失败」开头），不得 panic。
    #[test]
    fn img_to_code_rejects_non_png_bytes() {
        let err = img_to_code(b"not a png", "bad").expect_err("非图片字节应报错");
        assert!(err.starts_with("打开图片失败"), "实际错误：{err}");
        assert!(img_to_code(&[], "empty").is_err(), "空字节应报错");
    }
}

