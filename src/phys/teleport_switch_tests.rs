//! `TeleportManager` 运行期启用开关（`set_trigger_enabled` / `trigger_enabled`）的回归测试。
//!
//! 背景：地图 `trigger_teleport` 常带 `StartDisabled`（ze_cursed 的 tp_stage01/02 传送盒），
//! 靠实体 I/O `Enable` 在阶段推进后打开。`from_json` 必须把 `start_disabled` 当作运行期开关的
//! 初始状态，而非永久禁用；运行期 `Enable` / `Disable` 改实体层 `disabled` 时必须同步到 Rust
//! 静态传送表，否则玩家永远传不过去。这里锁定「初始关 → 开关后能触发 → 再关掉不触发」这条语义。

use crate::phys::teleport::TeleportManager;

#[test]
fn dynamic_touch_preserves_relative_motion_and_shares_native_cooldown() {
    let mut w = crate::phys::PhysWorld::new();
    let json = r#"{"teleports":[],"triggers":[{"index":1,"classname":"trigger_teleport_relative",
        "target":"","origin":[0,0,0],"model_mins":[-32,-8,-32],"model_maxs":[32,80,32],
        "teleport_offset":[20,0,0],"spawnflags":1}]}"#;
    w.build_world("[]", "[]", json, 0., 0., 0., 45.).unwrap();
    w.player.velocity = [10., 20., 30.];
    assert!(w.teleport_from_trigger(1., 2., 3., 0., true, 1));
    assert_eq!(w.player.velocity, [10., 20., 30.]);
    assert_eq!(w.player.prev_origin, [1., 2., 3.]);
    assert!(!w.teleport_from_trigger(0., 0., 0., 30., false, 1));
    assert!(w.teleport.check(&[0.; 3], 0, 0.01, false, false, 72.).is_none());
    w.respawn();
    assert!(w.teleport.check(&[0.; 3], 0, 0.01, false, false, 72.).is_some());
    assert!(!w.teleport_from_trigger(0., 0., 0., 30., false, 1));
    w.respawn();
    assert!(w.teleport_from_trigger(4., 5., 6., 30., false, 1));
    assert_eq!(w.player.yaw, 30.);
}

#[test]
fn rotating_entry_keeps_world_pivot_offset_cooldown_and_reset() {
    let mut w = crate::phys::PhysWorld::new();
    let json = r#"{"teleports":[{"index":9,"targetname":"exit","origin":[1000,0,0],"angles":[0,90,0]}],
        "triggers":[{"index":7,"classname":"trigger_teleport","target":"exit","origin":[10,0,0],
        "model_mins":[90,-8,-8],"model_maxs":[130,80,8],"spawnflags":1}]}"#;
    w.build_world("[]", "[]", json, 0.0, 0.0, 0.0, 0.0).unwrap();
    assert!(w.owns_teleport(7, "EXIT"));
    assert!(!w.owns_teleport(7, "dynamic"));
    assert!(!w.owns_teleport(8, "exit"));
    let hit = |w: &mut crate::phys::PhysWorld, x, z| {
        w.teleport.check(&[x, 0.0, z], 0, 0.016, false, false, 72.0).is_some()
    };
    for _ in 0..2 {
        w.set_teleport_rotation(7, 10.0, 0.0, 0.0, 0.0, std::f64::consts::FRAC_PI_2, 0.0);
    }
    w.set_brush_offset(7, 10.0, 0.0, 0.0);
    assert!(!hit(&mut w, 120.0, 0.0));
    assert!(!hit(&mut w, 10.0, -100.0));
    assert!(hit(&mut w, 20.0, -100.0));
    assert!(!hit(&mut w, 20.0, -100.0));
    w.teleport.reset_cooldown();
    w.set_teleport_rotation(7, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    assert!(!hit(&mut w, 20.0, -100.0));
    assert!(hit(&mut w, 120.0, 0.0));
}

#[test]
fn moving_trigger_without_solid_brush_uses_absolute_offset_for_all_regions() {
    let mut w = crate::phys::PhysWorld::new();
    let json = r#"{"teleports":[],"triggers":[
        {"index":7,"classname":"trigger_teleport","target":"a","origin":[0,0,0],
         "model_mins":[-32,-8,-32],"model_maxs":[32,80,32],"teleport_offset":[1000,0,0]},
        {"index":7,"classname":"trigger_teleport","target":"b","origin":[0,0,0],
         "model_mins":[96,-8,-32],"model_maxs":[160,80,32],"teleport_offset":[0,0,500]}
    ]}"#;
    w.build_world("[]", "[]", json, 0.0, 0.0, 0.0, 0.0).unwrap();
    for _ in 0..2 {
        assert_eq!(w.set_brush_offset(7, 512.0, 128.0, -64.0), 0);
    }
    let check = |w: &mut crate::phys::PhysWorld, pos| {
        w.teleport.reset_cooldown();
        w.teleport.check(&pos, 0, 0.016, false, false, 72.0).map(|d| d.origin)
    };
    assert_eq!(check(&mut w, [0.0; 3]), None);
    assert_eq!(check(&mut w, [512.0, 128.0, -64.0]), Some([1512.0, 128.0, -64.0]));
    assert_eq!(check(&mut w, [640.0, 128.0, -64.0]), Some([640.0, 128.0, 436.0]));
    w.set_brush_offset(7, 0.0, 0.0, 0.0);
    assert_eq!(check(&mut w, [512.0, 128.0, -64.0]), None);
    assert_eq!(check(&mut w, [0.0; 3]), Some([1000.0, 0.0, 0.0]));
}

/// 一个 128×128×128 的 AABB 传送区，落点固定；`start_disabled` 由调用方决定。
fn manager_with_start_disabled(start_disabled: bool) -> TeleportManager {
    let json = format!(
        r#"{{
            "teleports": [{{ "index": 900, "targetname": "tp_dest", "origin": [4096.0, 512.0, 512.0], "angles": [0.0, 90.0, 0.0] }}],
            "triggers": [{{
                "index": 194,
                "classname": "trigger_teleport",
                "target": "tp_dest",
                "origin": [0.0, 0.0, 0.0],
                "model_mins": [-64.0, -64.0, -64.0],
                "model_maxs": [64.0, 64.0, 64.0],
                "spawnflags": 1,
                "start_disabled": {}
            }}]
        }}"#,
        start_disabled
    );
    TeleportManager::from_json(&json).expect("teleport json 应能解析")
}

/// 站在传送区中心的一步检测（模拟 `PhysWorld::step_core` 的调用口径）。
fn check_at_origin(m: &mut TeleportManager) -> bool {
    m.check(
        &[0.0, 0.0, 0.0],
        1,    // ground_ticks > 0（落地）
        0.016,
        false, // predict
        false, // surfing
        72.0,  // body_top
    )
    .is_some()
}

#[test]
fn start_disabled_trigger_does_not_fire_until_enabled() {
    let mut m = manager_with_start_disabled(true);
    // 初始关（StartDisabled）：区域在脚下也不触发。
    assert!(!check_at_origin(&mut m), "StartDisabled 的传送区不应触发");
    assert!(!m.trigger_enabled(194));

    // 实体层 Enable 推过来：打开后同一位置立即触发。
    assert_eq!(m.set_trigger_enabled(194, true), 1, "应切换 1 条 trigger");
    assert!(m.trigger_enabled(194));
    assert!(check_at_origin(&mut m), "Enable 后传送区应触发");
    // 命中后 check 已置 0.5s 冷却；清掉再看落点字段。
    m.reset_cooldown();
    let dest = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("冷却清掉后应再次触发");
    assert_eq!(dest.index, 900);
    assert_eq!(dest.targetname, "tp_dest");

    // 再 Disable：关掉后不再触发。
    m.reset_cooldown();
    assert_eq!(m.set_trigger_enabled(194, false), 1);
    assert!(!m.trigger_enabled(194));
    assert!(!check_at_origin(&mut m), "Disable 后传送区不应触发");
}

#[test]
fn normal_trigger_starts_enabled() {
    let mut m = manager_with_start_disabled(false);
    assert!(m.trigger_enabled(194));
    assert!(check_at_origin(&mut m), "未标记 StartDisabled 的传送区初始应可用");
}

#[test]
fn set_trigger_enabled_is_idempotent_and_handles_unknown_entity() {
    let mut m = manager_with_start_disabled(true);
    // 未知实体 / 负数 / 重复设置同一状态都不算变化。
    assert_eq!(m.set_trigger_enabled(-1, true), 0);
    assert_eq!(m.set_trigger_enabled(999, true), 0);
    assert_eq!(m.set_trigger_enabled(194, false), 0, "初始就是关，重复关不应算变化");
    assert_eq!(m.set_trigger_enabled(194, true), 1);
    assert_eq!(m.set_trigger_enabled(194, true), 0, "重复开不应算变化");
}

#[test]
fn relative_teleport_works_while_surfing_and_preserves_targetname() {
    let json = r#"{
        "teleports": [],
        "triggers": [{
            "index": 1045,
            "classname": "trigger_teleport",
            "target": "destination",
            "origin": [0.0, 0.0, 0.0],
            "model_mins": [-64.0, -64.0, -64.0],
            "model_maxs": [64.0, 64.0, 64.0],
            "teleport_offset": [1000.0, 500.0, -200.0]
        }]
    }"#;
    let mut mgr = TeleportManager::from_json(json).expect("relative teleport json");
    let dest = mgr
        .check(&[10.0, 20.0, 30.0], 0, 0.01, false, true, 72.0)
        .expect("relative teleport should fire even when surfing=true");
    assert_eq!(dest.targetname, "destination");
    assert!(dest.preserve_vel_and_angles);
    assert_eq!(dest.origin, [1010.0, 520.0, -170.0]);
}

#[test]
fn set_velocity_clears_on_ground_on_upward_launch_and_ignores_nan() {
    let mut pw = crate::phys::PhysWorld::new();
    pw.build_world(
        "[]",
        "[]",
        r#"{"teleports":[],"triggers":[]}"#,
        0.0,
        0.0,
        0.0,
        0.0,
    )
    .expect("build_world");
    pw.set_state(0.0, 0.0, 0.0, 0.0, 0.0, 100.0, 0.0, 0.0, true);
    pw.set_velocity(1500.0, 0.0, 0.0);
    let mut buf = [0.0f64; 13];
    pw.state_into(&mut buf);
    assert_eq!(buf[5], 1500.0);
    assert_eq!(buf[8], 1.0);

    pw.set_velocity(200.0, 2000.0, -100.0);
    pw.state_into(&mut buf);
    assert_eq!(buf[5], 200.0);
    assert_eq!(buf[6], 2000.0);
    assert_eq!(buf[7], -100.0);
    assert_eq!(buf[8], 0.0);

    pw.set_velocity(f64::NAN, 0.0, 0.0);
    pw.state_into(&mut buf);
    assert_eq!(buf[5], 200.0);
}

/// 在基础传送区 JSON 上追加 filter 字段；覆盖物理层从 wasm 产物读取的完整 trigger 形状。
fn manager_with_filter_fields(extra: &str) -> TeleportManager {
    let json = [
        r#"{"teleports":[{"index":900,"targetname":"tp_dest","origin":[4096.0,512.0,512.0],"angles":[0.0,90.0,0.0]}],"triggers":[{"index":194,"classname":"trigger_teleport","target":"tp_dest","origin":[0.0,0.0,0.0],"model_mins":[-64.0,-64.0,-64.0],"model_maxs":[64.0,64.0,64.0],"spawnflags":1,"start_disabled":false"#,
        extra,
        r#"}]}"#,
    ]
    .concat();
    TeleportManager::from_json(&json).expect("带 filter 字段的 teleport json 应能解析")
}

#[test]
fn name_filter_matches_raw_targetname_and_player_pseudo() {
    let mut m = manager_with_filter_fields(
        r#","filtername":"ghost","filter_name":"ghost","filter_negated":false,"filter_unknown":false"#,
    );
    assert!(!check_at_origin(&mut m), "空 targetname 不匹配 ghost");
    m.player_name = "Ghost".into();
    assert!(check_at_origin(&mut m), "名称匹配应忽略 ASCII 大小写");

    let mut negated = manager_with_filter_fields(
        r#","filter_name":"ghost","filter_negated":true,"filter_unknown":false"#,
    );
    negated.player_name = "ghost".into();
    assert!(
        !check_at_origin(&mut negated),
        "Negated=true 时匹配者不得放行"
    );
    negated.reset_cooldown();
    negated.player_name = "other".into();
    assert!(
        check_at_origin(&mut negated),
        "Negated=true 时不匹配者应放行"
    );

    // `!player` 直接匹配玩家伪实体，与空的 player_name 无关。
    let mut player_only = manager_with_filter_fields(
        r#","filter_name":"!player","filter_negated":false,"filter_unknown":false"#,
    );
    assert!(check_at_origin(&mut player_only), "!player 应命中玩家");
    let mut not_player = manager_with_filter_fields(
        r#","filter_name":"!PLAYER","filter_negated":true,"filter_unknown":false"#,
    );
    assert!(!check_at_origin(&mut not_player), "!PLAYER 取反应拒绝玩家");
}

#[test]
fn class_filter_tests_player_classname() {
    let mut match_player = manager_with_filter_fields(
        r#","filter_class":"PLAY*","filter_negated":false,"filter_unknown":false"#,
    );
    assert!(
        check_at_origin(&mut match_player),
        "玩家伪实体 classname=player"
    );
    let mut other_class = manager_with_filter_fields(
        r#","filter_class":"func_buyzone","filter_negated":false,"filter_unknown":false"#,
    );
    assert!(!check_at_origin(&mut other_class));
}

#[test]
fn team_filter_defaults_to_ct_and_compares_player_team() {
    let mut ct_filter = manager_with_filter_fields(
        r#","filter_team":3,"filter_negated":false,"filter_unknown":false"#,
    );
    assert_eq!(ct_filter.player_team, 3, "未设置前玩家队伍默认 3=CT");
    assert!(check_at_origin(&mut ct_filter), "默认 CT 应通过 filter_CT");

    let mut t_filter = manager_with_filter_fields(
        r#","filter_team":2,"filter_negated":false,"filter_unknown":false"#,
    );
    assert!(!check_at_origin(&mut t_filter), "默认 CT 不应通过 filter_T");
    t_filter.player_team = 2;
    assert!(check_at_origin(&mut t_filter), "切到 T 后应通过 filter_T");
    ct_filter.reset_cooldown();
    ct_filter.player_team = 2;
    assert!(
        !check_at_origin(&mut ct_filter),
        "CT 过滤器在玩家切 T 后应拒绝"
    );

    let mut negated = manager_with_filter_fields(
        r#","filter_team":3,"filter_negated":true,"filter_unknown":false"#,
    );
    assert!(!check_at_origin(&mut negated), "Negated CT 过滤器应拒绝 CT");
    negated.reset_cooldown();
    negated.player_team = 2;
    assert!(check_at_origin(&mut negated), "Negated CT 过滤器应放行 T");
}

#[test]
fn unresolved_cyclic_filter_is_rejected_until_filter_gate_is_disabled() {
    // 无法静态展开的 filter 图（上游解析出环）即使带 Negated=true 也不得放行。
    let mut m = manager_with_filter_fields(
        r#","filtername":"f_cycle","filter_negated":true,"filter_unknown":true"#,
    );
    assert!(!check_at_origin(&mut m));
    assert!(!check_at_origin(&mut m), "重复检测仍由同一 manager 拒绝");
    m.filter_enabled = false;
    assert!(
        check_at_origin(&mut m),
        "关闭 filter 门控的逃生开关后应恢复"
    );
    m.filter_enabled = true;
    m.reset_cooldown();
    assert!(!check_at_origin(&mut m), "重新开启 filter 门控后仍应拒绝");
}

#[test]
fn legacy_filter_name_and_negated_json_still_work() {
    let mut m = manager_with_filter_fields(
        r#","filter_name":"ghost","filter_negated":true,"filter_unknown":false"#,
    );
    assert!(
        check_at_origin(&mut m),
        "旧字段单独提供时无 player_name 仍按取反语义放行"
    );
    let mut plain = manager_with_filter_fields("");
    assert_eq!(plain.triggers[0].filter_name, None);
    assert_eq!(plain.triggers[0].filter_class, None);
    assert_eq!(plain.triggers[0].filter_team, None);
    assert!(!plain.triggers[0].filter_unknown);
    assert!(!plain.triggers[0].filter_negated);
    assert!(plain.triggers[0].filter_multi.is_none());
    assert!(
        check_at_origin(&mut plain),
        "没有任何 filter 字段的触发器直接放行"
    );
}

#[test]
fn name_matches_follows_ts_names_match_wildcard_rules() {
    use crate::phys::teleport::name_matches;

    assert!(name_matches("", ""), "空模式匹配空名字");
    assert!(!name_matches("", "alice"));
    assert!(!name_matches("alice", ""));
    assert!(name_matches("*", ""), "* 匹配任意名字（含空）");
    assert!(name_matches("*", "alice"));
    assert!(name_matches("", ""));
    assert!(name_matches("Ali*", "alice"), "前缀通配忽略 ASCII 大小写");
    assert!(name_matches("ghost", "GHOST"), "无通配时是完整等值");
    assert!(!name_matches("ghost", "ghostly"), "无末尾 * 不做前缀匹配");
    assert!(name_matches("bob*", "bobby"));
    assert!(name_matches("a*e", "abc"), "首个不匹配处为 * 即通配");
    assert!(name_matches("*bob", "xbob"), "开头 * 在首个字符处即通配");
    assert!(!name_matches("a?c", "abc"), "? 不是通配符");
    assert!(!name_matches("alice", "alice2"));
    assert!(
        !name_matches("later_*", "later"),
        "TS 只在当前失配位置认 *，名字先结束时不以 * 兜底"
    );
    assert!(
        name_matches("filter_*_suffix", "filter_a"),
        "首个失配处是 * 就通过，不要求 * 在模式末尾"
    );
    assert!(!name_matches("filter_*", ""), "空名字不会被带前缀的 * 模式匹配");
}

#[test]
fn multi_filter_evaluates_and_or_and_negated_trees() {
    // AND：必须同时满足 team=3(CT) 且 targetname=vip*
    let mut and_mgr = manager_with_filter_fields(
        r#","filtername":"f_ct_vip","filter_multi":{"kind":"multi","or_mode":false,"negated":false,"children":[{"kind":"team","team":3,"negated":false},{"kind":"name","pattern":"vip*","negated":false}]}"#,
    );
    assert!(!check_at_origin(&mut and_mgr), "CT 但无名不满足 AND");
    and_mgr.player_name = "vip_01".into();
    assert!(check_at_origin(&mut and_mgr), "CT + vip_01 满足 AND");
    and_mgr.reset_cooldown();
    and_mgr.player_team = 2;
    assert!(!check_at_origin(&mut and_mgr), "切到 T 后不满足 AND");

    // OR + Negated：拒绝 (team=2 OR name=boss*)
    let mut nor_mgr = manager_with_filter_fields(
        r#","filtername":"f_not_t_or_boss","filter_multi":{"kind":"multi","or_mode":true,"negated":true,"children":[{"kind":"team","team":2,"negated":false},{"kind":"name","pattern":"boss*","negated":false}]}"#,
    );
    assert!(check_at_origin(&mut nor_mgr), "CT 普通玩家应放行");
    nor_mgr.reset_cooldown();
    nor_mgr.player_name = "boss_holder".into();
    assert!(!check_at_origin(&mut nor_mgr), "命中 boss* 时取反应拒绝");
    nor_mgr.reset_cooldown();
    nor_mgr.player_name.clear();
    nor_mgr.player_team = 2;
    assert!(!check_at_origin(&mut nor_mgr), "命中 team=2 时取反应拒绝");
}

#[test]
fn multi_empty_children_follow_and_or_and_negated_semantics() {
    // AND 空子集通过；取反后拒绝。
    let mut and_empty = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":false,"negated":false,"children":[]}"#,
    );
    assert!(check_at_origin(&mut and_empty), "AND 空子集应通过");
    let mut and_empty_negated = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":false,"negated":true,"children":[]}"#,
    );
    assert!(
        !check_at_origin(&mut and_empty_negated),
        "AND 空子集取反后应拒绝"
    );

    // OR 空子集拒绝；取反后通过。
    let mut or_empty = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":true,"negated":false,"children":[]}"#,
    );
    assert!(!check_at_origin(&mut or_empty), "OR 空子集应拒绝");
    let mut or_empty_negated = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":true,"negated":true,"children":[]}"#,
    );
    assert!(
        check_at_origin(&mut or_empty_negated),
        "OR 空子集取反后应通过"
    );
}

#[test]
fn enemy_and_constant_nodes_follow_ts_filter_semantics() {
    // filter_enemy 空模式匹配任意玩家（无名也通过）。
    let mut enemy_any = manager_with_filter_fields(
        r#","filter_multi":{"kind":"enemy","pattern":"","negated":false}"#,
    );
    assert!(check_at_origin(&mut enemy_any), "空模式应通过");
    enemy_any.reset_cooldown();
    enemy_any.player_name = "anyone".into();
    assert!(check_at_origin(&mut enemy_any));

    // 非空模式按 NamesMatch 匹配玩家名，大小写不敏感，支持末尾 *。
    let mut enemy_named = manager_with_filter_fields(
        r#","filter_multi":{"kind":"enemy","pattern":"boss*","negated":false}"#,
    );
    assert!(!check_at_origin(&mut enemy_named), "空名字不匹配 boss*");
    enemy_named.player_name = "BOSS_holder".into();
    assert!(check_at_origin(&mut enemy_named));

    // filter_enemy 没有 `!player` 特判：空名字不匹配 `!player`；取反后相反。
    let mut enemy_pseudo = manager_with_filter_fields(
        r#","filter_multi":{"kind":"enemy","pattern":"!player","negated":false}"#,
    );
    assert!(
        !check_at_origin(&mut enemy_pseudo),
        "filter_enemy 不把 !player 当玩家伪实体"
    );
    let mut enemy_pseudo_negated = manager_with_filter_fields(
        r#","filter_multi":{"kind":"enemy","pattern":"!player","negated":true}"#,
    );
    assert!(check_at_origin(&mut enemy_pseudo_negated));

    // Constant：pass 是 Negated 作用前的结果。
    for (pass, negated, expected) in [
        (true, false, true),
        (true, true, false),
        (false, false, false),
        (false, true, true),
    ] {
        let mut m = manager_with_filter_fields(&format!(
            r#","filter_multi":{{"kind":"constant","pass":{pass},"negated":{negated}}}"#
        ));
        assert_eq!(
            check_at_origin(&mut m),
            expected,
            "constant pass={pass} negated={negated}"
        );
    }
}

#[test]
fn multi_children_keep_their_own_negation_and_nest() {
    // AND：子节点各自带 Negated —— 「不是 T」且「名匹配 vip*」且「嵌套 OR 通过」。
    let mut m = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":false,"negated":false,"children":[{"kind":"team","team":2,"negated":true},{"kind":"name","pattern":"vip*","negated":false},{"kind":"multi","or_mode":true,"negated":false,"children":[{"kind":"constant","pass":true,"negated":false}]}]}"#,
    );
    // CT + vip_01：三个子节点都是 true → 放行（子节点各自 Negated 生效：CT 不是 T）。
    m.player_name = "vip_01".into();
    assert!(check_at_origin(&mut m));
    // 切到 T：第一个子节点 false → 整树拒绝。
    m.reset_cooldown();
    m.player_team = 2;
    assert!(!check_at_origin(&mut m));
    // 切回 CT 且清空名字：第二个子节点 false → 整树拒绝。
    m.reset_cooldown();
    m.player_team = 3;
    m.player_name.clear();
    assert!(!check_at_origin(&mut m));

    // 嵌套节点自身的结果参与外层 AND：内层 OR 里只有一个取反后的恒假节点 → 内层 false → 整树拒绝。
    let mut nested_false = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":false,"negated":false,"children":[{"kind":"team","team":2,"negated":true},{"kind":"name","pattern":"vip*","negated":false},{"kind":"multi","or_mode":true,"negated":false,"children":[{"kind":"constant","pass":true,"negated":true}]}]}"#,
    );
    nested_false.player_name = "vip_01".into();
    assert!(!check_at_origin(&mut nested_false));

    // 外层 Multi 的 Negated 作用于整棵 AND 树：AND=true 时拒绝，AND=false 时放行。
    let mut negated_outer = manager_with_filter_fields(
        r#","filter_multi":{"kind":"multi","or_mode":false,"negated":true,"children":[{"kind":"team","team":2,"negated":true},{"kind":"name","pattern":"vip*","negated":false},{"kind":"multi","or_mode":true,"negated":false,"children":[{"kind":"constant","pass":true,"negated":false}]}]}"#,
    );
    negated_outer.player_name = "vip_01".into();
    assert!(!check_at_origin(&mut negated_outer));
    negated_outer.reset_cooldown();
    negated_outer.player_name.clear();
    assert!(check_at_origin(&mut negated_outer));
}

#[test]
fn filter_multi_node_takes_precedence_over_flat_fields() {
    // 节点存在时忽略扁平字段（含 filter_negated），与 wasm 导出 / TS 的单一门控模型一致。
    let mut m = manager_with_filter_fields(
        r#","filtername":"f_combo","filter_name":"ghost","filter_class":"func_buyzone","filter_team":2,"filter_negated":true,"filter_multi":{"kind":"team","team":3,"negated":false}"#,
    );
    assert!(
        check_at_origin(&mut m),
        "CT 命中节点里的 team=3，不受扁平字段与 filter_negated 影响"
    );
    m.reset_cooldown();
    m.player_team = 2;
    assert!(!check_at_origin(&mut m), "T 不命中节点里的 team=3");
}

#[test]
fn duplicate_destination_keeps_first_in_json_order() {
    let json = r#"{
        "teleports": [
            {"index": 1, "targetname": "dup", "origin": [100.0, 200.0, 300.0], "angles": [0.0, 0.0, 0.0]},
            {"index": 2, "targetname": "dup", "origin": [900.0, 800.0, 700.0], "angles": [0.0, 90.0, 0.0]},
            {"index": 3, "targetname": "other", "origin": [0.0, 0.0, 0.0], "angles": [0.0, 0.0, 0.0]}
        ],
        "triggers": [{
            "index": 50, "classname": "trigger_teleport", "target": "dup",
            "origin": [0.0, 0.0, 0.0], "model_mins": [-10.0, -10.0, -10.0],
            "model_maxs": [10.0, 10.0, 10.0], "spawnflags": 1
        }]
    }"#;
    let mut m = TeleportManager::from_json(json).expect("duplicate destination json");
    let dest = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("dup trigger should fire");
    assert_eq!(m.destinations.len(), 3, "输入数组仍按原顺序保留");
    assert_eq!(dest.index, 1, "dest_index 应指向先出现的同名 destination");
    assert_eq!(dest.origin, [100.0, 200.0, 300.0]);
    assert_eq!(dest.targetname, "dup");
}

#[test]
fn phys_world_team_setter_defaults_and_survives_world_rebuild() {
    use crate::phys::PhysWorld;

    let mut pw = PhysWorld::new();
    assert_eq!(pw.teleport.player_team, 3, "PhysWorld 默认队伍 3=CT");
    pw.set_player_team(2);
    assert_eq!(pw.teleport.player_team, 2);
    pw.set_teleport_player_name("Alice");
    let json = r#"{"teleports":[{"index":900,"targetname":"tp_dest","origin":[4096.0,512.0,512.0],"angles":[0.0,90.0,0.0]}],"triggers":[{"index":194,"classname":"trigger_teleport","target":"tp_dest","origin":[0.0,0.0,0.0],"model_mins":[-64.0,-64.0,-64.0],"model_maxs":[64.0,64.0,64.0],"spawnflags":1,"filter_team":2}]}"#;
    pw.build_world("[]", "[]", json, 0.0, 0.0, 0.0, 0.0)
        .expect("build_world");
    assert_eq!(pw.teleport.player_team, 2, "重建世界不重置玩家队伍");
    assert_eq!(pw.teleport.player_name, "Alice", "重建世界不重置玩家名");
    assert_eq!(pw.teleport.triggers[0].filter_team, Some(2));
}


/// 传送目的地运行期变更（Kill / 改名 / 复原 / 重名回退）的最小合成夹具。
fn two_duplicate_destinations_json() -> &'static str {
    r#"{
        "teleports": [
            { "index": 901, "targetname": "dup", "origin": [100.0, 200.0, 300.0], "angles": [0.0, 0.0, 0.0] },
            { "index": 902, "targetname": "dup", "origin": [900.0, 800.0, 700.0], "angles": [0.0, 90.0, 0.0] }
        ],
        "triggers": [{
            "index": 50, "classname": "trigger_teleport", "target": "dup",
            "origin": [0.0, 0.0, 0.0], "model_mins": [-10.0, -10.0, -10.0],
            "model_maxs": [10.0, 10.0, 10.0], "spawnflags": 1
        }]
    }"#
}

#[test]
fn killed_destination_is_skipped_and_duplicate_takes_over() {
    let mut m = TeleportManager::from_json(two_duplicate_destinations_json()).unwrap();
    let first = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("首轮应命中先出现的同名目的地");
    assert_eq!((first.index, first.origin), (901, [100.0, 200.0, 300.0]));

    assert_eq!(m.set_destination_active(901, false), 1);
    assert_eq!(m.set_destination_active(901, false), 0, "重复标记不应计数");
    assert_eq!(m.set_destination_active(999, false), 0, "未知实体不应计数");
    assert_eq!(m.set_destination_active(-1, true), 0);
    m.reset_cooldown();
    let second = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("首个目的地失效后应回退到同名存活项");
    assert_eq!((second.index, second.origin), (902, [900.0, 800.0, 700.0]));

    assert_eq!(m.set_destination_active(902, false), 1);
    m.reset_cooldown();
    assert!(
        m.check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0).is_none(),
        "同名目的地全部失效后不得再落到旧点"
    );

    assert_eq!(m.set_destination_active(901, true), 1);
    m.reset_cooldown();
    let restored = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("首个目的地复原后应重新可用");
    assert_eq!(restored.index, 901, "复原后仍按原实体顺序优先");

    assert_eq!(m.set_destination_active(901, false), 1);
    assert_eq!(m.set_destination_active(902, true), 1);
    m.reset_cooldown();
    let fallback = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("仅第二个目的地存活时应命中它");
    assert_eq!(fallback.index, 902);
}

#[test]
fn destination_rename_and_trigger_retarget_resolve_live_names() {
    let json = r#"{
        "teleports": [{ "index": 900, "targetname": "old_dest", "origin": [4096.0, 512.0, 512.0], "angles": [0.0, 90.0, 0.0] }],
        "triggers": [{
            "index": 50, "classname": "trigger_teleport", "target": "old_dest",
            "origin": [0.0, 0.0, 0.0], "model_mins": [-10.0, -10.0, -10.0],
            "model_maxs": [10.0, 10.0, 10.0], "spawnflags": 1
        }]
    }"#;
    let mut m = TeleportManager::from_json(json).unwrap();
    let initial = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("初始目的地应可用");
    assert_eq!(initial.index, 900);

    assert_eq!(m.set_destination_name(900, "new_dest"), 1);
    assert_eq!(m.set_destination_name(900, "new_dest"), 0, "同名重复写入不应计数");
    m.reset_cooldown();
    assert!(
        m.check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0).is_none(),
        "目的地改名后，仍指向旧名的触发器不得落到旧点"
    );

    assert_eq!(m.set_trigger_target(50, "new_dest"), 1);
    assert_eq!(m.set_trigger_target(50, "New_Dest"), 0, "仅大小写变化视为幂等");
    m.reset_cooldown();
    let renamed = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("入口改到新名后应解析到改名后的目的地");
    assert_eq!(renamed.index, 900);
    assert_eq!(renamed.targetname, "new_dest");

    m.reset_cooldown();
    assert_eq!(m.set_trigger_target(50, ""), 1);
    assert_eq!(m.set_destination_name(900, ""), 1);
    assert!(m.check(&[0.0; 3], 1, 0.016, false, false, 72.0).is_none());
    assert_eq!(m.set_destination_name(900, "new_dest"), 1);
    assert_eq!(m.set_trigger_target(50, "new_dest"), 1);
    assert_eq!(m.check(&[0.0; 3], 1, 0.016, false, false, 72.0).unwrap().index, 900);

    assert_eq!(m.set_trigger_target(50, "missing_dest"), 1);
    m.reset_cooldown();
    assert!(m.check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0).is_none());
    assert_eq!(m.set_trigger_target(50, "new_dest"), 1);
    m.reset_cooldown();
    assert!(m.check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0).is_some());

    // 复原：名字与入口各自回到初始值后，按初始数据工作。
    assert_eq!(m.set_destination_name(900, "old_dest"), 1);
    assert_eq!(m.set_trigger_target(50, "old_dest"), 1);
    m.reset_cooldown();
    let restored = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("名称与入口复原后应重新可用");
    assert_eq!((restored.index, restored.origin), (900, [4096.0, 512.0, 512.0]));
}

#[test]
fn destination_origin_updates_by_entity_index_and_name_match_is_case_insensitive() {
    let json = r#"{
        "teleports": [{ "index": 900, "targetname": "Level_Tp", "origin": [1.0, 2.0, 3.0], "angles": [0.0, 0.0, 0.0] }],
        "triggers": [{
            "index": 50, "classname": "trigger_teleport", "target": "level_tp",
            "origin": [0.0, 0.0, 0.0], "model_mins": [-10.0, -10.0, -10.0],
            "model_maxs": [10.0, 10.0, 10.0], "spawnflags": 1
        }]
    }"#;
    let mut m = TeleportManager::from_json(json).unwrap();
    let initial = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("实体名匹配应忽略 ASCII 大小写");
    assert_eq!((initial.index, initial.origin), (900, [1.0, 2.0, 3.0]));

    assert_eq!(m.set_destination_origin(900, 1234.0, 567.0, 890.0), 1);
    assert_eq!(m.set_destination_origin(900, 1234.0, 567.0, 890.0), 0);
    assert_eq!(m.set_destination_origin(999, 1.0, 2.0, 3.0), 0);
    m.reset_cooldown();
    let moved = m
        .check(&[0.0, 0.0, 0.0], 1, 0.016, false, false, 72.0)
        .expect("落点移动后应仍可触发");
    assert_eq!(moved.origin, [1234.0, 567.0, 890.0]);
}

#[test]
fn chained_teleports_keep_filters_and_stop_on_repeated_entry() {
    let mut w = crate::phys::PhysWorld::new();
    let json = r#"{"teleports":[],"triggers":[
        {"index":1,"classname":"trigger_teleport_relative","target":"","origin":[0,0,0],"model_mins":[-10,-8,-10],"model_maxs":[10,80,10],"teleport_offset":[100,0,0]},
        {"index":2,"classname":"trigger_teleport_relative","target":"","origin":[0,0,0],"model_mins":[90,-8,-10],"model_maxs":[110,80,10],"teleport_offset":[100,0,0],"filter_team":2},
        {"index":3,"classname":"trigger_teleport_relative","target":"","origin":[0,0,0],"model_mins":[190,-8,-10],"model_maxs":[210,80,10],"teleport_offset":[-200,0,0]}]}"#;
    w.build_world("[]", "[]", json, 0., 0., 0., 0.).unwrap();
    assert!(w.continue_teleport());
    assert!(!w.continue_teleport());
    w.teleport.player_team = 2;
    assert!(w.continue_teleport());
    assert_eq!(w.player.origin[0], 200.);
    assert!(w.continue_teleport());
    assert!(!w.continue_teleport());
    assert_eq!(w.player.origin[0], 0.);
}
