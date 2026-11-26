import {
  POST_DIALECT_LABELS,
  type ClampZone,
  type FeedRecommendation,
  type Heightfield,
  type MachineProfile,
  type MaterialPreset,
  type PostDialect,
  type RigidityTier,
  type SafetyCheckItem,
  type Stock,
  type SvgCarveConfig,
  type SvgVectorDocument,
  type Tool,
  type Toolpath,
  type ToolpathMove,
} from './types';
import { resampleGrid } from './reliefEngine';

function rigidityFactor(tier: RigidityTier): number {
  switch (tier) {
    case 'desktop_light':
      return 0.35;
    case 'hobby_belt':
      return 0.6;
    case 'prosumer_screw':
      return 0.85;
    case 'industrial_vmc':
      return 1.0;
  }
}

export function effectiveTipDiameter(tool: Tool): number {
  if (tool.kind.kind === 'tapered_ball_nose') return tool.kind.tip_radius_mm * 2;
  if (tool.kind.kind === 'v_bit') return 0.4;
  return tool.diameter_mm;
}

export function toolProfileHeightAtRadius(tool: Tool, r: number): number | null {
  const maxR = tool.diameter_mm * 0.5;
  if (r < 0 || r > maxR + 1e-6) return null;
  const rc = Math.min(r, maxR);
  const k = tool.kind;
  if (k.kind === 'flat_endmill') return 0;
  if (k.kind === 'ball_nose') {
    return maxR - Math.sqrt(Math.max(0, maxR * maxR - rc * rc));
  }
  if (k.kind === 'tapered_ball_nose') {
    const tr = Math.max(0.05, Math.min(maxR, k.tip_radius_mm));
    const alpha = (k.side_angle_deg * Math.PI) / 180;
    const rTan = tr * Math.cos(alpha);
    if (rc <= rTan) {
      return tr - Math.sqrt(Math.max(0, tr * tr - rc * rc));
    }
    const hTan = tr * (1 - Math.sin(alpha));
    const slope = 1 / Math.max(1e-4, Math.tan(alpha));
    return Math.min(tool.flute_length_mm, hTan + (rc - rTan) * slope);
  }
  if (k.kind === 'bull_nose') {
    const cr = Math.max(0, Math.min(maxR, k.corner_radius_mm));
    const flatR = Math.max(0, maxR - cr);
    if (rc <= flatR) return 0;
    const dr = rc - flatR;
    return cr - Math.sqrt(Math.max(0, cr * cr - dr * dr));
  }
  const half = Math.max(0.05, ((k.included_angle_deg * 0.5) * Math.PI) / 180);
  return rc / Math.tan(half);
}

export function calculateFeedsAndSpeeds(
  tool: Tool,
  material: MaterialPreset,
  machine: MachineProfile,
  aggressiveness: number,
): FeedRecommendation {
  const aggr = Math.min(1, Math.max(0, aggressiveness));
  const aggrScale = 0.55 + aggr * 0.7;
  const rigidity = rigidityFactor(machine.rigidity);
  const carbideMult = tool.carbide ? 1.0 : 0.55;

  const effD = Math.max(0.5, tool.diameter_mm);
  const idealRpm = (material.surface_speed_m_min * 1000 * carbideMult) / (Math.PI * effD);
  const rpm = Math.round(
    Math.min(machine.max_spindle_rpm, Math.max(Math.max(1000, machine.min_spindle_rpm), idealRpm)),
  );

  const tipD = effectiveTipDiameter(tool);
  const dScale = Math.min(1.5, Math.max(0.28, tipD / 6.35));
  // Radial chip thinning allows 2.6x faster feedrates on tiny 10% stepover ball/tapered relief passes
  const chipThinningBoost =
    tool.kind.kind === 'tapered_ball_nose' || tool.kind.kind === 'ball_nose' ? 2.6 : 1.0;
  const targetChipload = material.base_chipload_mm * dScale * rigidity * aggrScale * chipThinningBoost;

  const flutes = Math.max(1, tool.flutes);
  const feed = Math.min(machine.max_feed_mm_min, Math.max(120, rpm * flutes * targetChipload));
  const actualChipload = feed / (rpm * flutes);
  const plunge = Math.min(machine.max_feed_mm_min * 0.4, Math.max(60, feed * 0.35));

  const stepdown = Math.min(
    tool.flute_length_mm * 0.85,
    Math.max(0.3, tool.diameter_mm * material.max_doc_ratio * rigidity * aggrScale),
  );

  const stepoverPct =
    tool.kind.kind === 'tapered_ball_nose' || tool.kind.kind === 'ball_nose'
      ? Math.round(9 + aggr * 7)
      : tool.kind.kind === 'v_bit'
        ? Math.round(10 + aggr * 8)
        : Math.round(35 + aggr * 20);

  const woc = tool.diameter_mm * (stepoverPct / 100);
  const mrrMm3Sec = (stepdown * woc * feed) / 60;
  const powerWatts = (mrrMm3Sec * material.specific_energy_n_mm2) / 1000;
  const spindleLoadPct = Math.min(200, (powerWatts / Math.max(100, machine.spindle_power_watts)) * 100);

  const cuttingSpeedMps = Math.max(0.1, (Math.PI * effD * rpm) / 60000);
  const cuttingForceN = Math.min(500, Math.max(0.5, powerWatts / cuttingSpeedMps));
  const eMod = tool.carbide ? 600000 : 210000;
  const iMm4 = (Math.PI * effD ** 4) / 64;
  const lMm = Math.max(tool.flute_length_mm, tool.stickout_mm);
  const deflection = (cuttingForceN * lMm ** 3) / (3 * eMod * Math.max(1e-6, iMm4));

  const warnings: string[] = [];
  if (deflection > 0.05) {
    warnings.push(`High deflection (${deflection.toFixed(3)} mm) — shorten stickout or lower aggressiveness.`);
  }
  if (spindleLoadPct > 80) {
    warnings.push(`High spindle load (${Math.round(spindleLoadPct)}%) — reduce stepdown or feedrate.`);
  }
  if (actualChipload < 0.008) {
    warnings.push('Very low chipload — risk of rubbing/burning; reduce RPM or raise feedrate.');
  }

  return {
    rpm,
    feed_mm_min: Math.round(feed),
    plunge_mm_min: Math.round(plunge),
    stepdown_mm: Math.round(stepdown * 100) / 100,
    stepover_pct: stepoverPct,
    chipload_mm: Math.round(actualChipload * 10000) / 10000,
    estimated_deflection_mm: Math.round(deflection * 10000) / 10000,
    spindle_load_pct: Math.round(spindleLoadPct * 10) / 10,
    warnings,
  };
}

function sampleHf(hf: Heightfield, xMm: number, yMm: number): number {
  const u = Math.min(1, Math.max(0, xMm / Math.max(1e-6, hf.size_x_mm))) * (hf.width - 1);
  const v = Math.min(1, Math.max(0, yMm / Math.max(1e-6, hf.size_y_mm))) * (hf.height - 1);
  const x0 = Math.min(hf.width - 1, Math.floor(u));
  const y0 = Math.min(hf.height - 1, Math.floor(v));
  const x1 = Math.min(hf.width - 1, x0 + 1);
  const y1 = Math.min(hf.height - 1, y0 + 1);
  const fx = u - x0;
  const fy = v - y0;
  const a = hf.data[y0 * hf.width + x0];
  const b = hf.data[y0 * hf.width + x1];
  const c = hf.data[y1 * hf.width + x0];
  const d = hf.data[y1 * hf.width + x1];
  const top = a + (b - a) * fx;
  const bot = c + (d - c) * fx;
  return top + (bot - top) * fy;
}

/** Conservative wall-safe heightfield sampling: max of the 4 enclosing cells so steep walls are never undercut between grid samples. */
function sampleHfConservative(hf: Heightfield, xMm: number, yMm: number): number {
  const u = Math.min(1, Math.max(0, xMm / Math.max(1e-6, hf.size_x_mm))) * (hf.width - 1);
  const v = Math.min(1, Math.max(0, yMm / Math.max(1e-6, hf.size_y_mm))) * (hf.height - 1);
  const x0 = Math.min(hf.width - 1, Math.floor(u));
  const y0 = Math.min(hf.height - 1, Math.floor(v));
  const x1 = Math.min(hf.width - 1, x0 + 1);
  const y1 = Math.min(hf.height - 1, y0 + 1);
  const a = hf.data[y0 * hf.width + x0];
  const b = hf.data[y0 * hf.width + x1];
  const c = hf.data[y1 * hf.width + x0];
  const d = hf.data[y1 * hf.width + x1];
  return Math.max(a, b, c, d);
}

function buildKernel(tool: Tool, dxMm: number, dyMm: number, conservative = false): Array<[number, number, number]> {
  const rMax = tool.diameter_mm * 0.5;
  // Never artificially cap cutter radius — large bits on small boards must keep their full physical geometry!
  // In conservative drop-cutter mode, account for the 1-cell grid quantization footprint so steep walls are never clipped!
  const rx = Math.ceil((rMax + (conservative ? dxMm : 0)) / Math.max(1e-4, dxMm));
  const ry = Math.ceil((rMax + (conservative ? dyMm : 0)) / Math.max(1e-4, dyMm));
  const offsets: Array<[number, number, number]> = [];
  for (let oy = -ry; oy <= ry; oy++) {
    for (let ox = -rx; ox <= rx; ox++) {
      const dist = conservative
        ? Math.hypot(Math.max(0, Math.abs(ox) * dxMm - dxMm), Math.max(0, Math.abs(oy) * dyMm - dyMm))
        : Math.hypot(ox * dxMm, oy * dyMm);
      const kh = toolProfileHeightAtRadius(tool, dist);
      if (kh !== null) offsets.push([ox, oy, kh]);
    }
  }
  if (offsets.length === 0) offsets.push([0, 0, 0]);
  return offsets;
}

/** Collision-free Minkowski morphological dilation drop-cutter surface (conservative pixel-footprint kernel). */
export function computeDropCutterSurface(
  reliefZ: Heightfield,
  tool: Tool,
  allowanceMm: number,
): Heightfield {
  const { width: w, height: h, size_x_mm, size_y_mm, data } = reliefZ;
  const dx = size_x_mm / Math.max(1, w - 1);
  const dy = size_y_mm / Math.max(1, h - 1);
  const kernel = buildKernel(tool, dx, dy, true);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let maxZ = -Infinity;
      for (let k = 0; k < kernel.length; k++) {
        const [ox, oy, kh] = kernel[k];
        const sx = Math.min(w - 1, Math.max(0, x + ox));
        const sy = Math.min(h - 1, Math.max(0, y + oy));
        const cand = data[sy * w + sx] - kh;
        if (cand > maxZ) maxZ = cand;
      }
      out[y * w + x] = Math.min(0, maxZ + allowanceMm);
    }
  }

  return { width: w, height: h, size_x_mm, size_y_mm, data: out };
}

/** Swept surface left behind by machining `cl` with `tool` (morphological erosion). */
export function simulateSweptSurface(cl: Heightfield, tool: Tool): Heightfield {
  const { width: w, height: h, size_x_mm, size_y_mm, data } = cl;
  const dx = size_x_mm / Math.max(1, w - 1);
  const dy = size_y_mm / Math.max(1, h - 1);
  const kernel = buildKernel(tool, dx, dy);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let minZ = 0;
      for (let k = 0; k < kernel.length; k++) {
        const [ox, oy, kh] = kernel[k];
        const sx = Math.min(w - 1, Math.max(0, x - ox));
        const sy = Math.min(h - 1, Math.max(0, y - oy));
        const cand = data[sy * w + sx] + kh;
        if (cand < minZ) minZ = cand;
      }
      out[y * w + x] = minZ;
    }
  }

  return { width: w, height: h, size_x_mm, size_y_mm, data: out };
}

/** Sweeps the actual cutting moves of a toolpath with `tool` to compute the true physical stock surface left behind (used for honest Rest Machining). */
export function simulateToolpathSweptSurface(
  template: Heightfield,
  moves: ToolpathMove[],
  tool: Tool,
): Heightfield {
  const { width: w, height: h, size_x_mm, size_y_mm } = template;
  const dx = size_x_mm / Math.max(1, w - 1);
  const dy = size_y_mm / Math.max(1, h - 1);
  const kernel = buildKernel(tool, dx, dy);
  const out = new Float32Array(w * h); // starts at top of stock Z = 0
  const stepMm = Math.max(0.15, Math.min(dx, dy) * 0.75);

  const stamp = (x: number, y: number, z: number) => {
    if (z >= 0) return;
    const gx = Math.round((x / Math.max(1e-6, size_x_mm)) * (w - 1));
    const gy = Math.round((y / Math.max(1e-6, size_y_mm)) * (h - 1));
    for (let k = 0; k < kernel.length; k++) {
      const [ox, oy, kh] = kernel[k];
      const sx = gx + ox;
      const sy = gy + oy;
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const idx = sy * w + sx;
        const cand = z + kh;
        if (cand < out[idx]) out[idx] = cand;
      }
    }
  };

  for (let i = 1; i < moves.length; i++) {
    const a = moves[i - 1];
    const b = moves[i];
    if (b.kind !== 'cut' && b.kind !== 'plunge') continue;
    const dist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const steps = Math.max(1, Math.ceil(dist / stepMm));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      stamp(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t);
    }
  }

  return { width: w, height: h, size_x_mm, size_y_mm, data: out };
}

function pointSegmentDist3D(p: ToolpathMove, a: ToolpathMove, b: ToolpathMove): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const vz = b.z - a.z;
  const len2 = vx * vx + vy * vy + vz * vz;
  if (len2 <= 1e-12) return Math.hypot(p.x - a.x, p.y - a.y, p.z - a.z);
  const t = Math.min(1, Math.max(0, ((p.x - a.x) * vx + (p.y - a.y) * vy + (p.z - a.z) * vz) / len2));
  return Math.hypot(a.x + t * vx - p.x, a.y + t * vy - p.y, a.z + t * vz - p.z);
}

function rdpMark(pts: ToolpathMove[], start: number, end: number, tolMm: number, keep: Uint8Array) {
  if (end <= start + 1) return;
  let maxDist = -1;
  let splitIdx = start;
  const a = pts[start];
  const b = pts[end];
  for (let i = start + 1; i < end; i++) {
    const d = pointSegmentDist3D(pts[i], a, b);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist > tolMm) {
    keep[splitIdx] = 1;
    rdpMark(pts, start, splitIdx, tolMm, keep);
    rdpMark(pts, splitIdx, end, tolMm, keep);
  }
}

/** Exact recursive 3D Ramer-Douglas-Peucker simplification: guarantees EVERY dropped point stays strictly within `<= tolMm` (zero curve drift!). */
export function simplifyCollinearMoves(moves: ToolpathMove[], tolMm = 0.015): ToolpathMove[] {
  if (moves.length <= 2) return moves;
  const out: ToolpathMove[] = [];
  let i = 0;
  while (i < moves.length) {
    if (moves[i].kind !== 'cut') {
      out.push(moves[i]);
      i++;
      continue;
    }
    const feed = moves[i].feed_mm_min;
    const start = i;
    while (
      i + 1 < moves.length &&
      moves[i + 1].kind === 'cut' &&
      Math.abs(moves[i + 1].feed_mm_min - feed) < 0.1
    ) {
      i++;
    }
    const end = i;
    if (end - start <= 1) {
      for (let k = start; k <= end; k++) out.push(moves[k]);
    } else {
      const slice = moves.slice(start, end + 1);
      const keep = new Uint8Array(slice.length);
      keep[0] = 1;
      keep[slice.length - 1] = 1;
      rdpMark(slice, 0, slice.length - 1, tolMm, keep);
      for (let k = 0; k < slice.length; k++) {
        if (keep[k]) out.push(slice[k]);
      }
    }
    i++;
  }
  return out;
}

function finalizeToolpath(tp: Toolpath, rapidRate = 4000): Toolpath {
  tp.moves = simplifyCollinearMoves(tp.moves, 0.015);
  let cutDist = 0;
  let rapidDist = 0;
  let sec = 0;
  const bMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const bMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let prev: [number, number, number] | null = null;

  for (const m of tp.moves) {
    if (m.x < bMin[0]) bMin[0] = m.x;
    if (m.y < bMin[1]) bMin[1] = m.y;
    if (m.z < bMin[2]) bMin[2] = m.z;
    if (m.x > bMax[0]) bMax[0] = m.x;
    if (m.y > bMax[1]) bMax[1] = m.y;
    if (m.z > bMax[2]) bMax[2] = m.z;

    if (prev) {
      const d = Math.hypot(m.x - prev[0], m.y - prev[1], m.z - prev[2]);
      if (m.kind === 'rapid' || m.kind === 'retract') {
        rapidDist += d;
        sec += (d / rapidRate) * 60;
      } else {
        cutDist += d;
        sec += (d / Math.max(10, m.feed_mm_min)) * 60;
      }
    }
    prev = [m.x, m.y, m.z];
  }

  tp.cutting_distance_mm = Math.round(cutDist * 10) / 10;
  tp.rapid_distance_mm = Math.round(rapidDist * 10) / 10;
  tp.estimated_seconds = Math.round(sec * 10) / 10;
  tp.bounds_min = Number.isFinite(bMin[0]) ? bMin : [0, 0, 0];
  tp.bounds_max = Number.isFinite(bMax[0]) ? bMax : [0, 0, 0];
  return tp;
}

export interface CamPipelineConfig {
  enableRoughing: boolean;
  roughTool: Tool;
  roughRpm: number;
  roughFeed: number;
  roughPlunge: number;
  roughStepdown: number;
  roughStepoverPct: number;
  roughAllowanceMm: number;

  enableFinishing: boolean;
  finishTool: Tool;
  finishRpm: number;
  finishFeed: number;
  finishPlunge: number;
  finishStepoverPct: number;
  finishAngleDeg: number;
  enableRestMachining: boolean;
  restThresholdMm: number;

  enableProfileCutout: boolean;
  tabCount: number;
  tabWidthMm: number;
  tabHeightMm: number;

  /** Optional Direct 2.5D SVG Carving (Profile, Pocket, or True V-Carve — zero STL conversion!) */
  svgDoc?: SvgVectorDocument | null;
  svgCarve?: SvgCarveConfig;
  svgTool?: Tool;
  svgFeeds?: FeedRecommendation;

  /** When true (Production G-Code Export), uses true physical micro-stepover (0.10-0.15mm) instead of fast preview stride! */
  fullResProduction?: boolean;
}

/**
 * Hole-aware 2D polyline offset with exact miter-clamped/bevel corners.
 * Uses the SVG interior `mask` (1 = solid shape, 0 = outside / inner hole) to orient outward normals so
 * inner holes in letters like O, A, B, R offset INTO the hole rather than gouging into the letter,
 * and prevents sharp 90° corners from being clipped inward!
 */
export function offsetPolylineMm(
  pts: Array<[number, number]>,
  offsetMm: number,
  closed: boolean,
  maskCtx?: {
    mask: Uint8Array;
    mw: number;
    mh: number;
    m: number;
    iw: number;
    ih: number;
    pxSizeMm: number;
  },
): Array<[number, number]> {
  if (Math.abs(offsetMm) < 1e-4 || pts.length < 3) return pts;

  // Strip duplicate closing point during offset calculation so prev/next tangents at vertex 0 are exact
  const hasDupClose =
    closed &&
    pts.length > 3 &&
    Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-4;
  const work = hasDupClose ? pts.slice(0, -1) : pts;
  const n = work.length;
  if (n < 3) return pts;

  // Determine signed area fallback (CCW => right-hand normal (+dy, -dx) points outward)
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = work[i];
    const b = work[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  let sign = area2 >= 0 ? 1 : -1;

  // Hole-aware orientation via SVG mask voting: outward normal must point toward `mask === 0` (outside shape OR inside hole)
  if (maskCtx && closed) {
    const { mask, mw, mh, m, iw, ih, pxSizeMm } = maskCtx;
    const sampleMask = (bx: number, by: number): number => {
      const mx = Math.round(((bx - m) / Math.max(1e-6, iw)) * (mw - 1));
      const my = Math.round(((by - m) / Math.max(1e-6, ih)) * (mh - 1));
      if (mx < 0 || mx >= mw || my < 0 || my >= mh) return 0;
      return mask[my * mw + mx] > 0 ? 1 : 0;
    };
    const stride = Math.max(1, Math.floor(n / 24));
    const probeDist = Math.max(0.5, pxSizeMm * 1.5);
    let posOutsideVotes = 0;
    let negOutsideVotes = 0;
    for (let i = 0; i < n; i += stride) {
      const a = work[i];
      const b = work[(i + 1) % n];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      const mx = (a[0] + b[0]) * 0.5;
      const my = (a[1] + b[1]) * 0.5;
      const rx = dy / len;
      const ry = -dx / len;
      const mPos = sampleMask(mx + rx * probeDist, my + ry * probeDist);
      const mNeg = sampleMask(mx - rx * probeDist, my - ry * probeDist);
      if (mPos === 0 && mNeg === 1) posOutsideVotes++;
      else if (mNeg === 0 && mPos === 1) negOutsideVotes++;
    }
    if (posOutsideVotes !== negOutsideVotes) {
      sign = posOutsideVotes > negOutsideVotes ? 1 : -1;
    }
  }

  const out: Array<[number, number]> = [];
  const offSign = offsetMm >= 0 ? 1 : -1;
  const radius = Math.abs(offsetMm);
  const concaveMiterLimit = 2.5;

  for (let i = 0; i < n; i++) {
    const prev = work[(i - 1 + n) % n];
    const curr = work[i];
    const next = work[(i + 1) % n];
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const l1 = Math.hypot(dx1, dy1) || 1;
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const l2 = Math.hypot(dx2, dy2) || 1;

    const n1x = (dy1 / l1) * sign;
    const n1y = (-dx1 / l1) * sign;
    const n2x = (dy2 / l2) * sign;
    const n2y = (-dx2 / l2) * sign;

    if (!closed && i === 0) {
      out.push([curr[0] + n2x * offsetMm, curr[1] + n2y * offsetMm]);
      continue;
    }
    if (!closed && i === n - 1) {
      out.push([curr[0] + n1x * offsetMm, curr[1] + n1y * offsetMm]);
      continue;
    }

    const dot = Math.max(-1, Math.min(1, n1x * n2x + n1y * n2y));
    const cross = n1x * n2y - n1y * n2x;
    // Convex (outside) turn: roll around `curr` in a circular arc of radius `|offsetMm|` so sharp tips (stars, A/V/W/M) lose 0mm!
    const isConvexOuterTurn = cross * sign * offSign > 1e-6 || (dot < -0.999 && offSign > 0);
    if (isConvexOuterTurn) {
      const a1 = Math.atan2(n1y * offSign, n1x * offSign);
      let dTheta = Math.atan2(cross, dot);
      // Ensure arc sweeps around the outside (matching the turn direction)
      if (dTheta * sign * offSign < 0) {
        dTheta += dTheta < 0 ? Math.PI * 2 : -Math.PI * 2;
      }
      const arcSegs = Math.max(2, Math.ceil(Math.abs(dTheta) / ((10 * Math.PI) / 180)));
      for (let s = 0; s <= arcSegs; s++) {
        const ang = a1 + (dTheta * s) / arcSegs;
        out.push([curr[0] + Math.cos(ang) * radius, curr[1] + Math.sin(ang) * radius]);
      }
      continue;
    }

    // Concave (inside) turn or straight edge: exact miter intersection of offset lines
    const bx = n1x + n2x;
    const by = n1y + n2y;
    const bl = Math.hypot(bx, by);
    if (bl < 1e-5) {
      out.push([curr[0] + n1x * offsetMm, curr[1] + n1y * offsetMm]);
      continue;
    }
    const cosHalf = Math.sqrt(Math.max(1e-6, (1 + dot) * 0.5));
    const miterScale = Math.min(concaveMiterLimit, 1 / cosHalf);
    const dist = offsetMm * miterScale;
    out.push([curr[0] + (bx / bl) * dist, curr[1] + (by / bl) * dist]);
  }

  if (closed && out.length > 0) {
    out.push([out[0][0], out[0][1]]);
  }
  return out;
}

/** Generates a direct 2.5D SVG Toolpath (Profile, Pocket, or True Variable-Depth V-Carve) and carves it into `surface`. */
function runDirectSvgCarve(
  svgDoc: SvgVectorDocument,
  cfg: SvgCarveConfig,
  tool: Tool,
  feeds: FeedRecommendation,
  stock: Stock,
  surface: Heightfield,
): Toolpath {
  const m = Math.max(0, Math.min(cfg.marginMm, Math.min(stock.width_mm, stock.height_mm) * 0.35));
  const iw = Math.max(10, stock.width_mm - m * 2);
  const ih = Math.max(10, stock.height_mm - m * 2);
  const depth = Math.max(0.5, Math.min(cfg.cutDepthMm, stock.thickness_mm));
  const stepdown = Math.max(0.6, feeds.stepdown_mm);
  const moves: ToolpathMove[] = [];

  const toBoard = (nx: number, ny: number): [number, number] => [m + nx * iw, m + ny * ih];

  const { mask, edt, maskWidth: mw, maskHeight: mh } = svgDoc;
  const pxSizeMm = Math.max(iw / Math.max(1, mw - 1), ih / Math.max(1, mh - 1));

  if (cfg.mode === 'profile_on' || cfg.mode === 'profile_outside' || cfg.mode === 'profile_inside') {
    const offsetMm =
      cfg.mode === 'profile_outside'
        ? tool.diameter_mm * 0.5
        : cfg.mode === 'profile_inside'
          ? -tool.diameter_mm * 0.5
          : 0;
    const levels = Math.max(1, Math.ceil(depth / stepdown));
    const tabZ = -depth + Math.min(2.5, depth * 0.3);

    for (const poly of svgDoc.polylines) {
      const boardPts = poly.points.map(([nx, ny]) => toBoard(nx, ny));
      const pathPts = offsetPolylineMm(boardPts, offsetMm, poly.closed, {
        mask,
        mw,
        mh,
        m,
        iw,
        ih,
        pxSizeMm,
      });
      if (pathPts.length < 2) continue;

      for (let lvl = 1; lvl <= levels; lvl++) {
        const z = Math.max(-depth, -lvl * stepdown);
        const addTabs = cfg.tabsEnabled && lvl === levels && poly.closed && pathPts.length > 24;
        const [sx, sy] = pathPts[0];
        if (lvl === 1) {
          moves.push({ kind: 'rapid', x: sx, y: sy, z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
        }
        moves.push({ kind: 'plunge', x: sx, y: sy, z, feed_mm_min: feeds.plunge_mm_min });

        for (let i = 1; i < pathPts.length; i++) {
          const [px, py] = pathPts[i];
          const isTab =
            addTabs &&
            (Math.abs(i - Math.floor(pathPts.length * 0.25)) <= 1 ||
              Math.abs(i - Math.floor(pathPts.length * 0.75)) <= 1);
          moves.push({
            kind: 'cut',
            x: px,
            y: py,
            z: isTab ? tabZ : z,
            feed_mm_min: feeds.feed_mm_min,
          });
        }
      }
      const [ex, ey] = pathPts[pathPts.length - 1];
      moves.push({ kind: 'retract', x: ex, y: ey, z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
    }

    // Imprint crisp profile groove onto the 3D preview surface
    const r = Math.max(0.6, tool.diameter_mm * 0.5);
    const dxS = surface.size_x_mm / Math.max(1, surface.width - 1);
    const dyS = surface.size_y_mm / Math.max(1, surface.height - 1);
    const rx = Math.max(1, Math.ceil(r / dxS));
    const ry = Math.max(1, Math.ceil(r / dyS));
    for (const mv of moves) {
      if (mv.kind !== 'cut' && mv.kind !== 'plunge') continue;
      const gx = Math.round((mv.x / surface.size_x_mm) * (surface.width - 1));
      const gy = Math.round((mv.y / surface.size_y_mm) * (surface.height - 1));
      for (let oy = -ry; oy <= ry; oy++) {
        const yy = gy + oy;
        if (yy < 0 || yy >= surface.height) continue;
        for (let ox = -rx; ox <= rx; ox++) {
          const xx = gx + ox;
          if (xx < 0 || xx >= surface.width) continue;
          if (Math.hypot(ox * dxS, oy * dyS) <= r * 1.05) {
            const idx = yy * surface.width + xx;
            if (mv.z < surface.data[idx]) surface.data[idx] = mv.z;
          }
        }
      }
    }

    return finalizeToolpath({
      id: 'op-svg-profile',
      name: `SVG ${cfg.mode.replace('profile_', 'Profile ')} (${svgDoc.name})`,
      operation: '2d_profile',
      tool,
      rpm: feeds.rpm,
      moves,
      estimated_seconds: 0,
      cutting_distance_mm: 0,
      rapid_distance_mm: 0,
      rest_savings_pct: 0,
      bounds_min: [0, 0, 0],
      bounds_max: [0, 0, 0],
    });
  }

  if (cfg.mode === 'pocket') {
    const rMm = tool.diameter_mm * 0.5;
    const minDistPx = Math.max(0.5, (rMm / pxSizeMm) * 0.85);
    const stepoverMm = Math.max(0.8, tool.diameter_mm * 0.45);
    const levels = Math.max(1, Math.ceil(depth / stepdown));
    const sampleStepMm = Math.max(0.9, tool.diameter_mm * 0.3);

    for (let lvl = 1; lvl <= levels; lvl++) {
      const z = Math.max(-depth, -lvl * stepdown);
      let rowIdx = 0;
      for (let y = m; y <= m + ih; y += stepoverMm, rowIdx++) {
        const my = Math.min(mh - 1, Math.max(0, Math.round(((y - m) / ih) * (mh - 1))));
        const rev = rowIdx % 2 === 1;
        const steps = Math.max(4, Math.ceil(iw / sampleStepMm));
        let inCut = false;
        let lastX = m;

        for (let i = 0; i <= steps; i++) {
          const frac = rev ? 1 - i / steps : i / steps;
          const x = m + frac * iw;
          const mx = Math.min(mw - 1, Math.max(0, Math.round(frac * (mw - 1))));
          const inside = edt[my * mw + mx] >= minDistPx;

          if (inside) {
            if (!inCut) {
              moves.push({ kind: 'rapid', x, y, z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
              moves.push({ kind: 'plunge', x, y, z, feed_mm_min: feeds.plunge_mm_min });
              inCut = true;
            } else {
              moves.push({ kind: 'cut', x, y, z, feed_mm_min: feeds.feed_mm_min });
            }
            lastX = x;
          } else if (inCut) {
            moves.push({ kind: 'retract', x: lastX, y, z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
            inCut = false;
          }
        }
        if (inCut) {
          moves.push({ kind: 'retract', x: lastX, y, z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
        }
      }
    }

    // Imprint crisp pocket floor onto 3D preview surface
    for (let sy = 0; sy < surface.height; sy++) {
      const yMm = (sy / Math.max(1, surface.height - 1)) * surface.size_y_mm;
      if (yMm < m || yMm > m + ih) continue;
      const my = Math.min(mh - 1, Math.max(0, Math.round(((yMm - m) / ih) * (mh - 1))));
      for (let sx = 0; sx < surface.width; sx++) {
        const xMm = (sx / Math.max(1, surface.width - 1)) * surface.size_x_mm;
        if (xMm < m || xMm > m + iw) continue;
        const mx = Math.min(mw - 1, Math.max(0, Math.round(((xMm - m) / iw) * (mw - 1))));
        if (mask[my * mw + mx] > 0) {
          const idx = sy * surface.width + sx;
          if (-depth < surface.data[idx]) surface.data[idx] = -depth;
        }
      }
    }

    return finalizeToolpath({
      id: 'op-svg-pocket',
      name: `SVG Flat Pocket (${svgDoc.name})`,
      operation: '2d_pocket',
      tool,
      rpm: feeds.rpm,
      moves,
      estimated_seconds: 0,
      cutting_distance_mm: 0,
      rapid_distance_mm: 0,
      rest_savings_pct: 0,
      bounds_min: [0, 0, 0],
      bounds_max: [0, 0, 0],
    });
  }

  // TRUE 2.5D V-CARVE: Requires an actual V-Bit (never silently assume 60° for a flat/ball endmill!)
  if (tool.kind.kind !== 'v_bit') {
    return finalizeToolpath({
      id: 'op-svg-vcarve',
      name: `SVG V-Carve (${svgDoc.name}) — Requires V-Bit`,
      operation: '2d_vcarve',
      tool,
      rpm: feeds.rpm,
      moves: [],
      estimated_seconds: 0,
      cutting_distance_mm: 0,
      rapid_distance_mm: 0,
      rest_savings_pct: 0,
      bounds_min: [0, 0, 0],
      bounds_max: [0, 0, 0],
    });
  }
  const halfAngleRad = ((tool.kind.included_angle_deg * 0.5) * Math.PI) / 180;
  const tanHalf = Math.max(0.15, Math.tan(halfAngleRad));

  // Detect medial-axis ridge pixels on downsampled 256px grid for fast, smooth chained V-carve paths
  const rw = Math.min(240, mw);
  const rh = Math.min(240, mh);
  const ridgeEdt = resampleGrid(edt, mw, mh, rw, rh);
  const scaleBack = mw / rw;
  const ridgeMask = new Uint8Array(rw * rh);

  for (let y = 1; y < rh - 1; y++) {
    for (let x = 1; x < rw - 1; x++) {
      const i = y * rw + x;
      const d = ridgeEdt[i];
      if (d < 1.1) continue;
      // Local ridge test along any of 4 axes (horizontal, vertical, or either diagonal)
      const isH = d >= ridgeEdt[i - 1] && d >= ridgeEdt[i + 1] && d > Math.min(ridgeEdt[i - 1], ridgeEdt[i + 1]);
      const isV = d >= ridgeEdt[i - rw] && d >= ridgeEdt[i + rw] && d > Math.min(ridgeEdt[i - rw], ridgeEdt[i + rw]);
      const isD1 = d >= ridgeEdt[i - rw - 1] && d >= ridgeEdt[i + rw + 1] && d > Math.min(ridgeEdt[i - rw - 1], ridgeEdt[i + rw + 1]);
      const isD2 = d >= ridgeEdt[i - rw + 1] && d >= ridgeEdt[i + rw - 1] && d > Math.min(ridgeEdt[i - rw + 1], ridgeEdt[i + rw - 1]);
      if (isH || isV || isD1 || isD2) {
        ridgeMask[i] = 1;
      }
    }
  }

  // Trace ridge pixels into continuous variable-Z V-carve chains!
  const visited = new Uint8Array(rw * rh);
  const dirs = [
    [1, 0], [0, 1], [-1, 0], [0, -1],
    [1, 1], [-1, 1], [-1, -1], [1, -1],
  ];

  for (let y = 1; y < rh - 1; y++) {
    for (let x = 1; x < rw - 1; x++) {
      const start = y * rw + x;
      if (ridgeMask[start] === 0 || visited[start] === 1) continue;
      const chain: Array<[number, number, number]> = [];
      let cx = x;
      let cy = y;
      let guard = 0;

      while (guard++ < 1500) {
        visited[cy * rw + cx] = 1;
        const distMm = ridgeEdt[cy * rw + cx] * scaleBack * pxSizeMm;
        const z = -Math.min(depth, distMm / tanHalf);
        const bx = m + (cx / (rw - 1)) * iw;
        const by = m + (cy / (rh - 1)) * ih;
        chain.push([bx, by, z]);

        let moved = false;
        for (const [dx, dy] of dirs) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx > 0 && nx < rw - 1 && ny > 0 && ny < rh - 1) {
            const ni = ny * rw + nx;
            if (ridgeMask[ni] === 1 && visited[ni] === 0) {
              cx = nx;
              cy = ny;
              moved = true;
              break;
            }
          }
        }
        if (!moved) break;
      }

      if (chain.length >= 2) {
        const [sx, sy, sz] = chain[0];
        moves.push({ kind: 'rapid', x: sx, y: sy, z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
        moves.push({ kind: 'plunge', x: sx, y: sy, z: sz, feed_mm_min: feeds.plunge_mm_min });
        for (let k = 1; k < chain.length; k++) {
          moves.push({
            kind: 'cut',
            x: chain[k][0],
            y: chain[k][1],
            z: chain[k][2],
            feed_mm_min: feeds.feed_mm_min,
          });
        }
        const last = chain[chain.length - 1];
        moves.push({ kind: 'retract', x: last[0], y: last[1], z: stock.safe_z_mm, feed_mm_min: feeds.feed_mm_min });
      }
    }
  }

  // Imprint exact chiseled V-carve bevel onto the 3D preview surface!
  for (let sy = 0; sy < surface.height; sy++) {
    const yMm = (sy / Math.max(1, surface.height - 1)) * surface.size_y_mm;
    if (yMm < m || yMm > m + ih) continue;
    const my = Math.min(mh - 1, Math.max(0, Math.round(((yMm - m) / ih) * (mh - 1))));
    for (let sx = 0; sx < surface.width; sx++) {
      const xMm = (sx / Math.max(1, surface.width - 1)) * surface.size_x_mm;
      if (xMm < m || xMm > m + iw) continue;
      const mx = Math.min(mw - 1, Math.max(0, Math.round(((xMm - m) / iw) * (mw - 1))));
      const dPx = edt[my * mw + mx];
      if (dPx > 0.1) {
        const z = -Math.min(depth, (dPx * pxSizeMm) / tanHalf);
        const idx = sy * surface.width + sx;
        if (z < surface.data[idx]) surface.data[idx] = z;
      }
    }
  }

  return finalizeToolpath({
    id: 'op-svg-vcarve',
    name: `SVG V-Carve (${svgDoc.name})`,
    operation: '2d_vcarve',
    tool,
    rpm: feeds.rpm,
    moves,
    estimated_seconds: 0,
    cutting_distance_mm: 0,
    rapid_distance_mm: 0,
    rest_savings_pct: 0,
    bounds_min: [0, 0, 0],
    bounds_max: [0, 0, 0],
  });
}

export interface CamPipelineResult {
  toolpaths: Toolpath[];
  roughSurface: Heightfield | null;
  finalSurface: Heightfield;
  preflight: SafetyCheckItem[];
}

export function runCamPipeline(
  highResReliefZ: Heightfield,
  stock: Stock,
  machine: MachineProfile,
  clamps: ClampZone[],
  cfg: CamPipelineConfig,
): CamPipelineResult {
  // Pure 2.5D SVG jobs keep crisp 512px simulated surface; full-res production 3D CAM runs at 420px (220px fast interactive preview)
  const isPureSvg = Boolean(cfg.svgDoc && cfg.svgCarve?.enabled && !cfg.enableRoughing && !cfg.enableFinishing);
  const camMax = isPureSvg ? 512 : cfg.fullResProduction ? 420 : 220;
  const camScale = Math.min(1, camMax / Math.max(highResReliefZ.width, highResReliefZ.height));
  const cw = Math.max(48, Math.round(highResReliefZ.width * camScale));
  const ch = Math.max(48, Math.round(highResReliefZ.height * camScale));
  const reliefZ: Heightfield =
    cw === highResReliefZ.width && ch === highResReliefZ.height
      ? highResReliefZ
      : {
          ...highResReliefZ,
          width: cw,
          height: ch,
          data: resampleGrid(highResReliefZ.data, highResReliefZ.width, highResReliefZ.height, cw, ch),
        };

  const toolpaths: Toolpath[] = [];
  let roughSurface: Heightfield | null = null;
  let finalSurface: Heightfield = {
    ...reliefZ,
    data: new Float32Array(reliefZ.data.length).fill(0),
  };

  // 1. 3D Z-Level Roughing
  if (cfg.enableRoughing) {
    const cl = computeDropCutterSurface(reliefZ, cfg.roughTool, cfg.roughAllowanceMm);
    let minZ = 0;
    for (let i = 0; i < cl.data.length; i++) if (cl.data[i] < minZ) minZ = cl.data[i];

    const dxGrid = cl.size_x_mm / Math.max(1, cl.width - 1);
    const stepdown = Math.max(0.5, cfg.roughStepdown);
    const stepover = Math.max(1.0, cfg.roughTool.diameter_mm * (cfg.roughStepoverPct / 100));
    const sampleStep = Math.max(0.3, Math.min(dxGrid, cfg.roughTool.diameter_mm * 0.3, 1.5));
    const levels = Math.max(1, Math.ceil(-minZ / stepdown));
    const margin = Math.min(stock.width_mm * 0.25, cfg.roughTool.diameter_mm * 0.5);
    const x0 = margin, x1 = stock.width_mm - margin;
    const y0 = margin, y1 = stock.height_mm - margin;

    const maxClAlongX = (xa: number, xb: number, y: number): number => {
      const step = Math.max(0.1, Math.min(0.5, dxGrid * 0.5));
      const nSeg = Math.max(1, Math.ceil(Math.abs(xb - xa) / step));
      let hi = -Infinity;
      for (let s = 0; s <= nSeg; s++) {
        const rx = xa + ((xb - xa) * s) / nSeg;
        const v = sampleHfConservative(cl, rx, y);
        if (v > hi) hi = v;
      }
      return hi;
    };

    const moves: ToolpathMove[] = [];
    for (let lvl = 1; lvl <= levels; lvl++) {
      const zLevel = Math.max(minZ, -lvl * stepdown);
      const prevLevel = -(lvl - 1) * stepdown;
      let rowIdx = 0;
      for (let y = y0; y <= y1 + 1e-5; y += stepover, rowIdx++) {
        const rev = rowIdx % 2 === 1;
        const n = Math.max(2, Math.ceil((x1 - x0) / sampleStep));
        let inCut = false;
        let lastX = rev ? x1 : x0;
        let lastZ = stock.safe_z_mm;
        for (let i = 0; i <= n; i++) {
          const frac = i / n;
          const x = rev ? x1 - frac * (x1 - x0) : x0 + frac * (x1 - x0);
          const sz = sampleHfConservative(cl, x, y);
          if (sz < prevLevel - 0.05) {
            const tz = Math.max(zLevel, sz);
            if (!inCut) {
              // Find longest strictly wall-clear ramp interval [x, clearEndX] where cl(rx, y) <= tz everywhere!
              const rampDir = rev ? -1 : 1;
              const maxRampDist = Math.min(10, Math.max(2.5, Math.abs(tz - prevLevel) / Math.tan((15 * Math.PI) / 180)));
              const probeStep = Math.max(0.05, Math.min(0.25, dxGrid * 0.25));
              const probeN = Math.max(1, Math.ceil(maxRampDist / probeStep));
              let clearEndX = x;
              for (let ps = 1; ps <= probeN; ps++) {
                const d = Math.min(maxRampDist, ps * probeStep);
                const rx = x + rampDir * d;
                if (rx < x0 || rx > x1) break;
                if (sampleHfConservative(cl, rx, y) <= tz + 1e-5) {
                  clearEndX = rx;
                } else {
                  break;
                }
              }

              moves.push({ kind: 'rapid', x, y, z: stock.safe_z_mm, feed_mm_min: cfg.roughFeed });
              moves.push({ kind: 'rapid', x, y, z: prevLevel + 1.0, feed_mm_min: cfg.roughFeed });
              if (Math.abs(clearEndX - x) >= 0.25) {
                // Continuous ramp along strictly clear interval [x, clearEndX]: z >= tz >= cl at EVERY point!
                moves.push({ kind: 'plunge', x: clearEndX, y, z: tz, feed_mm_min: cfg.roughPlunge });
                moves.push({ kind: 'cut', x, y, z: tz, feed_mm_min: cfg.roughFeed });
              } else {
                // Narrow slot: safe vertical plunge at x (zero horizontal wall contact)
                moves.push({ kind: 'plunge', x, y, z: tz, feed_mm_min: cfg.roughPlunge });
              }
              inCut = true;
              lastX = x;
              lastZ = tz;
            } else {
              // Step-safe horizontal move: never cut diagonally through a wall corner between lastX and x!
              const segClearZ = Math.max(lastZ, tz, maxClAlongX(lastX, x, y));
              if (segClearZ > lastZ + 1e-4) {
                moves.push({ kind: 'cut', x: lastX, y, z: segClearZ, feed_mm_min: cfg.roughFeed });
              }
              if (Math.abs(x - lastX) > 1e-6 || Math.abs(segClearZ - tz) <= 1e-4) {
                moves.push({ kind: 'cut', x, y, z: segClearZ, feed_mm_min: cfg.roughFeed });
              }
              if (tz < segClearZ - 1e-4) {
                moves.push({ kind: 'plunge', x, y, z: tz, feed_mm_min: cfg.roughPlunge });
              }
              lastX = x;
              lastZ = tz;
            }
          } else if (inCut) {
            moves.push({ kind: 'retract', x: lastX, y, z: stock.safe_z_mm, feed_mm_min: cfg.roughFeed });
            inCut = false;
          }
        }
        if (inCut) {
          moves.push({ kind: 'retract', x: lastX, y, z: stock.safe_z_mm, feed_mm_min: cfg.roughFeed });
        }
      }
    }

    const roughTp = finalizeToolpath({
      id: 'op-roughing',
      name: `3D Roughing (${cfg.roughTool.name.split('—')[0].trim()})`,
      operation: '3d_roughing',
      tool: cfg.roughTool,
      rpm: cfg.roughRpm,
      moves,
      estimated_seconds: 0,
      cutting_distance_mm: 0,
      rapid_distance_mm: 0,
      rest_savings_pct: 0,
      bounds_min: [0, 0, 0],
      bounds_max: [0, 0, 0],
    });
    toolpaths.push(roughTp);

    // Sweep the ACTUAL roughing moves (not an idealized surface!) for honest Rest Machining & 3D simulation
    roughSurface = simulateToolpathSweptSurface(reliefZ, roughTp.moves, cfg.roughTool);
    finalSurface = roughSurface;
  }

  // 2. 3D Relief Finishing (+ Optional Automatic Rest Machining!)
  if (cfg.enableFinishing) {
    const cl = computeDropCutterSurface(reliefZ, cfg.finishTool, 0);
    const tipD = effectiveTipDiameter(cfg.finishTool);
    // Physical stepover (e.g. 0.13mm for R0.5 tapered ball nose) vs fast viewport preview stride
    const physicalStepover = Math.max(0.12, tipD * (cfg.finishStepoverPct / 100));
    const stepover = cfg.fullResProduction ? physicalStepover : Math.max(0.8, physicalStepover);
    const sampleStep = cfg.fullResProduction
      ? Math.max(0.35, Math.min(1.0, tipD * 0.6))
      : Math.max(0.8, Math.min(2.2, tipD * 1.2));

    const sx = stock.width_mm;
    const sy = stock.height_mm;
    const cx = sx * 0.5;
    const cy = sy * 0.5;
    const rad = (cfg.finishAngleDeg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    const diag = Math.hypot(sx, sy);
    const half = diag * 0.5;

    const moves: ToolpathMove[] = [];
    let totalSamples = 0;
    let skippedSamples = 0;
    let lineIdx = 0;

    for (let v = -half; v <= half; v += stepover, lineIdx++) {
      const rev = lineIdx % 2 === 1;
      const n = Math.max(4, Math.ceil(diag / sampleStep));
      let inCut = false;
      let lastPt: [number, number] = [0, 0];

      for (let i = 0; i <= n; i++) {
        const frac = i / n;
        const u = rev ? half - frac * diag : -half + frac * diag;
        const x = cx + u * cosA - v * sinA;
        const y = cy + u * sinA + v * cosA;
        const inside = x >= 0 && x <= sx && y >= 0 && y <= sy;
        if (!inside) {
          if (inCut) {
            moves.push({ kind: 'retract', x: lastPt[0], y: lastPt[1], z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
            inCut = false;
          }
          continue;
        }

        totalSamples++;
        let needsCut = true;
        if (cfg.enableRestMachining && roughSurface) {
          const prevZ = sampleHf(roughSurface, x, y);
          const targetZ = sampleHf(reliefZ, x, y);
          needsCut = prevZ - targetZ > Math.max(0.08, cfg.restThresholdMm);
        }

        if (!needsCut) {
          skippedSamples++;
          if (inCut) {
            moves.push({ kind: 'retract', x: lastPt[0], y: lastPt[1], z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
            inCut = false;
          }
          continue;
        }

        const z = sampleHfConservative(cl, x, y);
        if (!inCut) {
          moves.push({ kind: 'rapid', x, y, z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
          moves.push({ kind: 'plunge', x, y, z, feed_mm_min: cfg.finishPlunge });
          inCut = true;
        } else {
          moves.push({ kind: 'cut', x, y, z, feed_mm_min: cfg.finishFeed });
        }
        lastPt = [x, y];
      }

      if (inCut) {
        moves.push({ kind: 'retract', x: lastPt[0], y: lastPt[1], z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
      }
    }

    const restSavings =
      totalSamples > 0 ? Math.round((skippedSamples / totalSamples) * 1000) / 10 : 0;

    // Scale estimated time accurately when physical micro-stepover is finer than preview stride
    const strideRatio = stepover / physicalStepover;
    const tp = finalizeToolpath({
      id: 'op-finishing',
      name: `${cfg.enableRestMachining && roughSurface ? 'Rest ' : ''}3D Finishing (${cfg.finishTool.name.split('—')[0].trim()})`,
      operation: cfg.enableRestMachining && roughSurface ? '3d_rest_finishing' : '3d_finishing',
      tool: cfg.finishTool,
      rpm: cfg.finishRpm,
      moves,
      estimated_seconds: 0,
      cutting_distance_mm: 0,
      rapid_distance_mm: 0,
      rest_savings_pct: restSavings,
      bounds_min: [0, 0, 0],
      bounds_max: [0, 0, 0],
    });
    tp.estimated_seconds = Math.round(tp.estimated_seconds * strideRatio * 10) / 10;
    toolpaths.push(tp);

    finalSurface = simulateSweptSurface(cl, cfg.finishTool);
  }

  // 3. Optional 2.5D Perimeter Cutout with Dynamic Holding Tabs (honors exact `cfg.tabCount`!)
  if (cfg.enableProfileCutout) {
    const tool = cfg.roughTool;
    const offset = tool.diameter_mm * 0.5;
    const x0 = -offset, x1 = stock.width_mm + offset;
    const y0 = -offset, y1 = stock.height_mm + offset;
    const stepdown = Math.max(1.5, cfg.roughStepdown);
    const levels = Math.max(1, Math.ceil(stock.thickness_mm / stepdown));
    const tabZ = -stock.thickness_mm + cfg.tabHeightMm;
    const tabCount = Math.max(0, Math.floor(cfg.tabCount));

    const pts: Array<[number, number]> = [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
      [x0, y0],
    ];
    const edgeLens = [x1 - x0, y1 - y0, x1 - x0, y1 - y0];
    // Distribute tabs symmetrically across opposite edges (bottom, top, right, left) so tabs NEVER land on corners!
    const perEdge = [0, 0, 0, 0];
    const order = edgeLens[0] >= edgeLens[1] ? [0, 2, 1, 3] : [1, 3, 0, 2];
    for (let k = 0; k < tabCount; k++) {
      perEdge[order[k % 4]]++;
    }

    const moves: ToolpathMove[] = [];
    for (let lvl = 1; lvl <= levels; lvl++) {
      const z = Math.max(-stock.thickness_mm, -lvl * stepdown);
      const isTabPass = z < tabZ && tabCount > 0;
      if (lvl === 1) {
        moves.push({ kind: 'rapid', x: x0, y: y0, z: stock.safe_z_mm, feed_mm_min: cfg.roughFeed });
      }
      moves.push({ kind: 'plunge', x: x0, y: y0, z, feed_mm_min: cfg.roughPlunge });

      for (let e = 0; e < 4; e++) {
        const [ax, ay] = pts[e];
        const [bx, by] = pts[e + 1];
        const len = Math.max(1e-6, edgeLens[e]);
        const k = perEdge[e];

        if (isTabPass && k > 0) {
          const halfTab = Math.min(len / (2 * (k + 1)), cfg.tabWidthMm * 0.5);
          for (let j = 0; j < k; j++) {
            const center = ((j + 1) / (k + 1)) * len;
            const d1 = Math.max(0.5, center - halfTab);
            const d2 = Math.min(len - 0.5, center + halfTab);
            if (d2 - d1 < 0.5) continue;
            const f1 = d1 / len;
            const f2 = d2 / len;
            const t1x = ax + (bx - ax) * f1;
            const t1y = ay + (by - ay) * f1;
            const t2x = ax + (bx - ax) * f2;
            const t2y = ay + (by - ay) * f2;
            moves.push({ kind: 'cut', x: t1x, y: t1y, z, feed_mm_min: cfg.roughFeed });
            moves.push({ kind: 'cut', x: t1x, y: t1y, z: tabZ, feed_mm_min: cfg.roughFeed });
            moves.push({ kind: 'cut', x: t2x, y: t2y, z: tabZ, feed_mm_min: cfg.roughFeed });
            moves.push({ kind: 'plunge', x: t2x, y: t2y, z, feed_mm_min: cfg.roughPlunge });
          }
        }
        moves.push({ kind: 'cut', x: bx, y: by, z, feed_mm_min: cfg.roughFeed });
      }
    }
    moves.push({ kind: 'retract', x: x0, y: y0, z: stock.safe_z_mm, feed_mm_min: cfg.roughFeed });

    toolpaths.push(
      finalizeToolpath({
        id: 'op-profile',
        name: `Perimeter Cutout (${tabCount > 0 ? `${tabCount} Holding Tabs` : 'No Tabs'})`,
        operation: '2d_profile',
        tool,
        rpm: cfg.roughRpm,
        moves,
        estimated_seconds: 0,
        cutting_distance_mm: 0,
        rapid_distance_mm: 0,
        rest_savings_pct: 0,
        bounds_min: [0, 0, 0],
        bounds_max: [0, 0, 0],
      }),
    );
  }

  // 4. Optional Direct 2.5D SVG Vector Carving (Profile / Pocket / V-Carve — zero STL!)
  if (cfg.svgDoc && cfg.svgCarve?.enabled && cfg.svgTool && cfg.svgFeeds) {
    const svgTp = runDirectSvgCarve(
      cfg.svgDoc,
      cfg.svgCarve,
      cfg.svgTool,
      cfg.svgFeeds,
      stock,
      finalSurface,
    );
    toolpaths.push(svgTp);
  }

  const preflight = runPreflightAudit(toolpaths, stock, machine, clamps);
  return { toolpaths, roughSurface, finalSurface, preflight };
}

/** Exact Liang-Barsky 3D line-segment vs AABB intersection test (catches rapids passing THROUGH clamps!). */
export function segmentIntersectsAabb(
  p0: [number, number, number],
  p1: [number, number, number],
  bmin: [number, number, number],
  bmax: [number, number, number],
): boolean {
  let tmin = 0;
  let tmax = 1;
  for (let axis = 0; axis < 3; axis++) {
    const d = p1[axis] - p0[axis];
    if (Math.abs(d) < 1e-9) {
      if (p0[axis] < bmin[axis] || p0[axis] > bmax[axis]) return false;
    } else {
      const inv = 1 / d;
      let t1 = (bmin[axis] - p0[axis]) * inv;
      let t2 = (bmax[axis] - p0[axis]) * inv;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return false;
    }
  }
  return true;
}

export function runPreflightAudit(
  toolpaths: Toolpath[],
  stock: Stock,
  machine: MachineProfile,
  clamps: ClampZone[],
): SafetyCheckItem[] {
  const checks: SafetyCheckItem[] = [];

  // 0. V-Carve requires an actual V-Bit (never silently substitute 60°!)
  const badVcarve = toolpaths.find((tp) => tp.operation === '2d_vcarve' && tp.tool.kind.kind !== 'v_bit');
  if (badVcarve) {
    checks.push({
      code: 'VCARVE_WRONG_BIT',
      severity: 'fail',
      title: 'V-Carve Requires a V-Bit',
      detail: `"${badVcarve.tool.name}" is not a V-Bit. Select a V-Bit (e.g. 60° V-Bit) or switch SVG mode to Pocket / Profile.`,
      fixAction: 'fix_vcarve_bit',
      fixLabel: 'Switch to 60° V-Bit',
    });
  }

  let maxX = stock.width_mm;
  let maxY = stock.height_mm;
  let minZ = 0;
  for (const tp of toolpaths) {
    maxX = Math.max(maxX, tp.bounds_max[0]);
    maxY = Math.max(maxY, tp.bounds_max[1]);
    minZ = Math.min(minZ, tp.bounds_min[2]);
  }

  if (maxX > machine.travel_x_mm || maxY > machine.travel_y_mm || -minZ + stock.safe_z_mm > machine.travel_z_mm) {
    checks.push({
      code: 'BOUNDS_EXCEEDED',
      severity: 'fail',
      title: 'Board Is Larger Than Your CNC Machine Area',
      detail: `Your project needs ${maxX.toFixed(0)}×${maxY.toFixed(0)}mm (Z travel ${(-minZ + stock.safe_z_mm).toFixed(1)}mm), which is bigger than ${machine.name} (${machine.travel_x_mm}×${machine.travel_y_mm}×${machine.travel_z_mm}mm).`,
      fixAction: 'fit_machine_bounds',
      fixLabel: 'Resize Board to Fit Machine',
    });
  } else {
    checks.push({
      code: 'BOUNDS_OK',
      severity: 'pass',
      title: 'Fits Inside Your CNC Work Area',
      detail: `Safely inside ${machine.name} (${machine.travel_x_mm}×${machine.travel_y_mm}×${machine.travel_z_mm}mm).`,
    });
  }

  // Clamp collision check: full 3D segment-vs-AABB intersection over EVERY consecutive move pair!
  const hits: string[] = [];
  for (const tp of toolpaths) {
    const r = tp.tool.diameter_mm * 0.5;
    for (let i = 0; i < tp.moves.length; i++) {
      const a = i === 0 ? tp.moves[0] : tp.moves[i - 1];
      const b = tp.moves[i];
      for (const c of clamps) {
        if (
          segmentIntersectsAabb(
            [a.x, a.y, a.z],
            [b.x, b.y, b.z],
            [c.x_min_mm - r, c.y_min_mm - r, -stock.thickness_mm - 50],
            [c.x_max_mm + r, c.y_max_mm + r, c.height_above_stock_mm],
          )
        ) {
          hits.push(`${tp.name} passes through "${c.name}" (Z=${a.z.toFixed(1)}..${b.z.toFixed(1)}mm)`);
          break;
        }
      }
      if (hits.length > 0) break;
    }
  }
  if (hits.length > 0) {
    checks.push({
      code: 'CLAMP_COLLISION',
      severity: 'fail',
      title: 'Bit Would Hit a Hold-Down Clamp!',
      detail: `${hits.join(' • ')}. Physically move the clamp clear on your CNC table or raise Safe Retract Height above it.`,
      fixAction: 'clear_clamps',
      fixLabel: 'Raise Safe Z Above Clamps',
    });
  } else {
    checks.push({
      code: 'CLAMPS_CLEAR',
      severity: 'pass',
      title: 'Hold-Down Clamps Clear',
      detail: `Checked ${clamps.length} clamp keep-out zone(s) along all 3D move segments — zero collisions.`,
    });
  }

  // Flute length vs depth check
  const fluteIssues: string[] = [];
  for (const tp of toolpaths) {
    const depth = -tp.bounds_min[2];
    if (depth > tp.tool.flute_length_mm) {
      fluteIssues.push(`${tp.tool.name.split('—')[0].trim()} cuts ${depth.toFixed(1)}mm deep, deeper than its ${tp.tool.flute_length_mm}mm cutting edge`);
    }
  }
  if (fluteIssues.length > 0) {
    checks.push({
      code: 'FLUTE_DEPTH',
      severity: 'warn',
      title: 'Carving Is Deeper Than Your Bit’s Cutting Edge',
      detail: `${fluteIssues.join(' • ')}. The smooth shaft could rub against your board.`,
      fixAction: 'fix_flute_depth',
      fixLabel: 'Adjust Depth to Fit Bit Safely',
    });
  } else {
    checks.push({
      code: 'FLUTE_OK',
      severity: 'pass',
      title: 'Bit Reach & Cutting Depth Safe',
      detail: `Deepest cut (${(-minZ).toFixed(1)}mm) stays safely within the bit’s cutting flutes.`,
    });
  }

  // Stock thickness margin
  if (-minZ > stock.thickness_mm - 1.5) {
    checks.push({
      code: 'SPOILBOARD_DEEP',
      severity: -minZ > stock.thickness_mm + 0.1 ? 'fail' : 'warn',
      title: -minZ > stock.thickness_mm + 0.1 ? 'Cut Goes Straight Through Board Into Table!' : 'Very Thin Wood Remaining at Bottom',
      detail: `Deepest cut (${(-minZ).toFixed(1)}mm) leaves less than 1.5mm on your ${stock.thickness_mm}mm thick board.`,
      fixAction: 'fix_stock_thickness',
      fixLabel: 'Keep Safe 3mm Solid Base',
    });
  } else {
    const rem = Math.max(0, stock.thickness_mm + minZ);
    checks.push({
      code: 'STOCK_OK',
      severity: 'pass',
      title: 'Solid Board Base Remaining',
      detail: `${rem.toFixed(1)}mm of solid material stays underneath your deepest carved point.`,
    });
  }

  return checks;
}

function transformOrigin(x: number, y: number, z: number, stock: Stock): [number, number, number] {
  if (stock.origin === 'top_center') return [x - stock.width_mm * 0.5, y - stock.height_mm * 0.5, z];
  if (stock.origin === 'spoilboard_bottom_left') return [x, y, z + stock.thickness_mm];
  return [x, y, z];
}

/** Strips CR/LF, control characters, and parentheses so untrusted names can NEVER inject G-code blocks. */
function sanitizeGcodeComment(raw: string): string {
  return raw
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function postProcessGcode(
  projectName: string,
  toolpaths: Toolpath[],
  stock: Stock,
  dialect: PostDialect,
  machine?: MachineProfile,
): string {
  const safeName = sanitizeGcodeComment(projectName) || 'CarveForge Job';
  const lines: string[] = [];
  const usesPercent = dialect === 'linux_cnc' || dialect === 'haas_fanuc';
  const supportsM6 = dialect !== 'grbl';

  if (usesPercent) {
    lines.push('%');
    if (dialect === 'haas_fanuc') lines.push(`O0100 (${safeName})`);
  }

  lines.push('(Generated by CarveForge Open-Source CNC Studio — MIT License)');
  lines.push(`(Project: ${safeName})`);
  lines.push(`(Post-Processor: ${POST_DIALECT_LABELS[dialect]})`);
  lines.push(`(Stock: ${stock.width_mm} x ${stock.height_mm} x ${stock.thickness_mm} mm | Origin: ${stock.origin})`);
  lines.push('G90 G21 G17');
  if (dialect !== 'grbl' && dialect !== 'masso') lines.push('G54');

  const safeZ =
    stock.origin === 'spoilboard_bottom_left' ? stock.thickness_mm + stock.safe_z_mm : stock.safe_z_mm;

  toolpaths.forEach((tp, idx) => {
    const safeOp = sanitizeGcodeComment(tp.name);
    const safeTool = sanitizeGcodeComment(tp.tool.name);
    const clampedRpm = machine
      ? Math.round(Math.min(machine.max_spindle_rpm, Math.max(machine.min_spindle_rpm, tp.rpm)))
      : Math.round(tp.rpm);
    lines.push('');
    lines.push(`(--- Op ${idx + 1}: ${safeOp} | T${tp.tool.tool_number}: ${safeTool} ---)`);
    lines.push(`G0 Z${safeZ.toFixed(3)}`);
    if (supportsM6) {
      lines.push(`T${tp.tool.tool_number} M6`);
      if (dialect === 'haas_fanuc' || dialect === 'linux_cnc' || dialect === 'centroid_acorn') {
        lines.push(`G43 H${tp.tool.tool_number}`);
      }
    } else if (idx > 0) {
      lines.push('M5');
      lines.push(`(MANUAL TOOL CHANGE TO T${tp.tool.tool_number}: ${safeTool})`);
      lines.push('M0');
    }
    lines.push(`M3 S${clampedRpm}`);
    // Fanuc/Haas G4 P takes integer milliseconds (decimal P2.0 triggers a Fanuc alarm!)
    lines.push(
      dialect === 'haas_fanuc'
        ? 'G4 P2000 (Spindle spin-up dwell 2s)'
        : 'G4 P2.0 (Spindle spin-up dwell)',
    );

    let lastFeed: number | null = null;
    for (const m of tp.moves) {
      const [tx, ty, tz] = transformOrigin(m.x, m.y, m.z, stock);
      if (m.kind === 'rapid' || m.kind === 'retract') {
        lines.push(`G0 X${tx.toFixed(3)} Y${ty.toFixed(3)} Z${tz.toFixed(3)}`);
      } else {
        const rf = Math.round(m.feed_mm_min * 10) / 10;
        if (lastFeed !== rf) {
          lines.push(`G1 X${tx.toFixed(3)} Y${ty.toFixed(3)} Z${tz.toFixed(3)} F${rf.toFixed(1)}`);
          lastFeed = rf;
        } else {
          lines.push(`G1 X${tx.toFixed(3)} Y${ty.toFixed(3)} Z${tz.toFixed(3)}`);
        }
      }
    }
    lines.push(`G0 Z${safeZ.toFixed(3)}`);
  });

  lines.push('');
  lines.push('M5 (Spindle Off)');
  lines.push(`G0 Z${safeZ.toFixed(3)}`);
  if (dialect === 'haas_fanuc') {
    lines.push('G53 G0 Z0.');
    lines.push('M30');
    lines.push('%');
  } else if (dialect === 'linux_cnc') {
    lines.push('M2');
    lines.push('%');
  } else {
    lines.push('M30');
  }
  return lines.join('\n');
}

export interface PerToolGcodeFile {
  filename: string;
  opName: string;
  toolLabel: string;
  toolNumber: number;
  gcode: string;
}

/** Splits multi-tool jobs into separate `.nc` files per tool (the gold standard for GRBL/hobby routers so you can safely re-zero Z between bit swaps!). */
export function postProcessPerToolFiles(
  projectName: string,
  toolpaths: Toolpath[],
  stock: Stock,
  dialect: PostDialect,
  machine?: MachineProfile,
): PerToolGcodeFile[] {
  const baseSlug = sanitizeGcodeComment(projectName).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'carveforge';
  const ext = dialect === 'linux_cnc' ? 'ngc' : dialect === 'mach34' ? 'tap' : 'nc';

  return toolpaths.map((tp, idx) => {
    const opSlug = tp.operation.replace(/[^a-z0-9]+/g, '_');
    const filename = `${String(idx + 1).padStart(2, '0')}_${baseSlug}_${opSlug}_T${tp.tool.tool_number}.${ext}`;
    return {
      filename,
      opName: tp.name,
      toolLabel: `T${tp.tool.tool_number}: ${tp.tool.name.split('—')[0].trim()}`,
      toolNumber: tp.tool.tool_number,
      gcode: postProcessGcode(`${projectName} — ${tp.name}`, [tp], stock, dialect, machine),
    };
  });
}

export function generateSetupSheetMarkdown(
  projectName: string,
  toolpaths: Toolpath[],
  stock: Stock,
  dialect: PostDialect,
): string {
  const totalSec = toolpaths.reduce((a, b) => a + b.estimated_seconds, 0);
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  const rows = toolpaths.map((tp, i) => {
    const m = Math.floor(tp.estimated_seconds / 60);
    const s = Math.round(tp.estimated_seconds % 60);
    return `| ${i + 1} | ${tp.name} | T${tp.tool.tool_number} — ${tp.tool.name} | ${tp.rpm} | ${m}m ${String(s).padStart(2, '0')}s | ${tp.rest_savings_pct}% |`;
  });

  return [
    `# CarveForge Job Setup Sheet — ${projectName}`,
    '',
    `- **Controller Post:** ${POST_DIALECT_LABELS[dialect]}`,
    `- **Stock:** ${stock.width_mm} × ${stock.height_mm} × ${stock.thickness_mm} mm (${stock.material_id})`,
    `- **WCS Origin:** \`${stock.origin}\``,
    `- **Safe Z:** ${stock.safe_z_mm} mm`,
    `- **Total Est. Runtime:** ${mins}m ${String(secs).padStart(2, '0')}s`,
    '',
    '## Operations & Tools',
    '| # | Operation | Tool | RPM | Est. Time | Rest Saved |',
    '| :-: | :--- | :--- | :-: | :-: | :-: |',
    ...rows,
  ].join('\n');
}
