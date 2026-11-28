/**
 * Builds the package the independent checker (cnc-verify, via the daemon's /api/verify) needs: the exact G-code, the
 * tools, the stock, the clamps, and the design's PROTECTION map (the lowest Z each spot may legitimately be cut to)
 * derived from the design itself — the relief surface and the SVG shapes with each operation's depth — never from the
 * generator's own toolpaths.
 */
import { computeSvgBoardRect, type Heightfield, type Stock, type Toolpath, type ClampZone, type Tool } from './types';
import type { CamPipelineConfig } from './camEngine';
import { regionFromSvg, pointInRegion, makeBoundaryDistance } from './svgToolpaths';

/** `data_b64`: little-endian float32 per cell, NaN = no constraint (4 bytes/cell instead of ~10 in JSON). */
export interface VerifyGrid {
  cols: number;
  rows: number;
  data_b64: string;
}

export interface VerifyJobPackage {
  gcode: string;
  stock: { width_mm: number; height_mm: number; thickness_mm: number; origin: string };
  tools: { tool_number: number; kind: Tool['kind']; diameter_mm: number; flute_length_mm: number; name: string }[];
  protect: VerifyGrid;
  expected: VerifyGrid | null;
  clamps: { x_min_mm: number; y_min_mm: number; x_max_mm: number; y_max_mm: number; height_above_stock_mm: number; name: string }[];
  cell_mm: number;
  /** Earlier per-tool files already cut on this board, simulated first. */
  preceding_gcode: string[];
}

export interface VerifyFinding {
  kind: string;
  line: number;
  x_mm: number;
  y_mm: number;
  amount_mm: number;
  message: string;
}

export interface VerifyReport {
  passed: boolean;
  gcode_sha256: string;
  cell_mm?: number;
  moves?: number;
  cutting_length_mm?: number;
  summary: string;
  max_gouge_mm: number;
  max_leftover_mm: number;
  leftover_area_mm2: number;
  findings: VerifyFinding[];
  carved_surface?: VerifyGrid | null;
}

export function decodeF32Base64(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

function sampleRelief(hf: Heightfield, x: number, y: number): number {
  const u = Math.min(1, Math.max(0, x / Math.max(1e-6, hf.size_x_mm))) * (hf.width - 1);
  const v = Math.min(1, Math.max(0, y / Math.max(1e-6, hf.size_y_mm))) * (hf.height - 1);
  const x0 = Math.floor(u), y0 = Math.floor(v);
  const x1 = Math.min(hf.width - 1, x0 + 1), y1 = Math.min(hf.height - 1, y0 + 1);
  const fx = u - x0, fy = v - y0;
  const d = hf.data;
  const top = d[y0 * hf.width + x0] * (1 - fx) + d[y0 * hf.width + x1] * fx;
  const bot = d[y1 * hf.width + x0] * (1 - fx) + d[y1 * hf.width + x1] * fx;
  return top * (1 - fy) + bot * fy;
}

function f32Base64(a: Float32Array): string {
  const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  return btoa(bin);
}

const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Async so a big board doesn't freeze the page: it yields to the browser every few rows.
 * `precedingGcode`: earlier per-tool files of the same job; `includeExpected` false for an intermediate file
 * (leftover is only meaningful once the last bit has run).
 */
export async function buildVerifyJob(args: {
  gcode: string;
  relief: Heightfield;
  stock: Stock;
  toolpaths: Toolpath[];
  clamps: ClampZone[];
  cfg: CamPipelineConfig;
  precedingGcode?: string[];
  includeExpected?: boolean;
}): Promise<VerifyJobPackage> {
  const { gcode, relief, stock, toolpaths, clamps, cfg } = args;
  const W = stock.width_mm, H = stock.height_mm;
  // ~1 M design cells at most (4 MB as float32); simulation cell sized for about 2 M cells.
  const designCell = Math.max(0.1, Math.sqrt((W * H) / 1.0e6));
  const simCell = Math.max(0.1, Math.min(0.3, Math.sqrt((W * H) / 2e6)));
  const cols = Math.ceil(W / designCell), rows = Math.ceil(H / designCell);

  const has3d = cfg.enableRoughing || cfg.enableFinishing;
  const svgOn = Boolean(cfg.svgDoc && cfg.svgCarve?.enabled && cfg.svgTool);

  // SVG operation: where it may cut, and how deep (design intent from the shape and the chosen mode/depth).
  let svgAllowed: ((x: number, y: number) => number) | null = null;
  let vcarveCtx: {
    region: ReturnType<typeof regionFromSvg>['region'];
    dist: (p: [number, number]) => number;
    tanHalf: number;
    capDepth: number;
    capDist: number;
    distGrid: Float32Array;
  } | null = null;
  if (svgOn && cfg.svgDoc && cfg.svgCarve && cfg.svgTool) {
    const doc = cfg.svgDoc, sc = cfg.svgCarve, tool = cfg.svgTool;
    const { ox, oy, iw, ih } = computeSvgBoardRect(doc, W, H, sc.marginMm);
    const toBoard = (nx: number, ny: number): [number, number] => [ox + nx * iw, oy + ny * ih];
    const pxMm = Math.max(iw / Math.max(1, doc.maskWidth - 1), ih / Math.max(1, doc.maskHeight - 1));
    const depth = Math.max(0.5, Math.min(sc.cutDepthMm, stock.thickness_mm));
    const { region, open } = regionFromSvg(doc, toBoard, pxMm);
    const dist = makeBoundaryDistance(region);
    // Open strokes are engraved by Profile On: the bit may cut along them too. Each stroke becomes a there-and-back
    // ring, so the fast boundary-distance index measures distance to the stroke itself.
    const openDist = makeBoundaryDistance(
      open.map((p) => [...p, ...[...p].reverse()].map(([x, y]) => ({ X: Math.round(x * 1000), Y: Math.round(y * 1000) }))),
    );
    const r = tool.diameter_mm / 2;
    const tanHalf = tool.kind.kind === 'v_bit' ? Math.tan(((tool.kind.included_angle_deg / 2) * Math.PI) / 180) : 1;
    if (sc.mode === 'v_carve') {
      const capDepth = Math.min(depth, tool.flute_length_mm || depth);
      vcarveCtx = {
        region,
        dist,
        tanHalf,
        capDepth,
        capDist: capDepth * tanHalf,
        distGrid: new Float32Array(cols * rows).fill(-1),
      };
    }
    svgAllowed = (x, y) => {
      const inside = pointInRegion(region, x, y);
      switch (sc.mode) {
        case 'pocket': return inside ? -depth : 0;
        case 'v_carve': return inside ? -Math.min(depth, tool.flute_length_mm || depth, dist([x, y]) / tanHalf) : 0;
        case 'profile_outside': return inside ? 0 : -depth;
        case 'profile_inside': return inside ? -depth : 0;
        case 'profile_on':
          return (region.length && dist([x, y]) <= r + 0.05) || (open.length && openDist([x, y]) <= r + 0.05) ? -depth : 0;
        default: return 0;
      }
    };
  }

  const protect = new Float32Array(cols * rows);
  const expected = cfg.enableFinishing && args.includeExpected !== false ? new Float32Array(cols * rows) : null;
  let lastYield = performance.now();
  for (let j = 0; j < rows; j++) {
    if (performance.now() - lastYield > 30) {
      await yieldToUi();
      lastYield = performance.now();
    }
    const y = ((j + 0.5) * H) / rows;
    for (let i = 0; i < cols; i++) {
      const x = ((i + 0.5) * W) / cols;
      const idx = j * cols + i;
      // Each operation may cut down to its own floor; the lowest of them is what the design allows here.
      const reliefZ = has3d ? sampleRelief(relief, x, y) : 0;
      let allowed = has3d ? reliefZ : 0;
      if (vcarveCtx) {
        if (pointInRegion(vcarveCtx.region, x, y)) {
          const d = vcarveCtx.dist([x, y]);
          vcarveCtx.distGrid[idx] = d;
          allowed = Math.min(allowed, -Math.min(vcarveCtx.capDepth, d / vcarveCtx.tanHalf));
        }
      } else if (svgAllowed) {
        allowed = Math.min(allowed, svgAllowed(x, y));
      }
      protect[idx] = allowed;
      if (expected) expected[idx] = reliefZ;
    }
  }

  // V-carve medial-axis ridge refinement: a V-groove's deepest cut is a razor-thin 1D crease where `dist` peaks.
  // When that ridge runs halfway between two `protect` cell centers (especially on larger boards where cell >= 0.15 mm),
  // cell-center sampling underestimates the true continuous V-apex by up to (cell / 2) / tan(halfAngle) (~0.10-0.16 mm),
  // causing false-positive gouge alarms on exact medial-axis cuts.
  // For medial-axis ridge cells ONLY (where the 2nd difference of `dist` is strictly concave), find the true max `dist`
  // strictly inside that cell's physical footprint [cx - hx, cx + hx] x [cy - hy, cy + hy] using exact `pointInRegion` + `dist`.
  // This never invents depth outside the real continuous design and leaves straight outer walls 100% untouched.
  if (vcarveCtx) {
    const { region, dist, tanHalf, capDepth, capDist, distGrid } = vcarveCtx;
    const dx = W / cols;
    const dy = H / rows;
    const hx = dx * 0.5;
    const hy = dy * 0.5;
    const ridgeThresh = 0.04 * Math.max(dx, dy);
    const valAt = (ci: number, cj: number) => {
      if (ci < 0 || cj < 0 || ci >= cols || cj >= rows) return 0;
      const v = distGrid[cj * cols + ci];
      return v > 0 ? v : 0;
    };
    for (let j = 0; j < rows; j++) {
      if (performance.now() - lastYield > 30) {
        await yieldToUi();
        lastYield = performance.now();
      }
      const cy = (j + 0.5) * dy;
      const rowOff = j * cols;
      for (let i = 0; i < cols; i++) {
        const idx = rowOff + i;
        const d0 = distGrid[idx];
        if (d0 < 0 || d0 >= capDist - 1e-4) continue;
        const twoD0 = 2 * d0;
        const isRidge =
          twoD0 - (valAt(i - 1, j) + valAt(i + 1, j)) > ridgeThresh ||
          twoD0 - (valAt(i, j - 1) + valAt(i, j + 1)) > ridgeThresh ||
          twoD0 - (valAt(i - 1, j - 1) + valAt(i + 1, j + 1)) > ridgeThresh ||
          twoD0 - (valAt(i + 1, j - 1) + valAt(i - 1, j + 1)) > ridgeThresh;
        if (!isRidge) continue;

        const cx = (i + 0.5) * dx;
        const minX = cx - hx, maxX = cx + hx;
        const minY = cy - hy, maxY = cy + hy;
        let bx = cx, by = cy, bestD = d0;
        let sx = hx, sy = hy;
        for (let iter = 0; iter < 3; iter++) {
          let nbx = bx, nby = by;
          for (let oy = -1; oy <= 1; oy++) {
            const qy = Math.min(maxY, Math.max(minY, by + oy * sy));
            for (let ox = -1; ox <= 1; ox++) {
              if (ox === 0 && oy === 0) continue;
              const qx = Math.min(maxX, Math.max(minX, bx + ox * sx));
              if (!pointInRegion(region, qx, qy)) continue;
              const qd = dist([qx, qy]);
              if (qd > bestD) {
                bestD = qd;
                nbx = qx;
                nby = qy;
              }
            }
          }
          bx = nbx;
          by = nby;
          if (bestD >= capDist) break;
          sx /= 3;
          sy /= 3;
        }
        if (bestD > d0) {
          protect[idx] = Math.min(protect[idx], -Math.min(capDepth, bestD / tanHalf));
        }
      }
    }
  }

  const seen = new Map<number, Tool>();
  for (const tp of toolpaths) if (!seen.has(tp.tool.tool_number)) seen.set(tp.tool.tool_number, tp.tool);
  return {
    gcode,
    stock: { width_mm: W, height_mm: H, thickness_mm: stock.thickness_mm, origin: stock.origin },
    tools: [...seen.values()].map((t) => ({ tool_number: t.tool_number, kind: t.kind, diameter_mm: t.diameter_mm, flute_length_mm: t.flute_length_mm, name: t.name })),
    protect: { cols, rows, data_b64: f32Base64(protect) },
    expected: expected ? { cols, rows, data_b64: f32Base64(expected) } : null,
    clamps: clamps.map((c) => ({ x_min_mm: c.x_min_mm, y_min_mm: c.y_min_mm, x_max_mm: c.x_max_mm, y_max_mm: c.y_max_mm, height_above_stock_mm: c.height_above_stock_mm, name: c.name })),
    cell_mm: Math.round(simCell * 1000) / 1000,
    preceding_gcode: args.precedingGcode ?? [],
  };
}
