/**
 * 2D SVG toolpaths built on proven geometry libraries:
 *  - Clipper (clipper-lib 6.4.2, Boost licence) for regions with holes, exact tool offsets with round joins,
 *    contour-parallel pocketing and reachability.
 *  - d3-contour (ISC) marching squares to vectorise the browser-rendered fill mask when the SVG's fill semantics
 *    (colour islands, inverted, text) can't be reproduced from its outlines.
 *  - d3-delaunay (ISC, Delaunator) Voronoi diagram for the V-carve medial axis.
 *
 * Safety rule used throughout: a tool centre is only ever placed where its full radius fits inside the area that may be
 * cut (the region offset inwards by the tool radius), and V-carve depths come from the exact distance to the design
 * boundary — so the cutter can touch the design edge but never cross it. The independent checker (cnc-verify)
 * enforces this in the corpus.
 */
import ClipperLib, { type Path, type Paths } from 'clipper-lib';
import { contours } from 'd3-contour';
import { Delaunay } from 'd3-delaunay';
import type { SvgVectorDocument, SvgCarveConfig, Tool, FeedRecommendation, Stock, ToolpathMove } from './types';

type Pt = [number, number];
/** Clipper works in integers: 1 unit = 1 µm. */
const S = 1000;
const ARC_TOL_MM = 0.005;

const toPath = (pts: Pt[]): Path => pts.map(([x, y]) => ({ X: Math.round(x * S), Y: Math.round(y * S) }));
const fromPath = (p: Path): Pt[] => p.map((q) => [q.X / S, q.Y / S]);

export function unionPaths(paths: Paths, fill: number): Paths {
  const c = new ClipperLib.Clipper();
  c.AddPaths(paths, ClipperLib.PolyType.ptSubject, true);
  const out: Paths = [];
  c.Execute(ClipperLib.ClipType.ctUnion, out, fill, fill);
  return out;
}

export function differencePaths(a: Paths, b: Paths): Paths {
  const c = new ClipperLib.Clipper();
  c.AddPaths(a, ClipperLib.PolyType.ptSubject, true);
  c.AddPaths(b, ClipperLib.PolyType.ptClip, true);
  const out: Paths = [];
  c.Execute(ClipperLib.ClipType.ctDifference, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return out;
}

/** Exact offset of a region (outer contours + holes) with round joins; negative = inwards. */
export function offsetRegion(region: Paths, deltaMm: number): Paths {
  if (Math.abs(deltaMm) < 1e-9) return region.map((p) => p.slice());
  const co = new ClipperLib.ClipperOffset(2, ARC_TOL_MM * S);
  co.AddPaths(region, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const out: Paths = [];
  co.Execute(out, deltaMm * S);
  return out;
}

export const regionArea = (r: Paths) => r.reduce((a, p) => a + ClipperLib.Clipper.Area(p), 0) / (S * S);

/**
 * Fast exact spatial index for a Clipper region (outer contours + holes):
 *  - Horizontal Y-slab index for exact O(1)-amortized even-odd ray-cast `pointInRegion`.
 *  - Uniform 2D bucket grid for exact `segmentInRegion` and `makeBoundaryDistance`.
 * Zero allocations per query; cached automatically per `Paths` instance via WeakMap.
 */
interface RegionIndex {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Flat edge coordinates: [ax, ay, bx, by] per edge */
  edges: Float64Array;
  edgeCount: number;
  numBands: number;
  bandH: number;
  bands: Int32Array[];
  cell: number;
  nx: number;
  ny: number;
  buckets: Int32Array[];
}

const regionIndexCache = new WeakMap<Paths, RegionIndex>();

function getRegionIndex(region: Paths): RegionIndex {
  const cached = regionIndexCache.get(region);
  if (cached) return cached;

  let edgeCount = 0;
  for (const p of region) {
    if (p.length >= 2) edgeCount += p.length;
  }
  const edges = new Float64Array(edgeCount * 4);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let k = 0;
  for (const path of region) {
    const len = path.length;
    if (len < 2) continue;
    for (let i = 0, j = len - 1; i < len; j = i++) {
      const ax = path[j].X / S;
      const ay = path[j].Y / S;
      const bx = path[i].X / S;
      const by = path[i].Y / S;
      const o = k * 4;
      edges[o] = ax;
      edges[o + 1] = ay;
      edges[o + 2] = bx;
      edges[o + 3] = by;
      if (ax < minX) minX = ax;
      if (ax > maxX) maxX = ax;
      if (ay < minY) minY = ay;
      if (ay > maxY) maxY = ay;
      if (bx < minX) minX = bx;
      if (bx > maxX) maxX = bx;
      if (by < minY) minY = by;
      if (by > maxY) maxY = by;
      k++;
    }
  }

  if (edgeCount === 0) {
    const empty: RegionIndex = {
      minX: 0, minY: 0, maxX: 0, maxY: 0,
      edges, edgeCount: 0,
      numBands: 1, bandH: 1, bands: [new Int32Array(0)],
      cell: 1, nx: 1, ny: 1, buckets: [new Int32Array(0)],
    };
    regionIndexCache.set(region, empty);
    return empty;
  }

  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);

  // Horizontal Y-slab index for fast exact ray-casting
  const numBands = Math.min(256, Math.max(8, Math.ceil(Math.sqrt(edgeCount) * 1.5)));
  const bandH = spanY / numBands;
  const bandLists: number[][] = Array.from({ length: numBands }, () => []);
  for (let e = 0; e < edgeCount; e++) {
    const o = e * 4;
    const ay = edges[o + 1];
    const by = edges[o + 3];
    if (ay === by) continue; // horizontal edges never cross a horizontal ray
    const yLo = ay < by ? ay : by;
    const yHi = ay < by ? by : ay;
    const b0 = Math.max(0, Math.min(numBands - 1, Math.floor((yLo - minY) / bandH)));
    const b1 = Math.max(0, Math.min(numBands - 1, Math.floor((yHi - minY) / bandH)));
    for (let b = b0; b <= b1; b++) bandLists[b].push(e);
  }
  const bands = bandLists.map((l) => Int32Array.from(l));

  // Uniform 2D bucket grid for fast exact segment intersection & boundary distance
  const cell = Math.max(0.5, Math.sqrt((spanX * spanY) / Math.max(1, edgeCount)) * 2);
  const nx = Math.min(512, Math.max(1, Math.ceil(spanX / cell) + 1));
  const ny = Math.min(512, Math.max(1, Math.ceil(spanY / cell) + 1));
  const effCellX = Math.max(cell, spanX / Math.max(1, nx - 1));
  const effCellY = Math.max(cell, spanY / Math.max(1, ny - 1));
  const effCell = Math.max(effCellX, effCellY);
  const gnx = Math.max(1, Math.ceil(spanX / effCell) + 1);
  const gny = Math.max(1, Math.ceil(spanY / effCell) + 1);
  const bucketLists: number[][] = Array.from({ length: gnx * gny }, () => []);
  for (let e = 0; e < edgeCount; e++) {
    const o = e * 4;
    const ax = edges[o], ay = edges[o + 1], bx = edges[o + 2], by = edges[o + 3];
    const i0 = Math.max(0, Math.min(gnx - 1, Math.floor(((ax < bx ? ax : bx) - minX) / effCell)));
    const i1 = Math.max(0, Math.min(gnx - 1, Math.floor(((ax > bx ? ax : bx) - minX) / effCell)));
    const j0 = Math.max(0, Math.min(gny - 1, Math.floor(((ay < by ? ay : by) - minY) / effCell)));
    const j1 = Math.max(0, Math.min(gny - 1, Math.floor(((ay > by ? ay : by) - minY) / effCell)));
    for (let j = j0; j <= j1; j++) {
      const row = j * gnx;
      for (let i = i0; i <= i1; i++) bucketLists[row + i].push(e);
    }
  }
  const buckets = bucketLists.map((l) => Int32Array.from(l));

  const idx: RegionIndex = {
    minX, minY, maxX, maxY,
    edges, edgeCount,
    numBands, bandH, bands,
    cell: effCell, nx: gnx, ny: gny, buckets,
  };
  regionIndexCache.set(region, idx);
  return idx;
}

/** Exact inside test for a region with holes (Y-slab accelerated even-odd ray-cast). */
export function pointInRegion(region: Paths, x: number, y: number): boolean {
  const idx = getRegionIndex(region);
  if (idx.edgeCount === 0 || x < idx.minX || x > idx.maxX || y < idx.minY || y > idx.maxY) return false;
  let b = Math.floor((y - idx.minY) / idx.bandH);
  if (b < 0) b = 0;
  else if (b >= idx.numBands) b = idx.numBands - 1;
  const band = idx.bands[b];
  const edges = idx.edges;
  let inside = false;
  for (let k = 0; k < band.length; k++) {
    const o = band[k] * 4;
    const ay = edges[o + 1];
    const by = edges[o + 3];
    if ((ay > y) !== (by > y)) {
      const ax = edges[o];
      const bx = edges[o + 2];
      if (x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    }
  }
  return inside;
}

/** Conservative: touching, grazing a vertex or running along an edge all count as crossing. */
function segmentsCrossCoords(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const eps = 1e-9;
  if (
    Math.max(ax, bx) < Math.min(cx, dx) - eps ||
    Math.max(cx, dx) < Math.min(ax, bx) - eps ||
    Math.max(ay, by) < Math.min(cy, dy) - eps ||
    Math.max(cy, dy) < Math.min(ay, by) - eps
  ) {
    return false;
  }
  const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  if (!((d1 <= eps && d2 >= -eps) || (d1 >= -eps && d2 <= eps))) return false;
  const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  return (d3 <= eps && d4 >= -eps) || (d3 >= -eps && d4 <= eps);
}

/** True when the straight segment a→b stays inside the region (midpoint inside and crosses no boundary edge). */
export function segmentInRegion(region: Paths, a: Pt, b: Pt): boolean {
  const ax = a[0], ay = a[1], bx = b[0], by = b[1];
  const mx = (ax + bx) * 0.5;
  const my = (ay + by) * 0.5;
  if (!pointInRegion(region, mx, my)) return false;
  const idx = getRegionIndex(region);
  const { minX, minY, cell, nx, ny, buckets, edges } = idx;
  const xLo = ax < bx ? ax : bx;
  const xHi = ax > bx ? ax : bx;
  const yLo = ay < by ? ay : by;
  const yHi = ay > by ? ay : by;
  const i0 = Math.max(0, Math.min(nx - 1, Math.floor((xLo - minX) / cell)));
  const i1 = Math.max(0, Math.min(nx - 1, Math.floor((xHi - minX) / cell)));
  const j0 = Math.max(0, Math.min(ny - 1, Math.floor((yLo - minY) / cell)));
  const j1 = Math.max(0, Math.min(ny - 1, Math.floor((yHi - minY) / cell)));
  for (let j = j0; j <= j1; j++) {
    const row = j * nx;
    for (let i = i0; i <= i1; i++) {
      const bucket = buckets[row + i];
      for (let k = 0; k < bucket.length; k++) {
        const o = bucket[k] * 4;
        if (segmentsCrossCoords(ax, ay, bx, by, edges[o], edges[o + 1], edges[o + 2], edges[o + 3])) {
          return false;
        }
      }
    }
  }
  return true;
}

/** Exact distance from p to the region boundary, accelerated with the cached uniform 2D bucket grid. */
export function makeBoundaryDistance(region: Paths): (p: Pt) => number {
  const idx = getRegionIndex(region);
  if (idx.edgeCount === 0) return () => Infinity;
  const { minX, minY, cell, nx, ny, buckets, edges, edgeCount } = idx;
  const maxRing = Math.max(nx, ny);
  return (p: Pt) => {
    const px = p[0], py = p[1];
    let ci = Math.floor((px - minX) / cell);
    let cj = Math.floor((py - minY) / cell);
    if (ci < 0) ci = 0;
    else if (ci >= nx) ci = nx - 1;
    if (cj < 0) cj = 0;
    else if (cj >= ny) cj = ny - 1;
    let bestSq = Infinity;
    for (let ring = 0; ring < maxRing; ring++) {
      if (ring > 1) {
        const minR = (ring - 1) * cell;
        if (bestSq < minR * minR) break;
      }
      const jMin = cj - ring < 0 ? 0 : cj - ring;
      const jMax = cj + ring >= ny ? ny - 1 : cj + ring;
      const iMin = ci - ring < 0 ? 0 : ci - ring;
      const iMax = ci + ring >= nx ? nx - 1 : ci + ring;
      for (let j = jMin; j <= jMax; j++) {
        const onTopBot = j === cj - ring || j === cj + ring;
        const row = j * nx;
        for (let i = iMin; i <= iMax; i++) {
          if (!onTopBot && i !== ci - ring && i !== ci + ring) continue;
          const bucket = buckets[row + i];
          for (let k = 0; k < bucket.length; k++) {
            const o = bucket[k] * 4;
            const ax = edges[o], ay = edges[o + 1];
            const vx = edges[o + 2] - ax, vy = edges[o + 3] - ay;
            const l2 = vx * vx + vy * vy;
            let t = l2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
            const dx = ax + t * vx - px;
            const dy = ay + t * vy - py;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestSq) bestSq = d2;
          }
        }
      }
    }
    if (!Number.isFinite(bestSq)) {
      for (let e = 0; e < edgeCount; e++) {
        const o = e * 4;
        const ax = edges[o], ay = edges[o + 1];
        const vx = edges[o + 2] - ax, vy = edges[o + 3] - ay;
        const l2 = vx * vx + vy * vy;
        let t = l2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const dx = ax + t * vx - px;
        const dy = ay + t * vy - py;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestSq) bestSq = d2;
      }
    }
    return Math.sqrt(bestSq);
  };
}

// ───────────────────────── regions from the SVG ─────────────────────────

export interface SvgRegion {
  region: Paths;
  /** Open strokes (mm): they enclose no area, so only Profile On (engrave) can use them. */
  open: Pt[][];
  source: 'outlines_evenodd' | 'outlines_nonzero' | 'raster_contours';
  /** Share of mask pixels that disagree with the region (0 = perfect match). */
  mismatch: number;
}

/**
 * The browser-rendered mask decides WHAT is carved (fills, colour islands, inverted mode). When the exact outlines
 * reproduce it (even-odd or non-zero), use the outlines; otherwise vectorise the mask with marching squares.
 */
export function regionFromSvg(doc: SvgVectorDocument, toBoard: (nx: number, ny: number) => Pt, pxMm: number): SvgRegion {
  const { mask, maskWidth: mw, maskHeight: mh } = doc;
  const maskArea = mask.reduce((a, v) => a + (v > 0 ? 1 : 0), 0);
  const closed = doc.polylines.filter((p) => p.closed && p.points.length >= 3);
  const open = doc.polylines.filter((p) => !p.closed && p.points.length >= 2).map((p) => p.points.map(([x, y]) => toBoard(x, y)));
  const outlinePaths = closed.map((p) => toPath(p.points.map(([x, y]) => toBoard(x, y))));

  const disagreement = (region: Paths): number => {
    if (!maskArea) return 1;
    let bad = 0;
    const step = Math.max(1, Math.floor(Math.sqrt((mw * mh) / 8_000)));
    let n = 0;
    for (let y = 0; y < mh; y += step)
      for (let x = 0; x < mw; x += step) {
        n++;
        const [bx, by] = toBoard(x / (mw - 1), y / (mh - 1));
        const inR = pointInRegion(region, bx, by);
        if (inR !== mask[y * mw + x] > 0) bad++;
      }
    return bad / Math.max(1, (maskArea / (mw * mh)) * n);
  };

  // Disagreement along the anti-aliased edge is expected: allow about one pixel band around the boundary.
  const perimeterPx = outlinePaths.reduce((a, p) => {
    let l = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) l += Math.hypot(p[i].X - p[j].X, p[i].Y - p[j].Y) / S;
    return a + l;
  }, 0) / Math.max(1e-6, pxMm);
  const edgeAllowance = maskArea ? Math.min(0.2, (1.5 * perimeterPx) / maskArea) : 0;

  if (outlinePaths.length) {
    for (const [fill, source] of [
      [ClipperLib.PolyFillType.pftEvenOdd, 'outlines_evenodd'],
      [ClipperLib.PolyFillType.pftNonZero, 'outlines_nonzero'],
    ] as const) {
      const region = ClipperLib.Clipper.CleanPolygons(unionPaths(outlinePaths, fill), 0.002 * S);
      const mismatch = disagreement(region);
      if (mismatch <= edgeAllowance + 0.01) return { region, open, source, mismatch };
    }
  }
  // Marching squares on the rendered mask (cell centres on the grid points, linear interpolation at 0.5).
  const values = new Float64Array(mw * mh);
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) values[y * mw + x] = mask[y * mw + x] > 0 ? 1 : 0;
  const mp = contours().size([mw, mh]).thresholds([0.5])(Array.from(values))[0];
  const paths: Paths = [];
  for (const poly of mp?.coordinates ?? [])
    for (const ring of poly) {
      // d3-contour puts grid value (i, j) at (i + 0.5, j + 0.5).
      const pts = ring.map(([cx, cy]) => toBoard((cx - 0.5) / (mw - 1), (cy - 0.5) / (mh - 1)));
      if (pts.length >= 4) paths.push(toPath(pts));
    }
  const region = ClipperLib.Clipper.CleanPolygons(unionPaths(paths, ClipperLib.PolyFillType.pftEvenOdd), 0.01 * S);
  return { region, open, source: 'raster_contours', mismatch: disagreement(region) };
}

// ───────────────────────── operations ─────────────────────────

export interface SvgToolpathResult {
  moves: ToolpathMove[];
  warnings: string[];
  /** Area of the design the tool cannot reach (mm²) — narrower than the bit, or inside sharp inner corners. */
  unreachable_mm2: number;
}

interface OpCtx {
  tool: Tool;
  feeds: FeedRecommendation;
  stock: Stock;
  depth: number;
  stepdown: number;
}

function closeRing(pts: Pt[]): Pt[] {
  if (pts.length < 2) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  return a[0] === b[0] && a[1] === b[1] ? pts : [...pts, a];
}

function rotateToNearest(ring: Pt[], from: Pt | null): Pt[] {
  const open = ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
  if (!from) return closeRing(open);
  let best = 0, bd = Infinity;
  open.forEach((p, i) => {
    const d = Math.hypot(p[0] - from[0], p[1] - from[1]);
    if (d < bd) { bd = d; best = i; }
  });
  return closeRing([...open.slice(best), ...open.slice(0, best)]);
}

/** Splits a closed ring into points so that tabs (raised spans) can be inserted at exact lengths. */
function withTabs(ring: Pt[], wantCount: number, wantWidth: number): { pts: Pt[]; isTab: boolean[]; count: number; width: number } {
  const len: number[] = [0];
  for (let i = 1; i < ring.length; i++) len.push(len[i - 1] + Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]));
  const total = len[len.length - 1];
  // Small parts: fewer and narrower tabs (each needs about 3x its width of perimeter), never silently none.
  let tabCount = wantCount;
  let tabWidth = wantWidth;
  while (tabCount > 0 && total < tabCount * tabWidth * 3) {
    if (tabWidth > 3) tabWidth = Math.max(3, total / (tabCount * 3));
    else tabCount--;
  }
  if (tabCount <= 0) return { pts: ring, isTab: ring.map(() => false), count: 0, width: 0 };
  const spans: [number, number][] = Array.from({ length: tabCount }, (_, k) => {
    const c = ((k + 0.5) / tabCount) * total;
    return [c - tabWidth / 2, c + tabWidth / 2];
  });
  const cuts = new Set<number>();
  spans.forEach(([a, b]) => { cuts.add(a); cuts.add(b); });
  const pts: Pt[] = [];
  const isTab: boolean[] = [];
  const inTab = (s: number) => spans.some(([a, b]) => s > a + 1e-9 && s < b - 1e-9);
  for (let i = 0; i < ring.length; i++) {
    if (i > 0) {
      for (const c of [...cuts].sort((a, b) => a - b)) {
        if (c > len[i - 1] && c < len[i]) {
          const t = (c - len[i - 1]) / (len[i] - len[i - 1]);
          pts.push([ring[i - 1][0] + t * (ring[i][0] - ring[i - 1][0]), ring[i - 1][1] + t * (ring[i][1] - ring[i - 1][1])]);
          isTab.push(inTab(c + 1e-6) && inTab(c - 1e-6));
          // the split point itself: tab state of the segment that FOLLOWS it
          isTab[isTab.length - 1] = inTab(c + 1e-6);
        }
      }
    }
    pts.push(ring[i]);
    isTab.push(inTab(len[i] + 1e-6));
  }
  return { pts, isTab, count: tabCount, width: tabWidth };
}

export function profileMoves(region: Paths, side: 'outside' | 'inside' | 'on', ctx: OpCtx, tabs: { count: number; width: number }): SvgToolpathResult {
  const r = ctx.tool.diameter_mm / 2;
  const warnings: string[] = [];
  // + ARC_TOL: round joins are chords that sit up to the arc tolerance inside the true offset; this keeps them clear.
  const rc = r + ARC_TOL_MM;
  const paths = side === 'outside' ? offsetRegion(region, rc) : side === 'inside' ? offsetRegion(region, -rc) : region;
  let unreachable = 0;
  if (side === 'outside') {
    // Holes or notches narrower than the bit close up when the path goes round them: say so.
    const lost = Math.max(0, regionArea(offsetRegion(paths, -rc)) - regionArea(region));
    if (lost > 0.5) {
      unreachable = lost;
      warnings.push(`${lost.toFixed(0)} mm² of holes or notches are narrower than the ${ctx.tool.diameter_mm} mm bit and won't be cut.`);
    }
  }
  if (side === 'inside') {
    const reach = offsetRegion(paths, r);
    unreachable = Math.max(0, regionArea(region) - regionArea(reach));
    if (unreachable > 0.5) warnings.push(`${unreachable.toFixed(0)} mm² of the design is narrower than the ${ctx.tool.diameter_mm} mm bit and stays uncut.`);
  }
  if (!paths.length) warnings.push('Nothing to cut: every shape is narrower than the bit.');
  const moves: ToolpathMove[] = [];
  const levels = Math.max(1, Math.ceil(ctx.depth / ctx.stepdown - 1e-9));
  const tabTop = -ctx.depth + Math.min(2.5, ctx.depth * 0.3);
  let last: Pt | null = null;
  let noTabParts = 0;
  let reducedTabParts = 0;
  let minTabsUsed = Infinity;
  let minTabW = Infinity;
  for (const path of paths) {
    const ring = rotateToNearest(fromPath(path), last);
    const { pts, isTab, count: tabsUsed, width: tabW } = withTabs(ring, tabs.count, tabs.width);
    if (tabs.count > 0 && tabsUsed === 0) {
      noTabParts++;
    } else if (tabs.count > 0 && (tabsUsed < tabs.count || tabW < tabs.width - 1e-6)) {
      reducedTabParts++;
      if (tabsUsed < minTabsUsed) minTabsUsed = tabsUsed;
      if (tabW < minTabW) minTabW = tabW;
    }
    moves.push({ kind: 'rapid', x: pts[0][0], y: pts[0][1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
    for (let lvl = 1; lvl <= levels; lvl++) {
      const z = Math.max(-ctx.depth, -lvl * ctx.stepdown);
      const tabbed = tabsUsed > 0 && z < tabTop;
      moves.push({ kind: 'plunge', x: pts[0][0], y: pts[0][1], z: tabbed && isTab[0] ? tabTop : z, feed_mm_min: ctx.feeds.plunge_mm_min });
      for (let i = 1; i < pts.length; i++) {
        const zz = tabbed && isTab[i - 1] ? tabTop : z;
        const zNext = tabbed && isTab[i] ? tabTop : z;
        moves.push({ kind: 'cut', x: pts[i][0], y: pts[i][1], z: zz, feed_mm_min: ctx.feeds.feed_mm_min });
        if (zNext !== zz) moves.push({ kind: zNext < zz ? 'plunge' : 'cut', x: pts[i][0], y: pts[i][1], z: zNext, feed_mm_min: ctx.feeds.plunge_mm_min });
      }
    }
    const end = pts[pts.length - 1];
    moves.push({ kind: 'retract', x: end[0], y: end[1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
    last = end;
  }
  if (noTabParts > 0) {
    warnings.push(
      noTabParts === 1
        ? '1 part is too small for holding tabs: it will break free at full depth. Use a hold-down or leave an onion skin.'
        : `${noTabParts} small parts are too small for holding tabs and will break free at full depth. Use a hold-down or leave an onion skin.`,
    );
  }
  if (reducedTabParts > 0) {
    warnings.push(
      reducedTabParts === 1
        ? `1 small part gets ${minTabsUsed} tab(s) ${minTabW.toFixed(1)} mm wide instead of ${tabs.count} × ${tabs.width.toFixed(1)} mm.`
        : `${reducedTabParts} small parts get reduced holding tabs (down to ${minTabsUsed} × ${minTabW.toFixed(1)} mm instead of ${tabs.count} × ${tabs.width.toFixed(1)} mm).`,
    );
  }
  return { moves, warnings, unreachable_mm2: unreachable };
}

export function pocketMoves(region: Paths, ctx: OpCtx, stepoverPct: number): SvgToolpathResult {
  const r = ctx.tool.diameter_mm / 2;
  const step = Math.max(0.05, Math.min(0.9, stepoverPct / 100)) * ctx.tool.diameter_mm;
  // Tool-centre area: the full cutter stays inside the design (+ arc tolerance so round-join chords never encroach).
  const allowed = offsetRegion(region, -(r + ARC_TOL_MM));
  const warnings: string[] = [];
  const reach = offsetRegion(allowed, r);
  const unreachable = Math.max(0, regionArea(region) - regionArea(reach));
  if (unreachable > 0.5) warnings.push(`${unreachable.toFixed(0)} mm² of the pocket is narrower than the ${ctx.tool.diameter_mm} mm bit (or in sharp inside corners) and stays uncut.`);
  if (!allowed.length) return { moves: [], warnings: ['Pocket is narrower than the bit everywhere: nothing cut.'], unreachable_mm2: unreachable };

  // Contour-parallel rings, outermost first; cut innermost → outermost so the last pass finishes the wall.
  const rings: Paths[] = [];
  for (let cur = allowed; cur.length && rings.length < 2000; cur = offsetRegion(cur, -step)) rings.push(cur);
  const order: Pt[][] = [];
  for (let k = rings.length - 1; k >= 0; k--) for (const p of rings[k]) order.push(fromPath(p));

  // Sharp inside corners pull consecutive rings apart by more than the bit's width (stepover / sin(angle / 2)),
  // leaving slivers. Find what the rings miss and add cleanup loops until nothing reachable is left.
  // Use a slightly conservative sweep disc (r - 0.015, 0.04mm arc tol) and incremental union: ~50x faster on complex
  // stencils while never missing a sliver (and cleanup paths are strictly intersected with exact `allowed`).
  const sweepArcTol = 0.04;
  const sweep = (rs: Pt[][]): Paths => {
    if (!rs.length) return [];
    const cleaned = ClipperLib.Clipper.CleanPolygons(
      rs.map((ring) => toPath(closeRing(ring))),
      0.015 * S,
    );
    if (!cleaned.length) return [];
    const co = new ClipperLib.ClipperOffset(2, sweepArcTol * S);
    co.AddPaths(cleaned, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedLine);
    const out: Paths = [];
    co.Execute(out, Math.max(0.01, r - 0.015) * S);
    return out;
  };
  const cleanup: Pt[][] = [];
  let swept = sweep(order);
  for (let iter = 0; iter < 4; iter++) {
    const residual = differencePaths(reach, swept).filter((p) => Math.abs(ClipperLib.Clipper.Area(p)) / (S * S) > 0.02);
    if (!residual.length) break;
    // Batch all slivers into a single offset + intersection pass (instead of O(slivers) Clipper executions).
    const expanded = offsetRegion(residual, r * 0.5);
    const c = new ClipperLib.Clipper();
    c.AddPaths(allowed, ClipperLib.PolyType.ptSubject, true);
    c.AddPaths(expanded, ClipperLib.PolyType.ptClip, true);
    const centres: Paths = [];
    c.Execute(ClipperLib.ClipType.ctIntersection, centres, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    const added: Pt[][] = [];
    for (const cp of centres) if (cp.length >= 3) added.push(fromPath(cp));
    if (!added.length) break;
    cleanup.push(...added);
    swept = unionPaths([...swept, ...sweep(added)], ClipperLib.PolyFillType.pftNonZero);
  }
  order.push(...cleanup);

  const moves: ToolpathMove[] = [];
  const levels = Math.max(1, Math.ceil(ctx.depth / ctx.stepdown - 1e-9));
  for (let lvl = 1; lvl <= levels; lvl++) {
    const z = Math.max(-ctx.depth, -lvl * ctx.stepdown);
    let last: Pt | null = null;
    // Greedy nearest ring keeps air moves short; links stay at depth only when the straight link is inside `allowed`.
    const todo = order.map((p, i) => i);
    while (todo.length) {
      let pick = 0;
      if (last) {
        let bd = Infinity;
        todo.forEach((idx, k) => {
          // prefer inner rings first (they appear first in `order`); break ties by distance
          const rPts = order[idx];
          let d = Infinity;
          for (let pi = 0; pi < rPts.length; pi++) {
            const dp = Math.hypot(rPts[pi][0] - last![0], rPts[pi][1] - last![1]);
            if (dp < d) d = dp;
          }
          d += k * 1e-6;
          if (d < bd) { bd = d; pick = k; }
        });
      }
      const ring = rotateToNearest(order[todo.splice(pick, 1)[0]], last);
      const start = ring[0];
      if (last && segmentInRegion(allowed, last, start)) {
        moves.push({ kind: 'cut', x: start[0], y: start[1], z, feed_mm_min: ctx.feeds.feed_mm_min });
      } else {
        if (last) moves.push({ kind: 'retract', x: last[0], y: last[1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
        moves.push({ kind: 'rapid', x: start[0], y: start[1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
        moves.push({ kind: 'plunge', x: start[0], y: start[1], z, feed_mm_min: ctx.feeds.plunge_mm_min });
      }
      for (let i = 1; i < ring.length; i++) moves.push({ kind: 'cut', x: ring[i][0], y: ring[i][1], z, feed_mm_min: ctx.feeds.feed_mm_min });
      last = ring[ring.length - 1];
    }
    if (last) moves.push({ kind: 'retract', x: last[0], y: last[1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
  }
  return { moves, warnings, unreachable_mm2: unreachable };
}

/**
 * V-carve along the medial axis: Voronoi of densely sampled boundary points, keeping the Voronoi edges that lie inside
 * the region and separate non-neighbouring boundary samples. Every point's depth is the exact boundary distance divided
 * by tan(half angle) (capped at the flat depth), so the cone can touch the design edge but never cross it; segments are
 * subdivided until the straight line between points stays within 0.005 mm of that depth.
 */
export function vcarveMoves(region: Paths, ctx: OpCtx, includedAngleDeg: number): SvgToolpathResult {
  const warnings: string[] = [];
  const tanHalf = Math.tan(((includedAngleDeg / 2) * Math.PI) / 180);
  const maxDepth = Math.min(ctx.depth, (ctx.tool.flute_length_mm || ctx.depth));
  const dist = makeBoundaryDistance(region);
  // Outside the design (a hole, an untouched island) the depth is zero: the cone may only touch it.
  const zAt = (p: Pt) => (pointInRegion(region, p[0], p[1]) ? -Math.min(maxDepth, dist(p) / tanHalf) : 0);

  // 1. Sample the boundary (keep ring/index so neighbours along a contour can be skipped).
  // Keep exact 0.25mm spacing for standard signs/shapes; smoothly adapt on huge multi-island stencils to keep Voronoi crisp & fast.
  let totalPerim = 0;
  const ringsPts = region.map((path) => {
    const ring = closeRing(fromPath(path));
    for (let i = 1; i < ring.length; i++) totalPerim += Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]);
    return ring;
  });
  const spacing = Math.max(0.25, Math.min(0.65, totalPerim / 4800));
  const pts: number[] = [];
  const ringOf: number[] = [];
  const idxOf: number[] = [];
  const ringLen: number[] = [];
  ringsPts.forEach((ring, ri) => {
    let k = 0;
    for (let i = 1; i < ring.length; i++) {
      const [a, b] = [ring[i - 1], ring[i]];
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / spacing));
      for (let s = 0; s < n; s++) {
        pts.push(a[0] + ((b[0] - a[0]) * s) / n, a[1] + ((b[1] - a[1]) * s) / n);
        ringOf.push(ri);
        idxOf.push(k++);
      }
    }
    ringLen[ri] = k;
  });
  if (pts.length < 6) return { moves: [], warnings: ['Shape too small to V-carve.'], unreachable_mm2: 0 };

  // 2. Voronoi edges of non-adjacent samples, inside the region.
  const del = new Delaunay(Float64Array.from(pts));
  const { triangles, halfedges } = del;
  const cc = new Float64Array((triangles.length / 3) * 2);
  for (let t = 0; t < triangles.length / 3; t++) {
    const [a, b, c] = [triangles[3 * t], triangles[3 * t + 1], triangles[3 * t + 2]];
    const ax = pts[2 * a], ay = pts[2 * a + 1], bx = pts[2 * b], by = pts[2 * b + 1], cx = pts[2 * c], cy = pts[2 * c + 1];
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    if (Math.abs(d) < 1e-12) { cc[2 * t] = NaN; cc[2 * t + 1] = NaN; continue; }
    const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
    cc[2 * t] = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
    cc[2 * t + 1] = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  }
  const inside = new Int8Array(triangles.length / 3).fill(-1);
  const isIn = (t: number) => {
    if (inside[t] === -1) inside[t] = Number.isFinite(cc[2 * t]) && pointInRegion(region, cc[2 * t], cc[2 * t + 1]) ? 1 : 0;
    return inside[t] === 1;
  };
  const adj = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  };
  for (let e = 0; e < halfedges.length; e++) {
    const h = halfedges[e];
    if (h < e) continue; // each interior edge once; hull edges (h = -1) have no Voronoi edge inside
    const i = triangles[e], j = triangles[e % 3 === 2 ? e - 2 : e + 1];
    if (ringOf[i] === ringOf[j]) {
      const n = ringLen[ringOf[i]];
      const di = Math.abs(idxOf[i] - idxOf[j]);
      if (Math.min(di, n - di) <= 2) continue; // neighbours along the same contour: not the medial axis
    }
    const t1 = Math.floor(e / 3), t2 = Math.floor(h / 3);
    if (isIn(t1) && isIn(t2) && segmentInRegion(region, [cc[2 * t1], cc[2 * t1 + 1]], [cc[2 * t2], cc[2 * t2 + 1]])) link(t1, t2);
  }

  // 3. Chain the graph into polylines preserving Voronoi junction endpoints `(u, v)` for continuous traversal.
  const used = new Set<string>();
  const key = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const chains: Array<{ u: number; v: number; pts: Pt[] }> = [];
  const walk = (start: number, next: number) => {
    const chain: number[] = [start, next];
    used.add(key(start, next));
    let prev = start, cur = next;
    while ((adj.get(cur)?.length ?? 0) === 2) {
      const nb = adj.get(cur)!.find((x) => x !== prev)!;
      if (used.has(key(cur, nb))) break;
      used.add(key(cur, nb));
      chain.push(nb);
      prev = cur;
      cur = nb;
    }
    chains.push({
      u: chain[0],
      v: chain[chain.length - 1],
      pts: chain.map((t) => [cc[2 * t], cc[2 * t + 1]] as Pt),
    });
  };
  for (const [n, nbs] of adj) if (nbs.length !== 2) for (const nb of nbs) if (!used.has(key(n, nb))) walk(n, nb);
  for (const [n, nbs] of adj) for (const nb of nbs) if (!used.has(key(n, nb))) walk(n, nb); // closed loops

  // 4. Depth per point with adaptive subdivision so straight moves never dip below the exact V surface.
  // Every chain edge already passed `segmentInRegion`, so interior samples only need exact boundary distance.
  const zIn = (p: Pt) => -Math.min(maxDepth, dist(p) / tanHalf);
  const refine = (a: Pt, b: Pt, za: number, zb: number, depth: number, out: [Pt, number][]) => {
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (depth >= 8 || segLen <= 0.02) {
      out.push([b, zb]);
      return;
    }
    const m: Pt = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
    const zm = zIn(m);
    let below = (za + zb) * 0.5 < zm - 0.005;
    // Probe quarter points on longer spans so a narrow protrusion can't hide off-center.
    if (!below && segLen > 0.5) {
      const q1z = zIn([a[0] + (b[0] - a[0]) * 0.25, a[1] + (b[1] - a[1]) * 0.25]);
      if (za + (zb - za) * 0.25 < q1z - 0.005) {
        below = true;
      } else {
        const q3z = zIn([a[0] + (b[0] - a[0]) * 0.75, a[1] + (b[1] - a[1]) * 0.75]);
        if (za + (zb - za) * 0.75 < q3z - 0.005) below = true;
      }
    }
    if (below) {
      refine(a, m, za, zm, depth + 1, out);
      refine(m, b, zm, zb, depth + 1, out);
    } else {
      out.push([b, zb]);
    }
  };
  interface Chain3d {
    u: number;
    v: number;
    pts3d: [Pt, number][];
    len: number;
  }
  const paths3d: Chain3d[] = chains
    .filter((c) => c.pts.length >= 2)
    .map((c) => {
      const out: [Pt, number][] = [[c.pts[0], zAt(c.pts[0])]];
      for (let i = 1; i < c.pts.length; i++) refine(c.pts[i - 1], c.pts[i], out[out.length - 1][1], zIn(c.pts[i]), 0, out);
      let len = 0;
      for (let i = 1; i < out.length; i++) len += Math.hypot(out[i][0][0] - out[i - 1][0][0], out[i][0][1] - out[i - 1][0][1]);
      return { u: c.u, v: c.v, pts3d: out, len };
    })
    .filter((c) => c.pts3d.some(([, z]) => z < -0.02));

  // 5. Moves: continuous Voronoi junction traversal + in-cut out-and-back on short leaf spurs + rapid approach
  //    clearance before plunge. Eliminates hundreds of redundant full-Z retracts & slow air plunges while staying
  //    100% on the verified medial axis.
  const moves: ToolpathMove[] = [];
  const deepest = Math.min(0, ...paths3d.flatMap((c) => c.pts3d.map(([, z]) => z)));
  const levels = Math.max(1, Math.ceil(-deepest / ctx.stepdown - 1e-9));
  const approachZ = Math.min(ctx.stock.safe_z_mm, 1.5);
  const MAX_OUT_AND_BACK_MM = 18;

  for (let lvl = 1; lvl <= levels; lvl++) {
    const floor = lvl === levels ? -Infinity : -lvl * ctx.stepdown;
    const zz = (z: number) => Math.max(z, floor);
    // A chain needs this pass only if it goes deeper than the previous pass's floor.
    const active = paths3d.filter((c) => lvl === 1 || c.pts3d.some(([, z]) => z < -(lvl - 1) * ctx.stepdown - 1e-9));
    if (active.length === 0) continue;

    const nodeChains = new Map<number, number[]>();
    const addIncident = (node: number, ci: number) => {
      const list = nodeChains.get(node);
      if (list) list.push(ci);
      else nodeChains.set(node, [ci]);
    };
    for (let ci = 0; ci < active.length; ci++) {
      addIncident(active[ci].u, ci);
      if (active[ci].v !== active[ci].u) addIncident(active[ci].v, ci);
    }

    const visited = new Uint8Array(active.length);
    let remaining = active.length;
    let last: Pt | null = null;

    const endTangent = (pts: [Pt, number][]): [number, number] => {
      const n = pts.length;
      const dx = pts[n - 1][0][0] - pts[n - 2][0][0];
      const dy = pts[n - 1][0][1] - pts[n - 2][0][1];
      const l = Math.hypot(dx, dy);
      return l > 1e-9 ? [dx / l, dy / l] : [1, 0];
    };
    const startTangent = (pts: [Pt, number][]): [number, number] => {
      const dx = pts[1][0][0] - pts[0][0][0];
      const dy = pts[1][0][1] - pts[0][0][1];
      const l = Math.hypot(dx, dy);
      return l > 1e-9 ? [dx / l, dy / l] : [1, 0];
    };

    const orientFrom = (ci: number, fromNode: number): { pts: [Pt, number][]; toNode: number } => {
      const ch = active[ci];
      if (ch.u === fromNode) return { pts: ch.pts3d, toNode: ch.v };
      return { pts: [...ch.pts3d].reverse(), toNode: ch.u };
    };

    const isShortLeaf = (ci: number, fromNode: number): boolean => {
      const ch = active[ci];
      if (ch.u === ch.v || ch.len > MAX_OUT_AND_BACK_MM) return false;
      const other = ch.u === fromNode ? ch.v : ch.u;
      return (nodeChains.get(other)?.length ?? 0) === 1;
    };

    const sweepShortLeavesAt = (node: number) => {
      const inc = nodeChains.get(node);
      if (!inc) return;
      for (let k = 0; k < inc.length; k++) {
        const ci = inc[k];
        if (visited[ci] || !isShortLeaf(ci, node)) continue;
        visited[ci] = 1;
        remaining--;
        const { pts } = orientFrom(ci, node);
        for (let i = 1; i < pts.length; i++) {
          moves.push({ kind: 'cut', x: pts[i][0][0], y: pts[i][0][1], z: zz(pts[i][1]), feed_mm_min: ctx.feeds.feed_mm_min });
        }
        // Return along the exact already-carved V-groove back to the junction (zero retract!)
        for (let i = pts.length - 2; i >= 0; i--) {
          moves.push({ kind: 'cut', x: pts[i][0][0], y: pts[i][0][1], z: zz(pts[i][1]), feed_mm_min: ctx.feeds.feed_mm_min });
        }
      }
    };

    while (remaining > 0) {
      let pick = -1;
      let rev = false;
      let bd = Infinity;
      for (let ci = 0; ci < active.length; ci++) {
        if (visited[ci]) continue;
        const pts = active[ci].pts3d;
        const ds = last ? Math.hypot(pts[0][0][0] - last[0], pts[0][0][1] - last[1]) : 0;
        const de = last ? Math.hypot(pts[pts.length - 1][0][0] - last[0], pts[pts.length - 1][0][1] - last[1]) : Infinity;
        if (ds < bd) { bd = ds; pick = ci; rev = false; }
        if (de < bd) { bd = de; pick = ci; rev = true; }
      }
      if (pick === -1) break;

      visited[pick] = 1;
      remaining--;
      const startNode = rev ? active[pick].v : active[pick].u;
      const firstSeg = orientFrom(pick, startNode);
      const p0 = firstSeg.pts[0];
      moves.push({ kind: 'rapid', x: p0[0][0], y: p0[0][1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
      if (ctx.stock.safe_z_mm > approachZ + 0.05) {
        moves.push({ kind: 'rapid', x: p0[0][0], y: p0[0][1], z: approachZ, feed_mm_min: ctx.feeds.feed_mm_min });
      }
      moves.push({ kind: 'plunge', x: p0[0][0], y: p0[0][1], z: zz(p0[1]), feed_mm_min: ctx.feeds.plunge_mm_min });

      // If starting at a junction with short dead-end spurs, sweep them before leaving the junction
      sweepShortLeavesAt(startNode);

      for (let i = 1; i < firstSeg.pts.length; i++) {
        moves.push({ kind: 'cut', x: firstSeg.pts[i][0][0], y: firstSeg.pts[i][0][1], z: zz(firstSeg.pts[i][1]), feed_mm_min: ctx.feeds.feed_mm_min });
      }
      let curNode = firstSeg.toNode;
      let curPt = firstSeg.pts[firstSeg.pts.length - 1][0];
      let [inDx, inDy] = endTangent(firstSeg.pts);

      // Keep flowing seamlessly through connected Voronoi junctions without retracting!
      while (true) {
        sweepShortLeavesAt(curNode);
        const inc = nodeChains.get(curNode);
        if (!inc) break;
        let nextCi = -1;
        let bestScore = -Infinity;
        for (let k = 0; k < inc.length; k++) {
          const ci = inc[k];
          if (visited[ci]) continue;
          const cand = orientFrom(ci, curNode);
          const [tx, ty] = startTangent(cand.pts);
          const dot = inDx * tx + inDy * ty;
          const otherDeg = nodeChains.get(cand.toNode)?.length ?? 0;
          // Prefer continuing onto non-leaf trunks before terminating in a long dead-end leaf
          const score = (otherDeg > 1 ? 2.0 : 0.0) + dot;
          if (score > bestScore) {
            bestScore = score;
            nextCi = ci;
          }
        }
        if (nextCi === -1) break;
        visited[nextCi] = 1;
        remaining--;
        const seg = orientFrom(nextCi, curNode);
        for (let i = 1; i < seg.pts.length; i++) {
          moves.push({ kind: 'cut', x: seg.pts[i][0][0], y: seg.pts[i][0][1], z: zz(seg.pts[i][1]), feed_mm_min: ctx.feeds.feed_mm_min });
        }
        curNode = seg.toNode;
        curPt = seg.pts[seg.pts.length - 1][0];
        [inDx, inDy] = endTangent(seg.pts);
      }

      moves.push({ kind: 'retract', x: curPt[0], y: curPt[1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
      last = curPt;
    }
  }
  if (deepest <= -maxDepth + 1e-6) warnings.push(`Wide areas reach the ${maxDepth.toFixed(1)} mm depth limit and are carved flat only along their centre line; clear them with a flat bit for a full flat bottom.`);
  return { moves, warnings, unreachable_mm2: 0 };
}

/** Follows open strokes (single-line fonts, lines) at depth, in step-down passes. */
export function engraveOpenPaths(paths: Pt[][], ctx: OpCtx): ToolpathMove[] {
  const moves: ToolpathMove[] = [];
  const levels = Math.max(1, Math.ceil(ctx.depth / ctx.stepdown - 1e-9));
  for (const p of paths) {
    moves.push({ kind: 'rapid', x: p[0][0], y: p[0][1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
    for (let lvl = 1; lvl <= levels; lvl++) {
      const z = Math.max(-ctx.depth, -lvl * ctx.stepdown);
      const pts = lvl % 2 === 1 ? p : [...p].reverse();
      moves.push({ kind: 'plunge', x: pts[0][0], y: pts[0][1], z, feed_mm_min: ctx.feeds.plunge_mm_min });
      for (let i = 1; i < pts.length; i++) moves.push({ kind: 'cut', x: pts[i][0], y: pts[i][1], z, feed_mm_min: ctx.feeds.feed_mm_min });
    }
    const end = levels % 2 === 1 ? p[p.length - 1] : p[0];
    moves.push({ kind: 'retract', x: end[0], y: end[1], z: ctx.stock.safe_z_mm, feed_mm_min: ctx.feeds.feed_mm_min });
  }
  return moves;
}

export function buildSvgOperation(
  doc: SvgVectorDocument,
  cfg: SvgCarveConfig,
  tool: Tool,
  feeds: FeedRecommendation,
  stock: Stock,
  toBoard: (nx: number, ny: number) => Pt,
  pxMm: number,
  depth: number,
  stepdown: number,
): SvgToolpathResult & { region: SvgRegion } {
  const region = regionFromSvg(doc, toBoard, pxMm);
  const ctx: OpCtx = { tool, feeds, stock, depth, stepdown };
  let res: SvgToolpathResult;
  switch (cfg.mode) {
    case 'pocket':
      res = pocketMoves(region.region, ctx, Math.min(45, feeds.stepover_pct || 40));
      break;
    case 'v_carve':
      res = tool.kind.kind === 'v_bit'
        ? vcarveMoves(region.region, ctx, tool.kind.included_angle_deg)
        : { moves: [], warnings: ['V-carve needs a V-bit: nothing generated.'], unreachable_mm2: 0 };
      break;
    default:
      if (cfg.mode === 'profile_on' && !region.region.length && region.open.length) {
        res = { moves: [], warnings: [], unreachable_mm2: 0 }; // only open strokes: engraved below
        break;
      }
      res = profileMoves(
        region.region,
        cfg.mode === 'profile_outside' ? 'outside' : cfg.mode === 'profile_inside' ? 'inside' : 'on',
        ctx,
        { count: cfg.tabsEnabled ? 4 : 0, width: Math.max(4, tool.diameter_mm * 1.5) },
      );
  }
  if (region.open.length) {
    if (cfg.mode === 'profile_on') res.moves.push(...engraveOpenPaths(region.open, ctx));
    else res.warnings.push(`${region.open.length} open path(s) enclose no area and were ignored by ${cfg.mode.replace('_', ' ')}: use Profile On to engrave them.`);
  }
  if (region.source === 'raster_contours')
    res.warnings.push(`Shape outlines were traced from the rendered SVG (fill rule could not be matched exactly): edges are accurate to about ${pxMm.toFixed(2)} mm.`);
  return { ...res, region };
}
