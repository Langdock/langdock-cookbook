import { TOUCHUP_DEFAULT_FONT_FAMILY, normalizeTouchUpFontFamily, touchUpFontLabel } from "./touchup-fonts.ts";
import type { Component, Page, PdfDoc } from "./types.ts";

const MAX_TEXT = 160;
const MAX_EDIT_LINES = 80;

/** Original page indexes present when the doc was opened, so deletions show up. */
export type Baseline = { sourcePages: number[] };

export function captureBaseline(doc: PdfDoc): Baseline {
  return { sourcePages: doc.pages.map((page) => page.sourceIndex).filter((index) => index >= 0) };
}

function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat);
}

function at(c: Component): string {
  return `at (${Math.round(c.x)}, ${Math.round(c.y)})`;
}

function size(c: Component): string {
  return `${Math.round(c.width)}×${Math.round(c.height)}`;
}

function describeComponent(c: Component, page: Page): string | null {
  if (c.coverFor && page.components.some((other) => other.id === c.coverFor)) return null;
  if (c.type === "text") {
    const text = c.text ?? "";
    const normalizedFont = normalizeTouchUpFontFamily(c.fontFamily);
    const fontSuffix =
      normalizedFont && normalizedFont !== TOUCHUP_DEFAULT_FONT_FAMILY
        ? ` in ${touchUpFontLabel(normalizedFont)}`
        : "";
    if (c.replaces !== undefined) {
      if (text === c.replaces) return null;
      return text.trim()
        ? `rewrote ${quote(c.replaces)} → ${quote(text)} ${at(c)}${fontSuffix}`
        : `deleted the line ${quote(c.replaces)} ${at(c)}`;
    }
    return `added text ${quote(text)} ${at(c)}${fontSuffix}`;
  }
  if (c.type === "barcode") {
    const fmt = c.barcodeFormat ?? "qrcode";
    const kind = fmt === "qrcode" ? "QR code" : `${fmt} barcode`;
    const val = c.barcodeValue ? ` ${quote(c.barcodeValue)}` : "";
    return `added a ${kind}${val} ${at(c)}, ${size(c)}`;
  }
  if (c.type === "image" && c.role === "signature") return `signed (placed a signature) ${at(c)}, ${size(c)}`;
  if (c.type === "image") return `added an image ${at(c)}, ${size(c)}`;
  if (c.role === "highlight" || c.blend === "multiply") return `highlighted an area ${at(c)}, ${size(c)}`;
  if (c.role === "whiteout") return `covered (whited out) an area ${at(c)}, ${size(c)}`;
  return `added a rectangle ${at(c)}, ${size(c)}`;
}

function describePages(doc: PdfDoc, baseline: Baseline): string[] {
  const lines: string[] = [];
  const present = new Set(doc.pages.map((page) => page.sourceIndex));
  const deleted = baseline.sourcePages.filter((index) => !present.has(index));
  if (deleted.length) lines.push(`deleted original page${deleted.length > 1 ? "s" : ""} ${deleted.map((i) => i + 1).join(", ")}`);

  const sources = doc.pages.map((page) => page.sourceIndex).filter((index) => index >= 0);
  const reordered = sources.some((index, i) => i > 0 && index < sources[i - 1]!);
  const added = doc.pages.some((page) => page.sourceIndex < 0);
  if (reordered || added) {
    const order = doc.pages.map((page) => (page.sourceIndex < 0 ? "new blank" : `original ${page.sourceIndex + 1}`));
    lines.push(`page order is now: ${order.join(", ")}`);
  }
  doc.pages.forEach((page, index) => {
    if (page.rotation) lines.push(`page ${index + 1} rotated ${page.rotation}°`);
  });
  return lines;
}

/**
 * Snapshot for `ui/update-model-context`: where and what the user changed,
 * never the full doc (image layers carry inline data URLs). Every call
 * replaces the previous snapshot, so this always describes the whole state.
 */
export function describeChanges(doc: PdfDoc, baseline: Baseline): string {
  const pageLines = describePages(doc, baseline);
  const editLines: string[] = [];
  doc.pages.forEach((page, index) => {
    for (const component of page.components) {
      const line = describeComponent(component, page);
      if (line) editLines.push(`- page ${index + 1}: ${line}`);
    }
  });

  const header = `PDF editor: changes the user made by hand to ${quote(doc.title)} (docId ${doc.id ?? "unsaved"}). Saved in the editor, not exported yet. Positions are pt from the top-left of each page.`;
  if (!pageLines.length && !editLines.length) return `${header}\nNo changes yet.`;

  const shown = editLines.slice(0, MAX_EDIT_LINES);
  const more = editLines.length - shown.length;
  return [
    header,
    ...pageLines.map((line) => `- ${line}`),
    ...shown,
    ...(more > 0 ? [`- …and ${more} more edit${more > 1 ? "s" : ""}`] : []),
  ].join("\n");
}
