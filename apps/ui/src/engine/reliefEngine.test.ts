import { describe, expect, it } from 'vitest';
import { composeReliefStack } from './reliefEngine';
import type { ReliefLayer, ReliefModifiers } from './types';

const mods: ReliefModifiers = {
  z_height_mm: 10,
  z_offset_mm: 0,
  black_clip: 0,
  white_clip: 1,
  smooth_iterations: 0,
  edge_fade_pct: 0,
  dome_dish_mm: 0,
  board_margin_mm: 0,
  design_scale_pct: 100,
  preserve_aspect: true,
};

/** 2:1 artwork: white frame (1.0) with a black (0.0) centre block. */
function wideLayer(over: Partial<ReliefLayer> = {}): ReliefLayer {
  const width = 80, height = 40;
  const raw = new Float32Array(width * height).fill(1);
  for (let y = 10; y < 30; y++) for (let x = 20; x < 60; x++) raw[y * width + x] = 0;
  return {
    id: 'l', name: 'l', sourceLabel: 'test', visible: true, blendMode: 'merge_high', weight: 1, invert: false,
    bitDepth: 8, raw, width, height, naturalWidth: 200, naturalHeight: 100, ...over,
  };
}

describe('relief letterboxing (true aspect on a square board)', () => {
  const at = (hf: ReturnType<typeof composeReliefStack>, fx: number, fy: number) =>
    hf.data[Math.round(fy * (hf.height - 1)) * hf.width + Math.round(fx * (hf.width - 1))];

  it('keeps untouched non-design wood flush at Z=0 with highest design peaks by default (flush_top)', () => {
    // 2:1 depth map with mid-grey border (0.45), black valley (0.0), and white peak (1.0)
    const width = 80, height = 40;
    const raw = new Float32Array(width * height).fill(0.45);
    for (let y = 8; y < 32; y++) for (let x = 16; x < 40; x++) raw[y * width + x] = 0.0;
    for (let y = 8; y < 32; y++) for (let x = 44; x < 64; x++) raw[y * width + x] = 1.0;
    const layer = wideLayer({ raw });
    const hf = composeReliefStack([layer], mods, 100, 100, 128);
    // Non-design top band stays untouched at Z = 0, exact same height as the white peak inside the art
    expect(at(hf, 0.5, 0.05)).toBeCloseTo(0, 4);
    expect(at(hf, 0.68, 0.5)).toBeCloseTo(0, 4);
    // Black valley carves cleanly down into the wood (-10 mm)
    expect(at(hf, 0.35, 0.5)).toBeCloseTo(-10, 2);
  });

  it('never chamfers outer board edges when Soften Edges is enabled on a letterboxed flush_top relief', () => {
    const hf = composeReliefStack(
      [wideLayer({ raw: new Float32Array(80 * 40).fill(0) })],
      { ...mods, edge_fade_pct: 0.1 },
      100,
      100,
      128,
    );
    // Outer board perimeter stays dead-flat at Z = 0 (zero board-edge chamfer!)
    expect(at(hf, 0.5, 0.0)).toBeCloseTo(0, 4);
    expect(at(hf, 0.5, 0.05)).toBeCloseTo(0, 4);
    // Center of black art still cuts to full depth (-10 mm)
    expect(at(hf, 0.5, 0.5)).toBeCloseTo(-10, 2);
  });

  it('fills the board around the artwork with the artwork frame when outside_mode is match_art', () => {
    const hf = composeReliefStack([wideLayer()], { ...mods, outside_mode: 'match_art' }, 100, 100, 128);
    // Top band (outside the 2:1 art) must match the art's own white frame just inside it.
    expect(at(hf, 0.5, 0.05)).toBeCloseTo(at(hf, 0.5, 0.3), 3);
  });

  it('keeps the frame consistent when the layer is inverted in match_art mode', () => {
    const hf = composeReliefStack(
      [wideLayer({ invert: true })],
      { ...mods, outside_mode: 'match_art' },
      100,
      100,
      128,
    );
    expect(at(hf, 0.5, 0.05)).toBeCloseTo(at(hf, 0.5, 0.3), 3);
    expect(at(hf, 0.5, 0.5)).not.toBeCloseTo(at(hf, 0.5, 0.05), 1); // the centre block still differs
  });

  it('meets a dark-background relief at exact Z=-depth in match_art mode even when foreground touches edges', () => {
    // 2:1 relief with true 0.0 background, but raised foreground (0.7) touches 60% of the image perimeter
    const width = 80, height = 40;
    const raw = new Float32Array(width * height).fill(0);
    for (let y = 0; y < height; y++) {
      for (let x = 16; x < 64; x++) raw[y * width + x] = 0.7;
    }
    const hf = composeReliefStack([wideLayer({ raw })], { ...mods, outside_mode: 'match_art' }, 100, 100, 128);
    // Surrounding carved board must meet the 0.0 background at exact -10 mm with ZERO step shelf!
    expect(at(hf, 0.5, 0.05)).toBeCloseTo(-10, 3);
    expect(at(hf, 0.08, 0.5)).toBeCloseTo(-10, 3);
  });

  it('an overlay layer leaves the base untouched outside its artwork', () => {
    const base = wideLayer({ naturalWidth: 100, naturalHeight: 100, raw: new Float32Array(80 * 40).fill(0.5) });
    const alone = composeReliefStack([base], mods, 100, 100, 128);
    const stacked = composeReliefStack([base, wideLayer({ blendMode: 'multiply' })], mods, 100, 100, 128);
    expect(at(stacked, 0.5, 0.05)).toBeCloseTo(at(alone, 0.5, 0.05), 5);
  });
});
