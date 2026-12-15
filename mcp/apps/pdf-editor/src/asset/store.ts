import { Versions, type RollbackOptions, type VersionEvent, checkVersion, clientId } from "../versions.ts";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PDFDocument } from "pdf-lib";
import { docStore, MAX_PDF_BYTES, titleFromFileName } from "../store.ts";
import { getFontRegistry } from "./fonts.ts";
import { applyOps as runOps, applyOpsWithPlan, type DecodedOpImage } from "./ops.ts";
import { resolveRetentionConfig } from "../retention.ts";
import { exportAssetPdf, readEmbeddedSource } from "./pdf-export.ts";
import { importPdf } from "./pdf-import.ts";
import type { AssetDoc, AssetOp, AssetPage, ImportReport, OpResult } from "./types.ts";
import { MAX_ASSET_PAGES, validatePages } from "./validate.ts";

const MM2PT = 72 / 25.4;

/** Default total byte cap across stored docs (including embedded image data URLs) and backgrounds. */
export const DEFAULT_ASSET_STORE_MAX_BYTES = 512 * 1024 * 1024;

type DocEntry = { versions: Versions<AssetDoc>; value: AssetDoc; expires: number; bytes: number };
type BgEntry = { value: Uint8Array; expires: number };

const docs = new Map<string, DocEntry>();
const backgrounds = new Map<string, BgEntry>();

function maxStoreBytes(): number {
  const raw = process.env.ASSET_STORE_MAX_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_ASSET_STORE_MAX_BYTES;
}

function estimateEntryBytes(doc: AssetDoc, background?: Uint8Array): number {
  // Image data URLs live inside `doc.pages`, so JSON byte length captures them directly.
  return Buffer.byteLength(JSON.stringify(doc.pages), "utf8") + (background?.byteLength ?? 0);
}

function pruneAll() {
  const now = Date.now();
  for (const [key, entry] of docs) {
    if (entry.expires < now) {
      docs.delete(key);
      entry.versions.dispose(entry.value);
      backgrounds.delete(key);
    }
  }
  for (const [key, entry] of backgrounds) {
    if (entry.expires < now || !docs.has(key)) {
      backgrounds.delete(key);
    }
  }
}

function newId(): string {
  return randomBytes(16).toString("hex");
}

/** Compare final state, including generated names and indirect multi-block edits. */
export function changedBlocks(before: AssetDoc, after: AssetDoc) {
  const previous = new Map(before.pages.flatMap(p => p.blocks.map(b => [b.name, b] as const)));
  return after.pages.flatMap((p, i) => p.blocks
    .filter(b => !isDeepStrictEqual(previous.get(b.name), b))
    .map(b => ({ page: i + 1, name: b.name, type: b.type,
      ...(b.type === "text" ? { text: b.content.slice(0, 80) } : {}) })));
}

function put(doc: AssetDoc, background?: Uint8Array): AssetDoc {
  const expires = Date.now() + resolveRetentionConfig().documentRetentionMs;
  pruneAll();

  const bg = background ?? backgrounds.get(doc.id)?.value;
  const previous = docs.get(doc.id!);
  const versions = previous?.versions ?? new Versions<AssetDoc>();
  const changed = previous && previous.value.version !== doc.version;
  if (changed) {
    versions.push(previous.value, backgrounds.get(doc.id!)?.value);
    const names = changedBlocks(previous.value, doc).map(b => b.name);
    doc = { ...doc, recentBlockNames: [...new Set([...names, ...(previous.value.recentBlockNames ?? [])])].slice(0, 32) };
  }
  const liveBytes = estimateEntryBytes(doc, bg);
  const bytes = liveBytes + versions.bytes(bg, maxStoreBytes() - liveBytes);

  // Re-insert so insertion order reflects most recent write for oldest-first eviction.
  docs.delete(doc.id);
  docs.set(doc.id, { value: doc, expires, bytes, versions });
  if (bg) {
    backgrounds.delete(doc.id);
    backgrounds.set(doc.id, { value: bg, expires });
  }

  let totalBytes = 0;
  for (const entry of docs.values()) {
    totalBytes += entry.bytes;
  }

  const cap = maxStoreBytes();
  if (totalBytes > cap) {
    for (const [key, entry] of docs) {
      if (totalBytes <= cap) break;
      if (key === doc.id) continue;
      docs.delete(key);
      entry.versions.dispose(entry.value);
      backgrounds.delete(key);
      totalBytes -= entry.bytes;
    }
  }

  if (changed) versions.emit(doc);
  return structuredClone(doc);
}

export type PageMutationAction = "add" | "duplicate" | "delete" | "move";

export interface MutatePagesInput {
  baseVersion: number;
  action: PageMutationAction;
  clientId?: string;
  pageIndex?: number;
  toIndex?: number;
}

export type MutatePagesResult =
  | { ok: true; doc: AssetDoc }
  | { ok: false; reason: "unknown"; error: string }
  | { ok: false; reason: "conflict"; conflict: true; doc: AssetDoc }
  | { ok: false; reason: "invalid"; error: string };

function uniqueBlockName(baseName: string, used: Set<string>): string {
  const trimmed = baseName.trim() || "block";
  let candidate = `${trimmed}-copy`;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${trimmed}-copy${n++}`;
  }
  used.add(candidate);
  return candidate;
}

export const assetStore = {
  /** Remove everything that has expired. Safe to call at any time; never extends a lifetime. */
  sweep: () => pruneAll(),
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
    pruneAll();
    const entry = docs.get(id);
    if (!entry) throw new Error("Unknown document");
    const { doc, source, restoredFromVersion } = entry.versions.restore(entry.value, expectedVersion, opts);

    return { doc: put(doc, source), restoredFromVersion };
  },
  /** Open a PDF: restore the embedded source if present, else run the importer. Returns null when report.designMode is false. */
  async createFromPdf(
    bytes: Uint8Array,
    fileName: string,
    title?: string,
    conversion?: { sourceDocId: string; version: number },
  ): Promise<{ doc: AssetDoc; report?: ImportReport } | { doc: null; report: ImportReport }> {
    if (bytes.length > MAX_PDF_BYTES) {
      throw new Error(`PDF is too large (${Math.round(bytes.length / 1e6)} MB, limit 40 MB)`);
    }

    // An embedded design predates any overlays. Import the rendered pages instead.
    const embedded = conversion ? null : await readEmbeddedSource(bytes);
    if (embedded) {
      const id = newId();
      const version = Number.isSafeInteger(embedded.version) && embedded.version >= 1 ? embedded.version : 1;
      const doc: AssetDoc = {
        id,
        title: title ?? (embedded.title || titleFromFileName(fileName)),
        fileName,
        version,
        updatedAt: new Date().toISOString(),
        lastEditedBy: "import",
        origin: "embedded-source",
        pages: structuredClone(embedded.pages),
      };
      return { doc: put(doc, embedded.background) };
    }

    const { pages, background, report } = await importPdf(bytes);
    // No awaits between checking the source and publishing both sides of the link.
    if (conversion) {
      const current = docStore.get(conversion.sourceDocId);
      if (!current || current.supersededBy || current.version !== conversion.version)
        throw new Error("The original changed while opening the layout. Reopen it and try again.");
    }
    if (!report.designMode) {
      return { doc: null, report };
    }

    const id = newId();
    const doc: AssetDoc = {
      id,
      title: title ?? titleFromFileName(fileName),
      fileName,
      version: 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "import",
      origin: "import",
      ...(conversion ? { sourceDocId: conversion.sourceDocId } : {}),
      pages: structuredClone(pages),
      importReport: report,
      importWarnings: report.warnings,
    };
    const saved = put(doc, background);
    if (conversion) docStore.switchToDesign(conversion.sourceDocId, conversion.version, id);
    return { doc: saved, report };
  },

  get(id: string | undefined): AssetDoc | undefined {
    if (!id) return undefined;
    pruneAll();
    const entry = docs.get(id);
    return entry ? structuredClone(entry.value) : undefined;
  },

  getBackground(id: string | undefined): Uint8Array | undefined {
    if (!id) return undefined;
    pruneAll();
    return backgrounds.get(id)?.value;
  },

  /** Whole-document save from the editor UI. Rejects when baseVersion is not current or pages fail validation. */
  saveFromUser(
    id: string,
    baseVersion: number,
    pages: AssetPage[],
    editedClientId?: string,
  ): { ok: true; doc: AssetDoc } | { ok: false; reason: "unknown" | "conflict" | "invalid"; doc?: AssetDoc; error?: string } {
    pruneAll();
    const existing = docs.get(id)?.value;
    if (!existing) return { ok: false, reason: "unknown" };
    if (existing.version !== baseVersion) {
      return { ok: false, reason: "conflict", doc: structuredClone(existing) };
    }

    const checked = validatePages(pages, {
      pageSizes: existing.pages.map((p) => ({ width: p.width, height: p.height })),
      fonts: getFontRegistry(),
    });
    if (!checked.ok) {
      return { ok: false, reason: "invalid", error: checked.error };
    }

    const nextPages = structuredClone(pages);
    if (isDeepStrictEqual(existing.pages, nextPages)) {
      return { ok: true, doc: structuredClone(existing) };
    }

    const updated: AssetDoc = {
      ...existing,
      version: existing.version + 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "user",
      lastEditedClientId: clientId(editedClientId),
      pages: nextPages,
    };
    return { ok: true, doc: put(updated) };
  },

  applyOps(
    id: string,
    baseVersion: number,
    ops: AssetOp[],
    images: ReadonlyArray<DecodedOpImage>,
  ): { ok: true; doc: AssetDoc; results: OpResult[] } | { ok: false; reason: "unknown" | "conflict"; doc?: AssetDoc } {
    pruneAll();
    const existing = docs.get(id)?.value;
    if (!existing) return { ok: false, reason: "unknown" };
    if (existing.version !== baseVersion) {
      return { ok: false, reason: "conflict", doc: structuredClone(existing) };
    }

    const { pages: nextPages, results } = runOps(existing.pages, ops, images, getFontRegistry());
    if (isDeepStrictEqual(existing.pages, nextPages)) {
      return { ok: true, doc: structuredClone(existing), results };
    }

    const updated: AssetDoc = {
      ...existing,
      version: existing.version + 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "agent",
      lastEditedClientId: undefined,
      pages: nextPages,
    };
    return { ok: true, doc: put(updated), results };
  },

  async applyEdits(
    id: string,
    baseVersion: number,
    ops: AssetOp[],
    images: ReadonlyArray<DecodedOpImage>,
    opts: { atomic?: boolean; dryRun?: boolean } = {},
  ): Promise<
    | { ok: true; doc: AssetDoc; results: OpResult[]; background?: Uint8Array; rejected?: boolean }
    | { ok: false; reason: "unknown" | "conflict"; doc?: AssetDoc }
  > {
    pruneAll();
    const existing = docs.get(id)?.value;
    const background = backgrounds.get(id)?.value;
    if (!existing) return { ok: false, reason: "unknown" };
    if (existing.version !== baseVersion) {
      return { ok: false, reason: "conflict", doc: structuredClone(existing) };
    }

    const {
      pages: nextPages,
      results,
      bgPlan,
    } = applyOpsWithPlan(existing.pages, ops, images, getFontRegistry(), {
      allowPageOps: true,
    });
    const validated = validatePages(nextPages, { pageSizes: nextPages, fonts: getFontRegistry() });
    if (!validated.ok) {
      const last = [...results].reverse().find((r) => r.ok);
      if (last) {
        last.ok = false;
        last.message = validated.error;
      }
      return { ok: true, doc: structuredClone(existing), results, rejected: true };
    }
    if (opts.atomic !== false && results.some((r) => !r.ok))
      return { ok: true, doc: structuredClone(existing), results, rejected: true };
    const bgPlanIsIdentity =
      bgPlan.length === existing.pages.length && bgPlan.every((entry, idx) => entry.kind === "existing" && entry.index === idx);

    if (bgPlanIsIdentity && isDeepStrictEqual(existing.pages, nextPages)) {
      return { ok: true, doc: structuredClone(existing), results };
    }

    let nextBackground: Uint8Array | undefined;
    if (!bgPlanIsIdentity) {
      if (!background) {
        return { ok: false, reason: "unknown" };
      }
      const srcBg = await PDFDocument.load(background, { ignoreEncryption: true, updateMetadata: false });
      const outBg = await PDFDocument.create();
      for (const entry of bgPlan) {
        if (entry.kind === "existing") {
          const [copied] = await outBg.copyPages(srcBg, [entry.index]);
          outBg.addPage(copied!);
        } else {
          outBg.addPage([entry.width * MM2PT, entry.height * MM2PT]);
        }
      }
      nextBackground = new Uint8Array(await outBg.save());
    }

    const latest = docs.get(id)?.value;
    if (!latest) {
      return { ok: false, reason: "unknown" };
    }
    if (latest.version !== baseVersion) {
      return { ok: false, reason: "conflict", doc: structuredClone(latest) };
    }

    const updated: AssetDoc = {
      ...latest,
      version: latest.version + 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "agent",
      lastEditedClientId: undefined,
      pages: nextPages,
    };
    if (opts.dryRun) return { ok: true, doc: { ...updated, version: baseVersion }, background: nextBackground ?? background, results };
    return { ok: true, doc: put(updated, nextBackground), results };
  },

  async mutatePages(id: string, input: MutatePagesInput): Promise<MutatePagesResult> {
    pruneAll();
    const existing = docs.get(id)?.value;
    const background = backgrounds.get(id)?.value;
    if (!existing || !background) {
      return { ok: false, reason: "unknown", error: "Unknown asset" };
    }

    const { baseVersion, action, pageIndex, toIndex, clientId: editedClientId } = input;
    if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion)) {
      return { ok: false, reason: "invalid", error: "baseVersion must be an integer." };
    }
    if (action !== "add" && action !== "duplicate" && action !== "delete" && action !== "move") {
      return { ok: false, reason: "invalid", error: `Invalid page action "${String(action)}".` };
    }
    if (existing.version !== baseVersion) {
      return { ok: false, reason: "conflict", conflict: true, doc: structuredClone(existing) };
    }

    const pageCount = existing.pages.length;
    const nextPages = structuredClone(existing.pages);
    const bgDoc = await PDFDocument.load(background, { ignoreEncryption: true, updateMetadata: false });
    if (bgDoc.getPageCount() !== pageCount) {
      return { ok: false, reason: "invalid", error: "Background PDF page count does not match document pages." };
    }

    let nextBackground: Uint8Array;

    switch (action) {
      case "add": {
        if (pageCount >= MAX_ASSET_PAGES) {
          return { ok: false, reason: "invalid", error: `Document cannot exceed ${MAX_ASSET_PAGES} pages.` };
        }
        if (pageIndex !== undefined && (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount)) {
          return {
            ok: false,
            reason: "invalid",
            error: `pageIndex ${String(pageIndex)} is out of bounds (0-${pageCount - 1}).`,
          };
        }
        const insertIndex = pageIndex !== undefined ? pageIndex + 1 : pageCount;
        const refPage = pageIndex !== undefined ? existing.pages[pageIndex] : existing.pages[pageCount - 1];
        const width = refPage?.width ?? 210;
        const height = refPage?.height ?? 297;
        nextPages.splice(insertIndex, 0, { width, height, blocks: [] });

        const widthPt = width * MM2PT;
        const heightPt = height * MM2PT;
        if (insertIndex >= bgDoc.getPageCount()) {
          bgDoc.addPage([widthPt, heightPt]);
        } else {
          bgDoc.insertPage(insertIndex, [widthPt, heightPt]);
        }
        nextBackground = new Uint8Array(await bgDoc.save());
        break;
      }

      case "duplicate": {
        if (pageCount >= MAX_ASSET_PAGES) {
          return { ok: false, reason: "invalid", error: `Document cannot exceed ${MAX_ASSET_PAGES} pages.` };
        }
        const idx = pageIndex ?? 0;
        if (!Number.isInteger(idx) || idx < 0 || idx >= pageCount) {
          return {
            ok: false,
            reason: "invalid",
            error: `pageIndex ${String(idx)} is out of bounds (0-${pageCount - 1}).`,
          };
        }
        const usedNames = new Set<string>();
        for (const page of existing.pages) {
          for (const block of page.blocks) {
            usedNames.add(block.name);
          }
        }
        const clonedPage = structuredClone(existing.pages[idx]!);
        for (const block of clonedPage.blocks) {
          block.name = uniqueBlockName(block.name, usedNames);
        }
        const insertIndex = idx + 1;
        nextPages.splice(insertIndex, 0, clonedPage);

        const [copiedPage] = await bgDoc.copyPages(bgDoc, [idx]);
        bgDoc.insertPage(insertIndex, copiedPage!);
        nextBackground = new Uint8Array(await bgDoc.save());
        break;
      }

      case "delete": {
        if (pageCount <= 1) {
          return { ok: false, reason: "invalid", error: "Cannot delete the only remaining page." };
        }
        if (pageIndex === undefined || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
          return {
            ok: false,
            reason: "invalid",
            error: `pageIndex ${String(pageIndex)} is out of bounds (0-${pageCount - 1}).`,
          };
        }
        nextPages.splice(pageIndex, 1);
        bgDoc.removePage(pageIndex);
        nextBackground = new Uint8Array(await bgDoc.save());
        break;
      }

      case "move": {
        if (pageIndex === undefined || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
          return {
            ok: false,
            reason: "invalid",
            error: `pageIndex ${String(pageIndex)} is out of bounds (0-${pageCount - 1}).`,
          };
        }
        if (toIndex === undefined || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= pageCount) {
          return {
            ok: false,
            reason: "invalid",
            error: `toIndex ${String(toIndex)} is out of bounds (0-${pageCount - 1}).`,
          };
        }
        if (pageIndex === toIndex) {
          const latest = this.get(id);
          if (!latest) return { ok: false, reason: "unknown", error: "Unknown asset" };
          if (latest.version !== baseVersion) return { ok: false, reason: "conflict", conflict: true, doc: latest };
          return { ok: true, doc: latest };
        }
        const [movedPage] = nextPages.splice(pageIndex, 1);
        nextPages.splice(toIndex, 0, movedPage!);

        const order = bgDoc.getPageIndices();
        const [movedBgIdx] = order.splice(pageIndex, 1);
        order.splice(toIndex, 0, movedBgIdx!);
        const reordered = await PDFDocument.create();
        const copied = await reordered.copyPages(bgDoc, order);
        for (const page of copied) {
          reordered.addPage(page);
        }
        nextBackground = new Uint8Array(await reordered.save());
        break;
      }
    }

    const latest = docs.get(id)?.value;
    if (!latest) {
      return { ok: false, reason: "unknown", error: "Unknown asset" };
    }
    if (latest.version !== baseVersion) {
      return { ok: false, reason: "conflict", conflict: true, doc: structuredClone(latest) };
    }

    const updated: AssetDoc = {
      ...latest,
      version: latest.version + 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "user",
      lastEditedClientId: clientId(editedClientId),
      pages: nextPages,
    };
    return { ok: true, doc: put(updated, nextBackground) };
  },

  async exportPdf(id: string, options?: { includeSource?: boolean }): Promise<Uint8Array> {
    pruneAll();
    const doc = docs.get(id)?.value;
    const background = backgrounds.get(id)?.value;
    if (!doc || !background) {
      throw new Error(`Unknown asset document ${id}`);
    }
    return exportAssetPdf(doc, background, options);
  },
};
