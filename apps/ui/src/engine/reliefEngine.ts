import { decode as decodePng } from 'fast-png';
import type { Heightfield, ReliefLayer, ReliefModifiers } from './types';

export const RELIEF_RES = 512; // High-detail 512x512 (262,144 vertices) 3D relief resolution
export const MAX_IMPORT_RES = 1024; // Preserve up to 1024px along longest axis on import
export const GRID_RES = RELIEF_RES;

/** Resamples any Float32Array heightmap to target `tw x th` via bilinear interpolation. */
export function resampleGrid(
  src: Float32Array,
  sw: number,
  sh: number,
  tw: number,
  th: number,
): Float32Array {
  if (sw === tw && sh === th) return new Float32Array(src);
  const dst = new Float32Array(tw * th);
  const scaleX = sw > 1 && tw > 1 ? (sw - 1) / (tw - 1) : 0;
  const scaleY = sh > 1 && th > 1 ? (sh - 1) / (th - 1) : 0;
  for (let y = 0; y < th; y++) {
    const v = y * scaleY;
    const y0 = Math.floor(v);
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = v - y0;
    const row0 = y0 * sw;
    const row1 = y1 * sw;
    const dstRow = y * tw;
    for (let x = 0; x < tw; x++) {
      const u = x * scaleX;
      const x0 = Math.floor(u);
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = u - x0;
      const a = src[row0 + x0];
      const b = src[row0 + x1];
      const c = src[row1 + x0];
      const d = src[row1 + x1];
      const top = a + (b - a) * fx;
      const bot = c + (d - c) * fx;
      dst[dstRow + x] = top + (bot - top) * fy;
    }
  }
  return dst;
}

/**
 * Decodes an uploaded depth-map image while preserving TRUE 16-BIT PNG PRECISION
 * (65,536 height levels — zero 8-bit terracing!) and proper CNC orientation
 * (`y = 0` = bottom/front of board, `y = height - 1` = top/back of board, `x = 0` = left).
 */
export async function decodeDepthMapFile(
  file: File,
  maxSide = MAX_IMPORT_RES,
): Promise<{
  data: Float32Array;
  width: number;
  height: number;
  naturalWidth: number;
  naturalHeight: number;
  bitDepth: number;
}> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);

  const isPng =
    bytes.length > 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;

  if (isPng) {
    const png = decodePng(bytes);
    const { width, height, depth, channels, data: raw } = png;
    const maxVal = depth === 16 ? 65535 : 255;
    const grid = new Float32Array(width * height);

    // Flip image Y on load so row 0 = bottom of image (CNC Y=0 front) and row h-1 = top (CNC Y=max back)
    for (let srcY = 0; srcY < height; srcY++) {
      const dstY = height - 1 - srcY;
      const srcRow = srcY * width;
      const dstRow = dstY * width;
      for (let x = 0; x < width; x++) {
        const base = (srcRow + x) * channels;
        if (channels === 1 || channels === 2) {
          grid[dstRow + x] = raw[base] / maxVal;
        } else {
          const r = raw[base] / maxVal;
          const g = raw[base + 1] / maxVal;
          const b = raw[base + 2] / maxVal;
          grid[dstRow + x] = 0.299 * r + 0.587 * g + 0.114 * b;
        }
      }
    }

    const scale = Math.min(1, maxSide / Math.max(width, height));
    const tw = Math.max(32, Math.round(width * scale));
    const th = Math.max(32, Math.round(height * scale));

    return {
      data: resampleGrid(grid, width, height, tw, th),
      width: tw,
      height: th,
      naturalWidth: width,
      naturalHeight: height,
      bitDepth: depth,
    };
  }

  // Fallback for JPEG / WebP / BMP via ImageBitmap + offscreen canvas
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const tw = Math.max(32, Math.round(bitmap.width * scale));
  const th = Math.max(32, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0, tw, th);
  const imgData = ctx.getImageData(0, 0, tw, th).data;
  const grid = new Float32Array(tw * th);
  for (let srcY = 0; srcY < th; srcY++) {
    const dstY = th - 1 - srcY;
    for (let x = 0; x < tw; x++) {
      const i = (srcY * tw + x) * 4;
      grid[dstY * tw + x] = (0.299 * imgData[i] + 0.587 * imgData[i + 1] + 0.114 * imgData[i + 2]) / 255;
    }
  }
  return {
    data: grid,
    width: tw,
    height: th,
    naturalWidth: bitmap.width,
    naturalHeight: bitmap.height,
    bitDepth: 8,
  };
}

/**
 * Imports a Binary or ASCII STL mesh (e.g., exported directly from SolidCraft / Fusion / Blender)
 * and rasterizes its top-down Z envelope directly into a 32-bit float heightfield!
 */
export async function importStlToHeightfield(
  file: File,
  targetRes = RELIEF_RES,
): Promise<{
  data: Float32Array;
  width: number;
  height: number;
  naturalWidth: number;
  naturalHeight: number;
  bitDepth: number;
}> {
  const buf = await file.arrayBuffer();
  const tris: number[] = [];

  const view = new DataView(buf);
  const isBinary =
    buf.byteLength >= 84 && 84 + view.getUint32(80, true) * 50 === buf.byteLength;

  if (isBinary) {
    const count = view.getUint32(80, true);
    let offset = 84;
    for (let i = 0; i < count; i++) {
      offset += 12;
      for (let v = 0; v < 3; v++) {
        tris.push(
          view.getFloat32(offset, true),
          view.getFloat32(offset + 4, true),
          view.getFloat32(offset + 8, true),
        );
        offset += 12;
      }
      offset += 2;
    }
  } else {
    const text = new TextDecoder().decode(buf);
    const regex = /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      tris.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
    }
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const spanX = Math.max(1e-5, maxX - minX);
  const spanY = Math.max(1e-5, maxY - minY);
  const spanZ = Math.max(1e-5, maxZ - minZ);
  const aspect = spanX / spanY;
  const tw = aspect >= 1 ? targetRes : Math.max(64, Math.round(targetRes * aspect));
  const th = aspect >= 1 ? Math.max(64, Math.round(targetRes / aspect)) : targetRes;
  const grid = new Float32Array(tw * th).fill(0);

  for (let i = 0; i + 8 < tris.length; i += 9) {
    const x0 = ((tris[i] - minX) / spanX) * (tw - 1);
    const y0 = ((tris[i + 1] - minY) / spanY) * (th - 1);
    const z0 = (tris[i + 2] - minZ) / spanZ;
    const x1 = ((tris[i + 3] - minX) / spanX) * (tw - 1);
    const y1 = ((tris[i + 4] - minY) / spanY) * (th - 1);
    const z1 = (tris[i + 5] - minZ) / spanZ;
    const x2 = ((tris[i + 6] - minX) / spanX) * (tw - 1);
    const y2 = ((tris[i + 7] - minY) / spanY) * (th - 1);
    const z2 = (tris[i + 8] - minZ) / spanZ;

    const ixMin = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const ixMax = Math.min(tw - 1, Math.ceil(Math.max(x0, x1, x2)));
    const iyMin = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const iyMax = Math.min(th - 1, Math.ceil(Math.max(y0, y1, y2)));

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(denom) < 1e-8) continue;

    for (let py = iyMin; py <= iyMax; py++) {
      for (let px = ixMin; px <= ixMax; px++) {
        const w0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) / denom;
        const w1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) / denom;
        const w2 = 1 - w0 - w1;
        if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
          const z = w0 * z0 + w1 * z1 + w2 * z2;
          const idx = py * tw + px;
          if (z > grid[idx]) grid[idx] = z;
        }
      }
    }
  }

  return {
    data: grid,
    width: tw,
    height: th,
    naturalWidth: Math.round(spanX * 10),
    naturalHeight: Math.round(spanY * 10),
    bitDepth: 32,
  };
}

export type SamplePresetId = 'celtic_medallion' | 'mountain_topo' | 'koi_waves' | 'sunburst_frame' | 'oval_dish';

export function generateSamplePreset(preset: SamplePresetId, res = RELIEF_RES): Float32Array {
  const data = new Float32Array(res * res);
  for (let y = 0; y < res; y++) {
    const v = (y / (res - 1)) * 2 - 1;
    for (let x = 0; x < res; x++) {
      const u = (x / (res - 1)) * 2 - 1;
      const r = Math.hypot(u, v);
      const theta = Math.atan2(v, u);
      let h = 0;

      if (preset === 'mountain_topo') {
        const p1 = Math.exp(-((u + 0.25) ** 2 + (v + 0.12) ** 2) * 5.2) * 0.92;
        const p2 = Math.exp(-((u - 0.34) ** 2 + (v - 0.18) ** 2) * 7.2) * 0.76;
        const p3 = Math.exp(-((u - 0.05) ** 2 + (v + 0.45) ** 2) * 9.0) * 0.62;
        const ridge =
          (Math.sin(u * 6.5 + v * 3.1) * Math.cos(v * 5.4 - u * 2.3) * 0.5 + 0.5) *
          0.22 *
          Math.max(0, 1 - r * 0.55);
        const crags = Math.sin(u * 21) * Math.cos(v * 19) * 0.035 * Math.max(0, p1 + p2);
        const frame = Math.max(Math.abs(u), Math.abs(v)) > 0.88 ? 0.22 : 0;
        h = Math.max(frame, p1 + p2 + p3 + ridge + crags);
      } else if (preset === 'koi_waves') {
        const wave =
          (Math.sin(u * 10 + Math.sin(v * 5) * 1.4) * 0.5 + 0.5) *
          0.28 *
          Math.max(0, 1 - r * 0.75);
        const spine = v - 0.28 * Math.sin(u * 3.2);
        const bodyWidth = 0.22 * Math.exp(-((u + 0.12) ** 2) * 4.5);
        const koiBody = Math.max(0, 1 - (spine / Math.max(0.03, bodyWidth)) ** 2) * 0.92;
        const tailDist = Math.hypot((u - 0.55) * 1.6, v + 0.26);
        const tail =
          Math.max(0, 1 - tailDist / 0.36) *
          (0.45 + 0.35 * Math.sin(theta * 14)) *
          (u > 0.3 ? 1 : 0);
        const fin = Math.exp(-((u + 0.05) ** 2 * 24 + (v - 0.26) ** 2 * 18)) * 0.55;
        const ring = Math.max(0, 1 - ((r - 0.84) / 0.065) ** 2) * 0.72;
        h = Math.max(wave, koiBody, tail, fin, ring);
      } else if (preset === 'sunburst_frame') {
        const edge = Math.max(Math.abs(u), Math.abs(v));
        const border = edge > 0.82 && edge < 0.94 ? 0.86 : 0;
        const innerBead = edge > 0.75 && edge < 0.79 ? 0.52 : 0;
        const rays =
          (Math.cos(theta * 16) * 0.5 + 0.5) *
          Math.max(0, 1 - r * 0.92) *
          (edge < 0.78 ? 0.72 : 0);
        const sun = Math.max(0, 1 - (r / 0.28) ** 2) * 0.96;
        h = Math.max(border, innerBead, rays, sun);
      } else if (preset === 'oval_dish') {
        const er = Math.hypot(u * 1.05, v * 1.25);
        h = er < 0.85 ? Math.max(0, (1 - (er / 0.85) ** 2) * 0.55) : 0;
      } else {
        const ringOuter = Math.max(0, 1 - ((r - 0.78) / 0.09) ** 2) * 0.82;
        const ringInner = Math.max(0, 1 - ((r - 0.41) / 0.07) ** 2) * 0.78;
        const petals =
          (Math.cos(theta * 6) * 0.5 + 0.5) *
          Math.max(0, 1 - ((r - 0.59) / 0.22) ** 2) *
          0.74;
        const weave = (Math.sin(theta * 12 + r * 14) * 0.5 + 0.5) * ringOuter * 0.28;
        const boss = Math.max(0, 1 - (r / 0.24) ** 2) * 0.98;
        const cornerRosette =
          Math.max(0, 1 - (Math.hypot(Math.abs(u) - 0.78, Math.abs(v) - 0.78) / 0.16) ** 2) *
          0.62;
        h = Math.max(ringOuter + weave, ringInner, petals, boss, cornerRosette);
      }
      data[y * res + x] = Math.min(1, Math.max(0, h));
    }
  }
  return data;
}

/** Edge-preserving bilateral filter to remove 8-bit terracing without blurring sharp ridges. */
function smoothBilateral(src: Float32Array, w: number, h: number, iterations: number): Float32Array {
  if (iterations <= 0) return src;
  let curr = new Float32Array(src);
  let next = new Float32Array(src.length);
  const inv2Sig2 = 1 / (2 * 0.07 * 0.07);

  for (let it = 0; it < iterations; it++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - 1);
      const y1 = Math.min(h - 1, y + 1);
      for (let x = 0; x < w; x++) {
        const c = curr[y * w + x];
        const x0 = Math.max(0, x - 1);
        const x1 = Math.min(w - 1, x + 1);
        let sum = 0;
        let wsum = 0;
        for (let ny = y0; ny <= y1; ny++) {
          for (let nx = x0; nx <= x1; nx++) {
            const val = curr[ny * w + nx];
            const d = val - c;
            const spatial = nx === x && ny === y ? 2.0 : 1.0;
            const weight = spatial * Math.exp(-d * d * inv2Sig2);
            sum += val * weight;
            wsum += weight;
          }
        }
        next[y * w + x] = sum / Math.max(1e-6, wsum);
      }
    }
    const tmp = curr;
    curr = next;
    next = tmp;
  }
  return curr;
}

/**
 * Composites the full non-destructive Relief Layer Stack + global CNC modifiers
 * into a physical Z-mm heightfield (`0.0` = top of stock, `-z_height_mm` = deepest carved floor).
 */
export function composeReliefStack(
  layers: ReliefLayer[],
  mods: ReliefModifiers,
  sizeX: number,
  sizeY: number,
  maxRes = RELIEF_RES,
): Heightfield {
  const aspect = sizeX / Math.max(1, sizeY);
  const w = aspect >= 1 ? maxRes : Math.max(64, Math.round(maxRes * aspect));
  const h = aspect >= 1 ? Math.max(64, Math.round(maxRes / aspect)) : maxRes;

  const composite = new Float32Array(w * h);
  let hasBase = false;

  for (const layer of layers) {
    if (!layer.visible) continue;
    const grid =
      layer.width === w && layer.height === h
        ? layer.raw
        : resampleGrid(layer.raw, layer.width, layer.height, w, h);

    for (let y = 0; y < h; y++) {
      const sy = layer.flipY ? h - 1 - y : y;
      const dstRow = y * w;
      const srcRow = sy * w;
      for (let x = 0; x < w; x++) {
        const sx = layer.flipX ? w - 1 - x : x;
        let v = grid[srcRow + sx];
        if (layer.invert) v = 1 - v;
        v = Math.min(1, Math.max(0, v * layer.weight));
        const idx = dstRow + x;
        if (!hasBase) {
          composite[idx] = v;
        } else {
          const a = composite[idx];
          if (layer.blendMode === 'merge_high') composite[idx] = Math.max(a, v);
          else if (layer.blendMode === 'merge_low') composite[idx] = Math.min(a, v);
          else if (layer.blendMode === 'add') composite[idx] = Math.min(1, a + v);
          else if (layer.blendMode === 'subtract') composite[idx] = Math.max(0, a - v);
          else if (layer.blendMode === 'multiply') composite[idx] = a * v;
        }
      }
    }
    hasBase = true;
  }

  // If no relief layers are visible (e.g. pure 2.5D SVG sign carving), return a flat untouched board at Z = 0.0
  if (!hasBase) {
    return {
      width: w,
      height: h,
      size_x_mm: sizeX,
      size_y_mm: sizeY,
      data: new Float32Array(w * h),
    };
  }

  const smoothed = smoothBilateral(composite, w, h, mods.smooth_iterations);
  const span = Math.max(0.01, mods.white_clip - mods.black_clip);
  const fade = Math.min(0.45, Math.max(0, mods.edge_fade_pct));
  const marginMm = Math.max(0, Math.min(mods.board_margin_mm || 0, Math.min(sizeX, sizeY) * 0.35));
  const innerW = Math.max(1, sizeX - marginMm * 2);
  const innerH = Math.max(1, sizeY - marginMm * 2);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const ny = y / Math.max(1, h - 1);
    const yMm = ny * sizeY;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const nx = x / Math.max(1, w - 1);
      const xMm = nx * sizeX;

      // Raised untouched wooden plaque border outside the carving margin (like Easel / Carveco framed plaques!)
      if (marginMm > 0.25) {
        const insideX = xMm >= marginMm && xMm <= sizeX - marginMm;
        const insideY = yMm >= marginMm && yMm <= sizeY - marginMm;
        if (!insideX || !insideY) {
          out[row + x] = 0; // untouched top of wood frame
          continue;
        }
        // Sample the relief with a subtle 5% inner breathing margin so artwork never kisses the vertical frame walls!
        const padX = innerW * 0.045;
        const padY = innerH * 0.045;
        const artW = Math.max(1, innerW - padX * 2);
        const artH = Math.max(1, innerH - padY * 2);
        const ax = xMm - (marginMm + padX);
        const ay = yMm - (marginMm + padY);
        let rawSample = 0;
        if (ax >= 0 && ax <= artW && ay >= 0 && ay <= artH) {
          const iu = (ax / artW) * (w - 1);
          const iv = (ay / artH) * (h - 1);
          const ix0 = Math.min(w - 1, Math.floor(iu));
          const iy0 = Math.min(h - 1, Math.floor(iv));
          const ix1 = Math.min(w - 1, ix0 + 1);
          const iy1 = Math.min(h - 1, iy0 + 1);
          const fx = iu - ix0;
          const fy = iv - iy0;
          const a = smoothed[iy0 * w + ix0];
          const b = smoothed[iy0 * w + ix1];
          const c = smoothed[iy1 * w + ix0];
          const d = smoothed[iy1 * w + ix1];
          rawSample = a + (b - a) * fx + (c + (d - c) * fx - (a + (b - a) * fx)) * fy;
        }

        let v = (rawSample - mods.black_clip) / span;
        v = Math.min(1, Math.max(0, v));

        const inNx = (xMm - marginMm) / innerW;
        const inNy = (yMm - marginMm) / innerH;
        if (fade > 1e-4) {
          const dx = Math.min(inNx, 1 - inNx);
          const dy = Math.min(inNy, 1 - inNy);
          const ffx = dx < fade ? 0.5 - 0.5 * Math.cos((Math.PI * dx) / fade) : 1;
          const ffy = dy < fade ? 0.5 - 0.5 * Math.cos((Math.PI * dy) / fade) : 1;
          v *= ffx * ffy;
        }
        const rx = (inNx - 0.5) * 2;
        const ry = (inNy - 0.5) * 2;
        const dome = (1 - Math.min(1, rx * rx + ry * ry)) * mods.dome_dish_mm;
        const zMm = -((1 - v) * mods.z_height_mm) + mods.z_offset_mm + dome;
        out[row + x] = Math.min(0, zMm);
        continue;
      }

      let v = (smoothed[row + x] - mods.black_clip) / span;
      v = Math.min(1, Math.max(0, v));

      if (fade > 1e-4) {
        const dx = Math.min(nx, 1 - nx);
        const dy = Math.min(ny, 1 - ny);
        const fx = dx < fade ? 0.5 - 0.5 * Math.cos((Math.PI * dx) / fade) : 1;
        const fy = dy < fade ? 0.5 - 0.5 * Math.cos((Math.PI * dy) / fade) : 1;
        v *= fx * fy;
      }

      const rx = (nx - 0.5) * 2;
      const ry = (ny - 0.5) * 2;
      const r2 = Math.min(1, rx * rx + ry * ry);
      const dome = (1 - r2) * mods.dome_dish_mm;

      const zMm = -((1 - v) * mods.z_height_mm) + mods.z_offset_mm + dome;
      out[row + x] = Math.min(0, zMm);
    }
  }

  return {
    width: w,
    height: h,
    size_x_mm: sizeX,
    size_y_mm: sizeY,
    data: out,
  };
}

/**
 * Computes a crisp RGBA tangent-space normal map directly from a physical Z-mm heightfield
 * using Sobel gradients so micro-details (whiskers, fur, fine engravings) render razor-sharp in 3D.
 */
export function buildNormalMapRGBA(hf: Heightfield): Uint8Array {
  const { width: w, height: h, size_x_mm, size_y_mm, data } = hf;
  const dx = size_x_mm / Math.max(1, w - 1);
  const dy = size_y_mm / Math.max(1, h - 1);
  const rgba = new Uint8Array(w * h * 4);

  const sample = (x: number, y: number) =>
    data[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 3x3 Sobel partial derivatives dZ/dX and dZ/dY
      const tl = sample(x - 1, y + 1);
      const t = sample(x, y + 1);
      const tr = sample(x + 1, y + 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y - 1);
      const b = sample(x, y - 1);
      const br = sample(x + 1, y - 1);

      const dzdx = (tr + 2 * r + br - (tl + 2 * l + bl)) / (8 * dx);
      const dzdy = (tl + 2 * t + tr - (bl + 2 * b + br)) / (8 * dy);

      // Tangent-space normal for PlaneGeometry rotated -PI/2 around X
      let nx = -dzdx;
      let ny = -dzdy;
      let nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;

      const outIdx = (y * w + x) * 4;
      rgba[outIdx] = Math.round((nx * 0.5 + 0.5) * 255);
      rgba[outIdx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      rgba[outIdx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      rgba[outIdx + 3] = 255;
    }
  }
  return rgba;
}
