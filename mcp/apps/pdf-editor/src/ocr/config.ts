import { availableParallelism } from "node:os";
import { defaultModelsDir } from "./paths.ts";
import type { TextPlacement } from "./text-layer.ts";

export type OcrSettings = {
  /** Maximum number of inference worker processes alive at once, across all jobs. */
  workers: number;
  /** ONNX Runtime intra-op threads per worker. */
  threads: number;
  /** Wall-clock budget of one `ocrPdf` call. */
  deadlineMs: number;
  /** Budget of one page inside a worker; the worker is killed when it is exceeded. */
  pageTimeoutMs: number;
  /** Time kept back at the end of the budget for writing the output PDF. */
  saveReserveMs: number;
  /** An idle worker exits after this long (its memory goes back to the OS). */
  idleMs: number;
  /** A worker whose RSS exceeds this after a page is recycled. */
  maxWorkerRssMb: number;
  modelsDir: string;
  /** `OCR_TEXT_PLACEMENT`: "stair" (default) puts each run on its own words' baseline, "flat" keeps a line on one baseline (see TextPlacement). */
  textPlacement: TextPlacement;
};

/** Never start more than this many workers by default: each holds ~0.4 GB while it works. */
export const DEFAULT_WORKER_CAP = 2;

function envInt(env: NodeJS.ProcessEnv, name: string, min: number, max: number): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveSettings(env: NodeJS.ProcessEnv = process.env, cpus = availableParallelism()): OcrSettings {
  const workers = envInt(env, "OCR_WORKERS", 1, 8) ?? Math.max(1, Math.min(DEFAULT_WORKER_CAP, cpus));
  const threads = envInt(env, "OCR_THREADS", 1, 16) ?? Math.max(1, Math.floor(cpus / workers));
  const deadlineSec = envInt(env, "OCR_DEADLINE_SEC", 5, 3600) ?? 150;
  const pageTimeoutSec = envInt(env, "OCR_PAGE_TIMEOUT_SEC", 5, 3600) ?? 60;
  return {
    workers,
    threads,
    deadlineMs: deadlineSec * 1000,
    pageTimeoutMs: pageTimeoutSec * 1000,
    saveReserveMs: Math.min(10_000, Math.round(deadlineSec * 1000 * 0.1)),
    idleMs: envInt(env, "OCR_WORKER_IDLE_SEC", 0, 3600) !== undefined ? envInt(env, "OCR_WORKER_IDLE_SEC", 0, 3600)! * 1000 : 10_000,
    maxWorkerRssMb: envInt(env, "OCR_WORKER_MAX_RSS_MB", 200, 65536) ?? 1200,
    modelsDir: defaultModelsDir(),
    textPlacement: env.OCR_TEXT_PLACEMENT?.trim().toLowerCase() === "flat" ? "flat" : "stair",
  };
}
