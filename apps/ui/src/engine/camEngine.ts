import { buildSvgOperation } from './svgToolpaths';
import {
  POST_DIALECT_LABELS,
  computeSvgBoardRect,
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

/**
 * Adaptive drop-cutter refinement (as in OpenCAMLib's adaptive path drop-cutter): pushes a cut from (x0,y0,z0) to
 * (x1,y1,z1), inserting points until the straight move stays within `underTol` above convex bumps (anti-gouge) AND
 * within `overTol` of concave folds/feather creases (anti-bridging, eliminating periodic diagonal crease jaggies!).
 */
function pushRefinedCut(
  moves: ToolpathMove[],
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  safeZ: (x: number, y: number) => number,
  feed: number,
  underTol = 0.005,
  overTol = Infinity,
  depth = 0,
): void {
  const segLen = Math.hypot(x1 - x0, y1 - y0);
  if (depth >= 10 || segLen <= 0.01) {
    moves.push({ kind: 'cut', x: x1, y: y1, z: z1, feed_mm_min: feed });
    return;
  }
  const mx = (x0 + x1) * 0.5;
  const my = (y0 + y1) * 0.5;
  const midChord = (z0 + z1) * 0.5;
  const zm = safeZ(mx, my);
  let below = midChord < zm - underTol;
  let above = overTol < Infinity && midChord > zm + overTol;
  // On longer segments (> 0.65mm), also probe quarter points so narrow ridges/creases cannot hide off-center;
  // on already-short production segments (<= 0.65mm), the midpoint check is 3x faster and reuses `zm` directly!
  if (!below && segLen > 0.65) {
    const q1z = safeZ(x0 + (x1 - x0) * 0.25, y0 + (y1 - y0) * 0.25);
    const q1c = z0 + (z1 - z0) * 0.25;
    if (q1c < q1z - underTol) {
      below = true;
    } else {
      if (overTol < Infinity && q1c > q1z + overTol) above = true;
      const q3z = safeZ(x0 + (x1 - x0) * 0.75, y0 + (y1 - y0) * 0.75);
      const q3c = z0 + (z1 - z0) * 0.75;
      if (q3c < q3z - underTol) below = true;
      else if (overTol < Infinity && q3c > q3z + overTol) above = true;
    }
  }
  if ((below && segLen > 0.01) || (above && segLen > 0.08)) {
    pushRefinedCut(moves, x0, y0, z0, mx, my, zm, safeZ, feed, underTol, overTol, depth + 1);
    pushRefinedCut(moves, mx, my, zm, x1, y1, z1, safeZ, feed, underTol, overTol, depth + 1);
    return;
  }
  moves.push({ kind: 'cut', x: x1, y: y1, z: z1, feed_mm_min: feed });
}

function buildKernel(
  tool: Tool,
  dxMm: number,
  dyMm: number,
  conservative = false,
  maxReachZ = Infinity,
): Array<[number, number, number]> {
  const rMax = tool.diameter_mm * 0.5;
  // Never artificially cap cutter radius — large bits on small boards must keep their full physical geometry!
  // In conservative drop-cutter mode, use an ISOTROPIC circular pad of max(dx, dy) (NOT an axis-aligned 3x3 square box!)
  // so vertical X/Y walls stay 100% collision-free while 45° diagonal folds & feather creases avoid square-corner stair-stepping!
  const radialPad = conservative ? Math.max(dxMm, dyMm) : 0;
  const rx = Math.ceil((rMax + radialPad) / Math.max(1e-4, dxMm));
  const ry = Math.ceil((rMax + radialPad) / Math.max(1e-4, dyMm));
  const offsets: Array<[number, number, number]> = [];
  for (let oy = -ry; oy <= ry; oy++) {
    for (let ox = -rx; ox <= rx; ox++) {
      const dist = Math.max(0, Math.hypot(ox * dxMm, oy * dyMm) - radialPad);
      const kh = toolProfileHeightAtRadius(tool, dist);
      // Any cone/shank height strictly above maxCarveDepth can never touch stock (data <= 0, maxZ >= minZ):
      // pruning it gives ~4x speedup on tapered ball noses with mathematically bit-for-bit identical clearance!
      if (kh !== null && kh <= maxReachZ) offsets.push([ox, oy, kh]);
    }
  }
  if (offsets.length === 0) offsets.push([0, 0, 0]);
  return offsets;
}

/**
 * Conservative max-pooling heightfield downsample for roughing: every coarse cell takes the maximum Z of all
 * overlapping fine pixels so roughing NEVER gouges a sharp fine ridge while running ~40x faster on 1024px reliefs!
 */
function downsampleMaxHeightfield(hf: Heightfield, maxDim: number): Heightfield {
  const maxSide = Math.max(hf.width, hf.height);
  if (maxSide <= maxDim) return hf;
  const scale = maxDim / maxSide;
  const tw = Math.max(48, Math.round(hf.width * scale));
  const th = Math.max(48, Math.round(hf.height * scale));
  const out = new Float32Array(tw * th);
  const sw = hf.width;
  const sh = hf.height;
  const src = hf.data;
  const rx = (sw - 1) / Math.max(1, tw - 1);
  const ry = (sh - 1) / Math.max(1, th - 1);
  for (let y = 0; y < th; y++) {
    const sy0 = Math.max(0, Math.floor((y - 0.5) * ry));
    const sy1 = Math.min(sh - 1, Math.ceil((y + 0.5) * ry));
    const dstRow = y * tw;
    for (let x = 0; x < tw; x++) {
      const sx0 = Math.max(0, Math.floor((x - 0.5) * rx));
      const sx1 = Math.min(sw - 1, Math.ceil((x + 0.5) * rx));
      let hi = -Infinity;
      for (let sy = sy0; sy <= sy1; sy++) {
        const sRow = sy * sw;
        for (let sx = sx0; sx <= sx1; sx++) {
          const v = src[sRow + sx];
          if (v > hi) hi = v;
        }
      }
      out[dstRow + x] = hi === -Infinity ? 0 : hi;
    }
  }
  return { width: tw, height: th, size_x_mm: hf.size_x_mm, size_y_mm: hf.size_y_mm, data: out };
}

/**
 * True continuous sub-pixel drop-cutter evaluator (trig-free, depth-pruned):
 * evaluates the exact physical cutter contact against `reliefZ` at ANY continuous `(xMm, yMm)` coordinate.
 * Eliminates bilinear V-cusp smearing & square-grid stair-stepping along 45° diagonal folds and feather creases!
 */
function makeExactDropCutter(reliefZ: Heightfield, tool: Tool): (xMm: number, yMm: number) => number {
  const { width: w, height: h, size_x_mm, size_y_mm, data } = reliefZ;
  const dx = size_x_mm / Math.max(1, w - 1);
  const dy = size_y_mm / Math.max(1, h - 1);
  const invDx = 1 / Math.max(1e-6, dx);
  const invDy = 1 / Math.max(1e-6, dy);

  let minZ = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] < minZ) minZ = data[i];
  }
  const maxReachZ = -minZ + 0.25;
  const bigR = tool.diameter_mm * 0.5;
  const fluteLen = Math.max(0, tool.flute_length_mm);

  // Precompute trig-free cutter constants + depth-pruned effective contact radius rEff
  const kind = tool.kind;
  let rEff = bigR;
  let kType = 0; // 0=flat, 1=ball, 2=bull, 3=vbit, 4=tbn
  let bigRSq = bigR * bigR;
  let flatR = 0;
  let flatRSq = 0;
  let rc = 0;
  let rcSq = 0;
  let invTanHalf = 0;
  let rt = 0;
  let rtSq = 0;
  let rT = 0;
  let rTSq = 0;
  let hT = 0;
  let invTanA = 0;

  if (kind.kind === 'ball_nose') {
    kType = 1;
  } else if (kind.kind === 'bull_nose') {
    kType = 2;
    rc = Math.min(bigR, Math.max(0, kind.corner_radius_mm));
    rcSq = rc * rc;
    flatR = bigR - rc;
    flatRSq = flatR * flatR;
  } else if (kind.kind === 'v_bit') {
    kType = 3;
    const half = Math.max(1e-3, (kind.included_angle_deg * 0.5 * Math.PI) / 180);
    const tanHalf = Math.tan(half);
    invTanHalf = 1 / tanHalf;
    rEff = Math.min(bigR, maxReachZ * tanHalf);
  } else if (kind.kind === 'tapered_ball_nose') {
    kType = 4;
    rt = Math.max(1e-6, kind.tip_radius_mm);
    rtSq = rt * rt;
    const a = Math.max(1e-4, (kind.side_angle_deg * Math.PI) / 180);
    const tanA = Math.tan(a);
    invTanA = 1 / tanA;
    rT = Math.min(bigR, rt * Math.cos(a));
    rTSq = rT * rT;
    hT = rt - Math.sqrt(Math.max(0, rtSq - rTSq));
    if (maxReachZ <= hT) {
      rEff = Math.min(bigR, Math.sqrt(Math.max(0, rtSq - (rt - maxReachZ) * (rt - maxReachZ))));
    } else {
      rEff = Math.min(bigR, rT + (maxReachZ - hT) * tanA);
    }
  }
  // Isotropic radial half-cell guard (0.5 * max(dx, dy)) protects 90° vertical step cliffs against
  // sub-pixel sampling discrepancy between the relief grid and the independent verifier without square-grid jaggies!
  const subCellPad = 0.5 * Math.max(dx, dy);
  const rSearch = rEff + subCellPad;
  const rSearchSq = (rSearch + 1e-6) * (rSearch + 1e-6);
  const wMax = w - 1;
  const hMax = h - 1;

  return (xMm: number, yMm: number): number => {
    // Always protect the interpolated surface right under the cutter tip
    let maxZ = sampleHf(reliefZ, xMm, yMm);
    let ix0 = Math.floor((xMm - rSearch) * invDx);
    let ix1 = Math.ceil((xMm + rSearch) * invDx);
    let iy0 = Math.floor((yMm - rSearch) * invDy);
    let iy1 = Math.ceil((yMm + rSearch) * invDy);
    if (ix0 < 0) ix0 = 0;
    if (ix1 > wMax) ix1 = wMax;
    if (iy0 < 0) iy0 = 0;
    if (iy1 > hMax) iy1 = hMax;

    for (let sy = iy0; sy <= iy1; sy++) {
      const rdy = sy * dy - yMm;
      const rdy2 = rdy * rdy;
      const row = sy * w;
      for (let sx = ix0; sx <= ix1; sx++) {
        // Since cutter height kh >= 0 everywhere, any relief pixel with z <= maxZ can NEVER raise maxZ:
        // skipping it before distance/sqrt gives ~5-8x speedup with mathematically bit-for-bit identical output!
        const dz = data[row + sx];
        if (dz <= maxZ) continue;
        const rdx = sx * dx - xMm;
        const r2 = rdx * rdx + rdy2;
        if (r2 > rSearchSq) continue;
        const rRaw = Math.sqrt(r2);
        const rAdj = rRaw > subCellPad ? rRaw - subCellPad : 0;
        const rAdj2 = rAdj * rAdj;
        let kh = 0;
        if (kType === 1) {
          kh = bigR - Math.sqrt(Math.max(0, bigRSq - rAdj2));
        } else if (kType === 2) {
          if (rAdj2 > flatRSq) {
            const d = rAdj - flatR;
            kh = rc - Math.sqrt(Math.max(0, rcSq - d * d));
          }
        } else if (kType === 3) {
          kh = rAdj * invTanHalf;
        } else if (kType === 4) {
          if (rAdj2 <= rTSq) {
            kh = rt - Math.sqrt(Math.max(0, rtSq - rAdj2));
          } else {
            kh = hT + (rAdj - rT) * invTanA;
          }
        }
        if (kh > fluteLen) kh = fluteLen;
        const cand = dz - kh;
        if (cand > maxZ) maxZ = cand;
      }
    }
    return maxZ > 0 ? 0 : maxZ;
  };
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
  let minZ = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] < minZ) minZ = data[i];
  }
  const maxReachZ = -minZ + 0.5;
  const kernel = buildKernel(tool, dx, dy, true, maxReachZ);
  const kLen = kernel.length;
  const kOx = new Int32Array(kLen);
  const kOy = new Int32Array(kLen);
  const kH = new Float32Array(kLen);
  for (let k = 0; k < kLen; k++) {
    kOx[k] = kernel[k][0];
    kOy[k] = kernel[k][1];
    kH[k] = kernel[k][2];
  }

  const out = new Float32Array(w * h);
  const wMax = w - 1;
  const hMax = h - 1;

  for (let y = 0; y < h; y++) {
    const outRow = y * w;
    for (let x = 0; x < w; x++) {
      let maxZ = -Infinity;
      for (let k = 0; k < kLen; k++) {
        let sx = x + kOx[k];
        if (sx < 0) sx = 0;
        else if (sx > wMax) sx = wMax;
        let sy = y + kOy[k];
        if (sy < 0) sy = 0;
        else if (sy > hMax) sy = hMax;
        const cand = data[sy * w + sx] - kH[k];
        if (cand > maxZ) maxZ = cand;
      }
      const z = maxZ + allowanceMm;
      out[outRow + x] = z > 0 ? 0 : z;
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
  // One-sided: a chord that passes BELOW a dropped point would cut into the design, so that is held to 0.002 mm
  // (the chord may still pass up to tolMm above points, which only leaves a hair of material).
  let worstUnder = 0;
  let underIdx = start;
  const lenXY = Math.hypot(b.x - a.x, b.y - a.y);
  if (lenXY > 1e-9) {
    for (let i = start + 1; i < end; i++) {
      const t = Math.max(0, Math.min(1, ((pts[i].x - a.x) * (b.x - a.x) + (pts[i].y - a.y) * (b.y - a.y)) / (lenXY * lenXY)));
      const under = pts[i].z - (a.z + (b.z - a.z) * t);
      if (under > worstUnder) {
        worstUnder = under;
        underIdx = i;
      }
    }
  }
  if (worstUnder > 0.002) {
    maxDist = Infinity;
    splitIdx = underIdx;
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
  /** When true alongside enableRestMachining, roughing clears flat floors to 0mm Z-skin (still wall-safe!) so fine finishing skips flat backgrounds cleanly. */
  restClearFlatFloor?: boolean;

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
  /** Optional production CAM grid resolution cap (default 420; e.g. 768 or 1024 for fine 3D reliefs). */
  productionGridMax?: number;
  /** Skip expensive JS `simulateSweptSurface` for `finalSurface` when caller uses Rust G-code simulation or only exports G-code. */
  skipFinalSurfaceSim?: boolean;
}

/** Lowers the preview surface along the given moves with the tool's real profile (what the cut will look like). */
function stampMovesOnSurface(surface: Heightfield, moves: ToolpathMove[], tool: Tool): void {
  const { width: W, height: H, size_x_mm: sx, size_y_mm: sy, data } = surface;
  const dx = sx / Math.max(1, W - 1);
  const dy = sy / Math.max(1, H - 1);
  const invDx = 1 / Math.max(1e-6, dx);
  const invDy = 1 / Math.max(1e-6, dy);
  const R = tool.diameter_mm * 0.5;
  const RSq = R * R;
  const fluteLen = Math.max(0, tool.flute_length_mm);
  const stepMm = Math.min(dx, dy) * 0.5;

  // Precompute trig-free cutter constants + exact depth-pruned contact radius so shallow V-bit/ball cuts skip air cells!
  const k = tool.kind;
  let kType = 0; // 0=flat, 1=ball, 2=bull, 3=vbit, 4=tbn
  let tanHalf = 0, invTanHalf = 0;
  let flatR = 0, flatRSq = 0, rc = 0, rcSq = 0;
  let rt = 0, rtSq = 0, rT = 0, rTSq = 0, hT = 0, tanA = 0, invTanA = 0;
  if (k.kind === 'ball_nose') {
    kType = 1;
  } else if (k.kind === 'bull_nose') {
    kType = 2;
    rc = Math.max(0, Math.min(R, k.corner_radius_mm));
    rcSq = rc * rc;
    flatR = Math.max(0, R - rc);
    flatRSq = flatR * flatR;
  } else if (k.kind === 'v_bit') {
    kType = 3;
    const half = Math.max(0.05, ((k.included_angle_deg * 0.5) * Math.PI) / 180);
    tanHalf = Math.tan(half);
    invTanHalf = 1 / tanHalf;
  } else if (k.kind === 'tapered_ball_nose') {
    kType = 4;
    rt = Math.max(0.05, Math.min(R, k.tip_radius_mm));
    rtSq = rt * rt;
    const a = (k.side_angle_deg * Math.PI) / 180;
    tanA = Math.max(1e-4, Math.tan(a));
    invTanA = 1 / tanA;
    rT = Math.min(R, rt * Math.cos(a));
    rTSq = rT * rT;
    hT = rt * (1 - Math.sin(a));
  }

  let prev: ToolpathMove | null = null;
  for (let mIdx = 0; mIdx < moves.length; mIdx++) {
    const mv = moves[mIdx];
    if (prev && (mv.kind === 'cut' || mv.kind === 'plunge') && (prev.z < 0 || mv.z < 0)) {
      const len = Math.hypot(mv.x - prev.x, mv.y - prev.y);
      const n = Math.max(1, Math.ceil(len / stepMm));
      for (let s = 0; s <= n; s++) {
        const t = s / n;
        const x = prev.x + (mv.x - prev.x) * t;
        const y = prev.y + (mv.y - prev.y) * t;
        const z = prev.z + (mv.z - prev.z) * t;
        if (z >= 0) continue;
        const depth = -z;
        let activeR = R;
        if (kType === 3) {
          activeR = Math.min(R, depth * tanHalf);
        } else if (kType === 1 && depth < R) {
          activeR = Math.sqrt(Math.max(0, RSq - (R - depth) * (R - depth)));
        } else if (kType === 4) {
          activeR =
            depth <= hT
              ? Math.min(R, Math.sqrt(Math.max(0, rtSq - (rt - depth) * (rt - depth))))
              : Math.min(R, rT + (depth - hT) * tanA);
        }
        const activeRSq = (activeR + 1e-6) * (activeR + 1e-6);
        const ci = Math.round(x * invDx);
        const cj = Math.round(y * invDy);
        const ri = Math.ceil(activeR * invDx) + 1;
        const rj = Math.ceil(activeR * invDy) + 1;
        const j0 = cj - rj > 0 ? cj - rj : 0;
        const j1 = cj + rj < H - 1 ? cj + rj : H - 1;
        const i0 = ci - ri > 0 ? ci - ri : 0;
        const i1 = ci + ri < W - 1 ? ci + ri : W - 1;
        for (let j = j0; j <= j1; j++) {
          const rdy = j * dy - y;
          const rdy2 = rdy * rdy;
          const row = j * W;
          for (let i = i0; i <= i1; i++) {
            const rdx = i * dx - x;
            const r2 = rdx * rdx + rdy2;
            if (r2 > activeRSq) continue;
            let h = 0;
            if (kType === 1) {
              h = R - Math.sqrt(Math.max(0, RSq - r2));
            } else if (kType === 2) {
              if (r2 > flatRSq) {
                const d = Math.sqrt(r2) - flatR;
                h = rc - Math.sqrt(Math.max(0, rcSq - d * d));
              }
            } else if (kType === 3) {
              h = Math.sqrt(r2) * invTanHalf;
            } else if (kType === 4) {
              if (r2 <= rTSq) h = rt - Math.sqrt(Math.max(0, rtSq - r2));
              else h = Math.min(fluteLen, hT + (Math.sqrt(r2) - rT) * invTanA);
            }
            const cand = z + h;
            const idx = row + i;
            if (cand < data[idx]) data[idx] = cand;
          }
        }
      }
    }
    prev = mv;
  }
}

/**
 * Direct 2D SVG carving (profile / pocket / V-carve). Geometry lives in svgToolpaths.ts (Clipper offsets, Voronoi
 * medial axis); this wrapper maps the design onto the board, stamps the preview and reports geometry warnings.
 */
function runDirectSvgCarve(
  svgDoc: SvgVectorDocument,
  cfg: SvgCarveConfig,
  tool: Tool,
  feeds: FeedRecommendation,
  stock: Stock,
  surface: Heightfield,
): { toolpath: Toolpath; warnings: string[] } {
  const { ox, oy, iw, ih } = computeSvgBoardRect(svgDoc, stock.width_mm, stock.height_mm, cfg.marginMm);
  const depth = Math.max(0.5, Math.min(cfg.cutDepthMm, stock.thickness_mm));
  const stepdown = Math.max(0.6, feeds.stepdown_mm);
  const toBoard = (nx: number, ny: number): [number, number] => [ox + nx * iw, oy + ny * ih];
  const pxSizeMm = Math.max(iw / Math.max(1, svgDoc.maskWidth - 1), ih / Math.max(1, svgDoc.maskHeight - 1));

  const op = buildSvgOperation(svgDoc, cfg, tool, feeds, stock, toBoard, pxSizeMm, depth, stepdown);
  stampMovesOnSurface(surface, op.moves, tool);
  const kind = cfg.mode === 'pocket' ? '2d_pocket' : cfg.mode === 'v_carve' ? '2d_vcarve' : '2d_profile';
  const label = cfg.mode === 'pocket' ? 'Pocket' : cfg.mode === 'v_carve' ? 'V-Carve' : 'Profile';
  return {
    toolpath: finalizeToolpath({
      id: `op-svg-${cfg.mode}`,
      name: `SVG ${label} (${svgDoc.name})`,
      operation: kind,
      tool,
      rpm: feeds.rpm,
      moves: op.moves,
      estimated_seconds: 0,
      cutting_distance_mm: 0,
      rapid_distance_mm: 0,
      rest_savings_pct: 0,
      bounds_min: [0, 0, 0],
      bounds_max: [0, 0, 0],
    }),
    warnings: op.warnings,
  };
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
  // Pure 2.5D SVG jobs keep crisp 512px simulated surface; full-res production 3D CAM runs at productionGridMax (default 420px; 220px fast interactive preview)
  const isPureSvg = Boolean(cfg.svgDoc && cfg.svgCarve?.enabled && !cfg.enableRoughing && !cfg.enableFinishing);
  const camMax = isPureSvg ? 512 : cfg.fullResProduction ? Math.max(220, Math.min(1024, cfg.productionGridMax ?? 420)) : 220;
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

  // 1. 3D Z-Level Roughing (uses conservative max-pooled <=320px grid: mathematically gouge-free & ~40x faster on 1024px reliefs!)
  if (cfg.enableRoughing) {
    const roughRelief = downsampleMaxHeightfield(reliefZ, 320);
    const effectiveRoughAllowance =
      cfg.enableRestMachining && cfg.restClearFlatFloor ? 0 : cfg.roughAllowanceMm;
    const cl = computeDropCutterSurface(roughRelief, cfg.roughTool, effectiveRoughAllowance);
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
      const ys: number[] = [];
      for (let y = y0; y <= y1 + 1e-5; y += stepover) ys.push(Math.min(y1, y));
      if (ys.length === 0 || y1 - ys[ys.length - 1] > 0.15) ys.push(y1);
      for (let rowIdx = 0; rowIdx < ys.length; rowIdx++) {
        const y = ys[rowIdx];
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

    // Sweep the ACTUAL roughing moves on the <=320px roughing grid for fast, honest Rest Machining & 3D simulation
    roughSurface = simulateToolpathSweptSurface(roughRelief, roughTp.moves, cfg.roughTool);
    finalSurface = roughSurface;
  }

  // 2. 3D Relief Finishing (+ Optional Automatic Rest Machining!)
  if (cfg.enableFinishing) {
    // Production finishing uses true continuous sub-pixel drop-cutter directly on `reliefZ` (zero bilinear V-cusp smearing
    // along diagonal feather creases & folds, zero 1024x1024 cl pre-pass!); fast interactive preview keeps precomputed 220px `cl`.
    const cl =
      cfg.fullResProduction && cfg.skipFinalSurfaceSim
        ? null
        : computeDropCutterSurface(reliefZ, cfg.finishTool, 0);
    const exactDrop = cfg.fullResProduction ? makeExactDropCutter(reliefZ, cfg.finishTool) : null;
    const tipD = effectiveTipDiameter(cfg.finishTool);
    const dxFin = reliefZ.size_x_mm / Math.max(1, reliefZ.width - 1);
    // Physical stepover (e.g. 0.13mm for tapered ball nose) vs fast viewport preview stride
    const physicalStepover = Math.max(0.12, tipD * (cfg.finishStepoverPct / 100));
    const stepover = cfg.fullResProduction ? physicalStepover : Math.max(0.8, physicalStepover);
    // Tight production along-line sampling + two-sided concave refinement eliminates diagonal fold/feather crease jaggies!
    const sampleStep = cfg.fullResProduction
      ? Math.max(0.2, Math.min(0.45, Math.max(dxFin, tipD * 0.35)))
      : Math.max(0.8, Math.min(2.2, tipD * 1.2));
    const concaveRefinementTol = cfg.fullResProduction ? 0.02 : Infinity;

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

    const minSkipGapMm = Math.max(8, cfg.finishTool.diameter_mm * 2.0);
    const minSkipSamples = Math.max(2, Math.ceil(minSkipGapMm / sampleStep));
    // Stay in-cut along `clSafe` (G1 feed, collision-free) when stepping around a curved silhouette contour
    // between adjacent raster rows; only retract to safe_z when jumping across a wide disconnected gap!
    const maxContinuousStepMm = Math.max(12, stepover * 12, sampleStep * 4);
    const skimZ = Math.min(stock.safe_z_mm, 1.5);
    const clSafe = exactDrop ?? ((px: number, py: number) => sampleHf(cl!, px, py));

    let inCut = false;
    let lastPt: [number, number] = [0, 0];
    let lastZ = 0;

    for (let v = -half; v <= half; v += stepover, lineIdx++) {
      const rev = lineIdx % 2 === 1;
      const n = Math.max(4, Math.ceil(diag / sampleStep));

      // Collect inside-board samples along this raster line so we can trim flat ends & bridge tiny gaps
      // (avoids pointless retract+rapid+slow-plunge cycles that would actually ADD time!)
      const rowPts: Array<{ x: number; y: number; needsCut: boolean }> = [];
      for (let i = 0; i <= n; i++) {
        const frac = i / n;
        const u = rev ? half - frac * diag : -half + frac * diag;
        const x = cx + u * cosA - v * sinA;
        const y = cy + u * sinA + v * cosA;
        if (x < 0 || x > sx || y < 0 || y > sy) continue;

        totalSamples++;
        let needsCut = true;
        if (cfg.enableRestMachining) {
          const prevZ = roughSurface ? sampleHf(roughSurface, x, y) : 0;
          const targetZ = sampleHf(reliefZ, x, y);
          needsCut = prevZ - targetZ > Math.max(0.08, cfg.restThresholdMm);
        }
        rowPts.push({ x, y, needsCut });
      }

      if (cfg.enableRestMachining && rowPts.length > 0) {
        // 1. Bridge short interior false gaps where retract+plunge would cost MORE time than staying in the cut
        let idx = 0;
        while (idx < rowPts.length && !rowPts[idx].needsCut) idx++;
        while (idx < rowPts.length) {
          while (idx < rowPts.length && rowPts[idx].needsCut) idx++;
          const gapStart = idx;
          while (idx < rowPts.length && !rowPts[idx].needsCut) idx++;
          const gapEnd = idx;
          if (gapEnd < rowPts.length && gapEnd - gapStart < minSkipSamples) {
            for (let g = gapStart; g < gapEnd; g++) rowPts[g].needsCut = true;
          }
        }
        // 2. Suppress tiny isolated edge-scallop specks (< 2.5mm wide) at the extreme board perimeter
        //    so Rest Machining never ping-pongs 100mm+ across the board chasing roughing stepover cusps!
        const minIslandSamples = Math.max(2, Math.ceil(2.5 / sampleStep));
        const edgeBand = cfg.roughTool.diameter_mm * 0.6;
        idx = 0;
        while (idx < rowPts.length) {
          while (idx < rowPts.length && !rowPts[idx].needsCut) idx++;
          const runStart = idx;
          while (idx < rowPts.length && rowPts[idx].needsCut) idx++;
          const runEnd = idx;
          if (runEnd > runStart && runEnd - runStart < minIslandSamples) {
            const nearEdge = rowPts.slice(runStart, runEnd).every(
              (p) => p.x <= edgeBand || p.x >= sx - edgeBand || p.y <= edgeBand || p.y >= sy - edgeBand,
            );
            if (nearEdge) {
              for (let k = runStart; k < runEnd; k++) rowPts[k].needsCut = false;
            }
          }
        }
      }

      for (let i = 0; i < rowPts.length; i++) {
        const { x, y, needsCut } = rowPts[i];
        if (!needsCut) {
          skippedSamples++;
          // Defer retract until we see where the next cut point is: if the next raster row's
          // contour edge is right next door (<= maxContinuousStepMm), we step over cleanly with ZERO plunge penalty!
          continue;
        }

        const z = clSafe(x, y);
        if (inCut && Math.hypot(x - lastPt[0], y - lastPt[1]) > maxContinuousStepMm) {
          // Non-adjacent jump (e.g. across a skipped Rest region or disconnected island): retract cleanly first!
          moves.push({ kind: 'retract', x: lastPt[0], y: lastPt[1], z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
          inCut = false;
        }

        if (!inCut) {
          moves.push({ kind: 'rapid', x, y, z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
          if (skimZ < stock.safe_z_mm - 0.1 && skimZ > z + 0.1) {
            moves.push({ kind: 'rapid', x, y, z: skimZ, feed_mm_min: cfg.finishFeed });
          }
          moves.push({ kind: 'plunge', x, y, z, feed_mm_min: cfg.finishPlunge });
          inCut = true;
        } else {
          pushRefinedCut(moves, lastPt[0], lastPt[1], lastZ, x, y, z, clSafe, cfg.finishFeed, 0.005, concaveRefinementTol);
        }
        lastPt = [x, y];
        lastZ = z;
      }
    }

    if (inCut) {
      moves.push({ kind: 'retract', x: lastPt[0], y: lastPt[1], z: stock.safe_z_mm, feed_mm_min: cfg.finishFeed });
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

    if (!cfg.skipFinalSurfaceSim && cl) {
      finalSurface = simulateSweptSurface(cl, cfg.finishTool);
    }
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

  const svgWarnings: string[] = [];
  // 4. Optional Direct 2.5D SVG Vector Carving (Profile / Pocket / V-Carve — zero STL!)
  if (cfg.svgDoc && cfg.svgCarve?.enabled && cfg.svgTool && cfg.svgFeeds) {
    const svg = runDirectSvgCarve(cfg.svgDoc, cfg.svgCarve, cfg.svgTool, cfg.svgFeeds, stock, finalSurface);
    toolpaths.push(svg.toolpath); // kept even when empty so preflight can explain why (e.g. wrong bit)
    svgWarnings.push(...svg.warnings);
  }

  const preflight = runPreflightAudit(toolpaths, stock, machine, clamps);
  const emptySvg = toolpaths.find((tp) => tp.id.startsWith('op-svg-') && tp.moves.length === 0);
  if (emptySvg && !preflight.some((c) => c.code === 'VCARVE_WRONG_BIT')) {
    preflight.push({
      code: 'SVG_NOTHING_TO_CUT',
      severity: 'fail',
      title: 'SVG operation produced no cuts',
      detail: svgWarnings[0] ?? 'The design is smaller or narrower than the selected bit.',
    });
  }
  svgWarnings.forEach((w, i) =>
    preflight.push({ code: `SVG_GEOMETRY_${i + 1}`, severity: 'warn', title: 'SVG geometry note', detail: w }),
  );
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
    } else {
      if (idx > 0) {
        lines.push('M5');
        lines.push(`(MANUAL TOOL CHANGE TO T${tp.tool.tool_number}: ${safeTool})`);
        lines.push('M0');
      }
      // GRBL accepts and ignores T: it lets the checker (and the operator reading the file) know which bit cuts next.
      lines.push(`T${tp.tool.tool_number}`);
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
