//! TriMesh 实心语义与边界不变量回归：TriMesh 实心语义 / start_solid 推出 / all_solid 合并 /
//! teleport 楔形空区间 / 网格与二进制载荷溢出 / 入参 NaN 与实体下标防御。
//!
//! 覆盖的不变量：
//! - 朝下的 TriMesh 面（模型天花板/底面）必须让 `is_position_free` / `collide_attrib`
//!   检出实心，蹲伏者不能在其下站起穿顶；朝上支撑面保持「面」语义（排除式）。
//! - `World::trace` 的 brush 全实心（`all_solid`）在同时命中三角形时必须保留。
//! - 起点实心（`start_solid`）时 `try_player_move` 不得因 `fraction == 1.0` 提前 break，
//!   推出方向由 escape 法线给出（否则单刷体嵌住每 tick 空转）。
//! - `trigger_teleport` 凸包 Y 区间为空（退化/楔形刷体外侧）时两条判定路径都必须返回 false。
//! - `BrushGrid` / `TriangleGrid` 的极端坐标不得让 i32 跨度计算溢出 panic。
//! - WSBW 编解码 roundtrip 与随机畸形载荷 fuzz 不得 panic。
//! - spawn / 参数 JSON 的 NaN/Inf 与 `entity = i32::MAX` 必须在装配前被拒绝。

use crate::phys::player::{create_player, player_tick, PhysParams};
use crate::phys::teleport::TeleportManager;
use crate::phys::world::{Brush, Plane, TriMesh, World};
use crate::phys::world_bin::{
    decode_brushes, decode_tri_meshes, encode_brushes, encode_tri_meshes,
};
use crate::phys::{
    all_finite, validate_params_json, validate_world_inputs, PhysBrush, PhysPlane, PhysWorld,
    MAX_ENTITY_SOLID_LEN,
};

const MINS: [f64; 3] = [-16.0, 0.0, -16.0];
const MAXS: [f64; 3] = [16.0, 72.0, 16.0];
const DUCK_MAXS: [f64; 3] = [16.0, 55.0, 16.0];
const DT: f64 = 1.0 / 64.0;
const EMPTY_TELEPORTS: &str = "{\"teleports\":[],\"triggers\":[]}";

// ---------------------------------------------------------------------------
// 几何与载荷构造辅助
// ---------------------------------------------------------------------------

/// 轴对齐盒的 6 个朝外面（+Y, -Y, +X, -X, +Z, -Z 顺序，与 `world_bin` 的 box_brush 同序）。
fn box_planes(min: [f64; 3], max: [f64; 3]) -> Vec<Plane> {
    vec![
        Plane { normal: [0.0, 1.0, 0.0], dist: max[1] },
        Plane { normal: [0.0, -1.0, 0.0], dist: -min[1] },
        Plane { normal: [1.0, 0.0, 0.0], dist: max[0] },
        Plane { normal: [-1.0, 0.0, 0.0], dist: -min[0] },
        Plane { normal: [0.0, 0.0, 1.0], dist: max[2] },
        Plane { normal: [0.0, 0.0, -1.0], dist: -min[2] },
    ]
}

fn solid_brush(min: [f64; 3], max: [f64; 3]) -> Brush {
    Brush { planes: box_planes(min, max), min, max, entity: -1 }
}

fn tri_mesh(name: &str, vertices: Vec<[f64; 3]>, indices: Vec<[u32; 3]>) -> TriMesh {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for v in &vertices {
        for i in 0..3 {
            min[i] = min[i].min(v[i]);
            max[i] = max[i].max(v[i]);
        }
    }
    TriMesh { name: name.to_string(), vertices, indices, min, max }
}

fn phys_plane(normal: [f32; 3], dist: f32) -> PhysPlane {
    PhysPlane { normal, dist }
}

fn phys_brush(
    min: [f32; 3],
    max: [f32; 3],
    entity: i32,
    start_solid: bool,
) -> PhysBrush {
    PhysBrush {
        planes: vec![
            phys_plane([0.0, 1.0, 0.0], max[1]),
            phys_plane([0.0, -1.0, 0.0], -min[1]),
            phys_plane([1.0, 0.0, 0.0], max[0]),
            phys_plane([-1.0, 0.0, 0.0], -min[0]),
            phys_plane([0.0, 0.0, 1.0], max[2]),
            phys_plane([0.0, 0.0, -1.0], -min[2]),
        ],
        min,
        max,
        is_ladder: false,
        is_solid: true,
        entity,
        start_solid,
    }
}

/// 确定性 PRNG（Mulberry32）：fuzz / 随机几何属性测试不引入依赖，失败可复现。
fn mulberry32(seed: u32) -> impl FnMut() -> u32 {
    let mut a = seed;
    move || {
        a = a.wrapping_add(0x6D2B_79F5);
        let mut t = a;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        t ^ (t >> 14)
    }
}

fn teleport_world_json(planes: &str) -> String {
    format!(
        "{{\"teleports\":[{{\"index\":900,\"targetname\":\"tp_dest\",\"origin\":[4096.0,512.0,512.0],\"angles\":[0.0,90.0,0.0]}}],\"triggers\":[{{\"index\":194,\"classname\":\"trigger_teleport\",\"target\":\"tp_dest\",\"origin\":[0.0,0.0,0.0],\"model_planes\":{planes}}}]}}"
    )
}

// ---------------------------------------------------------------------------
// 1. TriMesh 实心语义
// ---------------------------------------------------------------------------

/// 朝下的三角形（模型天花板）必须挡站立箱：`is_position_free` / `collide_attrib` 都能检出。
/// 蹲箱（55 高）在同样的天花板下仍自由，说明传播是按实际相交判定的、不是无条件标记。
#[test]
fn downward_tri_mesh_ceiling_is_solid() {
    // 顶点绕序使叉积为 -Y：模型底面/天花板的朝向。
    let ceiling = tri_mesh(
        "ceiling",
        vec![[-200.0, 60.0, -200.0], [200.0, 60.0, 0.0], [-200.0, 60.0, 200.0]],
        vec![[0, 1, 2]],
    );
    let mut w = World::new();
    w.tri_meshes.push(ceiling);
    w.build_index();

    assert!(
        !w.is_position_free(&[0.0, 0.0, 0.0], &MINS, &MAXS),
        "站立箱顶到 y=72，跨过 y=60 的朝下三角形，必须判实心（修复前对 TriMesh 完全免疫）"
    );
    let attrib = w.collide_attrib(&[0.0, 0.0, 0.0], &MINS, &MAXS);
    assert!(attrib.tri_hits > 0, "collide_attrib 必须报出三角形命中，实际 {:?}", attrib);
    assert!(!attrib.free, "collide_attrib.free 必须为 false");
    assert!(
        w.is_position_free(&[0.0, 0.0, 0.0], &MINS, &DUCK_MAXS),
        "蹲箱顶只有 55，够不到 y=60 的天花板，必须自由"
    );
}

/// 朝上的支撑面（位移面/斜坡）保持「面」语义：盒跨在面两侧不算实心。
/// 这是有条件传播的排除项，锁住「贴坡行走每 tick 被误判起点实心」的回归。
#[test]
fn upward_tri_mesh_face_keeps_face_semantics() {
    let floor = tri_mesh(
        "ramp",
        vec![[-200.0, 0.0, -200.0], [-200.0, 0.0, 200.0], [200.0, 0.0, 0.0]],
        vec![[0, 1, 2]],
    );
    let mut w = World::new();
    w.tri_meshes.push(floor);
    w.build_index();
    assert!(
        w.is_position_free(&[0.0, -1.0, 0.0], &MINS, &MAXS),
        "朝上三角面跨盒底是站/贴面常态，不得判实心（T-444 面语义）"
    );
}

/// 三角形顶点含 NaN 时不得让 Minkowski 平面集毒化：`clip_box_to_triangle` 的有限性
/// 守卫直接跳过该面，`is_position_free` 维持 free。
#[test]
fn nan_tri_vertex_does_not_poison_trace() {
    let mut bad = tri_mesh(
        "nan",
        vec![[0.0, 0.0, 0.0], [100.0, 0.0, 0.0], [0.0, 100.0, 0.0]],
        vec![[0, 1, 2]],
    );
    bad.vertices[0][0] = f64::NAN;
    let mut w = World::new();
    w.tri_meshes.push(bad);
    w.build_index(); // 不得 panic
    assert!(
        w.is_position_free(&[0.0, 10.0, 0.0], &MINS, &MAXS),
        "NaN 法线的三角形必须被跳过，不能伪造 start_solid"
    );
}

// ---------------------------------------------------------------------------
// 2. all_solid 跨路径保留与 start_solid 推出法线
// ---------------------------------------------------------------------------

/// 大实心 brush 内部再放一张朝下三角形：走走停停的 trace 必须既保持 brush 的
/// `all_solid = true`，又不丢三角形的更近命中分数。
#[test]
fn all_solid_survives_tri_intersection() {
    let mut w = World::new();
    w.solids.push(solid_brush([-1000.0, -1000.0, -1000.0], [1000.0, 1000.0, 1000.0]));
    w.tri_meshes.push(tri_mesh(
        "inner",
        vec![[-100.0, -50.0, -100.0], [100.0, -50.0, 0.0], [-100.0, -50.0, 100.0]],
        vec![[0, 1, 2]],
    ));
    w.build_index();

    let tr = w.trace(&[0.0, 0.0, 0.0], &[0.0, -100.0, 0.0], &MINS, &MAXS);
    assert!(tr.fraction < 1.0, "朝下三角形应在 y=-50 处命中，fraction 实际 {}", tr.fraction);
    assert!(tr.start_solid, "起点整个在 brush 内部，start_solid 必须保留");
    assert!(
        tr.all_solid,
        "两个路径都整段在实体内时 all_solid 必须跨合并保留（修复前被 tri_result 覆盖丢失）"
    );
}

/// 单刷体嵌住玩家时，`trace` 的 `start_solid` 分支必须给出 escape 方向法线，
/// 让 `try_player_move` 的 push 有方向可推。
#[test]
fn start_solid_trace_exposes_escape_normal() {
    let mut w = World::new();
    w.solids.push(solid_brush([-5.0, -1000.0, -1000.0], [5.0, 1000.0, 1000.0]));
    w.build_index();

    let tr = w.trace(&[0.0, 50.0, 0.0], &[300.0, 50.0, 0.0], &MINS, &MAXS);
    assert!(tr.start_solid, "盒 x∈[-16,16] 跨过 x∈[-5,5] 的墙，起点实心");
    assert!(!tr.all_solid, "终点已完全越过 +X 面，不是 all_solid");
    let n = tr.normal.expect("start_solid 必须给出 escape 法线供 push 使用");
    assert!(n[0] > 0.9, "escape 方向应指向 +X（最短推出距离最小），实际 {:?}", n);
}

/// 单刷体嵌住 + 水平冲出：一次 player_tick 后 origin 必须沿 escape 方向挪出 0.1（PUSH_OUT），
/// 而不是被 `fraction == 1.0` 的提前 break 卡住（否则要等 `detect_blocked_move`
/// 连续 6 tick 才清速）。
#[test]
fn start_solid_push_is_not_frozen() {
    let mut w = World::new();
    // 薄墙沿 Y/Z 很长，玩家水平 +X 冲出时终点能完全越过 +X 面 ⇒ start_solid && !all_solid。
    w.solids.push(solid_brush([-1.0, -200.0, -200.0], [1.0, 200.0, 200.0]));
    w.build_index();

    let params = PhysParams::default();
    let mut p = create_player([0.0, 50.0, 0.0], &params);
    p.on_ground = true;
    p.velocity = [2000.0, 0.0, 0.0];
    player_tick(&mut w, &mut p, &params, DT);

    assert!(
        p.origin[0] > 0.05,
        "单刷体 start_solid 必须推出 0.1，实际 origin.x = {}（修复前被提前 break 冻结在 0）",
        p.origin[0]
    );
    assert!(p.origin[0] < 5.0, "推出量应是 PUSH_OUT 量级而不是被弹飞，实际 {}", p.origin[0]);
}

// ---------------------------------------------------------------------------
// 3. trigger_teleport 凸包 Y 区间为空
// ---------------------------------------------------------------------------

/// 合法楔形凸包（四面体 x>=0, y>=0, z>=0, x+y+z<=10）外侧：XZ 不在投影内时竖直线段与
/// 凸包的 Y 区间为空（lo > hi）。只按盒底 gap 判断会在这里假阳性触发传送；
/// A 路径与脚底探针都必须返回 false。
#[test]
fn wedge_hull_outside_xz_does_not_trigger() {
    let json = teleport_world_json(
        "[[-1.0,0.0,0.0,0.0],[0.0,-1.0,0.0,0.0],[0.0,0.0,-1.0,0.0],[1.0,1.0,1.0,10.0]]",
    );
    let mut manager = TeleportManager::from_json(&json).expect("trigger JSON 应可解析");
    // pos=(20,5,20)：x+z=40>10 ⇒ 凸包解出 hi=-30、lo=0（lo>hi）；只按 gap 判断会误命中。
    assert!(
        manager.check(&[20.0, 5.0, 20.0], 1, DT, false, false, 72.0).is_none(),
        "楔形凸包外侧必须不触发（旧实现靠 gap=64 假阳性传送）"
    );
}

/// 退化凸包（内部为空的平面集）：Y 区间 lo=2 > hi=1，脚底探针通过空区间时不得命中。
/// 这是凸多面体外侧/退化数据，单用 `pos.y-8<=hi && pos.y>=lo` 会在 y=5 处误触发。
#[test]
fn degenerate_hull_does_not_trigger_foot_probe() {
    let json = teleport_world_json(
        "[[0.0,1.0,0.0,1.0],[0.0,-1.0,0.0,-2.0],[1.0,0.0,0.0,64.0],[-1.0,0.0,0.0,64.0],[0.0,0.0,1.0,64.0],[0.0,0.0,-1.0,64.0]]",
    );
    let mut manager = TeleportManager::from_json(&json).expect("trigger JSON 应可解析");
    assert!(
        manager.check(&[0.0, 5.0, 0.0], 1, DT, false, false, 72.0).is_none(),
        "Y 区间为空（lo=2 > hi=1）时脚底探针必须返回 false"
    );
}

// ---------------------------------------------------------------------------
// 4. 网格跨度与 WSBW 载荷溢出
// ---------------------------------------------------------------------------

/// 极端坐标 brush 建网格：跨度用 `i64` + saturating 乘法计算（宽对象进 big 列表），
/// 不得 panic，查询仍正确判实心。
#[test]
fn extreme_grid_coords_do_not_panic() {
    let huge = 3.0e38_f64;
    let mut w = World::new();
    w.solids.push(solid_brush([-huge, -huge, -huge], [huge, huge, huge]));
    w.tri_meshes.push(tri_mesh(
        "huge_tri",
        vec![[-huge, 0.0, -huge], [huge, 0.0, -huge], [-huge, 0.0, huge]],
        vec![[0, 1, 2]],
    ));
    w.build_index(); // 不得 panic
    assert!(
        !w.is_position_free(&[0.0, 0.0, 0.0], &MINS, &MAXS),
        "超大 brush 内部必须判实心"
    );
}

/// WSBW 编解码：合法 roundtrip 逐字段相等；截断/荒谬计数/随机翻字节全部返回 Err 且不 panic。
#[test]
fn wsbw_roundtrip_and_malformed_fuzz() {
    let brush = phys_brush([-16.0, 0.0, -16.0], [16.0, 72.0, 16.0], -1, true);
    let brush_bytes = encode_brushes(std::slice::from_ref(&brush)).expect("encode brush 失败");
    let decoded = decode_brushes(&brush_bytes).expect("decode brush 失败");
    assert_eq!(decoded.len(), 1);
    assert_eq!(decoded[0].planes.len(), 6);
    assert_eq!(decoded[0].min, [-16.0, 0.0, -16.0]);
    assert_eq!(decoded[0].max, [16.0, 72.0, 16.0]);
    assert_eq!(decoded[0].entity, -1);
    assert!(decoded[0].is_solid && decoded[0].start_solid);
    for (a, b) in brush.planes.iter().zip(decoded[0].planes.iter()) {
        assert_eq!(a.normal, b.normal);
        assert_eq!(a.dist, b.dist);
    }

    let tri = tri_mesh(
        "fuzz",
        vec![[0.0, 0.0, 0.0], [64.0, 0.0, 0.0], [0.0, 64.0, 0.0]],
        vec![[0, 1, 2]],
    );
    let tri_bytes = encode_tri_meshes(&[tri.clone()]).expect("encode tri 失败");
    let decoded_tris = decode_tri_meshes(&tri_bytes).expect("decode tri 失败");
    assert_eq!(decoded_tris.len(), 1);
    assert_eq!(decoded_tris[0].name, "fuzz");
    assert_eq!(decoded_tris[0].vertices, tri.vertices);
    assert_eq!(decoded_tris[0].indices, tri.indices);

    // 头部的 brush_count = u32::MAX：saturating 乘法只能产出一个 Err，
    // 不能因 `count as usize * BRUSH_FIXED` 在 wasm32 上溢出 panic。
    let mut absurd_count = brush_bytes.clone();
    absurd_count[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(decode_brushes(&absurd_count).is_err());

    // 所有前缀截断（短于完整长度）都必须返回 Err（不 panic）。
    for k in [0usize, 1, 4, 8, 12, 15, 16, 17, brush_bytes.len() - 1] {
        assert!(decode_brushes(&brush_bytes[..k]).is_err(), "brush 截断到 {k} 字节应报错");
    }
    for k in [0usize, 1, 4, 8, 12, 15, 16, 17, tri_bytes.len() - 1] {
        assert!(k < tri_bytes.len());
        assert!(decode_tri_meshes(&tri_bytes[..k]).is_err(), "tri 截断到 {k} 字节应报错");
    }

    // 互补载荷交叉喂：brush 缓冲不得被 tri 解码器收下，反之亦然。
    assert!(decode_tri_meshes(&brush_bytes).is_err());
    assert!(decode_brushes(&tri_bytes).is_err());

    // 随机翻字节 fuzz：任意畸形载荷都只允许 Ok/Err，不允许 panic（wasm32 usize 溢出点）。
    let mut rnd = mulberry32(0x5EED_1234);
    for _ in 0..300 {
        let mut buf = brush_bytes.clone();
        let flips = 1 + (rnd() % 4) as usize;
        for _ in 0..flips {
            let idx = (rnd() as usize) % buf.len();
            buf[idx] = (rnd() & 0xFF) as u8;
        }
        let _ = decode_brushes(&buf);

        let mut buf = tri_bytes.clone();
        let flips = 1 + (rnd() % 4) as usize;
        for _ in 0..flips {
            let idx = (rnd() as usize) % buf.len();
            buf[idx] = (rnd() & 0xFF) as u8;
        }
        let _ = decode_tri_meshes(&buf);
    }
}

// ---------------------------------------------------------------------------
// 5. 入参防御：NaN spawn / 非有限参数 / 实体下标上限
// ---------------------------------------------------------------------------

#[test]
fn input_guards_reject_non_finite_and_absurd_entity() {
    assert!(all_finite(&[1.0, -0.0, 72.0]));
    assert!(!all_finite(&[1.0, f64::NAN]));
    assert!(!all_finite(&[f64::INFINITY]));

    assert!(validate_world_inputs(&[], [0.0, 0.0, 0.0, 0.0]).is_ok());
    assert!(validate_world_inputs(&[], [0.0, f64::NAN, 0.0, 0.0]).is_err());
    assert!(validate_world_inputs(&[], [0.0, 0.0, f64::INFINITY, 0.0]).is_err());
    assert!(validate_world_inputs(&[], [0.0, 0.0, 0.0, f64::NAN]).is_err());

    let brush = |entity: i32| phys_brush([-16.0, 0.0, -16.0], [16.0, 72.0, 16.0], entity, true);
    assert!(validate_world_inputs(&[brush(999_999)], [0.0; 4]).is_ok());
    assert!(validate_world_inputs(&[brush(1_000_000)], [0.0; 4]).is_err());
    assert!(validate_world_inputs(&[brush(i32::MAX)], [0.0; 4]).is_err());
    assert_eq!(MAX_ENTITY_SOLID_LEN, 1_000_000);

    // 参数 JSON：有限值放行，NaN/Inf（serde 解析成 inf 或直接报错）一律拒绝。
    assert!(validate_params_json("{\"gravity\":800.0,\"push_out\":0.1}").is_ok());
    assert!(validate_params_json("{\"autobhop\":true}").is_ok());
    assert!(validate_params_json("{\"gravity\":1e999}").is_err());
    assert!(validate_params_json("{\"push_out\":NaN}").is_err());
    assert!(validate_params_json("{").is_err());
}

/// `set_state` 收到非有限标量时整体 no-op（不得半写）；`build_world_binary_checked`
/// 的实体下标越界 / NaN spawn 走可测的 `Err(String)` 路径（宿主不构造 JsValue）。
#[test]
fn phys_world_rejects_poisoned_state_before_allocating() {
    let mut pw = PhysWorld::new();
    pw.set_state(1.0, 2.0, 3.0, 10.0, 0.0, 4.0, 5.0, 6.0, false);
    assert_eq!(pw.player.origin, [1.0, 2.0, 3.0]);
    assert_eq!(pw.player.yaw, 10.0);
    pw.set_state(f64::NAN, 9.0, 9.0, 9.0, 9.0, 9.0, 9.0, 9.0, true);
    assert_eq!(pw.player.origin, [1.0, 2.0, 3.0], "非有限 set_state 必须整体忽略");
    assert_eq!(pw.player.yaw, 10.0);

    // entity = i32::MAX：必须在 `vec![true; 2^31]` 分配前被拒绝（wasm32 会 OOM）。
    let oom_brush = encode_brushes(&[phys_brush([-16.0, 0.0, -16.0], [16.0, 72.0, 16.0], i32::MAX, true)])
        .expect("encode 失败");
    let empty_tris = encode_tri_meshes(&[]).expect("encode 空 tri 失败");
    let mut pw = PhysWorld::new();
    assert!(
        pw.build_world_binary_checked(&oom_brush, &empty_tris, EMPTY_TELEPORTS, 0.0, 0.0, 0.0, 0.0)
            .is_err(),
        "entity=i32::MAX 必须在分配 entity_solid 之前被拒绝"
    );
    assert!(!pw.ready);

    // NaN spawn：同一路径返回 Err，不进入装配。
    let ok_brush = encode_brushes(&[phys_brush([-16.0, 0.0, -16.0], [16.0, 72.0, 16.0], -1, true)])
        .expect("encode 失败");
    let mut pw = PhysWorld::new();
    assert!(
        pw.build_world_binary_checked(&ok_brush, &empty_tris, EMPTY_TELEPORTS, f64::NAN, 0.0, 0.0, 0.0)
            .is_err()
    );
    assert!(!pw.ready);
}

#[test]
fn noclip_qe_does_not_double_rotate_yaw() {
    let mut pw = PhysWorld::new();
    pw.set_params(r#"{"sensitivity":1.0,"yaw_bind_speed":210.0}"#)
        .expect("set_params 失败");
    pw.set_noclip(true);
    pw.player.yaw = 0.0;

    let dt = 1.0 / 64.0;
    let qe_dx = -(210.0 / crate::phys::player::M_YAW) * dt;
    pw.step_core(dt, 0x200, qe_dx, 0.0);
    assert!(
        (pw.player.yaw - (210.0 * dt)).abs() < 1e-6,
        "noclip Q/E 只能通过 dx 单源旋转 1×，实际 yaw={}",
        pw.player.yaw
    );

    let yaw_before = pw.player.yaw;
    pw.step_core(dt, 0x400, 0.0, 0.0);
    assert!(
        (pw.player.yaw - yaw_before).abs() < 1e-12,
        "dx=0 时 yaw_right 位不应在 noclip_step 内部重复改写 yaw"
    );
}

// ---------------------------------------------------------------------------
// 6. 随机几何属性（不变量）
// ---------------------------------------------------------------------------

/// 随机轴对齐 brush 世界里：`fraction` 恒在 [0,1] 且有限；
/// `collide_attrib(o).free == is_position_free(o)`；起点实心 ⇔ `trace(o,o).start_solid`。
#[test]
fn random_brush_geometry_invariants() {
    let mut rnd = mulberry32(0xC0FF_EE21);
    let mut w = World::new();
    for _ in 0..24 {
        let cx = (rnd() % 800) as f64 - 400.0;
        let cz = (rnd() % 800) as f64 - 400.0;
        let cy = (rnd() % 300) as f64 - 100.0;
        let sx = 10.0 + (rnd() % 120) as f64;
        let sy = 10.0 + (rnd() % 120) as f64;
        let sz = 10.0 + (rnd() % 120) as f64;
        w.solids.push(solid_brush(
            [cx, cy, cz],
            [cx + sx, cy + sy, cz + sz],
        ));
    }
    w.build_index();

    for _ in 0..200 {
        let origin = [
            (rnd() % 600) as f64 - 300.0,
            (rnd() % 300) as f64 - 50.0,
            (rnd() % 600) as f64 - 300.0,
        ];
        let start_solid = w.trace(&origin, &origin, &MINS, &MAXS).start_solid;
        let free = w.is_position_free(&origin, &MINS, &MAXS);
        assert_eq!(free, !start_solid, "is_position_free 与零长 trace 的 start_solid 必须一致");
        let attrib = w.collide_attrib(&origin, &MINS, &MAXS);
        assert_eq!(attrib.free, free, "collide_attrib.free 与 is_position_free 必须一致");

        let end = [
            origin[0] + ((rnd() % 100) as f64 - 50.0),
            origin[1] + ((rnd() % 100) as f64 - 50.0),
            origin[2] + ((rnd() % 100) as f64 - 50.0),
        ];
        let tr = w.trace(&origin, &end, &MINS, &MAXS);
        assert!(tr.fraction.is_finite(), "fraction 必须有限");
        assert!(
            (0.0..=1.0).contains(&tr.fraction),
            "fraction 必须落在 [0,1]，实际 {}",
            tr.fraction
        );
    }
}
