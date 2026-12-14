import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument, degrees } from "@pdfme/pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { resolveSettings } from "./config.ts";
import { ocrPdfWith, resolveLanguage, type OcrDeps, type PageRunner } from "./job.ts";
import { runPages } from "./schedule.ts";
import type { OcrLine, PageRecognition } from "./types.ts";

async function blankPdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([400, 300]);
  return doc.save();
}

function recOf(engine: "ppocr" | "tesseract", text: string, orientation: 0 | 90 | 180 | 270 = 0): PageRecognition {
  const words = text.split(" ").map((t, i) => ({
    text: t,
    conf: 0.9,
    quad: [[20 + i * 90, 40], [100 + i * 90, 40], [100 + i * 90, 70], [20 + i * 90, 70]] as OcrLine["quad"],
  }));
  const line: OcrLine = { text, conf: 0.9, quad: [[20, 40], [20 + words.length * 90, 40], [20 + words.length * 90, 70], [20, 70]], words };
  return { engine, lines: [line], orientation, width: 400, height: 300, ordered: true };
}

const ok = (engine: "ppocr" | "tesseract"): PageRunner => async (task) => recOf(engine, `${engine} page${task.page} text`);

async function textOf(bytes: Uint8Array, page: number): Promise<string> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  try {
    const p = await (await task.promise).getPage(page);
    return (await p.getTextContent()).items.map((i) => ("str" in i ? i.str : "")).join(" ");
  } finally {
    await task.destroy().catch(() => {});
  }
}

const settings = { workers: 2, deadlineMs: 60_000, saveReserveMs: 0, pageTimeoutMs: 30_000 };

test("runPages: everything finishes, results keyed by page", async () => {
  const r = await runPages([1, 2, 3], { concurrency: 2, deadlineAt: Date.now() + 5000, run: async (p) => p * 10 });
  assert.deepEqual([...r.done], [[1, 10], [2, 20], [3, 30]]);
  assert.deepEqual(r.notProcessed, []);
  assert.equal(r.failed.size, 0);
});

test("runPages: a failing page is reported in `failed`, the others still finish", async () => {
  const r = await runPages([1, 2, 3], {
    concurrency: 1,
    deadlineAt: Date.now() + 5000,
    run: async (p) => {
      if (p === 2) throw new Error("boom");
      return p;
    },
  });
  assert.deepEqual([...r.done.keys()], [1, 3]);
  assert.equal(r.failed.get(2)?.message, "boom");
});

test("runPages: at the deadline, in-flight pages are aborted and unfinished pages are listed", async () => {
  let aborted = 0;
  const r = await runPages([1, 2, 3, 4], {
    concurrency: 1,
    deadlineAt: Date.now() + 150,
    run: (p, { signal }) =>
      new Promise<number>((resolve, reject) => {
        if (p === 1) return resolve(1);
        signal.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted"));
        });
      }),
  });
  assert.deepEqual([...r.done.keys()], [1]);
  assert.deepEqual(r.notProcessed, [2, 3, 4]);
  assert.equal(r.failed.size, 0, "an abandoned page is not a failure");
  assert.equal(aborted, 1);
});

test("ocrPdfWith: primary engine output is embedded and reported", async () => {
  const res = await ocrPdfWith(await blankPdf(2), undefined, { primary: ok("ppocr"), fallback: ok("tesseract"), settings });
  assert.deepEqual(res.pagesProcessed, [1, 2]);
  assert.equal(res.engine, "ppocr");
  assert.equal(res.pagesNotProcessed, undefined);
  assert.equal(res.totalWords, 6);
  assert.equal(res.averageConfidence, 90);
  assert.deepEqual(res.warnings, []);
  assert.match(await textOf(res.bytes, 2), /ppocr page2 text/);
});

test("ocrPdfWith: a page the primary fails on goes to the fallback and the warning names the engine", async () => {
  const primary: PageRunner = async (task) => {
    if (task.page === 2) throw new Error("worker crashed");
    return recOf("ppocr", `ppocr page${task.page} text`);
  };
  const res = await ocrPdfWith(await blankPdf(3), undefined, { primary, fallback: ok("tesseract"), settings });
  assert.deepEqual(res.pagesProcessed, [1, 2, 3]);
  assert.equal(res.engine, "mixed");
  assert.ok(res.warnings.some((w) => /Page 2/.test(w) && /Tesseract/.test(w) && /worker crashed/.test(w)), res.warnings.join("|"));
  assert.match(await textOf(res.bytes, 2), /tesseract page2 text/);
});

test("ocrPdfWith: without a primary engine the fallback runs and the warning says why", async () => {
  const res = await ocrPdfWith(await blankPdf(2), undefined, {
    primary: null,
    fallback: ok("tesseract"),
    primaryUnavailableReason: "model files missing",
    settings,
  });
  assert.equal(res.engine, "tesseract");
  assert.equal(res.warnings.filter((w) => /Tesseract fallback/.test(w) && /model files missing/.test(w)).length, 1);
});

test("ocrPdfWith: pages that fail on both engines are listed in pagesNotProcessed; the rest is returned", async () => {
  const bad: PageRunner = async (task) => {
    if (task.page === 2) throw new Error("no luck");
    return recOf("ppocr", "fine words here");
  };
  const res = await ocrPdfWith(await blankPdf(3), undefined, { primary: bad, fallback: bad, settings });
  assert.deepEqual(res.pagesProcessed, [1, 3]);
  assert.deepEqual(res.pagesNotProcessed, [2]);
  assert.ok(res.warnings.some((w) => /Page 2: OCR failed/.test(w)));
});

test("ocrPdfWith: when every page fails the call throws", async () => {
  const bad: PageRunner = async () => {
    throw new Error("nope");
  };
  const pdf = await blankPdf(1);
  await assert.rejects(() => ocrPdfWith(pdf, undefined, { primary: bad, fallback: null, settings }), /OCR failed: nope/);
});

test("ocrPdfWith: at the time budget it returns the finished pages, lists the rest and says how to continue", async () => {
  const slow: PageRunner = async (task, { signal }) => {
    if (task.page === 1) return recOf("ppocr", "first page text");
    await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    throw new Error("unreachable");
  };
  const deps: OcrDeps = { primary: slow, settings: { ...settings, workers: 1, deadlineMs: 300 } };
  const res = await ocrPdfWith(await blankPdf(4), undefined, deps);
  assert.deepEqual(res.pagesProcessed, [1]);
  assert.deepEqual(res.pagesNotProcessed, [2, 3, 4]);
  assert.ok(res.warnings.some((w) => /time budget/.test(w) && /pages.*\[2, 3, 4\]/.test(w)), res.warnings.join("|"));
  assert.match(await textOf(res.bytes, 1), /first page text/);
});

test("ocrPdfWith: a detected orientation is added to the page's existing /Rotate", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 300]);
  page.setRotation(degrees(90));
  const bytes = await doc.save();
  const res = await ocrPdfWith(bytes, undefined, { primary: async () => recOf("ppocr", "turned page words", 180), settings });
  const out = await PDFDocument.load(res.bytes);
  assert.equal(out.getPage(0).getRotation().angle, 270);
});

test("ocrPdfWith validates its input like ocrPdf", async () => {
  const pdf = await blankPdf(2);
  const deps = { primary: ok("ppocr"), settings };
  await assert.rejects(() => ocrPdfWith(new Uint8Array(0), undefined, deps), /non-empty/);
  await assert.rejects(() => ocrPdfWith(pdf, { dpi: 10 }, deps), /Invalid OCR DPI/);
  await assert.rejects(() => ocrPdfWith(pdf, { pages: [3] }, deps), /Invalid page number 3/);
  await assert.rejects(() => ocrPdfWith(pdf, { pages: [] }, deps), /non-empty array/);
  await assert.rejects(() => ocrPdfWith(pdf, { lang: "eng; rm -rf /" }, deps), /Invalid OCR language/);
});

test("ocrPdfWith: lang given with PP-OCR output produces the 'ignored' warning", async () => {
  const res = await ocrPdfWith(await blankPdf(1), { lang: "eng" }, { primary: ok("ppocr"), settings });
  assert.ok(res.warnings.some((w) => /`lang`/.test(w) && /ignores it/.test(w)));
});

test("resolveLanguage: defaults, validation and de-duplication", () => {
  assert.equal(resolveLanguage(undefined, ["eng", "deu"]), "eng+deu");
  assert.equal(resolveLanguage(undefined, ["eng"]), "eng");
  assert.equal(resolveLanguage("eng+eng+deu", ["eng", "deu"]), "eng+deu");
  assert.throws(() => resolveLanguage("fra", ["eng"]), /not installed/);
  assert.throws(() => resolveLanguage("../etc", ["eng"]), /Invalid OCR language/);
  assert.throws(() => resolveLanguage(undefined, []), /No Tesseract/);
});

test("resolveSettings: defaults, env overrides, clamping and garbage", () => {
  const d = resolveSettings({}, 4);
  assert.deepEqual([d.workers, d.threads, d.deadlineMs, d.pageTimeoutMs, d.textPlacement], [2, 2, 150_000, 60_000, "stair"]);
  assert.equal(resolveSettings({}, 1).workers, 1);
  const e = resolveSettings({ OCR_WORKERS: "3", OCR_THREADS: "1", OCR_DEADLINE_SEC: "20", OCR_TEXT_PLACEMENT: "FLAT" }, 8);
  assert.deepEqual([e.workers, e.threads, e.deadlineMs, e.textPlacement], [3, 1, 20_000, "flat"]);
  assert.equal(resolveSettings({ OCR_WORKERS: "99" }, 8).workers, 8, "capped");
  assert.equal(resolveSettings({ OCR_WORKERS: "abc" }, 8).workers, 2, "garbage falls back to the default");
  assert.equal(resolveSettings({ OCR_DEADLINE_SEC: "1" }, 4).deadlineMs, 5000, "floor");
});
