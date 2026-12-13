//! BSP `LUMP_OVERLAYS`（lump 45，`info_overlay` 贴花）几何导出。
//!
//! 对每条 `Overlay`：
//! 1. 按 Valve `doverlay_t` 规范重建局部正交基 `(basis_u, basis_v, basis_normal)` 与 4 个角点；
//! 2. 将它附着的每个可见目标面（`ofaces[..face_count]`，同时支持普通 brush 面与位移面）的三角形
//!    投影到 overlay 局部 2D 平面，用 Sutherland-Hodgman 裁剪到 4 角点构成的凸四边形内；
//! 3. 沿三角形法线偏移 `0.5 + render_order * 0.25` HU 防止 Z-fighting，同时继承目标面的
//!    lightmap UV（`TEXCOORD_1`）与 `_VBSP_FACE`（自动随宿主面参与 PVS 剔除）。

use std::collections::BTreeMap;
use std::mem::size_of;

use bytemuck::cast;
use gltf::json as gltf_json;
use gltf_json::validation::USize64;
use gltf_json::{Index, Node, Root};

use crate::bsp_to_gltf_core::convert::{map_coords, BspVertexData, LightmapExport};
use crate::bsp_to_gltf_core::gltf_builder::{push_or_get_material_bsp, GltfIndexCache};
use crate::bsp_to_gltf_core::{lightmap, ConvertOptions, MissingResource};
use crate::vbsp::{Bsp, Handle, Overlay};

#[derive(Clone, Copy)]
struct ClipVert {
    pos: [f32; 3],
    uv2d: [f32; 2],
    lm: [f32; 2],
}

#[inline]
fn sub3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn add3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn scale3(a: [f32; 3], s: f32) -> [f32; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn cross3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn normalize3(a: [f32; 3]) -> Option<[f32; 3]> {
    let len = dot3(a, a).sqrt();
    if len < 1e-5 || !len.is_finite() {
        return None;
    }
    Some([a[0] / len, a[1] / len, a[2] / len])
}

#[inline]
fn lerp_vert(a: ClipVert, b: ClipVert, t: f32) -> ClipVert {
    ClipVert {
        pos: [
            a.pos[0] + (b.pos[0] - a.pos[0]) * t,
            a.pos[1] + (b.pos[1] - a.pos[1]) * t,
            a.pos[2] + (b.pos[2] - a.pos[2]) * t,
        ],
        uv2d: [
            a.uv2d[0] + (b.uv2d[0] - a.uv2d[0]) * t,
            a.uv2d[1] + (b.uv2d[1] - a.uv2d[1]) * t,
        ],
        lm: [
            a.lm[0] + (b.lm[0] - a.lm[0]) * t,
            a.lm[1] + (b.lm[1] - a.lm[1]) * t,
        ],
    }
}

/// 将 2D 多边形裁剪到半平面 `sign * cross2d(edge_b - edge_a, p - edge_a) >= 0` 内。
fn clip_poly_edge(poly: &[ClipVert], a: [f32; 2], b: [f32; 2], sign: f32) -> Vec<ClipVert> {
    if poly.is_empty() {
        return Vec::new();
    }
    let ex = b[0] - a[0];
    let ey = b[1] - a[1];
    let eval = |p: [f32; 2]| -> f32 { sign * (ex * (p[1] - a[1]) - ey * (p[0] - a[0])) };

    let mut out = Vec::with_capacity(poly.len() + 2);
    let mut prev = *poly.last().unwrap();
    let mut prev_d = eval(prev.uv2d);
    for &cur in poly {
        let cur_d = eval(cur.uv2d);
        let prev_in = prev_d >= -1e-4;
        let cur_in = cur_d >= -1e-4;
        if prev_in != cur_in {
            let denom = prev_d - cur_d;
            if denom.abs() > 1e-8 {
                let t = (prev_d / denom).clamp(0.0, 1.0);
                out.push(lerp_vert(prev, cur, t));
            }
        }
        if cur_in {
            out.push(cur);
        }
        prev = cur;
        prev_d = cur_d;
    }
    out
}

/// 将 2D 局部坐标 `p` 通过四边形的两张三角形 `(0,1,2)` / `(0,2,3)` 映射为纹理 `(u, v)`。
fn map_2d_to_tex_uv(p: [f32; 2], c: [[f32; 2]; 4], uvs: [[f32; 2]; 4]) -> [f32; 2] {
    let bary = |p0: [f32; 2], p1: [f32; 2], p2: [f32; 2]| -> Option<(f32, f32, f32)> {
        let v0 = [p1[0] - p0[0], p1[1] - p0[1]];
        let v1 = [p2[0] - p0[0], p2[1] - p0[1]];
        let v2 = [p[0] - p0[0], p[1] - p0[1]];
        let denom = v0[0] * v1[1] - v1[0] * v0[1];
        if denom.abs() < 1e-7 {
            return None;
        }
        let inv = 1.0 / denom;
        let w1 = (v2[0] * v1[1] - v1[0] * v2[1]) * inv;
        let w2 = (v0[0] * v2[1] - v2[0] * v0[1]) * inv;
        let w0 = 1.0 - w1 - w2;
        Some((w0, w1, w2))
    };

    if let Some((w0, w1, w2)) = bary(c[0], c[1], c[2]) {
        if w0 >= -1e-3 && w1 >= -1e-3 && w2 >= -1e-3 {
            return [
                uvs[0][0] * w0 + uvs[1][0] * w1 + uvs[2][0] * w2,
                uvs[0][1] * w0 + uvs[1][1] * w1 + uvs[2][1] * w2,
            ];
        }
    }
    if let Some((w0, w1, w2)) = bary(c[0], c[2], c[3]) {
        return [
            uvs[0][0] * w0 + uvs[2][0] * w1 + uvs[3][0] * w2,
            uvs[0][1] * w0 + uvs[2][1] * w1 + uvs[3][1] * w2,
        ];
    }
    if let Some((w0, w1, w2)) = bary(c[0], c[1], c[2]) {
        return [
            uvs[0][0] * w0 + uvs[1][0] * w1 + uvs[2][0] * w2,
            uvs[0][1] * w0 + uvs[1][1] * w1 + uvs[2][1] * w2,
        ];
    }
    uvs[0]
}

fn build_overlay_geometry(
    bsp: &Bsp,
    ov: &Overlay,
    lightmap: Option<&LightmapExport>,
) -> Option<(Vec<BspVertexData>, Vec<[f32; 2]>, Vec<f32>, i32, bool)> {
    let bn = normalize3(ov.basis_normal)?;
    let raw_bu = [ov.uv_points[0][2], ov.uv_points[1][2], ov.uv_points[2][2]];
    let bu = normalize3(raw_bu).or_else(|| {
        let up = if bn[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [1.0, 0.0, 0.0] };
        normalize3(cross3(up, bn))
    })?;
    let mut bv = normalize3(cross3(bn, bu))?;
    if ov.uv_points[3][2].abs() > 0.5 {
        bv = scale3(bv, -1.0);
    }

    let corners: [[f32; 2]; 4] = [
        [ov.uv_points[0][0], ov.uv_points[0][1]],
        [ov.uv_points[1][0], ov.uv_points[1][1]],
        [ov.uv_points[2][0], ov.uv_points[2][1]],
        [ov.uv_points[3][0], ov.uv_points[3][1]],
    ];
    let corner_uvs: [[f32; 2]; 4] = [
        [ov.u[0], ov.v[0]],
        [ov.u[0], ov.v[1]],
        [ov.u[1], ov.v[1]],
        [ov.u[1], ov.v[0]],
    ];

    // 凸四边形 2D 绕向符号（保证 4 条裁剪边都指向四边形内部）。
    let area2 = (corners[1][0] - corners[0][0]) * (corners[2][1] - corners[0][1])
        - (corners[1][1] - corners[0][1]) * (corners[2][0] - corners[0][0])
        + (corners[2][0] - corners[0][0]) * (corners[3][1] - corners[0][1])
        - (corners[2][1] - corners[0][1]) * (corners[3][0] - corners[0][0]);
    if area2.abs() < 1e-4 {
        return None;
    }
    let clip_sign = if area2 >= 0.0 { 1.0 } else { -1.0 };
    let bias = 0.5 + (ov.render_order() as f32) * 0.25;

    let mut out_verts: Vec<BspVertexData> = Vec::new();
    let mut out_lms: Vec<[f32; 2]> = Vec::new();
    let mut out_faces: Vec<f32> = Vec::new();
    let mut primary_face: i32 = -1;
    let mut any_lightmap = false;

    let face_count = ov.face_count();
    for &fi in &ov.ofaces[..face_count] {
        if fi < 0 {
            continue;
        }
        let Some(face) = bsp.face(fi as usize) else {
            continue;
        };
        if !face.is_visible() {
            continue;
        }
        let Some(tex) = face.texture() else {
            continue;
        };
        if primary_face < 0 {
            primary_face = fi;
        }

        let lm_region = lightmap.and_then(|exp| exp.atlas.regions.get(fi as usize).copied().flatten());
        let positions: Vec<[f32; 3]> = face.vertex_positions().map(Into::into).collect();
        let lms: Vec<[f32; 2]> = match (lightmap, lm_region) {
            (Some(exp), Some(region)) => {
                any_lightmap = true;
                let texinfo: &crate::vbsp::TextureInfo = &tex;
                let vbsp_face: &crate::vbsp::Face = &face;
                let mut grid = face.vertex_grid_uv();
                face.vertex_positions()
                    .map(|pos| match grid.next().flatten() {
                        Some((gu, gv)) => lightmap::lightmap_region_uv(&exp.atlas, region, gu, gv),
                        None => lightmap::lightmap_uv(&exp.atlas, region, vbsp_face, texinfo, pos),
                    })
                    .collect()
            }
            _ => vec![[0.0, 0.0]; positions.len()],
        };

        for tri in 0..(positions.len() / 3) {
            let i0 = tri * 3;
            let p0 = positions[i0];
            let p1 = positions[i0 + 1];
            let p2 = positions[i0 + 2];
            let Some(tn) = normalize3(cross3(sub3(p1, p0), sub3(p2, p0))) else {
                continue;
            };
            if dot3(tn, bn) <= 0.05 {
                continue;
            }
            let make_cv = |p: [f32; 3], lm: [f32; 2]| -> ClipVert {
                let d = sub3(p, ov.origin);
                ClipVert {
                    pos: p,
                    uv2d: [dot3(d, bu), dot3(d, bv)],
                    lm,
                }
            };
            let mut poly = vec![
                make_cv(p0, lms[i0]),
                make_cv(p1, lms[i0 + 1]),
                make_cv(p2, lms[i0 + 2]),
            ];
            for e in 0..4 {
                poly = clip_poly_edge(&poly, corners[e], corners[(e + 1) % 4], clip_sign);
                if poly.len() < 3 {
                    break;
                }
            }
            if poly.len() < 3 {
                continue;
            }
            let push_cv = |cv: ClipVert,
                           out_verts: &mut Vec<BspVertexData>,
                           out_lms: &mut Vec<[f32; 2]>,
                           out_faces: &mut Vec<f32>| {
                let displaced = add3(cv.pos, scale3(tn, bias));
                let uv = map_2d_to_tex_uv(cv.uv2d, corners, corner_uvs);
                out_verts.push(BspVertexData {
                    position: map_coords(displaced),
                    uv,
                });
                out_lms.push(cv.lm);
                out_faces.push(fi as f32);
            };
            for k in 1..(poly.len() - 1) {
                push_cv(poly[0], &mut out_verts, &mut out_lms, &mut out_faces);
                push_cv(poly[k], &mut out_verts, &mut out_lms, &mut out_faces);
                push_cv(poly[k + 1], &mut out_verts, &mut out_lms, &mut out_faces);
            }
        }
    }

    // 兜底：若目标面为空或未裁出三角形，直接按 overlay 四角点输出一个微偏四边形。
    if out_verts.is_empty() {
        let mut wp = [[0.0f32; 3]; 4];
        for k in 0..4 {
            let p = add3(
                add3(ov.origin, scale3(bu, corners[k][0])),
                add3(scale3(bv, corners[k][1]), scale3(bn, bias)),
            );
            wp[k] = p;
        }
        let n_quad = cross3(sub3(wp[1], wp[0]), sub3(wp[2], wp[0]));
        let idxs: [usize; 6] = if dot3(n_quad, bn) >= 0.0 {
            [0, 1, 2, 0, 2, 3]
        } else {
            [0, 2, 1, 0, 3, 2]
        };
        let fallback_face = if primary_face >= 0 {
            primary_face
        } else {
            ov.ofaces.first().copied().unwrap_or(0).max(0)
        };
        for idx in idxs {
            out_verts.push(BspVertexData {
                position: map_coords(wp[idx]),
                uv: corner_uvs[idx],
            });
            out_lms.push([0.0, 0.0]);
            out_faces.push(fallback_face as f32);
        }
        primary_face = fallback_face;
        any_lightmap = false;
    }

    Some((out_verts, out_lms, out_faces, primary_face.max(0), any_lightmap))
}

/// 将 BSP 中的全部 `info_overlay` 贴花构建为单个 GLB 节点（按 overlay 逐图元，属性集与世界面完全一致）。
pub(super) fn push_bsp_overlays_bsp(
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
    index_cache: &mut GltfIndexCache,
    bsp: &Bsp,
    options: &ConvertOptions,
    missing_resources: &mut Vec<MissingResource>,
    texture_collector: Option<std::rc::Rc<std::cell::RefCell<crate::bsp_to_gltf_core::materials::TextureCollector>>>,
    lightmap: Option<&LightmapExport>,
) -> Option<Node> {
    if bsp.overlays.is_empty() {
        return None;
    }

    let mut primitives = Vec::new();
    for ov in &bsp.overlays {
        if ov.tex_info < 0 { continue; }
        let Some(tex_info) = bsp.textures_info.get(ov.tex_info as usize) else {
            continue;
        };
        let tex_handle = Handle::new(bsp, tex_info);
        let mat_name = tex_handle.name();
        if mat_name.is_empty() {
            continue;
        }
        let Some((mut verts, lms, face_ids, primary_face, has_lightmap)) =
            build_overlay_geometry(bsp, ov, lightmap)
        else {
            continue;
        };
        let vertex_count = verts.len() as u64;
        if vertex_count < 3 {
            continue;
        }

        let material_index = if options.textures {
            Some(push_or_get_material_bsp(
                buffer,
                gltf,
                index_cache,
                bsp,
                mat_name,
                options,
                missing_resources,
                texture_collector.clone(),
            ))
        } else {
            None
        };
        if let Some(tf) = material_index.and_then(|idx| index_cache.material_transform(idx)) {
            for v in &mut verts {
                v.uv = tf.apply(v.uv);
            }
        }

        let mut min = [f32::MAX; 3];
        let mut max = [f32::MIN; 3];
        for v in &verts {
            for a in 0..3 {
                if v.position[a] < min[a] {
                    min[a] = v.position[a];
                }
                if v.position[a] > max[a] {
                    max[a] = v.position[a];
                }
            }
        }

        let buffer_start = buffer.len() as u64;
        for v in &verts {
            buffer.extend_from_slice(&cast::<BspVertexData, [u8; size_of::<BspVertexData>()]>(*v));
        }
        let vertex_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - buffer_start),
            byte_offset: Some(USize64(buffer_start)),
            byte_stride: Some(gltf_json::buffer::Stride(size_of::<BspVertexData>())),
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });

        let accessor_start = gltf.accessors.len() as u32;
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(vertex_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Vec3),
            min: Some(gltf_json::Value::from(min.to_vec())),
            max: Some(gltf_json::Value::from(max.to_vec())),
            name: None,
            normalized: false,
            sparse: None,
        });
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(vertex_view),
            byte_offset: Some(USize64(size_of::<[f32; 3]>() as u64)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Vec2),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        // TEXCOORD_1 (lightmap UV)
        let lm_start = buffer.len() as u64;
        buffer.extend_from_slice(bytemuck::cast_slice::<[f32; 2], u8>(&lms));
        let lm_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - lm_start),
            byte_offset: Some(USize64(lm_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(lm_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Vec2),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        // _VBSP_BLEND (恒 0)
        let blends = vec![0.0f32; vertex_count as usize];
        let blend_start = buffer.len() as u64;
        buffer.extend_from_slice(bytemuck::cast_slice::<f32, u8>(&blends));
        let blend_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - blend_start),
            byte_offset: Some(USize64(blend_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });
        let blend_accessor = Index::new(gltf.accessors.len() as u32);
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(blend_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Scalar),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        // _VBSP_FACE
        let face_start = buffer.len() as u64;
        buffer.extend_from_slice(bytemuck::cast_slice::<f32, u8>(&face_ids));
        let face_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - face_start),
            byte_offset: Some(USize64(face_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });
        let face_accessor = Index::new(gltf.accessors.len() as u32);
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(face_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Scalar),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        let mut attributes = BTreeMap::new();
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::Positions),
            Index::new(accessor_start),
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::TexCoords(0)),
            Index::new(accessor_start + 1),
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::TexCoords(1)),
            Index::new(accessor_start + 2),
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::Extras(
                "VBSP_BLEND".into(),
            )),
            blend_accessor,
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::Extras(
                "VBSP_FACE".into(),
            )),
            face_accessor,
        );

        primitives.push(gltf_json::mesh::Primitive {
            attributes,
            extensions: Default::default(),
            extras: serde_json::value::RawValue::from_string(format!(
                r#"{{"faceIndex":{},"hasLightmap":{}}}"#,
                primary_face, has_lightmap
            ))
            .ok(),
            indices: None,
            material: material_index,
            mode: gltf_json::validation::Checked::Valid(gltf_json::mesh::Mode::Triangles),
            targets: None,
        });
    }

    if primitives.is_empty() {
        return None;
    }

    let mesh_index = gltf.meshes.len() as u32;
    gltf.meshes.push(gltf_json::Mesh {
        extensions: Default::default(),
        extras: Default::default(),
        name: Some("Overlays".to_string()),
        primitives,
        weights: None,
    });

    Some(Node {
        camera: None,
        children: None,
        extensions: Default::default(),
        extras: Default::default(),
        matrix: None,
        mesh: Some(Index::new(mesh_index)),
        name: Some("Overlays".to_string()),
        rotation: None,
        scale: None,
        translation: None,
        skin: None,
        weights: None,
    })
}

struct WorldFaceBounds {
    face_index: usize,
    min: [f32; 3],
    max: [f32; 3],
}

fn parse_vec3_str(s: &str) -> Option<[f32; 3]> {
    let mut it = s.split_whitespace();
    let x = it.next()?.parse::<f32>().ok()?;
    let y = it.next()?.parse::<f32>().ok()?;
    let z = it.next()?.parse::<f32>().ok()?;
    if x.is_finite() && y.is_finite() && z.is_finite() {
        Some([x, y, z])
    } else {
        None
    }
}

fn build_infodecal_geometry(
    bsp: &Bsp,
    origin: [f32; 3],
    width_hu: f32,
    height_hu: f32,
    world_faces: &[WorldFaceBounds],
    lightmap: Option<&LightmapExport>,
) -> Option<(Vec<BspVertexData>, Vec<[f32; 2]>, Vec<f32>, i32, bool)> {
    let hw = (width_hu * 0.5).max(1.0);
    let hh = (height_hu * 0.5).max(1.0);
    let search_r = hw.max(hh) + 24.0;
    const MAX_PLANE_DIST: f32 = 24.0;

    // 1. 找距离 origin 最近的可见世界面及其法线
    let mut best_dist = f32::MAX;
    let mut best_normal: Option<[f32; 3]> = None;
    let mut candidate_faces: Vec<usize> = Vec::new();

    for fb in world_faces {
        if origin[0] < fb.min[0] - search_r
            || origin[0] > fb.max[0] + search_r
            || origin[1] < fb.min[1] - search_r
            || origin[1] > fb.max[1] + search_r
            || origin[2] < fb.min[2] - search_r
            || origin[2] > fb.max[2] + search_r
        {
            continue;
        }
        let Some(face) = bsp.face(fb.face_index) else {
            continue;
        };
        let positions: Vec<[f32; 3]> = face.vertex_positions().map(Into::into).collect();
        let mut face_min_dist = f32::MAX;
        let mut face_best_n: Option<[f32; 3]> = None;
        for tri in 0..(positions.len() / 3) {
            let i0 = tri * 3;
            let p0 = positions[i0];
            let p1 = positions[i0 + 1];
            let p2 = positions[i0 + 2];
            let Some(tn) = normalize3(cross3(sub3(p1, p0), sub3(p2, p0))) else {
                continue;
            };
            let plane_dist = dot3(sub3(origin, p0), tn).abs();
            if plane_dist <= MAX_PLANE_DIST && plane_dist < face_min_dist {
                face_min_dist = plane_dist;
                face_best_n = Some(tn);
            }
        }
        if let Some(fnorm) = face_best_n {
            candidate_faces.push(fb.face_index);
            if face_min_dist < best_dist {
                best_dist = face_min_dist;
                best_normal = Some(fnorm);
            }
        }
    }

    let bn = best_normal?;
    // 2. 建立贴花正交基：U = 向右，V = 向下（glTF flipY=false 时 v=0 在图顶）
    let (bu, bv) = if bn[2].abs() < 0.99 {
        let up = [0.0f32, 0.0, 1.0];
        let right = normalize3(cross3(up, bn))?;
        let down = normalize3(cross3(bn, right))?;
        // 保证 down 指向 -Z 方向（图像正向直立）
        let down = if down[2] <= 0.0 { down } else { scale3(down, -1.0) };
        (right, down)
    } else {
        let right = [1.0f32, 0.0, 0.0];
        let down = if bn[2] > 0.0 {
            [0.0f32, -1.0, 0.0]
        } else {
            [0.0f32, 1.0, 0.0]
        };
        (right, down)
    };

    let corners: [[f32; 2]; 4] = [[-hw, -hh], [-hw, hh], [hw, hh], [hw, -hh]];
    let corner_uvs: [[f32; 2]; 4] = [[0.0, 0.0], [0.0, 1.0], [1.0, 1.0], [1.0, 0.0]];
    let area2 = (corners[1][0] - corners[0][0]) * (corners[2][1] - corners[0][1])
        - (corners[1][1] - corners[0][1]) * (corners[2][0] - corners[0][0])
        + (corners[2][0] - corners[0][0]) * (corners[3][1] - corners[0][1])
        - (corners[2][1] - corners[0][1]) * (corners[3][0] - corners[0][0]);
    let clip_sign = if area2 >= 0.0 { 1.0 } else { -1.0 };
    let bias = 0.55f32;

    let mut out_verts: Vec<BspVertexData> = Vec::new();
    let mut out_lms: Vec<[f32; 2]> = Vec::new();
    let mut out_faces: Vec<f32> = Vec::new();
    let mut primary_face: i32 = -1;
    let mut any_lightmap = false;

    for fi in candidate_faces {
        let Some(face) = bsp.face(fi) else { continue };
        let Some(tex) = face.texture() else { continue };
        let lm_region = lightmap.and_then(|exp| exp.atlas.regions.get(fi).copied().flatten());
        let positions: Vec<[f32; 3]> = face.vertex_positions().map(Into::into).collect();
        let lms: Vec<[f32; 2]> = match (lightmap, lm_region) {
            (Some(exp), Some(region)) => {
                let texinfo: &crate::vbsp::TextureInfo = &tex;
                let vbsp_face: &crate::vbsp::Face = &face;
                let mut grid = face.vertex_grid_uv();
                face.vertex_positions()
                    .map(|pos| match grid.next().flatten() {
                        Some((gu, gv)) => lightmap::lightmap_region_uv(&exp.atlas, region, gu, gv),
                        None => lightmap::lightmap_uv(&exp.atlas, region, vbsp_face, texinfo, pos),
                    })
                    .collect()
            }
            _ => vec![[0.0, 0.0]; positions.len()],
        };
        let face_has_lm = lm_region.is_some();

        for tri in 0..(positions.len() / 3) {
            let i0 = tri * 3;
            let p0 = positions[i0];
            let p1 = positions[i0 + 1];
            let p2 = positions[i0 + 2];
            let Some(tn) = normalize3(cross3(sub3(p1, p0), sub3(p2, p0))) else {
                continue;
            };
            if dot3(tn, bn) <= 0.7 {
                continue;
            }
            if dot3(sub3(origin, p0), tn).abs() > best_dist + 4.0 {
                continue;
            }
            let make_cv = |p: [f32; 3], lm: [f32; 2]| -> ClipVert {
                let d = sub3(p, origin);
                ClipVert {
                    pos: p,
                    uv2d: [dot3(d, bu), dot3(d, bv)],
                    lm,
                }
            };
            let mut poly = vec![
                make_cv(p0, lms[i0]),
                make_cv(p1, lms[i0 + 1]),
                make_cv(p2, lms[i0 + 2]),
            ];
            for e in 0..4 {
                poly = clip_poly_edge(&poly, corners[e], corners[(e + 1) % 4], clip_sign);
                if poly.len() < 3 {
                    break;
                }
            }
            if poly.len() < 3 {
                continue;
            }
            if primary_face < 0 {
                primary_face = fi as i32;
            }
            if face_has_lm {
                any_lightmap = true;
            }
            let push_cv = |cv: ClipVert,
                           out_verts: &mut Vec<BspVertexData>,
                           out_lms: &mut Vec<[f32; 2]>,
                           out_faces: &mut Vec<f32>| {
                let displaced = add3(cv.pos, scale3(tn, bias));
                let uv = map_2d_to_tex_uv(cv.uv2d, corners, corner_uvs);
                out_verts.push(BspVertexData {
                    position: map_coords(displaced),
                    uv,
                });
                out_lms.push(cv.lm);
                out_faces.push(fi as f32);
            };
            for k in 1..(poly.len() - 1) {
                push_cv(poly[0], &mut out_verts, &mut out_lms, &mut out_faces);
                push_cv(poly[k], &mut out_verts, &mut out_lms, &mut out_faces);
                push_cv(poly[k + 1], &mut out_verts, &mut out_lms, &mut out_faces);
            }
        }
    }

    if out_verts.len() < 3 {
        return None;
    }
    Some((out_verts, out_lms, out_faces, primary_face.max(0), any_lightmap))
}

/// 将 BSP 实体表中的 `infodecal` 投射到相邻世界面并导出为单个 `"Decals"` GLB 节点。
pub(super) fn push_bsp_infodecals_bsp(
    buffer: &mut Vec<u8>,
    gltf: &mut Root,
    index_cache: &mut GltfIndexCache,
    bsp: &Bsp,
    options: &ConvertOptions,
    missing_resources: &mut Vec<MissingResource>,
    texture_collector: Option<std::rc::Rc<std::cell::RefCell<crate::bsp_to_gltf_core::materials::TextureCollector>>>,
    lightmap: Option<&LightmapExport>,
) -> Option<Node> {
    let mut decals: Vec<([f32; 3], String)> = Vec::new();
    for raw in bsp.entities.iter() {
        let Ok(cn) = raw.prop("classname") else { continue };
        if !cn.eq_ignore_ascii_case("infodecal") {
            continue;
        }
        let Ok(origin_str) = raw.prop("origin") else { continue };
        let Ok(tex_str) = raw.prop("texture") else { continue };
        let Some(origin) = parse_vec3_str(origin_str) else { continue };
        let tex = tex_str.trim().replace('\\', "/");
        if !tex.is_empty() {
            decals.push((origin, tex));
        }
    }
    if decals.is_empty() {
        return None;
    }

    let world = bsp.models.first()?;
    let start_face = world.first_face.max(0) as usize;
    let end_face = (world.first_face + world.face_count).max(0) as usize;
    let mut world_faces: Vec<WorldFaceBounds> = Vec::new();
    for fi in start_face..end_face.min(bsp.faces.len()) {
        let Some(face) = bsp.face(fi) else { continue };
        if !face.is_visible() {
            continue;
        }
        let mut min = [f32::MAX; 3];
        let mut max = [f32::MIN; 3];
        let mut any = false;
        for pos in face.vertex_positions() {
            let p: [f32; 3] = pos.into();
            any = true;
            for a in 0..3 {
                if p[a] < min[a] { min[a] = p[a]; }
                if p[a] > max[a] { max[a] = p[a]; }
            }
        }
        if any {
            world_faces.push(WorldFaceBounds { face_index: fi, min, max });
        }
    }
    if world_faces.is_empty() {
        return None;
    }

    let mut primitives = Vec::new();
    for (origin, mat_name) in decals {
        let (w_hu, h_hu) = crate::bsp_to_gltf_core::materials::read_decal_size_bsp(bsp, &mat_name);
        let Some((mut verts, lms, face_ids, primary_face, has_lightmap)) =
            build_infodecal_geometry(bsp, origin, w_hu, h_hu, &world_faces, lightmap)
        else {
            continue;
        };
        let vertex_count = verts.len() as u64;
        if vertex_count < 3 {
            continue;
        }

        let material_index = if options.textures {
            Some(push_or_get_material_bsp(
                buffer,
                gltf,
                index_cache,
                bsp,
                &mat_name,
                options,
                missing_resources,
                texture_collector.clone(),
            ))
        } else {
            None
        };
        if let Some(tf) = material_index.and_then(|idx| index_cache.material_transform(idx)) {
            for v in &mut verts {
                v.uv = tf.apply(v.uv);
            }
        }

        let mut min = [f32::MAX; 3];
        let mut max = [f32::MIN; 3];
        for v in &verts {
            for a in 0..3 {
                if v.position[a] < min[a] { min[a] = v.position[a]; }
                if v.position[a] > max[a] { max[a] = v.position[a]; }
            }
        }

        let buffer_start = buffer.len() as u64;
        for v in &verts {
            buffer.extend_from_slice(&cast::<BspVertexData, [u8; size_of::<BspVertexData>()]>(*v));
        }
        let vertex_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - buffer_start),
            byte_offset: Some(USize64(buffer_start)),
            byte_stride: Some(gltf_json::buffer::Stride(size_of::<BspVertexData>())),
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });

        let accessor_start = gltf.accessors.len() as u32;
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(vertex_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Vec3),
            min: Some(gltf_json::Value::from(min.to_vec())),
            max: Some(gltf_json::Value::from(max.to_vec())),
            name: None,
            normalized: false,
            sparse: None,
        });
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(vertex_view),
            byte_offset: Some(USize64(size_of::<[f32; 3]>() as u64)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Vec2),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        let lm_start = buffer.len() as u64;
        buffer.extend_from_slice(bytemuck::cast_slice::<[f32; 2], u8>(&lms));
        let lm_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - lm_start),
            byte_offset: Some(USize64(lm_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(lm_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Vec2),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        let blends = vec![0.0f32; vertex_count as usize];
        let blend_start = buffer.len() as u64;
        buffer.extend_from_slice(bytemuck::cast_slice::<f32, u8>(&blends));
        let blend_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - blend_start),
            byte_offset: Some(USize64(blend_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });
        let blend_accessor = Index::new(gltf.accessors.len() as u32);
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(blend_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Scalar),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        let face_start = buffer.len() as u64;
        buffer.extend_from_slice(bytemuck::cast_slice::<f32, u8>(&face_ids));
        let face_view = Index::new(gltf.buffer_views.len() as u32);
        gltf.buffer_views.push(gltf_json::buffer::View {
            buffer: Index::new(0),
            byte_length: USize64(buffer.len() as u64 - face_start),
            byte_offset: Some(USize64(face_start)),
            byte_stride: None,
            extensions: Default::default(),
            extras: Default::default(),
            name: None,
            target: Some(gltf_json::validation::Checked::Valid(
                gltf_json::buffer::Target::ArrayBuffer,
            )),
        });
        let face_accessor = Index::new(gltf.accessors.len() as u32);
        gltf.accessors.push(gltf_json::Accessor {
            buffer_view: Some(face_view),
            byte_offset: Some(USize64(0)),
            count: USize64(vertex_count),
            component_type: gltf_json::validation::Checked::Valid(
                gltf_json::accessor::GenericComponentType(gltf_json::accessor::ComponentType::F32),
            ),
            extensions: Default::default(),
            extras: Default::default(),
            type_: gltf_json::validation::Checked::Valid(gltf_json::accessor::Type::Scalar),
            min: None,
            max: None,
            name: None,
            normalized: false,
            sparse: None,
        });

        let mut attributes = BTreeMap::new();
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::Positions),
            Index::new(accessor_start),
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::TexCoords(0)),
            Index::new(accessor_start + 1),
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::TexCoords(1)),
            Index::new(accessor_start + 2),
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::Extras(
                "VBSP_BLEND".into(),
            )),
            blend_accessor,
        );
        attributes.insert(
            gltf_json::validation::Checked::Valid(gltf_json::mesh::Semantic::Extras(
                "VBSP_FACE".into(),
            )),
            face_accessor,
        );

        primitives.push(gltf_json::mesh::Primitive {
            attributes,
            extensions: Default::default(),
            extras: serde_json::value::RawValue::from_string(format!(
                r#"{{"faceIndex":{},"hasLightmap":{}}}"#,
                primary_face, has_lightmap
            ))
            .ok(),
            indices: None,
            material: material_index,
            mode: gltf_json::validation::Checked::Valid(gltf_json::mesh::Mode::Triangles),
            targets: None,
        });
    }

    if primitives.is_empty() {
        return None;
    }

    let mesh_index = gltf.meshes.len() as u32;
    gltf.meshes.push(gltf_json::Mesh {
        extensions: Default::default(),
        extras: Default::default(),
        name: Some("Decals".to_string()),
        primitives,
        weights: None,
    });

    Some(Node {
        camera: None,
        children: None,
        extensions: Default::default(),
        extras: Default::default(),
        matrix: None,
        mesh: Some(Index::new(mesh_index)),
        name: Some("Decals".to_string()),
        rotation: None,
        scale: None,
        translation: None,
        skin: None,
        weights: None,
    })
}
