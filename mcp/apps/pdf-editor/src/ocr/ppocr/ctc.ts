/** Pure CTC decoding and word segmentation for the recogniser output. */

export type CtcChar = {
  ch: string;
  /** First and last time step (inclusive) at which this character was the arg-max. */
  t0: number;
  t1: number;
  /** Highest probability the character reached. */
  p: number;
};

export type CtcDecoded = { chars: CtcChar[]; steps: number };

export type DecodedWord = {
  text: string;
  /** Span as fractions (0..1) of the line width. */
  f0: number;
  f1: number;
  conf: number;
};

export type DecodedLine = { text: string; conf: number; words: DecodedWord[] };

/**
 * Greedy CTC decode of `steps` time steps of class probabilities starting at `offset` in `probs`
 * (row-major steps x classes). Class 0 is the blank. `allowed` (sorted class indices, including 0) restricts the
 * arg-max to characters the text layer can actually represent; null means all classes.
 */
export function ctcDecode(
  probs: ArrayLike<number>,
  offset: number,
  steps: number,
  classes: number,
  charOf: (cls: number) => string,
  allowed: Int32Array | null,
): CtcDecoded {
  const chars: CtcChar[] = [];
  let prev = 0;
  for (let t = 0; t < steps; t++) {
    const row = offset + t * classes;
    let best = 0;
    let bestP = -Infinity;
    if (allowed) {
      for (let i = 0; i < allowed.length; i++) {
        const c = allowed[i]!;
        const v = probs[row + c]!;
        if (v > bestP) {
          bestP = v;
          best = c;
        }
      }
    } else {
      for (let c = 0; c < classes; c++) {
        const v = probs[row + c]!;
        if (v > bestP) {
          bestP = v;
          best = c;
        }
      }
    }
    if (best !== 0 && best !== prev) {
      chars.push({ ch: charOf(best), t0: t, t1: t, p: bestP });
    } else if (best !== 0 && best === prev && chars.length > 0) {
      const last = chars[chars.length - 1]!;
      last.t1 = t;
      if (bestP > last.p) last.p = bestP;
    }
    prev = best;
  }
  return { chars, steps };
}

/**
 * Turn decoded characters into text and word spans. A word ends at a space character; its span runs from half a
 * time step before its first character to half a step after its last one, and neighbouring words share the midpoint
 * of the gap when their spans would overlap. Line confidence is the mean character probability.
 */
export function splitWords({ chars, steps }: CtcDecoded): DecodedLine {
  const words: DecodedWord[] = [];
  let text = "";
  let cur: { text: string; t0: number; t1: number; ps: number[] } | null = null;
  let total = 0;
  for (const c of chars) {
    total += c.p;
    text += c.ch;
    if (c.ch === " ") {
      if (cur) {
        words.push(finishWord(cur, steps));
        cur = null;
      }
      continue;
    }
    if (!cur) cur = { text: "", t0: c.t0, t1: c.t1, ps: [] };
    cur.text += c.ch;
    cur.t1 = c.t1;
    cur.ps.push(c.p);
  }
  if (cur) words.push(finishWord(cur, steps));
  for (let i = 0; i + 1 < words.length; i++) {
    const a = words[i]!;
    const b = words[i + 1]!;
    if (a.f1 > b.f0) {
      const mid = (a.f1 + b.f0) / 2;
      a.f1 = mid;
      b.f0 = mid;
    }
  }
  return {
    text: text.trim().replace(/\s+/g, " "),
    conf: chars.length ? total / chars.length : 0,
    words,
  };
}

function finishWord(w: { text: string; t0: number; t1: number; ps: number[] }, steps: number): DecodedWord {
  return {
    text: w.text,
    f0: Math.max(0, w.t0 - 0.5) / steps,
    f1: Math.min(steps, w.t1 + 1.5) / steps,
    conf: w.ps.reduce((a, b) => a + b, 0) / w.ps.length,
  };
}
