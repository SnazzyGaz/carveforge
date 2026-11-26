import { describe, it, expect } from 'vitest';
import ClipperLib from 'clipper-lib';
import {
  offsetRegion,
  regionArea,
  pointInRegion,
  pocketMoves,
  profileMoves,
  vcarveMoves,
  regionFromSvg,
  makeBoundaryDistance,
  unionPaths,
} from './svgToolpaths';
import { DEFAULT_TOOLS } from './types';
import type { Tool, Stock, SvgVectorDocument } from './types';

type Pt = [number, number];
const S = 1000;
const path = (pts: Pt[]) => pts.map(([x, y]) => ({ X: Math.round(x * S), Y: Math.round(y * S) }));
const region = (...polys: Pt[][]) => unionPaths(polys.map(path), ClipperLib.PolyFillType.pftEvenOdd);
const circle = (cx: number, cy: number, r: number, n = 64): Pt[] =>
  Array.from({ length: n }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)] as Pt);
const tool = (id: string) => DEFAULT_TOOLS.find((t) => t.id === id) as Tool;
const stock = { width_mm: 100, height_mm: 100, thickness_mm: 19, origin: 'top_front_left', safe_z_mm: 8, material_id: 'oak' } as Stock;
const feeds = { rpm: 16000, feed_mm_min: 1200, plunge_mm_min: 300, stepdown_mm: 1.5, stepover_pct: 40, chipload_mm: 0.05, estimated_deflection_mm: 0, spindle_load_pct: 30, warnings: [] };
const ctx = (t: Tool, depth = 3) => ({ tool: t, feeds, stock, depth, stepdown: 1.5 });

describe('svgToolpaths — Clipper / Voronoi geometry', () => {
  it('offsets exactly: a 40 mm square shrunk by 3 mm is 34 mm', () => {
    const sq = region([[10, 10], [50, 10], [50, 50], [10, 50]]);
    expect(regionArea(offsetRegion(sq, -3))).toBeCloseTo(34 * 34, 0);
    // Grown by 3 mm with round corners: 46² minus the four corner squares plus a full 3 mm circle.
    expect(regionArea(offsetRegion(sq, 3))).toBeCloseTo(40 * 40 + 4 * 40 * 3 + Math.PI * 9, 0);
  });

  it('keeps holes: a ring (letter O) offset inwards keeps a hole that grows', () => {
    const ring = region(circle(50, 50, 30), circle(50, 50, 12));
    const inner = offsetRegion(ring, -2);
    expect(pointInRegion(inner, 50, 50)).toBe(false); // the hole stays a hole
    expect(pointInRegion(inner, 50 + 13, 50)).toBe(false); // hole edge moved out by 2 mm
    expect(pointInRegion(inner, 50 + 15, 50)).toBe(true);
  });

  it('pocket: every tool-centre position keeps the full cutter inside the design', () => {
    const t = tool('flat-6.35');
    const shape = region(circle(50, 50, 25), circle(50, 50, 8));
    const allowed = offsetRegion(shape, -t.diameter_mm / 2 + 0.001);
    const { moves } = pocketMoves(shape, ctx(t), 40);
    const cutting = moves.filter((m) => m.z < 0);
    expect(cutting.length).toBeGreaterThan(50);
    for (const m of cutting) expect(pointInRegion(allowed, m.x, m.y)).toBe(true);
    expect(Math.min(...cutting.map((m) => m.z))).toBeCloseTo(-3, 6);
  });

  it('pocket: reports areas narrower than the bit instead of cutting them', () => {
    const thin = region([[10, 10], [60, 10], [60, 12], [10, 12]]); // 2 mm wide
    const r = pocketMoves(thin, ctx(tool('flat-3.175')), 40);
    expect(r.moves.length).toBe(0);
    expect(r.unreachable_mm2).toBeGreaterThan(90);
    expect(r.warnings.join(' ')).toMatch(/narrower than the bit/);
  });

  it('profile: rings are closed loops, outside path keeps exactly one radius of clearance', () => {
    const t = tool('flat-3.175');
    const shape = region([[20, 20], [80, 20], [50, 70]]);
    const { moves } = profileMoves(shape, 'outside', ctx(t, 1.5), { count: 0, width: 5 });
    const cuts = moves.filter((m) => m.kind === 'cut');
    const plunge = moves.find((m) => m.kind === 'plunge')!;
    const last = cuts[cuts.length - 1];
    expect(Math.hypot(last.x - plunge.x, last.y - plunge.y)).toBeLessThan(1e-6); // loop closes
    const dist = makeBoundaryDistance(shape);
    for (const m of cuts) expect(dist([m.x, m.y])).toBeGreaterThan(t.diameter_mm / 2 - 0.01);
  });

  it('profile tabs: raised spans of the requested width on the last pass', () => {
    const t = tool('flat-3.175');
    const shape = region([[20, 20], [80, 20], [80, 80], [20, 80]]);
    const { moves } = profileMoves(shape, 'outside', ctx(t, 6), { count: 4, width: 8 });
    const tabTop = -6 + Math.min(2.5, 6 * 0.3);
    expect(moves.some((m) => Math.abs(m.z - tabTop) < 1e-9)).toBe(true);
  });

  it('V-carve: the cone never crosses the design surface (exact distance / tan) anywhere', () => {
    const t = tool('vbit-60');
    const shape = region([[20, 20], [80, 20], [80, 30], [30, 30], [30, 70], [20, 70]]); // an L, 10 mm strokes
    const { moves } = vcarveMoves(shape, ctx(t, 6), 60);
    const tan = Math.tan(Math.PI / 6);
    const dist = makeBoundaryDistance(shape);
    const cuts = moves.filter((m) => m.z < 0);
    expect(cuts.length).toBeGreaterThan(20);
    // Probe points: the deepest the cone reaches at q must not exceed the design depth at q.
    for (let k = 0; k < 400; k++) {
      const q: Pt = [20 + ((k * 37) % 60), 20 + ((k * 53) % 50)];
      if (!pointInRegion(shape, q[0], q[1])) continue;
      const design = -Math.min(6, dist(q) / tan);
      let deepest = 0;
      for (const m of cuts) deepest = Math.min(deepest, m.z + Math.hypot(m.x - q[0], m.y - q[1]) / tan);
      expect(deepest).toBeGreaterThan(design - 0.02);
    }
  });

  it('region from SVG: picks exact outlines when they match the rendered mask, else traces the mask', () => {
    const mw = 200, mh = 200;
    const norm: Pt[][] = [circle(0.5, 0.5, 0.4, 48), circle(0.5, 0.5, 0.2, 48)];
    const inside = (x: number, y: number) => {
      const r = Math.hypot(x - 0.5, y - 0.5);
      return r < 0.4 && r > 0.2;
    };
    const mk = (fn: (x: number, y: number) => boolean) => {
      const mask = new Uint8Array(mw * mh);
      for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) mask[y * mw + x] = fn(x / (mw - 1), y / (mh - 1)) ? 1 : 0;
      return mask;
    };
    const doc = (mask: Uint8Array) =>
      ({ polylines: norm.map((p) => ({ points: [...p, p[0]], closed: true })), mask, maskWidth: mw, maskHeight: mh } as unknown as SvgVectorDocument);
    const toBoard = (nx: number, ny: number): Pt => [10 + nx * 80, 10 + ny * 80];
    const exact = regionFromSvg(doc(mk(inside)), toBoard, 80 / 199);
    expect(exact.source).toBe('outlines_evenodd');
    // Inverted fill (carve the background around the ring): outlines can't express it → traced from the mask.
    const inverted = regionFromSvg(doc(mk((x, y) => !inside(x, y))), toBoard, 80 / 199);
    expect(inverted.source).toBe('raster_contours');
    expect(pointInRegion(inverted.region, 50, 50)).toBe(true);
    expect(pointInRegion(inverted.region, 50 + 24, 50)).toBe(false);
  });
});
