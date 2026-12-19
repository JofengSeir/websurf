//! 传送门控静态解析：把 BSP 里的 filter 实体（`filter_base` 家族）展开成触发器可直接求值的
//! 门控字段与节点，供 `glb` 与 `debug-tools` 两条导出路径共用。
//!
//! 语义对齐 TS 实体层 `src/ts-shared/entity/classes/filters.ts` 与 `passesFilter`：
//! - `Negated` / `filterteam` / `filtertype` 按 keyfield 类型做布尔/整数转换；`filtername`、
//!   `filterclass`、`Filter01`..`Filter05` 取字符串原值。
//! - 实体名查找按 `NamesMatch`（大小写不敏感，仅末尾 `*` 通配）；以 `!` 开头的 `filtername`
//!   是过程名，不参与按名查找。
//! - 触发器直接引用取第一个同名实体，命中非 filter 实体或未注册的 `filter_*` 类时按通过处理；
//!   `filter_multi` 的子引用只在已注册 filter 里找第一个同名实体，引用不存在的槽位跳过。
//! - `filter_base`、`filter_activator_flag/health/speed/model/context/attribute_int/attribute_float/classify`、
//!   `filter_proximity`、`filter_los`、`filter_human` 与 `filter_damage_type` 的判定恒为通过；
//!   `filter_activator_mass_greater` 恒不通过（玩家实体没有 `mass` 数值字段）；
//!   `filter_enemy` 用 `filtername` 匹配玩家名，空名通过且没有 `!player` 特判。两者都在最外层
//!   按 `Negated` 取反。
//! - `filter_multi` 的 `FilterType == 1` 为 OR（空列表不通过），其余为 AND（空列表通过），
//!   同样在列表结果外按 `Negated` 取反。
//! - 循环引用的 filter 图（`filter_multi` 直接或间接引用自身）无法展开，标 `filter_unknown`，
//!   运行时保守拒绝触发。
use std::collections::HashSet;

use websurf_wasm_core::vbsp;

/// 一条已解析的 filter 实体定义。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FilterDef {
    Name {
        pattern: String,
        negated: bool,
    },
    Class {
        pattern: String,
        negated: bool,
    },
    Team {
        team: i32,
        negated: bool,
    },
    Enemy {
        pattern: String,
        negated: bool,
    },
    /// 判定恒通过、仅受 `negated` 影响的 filter：`filter_base`、保留基类行为的普通 filter
    /// 与 `filter_damage_type`。
    AlwaysPass {
        negated: bool,
    },
    /// 判定恒不通过、仅受 `negated` 影响的 filter：`filter_activator_mass_greater`。
    AlwaysFail {
        negated: bool,
    },
    Multi {
        /// `filtertype == 1` 为 OR，其余（默认 0）为 AND。
        or_mode: bool,
        negated: bool,
        /// `Filter01`..`Filter05` 中非空的子 filter 引用名。
        refs: Vec<String>,
    },
}

/// 展开后的门控节点（序列化到 teleport JSON 的 `filter_multi` 字段）。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum ResolvedFilterNode {
    Name {
        pattern: String,
        negated: bool,
    },
    Class {
        pattern: String,
        negated: bool,
    },
    Team {
        team: i32,
        negated: bool,
    },
    /// `filter_enemy`：`pattern` 非空时按 `NamesMatch` 匹配玩家名。
    Enemy {
        pattern: String,
        negated: bool,
    },
    /// 与玩家状态无关的常量判定：`pass` 是 `Negated` 作用前的结果。
    Constant {
        pass: bool,
        negated: bool,
    },
    Multi {
        or_mode: bool,
        negated: bool,
        children: Vec<ResolvedFilterNode>,
    },
}

/// 解析后的触发器门控字段（直接映射到 teleport JSON 的 filter 字段）。
#[derive(Clone, Debug)]
pub(crate) struct ResolvedTriggerFilter {
    /// 触发器原始 `filtername` 引用名。
    pub filtername: Option<String>,
    /// `filter_activator_name` 的玩家名模式。
    pub filter_name: Option<String>,
    /// `filter_activator_class` 的类名模式（玩家类名固定为 `player`）。
    pub filter_class: Option<String>,
    /// `filter_activator_team` 的整数队伍号。
    pub filter_team: Option<i32>,
    /// 扁平条件（名称 / 类 / 队伍）的取反位。
    pub filter_negated: bool,
    /// filter 图无法静态展开（循环引用）；开启 filter 判定时保守拒绝触发。
    /// 未知 / 非 filter 引用不置位，按通过处理。
    pub filter_unknown: bool,
    /// 节点式门控：`filter_multi` 展开结果，或 `filter_enemy` / 恒真 / 恒假 filter 的单节点；
    /// `Some` 时替代扁平条件判定。
    pub filter_multi: Option<ResolvedFilterNode>,
}

/// 复刻 `src/ts-shared/entity/variant.ts::atoi`：跳过前导空白，可选正负号后吃十进制数字前缀，
/// 再按 JS `n | 0` 取低 32 位有符号整数；没有数字前缀得 0。
pub(crate) fn ts_atoi(s: &str) -> i32 {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let mut negative = false;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        negative = bytes[i] == b'-';
        i += 1;
    }
    let start = i;
    let mut acc: u32 = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        acc = acc
            .wrapping_mul(10)
            .wrapping_add(u32::from(bytes[i] - b'0'));
        i += 1;
    }
    if i == start {
        return 0;
    }
    let value = acc as i32;
    if negative {
        value.wrapping_neg()
    } else {
        value
    }
}

/// 复刻 `BaseEntity.keyFieldValue` 的 `bool` 分支：trim + 小写后以 `disallow` 开头为 true、
/// 以 `allow` 开头为 false；其余按 `atoi(raw) != 0`（所以 `1`/`2`/`-1` 为 true，`0`/非数字为 false）。
pub(crate) fn ts_keyvalue_bool(raw: &str) -> bool {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("disallow") {
        true
    } else if lower.starts_with("allow") {
        false
    } else {
        ts_atoi(raw) != 0
    }
}

/// 复刻 `NamesMatch`：大小写不敏感；查询在失配或名字先结束时只认当前位置的 `*`，因此 `*`
/// 等价于「此前缀之后任意」。
pub(crate) fn names_match(query: &str, name: &str) -> bool {
    let (q, n) = (query.as_bytes(), name.as_bytes());
    let fold_down = |c: u8| {
        if c.is_ascii_uppercase() {
            Some(c + 32)
        } else {
            None
        }
    };
    let fold_up = |c: u8| {
        if c.is_ascii_lowercase() {
            Some(c - 32)
        } else {
            None
        }
    };
    let mut i = 0usize;
    while i < n.len() && i < q.len() {
        let (c_name, c_query) = (n[i], q[i]);
        if c_name == c_query || fold_down(c_name) == Some(c_query) || fold_up(c_name) == Some(c_query) {
            i += 1;
            continue;
        }
        break;
    }
    if i == q.len() && i == n.len() {
        return true;
    }
    q.get(i) == Some(&b'*')
}

/// 带非空 targetname 的全部实体，按实体列表顺序排列；`Some(def)` 是已注册的 filter 实体，
/// `None` 是非 filter 或未注册的 `filter_*` 实体。
///
/// 保留完整顺序是为了复刻 TS 的两种查找：触发器直接引用走 `findByName`（第一个同名实体，
/// 不区分 classname）；`filter_multi` 子引用走 `findAllByName(name).find(isFilter)`（第一个
/// 同名且已注册为 filter 的实体）。
#[derive(Clone, Debug, Default)]
pub(crate) struct FilterDefs {
    entries: Vec<(String, Option<FilterDef>)>,
}

impl FilterDefs {
    /// 第一个名字匹配的实体，不区分 classname；`None` 命中非 filter / 未注册 filter 实体。
    fn first_named(&self, query: &str) -> Option<(usize, Option<&FilterDef>)> {
        if query.is_empty() || query.starts_with('!') {
            return None;
        }
        self.entries
            .iter()
            .enumerate()
            .find(|(_, (name, _))| names_match(query, name))
            .map(|(idx, (_, def))| (idx, def.as_ref()))
    }

    /// 第一个名字匹配且已注册为 filter 的实体。
    fn first_filter_named(&self, query: &str) -> Option<(usize, &FilterDef)> {
        if query.is_empty() || query.starts_with('!') {
            return None;
        }
        self.entries
            .iter()
            .enumerate()
            .filter(|(_, (name, _))| names_match(query, name))
            .find_map(|(idx, (_, def))| def.as_ref().map(|def| (idx, def)))
    }
}

/// 扫描 BSP 实体，收集 filter 定义。同名实体的取舍交给 [`FilterDefs`] 的查找函数。
pub(crate) fn build_filter_defs(bsp: &vbsp::Bsp) -> FilterDefs {
    build_filter_defs_from_entities(&bsp.entities)
}

fn build_filter_defs_from_entities(entities: &vbsp::Entities) -> FilterDefs {
    let mut entries = Vec::new();
    for ent in entities.iter() {
        let Ok(targetname) = ent.prop("targetname") else {
            continue;
        };
        if targetname.is_empty() {
            continue;
        }
        let Ok(classname) = ent.prop("classname") else {
            entries.push((targetname.to_string(), None));
            continue;
        };
        let negated = ent.prop("negated").map(ts_keyvalue_bool).unwrap_or(false);
        let def = match classname {
            "filter_activator_name" => Some(FilterDef::Name {
                pattern: ent.prop("filtername").unwrap_or("").to_string(),
                negated,
            }),
            "filter_activator_class" => Some(FilterDef::Class {
                pattern: ent.prop("filterclass").unwrap_or("").to_string(),
                negated,
            }),
            "filter_activator_team" => Some(FilterDef::Team {
                team: ent.prop("filterteam").map(ts_atoi).unwrap_or(0),
                negated,
            }),
            "filter_enemy" => Some(FilterDef::Enemy {
                pattern: ent.prop("filtername").unwrap_or("").to_string(),
                negated,
            }),
            "filter_activator_mass_greater" => Some(FilterDef::AlwaysFail { negated }),
            "filter_base"
            | "filter_damage_type"
            | "filter_activator_flag"
            | "filter_activator_health"
            | "filter_activator_speed"
            | "filter_activator_model"
            | "filter_activator_context"
            | "filter_activator_attribute_int"
            | "filter_activator_attribute_float"
            | "filter_activator_classify"
            | "filter_proximity"
            | "filter_los"
            | "filter_human" => Some(FilterDef::AlwaysPass { negated }),
            "filter_multi" => {
                let filter_type = ent.prop("filtertype").map(ts_atoi).unwrap_or(0);
                // TS 的 `MAX_FILTERS = 5`：`Filter06` 及之后不存在对应 keyfield，一律忽略。
                const FILTER_KEYS: [&str; 5] = [
                    "filter01", "filter02", "filter03", "filter04", "filter05",
                ];
                let mut refs = Vec::new();
                for key in FILTER_KEYS {
                    if let Some(raw) = ent.prop(key).ok().filter(|s| !s.is_empty()) {
                        refs.push(raw.to_string());
                    }
                }
                Some(FilterDef::Multi {
                    or_mode: filter_type == 1,
                    negated,
                    refs,
                })
            }
            // 未注册的 filter_* 与所有非 filter 实体：TS 里都不是 `isFilter`，引用时按通过处理。
            _ => None,
        };
        entries.push((targetname.to_string(), def));
    }
    FilterDefs { entries }
}

fn expand_filter_node(
    defs: &FilterDefs,
    idx: usize,
    def: &FilterDef,
    visiting: &mut HashSet<usize>,
) -> Result<ResolvedFilterNode, ()> {
    if !visiting.insert(idx) {
        return Err(());
    }
    let res = match def {
        FilterDef::Name { pattern, negated } => Ok(ResolvedFilterNode::Name {
            pattern: pattern.clone(),
            negated: *negated,
        }),
        FilterDef::Class { pattern, negated } => Ok(ResolvedFilterNode::Class {
            pattern: pattern.clone(),
            negated: *negated,
        }),
        FilterDef::Team { team, negated } => Ok(ResolvedFilterNode::Team {
            team: *team,
            negated: *negated,
        }),
        FilterDef::Enemy { pattern, negated } => Ok(ResolvedFilterNode::Enemy {
            pattern: pattern.clone(),
            negated: *negated,
        }),
        FilterDef::AlwaysPass { negated } => Ok(ResolvedFilterNode::Constant {
            pass: true,
            negated: *negated,
        }),
        FilterDef::AlwaysFail { negated } => Ok(ResolvedFilterNode::Constant {
            pass: false,
            negated: *negated,
        }),
        FilterDef::Multi {
            or_mode,
            negated,
            refs,
        } => {
            let mut children = Vec::with_capacity(refs.len());
            for r in refs {
                // Source CFilterMultiple：沿 findAllByName 取第一个已注册 filter；缺失、非
                // filter 与未注册的 filter_* 实体都跳过该槽位。循环引用使整张图无法展开。
                if let Some((child_idx, child_def)) = defs.first_filter_named(r) {
                    children.push(expand_filter_node(defs, child_idx, child_def, visiting)?);
                }
            }
            Ok(ResolvedFilterNode::Multi {
                or_mode: *or_mode,
                negated: *negated,
                children,
            })
        }
    };
    visiting.remove(&idx);
    res
}

/// 解析单个触发器的 `filtername`：保留原始引用名；命中已注册 filter 时填对应字段。
/// 命中非 filter 实体、未注册的 `filter_*` 类或找不到实体时按无门控通过处理；
/// 仅当 filter 图无法静态展开（循环引用）时标 `filter_unknown = true`。
pub(crate) fn resolve_trigger_filter(
    defs: &FilterDefs,
    filtername: Option<String>,
) -> ResolvedTriggerFilter {
    let mut out = ResolvedTriggerFilter {
        filtername: filtername.clone(),
        filter_name: None,
        filter_class: None,
        filter_team: None,
        filter_negated: false,
        filter_unknown: false,
        filter_multi: None,
    };
    let Some(name) = filtername.as_deref() else {
        return out;
    };
    let Some((idx, Some(def))) = defs.first_named(name) else {
        return out;
    };
    match def {
        FilterDef::Name { pattern, negated } => {
            out.filter_name = Some(pattern.clone());
            out.filter_negated = *negated;
        }
        FilterDef::Class { pattern, negated } => {
            out.filter_class = Some(pattern.clone());
            out.filter_negated = *negated;
        }
        FilterDef::Team { team, negated } => {
            out.filter_team = Some(*team);
            out.filter_negated = *negated;
        }
        FilterDef::Enemy { .. }
        | FilterDef::AlwaysPass { .. }
        | FilterDef::AlwaysFail { .. }
        | FilterDef::Multi { .. } => {
            let mut visiting = HashSet::new();
            match expand_filter_node(defs, idx, def, &mut visiting) {
                Ok(node) => out.filter_multi = Some(node),
                Err(()) => out.filter_unknown = true,
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn defs(items: Vec<(&str, Option<FilterDef>)>) -> FilterDefs {
        FilterDefs {
            entries: items
                .into_iter()
                .map(|(name, def)| (name.to_string(), def))
                .collect(),
        }
    }

    fn entities(text: &str) -> vbsp::Entities {
        vbsp::Entities {
            entities: text.to_ascii_lowercase(),
            raw: text.to_string(),
        }
    }

    fn constant(pass: bool, negated: bool) -> ResolvedFilterNode {
        ResolvedFilterNode::Constant { pass, negated }
    }

    #[test]
    fn ts_atoi_matches_ts_prefix_int32_semantics() {
        assert_eq!(ts_atoi(" 2"), 2);
        assert_eq!(ts_atoi("\t-003"), -3);
        assert_eq!(ts_atoi("+4"), 4);
        assert_eq!(ts_atoi("12abc"), 12);
        assert_eq!(ts_atoi(""), 0);
        assert_eq!(ts_atoi("-"), 0);
        assert_eq!(ts_atoi("abc"), 0);
        assert_eq!(ts_atoi("2147483648"), i32::MIN);
    }

    #[test]
    fn ts_bool_matches_keyfield_value() {
        assert!(ts_keyvalue_bool("1"));
        assert!(ts_keyvalue_bool("2"));
        assert!(ts_keyvalue_bool("-1"));
        assert!(ts_keyvalue_bool("DISALLOW entities that match criteria"));
        assert!(!ts_keyvalue_bool("0"));
        assert!(!ts_keyvalue_bool("Allow entities that match criteria"));
        assert!(!ts_keyvalue_bool("  allow "));
        assert!(!ts_keyvalue_bool(""));
        assert!(!ts_keyvalue_bool("abc"));
    }

    #[test]
    fn names_match_follows_ts_trailing_wildcard_rules() {
        assert!(names_match("Filter_T", "filter_t"));
        assert!(names_match("filter_*", "filter_team"));
        assert!(names_match("*", "anything"));
        assert!(names_match("a*b", "azzz"));
        assert!(names_match("abc", "abc"));
        assert!(!names_match("abc", "abcd"));
        assert!(!names_match("abcd", "abc"));
        assert!(!names_match("later_*", "later"));
        // 失配位置上的 * 即通配：`*x` 在首字符失配处命中 `*`，与 TS NamesMatch 一致。
        assert!(names_match("*x", "abc"));
        assert!(!names_match("", "abc"));
    }

    #[test]
    fn resolve_flat_filters_and_missing_references_pass_through() {
        let defs = defs(vec![
            ("info_target", None),
            (
                "filter_name",
                Some(FilterDef::Name {
                    pattern: "krazy*".into(),
                    negated: true,
                }),
            ),
            (
                "filter_class",
                Some(FilterDef::Class {
                    pattern: "player".into(),
                    negated: false,
                }),
            ),
            (
                "filter_team",
                Some(FilterDef::Team {
                    team: 2,
                    negated: false,
                }),
            ),
        ]);

        let name = resolve_trigger_filter(&defs, Some("filter_name".into()));
        assert_eq!(name.filtername.as_deref(), Some("filter_name"));
        assert_eq!(name.filter_name.as_deref(), Some("krazy*"));
        assert!(name.filter_negated);
        assert!(name.filter_multi.is_none() && !name.filter_unknown);

        let class = resolve_trigger_filter(&defs, Some("filter_class".into()));
        assert_eq!(class.filter_class.as_deref(), Some("player"));
        assert!(!class.filter_negated && class.filter_multi.is_none() && !class.filter_unknown);

        let team = resolve_trigger_filter(&defs, Some("filter_team".into()));
        assert_eq!(team.filter_team, Some(2));
        assert!(!team.filter_negated && team.filter_multi.is_none() && !team.filter_unknown);

        // 空引用、缺失引用、命中非 filter 实体、过程名都按“无门控”处理，不标未知。
        for query in [
            None,
            Some(""),
            Some("ghost"),
            Some("info_target"),
            Some("info_*"),
            Some("!player"),
            Some("!activator"),
        ] {
            let r = resolve_trigger_filter(&defs, query.map(str::to_string));
            assert!(
                r.filter_name.is_none() && r.filter_class.is_none() && r.filter_team.is_none(),
                "{query:?}"
            );
            assert!(
                r.filter_multi.is_none() && !r.filter_unknown && !r.filter_negated,
                "{query:?}"
            );
        }
    }

    #[test]
    fn trigger_name_lookup_is_ordered_and_wildcard_aware() {
        let defs = defs(vec![
            ("dup", None),
            (
                "dup",
                Some(FilterDef::Team {
                    team: 2,
                    negated: false,
                }),
            ),
            (
                "filter_a",
                Some(FilterDef::Team {
                    team: 3,
                    negated: false,
                }),
            ),
            (
                "Filter_B",
                Some(FilterDef::Team {
                    team: 4,
                    negated: false,
                }),
            ),
        ]);

        // 直接引用取第一个同名实体：先命中非 filter，后面的同名 filter 不生效。
        let dup = resolve_trigger_filter(&defs, Some("dup".into()));
        assert!(dup.filter_team.is_none() && dup.filter_multi.is_none() && !dup.filter_unknown);

        // 名称查找大小写不敏感，按实体顺序取第一个匹配，且支持末尾 * 通配。
        let star = resolve_trigger_filter(&defs, Some("FILTER_*".into()));
        assert_eq!(star.filter_team, Some(3));
        let exact = resolve_trigger_filter(&defs, Some("filter_b".into()));
        assert_eq!(exact.filter_team, Some(4));
        let miss = resolve_trigger_filter(&defs, Some("missing_*".into()));
        assert!(
            miss.filter_team.is_none() && miss.filter_multi.is_none() && !miss.filter_unknown
        );
    }

    #[test]
    fn resolve_maps_special_filters_to_nodes_and_expands_multi() {
        let defs = defs(vec![
            (
                "plain",
                Some(FilterDef::AlwaysPass { negated: false }),
            ),
            (
                "plain_negated",
                Some(FilterDef::AlwaysPass { negated: true }),
            ),
            (
                "mass",
                Some(FilterDef::AlwaysFail { negated: false }),
            ),
            (
                "enemy",
                Some(FilterDef::Enemy {
                    pattern: "boss*".into(),
                    negated: false,
                }),
            ),
            (
                "team_red",
                Some(FilterDef::Team {
                    team: 2,
                    negated: false,
                }),
            ),
            (
                "class_player",
                Some(FilterDef::Class {
                    pattern: "player".into(),
                    negated: false,
                }),
            ),
            (
                "name_vip",
                Some(FilterDef::Name {
                    pattern: "vip*".into(),
                    negated: true,
                }),
            ),
            ("other", None),
            (
                "combo",
                Some(FilterDef::Multi {
                    or_mode: true,
                    negated: true,
                    refs: vec![
                        "team_red".into(),
                        "missing".into(),
                        "other".into(),
                        "name_vip".into(),
                        "class_player".into(),
                        "plain".into(),
                        "enemy".into(),
                    ],
                }),
            ),
        ]);

        let plain = resolve_trigger_filter(&defs, Some("plain".into()));
        assert_eq!(plain.filter_multi, Some(constant(true, false)));
        assert!(!plain.filter_unknown && !plain.filter_negated);

        let plain_negated = resolve_trigger_filter(&defs, Some("plain_negated".into()));
        assert_eq!(plain_negated.filter_multi, Some(constant(true, true)));

        let mass = resolve_trigger_filter(&defs, Some("mass".into()));
        assert_eq!(mass.filter_multi, Some(constant(false, false)));
        assert!(!mass.filter_unknown);

        let enemy = resolve_trigger_filter(&defs, Some("enemy".into()));
        assert_eq!(
            enemy.filter_multi,
            Some(ResolvedFilterNode::Enemy {
                pattern: "boss*".into(),
                negated: false,
            })
        );
        assert!(enemy.filter_name.is_none() && enemy.filter_team.is_none());

        // 缺失、非 filter 实体与未注册 filter 的子引用被跳过，其余按 AND/OR 与 Negated 展开。
        let combo = resolve_trigger_filter(&defs, Some("combo".into()));
        assert!(!combo.filter_unknown && !combo.filter_negated && combo.filter_name.is_none());
        assert_eq!(
            combo.filter_multi,
            Some(ResolvedFilterNode::Multi {
                or_mode: true,
                negated: true,
                children: vec![
                    ResolvedFilterNode::Team {
                        team: 2,
                        negated: false,
                    },
                    ResolvedFilterNode::Name {
                        pattern: "vip*".into(),
                        negated: true,
                    },
                    ResolvedFilterNode::Class {
                        pattern: "player".into(),
                        negated: false,
                    },
                    constant(true, false),
                    ResolvedFilterNode::Enemy {
                        pattern: "boss*".into(),
                        negated: false,
                    },
                ],
            })
        );
    }

    #[test]
    fn multi_children_pick_first_matching_filter_and_skip_other_entities() {
        let defs = defs(vec![
            ("shared", None),
            (
                "shared",
                Some(FilterDef::Team {
                    team: 3,
                    negated: false,
                }),
            ),
            (
                "later",
                Some(FilterDef::Team {
                    team: 4,
                    negated: false,
                }),
            ),
            (
                "filter_a",
                Some(FilterDef::Team {
                    team: 5,
                    negated: false,
                }),
            ),
            (
                "combo",
                Some(FilterDef::Multi {
                    or_mode: false,
                    negated: false,
                    refs: vec![
                        "shared".into(),
                        "shar*".into(),
                        "later*".into(),
                        "later_*".into(),
                        "!player".into(),
                        "filter_*".into(),
                    ],
                }),
            ),
        ]);

        // 直接引用 "shared" 先命中非 filter 实体，按通过处理；子引用则跳过它取后面的同名 filter。
        let direct = resolve_trigger_filter(&defs, Some("shared".into()));
        assert!(direct.filter_multi.is_none() && direct.filter_team.is_none());

        let combo = resolve_trigger_filter(&defs, Some("combo".into()));
        assert!(!combo.filter_unknown);
        assert_eq!(
            combo.filter_multi,
            Some(ResolvedFilterNode::Multi {
                or_mode: false,
                negated: false,
                children: vec![
                    ResolvedFilterNode::Team {
                        team: 3,
                        negated: false,
                    },
                    ResolvedFilterNode::Team {
                        team: 3,
                        negated: false,
                    },
                    ResolvedFilterNode::Team {
                        team: 4,
                        negated: false,
                    },
                    ResolvedFilterNode::Team {
                        team: 5,
                        negated: false,
                    },
                ],
            })
        );
    }

    #[test]
    fn resolve_marks_cyclic_filter_graphs_unresolved() {
        let defs = defs(vec![
            (
                "a",
                Some(FilterDef::Multi {
                    or_mode: false,
                    negated: false,
                    refs: vec!["b".into()],
                }),
            ),
            (
                "b",
                Some(FilterDef::Multi {
                    or_mode: true,
                    negated: false,
                    refs: vec!["a".into()],
                }),
            ),
            (
                "self_ref",
                Some(FilterDef::Multi {
                    or_mode: false,
                    negated: false,
                    refs: vec!["self_ref".into()],
                }),
            ),
            (
                "empty",
                Some(FilterDef::Multi {
                    or_mode: false,
                    negated: false,
                    refs: vec!["missing".into()],
                }),
            ),
        ]);

        for name in ["a", "b", "self_ref"] {
            let r = resolve_trigger_filter(&defs, Some(name.into()));
            assert!(r.filter_unknown, "{name}");
            assert!(r.filter_multi.is_none(), "{name}");
        }
        let empty = resolve_trigger_filter(&defs, Some("empty".into()));
        assert!(!empty.filter_unknown);
        assert_eq!(
            empty.filter_multi,
            Some(ResolvedFilterNode::Multi {
                or_mode: false,
                negated: false,
                children: vec![],
            })
        );
    }

    #[test]
    fn build_defs_reads_known_filter_classes_and_only_five_multi_slots() {
        let text = concat!(
            "{ \"classname\" \"worldspawn\" }\n",
            "{ \"classname\" \"info_target\" \"targetname\" \"info_target\" \"Negated\" \"1\" }\n",
            "{ \"classname\" \"filter_activator_name\" \"targetname\" \"f_name\" \"filtername\" \"krazy*\" \"Negated\" \"Disallow entities that match criteria\" }\n",
            "{ \"classname\" \"filter_activator_class\" \"targetname\" \"f_class\" \"filterclass\" \"player\" }\n",
            "{ \"classname\" \"filter_activator_team\" \"targetname\" \"f_team\" \"filterteam\" \" 2\" \"Negated\" \"1\" }\n",
            "{ \"classname\" \"filter_activator_mass_greater\" \"targetname\" \"f_mass\" \"filtermass\" \"10\" }\n",
            "{ \"classname\" \"filter_damage_type\" \"targetname\" \"f_damage\" \"damagetype\" \"8\" }\n",
            "{ \"classname\" \"filter_enemy\" \"targetname\" \"f_enemy\" \"filtername\" \"boss*\" }\n",
            "{ \"classname\" \"filter_activator_speed\" \"targetname\" \"f_plain\" }\n",
            "{ \"classname\" \"filter_base\" \"targetname\" \"f_base\" \"Negated\" \"1\" }\n",
            "{ \"classname\" \"filter_activator_injured\" \"targetname\" \"f_unknown\" \"Negated\" \"1\" }\n",
            "{ \"classname\" \"filter_multi\" \"targetname\" \"f_multi\" \"FilterType\" \"1\" \"Filter01\" \"f_team\" \"Filter02\" \"f_missing\" \"Filter03\" \"info_target\" \"Filter04\" \"f_unknown\" \"Filter05\" \"f_plain\" \"Filter06\" \"f_name\" \"Negated\" \"0\" }\n",
        );
        let defs = build_filter_defs_from_entities(&entities(text));

        assert_eq!(defs.entries.len(), 11);
        let supported = defs
            .entries
            .iter()
            .filter(|(_, def)| def.is_some())
            .count();
        assert_eq!(supported, 9);
        assert!(defs.entries.iter().any(|(name, def)| name == "info_target" && def.is_none()));
        assert!(defs.entries.iter().any(|(name, def)| name == "f_unknown" && def.is_none()));

        let name = resolve_trigger_filter(&defs, Some("f_name".into()));
        assert_eq!(name.filter_name.as_deref(), Some("krazy*"));
        assert!(name.filter_negated && name.filter_multi.is_none() && !name.filter_unknown);

        let class = resolve_trigger_filter(&defs, Some("f_class".into()));
        assert_eq!(class.filter_class.as_deref(), Some("player"));
        assert!(!class.filter_negated && class.filter_multi.is_none());

        let team = resolve_trigger_filter(&defs, Some("f_team".into()));
        assert_eq!(team.filter_team, Some(2));
        assert!(team.filter_negated && team.filter_multi.is_none());

        let mass = resolve_trigger_filter(&defs, Some("f_mass".into()));
        assert_eq!(mass.filter_multi, Some(constant(false, false)));
        assert!(!mass.filter_negated && !mass.filter_unknown);

        let damage = resolve_trigger_filter(&defs, Some("f_damage".into()));
        assert_eq!(damage.filter_multi, Some(constant(true, false)));

        let enemy = resolve_trigger_filter(&defs, Some("f_enemy".into()));
        assert_eq!(
            enemy.filter_multi,
            Some(ResolvedFilterNode::Enemy {
                pattern: "boss*".into(),
                negated: false,
            })
        );

        let plain = resolve_trigger_filter(&defs, Some("f_plain".into()));
        assert_eq!(plain.filter_multi, Some(constant(true, false)));

        let base = resolve_trigger_filter(&defs, Some("f_base".into()));
        assert_eq!(base.filter_multi, Some(constant(true, true)));

        // 未注册的 filter_* 类与其上的 Negated 都被忽略，按通过处理且不标未知。
        for query in ["f_unknown", "f_unknown*", "info_target", "info_*"] {
            let r = resolve_trigger_filter(&defs, Some(query.into()));
            assert!(
                r.filter_multi.is_none()
                    && r.filter_name.is_none()
                    && r.filter_class.is_none()
                    && r.filter_team.is_none()
                    && !r.filter_negated
                    && !r.filter_unknown,
                "{query}"
            );
        }

        // Filter01..Filter05 全收（跳过缺失、非 filter、未注册 filter）；Filter06 不存在于 TS。
        let multi = resolve_trigger_filter(&defs, Some("f_multi".into()));
        assert!(!multi.filter_unknown && !multi.filter_negated);
        assert_eq!(
            multi.filter_multi,
            Some(ResolvedFilterNode::Multi {
                or_mode: true,
                negated: false,
                children: vec![
                    ResolvedFilterNode::Team {
                        team: 2,
                        negated: true,
                    },
                    constant(true, false),
                ],
            })
        );
    }

    #[test]
    fn build_defs_reads_real_map_filters() {
        let Some(bsp) = real_map() else {
            return;
        };
        let defs = build_filter_defs(&bsp);
        let supported = defs
            .entries
            .iter()
            .filter(|(_, def)| def.is_some())
            .count();
        assert_eq!(supported, 8, "真实地图有 8 个已注册的 filter 实体");

        let team_t = resolve_trigger_filter(&defs, Some("filter_T".into()));
        assert_eq!(team_t.filter_team, Some(2));
        assert!(!team_t.filter_negated && team_t.filter_multi.is_none() && !team_t.filter_unknown);
        let lower = resolve_trigger_filter(&defs, Some("filter_t".into()));
        assert_eq!(lower.filter_team, Some(2));

        let team_ct = resolve_trigger_filter(&defs, Some("filter_CT".into()));
        assert_eq!(team_ct.filter_team, Some(3));

        let grenade = resolve_trigger_filter(&defs, Some("hegrenade".into()));
        assert_eq!(grenade.filter_class.as_deref(), Some("hegrenade_projectile"));

        let xmas = resolve_trigger_filter(&defs, Some("item_filter04".into()));
        assert_eq!(xmas.filter_name.as_deref(), Some("xmas"));
    }

    fn real_map() -> Option<vbsp::Bsp> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/maps/ze_cursed_bear_tales_v1_2.bsp");
        let bytes = std::fs::read(path).ok()?;
        vbsp::Bsp::read(&bytes).ok()
    }
}
