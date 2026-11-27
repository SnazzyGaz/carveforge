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

let sharedWorker: Worker | null = null;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (out: ProductionCamOutput) => void; reject: (err: Error) => void }
>();

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL('./camWorker.ts', import.meta.url), { type: 'module' });
    sharedWorker.onmessage = (ev: MessageEvent<CamWorkerResponse>) => {
      const msg = ev.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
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
    sharedWorker.onerror = (ev) => {
      const err = new Error(ev.message || 'CAM worker failed');
      for (const [, entry] of pending) entry.reject(err);
      pending.clear();
      sharedWorker?.terminate();
      sharedWorker = null;
    };
  }
  return sharedWorker;
}

/**
 * Runs full-resolution production CAM + G-code generation off the main UI thread in a Web Worker
 * so Museum (1024px) previews, exports, and Start Carving never lock up the browser tab.
 */
export async function runProductionCamAsync(opts: ProductionCamOptions): Promise<ProductionCamOutput> {
  const worker = getWorker();
  if (!worker) {
    const prod = runCamPipeline(opts.relief, opts.stock, opts.machine, opts.clamps, {
      ...opts.cfg,
      fullResProduction: true,
      skipFinalSurfaceSim: true,
    });
    return {
      prod,
      perToolFiles: opts.includePerToolFiles
        ? postProcessPerToolFiles(opts.projectName, prod.toolpaths, opts.stock, opts.dialect, opts.machine)
        : undefined,
      combinedGcode: opts.includeCombinedGcode
        ? postProcessGcode(opts.projectName, prod.toolpaths, opts.stock, opts.dialect, opts.machine)
        : undefined,
    };
  }

  const id = nextId++;
  return new Promise<ProductionCamOutput>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const req: CamWorkerRequest = { id, ...opts };
    worker.postMessage(req);
  });
}
