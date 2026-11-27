import { describe, expect, it } from 'vitest';
import {
  computeDropCutterSurface,
  postProcessGcode,
  runCamPipeline,
  runPreflightAudit,
  simplifyCollinearMoves,
  type CamPipelineConfig,
} from './camEngine';
import {
  DEFAULT_MACHINES,
  DEFAULT_TOOLS,
  type ClampZone,
  type Heightfield,
  type Stock,
  type SvgVectorDocument,
  type Toolpath,
  type ToolpathMove,
} from './types';

function makeStock(w = 100, h = 100, t = 19): Stock {
  return {
    width_mm: w,
    height_mm: h,
    thickness_mm: t,
    origin: 'top_front_left',
    safe_z_mm: 14,
    material_id: 'walnut',
  };
}

function makeBaseCfg(overrides: Partial<CamPipelineConfig> = {}): CamPipelineConfig {
  return {
    enableRoughing: true,
    roughTool: DEFAULT_TOOLS[0], // 1/4" (6.35mm) Flat Endmill
    roughRpm: 18000,
    roughFeed: 2000,
    roughPlunge: 600,
    roughStepdown: 3.0,
    roughStepoverPct: 45,
    roughAllowanceMm: 0.5,
    enableFinishing: false,
    finishTool: DEFAULT_TOOLS[3], // R0.5mm Tapered Ball Nose
    finishRpm: 18000,
    finishFeed: 1800,
    finishPlunge: 500,
    finishStepoverPct: 12,
    finishAngleDeg: 0,
    enableRestMachining: false,
    restThresholdMm: 0.15,
    enableProfileCutout: false,
    tabCount: 4,
    tabWidthMm: 8,
    tabHeightMm: 3,
    ...overrides,
  };
}

describe('CarveForge Browser CAM Engine — Safety & Geometry Audit Suite', () => {
  it('1. Roughing ramps & cuts NEVER clip trench walls continuously along any segment (12mm trench + 1/4" endmill)', () => {
    const w = 101;
    const h = 101;
    const size = 100;
    const data = new Float32Array(w * h);
    // 12mm-wide trench from X=44..56mm at Z=-10mm surrounded by Z=0mm solid walls
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const xMm = (x / (w - 1)) * size;
        data[y * w + x] = xMm >= 44 && xMm <= 56 ? -10.0 : 0.0;
      }
    }
    const relief: Heightfield = { width: w, height: h, size_x_mm: size, size_y_mm: size, data };
    const stock = makeStock(size, size, 19);
    const roughTool = DEFAULT_TOOLS[0]; // 6.35mm flat endmill (radius 3.175mm)
    const r = roughTool.diameter_mm * 0.5;

    const res = runCamPipeline(relief, stock, DEFAULT_MACHINES[2], [], makeBaseCfg({ enableRoughing: true, enableFinishing: false }));
    const roughTp = res.toolpaths.find((t) => t.operation === '3d_roughing')!;
    expect(roughTp).toBeDefined();
    expect(roughTp.moves.length).toBeGreaterThan(20);

    // Continuously sample EVERY 0.05mm along EVERY plunge/cut segment (catches diagonal corner clipping!)
    let wallClipCount = 0;
    let maxSidewaysClip = 0;
    for (let i = 1; i < roughTp.moves.length; i++) {
      const a = roughTp.moves[i - 1];
      const b = roughTp.moves[i];
      if (b.kind !== 'cut' && b.kind !== 'plunge') continue;
      const dist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      const steps = Math.max(1, Math.ceil(dist / 0.05));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const px = a.x + (b.x - a.x) * t;
        const pz = a.z + (b.z - a.z) * t;
        if (pz < -0.01) {
          const leftErr = 44 + r - px;
          const rightErr = px - (56 - r);
          const err = Math.max(leftErr, rightErr);
          if (err > 0.05) {
            wallClipCount++;
            if (err > maxSidewaysClip) maxSidewaysClip = err;
          }
        }
      }
    }
    expect(maxSidewaysClip).toBeLessThanOrEqual(0.05);
    expect(wallClipCount).toBe(0);
  });

  it('2. Recursive 3D RDP point simplification NEVER drifts past 0.015mm tolerance on a 100mm-radius arc', () => {
    const r = 100.0;
    const tol = 0.015;
    const orig: ToolpathMove[] = [];
    for (let i = 0; i <= 400; i++) {
      const a = (i / 400) * Math.PI * 0.5;
      orig.push({
        kind: 'cut',
        x: r * Math.cos(a),
        y: 0,
        z: r * Math.sin(a) - r,
        feed_mm_min: 1800,
      });
    }
    const simp = simplifyCollinearMoves(orig, tol);
    expect(simp.length).toBeLessThan(orig.length);
    expect(simp.length).toBeGreaterThan(8);

    // Every original point must lie within <= tol of the simplified polyline!
    let maxErr = 0;
    for (const p of orig) {
      let best = Infinity;
      for (let i = 1; i < simp.length; i++) {
        const a = simp[i - 1];
        const b = simp[i];
        const vx = b.x - a.x;
        const vy = b.y - a.y;
        const vz = b.z - a.z;
        const l2 = vx * vx + vy * vy + vz * vz;
        const t = l2 > 1e-12 ? Math.min(1, Math.max(0, ((p.x - a.x) * vx + (p.y - a.y) * vy + (p.z - a.z) * vz) / l2)) : 0;
        const d = Math.hypot(a.x + t * vx - p.x, a.y + t * vy - p.y, a.z + t * vz - p.z);
        if (d < best) best = d;
      }
      if (best > maxErr) maxErr = best;
    }
    expect(maxErr).toBeLessThanOrEqual(tol + 1e-6);
  });

  it('3. Rest machining with 0.5mm allowance & 0.15mm threshold finishes the floor to -10mm (never leaves roughing skin!)', () => {
    const w = 64;
    const h = 64;
    const size = 100;
    const data = new Float32Array(w * h);
    // Flat -10mm pocket in center, Z=0mm border around outside
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const xm = (x / (w - 1)) * size;
        const ym = (y / (h - 1)) * size;
        data[y * w + x] = xm > 20 && xm < 80 && ym > 20 && ym < 80 ? -10.0 : 0.0;
      }
    }
    const relief: Heightfield = { width: w, height: h, size_x_mm: size, size_y_mm: size, data };
    const res = runCamPipeline(
      relief,
      makeStock(size, size, 19),
      DEFAULT_MACHINES[2],
      [],
      makeBaseCfg({
        enableRoughing: true,
        roughAllowanceMm: 0.5,
        enableFinishing: true,
        enableRestMachining: true,
        restThresholdMm: 0.15,
      }),
    );
    const fin = res.toolpaths.find((t) => t.operation === '3d_rest_finishing')!;
    expect(fin).toBeDefined();
    // Finishing MUST cut all the way down to -10.0mm (NOT stop at -9.5mm!)
    expect(fin.bounds_min[2]).toBeLessThan(-9.8);
    // And it still skips the untouched Z=0 border!
    expect(fin.rest_savings_pct).toBeGreaterThan(20);

    // With restClearFlatFloor=true on a raised central medallion over a flat recessed floor,
    // Rest Machining genuinely skips the flat background AND reduces finishing time (never increases it!).
    const medalData = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const xm = (x / (w - 1)) * size - 50;
        const ym = (y / (h - 1)) * size - 50;
        const d = Math.hypot(xm, ym);
        medalData[y * w + x] = d < 22 ? -6.0 * (d / 22) * (d / 22) : -6.0;
      }
    }
    const medal: Heightfield = { width: w, height: h, size_x_mm: size, size_y_mm: size, data: medalData };
    const noRest = runCamPipeline(
      medal,
      makeStock(size, size, 19),
      DEFAULT_MACHINES[2],
      [],
      makeBaseCfg({ enableRoughing: true, enableFinishing: true, enableRestMachining: false }),
    );
    const withRest = runCamPipeline(
      medal,
      makeStock(size, size, 19),
      DEFAULT_MACHINES[2],
      [],
      makeBaseCfg({
        enableRoughing: true,
        enableFinishing: true,
        enableRestMachining: true,
        restClearFlatFloor: true,
        restThresholdMm: 0.15,
      }),
    );
    const finNoRest = noRest.toolpaths.find((t) => t.operation === '3d_finishing')!;
    const finWithRest = withRest.toolpaths.find((t) => t.operation === '3d_rest_finishing')!;
    expect(finWithRest.rest_savings_pct).toBeGreaterThan(35);
    expect(finWithRest.estimated_seconds).toBeLessThan(finNoRest.estimated_seconds * 0.8);
  });

  it('4. 3D clamp collision check catches a rapid move passing THROUGH a clamp even when endpoints are outside', () => {
    const stock = makeStock(200, 200, 19);
    const clamp: ClampZone = {
      id: 'c-mid',
      name: 'Center Hold-Down',
      x_min_mm: 90,
      y_min_mm: 90,
      x_max_mm: 110,
      y_max_mm: 110,
      height_above_stock_mm: 15,
    };
    const tp: Toolpath = {
      id: 'tp-rapid',
      name: 'Rapid Across Clamp',
      operation: '3d_roughing',
      tool: DEFAULT_TOOLS[0],
      rpm: 18000,
      moves: [
        { kind: 'rapid', x: 10, y: 100, z: 10, feed_mm_min: 4000 }, // outside clamp, Z=10 < clamp H=15
        { kind: 'rapid', x: 190, y: 100, z: 10, feed_mm_min: 4000 }, // outside clamp, passes right THROUGH it!
      ],
      estimated_seconds: 1,
      cutting_distance_mm: 0,
      rapid_distance_mm: 180,
      rest_savings_pct: 0,
      bounds_min: [10, 100, 10],
      bounds_max: [190, 100, 10],
    };
    const checks = runPreflightAudit([tp], stock, DEFAULT_MACHINES[2], [clamp]);
    expect(checks.some((c) => c.code === 'CLAMP_COLLISION' && c.severity === 'fail')).toBe(true);
  });

  it('6. Production export uses true physical stepover (<= 0.15mm for R0.5 TBN) and uncapped cutter kernel on small boards', () => {
    const w = 120;
    const h = 120;
    const size = 40; // small 40mm board with large 12.7mm V-bit -> kernel radius ~19 cells (> old 14-cell cap!)
    const data = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const xm = (x / (w - 1)) * size;
        data[y * w + x] = xm < 20 ? 0 : -6;
      }
    }
    const relief: Heightfield = { width: w, height: h, size_x_mm: size, size_y_mm: size, data };
    const bigFlat = { ...DEFAULT_TOOLS[0], diameter_mm: 12.7 }; // radius 6.35mm = ~19 cells on 120px/40mm grid!
    const cl = computeDropCutterSurface(relief, bigFlat, 0);
    // At x = 25mm (5mm past the vertical step at x=20mm, still within 6.35mm radius), drop-cutter MUST stay at Z=0!
    const gx = Math.round((25 / size) * (w - 1));
    const gy = Math.round(h * 0.5);
    expect(cl.data[gy * w + gx]).toBeCloseTo(0.0, 2);

    // Check fullResProduction finishing stepover for R0.5mm TBN at 12% stepover = 0.12mm (NOT 0.8mm!)
    const prod = runCamPipeline(
      relief,
      makeStock(size, size, 19),
      DEFAULT_MACHINES[2],
      [],
      makeBaseCfg({
        enableRoughing: false,
        enableFinishing: true,
        finishStepoverPct: 12,
        fullResProduction: true,
      }),
    );
    const fin = prod.toolpaths.find((t) => t.operation === '3d_finishing')!;
    const uniqueYs = Array.from(new Set(fin.moves.filter((m) => m.kind === 'cut').map((m) => Math.round(m.y * 100) / 100))).sort(
      (a, b) => a - b,
    );
    expect(uniqueYs.length).toBeGreaterThan(200);
    const stepoverMeasured = uniqueYs[1] - uniqueYs[0];
    expect(stepoverMeasured).toBeLessThanOrEqual(0.15);
  });

  it('7. Post-processor clamps RPM to machine max, uses Fanuc integer G4 P2000, and blocks newline G-code injection', () => {
    const stock = makeStock(100, 100, 19);
    const m3018 = DEFAULT_MACHINES[0]; // max_spindle_rpm = 12000
    const tp: Toolpath = {
      id: 'op-1',
      name: 'Test Cut',
      operation: '3d_finishing',
      tool: DEFAULT_TOOLS[3],
      rpm: 24000, // exceeds 3018 max!
      moves: [
        { kind: 'rapid', x: 0, y: 0, z: 14, feed_mm_min: 1000 },
        { kind: 'cut', x: 10, y: 10, z: -2, feed_mm_min: 1000 },
      ],
      estimated_seconds: 5,
      cutting_distance_mm: 14,
      rapid_distance_mm: 14,
      rest_savings_pct: 0,
      bounds_min: [0, 0, -2],
      bounds_max: [10, 10, 14],
    };

    const injectedName = 'My Plaque\nM3 S99999\nG0 Z-50';
    const grbl = postProcessGcode(injectedName, [tp], stock, 'grbl', m3018);
    expect(grbl).toContain('M3 S12000');
    expect(grbl).not.toContain('M3 S24000');
    expect(grbl).not.toContain('\nM3 S99999');
    expect(grbl).not.toContain('\nG0 Z-50');
    expect(grbl).toContain('G4 P2.0');

    const fanuc = postProcessGcode(injectedName, [tp], stock, 'haas_fanuc', m3018);
    expect(fanuc).toContain('G4 P2000');
    expect(fanuc).not.toContain('G4 P2.0');
  });

  it('8. Perimeter cutout honors dynamic tabCount (0, 2, 6 holding tabs)', () => {
    const dummy: Heightfield = { width: 16, height: 16, size_x_mm: 100, size_y_mm: 100, data: new Float32Array(256) };
    const stock = makeStock(100, 100, 12);
    const countTabs = (tabCount: number) => {
      const res = runCamPipeline(
        dummy,
        stock,
        DEFAULT_MACHINES[2],
        [],
        makeBaseCfg({
          enableRoughing: false,
          enableFinishing: false,
          enableProfileCutout: true,
          tabCount,
          tabWidthMm: 8,
          tabHeightMm: 3,
          roughStepdown: 12,
        }),
      );
      const prof = res.toolpaths.find((t) => t.operation === '2d_profile')!;
      // Count upward Z lifts to tabZ (-9mm)
      let lifts = 0;
      for (let i = 1; i < prof.moves.length; i++) {
        if (prof.moves[i].kind === 'cut' && prof.moves[i].z > prof.moves[i - 1].z + 1.0) lifts++;
      }
      return lifts;
    };
    expect(countTabs(0)).toBe(0);
    expect(countTabs(2)).toBe(2);
    expect(countTabs(6)).toBe(6);
  });

  it('9. V-Carve with a non-V bit fails Pre-Flight safety check (never silently assumes 60°)', () => {
    const dummy: Heightfield = { width: 32, height: 32, size_x_mm: 100, size_y_mm: 100, data: new Float32Array(1024) };
    const fakeSvg: SvgVectorDocument = {
      id: 'svg-1',
      name: 'Test Sign',
      svgText: '<svg></svg>',
      naturalWidth: 100,
      naturalHeight: 100,
      polylines: [],
      mask: new Uint8Array(32 * 32).fill(1),
      edt: new Float32Array(32 * 32).fill(5),
      maskWidth: 32,
      maskHeight: 32,
      islandMode: 'auto',
      detectedRule: 'test',
    };
    const res = runCamPipeline(
      dummy,
      makeStock(100, 100, 19),
      DEFAULT_MACHINES[2],
      [],
      makeBaseCfg({
        enableRoughing: false,
        enableFinishing: false,
        svgDoc: fakeSvg,
        svgCarve: { enabled: true, mode: 'v_carve', toolId: 'flat-6.35', cutDepthMm: 4, marginMm: 10, tabsEnabled: false },
        svgTool: DEFAULT_TOOLS[0], // Flat Endmill — NOT a V-Bit!
        svgFeeds: {
          rpm: 18000,
          feed_mm_min: 1800,
          plunge_mm_min: 500,
          stepdown_mm: 2,
          stepover_pct: 40,
          chipload_mm: 0.05,
          estimated_deflection_mm: 0.01,
          spindle_load_pct: 20,
          warnings: [],
        },
      }),
    );
    expect(res.preflight.some((c) => c.code === 'VCARVE_WRONG_BIT' && c.severity === 'fail')).toBe(true);
  });

  it('10. Production finishing refines concave diagonal creases consistently (no periodic fold/feather jaggies)', () => {
    // 40x40mm board with a smooth 45° diagonal feather fold (cosine valley, width 3.0mm, depth 3.0mm)
    const n = 200;
    const size = 40;
    const data = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      const ym = (y / (n - 1)) * size;
      for (let x = 0; x < n; x++) {
        const xm = (x / (n - 1)) * size;
        const distToCrease = Math.abs(xm - ym) / Math.SQRT2;
        data[y * n + x] = distToCrease < 1.5 ? -1.5 * (1 + Math.cos((Math.PI * distToCrease) / 1.5)) : 0;
      }
    }
    const relief: Heightfield = { width: n, height: n, size_x_mm: size, size_y_mm: size, data };
    const prod = runCamPipeline(
      relief,
      makeStock(size, size, 19),
      DEFAULT_MACHINES[2],
      [],
      makeBaseCfg({
        enableRoughing: false,
        enableFinishing: true,
        finishStepoverPct: 14,
        fullResProduction: true,
        skipFinalSurfaceSim: true,
      }),
    );
    const fin = prod.toolpaths.find((t) => t.operation === '3d_finishing')!;
    // Measure minimum Z achieved on each interior raster row (y in [10..30]mm) across the diagonal crease:
    // with continuous sub-pixel drop-cutter + concave valley refinement, every row dips consistently!
    const rowMinZ = new Map<number, { minZ: number; count: number }>();
    for (const m of fin.moves) {
      if (m.kind !== 'cut' || m.y < 10 || m.y > 30 || Math.abs(m.x - m.y) > 3) continue;
      const key = Math.round(m.y * 1000);
      const cur = rowMinZ.get(key);
      if (!cur) rowMinZ.set(key, { minZ: m.z, count: 1 });
      else {
        if (m.z < cur.minZ) cur.minZ = m.z;
        cur.count++;
      }
    }
    const mins = [...rowMinZ.values()].filter((r) => r.count >= 3).map((r) => r.minZ);
    expect(mins.length).toBeGreaterThan(80);
    const shallowest = Math.max(...mins);
    const deepest = Math.min(...mins);
    // Every single row should dip cleanly into the diagonal fold with < 0.10mm row-to-row variance (2.5x smoother than bilinear cl!)
    expect(deepest).toBeLessThan(-2.0);
    expect(shallowest - deepest).toBeLessThan(0.1);
  });
});
