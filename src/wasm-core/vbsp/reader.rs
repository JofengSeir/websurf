//! lump 字节读取器：在"某个 lump 的字节"之上按记录类型读出结构化数据。
//!
//! 上游：`bspfile.rs` 的 `BspFile::lump_reader` 构造本类型，并把该 lump 自身的版本号传入。
//! 下游：`vbsp/mod.rs` 的 `Bsp` 组装流程按段调用 `read_entities` / `read_vec` / `read` /
//! `read_visdata` / `read_leaves`。
//!
//! 职责：① 按 `size_of::<T>()` 把 lump 切成等长记录；② 处理三类布局特殊的 lump
//! （实体文本、可见性偏移表、leaves 的双记录大小）；③ 把 `binrw` 的读错误统一成 `BspError`。
//!
//! 关键不变量与坑：
//! - `read_vec` 要求 lump 长度能被记录大小整除，否则返回 `InvalidLumpSize`——不补齐、不截断。
//! - `read_visdata` 返回的 `data` 是**整个 lump（含 numclusters 头）**，`pvs_offsets` /
//!   `pas_offsets` 则是相对该起点的偏移。两者必须配套使用：若 `data` 从偏移表之后开始，
//!   所有 PVS 行都会错位。
//! - `read_leaves` 的记录大小**不由 version 决定**，而是拿 BSP 树实际引用的最大 leaf 索引
//!   与 56 字节容量比较后决定；`Leaf` 本身是 32 字节，v1 记录多出的 24 字节 ambient 被丢弃。
//! - `read` 必须保持全限定调用语法（原因见该方法内注释），改回方法语法会与 std 的同名方法
//!   撞车。
//!
//! 边界：只读字节。不做校验和、不做版本协商，也不解释记录字段语义（那是 `data/**` 的职责）。
//!
//! 测试归属：本文件内联 10 个 `#[test]`，覆盖实体块解码、定长记录切分与越界拒绝、visdata 偏移保持，
//! 以及叶子记录在 32 B / 56 B 两种布局间的容量判定与回退错误。

use crate::vbsp::*;
use binrw::BinReaderExt;
use std::borrow::Cow;
use std::fmt::Debug;
use std::io::{Read, SeekFrom};
use std::mem::size_of;

/// 某个 lump 的读取器：持有该 lump 的完整字节、长度、所属 lump 类型与版本号。
///
/// `length` 在构造时固定，后续 `read_vec` / `read_visdata` / `read_leaves` 都依据它
/// 判断记录条数，因此**不能**用 `inner` 的剩余长度代替——`read` 会持续推进游标。
pub struct LumpReader<R> {
    inner: R,
    length: usize,
    lump: LumpType,
    version: u32,
}

impl<'a> LumpReader<Cursor<Cow<'a, [u8]>>> {
    /// 用某个 lump 的完整字节构造读取器；`length` 取 `data.len()` 后不再变化。
    pub fn new(data: Cow<'a, [u8]>, lump: LumpType, version: u32) -> Self {
        let length = data.len();
        let reader = Cursor::new(data);
        LumpReader {
            inner: reader,
            length,
            lump,
            version,
        }
    }

    /// 返回该 lump 目录项里记录的版本号（原样透传，本类型不改写它）。
    pub fn version(&self) -> u32 {
        self.version
    }

    /// 消费读取器，取回尚未被 `Cursor` 释放的底层数据。
    pub fn into_data(self) -> Cow<'a, [u8]> {
        self.inner.into_inner()
    }
}

impl<R: BinReaderExt + Read> LumpReader<R> {
    /// 读实体 lump：把 `length` 声明的整段字节按 UTF-8 解码，同时保留两份视图。
    ///
    /// - `entities`：**整体小写**，供既有 `Entities::iter` / `RawEntity::prop` 调用点使用
    ///   （它们逐字节比较键，全仓都传小写字面量）。
    /// - `raw`：**无损原文**，供 Source 实体 I/O 解析使用（输出键大小写、重复键、
    ///   `AddOutput` 参数、ESC 分隔的输出串都依赖原文）。
    ///
    /// 不做键值解析——那是 `data/entity.rs` 的职责；本方法只保证文本可用。
    /// 非 UTF-8 字节返回 `StringError`，不做 Latin-1 兜底。
    pub fn read_entities(&mut self) -> BspResult<Entities> {
        let mut data: Vec<u8> = vec![0; self.length];
        self.inner.read_exact(&mut data)?;
        let raw = String::from_utf8(data)
            .map_err(|e| StringError::from(e.utf8_error()))?;
        let entities = raw.to_ascii_lowercase();
        Ok(Entities { entities, raw })
    }

    /// 把 lump 当作等长记录数组读取，逐条交给 `f` 解析。
    ///
    /// 条数 = `length / size_of::<T>()`；`length` 不能被 `size_of::<T>()` 整除时返回
    /// `InvalidLumpSize`，**不补齐、不截断**。`T` 只用于取记录大小，实际产出类型由 `f` 决定。
    pub fn read_vec<F, T>(&mut self, mut f: F) -> BspResult<Vec<T>>
    where
        F: FnMut(&mut LumpReader<R>) -> BspResult<T>,
    {
        if self.length % size_of::<T>() != 0 {
            return Err(BspError::InvalidLumpSize {
                lump: self.lump,
                element_size: size_of::<T>(),
                lump_size: self.length,
            });
        }
        let num_entries = self.length / size_of::<T>();
        let mut entries = Vec::with_capacity(num_entries);

        for _ in 0..num_entries {
            entries.push(f(self)?);
        }

        Ok(entries)
    }

    /// 记录宽度由光源 lump 自身版本决定，不能从 BSP 主版本或长度能否整除推断。
    pub fn read_world_lights(&mut self) -> BspResult<Vec<WorldLight>> {
        let stride = match self.version {
            0 => 88,
            1 => 100,
            _ => return Err(BspError::LumpVersion(error::UnsupportedLumpVersion {
                lump_type: "world lights",
                version: self.version as u16,
            })),
        };
        if self.length % stride != 0 {
            return Err(BspError::InvalidLumpSize {
                lump: self.lump,
                element_size: stride,
                lump_size: self.length,
            });
        }
        (0..self.length / stride)
            .map(|_| Ok(self.inner.read_le_args::<WorldLight>((self.version == 1,))?))
            .collect()
    }

    /// 从当前游标读一条 `binrw` 记录，并推进游标。
    ///
    /// 不校验"实际消费字节数 == `size_of::<T>()`"——该检查对含堆分配的类型不成立，
    /// 所以记录条数一律由 `read_vec` 依 `length` 推导，本方法只负责读与推进。
    pub fn read<T: BinRead + Debug>(&mut self) -> BspResult<T>
    where
        T::Args<'static>: Default,
        <T as BinRead>::Args<'static>: Clone,
    {
        // 必须用全限定调用：R 同时受 BinReaderExt + Read 约束，方法语法
        // `self.inner.read_le()` 会触发 unstable_name_collisions
        // （与 std 侧同名方法命名冲突，rust-lang/rust#48919）。不要改回方法调用语法。
        let result = BinReaderExt::read_le(&mut self.inner)?;
        Ok(result)
    }

    /// 读可见性 lump：先读 `cluster_count`，再读 pvs / pas 两张偏移表，最后把**整个 lump**
    /// （含表头与偏移表）作为 `data` 一并返回。
    ///
    /// 不变量：`pvs_offsets` / `pas_offsets` 里的偏移是相对 **lump 起点**的，所以消费方要按
    /// `data[offset]` 直接索引——本方法先把游标 seek 回 0 再整体读出，正是为了让
    /// `data[offset]` 与 lump 内绝对位置一致。若 `data` 只保留偏移表之后的字节，所有 PVS 行
    /// 都会整体错位。
    ///
    /// `length` 不足 8 字节（两个 u32）时返回空 `VisData`，不报错。
    pub fn read_visdata(&mut self) -> BspResult<VisData> {
        if self.length < size_of::<u32>() * 2 {
            return Ok(VisData::default());
        }

        let cluster_count: u32 = BinReaderExt::read_le(&mut self.inner)?;
        let mut pvs_offsets = Vec::with_capacity(min(cluster_count as usize, 1024));
        let mut pas_offsets = Vec::with_capacity(min(cluster_count as usize, 1024));

        for _ in 0..cluster_count {
            pvs_offsets.push(BinReaderExt::read_le(&mut self.inner)?);
            pas_offsets.push(BinReaderExt::read_le(&mut self.inner)?);
        }

        // 偏移基准是 lump 起点（含 numclusters 头），不是偏移表之后。
        // 故此处 seek 回 0 并保留完整 lump，使 data[offset] 与 lump 内绝对位置一致。
        self.inner.seek(SeekFrom::Start(0))?;

        let mut data = Vec::new();
        self.inner.read_to_end(&mut data)?;

        Ok(VisData {
            cluster_count,
            pvs_offsets,
            pas_offsets,
            data,
        })
    }

    /// 读 leaves lump，返回 `Leaf` 列表（每条恒为 32 字节）。
    ///
    /// **记录大小不由 lump version 决定**。v1 记录是 56 字节（32 字节 `Leaf` + 24 字节
    /// ambient），v0 记录是 32 字节。本方法用调用方传入的 `max_leaf_index`（BSP 树实际引用
    /// 的最大 leaf 索引）与"按 56 字节能容纳的条数"作比较来选定：仅当 `length` 能被 56 整除
    /// **且** `max_leaf_index < length / 56` 时按 v1 读，否则退回 32 字节记录。
    ///
    /// 为什么必须这样定：leaves 与 nodes 是互相索引的两张表，记录大小判错会让
    /// `node.children` 的 leaf 索引映射到错误的表项。
    ///
    /// v1 分支下，每条记录多读的 24 字节 ambient 被丢弃（`Leaf` 没有该字段）。
    /// 调用方须在读完 nodes、拿到 `max_leaf_index` 之后再调用本方法。
    pub fn read_leaves(&mut self, max_leaf_index: i32) -> BspResult<Vec<Leaf>> {
        self.read_leaves_for_version(max_leaf_index, 20)
    }

    /// 按 BSP 主版本分派方言 leaf 宽度规则读取 leaves lump。
    pub fn read_leaves_for_version(
        &mut self,
        max_leaf_index: i32,
        bsp_version: u32,
    ) -> BspResult<Vec<Leaf>> {
        const LEAF_V1_SIZE: usize = 56;
        let record_size = crate::vbsp::dialects::leaf_record_size(
            bsp_version,
            self.length,
            max_leaf_index,
        );
        if record_size != LEAF_V1_SIZE {
            return self.read_vec(|r| r.read());
        }
        let num_entries = self.length / LEAF_V1_SIZE;
        let mut entries = Vec::with_capacity(num_entries);
        for _ in 0..num_entries {
            // 前 32 字节布局与 version 0 相同, 后 24 字节是 ambient lighting cube
            entries.push(self.read()?);
            let mut ambient = [0u8; 24];
            self.inner.read_exact(&mut ambient)?;
        }
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use binrw::io::Cursor;
    use std::borrow::Cow;

    /// 版本号固定为 1；数据用 `Cow::Owned` 传入（与 `BspFile::lump_reader` 的借用形态不同，
    /// 但对读取逻辑等价）。
    fn lump_reader(data: Vec<u8>, lump: LumpType) -> LumpReader<Cursor<Cow<'static, [u8]>>> {
        LumpReader::new(Cow::Owned(data), lump, 1)
    }

    #[test]
    fn world_lights_follow_lump_version_and_keep_record_alignment() {
        for (version, stride) in [(0, 88usize), (1, 100)] {
            // 2200 字节同时是两种记录长度的整数倍。
            let mut bytes = vec![0u8; 2200];
            for (i, row) in bytes.chunks_exact_mut(stride).enumerate() {
                row[32..36].copy_from_slice(&(-1.0f32).to_le_bytes());
                row[stride - 52..stride - 48].copy_from_slice(&(i as i32).to_le_bytes());
                row[stride - 48..stride - 44].copy_from_slice(&2i32.to_le_bytes());
                row[stride - 16..stride - 12].copy_from_slice(&0.00011833f32.to_le_bytes());
            }
            let mut reader = LumpReader::new(Cow::Borrowed(&bytes), LumpType::WorldLightsHdr, version);
            let lights = reader.read_world_lights().unwrap();
            assert_eq!(lights.len(), bytes.len() / stride);
            for (i, light) in lights.iter().enumerate() {
                assert_eq!(light.normal[2], -1.0);
                assert_eq!(light.cluster, i as i32);
                assert_eq!(light.kind, 2);
                assert_eq!(light.quadratic_attn, 0.00011833);
            }
        }
        let mut truncated = lump_reader(vec![0; 88], LumpType::WorldLights);
        assert!(matches!(truncated.read_world_lights(), Err(BspError::InvalidLumpSize { .. })));
    }

    #[test]
    fn reads_entities_as_lowercase_view_and_lossless_raw() {
        let original = b"{ \"ClassName\" \"Light\" }".to_vec();
        let mut reader = lump_reader(original.clone(), LumpType::Entities);
        assert_eq!(reader.version(), 1);

        let entities = reader.read_entities().expect("合法 UTF-8 实体 lump");
        assert_eq!(entities.entities, "{ \"classname\" \"light\" }");
        assert_eq!(entities.raw, "{ \"ClassName\" \"Light\" }");
        assert_eq!(reader.into_data().as_ref(), original.as_slice());
    }

    #[test]
    fn rejects_non_utf8_entity_lump() {
        let mut reader = lump_reader(vec![b'{', 0xFF, 0xFE], LumpType::Entities);
        assert!(
            matches!(reader.read_entities(), Err(BspError::String(_))),
            "非 UTF-8 实体 lump 必须返回 StringError"
        );
    }

    #[test]
    fn read_vec_splits_equal_sized_records() {
        let mut data = Vec::new();
        for value in [1u32, 2, 3] {
            data.extend_from_slice(&value.to_le_bytes());
        }

        let mut reader = lump_reader(data, LumpType::Entities);
        let values = reader
            .read_vec::<_, u32>(|inner| inner.read::<u32>())
            .expect("3 条 u32 记录");
        assert_eq!(values, vec![1, 2, 3]);
    }

    #[test]
    fn read_vec_rejects_non_multiple_length() {
        let mut reader = lump_reader(vec![0u8; 33], LumpType::Leaves);
        match reader.read_vec::<_, Leaf>(|inner| inner.read::<Leaf>()) {
            Err(BspError::InvalidLumpSize {
                lump,
                element_size,
                lump_size,
            }) => {
                assert_eq!(lump, LumpType::Leaves);
                assert_eq!(element_size, 32);
                assert_eq!(lump_size, 33);
            }
            other => panic!("33 不是 32 的整数倍，应报 InvalidLumpSize，实际：{other:?}"),
        }
    }

    #[test]
    fn read_past_end_returns_error_without_panic() {
        let mut reader = lump_reader(vec![1, 2], LumpType::Entities);
        let error = reader.read::<u32>().expect_err("只有 2 字节，读不出 u32");
        assert!(
            matches!(error, BspError::IO(_) | BspError::MalformedData(_)),
            "越界读取应映射为 IO / MalformedData，实际：{error:?}"
        );
    }

    #[test]
    fn read_visdata_short_lump_returns_default() {
        for length in [0usize, 4, 7] {
            let mut reader = lump_reader(vec![0u8; length], LumpType::Visibility);
            let visdata = reader.read_visdata().expect("短 lump 不应报错");
            assert_eq!(visdata.cluster_count, 0);
            assert!(visdata.pvs_offsets.is_empty());
            assert!(visdata.pas_offsets.is_empty());
            assert!(visdata.data.is_empty());
        }
    }

    #[test]
    fn read_visdata_keeps_offsets_relative_to_lump_start() {
        // 2 个簇：4 字节 cluster_count + 2 * (pvs i32, pas i32) = 20 字节表头。
        let mut data = vec![0u8; 40];
        data[0..4].copy_from_slice(&2u32.to_le_bytes());
        for (slot, offset) in [20i32, 24, 28, 32].into_iter().enumerate() {
            let start = 4 + slot * 4;
            data[start..start + 4].copy_from_slice(&offset.to_le_bytes());
        }
        data[20] = 0xAA;
        data[24] = 0xCC;
        data[28] = 0xDD;
        data[32] = 0xEE;

        let mut reader = lump_reader(data, LumpType::Visibility);
        let visdata = reader.read_visdata().expect("可见性 lump 应可读取");

        assert_eq!(visdata.cluster_count, 2);
        assert_eq!(visdata.pvs_offsets, vec![20, 28]);
        assert_eq!(visdata.pas_offsets, vec![24, 32]);
        // data 是整个 lump（含表头），偏移可直接当索引用。
        assert_eq!(visdata.data.len(), 40);
        assert_eq!(visdata.data[visdata.pvs_offsets[0] as usize], 0xAA);
        assert_eq!(visdata.data[visdata.pas_offsets[0] as usize], 0xCC);
        assert_eq!(visdata.data[visdata.pvs_offsets[1] as usize], 0xDD);
        assert_eq!(visdata.data[visdata.pas_offsets[1] as usize], 0xEE);
    }

    /// 造一条 32 字节的 v0 Leaf 记录：contents / cluster 之外的字节留 0。
    fn leaf_record(contents: i32, cluster: i16) -> [u8; 32] {
        let mut record = [0u8; 32];
        record[0..4].copy_from_slice(&contents.to_le_bytes());
        record[4..6].copy_from_slice(&cluster.to_le_bytes());
        record
    }

    #[test]
    fn read_leaves_uses_v1_records_when_capacity_matches() {
        // 2 条 v1 记录 = 2 * (32 + 24) = 112 字节；max_leaf_index=1 < 112/56=2 走 v1。
        let mut data = Vec::new();
        for (contents, cluster) in [(11i32, 1i16), (22, 2)] {
            data.extend_from_slice(&leaf_record(contents, cluster));
            data.extend_from_slice(&[0xEE; 24]);
        }
        assert_eq!(data.len(), 112);

        let mut reader = lump_reader(data, LumpType::Leaves);
        let leaves = reader.read_leaves(1).expect("v1 leaves lump");
        assert_eq!(leaves.len(), 2);
        assert_eq!((leaves[0].contents, leaves[0].cluster), (11, 1));
        assert_eq!((leaves[1].contents, leaves[1].cluster), (22, 2));
    }

    #[test]
    fn read_leaves_falls_back_to_v0_when_56_byte_alignment_missing() {
        let mut data = leaf_record(33, 3).to_vec();
        data.extend_from_slice(&leaf_record(44, 4));
        assert_eq!(data.len(), 64);

        let mut reader = lump_reader(data, LumpType::Leaves);
        let leaves = reader.read_leaves(0).expect("v0 leaves lump");
        assert_eq!(leaves.len(), 2);
        assert_eq!(leaves[0].contents, 33);
        assert_eq!(leaves[1].contents, 44);
    }

    #[test]
    fn read_leaves_v0_fallback_reports_invalid_record_size() {
        // 112 能被 56 整除，但 max_leaf_index=2 不满足 < 2，退回 32 字节记录；
        // 112 不是 32 的整数倍 => InvalidLumpSize，不 panic。
        let mut data = Vec::new();
        for (contents, cluster) in [(11i32, 1i16), (22, 2)] {
            data.extend_from_slice(&leaf_record(contents, cluster));
            data.extend_from_slice(&[0xEE; 24]);
        }

        let mut reader = lump_reader(data, LumpType::Leaves);
        match reader.read_leaves(2) {
            Err(BspError::InvalidLumpSize {
                element_size,
                lump_size,
                ..
            }) => {
                assert_eq!(element_size, 32);
                assert_eq!(lump_size, 112);
            }
            other => panic!("应报 InvalidLumpSize，实际：{other:?}"),
        }
    }
}
