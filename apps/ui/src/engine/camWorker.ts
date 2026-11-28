import {
  postProcessGcode,
  postProcessPerToolFiles,
  runCamPipeline,
  type CamPipelineConfig,
  type CamPipelineResult,
} from './camEngine';
import type { ClampZone, Heightfield, MachineProfile, PostDialect, Stock } from './types';

export interface CamWorkerRequest {
  id: number;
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

export interface CamWorkerSuccess {
  id: number;
  ok: true;
  prod: CamPipelineResult;
  perToolFiles?: ReturnType<typeof postProcessPerToolFiles>;
  combinedGcode?: string;
}

export interface CamWorkerError {
  id: number;
  ok: false;
  error: string;
}

export type CamWorkerResponse = CamWorkerSuccess | CamWorkerError;

const postWorkerMessage = self.postMessage as unknown as (
  message: CamWorkerResponse,
  transfer?: Transferable[],
) => void;

self.onmessage = (ev: MessageEvent<CamWorkerRequest>) => {
  const req = ev.data;
  try {
    const prod = runCamPipeline(req.relief, req.stock, req.machine, req.clamps, req.cfg);
    const perToolFiles = req.includePerToolFiles
      ? postProcessPerToolFiles(req.projectName, prod.toolpaths, req.stock, req.dialect, req.machine)
      : undefined;
    const combinedGcode = req.includeCombinedGcode
      ? postProcessGcode(req.projectName, prod.toolpaths, req.stock, req.dialect, req.machine)
      : undefined;
    const msg: CamWorkerSuccess = {
      id: req.id,
      ok: true,
      prod,
      perToolFiles,
      combinedGcode,
    };
    const transfer: Transferable[] = [];
    if (prod.roughSurface?.data.buffer && prod.roughSurface.data.buffer !== req.relief.data.buffer) {
      transfer.push(prod.roughSurface.data.buffer);
    }
    if (
      prod.finalSurface?.data.buffer &&
      prod.finalSurface !== prod.roughSurface &&
      prod.finalSurface.data.buffer !== req.relief.data.buffer
    ) {
      transfer.push(prod.finalSurface.data.buffer);
    }
    postWorkerMessage(msg, transfer);
  } catch (err) {
    const msg: CamWorkerError = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    postWorkerMessage(msg);
  }
};
