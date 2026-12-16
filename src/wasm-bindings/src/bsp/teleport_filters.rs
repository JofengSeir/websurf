//! 传送名门控（`filter_activator_name`）静态解析：`glb` / `debug-tools` 两条导出路径共用。
//!
//! 两条导出路径（`glb` 与 `debug-tools`）都调用本模块：避免某端 teleport JSON 缺
//! `filtername/filter_name/filter_negated`，运行时把 Negated 门控当「无门控」而反复回卷。
use std::collections::HashMap;

use websurf_wasm_core::vbsp;

/// `filter_activator_name.targetname` → (玩家名模式, 是否取反)。
///
/// Source 语义链：`trigger_teleport.filtername` → filter 实体的 `targetname`；
/// `filter_activator_name.filtername` 才是玩家名模式（`CFilterName`，末尾 `*` 通配、
/// 大小写不敏感 → 见 `src/phys/teleport.rs::name_matches`）；filter 实体的 `Negated`
/// 键 → `CBaseFilter::m_bNegated`，为 1 时**结果取反**。
///
/// 静态解析：不跟踪 `logic_*` 在运行时改 `filtername` / 禁用 filter 的情况；解析不到
/// 就按「无门控」处理（保守：不阻塞旧地图的无 filter 触发器）。
pub(crate) fn build_filter_names(bsp: &vbsp::Bsp) -> HashMap<String, (String, bool)> {
    bsp.entities
        .iter()
        .filter(|ent| {
            ent.prop("classname")
                .map(|c| c == "filter_activator_name")
                .unwrap_or(false)
        })
        .filter_map(|ent| {
            let targetname = ent.prop("targetname").ok()?;
            let filtername = ent.prop("filtername").ok()?;
            // 实体文本在读入时已整体转小写（`read_entities`），两种键名都试，
            // 以防输入来源未归一化大小写：`Negated` 取不到时再试 `negated`。
            let negated = ent
                .prop("Negated")
                .or_else(|_| ent.prop("negated"))
                .map(|v| {
                    let trimmed = v.trim();
                    trimmed == "1" || trimmed.to_ascii_lowercase().starts_with("disallow")
                })
                .unwrap_or(false);
            Some((targetname.to_string(), (filtername.to_string(), negated)))
        })
        .collect()
}

/// 解析单个触发器的门控：返回 `(filtername 原始值, filter_name 模式, filter_negated)`。
///
/// `filter_name = None` 表示无门控或解析不到；`filter_negated` 默认 false。
pub(crate) fn resolve_trigger_filter(
    filter_names: &HashMap<String, (String, bool)>,
    filtername: Option<String>,
) -> (Option<String>, Option<String>, bool) {
    let mapped = filtername
        .as_ref()
        .and_then(|f| filter_names.get(f.as_str()));
    let filter_name = mapped.map(|(pattern, _)| pattern.clone());
    let filter_negated = mapped.map(|(_, negated)| *negated).unwrap_or(false);
    (filtername, filter_name, filter_negated)
}
