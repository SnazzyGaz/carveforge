/**
 * Fast, spec-compliant pure-JS SVG path `d` parser & adaptive flattener.
 *
 * Replaces Chromium's O(N_beziers) DOM `getPointAtLength()` loop and its 360-point cap,
 * parsing complex multi-thousand-command portrait/CAD SVGs in milliseconds with crisp
 * chord-tolerance curve fidelity.
 */

export interface FlattenedSubpath {
  points: Array<[number, number]>;
  closed: boolean;
}

const TOKEN_RE = /[MmZzLlHhVvCcSsQqTtAa]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;

function cubicFlatEnough(
  x0: number, y0: number,
  x1: number, y1: number,
  x2: number, y2: number,
  x3: number, y3: number,
  tolSq: number,
): boolean {
  const dx = x3 - x0;
  const dy = y3 - y0;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    const d1 = (x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0);
    const d2 = (x2 - x0) * (x2 - x0) + (y2 - y0) * (y2 - y0);
    return Math.max(d1, d2) <= tolSq;
  }
  const c1 = (x1 - x0) * dy - (y1 - y0) * dx;
  const c2 = (x2 - x0) * dy - (y2 - y0) * dx;
  // Exact Wang bound: max deviation of a cubic from its chord <= (3/4) * max(dist(P1), dist(P2)).
  // Using 1.0x (slightly tighter than 3/4) keeps curves comfortably inside chordTol.
  return c1 * c1 <= tolSq * lenSq && c2 * c2 <= tolSq * lenSq;
}

function flattenCubic(
  x0: number, y0: number,
  x1: number, y1: number,
  x2: number, y2: number,
  x3: number, y3: number,
  tolSq: number,
  out: Array<[number, number]>,
  depth = 0,
): void {
  if (depth >= 10 || cubicFlatEnough(x0, y0, x1, y1, x2, y2, x3, y3, tolSq)) {
    out.push([x3, y3]);
    return;
  }
  const x01 = (x0 + x1) * 0.5, y01 = (y0 + y1) * 0.5;
  const x12 = (x1 + x2) * 0.5, y12 = (y1 + y2) * 0.5;
  const x23 = (x2 + x3) * 0.5, y23 = (y2 + y3) * 0.5;
  const x012 = (x01 + x12) * 0.5, y012 = (y01 + y12) * 0.5;
  const x123 = (x12 + x23) * 0.5, y123 = (y12 + y23) * 0.5;
  const x0123 = (x012 + x123) * 0.5, y0123 = (y012 + y123) * 0.5;
  flattenCubic(x0, y0, x01, y01, x012, y012, x0123, y0123, tolSq, out, depth + 1);
  flattenCubic(x0123, y0123, x123, y123, x23, y23, x3, y3, tolSq, out, depth + 1);
}

function flattenQuad(
  x0: number, y0: number,
  x1: number, y1: number,
  x2: number, y2: number,
  tolSq: number,
  out: Array<[number, number]>,
  depth = 0,
): void {
  // Exact quadratic deviation at t=0.5 is 0.5 * |M - P1|
  const mx = (x0 + x2) * 0.5 - x1;
  const my = (y0 + y2) * 0.5 - y1;
  if (depth >= 10 || 0.25 * (mx * mx + my * my) <= tolSq) {
    out.push([x2, y2]);
    return;
  }
  const x01 = (x0 + x1) * 0.5, y01 = (y0 + y1) * 0.5;
  const x12 = (x1 + x2) * 0.5, y12 = (y1 + y2) * 0.5;
  const xm = (x01 + x12) * 0.5, ym = (y01 + y12) * 0.5;
  flattenQuad(x0, y0, x01, y01, xm, ym, tolSq, out, depth + 1);
  flattenQuad(xm, ym, x12, y12, x2, y2, tolSq, out, depth + 1);
}

/** SVG 1.1 F.6.5 endpoint-to-center elliptical arc flattening within `chordTol`. */
function flattenArc(
  x1: number, y1: number,
  rxIn: number, ryIn: number,
  xAxisRotDeg: number,
  largeArc: number,
  sweep: number,
  x2: number, y2: number,
  chordTol: number,
  out: Array<[number, number]>,
): void {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-9) return;
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-9 || ry < 1e-9) {
    out.push([x2, y2]);
    return;
  }
  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) * 0.5;
  const dy2 = (y1 - y2) * 0.5;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  // Ensure radii are large enough
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = Math.max(1e-12, rx2 * y1p2 + ry2 * x1p2);
  const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(num / den);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) * 0.5;

  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const a = Math.acos(Math.max(-1, Math.min(1, dot / Math.max(1e-12, len))));
    return ux * vy - uy * vx < 0 ? -a : a;
  };

  const vx0 = (x1p - cxp) / rx;
  const vy0 = (y1p - cyp) / ry;
  const vx1 = (-x1p - cxp) / rx;
  const vy1 = (-y1p - cyp) / ry;

  const theta1 = angle(1, 0, vx0, vy0);
  let dTheta = angle(vx0, vy0, vx1, vy1);
  if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
  else if (sweep && dTheta < 0) dTheta += Math.PI * 2;

  const rMax = Math.max(rx, ry);
  const stepAngle =
    rMax > chordTol ? 2 * Math.acos(Math.max(-1, Math.min(1, 1 - chordTol / rMax))) : Math.PI / 2;
  const steps = Math.max(2, Math.min(512, Math.ceil(Math.abs(dTheta) / Math.max(0.015, stepAngle))));

  for (let i = 1; i <= steps; i++) {
    if (i === steps) {
      out.push([x2, y2]);
      break;
    }
    const th = theta1 + (dTheta * i) / steps;
    const ct = Math.cos(th);
    const st = Math.sin(th);
    const x = cosPhi * (rx * ct) - sinPhi * (ry * st) + cx;
    const y = sinPhi * (rx * ct) + cosPhi * (ry * st) + cy;
    out.push([x, y]);
  }
}

/**
 * Parses an SVG path `d` attribute into flattened subpaths in the path's local coordinate space.
 * Handles all SVG 1.1/2.0 commands including packed arc flags (e.g. `A10,10 0 0120,20`).
 */
export function flattenSvgPathD(d: string, chordTol: number): FlattenedSubpath[] {
  const rawTokens = d.match(TOKEN_RE);
  if (!rawTokens || rawTokens.length === 0) return [];

  const tol = Math.max(1e-4, chordTol);
  const tolSq = tol * tol;

  // Token stream with special single-char flag reader for SVG `A/a` commands
  let ti = 0;
  let flagBuf = '';
  const peekIsCommand = () => flagBuf.length === 0 && ti < rawTokens.length && /^[A-Za-z]$/.test(rawTokens[ti]);
  const hasMore = () => flagBuf.length > 0 || ti < rawTokens.length;

  const readNum = (): number => {
    if (flagBuf.length > 0) {
      const n = parseFloat(flagBuf);
      flagBuf = '';
      return n;
    }
    if (ti >= rawTokens.length) return NaN;
    return parseFloat(rawTokens[ti++]);
  };

  const readFlag = (): number => {
    if (flagBuf.length === 0) {
      if (ti >= rawTokens.length) return NaN;
      flagBuf = rawTokens[ti++];
    }
    const ch = flagBuf[0];
    flagBuf = flagBuf.slice(1);
    return ch === '1' ? 1 : 0;
  };

  const subpaths: FlattenedSubpath[] = [];
  let curPts: Array<[number, number]> = [];
  let cx = 0, cy = 0;
  let sx = 0, sy = 0;
  let lastCmd = '';
  let lastCpx = 0, lastCpy = 0;
  let lastQpx = 0, lastQpy = 0;

  const finishSubpath = (closed: boolean) => {
    if (curPts.length >= 2) {
      if (closed) {
        const f = curPts[0];
        const l = curPts[curPts.length - 1];
        if (Math.hypot(f[0] - l[0], f[1] - l[1]) > 1e-6) {
          curPts.push([f[0], f[1]]);
        }
      }
      subpaths.push({ points: curPts, closed });
    }
    curPts = [];
  };

  let cmd = '';
  while (hasMore()) {
    if (peekIsCommand()) {
      cmd = rawTokens[ti++];
    } else if (!cmd) {
      break;
    }

    const rel = cmd >= 'a' && cmd <= 'z';
    const up = cmd.toUpperCase();

    if (up === 'Z') {
      cx = sx;
      cy = sy;
      finishSubpath(true);
      lastCmd = cmd;
      cmd = '';
      continue;
    }

    if (up === 'M') {
      const x = readNum();
      const y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      if (curPts.length > 0) finishSubpath(false);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      sx = cx;
      sy = cy;
      curPts = [[cx, cy]];
      lastCmd = cmd;
      // Subsequent coordinate pairs after M/m are implicit L/l
      cmd = rel ? 'l' : 'L';
      continue;
    }

    if (up === 'L') {
      const x = readNum();
      const y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([sx, sy]);
      curPts.push([cx, cy]);
      lastCmd = cmd;
      continue;
    }

    if (up === 'H') {
      const x = readNum();
      if (!Number.isFinite(x)) break;
      cx = rel ? cx + x : x;
      if (curPts.length === 0) curPts.push([sx, sy]);
      curPts.push([cx, cy]);
      lastCmd = cmd;
      continue;
    }

    if (up === 'V') {
      const y = readNum();
      if (!Number.isFinite(y)) break;
      cy = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([sx, sy]);
      curPts.push([cx, cy]);
      lastCmd = cmd;
      continue;
    }

    if (up === 'C') {
      const x1 = readNum(), y1 = readNum();
      const x2 = readNum(), y2 = readNum();
      const x = readNum(), y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      const ax1 = rel ? cx + x1 : x1, ay1 = rel ? cy + y1 : y1;
      const ax2 = rel ? cx + x2 : x2, ay2 = rel ? cy + y2 : y2;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([cx, cy]);
      flattenCubic(cx, cy, ax1, ay1, ax2, ay2, ax, ay, tolSq, curPts);
      lastCpx = ax2;
      lastCpy = ay2;
      cx = ax;
      cy = ay;
      lastCmd = cmd;
      continue;
    }

    if (up === 'S') {
      const x2 = readNum(), y2 = readNum();
      const x = readNum(), y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      const prevUp = lastCmd.toUpperCase();
      const ax1 = prevUp === 'C' || prevUp === 'S' ? 2 * cx - lastCpx : cx;
      const ay1 = prevUp === 'C' || prevUp === 'S' ? 2 * cy - lastCpy : cy;
      const ax2 = rel ? cx + x2 : x2, ay2 = rel ? cy + y2 : y2;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([cx, cy]);
      flattenCubic(cx, cy, ax1, ay1, ax2, ay2, ax, ay, tolSq, curPts);
      lastCpx = ax2;
      lastCpy = ay2;
      cx = ax;
      cy = ay;
      lastCmd = cmd;
      continue;
    }

    if (up === 'Q') {
      const x1 = readNum(), y1 = readNum();
      const x = readNum(), y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      const ax1 = rel ? cx + x1 : x1, ay1 = rel ? cy + y1 : y1;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([cx, cy]);
      flattenQuad(cx, cy, ax1, ay1, ax, ay, tolSq, curPts);
      lastQpx = ax1;
      lastQpy = ay1;
      cx = ax;
      cy = ay;
      lastCmd = cmd;
      continue;
    }

    if (up === 'T') {
      const x = readNum(), y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      const prevUp = lastCmd.toUpperCase();
      const ax1 = prevUp === 'Q' || prevUp === 'T' ? 2 * cx - lastQpx : cx;
      const ay1 = prevUp === 'Q' || prevUp === 'T' ? 2 * cy - lastQpy : cy;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([cx, cy]);
      flattenQuad(cx, cy, ax1, ay1, ax, ay, tolSq, curPts);
      lastQpx = ax1;
      lastQpy = ay1;
      cx = ax;
      cy = ay;
      lastCmd = cmd;
      continue;
    }

    if (up === 'A') {
      const rx = readNum(), ry = readNum();
      const rot = readNum();
      const largeArc = readFlag();
      const sweep = readFlag();
      const x = readNum(), y = readNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      const ax = rel ? cx + x : x, ay = rel ? cy + y : y;
      if (curPts.length === 0) curPts.push([cx, cy]);
      flattenArc(cx, cy, rx, ry, rot, largeArc, sweep, ax, ay, tol, curPts);
      cx = ax;
      cy = ay;
      lastCmd = cmd;
      continue;
    }

    break;
  }

  if (curPts.length > 0) finishSubpath(false);
  return subpaths;
}
