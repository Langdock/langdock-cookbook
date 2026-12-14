import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePnm, rotateRaw, toGray } from "./image.ts";
import { SUBPROCESS_TIMEOUT_MS, runBinary } from "./subprocess.ts";
import type { OcrEngine, OcrLine, OcrWord, PageInput, PageRecognition, Quad, RawImage, Rotation } from "./types.ts";

/** Words recognised with a Tesseract confidence (0..100) below this are discarded. */
export const MIN_WORD_CONFIDENCE = 20;
const RETRY_DPI = 300;

type TsvWord = { left: number; top: number; width: number; height: number; conf: number; text: string };
type TsvLine = { key: string; left: number; top: number; width: number; height: number; words: TsvWord[] };
export type ParsedTsv = { lines: TsvLine[]; words: TsvWord[]; avgConfidence: number };

export function parseTsv(tsv: string): ParsedTsv {
  const linesMap = new Map<string, TsvLine>();
  const words: TsvWord[] = [];
  const rows = tsv.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (!row || (i === 0 && row.startsWith("level\t"))) continue;
    const cols = row.split("\t");
    if (cols.length < 12) continue;
    const level = Number(cols[0]);
    const key = `${cols[2]}:${cols[3]}:${cols[4]}`;
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    const conf = Number(cols[10]);
    if (![level, left, top, width, height].every(Number.isFinite)) continue;
    if (level === 4) {
      if (!linesMap.has(key)) linesMap.set(key, { key, left, top, width, height, words: [] });
      continue;
    }
    if (level === 5) {
      const text = cols.slice(11).join("\t").trim();
      if (!text || !Number.isFinite(conf) || conf < MIN_WORD_CONFIDENCE) continue;
      const word: TsvWord = { left, top, width, height, conf, text };
      words.push(word);
      let line = linesMap.get(key);
      if (!line) {
        line = { key, left, top, width, height, words: [] };
        linesMap.set(key, line);
      }
      line.words.push(word);
    }
  }
  const lines = [...linesMap.values()].filter((l) => l.words.length > 0);
  const avgConfidence = words.length > 0 ? words.reduce((sum, w) => sum + w.conf, 0) / words.length : 0;
  return { lines, words, avgConfidence };
}

function hasMostlyVerticalLines(parsed: ParsedTsv): boolean {
  const multi = parsed.lines.filter((line) => line.words.length >= 2);
  if (multi.length === 0) return false;
  return multi.filter((line) => line.height > line.width * 1.2).length > multi.length / 2;
}

function isBetterPass(candidate: ParsedTsv, baseline: ParsedTsv): boolean {
  if (candidate.words.length === 0) return false;
  if (baseline.words.length === 0) return true;
  if (candidate.words.length > baseline.words.length) {
    return candidate.words.length * candidate.avgConfidence >= baseline.words.length * baseline.avgConfidence * 0.9;
  }
  if (candidate.words.length === baseline.words.length) return candidate.avgConfidence > baseline.avgConfidence;
  return candidate.avgConfidence > baseline.avgConfidence + 10 && candidate.words.length >= baseline.words.length * 0.85;
}

/** Convert Tesseract's line structure to the engine contract: word boxes share their line's vertical extent. */
export function tsvToLines(parsed: ParsedTsv): OcrLine[] {
  const rect = (l: number, t: number, r: number, b: number): Quad => [
    [l, t],
    [r, t],
    [r, b],
    [l, b],
  ];
  return parsed.lines.map((line) => {
    const sorted = [...line.words].sort((a, b) => a.left - b.left);
    const top = line.top;
    const bottom = line.top + Math.max(1, line.height);
    const words: OcrWord[] = sorted.map((w) => ({
      text: w.text,
      conf: w.conf / 100,
      quad: rect(w.left, top, w.left + Math.max(1, w.width), bottom),
    }));
    const left = Math.min(...sorted.map((w) => w.left));
    const right = Math.max(...sorted.map((w) => w.left + w.width));
    return {
      text: words.map((w) => w.text).join(" "),
      conf: words.reduce((a, w) => a + w.conf, 0) / words.length,
      quad: rect(left, top, right, bottom),
      words,
    };
  });
}

async function withPgm<T>(img: RawImage, fn: (file: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "pdf-ocr-tess-"));
  try {
    const file = path.join(dir, "page.pgm");
    await fsp.writeFile(file, encodePnm(toGray(img)));
    return await fn(file);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runTesseractTsv(pgmPath: string, lang: string): Promise<ParsedTsv> {
  const { stdout } = await runBinary("tesseract", [pgmPath, "stdout", "-l", lang, "--psm", "3", "tsv"], {
    timeoutMs: SUBPROCESS_TIMEOUT_MS,
    env: { ...process.env, OMP_THREAD_LIMIT: "1" },
  });
  return parseTsv(stdout);
}

export async function detectOsdRotation(pgmPath: string): Promise<{ rotate: Rotation; confidence: number } | null> {
  try {
    const { stdout, stderr } = await runBinary("tesseract", [pgmPath, "stdout", "--psm", "0"], {
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      env: { ...process.env, OMP_THREAD_LIMIT: "1" },
    });
    const out = `${stdout}\n${stderr}`;
    const rotMatch = out.match(/Rotate:\s*(\d+)/i);
    const confMatch = out.match(/Orientation confidence:\s*([\d.]+)/i);
    if (!rotMatch || !confMatch) return null;
    const rawRot = Number.parseInt(rotMatch[1]!, 10);
    const confidence = Number.parseFloat(confMatch[1]!);
    if (!Number.isFinite(confidence)) return null;
    if (rawRot === 0 || rawRot === 90 || rawRot === 180 || rawRot === 270) return { rotate: rawRot, confidence };
    return null;
  } catch {
    return null;
  }
}

/**
 * Fallback engine: Tesseract page segmentation 3 with OSD-based rotation and a 300 dpi retry for low-confidence
 * pages. Used only where the PP-OCR engine is unavailable or failed.
 */
export class TesseractEngine implements OcrEngine {
  readonly name = "tesseract" as const;

  constructor(private readonly lang: string) {}

  async recognizePage(input: PageInput): Promise<PageRecognition> {
    let image = input.image;
    let rotation: Rotation = 0;
    let best = await withPgm(image, (f) => runTesseractTsv(f, this.lang));

    if (input.autoRotate && (best.words.length < 5 || best.avgConfidence < 45 || hasMostlyVerticalLines(best))) {
      const osd = await withPgm(image, (f) => detectOsdRotation(f));
      if (osd && osd.rotate !== 0 && osd.confidence >= 2.0) {
        const rotated = rotateRaw(image, osd.rotate);
        best = await withPgm(rotated, (f) => runTesseractTsv(f, this.lang));
        image = rotated;
        rotation = osd.rotate;
      }
    }

    if (input.renderAt && input.dpi < RETRY_DPI && best.words.length >= 3 && best.avgConfidence < 65) {
      const hi = rotateRaw(await input.renderAt(RETRY_DPI), rotation);
      const hiPass = await withPgm(hi, (f) => runTesseractTsv(f, this.lang));
      if (isBetterPass(hiPass, best)) {
        best = hiPass;
        image = hi;
      }
    }

    return {
      engine: "tesseract",
      lines: tsvToLines(best),
      orientation: rotation,
      width: image.width,
      height: image.height,
      ordered: true,
    };
  }
}
