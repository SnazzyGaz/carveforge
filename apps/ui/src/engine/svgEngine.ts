import type { SvgIslandMode, SvgPolyline, SvgPuffProfile, SvgVectorDocument } from './types';
import { flattenSvgPathD } from './svgPathParser';

const SVG_MASK_RES = 512;

/** 1D Squared Euclidean Distance Transform (Felzenszwalb & Huttenlocher O(n) exact algorithm). */
function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array) {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dx = q - v[k];
    d[q] = dx * dx + f[v[k]];
  }
}

/** Exact 2D Euclidean Distance Transform for interior mask pixels (distance in pixels to nearest 0-pixel). */
export function computeInteriorEDT(mask: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e12;
  const grid = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    grid[i] = mask[i] > 0 ? INF : 0;
  }

  const maxDim = Math.max(w, h);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) grid[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) f[x] = grid[row + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) grid[row + x] = Math.sqrt(d[x]);
  }
  return grid;
}

/** Inflates an SVG's Euclidean Distance Transform into a smooth 32-bit float Relief Heightfield (0..1). */
export function buildPuffedReliefFromEdt(
  mask: Uint8Array,
  edt: Float32Array,
  w: number,
  h: number,
  profile: SvgPuffProfile,
): Float32Array {
  let maxDist = 1;
  for (let i = 0; i < edt.length; i++) {
    if (edt[i] > maxDist) maxDist = edt[i];
  }
  const domeSpan = Math.max(4, Math.min(maxDist, Math.min(w, h) * 0.14));
  const out = new Float32Array(w * h);

  for (let i = 0; i < w * h; i++) {
    if (mask[i] === 0) {
      out[i] = profile === 'v_groove' ? 1.0 : 0.0;
      continue;
    }
    const t = Math.min(1, edt[i] / domeSpan);
    if (profile === 'flat') {
      out[i] = Math.min(1, edt[i] / 2.2);
    } else if (profile === 'bevel') {
      out[i] = t;
    } else if (profile === 'dome') {
      out[i] = Math.sqrt(Math.max(0, 1 - (1 - t) * (1 - t)));
    } else {
      out[i] = Math.max(0, 1 - t);
    }
  }
  return out;
}

/** Splits an SVG path `d` attribute into separate subpaths on absolute M move commands so islands & letters stay separate. */
function splitSvgPathSubpaths(d: string): string[] {
  const parts = d
    .trim()
    .split(/(?=[Mm])/g)
    .filter((s) => s.trim().length > 0);
  if (parts.length <= 1) return [d];
  if (parts.slice(1).some((p) => p.trim().startsWith('m'))) {
    return [d];
  }
  return parts;
}

/** Builds an exact Even-Odd Nested Island mask directly from closed vector polylines (Vectric / LightBurn parity rule!). */
function rasterizePolylinesEvenOdd(polylines: SvgPolyline[], mw: number, mh: number): Uint8Array {
  const canvas = document.createElement('canvas');
  canvas.width = mw;
  canvas.height = mh;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, mw, mh);

  ctx.beginPath();
  let closedCount = 0;
  for (const poly of polylines) {
    if (poly.points.length < 3) continue;
    closedCount++;
    const [x0, y0] = poly.points[0];
    ctx.moveTo(x0 * (mw - 1), (1 - y0) * (mh - 1));
    for (let i = 1; i < poly.points.length; i++) {
      const [px, py] = poly.points[i];
      ctx.lineTo(px * (mw - 1), (1 - py) * (mh - 1));
    }
    ctx.closePath();
  }

  ctx.fillStyle = '#ffffff';
  if (closedCount > 0) {
    ctx.fill('evenodd');
  }

  // Also stroke open paths (like thin lines) so open vectors aren't invisible
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(2, mw * 0.008);
  for (const poly of polylines) {
    if (poly.closed || poly.points.length < 2) continue;
    ctx.beginPath();
    const [x0, y0] = poly.points[0];
    ctx.moveTo(x0 * (mw - 1), (1 - y0) * (mh - 1));
    for (let i = 1; i < poly.points.length; i++) {
      const [px, py] = poly.points[i];
      ctx.lineTo(px * (mw - 1), (1 - py) * (mh - 1));
    }
    ctx.stroke();
  }

  const rgba = ctx.getImageData(0, 0, mw, mh).data;
  const mask = new Uint8Array(mw * mh);
  for (let srcY = 0; srcY < mh; srcY++) {
    const dstY = mh - 1 - srcY;
    for (let x = 0; x < mw; x++) {
      mask[dstY * mw + x] = rgba[(srcY * mw + x) * 4 + 3] > 64 ? 1 : 0;
    }
  }
  return mask;
}

/**
 * Parses any SVG text directly into:
 *  1) Exact 2D Vector Polylines
 *  2) Island-preserving Interior Mask + Exact Euclidean Distance Transform
 *
 * Automatically handles ALL real-world SVG island conventions:
 *  - Black/dark fills with white/light cutout island paths on top (e.g. Illustrator/Inkscape/Portrait V-carves!)
 *  - Multi-path nested contours (Even-Odd parity: outer silhouette = cut, inner face = wood island, eyes = cut!)
 *  - Pure `<text>` SVGs and mixed `<rect>` + `<text>` sign SVGs
 */
export async function parseSvgDocument(
  name: string,
  svgText: string,
  islandMode: SvgIslandMode = 'auto',
): Promise<SvgVectorDocument> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.querySelector('svg');
  if (!svgEl) {
    throw new Error('Invalid SVG file: missing <svg> root element.');
  }

  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '-99999px';
  host.style.width = '1024px';
  host.style.height = '1024px';
  host.style.visibility = 'hidden';
  document.body.appendChild(host);

  const imported = document.importNode(svgEl, true) as SVGSVGElement;
  host.appendChild(imported);

  let vbX = 0;
  let vbY = 0;
  let vbW = 100;
  let vbH = 100;

  try {
    const vbAttr = imported.getAttribute('viewBox');
    if (vbAttr) {
      const nums = vbAttr
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter((n) => Number.isFinite(n));
      if (nums.length === 4 && nums[2] > 0 && nums[3] > 0) {
        [vbX, vbY, vbW, vbH] = nums;
      }
    } else {
      const bbox = imported.getBBox();
      if (bbox.width > 0 && bbox.height > 0) {
        vbX = bbox.x - bbox.width * 0.04;
        vbY = bbox.y - bbox.height * 0.04;
        vbW = bbox.width * 1.08;
        vbH = bbox.height * 1.08;
      } else {
        vbW = parseFloat(imported.getAttribute('width') || '200') || 200;
        vbH = parseFloat(imported.getAttribute('height') || '200') || 200;
      }
    }

    // 1. Sample exact vector polylines from all geometric elements.
    //    `<path>` elements use our pure-JS adaptive curve flattener (30x+ faster than Blink's getPointAtLength
    //    and zero 360-point chord distortion on complex curves); primitive shapes fall back to DOM sampling.
    const polylines: SvgPolyline[] = [];
    const rootCtmInv = imported.getScreenCTM()?.inverse();
    const geomEls = imported.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line');
    const vbMax = Math.max(1e-5, vbW, vbH);
    const invVbW = 1 / Math.max(1e-5, vbW);
    const invVbH = 1 / Math.max(1e-5, vbH);
    const pathChordTol = Math.max(1e-4, vbMax * 0.00018);

    const sampleElement = (el: SVGGeometryElement, cachedRelMatrix?: DOMMatrix | null) => {
      const total = el.getTotalLength();
      if (!Number.isFinite(total) || total < 1e-3) return;
      const relMatrix =
        cachedRelMatrix !== undefined
          ? cachedRelMatrix
          : (() => {
              const ctm = el.getScreenCTM();
              return rootCtmInv && ctm ? rootCtmInv.multiply(ctm) : null;
            })();
      const steps = Math.min(2048, Math.max(16, Math.ceil(total / Math.max(0.25, vbMax / 360))));
      const pts: Array<[number, number]> = [];
      for (let i = 0; i <= steps; i++) {
        const pt = el.getPointAtLength((i / steps) * total);
        let x = pt.x;
        let y = pt.y;
        if (relMatrix) {
          const tx = relMatrix.a * x + relMatrix.c * y + relMatrix.e;
          const ty = relMatrix.b * x + relMatrix.d * y + relMatrix.f;
          x = tx;
          y = ty;
        }
        const nx = (x - vbX) * invVbW;
        const ny = 1 - (y - vbY) * invVbH;
        pts.push([Math.min(1, Math.max(0, nx)), Math.min(1, Math.max(0, ny))]);
      }
      if (pts.length >= 2) {
        const first = pts[0];
        const last = pts[pts.length - 1];
        const closed = Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.015;
        polylines.push({ points: pts, closed });
      }
    };

    geomEls.forEach((node) => {
      if (node.tagName.toLowerCase() === 'path') {
        const d = node.getAttribute('d') || '';
        const nodeCtm = (node as SVGGeometryElement).getScreenCTM();
        const relMatrix = rootCtmInv && nodeCtm ? rootCtmInv.multiply(nodeCtm) : null;
        // Scale chord tolerance by inverse matrix scale so heavily-scaled paths stay crisp in viewBox space
        const matScale = relMatrix
          ? Math.max(1e-4, Math.hypot(relMatrix.a, relMatrix.b), Math.hypot(relMatrix.c, relMatrix.d))
          : 1;
        const subpaths = flattenSvgPathD(d, pathChordTol / matScale);
        if (subpaths.length > 0) {
          for (const sub of subpaths) {
            const pts: Array<[number, number]> = new Array(sub.points.length);
            for (let i = 0; i < sub.points.length; i++) {
              let x = sub.points[i][0];
              let y = sub.points[i][1];
              if (relMatrix) {
                const tx = relMatrix.a * x + relMatrix.c * y + relMatrix.e;
                const ty = relMatrix.b * x + relMatrix.d * y + relMatrix.f;
                x = tx;
                y = ty;
              }
              const nx = (x - vbX) * invVbW;
              const ny = 1 - (y - vbY) * invVbH;
              pts[i] = [Math.min(1, Math.max(0, nx)), Math.min(1, Math.max(0, ny))];
            }
            if (pts.length >= 2) {
              const first = pts[0];
              const last = pts[pts.length - 1];
              const closed = sub.closed || Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.015;
              polylines.push({ points: pts, closed });
            }
          }
        } else if (d.trim().length > 0) {
          // Safety fallback for any exotic/malformed path string
          const subs = splitSvgPathSubpaths(d);
          if (subs.length === 1) {
            sampleElement(node as SVGGeometryElement, relMatrix);
          } else {
            const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            for (const sub of subs) {
              temp.setAttribute('d', sub);
              sampleElement(temp, relMatrix);
            }
          }
        }
      } else {
        sampleElement(node as SVGGeometryElement);
      }
    });

    // 2. Rasterize SVG PRESERVING ORIGINAL COLORS (so white/light islands stay distinct from dark carved shapes!)
    const aspect = vbW / Math.max(1e-5, vbH);
    const mw = aspect >= 1 ? SVG_MASK_RES : Math.max(96, Math.round(SVG_MASK_RES * aspect));
    const mh = aspect >= 1 ? Math.max(96, Math.round(SVG_MASK_RES / aspect)) : SVG_MASK_RES;

    const clone = imported.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('viewBox', `${vbX} ${vbY} ${vbW} ${vbH}`);
    clone.setAttribute('width', String(mw));
    clone.setAttribute('height', String(mh));

    const serialized = new XMLSerializer().serializeToString(clone);
    const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Could not rasterize SVG image.'));
      i.src = url;
    });
    URL.revokeObjectURL(url);

    const canvas = document.createElement('canvas');
    canvas.width = mw;
    canvas.height = mh;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, mw, mh);
    ctx.drawImage(img, 0, 0, mw, mh);
    const rgba = ctx.getImageData(0, 0, mw, mh).data;

    // Inspect opaque pixel brightness distribution to detect white-island-on-black SVGs vs monochrome/stroke SVGs!
    let darkPixels = 0;
    let lightPixels = 0;
    let opaquePixels = 0;
    for (let i = 0; i < mw * mh; i++) {
      const a = rgba[i * 4 + 3];
      if (a > 64) {
        opaquePixels++;
        const luma = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
        if (luma < 140) darkPixels++;
        else lightPixels++;
      }
    }

    const hasExplicitColorIslands =
      darkPixels > 40 && lightPixels > 40 && lightPixels / Math.max(1, opaquePixels) > 0.03;
    const hasText = imported.querySelectorAll('text').length > 0;

    // Check if SVG is primarily stroke-only / unfilled outlines (including inherited fill="none" on parent <g>)
    let strokeOnlyShapes = 0;
    let filledShapes = 0;
    geomEls.forEach((el) => {
      const fillAttr = (el.getAttribute('fill') || '').toLowerCase();
      const style = (el.getAttribute('style') || '').toLowerCase();
      const computedFill =
        typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? (window.getComputedStyle(el).fill || '').toLowerCase()
          : '';
      const fillNone =
        fillAttr === 'none' ||
        style.includes('fill:none') ||
        style.includes('fill: none') ||
        computedFill === 'none' ||
        computedFill === 'transparent';
      if (fillNone) strokeOnlyShapes++;
      else filledShapes++;
    });
    const isNestedContourSvg =
      !hasText &&
      polylines.length >= 2 &&
      !hasExplicitColorIslands &&
      (strokeOnlyShapes >= filledShapes || polylines.length >= 4);

    let mask: Uint8Array = new Uint8Array(mw * mh);
    let detectedRule = 'Filled Shapes';

    if (islandMode === 'evenodd' || (islandMode === 'auto' && isNestedContourSvg)) {
      // Industry-standard Even-Odd parity: nested contours automatically alternate Carved <-> Uncarved Wood Island!
      mask = rasterizePolylinesEvenOdd(polylines, mw, mh);
      detectedRule = 'Even-Odd Islands';
    } else if (islandMode === 'color_dark' || (islandMode === 'auto' && hasExplicitColorIslands)) {
      // Dark pixels = carved, White/Light shapes = uncarved wood islands!
      for (let srcY = 0; srcY < mh; srcY++) {
        const dstY = mh - 1 - srcY;
        for (let x = 0; x < mw; x++) {
          const i = (srcY * mw + x) * 4;
          const a = rgba[i + 3];
          const luma = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          mask[dstY * mw + x] = a > 64 && luma < 145 ? 1 : 0;
        }
      }
      detectedRule = 'Dark Fills + Light Islands';
    } else {
      // Standard single-color filled SVG (like Workshop text signs or Compass Rose)
      for (let srcY = 0; srcY < mh; srcY++) {
        const dstY = mh - 1 - srcY;
        for (let x = 0; x < mw; x++) {
          mask[dstY * mw + x] = rgba[(srcY * mw + x) * 4 + 3] > 64 ? 1 : 0;
        }
      }
      detectedRule = 'Filled Shapes';
    }

    if (islandMode === 'inverted') {
      // Invert inside the bounding silhouette so wood islands become carved and vice versa!
      const baseMask = isNestedContourSvg
        ? rasterizePolylinesEvenOdd(polylines, mw, mh)
        : mask;
      for (let i = 0; i < baseMask.length; i++) {
        mask[i] = baseMask[i] > 0 ? 0 : 1;
      }
      detectedRule = 'Inverted (Carve Background)';
    }

    const edt = computeInteriorEDT(mask, mw, mh);

    // Extract letter contours whenever SVG has `<text>` elements
    if (polylines.length === 0) {
      polylines.push(...extractMaskContours(mask, mw, mh));
    } else if (hasText) {
      const textClone = clone.cloneNode(true) as SVGSVGElement;
      textClone
        .querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line')
        .forEach((el) => el.remove());
      const textBlob = new Blob([new XMLSerializer().serializeToString(textClone)], {
        type: 'image/svg+xml;charset=utf-8',
      });
      const textUrl = URL.createObjectURL(textBlob);
      const textImg = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('Could not rasterize SVG text.'));
        i.src = textUrl;
      });
      URL.revokeObjectURL(textUrl);
      ctx.clearRect(0, 0, mw, mh);
      ctx.drawImage(textImg, 0, 0, mw, mh);
      const tRgba = ctx.getImageData(0, 0, mw, mh).data;
      const textMask = new Uint8Array(mw * mh);
      for (let srcY = 0; srcY < mh; srcY++) {
        const dstY = mh - 1 - srcY;
        for (let x = 0; x < mw; x++) {
          textMask[dstY * mw + x] = tRgba[(srcY * mw + x) * 4 + 3] > 64 ? 1 : 0;
        }
      }
      polylines.push(...extractMaskContours(textMask, mw, mh));
    }

    return {
      id: `svg-${Date.now()}`,
      name: name.replace(/\.svg$/i, ''),
      svgText,
      naturalWidth: Math.round(vbW),
      naturalHeight: Math.round(vbH),
      polylines,
      mask,
      edt,
      maskWidth: mw,
      maskHeight: mh,
      islandMode,
      detectedRule,
    };
  } finally {
    host.remove();
  }
}

/** Marching-boundary contour extraction for `<text>`-only SVGs. */
function extractMaskContours(mask: Uint8Array, w: number, h: number): SvgPolyline[] {
  const edge = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (
        mask[i] === 1 &&
        (mask[i - 1] === 0 || mask[i + 1] === 0 || mask[i - w] === 0 || mask[i + w] === 0)
      ) {
        edge[i] = 1;
      }
    }
  }

  const visited = new Uint8Array(w * h);
  const dirs = [
    [1, 0], [1, 1], [0, 1], [-1, 1],
    [-1, 0], [-1, -1], [0, -1], [1, -1],
  ];
  const polylines: SvgPolyline[] = [];

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const start = y * w + x;
      if (edge[start] === 0 || visited[start] === 1) continue;
      const pts: Array<[number, number]> = [];
      let cx = x;
      let cy = y;
      let guard = 0;
      while (guard++ < 4000) {
        visited[cy * w + cx] = 1;
        if (guard % 3 === 1) {
          pts.push([cx / (w - 1), cy / (h - 1)]);
        }
        let moved = false;
        for (const [dx, dy] of dirs) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx > 0 && nx < w - 1 && ny > 0 && ny < h - 1) {
            const ni = ny * w + nx;
            if (edge[ni] === 1 && visited[ni] === 0) {
              cx = nx;
              cy = ny;
              moved = true;
              break;
            }
          }
        }
        if (!moved) break;
      }
      if (pts.length >= 6) {
        pts.push(pts[0]);
        polylines.push({ points: pts, closed: true });
      }
    }
  }
  return polylines;
}

export type SignFontStyle = 'serif' | 'sans' | 'mono' | 'script';

const FONT_STACKS: Record<SignFontStyle, string> = {
  serif: 'Georgia, "Times New Roman", serif',
  sans: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  mono: 'ui-monospace, Consolas, monospace',
  script: '"Brush Script MT", "Segoe Script", cursive',
};

/** Generates a clean, crisp SVG from any custom text (for instant wooden sign carving!). */
export function generateTextSvg(
  text: string,
  subtitle = '',
  includeBorder = true,
  fontStyle: SignFontStyle = 'serif',
): string {
  const safeMain = (text.trim() || 'CARVEFORGE')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const safeSub = subtitle
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const maxInnerWidth = includeBorder ? 312 : 364;
  const charFactor = fontStyle === 'mono' ? 0.72 : fontStyle === 'script' ? 0.65 : 0.78;
  const mainSize = Math.max(20, Math.min(54, Math.floor(maxInnerWidth / (Math.max(3, safeMain.length) * charFactor))));
  const mainY = safeSub ? Math.round(100 + mainSize * 0.22) : Math.round(112 + mainSize * 0.34);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 220">
    ${includeBorder ? '<rect x="14" y="14" width="372" height="192" rx="18" fill="none" stroke="#111111" stroke-width="7"/>' : ''}
    <text x="200" y="${mainY}" text-anchor="middle" font-family='${FONT_STACKS[fontStyle]}' font-weight="bold" font-size="${mainSize}" fill="#111111">${safeMain}</text>
    ${safeSub ? `<text x="200" y="164" text-anchor="middle" font-family="system-ui, sans-serif" font-weight="600" font-size="20" letter-spacing="4" fill="#111111">${safeSub}</text>` : ''}
  </svg>`;
}

export const SAMPLE_SVGS: Record<'compass_rose' | 'workshop_badge' | 'gear_emblem', { label: string; svg: string }> = {
  compass_rose: {
    label: 'Compass Rose',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">
      <circle cx="120" cy="120" r="102" fill="none" stroke="#111111" stroke-width="8"/>
      <circle cx="120" cy="120" r="82" fill="none" stroke="#111111" stroke-width="3"/>
      <polygon points="120,16 138,102 224,120 138,138 120,224 102,138 16,120 102,102" fill="#111111"/>
      <polygon points="50,50 112,102 190,50 138,112 190,190 128,138 50,190 102,128" fill="#111111"/>
      <circle cx="120" cy="120" r="14" fill="#ffffff"/>
    </svg>`,
  },
  workshop_badge: {
    label: 'Workshop Sign',
    svg: generateTextSvg('WORKSHOP', 'EST. 2026', true, 'serif'),
  },
  gear_emblem: {
    label: 'Precision Gear',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">
      <path fill="#111111" fill-rule="evenodd" d="
        M 105,16 L 135,16 L 141,42 A 76,76 0 0,1 163,51 L 186,37 L 207,58 L 193,81 A 76,76 0 0,1 202,103 L 228,109 L 228,139 L 202,145 A 76,76 0 0,1 193,167 L 207,190 L 186,211 L 163,197 A 76,76 0 0,1 141,206 L 135,232 L 105,232 L 99,206 A 76,76 0 0,1 77,197 L 54,211 L 33,190 L 47,167 A 76,76 0 0,1 38,145 L 12,139 L 12,109 L 38,103 A 76,76 0 0,1 47,81 L 33,58 L 54,37 L 77,51 A 76,76 0 0,1 99,42 Z
        M 120,76 A 48,48 0 1,0 120,172 A 48,48 0 1,0 120,76 Z
      "/>
    </svg>`,
  },
};
