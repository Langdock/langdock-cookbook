import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument, PDFFont, degrees } from "@pdfme/pdf-lib";
import * as fontkit from "fontkit";
import { isOcrAvailable } from "./availability.ts";
import { resolveSettings, type OcrSettings } from "./config.ts";
import { checkModels } from "./models.ts";
import { locateNotoSans } from "./paths.ts";
import { PoolError, WorkerPool } from "./pool.ts";
import type { OcrOptions, OcrResult } from "./public-types.ts";
import { renderPage } from "./raster.ts";
import { runPages } from "./schedule.ts";
import { detectScannedPages } from "./scanned.ts";
import { TesseractEngine } from "./tesseract.ts";
import { drawOcrTextLayer, normalizeRotation } from "./text-layer.ts";
import type { EngineName, PageRecognition, PageTask } from "./types.ts";

export const MAX_OCR_PAGES = 25;
const MAX_CONCURRENT_OCR_JOBS = 2;
const MAX_OCR_QUEUE_DEPTH = 10;
const OCR_QUEUE_TIMEOUT_MS = 60_000;
const DEFAULT_DPI = 200;
const LANG_REGEX = /^[a-z]{3}(?:_[a-z]+)?(?:\+[a-z]{3}(?:_[a-z]+)?)*$/;

/** One page, recognised by one engine. `signal` aborts at the job deadline. */
export type PageRunner = (task: PageTask, ctx: { signal: AbortSignal; timeoutMs: number }) => Promise<PageRecognition>;

/** Engine wiring; production code builds it from the models and the installed Tesseract, tests inject fakes. */
export type OcrDeps = {
  /** Primary engine; null/undefined = not available. */
  primary?: PageRunner | null;
  /** Fallback engine used when the primary is missing or fails for a page. */
  fallback?: PageRunner | null;
  settings?: Partial<OcrSettings>;
  /** Why the primary engine is not available (shown in the warning when the fallback is used instead). */
  primaryUnavailableReason?: string;
  now?: () => number;
};

// Process-level concurrency semaphore (max 2 concurrent OCR jobs).
let activeJobs = 0;
const waitQueue: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }> = [];

async function acquireJobSlot(): Promise<() => void> {
  if (activeJobs < MAX_CONCURRENT_OCR_JOBS) {
    activeJobs++;
  } else {
    if (waitQueue.length >= MAX_OCR_QUEUE_DEPTH) {
      throw new Error("OCR queue is full; try again shortly");
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const idx = waitQueue.indexOf(entry);
          if (idx !== -1) waitQueue.splice(idx, 1);
          reject(new Error("OCR queue wait timed out"));
        }, OCR_QUEUE_TIMEOUT_MS),
      };
      waitQueue.push(entry);
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waitQueue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      activeJobs--;
    }
  };
}

let sharedPool: WorkerPool | null = null;

export function getWorkerPool(): WorkerPool {
  sharedPool ??= new WorkerPool(() => resolveSettings());
  return sharedPool;
}

/** Stop all OCR worker processes (shutdown hooks and tests). */
export async function shutdownOcrWorkers(): Promise<void> {
  await sharedPool?.shutdown();
}

let cachedFontBytes: Promise<Uint8Array> | null = null;
function loadNotoSansBytes(): Promise<Uint8Array> {
  cachedFontBytes ??= fsp.readFile(locateNotoSans()).then((b) => new Uint8Array(b));
  return cachedFontBytes;
}

export function resolveLanguage(requested: string | undefined, installedLanguages: string[]): string {
  const installed = new Set(installedLanguages);
  if (installed.size === 0) throw new Error("No Tesseract OCR languages are installed");
  if (requested === undefined) {
    if (installed.has("eng") && installed.has("deu")) return "eng+deu";
    if (installed.has("eng")) return "eng";
    return installedLanguages[0]!;
  }
  const trimmed = requested.trim();
  if (!trimmed || !LANG_REGEX.test(trimmed)) throw new Error(`Invalid OCR language specification: "${requested}"`);
  const deduped: string[] = [];
  for (const part of trimmed.split("+")) {
    if (!installed.has(part)) {
      throw new Error(`OCR language "${part}" is not installed. Available languages: ${installedLanguages.join(", ")}`);
    }
    if (!deduped.includes(part)) deduped.push(part);
  }
  return deduped.join("+");
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Build the production engines: PP-OCR in the shared worker pool, Tesseract in this process. */
async function productionDeps(
  settings: OcrSettings,
  dpi: number | undefined,
  availability: Awaited<ReturnType<typeof isOcrAvailable>>,
  language: string,
): Promise<OcrDeps> {
  let primary: PageRunner | null = null;
  if (availability.engine === "ppocr") {
    const models = await checkModels(settings.modelsDir);
    if (models.ok) {
      const pool = getWorkerPool();
      primary = (task, ctx) => pool.run(task, { files: models.files, timeoutMs: ctx.timeoutMs, signal: ctx.signal });
    }
  }
  let fallback: PageRunner | null = null;
  if (availability.tesseractVersion) {
    const engine = new TesseractEngine(language);
    fallback = async (task, ctx) => {
      const useDpi = dpi ?? DEFAULT_DPI;
      const image = await renderPage(task.pdfPath, task.page, useDpi, true);
      if (ctx.signal.aborted) throw new PoolError("aborted", "OCR job deadline reached");
      return engine.recognizePage({
        image,
        dpi: useDpi,
        autoRotate: task.autoRotate,
        renderAt: (d) => renderPage(task.pdfPath, task.page, d, true),
      });
    };
  }
  return { primary, fallback, primaryUnavailableReason: availability.ppocrUnavailableReason };
}

export async function ocrPdf(bytes: Uint8Array, opts?: OcrOptions): Promise<OcrResult> {
  return ocrPdfWith(bytes, opts, undefined);
}

/** `ocrPdf` with injectable engines and settings (unit tests); without `deps` the production engines are used. */
export async function ocrPdfWith(bytes: Uint8Array, opts: OcrOptions | undefined, deps: OcrDeps | undefined): Promise<OcrResult> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Input PDF bytes must be a non-empty Uint8Array");
  }
  const now = deps?.now ?? Date.now;
  const startedAt = now();

  const dpi = opts?.dpi;
  if (dpi !== undefined && (!Number.isFinite(dpi) || dpi < 72 || dpi > 600)) {
    throw new Error(`Invalid OCR DPI "${opts?.dpi}". Expected a number between 72 and 600.`);
  }
  const settings: OcrSettings = { ...resolveSettings(), ...deps?.settings };

  const warnings: string[] = [];
  let language = "auto";
  let engines: OcrDeps;
  if (deps) {
    engines = deps;
    if (opts?.lang !== undefined && !LANG_REGEX.test(opts.lang.trim())) {
      throw new Error(`Invalid OCR language specification: "${opts.lang}"`);
    }
  } else {
    const availability = await isOcrAvailable();
    if (!availability.available) {
      throw new Error(
        "Local OCR is unavailable: `pdftoppm` is required, plus either the PP-OCR models (run `pnpm ocr:models`) or `tesseract`. " +
          (availability.ppocrUnavailableReason ? `PP-OCR: ${availability.ppocrUnavailableReason}. ` : ""),
      );
    }
    if (availability.tesseractVersion) {
      language = resolveLanguage(opts?.lang, availability.languages);
    } else if (opts?.lang !== undefined && !LANG_REGEX.test(opts.lang.trim())) {
      throw new Error(`Invalid OCR language specification: "${opts.lang}"`);
    }
    engines = await productionDeps(settings, dpi, availability, language);
  }
  const force = Boolean(opts?.force);
  const autoRotate = opts?.autoRotate !== false;
  const deadlineAt = startedAt + settings.deadlineMs;

  const detection = await detectScannedPages(bytes);
  const digitalSet = new Set(detection.digitalPages);

  let candidatePages: number[];
  if (opts?.pages !== undefined) {
    if (!Array.isArray(opts.pages) || opts.pages.length === 0) {
      throw new Error("`pages` must be a non-empty array of 1-based page numbers");
    }
    const seen = new Set<number>();
    for (const p of opts.pages) {
      if (!Number.isInteger(p) || p < 1 || p > detection.totalPages) {
        throw new Error(`Invalid page number ${p}. Document has ${detection.totalPages} page(s).`);
      }
      seen.add(p);
    }
    candidatePages = [...seen].sort((a, b) => a - b);
    if (candidatePages.length > MAX_OCR_PAGES) {
      throw new Error(
        `OCR is capped at ${MAX_OCR_PAGES} pages per call (requested ${candidatePages.length}). Pass a \`pages\` subset of at most ${MAX_OCR_PAGES} pages.`,
      );
    }
  } else {
    const wouldProcess = force ? detection.totalPages : detection.scannedPages.length;
    if (wouldProcess > MAX_OCR_PAGES) {
      throw new Error(
        `Document has ${wouldProcess} pages requiring OCR, which exceeds the ${MAX_OCR_PAGES}-page per-call limit. Pass a \`pages\` subset of at most ${MAX_OCR_PAGES} pages.`,
      );
    }
    candidatePages = Array.from({ length: detection.totalPages }, (_, i) => i + 1);
  }

  const pagesToOcr: number[] = [];
  const pagesSkipped: number[] = [];
  for (const pageNum of candidatePages) {
    if (!force && digitalSet.has(pageNum)) pagesSkipped.push(pageNum);
    else pagesToOcr.push(pageNum);
  }

  if (pagesToOcr.length === 0) {
    return {
      bytes: bytes.slice(),
      pagesProcessed: [],
      pagesSkipped,
      totalWords: 0,
      averageConfidence: 0,
      warnings: [],
      language,
    };
  }

  const releaseSlot = await acquireJobSlot();
  let tempDir: string | null = null;
  try {
    tempDir = await fsp.mkdtemp(path.join(tmpdir(), "pdf-ocr-"));
    const inputPdfPath = path.join(tempDir, "input.pdf");
    await fsp.writeFile(inputPdfPath, bytes);

    const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    pdfDoc.registerFontkit(fontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);

    const taskFor = (page: number): PageTask => {
      const pdfPage = pdfDoc.getPage(page - 1);
      const box = pdfPage.getCropBox();
      const rot = normalizeRotation(pdfPage.getRotation().angle);
      const sideways = rot === 90 || rot === 270;
      return {
        pdfPath: inputPdfPath,
        page,
        dpi,
        autoRotate,
        widthPt: sideways ? box.height : box.width,
        heightPt: sideways ? box.width : box.height,
      };
    };

    const engineOf = new Map<number, EngineName>();
    const primaryWarning = new Set<string>();
    const runOne = async (page: number, ctx: { signal: AbortSignal }): Promise<PageRecognition> => {
      const task = taskFor(page);
      const remaining = () => Math.max(1, deadlineAt - saveReserve(settings) - now());
      const timeoutMs = () => Math.min(settings.pageTimeoutMs, remaining());
      if (engines.primary) {
        try {
          const rec = await engines.primary(task, { signal: ctx.signal, timeoutMs: timeoutMs() });
          engineOf.set(page, rec.engine);
          return rec;
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          if (!engines.fallback) throw err;
          warnings.push(`Page ${page}: PP-OCR failed (${describe(err)}); used the Tesseract fallback instead.`);
        }
      } else if (engines.fallback) {
        const why = engines.primaryUnavailableReason ?? "PP-OCR is not available";
        if (!primaryWarning.has(why)) {
          primaryWarning.add(why);
          warnings.push(`Used the Tesseract fallback engine because PP-OCR is unavailable: ${why}.`);
        }
      } else {
        throw new Error("No OCR engine is available");
      }
      const rec = await engines.fallback!(task, { signal: ctx.signal, timeoutMs: timeoutMs() });
      engineOf.set(page, rec.engine);
      return rec;
    };

    const result = await runPages(pagesToOcr, {
      concurrency: settings.workers,
      deadlineAt: deadlineAt - saveReserve(settings),
      now,
      run: runOne,
    });

    if (result.done.size === 0 && result.failed.size > 0) {
      throw new Error(`OCR failed: ${describe([...result.failed.values()][0])}`);
    }

    let embeddedFont: PDFFont | null = null;
    const encodableCache = new Map<string, boolean>();
    const pagesProcessed: number[] = [];
    let totalWords = 0;
    let confSum = 0;
    for (const pageNum of [...result.done.keys()].sort((a, b) => a - b)) {
      const rec = result.done.get(pageNum)!;
      const pdfPage = pdfDoc.getPage(pageNum - 1);
      if (rec.orientation !== 0) {
        const existing = normalizeRotation(pdfPage.getRotation().angle);
        pdfPage.setRotation(degrees(normalizeRotation(existing + rec.orientation)));
      }
      if (rec.lines.length > 0) {
        embeddedFont ??= await pdfDoc.embedFont(await loadNotoSansBytes(), { subset: true });
      }
      const stats = embeddedFont
        ? drawOcrTextLayer(pdfPage, embeddedFont, rec, encodableCache, settings.textPlacement)
        : { words: 0, confidenceSum: 0 };
      if (stats.words > 0) {
        totalWords += stats.words;
        confSum += stats.confidenceSum;
      } else {
        warnings.push(`Page ${pageNum}: no text recognized`);
      }
      pagesProcessed.push(pageNum);
    }

    const pagesNotProcessed = [...result.failed.keys(), ...result.notProcessed].sort((a, b) => a - b);
    for (const [page, err] of [...result.failed].sort((a, b) => a[0] - b[0])) {
      warnings.push(`Page ${page}: OCR failed (${describe(err)}).`);
    }
    if (result.notProcessed.length > 0) {
      warnings.push(
        `OCR time budget of ${Math.round(settings.deadlineMs / 1000)} s reached: page(s) ${result.notProcessed.join(", ")} were not processed. ` +
          `Re-run OCR with \`pages\` set to [${result.notProcessed.join(", ")}] to continue.`,
      );
    }
    if (opts?.lang !== undefined && [...engineOf.values()].includes("ppocr")) {
      warnings.push("`lang` is only used by the Tesseract fallback; the PP-OCR engine is multilingual and ignores it.");
    }

    const outBytes = await pdfDoc.save({ useObjectStreams: true });
    const used = new Set(engineOf.values());
    return {
      bytes: outBytes,
      pagesProcessed,
      pagesSkipped,
      ...(pagesNotProcessed.length > 0 ? { pagesNotProcessed } : {}),
      totalWords,
      averageConfidence: totalWords > 0 ? Math.round((confSum / totalWords) * 100 * 100) / 100 : 0,
      warnings,
      language,
      ...(used.size > 0 ? { engine: used.size > 1 ? ("mixed" as const) : [...used][0]! } : {}),
    };
  } finally {
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    releaseSlot();
  }
}

const saveReserve = (s: OcrSettings): number => s.saveReserveMs;
