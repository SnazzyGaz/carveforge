import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  computeSvgBoardRect,
  type ClampZone,
  Heightfield,
  MachineProfile,
  MaterialPreset,
  ShaderMode,
  Stock,
  SvgVectorDocument,
  Tool,
  Toolpath,
  type WoodShaderProfile,
} from '../engine/types';
import { buildNormalMapRGBA } from '../engine/reliefEngine';
import { toolProfileHeightAtRadius } from '../engine/camEngine';

export type CameraPreset = 'iso' | 'top' | 'front' | 'side';

// Register Blender-style AgX medium-high-contrast tone mapping once on Three.js ShaderChunk
// (ported from Relief Forge Lab — keeps Walnut, Cherry, Oak & Sapele rich warm brown instead of ACES orange).
let agxToneMappingInstalled = false;
function ensureAgxToneMapping(): void {
  if (agxToneMappingInstalled) return;
  const placeholder = 'vec3 CustomToneMapping( vec3 color ) { return color; }';
  if (THREE.ShaderChunk.tonemapping_pars_fragment.includes(placeholder)) {
    THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
      placeholder,
      `vec3 CustomToneMapping( vec3 color ) {
        vec3 c = AgXToneMapping( color );
        float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
        c = mix( vec3( l ), c, 1.12 );
        c = clamp( c, 0.0, 1.0 );
        c = c * c * ( 3.0 - 2.0 * c ) * 0.35 + c * 0.65;
        return c;
      }`,
    );
  }
  agxToneMappingInstalled = true;
}

// 3D volumetric "carved-through-a-log" wood shader (ported from Relief Forge Lab).
// Evaluates cylindrical growth rings, early/late wood, chatoyant figure, and anti-aliased vessel pores
// in real millimeter space (vRfP = (x, y, z)), so carved slopes & trenches cut genuinely through inner rings!
const RF_WOOD_GLSL = `
varying vec3 vRfP;
uniform vec3 uWA;
uniform vec3 uWB;
uniform vec3 uWP;
uniform float uRing;
uniform float uPorous;
uniform float uFig;
uniform float uPoreAmt;
uniform float uGrainX;
float rfH3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float rfN3(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(rfH3(i), rfH3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(rfH3(i + vec3(0.0, 1.0, 0.0)), rfH3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
    mix(mix(rfH3(i + vec3(0.0, 0.0, 1.0)), rfH3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(rfH3(i + vec3(0.0, 1.0, 1.0)), rfH3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
    f.z
  );
}
float rfFbm(vec3 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) {
    s += a * rfN3(p);
    p = p * 2.03 + 17.1;
    a *= 0.5;
  }
  return s / 0.875;
}
vec3 rfBumpN(vec3 sp, vec3 n, vec2 dH, float fd) {
  vec3 sx = normalize(dFdx(sp)), sy = normalize(dFdy(sp));
  vec3 r1 = cross(sy, n), r2 = cross(n, sx);
  float det = dot(sx, r1) * fd;
  return normalize(abs(det) * n - sign(det) * (dH.x * r1 + dH.y * r2));
}
`;

function attachVolumetricWoodShader(
  mat: THREE.MeshPhysicalMaterial,
  wood: WoodShaderProfile,
  grainAlongX: boolean,
): void {
  const uniforms = {
    uWA: { value: new THREE.Color(wood.a) },
    uWB: { value: new THREE.Color(wood.b) },
    uWP: { value: new THREE.Color(wood.p) },
    uRing: { value: wood.ring },
    uPorous: { value: wood.porous },
    uFig: { value: wood.fig },
    uPoreAmt: { value: wood.pore },
    uGrainX: { value: grainAlongX ? 1.0 : 0.0 },
  };
  mat.customProgramCacheKey = () => 'carveforge-rf-wood-v3';
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    // CarveForge board lies in X-Z with carve height along +Y; map to Relief Forge Lab's (x, y, z) board space
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vRfP;')
      .replace(
        '#include <worldpos_vertex>',
        '#include <worldpos_vertex>\nvec4 rfWp = modelMatrix * vec4(transformed, 1.0);\nvRfP = vec3(rfWp.x, -rfWp.z, rfWp.y);',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${RF_WOOD_GLSL}`)
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        vec3 rfQ = uGrainX > 0.5 ? vec3(-vRfP.y, vRfP.x, vRfP.z) : vRfP;
        float rfWarp = rfFbm(rfQ * vec3(0.03, 0.004, 0.03) + 3.1) - 0.5;
        float rfRad = length(vec2(rfQ.x + 37.0 + rfWarp * 10.0, rfQ.z + 260.0 + rfQ.y * 0.045)) + rfWarp * 4.0;
        float rfT = rfRad / max(0.25, uRing);
        float rfFw = max(fwidth(rfT), 1e-4);
        float rfRi = floor(rfT), rfF = fract(rfT);

        // Analytic anti-aliasing of growth rings: widen transitions by pixel ring footprint (rfFw)
        // and fade smoothly toward analytic ring average before hitting Nyquist (eliminates zoom/pan moire!).
        float rfRingAA = 1.0 - smoothstep(0.22, 0.85, rfFw);
        float rfEdge = min(0.45, max(0.045, rfFw * 1.15));
        float rfLateRaw = smoothstep(max(0.05, 0.42 - rfEdge * 0.5), min(0.95, 0.9 + rfEdge * 0.5), rfF)
                        * (1.0 - smoothstep(1.0 - rfEdge, 1.0, rfF));
        float rfLate = mix(0.28, rfLateRaw, rfRingAA);

        // C1-continuous per-ring color variation across ring boundaries (eliminates hard floor() crawling)
        float rfRingBlend = smoothstep(1.0 - min(0.45, rfEdge * 1.25), 1.0, rfF);
        float rfRingHash = mix(rfH3(vec3(rfRi, 3.0, 7.0)), rfH3(vec3(rfRi + 1.0, 3.0, 7.0)), rfRingBlend);
        float rfRingTone = mix(1.0, 0.9 + 0.2 * rfRingHash, rfRingAA);

        // Frequency-matched Nyquist fading per noise octave — branch-skipped when faded out (~45% cheaper on mid GPUs!)
        float rfPxCross = max(length(fwidth(vec2(rfQ.x, rfQ.z))), fwidth(rfQ.y) * 0.08);
        float rfStreakAA = 1.0 - smoothstep(0.28, 0.78, rfPxCross);
        float rfPoreLoAA = 1.0 - smoothstep(0.08, 0.24, rfPxCross);
        float rfPoreHiAA = 1.0 - smoothstep(0.035, 0.10, rfPxCross);

        float rfFig = rfFbm(rfQ * vec3(0.10, 0.008, 0.10) + 11.0);
        float rfPore = 0.0;
        if (rfPoreLoAA > 0.01) {
          float rfPrLo = mix(0.5, rfN3(rfQ * vec3(4.0, 0.12, 4.0)), rfPoreLoAA);
          float rfPrHi = rfPoreHiAA > 0.01 ? mix(0.5, rfN3(rfQ * vec3(9.0, 0.3, 9.0)), rfPoreHiAA) : 0.5;
          float rfPr = rfPrLo * 0.75 + rfPrHi * 0.25;
          rfPore = smoothstep(0.66, 0.8, rfPr) * rfPoreLoAA * (uPorous > 0.5 ? (1.0 - rfLate) * 1.4 : 1.0);
        }

        float rfStreak = rfStreakAA > 0.01 ? mix(0.5, rfN3(rfQ * vec3(1.1, 0.02, 1.1)), rfStreakAA) : 0.5;
        vec3 rfWc = mix(uWA, uWB, rfLate * 0.75);
        rfWc *= mix(1.0 - 0.28 * uFig, 1.0 + 0.2 * uFig, rfFig)
              * rfRingTone
              * mix(0.9, 1.07, rfStreak);
        diffuseColor.rgb = mix(rfWc, uWP, clamp(rfPore * uPoreAmt, 0.0, 1.0));
        float rfBump = -rfPore * uPoreAmt * 0.55 - rfLate * 0.08 * rfRingAA;`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + rfPore * uPoreAmt * 0.12 - rfLate * 0.03, 0.15, 0.98);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        float rfBumpAmt = 0.36 * mix(0.15, 1.0, rfPoreLoAA) * rfRingAA;
        if (rfBumpAmt > 0.01) {
          normal = rfBumpN(-vViewPosition, normal, vec2(dFdx(rfBump), dFdy(rfBump)) * rfBumpAmt, faceDirection);
        }`,
      );
  };
}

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
  /** Raking studio light azimuth angle in degrees (0..360) for inspecting fine surface finish */
  lightAngleDeg?: number;
  /** Wood finish preset for PBR rendering: 'raw' matte fresh-off-CNC vs 'satin' hand-oiled sheen */
  woodFinish?: 'raw' | 'satin';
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

function downsampleHeightfield(hf: Heightfield, maxDim: number): Heightfield {
  const peak = Math.max(hf.width, hf.height);
  if (peak <= maxDim) return hf;
  const scale = maxDim / peak;
  const nw = Math.max(2, Math.round(hf.width * scale));
  const nh = Math.max(2, Math.round(hf.height * scale));
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const v = y / Math.max(1, nh - 1);
    for (let x = 0; x < nw; x++) {
      const u = x / Math.max(1, nw - 1);
      out[y * nw + x] = sampleFieldNorm(hf, u, v);
    }
  }
  return {
    width: nw,
    height: nh,
    size_x_mm: hf.size_x_mm,
    size_y_mm: hf.size_y_mm,
    data: out,
    bitDepth: hf.bitDepth,
  };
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

const Viewport3DInner: React.FC<Viewport3DProps> = ({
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
  lightAngleDeg = 35,
  woodFinish = 'satin',
}) => {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const keyLightRef = useRef<THREE.DirectionalLight | null>(null);
  const fillLightRef = useRef<THREE.DirectionalLight | null>(null);
  const envRigRef = useRef<{
    rebuild: (angleDeg: number) => void;
    dispose: () => void;
  } | null>(null);

  const stockGroupRef = useRef<THREE.Group | null>(null);
  const toolpathGroupRef = useRef<THREE.Group | null>(null);
  const clampGroupRef = useRef<THREE.Group | null>(null);
  const envGroupRef = useRef<THREE.Group | null>(null);
  const cutterGroupRef = useRef<THREE.Group | null>(null);
  const spinningMeshRef = useRef<THREE.Object3D | null>(null);

  // Refs for ZERO-ALLOCATION in-place true incremental live Z-buffer playback!
  const topGeoRef = useRef<THREE.PlaneGeometry | null>(null);
  const topMatRef = useRef<THREE.MeshPhysicalMaterial | null>(null);
  const finishedNormalMapRef = useRef<THREE.DataTexture | null>(null);
  const finishedColorsRef = useRef<Float32Array | null>(null);
  const blankColorsRef = useRef<Float32Array | null>(null);
  const activeHfRef = useRef<Heightfield | null>(null);
  /** Which heightfield the top mesh currently shows in its finished state (null = mid-replay or freshly built). */
  const meshShowsFinishedRef = useRef<Heightfield | null>(null);
  const isSimulatedRef = useRef<boolean>(false);
  const playbackPlanRef = useRef<{
    w: number;
    h: number;
    totalD: number;
    segs: Array<{
      tpIdx: number;
      ax: number;
      ay: number;
      az: number;
      bx: number;
      by: number;
      bz: number;
      startD: number;
      endD: number;
      isCut: boolean;
      isRough: boolean;
    }>;
    kernels: Array<Array<[number, number, number]>>;
    opWindows: Array<{ startT: number; endT: number }>;
  } | null>(null);
  const simZBufferRef = useRef<{
    w: number;
    h: number;
    data: Float32Array;
    lastDist: number;
    lastSegIdx: number;
  } | null>(null);
  const builtCutterKeyRef = useRef<string>('');
  const requestRenderRef = useRef<((shadowDirty?: boolean) => void) | null>(null);
  const toolpathDrawRefs = useRef<
    Array<{
      cutGeo?: THREE.BufferGeometry;
      cutTotal: number;
      rapidGeo?: THREE.BufferGeometry;
      rapidTotal: number;
      startT: number;
      endT: number;
    }>
  >([]);

  // Initialize Three.js scene once
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#111315');
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      40,
      container.clientWidth / Math.max(1, container.clientHeight),
      0.5,
      5000,
    );
    camera.position.set(55, 225, 215);
    cameraRef.current = camera;

    ensureAgxToneMapping();

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    // Cap pixel ratio at 1.5 (looks razor-sharp on Retina/4K while cutting fragment load by ~44% on mid/integrated GPUs)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // PERF: freeze shadow map updates so orbiting/panning/zooming never re-renders the 2048^2 shadow map!
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    renderer.toneMapping = THREE.CustomToneMapping;
    renderer.toneMappingExposure = 1.05;
    container.appendChild(renderer.domElement);

    // Lightweight procedural studio softbox PMREM environment (ported from Relief Forge Lab):
    // dark room + warm key softbox + cool opposite strip + broad soft frontal fill
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    envScene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(100, 100, 100),
        new THREE.MeshBasicMaterial({ color: new THREE.Color('#141416'), side: THREE.BackSide }),
      ),
    );
    const makePanel = (w: number, h: number, hex: string, mult: number) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(mult), side: THREE.DoubleSide }),
      );
      envScene.add(m);
      return m;
    };
    const envKey = makePanel(38, 26, '#fff0dc', 3.2);
    const envStrip = makePanel(7, 34, '#dde6ff', 1.6);
    const envFront = makePanel(56, 36, '#f2f5ff', 0.7);
    let envRT: THREE.WebGLRenderTarget | null = null;
    let envTimer = 0;
    let envLast = -1e9;
    let lastEnvAngle = NaN;

    const rebuildEnvNow = (angleDeg: number) => {
      lastEnvAngle = angleDeg;
      envLast = performance.now();
      const az = ((angleDeg - 145) * Math.PI) / 180;
      const put = (m: THREE.Mesh, a: number, el: number, d: number) => {
        m.position.set(Math.cos(a) * Math.cos(el) * d, Math.sin(el) * d, Math.sin(a) * Math.cos(el) * d);
        m.lookAt(0, 0, 0);
      };
      put(envKey, az, 0.58, 44);
      put(envStrip, az + Math.PI * 0.85, 0.35, 44);
      put(envFront, az + Math.PI, 0.95, 44);
      const rt = pmrem.fromScene(envScene, 0.02);
      scene.environment = rt.texture;
      if (envRT) envRT.dispose();
      envRT = rt;
      requestRenderRef.current?.(false);
    };

    const rebuildEnvThrottled = (angleDeg: number) => {
      if (Math.abs(angleDeg - lastEnvAngle) < 0.5) return;
      window.clearTimeout(envTimer);
      const wait = 90 - (performance.now() - envLast);
      if (!envRT || wait <= 0) {
        rebuildEnvNow(angleDeg);
      } else {
        envTimer = window.setTimeout(() => rebuildEnvNow(angleDeg), wait);
      }
    };
    rebuildEnvNow(35);
    envRigRef.current = {
      rebuild: rebuildEnvThrottled,
      dispose: () => {
        window.clearTimeout(envTimer);
        if (envRT) envRT.dispose();
        pmrem.dispose();
        envScene.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            obj.geometry.dispose();
            (obj.material as THREE.Material).dispose();
          }
        });
      },
    };

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxDistance = 2400;
    controls.minDistance = 25;
    controlsRef.current = controls;

    // Sculptural raking studio lighting tuned for AgX + PMREM reflections on a horizontal CNC board
    const hemi = new THREE.HemisphereLight('#f2efe9', '#1c1e22', 0.34);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#fff6e8', 2.05);
    keyLight.position.set(-190, 210, 140);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.left = -280;
    keyLight.shadow.camera.right = 280;
    keyLight.shadow.camera.top = 280;
    keyLight.shadow.camera.bottom = -280;
    keyLight.shadow.camera.near = 10;
    keyLight.shadow.camera.far = 900;
    keyLight.shadow.bias = -0.0003;
    keyLight.shadow.normalBias = 0.4;
    scene.add(keyLight);
    keyLightRef.current = keyLight;

    const rimLight = new THREE.DirectionalLight('#d0def5', 0.35);
    rimLight.position.set(220, 120, -160);
    scene.add(rimLight);

    const fillLight = new THREE.DirectionalLight('#f8efe2', 0.25);
    fillLight.position.set(40, 140, 240);
    scene.add(fillLight);
    fillLightRef.current = fillLight;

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

    // On-demand rendering loop: silky 60 FPS during orbit/pan/zoom/damping/Cut Replay, 0% GPU when sitting idle!
    // IMPORTANT: `inFrame` guards against `controls.update()` firing `'change'` synchronously inside `renderFrame`
    // so we ALWAYS schedule at most ONE `requestAnimationFrame` (never duplicate RAFs!).
    let animId = 0;
    let inFrame = false;
    let renderDirty = true;
    let shadowDirty = true;
    let disposed = false;
    // Adaptive resolution: render at ~60% pixel ratio while the view is moving (orbit / pan / zoom / damping),
    // then one full-resolution frame when it settles. The wood shader is per-pixel, so this is most of the cost.
    const fullRatio = Math.min(window.devicePixelRatio, 1.5);
    const motionRatio = Math.max(0.6, fullRatio * 0.6);
    let interacting = false;
    let lowRes = false;
    controls.addEventListener('start', () => {
      interacting = true;
    });
    controls.addEventListener('end', () => {
      interacting = false;
      scheduleFrame();
    });

    const scheduleFrame = () => {
      if (disposed || inFrame || animId) return;
      animId = requestAnimationFrame(renderFrame);
    };

    const renderFrame = () => {
      animId = 0;
      if (disposed) return;
      inFrame = true;
      renderDirty = false;
      const moved = controls.update();
      const cutterSpinning = Boolean(spinningMeshRef.current && cutterGroup.visible);
      if (cutterSpinning && spinningMeshRef.current) {
        spinningMeshRef.current.rotation.y += 0.25;
      }
      if (shadowDirty) {
        renderer.shadowMap.needsUpdate = true;
        shadowDirty = false;
      }
      const wantLow = interacting || moved;
      if (wantLow !== lowRes) {
        lowRes = wantLow;
        renderer.setPixelRatio(lowRes ? motionRatio : fullRatio);
      }
      renderer.render(scene, camera);
      inFrame = false;
      if (moved || renderDirty || cutterSpinning || (lowRes && !interacting)) {
        scheduleFrame();
      }
    };

    const requestRender = (markShadow = false) => {
      if (disposed) return;
      renderDirty = true;
      if (markShadow) shadowDirty = true;
      scheduleFrame();
    };
    requestRenderRef.current = requestRender;
    controls.addEventListener('change', () => {
      // Ignore `'change'` fired synchronously by `controls.update()` inside `renderFrame`;
      // `moved` already tells us whether damping still needs another frame!
      if (!inFrame) requestRender(false);
    });
    requestRender(true);

    const ro = new ResizeObserver(() => {
      if (!container) return;
      const w = container.clientWidth;
      const h = Math.max(1, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender(false);
    });
    ro.observe(container);

    return () => {
      disposed = true;
      requestRenderRef.current = null;
      if (animId) cancelAnimationFrame(animId);
      ro.disconnect();
      disposeGroup(stockGroup);
      disposeGroup(toolpathGroup);
      disposeGroup(clampGroup);
      disposeGroup(envGroup);
      disposeGroup(cutterGroup);
      envRigRef.current?.dispose();
      envRigRef.current = null;
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  const stockRef = useRef(stock);
  stockRef.current = stock;

  // Update raking studio light azimuth & softbox PMREM reflections live without rebuilding geometry
  useEffect(() => {
    const kl = keyLightRef.current;
    if (!kl) return;
    const rad = ((lightAngleDeg - 145) * Math.PI) / 180;
    const radius = 260;
    kl.position.set(Math.cos(rad) * radius, 175, Math.sin(rad) * radius);
    if (fillLightRef.current) {
      fillLightRef.current.position.set(-Math.cos(rad) * radius * 0.7, 130, -Math.sin(rad) * radius * 0.7);
    }
    envRigRef.current?.rebuild(lightAngleDeg);
    requestRenderRef.current?.(true);
  }, [lightAngleDeg]);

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
    requestRenderRef.current?.(false);
  }, [cameraPreset]);

  // Spoilboard grid, machine envelope, 3D Rulers, Plaque Frame & SVG Vector Overlay
  useEffect(() => {
    const grp = envGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);

    const gridSize = Math.max(stock.width_mm, stock.height_mm, 300) * 2.2;
    const grid = new THREE.GridHelper(gridSize, Math.round(gridSize / 20), '#2d3138', '#1b1e23');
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
      const { ox, oy, iw, ih } = computeSvgBoardRect(
        svgOverlay.doc,
        stock.width_mm,
        stock.height_mm,
        svgOverlay.marginMm,
      );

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
        stencilMesh.position.set(
          -stock.width_mm * 0.5 + ox + iw * 0.5,
          0.32,
          stock.height_mm * 0.5 - (oy + ih * 0.5),
        );
        grp.add(stencilMesh);
      }

      const segs: number[] = [];
      for (const poly of svgOverlay.doc.polylines) {
        for (let i = 1; i < poly.points.length; i++) {
          const [ax, ay] = poly.points[i - 1];
          const [bx, by] = poly.points[i];
          const wx1 = -stock.width_mm * 0.5 + ox + ax * iw;
          const wz1 = stock.height_mm * 0.5 - (oy + ay * ih);
          const wx2 = -stock.width_mm * 0.5 + ox + bx * iw;
          const wz2 = stock.height_mm * 0.5 - (oy + by * ih);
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
    requestRenderRef.current?.(false);
  }, [stock.width_mm, stock.height_mm, stock.thickness_mm, stock.origin, machine.travel_x_mm, machine.travel_y_mm, showRulers, unit, boardMarginMm, svgOverlay, simulatedSurface, showToolpaths]);

  // Build Solid 3D Carved Stock Mesh ONCE per relief/material/shader change (NEVER rebuilt during simProgress playback!)
  useEffect(() => {
    const grp = stockGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);

    const rawHf = simulatedSurface ?? targetRelief;
    // Cap 3D geometry mesh at 384px (~290k tris, silky 60 FPS on mid/integrated GPUs) while feeding full-res Z-map into the normal map!
    const activeHf = downsampleHeightfield(rawHf, 384);
    activeHfRef.current = activeHf;
    meshShowsFinishedRef.current = null;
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
    const blankColors = new Float32Array(pos.count * 3);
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
        let br = baseR;
        let bg = baseG;
        let bb = baseB;

        if (shaderMode === 'clay') {
          const ao = 0.72 + 0.28 * Math.max(0, 1 + zVal / (zSpan * 1.12));
          r = 0.87 * ao;
          g = 0.82 * ao;
          b = 0.76 * ao;
          br = 0.87;
          bg = 0.82;
          bb = 0.76;
        } else if (shaderMode === 'material') {
          if (material.woodShader) {
            // 3D volumetric wood shader computes real cylindrical log rings & pores per fragment;
            // vertex colors carry pure depth ambient-occlusion tint ([1,1,1] on flat uncut wood!).
            const ao = 0.76 + 0.24 * Math.max(0, 1 + zVal / (zSpan * 1.15));
            r = ao;
            g = ao;
            b = ao;
            br = 1.0;
            bg = 1.0;
            bb = 1.0;
          } else if (material.category === 'Wood') {
            const warp = Math.sin(uNorm * 4.5 + vNorm * 1.8) * 0.35 + Math.sin(uNorm * 13 + zVal * 0.22) * 0.12;
            const ring = Math.sin((vNorm * 18 + warp) * Math.PI) * 0.5 + 0.5;
            const microFiber = Math.sin(vNorm * 190 + uNorm * 11) * 0.04;
            const mix = Math.min(1, Math.max(0, ring * 0.16 + microFiber));
            const ao = 0.72 + 0.28 * Math.max(0, 1 + zVal / (zSpan * 1.12));
            r = (baseR * (1 - mix) + grainR * mix) * ao;
            g = (baseG * (1 - mix) + grainG * mix) * ao;
            b = (baseB * (1 - mix) + grainB * mix) * ao;

            const bWarp = Math.sin(uNorm * 4.5 + vNorm * 1.8) * 0.35 + Math.sin(uNorm * 13) * 0.12;
            const bRing = Math.sin((vNorm * 18 + bWarp) * Math.PI) * 0.5 + 0.5;
            const bMix = Math.min(1, Math.max(0, bRing * 0.16 + microFiber));
            br = baseR * (1 - bMix) + grainR * bMix;
            bg = baseG * (1 - bMix) + grainG * bMix;
            bb = baseB * (1 - bMix) + grainB * bMix;
          } else {
            const ao = 0.82 + 0.18 * Math.max(0, 1 + zVal / (zSpan * 1.18));
            r = baseR * ao;
            g = baseG * ao;
            b = baseB * ao;
          }
        } else if (shaderMode === 'heatmap') {
          const norm = 1 + zVal / zSpan;
          [r, g, b] = heatColor(norm);
          [br, bg, bb] = heatColor(1);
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
          br = 0.32; bg = 0.35; bb = 0.4;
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
          br = 0.12; bg = 0.78; bb = 0.65;
        }

        colors[vIdx * 3] = r;
        colors[vIdx * 3 + 1] = g;
        colors[vIdx * 3 + 2] = b;
        blankColors[vIdx * 3] = br;
        blankColors[vIdx * 3 + 1] = bg;
        blankColors[vIdx * 3 + 2] = bb;
      }
    }

    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colors), 3));
    geo.computeVertexNormals();
    topGeoRef.current = geo;
    finishedColorsRef.current = colors;
    blankColorsRef.current = blankColors;

    let normalMap: THREE.DataTexture | null = null;
    const normSrc = simulatedSurface
      ? Math.max(simulatedSurface.width, simulatedSurface.height) >= 400
        ? simulatedSurface
        : null
      : normalSourceRelief ?? null;
    if (normSrc && (shaderMode === 'material' || shaderMode === 'clay')) {
      // High-res pure-G-code simulated surfaces (>= 700px) use the 5x5 Gaussian-derivative filter so 0.15mm grid
      // vs 0.13mm stepover beat-frequency stipple & stamping micro-dimples stay silky smooth on faces/cheeks!
      const denoiseSim = simulatedSurface !== null && Math.max(normSrc.width, normSrc.height) >= 700;
      const rgba = buildNormalMapRGBA(normSrc, denoiseSim);
      normalMap = new THREE.DataTexture(
        rgba,
        normSrc.width,
        normSrc.height,
        THREE.RGBAFormat,
      );
      normalMap.flipY = false;
      normalMap.magFilter = THREE.LinearFilter;
      normalMap.minFilter = THREE.LinearMipmapLinearFilter;
      normalMap.anisotropy = 8;
      normalMap.generateMipmaps = true;
      normalMap.needsUpdate = true;
    }

    const useVolWood = shaderMode === 'material' && Boolean(material.woodShader);
    const wSpec = material.woodShader;
    const isSatin = woodFinish === 'satin';
    const matRough =
      shaderMode === 'clay'
        ? 0.72
        : shaderMode === 'material'
          ? useVolWood && wSpec
            ? isSatin
              ? Math.max(0.42, material.roughness - 0.12)
              : material.roughness
            : material.roughness
          : 0.48;
    const matMetal = shaderMode === 'material' ? material.metalness : 0.04;
    const matCoat =
      shaderMode === 'material'
        ? useVolWood && wSpec
          ? isSatin
            ? (wSpec.satinCoat ?? 0.32) * 0.7
            : 0
          : material.id === 'acrylic'
            ? 0.75
            : 0
        : 0;
    const matCoatRough =
      useVolWood && wSpec
        ? Math.max(0.38, 1 - (wSpec.satinGloss ?? 0.62))
        : material.id === 'acrylic'
          ? 0.08
          : 0.38;
    const matSheen = useVolWood && wSpec && isSatin ? (wSpec.satinSheen ?? 0.12) * 0.85 : 0;
    const matEnv =
      shaderMode === 'material'
        ? material.category === 'Metal'
          ? 1.1
          : useVolWood
            ? isSatin
              ? 0.44
              : 0.28
            : 0.55
        : 0.35;

    const mat = new THREE.MeshPhysicalMaterial({
      vertexColors: true,
      normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughness: matRough,
      metalness: matMetal,
      clearcoat: matCoat,
      clearcoatRoughness: matCoatRough,
      sheen: matSheen,
      sheenRoughness: 0.48,
      sheenColor: new THREE.Color(material.color_hex).lerp(new THREE.Color('#ffffff'), 0.35),
      envMapIntensity: matEnv,
      side: THREE.DoubleSide,
    });
    const grainAlongX = sx >= sy;
    if (useVolWood && wSpec) {
      attachVolumetricWoodShader(mat, wSpec, grainAlongX);
    }
    topMatRef.current = mat;
    finishedNormalMapRef.current = normalMap;
    const topMesh = new THREE.Mesh(geo, mat);
    topMesh.castShadow = true;
    topMesh.receiveShadow = true;
    grp.add(topMesh);

    // Solid side-block base underneath the relief surface — shares the 3D volumetric wood grain seamlessly!
    const sideMat = new THREE.MeshPhysicalMaterial({
      color:
        useVolWood
          ? '#ffffff'
          : shaderMode === 'clay'
            ? '#a89f94'
            : shaderMode === 'material'
              ? material.grain_hex
              : '#1e293b',
      roughness: useVolWood ? Math.min(0.85, matRough + 0.1) : 0.75,
      metalness: shaderMode === 'material' ? material.metalness * 0.7 : 0.05,
      clearcoat: useVolWood && isSatin ? matCoat * 0.6 : 0,
      clearcoatRoughness: matCoatRough,
      envMapIntensity: matEnv * 0.8,
    });
    if (useVolWood && wSpec) {
      attachVolumetricWoodShader(sideMat, wSpec, grainAlongX);
    }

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
    requestRenderRef.current?.(true);
  }, [stock, material, targetRelief, normalSourceRelief, simulatedSurface, shaderMode, woodFinish]);

  // Helper to build the 3D spinning cutter mesh for any given Tool (swaps dynamically between rough & finish bits!)
  const rebuildCutterMesh = (tool: Tool) => {
    const grp = cutterGroupRef.current;
    if (!grp) return;
    const key = `${tool.id}:${tool.diameter_mm}:${tool.flute_length_mm}:${JSON.stringify(tool.kind)}:${showCutter}`;
    if (builtCutterKeyRef.current === key) return;
    builtCutterKeyRef.current = key;
    disposeGroup(grp);
    grp.visible = showCutter;
    if (!showCutter) return;

    const spinGroup = new THREE.Group();
    const shankR = Math.max(1.5, tool.diameter_mm * 0.5);
    const fluteH = Math.max(12, tool.flute_length_mm);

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

    if (tool.kind.kind === 'tapered_ball_nose') {
      const tipR = Math.max(0.5, tool.kind.tip_radius_mm);
      const cone = new THREE.Mesh(new THREE.CylinderGeometry(shankR, tipR, fluteH, 20), metalMat);
      cone.position.y = fluteH * 0.5 + tipR;
      const tip = new THREE.Mesh(new THREE.SphereGeometry(tipR, 14, 14), metalMat);
      tip.position.y = tipR;
      spinGroup.add(cone, tip);
    } else if (tool.kind.kind === 'ball_nose') {
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(shankR, shankR, fluteH, 20), metalMat);
      cyl.position.y = fluteH * 0.5 + shankR;
      const tip = new THREE.Mesh(new THREE.SphereGeometry(shankR, 16, 16), metalMat);
      tip.position.y = shankR;
      spinGroup.add(cyl, tip);
    } else if (tool.kind.kind === 'v_bit') {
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
  };

  // Build distance-parameterized PlaybackPlan & precomputed exact tool kernels ONCE per CAM/surface change.
  // Single source of truth: cutter (x,y,z), incremental Z-buffer carving, and toolpath lines stay 100% locked!
  useEffect(() => {
    const activeHf = activeHfRef.current;
    if (!activeHf || !isSimulatedRef.current || toolpaths.length === 0) {
      playbackPlanRef.current = null;
      simZBufferRef.current = null;
      return;
    }
    const w = activeHf.width;
    const h = activeHf.height;
    const sx = Math.max(1e-4, stock.width_mm);
    const sy = Math.max(1e-4, stock.height_mm);
    const cellX = sx / Math.max(1, w - 1);
    const cellY = sy / Math.max(1, h - 1);

    const segs: NonNullable<typeof playbackPlanRef.current>['segs'] = [];
    const kernels: Array<Array<[number, number, number]>> = [];
    const opStartD: number[] = [];
    const opEndD: number[] = [];
    let cumD = 0;

    for (let tpIdx = 0; tpIdx < toolpaths.length; tpIdx++) {
      const tp = toolpaths[tpIdx];
      const isRough = tp.operation === '3d_roughing';
      opStartD.push(cumD);

      // Build exact physical tool profile kernel for this pass
      const baseR = tp.tool.diameter_mm * 0.5;
      const effR = isRough ? baseR : Math.max(baseR, 0.9);
      const rx = Math.max(1, Math.ceil(effR / cellX));
      const ry = Math.max(1, Math.ceil(effR / cellY));
      const kern: Array<[number, number, number]> = [];
      for (let oy = -ry; oy <= ry; oy++) {
        for (let ox = -rx; ox <= rx; ox++) {
          const dist = Math.hypot(ox * cellX, oy * cellY);
          const kh = toolProfileHeightAtRadius(tp.tool, dist);
          if (kh !== null) {
            kern.push([ox, oy, kh]);
          } else if (!isRough && dist <= effR) {
            // Ensure preview finishing stride (~0.8mm) cleanly reveals the finished surface without thin gaps
            kern.push([ox, oy, 0]);
          }
        }
      }
      if (kern.length === 0) kern.push([0, 0, 0]);
      kernels.push(kern);

      const moves = tp.moves;
      for (let i = 1; i < moves.length; i++) {
        const a = moves[i - 1];
        const b = moves[i];
        const isCut = b.kind === 'cut' || b.kind === 'plunge';
        const rawLen = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
        if (rawLen < 1e-5) continue;
        // Rapids move ~3x faster than cuts in real life
        const weightedLen = isCut ? rawLen : rawLen * 0.32;
        const startD = cumD;
        cumD += weightedLen;
        segs.push({
          tpIdx,
          ax: a.x,
          ay: a.y,
          az: a.z,
          bx: b.x,
          by: b.y,
          bz: b.z,
          startD,
          endD: cumD,
          isCut,
          isRough,
        });
      }
      opEndD.push(cumD);
    }

    const totalD = Math.max(1e-4, cumD);
    const opWindows = opStartD.map((sd, i) => ({
      startT: sd / totalD,
      endT: opEndD[i] / totalD,
    }));

    playbackPlanRef.current = { w, h, totalD, segs, kernels, opWindows };
    simZBufferRef.current = {
      w,
      h,
      data: new Float32Array(w * h),
      lastDist: 0,
      lastSegIdx: 0,
    };
  }, [toolpaths, simulatedSurface, targetRelief, stock.width_mm, stock.height_mm]);

  // TRUE INCREMENTAL REAL-TIME MATERIAL REMOVAL PLAYBACK!
  // Stamps the exact spinning bit profile millimeter-by-millimeter right underneath the toolhead at 60 FPS!
  useEffect(() => {
    const geo = topGeoRef.current;
    const activeHf = activeHfRef.current;
    const plan = playbackPlanRef.current;
    const zbuf = simZBufferRef.current;
    const isSim = isSimulatedRef.current;

    // 1. Determine exact interpolated cutter (x, y, z) & active tool from the single distance timeline
    let headPos: [number, number, number] | null = null;
    let headTool: Tool = activeTool;

    if (geo && activeHf) {
      const w = activeHf.width;
      const h = activeHf.height;
      const pos = geo.attributes.position as THREE.BufferAttribute;
      const colAttr = geo.attributes.color as THREE.BufferAttribute | undefined;
      const colArr = colAttr ? (colAttr.array as Float32Array) : null;
      const finCols = finishedColorsRef.current;
      const blkCols = blankColorsRef.current;
      const topMat = topMatRef.current;
      const isReplaying = isSim && simProgress < 0.999;

      // Never paint the finished Pure-G-Code normal map as a ghost "skin" on top of uncut wood during Cut Replay!
      if (topMat) {
        const wantMap = isReplaying ? null : finishedNormalMapRef.current;
        if (topMat.normalMap !== wantMap) {
          topMat.normalMap = wantMap;
          topMat.needsUpdate = true;
        }
      }

      if (!isSim || simProgress >= 0.999 || !plan || !zbuf || plan.w !== w || plan.h !== h || plan.segs.length === 0) {
        // Already showing the finished surface of this mesh (e.g. only the head moved): skip ~150k vertex writes,
        // the normal recompute and the shadow-map redraw.
        const alreadyFinished = meshShowsFinishedRef.current === activeHf;
        if (!alreadyFinished) {
        meshShowsFinishedRef.current = activeHf;
        for (let y = 0; y < h; y++) {
          const hfY = h - 1 - y;
          const rowOff = hfY * w;
          const vRow = y * w;
          for (let x = 0; x < w; x++) {
            pos.setY(vRow + x, activeHf.data[rowOff + x]);
          }
        }
        if (colArr && finCols && colArr.length === finCols.length) {
          colArr.set(finCols);
          colAttr!.needsUpdate = true;
        }
        pos.needsUpdate = true;
        geo.computeVertexNormals();
        }
        if (plan && plan.segs.length > 0) {
          const lastSeg = plan.segs[plan.segs.length - 1];
          headPos = [lastSeg.bx, lastSeg.by, lastSeg.bz];
          headTool = toolpaths[lastSeg.tpIdx]?.tool ?? activeTool;
        }
      } else if (simProgress <= 0.001) {
        meshShowsFinishedRef.current = null;
        zbuf.data.fill(0);
        zbuf.lastDist = 0;
        zbuf.lastSegIdx = 0;
        for (let i = 0; i < w * h; i++) pos.setY(i, 0);
        if (colArr && blkCols && colArr.length === blkCols.length) {
          colArr.set(blkCols);
          colAttr!.needsUpdate = true;
        }
        pos.needsUpdate = true;
        geo.computeVertexNormals();
        const firstSeg = plan.segs[0];
        headPos = [firstSeg.ax, firstSeg.ay, firstSeg.az];
        headTool = toolpaths[firstSeg.tpIdx]?.tool ?? activeTool;
      } else {
        meshShowsFinishedRef.current = null;
        const targetDist = simProgress * plan.totalD;
        // Scrubbed backward: reset Z-buffer and fast-forward cleanly from 0 -> targetDist
        if (targetDist < zbuf.lastDist - 1e-4) {
          zbuf.data.fill(0);
          zbuf.lastDist = 0;
          zbuf.lastSegIdx = 0;
        }

        const sx = Math.max(1e-4, stock.width_mm);
        const sy = Math.max(1e-4, stock.height_mm);
        const cellX = sx / Math.max(1, w - 1);
        const cellY = sy / Math.max(1, h - 1);
        const stepMm = Math.max(Math.min(cellX, cellY) * 0.75, 0.35);
        const data = zbuf.data;
        const targetData = activeHf.data;

        let si = zbuf.lastSegIdx;
        const segs = plan.segs;
        while (si < segs.length && segs[si].startD <= targetDist) {
          const seg = segs[si];
          const segLen = Math.max(1e-6, seg.endD - seg.startD);
          const f0 = Math.max(0, Math.min(1, (zbuf.lastDist - seg.startD) / segLen));
          const f1 = Math.max(0, Math.min(1, (targetDist - seg.startD) / segLen));

          if (seg.isCut && f1 > f0 && (seg.az < 0 || seg.bz < 0)) {
            const x0 = seg.ax + (seg.bx - seg.ax) * f0;
            const y0 = seg.ay + (seg.by - seg.ay) * f0;
            const z0 = seg.az + (seg.bz - seg.az) * f0;
            const x1 = seg.ax + (seg.bx - seg.ax) * f1;
            const y1 = seg.ay + (seg.by - seg.ay) * f1;
            const z1 = seg.az + (seg.bz - seg.az) * f1;
            const subLen = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
            const steps = Math.max(1, Math.ceil(subLen / stepMm));
            const kern = plan.kernels[seg.tpIdx];

            for (let s = 0; s <= steps; s++) {
              const t = s / steps;
              const x = x0 + (x1 - x0) * t;
              const y = y0 + (y1 - y0) * t;
              const z = z0 + (z1 - z0) * t;
              if (z >= 0) continue;

              const gx = Math.round((x / sx) * (w - 1));
              const gy = Math.round((y / sy) * (h - 1));
              for (let k = 0; k < kern.length; k++) {
                const [ox, oy, kh] = kern[k];
                const cx = gx + ox;
                const cy = gy + oy;
                if (cx < 0 || cx >= w || cy < 0 || cy >= h) continue;
                const idx = cy * w + cx;
                let cand = z + kh;
                if (!seg.isRough) {
                  // Finishing reveals the exact sculpted/Pure-G-Code final height right underneath the bit!
                  cand = Math.max(targetData[idx], Math.min(cand, targetData[idx]));
                } else {
                  // Never dip below the final carved surface due to discrete mesh rounding
                  cand = Math.max(targetData[idx], cand);
                }
                if (cand < data[idx]) data[idx] = cand;
              }
            }
          }

          if (seg.endD > targetDist) {
            // Bit is currently mid-segment at exact interpolated (x, y, z)!
            headPos = [
              seg.ax + (seg.bx - seg.ax) * f1,
              seg.ay + (seg.by - seg.ay) * f1,
              seg.az + (seg.bz - seg.az) * f1,
            ];
            headTool = toolpaths[seg.tpIdx]?.tool ?? activeTool;
            break;
          }
          si++;
        }

        zbuf.lastDist = targetDist;
        zbuf.lastSegIdx = Math.min(si, segs.length - 1);
        if (!headPos && segs.length > 0) {
          const lastSeg = segs[Math.min(si, segs.length - 1)];
          headPos = [lastSeg.bx, lastSeg.by, lastSeg.bz];
          headTool = toolpaths[lastSeg.tpIdx]?.tool ?? activeTool;
        }

        for (let y = 0; y < h; y++) {
          const hfY = h - 1 - y;
          const rowOff = hfY * w;
          const vRow = y * w;
          for (let x = 0; x < w; x++) {
            const zCur = data[rowOff + x];
            const vIdx = vRow + x;
            pos.setY(vIdx, zCur);
            if (colArr && finCols && blkCols) {
              const targetZ = targetData[rowOff + x];
              const carvedFrac = targetZ < -0.02 ? Math.min(1, Math.max(0, zCur / targetZ)) : 0;
              const c3 = vIdx * 3;
              colArr[c3] = blkCols[c3] + (finCols[c3] - blkCols[c3]) * carvedFrac;
              colArr[c3 + 1] = blkCols[c3 + 1] + (finCols[c3 + 1] - blkCols[c3 + 1]) * carvedFrac;
              colArr[c3 + 2] = blkCols[c3 + 2] + (finCols[c3 + 2] - blkCols[c3 + 2]) * carvedFrac;
            }
          }
        }
        if (colAttr) colAttr.needsUpdate = true;
        pos.needsUpdate = true;
        geo.computeVertexNormals();
      }
    }

    // 2. Position & match the 3D spinning cutter mesh to the exact same sub-millimeter point!
    rebuildCutterMesh(headTool);
    const cutterGrp = cutterGroupRef.current;
    if (cutterGrp) {
      if (liveHeadPos) {
        cutterGrp.position.set(
          -stock.width_mm * 0.5 + liveHeadPos[0],
          liveHeadPos[2],
          stock.height_mm * 0.5 - liveHeadPos[1],
        );
      } else if (headPos) {
        cutterGrp.position.set(
          -stock.width_mm * 0.5 + headPos[0],
          headPos[2],
          stock.height_mm * 0.5 - headPos[1],
        );
      } else {
        cutterGrp.position.set(-stock.width_mm * 0.5, stock.safe_z_mm, stock.height_mm * 0.5);
      }
    }

    // 3. Update each toolpath's drawRange in lock-step with the exact distance windows [startT, endT]!
    for (let i = 0; i < toolpathDrawRefs.current.length; i++) {
      const ref = toolpathDrawRefs.current[i];
      const win = plan?.opWindows[i];
      const startT = win ? win.startT : ref.startT;
      const endT = win ? win.endT : ref.endT;
      const span = Math.max(1e-6, endT - startT);
      const localP = simProgress <= 0.001 ? 0 : Math.min(1, Math.max(0, (simProgress - startT) / span));
      if (ref.cutGeo) {
        const count = localP <= 0 ? 0 : Math.floor((ref.cutTotal / 2) * localP) * 2;
        ref.cutGeo.setDrawRange(0, count);
      }
      if (ref.rapidGeo) {
        const count = localP <= 0 ? 0 : Math.floor((ref.rapidTotal / 2) * localP) * 2;
        ref.rapidGeo.setDrawRange(0, count);
      }
    }
    requestRenderRef.current?.(true);
  }, [
    simProgress,
    simulatedSurface,
    targetRelief,
    shaderMode,
    toolpaths,
    activeTool,
    showCutter,
    liveHeadPos,
    stock.width_mm,
    stock.height_mm,
    stock.safe_z_mm,
  ]);

  // Clamp Keep-Out 3D Boxes
  useEffect(() => {
    const grp = clampGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);
    if (!showClamps) {
      requestRenderRef.current?.(false);
      return;
    }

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
    requestRenderRef.current?.(false);
  }, [clamps, showClamps, stock.width_mm, stock.height_mm]);

  // Build 3D Toolpath Geometry ONCE per CAM change (drawRange updates in O(1) during playback!)
  useEffect(() => {
    const grp = toolpathGroupRef.current;
    if (!grp) return;
    disposeGroup(grp);
    toolpathDrawRefs.current = [];
    if (!showToolpaths || toolpaths.length === 0) {
      requestRenderRef.current?.(false);
      return;
    }

    const to3 = (x: number, y: number, z: number): [number, number, number] => [
      -stock.width_mm * 0.5 + x,
      z + 0.15,
      stock.height_mm * 0.5 - y,
    ];

    const totalMoveCount = Math.max(1, toolpaths.reduce((acc, tp) => acc + tp.moves.length, 0));
    let moveCursor = 0;

    for (const tp of toolpaths) {
      const startT = moveCursor / totalMoveCount;
      moveCursor += tp.moves.length;
      const endT = moveCursor / totalMoveCount;
      const span = Math.max(1e-6, endT - startT);
      const localP = simProgress <= 0.001 ? 0 : Math.min(1, Math.max(0, (simProgress - startT) / span));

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
        startT: number;
        endT: number;
      } = { cutTotal: cutPositions.length / 3, rapidTotal: rapidPositions.length / 3, startT, endT };

      if (cutPositions.length > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(cutPositions, 3));
        geo.setAttribute('color', new THREE.Float32BufferAttribute(cutColors, 3));
        const count = localP <= 0 ? 0 : Math.floor((drawRef.cutTotal / 2) * localP) * 2;
        geo.setDrawRange(0, count);
        const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.72 });
        grp.add(new THREE.LineSegments(geo, mat));
        drawRef.cutGeo = geo;
      }
      if (rapidPositions.length > 0) {
        const rGeo = new THREE.BufferGeometry();
        rGeo.setAttribute('position', new THREE.Float32BufferAttribute(rapidPositions, 3));
        const count = localP <= 0 ? 0 : Math.floor((drawRef.rapidTotal / 2) * localP) * 2;
        rGeo.setDrawRange(0, count);
        const rMat = new THREE.LineBasicMaterial({ color: '#f59e0b', transparent: true, opacity: 0.14 });
        grp.add(new THREE.LineSegments(rGeo, rMat));
        drawRef.rapidGeo = rGeo;
      }
      toolpathDrawRefs.current.push(drawRef);
    }
    requestRenderRef.current?.(false);
  }, [toolpaths, showToolpaths, stock.width_mm, stock.height_mm]);

  return <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />;
};

/** Memoised: the app re-renders on every machine status update, the 3D scene only needs to when its inputs change. */
export const Viewport3D = React.memo(Viewport3DInner);
