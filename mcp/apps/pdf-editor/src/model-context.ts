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

export type ModelContextMode = "design" | "touchup";

export interface ModelContextSelection {
  id?: string;
  name?: string;
  kind?: string;
  /** 1-based page number where the selection lives. */
  page?: number;
  /** Number of selected items when > 1. */
  count?: number;
  /** Short plain-text preview for text/link selections (never base64). */
  preview?: string;
}

export interface ModelContextPayload {
  mode: ModelContextMode;
  docId: string;
  version: number;
  /** 1-based active page index. */
  activePage: number;
  pageCount: number;
  selection?: ModelContextSelection | null;
  hasUnsavedChanges?: boolean;
  syncError?: string | null;
  recentEdits?: string;
}

export interface BuiltModelContext {
  text: string;
  structuredContent: {
    mode: ModelContextMode;
    docId: string;
    version: number;
    activePage: number;
    pageCount: number;
    hasUnsavedChanges: boolean;
    selection?: ModelContextSelection;
    syncError?: string;
  };
  byteLength: number;
}

export const MODEL_CONTEXT_MAX_BYTES = 4096;
const MODEL_CONTEXT_TARGET_BYTES = 3900;
const DATA_URL_RE = /data:[a-zA-Z0-9.+\/-]+(?:;[a-zA-Z0-9.=+-]+)*;base64,[A-Za-z0-9+\/=_-]+/g;
const LONG_BASE64_RE = /(?<![A-Za-z0-9+\/_-])(?:[A-Za-z0-9+\/]{96,}={0,2})(?![A-Za-z0-9+\/_-])/g;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** Remove any inline data URLs or long raw base64 blobs before sending context to the host. */
export function stripBase64(input: string): string {
  return input.replace(DATA_URL_RE, "[image omitted]").replace(LONG_BASE64_RE, "[data omitted]");
}

function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(input) <= maxBytes) return input;
  const suffix = "…";
  const suffixBytes = utf8ByteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(input.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  // Avoid splitting a surrogate pair.
  let cut = lo;
  if (cut > 0) {
    const code = input.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return input.slice(0, cut).trimEnd() + suffix;
}

function sanitizeShort(value: string | undefined, maxChars: number): string | undefined {
  if (!value) return undefined;
  const cleaned = stripBase64(value).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function sanitizeSelection(selection: ModelContextSelection | null | undefined): ModelContextSelection | undefined {
  if (!selection) return undefined;
  const out: ModelContextSelection = {};
  if (selection.id) out.id = sanitizeShort(selection.id, 64);
  if (selection.name) out.name = sanitizeShort(selection.name, 64);
  if (selection.kind) out.kind = sanitizeShort(selection.kind, 32);
  if (typeof selection.page === "number" && Number.isFinite(selection.page) && selection.page >= 1) {
    out.page = Math.floor(selection.page);
  }
  if (typeof selection.count === "number" && Number.isFinite(selection.count) && selection.count >= 1) {
    out.count = Math.floor(selection.count);
  }
  const preview = sanitizeShort(selection.preview, 80);
  if (preview) out.preview = preview;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Build a concise, base64-free `ui/update-model-context` payload strictly under 4 KB UTF-8.
 */
export function buildModelContext(payload: ModelContextPayload, extraNotes?: string[]): BuiltModelContext {
  const pageCount = Math.max(1, Math.floor(payload.pageCount || 1));
  const activePage = Math.max(1, Math.min(pageCount, Math.floor(payload.activePage || 1)));
  const selection = sanitizeSelection(payload.selection);
  const syncError = sanitizeShort(payload.syncError ?? undefined, 140);
  const hasUnsavedChanges = Boolean(payload.hasUnsavedChanges);

  const structuredContent: BuiltModelContext["structuredContent"] = {
    mode: payload.mode,
    docId: payload.docId,
    version: Math.max(0, Math.floor(payload.version || 0)),
    activePage,
    pageCount,
    hasUnsavedChanges,
    ...(selection ? { selection } : {}),
    ...(syncError ? { syncError } : {}),
  };

  const modeLabel = payload.mode === "design" ? "Design mode" : "Touch-up mode";
  const summaryParts = [
    `${modeLabel} (${payload.docId}, v${structuredContent.version})`,
    `page ${activePage}/${pageCount}`,
  ];
  if (selection) {
    if (selection.count && selection.count > 1) {
      summaryParts.push(`${selection.count} items selected`);
    } else {
      const label = [selection.kind, selection.name ?? selection.id].filter(Boolean).join(" ");
      summaryParts.push(
        selection.preview ? `selected ${label || "item"} (${JSON.stringify(selection.preview)})` : `selected ${label || "item"}`,
      );
    }
  } else {
    summaryParts.push("nothing selected");
  }
  if (hasUnsavedChanges) summaryParts.push("unsaved edits pending");
  if (syncError) summaryParts.push(`sync note: ${syncError}`);

  const tool = payload.mode === "design" ? "apply_asset_edits" : "apply_pdf_edits";
  const lines = [
    `Edit this open ${modeLabel} document with ${tool} (docId and viewerDocId: ${payload.docId}). Do not import a copy.`,
    summaryParts.join(" · "),
  ];
  const edits = payload.recentEdits ? stripBase64(payload.recentEdits).trim() : "";
  if (edits) lines.push(edits);
  if (extraNotes?.length) {
    for (const note of extraNotes) {
      const cleaned = stripBase64(note).trim();
      if (cleaned) lines.push(cleaned);
    }
  }

  const structuredBytes = utf8ByteLength(JSON.stringify(structuredContent));
  const textBudget = Math.max(128, MODEL_CONTEXT_TARGET_BYTES - structuredBytes);
  const text = truncateUtf8(lines.join("\n"), textBudget);
  const byteLength = utf8ByteLength(text) + structuredBytes;

  return { text, structuredContent, byteLength };
}

/**
 * Guards `ui/update-model-context` against stale updates from an inactive mode
 * or previous document during mode switches, and deduplicates identical payloads.
 */
export class ModelContextGuard {
  private activeMode: ModelContextMode | null = null;
  private activeDocId: string | null = null;
  private epoch = 0;
  private lastKey = "";

  activate(mode: ModelContextMode, docId: string | undefined): number {
    this.epoch += 1;
    this.activeMode = mode;
    this.activeDocId = docId ?? null;
    this.lastKey = "";
    return this.epoch;
  }

  clear(): void {
    this.epoch += 1;
    this.activeMode = null;
    this.activeDocId = null;
    this.lastKey = "";
  }

  currentEpoch(): number {
    return this.epoch;
  }

  accepts(mode: ModelContextMode, docId: string, epoch?: number): boolean {
    if (!docId || this.activeMode !== mode || this.activeDocId !== docId) return false;
    if (epoch !== undefined && epoch !== this.epoch) return false;
    return true;
  }

  shouldSend(mode: ModelContextMode, docId: string, dedupeKey: string, epoch?: number): boolean {
    if (!this.accepts(mode, docId, epoch)) return false;
    if (dedupeKey === this.lastKey) return false;
    this.lastKey = dedupeKey;
    return true;
  }

  resetLastKey(): void {
    this.lastKey = "";
  }
}
