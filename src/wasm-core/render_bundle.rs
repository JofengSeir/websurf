//! 三端 WASM 导出层的共享编排：PAKFILE 内嵌模型提取、材质解析与碰撞体派生。
//!
//! **纯 Rust、零 wasm-bindgen**：本文件不出现绑定层的导出属性、JS 值类型，也不出现绑定
//! crate 的路径前缀；这些只允许留在各端 `apps/*/crates/wasm/src/lib.rs`。
//!
//! 职责（调用方是三个工程的 `crates/wasm/src/lib.rs` 薄壳）：
//! - [`collect_pakfile_models`]：枚举 PAKFILE，取出被引用的 `.mdl` / `.vvd` / `.dx90.vtx` 三件套、
//!   静态道具放置表（含 `sp_<idx>.vhv` 逐顶点光照）与全部条目名；
//! - [`resolve_pakfile_materials`]：`.vmt` 标注（透明度档位 / unlit / `$envmaptint`）与
//!   `$basetexture` → `.vtf` → PNG；
//! - [`build_vmt_stem_index`]：世界面材质的 VMT 基名回退索引；
//! - [`collect_light_entities`]：`light` / `light_spot` / `light_environment` → 集成器实体；
//! - [`load_vmdl`]：内存三件套 → `vmdl::Model`；
//! - [`ColliderFilter`] 与 [`entity_is_non_solid`] / [`model_classnames`] /
//!   [`brush_model_indices`] / [`build_brush_model_origins`] / [`aabb_volume`]：碰撞体导出的过滤与归属派生。
//!
//! 边界：只做解析与装配，产出 Rust 类型；转 JS 错误值、序列化 JSON、`Option::take` 消费 BSP 等
//! 薄壳职责留在各端。本模块不接触 DOM / 渲染 / 物理模拟。
//!
//! 跨端不变量（改动会影响三端 WASM 导出）：
//! - 跨端差异一律用**形参**表达，不留分叉实现：`collect_pakfile_models` 的
//!   `vhv_log`（三端 stderr 口径不同）；`resolve_pakfile_materials` 的 `decode_textures`
//!   （viewer 恒 `true`）。三端对模型引用和 zip 条目统一规范路径，原名精确命中优先。
//! - 提取与解析**不产生失败返回**：单条目读取失败、`vhv` 解析失败、三件套缺件都只跳过并计数。
//!   [`collect_pakfile_models`] 的唯一 `Err` 是 PAKFILE 互斥锁被毒化，文本为
//!   `pakfile 锁定失败: <Debug>`；各端把该文本原样转成 JS 错误值，不经 `to_js_err`
//!   （那会多一层 `ctx` 前缀，改变 JS 侧看到的文本）。
//! - 候选路径顺序、同名材质只解析一次、`PakIndex::find` 取首个命中等语义不得改动。
//! - 二进制产物一律以 `Vec<u8>` 返回，由调用方在 WASM 边界复制成 JS 侧 `Uint8Array`。

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::model_integrator::{self, InMemoryModel, StaticProp};
use crate::{bsp_to_gltf_core, pakfile_models, texture_utils, vbsp};

// ---------------------------------------------------------------------------
// PAKFILE 内嵌资源：材质三张表 / 模型三件套 / 光源实体
// ---------------------------------------------------------------------------

/// 一次材质解析的产物：喂给 `InMemoryResources` 的三张表加一张渲染端回退表。
#[derive(Default)]
pub struct PakMaterials {
    /// `材质名 → PNG 字节`。键须与 `vmdl::TextureInfo::name` 逐字符一致，供 `push_texture` 查表。
    /// 只收 `$basetexture` 命中、VTF 取到且解码成功的条目；`decode_textures = false` 时整表为空。
    pub textures: HashMap<String, Vec<u8>>,
    /// `材质名 → mosaic 字节码`，键与 [`PakMaterials::textures`] **逐一对应**（含 `#bump` 那条）。
    ///
    /// 为什么在这里顺手出：mosaic 只要把图缩到 ≤50 像素，而本函数本来就已经把 VTF 解成了图 ——
    /// 分开算就等于把同一批贴图再解一遍（`surf_kraken` 的整个 mosaic pass 约 45~57 s，其中
    /// **模型那一半与 GLB 导出完全重复**（两边都跑 `collect_pakfile_models` + 本函数）；
    /// 这份缓存让 `BspProcessor::export_mosaic_manifest` 不必再解析一遍模型材质。
    pub mosaic: HashMap<String, String>,
    /// `材质名 → alpha_mode`（0 = Opaque，1 = Blend，2 = Mask）。
    /// VMT 未打包或候选路径全未命中时写 0；与是否解码纹理无关，只要扫到材质就写。
    pub alpha_modes: HashMap<String, u8>,
    /// 自发光 / 无光照材质名集合（`$selfillum` / `UnlitGeneric`）：`InMemoryResources.material_unlit`
    /// 的输入（共享层用 `extras.unlit` 标记这类图元；缺失会让自发光 prop 被当受光材质处理）。
    pub unlit: HashSet<String>,
    /// 加色混合材质名集合（`$additive 1`）。
    pub additive: HashSet<String>,
    /// 双面渲染材质名集合（`$nocull 1`）。
    pub nocull: HashSet<String>,
    /// `材质名 → 法线贴图表键`：值形如 `<材质名>#bump`，指向 `textures` 里解出的 `$bumpmap` PNG；
    /// 材质 extras 只记这个键。
    pub bumpmaps: HashMap<String, String>,
    /// `材质名 → $envmaptint`（仅 `$envmap` 材质）：渲染端据此挂 env_cubemap 近似反射。
    pub envmap_tints: HashMap<String, [f32; 3]>,
    pub envmap_paths: HashMap<String, String>,
    pub envmap_params: HashMap<String, [f32; 2]>,
    pub phong: HashMap<String, [f32; 5]>,
    pub detail_textures: HashMap<String, String>,
    pub details: HashMap<String, crate::bsp_to_gltf_core::materials::DetailParams>,
    pub envmap_masks: HashMap<String, u8>,
    /// `材质名 → WaterParams`（仅 `Water` / `%compilewater` 材质）：模型通路据此写 `vbsp_water`，
    /// 让模型内部的水体也有涟漪/反射。
    pub waters: HashMap<String, crate::bsp_to_gltf_core::materials::WaterParams>,
    /// `材质名 → RefractParams` 与法线贴图键（`Refract` 模型材质，如冰锥）。
    pub refracts: HashMap<String, crate::bsp_to_gltf_core::materials::RefractParams>,
    pub refract_normals: HashMap<String, String>,
    /// `材质名 → $color/$color2`（0..1）；仅非纯白时写入。
    pub colors: HashMap<String, [f32; 3]>,
    /// `材质名 → $alphatestreference`；仅显式声明且在 (0,1) 时写入。
    pub alpha_cutoffs: HashMap<String, f32>,
    /// `材质名 → $selfillumtint`（0..1）。
    pub selfillum_tints: HashMap<String, [f32; 3]>,
    /// `纹理键 → VTF flags`（保留 CLAMPS/CLAMPT/POINTSAMPLE 供 glTF sampler 生成）。
    pub texture_flags: HashMap<String, u32>,
    /// `材质名 → (frames, fps)`（`AnimatedTexture` 多帧 VTF filmstrip 元数据）。
    pub animated_textures: HashMap<String, (u32, f32)>,
    /// `材质名 → TextureScroll/LinearRamp 的 UV 速率`（周期/秒）。
    pub texture_scrolls: HashMap<String, [f32; 2]>,
    /// `材质名 → Sine $alpha 参数`。
    pub sine_alphas: HashMap<String, crate::bsp_to_gltf_core::materials::SineAlphaParams>,
}

/// `collect_pakfile_models` 末尾那条 `vhv` 统计日志的口径；三端 stderr 输出不同，由调用方传入。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum VhvLog {
    /// 不打印（viewer 口径）。
    Never,
    /// 无条件打印（game 口径）。
    Always,
    /// 仅当命中过 `sp_<idx>.vhv` 或存在静态道具时打印（debug 口径）。
    IfAnyProp,
}

/// 一次 [`collect_pakfile_models`] 的完整产物；三份数据一起缓存，供同一个 `BspProcessor`
/// 的多个导出入口复用，避免 debug / game 一次加载重复跑同一份收集。
pub struct PakfileModels {
    pub models: Vec<InMemoryModel>,
    pub static_props: Vec<StaticProp>,
    pub entry_names: Vec<String>,
    pub prop_lightmap_atlas: Option<crate::ppl::PropLightmapAtlas>,
}

/// [`collect_pakfile_models`] 的命名结构体版本；调用方用 `Rc<PakfileModels>` 缓存后即可
/// 在多个只读导出入口之间共享，最后由消费 BSP 的 GLB 入口 `Rc::try_unwrap` 取走所有权。
pub fn collect_pakfile_models_bundle(
    bsp: &vbsp::Bsp,
    vhv_log: VhvLog,
) -> Result<PakfileModels, String> {
    collect_pakfile_models_inner(bsp, vhv_log)
}

/// 提取被静态道具或带模型实体引用、且 `.mdl` / `.vvd` / `.dx90.vtx` 三件齐全的模型。
///
/// 返回 `(模型三件套, 静态道具放置表, PAKFILE 全部条目名)`；第三项是**未过滤**的全部条目名，
/// 供 [`pakfile_models::PakIndex`] 复用，避免为找材质再遍历 zip。
///
/// 模型引用与放置统一按 ASCII 小写和正斜杠匹配，读取时保留压缩包原始路径。
///
/// 失败语义：zip 互斥锁被毒化时返回已成型的中文错误文本，其余情况一律不失败——单个条目读取出错、
/// `sp_*.vhv` 解析失败、模型三件套缺件都只跳过该条目并计数。
pub fn collect_pakfile_models(
    bsp: &vbsp::Bsp,
    vhv_log: VhvLog,
) -> Result<(Vec<InMemoryModel>, Vec<StaticProp>, Vec<String>), String> {
    let bundle = collect_pakfile_models_inner(bsp, vhv_log)?;
    Ok((bundle.models, bundle.static_props, bundle.entry_names))
}

fn model_key(path: &str) -> String {
    path.replace('\\', "/").to_ascii_lowercase()
}

fn collect_pakfile_models_inner(
    bsp: &vbsp::Bsp,
    vhv_log: VhvLog,
) -> Result<PakfileModels, String> {
    // 1. 被静态道具**或带模型实体**（`prop_dynamic` 等）引用的模型路径集合
    let mut referenced = HashMap::<String, HashSet<String>>::new();
    let prop_models = bsp.static_props().map(|p| p.model().to_string());
    let ent_models = bsp
        .entities
        .iter()
        .filter_map(|e| e.prop("model").ok().map(|m| m.to_string()));
    for m in prop_models.chain(ent_models) {
        referenced.entry(model_key(&m)).or_default().insert(m);
    }

    // 2. 枚举 PAKFILE 全部条目，zip 只锁一次；同一遍扫描顺手读走 prop_static 的
    //    逐顶点预烘焙光照 `sp_<idx>.vhv` / `sp_hdr_<idx>.vhv`（键 = prop 下标），不额外开锁。
    let zip = bsp.pack.clone().into_zip();
    let mut zip_guard = zip.lock().map_err(|e| format!("pakfile 锁定失败: {e}"))?;
    let mut entry_names: Vec<String> = Vec::with_capacity(zip_guard.len());
    let mut vhv_blobs: HashMap<usize, (Vec<u8>, bool)> = HashMap::new();
    let mut ppl_blobs: HashMap<usize, Vec<u8>> = HashMap::new();
    for i in 0..zip_guard.len() {
        if let Ok(mut entry) = zip_guard.by_index(i) {
            let name = entry.name().to_string();
            let lower = name.to_ascii_lowercase();
            // 只收 sp_<数字>.vhv；HDR 版（sp_hdr_<数字>.vhv）优先且不被非 HDR 版覆盖：
            // 条目名先整体小写，再要求 sp_ 前缀 + .vhv 后缀，中段剥掉 hdr_ 后须能解析成 usize
            // 下标，读出的字节非空才算命中。写入条件是 `is_hdr || !contains_key(idx)`。
            if lower.starts_with("sp_") && lower.ends_with(".vhv") {
                let mid = &lower[3..lower.len() - 4];
                let (idx_part, is_hdr) = match mid.strip_prefix("hdr_") {
                    Some(rest) => (rest, true),
                    None => (mid, false),
                };
                if let Ok(idx) = idx_part.parse::<usize>() {
                    let mut buf = Vec::with_capacity(entry.size() as usize);
                    if std::io::Read::read_to_end(&mut entry, &mut buf).is_ok() && !buf.is_empty() {
                        if is_hdr || !vhv_blobs.contains_key(&idx) {
                            vhv_blobs.insert(idx, (buf, is_hdr));
                        }
                    }
                }
            } else if lower.starts_with("texelslighting_") && lower.ends_with(".ppl") {
                let idx_part = &lower["texelslighting_".len()..lower.len() - 4];
                if let Ok(idx) = idx_part.parse::<usize>() {
                    let mut buf = Vec::with_capacity(entry.size() as usize);
                    if std::io::Read::read_to_end(&mut entry, &mut buf).is_ok() && !buf.is_empty() {
                        ppl_blobs.insert(idx, buf);
                    }
                }
            }
            entry_names.push(name);
        }
    }
    drop(zip_guard);

    // 相同路径的大小写变体只导出一次，精确命中的条目优先，保持包内顺序。
    let mut selected = HashMap::new();
    for (index, name) in entry_names.iter().enumerate() {
        let key = model_key(name);
        if !key.ends_with(".mdl") { continue; }
        let Some(spellings) = referenced.get(&key) else { continue };
        let slot = selected.entry(key).or_insert(index);
        if spellings.contains(name) && !spellings.contains(&entry_names[*slot]) {
            *slot = index;
        }
    }
    let mut indices: Vec<_> = selected.into_values().collect();
    indices.sort_unstable();
    let mut models: Vec<InMemoryModel> = Vec::new();
    for index in indices {
        let name = &entry_names[index];
        let vvd_name = format!("{}.vvd", &name[..name.len() - 4]); // 去尾部 4 字节（`.mdl`，任意大小写）再拼后缀
        let vtx_name = format!("{}.dx90.vtx", &name[..name.len() - 4]);
        let mdl = match bsp.pack.get(name) {
            Ok(Some(d)) => d,
            _ => continue,
        };
        let vvd = match bsp.pack.get(&vvd_name) {
            Ok(Some(d)) => d,
            _ => continue,
        };
        let vtx = match bsp.pack.get(&vtx_name) {
            Ok(Some(d)) => d,
            _ => continue,
        };
        models.push(InMemoryModel {
            name: name.clone(),
            mdl,
            vvd,
            vtx,
        });
    }

    // 4. 解析并打包静态道具逐 texel 光照图（`texelslighting_<idx>.ppl`）。
    let mdl_checksums: HashMap<String, u32> = models
        .iter()
        .filter_map(|m| {
            if m.mdl.len() < 12 {
                return None;
            }
            let csum = u32::from_le_bytes([m.mdl[8], m.mdl[9], m.mdl[10], m.mdl[11]]);
            Some((model_key(&m.name), csum))
        })
        .collect();
    let mut ppl_entries: Vec<(usize, crate::ppl::PropTexelLightmap)> = Vec::new();
    for (i, prop) in bsp.static_props().enumerate() {
        if prop
            .flags
            .contains(vbsp::StaticPropLumpFlags::NO_PER_TEXEL_LIGHTING)
        {
            continue;
        }
        let Some(raw) = ppl_blobs.get(&i) else {
            continue;
        };
        let Some(lm) = crate::ppl::parse_ppl(raw) else {
            continue;
        };
        if let Some(&expected) = mdl_checksums.get(&model_key(prop.model())) {
            if lm.checksum != expected {
                continue;
            }
        }
        ppl_entries.push((i, lm));
    }
    let (prop_lightmap_atlas, ppl_rects) = match crate::ppl::pack_prop_lightmaps(&ppl_entries) {
        Some((atlas, rects)) => (Some(atlas), rects),
        None => (None, HashMap::new()),
    };

    // 5. 静态道具放置表：GLB 节点与碰撞体共用同一份派生，逐实例按优先级挂光照——
    //    第 0 级是 `.ppl` 逐 texel 光照图集（`lightmap_rect`），第 1 级是 `vhv_blobs`
    //    逐顶点预烘焙光照，第 2 级是 `bsp.prop_ambient_cube(i)` 的 leaf ambient cube。
    let mut vhv_ok = 0usize;
    let mut vhv_bad = 0usize;
    let static_props: Vec<StaticProp> = bsp
        .static_props()
        .enumerate()
        .map(|(i, prop)| {
            let lightmap_placement = ppl_rects.get(&i).copied();
            let lightmap_rect = lightmap_placement.map(|p| p.rect);
            let lightmap_page = lightmap_placement.map(|p| p.page).unwrap_or(0);
            let vertex_lighting = if lightmap_rect.is_some()
                || prop
                    .flags
                    .contains(vbsp::StaticPropLumpFlags::NO_PER_VERTEX_LIGHTING)
            {
                None
            } else {
                match vhv_blobs
                    .get(&i)
                    .and_then(|(b, is_hdr)| crate::vhv::parse_vhv_with_mode(b, *is_hdr))
                {
                    Some(v) => {
                        vhv_ok += 1;
                        Some(v.colors)
                    }
                    None => {
                        if vhv_blobs.contains_key(&i) {
                            vhv_bad += 1;
                        }
                        None
                    }
                }
            };
            StaticProp {
                model: prop.model().to_string(),
                origin: [prop.origin.x, prop.origin.y, prop.origin.z],
                angles: prop.angles(),
                scale: [prop.scale.x, prop.scale.y, prop.scale.z],
                solid: prop.solid as u8,
                skin: prop.skin,
                ambient_cube: bsp.prop_ambient_cube(i),
                vertex_lighting,
                lightmap_rect,
                lightmap_page,
            }
        })
        .collect();

    let log = match vhv_log {
        VhvLog::Never => false,
        VhvLog::Always => true,
        VhvLog::IfAnyProp => !vhv_blobs.is_empty() || !ppl_blobs.is_empty() || !static_props.is_empty(),
    };
    if log {
        let page_count = prop_lightmap_atlas.as_ref().map(|a| a.pages.len()).unwrap_or(0);
        eprintln!(
            "[vhv] prop 光照：ppl 命中 {} / 打包 {}（{} 页），vhv 命中 {} / 成功 {} / 失败 {}，共 {} 个 prop",
            ppl_blobs.len(),
            ppl_rects.len(),
            page_count,
            vhv_blobs.len(),
            vhv_ok,
            vhv_bad,
            static_props.len()
        );
    }

    Ok(PakfileModels {
        models,
        static_props,
        entry_names,
        prop_lightmap_atlas,
    })
}

/// 从 BSP 实体里挑出**真光源**（`light` / `light_spot` / `light_environment`），
/// 转成 `model_integrator::Entity` 供集成器消费。
///
/// 只认这三个 `classname`（逐字符比较，实体文本已在解析期整体小写），其余实体跳过。每个命中实体取
/// `model` / `origin` / `angles` / `scale` 与 6 个光照键 `_light` / `_cone` / `_inner_cone` /
/// `_constant_attn` / `_linear_attn` / `_quadratic_attn`，外加 `pitch`；这些键缺失时对应字段为
/// `None`。消费方据此写 `KHR_lights_punctual`。
pub fn collect_light_entities(bsp: &vbsp::Bsp) -> Vec<model_integrator::Entity> {
    const LIGHT_CLASSNAMES: &[&str] = &["light", "light_spot", "point_spotlight", "light_environment"];
    let mut out = Vec::new();
    for (idx, ent) in bsp.entities.iter().enumerate() {
        let Ok(classname) = ent.prop("classname") else {
            continue;
        };
        if !LIGHT_CLASSNAMES.contains(&classname) {
            continue;
        }
        let prop = |key: &'static str| ent.prop(key).ok().map(|s| s.to_string());
        out.push(model_integrator::Entity {
            properties: model_integrator::EntityProperties {
                classname: classname.to_string(),
                model: prop("model"),
                origin: prop("origin"),
                angles: prop("angles"),
                scale: prop("scale"),
                // `point_spotlight` 使用 `rendercolor` 而非 `_light`；缺失 `_light` 时回落 `rendercolor`
                // 使红色/绿色等彩色射灯不再退化成纯白。
                light: prop("_light").or_else(|| prop("rendercolor")),
                cone: prop("_cone"),
                inner_cone: prop("_inner_cone"),
                constant_attn: prop("_constant_attn"),
                linear_attn: prop("_linear_attn"),
                quadratic_attn: prop("_quadratic_attn"),
                pitch: prop("pitch"),
                spotlight_width: prop("spotlightwidth"),
                spotlight_length: prop("spotlightlength"),
                entity_index: Some(idx as u32),
                parentname: prop("parentname").filter(|s| !s.is_empty()),
                spawnflags: prop("spawnflags").and_then(|s| s.trim().parse::<u32>().ok()),
            },
            ambient_cube: None, // 灯实体没有模型，不查 leaf ambient cube
        });
    }
    out
}


/// 把内存三件套读成 `vmdl::Model`：按 `Mdl` → `Vtx` → `Vvd` 顺序读，任一环节 `Err` 即返回 `None`。
///
/// 只判成败、不区分失败原因，故调用点无法分辨是哪一个文件坏了。
pub fn load_vmdl(m: &InMemoryModel) -> Option<vmdl::Model> {
    let mdl = vmdl::Mdl::read(&m.mdl).ok()?;
    let vtx = vmdl::Vtx::read(&m.vtx).ok()?;
    let vvd = vmdl::Vvd::read(&m.vvd).ok()?;
    Some(vmdl::Model::from_parts(mdl, vtx, vvd))
}

/// 从 PAKFILE 条目名构建 VMT **基名索引**：`基名小写 → 去掉 materials/ 前缀与 .vmt 后缀的路径`。
///
/// 只收 `materials/` 下、以 `.vmt` 结尾的条目；值保留条目原始大小写（`Packfile::get` 按名精确
/// 匹配）。产物填进 `bsp_to_gltf_core::ConvertOptions` 的 `vmt_stem_index`，供世界面的贴图名在
/// 精确候选全部落空时按基名回退取 `$basetexture` 等标注（texinfo 名形如
/// `METAL/METALGRATE013A2`，包内同名 VMT 却在别的子目录下）。
///
/// 同名多条时取**路径最短**者；与当前值等长时保留先到的一条。
pub fn build_vmt_stem_index(entry_names: &[String]) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    for name in entry_names {
        let norm = name.replace('\\', "/");
        let lower = norm.to_ascii_lowercase();
        if !lower.starts_with("materials/") || !lower.ends_with(".vmt") {
            continue;
        }
        let path = &norm["materials/".len()..norm.len() - ".vmt".len()];
        let stem = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
        match out.get(&stem) {
            Some(prev) if prev.len() <= path.len() => {}
            _ => {
                out.insert(stem, path.to_string());
            }
        }
    }
    out
}


/// 解析所有被引用模型的材质：从 PAKFILE 取 `.vmt` 得透明度标注，再按 `$basetexture` 取 `.vtf`
/// 解码为 PNG。
///
/// `decode_textures = false` 时只填 `alpha_modes` / `unlit` / `envmap_tints`、跳过图像解码
/// （碰撞体路径用此模式）；viewer 的调用点恒传 `true`（其原实现无该分支）。
///
/// 每个材质名只处理一次（`alpha_modes` 已有该键就跳过），候选路径按 `TextureInfo::search_paths`
/// 接 `Mdl::texture_paths` 的顺序展开（反斜杠归一为 `/`、去首尾 `/`），末尾再补一条裸材质名；
/// 逐条交 [`pakfile_models::PakIndex::find`] 查表，取**首个**命中。`find` 本身大小写不敏感，并按
/// 「原样 / `materials/` / `models/` / `materials/models/` 补后缀」四个候选加一条「只按基名」回退
/// 依次试。
///
/// `fallback` = 默认纹理包（textures.mtz 解压产物，键形如 `materials/<小写路径>`）：pakfile 内没有
/// 该 VTF（stock 贴图未打包）时，按 `$basetexture` 路径与材质名依次查包取低清纹理补位。传 `None`
/// 即不回落，此时没有 pakfile VTF 的材质没有贴图——模型会以基色因子着色（`alphaMode` 为 `MASK`
/// 的格栅/铁丝网会因基色 alpha 恒为 1 而整块变实心）。
///
/// 容错：候选全不中时按 alpha_mode 0（不透明）记账并继续；`$basetexture` 缺失时只跟一层 `include`
/// 指向的母材质（母材质半透明而 `patch` 自身为 0 时继承母材质的 alpha_mode）；VTF 条目找不到或
/// 解码失败都只跳过图像，不产生错误返回。
pub fn resolve_pakfile_materials(
    bsp: &vbsp::Bsp,
    models: &[InMemoryModel],
    index: &pakfile_models::PakIndex,
    decode_textures: bool,
    fallback: Option<&HashMap<String, String>>,
    vmt_fallback: Option<&HashMap<String, String>>,
) -> PakMaterials {
    let mut out = PakMaterials::default();

    // 基名索引只建一次：回退表通常约 1 万键，按调用建一份，下面 5 个取图点复用，
    // 避免每次基名兜底都重建。
    let fallback_stems = fallback.map(bsp_to_gltf_core::FallbackStemIndex::build);
    let fallback_asset = |paths: &[&str], name: &str| -> Option<(Vec<u8>, Option<String>)> {
        let fallback = fallback?;
        let stems = fallback_stems.as_ref()?;
        let fb = bsp_to_gltf_core::fallback_texture(fallback, stems, paths, 8)?;
        if fb.mime == "image/png" {
            let (png, code) = png_with_mosaic(fb.bytes, name)?;
            Some((png, Some(code)))
        } else {
            Some((fb.bytes, None))
        }
    };

    // 从 PAKFILE 取 VMT 文本并解析成标注（索引未命中时回退 vmt_fallback）
    let fetch_vmt = |path: &str| -> Option<pakfile_models::VmtInfo> {
        if let Some(entry) = index.find(path, "vmt") {
            if let Ok(Some(bytes)) = bsp.pack.get(entry) {
                return Some(pakfile_models::parse_vmt(&String::from_utf8_lossy(&bytes)));
            }
        }
        if let Some(vmts) = vmt_fallback {
            let lower = path.replace('\\', "/").to_ascii_lowercase();
            let trimmed = lower.trim_matches('/');
            let no_prefix = trimmed.strip_prefix("materials/").unwrap_or(trimmed);
            let key = no_prefix.strip_suffix(".vmt").unwrap_or(no_prefix);
            if let Some(text) = vmts.get(key) {
                return Some(pakfile_models::parse_vmt(text));
            }
        }
        None
    };

    for m in models {
        // 只读 .mdl 枚举材质（不走 from_parts，省掉 Vtx/Vvd 解析）
        let Ok(mdl) = vmdl::Mdl::read(&m.mdl) else {
            continue;
        };

        for tex in &mdl.textures {
            if out.alpha_modes.contains_key(&tex.name) {
                continue; // 同一材质名只解析一次
            }

            // 候选路径：搜索目录 + 材质名，末尾再补裸材质名
            let mut candidates: Vec<String> = Vec::new();
            for sp in tex.search_paths.iter().chain(mdl.texture_paths.iter()) {
                let sp = sp.replace('\\', "/");
                let sp = sp.trim_matches('/');
                if sp.is_empty() {
                    continue;
                }
                candidates.push(format!("{sp}/{}", tex.name));
            }
            candidates.push(tex.name.clone());

            let Some(mut info) = candidates.iter().find_map(|c| fetch_vmt(c)) else {
                // VMT 未打包 ⇒ 连 `$basetexture` 都无从得知。按**同一组候选键**（`<搜索路径>/<材质名>`
                // 加末尾的裸名）查一次回退表：模型材质名常是裸基名（`metalfence007a`），其真实键却是
                // 源资源路径（`materials/metal/metalfence007a`），`search_paths` 正是补前缀的来源。
                // 查不到再按不透明处理（保留碰撞）。
                if decode_textures {
                    let keys: Vec<&str> = candidates.iter().map(|s| s.as_str()).collect();
                    if let Some((bytes, code)) = fallback_asset(&keys, &tex.name) {
                        out.textures.insert(tex.name.clone(), bytes);
                        if let Some(code) = code {
                            out.mosaic.insert(tex.name.clone(), code);
                        }
                    }
                }
                out.alpha_modes.insert(tex.name.clone(), 0);
                continue;
            };

            // `patch` 材质：跟一层 include 拿真正的 $basetexture；母材质半透明时透明度继承
            if info.basetexture.is_none() && info.refract.is_none() {
                if let Some(inc) = info.include.clone() {
                    if let Some(base_info) = fetch_vmt(&inc) {
                        info.basetexture = base_info.basetexture;
                        info.refract = base_info.refract;
                        info.refract_normal = base_info.refract_normal;
                        if info.alpha_mode == 0 {
                            info.alpha_mode = base_info.alpha_mode;
                        }
                        if !info.unlit {
                            info.unlit = base_info.unlit;
                        }
                        if !info.additive {
                            info.additive = base_info.additive;
                        }
                        if !info.nocull {
                            info.nocull = base_info.nocull;
                        }
                        if info.bumpmap.is_none() {
                            info.bumpmap = base_info.bumpmap;
                        }
                        if info.envmap_tint.is_none() {
                            info.envmap_tint = base_info.envmap_tint;
                            info.envmap_path = base_info.envmap_path;
                        }
                        if info.envmap_params.is_none() {
                            info.envmap_params = base_info.envmap_params;
                        }
                        if info.phong.is_none() {
                            info.phong = base_info.phong;
                        }
                        if info.envmap_mask.is_none() {
                            info.envmap_mask = base_info.envmap_mask;
                        }
                        if info.color.is_none() {
                            info.color = base_info.color;
                        }
                        if info.alpha_cutoff.is_none() {
                            info.alpha_cutoff = base_info.alpha_cutoff;
                        }
                        if info.selfillum_tint.is_none() {
                            info.selfillum_tint = base_info.selfillum_tint;
                        }
                        if info.animated_fps.is_none() {
                            info.animated_fps = base_info.animated_fps;
                        }
                        if info.texture_scroll.is_none() {
                            info.texture_scroll = base_info.texture_scroll;
                        }
                        if info.sine_alpha.is_none() {
                            info.sine_alpha = base_info.sine_alpha;
                        }
                    }
                }
            }

            out.alpha_modes.insert(tex.name.clone(), info.alpha_mode);
            if info.unlit {
                out.unlit.insert(tex.name.clone());
            }
            if info.additive {
                out.additive.insert(tex.name.clone());
            }
            if info.nocull {
                out.nocull.insert(tex.name.clone());
            }
            if let Some(t) = info.envmap_tint {
                out.envmap_tints.insert(tex.name.clone(), t);
            }
            if let Some(path) = &info.envmap_path {
                out.envmap_paths.insert(tex.name.clone(), path.clone());
            }
            if let Some(ep) = info.envmap_params {
                out.envmap_params.insert(tex.name.clone(), ep);
            }
            if let Some(p) = info.phong {
                out.phong.insert(tex.name.clone(), p);
            }
            if let Some(mask) = info.envmap_mask {
                out.envmap_masks.insert(tex.name.clone(), mask);
            }
            if let Some(w) = info.water.clone() {
                out.waters.insert(tex.name.clone(), w);
            }
            if let Some(r) = info.refract.clone() {
                out.refracts.insert(tex.name.clone(), r);
            }
            if let Some(c) = info.color {
                out.colors.insert(tex.name.clone(), c);
            }
            if let Some(cut) = info.alpha_cutoff {
                out.alpha_cutoffs.insert(tex.name.clone(), cut);
            }
            if let Some(st) = info.selfillum_tint {
                out.selfillum_tints.insert(tex.name.clone(), st);
            }
            if let Some(scroll) = info.texture_scroll {
                out.texture_scrolls.insert(tex.name.clone(), scroll);
            }
            if let Some(sine) = info.sine_alpha {
                out.sine_alphas.insert(tex.name.clone(), sine);
            }

            if !decode_textures {
                continue;
            }
            if let Some(norm_path) = info.refract_normal.clone() {
                let key = format!("{}#refract", tex.name);
                let from_pak = index
                    .find(&norm_path, "vtf")
                    .and_then(|e| bsp.pack.get(e).ok().flatten())
                    .and_then(|b| decode_vtf_assets(&b, &key));
                let got = from_pak
                    .map(|(p, c)| (p, Some(c)))
                    .or_else(|| fallback_asset(&[norm_path.as_str(), tex.name.as_str()], &key));
                if let Some((bytes, code)) = got {
                    out.textures.insert(key.clone(), bytes);
                    if let Some(code) = code {
                        out.mosaic.insert(key.clone(), code);
                    }
                    out.refract_normals.insert(tex.name.clone(), key);
                }
            }
            if let Some(detail_path) = info.detail.clone() {
                let key = format!("{}#detail", tex.name);
                let from_pak = index
                    .find(&detail_path, "vtf")
                    .and_then(|e| bsp.pack.get(e).ok().flatten())
                    .and_then(|b| decode_vtf_assets(&b, &key));
                let got = from_pak
                    .map(|(p, c)| (p, Some(c)))
                    .or_else(|| fallback_asset(&[detail_path.as_str()], &key));
                if let Some((bytes, code)) = got {
                    out.textures.insert(key.clone(), bytes);
                    if let Some(code) = code {
                        out.mosaic.insert(key.clone(), code);
                    }
                    out.detail_textures.insert(tex.name.clone(), key);
                    out.details.insert(
                        tex.name.clone(),
                        crate::bsp_to_gltf_core::materials::DetailParams {
                            scale: info.detail_scale,
                            blend_factor: info.detail_blend_factor,
                            blend_mode: info.detail_blend_mode,
                        },
                    );
                }
            }
            // `$bumpmap`：法线贴图也解成 PNG 进同一张贴图表，键用 `<材质名>#bump`
            // （与基色键同源且不会与基色/其它材质重名）；`bumpmaps` 记下这层映射，`push_material`
            // 据此把**纹理下标**写进材质 extras。与基色贴图无关：基色缺失也照样收法线图。
            // 取图两路与基色同策：先 pakfile，再默认纹理包；法线 VTF 没打进图的材质若只查
            // pakfile 会静默丢法线图。查表键用 `$bumpmap` 路径本身：包内若以该路径为键，
            // 那条内容就是这张法线图；材质名作为第二候选。
            if let Some(bump) = info.bumpmap.clone() {
                let key = format!("{}#bump", tex.name);
                let from_pak = index
                    .find(&bump, "vtf")
                    .and_then(|e| bsp.pack.get(e).ok().flatten())
                    .and_then(|b| decode_vtf_assets(&b, &key));
                let got = from_pak
                    .map(|(p, c)| (p, Some(c)))
                    .or_else(|| fallback_asset(&[bump.as_str()], &key));
                if let Some((bytes, code)) = got {
                    out.textures.insert(key.clone(), bytes);
                    if let Some(code) = code {
                        out.mosaic.insert(key.clone(), code);
                    }
                    out.bumpmaps.insert(tex.name.clone(), key);
                }
            }
            let Some(base) = info.basetexture else {
                continue;
            };
            // 先在 pakfile 内按 `$basetexture` 找同路径 VTF（原始分辨率），解出 PNG 即用
            if let Some(vtf_entry) = index.find(&base, "vtf") {
                if let Ok(Some(vtf_bytes)) = bsp.pack.get(vtf_entry) {
                    let flags = crate::texture_utils::read_vtf_flags(&vtf_bytes);
                    if let Some(fps) = info.animated_fps {
                        if let Some((strip, used_frames)) =
                            crate::texture_utils::decode_vtf_filmstrip(&vtf_bytes, 32, 4096)
                        {
                            let mut png: Vec<u8> = Vec::new();
                            if strip
                                .write_to(
                                    &mut std::io::Cursor::new(&mut png),
                                    ::image::ImageFormat::Png,
                                )
                                .is_ok()
                            {
                                let code = crate::mosaic::encode::img_to_code_dyn(&strip, &tex.name);
                                if flags != 0 {
                                    out.texture_flags.insert(tex.name.clone(), flags);
                                }
                                out.animated_textures.insert(tex.name.clone(), (used_frames, fps));
                                out.textures.insert(tex.name.clone(), png);
                                out.mosaic.insert(tex.name.clone(), code);
                                continue;
                            }
                        }
                    }
                    if let Some((png, code)) = decode_vtf_assets(&vtf_bytes, &tex.name) {
                        if flags != 0 {
                            out.texture_flags.insert(tex.name.clone(), flags);
                        }
                        out.textures.insert(tex.name.clone(), png);
                        out.mosaic.insert(tex.name.clone(), code);
                        continue;
                    }
                }
            }
            // pakfile 内没有这张 VTF（stock 贴图未打包）时退到默认纹理包。查表键经
            // `bsp_to_gltf_core::fallback_key` 归一成 `materials/<小写路径>`，故这里按
            // `$basetexture` 路径与材质名依次试：模型材质名常是裸基名（`metalfence007a`），
            // 包里的键却是源资源路径（`materials/metal/metalfence007a`）。
            if let Some((bytes, code)) = fallback_asset(&[base.as_str(), tex.name.as_str()], &tex.name) {
                out.textures.insert(tex.name.clone(), bytes);
                if let Some(code) = code {
                    out.mosaic.insert(tex.name.clone(), code);
                }
            }
        }
    }

    out
}

fn probe_pakfile_vtf(bsp: &vbsp::Bsp, index: &pakfile_models::PakIndex, path: &str) -> bool {
    let Some(entry) = index.find(path, "vtf") else {
        return false;
    };
    let Ok(Some(bytes)) = bsp.pack.get(entry) else {
        return false;
    };
    texture_utils::dxt::extract_vtf_dxt(&bytes).is_some() || texture_utils::from_bytes(&bytes).is_ok()
}

/// 预扫嵌入模型（MDL）材质在 `resolve_pakfile_materials` 中会查询的所有回退候选键组，
/// 仅做 VTF 头部存在性/可解性探测，不解码像素。
pub fn collect_pakfile_fallback_candidates(
    bsp: &vbsp::Bsp,
    models: &[InMemoryModel],
    index: &pakfile_models::PakIndex,
    vmt_fallback: Option<&HashMap<String, String>>,
) -> Vec<Vec<String>> {
    let mut out: Vec<Vec<String>> = Vec::new();
    let mut seen_mats: std::collections::HashSet<String> = std::collections::HashSet::new();

    let fetch_vmt = |path: &str| -> Option<pakfile_models::VmtInfo> {
        if let Some(entry) = index.find(path, "vmt") {
            if let Ok(Some(bytes)) = bsp.pack.get(entry) {
                return Some(pakfile_models::parse_vmt(&String::from_utf8_lossy(&bytes)));
            }
        }
        if let Some(vmts) = vmt_fallback {
            let lower = path.replace('\\', "/").to_ascii_lowercase();
            let trimmed = lower.trim_matches('/');
            let no_prefix = trimmed.strip_prefix("materials/").unwrap_or(trimmed);
            let key = no_prefix.strip_suffix(".vmt").unwrap_or(no_prefix);
            if let Some(text) = vmts.get(key) {
                return Some(pakfile_models::parse_vmt(text));
            }
        }
        None
    };

    for m in models {
        let Ok(mdl) = vmdl::Mdl::read(&m.mdl) else {
            continue;
        };
        for tex in &mdl.textures {
            if !seen_mats.insert(tex.name.clone()) {
                continue;
            }
            let mut candidates: Vec<String> = Vec::new();
            for sp in tex.search_paths.iter().chain(mdl.texture_paths.iter()) {
                let sp = sp.replace('\\', "/");
                let sp = sp.trim_matches('/');
                if sp.is_empty() {
                    continue;
                }
                candidates.push(format!("{sp}/{}", tex.name));
            }
            candidates.push(tex.name.clone());

            let Some(mut info) = candidates.iter().find_map(|c| fetch_vmt(c)) else {
                out.push(candidates);
                continue;
            };
            if info.basetexture.is_none() && info.refract.is_none() {
                if let Some(inc) = info.include.clone() {
                    if let Some(base_info) = fetch_vmt(&inc) {
                        info.basetexture = base_info.basetexture;
                        info.refract = base_info.refract;
                        info.refract_normal = base_info.refract_normal;
                        if info.bumpmap.is_none() {
                            info.bumpmap = base_info.bumpmap;
                        }
                        if info.detail.is_none() {
                            info.detail = base_info.detail;
                        }
                    }
                }
            }
            if let Some(norm_path) = info.refract_normal.as_deref() {
                if !probe_pakfile_vtf(bsp, index, norm_path) {
                    out.push(vec![norm_path.to_string(), tex.name.clone()]);
                }
            }
            if let Some(detail_path) = info.detail.as_deref() {
                if !probe_pakfile_vtf(bsp, index, detail_path) {
                    out.push(vec![detail_path.to_string()]);
                }
            }
            if let Some(bump) = info.bumpmap.as_deref() {
                if !probe_pakfile_vtf(bsp, index, bump) {
                    out.push(vec![bump.to_string()]);
                }
            }
            if let Some(base) = info.basetexture.as_deref() {
                if !probe_pakfile_vtf(bsp, index, base) {
                    out.push(vec![base.to_string(), tex.name.clone()]);
                }
            }
        }
    }
    out
}

/// VTF 字节 → PNG 字节：取最高分辨率图的第 0 帧重新编码。
///
/// 与各端导出的 `decode_vtf_to_png` 是同一实现的三步（VTF 解析 / 图像解码 / PNG 编码），
/// VTF 字节 → `(PNG 字节, mosaic 字节码)`；VTF 解析或解码失败一律折成 `None`。
///
/// 两样一起出是刻意的：mosaic 只需把图缩到 ≤50 像素，而这里本来就已经解出了整张图。
/// `name` 原样写进 mosaic 字节码的 `B[name:WxH]` 字段，须与调用方插进
/// [`PakMaterials::mosaic`] 的键一致（口径同 `BspProcessor::export_mosaic_manifest`）。
///
/// 差别只在失败一律折成 `None`——调用点都不区分失败原因，需要带上下文的错误文本时由各端
/// 自己的导出函数给出。
fn decode_vtf_assets(data: &[u8], name: &str) -> Option<(Vec<u8>, String)> {
    if let Some(dxt) = texture_utils::dxt::extract_vtf_dxt(data) {
        if let Some(mip_img) = dxt.decode_mip_for_mosaic() {
            let mosaic = crate::mosaic::encode::img_to_code_dyn(&mip_img, name);
            return Some((dxt.to_vdxt_bytes(), mosaic));
        }
    }
    let vtf = texture_utils::from_bytes(data).ok()?;
    let image = vtf.highres_image.decode(0).ok()?;

    let mosaic = crate::mosaic::encode::img_to_code_dyn(&image, name);
    let mut output: Vec<u8> = Vec::new();
    image
        .write_to(
            &mut std::io::Cursor::new(&mut output),
            ::image::ImageFormat::Png,
        )
        .ok()?;

    Some((output, mosaic))
}

/// 给一条**只拿得到 PNG 字节**的通路补上 mosaic（默认纹理包的 `fallback_texture_png` 产物）。
///
/// 这条路上图已经被编成 PNG 了，所以这里必须解一次 PNG 才能算 mosaic —— VTF 那条路不走它
/// （那条路图还在手里，见 [`decode_vtf_assets`]）。
fn png_with_mosaic(png: Vec<u8>, name: &str) -> Option<(Vec<u8>, String)> {
    let code = crate::mosaic::encode::img_to_code(&png, name).ok()?;
    Some((png, code))
}

// ---------------------------------------------------------------------------
// 碰撞体导出：过滤参数与 brush / 模型归属派生
// ---------------------------------------------------------------------------

/// 碰撞体导出过滤参数，由前端以 JSON 传入，控制导出哪些 brush。所有字段可选，缺失时用默认值：
/// - `include_ladder` / `include_solid`（默认 true）：是否导出 LADDER / SOLID brush；
/// - `min_brush_volume`（f32，默认 0）：跳过 AABB 体积小于此值的 brush；
/// - `skip_sky`（默认 false）：跳过含 SKY 纹理的 brush。**碰撞只看 contents**，纹理不参与；
/// - `skip_nodraw`（默认 false）：跳过含 NODRAW 纹理的 brush（NODRAW 只影响渲染不影响碰撞）。
///
/// 示例：`{"skip_sky": false, "min_brush_volume": 100.0}`。
#[derive(serde::Deserialize, Clone)]
pub struct ColliderFilter {
    #[serde(default = "default_true")]
    pub include_ladder: bool,
    #[serde(default = "default_true")]
    pub include_solid: bool,
    #[serde(default)]
    pub min_brush_volume: f32,
    #[serde(default)]
    pub skip_sky: bool,
    #[serde(default)]
    pub skip_nodraw: bool,
}

/// 与 serde 默认一致（`include_*` = true，`skip_*` = false）；
/// `#[derive(Default)]` 会为 bool 生成 false，与 `#[serde(default = "default_true")]` 不一致。
impl Default for ColliderFilter {
    fn default() -> Self {
        ColliderFilter {
            include_ladder: true,
            include_solid: true,
            min_brush_volume: 0.0,
            skip_sky: false,
            skip_nodraw: false,
        }
    }
}

/// serde 的 `bool` 字段默认值：缺失即 `true`。
fn default_true() -> bool {
    true
}

/// Source 引擎中**无物理碰撞**的实体（brush 只是触发/标记区域，玩家可穿过）。
///
/// 这些实体 brush 不参与玩家碰撞（MASK_PLAYERSOLID 不包含 trigger 面）：
/// `trigger_*` / `func_illusionary` / `func_occluder` / `func_dustmotes` / `func_areaportal` /
/// `func_precipitation` / `func_dustcloud` / `func_smokevolume` / `func_lod`。
/// 若导出为固体碰撞体，玩家会在触发区域踩到透明空气墙。
///
/// `func_dustcloud` / `func_smokevolume` 是纯视觉体积（`CFunc_DustCloud` / `CFuncSmokeVolume`
/// 都 `SetSolid(SOLID_NONE)`）；`func_lod` 同理（`CFunc_LOD` 只做距离淡出）。如 `surf_voyager` 的
/// 全部 64 个出生点都在一个 `func_dustcloud` 体积内，当固体导出会把玩家整局卡死。
///
/// `func_buyzone` 是 CS:GO 的购买区触发体积（L4D2 引擎没有该类，实体创建失败、brush 不参与
/// 玩家碰撞）；ze_cursed_bear_tales 的 3 个 `func_buyzone` 体积正好罩住 T/CT 出生点房间，
/// 若被当固体，玩家出生即嵌在实心里、全候选无解 ⇒ 整局冻结（WASD 完全不动）。
pub fn entity_is_non_solid(classname: &str) -> bool {
    vbsp::dialects::entity_is_non_solid(vbsp::BspDialect::Css, classname)
}

pub fn entity_is_non_solid_for_dialect(dialect: vbsp::BspDialect, classname: &str) -> bool {
    vbsp::dialects::entity_is_non_solid(dialect, classname)
}

/// 实体 → 模型 classname 映射（`model="*N"` 实体）；model[0]（worldspawn）为 None。
pub fn model_classnames(bsp: &vbsp::Bsp) -> Vec<Option<String>> {
    let mut m: Vec<Option<String>> = vec![None; bsp.models.len()];
    for ent in bsp.entities.iter() {
        let Ok(model_raw) = ent.prop("model") else {
            continue;
        };
        let model_raw = model_raw.to_string();
        if !model_raw.starts_with('*') {
            continue;
        }
        let Ok(mi) = model_raw[1..].parse::<usize>() else {
            continue;
        };
        if mi == 0 || mi >= m.len() || m[mi].is_some() {
            continue; // 跳过 worldspawn 与重复引用（首个实体优先）
        }
        let Ok(cls) = ent.prop("classname") else {
            continue;
        };
        m[mi] = Some(cls.to_string());
    }
    m
}

/// 仅用于玩家碰撞导出。可穿过的运动控制器仍需保留实体体积、父子关系和渲染。
fn player_passable(cls: &str, flags: i64) -> bool {
    let mask = match cls {
        "func_rotating" => 64,
        "func_movelinear" | "func_tracktrain" => 8,
        "func_door" | "func_door_rotating" => 4 | 8,
        _ => 0,
    };
    flags & mask != 0
}

/// 模型下标 → 该 `*N` 子模型在玩家物理层是否**永久无碰撞**（worldspawn `model[0]` 为 `false`）。
///
/// 以下三类子模型均返回 `true`（物理碰撞导出直接跳过，不影响渲染可见性）：
/// 1. **孤立子模型**：没有任何实体引用 `model="*N"`（EntSpy / Stripper 等编辑实体 lump 删掉触发器
///    实体后残留的 `*N` 模型）；Source 引擎中只有实体调用 `SetModel("*N")` 才会装入物理世界。
/// 2. **无碰撞实体类**：[`entity_is_non_solid`] 命中（`trigger_*` / `func_illusionary` / `func_buyzone` 等）。
/// 3. **永不阻挡玩家**：`func_brush` 的 Never Solid 或运动实体各自的穿透标志。
pub fn model_is_non_solid(bsp: &vbsp::Bsp) -> Vec<bool> {
    let mut non_solid = vec![true; bsp.models.len()];
    if !non_solid.is_empty() {
        non_solid[0] = false;
    }
    let mut seen = vec![false; bsp.models.len()];
    for ent in bsp.entities.iter() {
        let Ok(model_raw) = ent.prop("model") else {
            continue;
        };
        if !model_raw.starts_with('*') {
            continue;
        }
        let Ok(mi) = model_raw[1..].parse::<usize>() else {
            continue;
        };
        if mi == 0 || mi >= non_solid.len() || seen[mi] {
            continue; // 跳过 worldspawn 与重复引用（与 model_classnames 同口径：首个实体优先）
        }
        seen[mi] = true;
        let Ok(cls) = ent.prop("classname") else {
            continue;
        };
        let never_solid_brush = cls == "func_brush"
            && ent
                .prop("solidity")
                .ok()
                .and_then(|v| v.trim().parse::<i64>().ok())
                == Some(1);
        let flags = ent.prop("spawnflags").ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .unwrap_or(0);
        non_solid[mi] = entity_is_non_solid(cls) || never_solid_brush || player_passable(cls, flags);
    }
    non_solid
}

/// brush → 模型索引映射（遍历 model.head_node 收集）；worldspawn 与无归属 brush 为 None。
pub fn brush_model_indices(bsp: &vbsp::Bsp) -> Vec<Option<usize>> {
    let mut map: Vec<Option<usize>> = vec![None; bsp.brushes.len()];
    for (mi, model) in bsp.models.iter().enumerate() {
        if mi == 0 {
            continue; // worldspawn 的 brush 归属模型 0（None）
        }
        let mut stack: Vec<i32> = vec![model.head_node];
        while let Some(node_idx) = stack.pop() {
            if node_idx < 0 {
                let leaf_idx = (!node_idx) as usize;
                let Some(leaf) = bsp.leaves.get(leaf_idx) else {
                    continue;
                };
                let start = leaf.first_leaf_brush as usize;
                let count = leaf.leaf_brush_count as usize;
                for k in start..(start + count).min(bsp.leaf_brushes.len()) {
                    if let Some(lb) = bsp.leaf_brushes.get(k) {
                        let bi = lb.brush as usize;
                        if bi < map.len() && map[bi].is_none() {
                            map[bi] = Some(mi);
                        }
                    }
                }
            } else if let Some(node) = bsp.nodes.get(node_idx as usize) {
                stack.push(node.children[0] as i32);
                stack.push(node.children[1] as i32);
            }
        }
    }
    map
}

/// 模型下标 → 实体下标（`model="*N"` 实体的枚举顺序下标）；worldspawn 与未被引用的 model 为 None。
/// 重复引用同一模型时取**首个**实体（与 `model_classnames` 同口径）。
///
/// 实体下标 = `Entities::iter()` 的枚举顺序，与 `export_entity_io` / GLB extras 的
/// `vbsp_entity_index` 及 TS 实体系统同序；brush 实体的运行期碰撞开关按这个下标定位。
pub fn model_entity_indices(bsp: &vbsp::Bsp) -> Vec<Option<usize>> {
    let mut map: Vec<Option<usize>> = vec![None; bsp.models.len()];
    for (entity_index, ent) in bsp.entities.iter().enumerate() {
        let Ok(model_raw) = ent.prop("model") else {
            continue;
        };
        if !model_raw.starts_with('*') {
            continue;
        }
        let Ok(mi) = model_raw[1..].parse::<usize>() else {
            continue;
        };
        if mi == 0 || mi >= map.len() || map[mi].is_some() {
            continue; // 跳过 worldspawn 与重复引用（首个实体优先）
        }
        map[mi] = Some(entity_index);
    }
    map
}

/// brush 下标 → 所属实体下标（`-1` = worldspawn 或无实体归属）。
///
/// 物理侧拿它与 [`entity_start_solid`] 一起决定「出生时这块 brush 是否实心」，并在运行期按
/// 实体下标开关碰撞（`PhysWorld::set_brush_solid`）。世界几何（worldspawn）恒为实心。
pub fn brush_entity_indices(bsp: &vbsp::Bsp) -> Vec<i32> {
    let brush_models = brush_model_indices(bsp);
    let model_entities = model_entity_indices(bsp);
    brush_models
        .iter()
        .map(|model| match model {
            Some(mi) => model_entities
                .get(*mi)
                .copied()
                .flatten()
                .map(|e| e as i32)
                .unwrap_or(-1),
            None => -1,
        })
        .collect()
}

/// 每个实体**出生时**是否实心（`true` = 实心；非 brush 类恒 `true`，仅 brush 类有意义）。
///
/// 规则唯一真源；TS 侧 `src/ts-shared/entity/start-solid.ts` 是它的逐字镜像，两侧共用
/// `src/ts-shared/entity/start-solid-cases.json` 契约夹具（本文件 `#[cfg(test)]` 与
/// `src/scripts/check-entity-start-solid.mjs` 都读同一份）。改规则必须同时改两侧与夹具。
///
/// 消费方是 brush JSON 导出：初始关的实体 brush 带上 `start_solid=false`，物理世界建好后
/// 这些碰撞体不参与查询，避免出现「实体层判关、物理层仍当实心墙」。
pub fn entity_start_solid(bsp: &vbsp::Bsp) -> Vec<bool> {
    bsp.entities
        .iter()
        .map(|ent| {
            let Ok(classname) = ent.prop("classname") else {
                return true;
            };
            eval_entity_start_solid(
                classname,
                ent.prop("startdisabled").ok(),
                ent.prop("spawnflags").ok(),
                ent.prop("spawnpos").ok(),
            )
        })
        .collect()
}

/// [`entity_start_solid`] 的纯判定核心：只看 classname 与三条 KV 原文，不依赖完整 BSP。
///
/// 口径与 Source 一致：`spawnflags` / `StartDisabled` / `spawnpos` 都是 KV 文本，
/// `trim()` 后必须**整体**是 i64，否则当 0（`"1abc"` 是 0，不是 1——`parseFloat`/`atoi`
/// 会截断成 1，TS 侧须用同样的整体解析）。
///
/// - `func_wall_toggle`：`spawnflags & 1 == 0`（bit0 = START_OFF；**不看** StartDisabled）；
/// - `func_brush`：`StartDisabled == 0`（不看 spawnflags）；
/// - `func_door` | `func_door_rotating` | `func_water_analog`：
///   `spawnpos == 0 && spawnflags & 512 == 0`（512 = START_OPEN_OBSOLETE）；
/// - 其余（含未知类、`func_movelinear` / `func_rotating`）：恒实心。
pub fn eval_entity_start_solid(
    classname: &str,
    startdisabled: Option<&str>,
    spawnflags: Option<&str>,
    spawnpos: Option<&str>,
) -> bool {
    let parse_int = |value: Option<&str>| -> i64 {
        value
            .and_then(|raw| raw.trim().parse::<i64>().ok())
            .unwrap_or(0)
    };
    match classname {
        "func_wall_toggle" => parse_int(spawnflags) & 1 == 0,
        "func_brush" => parse_int(startdisabled) == 0,
        "func_door" | "func_door_rotating" | "func_water_analog" => {
            parse_int(spawnpos) == 0 && parse_int(spawnflags) & 512 == 0
        }
        _ => true,
    }
}

/// 确定每个 brush 应平移的模型 origin（Z-up 世界坐标）。
///
/// 实体模型的 brush 几何以局部坐标存储（相对实体 origin），而 `dmodel_t.origin` 字段在本工具链的
/// BSP 中不可靠（常为垃圾值或 0），权威来源是 entities lump 中实体的 `origin` keyvalue（与
/// `parse_teleports` 一致）。worldspawn（model[0]）局部即世界，无需平移；无实体引用的 model 跳过。
pub fn build_brush_model_origins(bsp: &vbsp::Bsp) -> Vec<[f32; 3]> {
    let mut origins = vec![[0.0f32; 3]; bsp.brushes.len()];

    // 1. 实体 → 模型 origin 映射（model="*N" 实体的 origin 为权威位置）
    let mut model_origins: Vec<Option<[f32; 3]>> = vec![None; bsp.models.len()];
    for ent in bsp.entities.iter() {
        let Ok(model_raw) = ent.prop("model") else {
            continue;
        };
        let model_raw = model_raw.to_string();
        if !model_raw.starts_with('*') {
            continue;
        }
        let Ok(mi) = model_raw[1..].parse::<usize>() else {
            continue;
        };
        if mi == 0 || mi >= model_origins.len() || model_origins[mi].is_some() {
            continue; // 跳过 worldspawn 与重复引用（首个实体优先）
        }
        let Ok(origin_raw) = ent.prop("origin") else {
            continue; // 无 origin keyvalue（如 func_door 旋转摆法）→ 不平移
        };
        let Ok(origin) = origin_raw.parse::<vbsp::Vector>() else {
            continue;
        };
        model_origins[mi] = Some(origin.into());
    }

    // 2. brush → 模型归属：从 model.head_node 遍历 BSP 树收集 brush
    for (mi, model) in bsp.models.iter().enumerate() {
        if mi == 0 {
            continue;
        }
        let Some(origin) = model_origins[mi] else {
            continue;
        };
        let mut stack: Vec<i32> = vec![model.head_node];
        while let Some(node_idx) = stack.pop() {
            if node_idx < 0 {
                // 负数 → leaf（~idx）
                let leaf_idx = (!node_idx) as usize;
                let Some(leaf) = bsp.leaves.get(leaf_idx) else {
                    continue;
                };
                let start = leaf.first_leaf_brush as usize;
                let count = leaf.leaf_brush_count as usize;
                for k in start..(start + count).min(bsp.leaf_brushes.len()) {
                    if let Some(lb) = bsp.leaf_brushes.get(k) {
                        let bi = lb.brush as usize;
                        if bi < origins.len() {
                            origins[bi] = origin;
                        }
                    }
                }
            } else if let Some(node) = bsp.nodes.get(node_idx as usize) {
                stack.push(node.children[0] as i32);
                stack.push(node.children[1] as i32);
            }
        }
    }
    origins
}

/// 计算 brush 顶点的 AABB 体积（粗略过滤用；非凸包真实体积，足以过滤过小 brush）。
pub fn aabb_volume(verts: &[[f32; 3]]) -> f32 {
    if verts.is_empty() {
        return 0.0;
    }
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    for v in verts {
        for i in 0..3 {
            if v[i] < min[i] {
                min[i] = v[i];
            }
            if v[i] > max[i] {
                max[i] = v[i];
            }
        }
    }
    (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2])
}

// ---------------------------------------------------------------------------
// 实体 I/O 数据：无损实体原文 + 全部 brush 实体的世界凸包
// ---------------------------------------------------------------------------

/// entities lump 的无损原文 + 每个 `model="*N"` 实体的 brush 体积。
///
/// 这条通路是 Source 实体 I/O 的数据入口，与 `parse_entities()`（小写化 + `BTreeMap`
/// 丢重复键 + outputs 裸字符串）**互不影响**：新系统只读本结构。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EntityIoData {
    /// entities lump 无损原文：保留键/值大小写、重复键、`OnXxx` 输出键、
    /// 以及 ESC(`0x1b`) / 逗号分隔的 I/O 连接串。等价于引擎 `CEntityMapData` 的输入。
    pub entities_text: String,
    /// 有 `model="*N"` 的实体（trigger_* / func_* 等 brush 实体）。
    pub volumes: Vec<EntityVolume>,
    /// PAKFILE 内的 `.nut` 脚本：保留原始条目路径，值为 UTF-8 lossy 文本。
    /// 文件后缀按 ASCII 大小写不敏感匹配，目录与其他文件不收录。
    pub scripts: BTreeMap<String, String>,
}

/// 一个 brush 实体的全部凸包（Hammer 允许把多个分散 brush 绑到同一实体）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EntityVolume {
    /// 实体在 `Entities::iter()` 中的序号，与 `parse_entities()` 的 `index` 同源，
    /// 用于把体积挂回原文解析出的实体。
    pub index: usize,
    pub model: String,
    /// 实体 origin（Y-up 世界坐标）。
    pub origin: [f32; 3],
    pub brushes: Vec<EntityBrushVolume>,
}

/// Y-up 世界坐标下的凸包；平面法线朝外，内部满足 `dot(n,p) - dist <= 0`
/// （与 `src/phys/teleport.rs` 的 `TeleportTrigger.planes` 同一约定）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EntityBrushVolume {
    pub mins: [f32; 3],
    pub maxs: [f32; 3],
    /// `[nx, ny, nz, dist]`。
    pub planes: Vec<[f32; 4]>,
}

/// `[x,y,z] -> [y,z,x]`（det=+1 正交变换，BSP Z-up → Three.js / 本项目物理 Y-up）。
fn io_rotate_yup(v: [f32; 3]) -> [f32; 3] {
    [v[1], v[2], v[0]]
}

/// 三平面求交（Cramer 法则），退化（行列式近 0）返回 None。
fn io_plane_intersect(
    p1: &vbsp::Plane,
    p2: &vbsp::Plane,
    p3: &vbsp::Plane,
) -> Option<[f32; 3]> {
    let (n1, n2, n3) = (&p1.normal, &p2.normal, &p3.normal);
    let c23 = [
        n2.y * n3.z - n2.z * n3.y,
        n2.z * n3.x - n2.x * n3.z,
        n2.x * n3.y - n2.y * n3.x,
    ];
    let det = n1.x * c23[0] + n1.y * c23[1] + n1.z * c23[2];
    if det.abs() < 1e-6 {
        return None;
    }
    let c31 = [
        n3.y * n1.z - n3.z * n1.y,
        n3.z * n1.x - n3.x * n1.z,
        n3.x * n1.y - n3.y * n1.x,
    ];
    let c12 = [
        n1.y * n2.z - n1.z * n2.y,
        n1.z * n2.x - n1.x * n2.z,
        n1.x * n2.y - n1.y * n2.x,
    ];
    let inv = 1.0 / det;
    Some([
        (c23[0] * p1.dist + c31[0] * p2.dist + c12[0] * p3.dist) * inv,
        (c23[1] * p1.dist + c31[1] * p2.dist + c12[1] * p3.dist) * inv,
        (c23[2] * p1.dist + c31[2] * p2.dist + c12[2] * p3.dist) * inv,
    ])
}

/// 取某个 model 下每个 brush 的局部凸包（BSP Z-up、相对实体 origin）。
///
/// 返回 `(局部 AABB min, 局部 AABB max, 局部平面 [nx,ny,nz,dist])`。
/// 算法与三端 `parse_teleports` 的 `model_brush_aabbs` 一致，差别只在用 `BTreeSet`
/// 收集 brush 下标——保证导出顺序确定，便于 A/B 逐字节比对。
fn model_brush_convexes(
    bsp: &vbsp::Bsp,
    model_idx: usize,
) -> Vec<([f32; 3], [f32; 3], Vec<[f32; 4]>)> {
    use std::collections::BTreeSet;

    let Some(model) = bsp.models.get(model_idx) else {
        return Vec::new();
    };
    let mut stack: Vec<i32> = vec![model.head_node];
    let mut brush_set: BTreeSet<usize> = BTreeSet::new();
    while let Some(ni) = stack.pop() {
        if ni < 0 {
            let li = (!ni) as usize;
            let Some(leaf) = bsp.leaves.get(li) else {
                continue;
            };
            let start = leaf.first_leaf_brush as usize;
            let count = leaf.leaf_brush_count as usize;
            for k in start..(start + count).min(bsp.leaf_brushes.len()) {
                if let Some(lb) = bsp.leaf_brushes.get(k) {
                    brush_set.insert(lb.brush as usize);
                }
            }
        } else if let Some(node) = bsp.nodes.get(ni as usize) {
            stack.push(node.children[0] as i32);
            stack.push(node.children[1] as i32);
        }
    }

    let mut out = Vec::new();
    for bi in brush_set {
        let Some(brush) = bsp.brushes.get(bi) else {
            continue;
        };
        let start = brush.brush_side as usize;
        let count = brush.num_brush_sides as usize;
        let mut ps: Vec<&vbsp::Plane> = Vec::new();
        for s in start..(start + count).min(bsp.brush_sides.len()) {
            if let Some(side) = bsp.brush_sides.get(s) {
                if let Some(pl) = bsp.planes.get(side.plane as usize) {
                    ps.push(pl);
                }
            }
        }
        if ps.len() < 4 {
            continue;
        }
        let mut verts: Vec<[f32; 3]> = Vec::new();
        for i in 0..ps.len() {
            for j in (i + 1)..ps.len() {
                for k in (j + 1)..ps.len() {
                    let Some(v) = io_plane_intersect(ps[i], ps[j], ps[k]) else {
                        continue;
                    };
                    let mut valid = true;
                    for p in &ps {
                        let d = p.normal.x * v[0] + p.normal.y * v[1] + p.normal.z * v[2] - p.dist;
                        if d > 1.0 {
                            valid = false;
                            break;
                        }
                    }
                    if !valid {
                        continue;
                    }
                    let dup = verts.iter().any(|ev| {
                        let dx = ev[0] - v[0];
                        let dy = ev[1] - v[1];
                        let dz = ev[2] - v[2];
                        dx * dx + dy * dy + dz * dz < 0.01
                    });
                    if !dup {
                        verts.push(v);
                    }
                }
            }
        }
        if verts.len() < 4 {
            continue;
        }
        let mut mn = [f32::INFINITY; 3];
        let mut mx = [f32::NEG_INFINITY; 3];
        for v in &verts {
            for a in 0..3 {
                mn[a] = mn[a].min(v[a]);
                mx[a] = mx[a].max(v[a]);
            }
        }
        let planes: Vec<[f32; 4]> = ps
            .iter()
            .map(|p| [p.normal.x, p.normal.y, p.normal.z, p.dist])
            .collect();
        out.push((mn, mx, planes));
    }
    out
}


/// model 下标 → 实体 origin（BSP Z-up）。权威来源是 entities lump 的 `origin` keyvalue，
/// 与 `build_brush_model_origins` / `parse_teleports` 口径一致。
fn entity_model_origins(bsp: &vbsp::Bsp) -> Vec<Option<[f32; 3]>> {
    let mut origins: Vec<Option<[f32; 3]>> = vec![None; bsp.models.len()];
    for ent in bsp.entities.iter() {
        let Ok(model_raw) = ent.prop("model") else {
            continue;
        };
        if !model_raw.starts_with('*') {
            continue;
        }
        let Ok(mi) = model_raw[1..].parse::<usize>() else {
            continue;
        };
        if mi == 0 || mi >= origins.len() || origins[mi].is_some() {
            continue;
        }
        let Ok(origin_raw) = ent.prop("origin") else {
            continue;
        };
        let Ok(v) = origin_raw.parse::<vbsp::Vector>() else {
            continue;
        };
        origins[mi] = Some([v.x, v.y, v.z]);
    }
    origins
}

/// 导出 Source 实体 I/O 所需的全部地图侧数据。
///
/// 不改动任何既有导出：`entities_text` 取自 `Entities::raw()`；`volumes` 覆盖
/// **所有** `model="*N"` 实体（不只是 `trigger_teleport`），因此 `trigger_once` /
/// `func_button` / `func_door` 等同样能拿到几何做 touch / 阻挡 / 交互判定。
/// 无 `origin` 的 brush 实体（如旋转门）按原点 0 处理；凸包求交失败的 model
/// 回退到 `dmodel_t.mins/maxs` 的总包围盒（无平面，消费端走 AABB 判据）。
pub fn export_entity_io_data(bsp: &vbsp::Bsp) -> EntityIoData {
    let model_origins = entity_model_origins(bsp);
    let mut volumes: Vec<EntityVolume> = Vec::new();

    for (index, ent) in bsp.entities.iter().enumerate() {
        let Ok(model_raw) = ent.prop("model") else {
            continue;
        };
        if !model_raw.starts_with('*') {
            continue;
        }
        let Ok(mi) = model_raw[1..].parse::<usize>() else {
            continue;
        };
        let Some(model) = bsp.models.get(mi) else {
            continue;
        };
        if mi == 0 {
            continue; // worldspawn 不是实体 brush
        }
        let origin = model_origins[mi].unwrap_or([0.0; 3]);
        let origin_yup = io_rotate_yup(origin);
        let convexes = model_brush_convexes(bsp, mi);

        let mut brushes: Vec<EntityBrushVolume> = Vec::with_capacity(convexes.len());
        for (mn, mx, planes) in convexes {
            let mn_local = io_rotate_yup(mn);
            let mx_local = io_rotate_yup(mx);
            let planes_world: Vec<[f32; 4]> = planes
                .iter()
                .map(|p| {
                    let n = io_rotate_yup([p[0], p[1], p[2]]);
                    // p_world = p_local + origin ⇒ dot(n,p_world) - (d + n·origin) <= 0
                    let d = p[3] + p[0] * origin[0] + p[1] * origin[1] + p[2] * origin[2];
                    [n[0], n[1], n[2], d]
                })
                .collect();
            let mut mins = [0.0; 3];
            let mut maxs = [0.0; 3];
            for a in 0..3 {
                let lo = origin_yup[a] + mn_local[a].min(mx_local[a]);
                let hi = origin_yup[a] + mn_local[a].max(mx_local[a]);
                mins[a] = lo;
                maxs[a] = hi;
            }
            brushes.push(EntityBrushVolume {
                mins,
                maxs,
                planes: planes_world,
            });
        }

        if brushes.is_empty() {
            // 回退：model 总包围盒（BSP Z-up → Y-up 世界）
            let mn = io_rotate_yup([model.mins.x, model.mins.y, model.mins.z]);
            let mx = io_rotate_yup([model.maxs.x, model.maxs.y, model.maxs.z]);
            let mut mins = [0.0; 3];
            let mut maxs = [0.0; 3];
            for a in 0..3 {
                mins[a] = origin_yup[a] + mn[a].min(mx[a]);
                maxs[a] = origin_yup[a] + mn[a].max(mx[a]);
            }
            brushes.push(EntityBrushVolume {
                mins,
                maxs,
                planes: Vec::new(),
            });
        }

        volumes.push(EntityVolume {
            index,
            model: model_raw.to_string(),
            origin: origin_yup,
            brushes,
        });
    }

    EntityIoData {
        entities_text: bsp.entities.raw().to_string(),
        volumes,
        scripts: collect_pak_scripts(bsp),
    }
}

fn collect_pak_scripts(bsp: &vbsp::Bsp) -> BTreeMap<String, String> {
    let zip = bsp.pack.clone().into_zip();
    let mut archive = zip.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    collect_nut_scripts(&mut archive)
}

/// 单个 `.nut` 脚本解压后的字节上限。正常 VScript 远小于此值；越界条目视为损坏或恶意载荷，
/// 跳过而不是让整次导出失败。
const MAX_NUT_SCRIPT_BYTES: u64 = 4 * 1024 * 1024;
/// 一次导出所有 `.nut` 脚本解压后的总字节上限；剩余额度不足的条目同样跳过。
const MAX_TOTAL_NUT_SCRIPT_BYTES: u64 = 32 * 1024 * 1024;

fn collect_nut_scripts<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
) -> BTreeMap<String, String> {
    collect_nut_scripts_with_limits(archive, MAX_NUT_SCRIPT_BYTES, MAX_TOTAL_NUT_SCRIPT_BYTES)
}

fn collect_nut_scripts_with_limits<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> BTreeMap<String, String> {
    let mut scripts = BTreeMap::new();
    let mut used_bytes: u64 = 0;
    for index in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(index) else {
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        let file_name = name.rsplit('/').next().unwrap_or(&name);
        let bytes = file_name.as_bytes();
        if bytes.len() < 4 || !bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".nut") {
            continue;
        }
        let declared = entry.size();
        if declared > max_entry_bytes {
            eprintln!(
                "[render_bundle] skip oversized .nut entry {name}: {declared} bytes exceeds single-entry limit {max_entry_bytes}"
            );
            continue;
        }
        if used_bytes.saturating_add(declared) > max_total_bytes {
            eprintln!(
                "[render_bundle] skip .nut entry {name}: {declared} bytes would exceed total script limit {max_total_bytes}"
            );
            continue;
        }
        // 头里声明的大小不可信时也要有界：最多读到额度 + 1 字节来判断是否越界。
        let read_limit = max_entry_bytes.min(max_total_bytes - used_bytes);
        let mut limited = std::io::Read::take(&mut entry, read_limit.saturating_add(1));
        let mut buf = Vec::new();
        if std::io::Read::read_to_end(&mut limited, &mut buf).is_err() {
            continue;
        }
        let actual = buf.len() as u64;
        if actual > read_limit {
            eprintln!(
                "[render_bundle] skip oversized .nut entry {name}: exceeds current read limit {read_limit}"
            );
            continue;
        }
        used_bytes += actual;
        scripts.insert(name, String::from_utf8_lossy(&buf).into_owned());
    }
    scripts
}

#[cfg(test)]
mod tests {
    use super::{collect_nut_scripts, entity_is_non_solid, eval_entity_start_solid, export_entity_io_data};

    #[test]
    fn moving_brush_passability_is_class_specific() {
        for (cls, mask, other) in [
            ("func_rotating", 64, 6),
            ("func_movelinear", 8, 0),
            ("func_tracktrain", 8, 515),
            ("func_door", 8, 4096),
            ("func_door_rotating", 4, 4098),
        ] {
            assert!(super::player_passable(cls, other | mask));
            assert!(!super::player_passable(cls, other));
        }
        assert!(!super::player_passable("func_water_analog", 8));
        assert!(!super::player_passable("func_brush", 64));
    }

    /// 跨端契约夹具（Rust `eval_entity_start_solid` ↔ TS `entityStartSolidRaw`）：
    /// 同一份 JSON 也被 `src/scripts/check-entity-start-solid.mjs` 读取，两侧必须逐条一致；
    /// `startHidden` 恒为 `!startSolid`（EntityGameplay 载图初态就按这个口径藏几何）。
    #[test]
    fn shared_start_solid_cases_match_ts_contract() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../ts-shared/entity/start-solid-cases.json"))
                .expect("start-solid-cases.json 必须是合法 JSON");
        assert!(
            cases.len() >= 16,
            "契约夹具至少 16 条（覆盖各实体类与非法串），实际 {} 条",
            cases.len()
        );
        for case in &cases {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let classname = case["classname"]
                .as_str()
                .unwrap_or_else(|| panic!("{name}: classname 必须是字符串"));
            let get = |key: &str| case[key].as_str();
            let solid = eval_entity_start_solid(
                classname,
                get("startdisabled"),
                get("spawnflags"),
                get("spawnpos"),
            );
            let expect_solid = case["startSolid"]
                .as_bool()
                .unwrap_or_else(|| panic!("{name}: startSolid 必须是布尔"));
            assert_eq!(solid, expect_solid, "startSolid 不符：{name}");
            let expect_hidden = case["startHidden"]
                .as_bool()
                .unwrap_or_else(|| panic!("{name}: startHidden 必须是布尔"));
            assert_eq!(!solid, expect_hidden, "startHidden 应为 !startSolid：{name}");
        }
    }

    #[test]
    fn func_buyzone_is_non_solid() {
        // CS:GO 购买区体积在 L4D2 下不创建、不参与玩家碰撞；若被当固体，
        // T/CT 出生点会被封死。
        assert!(entity_is_non_solid("func_buyzone"));
        assert!(entity_is_non_solid("trigger_multiple"));
        assert!(entity_is_non_solid("func_dustcloud"));
        assert!(!entity_is_non_solid("func_wall_toggle"));
        assert!(!entity_is_non_solid("func_door"));
        assert!(!entity_is_non_solid("worldspawn"));
    }

    #[test]
    fn point_spotlight_collects_rendercolor_parent_and_spawnflags() {
        let ze_path = std::path::Path::new("../../test/maps/ze_cursed_bear_tales_v1_2.bsp");
        let Ok(bytes) = std::fs::read(ze_path) else {
            return;
        };
        let bsp = crate::vbsp::Bsp::read(&bytes).expect("parse ze_cursed");
        let lights = super::collect_light_entities(&bsp);
        let spots: Vec<_> = lights
            .iter()
            .filter(|e| e.properties.classname == "point_spotlight")
            .collect();
        assert!(!spots.is_empty(), "ze_cursed 应包含 point_spotlight 实体");
        let mut saw_colored = false;
        let mut saw_parented = false;
        for s in &spots {
            assert!(
                s.properties.entity_index.is_some(),
                "point_spotlight 应保留 BSP 实体下标"
            );
            assert!(
                s.properties.spawnflags.is_some(),
                "point_spotlight 应保留 spawnflags"
            );
            if let Some(color) = s.properties.light.as_deref() {
                if color != "255 255 255" && color != "255 255 255 200" {
                    saw_colored = true;
                }
            }
            if s.properties.parentname.as_deref().is_some_and(|p| !p.is_empty()) {
                saw_parented = true;
            }
        }
        assert!(saw_colored, "point_spotlight 应回退读取 rendercolor（非全白）");
        assert!(saw_parented, "point_spotlight 应保留 parentname 层级");
    }

    #[test]
    fn entity_io_scripts_collects_only_nut_entries_from_pak_archive() {
        use std::io::{Cursor, Write};
        use zip::write::FileOptions;

        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let mut add = |name: &str, bytes: &[u8]| {
            writer.start_file(name, options).expect("start entry");
            writer.write_all(bytes).expect("write entry");
        };
        add("scripts/vscripts/boss_hp.nut", b"function boss() {}\n");
        add("Scripts/VScripts/UPPER.NUT", b"print(\"x\");");
        add("scripts/vscripts/bad.nut", &[0xff, 0xfe, b'a']);
        add("scripts/vscripts/empty.nut", b"");
        add("root.nut", b"root");
        add("readme.nut.txt", b"not a nut");
        add("scripts/empty.nut/", b"directory named like a script");
        add("scripts/vscripts/notnut", b"ignored");
        add("scripts/vscripts/notnut.nut.bak", b"ignored");
        add("materials/example.vmt", b"ignored");
        let bytes = writer.finish().expect("finish zip").into_inner();

        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).expect("open zip");
        let scripts = collect_nut_scripts(&mut archive);
        let keys: Vec<&str> = scripts.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            [
                "Scripts/VScripts/UPPER.NUT",
                "root.nut",
                "scripts/vscripts/bad.nut",
                "scripts/vscripts/boss_hp.nut",
                "scripts/vscripts/empty.nut",
            ]
        );
        assert_eq!(scripts["scripts/vscripts/boss_hp.nut"], "function boss() {}\n");
        assert_eq!(scripts["Scripts/VScripts/UPPER.NUT"], "print(\"x\");");
        assert_eq!(scripts["scripts/vscripts/bad.nut"], "\u{fffd}\u{fffd}a");
        assert_eq!(scripts["scripts/vscripts/empty.nut"], "");
        assert_eq!(scripts["root.nut"], "root");
    }

    #[test]
    fn entity_io_scripts_skip_entries_over_per_entry_and_total_byte_caps() {
        use std::io::{Cursor, Write};
        use zip::write::FileOptions;

        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let mut add = |name: &str, bytes: &[u8]| {
            writer.start_file(name, options).expect("start entry");
            writer.write_all(bytes).expect("write entry");
        };
        add("scripts/vscripts/a_kept.nut", b"12345");
        add("scripts/vscripts/b_over_entry_cap.nut", b"123456789");
        add("scripts/vscripts/c_fills_total.nut", b"abcde");
        add("scripts/vscripts/d_over_total_cap.nut", b"z");
        add("scripts/vscripts/e_non_nut_large.txt", b"ignored even if huge");
        let bytes = writer.finish().expect("finish zip").into_inner();

        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).expect("open zip");
        let scripts = super::collect_nut_scripts_with_limits(&mut archive, 8, 10);
        let keys: Vec<&str> = scripts.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            ["scripts/vscripts/a_kept.nut", "scripts/vscripts/c_fills_total.nut"]
        );
        assert_eq!(scripts["scripts/vscripts/a_kept.nut"], "12345");
        assert_eq!(scripts["scripts/vscripts/c_fills_total.nut"], "abcde");
    }

    #[test]
    fn entity_io_scripts_export_reads_real_map_pak() {
        let path = std::path::Path::new("../../test/maps/ze_cursed_bear_tales_v1_2.bsp");
        let Ok(bytes) = std::fs::read(path) else {
            return;
        };
        let bsp = crate::vbsp::Bsp::read(&bytes).expect("parse ze_cursed");
        let io = export_entity_io_data(&bsp);
        assert_eq!(
            io.scripts.keys().map(String::as_str).collect::<Vec<_>>(),
            [
                "scripts/vscripts/boss_hp.nut",
                "scripts/vscripts/moving_npc.nut",
                "scripts/vscripts/precache.nut",
            ]
        );
        for (name, text) in &io.scripts {
            assert!(!text.is_empty(), "脚本 {name} 应有内容");
            assert!(!text.contains('\u{fffd}'), "脚本 {name} 应为有效 UTF-8");
        }
    }
}
