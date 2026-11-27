//! # cnc-verify — the independent referee
//!
//! Checks a **posted G-code file** (the exact bytes that go to the machine) against the design it is meant to
//! cut. It deliberately shares no code with the toolpath generators: it re-parses the G-code, models each
//! cutter (flutes *and* shank) itself, and simulates material removal on a fine Z-map by sweeping the full
//! tool along every move — not just its end points.
//!
//! What it reports:
//! - **Gouges**: material removed below the design's *protection map* (the lowest Z each spot may be cut to).
//! - **Leftovers**: material left above the design's *expected map* (where the design says a surface should be).
//! - **Rapids into material**: any G0 that removes material.
//! - **Shank rubbing**: cutting deeper into material than the flute length.
//! - **Clamp collisions**: any move whose tool envelope enters a clamp box below its height.
//! - Moves the checker cannot verify (unknown position, machine-coordinate moves, unsupported words).
//!
//! Coordinates: stock space, X right / Y back from the front-left corner, Z = 0 at the stock top, negative down.
//! The G-code's work origin is mapped into stock space from `stock.origin`.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

// ───────────────────────────── inputs ─────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CutterKind {
    FlatEndmill,
    BallNose,
    BullNose { corner_radius_mm: f64 },
    VBit { included_angle_deg: f64 },
    TaperedBallNose { tip_radius_mm: f64, side_angle_deg: f64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CutterSpec {
    pub tool_number: u32,
    pub kind: CutterKind,
    /// Largest diameter of the tool (cutting diameter, or shank diameter for V-bits / tapered ball noses).
    pub diameter_mm: f64,
    pub flute_length_mm: f64,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StockSpec {
    pub width_mm: f64,
    pub height_mm: f64,
    pub thickness_mm: f64,
    /// `top_front_left` | `top_center` | `spoilboard_bottom_left`
    pub origin: String,
}

/// A regular grid covering the stock exactly: cell (i, j) centre is at
/// ((i + 0.5) * width_mm / cols, (j + 0.5) * height_mm / rows), row 0 at the front (Y = 0).
/// Values are stock Z in mm; `null`/NaN means "no constraint here".
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZGrid {
    pub cols: usize,
    pub rows: usize,
    #[serde(default)]
    pub data: Vec<Option<f64>>,
    /// Compact alternative to `data`: little-endian f32 values, base64; NaN = no constraint.
    #[serde(default)]
    pub data_b64: Option<String>,
}

impl ZGrid {
    /// Decodes `data_b64` into `data` and checks the size. Grids larger than `MAX_CELLS` are refused.
    pub fn normalized(&self) -> Result<ZGrid, String> {
        let n = self.cols.checked_mul(self.rows).ok_or("grid size overflow")?;
        if n == 0 || n > MAX_CELLS {
            return Err(format!("grid of {}x{} cells is outside 1..{}", self.cols, self.rows, MAX_CELLS));
        }
        let data = if let Some(b) = &self.data_b64 {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD.decode(b).map_err(|e| format!("bad data_b64: {}", e))?;
            if bytes.len() != n * 4 {
                return Err(format!("data_b64 holds {} values, grid needs {}", bytes.len() / 4, n));
            }
            bytes
                .chunks_exact(4)
                .map(|c| {
                    let v = f32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64;
                    v.is_finite().then_some(v)
                })
                .collect()
        } else {
            if self.data.len() != n {
                return Err(format!("grid data holds {} values, grid needs {}", self.data.len(), n));
            }
            self.data.clone()
        };
        Ok(ZGrid { cols: self.cols, rows: self.rows, data, data_b64: None })
    }
}

/// Hard cap on any grid (design or simulation): ~25 M cells keeps memory around 1 GB worst case.
pub const MAX_CELLS: usize = 25_000_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClampBox {
    pub x_min_mm: f64,
    pub y_min_mm: f64,
    pub x_max_mm: f64,
    pub y_max_mm: f64,
    pub height_above_stock_mm: f64,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyJob {
    pub gcode: String,
    pub stock: StockSpec,
    pub tools: Vec<CutterSpec>,
    /// Lowest Z each spot may be cut to. Missing = only the stock bottom (and spoilboard allowance) protects.
    #[serde(default)]
    pub protect: Option<ZGrid>,
    /// Where the design expects the finished surface (for leftover reporting). Missing = no leftover check.
    #[serde(default)]
    pub expected: Option<ZGrid>,
    #[serde(default)]
    pub clamps: Vec<ClampBox>,
    /// Simulation cell size. Default 0.2 mm; smaller = more exact and slower.
    #[serde(default)]
    pub cell_mm: Option<f64>,
    /// Vertical gouge tolerance. Default 0.02 mm.
    #[serde(default)]
    pub gouge_tolerance_mm: Option<f64>,
    /// Sideways tolerance at vertical walls: a wall may be cut this much wider before it counts as a gouge.
    /// Without it a wall overcut by 0.01 mm would read as a gouge as deep as the wall. Default 0.05 mm.
    #[serde(default)]
    pub lateral_tolerance_mm: Option<f64>,
    /// Material allowed to remain above `expected` before it counts as leftover. Default 0.05 mm.
    #[serde(default)]
    pub leftover_tolerance_mm: Option<f64>,
    /// How far below the stock bottom a through-cut may go into the spoilboard. Default 1.0 mm.
    #[serde(default)]
    pub spoilboard_allowance_mm: Option<f64>,
    /// G-code files run BEFORE this one on the same stock (earlier per-tool files): simulated first, so this file is
    /// checked against the material they leave. Their own problems are reported as line 0.
    #[serde(default)]
    pub preceding_gcode: Vec<String>,
    /// Optional: when set (64..=2048), return the simulated carved stock Z-map (base64 f32) downsampled to at most this dimension.
    #[serde(default)]
    pub return_surface_max_dim: Option<usize>,
}

/// Rejects inputs that are malformed or too large to simulate safely.
pub fn validate(job: &VerifyJob) -> Result<(), String> {
    let s = &job.stock;
    for (name, v) in [("width", s.width_mm), ("height", s.height_mm), ("thickness", s.thickness_mm)] {
        if !(v.is_finite() && v > 0.0 && v <= 5000.0) {
            return Err(format!("stock {} {} mm is outside 0..5000", name, v));
        }
    }
    if job.tools.len() > 64 {
        return Err("more than 64 tools".into());
    }
    for t in &job.tools {
        if !(t.diameter_mm.is_finite() && t.diameter_mm > 0.0 && t.diameter_mm <= 100.0 && t.flute_length_mm.is_finite() && t.flute_length_mm >= 0.0) {
            return Err(format!("tool T{} has an impossible size", t.tool_number));
        }
    }
    for g in job.protect.iter().chain(job.expected.iter()) {
        g.normalized()?;
    }
    Ok(())
}

// ───────────────────────────── outputs ─────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Finding {
    pub kind: String,
    /// 1-based line in the G-code file.
    pub line: usize,
    pub x_mm: f64,
    pub y_mm: f64,
    /// How bad: gouge depth, rapid cut depth, extra depth past the flutes, etc. (mm)
    pub amount_mm: f64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyReport {
    pub passed: bool,
    pub gcode_sha256: String,
    pub cell_mm: f64,
    /// Sideways slack actually applied at walls (lateral tolerance + half the design grid's cell diagonal).
    pub effective_lateral_tolerance_mm: f64,
    pub max_gouge_mm: f64,
    pub gouge_area_mm2: f64,
    pub max_leftover_mm: f64,
    pub leftover_area_mm2: f64,
    pub rapid_violations: usize,
    pub shank_contacts: usize,
    pub clamp_collisions: usize,
    pub unverifiable_moves: usize,
    pub moves: usize,
    pub cutting_length_mm: f64,
    /// Up to 50 findings, worst first within each kind.
    pub findings: Vec<Finding>,
    /// One-line human summary.
    pub summary: String,
    /// Optional pure-G-code carved surface over the stock interior (present when `return_surface_max_dim` is requested).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub carved_surface: Option<ZGrid>,
}

pub fn sha256_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

// ───────────────────────────── cutter model ─────────────────────────────

/// Height of the tool's lower surface above its tip at radius `r` (None outside the tool).
/// Above `flute_length_mm` the tool is the shank: a cylinder of `diameter_mm`.
pub fn cutter_height_at(t: &CutterSpec, r: f64) -> Option<f64> {
    let big_r = t.diameter_mm / 2.0;
    if r > big_r + 1e-9 {
        return None;
    }
    let h = match &t.kind {
        CutterKind::FlatEndmill => 0.0,
        CutterKind::BallNose => big_r - (big_r * big_r - r * r).max(0.0).sqrt(),
        CutterKind::BullNose { corner_radius_mm } => {
            let rc = corner_radius_mm.clamp(0.0, big_r);
            let flat = big_r - rc;
            if r <= flat {
                0.0
            } else {
                let d = r - flat;
                rc - (rc * rc - d * d).max(0.0).sqrt()
            }
        }
        CutterKind::VBit { included_angle_deg } => {
            let half = (included_angle_deg / 2.0).to_radians().max(1e-3);
            r / half.tan()
        }
        CutterKind::TaperedBallNose { tip_radius_mm, side_angle_deg } => {
            let rt = tip_radius_mm.max(1e-6);
            let a = side_angle_deg.to_radians().max(1e-4);
            // The tip sphere meets the cone where the sphere's slope equals the cone's.
            let r_t = (rt * a.cos()).min(big_r);
            if r <= r_t {
                rt - (rt * rt - r * r).max(0.0).sqrt()
            } else {
                let h_t = rt - (rt * rt - r_t * r_t).max(0.0).sqrt();
                h_t + (r - r_t) / a.tan()
            }
        }
    };
    // A V-bit or taper whose cone is taller than the flutes continues as the shank: flat at the flute top.
    Some(h.min(t.flute_length_mm.max(0.0)).max(0.0))
}

/// Precomputed trig-free cutter geometry for blazing-fast inner-loop evaluation (mathematically identical to `cutter_height_at`).
#[derive(Clone, Copy)]
enum CompiledKind {
    Flat,
    Ball { big_r: f64, big_r_sq: f64 },
    Bull { flat: f64, rc: f64, rc_sq: f64 },
    VBit { inv_tan_half: f64 },
    TaperedBall { rt: f64, rt_sq: f64, r_t: f64, h_t: f64, inv_tan_a: f64 },
}

#[derive(Clone, Copy)]
struct CompiledCutter {
    big_r: f64,
    big_r_sq: f64,
    flute_len: f64,
    kind: CompiledKind,
}

impl CompiledCutter {
    fn from_spec(t: &CutterSpec) -> Self {
        let big_r = t.diameter_mm * 0.5;
        let big_r_sq = (big_r + 1e-9) * (big_r + 1e-9);
        let flute_len = t.flute_length_mm.max(0.0);
        let kind = match &t.kind {
            CutterKind::FlatEndmill => CompiledKind::Flat,
            CutterKind::BallNose => CompiledKind::Ball { big_r, big_r_sq: big_r * big_r },
            CutterKind::BullNose { corner_radius_mm } => {
                let rc = corner_radius_mm.clamp(0.0, big_r);
                CompiledKind::Bull { flat: big_r - rc, rc, rc_sq: rc * rc }
            }
            CutterKind::VBit { included_angle_deg } => {
                let half = (included_angle_deg * 0.5).to_radians().max(1e-3);
                CompiledKind::VBit { inv_tan_half: 1.0 / half.tan() }
            }
            CutterKind::TaperedBallNose { tip_radius_mm, side_angle_deg } => {
                let rt = tip_radius_mm.max(1e-6);
                let a = side_angle_deg.to_radians().max(1e-4);
                let r_t = (rt * a.cos()).min(big_r);
                let h_t = rt - (rt * rt - r_t * r_t).max(0.0).sqrt();
                CompiledKind::TaperedBall { rt, rt_sq: rt * rt, r_t, h_t, inv_tan_a: 1.0 / a.tan() }
            }
        };
        Self { big_r, big_r_sq, flute_len, kind }
    }

    #[inline(always)]
    fn height_at_sq(&self, r_sq: f64) -> Option<f64> {
        if r_sq > self.big_r_sq {
            return None;
        }
        let h = match self.kind {
            CompiledKind::Flat => 0.0,
            CompiledKind::Ball { big_r, big_r_sq } => big_r - (big_r_sq - r_sq).max(0.0).sqrt(),
            CompiledKind::Bull { flat, rc, rc_sq } => {
                if r_sq <= flat * flat {
                    0.0
                } else {
                    let d = r_sq.sqrt() - flat;
                    rc - (rc_sq - d * d).max(0.0).sqrt()
                }
            }
            CompiledKind::VBit { inv_tan_half } => r_sq.sqrt() * inv_tan_half,
            CompiledKind::TaperedBall { rt, rt_sq, r_t, h_t, inv_tan_a } => {
                if r_sq <= r_t * r_t {
                    rt - (rt_sq - r_sq).max(0.0).sqrt()
                } else {
                    h_t + (r_sq.sqrt() - r_t) * inv_tan_a
                }
            }
        };
        Some(h.min(self.flute_len).max(0.0))
    }
}

struct Footprint {
    /// Cell offsets `(di, dj, min_h)` sorted by ascending guaranteed lower-bound height `min_h`
    /// so inner loops can break immediately once `z + min_h >= 0.0` (skips air cells on V-bits/tapers!).
    cells: Vec<(i32, i32, f64)>,
    radius: f64,
    cutter: CompiledCutter,
}

fn footprint(t: &CutterSpec, cx: f64, cy: f64) -> Footprint {
    let cutter = CompiledCutter::from_spec(t);
    let big_r = cutter.big_r;
    let half_diag = 0.5 * cx.hypot(cy);
    let reach = big_r + cx.hypot(cy);
    let (nx, ny) = ((reach / cx).ceil() as i32, (reach / cy).ceil() as i32);
    let mut cells = Vec::new();
    for dj in -ny..=ny {
        for di in -nx..=nx {
            let d = ((di as f64) * cx).hypot((dj as f64) * cy);
            if d <= reach {
                let r_min = (d - half_diag).max(0.0);
                let min_h = cutter.height_at_sq(r_min * r_min).unwrap_or(f64::INFINITY);
                cells.push((di, dj, min_h));
            }
        }
    }
    cells.sort_by(|a, b| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal));
    Footprint { cells, radius: big_r, cutter }
}

// ───────────────────────────── G-code reading ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
enum MoveType {
    Rapid,
    Feed,
}

#[derive(Debug, Clone)]
struct Seg {
    line: usize,
    kind: MoveType,
    from: [f64; 3],
    to: [f64; 3],
    tool: usize,
    /// Spindle commanded on (M3/M4 with S > 0) when this move runs.
    spindle: bool,
}

struct Parsed {
    segs: Vec<Seg>,
    unverifiable: Vec<Finding>,
}

fn strip_comments(raw: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for c in raw.chars() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            ';' if depth == 0 => break,
            c if depth == 0 => out.push(c.to_ascii_uppercase()),
            _ => {}
        }
    }
    out
}

fn words(line: &str) -> Vec<(char, f64)> {
    let b: Vec<char> = line.chars().filter(|c| !c.is_whitespace()).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let l = b[i];
        i += 1;
        let start = i;
        while i < b.len() && (b[i].is_ascii_digit() || b[i] == '.' || b[i] == '-' || b[i] == '+') {
            i += 1;
        }
        if l.is_ascii_alphabetic() {
            if let Ok(v) = b[start..i].iter().collect::<String>().parse::<f64>() {
                out.push((l, v));
            }
        }
    }
    out
}

fn origin_offset(stock: &StockSpec) -> [f64; 3] {
    match stock.origin.as_str() {
        "top_center" => [stock.width_mm / 2.0, stock.height_mm / 2.0, 0.0],
        "spoilboard_bottom_left" => [0.0, 0.0, -stock.thickness_mm],
        _ => [0.0, 0.0, 0.0],
    }
}

fn parse_gcode(job: &VerifyJob, gcode: &str) -> Parsed {
    let off = origin_offset(&job.stock);
    let tool_index = |n: u32| job.tools.iter().position(|t| t.tool_number == n);
    let mut segs = Vec::new();
    let mut unverifiable = Vec::new();
    // Position in stock coordinates; None = unknown (start of program, after G53 / homing).
    let mut pos: [Option<f64>; 3] = [None, None, None];
    let mut absolute = true;
    let mut scale = 1.0;
    let mut motion = MoveType::Rapid;
    let mut arc: Option<bool> = None; // Some(true) = G2 (CW)
    let mut plane_xy = true; // G17; arcs in G18 (XZ) / G19 (YZ) are not modelled
    let mut tool = 0usize;
    let mut tool_set = false;
    let mut spindle_on = false;
    let mut spindle_s: Option<f64> = None;
    let mut cut_with_tool = false;
    let unverifiable_at = |line_no: usize, pos: &[Option<f64>; 3], kind: &str, msg: String| Finding {
        kind: kind.into(),
        line: line_no,
        x_mm: pos[0].unwrap_or(0.0),
        y_mm: pos[1].unwrap_or(0.0),
        amount_mm: 0.0,
        message: msg,
    };

    for (ln0, raw) in gcode.lines().enumerate() {
        let line_no = ln0 + 1;
        let clean = strip_comments(raw);
        if clean.trim().is_empty() {
            continue;
        }
        let ws = words(&clean);
        let prev_tool_number = job.tools.get(tool).map(|t| t.tool_number);
        let mut target: [Option<f64>; 3] = [None, None, None];
        let (mut ii, mut jj, mut rr): (Option<f64>, Option<f64>, Option<f64>) = (None, None, None);
        let mut machine_coords = false;
        let mut non_motion = false; // G4 and G28.1/G30.1 take words that are not a move
        let mut probe = false;
        let mut home_move = false;
        let mut offset_change: Option<&str> = None;
        let mut has_m6 = false;
        let mut new_tool: Option<u32> = None;
        for &(c, v) in &ws {
            match c {
                'G' => {
                    let g = (v * 10.0).round() as i64;
                    match g {
                        0 => {
                            motion = MoveType::Rapid;
                            arc = None;
                        }
                        10 => {
                            motion = MoveType::Feed;
                            arc = None;
                        }
                        20 => {
                            motion = MoveType::Feed;
                            arc = Some(true);
                        }
                        30 => {
                            motion = MoveType::Feed;
                            arc = Some(false);
                        }
                        200 => scale = 25.4,
                        210 => scale = 1.0,
                        900 => absolute = true,
                        910 => absolute = false,
                        530 => machine_coords = true,
                        170 => plane_xy = true,
                        180 | 190 => plane_xy = false,
                        40 | 281 | 301 => non_motion = true,
                        280 | 300 => home_move = true,
                        100 => offset_change = Some("G10 changes a work offset"),
                        920..=923 => offset_change = Some("G92 shifts the coordinate system"),
                        550 | 560 | 570 | 580 | 590..=593 => offset_change = Some("switches to a work offset other than G54"),
                        382..=385 => probe = true,
                        _ => {}
                    }
                }
                'M' => match v.round() as i64 {
                    3 | 4 => spindle_on = true,
                    5 | 2 | 30 => spindle_on = false,
                    6 => has_m6 = true,
                    _ => {}
                },
                'S' => spindle_s = Some(v),
                'X' => target[0] = Some(v * scale),
                'Y' => target[1] = Some(v * scale),
                'Z' => target[2] = Some(v * scale),
                'I' => ii = Some(v * scale),
                'J' => jj = Some(v * scale),
                'R' => rr = Some(v * scale),
                'T' => {
                    new_tool = Some(v as u32);
                    if let Some(idx) = tool_index(v as u32) {
                        tool = idx;
                    } else {
                        unverifiable.push(Finding {
                            kind: "unknown_tool".into(),
                            line: line_no,
                            x_mm: pos[0].unwrap_or(0.0),
                            y_mm: pos[1].unwrap_or(0.0),
                            amount_mm: 0.0,
                            message: format!("T{} is not in the tool list; moves after it are checked with the previous tool", v),
                        });
                    }
                }
                _ => {}
            }
        }
        // A different bit after cutting, without M6 (tool-length compensation), means Z zero is wrong for it.
        // On GRBL the M0 pause also locks out jogging and probing, so it can't be re-zeroed mid-file.
        if let Some(nt) = new_tool {
            let changed = tool_set && prev_tool_number != Some(nt);
            if changed && cut_with_tool && !has_m6 {
                unverifiable.push(unverifiable_at(
                    line_no,
                    &pos,
                    "manual_tool_change",
                    format!("Tool change to T{} inside one file without M6: Z zero would be wrong for the new bit. Run one file per tool and re-zero Z between them", nt),
                ));
            }
            if changed || !tool_set {
                cut_with_tool = false;
            }
            tool_set = true;
        }
        if let Some(why) = offset_change {
            unverifiable.push(unverifiable_at(line_no, &pos, "offset_change", format!("{}: later moves can't be placed on the stock", why)));
            break; // every following coordinate is in an unknown frame
        }
        if home_move {
            unverifiable.push(unverifiable_at(line_no, &pos, "home_move", "G28/G30 rapids through an intermediate point to a stored machine position that can't be checked".into()));
            pos = [None, None, None];
            continue;
        }
        let has_axis = target.iter().any(|t| t.is_some());
        if !has_axis || non_motion {
            continue;
        }
        if machine_coords || probe {
            // A G53 move only to the top of Z travel is a safe retract; anything else cannot be checked.
            // Only a retract to the very top of Z travel (machine Z >= 0 on GRBL) is safe to accept unchecked.
            let z_only = target[0].is_none() && target[1].is_none();
            let to_top = target[2].map(|z| z >= -0.001).unwrap_or(false);
            // G53 is only accepted as an absolute (G90) straight retract: anything else could mean something else.
            if machine_coords && absolute && arc.is_none() && z_only && to_top {
                pos[2] = Some(f64::INFINITY);
            } else {
                unverifiable.push(Finding {
                    kind: "unverifiable_move".into(),
                    line: line_no,
                    x_mm: pos[0].unwrap_or(0.0),
                    y_mm: pos[1].unwrap_or(0.0),
                    amount_mm: 0.0,
                    message: if probe {
                        "Probing move inside a job file cannot be verified".into()
                    } else {
                        "Machine-coordinate (G53) move cannot be verified against the stock".into()
                    },
                });
                pos = [None, None, None];
            }
            continue;
        }
        // Resolve the end point in stock coordinates.
        let mut to = [0.0; 3];
        let mut known = true;
        for a in 0..3 {
            to[a] = match (target[a], pos[a]) {
                (Some(v), _) if absolute => v + off[a],
                (Some(v), Some(p)) => p + v,
                (Some(_), None) => {
                    known = false;
                    0.0
                }
                (None, Some(p)) => p,
                (None, None) => {
                    known = false;
                    0.0
                }
            };
        }
        let from_known = pos.iter().all(|p| p.is_some());
        if !known || !from_known {
            // Partial knowledge: only a problem if the tool could be in material.
            let new_pos = [
                target[0].map(|v| if absolute { v + off[0] } else { f64::NAN }).or(pos[0]),
                target[1].map(|v| if absolute { v + off[1] } else { f64::NAN }).or(pos[1]),
                target[2].map(|v| if absolute { v + off[2] } else { f64::NAN }).or(pos[2]),
            ];
            let low_z = new_pos[2].map(|z| z < 0.5).unwrap_or(false);
            if low_z && (new_pos[0].is_none() || new_pos[1].is_none()) {
                unverifiable.push(Finding {
                    kind: "unknown_position".into(),
                    line: line_no,
                    x_mm: 0.0,
                    y_mm: 0.0,
                    amount_mm: 0.0,
                    message: "Tool moves near/into the stock before its X/Y position is known".into(),
                });
            }
            pos = [
                new_pos[0].filter(|v| v.is_finite()),
                new_pos[1].filter(|v| v.is_finite()),
                new_pos[2].filter(|v| !v.is_nan()),
            ];
            continue;
        }
        let from = [pos[0].unwrap(), pos[1].unwrap(), pos[2].unwrap()];
        // A move starting from "above everything" (after G53 Z retract) starts at a very safe height.
        let from = [from[0], from[1], if from[2].is_infinite() { 1e6 } else { from[2] }];
        let spindle = spindle_on && spindle_s.map(|s| s > 0.0).unwrap_or(true);
        if motion == MoveType::Feed {
            cut_with_tool = true;
        }
        if arc.is_some() && !plane_xy {
            unverifiable.push(Finding {
                kind: "unverifiable_move".into(),
                line: line_no,
                x_mm: from[0],
                y_mm: from[1],
                amount_mm: 0.0,
                message: "Arc in the XZ or YZ plane (G18/G19) cannot be verified".into(),
            });
            pos = [None, None, None];
            continue;
        }
        match arc {
            None => segs.push(Seg { line: line_no, kind: motion, from, to, tool, spindle }),
            Some(cw) => {
                let pts = flatten_arc(from, to, ii, jj, rr, cw);
                if pts.is_empty() {
                    unverifiable.push(Finding {
                        kind: "bad_arc".into(),
                        line: line_no,
                        x_mm: from[0],
                        y_mm: from[1],
                        amount_mm: 0.0,
                        message: "Arc without a valid centre (I/J) or radius (R)".into(),
                    });
                    segs.push(Seg { line: line_no, kind: motion, from, to, tool, spindle });
                } else {
                    let mut prev = from;
                    for p in pts {
                        segs.push(Seg { line: line_no, kind: motion, from: prev, to: p, tool, spindle });
                        prev = p;
                    }
                }
            }
        }
        pos = [Some(to[0]), Some(to[1]), Some(to[2])];
    }
    Parsed { segs, unverifiable }
}

/// XY-plane arc (G17) flattened to chords within 0.005 mm; Z interpolates linearly (helix).
fn flatten_arc(from: [f64; 3], to: [f64; 3], i: Option<f64>, j: Option<f64>, r: Option<f64>, cw: bool) -> Vec<[f64; 3]> {
    let (cx, cy) = if i.is_some() || j.is_some() {
        (from[0] + i.unwrap_or(0.0), from[1] + j.unwrap_or(0.0))
    } else if let Some(r) = r {
        let (dx, dy) = (to[0] - from[0], to[1] - from[1]);
        let d = dx.hypot(dy);
        if d < 1e-9 || d > 2.0 * r.abs() + 1e-6 {
            return vec![];
        }
        let h = (r * r - d * d / 4.0).max(0.0).sqrt();
        let (mx, my) = (from[0] + dx / 2.0, from[1] + dy / 2.0);
        // G2 with +R takes the short arc: centre to the right of the chord.
        let sign = if (r > 0.0) == cw { 1.0 } else { -1.0 };
        (mx + sign * h * dy / d, my - sign * h * dx / d)
    } else {
        return vec![];
    };
    let r0 = (from[0] - cx).hypot(from[1] - cy);
    if r0 < 1e-9 {
        return vec![];
    }
    let a0 = (from[1] - cy).atan2(from[0] - cx);
    let mut a1 = (to[1] - cy).atan2(to[0] - cx);
    if cw {
        while a1 >= a0 - 1e-12 {
            a1 -= std::f64::consts::TAU;
        }
    } else {
        while a1 <= a0 + 1e-12 {
            a1 += std::f64::consts::TAU;
        }
    }
    let sweep = a1 - a0;
    let max_step = 2.0 * (1.0 - 0.005 / r0).clamp(-1.0, 1.0).acos().max(1e-3);
    let n = ((sweep.abs() / max_step).ceil() as usize).max(1);
    (1..=n)
        .map(|k| {
            let t = k as f64 / n as f64;
            let a = a0 + sweep * t;
            if k == n {
                to
            } else {
                [cx + r0 * a.cos(), cy + r0 * a.sin(), from[2] + (to[2] - from[2]) * t]
            }
        })
        .collect()
}

// ───────────────────────────── simulation ─────────────────────────────

/// Simulation grid. It extends `margin` beyond the stock on every side, so passes that run outside the board
/// (perimeter cut-outs) are simulated too: there the only material is the spoilboard, starting at the stock bottom.
struct Grid {
    cols: usize,
    rows: usize,
    cell_x: f64,
    cell_y: f64,
    x0: f64,
    y0: f64,
}

impl Grid {
    fn center(&self, i: usize, j: usize) -> (f64, f64) {
        (self.x0 + (i as f64 + 0.5) * self.cell_x, self.y0 + (j as f64 + 0.5) * self.cell_y)
    }
}

/// Bilinear sample of a ZGrid (cell-centred) at stock position (x, y). None where any neighbour is unconstrained.
fn sample(g: &ZGrid, w: f64, h: f64, x: f64, y: f64) -> Option<f64> {
    if g.cols == 0 || g.rows == 0 || g.data.len() != g.cols * g.rows {
        return None;
    }
    let fx = (x / w * g.cols as f64 - 0.5).clamp(0.0, (g.cols - 1) as f64);
    let fy = (y / h * g.rows as f64 - 0.5).clamp(0.0, (g.rows - 1) as f64);
    let (x0, y0) = (fx.floor() as usize, fy.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(g.cols - 1), (y0 + 1).min(g.rows - 1));
    let (tx, ty) = (fx - x0 as f64, fy - y0 as f64);
    let v = |i: usize, j: usize| g.data[j * g.cols + i].filter(|v| v.is_finite());
    // Use the most conservative (highest = most protective) value among the neighbours for protection,
    // so a narrow protected feature can't be interpolated away between cells.
    let (a, b, c, d) = (v(x0, y0)?, v(x1, y0)?, v(x0, y1)?, v(x1, y1)?);
    Some((a * (1.0 - tx) + b * tx) * (1.0 - ty) + (c * (1.0 - tx) + d * tx) * ty)
}

/// Protection uses the nearest design cell (no interpolation, no inflation): a protected edge is honoured
/// to within half a design cell horizontally, and exact tangency is not a gouge.
fn sample_protect(g: &ZGrid, w: f64, h: f64, x: f64, y: f64) -> Option<f64> {
    if g.cols == 0 || g.rows == 0 || g.data.len() != g.cols * g.rows {
        return None;
    }
    let i = ((x / w * g.cols as f64).floor() as i64).clamp(0, g.cols as i64 - 1) as usize;
    let j = ((y / h * g.rows as f64).floor() as i64).clamp(0, g.rows as i64 - 1) as usize;
    g.data[j * g.cols + i].filter(|v| v.is_finite())
}

fn failed_report(job: &VerifyJob, cell: f64, why: String) -> VerifyReport {
    VerifyReport {
        passed: false,
        gcode_sha256: sha256_hex(&job.gcode),
        cell_mm: cell,
        effective_lateral_tolerance_mm: 0.0,
        max_gouge_mm: 0.0,
        gouge_area_mm2: 0.0,
        max_leftover_mm: 0.0,
        leftover_area_mm2: 0.0,
        rapid_violations: 0,
        shank_contacts: 0,
        clamp_collisions: 0,
        unverifiable_moves: 1,
        moves: 0,
        cutting_length_mm: 0.0,
        findings: vec![Finding { kind: "invalid_job".into(), line: 0, x_mm: 0.0, y_mm: 0.0, amount_mm: 0.0, message: why.clone() }],
        summary: format!("FAIL — {}", why),
        carved_surface: None,
    }
}

pub fn verify(job: &VerifyJob) -> VerifyReport {
    // Never simulate more than MAX_CELLS: a tiny requested cell on a big board is coarsened, not allowed to exhaust memory.
    let area_cell = (job.stock.width_mm.max(1.0) * job.stock.height_mm.max(1.0) / MAX_CELLS as f64).sqrt();
    let cell = job.cell_mm.unwrap_or(0.2).clamp(0.02, 2.0).max(area_cell);
    if let Err(e) = validate(job) {
        return failed_report(job, cell, format!("Invalid job: {}", e));
    }
    let protect_grid = job.protect.as_ref().map(|g| g.normalized().expect("validated"));
    let expected_grid = job.expected.as_ref().map(|g| g.normalized().expect("validated"));
    let gouge_tol = job.gouge_tolerance_mm.unwrap_or(0.02).max(0.0);
    let left_tol = job.leftover_tolerance_mm.unwrap_or(0.05).max(0.0);
    let spoil = job.spoilboard_allowance_mm.unwrap_or(1.0).max(0.0);
    let (w, h, th) = (job.stock.width_mm, job.stock.height_mm, job.stock.thickness_mm);
    // A design grid cell is only known to within half its diagonal, so walls get that much extra sideways slack.
    let design_half_diag = protect_grid
        .as_ref()
        .filter(|g| g.cols > 0 && g.rows > 0)
        .map(|g| 0.5 * (w / g.cols as f64).hypot(h / g.rows as f64))
        .unwrap_or(0.0);
    let lat = job.lateral_tolerance_mm.unwrap_or(0.05).max(0.0) + design_half_diag;
    // Cells over the board line up exactly with the board edges; whole cells of margin are added around them.
    let margin = job.tools.iter().map(|t| t.diameter_mm * 0.5).fold(0.0f64, f64::max) + 2.0 * cell;
    let (cols_in, rows_in) = ((w / cell).ceil().max(1.0), (h / cell).ceil().max(1.0));
    let (cell_x, cell_y) = (w / cols_in, h / rows_in);
    let (mx, my) = ((margin / cell_x).ceil(), (margin / cell_y).ceil());
    let grid = Grid {
        cols: (cols_in + 2.0 * mx) as usize,
        rows: (rows_in + 2.0 * my) as usize,
        cell_x,
        cell_y,
        x0: -mx * cell_x,
        y0: -my * cell_y,
    };
    let n = grid.cols * grid.rows;
    let in_stock = |x: f64, y: f64| (0.0..=w).contains(&x) && (0.0..=h).contains(&y);

    // Per-cell lowest permitted Z: design protection, never below the spoilboard allowance.
    let floor_z = -th - spoil;
    let mut protect = vec![floor_z; n];
    let mut expected: Vec<Option<f64>> = vec![None; n];
    for j in 0..grid.rows {
        for i in 0..grid.cols {
            let (x, y) = grid.center(i, j);
            if !in_stock(x, y) {
                continue; // outside the board: only the spoilboard floor protects
            }
            if let Some(g) = protect_grid.as_ref() {
                // Lowest protection within the sideways tolerance (centre + 8 points on a circle).
                let mut p: Option<f64> = sample_protect(g, w, h, x, y);
                if lat > 0.0 {
                    // Two rings (full and half radius) so no design cell inside the tolerance disc is skipped.
                    for (ring, n) in [(lat, 16), (lat * 0.5, 8)] {
                        for k in 0..n {
                            let a = k as f64 * std::f64::consts::TAU / n as f64;
                            if let Some(v) = sample_protect(g, w, h, x + ring * a.cos(), y + ring * a.sin()) {
                                p = Some(p.map_or(v, |q: f64| q.min(v)));
                            }
                        }
                    }
                }
                if let Some(p) = p {
                    protect[j * grid.cols + i] = p.max(floor_z);
                }
            }
            expected[j * grid.cols + i] = expected_grid.as_ref().and_then(|g| sample(g, w, h, x, y));
        }
    }

    let mut surface = vec![0.0f64; n];
    for (idx, sv) in surface.iter_mut().enumerate() {
        let (x, y) = grid.center(idx % grid.cols, idx / grid.cols);
        if !in_stock(x, y) {
            *sv = -th; // no board here: the spoilboard top
        }
    }
    let mut worst_gouge = vec![0.0f64; n];
    let mut gouge_line = vec![0usize; n];

    // Earlier per-tool files cut first (their segments carry line 0); then this file.
    let mut parsed = Parsed { segs: Vec::new(), unverifiable: Vec::new() };
    for (k, g) in job.preceding_gcode.iter().enumerate() {
        let p = parse_gcode(job, g);
        parsed.segs.extend(p.segs.into_iter().map(|mut sg| {
            sg.line = 0;
            sg
        }));
        parsed.unverifiable.extend(p.unverifiable.into_iter().map(|mut f| {
            f.message = format!("(earlier file {}) {}", k + 1, f.message);
            f.line = 0;
            f
        }));
    }
    let main = parse_gcode(job, &job.gcode);
    let main_from = parsed.segs.len();
    parsed.segs.extend(main.segs);
    parsed.unverifiable.extend(main.unverifiable);
    let tools: Vec<Footprint> = job.tools.iter().map(|t| footprint(t, grid.cell_x, grid.cell_y)).collect();
    let mut findings: Vec<Finding> = parsed.unverifiable.clone();
    let mut rapid_hits: Vec<Finding> = Vec::new();
    let mut shank_hits: Vec<Finding> = Vec::new();
    let mut clamp_hits: Vec<Finding> = Vec::new();
    let mut cut_len = 0.0;
    let mut reported_rapid_lines = std::collections::HashSet::new();
    let mut reported_shank_lines = std::collections::HashSet::new();
    let mut reported_clamp_lines = std::collections::HashSet::new();
    let mut spindle_hits: Vec<Finding> = Vec::new();
    let mut reported_spindle_lines = std::collections::HashSet::new();

    if job.tools.is_empty() {
        findings.push(Finding {
            kind: "no_tools".into(),
            line: 0,
            x_mm: 0.0,
            y_mm: 0.0,
            amount_mm: 0.0,
            message: "No tools supplied: nothing can be verified".into(),
        });
    }

    for (si, seg) in parsed.segs.iter().enumerate() {
        let is_main = si >= main_from;
        let Some(fp) = tools.get(seg.tool) else { continue };
        let spec = &job.tools[seg.tool];
        let d = [seg.to[0] - seg.from[0], seg.to[1] - seg.from[1], seg.to[2] - seg.from[2]];
        let len_xy = d[0].hypot(d[1]);
        if seg.kind == MoveType::Feed {
            cut_len += (len_xy * len_xy + d[2] * d[2]).sqrt();
        }
        let step = cell.min(grid.cell_x).min(grid.cell_y) * 0.5;
        let samples = ((len_xy / step).ceil() as usize).max(1);

        // Clamp check on the whole segment (sampled), including rapids above the stock.
        for (ci, c) in job.clamps.iter().enumerate() {
            if !is_main || reported_clamp_lines.contains(&(seg.line, ci)) {
                continue;
            }
            for k in 0..=samples {
                let t = k as f64 / samples as f64;
                let (x, y, z) = (seg.from[0] + d[0] * t, seg.from[1] + d[1] * t, seg.from[2] + d[2] * t);
                if z >= c.height_above_stock_mm {
                    continue;
                }
                let dx = (c.x_min_mm - x).max(0.0).max(x - c.x_max_mm);
                let dy = (c.y_min_mm - y).max(0.0).max(y - c.y_max_mm);
                if dx.hypot(dy) < fp.radius {
                    reported_clamp_lines.insert((seg.line, ci));
                    clamp_hits.push(Finding {
                        kind: "clamp_collision".into(),
                        line: seg.line,
                        x_mm: x,
                        y_mm: y,
                        amount_mm: c.height_above_stock_mm - z,
                        message: format!(
                            "Tool passes {:.1} mm below the top of clamp '{}'",
                            c.height_above_stock_mm - z,
                            if c.name.is_empty() { "clamp" } else { &c.name }
                        ),
                    });
                    break;
                }
            }
        }

        // Material removal: nothing happens while the tip is above the stock top.
        if seg.from[2] >= 0.0 && seg.to[2] >= 0.0 {
            continue;
        }
        for k in 0..=samples {
            let t = k as f64 / samples as f64;
            let (x, y, z) = (seg.from[0] + d[0] * t, seg.from[1] + d[1] * t, seg.from[2] + d[2] * t);
            if z >= 0.0 {
                continue;
            }
            let ci = ((x - grid.x0) / grid.cell_x - 0.5).round() as i64;
            let cj = ((y - grid.y0) / grid.cell_y - 0.5).round() as i64;
            let (ox, oy) = (x - (grid.x0 + (ci as f64 + 0.5) * grid.cell_x), y - (grid.y0 + (cj as f64 + 0.5) * grid.cell_y));
            let mut rapid_depth = 0.0f64;
            let mut shank_depth = 0.0f64;
            let mut dead_spindle_depth = 0.0f64;
            for &(di, dj, min_h) in &fp.cells {
                // Since surface[idx] <= 0.0 everywhere, any cell whose lower-bound cutter height keeps zt >= 0.0 cannot cut.
                if z + min_h >= 0.0 {
                    break;
                }
                let (ii, jj) = (ci + di as i64, cj + dj as i64);
                if ii < 0 || jj < 0 || ii >= grid.cols as i64 || jj >= grid.rows as i64 {
                    continue;
                }
                // Exact height at this cell centre for the sub-cell tool position (zero trig!).
                let rdx = (di as f64) * grid.cell_x - ox;
                let rdy = (dj as f64) * grid.cell_y - oy;
                let Some(hh) = fp.cutter.height_at_sq(rdx * rdx + rdy * rdy) else { continue };
                let zt = z + hh;
                let idx = jj as usize * grid.cols + ii as usize;
                let s = surface[idx];
                if zt < s {
                    let removed = s - zt;
                    if seg.kind == MoveType::Rapid {
                        rapid_depth = rapid_depth.max(removed);
                    } else if !seg.spindle {
                        dead_spindle_depth = dead_spindle_depth.max(removed);
                    }
                    // Material higher than the flutes above the tip = the shank is rubbing.
                    let beyond = (s - z) - spec.flute_length_mm;
                    if beyond > 0.01 {
                        shank_depth = shank_depth.max(beyond);
                    }
                    surface[idx] = zt;
                    let g = protect[idx] - zt;
                    if g > worst_gouge[idx] {
                        worst_gouge[idx] = g;
                        gouge_line[idx] = seg.line;
                    }
                }
            }
            if is_main && dead_spindle_depth > 0.01 && reported_spindle_lines.insert(seg.line) {
                spindle_hits.push(Finding {
                    kind: "spindle_off_cut".into(),
                    line: seg.line,
                    x_mm: x,
                    y_mm: y,
                    amount_mm: dead_spindle_depth,
                    message: format!("Feeds {:.2} mm into material with the spindle stopped (M5 or S0)", dead_spindle_depth),
                });
            }
            if !is_main {
                continue;
            }
            if rapid_depth > 0.01 && reported_rapid_lines.insert(seg.line) {
                rapid_hits.push(Finding {
                    kind: "rapid_into_material".into(),
                    line: seg.line,
                    x_mm: x,
                    y_mm: y,
                    amount_mm: rapid_depth,
                    message: format!("Rapid (G0) move cuts {:.2} mm of material", rapid_depth),
                });
            }
            if shank_depth > 0.0 && reported_shank_lines.insert(seg.line) {
                shank_hits.push(Finding {
                    kind: "shank_contact".into(),
                    line: seg.line,
                    x_mm: x,
                    y_mm: y,
                    amount_mm: shank_depth,
                    message: format!(
                        "Cut is {:.2} mm deeper than T{}'s {:.1} mm flutes: the shank rubs",
                        shank_depth, spec.tool_number, spec.flute_length_mm
                    ),
                });
            }
        }
    }

    // ── Aggregate gouges and leftovers ──
    let cell_area = grid.cell_x * grid.cell_y;
    let (mut max_gouge, mut gouge_cells) = (0.0f64, 0usize);
    let (mut max_left, mut left_cells) = (0.0f64, 0usize);
    let mut gouge_list: Vec<(f64, usize)> = Vec::new();
    let mut left_list: Vec<(f64, usize)> = Vec::new();
    for idx in 0..n {
        if worst_gouge[idx] > gouge_tol {
            gouge_cells += 1;
            max_gouge = max_gouge.max(worst_gouge[idx]);
            gouge_list.push((worst_gouge[idx], idx));
        }
        if let Some(e) = expected[idx] {
            let l = surface[idx] - e;
            if l > left_tol {
                left_cells += 1;
                max_left = max_left.max(l);
                left_list.push((l, idx));
            }
        }
    }
    gouge_list.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    left_list.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    // Report distinct places: skip cells within 2 mm of one already reported.
    let pick = |list: &[(f64, usize)], max: usize| -> Vec<(f64, usize)> {
        let mut out: Vec<(f64, usize)> = Vec::new();
        for &(v, idx) in list {
            let (x, y) = grid.center(idx % grid.cols, idx / grid.cols);
            if out.iter().all(|&(_, o)| {
                let (ox, oy) = grid.center(o % grid.cols, o / grid.cols);
                (ox - x).hypot(oy - y) > 2.0
            }) {
                out.push((v, idx));
                if out.len() >= max {
                    break;
                }
            }
        }
        out
    };
    for (v, idx) in pick(&gouge_list, 15) {
        let (x, y) = grid.center(idx % grid.cols, idx / grid.cols);
        findings.push(Finding {
            kind: "gouge".into(),
            line: gouge_line[idx],
            x_mm: x,
            y_mm: y,
            amount_mm: v,
            message: format!("Cuts {:.3} mm into the design at X{:.1} Y{:.1}", v, x, y),
        });
    }
    for (v, idx) in pick(&left_list, 10) {
        let (x, y) = grid.center(idx % grid.cols, idx / grid.cols);
        findings.push(Finding {
            kind: "leftover".into(),
            line: 0,
            x_mm: x,
            y_mm: y,
            amount_mm: v,
            message: format!("{:.2} mm of material left above the design at X{:.1} Y{:.1}", v, x, y),
        });
    }
    let n_rapid = rapid_hits.len();
    let n_shank = shank_hits.len();
    let n_clamp = clamp_hits.len();
    let n_spindle = spindle_hits.len();
    for mut list in [spindle_hits, rapid_hits, shank_hits, clamp_hits] {
        list.sort_by(|a, b| b.amount_mm.partial_cmp(&a.amount_mm).unwrap());
        findings.extend(list.into_iter().take(10));
    }
    let unverifiable = parsed.unverifiable.len();
    findings.truncate(50);

    let passed = gouge_cells == 0
        && n_rapid == 0
        && n_shank == 0
        && n_clamp == 0
        && n_spindle == 0
        && unverifiable == 0
        && !job.tools.is_empty();
    let summary = if passed {
        format!(
            "PASS — no gouges over {:.2} mm, no rapids into material, no shank rubbing, no clamp hits ({} moves checked at {:.2} mm resolution){}",
            gouge_tol,
            parsed.segs.len(),
            cell,
            if left_cells > 0 {
                format!("; note: {:.0} mm² left up to {:.2} mm above the design", left_cells as f64 * cell_area, max_left)
            } else {
                String::new()
            }
        )
    } else {
        let mut parts = Vec::new();
        if gouge_cells > 0 {
            parts.push(format!("gouges up to {:.2} mm over {:.0} mm²", max_gouge, gouge_cells as f64 * cell_area));
        }
        if n_rapid > 0 {
            parts.push(format!("{} rapid(s) into material", n_rapid));
        }
        if n_shank > 0 {
            parts.push(format!("{} move(s) deeper than the flutes", n_shank));
        }
        if n_clamp > 0 {
            parts.push(format!("{} clamp collision(s)", n_clamp));
        }
        if n_spindle > 0 {
            parts.push(format!("{} cut(s) with the spindle stopped", n_spindle));
        }
        if unverifiable > 0 {
            let first = parsed.unverifiable.first().map(|f| format!(" (first: {})", f.message)).unwrap_or_default();
            parts.push(format!("{} problem(s) that can't be verified{}", unverifiable, first));
        }
        if job.tools.is_empty() {
            parts.push("no tools supplied".into());
        }
        format!("FAIL — {}", parts.join(", "))
    };

    let carved_surface = job.return_surface_max_dim.map(|req_max| {
        use base64::Engine;
        let max_dim = req_max.clamp(64, 2048);
        let mx_u = mx as usize;
        let my_u = my as usize;
        let inner_cols = cols_in as usize;
        let inner_rows = rows_in as usize;
        let scale = (max_dim as f64 / inner_cols.max(inner_rows).max(1) as f64).min(1.0);
        let out_cols = ((inner_cols as f64 * scale).round() as usize).max(2).min(inner_cols);
        let out_rows = ((inner_rows as f64 * scale).round() as usize).max(2).min(inner_rows);
        let mut bytes = Vec::with_capacity(out_cols * out_rows * 4);
        for oj in 0..out_rows {
            let src_y = if out_rows <= 1 {
                0.0
            } else {
                oj as f64 * (inner_rows - 1) as f64 / (out_rows - 1) as f64
            };
            let j0 = (src_y.floor() as usize).min(inner_rows - 1);
            let j1 = (j0 + 1).min(inner_rows - 1);
            let fy = src_y - j0 as f64;
            for oi in 0..out_cols {
                let src_x = if out_cols <= 1 {
                    0.0
                } else {
                    oi as f64 * (inner_cols - 1) as f64 / (out_cols - 1) as f64
                };
                let i0 = (src_x.floor() as usize).min(inner_cols - 1);
                let i1 = (i0 + 1).min(inner_cols - 1);
                let fx = src_x - i0 as f64;
                let s00 = surface[(my_u + j0) * grid.cols + (mx_u + i0)];
                let s10 = surface[(my_u + j0) * grid.cols + (mx_u + i1)];
                let s01 = surface[(my_u + j1) * grid.cols + (mx_u + i0)];
                let s11 = surface[(my_u + j1) * grid.cols + (mx_u + i1)];
                let z = (s00 * (1.0 - fx) + s10 * fx) * (1.0 - fy)
                    + (s01 * (1.0 - fx) + s11 * fx) * fy;
                bytes.extend_from_slice(&(z as f32).to_le_bytes());
            }
        }
        ZGrid {
            cols: out_cols,
            rows: out_rows,
            data: Vec::new(),
            data_b64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
        }
    });

    VerifyReport {
        passed,
        gcode_sha256: sha256_hex(&job.gcode),
        cell_mm: cell,
        effective_lateral_tolerance_mm: lat,
        max_gouge_mm: max_gouge,
        gouge_area_mm2: gouge_cells as f64 * cell_area,
        max_leftover_mm: max_left,
        leftover_area_mm2: left_cells as f64 * cell_area,
        rapid_violations: n_rapid,
        shank_contacts: n_shank,
        clamp_collisions: n_clamp,
        unverifiable_moves: unverifiable,
        moves: parsed.segs.len(),
        cutting_length_mm: cut_len,
        findings,
        summary,
        carved_surface,
    }
}

/// Multi-core pure-G-code material-removal simulator for high-resolution 3D previewing.
/// Uses the exact same G-code parser and exact cutter profiles as `verify()`, parallelized across
/// horizontal stock strips via Rayon so ~1M–2M pixel HQ/Ultra previews finish in ~0.5–2 seconds.
pub fn simulate_preview(job: &VerifyJob) -> VerifyReport {
    use base64::Engine;
    use rayon::prelude::*;

    let max_dim = job.return_surface_max_dim.unwrap_or(1024).clamp(64, 2048);
    let (w, h) = (job.stock.width_mm.max(1.0), job.stock.height_mm.max(1.0));
    let default_cell = (w.max(h) / max_dim as f64).max(0.05);
    let area_cell = (w * h / MAX_CELLS as f64).sqrt();
    let cell = job.cell_mm.unwrap_or(default_cell).max(0.05).max(area_cell);
    if let Err(why) = validate(job) {
        return failed_report(job, cell, why);
    }

    let cols = (w / cell).ceil().max(2.0).min(max_dim as f64) as usize;
    let rows = (h / cell).ceil().max(2.0).min(max_dim as f64) as usize;
    let cell_x = w / cols as f64;
    let cell_y = h / rows as f64;

    let mut segs: Vec<Seg> = Vec::new();
    for g in &job.preceding_gcode {
        segs.extend(parse_gcode(job, g).segs);
    }
    let main = parse_gcode(job, &job.gcode);
    segs.extend(main.segs);
    let total_moves = segs.len();

    let tools: Vec<Footprint> = job.tools.iter().map(|t| footprint(t, cell_x, cell_y)).collect();
    let mut cut_len = 0.0f64;
    // Keep only segments that actually descend below Z=0 and precompute their Y bounds for strip culling.
    struct ActiveSeg {
        from: [f64; 3],
        to: [f64; 3],
        tool: usize,
        y_min: f64,
        y_max: f64,
        samples: usize,
    }
    let step = cell_x.min(cell_y) * 0.5;
    let mut active: Vec<ActiveSeg> = Vec::with_capacity(segs.len());
    for seg in &segs {
        let dx = seg.to[0] - seg.from[0];
        let dy = seg.to[1] - seg.from[1];
        let dz = seg.to[2] - seg.from[2];
        let len_xy = dx.hypot(dy);
        if seg.kind == MoveType::Feed {
            cut_len += (len_xy * len_xy + dz * dz).sqrt();
        }
        if seg.from[2] >= 0.0 && seg.to[2] >= 0.0 {
            continue;
        }
        let Some(fp) = tools.get(seg.tool) else { continue };
        let pad = fp.radius + cell_x.max(cell_y);
        let y_min = seg.from[1].min(seg.to[1]) - pad;
        let y_max = seg.from[1].max(seg.to[1]) + pad;
        if y_max < 0.0 || y_min > h {
            continue;
        }
        let x_min = seg.from[0].min(seg.to[0]) - pad;
        let x_max = seg.from[0].max(seg.to[0]) + pad;
        if x_max < 0.0 || x_min > w {
            continue;
        }
        let samples = ((len_xy / step).ceil() as usize).max(1);
        active.push(ActiveSeg {
            from: seg.from,
            to: seg.to,
            tool: seg.tool,
            y_min,
            y_max,
            samples,
        });
    }

    let strip_rows = 32usize;
    let mut surface = vec![0.0f32; cols * rows];
    surface
        .par_chunks_mut(strip_rows * cols)
        .enumerate()
        .for_each(|(strip_idx, chunk)| {
            let row0 = strip_idx * strip_rows;
            let local_rows = chunk.len() / cols;
            let row1 = row0 + local_rows;
            let band_y0 = row0 as f64 * cell_y;
            let band_y1 = row1 as f64 * cell_y;

            for seg in &active {
                if seg.y_max < band_y0 || seg.y_min > band_y1 {
                    continue;
                }
                let fp = &tools[seg.tool];
                let d0 = seg.to[0] - seg.from[0];
                let d1 = seg.to[1] - seg.from[1];
                let d2 = seg.to[2] - seg.from[2];
                let inv_s = 1.0 / seg.samples as f64;
                let r_pad = fp.radius + cell_y;

                for k in 0..=seg.samples {
                    let t = k as f64 * inv_s;
                    let z = seg.from[2] + d2 * t;
                    if z >= 0.0 {
                        continue;
                    }
                    let y = seg.from[1] + d1 * t;
                    if y + r_pad < band_y0 || y - r_pad > band_y1 {
                        continue;
                    }
                    let x = seg.from[0] + d0 * t;
                    let ci = (x / cell_x - 0.5).round() as i64;
                    let cj = (y / cell_y - 0.5).round() as i64;
                    let ox = x - (ci as f64 + 0.5) * cell_x;
                    let oy = y - (cj as f64 + 0.5) * cell_y;

                    for &(di, dj, min_h) in &fp.cells {
                        if z + min_h >= 0.0 {
                            break;
                        }
                        let jj = cj + dj as i64;
                        if jj < row0 as i64 || jj >= row1 as i64 {
                            continue;
                        }
                        let ii = ci + di as i64;
                        if ii < 0 || ii >= cols as i64 {
                            continue;
                        }
                        let rdx = (di as f64) * cell_x - ox;
                        let rdy = (dj as f64) * cell_y - oy;
                        let Some(hh) = fp.cutter.height_at_sq(rdx * rdx + rdy * rdy) else { continue };
                        let zt = (z + hh) as f32;
                        let local_idx = (jj as usize - row0) * cols + ii as usize;
                        if zt < chunk[local_idx] {
                            chunk[local_idx] = zt;
                        }
                    }
                }
            }
        });

    let mut bytes = Vec::with_capacity(surface.len() * 4);
    for z in &surface {
        bytes.extend_from_slice(&z.to_le_bytes());
    }
    let carved_surface = Some(ZGrid {
        cols,
        rows,
        data: Vec::new(),
        data_b64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
    });

    VerifyReport {
        passed: false, // Preview-only: never represents a Start-gate safety verification pass
        gcode_sha256: sha256_hex(&job.gcode),
        cell_mm: cell_x.max(cell_y),
        effective_lateral_tolerance_mm: 0.0,
        max_gouge_mm: 0.0,
        gouge_area_mm2: 0.0,
        max_leftover_mm: 0.0,
        leftover_area_mm2: 0.0,
        rapid_violations: 0,
        shank_contacts: 0,
        clamp_collisions: 0,
        unverifiable_moves: main.unverifiable.len(),
        moves: total_moves,
        cutting_length_mm: cut_len,
        findings: Vec::new(),
        summary: format!(
            "Pure G-code preview ({}×{} at {:.2} mm/px, {} moves)",
            cols,
            rows,
            cell_x.max(cell_y),
            total_moves
        ),
        carved_surface,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat(d: f64) -> CutterSpec {
        CutterSpec { tool_number: 1, kind: CutterKind::FlatEndmill, diameter_mm: d, flute_length_mm: 20.0, name: String::new() }
    }
    fn stock() -> StockSpec {
        StockSpec { width_mm: 40.0, height_mm: 40.0, thickness_mm: 19.0, origin: "top_front_left".into() }
    }
    /// Protection: a raised square island x,y in [15,25] must stay at Z=0; elsewhere may go to -5.
    fn island() -> ZGrid {
        let (c, r) = (200, 200);
        let mut data = vec![Some(-5.0); c * r];
        for j in 0..r {
            for i in 0..c {
                let (x, y) = ((i as f64 + 0.5) * 0.2, (j as f64 + 0.5) * 0.2);
                if (15.0..=25.0).contains(&x) && (15.0..=25.0).contains(&y) {
                    data[j * c + i] = Some(0.0);
                }
            }
        }
        ZGrid { cols: c, rows: r, data, data_b64: None }
    }
    fn job(g: &str) -> VerifyJob {
        VerifyJob {
            gcode: format!("M3 S10000\n{}", g),
            stock: stock(),
            tools: vec![flat(6.0)],
            protect: Some(island()),
            expected: None,
            clamps: vec![],
            cell_mm: Some(0.1),
            gouge_tolerance_mm: None,
            lateral_tolerance_mm: None,
            preceding_gcode: vec![],
            leftover_tolerance_mm: None,
            spoilboard_allowance_mm: None,
            return_surface_max_dim: None,
        }
    }

    #[test]
    fn returns_carved_surface_from_pure_gcode() {
        let mut j = job("G0 Z5\nG0 X5 Y20\nG1 Z-4 F300\nG1 X35 Y20 F800\nG0 Z5");
        j.protect = None;
        j.cell_mm = Some(0.25);
        j.return_surface_max_dim = Some(160);
        let r = verify(&j);
        let surf = r.carved_surface.expect("carved_surface returned").normalized().expect("valid b64");
        assert_eq!(surf.cols, 160);
        assert_eq!(surf.rows, 160);
        // Middle of trench (X=20, Y=20 -> col 80, row 80) must be carved to -4.0 mm
        let z_mid = surf.data[80 * surf.cols + 80].unwrap();
        assert!((z_mid - (-4.0)).abs() < 0.05, "expected -4.0 in trench, got {}", z_mid);
        // Corner (X=2, Y=2 -> col 8, row 8) must remain untouched at 0.0 mm
        let z_corner = surf.data[8 * surf.cols + 8].unwrap();
        assert!(z_corner.abs() < 1e-4, "expected 0.0 outside trench, got {}", z_corner);

        // Multi-core simulate_preview must match verify() on the same pure G-code
        let rp = simulate_preview(&j);
        let sp = rp.carved_surface.expect("preview carved_surface").normalized().expect("valid preview b64");
        assert_eq!((sp.cols, sp.rows), (160, 160));
        assert!((sp.data[80 * sp.cols + 80].unwrap() - (-4.0)).abs() < 0.05);
        assert!(sp.data[8 * sp.cols + 8].unwrap().abs() < 1e-4);
    }

    #[test]
    fn cutter_profiles() {
        let b = CutterSpec { kind: CutterKind::BallNose, ..flat(6.0) };
        assert!((cutter_height_at(&b, 3.0).unwrap() - 3.0).abs() < 1e-9);
        let v = CutterSpec { kind: CutterKind::VBit { included_angle_deg: 90.0 }, ..flat(12.0) };
        assert!((cutter_height_at(&v, 2.0).unwrap() - 2.0).abs() < 1e-9);
        let t = CutterSpec { kind: CutterKind::TaperedBallNose { tip_radius_mm: 0.5, side_angle_deg: 5.0 }, ..flat(6.35) };
        let h_tip = cutter_height_at(&t, 0.0).unwrap();
        let h_edge = cutter_height_at(&t, 3.0).unwrap();
        assert!(h_tip.abs() < 1e-9 && h_edge > 19.9, "taper rises to the flute top: {}", h_edge);
        assert!(cutter_height_at(&t, 3.3).is_none());
    }

    #[test]
    fn clean_path_passes_and_tool_edge_touching_the_island_is_fine() {
        // Tool edge runs exactly along x = 15 (centre at 12): no gouge.
        let g = "G90 G21\nG0 Z5\nG0 X12 Y5\nG1 Z-3 F300\nG1 Y35 F1000\nG0 Z5\n";
        let r = verify(&job(g));
        assert!(r.passed, "{}", r.summary);
        assert!(r.cutting_length_mm > 30.0);
    }

    #[test]
    fn gouge_between_end_points_is_caught_with_its_line() {
        // Both end points are clear of the island, but the straight move between them crosses it.
        let g = "G90 G21\nG0 Z5\nG0 X5 Y20\nG1 Z-2 F300\nG1 X35 Y20 F1000\nG0 Z5\n";
        let r = verify(&job(g));
        assert!(!r.passed);
        assert!((r.max_gouge_mm - 2.0).abs() < 0.05, "{}", r.max_gouge_mm);
        let f = r.findings.iter().find(|f| f.kind == "gouge").unwrap();
        assert_eq!(f.line, 6); // +1: the test helper prepends M3
    }

    #[test]
    fn corner_clip_by_tool_radius_is_caught() {
        // Centre passes 2 mm from the island corner: a 6 mm tool clips ~1 mm into it.
        let g = "G90\nG0 Z5\nG0 X13 Y5\nG1 Z-1 F300\nG1 X13 Y35\nG0 Z5\n";
        let r = verify(&job(g));
        assert!(!r.passed && r.max_gouge_mm > 0.9, "{}", r.summary);
    }

    #[test]
    fn rapid_into_material_and_shank_contact_and_clamp() {
        let mut j = job("G90\nG0 X5 Y5 Z5\nG0 Z-1\nG0 Z5\n");
        j.protect = None;
        let r = verify(&j);
        assert_eq!(r.rapid_violations, 1, "{}", r.summary);

        let mut j = job("G90\nG0 X5 Y5 Z5\nG1 Z-25 F100\nG0 Z5\n");
        j.protect = None;
        j.spoilboard_allowance_mm = Some(10.0);
        let r = verify(&j);
        assert_eq!(r.shank_contacts, 1, "{}", r.summary);

        let mut j = job("G90\nG0 Z5\nG0 X5 Y5\nG0 X35 Y5\n");
        j.protect = None;
        j.clamps = vec![ClampBox { x_min_mm: 18.0, y_min_mm: 0.0, x_max_mm: 22.0, y_max_mm: 4.0, height_above_stock_mm: 12.0, name: "front".into() }];
        let r = verify(&j);
        assert_eq!(r.clamp_collisions, 1, "rapid at Z5 sweeps through a 12 mm clamp: {}", r.summary);
    }

    #[test]
    fn origins_inches_relative_and_arcs() {
        // top_center: X0 Y0 is the middle of the stock = the island. Plunging there must gouge.
        let mut j = job("G90\nG0 Z5\nG0 X0 Y0\nG1 Z-1 F100\nG0 Z5\n");
        j.stock.origin = "top_center".into();
        assert!(!verify(&j).passed);
        // Inches + relative: 0.2 in = 5.08 mm from the corner, outside the island.
        let j = job("G20 G90\nG0 Z0.2\nG0 X0.2 Y0.2\nG91\nG1 Z-0.24 F10\nG90\nG0 Z0.2\n");
        let r = verify(&j);
        assert!(r.passed, "{}", r.summary);
        // A full circle of radius 8 around the island centre crosses it (island half-size 5 + tool 3 > 8? 8 < 5*sqrt2+3).
        let j = job("G90\nG0 Z5\nG0 X28 Y20\nG1 Z-1 F100\nG2 X28 Y20 I-8 J0\nG0 Z5\n");
        let r = verify(&j);
        assert!(!r.passed, "circle clips the island corners: {}", r.summary);
        let f = r.findings.iter().find(|f| f.kind == "gouge").unwrap();
        assert_eq!(f.line, 6); // +1: the test helper prepends M3
    }

    #[test]
    fn leftover_is_reported_against_expected() {
        let mut j = job("G90\nG0 Z5\nG0 X5 Y5\nG1 Z-1 F100\nG1 X10\nG0 Z5\n");
        j.protect = None;
        j.expected = Some(ZGrid { cols: 1, rows: 1, data: vec![Some(-1.0)], data_b64: None });
        let r = verify(&j);
        assert!(r.passed);
        assert!(r.max_leftover_mm > 0.9 && r.leftover_area_mm2 > 1000.0, "{:?}", r.max_leftover_mm);
    }

    #[test]
    fn unknown_position_and_g53_are_flagged() {
        let mut j = job("G90\nG1 Z-1 F100\n");
        j.protect = None;
        let r = verify(&j);
        assert_eq!(r.unverifiable_moves, 1);
        let mut j = job("G90\nG0 X5 Y5 Z5\nG53 G0 Z0\nG0 X10\nG1 Z-1 F100\nG0 Z5\n");
        j.protect = None;
        assert!(verify(&j).passed, "G53 Z-only retract is safe");
    }

    fn unprotected(g: &str) -> VerifyJob {
        let mut j = job(g);
        j.protect = None;
        j.tools.push(CutterSpec { tool_number: 4, kind: CutterKind::BallNose, ..flat(6.0) });
        j
    }

    /// Regressions from Gemini's review: each of these crashes a real machine and must FAIL.
    #[test]
    fn perimeter_cutout_outside_the_board_is_checked() {
        let st = stock();
        let (w, h, t) = (st.width_mm, st.height_mm, st.thickness_mm);
        // 6 mm bit running round the outside of the board (centre 3.2 mm out), through by 0.5 mm: fine.
        let ring = |z: f64| {
            format!(
                "G90 G0 X-3.2 Y-3.2 Z5\nG1 Z{z} F200\nG1 X{a} Y-3.2\nG1 X{a} Y{b}\nG1 X-3.2 Y{b}\nG1 X-3.2 Y-3.2\nG0 Z5\n",
                a = w + 3.2,
                b = h + 3.2
            )
        };
        let ok = verify(&unprotected(&format!("T1\nM3 S10000\n{}", ring(-t - 0.5))));
        assert!(ok.passed, "through-cut within the spoilboard allowance: {}", ok.summary);
        // 4 mm into the spoilboard outside the board: must fail even though no board cell is touched.
        let deep = verify(&unprotected(&format!("T1\nM3 S10000\n{}", ring(-t - 4.0))));
        assert!(!deep.passed && deep.max_gouge_mm > 2.5, "spoilboard over-cut outside the board: {}", deep.summary);
        // A rapid at cut depth outside the board hits the spoilboard.
        let rapid = verify(&unprotected(&format!("T1\nM3 S10000\nG90 G0 X-5 Y-5 Z5\nG1 Z{} F200\nG0 X-5 Y{}\n", -t - 0.5, h + 5.0)));
        assert!(!rapid.passed, "rapid through the spoilboard: {}", rapid.summary);
    }

    #[test]
    fn machine_crashing_patterns_fail_closed() {
        let cases = [
            ("G53 below the top", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG53 G0 Z-100\n"),
            ("G28 through the part", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-5 F100\nG28 X20 Y20 Z-5\n"),
            ("G92 shift", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG92 Z50\nG1 Z10 F100\n"),
            ("G10 L20 mid-file", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG10 L20 P1 Z50\nG1 Z10 F100\n"),
            ("G55 offset", "T1\nM3 S10000\nG55 G90 G0 X5 Y5 Z5\nG1 Z-1 F100\n"),
            ("spindle off", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nM5\nG1 Z-5 F500\nG0 Z5\n"),
            ("S0", "T1\nM3 S0\nG90 G0 X5 Y5 Z5\nG1 Z-5 F500\nG0 Z5\n"),
            ("G18 arc plunging in XZ", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-1 F100\nG18 G2 X15 Z-2 I5 K0\n"),
            ("G19 arc", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-1 F100\nG19 G3 Y15 Z-1 J5 K0\n"),
            ("G91 G53 retract", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG91 G53 G0 Z0\nG90 G0 X10\n"),
            ("manual tool change", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-2 F100\nG0 Z5\nM5\nM0\nT4\nM3 S10000\nG0 X20 Y20\nG1 Z-2\nG0 Z5\n"),
        ];
        for (name, g) in cases {
            let r = verify(&unprotected(g));
            assert!(!r.passed, "{} must fail: {}", name, r.summary);
        }
        // Legitimate patterns still pass.
        let ok = [
            ("G53 Z0 retract", "T1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-1 F100\nG53 G0 Z0\nG0 X10\n"),
            ("T M6 tool change", "T1 M6\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-1 F100\nG0 Z5\nT4 M6\nM3 S10000\nG0 X20 Y20\nG1 Z-1\nG0 Z5\n"),
            ("G54 and G28.1", "G54\nG28.1\nT1\nM3 S10000\nG90 G0 X5 Y5 Z5\nG1 Z-1 F100\nG0 Z5\n"),
        ];
        for (name, g) in ok {
            let r = verify(&unprotected(g));
            assert!(r.passed, "{} should pass: {}", name, r.summary);
        }
    }

    #[test]
    fn earlier_files_are_simulated_first_and_limits_hold() {
        // Finishing alone plunges 15 mm into fresh stock (shank rubs with 10 mm flutes) ...
        let mut j = unprotected("T1\nM3 S10000\nG90 G0 X20 Y20 Z5\nG1 Z-15 F100\nG0 Z5\n");
        j.tools[0].flute_length_mm = 10.0;
        j.spoilboard_allowance_mm = Some(5.0);
        assert!(!verify(&j).passed);
        // ... but after a roughing file cleared that spot it is fine.
        j.preceding_gcode = vec!["T1\nM3 S10000\nG90 G0 X20 Y20 Z5\nG1 Z-8 F100\nG1 Z-12\nG0 Z5\n".into()];
        let r = verify(&j);
        assert_eq!(r.shank_contacts, 0, "{}", r.summary);
        // Absurd resolution on a big board is coarsened, not allowed to exhaust memory.
        let mut big = unprotected("T1\nM3 S10000\nG0 X5 Y5 Z5\n");
        big.stock.width_mm = 1220.0;
        big.stock.height_mm = 1220.0;
        big.cell_mm = Some(0.02);
        assert!(verify(&big).cell_mm >= 0.24);
        // Oversized or inconsistent grids are refused.
        let mut bad = unprotected("T1\n");
        bad.protect = Some(ZGrid { cols: 100_000, rows: 100_000, data: vec![], data_b64: None });
        assert!(validate(&bad).is_err());
        // Compact base64 grids decode to the same values.
        use base64::Engine;
        let vals: Vec<u8> = [-1.0f32, f32::NAN].iter().flat_map(|v| v.to_le_bytes()).collect();
        let g = ZGrid { cols: 2, rows: 1, data: vec![], data_b64: Some(base64::engine::general_purpose::STANDARD.encode(vals)) };
        assert_eq!(g.normalized().unwrap().data, vec![Some(-1.0), None]);
    }
}
