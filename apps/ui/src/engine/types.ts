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

export interface MaterialPreset {
  id: string;
  name: string;
  category: 'Wood' | 'Plastic' | 'Metal';
  color_hex: string;
  grain_hex: string;
  roughness: number;
  metalness: number;
  surface_speed_m_min: number;
  base_chipload_mm: number;
  specific_energy_n_mm2: number;
  max_doc_ratio: number;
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
    name: 'R0.5mm Tapered Ball Nose (5.2° — Relief Master)',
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
    name: 'R0.25mm Micro Tapered Ball Nose (6.2° — Fine)',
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
    color_hex: '#694327',
    grain_hex: '#3b2313',
    roughness: 0.72,
    metalness: 0.04,
    surface_speed_m_min: 320,
    base_chipload_mm: 0.08,
    specific_energy_n_mm2: 55,
    max_doc_ratio: 0.5,
  },
  {
    id: 'maple',
    name: 'Hard Maple (Hardwood)',
    category: 'Wood',
    color_hex: '#d9b98c',
    grain_hex: '#b38b59',
    roughness: 0.68,
    metalness: 0.04,
    surface_speed_m_min: 300,
    base_chipload_mm: 0.075,
    specific_energy_n_mm2: 65,
    max_doc_ratio: 0.45,
  },
  {
    id: 'cherry',
    name: 'American Cherry',
    category: 'Wood',
    color_hex: '#9e5034',
    grain_hex: '#692d19',
    roughness: 0.66,
    metalness: 0.05,
    surface_speed_m_min: 340,
    base_chipload_mm: 0.085,
    specific_energy_n_mm2: 50,
    max_doc_ratio: 0.55,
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
