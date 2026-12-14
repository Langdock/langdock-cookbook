import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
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
import { applyCanvasPatch, matchesLayer, patchOpsSchema, regionSchema, type Layer, type PatchSummary } from "./src/patch.ts";
import { deckStore } from "./src/store.ts";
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
  fontCss: z.string().optional(),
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
): Promise<Deck> {
  const requestedMode = input.mode ?? input.canvasMode;
  const existing = deckStore.get(targetId);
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
    );
  }

  if (!existing) {
    throw new Error(
      `No deck with id "${targetId}" (never created, or expired after 7 days). Call open_slide_canvas to start a new one.`,
    );
  }

  return deckStore.save(
    {
      ...existing,
      title: input.title ?? existing.title,
      mode: requestedMode ?? existing.mode ?? "free",
    },
    "agent",
  );
}

/**
 * Maximum serialized deck byte size to inline inside MCP `structuredContent`.
 * Hosts such as Langdock Chat V2 offload tool results above ~50 KB to disk and
 * replace them with a truncated `{ excerpt, spilled: true }` envelope, breaking
 * iframe hydration. Staying well below that limit ensures `structuredContent`
 * always arrives intact with `deckId` + `deckUrl`, and the iframe fetches the
 * full deck directly over `GET /api/decks/:id`.
 */
export const MAX_INLINE_DECK_BYTES = 24_000;

export function shouldOmitInlineDeck(deck: Deck, baseUrl: string): boolean {
  if (!baseUrl.trim()) return false;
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
    "\n\nIMPORTANT: Do NOT call open_slide_canvas again to test, probe, or edit — the card is already live in the user's chat. Use read_canvas then patch_canvas for edits. Use update_canvas with this deckId only for full replacement.";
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
  deckId: deckIdSchema.min(1).max(64).optional().describe("Defaults to the most recently updated canvas."),
  slideIndex: z.int().nonnegative().optional().describe("Zero-based page or slide, default all"),
  query: z.string().optional().describe("Case-insensitive substring of layer id, name, content, link or group"),
  componentIds: z.array(z.string()).min(1).optional().describe("Exact IDs for full layer JSON instead of previews"),
  region: regionSchema.optional().describe("Match layers intersecting the supplied bounds"),
  types: z.array(z.string()).optional(),
  limit: z.int().min(1).max(300).optional().describe("Default 120; may return fewer to fit the response. Continue with nextOffset."),
  offset: z.int().nonnegative().optional(),
  detailOffset: z.int().nonnegative().optional().describe("Continue an oversized component JSON string at nextDetailOffset, keeping componentIds and offset unchanged"),
  includeHtml: z.boolean().optional().describe("Opt in to exported HTML (may be truncated); default false"),
  includeDeck: z.boolean().optional().describe("Full unbounded deck JSON for editor recovery only; default false"),
};
const readInput = z.object(readSchema);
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
  const pos = `@(${Math.round(c.x)},${Math.round(c.y)}) ${Math.round(c.width)}x${Math.round(c.height)}`;
  const text = c.text || c.placeholder || c.richHtml || c.html || "";
  const label = text ? JSON.stringify(preview(text, 48)) : "";
  const detail = c.type === "arrow"
    ? `arrow(${c.x1 ?? c.x},${c.y1 ?? c.y} -> ${c.x2 ?? c.x + c.width},${c.y2 ?? c.y}, style=${c.arrowStyle ?? "curved"}${label ? `, label=${label}` : ""})`
    : label;
  const a = componentAction(c);
  const style = [c.groupId && `groupId=${c.groupId}`, c.color && `color=${preview(c.color)}`,
    c.background && `bg=${preview(c.background)}`, c.fontSize && `font=${c.fontSize}/${c.fontWeight ?? "-"}`,
    a && `action=${a.kind}`, a?.kind === "link" && `href=${preview(a.href)}`,
    a?.kind === "scroll" && `to=#${preview(a.targetAnchor)}`, a?.kind === "slide" && `page=${a.slideIndex}`,
    a?.kind === "toggle" && (a.open ? "open" : "closed"), a?.kind === "tab" && `tab=${preview(a.tabId)}`,
    !a && /<a\s[^>]*href=/i.test(c.html ?? "") && "action=inline-link",
    c.controlMeta && `control=${c.controlMeta.controlKind}`, c.tabPanel && `panel=${preview(c.tabPanel.tabId)}`,
    c.disclosure && "disclosure", c.hidden && "hidden", c.anchorId && `anchor=${preview(c.anchorId)}`].filter(Boolean).join(" ");
  return `[${c.type}] id=${c.id} name=${JSON.stringify(preview(c.name, 26))} ${pos}${style ? " " + style : ""}: ${detail}`;
}

function readResult(deck: Deck, input: z.infer<typeof readInput>) {
  const { slideIndex, componentIds, offset = 0, limit = 120 } = input;
  if (slideIndex !== undefined && !deck.slides[slideIndex]) return errorResult(`Unknown slideIndex ${slideIndex}`);
  const metadata = {
    deckId: deck.id, title: preview(deck.title, 240), mode: deck.mode ?? "free", revision: deck.revision ?? 1,
    lastEditedBy: deck.source, source: deck.source, updatedAt: deck.updatedAt, canvasSize: `${deck.width}x${deck.height}`, pages: deck.slides.length,
  };
  const lines = Object.entries(metadata).map(([k, v]) => `${k}: ${v}`);
  lines.push(`nextAction: Pass deckId="${deck.id}" and expectedRevision=${metadata.revision} to patch_canvas. Use componentIds for precise properties.`);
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
    const start = total;
    for (const c of slide.components) {
      if (!matchesLayer(c, filter)) continue;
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
    const page = `slideIndex ${i}: ${preview(slide.name)} (${slide.width ?? deck.width}x${slide.height ?? deck.height}, bg=${preview(slide.background)}, ${slide.components.length} layers, ${total - start} matched)`;
    if (headerBudget >= bytes(page)) {
      pages.push(page);
      headerBudget -= bytes(page);
    } else if (headerBudget >= 0) {
      pages.push("More pages: use slideIndex for individual dimensions.");
      headerBudget = -1;
    }
  });
  const nextOffset = offset + returned < total ? offset + returned : undefined;
  const summary = `Matched ${total}, offset ${offset}, returned ${returned}${nextOffset !== undefined ? `; nextOffset: ${nextOffset}` : ""}. Layer lines start with slideIndex.`;
  lines.splice(Object.keys(metadata).length + 1, 0, summary, ...pages);
  const structuredContent: Record<string, unknown> = { ...metadata, total, offset, returned, nextOffset, detailChunk, nextDetailOffset };
  const result = { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent };
  if (componentIds && detailChunk === undefined && bytes(result) + bytes(details) < 38_000) structuredContent.components = details;
  if (input.includeHtml) {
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

function patchResult(deck: Deck, results: PatchSummary[]) {
  const summary = `deckId: ${deck.id}\nrevision: ${deck.revision}\nApplied ${results.length} operations.`;
  const response = (ops: unknown[], message: string) => ({
    content: [{ type: "text" as const, text: `${summary}\n${message}` }],
    structuredContent: { deckId: deck.id, revision: deck.revision, results: ops },
  });
  // Retain small ID lists (notably new IDs) even alongside a large bulk edit.
  // Measure each entry separately so a long batch never generates a huge duplicate string.
  let budget = 9_000;
  const compact = results.map(r => ({ op: r.op, createdCount: r.created?.length, updatedCount: r.updated?.length,
    deletedCount: r.deleted?.length, matches: r.matches }));
  budget -= bytes(compact);
  let truncated = false;
  const ops = results.map((r, i) => {
    const extra = bytes(r) - bytes(compact[i]);
    if (extra > budget) {
      truncated = true;
      return compact[i];
    }
    budget -= extra;
    return r;
  });
  const full = response(ops, JSON.stringify(ops));
  if (!truncated && bytes(full) < 9_800) return full;
  return response(ops, `${truncated ? "Large ID lists reduced to counts. " : ""}See structured results; use read_canvas to inspect affected layers.`);
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDeck(deckId: string) {
  return errorResult(
    `No deck with id "${deckId}" (never created, or expired after 7 days). Call open_slide_canvas to start a new one.`,
  );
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
    {
      instructions: [
        "Interactive HTML & Slide Canvas: a visual editor where users can click to edit text inline, drag, resize, group, and customize both unboxed pages (`mode: \"free\"`) and 16:9 presentation slide decks (`mode: \"slide\"`).",
        "RULE 1 — OPENING A FILE OR NEW CANVAS: Whenever the user asks to open, view, load, render, or create an HTML or PowerPoint file/document/page/deck in the canvas (and no canvas widget is open yet in this conversation), ALWAYS call `open_slide_canvas` FIRST. Never call `read_canvas`, `patch_canvas` or `update_canvas` before `open_slide_canvas` has opened a canvas.",
        "RULE 2 — FOLLOW-UP EDITS TO AN ALREADY-OPEN CANVAS: Once `open_slide_canvas` has opened a canvas and returned its `deckId`, the user's inline text and visual edits are saved automatically to that `deckId`. Before making follow-up changes to that open canvas, call `read_canvas` to get the user's latest edits, filter by query, region or componentIds for exact properties, then call `patch_canvas` with that `deckId` and expectedRevision for targeted text, style, table or layout edits. Insert sections with insert_html_block and shiftBelow:true. Reserve `update_canvas` for whole-document replacement or importing another file.",
        "RULE 3 — CHOOSING `mode`: You are free to pick `mode: \"free\"` (Page view: reports, dashboards, one-pagers, docs, tables, arbitrary web layouts) or `mode: \"slide\"` (Slide view: 16:9 presentations, pitch decks, multi-slide decks, full-screen presenter mode), or omit `mode` to auto-detect from the file/markup (`.pptx` and slide markup open in `\"slide\"` mode; general HTML pages open in `\"free\"` mode). You can also switch modes anytime via the `update_deck` operation in `patch_canvas`.",
        "If the user attached an .html or .pptx file, pass it in the `file` parameter of `open_slide_canvas` directly; never paste a file path into `html`.",
        "Only call `export_slides_html`, `export_slides_pptx`, or `export_slides_pdf` when the user asks for a file download or PDF export. PDF files cannot be imported as input (.html or .pptx only). Do not call `save_deck`; the canvas UI uses it internally.",
      ].join(" "),
    },
  );

  registerAppTool(
    server,
    "open_slide_canvas",
    {
      title: "Open HTML / slide canvas",
      description: [
        "CALL THIS FIRST whenever the user asks to open, load, view, render, or edit an HTML file, PowerPoint (.pptx), document, report, dashboard, or slide deck in the visual canvas editor.",
        "Choose `mode: \"free\"` (Page view) for reports, dashboards, one-pagers, and general HTML, or `mode: \"slide\"` (Slide view) for 16:9 presentations and pitch decks — or omit `mode` to auto-detect from the content.",
        "If the user attached an .html or .pptx file, pass it in `file`. Use `html` only for raw HTML markup. Once opened, use `read_canvas` + `patch_canvas` for follow-up changes to the same `deckId`.",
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
          const hasUpdates = Boolean(input.file || input.html?.trim() || input.title || requestedMode);
          if (hasUpdates) {
            const updated = await applyDeckUpdate(input.deckId, { ...input, mode: requestedMode });
            return deckResult(updated, "Updated the canvas in place.", baseUrl);
          }
          const existing = deckStore.get(input.deckId);
          if (!existing) return unknownDeck(input.deckId);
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
              ? `Opened the canvas with ${input.file.fileName}. The user edits it directly; use read_canvas and patch_canvas for follow-up changes.`
              : "Opened the canvas with the provided HTML. Use read_canvas and patch_canvas for follow-up changes.",
            baseUrl,
          );
        }
        const blank = deckStore.createBlank(input.title, requestedMode ?? "free");
        return deckResult(blank, "Opened a blank canvas.", baseUrl);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "read_canvas",
    {
      title: "Inspect an open canvas",
      description: "Read the latest user edits before patch_canvas. Compact paginated index by default; filter by query, region, slideIndex or types, then componentIds for complete properties. Use the returned revision as expectedRevision. Do not request includeDeck for model edits.",
      inputSchema: readSchema,
    },
    async (input) => {
      const deck = input.deckId ? deckStore.get(input.deckId) : deckStore.latest();
      if (!deck) return input.deckId ? unknownDeck(input.deckId) : errorResult("No active canvas. Call open_slide_canvas first.");
      return readResult(deck, input);
    },
  );

  server.registerTool(
    "patch_canvas",
    {
      title: "Edit an open canvas in place",
      description: [
        "After read_canvas, apply 1–100 ordered changes atomically, preserving other edits. Supply deckId and expectedRevision.",
        "Use update_element for individual edits, bulk_update for styling or nudges (where:{} matches all), find_replace for visible text, update_table for grouped native cells, shift_region to move sections.",
        "Set href for links (http, https, mailto, tel or #section), anchorId for destinations, interaction for copy, slide, toggle, tab or button actions, controlMeta for fields. null clears. duplicate_elements accepts set for the copies.",
        "insert_html_block takes a script-free fragment and optional <style>; use shiftBelow:true to make room. Server layout supports grids, flex and positioned cards, not browser-only effects. Use explicit sizes for precision.",
        "Indices are zero-based. Omitted slideIndex means all slides for update_element, bulk_update and find_replace; otherwise the first slide. Tables are grouped text cells: use groupId or a member id for update_table. box means container; richHtml maps to inline html.",
      ].join(" "),
      inputSchema: {
        deckId: deckIdSchema.min(1).max(64).optional().describe("Defaults to the latest canvas"),
        expectedRevision: z.int().nonnegative().optional(),
        ops: patchOpsSchema,
      },
    },
    async ({ deckId, expectedRevision, ops }) => {
      const current = deckId ? deckStore.get(deckId) : deckStore.latest();
      if (!current) return deckId ? unknownDeck(deckId) : errorResult("No active canvas. Call open_slide_canvas first.");
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        return errorResult(`Revision conflict: current revision ${current.revision}, expected ${expectedRevision}. Call read_canvas first and retry with the latest revision.`);
      }
      try {
        // No await between the revision check and the single save/notification.
        const { deck, results } = applyCanvasPatch(current, ops);
        return patchResult(deckStore.save(deck, "agent"), results);
      } catch (e) {
        return errorResult((e instanceof Error ? e.message : String(e)).slice(0, 1200));
      }
    },
  );

  server.registerTool(
    "update_canvas",
    {
      title: "Replace an open canvas",
      description: "Only for full-document replacement or importing another file into the same canvas. For targeted edits, use read_canvas then patch_canvas to preserve the user's changes.",
      inputSchema: {
        deckId: deckIdSchema.optional().describe("Deck id of the open canvas to update. Omit to update the most recently active canvas."),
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
      },
    },
    async (input) => {
      try {
        const requestedMode = input.mode ?? input.canvasMode;
        const target = input.deckId ? deckStore.get(input.deckId) : deckStore.latest();
        if (!target?.id) {
          return input.deckId
            ? unknownDeck(input.deckId)
            : errorResult("No active canvas found to update. Call open_slide_canvas first.");
        }
        const hasChanges = Boolean(input.file || input.html?.trim() || input.title || requestedMode);
        if (!hasChanges) {
          return errorResult("Provide at least one of `html`, `file`, `title`, or `mode` to update the canvas.");
        }
        const updated = await applyDeckUpdate(target.id, { ...input, mode: requestedMode });
        return deckResult(updated, "Updated the canvas in place (live synced to the open editor).", baseUrl);
      } catch (error) {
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
      title: "Export slides as HTML",
      description: [
        "Return the deck as presentable, self-contained HTML. Use only when the user asks for the HTML, the file, or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { deckId: deckIdSchema },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck(deckId);
      const html = deckToHtml(deck);
      const id = deckStore.snapshot(deck);
      return {
        content: [
          { type: "text" as const, text: html },
          {
            type: "resource_link" as const,
            uri: deckFileUri(deck.id!),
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

  // Per-deck download resource. MCP hosts turn resources/read contents into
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
      const deck = deckStore.get(String(deckId));
      if (!deck) throw new Error(`Unknown deck ${String(deckId)}`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/html", text: deckToHtml(deck) }],
      };
    },
  );

  server.registerTool(
    "export_slides_pptx",
    {
      title: "Export slides as PowerPoint",
      description: [
        "Return the deck as a .pptx with native, editable shapes (text boxes, pictures, rectangles) and the entrance animations as PowerPoint animations.",
        "Use only when the user asks for PowerPoint / pptx. The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { deckId: deckIdSchema },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck(deckId);
      const id = deckStore.snapshot(deck);
      return {
        content: [
          { type: "text" as const, text: `${deckSummary(deck)}. Read the linked resource to attach the PowerPoint file.` },
          {
            type: "resource_link" as const,
            uri: deckFileUri(deck.id!, "pptx"),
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
      const deck = deckStore.get(String(deckId));
      if (!deck) throw new Error(`Unknown deck ${String(deckId)}`);
      const bytes = await deckToPptx(deck);
      return {
        contents: [{ uri: uri.href, mimeType: PPTX_MIME, blob: Buffer.from(bytes).toString("base64") }],
      };
    },
  );

  server.registerTool(
    "export_slides_pdf",
    {
      title: "Export slides or HTML as PDF",
      description: [
        "Render an open canvas deck (by `deckId`) or raw HTML / attached `.html` (directly, without creating a canvas deck) as a print-ready PDF using headless Chromium.",
        "Preserves declared page sizes (e.g. A4 portrait/landscape or 16:9 slides), backgrounds, and embedded fonts. Read the returned resource link to attach the .pdf file.",
      ].join(" "),
      inputSchema: {
        deckId: deckIdSchema.optional().describe("Deck id to export as PDF. Omit when exporting direct `html`/`file`, or to export the most recently active canvas."),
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

        const deck = input.deckId ? deckStore.get(input.deckId) : deckStore.latest();
        if (!deck) {
          return input.deckId
            ? unknownDeck(input.deckId)
            : errorResult("No active canvas found. Pass `deckId`, `html`, or `file`, or call open_slide_canvas first.");
        }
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
              uri: deckFileUri(deck.id!, "pdf"),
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
      const deck = deckStore.get(id) ?? deckStore.readSnapshot(id);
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
      throw new Error(`Unknown deck ${id}`);
    },
  );

  // Called by the canvas UI after edits. Hidden from the model.
  registerAppTool(
    server,
    "save_deck",
    {
      title: "Save deck (internal)",
      description: "Internal: the canvas UI persists its edits with this. Do not call it yourself.",
      inputSchema: { deck: deckSchema },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ deck }) => deckResult(deckStore.save(deck as Deck, "user"), "Saved.", baseUrl),
  );

  return server;
}
