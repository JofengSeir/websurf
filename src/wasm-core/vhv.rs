//! `prop_static` 的逐顶点预烘焙光照（`.vhv`）解析。
//!
//! ## 为什么需要这一层
//!
//! prop 的静态光照在本仓库里有**两条数据通路**，最终都挂到同一个 `StaticProp` 上：
//!
//! | 通路 | 数据来源 | 产出字段 |
//! |---|---|---|
//! | 逐顶点烘焙 | pakfile 内的 `sp_<idx>.vhv` / `sp_hdr_<idx>.vhv`，由本模块解析 | `vertex_lighting: Option<Vec<[f32; 3]>>` |
//! | leaf ambient cube | BSP 的 leaf ambient 数据（由 `vbsp` 侧解析） | `ambient_cube` |
//!
//! 两者是**同时**填给渲染侧的——各工程 `crates/wasm` 组装 `StaticProp` 时既填
//! `vertex_lighting`（本模块结果，失败为 `None`）也填 `ambient_cube`，由渲染侧按
//! "有无顶点光照"选路径。本模块只负责第一条通路的解析。
//!
//! 只保留 cube 通路会丢掉逐顶点梯度：cube 是"每个 prop 一个值"（按法线平方加权取面），
//! 于是模型每个朝向面各得一个**平坦**颜色。
//!
//! ## 文件格式（版本 2）
//!
//! ```text
//! u8   version_low  ┐ version_low == 0 时：后 3 字节缺失，base = -3（老工具产物）
//! u8, u16           ┘ 否则 3 字节组成 u32 版本号
//! i32  checksum
//! u32  vert_flags        2 = 每顶点 3 组 RGBA（取均值）；否则 1 组 RGBA
//! u32  vert_size
//! u32  vert_count
//! i32  mesh_count
//! i64, i64                未使用
//! VhvMeshHeader[mesh_count]   { i32 lod, i32 vert_count, i32 vert_offset, i32 u0..u3 }  ← 从偏移 40 开始
//! 各 mesh 的顶点数据在 vert_offset（+ base）
//! ```
//!
//! 三个必须守住的约束（都由 `parse_vhv` 的早期返回实现）：
//! ① 版本必须等于 2；② `mesh_count ∈ (0, 4096]` 且 `vert_count ∈ (0, 4_000_000]`；
//! ③ 顶点数据必须完整落在字节切片内——任何一条不满足都返回 `None`，不产出部分结果。
//!
//! ## 只收 LOD0
//!
//! VRAD 对**每个 LOD** 各写一块（`ApplyLightingToStaticProp` 的 `for nLod` 循环），
//! 例如 surf_boreas 的 `sp_49.vhv` 有 2275/1737/1123/687 四块。本模块只收 `lod == 0`：
//! 渲染端几何与 strip group 都是 LOD0，颜色总数必须恰好等于 LOD0 的 strip 顶点总数，
//! 否则调用方的重排（`Model::remap_strip_group_colors`）会因长度不符整块丢弃，
//! 该 prop 退回 leaf ambient cube（观感 = 压根没预烘焙）。
//!
//! ## 数值口径
//!
//! 顶点色字节 `v` 是"整数部分 = 光照、小数部分 = albedo 调制"的打包形式；本文件读到的
//! 是单个整数字节，故小数部分恒为 0（调制 = 1）。本模块直接产出**屏幕倍率**
//! `v * 2/255`（常量 `K`），即每顶点 RGB，值域 [0, 2]。

/// 解析结果：逐顶点屏幕倍率（RGB，值域 [0, 2]，按 mesh→strip group 顺序拼接，**只含 LOD0**）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PropVertexLighting {
    /// LOD0 各块（mesh→strip group 顺序）的 RGB 倍率拼接；调用方按 strip group 重排到模型顶点序。
    pub colors: Vec<[f32; 3]>,
    /// 每个 LOD0 块的顶点数（诊断用；累加应等于 `colors.len()`）。
    pub mesh_vert_counts: Vec<u32>,
}

impl PropVertexLighting {
    /// 逐顶点亮度的统计量，诊断/日志用；亮度按 `0.299/0.587/0.114` 对 RGB 加权。
    ///
    /// 返回 `Some((中位数, 最大值))`：对全部顶点亮度排序后取中间项与末项
    /// （顶点数为偶数时"中间项"取后半那个）。无顶点时返回 `None`。
    /// 不做色彩空间转换——输入已经是线性倍率。
    pub fn luma_stats(&self) -> Option<(f32, f32)> {
        if self.colors.is_empty() {
            return None;
        }
        let mut v: Vec<f32> = self
            .colors
            .iter()
            .map(|c| 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2])
            .collect();
        v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        Some((v[v.len() / 2], v[v.len() - 1]))
    }
}

fn read_i32(b: &[u8], off: usize) -> Option<i32> {
    b.get(off..off + 4).map(|s| i32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn read_u32(b: &[u8], off: usize) -> Option<u32> {
    b.get(off..off + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

/// 解析 `.vhv` 字节，返回逐顶点屏幕倍率；任何结构不符一律 `None`。
///
/// 拒绝条件（全部早期返回，不产出部分结果）：空输入；版本 ≠ 2；
/// `mesh_count` 不在 `(0, 4096]`；`vert_count` 不在 `(0, 4_000_000]`；
/// 任一 mesh 的 `vert_count` / `vert_offset` 为负；顶点数据切片越界。
///
/// 返回 `None` 不等于"没有光照"：三个工程的调用方在拿不到本模块结果时，
/// 仍会把 leaf ambient cube 一并交给渲染侧，由渲染侧回退（两条通路的分工见本模块头部）。
/// 因此本方法**不做**任何兜底颜色。
pub fn parse_vhv(bytes: &[u8]) -> Option<PropVertexLighting> {
    parse_vhv_with_mode(bytes, false)
}

/// 按 LDR（`sp_<idx>.vhv`，上界 2.0）或 HDR（`sp_hdr_<idx>.vhv`，上界 16.0）口径解析 `.vhv`。
pub fn parse_vhv_with_mode(bytes: &[u8], is_hdr: bool) -> Option<PropVertexLighting> {
    if bytes.is_empty() {
        return None;
    }
    // 版本：首字节为 0 表示老工具产物少了 3 字节（其后字段整体前移 3）
    let base: i64 = if bytes[0] == 0 { -3 } else { 0 };
    let version = if bytes[0] == 0 {
        2u32
    } else {
        let b1 = *bytes.get(1)? as u32;
        let b2 = u16::from_le_bytes([*bytes.get(2)?, *bytes.get(3)?]) as u32;
        (bytes[0] as u32) | (b1 << 8) | (b2 << 16)
    };
    if version != 2 {
        return None;
    }
    let off = |rel: usize| -> Option<usize> {
        let o = rel as i64 + base;
        if o < 0 {
            None
        } else {
            Some(o as usize)
        }
    };
    let vert_flags = read_u32(bytes, off(8)?)?;
    let vert_count = read_u32(bytes, off(16)?)?;
    let mesh_count = read_i32(bytes, off(20)?)?;
    if mesh_count <= 0 || mesh_count > 4096 || vert_count == 0 || vert_count > 4_000_000 {
        return None;
    }

    let hdr_base = off(40)?;
    let mut meshes = Vec::with_capacity(mesh_count as usize);
    for k in 0..mesh_count as usize {
        let p = hdr_base + k * 28;
        let lod = read_i32(bytes, p)?;
        let vc = read_i32(bytes, p + 4)?;
        let vo = read_i32(bytes, p + 8)?;
        if vc < 0 || vo < 0 {
            return None;
        }
        // 只收 LOD0 块。VRAD 的写序是 bodypart→model→LOD→mesh→strip group
        // （utils/vrad/vradstaticprops.cpp 的 ApplyLightingToStaticProp），每个 LOD 各写一块：
        // 例如 surf_boreas 的 sp_49.vhv = 2275 / 1737 / 1123 / 687（四个 LOD），
        // 而渲染端只用 LOD0（模型几何与 strip group 都是 LOD0）。
        // 把 LOD1+ 也拼进 colors 会让总数 ≠ strip 顶点总数 ⇒
        // Model::remap_strip_group_colors 长度判负返回 None、identity 兜底也不等 ⇒
        // 整个 prop 的逐顶点光照被丢弃，退回 leaf ambient cube（观感 = 压根没预烘焙）。
        // 例如 surf_boreas 1587 个 sp 文件中有 1294 个（82%）带 LOD>0 块、surf_666 为 138/629。
        if lod != 0 {
            continue;
        }
        meshes.push((vc as u32, vo as usize));
    }

    // vert_flags == 2 → 每顶点 3 组 RGBA（取均值）；否则 1 组
    let rec = if vert_flags == 2 { 12usize } else { 4usize };
    let mut colors: Vec<[f32; 3]> = Vec::with_capacity(vert_count as usize);
    let mut mesh_vert_counts = Vec::with_capacity(meshes.len());
    for (vc, vo) in &meshes {
        mesh_vert_counts.push(*vc);
        // 顶点数据偏移：mesh 头里是**文件内绝对偏移**，老工具产物（base = -3）整体前移 3
        let data_off = (*vo as i64 + base).max(0) as usize;
        for i in 0..*vc as usize {
            let o = data_off + i * rec;
            let s = bytes.get(o..o + rec)?;
            let (r, g, b) = if rec == 4 {
                (s[2], s[1], s[0]) // B,G,R,A 顺序
            } else {
                let avg = |idx: usize| -> u8 {
                    let c = |k: usize| s[k * 4 + idx] as u32;
                    ((c(0) + c(1) + c(2)) / 3) as u8
                };
                (avg(2), avg(1), avg(0))
            };
            // LDR（`sp_<idx>.vhv`）与单流 1-stream HDR（`sp_hdr_<idx>.vhv`，`vert_flags == 4` / `rec == 4`）
            // 均采用 Source 2.0 overbright 伽马编码，经 `pow(v, 2.2)` 后线性倍率为 `2^1.2 ≈ 2.2974`；
            // 仅三流 3-stream HDR（`vert_flags == 2` / `rec == 12`）按 16.0 量程经 gamma 2.2 写入，
            // 对齐同一线性基线即 `(16 * 2^1.2)^(1/2.2) / 255`。
            const K_LDR: f32 = 2.0 / 255.0;
            const K_HDR: f32 = 5.147644 / 255.0;
            let k = if is_hdr && rec == 12 { K_HDR } else { K_LDR };
            colors.push([r as f32 * k, g as f32 * k, b as f32 * k]);
        }
    }
    if colors.is_empty() {
        return None;
    }
    Some(PropVertexLighting {
        colors,
        mesh_vert_counts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 最小可解析文件：version=2、1 个 mesh、3 个顶点（B,G,R,A）
    fn sample() -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&2u32.to_le_bytes()); // version
        v.extend_from_slice(&0i32.to_le_bytes()); // checksum
        v.extend_from_slice(&4u32.to_le_bytes()); // vert_flags（1 组 RGBA）
        v.extend_from_slice(&4u32.to_le_bytes()); // vert_size
        v.extend_from_slice(&3u32.to_le_bytes()); // vert_count
        v.extend_from_slice(&1i32.to_le_bytes()); // mesh_count
        v.extend_from_slice(&[0u8; 16]); // unused0/1 → 头到 40
                                         // mesh 头：lod=0, vert_count=3, vert_offset=68（紧随其后）
        v.extend_from_slice(&0i32.to_le_bytes());
        v.extend_from_slice(&3i32.to_le_bytes());
        v.extend_from_slice(&68i32.to_le_bytes());
        v.extend_from_slice(&[0u8; 16]);
        assert_eq!(v.len(), 68);
        // 顶点：B,G,R,A（R 是第三字节）
        v.extend_from_slice(&[0, 0, 128, 255]); // R=128 → 倍率 128*2/255
        v.extend_from_slice(&[0, 0, 0, 255]);
        v.extend_from_slice(&[0, 0, 255, 255]);
        v
    }

    #[test]
    fn parses_minimal_file_with_engine_scale() {
        let p = parse_vhv(&sample()).expect("应能解析");
        assert_eq!(p.colors.len(), 3);
        assert_eq!(p.mesh_vert_counts, vec![3]);
        assert!((p.colors[0][0] - 128.0 * 2.0 / 255.0).abs() < 1e-6);
        assert!((p.colors[2][0] - 255.0 * 2.0 / 255.0).abs() < 1e-6);
    }

    /// 反面对照：版本不符必须拒绝（不得静默产出错数据）
    #[test]
    fn rejects_bad_version() {
        let mut b = sample();
        b[0] = 3;
        assert!(parse_vhv(&b).is_none());
    }

    /// 反面对照：顶点数据越界必须拒绝
    #[test]
    fn rejects_truncated_vertex_data() {
        let mut b = sample();
        // 丢最后一个顶点：头里声明 vert_count=3，只剩 2 个顶点的字节 ⇒ parse 必须返回 None。
        // 必须按实际长度截掉 4 字节（sample 全长 80 B），确保覆盖顶点数据越界分支。
        b.truncate(b.len() - 4);
        assert!(parse_vhv(&b).is_none());
    }

    /// 反面对照：mesh_count 荒谬值必须拒绝
    #[test]
    fn rejects_absurd_mesh_count() {
        let mut b = sample();
        b[20..24].copy_from_slice(&(-5i32).to_le_bytes());
        assert!(parse_vhv(&b).is_none());
    }

    /// 只收 LOD0：两个块（lod=0 三顶点 / lod=1 两顶点），解析结果必须只含 LOD0 的三个顶点。
    /// 场景：VRAD 每个 LOD 各写一块，混进来会让颜色总数 ≠ strip 顶点总数 ⇒
    /// 调用方重排失败、整个 prop 丢掉逐顶点光照（退回 ambient cube）。
    #[test]
    fn keeps_only_lod0_blocks() {
        let mut v = Vec::new();
        v.extend_from_slice(&2u32.to_le_bytes()); // version
        v.extend_from_slice(&0i32.to_le_bytes()); // checksum
        v.extend_from_slice(&4u32.to_le_bytes()); // vert_flags
        v.extend_from_slice(&4u32.to_le_bytes()); // vert_size
        v.extend_from_slice(&5u32.to_le_bytes()); // vert_count（全 LOD 合计）
        v.extend_from_slice(&2i32.to_le_bytes()); // mesh_count
        v.extend_from_slice(&[0u8; 16]); // 头到 40
        // 块 0：lod=0, 3 顶点, 偏移 96
        v.extend_from_slice(&0i32.to_le_bytes());
        v.extend_from_slice(&3i32.to_le_bytes());
        v.extend_from_slice(&96i32.to_le_bytes());
        v.extend_from_slice(&[0u8; 16]);
        // 块 1：lod=1, 2 顶点, 偏移 108
        v.extend_from_slice(&1i32.to_le_bytes());
        v.extend_from_slice(&2i32.to_le_bytes());
        v.extend_from_slice(&108i32.to_le_bytes());
        v.extend_from_slice(&[0u8; 16]);
        assert_eq!(v.len(), 96);
        for r in [10u8, 20, 30] {
            v.extend_from_slice(&[0, 0, r, 255]);
        }
        for r in [200u8, 250] {
            v.extend_from_slice(&[0, 0, r, 255]);
        }
        let p = parse_vhv(&v).expect("应能解析");
        assert_eq!(p.colors.len(), 3, "只应包含 LOD0 的 3 个顶点");
        assert_eq!(p.mesh_vert_counts, vec![3], "块计数也只应记 LOD0");
        assert!((p.colors[0][0] - 10.0 * 2.0 / 255.0).abs() < 1e-6);
        assert!((p.colors[2][0] - 30.0 * 2.0 / 255.0).abs() < 1e-6);
    }

    #[test]
    fn hdr_three_stream_matches_ldr_linear_baseline() {
        let mut v = Vec::new();
        v.extend_from_slice(&2u32.to_le_bytes());
        v.extend_from_slice(&0i32.to_le_bytes());
        v.extend_from_slice(&2u32.to_le_bytes()); // vert_flags = 2 (3-stream)
        v.extend_from_slice(&12u32.to_le_bytes()); // vert_size = 12
        v.extend_from_slice(&1u32.to_le_bytes());
        v.extend_from_slice(&1i32.to_le_bytes());
        v.extend_from_slice(&[0u8; 16]);
        v.extend_from_slice(&0i32.to_le_bytes());
        v.extend_from_slice(&1i32.to_le_bytes());
        v.extend_from_slice(&68i32.to_le_bytes());
        v.extend_from_slice(&[0u8; 16]);
        // 3 组 B,G,R,A 均为 R=12
        v.extend_from_slice(&[0, 0, 12, 0, 0, 0, 12, 0, 0, 0, 12, 0]);
        let p = parse_vhv_with_mode(&v, true).expect("应能解析 HDR 3-stream");
        let expected = 12.0f32 * 5.147644 / 255.0;
        assert!((p.colors[0][0] - expected).abs() < 1e-5);
    }

    #[test]
    fn hdr_single_stream_uses_ldr_scale() {
        let p = parse_vhv_with_mode(&sample(), true).expect("应能解析单流 sp_hdr");
        assert!((p.colors[0][0] - 128.0 * 2.0 / 255.0).abs() < 1e-6);
        assert!((p.colors[2][0] - 255.0 * 2.0 / 255.0).abs() < 1e-6);
    }
}
