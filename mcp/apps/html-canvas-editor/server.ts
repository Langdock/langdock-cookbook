import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// zod v4 API: `.meta({ format: "file" })` marks file attachment inputs for MCP hosts.
import { z } from "zod/v4";
import { getAppCsp, getCustomFontUrls, getExtraFontHosts } from "./src/fonts.ts";
import { deckToHtml, deckSummary, fileSlug, htmlToDeck } from "./src/html.ts";
import { PDF_MIME, deckToPdf, htmlToPdf } from "./src/pdf.ts";
import { PPTX_MIME, deckToPptx } from "./src/pptx.ts";
import { isPptx, pptxToDeck } from "./src/pptx-import.ts";
import { applyCanvasPatch, matchesLayer, regionSchema, type Layer } from "./src/patch.ts";
import { PROVISIONAL_LAYOUT_GUIDANCE, SERVER_INSTRUCTIONS } from "./src/model-guides.ts";
import { registerModelProtocol, toolHints } from "./src/model-protocol.ts";
import {
  failure, inputFailure, missingRevision, needsCompilation, normalizePatchInput, parseOperations, patchDescription, patchFailure,
  patchInputSchema, patchResult, prepareBlocks, readDescription, revisionConflict, type CompilerReport,
} from "./src/patch-contract.ts";
import { buildCanvasOutline, hasRole, layerRole, sectionBands } from "./src/canvas-outline.ts";
import { fitResult } from "./src/mcp-budget.ts";
import { CanvasUnavailableError } from "./src/canvas-unavailable.ts";
import { formatRetentionDuration } from "./src/retention.ts";
import { deckStore, RevisionConflictError, RevisionRequiredError, RollbackUnavailableError, retentionConfig } from "./src/store.ts";
import { renderCanvasSnapshot, type CanvasSnapshotResult, type SnapshotOptions } from "./src/visual-snapshot.ts";
import { componentAction, type CanvasMode, type Deck } from "./src/types.ts";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const CANVAS_URI = "ui://html-canvas/editor.html";
const BASE_URL_MARKER = 'window.__CANVAS_BASE__=""';

export function deckFileUri(deckId: string, ext: "html" | "pptx" | "pdf" = "html"): string {
  return `file:///slides/${deckId}.${ext}`;
}

const modeSchema = z
  .enum(["free", "slide"])
  .describe(
    'Canvas view mode — choose whichever best fits the content, or omit to auto-detect: "free" (Page view) for unboxed reports, dashboards, one-pagers, documents, tables, and arbitrary web pages; "slide" (Slide view) for 16:9 presentations, pitch decks, multi-slide decks, and full-screen presenter mode.',
  );

const deckSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  width: z.number(),
  height: z.number(),
  mode: z.enum(["free", "slide"]).optional(),
  revision: z.number().optional(),
  source: z.enum(["sample", "user", "agent"]).optional(),
  updatedAt: z.string().optional(),
  rawHtml: z.string().optional(),
  layoutState: z.enum(["provisional", "ready"]).optional(),
  fontCss: z.string().optional(),
  customFontUrls: z.array(z.string()).optional(),
  slides: z.array(z.record(z.string(), z.unknown())),
});

/**
 * File attachment input. When a user attaches an .html or .pptx file in chat and
 * the model references it, the MCP host resolves it into this object before the
 * call reaches us.
 */
const fileSchema = z
  .object({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .describe("The HTML or slide deck file the user attached in chat, .html or .pptx. Always use this for attachments (reference the attached file here).")
  .meta({ format: "file" });

type FileInput = z.infer<typeof fileSchema>;

const deckIdSchema = z
  .string()
  .describe("Deck id returned by open_slide_canvas (also shown in its result as `deckId`).");
const requiredDeckId = z.string().optional()
  .describe("Required. deckId of the open canvas, from live canvas context or the open_slide_canvas result.");
const revisionSchema = z.int().nonnegative().optional();

function looksLikeHtml(text: string): boolean {
  return /<\s*(!doctype|html|body|section|main|article|header|footer|div|h[1-6]|p|span|svg|table)\b/i.test(text);
}

type Source = { kind: "html"; html: string; fallbackTitle?: string } | { kind: "pptx"; bytes: Uint8Array; fallbackTitle?: string };

const PDF_INPUT_ERROR =
  "PDF files are not supported as input. Provide an .html or .pptx file to edit; PDF is an export format available via export_slides_pdf.";

function isPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  const header = Buffer.from(bytes.subarray(0, 16)).toString("latin1").replace(/^\uFEFF/, "").trimStart();
  return header.startsWith("%PDF-");
}

function isPdfRawString(value: string): boolean {
  const trimmed = value.replace(/^\uFEFF/, "").trimStart();
  if (trimmed.startsWith("%PDF-")) return true;
  if (!trimmed.includes("<") && trimmed.length < 400 && /\.pdf$/i.test(trimmed)) return true;
  return false;
}

function extractHtmlTitle(html: string): string | undefined {
  const raw = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
  return raw || undefined;
}

/** Attached file → HTML text or PPTX bytes. The user never has to say which. */
function decodeFile(file: FileInput): Source {
  const bytes = new Uint8Array(Buffer.from(file.base64, "base64"));
  if (isPdfBytes(bytes) || /\.pdf$/i.test(file.fileName) || /^application\/pdf\b/i.test(file.mimeType)) {
    throw new Error(`${file.fileName}: ${PDF_INPUT_ERROR}`);
  }
  const fallbackTitle = titleFromFile(file);
  if (isPptx(bytes, file.fileName, file.mimeType)) return { kind: "pptx", bytes, fallbackTitle };
  if (/\.pptx?$/i.test(file.fileName) || /powerpoint|presentation/i.test(file.mimeType)) {
    throw new Error(`${file.fileName} is not a .pptx PowerPoint file (legacy .ppt is not supported; save it as .pptx).`);
  }
  const html = Buffer.from(bytes).toString("utf8");
  if (!looksLikeHtml(html)) {
    throw new Error(`${file.fileName} does not look like HTML or PowerPoint (${file.mimeType}). Attach an .html or .pptx file.`);
  }
  return { kind: "html", html, fallbackTitle };
}

function titleFromFile(file: FileInput): string {
  return file.fileName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || "Imported deck";
}

/**
 * Some "HTML files" are just a shell that iframes the real page via `srcdoc`.
 * Unwrap inline `srcdoc` so the user edits the inner document directly.
 */
async function unwrapIframeShell(html: string): Promise<string> {
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  const stripped = body.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const iframes = [...stripped.matchAll(/<iframe\b([^>]*)>/gi)];
  const textOutside = stripped.replace(/<iframe\b[\s\S]*?(?:<\/iframe>|>)/gi, "").replace(/<[^>]+>/g, "").trim();
  if (iframes.length !== 1 || textOutside.length > 40) return html;

  const attrs = iframes[0]![1] ?? "";
  const srcdoc = attrs.match(/\bsrcdoc\s*=\s*"([^"]*)"|\bsrcdoc\s*=\s*'([^']*)'/i);
  if (srcdoc) {
    const raw = srcdoc[1] ?? srcdoc[2] ?? "";
    return raw.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  }
  return html;
}

/** A path or filename where markup was expected (e.g. `/mnt/data/deck.html`). */
function looksLikeFileReference(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.includes("<")) return false;
  return (
    trimmed.length < 400 &&
    (/^(\/mnt\/data\/|attachment\/\/|file:\/\/|https?:\/\/|)/i.test(trimmed) && /\.(html?|pptx?)$/i.test(trimmed))
  );
}

async function resolveSource(input: { file?: FileInput; html?: string }): Promise<Source | null> {
  if (input.file) {
    const source = decodeFile(input.file);
    if (source.kind === "pptx") return source;
    return { ...source, html: await unwrapIframeShell(source.html) };
  }
  const inline = input.html?.trim();
  if (!inline) return null;
  if (isPdfRawString(inline)) {
    throw new Error(PDF_INPUT_ERROR);
  }
  if (looksLikeFileReference(inline)) {
    throw new Error(
      `\`html\` received a file reference ("${inline}") instead of HTML markup. Attached files must be passed in the \`file\` parameter (pass the same reference there); \`html\` is only for raw markup.`,
    );
  }
  if (!looksLikeHtml(inline)) {
    throw new Error("`html` does not contain HTML markup. Pass raw HTML, or an attached file in `file`.");
  }
  return { kind: "html", html: await unwrapIframeShell(inline) };
}

/**
 * When an agent reads the exported HTML via `read_canvas` and modifies the
 * `<main class="deck">` markup without updating `<script id="deck-data">`,
 * `htmlToDeck` would otherwise parse the stale JSON blob and ignore the
 * agent's HTML edits. Detect markup divergence and strip the stale JSON tag
 * while preserving fontCss, mode, and component animations by id.
 */
function parseAgentHtml(html: string): Deck {
  const scriptRe = /<script type="application\/json" id="deck-data">([\s\S]*?)<\/script>/i;
  const match = html.match(scriptRe);
  if (!match) return htmlToDeck(html);

  let embedded: Deck | null = null;
  try {
    embedded = JSON.parse(match[1]!) as Deck;
  } catch {
    return htmlToDeck(html.replace(scriptRe, ""));
  }
  if (!embedded?.slides?.length) {
    return htmlToDeck(html.replace(scriptRe, ""));
  }

  const extractMain = (doc: string) => doc.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]?.trim() ?? "";
  const extractTitle = (doc: string) => doc.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim() ?? "";
  const canonical = deckToHtml(embedded);
  if (extractMain(html) === extractMain(canonical) && extractTitle(html) === extractTitle(canonical)) {
    return htmlToDeck(html);
  }

  const parsed = htmlToDeck(html.replace(scriptRe, ""));
  if (!parsed.fontCss && embedded.fontCss) parsed.fontCss = embedded.fontCss;
  if (embedded.mode) parsed.mode = embedded.mode;

  const animationsById = new Map<string, Deck["slides"][number]["components"][number]["animation"]>();
  for (const slide of embedded.slides) {
    for (const comp of slide.components ?? []) {
      if (comp.id && comp.animation) animationsById.set(comp.id, comp.animation);
    }
  }
  if (animationsById.size > 0) {
    for (const slide of parsed.slides) {
      for (const comp of slide.components) {
        if (!comp.animation && animationsById.has(comp.id)) {
          comp.animation = animationsById.get(comp.id);
        }
      }
    }
  }
  return parsed;
}

async function applyDeckUpdate(
  targetId: string,
  input: { file?: FileInput; html?: string; title?: string; mode?: CanvasMode; canvasMode?: CanvasMode },
  expectedRevision?: number,
): Promise<Deck> {
  const requestedMode = input.mode ?? input.canvasMode;
  const existing = deckStore.get(targetId);
  if (!existing) throw new Error(unavailableCanvasMessage);
  const source = await resolveSource(input);

  if (source) {
    const parsed =
      source.kind === "pptx"
        ? await pptxToDeck(source.bytes, source.fallbackTitle)
        : parseAgentHtml(source.html);
    const resolvedTitle =
      input.title ??
      (parsed.title && parsed.title !== "Imported deck"
        ? parsed.title
        : source.fallbackTitle ?? existing?.title ?? "Untitled deck");
    const resolvedMode: CanvasMode =
      requestedMode ?? (source.kind === "pptx" ? "slide" : existing?.mode ?? parsed.mode ?? "free");
    return deckStore.save(
      {
        ...parsed,
        id: targetId,
        title: resolvedTitle,
        mode: resolvedMode,
        revision: existing?.revision,
      },
      "agent",
      { expectedRevision },
    );
  }

  return deckStore.save(
    {
      ...existing,
      title: input.title ?? existing.title,
      mode: requestedMode ?? existing.mode ?? "free",
    },
    "agent",
    { expectedRevision },
  );
}

/**
 * Maximum serialized deck byte size to inline inside MCP `structuredContent`.
 * Some MCP hosts offload tool results above ~50 KB to disk and
 * replace them with a truncated `{ excerpt, spilled: true }` envelope, breaking
 * iframe hydration. Staying well below that limit ensures `structuredContent`
 * always arrives intact with `deckId` + `deckUrl`, and the iframe fetches the
 * full deck directly over `GET /api/decks/:id`.
 */
export const MAX_INLINE_DECK_BYTES = 24_000;

/**
 * Compact hydration is independent of PUBLIC_URL: a large deck is never inlined
 * into a tool result. The canvas recovers the full deck through the app-only
 * `load_deck` tool (or the hosted GET /api/decks/:id when a public URL exists).
 */
export function shouldOmitInlineDeck(deck: Deck, _baseUrl = ""): boolean {
  return Buffer.byteLength(JSON.stringify(deck), "utf8") > MAX_INLINE_DECK_BYTES;
}

function deckResult(deck: Deck, extra?: string, baseUrl = "") {
  const header = extra ? `${extra}\n\n` : "";
  // Keep the model-facing text small: the deck itself (which can carry inline
  // images or large HTML) is loaded by the canvas via GET /api/decks/:id when
  // it exceeds MAX_INLINE_DECK_BYTES so MCP hosts never spill/truncate the result.
  const slides = deck.slides
    .map((slide, index) => {
      const counts: Record<string, number> = {};
      for (const comp of slide.components) {
        counts[comp.type] = (counts[comp.type] ?? 0) + 1;
      }
      const breakdown = Object.entries(counts)
        .map(([t, n]) => `${n} ${t}`)
        .join(", ");
      const detail = breakdown ? `${slide.components.length} layers: ${breakdown}` : `${slide.components.length} layers`;
      return `${index + 1}. ${slide.name} (${detail})`;
    })
    .join("\n");
  const rawHtmlNote = deck.rawHtml
    ? "\nrenderEngine: Full HTML + <style> CSS rendered in browser canvas and flattened into editable layers"
    : "";
  const antiLoopHint =
    "\n\nIMPORTANT: Do NOT call open_slide_canvas again to test, probe, or edit — the card is already live in the user's chat. Use patch_canvas for targeted edits. Use update_canvas with this deckId only for full replacement.";
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const deckUrl = normalizedBase && deck.id ? `${normalizedBase}/api/decks/${encodeURIComponent(deck.id)}` : undefined;
  const omitInline = shouldOmitInlineDeck(deck, normalizedBase);
  const structuredContent: Record<string, unknown> = {
    deckId: deck.id,
    mode: deck.mode ?? "free",
    revision: deck.revision ?? 1,
    title: deck.title,
    slideCount: deck.slides.length,
  };
  if (deckUrl) structuredContent.deckUrl = deckUrl;
  if (!omitInline) structuredContent.deck = deck;

  return {
    content: [
      {
        type: "text" as const,
        text: `deckId: ${deck.id}\n${header}mode: ${deck.mode ?? "free"}\nrevision: ${deck.revision ?? 1}${rawHtmlNote}\n${deckSummary(deck)}\n${slides}${antiLoopHint}`,
      },
    ],
    structuredContent,
  };
}

const readSchema = {
  deckId: requiredDeckId,
  slideIndex: z.int().nonnegative().optional().describe("Zero-based page or slide, default all"),
  query: z.string().optional().describe("Case-insensitive substring of layer id, name, content, link or group"),
  componentIds: z.array(z.string()).min(1).optional().describe("Exact IDs for full layer JSON instead of previews"),
  nearComponentId: z.string().min(1).optional().describe("Same page, within 240 units of this layer's bounds"),
  role: z.string().min(1).optional().describe("heading, button, card, link, control, disclosure, tab, table or layer type"),
  region: regionSchema.optional().describe("Match layers intersecting the supplied bounds"),
  types: z.array(z.string()).optional(),
  limit: z.int().min(1).max(300).optional().describe("Default 120; may return fewer to fit the response. Continue with nextOffset."),
  offset: z.int().nonnegative().optional(),
  detailOffset: z.int().nonnegative().optional().describe("Continue an oversized component JSON string at nextDetailOffset, keeping componentIds and offset unchanged"),
  includeHtml: z.boolean().optional().describe("Opt in to exported HTML (may be truncated); default false"),
  includeDeck: z.boolean().optional().describe("App recovery only, not for model calls: full unbounded deck JSON, exempt from the 48 KB budget; default false"),
};
const readInput = z.object(readSchema);
const readInputSchema = readInput.meta({ required: ["deckId"] });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** Prefix that still fits when encoded as a JSON string. */
function boundedPrefix(value: string, budget: number) {
  let end = Math.min(Math.max(0, budget), value.length);
  while (end && bytes(value.slice(0, end)) > budget) end = Math.floor(end * 0.9);
  return value.slice(0, end);
}
function preview(value: string, length = 38) {
  const line = value.replace(/\s+/g, " ");
  return line.length > length ? line.slice(0, length) + "…" : line;
}
function layerLine(c: Layer) {
  const pos = `x=${c.x} y=${c.y} w=${c.width} h=${c.height}`;
  const text = c.text || c.placeholder || c.richHtml || c.html || "";
  const label = text ? JSON.stringify(preview(text, 32)) : "";
  const detail = c.type === "arrow"
    ? `arrow(${c.x1 ?? c.x},${c.y1 ?? c.y} -> ${c.x2 ?? c.x + c.width},${c.y2 ?? c.y}, style=${c.arrowStyle ?? "curved"}${label ? `, label=${label}` : ""})`
    : label;
  const a = componentAction(c);
  const style = [c.groupId && `groupId=${c.groupId}`, c.color && `color=${preview(c.color)}`,
    c.background && `bg=${preview(c.background)}`, c.fontSize && `fontSize=${c.fontSize}`,
    c.borderRadius != null && `radius=${c.borderRadius}`, `role=${layerRole(c)}`,
    a && `action=${a.kind}`, a?.kind === "link" && `href=${preview(a.href)}`,
    a?.kind === "scroll" && `to=#${preview(a.targetAnchor)}`, a?.kind === "slide" && `page=${a.slideIndex}`,
    a?.kind === "toggle" && (a.open ? "open" : "closed"), a?.kind === "tab" && `tab=${preview(a.tabId)}`,
    !a && /<a\s[^>]*href=/i.test(c.html ?? "") && "action=inline-link",
    c.controlMeta && `control=${c.controlMeta.controlKind}`, c.tabPanel && `panel=${preview(c.tabPanel.tabId)}`,
    c.disclosure && "disclosure", c.hidden && "hidden", c.anchorId && `anchor=${preview(c.anchorId)}`].filter(Boolean).join(" ");
  const name = !text || c.type === "arrow" ? `name=${JSON.stringify(preview(c.name, 26))} ` : "";
  return `[${c.type}] id=${c.id} ${name}${pos} ${style}: ${detail}`;
}

function readResult(deck: Deck, input: z.infer<typeof readInput>) {
  const { slideIndex, componentIds, offset = 0, limit = 120 } = input;
  if (slideIndex !== undefined && !deck.slides[slideIndex]) return errorResult(`Unknown slideIndex ${slideIndex}`);
  const layoutState = deck.layoutState ?? "ready";
  const hideUnmeasured = layoutState === "provisional" && !input.includeDeck;
  const near = !hideUnmeasured && input.nearComponentId && deck.slides.flatMap(s => s.components).find(c => c.id === input.nearComponentId);
  if (!hideUnmeasured && input.nearComponentId && !near) return errorResult("Unknown nearComponentId; check the layer ID.");
  const sections: Array<ReturnType<typeof sectionBands>[number] & { slideIndex: number }> = [];
  const metadata = {
    deckId: deck.id, title: preview(deck.title, 240), mode: deck.mode ?? "free", revision: deck.revision ?? 1,
    layoutState, lastEditedBy: deck.source, source: deck.source, updatedAt: deck.updatedAt, canvasSize: `${deck.width}x${deck.height}`, pages: deck.slides.length,
  };
  const lines = Object.entries(metadata).map(([k, v]) => `${k}: ${v}`);
  const nextAction = layoutState === "provisional"
    ? PROVISIONAL_LAYOUT_GUIDANCE
    : `Pass deckId="${deck.id}" and expectedRevision=${metadata.revision} to patch_canvas. Use componentIds for precise properties.`;
  lines.push(`nextAction: ${nextAction}`);
  // Budget serialized JSON (including escaping and UTF-8), not JS string length.
  let remaining = componentIds ? 32_000 : 18_000;
  let nextDetailOffset: number | undefined;
  let detailChunk: string | undefined;
  let headerBudget = 2500;
  let total = 0, returned = 0, stopped = false;
  const details: Layer[] = [];
  const filter = { ...input, ids: componentIds };
  const pages: string[] = [];
  deck.slides.forEach((slide, i) => {
    if (slideIndex !== undefined && i !== slideIndex) return;
    if (near && !slide.components.includes(near)) return;
    if (!hideUnmeasured && !componentIds && sections.length < 12) {
      for (const band of sectionBands(slide, slide.height ?? deck.height)) {
        const section = { slideIndex: i, ...band };
        if (bytes(section) > headerBudget || sections.length >= 12) break;
        sections.push(section);
        headerBudget -= bytes(section);
      }
    }
    const start = total;
    const components = hideUnmeasured ? [] : slide.components;
    for (const c of components) {
      if (!matchesLayer(c, filter) || (input.role && !hasRole(c, input.role))) continue;
      if (near && (c.x > near.x + near.width + 240 || c.y > near.y + near.height + 240 ||
        c.x + c.width < near.x - 240 || c.y + c.height < near.y - 240)) continue;
      if (total++ < offset || stopped || returned >= limit) continue;
      const detail = componentIds ? JSON.stringify(c) : layerLine(c);
      const line = `${i} ${detail}`;
      const cost = bytes(line);
      if (cost > remaining || (componentIds && input.detailOffset && !returned)) {
        if (!returned) {
          if (componentIds) {
            const start = input.detailOffset ?? 0;
            detailChunk = boundedPrefix(detail.slice(start), remaining - 500);
            if (start + detailChunk.length < detail.length) nextDetailOffset = start + detailChunk.length;
            lines.push(`Slide ${i}: oversized component JSON in detailChunk. ${nextDetailOffset !== undefined
              ? `Continue with offset=${offset}, detailOffset=${nextDetailOffset}; concatenate chunks before parsing.`
              : "Final chunk."}`);
          } else lines.push(`Oversized layer ${preview(c.id)}; use componentIds for full details.`);
          returned++;
        }
        stopped = true;
        continue;
      }
      remaining -= cost;
      lines.push(line);
      if (componentIds) details.push(c);
      returned++;
    }
    const page = `slideIndex ${i}: ${preview(slide.name)} (${slide.width ?? deck.width}x${slide.height ?? deck.height}, bg=${preview(slide.background)}, ${components.length} layers, ${total - start} matched)`;
    if (headerBudget >= bytes(page)) {
      pages.push(page);
      headerBudget -= bytes(page);
    } else if (headerBudget >= 0) {
      pages.push("More pages: use slideIndex for individual dimensions.");
      headerBudget = -1;
    }
  });
  const nextOffset = offset + returned < total ? offset + returned : undefined;
  const summary = hideUnmeasured ? "Browser Shadow DOM flattening is still completing; layer IDs and sections are withheld." : `Matched ${total}, offset ${offset}, returned ${returned}${nextOffset !== undefined ? `; nextOffset: ${nextOffset}` : ""}. Layer lines start with slideIndex.`;
  lines.splice(Object.keys(metadata).length + 1, 0, summary, ...pages);
  const structuredContent: Record<string, unknown> = { ...metadata, nextAction, sections, total, offset, returned, nextOffset, detailChunk, nextDetailOffset };
  if (hideUnmeasured) structuredContent.layers = [];
  if (!componentIds) {
    const outline = buildCanvasOutline(deck, { slideIndex: slideIndex ?? 0, limit: 4 });
    structuredContent.outline = { slideIndex: outline.slideIndex, layoutState: outline.layoutState,
      designTokens: outline.designTokens, freeSlots: outline.freeSlots };
  }
  const result = { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent };
  if (componentIds && detailChunk === undefined && bytes(result) + bytes(details) < 38_000) structuredContent.components = details;
  if (input.includeHtml && hideUnmeasured) {
    // The exported deck embeds generated layer IDs; do not expose them before measurement.
    result.content[0].text += "\nExported HTML is available once the layout is ready.";
  } else if (input.includeHtml) {
    const html = deckToHtml(deck);
    const room = Math.max(0, 39_000 - bytes(result));
    if (bytes(html) <= room) structuredContent.html = html;
    else {
      structuredContent.html = boundedPrefix(html, room);
      structuredContent.htmlTruncated = true;
      result.content[0].text += "\nHTML truncated. Use componentIds, region or query to inspect layers, or export_slides_html for the full document.";
    }
  }
  if (input.includeDeck) structuredContent.deck = deck;
  return result;
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const retentionLabel = formatRetentionDuration(retentionConfig.documentRetentionMs, "long");
const unavailableCanvasMessage = `This canvas is no longer available. Canvases expire ${retentionLabel} after the last saved change.`;
const unavailableDownloadMessage = "This download link is no longer available. Export the canvas again to get a new link.";

function unknownDeck() {
  return errorResult(`${unavailableCanvasMessage} Open a new canvas to start again.`);
}

type ToolResult = { content: CallToolResult["content"]; structuredContent?: Record<string, unknown>; isError?: boolean };

/** Every existing-canvas tool targets one explicit deck; never fall back to another user's latest canvas. */
function requireDeck(deckId: unknown, tool: string): { deck: Deck } | { error: ReturnType<typeof failure> } {
  if (typeof deckId !== "string" || !deckId.trim()) {
    return { error: failure(undefined, "missing_deck_id", `${tool} needs deckId to know which canvas to use.`,
      "Pass deckId from the live canvas context or the open_slide_canvas result. To start fresh, call open_slide_canvas instead.",
      { field: "deckId" }) };
  }
  const deck = deckStore.get(deckId.trim());
  if (!deck) {
    return { error: failure(undefined, "unknown_deck", unavailableCanvasMessage,
      "Check the deckId in the live canvas context, or call open_slide_canvas to open a new canvas.", { field: "deckId" }) };
  }
  return { deck };
}

const MAX_LISTED_DIAGNOSTICS = 12;

/** Render a picture of `deck` and append it plus compact diagnostics; never throws. */
async function attachSnapshot(result: ToolResult, deck: Deck, options: SnapshotOptions, purpose: "preview" | "snapshot"): Promise<boolean> {
  let snap: CanvasSnapshotResult;
  try {
    snap = await renderCanvasSnapshot(deck, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.structuredContent = { ...result.structuredContent, [`${purpose}Error`]: message.slice(0, 300) };
    if (purpose === "preview") result.content.push({ type: "text", text: `Preview picture unavailable: ${message.slice(0, 200)}` });
    return false;
  }
  const { overflows, lowContrast, outOfBounds } = snap.diagnostics;
  const diagnostics = {
    overflows: overflows.slice(0, MAX_LISTED_DIAGNOSTICS), lowContrast: lowContrast.slice(0, MAX_LISTED_DIAGNOSTICS),
    outOfBounds: outOfBounds.slice(0, MAX_LISTED_DIAGNOSTICS),
    counts: { overflows: overflows.length, lowContrast: lowContrast.length, outOfBounds: outOfBounds.length },
  };
  const slideIndex = options.slideIndex ?? 0;
  const slide = deck.slides[slideIndex]!;
  const page = { width: slide.width ?? deck.width, height: slide.height ?? deck.height };
  const info = {
    deckId: deck.id, revision: deck.revision ?? 1, slideIndex, mode: options.mode ?? "full", dimensions: page,
    image: { width: snap.width, height: snap.height, scale: Math.round(snap.scale * 1000) / 1000, clip: snap.clip, imageBytes: snap.imageBytes, clippedHeight: snap.clippedHeight, format: snap.mimeType === "image/png" ? "png" : "jpeg", reducedToFit: snap.reducedToFit },
    diagnostics, ...(snap.warnings.length ? { renderWarnings: snap.warnings.slice(0, 6) } : {}), elapsedMs: Math.round(snap.elapsedMs),
  };
  const issues = [
    ...overflows.slice(0, 3).map(o => `overflow ${o.id} ("${o.preview.slice(0, 40)}")`),
    ...lowContrast.slice(0, 3).map(o => `low contrast ${o.id} ${o.ratio.toFixed(2)}:1 (needs ${o.required}:1)`),
    ...outOfBounds.slice(0, 3).map(o => `out of bounds ${o.id}`),
  ];
  const summary = `${purpose === "preview" ? "Preview (simulated result)" : "Snapshot"} of page ${slideIndex} at revision ${info.revision}, ${page.width}×${page.height} page → ${snap.width}×${snap.height} picture. ` +
    `Diagnostics: ${overflows.length} overflows, ${lowContrast.length} low contrast, ${outOfBounds.length} out of bounds${issues.length ? `: ${issues.join("; ")}` : ""}.`;
  result.content.push({ type: "image", data: snap.imageBase64, mimeType: snap.mimeType }, { type: "text", text: summary + ` Picture: ${snap.mimeType === "image/png" ? "PNG" : "JPEG"}, ${snap.imageBytes} bytes, scale ${snap.scale.toFixed(2)}, ${snap.clippedHeight} page units tall${snap.reducedToFit ? " (reduced to fit the size budget)" : ""}.` });
  result.structuredContent = purpose === "preview" ? { ...result.structuredContent, preview: info } : { ...result.structuredContent, ...info };
  return true;
}

export async function readCanvasHtml(baseUrl: string): Promise<string> {
  const html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  const customFontUrls = getCustomFontUrls();
  const extraFontHosts = getExtraFontHosts();
  const bootstrapGlobals = [
    `window.__CANVAS_BASE__=${JSON.stringify(baseUrl)}`,
    customFontUrls.length ? `window.__CUSTOM_FONT_URLS__=${JSON.stringify(customFontUrls)}` : "",
    extraFontHosts.length ? `window.__EXTRA_FONT_HOSTS__=${JSON.stringify(extraFontHosts)}` : "",
  ]
    .filter(Boolean)
    .join(";");
  // The app runs inside the host's sandbox origin, so it needs to know where
  // this server lives to open download links and live SSE streams.
  return html.replace(BASE_URL_MARKER, bootstrapGlobals);
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "html-canvas-editor", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  registerAppTool(
    server,
    "open_slide_canvas",
    {
      ...toolHints("Open HTML / slide canvas", "write", true),
      description: [
        "Open a new canvas for an attached file or newly authored content. Do not reopen an active canvas to edit it.",
        "Choose `mode: \"free\"` (Page view) for reports, dashboards, one-pagers, and general HTML, or `mode: \"slide\"` (Slide view) for 16:9 presentations and pitch decks — or omit `mode` to auto-detect from the content.",
        "If the user attached an .html or .pptx file, pass it in `file`. Use `html` only for raw HTML markup. Once opened, use `patch_canvas` for follow-up changes to the same `deckId`.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        html: z
          .string()
          .optional()
          .describe(
            "Raw HTML markup you generated yourself, starting with a tag. NEVER a file path or filename: attached files go in `file`.",
          ),
        deckId: deckIdSchema.optional(),
        expectedRevision: revisionSchema.describe("With deckId and new content: revision you last saw, so a newer user edit is never overwritten."),
        title: z.string().optional().describe("Canvas or deck title. Defaults to the file's <title> or filename."),
        mode: modeSchema.optional(),
        canvasMode: modeSchema.optional().describe('Optional alias for `mode` ("free" or "slide").'),
      },
      _meta: { ui: { resourceUri: CANVAS_URI } },
    },
    async (input) => {
      try {
        const requestedMode = input.mode ?? input.canvasMode;
        if (input.deckId) {
          const current = deckStore.get(input.deckId);
          const hasUpdates = Boolean(
            input.file ||
              input.html?.trim() ||
              (input.title && input.title !== current?.title) ||
              (requestedMode && requestedMode !== (current?.mode ?? "free")),
          );
          if (hasUpdates) {
            if (current && input.expectedRevision === undefined) return missingRevision(current, "open_slide_canvas");
            const updated = await applyDeckUpdate(input.deckId, { ...input, mode: requestedMode }, input.expectedRevision);
            return deckResult(updated, "Updated the canvas in place.", baseUrl);
          }
          const existing = deckStore.get(input.deckId);
          if (!existing) return unknownDeck();
          return deckResult(existing, "Reopened the canvas.", baseUrl);
        }
        const source = await resolveSource(input);
        if (source) {
          let deck: Deck;
          if (source.kind === "pptx") {
            deck = await deckStore.createFromPptx(source.bytes, "agent", source.fallbackTitle, {
              title: input.title,
              mode: requestedMode ?? "slide",
            });
          } else {
            const parsed = parseAgentHtml(source.html);
            if (input.title) {
              parsed.title = input.title;
            } else if (parsed.title === "Imported deck" && source.fallbackTitle) {
              parsed.title = source.fallbackTitle;
            }
            if (requestedMode) {
              parsed.mode = requestedMode;
            }
            deck = deckStore.create(parsed, "agent");
          }
          return deckResult(
            deck,
            input.file
              ? `Opened the canvas with ${input.file.fileName}. The user edits it directly; use patch_canvas for follow-up changes.`
              : "Opened the canvas with the provided HTML. Use patch_canvas for follow-up changes.",
            baseUrl,
          );
        }
        const blank = deckStore.createBlank(input.title, requestedMode ?? "free");
        return deckResult(blank, "Opened a blank canvas.", baseUrl);
      } catch (error) {
        if (error instanceof RevisionConflictError) return revisionConflict(error.deck, input.expectedRevision, "open_slide_canvas");
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "read_canvas",
    {
      ...toolHints("Inspect an open canvas", "read"),
      description: readDescription,
      inputSchema: readInputSchema,
    },
    async (input) => {
      const found = requireDeck(input.deckId, "read_canvas");
      if ("error" in found) return found.error;
      // includeDeck is the editor's own recovery path and must stay complete.
      return fitResult(readResult(found.deck, input), undefined, ["deck"]);
    },
  );

  server.registerTool(
    "patch_canvas",
    {
      ...toolHints("Edit an open canvas in place", "write", true),
      description: patchDescription,
      inputSchema: patchInputSchema,
    },
    async (input) => {
      const normalized = normalizePatchInput(input);
      if ("issue" in normalized) {
        const deckId = (input as Record<string, unknown>).deckId;
        return inputFailure(typeof deckId === "string" ? deckStore.get(deckId) : undefined, normalized.issue);
      }
      const { request, notes } = normalized;
      const found = requireDeck(request.deckId, "patch_canvas");
      if ("error" in found) return found.error;
      const current = found.deck;
      const expected = request.expectedRevision;
      if (!request.dryRun && expected === undefined) return missingRevision(current);
      if (expected !== undefined && (current.revision ?? 1) !== expected) return revisionConflict(current, expected);
      const parsed = parseOperations(current, request.ops);
      if (parsed.error) return parsed.error;
      const ops = parsed.ops;
      let compiler: CompilerReport[] = [];
      try {
        let latest = current;
        if (needsCompilation(ops)) {
          compiler = await prepareBlocks(current, ops);
          // Compilation awaited a browser: re-pin the original id and revision.
          const fresh = deckStore.get(current.id!);
          if (!fresh) return unknownDeck();
          if (expected !== undefined && (fresh.revision ?? 1) !== expected) return revisionConflict(fresh, expected);
          latest = fresh;
        }
        // No await between the revision check and the single atomic save/notification.
        const patch = applyCanvasPatch(latest, ops, { dryRun: request.dryRun });
        const saved = request.dryRun || patch.noOp ? latest : deckStore.save(patch.deck, "agent", { expectedRevision: expected });
        const result: ToolResult = patchResult(saved, patch, { compiler, notes, summary: request.summary });
        if (request.preview) {
          const page = request.slideIndex ?? patch.elements[0]?.slideIndex ?? 0;
          await attachSnapshot(result, request.dryRun ? patch.deck : saved, { slideIndex: Math.min(page, patch.deck.slides.length - 1) }, "preview");
        }
        return fitResult(result);
      } catch (e) {
        if (e instanceof RevisionConflictError) return revisionConflict(e.deck, expected);
        return patchFailure(current, ops, e, request.slideIndex);
      }
    },
  );

  server.registerTool(
    "update_canvas",
    {
      ...toolHints("Replace an open canvas", "write", true),
      description: "Only for full-document replacement or importing another file into the same canvas. Requires deckId and expectedRevision. For targeted edits, use patch_canvas to preserve the user's changes.",
      inputSchema: z.object({
        deckId: requiredDeckId,
        expectedRevision: revisionSchema.describe("Required. Revision from live canvas context or read_canvas."),
        file: fileSchema.optional(),
        html: z
          .string()
          .optional()
          .describe(
            "Complete replacement HTML. Never pass truncated markup or a file path.",
          ),
        title: z.string().optional().describe("Optional updated title for the canvas."),
        mode: modeSchema.optional(),
        canvasMode: modeSchema.optional().describe('Optional alias for `mode` ("free" or "slide").'),
      }).meta({ required: ["deckId", "expectedRevision"] }),
    },
    async (input) => {
      try {
        const requestedMode = input.mode ?? input.canvasMode;
        const found = requireDeck(input.deckId, "update_canvas");
        if ("error" in found) return found.error;
        const target = found.deck;
        if (input.expectedRevision === undefined) return missingRevision(target, "update_canvas");
        if ((target.revision ?? 1) !== input.expectedRevision) return revisionConflict(target, input.expectedRevision, "update_canvas");
        const hasChanges = Boolean(input.file || input.html?.trim() || input.title || requestedMode);
        if (!hasChanges) {
          return errorResult("Provide at least one of `html`, `file`, `title`, or `mode` to update the canvas.");
        }
        const updated = await applyDeckUpdate(target.id!, { ...input, mode: requestedMode }, input.expectedRevision);
        return fitResult(deckResult(updated, "Updated the canvas in place (live synced to the open editor).", baseUrl), undefined, ["deck"]);
      } catch (error) {
        if (error instanceof RevisionConflictError) return revisionConflict(error.deck, input.expectedRevision, "update_canvas");
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "snapshot_canvas",
    {
      ...toolHints("Look at the rendered canvas", "read"),
      description: "Render a page (or one area or layer) to a PNG picture you can look at, plus automatic checks: overflows (clipped text), lowContrast (hard-to-read text) and outOfBounds (layers off the page). Use after layout changes or while polishing; it never changes the canvas.",
      inputSchema: z.object({
        deckId: requiredDeckId,
        slideIndex: z.int().nonnegative().optional().describe("Zero-based page; defaults to the page of componentId, else 0"),
        mode: z.enum(["full", "region", "component"]).optional().describe("Whole page (default), a region, or one layer"),
        componentId: z.string().min(1).optional().describe("Layer or group id for mode component"),
        region: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
          .optional().describe("Area for mode region, in page units"),
        maxWidth: z.int().min(64).max(2048).optional().describe("Longest picture width in pixels, default 1024"),
      }).meta({ required: ["deckId"] }),
    },
    async (input) => {
      const found = requireDeck(input.deckId, "snapshot_canvas");
      if ("error" in found) return found.error;
      const deck = found.deck;
      const mode = input.mode ?? (input.componentId ? "component" : input.region ? "region" : "full");
      let slideIndex = input.slideIndex;
      let componentIds: string[] | undefined;
      if (mode === "component") {
        if (!input.componentId) return failure(deck, "invalid_input", "mode component needs componentId.", "Pass componentId from read_canvas or live context.", { field: "componentId" });
        const pages = deck.slides.map((s, i) => ({ i, ids: s.components.filter(c => c.id === input.componentId || c.groupId === input.componentId).map(c => c.id) }));
        const hit = pages.find(p => (slideIndex === undefined || p.i === slideIndex) && p.ids.length);
        if (!hit) return failure(deck, "target_error", `No layer or group "${input.componentId}"${slideIndex !== undefined ? ` on page ${slideIndex}` : ""}.`, "Use an exact id from read_canvas or live context.", { field: "componentId" });
        slideIndex = hit.i;
        componentIds = hit.ids;
      }
      if (mode === "region" && !input.region) return failure(deck, "invalid_input", "mode region needs region {x,y,width,height}.", "Pass the area to capture in page units.", { field: "region" });
      if (slideIndex !== undefined && !deck.slides[slideIndex]) return failure(deck, "invalid_input", `Unknown slideIndex ${slideIndex}; the canvas has ${deck.slides.length} pages.`, "Use a zero-based index.", { field: "slideIndex" });
      const result: ToolResult = { content: [], structuredContent: {} };
      const ok = await attachSnapshot(result, deck, {
        slideIndex: slideIndex ?? 0, mode, componentIds, maxWidth: input.maxWidth,
        region: input.region && { x: input.region.x, y: input.region.y, w: input.region.width, h: input.region.height },
      }, "snapshot");
      if (!ok) return failure(deck, "snapshot_unavailable", String(result.structuredContent?.snapshotError ?? "The picture could not be rendered."),
        "Retry shortly, or rely on read_canvas bounds and the overlaps/warnings from patch_canvas.");
      return fitResult(result);
    },
  );

  server.registerTool(
    "undo_canvas",
    {
      ...toolHints("Undo canvas changes", "write"),
      description: "Roll the canvas back to an earlier revision (default: the previous one). The restore is saved as a new, higher revision and the open editor updates live. Requires deckId and expectedRevision.",
      inputSchema: z.object({
        deckId: requiredDeckId,
        expectedRevision: revisionSchema.describe("Required. Current revision from live context or read_canvas."),
        targetRevision: revisionSchema.describe("Revision to restore; default is expectedRevision - 1"),
      }).meta({ required: ["deckId", "expectedRevision"] }),
    },
    async (input) => {
      const found = requireDeck(input.deckId, "undo_canvas");
      if ("error" in found) return found.error;
      const deck = found.deck;
      if (input.expectedRevision === undefined) return missingRevision(deck, "undo_canvas");
      try {
        const restored = deckStore.rollback(deck.id!, { expectedRevision: input.expectedRevision, targetRevision: input.targetRevision, source: "agent" });
        const restoredFromRevision = input.targetRevision ?? input.expectedRevision - 1;
        const history = deckStore.getRevisionHistory(deck.id!).slice(-10);
        return fitResult({
          content: [{ type: "text" as const, text: `deckId: ${restored.id} · restored revision ${restoredFromRevision} as new revision ${restored.revision}. The open editor updated live. Next call: expectedRevision=${restored.revision}. Available revisions: ${history.map(h => h.revision).join(", ")}.` }],
          structuredContent: { deckId: restored.id, revision: restored.revision, restoredFromRevision, history, slideCount: restored.slides.length },
        });
      } catch (error) {
        if (error instanceof RevisionConflictError) return revisionConflict(error.deck, input.expectedRevision, "undo_canvas");
        if (error instanceof RollbackUnavailableError) {
          return failure(deck, "rollback_unavailable", error.message,
            `Pick targetRevision from availableRevisions (the last ${error.availableRevisions.length} revisions are kept).`,
            { availableRevisions: error.availableRevisions, field: "targetRevision" });
        }
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerAppResource(
    server,
    CANVAS_URI,
    CANVAS_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          csp: getAppCsp(baseUrl),
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: CANVAS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readCanvasHtml(baseUrl),
          _meta: {
            ui: {
              csp: getAppCsp(baseUrl),
            },
          },
        },
      ],
    }),
  );

  server.registerTool(
    "export_slides_html",
    {
      ...toolHints("Export slides as HTML", "export"),
      description: [
        "Return the deck as presentable, self-contained HTML. Use only when the user asks for the HTML, the file, or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { deckId: deckIdSchema },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck();
      const html = deckToHtml(deck);
      const id = deckStore.snapshot(deck);
      return {
        content: [
          { type: "text" as const, text: html },
          {
            type: "resource_link" as const,
            uri: deckFileUri(id),
            name: `${fileSlug(deck.title)}.html`,
            mimeType: "text/html",
            description: "Read this resource to attach the deck as a downloadable file",
          },
        ],
        structuredContent: {
          deckId: deck.id,
          downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined,
        },
      };
    },
  );

  // Download resource. MCP hosts turn resources/read contents into
  // an attachment; the last path segment becomes the filename.
  server.registerResource(
    "deck-html",
    new ResourceTemplate("file:///slides/{deckId}.html", { list: undefined }),
    {
      title: "Slide deck HTML file",
      description: "The deck with this id as a downloadable .html file.",
      mimeType: "text/html",
    },
    async (uri, { deckId }) => {
      const deck = deckStore.readSnapshot(String(deckId)) ?? deckStore.get(String(deckId));
      if (!deck) throw new Error(unavailableDownloadMessage);
      return {
        contents: [{ uri: uri.href, mimeType: "text/html", text: deckToHtml(deck) }],
      };
    },
  );

  server.registerTool(
    "export_slides_pptx",
    {
      ...toolHints("Export slides as PowerPoint", "export", true),
      description: [
        "Return the deck as a .pptx with native, editable shapes (text boxes, pictures, rectangles) and the entrance animations as PowerPoint animations.",
        "Use only when the user asks for PowerPoint / pptx. The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { deckId: deckIdSchema },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck();
      const id = deckStore.snapshot(deck);
      return {
        content: [
          { type: "text" as const, text: `${deckSummary(deck)}. Read the linked resource to attach the PowerPoint file.` },
          {
            type: "resource_link" as const,
            uri: deckFileUri(id, "pptx"),
            name: `${fileSlug(deck.title)}.pptx`,
            mimeType: PPTX_MIME,
            description: "Read this resource to attach the deck as a downloadable .pptx",
          },
        ],
        structuredContent: {
          deckId: deck.id,
          downloadUrl: baseUrl ? `${baseUrl}/download/${id}.pptx` : undefined,
        },
      };
    },
  );

  server.registerResource(
    "deck-pptx",
    new ResourceTemplate("file:///slides/{deckId}.pptx", { list: undefined }),
    {
      title: "Slide deck PowerPoint file",
      description: "The deck with this id as a downloadable .pptx.",
      mimeType: PPTX_MIME,
    },
    async (uri, { deckId }) => {
      const deck = deckStore.readSnapshot(String(deckId)) ?? deckStore.get(String(deckId));
      if (!deck) throw new Error(unavailableDownloadMessage);
      const bytes = await deckToPptx(deck);
      return {
        contents: [{ uri: uri.href, mimeType: PPTX_MIME, blob: Buffer.from(bytes).toString("base64") }],
      };
    },
  );

  server.registerTool(
    "export_slides_pdf",
    {
      ...toolHints("Export slides or HTML as PDF", "export", true),
      description: [
        "Render an open canvas deck (by `deckId`) or raw HTML / attached `.html` (directly, without creating a canvas deck) as a print-ready PDF using headless Chromium.",
        "Preserves declared page sizes (e.g. A4 portrait/landscape or 16:9 slides), backgrounds, and embedded fonts. Read the returned resource link to attach the .pdf file.",
      ].join(" "),
      inputSchema: {
        deckId: deckIdSchema.optional().describe("Deck id to export as PDF. Omit only when exporting direct `html`/`file`."),
        file: fileSchema.optional(),
        html: z
          .string()
          .optional()
          .describe("Raw HTML markup to render directly to PDF without opening a canvas. NEVER a file path or filename: attached files go in `file`."),
        title: z.string().optional().describe("Optional title/filename for the exported PDF."),
      },
    },
    async (input) => {
      try {
        if (input.file || input.html?.trim()) {
          const source = await resolveSource(input);
          if (!source) {
            return errorResult("Provide `deckId`, `html`, or `file` to export a PDF.");
          }
          if (source.kind === "html") {
            const resolvedTitle =
              input.title?.trim() || extractHtmlTitle(source.html) || source.fallbackTitle || "Document";
            const id = deckStore.snapshotPdfHtml(source.html, resolvedTitle);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Prepared PDF export for "${resolvedTitle}". Read the linked resource to attach the PDF file.`,
                },
                {
                  type: "resource_link" as const,
                  uri: deckFileUri(id, "pdf"),
                  name: `${fileSlug(resolvedTitle)}.pdf`,
                  mimeType: PDF_MIME,
                  description: "Read this resource to attach the exported .pdf",
                },
              ],
              structuredContent: {
                downloadUrl: baseUrl ? `${baseUrl}/download/${id}.pdf` : undefined,
              },
            };
          }
          const parsed = await pptxToDeck(source.bytes, source.fallbackTitle);
          const resolvedTitle = input.title?.trim() || parsed.title || source.fallbackTitle || "Presentation";
          parsed.title = resolvedTitle;
          const id = deckStore.snapshot(parsed);
          return {
            content: [
              {
                type: "text" as const,
                text: `${deckSummary(parsed)}. Read the linked resource to attach the PDF file.`,
              },
              {
                type: "resource_link" as const,
                uri: deckFileUri(id, "pdf"),
                name: `${fileSlug(resolvedTitle)}.pdf`,
                mimeType: PDF_MIME,
                description: "Read this resource to attach the exported .pdf",
              },
            ],
            structuredContent: {
              downloadUrl: baseUrl ? `${baseUrl}/download/${id}.pdf` : undefined,
            },
          };
        }

        const found = requireDeck(input.deckId, "export_slides_pdf");
        if ("error" in found) return found.error;
        const deck = found.deck;
        const resolvedTitle = input.title?.trim() || deck.title;
        const id = deckStore.snapshot({ ...deck, title: resolvedTitle });
        return {
          content: [
            {
              type: "text" as const,
              text: `${deckSummary(deck)}. Read the linked resource to attach the PDF file.`,
            },
            {
              type: "resource_link" as const,
              uri: deckFileUri(id, "pdf"),
              name: `${fileSlug(resolvedTitle)}.pdf`,
              mimeType: PDF_MIME,
              description: "Read this resource to attach the deck as a downloadable .pdf",
            },
          ],
          structuredContent: {
            deckId: deck.id,
            downloadUrl: baseUrl ? `${baseUrl}/download/${id}.pdf` : undefined,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerResource(
    "deck-pdf",
    new ResourceTemplate("file:///slides/{deckId}.pdf", { list: undefined }),
    {
      title: "Slide deck or HTML PDF file",
      description: "The deck or HTML snapshot with this id rendered as a downloadable .pdf.",
      mimeType: PDF_MIME,
    },
    async (uri, { deckId }) => {
      const id = String(deckId);
      const deck = deckStore.readSnapshot(id) ?? deckStore.get(id);
      if (deck) {
        const bytes = await deckToPdf(deck);
        return {
          contents: [{ uri: uri.href, mimeType: PDF_MIME, blob: Buffer.from(bytes).toString("base64") }],
        };
      }
      const htmlSnap = deckStore.readPdfHtmlSnapshot(id);
      if (htmlSnap) {
        const bytes = await htmlToPdf(htmlSnap.html);
        return {
          contents: [{ uri: uri.href, mimeType: PDF_MIME, blob: Buffer.from(bytes).toString("base64") }],
        };
      }
      throw new Error(unavailableDownloadMessage);
    },
  );

  // Called by the canvas UI after edits. Hidden from the model.
  registerAppTool(
    server,
    "save_deck",
    {
      ...toolHints("Save deck (internal)", "write"),
      description: "Internal: the canvas UI persists its edits with this. Do not call it yourself.",
      inputSchema: {
        deck: deckSchema,
        expectedRevision: z.number().int().min(0).optional(),
        clientId: z.string().max(64).optional(),
      },
      _meta: { ui: { resourceUri: CANVAS_URI, visibility: ["app"] } },
    },
    async ({ deck, expectedRevision, clientId }) => {
      try {
        const saved = deckStore.save(deck as Deck, {
          source: "user",
          expectedRevision,
          clientId: clientId && /^[\w-]{6,64}$/.test(clientId) ? clientId : undefined,
          requireRevision: true,
        });
        return deckResult(saved, "Saved.", baseUrl);
      } catch (error) {
        if (error instanceof RevisionConflictError) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "The canvas changed since it was loaded. Merge the latest version and retry." }],
            structuredContent: {
              error: "revision_conflict",
              code: "revision_conflict",
              currentRevision: error.currentRevision,
              deck: error.deck,
            },
          };
        }
        if (error instanceof CanvasUnavailableError) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: error.message }],
            structuredContent: { error: error.code, code: error.code },
          };
        }
        if (error instanceof RevisionRequiredError) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "Reload the latest version before saving." }],
            structuredContent: { error: "revision_required", code: "revision_required", currentRevision: error.currentRevision },
          };
        }
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  // App-only full-deck loader for compact hydration and recovery. Hidden from the model.
  registerAppTool(
    server,
    "load_deck",
    {
      ...toolHints("Load deck (internal)", "read"),
      description: "Internal: the canvas UI loads the full deck with this when the tool result was compact. Do not call it yourself.",
      inputSchema: { deckId: z.string() },
      _meta: { ui: { resourceUri: CANVAS_URI, visibility: ["app"] } },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck();
      return {
        content: [{ type: "text" as const, text: `Loaded deck ${deck.id} at revision ${deck.revision ?? 1}.` }],
        structuredContent: { deckId: deck.id, revision: deck.revision ?? 1, deck },
      };
    },
  );

  registerModelProtocol(server);
  return server;
}
