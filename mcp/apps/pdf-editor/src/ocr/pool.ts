import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OcrSettings } from "./config.ts";
import { locateNotoSans } from "./paths.ts";
import type { PpOcrFiles } from "./ppocr/engine.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";
import type { PageRecognition, PageTask } from "./types.ts";

const WORKER_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker-entry.ts");
const INIT_TIMEOUT_MS = 60_000;
/** After a worker fails to start, pages go straight to the fallback engine for this long before starting is retried. */
const INIT_RETRY_MS = 60_000;

export type PoolFailureKind = "timeout" | "crashed" | "init" | "engine" | "aborted";

export class PoolError extends Error {
  constructor(
    readonly kind: PoolFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "PoolError";
  }
}

type Worker = {
  id: number;
  child: ChildProcess;
  ready: Promise<void>;
  busy: boolean;
  idleTimer?: NodeJS.Timeout;
  pagesDone: number;
  /** Set while a page is in flight. */
  current?: {
    id: number;
    resolve: (r: PageRecognition) => void;
    reject: (e: PoolError) => void;
  };
  rssMb: number;
};

export type PoolStats = { spawned: number; peakWorkerRssMb: number; alive: number };

/**
 * Supervised pool of OCR worker processes, shared by every OCR job in this server process, so that the number of
 * resident workers (and therefore OCR's memory) is bounded no matter how many jobs run.
 *
 * Workers start lazily, exit when idle, are replaced after a crash or timeout and are recycled when their RSS grows
 * past a limit. A worker that cannot initialise disables the pool for `INIT_RETRY_MS` so that every page does not pay
 * for a failing start.
 */
export class WorkerPool {
  private workers: Worker[] = [];
  private waiters: Array<{ grant: (w: Worker) => void; fail: (e: PoolError) => void }> = [];
  private nextWorkerId = 1;
  private nextTaskId = 1;
  private starting = 0;
  private lastFiles: PpOcrFiles | null = null;
  private disabledReason: string | null = null;
  private disabledAt = 0;
  readonly stats: PoolStats = { spawned: 0, peakWorkerRssMb: 0, alive: 0 };

  constructor(private readonly settings: () => OcrSettings) {}

  /** Reason the pool is unusable (worker init failed), if any. */
  get disabled(): string | null {
    if (this.disabledReason && Date.now() - this.disabledAt > INIT_RETRY_MS) this.disabledReason = null;
    return this.disabledReason;
  }

  /** Run one page; rejects with a `PoolError` on timeout, crash, init failure, engine error or abort. */
  async run(task: PageTask, opts: { files: PpOcrFiles; timeoutMs: number; signal?: AbortSignal }): Promise<PageRecognition> {
    this.lastFiles = opts.files;
    const off = this.disabled;
    if (off) throw new PoolError("init", off);
    const worker = await this.acquire(opts.files, opts.signal);
    return await new Promise<PageRecognition>((resolve, reject) => {
      const id = this.nextTaskId++;
      let timer: NodeJS.Timeout | undefined;
      const finish = (fn: () => void) => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        worker.current = undefined;
        fn();
      };
      const onAbort = () => {
        finish(() => reject(new PoolError("aborted", "OCR job deadline reached")));
        this.kill(worker);
      };
      worker.current = {
        id,
        resolve: (r) => finish(() => resolve(r)),
        reject: (e) => finish(() => reject(e)),
      };
      timer = setTimeout(() => {
        finish(() => reject(new PoolError("timeout", `page took longer than ${Math.round(opts.timeoutMs / 1000)} s`)));
        this.kill(worker);
      }, opts.timeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) return onAbort();
      this.post(worker, { type: "page", id, task });
    }).finally(() => this.release(worker));
  }

  /** Stop every worker (used on shutdown and by tests). */
  async shutdown(): Promise<void> {
    for (const w of [...this.workers]) this.kill(w);
    for (const waiter of this.waiters.splice(0)) waiter.fail(new PoolError("aborted", "OCR pool shut down"));
  }

  resetDisabled(): void {
    this.disabledReason = null;
  }

  // ------------------------------------------------------------------ internals

  private post(w: Worker, msg: ToWorker): void {
    if (!w.child.connected) return;
    w.child.send(msg, (err) => {
      if (err) this.fail(w, new PoolError("crashed", `worker unreachable: ${err.message}`));
    });
  }

  private acquire(files: PpOcrFiles, signal?: AbortSignal): Promise<Worker> {
    const idle = this.workers.find((w) => !w.busy);
    if (idle) {
      idle.busy = true;
      if (idle.idleTimer) clearTimeout(idle.idleTimer);
      idle.child.ref();
      idle.child.channel?.ref();
      return this.waitReady(idle);
    }
    if (this.workers.length + this.starting < this.settings().workers) {
      return this.waitReady(this.spawn(files));
    }
    return new Promise<Worker>((resolve, reject) => {
      const entry = {
        grant: (w: Worker) => {
          signal?.removeEventListener("abort", onAbort);
          this.waitReady(w).then(resolve, reject);
        },
        fail: (e: PoolError) => reject(e),
      };
      const onAbort = () => {
        const i = this.waiters.indexOf(entry);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new PoolError("aborted", "OCR job deadline reached"));
      };
      this.waiters.push(entry);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async waitReady(w: Worker): Promise<Worker> {
    try {
      await w.ready;
      return w;
    } catch (err) {
      this.release(w);
      throw err;
    }
  }

  private spawn(files: PpOcrFiles): Worker {
    const s = this.settings();
    const child = fork(WORKER_ENTRY, [], {
      // `fork` passes `process.execArgv` on, which carries the tsx loader flags when the server runs under tsx.
      execArgv: process.execArgv,
      serialization: "json",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: { ...process.env, OMP_NUM_THREADS: String(s.threads) },
    });
    const worker: Worker = { id: this.nextWorkerId++, child, busy: true, pagesDone: 0, rssMb: 0, ready: undefined as never };
    this.stats.spawned++;
    this.starting++;
    let initTimer: NodeJS.Timeout | undefined;
    worker.ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: PoolError) => {
        if (settled) return;
        settled = true;
        this.starting--;
        if (initTimer) clearTimeout(initTimer);
        if (err) {
          this.disabledReason = err.message;
          this.disabledAt = Date.now();
          reject(err);
          this.kill(worker);
        } else {
          resolve();
        }
      };
      initTimer = setTimeout(() => settle(new PoolError("init", "OCR worker did not start in time")), INIT_TIMEOUT_MS);
      child.on("message", (raw) => {
        const msg = raw as FromWorker;
        if (msg.type === "ready") {
          this.workers.push(worker);
          this.stats.alive = this.workers.length;
          this.noteRss(worker, msg.rssMb);
          settle();
        } else if (msg.type === "error" && msg.id === undefined) {
          settle(new PoolError("init", `OCR worker ${msg.message}`));
        } else if (msg.type === "result" && worker.current && worker.current.id === msg.id) {
          const cur = worker.current;
          worker.pagesDone++;
          this.noteRss(worker, msg.rssMb);
          cur.resolve(msg.recognition);
        } else if (msg.type === "error" && worker.current && worker.current.id === msg.id) {
          worker.current.reject(new PoolError("engine", msg.message));
        }
      });
      const onGone = (why: string) => {
        if (!settled) settle(new PoolError("init", `OCR worker ${why} during start-up`));
        this.fail(worker, new PoolError("crashed", `OCR worker ${why}`));
      };
      child.on("exit", (code, sig) => onGone(sig ? `was killed (${sig})` : `exited with code ${code}`));
      child.on("error", (err) => onGone(`failed: ${err.message}`));
    });
    worker.ready.catch(() => {});
    this.post(worker, {
      type: "init",
      files,
      threads: s.threads,
      fontPath: locateNotoSans(),
    });
    return worker;
  }

  private noteRss(w: Worker, rssMb: number): void {
    w.rssMb = rssMb;
    if (rssMb > this.stats.peakWorkerRssMb) this.stats.peakWorkerRssMb = rssMb;
  }

  /** The worker is gone: fail its page and forget it. */
  private fail(w: Worker, err: PoolError): void {
    w.current?.reject(err);
    this.forget(w);
  }

  private forget(w: Worker): void {
    const i = this.workers.indexOf(w);
    if (i >= 0) this.workers.splice(i, 1);
    this.stats.alive = this.workers.length;
    if (w.idleTimer) clearTimeout(w.idleTimer);
    // A slot opened up: let a waiting page spawn a replacement.
    const waiter = this.waiters.shift();
    if (waiter && !this.disabled) {
      if (this.workers.length + this.starting < this.settings().workers) waiter.grant(this.spawn(this.lastFiles!));
      else this.waiters.unshift(waiter);
    } else if (waiter) {
      waiter.fail(new PoolError("init", this.disabled ?? "OCR worker unavailable"));
    }
  }

  private kill(w: Worker): void {
    this.forget(w);
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill("SIGKILL");
  }

  private release(w: Worker): void {
    if (!this.workers.includes(w)) return; // already gone
    const s = this.settings();
    if (w.rssMb > s.maxWorkerRssMb) {
      this.kill(w); // recycle: a fresh worker starts at its baseline footprint
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.grant(w);
      return;
    }
    w.busy = false;
    w.idleTimer = setTimeout(() => {
      if (!w.busy) {
        this.post(w, { type: "exit" });
        this.forget(w);
      }
    }, s.idleMs);
    w.idleTimer.unref();
    // An idle worker must not keep the server (or a test run) alive.
    w.child.channel?.unref();
    w.child.unref();
  }
}
