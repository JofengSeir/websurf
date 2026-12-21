//! Source Z-up ↔ 引擎/glTF Y-up 的唯一坐标系转换模块。
//!
//! 轴序约定（正交循环置换，`det = +1`，保持右手系与三角面绕序）：
//! - `X_world = Y_source`
//! - `Y_world = Z_source`
//! - `Z_world = X_source`
//! 逆变换：`X_source = Z_world`, `Y_source = X_world`, `Z_source = Y_world`。

/// 显式标记为 Source 引擎 Z-up 坐标系的向量。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SourceVec3(pub [f32; 3]);

/// 显式标记为引擎/Three.js/glTF Y-up 坐标系的向量。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorldVec3(pub [f32; 3]);

/// Source Z-up `[x, y, z]` → Y-up `[y, z, x]`。
#[inline]
pub const fn source_to_world_arr(v: [f32; 3]) -> [f32; 3] {
    [v[1], v[2], v[0]]
}

/// Y-up `[x, y, z]` → Source Z-up `[z, x, y]`。
#[inline]
pub const fn world_to_source_arr(v: [f32; 3]) -> [f32; 3] {
    [v[2], v[0], v[1]]
}

/// Source Z-up 分量 `(x, y, z)` → Y-up `[y, z, x]`。
#[inline]
pub const fn source_xyz_to_world(x: f32, y: f32, z: f32) -> [f32; 3] {
    [y, z, x]
}

/// 强类型转换：`SourceVec3` → `WorldVec3`。
#[inline]
pub const fn source_to_world(v: SourceVec3) -> WorldVec3 {
    WorldVec3(source_to_world_arr(v.0))
}

/// 强类型转换：`WorldVec3` → `SourceVec3`。
#[inline]
pub const fn world_to_source(v: WorldVec3) -> SourceVec3 {
    SourceVec3(world_to_source_arr(v.0))
}

impl From<SourceVec3> for WorldVec3 {
    #[inline]
    fn from(v: SourceVec3) -> Self {
        source_to_world(v)
    }
}

impl From<WorldVec3> for SourceVec3 {
    #[inline]
    fn from(v: WorldVec3) -> Self {
        world_to_source(v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
        [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        ]
    }

    #[test]
    fn axis_mapping_matches_source_to_yup() {
        assert_eq!(source_to_world_arr([1.0, 0.0, 0.0]), [0.0, 0.0, 1.0]);
        assert_eq!(source_to_world_arr([0.0, 1.0, 0.0]), [1.0, 0.0, 0.0]);
        assert_eq!(source_to_world_arr([0.0, 0.0, 1.0]), [0.0, 1.0, 0.0]);
    }

    #[test]
    fn round_trip_is_identity() {
        let s = SourceVec3([12.5, -34.25, 56.75]);
        let w = source_to_world(s);
        assert_eq!(w, WorldVec3([-34.25, 56.75, 12.5]));
        assert_eq!(world_to_source(w), s);
    }

    #[test]
    fn preserves_right_handed_basis() {
        let ex = source_to_world_arr([1.0, 0.0, 0.0]);
        let ey = source_to_world_arr([0.0, 1.0, 0.0]);
        let ez = source_to_world_arr([0.0, 0.0, 1.0]);
        assert_eq!(cross(ex, ey), ez);
    }
}
