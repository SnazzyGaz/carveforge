import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type {
  ClampZone,
  Heightfield,
  MachineProfile,
  MaterialPreset,
  ShaderMode,
  Stock,
  SvgVectorDocument,
  Tool,
  Toolpath,
} from '../engine/types';
import { buildNormalMapRGBA } from '../engine/reliefEngine';

export type CameraPreset = 'iso' | 'top' | 'front' | 'side';

interface Viewport3DProps {
  stock: Stock;
  material: MaterialPreset;
  machine: MachineProfile;
  clamps: ClampZone[];
  targetRelief: Heightfield;
  normalSourceRelief?: Heightfield;
  simulatedSurface: Heightfield | null;
  toolpaths: Toolpath[];
  showToolpaths: boolean;
  showClamps: boolean;
  showCutter: boolean;
  showRulers: boolean;
  unit: 'mm' | 'in';
  boardMarginMm: number;
  svgOverlay?: { doc: SvgVectorDocument; marginMm: number } | null;
  shaderMode: ShaderMode;
  simProgress: number; // 0..1
  activeTool: Tool;
  liveHeadPos?: [number, number, number] | null;
  cameraPreset: { preset: CameraPreset; nonce: number };
}

function hexToRgb(hex: string): [number, number, number] {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
}

function heatColor(t: number): [number, number, number] {
  const v = Math.min(1, Math.max(0, t));
  if (v < 0.25) {
    const k = v / 0.25;
    return [0.1, 0.14 + 0.45 * k, 0.48 + 0.42 * k];
  }
  if (v < 0.5) {
    const k = (v - 0.25) / 0.25;
    return [0.1 + 0.15 * k, 0.59 + 0.28 * k, 0.9 - 0.45 * k];
  }
  if (v < 0.75) {
    const k = (v - 0.5) / 0.25;
    return [0.25 + 0.72 * k, 0.87 - 0.12 * k, 0.45 - 0.35 * k];
  }
  const k = (v - 0.75) / 0.25;
  return [0.97 + 0.03 * k, 0.75 + 0.23 * k, 0.1 + 0.85 * k];
}

function sampleFieldNorm(hf: Heightfield, u: number, v: number): number {
  const fx = Math.min(1, Math.max(0, u)) * (hf.width - 1);
  const fy = Math.min(1, Math.max(0, v)) * (hf.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(hf.width - 1, x0 + 1);
  const y1 = Math.min(hf.height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = hf.data[y0 * hf.width + x0];
  const b = hf.data[y0 * hf.width + x1];
  const c = hf.data[y1 * hf.width + x0];
  const d = hf.data[y1 * hf.width + x1];
  return a + (b - a) * tx + (c + (d - c) * tx - (a + (b - a) * tx)) * ty;
}

function createRulerSprite(text: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  ctx.font = '600 30px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#cbd5e1';
  ctx.fillText(text, 80, 32);

  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(22, 8.8, 1);
  return sprite;
}

function disposeGroup(grp: THREE.Group) {
  grp.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
      obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if ('map' in m && m.map) (m.map as THREE.Texture).dispose();
        if ('normalMap' in m && m.normalMap) (m.normalMap as THREE.Texture).dispose();
        m.dispose();
      }
    } else if (obj instanceof THREE.Sprite) {
      if (obj.material.map) obj.material.map.dispose();
      obj.material.dispose();
    }
  });
  grp.clear();
}

export const Viewport3D: React.FC<Viewport3DProps> = ({
  stock,
  material,
  machine,
  clamps,
  targetRelief,
  normalSourceRelief,
  simulatedSurface,
  toolpaths,
  showToolpaths,
  showClamps,
  showCutter,
  showRulers,
  unit,
  boardMarginMm,
  svgOverlay,
  shaderMode,
  simProgress,
  activeTool,
  liveHeadPos,
  cameraPreset,
}) => {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);

  const stockGroupRef = useRef<THREE.Group | null>(null);
  const toolpathGroupRef = useRef<THREE.Group | null>(null);
  const clampGroupRef = useRef<THREE.Group | null>(null);
  const envGroupRef = useRef<THREE.Group | null>(null);
  const cutterGroupRef = useRef<THREE.Group | null>(null);
  const spinningMeshRef = useRef<THREE.Object3D | null>(null);

  // Refs for ZERO-ALLOCATION in-place simulation scrubbing (never leaks VRAM or loses WebGL context!)
  const topGeoRef = useRef<THREE.PlaneGeometry | null>(null);
  const activeHfRef = useRef<Heightfield | null>(null);
  const isSimulatedRef = useRef<boolean>(false);
  const toolpathDrawRefs = useRef<
    Array<{
      cutGeo?: THREE.BufferGeometry;
      cutTotal: number;
      rapidGeo?: THREE.BufferGeometry;
      rapidTotal: number;
    }>
  >([]);

  // Initialize Three.js scene once
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#090d16');
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      40,
      container.clientWidth / Math.max(1, container.clientHeight),
      0.5,
      5000,
    );
    camera.position.set(55, 225, 215);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxDistance = 2400;
    controls.minDistance = 25;
    controlsRef.current = controls;

    // Sculptural raking light setup
    const hemi = new THREE.HemisphereLight('#e2e8f0', '#1e293b', 0.55);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#fff8ed', 1.85);
    keyLight.position.set(-190, 210, 140);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.left = -280;
    keyLight.shadow.camera.right = 280;
    keyLight.shadow.camera.top = 280;
    keyLight.shadow.camera.bottom = -280;
    keyLight.shadow.camera.near = 10;
    keyLight.shadow.camera.far = 900;
    keyLight.shadow.bias = -0.0005;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight('#93c5fd', 0.65);
    rimLight.position.set(220, 120, -160);
    scene.add(rimLight);

    const fillLight = new THREE.DirectionalLight('#fef3c7', 0.32);
    fillLight.position.set(40, 140, 240);
    scene.add(fillLight);

    const stockGroup = new THREE.Group();
    const toolpathGroup = new THREE.Group();
    const clampGroup = new THREE.Group();
    const envGroup = new THREE.Group();
    const cutterGroup = new THREE.Group();
    scene.add(envGroup, stockGroup, clampGroup, toolpathGroup, cutterGroup);

    stockGroupRef.current = stockGroup;
    toolpathGroupRef.current = toolpathGroup;
    clampGroupRef.current = clampGroup;
    envGroupRef.current = envGroup;
    cutterGroupRef.current = cutterGroup;

    let animId = 0;
    const animate = () => {
      animId = requestAnimationFrame(animate);
      controls.update();
      if (spinningMeshRef.current) {
        spinningMeshRef.current.rotation.y += 0.25;
      }
      renderer.render(scene, camera);
    };
    animate();

    const ro = new ResizeObserver(() => {
      if (!container) return;
      const w = container.clientWidth;
      const h = Math.max(1, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      renderer.render(scene, camera);
    });
    ro.observe(container);

    return () => {
      cancelAnimationFrame(animId);
      ro.disconnect();
      disposeGroup(stockGroup);
      disposeGroup(toolpathGroup);
      disposeGroup(clampGroup);
      disposeGroup(envGroup);
      disposeGroup(cutterGroup);
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  const stockRef = useRef(stock);
  stockRef.current = stock;

  // Camera presets — ONLY move camera on initial load or when clicking preset buttons
  useEffect(() => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    const s = stockRef.current;
    const span = Math.max(s.width_mm, s.height_mm, 120);
    ctrl.target.set(0, -s.thickness_mm * 0.2, 0);
    if (cameraPreset.preset === 'top') {
      cam.position.set(0, span * 1.42, 0.01);
    } else if (cameraPreset.preset === 'front') {
      cam.position.set(0, span * 0.32, span * 1.35);
    } else if (cameraPreset.preset === 'side') {
      cam.position.set(span * 1.35, span * 0.32, 0);
    } else {
      cam.position.set(span * 0.28, span * 1.12, span * 1.02);
    }
    ctrl.update();
  }, [cameraPreset]);

  // Spoilboard grid, machine envelope, 3D Rulers, Plaque Frame & SVG Vector Overlay
  useEffect(() => {
    const grp = envGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);

    const gridSize = Math.max(stock.width_mm, stock.height_mm, 300) * 2.2;
    const grid = new THREE.GridHelper(gridSize, Math.round(gridSize / 20), '#334155', '#172033');
    grid.position.y = -stock.thickness_mm - 0.1;
    grp.add(grid);

    const envGeo = new THREE.EdgesGeometry(
      new THREE.BoxGeometry(machine.travel_x_mm, 0.5, machine.travel_y_mm),
    );
    const envMat = new THREE.LineBasicMaterial({ color: '#475569', transparent: true, opacity: 0.45 });
    const envLine = new THREE.LineSegments(envGeo, envMat);
    envLine.position.set(
      (machine.travel_x_mm - stock.width_mm) * 0.5,
      -stock.thickness_mm,
      -(machine.travel_y_mm - stock.height_mm) * 0.5,
    );
    grp.add(envLine);

    const ox = stock.origin === 'top_center' ? 0 : -stock.width_mm * 0.5;
    const oz = stock.origin === 'top_center' ? 0 : stock.height_mm * 0.5;
    const oy = stock.origin === 'spoilboard_bottom_left' ? -stock.thickness_mm : 0.1;
    const axes = new THREE.AxesHelper(24);
    axes.position.set(ox, oy, oz);
    grp.add(axes);

    // 3D World-Space Board Edge Rulers
    if (showRulers) {
      const sx = stock.width_mm;
      const sy = stock.height_mm;
      const div = unit === 'in' ? 25.4 : 1;
      const majorStepMm =
        unit === 'in'
          ? sx > 400
            ? 2 * 25.4
            : 1 * 25.4
          : sx > 500
            ? 100
            : sx > 160
              ? 50
              : 25;
      const minorStepMm = majorStepMm / 5;
      const tickVerts: number[] = [];
      const rulerY = 0.25;

      const frontZ = sy * 0.5 + 4;
      tickVerts.push(-sx * 0.5, rulerY, frontZ, sx * 0.5, rulerY, frontZ);
      for (let xMm = 0; xMm <= sx + 0.01; xMm += minorStepMm) {
        const isMajor = Math.abs(Math.round(xMm / majorStepMm) * majorStepMm - xMm) < 0.2;
        const wx = -sx * 0.5 + xMm;
        const len = isMajor ? 5.5 : 2.5;
        tickVerts.push(wx, rulerY, frontZ, wx, rulerY, frontZ + len);
        if (isMajor) {
          const val = xMm / div;
          const label = unit === 'in' ? `${Number(val.toFixed(1))}"` : `${Math.round(val)}`;
          const sp = createRulerSprite(label);
          sp.position.set(wx, rulerY + 0.2, frontZ + 11);
          grp.add(sp);
        }
      }

      const leftX = -sx * 0.5 - 4;
      tickVerts.push(leftX, rulerY, sy * 0.5, leftX, rulerY, -sy * 0.5);
      for (let yMm = 0; yMm <= sy + 0.01; yMm += minorStepMm) {
        const isMajor = Math.abs(Math.round(yMm / majorStepMm) * majorStepMm - yMm) < 0.2;
        const wz = sy * 0.5 - yMm;
        const len = isMajor ? 5.5 : 2.5;
        tickVerts.push(leftX, rulerY, wz, leftX - len, rulerY, wz);
        if (isMajor && yMm > 0.1) {
          const val = yMm / div;
          const label = unit === 'in' ? `${Number(val.toFixed(1))}"` : `${Math.round(val)}`;
          const sp = createRulerSprite(label);
          sp.position.set(leftX - 13, rulerY + 0.2, wz);
          grp.add(sp);
        }
      }

      const tickGeo = new THREE.BufferGeometry();
      tickGeo.setAttribute('position', new THREE.Float32BufferAttribute(tickVerts, 3));
      grp.add(
        new THREE.LineSegments(
          tickGeo,
          new THREE.LineBasicMaterial({ color: '#64748b', transparent: true, opacity: 0.85 }),
        ),
      );
    }

    if (boardMarginMm > 0.5) {
      const m = Math.min(boardMarginMm, Math.min(stock.width_mm, stock.height_mm) * 0.35);
      const iw = stock.width_mm - m * 2;
      const ih = stock.height_mm - m * 2;
      const framePts = [
        -iw * 0.5, 0.35, ih * 0.5,
        iw * 0.5, 0.35, ih * 0.5,
        iw * 0.5, 0.35, ih * 0.5,
        iw * 0.5, 0.35, -ih * 0.5,
        iw * 0.5, 0.35, -ih * 0.5,
        -iw * 0.5, 0.35, -ih * 0.5,
        -iw * 0.5, 0.35, -ih * 0.5,
        -iw * 0.5, 0.35, ih * 0.5,
      ];
      const fGeo = new THREE.BufferGeometry();
      fGeo.setAttribute('position', new THREE.Float32BufferAttribute(framePts, 3));
      grp.add(new THREE.LineSegments(fGeo, new THREE.LineBasicMaterial({ color: '#60a5fa', transparent: true, opacity: 0.85 })));

      const handleGeo = new THREE.BoxGeometry(4, 1.2, 4);
      const handleMat = new THREE.MeshBasicMaterial({ color: '#60a5fa' });
      for (const [cx, cz] of [
        [-iw * 0.5, ih * 0.5],
        [iw * 0.5, ih * 0.5],
        [iw * 0.5, -ih * 0.5],
        [-iw * 0.5, -ih * 0.5],
      ]) {
        const hMesh = new THREE.Mesh(handleGeo, handleMat);
        hMesh.position.set(cx, 0.6, cz);
        grp.add(hMesh);
      }
    }

    // Crisp 2D SVG overlay + filled stencil (stencil ONLY on Tab 1; outlines only when Show Cut Lines is ON!)
    if (svgOverlay && (simulatedSurface === null || showToolpaths)) {
      const m = Math.max(0, Math.min(svgOverlay.marginMm, Math.min(stock.width_mm, stock.height_mm) * 0.35));
      const iw = Math.max(10, stock.width_mm - m * 2);
      const ih = Math.max(10, stock.height_mm - m * 2);

      if (simulatedSurface === null) {
        const { mask, maskWidth: mw, maskHeight: mh } = svgOverlay.doc;
        const stencilRgba = new Uint8Array(mw * mh * 4);
        for (let i = 0; i < mw * mh; i++) {
          if (mask[i] > 0) {
            stencilRgba[i * 4] = 192;
            stencilRgba[i * 4 + 1] = 132;
            stencilRgba[i * 4 + 2] = 252;
            stencilRgba[i * 4 + 3] = 85;
          }
        }
        const stencilTex = new THREE.DataTexture(stencilRgba, mw, mh, THREE.RGBAFormat);
        stencilTex.flipY = false;
        stencilTex.needsUpdate = true;
        const stencilGeo = new THREE.PlaneGeometry(iw, ih);
        stencilGeo.rotateX(-Math.PI / 2);
        const stencilMesh = new THREE.Mesh(
          stencilGeo,
          new THREE.MeshBasicMaterial({ map: stencilTex, transparent: true, depthWrite: false }),
        );
        stencilMesh.position.y = 0.32;
        grp.add(stencilMesh);
      }

      const segs: number[] = [];
      for (const poly of svgOverlay.doc.polylines) {
        for (let i = 1; i < poly.points.length; i++) {
          const [ax, ay] = poly.points[i - 1];
          const [bx, by] = poly.points[i];
          const wx1 = -stock.width_mm * 0.5 + m + ax * iw;
          const wz1 = stock.height_mm * 0.5 - (m + ay * ih);
          const wx2 = -stock.width_mm * 0.5 + m + bx * iw;
          const wz2 = stock.height_mm * 0.5 - (m + by * ih);
          segs.push(wx1, 0.48, wz1, wx2, 0.48, wz2);
        }
      }
      if (segs.length > 0) {
        const sGeo = new THREE.BufferGeometry();
        sGeo.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
        grp.add(
          new THREE.LineSegments(
            sGeo,
            new THREE.LineBasicMaterial({ color: '#d8b4fe', transparent: true, opacity: simulatedSurface === null ? 0.95 : 0.4 }),
          ),
        );
      }
    }
  }, [stock.width_mm, stock.height_mm, stock.thickness_mm, stock.origin, machine.travel_x_mm, machine.travel_y_mm, showRulers, unit, boardMarginMm, svgOverlay, simulatedSurface, showToolpaths]);

  // Build Solid 3D Carved Stock Mesh ONCE per relief/material/shader change (NEVER rebuilt during simProgress playback!)
  useEffect(() => {
    const grp = stockGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);

    const activeHf = simulatedSurface ?? targetRelief;
    activeHfRef.current = activeHf;
    isSimulatedRef.current = simulatedSurface !== null;

    const w = activeHf.width;
    const h = activeHf.height;
    const sx = stock.width_mm;
    const sy = stock.height_mm;
    const thick = stock.thickness_mm;

    let minZ = 0;
    for (let i = 0; i < w * h; i++) {
      if (activeHf.data[i] < minZ) minZ = activeHf.data[i];
    }
    const zSpan = Math.max(0.5, -minZ);

    const geo = new THREE.PlaneGeometry(sx, sy, w - 1, h - 1);
    geo.rotateX(-Math.PI / 2);

    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const [baseR, baseG, baseB] = hexToRgb(material.color_hex);
    const [grainR, grainG, grainB] = hexToRgb(material.grain_hex);

    for (let y = 0; y < h; y++) {
      const hfY = h - 1 - y;
      const vNorm = hfY / Math.max(1, h - 1);
      for (let x = 0; x < w; x++) {
        const uNorm = x / Math.max(1, w - 1);
        const idx = hfY * w + x;
        const vIdx = y * w + x;
        const zVal = activeHf.data[idx];
        pos.setY(vIdx, zVal);

        let r = baseR;
        let g = baseG;
        let b = baseB;

        if (shaderMode === 'clay') {
          const ao = 0.72 + 0.28 * Math.max(0, 1 + zVal / (zSpan * 1.12));
          r = 0.87 * ao;
          g = 0.82 * ao;
          b = 0.76 * ao;
        } else if (shaderMode === 'material') {
          if (material.category === 'Wood') {
            const warp = Math.sin(uNorm * 4.5 + vNorm * 1.8) * 0.35 + Math.sin(uNorm * 13 + zVal * 0.22) * 0.12;
            const ring = Math.sin((vNorm * 18 + warp) * Math.PI) * 0.5 + 0.5;
            const microFiber = Math.sin(vNorm * 190 + uNorm * 11) * 0.04;
            const mix = Math.min(1, Math.max(0, ring * 0.16 + microFiber));
            const ao = 0.72 + 0.28 * Math.max(0, 1 + zVal / (zSpan * 1.12));
            r = (baseR * (1 - mix) + grainR * mix) * ao;
            g = (baseG * (1 - mix) + grainG * mix) * ao;
            b = (baseB * (1 - mix) + grainB * mix) * ao;
          } else {
            const ao = 0.82 + 0.18 * Math.max(0, 1 + zVal / (zSpan * 1.18));
            r = baseR * ao;
            g = baseG * ao;
            b = baseB * ao;
          }
        } else if (shaderMode === 'heatmap') {
          const norm = 1 + zVal / zSpan;
          [r, g, b] = heatColor(norm);
        } else if (shaderMode === 'rest_diff') {
          const targetZ = sampleFieldNorm(targetRelief, uNorm, vNorm);
          const diff = zVal - targetZ;
          if (diff < -0.15) {
            r = 0.95; g = 0.2; b = 0.25;
          } else if (diff > 0.25) {
            const k = Math.min(1, diff / 3.0);
            r = 0.12; g = 0.45 + 0.35 * k; b = 0.95;
          } else {
            r = 0.16; g = 0.78; b = 0.46;
          }
        } else {
          const xl = Math.max(0, x - 1);
          const xr = Math.min(w - 1, x + 1);
          const yd = Math.max(0, hfY - 1);
          const yu = Math.min(h - 1, hfY + 1);
          const dzdx = (activeHf.data[hfY * w + xr] - activeHf.data[hfY * w + xl]) / Math.max(0.1, (2 * sx) / w);
          const dzdy = (activeHf.data[yu * w + x] - activeHf.data[yd * w + x]) / Math.max(0.1, (2 * sy) / h);
          const slope = Math.min(1, Math.hypot(dzdx, dzdy) * 0.75);
          r = 0.12 + 0.84 * slope;
          g = 0.78 - 0.48 * slope;
          b = 0.65 - 0.55 * slope;
        }

        colors[vIdx * 3] = r;
        colors[vIdx * 3 + 1] = g;
        colors[vIdx * 3 + 2] = b;
      }
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    topGeoRef.current = geo;

    let normalMap: THREE.DataTexture | null = null;
    if (!simulatedSurface && normalSourceRelief && (shaderMode === 'material' || shaderMode === 'clay')) {
      const rgba = buildNormalMapRGBA(normalSourceRelief);
      normalMap = new THREE.DataTexture(
        rgba,
        normalSourceRelief.width,
        normalSourceRelief.height,
        THREE.RGBAFormat,
      );
      normalMap.flipY = false;
      normalMap.magFilter = THREE.LinearFilter;
      normalMap.minFilter = THREE.LinearMipmapLinearFilter;
      normalMap.generateMipmaps = true;
      normalMap.needsUpdate = true;
    }

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughness: shaderMode === 'clay' ? 0.52 : shaderMode === 'material' ? material.roughness : 0.48,
      metalness: shaderMode === 'clay' ? 0.05 : shaderMode === 'material' ? material.metalness : 0.08,
      side: THREE.DoubleSide,
    });
    const topMesh = new THREE.Mesh(geo, mat);
    topMesh.castShadow = true;
    topMesh.receiveShadow = true;
    grp.add(topMesh);

    // Solid side-block base underneath the relief surface
    const sideMat = new THREE.MeshStandardMaterial({
      color: shaderMode === 'clay' ? '#a89f94' : shaderMode === 'material' ? material.grain_hex : '#1e293b',
      roughness: 0.75,
      metalness: shaderMode === 'material' ? material.metalness * 0.7 : 0.08,
    });

    const skirtPositions: number[] = [];
    const pushQuad = (a: number[], b: number[], c: number[], d: number[]) => {
      skirtPositions.push(...a, ...b, ...c, ...a, ...c, ...d);
    };
    const worldX = (xi: number) => -sx * 0.5 + (xi / (w - 1)) * sx;
    const worldZ = (yi: number) => sy * 0.5 - (yi / (h - 1)) * sy;

    for (let x = 0; x < w - 1; x++) {
      const zA = activeHf.data[x], zB = activeHf.data[x + 1];
      pushQuad(
        [worldX(x), zA, worldZ(0)],
        [worldX(x), -thick, worldZ(0)],
        [worldX(x + 1), -thick, worldZ(0)],
        [worldX(x + 1), zB, worldZ(0)],
      );
      const zbA = activeHf.data[(h - 1) * w + x], zbB = activeHf.data[(h - 1) * w + x + 1];
      pushQuad(
        [worldX(x + 1), zbB, worldZ(h - 1)],
        [worldX(x + 1), -thick, worldZ(h - 1)],
        [worldX(x), -thick, worldZ(h - 1)],
        [worldX(x), zbA, worldZ(h - 1)],
      );
    }
    for (let y = 0; y < h - 1; y++) {
      const zlA = activeHf.data[y * w], zlB = activeHf.data[(y + 1) * w];
      pushQuad(
        [worldX(0), zlB, worldZ(y + 1)],
        [worldX(0), -thick, worldZ(y + 1)],
        [worldX(0), -thick, worldZ(y)],
        [worldX(0), zlA, worldZ(y)],
      );
      const zrA = activeHf.data[y * w + (w - 1)], zrB = activeHf.data[(y + 1) * w + (w - 1)];
      pushQuad(
        [worldX(w - 1), zrA, worldZ(y)],
        [worldX(w - 1), -thick, worldZ(y)],
        [worldX(w - 1), -thick, worldZ(y + 1)],
        [worldX(w - 1), zrB, worldZ(y + 1)],
      );
    }
    pushQuad(
      [-sx * 0.5, -thick, -sy * 0.5],
      [sx * 0.5, -thick, -sy * 0.5],
      [sx * 0.5, -thick, sy * 0.5],
      [-sx * 0.5, -thick, sy * 0.5],
    );

    const skirtGeo = new THREE.BufferGeometry();
    skirtGeo.setAttribute('position', new THREE.Float32BufferAttribute(skirtPositions, 3));
    skirtGeo.computeVertexNormals();
    const skirtMesh = new THREE.Mesh(skirtGeo, sideMat);
    skirtMesh.receiveShadow = true;
    grp.add(skirtMesh);
  }, [stock, material, targetRelief, normalSourceRelief, simulatedSurface, shaderMode]);

  // FAST ZERO-ALLOCATION IN-PLACE SIMULATION PROGRESS UPDATE!
  // Updates ONLY vertex Y heights & LineSegments drawRange — zero GPU reallocation, never crashes WebGL!
  useEffect(() => {
    const geo = topGeoRef.current;
    const activeHf = activeHfRef.current;
    if (geo && activeHf) {
      const w = activeHf.width;
      const h = activeHf.height;
      const pos = geo.attributes.position as THREE.BufferAttribute;
      const isSim = isSimulatedRef.current;

      for (let y = 0; y < h; y++) {
        const hfY = h - 1 - y;
        const rowProgress = hfY / Math.max(1, h - 1);
        for (let x = 0; x < w; x++) {
          const idx = hfY * w + x;
          const vIdx = y * w + x;
          const carved = activeHf.data[idx];
          let zOut = carved;
          if (isSim && simProgress < 0.999) {
            if (simProgress <= 0.001) {
              zOut = 0;
            } else {
              const colProgress = x / Math.max(1, w - 1);
              const cellOrder = rowProgress * 0.92 + colProgress * 0.08;
              if (cellOrder <= simProgress) {
                zOut = carved;
              } else if (cellOrder <= simProgress + 0.03) {
                zOut = carved * (1 - (cellOrder - simProgress) / 0.03);
              } else {
                zOut = 0;
              }
            }
          }
          pos.setY(vIdx, zOut);
        }
      }
      pos.needsUpdate = true;
      geo.computeVertexNormals();
    }

    // Update toolpath drawRange in O(1) — zero LineSegments reallocation!
    for (const ref of toolpathDrawRefs.current) {
      if (ref.cutGeo) {
        const count = simProgress <= 0.001 ? 0 : Math.floor((ref.cutTotal / 2) * simProgress) * 2;
        ref.cutGeo.setDrawRange(0, count);
      }
      if (ref.rapidGeo) {
        const count = simProgress <= 0.001 ? 0 : Math.floor((ref.rapidTotal / 2) * simProgress) * 2;
        ref.rapidGeo.setDrawRange(0, count);
      }
    }
  }, [simProgress, simulatedSurface, targetRelief, shaderMode]);

  // Clamp Keep-Out 3D Boxes
  useEffect(() => {
    const grp = clampGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);
    if (!showClamps) return;

    for (const c of clamps) {
      const cw = Math.max(2, c.x_max_mm - c.x_min_mm);
      const cd = Math.max(2, c.y_max_mm - c.y_min_mm);
      const ch = Math.max(2, c.height_above_stock_mm);
      const geo = new THREE.BoxGeometry(cw, ch, cd);
      const mat = new THREE.MeshStandardMaterial({
        color: '#ef4444',
        transparent: true,
        opacity: 0.35,
        roughness: 0.4,
      });
      const mesh = new THREE.Mesh(geo, mat);
      const cx = -stock.width_mm * 0.5 + (c.x_min_mm + c.x_max_mm) * 0.5;
      const cz = stock.height_mm * 0.5 - (c.y_min_mm + c.y_max_mm) * 0.5;
      mesh.position.set(cx, ch * 0.5, cz);
      const edges = new THREE.LineSegments(
        new THREE.EdgesGeometry(geo),
        new THREE.LineBasicMaterial({ color: '#f87171' }),
      );
      mesh.add(edges);
      grp.add(mesh);
    }
  }, [clamps, showClamps, stock.width_mm, stock.height_mm]);

  // Build 3D Toolpath Geometry ONCE per CAM change (drawRange updates in O(1) during playback!)
  useEffect(() => {
    const grp = toolpathGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);
    toolpathDrawRefs.current = [];
    if (!showToolpaths || toolpaths.length === 0) return;

    const to3 = (x: number, y: number, z: number): [number, number, number] => [
      -stock.width_mm * 0.5 + x,
      z + 0.15,
      stock.height_mm * 0.5 - y,
    ];

    for (const tp of toolpaths) {
      const cutPositions: number[] = [];
      const cutColors: number[] = [];
      const rapidPositions: number[] = [];
      const cutColor =
        tp.operation === '3d_roughing'
          ? [0.25, 0.55, 0.98]
          : tp.operation === '2d_vcarve'
            ? [0.82, 0.44, 0.98]
            : tp.operation === '2d_pocket'
              ? [0.18, 0.85, 0.72]
              : tp.operation === '2d_profile'
                ? [0.2, 0.85, 0.52]
                : [0.13, 0.83, 0.93];

      for (let i = 1; i < tp.moves.length; i++) {
        const a = tp.moves[i - 1];
        const b = tp.moves[i];
        const pA = to3(a.x, a.y, a.z);
        const pB = to3(b.x, b.y, b.z);

        if (b.kind === 'rapid' || b.kind === 'retract') {
          rapidPositions.push(...pA, ...pB);
        } else {
          cutPositions.push(...pA, ...pB);
          const col = b.kind === 'plunge' ? [0.96, 0.34, 0.34] : cutColor;
          cutColors.push(...col, ...col);
        }
      }

      const drawRef: {
        cutGeo?: THREE.BufferGeometry;
        cutTotal: number;
        rapidGeo?: THREE.BufferGeometry;
        rapidTotal: number;
      } = { cutTotal: cutPositions.length / 3, rapidTotal: rapidPositions.length / 3 };

      if (cutPositions.length > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(cutPositions, 3));
        geo.setAttribute('color', new THREE.Float32BufferAttribute(cutColors, 3));
        const count = simProgress <= 0.001 ? 0 : Math.floor((drawRef.cutTotal / 2) * simProgress) * 2;
        geo.setDrawRange(0, count);
        const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.72 });
        grp.add(new THREE.LineSegments(geo, mat));
        drawRef.cutGeo = geo;
      }
      if (rapidPositions.length > 0) {
        const rGeo = new THREE.BufferGeometry();
        rGeo.setAttribute('position', new THREE.Float32BufferAttribute(rapidPositions, 3));
        const count = simProgress <= 0.001 ? 0 : Math.floor((drawRef.rapidTotal / 2) * simProgress) * 2;
        rGeo.setDrawRange(0, count);
        const rMat = new THREE.LineBasicMaterial({ color: '#f59e0b', transparent: true, opacity: 0.14 });
        grp.add(new THREE.LineSegments(rGeo, rMat));
        drawRef.rapidGeo = rGeo;
      }
      toolpathDrawRefs.current.push(drawRef);
    }
  }, [toolpaths, showToolpaths, stock.width_mm, stock.height_mm]);

  // 3D Animated Cutter Toolhead
  useEffect(() => {
    const grp = cutterGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);
    grp.visible = showCutter;
    if (!showCutter) return;

    const spinGroup = new THREE.Group();
    const shankR = Math.max(1.5, activeTool.diameter_mm * 0.5);
    const fluteH = Math.max(12, activeTool.flute_length_mm);

    const metalMat = new THREE.MeshStandardMaterial({
      color: '#e2e8f0',
      metalness: 0.85,
      roughness: 0.22,
    });
    const colletMat = new THREE.MeshStandardMaterial({
      color: '#475569',
      metalness: 0.65,
      roughness: 0.35,
      transparent: true,
      opacity: 0.38,
    });

    if (activeTool.kind.kind === 'tapered_ball_nose') {
      const tipR = Math.max(0.5, activeTool.kind.tip_radius_mm);
      const cone = new THREE.Mesh(new THREE.CylinderGeometry(shankR, tipR, fluteH, 20), metalMat);
      cone.position.y = fluteH * 0.5 + tipR;
      const tip = new THREE.Mesh(new THREE.SphereGeometry(tipR, 14, 14), metalMat);
      tip.position.y = tipR;
      spinGroup.add(cone, tip);
    } else if (activeTool.kind.kind === 'ball_nose') {
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(shankR, shankR, fluteH, 20), metalMat);
      cyl.position.y = fluteH * 0.5 + shankR;
      const tip = new THREE.Mesh(new THREE.SphereGeometry(shankR, 16, 16), metalMat);
      tip.position.y = shankR;
      spinGroup.add(cyl, tip);
    } else if (activeTool.kind.kind === 'v_bit') {
      const cone = new THREE.Mesh(new THREE.ConeGeometry(shankR, fluteH * 0.7, 20), metalMat);
      cone.rotation.x = Math.PI;
      cone.position.y = fluteH * 0.35;
      spinGroup.add(cone);
    } else {
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(shankR, shankR, fluteH, 20), metalMat);
      cyl.position.y = fluteH * 0.5;
      spinGroup.add(cyl);
    }

    const nut = new THREE.Mesh(new THREE.CylinderGeometry(shankR * 2.1, shankR * 1.7, 12, 6), colletMat);
    nut.position.y = fluteH + 6;
    const spindle = new THREE.Mesh(new THREE.CylinderGeometry(shankR * 3.1, shankR * 2.5, 22, 24), colletMat);
    spindle.position.y = fluteH + 22;
    spinGroup.add(nut, spindle);

    grp.add(spinGroup);
    spinningMeshRef.current = spinGroup;
  }, [activeTool, showCutter]);

  // Position cutter head along simulation OR live machine DRO
  useEffect(() => {
    const grp = cutterGroupRef.current;
    if (!grp) return;

    if (liveHeadPos) {
      grp.position.set(
        -stock.width_mm * 0.5 + liveHeadPos[0],
        liveHeadPos[2],
        stock.height_mm * 0.5 - liveHeadPos[1],
      );
      return;
    }

    const allMoves = toolpaths.flatMap((t) => t.moves);
    if (allMoves.length > 0) {
      const idx = Math.min(allMoves.length - 1, Math.floor(simProgress * (allMoves.length - 1)));
      const m = allMoves[idx];
      grp.position.set(-stock.width_mm * 0.5 + m.x, m.z, stock.height_mm * 0.5 - m.y);
    } else {
      grp.position.set(-stock.width_mm * 0.5, stock.safe_z_mm, stock.height_mm * 0.5);
    }
  }, [toolpaths, simProgress, liveHeadPos, stock.width_mm, stock.height_mm, stock.safe_z_mm]);

  return <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />;
};
