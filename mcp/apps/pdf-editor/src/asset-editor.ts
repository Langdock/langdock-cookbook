import { preserveGroupPositions, expandGroups, freshGroups, setGroup, translation } from "./grouping.ts";
import type { Font, Schema, Template } from "@pdfme/common";
import { barcodes, checkbox, date, ellipse, image, line, radioGroup, rectangle, svg, table, text, time } from "@pdfme/schemas";
import { Designer } from "@pdfme/ui";
import { canonical, describeAssetChanges } from "./asset-context.ts";
import {
  groupingActions,
  closeContextMenu,
  isTextInputTarget,
  modKeyLabel,
  showContextMenu,
  type ContextMenuItem,
} from "./context-menu.ts";
import type {
  AssetDoc,
  AssetPage,
  BarcodeBlock,
  BarcodeType,
  Block,
  BlockAlignment,
  DistributeAxis,
} from "./asset/types.ts";
import { validateBarcodeContent } from "./asset/validate.ts";
import { openBarcodeModal, type BarcodeDialogFormat } from "./doc-dialogs.ts";
import type { ModelContextPayload, ModelContextSelection } from "./model-context.ts";
import { toPngDataUrl } from "./pdf-render.ts";
import {
  MAX_CONFLICT_RETRIES,
  mergeAssetPagesThreeWay,
  rebaseAssetHistory,
  runWithConflictRetry,
  SYNC_COPY,
} from "./sync-merge.ts";

/** What the editor needs from the page around it (MCP host or standalone). */
export interface AssetEditorHost {
  /** Absolute URL of our server ("" when unknown). */
  serverBase: string;
  /** Per-window identifier used to avoid self-echoes during live sync. */
  clientId?: string;
  /** Rich, bounded context update for the model (`ui/update-model-context`). */
  shareChanges(payload: ModelContextPayload): void;
  /** Open a URL the way the surface allows (link click standalone, host otherwise). */
  openUrl(url: string): Promise<boolean>;
  /** App-only fallback hydration when the direct server URL is unavailable. */
  switchToTouchup?(sourceId: string, target: string): Promise<void>;
  loadAsset?(docId: string, includeBackground?: boolean): Promise<{ doc: AssetDoc; background?: Uint8Array<ArrayBuffer> } | null>;
}

interface FontInfo {
  key: string;
  url: string;
  fallback: boolean;
}

const SAVE_DELAY_MS = 800;
const RETRY_DELAY_MS = 3000;
const POLL_CONNECTED_MS = 5000;
const POLL_DISCONNECTED_MS = 1500;
const GONE_MESSAGE = SYNC_COPY.documentGone;
const MAX_SVG_BYTES = 5 * 1024 * 1024;
const SVG_START_RE = /^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>|\/)/i;
const SVG_SCRIPT_RE = /<script\b/i;
const BARCODE_TYPES = new Set<BarcodeType>(["qrcode", "code128", "ean13", "code39", "upca", "pdf417"]);
const BARCODE_1D_TYPES = new Set<BarcodeType>(["code128", "ean13", "code39", "upca"]);

function isBarcodeType(type: Block["type"]): type is BarcodeType {
  return BARCODE_TYPES.has(type as BarcodeType);
}

function is1dBarcodeType(type: BarcodeType): boolean {
  return BARCODE_1D_TYPES.has(type);
}

// Never echo a server or library error into the editor.
function saveProblem(status: number) {
  return status === 413 ? "This file is too large to save. Try using smaller pictures." : SYNC_COPY.couldNotSave;
}
const HISTORY_LIMIT = 50;
/** Right-hand property panel starts open from this width up; below it the page needs the room. */
const SIDEBAR_MIN_WIDTH = 900;

function rightSidebarWidthFor(width: number): number {
  if (width >= SIDEBAR_MIN_WIDTH) return 360;
  if (width >= 560) return 250;
  return Math.max(196, Math.min(230, Math.round(width * 0.56)));
}
const NEW_TEXT = { fontSize: 11, fontColor: "#000000", lineHeight: 1.2, width: 80, height: 12 };
const NEW_IMAGE_WIDTH_MM = 60;
/** pdfme's wording is about form fields; ours is about blocks of a document. */
const LABELS = {
  fieldsList: "Blocks",
  editField: "Block settings",
  "schemas.text.fontName": "Font",
  "schemas.text.size": "Size (pt)",
  "schemas.text.spacing": "Letter spacing",
};
/** Longest side of an added image after re-encoding; keeps the saved document small. */
const MAX_IMAGE_SIDE = 2400;

/** Loaded once per page: the font files do not change while the widget is open. */
let fontsLoaded: Promise<{ fonts: Font; fallbackKey: string }> | undefined;

function loadFonts(base: string) {
  fontsLoaded ??= (async () => {
    const response = await fetch(`${base}/api/fonts`);
    if (!response.ok) throw new Error(SYNC_COPY.couldNotLoadFonts);
    const { fonts: list } = (await response.json()) as { fonts: FontInfo[] };
    const fonts: Font = {};
    await Promise.all(
      list.map(async (font) => {
        const file = await fetch(new URL(font.url, `${base}/`));
        if (!file.ok) throw new Error(SYNC_COPY.couldNotLoadFonts);
        fonts[font.key] = { data: new Uint8Array(await file.arrayBuffer()), ...(font.fallback ? { fallback: true } : {}) };
      }),
    );
    const fallbackKey = list.find((font) => font.fallback)?.key ?? list[0]?.key;
    if (!fallbackKey) throw new Error(SYNC_COPY.couldNotLoadFonts);
    fonts[fallbackKey]!.fallback = true;
    return { fonts, fallbackKey };
  })().catch((error) => {
    fontsLoaded = undefined;
    throw error;
  });
  return fontsLoaded;
}

/** pdfme theme tokens from the app's own CSS variables, so the Designer follows light/dark. */
function themeTokens() {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  return { token: { colorPrimary: read("--accent"), colorBgBase: read("--bg"), colorTextBase: read("--text") } };
}

function imageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error("Could not read the image"));
    img.src = dataUrl;
  });
}

function validateBrowserLinkUrl(raw: string): { ok: true; link: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, link: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: `Link "${trimmed}" must be a valid http:, https:, or mailto: URL.` };
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname) {
      return { ok: false, message: `Link "${trimmed}" must include a hostname.` };
    }
    return { ok: true, link: trimmed };
  }
  if (parsed.protocol === "mailto:") {
    if (!parsed.pathname.trim()) {
      return { ok: false, message: `mailto link "${trimmed}" must include a recipient address.` };
    }
    return { ok: true, link: trimmed };
  }
  return {
    ok: false,
    message: `Link protocol "${parsed.protocol}" is not allowed (use http:, https:, or mailto:).`,
  };
}

const SVG_DISALLOWED_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "animate",
  "set",
]);

function hasDangerousSvgUrl(rawValue: string): boolean {
  const normalized = rawValue.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html") ||
    normalized.startsWith("http:") ||
    normalized.startsWith("https:") ||
    normalized.startsWith("file:") ||
    normalized.startsWith("//")
  );
}

function hasDangerousCssUrl(cssText: string): boolean {
  for (const match of cssText.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi)) {
    const target = (match[2] ?? "").trim();
    if (!target) continue;
    if (!target.startsWith("#") || hasDangerousSvgUrl(target)) {
      return true;
    }
  }
  return /@import\b/i.test(cssText);
}

export function validateBrowserSvg(
  raw: string,
): { ok: true; content: string; width: number; height: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: "SVG content must not be empty." };
  }
  if (new TextEncoder().encode(trimmed).byteLength > MAX_SVG_BYTES) {
    return { ok: false, message: "SVG content exceeds maximum size of 5 MB." };
  }
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(trimmed)) {
    return { ok: false, message: "SVG content must not contain DOCTYPE or ENTITY declarations." };
  }
  if (!SVG_START_RE.test(trimmed)) {
    return { ok: false, message: "SVG content must start with an <svg> root element." };
  }
  if (!trimmed.toLowerCase().includes("</svg>") && !/<svg\b[^>]*\/>/i.test(trimmed)) {
    return { ok: false, message: "SVG content must include a closing </svg> tag." };
  }
  if (SVG_SCRIPT_RE.test(trimmed)) {
    return { ok: false, message: "SVG content must not contain <script> tags." };
  }
  const doc = new DOMParser().parseFromString(trimmed, "image/svg+xml");
  if (doc.querySelector("parsererror")) {
    return { ok: false, message: "Invalid SVG XML markup." };
  }
  const rootEl = doc.documentElement;
  if (!rootEl || rootEl.localName.toLowerCase() !== "svg") {
    return { ok: false, message: "SVG content must have an <svg> root element." };
  }
  const elements = [rootEl, ...Array.from(rootEl.querySelectorAll("*"))];
  for (const el of elements) {
    const tagName = (el.localName || el.tagName).toLowerCase();
    if (SVG_DISALLOWED_TAGS.has(tagName)) {
      return { ok: false, message: `SVG content must not contain <${tagName}> elements.` };
    }
    if (tagName === "style" && hasDangerousCssUrl(el.textContent ?? "")) {
      return { ok: false, message: "SVG <style> must not reference external or dangerous URLs." };
    }
    for (const attr of Array.from(el.attributes)) {
      const attrName = attr.name.toLowerCase();
      if (attrName.startsWith("on")) {
        return { ok: false, message: `SVG content must not contain event handler attribute "${attr.name}".` };
      }
      if ((attrName === "href" || attrName === "xlink:href" || attrName === "src") && hasDangerousSvgUrl(attr.value)) {
        return { ok: false, message: "SVG content must not contain dangerous or external URLs." };
      }
      if (attrName === "style" && hasDangerousCssUrl(attr.value)) {
        return { ok: false, message: "SVG style attribute must not contain external or dangerous URLs." };
      }
    }
  }
  const width = 40;
  let height = 40;
  const viewBox = rootEl.getAttribute("viewBox");
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2]! > 0 && parts[3]! > 0) {
      height = Math.max(10, Math.min(120, roundMm((width * parts[3]!) / parts[2]!)));
    }
  }
  return { ok: true, content: trimmed, width, height };
}

function blockKindLabel(type: Block["type"]): string {
  switch (type) {
    case "text":
      return "Text";
    case "image":
      return "Image";
    case "table":
      return "Table";
    case "svg":
      return "SVG";
    case "rectangle":
      return "Rectangle";
    case "ellipse":
      return "Ellipse";
    case "line":
      return "Line";
    case "checkbox":
      return "Checkbox";
    case "radioGroup":
      return "Radio button";
    case "date":
      return "Date";
    case "time":
      return "Time";
    case "qrcode":
      return "QR code";
    case "code128":
      return "Code 128";
    case "ean13":
      return "EAN-13";
    case "code39":
      return "Code 39";
    case "upca":
      return "UPC-A";
    case "pdf417":
      return "PDF417";
  }
}

/**
 * Design mode: pdfme's Designer on the blocks of an asset document. The
 * server owns the document (version + blocks); this class keeps the Designer
 * and the server in step in both directions without save loops:
 * - user edits are saved (debounced) with the version they were based on;
 * - newer versions made by the model are polled and pushed into the Designer
 *   in place, so zoom, page and the DOM survive;
 * - a change coming from the server never triggers a save, and a save
 *   response never triggers a reload.
 */
export class AssetEditor {
  private designer: Designer | undefined;
  private docId: string | undefined;
  private version = 0;
  private background = new Uint8Array();
  private fallbackKey = "";
  private fontKeys = new Set<string>();
  private readonly clientId: string;
  /** Pages as the designer holds them now. */
  private local: AssetPage[] = [];
  /** Last confirmed server pages, used as the base for 3-way merges and Undo rebasing. */
  private serverPages: AssetPage[] = [];
  /** Canonical JSON of the pages the server has (what we loaded or last sent). */
  private serverJson = "";
  /** The document as the assistant last left it, for the model-context diff. */
  private baseline: AssetPage[] = [];
  /** Block names the server has, so a rename never touches them. */
  private savedNames = new Set<string>();
  /** Block links keyed by block name, preserved across pdfme template round-trips. */
  private linkByBlockName = new Map<string, string>();
  private history: string[] = [];
  private cursor = -1;
  /** True while we push a template into the Designer ourselves (it echoes into onChangeTemplate). */
  private applying = false;
  private timer: number | undefined;
  private poll: number | undefined;
  private eventSource: EventSource | undefined;
  private sseConnected = false;
  private sseDisconnected = false;
  private queue: Promise<void> = Promise.resolve();
  private checking = false;
  private syncError: string | null = null;
  private lastContext = "";
  /**
   * Set when the server refused a save for good (gone, invalid, too large): autosave stops
   * instead of retrying. `json` is the rejected state; a later edit that differs from it is
   * tried again. null means nothing the user does can help (asset gone).
   */
  private blocked: { message: string; json: string | null } | undefined;
  private opening: Promise<void> = Promise.resolve();
  private readonly stage: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly sizeObserver: ResizeObserver;
  private zoomObserver: MutationObserver | undefined;
  private barcodeSidebarCard: HTMLElement | undefined;
  private barcodeSidebarTextarea: HTMLTextAreaElement | undefined;
  private barcodeSidebarError: HTMLElement | undefined;
  private barcodeSidebarApplyBtn: HTMLButtonElement | undefined;
  private barcodeSidebarSyncRaf: number | undefined;
  private barcodeSidebarTarget: { pageIndex: number; name: string; type: BarcodeType; content: string } | undefined;
  private sidebarOpen = false;
  private rightSidebarWidth = 360;
  private lastStageWidth = 0;
  private clipboard: Block | null = null;
  private pendingImagePosition: { x: number; y: number; pageIndex: number } | undefined;
  private pendingSvgPosition: { x: number; y: number; pageIndex: number } | undefined;
  private editingLinkTarget: { pageIndex: number; name: string } | undefined;
  private selectToken = 0;
  private currentPage = 0;
  private pageMutating = false;
  private snapToGrid = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly host: AssetEditorHost,
  ) {
    this.clientId = host.clientId ?? crypto.randomUUID();
    this.stage = this.el("design-stage");
    this.statusEl = this.el("design-status");
    this.el("design-add-text").addEventListener("click", () => this.addText());
    this.el("design-add-image").addEventListener("click", () => {
      this.pendingImagePosition = undefined;
      this.el<HTMLInputElement>("design-image-file").click();
    });
    this.optEl("design-add-rect")?.addEventListener("click", () => this.addRectangle());
    this.optEl("design-add-ellipse")?.addEventListener("click", () => this.addEllipse());
    this.optEl("design-add-line")?.addEventListener("click", () => this.addLine());
    this.optEl("design-add-barcode")?.addEventListener("click", () => void this.addBarcodeWithModal("qrcode"));
    this.optEl("design-page-prev")?.addEventListener("click", () => this.goToPage(-1));
    this.optEl("design-page-next")?.addEventListener("click", () => this.goToPage(1));
    this.optEl("design-page-add")?.addEventListener("click", () => void this.mutatePage("add"));
    this.optEl("design-page-dup")?.addEventListener("click", () => void this.mutatePage("duplicate"));
    this.optEl("design-page-del")?.addEventListener("click", () => void this.mutatePage("delete"));
    this.optEl("design-page-up")?.addEventListener("click", () => void this.movePage(-1));
    this.optEl("design-page-down")?.addEventListener("click", () => void this.movePage(1));
    this.optEl("design-snap-grid")?.addEventListener("click", () => this.toggleSnapToGrid());

    this.setupInsertMenu();
    this.setupZoomControls();
    this.setupSvgModal();
    this.setupLinkModal();

    this.syncPageControls();
    this.syncSnapButton();
    this.syncZoomControls();

    // Keep the secondary button from replacing a marquee selection. Shift
    // toggles a whole group, including when its selection frame is on top.
    this.stage.addEventListener(
      "mousedown",
      (event) => {
        if (!this.designer || (event.button !== 2 && !(event.button === 0 && event.shiftKey))) return;
        const hit = this.resolveCanvasHit(event);
        if (!hit?.block) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.button === 2) return;
        const pageIndex = hit.pageIndex;
        const selected = new Set(
          this.selectedBlocks()
            .filter((s) => s.pageIndex === pageIndex)
            .map((s) => s.block.name),
        );
        const removing = selected.has(hit.block.name);
        for (const b of this.local[pageIndex].blocks) {
          if (b.name !== hit.block.name && !(hit.block.groupId && b.groupId === hit.block.groupId)) continue;
          if (removing) selected.delete(b.name);
          else selected.add(b.name);
        }
        this.designer.selectSchemas([...selected], { pageIndex, scroll: false });
      },
      true,
    );
    this.stage.addEventListener("contextmenu", (event) => this.onContextMenu(event));
    this.stage.addEventListener("dblclick", (event) => this.onStageDoubleClick(event), true);
    this.el<HTMLInputElement>("design-image-file").addEventListener("change", (event) => {
      const input = event.target as HTMLInputElement;
      const file = input.files?.[0];
      input.value = "";
      if (file) void this.addImage(file).catch(() => this.setStatus("Could not add the image"));
    });
    this.el("design-undo").addEventListener("click", () => this.step(-1));
    this.el("design-redo").addEventListener("click", () => this.step(1));
    this.el("design-download").addEventListener("click", () => void this.download(false));
    this.el("design-download-clean").addEventListener("click", () => void this.download(true));
    // Capture phase on window: pdfme binds its own Ctrl+Z on `document`, and
    // its history knows nothing about the assistant's edits (one undo would
    // throw them away with the user's). Ours covers both.
    window.addEventListener("keydown", (event) => this.onKey(event), true);
    window.addEventListener("paste", (event) => this.onPaste(event));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void this.checkVersion();
    });
    this.sizeObserver = new ResizeObserver(() => this.syncSidebar());
    this.sizeObserver.observe(this.stage);
    new MutationObserver(() => this.designer?.updateOptions({ theme: themeTokens() })).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  get currentDocId(): string | undefined {
    return this.docId;
  }

  /** Open an asset. The same id again only checks for a newer version. */
  open(docId: string): Promise<void> {
    if (this.docId === docId && this.designer) {
      void this.checkVersion();
      return Promise.resolve();
    }
    const run = this.opening.catch(() => undefined).then(() => this.mount(docId));
    this.opening = run;
    return run;
  }

  /** Leave design mode: save what is pending, stop polling, release the Designer. */
  async close(): Promise<void> {
    await this.opening.catch(() => undefined);
    await this.release();
  }

  private async release() {
    if (!this.designer) return;
    await this.flush().catch(() => undefined);
    this.teardown();
  }

  private teardown() {
    closeContextMenu();
    this.closeInsertMenu();
    this.closeSvgModal();
    this.closeLinkModal();
    if (this.barcodeSidebarSyncRaf !== undefined) {
      window.cancelAnimationFrame(this.barcodeSidebarSyncRaf);
      this.barcodeSidebarSyncRaf = undefined;
    }
    this.removeBarcodeSidebarCard();
    this.zoomObserver?.disconnect();
    this.zoomObserver = undefined;
    this.fontKeys.clear();
    this.linkByBlockName.clear();
    this.pendingImagePosition = undefined;
    this.pendingSvgPosition = undefined;
    this.editingLinkTarget = undefined;
    this.selectToken++;
    this.currentPage = 0;
    this.pageMutating = false;
    this.disconnectSse();
    window.clearInterval(this.poll);
    window.clearTimeout(this.timer);
    this.poll = this.timer = undefined;
    this.syncError = null;
    this.designer?.destroy();
    this.designer = undefined;
    this.docId = undefined;
    this.syncPageControls();
    this.syncZoomControls();
  }

  private el<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = this.root.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing #${id}`);
    return node;
  }

  private optEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
    return this.root.querySelector<T>(`#${id}`) ?? (document.getElementById(id) as T | null);
  }

  private setStatus(textValue: string) {
    this.statusEl.textContent = textValue;
  }

  private url(path: string): string {
    return `${this.host.serverBase}/api/assets/${encodeURIComponent(this.docId!)}${path}`;
  }

  private async hydrateAsset(docId: string, includeBackground: boolean): Promise<{ doc: AssetDoc; background?: Uint8Array<ArrayBuffer> } | null> {
    if (this.host.serverBase) {
      try {
        const docResponse = await fetch(`${this.host.serverBase}/api/assets/${encodeURIComponent(docId)}`, { cache: "no-store" });
        if (docResponse.status === 404) throw new Error(GONE_MESSAGE);
        if (docResponse.ok) {
          const { doc } = (await docResponse.json()) as { doc: AssetDoc };
          let background: Uint8Array<ArrayBuffer> | undefined;
          if (includeBackground) {
            const bgResponse = await fetch(`${this.host.serverBase}/api/assets/${encodeURIComponent(docId)}/background.pdf?v=${doc.version}`, { cache: "no-store" });
            if (bgResponse.ok) {
              background = new Uint8Array(await bgResponse.arrayBuffer());
            }
          }
          if (!includeBackground || background) return { doc, background };
        }
      } catch (error) {
        if (error instanceof Error && error.message === GONE_MESSAGE) throw error;
        // Fall through to app-only hydration.
      }
    }
    if (this.host.loadAsset) {
      return await this.host.loadAsset(docId, includeBackground);
    }
    return null;
  }

  private async mount(docId: string): Promise<void> {
    await this.release();
    if (!this.host.serverBase && !this.host.loadAsset) {
      this.setStatus(SYNC_COPY.couldNotOpen);
      return;
    }
    this.setStatus("Loading…");
    this.docId = docId;
    try {
      const [hydrated, fonts] = await Promise.all([
        this.hydrateAsset(docId, true),
        this.host.serverBase ? loadFonts(this.host.serverBase).catch(() => ({ fonts: {} as Font, fallbackKey: "" })) : Promise.resolve({ fonts: {} as Font, fallbackKey: "" }),
      ]);
      if (!hydrated?.doc || !hydrated.background) throw new Error(SYNC_COPY.couldNotOpen);
      const { doc } = hydrated;
      this.background = hydrated.background;
      this.fallbackKey = fonts.fallbackKey;
      this.fontKeys = new Set(Object.keys(fonts.fonts));
      this.el("design-title").textContent = doc.title;
      this.history = [];
      this.cursor = -1;
      this.currentPage = 0;
      this.pageMutating = false;
      this.syncError = null;
      this.adopt(doc);
      this.stage.replaceChildren();
      const stageWidth = this.stage.clientWidth;
      this.lastStageWidth = stageWidth;
      this.sidebarOpen = stageWidth >= SIDEBAR_MIN_WIDTH;
      this.rightSidebarWidth = rightSidebarWidthFor(stageWidth);
      this.designer = new Designer({
        domContainer: this.stage,
        template: this.template(doc.pages),
        plugins: {
          Text: text,
          Image: image,
          Table: table,
          SVG: svg,
          Rectangle: rectangle,
          Ellipse: ellipse,
          Line: line,
          Checkbox: checkbox,
          RadioGroup: radioGroup,
          Date: date,
          Time: time,
          QRCode: barcodes.qrcode,
          Code128: barcodes.code128,
          EAN13: barcodes.ean13,
          Code39: barcodes.code39,
          UPCA: barcodes.upca,
          PDF417: barcodes.pdf417,
        },
        options: {
          font: fonts.fonts,
          lang: "en",
          labels: LABELS,
          theme: themeTokens(),
          sidebarOpen: this.sidebarOpen,
          leftSidebarWidth: 1,
          rightSidebarWidth: this.rightSidebarWidth,
        },
      });
      this.designer.onChangeTemplate((template) => this.onDesignerChange(template));
      this.designer.onPageChange(({ currentPage }) => {
        this.currentPage = currentPage;
        this.syncPageControls();
        this.shareChanges();
      });
      this.designer.onChangeSelection(({ schemas, pageIndex }) => {
        const page = this.local[pageIndex];
        if (page && schemas.length && !this.applying) {
          const names = new Set(schemas.map((s) => s.name));
          const members = expandGroups(
            page.blocks,
            page.blocks.filter((b) => names.has(b.name)),
          );
          if (members.length > names.size) {
            this.designer?.selectSchemas(
              members.map((b) => b.name),
              { pageIndex, scroll: false },
            );
          }
        }
        this.scheduleBarcodeSidebarSync();
        this.shareChanges();
      });
      this.zoomObserver?.disconnect();
      this.zoomObserver = new MutationObserver((records) => {
        if (this.barcodeSidebarCard && records.every((r) => this.barcodeSidebarCard!.contains(r.target))) {
          return;
        }
        this.syncZoomControls();
        this.scheduleBarcodeSidebarSync();
      });
      this.zoomObserver.observe(this.stage, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["disabled"],
      });
      this.syncPageControls();
      this.syncZoomControls();
      this.connectSse(docId);
      this.setStatus(doc.sourceDocId ? "Switched to editable layout view" : SYNC_COPY.saved);
      this.shareChanges();
    } catch (error) {
      this.fontKeys.clear();
      this.linkByBlockName.clear();
      this.docId = undefined;
      const gone = error instanceof Error && error.message === GONE_MESSAGE;
      this.setStatus(gone ? GONE_MESSAGE : SYNC_COPY.couldNotOpen);
      throw error;
    }
  }

  private isKnownFont(name: unknown): name is string {
    return typeof name === "string" && name.length > 0 && (this.fontKeys.size === 0 || this.fontKeys.has(name));
  }

  private sanitizeBlockFonts(block: Record<string, unknown>) {
    if (!this.fallbackKey) return;
    if (block.type === "text" || block.type === "date" || block.type === "time") {
      if (!this.isKnownFont(block.fontName)) {
        block.fontName = this.fallbackKey;
      }
    } else if (block.type === "table") {
      if (block.headStyles && typeof block.headStyles === "object" && !Array.isArray(block.headStyles)) {
        const headStyles = { ...(block.headStyles as Record<string, unknown>) };
        if (!this.isKnownFont(headStyles.fontName)) {
          headStyles.fontName = this.fallbackKey;
        }
        block.headStyles = headStyles;
      }
      if (block.bodyStyles && typeof block.bodyStyles === "object" && !Array.isArray(block.bodyStyles)) {
        const bodyStyles = { ...(block.bodyStyles as Record<string, unknown>) };
        if (!this.isKnownFont(bodyStyles.fontName)) {
          bodyStyles.fontName = this.fallbackKey;
        }
        block.bodyStyles = bodyStyles;
      }
    }
  }

  private syncLinksFromPages(pages: AssetPage[]) {
    this.linkByBlockName.clear();
    for (const page of pages) {
      for (const block of page.blocks) {
        if (typeof block.link === "string" && block.link.trim()) {
          this.linkByBlockName.set(block.name, block.link.trim());
        }
      }
    }
  }

  private blockToSchema(block: Block): Schema {
    const schema: Record<string, unknown> = {
      ...block,
      position: { x: block.position.x, y: block.position.y },
    };
    delete schema.link;
    this.sanitizeBlockFonts(schema);
    return schema as unknown as Schema;
  }

  private schemaToBlock(raw: Schema): Block {
    const block: Record<string, unknown> = {
      ...raw,
      position: { x: raw.position.x, y: raw.position.y },
    };
    delete block.id;
    if (block.type === "rectangle" || block.type === "ellipse" || block.type === "line") {
      delete block.content;
    }
    this.sanitizeBlockFonts(block);
    const rawLink = (raw as Record<string, unknown>).link;
    if (typeof rawLink === "string" && rawLink.trim()) {
      block.link = rawLink.trim();
    } else if (typeof block.name === "string") {
      const savedLink = this.linkByBlockName.get(block.name);
      if (savedLink) block.link = savedLink;
      else delete block.link;
    } else {
      delete block.link;
    }
    return block as Block;
  }

  private template(pages: AssetPage[]): Template {
    return { basePdf: this.background, schemas: pages.map((page) => page.blocks.map((block) => this.blockToSchema(block))) } as Template;
  }

  private pagesOf(template: Template): AssetPage[] {
    // Page sizes come from the background PDF, which the Designer cannot change.
    return this.local.map((page, index) => ({
      width: page.width,
      height: page.height,
      blocks: (template.schemas[index] ?? []).map((schema) => this.schemaToBlock(schema)),
    }));
  }

  /** Take a server document as the new truth: version, baseline, history. Does not touch the Designer. */
  private adopt(doc: AssetDoc) {
    this.blocked = undefined;
    this.syncError = null;
    this.version = doc.version;
    this.local = structuredClone(doc.pages);
    this.serverPages = structuredClone(doc.pages);
    this.syncLinksFromPages(this.local);
    this.serverJson = canonical(doc.pages);
    this.baseline = structuredClone(doc.pages);
    this.savedNames = namesOf(doc.pages);
    this.lastContext = "";
    this.record();
  }

  /** Push pages into the Designer without it counting as a user edit. */
  private show(pages: AssetPage[], page?: number) {
    if (!this.designer) return;
    this.applying = true;
    try {
      this.designer.updateTemplate(this.template(pages), page !== undefined ? { page } : undefined);
    } finally {
      this.applying = false;
    }
  }

  /**
   * updateTemplate() runs an async React update inside pdfme before mounting the new
   * block elements. Poll across animation frames until the block is selected.
   */
  private selectAfterUpdate(targets: string | Array<{ name: string; pageIndex: number }>, pageIndex?: number) {
    const list = typeof targets === "string" ? [{ name: targets, pageIndex: pageIndex! }] : targets;
    if (list.length === 0) return;
    const targetPage = pageIndex ?? list[0]!.pageIndex;
    const token = ++this.selectToken;
    let remaining = 30;
    const step = () => {
      if (!this.designer || this.selectToken !== token || remaining-- <= 0) return;
      const selected = this.designer.getSelectedSchemas();
      if (
        selected.length === list.length &&
        list.every((item) => selected.some((s) => s.name === item.name && s.pageIndex === item.pageIndex))
      ) {
        this.scheduleBarcodeSidebarSync();
        return;
      }
      if (list.length === 1) {
        this.designer.selectSchemas(list[0]!.name, { pageIndex: list[0]!.pageIndex, scroll: false });
      } else {
        this.designer.selectSchemas(
          list.map((item) => ({ name: item.name, pageIndex: item.pageIndex })),
          { pageIndex: targetPage, scroll: false },
        );
      }
      window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  }

  // ---- history (undo / redo) ----

  private record() {
    const json = JSON.stringify(this.local);
    if (this.history[this.cursor] === json) return;
    this.history.length = this.cursor + 1;
    this.history.push(json);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.cursor = this.history.length - 1;
    this.syncHistoryButtons();
  }

  private syncHistoryButtons() {
    this.el<HTMLButtonElement>("design-undo").disabled = this.cursor <= 0;
    this.el<HTMLButtonElement>("design-redo").disabled = this.cursor >= this.history.length - 1;
  }

  private step(direction: -1 | 1) {
    const next = this.cursor + direction;
    if (!this.designer || next < 0 || next >= this.history.length) return;
    this.cursor = next;
    this.local = JSON.parse(this.history[next]!) as AssetPage[];
    this.syncLinksFromPages(this.local);
    this.show(this.local);
    this.syncHistoryButtons();
    this.changed();
  }

  private onKey(event: KeyboardEvent) {
    if (!this.designer || this.root.hidden) return;
    if (event.key === "Escape") {
      const svgModal = this.optEl("design-svg-modal");
      if (svgModal && !svgModal.hidden) {
        event.preventDefault();
        event.stopPropagation();
        this.closeSvgModal();
        return;
      }
      const linkModal = this.optEl("design-link-modal");
      if (linkModal && !linkModal.hidden) {
        event.preventDefault();
        event.stopPropagation();
        this.closeLinkModal();
        return;
      }
      const insertMenu = this.optEl("design-insert-menu");
      if (insertMenu && !insertMenu.hidden) {
        event.preventDefault();
        event.stopPropagation();
        this.closeInsertMenu(true);
        return;
      }
    }
    if (this.isModalOpen()) return;
    if (isTextInputTarget(event.target) || isTextInputTarget(document.activeElement)) return;
    if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "Delete" || event.key === "Backspace")) {
      const selected = this.selectedBlocks();
      if (selected.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (selected.length > 1) {
        this.deleteSelectedBlocks();
      } else {
        this.deleteBlock(selected[0]!.pageIndex, selected[0]!.block.name);
      }
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (!event.altKey && event.key.toLowerCase() === "g") {
      event.preventDefault();
      event.stopPropagation();
      this.changeGroup(event.shiftKey);
      return;
    }
    if (event.code === "BracketLeft" || event.code === "BracketRight") {
      const sel = this.selectedBlock();
      if (!sel) return;
      event.preventDefault();
      event.stopPropagation();
      const dir = event.shiftKey
        ? (event.code === "BracketLeft" ? "back" : "front")
        : (event.code === "BracketLeft" ? "backward" : "forward");
      this.moveBlockLayer(sel.pageIndex, sel.block.name, dir);
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "z" || key === "y") {
      event.preventDefault();
      event.stopPropagation();
      this.step(key === "y" || event.shiftKey ? 1 : -1);
      return;
    }
    if (key === "c") {
      const sel = this.selectedBlock();
      if (!sel) return;
      event.preventDefault();
      event.stopPropagation();
      this.copyBlock(sel.pageIndex, sel.block.name);
      return;
    }
    if (key === "d") {
      const selected = this.selectedBlocks();
      if (selected.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (selected.length > 1) {
        this.duplicateSelectedBlocks();
      } else {
        this.duplicateBlock(selected[0]!.pageIndex, selected[0]!.block.name);
      }
      return;
    }
    if (key === "v") {
      if (!this.clipboard) return;
      event.preventDefault();
      event.stopPropagation();
      this.pasteBlock();
    }
  }

  private onPaste(event: ClipboardEvent) {
    if (!this.designer || this.root.hidden || this.isModalOpen()) return;
    if (isTextInputTarget(event.target) || isTextInputTarget(document.activeElement)) return;
    const items = Array.from(event.clipboardData?.items ?? []);
    let file: File | null = null;
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        file = item.getAsFile();
        if (file) break;
      }
    }
    if (!file) {
      file = Array.from(event.clipboardData?.files ?? []).find((f) => f.type.startsWith("image/")) ?? null;
    }
    if (!file) return;
    event.preventDefault();
    this.pendingImagePosition = undefined;
    void this.addImage(file).catch(() => this.setStatus("Could not paste the image"));
  }

  // ---- user edits -> server ----

  private onDesignerChange(template: Template) {
    if (this.applying) return;
    // The page count belongs to the background PDF; put it back if the Designer ever changes it.
    if (template.schemas.length !== this.local.length) {
      this.show(this.local);
      return;
    }
    let nextPages = this.pagesOf(template);
    // A drag can start before the designer finishes expanding a single hit.
    // Apply the same displacement to all peers, including on the first drag.
    const corrected = preserveGroupPositions(this.local, nextPages);
    if ((corrected || this.snapToGrid) && !this.isEditing()) {
      const { pages: snappedPages, snapped } = this.snapChangedPages(nextPages);
      if (snapped || corrected) {
        const prevSelected = this.designer?.getSelectedSchemas() ?? [];
        nextPages = snappedPages;
        this.local = nextPages;
        this.syncLinksFromPages(nextPages);
        this.show(nextPages);
        if (prevSelected.length > 0) {
          this.selectAfterUpdate(prevSelected.map((s) => ({ name: s.name, pageIndex: s.pageIndex })));
        }
      }
    }
    this.local = nextPages;
    this.syncLinksFromPages(this.local);
    if (canonical(this.local) === this.serverJson) return;
    this.record();
    this.changed();
  }

  /** Something differs from the server: show it and save after a short pause. */
  private changed(delay = SAVE_DELAY_MS) {
    if (this.blocked) {
      if (this.blocked.json === null || canonical(this.local) === this.blocked.json) {
        this.setStatus(this.blocked.message);
        return;
      }
      this.blocked = undefined;
      this.syncError = null;
    }
    if (canonical(this.local) === this.serverJson) {
      this.setStatus(SYNC_COPY.saved);
      this.shareChanges();
      return;
    }
    this.setStatus(SYNC_COPY.unsaved);
    this.shareChanges();
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush().catch(() => undefined), delay);
  }

  private hasUnsaved(): boolean {
    return this.timer !== undefined || canonical(this.local) !== this.serverJson;
  }

  /** Save now. Saves run one at a time, each from the latest state. */
  private flush(): Promise<void> {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = this.queue.then(() => this.save());
    return this.queue;
  }

  private async save(): Promise<void> {
    if (!this.designer || !this.host.serverBase || canonical(this.local) === this.serverJson) return;
    if (this.blocked && (this.blocked.json === null || canonical(this.local) === this.blocked.json)) {
      this.setStatus(this.blocked.message);
      return;
    }
    let lastRenamed = false;
    let lastLocalAtSend = "";
    let lastSentPages: AssetPage[] = [];
    let combinedWithAssistant = false;
    let terminalHandled = false;

    const outcome = await runWithConflictRetry<AssetDoc>(
      async () => {
        if (!this.designer || canonical(this.local) === this.serverJson) {
          return { kind: "noop", doc: { id: this.docId!, title: this.el("design-title").textContent ?? "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
        }
        lastLocalAtSend = canonical(this.local);
        const { pages, renamed } = withUniqueNames(this.local, this.savedNames);
        lastRenamed = renamed;
        lastSentPages = pages;
        this.setStatus(SYNC_COPY.saving);
        let response: Response;
        try {
          response = await fetch(this.url(""), {
            method: "PUT",
            headers: { "content-type": "application/json", "X-Client-Id": this.clientId },
            body: JSON.stringify({ baseVersion: this.version, clientId: this.clientId, pages }),
          });
        } catch {
          this.syncError = SYNC_COPY.retryingSave;
          this.setStatus(SYNC_COPY.retryingSave);
          this.changed(RETRY_DELAY_MS);
          terminalHandled = true;
          return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
        }
        if (response.status === 409) {
          const { doc } = (await response.json()) as { doc: AssetDoc };
          return { kind: "conflict", currentVersion: doc.version, remoteDoc: doc };
        }
        if (response.status === 404) {
          this.blocked = { message: GONE_MESSAGE, json: null };
          this.syncError = GONE_MESSAGE;
          this.setStatus(GONE_MESSAGE);
          this.shareChanges();
          terminalHandled = true;
          return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
        }
        if (response.status === 400 || response.status === 413) {
          const msg = saveProblem(response.status);
          this.blocked = { message: msg, json: lastLocalAtSend };
          this.syncError = msg;
          this.setStatus(msg);
          this.shareChanges();
          terminalHandled = true;
          return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
        }
        if (!response.ok) {
          this.syncError = SYNC_COPY.retryingSave;
          this.setStatus(SYNC_COPY.retryingSave);
          this.changed(RETRY_DELAY_MS);
          terminalHandled = true;
          return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
        }
        const { doc } = (await response.json()) as { doc: AssetDoc };
        return { kind: "saved", doc };
      },
      async (remoteDoc) => {
        if (remoteDoc.pages.length !== this.local.length) {
          try {
            this.background = await this.fetchBackground(remoteDoc.version);
          } catch {
            // Best effort: 3-way merge still preserves edits.
          }
        }
        const merged = this.applyRemoteAsset(remoteDoc);
        if (merged.hadLocalChanges) {
          combinedWithAssistant = true;
          return { retry: true };
        }
        terminalHandled = true;
        return { retry: false };
      },
      MAX_CONFLICT_RETRIES,
    );

    if (terminalHandled) return;
    if (!outcome.ok) {
      this.syncError = SYNC_COPY.retryingSave;
      this.setStatus(SYNC_COPY.retryingSave);
      this.changed(RETRY_DELAY_MS);
      return;
    }

    const doc = outcome.doc;
    this.version = doc.version;
    this.serverPages = structuredClone(doc.pages);
    this.serverJson = canonical(doc.pages);
    this.savedNames = namesOf(doc.pages);
    this.syncError = null;
    // A duplicate was renamed in what we saved; show that, unless the user kept editing meanwhile.
    if (lastRenamed && canonical(this.local) === lastLocalAtSend) {
      this.local = lastSentPages;
      this.syncLinksFromPages(lastSentPages);
      this.record();
      this.show(lastSentPages);
    }
    this.shareChanges();
    if (this.hasUnsaved()) this.changed();
    else this.setStatus(combinedWithAssistant ? SYNC_COPY.combinedChanges : SYNC_COPY.saved);
  }

  /**
   * 3-way merge a newer server document with any unsaved local edits while
   * rebasing the Undo/Redo stack so Ctrl+Z never reverts assistant edits.
   */
  private applyRemoteAsset(remoteDoc: AssetDoc) {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const prevBase = this.serverPages;
    const merged = mergeAssetPagesThreeWay(prevBase, this.local, remoteDoc.pages, { preferLocalOnConflict: true });

    const parsedHistory = this.history.map((entry) => JSON.parse(entry) as AssetPage[]);
    const rebased = rebaseAssetHistory(parsedHistory, this.cursor, prevBase, remoteDoc.pages);
    const trimmed = rebased.history.length > HISTORY_LIMIT ? rebased.history.slice(rebased.history.length - HISTORY_LIMIT) : rebased.history;
    const dropCount = rebased.history.length - trimmed.length;
    this.history = trimmed.map((pages) => JSON.stringify(pages));
    this.cursor = Math.max(0, rebased.cursor - dropCount);

    this.blocked = undefined;
    this.syncError = null;
    this.version = remoteDoc.version;
    this.serverPages = structuredClone(remoteDoc.pages);
    this.serverJson = canonical(remoteDoc.pages);
    this.baseline = structuredClone(remoteDoc.pages);
    this.savedNames = namesOf(remoteDoc.pages);
    this.local = merged.pages;
    this.syncLinksFromPages(this.local);
    this.lastContext = "";

    const mergedJson = JSON.stringify(this.local);
    if (this.history[this.cursor] !== mergedJson) {
      this.record();
    } else {
      this.syncHistoryButtons();
    }

    const targetPage = Math.max(0, Math.min(this.currentPage, this.local.length - 1));
    this.currentPage = targetPage;
    this.show(this.local, merged.pageStructureChanged ? targetPage : undefined);
    this.syncPageControls();
    this.setStatus(merged.hadLocalChanges ? SYNC_COPY.combinedChanges : SYNC_COPY.updatedFromAssistant);
    this.shareChanges();
    return merged;
  }

  private async fetchBackground(version?: number): Promise<Uint8Array<ArrayBuffer>> {
    if (this.host.serverBase) {
      try {
        const suffix = version !== undefined ? `/background.pdf?v=${version}` : "/background.pdf";
        const response = await fetch(this.url(suffix), { cache: "no-store" });
        if (response.ok) return new Uint8Array(await response.arrayBuffer());
      } catch {
        // Fall through to app-only fallback.
      }
    }
    if (this.host.loadAsset && this.docId) {
      const hydrated = await this.host.loadAsset(this.docId, true);
      if (hydrated?.background) return hydrated.background;
    }
    throw new Error(SYNC_COPY.couldNotLoadPages);
  }

  private getSelectionSummary(): ModelContextSelection | null {
    if (!this.designer) return null;
    try {
      const selected = this.designer.getSelectedSchemas();
      if (!selected || selected.length === 0) return null;
      if (selected.length > 1) {
        return { count: selected.length, page: (selected[0]?.pageIndex ?? this.currentPage) + 1 };
      }
      const item = selected[0]!;
      const page = this.local[item.pageIndex];
      const block = page?.blocks.find((b) => b.name === item.name);
      return {
        name: item.name,
        kind: block?.type,
        page: item.pageIndex + 1,
        ...(block?.type === "text" && typeof block.content === "string" && block.content ? { preview: block.content } : {}),
      };
    } catch {
      return null;
    }
  }

  private shareChanges() {
    if (!this.docId) return;
    const recentEdits = describeAssetChanges(this.docId, this.version, this.baseline, this.local);
    const selection = this.getSelectionSummary();
    const payload: ModelContextPayload = {
      mode: "design",
      docId: this.docId,
      version: this.version,
      activePage: this.currentPage + 1,
      pageCount: Math.max(1, this.local.length),
      selection,
      hasUnsavedChanges: this.hasUnsaved(),
      syncError: this.syncError,
      recentEdits,
    };
    const key = JSON.stringify(payload);
    if (key === this.lastContext) return;
    this.lastContext = key;
    this.host.shareChanges(payload);
  }

  // ---- model edits -> designer (SSE + adaptive fallback poll) ----

  private scheduleFallbackPoll(intervalMs: number) {
    window.clearInterval(this.poll);
    this.poll = window.setInterval(() => void this.checkVersion(), intervalMs);
  }

  private disconnectSse() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = undefined;
    }
    this.sseConnected = false;
    this.sseDisconnected = false;
  }

  private followSwitch(docId: string, target: string) {
    if (this.docId !== docId || this.isEditing() || this.isModalOpen() || this.hasUnsaved()) return;
    void this.host.switchToTouchup?.(docId, target).catch(() => this.setStatus(SYNC_COPY.couldNotOpen));
  }

  private connectSse(docId: string) {
    this.disconnectSse();
    if (!this.host.serverBase || typeof EventSource === "undefined") {
      this.scheduleFallbackPoll(POLL_DISCONNECTED_MS);
      return;
    }
    this.scheduleFallbackPoll(POLL_DISCONNECTED_MS);
    try {
      const es = new EventSource(this.url(`/events?clientId=${encodeURIComponent(this.clientId)}`));
      this.eventSource = es;
      es.onopen = () => {
        if (this.eventSource !== es || this.docId !== docId) return;
        const wasDisconnected = this.sseDisconnected;
        this.sseConnected = true;
        this.sseDisconnected = false;
        this.scheduleFallbackPoll(POLL_CONNECTED_MS);
        if (wasDisconnected && !this.hasUnsaved() && !this.blocked) {
          this.setStatus(SYNC_COPY.reconnected);
        }
      };
      const receive = (event: MessageEvent) => {
        if (this.eventSource !== es || this.docId !== docId) return;
        try {
          const data = JSON.parse(String(event.data)) as { version?: number; clientId?: string; supersededBy?: string };
          if (data.supersededBy) return this.followSwitch(docId, data.supersededBy);
          if (typeof data.version !== "number" || data.version <= this.version) return;
          if (data.clientId && data.clientId === this.clientId) return;
          void this.handleRemoteVersion(docId, data.version);
        } catch {
          // ignore malformed SSE frames
        }
      };
      es.onmessage = receive;
      es.addEventListener("switched", receive);
      es.addEventListener("gone", () => {
        if (this.eventSource !== es) return;
        this.disconnectSse();
        this.blocked = { message: GONE_MESSAGE, json: null };
        this.syncError = GONE_MESSAGE;
        this.setStatus(GONE_MESSAGE);
      });
      es.onerror = () => {
        if (this.eventSource !== es || this.docId !== docId) return;
        if (this.sseConnected) this.sseDisconnected = true;
        this.sseConnected = false;
        this.scheduleFallbackPoll(POLL_DISCONNECTED_MS);
      };
    } catch {
      this.scheduleFallbackPoll(POLL_DISCONNECTED_MS);
    }
  }

  private async handleRemoteVersion(docId: string, remoteVersion: number) {
    if (!this.designer || docId !== this.docId || remoteVersion <= this.version || this.checking) return;
    if (document.hidden || this.isEditing() || this.isModalOpen()) return;
    this.checking = true;
    try {
      if (this.hasUnsaved()) {
        await this.flush();
        return;
      }
      await this.reload(docId);
    } finally {
      this.checking = false;
    }
  }

  /** True while the user is typing into a block or a property field: do not swap the template under them. */
  private isEditing(): boolean {
    const active = document.activeElement;
    return !!active && this.stage.contains(active) && active.matches("input, textarea, [contenteditable='true'], [contenteditable='']");
  }

  private async checkVersion() {
    if (!this.designer || this.checking || document.hidden || this.isEditing() || this.isModalOpen()) return;
    this.checking = true;
    const docId = this.docId;
    try {
      if (!this.host.serverBase) {
        if (docId) await this.reload(docId);
        return;
      }
      const response = await fetch(this.url("/version"), { cache: "no-store" });
      if (response.status === 404) {
        this.blocked = { message: GONE_MESSAGE, json: null };
        this.syncError = GONE_MESSAGE;
        this.setStatus(GONE_MESSAGE);
        this.shareChanges();
        return;
      }
      if (!response.ok) return;
      const { version, lastEditedClientId, supersededBy } = (await response.json()) as AssetDoc;
      if (docId && supersededBy) return this.followSwitch(docId, supersededBy);
      if (version <= this.version) return;
      if (lastEditedClientId && lastEditedClientId === this.clientId && version <= this.version) return;
      if (this.hasUnsaved()) {
        await this.flush();
        return;
      }
      await this.reload(docId!);
    } catch {
      /* offline or restarting: the next tick tries again */
    } finally {
      this.checking = false;
    }
  }

  private async reload(docId: string) {
    const hydrated = await this.hydrateAsset(docId, false).catch(() => null);
    if (!hydrated?.doc) return;
    const { doc } = hydrated;
    if (doc.version <= this.version) return;
    let nextBackground: Uint8Array<ArrayBuffer> | undefined;
    if (doc.pages.length !== this.local.length) {
      try {
        nextBackground = await this.fetchBackground(doc.version);
      } catch {
        // Best effort
      }
    }
    if (docId !== this.docId || !this.designer || this.isEditing() || this.isModalOpen() || doc.version <= this.version) return;
    if (nextBackground) this.background = nextBackground;
    const merged = this.applyRemoteAsset(doc);
    if (merged.hadLocalChanges) {
      this.changed(200);
    }
  }

  // ---- insert popover, SVG modal, link modal, zoom controls ----

  private setupInsertMenu() {
    const btn = this.optEl<HTMLButtonElement>("design-insert-btn");
    const menu = this.optEl("design-insert-menu");
    if (!btn || !menu) return;

    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!this.designer) return;
      if (menu.hidden) {
        this.openInsertMenu();
      } else {
        this.closeInsertMenu();
      }
    });

    menu.querySelectorAll<HTMLButtonElement>(".design-insert-item[data-insert]").forEach((item) => {
      item.addEventListener("click", () => {
        const type = item.dataset.insert as Block["type"] | undefined;
        this.closeInsertMenu();
        if (type) this.insertBlockByType(type);
      });
    });

    window.addEventListener(
      "pointerdown",
      (event) => {
        if (menu.hidden) return;
        const target = event.target as Node | null;
        if (target && (menu.contains(target) || btn.contains(target))) return;
        this.closeInsertMenu();
      },
      true,
    );
    window.addEventListener("resize", () => {
      if (!menu.hidden) this.closeInsertMenu();
    });
    window.addEventListener("blur", () => {
      if (!menu.hidden) this.closeInsertMenu();
    });
  }

  private openInsertMenu() {
    const btn = this.optEl<HTMLButtonElement>("design-insert-btn");
    const menu = this.optEl("design-insert-menu");
    if (!btn || !menu || !this.designer) return;
    closeContextMenu();
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");

    const margin = 8;
    const btnRect = btn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    let left = Math.min(btnRect.left, window.innerWidth - menuRect.width - margin);
    left = Math.max(margin, left);
    let top = btnRect.bottom + 6;
    if (top + menuRect.height > window.innerHeight - margin) {
      top = Math.max(margin, btnRect.top - menuRect.height - 6);
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - menuRect.height - margin));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  private closeInsertMenu(restoreFocus = false) {
    const btn = this.optEl<HTMLButtonElement>("design-insert-btn");
    const menu = this.optEl("design-insert-menu");
    if (menu) menu.hidden = true;
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      if (restoreFocus) btn.focus();
    }
  }

  private setupZoomControls() {
    this.optEl("design-zoom-out")?.addEventListener("click", () => {
      this.stage.querySelector<HTMLButtonElement>(".pdfme-ui-zoom-out")?.click();
    });
    this.optEl("design-zoom-in")?.addEventListener("click", () => {
      this.stage.querySelector<HTMLButtonElement>(".pdfme-ui-zoom-in")?.click();
    });
    this.optEl("design-zoom-fit")?.addEventListener("click", () => {
      this.stage.querySelector<HTMLButtonElement>(".pdfme-ui-fit-width")?.click();
    });
    this.optEl("design-zoom-reset")?.addEventListener("click", () => {
      if (!this.designer) return;
      this.designer.updateOptions({ zoomLevel: 1.0001 });
      window.requestAnimationFrame(() => this.designer?.updateOptions({ zoomLevel: 1 }));
    });
  }

  private syncZoomControls() {
    const zoomOutBtn = this.optEl<HTMLButtonElement>("design-zoom-out");
    const zoomResetBtn = this.optEl<HTMLButtonElement>("design-zoom-reset");
    const zoomInBtn = this.optEl<HTMLButtonElement>("design-zoom-in");
    const zoomFitBtn = this.optEl<HTMLButtonElement>("design-zoom-fit");
    if (!zoomOutBtn || !zoomResetBtn || !zoomInBtn || !zoomFitBtn) return;

    const pdfmeOut = this.stage.querySelector<HTMLButtonElement>(".pdfme-ui-zoom-out");
    const pdfmeIn = this.stage.querySelector<HTMLButtonElement>(".pdfme-ui-zoom-in");
    const pdfmeFit = this.stage.querySelector<HTMLButtonElement>(".pdfme-ui-fit-width");

    if (!this.designer || !pdfmeOut) {
      zoomResetBtn.textContent = "100%";
      zoomOutBtn.disabled = true;
      zoomResetBtn.disabled = true;
      zoomInBtn.disabled = true;
      zoomFitBtn.disabled = true;
      return;
    }

    const label = pdfmeOut.nextElementSibling?.textContent?.trim();
    zoomResetBtn.textContent = label && /^\d+%$/.test(label) ? label : "100%";
    zoomOutBtn.disabled = pdfmeOut.disabled;
    zoomInBtn.disabled = pdfmeIn ? pdfmeIn.disabled : false;
    zoomResetBtn.disabled = false;
    zoomFitBtn.disabled = pdfmeFit ? pdfmeFit.disabled : false;
  }

  private setupSvgModal() {
    const modal = this.optEl("design-svg-modal");
    const closeBtn = this.optEl("design-svg-close");
    const uploadBtn = this.optEl("design-svg-upload");
    const fileInput = this.optEl<HTMLInputElement>("design-svg-file");
    const textarea = this.optEl<HTMLTextAreaElement>("design-svg-input");
    const errorEl = this.optEl("design-svg-error");
    const cancelBtn = this.optEl("design-svg-cancel");
    const submitBtn = this.optEl("design-svg-submit");
    if (!modal || !textarea || !errorEl || !submitBtn) return;

    const showErr = (msg: string) => {
      errorEl.textContent = msg;
      errorEl.hidden = false;
    };

    uploadBtn?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      if (file.size > MAX_SVG_BYTES) {
        showErr("Choose a drawing smaller than 5 MB.");
        return;
      }
      void file.text().then(
        (raw) => {
          textarea.value = raw;
          errorEl.hidden = true;
          errorEl.textContent = "";
        },
        () => showErr("Could not open this drawing."),
      );
    });

    closeBtn?.addEventListener("click", () => this.closeSvgModal());
    cancelBtn?.addEventListener("click", () => this.closeSvgModal());
    modal.addEventListener("click", (event) => {
      if (event.target === modal) this.closeSvgModal();
    });
    submitBtn.addEventListener("click", () => {
      const checked = validateBrowserSvg(textarea.value);
      if (!checked.ok) {
        showErr("Choose a different picture or check the drawing and try again.");
        return;
      }
      const at = this.pendingSvgPosition;
      this.closeSvgModal();
      this.addSvg(checked.content, checked.width, checked.height, at);
    });
  }

  private openSvgModal(at?: { x: number; y: number; pageIndex: number }) {
    const modal = this.optEl("design-svg-modal");
    const textarea = this.optEl<HTMLTextAreaElement>("design-svg-input");
    const errorEl = this.optEl("design-svg-error");
    if (!modal || !textarea || !errorEl || !this.designer) return;
    closeContextMenu();
    this.closeInsertMenu();
    this.pendingSvgPosition = at;
    textarea.value = "";
    errorEl.textContent = "";
    errorEl.hidden = true;
    modal.hidden = false;
    textarea.focus();
  }

  private closeSvgModal() {
    const modal = this.optEl("design-svg-modal");
    const errorEl = this.optEl("design-svg-error");
    if (modal) modal.hidden = true;
    if (errorEl) {
      errorEl.textContent = "";
      errorEl.hidden = true;
    }
    this.pendingSvgPosition = undefined;
  }

  private setupLinkModal() {
    const modal = this.optEl("design-link-modal");
    const closeBtn = this.optEl("design-link-close");
    const input = this.optEl<HTMLInputElement>("design-link-input");
    const errorEl = this.optEl("design-link-error");
    const clearBtn = this.optEl<HTMLButtonElement>("design-link-clear");
    const cancelBtn = this.optEl("design-link-cancel");
    const submitBtn = this.optEl("design-link-submit");
    if (!modal || !input || !errorEl || !submitBtn) return;

    const submit = () => {
      const target = this.editingLinkTarget;
      if (!target) return;
      const checked = validateBrowserLinkUrl(input.value);
      if (!checked.ok) {
        errorEl.textContent = "Enter a website or email link.";
        errorEl.hidden = false;
        return;
      }
      this.closeLinkModal();
      this.setBlockLink(target.pageIndex, target.name, checked.link);
    };

    submitBtn.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    clearBtn?.addEventListener("click", () => {
      const target = this.editingLinkTarget;
      if (!target) return;
      this.closeLinkModal();
      this.setBlockLink(target.pageIndex, target.name, "");
    });
    closeBtn?.addEventListener("click", () => this.closeLinkModal());
    cancelBtn?.addEventListener("click", () => this.closeLinkModal());
    modal.addEventListener("click", (event) => {
      if (event.target === modal) this.closeLinkModal();
    });
  }

  private openLinkModal(pageIndex: number, name: string) {
    const modal = this.optEl("design-link-modal");
    const input = this.optEl<HTMLInputElement>("design-link-input");
    const errorEl = this.optEl("design-link-error");
    const clearBtn = this.optEl<HTMLButtonElement>("design-link-clear");
    if (!modal || !input || !errorEl || !this.designer) return;
    closeContextMenu();
    this.closeInsertMenu();
    const pages = this.pagesOf(this.designer.getTemplate());
    const block = pages[pageIndex]?.blocks.find((item) => item.name === name);
    const existing =
      block && typeof block.link === "string" && block.link.trim()
        ? block.link.trim()
        : (this.linkByBlockName.get(name) ?? "");
    this.editingLinkTarget = { pageIndex, name };
    input.value = existing;
    if (clearBtn) clearBtn.hidden = !existing;
    errorEl.textContent = "";
    errorEl.hidden = true;
    modal.hidden = false;
    input.focus();
    input.select();
  }

  private closeLinkModal() {
    const modal = this.optEl("design-link-modal");
    const errorEl = this.optEl("design-link-error");
    if (modal) modal.hidden = true;
    if (errorEl) {
      errorEl.textContent = "";
      errorEl.hidden = true;
    }
    this.editingLinkTarget = undefined;
  }

  private isModalOpen(): boolean {
    const svgModal = this.optEl("design-svg-modal");
    const linkModal = this.optEl("design-link-modal");
    return Boolean(
      (svgModal && !svgModal.hidden) ||
        (linkModal && !linkModal.hidden) ||
        document.querySelector(".dialog-backdrop"),
    );
  }

  private setBlockLink(pageIndex: number, name: string, link: string) {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    const index = page?.blocks.findIndex((item) => item.name === name) ?? -1;
    if (!page || index < 0) return;
    const nextBlock = { ...page.blocks[index]! } as Block;
    if (link) {
      nextBlock.link = link;
    } else {
      delete nextBlock.link;
    }
    const blocks = [...page.blocks];
    blocks[index] = nextBlock;
    pages[pageIndex] = { ...page, blocks };
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(name, pageIndex);
    this.changed();
  }

  // ---- adding blocks ----

  private nextNameIn(pages: AssetPage[], pageNumber: number): string {
    const taken = namesOf(pages);
    let n = 1;
    while (taken.has(`p${pageNumber}-u${n}`)) n++;
    return `p${pageNumber}-u${n}`;
  }

  /** Where the next block lands: top-left margin, shifted so stacked additions stay visible. */
  private nextPosition(pageIndex: number): { x: number; y: number } {
    const added = this.local[pageIndex]?.blocks.filter((block) => /-u\d+$/.test(block.name)).length ?? 0;
    return { x: 20 + (added % 6) * 6, y: 20 + (added % 6) * 6 };
  }

  private addBlock(
    build: (name: string, position: { x: number; y: number }, page: AssetPage) => Block,
    target?: { x: number; y: number; pageIndex: number },
  ) {
    if (!this.designer) return;
    const pageIndex = target?.pageIndex ?? this.designer.getPageCursor();
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const raw = build(
      this.nextNameIn(pages, pageIndex + 1),
      target ? { x: target.x, y: target.y } : this.nextPosition(pageIndex),
      page,
    );
    const rawPos = target
      ? { x: target.x - raw.width / 2, y: target.y - raw.height / 2 }
      : { x: raw.position.x, y: raw.position.y };
    const position = this.snapToGrid
      ? snapPosition(rawPos.x, rawPos.y, raw.width, raw.height, page)
      : clampPosition(rawPos.x, rawPos.y, raw.width, raw.height, page);
    const block = { ...raw, position } as Block;
    pages[pageIndex] = { ...page, blocks: [...page.blocks, block] };
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(block.name, pageIndex);
    this.changed();
  }

  private insertBlockByType(type: Block["type"], at?: { x: number; y: number; pageIndex: number }) {
    switch (type) {
      case "text":
        this.addText(at);
        break;
      case "image":
        this.pendingImagePosition = at;
        this.el<HTMLInputElement>("design-image-file").click();
        break;
      case "table":
        this.addTable(at);
        break;
      case "svg":
        this.openSvgModal(at);
        break;
      case "rectangle":
        this.addRectangle(at);
        break;
      case "ellipse":
        this.addEllipse(at);
        break;
      case "line":
        this.addLine(at);
        break;
      case "checkbox":
        this.addCheckbox(at);
        break;
      case "radioGroup":
        this.addRadioGroup(at);
        break;
      case "date":
        this.addDate(at);
        break;
      case "time":
        this.addTime(at);
        break;
      case "qrcode":
      case "code128":
      case "ean13":
      case "code39":
      case "upca":
      case "pdf417":
        void this.addBarcodeWithModal(type, at);
        break;
    }
  }

  private addText(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(text.propPanel.defaultSchema),
          name,
          position,
          width: NEW_TEXT.width,
          height: NEW_TEXT.height,
          content: "Text",
          fontName: this.fallbackKey,
          fontSize: NEW_TEXT.fontSize,
          fontColor: NEW_TEXT.fontColor,
          lineHeight: NEW_TEXT.lineHeight,
          alignment: "left",
          verticalAlignment: "top",
        }) as Block,
      at,
    );
  }

  private async addImage(file: File) {
    const at = this.pendingImagePosition;
    this.pendingImagePosition = undefined;
    const content = await toPngDataUrl(file, MAX_IMAGE_SIDE);
    const size = await imageSize(content);
    const width = NEW_IMAGE_WIDTH_MM;
    const height = Math.round((width * size.height) / Math.max(1, size.width) * 10) / 10;
    this.addBlock((name, position) => ({ ...structuredClone(image.propPanel.defaultSchema), name, position, width, height, content }) as Block, at);
  }

  private addTable(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock((name, position, page) => {
      const base = structuredClone(table.propPanel.defaultSchema) as Record<string, unknown>;
      const headStyles = {
        ...((base.headStyles as Record<string, unknown> | undefined) ?? {}),
        ...(this.fallbackKey ? { fontName: this.fallbackKey } : {}),
      };
      const bodyStyles = {
        ...((base.bodyStyles as Record<string, unknown> | undefined) ?? {}),
        ...(this.fallbackKey ? { fontName: this.fallbackKey } : {}),
      };
      const width = Math.min(150, Math.max(40, Math.floor(page.width - 20)));
      return {
        ...base,
        name,
        type: "table",
        position,
        width,
        height: typeof base.height === "number" ? base.height : 20,
        headStyles,
        bodyStyles,
      } as Block;
    }, at);
  }

  private addSvg(content: string, width: number, height: number, at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(svg.propPanel.defaultSchema),
          name,
          type: "svg",
          position,
          width,
          height,
          content,
          rotate: 0,
        }) as Block,
      at,
    );
  }

  private addRectangle(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(rectangle.propPanel.defaultSchema),
          name,
          type: "rectangle",
          position,
          width: 50,
          height: 30,
          rotate: 0,
          opacity: 1,
          borderWidth: 1,
          borderColor: "#0f172a",
          color: "#e2e8f0",
          radius: 2,
          readOnly: true,
        }) as Block,
      at,
    );
  }

  private addEllipse(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(ellipse.propPanel.defaultSchema),
          name,
          type: "ellipse",
          position,
          width: 40,
          height: 40,
          rotate: 0,
          opacity: 1,
          borderWidth: 1,
          borderColor: "#0f172a",
          color: "#e2e8f0",
          radius: 0,
          readOnly: true,
        }) as Block,
      at,
    );
  }

  private addLine(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(line.propPanel.defaultSchema),
          name,
          type: "line",
          position,
          width: 60,
          height: 1,
          rotate: 0,
          opacity: 1,
          color: "#0f172a",
          readOnly: true,
        }) as Block,
      at,
    );
  }

  private addCheckbox(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(checkbox.propPanel.defaultSchema),
          name,
          type: "checkbox",
          content: "false",
          position,
          width: 8,
          height: 8,
          color: "#000000",
        }) as Block,
      at,
    );
  }

  private addRadioGroup(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(radioGroup.propPanel.defaultSchema),
          name,
          type: "radioGroup",
          content: "false",
          group: "Group1",
          position,
          width: 8,
          height: 8,
          color: "#000000",
        }) as Block,
      at,
    );
  }

  private addDate(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(date.propPanel.defaultSchema),
          name,
          type: "date",
          format: "yyyy/MM/dd",
          content: "2026/12/08",
          position,
          ...(this.fallbackKey ? { fontName: this.fallbackKey } : {}),
        }) as Block,
      at,
    );
  }

  private addTime(at?: { x: number; y: number; pageIndex: number }) {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(time.propPanel.defaultSchema),
          name,
          type: "time",
          format: "HH:mm",
          content: "12:00",
          position,
          ...(this.fallbackKey ? { fontName: this.fallbackKey } : {}),
        }) as Block,
      at,
    );
  }

  private async addBarcodeWithModal(
    initialFormat: BarcodeDialogFormat = "qrcode",
    at?: { x: number; y: number; pageIndex: number },
  ): Promise<void> {
    if (!this.designer || !this.docId || this.isModalOpen()) return;
    closeContextMenu();
    this.closeInsertMenu();
    const docId = this.docId;
    const result = await openBarcodeModal({
      title: "Insert QR Code / Barcode",
      initialFormat,
      showColors: true,
      confirmLabel: "Insert",
    });
    if (!result || !this.designer || this.docId !== docId) return;
    const schema = barcodes[result.format];
    const base = structuredClone(schema.propPanel.defaultSchema) as Record<string, unknown>;
    const is1d = is1dBarcodeType(result.format);
    this.addBlock((name, position) => {
      const block: Record<string, unknown> = {
        ...base,
        name,
        type: result.format,
        content: result.value,
        position,
        width: result.format === "qrcode" ? 30 : typeof base.width === "number" ? base.width : 40,
        height: result.format === "qrcode" ? 30 : typeof base.height === "number" ? base.height : 20,
        barColor: result.barColor,
        backgroundColor: result.backgroundColor,
        rotate: typeof base.rotate === "number" ? base.rotate : 0,
        opacity: typeof base.opacity === "number" ? base.opacity : 1,
      };
      if (is1d) {
        block.includetext = result.includeText;
        block.textColor = result.barColor;
      } else {
        delete block.includetext;
        delete block.textColor;
      }
      return block as Block;
    }, at);
  }

  private async editBarcodeBlock(
    pageIndex: number,
    blockName: string,
    overrideInitialValue?: string,
  ): Promise<void> {
    if (!this.designer || !this.docId || this.isModalOpen()) return;
    closeContextMenu();
    this.closeInsertMenu();
    const docId = this.docId;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    const block = page?.blocks.find((item) => item.name === blockName);
    if (!page || !block || !isBarcodeType(block.type)) return;
    const bc = block as BarcodeBlock;
    const is1d = is1dBarcodeType(bc.type);
    const result = await openBarcodeModal({
      title: "Edit QR / Barcode",
      initialFormat: bc.type,
      initialValue: overrideInitialValue ?? bc.content,
      initialBarColor: typeof bc.barColor === "string" && bc.barColor ? bc.barColor : "#111111",
      initialBackgroundColor:
        typeof bc.backgroundColor === "string" && bc.backgroundColor ? bc.backgroundColor : "#ffffff",
      initialIncludeText: is1d ? bc.includetext !== false : false,
      lockFormat: true,
      showColors: true,
      confirmLabel: "Apply",
    });
    if (!result || !this.designer || this.docId !== docId) return;
    const nextPages = this.pagesOf(this.designer.getTemplate());
    const targetPage = nextPages[pageIndex];
    const index = targetPage?.blocks.findIndex((item) => item.name === blockName) ?? -1;
    if (!targetPage || index < 0) return;
    const existing = targetPage.blocks[index]!;
    if (!isBarcodeType(existing.type)) return;
    const existingIs1d = is1dBarcodeType(existing.type);
    const nextBlock: Record<string, unknown> = {
      ...existing,
      content: result.value,
      barColor: result.barColor,
      backgroundColor: result.backgroundColor,
    };
    if (existingIs1d) {
      nextBlock.includetext = result.includeText;
      nextBlock.textColor = result.barColor;
    } else {
      delete nextBlock.includetext;
      delete nextBlock.textColor;
    }
    const blocks = [...targetPage.blocks];
    blocks[index] = nextBlock as Block;
    nextPages[pageIndex] = { ...targetPage, blocks };
    this.syncLinksFromPages(nextPages);
    this.local = nextPages;
    this.record();
    this.show(nextPages, pageIndex);
    this.selectAfterUpdate(blockName, pageIndex);
    this.changed();
    this.scheduleBarcodeSidebarSync();
  }

  private updateBarcodeContent(pageIndex: number, blockName: string, content: string) {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    const index = page?.blocks.findIndex((item) => item.name === blockName) ?? -1;
    if (!page || index < 0) return;
    const existing = page.blocks[index]!;
    if (!isBarcodeType(existing.type) || existing.content === content) return;
    const nextBlock = { ...existing, content } as Block;
    const blocks = [...page.blocks];
    blocks[index] = nextBlock;
    pages[pageIndex] = { ...page, blocks };
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(blockName, pageIndex);
    this.changed();
    this.scheduleBarcodeSidebarSync();
  }

  private scheduleBarcodeSidebarSync() {
    if (this.barcodeSidebarSyncRaf !== undefined) return;
    this.barcodeSidebarSyncRaf = window.requestAnimationFrame(() => {
      this.barcodeSidebarSyncRaf = undefined;
      this.syncBarcodeSidebarCard();
    });
  }

  private removeBarcodeSidebarCard() {
    this.barcodeSidebarCard?.remove();
    this.barcodeSidebarCard = undefined;
    this.barcodeSidebarTextarea = undefined;
    this.barcodeSidebarError = undefined;
    this.barcodeSidebarApplyBtn = undefined;
    this.barcodeSidebarTarget = undefined;
  }

  private ensureBarcodeSidebarCard() {
    if (this.barcodeSidebarCard) return;

    const card = document.createElement("div");
    card.id = "design-barcode-sidebar-card";
    card.style.margin = "0 0 12px";
    card.style.padding = "10px";
    card.style.border = "1px solid var(--line-strong)";
    card.style.borderRadius = "var(--radius-sm)";
    card.style.background = "var(--panel-2)";
    card.style.display = "flex";
    card.style.flexDirection = "column";
    card.style.gap = "8px";

    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.alignItems = "center";
    header.style.justifyContent = "space-between";
    header.style.gap = "8px";

    const title = document.createElement("span");
    title.textContent = "QR / Barcode Value";
    title.style.fontSize = "12px";
    title.style.fontWeight = "600";
    title.style.color = "var(--text)";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn ghost";
    editBtn.textContent = "Edit / Preview…";
    editBtn.style.height = "24px";
    editBtn.style.padding = "0 8px";
    editBtn.style.fontSize = "11.5px";

    header.append(title, editBtn);

    const textarea = document.createElement("textarea");
    textarea.rows = 2;
    textarea.style.width = "100%";
    textarea.style.boxSizing = "border-box";
    textarea.style.padding = "6px 8px";
    textarea.style.border = "1px solid var(--line-strong)";
    textarea.style.borderRadius = "var(--radius-sm)";
    textarea.style.background = "var(--bg)";
    textarea.style.color = "var(--text)";
    textarea.style.fontSize = "12.5px";
    textarea.style.lineHeight = "1.4";
    textarea.style.resize = "vertical";

    const errorEl = document.createElement("p");
    errorEl.style.margin = "0";
    errorEl.style.fontSize = "11.5px";
    errorEl.style.color = "var(--danger)";
    errorEl.hidden = true;

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.alignItems = "center";
    actions.style.justifyContent = "flex-end";
    actions.style.gap = "6px";

    const applyBtn = document.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "btn primary";
    applyBtn.textContent = "Apply";
    applyBtn.style.height = "26px";
    applyBtn.style.padding = "0 10px";
    applyBtn.style.fontSize = "12px";
    applyBtn.disabled = true;

    actions.append(applyBtn);
    card.append(header, textarea, errorEl, actions);

    const commit = () => {
      const target = this.barcodeSidebarTarget;
      if (!target || !this.designer) return;
      const check = validateBarcodeContent(target.type, textarea.value);
      if (!check.ok || check.content === target.content) return;
      this.updateBarcodeContent(target.pageIndex, target.name, check.content);
    };

    textarea.addEventListener("input", () => this.refreshBarcodeSidebarState());
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        commit();
      }
    });
    applyBtn.addEventListener("click", commit);
    editBtn.addEventListener("click", () => {
      const target = this.barcodeSidebarTarget;
      if (!target) return;
      const draft = textarea.value;
      void this.editBarcodeBlock(target.pageIndex, target.name, draft ? draft : undefined);
    });

    this.barcodeSidebarCard = card;
    this.barcodeSidebarTextarea = textarea;
    this.barcodeSidebarError = errorEl;
    this.barcodeSidebarApplyBtn = applyBtn;
  }

  private refreshBarcodeSidebarState() {
    const target = this.barcodeSidebarTarget;
    const textarea = this.barcodeSidebarTextarea;
    const errorEl = this.barcodeSidebarError;
    const applyBtn = this.barcodeSidebarApplyBtn;
    if (!textarea || !errorEl || !applyBtn) return;
    if (!target) {
      errorEl.textContent = "";
      errorEl.hidden = true;
      applyBtn.disabled = true;
      return;
    }
    const check = validateBarcodeContent(target.type, textarea.value);
    if (!check.ok) {
      errorEl.textContent = "Check the length and characters for this barcode.";
      errorEl.hidden = false;
      applyBtn.disabled = true;
      return;
    }
    errorEl.textContent = "";
    errorEl.hidden = true;
    applyBtn.disabled = check.content === target.content;
  }

  private syncBarcodeSidebarCard() {
    if (!this.designer) {
      this.removeBarcodeSidebarCard();
      return;
    }
    const selected = this.selectedBlocks();
    if (selected.length !== 1 || !isBarcodeType(selected[0]!.block.type)) {
      this.removeBarcodeSidebarCard();
      return;
    }
    const detailView = this.stage.querySelector<HTMLElement>(".pdfme-designer-detail-view");
    const sidebarBody = detailView?.children[1];
    if (!(sidebarBody instanceof HTMLElement)) {
      this.removeBarcodeSidebarCard();
      return;
    }

    const { pageIndex } = selected[0]!;
    const bc = selected[0]!.block as BarcodeBlock;
    const prev = this.barcodeSidebarTarget;
    const sameTarget = Boolean(prev && prev.pageIndex === pageIndex && prev.name === bc.name);

    this.ensureBarcodeSidebarCard();
    this.barcodeSidebarTarget = {
      pageIndex,
      name: bc.name,
      type: bc.type,
      content: bc.content,
    };

    const textarea = this.barcodeSidebarTextarea!;
    if (!sameTarget || (document.activeElement !== textarea && prev!.content !== bc.content)) {
      textarea.value = bc.content;
    }
    this.refreshBarcodeSidebarState();

    if (this.barcodeSidebarCard!.parentElement !== sidebarBody) {
      sidebarBody.prepend(this.barcodeSidebarCard!);
    }
  }

  // ---- page controls ----

  private syncPageControls() {
    const total = this.local.length;
    const hasDesigner = Boolean(this.designer) && total > 0;
    const page = hasDesigner ? Math.max(0, Math.min(this.currentPage, total - 1)) : 0;
    this.currentPage = page;

    const indicator = this.optEl("design-page-indicator");
    if (indicator) {
      indicator.textContent = hasDesigner ? `Page ${page + 1} / ${total}` : "Page 0 / 0";
    }
    const busy = !hasDesigner || this.pageMutating;
    const setDisabled = (id: string, disabled: boolean) => {
      const btn = this.optEl<HTMLButtonElement>(id);
      if (btn) btn.disabled = disabled;
    };
    setDisabled("design-page-prev", busy || page <= 0);
    setDisabled("design-page-next", busy || page >= total - 1);
    setDisabled("design-page-add", busy);
    setDisabled("design-page-dup", busy);
    setDisabled("design-page-del", busy || total <= 1);
    setDisabled("design-page-up", busy || page <= 0);
    setDisabled("design-page-down", busy || page >= total - 1);
  }

  private goToPage(delta: -1 | 1) {
    if (!this.designer || this.pageMutating) return;
    const total = this.local.length;
    if (total === 0) return;
    const target = Math.max(0, Math.min(this.currentPage + delta, total - 1));
    if (target === this.currentPage) return;
    this.currentPage = target;
    this.show(this.local, target);
    this.syncPageControls();
  }

  private movePage(delta: -1 | 1) {
    return this.mutatePage("move", delta);
  }

  private async mutatePage(action: "add" | "duplicate" | "delete" | "move", moveDelta?: -1 | 1): Promise<void> {
    if (!this.designer || !this.docId || this.pageMutating) return;
    if (this.blocked) {
      this.setStatus(this.blocked.message);
      return;
    }
    if (action === "delete" && this.local.length <= 1) return;

    this.pageMutating = true;
    this.syncPageControls();
    try {
      await this.flush();
      if (!this.designer || !this.docId) return;
      const blockedAfterFlush = this.blocked as { message: string; json: string | null } | undefined;
      if (blockedAfterFlush) {
        this.setStatus(blockedAfterFlush.message);
        return;
      }
      if (this.hasUnsaved()) {
        this.setStatus(SYNC_COPY.saveTryAgain);
        return;
      }

      const statusLabel =
        action === "add"
          ? "Adding page…"
          : action === "duplicate"
            ? "Duplicating page…"
            : action === "delete"
              ? "Deleting page…"
              : "Moving page…";

      let appliedPageIndex = 0;
      let appliedToIndex: number | undefined;
      let terminalHandled = false;

      const outcome = await runWithConflictRetry<AssetDoc>(
        async () => {
          const total = this.local.length;
          const pageIndex = Math.max(0, Math.min(this.currentPage, total - 1));
          if (action === "delete" && total <= 1) {
            terminalHandled = true;
            return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
          }
          const toIndex = action === "move" ? pageIndex + (moveDelta ?? 0) : undefined;
          if (action === "move" && (toIndex === undefined || toIndex < 0 || toIndex >= total || toIndex === pageIndex)) {
            terminalHandled = true;
            return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
          }
          appliedPageIndex = pageIndex;
          appliedToIndex = toIndex;
          this.setStatus(statusLabel);

          const payload: Record<string, unknown> = {
            baseVersion: this.version,
            clientId: this.clientId,
            action,
            pageIndex,
          };
          if (action === "move") payload.toIndex = toIndex;

          let response: Response;
          try {
            response = await fetch(this.url("/pages"), {
              method: "POST",
              headers: { "content-type": "application/json", "X-Client-Id": this.clientId },
              body: JSON.stringify(payload),
            });
          } catch {
            this.setStatus(SYNC_COPY.couldNotUpdatePages);
            terminalHandled = true;
            return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
          }

          if (response.status === 404) {
            this.blocked = { message: GONE_MESSAGE, json: null };
            this.syncError = GONE_MESSAGE;
            this.setStatus(GONE_MESSAGE);
            this.shareChanges();
            terminalHandled = true;
            return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
          }
          if (response.status === 409) {
            const { doc } = (await response.json()) as { doc: AssetDoc };
            return { kind: "conflict", currentVersion: doc.version, remoteDoc: doc };
          }
          if (!response.ok) {
            this.setStatus(SYNC_COPY.couldNotUpdatePages);
            terminalHandled = true;
            return { kind: "noop", doc: { id: this.docId!, title: "", version: this.version, lastEditedBy: "user", updatedAt: "", pages: this.local, origin: "import" } };
          }
          const { doc } = (await response.json()) as { ok: true; doc: AssetDoc };
          return { kind: "saved", doc };
        },
        async (remoteDoc) => {
          if (remoteDoc.pages.length !== this.local.length) {
            try {
              this.background = await this.fetchBackground(remoteDoc.version);
            } catch {
              // Best effort
            }
          }
          this.applyRemoteAsset(remoteDoc);
          return { retry: true };
        },
        MAX_CONFLICT_RETRIES,
      );

      if (terminalHandled) return;
      if (!outcome.ok) {
        this.setStatus(SYNC_COPY.couldNotUpdatePages);
        return;
      }

      const doc = outcome.doc;
      const nextBackground = await this.fetchBackground(doc.version);
      if (!this.designer || !this.docId) return;
      this.background = nextBackground;
      const nextPage =
        action === "add" || action === "duplicate"
          ? Math.min(appliedPageIndex + 1, doc.pages.length - 1)
          : action === "delete"
            ? Math.min(appliedPageIndex, doc.pages.length - 1)
            : Math.max(0, Math.min(appliedToIndex!, doc.pages.length - 1));
      this.history = [];
      this.cursor = -1;
      this.adopt(doc);
      this.currentPage = nextPage;
      this.show(doc.pages, nextPage);
      this.setStatus(SYNC_COPY.saved);
      this.shareChanges();
    } catch {
      this.setStatus(SYNC_COPY.couldNotUpdatePages);
    } finally {
      this.pageMutating = false;
      this.syncPageControls();
    }
  }

  // ---- snap-to-grid ----

  private toggleSnapToGrid() {
    this.snapToGrid = !this.snapToGrid;
    this.syncSnapButton();
  }

  private syncSnapButton() {
    const btn = this.optEl("design-snap-grid");
    if (!btn) return;
    btn.setAttribute("aria-pressed", String(this.snapToGrid));
    btn.classList.toggle("active", this.snapToGrid);
  }

  private snapChangedPages(pages: AssetPage[]): { pages: AssetPage[]; snapped: boolean } {
    const prevByName = new Map<string, Block>();
    for (const prevPage of this.local) {
      for (const prevBlock of prevPage.blocks) {
        prevByName.set(prevBlock.name, prevBlock);
      }
    }
    let snapped = false;
    const out = pages.map((page) => {
      let pageChanged = false;
      const blocks = page.blocks.map((block) => {
        if (block.groupId || !this.snapToGrid) return block;
        const prev = prevByName.get(block.name);
        const xMoved = !prev || Math.abs(block.position.x - prev.position.x) > 1e-6;
        const yMoved = !prev || Math.abs(block.position.y - prev.position.y) > 1e-6;
        const wResized = !prev || Math.abs(block.width - prev.width) > 1e-6;
        const hResized = !prev || Math.abs(block.height - prev.height) > 1e-6;
        if (!xMoved && !yMoved && !wResized && !hResized) return block;

        const nextWidth = wResized ? Math.max(1, snapMm(block.width)) : block.width;
        const nextHeight = hResized ? Math.max(1, snapMm(block.height)) : block.height;
        const maxX = Math.max(0, page.width - nextWidth);
        const maxY = Math.max(0, page.height - nextHeight);
        const rawSnappedX = snapMm(block.position.x);
        const rawSnappedY = snapMm(block.position.y);
        const nextX = xMoved ? (rawSnappedX <= maxX ? Math.max(0, rawSnappedX) : Math.floor(maxX)) : block.position.x;
        const nextY = yMoved ? (rawSnappedY <= maxY ? Math.max(0, rawSnappedY) : Math.floor(maxY)) : block.position.y;

        if (
          Math.abs(nextX - block.position.x) < 1e-6 &&
          Math.abs(nextY - block.position.y) < 1e-6 &&
          Math.abs(nextWidth - block.width) < 1e-6 &&
          Math.abs(nextHeight - block.height) < 1e-6
        ) {
          return block;
        }
        pageChanged = true;
        snapped = true;
        return {
          ...block,
          position: { x: nextX, y: nextY },
          width: nextWidth,
          height: nextHeight,
        } as Block;
      });
      return pageChanged ? { ...page, blocks } : page;
    });
    return { pages: snapped ? out : pages, snapped };
  }

  // ---- context menu & block actions ----

  private changeGroup(ungroup: boolean) {
    if (!this.designer) return;
    const selected = this.selectedBlocks();
    if (!selected.length || selected.some((s) => s.pageIndex !== selected[0].pageIndex)) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const blocks = selected.map((s) => pages[s.pageIndex].blocks[s.blockIndex]);
    if (!setGroup(blocks, ungroup ? undefined : crypto.randomUUID())) return;
    this.applySelection(pages, selected[0].pageIndex, blocks);
  }

  private applySelection(pages: AssetPage[], pageIndex: number, blocks: Block[]) {
    this.local = pages;
    this.syncLinksFromPages(pages);
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(blocks.map((b) => ({ name: b.name, pageIndex })));
    this.changed();
  }

  // The designer's shared selection frame intercepts double clicks. Edit the
  // targeted line in place without reducing the designer selection to one item.
  private editGroupedText(pageIndex: number, block: Block) {
    if (block.type !== "text") return;
    const node = this.stage.querySelector<HTMLElement>(`[title="${CSS.escape(block.name)}"]`);
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const input = document.createElement("textarea");
    input.value = block.content;
    input.setAttribute("aria-label", "Edit text");
    Object.assign(input.style, {
      position: "fixed",
      zIndex: "1000",
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${Math.max(26, rect.height)}px`,
      padding: "0",
      fontSize: `${(((block.fontSize * 25.4) / 72) * rect.width) / block.width}px`,
      textAlign: block.alignment,
      lineHeight: String(block.lineHeight),
      resize: "none",
      background: "var(--panel)",
      color: "var(--text)",
      border: "1px solid var(--handle)",
    });
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        input.value = block.content;
        input.blur();
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        input.blur();
      }
    };
    input.onblur = () => {
      input.remove();
      if (!this.designer || input.value === block.content) return;
      const pages = this.pagesOf(this.designer.getTemplate());
      const target = pages[pageIndex]?.blocks.find((b) => b.name === block.name);
      if (target?.type !== "text") return;
      target.content = input.value;
      this.applySelection(pages, pageIndex, expandGroups(pages[pageIndex].blocks, [target]));
    };
    this.stage.append(input);
    input.focus();
    input.select();
  }

  private selectedBlocks(): Array<{ pageIndex: number; block: Block; blockIndex: number }> {
    if (!this.designer) return [];
    const selected = this.designer.getSelectedSchemas();
    if (selected.length === 0) return [];
    const pages = this.pagesOf(this.designer.getTemplate());
    const seen = new Set<string>();
    const out: Array<{ pageIndex: number; block: Block; blockIndex: number }> = [];
    for (const item of selected) {
      const key = `${item.pageIndex}:${item.name}`;
      if (seen.has(key)) continue;
      const page = pages[item.pageIndex];
      if (!page) continue;
      const blockIndex = page.blocks.findIndex((b) => b.name === item.name);
      if (blockIndex < 0) continue;
      seen.add(key);
      out.push({ pageIndex: item.pageIndex, block: page.blocks[blockIndex]!, blockIndex });
    }
    for (const [pageIndex, page] of pages.entries()) {
      const groups = new Set(out.filter((s) => s.pageIndex === pageIndex).map((s) => s.block.groupId));
      page.blocks.forEach((block, blockIndex) => {
        if (block.groupId && groups.has(block.groupId) && !seen.has(`${pageIndex}:${block.name}`))
          out.push({ pageIndex, blockIndex, block });
      });
    }
    return out;
  }

  private selectedBlock(): { pageIndex: number; block: Block } | undefined {
    const first = this.selectedBlocks()[0];
    return first ? { pageIndex: first.pageIndex, block: first.block } : undefined;
  }

  private openSidebar(pageIndex?: number, name?: string) {
    if (!this.designer) return;
    this.sidebarOpen = true;
    this.designer.updateOptions({ sidebarOpen: true });
    if (name !== undefined && pageIndex !== undefined) {
      this.designer.selectSchemas(name, { pageIndex, scroll: false });
    }
    this.scheduleBarcodeSidebarSync();
  }

  private copyBlock(pageIndex: number, name: string) {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const block = pages[pageIndex]?.blocks.find((item) => item.name === name);
    if (!block) return;
    this.clipboard = structuredClone(block);
    this.setStatus("Copied");
  }

  private duplicateBlock(pageIndex: number, name: string) {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    const block = page?.blocks.find((item) => item.name === name);
    if (!page || !block) return;
    const position = this.snapToGrid
      ? snapPosition(block.position.x + 8, block.position.y + 8, block.width, block.height, page)
      : clampPosition(block.position.x + 8, block.position.y + 8, block.width, block.height, page);
    const copy = { ...structuredClone(block), name: this.nextNameIn(pages, pageIndex + 1), position } as Block;
    pages[pageIndex] = { ...page, blocks: [...page.blocks, copy] };
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(copy.name, pageIndex);
    this.changed();
  }

  private duplicateSelectedBlocks() {
    if (!this.designer) return;
    const selected = this.selectedBlocks();
    if (selected.length === 0) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const created: Array<{ name: string; pageIndex: number }> = [];
    const copies: Block[] = [];
    const offsets = pages.map((page, i) => {
      const boxes = selected.filter((s) => s.pageIndex === i).map((s) => ({ ...s.block, ...s.block.position }));
      return boxes.length ? translation(boxes, page, 8, 8) : { dx: 0, dy: 0 };
    });
    for (const item of selected) {
      const page = pages[item.pageIndex];
      const block = page?.blocks.find((b) => b.name === item.block.name);
      if (!page || !block) continue;
      const position = this.snapToGrid
        ? snapPosition(block.position.x + 8, block.position.y + 8, block.width, block.height, page)
        : clampPosition(block.position.x + 8, block.position.y + 8, block.width, block.height, page);
      const name = this.nextNameIn(pages, item.pageIndex + 1);
      const copy = { ...structuredClone(block), name, position } as Block;
      if (block.groupId) {
        const { dx, dy } = offsets[item.pageIndex];
        copy.position = { x: block.position.x + dx, y: block.position.y + dy };
      }
      copies.push(copy);
      pages[item.pageIndex] = { ...page, blocks: [...page.blocks, copy] };
      created.push({ name, pageIndex: item.pageIndex });
    }
    if (created.length === 0) return;
    freshGroups(copies, () => crypto.randomUUID());
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, created[0]!.pageIndex);
    this.selectAfterUpdate(created, created[0]!.pageIndex);
    this.changed();
  }

  private pasteBlock(target?: { pageIndex: number; x?: number; y?: number }) {
    if (!this.designer || !this.clipboard) return;
    const pageIndex = target?.pageIndex ?? this.designer.getPageCursor();
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const base = structuredClone(this.clipboard);
    delete base.groupId;
    const rawX = target?.x !== undefined ? target.x - base.width / 2 : base.position.x + 8;
    const rawY = target?.y !== undefined ? target.y - base.height / 2 : base.position.y + 8;
    const position = this.snapToGrid
      ? snapPosition(rawX, rawY, base.width, base.height, page)
      : clampPosition(rawX, rawY, base.width, base.height, page);
    const pasted = { ...base, name: this.nextNameIn(pages, pageIndex + 1), position } as Block;
    pages[pageIndex] = { ...page, blocks: [...page.blocks, pasted] };
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(pasted.name, pageIndex);
    this.changed();
  }

  private moveBlockLayer(pageIndex: number, name: string, direction: "front" | "forward" | "backward" | "back") {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const blocks = [...page.blocks];
    const index = blocks.findIndex((item) => item.name === name);
    if (index < 0) return;
    const targetIndex =
      direction === "front"
        ? blocks.length - 1
        : direction === "back"
          ? 0
          : direction === "forward"
            ? Math.min(blocks.length - 1, index + 1)
            : Math.max(0, index - 1);
    if (targetIndex === index) return;
    const [item] = blocks.splice(index, 1);
    blocks.splice(targetIndex, 0, item!);
    pages[pageIndex] = { ...page, blocks };
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(name, pageIndex);
    this.changed();
  }

  private alignBlock(pageIndex: number, name: string, align: "left" | "center-h" | "right" | "center-v") {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const index = page.blocks.findIndex((item) => item.name === name);
    if (index < 0) return;
    const block = page.blocks[index]!;
    const nextPos = { ...block.position };
    if (align === "left") nextPos.x = 0;
    else if (align === "center-h") nextPos.x = roundMm(Math.max(0, (page.width - block.width) / 2));
    else if (align === "right") nextPos.x = roundMm(Math.max(0, page.width - block.width));
    else nextPos.y = roundMm(Math.max(0, (page.height - block.height) / 2));
    const blocks = [...page.blocks];
    blocks[index] = { ...block, position: nextPos } as Block;
    pages[pageIndex] = { ...page, blocks };
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(name, pageIndex);
    this.changed();
  }

  private alignSelectedBlocks(alignment: BlockAlignment) {
    if (!this.designer) return;
    const selected = this.selectedBlocks();
    if (selected.length < 2) return;
    const pageIndices = new Set(selected.map((s) => s.pageIndex));
    if (pageIndices.size !== 1) return;
    const pageIndex = selected[0]!.pageIndex;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const selectedNames = new Set(selected.map((s) => s.block.name));
    const targetBlocks = page.blocks.filter((b) => selectedNames.has(b.name));
    if (targetBlocks.length < 2) return;

    const minX = Math.min(...targetBlocks.map((b) => b.position.x));
    const maxX = Math.max(...targetBlocks.map((b) => b.position.x + b.width));
    const minY = Math.min(...targetBlocks.map((b) => b.position.y));
    const maxY = Math.max(...targetBlocks.map((b) => b.position.y + b.height));
    const centerX = (minX + maxX) / 2;
    const middleY = (minY + maxY) / 2;

    const blocks = page.blocks.map((b) => {
      if (!selectedNames.has(b.name)) return b;
      let nx = b.position.x;
      let ny = b.position.y;
      switch (alignment) {
        case "left":
          nx = roundMm(minX);
          break;
        case "center":
          nx = roundMm(centerX - b.width / 2);
          break;
        case "right":
          nx = roundMm(maxX - b.width);
          break;
        case "top":
          ny = roundMm(minY);
          break;
        case "middle":
          ny = roundMm(middleY - b.height / 2);
          break;
        case "bottom":
          ny = roundMm(maxY - b.height);
          break;
      }
      return { ...b, position: { x: nx, y: ny } } as Block;
    });

    pages[pageIndex] = { ...page, blocks };
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(
      targetBlocks.map((b) => ({ name: b.name, pageIndex })),
      pageIndex,
    );
    this.changed();
  }

  private distributeSelectedBlocks(axis: DistributeAxis) {
    if (!this.designer) return;
    const selected = this.selectedBlocks();
    if (selected.length < 3) return;
    const pageIndices = new Set(selected.map((s) => s.pageIndex));
    if (pageIndices.size !== 1) return;
    const pageIndex = selected[0]!.pageIndex;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const selectedNames = new Set(selected.map((s) => s.block.name));
    const targetBlocks = page.blocks.filter((b) => selectedNames.has(b.name));
    if (targetBlocks.length < 3) return;

    const sorted = [...targetBlocks].sort((a, b) =>
      axis === "horizontal" ? a.position.x - b.position.x : a.position.y - b.position.y,
    );
    const nextPositions = new Map<string, { x: number; y: number }>();

    if (axis === "horizontal") {
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      const totalSpan = last.position.x + last.width - first.position.x;
      const totalWidths = sorted.reduce((sum, b) => sum + b.width, 0);
      const gap = (totalSpan - totalWidths) / (sorted.length - 1);
      let cursor = first.position.x;
      for (let i = 0; i < sorted.length; i++) {
        const b = sorted[i]!;
        const nx = i === 0 ? first.position.x : i === sorted.length - 1 ? last.position.x : roundMm(cursor);
        nextPositions.set(b.name, { x: nx, y: b.position.y });
        cursor = nx + b.width + gap;
      }
    } else {
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      const totalSpan = last.position.y + last.height - first.position.y;
      const totalHeights = sorted.reduce((sum, b) => sum + b.height, 0);
      const gap = (totalSpan - totalHeights) / (sorted.length - 1);
      let cursor = first.position.y;
      for (let i = 0; i < sorted.length; i++) {
        const b = sorted[i]!;
        const ny = i === 0 ? first.position.y : i === sorted.length - 1 ? last.position.y : roundMm(cursor);
        nextPositions.set(b.name, { x: b.position.x, y: ny });
        cursor = ny + b.height + gap;
      }
    }

    const blocks = page.blocks.map((b) => {
      const pos = nextPositions.get(b.name);
      return pos ? ({ ...b, position: pos } as Block) : b;
    });

    pages[pageIndex] = { ...page, blocks };
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.selectAfterUpdate(
      sorted.map((b) => ({ name: b.name, pageIndex })),
      pageIndex,
    );
    this.changed();
  }

  private deleteBlock(pageIndex: number, name: string) {
    if (!this.designer) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[pageIndex];
    if (!page) return;
    const blocks = page.blocks.filter((item) => item.name !== name);
    if (blocks.length === page.blocks.length) return;
    pages[pageIndex] = { ...page, blocks };
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, pageIndex);
    this.changed();
  }

  private deleteSelectedBlocks() {
    if (!this.designer) return;
    const selected = this.selectedBlocks();
    if (selected.length === 0) return;
    const pages = this.pagesOf(this.designer.getTemplate());
    const byPage = new Map<number, Set<string>>();
    for (const item of selected) {
      let set = byPage.get(item.pageIndex);
      if (!set) {
        set = new Set();
        byPage.set(item.pageIndex, set);
      }
      set.add(item.block.name);
    }
    let deletedAny = false;
    for (const [pageIndex, names] of byPage) {
      const page = pages[pageIndex];
      if (!page) continue;
      const blocks = page.blocks.filter((item) => !names.has(item.name));
      if (blocks.length !== page.blocks.length) {
        pages[pageIndex] = { ...page, blocks };
        deletedAny = true;
      }
    }
    if (!deletedAny) return;
    this.syncLinksFromPages(pages);
    this.local = pages;
    this.record();
    this.show(pages, selected[0]!.pageIndex);
    this.changed();
  }

  private resolveCanvasHit(event: MouseEvent, allowCanvasInput = false): {
    pageIndex: number;
    mmX?: number;
    mmY?: number;
    block?: Block;
    blockIndex: number;
  } | null {
    if (!this.designer) return null;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        ".pdfme-ui-control-bar, .pdfme-designer-delete-button, .ant-popover, .ant-modal, .ant-select-dropdown, .ant-dropdown, .ctx-menu",
      )
    ) {
      return null;
    }
    const canvas = target?.closest(".pdfme-designer-canvas");
    if (!canvas) return null;
    if (!allowCanvasInput) {
      if (isTextInputTarget(target) || isTextInputTarget(document.activeElement)) return null;
    } else {
      if (isTextInputTarget(target) && !canvas.contains(target)) return null;
      const active = document.activeElement;
      if (isTextInputTarget(active) && !canvas.contains(active)) return null;
    }
    const paperRoot = Array.from(canvas.children).find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement &&
        !node.classList.contains("pdfme-selecto") &&
        (node.style.transformOrigin === "left top" ||
          node.style.transformOrigin === "top left" ||
          node.style.transform.startsWith("scale(")),
    );
    const pages = this.pagesOf(this.designer.getTemplate());
    if (!paperRoot) {
      return { pageIndex: this.designer.getPageCursor(), blockIndex: -1 };
    }
    const pageDivs = Array.from(paperRoot.children).filter((node): node is HTMLElement => node instanceof HTMLElement);
    for (let pageIndex = 0; pageIndex < Math.min(pageDivs.length, pages.length); pageIndex++) {
      const rect = pageDivs[pageIndex]!.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        continue;
      }
      const page = pages[pageIndex]!;
      const mmX = roundMm(((event.clientX - rect.left) / Math.max(1, rect.width)) * page.width);
      const mmY = roundMm(((event.clientY - rect.top) / Math.max(1, rect.height)) * page.height);
      const onMoveable = Boolean(target?.closest(".moveable-control-box, .moveable-area"));
      if (onMoveable) {
        const selectedOnPage = this.selectedBlocks().filter((s) => s.pageIndex === pageIndex);
        if (selectedOnPage.length > 0) {
          const underPointer = [...selectedOnPage]
            .sort((a, b) => b.blockIndex - a.blockIndex)
            .find((s) => pointInBlock(mmX, mmY, s.block));
          const chosen = underPointer ?? selectedOnPage[0]!;
          return { pageIndex, mmX, mmY, block: chosen.block, blockIndex: chosen.blockIndex };
        }
      }
      for (let i = page.blocks.length - 1; i >= 0; i--) {
        const block = page.blocks[i]!;
        if (pointInBlock(mmX, mmY, block)) {
          return { pageIndex, mmX, mmY, block, blockIndex: i };
        }
      }
      return { pageIndex, mmX, mmY, blockIndex: -1 };
    }
    return { pageIndex: this.designer.getPageCursor(), blockIndex: -1 };
  }

  private onStageDoubleClick(event: MouseEvent) {
    if (!this.designer || this.isModalOpen()) return;
    const hit = this.resolveCanvasHit(event, true);
    if (hit?.block?.groupId && hit.block.type === "text" && !isTextInputTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      this.editGroupedText(hit.pageIndex, hit.block);
      return;
    }
    if (!hit?.block || !isBarcodeType(hit.block.type)) return;
    event.preventDefault();
    event.stopPropagation();
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.stage.contains(active) && isTextInputTarget(active)) {
      active.blur();
    }
    void this.editBarcodeBlock(hit.pageIndex, hit.block.name);
  }

  private onContextMenu(event: MouseEvent) {
    if (!this.designer) return;
    const hit = this.resolveCanvasHit(event);
    if (!hit) return;
    event.preventDefault();
    this.closeInsertMenu();

    const mod = modKeyLabel();
    const pages = this.pagesOf(this.designer.getTemplate());
    const page = pages[hit.pageIndex];
    if (!page) return;

    if (hit.block) {
      const block = hit.block;
      let selectedBlocks = this.selectedBlocks();
      if (block.groupId && !selectedBlocks.some((s) => s.block.name === block.name)) {
        selectedBlocks = page.blocks.flatMap((b, blockIndex) =>
          b.groupId === block.groupId ? [{ block: b, blockIndex, pageIndex: hit.pageIndex }] : [],
        );
        this.designer.selectSchemas(
          selectedBlocks.map((s) => s.block.name),
          { pageIndex: hit.pageIndex, scroll: false },
        );
      }
      const inMultiSelection =
        selectedBlocks.length > 1 &&
        selectedBlocks.some((s) => s.pageIndex === hit.pageIndex && s.block.name === block.name);

      if (inMultiSelection) {
        const samePage = new Set(selectedBlocks.map((s) => s.pageIndex)).size === 1;
        const items: ContextMenuItem[] = [{ kind: "label", text: `${selectedBlocks.length} blocks selected` }];
        if (samePage) {
          items.push(
            ...groupingActions(
              selectedBlocks.map((s) => s.block),
              (u) => this.changeGroup(u),
            ),
          );
          items.push(
            { kind: "item", id: "align-left", label: "Align left", action: () => this.alignSelectedBlocks("left") },
            { kind: "item", id: "align-center", label: "Align center", action: () => this.alignSelectedBlocks("center") },
            { kind: "item", id: "align-right", label: "Align right", action: () => this.alignSelectedBlocks("right") },
            { kind: "item", id: "align-top", label: "Align top", action: () => this.alignSelectedBlocks("top") },
            { kind: "item", id: "align-middle", label: "Align middle", action: () => this.alignSelectedBlocks("middle") },
            { kind: "item", id: "align-bottom", label: "Align bottom", action: () => this.alignSelectedBlocks("bottom") },
          );
          if (selectedBlocks.length >= 3) {
            items.push(
              { kind: "separator" },
              { kind: "item", id: "distribute-h", label: "Distribute horizontally", action: () => this.distributeSelectedBlocks("horizontal") },
              { kind: "item", id: "distribute-v", label: "Distribute vertically", action: () => this.distributeSelectedBlocks("vertical") },
            );
          }
        }
        items.push(
          { kind: "separator" },
          { kind: "item", id: "duplicate-selected", label: "Duplicate selected", shortcut: `${mod}D`, action: () => this.duplicateSelectedBlocks() },
          { kind: "item", id: "delete-selected", label: "Delete selected", shortcut: "Del", danger: true, action: () => this.deleteSelectedBlocks() },
        );
        showContextMenu(event.clientX, event.clientY, items);
        return;
      }

      const selected = this.designer.getSelectedSchemas();
      if (selected.length !== 1 || selected[0]!.name !== block.name || selected[0]!.pageIndex !== hit.pageIndex) {
        this.designer.selectSchemas(block.name, { pageIndex: hit.pageIndex, scroll: false });
      }
      const isTop = hit.blockIndex >= page.blocks.length - 1;
      const isBottom = hit.blockIndex <= 0;
      const kind = blockKindLabel(block.type);
      const hasLink = Boolean(
        (typeof block.link === "string" && block.link.trim()) || this.linkByBlockName.get(block.name),
      );
      const items: ContextMenuItem[] = [{ kind: "label", text: `${kind} · ${block.name}` }];
      if (block.groupId) items.push(...groupingActions([block], (u) => this.changeGroup(u)));
      if (isBarcodeType(block.type)) {
        items.push({
          kind: "item",
          id: "edit-barcode",
          label: "Edit QR / Barcode value…",
          action: () => void this.editBarcodeBlock(hit.pageIndex, block.name),
        });
      }
      items.push(
        { kind: "item", id: "copy", label: "Copy", shortcut: `${mod}C`, action: () => this.copyBlock(hit.pageIndex, block.name) },
        { kind: "item", id: "duplicate", label: "Duplicate", shortcut: `${mod}D`, action: () => this.duplicateBlock(hit.pageIndex, block.name) },
      );
      if (this.clipboard) {
        items.push({
          kind: "item",
          id: "paste",
          label: "Paste here",
          shortcut: `${mod}V`,
          action: () => this.pasteBlock({ pageIndex: hit.pageIndex, x: hit.mmX, y: hit.mmY }),
        });
      }
      items.push(
        { kind: "separator" },
        { kind: "item", id: "bring-front", label: "Bring to front", shortcut: `${mod}⇧]`, disabled: isTop, action: () => this.moveBlockLayer(hit.pageIndex, block.name, "front") },
        { kind: "item", id: "bring-forward", label: "Bring forward", shortcut: `${mod}]`, disabled: isTop, action: () => this.moveBlockLayer(hit.pageIndex, block.name, "forward") },
        { kind: "item", id: "send-backward", label: "Send backward", shortcut: `${mod}[`, disabled: isBottom, action: () => this.moveBlockLayer(hit.pageIndex, block.name, "backward") },
        { kind: "item", id: "send-back", label: "Send to back", shortcut: `${mod}⇧[`, disabled: isBottom, action: () => this.moveBlockLayer(hit.pageIndex, block.name, "back") },
        { kind: "separator" },
        { kind: "item", id: "align-left", label: "Align left", action: () => this.alignBlock(hit.pageIndex, block.name, "left") },
        { kind: "item", id: "center-h", label: "Center horizontally", action: () => this.alignBlock(hit.pageIndex, block.name, "center-h") },
        { kind: "item", id: "align-right", label: "Align right", action: () => this.alignBlock(hit.pageIndex, block.name, "right") },
        { kind: "item", id: "center-v", label: "Center vertically", action: () => this.alignBlock(hit.pageIndex, block.name, "center-v") },
        { kind: "separator" },
        { kind: "item", id: "link", label: hasLink ? "Edit link…" : "Add link…", action: () => this.openLinkModal(hit.pageIndex, block.name) },
        { kind: "item", id: "props", label: "Block settings", primary: true, action: () => this.openSidebar(hit.pageIndex, block.name) },
        { kind: "item", id: "delete", label: "Delete", shortcut: "Del", danger: true, action: () => this.deleteBlock(hit.pageIndex, block.name) },
      );
      showContextMenu(event.clientX, event.clientY, items);
      return;
    }

    if (this.designer.getSelectedSchemas().length > 0) {
      this.designer.selectSchemas([], { pageIndex: hit.pageIndex, scroll: false });
    }
    const at = hit.mmX !== undefined && hit.mmY !== undefined ? { x: hit.mmX, y: hit.mmY, pageIndex: hit.pageIndex } : undefined;
    const items: ContextMenuItem[] = [
      { kind: "label", text: `Page ${hit.pageIndex + 1} · Content` },
      { kind: "item", id: "add-text", label: at ? "Add text here" : "Add text", action: () => this.insertBlockByType("text", at) },
      { kind: "item", id: "add-image", label: at ? "Add image here…" : "Add image…", action: () => this.insertBlockByType("image", at) },
      { kind: "item", id: "add-table", label: at ? "Add table here" : "Add table", action: () => this.insertBlockByType("table", at) },
      { kind: "item", id: "add-svg", label: at ? "Add SVG graphic here…" : "Add SVG graphic…", action: () => this.insertBlockByType("svg", at) },
      { kind: "separator" },
      { kind: "label", text: "Shapes" },
      { kind: "item", id: "add-rect", label: at ? "Add rectangle here" : "Add rectangle", action: () => this.insertBlockByType("rectangle", at) },
      { kind: "item", id: "add-ellipse", label: at ? "Add ellipse here" : "Add ellipse", action: () => this.insertBlockByType("ellipse", at) },
      { kind: "item", id: "add-line", label: at ? "Add line here" : "Add line", action: () => this.insertBlockByType("line", at) },
      { kind: "separator" },
      { kind: "label", text: "Forms & Fields" },
      { kind: "item", id: "add-checkbox", label: at ? "Add checkbox here" : "Add checkbox", action: () => this.insertBlockByType("checkbox", at) },
      { kind: "item", id: "add-radio", label: at ? "Add radio button here" : "Add radio button", action: () => this.insertBlockByType("radioGroup", at) },
      { kind: "item", id: "add-date", label: at ? "Add date here" : "Add date", action: () => this.insertBlockByType("date", at) },
      { kind: "item", id: "add-time", label: at ? "Add time here" : "Add time", action: () => this.insertBlockByType("time", at) },
      { kind: "separator" },
      { kind: "label", text: "Barcodes" },
      { kind: "item", id: "add-qrcode", label: at ? "Add QR code here" : "Add QR code", action: () => this.insertBlockByType("qrcode", at) },
      { kind: "item", id: "add-code128", label: at ? "Add Code 128 here" : "Add Code 128", action: () => this.insertBlockByType("code128", at) },
      { kind: "item", id: "add-ean13", label: at ? "Add EAN-13 here" : "Add EAN-13", action: () => this.insertBlockByType("ean13", at) },
      { kind: "item", id: "add-code39", label: at ? "Add Code 39 here" : "Add Code 39", action: () => this.insertBlockByType("code39", at) },
      { kind: "item", id: "add-upca", label: at ? "Add UPC-A here" : "Add UPC-A", action: () => this.insertBlockByType("upca", at) },
      { kind: "item", id: "add-pdf417", label: at ? "Add PDF417 here" : "Add PDF417", action: () => this.insertBlockByType("pdf417", at) },
    ];
    if (this.clipboard) {
      items.push(
        { kind: "separator" },
        { kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteBlock(at ?? { pageIndex: hit.pageIndex }) },
      );
    }
    items.push(
      { kind: "separator" },
      { kind: "item", id: "undo", label: "Undo", shortcut: `${mod}Z`, disabled: this.cursor <= 0, action: () => this.step(-1) },
      { kind: "item", id: "redo", label: "Redo", shortcut: `${mod}⇧Z`, disabled: this.cursor >= this.history.length - 1, action: () => this.step(1) },
      { kind: "separator" },
      { kind: "item", id: "props", label: "Properties", action: () => this.openSidebar() },
    );
    showContextMenu(event.clientX, event.clientY, items);
  }

  // ---- download ----

  private async download(clean = false) {
    if (!this.designer) return;
    if (this.blocked) {
      this.setStatus(this.blocked.message);
      return;
    }
    this.setStatus(clean ? "Preparing clean PDF…" : "Preparing PDF…");
    // The export is built from the server's copy, so it has to have our edits.
    await this.flush();
    if (this.hasUnsaved()) {
      this.setStatus(SYNC_COPY.saveTryAgain);
      return;
    }
    const opened = await this.host.openUrl(this.url(clean ? "/export.pdf?clean=1" : "/export.pdf"));
    this.setStatus(opened ? "Saved" : "Host blocked the download link · ask the chat for the file");
  }

  // ---- layout ----

  /** Open the property panel when there is room for it (the user can still toggle it) and size it to the viewport. */
  private syncSidebar() {
    if (!this.designer) return;
    const width = this.stage.clientWidth;
    if (width <= 0) return;
    const crossed = (this.lastStageWidth >= SIDEBAR_MIN_WIDTH) !== (width >= SIDEBAR_MIN_WIDTH);
    this.lastStageWidth = width;
    const nextRightWidth = rightSidebarWidthFor(width);
    const updates: { sidebarOpen?: boolean; rightSidebarWidth?: number } = {};
    if (crossed) {
      this.sidebarOpen = width >= SIDEBAR_MIN_WIDTH;
      updates.sidebarOpen = this.sidebarOpen;
    }
    if (nextRightWidth !== this.rightSidebarWidth) {
      this.rightSidebarWidth = nextRightWidth;
      updates.rightSidebarWidth = nextRightWidth;
    }
    if (updates.sidebarOpen !== undefined || updates.rightSidebarWidth !== undefined) {
      this.designer.updateOptions(updates);
    }
  }
}

function namesOf(pages: AssetPage[]): Set<string> {
  return new Set(pages.flatMap((page) => page.blocks.map((block) => block.name)));
}

/**
 * Block names must be unique in the whole document. Names the server already
 * has are never touched; a later block that reuses a name (a copy the user
 * made) becomes `p{page}-u{n}`.
 */
export function withUniqueNames(pages: AssetPage[], known: Set<string>): { pages: AssetPage[]; renamed: boolean } {
  const used = new Set<string>();
  // Existing blocks keep their names first, wherever they sit in the list.
  for (const page of pages) {
    for (const block of page.blocks) if (known.has(block.name)) used.add(block.name);
  }
  const claimed = new Set<string>();
  let renamed = false;
  const out = pages.map((page, pageIndex) => ({
    ...page,
    blocks: page.blocks.map((block) => {
      const owner = known.has(block.name) ? !claimed.has(block.name) : !!block.name && !used.has(block.name);
      if (owner) {
        claimed.add(block.name);
        used.add(block.name);
        return block;
      }
      let n = 1;
      while (used.has(`p${pageIndex + 1}-u${n}`)) n++;
      const name = `p${pageIndex + 1}-u${n}`;
      used.add(name);
      renamed = true;
      return { ...block, name };
    }),
  }));
  return { pages: renamed ? out : pages, renamed };
}

function roundMm(value: number): number {
  return Math.round(value * 10) / 10;
}

function snapMm(value: number): number {
  return Math.round(value);
}

function clampPosition(x: number, y: number, width: number, height: number, page: AssetPage): { x: number; y: number } {
  const maxX = Math.max(0, page.width - width);
  const maxY = Math.max(0, page.height - height);
  return {
    x: roundMm(Math.max(0, Math.min(x, maxX))),
    y: roundMm(Math.max(0, Math.min(y, maxY))),
  };
}

function snapPosition(x: number, y: number, width: number, height: number, page: AssetPage): { x: number; y: number } {
  const maxX = Math.max(0, page.width - width);
  const maxY = Math.max(0, page.height - height);
  const sx = snapMm(x);
  const sy = snapMm(y);
  return {
    x: sx <= maxX ? Math.max(0, sx) : Math.floor(maxX),
    y: sy <= maxY ? Math.max(0, sy) : Math.floor(maxY),
  };
}

function pointInBlock(mmX: number, mmY: number, block: Block): boolean {
  const cx = block.position.x + block.width / 2;
  const cy = block.position.y + block.height / 2;
  let dx = mmX - cx;
  let dy = mmY - cy;
  if (block.rotate) {
    const rad = (-block.rotate * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    dx = rx;
    dy = ry;
  }
  return Math.abs(dx) <= block.width / 2 && Math.abs(dy) <= block.height / 2;
}
