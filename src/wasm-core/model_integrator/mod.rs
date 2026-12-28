//! 模型整合器：把内存中的 `.mdl` / `.vvd` / `.dx90.vtx` 字节合并进地图 GLB。
//!
//! ## 在主流程中的位置
//!
//! 上游（都由所在工程的 wasm 导出层组装成 [`InMemoryResources`]）：
//! - `crate::pakfile_models`：VMT → 透明度档位与 `unlit` 标注（`resolve_pakfile_materials`），
//!   以及模型三件套在 pakfile 内的原始字节（`collect_pakfile_models`）；
//! - `crate::vhv`：`sp_<idx>.vhv` / `sp_hdr_<idx>.vhv` → 逐顶点烘焙光照（`parse_vhv`）；
//! - `crate::vbsp`：静态道具放置表与逐 prop 的 leaf ambient cube（`Bsp::prop_ambient_cube`）。
//!
//! 下游是 `src/wasm-core/bsp_to_gltf_core/convert.rs` 的 `export_bsp_with_models`：它先把 BSP 几何
//! 写进同一个 `Root` 与同一个 bin `Vec<u8>`，再调 [`ModelIntegrator::add_models_to_gltf`] 追加模型，
//! 序列化成 JSON 字符串后调 [`ModelIntegrator::add_lighting_to_gltf_json`] 注入光照。
//! 放置表另有一条消费路径：碰撞/三角导出直接调 [`resolve_placements`] 与 [`map_coords`]，
//! 与 GLB 节点共用同一份变换（`apps/game/crates/wasm/src/lib.rs` 与
//! `apps/debug/crates/wasm/src/lib.rs` 的 `export_model_tri_colliders`）。
//!
//! ## 职责
//!
//! - 顶点：VVD 顶点 → 交错 [`ModelVertex`] 写进调用方的 `buffer`，并登记 buffer view / accessor；
//! - 图元：每个 `vmdl::Mesh` 一个 primitive，索引统一 u32；
//! - 材质与贴图：按名去重后建 `gltf.materials` / `images` / `textures`；
//! - 放置：解析 static prop / entity 的 origin、angles、scale，产出 [`Placement`]，逐实例建节点；
//! - 光照：逐实例 vhv → 自定义属性 `_VBSP_VLIGHT`；light 实体 → `KHR_lights_punctual`。
//!
//! ## 关键不变量
//!
//! - **顶点布局是交错的**：[`ModelVertex`] 为 `#[repr(C)]` 的 position(3×f32) + uv(2×f32)
//!   + normal(3×f32)，共 **32** 字节；一个 buffer view 承载三个属性，`byteStride = 32`，
//!   `POSITION` / `TEXCOORD_0` / `NORMAL` 的 `byteOffset` 依次为 **0 / 12 / 20**。
//!   逐顶点光照相反：**独立** buffer view、紧凑 f32×3、`byteStride = 12`。
//! - **坐标**：[`map_coords`] 做 `[x, y, z] → [y, z, x]`，即 `X_gltf = Y_src`、`Y_gltf = Z_src`、
//!   `Z_gltf = X_src`（Source Z-up → glTF Y-up）。顶点位置、包围盒、光照方向、origin 走它；
//!   `ModelVertex::from` 里的**法线不走**，原样取 VVD 的 `normal`。
//! - **buffer 归属**：所有 buffer view 都写 `buffer: 0`，`byte_offset` 取调用时刻 `buffer.len()`；
//!   本模块不建 `Root.buffers`，由 `export_bsp_with_models` 在合并完成后补 `byte_length`。
//!   本模块追加的顶点 / VLIGHT / 索引三段长度都是 4 的倍数，贴图段不补齐（见 `push_texture_data`）。
//! - **去重缓存**：键只有纹理名与 `材质名|alpha档|unlit`，不含 `Root` 身份 ⇒ 一个整合器只服务于
//!   一次导出；三工程的装配点都是 `from_in_memory` 之后立刻导出。
//!
//! ## 边界
//!
//! 只写 glTF JSON 结构与 bin 字节。不做物理、不读文件系统、不解码图片（贴图按 PNG 原样搬运）、
//! 不做模型动画/骨骼蒙皮（只取 LOD0 几何）。**本文件没有 `#[test]`，也没有 `static_assertions`
//! 断言**；行为验证在三工程的导出链路上进行。

use std::collections::HashMap;
use std::mem;
use std::path::Path;

use bytemuck::{Pod, Zeroable};
use cgmath::{Deg, Quaternion, Rotation3};
use gltf::json as json;
use gltf::json::scene::UnitQuaternion;
use gltf::json::validation::USize64;
use gltf::json::{Index, Node, Root};
use serde::Deserialize;
use thiserror::Error;
use vmdl::{Mdl, Model as VmdlModel, Vtx, Vvd};

/// 模型整合错误。
///
/// 四个变体的实际来源：[`ModelIntegratorError::Model`] 由 `load_model_from_bytes` 的三次解析
/// （`Mdl::read` / `Vvd::read` / `Vtx::read`）产生，在 `add_models_to_gltf` 里被**捕获并只跳过该模型**；
/// [`ModelIntegratorError::Json`] 由 `add_lighting_to_json` 的 `serde_json::from_str` / `to_string` 产生；
/// [`ModelIntegratorError::UnsupportedModelFormat`] 只在 `push_model` 取不到皮肤表时构造。
/// `Gltf` 变体由 `#[from]` 生成，本 crate 内没有构造点。
#[derive(Error, Debug)]
pub enum ModelIntegratorError {
    #[error("GLTF 错误: {0}")]
    Gltf(#[from] gltf::Error),

    #[error("模型错误: {0}")]
    Model(#[from] vmdl::ModelError),

    #[error("JSON 错误: {0}")]
    Json(#[from] serde_json::Error),

    #[error("不支持的模型格式: {0}")]
    UnsupportedModelFormat(String),
}

/// 导出模型选项。
///
/// `#[derive(Default)]` ⇒ `include_lights` 默认 `false`：不建光照节点，也不注入扩展。
/// 三工程的装配点中，需要光照的路径显式写 `ExportOptions { include_lights }`
/// （`apps/game/crates/wasm/src/lib.rs` 的 `export_glb_with_defaults_opts`），其余用 `ExportOptions::default()`。
#[derive(Debug, Default)]
pub struct ExportOptions {
    /// 是否把 light 实体写成 `KHR_lights_punctual` 扩展。
    ///
    /// 开与关影响两处：`add_models_to_gltf` 里是否调 `process_lights` 建节点，
    /// 以及 `add_lighting_to_gltf_json` 是否注入光源定义（关掉时原样返回输入字符串）。
    pub include_lights: bool,
}

/// 内存中的单个模型三件套：`.mdl` / `.vvd` / `.dx90.vtx` 的**原文整文件字节**。
///
/// 三个字段分别交给 `Mdl::read` / `Vvd::read` / `Vtx::read` 解析；本结构不校验三者是否同源。
#[derive(Debug, Clone, Deserialize)]
pub struct InMemoryModel {
    /// pakfile 内的模型路径（如 `models/props/crate.mdl`）。
    ///
    /// 同时供三处使用：`resolve_placements` 的匹配键、mesh 名（`file_stem`）、节点名（`file_name`）。
    /// 与静态道具字典里的 `model` 不同源时三级匹配全部落空 ⇒ 该模型静默不导出。
    pub name: String,
    /// `.mdl` 字节（骨架、包围盒、纹理名表、皮肤表的来源）。
    pub mdl: Vec<u8>,
    /// `.vvd` 字节（顶点位置 / 法线 / UV 的来源）。
    pub vvd: Vec<u8>,
    /// `.dx90.vtx` 字节（三角形条带索引的来源）。
    pub vtx: Vec<u8>,
}

/// 一次导出所需的全部内存资源；由所在工程的 wasm 导出层组装，本模块只读。
///
/// 各字段对应本模块的输入：模型三件套、静态道具放置表、实体、贴图字节、光照实体，
/// 以及两张按材质名索引的标注表。`entities` 由装配点的 [`collect_model_entities`] 从
/// BSP entities lump 收集（三个工程的 GLB 导出路径都这样接），带实体下标与外观字段。
#[derive(Debug, Clone, Default)]
pub struct InMemoryResources {
    /// 待合并的模型三件套；解析失败或没有任何放置实例的会被跳过。
    pub models: Vec<InMemoryModel>,
    /// 实体来源的放置（`prop_dynamic` 等）：由 [`collect_model_entities`] 收集，
    /// 比灯光用的 [`Entity`] 多带实体下标与外观字段（见 [`ModelEntity`]）。
    pub entities: Vec<ModelEntity>,
    /// 静态道具放置表；与碰撞 / 三角导出共用（`apps/debug/crates/wasm/src/lib.rs` 的 `export_model_tri_colliders`）。
    pub static_props: Vec<StaticProp>,
    /// `纹理名 → PNG 字节`。键要与 `vmdl::TextureInfo::name` 逐字符一致；
    /// 查表先试原名、再试 `{名}.png`（见 `push_texture`）。
    pub textures: HashMap<String, Vec<u8>>,
    /// light / light_spot / light_environment 实体的属性子集；仅 `include_lights` 为真时被读。
    pub light_entities: Vec<Entity>,
    /// 静态道具逐 texel 预烘焙光照图集（`texelslighting_<idx>.ppl` 合并而成）。
    pub prop_lightmap_atlas: Option<crate::ppl::PropLightmapAtlas>,
    /// 材质名 → 透明度档位：`1` ⇒ Blend（且双面），`2` ⇒ Mask（`alphaCutoff = 0.5`，单面），
    /// 其余（含缺键）⇒ Opaque。取值由 `pakfile_models::parse_vmt` 的优先级给出：
    /// `$translucent` 或 `$alpha < 0.999` ⇒ 1，否则 `$alphatest` ⇒ 2，否则 0。
    /// 碰撞 / 三角导出用的是**另一次**同名解析（`apps/game/crates/wasm/src/lib.rs` 的
    /// `export_model_tri_colliders`），不读本字段。
    pub material_alpha_mode: HashMap<String, u8>,
    /// 自发光 / 无光照材质名集合。命中时 `push_material` 往 material `extras` 写 `unlit`，
    /// 渲染侧读 `material.userData.unlit` 走**全亮**（不吃 lightmap / ambient cube）
    /// （`src/renderer-shared/shader/lightmap-shader.ts` 的 `routeFullbright`）。
    /// 来源是 `pakfile_models::parse_vmt`：着色器名以 `unlit` 开头，或 `$selfillum` 取非 `0` 的非空值。
    pub material_unlit: std::collections::HashSet<String>,
    pub material_additive: std::collections::HashSet<String>,
    pub material_nocull: std::collections::HashSet<String>,
    /// `材质名 → $envmaptint`（仅 `$envmap` 材质）：写进材质 extras 的 `vbsp_envmap`，
    /// 渲染端据此挂 env_cubemap 近似反射。
    pub material_bumpmap: std::collections::HashMap<String, String>, // `材质名 → 法线贴图表键`：键指向 `textures` 里的 `$bumpmap` PNG；`push_material` 据此推贴图并把纹理下标写进 extras `vbsp_bumpmap`
    pub material_envmap: std::collections::HashMap<String, [f32; 3]>,
    pub material_envmap_paths: std::collections::HashMap<String, String>,
    pub material_envmap_params: std::collections::HashMap<String, [f32; 2]>,
    pub material_phong: std::collections::HashMap<String, [f32; 5]>,
    pub material_detail_tex: std::collections::HashMap<String, String>,
    pub material_detail: std::collections::HashMap<String, crate::bsp_to_gltf_core::materials::DetailParams>,
    pub material_envmap_mask: std::collections::HashMap<String, u8>,
    /// `材质名 → WaterParams`（仅 `Water` / `%compilewater` 材质）：写进 extras `vbsp_water`，
    /// 让模型内部的水体也走水面着色器（涟漪/反射）。来源同 `parse_vmt`。
    pub material_water: std::collections::HashMap<String, crate::bsp_to_gltf_core::materials::WaterParams>,
    /// `材质名 → RefractParams`（`Refract` 模型材质，如冰锥）及对应法线贴图键。
    pub material_refract: std::collections::HashMap<String, crate::bsp_to_gltf_core::materials::RefractParams>,
    pub material_refract_normal: std::collections::HashMap<String, String>,
    /// `材质名 → $color/$color2`（0..1）；仅非纯白时写入。
    pub material_color: std::collections::HashMap<String, [f32; 3]>,
    /// `材质名 → $alphatestreference`；仅显式声明且在 (0,1) 时写入。
    pub material_alpha_cutoff: std::collections::HashMap<String, f32>,
    /// `材质名 → $selfillumtint`（0..1）。
    pub material_selfillum_tint: std::collections::HashMap<String, [f32; 3]>,
    /// `纹理键 → VTF flags`（保留 CLAMPS/CLAMPT/POINTSAMPLE 供 glTF sampler 生成）。
    pub texture_flags: std::collections::HashMap<String, u32>,
    /// `材质名 → (frames, fps)`（`AnimatedTexture` 多帧 VTF filmstrip 元数据）。
    pub material_animated_textures: std::collections::HashMap<String, (u32, f32)>,
    /// `材质名 → UV 滚动速率`（TextureScroll / LinearRamp→TextureTransform）。
    pub material_texture_scroll: std::collections::HashMap<String, [f32; 2]>,
    /// `材质名 → Sine $alpha 参数`。
    pub material_sine_alpha: std::collections::HashMap<String, crate::bsp_to_gltf_core::materials::SineAlphaParams>,
}

/// 模型整合器：一次导出期间持有内存资源与两张去重缓存。
///
/// 对外只暴露 `&self` 方法，两张缓存因此用 `RefCell` 包着（导出期间单线程访问）。
/// 本结构不拥有 GLB：`Root` 与 bin `Vec<u8>` 都由调用方按 `&mut` 传入。
pub struct ModelIntegrator {
    /// 只读资源集合，`from_in_memory` 之后不再变更。
    in_memory: InMemoryResources,
    /// 导出开关，构造后不变。
    options: ExportOptions,
    /// 贴图去重：纹理名 → `gltf.textures` 索引。
    ///
    /// 同一模型会被推**多次**（逐实例 vhv 不同 ⇒ 逐组一个 mesh，见
    /// `group_placements_by_vertex_lighting`）；没有这层缓存时每个 mesh 都会把同一份 PNG
    /// 再追加一遍 bin，并新建 image / texture。键是 `push_texture` 传入的纹理名，
    /// 原名与 `{名}.png` 两条查表路径共用同一个键。
    texture_cache: std::cell::RefCell<HashMap<String, u32>>,
    /// 材质去重：`材质名|alpha档|unlit` → `gltf.materials` 索引（重复推送的理由同上）。
    /// 键覆盖全部会改变材质产物的输入，三者的取值都在 `push_material` 里参与构造。
    material_cache: std::cell::RefCell<HashMap<String, u32>>,
}

impl ModelIntegrator {
    /// 用内存资源创建整合器（本 crate 唯一的构造路径）。
    ///
    /// `resources` 整体移入且之后不再变更；两张去重缓存初始为空。
    /// 调用方须在调用前备齐模型三件套、贴图 PNG、静态道具放置表 —— 本模块不读文件系统，
    /// 也不加工 `static_props`（位置 / 朝向 / 逐顶点光照全部取自该表）。
    pub fn from_in_memory(resources: InMemoryResources, options: ExportOptions) -> Self {
        Self {
            in_memory: resources,
            options,
            texture_cache: std::cell::RefCell::new(HashMap::new()),
            material_cache: std::cell::RefCell::new(HashMap::new()),
        }
    }

    /// 将模型合并到现有 GLTF 结构中（地图 GLB 导出共用）。
    ///
    /// 直接从内存资源合并模型，不触碰文件系统。
    pub fn add_models_to_gltf(
        &self,
        gltf: &mut Root,
        buffer: &mut Vec<u8>,
    ) -> Result<(), ModelIntegratorError> {
        let resources = &self.in_memory;
        if let Some(ref prop_atlas) = resources.prop_lightmap_atlas {
            match crate::ppl::push_prop_lightmap_atlas_textures(buffer, gltf, prop_atlas) {
                Ok(page_entries) if !page_entries.is_empty() => {
                    let asset = gltf.asset.clone();
                    let mut extras_val = asset
                        .extras
                        .as_ref()
                        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw.get()).ok())
                        .unwrap_or_else(|| serde_json::json!({}));
                    if !extras_val.is_object() {
                        extras_val = serde_json::json!({});
                    }
                    let texture_indices: Vec<u32> = page_entries.iter().map(|e| e.0).collect();
                    let pages_json: Vec<serde_json::Value> = page_entries
                        .iter()
                        .map(|&(tex_idx, width, height, prop_count)| {
                            serde_json::json!({
                                "textureIndex": tex_idx,
                                "width": width,
                                "height": height,
                                "propCount": prop_count,
                            })
                        })
                        .collect();
                    if let Some(obj) = extras_val.as_object_mut() {
                        obj.insert(
                            "propLightmap".to_string(),
                            serde_json::json!({
                                "textureIndex": texture_indices[0],
                                "textureIndices": texture_indices,
                                "pages": pages_json,
                                "propCount": prop_atlas.prop_count,
                            }),
                        );
                    }
                    gltf.asset.extras = serde_json::value::RawValue::from_string(extras_val.to_string()).ok();
                }
                Ok(_) => {}
                Err(e) => {
                    eprintln!("⚠️ 跳过静态道具 lightmap 图集嵌入: {e}");
                }
            }
        }

        for in_mem in &resources.models {
            // 取文件名用于与 BSP 静态道具字典匹配
            let model_filename = Path::new(&in_mem.name)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&in_mem.name)
                .to_string();

            // 从内存字节加载模型（单个模型解析失败时跳过，避免整批合并中断）
            let model = match self.load_model_from_bytes(&in_mem.mdl, &in_mem.vvd, &in_mem.vtx) {
                Ok(m) => m,
                Err(e) => {
                    eprintln!("⚠️ 跳过无法解析的模型 {}: {:?}", in_mem.name, e);
                    continue;
                }
            };
            if model.vertices().is_empty() {
                continue;
            }

            // 查找放置信息（**全部**实例；与碰撞体导出共用 resolve_placements）
            let mut placements = resolve_placements(&in_mem.name, &resources.entities, &resources.static_props);
            if placements.is_empty() {
                // 未被任何静态道具/实体引用 → 不放到世界原点制造垃圾几何
                continue;
            }

            // 逐实例归一第 1 级光照，并把「没有可用信息」的实例交给第 3 级（lightmap）兜底。
            //
            // **两条顶点序**：`remap_strip_group_colors` 只认 strip group 序（长度 = `strip_vertex_total`），
            // 而 `vhv::parse_vhv` 是按 `.vhv` 的 **mesh 头逐块拼接**的、总长 = **模型顶点数**。
            // 两个数只在「每顶点恰好落进一个 strip group」时相等——石头 / 坡道恰好相等，
            // 冰锥 / 树不等（如 surf_boreas：icicle_06 `verts=1684` vs `strip=1458`、
            // tree_pine05 `verts=2829` vs `strip=2275`），于是它们的 vhv 一进重排就被长度判负丢弃。
            //
            // 「有信息」= **存在非零顶点**；整块全零才按没有信息处理（走下面的第 3 级）。
            // 不要按「非零占比」设阈值：如 rock03_epic 77% 零、rock03_giant 75% 零，那是洞穴里
            // 正常的烘焙结果，会被误判成没有信息、换成明亮 lightmap 兜底 ⇒ 石头过亮且丢烘焙细节。
            let model_vertex_total = model.vertices().len();
            for p in placements.iter_mut() {
                // 仅过滤严格全零的 vhv（所有顶点均为 0 时多为原点埋入实心体导致 VRAD 未受光），
                // 只要存在任意非零顶点（如洞穴暗部石头）即保留真实烘焙，不设非零占比阈值。
                // 重排失败（长度对不上两种顶点序）时按模型顶点序原样透传。
                p.vertex_lighting = p
                    .vertex_lighting
                    .as_ref()
                    .filter(|c| c.iter().any(|v| v[0] > 0.0 || v[1] > 0.0 || v[2] > 0.0))
                    .and_then(|c| {
                        model
                            .remap_strip_group_colors(c)
                            .or_else(|| (c.len() == model_vertex_total).then(|| c.clone()))
                    });
            }

            // 推送模型几何。**按"逐顶点光照"分组**：同一模型的多个实例各有自己的
            // `sp_<idx>.vhv`（prop_static 的逐顶点烘焙），必须各自成一个 mesh，
            // 否则共用网格就只能各自带 cube（第 2 级）—— 那正是"一面一个颜色"的成因。
            let groups = group_placements_by_skin_and_vertex_lighting(&placements);

            for (skin_index, vlight, idxs) in &groups {
                // 上面已把每个实例的 `.vhv` 归一到模型顶点序（长度 = `model.vertices().len()`），
                // 这里**不能再重排一次**：石头那批 `strip == verts`，对已重排的数组再按
                // `origMeshVertID` 置换一次会把光照贴到别的顶点上。
                let mesh = self.push_model(
                    buffer, gltf, &model, Path::new(&in_mem.name),
                    vlight.as_deref(),
                    *skin_index,
                )?;
                let mesh_index = gltf.meshes.len() as u32;
                gltf.meshes.push(mesh);

                let mut static_idxs: Vec<usize> = Vec::new();
                let mut regular_idxs: Vec<usize> = Vec::new();
                for &pi in idxs {
                    if vlight.is_none() && placements[pi].lightmap_rect.is_none() && placements[pi].source.is_none() {
                        static_idxs.push(pi);
                    } else {
                        regular_idxs.push(pi);
                    }
                }
                if static_idxs.len() == 1 {
                    regular_idxs.push(static_idxs.pop().unwrap());
                }

                if static_idxs.len() >= 2 {
                    while buffer.len() % 4 != 0 {
                        buffer.push(0);
                    }
                    let bv_start = buffer.len() as u64;
                    let mut has_any_cube = false;
                    for &pi in &static_idxs {
                        let p = &placements[pi];
                        for f in p.translation {
                            buffer.extend_from_slice(&f.to_le_bytes());
                        }
                        let rot = p.rotation.unwrap_or([0.0, 0.0, 0.0, 1.0]);
                        for f in rot {
                            buffer.extend_from_slice(&f.to_le_bytes());
                        }
                        let scl = p.scale.unwrap_or([1.0, 1.0, 1.0]);
                        for f in scl {
                            buffer.extend_from_slice(&f.to_le_bytes());
                        }
                        if let Some(c) = p.ambient_cube {
                            has_any_cube = true;
                            buffer.extend_from_slice(&1.0f32.to_le_bytes());
                            for f in c {
                                buffer.extend_from_slice(&f.to_le_bytes());
                            }
                        } else {
                            buffer.extend_from_slice(&0.0f32.to_le_bytes());
                            for _ in 0..18 {
                                buffer.extend_from_slice(&0.0f32.to_le_bytes());
                            }
                        }
                    }
                    let bv_len = buffer.len() as u64 - bv_start;
                    let bv_index = gltf.buffer_views.len() as u32;
                    gltf.buffer_views.push(json::buffer::View {
                        buffer: Index::new(0),
                        byte_length: USize64(bv_len),
                        byte_offset: Some(USize64(bv_start)),
                        byte_stride: None,
                        extensions: Default::default(),
                        extras: Default::default(),
                        name: Some(format!("{model_filename}#instanced")),
                        target: None,
                    });
                    let inst_extras = serde_json::json!({
                        "vbsp_instanced_props": {
                            "bufferView": bv_index,
                            "count": static_idxs.len(),
                            "strideFloats": 29,
                            "hasAnyCube": has_any_cube,
                        }
                    });
                    gltf.nodes.push(Node {
                        camera: None,
                        children: None,
                        extensions: Default::default(),
                        matrix: None,
                        mesh: Some(Index::new(mesh_index)),
                        extras: serde_json::value::RawValue::from_string(inst_extras.to_string()).ok(),
                        name: Some(format!("{model_filename}#instanced")),
                        rotation: None,
                        scale: None,
                        translation: None,
                        skin: None,
                        weights: None,
                    });
                }

                for (seq, &pi) in regular_idxs.iter().enumerate() {
                    let p = &placements[pi];
                    let mut extras = serde_json::Map::new();
                    if let Some(c) = p.ambient_cube {
                        extras.insert("ambientCube".into(), serde_json::json!(c));
                    }
                    if let Some(rect) = p.lightmap_rect {
                        extras.insert("propLightmapRect".into(), serde_json::json!(rect));
                        if p.lightmap_page > 0 {
                            extras.insert("propLightmapPage".into(), serde_json::json!(p.lightmap_page));
                        }
                    }
                    if vlight.is_some() {
                        // 第 1 级（逐顶点烘焙）已接线 ⇒ 渲染端优先用它，不再叠 cube
                        extras.insert("vertexLighting".into(), serde_json::json!(true));
                    }
                    // 实体来源 prop：带上身份 + 外观键（static prop 的 `source` 为 None，行为不变）。
                    // 运行期增强插件靠这些键识别 rendermode/renderamt 等 GLB 表达不了的语义。
                    if let Some(src) = &p.source {
                        src.write_extras(&mut extras);
                    }
                    let node = Node {
                        camera: None,
                        children: None,
                        extensions: Default::default(),
                        matrix: None,
                        mesh: Some(Index::new(mesh_index)),
                        extras: serde_json::value::RawValue::from_string(
                            serde_json::json!(extras).to_string(),
                        )
                        .ok(),
                        name: Some(if pi == 0 {
                            model_filename.clone()
                        } else {
                            format!("{model_filename}#{pi}")
                        }),
                        rotation: p.rotation.map(UnitQuaternion),
                        scale: p.scale,
                        translation: Some(p.translation),
                        skin: None,
                        weights: None,
                    };
                    gltf.nodes.push(node);
                    let _ = seq;
                }
            }
        }

        // 处理光照数据（若启用）
        if self.options.include_lights {
            let mut light_nodes = Vec::new();
            self.process_lights(gltf, &mut light_nodes, &resources.light_entities)?;
            gltf.nodes.extend(light_nodes);
        }

        Ok(())
    }

    /// 为 GLTF JSON 字符串添加光照信息。
    ///
    /// 序列化后通过字符串级补丁注入 `KHR_lights_punctual` 扩展（light_spot / light_environment / light）。
    pub fn add_lighting_to_gltf_json(&self, json_string: &str) -> Result<String, ModelIntegratorError> {
        if self.options.include_lights {
            let light_entities = self.read_light_entities();
            if !light_entities.is_empty() {
                self.add_lighting_to_json(json_string.to_string(), &light_entities)
            } else {
                Ok(json_string.to_string())
            }
        } else {
            Ok(json_string.to_string())
        }
    }

    /// 读取光照实体数据（内存路径）
    fn read_light_entities(&self) -> Vec<Entity> {
        self.in_memory.light_entities.clone()
    }

    /// 从内存字节加载模型（替代磁盘三件套 .mdl/.vvd/.dx90.vtx）
    fn load_model_from_bytes(&self, mdl_data: &[u8], vvd_data: &[u8], vtx_data: &[u8]) -> Result<VmdlModel, ModelIntegratorError> {
        let mdl = Mdl::read(mdl_data)?;
        let vvd = Vvd::read(vvd_data)?;
        let vtx = Vtx::read(vtx_data)?;
        Ok(VmdlModel::from_parts(mdl, vtx, vvd))
    }

    /// 推送模型到GLTF
    fn push_model(
        &self,
        buffer: &mut Vec<u8>,
        gltf: &mut Root,
        model: &VmdlModel,
        model_path: &Path,
        vlight: Option<&[[f32; 3]]>,
        skin_index: u16,
    ) -> Result<json::Mesh, ModelIntegratorError> {
        let accessor_start = gltf.accessors.len() as u32;
        let vlight_accessor = self.push_vertices(buffer, gltf, model, vlight);

        // 按实例 `skin` 选择对应皮肤表，越界回退到皮肤 0（与 Source 引擎口径一致）
        let skin_table = model
            .skin_tables()
            .nth(skin_index as usize)
            .or_else(|| model.skin_tables().next())
            .ok_or(ModelIntegratorError::UnsupportedModelFormat("No skin table found".into()))?;

        let mut primitives = Vec::new();
        for mesh in model.meshes() {
            primitives.push(self.push_primitive(
                buffer,
                gltf,
                &mesh,
                accessor_start,
                &skin_table,
                vlight_accessor,
            )?);
        }

        Ok(json::Mesh {
            extensions: Default::default(),
            extras: Default::default(),
            name: Some(model_path.file_stem().unwrap_or_default().to_str().unwrap_or_default().into()),
            primitives,
            weights: None,
        })
    }

    /// 推送顶点到 GLTF
    ///
    /// `vlight`：逐顶点预烘焙光照（屏幕倍率，长度必须 = 模型顶点数）。给了就额外推
    /// 一个 `_VBSP_VLIGHT`（VEC3 f32）属性 —— 渲染端据此走第 1 级路径。
    fn push_vertices(
        &self,
        buffer: &mut Vec<u8>,
        gltf: &mut Root,
        model: &VmdlModel,
        vlight: Option<&[[f32; 3]]>,
    ) -> Option<u32> {
        let start = buffer.len() as u64;
        let view_start = gltf.buffer_views.len() as u32;
        let vertex_count = model.vertices().len() as u64;

        let skin = model.idle_skin_matrices();
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        for vert in model.vertices() {
            let v = ModelVertex::from(vert, model, &skin);
            for i in 0..3 {
                min[i] = min[i].min(v.position[i]);
                max[i] = max[i].max(v.position[i]);
            }
            buffer.extend_from_slice(&bytemuck::cast::<_, [u8; mem::size_of::<ModelVertex>()]>(v));
        }
        if vertex_count == 0 {
            min = [0.0; 3];
            max = [0.0; 3];
        }

        let vertex_buffer_view = json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - start),
            byte_offset: Some(USize64(start)),
            byte_stride: Some(json::buffer::Stride(mem::size_of::<ModelVertex>())),
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(json::validation::Checked::Valid(json::buffer::Target::ArrayBuffer)),
        };

        gltf.buffer_views.push(vertex_buffer_view);

        let positions = json::Accessor {
            buffer_view: Some(Index::new(view_start)),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: json::validation::Checked::Valid(json::accessor::GenericComponentType(json::accessor::ComponentType::F32)),
            extensions: Default::default(),
            extras: Default::default(),
            type_: json::validation::Checked::Valid(json::accessor::Type::Vec3),
            min: Some(json::Value::from(Vec::from(min))),
            max: Some(json::Value::from(Vec::from(max))),
            name: None,
            normalized: false,
            sparse: None,
        };
        let uvs = json::Accessor {
            buffer_view: Some(Index::new(view_start)),
            byte_offset: Some(USize64(mem::size_of::<[f32; 3]>() as u64)),
            count: USize64(vertex_count),
            component_type: json::validation::Checked::Valid(json::accessor::GenericComponentType(json::accessor::ComponentType::F32)),
            extensions: Default::default(),
            extras: Default::default(),
            type_: json::validation::Checked::Valid(json::accessor::Type::Vec2),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        };
        let normals = json::Accessor {
            buffer_view: Some(Index::new(view_start)),
            byte_offset: Some(USize64((mem::size_of::<[f32; 3]>() + mem::size_of::<[f32; 2]>()) as u64)),
            count: USize64(vertex_count),
            component_type: json::validation::Checked::Valid(json::accessor::GenericComponentType(json::accessor::ComponentType::F32)),
            extensions: Default::default(),
            extras: Default::default(),
            type_: json::validation::Checked::Valid(json::accessor::Type::Vec3),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        };

        gltf.accessors.extend([positions, uvs, normals]);

        // ── 第 1 级：逐顶点预烘焙光照（`_VBSP_VLIGHT`）─────────────────────────
        // 独立 buffer view（紧凑 f32×3），**不塞进 interleaved 的 ModelVertex**：
        //   ① 只有 prop 需要它，world 面不付代价；② 改 ModelVertex 会动到所有导出路径。
        // 长度必须等于模型顶点数；不等 ⇒ 报错返回 None（调用方回退 cube 路径，不静默错位）。
        // 全零的 vhv 视为「没有烘焙数据」：vrad 对少数 prop（如 surf_666 的 s3_d_4 / s3_d_4_1）
        // 会写出全 0 的 block，若照抄成属性，屏幕 = 纹理 × 0 = 纯黑；这里让它退回第 2 级
        // ambient cube（`applyAmbientCubeIfAny`），与「本来就没有 vhv」同一条路径。
        let vlight = vlight.filter(|v| {
            v.len() == vertex_count as usize
                && v.iter().any(|c| c[0] > 0.0 || c[1] > 0.0 || c[2] > 0.0)
        })?;
        let vl_start = buffer.len() as u64;
        for c in vlight {
            for f in c {
                buffer.extend_from_slice(&f.to_le_bytes());
            }
        }
        let vl_view = json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - vl_start),
            byte_offset: Some(USize64(vl_start)),
            byte_stride: Some(json::buffer::Stride(12)),
            extensions: Default::default(),
            extras: Default::default(),
            name: Some("VBSP_VLIGHT".into()),
            target: Some(json::validation::Checked::Valid(json::buffer::Target::ArrayBuffer)),
        };
        gltf.buffer_views.push(vl_view);
        let vl_accessor = json::Accessor {
            buffer_view: Some(Index::new(gltf.buffer_views.len() as u32 - 1)),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: json::validation::Checked::Valid(json::accessor::GenericComponentType(
                json::accessor::ComponentType::F32,
            )),
            extensions: Default::default(),
            extras: Default::default(),
            type_: json::validation::Checked::Valid(json::accessor::Type::Vec3),
            min: None,
            max: None,
            name: Some("VBSP_VLIGHT".into()),
            normalized: false,
            sparse: None,
        };
        let vl_index = gltf.accessors.len() as u32;
        gltf.accessors.push(vl_accessor);
        Some(vl_index)
    }

    /// 推送图元到 GLTF
    fn push_primitive(
        &self,
        buffer: &mut Vec<u8>,
        gltf: &mut Root,
        mesh: &vmdl::Mesh,
        vertex_accessor_start: u32,
        skin: &vmdl::SkinTable,
        vlight_accessor: Option<u32>,
    ) -> Result<json::mesh::Primitive, ModelIntegratorError> {
        let buffer_start = buffer.len() as u64;
        let view_start = gltf.buffer_views.len() as u32;
        let accessor_start = gltf.accessors.len() as u32;

        // 推送索引数据
        buffer.extend(
            mesh.vertex_strip_indices()
                .flatten()
                .flat_map(|index| (index as u32).to_le_bytes()),
        );

        let byte_length = buffer.len() as u64 - buffer_start;

        let view = json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(byte_length),
            byte_offset: Some(USize64(buffer_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(json::validation::Checked::Valid(json::buffer::Target::ElementArrayBuffer)),
        };
        gltf.buffer_views.push(view);

        let accessor = json::Accessor {
            buffer_view: Some(Index::new(view_start)),
            byte_offset: Some(USize64(0)),
            count: USize64(byte_length / mem::size_of::<u32>() as u64),
            component_type: json::validation::Checked::Valid(json::accessor::GenericComponentType(json::accessor::ComponentType::U32)),
            extensions: Default::default(),
            extras: Default::default(),
            type_: json::validation::Checked::Valid(json::accessor::Type::Scalar),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        };
        gltf.accessors.push(accessor);

        // 尝试获取材质信息
        let material_index = self.push_material(buffer, gltf, skin, mesh.material_index());

        // 创建图元
        Ok(json::mesh::Primitive {
            attributes: {
                let mut map = std::collections::BTreeMap::new();
                map.insert(
                    json::validation::Checked::Valid(json::mesh::Semantic::Positions),
                    Index::new(vertex_accessor_start),
                );
                map.insert(
                    json::validation::Checked::Valid(json::mesh::Semantic::TexCoords(0)),
                    Index::new(vertex_accessor_start + 1),
                );
                map.insert(
                    json::validation::Checked::Valid(json::mesh::Semantic::Normals),
                    Index::new(vertex_accessor_start + 2),
                );
                // 自定义语义：gltf-json 的 `Semantic::Extras` 会**自动补一个前导 `_`**
                // （glTF 规定自定义属性名须以 `_` 开头）⇒ 这里传 `VBSP_VLIGHT`，
                // 落盘/上线后的名字是 `_VBSP_VLIGHT`（传 "_VBSP_VLIGHT" 会变成双下划线）。
                if let Some(vl) = vlight_accessor {
                    map.insert(
                        json::validation::Checked::Valid(
                            json::mesh::Semantic::Extras("VBSP_VLIGHT".into()),
                        ),
                        Index::new(vl),
                    );
                }
                map
            },
            extensions: Default::default(),
            extras: Default::default(),
            indices: Some(Index::new(accessor_start)),
            material: material_index,
            mode: json::validation::Checked::Valid(json::mesh::Mode::Triangles),
            targets: None,
        })
    }

    /// 推送材质到 GLTF
    fn push_material(&self, buffer: &mut Vec<u8>, gltf: &mut Root, skin: &vmdl::SkinTable, material_index: i32) -> Option<Index<gltf::json::Material>> {
        // 尝试获取纹理信息
        if let Some(texture_info) = skin.texture_info(material_index) {
            let material_name = texture_info.name.to_string();

            // ── 材质去重 ──────────────────────────────────────────────────────
            // 为什么会重复：同一模型会被推**多次**（逐实例 vhv 不同 ⇒ 逐组一个 mesh，
            // 见 `group_placements_by_vertex_lighting`）。没有这层缓存时，材质/贴图会被
            // 逐次重推——例如 `surf_666` 可把 materials 从 319 推到 1112、images 从 200 推到 738、
            // bin 从 140 MB 推到 494 MB。
            // 键覆盖一切会改变材质产物的输入：材质名 + alpha 模式 + unlit 标注。
            let unlit = self.in_memory.material_unlit.contains(&material_name);
            let additive = self.in_memory.material_additive.contains(&material_name);
            let nocull = self.in_memory.material_nocull.contains(&material_name);
            let alpha_key = self
                .in_memory
                .material_alpha_mode
                .get(&material_name)
                .copied()
                .unwrap_or(0u8);
            let texture_scroll = self.in_memory.material_texture_scroll.get(&material_name).copied();
            let sine_alpha = self.in_memory.material_sine_alpha.get(&material_name).copied();
            let cache_key = format!("{material_name}|{alpha_key}|{unlit}|{additive}|{nocull}|{texture_scroll:?}|{sine_alpha:?}");
            if let Some(&idx) = self.material_cache.borrow().get(&cache_key) {
                return Some(Index::new(idx));
            }

            // 尝试加载纹理文件
            let texture_index = self.push_texture(buffer, gltf, &material_name);

            // `$bumpmap`：法线贴图按 `<材质名>#bump` 从内存贴图表取（由
            // `render_bundle::resolve_pakfile_materials` 解出），推成 GLB 贴图后把**纹理下标**写进
            // 材质 extras。刻意**不**设 `normal_texture`：MeshBasicMaterial 的 fragment 没有 `normal`
            // 符号，设了会让整批材质编译失败（见 `renderer-shared/shader/bumpmap.ts`）。
            let bump_texture_index = self
                .in_memory
                .material_bumpmap
                .get(&material_name)
                .and_then(|k| self.push_texture(buffer, gltf, k));

            let detail_texture_index = self
                .in_memory
                .material_detail_tex
                .get(&material_name)
                .and_then(|k| self.push_texture(buffer, gltf, k));

            let refract_normal_index = self
                .in_memory
                .material_refract_normal
                .get(&material_name)
                .and_then(|k| self.push_texture(buffer, gltf, k));

            // 有真实贴图、Refract 或 VMT 显式声明颜色（如 `$color2`）时优先用贴图/VMT 颜色；
            // 仅无贴图且无 VMT 颜色时才回退到「按材质名生成的可区分颜色」。
            let color = if texture_index.is_some()
                || self.in_memory.material_refract.contains_key(&material_name)
                || self.in_memory.material_color.contains_key(&material_name)
            {
                let c = self
                    .in_memory
                    .material_color
                    .get(&material_name)
                    .copied()
                    .unwrap_or([1.0, 1.0, 1.0]);
                gltf::json::material::PbrBaseColorFactor([c[0], c[1], c[2], 1.0])
            } else {
                self.get_material_color(&material_name)
            };

            // 解析内置透明度标注（来自 VMT 的 $translucent / $alphatest / $alpha）
            let alpha_mode = self
                .in_memory
                .material_alpha_mode
                .get(&material_name)
                .copied()
                .unwrap_or(0u8);
            let (alpha_mode, double_sided, alpha_cutoff) = match alpha_mode {
                1 => (
                    gltf::json::validation::Checked::Valid(gltf::json::material::AlphaMode::Blend),
                    true,
                    None,
                ),
                2 => {
                    let cutoff = self
                        .in_memory
                        .material_alpha_cutoff
                        .get(&material_name)
                        .copied()
                        .unwrap_or(0.5);
                    (
                        gltf::json::validation::Checked::Valid(gltf::json::material::AlphaMode::Mask),
                        nocull,
                        Some(gltf::json::material::AlphaCutoff(cutoff)),
                    )
                }
                _ if additive => (
                    gltf::json::validation::Checked::Valid(gltf::json::material::AlphaMode::Blend),
                    true,
                    None,
                ),
                _ => (
                    gltf::json::validation::Checked::Valid(gltf::json::material::AlphaMode::Opaque),
                    nocull,
                    None,
                ),
            };

            // 自发光 / 无光照标注：写进 extras（GLTFLoader → material.userData.unlit）
            // `json::Extras` = `Option<Box<RawValue>>` ⇒ 直接给原始 JSON 文本
            //
            // prop 的 `UnlitGeneric` 材质也上光照，不标记 unlit：这是与 Source 语义的有意偏离。
            // 例如 `surf_boreas` 的冰锥材质 `materials/project_tendies/ice03.vmt` 是受光场景里
            // 唯一的 `unlitgeneric` 家族，若按 VMT 标记 unlit，渲染端 `isUnlit()` 会整族跳过
            // 第 1 级 `.vhv` 与第 3 级 lightmap ⇒ 画面上是「贴图原色、没有明暗」。
            //
            // 透明材质处理尚未接（冰的半透 / `$translucent` 分层），补上后应恢复按 VMT 的
            // `unlit` 判定，并回收本段与渲染端 `isUnlit` 分支。
            //
            // 世界面（brush face）不受影响：材质由 `bsp_to_gltf_core` 另建，不走本函数。
            let mut ex = serde_json::Map::new();
            // 恢复 Source `UnlitGeneric` / `$selfillum` 语义（如坡体内部冰霜层 `ice01`），
            // 避免在阴影里被顶点光照压成纯黑。
            if unlit {
                ex.insert("unlit".into(), serde_json::json!(true));
            }
            if additive {
                ex.insert("vbsp_additive".into(), serde_json::json!(true));
            }
            if let Some(scroll) = texture_scroll {
                ex.insert("vbsp_texture_scroll".into(), serde_json::json!(scroll));
            }
            if let Some(sine) = sine_alpha {
                ex.insert(
                    "vbsp_sine_alpha".into(),
                    serde_json::json!({ "period": sine.period, "phase": sine.phase, "min": sine.min, "max": sine.max }),
                );
            }
            // `$envmap` 材质：把 `$envmaptint` 交给渲染端（`material.userData.vbsp_envmap`）。
            if let Some(t) = self.in_memory.material_envmap.get(&material_name) {
                ex.insert("vbsp_envmap".into(), serde_json::json!(t));
            }
            if let Some(path) = self.in_memory.material_envmap_paths.get(&material_name) {
                ex.insert("vbsp_envmap_path".into(), serde_json::json!(path));
            }
            if let Some(ep) = self.in_memory.material_envmap_params.get(&material_name) {
                ex.insert("vbsp_envmap_params".into(), serde_json::json!(ep));
            }
            if let Some(p) = self.in_memory.material_phong.get(&material_name) {
                ex.insert("vbsp_phong".into(), serde_json::json!(p));
            }
            if let Some(w) = self.in_memory.material_water.get(&material_name) {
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
            // `$bumpmap` 材质：把**纹理下标**交给渲染端（`material.userData.vbsp_bumpmap`）。
            if let Some(idx) = bump_texture_index {
                ex.insert("vbsp_bumpmap".into(), serde_json::json!(idx));
            }
            if let Some(&mask) = self.in_memory.material_envmap_mask.get(&material_name) {
                let kind = if mask == 2 { "bump_alpha" } else { "base_alpha" };
                ex.insert("vbsp_envmap_mask".into(), serde_json::json!(kind));
            }
            if let Some(r) = self.in_memory.material_refract.get(&material_name) {
                ex.insert(
                    "vbsp_refract".into(),
                    serde_json::json!({
                        "normalTex": refract_normal_index,
                        "refractAmount": r.refract_amount,
                        "refractTint": r.refract_tint,
                        "blurAmount": r.blur_amount,
                        "scale": r.scale,
                        "scroll": r.scroll,
                        "envmapTint": r.envmap_tint,
                    }),
                );
            }
            if let (Some(d), Some(idx)) = (
                self.in_memory.material_detail.get(&material_name),
                detail_texture_index,
            ) {
                ex.insert(
                    "vbsp_detail".into(),
                    serde_json::json!({
                        "tex": idx,
                        "scale": d.scale,
                        "factor": d.blend_factor,
                        "mode": d.blend_mode,
                    }),
                );
            }
            // 透明标记：与世界面同一套键名，消费方按 extras 判定而不必反推 alphaMode。
            if alpha_key == 1 {
                ex.insert("vbsp_translucent".into(), serde_json::json!(true));
            }
            if alpha_key == 2 {
                let cutoff = self
                    .in_memory
                    .material_alpha_cutoff
                    .get(&material_name)
                    .copied()
                    .unwrap_or(0.5);
                ex.insert("vbsp_alpha_test".into(), serde_json::json!(cutoff));
            }
            if let Some(st) = self.in_memory.material_selfillum_tint.get(&material_name) {
                ex.insert("vbsp_selfillum_tint".into(), serde_json::json!(st));
            }
            if let Some(&(frames, fps)) = self.in_memory.material_animated_textures.get(&material_name) {
                ex.insert(
                    "vbsp_animated_texture".into(),
                    serde_json::json!({ "frames": frames, "fps": fps }),
                );
            }
            let extras: json::Extras = if ex.is_empty() {
                Default::default()
            } else {
                serde_json::value::RawValue::from_string(serde_json::Value::Object(ex).to_string())
                    .ok()
                    .map(Box::from)
            };
            // 创建材质
            let material = gltf::json::Material {
                extensions: Default::default(),
                extras,
                name: Some(material_name.clone()),
                pbr_metallic_roughness: gltf::json::material::PbrMetallicRoughness {
                    base_color_factor: color,
                    base_color_texture: texture_index.map(|idx| json::texture::Info {
                        index: Index::new(idx),
                        tex_coord: 0,
                        extensions: Default::default(),
                        extras: Default::default(),
                    }),
                    extensions: Default::default(),
                    extras: Default::default(),
                    metallic_factor: gltf::json::material::StrengthFactor(0.0),
                    metallic_roughness_texture: None,
                    roughness_factor: gltf::json::material::StrengthFactor(1.0),
                },
                normal_texture: None,
                occlusion_texture: None,
                emissive_factor: gltf::json::material::EmissiveFactor([0.0, 0.0, 0.0]),
                emissive_texture: None,
                alpha_cutoff,
                alpha_mode,
                double_sided,
            };

            let index = gltf.materials.len() as u32;
            gltf.materials.push(material);
            self.material_cache.borrow_mut().insert(cache_key, index);
            Some(Index::new(index))
        } else {
            None
        }
    }

    /// 根据材质名称获取颜色
    fn get_material_color(&self, name: &str) -> gltf::json::material::PbrBaseColorFactor {
        // 根据材质名称生成颜色
        let hash = name.bytes().fold(0u32, |acc, b| acc.wrapping_add(b as u32));
        let r = ((hash & 0xFF0000) >> 16) as f32 / 255.0;
        let g = ((hash & 0x00FF00) >> 8) as f32 / 255.0;
        let b = (hash & 0x0000FF) as f32 / 255.0;

        // 确保颜色不会太暗
        let r = r.max(0.3);
        let g = g.max(0.3);
        let b = b.max(0.3);

        gltf::json::material::PbrBaseColorFactor([r, g, b, 1.0])
    }

    /// 推送纹理到GLTF（内存纹理优先：WASM / 无文件系统环境下由调用方直接提供 PNG 字节）
    fn push_texture(&self, buffer: &mut Vec<u8>, gltf: &mut Root, texture_name: &str) -> Option<u32> {
        if let Some(texture_data) = self.in_memory.textures.get(texture_name) {
            return self.push_texture_data(buffer, gltf, texture_name, texture_data);
        }
        // 也允许以 .png 为键
        let png_key = format!("{}.png", texture_name);
        if let Some(texture_data) = self.in_memory.textures.get(&png_key) {
            return self.push_texture_data(buffer, gltf, texture_name, texture_data);
        }

        eprintln!("⚠️  未找到纹理: {:?}", texture_name);
        None
    }

    /// 将已获取的纹理字节推入 GLTF缓冲区
    fn push_texture_data(&self, buffer: &mut Vec<u8>, gltf: &mut Root, texture_name: &str, texture_data: &[u8]) -> Option<u32> {
        // 贴图去重（同 `push_material` 的理由：同一模型会被推多次）
        if let Some(&idx) = self.texture_cache.borrow().get(texture_name) {
            return Some(idx);
        }
        // 4 字节对齐，确保后续 f32 bufferView 偏移始终满足对齐要求
        while buffer.len() % 4 != 0 {
            buffer.push(0);
        }
        let start = buffer.len() as u64;
        buffer.extend_from_slice(texture_data);
        let byte_length = (buffer.len() as u64) - start;
        while buffer.len() % 4 != 0 {
            buffer.push(0);
        }

        // 创建缓冲区视图
        let view = json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(byte_length),
            byte_offset: Some(USize64(start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: Some(texture_name.to_string()),
            target: None,
        };
        let view_index = gltf.buffer_views.len() as u32;
        gltf.buffer_views.push(view);

        let mime = if texture_data.starts_with(crate::texture_utils::dxt::VDXT_MAGIC) {
            crate::texture_utils::dxt::VDXT_MIME
        } else if texture_data.len() >= 12
            && &texture_data[0..4] == b"RIFF"
            && &texture_data[8..12] == b"WEBP"
        {
            "image/webp"
        } else if texture_data.len() >= 12
            && &texture_data[4..8] == b"ftyp"
            && matches!(&texture_data[8..12], b"avif" | b"avis" | b"mif1")
        {
            "image/avif"
        } else {
            "image/png"
        };

        // 创建图像
        let image = json::Image {
            uri: None,
            buffer_view: Some(Index::new(view_index)),
            mime_type: Some(gltf::json::image::MimeType(mime.to_string())),
            name: Some(texture_name.to_string()),
            extensions: Default::default(),
            extras: Default::default(),
        };
        let image_index = gltf.images.len() as u32;
        gltf.images.push(image);

        let vtf_flags = self
            .in_memory
            .texture_flags
            .get(texture_name)
            .copied()
            .unwrap_or(0);
        let sampler = crate::bsp_to_gltf_core::gltf_builder::get_or_create_vtf_sampler(gltf, vtf_flags);
        // 创建纹理
        let texture = json::Texture {
            name: Some(texture_name.to_string()),
            extensions: Default::default(),
            extras: Default::default(),
            source: Index::new(image_index),
            sampler,
        };
        let texture_index = gltf.textures.len() as u32;
        gltf.textures.push(texture);

        self.texture_cache
            .borrow_mut()
            .insert(texture_name.to_string(), texture_index);
        Some(texture_index)
    }

    /// 处理光照数据
    fn process_lights(&self, gltf: &mut Root, nodes: &mut Vec<Node>, light_entities: &[Entity]) -> Result<(), ModelIntegratorError> {
        // 添加KHR_lights_punctual扩展到used和required列表
        let extension_name = "KHR_lights_punctual";

        if !gltf.extensions_used.contains(&extension_name.to_string()) {
            gltf.extensions_used.push(extension_name.to_string());
        }
        if !gltf.extensions_required.contains(&extension_name.to_string()) {
            gltf.extensions_required.push(extension_name.to_string());
        }

        // 为每个光照实体创建对应的节点
        for (i, light_entity) in light_entities.iter().enumerate() {
            if let Some(origin) = &light_entity.properties.origin {
                if let Some(position) = parse_origin_str(origin) {
                    // 创建光照节点
                    let light_node = Node {
                        camera: None,
                        children: None,
                        extensions: Default::default(),
                        extras: Default::default(),
                        matrix: None,
                        mesh: None,
                        name: Some(format!("light_{}", i)),
                        rotation: None,
                        scale: None,
                        translation: Some(position),
                        skin: None,
                        weights: None,
                    };

                    nodes.push(light_node);
                }
            }
        }

        Ok(())
    }

    /// 为 JSON 字符串添加光照效果
    fn add_lighting_to_json(&self, json_string: String, light_entities: &[Entity]) -> Result<String, ModelIntegratorError> {
        // 解析 JSON
        let mut json: serde_json::Value = serde_json::from_str(&json_string)?;

        // 添加 KHR_lights_punctual 扩展
        let extension_name = "KHR_lights_punctual";

        // 确保 extensions 字段存在
        if let serde_json::Value::Object(ref mut obj) = json {
            if !obj.contains_key("extensions") {
                obj.insert("extensions".to_string(), serde_json::Value::Object(serde_json::Map::new()));
            }
        }

        // 创建 lights 数组
        let mut lights = Vec::new();
        let mut light_nodes = Vec::new();

        // 为每个光照实体创建光源
        for (i, light_entity) in light_entities.iter().enumerate() {
            if let Some(origin) = &light_entity.properties.origin {
                if let Some(_position) = parse_origin_str(origin) {
                    // 解析真实光照参数
                    let (color, brightness) = self.parse_light_color(light_entity);
                    let classname = light_entity.properties.classname.as_str();

                    // 按 classname 决定光源类型
                    let (light_type, has_spot, has_direction) = match classname {
                        // `point_spotlight` 在起源里是引擎运行时生成光锥/光斑的射灯：
                        // 与 `light_spot` 一样按 spot 导出（方向来自 `angles`）。
                        "light_spot" | "point_spotlight" => ("spot", true, true),
                        "light_environment" => ("directional", false, true),
                        _ => ("point", false, false),
                    };

                    // 计算范围：directional 光源不需要 range
                    let range = if light_type == "directional" {
                        None
                    } else {
                        Some(self.parse_light_range(light_entity))
                    };

                    // intensity 换算：Source brightness 大致映射到 glTF intensity
                    let intensity = brightness.max(0.0) * 5.0;

                    // 构建光源定义
                    let mut light = serde_json::Map::new();
                    light.insert("name".to_string(), serde_json::Value::String(format!("light_{}", i)));
                    light.insert("type".to_string(), serde_json::Value::String(light_type.to_string()));
                    light.insert("color".to_string(), serde_json::json!([color[0], color[1], color[2]]));
                    light.insert("intensity".to_string(), serde_json::json!(intensity));
                    if let Some(r) = range {
                        light.insert("range".to_string(), serde_json::json!(r));
                    }

                    // `point_spotlight` 在起源里是引擎运行时生成光锥/光斑的射灯：
                    // 优先用实体的真实 `rendercolor`（经 `light` 字段传入），补上 `vbspSpotlightWidth` /
                    // `vbspSpotlightLength` 及实体/父级元数据供渲染端跟随运动。
                    if has_spot {
                        let (inner, outer) = self.parse_cone_angle(light_entity);
                        let mut spot = serde_json::Map::new();
                        spot.insert("innerConeAngle".to_string(), serde_json::json!(inner));
                        spot.insert("outerConeAngle".to_string(), serde_json::json!(outer));
                        light.insert("spot".to_string(), serde_json::Value::Object(spot));
                        // `point_spotlight` 的可见光柱尺寸（HU）：渲染端据此画锥面。
                        let w = light_entity.properties.spotlight_width.as_ref().and_then(|s| s.trim().parse::<f32>().ok());
                        let l = light_entity.properties.spotlight_length.as_ref().and_then(|s| s.trim().parse::<f32>().ok());
                        if let (Some(w), Some(l)) = (w, l) {
                            light.insert("vbspSpotlightWidth".to_string(), serde_json::json!(w));
                            light.insert("vbspSpotlightLength".to_string(), serde_json::json!(l));
                        }
                    }
                    if let Some(idx) = light_entity.properties.entity_index {
                        light.insert("vbspEntityIndex".to_string(), serde_json::json!(idx));
                    }
                    if let Some(parent) = &light_entity.properties.parentname {
                        if !parent.is_empty() {
                            light.insert("vbspParentName".to_string(), serde_json::json!(parent));
                        }
                    }
                    if let Some(sf) = light_entity.properties.spawnflags {
                        light.insert("vbspSpawnFlags".to_string(), serde_json::json!(sf));
                    }

                    // spot / directional 额外加 direction
                    if has_direction {
                        let mut direction = self.parse_light_direction(light_entity)
                            .unwrap_or([0.0, -1.0, 0.0]);
                        // 起源 `angles` 的 pitch 正值表示「朝下」（与视图角度一致），
                        // 而 `parse_light_direction` 用的是几何 `sin(pitch)`（正值为上）。
                        // 起源 `angles` 的 pitch 正值是低头，而 `parse_light_direction` 用的是几何
                        // `sin(pitch)`（正值为上）；只有 `point_spotlight` 的光柱朝 `+forward`，
                        // 需要把竖直分量翻转，`light_spot` 的光朝 `-forward`，保持原样。
                        if classname == "point_spotlight" {
                            direction[1] = -direction[1];
                        }
                        light.insert("direction".to_string(), serde_json::json!([direction[0], direction[1], direction[2]]));
                    }

                    // KHR_lights_punctual 的 `light` 是**紧凑下标**（`extensions.KHR_lights_punctual.lights`
                    // 数组内位置），不是实体枚举下标：前面若有一个缺 `origin` 的灯实体被跳过，
                    // 直接用 `i` 会指向错误光源甚至越界。节点名仍按实体下标 `light_{i}`（由
                    // `process_lights` 同名创建，运行期按实体跟随），这里只记紧凑光源下标。
                    let compact_light_index = lights.len();
                    lights.push(serde_json::Value::Object(light));

                    // 记录光照节点信息：(实体枚举下标, 紧凑光源下标)
                    light_nodes.push((i, compact_light_index));
                }
            }
        }

        // 添加光源到扩展
        if !lights.is_empty() {
            if let serde_json::Value::Object(ref mut obj) = json {
                if let Some(serde_json::Value::Object(ref mut extensions)) = obj.get_mut("extensions") {
                    extensions.insert(extension_name.to_string(), serde_json::json!({
                        "lights": lights
                    }));
                }
            }

            // 为光照节点添加光源引用
            if let serde_json::Value::Object(ref mut obj) = json {
                if let Some(serde_json::Value::Array(nodes)) = obj.get_mut("nodes") {
                    for (entity_index, light_index) in light_nodes {
                        // 查找对应的光照节点（节点名按实体下标；光源下标写紧凑值）
                        for node in nodes.iter_mut() {
                            if let serde_json::Value::Object(ref mut node_obj) = node {
                                if let Some(serde_json::Value::String(name)) = node_obj.get("name") {
                                    if *name == format!("light_{}", entity_index) {
                                        // 添加光源扩展到节点
                                        if !node_obj.contains_key("extensions") {
                                            node_obj.insert("extensions".to_string(), serde_json::Value::Object(serde_json::Map::new()));
                                        }
                                        if let Some(serde_json::Value::Object(ref mut node_extensions)) = node_obj.get_mut("extensions") {
                                            node_extensions.insert(extension_name.to_string(), serde_json::json!({
                                                "light": light_index
                                            }));
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // 序列化回 JSON 字符串
        let modified_json = serde_json::to_string(&json)?;
        Ok(modified_json)
    }

    /// 解析实体的 `_light` 属性，返回 (归一化 RGB 颜色, brightness)。
    /// `_light` 格式为 `"r g b"` 或 `"r g b brightness"`，RGB 范围 0-255 或 0-1
    /// （自动归一化到 0-1）。缺失时返回默认 ([1.0, 1.0, 1.0], 200.0)。
    fn parse_light_color(&self, entity: &Entity) -> ([f32; 3], f32) {
        let default: ([f32; 3], f32) = ([1.0, 1.0, 1.0], 200.0);
        let light_str = match &entity.properties.light {
            Some(s) => s,
            None => return default,
        };

        let parts: Vec<f32> = light_str
            .split_whitespace()
            .filter_map(|s| s.parse::<f32>().ok())
            .collect();

        match parts.len() {
            3 => {
                let max = parts.iter().cloned().fold(0.0f32, f32::max).abs();
                let scale = if max > 1.0 { 1.0 / 255.0 } else { 1.0 };
                ([parts[0] * scale, parts[1] * scale, parts[2] * scale], 200.0)
            }
            4 | 5 => {
                let max = parts[0..3].iter().cloned().fold(0.0f32, f32::max).abs();
                let scale = if max > 1.0 { 1.0 / 255.0 } else { 1.0 };
                ([parts[0] * scale, parts[1] * scale, parts[2] * scale], parts[3])
            }
            _ => {
                eprintln!("⚠️  无法解析 _light 属性: {:?}", light_str);
                default
            }
        }
    }

    /// 解析实体的光照方向（spot / directional 用）。
    /// 优先读 `angles`（"pitch yaw roll"），其次读单独 `pitch` 字段。
    /// 返回的方向已转换到 glTF 坐标系。缺失时返回 None。
    fn parse_light_direction(&self, entity: &Entity) -> Option<[f32; 3]> {
        let (pitch, yaw) = if let Some(angles) = &entity.properties.angles {
            let parts: Vec<f32> = angles
                .split_whitespace()
                .filter_map(|s| s.parse::<f32>().ok())
                .collect();
            if parts.len() >= 2 {
                (parts[0], parts[1])
            } else {
                return None;
            }
        } else if let Some(pitch_str) = &entity.properties.pitch {
            // 单独的 pitch 字段，yaw 默认为 0
            match pitch_str.parse::<f32>() {
                Ok(p) => (p, 0.0),
                Err(_) => return None,
            }
        } else {
            return None;
        };

        let pitch_rad = pitch.to_radians();
        let yaw_rad = yaw.to_radians();

        // Source 坐标系下的方向向量（X 前向，Y 左侧，Z 上）
        let dx = pitch_rad.cos() * yaw_rad.cos();
        let dy = pitch_rad.cos() * yaw_rad.sin();
        let dz = pitch_rad.sin();

        // 转换到 glTF 坐标系
        Some(map_coords([dx, dy, dz]))
    }

    /// 从 `_constant_attn` / `_linear_attn` / `_quadratic_attn` 计算有效光照范围。
    /// 求解衰减公式 `quadratic*d^2 + linear*d + (constant - brightness) = 0` 的正根。
    /// 三个衰减参数均缺失时返回默认 500.0。
    fn parse_light_range(&self, entity: &Entity) -> f32 {
        // 三个衰减参数均缺失时使用默认范围
        if entity.properties.constant_attn.is_none()
            && entity.properties.linear_attn.is_none()
            && entity.properties.quadratic_attn.is_none()
        {
            return 500.0;
        }

        let constant = entity
            .properties
            .constant_attn
            .as_ref()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(0.0);
        let linear = entity
            .properties
            .linear_attn
            .as_ref()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(0.0);
        let quadratic = entity
            .properties
            .quadratic_attn
            .as_ref()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(0.0);
        let brightness = self.parse_light_color(entity).1.max(1.0);

        if quadratic > 0.0 {
            // 求解 quadratic*d^2 + linear*d + (constant - brightness) = 0
            let disc = linear * linear - 4.0 * quadratic * (constant - brightness);
            if disc >= 0.0 {
                let d = (-linear + disc.sqrt()) / (2.0 * quadratic);
                if d.is_finite() && d > 0.0 {
                    return d.max(1.0);
                }
            }
            return 500.0;
        }

        if linear > 0.0 {
            // linear*d + (constant - brightness) = 0
            let d = (brightness - constant) / linear;
            if d.is_finite() && d > 0.0 {
                return d.max(1.0);
            }
            return 500.0;
        }

        // 仅 constant 衰减（恒定衰减），使用默认范围
        500.0
    }

    /// 解析 `_cone` / `_inner_cone` 锥角（度），返回 (innerConeAngle, outerConeAngle) 弧度。
    /// 缺失时默认 outer=45°, inner=outer*0.5；确保 0 <= inner < outer。
    fn parse_cone_angle(&self, entity: &Entity) -> (f32, f32) {
        let outer_deg = entity
            .properties
            .cone
            .as_ref()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(45.0);
        let inner_deg = entity
            .properties
            .inner_cone
            .as_ref()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(outer_deg * 0.5);

        // 限制到合理范围
        let outer_deg = outer_deg.clamp(1.0, 179.0);
        let inner_deg = inner_deg.clamp(0.0, (outer_deg - 1.0).max(0.0));

        (inner_deg.to_radians(), outer_deg.to_radians())
    }
}

/// 实体属性
#[derive(Debug, Clone, Deserialize)]
pub struct EntityProperties {
    #[serde(rename = "classname")]
    pub classname: String,
    #[serde(rename = "model")]
    pub model: Option<String>,
    #[serde(rename = "origin")]
    pub origin: Option<String>,
    #[serde(rename = "angles")]
    pub angles: Option<String>,
    #[serde(rename = "scale")]
    pub scale: Option<String>,
    // 光照相关属性（BSP 中以 _ 前缀的动态键）
    #[serde(rename = "_light")]
    pub light: Option<String>,
    #[serde(rename = "_cone")]
    pub cone: Option<String>,
    #[serde(rename = "_inner_cone")]
    pub inner_cone: Option<String>,
    #[serde(rename = "_constant_attn")]
    pub constant_attn: Option<String>,
    #[serde(rename = "_linear_attn")]
    pub linear_attn: Option<String>,
    #[serde(rename = "_quadratic_attn")]
    pub quadratic_attn: Option<String>,
    #[serde(rename = "pitch")]
    pub pitch: Option<String>,
    /// `point_spotlight` 的可见光柱尺寸（HU）：宽度 / 长度。其余实体为 `None`。
    #[serde(rename = "spotlightwidth")]
    pub spotlight_width: Option<String>,
    #[serde(rename = "spotlightlength")]
    pub spotlight_length: Option<String>,
    /// BSP 实体枚举下标、`parentname` 与 `spawnflags`（用于 `point_spotlight` 跟随父级移动/旋转与初态门控）。
    #[serde(default)]
    pub entity_index: Option<u32>,
    #[serde(default)]
    pub parentname: Option<String>,
    #[serde(default)]
    pub spawnflags: Option<u32>,
}

/// 实体
#[derive(Debug, Clone, Deserialize)]
pub struct Entity {
    pub properties: EntityProperties, #[serde(default)] pub ambient_cube: Option<[f32; 18]>, // 实体 origin 所在 leaf 的 6 面 ambient cube（线性 RGB，face 序 [+X,-X,+Y,-Y,+Z,-Z]）；None = 无数据（渲染端中性灰兜底），见 vbsp::Bsp::ambient_cube_at_point
}

/// 静态模型
#[derive(Debug, Clone, Deserialize)]
pub struct StaticProp {
    pub model: String,
    pub origin: [f32; 3],
    pub angles: [f32; 3],
    /// 非均匀缩放（Strata v13 直接给出三轴，旧方言由 uniform_scale 展开）。
    #[serde(default = "unit_scale")]
    pub scale: [f32; 3],
    pub solid: u8,
    /// Static prop 皮肤索引（`StaticPropLump::skin`，默认 0）。
    #[serde(default)]
    pub skin: i32,
    /// 该 prop 采样点的 6 面 ambient cube（线性 RGB，face 序 [+X,-X,+Y,-Y,+Z,-Z]）；
    /// None = 无 ambient 数据（渲染端按中性灰兜底）。见 `vbsp::Bsp::prop_ambient_cube`。
    pub ambient_cube: Option<[f32; 18]>,
    /// **逐顶点预烘焙光照**（第 1 级来源）：来自 pakfile 的 `sp_<idx>.vhv` / `sp_hdr_<idx>.vhv`，
    /// 逐顶点 RGB **屏幕倍率**（`byte × 2/255`，值域 [0,2]），长度 = 模型顶点数。
    /// `None` = 该 prop 没有 vhv（回退第 2 级 leaf ambient cube）。见 `crate::vhv`。
    #[serde(default)]
    pub vertex_lighting: Option<Vec<[f32; 3]>>,
    /// 静态道具逐 texel 光照图集里的归一化 UV 子矩形 `[u0, v0, du, dv]`。
    #[serde(default)]
    pub lightmap_rect: Option<[f32; 4]>,
    /// 静态道具逐 texel 光照图集页索引。
    #[serde(default)]
    pub lightmap_page: u32,
}

fn unit_scale() -> [f32; 3] {
    [1.0, 1.0, 1.0]
}

/// 单个模型实例的放置信息（坐标已转换到 `map_coords` = `[y,z,x]` 的 Y-up 空间）。
///
/// **GLB 节点与碰撞体 brush 必须由同一份 `Placement` 生成**，否则会
/// 「看得到摸不着 / 摸得到看不见」。参见 [`resolve_placements`]。
#[derive(Debug, Clone)]
pub struct Placement {
    /// 节点平移（`map_coords(origin)`）
    pub translation: [f32; 3],
    /// 节点旋转四元数 `[x, y, z, w]`
    pub rotation: Option<[f32; 4]>,
    /// 节点缩放
    pub scale: Option<[f32; 3]>,
    /// 静态道具的 `solid`（`SolidType`）字段；`0 = SOLID_NONE` 表示明确无碰撞。
    /// 实体来源时为 `None`。
    pub solid: Option<u8>,
    /// 模型皮肤组下标（来自 `prop_static.skin` 或 `prop_dynamic.skin`，默认 0）。
    pub skin: u16,
    /// 该实例的 6 面 ambient cube（线性 RGB）；实体来源或无数据时为 `None`。
    pub ambient_cube: Option<[f32; 18]>,
    /// 该实例的**逐顶点预烘焙光照**（屏幕倍率，长度 = 模型顶点数）；无 vhv 时为 `None`。
    /// 同一模型的多个实例各有自己的 vhv ⇒ 网格按它分组（见 `integrate`）。
    pub vertex_lighting: Option<Vec<[f32; 3]>>,
    /// 该实例在静态道具 lightmap 图集里的 UV 子矩形 `[u0, v0, du, dv]`。
    pub lightmap_rect: Option<[f32; 4]>,
    /// 该实例在静态道具 lightmap 图集里的页索引。
    pub lightmap_page: u32,
    /// 实体来源的**身份 + 外观元数据**（实体下标 / classname / rendermode 等）；静态道具为 `None`。
    /// GLB 节点 extras 由它写入（见 [`PlacementSource::write_extras`]），供运行期增强插件按实体寻址。
    pub source: Option<PlacementSource>,
}

/// 实体来源 prop 的身份与外观元数据。
///
/// 收集点在 [`collect_model_entities`]（逐实体读 Source 键、解析成数字），消费点是
/// [`add_models_to_gltf`] 的节点 extras：把 BSP 里「GLB 表达不了」的渲染语义
/// （rendermode / renderamt / renderfx / skin / parentname）原样带到运行期，由增强插件
/// 决定怎么近似。**缺键不写**——`None` 的字段在 GLB extras 里不出现。
#[derive(Debug, Clone, Default)]
pub struct PlacementSource {
    /// BSP entities lump 中的实体下标（0 起，与 `Bsp::entities.iter().enumerate()` 同序）。
    pub entity_index: u32,
    /// `classname` 原值（如 `prop_dynamic` / `prop_physics`）。
    pub classname: String,
    /// `targetname`（脚本点名用；GLB 节点本身无法响应 I/O，仅透传）。
    pub targetname: Option<String>,
    /// `parentname`（实体跟随父实体运动；GLB 无此语义，仅透传供插件统计/诊断）。
    pub parentname: Option<String>,
    /// `rendermode`：0 Normal / 1 Color / 2 Texture / 3 Glow / 4 Solid / 5 Additive / 10 Don't render。
    pub rendermode: Option<u8>,
    /// `renderamt` 0–255（0 = 全透明；非 255 时渲染端做半透明近似）。
    pub renderamt: Option<u8>,
    /// `renderfx` 0–25（脉冲/闪烁等 Source 特效；GLB 无直接等价物，仅透传）。
    pub renderfx: Option<u8>,
    /// 模型皮肤组下标（模型文件可含多套材质；当前 GLB 导出只取默认套，仅透传统计）。
    pub skin: Option<u16>,
}

impl PlacementSource {
    /// 写进 GLB 节点 `extras`；`None` 的外观键**不写**（与 `ambientCube` / `vertexLighting` 同约定）。
    ///
    /// `vbsp_entity_index` / `vbsp_entity_name` / `vbsp_classname` 是身份键，总是写：
    /// - 运行期插件用 `vbsp_entity_index` 直接寻址实体；
    /// - `vbsp_entity_name` 是**合并后仍能存活的身份通道**：`scene-optimizer` 的
    ///   `tagBrushEntityOwners` 把它盖到后代 mesh 的 `userData`，`sourceMeshName` 再把它写进
    ///   合并来源表的区间名 ⇒ 合批后 `prop_<下标>` 区间仍可逐实体识别。
    pub fn write_extras(&self, extras: &mut serde_json::Map<String, serde_json::Value>) {
        extras.insert(
            "vbsp_entity_index".into(),
            serde_json::json!(self.entity_index),
        );
        extras.insert(
            "vbsp_entity_name".into(),
            serde_json::json!(format!("prop_{}", self.entity_index)),
        );
        if !self.classname.is_empty() {
            extras.insert("vbsp_classname".into(), serde_json::json!(self.classname));
        }
        if let Some(v) = &self.targetname {
            extras.insert("vbsp_targetname".into(), serde_json::json!(v));
        }
        if let Some(v) = &self.parentname {
            extras.insert("vbsp_parentname".into(), serde_json::json!(v));
        }
        if let Some(v) = self.rendermode {
            extras.insert("vbsp_rendermode".into(), serde_json::json!(v));
        }
        if let Some(v) = self.renderamt {
            extras.insert("vbsp_renderamt".into(), serde_json::json!(v));
        }
        if let Some(v) = self.renderfx {
            extras.insert("vbsp_renderfx".into(), serde_json::json!(v));
        }
        if let Some(v) = self.skin {
            extras.insert("vbsp_skin".into(), serde_json::json!(v));
        }
    }
}

/// BSP 实体来源的模型放置（`prop_dynamic` 等）；比灯光用的 [`Entity`] 多带实体下标与外观字段。
///
/// 为什么**不**直接给 [`Entity`] 加字段：`render_bundle.rs` 的 `collect_light_entities` 用
/// struct literal 构造 `Entity`/`EntityProperties`，加字段会把它编译破坏，而灯光实体不需要外观数据。
#[derive(Debug, Clone)]
pub struct ModelEntity {
    /// 实体属性子集（`model` / `origin` / `angles` / `scale` 与 classname）。
    pub properties: EntityProperties,
    /// 实体 origin 所在 leaf 的 6 面 ambient cube；`None` = 无数据。
    pub ambient_cube: Option<[f32; 18]>,
    /// 实体下标 + 外观元数据。
    pub source: PlacementSource,
}

/// [`resolve_placements`] 的实体来源抽象：灯光实体 [`Entity`] 与模型实体 [`ModelEntity`] 都可用。
///
/// 存在的理由：`add_models_to_gltf` 要拿到外观字段，而碰撞/三角导出等调用点只有 `Vec<Entity>`；
/// 泛型 + 该 trait 让两边共用同一份放置解析，不必复制匹配逻辑。
pub trait PlacementEntitySource {
    /// 实体属性子集。
    fn entity_properties(&self) -> &EntityProperties;
    /// 实体 origin 处的 ambient cube。
    fn entity_ambient_cube(&self) -> Option<[f32; 18]>;
    /// GLB extras 用的身份/外观元数据；没有实体身份的来源返回 `None`（默认）。
    fn placement_source(&self) -> Option<PlacementSource> {
        None
    }
}

impl PlacementEntitySource for Entity {
    fn entity_properties(&self) -> &EntityProperties {
        &self.properties
    }

    fn entity_ambient_cube(&self) -> Option<[f32; 18]> {
        self.ambient_cube
    }
}

impl PlacementEntitySource for ModelEntity {
    fn entity_properties(&self) -> &EntityProperties {
        &self.properties
    }

    fn entity_ambient_cube(&self) -> Option<[f32; 18]> {
        self.ambient_cube
    }

    fn placement_source(&self) -> Option<PlacementSource> {
        Some(self.source.clone())
    }
}

/// 把 `"pitch yaw roll"`（度）转成四元数 `[x, y, z, w]`。
///
/// 组合顺序 `yaw * pitch * roll`（先绕 Y，再绕 X，最后绕 Z），
/// 与 Source 引擎 `QAngle` 的语义一致。
pub fn angles_to_quat(pitch: f32, yaw: f32, roll: f32) -> [f32; 4] {
    let pitch_quat = Quaternion::<f32>::from_angle_x(Deg(pitch));
    let yaw_quat = Quaternion::<f32>::from_angle_y(Deg(yaw));
    let roll_quat = Quaternion::<f32>::from_angle_z(Deg(roll));
    let q = yaw_quat * pitch_quat * roll_quat;
    [q.v.x, q.v.y, q.v.z, q.s]
}

/// 解析某个模型在地图中的**全部**放置实例。
///
/// 同一 `.mdl` 在地图中常被复用多次（surf 图斜坡尤其如此），必须返回全部实例
/// 而非首个匹配；只取首个会导致同一模型只显示一份、其余实例消失。
///
/// 匹配优先级：
/// 1. `static_props` **完整路径**精确匹配（忽略大小写与 `\`/`/` 差异）——最可靠；
/// 2. 回退到**文件名包含**匹配（兼容磁盘模式下只有文件名可用的老路径）；
/// 3. 再回退到实体（`prop_dynamic` 等）的 `model` 字段匹配；实体来源额外带上
///    身份/外观元数据（[`PlacementSource`]），供 GLB 节点 extras 使用。
///
/// `entities` 泛型化是为了兼容两种实体：装配点传 [`ModelEntity`]（带实体下标与外观），
/// 碰撞/三角导出等调用点仍传 [`Entity`]（灯光用，无外观）。
pub fn resolve_placements<E: PlacementEntitySource>(
    model_full_path: &str,
    entities: &[E],
    static_props: &[StaticProp],
) -> Vec<Placement> {
    fn normalize(s: &str) -> String {
        s.replace('\\', "/").to_ascii_lowercase()
    }

    let full = normalize(model_full_path);
    let filename = full.rsplit('/').next().unwrap_or(&full).to_string();

    let from_prop = |prop: &StaticProp| Placement {
        translation: map_coords(prop.origin),
        rotation: Some(angles_to_quat(prop.angles[0], prop.angles[1], prop.angles[2])),
        scale: Some(prop.scale),
        solid: Some(prop.solid),
        skin: prop.skin.max(0) as u16,
        ambient_cube: prop.ambient_cube,
        vertex_lighting: prop.vertex_lighting.clone(),
        lightmap_rect: prop.lightmap_rect,
        lightmap_page: prop.lightmap_page,
        source: None,
    };

    // 1. 静态道具：完整路径精确匹配；未命中再回退文件名包含匹配
    let mut out: Vec<Placement> = static_props
        .iter()
        .filter(|p| normalize(&p.model) == full)
        .map(from_prop)
        .collect();
    if out.is_empty() {
        out = static_props
            .iter()
            .filter(|p| normalize(&p.model).contains(&filename))
            .map(from_prop)
            .collect();
    }

    // 2. 实体来源（prop_dynamic / prop_dynamic_override / prop_physics 等与 static_props 独立共存，
    //    同一 .mdl 可同时用于静态装饰与动态神器/机关，不能因命中静态道具而提前返回）
    let has_dir = full.contains('/');
    for entity in entities {
        let properties = entity.entity_properties();
        let Some(model_path) = &properties.model else {
            continue;
        };
        let ent_norm = normalize(model_path);
        let matched = if has_dir {
            ent_norm == full
        } else {
            ent_norm.contains(&filename)
        };
        if !matched {
            continue;
        }
        let Some(origin) = &properties.origin else {
            continue;
        };
        let Some(translation) = parse_origin_str(origin) else {
            continue;
        };
        let placement_source = entity.placement_source();
        let skin = placement_source.as_ref().and_then(|s| s.skin).unwrap_or(0);
        out.push(Placement {
            translation,
            rotation: properties
                .angles
                .as_ref()
                .and_then(|a| parse_angles_str(a)),
            scale: properties
                .scale
                .as_ref()
                .and_then(|s| parse_scale_str(s)),
            solid: None,
            skin,
            ambient_cube: entity.entity_ambient_cube(),
            // 实体来源（prop_dynamic 等）没有 sp_*.vhv（那是 prop_static 的烘焙产物）⇒ 只有第 2 级
            // leaf ambient cube（由 `collect_model_entities` 按实体 origin 查得）
            vertex_lighting: None,
            lightmap_rect: None,
            lightmap_page: 0,
            source: placement_source,
        });
    }
    out
}

/// 把某个模型的放置实例按**逐顶点光照数据**分组。
///
/// 返回 `[(vlight, [placement 索引…]), …]`：
/// - 有 vhv 且长度 = 模型顶点数 ⇒ 各自成一组（内容相同的实例合并，避免重复上传顶点）；
/// - 无 vhv / 长度不符 ⇒ 全部归入 `None` 组（渲染端回退第 2 级 leaf ambient cube）。
///
/// 为什么必须分组：顶点属性挂在 **mesh** 上，而 vhv 是**逐实例**的（`sp_<propIndex>.vhv`）。
/// 一个模型被多个 prop_static 引用时，若共用 mesh 就只能都走 cube ⇒ 每个朝向面一个平坦色，
/// 实机观感即「一面一个颜色」。
/// 按 `(skin, vertex_lighting)` 对放置实例分组：同一模型不同 `skin` 必须各自生成
/// 对应皮肤表的 Mesh，同 `(skin, None)` 的静态实例仍继续合并为单个 instanced batch。
pub fn group_placements_by_skin_and_vertex_lighting(
    placements: &[Placement],
) -> Vec<(u16, Option<Vec<[f32; 3]>>, Vec<usize>)> {
    let mut groups: Vec<(u16, Option<Vec<[f32; 3]>>, Vec<usize>)> = Vec::new();
    for (i, p) in placements.iter().enumerate() {
        let vl = p.vertex_lighting.as_ref();
        match groups.iter_mut().find(|(sk, g, _)| {
            *sk == p.skin
                && match (g.as_ref(), vl) {
                    (Some(gv), Some(v)) => gv == v,
                    (None, None) => true,
                    _ => false,
                }
        }) {
            Some((_, _, idxs)) => idxs.push(i),
            None => groups.push((p.skin, vl.cloned(), vec![i])),
        }
    }
    groups
}

pub fn group_placements_by_vertex_lighting(
    placements: &[Placement],
) -> Vec<(Option<Vec<[f32; 3]>>, Vec<usize>)> {
    let mut groups: Vec<(Option<Vec<[f32; 3]>>, Vec<usize>)> = Vec::new();
    for (i, p) in placements.iter().enumerate() {
        let vl = p.vertex_lighting.as_ref();
        match vl {
            Some(v) => {
                match groups
                    .iter_mut()
                    .find(|(g, _)| g.as_ref().is_some_and(|gv| gv == v))
                {
                    Some((_, idxs)) => idxs.push(i),
                    None => groups.push((Some(v.clone()), vec![i])),
                }
            }
            None => match groups.iter_mut().find(|(g, _)| g.is_none()) {
                Some((_, idxs)) => idxs.push(i),
                None => groups.push((None, vec![i])),
            },
        }
    }
    groups
}

/// 解析 `"x y z"` 形式的 origin 字符串并转换到 Y-up 空间。
pub fn parse_origin_str(origin: &str) -> Option<[f32; 3]> {
    let parts: Vec<&str> = origin.split_whitespace().collect();
    if parts.len() != 3 {
        return None;
    }
    Some(map_coords([
        parts[0].parse::<f32>().ok()?,
        parts[1].parse::<f32>().ok()?,
        parts[2].parse::<f32>().ok()?,
    ]))
}

/// 解析 `"x y z"` 形式的 origin 字符串，**保持 Source 坐标**（不 `map_coords`、不旋转）。
///
/// 只用于按点查 BSP 的 leaf 数据（如 `vbsp::Bsp::ambient_cube_at_point`）：树遍历与采样点都在 Source
/// 空间，先 `map_coords` 会查错 leaf。渲染用的坐标一律走 `parse_origin_str`。
pub fn parse_origin_source(origin: &str) -> Option<[f32; 3]> {
    let parts: Vec<&str> = origin.split_whitespace().collect();
    if parts.len() != 3 {
        return None;
    }
    Some([
        parts[0].parse::<f32>().ok()?,
        parts[1].parse::<f32>().ok()?,
        parts[2].parse::<f32>().ok()?,
    ])
}

/// 解析 `"pitch yaw roll"` 字符串为四元数。
pub fn parse_angles_str(angles: &str) -> Option<[f32; 4]> {
    let parts: Vec<&str> = angles.split_whitespace().collect();
    if parts.len() != 3 {
        return None;
    }
    Some(angles_to_quat(
        parts[0].parse::<f32>().ok()?,
        parts[1].parse::<f32>().ok()?,
        parts[2].parse::<f32>().ok()?,
    ))
}

/// 解析 scale 字符串（单值或三值）。
pub fn parse_scale_str(scale: &str) -> Option<[f32; 3]> {
    let parts: Vec<&str> = scale.split_whitespace().collect();
    match parts.len() {
        1 => {
            let s = parts[0].parse::<f32>().ok()?;
            Some([s, s, s])
        }
        3 => Some([
            parts[0].parse::<f32>().ok()?,
            parts[1].parse::<f32>().ok()?,
            parts[2].parse::<f32>().ok()?,
        ]),
        _ => None,
    }
}

/// 模型顶点
#[derive(Copy, Clone, Debug, Default, Zeroable, Pod)]
#[repr(C)]
pub struct ModelVertex {
    position: [f32; 3],
    uv: [f32; 2],
    normal: [f32; 3],
}

impl ModelVertex {
    /// 从 vmdl 顶点创建模型顶点（**位置与法线都走同源骨骼蒙皮 + `map_coords`**：两者必须同轴序，否则按法线的光照会把方向贴错）
    fn from(vertex: &vmdl::vvd::Vertex, model: &VmdlModel, skin: &[[[f32; 4]; 3]]) -> Self {
        ModelVertex {
            position: map_coords(model.skin_vertex_position(skin, vertex)),
            uv: vertex.texture_coordinates,
            normal: map_coords(model.skin_vertex_normal(skin, vertex)),
        }
    }
}

/// 映射坐标（Source Z-up → glTF Y-up）
pub fn map_coords<C: Into<[f32; 3]>>(vec: C) -> [f32; 3] {
    let vec = vec.into();
    [vec[1], vec[2], vec[0]]
}

/// BSP 内**带模型**的实体（`prop_dynamic` 等）→ [`ModelEntity`]，供 `resolve_placements` 的实体支路。
///
/// 收集条件：有非空 `model` 键。`classname` 取不到则跳过；`origin` / `angles` 原样搬运，
/// `scale` 优先取 `scale`、回退 `modelscale`（`prop_dynamic` 用后者）。灯光相关键一律 `None`
/// —— 灯走 `light_entities`，与本表无关。外观键（`rendermode` / `renderamt` / `renderfx` /
/// `skin` / `targetname` / `parentname`）按数字解析后放进 [`PlacementSource`]；解析失败的键
/// 记 `None`（GLB extras 里不写）。
///
/// 实体下标来自 `bsp.entities.iter().enumerate()`，与 `entityIoJson.volumes[].index`
/// （`bsp_to_gltf_core` 的 brush 实体编号）同序 —— 运行期插件靠它把 GLB 节点映射回实体。
///
/// 与 `static_props` 的关系：`resolve_placements` 前两级（完整路径 / 文件名包含）命中静态道具时
/// 提前返回，故本表只补「没有 static prop 条目」的实例（动态道具即此类）。
struct StaticDirectLight {
    origin: [f32; 3],
    /// 线性 RGB × (brightness / 255)，已含 HDR 缩放因子。
    color_intensity: [f32; 3],
    constant: f32,
    linear: f32,
    quadratic: f32,
    max_dist: f32,
    /// `light_spot` 的朝向（Source 坐标单位向量）与内外锥余弦；点光源为 `None`。
    spot: Option<([f32; 3], f32, f32)>,
}

fn parse_light_rgb_brightness(raw: &str) -> Option<([f32; 3], f32)> {
    let nums: Vec<f32> = raw
        .split_whitespace()
        .filter_map(|t| t.parse::<f32>().ok())
        .collect();
    if nums.len() < 3 {
        return None;
    }
    if nums[0] < 0.0 || nums[1] < 0.0 || nums[2] < 0.0 {
        return None;
    }
    let brightness = nums.get(3).copied().unwrap_or(200.0).max(0.0);
    if brightness <= 0.0 {
        return None;
    }
    let to_lin = |c: f32| (c / 255.0).clamp(0.0, 1.0).powf(2.2);
    Some(([to_lin(nums[0]), to_lin(nums[1]), to_lin(nums[2])], brightness))
}

fn collect_static_direct_lights(bsp: &crate::vbsp::Bsp) -> Vec<StaticDirectLight> {
    let is_hdr = bsp.lighting.as_ref().is_some_and(|l| l.is_hdr);
    let mut lights = Vec::new();
    for ent in bsp.entities.iter() {
        let Ok(cn) = ent.prop("classname") else {
            continue;
        };
        if cn != "light" && cn != "light_spot" {
            continue;
        }
        // spawnflag 1 = Initially Dark，跳过初始熄灭的灯
        if ent
            .prop("spawnflags")
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .is_some_and(|f| (f & 1) != 0)
        {
            continue;
        }
        let Some(origin) = ent.prop("origin").ok().and_then(parse_origin_source) else {
            continue;
        };
        let hdr_parsed = if is_hdr {
            ent.prop("_lighthdr").ok().and_then(parse_light_rgb_brightness)
        } else {
            None
        };
        let Some((rgb, brightness)) = hdr_parsed
            .or_else(|| ent.prop("_light").ok().and_then(parse_light_rgb_brightness))
        else {
            continue;
        };
        let hdr_scale = if is_hdr {
            ent.prop("_lightscalehdr")
                .ok()
                .and_then(|s| s.trim().parse::<f32>().ok())
                .filter(|v| v.is_finite() && *v > 0.0)
                .unwrap_or(1.0)
        } else {
            1.0
        };
        let constant = ent
            .prop("_constant_attn")
            .ok()
            .and_then(|s| s.trim().parse::<f32>().ok())
            .unwrap_or(0.0)
            .max(0.0);
        let linear = ent
            .prop("_linear_attn")
            .ok()
            .and_then(|s| s.trim().parse::<f32>().ok())
            .unwrap_or(0.0)
            .max(0.0);
        let mut quadratic = ent
            .prop("_quadratic_attn")
            .ok()
            .and_then(|s| s.trim().parse::<f32>().ok())
            .unwrap_or(0.0)
            .max(0.0);
        if constant == 0.0 && linear == 0.0 && quadratic == 0.0 {
            quadratic = 1.0;
        }
        let zero_dist = ent
            .prop("_zero_percent_distance")
            .ok()
            .and_then(|s| s.trim().parse::<f32>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(768.0)
            .min(1024.0);
        let spot = if cn == "light_spot" {
            let angles = ent
                .prop("angles")
                .ok()
                .map(|s| {
                    let v: Vec<f32> = s
                        .split_whitespace()
                        .filter_map(|t| t.parse::<f32>().ok())
                        .collect();
                    (
                        v.first().copied().unwrap_or(0.0),
                        v.get(1).copied().unwrap_or(0.0),
                    )
                })
                .unwrap_or((0.0, 0.0));
            let pitch = ent
                .prop("pitch")
                .ok()
                .and_then(|s| s.trim().parse::<f32>().ok())
                .unwrap_or(-angles.0);
            let pr = pitch.to_radians();
            let yr = angles.1.to_radians();
            let dir = [pr.cos() * yr.cos(), pr.cos() * yr.sin(), pr.sin()];
            let outer_deg = ent
                .prop("_cone")
                .ok()
                .and_then(|s| s.trim().parse::<f32>().ok())
                .unwrap_or(45.0)
                .clamp(1.0, 90.0);
            let inner_deg = ent
                .prop("_inner_cone")
                .ok()
                .and_then(|s| s.trim().parse::<f32>().ok())
                .unwrap_or(outer_deg * 0.7)
                .clamp(0.0, outer_deg);
            Some((dir, inner_deg.to_radians().cos(), outer_deg.to_radians().cos()))
        } else {
            None
        };
        let scale = (brightness / 255.0) * hdr_scale;
        lights.push(StaticDirectLight {
            origin,
            color_intensity: [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale],
            constant,
            linear,
            quadratic,
            max_dist: zero_dist,
            spot,
        });
    }
    lights
}

/// 粗粒度 BSP 实心叶遮挡检测：避免隔墙灯光穿透照亮另一侧房间的动态模型。
fn has_light_line_of_sight(bsp: &crate::vbsp::Bsp, from: [f32; 3], to: [f32; 3]) -> bool {
    const CONTENTS_SOLID: i32 = 0x1;
    let dx = to[0] - from[0];
    let dy = to[1] - from[1];
    let dz = to[2] - from[2];
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();
    if dist <= 24.0 {
        return true;
    }
    let steps = ((dist / 32.0).ceil() as usize).clamp(2, 16);
    for s in 1..steps {
        let t = s as f32 / steps as f32;
        let p = [from[0] + dx * t, from[1] + dy * t, from[2] + dz * t];
        if let Some(li) = bsp.leaf_index_at_point(p) {
            if let Some(leaf) = bsp.leaves.get(li) {
                if (leaf.contents & CONTENTS_SOLID) != 0 {
                    return false;
                }
            }
        }
    }
    true
}

/// 模拟 Source `StudioRender`：把附近可见静态 `light` / `light_spot` 的直接光投影进动态道具的 6 面 cube。
fn add_direct_static_lights_to_cube(
    bsp: &crate::vbsp::Bsp,
    origin: [f32; 3],
    lights: &[StaticDirectLight],
    cube: &mut [f32; 18],
) {
    // 抬高 16 HU 避开贴地 origin 自遮挡；与 ambient_cube 同量级系数（渲染端会再乘 PROP_CUBE_GAIN × exposure）
    let sample = [origin[0], origin[1], origin[2] + 16.0];
    const DIRECT_SCALE: f32 = 0.11;
    const MAX_DIRECT_PER_CHANNEL: f32 = 0.72;
    let mut direct = [0.0f32; 18];
    for l in lights {
        let vx = l.origin[0] - sample[0];
        let vy = l.origin[1] - sample[1];
        let vz = l.origin[2] - sample[2];
        let d2 = vx * vx + vy * vy + vz * vz;
        if d2 > l.max_dist * l.max_dist {
            continue;
        }
        let dist = d2.sqrt().max(16.0);
        let dir = [vx / dist, vy / dist, vz / dist];
        let mut spot_factor = 1.0f32;
        if let Some((sdir, cos_in, cos_out)) = l.spot {
            // 光线从灯指向样本：dot(-dir, sdir)
            let cos_a = -(dir[0] * sdir[0] + dir[1] * sdir[1] + dir[2] * sdir[2]);
            if cos_a <= cos_out {
                continue;
            }
            if cos_a < cos_in && cos_in > cos_out {
                spot_factor = ((cos_a - cos_out) / (cos_in - cos_out)).clamp(0.0, 1.0);
            }
        }
        let denom = l.constant + l.linear * dist + l.quadratic * dist * dist;
        if denom <= 1e-6 {
            continue;
        }
        let norm = if l.quadratic > 0.0 {
            10000.0
        } else if l.linear > 0.0 {
            100.0
        } else {
            1.0
        };
        let atten = (norm / denom) * spot_factor * DIRECT_SCALE;
        if atten * l.color_intensity[0].max(l.color_intensity[1]).max(l.color_intensity[2]) < 0.001 {
            continue;
        }
        if !has_light_line_of_sight(bsp, sample, l.origin) {
            continue;
        }
        // 模拟 Source StudioRender 的柔和 Half-Lambert 包裹：正对灯光的面受主光，相邻侧面自然获得柔和掠射过渡
        let wrap = |c: f32| c.max(0.0).max(((c + 0.30) / 1.30).clamp(0.0, 1.0) * 0.34);
        // 6 面法线序：[+X, -X, +Y, -Y, +Z, -Z]
        let weights = [
            wrap(dir[0]),
            wrap(-dir[0]),
            wrap(dir[1]),
            wrap(-dir[1]),
            wrap(dir[2]),
            wrap(-dir[2]),
        ];
        for (face, w) in weights.iter().enumerate() {
            if *w <= 0.0 {
                continue;
            }
            let k = w * atten;
            direct[face * 3] += l.color_intensity[0] * k;
            direct[face * 3 + 1] += l.color_intensity[1] * k;
            direct[face * 3 + 2] += l.color_intensity[2] * k;
        }
    }
    for i in 0..18 {
        // 柔和饱和压缩，近灯提亮且不会把亮色表面烧白
        let v = direct[i];
        let soft = (v / (1.0 + v * 0.55)).min(MAX_DIRECT_PER_CHANNEL);
        cube[i] += soft;
    }
}

pub fn collect_model_entities(bsp: &crate::vbsp::Bsp) -> Vec<ModelEntity> {
    // WorldLights 已参与 lit cube；旧实体灯补光只在地图没有世界光数据时兜底，避免重复叠加。
    let direct_lights = if bsp.world_lights.is_empty() {
        collect_static_direct_lights(bsp)
    } else {
        Vec::new()
    };
    let mut out = Vec::new();
    for (entity_index, ent) in bsp.entities.iter().enumerate() {
        let Ok(model) = ent.prop("model") else {
            continue;
        };
        if model.is_empty() {
            continue;
        }
        let Ok(classname) = ent.prop("classname") else {
            continue;
        };
        let prop = |key: &'static str| ent.prop(key).ok().map(|s| s.to_string());
        // Source 键是文本，逐键解析成数字；非法/越界值当作缺键（插件侧按缺省不处理）。
        let number = |key: &'static str| prop(key).and_then(|v| v.trim().parse::<u16>().ok());
        let u8_key = |key: &'static str| number(key).and_then(|v| u8::try_from(v).ok());
        let non_empty = |key: &'static str| prop(key).filter(|s| !s.is_empty());
        let ambient_cube = prop("origin")
            .and_then(|o| parse_origin_source(&o))
            .and_then(|p| {
                let mut cube = bsp.lit_ambient_cube_at_point(p)?;
                if !direct_lights.is_empty() {
                    add_direct_static_lights_to_cube(bsp, p, &direct_lights, &mut cube);
                }
                Some(cube)
            });
        out.push(ModelEntity {
            properties: EntityProperties {
                classname: classname.to_string(),
                model: Some(model.to_string()),
                origin: prop("origin"),
                angles: prop("angles"),
                scale: prop("scale").or_else(|| prop("modelscale")),
                light: None,
                cone: None,
                inner_cone: None,
                constant_attn: None,
                linear_attn: None,
                quadratic_attn: None,
                pitch: None,
                spotlight_width: None,
                spotlight_length: None,
                entity_index: None,
                parentname: None,
                spawnflags: None,
            },
            ambient_cube,
            source: PlacementSource {
                entity_index: entity_index as u32,
                classname: classname.to_string(),
                targetname: non_empty("targetname"),
                parentname: non_empty("parentname"),
                rendermode: u8_key("rendermode"),
                renderamt: u8_key("renderamt"),
                renderfx: u8_key("renderfx"),
                skin: number("skin"),
            },
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn radian_euler_to_quat_zup_matches_source_x_minus_90() {
        // Bone.rot = [-pi/2, 0, 0] in Z-up should match quat = [-sqrt(2)/2, 0, 0, sqrt(2)/2].
        let q = vmdl::radian_euler_to_quat_zup(vmdl::RadianEuler {
            x: -std::f32::consts::FRAC_PI_2,
            y: 0.0,
            z: 0.0,
        });
        let s = std::f32::consts::FRAC_1_SQRT_2;
        assert!((q[0] - (-s)).abs() < 1e-5);
        assert!(q[1].abs() < 1e-5);
        assert!(q[2].abs() < 1e-5);
        assert!((q[3] - s).abs() < 1e-5);

        let m = vmdl::mat3x4_from_quat_pos(q, [1.0, 2.0, 3.0]);
        let inv = [
            [1.0, 0.0, 0.0, -1.0],
            [0.0, 0.0, -1.0, 3.0],
            [0.0, 1.0, 0.0, -2.0],
        ];
        let id = vmdl::mat3x4_mul(&m, &inv);
        for r in 0..3 {
            for c in 0..4 {
                let expected = if r == c { 1.0 } else { 0.0 };
                assert!(
                    (id[r][c] - expected).abs() < 1e-5,
                    "cell [{r}][{c}] = {}, expected {expected}",
                    id[r][c]
                );
            }
        }
    }

    fn skinned_source_bounds(model: &VmdlModel) -> ([f32; 3], [f32; 3]) {
        let skin = model.idle_skin_matrices();
        let mut mn = [f32::INFINITY; 3];
        let mut mx = [f32::NEG_INFINITY; 3];
        for v in model.vertices() {
            let p = model.skin_vertex_position(&skin, v);
            let coords = [p.x, p.y, p.z];
            for i in 0..3 {
                mn[i] = mn[i].min(coords[i]);
                mx[i] = mx[i].max(coords[i]);
            }
        }
        (mn, mx)
    }

    fn load_pak_model(bsp: &crate::vbsp::Bsp, mdl_path: &str) -> Option<VmdlModel> {
        let mdl_bytes = bsp.pack.get(mdl_path).ok().flatten()?;
        let vtx_bytes = bsp
            .pack
            .get(&mdl_path.replace(".mdl", ".dx90.vtx"))
            .ok()
            .flatten()?;
        let vvd_bytes = bsp
            .pack
            .get(&mdl_path.replace(".mdl", ".vvd"))
            .ok()
            .flatten()?;
        let mdl = Mdl::read(&mdl_bytes).ok()?;
        let vtx = Vtx::read(&vtx_bytes).ok()?;
        let vvd = Vvd::read(&vvd_bytes).ok()?;
        Some(VmdlModel::from_parts(mdl, vtx, vvd))
    }

    #[test]
    fn non_static_models_stand_upright_against_mdl_bbox() {
        let ze_path = Path::new("../../test/maps/ze_cursed_bear_tales_v1_2.bsp");
        if let Ok(bytes) = std::fs::read(ze_path) {
            let bsp = crate::vbsp::Bsp::read(&bytes).expect("parse ze_cursed");
            // wagon.mdl + single/multi-bone non-STATIC_PROP models with nonzero bone0.rot
            for mdl_name in [
                "models/raphi/props_bisou/wagon.mdl",
                "models/raphi/healthvial.mdl",
                "models/raphi/items/battery.mdl",
                "models/raphi/items/nounours.mdl",
                "models/raphi/props_lakeside_event/wof_plane2.mdl",
                "models/raphi/props_manor/grandfather_clock_01.mdl",
            ] {
                let model = load_pak_model(&bsp, mdl_name)
                    .unwrap_or_else(|| panic!("missing {mdl_name}"));
                let (hmin, hmax) = model.bounding_box();
                let (smin, smax) = skinned_source_bounds(&model);
                let tol = 3.5;
                assert!(
                    (smin[2] - hmin.z).abs() <= tol && (smax[2] - hmax.z).abs() <= tol,
                    "{mdl_name} Z mismatch: skinned=[{}, {}], bbox=[{}, {}]",
                    smin[2],
                    smax[2],
                    hmin.z,
                    hmax.z
                );
                assert!(
                    (smin[0] - hmin.x).abs() <= tol && (smax[0] - hmax.x).abs() <= tol,
                    "{mdl_name} X mismatch: skinned=[{}, {}], bbox=[{}, {}]",
                    smin[0],
                    smax[0],
                    hmin.x,
                    hmax.x
                );
            }
        }

        let surf_path = Path::new("../../test/maps/surf_666.bsp");
        if let Ok(bytes) = std::fs::read(surf_path) {
            let bsp = crate::vbsp::Bsp::read(&bytes).expect("parse surf_666");
            let cow = load_pak_model(&bsp, "models/thespectator/cow.mdl")
                .expect("missing cow.mdl");
            let (hmin, hmax) = cow.bounding_box();
            let (smin, smax) = skinned_source_bounds(&cow);
            assert!(
                (smin[2] - hmin.z).abs() <= 5.0 && (smax[2] - hmax.z).abs() <= 5.0,
                "cow.mdl Z mismatch: skinned=[{}, {}], bbox=[{}, {}]",
                smin[2],
                smax[2],
                hmin.z,
                hmax.z
            );
        }
    }

    #[test]
    fn instanced_static_prop_binary_stride_and_alignment() {
        // 验证 29 个 f32（116 字节）紧凑二进制布局与 4 字节对齐契约
        let p0 = Placement {
            translation: [10.0, 20.0, 30.0],
            rotation: Some([0.0, 0.0, 0.0, 1.0]),
            scale: Some([1.0, 1.0, 1.0]),
            solid: Some(0),
            skin: 0,
            ambient_cube: Some([0.5; 18]),
            vertex_lighting: None,
            lightmap_rect: None,
            lightmap_page: 0,
            source: None,
        };
        let p1 = Placement {
            translation: [40.0, 50.0, 60.0],
            rotation: None,
            scale: None,
            solid: Some(0),
            skin: 0,
            ambient_cube: None,
            vertex_lighting: None,
            lightmap_rect: None,
            lightmap_page: 0,
            source: None,
        };
        let mut buf: Vec<u8> = vec![1, 2, 3]; // 故意非 4 字节对齐
        while buf.len() % 4 != 0 {
            buf.push(0);
        }
        let start = buf.len();
        assert_eq!(start % 4, 0);
        for p in [&p0, &p1] {
            for f in p.translation {
                buf.extend_from_slice(&f.to_le_bytes());
            }
            for f in p.rotation.unwrap_or([0.0, 0.0, 0.0, 1.0]) {
                buf.extend_from_slice(&f.to_le_bytes());
            }
            for f in p.scale.unwrap_or([1.0, 1.0, 1.0]) {
                buf.extend_from_slice(&f.to_le_bytes());
            }
            if let Some(c) = p.ambient_cube {
                buf.extend_from_slice(&1.0f32.to_le_bytes());
                for f in c {
                    buf.extend_from_slice(&f.to_le_bytes());
                }
            } else {
                buf.extend_from_slice(&0.0f32.to_le_bytes());
                for _ in 0..18 {
                    buf.extend_from_slice(&0.0f32.to_le_bytes());
                }
            }
        }
        assert_eq!(buf.len() - start, 2 * 29 * 4);
        let f32_at = |idx: usize| -> f32 {
            let o = start + idx * 4;
            f32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]])
        };
        assert_eq!(f32_at(0), 10.0);
        assert_eq!(f32_at(6), 1.0);
        assert_eq!(f32_at(10), 1.0);
        assert_eq!(f32_at(11), 0.5);
        assert_eq!(f32_at(29 + 0), 40.0);
        assert_eq!(f32_at(29 + 10), 0.0);
    }
}

