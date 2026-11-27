use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Query, State,
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use cnc_cam::{
    generate_finishing_pass, generate_roughing_pass, run_preflight_audit, FinishingParams,
    RoughingParams, SafetyCheckItem, Toolpath,
};
use cnc_core::{
    calculate_feeds_and_speeds, default_machines, default_materials, default_tools, ClampZone,
    FeedRecommendation, MachineProfile, MaterialPreset, Stock, Tool,
};
use cnc_post::{generate_setup_sheet, post_process_gcode, PostDialect};
use cnc_relief::{apply_relief_modifiers, generate_sample_relief, Heightfield, ReliefModifiers};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Sender},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{broadcast, Mutex, RwLock};
use tower_http::cors::{AllowOrigin, CorsLayer};

const MAX_CAM_GRID_DIM: usize = 2048;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MachineStatus {
    connected: bool,
    port: String,
    mode: String, // "virtual" | "serial"
    state: String, // "Idle" | "Run" | "Hold" | "Alarm" | "Home"
    work_pos: [f64; 3],
    machine_pos: [f64; 3],
    wcs_offset: [f64; 3],
    feed_override_pct: u32,
    spindle_override_pct: u32,
    spindle_rpm: u32,
    line_current: usize,
    line_total: usize,
    last_message: String,
}

impl Default for MachineStatus {
    fn default() -> Self {
        Self {
            connected: true,
            port: "VIRTUAL-CNC".into(),
            mode: "virtual".into(),
            state: "Idle".into(),
            work_pos: [0.0, 0.0, 14.0],
            machine_pos: [0.0, 0.0, 14.0],
            wcs_offset: [0.0, 0.0, 0.0],
            feed_override_pct: 100,
            spindle_override_pct: 100,
            spindle_rpm: 0,
            line_current: 0,
            line_total: 0,
            last_message: "Virtual CNC Simulator ready — or select a USB Serial / Software CNC port.".into(),
        }
    }
}

enum SerialWorkerMsg {
    SendLine(String),
    /// Sends a sequence of G-code lines waiting for `ok` after each (e.g. safe Z-probe sequence!)
    SendSequence(Vec<String>),
    RealtimeByte(u8),
    StreamJob(Vec<String>),
    /// Clear an alarm: `$X`, preceded by a soft reset when GRBL is in a critical (limit) alarm.
    Unlock,
    Disconnect,
}

struct AppState {
    status: RwLock<MachineStatus>,
    tx: broadcast::Sender<MachineStatus>,
    stream_lines: RwLock<Vec<String>>,
    serial_tx: Mutex<Option<Sender<SerialWorkerMsg>>>,
    /// Incremented on every connect so an old worker thread exiting late never clears a newer connection.
    conn_gen: AtomicU64,
    /// Set once the last job block is acknowledged; cleared when the controller reports Idle (job truly finished).
    job_draining: AtomicBool,
    /// True while the worker is sending a job or command sequence (probe, trace).
    job_active: AtomicBool,
    /// Checker results by SHA-256 of the exact G-code text (the Start gate).
    verified: RwLock<std::collections::HashMap<String, VerifiedEntry>>,
    /// Serialises checker runs so concurrent requests can't multiply memory use.
    verify_slot: Mutex<()>,
    /// Set with `job_draining` when a probe/trace sequence (not a job) is finishing its moves.
    draining_quiet: AtomicBool,
    auth_token: String,
    lan_mode: bool,
    extra_allowed_origins: Vec<String>,
}

#[derive(Serialize)]
struct PresetsResponse {
    tools: Vec<Tool>,
    materials: Vec<MaterialPreset>,
    machines: Vec<MachineProfile>,
}

#[derive(Deserialize)]
struct FeedsRequest {
    tool: Tool,
    material: MaterialPreset,
    machine: MachineProfile,
    aggressiveness: f64,
}

#[derive(Deserialize)]
struct CamGenerateRequest {
    project_name: String,
    preset_relief: Option<String>,
    heightfield: Option<Heightfield>,
    modifiers: ReliefModifiers,
    stock: Stock,
    machine: MachineProfile,
    clamps: Vec<ClampZone>,
    roughing: Option<RoughingParams>,
    finishing: Option<FinishingParams>,
    dialect: PostDialect,
}

#[derive(Serialize)]
struct CamGenerateResponse {
    toolpaths: Vec<Toolpath>,
    preflight: Vec<SafetyCheckItem>,
    gcode: String,
    setup_sheet: String,
}

#[derive(Deserialize)]
struct ConnectRequest {
    port: String,
    baud: Option<u32>,
}

#[derive(Deserialize)]
struct MachineCommandRequest {
    action: String,
    dx: Option<f64>,
    dy: Option<f64>,
    dz: Option<f64>,
    axis: Option<String>,
    feed_override_pct: Option<u32>,
    spindle_override_pct: Option<u32>,
    stock_w_mm: Option<f64>,
    stock_h_mm: Option<f64>,
    stock_thickness_mm: Option<f64>,
    stock_origin: Option<String>,
    safe_z_mm: Option<f64>,
    probe_plate_mm: Option<f64>,
}

#[derive(Deserialize)]
struct StreamRequest {
    gcode: String,
    /// Must equal `OVERRIDE_PHRASE` to stream a file the checker has not passed. Logged.
    #[serde(default)]
    override_unverified: Option<String>,
}

/// Typed confirmation required to run G-code that the independent checker has not passed.
const OVERRIDE_PHRASE: &str = "RUN UNVERIFIED";

#[derive(Clone)]
struct VerifiedEntry {
    passed: bool,
    summary: String,
    at: std::time::Instant,
}

/// A checker pass is good for one start within this window (the UI re-checks on every Start anyway).
const VERIFY_VALID_FOR: Duration = Duration::from_secs(15 * 60);

#[derive(Serialize)]
struct SerialPortInfo {
    name: String,
    description: String,
}

#[derive(Deserialize)]
struct WsQuery {
    token: Option<String>,
}

fn is_private_lan_host(host: &str) -> bool {
    if host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let oct = ip.octets();
        return oct[0] == 10
            || (oct[0] == 172 && (16..=31).contains(&oct[1]))
            || (oct[0] == 192 && oct[1] == 168);
    }
    false
}

fn is_origin_allowed(origin: &str, lan_mode: bool, extra_allowed: &[String]) -> bool {
    if matches!(
        origin,
        "http://localhost:5173"
            | "http://127.0.0.1:5173"
            | "http://localhost:4173"
            | "http://127.0.0.1:4173"
            | "http://localhost:7410"
            | "http://127.0.0.1:7410"
            | "tauri://localhost"
    ) {
        return true;
    }
    if extra_allowed.iter().any(|o| o == origin) {
        return true;
    }
    if lan_mode {
        if let Some(rest) = origin.strip_prefix("http://").or_else(|| origin.strip_prefix("https://")) {
            let host = rest.split(':').next().unwrap_or("");
            if is_private_lan_host(host) {
                return true;
            }
        }
    }
    false
}

fn trace_bounds_for_origin(
    w: f64,
    h: f64,
    thickness: f64,
    safe_z: f64,
    origin: &str,
) -> (f64, f64, f64, f64, f64) {
    match origin {
        "top_center" => (-w * 0.5, -h * 0.5, w * 0.5, h * 0.5, safe_z),
        "spoilboard_bottom_left" => (0.0, 0.0, w, h, thickness + safe_z),
        _ => (0.0, 0.0, w, h, safe_z),
    }
}

fn require_auth(headers: &HeaderMap, state: &AppState) -> Result<(), (StatusCode, String)> {
    // Reject cross-origin requests from arbitrary public websites (works for both localhost & LAN/tablet mode!)
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        if !is_origin_allowed(origin, state.lan_mode, &state.extra_allowed_origins) {
            return Err((StatusCode::FORBIDDEN, format!("Origin '{}' is not allowed", origin)));
        }
    }
    let provided = headers
        .get("x-carveforge-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if provided != state.auth_token {
        return Err((
            StatusCode::UNAUTHORIZED,
            "Missing or invalid X-CarveForge-Token header".into(),
        ));
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();

    // Require an explicit session token (configurable via CARVEFORGE_TOKEN, default local dev key only on loopback)
    let host = std::env::var("CARVEFORGE_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let lan_mode = host != "127.0.0.1" && host != "localhost";
    let auth_token = std::env::var("CARVEFORGE_TOKEN").unwrap_or_else(|_| {
        if lan_mode {
            panic!("CARVEFORGE_TOKEN MUST be explicitly set when binding CARVEFORGE_HOST={}", host);
        }
        "carveforge-local-session".into()
    });
    let extra_allowed_origins: Vec<String> = std::env::var("CARVEFORGE_ALLOWED_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let (tx, _) = broadcast::channel(128);
    let state = Arc::new(AppState {
        status: RwLock::new(MachineStatus::default()),
        tx,
        stream_lines: RwLock::new(Vec::new()),
        serial_tx: Mutex::new(None),
        conn_gen: AtomicU64::new(0),
        job_draining: AtomicBool::new(false),
        job_active: AtomicBool::new(false),
        verified: RwLock::new(std::collections::HashMap::new()),
        verify_slot: Mutex::new(()),
        draining_quiet: AtomicBool::new(false),
        auth_token,
        lan_mode,
        extra_allowed_origins: extra_allowed_origins.clone(),
    });

    // Background virtual motion loop (runs only when mode == "virtual")
    let bg_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(120));
        loop {
            interval.tick().await;
            let mut st = bg_state.status.write().await;
            if st.mode == "virtual" && st.state == "Run" {
                let lines = bg_state.stream_lines.read().await;
                if st.line_current < lines.len() {
                    let line = &lines[st.line_current];
                    apply_virtual_gcode_line(&mut st, line);
                    st.line_current += 1;
                } else {
                    st.state = "Idle".into();
                    st.spindle_rpm = 0;
                    st.last_message = "Virtual job completed cleanly.".into();
                }
                let _ = bg_state.tx.send(st.clone());
            }
        }
    });

    // Dynamic CORS predicate: allows localhost, optional CARVEFORGE_ALLOWED_ORIGINS, and private LAN IPs in LAN mode!
    let cors_extra = extra_allowed_origins;
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, _| {
            origin
                .to_str()
                .map(|o| is_origin_allowed(o, lan_mode, &cors_extra))
                .unwrap_or(false)
        }))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderName::from_static("x-carveforge-token"),
        ]);

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/presets", get(get_presets))
        .route("/api/feeds", post(calc_feeds))
        .route("/api/cam/generate", post(cam_generate))
        .route("/api/machine/ports", get(list_ports))
        .route("/api/machine/connect", post(connect_machine))
        .route("/api/machine/status", get(get_status))
        .route("/api/machine/command", post(machine_command))
        .route("/api/machine/stream", post(start_stream))
        // Verify packages carry design grids (compact base64 floats); only this route accepts large bodies.
        .route("/api/verify", post(verify_job).layer(DefaultBodyLimit::max(96 * 1024 * 1024)))
        // Pure-G-code HQ/Ultra 3D preview simulation (never touches the Start-gate verified cache!)
        .route("/api/preview/simulate", post(preview_simulate).layer(DefaultBodyLimit::max(96 * 1024 * 1024)))
        .route("/ws/machine", get(ws_handler))
        .layer(cors)
        .with_state(state);

    let port: u16 = std::env::var("CARVEFORGE_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(7410);
    let addr: SocketAddr = format!("{}:{}", host, port).parse().unwrap();

    tracing::info!("CarveForge cnc-daemon listening on http://{} (CORS + token auth active)", addr);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

async fn health() -> impl IntoResponse {
    Json(serde_json::json!({
        "name": "carveforge-daemon",
        "version": env!("CARGO_PKG_VERSION"),
        "status": "ok",
        "auth_required": true
    }))
}

async fn get_presets() -> Json<PresetsResponse> {
    Json(PresetsResponse {
        tools: default_tools(),
        materials: default_materials(),
        machines: default_machines(),
    })
}

async fn calc_feeds(Json(req): Json<FeedsRequest>) -> Json<FeedRecommendation> {
    Json(calculate_feeds_and_speeds(
        &req.tool,
        &req.material,
        &req.machine,
        req.aggressiveness,
    ))
}

async fn cam_generate(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(req): Json<CamGenerateRequest>,
) -> Result<Json<CamGenerateResponse>, (StatusCode, String)> {
    require_auth(&headers, &state)?;

    if let Some(ref hf) = req.heightfield {
        if hf.width == 0
            || hf.height == 0
            || hf.width > MAX_CAM_GRID_DIM
            || hf.height > MAX_CAM_GRID_DIM
            || hf.data.len() != hf.width * hf.height
        {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Heightfield dimensions must be 1..={0} and match data length", MAX_CAM_GRID_DIM),
            ));
        }
    }

    // Offload CPU-heavy toolpath generation off Tokio async worker threads!
    let result = tokio::task::spawn_blocking(move || {
        let raw_hf = match req.heightfield {
            Some(hf) => hf,
            None => {
                let preset = req.preset_relief.as_deref().unwrap_or("celtic_medallion");
                generate_sample_relief(preset, 128, 128, req.stock.width_mm, req.stock.height_mm)
            }
        };

        let relief_z = apply_relief_modifiers(&raw_hf, &req.modifiers);
        let mut toolpaths = Vec::new();
        let mut prev_surface = None;

        if let Some(rough) = &req.roughing {
            let (tp, surf) = generate_roughing_pass(&relief_z, &req.stock, rough);
            toolpaths.push(tp);
            prev_surface = Some(surf);
        }

        if let Some(fin) = &req.finishing {
            let (tp, _) = generate_finishing_pass(&relief_z, &req.stock, fin, prev_surface.as_ref());
            toolpaths.push(tp);
        }

        let preflight = run_preflight_audit(&toolpaths, &req.stock, &req.machine, &req.clamps);
        let gcode = post_process_gcode(
            &req.project_name,
            &toolpaths,
            &req.stock,
            &req.machine,
            req.dialect,
        );
        let setup_sheet = generate_setup_sheet(&req.project_name, &toolpaths, &req.stock, req.dialect);

        CamGenerateResponse {
            toolpaths,
            preflight,
            gcode,
            setup_sheet,
        }
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("CAM worker panicked: {}", e)))?;

    Ok(Json(result))
}

async fn list_ports(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<SerialPortInfo>>, (StatusCode, String)> {
    require_auth(&headers, &state)?;
    let mut out = vec![SerialPortInfo {
        name: "VIRTUAL-CNC".into(),
        description: "Built-in Virtual CNC Simulator (In-Process)".into(),
    }];
    if TcpStream::connect_timeout(
        &"127.0.0.1:7411".parse().unwrap(),
        Duration::from_millis(80),
    )
    .is_ok()
    {
        out.push(SerialPortInfo {
            name: "TCP-GRBL://127.0.0.1:7411".into(),
            description: "Software CNC — Live GRBL 1.1h Firmware Emulator (HIL)".into(),
        });
    }
    if let Ok(ports) = serialport::available_ports() {
        for p in ports {
            out.push(SerialPortInfo {
                name: p.port_name,
                description: format!("{:?}", p.port_type),
            });
        }
    }
    Ok(Json(out))
}

async fn connect_machine(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(req): Json<ConnectRequest>,
) -> Result<Json<MachineStatus>, (StatusCode, String)> {
    require_auth(&headers, &state)?;

    // Any new connect (virtual or hardware) supersedes the previous worker.
    let gen = state.conn_gen.fetch_add(1, Ordering::SeqCst) + 1;
    state.job_draining.store(false, Ordering::SeqCst);
    state.job_active.store(false, Ordering::SeqCst);
    if let Some(old_tx) = state.serial_tx.lock().await.take() {
        let _ = old_tx.send(SerialWorkerMsg::Disconnect);
    }

    if req.port == "VIRTUAL-CNC" {
        let mut st = state.status.write().await;
        *st = MachineStatus::default();
        let snap = st.clone();
        let _ = state.tx.send(snap.clone());
        return Ok(Json(snap));
    }

    let baud = req.baud.unwrap_or(115_200);
    let port_name = req.port.clone();

    let (mut reader_box, mut writer_box): (Box<dyn Read + Send>, Box<dyn Write + Send>) =
        if let Some(addr) = port_name.strip_prefix("TCP-GRBL://") {
            let stream = TcpStream::connect_timeout(
                &addr.parse().map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        format!("Invalid TCP address: {}", e),
                    )
                })?,
                Duration::from_millis(400),
            )
            .map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    format!("Failed to connect to {}: {}", addr, e),
                )
            })?;
            // Disable Nagle: GRBL's send-and-wait-for-`ok` protocol otherwise stalls ~40ms per line
            // (Nagle + delayed ACK), capping TCP/WiFi streaming (emulator, FluidNC telnet) at ~25 lines/s.
            let _ = stream.set_nodelay(true);
            let _ = stream.set_read_timeout(Some(Duration::from_millis(60)));
            let writer = stream
                .try_clone()
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            (Box::new(stream), Box::new(writer))
        } else {
            let port_handle = serialport::new(&port_name, baud)
                .timeout(Duration::from_millis(60))
                .open()
                .map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        format!("Failed to open {}: {}", port_name, e),
                    )
                })?;
            let writer = port_handle
                .try_clone()
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            (Box::new(port_handle), Box::new(writer))
        };

    let (cmd_tx, cmd_rx) = mpsc::channel::<SerialWorkerMsg>();
    *state.serial_tx.lock().await = Some(cmd_tx);

    {
        let mut st = state.status.write().await;
        st.connected = true;
        st.port = port_name.clone();
        st.mode = "serial".into();
        st.state = "Idle".into();
        st.line_current = 0;
        st.line_total = 0;
        st.last_message = format!(
            "Connected to {} (Live GRBL 1.1 protocol bridge active)",
            port_name
        );
        let _ = state.tx.send(st.clone());
    }

    let worker_state = state.clone();
    let rt_handle = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        /// What each line we sent is waiting on, in send order (GRBL answers strictly in order).
        enum Pending {
            /// A streamed job block (1-based block number) and its size in GRBL's RX buffer.
            Job { block: usize, bytes: usize },
            /// A line of a short command sequence (probe, trace): always send-and-wait.
            Seq,
            Adhoc(String),
        }
        /// GRBL's serial RX buffer is 128 bytes; character counting keeps one byte spare (grbl stream.py).
        const RX_BUDGET: usize = 127;
        let line_bytes = |l: &str| l.len() + 1;

        // Marks the controller as gone and, if this worker is still the current connection, drops its
        // command channel so the API stops reporting success for commands that can no longer be delivered.
        let shutdown = |msg: String| {
            rt_handle.block_on(async {
                if worker_state.conn_gen.load(Ordering::SeqCst) == gen {
                    *worker_state.serial_tx.lock().await = None;
                    worker_state.job_draining.store(false, Ordering::SeqCst);
                    worker_state.job_active.store(false, Ordering::SeqCst);
                    let mut st = worker_state.status.write().await;
                    st.connected = false;
                    st.state = "Alarm".into();
                    st.spindle_rpm = 0;
                    st.last_message = msg;
                    let _ = worker_state.tx.send(st.clone());
                }
            });
        };

        let mut rx_buf: Vec<u8> = Vec::with_capacity(512);
        let mut chunk = [0u8; 256];
        let mut job_queue: Vec<String> = Vec::new();
        let mut job_idx: usize = 0;
        let mut job_is_stream = false;
        let mut pending: VecDeque<Pending> = VecDeque::new();
        let mut last_poll = std::time::Instant::now();
        // GRBL 1.1 limit alarms print "[MSG:Reset to continue]" and ignore every line (even `$X`) until Ctrl-X.
        let mut critical_alarm = false;
        let mut unlock_after_banner = false;

        loop {
            while let Ok(msg) = cmd_rx.try_recv() {
                match msg {
                    SerialWorkerMsg::Disconnect => return,
                    SerialWorkerMsg::RealtimeByte(b) => {
                        if writer_box
                            .write_all(&[b])
                            .and_then(|_| writer_box.flush())
                            .is_err()
                        {
                            shutdown("Write to controller failed — connection lost!".into());
                            return;
                        }
                        if b == 0x18 {
                            critical_alarm = false;
                            // Soft reset flushes GRBL's buffers: nothing we sent will be answered.
                            job_queue.clear();
                            job_idx = 0;
                            pending.clear();
                            worker_state.job_draining.store(false, Ordering::SeqCst);
                            worker_state.job_active.store(false, Ordering::SeqCst);
                        }
                    }
                    SerialWorkerMsg::SendLine(l) => {
                        let l = l.trim().to_string();
                        if send_line(&mut writer_box, &l).is_err() {
                            shutdown("Write to controller failed — connection lost!".into());
                            return;
                        }
                        pending.push_back(Pending::Adhoc(l));
                    }
                    SerialWorkerMsg::Unlock => {
                        if critical_alarm {
                            // `$X` would be silently ignored: soft-reset first, send `$X` once GRBL re-announces.
                            if writer_box.write_all(&[0x18]).and_then(|_| writer_box.flush()).is_err() {
                                shutdown("Write to controller failed — connection lost!".into());
                                return;
                            }
                            critical_alarm = false;
                            unlock_after_banner = true;
                            job_queue.clear();
                            job_idx = 0;
                            pending.clear();
                        } else {
                            if send_line(&mut writer_box, "$X").is_err() {
                                shutdown("Write to controller failed — connection lost!".into());
                                return;
                            }
                            pending.push_back(Pending::Adhoc("$X".into()));
                        }
                    }
                    SerialWorkerMsg::SendSequence(lines) => {
                        if job_queue.len() <= job_idx {
                            job_queue = lines;
                            job_idx = 0;
                            job_is_stream = false;
                            worker_state.job_active.store(true, Ordering::SeqCst);
                        }
                    }
                    SerialWorkerMsg::StreamJob(lines) => {
                        if job_queue.len() <= job_idx {
                            job_queue = lines;
                            job_idx = 0;
                            job_is_stream = true;
                            worker_state.job_active.store(true, Ordering::SeqCst);
                        }
                    }
                }
            }

            // Jobs: character counting — keep GRBL's 128-byte RX buffer topped up so the planner never starves
            // on dense relief code. Sequences (probe, trace): send-and-wait, one line at a time.
            let mut sent_any = false;
            loop {
                if job_idx >= job_queue.len() {
                    break;
                }
                let in_flight: usize = pending
                    .iter()
                    .map(|p| match p {
                        Pending::Job { bytes, .. } => *bytes,
                        _ => 64, // unknown-size lines: be conservative
                    })
                    .sum();
                let next = &job_queue[job_idx];
                let fits = if job_is_stream {
                    pending.iter().all(|p| matches!(p, Pending::Job { .. }))
                        && (pending.is_empty() || in_flight + line_bytes(next) <= RX_BUDGET)
                } else {
                    pending.is_empty()
                };
                if !fits {
                    break;
                }
                if send_line(&mut writer_box, next).is_err() {
                    shutdown(format!(
                        "Write to controller failed at block {} — connection lost!",
                        job_idx + 1
                    ));
                    return;
                }
                pending.push_back(if job_is_stream {
                    Pending::Job { block: job_idx + 1, bytes: line_bytes(next) }
                } else {
                    Pending::Seq
                });
                job_idx += 1;
                sent_any = true;
            }
            if sent_any && job_is_stream {
                let (idx_now, total) = (job_idx, job_queue.len());
                rt_handle.block_on(async {
                    let mut st = worker_state.status.write().await;
                    st.line_current = idx_now;
                    st.line_total = total;
                    let _ = worker_state.tx.send(st.clone());
                });
            }
            if pending.is_empty() && !job_queue.is_empty() && job_idx >= job_queue.len() {
                // Every block acknowledged — but GRBL may still be executing its planner buffer.
                let total = job_queue.len();
                job_queue.clear();
                job_idx = 0;
                worker_state.job_active.store(false, Ordering::SeqCst);
                if !job_is_stream {
                    // A probe/trace sequence is "sent" but its moves are still running: stay busy until Idle.
                    worker_state.draining_quiet.store(true, Ordering::SeqCst);
                    worker_state.job_draining.store(true, Ordering::SeqCst);
                }
                if job_is_stream {
                    worker_state.draining_quiet.store(false, Ordering::SeqCst);
                    worker_state.job_draining.store(true, Ordering::SeqCst);
                    rt_handle.block_on(async {
                        let mut st = worker_state.status.write().await;
                        st.last_message = format!(
                            "All {} blocks sent — controller finishing buffered moves…",
                            total
                        );
                        let _ = worker_state.tx.send(st.clone());
                    });
                }
            }

            if last_poll.elapsed() >= Duration::from_millis(200) {
                if writer_box
                    .write_all(b"?")
                    .and_then(|_| writer_box.flush())
                    .is_err()
                {
                    shutdown("Write to controller failed — connection lost!".into());
                    return;
                }
                last_poll = std::time::Instant::now();
            }

            match reader_box.read(&mut chunk) {
                Ok(0) => {
                    shutdown(
                        "Controller disconnected unexpectedly! Reconnect before sending commands."
                            .into(),
                    );
                    return;
                }
                Ok(n) => {
                    rx_buf.extend_from_slice(&chunk[..n]);
                    while let Some(pos) = rx_buf.iter().position(|&b| b == b'\n') {
                        let raw_line: Vec<u8> = rx_buf.drain(..=pos).collect();
                        let line_str = String::from_utf8_lossy(&raw_line);
                        let trimmed = line_str.trim();
                        if trimmed == "ok" {
                            pending.pop_front();
                        } else if trimmed.starts_with("[MSG:Reset to continue]") {
                            critical_alarm = true;
                        } else if trimmed.starts_with("Grbl ") {
                            // Controller (re)started: anything in flight was flushed.
                            pending.clear();
                            if unlock_after_banner {
                                unlock_after_banner = false;
                                if send_line(&mut writer_box, "$X").is_err() {
                                    shutdown("Write to controller failed — connection lost!".into());
                                    return;
                                }
                                pending.push_back(Pending::Adhoc("$X".into()));
                            }
                        } else if trimmed.starts_with('<') && trimmed.ends_with('>') {
                            parse_grbl_status_frame(&rt_handle, &worker_state, trimmed);
                        } else if trimmed.starts_with("[PRB:") {
                            let msg = trimmed.to_string();
                            rt_handle.block_on(async {
                                let mut st = worker_state.status.write().await;
                                st.last_message = format!("Probe contact confirmed: {}", msg);
                                let _ = worker_state.tx.send(st.clone());
                            });
                        } else if trimmed.starts_with("error:") {
                            let msg = trimmed.to_string();
                            match pending.pop_front() {
                                Some(Pending::Adhoc(cmd)) => {
                                    // A rejected jog/zero/etc. is reported but does NOT abort a running job.
                                    rt_handle.block_on(async {
                                        let mut st = worker_state.status.write().await;
                                        st.last_message = format!("Controller rejected `{}`: {}", cmd, msg);
                                        let _ = worker_state.tx.send(st.clone());
                                    });
                                }
                                Some(Pending::Job { block, .. }) => {
                                    // Blocks after the rejected one may already sit in GRBL's buffer and would run
                                    // from a wrong position: stop sending AND feed-hold so nothing moves unexpectedly.
                                    let buffered = pending.iter().filter(|p| matches!(p, Pending::Job { .. })).count();
                                    let held = buffered > 0
                                        && writer_box.write_all(b"!").and_then(|_| writer_box.flush()).is_ok();
                                    job_queue.clear();
                                    job_idx = 0;
                                    worker_state.job_draining.store(false, Ordering::SeqCst);
                    worker_state.job_active.store(false, Ordering::SeqCst);
                                    rt_handle.block_on(async {
                                        let mut st = worker_state.status.write().await;
                                        st.last_message = if held {
                                            format!(
                                                "Controller rejected block {}: {} — streaming stopped and FEED HOLD applied ({} later block(s) were already buffered). Resume runs them; E-Stop discards them.",
                                                block, msg, buffered
                                            )
                                        } else {
                                            format!("Controller rejected block {}: {} — streaming stopped.", block, msg)
                                        };
                                        let _ = worker_state.tx.send(st.clone());
                                    });
                                }
                                _ => {
                                    // A rejected sequence line (probe/trace): stop the sequence; later steps depend on it.
                                    job_queue.clear();
                                    job_idx = 0;
                                    worker_state.job_draining.store(false, Ordering::SeqCst);
                    worker_state.job_active.store(false, Ordering::SeqCst);
                                    rt_handle.block_on(async {
                                        let mut st = worker_state.status.write().await;
                                        st.last_message = format!("Controller rejected a command: {} — sequence stopped.", msg);
                                        let _ = worker_state.tx.send(st.clone());
                                    });
                                }
                            }
                        } else if trimmed.starts_with("ALARM:") {
                            // Alarms reset GRBL: its buffers are flushed and pending lines will never be answered.
                            pending.clear();
                            job_queue.clear();
                            job_idx = 0;
                            worker_state.job_draining.store(false, Ordering::SeqCst);
                            worker_state.job_active.store(false, Ordering::SeqCst);
                            let msg = trimmed.to_string();
                            rt_handle.block_on(async {
                                let mut st = worker_state.status.write().await;
                                st.state = "Alarm".into();
                                st.last_message = format!("Controller reported: {}", msg);
                                let _ = worker_state.tx.send(st.clone());
                            });
                        }
                    }
                }
                Err(ref e)
                    if e.kind() == std::io::ErrorKind::TimedOut
                        || e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => {
                    shutdown(format!(
                        "Read from controller failed ({}) — check the USB cable!",
                        e
                    ));
                    return;
                }
            }
        }
    });

    Ok(Json(state.status.read().await.clone()))
}

/// Real-time byte sequence moving an override from `cur` to `target` (clamped 10–200%).
/// `codes` = [reset, +10, -10, +1, -1].
fn override_bytes(cur: u32, target: u32, codes: [u8; 5]) -> Vec<u8> {
    let target = target.clamp(10, 200) as i32;
    if target == 100 {
        return vec![codes[0]];
    }
    let mut out = Vec::new();
    let mut cur = cur as i32;
    while (target - cur).abs() >= 10 {
        if target > cur {
            out.push(codes[1]);
            cur += 10;
        } else {
            out.push(codes[2]);
            cur -= 10;
        }
    }
    while cur != target {
        if target > cur {
            out.push(codes[3]);
            cur += 1;
        } else {
            out.push(codes[4]);
            cur -= 1;
        }
    }
    out
}

/// Writes one G-code line as a single write (so it goes out as one TCP segment / serial burst).
fn send_line(w: &mut Box<dyn Write + Send>, line: &str) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(line.len() + 1);
    buf.extend_from_slice(line.as_bytes());
    buf.push(b'\n');
    w.write_all(&buf)?;
    w.flush()
}

/// Parses real GRBL 1.1 status frames, including `MPos`, `WPos`, `WCO` (Work Coordinate Offset),
/// `FS` (feed & spindle), and `Ov` (feed/rapid/spindle override percentages)!
fn parse_grbl_status_frame(rt: &tokio::runtime::Handle, state: &Arc<AppState>, frame: &str) {
    let inner = frame.trim_start_matches('<').trim_end_matches('>');
    let parts: Vec<&str> = inner.split('|').collect();
    if parts.is_empty() {
        return;
    }
    let st_name = parts[0].split(':').next().unwrap_or("Idle").to_string();
    let mut mpos: Option<[f64; 3]> = None;
    let mut wpos: Option<[f64; 3]> = None;
    let mut wco: Option<[f64; 3]> = None;
    let mut ov: Option<(u32, u32)> = None;
    let mut rpm: Option<u32> = None;

    for p in parts.iter().skip(1) {
        if let Some(rest) = p.strip_prefix("MPos:") {
            let nums: Vec<f64> = rest.split(',').filter_map(|s| s.parse().ok()).collect();
            if nums.len() >= 3 {
                mpos = Some([nums[0], nums[1], nums[2]]);
            }
        } else if let Some(rest) = p.strip_prefix("WPos:") {
            let nums: Vec<f64> = rest.split(',').filter_map(|s| s.parse().ok()).collect();
            if nums.len() >= 3 {
                wpos = Some([nums[0], nums[1], nums[2]]);
            }
        } else if let Some(rest) = p.strip_prefix("WCO:") {
            let nums: Vec<f64> = rest.split(',').filter_map(|s| s.parse().ok()).collect();
            if nums.len() >= 3 {
                wco = Some([nums[0], nums[1], nums[2]]);
            }
        } else if let Some(rest) = p.strip_prefix("Ov:") {
            let nums: Vec<u32> = rest.split(',').filter_map(|s| s.parse().ok()).collect();
            if nums.len() >= 3 {
                ov = Some((nums[0], nums[2]));
            }
        } else if let Some(rest) = p.strip_prefix("FS:") {
            let nums: Vec<f64> = rest.split(',').filter_map(|s| s.parse().ok()).collect();
            if nums.len() >= 2 {
                rpm = Some(nums[1].round() as u32);
            }
        }
    }

    rt.block_on(async {
        let mut st = state.status.write().await;
        // Job is only finished once GRBL has executed its buffered moves and reports Idle.
        if st_name == "Idle" && state.job_draining.swap(false, Ordering::SeqCst) && !state.draining_quiet.swap(false, Ordering::SeqCst) {
            st.last_message = "Hardware job completed cleanly.".into();
        }
        st.state = st_name;
        if let Some(offset) = wco {
            st.wcs_offset = offset;
        }
        if let Some((f_ov, s_ov)) = ov {
            st.feed_override_pct = f_ov;
            st.spindle_override_pct = s_ov;
        }
        if let Some(s) = rpm {
            st.spindle_rpm = s;
        }
        if let Some(m) = mpos {
            st.machine_pos = m;
            if wpos.is_none() {
                for i in 0..3 {
                    st.work_pos[i] = m[i] - st.wcs_offset[i];
                }
            }
        }
        if let Some(w) = wpos {
            st.work_pos = w;
            if mpos.is_none() {
                for i in 0..3 {
                    st.machine_pos[i] = w[i] + st.wcs_offset[i];
                }
            }
        }
        let _ = state.tx.send(st.clone());
    });
}

async fn get_status(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<MachineStatus>, (StatusCode, String)> {
    require_auth(&headers, &state)?;
    Ok(Json(state.status.read().await.clone()))
}

async fn machine_command(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(cmd): Json<MachineCommandRequest>,
) -> Result<Json<MachineStatus>, (StatusCode, String)> {
    require_auth(&headers, &state)?;

    let hw_tx = state.serial_tx.lock().await.clone();
    if hw_tx.is_none() && state.status.read().await.mode == "serial" {
        // We were on real hardware and the link dropped: never pretend a command (least of all E-stop) was sent.
        let what = if matches!(cmd.action.as_str(), "estop" | "hold") {
            "E-STOP/FEED HOLD WAS NOT SENT — use the machine's physical E-stop"
        } else {
            "command not sent"
        };
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            format!(
                "Controller disconnected — {}. Reconnect the port first.",
                what
            ),
        ));
    }
    if let Some(serial_tx) = hw_tx {
        let send = |msg: SerialWorkerMsg| -> Result<(), (StatusCode, String)> {
            serial_tx.send(msg).map_err(|_| {
                // The worker is gone: nothing is running, so never leave the job flag stuck on.
                state.job_active.store(false, Ordering::SeqCst);
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Controller link closed — command not sent. Reconnect the port first.".to_string(),
                )
            })
        };
        // Motion/zeroing commands are refused while a job is running or paused, so a stray click can't
        // inject moves into (or corrupt the work offsets of) a job in progress.
        let cur_state = state.status.read().await.state.clone();
        let busy = matches!(cur_state.as_str(), "Run" | "Hold" | "Door")
            || state.job_draining.load(Ordering::SeqCst)
            || state.job_active.load(Ordering::SeqCst);
        // While jogging, more jogs are fine, but zeroing/probing/homing/tracing would act on a moving machine.
        let jogging = cur_state == "Jog";
        if (busy && matches!(cmd.action.as_str(), "jog" | "home" | "zero" | "probe_z" | "trace"))
            || (jogging && matches!(cmd.action.as_str(), "home" | "zero" | "probe_z" | "trace"))
        {
            let why = if matches!(cur_state.as_str(), "Run" | "Hold" | "Door" | "Jog") {
                format!("the machine is in {}", cur_state)
            } else {
                "a job, probe or trace is still running".to_string()
            };
            return Err((
                StatusCode::CONFLICT,
                format!("Cannot {} while {} — wait for it to finish or stop it.", cmd.action, why),
            ));
        }
        match cmd.action.as_str() {
            "jog" => {
                let dx = cmd.dx.unwrap_or(0.0);
                let dy = cmd.dy.unwrap_or(0.0);
                let dz = cmd.dz.unwrap_or(0.0);
                send(SerialWorkerMsg::SendLine(format!(
                    "$J=G91 G21 X{:.3} Y{:.3} Z{:.3} F1500",
                    dx, dy, dz
                )))?;
            }
            "home" => send(SerialWorkerMsg::SendLine("$H".into()))?,
            "zero" => {
                let line = match cmd.axis.as_deref().unwrap_or("all") {
                    "x" => "G10 L20 P1 X0",
                    "y" => "G10 L20 P1 Y0",
                    "z" => "G10 L20 P1 Z0",
                    _ => "G10 L20 P1 X0 Y0 Z0",
                };
                send(SerialWorkerMsg::SendLine(line.into()))?;
            }
            "probe_z" => {
                // 1) relative probe down ≤25mm at 100mm/min, 2) Z = plate thickness at contact,
                // 3) retract +5mm, 4) restore absolute mode. Any ALARM aborts the remaining steps.
                let plate = cmd.probe_plate_mm.unwrap_or(0.0).clamp(0.0, 50.0);
                state.job_active.store(true, Ordering::SeqCst);
                send(SerialWorkerMsg::SendSequence(vec![
                    "G91 G21 G38.2 Z-25 F100".into(),
                    format!("G10 L20 P1 Z{:.3}", plate),
                    "G91 G0 Z5".into(),
                    "G90".into(),
                ]))?;
                let mut st = state.status.write().await;
                st.last_message = format!(
                    "Z Touch Probe started (plate {:.2}mm: G91 G38.2 → G10 L20 Z{:.2} → Retract +5mm)...",
                    plate, plate
                );
                let _ = state.tx.send(st.clone());
            }
            "trace" => {
                let w = cmd.stock_w_mm.unwrap_or(100.0).clamp(1.0, 2000.0);
                let h = cmd.stock_h_mm.unwrap_or(100.0).clamp(1.0, 2000.0);
                let thickness = cmd.stock_thickness_mm.unwrap_or(19.0).clamp(1.0, 300.0);
                let sz = cmd.safe_z_mm.unwrap_or(14.0).clamp(2.0, 100.0);
                let origin = cmd.stock_origin.as_deref().unwrap_or("top_front_left");
                let (x0, y0, x1, y1, z_safe) = trace_bounds_for_origin(w, h, thickness, sz, origin);
                state.job_active.store(true, Ordering::SeqCst);
                send(SerialWorkerMsg::SendSequence(vec![
                    format!("G90 G21 G0 Z{:.3}", z_safe),
                    format!("G0 X{:.3} Y{:.3}", x0, y0),
                    format!("G0 X{:.3} Y{:.3}", x1, y0),
                    format!("G0 X{:.3} Y{:.3}", x1, y1),
                    format!("G0 X{:.3} Y{:.3}", x0, y1),
                    format!("G0 X{:.3} Y{:.3}", x0, y0),
                ]))?;
                let mut st = state.status.write().await;
                st.last_message = format!(
                    "Dry-Run Perimeter Trace ({:.0}×{:.0}mm, {} at Z={:.1}mm) sent.",
                    w, h, origin, z_safe
                );
                let _ = state.tx.send(st.clone());
            }
            "override" => {
                // GRBL 1.1 real-time overrides: 0x90 reset, ±10% coarse, ±1% fine (feed 0x90–0x94, spindle 0x99–0x9D).
                let (cur_f, cur_s) = {
                    let st = state.status.read().await;
                    (st.feed_override_pct, st.spindle_override_pct)
                };
                if let Some(target_f) = cmd.feed_override_pct {
                    for b in override_bytes(cur_f, target_f, [0x90, 0x91, 0x92, 0x93, 0x94]) {
                        send(SerialWorkerMsg::RealtimeByte(b))?;
                    }
                }
                if let Some(target_s) = cmd.spindle_override_pct {
                    for b in override_bytes(cur_s, target_s, [0x99, 0x9A, 0x9B, 0x9C, 0x9D]) {
                        send(SerialWorkerMsg::RealtimeByte(b))?;
                    }
                }
            }
            "hold" => {
                send(SerialWorkerMsg::RealtimeByte(b'!'))?;
                let mut st = state.status.write().await;
                st.last_message = "Feed Hold (!) sent to controller.".into();
                let _ = state.tx.send(st.clone());
            }
            "resume" => {
                send(SerialWorkerMsg::RealtimeByte(b'~'))?;
                let mut st = state.status.write().await;
                st.last_message = "Cycle Resume (~) sent to controller.".into();
                let _ = state.tx.send(st.clone());
            }
            "estop" => {
                send(SerialWorkerMsg::RealtimeByte(0x18))?;
                let mut st = state.status.write().await;
                st.state = "Alarm".into();
                st.spindle_rpm = 0;
                st.last_message =
                    "EMERGENCY STOP (0x18 soft reset) sent — click Clear Alarm ($X) to unlock."
                        .into();
                let _ = state.tx.send(st.clone());
            }
            "reset" => {
                send(SerialWorkerMsg::Unlock)?;
                let mut st = state.status.write().await;
                st.last_message = "Unlock ($X) sent to controller.".into();
                let _ = state.tx.send(st.clone());
            }
            other => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!("Unknown action '{}'", other),
                ));
            }
        }
        return Ok(Json(state.status.read().await.clone()));
    }

    // Virtual CNC Simulator handler
    let mut st = state.status.write().await;
    match cmd.action.as_str() {
        "jog" if st.state == "Idle" => {
            let dx = cmd.dx.unwrap_or(0.0);
            let dy = cmd.dy.unwrap_or(0.0);
            let dz = cmd.dz.unwrap_or(0.0);
            st.machine_pos[0] += dx;
            st.machine_pos[1] += dy;
            st.machine_pos[2] += dz;
            for i in 0..3 {
                st.work_pos[i] = st.machine_pos[i] - st.wcs_offset[i];
            }
            st.last_message = format!("Jogged Δ({:.2}, {:.2}, {:.2}) mm", dx, dy, dz);
        }
        "home" => {
            st.state = "Idle".into();
            st.machine_pos = [0.0, 0.0, 0.0];
            for i in 0..3 {
                st.work_pos[i] = -st.wcs_offset[i];
            }
            st.last_message = "Homing cycle ($H) complete.".into();
        }
        "zero" => {
            match cmd.axis.as_deref().unwrap_or("all") {
                "x" => st.wcs_offset[0] = st.machine_pos[0],
                "y" => st.wcs_offset[1] = st.machine_pos[1],
                "z" => st.wcs_offset[2] = st.machine_pos[2],
                _ => st.wcs_offset = st.machine_pos,
            }
            for i in 0..3 {
                st.work_pos[i] = st.machine_pos[i] - st.wcs_offset[i];
            }
            st.last_message = format!(
                "Work zero set (G10 L20 P1) for {}.",
                cmd.axis.unwrap_or_else(|| "XYZ".into())
            );
        }
        "probe_z" => {
            let plate = cmd.probe_plate_mm.unwrap_or(0.0).clamp(0.0, 50.0);
            st.wcs_offset[2] = -plate;
            st.machine_pos[2] = 5.0;
            st.work_pos[2] = plate + 5.0;
            st.last_message = format!(
                "Z Touch Probe complete (plate {:.2}mm) — retracted to Z=+{:.2}mm.",
                plate,
                plate + 5.0
            );
        }
        "trace" => {
            let w = cmd.stock_w_mm.unwrap_or(100.0);
            let h = cmd.stock_h_mm.unwrap_or(100.0);
            let thickness = cmd.stock_thickness_mm.unwrap_or(19.0);
            let sz = cmd.safe_z_mm.unwrap_or(14.0);
            let origin = cmd.stock_origin.as_deref().unwrap_or("top_front_left");
            let (x0, y0, _x1, _y1, z_safe) = trace_bounds_for_origin(w, h, thickness, sz, origin);
            st.work_pos = [x0, y0, z_safe];
            st.last_message = format!(
                "Dry-Run Perimeter Trace ({:.0}×{:.0}mm, {} at Z={:.1}mm) complete.",
                w, h, origin, z_safe
            );
        }
        "override" => {
            if let Some(f) = cmd.feed_override_pct {
                st.feed_override_pct = f.clamp(10, 200);
            }
            if let Some(s) = cmd.spindle_override_pct {
                st.spindle_override_pct = s.clamp(10, 200);
            }
            st.last_message = format!(
                "Overrides updated: Feed {}% | Spindle {}%",
                st.feed_override_pct, st.spindle_override_pct
            );
        }
        "hold" => {
            if st.state == "Run" {
                st.state = "Hold".into();
                st.last_message = "Feed Hold (!) active.".into();
            }
        }
        "resume" => {
            if st.state == "Hold" {
                st.state = "Run".into();
                st.last_message = "Cycle resumed (~).".into();
            }
        }
        "estop" => {
            st.state = "Alarm".into();
            st.spindle_rpm = 0;
            st.last_message = "EMERGENCY STOP TRIGGERED (0x18) — Spindle halted, motion aborted.".into();
        }
        "reset" => {
            st.state = "Idle".into();
            st.spindle_rpm = 0;
            st.line_current = 0;
            st.last_message = "Controller alarm cleared ($X) — Ready.".into();
        }
        _ => {}
    }
    let snapshot = st.clone();
    let _ = state.tx.send(snapshot.clone());
    Ok(Json(snapshot))
}

/// Runs a pure-G-code material-removal simulation for high-resolution 3D previewing.
/// Deliberately does NOT insert anything into `state.verified` so preview calls can never bypass the Start gate.
async fn preview_simulate(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(mut job): Json<cnc_verify::VerifyJob>,
) -> Result<Json<cnc_verify::VerifyReport>, (StatusCode, String)> {
    require_auth(&headers, &state)?;
    cnc_verify::validate(&job).map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid preview job: {}", e)))?;
    if job.return_surface_max_dim.is_none() {
        job.return_surface_max_dim = Some(1024);
    }
    let _permit = state.verify_slot.lock().await;
    let report = tokio::task::spawn_blocking(move || cnc_verify::simulate_preview(&job))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("preview simulator crashed: {}", e)))?;
    Ok(Json(report))
}

/// Runs the independent checker on a job package and remembers the result for the Start gate.
async fn verify_job(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(job): Json<cnc_verify::VerifyJob>,
) -> Result<Json<cnc_verify::VerifyReport>, (StatusCode, String)> {
    require_auth(&headers, &state)?;
    cnc_verify::validate(&job).map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid verify job: {}", e)))?;
    // One check at a time: each can use up to ~1 GB at the cell cap.
    let _permit = state.verify_slot.lock().await;
    let report = tokio::task::spawn_blocking(move || cnc_verify::verify(&job))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("checker crashed: {}", e)))?;
    tracing::info!("verify {}: {}", &report.gcode_sha256[..12], report.summary);
    let mut v = state.verified.write().await;
    if v.len() > 200 {
        v.clear(); // bounded memory; re-checking is cheap compared to a mistake
    }
    v.retain(|_, e| e.at.elapsed() < VERIFY_VALID_FOR);
    v.insert(
        report.gcode_sha256.clone(),
        VerifiedEntry { passed: report.passed, summary: report.summary.clone(), at: std::time::Instant::now() },
    );
    Ok(Json(report))
}

async fn start_stream(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(req): Json<StreamRequest>,
) -> Result<Json<MachineStatus>, (StatusCode, String)> {
    require_auth(&headers, &state)?;

    let lines: Vec<String> = req
        .gcode
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('(') && !l.starts_with('%'))
        .collect();
    let total = lines.len();
    if total == 0 {
        return Err((StatusCode::BAD_REQUEST, "The file has no G-code lines (only comments or blank) — nothing to run.".into()));
    }

    let hw_tx = state.serial_tx.lock().await.clone();
    if hw_tx.is_none() && state.status.read().await.mode == "serial" {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "Controller disconnected — job not started. Reconnect the port first.".into(),
        ));
    }
    if let Some(serial_tx) = hw_tx {
        // Start gate: only G-code the independent checker passed reaches a controller, byte for byte.
        let hash = cnc_verify::sha256_hex(&req.gcode);
        // Single use and time-limited: a pass can't be replayed after clamps, stock or tools changed.
        let entry = state
            .verified
            .write()
            .await
            .remove(&hash)
            .filter(|e| e.at.elapsed() < VERIFY_VALID_FOR);
        let overridden = req.override_unverified.as_deref() == Some(OVERRIDE_PHRASE);
        match (&entry, overridden) {
            (Some(e), _) if e.passed => {}
            (_, true) => {
                tracing::warn!(
                    "UNVERIFIED job streamed by typed override: sha256 {} ({})",
                    hash,
                    entry.as_ref().map(|e| e.summary.as_str()).unwrap_or("never checked")
                );
            }
            (Some(e), false) => {
                return Err((
                    StatusCode::PRECONDITION_REQUIRED,
                    format!("Checker did not pass this file — job not started. {}", e.summary),
                ));
            }
            (None, false) => {
                return Err((
                    StatusCode::PRECONDITION_REQUIRED,
                    "This exact G-code has not been checked — run it through /api/verify first. Job not started.".into(),
                ));
            }
        }
        let cur_state = state.status.read().await.state.clone();
        if cur_state != "Idle"
            || state.job_draining.load(Ordering::SeqCst)
            || state.job_active.load(Ordering::SeqCst)
        {
            return Err((
                StatusCode::CONFLICT,
                format!("Machine is {} (or a job is still running) — job not started.", cur_state),
            ));
        }
        state.job_active.store(true, Ordering::SeqCst);
        if serial_tx.send(SerialWorkerMsg::StreamJob(lines)).is_err() {
            state.job_active.store(false, Ordering::SeqCst);
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Controller link closed — job not started. Reconnect the port first.".to_string(),
            ));
        }
        let mut st = state.status.write().await;
        st.state = "Run".into();
        st.line_current = 0;
        st.line_total = total;
        st.last_message = if entry.as_ref().is_some_and(|e| e.passed) {
            format!("Streaming {} checker-verified blocks over live GRBL bridge...", total)
        } else {
            format!("Streaming {} UNVERIFIED blocks (typed override) — keep a hand on the E-stop.", total)
        };
        let snap = st.clone();
        let _ = state.tx.send(snap.clone());
        return Ok(Json(snap));
    }

    *state.stream_lines.write().await = lines;
    let mut st = state.status.write().await;
    st.state = "Run".into();
    st.line_current = 0;
    st.line_total = total;
    st.last_message = format!("Streaming {} G-code blocks (Virtual CNC)...", total);
    let snapshot = st.clone();
    let _ = state.tx.send(snapshot.clone());
    Ok(Json(snapshot))
}

async fn ws_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
    State(state): State<Arc<AppState>>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    // Enforce Origin check on WebSocket handshakes too — browsers send Origin on WS even without CORS!
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        if !is_origin_allowed(origin, state.lan_mode, &state.extra_allowed_origins) {
            return Err((StatusCode::FORBIDDEN, format!("WebSocket origin '{}' is not allowed", origin)));
        }
    }
    if q.token.as_deref() != Some(state.auth_token.as_str()) {
        return Err((StatusCode::UNAUTHORIZED, "Invalid WebSocket token".into()));
    }
    Ok(ws.on_upgrade(move |socket| handle_socket(socket, state)))
}

async fn handle_socket(mut socket: WebSocket, state: Arc<AppState>) {
    let mut rx = state.tx.subscribe();
    let init = state.status.read().await.clone();
    if let Ok(json) = serde_json::to_string(&init) {
        let _ = socket.send(Message::Text(json)).await;
    }
    loop {
        // Also poll the socket: that answers client pings (keepalive) and notices closed clients promptly.
        let update = tokio::select! {
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => continue,
            },
            update = rx.recv() => update,
        };
        let snapshot = match update {
            Ok(update) => update,
            // Do NOT kill the live status WebSocket if the client temporarily lags behind high-rate blocks!
            Err(broadcast::error::RecvError::Lagged(_)) => state.status.read().await.clone(),
            Err(broadcast::error::RecvError::Closed) => break,
        };
        if let Ok(json) = serde_json::to_string(&snapshot) {
            if socket.send(Message::Text(json)).await.is_err() {
                break;
            }
        }
    }
}

fn apply_virtual_gcode_line(st: &mut MachineStatus, line: &str) {
    for tok in line.split_whitespace() {
        let upper = tok.to_ascii_uppercase();
        if let Some(v) = upper.strip_prefix('X').and_then(|s| s.parse::<f64>().ok()) {
            st.work_pos[0] = v;
            st.machine_pos[0] = v + st.wcs_offset[0];
        } else if let Some(v) = upper.strip_prefix('Y').and_then(|s| s.parse::<f64>().ok()) {
            st.work_pos[1] = v;
            st.machine_pos[1] = v + st.wcs_offset[1];
        } else if let Some(v) = upper.strip_prefix('Z').and_then(|s| s.parse::<f64>().ok()) {
            st.work_pos[2] = v;
            st.machine_pos[2] = v + st.wcs_offset[2];
        } else if let Some(v) = upper.strip_prefix('S').and_then(|s| s.parse::<u32>().ok()) {
            st.spindle_rpm = v;
        } else if upper == "M5" {
            st.spindle_rpm = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_allowlist_blocks_public_sites_and_supports_lan_tablets() {
        assert!(is_origin_allowed("http://localhost:5173", false, &[]));
        assert!(!is_origin_allowed("https://evil.example", false, &[]));
        assert!(!is_origin_allowed("http://192.168.1.42:5173", false, &[]));
        // In LAN mode, private RFC-1918 tablet origins are allowed while public origins stay blocked
        assert!(is_origin_allowed("http://192.168.1.42:5173", true, &[]));
        assert!(is_origin_allowed("http://10.0.0.15:7410", true, &[]));
        assert!(!is_origin_allowed("https://evil.example", true, &[]));
    }

    #[test]
    fn dry_run_trace_respects_wcs_origin_modes() {
        assert_eq!(
            trace_bounds_for_origin(200.0, 100.0, 19.0, 14.0, "top_front_left"),
            (0.0, 0.0, 200.0, 100.0, 14.0)
        );
        assert_eq!(
            trace_bounds_for_origin(200.0, 100.0, 19.0, 14.0, "top_center"),
            (-100.0, -50.0, 100.0, 50.0, 14.0)
        );
        assert_eq!(
            trace_bounds_for_origin(200.0, 100.0, 19.0, 14.0, "spoilboard_bottom_left"),
            (0.0, 0.0, 200.0, 100.0, 33.0)
        );
    }
}
