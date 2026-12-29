//! Generic Valve DMX binary PCF parser and GLB `asset.extras.vbsp_pcf_profiles` exporter.
//!
//! Scans `info_particle_system` entities for referenced `effect_name`s, parses embedded
//! `particles/*.pcf` (DMX binary encoding v2-v5) from the BSP pakfile, and exports compact
//! per-layer simulation parameters for runtime rendering.

use crate::bsp_to_gltf_core::Error;
use crate::coords::source_to_world_arr;
use crate::vbsp::Bsp;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

const MAX_CHILDREN_DEPTH: usize = 4;
const MAX_LAYERS_PER_EFFECT: usize = 8;
const MAX_CAPACITY: u32 = 256;

/// Fade-in end or fade-out start, in seconds or fractions of each particle's lifetime.
#[derive(Debug, Clone, Serialize)]
pub struct PcfFade {
    pub min: f32,
    pub max: f32,
    pub exponent: f32,
    pub proportional: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcfLayerExport {
    pub color_min: u32,
    pub color_max: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_fade: Option<(u32, f32, f32)>,
    pub size_min: f32,
    pub size_max: f32,
    pub radius_scales: Vec<[f32; 5]>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub eased_radius_curves: Vec<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fixed_trail_length: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotation_degrees: Option<[f32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lifetime_exponent: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alpha_range: Option<[f32; 2]>,
    pub material: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refract: Option<[f32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sprite_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_screen_size: Option<f32>,
    pub lock_to_control_point: bool,
    pub authored_pool: bool,
    pub life_min: f32,
    pub life_max: f32,
    pub rate: f32,
    pub burst: u32,
    pub capacity: u32,
    pub speed_min: f32,
    pub speed_max: f32,
    pub spread: f32,
    pub spread_min: f32,
    pub distance_bias: [f32; 3],
    pub delay: f32,
    pub duration: f32,
    pub gravity: [f32; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_velocity: Option<[[f32; 3]; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sprite: Option<SheetSprite>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_layer: Option<usize>,
    pub horizontal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_box: Option<[[f32; 3]; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_offset: Option<[f32; 3]>,
    pub gravity_y: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drag: Option<f32>,
    pub alpha: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alpha_decay: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alpha_rise: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fade_in_end: Option<PcfFade>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fade_out_start: Option<PcfFade>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PcfEffectExport {
    pub label: String,
    pub layers: Vec<PcfLayerExport>,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
enum DmxValue {
    Element(i32),
    Int(i32),
    Float(f32),
    Bool(bool),
    String(String),
    Binary(usize),
    Time(f32),
    Color([u8; 4]),
    Vec2([f32; 2]),
    Vec3([f32; 3]),
    Vec4([f32; 4]),
    QAngle([f32; 3]),
    Mat4,
    Array(Vec<DmxValue>),
}

impl DmxValue {
    fn as_f32(&self) -> Option<f32> {
        match self {
            DmxValue::Float(v) => Some(*v),
            DmxValue::Int(v) => Some(*v as f32),
            DmxValue::Time(v) => Some(*v),
            _ => None,
        }
    }

    fn as_i32(&self) -> Option<i32> {
        match self {
            DmxValue::Int(v) => Some(*v),
            DmxValue::Float(v) => Some(*v as i32),
            _ => None,
        }
    }

    fn as_color(&self) -> Option<[u8; 4]> {
        match self {
            DmxValue::Color(c) => Some(*c),
            _ => None,
        }
    }

    fn as_vec3(&self) -> Option<[f32; 3]> {
        match self {
            DmxValue::Vec3(v) => Some(*v),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            DmxValue::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_elem_array(&self) -> Option<Vec<i32>> {
        match self {
            DmxValue::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for it in items {
                    if let DmxValue::Element(id) = it {
                        if *id >= 0 {
                            out.push(*id);
                        }
                    }
                }
                Some(out)
            }
            _ => None,
        }
    }
}

struct DmxElement {
    type_name: String,
    name: String,
    attrs: HashMap<String, DmxValue>,
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8], pos: usize) -> Self {
        Self { data, pos }
    }

    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }

    fn read_i16(&mut self) -> Option<i16> {
        let slice = self.data.get(self.pos..self.pos + 2)?;
        self.pos += 2;
        Some(i16::from_le_bytes([slice[0], slice[1]]))
    }

    fn read_i32(&mut self) -> Option<i32> {
        let slice = self.data.get(self.pos..self.pos + 4)?;
        self.pos += 4;
        Some(i32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
    }

    fn read_f32(&mut self) -> Option<f32> {
        let slice = self.data.get(self.pos..self.pos + 4)?;
        self.pos += 4;
        let v = f32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]);
        Some(if v.is_finite() { v } else { 0.0 })
    }

    fn skip(&mut self, n: usize) -> Option<()> {
        let end = self.pos.checked_add(n)?;
        if end > self.data.len() {
            return None;
        }
        self.pos = end;
        Some(())
    }

    fn read_cstr(&mut self) -> Option<String> {
        let start = self.pos;
        let rel_end = self.data.get(start..)?.iter().position(|&b| b == 0)?;
        let s = String::from_utf8_lossy(&self.data[start..start + rel_end]).into_owned();
        self.pos = start + rel_end + 1;
        Some(s)
    }

    fn read_str_idx(&mut self, encoding_ver: u32, strings: &[String]) -> Option<usize> {
        let idx = if encoding_ver >= 4 {
            self.read_i32()? as i64
        } else {
            self.read_i16()? as i64
        };
        if idx < 0 || (idx as usize) >= strings.len() {
            return None;
        }
        Some(idx as usize)
    }

    fn read_val(&mut self, type_id: u8, encoding_ver: u32, strings: &[String]) -> Option<DmxValue> {
        match type_id {
            1 => Some(DmxValue::Element(self.read_i32()?)),
            2 => Some(DmxValue::Int(self.read_i32()?)),
            3 => Some(DmxValue::Float(self.read_f32()?)),
            4 => Some(DmxValue::Bool(self.read_u8()? != 0)),
            5 => {
                if encoding_ver >= 4 {
                    let idx = self.read_str_idx(encoding_ver, strings)?;
                    Some(DmxValue::String(strings[idx].clone()))
                } else {
                    Some(DmxValue::String(self.read_cstr()?))
                }
            }
            6 => {
                let len = self.read_i32()?;
                if len < 0 {
                    return None;
                }
                self.skip(len as usize)?;
                Some(DmxValue::Binary(len as usize))
            }
            7 => Some(DmxValue::Time(self.read_i32()? as f32 / 10000.0)),
            8 => {
                let slice = self.data.get(self.pos..self.pos + 4)?;
                self.pos += 4;
                Some(DmxValue::Color([slice[0], slice[1], slice[2], slice[3]]))
            }
            9 => Some(DmxValue::Vec2([self.read_f32()?, self.read_f32()?])),
            10 => Some(DmxValue::Vec3([
                self.read_f32()?,
                self.read_f32()?,
                self.read_f32()?,
            ])),
            11 | 12 => {
                let v = [
                    self.read_f32()?,
                    self.read_f32()?,
                    self.read_f32()?,
                    self.read_f32()?,
                ];
                Some(DmxValue::Vec4(v))
            }
            13 => Some(DmxValue::QAngle([
                self.read_f32()?,
                self.read_f32()?,
                self.read_f32()?,
            ])),
            14 => {
                self.skip(64)?;
                Some(DmxValue::Mat4)
            }
            _ => None,
        }
    }
}

fn parse_dmx_header_version(header: &str) -> Option<u32> {
    let lower = header.to_ascii_lowercase();
    if !lower.contains("encoding binary") {
        return None;
    }
    let marker = "encoding binary ";
    let start = lower.find(marker)? + marker.len();
    let ver_str: String = lower[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let ver = ver_str.parse::<u32>().ok()?;
    if (2..=5).contains(&ver) {
        Some(ver)
    } else {
        None
    }
}

fn parse_dmx_binary(bytes: &[u8]) -> Option<Vec<DmxElement>> {
    let header_end = bytes.iter().position(|&b| b == 0)?;
    let header = std::str::from_utf8(&bytes[..header_end]).ok()?;
    let encoding_ver = parse_dmx_header_version(header)?;
    let mut c = Cursor::new(bytes, header_end + 1);

    let str_count = if encoding_ver >= 4 {
        c.read_i32()?
    } else {
        c.read_i16()? as i32
    };
    if str_count < 0 || str_count > 100_000 {
        return None;
    }
    let mut strings = Vec::with_capacity(str_count as usize);
    for _ in 0..str_count {
        strings.push(c.read_cstr()?);
    }

    let elem_count = c.read_i32()?;
    if elem_count < 0 || elem_count > 100_000 {
        return None;
    }
    let mut elems = Vec::with_capacity(elem_count as usize);
    for _ in 0..elem_count {
        let type_idx = c.read_str_idx(encoding_ver, &strings)?;
        let name = if encoding_ver >= 4 {
            let name_idx = c.read_str_idx(encoding_ver, &strings)?;
            strings[name_idx].clone()
        } else {
            c.read_cstr()?
        };
        c.skip(16)?; // GUID
        elems.push(DmxElement {
            type_name: strings[type_idx].clone(),
            name,
            attrs: HashMap::new(),
        });
    }

    for elem in &mut elems {
        let attr_count = c.read_i32()?;
        if attr_count < 0 || attr_count > 10_000 {
            return None;
        }
        for _ in 0..attr_count {
            let name_idx = c.read_str_idx(encoding_ver, &strings)?;
            let attr_name = strings[name_idx].to_ascii_lowercase();
            let raw_type = c.read_u8()?;
            let val = if raw_type >= 15 && raw_type <= 28 {
                let len = c.read_i32()?;
                if len < 0 || len > 100_000 {
                    return None;
                }
                let mut arr = Vec::with_capacity(len as usize);
                let item_type = raw_type - 14;
                for _ in 0..len {
                    arr.push(c.read_val(item_type, encoding_ver, &strings)?);
                }
                DmxValue::Array(arr)
            } else {
                c.read_val(raw_type, encoding_ver, &strings)?
            };
            elem.attrs.insert(attr_name, val);
        }
    }

    Some(elems)
}

fn rgb_u32(c: [u8; 4]) -> u32 {
    ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32)
}

fn collect_referenced_effects(ent_raw: &str) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    for block in ent_raw.split('}') {
        let Some(start) = block.find('{') else { continue };
        let body = &block[start + 1..];
        let mut is_particle = false;
        let mut effect_name: Option<String> = None;
        for line in body.split(['\n', '\r']) {
            let mut quotes = line.split('"');
            let _ = quotes.next();
            let Some(k) = quotes.next() else { continue };
            let _ = quotes.next();
            let Some(v) = quotes.next() else { continue };
            if k.eq_ignore_ascii_case("classname") && v.eq_ignore_ascii_case("info_particle_system") {
                is_particle = true;
            } else if k.eq_ignore_ascii_case("effect_name") {
                let trimmed = v.trim();
                if !trimmed.is_empty() {
                    effect_name = Some(trimmed.to_ascii_lowercase());
                }
            }
        }
        if is_particle {
            if let Some(name) = effect_name {
                set.insert(name);
            }
        }
    }
    set
}

impl DmxElement {
    fn number(&self, key: &str, default: f32) -> f32 {
        self.attrs.get(key).and_then(DmxValue::as_f32).filter(|v| v.is_finite()).unwrap_or(default)
    }

    fn alpha_fade(&self, direction: &str, random: bool) -> PcfFade {
        if !random {
            let time = self.number(&format!("proportional fade {direction} time"), 0.25);
            return PcfFade { min: time, max: time, exponent: 1., proportional: true };
        }
        let key = format!("fade {direction} time");
        let proportional = match self.attrs.get("proportional 0/1") {
            Some(DmxValue::Bool(b)) => *b,
            Some(v) => v.as_f32() != Some(0.),
            None => true,
        };
        PcfFade {
            min: self.number(&format!("{key} min"), 0.25),
            max: self.number(&format!("{key} max"), 0.25),
            exponent: self.number(&format!("{key} exponent"), 1.).max(0.),
            proportional,
        }
    }
}

fn extract_layer_from_system(elems: &[DmxElement], sys_idx: usize) -> Option<PcfLayerExport> {
    let sys = elems.get(sys_idx)?;
    let base_color = sys
        .attrs
        .get("color")
        .and_then(|v| v.as_color())
        .unwrap_or([255, 255, 255, 255]);
    let base_radius = sys
        .attrs
        .get("radius")
        .and_then(|v| v.as_f32())
        .unwrap_or(5.0)
        .max(0.25);
    let authored_capacity = sys
        .attrs
        .get("max_particles")
        .and_then(DmxValue::as_i32);
    let max_particles = authored_capacity.unwrap_or(MAX_CAPACITY as i32)
        .clamp(1, 4096) as u32;

    let mut lock_to_control_point = false;
    let mut alpha_decay = None;
    let mut color_fade = None;
    let mut color_min = rgb_u32(base_color);
    let mut color_max = color_min;
    let mut alpha = (base_color[3] as f32 / 255.0).clamp(0.0, 1.0);
    let mut radius_min = base_radius;
    let mut radius_max = base_radius;
    let mut radius_scales = Vec::new();
    let mut eased_radius_curves = Vec::new();
    let mut rotation_degrees = None;
    let mut lifetime_exponent = None;
    let mut alpha_range = None;
    let mut life_min = 1.0f32;
    let mut life_max = 2.0f32;
    let mut rate = 0.0f32;
    let mut burst = 0u32;
    let mut speed_min = 0.0f32;
    let mut speed_max = 0.0f32;
    let mut has_speed = false;
    let mut local_velocity = None;
    let mut gravity = [0.; 3];
    let mut delay = 0.;
    let mut duration = 0.;
    let mut spread_min = 0.;
    let mut distance_bias = [1.; 3];
    let mut spread = 0.0f32;
    let fixed_trail_length = sys.attrs.get("renderers").and_then(DmxValue::as_elem_array)
        .unwrap_or_default().iter().find_map(|&id| {
            let renderer = elems.get(id as usize)?;
            let name = renderer.attrs.get("functionname").and_then(DmxValue::as_str)
                .unwrap_or(&renderer.name);
            if !name.eq_ignore_ascii_case("render_sprite_trail") { return None; }
            let min = renderer.attrs.get("min length")?.as_f32()?;
            let max = renderer.attrs.get("max length")?.as_f32()?;
            (min > 0. && min == max).then_some(min)
        });
    let horizontal = sys.attrs.get("renderers").and_then(DmxValue::as_elem_array)
        .unwrap_or_default().iter().any(|&id| elems.get(id as usize)
            .and_then(|r| r.attrs.get("orientation_type")).and_then(DmxValue::as_i32) == Some(2));
    let mut spawn_box = None;
    let mut spawn_offset: Option<[f32; 3]> = None;
    let mut gravity_y = 0.0f32;
    let mut has_primary_gravity = false;
    let mut drag: Option<f32> = None;
    let mut alpha_rise = None;
    let mut fade_in_end = None;
    let mut fade_out_start = None;

    if let Some(emitters) = sys.attrs.get("emitters").and_then(|v| v.as_elem_array()) {
        for eid in emitters {
            let Some(op) = elems.get(eid as usize) else { continue };
            let fn_name = op
                .attrs
                .get("functionname")
                .and_then(|v| v.as_str())
                .unwrap_or(op.name.as_str())
                .to_ascii_lowercase();
            delay = op.attrs.get("start_time").and_then(DmxValue::as_f32).unwrap_or(0.).max(0.);
            if fn_name.contains("instantaneously") {
                if let Some(n) = op.attrs.get("num_to_emit").and_then(|v| v.as_i32()) {
                    if n > 0 {
                        burst = burst.saturating_add(n as u32).min(max_particles);
                    }
                }
            } else if fn_name.contains("continuously") {
                // PCF 可省略默认发射率；显式零仍表示不发射。
                rate += op.attrs.get("emission_rate").and_then(DmxValue::as_f32).unwrap_or(100.).max(0.);
                duration = op.attrs.get("emission_duration").and_then(DmxValue::as_f32).unwrap_or(0.).max(0.);
            }
        }
    }

    if let Some(inits) = sys.attrs.get("initializers").and_then(|v| v.as_elem_array()) {
        for eid in inits {
            let Some(op) = elems.get(eid as usize) else { continue };
            let fn_name = op
                .attrs
                .get("functionname")
                .and_then(|v| v.as_str())
                .unwrap_or(op.name.as_str())
                .to_ascii_lowercase();
            let lo = op.attrs.get("speed_in_local_coordinate_system_min").and_then(DmxValue::as_vec3);
            let hi = op.attrs.get("speed_in_local_coordinate_system_max").and_then(DmxValue::as_vec3);
            if lo.is_some() || hi.is_some() {
                local_velocity = Some([lo.unwrap_or_default(), hi.unwrap_or_default()].map(source_to_world_arr));
            }
            if fn_name.contains("color random") {
                let c1 = op.attrs.get("color1").and_then(|v| v.as_color());
                let c2 = op.attrs.get("color2").and_then(|v| v.as_color());
                if let Some(a) = c1 {
                    color_min = rgb_u32(a);
                    color_max = rgb_u32(c2.unwrap_or(a));
                } else if let Some(b) = c2 {
                    color_min = rgb_u32(b);
                    color_max = rgb_u32(b);
                }
            } else if fn_name.contains("alpha random") {
                let a1 = op.attrs.get("alpha_min").and_then(|v| v.as_f32()).unwrap_or(255.0);
                let a2 = op.attrs.get("alpha_max").and_then(|v| v.as_f32()).unwrap_or(a1);
                let range = [a1, a2].map(|a| (a / 255.).clamp(0., 1.));
                alpha = range[0];
                alpha_range = (range[0] != range[1]).then_some(range);
            } else if fn_name == "rotation random" {
                let lo = op.attrs.get("rotation_offset_min").and_then(DmxValue::as_f32).unwrap_or(0.);
                let hi = op.attrs.get("rotation_offset_max").and_then(DmxValue::as_f32).unwrap_or(360.);
                rotation_degrees = Some([lo, hi]);
            } else if fn_name.contains("radius random") {
                // 初始化器覆盖系统的初始半径，缺省分量不能回读系统半径。
                let r1 = op.attrs.get("radius_min").and_then(|v| v.as_f32()).unwrap_or(1.0);
                let r2 = op.attrs.get("radius_max").and_then(|v| v.as_f32()).unwrap_or(r1);
                radius_min = r1.min(r2).max(0.0);
                radius_max = r1.max(r2).max(radius_min);
            } else if fn_name.contains("lifetime random") {
                let l1 = op.attrs.get("lifetime_min").and_then(|v| v.as_f32()).unwrap_or(1.0);
                let l2 = op.attrs.get("lifetime_max").and_then(|v| v.as_f32()).unwrap_or(l1);
                lifetime_exponent = op.attrs.get("lifetime_random_exponent").and_then(DmxValue::as_f32)
                    .filter(|v| *v > 0.);
                life_min = l1.min(l2).max(0.08);
                life_max = l1.max(l2).max(life_min);
            } else if fn_name.contains("velocity random") {
                let s1 = op.attrs.get("random_speed_min").and_then(|v| v.as_f32()).unwrap_or(0.0);
                let s2 = op.attrs.get("random_speed_max").and_then(|v| v.as_f32()).unwrap_or(0.0);
                let mag_rand = s1.abs().max(s2.abs());
                let max_spd = mag_rand;
                if max_spd > 0.0 {
                    speed_min = s1.abs().min(s2.abs());
                    speed_max = max_spd;
                    has_speed = true;
                }
            } else if fn_name.contains("position within sphere random") {
                spread_min = op.attrs.get("distance_min").and_then(DmxValue::as_f32).unwrap_or(0.).max(0.);
                spread = op.attrs.get("distance_max").and_then(DmxValue::as_f32).unwrap_or(0.).max(spread_min);
                if let Some(bias) = op.attrs.get("distance_bias").and_then(DmxValue::as_vec3) {
                    distance_bias = source_to_world_arr(bias);
                }
                if !has_speed {
                    let s1 = op.attrs.get("speed_min").and_then(|v| v.as_f32()).unwrap_or(0.0);
                    let s2 = op.attrs.get("speed_max").and_then(|v| v.as_f32()).unwrap_or(0.0);
                    let max_spd = s1.abs().max(s2.abs());
                    if max_spd > 0.0 {
                        speed_min = s1.abs().min(s2.abs());
                        speed_max = max_spd;
                        has_speed = true;
                    }
                }
            } else if fn_name.contains("position within box random") {
                let lo = op.attrs.get("min").and_then(DmxValue::as_vec3).unwrap_or([0.; 3]);
                let hi = op.attrs.get("max").and_then(DmxValue::as_vec3).unwrap_or(lo);
                spawn_box = Some([source_to_world_arr(lo), source_to_world_arr(hi)]);
            } else if fn_name.contains("position modify offset random") {
                let omin = op.attrs.get("offset min").and_then(|v| v.as_vec3()).unwrap_or([0.0, 0.0, 0.0]);
                let omax = op.attrs.get("offset max").and_then(|v| v.as_vec3()).unwrap_or(omin);
                let mid = [
                    (omin[0] + omax[0]) * 0.5,
                    (omin[1] + omax[1]) * 0.5,
                    (omin[2] + omax[2]) * 0.5,
                ];
                if mid[0].abs() > 0.01 || mid[1].abs() > 0.01 || mid[2].abs() > 0.01 {
                    spawn_offset = Some(source_to_world_arr(mid));
                }
            }
        }
    }

    if let Some(ops) = sys.attrs.get("operators").and_then(|v| v.as_elem_array()) {
        for eid in ops {
            let Some(op) = elems.get(eid as usize) else { continue };
            let fn_name = op
                .attrs
                .get("functionname")
                .and_then(|v| v.as_str())
                .unwrap_or(op.name.as_str())
                .to_ascii_lowercase();
            if fn_name == "movement lock to control point" {
                lock_to_control_point = op.attrs.get("control point number")
                    .and_then(DmxValue::as_i32).unwrap_or(0) == 0;
            } else if fn_name.contains("movement basic") {
                let start_fade_in = op
                    .attrs
                    .get("operator start fadein")
                    .and_then(|v| v.as_f32())
                    .unwrap_or(0.0);
                if let Some(g) = op.attrs.get("gravity").and_then(|v| v.as_vec3()) {
                    let gy = g[2];
                    if start_fade_in <= 0.01 {
                        if !has_primary_gravity || gy.abs() > gravity_y.abs() {
                            gravity = source_to_world_arr(g);
                            gravity_y = gy;
                            has_primary_gravity = true;
                        }
                    } else if !has_primary_gravity && gy.abs() > gravity_y.abs() {
                        gravity_y = gy;
                    }
                }
                if let Some(d) = op.attrs.get("drag").and_then(|v| v.as_f32()) {
                    if d > 0.0 && drag.is_none() {
                        drag = Some(d.min(10.0));
                    }
                }
            } else if fn_name.contains("radius scale") {
                let rs = op.attrs.get("radius_start_scale").and_then(|v| v.as_f32()).unwrap_or(1.0);
                let re = op.attrs.get("radius_end_scale").and_then(DmxValue::as_f32).unwrap_or(1.0);
                let start = op.attrs.get("start_time").and_then(DmxValue::as_f32).unwrap_or(0.0);
                let end = op.attrs.get("end_time").and_then(DmxValue::as_f32).unwrap_or(1.0);
                let bias = op.attrs.get("scale_bias").and_then(DmxValue::as_f32).unwrap_or(0.5);
                if matches!(op.attrs.get("ease_in_and_out"), Some(DmxValue::Bool(true) | DmxValue::Int(1))) {
                    eased_radius_curves.push(radius_scales.len());
                }
                radius_scales.push([start, end, rs, re, bias]);
            } else if fn_name == "alpha fade and decay" {
                alpha_rise = Some([
                    op.number("start_fade_in_time", 0.),
                    op.number("end_fade_in_time", 0.5),
                    op.number("start_alpha", 1.).clamp(0., 1.),
                ]);
                alpha_decay = Some([
                    op.number("start_fade_out_time", 0.5),
                    op.number("end_fade_out_time", 1.),
                    op.number("end_alpha", 0.).clamp(0., 1.),
                ]);
            } else if fn_name == "color fade" {
                if let Some(color) = op.attrs.get("color_fade").and_then(DmxValue::as_color) {
                    let start = op.attrs.get("fade_start_time").and_then(DmxValue::as_f32).unwrap_or(0.);
                    let end = op.attrs.get("fade_end_time").and_then(DmxValue::as_f32).unwrap_or(1.);
                    color_fade = Some((rgb_u32(color), start, end));
                }
            } else if matches!(fn_name.as_str(), "alpha fade in random" | "alpha fade in simple" | "alpha fade in") {
                fade_in_end = Some(op.alpha_fade("in", fn_name.ends_with("random")));
            } else if matches!(fn_name.as_str(), "alpha fade out random" | "alpha fade out simple" | "alpha fade out") {
                fade_out_start = Some(op.alpha_fade("out", fn_name.ends_with("random")));
            }
        }
    }

    if rate <= 0.0 && burst == 0 {
        return None;
    }

    let size_min = radius_min * 2.0;
    let size_max = radius_max * 2.0;
    // 省略容量时按最长共存时间预留实例，不让连续发射器被固定的缺省值限速。
    let overlap = if duration > 0.0 { duration.min(life_max) } else { life_max };
    let capacity = burst.saturating_add((rate * overlap).ceil() as u32).clamp(1, max_particles);

    Some(PcfLayerExport {
        color_min,
        color_max,
        color_fade,
        size_min,
        size_max,
        radius_scales,
        eased_radius_curves,
        fixed_trail_length,
        rotation_degrees,
        lifetime_exponent,
        alpha_range,
        sprite_image: None,
        min_screen_size: None,
        lock_to_control_point,
        authored_pool: authored_capacity.is_some_and(|n| n > 0 && n <= max_particles as i32),
        refract: None,
        material: sys.attrs.get("material").and_then(DmxValue::as_str)
            .unwrap_or_default().replace('\\', "/").to_ascii_lowercase(),
        life_min,
        life_max,
        rate,
        burst,
        capacity,
        speed_min,
        speed_max,
        spread,
        spread_min, distance_bias, local_velocity, delay, duration, gravity, sprite: None,
        parent_layer: None, horizontal, spawn_box, spawn_offset,
        gravity_y,
        drag,
        alpha,
        alpha_decay,
        alpha_rise,
        fade_in_end,
        fade_out_start,
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct SheetSprite {
    width: u32,
    height: u32,
    rgba: String,
}

fn single_sprite(data: &[u8]) -> Option<SheetSprite> {
    let vtf = crate::texture_utils::from_bytes(data).ok()?;
    let width = vtf.highres_image.width as u32;
    let height = vtf.highres_image.height as u32;
    if width == 0 || height == 0 || width.saturating_mul(height) > 65536 { return None; }
    let img = vtf.highres_image.decode(0).ok()?.to_rgba8();
    Some(SheetSprite { width, height, rgba: crate::color_correction::base64_encode(img.as_raw()) })
}

// 无 sheet 的单帧贴图直接使用；图集必须按资源 0x10 的 UV 裁出静态序列。
fn sheet_sprite(bsp: &Bsp, sys: &DmxElement, layer: &mut PcfLayerExport) -> Option<SheetSprite> {
    let path = sys.attrs.get("material")?.as_str()?.replace('\\', "/").to_ascii_lowercase();
    let vmt = bsp.pack.get(&format!("materials/{path}")).ok()??;
    let text = std::str::from_utf8(&vmt).ok()?.to_ascii_lowercase();
    let mut params = text.lines().map(|l| l.split("//").next().unwrap_or_default())
        .flat_map(|l| l.split(|c: char| c.is_whitespace() || c == '"')).filter(|s| !s.is_empty());
    if params.any(|key| key == "$minsize") {
        layer.min_screen_size = params.next().and_then(|v| v.parse::<f32>().ok())
            .filter(|v| *v > 0.0 && *v <= 1.0);
    }
    let mut tokens = text.lines().map(|l| l.split("//").next().unwrap_or_default())
        .flat_map(|l| l.split(|c: char| c.is_whitespace() || matches!(c, '"' | '{' | '}'))).filter(|s| !s.is_empty());
    let shader = tokens.next()?;
    tokens.find(|s| *s == "$basetexture")?;
    let texture = tokens.next()?.replace('\\', "/");
    let data = bsp.pack.get(&format!("materials/{texture}.vtf")).ok()??;
    let word = |i: usize| Some(u32::from_le_bytes(data.get(i..i+4)?.try_into().ok()?));
    if data.get(..4)? != b"VTF\0" || word(4)? != 7 { return None; }
    let resources = if word(8)? >= 3 {
        let count = word(68)?;
        if count > 64 { return None; }
        data.get(80..80 + 8 * count as usize)?
    } else { &[] };
    let Some(sheet) = resources.chunks_exact(8).find(|r| r[..4] == [16,0,0,0]) else {
        if data.get(24..26)? != [1, 0] || !matches!(shader, "sprite" | "spritecard") { return None; }
        return single_sprite(&data);
    };
    let sequence = sys.attrs.get("sequence_number").and_then(DmxValue::as_i32).unwrap_or(0);
    let start = u32::from_le_bytes(sheet[4..].try_into().ok()?) as usize;
    let end = start.checked_add(4)?.checked_add(word(start)? as usize)?;
    if end > data.len() || word(start+4)? != 1 { return None; }
    let mut pos = start+12;
    for _ in 0..word(start+8)?.min(4096) {
        let frames = word(pos+8)? as usize;
        if frames == 0 || frames > 4096 || pos + 16 + frames*68 > end { return None; }
        if word(pos)? == sequence as u32 && frames == 1 {
            let uv = |i: usize| Some(f32::from_bits(word(pos+20+i*4)?));
            let vtf = crate::texture_utils::from_bytes(&data).ok()?;
            let w = vtf.highres_image.width as u32;
            let h = vtf.highres_image.height as u32;
            if w > 4096 || h > 4096 { return None; }
            let x = (uv(0)? * w as f32).round() as u32;
            let y = (uv(1)? * h as f32).round() as u32;
            let width = ((uv(2)? * w as f32).round() as u32).min(w).checked_sub(x)?;
            let height = ((uv(3)? * h as f32).round() as u32).min(h).checked_sub(y)?;
            if width == 0 || height == 0 || width * height > 65536 { return None; }
            let img = vtf.highres_image.decode(0).ok()?.crop_imm(x,y,width,height).to_rgba8();
            return Some(SheetSprite { width, height, rgba: crate::color_correction::base64_encode(img.as_raw()) });
        }
        pos += 16 + frames*68;
    }
    None
}

fn collect_system_layers(
    elems: &[DmxElement],
    sys_idx: usize,
    depth: usize,
    delay: f32,
    bsp: &Bsp,
    visited: &mut HashSet<usize>,
    out: &mut Vec<PcfLayerExport>,
) {
    if depth > MAX_CHILDREN_DEPTH || out.len() >= MAX_LAYERS_PER_EFFECT || !visited.insert(sys_idx) {
        return;
    }
    let parent = out.len();
    if let Some(mut layer) = extract_layer_from_system(elems, sys_idx) {
        layer.delay += delay;
        layer.sprite = sheet_sprite(bsp, &elems[sys_idx], &mut layer);
        out.push(layer);
    }
    let Some(sys) = elems.get(sys_idx) else { return };
    let drives_children = parent < out.len() && sys.attrs.get("operators")
        .and_then(DmxValue::as_elem_array).unwrap_or_default().iter().any(|&id| {
            let Some(op) = elems.get(id as usize) else { return false };
            op.attrs.get("functionname").and_then(DmxValue::as_str).unwrap_or(&op.name)
                .eq_ignore_ascii_case("Set child control points from particle positions")
        });
    if let Some(children) = sys.attrs.get("children").and_then(|v| v.as_elem_array()) {
        for cid in children {
            let Some(child_wrapper) = elems.get(cid as usize) else { continue };
            if let Some(DmxValue::Element(target)) = child_wrapper.attrs.get("child") {
                if *target >= 0 {
                    let child_delay = child_wrapper.attrs.get("delay").and_then(DmxValue::as_f32).unwrap_or(0.);
                    let first = out.len();
                    collect_system_layers(elems, *target as usize, depth + 1, delay + child_delay.max(0.), bsp, visited, out);
                    if drives_children {
                        if let Some(child) = out.get_mut(first) {
                            child.parent_layer = Some(parent);
                        }
                    }
                }
            }
        }
    }
}

pub fn collect_map_pcf_profiles(bsp: &Bsp) -> BTreeMap<String, PcfEffectExport> {
    let mut out = BTreeMap::new();
    let referenced = collect_referenced_effects(bsp.entities.raw());
    if referenced.is_empty() {
        return out;
    }
    let zip = bsp.pack.clone().into_zip();
    let pcf_names: Vec<String> = {
        let Ok(guard) = zip.lock() else {
            return out;
        };
        let mut list: Vec<String> = guard
            .file_names()
            .filter(|name| name.to_ascii_lowercase().ends_with(".pcf"))
            .map(|s| s.to_string())
            .collect();
        list.sort();
        list
    };

    for pcf_name in pcf_names {
        let Ok(Some(bytes)) = bsp.pack.get(&pcf_name) else {
            continue;
        };
        let Some(elems) = parse_dmx_binary(&bytes) else {
            continue;
        };
        for (idx, elem) in elems.iter().enumerate() {
            if elem.type_name != "DmeParticleSystemDefinition" {
                continue;
            }
            let key = elem.name.trim().to_ascii_lowercase();
            if !referenced.contains(&key) || out.contains_key(&key) {
                continue;
            }
            let mut visited = HashSet::new();
            let mut layers = Vec::new();
            collect_system_layers(&elems, idx, 0, 0., bsp, &mut visited, &mut layers);
            if !layers.is_empty() {
                out.insert(
                    key,
                    PcfEffectExport {
                        label: format!("pcf:{}", elem.name),
                        layers,
                    },
                );
            }
        }
        if out.len() >= referenced.len() {
            break;
        }
    }
    out
}

impl PcfLayerExport {
    pub fn texture_binding(&self, bsp: &Bsp, vmts: &HashMap<String, String>) -> Option<(String, Option<[f32; 2]>)> {
        if self.sprite.is_some() || self.material.is_empty() {
            return None;
        }
        let stem = self.material.trim_start_matches("materials/").trim_end_matches(".vmt");
        let packed = bsp.pack.get(&format!("materials/{stem}.vmt")).ok().flatten();
        let text = packed.as_deref().and_then(|v| std::str::from_utf8(v).ok())
            .or_else(|| vmts.get(stem).map(String::as_str));
        if let Some(vmt) = text {
            let shader = vmt.lines().map(str::trim).find(|s| !s.is_empty() && !s.starts_with("//"))?;
            if shader.split(['{', ' ', '\t']).next()?.trim_matches('"').eq_ignore_ascii_case("refract") {
                let (params, normal) = crate::bsp_to_gltf_core::materials::parse_refract_params(vmt);
                let path = normal?.replace('\\', "/").to_ascii_lowercase();
                let key = path.trim_start_matches("materials/").trim_end_matches(".vtf");
                return Some((format!("materials/{key}"), Some([params.refract_amount, params.blur_amount])));
            }
        }
        if self.material.contains("refract") { return None; }
        Some((format!("materials/{stem}"), None))
    }
}

pub fn profiles_with_textures(bsp: &Bsp, options: &crate::bsp_to_gltf_core::ConvertOptions) -> BTreeMap<String, PcfEffectExport> {
    let fallback = &options.missing_fallback;
    let mut profiles = collect_map_pcf_profiles(bsp);
    for layer in profiles.values_mut().flat_map(|p| p.layers.iter_mut()) {
        let Some((key, refract)) = layer.texture_binding(bsp, &options.vmt_fallback) else { continue };
        layer.refract = refract;
        if refract.is_some() {
            if let Ok(Some(data)) = bsp.pack.get(&format!("{key}.vtf")) {
                if let Some(sprite) = single_sprite(&data) {
                    layer.sprite = Some(sprite);
                    continue;
                }
            }
        }
        let Some(mut code) = fallback.get(&key) else { continue };
        for _ in 0..4 {
            let Some(next) = code.strip_prefix("#ref ").and_then(|k| fallback.get(k)) else { break };
            code = next;
        }
        if code.starts_with("#img v1 ") {
            layer.sprite_image = Some(code.clone());
        }
    }
    profiles
}

pub fn inject_pcf_profiles_json(
    json: &str,
    profiles: &BTreeMap<String, PcfEffectExport>,
) -> Result<String, Error> {
    if profiles.is_empty() {
        return Ok(json.to_string());
    }
    let mut value: serde_json::Value = serde_json::from_str(json)
        .map_err(|e| Error::Other(format!("pcf_profiles 契约注入：GLB JSON 解析失败: {e}")))?;
    let Some(root) = value.as_object_mut() else {
        return Ok(json.to_string());
    };
    let asset = root
        .entry("asset")
        .or_insert_with(|| serde_json::json!({ "version": "2.0" }));
    let Some(asset_obj) = asset.as_object_mut() else {
        return Ok(json.to_string());
    };
    let extras = asset_obj
        .entry("extras")
        .or_insert_with(|| serde_json::json!({}));
    let Some(extras_obj) = extras.as_object_mut() else {
        return Ok(json.to_string());
    };
    let encoded = serde_json::to_value(profiles)
        .map_err(|e| Error::Other(format!("pcf_profiles 契约注入：序列化失败: {e}")))?;
    extras_obj.insert("vbsp_pcf_profiles".to_string(), encoded);
    serde_json::to_string(&value)
        .map_err(|e| Error::Other(format!("pcf_profiles 契约注入：GLB JSON 序列化失败: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omitted_fade_parameters_are_distinct_from_zero_and_seconds() {
        let mut op = DmxElement { type_name: String::new(), name: String::new(), attrs: HashMap::new() };
        let default = op.alpha_fade("out", true);
        assert_eq!((default.min, default.max, default.exponent, default.proportional), (0.25, 0.25, 1., true));
        op.attrs.insert("fade out time min".into(), DmxValue::Float(0.));
        op.attrs.insert("fade out time max".into(), DmxValue::Float(0.8));
        op.attrs.insert("fade out time exponent".into(), DmxValue::Float(2.));
        op.attrs.insert("proportional 0/1".into(), DmxValue::Bool(false));
        let fade = op.alpha_fade("out", true);
        assert_eq!((fade.min, fade.max, fade.exponent, fade.proportional), (0., 0.8, 2., false));
    }

    fn push_cstr(buf: &mut Vec<u8>, s: &str) {
        buf.extend_from_slice(s.as_bytes());
        buf.push(0);
    }

    #[test]
    fn parses_minimal_dmx_v2_particle_system() {
        let mut buf = Vec::new();
        push_cstr(&mut buf, "<!-- dmx encoding binary 2 format pcf 1 -->");
        let strings = [
            "DmeParticleSystemDefinition",
            "DmeParticleOperator",
            "emitters",
            "initializers",
            "operators",
            "functionName",
            "num_to_emit",
            "color1",
            "color2",
            "gravity",
            "max_particles",
        ];
        buf.extend_from_slice(&(strings.len() as i16).to_le_bytes());
        for s in strings {
            push_cstr(&mut buf, s);
        }
        buf.extend_from_slice(&4i32.to_le_bytes()); // 4 elements

        // elem 0: system
        buf.extend_from_slice(&0i16.to_le_bytes());
        push_cstr(&mut buf, "test_burst");
        buf.extend_from_slice(&[0u8; 16]);
        // elem 1: emitter
        buf.extend_from_slice(&1i16.to_le_bytes());
        push_cstr(&mut buf, "emit_instantaneously");
        buf.extend_from_slice(&[0u8; 16]);
        // elem 2: color init
        buf.extend_from_slice(&1i16.to_le_bytes());
        push_cstr(&mut buf, "Color Random");
        buf.extend_from_slice(&[0u8; 16]);
        // elem 3: movement basic
        buf.extend_from_slice(&1i16.to_le_bytes());
        push_cstr(&mut buf, "Movement Basic");
        buf.extend_from_slice(&[0u8; 16]);

        // elem 0 attrs: max_particles=125, emitters=[1], initializers=[2], operators=[3]
        buf.extend_from_slice(&4i32.to_le_bytes());
        buf.extend_from_slice(&10i16.to_le_bytes()); buf.push(2); buf.extend_from_slice(&125i32.to_le_bytes());
        buf.extend_from_slice(&2i16.to_le_bytes()); buf.push(15); buf.extend_from_slice(&1i32.to_le_bytes()); buf.extend_from_slice(&1i32.to_le_bytes());
        buf.extend_from_slice(&3i16.to_le_bytes()); buf.push(15); buf.extend_from_slice(&1i32.to_le_bytes()); buf.extend_from_slice(&2i32.to_le_bytes());
        buf.extend_from_slice(&4i16.to_le_bytes()); buf.push(15); buf.extend_from_slice(&1i32.to_le_bytes()); buf.extend_from_slice(&3i32.to_le_bytes());

        // elem 1 attrs: functionName, num_to_emit=125
        buf.extend_from_slice(&2i32.to_le_bytes());
        buf.extend_from_slice(&5i16.to_le_bytes()); buf.push(5); push_cstr(&mut buf, "emit_instantaneously");
        buf.extend_from_slice(&6i16.to_le_bytes()); buf.push(2); buf.extend_from_slice(&125i32.to_le_bytes());

        // elem 2 attrs: functionName, color1, color2
        buf.extend_from_slice(&3i32.to_le_bytes());
        buf.extend_from_slice(&5i16.to_le_bytes()); buf.push(5); push_cstr(&mut buf, "Color Random");
        buf.extend_from_slice(&7i16.to_le_bytes()); buf.push(8); buf.extend_from_slice(&[58, 0, 0, 255]);
        buf.extend_from_slice(&8i16.to_le_bytes()); buf.push(8); buf.extend_from_slice(&[164, 84, 84, 255]);

        // elem 3 attrs: functionName, gravity=[0,0,-800]
        buf.extend_from_slice(&2i32.to_le_bytes());
        buf.extend_from_slice(&5i16.to_le_bytes()); buf.push(5); push_cstr(&mut buf, "Movement Basic");
        buf.extend_from_slice(&9i16.to_le_bytes()); buf.push(10);
        buf.extend_from_slice(&0.0f32.to_le_bytes());
        buf.extend_from_slice(&0.0f32.to_le_bytes());
        buf.extend_from_slice(&(-800.0f32).to_le_bytes());

        let elems = parse_dmx_binary(&buf).expect("should parse DMX binary v2");
        let layer = extract_layer_from_system(&elems, 0).expect("should extract layer");
        assert_eq!(layer.burst, 125);
        assert_eq!(layer.color_min, 0x3a0000);
        assert_eq!(layer.color_max, 0xa45454);
        assert_eq!(layer.gravity_y, -800.0);
    }
}
