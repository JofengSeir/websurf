//! CS:S 66-tick 物理不变量与 `World::trace_line` 边界回归（S10）。
//!
//! 只加测试、不改任何生产实现。两块内容：
//!
//! 1. **66-tick 默认不变量**（`PhysParams::default()` + `dt = 1 / 66`）：
//!    - `jump_height == 52.5625`、`stop_speed == 75.0`（CS:S 默认参数，与 TS 侧单源）；
//!    - 原地起跳的离散顶点高度收敛到 `jump_height`；
//!    - 地面摩擦在有限 tick 内把水平速度精确归零；
//!    - 空中水平转向加速全程有限、无 NaN，且不超过 `AIR_SPEED_CAP`。
//! 2. **`World::trace_line` 边界**（零体积线段追踪）：
//!    - 实心墙面在 ~0.5 分数处截断；精确语义是「提前 `DIST_EPSILON = 0.03125 HU` 停住」，
//!      所以 `end_pos` 落在墙面外 0.03125 HU，不是恰好贴面；
//!    - 与射线夹角在 ~2.86° 内的掠射面（`dot(dir, normal) > -0.05`）不截断（返回 1.0）；
//!    - 零长度（`start == end`）退化射线返回 1.0 且无 NaN（即使在实体内也不带 `start_solid`）；
//!    - `PhysWorld::set_brush_solid` 关闭/恢复实体 brush 后立即穿透/恢复截断；
//!    - `PhysWorld::set_brush_offset` 平移 brush 后命中点同步平移。
//!
//! 断言口径：物理量用浮点容差；`trace_line` 的分数用 `world.rs` 的 `DIST_EPSILON` 反推
//! （该常量为 `world.rs` 私有，此处按 0.03125 硬编码，来源见 `src/phys/world.rs`）。

use super::player::{create_player, player_tick, PhysParams};
use super::world::{Brush, Plane, World};
use super::PhysWorld;

/// CS:S 默认 tick（66 tick/s）。
const DT: f64 = 1.0 / 66.0;
/// `world.rs` 的 `DIST_EPSILON`（私有常量）：碰撞盒/射线提前停住的悬停间隙（HU）。
const DIST_EPSILON: f64 = 0.03125;
/// 实体 brush 下标（worldspawn = -1，与 `brush_solid_tests` / `brush_offset_tests` 同约定）。
const ENTITY: i32 = 7;

fn pl(normal: [f64; 3], dist: f64) -> Plane {
    Plane { normal, dist }
}

/// 闭合盒子：`min`..`max`（内部 `dot(n, p) - dist <= 0`，法线朝外）；`entity = -1` 为世界几何。
fn box_brush(min: [f64; 3], max: [f64; 3], entity: i32) -> Brush {
    let mut planes = Vec::new();
    for axis in 0..3 {
        let mut normal = [0.0; 3];
        normal[axis] = 1.0;
        planes.push(pl(normal, max[axis]));
        normal[axis] = -1.0;
        planes.push(pl(normal, -min[axis]));
    }
    Brush {
        planes,
        min,
        max,
        entity,
    }
}

/// 世界地板：y ∈ [-10, 0]，x/z 各 ±2000（世界几何，恒实心）。
fn floor() -> Brush {
    box_brush([-2000.0, -10.0, -2000.0], [2000.0, 0.0, 2000.0], -1)
}

/// 世界墙体（世界几何，恒实心）：x ∈ [150, 250]，y/z 各 ±100。
fn wall() -> Brush {
    box_brush([150.0, -100.0, -100.0], [250.0, 100.0, 100.0], -1)
}

/// 只有地板的世界（起跳/摩擦夹具）。
fn world_with_floor() -> World {
    let mut w = World::new();
    w.solids.push(floor());
    w.build_index();
    w
}

/// 地板 + 墙的静态世界（全部 `entity = -1`，走 static grid，无需 `entity_solid`）。
fn world_with_floor_and_wall() -> World {
    let mut w = World::new();
    w.solids.push(floor());
    w.solids.push(wall());
    w.build_index();
    w
}

/// `WasmBrush[]` JSON（形状与 `mod.rs` 的 `parse_brushes` 一致，抄自 `brush_offset_tests`）。
fn brush_json(min: [f32; 3], max: [f32; 3], entity: i32, start_solid: bool) -> String {
    let planes = format!(
        "[\
         {{\"normal\":[0.0,1.0,0.0],\"dist\":{ty}}},\
         {{\"normal\":[0.0,-1.0,0.0],\"dist\":{by}}},\
         {{\"normal\":[1.0,0.0,0.0],\"dist\":{tx}}},\
         {{\"normal\":[-1.0,0.0,0.0],\"dist\":{bx}}},\
         {{\"normal\":[0.0,0.0,1.0],\"dist\":{tz}}},\
         {{\"normal\":[0.0,0.0,-1.0],\"dist\":{bz}}}]",
        ty = max[1],
        by = -min[1],
        tx = max[0],
        bx = -min[0],
        tz = max[2],
        bz = -min[2],
    );
    format!(
        "[{{\"planes\":{planes},\"min\":{min:?},\"max\":{max:?},\"is_ladder\":false,\
          \"is_solid\":true,\"entity\":{entity},\"start_solid\":{start_solid}}}]"
    )
}

/// 用 `WasmBrush[]` JSON 建 `PhysWorld`（`build_world` 会落位移基准快照）。
fn build_phys_world(brush_json: &str, spawn: [f64; 3]) -> PhysWorld {
    let mut w = PhysWorld::new();
    w.build_world(
        brush_json,
        "[]",
        "{\"teleports\":[],\"triggers\":[]}",
        spawn[0],
        spawn[1],
        spawn[2],
        180.0,
    )
    .expect("build_world 失败");
    w
}

// ---------------------------------------------------------------------------
// 66-tick 默认不变量
// ---------------------------------------------------------------------------

#[test]
fn phys_params_default_matches_cs_s_66_tick_invariants() {
    let params = PhysParams::default();
    assert_eq!(params.jump_height, 52.5625, "CS:S 默认起跳高度（HU）");
    assert_eq!(params.stop_speed, 75.0, "地面摩擦的停速阈值（HU/s）");
    assert_eq!(params.gravity, 800.0, "CS:S 默认重力");
    assert_eq!(params.friction, 4.0, "CS:S 默认地面摩擦");
    // jump_height 反推的初速是整值 290 HU/s：sqrt(2 * 800 * 52.5625) == 290。
    assert!(((2.0 * params.gravity * params.jump_height).sqrt() - 290.0).abs() < 1e-9);
}

#[test]
fn jump_apex_at_66_tick_matches_default_jump_height() {
    let mut world = world_with_floor();
    let params = PhysParams::default();
    // 脚底停在碰撞悬停间隙上：盒底恰贴平面（origin.y == 0）会被判 start_solid，
    // 起跳当帧的向上扫掠会被"起点实心"吞掉；自然落地的玩家也是停在这个间隙上。
    let mut p = create_player([0.0, DIST_EPSILON, 0.0], &params);
    p.on_ground = true;
    p.input.jump = true;

    let start_y = p.origin[1];
    let mut max_y = start_y;
    let mut ticks = 0usize;
    for _ in 0..(4 * 66) {
        player_tick(&mut world, &mut p, &params, DT);
        // 起跳键只按第一个 tick（默认 autobhop 下按住会连跳）。
        p.input.jump = false;
        ticks += 1;
        max_y = max_y.max(p.origin[1]);
        if p.velocity[1] <= 0.0 {
            break; // 已过顶点
        }
    }

    let apex = max_y - start_y;
    assert!(
        p.velocity.iter().all(|v| v.is_finite()),
        "速度不得出现 NaN/Inf"
    );
    assert!(
        p.origin.iter().all(|v| v.is_finite()),
        "位置不得出现 NaN/Inf"
    );
    assert!(
        (apex - params.jump_height).abs() < 1e-2,
        "1/66 离散积分的顶点高度 {apex} 应贴近 jump_height {}（差 < 0.01 HU）",
        params.jump_height
    );
    assert!(!p.on_ground, "到达顶点时应已离地");
    assert!(ticks < 4 * 66, "顶点应在有限 tick 内到达");
}

#[test]
fn ground_friction_decays_horizontal_speed_to_zero_at_66_tick() {
    let mut world = world_with_floor();
    let params = PhysParams::default();
    // 同起跳夹具：贴面退化点（盒底恰贴平面）会让水平扫掠判 start_solid，
    // 玩家请放在落地后的 DIST_EPSILON 悬停间隙上。
    let mut p = create_player([0.0, DIST_EPSILON, 0.0], &params);
    p.on_ground = true;
    p.velocity = [250.0, 0.0, 0.0];

    let mut ticks = 0usize;
    while p.horizontal_speed() > 0.0 && ticks < 300 {
        player_tick(&mut world, &mut p, &params, DT);
        ticks += 1;
    }

    assert_eq!(p.horizontal_speed(), 0.0, "地面摩擦应把水平速度精确归零");
    assert_eq!(p.velocity[0], 0.0);
    assert_eq!(p.velocity[2], 0.0);
    assert!(ticks < 120, "归零应在有限 tick 内完成（实际 {ticks} tick）");
    assert!(p.on_ground, "地面摩擦不应把人推离地面");
    assert!(p.origin.iter().all(|v| v.is_finite()));
}

#[test]
fn air_strafe_acceleration_stays_finite_and_capped() {
    let mut world = World::new();
    let params = PhysParams::default();
    let mut p = create_player([0.0, 500.0, 0.0], &params);
    p.on_ground = false;
    p.yaw = 0.0;
    p.input.right = true;

    let mut max_speed: f64 = 0.0;
    for _ in 0..66 {
        player_tick(&mut world, &mut p, &params, DT);
        let speed = p.horizontal_speed();
        assert!(speed.is_finite(), "空中转向加速不得出现 NaN/Inf（{speed}）");
        assert!(p.velocity.iter().all(|v| v.is_finite()));
        assert!(p.origin.iter().all(|v| v.is_finite()));
        max_speed = max_speed.max(speed);
    }

    assert!(max_speed > 0.5, "按住方向键应有水平加速（实际 {max_speed}）");
    assert!(
        max_speed <= 30.0 + 1e-6,
        "空中加速上限是 AIR_SPEED_CAP = 30 HU/s（实际 {max_speed}）"
    );
    assert!(!p.on_ground, "空世界内不应被判为着地");
}

// ---------------------------------------------------------------------------
// World::trace_line 边界
// ---------------------------------------------------------------------------

#[test]
fn trace_line_stops_at_wall_face_minus_dist_epsilon_standoff() {
    let mut world = world_with_floor_and_wall();
    let start = [0.0, 50.0, 0.0];
    let end = [300.0, 50.0, 0.0];
    let tr = world.trace_line(&start, &end);

    // 进入面是墙的 -x 面（x = 150）。进入分数带 DIST_EPSILON 悬停间隙：
    // (d1 - EPS) / (d1 - d2) = (150 - 0.03125) / 300。
    let expected_fraction = (150.0 - DIST_EPSILON) / 300.0;
    assert!(
        (tr.fraction - expected_fraction).abs() < 1e-12,
        "fraction {} 应为 (150 - DIST_EPSILON) / 300 = {expected_fraction}",
        tr.fraction
    );
    // 语义就是「精确截断在 0.5」，只差悬停间隙 0.03125 HU（0.03125 / 300 ≈ 1.04e-4）。
    assert!((tr.fraction - 0.5).abs() < 1e-3);
    assert!(
        (tr.end_pos[0] - (150.0 - DIST_EPSILON)).abs() < 1e-9,
        "end_pos.x {} 应停在墙面外 0.03125 HU",
        tr.end_pos[0]
    );
    assert_eq!(tr.end_pos[1], 50.0);
    assert_eq!(tr.end_pos[2], 0.0);
    assert_eq!(tr.normal, Some([-1.0, 0.0, 0.0]));
    assert_eq!(tr.steepest_normal, Some([-1.0, 0.0, 0.0]));
    assert!(!tr.start_solid);
    assert!(!tr.all_solid);
}

#[test]
fn trace_line_ignores_grazing_face_but_cuts_steeper_hit() {
    let mut world = world_with_floor();

    // 掠射：沿地板顶面（法线 +y）以约 0.6° 下压，dot(dir, normal) ≈ -0.01 > -0.05 ⇒ 不截断。
    let start = [0.0, 5.0, 0.0];
    let end = [600.0, -1.0, 0.0];
    let grazing = world.trace_line(&start, &end);
    assert_eq!(
        grazing.fraction, 1.0,
        "掠射面（夹角在 2.86° 内）不应截断零体积射线"
    );
    assert_eq!(grazing.end_pos, end);
    assert!(grazing.normal.is_none());

    // 对照：同样从地板上方出发，下压角度 dot ≈ -0.0665 ≤ -0.05 ⇒ 正常截断。
    let steeper = world.trace_line(&[0.0, 5.0, 0.0], &[600.0, -35.0, 0.0]);
    let expected_fraction = (5.0 - DIST_EPSILON) / 40.0;
    assert!(
        (steeper.fraction - expected_fraction).abs() < 1e-12,
        "fraction {} 应为 (5 - DIST_EPSILON) / 40 = {expected_fraction}",
        steeper.fraction
    );
    assert_eq!(steeper.normal, Some([0.0, 1.0, 0.0]));
    assert!((steeper.end_pos[1] - DIST_EPSILON).abs() < 1e-9);
}

#[test]
fn trace_line_zero_length_returns_one_without_nan() {
    let mut world = world_with_floor_and_wall();

    // 起点在墙体内部：非零长度射线会报 start_solid；零长度必须走 len < 1e-6 的守卫直接返回 1.0。
    let inside = [200.0, 50.0, 0.0];
    let tr = world.trace_line(&inside, &inside);
    assert_eq!(tr.fraction, 1.0);
    assert_eq!(tr.end_pos, inside);
    assert!(tr.normal.is_none());
    assert!(tr.steepest_normal.is_none());
    assert!(
        !tr.start_solid,
        "零长度退化射线不进入裁剪路径，不应携带 start_solid"
    );
    assert!(!tr.all_solid);
    assert!(tr.fraction.is_finite());

    // 亚微米级线段同样走退化守卫（len < 1e-6）。
    let almost = [inside[0] + 1e-7, inside[1], inside[2]];
    let tiny = world.trace_line(&inside, &almost);
    assert_eq!(tiny.fraction, 1.0);
    assert_eq!(tiny.end_pos, almost);
}

// ---------------------------------------------------------------------------
// PhysWorld 包装：set_brush_solid / set_brush_offset
// ---------------------------------------------------------------------------

#[test]
fn set_brush_solid_toggles_trace_line_pass_through() {
    let mut w = build_phys_world(
        &brush_json(
            [150.0, -100.0, -100.0],
            [250.0, 100.0, 100.0],
            ENTITY,
            true,
        ),
        [0.0, 0.0, -500.0],
    );
    let start = [0.0, 50.0, 0.0];
    let end = [400.0, 50.0, 0.0];

    let solid = w.world.trace_line(&start, &end);
    assert!(
        (solid.fraction - (150.0 - DIST_EPSILON) / 400.0).abs() < 1e-9,
        "实心 brush 应在墙面处截断（实际 {}）",
        solid.fraction
    );
    assert_eq!(solid.normal, Some([-1.0, 0.0, 0.0]));

    // 关闭实体 brush：立即穿透（状态表生效，不需要重建索引）。
    assert!(w.set_brush_solid(ENTITY, false), "切换前应是实心");
    assert!(!w.brush_solid(ENTITY));
    let pass = w.world.trace_line(&start, &end);
    assert_eq!(pass.fraction, 1.0, "关闭后的实体 brush 不应再截断射线");
    assert_eq!(pass.end_pos, end);

    // 恢复实心：重新截断。
    assert!(!w.set_brush_solid(ENTITY, true));
    let solid_again = w.world.trace_line(&start, &end);
    assert!((solid_again.fraction - solid.fraction).abs() < 1e-12);

    // 世界几何（entity < 0）不可切换。
    assert!(!w.set_brush_solid(-1, false));
}

#[test]
fn set_brush_offset_shifts_trace_line_hit_point() {
    let mut w = build_phys_world(
        &brush_json(
            [150.0, -100.0, -100.0],
            [250.0, 100.0, 100.0],
            ENTITY,
            true,
        ),
        [0.0, 0.0, -500.0],
    );
    let start = [0.0, 50.0, 0.0];
    let end = [500.0, 50.0, 0.0];

    let before = w.world.trace_line(&start, &end);
    assert!((before.end_pos[0] - (150.0 - DIST_EPSILON)).abs() < 1e-9);

    // 沿 +x 平移 64 HU：命中点同步平移 64 HU。
    assert_eq!(w.set_brush_offset(ENTITY, 64.0, 0.0, 0.0), 1);
    let moved = w.world.trace_line(&start, &end);
    assert!(
        (moved.end_pos[0] - (before.end_pos[0] + 64.0)).abs() < 1e-9,
        "命中点 {} 应随 brush 平移 64 HU（原 {}）",
        moved.end_pos[0],
        before.end_pos[0]
    );
    assert!(moved.fraction > before.fraction, "墙体后移，命中分数应更大");

    // 归零还原：几何从基准快照重算，命中点回到原处。
    assert_eq!(w.set_brush_offset(ENTITY, 0.0, 0.0, 0.0), 1);
    let back = w.world.trace_line(&start, &end);
    assert_eq!(back.end_pos, before.end_pos);
    assert_eq!(back.normal, before.normal);
}
