//! 运行期克隆/移除动态实体 brush 的单元测试。
use super::world::{Brush, Plane};
use super::*;

fn box_brush(min: [f64; 3], max: [f64; 3], entity: i32) -> Brush {
    let mut planes = Vec::new();
    for axis in 0..3 {
        let mut normal = [0.0; 3];
        normal[axis] = 1.0;
        planes.push(Plane { normal, dist: max[axis] });
        normal[axis] = -1.0;
        planes.push(Plane { normal, dist: -min[axis] });
    }
    Brush {
        planes,
        min,
        max,
        entity,
    }
}

fn setup_world(entity: i32, start_solid: bool) -> PhysWorld {
    let mut pw = PhysWorld::new();
    pw.world.solids.push(box_brush([-32.0, 18.0, -32.0], [32.0, 82.0, 32.0], entity));
    pw.world.build_index();
    pw.world.capture_base_solids();
    pw.world.set_entity_solid(entity as usize, start_solid);
    pw
}

#[test]
fn rotated_clone_keeps_its_planes_when_moved() {
    let mut pw = setup_world(5, false);
    assert_eq!(pw.clone_brush_entity_rotated(5, 100, 300., 0., 0., 400., 0., 0.,
        0., std::f64::consts::FRAC_PI_2, 0.), 1);
    let free = |pw: &mut PhysWorld, p| pw.world.is_position_free(&p, &[-1.; 3], &[1.; 3]);
    assert!(free(&mut pw, [300., 50., 0.]));
    assert!(!free(&mut pw, [400., 50., 100.]));
    pw.set_brush_offset(100, 0., -200., 0.);
    assert!(free(&mut pw, [400., 50., 100.]));
    assert!(!free(&mut pw, [400., -150., 100.]));
}

#[test]
fn clone_entity_translates_collision_and_leaves_suppressed_source_passable() {
    let mut pw = setup_world(5, false);

    // 母版关闭时原位可穿过
    assert!(pw.world.is_position_free(&[0.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));

    // 克隆到 entity 100 并平移到 x=300
    let cloned = pw.clone_brush_entity(5, 100, 300.0, 0.0, 0.0);
    assert_eq!(cloned, 1);
    assert!(!pw.world.is_position_free(&[300.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));
    // 母版原位仍可穿过
    assert!(pw.world.is_position_free(&[0.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));
}

#[test]
fn cloned_entity_supports_independent_offset_and_solid_toggle() {
    let mut pw = setup_world(3, true);

    assert_eq!(pw.clone_brush_entity(3, 20, 200.0, 0.0, 0.0), 1);
    assert!(!pw.world.is_position_free(&[200.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));

    // 克隆体自身相对新基准再平移 +100
    assert_eq!(pw.set_brush_offset(20, 100.0, 0.0, 0.0), 1);
    assert!(pw.world.is_position_free(&[200.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));
    assert!(!pw.world.is_position_free(&[300.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));

    // 克隆体独立开关实心
    assert!(pw.set_brush_solid(20, false));
    assert!(pw.world.is_position_free(&[300.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));
    assert!(pw.brush_solid(3), "母版实心状态不受克隆体影响");
}

#[test]
fn remove_entity_clears_collision_and_reuses_slots() {
    let mut pw = setup_world(2, false);

    assert_eq!(pw.clone_brush_entity(2, 10, 400.0, 0.0, 0.0), 1);
    let len_after_first = pw.world.solids.len();
    assert_eq!(pw.remove_brush_entity(10), 1);
    assert!(pw.world.is_position_free(&[400.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));

    // 再次克隆应复用刚释放的空槽，不增长 solids.len()
    assert_eq!(pw.clone_brush_entity(2, 11, 500.0, 0.0, 0.0), 1);
    assert_eq!(pw.world.solids.len(), len_after_first);
    assert!(!pw.world.is_position_free(&[500.0, 50.0, 0.0], &[-16.0, 0.0, -16.0], &[16.0, 72.0, 16.0]));
}

#[test]
fn clone_rejects_invalid_inputs_without_mutating_world() {
    let mut pw = setup_world(1, true);
    let base_len = pw.world.solids.len();

    assert_eq!(pw.clone_brush_entity(-1, 10, 0.0, 0.0, 0.0), 0);
    assert_eq!(pw.clone_brush_entity(1, -1, 0.0, 0.0, 0.0), 0);
    assert_eq!(pw.clone_brush_entity(1, 1, 0.0, 0.0, 0.0), 0);
    assert_eq!(pw.clone_brush_entity(1, MAX_ENTITY_SOLID_LEN as i32, 0.0, 0.0, 0.0), 0);
    assert_eq!(pw.clone_brush_entity(1, 10, f64::NAN, 0.0, 0.0), 0);
    assert_eq!(pw.world.solids.len(), base_len);
}

#[test]
fn live_rotation_tracks_moving_pivot_without_drift_and_resets() {
    let mut pw = setup_world(5, true);
    let free = |pw: &mut PhysWorld, p| pw.world.is_position_free(&p, &[-1.; 3], &[1.; 3]);
    for _ in 0..2 {
        pw.set_brush_rotation(5, 100., 50., 0., 0., 0., std::f64::consts::FRAC_PI_2);
    }
    assert!(free(&mut pw, [0., 50., 0.]));
    assert!(!free(&mut pw, [100., -50., 0.]));
    pw.set_brush_offset(5, 200., 0., 0.);
    assert!(!free(&mut pw, [300., -50., 0.]));
    pw.set_brush_rotation(5, 0., 0., 0., 0., 0., 0.);
    assert!(free(&mut pw, [300., -50., 0.]));
    assert!(!free(&mut pw, [200., 50., 0.]));
}
