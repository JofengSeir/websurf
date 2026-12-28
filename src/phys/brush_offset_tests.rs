//! 移动 brush（电梯 / 移动平台）回归：`World::set_entity_offset` 与
//! `PhysWorld::set_brush_offset` 的「几何平移 + 载客」语义。
//!
//! 场景与 `brush_solid_tests` 同约定：实体 brush 带 `entity` 归属，世界几何为 `-1`。
//! 钉三件事：
//! 1. 平移只作用于目标实体的 brush，位移以**基准快照**为准（绝对值，重复下发不漂移）；
//! 2. 位移影响碰撞查询（移动后的位置挡人、原位置让开），世界几何不受影响；
//! 3. 玩家站在被移动 brush 顶面时被一起带走（脚底 + 水平范围判定），悬空/不在其上不动。
//!
//! 载客判定的边界条件（脚底与顶面差 ≤ 2 HU、水平外扩 2 HU）见
//! `PhysWorld::carry_player_on_moved_brush` 文档；本文件用平台顶面站立的最小场景覆盖。

use super::world::{Brush, LadderVolume, Plane, TriMesh, TriangleGrid, World, V3};
use crate::phys::PhysWorld;

const ENTITY: i32 = 7;

fn pl(normal: [f64; 3], dist: f64) -> Plane {
    Plane { normal, dist }
}

/// 闭合盒子（法线朝外）；`entity = -1` 表示世界几何。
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

/// 平台（实体 brush）：y ∈ [0, 20]、x/z 各 ±100。
fn platform() -> Brush {
    box_brush([-100.0, 0.0, -100.0], [100.0, 20.0, 100.0], ENTITY)
}

/// 世界地板：y ∈ [-100, -80]，只用于兜底/判「世界几何不受影响」。
fn floor() -> Brush {
    box_brush([-4000.0, -100.0, -4000.0], [4000.0, -80.0, 4000.0], -1)
}

fn world_with_platform() -> World {
    let mut w = World::new();
    w.solids.push(floor());
    w.solids.push(platform());
    w.entity_solid = vec![true; ENTITY as usize + 1];
    w.build_index();
    w.capture_base_solids();
    w
}

#[test]
fn offset_moves_only_target_entity_from_base() {
    let mut w = world_with_platform();
    // 顶面 y = 20：点探针取 20.5（恰在面上会被算作实心），内部取 10。
    let on_top: V3 = [0.0, 20.5, 0.0];
    let inside: V3 = [0.0, 10.0, 0.0];
    assert!(w.is_position_free(&on_top, &[0.0; 3], &[0.0; 3]));
    assert!(!w.is_position_free(&inside, &[0.0; 3], &[0.0; 3]));

    // 平台上移 100：原「实心内部」变成自由，平移后的新实体内部（y=110）挡人。
    assert_eq!(w.set_entity_offset(ENTITY, [0.0, 100.0, 0.0]), 1);
    assert!(w.is_position_free(&inside, &[0.0; 3], &[0.0; 3]));
    assert!(!w.is_position_free(&[0.0, 110.0, 0.0], &[0.0; 3], &[0.0; 3]));

    // 再次下发同一绝对位移：不累加（仍以基准为准）。
    assert_eq!(w.set_entity_offset(ENTITY, [0.0, 100.0, 0.0]), 1);
    let moved = w
        .solids
        .iter()
        .find(|b| b.entity == ENTITY)
        .expect("实体 brush 应仍在");
    assert_eq!(moved.min[1], 100.0);
    assert_eq!(moved.max[1], 120.0);

    // 归零还原基准位置；世界几何（entity = -1）任何时刻都不动。
    assert_eq!(w.set_entity_offset(ENTITY, ZERO), 1);
    assert!(!w.is_position_free(&inside, &[0.0; 3], &[0.0; 3]));
    let world_brush = w.solids.iter().find(|b| b.entity == -1).expect("世界地板");
    assert_eq!(world_brush.min, [-4000.0, -100.0, -4000.0]);
}

const ZERO: V3 = [0.0; 3];

/// `WasmBrush[]` JSON（带 entity / start_solid），形状与 `parse_brushes` 一致。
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

fn build(brush_json: &str, spawn: [f64; 3]) -> PhysWorld {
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

#[test]
fn crusher_needs_a_solid_contact_and_blocked_escape() {
    let plate = brush_json([-100., 100., -100.], [100., 120., 100.], ENTITY, true);
    let floor = brush_json([-100., -20., -100.], [100., 0., 100.], -1, true);
    let pair = format!("[{},{}]", &plate[1..plate.len()-1], &floor[1..floor.len()-1]);
    let mut w = build(&pair, [0., 0.1, 0.]);
    assert!(!w.move_crusher(ENTITY, 0., -10., 0.));
    assert!(w.move_crusher(ENTITY, 0., -40., 0.));
    let mut free = build(&plate, [0., 0.1, 0.]);
    assert!(!free.move_crusher(ENTITY, 0., -40., 0.));
    assert!(free.player.origin[1] < -10.);
    let mut ghost = build(&pair, [0., 0.1, 0.]);
    ghost.set_brush_solid(ENTITY, false);
    assert!(!ghost.move_crusher(ENTITY, 0., -40., 0.));
    assert_eq!(ghost.player.origin[1], 0.1);
}

#[test]
fn player_on_platform_is_carried_while_standing() {
    // 平台 y ∈ [0, 20]，玩家脚底在顶面 20 上。
    let mut w = build(&brush_json([-100.0, 0.0, -100.0], [100.0, 20.0, 100.0], ENTITY, true), [0.0, 20.0, 0.0]);
    w.player.on_ground = true;
    let before = w.player.origin;

    // 平台上移 64：玩家应一起被带走 64 HU。
    assert_eq!(w.set_brush_offset(ENTITY, 0.0, 64.0, 0.0), 1);
    assert_eq!(w.player.origin, [before[0], before[1] + 64.0, before[2]]);
    assert_eq!(w.brush_offset(ENTITY), vec![0.0, 64.0, 0.0]);

    // 下降同样带走（绝对值位移语义）。
    assert_eq!(w.set_brush_offset(ENTITY, 0.0, 0.0, 0.0), 1);
    assert_eq!(w.player.origin, before);
}

#[test]
fn airborne_player_is_not_carried() {
    let mut w = build(&brush_json([-100.0, 0.0, -100.0], [100.0, 20.0, 100.0], ENTITY, true), [0.0, 20.0, 0.0]);
    w.player.on_ground = false;
    let before = w.player.origin;
    w.set_brush_offset(ENTITY, 0.0, 64.0, 0.0);
    assert_eq!(w.player.origin, before, "悬空玩家不应被平台带走");
}
/// 200 个静态 brush + 1 个实体平台：反复平移实体后静态碰撞仍正确、动态碰撞跟随，
/// 并且基准快照里只留那 1 个动态 brush（证明世界几何既不进快照、也不随平移重建）。
#[test]
fn dynamic_offset_keeps_static_grid_and_only_snapshots_entity_brushes() {
    let mut w = World::new();
    for i in 0..200 {
        let x = 1000.0 + i as f64 * 50.0;
        w.solids
            .push(box_brush([x, 0.0, 0.0], [x + 10.0, 10.0, 10.0], -1));
    }
    w.solids.push(platform());
    w.entity_solid = vec![true; ENTITY as usize + 1];
    w.build_index();
    w.capture_base_solids();

    assert_eq!(w.dynamic_base_solids.len(), 1, "快照应只含实体 brush");
    assert_eq!(w.entity_offsets.len(), 0, "未平移前不应写偏移表");

    let inside_platform: V3 = [0.0, 10.0, 0.0];
    let inside_static: V3 = [1005.0, 5.0, 5.0];
    let z: V3 = [0.0; 3];
    assert!(!w.is_position_free(&inside_platform, &z, &z), "平台初始应挡人");
    assert!(!w.is_position_free(&inside_static, &z, &z), "静态块应挡人");

    for offset in [
        [0.0, 100.0, 0.0],
        [300.0, 0.0, 0.0],
        [0.0, 0.0, -250.0],
    ] {
        assert_eq!(w.set_entity_offset(ENTITY, offset), 1);
        assert_eq!(w.dynamic_base_solids.len(), 1, "平移不应改动基准快照");
        assert_eq!(w.dynamic_solid_indices.len(), 1);
        assert!(
            !w.is_position_free(&inside_static, &z, &z),
            "静态几何应始终挡人（偏移 {offset:?}）"
        );
        assert!(
            w.is_position_free(&inside_platform, &z, &z),
            "平台移走后原位应自由（偏移 {offset:?}）"
        );
        let moved = [
            inside_platform[0] + offset[0],
            inside_platform[1] + offset[1],
            inside_platform[2] + offset[2],
        ];
        assert!(
            !w.is_position_free(&moved, &z, &z),
            "平台新位置应挡人（偏移 {offset:?}）"
        );
    }
}

/// 跨多个 256-cell 的大三角形：`GridCells` 的 epoch 去重必须让每个三角形每次查询只出现一次。
#[test]
fn triangle_query_dedups_multi_cell_triangle_via_epoch() {
    let mesh = TriMesh {
        name: "huge".to_string(),
        vertices: vec![
            [-1000.0, 0.0, -1000.0],
            [1000.0, 0.0, -1000.0],
            [0.0, 0.0, 1000.0],
        ],
        indices: vec![[0, 1, 2]],
        min: [-1000.0, 0.0, -1000.0],
        max: [1000.0, 0.0, 1000.0],
    };
    let mut grid = TriangleGrid::new();
    grid.build(&[mesh], 256.0);

    // 三角形 AABB 覆盖 x/z 各 8 个 cell（span = 64 < BIG_CELL_LIMIT，走 cells 而非 big）；
    // 查询范围覆盖全部 64 个 cell，去重前会 push 64 次。
    let mut ids: Vec<usize> = Vec::new();
    let lo: V3 = [-2000.0, -100.0, -2000.0];
    let hi: V3 = [2000.0, 100.0, 2000.0];
    grid.query_indices(&lo, &hi, &mut ids);
    assert_eq!(ids, vec![0], "跨 cell 三角形应只出现一次");
    grid.query_indices(&lo, &hi, &mut ids);
    assert_eq!(ids, vec![0], "再次查询（epoch 递增）仍只出现一次");

    let far_lo: V3 = [5000.0, 5000.0, 5000.0];
    let far_hi: V3 = [6000.0, 6000.0, 6000.0];
    grid.query_indices(&far_lo, &far_hi, &mut ids);
    assert!(ids.is_empty(), "不相交范围应无候选，且 out 先被清空");
}

/// 仅有实体梯子而无动态 solid 时，不先调 `capture_base_solids()` 也应能懒建立梯子基准并随实体平移。
#[test]
fn offset_moves_ladder_only_entity_without_prior_capture() {
    let mut w = World::new();
    w.solids.push(floor());
    let b = box_brush([-20.0, 0.0, -20.0], [20.0, 40.0, 20.0], ENTITY);
    w.ladders.push(LadderVolume {
        planes: b.planes,
        min: b.min,
        max: b.max,
        facing: [0.0, 0.0, 1.0],
        entity: ENTITY,
    });
    w.entity_solid = vec![true; ENTITY as usize + 1];
    w.build_index();

    assert_eq!(w.ladder_at(&[0.0, 10.0, 0.0], &ZERO, &ZERO), Some(0));
    assert_eq!(w.set_entity_offset(ENTITY, [0.0, 100.0, 0.0]), 0);
    assert_eq!(w.ladder_at(&[0.0, 10.0, 0.0], &ZERO, &ZERO), None);
    assert_eq!(w.ladder_at(&[0.0, 110.0, 0.0], &ZERO, &ZERO), Some(0));
}


#[test]
fn rotating_motion_carries_rider_and_respects_disabled_collision() {
    let plate = brush_json([20., 0., -30.], [120., 20., 30.], ENTITY, true);
    let mut w = build(&plate, [70., 20.1, 0.]);
    w.player.on_ground = true;
    let turn = std::f64::consts::FRAC_PI_2;
    w.move_brush_rotation(ENTITY, 0., 0., 0., 0., turn, 0.);
    assert!(w.player.origin[2] < -69.9, "{:?}", w.player.origin);
    w.move_brush_rotation(ENTITY, 0., 0., 0., 0., 0., 0.);
    assert!((w.player.origin[0] - 70.).abs() < 0.01);
    w.set_brush_solid(ENTITY, false);
    w.move_brush_rotation(ENTITY, 0., 0., 0., 0., turn, 0.);
    assert!((w.player.origin[0] - 70.).abs() < 0.01);
}

#[test]
fn rotating_support_carries_once_and_releases_momentum_on_jump() {
    for (depth, reverse) in [(0.25, false), (0.25, true), (0., true)] {
        let plate = brush_json([900., 0., -120.], [1100., 20., 120.], ENTITY, true);
        let clip = brush_json([900., 0., -120.], [1100., 20. - depth, 120.], ENTITY + 1, true);
        let pair = format!("[{},{}]", &plate[1..plate.len()-1], &clip[1..clip.len()-1]);
        let mut w = build(&pair, [1000., 20.03125, 0.]);
        w.player.on_ground = true;
        let mut ids = [ENTITY, ENTITY + 1];
        if reverse { ids.reverse(); }
        let dt = 0.001;
        for i in 1..=100 {
            w.step_core(dt, 0, 0., 0.);
            for id in ids {
                w.move_brush_rotation(id, 0., 0., 0., 0., i as f64 * dt * 0.3, 0.);
            }
        }
        assert!((w.player.origin[2] + 1000. * 0.03_f64.sin()).abs() < 1e-5);
        assert!(w.player.on_ground);
        assert_eq!(w.player.velocity[2], 0.);
        w.step_core(dt, 0x10, 0., 0.);
        assert!(!w.player.on_ground);
        assert!((w.player.velocity[2] + 300. * 0.03_f64.cos()).abs() < 0.01);
        let released = w.player.velocity[2];
        w.step_core(dt, 0, 0., 0.);
        assert!((w.player.velocity[2] - released).abs() < 1e-6);
    }
}

#[test]
fn rotating_motion_sweeps_a_thin_arm_past_player() {
    let arm = brush_json([20., 0., -2.], [160., 100., 2.], ENTITY, true);
    let mut w = build(&arm, [100., 1., -40.]);
    w.move_brush_rotation(ENTITY, 0., 0., 0., 0., 0.8, 0.);
    assert!(w.player.origin[2] < -60., "{:?}", w.player.origin);
}

#[test]
fn rotating_orbit_carries_without_double_translation() {
    let plate = brush_json([980., 0., -24.], [1020., 20., 24.], ENTITY, true);
    let mut w = build(&plate, [1010., 20.1, 0.]);
    w.player.on_ground = true;
    for i in 1..=128 {
        let t = i as f64 / 128.;
        let yaw = t * std::f64::consts::FRAC_PI_2;
        w.move_brush_pose(ENTITY, 1000., 0., 0., 0., yaw, 0.,
            1000. * (yaw.cos() - 1.), 64. * t, -1000. * yaw.sin());
        let expected = [1010. * yaw.cos(), 20.1 + 64. * t, -1010. * yaw.sin()];
        for (v, e) in w.player.origin.iter().zip(expected) {
            assert!((v - e).abs() < 1e-5, "{:?} vs {:?}", w.player.origin, expected);
        }
    }
}

#[test]
fn rotating_eccentric_thin_tip_hits_along_arc_only() {
    let tip = brush_json([4092., 0., -1.], [4100., 100., 1.], ENTITY, true);
    for (r, contact) in [(4096., true), (3000., false)] {
        let x = r * std::f64::consts::FRAC_1_SQRT_2;
        let start = [x, 1., -x];
        let mut w = build(&tip, start);
        for i in 1..=202 {
            let yaw = std::f64::consts::FRAC_PI_2 * i as f64 / 202.;
            w.move_brush_pose(ENTITY, 4096., 0., 0., 0., yaw, 0.,
                4096. * (yaw.cos() - 1.), 0., -4096. * yaw.sin());
        }
        assert_eq!(w.player.origin != start, contact, "{:?}", w.player.origin);
    }
}

#[test]
fn crusher_horizontal_and_rising_require_blocked_exit() {
    let door = brush_json([-80., 0., -80.], [-50., 100., 80.], ENTITY, true);
    let wall = brush_json([26., 0., -80.], [36., 120., 80.], -1, true);
    let pair = format!("[{},{}]", &door[1..door.len()-1], &wall[1..wall.len()-1]);
    let mut w = build(&pair, [0., 1., 0.]);
    assert!(w.move_crusher(ENTITY, 60., 0., 0.));
    let mut free = build(&door, [0., 1., 0.]);
    assert!(!free.move_crusher(ENTITY, 60., 0., 0.));
    assert!(free.player.origin[0] > 25.);
    let plate = brush_json([-50., -20., -50.], [50., 0., 50.], ENTITY, true);
    let ceiling = brush_json([-100., 90., -100.], [100., 110., 100.], -1, true);
    let pair = format!("[{},{}]", &plate[1..plate.len()-1], &ceiling[1..ceiling.len()-1]);
    let mut w = build(&pair, [0., 0.1, 0.]);
    w.player.on_ground = true;
    assert!(w.move_crusher(ENTITY, 0., 30., 0.));
}
