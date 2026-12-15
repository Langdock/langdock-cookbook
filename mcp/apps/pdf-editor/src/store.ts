import { validGroupId } from "./grouping.ts";
import { isDeepStrictEqual } from "node:util";
export { VersionConflictError, MissingVersionError } from "./versions.ts";
import { Versions, type RollbackOptions, type VersionEvent, checkVersion, clientId } from "./versions.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { PDFDocument, PDFName, PDFNumber } from "pdf-lib";
import { resolveRetentionConfig } from "./retention.ts";
import type { ExportPdfOptions } from "./pdf-export.ts";
import { validateImageDataUrl, validateLinkUrl } from "./asset/validate.ts";
import { extractPages, mergePdfs, pdfPageCount } from "./pdf-pages.ts";
import type { DocSource, Page, PdfDoc } from "./types.ts";
import { blankPage, emptyDoc, uid } from "./types.ts";

/**
 * Document storage keyed by doc id.
 *
 * Langdock (and other MCP hosts) call this server statelessly and send no
 * per-conversation identity, so the only safe scope is the doc id that the
 * opening tool call mints and returns. There is deliberately no "current doc".
 *
 * The original PDF bytes live next to the JSON, never inside it: the editor
 * fetches them once for rendering and the export reads them for the copy.
 */

export const MAX_PDF_BYTES = 40 * 1024 * 1024;
export const DEFAULT_DOC_STORE_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_STORE_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_SNAPSHOT_COUNT = 200;

export const MAX_PDF_DOC_PAGES = 500;
export const MAX_COMPONENTS_PER_PAGE = 1000;
export const MAX_POINTS_PER_COMPONENT = 5000;
export const MAX_PDF_DOC_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_DOC_TOTAL_IMAGE_BYTES = 40 * 1024 * 1024;

const VALID_COMPONENT_TYPES = new Set(["text", "image", "rect", "arrow", "pen", "barcode"]);
const VALID_ROTATIONS = new Set([0, 90, 180, 270]);

export class UnknownDocumentError extends Error {
  constructor(id?: string) {
    super(id ? `Unknown document ${id}` : "Unknown document");
    this.name = "UnknownDocumentError";
  }
}

type Entry<T> = { value: T; expires: number; bytes: number };

const docs = new Map<string, Entry<PdfDoc> & { versions: Versions<PdfDoc> }>();
const sources = new Map<string, Entry<Uint8Array>>();
type Snapshot = { doc: PdfDoc; source: Uint8Array | null } | { doc: { title: string }; pdfBytes: Uint8Array };
// Export options live inside the snapshot record so they expire and are evicted together with it.
const snapshots = new Map<string, Entry<Snapshot> & { options?: ExportPdfOptions }>();

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return fallback;
}

function maxDocStoreBytes(): number {
  return readPositiveIntEnv("DOC_STORE_MAX_BYTES", DEFAULT_DOC_STORE_MAX_BYTES);
}

function maxSnapshotStoreBytes(): number {
  return readPositiveIntEnv("SNAPSHOT_STORE_MAX_BYTES", DEFAULT_SNAPSHOT_STORE_MAX_BYTES);
}

function maxSnapshotCount(): number {
  return readPositiveIntEnv("MAX_SNAPSHOT_COUNT", DEFAULT_MAX_SNAPSHOT_COUNT);
}

function estimateDocBytes(doc: PdfDoc, source?: Uint8Array | null): number {
  return Buffer.byteLength(JSON.stringify(doc), "utf8") + (source?.byteLength ?? 0);
}

function pruneExpired() {
  const now = Date.now();
  for (const [key, entry] of docs) {
    if (entry.expires < now) {
      docs.delete(key);
      entry.versions.dispose(entry.value);
      sources.delete(key);
    }
  }
  for (const [key, entry] of sources) {
    if (entry.expires < now || !docs.has(key)) {
      sources.delete(key);
    }
  }
  for (const [key, entry] of snapshots) {
    if (entry.expires < now) {
      snapshots.delete(key);
    }
  }
}

function newId(): string {
  return randomBytes(16).toString("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateMetadataObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be an object`);
  }
  const keys = Object.keys(value);
  if (keys.length > 2000) {
    throw new Error(`${label} exceeds maximum key count of 2000`);
  }
  for (const key of keys) {
    const item = value[key];
    if (typeof item === "string" && item.length > 20_000) {
      throw new Error(`${label}.${key} exceeds maximum string length of 20000`);
    }
  }
  return value;
}

export function validatePdfDoc(doc: unknown): asserts doc is PdfDoc {
  if (!isPlainObject(doc)) {
    throw new Error("Document must be an object");
  }
  if (doc.title !== undefined && (typeof doc.title !== "string" || doc.title.length > 512)) {
    throw new Error("Document title must be a string of at most 512 characters");
  }
  if (doc.fileName !== undefined && (typeof doc.fileName !== "string" || doc.fileName.length > 512)) {
    throw new Error("Document fileName must be a string of at most 512 characters");
  }

  if (doc.watermark !== undefined && doc.watermark !== null) {
    const wm = validateMetadataObject(doc.watermark, "watermark");
    if (wm.text !== undefined && typeof wm.text !== "string") {
      throw new Error("watermark.text must be a string");
    }
    if (wm.opacity !== undefined && (!isFiniteNum(wm.opacity) || wm.opacity < 0 || wm.opacity > 1)) {
      throw new Error("watermark.opacity must be between 0 and 1");
    }
    if (wm.fontSize !== undefined && (!isFiniteNum(wm.fontSize) || wm.fontSize <= 0 || wm.fontSize > 400)) {
      throw new Error("watermark.fontSize must be between 0 and 400");
    }
    if (wm.angle !== undefined && !isFiniteNum(wm.angle)) {
      throw new Error("watermark.angle must be a finite number");
    }
  }

  if (doc.metadata !== undefined && doc.metadata !== null) {
    validateMetadataObject(doc.metadata, "metadata");
  }

  if (doc.headerFooter !== undefined && doc.headerFooter !== null) {
    const hf = validateMetadataObject(doc.headerFooter, "headerFooter");
    if (hf.fontSize !== undefined && (!isFiniteNum(hf.fontSize) || hf.fontSize <= 0 || hf.fontSize > 400)) {
      throw new Error("headerFooter.fontSize must be between 0 and 400");
    }
    if (hf.startPage !== undefined && (typeof hf.startPage !== "number" || !Number.isInteger(hf.startPage) || hf.startPage < 0)) {
      throw new Error("headerFooter.startPage must be a non-negative integer");
    }
    if (hf.pageNumbers !== undefined && typeof hf.pageNumbers !== "boolean") {
      throw new Error("headerFooter.pageNumbers must be a boolean");
    }
  }

  if (doc.formValues !== undefined && doc.formValues !== null) {
    const fv = validateMetadataObject(doc.formValues, "formValues");
    for (const [key, val] of Object.entries(fv)) {
      if (typeof val !== "string" && typeof val !== "boolean") {
        throw new Error(`formValues.${key} must be a string or boolean`);
      }
    }
  }

  if (!Array.isArray(doc.pages) || doc.pages.length === 0) {
    throw new Error("Document needs at least one page");
  }
  if (doc.pages.length > MAX_PDF_DOC_PAGES) {
    throw new Error(`Document cannot exceed ${MAX_PDF_DOC_PAGES} pages`);
  }

  let totalImageBytes = 0;

  for (let pageIdx = 0; pageIdx < doc.pages.length; pageIdx++) {
    const pageNum = pageIdx + 1;
    const rawPage = doc.pages[pageIdx];
    if (!isPlainObject(rawPage)) {
      throw new Error(`Page ${pageNum} must be an object`);
    }
    if (
      !isFiniteNum(rawPage.width) ||
      rawPage.width <= 0 ||
      rawPage.width > 50_000 ||
      !isFiniteNum(rawPage.height) ||
      rawPage.height <= 0 ||
      rawPage.height > 50_000
    ) {
      throw new Error(`Page ${pageNum} width and height must be positive finite numbers <= 50000`);
    }
    if (rawPage.rotation !== undefined && (typeof rawPage.rotation !== "number" || !VALID_ROTATIONS.has(rawPage.rotation))) {
      throw new Error(`Page ${pageNum} rotation must be 0, 90, 180, or 270`);
    }
    if (
      rawPage.sourceIndex !== undefined &&
      (typeof rawPage.sourceIndex !== "number" || !Number.isInteger(rawPage.sourceIndex) || rawPage.sourceIndex < -1)
    ) {
      throw new Error(`Page ${pageNum} sourceIndex must be an integer >= -1`);
    }
    if (rawPage.name !== undefined && (typeof rawPage.name !== "string" || rawPage.name.length > 512)) {
      throw new Error(`Page ${pageNum} name must be a string of at most 512 characters`);
    }
    if (rawPage.background !== undefined && (typeof rawPage.background !== "string" || rawPage.background.length > 256)) {
      throw new Error(`Page ${pageNum} background must be a string of at most 256 characters`);
    }
    if (rawPage.cropBox !== undefined && rawPage.cropBox !== null) {
      if (!isPlainObject(rawPage.cropBox)) {
        throw new Error(`Page ${pageNum} cropBox must be an object`);
      }
      const cb = rawPage.cropBox;
      if (
        !isFiniteNum(cb.x) ||
        cb.x < 0 ||
        !isFiniteNum(cb.y) ||
        cb.y < 0 ||
        !isFiniteNum(cb.width) ||
        cb.width <= 0 ||
        cb.width > 50_000 ||
        !isFiniteNum(cb.height) ||
        cb.height <= 0 ||
        cb.height > 50_000
      ) {
        throw new Error(`Page ${pageNum} cropBox has invalid dimensions`);
      }
    }

    if (rawPage.components !== undefined) {
      if (!Array.isArray(rawPage.components)) {
        throw new Error(`Page ${pageNum} components must be an array`);
      }
      if (rawPage.components.length > MAX_COMPONENTS_PER_PAGE) {
        throw new Error(`Page ${pageNum} cannot exceed ${MAX_COMPONENTS_PER_PAGE} components`);
      }
      for (let compIdx = 0; compIdx < rawPage.components.length; compIdx++) {
        const comp = rawPage.components[compIdx];
        if (!isPlainObject(comp)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} must be an object`);
        }
        if (typeof comp.type !== "string" || !VALID_COMPONENT_TYPES.has(comp.type)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} has invalid type`);
        }
        if (!isFiniteNum(comp.x) || !isFiniteNum(comp.y)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} x and y must be finite numbers`);
        }
        if (
          !isFiniteNum(comp.width) ||
          comp.width < 0 ||
          comp.width > 50_000 ||
          !isFiniteNum(comp.height) ||
          comp.height < 0 ||
          comp.height > 50_000
        ) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} width and height must be finite numbers in [0, 50000]`);
        }
        if (!isFiniteNum(comp.opacity) || comp.opacity < 0 || comp.opacity > 1) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} opacity must be between 0 and 1`);
        }
        if (comp.x2 !== undefined && !isFiniteNum(comp.x2)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} x2 must be finite`);
        }
        if (comp.y2 !== undefined && !isFiniteNum(comp.y2)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} y2 must be finite`);
        }
        if (comp.fontSize !== undefined && (!isFiniteNum(comp.fontSize) || comp.fontSize <= 0 || comp.fontSize > 400)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} fontSize must be in (0, 400]`);
        }
        if (comp.lineHeight !== undefined && (!isFiniteNum(comp.lineHeight) || comp.lineHeight <= 0 || comp.lineHeight > 20)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} lineHeight must be in (0, 20]`);
        }
        if (comp.strokeWidth !== undefined && (!isFiniteNum(comp.strokeWidth) || comp.strokeWidth < 0 || comp.strokeWidth > 200)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} strokeWidth must be in [0, 200]`);
        }
        if (
          (comp.replaces !== undefined && typeof comp.replaces !== "string") ||
          !validGroupId(comp.groupId) ||
          (comp.coverFor && comp.groupId !== undefined) ||
          (comp.coverFor !== undefined && typeof comp.coverFor !== "string") ||
          (comp.redact !== undefined && typeof comp.redact !== "boolean")
        )
          throw new Error("Invalid replacement or redaction properties");
        if (comp.text !== undefined && (typeof comp.text !== "string" || comp.text.length > 100_000)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} text exceeds maximum length`);
        }
        if (comp.name !== undefined && (typeof comp.name !== "string" || comp.name.length > 256)) {
          throw new Error(`Page ${pageNum}, component ${compIdx + 1} name exceeds maximum length`);
        }
        if (comp.points !== undefined) {
          if (!Array.isArray(comp.points) || comp.points.length > MAX_POINTS_PER_COMPONENT) {
            throw new Error(`Page ${pageNum}, component ${compIdx + 1} points exceed maximum length of ${MAX_POINTS_PER_COMPONENT}`);
          }
          for (let ptIdx = 0; ptIdx < comp.points.length; ptIdx++) {
            const pt = comp.points[ptIdx];
            if (!isPlainObject(pt) || !isFiniteNum(pt.x) || !isFiniteNum(pt.y)) {
              throw new Error(`Page ${pageNum}, component ${compIdx + 1} point ${ptIdx + 1} must have finite x and y`);
            }
          }
        }
        if (comp.link !== undefined && comp.link !== "") {
          const linkCheck = validateLinkUrl(comp.link);
          if (!linkCheck.ok) {
            throw new Error(linkCheck.message);
          }
        }
        if (comp.src !== undefined && comp.src !== "") {
          if (typeof comp.src !== "string") {
            throw new Error(`Page ${pageNum}, component ${compIdx + 1} src must be a string`);
          }
          const imgCheck = validateImageDataUrl(comp.src, `Page ${pageNum}, component ${compIdx + 1} image`, MAX_PDF_DOC_IMAGE_BYTES);
          if (!imgCheck.ok) {
            throw new Error(imgCheck.message);
          }
          totalImageBytes += imgCheck.byteLength;
          if (totalImageBytes > MAX_PDF_DOC_TOTAL_IMAGE_BYTES) {
            throw new Error("Total embedded image size exceeds 40 MB limit");
          }
        }
      }
    }
  }
}

function normalize(doc: PdfDoc, id: string, source: DocSource, hasSource: boolean): PdfDoc {
  validatePdfDoc(doc);
  doc = structuredClone(doc);
  // Do not let a client-supplied Design discriminator change the tool route.
  if ("origin" in doc) delete doc.origin;
  delete doc.supersededBy;
  return {
    ...doc,
    version: 1,
    lastEditedBy: hasSource ? "import" : source === "agent" ? "agent" : "user",
    lastEditedClientId: undefined,
    id,
    source,
    hasSource,
    updatedAt: new Date().toISOString(),
    pages: doc.pages.map((page, index) => ({
      ...page,
      name: page.name || `Page ${index + 1}`,
      sourceIndex: hasSource && typeof page.sourceIndex === "number" ? page.sourceIndex : -1,
      rotation: page.rotation ?? 0,
      background: page.background || "#ffffff",
      components: page.components ?? [],
    })),
  };
}

function put(doc: PdfDoc, nextSource?: Uint8Array | null): PdfDoc {
  const expires = Date.now() + resolveRetentionConfig().documentRetentionMs;
  pruneExpired();

  const src = nextSource === null ? undefined : (nextSource ?? sources.get(doc.id!)?.value);
  const previous = docs.get(doc.id!);
  if (previous?.value.supersededBy) throw new Error("This document has switched to editable layout view.");
  const versions = previous?.versions ?? new Versions<PdfDoc>();
  const changed = previous && previous.value.version !== doc.version;
  if (changed) versions.push(previous.value, sources.get(doc.id!)?.value);
  const liveBytes = estimateDocBytes(doc, src);
  const bytes = liveBytes + versions.bytes(src, maxDocStoreBytes() - liveBytes);

  // Re-insert so insertion order reflects most recent write for oldest-first eviction.
  docs.delete(doc.id!);
  docs.set(doc.id!, { value: doc, expires, bytes, versions });
  sources.delete(doc.id!);
  if (src) {
    sources.set(doc.id!, { value: src, expires, bytes: src.byteLength });
  }

  let totalBytes = 0;
  for (const entry of docs.values()) {
    totalBytes += entry.bytes;
  }

  const cap = maxDocStoreBytes();
  if (totalBytes > cap) {
    for (const [key, entry] of docs) {
      if (totalBytes <= cap) break;
      if (key === doc.id) continue;
      docs.delete(key);
      entry.versions.dispose(entry.value);
      sources.delete(key);
      totalBytes -= entry.bytes;
    }
  }

  if (changed) versions.emit(doc);
  return structuredClone(doc);
}

/** Page list of a PDF (displayed sizes, so /Rotate 90 pages come out landscape). */
export async function pagesFromPdf(bytes: Uint8Array): Promise<Page[]> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  return pdf.getPages().map((page, index) => {
    const unit = page.node.lookup(PDFName.of("UserUnit"));
    if (unit && (!(unit instanceof PDFNumber) || !Number.isFinite(unit.asNumber()) || unit.asNumber() <= 0))
      throw new Error("Cannot safely map this page: invalid PDF page scale.");
    const box = page.getCropBox();
    const rotation = (((Math.round(page.getRotation().angle / 90) * 90) % 360) + 360) % 360;
    const swap = rotation === 90 || rotation === 270;
    return {
      ...blankPage(swap ? box.height : box.width, swap ? box.width : box.height, `Page ${index + 1}`),
      sourceIndex: index,
    };
  });
}

export const docStore = {
  // Switch is routing state, not an undoable edit. Only the server may set it.
  switchToDesign(id: string, expectedVersion: number, target: string) {
    const entry = docs.get(id);
    if (!entry) throw new UnknownDocumentError(id);
    checkVersion(entry.value, expectedVersion);
    if (entry.value.supersededBy) throw new Error("Already switched to editable layout view.");
    entry.value = { ...entry.value, supersededBy: target };
    entry.versions.emit(entry.value);
  },
  touchViewer(id: string) {
    docs.get(id)?.versions.touchViewer();
  },
  hasActiveViewer(id: string) {
    const entry = docs.get(id);
    return !!entry && entry.expires >= Date.now() && entry.versions.hasActiveViewer();
  },
  subscribe(id: string, fn: (event: VersionEvent) => void) {
    return docs.get(id)?.versions.subscribe(fn) ?? (() => {});
  },
  rollback(id: string, expectedVersion: number, opts: RollbackOptions = {}) {
    pruneExpired();
    const entry = docs.get(id);
    if (!entry) throw new Error("Unknown document");
    const { doc, source, restoredFromVersion } = entry.versions.restore(entry.value, expectedVersion, opts);
    return { doc: put(doc, source ?? null), restoredFromVersion };
  },
  get(id: string | undefined): PdfDoc | undefined {
    if (!id) return undefined;
    pruneExpired();
    return structuredClone(docs.get(id)?.value);
  },

  /** Original PDF for a doc, if it was created from one. */
  getSource(id: string | undefined): Uint8Array | undefined {
    if (!id) return undefined;
    pruneExpired();
    return sources.get(id)?.value;
  },

  create(doc: PdfDoc, source: DocSource): PdfDoc {
    return put(normalize(doc, newId(), source, false));
  },

  createBlank(title = "Untitled document"): PdfDoc {
    return this.create(emptyDoc(title), "user");
  },

  /** New doc from a PDF: one page per page, edits empty, bytes kept aside. */
  async createFromPdf(bytes: Uint8Array, fileName: string, source: DocSource, title?: string): Promise<PdfDoc> {
    if (bytes.length > MAX_PDF_BYTES) throw new Error(`PDF is too large (${Math.round(bytes.length / 1e6)} MB, limit 40 MB)`);
    const pages = await pagesFromPdf(bytes);
    const id = newId();
    const doc = normalize({ ...emptyDoc(title ?? titleFromFileName(fileName)), fileName, pages }, id, source, true);
    return put(doc, bytes);
  },

  /**
   * New doc from a subset of `doc`'s pages (0-based indices into doc.pages,
   * in the given order). Edits stay editable: the original pages those
   * pages refer to are pulled into a new source PDF and re-indexed.
   */
  async createFromPages(doc: PdfDoc, indices: number[], title: string, source: DocSource = "user"): Promise<PdfDoc> {
    const picked = indices.map((index) => doc.pages[index]).filter((page): page is Page => !!page);
    if (!picked.length) throw new Error("No pages selected");
    const bytes = this.getSource(doc.id);
    const used = [...new Set(picked.map((page) => page.sourceIndex).filter((index) => index >= 0))];
    const remap = new Map(used.map((sourceIndex, position) => [sourceIndex, position]));
    const pages = picked.map((page) => ({
      ...structuredClone(page),
      id: uid("page"),
      sourceIndex: bytes && remap.has(page.sourceIndex) ? remap.get(page.sourceIndex)! : -1,
    }));
    const id = newId();
    const hasSource = !!bytes && used.length > 0;
    const extractedBytes = hasSource ? await extractPages(bytes!, used, title) : undefined;
    const fileName = doc.fileName ? doc.fileName.replace(/(\.pdf)?$/i, ` - ${title}.pdf`) : `${title}.pdf`;
    return put(normalize({ ...emptyDoc(title), fileName, pages }, id, source, hasSource), extractedBytes);
  },

  /**
   * Append every page of another PDF to an existing doc. Its edits are kept
   * (the original pages keep their indices; the new ones follow).
   */
  async appendPdf(id: string, bytes: Uint8Array, opts: { expectedVersion?: number; clientId?: string } = {}): Promise<PdfDoc> {
    const doc = this.get(id);
    if (!doc) throw new UnknownDocumentError(id);
    if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
    checkVersion(doc, opts.expectedVersion, false);
    const existing = this.getSource(id);
    const offset = existing ? await pdfPageCount(existing) : 0;
    const merged = existing ? await mergePdfs([existing, bytes]) : bytes;
    if (merged.length > MAX_PDF_BYTES) throw new Error("Merged PDF would exceed 40 MB");
    const appended = (await pagesFromPdf(bytes)).map((page, index) => ({
      ...page,
      name: `Page ${doc.pages.length + index + 1}`,
      sourceIndex: page.sourceIndex + offset,
    }));
    const normalized = normalize({ ...doc, pages: [...doc.pages, ...appended] }, id, doc.source, true);
    const current = this.get(id);
    if (!current) throw new UnknownDocumentError(id);
    checkVersion(current, doc.version);
    return put(
      { ...normalized, version: doc.version + 1, lastEditedBy: "ui-action", lastEditedClientId: clientId(opts.clientId) },
      merged,
    );
  },

  /**
   * Overwrite an existing doc. Unknown or evicted ids are rejected so clients
   * cannot mint or resurrect arbitrary ids. The source bytes stay with the id.
   */
  save(
    doc: PdfDoc,
    source: DocSource | "ui-action" | "import" = "user",
    opts: { expectedVersion?: number; clientId?: string; requireVersion?: boolean } = {},
  ): PdfDoc {
    const existing = this.get(doc.id);
    if (!existing) throw new UnknownDocumentError(doc.id);
    const bytes = sources.get(existing.id!)?.value;
    checkVersion(existing, opts.expectedVersion, opts.requireVersion ?? false);
    const next = normalize(
      { ...doc, title: doc.title ?? existing.title, fileName: doc.fileName ?? existing.fileName },
      existing.id!,
      source === "agent" ? "agent" : "user",
      !!bytes,
    );
    const editable = ({ title, fileName, pages, watermark, metadata, headerFooter, formValues, flattenForms }: PdfDoc) => ({
      title,
      fileName,
      pages,
      watermark,
      metadata,
      headerFooter,
      formValues,
      flattenForms,
    });
    if (isDeepStrictEqual(editable(existing), editable(next))) return existing;
    return put({
      ...next,
      version: existing.version + 1,
      lastEditedBy: source === "sample" ? "import" : source,
      lastEditedClientId: clientId(opts.clientId),
    });
  },

  /** Immutable copy for a one-off download link. */
  snapshot(doc: PdfDoc, extra?: { options?: ExportPdfOptions; optionsBytes?: number }): string {
    validatePdfDoc(doc);
    pruneExpired();
    const source = this.getSource(doc.id) ?? null;
    const cloned = structuredClone(doc);
    return this.storeSnapshot({ doc: cloned, source }, extra);
  },

  storeSnapshot(value: Snapshot, extra?: { options?: ExportPdfOptions; optionsBytes?: number }): string {
    const bytes =
      ("pdfBytes" in value ? value.pdfBytes.byteLength : estimateDocBytes(value.doc, value.source)) + (extra?.optionsBytes ?? 0);
    pruneExpired();
    const id = randomUUID();
    snapshots.set(id, {
      value,
      expires: Date.now() + resolveRetentionConfig().downloadRetentionMs,
      bytes,
      ...(extra?.options ? { options: extra.options } : {}),
    });

    const maxCount = maxSnapshotCount();
    const maxBytes = maxSnapshotStoreBytes();
    let totalBytes = 0;
    for (const entry of snapshots.values()) {
      totalBytes += entry.bytes;
    }
    if (snapshots.size > maxCount || totalBytes > maxBytes) {
      for (const [key, entry] of snapshots) {
        if (snapshots.size <= maxCount && totalBytes <= maxBytes) break;
        if (key === id) continue;
        snapshots.delete(key);
        totalBytes -= entry.bytes;
      }
    }

    return id;
  },

  readSnapshot(id: string): Snapshot | undefined {
    pruneExpired();
    return snapshots.get(id)?.value;
  },

  /** Export options saved with a download snapshot (they share its lifetime). */
  readSnapshotOptions(id: string): ExportPdfOptions | undefined {
    pruneExpired();
    return snapshots.get(id)?.options;
  },

  /** Remove everything that has expired. Safe to call at any time; never extends a lifetime. */
  sweep: () => pruneExpired(),
};

export function titleFromFileName(fileName: string): string {
  return (
    fileName
      .replace(/\.[^.]+$/, "")
      .replace(/[-_]+/g, " ")
      .trim() || "Imported PDF"
  );
}
