import {
  postProcessGcode,
  postProcessPerToolFiles,
  runCamPipeline,
  type CamPipelineConfig,
  type CamPipelineResult,
} from './camEngine';
import type { ClampZone, Heightfield, MachineProfile, PostDialect, Stock } from './types';
import type { CamWorkerRequest, CamWorkerResponse } from './camWorker';

export interface ProductionCamOptions {
  relief: Heightfield;
  stock: Stock;
  machine: MachineProfile;
  clamps: ClampZone[];
  cfg: CamPipelineConfig;
  projectName: string;
  dialect: PostDialect;
  includePerToolFiles?: boolean;
  includeCombinedGcode?: boolean;
}

export interface ProductionCamOutput {
  prod: CamPipelineResult;
  perToolFiles?: ReturnType<typeof postProcessPerToolFiles>;
  combinedGcode?: string;
}

export class CamCancelledError extends Error {
  constructor() {
    super('CAM calculation superseded by newer change');
    this.name = 'CamCancelledError';
  }
}

interface WorkerLane {
  worker: Worker | null;
  pending: Map<number, { resolve: (out: ProductionCamOutput) => void; reject: (err: Error) => void }>;
}

let nextId = 1;

function createLane(): WorkerLane {
  return { worker: null, pending: new Map() };
}

const exportLane = createLane();
const previewLane = createLane();
const interactiveLane = createLane();

function cancelLane(lane: WorkerLane): void {
  if (lane.pending.size === 0) return;
  const err = new CamCancelledError();
  for (const [, entry] of lane.pending) entry.reject(err);
  lane.pending.clear();
  if (lane.worker) {
    lane.worker.terminate();
    lane.worker = null;
  }
}

function getLaneWorker(lane: WorkerLane): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!lane.worker) {
    const w = new Worker(new URL('./camWorker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<CamWorkerResponse>) => {
      const msg = ev.data;
      const entry = lane.pending.get(msg.id);
      if (!entry) return;
      lane.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve({
          prod: msg.prod,
          perToolFiles: msg.perToolFiles,
          combinedGcode: msg.combinedGcode,
        });
      } else {
        entry.reject(new Error(msg.error));
      }
    };
    w.onerror = (ev) => {
      const err = new Error(ev.message || 'CAM worker failed');
      for (const [, entry] of lane.pending) entry.reject(err);
      lane.pending.clear();
      w.terminate();
      if (lane.worker === w) lane.worker = null;
    };
    lane.worker = w;
  }
  return lane.worker;
}

function runOnLane(
  lane: WorkerLane,
  opts: ProductionCamOptions,
  preempt: boolean,
): Promise<ProductionCamOutput> {
  if (preempt) cancelLane(lane);
  const worker = getLaneWorker(lane);
  if (!worker) {
    const prod = runCamPipeline(opts.relief, opts.stock, opts.machine, opts.clamps, opts.cfg);
    return Promise.resolve({
      prod,
      perToolFiles: opts.includePerToolFiles
        ? postProcessPerToolFiles(opts.projectName, prod.toolpaths, opts.stock, opts.dialect, opts.machine)
        : undefined,
      combinedGcode: opts.includeCombinedGcode
        ? postProcessGcode(opts.projectName, prod.toolpaths, opts.stock, opts.dialect, opts.machine)
        : undefined,
    });
  }
  const id = nextId++;
  return new Promise<ProductionCamOutput>((resolve, reject) => {
    lane.pending.set(id, { resolve, reject });
    const req: CamWorkerRequest = { id, ...opts };
    worker.postMessage(req);
  });
}

/** Immediately terminates any in-flight interactive CAM calculation so a newer user choice runs right away. */
export function cancelInteractiveCam(): void {
  cancelLane(interactiveLane);
}

/** Immediately terminates any in-flight Tab 3 preview CAM calculation when settings change. */
export function cancelPreviewCam(): void {
  cancelLane(previewLane);
}

/**
 * Runs full-resolution production CAM + G-code generation off the main UI thread in a dedicated Web Worker
 * (for Export G-Code & Start Carving — never interrupted by preview cancellations).
 */
export async function runProductionCamAsync(opts: ProductionCamOptions): Promise<ProductionCamOutput> {
  return runOnLane(
    exportLane,
    { ...opts, cfg: { ...opts.cfg, fullResProduction: true, skipFinalSurfaceSim: true } },
    false,
  );
}

/**
 * Runs full-resolution production CAM for Tab 3's Pure G-Code preview in its own preemptible worker:
 * if the user edits anything or switches modes, the old calculation is terminated immediately.
 */
export async function runPreviewProductionCamAsync(opts: ProductionCamOptions): Promise<ProductionCamOutput> {
  return runOnLane(
    previewLane,
    { ...opts, cfg: { ...opts.cfg, fullResProduction: true, skipFinalSurfaceSim: true } },
    true,
  );
}

/**
 * Runs interactive preview CAM off the main UI thread in a preemptible Web Worker:
 * starting a newer calculation immediately terminates any slow previous job instead of queuing behind it!
 */
export async function runInteractiveCamAsync(opts: {
  relief: Heightfield;
  stock: Stock;
  machine: MachineProfile;
  clamps: ClampZone[];
  cfg: CamPipelineConfig;
}): Promise<CamPipelineResult> {
  const out = await runOnLane(
    interactiveLane,
    {
      ...opts,
      projectName: '',
      dialect: 'grbl',
      includePerToolFiles: false,
      includeCombinedGcode: false,
    },
    true,
  );
  return out.prod;
}
