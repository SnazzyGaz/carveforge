import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Box,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  FolderOpen,
  Gauge,
  Home,
  Layers,
  Link2,
  Link2Off,
  Loader2,
  OctagonAlert,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Ruler,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  Type,
  Upload,
  Usb,
  Wand2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_MACHINES,
  DEFAULT_MATERIALS,
  DEFAULT_TOOLS,
  POST_DIALECT_LABELS,
  type AutoFixAction,
  type BlendMode,
  type ClampZone,
  type Heightfield,
  type MachineStatus,
  type MaterialPreset,
  type OriginMode,
  type PostDialect,
  type ReliefLayer,
  type ReliefModifiers,
  type SafetyCheckItem,
  type ShaderMode,
  type Stock,
  type SvgCarveConfig,
  type SvgCutMode,
  type SvgIslandMode,
  type SvgPuffProfile,
  type SvgVectorDocument,
  type Tool,
  type Toolpath,
} from './engine/types';
import {
  SAMPLE_SVGS,
  buildPuffedReliefFromEdt,
  parseSvgDocument,
} from './engine/svgEngine';
import {
  GRID_RES,
  MAX_IMPORT_RES,
  composeReliefStack,
  decodeDepthMapFile,
  generateSamplePreset,
  importStlToHeightfield,
  type SamplePresetId,
} from './engine/reliefEngine';
import {
  calculateFeedsAndSpeeds,
  generateSetupSheetMarkdown,
  postProcessGcode,
  postProcessPerToolFiles,
  runCamPipeline,
  type CamPipelineResult,
} from './engine/camEngine';
import {
  CamCancelledError,
  cancelInteractiveCam,
  cancelPreviewCam,
  runInteractiveCamAsync,
  runPreviewProductionCamAsync,
  runProductionCamAsync,
} from './engine/runProductionCam';
import { Viewport3D, type CameraPreset } from './components/Viewport3D';
import { InfoTooltip } from './components/InfoTooltip';
import { NumericInput } from './components/NumericInput';
import { ToolCribModal } from './components/ToolCribModal';
import { SignStudioModal } from './components/SignStudioModal';
import { buildVerifyJob, decodeF32Base64, type VerifyReport } from './engine/verifyPackage';
import { AskDialog, type AskOptions, type AskRequest } from './components/AskDialog';

type WorkspaceTab = 'relief' | 'cam' | 'simulate' | 'machine';
type DisplayUnit = 'mm' | 'in';
const NO_TOOLPATHS: Toolpath[] = [];
/** One file of a streamed job: everything cut with one bit. */
type JobStage = { gcode: string; toolLabel: string; toolNumber: number; ops: string };
/** What the checker compares each stage against, frozen when the job starts. */
type JobSnapshot = Omit<Parameters<typeof buildVerifyJob>[0], 'gcode' | 'precedingGcode' | 'includeExpected'>;

const DAEMON_URL = (() => {
  if (typeof window === 'undefined') return 'http://127.0.0.1:7410';
  const qp = new URLSearchParams(window.location.search).get('daemon');
  if (qp) return qp.replace(/\/$/, '');
  const host = window.location.hostname || '127.0.0.1';
  // Works seamlessly on both localhost and LAN tablets pointing at the host PC's IP!
  return `http://${host === 'localhost' ? '127.0.0.1' : host}:7410`;
})();
const DAEMON_TOKEN = (() => {
  if (typeof window === 'undefined') return 'carveforge-local-session';
  const qp = new URLSearchParams(window.location.search).get('token');
  if (qp) return qp;
  try {
    return localStorage.getItem('carveforge_daemon_token') || 'carveforge-local-session';
  } catch {
    return 'carveforge-local-session';
  }
})();

function daemonHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-CarveForge-Token': DAEMON_TOKEN,
  };
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState<T>(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

function formatDuration(seconds: number): string {
  if (seconds <= 0) return '—';
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function downloadText(filename: string, text: string) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function buildSafeSideClamps(widthMm: number, heightMm: number): ClampZone[] {
  return [
    {
      id: 'c-fl',
      name: 'Left Edge Clamp',
      x_min_mm: -26,
      y_min_mm: Math.max(0, heightMm * 0.1 - 12),
      x_max_mm: -4,
      y_max_mm: Math.min(heightMm, heightMm * 0.1 + 24),
      height_above_stock_mm: 9,
    },
    {
      id: 'c-br',
      name: 'Right Edge Clamp',
      x_min_mm: widthMm + 4,
      y_min_mm: Math.max(0, heightMm * 0.9 - 24),
      x_max_mm: widthMm + 26,
      y_max_mm: Math.min(heightMm, heightMm * 0.9 + 12),
      height_above_stock_mm: 9,
    },
  ];
}

export default function App() {
  const [tab, setTab] = useState<WorkspaceTab>('relief');
  const [machinistMode, setMachinistMode] = useState(false);
  const [unit, setUnit] = useState<DisplayUnit>('mm');
  const [showGuide, setShowGuide] = useState(false);
  const [showToolCrib, setShowToolCrib] = useState(false);
  const [showSignStudio, setShowSignStudio] = useState(false);
  const [showRulers, setShowRulers] = useState(true);
  const [projectName, setProjectName] = useState('Celtic Walnut Relief Plaque');

  // Custom Tool Crib (persisted automatically to localStorage!)
  const defaultToolIds = useMemo(() => new Set(DEFAULT_TOOLS.map((t) => t.id)), []);
  const [customTools, setCustomTools] = useState<Tool[]>(() => {
    try {
      const saved = localStorage.getItem('carveforge_custom_tools_v1');
      return saved ? (JSON.parse(saved) as Tool[]) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('carveforge_custom_tools_v1', JSON.stringify(customTools));
    } catch {
      // ignore storage quota errors
    }
  }, [customTools]);
  const allTools = useMemo(() => [...DEFAULT_TOOLS, ...customTools], [customTools]);
  const [cameraPreset, setCameraPreset] = useState<{ preset: CameraPreset; nonce: number }>({
    preset: 'iso',
    nonce: 0,
  });

  const unitDivisor = unit === 'in' ? 25.4 : 1;
  const unitDecimals = unit === 'in' ? 2 : 1;
  const fmtDim = useCallback(
    (mm: number) => `${(mm / unitDivisor).toFixed(unitDecimals)} ${unit}`,
    [unitDivisor, unitDecimals, unit],
  );

  // 1. Stock, Aspect Lock, Material, Machine & Clamp Keep-Out State
  const [stock, setStock] = useState<Stock>({
    width_mm: 200,
    height_mm: 200,
    thickness_mm: 19,
    origin: 'top_front_left',
    safe_z_mm: 14,
    material_id: 'walnut',
  });
  const [machineId, setMachineId] = useState<string>('prosumer-screw-1200');
  const [clamps, setClamps] = useState<ClampZone[]>(() => buildSafeSideClamps(200, 200));
  const [clampsCustomized, setClampsCustomized] = useState(false);
  const [showClamps, setShowClamps] = useState(true);
  const sidebarScrollRef = useRef<HTMLDivElement>(null);

  // Always start at the top of the left panel when switching workflow tabs (never hide Tab 3's mode toggle!)
  useEffect(() => {
    sidebarScrollRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  // 2. Non-Destructive Relief Layer Stack & Modifiers
  const [layers, setLayers] = useState<ReliefLayer[]>(() => [
    {
      id: 'layer-1',
      name: 'Celtic Medallion',
      sourceLabel: 'Procedural 32-bit',
      visible: true,
      blendMode: 'merge_high',
      weight: 1.0,
      invert: false,
      flipX: false,
      flipY: false,
      bitDepth: 32,
      raw: generateSamplePreset('celtic_medallion', GRID_RES),
      width: GRID_RES,
      height: GRID_RES,
      naturalWidth: GRID_RES,
      naturalHeight: GRID_RES,
    },
  ]);
  const [modifiers, setModifiers] = useState<ReliefModifiers>({
    z_height_mm: 11.0,
    z_offset_mm: 0,
    black_clip: 0.03,
    white_clip: 1.0,
    smooth_iterations: 0,
    edge_fade_pct: 0,
    dome_dish_mm: 0,
    board_margin_mm: 0,
    design_scale_pct: 100,
    preserve_aspect: true,
    outside_mode: 'flush_top',
  });
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const flashToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((cur) => (cur === msg ? null : cur)), 4500);
  }, []);

  // In-app confirmation dialog (replaces window.confirm / window.prompt).
  const [askReq, setAskReq] = useState<AskRequest | null>(null);
  const askUser = useCallback((o: AskOptions) => new Promise<boolean>((resolve) => setAskReq({ ...o, resolve })), []);

  // 3. CAM Operations & Feeds/Speeds State
  const [aggressiveness, setAggressiveness] = useState(0.5);
  const [enableRoughing, setEnableRoughing] = useState(true);
  const [roughToolId, setRoughToolId] = useState('flat-6.35');
  const [roughAllowanceMm, setRoughAllowanceMm] = useState(0.5);
  const [enableFinishing, setEnableFinishing] = useState(true);
  const [finishToolId, setFinishToolId] = useState('tbn-r0.5');
  const [finishAngleDeg, setFinishAngleDeg] = useState(0);
  const [enableRestMachining, setEnableRestMachining] = useState(false);
  const [restThresholdMm, setRestThresholdMm] = useState(0.15);
  const [restClearFlatFloor, setRestClearFlatFloor] = useState(true);
  const [enableProfileCutout, setEnableProfileCutout] = useState(false);
  const [profileTabCount, setProfileTabCount] = useState(4);

  const [customFinishStepover, setCustomFinishStepover] = useState<number | null>(null);
  const [customRoughStepdown, setCustomRoughStepdown] = useState<number | null>(null);
  const [productionGridMax, setProductionGridMax] = useState<420 | 768 | 1024>(420);

  // Direct 2.5D SVG Vector Carving State (Profile / Pocket / V-Carve — zero STL!)
  const [svgDoc, setSvgDoc] = useState<SvgVectorDocument | null>(null);
  const [svgCarve, setSvgCarve] = useState<SvgCarveConfig>({
    enabled: false,
    mode: 'v_carve',
    toolId: 'vbit-60',
    cutDepthMm: 4.5,
    marginMm: 12,
    tabsEnabled: true,
  });

  // 4. Simulation & Pure-G-Code HQ/Ultra Preview State
  const [shaderMode, setShaderMode] = useState<ShaderMode>('material');
  // Independent overlay toggle for Tab 3 (3D Preview) — defaults OFF so preview shows clean carved wood
  // and NEVER affects Tab 2 (Bits & Paths), which always displays toolpaths!
  const [showPreviewToolpaths, setShowPreviewToolpaths] = useState(false);
  const [simProgress, setSimProgress] = useState(1.0);
  const [simPlaying, setSimPlaying] = useState(false);
  const [simSpeed, setSimSpeed] = useState(12);
  const [lightAngleDeg, setLightAngleDeg] = useState(35);
  const [woodFinish, setWoodFinish] = useState<'raw' | 'satin'>('satin');
  const [previewMode, setPreviewMode] = useState<'finished' | 'replay'>('finished');
  const [previewQuality, setPreviewQuality] = useState<'high' | 'ultra'>('high');
  const [previewStage, setPreviewStage] = useState<'final' | 'rough' | 'design'>('final');
  const [gcodePreviewLoading, setGcodePreviewLoading] = useState(false);
  const previewReqIdRef = useRef(0);
  const previewAutoBlockedRef = useRef(false);
  const [gcodePreview, setGcodePreview] = useState<{
    surface: Heightfield;
    roughSurface: Heightfield | null;
    quality: 'high' | 'ultra';
    moves: number;
    cellMm: number;
    elapsedMs: number;
    stale: boolean;
  } | null>(null);

  // 5. Post-Processor, USB Serial Port Picker & Machine Control / Daemon State
  const [dialect, setDialect] = useState<PostDialect>('grbl');
  const [jogStep, setJogStep] = useState<number>(10);
  const [probePlateMm, setProbePlateMm] = useState<number>(0);
  const [daemonConnected, setDaemonConnected] = useState(false);
  const [availablePorts, setAvailablePorts] = useState<Array<{ name: string; description: string }>>([
    { name: 'VIRTUAL-CNC', description: 'Built-in Virtual CNC Simulator' },
  ]);
  const [selectedPort, setSelectedPort] = useState('VIRTUAL-CNC');
  const [exportingFullRes, setExportingFullRes] = useState(false);
  const [dismissedHudNote, setDismissedHudNote] = useState<string | null>(null);
  const [daemonAlert, setDaemonAlert] = useState<string | null>(null);
  const daemonEverConnectedRef = useRef(false);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const [machineStatus, setMachineStatus] = useState<MachineStatus>({
    connected: true,
    port: 'BROWSER-VIRTUAL-CNC',
    mode: 'browser_sim',
    state: 'Idle',
    work_pos: [0, 0, 14],
    machine_pos: [0, 0, 14],
    wcs_offset: [0, 0, 0],
    feed_override_pct: 100,
    spindle_override_pct: 100,
    spindle_rpm: 0,
    line_current: 0,
    line_total: 0,
    last_message: 'Virtual CNC ready. Start `cnc-daemon` for live USB/Serial hardware control.',
  });

  const material = useMemo(
    () => DEFAULT_MATERIALS.find((m) => m.id === stock.material_id) ?? DEFAULT_MATERIALS[0],
    [stock.material_id],
  );
  const machine = useMemo(
    () => DEFAULT_MACHINES.find((m) => m.id === machineId) ?? DEFAULT_MACHINES[2],
    [machineId],
  );
  const roughTool = useMemo(
    () => allTools.find((t) => t.id === roughToolId) ?? allTools[0],
    [allTools, roughToolId],
  );
  const finishTool = useMemo(
    () => allTools.find((t) => t.id === finishToolId) ?? allTools[3],
    [allTools, finishToolId],
  );
  const svgTool = useMemo(
    () => allTools.find((t) => t.id === svgCarve.toolId) ?? allTools[5] ?? allTools[0],
    [allTools, svgCarve.toolId],
  );

  const refreshSerialPorts = useCallback(() => {
    fetch(`${DAEMON_URL}/api/machine/ports`, {
      headers: { 'X-CarveForge-Token': DAEMON_TOKEN },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((ports: Array<{ name: string; description: string }> | null) => {
        if (ports && ports.length > 0) setAvailablePorts(ports);
      })
      .catch(() => {});
  }, []);

  // Auto-detect native Rust cnc-daemon with token auth + automatic exponential-backoff WebSocket reconnect!
  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1000;

    const connectDaemon = () => {
      if (!active) return;
      fetch(`${DAEMON_URL}/api/health`)
        .then((r) => r.ok)
        .then((ok) => {
          if (!active) return;
          if (!ok) {
            scheduleReconnect();
            return;
          }
          daemonEverConnectedRef.current = true;
          setDaemonConnected(true);
          setDaemonAlert(null);
          backoffMs = 1000;
          refreshSerialPorts();

          const wsUrl = `${DAEMON_URL.replace('http', 'ws')}/ws/machine?token=${encodeURIComponent(DAEMON_TOKEN)}`;
          ws = new WebSocket(wsUrl);
          let lastFrame = '';
          ws.onmessage = (ev) => {
            // The daemon repeats an unchanged status on every poll: skip those so the app doesn't re-render for nothing.
            if (typeof ev.data === 'string' && ev.data === lastFrame) return;
            lastFrame = typeof ev.data === 'string' ? ev.data : '';
            try {
              setMachineStatus(JSON.parse(ev.data) as MachineStatus);
            } catch {
              // ignore malformed frame
            }
          };
          ws.onclose = () => {
            if (!active) return;
            setDaemonConnected(false);
            if (daemonEverConnectedRef.current) {
              setMachineStatus((prev) => ({
                ...prev,
                connected: false,
                last_message: 'Lost connection to cnc-daemon — reconnecting... Verify machine state physically!',
              }));
            }
            scheduleReconnect();
          };
          ws.onerror = () => {
            ws?.close();
          };
        })
        .catch(() => {
          if (!active) return;
          setDaemonConnected(false);
          scheduleReconnect();
        });
    };

    const scheduleReconnect = () => {
      if (!active) return;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(() => {
        backoffMs = Math.min(10000, backoffMs * 1.7);
        connectDaemon();
      }, backoffMs);
    };

    connectDaemon();
    return () => {
      active = false;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [refreshSerialPorts]);

  const handleConnectPort = async (port: string) => {
    setSelectedPort(port);
    if (!daemonConnected) {
      flashToast('Start `cnc-daemon` to connect to real USB serial hardware.');
      return;
    }
    try {
      const res = await fetch(`${DAEMON_URL}/api/machine/connect`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({ port, baud: 115200 }),
      });
      if (res.ok) {
        const st = (await res.json()) as MachineStatus;
        setMachineStatus(st);
        setDaemonAlert(null);
        flashToast(st.last_message);
      } else {
        flashToast(`Could not open ${port}: ${await res.text()}`);
      }
    } catch (e) {
      flashToast(`Connection error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Save & Load `.carveforge.json` Project Files (preserves stock, clamps, custom bits, modifiers, CAM settings & SVG!)
  const handleSaveProject = () => {
    const payload = {
      schema: 'carveforge-project-v1',
      projectName,
      unit,
      stock,
      woodFinish,
      machineId,
      clamps,
      modifiers,
      aggressiveness,
      enableRoughing,
      roughToolId,
      roughAllowanceMm,
      enableFinishing,
      finishToolId,
      finishAngleDeg,
      enableRestMachining,
      restThresholdMm,
      restClearFlatFloor,
      enableProfileCutout,
      dialect,
      customTools,
      svg: svgDoc ? { name: svgDoc.name, svgText: svgDoc.svgText, carve: svgCarve } : null,
    };
    const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'project';
    downloadText(`${slug}.carveforge.json`, JSON.stringify(payload, null, 2));
    flashToast(`Saved project "${slug}.carveforge.json".`);
  };

  const handleLoadProject = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed.projectName) setProjectName(parsed.projectName);
      if (parsed.unit === 'mm' || parsed.unit === 'in') setUnit(parsed.unit);
      if (parsed.stock) setStock(parsed.stock);
      if (parsed.woodFinish === 'raw' || parsed.woodFinish === 'satin') setWoodFinish(parsed.woodFinish);
      if (parsed.machineId) setMachineId(parsed.machineId);
      if (Array.isArray(parsed.clamps)) {
        setClamps(parsed.clamps);
        setClampsCustomized(true);
      }
      if (parsed.modifiers) setModifiers((m) => ({ ...m, ...parsed.modifiers }));
      if (typeof parsed.aggressiveness === 'number') setAggressiveness(parsed.aggressiveness);
      if (typeof parsed.enableRoughing === 'boolean') setEnableRoughing(parsed.enableRoughing);
      if (parsed.roughToolId) setRoughToolId(parsed.roughToolId);
      if (typeof parsed.roughAllowanceMm === 'number') setRoughAllowanceMm(parsed.roughAllowanceMm);
      if (typeof parsed.enableFinishing === 'boolean') setEnableFinishing(parsed.enableFinishing);
      if (parsed.finishToolId) setFinishToolId(parsed.finishToolId);
      if (typeof parsed.finishAngleDeg === 'number') setFinishAngleDeg(parsed.finishAngleDeg);
      if (typeof parsed.enableRestMachining === 'boolean') setEnableRestMachining(parsed.enableRestMachining);
      if (typeof parsed.restThresholdMm === 'number') setRestThresholdMm(parsed.restThresholdMm);
      if (typeof parsed.enableProfileCutout === 'boolean') setEnableProfileCutout(parsed.enableProfileCutout);
      if (parsed.dialect) setDialect(parsed.dialect);
      if (Array.isArray(parsed.customTools)) setCustomTools(parsed.customTools);
      if (parsed.svg?.svgText) {
        const doc = await parseSvgDocument(parsed.svg.name || 'Loaded SVG', parsed.svg.svgText);
        setSvgDoc(doc);
        if (parsed.svg.carve) setSvgCarve(parsed.svg.carve);
      }
      flashToast(`Opened project "${file.name}".`);
    } catch (e) {
      flashToast(`Could not load project: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Feeds & Speeds (instant microsecond calculation)
  const roughFeeds = useMemo(
    () => calculateFeedsAndSpeeds(roughTool, material, machine, aggressiveness),
    [roughTool, material, machine, aggressiveness],
  );
  const finishFeeds = useMemo(
    () => calculateFeedsAndSpeeds(finishTool, material, machine, aggressiveness),
    [finishTool, material, machine, aggressiveness],
  );
  const svgFeeds = useMemo(
    () => calculateFeedsAndSpeeds(svgTool, material, machine, aggressiveness),
    [svgTool, material, machine, aggressiveness],
  );

  // ==================== ZERO-LAG DEBOUNCED 3D RELIEF PIPELINE ====================
  // Debounce heavy 512px mesh & 1024px normal map updates so dragging sliders is always 60 FPS!
  const debouncedLayers = useDebouncedValue(layers, 140);
  const debouncedMods = useDebouncedValue(modifiers, 140);
  const debouncedStockSize = useDebouncedValue(
    useMemo(() => ({ w: stock.width_mm, h: stock.height_mm }), [stock.width_mm, stock.height_mm]),
    140,
  );

  const targetRelief = useMemo(
    () => composeReliefStack(debouncedLayers, debouncedMods, debouncedStockSize.w, debouncedStockSize.h, GRID_RES),
    [debouncedLayers, debouncedMods, debouncedStockSize],
  );
  const normalSourceRelief = useMemo(() => {
    const hasHighRes = debouncedLayers.some((l) => l.visible && Math.max(l.width, l.height) > GRID_RES);
    if (!hasHighRes) return targetRelief;
    return composeReliefStack(
      debouncedLayers,
      debouncedMods,
      debouncedStockSize.w,
      debouncedStockSize.h,
      MAX_IMPORT_RES,
    );
  }, [debouncedLayers, debouncedMods, debouncedStockSize, targetRelief]);

  // ==================== LAZY, NON-BLOCKING CAM PIPELINE ====================
  // Never locks up Tab 1! Runs asynchronously after short settle when on Tabs 2, 3, or 4.
  const [camResult, setCamResult] = useState<CamPipelineResult | null>(null);
  const [camComputing, setCamComputing] = useState(false);
  const [camDirty, setCamDirty] = useState(true);

  const camConfig = useMemo(
    () => ({
      enableRoughing,
      roughTool,
      roughRpm: roughFeeds.rpm,
      roughFeed: roughFeeds.feed_mm_min,
      roughPlunge: roughFeeds.plunge_mm_min,
      roughStepdown: customRoughStepdown ?? roughFeeds.stepdown_mm,
      roughStepoverPct: roughFeeds.stepover_pct,
      roughAllowanceMm,
      enableFinishing,
      finishTool,
      finishRpm: finishFeeds.rpm,
      finishFeed: finishFeeds.feed_mm_min,
      finishPlunge: finishFeeds.plunge_mm_min,
      finishStepoverPct: customFinishStepover ?? finishFeeds.stepover_pct,
      finishAngleDeg,
      enableRestMachining,
      restThresholdMm,
      restClearFlatFloor,
      enableProfileCutout,
      tabCount: profileTabCount,
      tabWidthMm: 8,
      tabHeightMm: 3,
      svgDoc,
      svgCarve,
      svgTool,
      svgFeeds,
      productionGridMax,
    }),
    [
      enableRoughing,
      roughTool,
      roughFeeds,
      customRoughStepdown,
      roughAllowanceMm,
      enableFinishing,
      finishTool,
      finishFeeds,
      customFinishStepover,
      finishAngleDeg,
      enableRestMachining,
      restThresholdMm,
      restClearFlatFloor,
      enableProfileCutout,
      profileTabCount,
      svgDoc,
      svgCarve,
      svgTool,
      svgFeeds,
      productionGridMax,
    ],
  );

  const camReqIdRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);

  // Mark CAM & any cached HQ G-code preview stale whenever geometry/stock/clamps/CAM settings change.
  // Immediately terminate any slow in-flight worker so the user's new choice starts right away!
  useEffect(() => {
    camReqIdRef.current += 1;
    cancelInteractiveCam();
    setCamDirty(true);
    setCamComputing(false);
    previewReqIdRef.current += 1;
    cancelPreviewCam();
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    previewAutoBlockedRef.current = false;
    setGcodePreviewLoading(false);
    setGcodePreview((prev) => (prev ? { ...prev, stale: true } : null));
  }, [targetRelief, stock, machine, clamps, camConfig]);

  const triggerCamCompute = useCallback(() => {
    const reqId = ++camReqIdRef.current;
    setCamComputing(true);
    runInteractiveCamAsync({
      relief: targetRelief,
      stock,
      machine,
      clamps,
      cfg: camConfig,
    })
      .then((res) => {
        if (reqId !== camReqIdRef.current) return;
        setCamResult(res);
        setCamDirty(false);
        setCamComputing(false);
      })
      .catch((err) => {
        if (err instanceof CamCancelledError || reqId !== camReqIdRef.current) return;
        const res = runCamPipeline(targetRelief, stock, machine, clamps, camConfig);
        setCamResult(res);
        setCamDirty(false);
        setCamComputing(false);
      });
  }, [targetRelief, stock, machine, clamps, camConfig]);

  // Auto-run CAM asynchronously with 320ms debounce ONLY when user is viewing Tabs 2, 3, or 4
  useEffect(() => {
    if (tab === 'relief' || !camDirty) return;
    const timer = window.setTimeout(() => {
      triggerCamCompute();
    }, 280);
    return () => window.clearTimeout(timer);
  }, [tab, camDirty, triggerCamCompute]);

  // Fast (<1ms) instant safety audit for Tab 1 (before full CAM runs) so beginners get instant warnings + Auto-Fix!
  const livePreflight: SafetyCheckItem[] = useMemo(() => {
    if (camResult && !camDirty) return camResult.preflight;

    const checks: SafetyCheckItem[] = [];
    if (svgDoc && svgCarve.enabled && svgCarve.mode === 'v_carve' && svgTool.kind.kind !== 'v_bit') {
      checks.push({
        code: 'VCARVE_WRONG_BIT',
        severity: 'fail',
        title: 'V-Carve Requires a V-Bit',
        detail: `"${svgTool.name}" is not a V-Bit. Switch to a V-Bit or pick Pocket / Profile mode.`,
        fixAction: 'fix_vcarve_bit',
        fixLabel: 'Switch to 60° V-Bit',
      });
    }
    const isPureSvg = Boolean(svgDoc && svgCarve.enabled && !enableRoughing && !enableFinishing);
    const maxDepth = isPureSvg
      ? Math.min(svgCarve.cutDepthMm, stock.thickness_mm)
      : modifiers.z_height_mm + Math.max(0, -modifiers.dome_dish_mm);
    const activeFlute = isPureSvg
      ? svgTool.flute_length_mm
      : Math.min(
          enableRoughing ? roughTool.flute_length_mm : 999,
          enableFinishing ? finishTool.flute_length_mm : 999,
        );

    if (
      stock.width_mm > machine.travel_x_mm ||
      stock.height_mm > machine.travel_y_mm ||
      maxDepth + stock.safe_z_mm > machine.travel_z_mm
    ) {
      checks.push({
        code: 'BOUNDS_EXCEEDED',
        severity: 'fail',
        title: 'Board Is Larger Than Your CNC Machine Area',
        detail: `Board (${stock.width_mm}×${stock.height_mm}mm) or Z travel (${(maxDepth + stock.safe_z_mm).toFixed(1)}mm) exceeds ${machine.name} (${machine.travel_x_mm}×${machine.travel_y_mm}×${machine.travel_z_mm}mm).`,
        fixAction: 'fit_machine_bounds',
        fixLabel: 'Resize Board to Fit Machine',
      });
    } else {
      checks.push({
        code: 'BOUNDS_OK',
        severity: 'pass',
        title: 'Fits Inside Your CNC Work Area',
        detail: `Safely inside ${machine.name}.`,
      });
    }

    const clampOverlap = clamps.some(
      (c) =>
        c.x_max_mm > 0 &&
        c.x_min_mm < stock.width_mm &&
        c.y_max_mm > 0 &&
        c.y_min_mm < stock.height_mm &&
        c.height_above_stock_mm >= -maxDepth,
    );
    const clampBlocksSafeZ = clamps.some((c) => c.height_above_stock_mm >= stock.safe_z_mm);
    if (clampOverlap || clampBlocksSafeZ) {
      checks.push({
        code: 'CLAMP_COLLISION',
        severity: 'fail',
        title: 'Bit Would Hit a Hold-Down Clamp!',
        detail: clampOverlap
          ? 'One or more clamps overlap the carved area of your board. Physically move them clear on your table!'
          : `Safe Retract Height (${stock.safe_z_mm}mm) is lower than your clamp height.`,
        fixAction: 'clear_clamps',
        fixLabel: clampOverlap ? 'Raise Safe Z (Move Physical Clamps Manually)' : 'Raise Safe Z Above Clamps',
      });
    } else {
      checks.push({
        code: 'CLAMPS_CLEAR',
        severity: 'pass',
        title: 'Hold-Down Clamps Clear',
        detail: `${clamps.length} clamp keep-out zone(s) clear of cutting area.`,
      });
    }

    if (maxDepth > activeFlute) {
      checks.push({
        code: 'FLUTE_DEPTH',
        severity: 'warn',
        title: 'Carving Is Deeper Than Your Bit’s Cutting Edge',
        detail: `Carving depth (${maxDepth.toFixed(1)}mm) exceeds bit flute length (${activeFlute}mm).`,
        fixAction: 'fix_flute_depth',
        fixLabel: 'Adjust Depth to Fit Bit Safely',
      });
    } else {
      checks.push({
        code: 'FLUTE_OK',
        severity: 'pass',
        title: 'Bit Reach & Cutting Depth Safe',
        detail: `Deepest cut (${maxDepth.toFixed(1)}mm) stays within cutting flutes.`,
      });
    }

    if (maxDepth > stock.thickness_mm - 1.5) {
      checks.push({
        code: 'SPOILBOARD_DEEP',
        severity: maxDepth > stock.thickness_mm ? 'fail' : 'warn',
        title: maxDepth > stock.thickness_mm ? 'Cut Goes Straight Through Board Into Table!' : 'Very Thin Wood Remaining at Bottom',
        detail: `Carving ${maxDepth.toFixed(1)}mm deep on a ${stock.thickness_mm}mm board leaves less than 1.5mm at the bottom.`,
        fixAction: 'fix_stock_thickness',
        fixLabel: 'Keep Safe 3mm Solid Base',
      });
    } else {
      checks.push({
        code: 'STOCK_OK',
        severity: 'pass',
        title: 'Solid Board Base Remaining',
        detail: `${(stock.thickness_mm - maxDepth).toFixed(1)}mm of solid base underneath your relief.`,
      });
    }

    return checks;
  }, [camResult, camDirty, modifiers, stock, machine, clamps, enableRoughing, roughTool, enableFinishing, finishTool, svgDoc, svgCarve, svgTool]);

  const preflightIssues = useMemo(() => {
    const rank = (s: SafetyCheckItem) => (s.severity === 'fail' ? 0 : 2) + (s.fixAction ? 0 : 1);
    return livePreflight.filter((p) => p.severity !== 'pass').sort((a, b) => rank(a) - rank(b));
  }, [livePreflight]);
  const preflightFixable = useMemo(
    () => preflightIssues.filter((p) => Boolean(p.fixAction)),
    [preflightIssues],
  );
  const preflightHasFail = useMemo(
    () => livePreflight.some((p) => p.severity === 'fail'),
    [livePreflight],
  );
  const preflightHasFixableFail = useMemo(
    () => livePreflight.some((p) => p.severity === 'fail' && Boolean(p.fixAction)),
    [livePreflight],
  );

  // ==================== ONE-CLICK AUTO-FIX RESOLVER ====================
  const applyAutoFix = useCallback(
    (action: AutoFixAction) => {
      if (action === 'fit_machine_bounds') {
        const maxW = Math.max(40, machine.travel_x_mm - 20);
        const maxH = Math.max(40, machine.travel_y_mm - 20);
        const scale = Math.min(1, maxW / stock.width_mm, maxH / stock.height_mm);
        const newW = Math.round(stock.width_mm * scale * 2) / 2;
        const newH = Math.round(stock.height_mm * scale * 2) / 2;
        const maxAllowedZ = Math.max(6, machine.travel_z_mm - 12);
        const newSafeZ = Math.min(stock.safe_z_mm, Math.max(6, machine.travel_z_mm * 0.25));
        setStock((s) => ({ ...s, width_mm: newW, height_mm: newH, safe_z_mm: Math.round(newSafeZ) }));
        setModifiers((m) => ({ ...m, z_height_mm: Math.min(m.z_height_mm, maxAllowedZ) }));
        if (!clampsCustomized) {
          setClamps(buildSafeSideClamps(newW, newH));
        }
        flashToast(`Auto-Fixed: Board resized to ${newW}×${newH}mm to fit ${machine.name} (verify your clamps).`);
      } else if (action === 'clear_clamps') {
        const maxClampH = clamps.reduce((m, c) => Math.max(m, c.height_above_stock_mm), 0);
        const safeClearZ = Math.max(stock.safe_z_mm, Math.ceil(maxClampH + 4));
        const hasXYOverlap = clamps.some(
          (c) =>
            c.x_max_mm > 0 &&
            c.x_min_mm < stock.width_mm &&
            c.y_max_mm > 0 &&
            c.y_min_mm < stock.height_mm,
        );
        setStock((s) => ({ ...s, safe_z_mm: safeClearZ }));
        if (!clampsCustomized) {
          // Placeholder default clamps were never customized by the user — reposition them cleanly outside the board!
          setClamps(buildSafeSideClamps(stock.width_mm, stock.height_mm));
          flashToast(`Auto-Fixed: Repositioned default clamps outside board edges & set Safe Z to ${safeClearZ}mm.`);
        } else if (hasXYOverlap) {
          // NEVER silently move user-customized clamps while real physical clamps stay on the table!
          flashToast(
            `Raised Safe Z to ${safeClearZ}mm — physically move overlapping clamp(s) on your table & update them in Clamps!`,
          );
        } else {
          flashToast(`Auto-Fixed: Raised Safe Z to ${safeClearZ}mm so rapids clear all clamps.`);
        }
      } else if (action === 'fix_vcarve_bit') {
        const vbit = allTools.find((t) => t.kind.kind === 'v_bit') ?? DEFAULT_TOOLS[5];
        setSvgCarve((c) => ({ ...c, toolId: vbit.id }));
        flashToast(`Auto-Fixed: Switched SVG V-Carve bit to ${vbit.name}.`);
      } else if (action === 'fix_flute_depth') {
        const minFlute = Math.min(
          enableRoughing ? roughTool.flute_length_mm : 30,
          enableFinishing ? finishTool.flute_length_mm : 30,
        );
        const safeDepth = Math.max(2, Math.min(minFlute - 1.5, stock.thickness_mm - 3));
        setModifiers((m) => ({ ...m, z_height_mm: Math.round(safeDepth * 2) / 2 }));
        flashToast(`Auto-Fixed: Adjusted carving depth to ${safeDepth.toFixed(1)}mm to fit bit reach safely.`);
      } else if (action === 'fix_stock_thickness') {
        const safeDepth = Math.max(2, Math.round((stock.thickness_mm - 3.5) * 2) / 2);
        setModifiers((m) => ({ ...m, z_height_mm: Math.min(m.z_height_mm, safeDepth), dome_dish_mm: Math.max(0, m.dome_dish_mm) }));
        flashToast(`Auto-Fixed: Set carving depth to ${safeDepth.toFixed(1)}mm so 3.5mm solid board stays underneath.`);
      }
    },
    [machine, stock, clamps, clampsCustomized, allTools, enableRoughing, roughTool, enableFinishing, finishTool, flashToast],
  );

  const applyAutoFixAll = useCallback(() => {
    const actions = new Set<AutoFixAction>();
    let unfixableCount = 0;
    for (const item of livePreflight) {
      if (item.severity === 'pass') continue;
      if (item.fixAction) actions.add(item.fixAction);
      else unfixableCount++;
    }
    actions.forEach((a) => applyAutoFix(a));
    const hasActiveFeedWarnings =
      (enableRoughing && roughFeeds.warnings.length > 0) ||
      (enableFinishing && finishFeeds.warnings.length > 0) ||
      (Boolean(svgDoc && svgCarve.enabled) && svgFeeds.warnings.length > 0);
    const adjustedFeeds = hasActiveFeedWarnings && aggressiveness > 0.35;
    if (adjustedFeeds) {
      setAggressiveness(0.35);
    }
    if (actions.size === 0 && !adjustedFeeds) {
      setTab('simulate');
      flashToast('No automatic fix for geometry notes — inspect details in 3D Preview → Pre-Flight.');
      return;
    }
    const manualClampStillOverlaps =
      clampsCustomized &&
      clamps.some(
        (c) =>
          c.x_max_mm > 0 &&
          c.x_min_mm < stock.width_mm &&
          c.y_max_mm > 0 &&
          c.y_min_mm < stock.height_mm,
      );
    if (!manualClampStillOverlaps) {
      flashToast(
        unfixableCount > 0
          ? `Auto-fixed safety issues (${unfixableCount} geometry note${unfixableCount > 1 ? 's' : ''} remain for review).`
          : 'All safety warnings automatically resolved!',
      );
    }
  }, [
    livePreflight,
    applyAutoFix,
    enableRoughing,
    enableFinishing,
    svgDoc,
    svgCarve.enabled,
    roughFeeds.warnings.length,
    finishFeeds.warnings.length,
    svgFeeds.warnings.length,
    aggressiveness,
    clampsCustomized,
    clamps,
    stock.width_mm,
    stock.height_mm,
    flashToast,
  ]);

  // ==================== LAZY G-CODE (ONLY ON TAB 4!) ====================
  const gcode = useMemo(() => {
    if (tab !== 'machine' || !camResult) return '';
    return postProcessGcode(projectName, camResult.toolpaths, stock, dialect, machine);
  }, [tab, projectName, camResult, stock, dialect, machine]);

  const setupSheet = useMemo(() => {
    if (tab !== 'machine' || !camResult) return '';
    return generateSetupSheetMarkdown(projectName, camResult.toolpaths, stock, dialect);
  }, [tab, projectName, camResult, stock, dialect]);

  const perToolFiles = useMemo(() => {
    if (tab !== 'machine' || !camResult) return [];
    return postProcessPerToolFiles(projectName, camResult.toolpaths, stock, dialect, machine);
  }, [tab, projectName, camResult, stock, dialect, machine]);

  // Renders a TRUE 100% pure-G-code IRL 3D preview using Rust `cnc-verify` via `/api/preview/simulate`
  const renderTrueGcodePreview = useCallback(
    async (quality: 'high' | 'ultra', isAuto = false) => {
      setPreviewQuality(quality);
      if (!daemonConnected) {
        if (!isAuto) {
          flashToast('Start cnc-daemon (:7410) to run native Rust Pure-G-Code HQ/Ultra preview.');
        }
        return;
      }
      const reqId = ++previewReqIdRef.current;
      previewAbortRef.current?.abort();
      const abortCtrl = new AbortController();
      previewAbortRef.current = abortCtrl;
      previewAutoBlockedRef.current = false;
      setGcodePreviewLoading(true);
      setSimPlaying(false);
      const t0 = performance.now();
      try {
        const prodRelief = productionGridMax > GRID_RES ? normalSourceRelief : targetRelief;
        const { prod, perToolFiles: workerFiles } = await runPreviewProductionCamAsync({
          relief: prodRelief,
          stock,
          machine,
          clamps,
          cfg: {
            ...camConfig,
            fullResProduction: true,
            productionGridMax,
            skipFinalSurfaceSim: true,
          },
          projectName,
          dialect,
          includePerToolFiles: true,
        });
        if (reqId !== previewReqIdRef.current) return;
        if (!prod.toolpaths.length) {
          previewAutoBlockedRef.current = true;
          if (!isAuto) flashToast('Enable at least one carving pass to preview G-code.');
          return;
        }
        const files = workerFiles ?? [];
        if (!files.length) return;
        const seenTools = new Map<number, Tool>();
        for (const tp of prod.toolpaths) {
          if (!seenTools.has(tp.tool.tool_number)) seenTools.set(tp.tool.tool_number, tp.tool);
        }
        const maxDim = quality === 'ultra' ? 1360 : 840;
        const span = Math.max(stock.width_mm, stock.height_mm);
        const cellMm = Math.max(0.08, Math.min(0.45, Math.round((span / maxDim) * 1000) / 1000));
        const payload = {
          gcode: files[files.length - 1].gcode,
          preceding_gcode: files.slice(0, -1).map((f) => f.gcode),
          stock: {
            width_mm: stock.width_mm,
            height_mm: stock.height_mm,
            thickness_mm: stock.thickness_mm,
            origin: stock.origin,
          },
          tools: [...seenTools.values()].map((t) => ({
            tool_number: t.tool_number,
            kind: t.kind,
            diameter_mm: t.diameter_mm,
            flute_length_mm: t.flute_length_mm,
            name: t.name,
          })),
          clamps: [],
          cell_mm: cellMm,
          return_surface_max_dim: maxDim,
        };
        const resp = await fetch(`${DAEMON_URL}/api/preview/simulate`, {
          method: 'POST',
          headers: daemonHeaders(),
          body: JSON.stringify(payload),
          signal: abortCtrl.signal,
        });
        if (reqId !== previewReqIdRef.current) return;
        if (!resp.ok) {
          throw new Error((await resp.text()) || `HTTP ${resp.status}`);
        }
        const report: VerifyReport = await resp.json();
        if (reqId !== previewReqIdRef.current) return;
        if (!report.carved_surface?.data_b64) {
          throw new Error('Daemon did not return a carved surface — restart cnc-daemon to load the latest build.');
        }
        const data = decodeF32Base64(report.carved_surface.data_b64);
        const surface: Heightfield = {
          width: report.carved_surface.cols,
          height: report.carved_surface.rows,
          size_x_mm: stock.width_mm,
          size_y_mm: stock.height_mm,
          data,
        };
        const elapsedMs = Math.round(performance.now() - t0);
        setGcodePreview({
          surface,
          roughSurface: prod.roughSurface,
          quality,
          moves: report.moves ?? 0,
          cellMm: report.cell_mm ?? cellMm,
          elapsedMs,
          stale: false,
        });
        setPreviewStage('final');
        setSimProgress(1.0);
        setShowPreviewToolpaths(false);
        flashToast(
          `Pure G-Code ${quality === 'ultra' ? 'Ultra IRL' : 'High'} preview ready (${surface.width}×${surface.height} in ${(elapsedMs / 1000).toFixed(1)}s).`,
        );
      } catch (err) {
        if (reqId !== previewReqIdRef.current) return;
        previewAutoBlockedRef.current = true;
        flashToast(`Pure G-Code preview failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (reqId === previewReqIdRef.current) {
          setGcodePreviewLoading(false);
        }
      }
    },
    [
      daemonConnected,
      productionGridMax,
      normalSourceRelief,
      targetRelief,
      stock,
      machine,
      clamps,
      camConfig,
      projectName,
      dialect,
      flashToast,
    ],
  );

  // Auto-run High G-Code (~840px IRL) whenever entering Tab 3 Finished Preview with cnc-daemon connected
  useEffect(() => {
    if (tab !== 'simulate' || previewMode !== 'finished' || !daemonConnected) return;
    if (camDirty || camComputing || gcodePreviewLoading || previewAutoBlockedRef.current) return;
    if (gcodePreview && !gcodePreview.stale) return;
    // Always auto-refresh at fast High G-Code (~840px) so Tab 3 stays snappy; user can click Ultra IRL when desired
    renderTrueGcodePreview('high', true);
  }, [
    tab,
    previewMode,
    daemonConnected,
    camDirty,
    camComputing,
    gcodePreviewLoading,
    gcodePreview,
    renderTrueGcodePreview,
  ]);

  // Generates TRUE full-resolution physical stepover (e.g. 0.13mm for tapered ball nose — zero corduroy ridges!) off-thread on export!
  const handleExportProductionGcode = async (splitPerTool: boolean) => {
    setExportingFullRes(true);
    try {
      const prodRelief = productionGridMax > GRID_RES ? normalSourceRelief : targetRelief;
      const { prod, perToolFiles: workerFiles, combinedGcode } = await runProductionCamAsync({
        relief: prodRelief,
        stock,
        machine,
        clamps,
        cfg: {
          ...camConfig,
          fullResProduction: true,
          productionGridMax,
          skipFinalSurfaceSim: true,
        },
        projectName,
        dialect,
        includePerToolFiles: splitPerTool,
        includeCombinedGcode: !splitPerTool,
      });
      const blocking = prod.preflight.filter((c) => c.severity === 'fail');
      if (
        blocking.length &&
        !(await askUser({
          title: `Pre-flight found ${blocking.length} blocking problem(s)`,
          body: blocking.map((c) => `• ${c.title}`).join('\n'),
          confirmLabel: 'Export anyway',
          danger: true,
        }))
      ) {
        setCamResult(prod);
        return;
      }
      const split = splitPerTool && prod.toolpaths.length > 1;
      const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'carveforge';
      const ext = dialect === 'linux_cnc' ? 'ngc' : dialect === 'mach34' ? 'tap' : 'nc';
      const files = split
        ? (workerFiles ?? postProcessPerToolFiles(projectName, prod.toolpaths, stock, dialect, machine)).map((f) => ({
            filename: f.filename,
            gcode: f.gcode,
          }))
        : [
            {
              filename: `${slug}_${dialect}_fullres.${ext}`,
              gcode: combinedGcode ?? postProcessGcode(projectName, prod.toolpaths, stock, dialect, machine),
            },
          ];
      // Files leave CarveForge here, so run the same independent check the Start button uses (when the daemon is up).
      // Per-tool files are each checked with the earlier files already cut, in the order they will run.
      let checked = 'NOT checked — start cnc-daemon to run the independent checker before cutting.';
      if (daemonConnected) {
        try {
          const failures: string[] = [];
          let ran = 0;
          for (let i = 0; i < files.length; i++) {
            const pkg = await buildVerifyJob({
              gcode: files[i].gcode,
              relief: prodRelief,
              stock,
              toolpaths: prod.toolpaths,
              clamps,
              cfg: camConfig,
              precedingGcode: files.slice(0, i).map((f) => f.gcode),
              includeExpected: i === files.length - 1,
            });
            const vr = await fetch(`${DAEMON_URL}/api/verify`, { method: 'POST', headers: daemonHeaders(), body: JSON.stringify(pkg) });
            if (!vr.ok) break;
            const report: VerifyReport = await vr.json();
            ran++;
            if (!report.passed) failures.push(`${files[i].filename}: ${report.summary}`);
          }
          if (ran === files.length) {
            if (
              failures.length &&
              !(await askUser({
                title: 'The independent checker did NOT pass this job',
                body: failures.join('\n\n'),
                confirmLabel: 'Export anyway',
                danger: true,
              }))
            )
              return;
            checked = failures.length ? 'checker FAILED (exported on request).' : 'checker passed.';
          }
        } catch {
          /* daemon unreachable: export proceeds, marked as not checked */
        }
      }
      files.forEach((f, idx) => {
        window.setTimeout(() => downloadText(f.filename, f.gcode), idx * 180);
      });
      flashToast(
        split
          ? `Exported ${files.length} per-tool G-code files (re-zero Z between bits) — ${checked}`
          : `Exported G-code (${files[0].gcode.split('\n').length.toLocaleString()} lines) — ${checked}`,
      );
    } finally {
      setExportingFullRes(false);
    }
  };

  // Stable identities: the 3D viewport rebuilds meshes when these change, so a fresh [] / {} on every render
  // (machine status arrives ~5x a second) made it redo ~150k vertices and the shadow map each time.
  const toolpaths = useMemo(() => camResult?.toolpaths ?? NO_TOOLPATHS, [camResult]);
  const viewportSvgOverlay = useMemo(
    () => (svgDoc && svgCarve.enabled ? { doc: svgDoc, marginMm: svgCarve.marginMm } : null),
    [svgDoc, svgCarve.enabled, svgCarve.marginMm],
  );
  const [wpX, wpY, wpZ] = machineStatus.work_pos;
  const viewportHeadPos = useMemo<[number, number, number] | null>(
    () => (tab === 'machine' ? [wpX, wpY, wpZ] : null),
    [tab, wpX, wpY, wpZ],
  );
  const totalEstSeconds = useMemo(
    () => toolpaths.reduce((a, b) => a + b.estimated_seconds, 0),
    [toolpaths],
  );
  const restOp = toolpaths.find((t) => t.operation === '3d_rest_finishing');

  // Playback animation loop for 3D Simulation (throttled cleanly to ~22 FPS for buttery zero-stutter updates!)
  useEffect(() => {
    if (!simPlaying) return;
    let last = performance.now();
    const id = window.setInterval(() => {
      const now = performance.now();
      const dt = (now - last) / 1000;
      last = now;
      setSimProgress((prev) => {
        const next = prev + dt * 0.02 * simSpeed;
        if (next >= 1) {
          setSimPlaying(false);
          return 1;
        }
        return next;
      });
    }, 45);
    return () => window.clearInterval(id);
  }, [simPlaying, simSpeed]);

  // Direct physical stock sizing — your board dimensions are NEVER silently overwritten when loading artwork!
  // Default placeholder side clamps follow the new board edges automatically until the user customizes clamps.
  const updateStockWidth = (newW: number) => {
    setStock((s) => ({ ...s, width_mm: newW }));
    if (!clampsCustomized) setClamps(buildSafeSideClamps(newW, stock.height_mm));
  };

  const updateStockHeight = (newH: number) => {
    setStock((s) => ({ ...s, height_mm: newH }));
    if (!clampsCustomized) setClamps(buildSafeSideClamps(stock.width_mm, newH));
  };

  // Optional 1-click helper for makers who haven't cut their blank yet and want board proportions to match the artwork
  const snapToImageAspect = () => {
    let ratio = 1;
    if (svgDoc && svgCarve.enabled && svgDoc.naturalWidth > 0 && svgDoc.naturalHeight > 0) {
      ratio = svgDoc.naturalWidth / svgDoc.naturalHeight;
    } else {
      const base = layers.find((l) => l.visible) ?? layers[0];
      if (!base) return;
      const nw = base.naturalWidth ?? base.width;
      const nh = base.naturalHeight ?? base.height;
      ratio = nw / Math.max(1, nh);
    }
    const maxSide = Math.max(stock.width_mm, stock.height_mm);
    const newW = ratio >= 1 ? maxSide : Math.round(maxSide * ratio * 2) / 2;
    const newH = ratio >= 1 ? Math.round((maxSide / ratio) * 2) / 2 : maxSide;
    setStock((s) => ({ ...s, width_mm: newW, height_mm: newH }));
    if (!clampsCustomized) setClamps(buildSafeSideClamps(newW, newH));
    flashToast(`Resized board to match artwork proportions (${fmtDim(newW)} × ${fmtDim(newH)}).`);
  };

  // Load an SVG directly for 2.5D Vector Carving (V-Carve / Pocket / Profile) OR 3D Relief Puffing!
  const loadSvgDirect = async (
    name: string,
    svgText: string,
    mode: 'vector_25d' | 'relief_puff' = 'vector_25d',
    islandMode: SvgIslandMode = 'auto',
  ) => {
    try {
      const parsed = await parseSvgDocument(name, svgText, islandMode);

      if (mode === 'vector_25d') {
        setSvgDoc(parsed);
        setSvgCarve((c) => ({ ...c, enabled: true }));
        setEnableRoughing(false);
        setEnableFinishing(false);
        setLayers((ls) => ls.map((l) => ({ ...l, visible: false })));
        setProjectName(`${parsed.name} (SVG)`);
        flashToast(
          `Loaded SVG "${parsed.name}" — fitted inside your ${fmtDim(stock.width_mm)} × ${fmtDim(stock.height_mm)} board.`,
        );
      } else {
        const profile: SvgPuffProfile = 'dome';
        const puffed = buildPuffedReliefFromEdt(
          parsed.mask,
          parsed.edt,
          parsed.maskWidth,
          parsed.maskHeight,
          profile,
        );
        const newLayer: ReliefLayer = {
          id: `layer-svg-${Date.now()}`,
          name: `${parsed.name} (SVG 3D)`,
          sourceLabel: `SVG → 3D Puff (${parsed.detectedRule})`,
          visible: true,
          blendMode: 'merge_high',
          weight: 1.0,
          invert: false,
          flipX: false,
          flipY: false,
          bitDepth: 32,
          raw: puffed,
          width: parsed.maskWidth,
          height: parsed.maskHeight,
          naturalWidth: parsed.naturalWidth,
          naturalHeight: parsed.naturalHeight,
          svgEdt: parsed.edt,
          svgMask: parsed.mask,
          svgPuffProfile: profile,
        };
        setLayers((prev) =>
          prev.length === 1 && prev[0].sourceLabel.startsWith('Procedural')
            ? [newLayer]
            : [...prev, newLayer],
        );
        setEnableRoughing(true);
        setEnableFinishing(true);
        setModifiers((m) => ({ ...m, smooth_iterations: 0 }));
        setProjectName(`${parsed.name} 3D Relief`);
        flashToast(`Puffed SVG "${parsed.name}" into 3D Relief (${parsed.detectedRule})`);
      }
    } catch (err) {
      flashToast(`SVG error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Switch island detection mode live on the currently loaded SVG (Even-Odd / Dark Fills / Invert)
  const changeSvgIslandMode = async (nextMode: SvgIslandMode) => {
    if (!svgDoc) return;
    const reparsed = await parseSvgDocument(svgDoc.name, svgDoc.svgText, nextMode);
    setSvgDoc(reparsed);
    flashToast(`SVG Islands: ${reparsed.detectedRule}`);
  };

  // Handle Depth-Map PNG (16-bit / 8-bit), Direct SVG, OR SolidCraft STL Upload
  const handleFileUpload = async (file: File, replaceBase = false) => {
    try {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.svg')) {
        const text = await file.text();
        await loadSvgDirect(file.name, text, 'vector_25d');
        return;
      }
      let decoded: {
        data: Float32Array;
        width: number;
        height: number;
        naturalWidth: number;
        naturalHeight: number;
        bitDepth: number;
      };
      let label: string;
      if (lower.endsWith('.stl')) {
        decoded = await importStlToHeightfield(file, GRID_RES);
        label = 'STL 3D Mesh (32-bit)';
      } else {
        decoded = await decodeDepthMapFile(file, MAX_IMPORT_RES);
        label = `${decoded.bitDepth}-bit (${decoded.naturalWidth}×${decoded.naturalHeight})`;
      }

      const newLayer: ReliefLayer = {
        id: `layer-${Date.now()}`,
        name: file.name.replace(/\.[^.]+$/, ''),
        sourceLabel: label,
        visible: true,
        blendMode: 'merge_high',
        weight: 1.0,
        invert: false,
        flipX: false,
        flipY: false,
        bitDepth: decoded.bitDepth,
        raw: decoded.data,
        width: decoded.width,
        height: decoded.height,
        naturalWidth: decoded.naturalWidth,
        naturalHeight: decoded.naturalHeight,
      };
      setLayers((prev) => (replaceBase ? [newLayer] : [...prev, newLayer]));

      // Preserve 100% of 16-bit/32-bit detail (zero smoothing & zero black-clip); use gentle cleanup only for 8-bit images
      setModifiers((m) => ({
        ...m,
        smooth_iterations: decoded.bitDepth >= 16 ? 0 : 1,
        black_clip: decoded.bitDepth >= 16 ? 0 : 0.03,
        preserve_aspect: true,
      }));

      if (replaceBase) {
        setProjectName(newLayer.name);
      }

      flashToast(
        `Loaded "${file.name}" (${label}) — fitted at true proportions on your ${fmtDim(stock.width_mm)} × ${fmtDim(stock.height_mm)} board.`,
      );
    } catch (err) {
      flashToast(`Import error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const loadSamplePreset = (preset: SamplePresetId, label: string, addAsLayer = false) => {
    const raw = generateSamplePreset(preset, GRID_RES);
    const layer: ReliefLayer = {
      id: `layer-${Date.now()}`,
      name: label,
      sourceLabel: 'Procedural 32-bit',
      visible: true,
      blendMode: addAsLayer ? 'add' : 'merge_high',
      weight: addAsLayer ? 0.45 : 1.0,
      invert: false,
      flipX: false,
      flipY: false,
      bitDepth: 32,
      raw,
      width: GRID_RES,
      height: GRID_RES,
      naturalWidth: GRID_RES,
      naturalHeight: GRID_RES,
    };
    setLayers((prev) => (addAsLayer ? [...prev, layer] : [layer]));
    if (!addAsLayer) {
      setProjectName(`${label} Relief`);
    }
  };

  // Machine Control Commands — NEVER fakes E-STOP, Hold, or Start Carving if cnc-daemon fails!
  const sendMachineCmd = async (payload: {
    action: string;
    dx?: number;
    dy?: number;
    dz?: number;
    axis?: string;
    feed_override_pct?: number;
    spindle_override_pct?: number;
    stock_w_mm?: number;
    stock_h_mm?: number;
    stock_thickness_mm?: number;
    stock_origin?: OriginMode;
    safe_z_mm?: number;
    probe_plate_mm?: number;
  }) => {
    const usingDaemon = daemonConnected || daemonEverConnectedRef.current || machineStatus.mode !== 'browser_sim';
    if (usingDaemon) {
      if (!daemonConnected) {
        const msg =
          payload.action === 'estop' || payload.action === 'hold'
            ? 'CRITICAL: cnc-daemon is UNREACHABLE — E-STOP WAS NOT SENT! HIT YOUR PHYSICAL E-STOP IMMEDIATELY!'
            : `Command "${payload.action}" FAILED — cnc-daemon is disconnected!`;
        setDaemonAlert(msg);
        setMachineStatus((prev) => ({ ...prev, connected: false, state: 'Alarm', last_message: msg }));
        return;
      }
      try {
        const res = await fetch(`${DAEMON_URL}/api/machine/command`, {
          method: 'POST',
          headers: daemonHeaders(),
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          setDaemonAlert(null);
          setMachineStatus(await res.json());
          return;
        }
        const errText = await res.text().catch(() => `HTTP ${res.status}`);
        const msg =
          payload.action === 'estop' || payload.action === 'hold'
            ? `CRITICAL: E-STOP/HOLD REJECTED (${errText}) — HIT YOUR PHYSICAL E-STOP IMMEDIATELY!`
            : `Daemon rejected "${payload.action}": ${errText}`;
        if (res.status === 409 && payload.action !== 'estop' && payload.action !== 'hold') {
          // Refused because a job/probe is running: the machine itself is fine, so don't flag an alarm.
          flashToast(errText);
          return;
        }
        setDaemonAlert(msg);
        setMachineStatus((prev) => ({ ...prev, state: 'Alarm', last_message: msg }));
        return;
      } catch (e) {
        setDaemonConnected(false);
        const msg =
          payload.action === 'estop' || payload.action === 'hold'
            ? `CRITICAL: LOST DAEMON DURING ${payload.action.toUpperCase()} (${e instanceof Error ? e.message : 'network error'}) — HIT PHYSICAL E-STOP IMMEDIATELY!`
            : `Daemon unreachable for "${payload.action}" — command NOT delivered!`;
        setDaemonAlert(msg);
        setMachineStatus((prev) => ({ ...prev, connected: false, state: 'Alarm', last_message: msg }));
        return;
      }
    }

    // Pure offline Browser Simulator mode (only when cnc-daemon was NEVER connected)
    setMachineStatus((prev) => {
      const next = {
        ...prev,
        work_pos: [...prev.work_pos] as [number, number, number],
        machine_pos: [...prev.machine_pos] as [number, number, number],
        wcs_offset: [...prev.wcs_offset] as [number, number, number],
      };
      if (payload.action === 'jog' && prev.state === 'Idle') {
        const dx = payload.dx ?? 0;
        const dy = payload.dy ?? 0;
        const dz = payload.dz ?? 0;
        next.machine_pos[0] += dx;
        next.machine_pos[1] += dy;
        next.machine_pos[2] += dz;
        for (let i = 0; i < 3; i++) next.work_pos[i] = next.machine_pos[i] - next.wcs_offset[i];
        next.last_message = `[Browser Sim] Jogged Δ(${dx.toFixed(1)}, ${dy.toFixed(1)}, ${dz.toFixed(1)}) mm`;
      } else if (payload.action === 'home') {
        next.state = 'Idle';
        next.machine_pos = [0, 0, 0];
        for (let i = 0; i < 3; i++) next.work_pos[i] = -next.wcs_offset[i];
        next.last_message = '[Browser Sim] Homing ($H) complete.';
      } else if (payload.action === 'zero') {
        if (payload.axis === 'x') next.wcs_offset[0] = next.machine_pos[0];
        else if (payload.axis === 'y') next.wcs_offset[1] = next.machine_pos[1];
        else if (payload.axis === 'z') next.wcs_offset[2] = next.machine_pos[2];
        else next.wcs_offset = [...next.machine_pos] as [number, number, number];
        for (let i = 0; i < 3; i++) next.work_pos[i] = next.machine_pos[i] - next.wcs_offset[i];
        next.last_message = `[Browser Sim] Work zero set for ${(payload.axis ?? 'XYZ').toUpperCase()}.`;
      } else if (payload.action === 'probe_z') {
        const plate = Math.max(0, Math.min(50, payload.probe_plate_mm ?? 0));
        next.wcs_offset[2] = next.machine_pos[2] - plate;
        next.work_pos[2] = plate + 5;
        next.machine_pos[2] += 5;
        next.last_message = `[Browser Sim] Z Touch Probe (plate ${plate.toFixed(2)}mm): Z=${plate.toFixed(2)} set & retracted +5mm.`;
      } else if (payload.action === 'trace') {
        const x0 = stock.origin === 'top_center' ? -stock.width_mm * 0.5 : 0;
        const y0 = stock.origin === 'top_center' ? -stock.height_mm * 0.5 : 0;
        const zSafe =
          stock.origin === 'spoilboard_bottom_left' ? stock.thickness_mm + stock.safe_z_mm : stock.safe_z_mm;
        next.work_pos = [x0, y0, zSafe];
        next.last_message = `[Browser Sim] Dry-Run Perimeter Trace (${stock.width_mm}×${stock.height_mm}mm, ${stock.origin} at Z=${zSafe.toFixed(1)}mm).`;
      } else if (payload.action === 'override') {
        if (typeof payload.feed_override_pct === 'number') {
          next.feed_override_pct = Math.max(10, Math.min(200, payload.feed_override_pct));
        }
        if (typeof payload.spindle_override_pct === 'number') {
          next.spindle_override_pct = Math.max(10, Math.min(200, payload.spindle_override_pct));
        }
        next.last_message = `[Browser Sim] Overrides: Feed ${next.feed_override_pct}% | Spindle ${next.spindle_override_pct}%`;
      } else if (payload.action === 'estop') {
        next.state = 'Alarm';
        next.spindle_rpm = 0;
        next.last_message = '[Browser Sim] E-STOP (0x18) — simulated motion halted.';
      } else if (payload.action === 'reset') {
        next.state = 'Idle';
        next.last_message = '[Browser Sim] Alarm cleared ($X) — Ready.';
      } else if (payload.action === 'hold') {
        next.state = 'Hold';
        next.last_message = '[Browser Sim] Feed Hold (!) active.';
      } else if (payload.action === 'resume') {
        next.state = 'Run';
        next.last_message = '[Browser Sim] Cycle resumed (~).';
      }
      return next;
    });
  };

  // ---- Streaming to the daemon: one checked file per bit ----
  // phase: 'starting' while a stage is being checked / sent (status updates are ignored), 'running' once the
  // daemon accepted it. Completion = Idle with every line of THIS stage sent.
  const jobRef = useRef<{ stages: JobStage[]; running: number; phase: 'starting' | 'running'; lineTotal: number; snap: JobSnapshot } | null>(null);
  const [bitChange, setBitChange] = useState<{ next: number; total: number; stage: JobStage } | null>(null);

  const splitStages = (tps: Toolpath[]): JobStage[] => {
    const groups: Toolpath[][] = [];
    for (const tp of tps) {
      const last = groups[groups.length - 1];
      if (last && last[0].tool.tool_number === tp.tool.tool_number) last.push(tp);
      else groups.push([tp]);
    }
    return groups.map((g, i) => ({
      gcode: postProcessGcode(groups.length > 1 ? `${projectName} — bit ${i + 1} of ${groups.length}` : projectName, g, stock, dialect, machine),
      toolLabel: `T${g[0].tool.tool_number} ${g[0].tool.name.split('—')[0].trim()}`,
      toolNumber: g[0].tool.tool_number,
      ops: g.map((t) => t.name).join(', '),
    }));
  };

  /** Runs the independent checker on one stage (earlier stages simulated first), then streams it. */
  /** Resolves to the number of lines the daemon accepted, or 0 if the stage was not started. */
  const verifyAndStream = async (stages: JobStage[], idx: number, snap: JobSnapshot): Promise<number> => {
    const stage = stages[idx];
    const multi = stages.length > 1;
    let report: VerifyReport;
    try {
      flashToast(multi ? `Checking bit ${idx + 1} of ${stages.length} against the design…` : 'Checking every move against the design (independent checker)…');
      const pkg = await buildVerifyJob({
        gcode: stage.gcode,
        ...snap,
        precedingGcode: stages.slice(0, idx).map((st) => st.gcode),
        includeExpected: idx === stages.length - 1,
      });
      const vr = await fetch(`${DAEMON_URL}/api/verify`, { method: 'POST', headers: daemonHeaders(), body: JSON.stringify(pkg) });
      if (!vr.ok) {
        const t = await vr.text().catch(() => `HTTP ${vr.status}`);
        setDaemonAlert(`Checker could not run (${t}) — job NOT started.`);
        return 0;
      }
      report = await vr.json();
    } catch (e) {
      setDaemonConnected(false);
      setDaemonAlert(`Lost connection to cnc-daemon while checking (${e instanceof Error ? e.message : 'network error'}) — job NOT started.`);
      return 0;
    }
    let override: string | undefined;
    if (!report.passed) {
      const top = report.findings
        .filter((f) => f.kind !== 'leftover')
        .slice(0, 5)
        .map((f) => (f.line > 0 ? `• G-code line ${f.line}: ${f.message}` : `• ${f.message}`))
        .join('\n');
      const ok = await askUser({
        title: multi ? `Checker did NOT pass bit ${idx + 1} of ${stages.length}` : 'The independent checker did NOT pass this job',
        body: `${report.summary}\n\n${top}\n\nFix the design or settings and try again.`,
        confirmLabel: 'Run unverified',
        cancelLabel: 'Don\'t run',
        danger: true,
        requireText: 'RUN UNVERIFIED',
      });
      if (!ok) {
        setDaemonAlert(`Job not started — checker: ${report.summary}`);
        return 0;
      }
      override = 'RUN UNVERIFIED';
    } else {
      flashToast(`Checker passed: ${report.summary.replace(/^PASS — /, '').slice(0, 140)}`);
    }
    try {
      const res = await fetch(`${DAEMON_URL}/api/machine/stream`, {
        method: 'POST',
        headers: daemonHeaders(),
        body: JSON.stringify({ gcode: stage.gcode, override_unverified: override }),
      });
      if (res.ok) {
        setDaemonAlert(null);
        const started: MachineStatus = await res.json();
        setMachineStatus(started);
        flashToast(`Streaming ${multi ? `bit ${idx + 1} of ${stages.length} (${stage.toolLabel})` : 'full-res G-code'} — ${stage.gcode.split('\n').length.toLocaleString()} blocks.`);
        return Math.max(1, started.line_total);
      }
      // A refused start (busy, not checked, empty) leaves the machine as it was: report it, don't fake an alarm.
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      const why =
        res.status === 409
          ? 'the machine is busy'
          : res.status === 428
            ? 'the checker approval is missing or expired — press Start again'
            : res.status === 503
              ? 'the machine is not connected'
              : errText;
      setDaemonAlert(`Job NOT started: ${why}.`);
      setMachineStatus((prev) => ({ ...prev, last_message: `Job not started: ${errText}` }));
      return 0;
    } catch (e) {
      setDaemonConnected(false);
      const msg = `Lost connection to cnc-daemon starting job (${e instanceof Error ? e.message : 'network error'}) — NOT started!`;
      setDaemonAlert(msg);
      setMachineStatus((prev) => ({ ...prev, connected: false, last_message: msg }));
      return 0;
    }
  };

  // Watches the stream: when one bit's file has fully run, ask for the next bit.
  useEffect(() => {
    const job = jobRef.current;
    if (!job || bitChange || job.phase !== 'running') return;
    const st = machineStatus;
    if (st.state === 'Alarm' || !st.connected || st.line_total !== job.lineTotal) {
      // Stopped, reset, or another job replaced this one.
      jobRef.current = null;
      if (job.running < job.stages.length - 1) flashToast('Job stopped — the remaining bits were cancelled.');
      return;
    }
    if (st.state === 'Idle' && st.line_current >= st.line_total) {
      const next = job.running + 1;
      if (next >= job.stages.length) {
        jobRef.current = null;
        if (job.stages.length > 1) flashToast(`All ${job.stages.length} bits done.`);
        return;
      }
      setBitChange({ next, total: job.stages.length, stage: job.stages[next] });
    }
  }, [machineStatus, bitChange, flashToast]);

  const continueAfterBitChange = async () => {
    const job = jobRef.current;
    const bc = bitChange;
    if (!job || !bc) return;
    job.phase = 'starting'; // the old "completed" status must not re-open this prompt while checking
    setBitChange(null);
    setExportingFullRes(true);
    try {
      // Clamps may have been moved during the bit change: check against the current ones.
      job.snap = { ...job.snap, clamps };
      const total = await verifyAndStream(job.stages, bc.next, job.snap);
      if (total > 0) {
        Object.assign(job, { running: bc.next, phase: 'running', lineTotal: total });
      } else {
        setBitChange(bc); // keep the prompt so it can be retried or cancelled
      }
    } finally {
      setExportingFullRes(false);
    }
  };

  const cancelRemainingBits = () => {
    jobRef.current = null;
    setBitChange(null);
    flashToast('Remaining bits cancelled.');
  };

  // Start Carving ALWAYS builds & streams FULL-RESOLUTION production G-code (never coarse 0.8mm preview G-code!)
  const handleRunJob = async () => {
    const usingDaemon = daemonConnected || daemonEverConnectedRef.current || machineStatus.mode !== 'browser_sim';
    if (usingDaemon && !daemonConnected) {
      const msg = 'Cannot start carving — cnc-daemon is disconnected!';
      setDaemonAlert(msg);
      setMachineStatus((prev) => ({ ...prev, connected: false, state: 'Alarm', last_message: msg }));
      return;
    }

    setExportingFullRes(true);
    try {
      const prodRelief = productionGridMax > GRID_RES ? normalSourceRelief : targetRelief;
      const { prod, combinedGcode } = await runProductionCamAsync({
        relief: prodRelief,
        stock,
        machine,
        clamps,
        cfg: {
          ...camConfig,
          fullResProduction: true,
          productionGridMax,
          skipFinalSurfaceSim: true,
        },
        projectName,
        dialect,
        includeCombinedGcode: true,
      });
      if (prod.preflight.some((c) => c.severity === 'fail')) {
        flashToast('Full-res pre-flight safety check found a blocking issue — job aborted!');
        setCamResult(prod);
        return;
      }
      const fullResGcode = combinedGcode ?? postProcessGcode(projectName, prod.toolpaths, stock, dialect, machine);
      if (!fullResGcode) return;

      if (usingDaemon) {
        // GRBL has no tool changer: a job with several bits runs one checked file per bit, with a guided bit
        // change and Z re-zero in between.
        const stages = splitStages(prod.toolpaths);
        const snap: JobSnapshot = { relief: prodRelief, stock, toolpaths: prod.toolpaths, clamps, cfg: camConfig };
        if (stages.length > 1) {
          const ok = await askUser({
            title: `This job uses ${stages.length} bits`,
            body:
              `It runs as ${stages.length} files, one per bit:\n` +
              stages.map((st, i) => `${i + 1}. ${st.toolLabel} — ${st.ops}`).join('\n') +
              `\n\nFit ${stages[0].toolLabel} and zero X, Y and Z first. After each file CarveForge stops and asks you to change the bit and re-zero Z only.`,
            confirmLabel: 'Check and start bit 1',
          });
          if (!ok) return;
        }
        setBitChange(null);
        jobRef.current = { stages, running: 0, phase: 'starting', lineTotal: 0, snap };
        const total = await verifyAndStream(stages, 0, snap);
        if (total > 0 && jobRef.current) Object.assign(jobRef.current, { phase: 'running', lineTotal: total });
        else jobRef.current = null;
        return;
      }

      setSimProgress(0);
      setSimPlaying(true);
      setMachineStatus((prev) => ({
        ...prev,
        state: 'Run',
        spindle_rpm: finishFeeds.rpm,
        line_total: fullResGcode.split('\n').length,
        line_current: 1,
        last_message: `[Browser Sim] Running full-res simulated cut (${fullResGcode.split('\n').length.toLocaleString()} G-code blocks)...`,
      }));
    } finally {
      setExportingFullRes(false);
    }
  };

  const woodRemainingMm = Math.max(0, stock.thickness_mm - modifiers.z_height_mm);
  const nextTabMap: Record<WorkspaceTab, { id: WorkspaceTab; label: string } | null> = {
    relief: { id: 'cam', label: 'Next: Toolpaths & Bits' },
    cam: { id: 'simulate', label: 'Next: 3D Cut Preview' },
    simulate: { id: 'machine', label: 'Next: Export G-Code / Run' },
    machine: null,
  };

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-950 text-slate-100 select-none">
      {/* TOP STUDIO HEADER */}
      <header className="h-13 shrink-0 border-b border-slate-800/90 bg-slate-900/90 backdrop-blur px-2.5 xl:px-4 flex items-center justify-between gap-2 xl:gap-3 overflow-x-auto">
        <div className="flex items-center gap-2 xl:gap-3 min-w-0 shrink">
          <div className="w-8 h-8 shrink-0 rounded-lg bg-amber-500/15 border border-amber-500/40 flex items-center justify-center">
            <Cpu className="w-4.5 h-4.5 text-amber-300 stroke-[2.2]" />
          </div>
          <div className="leading-tight min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-bold tracking-tight text-sm text-white whitespace-nowrap">CarveForge</span>
              <span className="hidden xl:inline text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                MIT
              </span>
            </div>
            <input
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              onDragStart={(e) => e.preventDefault()}
              className="bg-transparent text-[11px] text-slate-400 hover:text-slate-200 focus:text-white focus:outline-none w-20 lg:w-28 xl:w-44 truncate select-text"
              title="Edit Project Name"
            />
          </div>
        </div>

        {/* 4-STEP UNIFIED WORKSPACE TABS (never wraps on narrow screens!) */}
        <nav className="flex items-center gap-1 bg-slate-950/80 p-1 rounded-xl border border-slate-800 shrink-0">
          {(
            [
              { id: 'relief', short: '1. Board', full: '1. Board & Design', icon: Layers },
              { id: 'cam', short: '2. Bits', full: '2. Bits & Paths', icon: Wrench },
              { id: 'simulate', short: '3. Preview', full: '3. 3D Preview', icon: Eye },
              { id: 'machine', short: '4. Export', full: '4. Export & Run', icon: Activity },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                  active
                    ? 'bg-amber-500 text-slate-950 shadow-sm shadow-amber-500/30'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/70'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden xl:inline">{item.full}</span>
                <span className="xl:hidden">{item.short}</span>
              </button>
            );
          })}
        </nav>

        {/* RIGHT CONTROLS: SAVE/OPEN + UNITS + GUIDE + MAKER/MACHINIST + E-STOP */}
        <div className="flex items-center gap-1.5 shrink-0">
          <input
            ref={projectInputRef}
            type="file"
            accept=".json,.carveforge.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleLoadProject(f);
              e.target.value = '';
            }}
          />
          <button
            onClick={handleSaveProject}
            className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white cursor-pointer"
            title="Save Project (.carveforge.json)"
          >
            <Save className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => projectInputRef.current?.click()}
            className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white cursor-pointer"
            title="Open Saved Project (.carveforge.json)"
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </button>
          {/* mm / in Unit Switch */}
          <div className="flex items-center rounded-lg bg-slate-950 border border-slate-800 p-0.5 text-[11px]">
            {(['mm', 'in'] as const).map((u) => (
              <button
                key={u}
                onClick={() => setUnit(u)}
                className={`px-2 py-1 rounded font-mono font-semibold cursor-pointer ${
                  unit === u ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {u}
              </button>
            ))}
          </div>

          <button
            onClick={() => setShowGuide(true)}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-amber-300 cursor-pointer"
            title="Plain-English Quick Start Guide for Beginners"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">CNC Guide</span>
          </button>

          <button
            onClick={() => setMachinistMode((m) => !m)}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
              machinistMode
                ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:border-slate-600'
            }`}
            title="Toggle between plain-English Maker Mode and full Machinist controls"
          >
            <Sliders className="w-3.5 h-3.5" />
            <span className="hidden xl:inline">{machinistMode ? 'Machinist' : 'Maker Mode'}</span>
          </button>

          <div
            title={
              daemonConnected
                ? 'Connected to local Rust cnc-daemon (fast G-code verification & live CNC streaming)'
                : 'Standalone browser mode (start cnc-daemon for Rust verification & live streaming)'
            }
            className={`flex items-center gap-1.5 px-2 xl:px-2.5 py-1.5 rounded-lg text-[11px] font-medium border ${
              daemonConnected
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-slate-800/60 border-slate-700/80 text-slate-400'
            }`}
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${daemonConnected ? 'bg-emerald-400 animate-pulse' : 'bg-sky-400'}`} />
            <span className="hidden 2xl:inline">{daemonConnected ? 'Rust Daemon' : 'Standalone'}</span>
            <span className="hidden md:inline 2xl:hidden">{daemonConnected ? 'Daemon' : 'Local'}</span>
          </div>

          <button
            onClick={() => {
              setSimPlaying(false);
              sendMachineCmd({ action: 'estop' });
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold tracking-wide shadow-md shadow-red-900/40 cursor-pointer"
            title="Emergency Stop (0x18)"
          >
            <OctagonAlert className="w-3.5 h-3.5" />
            E-STOP
          </button>
        </div>
      </header>

      {/* CRITICAL DAEMON FAILURE BANNER (visible on ANY tab if E-STOP or daemon command fails!) */}
      {daemonAlert && (
        <div className="shrink-0 bg-red-600 text-white px-4 py-2 text-xs font-bold flex items-center justify-between gap-3 shadow-lg">
          <span className="flex items-center gap-2">
            <OctagonAlert className="w-4 h-4 shrink-0" />
            {daemonAlert}
          </span>
          <button
            onClick={() => setDaemonAlert(null)}
            className="text-red-100 hover:text-white cursor-pointer"
            title="Dismiss alert"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* MAIN BODY: LEFT INSPECTOR + FULL-BLEED 3D VIEWPORT */}
      <div className="flex-1 flex min-h-0">
        {/* LEFT WORKSPACE PANEL */}
        <aside className="w-[356px] xl:w-[390px] shrink-0 border-r border-slate-800 bg-slate-900/65 flex flex-col min-h-0">
          <div ref={sidebarScrollRef} className="flex-1 overflow-y-auto p-4 space-y-4">
            {/* ==================== TAB 1: BOARD & DESIGN ==================== */}
            {tab === 'relief' && (
              <>
                {/* 1. YOUR BOARD & MATERIAL FIRST (fixed physical canvas — never silently overwritten on upload!) */}
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <Box className="w-3.5 h-3.5 text-amber-400" />
                      1. Your Board & Material
                    </h2>
                    <button
                      type="button"
                      onClick={snapToImageAspect}
                      title="Optional: resize your board dimensions to match the artwork's aspect ratio"
                      className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 cursor-pointer transition-colors"
                    >
                      Fit Board to Art
                    </button>
                  </div>

                  {/* Direct physical tape-measure dimensions — Width & Height edit independently! */}
                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <label className="block">
                      <span className="text-[10px] text-slate-400">Width X ({unit})</span>
                      <NumericInput
                        valueMm={stock.width_mm}
                        onCommitMm={updateStockWidth}
                        minMm={20}
                        maxMm={2400}
                        unitDivisor={unitDivisor}
                        decimals={unitDecimals}
                        ariaLabel="Stock Width"
                        className="mt-0.5 w-full bg-slate-950 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[10px] text-slate-400">Height Y ({unit})</span>
                      <NumericInput
                        valueMm={stock.height_mm}
                        onCommitMm={updateStockHeight}
                        minMm={20}
                        maxMm={2400}
                        unitDivisor={unitDivisor}
                        decimals={unitDecimals}
                        ariaLabel="Stock Height"
                        className="mt-0.5 w-full bg-slate-950 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[10px] text-slate-400">Thickness ({unit})</span>
                      <NumericInput
                        valueMm={stock.thickness_mm}
                        onCommitMm={(v) => setStock((s) => ({ ...s, thickness_mm: v }))}
                        minMm={4}
                        maxMm={150}
                        unitDivisor={unitDivisor}
                        decimals={unitDecimals}
                        ariaLabel="Stock Thickness"
                        className="mt-0.5 w-full bg-slate-950 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                      />
                    </label>
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] text-slate-400">Stock Material</span>
                      <span className="text-[10px] font-mono text-slate-400">
                        {material.surface_speed_m_min} m/min • {material.category}
                      </span>
                    </div>

                    {/* Compact 2-level Material Picker: Category pills -> Species/Type selector */}
                    <div className="grid grid-cols-4 gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">
                      {(
                        [
                          ['Wood', 'Wood'],
                          ['Plastic', 'Plastics'],
                          ['Metal', 'Metals'],
                          ['Foam', 'Foam'],
                        ] as Array<[MaterialPreset['category'], string]>
                      ).map(([cat, label]) => {
                        const active = material.category === cat;
                        return (
                          <button
                            key={cat}
                            type="button"
                            onClick={() => {
                              if (material.category !== cat) {
                                const first = DEFAULT_MATERIALS.find((m) => m.category === cat);
                                if (first) setStock((s) => ({ ...s, material_id: first.id }));
                              }
                            }}
                            className={`py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                              active
                                ? 'bg-slate-800 text-amber-300 border border-amber-500/40'
                                : 'text-slate-400 hover:text-slate-200 border border-transparent'
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 max-h-44 overflow-y-auto pr-0.5">
                      {DEFAULT_MATERIALS.filter((m) => m.category === material.category).map((mat) => (
                        <button
                          key={mat.id}
                          type="button"
                          onClick={() => setStock((s) => ({ ...s, material_id: mat.id }))}
                          className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-left text-[11px] cursor-pointer transition-colors ${
                            stock.material_id === mat.id
                              ? 'bg-slate-800 border-amber-500/60 text-white'
                              : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                          }`}
                        >
                          <span
                            className="w-3 h-3 rounded-full shrink-0 border border-white/20"
                            style={{ backgroundColor: mat.color_hex }}
                          />
                          <span className="truncate">{mat.name.split('(')[0].trim()}</span>
                        </button>
                      ))}
                    </div>

                    {material.woodShader && (
                      <div className="flex items-center justify-between pt-1 text-[11px]">
                        <span className="text-slate-400">Wood Finish Preview</span>
                        <div className="flex gap-1 bg-slate-950 p-0.5 rounded-md border border-slate-800">
                          {(
                            [
                              ['raw', 'Raw Wood'],
                              ['satin', 'Satin Oil'],
                            ] as const
                          ).map(([f, lbl]) => (
                            <button
                              key={f}
                              type="button"
                              onClick={() => setWoodFinish(f)}
                              className={`px-2 py-0.5 rounded text-[10px] font-medium cursor-pointer transition-colors ${
                                woodFinish === f
                                  ? 'bg-slate-800 text-amber-300 border border-amber-500/40'
                                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
                              }`}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800 text-xs">
                    <label className="block">
                      <span className="text-[10px] text-slate-400 flex items-center">
                        Zero Point (0,0,0)
                        <InfoTooltip topic="wcs_origin" />
                      </span>
                      <select
                        value={stock.origin}
                        onChange={(e) => setStock((s) => ({ ...s, origin: e.target.value as OriginMode }))}
                        className="mt-0.5 w-full text-[11px] bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-slate-200"
                      >
                        <option value="top_front_left">Front-Left Top</option>
                        <option value="top_center">Center Top</option>
                        <option value="spoilboard_bottom_left">Table Bottom-Left</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-[10px] text-slate-400">Safe Lift Height ({unit})</span>
                      <NumericInput
                        valueMm={stock.safe_z_mm}
                        onCommitMm={(v) => setStock((s) => ({ ...s, safe_z_mm: v }))}
                        minMm={3}
                        maxMm={100}
                        unitDivisor={unitDivisor}
                        decimals={unitDecimals}
                        ariaLabel="Safe Retract Z"
                        className="mt-0.5 w-full bg-slate-950 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                      />
                    </label>
                  </div>

                  {/* Hold-Down Clamps Management */}
                  <div className="pt-2 border-t border-slate-800 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] text-slate-300 flex items-center">
                        Hold-Down Clamps ({clamps.length})
                        <InfoTooltip topic="clamps" />
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => setShowClamps((v) => !v)}
                          className="text-[10px] px-2 py-0.5 rounded bg-slate-800 text-slate-300 cursor-pointer"
                        >
                          {showClamps ? 'Hide' : 'Show'}
                        </button>
                        <button
                          onClick={() => {
                            setClamps(buildSafeSideClamps(stock.width_mm, stock.height_mm));
                            setClampsCustomized(false);
                            flashToast('Reset clamps cleanly outside board edges.');
                          }}
                          className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 cursor-pointer"
                        >
                          Safe Reset
                        </button>
                      </div>
                    </div>

                    {clamps.length > 0 && (
                      <div className="space-y-1">
                        {clamps.map((c) => (
                          <div
                            key={c.id}
                            className="flex items-center justify-between text-[11px] bg-slate-950/70 border border-slate-800 rounded px-2 py-1"
                          >
                            <span className="text-slate-300 truncate">{c.name}</span>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="text-[10px] font-mono text-slate-500">H:{fmtDim(c.height_above_stock_mm)}</span>
                              <button
                                onClick={() => {
                                  setClamps((cs) => cs.filter((x) => x.id !== c.id));
                                  setClampsCustomized(true);
                                }}
                                className="text-slate-500 hover:text-red-400 cursor-pointer"
                                title="Remove clamp"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>

                {/* 2. ADD YOUR DESIGN (Depth Map, SVG, or STL — fits cleanly inside your real board!) */}
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <Upload className="w-3.5 h-3.5 text-amber-400" />
                      2. Add Design
                    </h2>
                    <span className="text-[10px] text-emerald-400 font-medium">PNG • SVG • STL</span>
                  </div>

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,.stl,.svg"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleFileUpload(f, true);
                      e.target.value = '';
                    }}
                  />

                  <div
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      const f = e.dataTransfer.files?.[0];
                      if (f) handleFileUpload(f, true);
                    }}
                    onClick={() => fileInputRef.current?.click()}
                    className="border border-dashed border-slate-700 hover:border-amber-400/70 bg-slate-950/60 hover:bg-slate-950 rounded-lg p-3.5 text-center cursor-pointer transition-colors"
                  >
                    <p className="text-xs font-medium text-slate-200">
                      Drop <span className="text-amber-300">16-bit Depth Map</span>,{' '}
                      <span className="text-purple-300">Direct SVG</span>, or{' '}
                      <span className="text-cyan-300">SolidCraft STL</span>
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Fits centered inside your board at true proportions — never resizes your stock
                    </p>
                  </div>

                  {/* Dedicated Sign & SVG Studio Launcher + Active SVG Island Controls */}
                  <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        onClick={() => setShowSignStudio(true)}
                        className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-[11px] font-semibold cursor-pointer transition-colors"
                      >
                        <Type className="w-3.5 h-3.5 text-amber-300" />
                        Create Text / Sign SVG...
                      </button>
                      {svgDoc && (
                        <button
                          onClick={() => {
                            setSvgDoc(null);
                            setSvgCarve((c) => ({ ...c, enabled: false }));
                            setLayers((ls) => ls.map((l, i) => (i === 0 ? { ...l, visible: true } : l)));
                            setEnableRoughing(true);
                            setEnableFinishing(true);
                          }}
                          className="text-[10px] px-2 py-1.5 rounded bg-slate-900 border border-slate-700 text-slate-400 hover:text-red-300 cursor-pointer"
                        >
                          Clear SVG
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-3 gap-1">
                      {(Object.keys(SAMPLE_SVGS) as Array<keyof typeof SAMPLE_SVGS>).map((k) => (
                        <button
                          key={k}
                          onClick={() => loadSvgDirect(SAMPLE_SVGS[k].label, SAMPLE_SVGS[k].svg, 'vector_25d')}
                          className="text-[10px] px-2 py-1 rounded bg-slate-900/90 hover:bg-slate-800 border border-purple-500/25 text-purple-200 truncate cursor-pointer"
                        >
                          {SAMPLE_SVGS[k].label}
                        </button>
                      ))}
                    </div>

                    {svgDoc && (
                      <div className="pt-2 border-t border-purple-500/20 space-y-1.5">
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="text-purple-200 truncate">
                            <strong>{svgDoc.name}</strong> ({svgDoc.polylines.length} paths • {svgDoc.detectedRule})
                          </span>
                          <button
                            onClick={() => loadSvgDirect(svgDoc.name, svgDoc.svgText, 'relief_puff', svgDoc.islandMode)}
                            className="shrink-0 ml-2 px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-200 hover:bg-cyan-500/30 cursor-pointer"
                          >
                            Puff to 3D
                          </button>
                        </div>
                        <div className="flex items-center gap-1">
                          <span className="text-[10px] text-slate-400 mr-0.5">Islands:</span>
                          {(
                            [
                              ['auto', 'Auto'],
                              ['evenodd', 'Nested'],
                              ['color_dark', 'Dark Fill'],
                              ['inverted', 'Invert'],
                            ] as Array<[SvgIslandMode, string]>
                          ).map(([im, lbl]) => (
                            <button
                              key={im}
                              onClick={() => changeSvgIslandMode(im)}
                              className={`flex-1 py-0.5 rounded text-[10px] border cursor-pointer ${
                                svgDoc.islandMode === im
                                  ? 'bg-purple-500/25 border-purple-400 text-purple-100 font-semibold'
                                  : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="text-[11px] text-slate-400 mb-1.5">Or practice with a built-in sample:</div>
                    <div className="grid grid-cols-2 gap-1.5 max-h-44 overflow-y-auto pr-0.5">
                      {(
                        [
                          ['celtic_medallion', 'Celtic Medallion'],
                          ['mountain_topo', 'Mountain Topo'],
                          ['koi_waves', 'Koi & Waves'],
                          ['sunburst_frame', 'Sunburst Frame'],
                        ] as Array<[SamplePresetId, string]>
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          onClick={() => loadSamplePreset(id, label, false)}
                          className="text-[11px] px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-800 border border-slate-700/70 hover:border-amber-500/40 text-slate-200 text-left truncate cursor-pointer"
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                {/* Non-Destructive Relief Layer Stack (collapsed in pure 2.5D SVG mode so hidden 3D presets don't clutter the sidebar) */}
                {svgDoc && svgCarve.enabled && !layers.some((l) => l.visible) ? (
                  <section className="rounded-xl bg-slate-900/60 border border-slate-800/80 px-3.5 py-2.5 flex items-center justify-between gap-2 opacity-85">
                    <div className="flex items-center gap-2 min-w-0">
                      <Layers className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                          Relief Layers
                        </div>
                        <div className="text-[10px] text-slate-500 truncate">
                          Paused while 2.5D SVG mode is active
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setLayers((ls) => ls.map((l, idx) => (idx === 0 ? { ...l, visible: true } : l)))
                      }
                      className="shrink-0 text-[10px] px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 cursor-pointer"
                    >
                      Enable 3D
                    </button>
                  </section>
                ) : (
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <Layers className="w-3.5 h-3.5 text-cyan-400" />
                      Relief Layers
                    </h2>
                    <button
                      onClick={() => loadSamplePreset('oval_dish', 'Soft Dome Base', true)}
                      className="text-[11px] flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> Add Dome
                    </button>
                  </div>

                  <div className="space-y-2">
                    {layers.map((layer) => (
                      <div
                        key={layer.id}
                        className="rounded-lg bg-slate-950/80 border border-slate-800 p-2.5 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <button
                              onClick={() =>
                                setLayers((ls) =>
                                  ls.map((l) => (l.id === layer.id ? { ...l, visible: !l.visible } : l)),
                                )
                              }
                              className="text-slate-400 hover:text-amber-300 cursor-pointer"
                            >
                              {layer.visible ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                            </button>
                            <div className="truncate">
                              <div className="text-xs font-medium text-slate-100 truncate">{layer.name}</div>
                              <div className="text-[10px] text-slate-500">{layer.sourceLabel}</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={() =>
                                setLayers((ls) =>
                                  ls.map((l) => (l.id === layer.id ? { ...l, flipX: !l.flipX } : l)),
                                )
                              }
                              title="Mirror Left ↔ Right"
                              className={`text-[10px] px-1.5 py-0.5 rounded border cursor-pointer ${
                                layer.flipX
                                  ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                                  : 'bg-slate-900 border-slate-700 text-slate-400'
                              }`}
                            >
                              Flip H
                            </button>
                            <button
                              onClick={() =>
                                setLayers((ls) =>
                                  ls.map((l) => (l.id === layer.id ? { ...l, flipY: !l.flipY } : l)),
                                )
                              }
                              title="Flip Top ↕ Bottom"
                              className={`text-[10px] px-1.5 py-0.5 rounded border cursor-pointer ${
                                layer.flipY
                                  ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                                  : 'bg-slate-900 border-slate-700 text-slate-400'
                              }`}
                            >
                              Flip V
                            </button>
                            <button
                              onClick={() =>
                                setLayers((ls) =>
                                  ls.map((l) => (l.id === layer.id ? { ...l, invert: !l.invert } : l)),
                                )
                              }
                              title="Flip Raised ↔ Recessed (Mold Mode)"
                              className={`text-[10px] px-1.5 py-0.5 rounded border cursor-pointer ${
                                layer.invert
                                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                                  : 'bg-slate-900 border-slate-700 text-slate-400'
                              }`}
                            >
                              Invert
                            </button>
                            {layers.length > 1 && (
                              <button
                                onClick={() => setLayers((ls) => ls.filter((l) => l.id !== layer.id))}
                                className="text-slate-500 hover:text-red-400 cursor-pointer ml-0.5"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Non-destructive SVG 3D Puff Profile Switcher (Dome / Bevel / Flat / V-Groove) */}
                        {layer.svgEdt && layer.svgMask && (
                          <div className="flex items-center gap-1 pt-0.5">
                            <span className="text-[10px] text-cyan-300 mr-1">3D Shape:</span>
                            {(
                              [
                                ['dome', 'Dome'],
                                ['bevel', 'Chisel'],
                                ['flat', 'Flat'],
                                ['v_groove', 'V-Cut'],
                              ] as Array<[SvgPuffProfile, string]>
                            ).map(([prof, lbl]) => (
                              <button
                                key={prof}
                                onClick={() =>
                                  setLayers((ls) =>
                                    ls.map((l) =>
                                      l.id === layer.id && l.svgEdt && l.svgMask
                                        ? {
                                            ...l,
                                            svgPuffProfile: prof,
                                            raw: buildPuffedReliefFromEdt(
                                              l.svgMask,
                                              l.svgEdt,
                                              l.width,
                                              l.height,
                                              prof,
                                            ),
                                          }
                                        : l,
                                    ),
                                  )
                                }
                                className={`flex-1 py-0.5 rounded text-[10px] border cursor-pointer ${
                                  (layer.svgPuffProfile ?? 'dome') === prof
                                    ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200 font-semibold'
                                    : 'bg-slate-900 border-slate-700 text-slate-400'
                                }`}
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        )}

                        {(layers.length > 1 || machinistMode) && (
                          <div className="grid grid-cols-2 gap-2 items-center">
                            <select
                              value={layer.blendMode}
                              onChange={(e) =>
                                setLayers((ls) =>
                                  ls.map((l) =>
                                    l.id === layer.id ? { ...l, blendMode: e.target.value as BlendMode } : l,
                                  ),
                                )
                              }
                              className="text-[11px] bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200"
                            >
                              <option value="merge_high">Merge High (Max)</option>
                              <option value="merge_low">Merge Low (Min)</option>
                              <option value="add">Add Heights</option>
                              <option value="subtract">Subtract (Recess)</option>
                              <option value="multiply">Multiply Mask</option>
                            </select>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[10px] text-slate-400">Strength</span>
                              <input
                                type="range"
                                min={0.1}
                                max={1.4}
                                step={0.05}
                                value={layer.weight}
                                onChange={(e) =>
                                  setLayers((ls) =>
                                    ls.map((l) =>
                                      l.id === layer.id ? { ...l, weight: parseFloat(e.target.value) } : l,
                                    ),
                                  )
                                }
                                className="w-full"
                              />
                              <span className="text-[10px] font-mono text-slate-300 w-7 text-right">
                                {Math.round(layer.weight * 100)}%
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
                )}

                {/* 3. CARVE DEPTH, FIT & CLEANUP (collapsed in pure 2.5D SVG mode so it never conflicts visually with Step 2's SVG Cut Depth) */}
                {svgDoc && svgCarve.enabled && !layers.some((l) => l.visible) ? (
                  <section className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-3.5 space-y-2 opacity-85">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-slate-500" />
                        3. 3D Relief Depth & Fit
                      </h2>
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-purple-500/15 border border-purple-500/35 text-purple-200">
                        2.5D SVG Active
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      These sliders only affect 3D relief heightmaps. Your SVG cut depth (
                      <span className="font-mono text-purple-200">{fmtDim(svgCarve.cutDepthMm)}</span>) and edge margin
                      are set in <strong className="text-slate-200">Step 2: Bits &amp; Paths</strong>.
                    </p>
                    <button
                      type="button"
                      onClick={() => setTab('cam')}
                      className="w-full py-1.5 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-purple-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                    >
                      Adjust SVG Cut Depth on Step 2
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </section>
                ) : (
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                      3. Carve Depth & Fit
                    </h2>
                    <button
                      type="button"
                      onClick={() =>
                        setModifiers((m) => ({ ...m, preserve_aspect: m.preserve_aspect === false }))
                      }
                      title="Keep your artwork's true proportions inside any rectangular board (or stretch edge-to-edge)"
                      className={`flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded border cursor-pointer ${
                        modifiers.preserve_aspect !== false
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                          : 'bg-slate-800 border-slate-700 text-slate-400'
                      }`}
                    >
                      {modifiers.preserve_aspect !== false ? (
                        <Link2 className="w-3 h-3" />
                      ) : (
                        <Link2Off className="w-3 h-3" />
                      )}
                      {modifiers.preserve_aspect !== false ? 'True Aspect' : 'Stretch to Fit'}
                    </button>
                  </div>

                  <div className="space-y-3 text-xs">
                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-200 font-medium">
                          {machinistMode ? 'Max Relief Depth (Z)' : 'How Deep to Carve'}
                        </span>
                        <span className="font-mono text-amber-300">{fmtDim(modifiers.z_height_mm)}</span>
                      </div>
                      <input
                        type="range"
                        min={2}
                        max={Math.max(4, stock.thickness_mm)}
                        step={0.5}
                        value={modifiers.z_height_mm}
                        onChange={(e) => setModifiers((m) => ({ ...m, z_height_mm: parseFloat(e.target.value) }))}
                        className="w-full"
                      />
                      {/* Visual solid base indicator so noobs never accidentally carve through their table! */}
                      <div className="mt-1 flex items-center justify-between text-[10px]">
                        <span className={woodRemainingMm < 2.5 ? 'text-red-400 font-semibold' : 'text-emerald-400'}>
                          {woodRemainingMm < 2.5
                            ? `⚠ Only ${fmtDim(woodRemainingMm)} solid wood left underneath!`
                            : `✓ ${fmtDim(woodRemainingMm)} solid wood base left underneath`}
                        </span>
                        {woodRemainingMm < 2.5 && (
                          <button
                            onClick={() => applyAutoFix('fix_stock_thickness')}
                            className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-semibold cursor-pointer"
                          >
                            Auto-Fix
                          </button>
                        )}
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-300">Design Scale on Board</span>
                        <span className="font-mono text-slate-300">{modifiers.design_scale_pct ?? 100}%</span>
                      </div>
                      <input
                        type="range"
                        min={40}
                        max={100}
                        step={2}
                        value={modifiers.design_scale_pct ?? 100}
                        onChange={(e) =>
                          setModifiers((m) => ({ ...m, design_scale_pct: parseInt(e.target.value) }))
                        }
                        className="w-full"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="text-slate-300"
                        title="Keep untouched wood flat at Z=0 (recommended) or plane the surrounding board down to the artwork's background floor"
                      >
                        Outside Design
                      </span>
                      <div className="flex items-center rounded-md bg-slate-950 border border-slate-800 p-0.5 text-[10px]">
                        {(
                          [
                            ['flush_top', 'Keep Board Flat'],
                            ['match_art', 'Carve Whole Board'],
                          ] as const
                        ).map(([mode, lbl]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setModifiers((m) => ({ ...m, outside_mode: mode }))}
                            className={`px-2 py-0.5 rounded font-medium cursor-pointer transition-colors whitespace-nowrap ${
                              (modifiers.outside_mode ?? 'flush_top') === mode
                                ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                                : 'text-slate-400 hover:text-slate-200 border border-transparent'
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-300 flex items-center">
                          {machinistMode ? 'Black-Point Zero-Plane' : 'Flatten Background Noise'}
                          <InfoTooltip topic="black_clip" />
                        </span>
                        <span className="font-mono text-slate-300">{Math.round(modifiers.black_clip * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={0.35}
                        step={0.01}
                        value={modifiers.black_clip}
                        onChange={(e) => setModifiers((m) => ({ ...m, black_clip: parseFloat(e.target.value) }))}
                        className="w-full"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-300 flex items-center">
                          {machinistMode ? 'De-Terracing Smooth' : 'Smooth Jagged Steps'}
                          <InfoTooltip topic="smooth" />
                        </span>
                        <span className="font-mono text-slate-300">
                          {modifiers.smooth_iterations === 0 ? 'Off (Sharpest)' : `${modifiers.smooth_iterations} pass`}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={5}
                        step={1}
                        value={modifiers.smooth_iterations}
                        onChange={(e) => setModifiers((m) => ({ ...m, smooth_iterations: parseInt(e.target.value) }))}
                        className="w-full"
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <div className="flex justify-between mb-1">
                          <span className="text-slate-400">Soften Edges</span>
                          <span className="font-mono text-slate-300">{Math.round(modifiers.edge_fade_pct * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={0.25}
                          step={0.01}
                          value={modifiers.edge_fade_pct}
                          onChange={(e) => setModifiers((m) => ({ ...m, edge_fade_pct: parseFloat(e.target.value) }))}
                          className="w-full"
                        />
                      </div>
                      <div>
                        <div className="flex justify-between mb-1">
                          <span className="text-slate-400">Dish / Dome</span>
                          <span className="font-mono text-slate-300">{fmtDim(modifiers.dome_dish_mm)}</span>
                        </div>
                        <input
                          type="range"
                          min={-4}
                          max={4}
                          step={0.5}
                          value={modifiers.dome_dish_mm}
                          onChange={(e) => setModifiers((m) => ({ ...m, dome_dish_mm: parseFloat(e.target.value) }))}
                          className="w-full"
                        />
                      </div>
                    </div>

                    {/* Raised Wood Plaque Border Frame (just like Easel / Carveco inset plaques!) */}
                    <div className="pt-1 border-t border-slate-800/80">
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-slate-300">Wood Frame Border</span>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() =>
                              setModifiers((m) => ({
                                ...m,
                                board_margin_mm: m.board_margin_mm > 0 ? 0 : 18,
                              }))
                            }
                            className={`text-[10px] px-1.5 py-0.5 rounded border cursor-pointer ${
                              modifiers.board_margin_mm > 0
                                ? 'bg-blue-500/20 border-blue-400/50 text-blue-300'
                                : 'bg-slate-800 border-slate-700 text-slate-400'
                            }`}
                          >
                            {modifiers.board_margin_mm > 0 ? 'Framed On' : 'Add Plaque Frame'}
                          </button>
                          <span className="font-mono text-slate-300">{fmtDim(modifiers.board_margin_mm)}</span>
                        </div>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={45}
                        step={1}
                        value={modifiers.board_margin_mm}
                        onChange={(e) => setModifiers((m) => ({ ...m, board_margin_mm: parseFloat(e.target.value) }))}
                        className="w-full"
                      />
                    </div>
                  </div>
                </section>
                )}
              </>
            )}

            {/* ==================== TAB 2: BITS & TOOLPATHS ==================== */}
            {tab === 'cam' && (
              <>
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <Gauge className="w-3.5 h-3.5 text-amber-400" />
                      Your CNC Machine & Speed
                    </h2>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => setShowToolCrib(true)}
                        className="flex items-center gap-1 whitespace-nowrap shrink-0 text-[10px] font-semibold px-2 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 cursor-pointer"
                      >
                        <Plus className="w-3 h-3 shrink-0" /> Custom Bits ({allTools.length})
                      </button>
                      <InfoTooltip topic="chipload" />
                    </div>
                  </div>

                  <select
                    value={machineId}
                    onChange={(e) => {
                      const next = DEFAULT_MACHINES.find((m) => m.id === e.target.value);
                      setMachineId(e.target.value);
                      if (next) setDialect(next.controller);
                    }}
                    className="w-full text-xs bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-slate-100"
                  >
                    {DEFAULT_MACHINES.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>

                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span className="text-slate-400">Cutting Pace</span>
                      <span className="font-medium text-amber-300">
                        {aggressiveness < 0.35 ? 'Gentle (Safest for Newbies)' : aggressiveness < 0.7 ? 'Balanced (Recommended)' : 'Fast (Pro)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={aggressiveness}
                      onChange={(e) => setAggressiveness(parseFloat(e.target.value))}
                      className="w-full"
                    />
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                      <div className="text-[10px] text-slate-500">Chipload</div>
                      <div className="text-xs font-mono font-semibold text-emerald-300">
                        {finishFeeds.chipload_mm} mm
                      </div>
                    </div>
                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                      <div className="text-[10px] text-slate-500">Bit Flex</div>
                      <div
                        className={`text-xs font-mono font-semibold ${
                          finishFeeds.estimated_deflection_mm > 0.05 ? 'text-red-400' : 'text-sky-300'
                        }`}
                      >
                        {finishFeeds.estimated_deflection_mm} mm
                      </div>
                    </div>
                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                      <div className="text-[10px] text-slate-500">Router Load</div>
                      <div
                        className={`text-xs font-mono font-semibold ${
                          roughFeeds.spindle_load_pct > 75 ? 'text-amber-400' : 'text-slate-200'
                        }`}
                      >
                        {roughFeeds.spindle_load_pct}%
                      </div>
                    </div>
                  </div>

                  {[...roughFeeds.warnings, ...finishFeeds.warnings].slice(0, 2).map((w, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-2 text-[11px] bg-amber-500/10 border border-amber-500/30 rounded-lg p-2 text-amber-200"
                    >
                      <span className="flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                        {w}
                      </span>
                      <button
                        onClick={() => {
                          setAggressiveness(0.35);
                          flashToast('Auto-tuned speed to safe gentle preset.');
                        }}
                        className="shrink-0 px-2 py-1 rounded bg-amber-500 text-slate-950 font-bold text-[10px] cursor-pointer"
                      >
                        Auto-Fix
                      </button>
                    </div>
                  ))}
                </section>

                {/* Direct 2.5D SVG Vector Carving Operation (shown whenever an SVG is loaded!) */}
                {svgDoc && (
                  <section className="rounded-xl bg-slate-900 border border-purple-500/45 p-3.5 space-y-2.5">
                    <label className="flex items-center justify-between cursor-pointer">
                      <div>
                        <div className="text-xs font-semibold text-purple-300 flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={svgCarve.enabled}
                            onChange={(e) => setSvgCarve((c) => ({ ...c, enabled: e.target.checked }))}
                            className="rounded accent-purple-400"
                          />
                          Direct 2.5D SVG Carve ({svgDoc.name})
                        </div>
                        <div className="text-[10px] text-slate-400 ml-5">
                          Cuts SVG vectors directly — fast & razor-sharp, no STL needed
                        </div>
                      </div>
                      <span className="text-[11px] font-mono text-purple-300">{svgFeeds.rpm} RPM</span>
                    </label>

                    {svgCarve.enabled && (
                      <div className="space-y-2.5 pt-1 text-xs">
                        <div className="grid grid-cols-3 gap-1">
                          {(
                            [
                              ['v_carve', 'V-Carve'],
                              ['pocket', 'Flat Pocket'],
                              ['profile_outside', 'Cut Outside'],
                              ['profile_inside', 'Cut Inside'],
                              ['profile_on', 'Trace Line'],
                            ] as Array<[SvgCutMode, string]>
                          ).map(([mId, lbl]) => (
                            <button
                              key={mId}
                              onClick={() =>
                                setSvgCarve((c) => ({
                                  ...c,
                                  mode: mId,
                                  toolId: mId === 'v_carve' ? 'vbit-60' : 'flat-3.175',
                                }))
                              }
                              className={`py-1 px-1.5 rounded text-[10px] font-medium border cursor-pointer ${
                                svgCarve.mode === mId
                                  ? 'bg-purple-500/25 border-purple-400 text-purple-100'
                                  : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-1">
                          <span className="text-[10px] text-slate-400 mr-0.5">Islands:</span>
                          {(
                            [
                              ['auto', 'Auto'],
                              ['evenodd', 'Nested'],
                              ['color_dark', 'Dark Fill'],
                              ['inverted', 'Invert'],
                            ] as Array<[SvgIslandMode, string]>
                          ).map(([im, lbl]) => (
                            <button
                              key={im}
                              onClick={() => changeSvgIslandMode(im)}
                              className={`flex-1 py-0.5 rounded text-[10px] border cursor-pointer ${
                                svgDoc.islandMode === im
                                  ? 'bg-purple-500/25 border-purple-400 text-purple-100 font-semibold'
                                  : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>

                        <select
                          value={svgCarve.toolId}
                          onChange={(e) => setSvgCarve((c) => ({ ...c, toolId: e.target.value }))}
                          className="w-full text-xs bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-slate-200"
                        >
                          {allTools.map((t) => (
                            <option key={t.id} value={t.id}>
                              T{t.tool_number}: {t.name}
                            </option>
                          ))}
                        </select>

                        <div className="grid grid-cols-2 gap-2.5">
                          <div>
                            <div className="flex justify-between mb-1">
                              <span className="text-slate-400">Cut Depth</span>
                              <span className="font-mono text-purple-300">{fmtDim(svgCarve.cutDepthMm)}</span>
                            </div>
                            <input
                              type="range"
                              min={0.5}
                              max={stock.thickness_mm}
                              step={0.5}
                              value={svgCarve.cutDepthMm}
                              onChange={(e) =>
                                setSvgCarve((c) => ({ ...c, cutDepthMm: parseFloat(e.target.value) }))
                              }
                              className="w-full"
                            />
                          </div>
                          <div>
                            <div className="flex justify-between mb-1">
                              <span className="text-slate-400">Edge Margin</span>
                              <span className="font-mono text-slate-300">{fmtDim(svgCarve.marginMm)}</span>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={40}
                              step={1}
                              value={svgCarve.marginMm}
                              onChange={(e) =>
                                setSvgCarve((c) => ({ ...c, marginMm: parseFloat(e.target.value) }))
                              }
                              className="w-full"
                            />
                          </div>
                        </div>

                        {svgCarve.mode.startsWith('profile_') && (
                          <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={svgCarve.tabsEnabled}
                              onChange={(e) => setSvgCarve((c) => ({ ...c, tabsEnabled: e.target.checked }))}
                              className="accent-purple-400"
                            />
                            Keep small holding tabs on final pass (prevents cutout flying loose)
                          </label>
                        )}
                      </div>
                    )}
                  </section>
                )}

                {/* Operations 1 & 2: 3D Roughing + 3D Relief Finishing (collapsed in pure 2.5D SVG mode since 3D passes aren't needed) */}
                {svgDoc && svgCarve.enabled && !layers.some((l) => l.visible) ? (
                  <section className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-3 space-y-2 opacity-85">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-400">3D Relief Passes</span>
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-purple-500/15 border border-purple-500/35 text-purple-200">
                        Not Needed (2.5D SVG)
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Rough Clearing &amp; Fine 3D Detail only apply to 3D heightmaps or STLs. Your 2.5D SVG pass above
                      handles the full carve.
                    </p>
                    {(enableRoughing || enableFinishing) && (
                      <button
                        type="button"
                        onClick={() => {
                          setEnableRoughing(false);
                          setEnableFinishing(false);
                          flashToast('Disabled unused 3D relief passes for your 2.5D SVG job.');
                        }}
                        className="w-full py-1.5 px-2.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-200 text-[11px] font-semibold cursor-pointer transition-colors"
                      >
                        Turn Off Unused 3D Passes (currently enabled)
                      </button>
                    )}
                  </section>
                ) : (
                <>
                {/* Operation 1: 3D Roughing */}
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
                  <label className="flex items-center justify-between cursor-pointer">
                    <div>
                      <div className="text-xs font-semibold text-blue-300 flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={enableRoughing}
                          onChange={(e) => setEnableRoughing(e.target.checked)}
                          className="rounded accent-blue-500"
                        />
                        Pass 1: Rough Clearing
                      </div>
                      {!machinistMode && (
                        <div className="text-[10px] text-slate-500 ml-5">Big flat bit removes bulk waste fast</div>
                      )}
                    </div>
                    <span className="text-[11px] font-mono text-slate-400">
                      {roughFeeds.rpm} RPM
                    </span>
                  </label>

                  {enableRoughing && (
                    <div className="space-y-2.5 pt-1 text-xs">
                      <select
                        value={roughToolId}
                        onChange={(e) => setRoughToolId(e.target.value)}
                        className="w-full text-xs bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-slate-200"
                      >
                        {allTools.map((t) => (
                          <option key={t.id} value={t.id}>
                            T{t.tool_number}: {t.name}
                          </option>
                        ))}
                      </select>
                      {machinistMode && (
                        <>
                          <div className="flex justify-between items-center">
                            <span className="text-slate-400">Finishing Skin Allowance</span>
                            <span className="font-mono text-slate-200">{roughAllowanceMm.toFixed(2)} mm</span>
                          </div>
                          <input
                            type="range"
                            min={0.1}
                            max={1.5}
                            step={0.1}
                            value={roughAllowanceMm}
                            onChange={(e) => setRoughAllowanceMm(parseFloat(e.target.value))}
                            className="w-full"
                          />
                          <div className="flex justify-between text-[11px]">
                            <span className="text-cyan-300">Stepdown (DOC)</span>
                            <span className="font-mono">{(customRoughStepdown ?? roughFeeds.stepdown_mm).toFixed(2)} mm</span>
                          </div>
                          <input
                            type="range"
                            min={0.5}
                            max={10}
                            step={0.25}
                            value={customRoughStepdown ?? roughFeeds.stepdown_mm}
                            onChange={(e) => setCustomRoughStepdown(parseFloat(e.target.value))}
                            className="w-full"
                          />
                        </>
                      )}
                    </div>
                  )}
                </section>

                {/* Operation 2: 3D Relief Finishing */}
                <section className="rounded-xl bg-slate-900 border border-cyan-500/30 p-3.5 space-y-2.5">
                  <label className="flex items-center justify-between cursor-pointer">
                    <div>
                      <div className="text-xs font-semibold text-cyan-300 flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={enableFinishing}
                          onChange={(e) => setEnableFinishing(e.target.checked)}
                          className="rounded accent-cyan-400"
                        />
                        Pass 2: Fine Detail Carving
                        <InfoTooltip topic="tapered_ball_nose" />
                      </div>
                      {!machinistMode && (
                        <div className="text-[10px] text-slate-500 ml-5">Tiny rounded tip carves crisp fur & faces</div>
                      )}
                    </div>
                    <span className="text-[11px] font-mono text-slate-400">
                      {finishFeeds.feed_mm_min} mm/m
                    </span>
                  </label>

                  {enableFinishing && (
                    <div className="space-y-2.5 pt-1 text-xs">
                      <select
                        value={finishToolId}
                        onChange={(e) => setFinishToolId(e.target.value)}
                        className="w-full text-xs bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-slate-200"
                      >
                        {allTools.map((t) => (
                          <option key={t.id} value={t.id}>
                            T{t.tool_number}: {t.name}
                          </option>
                        ))}
                      </select>

                      <div className="grid grid-cols-2 gap-2.5">
                        <div>
                          <div className="flex justify-between mb-1">
                            <span className="text-slate-400 flex items-center">
                              Finish Stepover
                              <InfoTooltip topic="stepover" />
                            </span>
                            {(() => {
                              const pct = customFinishStepover ?? finishFeeds.stepover_pct;
                              const tier = pct <= 10 ? 'Ultra' : pct <= 15 ? 'Fine' : pct <= 20 ? 'Std' : 'Fast';
                              return (
                                <span className="font-mono text-cyan-300 whitespace-nowrap">
                                  {pct}% ({tier})
                                </span>
                              );
                            })()}
                          </div>
                          <input
                            type="range"
                            min={6}
                            max={25}
                            step={1}
                            value={customFinishStepover ?? finishFeeds.stepover_pct}
                            onChange={(e) => setCustomFinishStepover(parseInt(e.target.value))}
                            className="w-full"
                          />
                          <div className="flex justify-between text-[9px] text-slate-500 mt-0.5">
                            <span>Smoother</span>
                            <span>Faster</span>
                          </div>
                        </div>
                        <div>
                          <div className="flex justify-between mb-1">
                            <span className="text-slate-400">Wood Grain Dir</span>
                            <span className="font-mono text-slate-200">{finishAngleDeg}°</span>
                          </div>
                          <div className="flex gap-1">
                            {[0, 45, 90].map((deg) => (
                              <button
                                key={deg}
                                onClick={() => setFinishAngleDeg(deg)}
                                className={`flex-1 py-1 rounded text-[11px] border cursor-pointer ${
                                  finishAngleDeg === deg
                                    ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                                    : 'bg-slate-950 border-slate-700 text-slate-400'
                                }`}
                              >
                                {deg}°
                              </button>
                            ))}
                          </div>
                          <div className="text-[9px] text-slate-500 mt-1">Match grain direction to reduce tear-out</div>
                        </div>
                      </div>

                      <div className="space-y-1 pt-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-slate-400">G-Code Detail Grid</span>
                          <div className="flex gap-1">
                            {(
                              [
                                [420, 'Std'],
                                [768, 'Fine'],
                                [1024, 'Museum'],
                              ] as const
                            ).map(([res, lbl]) => (
                              <button
                                key={res}
                                type="button"
                                onClick={() => setProductionGridMax(res)}
                                title={`Compute production G-code from a ${res}px relief heightfield`}
                                className={`px-2 py-0.5 rounded text-[10px] font-medium border cursor-pointer transition-colors ${
                                  productionGridMax === res
                                    ? 'bg-amber-500/20 border-amber-500/50 text-amber-200'
                                    : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                                }`}
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Sets actual exported G-code detail (Tab 3 sets preview clarity)
                        </div>
                      </div>

                      <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5 space-y-2">
                        <label className="flex items-center justify-between cursor-pointer">
                          <span className="text-xs font-medium text-cyan-200 flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={enableRestMachining}
                              onChange={(e) => setEnableRestMachining(e.target.checked)}
                              className="rounded accent-cyan-400"
                            />
                            Skip Already-Flat Areas (Rest)
                            <InfoTooltip topic="rest_machining" />
                          </span>
                          {restOp && restOp.rest_savings_pct > 0 && (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                              -{restOp.rest_savings_pct}% area
                            </span>
                          )}
                        </label>
                        {enableRestMachining && enableRoughing && (
                          <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer pt-0.5">
                            <input
                              type="checkbox"
                              checked={restClearFlatFloor}
                              onChange={(e) => setRestClearFlatFloor(e.target.checked)}
                              className="rounded"
                            />
                            <span>Let roughing bit finish flat background (0mm floor skin)</span>
                          </label>
                        )}
                        {machinistMode && enableRestMachining && (
                          <div className="space-y-1">
                            <div className="flex justify-between text-[11px] text-slate-400">
                              <span>Rest Trigger Threshold</span>
                              <span className="font-mono">{restThresholdMm.toFixed(2)} mm</span>
                            </div>
                            <input
                              type="range"
                              min={0.05}
                              max={1.0}
                              step={0.05}
                              value={restThresholdMm}
                              onChange={(e) => setRestThresholdMm(parseFloat(e.target.value))}
                              className="w-full"
                            />
                            {enableRoughing && !restClearFlatFloor && roughAllowanceMm > 0 && restThresholdMm >= roughAllowanceMm && (
                              <div className="text-[10px] text-amber-300">
                                ⚠ Threshold ≥ roughing skin ({roughAllowanceMm.toFixed(2)}mm) will skip finishing rough-cut areas! Keep below {(roughAllowanceMm * 0.6).toFixed(2)}mm.
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </section>
                </>
                )}

                {/* Operation 3: Perimeter Cutout */}
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-2">
                  <label className="flex items-center justify-between cursor-pointer">
                    <div>
                      <div className="text-xs font-semibold text-emerald-300 flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={enableProfileCutout}
                          onChange={(e) => setEnableProfileCutout(e.target.checked)}
                          className="rounded accent-emerald-400"
                        />
                        {svgDoc && svgCarve.enabled && !layers.some((l) => l.visible)
                          ? 'Optional: Cut Out Outer Border'
                          : 'Pass 3: Cut Out Outer Border'}
                      </div>
                      {!machinistMode && (
                        <div className="text-[10px] text-slate-500 ml-5">
                          Leaves {profileTabCount} small holding tab{profileTabCount === 1 ? '' : 's'} so piece stays held
                        </div>
                      )}
                    </div>
                  </label>
                  {enableProfileCutout && (
                    <div className="flex items-center justify-between text-[11px] pt-1">
                      <span className="text-slate-400">Holding Tabs</span>
                      <div className="flex gap-1">
                        {[0, 2, 4, 6, 8].map((tc) => (
                          <button
                            key={tc}
                            onClick={() => setProfileTabCount(tc)}
                            className={`px-2 py-0.5 rounded font-mono border cursor-pointer ${
                              profileTabCount === tc
                                ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                                : 'bg-slate-950 border-slate-700 text-slate-400'
                            }`}
                          >
                            {tc}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              </>
            )}

            {/* ==================== TAB 3: 3D PREVIEW & SAFETY GATE ==================== */}
            {tab === 'simulate' && (
              <>
                {/* Clean 2-mode switch: Finished IRL Look vs. Live Cut Replay */}
                <div className="grid grid-cols-2 gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
                  {(
                    [
                      ['finished', 'Finished Preview', Eye],
                      ['replay', 'Cut Replay', Play],
                    ] as const
                  ).map(([m, label, Icon]) => {
                    const active = previewMode === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => {
                          setPreviewMode(m);
                          if (m === 'finished') {
                            setSimPlaying(false);
                          } else if (simProgress >= 0.99) {
                            setSimProgress(0);
                          }
                        }}
                        className={`flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                          active
                            ? 'bg-slate-800 text-amber-300 border border-amber-500/45'
                            : 'text-slate-400 hover:text-slate-200 border border-transparent'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {label}
                      </button>
                    );
                  })}
                </div>

                {previewMode === 'finished' ? (
                  <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                    <div className="flex items-center justify-between">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                        Finished Piece Quality
                      </h2>
                      <span
                        className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                          gcodePreviewLoading
                            ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                            : previewStage === 'final' && gcodePreview && !gcodePreview.stale
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : previewStage === 'design'
                                ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                                : previewStage === 'rough'
                                  ? 'bg-blue-500/15 border-blue-500/40 text-blue-300'
                                  : 'bg-slate-950 border-slate-800 text-slate-400'
                        }`}
                      >
                        {gcodePreviewLoading
                          ? 'Simulating…'
                          : previewStage === 'design'
                            ? 'Raw Design'
                            : previewStage === 'rough'
                              ? 'After Roughing'
                              : gcodePreview && !gcodePreview.stale
                                ? `Pure G-Code • ${gcodePreview.surface.width}px`
                                : 'Browser Draft'}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">
                      {(
                        [
                          ['high', 'High G-Code', '~840px IRL • Default'],
                          ['ultra', 'Ultra IRL', '~1360px IRL • Fine'],
                        ] as const
                      ).map(([q, title, sub]) => {
                        const active = previewQuality === q;
                        return (
                          <button
                            key={q}
                            type="button"
                            disabled={gcodePreviewLoading}
                            onClick={() => {
                              if (gcodePreview && !gcodePreview.stale && gcodePreview.quality === q) {
                                setPreviewQuality(q);
                                setPreviewStage('final');
                              } else {
                                renderTrueGcodePreview(q);
                              }
                            }}
                            className={`py-1.5 px-1.5 rounded text-center transition-colors cursor-pointer disabled:opacity-50 ${
                              active
                                ? 'bg-slate-800 text-amber-300 border border-amber-500/45'
                                : 'text-slate-400 hover:text-slate-200 border border-transparent'
                            }`}
                          >
                            <div className="text-[11px] font-semibold leading-tight">{title}</div>
                            <div className="text-[9px] text-slate-400 mt-0.5">{sub}</div>
                          </button>
                        );
                      })}
                    </div>

                    {gcodePreviewLoading ? (
                      <div className="w-full py-2 px-3 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200 font-semibold text-xs flex items-center justify-center gap-2">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Building true {previewQuality === 'ultra' ? '1360px' : '840px'} G-code preview…
                      </div>
                    ) : !daemonConnected ? (
                      <div className="text-[10px] text-slate-400 bg-slate-950/70 border border-slate-800 rounded-md px-2.5 py-1.5">
                        Showing standalone draft — start <span className="font-mono text-slate-300">cnc-daemon</span> for automatic Pure G-Code IRL previews.
                      </div>
                    ) : !gcodePreview || gcodePreview.stale ? (
                      <button
                        type="button"
                        onClick={() => renderTrueGcodePreview(previewQuality)}
                        className="w-full py-2 px-3 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Update Pure G-Code Preview
                      </button>
                    ) : null}

                    {gcodePreview && (
                      <div className="text-[10px] text-slate-400 flex items-center justify-between bg-slate-950/70 border border-slate-800 rounded-md px-2.5 py-1.5 font-mono">
                        <span>
                          {gcodePreview.surface.width}×{gcodePreview.surface.height} ({gcodePreview.cellMm.toFixed(2)}mm/px)
                        </span>
                        <span>
                          {gcodePreview.moves.toLocaleString()} moves • {(gcodePreview.elapsedMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                    )}

                    {/* Compare Stage: Final Carve vs After Rough vs Raw Design */}
                    <div className="space-y-1">
                      <div className="text-[10px] text-slate-400 uppercase tracking-wider">Compare Against</div>
                      <div className="grid grid-cols-3 gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 text-[11px]">
                        {(
                          [
                            ['final', 'Final Carve'],
                            ['rough', 'After Rough'],
                            ['design', 'Raw Design'],
                          ] as const
                        ).map(([st, lbl]) => {
                          const disabled = st === 'rough' && !camResult?.roughSurface && !gcodePreview?.roughSurface;
                          return (
                            <button
                              key={st}
                              type="button"
                              disabled={disabled}
                              onClick={() => setPreviewStage(st)}
                              className={`py-1 rounded font-medium transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                                previewStage === st
                                  ? 'bg-slate-800 text-white border border-slate-700'
                                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
                              }`}
                            >
                              {lbl}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Studio Raking Light Angle & Wood Finish */}
                    <div className="pt-2 border-t border-slate-800 space-y-2">
                      {material.woodShader && (
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-slate-400">Wood Finish</span>
                          <div className="flex gap-1 bg-slate-950 p-0.5 rounded-md border border-slate-800">
                            {(
                              [
                                ['raw', 'Raw Wood'],
                                ['satin', 'Satin Oil'],
                              ] as const
                            ).map(([f, lbl]) => (
                              <button
                                key={f}
                                type="button"
                                onClick={() => setWoodFinish(f)}
                                className={`px-2 py-0.5 rounded text-[10px] font-medium cursor-pointer transition-colors ${
                                  woodFinish === f
                                    ? 'bg-slate-800 text-amber-300 border border-amber-500/40'
                                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                                }`}
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-slate-400 flex items-center gap-1.5">
                            <Sun className="w-3.5 h-3.5 text-amber-400" />
                            Shop Raking Light
                          </span>
                          <span className="font-mono text-slate-300">{lightAngleDeg}°</span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={360}
                          step={5}
                          value={lightAngleDeg}
                          onChange={(e) => setLightAngleDeg(parseInt(e.target.value))}
                          className="w-full"
                        />
                      </div>
                    </div>
                  </section>
                ) : (
                  <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                        Virtual Machine Cut
                      </h2>
                      <span className="text-[10px] font-mono text-amber-300 truncate max-w-[180px]">
                        {(() => {
                          if (!toolpaths.length) return 'No passes';
                          if (simProgress <= 0.001) return 'Blank Board (0%)';
                          if (simProgress >= 0.999) return 'Cut Complete';
                          const lens = toolpaths.map((tp) => {
                            let d = 0;
                            for (let i = 1; i < tp.moves.length; i++) {
                              const a = tp.moves[i - 1], b = tp.moves[i];
                              const raw = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
                              d += b.kind === 'cut' || b.kind === 'plunge' ? raw : raw * 0.32;
                            }
                            return Math.max(1e-3, d);
                          });
                          const total = lens.reduce((a, b) => a + b, 0);
                          let cursor = simProgress * total;
                          for (let i = 0; i < toolpaths.length; i++) {
                            if (cursor <= lens[i] || i === toolpaths.length - 1) {
                              return `Pass ${i + 1}/${toolpaths.length}: ${toolpaths[i].name.split('(')[0].trim()}`;
                            }
                            cursor -= lens[i];
                          }
                          return toolpaths[0].name;
                        })()}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          if (simProgress >= 0.99) setSimProgress(0);
                          setSimPlaying((p) => !p);
                        }}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-xs cursor-pointer"
                      >
                        {simPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                        {simPlaying ? 'Pause Cut' : simProgress >= 0.99 ? 'Replay from Blank' : 'Play Cut'}
                      </button>
                      <button
                        onClick={() => {
                          setSimPlaying(false);
                          setSimProgress(0);
                        }}
                        className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        title="Reset to Blank Board"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-slate-400">Cut Progress</span>
                        <span className="font-mono text-amber-300">
                          {totalEstSeconds > 0
                            ? `${formatDuration(simProgress * totalEstSeconds)} / ${formatDuration(totalEstSeconds)} • `
                            : ''}
                          {Math.round(simProgress * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.005}
                        value={simProgress}
                        onChange={(e) => {
                          setSimPlaying(false);
                          setSimProgress(parseFloat(e.target.value));
                        }}
                        className="w-full"
                      />
                    </div>

                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-400">Replay Pace</span>
                      <div className="flex gap-1">
                        {(
                          [
                            [1, 'Slow', 'Normalized preview (~50s full cut)'],
                            [4, 'Normal', 'Normalized preview (~12s full cut)'],
                            [12, 'Fast', 'Normalized preview (~4s full cut)'],
                            [30, 'Turbo', 'Normalized preview (~2s full cut)'],
                          ] as const
                        ).map(([sp, lbl, tip]) => (
                          <button
                            key={sp}
                            title={tip}
                            onClick={() => setSimSpeed(sp)}
                            className={`px-2 py-0.5 rounded text-[11px] border cursor-pointer ${
                              simSpeed === sp
                                ? 'bg-amber-500/20 border-amber-500 text-amber-300'
                                : 'bg-slate-950 border-slate-700 text-slate-400'
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="pt-2 border-t border-slate-800 flex items-center justify-between">
                      <label
                        className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer"
                        title="Overlay toolpath lines during Cut Replay (Tab 2 always shows toolpaths)"
                      >
                        <input
                          type="checkbox"
                          checked={showPreviewToolpaths}
                          onChange={(e) => setShowPreviewToolpaths(e.target.checked)}
                        />
                        Overlay Cut Lines
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          setSimPlaying(false);
                          setPreviewMode('finished');
                        }}
                        className="text-[11px] text-amber-300 hover:text-amber-200 font-medium cursor-pointer"
                      >
                        Back to Finished →
                      </button>
                    </div>
                  </section>
                )}

                {/* Automated Pre-Flight Safety Gate with 1-Click Auto-Fix! */}
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-emerald-400" />
                      Pre-Flight Safety Check
                    </h2>
                    {preflightFixable.length > 0 ? (
                      <button
                        onClick={applyAutoFixAll}
                        className="flex items-center gap-1 text-[10px] font-bold uppercase px-2 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer shadow"
                      >
                        <Wand2 className="w-3 h-3" /> Auto-Fix All
                      </button>
                    ) : preflightHasFail ? (
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-red-500/20 text-red-300 border border-red-500/40">
                        Action Needed
                      </span>
                    ) : preflightIssues.length > 0 ? (
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/40">
                        {preflightIssues.length} Note{preflightIssues.length > 1 ? 's' : ''}
                      </span>
                    ) : (
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                        Cleared to Cut
                      </span>
                    )}
                  </div>

                  <div className="space-y-2">
                    {livePreflight.map((item) => (
                      <div
                        key={item.code}
                        className={`p-2.5 rounded-lg border text-xs space-y-2 ${
                          item.severity === 'fail'
                            ? 'bg-red-950/40 border-red-500/50 text-red-200'
                            : item.severity === 'warn'
                              ? 'bg-amber-950/35 border-amber-500/40 text-amber-200'
                              : 'bg-slate-950/70 border-slate-800 text-slate-300'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          {item.severity === 'fail' ? (
                            <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                          ) : item.severity === 'warn' ? (
                            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                          ) : (
                            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                          )}
                          <div>
                            <div className="font-semibold text-[11px]">{item.title}</div>
                            <div className="text-[11px] opacity-85 mt-0.5">{item.detail}</div>
                          </div>
                        </div>
                        {item.fixAction && (
                          <button
                            onClick={() => applyAutoFix(item.fixAction!)}
                            className="w-full py-1.5 px-2.5 rounded-md bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 font-semibold text-[11px] flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Wand2 className="w-3 h-3" />
                            Auto-Fix: {item.fixLabel}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              </>
            )}

            {/* ==================== TAB 4: EXPORT & RUN ==================== */}
            {tab === 'machine' && (
              <>
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                  <div>
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                      <FileCode2 className="w-3.5 h-3.5 text-amber-400" />
                      Option A: Save G-Code Files
                    </h2>
                    <p className="text-[10px] text-slate-500 mt-0.5">
                      Take .nc files to gSender, Carbide Motion, Candle, UGS, or USB stick
                    </p>
                  </div>

                  <select
                    value={dialect}
                    onChange={(e) => setDialect(e.target.value as PostDialect)}
                    className="w-full text-xs bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-slate-100"
                  >
                    {(Object.keys(POST_DIALECT_LABELS) as PostDialect[]).map((d) => (
                      <option key={d} value={d}>
                        {POST_DIALECT_LABELS[d]}
                      </option>
                    ))}
                  </select>

                  <div className="space-y-2">
                    <button
                      onClick={() => handleExportProductionGcode(dialect === 'grbl' && toolpaths.length > 1)}
                      disabled={exportingFullRes || toolpaths.length === 0}
                      className="w-full flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-bold text-xs cursor-pointer shadow-sm shadow-amber-500/20"
                    >
                      {exportingFullRes ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      {exportingFullRes
                        ? 'Building Full-Res Production G-Code...'
                        : dialect === 'grbl' && toolpaths.length > 1
                          ? `Export Full-Res Per-Tool (${toolpaths.length} Safe Files)`
                          : 'Export Full-Res Production G-Code'}
                    </button>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={() => handleExportProductionGcode(false)}
                        disabled={exportingFullRes || toolpaths.length === 0}
                        title="Only use if your machine has an Automatic Tool Changer (ATC) or a single bit"
                        className="flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-medium text-[10px] cursor-pointer"
                      >
                        <Download className="w-3 h-3 shrink-0" />
                        <span className="truncate">Single File (ATC)</span>
                      </button>
                      <button
                        onClick={() =>
                          downloadText(
                            `${projectName.toLowerCase().replace(/\s+/g, '_')}_setup_sheet.md`,
                            setupSheet,
                          )
                        }
                        disabled={!setupSheet}
                        className="flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-medium text-[11px] cursor-pointer"
                      >
                        <FileText className="w-3 h-3 shrink-0" />
                        Setup Sheet
                      </button>
                    </div>

                    {/* Individual Per-Tool Quick Downloads (Ideal for manual bit swaps!) */}
                    {perToolFiles.length > 1 && (
                      <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2 space-y-1.5">
                        <div className="text-[10px] text-emerald-300 font-medium">
                          Separate files per bit (safest for manual bit changes & Z re-zeroing):
                        </div>
                        {perToolFiles.map((pf) => (
                          <div key={pf.filename} className="flex items-center justify-between gap-2 text-[10px]">
                            <span className="text-slate-300 leading-snug break-words min-w-0" title={pf.toolLabel}>
                              {pf.toolLabel}
                            </span>
                            <button
                              onClick={() => downloadText(pf.filename, pf.gcode)}
                              className="shrink-0 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 font-mono cursor-pointer"
                            >
                              .nc ↓
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="rounded-lg bg-slate-950 border border-slate-800 p-2 font-mono text-[10px] leading-relaxed text-slate-300 max-h-32 overflow-y-auto overflow-x-auto whitespace-pre-wrap break-all">
                    {camComputing
                      ? 'Generating G-code...'
                      : gcode
                        ? gcode.split('\n').slice(0, 45).join('\n') +
                          (gcode.split('\n').length > 45
                            ? `\n... (${(gcode.split('\n').length - 45).toLocaleString()} more lines — collinear optimized)`
                            : '')
                        : 'Preparing toolpaths...'}
                  </div>
                </section>

                {/* Live Machine Control + Real USB Serial Port Selector */}
                <section className="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
                  <div>
                    <div className="flex items-center justify-between">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-emerald-400" />
                        Option B: Run Live ({unit})
                      </h2>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase ${
                          machineStatus.state === 'Alarm'
                            ? 'bg-red-500/20 text-red-300'
                            : machineStatus.state === 'Run'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-slate-800 text-slate-300'
                        }`}
                      >
                        {machineStatus.state}
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-500 mt-0.5">
                      Connect your CNC directly over USB, or dry-run safely on VIRTUAL-CNC
                    </p>
                  </div>

                  {/* USB Serial / Virtual Port Connection Row */}
                  <div className="flex items-center gap-1.5">
                    <Usb className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    <select
                      value={selectedPort}
                      onChange={(e) => handleConnectPort(e.target.value)}
                      className="flex-1 min-w-0 text-[11px] bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
                    >
                      {availablePorts.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name} — {p.description}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={refreshSerialPorts}
                      title="Rescan USB Serial Ports"
                      className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                      <div key={axis} className="rounded-lg bg-slate-950 border border-slate-800 p-2 text-center">
                        <div className="flex items-center justify-between text-[10px] text-slate-400 mb-0.5">
                          <span className="font-bold text-amber-400">{axis}</span>
                          <button
                            onClick={() => sendMachineCmd({ action: 'zero', axis: axis.toLowerCase() })}
                            className="hover:text-white underline cursor-pointer"
                          >
                            Zero
                          </button>
                        </div>
                        <div className="font-mono text-base font-bold text-white">
                          {(machineStatus.work_pos[idx] / unitDivisor).toFixed(2)}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-400">Move Distance (mm)</span>
                      <div className="flex gap-1">
                        {[0.1, 1, 10, 50].map((s) => (
                          <button
                            key={s}
                            onClick={() => setJogStep(s)}
                            className={`px-2 py-0.5 rounded font-mono border cursor-pointer ${
                              jogStep === s
                                ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                                : 'bg-slate-950 border-slate-700 text-slate-400'
                            }`}
                          >
                            {s}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-4 gap-1.5 text-xs font-semibold">
                      <button
                        onClick={() => sendMachineCmd({ action: 'home' })}
                        className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Home className="w-3.5 h-3.5" /> Home
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'jog', dy: jogStep })}
                        className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"
                      >
                        Y+
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'zero', axis: 'all' })}
                        className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 cursor-pointer"
                      >
                        Zero All
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'jog', dz: jogStep })}
                        className="py-2 rounded-lg bg-cyan-950/60 hover:bg-cyan-900/70 border border-cyan-500/30 text-cyan-200 cursor-pointer"
                      >
                        Z+
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'jog', dx: -jogStep })}
                        className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"
                      >
                        X-
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'jog', dy: -jogStep })}
                        className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"
                      >
                        Y-
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'jog', dx: jogStep })}
                        className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"
                      >
                        X+
                      </button>
                      <button
                        onClick={() => sendMachineCmd({ action: 'jog', dz: -jogStep })}
                        className="py-2 rounded-lg bg-cyan-950/60 hover:bg-cyan-900/70 border border-cyan-500/30 text-cyan-200 cursor-pointer"
                      >
                        Z-
                      </button>
                    </div>
                  </div>

                  {/* Touch-Plate Thickness for Z-Probe (0mm = direct bit contact, 15mm = standard aluminum block) */}
                  <div className="flex items-center justify-between gap-2 text-[11px] bg-slate-950/70 border border-slate-800 rounded-lg px-2.5 py-1.5">
                    <span className="text-slate-400">Touch Plate ({unit})</span>
                    <div className="flex items-center gap-1.5">
                      {[0, 15, 19.05].map((p) => (
                        <button
                          key={p}
                          onClick={() => setProbePlateMm(p)}
                          className={`px-1.5 py-0.5 rounded font-mono text-[10px] border cursor-pointer ${
                            Math.abs(probePlateMm - p) < 0.05
                              ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                              : 'bg-slate-900 border-slate-700 text-slate-400'
                          }`}
                        >
                          {p === 0 ? 'None' : `${p}mm`}
                        </button>
                      ))}
                      <NumericInput
                        valueMm={probePlateMm}
                        onCommitMm={setProbePlateMm}
                        minMm={0}
                        maxMm={50}
                        unitDivisor={unitDivisor}
                        decimals={2}
                        ariaLabel="Touch Plate Thickness"
                        className="w-16 bg-slate-900 border border-slate-700 focus:border-cyan-400 focus:outline-none rounded px-1.5 py-0.5 font-mono text-[11px] text-slate-100 text-right"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <button
                      onClick={() => sendMachineCmd({ action: 'probe_z', probe_plate_mm: probePlateMm })}
                      className="py-1.5 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 font-medium cursor-pointer"
                    >
                      Z Touch Probe
                    </button>
                    <button
                      onClick={() =>
                        sendMachineCmd({
                          action: 'trace',
                          stock_w_mm: stock.width_mm,
                          stock_h_mm: stock.height_mm,
                          stock_thickness_mm: stock.thickness_mm,
                          stock_origin: stock.origin,
                          safe_z_mm: stock.safe_z_mm,
                        })
                      }
                      className="py-1.5 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-amber-300 font-medium cursor-pointer"
                    >
                      Dry-Run Outline
                    </button>
                  </div>

                  {/* Real-time GRBL Feed & Spindle Overrides (sends 0x90-0x9D bytes on hardware!) */}
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-2 space-y-1">
                      <div className="flex justify-between text-slate-400">
                        <span>Feed Rate</span>
                        <span className="font-mono text-amber-300 font-semibold">{machineStatus.feed_override_pct}%</span>
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        <button
                          onClick={() =>
                            sendMachineCmd({
                              action: 'override',
                              feed_override_pct: Math.max(10, machineStatus.feed_override_pct - 10),
                            })
                          }
                          className="py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        >
                          -10%
                        </button>
                        <button
                          onClick={() => sendMachineCmd({ action: 'override', feed_override_pct: 100 })}
                          className="py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 cursor-pointer"
                        >
                          100%
                        </button>
                        <button
                          onClick={() =>
                            sendMachineCmd({
                              action: 'override',
                              feed_override_pct: Math.min(200, machineStatus.feed_override_pct + 10),
                            })
                          }
                          className="py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        >
                          +10%
                        </button>
                      </div>
                    </div>
                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-2 space-y-1">
                      <div className="flex justify-between text-slate-400">
                        <span>Spindle</span>
                        <span className="font-mono text-cyan-300 font-semibold">{machineStatus.spindle_override_pct}%</span>
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        <button
                          onClick={() =>
                            sendMachineCmd({
                              action: 'override',
                              spindle_override_pct: Math.max(10, machineStatus.spindle_override_pct - 10),
                            })
                          }
                          className="py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        >
                          -10%
                        </button>
                        <button
                          onClick={() => sendMachineCmd({ action: 'override', spindle_override_pct: 100 })}
                          className="py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 cursor-pointer"
                        >
                          100%
                        </button>
                        <button
                          onClick={() =>
                            sendMachineCmd({
                              action: 'override',
                              spindle_override_pct: Math.min(200, machineStatus.spindle_override_pct + 10),
                            })
                          }
                          className="py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        >
                          +10%
                        </button>
                      </div>
                    </div>
                  </div>

                  {daemonAlert && (
                    <div className="p-2.5 rounded-lg bg-red-950/90 border border-red-500 text-red-100 text-[11px] font-bold flex items-start gap-2">
                      <OctagonAlert className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                      <span>{daemonAlert}</span>
                    </div>
                  )}

                  {preflightHasFail && (
                    <button
                      onClick={() => (preflightHasFixableFail ? applyAutoFixAll() : setTab('simulate'))}
                      className="w-full py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400 text-amber-200 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      {preflightHasFixableFail ? (
                        <>
                          <Wand2 className="w-3.5 h-3.5" />
                          Safety Issue Blocked Run — Click to Auto-Fix All
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="w-3.5 h-3.5" />
                          Safety Issue Blocked Run — Review in Pre-Flight
                        </>
                      )}
                    </button>
                  )}

                  <div className="flex gap-2">
                    {machineStatus.state === 'Alarm' ? (
                      <button
                        onClick={() => sendMachineCmd({ action: 'reset' })}
                        className="flex-1 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer"
                      >
                        Clear Alarm ($X)
                      </button>
                    ) : (
                      <button
                        onClick={handleRunJob}
                        disabled={preflightHasFail || camComputing}
                        className="flex-1 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5" />
                        {preflightHasFail ? 'Fix Safety Issues First' : 'Start Carving'}
                      </button>
                    )}
                    <button
                      onClick={() =>
                        sendMachineCmd({ action: machineStatus.state === 'Hold' ? 'resume' : 'hold' })
                      }
                      className="px-3 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 font-semibold text-xs cursor-pointer"
                    >
                      {machineStatus.state === 'Hold' ? 'Resume' : 'Pause'}
                    </button>
                  </div>

                  <div className="text-[11px] px-2.5 py-1.5 rounded bg-slate-950 border border-slate-800 text-slate-400 font-mono">
                    {machineStatus.last_message}
                  </div>
                </section>
              </>
            )}
          </div>

          {/* BOTTOM GUIDED FOOTER: STATS + NEXT STEP BUTTON */}
          <div className="shrink-0 border-t border-slate-800 bg-slate-950/90 px-4 py-2.5 space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-1.5">
                {camComputing ? (
                  <span className="flex items-center gap-1.5 text-amber-300">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Calculating toolpaths...
                  </span>
                ) : camDirty && tab === 'relief' ? (
                  <button
                    onClick={triggerCamCompute}
                    className="flex items-center gap-1 text-slate-400 hover:text-amber-300 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Paths calculate on Step 2
                  </button>
                ) : (
                  <>
                    <span className="text-slate-500">Est. Time:</span>
                    <span className="font-mono font-semibold text-amber-300">
                      {formatDuration(totalEstSeconds)}
                    </span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                {restOp && restOp.rest_savings_pct > 0 && !camDirty && (
                  <span className="text-emerald-400 font-medium">Rest -{restOp.rest_savings_pct}%</span>
                )}
                {preflightIssues.length === 0 ? (
                  <span className="text-emerald-400 flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3" /> Safe
                  </span>
                ) : preflightFixable.length > 0 ? (
                  <button
                    onClick={applyAutoFixAll}
                    className="text-amber-300 hover:text-amber-200 font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <Wand2 className="w-3 h-3" /> Fix {preflightFixable.length} issue{preflightFixable.length > 1 ? 's' : ''}
                  </button>
                ) : (
                  <button
                    onClick={() => setTab('simulate')}
                    className={`font-semibold flex items-center gap-1 cursor-pointer ${
                      preflightHasFail ? 'text-red-400 hover:text-red-300' : 'text-amber-300 hover:text-amber-200'
                    }`}
                  >
                    <AlertTriangle className="w-3 h-3" />{' '}
                    {preflightHasFail
                      ? `${preflightIssues.length} issue${preflightIssues.length > 1 ? 's' : ''}`
                      : `${preflightIssues.length} note${preflightIssues.length > 1 ? 's' : ''}`}
                  </button>
                )}
              </div>
            </div>

            {nextTabMap[tab] && (
              <button
                onClick={() => setTab(nextTabMap[tab]!.id)}
                className="w-full py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer shadow-sm shadow-amber-500/20"
              >
                {nextTabMap[tab]!.label}
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </aside>

        {/* CENTER 3D VIEWPORT */}
        <main className="flex-1 relative min-w-0 bg-slate-950">
          <Viewport3D
            stock={stock}
            material={material}
            machine={machine}
            clamps={clamps}
            targetRelief={targetRelief}
            normalSourceRelief={normalSourceRelief}
            simulatedSurface={(() => {
              const freshPreview = gcodePreview && !gcodePreview.stale ? gcodePreview : null;
              if (tab === 'relief') return null;
              if (tab === 'cam') return freshPreview?.surface ?? camResult?.finalSurface ?? null;
              if (tab === 'simulate' && previewMode === 'replay') {
                return freshPreview?.surface ?? camResult?.finalSurface ?? null;
              }
              if (previewStage === 'design') return null;
              if (previewStage === 'rough') {
                return freshPreview?.roughSurface ?? camResult?.roughSurface ?? camResult?.finalSurface ?? null;
              }
              return freshPreview?.surface ?? camResult?.finalSurface ?? null;
            })()}
            toolpaths={toolpaths}
            showToolpaths={
              !camDirty &&
              (tab === 'cam' ||
                tab === 'machine' ||
                (tab === 'simulate' && previewMode === 'replay' && showPreviewToolpaths))
            }
            showClamps={showClamps}
            showCutter={tab === 'machine' || (tab === 'simulate' && previewMode === 'replay')}
            showRulers={showRulers}
            unit={unit}
            boardMarginMm={debouncedMods.board_margin_mm}
            svgOverlay={viewportSvgOverlay}
            shaderMode={shaderMode}
            simProgress={tab === 'simulate' && previewMode === 'replay' ? simProgress : 1}
            activeTool={svgDoc && svgCarve.enabled && !enableFinishing ? svgTool : enableFinishing ? finishTool : roughTool}
            liveHeadPos={viewportHeadPos}
            cameraPreset={cameraPreset}
            lightAngleDeg={lightAngleDeg}
            woodFinish={woodFinish}
          />

          {/* UNIFIED TOP VIEWPORT OVERLAY BAR (flex justify-between prevents HUD & Rulers/Camera from ever overlapping!) */}
          <div className="absolute top-3 inset-x-3 flex items-start justify-between gap-2 z-10 pointer-events-none">
            <div className="flex flex-col items-start gap-1.5 min-w-0 flex-1">
              <div className="px-2.5 py-1.5 rounded-lg bg-slate-900/85 backdrop-blur border border-slate-700/70 text-[11px] flex flex-wrap items-center gap-x-2 gap-y-0.5 shadow-lg pointer-events-none max-w-full">
                <span className="font-semibold text-white whitespace-nowrap">
                  {`${Number((stock.width_mm / unitDivisor).toFixed(unit === 'in' ? 2 : 1))}×${Number((stock.height_mm / unitDivisor).toFixed(unit === 'in' ? 2 : 1))}×${Number((stock.thickness_mm / unitDivisor).toFixed(unit === 'in' ? 2 : 1))} ${unit}`}
                </span>
                <span className="text-slate-600 shrink-0">|</span>
                <span className="text-amber-300 whitespace-nowrap">
                  {svgDoc && svgCarve.enabled && !enableFinishing
                    ? `SVG: ${fmtDim(svgCarve.cutDepthMm)}`
                    : `Depth: ${fmtDim(modifiers.z_height_mm)}`}
                </span>
                <span className="text-slate-600 hidden 2xl:inline shrink-0">|</span>
                <span className="text-slate-300 hidden 2xl:inline truncate">{material.name.split('(')[0].trim()}</span>
                {tab !== 'relief' && (
                  <>
                    <span className="text-slate-600 shrink-0">|</span>
                    <span
                      className={`whitespace-nowrap font-medium truncate ${
                        tab === 'simulate' && previewMode === 'replay'
                          ? 'text-amber-300'
                          : tab === 'cam'
                            ? camComputing
                              ? 'text-amber-300'
                              : gcodePreview && !gcodePreview.stale
                                ? 'text-emerald-300'
                                : 'text-cyan-300'
                            : previewStage === 'design'
                              ? 'text-slate-300'
                              : gcodePreviewLoading
                                ? 'text-amber-300'
                                : gcodePreview && !gcodePreview.stale
                                  ? 'text-emerald-300'
                                  : 'text-slate-400'
                      }`}
                    >
                      {tab === 'simulate' && previewMode === 'replay'
                        ? `Cut Replay (${Math.round(simProgress * 100)}%)`
                        : tab === 'cam'
                          ? camComputing
                            ? 'Updating Paths…'
                            : gcodePreview && !gcodePreview.stale
                              ? `Pure G-Code (${gcodePreview.surface.width}px)`
                              : 'Live Toolpath'
                          : previewStage === 'design'
                            ? 'Raw Design'
                            : previewStage === 'rough'
                              ? 'After Roughing'
                              : gcodePreviewLoading
                                ? 'Simulating G-Code…'
                                : gcodePreview && !gcodePreview.stale
                                  ? `Pure G-Code (${gcodePreview.surface.width}px)`
                                  : 'Browser Draft'}
                    </span>
                  </>
                )}
              </div>

              {preflightIssues.length > 0 && (() => {
                const topIssue = preflightIssues[0];
                const isFail = topIssue.severity === 'fail';
                const isNote = topIssue.code.startsWith('SVG_GEOMETRY_');
                const noteKey = `${topIssue.code}:${topIssue.detail}`;
                if (!isFail && dismissedHudNote === noteKey) return null;
                return (
                  <div
                    title={topIssue.detail}
                    className={`pointer-events-auto px-2.5 py-1.5 rounded-lg border text-[11px] font-medium flex items-center gap-2 shadow-xl max-w-full ${
                      isFail
                        ? 'bg-red-950/95 border-red-500/70 text-red-100'
                        : 'bg-amber-950/90 border-amber-500/50 text-amber-100'
                    }`}
                  >
                    <AlertTriangle className={`w-3.5 h-3.5 shrink-0 ${isFail ? 'text-red-400' : 'text-amber-400'}`} />
                    <span className="truncate">
                      {isNote ? `SVG note: ${topIssue.detail}` : topIssue.title}
                    </span>
                    {preflightFixable.length > 0 ? (
                      <button
                        onClick={applyAutoFixAll}
                        className="shrink-0 px-2 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[10px] flex items-center gap-1 cursor-pointer"
                      >
                        <Wand2 className="w-3 h-3" /> Auto-Fix
                      </button>
                    ) : (
                      <button
                        onClick={() => setTab('simulate')}
                        className="shrink-0 px-2 py-0.5 rounded bg-slate-800/90 hover:bg-slate-700 border border-slate-600/80 text-slate-200 font-semibold text-[10px] cursor-pointer"
                      >
                        Details
                      </button>
                    )}
                    {!isFail && (
                      <button
                        type="button"
                        onClick={() => setDismissedHudNote(noteKey)}
                        title="Dismiss note (still viewable in Step 3 Pre-Flight)"
                        aria-label="Dismiss note"
                        className="shrink-0 p-0.5 rounded text-amber-200/70 hover:text-white hover:bg-amber-500/20 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* TOP-RIGHT CAMERA PRESET & RULERS PILLS */}
            <div className="shrink-0 pointer-events-auto flex items-center gap-1 bg-slate-900/85 backdrop-blur p-1 rounded-lg border border-slate-700/70 shadow-lg">
              <button
                onClick={() => setShowRulers((r) => !r)}
                className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium cursor-pointer ${
                  showRulers
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-slate-400 hover:text-white hover:bg-slate-800'
                }`}
                title="Toggle 3D Board Edge Rulers"
              >
                <Ruler className="w-3 h-3" />
                Rulers
              </button>
              <span className="w-px h-4 bg-slate-700 mx-0.5" />
              {(
                [
                  ['iso', '3D Iso'],
                  ['top', 'Top'],
                  ['front', 'Front'],
                  ['side', 'Side'],
                ] as Array<[CameraPreset, string]>
              ).map(([preset, label]) => (
                <button
                  key={preset}
                  onClick={() => setCameraPreset((p) => ({ preset, nonce: p.nonce + 1 }))}
                  className="px-2.5 py-1 rounded text-[11px] font-medium text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* BOTTOM-LEFT QUICK SHADER SWITCHER */}
          <div className="absolute bottom-3 left-3 flex items-center gap-1 bg-slate-900/85 backdrop-blur p-1 rounded-lg border border-slate-700/70 shadow-lg">
            {(
              [
                ['material', 'Material'],
                ['clay', 'Sculpt Clay'],
                ['heatmap', 'Heatmap'],
                ['rest_diff', 'Accuracy'],
                ['scallop', 'Sanding'],
              ] as Array<[ShaderMode, string]>
            ).map(([mode, label]) => (
              <button
                key={mode}
                onClick={() => setShaderMode(mode)}
                className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                  shaderMode === mode
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* BOTTOM-RIGHT COLOR LEGEND (hidden on narrow screens so it never collides with Shader bar!) */}
          {tab !== 'relief' && (
            <div className="hidden lg:flex absolute bottom-3 right-3 px-3 py-1.5 rounded-lg bg-slate-900/85 backdrop-blur border border-slate-700/70 text-[10px] text-slate-300 items-center gap-3 pointer-events-none">
              <span className="flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-amber-400 inline-block" /> Rapid
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-blue-400 inline-block" /> Roughing
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-cyan-400 inline-block" /> Detail Pass
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-red-400 inline-block" /> Plunge
              </span>
            </div>
          )}
        </main>
      </div>

      {/* FLOATING NON-BLOCKING TOAST (bottom-center above shader bar: never overlaps top viewport toolbar!) */}
      {toastMsg && (
        <div className="fixed bottom-14 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-slate-900/95 backdrop-blur border border-emerald-500/50 text-emerald-200 text-xs font-medium shadow-2xl flex items-center gap-3 max-w-md pointer-events-auto">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="truncate">{toastMsg}</span>
          <button
            onClick={() => setToastMsg(null)}
            className="text-slate-400 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* DEDICATED SIGN & VECTOR TEXT STUDIO MODAL */}
      {showSignStudio && (
        <SignStudioModal
          onApply={(name, svgText, mode) => loadSvgDirect(name, svgText, mode, 'auto')}
          onClose={() => setShowSignStudio(false)}
        />
      )}

      {/* CUSTOM TOOL CRIB MODAL */}
      {showToolCrib && (
        <ToolCribModal
          tools={allTools}
          defaultToolIds={defaultToolIds}
          unit={unit}
          onAddTool={(tool) => {
            setCustomTools((prev) => [...prev, tool]);
            setFinishToolId(tool.id);
            flashToast(`Added "${tool.name}" (T${tool.tool_number}) to your Tool Crib & selected it!`);
          }}
          onDeleteTool={(id) => {
            setCustomTools((prev) => prev.filter((t) => t.id !== id));
            if (finishToolId === id) setFinishToolId(DEFAULT_TOOLS[3].id);
            if (roughToolId === id) setRoughToolId(DEFAULT_TOOLS[0].id);
          }}
          onClose={() => setShowToolCrib(false)}
        />
      )}

      {askReq && <AskDialog req={askReq} onDone={() => setAskReq(null)} />}

      {/* GUIDED BIT CHANGE between per-bit files (non-blocking so jog / probe / zero stay usable) */}
      {bitChange && (
        <div role="region" aria-label="Bit change" className="fixed bottom-4 right-4 z-50 w-96 rounded-2xl bg-slate-900 border border-amber-500/60 p-5 shadow-2xl space-y-3">
          <h2 className="text-sm font-bold text-amber-300">
            Bit {bitChange.next} of {bitChange.total} done — change the bit
          </h2>
          <ol className="text-xs text-slate-300 space-y-1.5 list-decimal list-inside leading-relaxed">
            <li>Spindle stopped? Then fit <strong className="text-white">{bitChange.stage.toolLabel}</strong>.</li>
            <li>
              Re-zero <strong>Z only</strong> on the stock top (Z probe or paper touch-off). Don&apos;t touch the X/Y zero.
            </li>
            <li>Press Continue: the next file is checked, then started.</li>
          </ol>
          <div className="text-[11px] text-slate-500">Next: {bitChange.stage.ops}</div>
          <div className="flex gap-2 justify-end">
            <button onClick={cancelRemainingBits} className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">
              Cancel remaining
            </button>
            <button
              onClick={continueAfterBitChange}
              disabled={exportingFullRes || machineStatus.state !== 'Idle'}
              className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Continue with bit {bitChange.next + 1}
            </button>
          </div>
        </div>
      )}

      {/* FIRST-TIME CNC NOOB QUICK-START MODAL */}
      {showGuide && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="max-w-lg w-full rounded-2xl bg-slate-900 border border-slate-700 p-6 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-amber-400" />
                First Time Using a CNC? 4 Easy Steps
              </h2>
              <button onClick={() => setShowGuide(false)} className="text-slate-400 hover:text-white cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <ol className="space-y-3 text-xs text-slate-300 leading-relaxed">
              <li className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                <span className="font-bold text-amber-300">1. Relief & Board:</span> Drop your grayscale depth map (or SolidCraft STL). Measure your physical wood board and enter its Width, Height, and Thickness (toggle <code className="text-cyan-300">mm / in</code> at the top). Keep <strong>Ratio Locked</strong> on so your picture never stretches!
              </li>
              <li className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                <span className="font-bold text-amber-300">2. Bits & Paths:</span> Pick your CNC machine type. Leave Pass 1 (1/4&quot; Flat bit to clear bulk wood) and Pass 2 (Tapered Ball Nose for fine detail) checked — CarveForge picks safe router speeds automatically.
              </li>
              <li className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                <span className="font-bold text-amber-300">3. 3D Preview & Safety Check:</span> Hit <strong>Play Simulation</strong> to watch your virtual carving. If you ever see a red or yellow warning (like carving too deep or hitting a clamp), just click <strong>Auto-Fix</strong> and CarveForge fixes it for you!
              </li>
              <li className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                <span className="font-bold text-amber-300">4. Export & Run:</span> Clamp your board down outside the carving area, touch your bit to the <strong>Front-Left Top corner</strong>, hit <strong>Zero All</strong> (or Z Touch Probe), and click <strong>Download G-Code</strong> or <strong>Start Carving</strong>!
              </li>
            </ol>

            <button
              onClick={() => setShowGuide(false)}
              className="w-full py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer"
            >
              Got It — Let&apos;s Carve!
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
