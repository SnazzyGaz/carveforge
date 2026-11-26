use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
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
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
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
    Disconnect,
}

struct AppState {
    status: RwLock<MachineStatus>,
    tx: broadcast::Sender<MachineStatus>,
    stream_lines: RwLock<Vec<String>>,
    serial_tx: Mutex<Option<Sender<SerialWorkerMsg>>>,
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
}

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
                &addr
                    .parse()
                    .map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid TCP address: {}", e)))?,
                Duration::from_millis(400),
            )
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("Failed to connect to {}: {}", addr, e)))?;
            let _ = stream.set_read_timeout(Some(Duration::from_millis(60)));
            let writer = stream
                .try_clone()
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            (Box::new(stream), Box::new(writer))
        } else {
            let port_handle = serialport::new(&port_name, baud)
                .timeout(Duration::from_millis(60))
                .open()
                .map_err(|e| (StatusCode::BAD_REQUEST, format!("Failed to open {}: {}", port_name, e)))?;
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
        st.last_message = format!("Connected to {} (Live GRBL 1.1 protocol bridge active)", port_name);
        let _ = state.tx.send(st.clone());
    }

    // Dedicated OS thread using persistent byte buffer framing (NEVER drops partial lines across read timeouts!)
    let worker_state = state.clone();
    let rt_handle = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        let mut rx_buf: Vec<u8> = Vec::with_capacity(512);
        let mut chunk = [0u8; 256];
        let mut job_queue: Vec<String> = Vec::new();
        let mut job_idx: usize = 0;
        let mut awaiting_ok = false;
        let mut last_poll = std::time::Instant::now();

        loop {
            while let Ok(msg) = cmd_rx.try_recv() {
                match msg {
                    SerialWorkerMsg::Disconnect => return,
                    SerialWorkerMsg::RealtimeByte(b) => {
                        let _ = writer_box.write_all(&[b]);
                        let _ = writer_box.flush();
                        if b == 0x18 {
                            job_queue.clear();
                            job_idx = 0;
                            awaiting_ok = false;
                        }
                    }
                    SerialWorkerMsg::SendLine(l) => {
                        let _ = writeln!(writer_box, "{}", l.trim());
                        let _ = writer_box.flush();
                    }
                    SerialWorkerMsg::SendSequence(lines) => {
                        // Queue short synchronous sequences (e.g. safe Z-probe + G10 L20 + retract)
                        if job_queue.is_empty() {
                            job_queue = lines;
                            job_idx = 0;
                            awaiting_ok = false;
                        }
                    }
                    SerialWorkerMsg::StreamJob(lines) => {
                        job_queue = lines;
                        job_idx = 0;
                        awaiting_ok = false;
                    }
                }
            }

            if !awaiting_ok && job_idx < job_queue.len() {
                let block = &job_queue[job_idx];
                if writeln!(writer_box, "{}", block).is_ok() && writer_box.flush().is_ok() {
                    awaiting_ok = true;
                    job_idx += 1;
                    let idx_now = job_idx;
                    let total = job_queue.len();
                    rt_handle.block_on(async {
                        let mut st = worker_state.status.write().await;
                        if total > 5 {
                            st.state = "Run".into();
                        }
                        st.line_current = idx_now;
                        st.line_total = total;
                        let _ = worker_state.tx.send(st.clone());
                    });
                } else {
                    rt_handle.block_on(async {
                        let mut st = worker_state.status.write().await;
                        st.connected = false;
                        st.state = "Alarm".into();
                        st.last_message = format!("Serial write error at block {} — paused safely.", job_idx);
                        let _ = worker_state.tx.send(st.clone());
                    });
                    return;
                }
            } else if !awaiting_ok && !job_queue.is_empty() && job_idx >= job_queue.len() {
                let was_job = job_queue.len() > 5;
                job_queue.clear();
                rt_handle.block_on(async {
                    let mut st = worker_state.status.write().await;
                    st.state = "Idle".into();
                    if was_job {
                        st.last_message = "Hardware job completed cleanly.".into();
                    }
                    let _ = worker_state.tx.send(st.clone());
                });
            }

            if last_poll.elapsed() >= Duration::from_millis(220) {
                let _ = writer_box.write_all(b"?");
                let _ = writer_box.flush();
                last_poll = std::time::Instant::now();
            }

            // Read raw bytes into persistent buffer — partial lines survive 60ms timeouts intact!
            match reader_box.read(&mut chunk) {
                Ok(0) => {
                    rt_handle.block_on(async {
                        let mut st = worker_state.status.write().await;
                        st.connected = false;
                        st.state = "Alarm".into();
                        st.last_message = "Controller disconnected unexpectedly!".into();
                        let _ = worker_state.tx.send(st.clone());
                    });
                    return;
                }
                Ok(n) => {
                    rx_buf.extend_from_slice(&chunk[..n]);
                    while let Some(pos) = rx_buf.iter().position(|&b| b == b'\n') {
                        let raw_line: Vec<u8> = rx_buf.drain(..=pos).collect();
                        let line_str = String::from_utf8_lossy(&raw_line);
                        let trimmed = line_str.trim();
                        if trimmed == "ok" {
                            awaiting_ok = false;
                        } else if trimmed.starts_with('<') && trimmed.ends_with('>') {
                            parse_grbl_status_frame(&rt_handle, &worker_state, trimmed);
                        } else if trimmed.starts_with("[PRB:") {
                            let msg = trimmed.to_string();
                            rt_handle.block_on(async {
                                let mut st = worker_state.status.write().await;
                                st.last_message = format!("Probe contact confirmed: {}", msg);
                                let _ = worker_state.tx.send(st.clone());
                            });
                        } else if trimmed.starts_with("error:") || trimmed.starts_with("ALARM:") {
                            awaiting_ok = false;
                            job_queue.clear();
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
                Err(_) => {
                    rt_handle.block_on(async {
                        let mut st = worker_state.status.write().await;
                        st.connected = false;
                        st.state = "Alarm".into();
                        st.last_message = "Serial read error — check USB cable!".into();
                        let _ = worker_state.tx.send(st.clone());
                    });
                    return;
                }
            }
        }
    });

    Ok(Json(state.status.read().await.clone()))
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

    if let Some(serial_tx) = state.serial_tx.lock().await.as_ref() {
        match cmd.action.as_str() {
            "jog" => {
                let dx = cmd.dx.unwrap_or(0.0);
                let dy = cmd.dy.unwrap_or(0.0);
                let dz = cmd.dz.unwrap_or(0.0);
                let _ = serial_tx.send(SerialWorkerMsg::SendLine(format!(
                    "$J=G91 G21 X{:.3} Y{:.3} Z{:.3} F1500",
                    dx, dy, dz
                )));
            }
            "home" => {
                let _ = serial_tx.send(SerialWorkerMsg::SendLine("$H".into()));
            }
            "zero" => {
                let line = match cmd.axis.as_deref().unwrap_or("all") {
                    "x" => "G10 L20 P1 X0",
                    "y" => "G10 L20 P1 Y0",
                    "z" => "G10 L20 P1 Z0",
                    _ => "G10 L20 P1 X0 Y0 Z0",
                };
                let _ = serial_tx.send(SerialWorkerMsg::SendLine(line.into()));
            }
            "probe_z" => {
                // SAFE REAL-HARDWARE Z-PROBE SEQUENCE WITH TOUCH-PLATE THICKNESS:
                // 1) Relative G91 probe down up to 25mm at slow 100mm/min
                // 2) Set WCS Z=<plate_mm> at contact point (G10 L20 P1 Z{plate})
                // 3) Retract cleanly +5mm in G91, then restore G90 absolute mode!
                let plate = cmd.probe_plate_mm.unwrap_or(0.0).clamp(0.0, 50.0);
                let _ = serial_tx.send(SerialWorkerMsg::SendSequence(vec![
                    "G91 G21 G38.2 Z-25 F100".into(),
                    format!("G10 L20 P1 Z{:.3}", plate),
                    "G91 G0 Z5".into(),
                    "G90".into(),
                ]));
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
                let _ = serial_tx.send(SerialWorkerMsg::SendSequence(vec![
                    format!("G90 G21 G0 Z{:.3}", z_safe),
                    format!("G0 X{:.3} Y{:.3}", x0, y0),
                    format!("G0 X{:.3} Y{:.3}", x1, y0),
                    format!("G0 X{:.3} Y{:.3}", x1, y1),
                    format!("G0 X{:.3} Y{:.3}", x0, y1),
                    format!("G0 X{:.3} Y{:.3}", x0, y0),
                ]));
                let mut st = state.status.write().await;
                st.last_message = format!(
                    "Dry-Run Perimeter Trace ({:.0}×{:.0}mm, {} at Z={:.1}mm) sent.",
                    w, h, origin, z_safe
                );
                let _ = state.tx.send(st.clone());
            }
            "override" => {
                // Emit authentic GRBL 1.1 real-time override bytes (0x90..0x9D)!
                let cur_f = state.status.read().await.feed_override_pct;
                let cur_s = state.status.read().await.spindle_override_pct;
                if let Some(target_f) = cmd.feed_override_pct {
                    let tf = target_f.clamp(10, 200);
                    if tf == 100 {
                        let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(0x90));
                    } else {
                        let diff = tf as i32 - cur_f as i32;
                        let step10 = diff.abs() / 10;
                        let byte10 = if diff > 0 { 0x91 } else { 0x92 };
                        for _ in 0..step10 {
                            let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(byte10));
                        }
                    }
                }
                if let Some(target_s) = cmd.spindle_override_pct {
                    let ts = target_s.clamp(10, 200);
                    if ts == 100 {
                        let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(0x99));
                    } else {
                        let diff = ts as i32 - cur_s as i32;
                        let step10 = diff.abs() / 10;
                        let byte10 = if diff > 0 { 0x9A } else { 0x9B };
                        for _ in 0..step10 {
                            let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(byte10));
                        }
                    }
                }
            }
            "hold" => {
                let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(b'!'));
                let mut st = state.status.write().await;
                st.state = "Hold".into();
                st.last_message = "Feed Hold (!) sent to controller.".into();
                let _ = state.tx.send(st.clone());
            }
            "resume" => {
                let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(b'~'));
                let mut st = state.status.write().await;
                st.state = "Run".into();
                st.last_message = "Cycle Resume (~) sent to controller.".into();
                let _ = state.tx.send(st.clone());
            }
            "estop" => {
                let _ = serial_tx.send(SerialWorkerMsg::RealtimeByte(0x18));
                let mut st = state.status.write().await;
                st.state = "Alarm".into();
                st.spindle_rpm = 0;
                st.last_message = "EMERGENCY STOP (0x18) sent — click Clear Alarm ($X) to unlock.".into();
                let _ = state.tx.send(st.clone());
            }
            "reset" => {
                let _ = serial_tx.send(SerialWorkerMsg::SendLine("$X".into()));
                let mut st = state.status.write().await;
                st.state = "Idle".into();
                st.spindle_rpm = 0;
                st.last_message = "Controller alarm unlocked ($X) — Ready.".into();
                let _ = state.tx.send(st.clone());
            }
            _ => {}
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

    if let Some(serial_tx) = state.serial_tx.lock().await.as_ref() {
        let _ = serial_tx.send(SerialWorkerMsg::StreamJob(lines));
        let mut st = state.status.write().await;
        st.state = "Run".into();
        st.line_current = 0;
        st.line_total = total;
        st.last_message = format!("Streaming {} blocks over live GRBL bridge...", total);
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
        match rx.recv().await {
            Ok(update) => {
                if let Ok(json) = serde_json::to_string(&update) {
                    if socket.send(Message::Text(json)).await.is_err() {
                        break;
                    }
                }
            }
            // Do NOT kill the live status WebSocket if the client temporarily lags behind high-rate blocks!
            Err(broadcast::error::RecvError::Lagged(_)) => {
                let latest = state.status.read().await.clone();
                if let Ok(json) = serde_json::to_string(&latest) {
                    if socket.send(Message::Text(json)).await.is_err() {
                        break;
                    }
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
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
