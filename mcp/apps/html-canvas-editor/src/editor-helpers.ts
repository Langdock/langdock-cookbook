import { decodeHtmlEntities } from "./html.ts";
import { isTextual, type SlideComponent } from "./types.ts";

/**
 * Reconcile inline HTML `style="..."` spans when the user updates font family,
 * font size, or text color from the Style panel:
 * - Font family change strips `font-family` from inline spans so the new font takes effect.
 * - Font size change proportionally scales inline `font-size: Npx` declarations.
 * - Color change strips `color` from spans covering >= 50% of the text while preserving
 *   smaller partial accent spans.
 */
export function reconcileInlineHtmlStyle(
  html: string | undefined,
  patch: { fontFamily?: string; fontSize?: number; color?: string },
  prevFontSize: number,
  plainTextLength: number,
): string | undefined {
  if (!html) return html;
  if (patch.fontFamily === undefined && patch.fontSize === undefined && patch.color === undefined) {
    return html;
  }

  type Token =
    | { kind: "open"; raw: string; tag: string; selfClosing: boolean; textLen: number }
    | { kind: "close"; raw: string; tag: string }
    | { kind: "text"; raw: string };

  const tokens: Token[] = [];
  const stack: Array<{ tag: string; tokenIdx: number }> = [];
  const tokenRe = /(<[^>]+>)|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const tagToken = match[1];
    const textToken = match[2];
    if (tagToken) {
      const closeMatch = tagToken.match(/^<\/\s*([a-z0-9-]+)\s*>$/i);
      if (closeMatch) {
        const closingTag = closeMatch[1]!.toLowerCase();
        tokens.push({ kind: "close", raw: tagToken, tag: closingTag });
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i]!.tag === closingTag) {
            stack.splice(i, 1);
            break;
          }
        }
        continue;
      }
      const openMatch = tagToken.match(/^<\s*([a-z0-9-]+)([\s\S]*?)(\/?)>$/i);
      if (openMatch) {
        const tag = openMatch[1]!.toLowerCase();
        const selfClosing = openMatch[3] === "/" || tag === "br";
        const idx = tokens.length;
        tokens.push({ kind: "open", raw: tagToken, tag, selfClosing, textLen: 0 });
        if (!selfClosing) {
          stack.push({ tag, tokenIdx: idx });
        }
        continue;
      }
      tokens.push({ kind: "text", raw: tagToken });
    } else if (textToken) {
      tokens.push({ kind: "text", raw: textToken });
      const len = decodeHtmlEntities(textToken).length;
      for (const frame of stack) {
        const openTok = tokens[frame.tokenIdx];
        if (openTok && openTok.kind === "open") {
          openTok.textLen += len;
        }
      }
    }
  }

  const totalTextLen = plainTextLength > 0
    ? plainTextLength
    : tokens.reduce((sum, t) => sum + (t.kind === "text" ? decodeHtmlEntities(t.raw).length : 0), 0);

  return tokens
    .map((tok) => {
      if (tok.kind !== "open") return tok.raw;
      return tok.raw.replace(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/i, (_full, _quoted, dq, sq) => {
        const styleVal = decodeHtmlEntities(dq ?? sq ?? "");
        const kept: string[] = [];
        for (const decl of styleVal.split(";")) {
          const colon = decl.indexOf(":");
          if (colon <= 0) continue;
          const prop = decl.slice(0, colon).trim().toLowerCase();
          const val = decl.slice(colon + 1).trim();
          if (!val) continue;
          if (prop === "font-family" && patch.fontFamily !== undefined) {
            continue;
          }
          if (prop === "color" && patch.color !== undefined) {
            if (totalTextLen > 0 && tok.textLen / totalTextLen >= 0.5) {
              continue;
            }
          }
          if (prop === "font-size" && patch.fontSize !== undefined && prevFontSize > 0) {
            const pxMatch = val.match(/^([\d.]+)px$/i);
            if (pxMatch) {
              const oldPx = Number(pxMatch[1]);
              if (Number.isFinite(oldPx) && oldPx > 0) {
                const scaled = Math.max(8, Math.round(oldPx * (patch.fontSize / prevFontSize) * 10) / 10);
                kept.push(`font-size:${scaled}px`);
                continue;
              }
            }
          }
          kept.push(`${prop}:${val}`);
        }
        return kept.length ? `style="${kept.join(";")}"` : "";
      }).replace(/\s+>/g, ">");
    })
    .join("");
}

/**
 * When editing a `whiteSpace: "nowrap"` text label (such as a button or select
 * control label), widen the label to fit `requiredWidth` and, when grouped in
 * a `grp-ctrl-*` control, widen enclosing control containers and shift
 * right-aligned icons/chevrons so nothing clips or overlaps.
 */
export function adjustNoWrapControlWidth(
  components: SlideComponent[],
  comp: SlideComponent,
  requiredWidth: number,
): { deltaW: number; updatedIds: string[] } {
  if (comp.whiteSpace !== "nowrap") return { deltaW: 0, updatedIds: [] };
  const targetWidth = Math.ceil(requiredWidth);
  if (targetWidth <= comp.width) return { deltaW: 0, updatedIds: [] };
  const prevWidth = comp.width;
  const deltaW = targetWidth - prevWidth;
  comp.width = targetWidth;
  const updatedIds = [comp.id];

  if (comp.groupId?.startsWith("grp-ctrl")) {
    for (const sib of components) {
      if (sib.groupId !== comp.groupId || sib.id === comp.id) continue;
      if (
        sib.type === "container" &&
        sib.x <= comp.x + 8 &&
        sib.x + sib.width >= comp.x + prevWidth - 8 &&
        sib.y <= comp.y + 8 &&
        sib.y + sib.height >= comp.y + comp.height - 8
      ) {
        sib.width = Math.round(sib.width + deltaW);
        updatedIds.push(sib.id);
      } else if ((sib.type === "image" || sib.type === "container") && sib.x >= comp.x + prevWidth - 16) {
        sib.x = Math.round(sib.x + deltaW);
        updatedIds.push(sib.id);
      }
    }
  }

  return { deltaW, updatedIds };
}

/**
 * Partition members of a table group into grid `cells`, outer table wrapper
 * `bgContainers`, and `nestedDecorations` (badges, icons, status dots enclosed
 * inside a table cell), then cluster `cells` into rows and columns.
 */
export function analyzeTableMembers(members: SlideComponent[]): {
  cells: SlideComponent[];
  bgContainers: SlideComponent[];
  nestedDecorations: SlideComponent[];
  rows: SlideComponent[][];
  cols: SlideComponent[][];
} | null {
  if (!members.length) return null;

  const bgContainers: SlideComponent[] = [];
  const candidates: SlideComponent[] = [];
  const textualCount = members.filter((c) => isTextual(c)).length;

  for (const m of members) {
    if (m.type === "container" && textualCount >= 2) {
      const enclosed = members.filter(
        (other) =>
          other.id !== m.id &&
          other.x >= m.x - 8 &&
          other.y >= m.y - 8 &&
          other.x + other.width <= m.x + m.width + 8 &&
          other.y + other.height <= m.y + m.height + 8,
      );
      if (enclosed.length >= 2) {
        bgContainers.push(m);
        continue;
      }
    }
    candidates.push(m);
  }

  const nestedDecorations: SlideComponent[] = [];
  const cells: SlideComponent[] = [];
  for (const m of candidates) {
    const mArea = Math.max(1, m.width * m.height);
    const enclosedByCell = candidates.some((outer) => {
      if (outer.id === m.id) return false;
      const outerArea = Math.max(1, outer.width * outer.height);
      const fitsInside =
        m.x >= outer.x - 2 &&
        m.y >= outer.y - 2 &&
        m.x + m.width <= outer.x + outer.width + 2 &&
        m.y + m.height <= outer.y + outer.height + 2;
      if (!fitsInside) return false;
      // If outer is a textual cell, any strictly smaller child (badge/icon/dot) is a nested decoration.
      const outerIsText = outer.type === "text" || outer.type === "input" || outer.type === "arrow";
      const mIsText = m.type === "text" || m.type === "input" || m.type === "arrow";
      if (outerIsText) return mArea < outerArea * 0.85;
      // If outer is a container cell and m is a much smaller non-textual decoration (e.g. status dot/icon), filter it.
      if (outer.type === "container" && !mIsText) return mArea < outerArea * 0.6;
      return false;
    });
    if (enclosedByCell) {
      nestedDecorations.push(m);
    } else {
      cells.push(m);
    }
  }

  if (!cells.length) return null;

  const sortedByY = [...cells].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: SlideComponent[][] = [];
  for (const cell of sortedByY) {
    const lastRow = rows[rows.length - 1];
    if (lastRow && Math.abs(cell.y - lastRow[0]!.y) <= 16) {
      lastRow.push(cell);
    } else {
      rows.push([cell]);
    }
  }
  for (const r of rows) r.sort((a, b) => a.x - b.x);

  const sortedByX = [...cells].sort((a, b) => a.x - b.x || a.y - b.y);
  const cols: SlideComponent[][] = [];
  for (const cell of sortedByX) {
    const lastCol = cols[cols.length - 1];
    if (lastCol && Math.abs(cell.x - lastCol[0]!.x) <= 16) {
      lastCol.push(cell);
    } else {
      cols.push([cell]);
    }
  }
  for (const col of cols) col.sort((a, b) => a.y - b.y);

  return { cells, bgContainers, nestedDecorations, rows, cols };
}

/**
 * Pick the template row to clone when adding a new table row: choose the last
 * row matching the modal column count (tie-breaking by largest column count)
 * so colspan summary footers don't collapse new body rows.
 */
export function selectTemplateTableRow(rows: SlideComponent[][]): SlideComponent[] {
  if (!rows.length) return [];
  if (rows.length === 1) return rows[0]!;
  const freq = new Map<number, number>();
  for (const row of rows) {
    freq.set(row.length, (freq.get(row.length) ?? 0) + 1);
  }
  let targetLen = rows[rows.length - 1]!.length;
  let bestCount = -1;
  for (const [len, count] of freq.entries()) {
    if (count > bestCount || (count === bestCount && len > targetLen)) {
      bestCount = count;
      targetLen = len;
    }
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.length === targetLen) return rows[i]!;
  }
  return rows[rows.length - 1]!;
}

/**
 * Undo-coalescing controller for Style-panel text inputs (`#prop-text`,
 * `#prop-arrow-label`). Captures a single base snapshot on focus, applies
 * live updates during typing without pushing history per keystroke, and
 * commits ONE undo entry on blur/change if the text actually changed.
 */
export function createCoalescedTextController<TDeck>(opts: {
  getBaseDeck: () => TDeck;
  getText: () => string;
  applyLiveText: (value: string) => void;
  commitHistory: (baseDeck: TDeck) => void;
}) {
  let baseDeck: TDeck | null = null;
  let initialText = "";
  let dirty = false;

  return {
    onFocus() {
      if (baseDeck === null) {
        baseDeck = opts.getBaseDeck();
        initialText = opts.getText();
        dirty = false;
      }
    },
    onInput(value: string) {
      if (baseDeck === null) {
        baseDeck = opts.getBaseDeck();
        initialText = opts.getText();
      }
      opts.applyLiveText(value);
      dirty = true;
    },
    onCommit() {
      if (!dirty || baseDeck === null) {
        baseDeck = null;
        dirty = false;
        return;
      }
      const capturedBase = baseDeck;
      const changed = opts.getText() !== initialText;
      baseDeck = null;
      dirty = false;
      if (changed) {
        opts.commitHistory(capturedBase);
      }
    },
  };
}
