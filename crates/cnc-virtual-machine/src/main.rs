//! CarveForge Software CNC — GRBL 1.1h firmware emulator for hardware-free end-to-end testing.
//!
//! Listens on TCP `127.0.0.1:7411` (override with `CARVEFORGE_VIRTUAL_CNC_ADDR`) and models the parts of
//! GRBL 1.1h a sender depends on:
//!   - **Timed motion** through a 15-block planner: moves run at the programmed feed (G0 at the rapid rate),
//!     `ok` is withheld while the planner is full, and status reports `Run` / `Jog` / `Hold:0` / `Idle`
//!     with the live interpolated position. `CARVEFORGE_VIRTUAL_CNC_SPEEDUP=10` runs motion 10× faster.
//!   - **Real-time commands**: `?`, `!` (feed hold; cancels a jog), `~`, `0x18` soft reset, `0x85` jog cancel,
//!     feed `0x90–0x94`, rapid `0x95–0x97`, spindle `0x99–0x9D` overrides.
//!   - **Buffer-synchronising commands** (`G10`, `G38.x`, `G28/30`, `M0`, `M2/M30`, `$H`) wait for the
//!     planner to empty; `M0` pauses the program into `Hold:0` until `~`.
//!   - **Status** `MPos` + `WCO` + `Ov` (factory `$10=1`), `Bf` planner/RX availability, `FS` live feed/spindle.
//!   - **Errors and alarms** with GRBL codes: `error:1/2/3/8/9/11/15/20/22/26`, `ALARM:2/3/4/5`.
//!     Soft reset and alarms flush the planner and RX buffer and restore parser defaults (G90, G21, G0, G54).
//!   - Word parsing without spaces (`G1X10Y5F600`), comments `( )` and `;`, G20 inches.
//!
//! Not emulated (rejected with `error:20` so tests fail loudly rather than silently): G92, G93 inverse time,
//! cutter compensation, canned cycles, axes beyond XYZ. Arcs (G2/G3) are accepted and run as straight
//! lines to their end point. Acceleration is not modelled (moves start and stop at full feed).

use std::{
    collections::VecDeque,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const PLANNER_BLOCKS: usize = 15;
const RX_BUFFER_BYTES: usize = 128;
/// GRBL's LINE_BUFFER_SIZE is 80: a line longer than 79 characters (after removing spaces/comments) is error:11.
const MAX_LINE_CHARS: usize = 79;
const RAPID_MM_MIN: f64 = 5000.0;
const BANNER: &str = "\r\nGrbl 1.1h ['$' for help]\r\n";

#[derive(Debug, Clone)]
enum Block {
    Move { target: [f64; 3], feed: f64, rapid: bool, jog: bool },
    Dwell(f64),
    /// M0 program pause: enters Hold:0 when reached.
    Pause,
    Spindle(u32),
    /// G38.x: moves toward `target_z` at `feed` and stops where the probe touches the surface.
    Probe { target_z: f64, feed: f64 },
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum ProbeState {
    Running,
    Done { hit: bool },
}

/// Result of offering a line to the firmware.
#[derive(Debug, PartialEq)]
pub enum Submit {
    /// Line consumed; send this text back.
    Reply(String),
    /// Planner full or the line needs an empty buffer: try again later (GRBL withholds `ok`).
    Wait,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Motion {
    Rapid,
    Linear,
    None,
}

#[derive(Debug, Clone)]
struct Modal {
    absolute: bool,
    inches: bool,
    motion: Motion,
    feed: Option<f64>, // mm/min
    wcs: usize,        // 0 = G54 .. 5 = G59
    spindle_on: bool,
    spindle_s: u32,
}

impl Default for Modal {
    fn default() -> Self {
        Self { absolute: true, inches: false, motion: Motion::Rapid, feed: None, wcs: 0, spindle_on: false, spindle_s: 0 }
    }
}

#[derive(Debug, Clone)]
pub struct VirtualGrblFirmware {
    pub mpos: [f64; 3],
    pub wcs_offsets: [[f64; 3]; 6],
    pub travel_mm: [f64; 3],
    pub soft_limits_enabled: bool,
    pub probe_surface_z_mm: f64,
    pub feed_override_pct: u32,
    pub rapid_override_pct: u32,
    pub spindle_override_pct: u32,
    pub alarm: bool,
    /// Limit alarms are critical in GRBL 1.1: nothing (not even `$X`) is processed until a soft reset.
    pub critical: bool,
    pub hold: bool,
    /// Incremented on every reset/alarm; lines received before it are discarded (RX buffer flush).
    pub epoch: u64,
    pub blocks_executed: u64,
    /// Lines lost because a sender overflowed the 128-byte RX buffer (must stay 0 for a correct sender).
    pub rx_overflows: u64,
    modal: Modal,
    queue: VecDeque<Block>,
    /// Machine position at the end of everything queued (what new moves are planned from).
    planned: [f64; 3],
    dwell_left: f64,
    spindle_rpm: u32,
    current_feed: f64,
    probe_state: Option<ProbeState>,
    /// Bytes waiting in the 128-byte serial RX buffer (shared with the connection reader), reported in `Bf`.
    pub rx_used: Arc<AtomicUsize>,
}

impl Default for VirtualGrblFirmware {
    fn default() -> Self {
        let start = [0.0, 0.0, 14.0];
        Self {
            mpos: start,
            wcs_offsets: [[0.0; 3]; 6],
            travel_mm: [1220.0, 1220.0, 150.0],
            soft_limits_enabled: true,
            probe_surface_z_mm: 0.0,
            feed_override_pct: 100,
            rapid_override_pct: 100,
            spindle_override_pct: 100,
            alarm: false,
            critical: false,
            hold: false,
            epoch: 0,
            blocks_executed: 0,
            rx_overflows: 0,
            modal: Modal::default(),
            queue: VecDeque::new(),
            planned: start,
            dwell_left: 0.0,
            spindle_rpm: 0,
            current_feed: 0.0,
            probe_state: None,
            rx_used: Arc::new(AtomicUsize::new(0)),
        }
    }
}

fn err(code: u32) -> Submit {
    Submit::Reply(format!("error:{}\r\n", code))
}
fn ok() -> Submit {
    Submit::Reply("ok\r\n".into())
}

/// Strips comments and whitespace and upper-cases, like GRBL's protocol layer does before parsing.
fn clean_line(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0usize;
    for ch in raw.chars() {
        match ch {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            ';' if depth == 0 => break,
            c if depth == 0 && !c.is_whitespace() => out.push(c.to_ascii_uppercase()),
            _ => {}
        }
    }
    out
}

/// Splits `G1X10.5Y-3F600` into `[('G',1.0),('X',10.5),('Y',-3.0),('F',600.0)]`.
fn parse_words(line: &str) -> Result<Vec<(char, f64)>, u32> {
    let b = line.as_bytes();
    let mut i = 0;
    let mut words = Vec::new();
    while i < b.len() {
        let letter = b[i] as char;
        if !letter.is_ascii_uppercase() {
            return Err(1); // expected command letter
        }
        i += 1;
        let start = i;
        if i < b.len() && (b[i] == b'-' || b[i] == b'+') {
            i += 1;
        }
        while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'.') {
            i += 1;
        }
        let num = &line[start..i];
        let v: f64 = num.parse().map_err(|_| 2u32)?; // bad number format
        words.push((letter, v));
    }
    Ok(words)
}

fn code_eq(v: f64, c: f64) -> bool {
    (v - c).abs() < 1e-6
}

impl VirtualGrblFirmware {
    pub fn state_name(&self) -> &'static str {
        if self.alarm {
            "Alarm"
        } else if self.hold {
            "Hold:0"
        } else if !self.queue.is_empty() || self.dwell_left > 0.0 {
            if matches!(self.queue.front(), Some(Block::Move { jog: true, .. })) {
                "Jog"
            } else {
                "Run"
            }
        } else {
            "Idle"
        }
    }

    fn wco(&self) -> [f64; 3] {
        self.wcs_offsets[self.modal.wcs]
    }

    pub fn wpos(&self) -> [f64; 3] {
        let w = self.wco();
        [self.mpos[0] - w[0], self.mpos[1] - w[1], self.mpos[2] - w[2]]
    }

    pub fn status_report(&self) -> String {
        let w = self.wco();
        format!(
            "<{}|MPos:{:.3},{:.3},{:.3}|Bf:{},{}|FS:{:.0},{}|WCO:{:.3},{:.3},{:.3}|Ov:{},{},{}>",
            self.state_name(),
            self.mpos[0],
            self.mpos[1],
            self.mpos[2],
            PLANNER_BLOCKS.saturating_sub(self.queue.len()),
            RX_BUFFER_BYTES.saturating_sub(self.rx_used.load(Ordering::SeqCst)),
            if self.state_name().starts_with("Hold") { 0.0 } else { self.current_feed },
            self.spindle_rpm * self.spindle_override_pct / 100,
            w[0],
            w[1],
            w[2],
            self.feed_override_pct,
            self.rapid_override_pct,
            self.spindle_override_pct
        )
    }

    /// Soft reset / alarm: flush planner + RX buffer, restore parser defaults. Work offsets persist (EEPROM).
    fn reset_core(&mut self) {
        self.queue.clear();
        self.probe_state = None;
        self.dwell_left = 0.0;
        self.hold = false;
        self.planned = self.mpos;
        self.modal = Modal { wcs: 0, ..Modal::default() };
        self.spindle_rpm = 0;
        self.current_feed = 0.0;
        self.feed_override_pct = 100;
        self.rapid_override_pct = 100;
        self.spindle_override_pct = 100;
        self.epoch += 1;
    }

    fn raise_alarm(&mut self, code: u32) -> String {
        self.reset_core();
        self.alarm = true;
        if matches!(code, 1 | 2) {
            self.critical = true;
            return format!("ALARM:{}\r\n[MSG:Reset to continue]\r\n", code);
        }
        format!("ALARM:{}\r\n", code)
    }

    fn cancel_jog(&mut self) {
        if matches!(self.queue.front(), Some(Block::Move { jog: true, .. })) {
            self.queue.retain(|b| !matches!(b, Block::Move { jog: true, .. }));
            self.planned = self.mpos;
            self.current_feed = 0.0;
        }
    }

    pub fn handle_realtime_byte(&mut self, b: u8) -> Option<String> {
        let adj = |v: &mut u32, d: i32| *v = (*v as i32 + d).clamp(10, 200) as u32;
        match b {
            b'?' => return Some(format!("{}\r\n", self.status_report())),
            b'!' => match self.state_name() {
                "Run" => self.hold = true,
                "Jog" => self.cancel_jog(),
                _ => {}
            },
            b'~' => self.hold = false,
            0x18 => {
                let in_motion = matches!(self.state_name(), "Run" | "Jog" | "Hold:0");
                let was_alarm = self.alarm;
                self.critical = false;
                self.reset_core();
                if in_motion {
                    // Position may be lost when stopping mid-move: GRBL locks out with ALARM:3.
                    self.alarm = true;
                    return Some(format!("ALARM:3\r\n{}[MSG:'$H'|'$X' to unlock]\r\n", BANNER));
                }
                self.alarm = was_alarm;
                return Some(if was_alarm {
                    format!("{}[MSG:'$H'|'$X' to unlock]\r\n", BANNER)
                } else {
                    BANNER.to_string()
                });
            }
            0x85 => self.cancel_jog(),
            0x90 => self.feed_override_pct = 100,
            0x91 => adj(&mut self.feed_override_pct, 10),
            0x92 => adj(&mut self.feed_override_pct, -10),
            0x93 => adj(&mut self.feed_override_pct, 1),
            0x94 => adj(&mut self.feed_override_pct, -1),
            0x95 => self.rapid_override_pct = 100,
            0x96 => self.rapid_override_pct = 50,
            0x97 => self.rapid_override_pct = 25,
            0x99 => self.spindle_override_pct = 100,
            0x9A => adj(&mut self.spindle_override_pct, 10),
            0x9B => adj(&mut self.spindle_override_pct, -10),
            0x9C => adj(&mut self.spindle_override_pct, 1),
            0x9D => adj(&mut self.spindle_override_pct, -1),
            _ => {}
        }
        None
    }

    /// Advances simulated time by `dt` seconds.
    pub fn tick(&mut self, mut dt: f64) {
        if self.alarm || self.hold {
            self.current_feed = 0.0;
            return;
        }
        while dt > 0.0 {
            if self.dwell_left > 0.0 {
                let used = self.dwell_left.min(dt);
                self.dwell_left -= used;
                dt -= used;
                continue;
            }
            let Some(front) = self.queue.front().cloned() else {
                self.current_feed = 0.0;
                return;
            };
            match front {
                Block::Dwell(s) => {
                    self.queue.pop_front();
                    self.dwell_left = s;
                }
                Block::Spindle(rpm) => {
                    self.queue.pop_front();
                    self.spindle_rpm = rpm;
                }
                Block::Pause => {
                    self.queue.pop_front();
                    self.hold = true;
                    self.current_feed = 0.0;
                    return;
                }
                Block::Probe { target_z, feed } => {
                    let rate = feed * self.feed_override_pct as f64 / 100.0;
                    self.current_feed = rate;
                    let stop_z = target_z.max(self.probe_surface_z_mm);
                    let dist = (self.mpos[2] - stop_z).max(0.0);
                    let step = rate / 60.0 * dt;
                    if step >= dist {
                        self.mpos[2] = stop_z;
                        self.queue.pop_front();
                        self.probe_state = Some(ProbeState::Done { hit: self.probe_surface_z_mm >= target_z - 1e-6 });
                        dt -= if rate > 0.0 { dist / (rate / 60.0) } else { dt };
                    } else {
                        self.mpos[2] -= step;
                        dt = 0.0;
                    }
                }
                Block::Move { target, feed, rapid, .. } => {
                    let rate = if rapid {
                        RAPID_MM_MIN * self.rapid_override_pct as f64 / 100.0
                    } else {
                        feed * self.feed_override_pct as f64 / 100.0
                    };
                    self.current_feed = rate;
                    let d = [target[0] - self.mpos[0], target[1] - self.mpos[1], target[2] - self.mpos[2]];
                    let dist = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
                    let step = rate / 60.0 * dt;
                    if step >= dist {
                        self.mpos = target;
                        self.queue.pop_front();
                        self.blocks_executed += 1;
                        dt -= if rate > 0.0 { dist / (rate / 60.0) } else { dt };
                    } else {
                        let f = step / dist;
                        for i in 0..3 {
                            self.mpos[i] += d[i] * f;
                        }
                        dt = 0.0;
                    }
                }
            }
        }
    }

    fn within_limits(&self, p: [f64; 3]) -> bool {
        !self.soft_limits_enabled
            || (p[0] >= -50.0
                && p[0] <= self.travel_mm[0]
                && p[1] >= -50.0
                && p[1] <= self.travel_mm[1]
                && p[2] >= -self.travel_mm[2]
                && p[2] <= self.travel_mm[2])
    }

    fn buffer_empty(&self) -> bool {
        self.queue.is_empty() && self.dwell_left <= 0.0 && !self.hold
    }

    /// Offers one received line. Returns `Wait` (no state change) when GRBL would not answer yet.
    pub fn submit_line(&mut self, raw: &str) -> Submit {
        let line = clean_line(raw);
        if line.is_empty() || line == "%" {
            return ok();
        }
        if self.critical {
            return Submit::Wait; // GRBL sits in its critical-event loop until Ctrl-X
        }
        if line.len() > MAX_LINE_CHARS {
            return err(11);
        }
        if let Some(sys) = line.strip_prefix('$') {
            return self.system_command(sys);
        }
        if self.alarm {
            return err(9);
        }
        if self.state_name() == "Jog" {
            return err(9); // G-code is locked out while jogging
        }
        self.gcode_line(&line, false)
    }

    fn system_command(&mut self, sys: &str) -> Submit {
        if let Some(jog) = sys.strip_prefix("J=") {
            if !matches!(self.state_name(), "Idle" | "Jog") {
                return err(8);
            }
            return self.gcode_line(jog, true);
        }
        match sys {
            "G" => {
                let m = &self.modal;
                return Submit::Reply(format!(
                    "[GC:{} G{} G17 {} {} G94 {} M9 T0 F{:.0} S{}]\r\nok\r\n",
                    match m.motion {
                        Motion::Rapid => "G0",
                        Motion::Linear => "G1",
                        Motion::None => "G80",
                    },
                    54 + m.wcs,
                    if m.inches { "G20" } else { "G21" },
                    if m.absolute { "G90" } else { "G91" },
                    if m.spindle_on { "M3" } else { "M5" },
                    m.feed.unwrap_or(0.0),
                    m.spindle_s
                ));
            }
            "#" => {
                let mut s = String::new();
                for (i, o) in self.wcs_offsets.iter().enumerate() {
                    s.push_str(&format!("[G{}:{:.3},{:.3},{:.3}]\r\n", 54 + i, o[0], o[1], o[2]));
                }
                s.push_str("ok\r\n");
                return Submit::Reply(s);
            }
            "I" => return Submit::Reply("[VER:1.1h.20190830:CarveForge Emulator]\r\n[OPT:V,15,128]\r\nok\r\n".into()),
            "" => return Submit::Reply("[HLP:$$ $# $G $I $N $x=val $Nx=line $J=line $SLP $C $X $H ~ ! ? ctrl-x]\r\nok\r\n".into()),
            _ => {}
        }
        if !matches!(self.state_name(), "Idle" | "Alarm") {
            return err(8);
        }
        match sys {
            "$" => Submit::Reply(format!(
                "$10=1\r\n$20={}\r\n$110={:.3}\r\n$111={:.3}\r\n$112={:.3}\r\n$130={:.3}\r\n$131={:.3}\r\n$132={:.3}\r\nok\r\n",
                self.soft_limits_enabled as u8,
                RAPID_MM_MIN,
                RAPID_MM_MIN,
                RAPID_MM_MIN,
                self.travel_mm[0],
                self.travel_mm[1],
                self.travel_mm[2]
            )),
            "H" => {
                self.alarm = false;
                self.mpos = [0.0, 0.0, 0.0];
                self.planned = self.mpos;
                ok()
            }
            "X" => {
                if self.alarm {
                    self.alarm = false;
                    Submit::Reply("[MSG:Caution: Unlocked]\r\nok\r\n".into())
                } else {
                    ok()
                }
            }
            s if s.contains('=') => {
                // $<n>=<v> settings writes: apply the ones the emulator models, accept the rest.
                let (k, v) = s.split_once('=').unwrap();
                let Ok(v) = v.parse::<f64>() else { return err(2) };
                match k {
                    "20" => self.soft_limits_enabled = v != 0.0,
                    "130" => self.travel_mm[0] = v,
                    "131" => self.travel_mm[1] = v,
                    "132" => self.travel_mm[2] = v,
                    k if k.parse::<u32>().is_ok() => {}
                    _ => return err(3),
                }
                ok()
            }
            _ => err(3),
        }
    }

    fn gcode_line(&mut self, line: &str, is_jog: bool) -> Submit {
        let words = match parse_words(line) {
            Ok(w) => w,
            Err(e) => return err(e),
        };

        // ---- Parse (no state changes yet: a Wait must leave everything untouched) ----
        let mut m = self.modal.clone();
        let mut motion_word: Option<Motion> = None;
        let mut probe: Option<bool> = None; // Some(true) = G38.2 (alarm on miss), Some(false) = G38.3
        let mut g10: Option<f64> = None;
        let mut go_home = false;
        let mut machine_coords = false;
        let mut dwell = false;
        let mut pause = false;
        let mut program_end = false;
        let mut spindle_change = false;
        let (mut p, mut l): (Option<f64>, Option<f64>) = (None, None);
        let mut axis: [Option<f64>; 3] = [None; 3];
        let mut f_word: Option<f64> = None;

        for &(c, v) in &words {
            match c {
                'G' => match v {
                    v if code_eq(v, 0.0) => motion_word = Some(Motion::Rapid),
                    v if code_eq(v, 1.0) || code_eq(v, 2.0) || code_eq(v, 3.0) => motion_word = Some(Motion::Linear),
                    v if code_eq(v, 4.0) => dwell = true,
                    v if code_eq(v, 10.0) => g10 = Some(0.0),
                    v if code_eq(v, 17.0) || code_eq(v, 18.0) || code_eq(v, 19.0) => {}
                    v if code_eq(v, 20.0) => m.inches = true,
                    v if code_eq(v, 21.0) => m.inches = false,
                    v if code_eq(v, 28.0) || code_eq(v, 30.0) => go_home = true,
                    v if code_eq(v, 38.2) => probe = Some(true),
                    v if code_eq(v, 38.3) => probe = Some(false),
                    v if code_eq(v, 40.0) || code_eq(v, 49.0) || code_eq(v, 61.0) || code_eq(v, 94.0) => {}
                    v if code_eq(v, 43.1) => {}
                    v if code_eq(v, 53.0) => machine_coords = true,
                    v if (54.0..=59.0).contains(&v) && v.fract() == 0.0 => m.wcs = (v as usize) - 54,
                    v if code_eq(v, 80.0) => motion_word = Some(Motion::None),
                    v if code_eq(v, 90.0) => m.absolute = true,
                    v if code_eq(v, 91.0) => m.absolute = false,
                    v if code_eq(v, 91.1) => {}
                    _ => return err(20),
                },
                'M' => match v as i64 {
                    0 if v.fract() == 0.0 => pause = true,
                    1 => {}
                    2 | 30 => program_end = true,
                    3 | 4 => {
                        m.spindle_on = true;
                        spindle_change = true;
                    }
                    5 => {
                        m.spindle_on = false;
                        spindle_change = true;
                    }
                    7..=9 => {}
                    _ => return err(20),
                },
                'X' => axis[0] = Some(v),
                'Y' => axis[1] = Some(v),
                'Z' => axis[2] = Some(v),
                'F' => f_word = Some(v),
                'S' => {
                    m.spindle_s = v.max(0.0) as u32;
                    spindle_change = true;
                }
                'P' => p = Some(v),
                'L' => l = Some(v),
                'T' | 'N' | 'I' | 'J' | 'K' | 'R' => {}
                _ => return err(20),
            }
        }
        // Units apply to the whole block, so `F10 G20` and `G20 F10` mean the same feed (GRBL order of execution).
        if let Some(f) = f_word {
            m.feed = Some(if m.inches { f * 25.4 } else { f });
        }
        if let Some(mw) = motion_word {
            m.motion = mw;
        }
        if is_jog {
            m.motion = Motion::Linear; // jogs always move at their own F, never at the rapid rate
        }
        let scale = if m.inches { 25.4 } else { 1.0 };
        let has_axis = axis.iter().any(|a| a.is_some());
        let needs_sync = g10.is_some() || probe.is_some() || go_home || pause || program_end || dwell;

        if is_jog {
            if m.feed.is_none() || !words.iter().any(|w| w.0 == 'F') {
                return err(22);
            }
            if !has_axis || probe.is_some() || g10.is_some() || pause || program_end || dwell || spindle_change {
                return err(20);
            }
        }

        // Pre-compute the motion target so feed/limit errors are reported before anything is queued.
        let wco = self.wcs_offsets[m.wcs];
        let base_work = [self.planned[0] - wco[0], self.planned[1] - wco[1], self.planned[2] - wco[2]];
        let motion_target = if has_axis && probe.is_none() && g10.is_none() && !go_home {
            let mut t = if machine_coords { self.planned } else { base_work };
            for i in 0..3 {
                if let Some(v) = axis[i] {
                    let v = v * scale;
                    t[i] = if m.absolute || machine_coords { v } else { t[i] + v };
                }
            }
            if !machine_coords {
                for i in 0..3 {
                    t[i] += wco[i];
                }
            }
            match m.motion {
                Motion::None => return err(26),
                Motion::Linear if m.feed.is_none() => return err(22),
                _ => {}
            }
            Some(t)
        } else {
            None
        };
        if probe.is_some() && axis[2].is_none() {
            return err(26);
        }
        if probe.is_some() && m.feed.is_none() {
            return err(22);
        }
        if let Some(t) = motion_target {
            if !self.within_limits(t) {
                if is_jog {
                    return err(15); // jog target exceeds machine travel: rejected, no alarm
                }
                return Submit::Reply(self.raise_alarm(2));
            }
        }

        // ---- Flow control (GRBL withholds `ok`) ----
        if needs_sync && !self.buffer_empty() {
            return Submit::Wait;
        }
        if self.queue.len() >= PLANNER_BLOCKS {
            return Submit::Wait;
        }

        // ---- Execute ----
        let mut reply = String::new();
        if let Some(t) = motion_target {
            self.queue.push_back(Block::Move {
                target: t,
                feed: m.feed.unwrap_or(RAPID_MM_MIN),
                rapid: m.motion == Motion::Rapid,
                jog: is_jog,
            });
            self.planned = t;
        }
        if is_jog {
            return ok(); // jog motion never alters the parser's modal state
        }
        if spindle_change {
            self.queue.push_back(Block::Spindle(if m.spindle_on { m.spindle_s } else { 0 }));
        }
        if dwell {
            self.queue.push_back(Block::Dwell(p.unwrap_or(0.0).max(0.0)));
        }
        if g10.is_some() {
            let slot = match p.unwrap_or(0.0) as usize {
                0 => m.wcs,
                n @ 1..=6 => n - 1,
                _ => return err(20),
            };
            match l.map(|v| v as i64) {
                Some(20) => {
                    for i in 0..3 {
                        if let Some(v) = axis[i] {
                            self.wcs_offsets[slot][i] = self.mpos[i] - v * scale;
                        }
                    }
                }
                Some(2) => {
                    for i in 0..3 {
                        if let Some(v) = axis[i] {
                            self.wcs_offsets[slot][i] = v * scale;
                        }
                    }
                }
                _ => return err(20),
            }
        }
        if go_home {
            self.queue.push_back(Block::Move { target: [0.0, 0.0, 0.0], feed: RAPID_MM_MIN, rapid: true, jog: false });
            self.planned = [0.0, 0.0, 0.0];
        }
        if let Some(alarm_on_miss) = probe {
            let wco = self.wcs_offsets[m.wcs];
            let z = axis[2].unwrap() * scale;
            // Timed like GRBL: the probe moves at F until contact; `ok` and [PRB] come when the cycle ends.
            match self.probe_state {
                None => {
                    let target_z = if m.absolute { z + wco[2] } else { self.mpos[2] + z };
                    if self.mpos[2] <= self.probe_surface_z_mm + 1e-6 {
                        return Submit::Reply(self.raise_alarm(4)); // probe already triggered before the cycle
                    }
                    self.queue.push_back(Block::Probe { target_z, feed: m.feed.unwrap_or(100.0) });
                    self.probe_state = Some(ProbeState::Running);
                    return Submit::Wait;
                }
                Some(ProbeState::Running) => return Submit::Wait,
                Some(ProbeState::Done { hit }) => {
                    self.probe_state = None;
                    self.planned = self.mpos;
                    if !hit && alarm_on_miss {
                        return Submit::Reply(self.raise_alarm(5));
                    }
                    reply.push_str(&format!("[PRB:{:.3},{:.3},{:.3}:{}]\r\n", self.mpos[0], self.mpos[1], self.mpos[2], u8::from(hit)));
                }
            }
        }
        self.modal = m;
        if pause {
            self.queue.push_back(Block::Pause);
        }
        if program_end {
            // M2/M30 (buffer already empty): restore defaults like GRBL's program-end handling.
            // GRBL program end: G1 G17 G90 G94 G54 M5 M9; units, feed and S are kept.
            self.modal = Modal {
                inches: self.modal.inches,
                feed: self.modal.feed,
                spindle_s: self.modal.spindle_s,
                motion: Motion::Linear,
                ..Modal::default()
            };
            self.spindle_rpm = 0;
            self.feed_override_pct = 100;
            self.rapid_override_pct = 100;
            self.spindle_override_pct = 100;
            reply.push_str("[MSG:Pgm End]\r\n");
        }
        reply.push_str("ok\r\n");
        Submit::Reply(reply)
    }
}

type SharedFw = Arc<Mutex<VirtualGrblFirmware>>;

fn handle_client(stream: TcpStream, fw: SharedFw) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
    let Ok(write_half) = stream.try_clone() else { return };
    let writer = Arc::new(Mutex::new(write_half));
    let send = {
        let writer = writer.clone();
        move |s: &str| -> bool {
            let mut w = writer.lock().unwrap();
            w.write_all(s.as_bytes()).and_then(|_| w.flush()).is_ok()
        }
    };

    let banner = if fw.lock().unwrap().alarm {
        format!("{}[MSG:'$H'|'$X' to unlock]\r\n", BANNER)
    } else {
        BANNER.to_string()
    };
    if !send(&banner) {
        return;
    }

    // GRBL's serial RX buffer: bytes of complete lines received but not yet pulled into the parser.
    // A sender that overflows it loses data on real hardware; here the line is dropped and announced.
    // One counter for the machine (GRBL has one serial port), shared by every connection; status-only clients
    // ('?' is real-time) never add to it.
    let rx_used = fw.lock().unwrap().rx_used.clone();

    // Executor thread: feeds received lines to the firmware, holding back `ok` while it says Wait.
    let (line_tx, line_rx) = mpsc::channel::<(u64, String, usize)>();
    {
        let fw = fw.clone();
        let send = send.clone();
        let rx_used = rx_used.clone();
        thread::spawn(move || {
            for (epoch, line, bytes) in line_rx {
                // Pulled out of the RX buffer into the parser (GRBL frees RX before a full planner blocks it).
                let _ = rx_used.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |u| Some(u.saturating_sub(bytes)));
                loop {
                    let res = {
                        let mut f = fw.lock().unwrap();
                        if f.epoch != epoch {
                            break; // received before a reset/alarm: flushed with the RX buffer, never answered
                        }
                        f.submit_line(&line)
                    };
                    match res {
                        Submit::Reply(r) => {
                            if !send(&r) {
                                return;
                            }
                            break;
                        }
                        Submit::Wait => thread::sleep(Duration::from_millis(2)),
                    }
                }
            }
        });
    }

    // Reader: real-time bytes act immediately; everything else is line-buffered.
    let mut reader = stream;
    let mut line_acc = String::new();
    let mut buf = [0u8; 256];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for &b in &buf[..n] {
                    if matches!(b, b'?' | b'!' | b'~' | 0x18 | 0x85 | 0x90..=0x97 | 0x99..=0x9D) {
                        let resp = fw.lock().unwrap().handle_realtime_byte(b);
                        if b == 0x18 {
                            line_acc.clear();
                        }
                        if let Some(r) = resp {
                            if !send(&r) {
                                return;
                            }
                        }
                    } else if b == b'\n' || b == b'\r' {
                        if !line_acc.is_empty() {
                            let bytes = line_acc.len() + 1;
                            if rx_used.load(Ordering::SeqCst) + bytes > RX_BUFFER_BYTES {
                                line_acc.clear();
                                fw.lock().unwrap().rx_overflows += 1;
                                tracing::warn!("RX buffer overflow, line lost ({} bytes would exceed {})", bytes, RX_BUFFER_BYTES);
                                if !send("[MSG:EMULATOR: RX buffer overflow, line lost]\r\n") {
                                    return;
                                }
                                continue;
                            }
                            rx_used.fetch_add(bytes, Ordering::SeqCst);
                            let epoch = fw.lock().unwrap().epoch;
                            if line_tx.send((epoch, std::mem::take(&mut line_acc), bytes)).is_err() {
                                return;
                            }
                        }
                    } else if line_acc.len() < 256 {
                        line_acc.push(b as char);
                    }
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => break,
        }
    }
}

fn main() {
    tracing_subscriber::fmt::init();
    let addr = std::env::var("CARVEFORGE_VIRTUAL_CNC_ADDR").unwrap_or_else(|_| "127.0.0.1:7411".into());
    let speedup: f64 = std::env::var("CARVEFORGE_VIRTUAL_CNC_SPEEDUP")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v: &f64| *v > 0.0)
        .unwrap_or(1.0);
    let listener = TcpListener::bind(&addr).expect("bind virtual GRBL CNC TCP port");
    let fw: SharedFw = Arc::new(Mutex::new(VirtualGrblFirmware::default()));

    // Motion clock
    {
        let fw = fw.clone();
        thread::spawn(move || {
            let mut last = Instant::now();
            loop {
                thread::sleep(Duration::from_millis(5));
                let now = Instant::now();
                let dt = (now - last).as_secs_f64() * speedup;
                last = now;
                fw.lock().unwrap().tick(dt);
            }
        });
    }

    tracing::info!(
        "CarveForge Software CNC (GRBL 1.1h emulator) listening on tcp://{} (motion speed-up {}x)",
        addr,
        speedup
    );
    for stream in listener.incoming().flatten() {
        let fw = fw.clone();
        thread::spawn(move || handle_client(stream, fw));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Submits a line, advancing simulated time while the firmware withholds `ok`.
    fn run(fw: &mut VirtualGrblFirmware, line: &str) -> String {
        for _ in 0..100_000 {
            match fw.submit_line(line) {
                Submit::Reply(r) => return r,
                Submit::Wait => fw.tick(0.01),
            }
        }
        panic!("line never accepted: {}", line);
    }

    fn settle(fw: &mut VirtualGrblFirmware) {
        for _ in 0..100_000 {
            if fw.state_name() != "Run" && fw.state_name() != "Jog" {
                return;
            }
            fw.tick(0.01);
        }
    }

    #[test]
    fn probe_wco_and_overrides_match_grbl() {
        let mut fw = VirtualGrblFirmware::default();
        assert_eq!(run(&mut fw, "$J=G91 G21 X15.0 Y20.0 F1500"), "ok\r\n");
        settle(&mut fw);
        assert_eq!(run(&mut fw, "G10 L20 P1 X0 Y0"), "ok\r\n");
        let status = fw.status_report();
        assert!(status.contains("MPos:15.000,20.000,14.000"), "{}", status);
        assert!(status.contains("WCO:15.000,20.000,0.000"), "{}", status);
        assert!(!status.contains("WPos:"));

        fw.probe_surface_z_mm = 2.5;
        let prb = run(&mut fw, "G91 G38.2 Z-25 F100");
        assert!(prb.contains("[PRB:15.000,20.000,2.500:1]"), "{}", prb);
        assert!(fw.wco()[2].abs() < 1e-6, "G38.2 must not change WCO");
        assert_eq!(run(&mut fw, "G10 L20 P1 Z0"), "ok\r\n");
        assert!((fw.wco()[2] - 2.5).abs() < 1e-6);
        assert_eq!(run(&mut fw, "G91 G0 Z5"), "ok\r\n");
        assert_eq!(run(&mut fw, "G90"), "ok\r\n");
        settle(&mut fw);
        assert!((fw.mpos[2] - 7.5).abs() < 1e-6);

        fw.handle_realtime_byte(0x91);
        fw.handle_realtime_byte(0x9B);
        fw.handle_realtime_byte(0x94);
        assert_eq!((fw.feed_override_pct, fw.spindle_override_pct), (109, 90));
    }

    #[test]
    fn motion_takes_time_at_programmed_feed() {
        let mut fw = VirtualGrblFirmware::default();
        run(&mut fw, "G1 X60 F600"); // 10 mm/s
        fw.tick(1.0);
        assert_eq!(fw.state_name(), "Run");
        assert!((fw.mpos[0] - 10.0).abs() < 1e-6, "x={}", fw.mpos[0]);
        assert!(fw.status_report().contains("FS:600,"));
        fw.handle_realtime_byte(0x91); // +10% feed
        fw.tick(1.0);
        assert!((fw.mpos[0] - 21.0).abs() < 1e-6, "x={}", fw.mpos[0]);
        settle(&mut fw);
        assert_eq!(fw.state_name(), "Idle");
        assert!((fw.mpos[0] - 60.0).abs() < 1e-9);
    }

    #[test]
    fn planner_full_withholds_ok() {
        let mut fw = VirtualGrblFirmware::default();
        for i in 0..PLANNER_BLOCKS {
            assert_eq!(fw.submit_line(&format!("G1 X{} F100", i + 1)), ok());
        }
        assert_eq!(fw.submit_line("G1 X100 F100"), Submit::Wait);
        fw.tick(0.7); // first 1mm move done at 100mm/min
        assert_eq!(fw.submit_line("G1 X100 F100"), ok());
    }

    #[test]
    fn feed_hold_stops_motion_and_resume_continues() {
        let mut fw = VirtualGrblFirmware::default();
        run(&mut fw, "G1 X60 F600");
        fw.tick(1.0);
        fw.handle_realtime_byte(b'!');
        assert_eq!(fw.state_name(), "Hold:0");
        let x = fw.mpos[0];
        fw.tick(5.0);
        assert_eq!(fw.mpos[0], x, "must not move while held");
        assert!(fw.status_report().contains("FS:0,"));
        fw.handle_realtime_byte(b'~');
        fw.tick(1.0);
        assert!(fw.mpos[0] > x);
    }

    #[test]
    fn m0_pauses_after_preceding_moves_until_cycle_start() {
        let mut fw = VirtualGrblFirmware::default();
        run(&mut fw, "G1 X10 F600");
        assert_eq!(fw.submit_line("M0"), Submit::Wait, "M0 synchronises with the planner");
        let r = run(&mut fw, "M0");
        assert_eq!(r, "ok\r\n");
        assert!((fw.mpos[0] - 10.0).abs() < 1e-9);
        run(&mut fw, "G1 X20");
        fw.tick(0.01);
        assert_eq!(fw.state_name(), "Hold:0");
        fw.tick(5.0);
        assert!((fw.mpos[0] - 10.0).abs() < 1e-9, "paused at the M0");
        fw.handle_realtime_byte(b'~');
        settle(&mut fw);
        assert!((fw.mpos[0] - 20.0).abs() < 1e-9);
    }

    #[test]
    fn jog_past_travel_is_error_15_not_alarm_and_hold_cancels_jog() {
        let mut fw = VirtualGrblFirmware::default();
        assert_eq!(run(&mut fw, "$J=G91 X5000 F1000"), "error:15\r\n");
        assert_eq!(fw.state_name(), "Idle");
        assert_eq!(run(&mut fw, "$J=G91 X10"), "error:22\r\n", "jog needs F");
        run(&mut fw, "$J=G91 X100 F600");
        fw.tick(1.0);
        assert_eq!(fw.state_name(), "Jog");
        assert_eq!(fw.submit_line("G0 X0"), err(9), "G-code locked out while jogging");
        fw.handle_realtime_byte(b'!');
        assert_eq!(fw.state_name(), "Idle");
        assert!((fw.mpos[0] - 10.0).abs() < 1e-6, "mpos {:?}", fw.mpos);
        assert_eq!(run(&mut fw, "G0 X2500"), "ALARM:2\r\n[MSG:Reset to continue]\r\n");
        assert_eq!(fw.state_name(), "Alarm");
        assert_eq!(fw.submit_line("$X"), Submit::Wait, "critical alarm ignores $X until soft reset");
        let r = fw.handle_realtime_byte(0x18).unwrap();
        assert!(r.contains("'$X' to unlock"), "{}", r);
        assert_eq!(run(&mut fw, "$X"), "[MSG:Caution: Unlocked]\r\nok\r\n");
        assert_eq!(fw.state_name(), "Idle");
    }

    #[test]
    fn soft_reset_in_motion_alarms_and_restores_parser_defaults() {
        let mut fw = VirtualGrblFirmware::default();
        run(&mut fw, "G91 G1 X50 F600");
        fw.tick(0.5);
        let r = fw.handle_realtime_byte(0x18).unwrap();
        assert!(r.starts_with("ALARM:3"), "{}", r);
        assert_eq!(fw.state_name(), "Alarm");
        assert_eq!(run(&mut fw, "G0 X1"), "error:9\r\n");
        run(&mut fw, "$X");
        let x = fw.mpos[0];
        run(&mut fw, "G0 X1"); // must be absolute again after reset
        settle(&mut fw);
        assert!((fw.mpos[0] - 1.0).abs() < 1e-9, "G91 survived reset: {} -> {}", x, fw.mpos[0]);
        // Reset while idle is not an alarm
        assert_eq!(fw.handle_realtime_byte(0x18).unwrap(), BANNER);
        assert_eq!(fw.state_name(), "Idle");
    }

    #[test]
    fn parser_matches_grbl_words_errors_and_units() {
        let mut fw = VirtualGrblFirmware::default();
        assert_eq!(run(&mut fw, "G1X10Y5F600"), "ok\r\n");
        settle(&mut fw);
        assert_eq!([fw.mpos[0], fw.mpos[1]], [10.0, 5.0]);
        assert_eq!(run(&mut fw, "g0 x1 (comment) y2 ; tail"), "ok\r\n");
        settle(&mut fw);
        assert_eq!([fw.mpos[0], fw.mpos[1]], [1.0, 2.0]);
        assert_eq!(run(&mut fw, "M6 T2"), "error:20\r\n");
        assert_eq!(run(&mut fw, "G92 X0"), "error:20\r\n");
        assert_eq!(run(&mut fw, "G1 X1.2.3"), "error:2\r\n");
        assert_eq!(run(&mut fw, &format!("G1 X{}", "1".repeat(90))), "error:11\r\n");
        assert_eq!(run(&mut fw, "$Q"), "error:3\r\n");

        let mut fresh = VirtualGrblFirmware::default();
        assert_eq!(run(&mut fresh, "G1 X5"), "error:22\r\n", "no feed rate set yet");
        assert_eq!(run(&mut fresh, "G20 G0 X1"), "ok\r\n");
        settle(&mut fresh);
        assert!((fresh.mpos[0] - 25.4).abs() < 1e-9);
        let end = run(&mut fresh, "M30");
        assert!(end.contains("[MSG:Pgm End]"));
        assert!(fresh.modal.inches, "program end keeps units like GRBL");
        let mut order = VirtualGrblFirmware::default();
        assert_eq!(run(&mut order, "F10 G20 G1 X0.1"), "ok\r\n");
        assert!((order.modal.feed.unwrap() - 254.0).abs() < 1e-9, "F before G20 in one block is still inches");
        assert!(fresh.modal.absolute && fresh.modal.motion == Motion::Linear);
    }

    #[test]
    fn probe_moves_at_its_feed_and_bf_reports_rx_space() {
        let mut fw = VirtualGrblFirmware::default(); // Z at 14, surface at 0
        assert_eq!(fw.submit_line("G91 G38.2 Z-20 F120"), Submit::Wait, "no ok until the probe touches");
        assert_eq!(fw.state_name(), "Run");
        let mut t = 0.0f64;
        let reply = loop {
            match fw.submit_line("G91 G38.2 Z-20 F120") {
                Submit::Reply(r) => break r,
                Submit::Wait => {
                    fw.tick(0.05);
                    t += 0.05;
                }
            }
        };
        assert!(reply.starts_with("[PRB:0.000,0.000,0.000:1]"), "{}", reply);
        assert!((t - 7.0).abs() < 0.1, "14 mm at 120 mm/min takes 7 s, took {:.2}", t);
        fw.rx_used.store(40, Ordering::SeqCst);
        assert!(fw.status_report().contains("|Bf:15,88|"), "{}", fw.status_report());
    }

    #[test]
    fn probe_alarms_match_grbl() {
        let mut fw = VirtualGrblFirmware::default();
        assert_eq!(run(&mut fw, "G91 G38.2 Z-5 F100"), "ALARM:5\r\n", "surface 14mm away, only 5mm search");
        run(&mut fw, "$X");
        run(&mut fw, "G0 Z-1"); // absolute again after alarm; now below the probe surface
        settle(&mut fw);
        assert_eq!(run(&mut fw, "G91 G38.2 Z-5 F100"), "ALARM:4\r\n", "probe already triggered");
    }
}
