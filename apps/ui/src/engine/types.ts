export type OriginMode = 'top_front_left' | 'top_center' | 'spoilboard_bottom_left';

export type PostDialect =
  | 'grbl'
  | 'linux_cnc'
  | 'mach34'
  | 'masso'
  | 'centroid_acorn'
  | 'haas_fanuc';

export type RigidityTier = 'desktop_light' | 'hobby_belt' | 'prosumer_screw' | 'industrial_vmc';

export type ToolKind =
  | { kind: 'flat_endmill' }
  | { kind: 'ball_nose' }
  | { kind: 'tapered_ball_nose'; tip_radius_mm: number; side_angle_deg: number }
  | { kind: 'bull_nose'; corner_radius_mm: number }
  | { kind: 'v_bit'; included_angle_deg: number };

export interface Tool {
  id: string;
  tool_number: number;
  name: string;
  kind: ToolKind;
  diameter_mm: number;
  flute_length_mm: number;
  stickout_mm: number;
  flutes: number;
  carbide: boolean;
}

export interface WoodShaderProfile {
  /** Early-wood base hex colour */
  a: string;
  /** Late-wood growth-ring hex colour */
  b: string;
  /** Vessel / pore hex colour */
  p: string;
  /** Growth-ring spacing in mm */
  ring: number;
  /** 1 = ring-porous (e.g. Oak), 0 = diffuse-porous (Walnut, Maple, Cherry) */
  porous: 0 | 1;
  /** Figure / chatoyance variation strength */
  fig: number;
  /** Pore visibility & micro-bump strength */
  pore: number;
  satinCoat?: number;
  satinGloss?: number;
  satinSheen?: number;
}

export interface MaterialPreset {
  id: string;
  name: string;
  category: 'Wood' | 'Plastic' | 'Metal' | 'Foam';
  color_hex: string;
  grain_hex: string;
  roughness: number;
  metalness: number;
  surface_speed_m_min: number;
  base_chipload_mm: number;
  specific_energy_n_mm2: number;
  max_doc_ratio: number;
  /** Optional 3D volumetric log-grain shader profile (ported from Relief Forge Lab) */
  woodShader?: WoodShaderProfile;
}

export interface MachineProfile {
  id: string;
  name: string;
  controller: PostDialect;
  travel_x_mm: number;
  travel_y_mm: number;
  travel_z_mm: number;
  max_feed_mm_min: number;
  max_spindle_rpm: number;
  min_spindle_rpm: number;
  spindle_power_watts: number;
  rigidity: RigidityTier;
}

export interface Stock {
  width_mm: number;
  height_mm: number;
  thickness_mm: number;
  origin: OriginMode;
  safe_z_mm: number;
  material_id: string;
}

export interface ClampZone {
  id: string;
  name: string;
  x_min_mm: number;
  y_min_mm: number;
  x_max_mm: number;
  y_max_mm: number;
  height_above_stock_mm: number;
}

export type BlendMode = 'merge_high' | 'merge_low' | 'add' | 'subtract' | 'multiply';

export interface Heightfield {
  width: number;
  height: number;
  size_x_mm: number;
  size_y_mm: number;
  data: Float32Array;
  bitDepth?: number;
}

export type SvgPuffProfile = 'dome' | 'bevel' | 'flat' | 'v_groove';
export type SvgCutMode = 'v_carve' | 'pocket' | 'profile_on' | 'profile_outside' | 'profile_inside';
export type SvgIslandMode = 'auto' | 'evenodd' | 'color_dark' | 'inverted';

export interface SvgPolyline {
  points: Array<[number, number]>; // Normalized [0..1, 0..1] in CNC coords (y=0 bottom, y=1 top)
  closed: boolean;
}

export interface SvgVectorDocument {
  id: string;
  name: string;
  svgText: string;
  naturalWidth: number;
  naturalHeight: number;
  polylines: SvgPolyline[];
  /** Interior binary mask (1 = carved region, 0 = untouched wood island) */
  mask: Uint8Array;
  /** Exact Euclidean distance (in pixels) to nearest boundary */
  edt: Float32Array;
  maskWidth: number;
  maskHeight: number;
  islandMode: SvgIslandMode;
  detectedRule: string;
}

export interface SvgCarveConfig {
  enabled: boolean;
  mode: SvgCutMode;
  toolId: string;
  cutDepthMm: number;
  /** Keep SVG inside board margin (mm) */
  marginMm: number;
  tabsEnabled: boolean;
}

export interface ReliefLayer {
  id: string;
  name: string;
  sourceLabel: string;
  visible: boolean;
  blendMode: BlendMode;
  weight: number; // 0..1.5
  invert: boolean;
  flipX?: boolean;
  flipY?: boolean;
  bitDepth: number;
  raw: Float32Array;
  width: number;
  height: number;
  naturalWidth?: number;
  naturalHeight?: number;
  /** Present when this layer originated from an SVG so puff profile can be switched non-destructively! */
  svgEdt?: Float32Array;
  svgMask?: Uint8Array;
  svgPuffProfile?: SvgPuffProfile;
}

export interface ReliefModifiers {
  z_height_mm: number;
  z_offset_mm: number;
  black_clip: number;
  white_clip: number;
  smooth_iterations: number;
  edge_fade_pct: number;
  dome_dish_mm: number;
  /** Untouched raised wood border around the relief (e.g. 20mm for a framed plaque) */
  board_margin_mm: number;
  /** Scales the artwork cleanly inside the board (40..100%, default 100) without mutating board size */
  design_scale_pct?: number;
  /** Keeps the artwork's natural aspect ratio inside any rectangular board (default true) */
  preserve_aspect?: boolean;
  /**
   * How non-design wood outside a scaled or letterboxed relief is treated:
   * - 'flush_top' (default): untouched flat board top at Z = 0 (flush with the design's highest point)
   * - 'match_art': mills surrounding wood down to match the artwork's own border height
   */
  outside_mode?: 'flush_top' | 'match_art';
}

/**
 * Fits an SVG's natural aspect ratio centered inside the stock minus margin so dropping a sign
 * onto a real rectangular board never stretches the letters or mutates the user's board dimensions.
 */
export function computeSvgBoardRect(
  doc: Pick<SvgVectorDocument, 'naturalWidth' | 'naturalHeight'>,
  stockW: number,
  stockH: number,
  marginMm: number,
): { ox: number; oy: number; iw: number; ih: number } {
  const m = Math.max(0, Math.min(marginMm, Math.min(stockW, stockH) * 0.35));
  const availW = Math.max(10, stockW - m * 2);
  const availH = Math.max(10, stockH - m * 2);
  const ratio =
    doc.naturalWidth > 0 && doc.naturalHeight > 0
      ? doc.naturalWidth / doc.naturalHeight
      : availW / availH;
  let iw = availW;
  let ih = availH;
  if (availW / availH > ratio) {
    ih = availH;
    iw = Math.max(10, ih * ratio);
  } else {
    iw = availW;
    ih = Math.max(10, iw / ratio);
  }
  return {
    ox: m + (availW - iw) * 0.5,
    oy: m + (availH - ih) * 0.5,
    iw,
    ih,
  };
}

export interface FeedRecommendation {
  rpm: number;
  feed_mm_min: number;
  plunge_mm_min: number;
  stepdown_mm: number;
  stepover_pct: number;
  chipload_mm: number;
  estimated_deflection_mm: number;
  spindle_load_pct: number;
  warnings: string[];
}

export type MoveKind = 'rapid' | 'plunge' | 'cut' | 'retract';

export interface ToolpathMove {
  kind: MoveKind;
  x: number;
  y: number;
  z: number;
  feed_mm_min: number;
}

export interface Toolpath {
  id: string;
  name: string;
  operation:
    | '3d_roughing'
    | '3d_finishing'
    | '3d_rest_finishing'
    | '2d_profile'
    | '2d_pocket'
    | '2d_vcarve';
  tool: Tool;
  rpm: number;
  moves: ToolpathMove[];
  estimated_seconds: number;
  cutting_distance_mm: number;
  rapid_distance_mm: number;
  rest_savings_pct: number;
  bounds_min: [number, number, number];
  bounds_max: [number, number, number];
}

export type AutoFixAction =
  | 'fit_machine_bounds'
  | 'clear_clamps'
  | 'fix_flute_depth'
  | 'fix_stock_thickness'
  | 'fix_vcarve_bit';

export interface SafetyCheckItem {
  code: string;
  severity: 'pass' | 'warn' | 'fail';
  title: string;
  detail: string;
  fixAction?: AutoFixAction;
  fixLabel?: string;
}

export interface MachineStatus {
  connected: boolean;
  port: string;
  mode: 'virtual' | 'serial' | 'browser_sim';
  state: 'Idle' | 'Run' | 'Hold' | 'Alarm' | 'Home';
  work_pos: [number, number, number];
  machine_pos: [number, number, number];
  wcs_offset: [number, number, number];
  feed_override_pct: number;
  spindle_override_pct: number;
  spindle_rpm: number;
  line_current: number;
  line_total: number;
  last_message: string;
}

export type ShaderMode = 'material' | 'clay' | 'heatmap' | 'rest_diff' | 'scallop';

export const DEFAULT_TOOLS: Tool[] = [
  {
    id: 'flat-6.35',
    tool_number: 1,
    name: '1/4" (6.35mm) Flat Endmill — 2F Upcut',
    kind: { kind: 'flat_endmill' },
    diameter_mm: 6.35,
    flute_length_mm: 22,
    stickout_mm: 28,
    flutes: 2,
    carbide: true,
  },
  {
    id: 'flat-3.175',
    tool_number: 2,
    name: '1/8" (3.175mm) Flat Endmill — 2F',
    kind: { kind: 'flat_endmill' },
    diameter_mm: 3.175,
    flute_length_mm: 14,
    stickout_mm: 20,
    flutes: 2,
    carbide: true,
  },
  {
    id: 'ball-6.35',
    tool_number: 3,
    name: '1/4" (6.35mm) Ball Nose — 2F',
    kind: { kind: 'ball_nose' },
    diameter_mm: 6.35,
    flute_length_mm: 22,
    stickout_mm: 28,
    flutes: 2,
    carbide: true,
  },
  {
    id: 'tbn-r0.5',
    tool_number: 4,
    name: 'R0.5mm Tapered Ball Nose (5.2°) — Relief Master',
    kind: { kind: 'tapered_ball_nose', tip_radius_mm: 0.5, side_angle_deg: 5.2 },
    diameter_mm: 6.35,
    flute_length_mm: 30,
    stickout_mm: 34,
    flutes: 2,
    carbide: true,
  },
  {
    id: 'tbn-r0.25',
    tool_number: 5,
    name: 'R0.25mm Micro Tapered Ball Nose (6.2°) — Fine',
    kind: { kind: 'tapered_ball_nose', tip_radius_mm: 0.25, side_angle_deg: 6.2 },
    diameter_mm: 3.175,
    flute_length_mm: 15,
    stickout_mm: 22,
    flutes: 2,
    carbide: true,
  },
  {
    id: 'vbit-60',
    tool_number: 6,
    name: '60° V-Bit (12.7mm) — V-Carve & Detail',
    kind: { kind: 'v_bit', included_angle_deg: 60 },
    diameter_mm: 12.7,
    flute_length_mm: 11,
    stickout_mm: 20,
    flutes: 2,
    carbide: true,
  },
];

export const DEFAULT_MATERIALS: MaterialPreset[] = [
  {
    id: 'walnut',
    name: 'Black Walnut (Hardwood)',
    category: 'Wood',
    color_hex: '#6f4a2e',
    grain_hex: '#3e2411',
    roughness: 0.62,
    metalness: 0.0,
    surface_speed_m_min: 320,
    base_chipload_mm: 0.08,
    specific_energy_n_mm2: 55,
    max_doc_ratio: 0.5,
    woodShader: {
      a: '#6f4a2e',
      b: '#462914',
      p: '#24120a',
      ring: 3.0,
      porous: 0,
      fig: 1.0,
      pore: 0.45,
      satinCoat: 0.42,
      satinGloss: 0.72,
      satinSheen: 0.12,
    },
  },
  {
    id: 'maple',
    name: 'Hard Maple (Hardwood)',
    category: 'Wood',
    color_hex: '#e8d2aa',
    grain_hex: '#c49d6a',
    roughness: 0.65,
    metalness: 0.0,
    surface_speed_m_min: 300,
    base_chipload_mm: 0.075,
    specific_energy_n_mm2: 65,
    max_doc_ratio: 0.45,
    woodShader: {
      a: '#e8d2aa',
      b: '#d2ad7c',
      p: '#b08758',
      ring: 2.2,
      porous: 0,
      fig: 0.6,
      pore: 0.25,
      satinCoat: 0.35,
      satinGloss: 0.68,
      satinSheen: 0.1,
    },
  },
  {
    id: 'cherry',
    name: 'American Cherry',
    category: 'Wood',
    color_hex: '#a8603a',
    grain_hex: '#692d19',
    roughness: 0.6,
    metalness: 0.0,
    surface_speed_m_min: 340,
    base_chipload_mm: 0.085,
    specific_energy_n_mm2: 50,
    max_doc_ratio: 0.55,
    woodShader: {
      a: '#a8603a',
      b: '#7c3b1f',
      p: '#4a2210',
      ring: 2.5,
      porous: 0,
      fig: 0.9,
      pore: 0.35,
      satinCoat: 0.35,
      satinGloss: 0.72,
      satinSheen: 0.1,
    },
  },
  {
    id: 'oak',
    name: 'Red Oak (Hardwood)',
    category: 'Wood',
    color_hex: '#d6b083',
    grain_hex: '#8a5d32',
    roughness: 0.72,
    metalness: 0.0,
    surface_speed_m_min: 290,
    base_chipload_mm: 0.075,
    specific_energy_n_mm2: 68,
    max_doc_ratio: 0.45,
    woodShader: {
      a: '#d6b083',
      b: '#9a6a3a',
      p: '#6a4524',
      ring: 3.4,
      porous: 1,
      fig: 0.85,
      pore: 0.78,
      satinCoat: 0.4,
      satinGloss: 0.68,
      satinSheen: 0.12,
    },
  },
  {
    id: 'sapele',
    name: 'Sapele Mahogany',
    category: 'Wood',
    color_hex: '#8c452b',
    grain_hex: '#522112',
    roughness: 0.58,
    metalness: 0.0,
    surface_speed_m_min: 310,
    base_chipload_mm: 0.08,
    specific_energy_n_mm2: 58,
    max_doc_ratio: 0.5,
    woodShader: {
      a: '#8c452b',
      b: '#5c2615',
      p: '#3a160a',
      ring: 1.6,
      porous: 0,
      fig: 1.3,
      pore: 0.4,
      satinCoat: 0.38,
      satinGloss: 0.72,
      satinSheen: 0.12,
    },
  },
  {
    id: 'pine',
    name: 'Eastern White Pine (Softwood)',
    category: 'Wood',
    color_hex: '#efd9a8',
    grain_hex: '#c98c44',
    roughness: 0.72,
    metalness: 0.0,
    surface_speed_m_min: 420,
    base_chipload_mm: 0.11,
    specific_energy_n_mm2: 28,
    max_doc_ratio: 0.75,
    woodShader: {
      a: '#efd9a8',
      b: '#c98c44',
      p: '#a36b2c',
      ring: 4.6,
      porous: 0,
      fig: 0.55,
      pore: 0.14,
      satinCoat: 0.32,
      satinGloss: 0.66,
      satinSheen: 0.08,
    },
  },
  {
    id: 'cedar',
    name: 'Western Red Cedar (Softwood)',
    category: 'Wood',
    color_hex: '#c67b54',
    grain_hex: '#854328',
    roughness: 0.74,
    metalness: 0.0,
    surface_speed_m_min: 400,
    base_chipload_mm: 0.1,
    specific_energy_n_mm2: 26,
    max_doc_ratio: 0.75,
    woodShader: {
      a: '#c67b54',
      b: '#854328',
      p: '#562916',
      ring: 3.8,
      porous: 0,
      fig: 0.75,
      pore: 0.22,
      satinCoat: 0.3,
      satinGloss: 0.64,
      satinSheen: 0.08,
    },
  },
  {
    id: 'basswood',
    name: 'Basswood / Lime (Carving)',
    category: 'Wood',
    color_hex: '#f0e2c4',
    grain_hex: '#dcc39a',
    roughness: 0.76,
    metalness: 0.0,
    surface_speed_m_min: 380,
    base_chipload_mm: 0.095,
    specific_energy_n_mm2: 32,
    max_doc_ratio: 0.65,
    woodShader: {
      a: '#f0e2c4',
      b: '#dcc39a',
      p: '#bfa379',
      ring: 2.0,
      porous: 0,
      fig: 0.35,
      pore: 0.12,
      satinCoat: 0.28,
      satinGloss: 0.62,
      satinSheen: 0.06,
    },
  },
  {
    id: 'ash',
    name: 'White Ash (Hardwood)',
    category: 'Wood',
    color_hex: '#e3cfa8',
    grain_hex: '#a58558',
    roughness: 0.7,
    metalness: 0.0,
    surface_speed_m_min: 295,
    base_chipload_mm: 0.075,
    specific_energy_n_mm2: 66,
    max_doc_ratio: 0.45,
    woodShader: {
      a: '#e3cfa8',
      b: '#a58558',
      p: '#765934',
      ring: 3.6,
      porous: 1,
      fig: 0.85,
      pore: 0.72,
      satinCoat: 0.38,
      satinGloss: 0.68,
      satinSheen: 0.1,
    },
  },
  {
    id: 'teak',
    name: 'Burmese Teak (Hardwood)',
    category: 'Wood',
    color_hex: '#a7743f',
    grain_hex: '#633d1b',
    roughness: 0.54,
    metalness: 0.0,
    surface_speed_m_min: 280,
    base_chipload_mm: 0.07,
    specific_energy_n_mm2: 64,
    max_doc_ratio: 0.45,
    woodShader: {
      a: '#a7743f',
      b: '#633d1b',
      p: '#3b220d',
      ring: 2.8,
      porous: 1,
      fig: 0.95,
      pore: 0.52,
      satinCoat: 0.45,
      satinGloss: 0.74,
      satinSheen: 0.14,
    },
  },
  {
    id: 'purpleheart',
    name: 'Purpleheart (Exotic)',
    category: 'Wood',
    color_hex: '#7a3a5c',
    grain_hex: '#4b1d38',
    roughness: 0.56,
    metalness: 0.0,
    surface_speed_m_min: 250,
    base_chipload_mm: 0.06,
    specific_energy_n_mm2: 82,
    max_doc_ratio: 0.35,
    woodShader: {
      a: '#7a3a5c',
      b: '#4b1d38',
      p: '#2c0e21',
      ring: 2.3,
      porous: 0,
      fig: 0.85,
      pore: 0.38,
      satinCoat: 0.44,
      satinGloss: 0.74,
      satinSheen: 0.12,
    },
  },
  {
    id: 'ebony',
    name: 'Ebony (Exotic Hardwood)',
    category: 'Wood',
    color_hex: '#3a3029',
    grain_hex: '#181210',
    roughness: 0.48,
    metalness: 0.0,
    surface_speed_m_min: 240,
    base_chipload_mm: 0.055,
    specific_energy_n_mm2: 85,
    max_doc_ratio: 0.35,
    woodShader: {
      a: '#3a3029',
      b: '#181210',
      p: '#0a0807',
      ring: 1.4,
      porous: 0,
      fig: 0.7,
      pore: 0.3,
      satinCoat: 0.5,
      satinGloss: 0.78,
      satinSheen: 0.12,
    },
  },
  {
    id: 'birch-ply',
    name: 'Baltic Birch Plywood',
    category: 'Wood',
    color_hex: '#dfc79d',
    grain_hex: '#b89968',
    roughness: 0.72,
    metalness: 0.0,
    surface_speed_m_min: 350,
    base_chipload_mm: 0.09,
    specific_energy_n_mm2: 45,
    max_doc_ratio: 0.6,
    woodShader: {
      a: '#dfc79d',
      b: '#c29f6e',
      p: '#9e7c50',
      ring: 2.8,
      porous: 0,
      fig: 0.5,
      pore: 0.2,
      satinCoat: 0.3,
      satinGloss: 0.65,
      satinSheen: 0.08,
    },
  },
  {
    id: 'mdf',
    name: 'MDF / Engineered Board',
    category: 'Wood',
    color_hex: '#b89872',
    grain_hex: '#9c7d59',
    roughness: 0.88,
    metalness: 0.0,
    surface_speed_m_min: 380,
    base_chipload_mm: 0.11,
    specific_energy_n_mm2: 35,
    max_doc_ratio: 0.75,
  },
  {
    id: 'acrylic',
    name: 'Cast Acrylic (PMMA)',
    category: 'Plastic',
    color_hex: '#57b8df',
    grain_hex: '#3c96ba',
    roughness: 0.18,
    metalness: 0.1,
    surface_speed_m_min: 220,
    base_chipload_mm: 0.06,
    specific_energy_n_mm2: 85,
    max_doc_ratio: 0.35,
  },
  {
    id: 'hdpe',
    name: 'HDPE / StarBoard',
    category: 'Plastic',
    color_hex: '#e2e4e8',
    grain_hex: '#c4c8cf',
    roughness: 0.42,
    metalness: 0.02,
    surface_speed_m_min: 280,
    base_chipload_mm: 0.09,
    specific_energy_n_mm2: 45,
    max_doc_ratio: 0.55,
  },
  {
    id: 'delrin',
    name: 'Delrin / Acetal (POM)',
    category: 'Plastic',
    color_hex: '#2b2d31',
    grain_hex: '#1c1e22',
    roughness: 0.3,
    metalness: 0.06,
    surface_speed_m_min: 250,
    base_chipload_mm: 0.07,
    specific_energy_n_mm2: 65,
    max_doc_ratio: 0.45,
  },
  {
    id: 'aluminum-6061',
    name: '6061-T6 Aluminum',
    category: 'Metal',
    color_hex: '#c3ccd4',
    grain_hex: '#9ba6b0',
    roughness: 0.28,
    metalness: 0.82,
    surface_speed_m_min: 180,
    base_chipload_mm: 0.035,
    specific_energy_n_mm2: 750,
    max_doc_ratio: 0.2,
  },
  {
    id: 'brass-360',
    name: '360 Free-Machining Brass',
    category: 'Metal',
    color_hex: '#dbb648',
    grain_hex: '#b08b25',
    roughness: 0.24,
    metalness: 0.88,
    surface_speed_m_min: 150,
    base_chipload_mm: 0.03,
    specific_energy_n_mm2: 900,
    max_doc_ratio: 0.18,
  },
  {
    id: 'hdu-foam',
    name: 'HDU Sign Foam (15 lb)',
    category: 'Foam',
    color_hex: '#d9c598',
    grain_hex: '#c4ae7d',
    roughness: 0.92,
    metalness: 0.0,
    surface_speed_m_min: 450,
    base_chipload_mm: 0.14,
    specific_energy_n_mm2: 15,
    max_doc_ratio: 1.0,
  },
  {
    id: 'machinable-wax',
    name: 'Machinable Carving Wax',
    category: 'Foam',
    color_hex: '#3b7ea1',
    grain_hex: '#2b617d',
    roughness: 0.38,
    metalness: 0.04,
    surface_speed_m_min: 320,
    base_chipload_mm: 0.1,
    specific_energy_n_mm2: 20,
    max_doc_ratio: 0.85,
  },
];

export const DEFAULT_MACHINES: MachineProfile[] = [
  {
    id: 'desktop-3018',
    name: 'Desktop 3018 / Compact Router (GRBL)',
    controller: 'grbl',
    travel_x_mm: 300,
    travel_y_mm: 180,
    travel_z_mm: 45,
    max_feed_mm_min: 1200,
    max_spindle_rpm: 12000,
    min_spindle_rpm: 3000,
    spindle_power_watts: 300,
    rigidity: 'desktop_light',
  },
  {
    id: 'hobby-belt-600',
    name: 'Hobby Belt Router (Shapeoko / X-Carve Class)',
    controller: 'grbl',
    travel_x_mm: 600,
    travel_y_mm: 600,
    travel_z_mm: 95,
    max_feed_mm_min: 4500,
    max_spindle_rpm: 24000,
    min_spindle_rpm: 10000,
    spindle_power_watts: 900,
    rigidity: 'hobby_belt',
  },
  {
    id: 'prosumer-screw-1200',
    name: 'Prosumer Ballscrew (LongMill / Onefinity / PrintNC)',
    controller: 'grbl',
    travel_x_mm: 1220,
    travel_y_mm: 1220,
    travel_z_mm: 150,
    max_feed_mm_min: 7500,
    max_spindle_rpm: 24000,
    min_spindle_rpm: 6000,
    spindle_power_watts: 2200,
    rigidity: 'prosumer_screw',
  },
  {
    id: 'pro-vmc',
    name: 'Industrial 3-Axis VMC (Haas / LinuxCNC / Centroid)',
    controller: 'haas_fanuc',
    travel_x_mm: 762,
    travel_y_mm: 406,
    travel_z_mm: 508,
    max_feed_mm_min: 15000,
    max_spindle_rpm: 12000,
    min_spindle_rpm: 500,
    spindle_power_watts: 15000,
    rigidity: 'industrial_vmc',
  },
];

export const POST_DIALECT_LABELS: Record<PostDialect, string> = {
  grbl: 'GRBL / grblHAL / FluidNC (.nc)',
  linux_cnc: 'LinuxCNC RS274NGC (.ngc)',
  mach34: 'Mach3 / Mach4 (.tap)',
  masso: 'MASSO G3 (.nc)',
  centroid_acorn: 'Centroid Acorn CNC12 (.nc)',
  haas_fanuc: 'Haas NGC / Fanuc Generic (.nc)',
};
