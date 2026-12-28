//! 传送触发检测 + 掉落死亡判定：本 crate 里唯一会把玩家瞬移走的判定来源。
//!
//! 上下游位置：
//! - 上游（建表）：`src/phys/mod.rs` 的 `PhysWorld::build_world` 调 `TeleportManager::from_json`，
//!   吃的是各工程 wasm 层 `BspProcessor::parse_teleports`
//!   （`apps/game/crates/wasm/src/lib.rs`）产出的 JSON —— trigger 的凸包平面与
//!   AABB 都在那段 JSON 里。
//! - 下游（每步消费）：`src/phys/mod.rs` 的 `PhysWorld::step_core` 在非 noclip 分支里先调
//!   `check`，命中后组装事件并依次走 `apply_teleport`、`on_teleported`、`reset_cooldown`；
//!   随后是 `check_death`。`check` 自己**不移动玩家**，落点由调用方写入。
//!
//! 触发几何：`TeleportTrigger.planes` 是 `[nx, ny, nz, dist]` 四元组，法线朝外、Y-up，
//! 凸包内部 = `dot(n, p) - dist <= 0`；`planes` 为空时判定回退到 `mins` / `maxs` 的 AABB。
//! 一个 trigger 对应模型的一个 brush 区域；`check` 命中时按该 trigger 当前 `target`
//! 在 `destinations` 中顺序查找首个 `active` 且同名（ASCII 大小写不敏感）的落点。
//!
//! 检测语义（三条，都在 `check` 里）：
//! - **A 路径**（`in_trigger_zone`，任何状态）：玩家竖直线段
//!   `[pos.y, pos.y + body_top]` 与凸包相交 —— XZ 由凸包的竖直平面约束
//!   （`|ny| < 1e-9` 的那些），Y 方向解出交区间 `[lo, hi]`；**仅"落地且斜面"时**脚底
//!   允许高于凸包顶 `TRIGGER_FACE_GAP`（64），其余 gap = 0。凸包全由竖直平面组成时
//!   `[lo, hi]` 是 `[-inf, +inf]`，即该 trigger 在 Y 方向不设限。
//! - **B 路径**（`probe_below_foot`，只有 `grounded` 才走）：脚底往下
//!   `FOOT_PROBE_DEPTH`（8）的区间 `[pos.y - 8, pos.y]` 与凸包区间相交；它不加 gap。
//! - 每个入口独立冷却，同一帧可继续进入其他入口，循环链不会重入已走过的入口。
//!
//! 两个容易读错的地方：
//! - `TeleportTrigger.inside` 不参与触发判定：它只在种子面接口里被读写。
//! - `spawnflags` 为 0 的 trigger **不被跳过**（跳过条件要求"值非 0 且 0x01 / 0x40 两位
//!   都不含"）；上游在字段缺失时给的是 1（`apps/game/crates/wasm/src/lib.rs` 的
//!   `BspProcessor::parse_teleports`）。
//!
//! 其它导出面：`on_teleported`（把各 trigger 的 `inside` 清回 false，只有步内触发路径调）、
//! `reset_cooldown`（冷却清零）、`check_death`（掉落死亡），以及给 `phys::seed` 的四个
//! 通道（`seed_cooldown` / `cooldown_value` / `seed_trigger_inside` / `trigger_inside_vec`，
//! 调用点都在 `src/phys/seed.rs` 的 `extract_seed` / `apply_seed`）。
//!
//! 边界：不做 BSP 解析、不发事件（`PhysEvent` 由 `PhysWorld` 组装）、不写玩家状态、
//! 不判落点是否悬空、不参与碰撞。
//!
//! 测试归属：本文件无内联 `#[test]`；`teleport_switch_tests` 覆盖运行期启用开关，
//! `w2_invariants_tests` 覆盖触发区空 Y 区间等几何边界。

use super::world::{dot, V3};

/// 触发后的冷却时长（秒）：命中时把 `cooldown` 置成它，之后每 tick 递减 `dt`。
/// 两个读点都在 `check` 的命中分支里；`reset_cooldown`（写 0.0）与 `seed_cooldown`
/// （写任意值）都不经它。
const TRIGGER_COOLDOWN: f64 = 0.5;

/// B 路径的下探深度（HU）：判定区间是 `[pos.y - FOOT_PROBE_DEPTH, pos.y]`，
/// 即"脚底往下 8 单位内碰到传送区就算踩上"。
/// 两个读点都在 `probe_below_foot`（凸包分支与 AABB 回退分支各一处）；A 路径不读它。
const FOOT_PROBE_DEPTH: f64 = 8.0;

/// BSP 实体 yaw（Source 角度）→ 本物理口径的 yaw：`wrap(bsp_yaw + 180)`。
///
/// 结果落在 `[0, 360)`：`%` 对负被除数保留负号，故再补一次 `+ 360`。
/// 例：180 → 0，270 → 90，-90 → 90。
///
/// 换算依据：BSP 导出走的轴映射 `[x, y, z] → [y, z, x]` 行列式为 +1，Source 前向
/// `(cos yaw, sin yaw)` 置换后是 `(sin yaw, cos yaw)`；而本物理里 `yaw = 0` 指 −Z
/// （移动与 noclip 的前向基都是 `(-sin, -cos)` 的 x/z 分量），恒等式即 +180。
/// 同一换算在 TS 侧有一份独立实现：`src/ts-shared/phys/angles.ts` 的 `bspYawToCsYaw`
/// （同样 `+ 180` 后归一到 `[0, 360)`）。
pub(super) fn bsp_yaw_to_cs_yaw(bsp_yaw: f64) -> f64 {
    let v = (bsp_yaw + 180.0) % 360.0;
    if v < 0.0 {
        v + 360.0
    } else {
        v
    }
}

/// 传送落点（`teleports[]` 的一项）：`origin` 已是 Y-up 世界坐标，`yaw` 已换算成本
/// 物理口径。`targetname` 供 `check` 按名字匹配并由 `step_core` 填传送事件；
/// `index` 是 BSP 实体编号，运行期按它同步下落点坐标、名字与存活状态。
#[derive(Clone, Debug)]
pub struct TeleportDestination {
    pub index: usize,
    pub targetname: String,
    pub origin: V3,
    /// 换算后的 yaw（度，`[0, 360)`，0 = 朝 −Z），来源是 JSON 的 `angles[1]`。
    pub yaw: f64,
    /// `trigger_teleport_relative` 语义：只平移位置，保留玩家速度与视角朝向。
    pub preserve_vel_and_angles: bool,
    /// 实体是否仍在场：初值为 true；实体 Kill 后由宿主同步为 false，复原时回到 true。
    /// 仅 `active` 项参与 `check` 的目标解析，同名实体按 `destinations` 顺序取首个存活项。
    pub active: bool,
}

/// 门控节点（与 wasm 导出 `ResolvedFilterNode` 对齐，由 JSON 的 `filter_multi` 字段承载）。
///
/// 节点的 `negated` 是所在 filter 实体的 `Negated`，作用于该节点的基础结果，嵌套时逐层生效。
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TeleportFilterNode {
    Name {
        pattern: String,
        #[serde(default)]
        negated: bool,
    },
    Class {
        pattern: String,
        #[serde(default)]
        negated: bool,
    },
    Team {
        team: i32,
        #[serde(default)]
        negated: bool,
    },
    /// `filter_enemy`：`pattern` 空串=通过；否则按 [`name_matches`] 匹配玩家名（无 `!player` 特判）。
    Enemy {
        pattern: String,
        #[serde(default)]
        negated: bool,
    },
    /// 与玩家状态无关的常量 filter：`pass` 是 `negated` 作用前的基础结果。
    Constant {
        #[serde(default)]
        pass: bool,
        #[serde(default)]
        negated: bool,
    },
    Multi {
        #[serde(default)]
        or_mode: bool,
        #[serde(default)]
        negated: bool,
        #[serde(default)]
        children: Vec<TeleportFilterNode>,
    },
}

/// 传送触发器（`triggers[]` 的一项）：一条 = 模型的一个 brush 区域。
/// `planes` 非空时用凸包判定，为空时回退 `mins` / `maxs` 的 AABB。
#[derive(Clone, Debug)]
#[allow(dead_code)] // index/classname/target/model 为 parse_teleports JSON 契约字段
pub struct TeleportTrigger {
    /// BSP 实体编号，同一实体的多个区域共用开关和位移。
    pub index: usize,
    /// 入口相对编译几何的绝对平移，不参与相对传送的落点计算。
    entry_offset: V3,
    base_planes: Option<Vec<[f64; 4]>>,
    /// 实体 classname。当前无读取方。
    pub classname: String,
    /// 目标实体名：`check` 每拍按它解析存活目的地，宿主用 `set_trigger_target` 运行期更新。
    pub target: String,
    /// 实体 origin（Y-up、HU）：当前无读取方（判定用的是 `planes` / `mins` / `maxs`）。
    pub origin: V3,
    /// 凸包平面（法线朝外、Y-up；内部 `dot(n,p) - dist <= 0`）。空 = 无凸包，
    /// 判定回退 AABB。
    /// 两处法线阈值：`|ny| < 1e-9` 视为竖直平面（只约束 XZ），
    /// `|ny| ∈ (0.05, 0.95)` 视为斜面（`is_sloped`，A 路径 gap 的启用条件）。
    pub planes: Vec<[f64; 4]>, // [nx, ny, nz, dist] 紧凑 4 元组
    /// 世界空间 AABB 下界（JSON 的 `model_mins`；缺失为 `None`）。
    pub mins: Option<V3>,
    /// 世界空间 AABB 上界（JSON 的 `model_maxs`；缺失为 `None`）。
    pub maxs: Option<V3>,
    /// 客户端位掩码：`check` 在"值非 0，且 0x01 与 0x40 两位都不含"时跳过该 trigger；
    /// JSON 缺该字段时 `from_json` 取 1。
    pub spawnflags: u32,
    /// 建表时的初始禁用标记（JSON `start_disabled`；地图 `trigger_teleport` 的
    /// `StartDisabled` 键）：当前不参与判定，只作为「初始是否启用」的权威来源，
    /// 运行期状态在 `enabled`。
    pub start_disabled: bool,
    /// 运行期是否启用（`check` 的第一道 `continue`）：初值 = `!start_disabled`；
    /// 地图 `trigger_teleport` 的 `Enable` / `Disable` 输入经
    /// `PhysWorld::set_teleport_enabled` 切换。
    pub enabled: bool,
    /// trigger 原始 `filtername`（未解析；无法展开的 filter 告警时用于指出引用名）。
    pub filtername: Option<String>,
    /// 名门控（`filter_activator_name`）：`from_json` 的 `filter_name` 字段，值为
    /// filter 实体 `filtername` 解析出的允许名模式（`!player` 匹配玩家自身）。
    /// `None` = 无此类门控；模式语义见 [`name_matches`]。
    pub filter_name: Option<String>,
    /// 扁平条件（名称 / 类 / 队伍）是否取反（`filter_negated`，来自 filter 实体的 `Negated` 键）。
    /// false = 条件成立才放行；true = **条件不成立才放行**。surf_666 起点 3 条门控全是
    /// Negated=1：默认无名反而放行回卷，拿到 krazy1/krazy3 才禁用对应回卷。
    pub filter_negated: bool,
    /// 类门控（`filter_activator_class`）：`filterclass` 模式，与玩家类名 `"player"` 比较。
    pub filter_class: Option<String>,
    /// 队伍门控（`filter_activator_team`）：`filterteam` 整数，与 `TeleportManager::player_team` 比较。
    pub filter_team: Option<i32>,
    /// filter 图无法静态展开（循环引用，`filtername` 指向的 `filter_multi` 图成环）；开启 filter
    /// 判定时保守拒绝触发。未知 / 非 filter / 未注册 filter 类的引用不置位，按通过处理。
    pub filter_unknown: bool,
    /// 节点式门控：`filter_multi` 展开结果，或 `filter_enemy` / 恒真 / 恒假 filter 的单节点；
    /// `Some` 时替代扁平条件判定。
    pub filter_multi: Option<TeleportFilterNode>,
    /// 是否已进入过该区域。**没有任何判定读它**：写入点只有 `from_json` 的初值 false、
    /// `on_teleported` 的统一清零、以及种子面 `seed_trigger_inside`。
    pub inside: bool,
    /// `trigger_teleport_relative` 的相对位移（Y-up，HU）；`Some` 时不查目的地。
    pub teleport_offset: Option<V3>,
    /// 普通 `trigger_teleport` 的 `landmark` 世界坐标（Y-up，HU）；`Some` 时按实时落点计算偏移。
    pub landmark_origin: Option<V3>,
}

/// 同一入口的多个凸包共享实体编号与冷却。
/// 注意 `Default` 的 `filter_enabled` 是 `false`；正常路径由
/// [`TeleportManager::from_json`] 置 `true`（带门控）。默认队伍 3（CT）。
#[derive(Clone, Debug)]
pub struct TeleportManager {
    pub triggers: Vec<TeleportTrigger>,
    pub destinations: Vec<TeleportDestination>,
    /// 玩家当前 targetname（实体层 `AddOutput targetname` 改名后由宿主推送，默认空串）。
    /// `check` 用它做 `filter_name` 判定：空串匹配不了任何具名 filter。
    pub player_name: String,
    /// 玩家队伍编号（实体层 `teamnum`），默认 3（CT）；供 `filter_activator_team` 判定。
    pub player_team: u32,
    /// 门控总开关（默认开）：关掉时 `check` 忽略全部 filter 门控（含无法展开的 filter 图），
    /// 视为通过（仍受 `enabled`、客户端位掩码与存活目的地检查约束）。供
    /// `__vbspTeleportFilterOff` 关闭。
    pub filter_enabled: bool,
    /// 无法展开的 filter 告警每实例只写一次，避免每 tick 刷屏。
    unresolved_filter_logged: bool,
    cooldown: f64,
    pub(super) recent: Vec<(usize, f64)>,
    claimed: bool,
}

impl Default for TeleportManager {
    fn default() -> Self {
        Self {
            triggers: Vec::new(),
            destinations: Vec::new(),
            player_name: String::new(),
            player_team: 3,
            filter_enabled: false,
            unresolved_filter_logged: false,
            cooldown: 0.0,
            recent: Vec::new(),
            claimed: false,
        }
    }
}

impl TeleportManager {
    /// 从 wasm 层 `parse_teleports` 的 JSON 构建 trigger / destination 两张表。
    ///
    /// 输入顶层两个键：`teleports[]`（`index` / `targetname` / `origin` / `angles`）与
    /// `triggers[]`（`index` / `classname` / `target` / `origin` / `model_mins?` /
    /// `model_maxs?` / `model_planes?` / `spawnflags?` / `start_disabled?`）。
    /// 反序列化结构在此内联定义，**多余字段被 serde 忽略**（例如 trigger 的 `model`）；
    /// 缺字段的默认值：`model_planes` → 空（判定回退 AABB）、`spawnflags` → 1、
    /// `start_disabled` → false。
    ///
    /// 目的地按 JSON 原顺序全量保留（同名重复项都保留，各自带 `active = true`）；
    /// trigger 不在建表时缓存目标下标，`check` 命中时按当前 `target` 顺序查找首个
    /// `active` 且同名（ASCII 大小写不敏感）的落点——下标缓存会在目的地 Kill / 改名后失真。
    ///
    /// 参数：`json` 解析失败返回 `Err(String)`。返回值：两张表的顺序与 JSON 一致，
    /// `cooldown = 0.0`、所有 `inside = false`、所有目的地 `active = true`。
    /// 不做几何校验（凸包退化、AABB 颠倒都会按原值收下），也不校验 `target` 是否为空。
    pub fn from_json(json: &str) -> Result<Self, String> {
        // serde_json 直接解析；WasmTeleportReport 的字段结构在此内联定义
        #[derive(serde::Deserialize)]
        struct WasmTeleport {
            index: usize,
            targetname: String,
            origin: [f64; 3],
            angles: [f64; 3],
        }
        #[derive(serde::Deserialize)]
        struct WasmTrigger {
            index: usize,
            classname: String,
            target: String,
            origin: [f64; 3],
            // `model` 不出现在这里 = 不读该字段（serde 默认忽略多余键）；
            // 几何只认 model_mins / model_maxs / model_planes 三项
            model_mins: Option<[f64; 3]>,
            model_maxs: Option<[f64; 3]>,
            model_planes: Option<Vec<[f64; 4]>>,
            spawnflags: Option<u32>,
            start_disabled: Option<bool>,
            /// 名门控（`filter_activator_name` 解析结果）；缺省 = 无过滤。
            filter_name: Option<String>,
            /// trigger 原始 `filtername`，只用于无法展开的 filter 告警。
            #[serde(default)]
            filtername: Option<String>,
            #[serde(default)]
            filter_class: Option<String>,
            #[serde(default)]
            filter_team: Option<i32>,
            #[serde(default)]
            filter_unknown: bool,
            /// 名门控是否取反（filter 实体 `Negated` 键）；缺省 false。
            #[serde(default)]
            filter_negated: bool,
            #[serde(default)]
            filter_multi: Option<TeleportFilterNode>,
            #[serde(default)]
            teleport_offset: Option<[f64; 3]>,
            #[serde(default)]
            landmark_origin: Option<[f64; 3]>,
        }
        #[derive(serde::Deserialize)]
        struct WasmTeleportReport {
            teleports: Vec<WasmTeleport>,
            triggers: Vec<WasmTrigger>,
        }

        let data: WasmTeleportReport =
            serde_json::from_str(json).map_err(|e| format!("teleport JSON 解析失败: {e}"))?;

        let mut destinations = Vec::with_capacity(data.teleports.len());
        for t in &data.teleports {
            destinations.push(TeleportDestination {
                index: t.index,
                targetname: t.targetname.clone(),
                origin: t.origin,
                yaw: bsp_yaw_to_cs_yaw(t.angles[1]),
                preserve_vel_and_angles: false,
                active: true,
            });
        }

        let mut triggers = Vec::with_capacity(data.triggers.len());
        for t in &data.triggers {
            // 地图 `trigger_teleport` 的 `StartDisabled`：建表时只记初始值，运行期由
            // 实体 I/O `Enable`/`Disable` 切换 `enabled`（见 `set_trigger_enabled`）。
            let start_disabled = t.start_disabled.unwrap_or(false);
            triggers.push(TeleportTrigger {
                index: t.index,
                entry_offset: [0.0; 3],
                base_planes: None,
                classname: t.classname.clone(),
                target: t.target.clone(),
                origin: t.origin,
                planes: t
                    .model_planes
                    .clone()
                    .unwrap_or_default()
                    .iter()
                    .map(|p| [p[0], p[1], p[2], p[3]])
                    .collect(),
                mins: t.model_mins.map(|m| [m[0], m[1], m[2]]),
                maxs: t.model_maxs.map(|m| [m[0], m[1], m[2]]),
                spawnflags: t.spawnflags.unwrap_or(1),
                start_disabled,
                enabled: !start_disabled,
                filter_name: t.filter_name.clone(),
                filtername: t.filtername.clone(),
                filter_negated: t.filter_negated,
                filter_class: t.filter_class.clone(),
                filter_team: t.filter_team,
                filter_unknown: t.filter_unknown,
                filter_multi: t.filter_multi.clone(),
                inside: false,
                teleport_offset: t.teleport_offset,
                landmark_origin: t.landmark_origin,
            });
        }

        Ok(TeleportManager {
            triggers,
            destinations,
            player_name: String::new(),
            player_team: 3,
            filter_enabled: true,
            unresolved_filter_logged: false,
            cooldown: 0.0,
            recent: Vec::new(),
            claimed: false,
        })
    }

    pub(super) fn set_entry_offset(&mut self, entity: usize, offset: V3) {
        for trigger in &mut self.triggers {
            if trigger.index == entity {
                trigger.entry_offset = offset;
            }
        }
    }

    pub(super) fn claim_dynamic_touch(&mut self, entry: usize) -> bool {
        if self.claimed || self.recent.iter().any(|&(id, _)| id == entry)
            || (self.cooldown > 0. && self.recent.is_empty()) { return false; }
        self.recent.push((entry, TRIGGER_COOLDOWN));
        self.claimed = true;
        self.cooldown = TRIGGER_COOLDOWN;
        self.on_teleported();
        true
    }

    pub(super) fn owns_entry(&self, entity: usize, target: &str) -> bool {
        self.triggers.iter().any(|t| {
            t.index == entity && (!t.planes.is_empty() || (t.mins.is_some() && t.maxs.is_some()))
                && (t.teleport_offset.is_some() || (!target.trim().is_empty()
                    && t.target.eq_ignore_ascii_case(target)
                    && self.destinations.iter().any(|d| d.active && d.targetname.eq_ignore_ascii_case(target))))
        })
    }

    pub(super) fn rotate_entry(&mut self, entity: usize, pivot: V3, axes: Option<[V3; 3]>) {
        for t in self.triggers.iter_mut().filter(|t| t.index == entity) {
            let Some(rows) = axes else {
                if let Some(base) = t.base_planes.take() {
                    t.planes = base;
                }
                continue;
            };
            let base = t.base_planes.get_or_insert_with(|| std::mem::take(&mut t.planes));
            t.planes.clear();
            // 旋转法线和面距，保留玩家竖直线段与脚底探测的世界方向。
            let mut rotate = |n: V3, d: f64| {
                let r = rows.map(|row| dot(&row, &n));
                t.planes.push([r[0], r[1], r[2], d - dot(&n, &pivot) + dot(&r, &pivot)]);
            };
            if base.is_empty() {
                if let (Some(min), Some(max)) = (t.mins, t.maxs) {
                    for axis in 0..3 {
                        let mut n = [0.0; 3];
                        n[axis] = 1.0;
                        rotate(n, max[axis]);
                        n[axis] = -1.0;
                        rotate(n, -min[axis]);
                    }
                }
            } else {
                for &[x, y, z, d] in base.iter() {
                    rotate([x, y, z], d);
                }
            }
        }
    }

    /// 运行期开关某个 BSP 实体（`index`）名下的全部传送区域。
    ///
    /// 同名实体可能有多个 brush 区域（`parse_teleports` 每个 brush 一条 trigger），
    /// 全部一起切换——与实体层 `trigger_teleport` 的 `Enable`/`Disable` 语义一致。
    /// 返回**状态真的发生变化**的 trigger 条数（实体不存在或状态未变 = 0）。
    pub fn set_trigger_enabled(&mut self, entity: i32, enabled: bool) -> usize {
        if entity < 0 {
            return 0;
        }
        let mut changed = 0;
        for t in &mut self.triggers {
            if t.index as i64 == entity as i64 && t.enabled != enabled {
                t.enabled = enabled;
                changed += 1;
            }
        }
        changed
    }

    /// 某个 BSP 实体的传送区域当前是否启用（任一区域启用即 true；实体不存在 false）。
    pub fn trigger_enabled(&self, entity: i32) -> bool {
        if entity < 0 {
            return false;
        }
        self.triggers
            .iter()
            .any(|t| t.index as i64 == entity as i64 && t.enabled)
    }

    /// 运行期更新目的地落点实体的世界坐标（Y-up，响应 `AddOutput origin`）。
    /// 按 BSP 实体编号更新所有同编号记录；`active` 与否都同步，复原时可直接回到初始值。
    pub fn set_destination_origin(&mut self, entity: i32, x: f64, y: f64, z: f64) -> usize {
        if entity < 0 || !x.is_finite() || !y.is_finite() || !z.is_finite() {
            return 0;
        }
        let mut changed = 0;
        for d in &mut self.destinations {
            if d.index as i64 == entity as i64 {
                if (d.origin[0] - x).abs() > 1e-6
                    || (d.origin[1] - y).abs() > 1e-6
                    || (d.origin[2] - z).abs() > 1e-6
                {
                    d.origin = [x, y, z];
                    changed += 1;
                }
            }
        }
        changed
    }

    /// 运行期更新目的地实体的 targetname（响应 `AddOutput targetname`）。
    /// 只改名字，不改 `active`；`check` 按最新名字解析，旧名字立即失效。
    pub fn set_destination_name(&mut self, entity: i32, targetname: &str) -> usize {
        if entity < 0 {
            return 0;
        }
        let mut changed = 0;
        for d in &mut self.destinations {
            if d.index as i64 == entity as i64 && d.targetname != targetname {
                d.targetname = targetname.to_string();
                changed += 1;
            }
        }
        changed
    }

    /// 运行期标记目的地实体是否存活（实体 Kill / 重开复原由宿主同步）。
    /// 失效目的地被 `check` 跳过；同名实体按顺序回退到下一个存活项，全部失效则不传送。
    pub fn set_destination_active(&mut self, entity: i32, active: bool) -> usize {
        if entity < 0 {
            return 0;
        }
        let mut changed = 0;
        for d in &mut self.destinations {
            if d.index as i64 == entity as i64 && d.active != active {
                d.active = active;
                changed += 1;
            }
        }
        changed
    }

    /// 运行期更新 `trigger_teleport` 的目标落点名（响应 `AddOutput target` / `SetRemoteDestination`）。
    /// 目的地解析发生在 `check`，这里只写 trigger 当前的 `target` 字符串。
    pub fn set_trigger_target(&mut self, entity: i32, target: &str) -> usize {
        if entity < 0 {
            return 0;
        }
        let mut changed = 0;
        for t in &mut self.triggers {
            if t.index as i64 == entity as i64 && !t.target.eq_ignore_ascii_case(target) {
                t.target = target.to_string();
                changed += 1;
            }
        }
        changed
    }

    /// 运行期更新或清空 `trigger_teleport` 的 `landmark` 世界坐标（Y-up，对应 `AddOutput landmark`）。
    pub fn set_trigger_landmark(
        &mut self,
        entity: i32,
        has_landmark: bool,
        x: f64,
        y: f64,
        z: f64,
    ) -> usize {
        if entity < 0 {
            return 0;
        }
        let next = if has_landmark && x.is_finite() && y.is_finite() && z.is_finite() {
            Some([x, y, z])
        } else {
            None
        };
        let mut changed = 0;
        for t in &mut self.triggers {
            if t.index as i64 == entity as i64 && t.landmark_origin != next {
                t.landmark_origin = next;
                changed += 1;
            }
        }
        changed
    }

    /// 单步检测：命中就返回目标点（克隆），否则 `None`。**本函数不移动玩家**。
    ///
    /// 一次检测只接管一个入口。链内继续检测传入零步长，不消耗物理时间。
    /// 再逐个 trigger 过滤：`enabled`（运行期开关，初值 = `!start_disabled`，由实体 I/O
    /// `Enable`/`Disable` 切换）、filter 门控（`filter_unknown` 保守拒绝无法展开的循环引用；
    /// 名称/类/队伍等匹配结果按 `filter_negated` 决定是否放行，节点式门控按
    /// `filter_multi` 树求值；`filter_enabled=false` 时整段跳过）、
    /// `spawnflags` 非 0 且 0x01 / 0x40 两位都不含；全部通过后才试 A 路径
    /// （`in_trigger_zone`）、再试 B 路径（`grounded && probe_below_foot`）。
    /// 命中后：relative 直接返回偏移；其余按当前 `target` 在 `destinations` 中顺序取
    /// 首个 `active` 且同名（ASCII 大小写不敏感）的落点，找不到则 `continue` 试下一 trigger
    /// （不写冷却、不算命中）。取到后 landmark 按实时相对位移返回，否则返回目标点克隆。
    /// 命中即写 `cooldown = TRIGGER_COOLDOWN`（0.5 s）。
    ///
    /// 参数语义：`pos` 是玩家 origin（HU、Y-up），A / B 两条路径都读它；
    /// `ground_ticks` 唯一用途是算 `grounded`（调用方 `src/phys/mod.rs` 的
    /// `PhysWorld::step_core` 传的是 `Player::contact_ticks`）；`dt` 只用于递减冷却
    /// （秒，与调用方步长同单位）；
    /// `body_top` 是碰撞箱上沿相对 origin 的高度（站立 72 / 蹲伏 55，调用方传
    /// `Player::maxs()[1]`，同一处 `step_core`）。
    ///
    /// 本函数不写 trigger 的 `inside`，不清速度、不改位置。
    pub fn check(
        &mut self,
        pos: &V3,
        ground_ticks: u32,
        dt: f64,
        predict: bool,
        surfing: bool,
        body_top: f64,
    ) -> Option<TeleportDestination> {
        if predict {
            return None;
        }
        self.claimed = false;
        if self.cooldown > 0.0 {
            self.cooldown -= dt;
            // 缺失入口编号的旧录像沿用全局冷却。
            if self.recent.is_empty() { return None; }
            self.recent.retain_mut(|(_, left)| {
                *left -= dt;
                *left > 0.
            });
        }
        // 唯一的"落地"口径：调用方传进来的接触计数 > 0
        let grounded = ground_ticks > 0;

        for t in &mut self.triggers {
            if !t.enabled || self.recent.iter().any(|&(id, _)| id == t.index) {
                continue;
            }
            let is_relative = t.teleport_offset.is_some();
            let is_landmark = t.landmark_origin.is_some();
            // 滑行中不触发普通传送区（避免贴坡时误触回卷）；landmark/relative 传送门不受限
            if surfing && !is_relative && !is_landmark {
                continue;
            }
            // 门控：无法展开的 filter 图（循环引用）在开启判定时保守拒绝（每实例告警一次）；
            // 未知 / 非 filter 引用在上游解析为无门控，直接通过。
            // `filter_enabled=false` 是回退开关（`__vbspTeleportFilterOff`）。
            if self.filter_enabled {
                if t.filter_unknown {
                    if !self.unresolved_filter_logged {
                        self.unresolved_filter_logged = true;
                        log_unresolved_teleport_filter(t.index, t.filtername.as_deref());
                    }
                    continue;
                }
                if let Some(node) = t.filter_multi.as_ref() {
                    if !eval_filter_node(node, &self.player_name, self.player_team) {
                        continue;
                    }
                } else {
                    let matched = if let Some(f) = t.filter_name.as_deref() {
                        if f.eq_ignore_ascii_case("!player") {
                            true
                        } else {
                            name_matches(f, &self.player_name)
                        }
                    } else if let Some(f) = t.filter_class.as_deref() {
                        name_matches(f, "player")
                    } else if let Some(team) = t.filter_team {
                        i64::from(self.player_team) == i64::from(team)
                    } else {
                        true
                    };
                    if matched == t.filter_negated {
                        continue;
                    }
                }
            }
            // 客户端掩码过滤：值非 0 且 0x01、0x40 两位都不含 → 该 trigger 对玩家不生效。
            // **值恰为 0 时不跳过**（0 绕过这一道过滤）；上游在键缺失或无法解析时给的是 1，
            // 所以 0 只来自实体上显式配置的 spawnflags=0。
            if t.spawnflags != 0 && (t.spawnflags & 0x01) == 0 && (t.spawnflags & 0x40) == 0 {
                continue;
            }
            // A 路径：整条身体线段与凸包相交（gap 只在"落地 + 斜面"时生效）
            // B 路径：落地才探测脚底下方（落地是启用条件，不是触发事件本身）
            let local = [
                pos[0] - t.entry_offset[0],
                pos[1] - t.entry_offset[1],
                pos[2] - t.entry_offset[2],
            ];
            let hit = in_trigger_zone(&local, body_top, t, grounded)
                || (grounded && probe_below_foot(&local, t));
            if hit {
                if let Some(off) = t.teleport_offset {
                    self.recent.push((t.index, TRIGGER_COOLDOWN));
                    self.claimed = true;
                    self.cooldown = TRIGGER_COOLDOWN;
                    return Some(TeleportDestination {
                        index: t.index,
                        targetname: if t.target.is_empty() {
                            String::from("relative")
                        } else {
                            t.target.clone()
                        },
                        origin: [pos[0] + off[0], pos[1] + off[1], pos[2] + off[2]],
                        yaw: 0.0,
                        preserve_vel_and_angles: true,
                        active: true,
                    });
                }
                // 清空目标应断开链接，不能匹配同样被清空名字的落点。
                if t.target.trim().is_empty() {
                    continue;
                }
                // 目标按实体顺序动态解析：同名首个失活后回退到下一个存活项，改名立即生效。
                let Some(dest) = self
                    .destinations
                    .iter()
                    .find(|d| d.active && d.targetname.eq_ignore_ascii_case(&t.target))
                else {
                    continue;
                };
                self.recent.push((t.index, TRIGGER_COOLDOWN));
                self.claimed = true;
                self.cooldown = TRIGGER_COOLDOWN;
                if let Some(lm) = t.landmark_origin {
                    return Some(TeleportDestination {
                        index: dest.index,
                        targetname: dest.targetname.clone(),
                        origin: [
                            dest.origin[0] + pos[0] - lm[0],
                            dest.origin[1] + pos[1] - lm[1],
                            dest.origin[2] + pos[2] - lm[2],
                        ],
                        yaw: dest.yaw,
                        preserve_vel_and_angles: true,
                        active: true,
                    });
                }
                return Some(dest.clone());
            }
        }
        None
    }

    /// 传送后的状态复位：把所有 trigger 的 `inside` 清回 false。
    /// **不碰 `cooldown`**：步内命中时 `check` 已经把冷却置为 0.5 s，这里刻意保留，
    /// 防止落点仍在触发区内时每 tick 重复传送；外部重定位（`respawn` / `teleport_to` /
    /// `teleport_to_spawn`）才用 `reset_cooldown` 清零。
    ///
    /// 唯一调用点是步内触发路径；`PhysWorld::teleport_to` / `teleport_to_spawn` 不走这里。
    pub fn on_teleported(&mut self) {
        for t in &mut self.triggers {
            t.inside = false;
        }
    }

    /// 冷却清零（直接写 0.0，不做递减）。
    /// 调用点：掉落死亡后、`src/phys/mod.rs` 的 `PhysWorld::respawn` /
    /// `PhysWorld::teleport_to` / `PhysWorld::teleport_to_spawn`。
    /// **步内命中传送不调它**（否则落点若仍在触发区内会每 tick 重传）。
    pub fn reset_cooldown(&mut self) {
        self.cooldown = 0.0;
        self.recent.clear();
        self.claimed = false;
    }

    // ======================================================================
    // 种子面通道：给 phys::seed 的整实例投影用（scratch 实例单向写入）。
    // 这里读写的两个字段都不参与 check 的判定，通道存在只为让状态投影完整。
    // ======================================================================

    /// 种子面：直接写私有字段 `cooldown`，不做范围校验（负值、超过 0.5 的值都原样收下）。
    /// 读取方是 `cooldown_value`，进出通道是 `seed::SeedState.teleport_cooldown`。
    ///
    /// **命中后会跨 tick 存活**：`check` 命中置 0.5 s，`step_core` 不再把它清零，
    /// 后续 tick 由 `check` 递减；落点仍在触发区内时也不会每 tick 重传。
    /// 播种它用于全量投影的字段完整性，也可用于测试构造冷却中的状态。
    pub fn seed_cooldown(&mut self, v: f64) {
        self.reset_cooldown();
        self.cooldown = v;
    }

    /// 种子面：读私有字段 `cooldown` 的当前值（`src/phys/seed.rs` 的 `extract_seed` 导出用）。
    /// 不做任何加工，冷却是负值也照样返回。
    pub fn cooldown_value(&self) -> f64 {
        self.cooldown
    }

    /// 种子面：按顺序逐 trigger 写 `inside` 位。`bits.len()` 必须等于 `self.triggers.len()`，
    /// 否则返回 `Err(String)` 且**一位都不写**（防错位播种）。
    /// 长度校验在调用链上出现两次：`src/phys/seed.rs` 的 `apply_seed` 先校验一次，
    /// 这里是第二次。
    pub fn seed_trigger_inside(&mut self, bits: &[bool]) -> Result<(), String> {
        if bits.len() != self.triggers.len() {
            return Err(format!(
                "set_state_ex: triggers_inside 长度 {} != 本实例 triggers {}",
                bits.len(),
                self.triggers.len()
            ));
        }
        for (t, &v) in self.triggers.iter_mut().zip(bits.iter()) {
            t.inside = v;
        }
        Ok(())
    }

    /// 种子面：按 `triggers` 的数组顺序导出全部 `inside` 位（`src/phys/seed.rs` 的
    /// `extract_seed` 用）。只读，不改任何状态。
    pub fn trigger_inside_vec(&self) -> Vec<bool> {
        self.triggers.iter().map(|t| t.inside).collect()
    }
}

/// filter 名字/类名匹配，与 TS 实体层 `namesMatch`
/// （`src/ts-shared/entity/entity-list.ts`）逐分支一致：
/// 从首字符起按大小写不敏感比较 ASCII，全部字符同时耗尽返回 true；否则查询在
/// 首个不匹配位置（或模式末尾）的字符是 `*` 即返回 true。
/// 因此空模式只匹配空名字，`*` 匹配任意名字，末尾 `*` 是前缀通配，内部 `*` 只在
/// 不匹配位置返回 true（不要求后缀匹配）。`?` 不当通配符。
pub fn name_matches(pattern: &str, name: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let n: Vec<char> = name.chars().collect();
    let mut i = 0usize;
    while i < n.len() && i < p.len() {
        if n[i] == p[i] || n[i].eq_ignore_ascii_case(&p[i]) {
            i += 1;
            continue;
        }
        break;
    }
    if i == p.len() && i == n.len() {
        return true;
    }
    p.get(i) == Some(&'*')
}

/// 递归求值 `filter_multi` 组合门控树（支持 AND / OR、Negated 与嵌套 `filter_multi`），
/// 以及与玩家状态无关的 `filter_enemy` / 恒真 / 恒假单一节点；语义对齐 TS `passesFilter`。
///
/// 每个节点的 `negated` 只作用于本节点的基础结果；`Multi` 先合并子节点结果（OR 空集为
/// false，AND 空集为 true）再做取反。
fn eval_filter_node(node: &TeleportFilterNode, player_name: &str, player_team: u32) -> bool {
    match node {
        TeleportFilterNode::Name { pattern, negated } => {
            let matched = pattern.eq_ignore_ascii_case("!player") || name_matches(pattern, player_name);
            matched != *negated
        }
        TeleportFilterNode::Class { pattern, negated } => {
            name_matches(pattern, "player") != *negated
        }
        TeleportFilterNode::Team { team, negated } => {
            (i64::from(player_team) == i64::from(*team)) != *negated
        }
        // filter_enemy：空模式匹配任意玩家（默认通过），否则按名模式匹配；没有 `!player` 特判。
        TeleportFilterNode::Enemy { pattern, negated } => {
            let matched = pattern.is_empty() || name_matches(pattern, player_name);
            matched != *negated
        }
        TeleportFilterNode::Constant { pass, negated } => *pass != *negated,
        TeleportFilterNode::Multi {
            or_mode,
            negated,
            children,
        } => {
            let base = if *or_mode {
                children
                    .iter()
                    .any(|c| eval_filter_node(c, player_name, player_team))
            } else {
                children
                    .iter()
                    .all(|c| eval_filter_node(c, player_name, player_team))
            };
            base != *negated
        }
    }
}

/// 无法展开的 filter 图告警：浏览器端写一次 console.warn，宿主单测写一次 stderr。
/// 调用点只在 `check` 首次遇到 `filter_unknown` 时触发，不随 tick 重复。
#[cfg(target_arch = "wasm32")]
fn log_unresolved_teleport_filter(trigger_index: usize, filtername: Option<&str>) {
    use wasm_bindgen::{JsCast, JsValue};
    let msg = format!(
        "[teleport] 无法展开的传送过滤器（循环引用），保守拒绝触发: trigger={trigger_index} filtername={}",
        filtername.unwrap_or("<none>")
    );
    if let Ok(console) = js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("console")) {
        if let Ok(warn) = js_sys::Reflect::get(&console, &JsValue::from_str("warn")) {
            if let Ok(func) = warn.dyn_into::<js_sys::Function>() {
                let _ = func.call1(&console, &JsValue::from_str(&msg));
            }
        }
    }
}

/// 宿主环境的同一告警出口。
#[cfg(not(target_arch = "wasm32"))]
fn log_unresolved_teleport_filter(trigger_index: usize, filtername: Option<&str>) {
    eprintln!(
        "[teleport] 无法展开的传送过滤器（循环引用），保守拒绝触发: trigger={trigger_index} filtername={}",
        filtername.unwrap_or("<none>")
    );
}

/// B 路径：脚底往下 `FOOT_PROBE_DEPTH` 的**闭区间** `[pos.y - 8, pos.y]` 是否与 trigger
/// 相交。落地与否由调用方判定（`check` 只在 `grounded` 时调进来），本函数不看落地状态、
/// 也不加 `gap`。
///
/// 凸包分支：对每条平面解 `n1 * y = d - n0 * x - n2 * z`（竖直线段在 x / z 上是常数）。
/// `|n1| < 1e-9` 的竖直平面只约束 XZ —— `rhs < -0.001` 直接 `false`，否则 `continue`；
/// 其余平面收窄 Y 区间：`n1 > 0` 收 `hi`，`n1 < 0` 收 `lo`。初始 `lo = -inf`、`hi = +inf`，
/// 全为竖直平面时区间不设限。判定式 `pos.y - 8 <= hi && pos.y >= lo`，是纯区间夹取，
/// 不对线段做离散采样。
///
/// AABB 回退分支：`planes` 为空时用 `mins` / `maxs`（任一为 `None` 即 `false`）——
/// XZ 必须落在盒内（含边界），且下探区间与盒的 Y 区间相交。
///
/// 只读参数与 trigger：不写状态、不看 `spawnflags` / `start_disabled` / `inside`
/// （那些过滤在 `check`）。
fn probe_below_foot(pos: &V3, t: &TeleportTrigger) -> bool {
    let mut lo = f64::NEG_INFINITY;
    let mut hi = f64::INFINITY;
    let mut has_planes = false;
    for p in &t.planes {
        has_planes = true;
        // 竖直线段上 x、z 固定：n1 * y = d - n0*x - n2*z
        let rhs = p[3] - p[0] * pos[0] - p[2] * pos[2];
        if p[1].abs() < 1e-9 {
            // 竖直平面：只约束 XZ，必须在内侧（rhs = d - n0*x - n2*z ≥ 0），容差 0.001
            if rhs < -0.001 {
                return false;
            }
            continue;
        }
        let yc = rhs / p[1];
        if p[1] > 0.0 {
            hi = hi.min(yc);
        } else {
            lo = lo.max(yc);
        }
    }
    if !has_planes {
        // 无凸包 → AABB 回退：XZ 落在盒内（含边界）且下探区间与盒的 Y 区间相交
        let (Some(min), Some(max)) = (&t.mins, &t.maxs) else {
            return false;
        };
        return pos[0] >= min[0]
            && pos[0] <= max[0]
            && pos[2] >= min[2]
            && pos[2] <= max[2]
            && pos[1] - FOOT_PROBE_DEPTH <= max[1]
            && pos[1] >= min[1];
    }
    // 凸包 Y 区间为空（lo > hi）= 该竖直线上没有任何点在所有半空间内 ⇒ 不相交。
    // 缺这一判会把"lo 高于 hi"的退化/楔形凸包当成无限区间，与上方平面无交集的位置也判命中
    //（凸多面体外侧会导致假阳性传送）。
    if lo > hi {
        return false;
    }
    // 下探区间 [pos.y - FOOT_PROBE_DEPTH, pos.y] 与凸包 Y 区间 [lo, hi] 是否相交
    pos[1] - FOOT_PROBE_DEPTH <= hi && pos[1] >= lo
}

/// A 路径的贴面容差（HU，**只有"落地 + 斜面"才取这个值**，否则 gap = 0）：
/// 命中判据的上界放宽为 `hi + 64`，即脚底允许高于凸包顶 64。
///
/// 唯一读点在 `in_trigger_zone`；"是不是斜面"由 `is_sloped` 判定（凸包中存在
/// `|ny| ∈ (0.05, 0.95)` 的平面）。平面 trigger 与空中状态都不吃这个容差；
/// B 路径也不读它。
///
/// 需要它的原因：判据里的 Y 是玩家 origin（盒底中心，`mins[1] = 0`），站在斜面上时
/// origin 高于实际接触点；gap 固定为 0 时这类"已踩到区域"的落地判定会落空。
const TRIGGER_FACE_GAP: f64 = 64.0;

/// trigger 的凸包里是否含倾斜面：存在平面满足 `0.05 < |ny| < 0.95`。
/// 竖直平面（`|ny| ≈ 0`）与水平面（`|ny| ≈ 1`）都不算。
/// 只看 `planes`，不看 AABB 回退路径；唯一调用点是 `in_trigger_zone` 的 gap 条件。
fn is_sloped(t: &TeleportTrigger) -> bool {
    t.planes
        .iter()
        .any(|p| p[1].abs() > 0.05 && p[1].abs() < 0.95)
}

/// A 路径：玩家竖直线段 `[pos.y, pos.y + body_top]` 是否与 trigger 相交。
///
/// 凸包夹取与 `probe_below_foot` 共用同一套解法（竖直平面约束 XZ、其余平面收窄
/// Y 区间 `[lo, hi]`），差别只有两处：这里用整条身体线段（下界是
/// `pos.y + body_top`），并且按 `grounded && is_sloped(t)` 决定是否加
/// `TRIGGER_FACE_GAP` 的 gap。
///
/// gap **只加在判据上界**（`pos.y <= hi + gap`）；下界 `pos.y + body_top >= lo` 不加。
/// 因此"落地 + 斜面"时脚底能高于凸包顶 64，空中与平面 trigger 都是严格相交。
///
/// `planes` 为空时回退 AABB：XZ 在盒内（含边界）+ 身体线段与盒的 Y 区间相交
/// （上界同样含 gap）；`mins` / `maxs` 缺失返回 `false`。
///
/// 只读参数与 trigger：不写状态、不看 `spawnflags` / `start_disabled` / `inside`。
fn in_trigger_zone(pos: &V3, body_top: f64, t: &TeleportTrigger, grounded: bool) -> bool {
    let mut lo = f64::NEG_INFINITY;
    let mut hi = f64::INFINITY;
    let mut has_planes = false;
    for p in &t.planes {
        has_planes = true;
        // 竖直线 x,z 固定：n1*y = d - n0*x - n2*z
        let rhs = p[3] - p[0] * pos[0] - p[2] * pos[2];
        if p[1].abs() < 1e-9 {
            // 竖直平面：XZ 必须在内侧（rhs = d-n0*x-n2*z ≥ 0）
            if rhs < -0.001 {
                return false;
            }
            continue;
        }
        let yc = rhs / p[1];
        if p[1] > 0.0 {
            hi = hi.min(yc);
        } else {
            lo = lo.max(yc);
        }
    }
    // gap：只有"落地 + 斜面"两点同时成立才抬高；平面 trigger 与空中都是 0
    let gap = if grounded && is_sloped(t) {
        TRIGGER_FACE_GAP
    } else {
        0.0
    };
    if !has_planes {
        // 无凸包 → AABB 回退：XZ 落在盒内（含边界）且身体线段与盒的 Y 区间相交
        let (Some(min), Some(max)) = (&t.mins, &t.maxs) else {
            return false;
        };
        return pos[0] >= min[0]
            && pos[0] <= max[0]
            && pos[2] >= min[2]
            && pos[2] <= max[2]
            && pos[1] <= max[1] + gap
            && pos[1] + body_top >= min[1];
    }
    // 同 probe_below_foot：空区间（lo > hi）即不相交，先判空再套 gap。
    // gap 只放宽上界；空区间若不先拦，lo 永远满足不了 lower bound 之外的位置会被
    // gap 掩盖成命中（楔形/退化凸包外侧假阳性）。
    if lo > hi {
        return false;
    }
    // 身体线段与凸包 Y 区间相交：gap 只放宽上界（脚底可高于凸包顶），下界不放松
    pos[1] <= hi + gap && pos[1] + body_top >= lo
}

/// 掉落死亡判定：`pos[1] < death_y` 时返回 `Some(*spawn)`，否则 `None`。
///
/// 严格小于（恰好等于阈值不算死亡）；返回的就是传进来的那个出生点。
/// 本函数不移动玩家、不改冷却、不发事件 —— `src/phys/mod.rs` 的 `PhysWorld::step_core`
/// 拿到 `Some` 之后自己置 `PhysEvent::Death`、调 `Player::respawn` 并复位冷却。
pub fn check_death(pos: &V3, death_y: f64, spawn: &V3) -> Option<V3> {
    if pos[1] < death_y {
        Some(*spawn)
    } else {
        None
    }
}
