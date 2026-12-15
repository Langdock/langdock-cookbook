import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describeRetention, resolveRetentionConfig } from "./src/retention.ts";
import { budgeted, closed, closedShape, toolMeta, touchupSummary, toolFailure } from "./src/model-protocol.ts";
import { designEditInputSchema, invalidArgs, normalizeDesignInput, normalizeTouchupInput, normalizeUndoInput, touchupEditInputSchema, undoInputSchema } from "./src/edit-contract.ts";
import { SERVER_INSTRUCTIONS } from "./src/model-guides.ts";
import { registerModelGuidance } from "./src/model-guidance.ts";
import { snapshotPdf, snapshotSchema } from "./src/visual-snapshot.ts";
import { checkVersion, VersionConflictError, MissingVersionError } from "./src/versions.ts";
import { diagnoseAssetPage, diagnoseTouchupPage } from "./src/asset/diagnostics.ts";
import { inspectTouchup } from "./src/pdf-text-search.ts";
import { detectScannedPages } from "./src/ocr/scanned.ts";
import type { McpUiResourceCsp, McpUiResourceMeta } from "@modelcontextprotocol/ext-apps";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// zod v4 API: `.meta({ format: "file" })` is how Langdock detects file inputs.
import { z } from "zod/v4";
import { describeApplyResults, describeAsset, describeOpenAsset, describeTouchupFallback } from "./src/asset/describe.ts";
import { MAX_OP_IMAGE_BYTES, MAX_OP_IMAGES_PER_CALL, MAX_OP_IMAGES_TOTAL_BYTES, type DecodedOpImage } from "./src/asset/ops.ts";
import { isDeepStrictEqual } from "node:util";
import { assetStore, changedBlocks } from "./src/asset/store.ts";
import type { AssetDoc, OpResult } from "./src/asset/types.ts";
import { base64DecodedLength } from "./src/asset/validate.ts";

export { MAX_OP_IMAGE_BYTES, MAX_OP_IMAGES_PER_CALL, MAX_OP_IMAGES_TOTAL_BYTES };
import { isOcrAvailable, ocrPdf } from "./src/ocr.ts";
import { compressPdf, formatBytes } from "./src/pdf-compress.ts";
import { docToPdf } from "./src/pdf-export.ts";
import { inspectPdfForms } from "./src/pdf-forms.ts";
import { describeIndices, parseRanges, splitAfter } from "./src/pdf-pages.ts";
import { docStore, validatePdfDoc, MAX_PDF_BYTES, titleFromFileName } from "./src/store.ts";
import { applyTouchupOps } from "./src/touchup-ops.ts";
import { type PdfDoc, docSummary, fileSlug } from "./src/types.ts";
const rootDir = path.dirname(fileURLToPath(import.meta.url));
const EDITOR_URI = "ui://pdf-editor/editor.html";
const BASE_URL_MARKER = 'window.__CANVAS_BASE__=""';

export function docFileUri(docId: string): string {
  return `file:///pdf/${docId}.pdf`;
}

export function assetFileUri(docId: string, clean = false): string {
  return clean ? `file:///asset/${docId}-clean.pdf` : `file:///asset/${docId}.pdf`;
}

const docSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  source: z.enum(["sample", "user", "agent"]).optional(),
  updatedAt: z.string().optional(),
  fileName: z.string().optional(),
  hasSource: z.boolean().optional(),
  watermark: z.record(z.string(), z.unknown()).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  headerFooter: z.record(z.string(), z.unknown()).nullable().optional(),
  formValues: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  flattenForms: z.boolean().optional(),
  pages: z.array(z.record(z.string(), z.unknown())),
});

/**
 * Langdock file input. When a user attaches a PDF in chat and the model
 * references it, Langdock resolves it into this object before the call
 * reaches us (docs: "File Input in MCP Tools").
 */
const fileSchema = z
  .strictObject({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .meta({ format: "file" });

type FileInput = z.infer<typeof fileSchema>;

const docIdSchema = z.string();
const byteRange = { offset: z.number().optional(), length: z.number().optional() };
function chunk(bytes: Uint8Array, offset = 0, length = 4 * 1024 * 1024) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length || !Number.isSafeInteger(length) || length < 1)
    throw new Error("Use a byte offset inside the file and a positive whole length.");
  const part = bytes.subarray(offset, offset + Math.min(length, 4 * 1024 * 1024));
  return { base64: Buffer.from(part).toString("base64"), offset, length: part.length, totalBytes: bytes.length, hasMore: offset + part.length < bytes.length };
}

const inspection = {
  docId: docIdSchema,
  mode: z.enum(["outline", "full"]).optional(),
  pages: z.array(z.number().int().positive()).optional(),
  query: z.string().optional(),
};

function decodePdfFile(file: FileInput): Uint8Array {
  const cleaned = file.base64.replace(/\s+/g, "");
  if (base64DecodedLength(cleaned) > MAX_PDF_BYTES) {
    throw new Error(`${file.fileName} is too large (limit 40 MB)`);
  }
  const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error(`${file.fileName} is too large (limit 40 MB)`);
  }
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (!head.includes("%PDF-")) {
    throw new Error(`${file.fileName} does not look like a PDF (${file.mimeType}). Attach a .pdf file.`);
  }
  return bytes;
}

function sniffImageMime(bytes: Uint8Array, fallbackMime: string): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return fallbackMime || "application/octet-stream";
}

async function decodeImageFile(file: FileInput, index: number): Promise<DecodedOpImage> {
  const label = file.fileName ? `Image ${index} ("${file.fileName}")` : `Image ${index}`;
  const cleanBase64 = file.base64.replace(/\s+/g, "");
  if (!cleanBase64) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }

  const estimatedBytes = base64DecodedLength(cleanBase64);
  if (estimatedBytes <= 0) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }
  if (estimatedBytes > MAX_OP_IMAGE_BYTES) {
    const actualMb = Math.round((estimatedBytes / (1024 * 1024)) * 10) / 10;
    const limitMb = Math.round((MAX_OP_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
    return { dataUrl: "", error: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).` };
  }

  const buf = Buffer.from(cleanBase64, "base64");
  if (buf.length === 0) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }
  if (buf.length > MAX_OP_IMAGE_BYTES) {
    const actualMb = Math.round((buf.length / (1024 * 1024)) * 10) / 10;
    const limitMb = Math.round((MAX_OP_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
    return { dataUrl: "", error: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).` };
  }

  const mime = sniffImageMime(buf, file.mimeType);
  if (mime !== "image/png" && mime !== "image/jpeg") {
    return {
      dataUrl: "",
      error: `${label} must be a valid JPEG or PNG image (got ${mime}).`,
    };
  }

  const expectedFormat = mime === "image/png" ? "png" : "jpeg";
  try {
    const meta = await sharp(buf, { failOn: "error" }).metadata();
    if (meta.format !== expectedFormat || !meta.width || !meta.height) {
      return {
        dataUrl: "",
        error: `${label} is not a valid ${expectedFormat.toUpperCase()} image.`,
      };
    }
    // Decode full pixel stream so truncated or corrupt image bodies are rejected before storing.
    await sharp(buf, { failOn: "error" }).stats();
    return {
      dataUrl: `data:${mime};base64,${cleanBase64}`,
      width: meta.width,
      height: meta.height,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      dataUrl: "",
      error: `${label} is corrupt or truncated and could not be decoded as ${expectedFormat.toUpperCase()} (${detail}).`,
    };
  }
}

function docResult(doc: PdfDoc, extra?: string) {
  const header = extra ? `${extra}\n\n` : "";
  const pages = doc.pages
    .map(
      (page, index) =>
        `${index + 1}. ${page.name} (${Math.round(page.width)}×${Math.round(page.height)} pt, ${page.components.length} edits)`,
    )
    .join("\n");
  return {
    content: [{ type: "text" as const, text: `${header}docId: ${doc.id} | version: ${doc.version}\n${docSummary(doc)}\n${pages}` }],
    structuredContent: touchupSummary(doc),
  };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDoc(docId: string) {
  return errorResult(
    `No document with id "${docId}" (never created, or expired after ${describeRetention(resolveRetentionConfig().documentRetentionMs)}). Call open_asset_editor or open_pdf_editor to start a new one.`,
  );
}

function unknownAsset(docId: string) {
  return errorResult(
    `No design-mode asset with id "${docId}" (never created, or expired after ${describeRetention(resolveRetentionConfig().documentRetentionMs)}). Call open_asset_editor first.`,
  );
}

function fileLink(doc: PdfDoc, description: string) {
  return {
    type: "resource_link" as const,
    uri: docFileUri(doc.id!),
    name: `${fileSlug(doc.title)}.pdf`,
    mimeType: "application/pdf",
    description,
  };
}

function assetFileLink(doc: AssetDoc, description: string, clean = false) {
  return {
    type: "resource_link" as const,
    uri: assetFileUri(doc.id, clean),
    name: `${fileSlug(doc.title)}${clean ? "-clean" : ""}.pdf`,
    mimeType: "application/pdf",
    description,
  };
}

function assetExportResult(asset: AssetDoc, baseUrl: string, description: string, clean = false) {
  const fileName = `${fileSlug(asset.title)}${clean ? "-clean" : ""}.pdf`;
  return {
    content: [
      {
        type: "text" as const,
        text: `Exported "${asset.title}" as ${fileName} (version ${asset.version}${clean ? ", clean shareable copy without embedded source" : ""}). Read the linked resource to attach the PDF.`,
      },
      assetFileLink(asset, description, clean),
    ],
    structuredContent: {
      docId: asset.id,
      version: asset.version,
      clean,
      downloadUrl: baseUrl ? `${baseUrl}/api/assets/${asset.id}/export.pdf${clean ? "?clean=1" : ""}` : undefined,
    },
  };
}

/** A doc from either a docId (touch-up or design-mode asset) or an attached file. */
async function resolveDoc(
  input: { docId?: string; file?: FileInput },
  title?: string,
): Promise<PdfDoc | { error: ReturnType<typeof errorResult> }> {
  if (input.docId) {
    const doc = docStore.get(input.docId);
    if (doc) return doc;
    const asset = assetStore.get(input.docId);
    if (asset) {
      const bytes = await assetStore.exportPdf(asset.id);
      return docStore.createFromPdf(bytes, asset.fileName ?? `${fileSlug(asset.title)}.pdf`, "agent", title ?? asset.title);
    }
    return { error: unknownDoc(input.docId) };
  }
  if (input.file) return docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", title);
  return { error: errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.") };
}

function isError<T>(value: T | { error: ReturnType<typeof errorResult> }): value is { error: ReturnType<typeof errorResult> } {
  return typeof value === "object" && value !== null && "error" in value && !("pages" in value);
}

function isSafeAssetBaseUrl(value: string): boolean {
  if (!value || /["'<>\s]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function serializeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function readEditorHtml(baseUrl: string, options?: { injectBaseGlobal?: boolean }): Promise<string> {
  let html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const safeBase = cleanBase && isSafeAssetBaseUrl(cleanBase) ? cleanBase : "";
  if (safeBase) {
    // Rewrite bundled asset references (./assets/... or /assets/...) to the
    // server's public URL so the HTML works inside opaque-origin host iframes.
    html = html.replace(
      /(src|href)=(["'])(?:\.)?\/assets\//g,
      (_match, attr: string, quote: string) => `${attr}=${quote}${safeBase}/assets/`,
    );
  }
  if (options?.injectBaseGlobal !== false) {
    // The app runs inside the host's sandbox origin, so it needs to know where
    // this server lives to fetch the PDF and open download links.
    const serialized = serializeScriptJson(safeBase ? baseUrl : "");
    html = html.replace(BASE_URL_MARKER, () => `window.__CANVAS_BASE__=${serialized}`);
  }
  return html;
}

// IDs grant document access. Stateless hosts provide no per-user session;
// never enumerate other users' open IDs to guess which editor belongs to this chat.
function viewerStatus(doc: AssetDoc | PdfDoc, viewerDocId?: string) {
  if (("origin" in doc ? assetStore : docStore).hasActiveViewer(doc.id!))
    return "The user sees the change live in the open editor.";
  for (const id of [viewerDocId, "origin" in doc ? doc.sourceDocId : doc.supersededBy]) {
    if (!id || id === doc.id) continue;
    const mode = assetStore.hasActiveViewer(id) ? "Design" : docStore.hasActiveViewer(id) ? "Touch-Up" : null;
    if (mode) return `Note: No editor is currently viewing this document (${doc.id}). The user is viewing ${mode} document ${id}, so they will not see these edits unless you edit ${id} or switch their view.`;
  }
  return `Saved (v${doc.version}). No editor window is currently connected.`;
}

async function batchResult(
  doc: PdfDoc | AssetDoc,
  previous: AssetDoc | PdfDoc,
  results: { ok: boolean; message?: string; index: number }[],
  input: { viewerDocId?: string; atomic?: boolean; dryRun?: boolean; preview?: boolean; previewPage?: number },
  source?: Uint8Array,
): Promise<CallToolResult> {
  const baseVersion = previous.version;
  const failed = results.filter((r) => !r.ok);
  const rejected = !!failed.length && input.atomic !== false;
  const design = "origin" in doc;
  const hint = failed.length ? `Check ${design ? "get_asset" : "read_pdf"} and correct rejected operations.` : undefined;
  const summary = rejected
    ? "Batch rejected. Nothing saved."
    : input.dryRun
      ? "Simulation only. Nothing saved."
      : `Accepted ${results.length - failed.length}/${results.length} edits. Version ${doc.version}.`;
  const content: CallToolResult["content"] = [
    { type: "text", text: [summary, ...failed.map((r) => `op[${r.index}]: ${r.message}`), hint].filter(Boolean).join("\n") },
  ];
  const changed = doc.version !== baseVersion;
  const touchedBlocks = design && "origin" in previous ? changedBlocks(previous, doc) : undefined;
  const modified = doc.pages.flatMap((p, i) => isDeepStrictEqual(p, previous.pages[i]) ? [] : [i + 1]);
  // Document-wide operations (e.g. watermarks) may affect every page.
  const verify = changed ? (modified.length ? modified : doc.pages.map((_, i) => i + 1))
    .map(page => ({ tool: "snapshot_pdf", docId: doc.id, page })) : undefined;
  if (!rejected && !input.dryRun) {
    const status = changed ? viewerStatus(doc, input.viewerDocId) : "No effective changes were made.";
    const text = design ? describeApplyResults(doc, results as OpResult[], changed, status)
      : [summary, status, ...failed.map(r => `op[${r.index}]: ${r.message}`), hint].filter(Boolean).join("\n");
    content[0] = { type: "text", text: verify?.length
      ? `Verify: snapshot_pdf { docId: "${doc.id}", page: ${verify[0]!.page} } for each modified page.\n${text}` : text };
  }
  const diagnostics = design
    ? doc.pages.flatMap((p, i) => diagnoseAssetPage(p, i + 1))
    : doc.pages.flatMap((p, i) => diagnoseTouchupPage(p, i + 1));
  const bounds = design
    ? {
        mode: "design",
        unit: "mm",
        origin: "top-left",
        pages: doc.pages.map((p, i) => ({
          page: i + 1,
          blockCount: p.blocks.length, total: p.blocks.length, shown: p.blocks.length, omitted: 0,
          blocks: p.blocks.map((b) => ({ name: b.name, ...b.position, w: b.width, h: b.height })),
        })),
      }
    : touchupSummary(doc);
  let preview;
  if (input.preview && !rejected) {
    try {
      const image = await snapshotPdf(doc, source, { docId: doc.id!, page: input.previewPage ?? 1 });
      content.push(image.content[1]);
      preview = image.structuredContent;
    } catch (error) {
      content.push({ type: "text", text: `Preview unavailable: ${String(error)}` });
    }
  }
  return {
    isError: rejected,
    content,
    structuredContent: {
      docId: doc.id,
      version: doc.version,
      changed,
      touchedBlocks,
      verify,
      dryRun: !!input.dryRun,
      results,
      hint,
      diagnostics,
      preview,
      ...bounds,
    },
  };
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "langdock-pdf-editor", version: "0.2.0" },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  registerModelGuidance(server);

  server.registerTool(
    "read_pdf",
    {
      ...toolMeta("Read PDF", "read"),
      description:
        "Read version, lines and components (pt) or Design blocks (mm).",
      inputSchema: closed({
        ...inspection,
        includeText: z.boolean().optional(),
        maxTextLinesPerPage: z.number().int().min(0).optional(),
      }),
    },
    budgeted(async (input) => {
      const doc = docStore.get(input.docId);
      if (doc) {
        const structuredContent = await inspectTouchup(doc, docStore.getSource(doc.id), input);
        return {
          structuredContent,
          content: [
            { type: "text", text: `${docSummary(doc)} · version ${doc.version} · top-left pt · source text, before staged edits.` },
          ],
        };
      }
      const asset = assetStore.get(input.docId);
      if (!asset) return unknownDoc(input.docId);
      const { text, structured } = describeAsset(asset, { ...input, mode: input.mode ?? "outline" });
      return { content: [{ type: "text", text }], structuredContent: structured };
    }),
  );
  server.registerTool(
    "snapshot_pdf",
    {
      ...toolMeta("Preview PDF page", "read"),
      description:
        "Zoomable preview and diagnostics.",
      inputSchema: snapshotSchema,
    },
    budgeted(async (input) => {
      const doc = docStore.get(input.docId) ?? assetStore.get(input.docId);
      if (!doc) return unknownDoc(input.docId);
      return snapshotPdf(doc, "origin" in doc ? assetStore.getBackground(doc.id) : docStore.getSource(doc.id), input);
    }),
  );
  server.registerTool(
    "undo_pdf",
    {
      ...toolMeta("Undo PDF changes", "write"),
      description: "Undo steps or restore targetVersion. Pass baseVersion.",
      inputSchema: undoInputSchema,
    },
    budgeted(async (raw) => {
      const normalized = normalizeUndoInput(raw);
      if ("issue" in normalized) return invalidArgs(normalized.issue);
      const input = normalized.request;
      const doc = docStore.get(input.docId) ?? assetStore.get(input.docId);
      if (!doc) return unknownDoc(input.docId);
      const design = "origin" in doc;
      try {
        const version = input.baseVersion;
        if (version === undefined) throw new MissingVersionError(doc.version);
        const restored = (design ? assetStore : docStore).rollback(input.docId, version, input);
        return {
          content: [{ type: "text", text: `Restored version ${restored.restoredFromVersion} as version ${restored.doc.version}.` }],
          structuredContent: {
            docId: doc.id,
            mode: design ? "design" : "touchup",
            version: restored.doc.version,
            restoredFromVersion: restored.restoredFromVersion,
          },
        };
      } catch (error) {
        return toolFailure(error, design ? "get_asset" : "read_pdf");
      }
    }),
  );
  registerAppTool(
    server,
    "load_doc",
    {
      ...toolMeta("Load document", "read"),
      inputSchema: closedShape({ docId: docIdSchema }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ docId }) => {
      const doc = docStore.get(docId);
      docStore.touchViewer(docId);
      return doc ? { content: [], structuredContent: { doc, version: doc.version } } : unknownDoc(docId);
    },
  );
  registerAppTool(
    server,
    "load_asset",
    {
      ...toolMeta("Load design asset", "read"),
      inputSchema: closedShape({ docId: docIdSchema, includeBackground: z.boolean().optional(), ...byteRange }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ docId, includeBackground, offset, length }) => {
      const doc = assetStore.get(docId);
      if (!doc) return unknownDoc(docId);
      assetStore.touchViewer(docId);
      const bg = includeBackground === false ? undefined : assetStore.getBackground(docId);
      const { base64: backgroundBase64, ...range } = bg ? chunk(bg, offset, length) : { base64: undefined };
      return {
        content: [],
        structuredContent: {
          ...(!offset ? { doc } : {}),
          version: doc.version,
          ...(bg ? { backgroundBase64, ...range } : {}),
        },
      };
    },
  );
  registerAppTool(
    server,
    "load_doc_file",
    { ...toolMeta("Load source PDF", "read"), inputSchema: closedShape({ docId: docIdSchema, ...byteRange }), _meta: { ui: { visibility: ["app"] } } },
    async ({ docId, offset, length }) => {
      const doc = docStore.get(docId);
      if (!doc) return unknownDoc(docId);
      const source = docStore.getSource(docId);
      if (!source) return errorResult("This document has no source PDF.");
      return {
        content: [],
        structuredContent: {
          docId,
          mimeType: "application/pdf",
          version: doc.version,
          ...chunk(source, offset, length),
          byteLength: source.byteLength,
        },
      };
    },
  );

  registerAppTool(
    server,
    "open_asset_editor",
    {
      ...toolMeta("Open design editor", "create"),
      description:
        "Design: file or docId. convert:true switches Touch-up on request.",
      inputSchema: closedShape({
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        title: z.string().optional(),
        convert: z.boolean().optional(),
      }),
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    budgeted(async (input) => {
      try {
        const hasFile = !!input.file;
        const hasDocId = !!input.docId;
        if (hasFile === hasDocId) {
          return errorResult("Pass exactly one of `file` or `docId`.");
        }

        if (input.docId) {
          const overlayDoc = docStore.get(input.docId);
          const asset = assetStore.get(overlayDoc?.supersededBy ?? input.docId);
          if (asset) {
            return {
              content: [{ type: "text" as const, text: describeOpenAsset(asset, asset.importReport, true) }],
              structuredContent: {
                docId: asset.id,
                mode: "design" as const,
                version: asset.version,
                ...(asset.importReport ? { report: asset.importReport } : {}),
              },
            };
          }
          if (!overlayDoc) return unknownDoc(input.docId);
          if (overlayDoc.supersededBy) return unknownAsset(overlayDoc.supersededBy);
          if (!input.convert) return docResult(overlayDoc, "Reopened in touch-up mode.");
          const current = await docToPdf(overlayDoc, docStore.getSource(input.docId));
          const { doc, report } = await assetStore.createFromPdf(current, overlayDoc.fileName ?? "document.pdf",
            input.title ?? overlayDoc.title, { sourceDocId: input.docId, version: overlayDoc.version });
          if (!doc) return docResult(overlayDoc, report.reason ?? "No editable layout found. Continue in Touch-up.");
          return {
            content: [{ type: "text", text: describeOpenAsset(doc, report) }],
            structuredContent: { docId: doc.id, mode: "design", version: doc.version, sourceDocId: input.docId, report },
          };
        }

        if (input.convert) return errorResult("To switch views, pass the open docId instead of a file.");
        const file = input.file!;
        const bytes = decodePdfFile(file);
        const imported = await assetStore.createFromPdf(bytes, file.fileName, input.title);
        if (imported.doc) {
          return {
            content: [{ type: "text" as const, text: describeOpenAsset(imported.doc, imported.report) }],
            structuredContent: {
              docId: imported.doc.id,
              mode: "design" as const,
              version: imported.doc.version,
              ...(imported.report ? { report: imported.report } : {}),
            },
          };
        }

        const fallbackDoc = await docStore.createFromPdf(bytes, file.fileName, "agent", input.title);
        const { scannedPages } = await detectScannedPages(bytes).catch(() => ({ scannedPages: [] }));
        return {
          content: [
            {
              type: "text" as const,
              text: describeTouchupFallback(fallbackDoc.id!, fallbackDoc.title, fallbackDoc.pages.length, imported.report),
            },
          ],
          structuredContent: {
            docId: fallbackDoc.id,
            mode: "touchup" as const,
            version: fallbackDoc.version,
            scannedPages,
            ...(scannedPages.length ? { recommendedNextTool: "ocr_pdf" } : {}),
            report: imported.report,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "get_asset",
    {
      ...toolMeta("Get design blocks", "read"),
      description:
        "Read Design version and blocks (mm).",
      inputSchema: closed({
        ...inspection,
        detail: inspection.mode,
        blockTypes: z.array(z.string()).optional(),
        blockNames: z.array(z.string()).optional(),
        includeDiagnostics: z.boolean().optional(),
        includeFonts: z.boolean().optional(),
      }),
    },
    budgeted(async (options) => {
      const { docId } = options;
      if (options.mode && options.detail && options.mode !== options.detail)
        return errorResult("Choose one detail level: outline or full.");
      const doc = assetStore.get(docId);
      if (!doc) {
        if (docStore.get(docId)) {
          return errorResult(
            `Document "${docId}" is open in touch-up mode, not design mode; get_asset only works on design-mode assets.`,
          );
        }
        return unknownAsset(docId);
      }
      const { text, structured } = describeAsset(doc, options);
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: structured,
      };
    }),
  );

  server.registerTool(
    "apply_asset_edits",
    {
      ...toolMeta("Edit design asset", "write"),
      description:
        "Batch Design edits (mm).",
      inputSchema: designEditInputSchema,
    },
    budgeted(async (raw) => {
      try {
        const normalized = normalizeDesignInput(raw);
        if ("issue" in normalized) return invalidArgs(normalized.issue);
        const input = normalized.request;
        const rawImages = input.images ?? [];
        if (rawImages.length > MAX_OP_IMAGES_PER_CALL) {
          return errorResult(`Too many images (${rawImages.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`);
        }
        let totalImageBytes = 0;
        for (const file of rawImages) {
          totalImageBytes += base64DecodedLength(file.base64.replace(/\s+/g, ""));
        }
        if (totalImageBytes > MAX_OP_IMAGES_TOTAL_BYTES) {
          const actualMb = Math.round((totalImageBytes / (1024 * 1024)) * 10) / 10;
          const limitMb = Math.round((MAX_OP_IMAGES_TOTAL_BYTES / (1024 * 1024)) * 10) / 10;
          return errorResult(`Total size of images is too large (${actualMb} MB, limit ${limitMb} MB per call).`);
        }

        const decodedImages: DecodedOpImage[] = [];
        for (let idx = 0; idx < rawImages.length; idx++) {
          decodedImages.push(await decodeImageFile(rawImages[idx]!, idx));
        }

        const current = assetStore.get(input.docId);
        if (!current)
          return docStore.get(input.docId)
            ? errorResult("Document is in touch-up mode; use apply_pdf_edits.")
            : unknownAsset(input.docId);
        const version = input.baseVersion;
        checkVersion(current, version, !input.dryRun);
        const result = await assetStore.applyEdits(input.docId, current.version, input.ops, decodedImages, input);
        if (!result.ok) {
          if (!result.doc) return unknownAsset(input.docId);
          throw new VersionConflictError(result.doc.version, result.doc);
        }
        return batchResult(
          result.doc,
          current,
          result.results,
          result.rejected ? { ...input, atomic: true } : input,
          result.background ?? assetStore.getBackground(input.docId),
        );
      } catch (error) {
        return toolFailure(error, "get_asset");
      }
    }),
  );

  server.registerTool(
    "export_asset",
    {
      ...toolMeta("Export design PDF", "read"),
      description:
        "Export Design PDF (clean omits source).",
      inputSchema: closed({ docId: docIdSchema, clean: z.boolean().optional() }),
    },
    budgeted(async ({ docId, clean }) => {
      const doc = assetStore.get(docId);
      if (!doc) return unknownAsset(docId);
      const isClean = Boolean(clean);
      return assetExportResult(
        doc,
        baseUrl,
        isClean
          ? "Read this resource to attach the clean exported asset PDF (-clean, without embedded source)"
          : "Read this resource to attach the exported asset PDF",
        isClean,
      );
    }),
  );

  registerAppTool(
    server,
    "open_pdf_editor",
    {
      ...toolMeta("Open touch-up editor", "create"),
      description:
        "Touch-up: rewrite text, add text, images, QR codes, barcodes, sign, redact, fill forms.",
      inputSchema: closedShape({
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        title: z.string().optional(),
      }),
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    budgeted(async (input) => {
      try {
        if (input.docId) {
          const existing = docStore.get(input.docId);
          if (!existing) return unknownDoc(input.docId);
          if (existing.supersededBy) {
            const asset = assetStore.get(existing.supersededBy);
            if (!asset) return unknownAsset(existing.supersededBy);
            return { content: [{ type: "text", text: describeOpenAsset(asset, asset.importReport, true) }],
              structuredContent: { docId: asset.id, mode: "design", version: asset.version } };
          }
          return docResult(existing, "Reopened the editor.");
        }
        if (input.file) {
          const doc = await docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", input.title);
          return docResult(
            doc,
            `Opened ${input.file.fileName} in the editor. Use read_pdf then apply_pdf_edits on this docId for live edits.`,
          );
        }
        return docResult(docStore.createBlank(input.title), "Opened a blank document.");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  let origin: string | undefined;
  const effectiveBaseUrl = baseUrl || process.env.PUBLIC_URL?.trim() || "";
  try {
    const parsed = new URL(effectiveBaseUrl);
    if (parsed.origin && parsed.origin !== "null") origin = parsed.origin;
  } catch {
    // baseUrl / PUBLIC_URL may be empty or invalid in non-HTTP contexts; omit server origin from CSP.
  }
  const editorCsp: McpUiResourceCsp = {
    resourceDomains: [...(origin ? [origin] : []), "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
    ...(origin ? { connectDomains: [origin] } : {}),
  };
  const editorUiMeta: { ui: McpUiResourceMeta } = { ui: { csp: editorCsp } };

  registerAppResource(server, EDITOR_URI, EDITOR_URI, { mimeType: RESOURCE_MIME_TYPE, _meta: editorUiMeta }, async () => ({
    contents: [{ uri: EDITOR_URI, mimeType: RESOURCE_MIME_TYPE, text: await readEditorHtml(baseUrl), _meta: editorUiMeta }],
  }));

  server.registerTool(
    "export_pdf",
    {
      ...toolMeta("Export PDF", "read"),
      description:
        "Export either mode on request; reports rasterizedPages.",
      inputSchema: closed({ docId: docIdSchema, clean: z.boolean().optional().describe("Design: omit editable source") }),
    },
    budgeted(async ({ docId, clean }) => {
      const doc = docStore.get(docId);
      const asset = doc ? undefined : assetStore.get(docId);
      const target = doc ?? asset;
      if (target) {
        // Freeze the actual bytes, not just the document: re-rendering may change
        // timestamps or font subsets. HTTP and MCP share the same retention budget.
        const rasterizedPages: number[] = [];
        const bytes = doc
          ? await docToPdf(doc, docStore.getSource(docId), { rasterizedPages })
          : await assetStore.exportPdf(docId, { includeSource: !clean });
        const title = target.title + (asset && clean ? "-clean" : "");
        const snapshotId = docStore.storeSnapshot({ doc: { title }, pdfBytes: bytes });
        const uri = `file:///export/${snapshotId}.pdf`;
        return {
          content: [
            { type: "text" as const, text: `Exported "${title}" (version ${target.version}). Read the linked resource to attach the PDF.` },
            { type: "resource_link" as const, uri, mimeType: "application/pdf", name: `${fileSlug(title)}.pdf` },
          ],
          structuredContent: {
            docId, snapshotId, uri, version: target.version, rasterizedPages,
            ...(asset ? { clean: Boolean(clean) } : {}),
            downloadUrl: baseUrl ? `${baseUrl}/download/${snapshotId}` : undefined,
          },
        };
      }
      return unknownDoc(docId);
    }),
  );

  server.registerTool(
    "split_pdf",
    {
      ...toolMeta("Split PDF", "create"),
      description:
        'Split by afterPage or ranges; one link per part.',
      inputSchema: closed({
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        afterPage: z.number().int().min(1).optional(),
        ranges: z.array(z.string()).optional().describe('1-based, e.g. "1-3", "5-", "1,3-4"'),
      }),
    },
    budgeted(async (input) => {
      try {
        const doc = await resolveDoc(input);
        if (isError(doc)) return doc.error;
        const count = doc.pages.length;
        const groups = input.ranges?.length
          ? parseRanges(input.ranges, count)
          : input.afterPage
            ? splitAfter(input.afterPage, count)
            : null;
        if (!groups) return errorResult(`Give \`afterPage\` (1-${count - 1}) or \`ranges\`. The document has ${count} pages.`);
        const parts: PdfDoc[] = [];
        for (const [index, group] of groups.entries()) {
          parts.push(await docStore.createFromPages(doc, group, `${doc.title} - Part ${index + 1}`, "agent"));
        }
        const lines = parts.map(
          (part, index) =>
            `${index + 1}. ${part.title} · pages ${describeIndices(groups[index]!)} of the original · docId: ${part.id}`,
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Split ${doc.title} (${count} pages) into ${parts.length} files. Read the linked resources to attach them.\n${lines.join("\n")}`,
            },
            ...parts.map((part, index) => fileLink(part, `Part ${index + 1}: pages ${describeIndices(groups[index]!)}`)),
          ],
          structuredContent: {
            sourceDocId: doc.id,
            parts: parts.map((part, index) => ({ docId: part.id, title: part.title, pages: describeIndices(groups[index]!) })),
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  registerAppTool(
    server,
    "merge_pdfs",
    {
      ...toolMeta("Merge PDFs", "create"),
      description: "Merge PDFs (files then docIds) into Touch-up.",
      inputSchema: closedShape({
        files: z.array(fileSchema).optional(),
        docIds: z.array(docIdSchema).optional(),
        title: z.string().optional(),
      }),
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    budgeted(async (input) => {
      try {
        const inputs: Array<
          { kind: "file"; file: FileInput } | { kind: "doc"; doc: PdfDoc } | { kind: "asset"; asset: AssetDoc; bytes: Uint8Array }
        > = [];
        for (const file of input.files ?? []) inputs.push({ kind: "file", file });
        for (const docId of input.docIds ?? []) {
          const doc = docStore.get(docId);
          if (doc) {
            inputs.push({ kind: "doc", doc });
            continue;
          }
          const asset = assetStore.get(docId);
          if (asset) {
            inputs.push({ kind: "asset", asset, bytes: await assetStore.exportPdf(asset.id) });
            continue;
          }
          return unknownDoc(docId);
        }
        if (inputs.length < 2) return errorResult("Merging needs at least two PDFs (attached files and/or docIds).");

        const first = inputs[0]!;
        const firstTitle =
          first.kind === "file" ? titleFromFileName(first.file.fileName) : first.kind === "doc" ? first.doc.title : first.asset.title;
        const title = input.title ?? `${firstTitle} (merged)`;
        let merged: PdfDoc;
        if (first.kind === "file") {
          merged = await docStore.createFromPdf(decodePdfFile(first.file), first.file.fileName, "agent", title);
        } else if (first.kind === "asset") {
          merged = await docStore.createFromPdf(
            first.bytes,
            first.asset.fileName ?? `${fileSlug(first.asset.title)}.pdf`,
            "agent",
            title,
          );
        } else {
          merged = await docStore.createFromPages(
            first.doc,
            first.doc.pages.map((_, index) => index),
            title,
            "agent",
          );
        }
        for (const next of inputs.slice(1)) {
          const bytes =
            next.kind === "file"
              ? decodePdfFile(next.file)
              : next.kind === "asset"
                ? next.bytes
                : await docToPdf(next.doc, docStore.getSource(next.doc.id));
          merged = await docStore.appendPdf(merged.id!, bytes);
        }
        const names = inputs
          .map((item) => (item.kind === "file" ? item.file.fileName : item.kind === "doc" ? item.doc.title : item.asset.title))
          .join(", ");
        return docResult(
          merged,
          `Merged ${inputs.length} PDFs (${names}) into one ${merged.pages.length}-page document and opened it in the editor.`,
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "compress_pdf",
    {
      ...toolMeta("Compress PDF", "create"),
      description: "Compress images in a new PDF.",
      inputSchema: closed({
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        level: z.enum(["light", "medium", "strong"]).optional(),
      }),
    },
    budgeted(async (input) => {
      try {
        let source: Uint8Array;
        let sourceTitle: string;
        let sourceDocId: string | undefined;

        const directAsset = input.docId && !docStore.get(input.docId) ? assetStore.get(input.docId) : undefined;
        if (directAsset) {
          // Export directly without storing a temporary touch-up copy in docStore.
          source = await assetStore.exportPdf(directAsset.id);
          sourceTitle = directAsset.title;
          sourceDocId = directAsset.id;
        } else {
          const doc = await resolveDoc(input);
          if (isError(doc)) return doc.error;
          source = await docToPdf(doc, docStore.getSource(doc.id));
          sourceTitle = doc.title;
          sourceDocId = doc.id;
        }

        const result = await compressPdf(source, input.level ?? "medium");
        const compressed = await docStore.createFromPdf(
          result.bytes,
          `${fileSlug(sourceTitle)}-compressed.pdf`,
          "agent",
          `${sourceTitle} (compressed)`,
        );
        const saved = result.before - result.after;
        const percent = Math.round((saved / result.before) * 100);
        const summary =
          percent >= 1
            ? `Compressed ${sourceTitle}: ${formatBytes(result.before)} → ${formatBytes(result.after)} (${percent}% smaller, ${result.images} image${result.images === 1 ? "" : "s"} re-encoded, level ${input.level ?? "medium"}).`
            : `${sourceTitle} is already as small as this can make it (${formatBytes(result.before)}); ${result.images ? "" : "it has no images worth re-encoding. "}Returning the file unchanged.`;
        const note = result.imagesSkipped ? " Image re-encoding was unavailable on the server; only unused data was removed." : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `${summary}${note}\ndocId: ${compressed.id}. Read the linked resource to attach the file.`,
            },
            fileLink(compressed, "The compressed PDF"),
          ],
          structuredContent: { docId: compressed.id, sourceDocId, before: result.before, after: result.after, images: result.images },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "ocr_pdf",
    {
      ...toolMeta("OCR PDF", "create"),
      description:
        "Searchable copy. Check pagesNotProcessed.",
      inputSchema: closed({
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        pages: z.array(z.number().int().min(1)).optional().describe("Default: scanned pages"),
        lang: z.string().optional().describe("Tesseract fallback only, e.g. eng+deu"),
        dpi: z.number().int().min(72).max(600).optional(),
        force: z.boolean().optional().describe("Also OCR pages with digital text"),
        autoRotate: z.boolean().optional(),
        title: z.string().optional(),
      }),
    },
    budgeted(async (input) => {
      try {
        const avail = await isOcrAvailable();
        if (!avail.available) {
          return errorResult("OCR is unavailable on this server (missing pdftoppm, or neither the PP-OCR models nor tesseract).");
        }

        let sourceBytes: Uint8Array;
        let sourceTitle: string;
        if (input.docId) {
          const touchupDoc = docStore.get(input.docId);
          if (touchupDoc) {
            sourceBytes = await docToPdf(touchupDoc, docStore.getSource(touchupDoc.id));
            sourceTitle = touchupDoc.title;
          } else {
            const asset = assetStore.get(input.docId);
            if (!asset) return unknownDoc(input.docId);
            sourceBytes = await assetStore.exportPdf(asset.id);
            sourceTitle = asset.title;
          }
        } else if (input.file) {
          sourceBytes = decodePdfFile(input.file);
          sourceTitle = titleFromFileName(input.file.fileName);
        } else {
          return errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.");
        }

        const ocrRes = await ocrPdf(sourceBytes, {
          pages: input.pages,
          lang: input.lang,
          dpi: input.dpi,
          force: input.force,
          autoRotate: input.autoRotate,
        });

        const outTitle = input.title?.trim() || `${sourceTitle} (OCR)`;
        const ocrDoc = await docStore.createFromPdf(ocrRes.bytes, `${fileSlug(outTitle)}.pdf`, "agent", outTitle);
        const warningNote = ocrRes.warnings.length ? `\nWarnings: ${ocrRes.warnings.join(" ")}` : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `OCR completed for "${sourceTitle}" (language: ${ocrRes.language}): processed ${ocrRes.pagesProcessed.length} page(s) [${ocrRes.pagesProcessed.join(", ") || "none"}], skipped ${ocrRes.pagesSkipped.length} page(s), ${ocrRes.totalWords} words (avg confidence ${ocrRes.averageConfidence.toFixed(1)}%).${ocrRes.pagesNotProcessed ? ` NOT processed: page(s) ${ocrRes.pagesNotProcessed.join(", ")} (call ocr_pdf again with \`pages\` for those).` : ""}\ndocId: ${ocrDoc.id}. Read the linked resource to attach the searchable PDF.${warningNote}`,
            },
            fileLink(ocrDoc, "The OCR-processed searchable PDF"),
          ],
          structuredContent: {
            docId: ocrDoc.id,
            mode: "touchup" as const,
            version: ocrDoc.version,
            pagesProcessed: ocrRes.pagesProcessed,
            pagesSkipped: ocrRes.pagesSkipped,
            totalWords: ocrRes.totalWords,
            averageConfidence: ocrRes.averageConfidence,
            language: ocrRes.language,
            engine: ocrRes.engine,
            ...(ocrRes.pagesNotProcessed ? { pagesNotProcessed: ocrRes.pagesNotProcessed } : {}),
            warnings: ocrRes.warnings,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "get_pdf_forms",
    {
      ...toolMeta("Get PDF form fields", "read"),
      description: "List form fields and options.",
      inputSchema: closed({ file: fileSchema.optional(), docId: docIdSchema.optional() }),
    },
    budgeted(async (input) => {
      try {
        let bytes: Uint8Array;
        let touchupDoc: PdfDoc | undefined;
        if (input.docId) {
          touchupDoc = docStore.get(input.docId);
          if (touchupDoc) {
            bytes = docStore.getSource(touchupDoc.id) ?? (await docToPdf(touchupDoc, undefined));
          } else {
            const asset = assetStore.get(input.docId);
            if (!asset) return unknownDoc(input.docId);
            bytes = await assetStore.exportPdf(asset.id);
          }
        } else if (input.file) {
          bytes = decodePdfFile(input.file);
        } else {
          return errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.");
        }

        const fields = await inspectPdfForms(bytes);
        const lines = fields.length
          ? fields.map((f) => {
              const opts = f.options?.length ? ` options=[${f.options.join(", ")}]` : "";
              const ro = f.readOnly ? " [readOnly]" : "";
              return `- ${f.name} (${f.type}): ${JSON.stringify(f.value)}${opts}${ro}`;
            })
          : ["No interactive AcroForm fields found."];

        return {
          content: [{ type: "text" as const, text: `Found ${fields.length} form field(s):\n${lines.join("\n")}` }],
          structuredContent: {
            ...(input.docId ? { docId: input.docId } : {}),
            fields,
            ...(touchupDoc
              ? {
                  formValues: touchupDoc.formValues ?? {},
                  flattenForms: !!touchupDoc.flattenForms,
                }
              : {}),
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "apply_pdf_edits",
    {
      ...toolMeta("Edit touch-up PDF", "write"),
      description:
        "Touch-up (pt): rewrite text, add text, images, QR codes and barcodes.",
      inputSchema: touchupEditInputSchema,
    },
    budgeted(async (raw) => {
      try {
        const normalized = normalizeTouchupInput(raw);
        if ("issue" in normalized) return invalidArgs(normalized.issue);
        const input = normalized.request;
        const rawImages = input.images ?? [];
        if (rawImages.length > MAX_OP_IMAGES_PER_CALL) {
          return errorResult(`Too many images (${rawImages.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`);
        }
        let totalImageBytes = 0;
        for (const file of rawImages) {
          totalImageBytes += base64DecodedLength(file.base64.replace(/\s+/g, ""));
        }
        if (totalImageBytes > MAX_OP_IMAGES_TOTAL_BYTES) {
          const actualMb = Math.round((totalImageBytes / (1024 * 1024)) * 10) / 10;
          const limitMb = Math.round((MAX_OP_IMAGES_TOTAL_BYTES / (1024 * 1024)) * 10) / 10;
          return errorResult(`Total size of images is too large (${actualMb} MB, limit ${limitMb} MB per call).`);
        }

        const decodedImages: DecodedOpImage[] = [];
        for (let idx = 0; idx < rawImages.length; idx++) {
          decodedImages.push(await decodeImageFile(rawImages[idx]!, idx));
        }

        const existing = docStore.get(input.docId);
        if (!existing) {
          if (assetStore.get(input.docId)) {
            return errorResult(
              `Document "${input.docId}" is open in design mode, not touch-up mode; use apply_asset_edits instead of apply_pdf_edits.`,
            );
          }
          return unknownDoc(input.docId);
        }

        if (existing.supersededBy)
          return errorResult(`Switched to Design. Use get_asset and apply_asset_edits on ${existing.supersededBy}.`);
        const version = input.baseVersion;
        checkVersion(existing, version, !input.dryRun);
        const source = docStore.getSource(input.docId);
        const { nextDoc, results } = await applyTouchupOps(existing, input.ops, decodedImages, source);
        const failed = input.atomic !== false && results.some((r) => !r.ok);
        if (!failed) {
          try {
            validatePdfDoc(nextDoc);
          } catch (error) {
            const last = [...results].reverse().find((r) => r.ok);
            if (last) {
              last.ok = false;
              last.message = String(error);
            }
            return batchResult(existing, existing, results, { ...input, atomic: true }, source);
          }
        }
        const saved = failed
          ? existing
          : input.dryRun
            ? nextDoc
            : docStore.save(nextDoc, "agent", { expectedVersion: version, requireVersion: true });
        return batchResult(saved, existing, results, input, source);
      } catch (error) {
        return toolFailure(error);
      }
    }),
  );

  server.registerResource(
    "pdf-export",
    new ResourceTemplate("file:///export/{snapshotId}.pdf", { list: undefined }),
    { title: "Exported PDF", mimeType: "application/pdf" },
    async (uri, { snapshotId }) => {
      const snapshot = docStore.readSnapshot(String(snapshotId));
      if (!snapshot || !("pdfBytes" in snapshot)) throw new Error("This export expired. Export the PDF again.");
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(snapshot.pdfBytes).toString("base64") }] };
    },
  );

  // Per-doc download resource (touch-up mode). Langdock turns resources/read
  // contents into an attachment; the last path segment becomes the filename.
  server.registerResource(
    "pdf-file",
    new ResourceTemplate("file:///pdf/{docId}.pdf", { list: undefined }),
    { title: "Edited PDF file", description: "The document with this id as a PDF.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const doc = docStore.get(String(docId));
      if (!doc) throw new Error(`Unknown document ${String(docId)}`);
      const bytes = await docToPdf(doc, docStore.getSource(doc.id));
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Clean per-asset download resource (design mode, no embedded editable source).
  // Registered before asset-file; asset-file also strips trailing -clean as a fallback.
  server.registerResource(
    "asset-clean-file",
    new ResourceTemplate("file:///asset/{docId}-clean.pdf", { list: undefined }),
    {
      title: "Clean exported asset PDF",
      description: "Shareable design-mode asset PDF without embedded editable source.",
      mimeType: "application/pdf",
    },
    async (uri, { docId }) => {
      const bytes = await assetStore.exportPdf(String(docId), { includeSource: false });
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Per-asset download resource (design mode). Includes the embedded source
  // attachment so re-opening the exported PDF restores blocks losslessly.
  server.registerResource(
    "asset-file",
    new ResourceTemplate("file:///asset/{docId}.pdf", { list: undefined }),
    { title: "Exported asset PDF", description: "The design-mode asset with this id as a PDF.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const rawId = String(docId);
      const isClean = rawId.endsWith("-clean");
      const id = isClean ? rawId.slice(0, -"-clean".length) : rawId;
      const bytes = await assetStore.exportPdf(id, { includeSource: !isClean });
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Called by the editor UI after edits. Hidden from the model.
  registerAppTool(
    server,
    "save_doc",
    {
      ...toolMeta("Save document", "write"),
      inputSchema: closedShape({
        doc: z.unknown(), // Private editor state is parsed by docSchema below.
        baseVersion: z.number().int().positive().optional(),
        expectedVersion: z.number().int().positive().optional(),
        clientId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ doc: rawDoc, ...opts }) => {
      try {
        const doc = docSchema.parse(rawDoc);
        const saved = docStore.save(doc as PdfDoc, "user", {
          expectedVersion: opts.baseVersion ?? opts.expectedVersion, clientId: opts.clientId, requireVersion: true,
        });
        return { content: [], structuredContent: { docId: saved.id, doc: saved, version: saved.version } };
      } catch (error) {
        const failure = toolFailure(error);
        if (error instanceof VersionConflictError) failure.structuredContent = { ...failure.structuredContent, doc: error.doc };
        return failure;
      }
    },
  );

  return server;
}
