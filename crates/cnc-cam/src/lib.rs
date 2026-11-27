use cnc_core::{ClampZone, MachineProfile, Stock, Tool};
use cnc_relief::Heightfield;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MoveKind {
    Rapid,
    Plunge,
    Cut,
    Retract,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ToolpathMove {
    pub kind: MoveKind,
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub feed_mm_min: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Toolpath {
    pub id: String,
    pub name: String,
    pub operation: String,
    pub tool: Tool,
    pub rpm: u32,
    pub moves: Vec<ToolpathMove>,
    pub estimated_seconds: f64,
    pub cutting_distance_mm: f64,
    pub rapid_distance_mm: f64,
    pub rest_savings_pct: f64,
    pub bounds_min: [f64; 3],
    pub bounds_max: [f64; 3],
}

impl Toolpath {
    pub fn compute_stats(&mut self, rapid_rate_mm_min: f64) {
        let mut cut_dist = 0.0;
        let mut rapid_dist = 0.0;
        let mut time_sec = 0.0;
        let mut min_pt = [f64::INFINITY; 3];
        let mut max_pt = [f64::NEG_INFINITY; 3];

        let mut prev: Option<[f64; 3]> = None;
        for m in &self.moves {
            min_pt[0] = min_pt[0].min(m.x);
            min_pt[1] = min_pt[1].min(m.y);
            min_pt[2] = min_pt[2].min(m.z);
            max_pt[0] = max_pt[0].max(m.x);
            max_pt[1] = max_pt[1].max(m.y);
            max_pt[2] = max_pt[2].max(m.z);

            if let Some(p) = prev {
                let d = ((m.x - p[0]).powi(2) + (m.y - p[1]).powi(2) + (m.z - p[2]).powi(2)).sqrt();
                match m.kind {
                    MoveKind::Rapid | MoveKind::Retract => {
                        rapid_dist += d;
                        time_sec += (d / rapid_rate_mm_min.max(100.0)) * 60.0;
                    }
                    MoveKind::Plunge | MoveKind::Cut => {
                        cut_dist += d;
                        time_sec += (d / m.feed_mm_min.max(10.0)) * 60.0;
                    }
                }
            }
            prev = Some([m.x, m.y, m.z]);
        }

        if min_pt[0].is_infinite() {
            min_pt = [0.0; 3];
            max_pt = [0.0; 3];
        }

        self.cutting_distance_mm = (cut_dist * 10.0).round() / 10.0;
        self.rapid_distance_mm = (rapid_dist * 10.0).round() / 10.0;
        self.estimated_seconds = (time_sec * 10.0).round() / 10.0;
        self.bounds_min = min_pt;
        self.bounds_max = max_pt;
    }
}

/// Discrete radial kernel offset `(dx_cells, dy_cells, cutter_height_mm)` for morphological drop-cutter.
struct ToolKernel {
    offsets: Vec<(isize, isize, f32)>,
}

impl ToolKernel {
    fn build(tool: &Tool, dx_mm: f64, dy_mm: f64) -> Self {
        let r_max = tool.diameter_mm * 0.5;
        let rx = (r_max / dx_mm).ceil() as isize;
        let ry = (r_max / dy_mm).ceil() as isize;
        let mut offsets = Vec::new();
        for oy in -ry..=ry {
            for ox in -rx..=rx {
                let dist = ((ox as f64 * dx_mm).powi(2) + (oy as f64 * dy_mm).powi(2)).sqrt();
                if let Some(k_h) = tool.profile_height_at_radius(dist) {
                    offsets.push((ox, oy, k_h as f32));
                }
            }
        }
        if offsets.is_empty() {
            offsets.push((0, 0, 0.0));
        }
        Self { offsets }
    }

    /// Conservative pixel-footprint kernel for drop-cutter collision avoidance:
    /// models each heightfield sample as spanning up to one grid cell `(dx, dy)` so steep walls
    /// between adjacent grid samples are never clipped by grid-quantization gaps!
    fn build_conservative(tool: &Tool, dx_mm: f64, dy_mm: f64) -> Self {
        let r_max = tool.diameter_mm * 0.5;
        let rx = ((r_max + dx_mm) / dx_mm).ceil() as isize;
        let ry = ((r_max + dy_mm) / dy_mm).ceil() as isize;
        let mut offsets = Vec::new();
        for oy in -ry..=ry {
            for ox in -rx..=rx {
                let cx = ((ox.unsigned_abs() as f64) * dx_mm - dx_mm).max(0.0);
                let cy = ((oy.unsigned_abs() as f64) * dy_mm - dy_mm).max(0.0);
                let min_dist = (cx * cx + cy * cy).sqrt();
                if let Some(k_h) = tool.profile_height_at_radius(min_dist) {
                    offsets.push((ox, oy, k_h as f32));
                }
            }
        }
        if offsets.is_empty() {
            offsets.push((0, 0, 0.0));
        }
        Self { offsets }
    }
}

/// Computes the collision-free tool-center heightfield H_CL(x, y) via Minkowski morphological dilation:
///   H_CL(x, y) = max_{(ox, oy) in Tool} ( Z_relief(x + ox, y + oy) - K(ox, oy) ) + allowance_mm
/// Uses conservative pixel-footprint radius so steep vertical walls between grid samples are not clipped.
pub fn compute_drop_cutter_surface(
    relief_z_mm: &Heightfield,
    tool: &Tool,
    allowance_mm: f64,
) -> Heightfield {
    let w = relief_z_mm.width;
    let h = relief_z_mm.height;
    let dx_mm = relief_z_mm.size_x_mm / (w.saturating_sub(1).max(1)) as f64;
    let dy_mm = relief_z_mm.size_y_mm / (h.saturating_sub(1).max(1)) as f64;
    let kernel = ToolKernel::build_conservative(tool, dx_mm, dy_mm);
    let allow = allowance_mm as f32;

    let mut out = vec![0.0f32; w * h];
    out.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let mut max_z = f32::NEG_INFINITY;
            for &(ox, oy, kh) in &kernel.offsets {
                let sx = (x as isize + ox).clamp(0, w as isize - 1) as usize;
                let sy = (y as isize + oy).clamp(0, h as isize - 1) as usize;
                let candidate = relief_z_mm.data[sy * w + sx] - kh;
                if candidate > max_z {
                    max_z = candidate;
                }
            }
            row[x] = (max_z + allow).min(0.0);
        }
    });

    Heightfield {
        width: w,
        height: h,
        size_x_mm: relief_z_mm.size_x_mm,
        size_y_mm: relief_z_mm.size_y_mm,
        data: out,
    }
}

/// Computes the physical stock surface left behind after machining `cl_surface` with `tool`
/// via morphological erosion:
///   Z_left(x, y) = min_{(ox, oy) in Tool} ( H_CL(x - ox, y - oy) + K(ox, oy) )
/// Used both for **Automatic Rest Machining** and **Material Removal Simulation**!
pub fn simulate_swept_surface(cl_surface: &Heightfield, tool: &Tool) -> Heightfield {
    let w = cl_surface.width;
    let h = cl_surface.height;
    let dx_mm = cl_surface.size_x_mm / (w.saturating_sub(1).max(1)) as f64;
    let dy_mm = cl_surface.size_y_mm / (h.saturating_sub(1).max(1)) as f64;
    let kernel = ToolKernel::build(tool, dx_mm, dy_mm);

    let mut out = vec![0.0f32; w * h];
    out.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let mut min_z = 0.0f32; // starts at top of stock Z = 0
            for &(ox, oy, kh) in &kernel.offsets {
                let sx = (x as isize - ox).clamp(0, w as isize - 1) as usize;
                let sy = (y as isize - oy).clamp(0, h as isize - 1) as usize;
                let candidate = cl_surface.data[sy * w + sx] + kh;
                if candidate < min_z {
                    min_z = candidate;
                }
            }
            row[x] = min_z;
        }
    });

    Heightfield {
        width: w,
        height: h,
        size_x_mm: cl_surface.size_x_mm,
        size_y_mm: cl_surface.size_y_mm,
        data: out,
    }
}

/// Computes the physical stock surface left behind by actually executing a list of toolpath moves
/// with `tool` (stamping the 3D cutter profile along every cutting/plunge segment).
/// Used for realistic **Automatic Rest Machining** so finishing evaluates the real Z-level roughing moves
/// (including stair-steps and margin gaps), never an idealized continuous drop-cutter surface!
pub fn simulate_toolpath_swept_surface(
    template: &Heightfield,
    moves: &[ToolpathMove],
    tool: &Tool,
) -> Heightfield {
    let w = template.width;
    let h = template.height;
    let dx_mm = template.size_x_mm / (w.saturating_sub(1).max(1)) as f64;
    let dy_mm = template.size_y_mm / (h.saturating_sub(1).max(1)) as f64;
    let kernel = ToolKernel::build(tool, dx_mm, dy_mm);
    let mut out = vec![0.0f32; w * h];
    let step_mm = dx_mm.min(dy_mm).max(0.1) * 0.75;

    let stamp = |x: f64, y: f64, z: f64, buf: &mut [f32]| {
        if z >= 0.0 {
            return;
        }
        let gx = ((x / template.size_x_mm.max(1e-6)) * (w.saturating_sub(1)) as f64).round() as isize;
        let gy = ((y / template.size_y_mm.max(1e-6)) * (h.saturating_sub(1)) as f64).round() as isize;
        let zf = z as f32;
        for &(ox, oy, kh) in &kernel.offsets {
            let sx = gx + ox;
            let sy = gy + oy;
            if sx >= 0 && sx < w as isize && sy >= 0 && sy < h as isize {
                let idx = sy as usize * w + sx as usize;
                let cand = zf + kh;
                if cand < buf[idx] {
                    buf[idx] = cand;
                }
            }
        }
    };

    for pair in moves.windows(2) {
        let a = pair[0];
        let b = pair[1];
        if !matches!(b.kind, MoveKind::Cut | MoveKind::Plunge) {
            continue;
        }
        let dist = ((b.x - a.x).powi(2) + (b.y - a.y).powi(2) + (b.z - a.z).powi(2)).sqrt();
        let steps = (dist / step_mm).ceil().max(1.0) as usize;
        for s in 0..=steps {
            let t = s as f64 / steps as f64;
            stamp(
                a.x + (b.x - a.x) * t,
                a.y + (b.y - a.y) * t,
                a.z + (b.z - a.z) * t,
                &mut out,
            );
        }
    }

    Heightfield {
        width: w,
        height: h,
        size_x_mm: template.size_x_mm,
        size_y_mm: template.size_y_mm,
        data: out,
    }
}

/// Conservative wall-safe heightfield sampling: returns the maximum of the 4 enclosing grid cells
/// so steep relief walls are never undercut by bilinear interpolation between grid samples.
fn sample_cl_conservative(cl: &Heightfield, x_mm: f64, y_mm: f64) -> f64 {
    let u = (x_mm / cl.size_x_mm.max(1e-6)).clamp(0.0, 1.0) * (cl.width.saturating_sub(1)) as f64;
    let v = (y_mm / cl.size_y_mm.max(1e-6)).clamp(0.0, 1.0) * (cl.height.saturating_sub(1)) as f64;
    let x0 = (u.floor() as usize).min(cl.width.saturating_sub(1));
    let y0 = (v.floor() as usize).min(cl.height.saturating_sub(1));
    let x1 = (x0 + 1).min(cl.width.saturating_sub(1));
    let y1 = (y0 + 1).min(cl.height.saturating_sub(1));
    let a = cl.data[y0 * cl.width + x0];
    let b = cl.data[y0 * cl.width + x1];
    let c = cl.data[y1 * cl.width + x0];
    let d = cl.data[y1 * cl.width + x1];
    a.max(b).max(c).max(d) as f64
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoughingParams {
    pub tool: Tool,
    pub rpm: u32,
    pub feed_mm_min: f64,
    pub plunge_mm_min: f64,
    pub stepdown_mm: f64,
    pub stepover_pct: f64,
    pub allowance_mm: f64,
}

/// Evaluates the maximum conservative drop-cutter Z along the horizontal segment `(x0, y) -> (x1, y)`
/// so no linear roughing move can ever cut diagonally through a wall corner between samples.
fn max_cl_along_x_segment(cl: &Heightfield, x0: f64, x1: f64, y: f64) -> f64 {
    let dx_grid = cl.size_x_mm / (cl.width.saturating_sub(1).max(1)) as f64;
    let step = (dx_grid * 0.5).clamp(0.1, 0.5);
    let dist = (x1 - x0).abs();
    let n = (dist / step).ceil().max(1.0) as usize;
    let mut hi = f64::NEG_INFINITY;
    for s in 0..=n {
        let t = s as f64 / n as f64;
        let rx = x0 + (x1 - x0) * t;
        hi = hi.max(sample_cl_conservative(cl, rx, y));
    }
    hi
}

/// Generates a Z-level 3D Roughing toolpath leaving `allowance_mm` skin for finishing.
/// Returns `(Toolpath, simulated_post_roughing_surface)` so finishing can run **Automatic Rest Machining**!
pub fn generate_roughing_pass(
    relief_z_mm: &Heightfield,
    stock: &Stock,
    params: &RoughingParams,
) -> (Toolpath, Heightfield) {
    let cl = compute_drop_cutter_surface(relief_z_mm, &params.tool, params.allowance_mm);
    let min_z = cl
        .data
        .iter()
        .copied()
        .fold(0.0f32, f32::min) as f64;

    let dx_grid = cl.size_x_mm / (cl.width.saturating_sub(1).max(1)) as f64;
    let stepdown = params.stepdown_mm.max(0.5);
    let stepover_mm = (params.tool.diameter_mm * (params.stepover_pct / 100.0)).max(0.5);
    let sample_step_mm = (params.tool.diameter_mm * 0.25).min(dx_grid).clamp(0.25, 1.5);

    let mut moves = Vec::new();
    let levels = ((-min_z) / stepdown).ceil().max(1.0) as usize;
    let margin = params.tool.diameter_mm * 0.5;
    let x_start = margin.min(relief_z_mm.size_x_mm * 0.5);
    let x_end = (relief_z_mm.size_x_mm - margin).max(x_start);
    let y_start = margin.min(relief_z_mm.size_y_mm * 0.5);
    let y_end = (relief_z_mm.size_y_mm - margin).max(y_start);

    for lvl in 1..=levels {
        let z_level = (-(lvl as f64) * stepdown).max(min_z);
        let mut y = y_start;
        let mut row_idx = 0usize;

        while y <= y_end + 1e-6 {
            let reverse = row_idx % 2 == 1;
            let mut in_cut = false;
            let mut prev_x = if reverse { x_end } else { x_start };
            let mut prev_z = stock.safe_z_mm;
            let n_steps = (((x_end - x_start) / sample_step_mm).ceil() as usize).max(1);

            for i in 0..=n_steps {
                let frac = i as f64 / n_steps as f64;
                let x = if reverse {
                    x_end - frac * (x_end - x_start)
                } else {
                    x_start + frac * (x_end - x_start)
                };
                let surf_z = sample_cl_conservative(&cl, x, y);

                // Only cut regions where target surface is below the previous Z level
                let prev_level = -((lvl - 1) as f64) * stepdown;
                if surf_z < prev_level - 0.05 {
                    let target_z = surf_z.max(z_level);
                    if !in_cut {
                        // Find the longest strictly wall-clear ramp span [x, clear_end_x] where cl(rx, y) <= target_z everywhere!
                        let ramp_dir = if reverse { -1.0 } else { 1.0 };
                        let max_ramp_dist = ((prev_level - target_z).abs() / 15.0_f64.to_radians().tan()).clamp(2.5, 10.0);
                        let probe_step = (dx_grid * 0.25).clamp(0.05, 0.25);
                        let probe_n = (max_ramp_dist / probe_step).ceil().max(1.0) as usize;
                        let mut clear_end_x = x;
                        for ps in 1..=probe_n {
                            let d = (ps as f64 * probe_step).min(max_ramp_dist);
                            let rx = x + ramp_dir * d;
                            if rx < x_start || rx > x_end {
                                break;
                            }
                            if sample_cl_conservative(&cl, rx, y) <= target_z + 1e-5 {
                                clear_end_x = rx;
                            } else {
                                break;
                            }
                        }

                        moves.push(ToolpathMove {
                            kind: MoveKind::Rapid,
                            x,
                            y,
                            z: stock.safe_z_mm,
                            feed_mm_min: params.feed_mm_min,
                        });
                        moves.push(ToolpathMove {
                            kind: MoveKind::Rapid,
                            x,
                            y,
                            z: prev_level + 1.0,
                            feed_mm_min: params.feed_mm_min,
                        });
                        if (clear_end_x - x).abs() >= 0.25 {
                            // Continuous ramp along strictly clear interval [x, clear_end_x]: z >= target_z >= cl everywhere!
                            moves.push(ToolpathMove {
                                kind: MoveKind::Plunge,
                                x: clear_end_x,
                                y,
                                z: target_z,
                                feed_mm_min: params.plunge_mm_min,
                            });
                            moves.push(ToolpathMove {
                                kind: MoveKind::Cut,
                                x,
                                y,
                                z: target_z,
                                feed_mm_min: params.feed_mm_min,
                            });
                        } else {
                            // Narrow slot: safe vertical plunge directly at x (zero horizontal wall contact)
                            moves.push(ToolpathMove {
                                kind: MoveKind::Plunge,
                                x,
                                y,
                                z: target_z,
                                feed_mm_min: params.plunge_mm_min,
                            });
                        }
                        in_cut = true;
                        prev_x = x;
                        prev_z = target_z;
                    } else {
                        // Guarantee no diagonal cut clips a wall corner between prev_x and x!
                        let seg_clear_z = max_cl_along_x_segment(&cl, prev_x, x, y).max(prev_z).max(target_z);
                        if seg_clear_z > prev_z + 1e-4 {
                            moves.push(ToolpathMove {
                                kind: MoveKind::Cut,
                                x: prev_x,
                                y,
                                z: seg_clear_z,
                                feed_mm_min: params.feed_mm_min,
                            });
                        }
                        if (x - prev_x).abs() > 1e-6 || (seg_clear_z - target_z).abs() <= 1e-4 {
                            moves.push(ToolpathMove {
                                kind: MoveKind::Cut,
                                x,
                                y,
                                z: seg_clear_z,
                                feed_mm_min: params.feed_mm_min,
                            });
                        }
                        if target_z < seg_clear_z - 1e-4 {
                            moves.push(ToolpathMove {
                                kind: MoveKind::Plunge,
                                x,
                                y,
                                z: target_z,
                                feed_mm_min: params.plunge_mm_min,
                            });
                        }
                        prev_x = x;
                        prev_z = target_z;
                    }
                } else if in_cut {
                    // Retract STRAIGHT UP at the last cut X before any horizontal rapid!
                    moves.push(ToolpathMove {
                        kind: MoveKind::Retract,
                        x: prev_x,
                        y,
                        z: stock.safe_z_mm,
                        feed_mm_min: params.feed_mm_min,
                    });
                    in_cut = false;
                }
            }

            if in_cut {
                moves.push(ToolpathMove {
                    kind: MoveKind::Retract,
                    x: prev_x,
                    y,
                    z: stock.safe_z_mm,
                    feed_mm_min: params.feed_mm_min,
                });
            }

            y += stepover_mm;
            row_idx += 1;
        }
    }

    let mut tp = Toolpath {
        id: "op-roughing".into(),
        name: format!("3D Roughing ({})", params.tool.name),
        operation: "3d_roughing".into(),
        tool: params.tool.clone(),
        rpm: params.rpm,
        moves,
        estimated_seconds: 0.0,
        cutting_distance_mm: 0.0,
        rapid_distance_mm: 0.0,
        rest_savings_pct: 0.0,
        bounds_min: [0.0; 3],
        bounds_max: [0.0; 3],
    };
    tp.compute_stats(4000.0);

    let left_surface = simulate_toolpath_swept_surface(relief_z_mm, &tp.moves, &params.tool);
    (tp, left_surface)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FinishingParams {
    pub tool: Tool,
    pub rpm: u32,
    pub feed_mm_min: f64,
    pub plunge_mm_min: f64,
    pub stepover_pct: f64,
    /// Raster angle in degrees (0 = along X wood grain, 90 = along Y, 45 = diagonal)
    pub raster_angle_deg: f64,
    /// When true and a roughing swept surface is provided, skips already-finished areas!
    pub enable_rest_machining: bool,
    pub rest_threshold_mm: f64,
}

/// Generates a high-detail 3D Relief Finishing pass with optional **Automatic Rest Machining**.
pub fn generate_finishing_pass(
    relief_z_mm: &Heightfield,
    stock: &Stock,
    params: &FinishingParams,
    previous_surface: Option<&Heightfield>,
) -> (Toolpath, Heightfield) {
    let cl = compute_drop_cutter_surface(relief_z_mm, &params.tool, 0.0);
    let tip_d = params.tool.effective_tip_diameter_mm();
    let stepover_mm = (tip_d * (params.stepover_pct / 100.0)).max(0.15);
    let sample_step_mm = (tip_d * 0.4).clamp(0.2, 1.5);

    let sx = relief_z_mm.size_x_mm;
    let sy = relief_z_mm.size_y_mm;
    let cx = sx * 0.5;
    let cy = sy * 0.5;
    let angle = params.raster_angle_deg.to_radians();
    let cos_a = angle.cos();
    let sin_a = angle.sin();
    let diag = (sx * sx + sy * sy).sqrt();
    let half_span = diag * 0.5;

    let mut moves = Vec::new();
    let mut total_samples = 0usize;
    let mut skipped_samples = 0usize;

    let mut v = -half_span;
    let mut line_idx = 0usize;
    let rest_thresh = params.rest_threshold_mm.max(0.05);

    while v <= half_span {
        let reverse = line_idx % 2 == 1;
        let n_steps = ((diag / sample_step_mm).ceil() as usize).max(2);
        let mut in_cut = false;
        let mut last_pt = (0.0, 0.0);

        for i in 0..=n_steps {
            let frac = i as f64 / n_steps as f64;
            let u = if reverse {
                half_span - frac * diag
            } else {
                -half_span + frac * diag
            };

            let x = cx + u * cos_a - v * sin_a;
            let y = cy + u * sin_a + v * cos_a;
            let inside = x >= 0.0 && x <= sx && y >= 0.0 && y <= sy;

            if !inside {
                if in_cut {
                    moves.push(ToolpathMove {
                        kind: MoveKind::Retract,
                        x: last_pt.0,
                        y: last_pt.1,
                        z: stock.safe_z_mm,
                        feed_mm_min: params.feed_mm_min,
                    });
                    in_cut = false;
                }
                continue;
            }

            total_samples += 1;
            // `cl` is already built with a 1-cell conservative kernel; smooth bilinear sampling avoids grid-column banding.
            let z = cl.sample_mm(x, y) as f64;

            // Automatic Rest Machining check: did roughing actually clear within `rest_thresh` of the target relief?
            let needs_cut = if params.enable_rest_machining {
                if let Some(prev) = previous_surface {
                    let prev_z = prev.sample_mm(x, y) as f64;
                    let target_z = relief_z_mm.sample_mm(x, y) as f64;
                    (prev_z - target_z) > rest_thresh
                } else {
                    true
                }
            } else {
                true
            };

            if !needs_cut {
                skipped_samples += 1;
                if in_cut {
                    moves.push(ToolpathMove {
                        kind: MoveKind::Retract,
                        x: last_pt.0,
                        y: last_pt.1,
                        z: stock.safe_z_mm,
                        feed_mm_min: params.feed_mm_min,
                    });
                    in_cut = false;
                }
                continue;
            }

            if !in_cut {
                moves.push(ToolpathMove {
                    kind: MoveKind::Rapid,
                    x,
                    y,
                    z: stock.safe_z_mm,
                    feed_mm_min: params.feed_mm_min,
                });
                moves.push(ToolpathMove {
                    kind: MoveKind::Plunge,
                    x,
                    y,
                    z,
                    feed_mm_min: params.plunge_mm_min,
                });
                in_cut = true;
            } else {
                moves.push(ToolpathMove {
                    kind: MoveKind::Cut,
                    x,
                    y,
                    z,
                    feed_mm_min: params.feed_mm_min,
                });
            }
            last_pt = (x, y);
        }

        if in_cut {
            moves.push(ToolpathMove {
                kind: MoveKind::Retract,
                x: last_pt.0,
                y: last_pt.1,
                z: stock.safe_z_mm,
                feed_mm_min: params.feed_mm_min,
            });
        }

        v += stepover_mm;
        line_idx += 1;
    }

    let rest_savings_pct = if total_samples > 0 {
        ((skipped_samples as f64 / total_samples as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let mut tp = Toolpath {
        id: "op-finishing".into(),
        name: format!("3D Relief Finishing ({})", params.tool.name),
        operation: if params.enable_rest_machining {
            "3d_rest_finishing".into()
        } else {
            "3d_finishing".into()
        },
        tool: params.tool.clone(),
        rpm: params.rpm,
        moves,
        estimated_seconds: 0.0,
        cutting_distance_mm: 0.0,
        rapid_distance_mm: 0.0,
        rest_savings_pct,
        bounds_min: [0.0; 3],
        bounds_max: [0.0; 3],
    };
    tp.compute_stats(4000.0);

    let final_surface = simulate_swept_surface(&cl, &params.tool);
    (tp, final_surface)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SafetyCheckItem {
    pub code: String,
    pub severity: String, // "pass" | "warn" | "fail"
    pub title: String,
    pub detail: String,
}

/// Automated Pre-Flight Safety Gate: verifies travel bounds, clamp keep-outs, flute length, and Z-zero consistency.
pub fn run_preflight_audit(
    toolpaths: &[Toolpath],
    stock: &Stock,
    machine: &MachineProfile,
    clamps: &[ClampZone],
) -> Vec<SafetyCheckItem> {
    let mut checks = Vec::new();

    // 1. Machine envelope bounds check
    let mut max_x = stock.width_mm;
    let mut max_y = stock.height_mm;
    let mut min_z = 0.0f64;
    for tp in toolpaths {
        max_x = max_x.max(tp.bounds_max[0]);
        max_y = max_y.max(tp.bounds_max[1]);
        min_z = min_z.min(tp.bounds_min[2]);
    }
    if max_x > machine.travel_x_mm || max_y > machine.travel_y_mm || (-min_z + stock.safe_z_mm) > machine.travel_z_mm {
        checks.push(SafetyCheckItem {
            code: "BOUNDS_EXCEEDED".into(),
            severity: "fail".into(),
            title: "Machine Travel Exceeded".into(),
            detail: format!(
                "Job requires {:.1}×{:.1}mm (Z depth {:.1}mm), exceeding {} travel ({:.0}×{:.0}×{:.0}mm).",
                max_x, max_y, -min_z, machine.name, machine.travel_x_mm, machine.travel_y_mm, machine.travel_z_mm
            ),
        });
    } else {
        checks.push(SafetyCheckItem {
            code: "BOUNDS_OK".into(),
            severity: "pass".into(),
            title: "Work Envelope Verified".into(),
            detail: format!(
                "Fits safely inside {} ({:.0}×{:.0}×{:.0}mm).",
                machine.name, machine.travel_x_mm, machine.travel_y_mm, machine.travel_z_mm
            ),
        });
    }

    // 2. Clamp / Fixture Keep-Out Collision Check — full 3D segment-vs-AABB intersection (catches rapids passing THROUGH clamps!)
    let mut clamp_hits = Vec::new();
    for tp in toolpaths {
        let r = tp.tool.diameter_mm * 0.5;
        for pair in tp.moves.windows(2) {
            let a = pair[0];
            let b = pair[1];
            for c in clamps {
                if segment_intersects_aabb(
                    [a.x, a.y, a.z],
                    [b.x, b.y, b.z],
                    [c.x_min_mm - r, c.y_min_mm - r, -stock.thickness_mm - 50.0],
                    [c.x_max_mm + r, c.y_max_mm + r, c.height_above_stock_mm],
                ) {
                    clamp_hits.push(format!("{} passes through clamp '{}' (Z={:.2}..{:.2}mm)", tp.name, c.name, a.z, b.z));
                    break;
                }
            }
            if !clamp_hits.is_empty() {
                break;
            }
        }
    }
    if !clamp_hits.is_empty() {
        checks.push(SafetyCheckItem {
            code: "CLAMP_COLLISION".into(),
            severity: "fail".into(),
            title: "Clamp Keep-Out Collision Detected!".into(),
            detail: clamp_hits.join("; "),
        });
    } else {
        checks.push(SafetyCheckItem {
            code: "CLAMPS_CLEAR".into(),
            severity: "pass".into(),
            title: "Fixture & Clamp Clearance OK".into(),
            detail: format!("Checked against {} clamp keep-out zone(s); zero collisions.", clamps.len()),
        });
    }

    // 3. Flute length vs Max Cut Depth
    let mut flute_issues = Vec::new();
    for tp in toolpaths {
        let depth = -tp.bounds_min[2];
        if depth > tp.tool.flute_length_mm {
            flute_issues.push(format!(
                "{} cuts {:.1}mm deep, exceeding flute length ({:.1}mm)",
                tp.tool.name, depth, tp.tool.flute_length_mm
            ));
        }
    }
    if !flute_issues.is_empty() {
        checks.push(SafetyCheckItem {
            code: "FLUTE_DEPTH".into(),
            severity: "warn".into(),
            title: "Cut Depth Exceeds Flute Length".into(),
            detail: flute_issues.join("; "),
        });
    } else {
        checks.push(SafetyCheckItem {
            code: "FLUTE_OK".into(),
            severity: "pass".into(),
            title: "Tool Flute & Reach Verified".into(),
            detail: format!("Deepest cut ({:.1}mm) is within cutting flute length.", -min_z),
        });
    }

    // 4. Stock Bottom Breakthrough Warning
    if -min_z > stock.thickness_mm + 0.5 {
        checks.push(SafetyCheckItem {
            code: "SPOILBOARD_DEEP".into(),
            severity: "warn".into(),
            title: "Cut Extends Into Spoilboard".into(),
            detail: format!(
                "Max cut depth ({:.1}mm) exceeds stock thickness ({:.1}mm).",
                -min_z, stock.thickness_mm
            ),
        });
    } else {
        checks.push(SafetyCheckItem {
            code: "STOCK_THICKNESS_OK".into(),
            severity: "pass".into(),
            title: "Stock Thickness Margin OK".into(),
            detail: format!(
                "{:.1}mm base material remaining below deepest relief point.",
                (stock.thickness_mm + min_z).max(0.0)
            ),
        });
    }

    checks
}

/// Exact Liang-Barsky 3D line-segment vs AABB intersection test.
fn segment_intersects_aabb(p0: [f64; 3], p1: [f64; 3], bmin: [f64; 3], bmax: [f64; 3]) -> bool {
    let mut tmin = 0.0_f64;
    let mut tmax = 1.0_f64;
    for axis in 0..3 {
        let d = p1[axis] - p0[axis];
        if d.abs() < 1e-9 {
            if p0[axis] < bmin[axis] || p0[axis] > bmax[axis] {
                return false;
            }
        } else {
            let inv = 1.0 / d;
            let mut t1 = (bmin[axis] - p0[axis]) * inv;
            let mut t2 = (bmax[axis] - p0[axis]) * inv;
            if t1 > t2 {
                std::mem::swap(&mut t1, &mut t2);
            }
            tmin = tmin.max(t1);
            tmax = tmax.min(t2);
            if tmin > tmax {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use cnc_core::{default_machines, default_tools};
    use cnc_relief::{apply_relief_modifiers, generate_sample_relief, ReliefModifiers};

    #[test]
    fn drop_cutter_never_gouges_target_relief() {
        let raw = generate_sample_relief("celtic_medallion", 64, 64, 120.0, 120.0);
        let relief_z = apply_relief_modifiers(&raw, &ReliefModifiers::default());
        let tbn = &default_tools()[3]; // R0.5mm Tapered Ball Nose

        let cl = compute_drop_cutter_surface(&relief_z, tbn, 0.0);
        let swept = simulate_swept_surface(&cl, tbn);

        // Fundamental Minkowski invariant: swept surface >= target relief everywhere (never gouges below target!)
        for (a, b) in swept.data.iter().zip(relief_z.data.iter()) {
            assert!(
                *a >= *b - 1e-3,
                "Gouge detected: swept {:.4} < relief {:.4}",
                a,
                b
            );
        }
    }

    #[test]
    fn rest_machining_finishes_allowance_skin_and_skips_already_finished_zones() {
        let raw = generate_sample_relief("celtic_medallion", 48, 48, 120.0, 120.0);
        let relief_z = apply_relief_modifiers(
            &raw,
            &ReliefModifiers {
                z_height_mm: 10.0,
                black_clip: 0.05,
                ..Default::default()
            },
        );
        let stock = Stock {
            width_mm: 120.0,
            height_mm: 120.0,
            thickness_mm: 19.0,
            ..Default::default()
        };

        // 1. With 0.5mm roughing allowance and 0.15mm rest threshold, finishing MUST NOT leave the 0.5mm roughing skin behind!
        let (_, rough_with_skin) = generate_roughing_pass(
            &relief_z,
            &stock,
            &RoughingParams {
                tool: default_tools()[0].clone(),
                rpm: 18000,
                feed_mm_min: 2000.0,
                plunge_mm_min: 600.0,
                stepdown_mm: 3.5,
                stepover_pct: 45.0,
                allowance_mm: 0.5,
            },
        );
        let (fin_with_skin, _) = generate_finishing_pass(
            &relief_z,
            &stock,
            &FinishingParams {
                tool: default_tools()[3].clone(),
                rpm: 18000,
                feed_mm_min: 1800.0,
                plunge_mm_min: 500.0,
                stepover_pct: 20.0,
                raster_angle_deg: 0.0,
                enable_rest_machining: true,
                rest_threshold_mm: 0.15,
            },
            Some(&rough_with_skin),
        );
        assert!(
            fin_with_skin.bounds_min[2] < -9.8,
            "Finishing with rest machining left roughing skin behind! min Z = {:.3}",
            fin_with_skin.bounds_min[2]
        );

        // 2. With 0.0mm roughing allowance, rest machining skips flat floors already cut to final depth!
        let (_, rough_zero_allow) = generate_roughing_pass(
            &relief_z,
            &stock,
            &RoughingParams {
                tool: default_tools()[0].clone(),
                rpm: 18000,
                feed_mm_min: 2000.0,
                plunge_mm_min: 600.0,
                stepdown_mm: 3.5,
                stepover_pct: 45.0,
                allowance_mm: 0.0,
            },
        );
        let (fin_rest, _) = generate_finishing_pass(
            &relief_z,
            &stock,
            &FinishingParams {
                tool: default_tools()[3].clone(),
                rpm: 18000,
                feed_mm_min: 1800.0,
                plunge_mm_min: 500.0,
                stepover_pct: 20.0,
                raster_angle_deg: 0.0,
                enable_rest_machining: true,
                rest_threshold_mm: 0.15,
            },
            Some(&rough_zero_allow),
        );

        assert!(
            fin_rest.rest_savings_pct > 10.0,
            "Expected rest machining to skip already-finished flat zones, got {:.1}%",
            fin_rest.rest_savings_pct
        );
    }

    #[test]
    fn preflight_detects_clamp_collision() {
        let stock = Stock {
            width_mm: 120.0,
            height_mm: 120.0,
            ..Default::default()
        };
        let machine = &default_machines()[1];
        let raw = generate_sample_relief("sunburst_frame", 32, 32, 120.0, 120.0);
        let relief_z = apply_relief_modifiers(&raw, &ReliefModifiers::default());
        let (tp, _) = generate_roughing_pass(
            &relief_z,
            &stock,
            &RoughingParams {
                tool: default_tools()[0].clone(),
                rpm: 18000,
                feed_mm_min: 1800.0,
                plunge_mm_min: 500.0,
                stepdown_mm: 4.0,
                stepover_pct: 50.0,
                allowance_mm: 0.5,
            },
        );
        let clamps = vec![ClampZone {
            id: "c1".into(),
            name: "Front-Left Hold-Down".into(),
            x_min_mm: 40.0,
            y_min_mm: 40.0,
            x_max_mm: 80.0,
            y_max_mm: 80.0,
            height_above_stock_mm: 15.0,
        }];
        let audit = run_preflight_audit(&[tp], &stock, machine, &clamps);
        assert!(audit.iter().any(|c| c.code == "CLAMP_COLLISION" && c.severity == "fail"));
    }

    #[test]
    fn roughing_ramps_and_cuts_never_clip_trench_walls_continuously() {
        // 12mm-wide trench (X=44..56mm, Z=-10mm) surrounded by Z=0 walls with 1/4" (6.35mm) flat endmill
        let w = 101usize;
        let h = 101usize;
        let size = 100.0;
        let mut data = vec![0.0f32; w * h];
        for y in 0..h {
            for x in 0..w {
                let xm = (x as f64 / (w - 1) as f64) * size;
                data[y * w + x] = if (44.0..=56.0).contains(&xm) { -10.0 } else { 0.0 };
            }
        }
        let relief = Heightfield {
            width: w,
            height: h,
            size_x_mm: size,
            size_y_mm: size,
            data,
        };
        let stock = Stock {
            width_mm: size,
            height_mm: size,
            thickness_mm: 19.0,
            ..Default::default()
        };
        let tool = default_tools()[0].clone(); // 6.35mm flat endmill (radius 3.175mm)
        let r = tool.diameter_mm * 0.5;
        let (tp, _) = generate_roughing_pass(
            &relief,
            &stock,
            &RoughingParams {
                tool,
                rpm: 18000,
                feed_mm_min: 2000.0,
                plunge_mm_min: 600.0,
                stepdown_mm: 3.0,
                stepover_pct: 45.0,
                allowance_mm: 0.5,
            },
        );
        assert!(tp.moves.len() > 20);

        // Continuously sample every 0.05mm along EVERY plunge/cut segment:
        // Whenever tool tip is below Z=0, tool center X MUST stay strictly inside [44 + r, 56 - r]!
        for pair in tp.moves.windows(2) {
            let a = pair[0];
            let b = pair[1];
            if !matches!(b.kind, MoveKind::Cut | MoveKind::Plunge) {
                continue;
            }
            let dist = ((b.x - a.x).powi(2) + (b.y - a.y).powi(2) + (b.z - a.z).powi(2)).sqrt();
            let steps = (dist / 0.05).ceil().max(1.0) as usize;
            for s in 0..=steps {
                let t = s as f64 / steps as f64;
                let px = a.x + (b.x - a.x) * t;
                let pz = a.z + (b.z - a.z) * t;
                if pz < -0.01 {
                    assert!(
                        px >= 44.0 + r - 0.01 && px <= 56.0 - r + 0.01,
                        "Wall clip detected along segment ({:.3},{:.3})->({:.3},{:.3}) at px={:.3}, pz={:.3} (allowed [{:.3}, {:.3}])",
                        a.x, a.z, b.x, b.z, px, pz, 44.0 + r, 56.0 - r
                    );
                }
            }
        }
    }
}
