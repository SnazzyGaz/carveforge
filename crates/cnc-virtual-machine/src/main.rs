//! CarveForge Software CNC — Authentic GRBL 1.1h / grblHAL Hardware-in-the-Loop Firmware Emulator.
//!
//! Mirrors real GRBL 1.1h behavior strictly:
//!   - Reports `MPos` + `WCO` (NOT `WPos` by default, just like factory GRBL `$10=1`!)
//!   - `G38.2` probes and returns `[PRB:x,y,z:1]` WITHOUT modifying `WCO` (the host must send `G10 L20`!)
//!   - Supports real-time override bytes (`0x90`-`0x94` feed, `0x99`-`0x9D` spindle) + `?`, `!`, `~`, `0x18`
//!   - Enforces soft travel limits (`ALARM:2`) and line-buffered protocol framing.

use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
    time::Duration,
};

#[derive(Debug, Clone)]
pub struct VirtualGrblFirmware {
    pub state: String, // "Idle" | "Run" | "Hold:0" | "Alarm" | "Jog"
    pub mpos: [f64; 3],
    pub wco: [f64; 3],
    pub travel_mm: [f64; 3],
    pub soft_limits_enabled: bool,
    pub relative_mode: bool,
    pub feed_mm_min: f64,
    pub spindle_rpm: u32,
    pub feed_override_pct: u32,
    pub spindle_override_pct: u32,
    pub probe_surface_z_mm: f64,
    pub blocks_executed: u64,
}

impl Default for VirtualGrblFirmware {
    fn default() -> Self {
        Self {
            state: "Idle".into(),
            mpos: [0.0, 0.0, 14.0],
            wco: [0.0, 0.0, 0.0],
            travel_mm: [1220.0, 1220.0, 150.0],
            soft_limits_enabled: true,
            relative_mode: false,
            feed_mm_min: 1000.0,
            spindle_rpm: 0,
            feed_override_pct: 100,
            spindle_override_pct: 100,
            probe_surface_z_mm: 0.0,
            blocks_executed: 0,
        }
    }
}

impl VirtualGrblFirmware {
    /// Emits authentic factory GRBL 1.1 status frame (`MPos` + `WCO` + `Ov`, matching default `$10=1`).
    pub fn status_report(&self) -> String {
        format!(
            "<{}|MPos:{:.3},{:.3},{:.3}|Bf:15,128|FS:{:.0},{}|WCO:{:.3},{:.3},{:.3}|Ov:{},100,{}>",
            self.state,
            self.mpos[0],
            self.mpos[1],
            self.mpos[2],
            self.feed_mm_min * (self.feed_override_pct as f64 / 100.0),
            (self.spindle_rpm as f64 * (self.spindle_override_pct as f64 / 100.0)).round() as u32,
            self.wco[0],
            self.wco[1],
            self.wco[2],
            self.feed_override_pct,
            self.spindle_override_pct
        )
    }

    pub fn handle_realtime_byte(&mut self, b: u8) -> Option<String> {
        match b {
            b'?' => Some(format!("{}\r\n", self.status_report())),
            b'!' => {
                if self.state == "Run" || self.state == "Jog" {
                    self.state = "Hold:0".into();
                }
                None
            }
            b'~' => {
                if self.state.starts_with("Hold") {
                    self.state = "Idle".into();
                }
                None
            }
            0x18 => {
                self.spindle_rpm = 0;
                self.state = "Alarm".into();
                Some("\r\nGrbl 1.1h ['$' for help]\r\n[MSG:'$H'|'$X' to unlock]\r\n".into())
            }
            // GRBL 1.1 Real-Time Feed & Spindle Overrides (0x90..=0x9D)
            0x90 => {
                self.feed_override_pct = 100;
                None
            }
            0x91 => {
                self.feed_override_pct = (self.feed_override_pct + 10).min(200);
                None
            }
            0x92 => {
                self.feed_override_pct = self.feed_override_pct.saturating_sub(10).max(10);
                None
            }
            0x93 => {
                self.feed_override_pct = (self.feed_override_pct + 1).min(200);
                None
            }
            0x94 => {
                self.feed_override_pct = self.feed_override_pct.saturating_sub(1).max(10);
                None
            }
            0x99 => {
                self.spindle_override_pct = 100;
                None
            }
            0x9A => {
                self.spindle_override_pct = (self.spindle_override_pct + 10).min(200);
                None
            }
            0x9B => {
                self.spindle_override_pct = self.spindle_override_pct.saturating_sub(10).max(10);
                None
            }
            0x9C => {
                self.spindle_override_pct = (self.spindle_override_pct + 1).min(200);
                None
            }
            0x9D => {
                self.spindle_override_pct = self.spindle_override_pct.saturating_sub(1).max(10);
                None
            }
            _ => None,
        }
    }

    pub fn handle_line(&mut self, raw: &str) -> String {
        let cleaned = strip_comments(raw);
        let line = cleaned.trim();
        if line.is_empty() || line == "%" {
            return "ok\r\n".into();
        }

        if line == "$$" {
            return format!(
                "$10=1\r\n$20={}\r\n$130={:.3}\r\n$131={:.3}\r\n$132={:.3}\r\nok\r\n",
                if self.soft_limits_enabled { 1 } else { 0 },
                self.travel_mm[0],
                self.travel_mm[1],
                self.travel_mm[2]
            );
        }
        if line.eq_ignore_ascii_case("$H") {
            self.state = "Idle".into();
            self.mpos = [0.0, 0.0, 0.0];
            return "ok\r\n".into();
        }
        if line.eq_ignore_ascii_case("$X") {
            self.state = "Idle".into();
            return "[MSG:Caution: Unlocked]\r\nok\r\n".into();
        }
        if let Some(jog_rest) = line.strip_prefix("$J=").or_else(|| line.strip_prefix("$j=")) {
            if self.state == "Alarm" {
                return "error:8\r\n".into();
            }
            return self.exec_motion(jog_rest, true);
        }

        if self.state == "Alarm" {
            return "error:9\r\n".into();
        }

        let upper = line.to_ascii_uppercase();
        if upper.starts_with("G10") && upper.contains("L20") {
            for tok in upper.split_whitespace() {
                if let Some(v) = tok.strip_prefix('X').and_then(|s| s.parse::<f64>().ok()) {
                    self.wco[0] = self.mpos[0] - v;
                } else if let Some(v) = tok.strip_prefix('Y').and_then(|s| s.parse::<f64>().ok()) {
                    self.wco[1] = self.mpos[1] - v;
                } else if let Some(v) = tok.strip_prefix('Z').and_then(|s| s.parse::<f64>().ok()) {
                    self.wco[2] = self.mpos[2] - v;
                }
            }
            return "ok\r\n".into();
        }

        if upper.contains("G38.2") {
            // Authentic GRBL behavior: moves Z until probe contact and reports [PRB:x,y,z:1].
            // Does NOT touch WCO! The sender MUST explicitly send G10 L20 P1 Z0 and retract!
            let mut local_rel = self.relative_mode;
            let mut z_arg: Option<f64> = None;
            for tok in upper.split_whitespace() {
                if tok == "G91" {
                    local_rel = true;
                    self.relative_mode = true;
                } else if tok == "G90" {
                    local_rel = false;
                    self.relative_mode = false;
                } else if let Some(v) = tok.strip_prefix('Z').and_then(|s| s.parse::<f64>().ok()) {
                    z_arg = Some(v);
                }
            }
            let target_z_mpos = match z_arg {
                Some(z) if local_rel => self.mpos[2] + z,
                Some(z) => z + self.wco[2],
                None => return "error:26\r\n".into(),
            };
            // Contact succeeds if probe_surface_z_mm lies between current MPos Z and target Z
            if self.probe_surface_z_mm <= self.mpos[2] + 0.001 && self.probe_surface_z_mm >= target_z_mpos - 0.001 {
                self.mpos[2] = self.probe_surface_z_mm;
                return format!(
                    "[PRB:{:.3},{:.3},{:.3}:1]\r\nok\r\n",
                    self.mpos[0], self.mpos[1], self.mpos[2]
                );
            } else {
                self.mpos[2] = target_z_mpos;
                self.state = "Alarm".into();
                return "ALARM:5\r\n".into(); // Probe fail — did not make contact within travel!
            }
        }

        self.exec_motion(&upper, false)
    }

    fn exec_motion(&mut self, upper: &str, is_jog: bool) -> String {
        let mut local_rel = self.relative_mode;
        let mut machine_coords = false;
        let mut target = [
            self.mpos[0] - self.wco[0],
            self.mpos[1] - self.wco[1],
            self.mpos[2] - self.wco[2],
        ];
        let mut has_xyz = false;

        for tok in upper.split_whitespace() {
            match tok {
                "G90" => {
                    local_rel = false;
                    if !is_jog {
                        self.relative_mode = false;
                    }
                }
                "G91" => {
                    local_rel = true;
                    if !is_jog {
                        self.relative_mode = true;
                    }
                }
                "G53" => machine_coords = true,
                "M5" | "M30" | "M2" => {
                    self.spindle_rpm = 0;
                    self.state = "Idle".into();
                }
                _ => {
                    if let Some(v) = tok.strip_prefix('X').and_then(|s| s.parse::<f64>().ok()) {
                        has_xyz = true;
                        target[0] = if local_rel { target[0] + v } else { v };
                    } else if let Some(v) = tok.strip_prefix('Y').and_then(|s| s.parse::<f64>().ok()) {
                        has_xyz = true;
                        target[1] = if local_rel { target[1] + v } else { v };
                    } else if let Some(v) = tok.strip_prefix('Z').and_then(|s| s.parse::<f64>().ok()) {
                        has_xyz = true;
                        target[2] = if local_rel { target[2] + v } else { v };
                    } else if let Some(v) = tok.strip_prefix('F').and_then(|s| s.parse::<f64>().ok()) {
                        self.feed_mm_min = v.max(1.0);
                    } else if let Some(v) = tok.strip_prefix('S').and_then(|s| s.parse::<u32>().ok()) {
                        self.spindle_rpm = v;
                    }
                }
            }
        }

        if has_xyz {
            let next_mpos = if machine_coords {
                target
            } else {
                [
                    target[0] + self.wco[0],
                    target[1] + self.wco[1],
                    target[2] + self.wco[2],
                ]
            };

            if self.soft_limits_enabled
                && (next_mpos[0] < -50.0
                    || next_mpos[0] > self.travel_mm[0]
                    || next_mpos[1] < -50.0
                    || next_mpos[1] > self.travel_mm[1]
                    || next_mpos[2] < -self.travel_mm[2]
                    || next_mpos[2] > self.travel_mm[2])
            {
                self.state = "Alarm".into();
                self.spindle_rpm = 0;
                return "ALARM:2\r\n".into();
            }

            self.mpos = next_mpos;
            self.blocks_executed += 1;
        }

        "ok\r\n".into()
    }
}

fn strip_comments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0usize;
    for ch in s.chars() {
        if ch == '(' {
            depth += 1;
        } else if ch == ')' && depth > 0 {
            depth -= 1;
        } else if ch == ';' && depth == 0 {
            break;
        } else if depth == 0 {
            out.push(ch);
        }
    }
    out
}

fn is_realtime_byte(b: u8) -> bool {
    matches!(b, b'?' | b'!' | b'~' | 0x18 | 0x90..=0x94 | 0x99..=0x9D)
}

fn handle_client(mut stream: TcpStream, fw: Arc<Mutex<VirtualGrblFirmware>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
    let _ = stream.write_all(b"\r\nGrbl 1.1h ['$' for help]\r\n");
    let _ = stream.flush();

    let mut line_acc = String::new();
    let mut buf = [0u8; 256];

    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for &b in &buf[..n] {
                    if is_realtime_byte(b) {
                        let resp = fw.lock().unwrap().handle_realtime_byte(b);
                        if let Some(r) = resp {
                            if stream.write_all(r.as_bytes()).is_err() {
                                return;
                            }
                            let _ = stream.flush();
                        }
                        continue;
                    }
                    if b == b'\n' || b == b'\r' {
                        if !line_acc.is_empty() {
                            let resp = fw.lock().unwrap().handle_line(&line_acc);
                            line_acc.clear();
                            if stream.write_all(resp.as_bytes()).is_err() {
                                return;
                            }
                            let _ = stream.flush();
                        }
                    } else if line_acc.len() < 256 {
                        line_acc.push(b as char);
                    }
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                continue;
            }
            Err(_) => break,
        }
    }
}

fn main() {
    tracing_subscriber::fmt::init();
    let addr = std::env::var("CARVEFORGE_VIRTUAL_CNC_ADDR").unwrap_or_else(|_| "127.0.0.1:7411".into());
    let listener = TcpListener::bind(&addr).expect("bind virtual GRBL CNC TCP port");
    let fw = Arc::new(Mutex::new(VirtualGrblFirmware::default()));
    tracing::info!("CarveForge Software CNC (GRBL 1.1h Firmware Emulator) listening on tcp://{}", addr);

    for stream in listener.incoming().flatten() {
        let fw_clone = fw.clone();
        std::thread::spawn(move || handle_client(stream, fw_clone));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grbl_emulator_matches_real_hardware_probe_wco_and_overrides() {
        let mut fw = VirtualGrblFirmware::default();
        assert_eq!(fw.handle_line("$J=G91 G21 X15.0 Y20.0 F1500"), "ok\r\n");
        assert_eq!(fw.handle_line("G10 L20 P1 X0 Y0"), "ok\r\n");
        // Reports MPos + WCO (NOT WPos), matching factory GRBL $10=1
        let status = fw.status_report();
        assert!(status.contains("MPos:15.000,20.000,14.000"));
        assert!(status.contains("WCO:15.000,20.000,0.000"));
        assert!(!status.contains("WPos:"));

        // Real GRBL G38.2 must NOT modify WCO on its own
        fw.probe_surface_z_mm = 2.5;
        let prb = fw.handle_line("G91 G38.2 Z-25 F100");
        assert!(prb.contains("[PRB:15.000,20.000,2.500:1]"));
        assert!((fw.wco[2] - 0.0).abs() < 1e-6, "G38.2 must not mutate WCO!");

        // Host must send G10 L20 P1 Z0 and retract G0 Z5 then G90
        assert_eq!(fw.handle_line("G10 L20 P1 Z0"), "ok\r\n");
        assert!((fw.wco[2] - 2.5).abs() < 1e-6);
        assert_eq!(fw.handle_line("G91 G0 Z5"), "ok\r\n");
        assert_eq!(fw.handle_line("G90"), "ok\r\n");
        assert!((fw.mpos[2] - 7.5).abs() < 1e-6);

        // Real-time feed/spindle overrides
        fw.handle_realtime_byte(0x91); // +10% feed
        fw.handle_realtime_byte(0x9B); // -10% spindle
        assert_eq!(fw.feed_override_pct, 110);
        assert_eq!(fw.spindle_override_pct, 90);

        // Soft limit crash check
        assert_eq!(fw.handle_line("G0 X2500.0"), "ALARM:2\r\n");
        assert_eq!(fw.state, "Alarm");
        assert!(fw.handle_line("$X").contains("ok"));
        assert_eq!(fw.state, "Idle");
    }
}
