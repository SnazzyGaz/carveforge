import { describe, it, expect } from 'vitest';
import { flattenSvgPathD } from './svgPathParser';

describe('flattenSvgPathD', () => {
  it('parses multi-subpath closed paths with H/V/L/Z', () => {
    const subs = flattenSvgPathD('M 0 0 H 10 V 10 H 0 Z m 2 2 l 4 0 0 4 -4 0 z', 0.05);
    expect(subs).toHaveLength(2);
    expect(subs[0].closed).toBe(true);
    expect(subs[0].points[0]).toEqual([0, 0]);
    expect(subs[0].points[subs[0].points.length - 1]).toEqual([0, 0]);
    expect(subs[1].closed).toBe(true);
    expect(subs[1].points[0]).toEqual([2, 2]);
  });

  it('adaptively flattens cubic and smooth cubic Beziers within tolerance', () => {
    const subs = flattenSvgPathD('M 0 0 C 0 100 100 100 100 0 S 200 -100 200 0', 0.05);
    expect(subs).toHaveLength(1);
    expect(subs[0].closed).toBe(false);
    expect(subs[0].points.length).toBeGreaterThan(20);
    expect(subs[0].points[0]).toEqual([0, 0]);
    const last = subs[0].points[subs[0].points.length - 1];
    expect(last[0]).toBeCloseTo(200, 4);
    expect(last[1]).toBeCloseTo(0, 4);
  });

  it('parses elliptical arcs including packed flags (01/10) without spaces', () => {
    const subs = flattenSvgPathD('M 10 0 A10,10 0 0120,10 A10 10 0 1 0 0 10 Z', 0.05);
    expect(subs).toHaveLength(1);
    expect(subs[0].closed).toBe(true);
    expect(subs[0].points.length).toBeGreaterThan(20);
    // Verify intermediate point on first quarter arc lies near circle radius 10 centered at (10,10)
    const pt = subs[0].points[Math.floor(subs[0].points.length * 0.1)];
    expect(Math.hypot(pt[0] - 10, pt[1] - 10)).toBeCloseTo(10, 1);
  });

  it('handles quadratic and smooth quadratic curves (Q/T)', () => {
    const subs = flattenSvgPathD('M 0 0 Q 50 100 100 0 T 200 0', 0.05);
    expect(subs).toHaveLength(1);
    expect(subs[0].points.length).toBeGreaterThan(15);
    expect(subs[0].points[subs[0].points.length - 1]).toEqual([200, 0]);
  });
});
