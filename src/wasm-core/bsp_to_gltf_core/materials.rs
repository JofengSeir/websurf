//! VMT/VTF 材质解析层：材质名 → `MaterialData`（颜色、贴图、透明度、UV 变换、线框标记）。
//!
//! 在主流程中的位置：
//! - 上游：`gltf_builder::push_or_get_material_bsp` 对每个世界面材质调
//!   [`load_material_fallback_bsp`]；`mosaic/manifest.rs` 直接调 [`load_material_bsp`]
//!   逐个材质取图（`src/wasm-core/mosaic/manifest.rs` 的 `texture_to_code`）。
//! - 下游：`gltf_builder::push_material` 把 `MaterialData` 翻成 glTF `Material`；
//!   缺失贴图回退的字节码由 `mosaic::decode::code_to_img` 解码成 PNG。
//!
//! 职责：
//! - [`load_material_bsp`]：pakfile 内找 VMT → `vmt_parser` 解析 → 跟一层 include → 找 VTF → 解码
//! - [`load_material_fallback_bsp`] / [`load_material_fallback`]：失败时的容错包装
//!   （记 `MissingResource`，回退贴图或纯白默认材质）
//! - [`fallback_key`] / [`fallback_texture_png`]：缺失纹理回退表的键口径与查表解码
//!   （精确键优先，全落空再按**唯一基名**兜一层）
//! - `parse_shader_name` / `parse_dollar_color`：`vmt_parser` 不认的 VMT 文本的兜底取值
//!
//! 关键不变量：
//! - VMT 按 **4** 条候选路径查 pakfile（原名、全小写、全大写、`/` 换成 `_`，前缀 `materials/`）；
//!   VTF 另同时试正斜杠与反斜杠两种分隔符（地图 pakfile 可能保留 `materials/x\\y.vtf` 条目名）。
//!   VTF 引用先归一 `\`→`/`、去 `materials/` 前缀与 `.vtf` 后缀。`resolve` 跟 include 时折叠连续
//!   `/`、剥一层或重复的 `materials/` 前缀（VBSP patch 可能写成 `materials//x.vmt` 或
//!   `materials/materials/x.vmt`），再按原文与全小写候选查 pakfile。
//! - VMT 文本按 lossy UTF-8 解码；`patch` 母材质类型化解析失败时回落到扁平原文扫描。
//! - pakfile 查找**先精确、再按 ASCII 小写不敏感**（`vbsp::data::Packfile::ci_name`）；
//!   下面 4 条候选里的大小写变体在该查找下已冗余，保留只为不改变查找顺序。
//! - 基名回退（`options.vmt_stem_index`）只在 4 条精确候选全部落空后启用；
//!   它是精确 VMT 不在包内时获取 `$basetexture` 与透明度声明的替代通路。
//! - 缺失贴图回退表的键统一经 [`fallback_key`] 归一为 `materials/<路径小写>`；
//!   两处查表都用 `scale = 8`（mosaic 放大倍数）。
//! - `alpha_test` 的越界值（≥ 1.0 或 ≤ 0.0）归一到 **0.5**；`None` 表示 VMT 未声明。
//! - `translucent` 与 `surfprop` 为 `glass` 二者按位或合并；`transform` 等于
//!   `TextureTransform::default()` 时归 `None`。
//! - 成功路径把 `color` 固定为纯白 `[255; 4]`；只有「着色器不被识别」与「没有 `$basetexture`」
//!   两条早退路径才用 `parse_dollar_color` 取基色（`Water` 例外：走上游口径的半透明水色）。
//!
//! 边界：只读 pakfile 内字节，不写盘、不联网、不接触 DOM。
//! `load_material`（非 BSP 通路）是占位实现，恒返回 `Err(Error::Other(..))`。
//!
//! 测试归属：本文件内联单测覆盖水材质补丁剥离 dx80、纹理 scroll / Water / Refract 文本参数、
//! WVT 无缝缩放与 ssbump、着色器名解析、emissive 混合、显式 alpha、回退贴图名只匹配唯一 stem，
//! 以及 include 路径归一与 VTF 正反斜杠候选。

use crate::bsp_to_gltf_core::{ConvertOptions, Error, MissingResource, ResourceSource, ResourceType};
use image::imageops::FilterType;
use image::DynamicImage;
use crate::vbsp::Bsp;

/// 半透明材质在**没有任何 alpha 来源**时的占位 alpha（0..255，51 ≈ 0.2）。
///
/// 只在同时满足下面三条时才用：声明了半透明、VMT 没写 `$alpha`、贴图也拿不到。
/// 这条是兜底而不是口径——BLEND 配上 alpha=1 会把烟/雾画成一堵白墙，
/// 而这一路连贴图 alpha 通道都指望不上。真正生效的数值一律来自 VMT 的 `$alpha`。
pub(crate) const TRANSLUCENT_PLACEHOLDER_ALPHA: u8 = 51;

/// `Refract` 拿到了贴图时的 alpha：水面要能透出背景，但不能像占位值那样几乎看不见。
pub(crate) const REFRACT_TEXTURED_ALPHA: u8 = 235;

/// 水面在**没有任何地图参数**时的上游口径半透明水色（RGBA，128 ≈ 0.5）。
///
/// **泛白**：Source 的水面观感来自 `$fogcolor` —— 例如 `surf_boreas` 的
/// `materials/project_tendies/water01.vmt` 写的是 `"$fogcolor" "{255 255 255}"`（纯白）
/// 加 `"srgb?$fogcolor" "{120 200 255}"`，`$reflecttint "[1 .95 .85]"` —— 即作者要的就是
/// "白到发亮的水"。而 VMT 不在 pakfile 里时（`surf_666` 的 `dev/dev_water2` 只有 VBSP 生成的
/// `…_depth_<n>.vmt` patch）读不到这些值 ⇒ 兜底必须是同一路的**泛白**；饱和蓝会让
/// 没打包水材质的图渲染成一片青绿。
pub(crate) const WATER_COLOR: [u8; 4] = [222, 233, 237, 128];

/// 缺 VMT 时水面**没有** `$envmaptint` 的反射强度（渲染端 `reflectivity = tint × 0.8` ⇒ 0.4）。
///
/// 为什么不是其他 envmap 材质的缺省 `[1,1,1]`（⇒ 0.8）：Source 的水面反射由
/// `$reflectamount` 压着（`dev_water2` = 1.0、`water_canals03` = 0.5），而本仓 fallback
/// 材质库里唯一显式声明过 tint 的水面 `watersource/river/river_clear.vmt` 写的是
/// `$envmaptint "[.5 .5 .5]"` ⇒ 取它当水面缺省，避免水面在掠射角糊成一张白板。
pub(crate) const WATER_DEFAULT_ENVMAP_TINT: [f32; 3] = [0.5, 0.5, 0.5];

/// Source `Water` 材质里本工程用得到的参数（口径见 SDK
/// `src/materialsystem/stdshaders/water.cpp` 的 `SHADER_PARAM` 与
/// `water_ps2x_helper.h` 的 `DrawWater`）。
///
/// 关键语义（别按名字猜）：
/// - `$refractamount` / `$reflectamount` 是**扰动幅度**，不是混合系数 —— `DrawWater` 拿它们
///   缩放 DU/DV 法线对折射 / 反射 UV 的偏移（`vDependentTexCoords = vN * vNormal.a *
///   reflectRefractScale`），`x,y` = reflect、`z,w` = refract。
/// - 最终颜色是 `lerp(refract, reflect, fFresnel)`，`fFresnel = pow(1 - saturate(N·V), 5)`，
///   且**没有 basetexture 时**再乘 `saturate((depth - 0.05) * 20)` —— 水浅（底近）→ 纯折射
///   （看得见底），水深 → 纯反射。`depth` 取自折射缓冲的 alpha（屏幕空间深度）。
/// - `$fogcolor` 是**深水色**：`vRefractColor = lerp(refract, fogColor, saturate(depth - 0.05))`。
/// - `$reflecttint` 在 `water.cpp` 里被 `GammaToLinear(tint) * 4.0` 放大（overbright 4 倍）。
///
/// 注意：**不是 `Copy`**（含 `$bumpmap`/`$normalmap` 的 `String`），取值处用引用或 `clone()`。
#[derive(Debug, Clone)]
pub struct WaterParams {
    /// `$fogcolor`（gamma 色，0..1）。
    pub fog_color: [f32; 3],
    /// `$refracttint`（缺省 `[1 1 1]`）。
    pub refract_tint: [f32; 3],
    /// `$reflecttint`（缺省 `[1 1 1]`）。
    pub reflect_tint: [f32; 3],
    /// `$refractamount`（缺省 `0`）。
    pub refract_amount: f32,
    /// `$reflectamount`（缺省 `0.8`）。
    pub reflect_amount: f32,
    /// `$abovewater`（缺省 `1`；`_beneath` 系列是 `0`）。
    pub above_water: bool,
    /// `$fogstart` / `$fogend`（水下雾距离，仅 `$abovewater 0` 时 Source 才用）。
    pub fog_start: f32,
    pub fog_end: f32,
    /// `$scroll1` / `$scroll2` 的前两维：DU/DV 两层涟漪的 UV 滚动速率（UV/秒）。
    ///
    /// 来源是 VMT 里的显式声明（`surf_boreas` 的 `water01.vmt`：`$scroll1 "[.01 .01 .05]"`、
    /// `$scroll2 "[-.025 .025 .075]"`，第三维是帧动画速率，本工程不用）。
    pub scroll1: [f32; 2],
    pub scroll2: [f32; 2],
    /// `$scale`：水面的贴图缩放（`surf_boreas` 的 `water01.vmt` / `dev_water2.vmt` 都写 `[1 1]`）。
    /// Source 用它缩放水面 UV（DU/DV 的平铺密度），渲染端乘在平铺密度上。
    pub scale: [f32; 2],
    /// `$waterdepth`：该水面 patch 的水深（世界单位）。VBSP 给每块水生成
    /// `maps/<map>/<mat>_<x>_<y>_<z>_depth_<n>.vmt`，`n` 就是这个值（`surf_666` 的
    /// `dev_water2_depth_192`、`surf_boreas` 的 `water01_..._depth_453`）。
    ///
    /// 渲染端拿它当源里 `_rt_WaterRefraction.a`（归一化水层深度）的替代：
    /// 有它就能做 `saturate((depth-0.05)*20)` 的浅水/深水门控与 `$fogcolor` 混合，
    /// 不必去反投影深度缓冲（`DepthTexture` 在 RT 中读出来是远平面）。
    pub water_depth: Option<f32>,
    /// `$bumpmap`：失真图路径（`dev/water_dudv`）。渲染端据此**选用哪张失真图**；
    /// 声明了本工程没内嵌的图时会告警并回退。
    pub bumpmap: Option<String>,
    /// `$normalmap`：水面法线图路径（`dev/water_normal`）。仅记录（本工程暂不用它做光照）。
    pub normalmap: Option<String>,
    /// `$bumptransform` 里的 `scale`（两维）与 `rotate`（角度，度）：作用在主采样 UV 上。
    /// 形如 `center .5 .5 scale 1 1 rotate 0`；`surf_boreas` 的写法是 `texturescrollrate`（解析不出 ⇒ 用缺省）。
    pub bump_scale: [f32; 2],
    pub bump_rotate: f32,
}

impl Default for WaterParams {
    /// 缺省 = `water.cpp` 的 `SHADER_PARAM` 缺省值 + 上游口径的**泛白**水色。
    ///
    /// `$fogcolor` 是唯一必须由材质声明的键（Source 缺它时打警告并塞 `(1,0,0)` 红色占位），
    /// 这里用 [`WATER_COLOR`] 归一化后的**泛白**（见该常量的说明）。`$refractamount` 缺省 `0`
    /// 会让折射完全不扰动，而本工程没有真实折射缓冲、涟漪是程序化的，故缺省取
    /// [`WATER_DEFAULT_REFRACT_AMOUNT`]。`$scroll1/$scroll2` 用 Valve 水材质里最常见的取值。
    fn default() -> Self {
        Self {
            fog_color: [
                WATER_COLOR[0] as f32 / 255.0,
                WATER_COLOR[1] as f32 / 255.0,
                WATER_COLOR[2] as f32 / 255.0,
            ],
            refract_tint: [1.0, 1.0, 1.0],
            reflect_tint: [1.0, 1.0, 1.0],
            refract_amount: WATER_DEFAULT_REFRACT_AMOUNT,
            reflect_amount: 0.8,
            above_water: true,
            fog_start: 0.0,
            fog_end: 0.0,
            scroll1: [0.01, 0.01],
            scroll2: [-0.025, 0.025],
            scale: [1.0, 1.0],
            water_depth: None,
            bumpmap: None,
            normalmap: None,
            bump_scale: [1.0, 1.0],
            bump_rotate: 0.0,
        }
    }
}

/// 缺 VMT 的水面用的折射扰动幅度（Source 的 `$refractamount` 缺省是 0 = 不扰动）。
pub(crate) const WATER_DEFAULT_REFRACT_AMOUNT: f32 = 0.6;

/// Source `Refract` 材质参数（瀑布 / 河流 / 折射玻璃）。
#[derive(Debug, Clone)]
pub struct RefractParams {
    pub refract_amount: f32,
    pub refract_tint: [f32; 3],
    pub blur_amount: f32,
    pub scale: [f32; 2],
    pub scroll: [f32; 2],
    pub envmap_tint: Option<[f32; 3]>,
}

impl Default for RefractParams {
    fn default() -> Self {
        Self {
            refract_amount: 0.08,
            refract_tint: [1.0, 1.0, 1.0],
            blur_amount: 0.0,
            scale: [1.0, 1.0],
            scroll: [0.0, 0.0],
            envmap_tint: None,
        }
    }
}

/// Source `$detail` 微细节纹理参数。
#[derive(Debug, Clone, Copy)]
pub struct DetailParams {
    pub scale: f32,
    pub blend_factor: f32,
    pub blend_mode: u8,
}

impl Default for DetailParams {
    fn default() -> Self {
        Self {
            scale: 4.0,
            blend_factor: 1.0,
            blend_mode: 0,
        }
    }
}

/// 单个材质的解析结果。
///
/// 由 `load_material_bsp` 的三条返回路径产出：解析成功、`vmt_parser` 不认该着色器、
/// 以及 VMT 没有 `$basetexture`。前一条填满全部字段，后两条只填
/// `name` / `path` / `color` / `wireframe`，其余取 `Default`。
/// Source Engine `$basetexturetransform` 仿射参数。
///
/// 变换顺序严格按 Valve `materialsystem/cmaterialvar.cpp`：
/// `uv' = T(center + translate) * R(rotate_deg) * S(scale) * T(-center) * uv`
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UvTransform {
    pub center: [f32; 2],
    pub scale: [f32; 2],
    pub rotate: f32,
    pub translate: [f32; 2],
}

impl Default for UvTransform {
    fn default() -> Self {
        Self {
            center: [0.5, 0.5],
            scale: [1.0, 1.0],
            rotate: 0.0,
            translate: [0.0, 0.0],
        }
    }
}

impl UvTransform {
    pub fn is_identity(&self) -> bool {
        (self.scale[0] - 1.0).abs() < 1e-6
            && (self.scale[1] - 1.0).abs() < 1e-6
            && self.rotate.abs() < 1e-6
            && self.translate[0].abs() < 1e-6
            && self.translate[1].abs() < 1e-6
    }

    pub fn apply(&self, uv: [f32; 2]) -> [f32; 2] {
        let x0 = (uv[0] - self.center[0]) * self.scale[0];
        let y0 = (uv[1] - self.center[1]) * self.scale[1];
        let (s, c) = self.rotate.to_radians().sin_cos();
        let x1 = c * x0 - s * y0;
        let y1 = s * x0 + c * y0;
        [
            x1 + self.center[0] + self.translate[0],
            y1 + self.center[1] + self.translate[1],
        ]
    }
}

/// 从 VMT 原文解析指定变换键（如 `$basetexturetransform` / `$basetexturetransform2`）。
fn parse_texture_transform_key(vdf: &str, target_key: &str) -> Option<UvTransform> {
    for raw in vdf.split(['\n', '\r']) {
        let line = match raw.find("//") {
            Some(i) => &raw[..i],
            None => raw,
        }
        .trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(first) = parts.next() else { continue };
        let key = first.trim_matches('"');
        if !key.eq_ignore_ascii_case(target_key) {
            continue;
        }
        let rest = line.get(first.len()..).unwrap_or("").trim();
        let val = if let Some(s) = rest.strip_prefix('"') {
            match s.find('"') {
                Some(end) => &s[..end],
                None => s.trim_matches('"'),
            }
        } else {
            rest
        };
        let toks: Vec<&str> = val.split_whitespace().collect();
        let mut out = UvTransform::default();
        let mut i = 0;
        while i < toks.len() {
            if toks[i].eq_ignore_ascii_case("center") && i + 2 < toks.len() {
                if let (Ok(cx), Ok(cy)) = (toks[i + 1].parse::<f32>(), toks[i + 2].parse::<f32>()) {
                    if cx.is_finite() && cy.is_finite() {
                        out.center = [cx, cy];
                    }
                }
                i += 3;
            } else if toks[i].eq_ignore_ascii_case("scale") && i + 2 < toks.len() {
                if let (Ok(sx), Ok(sy)) = (toks[i + 1].parse::<f32>(), toks[i + 2].parse::<f32>()) {
                    if sx.is_finite() && sy.is_finite() {
                        out.scale = [sx, sy];
                    }
                }
                i += 3;
            } else if toks[i].eq_ignore_ascii_case("rotate") && i + 1 < toks.len() {
                if let Ok(deg) = toks[i + 1].parse::<f32>() {
                    if deg.is_finite() {
                        out.rotate = deg;
                    }
                }
                i += 2;
            } else if toks[i].eq_ignore_ascii_case("translate") && i + 2 < toks.len() {
                if let (Ok(tx), Ok(ty)) = (toks[i + 1].parse::<f32>(), toks[i + 2].parse::<f32>()) {
                    if tx.is_finite() && ty.is_finite() {
                        out.translate = [tx, ty];
                    }
                }
                i += 3;
            } else {
                i += 1;
            }
        }
        return if out.is_identity() { None } else { Some(out) };
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SineAlphaParams {
    /// Source `sineperiod`（秒）。
    pub period: f32,
    /// Source `phase`（一个周期的比例，0 = 从上升沿中点开始）。
    pub phase: f32,
    pub min: f32,
    pub max: f32,
}

pub struct MaterialData {
    /// 材质名（世界面取自 texinfo 的材质名，经 `push_or_get_material_bsp` 转小写）。
    /// 也是 glTF `Material::name`。
    pub name: String,
    /// 命中的 VMT 在 pakfile 内的路径（`materials/….vmt`）；回退路径填空串。
    ///
    /// 字段带 `#[allow(dead_code)]`，且 crate 内没有读取点
    /// ⇒ 当前不参与 glTF 输出。
    #[allow(dead_code)]
    pub path: String,
    /// RGBA 基色，每通道 0–255（`push_material` 逐通道除以 255 得 glTF `base_color_factor`）。
    /// `Default` 为 `[255, 255, 255, 255]`。
    pub color: [u8; 4],
    /// 解码后的贴图；`None` 表示该材质没有可用贴图
    /// （VTF 不在 pakfile 内，且回退表也没命中）。
    pub texture: Option<TextureData>,
    /// alpha 测试参考值（[0,1] 的阈值语义）；`None` 表示 VMT 未声明。
    /// `gltf_builder::push_material` 用它填 glTF `alphaCutoff`。
    pub alpha_test: Option<f32>,
    /// 半透明：`vmt_parser` 的 `translucent()` 为真，或 `surfprop` 为 `glass`。
    /// glTF 侧映射到 `AlphaMode::Blend`。
    pub translucent: bool,
    /// 不做背面剔除（`vmt_parser` 的 `no_cull()`）→ glTF `double_sided`。
    pub no_cull: bool,
    /// VMT 原文里的 `$additive 1`（`vmt_parser 0.2.1` 不解析这个键，只能自己扫文本）。
    /// Source 里是加色混合（`dst = dst + src`），典型用例：`project_tendies/tendies_endsmoke`
    /// 的烟幕面 —— 按普通 alpha 混合会画成「一堵白墙」。`push_material` 写进
    /// `extras.vbsp_additive`，渲染端据此置 `THREE.AdditiveBlending`。
    pub additive: bool,
    /// VMT 原文里的 `$vertexalpha 1`（用于区分需要压低透明度的多叠层烟幕 vs 普通全亮 `$additive 1`）。
    pub vertexalpha: bool,
    /// Source `WindowImposter` 假天空盒：`Some((face_size, png_strip_bytes))`，
    /// 渲染端按视线方向 `normalize(worldPos - cameraPos)` 采样该 6 面 cubemap。
    pub window_imposter: Option<(u32, Vec<u8>)>,
    /// `TextureScroll` proxy 的滚动速率（UV 周期/秒，`[u, v]`）。
    ///
    /// Source 语义（`game/client/texturescrollmaterialproxy.cpp`）：
    /// `sOffset = curtime * cos(angle°) * rate`、`tOffset = curtime * sin(angle°) * rate`，
    /// `rate` 的单位是**每秒 UV 周期数**（0.25 ⇒ 4 秒滚完一张），`angle` 缺省 0° ⇒ 只滚 +U。
    /// `vmt_parser 0.2.1` 不解析 Proxies，只能扫原文。典型用例 `project_tendies/tendies_endsmoke`。
    pub texture_scroll: Option<[f32; 2]>,
    /// Source `Sine` proxy 写 `$alpha`：周期/相位/最小/最大值。
    pub sine_alpha: Option<SineAlphaParams>,
    /// `$basetexture` 的 UV 变换；恒等时归 `None`。
    /// 导出阶段直接烘焙进 BSP 顶点 `TEXCOORD_0`（保留完整 `center/scale/rotate/translate` 仿射序）。
    pub transform: Option<UvTransform>,
    /// `$basetexturetransform2` 的 UV 变换（`WorldVertexTransition` 第二层贴图）；恒等时归 `None`。
    pub transform2: Option<UvTransform>,
    /// `AnimatedTexture` proxy 多帧动画元数据 `(frames, fps)`；仅实际解码出多帧 filmstrip 时写入。
    pub animated_texture: Option<(u32, f32)>,
    /// `$envmap` 的反射色（`$envmaptint`，缺省 `[1,1,1]`）；`None` 表示 VMT 没写 `$envmap`。
    /// `push_material` 把它写进 glTF `extras.vbsp_envmap`（**与模型通路同键名**），
    /// 渲染端据此给材质挂环境反射 —— 这是冰/玻璃「晶莹」感的来源，alpha 只负责能看见后面。
    pub envmap_tint: Option<[f32; 3]>,
    /// Source `Water` 材质的参数（`$fogcolor` / 两个 tint / 两个 amount / `$abovewater` …）；
    /// `None` = 不是水面。`push_material` 把它写进 extras `vbsp_water`，渲染端据此建
    /// 折射 + 菲涅尔反射的水面材质（口径见 [`WaterParams`]）。
    pub water: Option<WaterParams>,
    /// 着色器名为 `Wireframe`（大小写不敏感）时为真 → glTF `extras.vbsp_wireframe`。
    ///
    /// 只在 `vmt_parser::from_str` 失败的分支里赋值：这类 VMT 走不到 `vmt_parser`
    /// 的材质枚举，需要按原始文本的着色器名区分处理，否则会被当成普通不透明材质。
    /// 渲染端据 `extras.vbsp_wireframe` 置 `material.wireframe`
    /// （`src/renderer-shared/shader/lightmap-shader.ts` 的 `copyMaterialRenderState`）。
    pub wireframe: bool,
    /// `UnlitGeneric` / `UnlitTwoTexture` / `WindowImposter`：不吃烘焙 lightmap，走全亮。
    pub unlit: bool,
    pub texture_absent: bool,
    pub basetexture2: Option<TextureData>,
    pub blend_modulate: Option<TextureData>,
    pub blend_modulate_is_base: bool,
    pub seamless_scale: Option<f32>,
    pub ssbump: bool,
    pub refract: Option<RefractParams>,
    pub refract_normal: Option<TextureData>,
    pub bumpmap: Option<TextureData>,
    pub detail: Option<DetailParams>,
    pub detail_texture: Option<TextureData>,
    /// 1 = `$basealphaenvmapmask`, 2 = `$normalmapalphaenvmapmask`
    pub envmap_mask: Option<u8>,
    /// VMT `$selfillum 1` 标记。
    pub selfillum: bool,
    /// VMT `$selfillumtint`（0..1）。
    pub selfillum_tint: Option<[f32; 3]>,
    /// VMT `$selfillummask` 贴图路径。
    pub selfillum_mask: Option<String>,
    /// 缺失主贴图时对应的归一 `$basetexture` / `$emissiveblendbasetexture` 键（供缺失清单与回退表对齐）。
    pub missing_texture_key: Option<String>,
}

impl Default for MaterialData {
    /// 全默认：纯白不透明、无贴图、不透明、不剔背面、无 UV 变换、非线框。
    fn default() -> Self {
        MaterialData {
            name: String::new(),
            path: String::new(),
            color: [255, 255, 255, 255],
            texture: None,
            alpha_test: None,
            translucent: false,
            no_cull: false,
            additive: false,
            vertexalpha: false,
            window_imposter: None,
            texture_scroll: None,
            sine_alpha: None,
            transform: None,
            transform2: None,
            animated_texture: None,
            wireframe: false,
            unlit: false,
            texture_absent: false,
            basetexture2: None,
            blend_modulate: None,
            blend_modulate_is_base: false,
            seamless_scale: None,
            ssbump: false,
            envmap_tint: None,
            water: None,
            refract: None,
            refract_normal: None,
            bumpmap: None,
            detail: None,
            detail_texture: None,
            envmap_mask: None,
            selfillum: false,
            selfillum_tint: None,
            selfillum_mask: None,
            missing_texture_key: None,
        }
    }
}

/// 贴图载荷：优先直通 VTF 原生 DXT1/DXT3/DXT5 块数据，回退/缩放路径使用解码图像或预编码字节。
pub enum TexturePayload {
    Image(DynamicImage),
    Dxt(crate::texture_utils::dxt::DxtTexture),
    Encoded {
        mime: &'static str,
        bytes: Vec<u8>,
        has_alpha_holes: bool,
    },
}

/// 一张已加载的贴图：名字 + 载荷。
pub struct TextureData {
    /// 贴图名（取自被加载的 `$basetexture` 路径或材质名）。
    /// glTF 侧同时用作 `Texture::name`、`Image::name` 与**去重键**
    /// （`gltf_builder::get_texture_index` 按名比对）。
    pub name: String,
    /// 原始 DXT 压缩载荷或解码后的图像。
    pub payload: TexturePayload,
    /// 原始 VTF `flags`（保留 CLAMPS/CLAMPT/POINTSAMPLE 供 glTF sampler 映射）。
    pub vtf_flags: u32,
}

impl TextureData {
    pub fn from_image(name: String, image: DynamicImage) -> Self {
        Self {
            name,
            payload: TexturePayload::Image(image),
            vtf_flags: 0,
        }
    }

    pub fn from_dxt(name: String, dxt: crate::texture_utils::dxt::DxtTexture) -> Self {
        Self {
            name,
            payload: TexturePayload::Dxt(dxt),
            vtf_flags: 0,
        }
    }

    pub fn from_encoded(
        name: String,
        mime: &'static str,
        bytes: Vec<u8>,
        has_alpha_holes: bool,
    ) -> Self {
        Self {
            name,
            payload: TexturePayload::Encoded {
                mime,
                bytes,
                has_alpha_holes,
            },
            vtf_flags: 0,
        }
    }

    pub fn has_alpha_holes(&self) -> bool {
        match &self.payload {
            TexturePayload::Image(img) => crate::bsp_to_gltf_core::gltf_builder::texture_has_alpha_holes(img),
            TexturePayload::Dxt(dxt) => dxt.has_alpha_holes(),
            TexturePayload::Encoded { has_alpha_holes, .. } => *has_alpha_holes,
        }
    }

    pub fn to_mosaic_code(&self) -> String {
        match &self.payload {
            TexturePayload::Image(img) => crate::mosaic::encode::img_to_code_dyn(img, &self.name),
            TexturePayload::Dxt(dxt) => {
                if let Some(mip_img) = dxt.decode_mip_for_mosaic() {
                    crate::mosaic::encode::img_to_code_dyn(&mip_img, &self.name)
                } else {
                    String::new()
                }
            }
            TexturePayload::Encoded { .. } => String::new(),
        }
    }
}



/// 材质名收集器：导出期把尝试加载过的材质名登记下来，
/// 最终成为 `ExportResult::textures`。
pub struct TextureCollector {
    /// 已登记的小写材质名，去重且保持首次出现顺序。
    pub textures: Vec<String>,
    /// 导出期逐张产出的 mosaic 字节码：`(纹理名小写, 码)`。只对**加载成功且带图**的材质登记
    /// （见 `gltf_builder::push_or_get_material_bsp`），最终成为 `ExportResult::mosaic`。
    ///
    /// 不去重：同一张贴图被多个材质引用时会各登记一次，`collect` 进 HashMap 时后者覆盖前者、
    /// 值相同，与 `mosaic/manifest.rs` 的 `build_mosaic_manifest` 行为一致。
    pub mosaic: Vec<(String, String)>,
    /// `mosaic` 的**已见贴图名**（小写）：mosaic 只与贴图有关，而本收集器是按**材质**逐条走的，
    /// 同一张贴图会被多个材质引用。少了这层去重就会按材质重复计算同一张贴图；材质数远多于贴图数，
    /// 回归代价明显。
    pub mosaic_seen: std::collections::HashSet<String>,
}

impl TextureCollector {
    /// 建一个空收集器（本类型没有 `Default` 实现）。
    pub fn new() -> Self {
        TextureCollector {
            textures: Vec::new(),
            mosaic: Vec::new(),
            mosaic_seen: std::collections::HashSet::new(),
        }
    }

    /// 登记一个材质名：已存在则不动，否则追加到末尾（线性查重）。
    ///
    /// 调用点在加载**之前**（两条 `load_material_fallback*` 的第一条语句），
    /// 因此这里也会记录加载失败的材质名。
    pub fn add_texture(&mut self, texture: String) {
        if !self.textures.contains(&texture) {
            self.textures.push(texture);
        }
    }
}

/// 缺失纹理回退表的**键**归一化：`materials/<路径小写>`（反斜杠归一为 `/`）。
///
/// 变换顺序：`\` → `/` → 去首尾 `/` → 去 `materials/` 前缀（**大小写敏感**，
/// 前缀不是全小写时不剥）→ 拼 `materials/` 加全小写路径。
/// 因此 `materials/foo` 与 `foo` 都得到 `materials/foo`（幂等），
/// 而 `MATERIALS/foo` 会得到 `materials/materials/foo`。
///
/// 调用点一律把**贴图路径**（`$basetexture`）排在候选列表前面、材质名排在后面
/// （见 `load_material_bsp` 与 `src/wasm-core/render_bundle.rs` 的 `resolve_pakfile_materials`），
/// 因为回退表按源资源路径索引，而材质名与 `$basetexture` 可以不同名。
/// 本函数不校验路径是否存在，也不读盘。
pub fn fallback_key(path: &str) -> String {
    let p = path.replace('\\', "/");
    let p = p.trim_matches('/');
    let p = p.strip_prefix("materials/").unwrap_or(p);
    format!("materials/{}", p.to_ascii_lowercase())
}

/// 按候选路径**依次**查缺失纹理回退表 → 低清 PNG 字节（`scale` = mosaic 放大倍数）。
///
/// 空串候选直接跳过。命中且解码成功就返回该 PNG 字节；命中但
/// `mosaic::decode::code_to_img` 报错时继续试下一个候选；
/// 全部未命中时再按**基名**兜一层，仍无返回 `None`（调用方保持原回退行为）。
/// 返回的是 PNG 字节，不是已解码的图像，也不写盘。
///
/// **基名兜底层**：材质名与表里的键常常不同名 —— 模型材质名是裸基名（`metalfence007a`），
/// 世界面 texinfo 给的是短路径（`METAL/METALGRATE013A2`），而表按源资源路径索引
/// （`materials/metal/metalgrate013a2`）。MDL 的 `$cdmaterials` 只管得住一部分，精确键全落空
/// 时就把候选的**基名**拿去表里找**唯一**同名键。做成运行时索引而不是往表里灌别名：
/// 灌别名会显著增大纹理包体积，这里则是零体积代价。
/// 基名在表内**不唯一就不兜**——宁可只用精确键，也不赌一张错的贴图。
///
/// 成本：精确键是 O(候选数)；基名索引由调用方用 [`FallbackStemIndex::build`] 建一次复用
/// （`ConvertOptions::fallback_texture_png` 用 `OnceLock` 缓存，`render_bundle` 按调用建一份），
/// 单次兜底是 O(候选数) 哈希查找。不要在热路径里重建索引。
/// 回退贴图查表结果：可能是预编码的 AVIF/WebP/PNG 字节，或由旧版 `#mosaic v4` 解出的 PNG。
pub struct FallbackImage {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
    pub has_alpha_holes: bool,
}

fn decode_b64url(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut nb = 0u32;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a') as u32 + 26,
            b'0'..=b'9' => (b - b'0') as u32 + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => continue,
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

fn decode_fallback_entry<'a>(
    fallback: &'a std::collections::HashMap<String, String>,
    mut val: &'a str,
    scale: u32,
) -> Option<FallbackImage> {
    for _ in 0..4 {
        let Some(target) = val.strip_prefix("#ref ") else {
            break;
        };
        val = fallback.get(target)?;
    }
    if let Some(rest) = val.strip_prefix("#img v1 ") {
        let mut parts = rest.splitn(3, ' ');
        let mime = match parts.next()? {
            "a" => "image/avif",
            "w" => "image/webp",
            "p" => "image/png",
            _ => return None,
        };
        let has_alpha_holes = match parts.next()? {
            "1" => true,
            "0" => false,
            _ => return None,
        };
        let bytes = decode_b64url(parts.next()?)?;
        return Some(FallbackImage {
            mime,
            bytes,
            has_alpha_holes,
        });
    }
    let png = crate::mosaic::decode::code_to_img(val, scale).ok()?;
    Some(FallbackImage {
        mime: "image/png",
        bytes: png,
        has_alpha_holes: false,
    })
}

/// 按与 `fallback_texture_png` 相同的键顺序与基名兜底规则查回退表，返回 [`FallbackImage`]。
pub fn fallback_texture(
    fallback: &std::collections::HashMap<String, String>,
    stems: &FallbackStemIndex,
    paths: &[&str],
    scale: u32,
) -> Option<FallbackImage> {
    for p in paths {
        if p.is_empty() {
            continue;
        }
        if let Some(code) = fallback.get(&fallback_key(p)) {
            if let Some(img) = decode_fallback_entry(fallback, code, scale) {
                return Some(img);
            }
        }
    }
    if fallback.is_empty() {
        return None;
    }
    for p in paths {
        if p.is_empty() {
            continue;
        }
        let key = fallback_key(p);
        let stem = key.rsplit('/').next().unwrap_or(key.as_str());
        if let Some(code) = stems.key_for_stem(stem).and_then(|k| fallback.get(k)) {
            if let Some(img) = decode_fallback_entry(fallback, code, scale) {
                return Some(img);
            }
        }
    }
    None
}

pub fn fallback_texture_png(
    fallback: &std::collections::HashMap<String, String>,
    stems: &FallbackStemIndex,
    paths: &[&str],
    scale: u32,
) -> Option<Vec<u8>> {
    fallback_texture(fallback, stems, paths, scale).map(|fb| fb.bytes)
}

/// 缺失纹理回退表的**基名索引**：`基名 → 回退表键`；同一基名对应多条键时记 `None`（歧义，
/// 不兜底）。
///
/// 为什么单独抽出来：回退表通常约 1 万键，而 `fallback_texture_png` 每张材质至多调两次；
/// 若每次基名兜底都重建索引开销显著。本结构由调用方建一次、多次复用。
///
/// 值存**回退表键**而不是 code：code 是上 MB 的 mosaic 字节码，复制一份浪费；查找时再用
/// 键从原表取 code。
#[derive(Debug, Clone, Default)]
pub struct FallbackStemIndex {
    stems: std::collections::HashMap<String, Option<String>>,
}

impl FallbackStemIndex {
    /// 扫一遍回退表建索引；空表得到空索引（`fallback_texture_png` 仍按空表早退）。
    pub fn build(fallback: &std::collections::HashMap<String, String>) -> Self {
        let mut stems = std::collections::HashMap::with_capacity(fallback.len());
        for key in fallback.keys() {
            let stem = key.rsplit('/').next().unwrap_or(key.as_str());
            if let Some(slot) = stems.get_mut(stem) {
                *slot = None;
            } else {
                stems.insert(stem.to_string(), Some(key.clone()));
            }
        }
        Self { stems }
    }

    /// 基名唯一时给出回退表键；歧义/未命中返回 `None`。
    fn key_for_stem(&self, stem: &str) -> Option<&str> {
        self.stems.get(stem).and_then(|slot| slot.as_deref())
    }
}

/// 取 VMT 的着色器名：跳过前导空白与 `//` 注释后读取首个 token（兼容带引号与无引号写法）。
///
/// 返回 `None` 的情形：空串，或以 `$` / `%` 开头（键名/编译标记而非着色器名）。
pub(crate) fn parse_shader_name(vdf: &str) -> Option<String> {
    let mut rest = vdf.trim_start();
    loop {
        if rest.starts_with("//") {
            match rest.find('\n') {
                Some(i) => rest = rest[i + 1..].trim_start(),
                None => return None,
            }
        } else {
            break;
        }
    }
    let token = if let Some(after_q) = rest.strip_prefix('"') {
        let end = after_q.find('"')?;
        after_q[..end].trim()
    } else {
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '{' || c == '}' || c == '"')
            .unwrap_or(rest.len());
        rest[..end].trim()
    };
    if token.is_empty() || token.starts_with('$') || token.starts_with('%') {
        return None;
    }
    Some(token.to_string())
}

/// 着色器名是否属于折射族（`Refract` / `Refract_DX90` 等）。
fn shader_is_refract(shader: Option<&str>) -> bool {
    shader
        .map(|s| s.to_ascii_lowercase().starts_with("refract"))
        .unwrap_or(false)
}

/// 着色器名或 `%compilewater` 标记是否表明这是水面材质。
fn shader_is_water(shader: Option<&str>, vdf_lower: &str) -> bool {
    shader
        .map(|s| s.to_ascii_lowercase().starts_with("water"))
        .unwrap_or(false)
        || vdf_lower.contains("%compilewater")
}

/// 解析显式 `$alpha`：优先读原文 `"$alpha"`（保留 `0.0`），其次读 `vmt_parser` 解析值（`< 1.0`）。
fn parse_explicit_alpha(vdf: &str, lower: &str, vmt_alpha: Option<f32>) -> Option<f32> {
    if let Some(a) = parse_dollar_f32(vdf, lower, "\"$alpha\"") {
        if a.is_finite() {
            return Some(a.clamp(0.0, 1.0));
        }
    }
    vmt_alpha.filter(|&a| a.is_finite() && a >= 0.0 && a < 1.0)
}

/// 解析 `$emissiveblendenabled` 材质的 `$emissiveblendbasetexture` 与色调（RGB 0–255）。
fn parse_emissive_blend(vdf: &str) -> Option<(String, [u8; 3])> {
    if !parse_dollar_flag(vdf, "$emissiveblendenabled") {
        return None;
    }
    let lower = vdf.to_ascii_lowercase();
    let raw_tex = parse_dollar_value(vdf, &lower, "\"$emissiveblendbasetexture\"")?;
    let tex = raw_tex.replace('\\', "/").trim_matches('/').to_string();
    if tex.is_empty() {
        return None;
    }
    let tint = parse_emissive_tint_f32(vdf, &lower).unwrap_or([1.0, 1.0, 1.0]);
    let strength = parse_dollar_f32(vdf, &lower, "\"$emissiveblendstrength\"")
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(1.0);
    let ch = |v: f32| ((v * strength).clamp(0.0, 1.0) * 255.0).round() as u8;
    Some((tex, [ch(tint[0]), ch(tint[1]), ch(tint[2])]))
}

/// 解析 `$emissiveblendtint`：`[f f f]` 恒按浮点解析（允许 >1 HDR 值），`{R G B}` 按 0–255 除以 255。
fn parse_emissive_tint_f32(vdf: &str, lower: &str) -> Option<[f32; 3]> {
    let after = find_dollar_key_end(lower, "\"$emissiveblendtint\"")?;
    let rest = vdf[after..].trim_start();
    let rest = rest.strip_prefix('"').unwrap_or(rest).trim_start();
    let (is_brace, close_ch, body) = if let Some(r) = rest.strip_prefix('{') {
        (true, '}', r)
    } else if let Some(r) = rest.strip_prefix('[') {
        (false, ']', r)
    } else {
        return None;
    };
    let end = body.find(close_ch)?;
    let nums: Vec<f32> = body[..end]
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .filter(|v| v.is_finite())
        .collect();
    if nums.len() < 3 {
        return None;
    }
    let scale = if is_brace { 1.0 / 255.0 } else { 1.0 };
    Some([
        (nums[0] * scale).max(0.0),
        (nums[1] * scale).max(0.0),
        (nums[2] * scale).max(0.0),
    ])
}

/// 从未被 `vmt_parser` 识别的 VMT 文本里取 `$color`（形如 `"$color" "{ 73 73 73 }"`）。
///
/// 用途：解析失败时 `MaterialData::default()` 的基色是**纯白** `[255,255,255,255]`，
/// 而 `$color` 是作者明确声明的基色，按它上色比纯白更接近作者的声明。
///
/// 扫描方式（只做扁平扫描）：在**小写副本**里定位第一处 `"$color"`，再按同一字节偏移
/// 切原文（ASCII 小写化不改变字节长度），取其后**第一对花括号**内空白或逗号分隔的
/// 数值，只收能解析成 `f32` 的那些。少于 3 个数返回 `None`；每个通道 clamp 到
/// 0–255 后四舍五入，alpha 恒为 255。
/// 不处理嵌套块，也不解析 `$color` 以外的基色写法。
/// 在 VMT 小写文本里查找 `$key`（同时兼容带引号 `"$key"` 与无引号 `$key`），
/// 返回键名末尾（紧接其后的字节下标），严格检查词边界避免 `$basetexture` 误命中 `$basetexture2`。
fn find_dollar_key_end(lower: &str, key: &str) -> Option<usize> {
    let bare = key.trim().trim_matches('"');
    if bare.is_empty() {
        return None;
    }
    let bytes = lower.as_bytes();
    let mut offset = 0usize;
    while let Some(rel) = lower[offset..].find(bare) {
        let start = offset + rel;
        let end = start + bare.len();
        let quoted_left = start > 0 && bytes[start - 1] == b'"';
        let quoted_right = end < bytes.len() && bytes[end] == b'"';
        if quoted_left && quoted_right {
            let before_ok = start < 2
                || matches!(bytes[start - 2], b' ' | b'\t' | b'\r' | b'\n' | b'{' | b'}');
            let after_ok = end + 1 >= bytes.len()
                || matches!(bytes[end + 1], b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'{' | b'}');
            if before_ok && after_ok {
                return Some(end + 1);
            }
        } else if !quoted_left && !quoted_right {
            let before_ok = start == 0
                || matches!(bytes[start - 1], b' ' | b'\t' | b'\r' | b'\n' | b'{' | b'}');
            let after_ok = end >= bytes.len()
                || matches!(bytes[end], b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'{' | b'}');
            if before_ok && after_ok {
                return Some(end);
            }
        }
        offset = end;
    }
    None
}

/// 解析 VMT 中 `$key` 对应的 RGB 颜色值（同时兼容 `[f f f]` 0..1 与 `{R G B}` 0..255）。
fn parse_dollar_rgb_f32(vdf: &str, key: &str) -> Option<[f32; 3]> {
    let lower = vdf.to_ascii_lowercase();
    let after = find_dollar_key_end(&lower, key)?;
    let rest = vdf[after..].trim_start();
    // 跳过可选外层双引号
    let rest = rest.strip_prefix('"').unwrap_or(rest).trim_start();
    let (is_brace, close_ch) = if let Some(r) = rest.strip_prefix('{') {
        (true, ('}', r))
    } else if let Some(r) = rest.strip_prefix('[') {
        (false, (']', r))
    } else {
        return None;
    };
    let end = close_ch.1.find(close_ch.0)?;
    let nums: Vec<f32> = close_ch.1[..end]
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .filter(|v| v.is_finite())
        .collect();
    if nums.len() < 3 {
        return None;
    }
    let scale = if is_brace || nums[0] > 1.0 || nums[1] > 1.0 || nums[2] > 1.0 {
        1.0 / 255.0
    } else {
        1.0
    };
    Some([
        (nums[0] * scale).clamp(0.0, 4.0),
        (nums[1] * scale).clamp(0.0, 4.0),
        (nums[2] * scale).clamp(0.0, 4.0),
    ])
}

/// 合并 `$color` 与 `$color2` 的乘色结果（0–255）；两者皆无或结果为纯白时返回 `None`。
fn parse_vmt_color_tint(vdf: &str) -> Option<[u8; 3]> {
    let c1 = parse_dollar_rgb_f32(vdf, "\"$color\"");
    let c2 = parse_dollar_rgb_f32(vdf, "\"$color2\"");
    if c1.is_none() && c2.is_none() {
        return None;
    }
    let a = c1.unwrap_or([1.0, 1.0, 1.0]);
    let b = c2.unwrap_or([1.0, 1.0, 1.0]);
    let r = (a[0] * b[0] * 255.0).clamp(0.0, 255.0).round() as u8;
    let g = (a[1] * b[1] * 255.0).clamp(0.0, 255.0).round() as u8;
    let bl = (a[2] * b[2] * 255.0).clamp(0.0, 255.0).round() as u8;
    if r == 255 && g == 255 && bl == 255 {
        None
    } else {
        Some([r, g, bl])
    }
}

fn parse_dollar_color(vdf: &str) -> Option<[u8; 4]> {
    let lower = vdf.to_ascii_lowercase();
    let after = find_dollar_key_end(&lower, "\"$color\"")?;
    let rest = &vdf[after..];
    let open = rest.find('{')?;
    let close = rest[open..].find('}')? + open;
    let nums: Vec<f32> = rest[open + 1..close]
        .split(|c: char| c.is_whitespace() || c == ',')
        .map(|s| s.trim_matches('"'))
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .collect();
    if nums.len() < 3 {
        return None;
    }
    let ch = |v: f32| v.clamp(0.0, 255.0).round() as u8;
    Some([ch(nums[0]), ch(nums[1]), ch(nums[2]), 255])
}

/// 取 VMT 文本里某个 `$key` 之后**第一对引号内的值**（返回原文切片，大小写保留）。
///
/// 理由：`vmt_parser 0.2.1` 的 `material/mod.rs` **没有 envmap 相关 API**（grep 零命中），
/// 而 `$envmap` 是冰/玻璃/水视觉上唯一的高光来源 ⇒ 只能自己扫文本，与
/// [`parse_dollar_color`] 同一套手法：在**小写副本**里定位键，再按同一字节偏移切原文
/// （`to_ascii_lowercase()` 不改变字节长度 ⇒ 下标仍然对齐）。
///
/// 值不是「引号开头」时返回 `None`（例如键后面直接换行、或值没加引号）：宁可漏判成
/// 无反射，也不要把下一个键的键名当成值。
fn parse_dollar_value<'a>(vdf: &'a str, lower: &str, key: &str) -> Option<&'a str> {
    let after = find_dollar_key_end(lower, key)?;
    let rest = &vdf[after..];
    let t = rest.trim_start();
    if let Some(s) = t.strip_prefix('"') {
        let close = s.find('"')?;
        let out = s[..close].trim();
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    } else {
        // Source VMT 也允许无引号单 token 值（如 `$envmap env_cubemap`、`$ssbump 1`、`$detailscale 1.9`）
        let end = t
            .find(|c: char| c.is_whitespace() || c == '}' || c == '{' || c == '"')
            .unwrap_or(t.len());
        let out = t[..end].trim();
        if out.is_empty() || out.starts_with('$') || out.starts_with('%') {
            None
        } else {
            Some(out)
        }
    }
}

/// 读一个 Source 风格的开关属性（`"$additive" "1"` / `"$vertexalpha" "1"`）：
/// 值为空或 `"0"` 视为关闭，其余非空值视为开启。
///
/// 为什么单独写：`vmt_parser 0.2.1` 的 `UnlitGeneric` 不解析 `$additive` / `$vertexalpha`
/// （它只认 `$translucent` / `$nocull` / `$alpha` / `$alphatest`），而这两个键正是
/// 「烟幕/光晕」类材质与普通半透明面的区别所在。
fn parse_dollar_flag(vdf: &str, key: &str) -> bool {
    let target = key.trim().trim_matches('"').to_ascii_lowercase();
    for raw in vdf.split(['\n', '\r']) {
        let line = match raw.find("//") {
            Some(i) => &raw[..i],
            None => raw,
        }
        .trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(k) = parts.next() else { continue };
        if k.trim_matches('"').eq_ignore_ascii_case(&target) {
            let Some(v) = parts.next() else { continue };
            let v = v.trim_matches('"').trim();
            return !v.is_empty() && v != "0";
        }
    }
    false
}

/// 读 Source `TextureScroll` proxy 的滚动速率（UV 周期/秒，`[u, v]`）。
///
/// Source 语义（`game/client/texturescrollmaterialproxy.cpp` 的 `OnBind`）：
/// `sOffset = curtime * cos(angle°) * rate`、`tOffset = curtime * sin(angle°) * rate`；
/// `rate` 单位是**每秒 UV 周期数**（0.25 ⇒ 4 秒滚完一张），`angle` 缺省 0° ⇒ 只滚 +U。
/// `vmt_parser 0.2.1` 不解析 `Proxies`，只能扫 VMT 原文。
///
/// 只扫 `"TextureScroll"` 之后 512 字节，避免误吃同一份 VMT 里别的 proxy 的 rate。
pub(crate) fn parse_texture_scroll(vdf: &str) -> Option<[f32; 2]> {
    parse_texture_scroll_proxy(vdf).or_else(|| parse_sky_gradient_scroll(vdf))
}

/// Source `LinearRamp -> TextureTransform` 把 `$basetexturetransform.translate` 每帧按 `rate`
/// 增加；在 UV 层面等价于恒速滚动。`skydomegradient` 的 `skygrad.vmt` 用它推移天空渐变带。
fn parse_sky_gradient_scroll(vdf: &str) -> Option<[f32; 2]> {
    let cleaned: Vec<&str> = vdf
        .lines()
        .map(|line| match line.find("//") {
            Some(i) => &line[..i],
            None => line,
        })
        .collect();
    let lower = cleaned.join("\n").to_ascii_lowercase();
    let start = lower.find("\"linearramp\"")?;
    let block = &lower[start..(start + 1024).min(lower.len())];
    if !lower.contains("texturetransform") || !lower.contains("translatevar") {
        return None;
    }
    let rate = parse_proxy_number(block, "rate")?;
    if !rate.is_finite() || rate == 0.0 {
        return None;
    }
    Some([rate, 0.0])
}

/// 读取 `Sine` proxy 写 `$alpha` 的参数（取第一个目标为 `$alpha` 的 Sine 块）。
pub(crate) fn parse_sine_alpha(vdf: &str) -> Option<SineAlphaParams> {
    let cleaned: Vec<&str> = vdf
        .lines()
        .map(|line| match line.find("//") {
            Some(i) => &line[..i],
            None => line,
        })
        .collect();
    let lower = cleaned.join("\n").to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut from = 0usize;
    while let Some(rel) = lower[from..].find("sine") {
        let pos = from + rel;
        let prev_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric() && bytes[pos - 1] != b'_';
        let after = pos + 4;
        let next_ok = after >= bytes.len() || !bytes[after].is_ascii_alphanumeric() && bytes[after] != b'_';
        from = after;
        if !prev_ok || !next_ok {
            continue;
        }
        let block = &lower[pos..(pos + 512).min(lower.len())];
        let rest = block["sine".len()..].trim_start();
        let rest = rest.strip_prefix('"').unwrap_or(rest).trim_start();
        if !rest.starts_with('{') {
            continue;
        }
        let target = block.find("resultvar").and_then(|i| {
            let after_key = block[i + "resultvar".len()..].trim_start();
            let after_key = after_key.strip_prefix('"').unwrap_or(after_key).trim_start();
            let value = after_key.strip_prefix('"')?;
            Some(value[..value.find('"')?].trim().to_string())
        });
        if target.as_deref() != Some("$alpha") {
            continue;
        }
        let period = parse_proxy_number(block, "sineperiod").unwrap_or(10.0);
        let phase = parse_proxy_number(block, "phase").unwrap_or(0.0);
        let min = parse_proxy_number(block, "sinemin").unwrap_or(0.0);
        let max = parse_proxy_number(block, "sinemax").unwrap_or(1.0);
        if !period.is_finite() || period <= 0.0 || !phase.is_finite() || !min.is_finite() || !max.is_finite() {
            return None;
        }
        return Some(SineAlphaParams { period, phase, min, max });
    }
    None
}

fn parse_texture_scroll_proxy(vdf: &str) -> Option<[f32; 2]> {
    // **先去掉 `//` 行注释**：VMT 里被注释掉的参数仍然在文本里，直接扫会把
    // `//"texturescrollangle" 180` 当成生效值（boreas 的 `tendies_endsmoke.vmt` 正是如此，
    // 结果滚成 −U）。Source 的 VMT 解析器同样忽略 `//` 之后的内容。
    let cleaned: Vec<&str> = vdf
        .lines()
        .map(|line| match line.find("//") {
            Some(i) => &line[..i],
            None => line,
        })
        .collect();
    let lower = cleaned.join("\n").to_ascii_lowercase();
    // 兼容带引号 `"TextureScroll"` 与不带引号 `TextureScroll`（瀑布/河流 VMT 常见不加引号）
    let start = lower.find("\"texturescroll\"").or_else(|| {
        let mut search_from = 0usize;
        while let Some(pos) = lower[search_from..].find("texturescroll") {
            let abs = search_from + pos;
            let prev_ok = abs == 0
                || !lower.as_bytes()[abs - 1].is_ascii_alphanumeric()
                    && lower.as_bytes()[abs - 1] != b'_';
            let after = abs + "texturescroll".len();
            let next_ok = after >= lower.len()
                || lower.as_bytes()[after].is_ascii_whitespace()
                || lower.as_bytes()[after] == b'{';
            if prev_ok && next_ok {
                return Some(abs);
            }
            search_from = after;
        }
        None
    })?;
    let end = (start + 512).min(lower.len());
    let block = &lower[start..end];
    let rate = parse_proxy_number(block, "texturescrollrate")
        .or_else(|| parse_proxy_number(block, "scrollrate"))?;
    if rate == 0.0 {
        return None;
    }
    let angle = parse_proxy_number(block, "texturescrollangle").unwrap_or(0.0);
    let rad = angle.to_radians();
    Some([rad.cos() * rate, rad.sin() * rate])
}

/// 解析 VMT 中的 `AnimatedTexture` proxy，返回帧率 `fps`（缺省 15.0）。
/// 若显式声明了 `animatedtexturevar` 且目标不是 `$basetexture`，则跳过。
pub(crate) fn parse_animated_texture_fps(vdf: &str) -> Option<f32> {
    let cleaned: Vec<&str> = vdf
        .lines()
        .map(|line| match line.find("//") {
            Some(i) => &line[..i],
            None => line,
        })
        .collect();
    let lower = cleaned.join("\n").to_ascii_lowercase();
    let start = lower.find("\"animatedtexture\"").or_else(|| {
        let mut search_from = 0usize;
        while let Some(pos) = lower[search_from..].find("animatedtexture") {
            let abs = search_from + pos;
            let prev_ok = abs == 0
                || !lower.as_bytes()[abs - 1].is_ascii_alphanumeric()
                    && lower.as_bytes()[abs - 1] != b'_';
            let after = abs + "animatedtexture".len();
            let next_ok = after >= lower.len()
                || lower.as_bytes()[after].is_ascii_whitespace()
                || lower.as_bytes()[after] == b'{';
            if prev_ok && next_ok {
                return Some(abs);
            }
            search_from = after;
        }
        None
    })?;
    let end = (start + 512).min(lower.len());
    let block = &lower[start..end];
    if let Some(pos) = block.find("animatedtexturevar") {
        let rest = &block[pos + "animatedtexturevar".len()..];
        let val = rest
            .trim_start_matches('"')
            .trim_start()
            .trim_start_matches('"');
        let tok: String = val
            .chars()
            .take_while(|c| !c.is_whitespace() && *c != '"' && *c != '}')
            .collect();
        if !tok.is_empty() && tok != "$basetexture" {
            return None;
        }
    }
    let fps = parse_proxy_number(block, "animatedtextureframerate").unwrap_or(15.0);
    if fps.is_finite() && fps > 0.0 {
        Some(fps.clamp(0.1, 120.0))
    } else {
        Some(15.0)
    }
}

/// 读取 `infodecal` 材质在世界空间的投影尺寸 `(width_hu, height_hu)`：
/// 按 Source 口径 `tex_px * $decalscale`（`$decalscale` 缺省 0.25），读不到贴图头时兜底 `(64, 64)`。
pub(crate) fn read_decal_size_bsp(bsp: &Bsp, mat_name: &str) -> (f32, f32) {
    let clean = mat_name.replace('\\', "/").trim_matches('/').to_string();
    let vmt_candidates = [
        format!("materials/{}.vmt", clean),
        format!("materials/{}.vmt", clean.to_ascii_lowercase()),
    ];
    let mut scale = 0.25f32;
    let mut base_tex = clean.clone();
    for cand in &vmt_candidates {
        if let Ok(Some(bytes)) = bsp.pack.get(cand) {
            if let Ok(text) = std::str::from_utf8(&bytes) {
                let lower = text.to_ascii_lowercase();
                if let Some(s) = parse_dollar_value(text, &lower, "\"$decalscale\"")
                    .or_else(|| parse_dollar_value(text, &lower, "$decalscale"))
                    .and_then(|v| v.parse::<f32>().ok())
                {
                    if s.is_finite() && s > 0.01 && s < 64.0 {
                        scale = s;
                    }
                }
                if let Some(bt) = parse_dollar_value(text, &lower, "\"$basetexture\"")
                    .or_else(|| parse_dollar_value(text, &lower, "$basetexture"))
                {
                    let bt_clean = bt.replace('\\', "/").trim_matches('/').to_string();
                    if !bt_clean.is_empty() {
                        base_tex = bt_clean;
                    }
                }
            }
            break;
        }
    }
    if let Ok(vtf_bytes) = find_vtf_bytes(&base_tex, bsp) {
        if let Some((w, h)) = crate::texture_utils::read_vtf_dimensions(&vtf_bytes) {
            let wu = (w as f32 * scale).clamp(4.0, 2048.0);
            let hu = (h as f32 * scale).clamp(4.0, 2048.0);
            return (wu, hu);
        }
    }
    (64.0, 64.0)
}

/// 在 proxy 文本里读 `"key" "value"`、`"key" value` 或 `key value` 形式的数值（`key` 必须已小写、不带引号）。
///
/// 兼容加引号与不加引号写法（例如 `"texturescrollrate" 0.25` 与 `texturescrollrate 1.3`）。
fn parse_proxy_number(text: &str, key: &str) -> Option<f32> {
    let start = text.find(key)? + key.len();
    let rest = &text[start..];
    let after = if let Some(after_quote) = rest.strip_prefix('"') {
        after_quote.trim_start()
    } else {
        rest.trim_start()
    };
    if let Some(quoted) = after.strip_prefix('"') {
        let close = quoted.find('"')?;
        return quoted[..close].trim().parse::<f32>().ok();
    }
    // 不加引号的写法：吃到第一个非数字字符为止。
    let token: String = after
        .chars()
        .take_while(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+'))
        .collect();
    token.parse::<f32>().ok()
}

/// 解析 `"[r g b]"` / `"{r g b}"` / 单值 —— 取能解析成 `f32` 的前三个数；
/// 只有单值时按 Source 的写法三通道同值。一个都解析不出来返回 `None`。
fn parse_vec3(raw: &str) -> Option<[f32; 3]> {
    let nums: Vec<f32> = raw
        .trim_matches(|c| c == '[' || c == ']' || c == '{' || c == '}')
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .collect();
    let first = *nums.first()?;
    let at = |i: usize| nums.get(i).copied().unwrap_or(first);
    Some([at(0), at(1), at(2)])
}

/// 取 VMT 的 `$envmap` 意图：写了 `$envmap` 且值不是空 / `"0"` ⇒ 有环境反射，
/// 颜色取自 `$envmaptint`（缺省 `[1,1,1]`）。两者缺任一都不成立。
///
/// **必须与模型通路同口径**：渲染端 `lightmap-shader.ts` 的 `applyReflectionEnvMap` 只读
/// extras 键 `vbsp_envmap`，模型通路（`pakfile_models.rs`）也写这个键；世界面不写 ⇒
/// 世界面的冰/玻璃**永远静默跳过反射**，所以世界面也必须写 `vbsp_envmap`。
fn parse_dollar_envmap(vdf: &str, default_tint: [f32; 3]) -> Option<[f32; 3]> {
    let lower = vdf.to_ascii_lowercase();
    let val = parse_dollar_value(vdf, &lower, "\"$envmap\"")?;
    if val == "0" {
        return None;
    }
    let tint = parse_dollar_value(vdf, &lower, "\"$envmaptint\"")
        .and_then(parse_vec3)
        .unwrap_or(default_tint);
    Some(tint)
}

/// 某材质名在 BSP texinfo 上的**标志位并集**（该名字不在任何 texinfo 里时返回 `None`）。
///
/// 为什么需要：texinfo 的 flags 是 **VBSP 编译期按材质写下的语义**，比 VMT 更可靠地知道
/// 「这块面是什么」—— VMT 可以不在 pakfile 里（`Water` 材质就只有 VBSP 生成的
/// `maps/<map>/…_depth_<n>.vmt` patch，母材质在包外），但 flags 一定在。
/// 只读遍历，无分配；调用点只在 VMT 加载失败之后。
fn texinfo_flags_of(bsp: &Bsp, name: &str) -> Option<u32> {
    let mut acc: Option<u32> = None;
    for texinfo in bsp.textures() {
        if texinfo.name().eq_ignore_ascii_case(name) {
            acc = Some(acc.unwrap_or(0) | texinfo.flags.bits());
        }
    }
    acc
}

/// 从材质名尾巴的 `_depth_<n>` 里读水深（VBSP 给水面生成的 depth patch 命名，
/// 例 `dev/dev_water2_depth_192` ⇒ 192；`nature/water_canals03_depth_64` ⇒ 64）。
fn depth_from_name(name: &str) -> Option<f32> {
    let lower = name.to_ascii_lowercase();
    let idx = lower.rfind("_depth_")?;
    let tail = &lower[idx + "_depth_".len()..];
    let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<f32>().ok()
}

/// 取 `$key` 的单个 `f32` 值。
///
/// 先按「引号内的值」取（`parse_dollar_value`）；取不到再接受**未加引号的数值**——
/// Source 的 VMT 允许 `"$abovewater" 0` / `"$fogend" 400.00` 这种写法（666 的
/// `dev/dev_water2.vmt` 就是），而只看引号会把这些参数静默落成缺省值（abovewater=true、
/// fog=0），导致水下/水面参数不对。只收能解析成 `f32` 的 token，字符串值仍走引号分支。
fn parse_dollar_f32(vdf: &str, lower: &str, key: &str) -> Option<f32> {
    if let Some(v) = parse_dollar_value(vdf, lower, key) {
        if let Ok(n) = v.trim().parse::<f32>() {
            return Some(n);
        }
    }
    let after = find_dollar_key_end(lower, key)?;
    let rest = vdf[after..].trim_start();
    let end = rest
        .find(|c: char| c.is_whitespace() || c == ',' || c == '}' || c == '{' || c == '"')
        .unwrap_or(rest.len());
    rest[..end].trim().parse::<f32>().ok()
}

/// 取 `$key` 的三分量颜色：`{22 20 10}`（0–255）与 `[1 1 1]`（0–1）两种写法都吃。
///
/// 判据是**任一分量 > 1** ⇒ 按 0–255 归一（Source 的 `{22 20 10}` 与 `[0.66 0.66 0.66]`
/// 在 VMT 里混着写，见 `dev/dev_water2.vmt` 的 `$fogcolor "{22 20 10}"` 与
/// `nature/water_canals03.vmt`）。
fn parse_dollar_color3(vdf: &str, lower: &str, key: &str) -> Option<[f32; 3]> {
    let v = parse_vec3(parse_dollar_value(vdf, lower, key)?)?;
    if v.iter().any(|c| *c > 1.0) {
        Some([v[0] / 255.0, v[1] / 255.0, v[2] / 255.0])
    } else {
        Some(v)
    }
}

/// 把 VMT 里**嵌套的 `"名字" { … }` 子块**（`Water_DX80` / `Water_DX81` / `Proxies` …）整段剥掉，
/// 只留最外层主体。
///
/// 为什么必须剥：Source 的 DX8/DX9 子块会覆盖同名 `$` 参数，而平扫取的是"首个命中"。
/// 例如 `surf_boreas` 的 `materials/project_tendies/water01.vmt`：
/// `Water_DX80 { "$refractamount" ".13" "$reflectamount" "2.5" }` 出现在主体
/// `"$reflectamount" ".75"` **之前** ⇒ 不剥就会把 DX8 的 2.5 当成 DX9 的反射强度。
fn strip_nested_blocks(vdf: &str) -> String {
    let bytes = vdf.as_bytes();
    let mut out = String::with_capacity(vdf.len());
    let mut i = 0usize;
    let mut depth: i32 = 0;
    let mut last_was_token = false;
    let mut last_token = String::new();
    let mut flatten_depths: Vec<i32> = Vec::new();
    while i < bytes.len() {
        let c = bytes[i] as char;
        if c == '"' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            let inner = &vdf[start + 1..i.min(bytes.len())];
            i = (i + 1).min(bytes.len());
            out.push_str(&vdf[start..i]);
            last_was_token = true;
            last_token = inner.trim().to_ascii_lowercase();
            continue;
        }
        if c == '{' {
            depth += 1;
            // 最外层主体（`"Water"` / `"patch"` {，depth 1）保留；
            // `"patch"` 里的 `"insert"` / `"replace"` 子块需要展平保留其内部 `$waterdepth` 等键值，
            // 其余嵌套子块（`Water_DX80` / `Proxies` …）整段剥掉。
            if last_was_token && depth >= 2 {
                if last_token == "insert" || last_token == "replace" {
                    flatten_depths.push(depth);
                    out.push(' ');
                    i += 1;
                } else {
                    let mut d = 1;
                    i += 1;
                    while i < bytes.len() && d > 0 {
                        match bytes[i] {
                            b'{' => d += 1,
                            b'}' => d -= 1,
                            _ => {}
                        }
                        i += 1;
                    }
                    depth -= 1;
                }
            } else {
                out.push('{');
                i += 1;
            }
            last_was_token = false;
            last_token.clear();
            continue;
        }
        if c == '}' {
            if flatten_depths.last().copied() == Some(depth) {
                flatten_depths.pop();
                depth = (depth - 1).max(0);
                out.push(' ');
                last_was_token = false;
                last_token.clear();
                i += 1;
                continue;
            }
            depth = (depth - 1).max(0);
            out.push('}');
            last_was_token = false;
            last_token.clear();
            i += 1;
            continue;
        }
        if !c.is_whitespace() {
            let start = i;
            while i < bytes.len() {
                let b = bytes[i];
                if b.is_ascii_whitespace() || b == b'{' || b == b'}' || b == b'"' {
                    break;
                }
                i += 1;
            }
            let word = &vdf[start..i];
            out.push_str(word);
            last_was_token = true;
            last_token = word.to_ascii_lowercase();
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn parse_dollar_bool_flag(vdf: &str, lower: &str, key: &str) -> bool {
    if let Some(n) = parse_dollar_f32(vdf, lower, key) {
        return n != 0.0;
    }
    if let Some(v) = parse_dollar_value(vdf, lower, key) {
        let t = v.trim();
        return !t.is_empty() && t != "0";
    }
    false
}

fn strip_comments_and_nested(vdf: &str) -> (String, String) {
    let cleaned = strip_nested_blocks(
        &vdf.split('\n')
            .map(|line| match line.find("//") {
                Some(i) => &line[..i],
                None => line,
            })
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let lower = cleaned.to_ascii_lowercase();
    (cleaned, lower)
}

pub(crate) fn parse_refract_params(vdf: &str) -> (RefractParams, Option<String>) {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    let d = RefractParams::default();
    let normal_path = parse_dollar_value(&cleaned, &lower, "\"$normalmap\"")
        .or_else(|| parse_dollar_value(&cleaned, &lower, "\"$dudvmap\""))
        .map(str::to_string);
    let scale = parse_dollar_value(&cleaned, &lower, "\"$scale\"")
        .and_then(parse_vec3)
        .map(|v| [v[0], v[1]])
        .unwrap_or(d.scale);
    let params = RefractParams {
        refract_amount: parse_dollar_f32(&cleaned, &lower, "\"$refractamount\"")
            .unwrap_or(d.refract_amount),
        refract_tint: parse_dollar_color3(&cleaned, &lower, "\"$refracttint\"")
            .unwrap_or(d.refract_tint),
        blur_amount: parse_dollar_f32(&cleaned, &lower, "\"$bluramount\"")
            .unwrap_or(d.blur_amount),
        scale,
        scroll: parse_texture_scroll(vdf).unwrap_or(d.scroll),
        envmap_tint: parse_dollar_envmap(&cleaned, [1.0, 1.0, 1.0]),
    };
    (params, normal_path)
}

fn load_refract_material(
    name: &str,
    vmt_path: String,
    vdf: &str,
    bsp: &Bsp,
    options: &ConvertOptions,
) -> MaterialData {
    let (params, normal_path) = parse_refract_params(vdf);
    let refract_normal = normal_path.and_then(|np| {
        let tex_name = format!("{}#refract", np);
        match load_texture_payload_bsp(&np, bsp, options) {
            Ok((payload, vtf_flags)) => Some(TextureData {
                name: tex_name,
                payload,
                vtf_flags,
            }),
            Err(_) => options.fallback_texture_data(&[np.as_str(), name], tex_name, 8),
        }
    });
    let (_, lower) = strip_comments_and_nested(vdf);
    let no_cull = parse_dollar_bool_flag(vdf, &lower, "\"$nocull\"");
    MaterialData {
        name: name.to_string(),
        path: vmt_path,
        color: [255, 255, 255, 255],
        translucent: true,
        no_cull,
        envmap_tint: params.envmap_tint,
        refract: Some(params),
        refract_normal,
        ..MaterialData::default()
    }
}

fn load_bsp_bumpmap(bsp: &Bsp, options: &ConvertOptions, vdf: &str) -> Option<TextureData> {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    let bump = parse_dollar_value(&cleaned, &lower, "\"$bumpmap\"")?;
    let tex_name = format!("{}#bump", bump);
    match load_texture_payload_bsp(bump, bsp, options) {
        Ok((payload, vtf_flags)) => Some(TextureData {
            name: tex_name,
            payload,
            vtf_flags,
        }),
        Err(_) => options.fallback_texture_data(&[bump], tex_name, 8),
    }
}

fn normalize_vtf_ref(raw: &str) -> String {
    let s = raw.replace('\\', "/");
    let s = s.trim().trim_matches('/');
    let s = if s.len() >= 10 && s.as_bytes()[..10].eq_ignore_ascii_case(b"materials/") {
        s[10..].trim_start_matches('/')
    } else {
        s
    };
    if s.to_ascii_lowercase().ends_with(".vtf") {
        s[..s.len() - 4].to_string()
    } else {
        s.to_string()
    }
}

/// 去掉一层 `materials/` 前缀（大小写不敏感，VMT 里常见 `Materials/Foo.vmt`）。
fn strip_materials_prefix(path: &str) -> &str {
    if path.len() >= 10 && path.as_bytes()[..10].eq_ignore_ascii_case(b"materials/") {
        &path[10..]
    } else {
        path
    }
}

/// 折叠连续 `/`（先统一反斜杠）并返回「剥一层 `materials/` 前缀」与「继续剥多层前缀」
/// 两种相对形式；用于 pakfile 内 include 路径与回退键的归一。前缀剥离不区分大小写，
/// 这样后续拼 `materials/` 候选与生成小写回退键时不会残留大小写不同的 `materials/`。
fn include_path_forms(path: &str) -> (String, String) {
    let slash = path.replace('\\', "/");
    let mut collapsed = String::with_capacity(slash.len());
    let mut prev_slash = false;
    for c in slash.chars() {
        if c == '/' {
            if !prev_slash {
                collapsed.push(c);
            }
            prev_slash = true;
        } else {
            collapsed.push(c);
            prev_slash = false;
        }
    }
    let trimmed = collapsed.trim_matches('/');
    let stripped = strip_materials_prefix(trimmed).trim_matches('/');
    let single = stripped.to_string();
    let deep = {
        let mut deep = stripped;
        loop {
            let rest = strip_materials_prefix(deep).trim_matches('/');
            if rest.len() == deep.len() {
                break;
            }
            deep = rest;
        }
        deep.to_string()
    };
    (single, deep)
}

/// include 路径在 pakfile 内查找用的候选名：既试剥一层 `materials/` 后的常规路径，也试
/// 包内真实出现重复 `materials/materials/...` 前缀的路径。
fn include_candidate_paths(path: &str) -> Vec<String> {
    let (single, deep) = include_path_forms(path);
    let mut out: Vec<String> = Vec::new();
    for form in [single.as_str(), deep.as_str()] {
        if form.is_empty() {
            continue;
        }
        for candidate in [
            format!("materials/{form}"),
            format!("materials/{}", form.to_lowercase()),
        ] {
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

/// 回退 VMT 表的键：统一斜杠/小写，剥掉 `materials/` 前缀与 `.vmt` 后缀。
fn include_fallback_key(path: &str) -> String {
    let (single, deep) = include_path_forms(path);
    let base = if deep.is_empty() { single.as_str() } else { deep.as_str() };
    let lower = base.to_ascii_lowercase();
    lower.strip_suffix(".vmt").unwrap_or(&lower).to_string()
}

fn load_bsp_blend_modulate(
    bsp: &Bsp,
    options: &ConvertOptions,
    vdf: &str,
    base_texture: &str,
) -> (Option<TextureData>, bool) {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    let Some(raw) = parse_dollar_value(&cleaned, &lower, "\"$blendmodulatetexture\"") else {
        return (None, false);
    };
    let norm = normalize_vtf_ref(raw);
    if norm.is_empty() {
        return (None, false);
    }
    if norm.eq_ignore_ascii_case(&normalize_vtf_ref(base_texture)) {
        return (None, true);
    }
    let tex_name = format!("{}#blendmod", norm);
    let tex = match load_texture_payload_bsp(&norm, bsp, options) {
        Ok((payload, vtf_flags)) => Some(TextureData {
            name: tex_name,
            payload,
            vtf_flags,
        }),
        Err(_) => options.fallback_texture_data(&[norm.as_str()], tex_name, 8),
    };
    (tex, false)
}

fn parse_wvt_surface_params(vdf: &str) -> (Option<f32>, bool) {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    let seamless_scale = parse_dollar_f32(&cleaned, &lower, "\"$seamless_scale\"").filter(|v| *v > 0.0);
    let ssbump = parse_dollar_bool_flag(&cleaned, &lower, "\"$ssbump\"");
    (seamless_scale, ssbump)
}

fn load_bsp_detail(
    bsp: &Bsp,
    options: &ConvertOptions,
    vdf: &str,
) -> (Option<DetailParams>, Option<TextureData>) {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    let Some(detail_path) = parse_dollar_value(&cleaned, &lower, "\"$detail\"") else {
        return (None, None);
    };
    let tex_name = format!("{}#detail", detail_path);
    let tex = match load_texture_payload_bsp(detail_path, bsp, options) {
        Ok((payload, vtf_flags)) => Some(TextureData {
            name: tex_name,
            payload,
            vtf_flags,
        }),
        Err(_) => options.fallback_texture_data(&[detail_path], tex_name, 8),
    };
    if tex.is_none() {
        return (None, None);
    }
    let d = DetailParams::default();
    let params = DetailParams {
        scale: parse_dollar_f32(&cleaned, &lower, "\"$detailscale\"")
            .filter(|v| *v > 0.0)
            .unwrap_or(d.scale),
        blend_factor: parse_dollar_f32(&cleaned, &lower, "\"$detailblendfactor\"")
            .map(|v| v.clamp(0.0, 2.0))
            .unwrap_or(d.blend_factor),
        blend_mode: parse_dollar_f32(&cleaned, &lower, "\"$detailblendmode\"")
            .map(|v| v.max(0.0).round() as u8)
            .unwrap_or(d.blend_mode),
    };
    (Some(params), tex)
}

fn parse_envmap_mask(vdf: &str) -> Option<u8> {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    if parse_dollar_bool_flag(&cleaned, &lower, "\"$normalmapalphaenvmapmask\"") {
        Some(2)
    } else if parse_dollar_bool_flag(&cleaned, &lower, "\"$basealphaenvmapmask\"") {
        Some(1)
    } else {
        None
    }
}

/// 从 VMT 文本解析 [`WaterParams`]（先剥掉 `//` 行注释与嵌套子块：Source 的水材质里被注释掉的
/// `//"$reflecttint"` / `//"$fogcolor"` 很常见，DX8/DX9 子块又覆盖同名参数，两者都会让平扫取错值）。
pub(crate) fn parse_water_params(vdf: &str) -> WaterParams {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    let d = WaterParams::default();
    WaterParams {
        // `srgb?$fogcolor` 优先：源在 sRGB 模式下走这个分支（`water01.vmt` 里
        // `$fogcolor {255 255 255}` 是 linear 分支、`srgb?$fogcolor {120 200 255}` 才是引擎实际
        // 用的那条）⇒ 本工程输出就是 sRGB，取 srgb 分支才对得上游戏画面。
        fog_color: parse_dollar_color3(&cleaned, &lower, "\"srgb?$fogcolor\"")
            .or_else(|| parse_dollar_color3(&cleaned, &lower, "\"$fogcolor\""))
            .unwrap_or(d.fog_color),
        refract_tint: parse_dollar_color3(&cleaned, &lower, "\"$refracttint\"").unwrap_or(d.refract_tint),
        reflect_tint: parse_dollar_color3(&cleaned, &lower, "\"$reflecttint\"").unwrap_or(d.reflect_tint),
        refract_amount: parse_dollar_f32(&cleaned, &lower, "\"$refractamount\"").unwrap_or(d.refract_amount),
        reflect_amount: parse_dollar_f32(&cleaned, &lower, "\"$reflectamount\"").unwrap_or(d.reflect_amount),
        above_water: parse_dollar_f32(&cleaned, &lower, "\"$abovewater\"")
            .map(|v| v != 0.0)
            .unwrap_or(d.above_water),
        fog_start: parse_dollar_f32(&cleaned, &lower, "\"$fogstart\"").unwrap_or(d.fog_start),
        fog_end: parse_dollar_f32(&cleaned, &lower, "\"$fogend\"").unwrap_or(d.fog_end),
        // `$scroll1 "[.01 .01 .05]"`：只取前两维（第三维是帧动画速率）
        scroll1: parse_dollar_value(&cleaned, &lower, "\"$scroll1\"")
            .and_then(parse_vec3)
            .map(|v| [v[0], v[1]])
            .unwrap_or(d.scroll1),
        scroll2: parse_dollar_value(&cleaned, &lower, "\"$scroll2\"")
            .and_then(parse_vec3)
            .map(|v| [v[0], v[1]])
            .unwrap_or(d.scroll2),
        scale: parse_dollar_value(&cleaned, &lower, "\"$scale\"")
            .and_then(parse_vec3)
            .map(|v| [v[0], v[1]])
            .unwrap_or(d.scale),
        // `$waterdepth`：VBSP 给每块水写的 depth patch 里带的**水深**（世界单位）。
        // 名字兜底在调用点做（`depth_from_name`），因为这里拿不到材质名。
        water_depth: parse_dollar_f32(&cleaned, &lower, "\"$waterdepth\""),
        // `$bumpmap` / `$normalmap`：直接是路径字符串（去引号）。渲染端据此**选用**哪张失真图。
        bumpmap: parse_dollar_value(&cleaned, &lower, "\"$bumpmap\"").map(str::to_string),
        normalmap: parse_dollar_value(&cleaned, &lower, "\"$normalmap\"").map(str::to_string),
        // `$bumptransform "center .5 .5 scale 1 1 rotate 0"`：只吃 scale / rotate 两个数。
        // 注意有些水材质写的是 `texturescrollrate`（不是 transform）⇒ 解析不出就用缺省、不报错。
        bump_scale: parse_bumptransform_scale(&cleaned, &lower).unwrap_or(d.bump_scale),
        bump_rotate: parse_bumptransform_rotate(&cleaned, &lower).unwrap_or(d.bump_rotate),
    }
}

/// 取 `$bumptransform` 里的 `scale sx sy`（缺省 `None`）。
fn parse_bumptransform_scale(vdf: &str, lower: &str) -> Option<[f32; 2]> {
    let v = parse_dollar_value(vdf, lower, "\"$bumptransform\"")?;
    let toks: Vec<&str> = v.split_whitespace().collect();
    let i = toks.iter().position(|t| t.eq_ignore_ascii_case("scale"))?;
    let a = toks.get(i + 1)?.parse::<f32>().ok()?;
    let b = toks.get(i + 2).and_then(|s| s.parse::<f32>().ok()).unwrap_or(a);
    Some([a, b])
}

/// 取 `$bumptransform` 里的 `rotate <度>`（缺省 `None`）。
fn parse_bumptransform_rotate(vdf: &str, lower: &str) -> Option<f32> {
    let v = parse_dollar_value(vdf, lower, "\"$bumptransform\"")?;
    let toks: Vec<&str> = v.split_whitespace().collect();
    let i = toks.iter().position(|t| t.eq_ignore_ascii_case("rotate"))?;
    toks.get(i + 1)?.parse::<f32>().ok()
}


/// 解析失败或 patch 母材质类型化失败后的扁平文本兜底。
///
/// 只从原文（含已拼上的母材质文本）提取 `$basetexture`、透明度、混合与自发光标记；
/// `shader_override` 用于 patch：patch 自身着色器名是 `Patch`，母材质才是实际着色器。
fn load_unparsed_material(
    name: &str,
    vmt_path: String,
    vdf: &str,
    shader_override: Option<&str>,
    bsp: &Bsp,
    options: &ConvertOptions,
) -> MaterialData {
    let shader = match shader_override {
        Some(s) => Some(s.to_string()),
        None => parse_shader_name(vdf),
    };
    let lower = vdf.to_ascii_lowercase();
    if shader_is_refract(shader.as_deref()) {
        return load_refract_material(name, vmt_path, vdf, bsp, options);
    }
    if shader
        .as_deref()
        .map(|s| s.eq_ignore_ascii_case("windowimposter"))
        .unwrap_or(false)
    {
        return load_window_imposter_material(name, vmt_path, vdf, bsp);
    }
    let emissive = parse_emissive_blend(vdf);
    let base_tex_path = parse_dollar_value(vdf, &lower, "\"$basetexture\"")
        .map(|s| normalize_vtf_ref(&s))
        .filter(|s| !s.is_empty())
        .or_else(|| emissive.as_ref().map(|(t, _)| t.clone()));
    // 水面参数只作无色贴图兜底：能解析出 `$basetexture`（含自发光混合兜底）的水体
    // 继续走常规贴图分支，避免丢失显式基础贴图。
    if shader_is_water(shader.as_deref(), &lower) && base_tex_path.is_none() {
        let mut w = parse_water_params(vdf);
        if w.water_depth.is_none() {
            w.water_depth = depth_from_name(name);
        }
        return MaterialData {
            name: name.to_string(),
            path: vmt_path,
            color: WATER_COLOR,
            translucent: true,
            no_cull: true,
            envmap_tint: parse_dollar_envmap(vdf, WATER_DEFAULT_ENVMAP_TINT),
            water: Some(w),
            texture_scroll: parse_texture_scroll(vdf),
            ..MaterialData::default()
        };
    }
    let texture_data = base_tex_path.as_deref().and_then(|tex_path| {
        match load_texture_payload_bsp_ex(tex_path, bsp, options, parse_animated_texture_fps(vdf)) {
            Ok((payload, vtf_flags, anim_info)) => {
                let tex_name = match anim_info {
                    Some((frames, _)) => format!("{}#anim{}", tex_path, frames),
                    None => tex_path.to_string(),
                };
                Some(TextureData {
                    name: tex_name,
                    payload,
                    vtf_flags,
                })
            }
            Err(_) => options.fallback_texture_data(&[tex_path, name], tex_path.to_string(), 8),
        }
    });
    let explicit_alpha = parse_explicit_alpha(vdf, &lower, None);
    let alpha01 = explicit_alpha.unwrap_or(1.0);
    let alpha_u8 = if explicit_alpha.is_some() {
        (alpha01 * 255.0).round() as u8
    } else {
        255
    };
    let color_rgb = if let Some((_, rgb)) = emissive {
        rgb
    } else {
        parse_vmt_color_tint(vdf).unwrap_or([255, 255, 255])
    };
    let additive = parse_dollar_flag(vdf, "$additive");
    let translucent = parse_dollar_flag(vdf, "$translucent") || alpha01 < 1.0;
    let no_cull = parse_dollar_flag(vdf, "$nocull");
    let alpha_test = if parse_dollar_flag(vdf, "$alphatest") {
        Some(
            parse_dollar_f32(vdf, &lower, "\"$alphatestreference\"")
                .filter(|&r| r > 0.0 && r < 1.0)
                .unwrap_or(0.5),
        )
    } else {
        None
    };
    let is_unlit = emissive.is_some()
        || shader
            .as_deref()
            .map(|s| {
                s.eq_ignore_ascii_case("unlitgeneric")
                    || s.eq_ignore_ascii_case("unlittwotexture")
                    || (s.eq_ignore_ascii_case("modulate") && additive)
            })
            .unwrap_or(false);
    MaterialData {
        name: name.to_string(),
        path: vmt_path,
        color: [color_rgb[0], color_rgb[1], color_rgb[2], alpha_u8],
        texture_absent: base_tex_path.is_some() && texture_data.is_none(),
        missing_texture_key: if texture_data.is_none() {
            base_tex_path.clone()
        } else {
            None
        },
        texture: texture_data,
        alpha_test,
        translucent,
        no_cull,
        wireframe: shader
            .as_deref()
            .map(|s| s.eq_ignore_ascii_case("wireframe"))
            .unwrap_or(false),
        unlit: is_unlit,
        envmap_tint: parse_dollar_envmap(vdf, [1.0, 1.0, 1.0]),
        additive,
        vertexalpha: parse_dollar_flag(vdf, "$vertexalpha"),
        texture_scroll: parse_texture_scroll(vdf),
        sine_alpha: parse_sine_alpha(vdf),
        ..MaterialData::default()
    }
}

/// 从 BSP 文件加载材质（带失败回退），是 `gltf_builder::push_or_get_material_bsp` 的加载入口。
///
/// 返回：成功返回解析结果；失败返回 `MaterialData`，先按**材质名**查
/// `options.missing_fallback`（`scale = 8`，解码成图像后作为该材质的贴图，
/// 颜色仍是纯白，透明度由 `push_material` 按贴图自身的 alpha 镂空补判）；
/// 回退表也没命中时返回纯白默认材质（`path` 为空串）。
/// 失败时同样在 `options.generate_missing_list` 为真时追加一条
/// `ResourceType::Material` + `ResourceSource::BspFile` 记录。
///
/// 副作用：无条件把 `name` 登记进 `texture_collector`（登记发生在加载之前）。
pub fn load_material_fallback_bsp(
    name: &str,
    paths: &[String],
    bsp: &Bsp,
    options: &ConvertOptions,
    missing_resources: &mut Vec<MissingResource>,
    texture_collector: Option<&mut TextureCollector>,
) -> MaterialData {
    // 收集纹理信息
    if let Some(collector) = texture_collector {
        collector.add_texture(name.to_string());
    }

    match load_material_bsp(name, paths, bsp, options) {
        Ok(mat) => mat,
        Err(e) => {
            if options.generate_missing_list {
                missing_resources.push(MissingResource {
                    r#type: ResourceType::Material,
                    name: name.to_string(),
                    reason: format!("Failed to load material from BSP: {:?}", e),
                    possible_source: ResourceSource::BspFile,
                });
            }
            // VMT 找不到（母材质不在包里）时的**兜底语义**取自 BSP texinfo 的 flags ——
            // 那是 VBSP 编译期按材质写下的，比 VMT 更不容易缺：
            //  - `WARP`（0x8，湍流水面扭曲）⇒ **这是水面**。Source 的 `Water` 材质永远没有
            //    `$basetexture`（颜色来自 `_rt_WaterRefraction` / `_rt_WaterReflection` 两个
            //    渲染目标），而 VBSP 只为它生成 `maps/<map>/…_depth_<n>.vmt` patch、母材质
            //    留在包外 ⇒ 若落到"纯白 + 不透明"的兜底，水面会画成一块白板。这里给上游口径的
            //    水色 + 半透明 + 水面缺省反射强度，与「VMT 解析出 `Water`」的那条通路同结果。
            //  - `TRANS`（0x10，纹理半透明）⇒ 至少开混合（瀑布等 `Refract` 材质既不在包里
            //    也没有 `$translucent` 可读，只有这个标记能证明它是半透明面）。
            let tex_flags = texinfo_flags_of(bsp, name).unwrap_or(0);
            if tex_flags & 0x8 != 0 {
                // 水面但母材质 VMT 不在 pakfile、也不在回退表里：**不编造任何参数**。
                // `water: None` ⇒ 渲染端不注入水面着色器；alpha=0 ⇒ 该层不绘制（空缺），
                // 缺失记录已在上面的 `missing_resources.push` 里（与缺材质同形）。
                // 想看到真实水面，必须让该 VMT 能被解析到（pakfile 或 vmts-fallback）。
                return MaterialData {
                    name: name.to_string(),
                    path: String::new(),
                    color: [255, 255, 255, 0],
                    translucent: true,
                    ..MaterialData::default()
                };
            }
            let tex_translucent = tex_flags & 0x10 != 0;

            // 缺失纹理回退：按材质名查表（VMT 都找不到时没有 `$basetexture` 可用），
            // 解出的低清纹理随 GLB 一起下发。透明度未知，链路上的 `push_material`
            // 会按贴图自身的 alpha 镂空补判 MASK。
            if let Some(tex) = options.fallback_texture_data(&[name], name.to_string(), 8) {
                return MaterialData {
                    name: name.to_string(),
                    path: String::new(),
                    color: [255, 255, 255, 255],
                    texture: Some(tex),
                    // 贴图自带 alpha 通道时混合系数保持 1（透明度交给贴图），只开混合档位。
                    translucent: tex_translucent,
                    ..MaterialData::default()
                };
            }
            MaterialData {
                name: name.to_string(),
                path: String::new(),
                // 声明半透明却连贴图都没有 ⇒ 用占位 alpha（与 `$translucent` 无 alpha 来源同策）
                color: [255, 255, 255, if tex_translucent { TRANSLUCENT_PLACEHOLDER_ALPHA } else { 255 }],
                translucent: tex_translucent,
                ..MaterialData::default()
            }
        }
    }
}


/// 在 BSP 的 pakfile 内解析材质（`pub(crate)`，供 `gltf_builder` 与 `mosaic/manifest` 复用）。
///
/// 返回语义：
/// - 成功：填满 `MaterialData` 的全部字段（`color` 固定纯白，`wireframe` 恒 `false`）。
/// - `vmt_parser::from_str` 不认该着色器时**不报错**：打一行 `println!`，返回只带
///   `path` / `color`（来自 `parse_dollar_color`）/ `wireframe` 的材质。
/// - VMT 没有 `$basetexture` 时也不报错：返回同上但不设 `wireframe` 的材质。
/// - 找不到 VMT（含基名回退也没命中）、跟 include 时找不到被引文件：返回 `Err`
///   （`Error::Other` 文本会列出试过的全部路径）。`patch` 母材质已找到但类型化解析失败时
///   走扁平原文兜底；VMT 字节不是合法 UTF-8 时按 lossy 解码继续解析。
///
/// 参数：`name` 是材质名，先去掉结尾的 `.vmt`；`_paths` **不使用**（查找路径全由本函数自造）；
/// `options` 只用于 `vmt_stem_index` 的基名回退。
///
/// 副作用：两处失败诊断打 `println!`；VTF 缺失时还会去查回退表。
pub(crate) fn load_material_bsp(
    name: &str,
    _paths: &[String],
    bsp: &Bsp,
    options: &ConvertOptions,
) -> Result<MaterialData, Error> {
    // 生成若干候选的 VMT 文件路径格式
    let name = name.trim_end_matches(".vmt");
    let possible_paths = vec![
        // 原始格式
        format!("materials/{}.vmt", name),
        // 小写格式
        format!("materials/{}.vmt", name.to_lowercase()),
        // 大写格式
        format!("materials/{}.vmt", name.to_uppercase()),
        // 替换斜杠为下划线
        format!("materials/{}.vmt", name.replace('/', "_"))
    ];

    // 逐个尝试上面的候选路径
    let found = possible_paths
        .iter()
        .find_map(|path| {
            match bsp.pack.get(path) {
                Ok(Some(data)) => Some((path.clone(), data)),
                _ => None,
            }
        });
    // 基名回退：4 条精确路径全落空时，改用 pakfile 内**同一基名**的 VMT
    // （形如 texinfo 名 `METAL/METALGRATE013A2` → `materials/666/metalgrate013a2.vmt`）。
    // 这种 VMT 是地图作者对同一张贴图的重写，因此它是「精确 VMT 不在包内」时
    // 获取该贴图 `$basetexture` 与透明度声明的替代通路。
    let (vmt_path, vmt_data) = match found {
        Some(v) => v,
        None => {
            // 回退 VMT 文本（游戏本体自带材质的原文，来源须能对上游戏安装 VPK）：
            // 命中就当作「从包里读到的 VMT」继续走同一套解析，参数全部来自真实材质。
            // 查不到再走基名回退；两者都没有才报错（数据缺失，不编造）。
            let fallback_key = name.replace('\\', "/").to_ascii_lowercase();
            if let Some(text) = options.vmt_fallback.get(&fallback_key) {
                (format!("fallback/{}", fallback_key), text.as_bytes().to_vec())
            } else {
                let stem = name
                    .replace('\\', "/")
                    .rsplit('/')
                    .next()
                    .unwrap_or(name)
                    .to_ascii_lowercase();
                let stem_hit = options.vmt_stem_index.get(&stem).cloned();
                match stem_hit {
                    Some(hit) => match bsp.pack.get(&format!("materials/{}.vmt", hit)) {
                        Ok(Some(data)) => (format!("materials/{}.vmt", hit), data),
                        _ => {
                            let paths_str = possible_paths.join(", ");
                            return Err(Error::Other(format!(
                                "Can't find VMT file in BSP. Tried: {} (+stem {})",
                                paths_str, hit
                            )));
                        }
                    },
                    None => {
                        let paths_str = possible_paths.join(", ");
                        return Err(Error::Other(format!(
                            "Can't find VMT file in BSP. Tried: {}",
                            paths_str
                        )));
                    }
                }
            }
        }
    };

    let vdf = String::from_utf8_lossy(&vmt_data).into_owned();

    let material = match vmt_parser::from_str(&vdf) {
        Ok(material) => material,
        Err(e) => {
            // 处理不支持的材质类型（如 Modulate / Water / Refract_DX90 等）：
            // 先按着色器名分流，其余从原文兜底提取贴图与混合参数。
            println!("Unsupported material type: {:?}", e);
            return Ok(load_unparsed_material(name, vmt_path, &vdf, None, bsp, options));
        }
    };

    // `patch` 材质 include 到的**母材质原文**（VBSP 为 `$envmap env_cubemap` 生成的
    // `maps/<map>/<材质>_<x>_<y>_<z>.vmt` 只写 `include` + 一条 `replace $envmap`）。
    //
    // 为什么必须留：`vmt_parser` 的 `resolve` 会把母材质的**类型化**字段（`$translucent` /
    // `$alpha` / `$basetexture`）并进来，但本文件的 `parse_dollar_*` 系列是**扁平文本扫描**，
    // 只看 `vdf` 自己 ⇒ 母材质里的 `$envmaptint` / `$color` / `$basetexture2` 一律看不到，
    // 于是 reflectivity 退回 `$envmaptint` 缺省 `[1,1,1]`（如 surf_boreas 的 21 个
    // `$envmap` patch 全部如此，作者意图是 0.02~0.66）。这里把原文拼在 patch 之后给扫描用：
    // 同名键 patch 在前 ⇒ patch 自己的声明仍然优先。
    let mut included_vdf: Option<String> = None;
    let mut include_failed = false;
    let material = match material.resolve(|path| {
        // include 路径归一：反斜杠转 `/`，折叠重复 `/` 并去掉首尾 `/`，再剥**一层**
        // `materials/` 前缀；若剥完仍以 `materials/` 开头（如 `materials/materials/metal/x`
        // 这类包内真实路径），保留原形并追加继续剥离后的候选。
        let clean = include_candidate_paths(path);
        let possible_paths = clean;

        // 逐个尝试上面的候选路径
        let hit = possible_paths.iter().find_map(|full_path| {
            match bsp.pack.get(full_path) {
                Ok(Some(data)) => Some(data),
                _ => None,
            }
        });
        if let Some(data) = hit {
            let vdf = String::from_utf8_lossy(&data.to_vec()).into_owned();
            if included_vdf.is_none() {
                included_vdf = Some(vdf.clone());
            }
            return Ok::<_, Error>(vdf);
        }
        // 回退 VMT 文本：地图 patch 材质 `$include` 的基 VMT 往往不在 pakfile（游戏本体自带），
        // 与顶层查找共用同一张表；键归一（去 .vmt 后缀/反斜杠/小写）后再查，查不到才报错。
        let fallback_key = include_fallback_key(path);
        if let Some(text) = options.vmt_fallback.get(&fallback_key) {
            if included_vdf.is_none() {
                included_vdf = Some(text.clone());
            }
            return Ok::<_, Error>(text.clone());
        }
        include_failed = true;
        let paths_str = possible_paths.join(", ");
        Err(Error::Other(format!("Can't find file in BSP. Tried: {}", paths_str)))
    }) {
        Ok(material) => material,
        Err(e) => {
            if include_failed {
                return Err(e);
            }
            // patch 母材质已读到，但类型化解析（如非标准数组字段）失败：按扁平文本兜底。
            let combined = match &included_vdf {
                Some(included) => format!("{}\n{}", vdf, included),
                None => vdf,
            };
            let included_shader = included_vdf.as_deref().and_then(parse_shader_name);
            return Ok(load_unparsed_material(
                name,
                vmt_path,
                &combined,
                included_shader.as_deref(),
                bsp,
                options,
            ));
        }
    };

    // 扁平扫描用文本：patch 原文 + 母材质原文（见 `included_vdf` 的说明）。
    let vdf = match included_vdf {
        Some(included) => format!("{}\n{}", vdf, included),
        None => vdf,
    };
    // `TextureScroll` proxy（UV 周期/秒）：只有 `UnlitGeneric`/`Sprite` 类会写，
    // 但扫描是纯文本的，对所有材质都算一次（命中才 Some）。
    let texture_scroll = parse_texture_scroll(&vdf);
    let sine_alpha = parse_sine_alpha(&vdf);

    let is_water_or_refract = matches!(
        material,
        vmt_parser::material::Material::Water(_) | vmt_parser::material::Material::Refract(_)
    );
    let vdf_lower_base = vdf.to_ascii_lowercase();
    let typed_base = material
        .base_texture()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_base_fallback = if !is_water_or_refract && typed_base.is_none() {
        parse_dollar_value(&vdf, &vdf_lower_base, "\"$basetexture\"")
            .map(|s| normalize_vtf_ref(&s))
            .filter(|s| !s.is_empty())
    } else {
        None
    };
    let base_texture = match typed_base.or(raw_base_fallback.as_deref()) {
        Some(texture) => texture,
        None => {
            let shader = parse_shader_name(&vdf);
            let water = matches!(material, vmt_parser::material::Material::Water(_))
                || shader_is_water(shader.as_deref(), &vdf_lower_base); // Water 无 $basetexture ⇒ 上游口径的半透明水色
            let refract = matches!(material, vmt_parser::material::Material::Refract(_))
                || shader_is_refract(shader.as_deref());
            if refract {
                let mut mat = load_refract_material(name, vmt_path, &vdf, bsp, options);
                mat.no_cull = mat.no_cull || material.no_cull();
                return Ok(mat);
            }
            if let Some((emissive_tex, emissive_rgb)) = parse_emissive_blend(&vdf) {
                let vdf_lower = vdf.to_ascii_lowercase();
                let explicit_alpha = parse_explicit_alpha(&vdf, &vdf_lower, Some(material.alpha()));
                let alpha01 = explicit_alpha.unwrap_or(1.0);
                let alpha_u8 = if explicit_alpha.is_some() {
                    (alpha01 * 255.0).round() as u8
                } else {
                    255
                };
                let texture_data = match load_texture_payload_bsp_ex(&emissive_tex, bsp, options, parse_animated_texture_fps(&vdf)) {
                    Ok((payload, vtf_flags, anim_info)) => {
                        let tex_name = match anim_info {
                            Some((frames, _)) => format!("{}#anim{}", emissive_tex, frames),
                            None => emissive_tex.clone(),
                        };
                        Some(TextureData {
                            name: tex_name,
                            payload,
                            vtf_flags,
                        })
                    }
                    Err(_) => options.fallback_texture_data(&[emissive_tex.as_str(), name], emissive_tex.clone(), 8),
                };
                let additive = parse_dollar_flag(&vdf, "$additive");
                let translucent = material.translucent() || parse_dollar_flag(&vdf, "$translucent") || alpha01 < 1.0;
                let no_cull = material.no_cull() || parse_dollar_flag(&vdf, "$nocull");
                return Ok(MaterialData {
                    name: name.to_string(),
                    path: vmt_path,
                    color: [emissive_rgb[0], emissive_rgb[1], emissive_rgb[2], alpha_u8],
                    texture_absent: texture_data.is_none(),
                    missing_texture_key: if texture_data.is_none() {
                        Some(emissive_tex.to_ascii_lowercase())
                    } else {
                        None
                    },
                    texture: texture_data,
                    translucent,
                    no_cull,
                    additive,
                    vertexalpha: parse_dollar_flag(&vdf, "$vertexalpha"),
                    unlit: true,
                    envmap_tint: parse_dollar_envmap(&vdf, [1.0, 1.0, 1.0]),
                    texture_scroll,
                    ..MaterialData::default()
                });
            }
            let vdf_lower = vdf.to_ascii_lowercase();
            let explicit_alpha = parse_explicit_alpha(&vdf, &vdf_lower, Some(material.alpha()));
            let alpha01 = explicit_alpha.unwrap_or(1.0);
            let color = if water {
                WATER_COLOR
            } else {
                let rgb = parse_vmt_color_tint(&vdf).unwrap_or([255, 255, 255]);
                let a = if explicit_alpha.is_some() { (alpha01 * 255.0).round() as u8 } else { 255 };
                [rgb[0], rgb[1], rgb[2], a]
            };
            let additive = parse_dollar_flag(&vdf, "$additive");
            let translucent = water || material.translucent() || parse_dollar_flag(&vdf, "$translucent") || alpha01 < 1.0;
            let no_cull = material.no_cull() || parse_dollar_flag(&vdf, "$nocull");
            let is_unlit = matches!(material, vmt_parser::material::Material::UnlitGeneric(_))
                || parse_shader_name(&vdf)
                    .map(|s| {
                        s.eq_ignore_ascii_case("unlitgeneric")
                            || s.eq_ignore_ascii_case("unlittwotexture")
                    })
                    .unwrap_or(false);
            return Ok(MaterialData {
                name: name.to_string(), path: vmt_path,
                color,
                texture: None,
                translucent,
                no_cull,
                additive,
                unlit: is_unlit,
                // 水面的 tint 缺省用 `WATER_DEFAULT_ENVMAP_TINT`（Source 的 `$reflectamount` 量级），
                // 其余材质保持 `$envmaptint` 缺省 `[1,1,1]`。
                envmap_tint: parse_dollar_envmap(
                    &vdf,
                    if water { WATER_DEFAULT_ENVMAP_TINT } else { [1.0, 1.0, 1.0] },
                ),
                // 水面参数：`Water` 着色器走这条通路（VMT 在包里时能读到 `$fogcolor` /
                // `$refractamount` / `$abovewater` …）。
                water: if water {
                    let mut w = parse_water_params(&vdf);
                    // 水深兜底：VMT 里没有 `$waterdepth` 时，从材质名尾巴的 `_depth_<n>` 读
                    // （VBSP 生成的 depth patch 命名，例 `dev/dev_water2_depth_192`）。
                    if w.water_depth.is_none() {
                        w.water_depth = depth_from_name(name);
                    }
                    Some(w)
                } else {
                    None
                },
                texture_scroll,
                ..MaterialData::default()
            });
        }
    };

    let glass = material.surface_prop() == Some("glass");
    // `$alphatest` 给了数但没给参考值 / 参考值越界时，`vmt_parser` 返还的
    // `alpha_test_reference` 落在 [0,1] 之外。glTF 的 `alphaCutoff` 是 [0,1] 的
    // **阈值语义**（`gltf_builder::push_material` 在无数值时用 0.5），
    // 直接透传越界值会把 `alpha = 254` 这类像素一并裁掉。
    // ⇒ 越界值（≥ 1.0 或 ≤ 0.0）一律归一到 0.5。
    let vdf_alpha_ref = parse_dollar_f32(&vdf, &vdf.to_ascii_lowercase(), "\"$alphatestreference\"")
        .filter(|&r| r > 0.0 && r < 1.0);
    let alpha_test = material
        .alpha_test()
        .map(|reference| {
            if let Some(explicit) = vdf_alpha_ref {
                explicit
            } else if reference >= 1.0 || reference <= 0.0 {
                0.5
            } else {
                reference
            }
        })
        .or_else(|| {
            if parse_dollar_flag(&vdf, "$alphatest") {
                Some(vdf_alpha_ref.unwrap_or(0.5))
            } else {
                None
            }
        });
    let vdf_lower = vdf.to_ascii_lowercase();
    let explicit_alpha = parse_explicit_alpha(&vdf, &vdf_lower, Some(material.alpha()));
    let alpha01 = explicit_alpha.unwrap_or(1.0);
    let translucent = material.translucent()
        || alpha01 < 1.0
        || (alpha_test.is_none() && parse_dollar_flag(&vdf, "$decal"));

    let animated_fps = parse_animated_texture_fps(&vdf);
    let mut animated_texture: Option<(u32, f32)> = None;
    // 尝试加载纹理，如果失败则使用默认材质数据
    let texture_data = match load_texture_payload_bsp_ex(base_texture, bsp, options, animated_fps) {
        Ok((payload, vtf_flags, anim_info)) => {
            animated_texture = anim_info;
            let tex_name = match anim_info {
                Some((frames, _)) => format!("{}#anim{}", base_texture, frames),
                None => base_texture.to_string(),
            };
            Some(TextureData {
                name: tex_name,
                payload,
                vtf_flags,
            })
        }
        Err(e) => {
            // ① pakfile 内没有这张 VTF（stock 贴图未打包）时查回退表，键依次是
            //    `$basetexture` 路径、材质名——铁丝网/格栅的镂空信息就在包里那张低清图上。
            // ② 必须在**这里**回退，而不是在外层 `Err` 分支：外层按材质名查表并返回
            //    `MaterialData::default()`，会把本 VMT 已解析到的
            //    `translucent` / `alpha_test` 一并丢掉（实机表现：镂空画成近黑实心块）；③ 半透明材质贴图拿不到时占位 alpha=51（BLEND+alpha=1 会把烟/雾画成白墙）。
            match options.fallback_texture_data(&[base_texture, name], base_texture.to_string(), 8) {
                Some(tex) => Some(tex),
                None => {
                    println!("Failed to load texture: {:?}, using default material", e);
                    None
                }
            }
        }
    };

    let transform = parse_texture_transform_key(&vdf, "$basetexturetransform").or_else(|| {
        material
            .base_texture_transform()
            .filter(|t| **t != vmt_parser::TextureTransform::default())
            .map(|t| UvTransform {
                center: [0.5, 0.5],
                scale: t.scale,
                rotate: t.rotate,
                translate: t.translate,
            })
            .filter(|t| !t.is_identity())
    });
    let transform2 = parse_texture_transform_key(&vdf, "$basetexturetransform2");
    let second_texture = load_second_texture(bsp, options, &vdf);
    let (blend_modulate, blend_modulate_is_base) = load_bsp_blend_modulate(bsp, options, &vdf, base_texture);
    let (seamless_scale, ssbump) = parse_wvt_surface_params(&vdf);
    let bumpmap = load_bsp_bumpmap(bsp, options, &vdf);
    let (detail, detail_texture) = load_bsp_detail(bsp, options, &vdf);
    let envmap_mask = parse_envmap_mask(&vdf);

    // 基色 alpha 通道的取值优先级：
    //   ① VMT 声明了 `$alpha < 1` ⇒ 直接用解析值（这是唯一"活"的数值来源，与有无贴图无关）；
    //   ② 没声明、但贴图本身带 alpha 通道 ⇒ 这里给 255，透明度交给贴图的 alpha 通道
    //      （glTF 的 `baseColorTexture.a` 会自然参与混合，不需要在 factor 上重复表达）；
    //   ③ 两者都没有、却声明了半透明 ⇒ 落到 [TRANSLUCENT_PLACEHOLDER_ALPHA] 占位。
    let alpha_u8 = if explicit_alpha.is_some() {
        (alpha01 * 255.0).round() as u8
    } else if (translucent | glass) && texture_data.is_none() {
        TRANSLUCENT_PLACEHOLDER_ALPHA
    } else {
        255
    };

    let color_tint = parse_vmt_color_tint(&vdf).unwrap_or([255, 255, 255]);
    let selfillum = parse_dollar_flag(&vdf, "$selfillum");
    let selfillum_tint = parse_dollar_rgb_f32(&vdf, "\"$selfillumtint\"");
    let vdf_lower = vdf.to_ascii_lowercase();
    let selfillum_mask = parse_dollar_value(&vdf, &vdf_lower, "\"$selfillummask\"")
        .map(|s| s.replace('\\', "/").trim_matches('/').to_string())
        .filter(|s| !s.is_empty());
    // `$selfillum 1` 无独立遮罩且基色贴图无透明镂空时，整个表面按自发光（全亮）处理，
    // 避免发光灯带/霓虹牌在暗影中被压黑；带遮罩或 alpha 变化时保留 `vbsp_selfillum` 进 extras。
    let full_selfillum = selfillum
        && selfillum_mask.is_none()
        && !texture_data
            .as_ref()
            .map(|t| t.has_alpha_holes())
            .unwrap_or(false);
    let additive = parse_dollar_flag(&vdf, "$additive");
    let is_unlit = full_selfillum
        || matches!(material, vmt_parser::material::Material::UnlitGeneric(_))
        || parse_shader_name(&vdf)
            .map(|s| {
                s.eq_ignore_ascii_case("unlitgeneric")
                    || s.eq_ignore_ascii_case("unlittwotexture")
                    || (s.eq_ignore_ascii_case("modulate") && additive)
            })
            .unwrap_or(false);

    Ok(MaterialData {
        color: [color_tint[0], color_tint[1], color_tint[2], alpha_u8],
        name: name.to_string(),
        path: vmt_path,
        texture_absent: texture_data.is_none(),
        missing_texture_key: if texture_data.is_none() {
            Some(base_texture.replace('\\', "/").trim_matches('/').to_ascii_lowercase())
        } else {
            None
        },
        texture: texture_data,
        basetexture2: second_texture,
        blend_modulate,
        blend_modulate_is_base,
        seamless_scale,
        ssbump,
        alpha_test,
        translucent: translucent | glass,
        no_cull: material.no_cull() || parse_dollar_flag(&vdf, "$nocull"),
        // 加色混合：`vmt_parser 0.2.1` 的 UnlitGeneric 不解析 `$additive`，按原文扫。
        // 典型用例 `project_tendies/tendies_endsmoke`：Source 里是加法滚动的烟幕，
        // 按普通 alpha 混合会画成一堵白墙（boreas 光柱旁那根白柱）。
        additive,
        vertexalpha: parse_dollar_flag(&vdf, "$vertexalpha"),
        window_imposter: None,
        texture_scroll,
        sine_alpha,
        transform,
        transform2,
        animated_texture,
        envmap_tint: parse_dollar_envmap(&vdf, [1.0, 1.0, 1.0]),
        wireframe: false,
        unlit: is_unlit,
        // 有 `$basetexture` 的材质不是水面（`Water` 着色器走上面的无 basetexture 分支）。
        water: None,
        refract: None,
        refract_normal: None,
        bumpmap,
        detail,
        detail_texture,
        envmap_mask,
        selfillum,
        selfillum_tint,
        selfillum_mask,
    })
}

fn load_texture_payload_bsp(
    name: &str,
    bsp: &Bsp,
    options: &ConvertOptions,
) -> Result<(TexturePayload, u32), Error> {
    let (payload, flags, _) = load_texture_payload_bsp_ex(name, bsp, options, None)?;
    Ok((payload, flags))
}

fn load_texture_payload_bsp_ex(
    name: &str,
    bsp: &Bsp,
    options: &ConvertOptions,
    animated_fps: Option<f32>,
) -> Result<(TexturePayload, u32, Option<(u32, f32)>), Error> {
    let vtf_data = find_vtf_bytes(name, bsp)?;
    let vtf_flags = crate::texture_utils::read_vtf_flags(&vtf_data);

    if options.probe_only {
        if !vtf_loadable(&vtf_data) {
            return Err(Error::Other("探针：VTF 解不出来".into()));
        }
        return Ok((TexturePayload::Image(DynamicImage::new_rgba8(1, 1)), vtf_flags, None));
    }

    if let Some(fps) = animated_fps {
        if let Some((strip, used_frames)) =
            crate::texture_utils::decode_vtf_filmstrip(&vtf_data, 32, 4096)
        {
            let final_img = if options.texture_scale != 1.0 {
                let sw = ((strip.width() as f32 * options.texture_scale).round() as u32).max(1);
                let single_h = ((strip.height() / used_frames) as f32 * options.texture_scale).round() as u32;
                let sh = single_h.max(1) * used_frames;
                strip.resize_exact(sw, sh, FilterType::CatmullRom)
            } else {
                strip
            };
            return Ok((
                TexturePayload::Image(final_img),
                vtf_flags,
                Some((used_frames, fps)),
            ));
        }
    }

    if options.texture_scale == 1.0 {
        if let Some(dxt) = crate::texture_utils::dxt::extract_vtf_dxt(&vtf_data) {
            return Ok((TexturePayload::Dxt(dxt), vtf_flags, None));
        }
    }

    let image = decode_vtf_image(&vtf_data)?;

    if options.texture_scale != 1.0 {
        Ok((
            TexturePayload::Image(image.resize(
                (image.width() as f32 * options.texture_scale) as u32,
                (image.height() as f32 * options.texture_scale) as u32,
                FilterType::CatmullRom,
            )),
            vtf_flags,
            None,
        ))
    } else {
        Ok((TexturePayload::Image(image), vtf_flags, None))
    }
}

/// 在 BSP 的 pakfile 内加载并解码一张 VTF，是 `load_material_bsp` 的贴图步骤。
///
/// 返回：解码后的图像；`options.texture_scale` 不为 `1.0` 时按该倍数重采样
/// （`FilterType::CatmullRom`，宽高各自乘倍数后截断为 `u32`），恰为 `1.0` 时返回原图。
///
/// 失败情形：4 条候选路径（原名、全小写、全大写、`/` 换成 `_`，前缀 `materials/`、
/// 后缀 `.vtf`）全不命中 → `Error::Other` 文本列出全部试过的路径；
/// VTF 头解析失败或 mip 0 解码失败 → `Error::VtfError`。
/// 只解 mip 0，不做 VTF 内嵌低清图回退（那是调用方查回退表的事）。
fn load_texture_bsp(
    name: &str,
    bsp: &Bsp,
    options: &ConvertOptions,
) -> Result<DynamicImage, Error> {
    let vtf_data = find_vtf_bytes(name, bsp)?;

    // 探针模式（`ConvertOptions::probe_only`）：只回答「能不能解」，不产出像素 —— 可解时给一张
    // 1×1 占位图，不可解时照旧 `Err`，于是 `texture_absent` 的判定与真解码完全一致。调用点只有
    // `mosaic/manifest.rs` 的 `collect_missing_textures`；渲染路径不得开这个开关。
    if options.probe_only {
        if !vtf_loadable(&vtf_data) {
            return Err(Error::Other("探针：VTF 解不出来".into()));
        }
        return Ok(DynamicImage::new_rgba8(1, 1));
    }

    // 两条 VTF 解码路径：外部 `vtf` crate 与 `texture_utils` 是两套独立实现，判定可能不一致。
    // `decode_vtf_image` 对外部 crate 有通道序缺陷或缺失的格式优先走本仓，其余 crate 优先、失败退本仓；
    // `into_rgba8()` 重建精确容器（crate 的 Rgb8 变体多 25% 容量会让 PNG 编码 panic）。
    let image = decode_vtf_image(&vtf_data)?;

    if options.texture_scale != 1.0 {
        Ok(image.resize(
            (image.width() as f32 * options.texture_scale) as u32,
            (image.height() as f32 * options.texture_scale) as u32,
            FilterType::CatmullRom,
        ))
    } else {
        Ok(image)
    }
}

/// VTF 查找候选：正斜杠与反斜杠两种分隔符各试原态 / 小写 / 大写 / 分隔符换下划线。
/// 部分地图 pakfile 的 VTF 条目名本身保留 Windows 反斜杠，而 VMT 引用解析后已转 `/`，
/// 或反过来；`Packfile::get` 只做 exact 与小写索引查找，不归一分隔符，所以两种都要试。
fn vtf_candidate_paths(name: &str) -> Vec<String> {
    let slash = normalize_vtf_ref(name);
    let backslash = slash.replace('/', "\\");
    let mut out: Vec<String> = Vec::new();
    for form in [slash.as_str(), backslash.as_str()] {
        if form.is_empty() {
            continue;
        }
        for candidate in [
            format!("materials/{}.vtf", form),
            format!("materials/{}.vtf", form.to_lowercase()),
            format!("materials/{}.vtf", form.to_uppercase()),
            format!("materials/{}.vtf", form.replace(['/', '\\'], "_")),
        ] {
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

/// 在 pakfile 里按正反斜杠各 4 条候选路径找这张贴图的 VTF 字节。
///
/// 与解码分开，是为了让探针路径（只判可解、不解像素）与真解码共用同一套路径口径 ——
/// 两份实现一定会漂移。
fn find_vtf_bytes(name: &str, bsp: &Bsp) -> Result<Vec<u8>, Error> {
    let name = normalize_vtf_ref(name);
    let possible_paths = vtf_candidate_paths(&name);

    // 逐个尝试上面的候选路径
    possible_paths
        .iter()
        .find_map(|path| {
            match bsp.pack.get(path) {
                Ok(Some(data)) => Some(data),
                _ => None,
            }
        })
        .ok_or_else(|| {
            let paths_str = possible_paths.join(", ");
            Error::Other(format!("Can't find VTF file in BSP. Tried: {}", paths_str))
        })
}

/// 这张 VTF **能不能解出来**（`true` = 能）。用于探针路径，通常**不解像素**。
///
/// 快路：本仓 `texture_utils` 能解析头部 + 该格式在 `decode` 的解码臂表内 + 第 0 帧落在字节内。
/// 这三条成立时 `decode` 必成 —— 第三条由 `get_frame` 自身的边界检查保证。
///
/// 慢路：快路判否时**真解一次**，结论与 [`load_texture_bsp`] 完全一致。这条兜底是必需的，否则会
/// 引入假阴性：`vtf` crate 认而本仓不认的格式、头部与数据不符的截断文件，
/// 都只在真解时暴露。
fn vtf_loadable(vtf_data: &[u8]) -> bool {
    if let Ok(vtf) = crate::texture_utils::from_bytes(vtf_data) {
        if has_decode_arm(vtf.highres_image.format) {
            return vtf.highres_image.get_frame(0).is_ok();
        }
    }
    let crate_try = vtf::vtf::VTF::read(vtf_data).and_then(|v| {
        Ok(DynamicImage::ImageRgba8(v.highres_image.decode(0)?.into_rgba8()))
    });
    crate_try
        .or_else(|e| decode_vtf_by_texture_utils(vtf_data, e))
        .is_ok()
}

/// `texture_utils::image` 的 `decode` 有分支的格式（17 个）。
///
/// **保守方向**：将来给 `decode` 新增解码臂而这里没跟上时，那个格式会走慢路（真解一次）——
/// 结论仍然正确，只是慢一些；**不会**把「能解」误判成「不能解」。
fn has_decode_arm(f: crate::texture_utils::image::ImageFormat) -> bool {
    use crate::texture_utils::image::ImageFormat as F;
    matches!(
        f,
        F::Dxt1
            | F::Dxt1Onebitalpha
            | F::Dxt3
            | F::Dxt5
            | F::Rgba8888
            | F::Rgb888
            | F::Bgr888
            | F::Bgra8888
            | F::Bgrx8888
            | F::Abgr8888
            | F::Argb8888
            | F::Ia88
            | F::Bgra4444
            | F::I8
            | F::Uv88
            | F::Rgb565
            | F::Rgba16161616f
    )
}

/// 从未被 `vmt_parser` 建模的 VMT 文本里取 `$basetexture2`（`WorldVertexTransition` 的第二贴图名）。
///
/// 扫描方式与 [`parse_dollar_color`] 同一套：在**小写副本**里定位 `"$basetexture2"`，再按同一
/// 字节偏移切原文，取紧随其后的第一对引号内的值。只做扁平扫描，不处理注释与嵌套块。
fn parse_dollar_basetexture2(vdf: &str) -> Option<String> {
    let (cleaned, lower) = strip_comments_and_nested(vdf);
    parse_dollar_value(&cleaned, &lower, "\"$basetexture2\"").map(str::to_string)
}

/// 加载 `$basetexture2` 指向的 VTF，供 `MaterialData::basetexture2` 使用。
///
/// 失败路径与第一贴图同策：pakfile 内没有该 VTF 时查 `options.missing_fallback` 回退表，仍无则
/// 返回 `None`（只用第一贴图；不额外报错、不阻断材质加载）。
fn load_second_texture(bsp: &Bsp, options: &ConvertOptions, vdf: &str) -> Option<TextureData> {
    let name = parse_dollar_basetexture2(vdf)?;
    match load_texture_payload_bsp(&name, bsp, options) {
        Ok((payload, vtf_flags)) => Some(TextureData { name, payload, vtf_flags }),
        Err(_) => options.fallback_texture_data(&[name.as_str()], name.clone(), 8),
    }
}


/// 解析 Source `WindowImposter` 假天空盒材质（如 `fakeskybox/mrmoon/mr_moon`、`fakeskybox/sepiasky`）：
/// 从 VMT 读取 `$envmap` 指定的 6 面 cubemap VTF，解码为横向 PNG 条带供渲染端按视线方向采样。
fn load_window_imposter_material(
    name: &str,
    vmt_path: String,
    vdf: &str,
    bsp: &Bsp,
) -> MaterialData {
    let mut envmap_path: Option<String> = None;
    for raw in vdf.split(['\n', '\r']) {
        let line = match raw.find("//") {
            Some(i) => &raw[..i],
            None => raw,
        }
        .trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(k) = parts.next() else { continue };
        if k.trim_matches('"').eq_ignore_ascii_case("$envmap") {
            if let Some(rest) = line.get(k.len()..) {
                let v = rest.trim().trim_matches('"').replace('\\', "/");
                let v = v.trim_matches('/').to_string();
                if !v.is_empty() && !v.eq_ignore_ascii_case("env_cubemap") {
                    envmap_path = Some(v);
                    break;
                }
            }
        }
    }

    let strip_png = envmap_path.as_deref().and_then(|env_name| {
        let vtf_bytes = find_vtf_bytes(env_name, bsp).ok()?;
        let (size, strip_rgba) =
            crate::bsp_to_gltf_core::cubemaps::decode_cubemap_strip_raw(&vtf_bytes, 2048, 512)?;
        let mut png_buf = Vec::new();
        let enc = image::codecs::png::PngEncoder::new(&mut png_buf);
        use image::ImageEncoder;
        enc.write_image(&strip_rgba, size * 6, size, image::ColorType::Rgba8.into())
            .ok()?;
        Some((size, png_buf))
    });

    MaterialData {
        name: name.to_string(),
        path: vmt_path,
        unlit: true,
        window_imposter: strip_png,
        ..MaterialData::default()
    }
}

/// 统一 VTF 解码入口：外部 `vtf` crate 存在通道序缺陷或缺失的格式
/// （`Bgr888` 不交换 B↔R 会导致红橙反蓝；`Bgrx8888` / `Bgra8888` / `Abgr8888` / `Argb8888` /
/// `Rgb565` / `Rgba16161616f` 走本仓实现）优先走本仓 `texture_utils`，其余格式 crate 优先、失败回落本仓。
///
/// crate 的 `Ok` 分支经 `into_rgba8()` 重建精确容器：crate 的未压缩格式会返回
/// 「Rgb8 变体 + 多 25% 容量」的容器，PNG 编码按 `color()` 算期望长度会触发断言 panic。
fn decode_vtf_image(vtf_data: &[u8]) -> Result<DynamicImage, Error> {
    use crate::texture_utils::image::ImageFormat as F;
    if let Ok(vtf) = crate::texture_utils::from_bytes(vtf_data) {
        if matches!(
            vtf.highres_image.format,
            F::Bgr888
                | F::Bgrx8888
                | F::Bgra8888
                | F::Abgr8888
                | F::Argb8888
                | F::Rgb565
                | F::Rgba16161616f
        ) {
            if let Ok(img) = vtf.highres_image.decode(0) {
                return Ok(DynamicImage::ImageRgba8(img.into_rgba8()));
            }
        }
    }
    let crate_try = vtf::vtf::VTF::read(vtf_data)
        .and_then(|vtf| Ok(DynamicImage::ImageRgba8(vtf.highres_image.decode(0)?.into_rgba8())));
    crate_try.or_else(|e| decode_vtf_by_texture_utils(vtf_data, e))
}

/// `vtf` crate 解不开时的兜底：改用本仓 `texture_utils` 解码（认 `Ia88` / `Bgra4444` 等 crate 不认的格式）。
///
/// `texture_utils::Error` 没实现到本模块 `Error` 的 `From`，故两处都显式转 `Error::Other`。
fn decode_vtf_by_texture_utils<E: std::fmt::Debug>(
    vtf_data: &[u8],
    crate_err: E,
) -> Result<DynamicImage, Error> {
    let vtf = crate::texture_utils::from_bytes(vtf_data)
        .map_err(|e| Error::Other(format!("两条 VTF 解码路径均失败（crate: {:?}；本仓: {:?}）", crate_err, e)))?;
    vtf.highres_image
        .decode(0)
        .map_err(|e| Error::Other(format!("两条 VTF 解码路径均失败（本仓解码: {:?}）", e)))
}

#[cfg(test)]
mod tests {
    use super::{parse_refract_params, parse_texture_scroll, parse_water_params};

    #[test]
    fn patch_insert_preserves_waterdepth_while_stripping_dx80() {
        let vmt = r#"
"patch"
{
    "include" "materials/dev/dev_water2.vmt"
    "insert"
    {
        "$waterdepth" "192"
    }
}
"Water"
{
    Water_DX80
    {
        "$reflectamount" "2.5"
    }
    "$fogcolor" "{22 20 10}"
    "$reflectamount" ".75"
}
"#;
        let w = parse_water_params(vmt);
        assert_eq!(w.water_depth, Some(192.0));
        assert!((w.reflect_amount - 0.75).abs() < 1e-4);
        assert!((w.fog_color[0] - 22.0 / 255.0).abs() < 1e-4);
    }

    #[test]
    fn parses_unquoted_and_quoted_texture_scroll() {
        let unquoted = r#"
"Refract"
{
    "$normalmap" "Watersource/waterfall/WaterfallSOFT_1024_NRM_CLEAR"
    "$refractamount" ".085"
    "$bluramount" "1"
    Proxies
    {
        TextureScroll
        {
            texturescrollvar $bumpTransform
            texturescrollrate 1.3
            texturescrollangle 270.00
        }
    }
}
"#;
        let scroll = parse_texture_scroll(unquoted).expect("scroll");
        assert!(scroll[0].abs() < 1e-4);
        assert!((scroll[1] + 1.3).abs() < 1e-4);

        let (refract, norm) = parse_refract_params(unquoted);
        assert_eq!(norm.as_deref(), Some("Watersource/waterfall/WaterfallSOFT_1024_NRM_CLEAR"));
        assert!((refract.refract_amount - 0.085).abs() < 1e-4);
        assert!((refract.blur_amount - 1.0).abs() < 1e-4);
        assert!((refract.scroll[1] + 1.3).abs() < 1e-4);
    }

    #[test]
    fn parses_sky_gradient_ramp_as_texture_scroll() {
        let vmt = r#"
"UnlitGeneric" {
    "$basetexture" "models/dreams/skydomegradientsmall/mazskygrad"
    Proxies {
        "LinearRamp" { "rate" "0.1" "resultVar" "$time" }
        TextureTransform { "translateVar" "$offset" "resultVar" "$basetexturetransform" }
    }
}
"#;
        let scroll = parse_texture_scroll(vmt).expect("sky gradient ramp");
        assert!((scroll[0] - 0.1).abs() < 1e-5);
        assert_eq!(scroll[1], 0.0);
    }

    #[test]
    fn parses_unquoted_sine_alpha_for_skyclouds() {
        let vmt = r#"
"UnlitGeneric" {
    "$basetexture" "surreal/skyclouds"
    Proxies {
        Sine {
            "sineperiod" "10"
            "sinemin" "1"
            "sinemax" "-1"
            "resultvar" "$alpha"
        }
    }
}
"#;
        let p = super::parse_sine_alpha(vmt).expect("sine alpha");
        assert!((p.period - 10.0).abs() < 1e-5);
        assert_eq!(p.min, 1.0);
        assert_eq!(p.max, -1.0);
        assert_eq!(p.phase, 0.0);
    }


    #[test]
    fn parses_wvt_seamless_scale_and_ssbump_ignoring_comments() {
        let vmt = r#"
"WorldVertexTransition"
{
    "$basetexture" "surf_lt_alpine/alpine_rock01"
    "$bumpmap" "surf_lt_alpine/alpine_rock01_normal"
    "$basetexture2" "surf_lt_alpine/alpine_snow01"
    //"$seamless_scale" 0.000390625
    "$seamless_scale" 0.00078125
    "$blendmodulatetexture" "surf_lt_alpine/alpine_rock01"
    "$ssbump" "1"
}
"#;
        let (scale, ssbump) = super::parse_wvt_surface_params(vmt);
        assert!(ssbump);
        assert!((scale.expect("seamless_scale") - 0.00078125).abs() < 1e-7);
    }

    /// 基名索引：基名唯一才给键（含无斜杠的裸文件名），歧义/未命中返回 `None`；空表也安全。
    #[test]
    fn fallback_stem_index_only_matches_unique_stems() {
        use std::collections::HashMap;

        let mut table: HashMap<String, String> = HashMap::new();
        table.insert("materials/foo/water.vmt".to_string(), "AAAA".to_string());
        table.insert("materials/bar/water.vmt".to_string(), "BBBB".to_string());
        table.insert("materials/baz/unique.vmt".to_string(), "CCCC".to_string());
        table.insert("bare.vmt".to_string(), "DDDD".to_string());

        let stems = super::FallbackStemIndex::build(&table);
        assert_eq!(
            stems.key_for_stem("unique.vmt"),
            Some("materials/baz/unique.vmt")
        );
        assert_eq!(stems.key_for_stem("bare.vmt"), Some("bare.vmt"));
        // 同一基名对应多条回退键 => 歧义，不赌一张错的贴图。
        assert_eq!(stems.key_for_stem("water.vmt"), None);
        assert_eq!(stems.key_for_stem("missing.vmt"), None);

        let empty = super::FallbackStemIndex::build(&HashMap::new());
        assert_eq!(empty.key_for_stem("anything.vmt"), None);
    }

    #[test]
    fn parse_shader_name_supports_quoted_and_unquoted_headers() {
        assert_eq!(
            super::parse_shader_name("// comment\nModulate\n{\n\t$basetexture \"lody/rainbow\"\n}").as_deref(),
            Some("Modulate")
        );
        assert_eq!(
            super::parse_shader_name("Refract { $bumpmap \"dev/water_dudv\" }").as_deref(),
            Some("Refract")
        );
        assert_eq!(
            super::parse_shader_name("\"UnlitGeneric\" { \"$basetexture\" \"foo/bar\" }").as_deref(),
            Some("UnlitGeneric")
        );
        assert_eq!(super::parse_shader_name("$basetexture \"foo\""), None);
    }

    #[test]
    fn parse_emissive_blend_extracts_texture_and_hdr_scaled_tint() {
        let glowypink = r#"
VertexLitGeneric
{
    $emissiveblendenabled 1
    $emissiveblendbasetexture "glow/white"
    $emissiveblendtint "[0.961 0.662 0.722]"
    $emissiveblendstrength 0.2
}
"#;
        let (tex, rgb) = super::parse_emissive_blend(glowypink).expect("glowypink");
        assert_eq!(tex, "glow/white");
        assert_eq!(rgb, [49, 34, 37]);

        let saytglow = r#"
VertexLitGeneric
{
    $emissiveblendenabled 1
    $emissiveblendbasetexture "sayt/pridedecal"
    $emissiveblendtint "[0.8 0.2 1.92]"
    $emissiveblendstrength 0.4
}
"#;
        let (tex2, rgb2) = super::parse_emissive_blend(saytglow).expect("saytglow");
        assert_eq!(tex2, "sayt/pridedecal");
        assert_eq!(rgb2, [82, 20, 196]);
    }

    #[test]
    fn parse_explicit_alpha_preserves_zero() {
        let vmt_zero = "UnlitGeneric { $basetexture \"tools/toolsplayerclip\" $alpha 0 }";
        assert_eq!(
            super::parse_explicit_alpha(vmt_zero, &vmt_zero.to_ascii_lowercase(), Some(1.0)),
            Some(0.0)
        );
        let vmt_none = "UnlitGeneric { $basetexture \"dev/dev_measurewall01\" }";
        assert_eq!(
            super::parse_explicit_alpha(vmt_none, &vmt_none.to_ascii_lowercase(), Some(1.0)),
            None
        );
    }

    #[test]
    fn include_paths_collapse_slashes_and_keep_package_materials_prefix() {
        let dual = super::include_candidate_paths("materials//GLASS2.vmt");
        assert!(dual.contains(&"materials/glass2.vmt".to_string()));
        assert_eq!(super::include_fallback_key("materials//GLASS2.vmt"), "glass2");

        let nested = super::include_candidate_paths("materials/materials/metal/METALGRATE_001C_T.vmt");
        assert_eq!(nested[0], "materials/materials/metal/METALGRATE_001C_T.vmt");
        assert!(nested.iter().any(|p| p == "materials/metal/metalgrate_001c_t.vmt"));
        assert_eq!(
            super::include_fallback_key("materials/materials/metal/METALGRATE_001C_T.vmt"),
            "metal/metalgrate_001c_t"
        );

        let backslash = super::include_candidate_paths("materials\\surf_movisum\\GridBase_Diffuse.vmt");
        assert!(backslash.iter().any(|p| p == "materials/surf_movisum/gridbase_diffuse.vmt"));
    }

    #[test]
    fn vtf_paths_cover_backslash_package_entries() {
        let candidates = super::vtf_candidate_paths("RealWorldTextures2\\Roof\\roof_07");
        assert!(candidates.contains(&"materials/realworldtextures2\\roof\\roof_07.vtf".to_string()));
        assert!(candidates.contains(&"materials/realworldtextures2/roof/roof_07.vtf".to_string()));
        assert!(candidates.contains(&"materials/REALWORLDTEXTURES2\\ROOF\\ROOF_07.vtf".to_string()));
        assert!(candidates.contains(&"materials/RealWorldTextures2_Roof_roof_07.vtf".to_string()));
    }

    #[test]
    fn include_paths_strip_materials_prefix_case_insensitively() {
        let upper = super::include_candidate_paths("Materials/Foo.vmt");
        assert!(upper.contains(&"materials/Foo.vmt".to_string()));
        assert!(upper.contains(&"materials/foo.vmt".to_string()));
        assert!(!upper.iter().any(|p| p == "materials/materials/foo.vmt"));
        assert_eq!(super::include_fallback_key("Materials/Foo.vmt"), "foo");
        assert_eq!(super::include_fallback_key("MATERIALS\\Metal\\Bar.VMT"), "metal/bar");
        assert_eq!(super::include_fallback_key("materials/Materials/Metal/Baz.vmt"), "metal/baz");

        let nested = super::include_candidate_paths("Materials/Materials/Metal/Bar.vmt");
        assert_eq!(nested[0], "materials/Materials/Metal/Bar.vmt");
        assert!(nested.contains(&"materials/materials/metal/bar.vmt".to_string()));
        assert!(nested.contains(&"materials/metal/bar.vmt".to_string()));
    }

    /// 造一份只含根节点/单叶与指定 pakfile 条目的最小 BSP，让材质加载测试走真实 `Bsp::read`。
    fn synthetic_bsp(files: &[(&str, &[u8])]) -> crate::vbsp::Bsp {
        use std::io::{Cursor, Write};

        const HEADER_SIZE: usize = 8 + 64 * 16;
        const L_ENTITIES: usize = 0;
        const L_PLANES: usize = 1;
        const L_NODES: usize = 5;
        const L_LEAVES: usize = 10;
        const L_GAMELUMP: usize = 35;
        const L_PAKFILE: usize = 40;

        fn push_lump(
            directory: &mut [(u32, u32, u32, u32); 64],
            body: &mut Vec<u8>,
            index: usize,
            bytes: &[u8],
            version: u32,
        ) {
            const HEADER_SIZE: usize = 8 + 64 * 16;
            assert_eq!(directory[index].1, 0, "lump {index} already filled");
            let offset = HEADER_SIZE + body.len();
            directory[index] = (offset as u32, bytes.len() as u32, version, 0);
            body.extend_from_slice(bytes);
        }

        // 材质加载只用到 pakfile；Bsp::read 仍要求实体、平面、节点、叶与 sprp game lump 齐全。
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::FileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, bytes) in files {
            zip.start_file(*name, options).expect("start zip entry");
            zip.write_all(bytes).expect("write zip entry");
        }
        let zip_bytes = zip.finish().expect("finish zip").into_inner();

        let mut directory = [(0u32, 0u32, 0u32, 0u32); 64];
        let mut body: Vec<u8> = Vec::new();
        push_lump(
            &mut directory,
            &mut body,
            L_ENTITIES,
            b"{\n\"classname\" \"worldspawn\"\n}\n",
            0,
        );

        let mut plane = Vec::new();
        for value in [0.0f32, 0.0, 1.0, 0.0] {
            plane.extend_from_slice(&value.to_le_bytes());
        }
        plane.extend_from_slice(&0i32.to_le_bytes());
        push_lump(&mut directory, &mut body, L_PLANES, &plane, 0);

        let mut node = Vec::new();
        node.extend_from_slice(&0i32.to_le_bytes());
        node.extend_from_slice(&(-1i32).to_le_bytes());
        node.extend_from_slice(&(-1i32).to_le_bytes());
        node.resize(32, 0);
        push_lump(&mut directory, &mut body, L_NODES, &node, 0);

        push_lump(&mut directory, &mut body, L_LEAVES, &[0u8; 32], 0);

        // sprp 静态道具 game lump：一个空目录条目，载荷是 dict/leaf/props 三个零计数。
        let sprp_offset = HEADER_SIZE + body.len() + 20;
        let mut game_lump = Vec::new();
        game_lump.extend_from_slice(&1i32.to_le_bytes());
        game_lump.extend_from_slice(&i32::from_be_bytes(*b"sprp").to_le_bytes());
        game_lump.extend_from_slice(&0u16.to_le_bytes());
        game_lump.extend_from_slice(&10u16.to_le_bytes());
        game_lump.extend_from_slice(&(sprp_offset as i32).to_le_bytes());
        game_lump.extend_from_slice(&12i32.to_le_bytes());
        push_lump(&mut directory, &mut body, L_GAMELUMP, &game_lump, 10);
        body.extend_from_slice(&[0u8; 12]);

        push_lump(&mut directory, &mut body, L_PAKFILE, &zip_bytes, 0);

        let mut out = Vec::with_capacity(HEADER_SIZE + body.len());
        out.extend_from_slice(b"VBSP");
        out.extend_from_slice(&20u32.to_le_bytes());
        for (offset, length, version, ident) in directory {
            out.extend_from_slice(&offset.to_le_bytes());
            out.extend_from_slice(&length.to_le_bytes());
            out.extend_from_slice(&version.to_le_bytes());
            out.extend_from_slice(&ident.to_le_bytes());
        }
        out.extend_from_slice(&body);
        crate::vbsp::Bsp::read(&out).expect("synthetic BSP should parse")
    }

    /// 1×1 的 7.1 Bgr888 VTF：头字段实写 63 字节，偏移按头声明的 64 取高清图起点。
    fn tiny_bgr888_vtf() -> Vec<u8> {
        use crate::texture_utils::image::ImageFormat;
        use crate::texture_utils::vtf::{ResourceList, VTFHeader};

        let header = VTFHeader {
            signature: VTFHeader::SIGNATURE,
            version: [7, 1],
            header_size: 64,
            width: 1,
            height: 1,
            flags: 0,
            frames: 1,
            first_frame: 0,
            reflectivity: [0.0; 3],
            bumpmap_scale: 1.0,
            highres_image_format: ImageFormat::Bgr888,
            mipmap_count: 1,
            lowres_image_format: ImageFormat::Dxt1,
            lowres_image_width: 0,
            lowres_image_height: 0,
            depth: 1,
            resources: ResourceList::empty(),
        };
        let mut bytes = Vec::new();
        header.write(&mut bytes).expect("write VTF header");
        bytes.resize(64, 0);
        bytes.extend_from_slice(&[0x10, 0x20, 0x30]);
        bytes
    }

    const PATCH_UPPER_INCLUDE: &str = r#"
"patch"
{
    "include" "Materials/Foo.vmt"
    "replace"
    {
        "$envmaptint" "[0.5 0.5 0.5]"
    }
}
"#;

    const FOO_PARENT_VMT: &str = r#"
"LightmappedGeneric"
{
    "$basetexture" "textures/foo"
}
"#;

    #[test]
    fn uppercase_materials_include_loads_parent_from_pak_candidate() {
        let vtf = tiny_bgr888_vtf();
        let bsp = synthetic_bsp(&[
            ("materials/maps/test/patch.vmt", PATCH_UPPER_INCLUDE.as_bytes()),
            ("materials/foo.vmt", FOO_PARENT_VMT.as_bytes()),
            ("materials/textures/foo.vtf", &vtf),
        ]);
        let options = crate::bsp_to_gltf_core::ConvertOptions::default();
        let material = super::load_material_bsp("maps/test/patch", &[], &bsp, &options)
            .expect("uppercase Materials/ include should hit the lowercase pak entry");
        assert_eq!(material.name, "maps/test/patch");
        assert_eq!(material.path, "materials/maps/test/patch.vmt");
        assert!(material.texture.is_some(), "parent $basetexture should load");
        assert!(material.water.is_none());
    }

    #[test]
    fn uppercase_materials_include_resolves_fallback_key_without_prefix() {
        let vtf = tiny_bgr888_vtf();
        let bsp = synthetic_bsp(&[
            ("materials/maps/test/patch.vmt", PATCH_UPPER_INCLUDE.as_bytes()),
            ("materials/textures/foo.vtf", &vtf),
        ]);
        let mut options = crate::bsp_to_gltf_core::ConvertOptions::default();
        options
            .vmt_fallback
            .insert("foo".to_string(), FOO_PARENT_VMT.to_string());
        let material = super::load_material_bsp("maps/test/patch", &[], &bsp, &options)
            .expect("fallback entry 'foo' should satisfy the uppercase Materials/ include");
        assert!(material.texture.is_some(), "parent $basetexture should load");
        assert!(material.water.is_none());
    }

    #[test]
    fn missing_include_fails_instead_of_loading_patch_as_unparsed_material() {
        let vtf = tiny_bgr888_vtf();
        let patch = r#"
"patch"
{
    "include" "Materials/Missing.vmt"
    "replace"
    {
        "$basetexture" "textures/foo"
    }
}
"#;
        let bsp = synthetic_bsp(&[
            ("materials/maps/test/patch.vmt", patch.as_bytes()),
            ("materials/textures/foo.vtf", &vtf),
        ]);
        let mut options = crate::bsp_to_gltf_core::ConvertOptions::default();
        // 带包前缀的旧键不该被拼出来；拼错会让缺失的 include 悄悄命中这份母材质。
        options.vmt_fallback.insert(
            "materials/missing".to_string(),
            FOO_PARENT_VMT.to_string(),
        );
        let err = super::load_material_bsp("maps/test/patch", &[], &bsp, &options)
            .err()
            .expect("missing include must fail the material load");
        assert!(
            err.to_string().contains("Can't find file in BSP"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn unparsed_water_fallback_keeps_basetexture_and_colors_plain_water() {
        let vtf = tiny_bgr888_vtf();
        let water_with_base = r#"
"Water2"
{
    "$basetexture" "textures/water"
}
"#;
        let plain_water = r#"
"Water2"
{
    "$abovewater" "1"
}
"#;
        let bsp = synthetic_bsp(&[
            ("materials/maps/test/water2_base.vmt", water_with_base.as_bytes()),
            ("materials/maps/test/water2_plain.vmt", plain_water.as_bytes()),
            ("materials/textures/water.vtf", &vtf),
        ]);
        let options = crate::bsp_to_gltf_core::ConvertOptions::default();

        let textured = super::load_material_bsp("maps/test/water2_base", &[], &bsp, &options)
            .expect("unparsed water with $basetexture should load");
        assert!(textured.texture.is_some(), "unparsed fallback must keep $basetexture");
        assert!(textured.water.is_none());
        assert_eq!(textured.color, [255, 255, 255, 255]);
        assert!(!textured.translucent);

        let plain = super::load_material_bsp("maps/test/water2_plain", &[], &bsp, &options)
            .expect("unparsed water without $basetexture should load");
        assert!(plain.texture.is_none());
        assert!(plain.water.is_some());
        assert_eq!(plain.color, super::WATER_COLOR);
        assert!(plain.translucent);
    }

    #[test]
    fn typed_water_material_path_is_unaffected_by_unparsed_fallback() {
        let vtf = tiny_bgr888_vtf();
        let typed_water = r#"
"Water"
{
    "$basetexture" "textures/water"
}
"#;
        let bsp = synthetic_bsp(&[
            ("materials/maps/test/typed_water.vmt", typed_water.as_bytes()),
            ("materials/textures/water.vtf", &vtf),
        ]);
        let options = crate::bsp_to_gltf_core::ConvertOptions::default();
        let material = super::load_material_bsp("maps/test/typed_water", &[], &bsp, &options)
            .expect("typed water should still take the parser path");
        assert!(material.texture.is_some(), "typed water keeps its $basetexture");
        assert!(material.water.is_none());
        assert!(material.translucent);
        assert!(material.no_cull);
    }
}
