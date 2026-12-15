import type { TextItem } from "./pdf-render.ts";

type Line = TextItem & { color?: string; dividerBefore?: boolean };
const marker = /^\s*(?:[•‣◦▪●–—*-]|\(?\d+[.)]|[a-z][.)])(?:\s|$)/i;
const right = (l: Line) => l.x + l.width;
const center = (l: Line) => l.x + l.width / 2;
const overlap = (a: Line, b: Line) => Math.min(right(a), right(b)) - Math.max(a.x, b.x);

/** Return references, not copies: two identical strings can be distinct lines. */
export function paragraphAt<T extends Line>(lines: T[], anchor: T, divided?: (a: T, b: T) => boolean): T[] {
  const em = anchor.fontSize;
  if (!lines.includes(anchor) || !(em > 0)) return [];
  // Include intervening headings, labels and rules in the scan, even if they
  // cannot be members. Never jump over one to find a more convenient match.
  const column = lines.filter((l) => overlap(l, anchor) > 0).sort((a, b) => a.y - b.y);
  let run: T[] = [];
  const eligible = (l: T) =>
    l.width >= 4 * em &&
    l.height < 1.7 * em &&
    !marker.test(l.text) &&
    !/^[-_=―─]+$/.test(l.text) &&
    Math.abs(l.fontSize - em) <= 0.055 * em &&
    l.fontFamily === anchor.fontFamily &&
    l.color === anchor.color &&
    l.bold === anchor.bold &&
    // Short repeated columns are more likely table cells than prose.
    !(l.width < 10 * em && lines.some((other) => other !== l && Math.abs(l.y - other.y) < 0.35 * em));
  function fits(next: T) {
    const prev = run.at(-1)!;
    const step = next.y - prev.y;
    if (step < 0.98 * em || step > 1.65 * em || next.dividerBefore || divided?.(prev, next)) return false;
    if (run.length >= 2 && Math.abs(step - (run[1].y - run[0].y)) > 0.14 * em) return false;
    if (overlap(prev, next) < 0.78 * Math.min(prev.width, next.width)) return false;
    const all = [...run, next];
    const aligned = (rows: T[], edge: (l: T) => number) =>
      rows.every((l) => Math.abs(edge(l) - edge(rows[0])) <= 0.23 * em);
    const indent = all[0].x - all[1].x;
    return (
      aligned(all, (l) => l.x) ||
      aligned(all, right) ||
      aligned(all, center) ||
      (indent > 0 && indent <= 2.5 * em && aligned(all.slice(1), (l) => l.x))
    );
  }
  for (const line of column) {
    const ok = eligible(line);
    if (!ok || (run.length && !fits(line))) {
      if (run.includes(anchor)) break;
      run = [];
    }
    if (ok) run.push(line);
  }
  return run.length > 1 && run.includes(anchor) ? run : [];
}
