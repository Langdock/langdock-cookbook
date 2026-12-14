import * as fontkit from "fontkit";
import * as ort from "onnxruntime-node";
import { autoLevels, resizeRaw, rotateRaw, sampleOrientedRect } from "../image.ts";
import type { OcrEngine, OcrLine, OcrWord, PageInput, PageRecognition, RawImage, Rotation } from "../types.ts";
import { ctcDecode, splitWords, type DecodedLine } from "./ctc.ts";
import { dbPostprocess } from "./db.ts";
import { boxQuad, foldAxisAngle, medianOf, rotateBox, type TextBox } from "./geometry.ts";
import { readRecogniserCharset } from "./onnx-meta.ts";

// ---- Pipeline constants. Each one is a property of the models or of typography, not of any document. ----

/** The detector sees at most this many pixels on the long side (its training scale; more costs time, not accuracy). */
const DET_LONG_SIDE = 1536;
const DET_MAX_LONG_SIDE = 3072;
/** The models are trained on text lines roughly 30+ px tall; below `MIN_BOX_HEIGHT` the page is re-detected at a larger scale. */
const MIN_BOX_HEIGHT = 22;
const TARGET_BOX_HEIGHT = 30;
const MAX_UPSCALE = 2.5;
/** The recogniser resamples every line to this height. */
const REC_HEIGHT = 48;
const REC_MAX_WIDTH = 2560;
const REC_BATCH = 6;
const REC_SUPERSAMPLE = 3;
/** Text-line orientation classifier input. */
const CLS_HEIGHT = 80;
const CLS_WIDTH = 160;
const CLS_BATCH = 32;
/** Minimum lines needed to decide a page orientation; fewer lines give no reliable evidence. */
const ORIENT_MIN_LINES = 3;
const ORIENT_SAMPLE_LINES = 30;
/** Page is turned by 180 degrees when more than this share of the sampled lines is classified upside down. */
const FLIP_VOTE = 0.6;
/** Per-line 180-degree correction (stamps, mixed orientation) uses PaddleOCR's own threshold. */
const LINE_FLIP_PROB = 0.9;
/** PaddleOCR's default `drop_score`: lines recognised with a mean character probability below it are discarded. */
export const MIN_LINE_CONFIDENCE = 0.5;

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export type PpOcrFiles = { det: string; rec: string; cls: string };
export type PpOcrOptions = { threads: number; fontPath: string };

type Sessions = {
  det: ort.InferenceSession;
  rec: ort.InferenceSession;
  cls: ort.InferenceSession;
};

async function createSession(file: string, threads: number): Promise<ort.InferenceSession> {
  return ort.InferenceSession.create(file, {
    executionProviders: ["cpu"],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    graphOptimizationLevel: "all",
    // The arena and memory-pattern planner trade RSS for speed; page shapes vary, so they only bloat the worker.
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
}

/** Class indices (always including the blank) whose character the embedded text-layer font can represent. */
export function allowedClasses(chars: string[], hasGlyph: (cp: number) => boolean): Int32Array {
  const out: number[] = [0];
  for (let cls = 1; cls < chars.length; cls++) {
    const ch = chars[cls]!;
    if (ch === " " || [...ch].every((c) => hasGlyph(c.codePointAt(0)!))) out.push(cls);
  }
  return Int32Array.from(out);
}

export class PpOcrEngine implements OcrEngine {
  readonly name = "ppocr" as const;

  private constructor(
    private readonly s: Sessions,
    /** chars[class]; class 0 is the CTC blank and the last class is the space. */
    private readonly chars: string[],
    private readonly allowed: Int32Array,
  ) {}

  static async create(files: PpOcrFiles, opts: PpOcrOptions): Promise<PpOcrEngine> {
    const charset = await readRecogniserCharset(files.rec);
    const chars = ["", ...charset, " "];
    const font = fontkit.openSync(opts.fontPath) as unknown as { hasGlyphForCodePoint(cp: number): boolean };
    const allowed = allowedClasses(chars, (cp) => font.hasGlyphForCodePoint(cp));
    const [det, rec, cls] = await Promise.all([
      createSession(files.det, opts.threads),
      createSession(files.rec, opts.threads),
      createSession(files.cls, 1),
    ]);
    return new PpOcrEngine({ det, rec, cls }, chars, allowed);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([this.s.det.release(), this.s.rec.release(), this.s.cls.release()]);
  }

  async recognizePage(input: PageInput): Promise<PageRecognition> {
    const { image } = await autoLevels(input.image);

    const boxes = await this.detectLines(image);
    let work = image;
    let lines = boxes;
    let orientation: Rotation = 0;
    if (input.autoRotate) {
      const o = await this.orient(image, boxes);
      orientation = o.rotation;
      work = o.image;
      lines = o.boxes;
    }

    const flipped = await this.flipUpsideDownLines(work, lines);
    const decoded = await this.recognise(work, flipped);

    const out: OcrLine[] = [];
    flipped.forEach((box, i) => {
      const d = decoded[i]!;
      if (!d.text || d.conf < MIN_LINE_CONFIDENCE) return;
      const words: OcrWord[] = d.words.map((w) => ({
        text: w.text,
        conf: w.conf,
        quad: boxQuad(box, w.f0 * box.w, w.f1 * box.w),
      }));
      if (words.length === 0) return;
      out.push({ text: d.text, conf: d.conf, quad: boxQuad(box), words });
    });
    return { engine: "ppocr", lines: out, orientation, width: work.width, height: work.height, ordered: false };
  }

  // ---------------------------------------------------------------- detection

  /**
   * Detect text lines. If the median line is shorter than the models like, detect again on an enlarged copy of the
   * page (the recogniser still reads from the original pixels).
   */
  private async detectLines(img: RawImage): Promise<TextBox[]> {
    const long = Math.max(img.width, img.height);
    let boxes = await this.runDetector(img, Math.min(DET_LONG_SIDE, long));
    if (boxes.length >= ORIENT_MIN_LINES) {
      const mh = medianOf(boxes.map((b) => b.h));
      if (mh > 0 && mh < MIN_BOX_HEIGHT) {
        const f = Math.min(MAX_UPSCALE, TARGET_BOX_HEIGHT / mh);
        const target = Math.min(DET_MAX_LONG_SIDE, Math.max(DET_LONG_SIDE, Math.round(long * f)));
        if (target > Math.min(DET_LONG_SIDE, long)) boxes = await this.runDetector(img, target);
      }
    }
    return boxes;
  }

  private async runDetector(img: RawImage, longSide: number): Promise<TextBox[]> {
    const scale = longSide / Math.max(img.width, img.height);
    const nw = Math.max(32, Math.round((img.width * scale) / 32) * 32);
    const nh = Math.max(32, Math.round((img.height * scale) / 32) * 32);
    const r = nw === img.width && nh === img.height ? img : await resizeRaw(img, nw, nh);
    const n = nw * nh;
    const f = new Float32Array(3 * n);
    const c = r.channels;
    for (let i = 0; i < n; i++) {
      const R = r.data[c * i]!;
      const G = c === 3 ? r.data[3 * i + 1]! : R;
      const B = c === 3 ? r.data[3 * i + 2]! : R;
      // PaddleOCR feeds BGR with the RGB mean/std as-is.
      f[i] = (B / 255 - MEAN[0]!) / STD[0]!;
      f[n + i] = (G / 255 - MEAN[1]!) / STD[1]!;
      f[2 * n + i] = (R / 255 - MEAN[2]!) / STD[2]!;
    }
    const out = await this.s.det.run({ [this.s.det.inputNames[0]!]: new ort.Tensor("float32", f, [1, 3, nh, nw]) });
    const prob = out[this.s.det.outputNames[0]!]!.data as Float32Array;
    const sx = img.width / nw;
    const sy = img.height / nh;
    return dbPostprocess(prob, nw, nh).map((b) => scaleBox(b, sx, sy));
  }

  // -------------------------------------------------------------- orientation

  /**
   * Page orientation from the detected lines: the text axis (horizontal or vertical) comes from the box geometry; the
   * remaining 180-degree ambiguity is settled by a vote of the line classifier over the largest lines.
   */
  private async orient(
    img: RawImage,
    boxes: TextBox[],
  ): Promise<{ rotation: Rotation; image: RawImage; boxes: TextBox[] }> {
    const elongated = boxes.filter((b) => b.w / b.h > 1.5);
    if (elongated.length < ORIENT_MIN_LINES) return { rotation: 0, image: img, boxes };
    let vertical = 0;
    let total = 0;
    for (const b of elongated) {
      total += b.w * b.h;
      if (Math.abs(b.angle) > Math.PI / 4) vertical += b.w * b.h;
    }
    const k0: Rotation = vertical / total > 0.5 ? 90 : 0;
    let image = rotateRaw(img, k0);
    let rotated = boxes.map((b) => rotateBox(b, k0, img.width, img.height));
    const sample = rotated
      .filter((b) => b.w / b.h > 2)
      .sort((a, b) => b.w * b.h - a.w * a.h)
      .slice(0, ORIENT_SAMPLE_LINES);
    let rotation: Rotation = k0;
    if (sample.length >= ORIENT_MIN_LINES) {
      const p = await this.classify(image, sample);
      if (p.filter((x) => x > 0.5).length / p.length > FLIP_VOTE) {
        const w = image.width;
        const h = image.height;
        image = rotateRaw(image, 180);
        rotated = rotated.map((b) => rotateBox(b, 180, w, h));
        rotation = ((k0 + 180) % 360) as Rotation;
      }
    }
    return { rotation, image, boxes: rotated };
  }

  /** Probability that each box's crop is upside down. */
  private async classify(img: RawImage, boxes: TextBox[]): Promise<number[]> {
    const probs: number[] = [];
    for (let s = 0; s < boxes.length; s += CLS_BATCH) {
      const grp = boxes.slice(s, s + CLS_BATCH);
      const f = new Float32Array(grp.length * 3 * CLS_HEIGHT * CLS_WIDTH);
      grp.forEach((b, k) => {
        const dw = Math.min(CLS_WIDTH, Math.max(8, Math.ceil((CLS_HEIGHT * b.w) / b.h)));
        const crop = sampleOrientedRect(img, b.cx, b.cy, b.w, b.h, b.angle, dw, CLS_HEIGHT);
        const base = k * 3 * CLS_HEIGHT * CLS_WIDTH;
        for (let y = 0; y < CLS_HEIGHT; y++) {
          for (let x = 0; x < dw; x++) {
            for (let ch = 0; ch < 3; ch++) {
              f[base + ch * CLS_HEIGHT * CLS_WIDTH + y * CLS_WIDTH + x] =
                (crop[(y * dw + x) * 3 + (2 - ch)]! / 255 - 0.5) / 0.5;
            }
          }
        }
      });
      const out = await this.s.cls.run({
        [this.s.cls.inputNames[0]!]: new ort.Tensor("float32", f, [grp.length, 3, CLS_HEIGHT, CLS_WIDTH]),
      });
      const d = out[this.s.cls.outputNames[0]!]!.data as Float32Array;
      for (let k = 0; k < grp.length; k++) {
        const a = d[2 * k]!;
        const b = d[2 * k + 1]!;
        probs.push(b / (a + b));
      }
    }
    return probs;
  }

  /** Lines that are themselves upside down (a rotated stamp on an upright page) are read from the other end. */
  private async flipUpsideDownLines(img: RawImage, boxes: TextBox[]): Promise<TextBox[]> {
    if (boxes.length === 0) return boxes;
    const p = await this.classify(img, boxes);
    return boxes.map((b, i) =>
      p[i]! > LINE_FLIP_PROB && b.w / b.h > 2 ? { ...b, angle: b.angle + Math.PI } : b,
    );
  }

  // -------------------------------------------------------------- recognition

  private async recognise(img: RawImage, boxes: TextBox[]): Promise<DecodedLine[]> {
    const items = boxes.map((b, i) => ({
      i,
      b,
      dw: Math.max(16, Math.min(REC_MAX_WIDTH, Math.ceil((REC_HEIGHT * b.w) / b.h))),
    }));
    items.sort((a, b) => a.dw - b.dw);
    const results: DecodedLine[] = new Array(boxes.length);
    const charOf = (cls: number) => this.chars[cls] ?? "";
    for (let s = 0; s < items.length; s += REC_BATCH) {
      const grp = items.slice(s, s + REC_BATCH);
      const W = grp[grp.length - 1]!.dw;
      const f = new Float32Array(grp.length * 3 * REC_HEIGHT * W); // zero padding = mid grey after normalisation
      grp.forEach(({ b, dw }, k) => {
        const ss = Math.max(1, Math.min(REC_SUPERSAMPLE, Math.floor(b.h / REC_HEIGHT)));
        const crop = sampleOrientedRect(img, b.cx, b.cy, b.w, b.h, b.angle, dw * ss, REC_HEIGHT * ss);
        const stride = dw * ss;
        const base = k * 3 * REC_HEIGHT * W;
        const area = ss * ss;
        for (let y = 0; y < REC_HEIGHT; y++) {
          for (let x = 0; x < dw; x++) {
            for (let ch = 0; ch < 3; ch++) {
              let v = 0;
              for (let yy = 0; yy < ss; yy++) {
                for (let xx = 0; xx < ss; xx++) v += crop[((y * ss + yy) * stride + x * ss + xx) * 3 + (2 - ch)]!;
              }
              f[base + ch * REC_HEIGHT * W + y * W + x] = (v / area / 255 - 0.5) / 0.5;
            }
          }
        }
      });
      const out = await this.s.rec.run({
        [this.s.rec.inputNames[0]!]: new ort.Tensor("float32", f, [grp.length, 3, REC_HEIGHT, W]),
      });
      const t = out[this.s.rec.outputNames[0]!]!;
      const [, T, C] = t.dims as number[];
      const d = t.data as Float32Array;
      grp.forEach(({ i, dw }, k) => {
        const steps = Math.max(1, Math.ceil((T! * dw) / W));
        results[i] = splitWords(ctcDecode(d, k * T! * C!, steps, C!, charOf, this.allowed));
      });
    }
    return results;
  }
}

/** Map a box from detector-map pixels to image pixels (the two axes may be scaled slightly differently). */
export function scaleBox(b: TextBox, sx: number, sy: number): TextBox {
  const ca = Math.cos(b.angle);
  const sa = Math.sin(b.angle);
  return {
    cx: b.cx * sx,
    cy: b.cy * sy,
    w: b.w * Math.hypot(sx * ca, sy * sa),
    h: b.h * Math.hypot(sx * sa, sy * ca),
    angle: foldAxisAngle(Math.atan2(sy * sa, sx * ca)),
    score: b.score,
  };
}
