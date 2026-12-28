//! `gltf_builder` —— 材质与纹理 → `gltf_json` 结构，并把 PNG 字节追加进 GLB 的 BIN 缓冲。
//!
//! 在主流程中的位置：
//! - 上游：`src/wasm-core/bsp_to_gltf_core/convert.rs` 的 `push_bsp_face_bsp` 逐世界面调
//!   [`push_or_get_material_bsp`]，只在 `ConvertOptions::textures` 为真时；材质数据由
//!   `src/wasm-core/bsp_to_gltf_core/materials.rs` 的 `load_material_fallback_bsp` 提供。
//! - 下游：产出 glTF 的 `Material` / `Texture` / `Image` / `buffer::View` 四类对象与
//!   BIN 字节；材质侧只有 `wireframe` 一项写进 `extras`，由渲染端
//!   `copyMaterialRenderState` 读取（`src/renderer-shared/shader/lightmap-shader.ts`，
//!   debug / viewer 各有一份同构副本）。
//!
//! 职责（与本文件的函数一一对应）：
//! - [`push_or_get_material_bsp`]：材质名归一 → 查重 → 加载 → 建 glTF 材质
//! - [`push_material`]：`MaterialData` → glTF `Material`（透明度模式、UV 变换、线框 extras）
//! - [`push_or_get_texture`] / [`push_texture`]：贴图查重 → PNG 编码 → view / image / texture
//! - [`GltfIndexCache`]：材质 / 纹理名到下标的两张 O(1) 索引表，保留首个同名下标
//! - [`texture_has_alpha_holes`]：贴图自带镂空的兜底判据
//!
//! 关键不变量：
//! - 查重键是对象自己的 `name` 字段、**大小写敏感的逐字符相等**。材质名在
//!   [`push_or_get_material_bsp`] 里先经 `to_ascii_lowercase`；纹理名保持
//!   `MaterialData::texture` 的 `name`（取自 `$basetexture`，回退材质取材质名）
//!   原样，两者口径不同。
//! - [`GltfIndexCache`] 在首次查名前预扫描既有列表，按**首次出现**建立名→下标表；
//!   列表若在缓存之外变长，长度检查会触发重建，仍取首个同名项。
//! - 新对象的下标一律在写入之前取 `len()`；[`push_material`] 不写 `gltf.materials`，
//!   追加由调用方完成，故下标与 `push` 后的位置一致。
//! - 命中查重即返回既有下标：同名材质 / 贴图不会重复追加 glTF 对象与 BIN 字节。
//! - buffer view 的 `buffer` 恒为 `Index::new(0)`——BIN chunk 只有这一个 buffer
//!   （`src/wasm-core/bsp_to_gltf_core/convert.rs` 的 `export_bsp` 建根时只 push 一个）。
//! - 贴图 buffer view 的 `byte_length` 不含随后补的 4 字节对齐零（先记长度，再调
//!   `src/wasm-core/bsp_to_gltf_core/convert.rs` 的 `pad_byte_vector`）；
//!   PNG 编码失败走 `expect` 直接 panic。
//! - 本模块整体 `#![allow(dead_code)]`（`src/wasm-core/bsp_to_gltf_core/mod.rs`
//!   的模块属性）：判断某个 `pub fn` 是否在用必须查调用点，未接线项不会有编译告警。
//!
//! 边界：不做 BSP 字节解析与 pakfile 读取（`bsp` 仅转交
//! `src/wasm-core/bsp_to_gltf_core/materials.rs`），不写文件、
//! 不接触 DOM 与网络——输入是已解码的 `MaterialData`，输出是内存中的 glTF 结构与
//! BIN 字节，GLB 的组装与序列化由 `src/wasm-core/bsp_to_gltf_core/convert.rs` 负责。
//! 本文件不是 crate 外 API：模块声明为私有
//! （`src/wasm-core/bsp_to_gltf_core/mod.rs` 的 `mod gltf_builder;`），
//! 其中的 `pub fn` 只对 `bsp_to_gltf_core` 内部可见。
//!
//! 测试归属：本文件内联 2 个 `#[test]`（`glb_wraps_minimal_triangle_mesh`、
//! `texture_has_alpha_holes_uses_one_percent_threshold`），覆盖 GLB 分块封装与 alpha 空洞阈值。

use crate::bsp_to_gltf_core::convert::pad_byte_vector;
use crate::bsp_to_gltf_core::materials::{MaterialData, TextureData, UvTransform};
use crate::bsp_to_gltf_core::{ConvertOptions, MissingResource};
use gltf_json::buffer::View;
use gltf_json::image::MimeType;
use gltf_json::material::{AlphaCutoff, AlphaMode, PbrBaseColorFactor, PbrMetallicRoughness, StrengthFactor};
use gltf_json::texture::Info;
use gltf_json::validation::Checked::Valid;
use gltf_json::validation::USize64;
use gltf_json::{Extras, Image, Index, Material, Root, Texture};
use image::codecs::png::PngEncoder;
use image::{ColorType, DynamicImage, ImageEncoder};
use crate::vbsp::Bsp;
use std::collections::HashMap;

/// 材质 / 纹理名到 glTF 列表下标的 O(1) 索引，严格保留**首次出现**的下标。
///
/// 线性 `find_map` 在数千材质时会退化成 O(N²)；这里在 BSP 世界面阶段开始前扫一遍
/// `gltf.materials` / `gltf.textures` 建表，之后每次命中 O(1)。查表时用长度检查兜底
/// 外部追加：若列表在缓存之外变长，就重建索引，仍取首个同名项。
pub(crate) struct GltfIndexCache {
    material_indices: HashMap<String, u32>,
    texture_indices: HashMap<String, u32>,
    material_transforms: HashMap<u32, UvTransform>,
    material_len: usize,
    texture_len: usize,
}

impl GltfIndexCache {
    /// 以当前 `root` 的材质 / 纹理列表为底建索引（含调用前已追加的 lightmap 纹理）。
    pub(crate) fn new(root: &Root) -> Self {
        let mut cache = Self {
            material_indices: HashMap::new(),
            texture_indices: HashMap::new(),
            material_transforms: HashMap::new(),
            material_len: 0,
            texture_len: 0,
        };
        cache.rebuild_materials(root);
        cache.rebuild_textures(root);
        cache
    }

    fn rebuild_materials(&mut self, root: &Root) {
        self.material_indices.clear();
        for (index, material) in root.materials.iter().enumerate() {
            if let Some(name) = material.name.as_deref() {
                self.material_indices
                    .entry(name.to_owned())
                    .or_insert(index as u32);
            }
        }
        self.material_len = root.materials.len();
    }

    fn rebuild_textures(&mut self, root: &Root) {
        self.texture_indices.clear();
        for (index, texture) in root.textures.iter().enumerate() {
            if let Some(name) = texture.name.as_deref() {
                self.texture_indices
                    .entry(name.to_owned())
                    .or_insert(index as u32);
            }
        }
        self.texture_len = root.textures.len();
    }

    fn material_index(&mut self, root: &Root, name: &str) -> Option<Index<Material>> {
        if self.material_len != root.materials.len() {
            self.rebuild_materials(root);
        }
        self.material_indices.get(name).copied().map(Index::new)
    }

    fn texture_index(&mut self, root: &Root, name: &str) -> Option<Index<Texture>> {
        if self.texture_len != root.textures.len() {
            self.rebuild_textures(root);
        }
        self.texture_indices.get(name).copied().map(Index::new)
    }

    fn record_material(&mut self, root: &Root, index: u32) {
        self.material_len = root.materials.len();
        if let Some(name) = root.materials[index as usize].name.as_deref() {
            self.material_indices.entry(name.to_owned()).or_insert(index);
        }
    }

    fn record_texture(&mut self, root: &Root, index: u32) {
        self.texture_len = root.textures.len();
        if let Some(name) = root.textures[index as usize].name.as_deref() {
            self.texture_indices.entry(name.to_owned()).or_insert(index);
        }
    }

    fn record_material_transform(&mut self, index: u32, transform: Option<UvTransform>) {
        if let Some(tf) = transform {
            self.material_transforms.insert(index, tf);
        }
    }

    pub(crate) fn material_transform(&self, index: Index<Material>) -> Option<UvTransform> {
        self.material_transforms.get(&(index.value() as u32)).copied()
    }
}

/// 按材质名取既有 glTF 材质；没有就加载并新建一个。
///
/// `material` 先经 `to_ascii_lowercase` 归一，随后同时充当查重键与加载入参：命中
/// `Material::name` 相等者直接返回其下标，**因此仅大小写不同的两个材质名共用同一份
/// glTF 材质**。未命中则调 `src/wasm-core/bsp_to_gltf_core/materials.rs` 的
/// `load_material_fallback_bsp`，把结果交给 [`push_material`] 后追加进 `gltf.materials`。
///
/// `paths` 实参固定为 `&[String::new()]`：查找路径由
/// `src/wasm-core/bsp_to_gltf_core/materials.rs` 的 `load_material_bsp` 自造，
/// 该形参在那边不被读取。
///
/// `texture_collector` 只影响**登记**，不影响加载与查重：`Some` 时 `borrow_mut` 借出后
/// 透传，`None` 时不登记；`src/wasm-core/bsp_to_gltf_core/convert.rs` 传的是共享
/// `Rc<RefCell<TextureCollector>>` 的克隆。
///
/// 返回材质下标：命中查重时是既有材质的，新建时取自追加之前的 `len()`。
/// `MaterialData` 的加载失败回退、缺失资源登记、缺失贴图回退表查表都发生在
/// `load_material_fallback_bsp` 内部，本函数不重复判定。
///
/// 副作用：命中查重时四处都不动；新建材质时向 `buffer` 追加 PNG 字节，向
/// `gltf.buffer_views` / `gltf.images` / `gltf.textures` 各追加对象，并向
/// `gltf.materials` 追加一项。
#[allow(clippy::too_many_arguments)] // 装配上下文 + 加载参数；拆结构体只会增加调用点噪音
pub fn push_or_get_material_bsp(
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
    index_cache: &mut GltfIndexCache,
    bsp: &Bsp,
    material: &str,
    options: &ConvertOptions,
    missing_resources: &mut Vec<MissingResource>,
    texture_collector: Option<std::rc::Rc<std::cell::RefCell<crate::bsp_to_gltf_core::materials::TextureCollector>>>,
) -> Index<Material> {
    let material = material.to_ascii_lowercase();
    match index_cache.material_index(gltf, &material) {
        Some(index) => index,
        None => {
            // 两条分支只差 TextureCollector 的透传：加载入参与查重口径完全相同。
            if let Some(tc) = texture_collector {
                let mut tc_mut = tc.borrow_mut();
                let material = crate::bsp_to_gltf_core::materials::load_material_fallback_bsp(&material, &[String::new()], bsp, options, missing_resources, Some(&mut tc_mut));
                // 顺手把这张材质的 mosaic 缩出来（图还在手里，只要 ≤50 像素）：这样
                // `build_mosaic_manifest` 就不必再把同一批世界面贴图解一遍。放在 `push_material`
                // 取走 `texture` 之前。
                if let Some(tex) = material.texture.as_ref() {
                    let key = tex.name.to_ascii_lowercase();
                    // 按**贴图**去重：本函数是逐材质走的，同一张贴图会被多个材质引用
                    if tc_mut.mosaic_seen.insert(key.clone()) {
                        let code = tex.to_mosaic_code();
                        if !code.is_empty() {
                            tc_mut.mosaic.push((key, code));
                        }
                    }
                }
                let uv_transform = material.transform;
                let index = gltf.materials.len() as u32;
                let material = push_material(buffer, gltf, material, index_cache);
                gltf.materials.push(material);
                index_cache.record_material(gltf, index);
                index_cache.record_material_transform(index, uv_transform);
                Index::new(index)
            } else {
                let material = crate::bsp_to_gltf_core::materials::load_material_fallback_bsp(&material, &[String::new()], bsp, options, missing_resources, None);
                let uv_transform = material.transform;
                let index = gltf.materials.len() as u32;
                let material = push_material(buffer, gltf, material, index_cache);
                gltf.materials.push(material);
                index_cache.record_material(gltf, index);
                index_cache.record_material_transform(index, uv_transform);
                Index::new(index)
            }
        }
    }
}

/// 贴图是否**自带真实镂空**：`alpha < 32` 的像素占比 ≥ 1%。
///
/// 这是**兜底判据**：材质的透明度本应由 VMT 声明（`MaterialData::translucent` 与
/// `MaterialData::alpha_test`），但包内没有 VMT 的材质由
/// `src/wasm-core/bsp_to_gltf_core/materials.rs` 的 `load_material_fallback_bsp`
/// 两个回退分支产出，这两个字段取 `MaterialData::default()` 的 `false` / `None`
/// ⇒ 在 [`push_material`] 里落到 `Opaque`，贴图里已经画好的孔洞就会被当作实心像素上色。
/// 本函数对**每张**贴图都算一遍，让 [`push_material`] 有机会把这类材质改判 `Mask`。
///
/// 判据两端都比 glTF 的 `alphaCutoff 0.5` 严：算作孔洞像素的门槛是 `alpha < 32`
/// （`alphaCutoff 0.5` 的裁切线是 `alpha < 128`），且孔洞占比要 ≥ 1% 才翻转整个材质
/// —— 零星的半透明像素不会改变透明度模式。
///
/// 无 alpha 通道的图像、以及像素数据不足一个 RGBA 像素（`raw.len() < 4`）的图像一律
/// 返回 `false`。只读像素：不修改图像，也不看材质的任何声明。
pub(crate) fn texture_has_alpha_holes(image: &image::DynamicImage) -> bool {
    /// 算作「孔洞」的 alpha 上界：`alpha < 32` 计一个孔洞像素
    /// （`alphaCutoff 0.5` 的裁切线是 `alpha < 128`，这里严得多）。
    const HOLE_ALPHA: u8 = 32;
    /// 孔洞像素占比下限（1%）：低于该比例不改判透明度模式。
    const MIN_RATIO: f32 = 0.01;

    if !image.color().has_alpha() {
        return false;
    }
    let rgba = image.to_rgba8();
    let raw = rgba.as_raw();
    if raw.len() < 4 {
        return false;
    }
    let total = raw.len() / 4;
    let mut holes = 0usize;
    let mut i = 3usize;
    while i < raw.len() {
        if raw[i] < HOLE_ALPHA {
            holes += 1;
        }
        i += 4;
    }
    holes as f32 >= total as f32 * MIN_RATIO
}

/// `MaterialData` → glTF `Material`，并把贴图交给 [`push_or_get_texture`] 落地。
///
/// 透明度模式先按 `(translucent, alpha_test.is_some())` 的两两分支决定：
/// - `translucent == true` → `Blend`，**此时 `alpha_test` 被丢弃**（`alpha_cutoff` 只有
///   `Mask` 才写，该值不进入 glTF）；
/// - 否则 `alpha_test.is_some()` → `Mask`；两者都不成立 → `Opaque`。
///
/// 再补一层：`Opaque` 且贴图自带镂空（[`texture_has_alpha_holes`]）→ 改判 `Mask`。
///
/// `Mask` 必定带 `alpha_cutoff`：`alpha_test` 有值用其值，`None` 时用 `0.5`
/// （`alpha_test` 是 [0,1] 的阈值语义，越界值已在 `src/wasm-core/bsp_to_gltf_core/materials.rs`
/// 的 `load_material_bsp` 里归一到 `0.5`）；非 `Mask` 一律 `None`。
///
/// 其余字段映射：`name` 原样写入（调用方已小写）、`no_cull` → `double_sided`、
/// `color` 四通道各除以 `255.0` 得 `base_color_factor`（含 alpha 通道）、
/// `texture` 存在时 `base_color_texture` 的 `tex_coord` 恒为 `0`。
/// `transform` 存在时写 texture info 的 `extensions.KHR_texture_transform`：
/// `translate` 原样作 `offset`、`rotate` 由度转弧度、`scale` 原样，扩展对象其余字段
/// 取默认。无贴图（`texture == None`）时 `base_color_texture` 为 `None`，
/// 材质只用 `base_color_factor` 着色。
/// `Material` 的结构性字段（法线 / 遮蔽 / 自发光贴图、`emissive_factor`、`extensions`）
/// 一律取 `Material::default()`。
///
/// `wireframe == true` 时往 `extras` 写 `{"vbsp_wireframe": true}`；该 `RawValue`
/// 构造失败则 `extras` 退回默认（不写）。渲染端 `copyMaterialRenderState`
/// 读 `material.userData.vbsp_wireframe` 并在替换材质时置 `wireframe = true`
/// （`src/renderer-shared/shader/lightmap-shader.ts`）。
///
/// 副作用：`texture` 存在时向 `buffer`、`gltf.buffer_views` / `gltf.images` /
/// `gltf.textures` 追加内容。**不写 `gltf.materials`**——追加由调用方完成。
pub fn push_material(
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
    material: MaterialData,
    index_cache: &mut GltfIndexCache,
) -> Material {
    // 镂空判定必须赶在贴图被取走之前：下面的 `map` 会把 `TextureData` 移出
    // `material.texture`，故这里先用 `as_ref()` 借出来算。
    let texture_has_holes = material
        .texture
        .as_ref()
        .map(|tex| tex.has_alpha_holes())
        .unwrap_or(false);

    let texture_index = material
        .texture
        .map(|tex| push_or_get_texture(buffer, gltf, tex, index_cache));

    // `WorldVertexTransition` 的第二贴图（`$basetexture2`）：与第一张贴图共用同一套去重与编码，
    // 下标写进材质 extras 的 `vbsp_basetexture2`，渲染端据此按顶点属性 `_VBSP_BLEND` 混合两图。
    let second_index = material
        .basetexture2
        .map(|tex| push_or_get_texture(buffer, gltf, tex, index_cache));

    let blend_modulate_index = material
        .blend_modulate
        .map(|tex| push_or_get_texture(buffer, gltf, tex, index_cache));

    let refract_normal_index = material
        .refract_normal
        .map(|tex| push_or_get_texture(buffer, gltf, tex, index_cache));

    let bump_index = material
        .bumpmap
        .map(|tex| push_or_get_texture(buffer, gltf, tex, index_cache));

    let detail_index = material
        .detail_texture
        .map(|tex| push_or_get_texture(buffer, gltf, tex, index_cache));

    let alpha_mode = match (material.translucent, material.alpha_test.is_some()) {
        (true, _) => AlphaMode::Blend,
        (false, true) => AlphaMode::Mask,
        _ => AlphaMode::Opaque,
    };
    // 只在「缺失 VMT 的回退材质」（`material.path.is_empty()`）且为 `Opaque` 上补判 MASK：
    // 真实 VMT 若未声明 `$translucent` / `$alphatest`，Source 严格忽略 `$basetexture` 的 alpha 通道
    // （常用于 `$basealphaenvmapmask` 或如 `paperbag.vmt` / `paperbagcut.vmt` 共享同一张带镂空 alpha 的贴图）。
    let alpha_mode = match alpha_mode {
        AlphaMode::Opaque if texture_has_holes && material.path.is_empty() => AlphaMode::Mask,
        other => other,
    };
    // 只有 `Mask` 才写入 `alpha_cutoff`；`alpha_test` 缺值（含上面补判成 MASK）时填 0.5。
    let alpha_cutoff = if alpha_mode == AlphaMode::Mask {
        Some(material.alpha_test.map(AlphaCutoff).unwrap_or(AlphaCutoff(0.5)))
    } else {
        None
    };

    // `$basetexturetransform`（含 center/scale/rotate/translate）已在 BSP 顶点阶段直接烘焙进 TEXCOORD_0，
    // 不再经由 KHR_texture_transform（Three.js setUvTransform 的 S*R 乘法序与 Source 的 R*S 不等价；
    // 启用该扩展还须登记 extensionsUsed，否则 GLTFLoader 会整条忽略）。
    let _ = material.transform;
    let extensions: Option<gltf_json::extensions::texture::Info> = None;
    // 名字在 `Material { name: Some(material.name) }` 处被 move，提前算好玻璃/冰判定。
    let lower_name = material.name.to_ascii_lowercase();
    let glass = lower_name.contains("glass");
    let ice = lower_name.contains("ice");
    // 反射强度（`$envmap`）只给水面、玻璃或纯冰面写（避免不透明岩雪地形在暗洞里
    // 反射白天室外天空盒）；extras 的写出条件与这条门控必须一致，否则不透明滚动/玻璃
    // 材质的 `$envmap` 会整块丢在 extras 外。
    let wants_envmap = material.water.is_some() || glass || (ice && second_index.is_none());

    Material {
        name: Some(material.name),
        alpha_cutoff,
        double_sided: material.no_cull,
        alpha_mode: Valid(alpha_mode),
        pbr_metallic_roughness: PbrMetallicRoughness {
            base_color_factor: PbrBaseColorFactor(
                [
                    material.color[0] as f32 / 255.0,
                    material.color[1] as f32 / 255.0,
                    material.color[2] as f32 / 255.0,
                    material.color[3] as f32 / 255.0
                ],
            ),
            base_color_texture: texture_index.map(|index| Info {
                index,
                tex_coord: 0,
                extensions,
                extras: Extras::default(),
            }),
            // BSP 侧只有基色贴图：金属度与粗糙度在这里显式写死，其余取 `..default()`。
            metallic_factor: StrengthFactor(0.0),
            roughness_factor: StrengthFactor(1.0),
            ..PbrMetallicRoughness::default()
        },
        // 线框标记：只有 `MaterialData::wireframe`（着色器名为 `Wireframe`，大小写不敏感，
        // 由 `src/wasm-core/bsp_to_gltf_core/materials.rs` 的 `load_material_bsp` 依 VMT 文本
        // 判定）为真才写这一项；键名 `vbsp_wireframe` 与渲染端读的 `material.userData` 键
        // 一致（`src/renderer-shared/shader/lightmap-shader.ts` 的 `copyMaterialRenderState`
        // 据此置 `wireframe = true`）；`RawValue` 构造失败则 `extras` 退回默认，不写这一项。
        // **透明标记必须可判定**：`$translucent` / `$alphatest` 除映射到
        // glTF 的 BLEND / MASK，还要在 extras 留原始声明，消费方不必反推 alphaMode。
        extras: if material.wireframe
            || second_index.is_some()
            || blend_modulate_index.is_some()
            || material.blend_modulate_is_base
            || material.seamless_scale.is_some()
            || material.ssbump
            || material.translucent
            || material.alpha_test.is_some()
            // 加色混合（`$additive`）：渲染端据此置 `THREE.AdditiveBlending`。
            // 必须单独留标记 —— glTF 没有「加色」的 alphaMode，只能靠 extras 传。
            || material.additive
            // 水面参数（$fogcolor / 扰动幅度 / $abovewater）：渲染端据此建折射 + 菲涅尔反射。
            || material.water.is_some()
            || material.refract.is_some()
            || bump_index.is_some()
            || detail_index.is_some()
            || material.envmap_mask.is_some()
            // `$textureScroll` / `$envmap` 不是透明标记，但 extras 是它们唯一的落地通道：
            // 不透明滚动面（roller / 传送带）与不透明玻璃/冰面都只靠这两项表达，必须进 extras。
            // （`$envmap` 仍受下面 `wants_envmap` 类型门控，不因放宽外层条件复活岩雪反射。）
            || material.texture_scroll.is_some()
            || material.animated_texture.is_some()
            || (second_index.is_some() && material.transform2.is_some())
            || material.window_imposter.is_some()
            || material.unlit
            || material.selfillum
            || material.selfillum_tint.is_some()
            || material.selfillum_mask.is_some()
            || (wants_envmap && material.envmap_tint.is_some())
        {
            let mut ex = serde_json::Map::new();
            ex.insert("vbsp_wireframe".into(), serde_json::json!(material.wireframe));
            ex.insert(
                "vbsp_basetexture2".into(),
                serde_json::json!(second_index.map(|index| index.value())),
            );
            if material.blend_modulate_is_base {
                ex.insert("vbsp_blendmodulate".into(), serde_json::json!("base"));
            } else if let Some(idx) = blend_modulate_index {
                ex.insert("vbsp_blendmodulate".into(), serde_json::json!(idx.value()));
            }
            if let Some(scale) = material.seamless_scale {
                ex.insert("vbsp_seamless_scale".into(), serde_json::json!(scale));
            }
            if material.ssbump {
                ex.insert("vbsp_ssbump".into(), serde_json::json!(true));
            }
            if material.translucent {
                ex.insert("vbsp_translucent".into(), serde_json::json!(true));
            }
            // `$additive`（加色混合）：`project_tendies/tendies_endsmoke` 这类烟幕/光晕面。
            if material.unlit {
                ex.insert("unlit".into(), serde_json::json!(true));
            }
            if material.selfillum {
                ex.insert("vbsp_selfillum".into(), serde_json::json!(true));
            }
            if let Some(st) = material.selfillum_tint {
                ex.insert("vbsp_selfillum_tint".into(), serde_json::json!(st));
            }
            if let Some(ref mask) = material.selfillum_mask {
                ex.insert("vbsp_selfillum_mask".into(), serde_json::json!(mask));
            }
            if material.additive {
                ex.insert("vbsp_additive".into(), serde_json::json!(true));
                if material.vertexalpha {
                    ex.insert("vbsp_vertexalpha".into(), serde_json::json!(true));
                }
            }
            if let Some((size, ref png_bytes)) = material.window_imposter {
                let byte_offset = buffer.len() as u64;
                buffer.extend_from_slice(png_bytes);
                pad_byte_vector(buffer);
                let view_idx = gltf.buffer_views.len() as u32;
                gltf.buffer_views.push(View {
                    buffer: Index::new(0),
                    byte_length: USize64(png_bytes.len() as u64),
                    byte_offset: Some(USize64(byte_offset)),
                    byte_stride: None,
                    target: None,
                    name: Some(format!("window_imposter_{view_idx}")),
                    extensions: None,
                    extras: Default::default(),
                });
                let img_idx = gltf.images.len() as u32;
                gltf.images.push(Image {
                    buffer_view: Some(Index::new(view_idx)),
                    mime_type: Some(MimeType("image/png".into())),
                    name: Some(format!("window_imposter_{view_idx}")),
                    uri: None,
                    extensions: None,
                    extras: Default::default(),
                });
                ex.insert("unlit".into(), serde_json::json!(true));
                ex.insert(
                    "vbsp_window_imposter".into(),
                    serde_json::json!({ "img": img_idx, "size": size }),
                );
            }
            // `TextureScroll` proxy（UV 周期/秒，`[u, v]`）：Source 的滚动烟幕。
            // 渲染端每帧把 `u*dt` / `v*dt` 累加到贴图 offset（`texture-scroll.ts`）。
            if let Some([u, v]) = material.texture_scroll {
                ex.insert("vbsp_texture_scroll".into(), serde_json::json!([u, v]));
            }
            if let Some(sine) = material.sine_alpha {
                ex.insert(
                    "vbsp_sine_alpha".into(),
                    serde_json::json!({ "period": sine.period, "phase": sine.phase, "min": sine.min, "max": sine.max }),
                );
            }
            if let Some((frames, fps)) = material.animated_texture {
                ex.insert(
                    "vbsp_animated_texture".into(),
                    serde_json::json!({ "frames": frames, "fps": fps }),
                );
            }
            if second_index.is_some() {
                if let Some(tf2) = material.transform2 {
                    ex.insert(
                        "vbsp_basetexturetransform2".into(),
                        serde_json::json!({
                            "center": tf2.center,
                            "scale": tf2.scale,
                            "rotate": tf2.rotate,
                            "translate": tf2.translate,
                        }),
                    );
                }
            }
            if let Some(cutoff) = material.alpha_test {
                ex.insert("vbsp_alpha_test".into(), serde_json::json!(cutoff));
            }
            // 反射强度只给水面、玻璃或纯冰面写（同一门控见函数上方的 `wants_envmap`）。
            if wants_envmap {
                if let Some(tint) = material.envmap_tint {
                    ex.insert("vbsp_envmap".into(), serde_json::json!(tint));
                }
            }
            if let Some(idx) = bump_index {
                ex.insert("vbsp_bumpmap".into(), serde_json::json!(idx.value()));
            }
            if let Some(mask) = material.envmap_mask {
                let kind = if mask == 2 { "bump_alpha" } else { "base_alpha" };
                ex.insert("vbsp_envmap_mask".into(), serde_json::json!(kind));
            }
            if let (Some(d), Some(idx)) = (material.detail.as_ref(), detail_index) {
                ex.insert(
                    "vbsp_detail".into(),
                    serde_json::json!({
                        "tex": idx.value(),
                        "scale": d.scale,
                        "factor": d.blend_factor,
                        "mode": d.blend_mode,
                    }),
                );
            }
            if let Some(r) = material.refract.as_ref() {
                ex.insert(
                    "vbsp_refract".into(),
                    serde_json::json!({
                        "normalTex": refract_normal_index.map(|i| i.value()),
                        "refractAmount": r.refract_amount,
                        "refractTint": r.refract_tint,
                        "blurAmount": r.blur_amount,
                        "scale": r.scale,
                        "scroll": r.scroll,
                        "envmapTint": r.envmap_tint,
                    }),
                );
            }
            // 水面参数：键名 `vbsp_water`，扁平对象（渲染端 `water.ts` 逐项读）。
            // 单位与 Source VMT 一致：颜色 0..1（gamma）、amount 是无量纲扰动幅度。
            if let Some(w) = material.water.as_ref() {
                ex.insert(
                    "vbsp_water".into(),
                    serde_json::json!({
                        "fog": w.fog_color,
                        "refractTint": w.refract_tint,
                        "reflectTint": w.reflect_tint,
                        "refractAmount": w.refract_amount,
                        "reflectAmount": w.reflect_amount,
                        "aboveWater": w.above_water,
                        "fogStart": w.fog_start,
                        "fogEnd": w.fog_end,
                        "scroll1": w.scroll1,
                        "scroll2": w.scroll2,
                        "scale": w.scale,
                        "bumpmap": w.bumpmap,
                        "normalmap": w.normalmap,
                        "bumpScale": w.bump_scale,
                        "bumpRotate": w.bump_rotate,
                        "waterDepth": w.water_depth,
                    }),
                );
            }
            serde_json::value::to_raw_value(&ex)
                .map(Some)
                .unwrap_or_default()
        } else {
            Extras::default()
        },
        ..Material::default()
    }
}

/// 按 `TextureData::name` 取既有纹理；没有就编码新建一个。
///
/// 命中 [`GltfIndexCache::texture_index`] 即返回既有下标，未命中才调 [`push_texture`] 追加。
/// 下标取自追加之前的 `len()`。
///
/// **本函数不做**：不改贴图名与像素、不按内容比对——查重只认名字，故两张像素不同
/// 但同名的贴图会复用同一份 PNG 与同一个 buffer view。
fn push_or_get_texture(
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
    texture: TextureData,
    index_cache: &mut GltfIndexCache,
) -> Index<Texture> {
    match index_cache.texture_index(gltf, &texture.name) {
        Some(index) => index,
        None => {
            let index = gltf.textures.len() as u32;
            let texture = push_texture(buffer, gltf, texture);
            gltf.textures.push(texture);
            index_cache.record_texture(gltf, index);
            Index::new(index)
        }
    }
}

/// 把一张贴图编码成 PNG 追加进 `buffer`，并补上 buffer view / image / texture 三件套。
///
/// 顺序与不变量：
/// - 颜色类型先归一到 `Rgba8` 或 `Rgb8`（保留原图有无 alpha 通道），此后
///   `bits_per_pixel() / 8` 即每像素字节数（4 或 3），乘宽高得到 `image_buffer_size`；
///   交给 PNG 编码器的是 `as_bytes()` 的前 `image_buffer_size` 字节。
/// - `buffer_start` / `view_start` / `image_start` 都在写入之前取，分别用作 buffer view 的
///   `byte_offset`、image 的 `buffer_view` 与 texture 的 `source`。
/// - `byte_length` 记的是本次 PNG 的字节数，**不含**随后
///   `src/wasm-core/bsp_to_gltf_core/convert.rs` 的 `pad_byte_vector` 补的 4 字节对齐零。
/// - buffer view 的 `buffer` 恒为 `Index::new(0)`，`target` 与 `byte_stride` 都是 `None`。
/// - `View` / `Image` / `Texture` 三者的 `name` 都写贴图名，`mime_type` 固定
///   `image/png`；`Image::uri` 与 `Texture::sampler` 保持 `None`（采样器不由本文件决定）。
///
/// **本函数不去重**：同名贴图由 [`push_or_get_texture`] 挡在前面，直接调用会重复追加
/// BIN 字节与三个 glTF 对象。
/// PNG 编码失败走 `expect("failed to encode")`，直接 panic 而不返回错误。
fn push_texture(buffer: &mut Vec<u8>, gltf: &mut Root, texture: TextureData) -> Texture {
    let buffer_start = buffer.len() as u64;
    let view_start = gltf.buffer_views.len() as u32;
    let image_start = gltf.images.len() as u32;

    let mime_type: &str = match texture.payload {
        crate::bsp_to_gltf_core::materials::TexturePayload::Dxt(dxt) => {
            let vdxt = dxt.to_vdxt_bytes();
            buffer.extend_from_slice(&vdxt);
            crate::texture_utils::dxt::VDXT_MIME
        }
        crate::bsp_to_gltf_core::materials::TexturePayload::Encoded { mime, bytes, .. } => {
            buffer.extend_from_slice(&bytes);
            mime
        }
        crate::bsp_to_gltf_core::materials::TexturePayload::Image(mut image) => {
            if image.color() != ColorType::Rgba8 && image.color() != ColorType::Rgb8 {
                if image.color().has_alpha() {
                    image = DynamicImage::ImageRgba8(image.into_rgba8());
                } else {
                    image = DynamicImage::ImageRgb8(image.into_rgb8());
                }
            }
            let image_buffer_size =
                (image.color().bits_per_pixel() / 8) as u32 * image.width() * image.height();

            let mut png_buffer = Vec::new();
            let encoder = PngEncoder::new(&mut png_buffer);
            encoder
                .write_image(
                    &image.as_bytes()[0..image_buffer_size as usize],
                    image.width(),
                    image.height(),
                    image.color().into(),
                )
                .expect("failed to encode");

            buffer.extend_from_slice(&png_buffer);
            "image/png"
        }
    };

    let byte_length = buffer.len() as u64 - buffer_start;
    pad_byte_vector(buffer);

    let view = View {
        buffer: Index::new(0),
        byte_length: USize64(byte_length),
        byte_offset: Some(USize64(buffer_start)),
        byte_stride: None,
        extensions: Default::default(),
        extras: Default::default(),
        name: Some(texture.name.clone()),
        target: None,
    };

    gltf.buffer_views.push(view);

    let image = Image {
        buffer_view: Some(Index::new(view_start)),
        mime_type: Some(MimeType(mime_type.into())),
        name: Some(texture.name.clone()),
        uri: None,
        extensions: None,
        extras: Default::default(),
    };
    gltf.images.push(image);

    let sampler = get_or_create_vtf_sampler(gltf, texture.vtf_flags);
    Texture {
        name: Some(texture.name),
        sampler,
        source: Index::new(image_start),
        extensions: None,
        extras: Default::default(),
    }
}

/// 按 VTF `flags`（`CLAMPS` / `CLAMPT` / `POINTSAMPLE`）去重查找或创建 glTF `Sampler`。
///
/// 三项全为默认（Repeat + Linear）时返回 `None`，保持既有默认采样器零额外体积；
/// 非默认组合最多产生 7 个轻量 JSON sampler 对象，由世界面与模型贴图共用。
pub(crate) fn get_or_create_vtf_sampler(
    gltf: &mut Root,
    vtf_flags: u32,
) -> Option<Index<gltf_json::texture::Sampler>> {
    use crate::texture_utils::{VTF_FLAG_CLAMPS, VTF_FLAG_CLAMPT, VTF_FLAG_POINTSAMPLE};
    use gltf_json::texture::{MagFilter, MinFilter, Sampler, WrappingMode};

    let clamp_s = (vtf_flags & VTF_FLAG_CLAMPS) != 0;
    let clamp_t = (vtf_flags & VTF_FLAG_CLAMPT) != 0;
    let point = (vtf_flags & VTF_FLAG_POINTSAMPLE) != 0;
    if !clamp_s && !clamp_t && !point {
        return None;
    }

    let wrap_s = if clamp_s {
        Valid(WrappingMode::ClampToEdge)
    } else {
        Valid(WrappingMode::Repeat)
    };
    let wrap_t = if clamp_t {
        Valid(WrappingMode::ClampToEdge)
    } else {
        Valid(WrappingMode::Repeat)
    };
    let mag_filter = if point {
        Some(Valid(MagFilter::Nearest))
    } else {
        None
    };
    let min_filter = if point {
        Some(Valid(MinFilter::Nearest))
    } else {
        None
    };

    for (idx, existing) in gltf.samplers.iter().enumerate() {
        if existing.wrap_s == wrap_s
            && existing.wrap_t == wrap_t
            && existing.mag_filter == mag_filter
            && existing.min_filter == min_filter
        {
            return Some(Index::new(idx as u32));
        }
    }

    let idx = gltf.samplers.len() as u32;
    gltf.samplers.push(Sampler {
        mag_filter,
        min_filter,
        name: None,
        wrap_s,
        wrap_t,
        extensions: None,
        extras: Default::default(),
    });
    Some(Index::new(idx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gltf::Glb;
    use gltf_json::accessor::{ComponentType, GenericComponentType, Type};
    use gltf_json::buffer::Target;
    use gltf_json::mesh::{Mode, Primitive, Semantic};
    use gltf_json::validation::Checked::Valid;
    use gltf_json::{Accessor, Buffer, Mesh, Node, Scene};
    use std::borrow::Cow;
    use std::collections::BTreeMap;

    fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
        u32::from_le_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ])
    }

    /// 最小三角网格 + 一张 4x4 贴图：按 `convert.rs` 的方式组装 GLB，校验二进制封装格式。
    ///
    /// `gltf_builder` 本身只产出 glTF 对象与 BIN 字节，GLB 的组装在
    /// `bsp_to_gltf_core/convert.rs`；这里复刻同一组装方式，从而让
    /// `push_material` 写进 buffer 的 PNG 与 buffer view 偏移一起被端到端校验。
    #[test]
    fn glb_wraps_minimal_triangle_mesh() {
        // ---- 最小三角网格：3 个 f32 顶点（36 字节）+ 3 个 u32 索引（12 字节） ----
        let mut root = Root::default();
        let mut buffer: Vec<u8> = Vec::new();
        let mut triangle_bytes: Vec<u8> = Vec::new();
        for position in [[0.0f32, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]] {
            for channel in position {
                triangle_bytes.extend_from_slice(&channel.to_le_bytes());
            }
        }
        for index in [0u32, 1, 2] {
            triangle_bytes.extend_from_slice(&index.to_le_bytes());
        }
        buffer.extend_from_slice(&triangle_bytes);

        root.buffer_views.push(View {
            buffer: Index::new(0),
            byte_length: USize64(36),
            byte_offset: Some(USize64(0)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(Valid(Target::ArrayBuffer)),
        });
        root.buffer_views.push(View {
            buffer: Index::new(0),
            byte_length: USize64(12),
            byte_offset: Some(USize64(36)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(Valid(Target::ArrayBuffer)),
        });
        root.accessors.push(Accessor {
            buffer_view: Some(Index::new(0)),
            byte_offset: None,
            count: USize64(3),
            component_type: Valid(GenericComponentType(ComponentType::F32)),
            extensions: Default::default(),
            extras: Default::default(),
            type_: Valid(Type::Vec3),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });
        root.accessors.push(Accessor {
            buffer_view: Some(Index::new(1)),
            byte_offset: None,
            count: USize64(3),
            component_type: Valid(GenericComponentType(ComponentType::U32)),
            extensions: Default::default(),
            extras: Default::default(),
            type_: Valid(Type::Scalar),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        let mut attributes = BTreeMap::new();
        attributes.insert(Valid(Semantic::Positions), Index::new(0));
        root.meshes.push(Mesh {
            extensions: Default::default(),
            extras: Default::default(),
            name: Some("test_triangle".to_string()),
            primitives: vec![Primitive {
                attributes,
                extensions: Default::default(),
                extras: Default::default(),
                indices: Some(Index::new(1)),
                material: None,
                mode: Valid(Mode::Triangles),
                targets: None,
            }],
            weights: None,
        });
        root.nodes.push(Node {
            camera: None,
            children: None,
            extensions: Default::default(),
            extras: Default::default(),
            matrix: None,
            mesh: Some(Index::new(0)),
            name: Some("test_triangle_node".to_string()),
            rotation: None,
            scale: None,
            translation: None,
            skin: None,
            weights: None,
        });
        root.scenes.push(Scene {
            name: Some("test_scene".to_string()),
            extensions: None,
            extras: Default::default(),
            nodes: vec![Index::new(0)],
        });
        root.scene = Some(Index::new(0));

        // ---- 经生产代码追加一张 4x4 贴图（PNG 字节进入 BIN） ----
        let texture = TextureData::from_image(
            "test_alpha_texture".to_string(),
            DynamicImage::ImageRgba8(image::RgbaImage::from_fn(4, 4, |x, y| {
                image::Rgba([(x * 60) as u8, (y * 60) as u8, 0x80, 0xFF])
            })),
        );
        let mut material = MaterialData::default();
        material.name = "test_material".to_string();
        material.color = [10, 20, 30, 255];
        material.texture = Some(texture);

        let mut index_cache = GltfIndexCache::new(&root);
        push_material(&mut buffer, &mut root, material, &mut index_cache);
        assert_eq!(root.images.len(), 1);
        assert_eq!(root.textures.len(), 1);
        assert_eq!(root.buffer_views.len(), 3, "三角网格两个 view + 贴图 view");

        let image_view_offset = root.buffer_views[2]
            .byte_offset
            .map_or(0, |offset| offset.0 as usize);
        let image_view_length = root.buffer_views[2].byte_length.0 as usize;
        let png_bytes = buffer[image_view_offset..image_view_offset + image_view_length].to_vec();

        root.buffers.push(Buffer {
            byte_length: USize64(buffer.len() as u64),
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            uri: None,
        });

        // ---- 按 convert.rs 的方式组装 GLB ----
        let json_text = serde_json::to_string(&root).expect("glTF JSON 序列化");
        let json_offset = (json_text.len() as u32 + 3) & !3;
        pad_byte_vector(&mut buffer);
        let bin_len = buffer.len();
        let glb = Glb {
            header: gltf::binary::Header {
                magic: *b"glTF",
                version: 2,
                length: json_offset + bin_len as u32,
            },
            bin: Some(Cow::Owned(buffer)),
            json: Cow::Owned(json_text.clone().into_bytes()),
        };
        let glb_bytes = glb.to_vec().expect("GLB 序列化");

        // 头：魔数 0x46546C67（b"glTF"）、version 2、总字节长与头部长度一致。
        assert_eq!(&glb_bytes[0..4], b"glTF");
        assert_eq!(read_u32_le(&glb_bytes, 4), 2);
        assert_eq!(
            read_u32_le(&glb_bytes, 8) as usize,
            glb_bytes.len(),
            "GLB 头部总长度必须与实际字节数一致"
        );

        // JSON chunk：长度 4 字节对齐、尾部空格补齐、内容可反序列化。
        let json_length = read_u32_le(&glb_bytes, 12) as usize;
        assert_eq!(json_length, json_offset as usize);
        assert_eq!(json_length % 4, 0);
        assert_eq!(&glb_bytes[16..20], b"JSON");
        let json_start = 20;
        let json_payload = &glb_bytes[json_start..json_start + json_length];
        assert_eq!(&json_payload[..json_text.len()], json_text.as_bytes());
        assert!(
            json_payload[json_text.len()..].iter().all(|&byte| byte == b' '),
            "JSON chunk 尾部必须用空格补齐"
        );
        assert_eq!(
            json_length - json_text.len(),
            (4 - json_text.len() % 4) % 4,
            "JSON chunk 补齐只允许 0..=3 个空格"
        );

        let parsed: serde_json::Value =
            serde_json::from_slice(json_payload).expect("JSON chunk 必须可反序列化");
        for key in ["meshes", "accessors", "bufferViews"] {
            let non_empty = parsed
                .get(key)
                .and_then(|value| value.as_array())
                .map_or(false, |array| !array.is_empty());
            assert!(non_empty, "JSON 缺少非空的 {key}");
        }
        let parsed_views = parsed
            .get("bufferViews")
            .and_then(|value| value.as_array())
            .expect("bufferViews");
        assert_eq!(parsed_views.len(), 3);
        assert_eq!(
            parsed
                .pointer("/images/0/mimeType")
                .and_then(|value| value.as_str()),
            Some("image/png")
        );

        // BIN chunk：长度 4 字节对齐、尾部 NUL 补齐、内容全部落在 buffer 内。
        let bin_header_start = json_start + json_length;
        let bin_length = read_u32_le(&glb_bytes, bin_header_start) as usize;
        let bin_start = bin_header_start + 8;
        assert_eq!(&glb_bytes[bin_header_start + 4..bin_start], b"BIN\0");
        assert_eq!(bin_length % 4, 0);
        assert_eq!(bin_start + bin_length, glb_bytes.len());
        let bin = &glb_bytes[bin_start..bin_start + bin_length];
        assert!(bin_length >= bin_len);
        assert!(
            bin[bin_len..].iter().all(|&byte| byte == 0),
            "BIN chunk 尾部必须用 0 补齐"
        );

        // 每个 bufferView 都落在 BIN chunk 内，accessor 的 bufferView 下标合法。
        for view in parsed_views {
            let offset = view
                .get("byteOffset")
                .and_then(|value| value.as_u64())
                .unwrap_or(0) as usize;
            let length = view
                .get("byteLength")
                .and_then(|value| value.as_u64())
                .expect("bufferView.byteLength") as usize;
            assert!(offset + length <= bin.len(), "bufferView 超出 BIN chunk：{view}");
        }
        for accessor in parsed
            .get("accessors")
            .and_then(|value| value.as_array())
            .expect("accessors")
        {
            let view_index = accessor
                .get("bufferView")
                .and_then(|value| value.as_u64())
                .expect("accessor.bufferView") as usize;
            assert!(view_index < parsed_views.len());
        }

        // 三角网格字节与贴图 PNG 都按 push 时记录的位置落在 BIN 里。
        assert_eq!(&bin[..triangle_bytes.len()], triangle_bytes.as_slice());
        assert_eq!(
            &bin[image_view_offset..image_view_offset + image_view_length],
            png_bytes.as_slice()
        );
        let decoded =
            image::load_from_memory(&bin[image_view_offset..image_view_offset + image_view_length])
                .expect("PNG 贴图应可解码");
        assert_eq!((decoded.width(), decoded.height()), (4, 4));
        assert_eq!(decoded.to_rgba8().get_pixel(0, 0).0, [0, 0, 0x80, 0xFF]);
    }

    #[test]
    fn texture_has_alpha_holes_uses_one_percent_threshold() {
        // 10x10 中 2 个像素 alpha < 32 = 2% >= 1% => true
        let sparse = DynamicImage::ImageRgba8(image::RgbaImage::from_fn(10, 10, |x, y| {
            if x < 2 && y == 0 {
                image::Rgba([0, 0, 0, 0])
            } else {
                image::Rgba([1, 2, 3, 255])
            }
        }));
        assert!(texture_has_alpha_holes(&sparse));

        // 100x100 中仅 1 个镂空像素 = 0.01% < 1% => false
        let almost_solid = DynamicImage::ImageRgba8(image::RgbaImage::from_fn(100, 100, |x, y| {
            if x == 0 && y == 0 {
                image::Rgba([0, 0, 0, 0])
            } else {
                image::Rgba([1, 2, 3, 255])
            }
        }));
        assert!(!texture_has_alpha_holes(&almost_solid));

        // 全不透明 / 无 alpha 通道 => false
        let opaque = DynamicImage::ImageRgba8(image::RgbaImage::from_fn(4, 4, |_, _| {
            image::Rgba([9, 9, 9, 255])
        }));
        assert!(!texture_has_alpha_holes(&opaque));
        let rgb = DynamicImage::ImageRgb8(image::RgbImage::from_fn(4, 4, |_, _| {
            image::Rgb([9, 9, 9])
        }));
        assert!(!texture_has_alpha_holes(&rgb));
    }
}
