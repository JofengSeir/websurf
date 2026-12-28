//! 运动帧的载客与侧推。世界重建只恢复几何，不产生玩家位移。
use super::{three_rotation_axes, world::trace_box_iter, PhysWorld};
type Point = [f64; 3];

/// 玩家先步进，实体随后更新。每步只接受一个支撑面，允许该实体分段扫掠。
#[derive(Default)]
pub(super) struct RotationRide {
    support: Option<i32>,
    travel: [f64; 2],
    dt: f64,
}

impl RotationRide {
    pub(super) fn next_step(&mut self, dt: f64) -> [f64; 2] {
        let previous = std::mem::replace(self, Self { dt, ..Self::default() });
        if previous.dt > 0. && previous.dt.is_finite() {
            previous.travel.map(|d| d / previous.dt)
        } else {
            [0.; 2]
        }
    }
}

impl PhysWorld {
    pub(super) fn rotate_with_contact(&mut self, entity: i32, pivot: Point, angles: Point, target: Option<Point>) {
        let [rx, ry, rz] = angles;
        let next = three_rotation_axes(rx, ry, rz);
        let offset = self.world.entity_offsets.get(entity as usize).copied().unwrap_or_default();
        let destination = target.unwrap_or(offset);
        let axes = (angles != [0.; 3]).then_some(next);
        if self.noclip
            || !self.brush_solid(entity)
            || !self.world.dynamic_base_solids.contains_key(&entity)
        {
            self.world.set_entity_pose(entity, pivot, axes, destination);
            return;
        }
        let old = self
            .world
            .entity_rotations
            .get(&entity)
            .map(|(_, axes)| *axes)
            .unwrap_or_else(|| three_rotation_axes(0., 0., 0.));
        let center: Point = std::array::from_fn(|i| pivot[i] + offset[i]);
        let pos = self.player.origin;
        let mins = self.player.mins();
        let maxs = self.player.maxs();
        let sweep = |w: &Self, a: &Point, b: &Point| {
            let brushes = w.world.dynamic_base_solids[&entity]
                .iter()
                .map(|(i, _)| &w.world.solids[*i]);
            trace_box_iter(a, b, &mins, &maxs, brushes)
        };
        // 在旧姿态上检测脚底支撑，避免把齿间空隙当成平台。
        let standing = self.player.on_ground && {
            let mut top = pos;
            let mut bottom = pos;
            top[1] += 1.;
            bottom[1] -= 2.;
            let hit = sweep(self, &top, &bottom);
            let candidate = !hit.start_solid && hit.fraction < 1. && hit.normal.is_some_and(|n| n[1] >= 0.7);
            if candidate {
                // 模型与辅助碰撞刷可能同时落在探测范围内。只让最上面的实际支撑面载客。
                let supported = match self.rotation_ride.support {
                    Some(owner) => owner == entity,
                    None => hit.fraction <= self.world.trace(&top, &bottom, &mins, &maxs).fraction + 1e-6,
                };
                if !supported {
                    self.world.set_entity_pose(entity, pivot, axes, destination);
                    return;
                }
            }
            candidate
        };
        self.world.set_entity_pose(entity, pivot, axes, destination);
        // 把旧姿态的接触点逆变换回局部，再映射到新姿态。侧碰以盒中心近似。
        let mut point = pos;
        if !standing {
            point[1] += (mins[1] + maxs[1]) * 0.5;
        }
        let local: Point =
            std::array::from_fn(|i| (0..3).map(|k| old[k][i] * (point[k] - center[k])).sum());
        let moved: Point = std::array::from_fn(|i| {
            pos[i] + pivot[i] + destination[i] - point[i] + (0..3).map(|k| next[i][k] * local[k]).sum::<f64>()
        });
        let goal = if standing {
            moved
        } else {
            let hit = sweep(self, &moved, &pos);
            if hit.start_solid || hit.fraction >= 1. {
                return;
            }
            hit.end_pos
        };
        self.world.set_entity_solid(entity as usize, false);
        let escape = self.world.trace(&pos, &goal, &mins, &maxs);
        self.world.set_entity_solid(entity as usize, true);
        if !escape.start_solid {
            self.player.origin = escape.end_pos;
            if standing {
                self.rotation_ride.support = Some(entity);
                self.rotation_ride.travel[0] += escape.end_pos[0] - pos[0];
                self.rotation_ride.travel[1] += escape.end_pos[2] - pos[2];
            }
        }
    }
}
