/**
 * Golden corpus: generates real jobs with the app's CAM engine, posts them to GRBL G-code, and runs each through
 * the independent Rust checker (`cnc-verify`). The protection / expected maps here are built from the exact design
 * geometry (polygons and analytic reliefs) — never from the generator's own surfaces — so the checker grades the
 * generator against the design, not against itself.
 *
 * Run:  npm run verify:corpus            (builds target/release/cnc-verify first)
 *       CNC_VERIFY=/path/to/cnc-verify npm run verify:corpus
 * Exit code 1 when any case's result differs from its expectation.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { runCamPipeline, postProcessGcode } from '../src/engine/camEngine';
import { buildVerifyJob } from '../src/engine/verifyPackage';
import { computeInteriorEDT } from '../src/engine/svgEngine';
import ClipperLib from 'clipper-lib';
import { offsetRegion, unionPaths, pointInRegion } from '../src/engine/svgToolpaths';
import { DEFAULT_TOOLS, DEFAULT_MACHINES } from '../src/engine/types';
import type { Tool, Stock, SvgVectorDocument, SvgCutMode, ClampZone } from '../src/engine/types';

type Pt = [number, number];
type Poly = Pt[];

const ROOT = (() => {
  let d = process.cwd();
  while (!existsSync(join(d, 'Cargo.toml')) && dirname(d) !== d) d = dirname(d);
  return d;
})();
const BIN = process.env.CNC_VERIFY ?? join(ROOT, 'target/release/cnc-verify');
const OUT = process.env.CORPUS_OUT ?? join(ROOT, 'target/verify-corpus');
mkdirSync(OUT, { recursive: true });

const tool = (id: string): Tool => {
  const t = DEFAULT_TOOLS.find((x) => x.id === id);
  if (!t) throw new Error(`no tool ${id}`);
  return t;
};
const cutter = (t: Tool) => ({ tool_number: t.tool_number, kind: t.kind, diameter_mm: t.diameter_mm, flute_length_mm: t.flute_length_mm, name: t.name });

// ───────── geometry helpers (exact, independent of the app's raster mask) ─────────
const circle = (cx: number, cy: number, r: number, n = 96): Poly =>
  Array.from({ length: n }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)] as Pt);
const star = (cx: number, cy: number, ro: number, ri: number, k = 5): Poly =>
  Array.from({ length: 2 * k }, (_, i) => {
    const r = i % 2 ? ri : ro;
    const a = Math.PI / 2 + (i * Math.PI) / k;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as Pt;
  });
const rect = (x0: number, y0: number, x1: number, y1: number): Poly => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

function insideEvenOdd(p: Pt, polys: Poly[]): boolean {
  let c = false;
  for (const poly of polys)
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [ax, ay] = poly[i];
      const [bx, by] = poly[j];
      if (ay > p[1] !== by > p[1] && p[0] < ((bx - ax) * (p[1] - ay)) / (by - ay) + ax) c = !c;
    }
  return c;
}
function distToBoundary(p: Pt, polys: Poly[]): number {
  let d = Infinity;
  for (const poly of polys)
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [ax, ay] = poly[j];
      const [bx, by] = poly[i];
      const vx = bx - ax, vy = by - ay;
      const t = Math.max(0, Math.min(1, ((p[0] - ax) * vx + (p[1] - ay) * vy) / (vx * vx + vy * vy || 1)));
      d = Math.min(d, Math.hypot(ax + t * vx - p[0], ay + t * vy - p[1]));
    }
  return d;
}

/** Builds the app's SVG document from normalized (0..1, y-up) polygons, exactly as svgEngine would. */
function svgDocFromPolys(name: string, norm: Poly[], closed = true): SvgVectorDocument {
  const mw = 600, mh = 600;
  const mask = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++)
    for (let x = 0; x < mw; x++) mask[y * mw + x] = closed && insideEvenOdd([x / (mw - 1), y / (mh - 1)], norm) ? 1 : 0;
  return {
    id: name, name, svgText: '', naturalWidth: 100, naturalHeight: 100,
    polylines: norm.map((p) => (closed ? { points: [...p, p[0]], closed: true } : { points: p, closed: false })),
    mask, edt: computeInteriorEDT(mask, mw, mh), maskWidth: mw, maskHeight: mh,
    islandMode: 'evenodd', detectedRule: 'evenodd',
  } as SvgVectorDocument;
}

interface Case {
  name: string;
  expect: 'pass' | 'fail';
  why?: string;
  /** When set, leftover material above the design (mm², > 0.05 mm proud) must not exceed this. */
  maxLeftoverMm2?: number;
  stock: Stock;
  build: () => { gcode: string; preceding?: string[]; tools: Tool[]; protect: (x: number, y: number) => number | null; expected?: (x: number, y: number) => number | null; clamps?: ClampZone[] };
}

const stockOf = (w: number, h: number, t = 19): Stock => ({ width_mm: w, height_mm: h, thickness_mm: t, origin: 'top_front_left', safe_z_mm: 8, material_id: 'walnut' } as Stock);
const flatRelief = (s: Stock) => ({ width: 64, height: 64, size_x_mm: s.width_mm, size_y_mm: s.height_mm, data: new Float32Array(64 * 64) });
const feeds = (t: Tool) => ({ rpm: 16000, feed_mm_min: 1200, plunge_mm_min: 300, stepdown_mm: t.diameter_mm < 4 ? 1.0 : 2.0, stepover_pct: 40, chipload_mm: 0.05, estimated_deflection_mm: 0, spindle_load_pct: 30, warnings: [] });
const baseCfg = (t: Tool) => ({
  enableRoughing: false, roughTool: t, roughRpm: 16000, roughFeed: 1500, roughPlunge: 400, roughStepdown: 2.5, roughStepoverPct: 40, roughAllowanceMm: 0.3,
  enableFinishing: false, finishTool: tool('tbn-r0.5'), finishRpm: 18000, finishFeed: 1500, finishPlunge: 400, finishStepoverPct: 10, finishAngleDeg: 0,
  enableRestMachining: false, restThresholdMm: 0.15, enableProfileCutout: false, tabCount: 0, tabWidthMm: 8, tabHeightMm: 3, fullResProduction: true,
});

function svgCase(name: string, polysNorm: Poly[], mode: SvgCutMode, t: Tool, depth: number, expect: 'pass' | 'fail', why?: string, closed = true): Case {
  const s = stockOf(100, 100);
  const margin = 10;
  const iw = s.width_mm - 2 * margin, ih = s.height_mm - 2 * margin;
  const polysMm = polysNorm.map((p) => p.map(([x, y]) => [margin + x * iw, margin + y * ih] as Pt));
  const r = t.diameter_mm / 2;
  const half = t.kind.kind === 'v_bit' ? ((t.kind.included_angle_deg / 2) * Math.PI) / 180 : 0;
  return {
    name, expect, why, stock: s,
    build: () => {
      const doc = svgDocFromPolys(name, polysNorm, closed);
      const res = runCamPipeline(flatRelief(s), s, DEFAULT_MACHINES[1], [], {
        ...baseCfg(t), svgDoc: doc, svgCarve: { enabled: true, mode, toolId: t.id, cutDepthMm: depth, marginMm: margin, tabsEnabled: false }, svgTool: t, svgFeeds: feeds(t),
      } as never);
      const gcode = postProcessGcode(name, res.toolpaths, s, 'grbl', DEFAULT_MACHINES[1]);
      const inside = (x: number, y: number) => closed && insideEvenOdd([x, y], polysMm);
      // Where a round bit can physically reach in a pocket (morphological opening): leftover outside it is
      // unavoidable, leftover inside it is a toolpath bug.
      const regionUm = unionPaths(polysMm.map((p) => p.map(([x, y]) => ({ X: Math.round(x * 1000), Y: Math.round(y * 1000) }))), ClipperLib.PolyFillType.pftEvenOdd);
      const reach = offsetRegion(offsetRegion(regionUm, -r - 0.01), r);
      const lineDist = (x: number, y: number) => {
        let d = Infinity;
        for (const p of polysMm) for (let i = 1; i < p.length; i++) {
          const [ax, ay] = p[i - 1], [bx, by] = p[i];
          const vx = bx - ax, vy = by - ay;
          const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)));
          d = Math.min(d, Math.hypot(ax + t * vx - x, ay + t * vy - y));
        }
        return d;
      };
      // Lowest Z the design allows at each spot (stock coords, 0 = top).
      const protect = (x: number, y: number): number | null => {
        const inS = inside(x, y);
        switch (mode) {
          case 'pocket': return inS ? -depth : 0;
          case 'v_carve': return inS ? -Math.min(depth, distToBoundary([x, y], polysMm) / Math.tan(half)) : 0;
          case 'profile_outside': return inS ? 0 : -depth;
          case 'profile_inside': return inS ? -depth : 0;
          case 'profile_on': return (closed ? distToBoundary([x, y], polysMm) : lineDist(x, y)) <= r + 0.05 ? -depth : 0;
        }
      };
      const expected =
        mode === 'pocket'
          ? (x: number, y: number) => (pointInRegion(reach, x, y) ? -depth : null)
          : mode === 'v_carve'
            ? (x: number, y: number) => (inside(x, y) ? protect(x, y) : null)
            : undefined;
      return { gcode, tools: [t], protect, expected };
    },
  };
}

function reliefCase(name: string, w: number, h: number, fn: (x: number, y: number) => number, opts: { rough?: Tool; finish?: Tool; rest?: boolean; clamps?: ClampZone[] }, expect: 'pass' | 'fail', why?: string): Case {
  const s = stockOf(w, h);
  return {
    name, expect, why, stock: s,
    build: () => {
      const N = 400;
      const data = new Float32Array(N * N);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) data[j * N + i] = fn((i / (N - 1)) * w, (j / (N - 1)) * h);
      const relief = { width: N, height: N, size_x_mm: w, size_y_mm: h, data };
      const rough = opts.rough ?? tool('flat-6.35');
      const finish = opts.finish ?? tool('tbn-r0.5');
      const res = runCamPipeline(relief, s, DEFAULT_MACHINES[1], opts.clamps ?? [], {
        ...baseCfg(rough), enableRoughing: Boolean(opts.rough), enableFinishing: Boolean(opts.finish), finishTool: finish, enableRestMachining: Boolean(opts.rest),
      } as never);
      // GRBL has no tool changer: like the app's Start button, one file per bit, earlier files simulated first.
      const groups: (typeof res.toolpaths)[] = [];
      for (const tp of res.toolpaths) {
        const last = groups[groups.length - 1];
        if (last && last[0].tool.tool_number === tp.tool.tool_number) last.push(tp);
        else groups.push([tp]);
      }
      const files = groups.map((g) => postProcessGcode(name, g, s, 'grbl', DEFAULT_MACHINES[1]));
      const tools = [opts.rough, opts.finish].filter(Boolean) as Tool[];
      // The relief surface itself is both the protection and (with a finish pass) the expected surface.
      return { gcode: files[files.length - 1], preceding: files.slice(0, -1), tools, protect: fn, expected: opts.finish ? fn : undefined, clamps: opts.clamps };
    },
  };
}

// ───────── the corpus ─────────
const O = [circle(0.5, 0.5, 0.42), circle(0.5, 0.5, 0.22)];
const STAR = [star(0.5, 0.5, 0.48, 0.2)];
const SQUARE = [rect(0.2, 0.2, 0.8, 0.8)];
const C_SHAPE = [[[0.2, 0.2], [0.8, 0.2], [0.8, 0.35], [0.35, 0.35], [0.35, 0.65], [0.8, 0.65], [0.8, 0.8], [0.2, 0.8]] as Poly];
const THIN = [rect(0.3, 0.45, 0.7, 0.4625)]; // 1.0 mm wide stroke: narrower than a 3.175 mm bit
const TWO = [circle(0.3, 0.5, 0.15), rect(0.6, 0.3, 0.85, 0.7)];
// A letter E with 4 mm strokes: every point is shallower than the depth limit, so the V-carve must remove it all.
const E_LETTER = [[[0.2, 0.2], [0.7, 0.2], [0.7, 0.25], [0.25, 0.25], [0.25, 0.475], [0.6, 0.475], [0.6, 0.525], [0.25, 0.525], [0.25, 0.75], [0.7, 0.75], [0.7, 0.8], [0.2, 0.8]] as Poly];

const dome = (w: number, h: number) => (x: number, y: number) => {
  const u = (x / w) * 2 - 1, v = (y / h) * 2 - 1, r = Math.hypot(u, v);
  return -6 + 6 * Math.max(0, 1 - (r / 0.8) ** 2) * (0.75 + 0.25 * Math.cos(6 * Math.atan2(v, u)));
};
const trench = (x: number) => (x > 40 && x < 52 ? -10 : 0);
const steps = (x: number) => -Math.min(9, Math.floor(x / 10) * 1.5);
const knot = (w: number) => (x: number, y: number) => -3 + 2.5 * Math.sin((x / w) * 12) * Math.cos((y / w) * 12);
const ridges = (x: number) => (Math.abs(((x % 6) + 6) % 6 - 3) < 0.5 ? 0 : -2.5); // 1 mm wide, 2.5 mm tall ridges

const cases: Case[] = [
  { ...svgCase('svg-O-pocket', O, 'pocket', tool('flat-3.175'), 3, 'pass'), maxLeftoverMm2: 0.5 },
  svgCase('svg-open-strokes-engrave', [[[0.1, 0.2], [0.5, 0.8], [0.9, 0.2]], [[0.2, 0.5], [0.8, 0.5]]], 'profile_on', tool('flat-3.175'), 1.5, 'pass', 'open strokes must be engraved, not dropped', false),
  svgCase('svg-O-profile-outside', O, 'profile_outside', tool('flat-3.175'), 4, 'pass'),
  svgCase('svg-O-profile-inside', O, 'profile_inside', tool('flat-3.175'), 4, 'pass'),
  svgCase('svg-star-profile-outside', STAR, 'profile_outside', tool('flat-6.35'), 4, 'pass'),
  { ...svgCase('svg-star-pocket', STAR, 'pocket', tool('flat-3.175'), 3, 'pass', 'sharp tips must not leave slivers inside the reachable area'), maxLeftoverMm2: 0.5 },
  svgCase('svg-star-vcarve', STAR, 'v_carve', tool('vbit-60'), 6, 'pass'),
  svgCase('svg-O-vcarve', O, 'v_carve', tool('vbit-60'), 6, 'pass'),
  { ...svgCase('svg-E-vcarve-complete', E_LETTER, 'v_carve', tool('vbit-60'), 6, 'pass'), maxLeftoverMm2: 3 },
  { ...svgCase('svg-O-pocket-complete', O, 'pocket', tool('flat-3.175'), 3, 'pass'), maxLeftoverMm2: 1 },
  { ...svgCase('svg-C-pocket', C_SHAPE, 'pocket', tool('flat-6.35'), 3, 'pass'), maxLeftoverMm2: 0.5 },
  svgCase('svg-C-profile-on', C_SHAPE, 'profile_on', tool('flat-3.175'), 3, 'pass'),
  svgCase('svg-square-profile-outside', SQUARE, 'profile_outside', tool('flat-6.35'), 6, 'pass'),
  { ...svgCase('svg-two-shapes-pocket', TWO, 'pocket', tool('flat-3.175'), 3, 'pass'), maxLeftoverMm2: 0.5 },
  svgCase('svg-thin-stroke-pocket', THIN, 'pocket', tool('flat-3.175'), 2, 'pass', 'a stroke narrower than the bit must be skipped, not cut wider'),
  reliefCase('relief-dome-rough-finish', 60, 60, dome(60, 60), { rough: tool('flat-6.35'), finish: tool('tbn-r0.5') }, 'pass'),
  reliefCase('relief-trench-rough', 120, 120, (x) => trench(x), { rough: tool('flat-6.35') }, 'pass'),
  reliefCase('relief-steps-rough-finish', 100, 60, (x) => steps(x), { rough: tool('flat-6.35'), finish: tool('ball-6.35') }, 'pass'),
  reliefCase('relief-knot-finish-only', 80, 80, knot(80), { finish: tool('tbn-r0.5') }, 'pass'),
  reliefCase('relief-ridges-rough-finish', 60, 40, (x) => ridges(x), { rough: tool('flat-3.175'), finish: tool('tbn-r0.25') }, 'pass'),
  reliefCase('relief-dome-rest-machining', 60, 60, dome(60, 60), { rough: tool('flat-6.35'), finish: tool('tbn-r0.5'), rest: true }, 'pass'),
  reliefCase(
    'relief-clamp-above-safe-z', 60, 60, dome(60, 60),
    { rough: tool('flat-6.35'), clamps: [{ id: 'c1', name: 'front clamp', x_min_mm: 25, y_min_mm: 0, x_max_mm: 35, y_max_mm: 3, height_above_stock_mm: 20 }] },
    'fail', 'checker sanity: a 20 mm clamp under 8 mm Safe Z must be caught',
  ),
];

// ───────── run ─────────
function grid(stock: Stock, cell: number, f: ((x: number, y: number) => number | null) | undefined) {
  if (!f) return null;
  const cols = Math.ceil(stock.width_mm / cell), rows = Math.ceil(stock.height_mm / cell);
  const data: (number | null)[] = new Array(cols * rows);
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const v = f(((i + 0.5) * stock.width_mm) / cols, ((j + 0.5) * stock.height_mm) / rows);
      data[j * cols + i] = v === null || !Number.isFinite(v) ? null : Math.round(v * 1e4) / 1e4;
    }
  return { cols, rows, data };
}

const only = process.argv[2];
let mismatches = 0;
const rows: string[] = [];
for (const c of cases) {
  if (only && !c.name.includes(only)) continue;
  const t0 = Date.now();
  const b = c.build();
  const job = {
    gcode: b.gcode,
    stock: { width_mm: c.stock.width_mm, height_mm: c.stock.height_mm, thickness_mm: c.stock.thickness_mm, origin: c.stock.origin },
    tools: b.tools.map(cutter),
    protect: grid(c.stock, 0.1, b.protect),
    expected: grid(c.stock, 0.1, b.expected),
    clamps: (b.clamps ?? []).map((k) => ({ ...k })),
    cell_mm: 0.1,
    preceding_gcode: b.preceding ?? [],
  };
  const jobPath = join(OUT, `${c.name}.job.json`);
  const repPath = join(OUT, `${c.name}.report.json`);
  writeFileSync(jobPath, JSON.stringify(job));
  writeFileSync(join(OUT, `${c.name}.nc`), [...(b.preceding ?? []), b.gcode].join('\n'));
  try {
    execFileSync(BIN, [jobPath, repPath], { stdio: 'pipe' });
  } catch {
    /* exit 1 = fail; the report is still written */
  }
  const r = JSON.parse(readFileSync(repPath, 'utf8'));
  const got = r.passed ? 'pass' : 'fail';
  const leftoverOk = c.maxLeftoverMm2 === undefined || r.leftover_area_mm2 <= c.maxLeftoverMm2;
  const ok = got === c.expect && leftoverOk;
  if (!ok) mismatches++;
  const worst = r.findings.find((f: { kind: string }) => f.kind !== 'leftover');
  rows.push(
    `${ok ? 'OK  ' : 'BAD '} ${c.name.padEnd(30)} ${got.padEnd(4)} gouge ${r.max_gouge_mm.toFixed(2).padStart(5)}mm/${r.gouge_area_mm2.toFixed(0).padStart(5)}mm²  rapid ${r.rapid_violations} shank ${r.shank_contacts} clamp ${r.clamp_collisions} unk ${r.unverifiable_moves}  left ${r.max_leftover_mm.toFixed(2)}mm/${r.leftover_area_mm2.toFixed(0)}mm²  ${((Date.now() - t0) / 1000).toFixed(1)}s` +
      (worst && !ok ? `\n      ↳ line ${worst.line}: ${worst.message}` : ''),
  );
  console.log(rows[rows.length - 1]);
}
// ───────── app path: the exact package the Start button sends (buildVerifyJob), one file per bit ─────────
// The cases above use protection maps built here from exact geometry; these use the app's own package builder,
// so a mismatch between what the app cuts and what it tells the checker shows up as a failure.
interface AppCase { name: string; stock: Stock; relief?: (x: number, y: number) => number; cfg: Record<string, unknown> }
const svgApp = (name: string, polys: Poly[], mode: SvgCutMode, t: Tool, depth: number, closed = true): AppCase => {
  const s = stockOf(100, 100);
  return {
    name, stock: s,
    cfg: { ...baseCfg(t), svgDoc: svgDocFromPolys(name, polys, closed), svgCarve: { enabled: true, mode, toolId: t.id, cutDepthMm: depth, marginMm: 10, tabsEnabled: false }, svgTool: t, svgFeeds: feeds(t) },
  };
};
const appCases: AppCase[] = [
  svgApp('app-open-strokes-engrave', [[[0.1, 0.2], [0.5, 0.8], [0.9, 0.2]], [[0.2, 0.5], [0.8, 0.5]]], 'profile_on', tool('flat-3.175'), 1.5, false),
  svgApp('app-O-pocket', O, 'pocket', tool('flat-3.175'), 3),
  svgApp('app-star-vcarve', STAR, 'v_carve', tool('vbit-60'), 6),
  (() => {
    // Large board (220x260mm -> protect cell ~0.24mm) V-carve: exercises medial-axis ridge refinement so sharp V-apices never false-fail.
    const s = stockOf(220, 260);
    const t = tool('vbit-60');
    return {
      name: 'app-large-board-vcarve',
      stock: s,
      cfg: {
        ...baseCfg(t),
        svgDoc: svgDocFromPolys('app-large-board-vcarve', E_LETTER, true),
        svgCarve: { enabled: true, mode: 'v_carve' as SvgCutMode, toolId: t.id, cutDepthMm: 6, marginMm: 10, tabsEnabled: false },
        svgTool: t,
        svgFeeds: feeds(t),
      },
    };
  })(),
  svgApp('app-C-profile-outside', C_SHAPE, 'profile_outside', tool('flat-3.175'), 6),
  {
    name: 'app-medallion-rest-clear-floor', stock: stockOf(80, 80),
    relief: (x: number, y: number) => { const d = Math.hypot(x - 40, y - 40); return d < 22 ? -6 * (d / 22) ** 2 : -6; },
    cfg: { ...baseCfg(tool('flat-6.35')), enableRoughing: true, enableFinishing: true, enableRestMachining: true, restClearFlatFloor: true, restThresholdMm: 0.15 },
  },
  { name: 'app-dome-grid-1024', stock: stockOf(60, 60), relief: dome(60, 60), cfg: { ...baseCfg(tool('flat-6.35')), enableRoughing: true, enableFinishing: true, productionGridMax: 1024 } },
  (() => {
    // Wide artwork (2:1) on a square board: the app letterboxes it, and the checker must be told the same placement.
    const c = svgApp('app-wide-svg-true-aspect', E_LETTER, 'v_carve', tool('vbit-60'), 6);
    const doc = (c.cfg as { svgDoc: { naturalWidth: number; naturalHeight: number } }).svgDoc;
    doc.naturalWidth = 200;
    doc.naturalHeight = 100;
    return c;
  })(),
  { name: 'app-dome-rough-finish-cutout', stock: stockOf(60, 60), relief: dome(60, 60), cfg: { ...baseCfg(tool('flat-6.35')), enableRoughing: true, enableFinishing: true, enableProfileCutout: true, tabCount: 4 } },
];
async function runAppCases() {
  for (const c of appCases) {
    if (only && !c.name.includes(only)) continue;
    const t0 = Date.now();
    const s = c.stock;
    let relief = flatRelief(s);
    if (c.relief) {
      const N = 300, data = new Float32Array(N * N);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) data[j * N + i] = c.relief((i / (N - 1)) * s.width_mm, (j / (N - 1)) * s.height_mm);
      relief = { width: N, height: N, size_x_mm: s.width_mm, size_y_mm: s.height_mm, data };
    }
    const cfg = c.cfg as never;
    const res = runCamPipeline(relief, s, DEFAULT_MACHINES[1], [], cfg);
    const groups: (typeof res.toolpaths)[] = [];
    for (const tp of res.toolpaths) {
      const last = groups[groups.length - 1];
      if (last && last[0].tool.tool_number === tp.tool.tool_number) last.push(tp);
      else groups.push([tp]);
    }
    const files = groups.map((g) => postProcessGcode(c.name, g, s, 'grbl', DEFAULT_MACHINES[1]));
    const verdicts: string[] = [];
    let ok = files.length > 0;
    for (let i = 0; i < files.length; i++) {
      const pkg = await buildVerifyJob({ gcode: files[i], relief, stock: s, toolpaths: res.toolpaths, clamps: [], cfg, precedingGcode: files.slice(0, i), includeExpected: i === files.length - 1 });
      const jobPath = join(OUT, `${c.name}.${i + 1}.job.json`), repPath = join(OUT, `${c.name}.${i + 1}.report.json`);
      writeFileSync(jobPath, JSON.stringify(pkg));
      try {
        execFileSync(BIN, [jobPath, repPath], { stdio: 'pipe' });
      } catch {
        /* exit 1 = fail */
      }
      const r = JSON.parse(readFileSync(repPath, 'utf8'));
      if (!r.passed) {
        ok = false;
        const worst = r.findings.find((f: { kind: string }) => f.kind !== 'leftover');
        verdicts.push(`file ${i + 1}: ${r.summary}${worst ? ` (line ${worst.line}: ${worst.message})` : ''}`);
      }
    }
    if (!ok) mismatches++;
    rows.push(`${ok ? 'OK  ' : 'BAD '} ${c.name.padEnd(30)} ${files.length} file(s) through the app's package  ${((Date.now() - t0) / 1000).toFixed(1)}s` + verdicts.map((v) => `\n      ↳ ${v}`).join(''));
    console.log(rows[rows.length - 1]);
  }
}

runAppCases().then(() => {
  console.log(`\n${rows.length - mismatches}/${rows.length} cases match expectations`);
  process.exit(mismatches ? 1 : 0);
});
