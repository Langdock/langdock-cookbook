import { bounds, freshGroups, removeSelection, setGroup, translation, visibleSelection } from "./grouping.ts";
import { paragraphAt } from "./paragraph-detect.ts";
import { pageAppearance } from "./paragraph-appearance.ts";
import {
  BARCODE_DEFAULT_SIZES,
  BARCODE_DEFAULT_VALUES,
  BARCODE_FORMAT_LABELS,
  BARCODE_FORMATS,
  renderBarcodeSvg,
  validateBarcodeValue,
  type BarcodeFormat,
} from "./barcode.ts";
import { cssColorToHex } from "./color.ts";
import {
  closeActiveColorPopover,
  createColorControl,
  extractDocumentColors,
  hasOpenColorPopoverInside,
  rgbToHex,
  type ColorControl,
} from "./color-picker.ts";
import {
  groupingActions,
  closeContextMenu,
  isTextInputTarget,
  modKeyLabel,
  showContextMenu,
  type ContextMenuItem,
} from "./context-menu.ts";
import {
  openBarcodeModal,
  openCropModal,
  openHeaderFooterModal,
  openLinkModal,
  openMetadataModal,
} from "./doc-dialogs.ts";
import { bitmapScaleFor, PdfSource, toPngDataUrl } from "./pdf-render.ts";
import type { PageBitmap, TextItem } from "./pdf-render.ts";
import type { ModelContextSelection } from "./model-context.ts";
import { requestSignature } from "./signature.ts";
import { rebasePdfHistory, SYNC_COPY } from "./sync-merge.ts";
import {
  TOUCHUP_DEFAULT_FONT_FAMILY,
  TOUCHUP_FONT_FAMILIES,
  normalizeTouchUpFontFamily,
  parseBundledFontKey,
  touchUpCssFontFamily,
} from "./touchup-fonts.ts";
import type { Component, HeaderFooterConfig, Page, PdfDoc, Point, WatermarkConfig } from "./types.ts";
import { blankPage, clampComponent, defaultComponent, rotatedSize, uid } from "./types.ts";
import "./editor.css";

export type Tool =
  | "select"
  | "text"
  | "image"
  | "rect"
  | "highlight"
  | "whiteout"
  | "edittext"
  | "sign"
  | "arrow"
  | "pen"
  | "stamp"
  | "barcode";
type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/** Document-level actions the editor delegates to whoever owns the server connection. */
export type DocAction =
  | { kind: "split"; afterPage: number }
  | { kind: "merge" }
  | { kind: "compress"; level: "light" | "medium" | "strong" };

const HANDLES: Handle[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const GRID = 4;
const DRAG_THRESHOLD = 4;
const SIGNATURE_WIDTH = 180;
/** Gap between pages in stage (unscaled) units — matches `#pages` CSS gap. */
const PAGE_GAP = 24;
const TOOL_KEYS: Record<string, Tool> = {
  v: "select",
  t: "text",
  i: "image",
  r: "rect",
  h: "highlight",
  w: "whiteout",
  e: "edittext",
  s: "sign",
  a: "arrow",
  p: "pen",
  m: "stamp",
  b: "barcode",
};
const BARCODE_1D_FORMATS = new Set<BarcodeFormat>(["code128", "ean13", "code39", "upca"]);
function isLinearBarcodeFormat(format: BarcodeFormat): boolean {
  return BARCODE_1D_FORMATS.has(format);
}
const DEFAULT_WATERMARK = {
  opacity: 0.18,
  fontSize: 48,
  color: "#64748b",
  angle: -35,
} as const;

const STAMP_PRESETS: Record<string, { name: string; text?: string; color: string; background: string; width: number }> = {
  APPROVED: {
    name: "Stamp: APPROVED",
    text: "APPROVED",
    color: "#15803d",
    background: "rgba(21, 128, 61, 0.08)",
    width: 140,
  },
  CONFIDENTIAL: {
    name: "Stamp: CONFIDENTIAL",
    text: "CONFIDENTIAL",
    color: "#b91c1c",
    background: "rgba(185, 28, 28, 0.08)",
    width: 168,
  },
  DRAFT: {
    name: "Stamp: DRAFT",
    text: "DRAFT",
    color: "#b45309",
    background: "rgba(180, 83, 9, 0.08)",
    width: 120,
  },
  REVIEWED: {
    name: "Stamp: REVIEWED",
    text: "REVIEWED",
    color: "#2563eb",
    background: "rgba(37, 99, 235, 0.08)",
    width: 136,
  },
  URGENT: {
    name: "Stamp: URGENT",
    text: "URGENT",
    color: "#dc2626",
    background: "rgba(220, 38, 38, 0.08)",
    width: 120,
  },
  FINAL: {
    name: "Stamp: FINAL",
    text: "FINAL",
    color: "#15803d",
    background: "rgba(21, 128, 61, 0.08)",
    width: 112,
  },
  CHECK: {
    name: "Stamp: ✓ APPROVED",
    text: "✓ APPROVED",
    color: "#15803d",
    background: "rgba(21, 128, 61, 0.08)",
    width: 152,
  },
  CROSS: {
    name: "Stamp: ✕ REJECTED",
    text: "✕ REJECTED",
    color: "#b91c1c",
    background: "rgba(185, 28, 28, 0.08)",
    width: 152,
  },
  DATE: {
    name: "Stamp: Date",
    color: "#334155",
    background: "rgba(51, 65, 85, 0.08)",
    width: 136,
  },
};

type FindMatch = {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

const IS_MAC = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

function altLabel(key: string): string {
  return IS_MAC ? `⌥${key}` : `Alt+${key}`;
}

function snap(value: number, enabled: boolean): number {
  return enabled ? Math.round(value / GRID) * GRID : value;
}

const touchUpFontsLoaded = new Map<string, Promise<void>>();

function loadTouchUpFonts(base: string): Promise<void> {
  if (
    typeof FontFace === "undefined" ||
    typeof document === "undefined" ||
    !document.fonts ||
    typeof fetch !== "function"
  ) {
    return Promise.resolve();
  }
  let pending = touchUpFontsLoaded.get(base);
  if (!pending) {
    pending = (async () => {
      const response = await fetch(`${base}/api/fonts`);
      if (!response.ok) throw new Error(`Fonts failed to load (${response.status})`);
      const { fonts: list } = (await response.json()) as { fonts: Array<{ key: string; url: string }> };
      await Promise.all(
        list.map(async (font) => {
          const parsed = parseBundledFontKey(font.key);
          if (!parsed) return;
          const file = await fetch(new URL(font.url, `${base}/`));
          if (!file.ok) throw new Error(`Font ${font.key} failed to load (${file.status})`);
          const data = await file.arrayBuffer();
          const face = new FontFace(parsed.familyId, data, { weight: parsed.weight, style: parsed.style });
          await face.load();
          document.fonts.add(face);
        }),
      );
    })().catch(() => {
      touchUpFontsLoaded.delete(base);
    });
    touchUpFontsLoaded.set(base, pending);
  }
  return pending;
}

export class PdfEditor {
  doc: PdfDoc;
  pageIndex = 0;
  selectedId: string | null = null;
  selectedIds = new Set<string>();
  selectedPages = new Set<number>();
  tool: Tool = "select";
  zoom = 1;
  panX = 48;
  panY = 36;
  status = "Ready";
  onEditingFinished?: () => void;
  onChange: ((doc: PdfDoc) => void) | null = null;
  /** Split / merge / compress need the server; the host page handles them. */
  onAction: ((action: DocAction) => void) | null = null;
  /** Fires whenever the properties panel updates for the active selection/page. */
  onSelectionChange: ((selected: Component | undefined, pageIndex: number, tool: Tool) => void) | null = null;
  /** Opens the properties panel/drawer when requested from a context menu. */
  onOpenProps: (() => void) | null = null;
  onRequestForms: (() => void) | null = null;
  onRequestOcr: (() => void) | null = null;
  onDownloadRedacted: (() => void) | null = null;
  onExtractPages: ((pages: number[]) => void) | null = null;
  /** Whether plain wheel/trackpad scroll pans the canvas (off for inline cards). */
  wheelPans = true;

  private source: PdfSource | null = null;
  private clipboard: Component | null = null;
  private textItems = new Map<string, TextItem[]>();
  private sharpenTimer: number | undefined;
  private history: PdfDoc[] = [];
  private future: PdfDoc[] = [];
  private committed: PdfDoc;
  private editing = false;
  private spaceDown = false;
  private userZoomed = false;
  private pendingImageId: string | null = null;
  private lastClick: { id: string; at: number } | null = null;
  private findOpen = false;
  private findQuery = "";
  private findMatches: FindMatch[] = [];
  private findIndex = -1;
  private findSeq = 0;
  private textMeasureCtx: CanvasRenderingContext2D | null = null;
  private watermarkOpen = false;
  private watermarkDraft: WatermarkConfig | null | undefined = undefined;
  private watermarkColorControl: ColorControl | null = null;
  private eyedropper: { apply: (hex: string) => void; pill: HTMLElement } | null = null;
  private lastPropsCtx = "";
  private stampPickerOpen = false;
  private stampColorCustomized = false;
  private barcodeModalOpen = false;
  private docMenuOpen = false;
  private busyDocAction: "split" | "merge" | "compress" | null = null;
  private toolDefaults = {
    text: {
      fontSize: 18,
      fontWeight: "normal" as "normal" | "bold",
      fontFamily: TOUCHUP_DEFAULT_FONT_FAMILY,
      color: "#111827",
      textAlign: "left" as "left" | "center" | "right",
      opacity: 1,
      width: 220,
    },
    edittext: {
      fontFamily: TOUCHUP_DEFAULT_FONT_FAMILY,
      color: "#111827",
      fontWeight: "normal" as "normal" | "bold",
      opacity: 1,
    },
    image: { objectFit: "contain" as "contain" | "cover", opacity: 1, width: 220, height: 150 },
    rect: { fill: "transparent", fillEnabled: false, borderColor: "#2563eb", borderWidth: 2, borderRadius: 4, opacity: 1, width: 180, height: 110 },
    highlight: { fill: "#fef08a", opacity: 0.48, width: 210, height: 28 },
    whiteout: { fill: "#ffffff", opacity: 1, width: 190, height: 34 },
    arrow: { color: "#dc2626", strokeWidth: 3, arrowhead: true, opacity: 1 },
    pen: { color: "#111827", strokeWidth: 2.5, opacity: 1 },
    stamp: { preset: "APPROVED", color: "#15803d", opacity: 0.92 },
    barcode: {
      format: "qrcode" as BarcodeFormat,
      value: BARCODE_DEFAULT_VALUES.qrcode,
      color: "#111111",
      background: "#ffffff",
      includeText: true,
    },
  };
  private drag:
    | {
        kind: "move";
        startX: number;
        startY: number;
        origins: Map<string, Component>;
        primaryId: string;
        hadMulti: boolean;
        moved: boolean;
      }
    | { kind: "resize"; handle: Handle; startX: number; startY: number; origin: Component; moved: boolean }
    | { kind: "pan"; startX: number; startY: number; moved: boolean }
    | {
        kind: "marquee";
        pageIndex: number;
        startPt: Point;
        currentPt: Point;
        additive: boolean;
        baseIds: Set<string>;
        baseLines: Set<TextItem>;
        clickTextItem?: TextItem;
        moved: boolean;
      }
    | {
        kind: "draw";
        tool: "arrow" | "pen";
        pageIndex: number;
        id: string;
        rawPoints: Point[];
        moved: boolean;
      }
    | null = null;

  constructor(private readonly root: HTMLElement, doc: PdfDoc, options?: { serverBase?: string }) {
    this.doc = structuredClone(doc);
    this.committed = structuredClone(doc);
    this.bind();
    this.fit();
    this.render();
    if (options?.serverBase) {
      void this.loadFonts(options.serverBase);
    }
  }

  private async loadFonts(base: string) {
    await loadTouchUpFonts(base);
    if (this.editing || this.drag) return;
    if (this.doc.pages.some((p) => p.components.some((c) => c.type === "text"))) {
      this.render();
    }
  }

  setDoc(doc: PdfDoc, status = "Loaded") {
    closeContextMenu();
    closeActiveColorPopover(false);
    this.cancelEyedropper();
    this.finishTextEdit();
    this.drag = null;
    queueMicrotask(() => this.onEditingFinished?.());
    this.el("viewport").classList.remove("panning");
    this.doc = structuredClone(doc);
    this.committed = structuredClone(doc);
    this.pageIndex = 0;
    this.originals.clear();
    this.selectedId = null;
    this.selectedIds.clear();
    this.selectedPages.clear();
    this.history = [];
    this.future = [];
    this.status = status;
    this.userZoomed = false;
    this.findQuery = "";
    const findInput = this.optEl<HTMLInputElement>("find-input");
    if (findInput) findInput.value = "";
    this.closeFind(false);
    this.closeWatermarkPanel(false);
    this.closeStampPicker();
    this.closeDocMenu();
    this.render();
    this.fit();
  }

  getSource(): PdfSource | null {
    return this.source;
  }

  applyDocUpdate(fn: (doc: PdfDoc) => void, label: string) {
    fn(this.doc);
    this.commit(label);
  }

  highlightRect(pageIndex: number, rect: { x: number; y: number; width: number; height: number }) {
    if (pageIndex < 0 || pageIndex >= this.doc.pages.length) return;
    this.goToPage(pageIndex);
    const overlay = this.overlayNode(pageIndex);
    if (!overlay) return;
    const box = document.createElement("div");
    box.className = "find-match active";
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${Math.max(8, rect.width)}px`;
    box.style.height = `${Math.max(8, rect.height)}px`;
    overlay.append(box);
    window.setTimeout(() => box.remove(), 2200);
  }

  /** The original PDF bytes for `doc`; pages render from these. */
  async setSource(bytes: Uint8Array | null, beforeRender?: () => Promise<void>) {
    const id = this.doc.id;
    const source = bytes ? await PdfSource.load(bytes) : null;
    // Opening a large PDF can outlast the network update that requested it.
    if (beforeRender) await beforeRender();
    if (this.doc.id !== id) return;
    this.textItems.clear();
    this.source = source;
    this.render();
    if (this.source) void this.ensureTextItems();
    if (this.findOpen) void this.runFind(false);
  }

  getDoc(): PdfDoc {
    this.finishTextEdit();
    return structuredClone(this.doc);
  }

  refit() {
    this.userZoomed = false;
    requestAnimationFrame(() => this.fit());
  }

  adoptVersion(id: string, version: number) {
    if (this.doc.id !== id || version < this.doc.version) return;
    for (const state of [this.doc, this.committed, ...this.history, ...this.future]) state.version = version;
  }

  adoptId(id: string) {
    this.doc.id = id;
    this.committed.id = id;
  }

  /**
   * Apply a 3-way merged remote update without wiping Undo/Redo history,
   * selection, scroll/zoom, or triggering a local onChange save loop.
   */
  applyRemoteDoc(mergedDoc: PdfDoc, options: { prevBase: PdfDoc; remoteDoc: PdfDoc; status?: string }) {
    const rebased = rebasePdfHistory(
      this.history,
      this.future,
      this.committed,
      options.prevBase,
      options.remoteDoc,
    );
    this.history = rebased.history;
    this.future = rebased.future;
    this.doc = structuredClone(mergedDoc);
    this.committed = structuredClone(mergedDoc);
    this.clampSelection();
    if (options.status !== undefined) this.status = options.status;
    this.render();
    if (this.findOpen) void this.runFind(false);
  }

  /** True while the user is actively typing or dragging on the canvas. */
  isBusyEditing(): boolean {
    return this.editing || this.drag !== null;
  }

  /** Concise summary of the current selection for `ui/update-model-context`. */
  getSelectionSummary(): ModelContextSelection | null {
    const selectedList = this.selectedComponents();
    if (selectedList.length > 1) {
      return { count: selectedList.length, page: this.pageIndex + 1 };
    }
    const item = selectedList[0] ?? this.selected();
    if (!item) return null;
    return {
      id: item.id,
      name: item.name,
      kind: item.role ?? item.type,
      page: this.pageIndex + 1,
      ...(item.type === "text" && item.text ? { preview: item.text } : {}),
    };
  }

  setDocActionBusy(action: "split" | "merge" | "compress" | null) {
    this.busyDocAction = action;
    this.applyDocActionBusy();
  }

  private current(): Page {
    return this.doc.pages[this.pageIndex] ?? this.doc.pages[0]!;
  }

  // Original lines are transient selections until Group is explicitly chosen.
  private originals = new Set<TextItem>();

  private lines() {
    return this.textItems.get(this.pageKey()) ?? [];
  }

  private replacement(line: TextItem) {
    const components = this.current().components;
    const cover = components.find(
      (c) =>
        c.coverFor &&
        Math.abs(c.x - Math.max(0, line.x - 1.5)) < 3 &&
        Math.abs(c.y - Math.max(0, line.y - 1.5)) < 3 &&
        components.some((t) => t.id === c.coverFor && t.replaces === line.text),
    );
    return cover && components.find((c) => c.id === cover.coverFor);
  }

  private suggestion(line?: TextItem) {
    const selected = this.selected();
    if (!line && selected?.replaces && !selected.groupId && this.selectedIds.size === 1 && !this.originals.size) {
      line = this.lines().find((l) => l.text === selected.replaces && this.replacement(l) === selected);
    }
    if (!line && this.originals.size === 1 && !this.selectedIds.size) line = [...this.originals][0];
    if (!line) return [];
    const page = this.current();
    const bitmap = this.source?.cached(page.sourceIndex, page.rotation);
    const appearance = bitmap && pageAppearance(bitmap.canvas, page.width);
    const lines = paragraphAt(this.lines(), line, appearance?.divided);
    return lines.some((l) => this.replacement(l)?.groupId) ? [] : lines;
  }

  private groupSelection(ungroup: boolean, paragraph?: TextItem[]) {
    const lines = paragraph ?? [...this.originals];
    const items = paragraph ? [] : this.selectedComponents();
    if (lines.some((l) => !this.lines().includes(l) || this.replacement(l)?.groupId)) return;
    if ((ungroup && lines.length) || (!ungroup && items.length + lines.length < 2)) return;
    const page = this.current();
    const bitmap = this.source?.cached(page.sourceIndex, page.rotation);
    const appearance = bitmap && pageAppearance(bitmap.canvas, page.width);
    for (const line of lines) {
      const existing = this.replacement(line);
      if (existing) items.push(existing);
      else {
        const text = this.addReplacement(line);
        text.opacity = 1;
        text.fontWeight = line.bold ? 700 : 400;
        const ink = appearance?.color(line);
        if (ink) text.color = "#" + ink.map((c) => c.toString(16).padStart(2, "0")).join("");
        items.push(text);
      }
    }
    if (!setGroup(items, ungroup ? undefined : crypto.randomUUID())) return;
    this.originals.clear();
    this.selectedIds = new Set(items.map((i) => i.id));
    this.selectedId = items[0].id;
    this.tool = "select";
    this.commit(ungroup ? "Ungrouped" : "Grouped");
  }

  private toggleMember(item: Component) {
    const remove = this.selectedIds.has(item.id);
    for (const member of visibleSelection(this.current().components, new Set([item.id]))) {
      if (remove) this.selectedIds.delete(member.id);
      else this.selectedIds.add(member.id);
    }
    this.selectedId = remove ? ([...this.selectedIds].pop() ?? null) : item.id;
  }

  private selectSingle(id: string | null) {
    this.originals.clear();
    this.selectedIds.clear();
    if (id) {
      for (const c of visibleSelection(this.current().components, new Set([id]))) this.selectedIds.add(c.id);
      this.selectedId = id;
    } else {
      this.selectedId = null;
    }
  }

  private selectedComponents(): Component[] {
    return this.current().components.filter((component) => this.selectedIds.has(component.id));
  }

  private selected(): Component | undefined {
    return this.current().components.find((component) => component.id === this.selectedId);
  }

  private commit(label?: string, redraw = true) {
    if (this.editing) this.finishTextEdit(false);
    this.history.push(this.committed);
    if (this.history.length > 60) this.history.shift();
    this.future = [];
    this.doc.updatedAt = new Date().toISOString();
    this.doc.source = "user";
    this.committed = structuredClone(this.doc);
    if (label) this.status = label;
    this.onChange?.(this.getDoc());
    if (redraw) this.render();
    if (this.findOpen) void this.runFind(false);
  }

  private mutateSelected(patch: Partial<Component>, label?: string, redraw = true) {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    page.components[index] = clampComponent({ ...page.components[index]!, ...patch }, page);
    this.commit(label, redraw);
  }

  private bind() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
      button.addEventListener("click", () => {
        const t = button.dataset.tool as Tool;
        if (t === "stamp") this.toggleStampPicker();
        else this.setTool(t);
      });
    });
    this.el("fit-btn").addEventListener("click", () => {
      this.userZoomed = false;
      this.fit();
    });
    this.el("add-page").addEventListener("click", () => this.addPage());
    this.el("delete-btn").addEventListener("click", () => this.removeSelected());
    this.el("front-btn").addEventListener("click", () => this.nudgeLayer(1));
    this.el("back-btn").addEventListener("click", () => this.nudgeLayer(-1));

    const viewport = this.el("viewport");
    viewport.addEventListener("pointerdown", (event) => {
      this.onPointerDown(event);
      // Keep receiving the drag even when the pointer leaves the (small,
      // embedded) iframe or the node under it is re-rendered.
      if (this.drag) {
        try {
          viewport.setPointerCapture(event.pointerId);
        } catch {
          /* not a pointer we can capture */
        }
      }
    });
    viewport.addEventListener("pointermove", (event) => this.onHover(event));
    viewport.addEventListener("pointerleave", () => this.clearHoverState());
    window.addEventListener("pointermove", (event) => this.onPointerMove(event));
    window.addEventListener("pointerup", () => this.onPointerUp());
    window.addEventListener("pointercancel", () => this.onPointerUp());
    viewport.addEventListener(
      "wheel",
      (event) => {
        if (!this.wheelPans && !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        this.userZoomed = true;
        if (event.ctrlKey || event.metaKey) {
          const factor = Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.0035);
          this.zoomAt(this.zoom * factor, event.clientX, event.clientY);
        } else {
          this.panX -= event.deltaX;
          this.panY -= event.deltaY;
          this.applyTransform();
          this.syncPageFromView();
        }
      },
      { passive: false },
    );
    viewport.addEventListener("contextmenu", (event) => void this.onContextMenu(event));
    viewport.addEventListener("dblclick", (event) => this.onDoubleClick(event));
    viewport.addEventListener("dragover", (event) => event.preventDefault());
    viewport.addEventListener("drop", (event) => void this.onDrop(event));

    this.el<HTMLInputElement>("file").addEventListener("change", () => {
      const file = this.el<HTMLInputElement>("file").files?.[0];
      this.el<HTMLInputElement>("file").value = "";
      if (file) void this.assignImage(file);
    });

    window.addEventListener("keydown", (event) => this.onKey(event));
    window.addEventListener("keyup", (event) => {
      if (event.code === "Space") this.spaceDown = false;
    });
    new ResizeObserver(() => {
      if (!this.userZoomed) this.fit();
    }).observe(viewport);
    this.optEl("extract-selected-btn")?.addEventListener("click", () => this.extractSelectedPages());
    window.addEventListener("paste", (event) => void this.onPaste(event));
    this.bindFind();
    this.bindWatermark();
    this.bindDocMenu();
    this.bindStampPicker();
  }

  private clearHoverState() {
    this.root.querySelectorAll(".el-hover, .text-hover").forEach((node) => node.remove());
    delete this.el("viewport").dataset.hover;
  }

  private setTool(tool: Tool) {
    closeActiveColorPopover(false);
    this.cancelEyedropper();
    this.finishTextEdit();
    this.clearHoverState();
    if (tool !== "stamp") this.closeStampPicker();
    if (tool !== "select") {
      this.selectSingle(null);
    }
    this.tool = tool;
    const hints: Record<Tool, string> = {
      select: "Select",
      text: "Click the page to add text",
      image: "Click the page to place an image",
      rect: "Click the page to add a rectangle",
      highlight: "Click the page to add a highlight",
      whiteout: "Click the page to cover something",
      edittext: "Click a line of text to edit it",
      sign: "Click where the signature should go",
      arrow: "Drag on the page to draw an arrow",
      pen: "Drag on the page to draw freehand",
      stamp: "Choose a stamp preset",
      barcode: "Click the page to insert a QR code or barcode",
    };
    this.status = hints[tool];
    if (tool === "edittext") void this.ensureTextItems();
    this.renderTools();
    this.renderOverlay();
    this.renderProps();
    this.renderStatus();
  }

  private el<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = this.root.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing #${id}`);
    return node;
  }

  private optEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
    return this.root.querySelector<T>(`#${id}`) ?? (document.getElementById(id) as T | null);
  }

  private stageWidth(): number {
    return Math.max(1, ...this.doc.pages.map((page) => page.width));
  }

  /** Y of a page's top edge in stage coordinates (stacked with PAGE_GAP). */
  private pageTop(index: number): number {
    let y = 0;
    for (let i = 0; i < index; i++) y += (this.doc.pages[i]?.height ?? 0) + PAGE_GAP;
    return y;
  }

  private pageNode(index = this.pageIndex): HTMLElement | null {
    return this.root.querySelector(`.page-wrap[data-index="${index}"] .page`);
  }

  private overlayNode(index = this.pageIndex): HTMLElement | null {
    return this.root.querySelector(`.page-wrap[data-index="${index}"] .page-overlay`);
  }

  /** Fit page width; keep the focused page near the top (scroll for the rest). */
  private fit() {
    const viewport = this.el("viewport");
    const pad = 40;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (width < 40 || height < 40) return;
    const page = this.current();
    const stackW = this.stageWidth();
    this.zoom = Math.max(0.1, (width - pad) / stackW);
    this.panX = (width - stackW * this.zoom) / 2;
    if (this.doc.pages.length === 1) {
      this.panY = (height - page.height * this.zoom) / 2;
    } else {
      this.panY = pad - this.pageTop(this.pageIndex) * this.zoom;
    }
    this.applyTransform();
    this.renderStatus();
    this.scheduleSharpen();
  }

  /** Pan so `index` sits near the top of the viewport without changing zoom. */
  private scrollToPage(index: number) {
    const viewport = this.el("viewport");
    const pad = 36;
    const stackW = this.stageWidth();
    this.panX = (viewport.clientWidth - stackW * this.zoom) / 2;
    this.panY = pad - this.pageTop(index) * this.zoom;
    this.applyTransform();
    this.scheduleSharpen();
  }

  /**
   * While scrolling with nothing selected, treat the page nearest the upper
   * third of the viewport as current (thumbs, status, props).
   */
  private syncPageFromView() {
    if (this.originals.size || this.selectedId || this.drag?.kind === "move" || this.drag?.kind === "resize") return;
    const viewport = this.el("viewport");
    const vrect = viewport.getBoundingClientRect();
    if (vrect.height < 1) return;
    const focusY = vrect.top + Math.min(120, vrect.height * 0.35);
    let best = this.pageIndex;
    let bestDist = Infinity;
    this.root.querySelectorAll<HTMLElement>(".page-wrap").forEach((wrap) => {
      const rect = wrap.getBoundingClientRect();
      if (rect.bottom < vrect.top || rect.top > vrect.bottom) return;
      const index = Number(wrap.dataset.index);
      if (!Number.isFinite(index)) return;
      const dist = Math.abs(rect.top - focusY);
      if (dist < bestDist) {
        bestDist = dist;
        best = index;
      }
    });
    if (best === this.pageIndex) return;
    this.pageIndex = best;
    this.renderThumbs();
    this.renderStatus();
    this.renderLayers();
    this.renderProps();
    this.scheduleSharpen();
    void this.ensureTextItems();
  }

  private applyTransform() {
    this.el("stage").style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
  }

  private zoomAt(next: number, clientX: number, clientY: number) {
    const zoom = Math.min(6, Math.max(0.1, next));
    const rect = this.el("viewport").getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const ratio = zoom / this.zoom;
    this.panX = px - (px - this.panX) * ratio;
    this.panY = py - (py - this.panY) * ratio;
    this.zoom = zoom;
    this.applyTransform();
    this.renderStatus();
    this.scheduleSharpen();
  }

  private startPan(event: PointerEvent) {
    this.drag = {
      kind: "pan",
      startX: event.clientX - this.panX,
      startY: event.clientY - this.panY,
      moved: false,
    };
    this.userZoomed = true;
    this.el("viewport").classList.add("panning");
  }

  private clientToPage(event: PointerEvent | MouseEvent | DragEvent): { x: number; y: number; pageIndex: number } {
    const wraps = [...this.root.querySelectorAll<HTMLElement>(".page-wrap")];
    let nearest: { index: number; page: Page; rect: DOMRect; dist: number } | null = null;
    for (const wrap of wraps) {
      const node = wrap.querySelector<HTMLElement>(".page");
      const index = Number(wrap.dataset.index);
      const page = this.doc.pages[index];
      if (!node || !page) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (inside) {
        return {
          x: ((event.clientX - rect.left) / rect.width) * page.width,
          y: ((event.clientY - rect.top) / rect.height) * page.height,
          pageIndex: index,
        };
      }
      const cx = Math.min(Math.max(event.clientX, rect.left), rect.right);
      const cy = Math.min(Math.max(event.clientY, rect.top), rect.bottom);
      const dist = Math.hypot(event.clientX - cx, event.clientY - cy);
      if (!nearest || dist < nearest.dist) nearest = { index, page, rect, dist };
    }
    if (!nearest) return { x: 0, y: 0, pageIndex: this.pageIndex };
    return {
      x: ((event.clientX - nearest.rect.left) / nearest.rect.width) * nearest.page.width,
      y: ((event.clientY - nearest.rect.top) / nearest.rect.height) * nearest.page.height,
      pageIndex: nearest.index,
    };
  }

  /** Switch the focused page (layers / props / status) without a full re-render. */
  private focusPage(index: number) {
    if (index === this.pageIndex || index < 0 || index >= this.doc.pages.length) return;
    this.pageIndex = index;
    this.selectSingle(null);
    this.renderThumbs();
    this.renderStatus();
    this.renderLayers();
    this.renderProps();
    void this.ensureTextItems();
  }

  /** Topmost layer under a page point. Thin layers (highlights on a zoomed-out
   *  page) get a grab area of at least ~20 screen px so they stay draggable. */
  private hit(x: number, y: number, page = this.current()): Component | undefined {
    const minSize = 20 / this.zoom;
    const visible = [...page.components].reverse().filter((c) => !c.coverFor);
    return (
      visible.find((c) => x >= c.x && x <= c.x + c.width && y >= c.y && y <= c.y + c.height) ??
      visible.find((c) => {
        const padX = Math.max(0, (minSize - c.width) / 2);
        const padY = Math.max(0, (minSize - c.height) / 2);
        return x >= c.x - padX && y >= c.y - padY && x <= c.x + c.width + padX && y <= c.y + c.height + padY;
      })
    );
  }

  private hitText(x: number, y: number, page = this.current()): TextItem | undefined {
    const items = this.textItems.get(this.pageKey(page)) ?? [];
    return items.find(
      (t) =>
        !page.components.some(
          (c) =>
            c.coverFor &&
            t.x + 2 >= c.x &&
            t.x + 2 <= c.x + c.width &&
            t.y + t.height / 2 >= c.y &&
            t.y + t.height / 2 <= c.y + c.height,
        ) &&
        x >= t.x - 2 &&
        y >= t.y - 2 &&
        x <= t.x + t.width + 2 &&
        y <= t.y + t.height + 2,
    );
  }

  private onPointerDown(event: PointerEvent) {
    if (this.eyedropper) {
      event.preventDefault();
      event.stopPropagation();
      if (event.button === 0) {
        const sample = this.samplePageColorAt(event.clientX, event.clientY);
        if (sample) {
          const apply = this.eyedropper.apply;
          this.cancelEyedropper(`Picked ${sample.hex}`);
          apply(sample.hex);
        } else {
          this.cancelEyedropper("Eyedropper canceled");
        }
      } else {
        this.cancelEyedropper("Eyedropper canceled");
      }
      return;
    }
    if (event.button === 2) {
      if (this.editing && !(event.target as HTMLElement).closest(".el.editing")) this.finishTextEdit();
      return;
    }
    if (this.editing) {
      const target = event.target as HTMLElement;
      if (!target.closest(".el.editing")) {
        this.finishTextEdit();
        if (this.tool === "text" || this.tool === "edittext") {
          this.selectSingle(null);
          this.renderOverlay();
          this.renderLayers();
          this.renderProps();
        }
      }
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest(".handle")) {
      const origin = this.selected();
      if (!origin) return;
      this.drag = {
        kind: "resize",
        handle: target.dataset.handle as Handle,
        startX: event.clientX,
        startY: event.clientY,
        origin: structuredClone(origin),
        moved: false,
      };
      event.preventDefault();
      return;
    }
    if (event.button === 1 || this.spaceDown) {
      this.startPan(event);
      return;
    }

    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    if (this.tool === "edittext") {
      const hitComp = this.hit(point.x, point.y);
      if (hitComp?.type === "text" && hitComp.role !== "stamp") {
        this.selectSingle(hitComp.id);
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
        window.setTimeout(() => this.startTextEdit(), 0);
        return;
      }
      const item = this.hitText(point.x, point.y);
      if (item) {
        this.editExistingText(item);
        return;
      }
      this.startPan(event);
      return;
    }
    if (this.tool === "sign") {
      void this.placeSignature(point.x, point.y);
      return;
    }
    if (this.tool === "arrow" || this.tool === "pen") {
      this.startDraw(this.tool, point.pageIndex, point.x, point.y);
      return;
    }
    if (this.tool === "stamp") {
      this.placeStampPreset(this.toolDefaults.stamp.preset, { x: point.x, y: point.y });
      return;
    }
    if (this.tool === "barcode") {
      void this.insertBarcodeAt(point.x, point.y, point.pageIndex);
      return;
    }
    if (this.tool === "text") {
      const hitComp = this.hit(point.x, point.y);
      if (hitComp?.type === "text" && hitComp.role !== "stamp") {
        this.selectSingle(hitComp.id);
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
        window.setTimeout(() => this.startTextEdit(), 0);
        return;
      }
    }
    if (this.tool !== "select") {
      this.placeComponent(this.tool, point.x, point.y);
      return;
    }

    const hit = this.hit(point.x, point.y);
    const now = performance.now();
    const isDouble = !!hit && !!this.lastClick && this.lastClick.id === hit.id && now - this.lastClick.at < 450;
    this.lastClick = hit ? { id: hit.id, at: now } : null;

    if (hit && isDouble && !event.shiftKey) {
      if (hit.type === "text") {
        this.selectSingle(hit.id);
        this.lastClick = null;
        event.preventDefault();
        this.startTextEdit();
        this.renderLayers();
        this.renderProps();
        return;
      }
      if (hit.type === "barcode") {
        this.selectSingle(hit.id);
        this.lastClick = null;
        event.preventDefault();
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
        void this.editBarcodeModal(hit);
        return;
      }
    }

    const prevKey = [...this.selectedIds].sort().join(",");
    if (hit) {
      if (event.shiftKey) {
        this.toggleMember(hit);
        if (this.selectedIds.has(hit.id)) {
          const origins = new Map<string, Component>();
          for (const c of this.selectedComponents()) origins.set(c.id, structuredClone(c));
          this.drag = {
            kind: "move",
            startX: event.clientX,
            startY: event.clientY,
            origins,
            primaryId: hit.id,
            hadMulti: false,
            moved: false,
          };
        }
      } else {
        const hadMulti = this.selectedIds.size > 1 && this.selectedIds.has(hit.id);
        if (!hadMulti) {
          this.selectSingle(hit.id);
        } else {
          this.selectedId = hit.id;
        }
        const origins = new Map<string, Component>();
        for (const c of this.selectedComponents()) origins.set(c.id, structuredClone(c));
        this.drag = {
          kind: "move",
          startX: event.clientX,
          startY: event.clientY,
          origins,
          primaryId: hit.id,
          hadMulti,
          moved: false,
        };
      }
    } else if (event.button === 0) {
      this.drag = {
        kind: "marquee",
        pageIndex: point.pageIndex,
        startPt: { x: point.x, y: point.y },
        currentPt: { x: point.x, y: point.y },
        additive: event.shiftKey,
        baseIds: new Set(this.selectedIds),
        baseLines: new Set(this.originals),
        clickTextItem: this.hitText(point.x, point.y),
        moved: false,
      };
    } else {
      this.startPan(event);
    }
    this.renderOverlay();
    const nextKey = [...this.selectedIds].sort().join(",");
    if (nextKey !== prevKey) {
      this.renderLayers();
      this.renderProps();
    }
  }

  private showTextHover(overlay: HTMLElement, item: TextItem) {
    this.root.querySelectorAll(".text-hover").forEach((node) => {
      if (node.parentElement !== overlay) node.remove();
    });
    const hover = overlay.querySelector<HTMLElement>(".text-hover") ?? document.createElement("div");
    hover.className = "text-hover";
    hover.style.left = `${item.x - 2}px`;
    hover.style.top = `${item.y - 2}px`;
    hover.style.width = `${item.width + 4}px`;
    hover.style.height = `${item.height + 4}px`;
    if (!hover.parentElement) overlay.append(hover);
  }

  private showComponentHover(overlay: HTMLElement, comp: Component) {
    this.root.querySelectorAll(".el-hover").forEach((node) => {
      if (node.parentElement !== overlay) node.remove();
    });
    const hover = overlay.querySelector<HTMLElement>(".el-hover") ?? document.createElement("div");
    hover.className = "el-hover";
    hover.style.left = `${comp.x}px`;
    hover.style.top = `${comp.y}px`;
    hover.style.width = `${comp.width}px`;
    hover.style.height = `${comp.height}px`;
    if (!hover.parentElement) overlay.append(hover);
  }

  /** Outline the component or original PDF text line under the cursor. */
  private onHover(event: PointerEvent) {
    if (this.eyedropper) {
      this.clearHoverState();
      return;
    }
    if (this.drag || this.editing) {
      this.clearHoverState();
      return;
    }
    if (this.tool !== "edittext" && this.tool !== "select") {
      this.clearHoverState();
      return;
    }
    const point = this.clientToPage(event);
    const page = this.doc.pages[point.pageIndex];
    const overlay = this.overlayNode(point.pageIndex);
    if (!page || !overlay) {
      this.clearHoverState();
      return;
    }
    const viewport = this.el("viewport");

    if (this.tool === "edittext") {
      const comp = this.hit(point.x, point.y, page);
      if (comp?.type === "text" && comp.role !== "stamp") {
        this.root.querySelectorAll(".text-hover").forEach((node) => node.remove());
        viewport.dataset.hover = "component";
        this.showComponentHover(overlay, comp);
        return;
      }
      this.root.querySelectorAll(".el-hover").forEach((node) => node.remove());
      void this.ensureTextItems(page);
      const item = this.hitText(point.x, point.y, page);
      if (!item) {
        this.clearHoverState();
        return;
      }
      viewport.dataset.hover = "text";
      this.showTextHover(overlay, item);
      return;
    }

    const comp = this.hit(point.x, point.y, page);
    if (comp) {
      this.root.querySelectorAll(".text-hover").forEach((node) => node.remove());
      viewport.dataset.hover = "component";
      if (this.selectedIds.size === 1 && this.selectedId === comp.id) {
        this.root.querySelectorAll(".el-hover").forEach((node) => node.remove());
      } else {
        this.showComponentHover(overlay, comp);
      }
      return;
    }

    void this.ensureTextItems(page);
    const textItem = this.hitText(point.x, point.y, page);
    if (textItem) {
      this.root.querySelectorAll(".el-hover").forEach((node) => node.remove());
      viewport.dataset.hover = "text";
      this.showTextHover(overlay, textItem);
      return;
    }

    this.clearHoverState();
  }

  private eventToPageCoords(event: PointerEvent, pageIndex: number): Point {
    const page = this.doc.pages[pageIndex] ?? this.current();
    const pageEl = this.pageNode(pageIndex);
    if (!pageEl) return { x: 0, y: 0 };
    const rect = pageEl.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return { x: 0, y: 0 };
    const x = Math.max(0, Math.min(page.width, ((event.clientX - rect.left) / rect.width) * page.width));
    const y = Math.max(0, Math.min(page.height, ((event.clientY - rect.top) / rect.height) * page.height));
    return { x, y };
  }

  private onPointerMove(event: PointerEvent) {
    if (this.eyedropper) {
      this.updateEyedropperPill(event.clientX, event.clientY);
      return;
    }
    if (!this.drag) return;
    if (this.drag.kind === "pan") {
      this.panX = event.clientX - this.drag.startX;
      this.panY = event.clientY - this.drag.startY;
      this.applyTransform();
      return;
    }
    if (this.drag.kind === "draw") {
      const pt = this.eventToPageCoords(event, this.drag.pageIndex);
      if (this.drag.tool === "arrow") {
        this.drag.rawPoints = [this.drag.rawPoints[0]!, pt];
        if (Math.hypot(pt.x - this.drag.rawPoints[0]!.x, pt.y - this.drag.rawPoints[0]!.y) >= 4) {
          this.drag.moved = true;
        }
      } else {
        const last = this.drag.rawPoints[this.drag.rawPoints.length - 1]!;
        if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
          this.drag.rawPoints.push(pt);
          this.drag.moved = true;
        }
      }
      this.updateDrawnComponent(this.drag);
      return;
    }
    if (this.drag.kind === "marquee") {
      const pt = this.eventToPageCoords(event, this.drag.pageIndex);
      this.drag.currentPt = pt;
      const dist = Math.hypot(pt.x - this.drag.startPt.x, pt.y - this.drag.startPt.y) * this.zoom;
      if (dist > DRAG_THRESHOLD) this.drag.moved = true;
      if (this.drag.moved) {
        const rx = Math.min(this.drag.startPt.x, pt.x);
        const ry = Math.min(this.drag.startPt.y, pt.y);
        const rw = Math.abs(pt.x - this.drag.startPt.x);
        const rh = Math.abs(pt.y - this.drag.startPt.y);
        const page = this.doc.pages[this.drag.pageIndex] ?? this.current();
        const nextIds = new Set<string>(this.drag.additive ? this.drag.baseIds : []);
        for (const c of page.components) {
          if (c.x < rx + rw && c.x + c.width > rx && c.y < ry + rh && c.y + c.height > ry) {
            nextIds.add(c.id);
          }
        }
        this.originals = new Set(this.drag.additive ? this.drag.baseLines : []);
        for (const line of this.lines()) {
          if (
            line.x < rx + rw &&
            line.x + line.width > rx &&
            line.y < ry + rh &&
            line.y + line.height > ry &&
            !this.replacement(line)
          )
            this.originals.add(line);
        }
        this.selectedIds = new Set(visibleSelection(page.components, nextIds).map((i) => i.id));
        this.selectedId = [...this.selectedIds].pop() ?? null;
      }
      this.renderOverlay();
      return;
    }

    const dist = Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY);
    if (dist > DRAG_THRESHOLD) this.drag.moved = true;
    if (!this.drag.moved && this.drag.kind === "move") return;

    const useGrid = !event.altKey;
    const page = this.current();
    const pageEl = this.pageNode();
    if (!pageEl) return;
    const rect = pageEl.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const dx = ((event.clientX - this.drag.startX) / rect.width) * page.width;
    const dy = ((event.clientY - this.drag.startY) / rect.height) * page.height;

    if (this.drag.kind === "move") {
      const primary = this.drag.origins.get(this.drag.primaryId)!;
      const delta = translation(
        [...this.drag.origins.values()],
        page,
        snap(primary.x + dx, useGrid) - primary.x,
        snap(primary.y + dy, useGrid) - primary.y,
      );
      for (const [id, origin] of this.drag.origins) {
        const index = page.components.findIndex((c) => c.id === id);
        if (index < 0) continue;
        const next = { ...origin, x: origin.x + delta.dx, y: origin.y + delta.dy };
        const updated = clampComponent(next, page);
        page.components[index] = updated;
        const node = this.root.querySelector<HTMLElement>(`.el[data-id="${updated.id}"]`);
        if (node) this.positionNode(node, updated);
      }
      this.renderOverlay();
      return;
    }

    const origin = this.drag.origin;
    const next = resizeBox(origin, this.drag.handle, dx, dy, useGrid);
    const index = page.components.findIndex((component) => component.id === origin.id);
    if (index < 0) return;
    const updated = clampComponent(next, page);
    page.components[index] = updated;
    const node = this.root.querySelector<HTMLElement>(`.el[data-id="${updated.id}"]`);
    if (node) {
      this.positionNode(node, updated);
      if (updated.type === "arrow" || updated.type === "pen") this.renderVectorSvg(node, updated);
    } else {
      this.renderPages();
    }
    this.renderOverlay();
  }

  private positionNode(node: HTMLElement, component: Component) {
    node.style.left = `${component.x}px`;
    node.style.top = `${component.y}px`;
    node.style.width = `${component.width}px`;
    node.style.height = `${component.height}px`;
  }

  private onPointerUp() {
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    queueMicrotask(() => this.onEditingFinished?.());
    if (drag.kind === "pan") {
      this.el("viewport").classList.remove("panning");
      this.syncPageFromView();
      return;
    }
    if (drag.kind === "marquee") {
      if (!drag.moved && !drag.additive) this.selectSingle(null);
      if (!drag.moved && drag.clickTextItem) {
        this.clearHoverState();
        if (this.originals.has(drag.clickTextItem)) this.originals.delete(drag.clickTextItem);
        else this.originals.add(drag.clickTextItem);
      }
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
      return;
    }
    if (drag.kind === "draw") {
      this.finishDraw(drag);
      return;
    }
    if (drag.kind === "move") {
      if (!drag.moved && drag.hadMulti) {
        this.selectSingle(drag.primaryId);
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
        return;
      }
      if (drag.moved) this.commit(drag.origins.size > 1 ? "Moved items" : "Moved");
      else this.renderOverlay();
      return;
    }
    if (drag.moved) this.commit("Resized");
  }

  private onDoubleClick(event: MouseEvent) {
    if (this.eyedropper || this.editing) return;
    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    const hit = this.hit(point.x, point.y);
    if (!hit && this.tool === "select") {
      const line = this.hitText(point.x, point.y);
      if (line) this.editExistingText(line);
    } else if (hit?.type === "text") {
      this.selectSingle(hit.id);
      this.startTextEdit();
    } else if (hit?.type === "barcode") {
      this.selectSingle(hit.id);
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
      void this.editBarcodeModal(hit);
    }
  }

  private async onDrop(event: DragEvent) {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (!file?.type.startsWith("image/")) return;
    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    const created = this.placeComponent("image", point.x, point.y, false);
    this.pendingImageId = created.id;
    await this.assignImage(file);
  }

  /**
   * Signature: ask for one (drawn or typed), then drop it as an image layer
   * centred on the click. Replacing an existing signature keeps its box.
   */
  private async placeSignature(x: number, y: number, replaceId: string | null = null) {
    this.tool = "select";
    this.renderTools();
    const signature = await requestSignature();
    if (!signature) {
      this.status = "Signature cancelled";
      this.renderProps();
      this.renderStatus();
      return;
    }
    const page = this.current();
    const ratio = signature.height / signature.width;
    const width = Math.min(SIGNATURE_WIDTH, page.width * 0.6);
    const existing = replaceId ? page.components.find((c) => c.id === replaceId) : undefined;
    if (existing) {
      const w = existing.width;
      this.selectSingle(existing.id);
      this.mutateSelected({ src: signature.src, height: w * ratio }, "Signature replaced");
      return;
    }
    const created: Component = {
      ...defaultComponent("image", 0, 0),
      name: "Signature",
      role: "signature",
      src: signature.src,
      objectFit: "contain",
      width,
      height: width * ratio,
    };
    created.x = snap(x - created.width / 2, true);
    created.y = snap(y - created.height / 2, true);
    page.components.push(clampComponent(created, page));
    this.selectSingle(created.id);
    this.commit("Signed");
  }

  private barcodeUpdatePatch(component: Component, next: Partial<Component>): Partial<Component> {
    const prevFormat: BarcodeFormat = component.barcodeFormat ?? "qrcode";
    const nextFormat: BarcodeFormat = next.barcodeFormat ?? prevFormat;
    const wasSquare = prevFormat === "qrcode";
    const isSquare = nextFormat === "qrcode";
    if (wasSquare === isSquare) return next;
    const prevDef = BARCODE_DEFAULT_SIZES[prevFormat];
    const nextDef = BARCODE_DEFAULT_SIZES[nextFormat];
    const scale = prevDef.width > 0 ? component.width / prevDef.width : 1;
    const nextWidth = Math.max(24, Math.round(nextDef.width * scale));
    const nextHeight = Math.max(24, Math.round(nextDef.height * scale));
    const nextX = snap(component.x + (component.width - nextWidth) / 2, true);
    const nextY = snap(component.y + (component.height - nextHeight) / 2, true);
    return {
      ...next,
      x: nextX,
      y: nextY,
      width: nextWidth,
      height: nextHeight,
    };
  }

  private async insertBarcodeAt(x: number, y: number, pageIndex = this.pageIndex) {
    if (this.barcodeModalOpen) return;
    this.barcodeModalOpen = true;
    try {
      const d = this.toolDefaults.barcode;
      const result = await openBarcodeModal({
        title: "Insert QR Code / Barcode",
        initialFormat: d.format,
        initialValue: d.value,
        initialBarColor: d.color,
        initialBackgroundColor: d.background,
        initialIncludeText: d.includeText,
        confirmLabel: "Insert",
      });
      if (!result) {
        this.status = "QR / Barcode cancelled";
        this.renderStatus();
        return;
      }
      this.toolDefaults.barcode = {
        format: result.format,
        value: result.value,
        color: result.barColor,
        background: result.backgroundColor,
        includeText: result.includeText,
      };
      const page = this.doc.pages[pageIndex] ?? this.current();
      const idx = this.doc.pages.indexOf(page);
      if (idx >= 0) this.pageIndex = idx;
      const size = BARCODE_DEFAULT_SIZES[result.format];
      const created: Component = {
        ...defaultComponent("barcode", 0, 0),
        name: `${BARCODE_FORMAT_LABELS[result.format]}: ${result.value.slice(0, 20)}`,
        width: size.width,
        height: size.height,
        color: result.barColor,
        background: result.backgroundColor,
        barcodeFormat: result.format,
        barcodeValue: result.value,
        includeText: result.includeText,
      };
      created.x = snap(x - created.width / 2, true);
      created.y = snap(y - created.height / 2, true);
      const clamped = clampComponent(created, page);
      page.components.push(clamped);
      this.selectSingle(clamped.id);
      this.tool = "select";
      this.commit(`Added ${BARCODE_FORMAT_LABELS[result.format]}`);
    } finally {
      this.barcodeModalOpen = false;
    }
  }

  private async editBarcodeModal(component: Component) {
    if (this.barcodeModalOpen || component.type !== "barcode") return;
    this.barcodeModalOpen = true;
    try {
      const prevFormat: BarcodeFormat = component.barcodeFormat ?? "qrcode";
      const result = await openBarcodeModal({
        title: "Edit QR Code / Barcode",
        initialFormat: prevFormat,
        initialValue: component.barcodeValue ?? BARCODE_DEFAULT_VALUES[prevFormat],
        initialBarColor: component.color ?? "#111111",
        initialBackgroundColor: component.background ?? "#ffffff",
        initialIncludeText: component.includeText ?? true,
        confirmLabel: "Apply",
      });
      if (!result) return;
      const patch = this.barcodeUpdatePatch(component, {
        barcodeFormat: result.format,
        barcodeValue: result.value,
        color: result.barColor,
        background: result.backgroundColor,
        includeText: result.includeText,
        name: `${BARCODE_FORMAT_LABELS[result.format]}: ${result.value.slice(0, 20)}`,
      });
      this.selectSingle(component.id);
      this.mutateSelected(patch, `Updated ${BARCODE_FORMAT_LABELS[result.format]}`);
    } finally {
      this.barcodeModalOpen = false;
    }
  }

  private placeComponent(
    type: Exclude<Tool, "select" | "edittext" | "sign" | "arrow" | "pen" | "stamp" | "barcode">,
    x: number,
    y: number,
    pickImage = true,
  ) {
    const created = defaultComponent(type, 0, 0);
    if (type === "text") {
      const d = this.toolDefaults.text;
      created.fontSize = d.fontSize;
      created.fontWeight = d.fontWeight === "bold" ? 700 : 400;
      created.fontFamily = d.fontFamily;
      created.color = d.color;
      created.textAlign = d.textAlign;
      created.opacity = d.opacity;
      created.width = d.width;
    } else if (type === "image") {
      const d = this.toolDefaults.image;
      created.objectFit = d.objectFit;
      created.opacity = d.opacity;
      created.width = d.width;
      created.height = d.height;
    } else if (type === "rect") {
      const d = this.toolDefaults.rect;
      created.background = d.fillEnabled ? d.fill : "transparent";
      created.border = d.borderWidth > 0 ? `${d.borderWidth}px solid ${d.borderColor}` : "none";
      created.borderRadius = d.borderRadius;
      created.opacity = d.opacity;
      created.width = d.width;
      created.height = d.height;
    } else if (type === "highlight") {
      const d = this.toolDefaults.highlight;
      created.background = d.fill;
      created.opacity = d.opacity;
      created.width = d.width;
      created.height = d.height;
    } else if (type === "whiteout") {
      const d = this.toolDefaults.whiteout;
      created.background = d.fill;
      created.opacity = d.opacity;
      created.width = d.width;
      created.height = d.height;
    }
    created.x = snap(x - created.width / 2, true);
    created.y = snap(y - created.height / 2, true);
    const page = this.current();
    page.components.push(clampComponent(created, page));
    if (type === "image") {
      this.selectSingle(created.id);
      this.tool = "select";
    } else if (type === "text") {
      this.selectSingle(created.id);
    } else {
      this.selectSingle(null);
    }
    if (type === "image" && pickImage) {
      this.pendingImageId = created.id;
      this.el<HTMLInputElement>("file").click();
    }
    this.commit(`Added ${created.name.toLowerCase()}`);
    // After the mousedown's own focus change, or the caret is lost again.
    if (type === "text") window.setTimeout(() => this.startTextEdit(), 0);
    return created;
  }

  /**
   * "Edit" a line of the original: cover it with a page-coloured rectangle
   * and put an editable text layer with the same words, size and weight on
   * top. The PDF's own text stays in the file underneath (searchable), which
   * is how every web PDF editor does this.
   */
  private addReplacement(item: TextItem) {
    const page = this.current();
    const pad = 1.5;
    const d = this.toolDefaults.edittext;
    const text: Component = {
      ...defaultComponent("text", item.x, item.y),
      name: item.text.length > 28 ? `${item.text.slice(0, 27)}…` : item.text,
      width: Math.max(item.width + 6, 24),
      height: Math.max(item.height, item.fontSize * 1.2),
      text: item.text,
      fontSize: item.fontSize,
      fontWeight: item.bold || d.fontWeight === "bold" ? 700 : 400,
      fontFamily: d.fontFamily,
      color: d.color,
      opacity: d.opacity,
      lineHeight: Math.min(1.6, Math.max(1, item.height / item.fontSize)),
      replaces: item.text,
    };
    const cover: Component = {
      ...defaultComponent("whiteout", item.x - pad, item.y - pad),
      name: `Cover: ${item.text.slice(0, 20)}`,
      width: item.width + 2 * pad,
      height: item.height + 2 * pad,
      background: page.background || "#ffffff",
      coverFor: text.id,
    };
    // Keep every mask below every replacement, including earlier edits.
    page.components.unshift(clampComponent(cover, page));
    const placed = clampComponent(text, page);
    page.components.push(placed);
    return placed;
  }

  private editExistingText(item: TextItem) {
    const text = this.addReplacement(item);
    this.selectSingle(text.id);
    this.commit("Editing original text");
    window.setTimeout(() => this.startTextEdit(), 0);
  }

  private async assignImage(file: File) {
    const id = this.pendingImageId ?? this.selectedId;
    this.pendingImageId = null;
    if (!id) return;
    let src: string;
    try {
      src = await toPngDataUrl(file);
    } catch {
      this.status = "Could not read that image";
      this.renderStatus();
      return;
    }
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === id);
    if (index < 0) return;
    const existing = page.components[index]!;
    // Size the placeholder to the image's aspect ratio.
    const dims = await imageSize(src);
    let { width, height } = existing;
    if (dims) {
      const scale = Math.min(width / dims.width, height / dims.height, 1) || 1;
      width = Math.max(8, dims.width * scale);
      height = Math.max(8, dims.height * scale);
    }
    page.components[index] = clampComponent({ ...existing, src, width, height, name: file.name || "Image" }, page);
    this.selectSingle(id);
    this.commit("Image added");
  }

  private textNode(): HTMLElement | null {
    return this.root.querySelector(`.el[data-id="${this.selectedId}"] .text`);
  }

  private startTextEdit() {
    if (this.selected()?.type !== "text") return;
    this.editing = true;
    this.renderPages();
    this.renderOverlay();
    const node = this.textNode();
    const wrap = this.root.querySelector(`.el[data-id="${this.selectedId}"]`);
    if (!node || !wrap) {
      this.editing = false;
      queueMicrotask(() => this.onEditingFinished?.());
      return;
    }
    wrap.classList.add("editing");
    node.contentEditable = "true";
    node.spellcheck = false;
    node.addEventListener("blur", () => window.setTimeout(() => this.finishTextEdit(), 0), { once: true });
    node.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  private finishTextEdit(commitChange = true) {
    if (!this.editing) return;
    const node = this.textNode();
    const text = node?.innerText.replace(/\u00a0/g, " ") ?? this.selected()?.text ?? "";
    this.editing = false;
    queueMicrotask(() => this.onEditingFinished?.());
    node?.removeAttribute("contenteditable");
    this.root.querySelector(".el.editing")?.classList.remove("editing");
    const selected = this.selected();
    if (!selected || selected.type !== "text") return;
    if (selected.text === text) {
      if (commitChange) this.renderOverlay();
      return;
    }
    if (commitChange) this.mutateSelected({ text }, "Edited text");
    else selected.text = text;
  }

  private removeSelected() {
    if (!this.selectedIds.size) return;
    const count = this.selectedIds.size;
    this.current().components = removeSelection(this.current().components, this.selectedIds);
    this.selectSingle(null);
    this.commit(count > 1 ? `Deleted ${count} items` : "Deleted");
  }

  private nudgeLayer(direction: 1 | -1) {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    const next = index + direction;
    if (index < 0 || next < 0 || next >= page.components.length) return;
    const [item] = page.components.splice(index, 1);
    page.components.splice(next, 0, item!);
    this.commit(direction > 0 ? "Brought forward" : "Sent back");
  }

  private moveLayerTo(where: "front" | "back") {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    if (where === "front" && index >= page.components.length - 1) return;
    if (where === "back" && index <= 0) return;
    const [item] = page.components.splice(index, 1);
    if (where === "front") page.components.push(item!);
    else page.components.unshift(item!);
    this.commit(where === "front" ? "Brought to front" : "Sent to back");
  }

  private alignSelected(align: "left" | "center-h" | "right" | "top" | "center-v" | "bottom") {
    const items = this.selectedComponents();
    if (!items.length) return;
    const page = this.current();
    if (items.length === 1) {
      const s = items[0]!;
      if (align === "left") this.mutateSelected({ x: 0 }, "Aligned left");
      else if (align === "center-h") this.mutateSelected({ x: Math.round((page.width - s.width) / 2) }, "Centered horizontally");
      else if (align === "right") this.mutateSelected({ x: Math.round(page.width - s.width) }, "Aligned right");
      else if (align === "top") this.mutateSelected({ y: 0 }, "Aligned top");
      else if (align === "center-v") this.mutateSelected({ y: Math.round((page.height - s.height) / 2) }, "Centered vertically");
      else this.mutateSelected({ y: Math.round(page.height - s.height) }, "Aligned bottom");
      return;
    }
    const minX = Math.min(...items.map((c) => c.x));
    const minY = Math.min(...items.map((c) => c.y));
    const maxX = Math.max(...items.map((c) => c.x + c.width));
    const maxY = Math.max(...items.map((c) => c.y + c.height));
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    for (let i = 0; i < page.components.length; i++) {
      const c = page.components[i]!;
      if (!this.selectedIds.has(c.id)) continue;
      let patch: Partial<Component> = {};
      if (align === "left") patch = { x: minX };
      else if (align === "center-h") patch = { x: midX - c.width / 2 };
      else if (align === "right") patch = { x: maxX - c.width };
      else if (align === "top") patch = { y: minY };
      else if (align === "center-v") patch = { y: midY - c.height / 2 };
      else patch = { y: maxY - c.height };
      page.components[i] = clampComponent({ ...c, ...patch }, page);
    }
    this.commit("Aligned selection");
  }

  private distributeSelected(axis: "h" | "v") {
    const items = this.selectedComponents();
    if (items.length < 3) return;
    const page = this.current();
    const sorted = [...items].sort((a, b) => (axis === "h" ? a.x - b.x : a.y - b.y));
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    if (axis === "h") {
      const span = last.x + last.width - first.x;
      const totalW = sorted.reduce((acc, c) => acc + c.width, 0);
      const gap = (span - totalW) / (sorted.length - 1);
      let curX = first.x;
      const nextMap = new Map<string, number>();
      for (const c of sorted) {
        nextMap.set(c.id, curX);
        curX += c.width + gap;
      }
      page.components = page.components.map((c) =>
        nextMap.has(c.id) ? clampComponent({ ...c, x: nextMap.get(c.id)! }, page) : c,
      );
      this.commit("Distributed horizontally");
    } else {
      const span = last.y + last.height - first.y;
      const totalH = sorted.reduce((acc, c) => acc + c.height, 0);
      const gap = (span - totalH) / (sorted.length - 1);
      let curY = first.y;
      const nextMap = new Map<string, number>();
      for (const c of sorted) {
        nextMap.set(c.id, curY);
        curY += c.height + gap;
      }
      page.components = page.components.map((c) =>
        nextMap.has(c.id) ? clampComponent({ ...c, y: nextMap.get(c.id)! }, page) : c,
      );
      this.commit("Distributed vertically");
    }
  }

  private copySelected() {
    const selected = this.selected();
    if (!selected) return;
    const { replaces: _replaces, coverFor: _coverFor, groupId: _group, ...rest } = structuredClone(selected);
    this.clipboard = rest;
    this.status = "Copied";
    this.renderStatus();
  }

  private pasteAt(x?: number, y?: number) {
    if (!this.clipboard) return;
    const page = this.current();
    const base = structuredClone(this.clipboard);
    const targetX = x != null ? snap(x - base.width / 2, true) : base.x + 16;
    const targetY = y != null ? snap(y - base.height / 2, true) : base.y + 16;
    const pasted = clampComponent(
      {
        ...base,
        id: uid(base.type),
        x: targetX,
        y: targetY,
        name: base.name.endsWith(" copy") ? base.name : `${base.name} copy`,
      },
      page,
    );
    page.components.push(pasted);
    this.selectSingle(pasted.id);
    this.commit("Pasted");
  }

  private async onContextMenu(event: MouseEvent) {
    if (this.eyedropper) {
      event.preventDefault();
      this.cancelEyedropper("Eyedropper canceled");
      return;
    }
    const target = event.target as HTMLElement | null;
    if (isTextInputTarget(target) || (this.editing && target?.closest(".el.editing"))) return;
    event.preventDefault();
    if (this.editing) this.finishTextEdit();

    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    const page = this.current();
    const mod = modKeyLabel();
    const hit = this.hit(point.x, point.y);

    const raw = !hit && this.hitText(point.x, point.y);
    if (
      this.originals.size &&
      (hit ? this.selectedIds.has(hit.id) : raw && this.originals.has(raw)) &&
      this.originals.size + this.selectedIds.size > 1
    ) {
      showContextMenu(event.clientX, event.clientY, [
        { kind: "label", text: `${this.originals.size + this.selectedIds.size} selected` },
        { kind: "item", label: "Group", shortcut: `${mod}G`, action: () => this.groupSelection(false) },
      ]);
      return;
    }
    if (hit) {
      if (!this.selectedIds.has(hit.id)) {
        this.selectSingle(hit.id);
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
      } else if (hit.id !== this.selectedId) {
        this.selectedId = hit.id;
      }
      if (this.selectedIds.size > 1) {
        const items: ContextMenuItem[] = [
          { kind: "label", text: `${this.selectedIds.size} selected` },
          ...groupingActions(this.selectedComponents(), (u) => this.groupSelection(u)),
          { kind: "item", label: "Duplicate", shortcut: `${mod}D`, action: () => this.duplicate() },
          { kind: "separator" },
          { kind: "item", id: "align-left", label: "Align left", action: () => this.alignSelected("left") },
          { kind: "item", id: "center-h", label: "Align center", action: () => this.alignSelected("center-h") },
          { kind: "item", id: "align-right", label: "Align right", action: () => this.alignSelected("right") },
          { kind: "item", id: "align-top", label: "Align top", action: () => this.alignSelected("top") },
          { kind: "item", id: "center-v", label: "Align middle", action: () => this.alignSelected("center-v") },
          { kind: "item", id: "align-bottom", label: "Align bottom", action: () => this.alignSelected("bottom") },
        ];
        if (this.selectedIds.size >= 3) {
          items.push(
            { kind: "separator" },
            { kind: "item", id: "dist-h", label: "Distribute horizontally", action: () => this.distributeSelected("h") },
            { kind: "item", id: "dist-v", label: "Distribute vertically", action: () => this.distributeSelected("v") },
          );
        }
        items.push(
          { kind: "separator" },
          { kind: "item", id: "props", label: "Properties", action: () => this.onOpenProps?.() },
          { kind: "item", id: "delete", label: `Delete ${this.selectedIds.size} items`, shortcut: "Del", danger: true, action: () => this.removeSelected() },
        );
        showContextMenu(event.clientX, event.clientY, items);
        return;
      }
      const index = page.components.findIndex((c) => c.id === hit.id);
      const isTop = index >= page.components.length - 1;
      const isBottom = index <= 0;
      const kind = hit.role ?? hit.type;
      const kindLabel = hit.type === "barcode" ? "QR / Barcode" : kind.charAt(0).toUpperCase() + kind.slice(1);
      const items: ContextMenuItem[] = [{ kind: "label", text: kindLabel }];
      const paragraph = this.suggestion();
      if (paragraph.length)
        items.push({
          kind: "item",
          label: "Select whole paragraph",
          action: () => this.groupSelection(false, paragraph),
        });
      if (hit.groupId) items.push(...groupingActions([hit], (u) => this.groupSelection(u)));
      if (hit.type === "text") {
        items.push({ kind: "item", id: "edit-text", label: "Edit text", primary: true, shortcut: "Enter", action: () => this.startTextEdit() });
      } else if (hit.type === "barcode") {
        items.push({ kind: "item", id: "edit-barcode", label: "Edit QR / Barcode…", primary: true, action: () => void this.editBarcodeModal(hit) });
      } else if (hit.type === "image" && hit.role === "signature") {
        items.push({ kind: "item", id: "replace-signature", label: "Replace signature…", primary: true, action: () => void this.placeSignature(hit.x, hit.y, hit.id) });
      } else if (hit.type === "image") {
        items.push({
          kind: "item",
          id: "replace-image",
          label: "Replace image…",
          primary: true,
          action: () => {
            this.pendingImageId = hit.id;
            this.el<HTMLInputElement>("file").click();
          },
        });
      }
      if (items.length > 1) items.push({ kind: "separator" });
      items.push(
        { kind: "item", id: "copy", label: "Copy", shortcut: `${mod}C`, action: () => this.copySelected() },
        { kind: "item", id: "duplicate", label: "Duplicate", shortcut: `${mod}D`, action: () => this.duplicate() },
      );
      if (this.clipboard) {
        items.push({ kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteAt(point.x, point.y) });
      }
      items.push(
        { kind: "separator" },
        { kind: "item", id: "bring-front", label: "Bring to front", shortcut: `${mod}⇧]`, disabled: isTop, action: () => this.moveLayerTo("front") },
        { kind: "item", id: "bring-forward", label: "Bring forward", shortcut: `${mod}]`, disabled: isTop, action: () => this.nudgeLayer(1) },
        { kind: "item", id: "send-backward", label: "Send backward", shortcut: `${mod}[`, disabled: isBottom, action: () => this.nudgeLayer(-1) },
        { kind: "item", id: "send-back", label: "Send to back", shortcut: `${mod}⇧[`, disabled: isBottom, action: () => this.moveLayerTo("back") },
        { kind: "separator" },
        { kind: "item", id: "align-left", label: "Align left", action: () => this.alignSelected("left") },
        { kind: "item", id: "center-h", label: "Center horizontally", action: () => this.alignSelected("center-h") },
        { kind: "item", id: "align-right", label: "Align right", action: () => this.alignSelected("right") },
        { kind: "item", id: "center-v", label: "Center vertically", action: () => this.alignSelected("center-v") },
        { kind: "separator" },
        {
          kind: "item",
          id: "edit-link",
          label: hit.link ? "Edit Link (URI)…" : "Set / Edit Link (URI)…",
          action: () => {
            openLinkModal(hit.link, (link) => {
              this.selectSingle(hit.id);
              this.mutateSelected({ link }, link ? "Updated link" : "Removed link");
            });
          },
        },
        { kind: "item", id: "props", label: "Properties", action: () => this.onOpenProps?.() },
        { kind: "item", id: "delete", label: "Delete", shortcut: "Del", danger: true, action: () => this.removeSelected() },
      );
      showContextMenu(event.clientX, event.clientY, items);
      return;
    }

    await this.ensureTextItems(page);
    const textItem = this.hitText(point.x, point.y);
    if (this.selectedIds.size || this.originals.size) {
      this.selectSingle(null);
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
    }

    if (textItem) {
      this.selectSingle(null);
      this.originals.add(textItem);
      this.renderOverlay();
      const paragraph = this.suggestion(textItem);
      const items: ContextMenuItem[] = [
        { kind: "label", text: "PDF text" },
        ...(paragraph.length
          ? [
              {
                kind: "item" as const,
                label: "Select whole paragraph",
                action: () => this.groupSelection(false, paragraph),
              },
            ]
          : []),
        {
          kind: "item",
          id: "edit-pdf-text",
          label: "Edit this text",
          primary: true,
          action: () => this.editExistingText(textItem),
        },
        {
          kind: "item",
          id: "highlight-pdf-text",
          label: "Highlight this text",
          action: () => {
            const hl = clampComponent(
              {
                ...defaultComponent("highlight", textItem.x - 2, textItem.y - 1),
                name: `Highlight: ${textItem.text.slice(0, 18)}`,
                width: Math.max(8, textItem.width + 4),
                height: Math.max(8, textItem.height + 2),
              },
              page,
            );
            page.components.push(hl);
            this.selectSingle(hl.id);
            this.commit("Highlighted text");
          },
        },
        {
          kind: "item",
          id: "whiteout-pdf-text",
          label: "Whiteout this text",
          action: () => {
            const wo = clampComponent(
              {
                ...defaultComponent("whiteout", textItem.x - 1.5, textItem.y - 1.5),
                name: `Cover: ${textItem.text.slice(0, 18)}`,
                width: Math.max(8, textItem.width + 3),
                height: Math.max(8, textItem.height + 3),
                background: page.background || "#ffffff",
              },
              page,
            );
            page.components.push(wo);
            this.selectSingle(wo.id);
            this.commit("Covered text");
          },
        },
        { kind: "separator" },
        {
          kind: "item",
          id: "copy-pdf-text",
          label: "Copy text",
          action: () => {
            void navigator.clipboard?.writeText(textItem.text).catch(() => undefined);
            this.status = "Copied PDF text";
            this.renderStatus();
          },
        },
      ];
      if (this.clipboard) {
        items.push({ kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteAt(point.x, point.y) });
      }
      items.push(
        { kind: "separator" },
        { kind: "item", id: "page-props", label: "Page & document…", action: () => this.onOpenProps?.() },
      );
      showContextMenu(event.clientX, event.clientY, items);
      return;
    }

    const items: ContextMenuItem[] = [
      { kind: "label", text: `Page ${this.pageIndex + 1}` },
      { kind: "item", id: "add-text", label: "Add text here", action: () => this.placeComponent("text", point.x, point.y) },
      { kind: "item", id: "add-image", label: "Add image here…", action: () => this.placeComponent("image", point.x, point.y) },
      { kind: "item", id: "add-sign", label: "Add signature here…", action: () => void this.placeSignature(point.x, point.y) },
      { kind: "item", id: "add-barcode", label: "Add QR / Barcode here…", action: () => void this.insertBarcodeAt(point.x, point.y, point.pageIndex) },
      { kind: "item", id: "add-highlight", label: "Add highlight here", action: () => this.placeComponent("highlight", point.x, point.y) },
      { kind: "item", id: "add-whiteout", label: "Add whiteout here", action: () => this.placeComponent("whiteout", point.x, point.y) },
      { kind: "item", id: "add-rect", label: "Add rectangle here", action: () => this.placeComponent("rect", point.x, point.y) },
    ];
    if (this.clipboard) {
      items.push(
        { kind: "separator" },
        { kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteAt(point.x, point.y) },
      );
    }
    items.push(
      { kind: "separator" },
      { kind: "item", id: "undo", label: "Undo", shortcut: `${mod}Z`, disabled: !this.history.length, action: () => this.undo() },
      { kind: "item", id: "redo", label: "Redo", shortcut: `${mod}⇧Z`, disabled: !this.future.length, action: () => this.redo() },
      { kind: "item", id: "fit", label: "Fit to view", action: () => { this.userZoomed = false; this.fit(); } },
      { kind: "separator" },
      { kind: "item", id: "rotate-r", label: "Rotate page ⟳", action: () => this.rotatePage(90) },
      { kind: "item", id: "add-page", label: "Add blank page", action: () => this.addPage() },
      { kind: "item", id: "page-props", label: "Page & document…", action: () => this.onOpenProps?.() },
    );
    showContextMenu(event.clientX, event.clientY, items);
  }

  // ---- pages ---------------------------------------------------------------

  private addPage() {
    const current = this.current();
    const page = blankPage(current.width, current.height, `Page ${this.doc.pages.length + 1}`);
    this.doc.pages.splice(this.pageIndex + 1, 0, page);
    this.pageIndex += 1;
    this.selectSingle(null);
    this.commit("Added blank page");
    this.scrollToPage(this.pageIndex);
  }

  private duplicatePage() {
    const copy = structuredClone(this.current());
    copy.id = uid("page");
    copy.name = `${copy.name} copy`;
    const ids = new Map(copy.components.map((c) => [c.id, uid(c.type)]));
    copy.components = copy.components.map((c) => ({
      ...c,
      id: ids.get(c.id)!,
      ...(c.coverFor ? { coverFor: ids.get(c.coverFor) } : {}),
    }));
    freshGroups(copy.components, () => crypto.randomUUID());
    this.doc.pages.splice(this.pageIndex + 1, 0, copy);
    this.pageIndex += 1;
    this.selectSingle(null);
    this.commit("Duplicated page");
    this.scrollToPage(this.pageIndex);
  }

  private deletePage() {
    if (this.doc.pages.length <= 1) {
      this.status = "A document needs at least one page";
      this.renderStatus();
      return;
    }
    this.doc.pages.splice(this.pageIndex, 1);
    this.pageIndex = Math.min(this.pageIndex, this.doc.pages.length - 1);
    this.selectSingle(null);
    this.selectedPages.clear();
    this.commit("Deleted page");
    this.scrollToPage(this.pageIndex);
  }

  private movePage(direction: 1 | -1) {
    const next = this.pageIndex + direction;
    if (next < 0 || next >= this.doc.pages.length) return;
    const [page] = this.doc.pages.splice(this.pageIndex, 1);
    this.doc.pages.splice(next, 0, page!);
    this.pageIndex = next;
    this.commit(direction > 0 ? "Moved page down" : "Moved page up");
    this.scrollToPage(this.pageIndex);
  }

  /** Rotate the page view; layers turn with it so they stay on their content. */
  private rotatePage(by: 90 | -90) {
    const page = this.current();
    const { width, height, rotation } = rotatedSize(page, by);
    const old = { width: page.width, height: page.height };
    page.components = page.components.map((c) => {
      const rotated =
        by === 90
          ? { x: old.height - (c.y + c.height), y: c.x, width: c.height, height: c.width }
          : { x: c.y, y: old.width - (c.x + c.width), width: c.height, height: c.width };
      return { ...c, ...rotated };
    });
    page.width = width;
    page.height = height;
    page.rotation = rotation;
    this.commit(by > 0 ? "Rotated clockwise" : "Rotated counter-clockwise");
    this.scrollToPage(this.pageIndex);
  }

  // ---- keyboard ------------------------------------------------------------

  private onKey(event: KeyboardEvent) {
    if (this.root.hidden) return;
    if (this.barcodeModalOpen || document.querySelector(".dialog-backdrop")) return;
    if (event.code === "Space") this.spaceDown = true;
    const meta = event.metaKey || event.ctrlKey;
    if (meta && !event.altKey && event.key.toLowerCase() === "f") {
      if (this.optEl("find-bar") || this.optEl("find-input")) {
        event.preventDefault();
        this.finishTextEdit();
        this.openFind();
      }
      return;
    }
    if (this.eyedropper && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.cancelEyedropper("Eyedropper canceled");
      return;
    }
    const target = event.target as HTMLElement | null;
    const inField = isTextInputTarget(target);
    if (this.editing || inField) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (this.watermarkOpen && this.optEl("watermark-panel")?.contains(target)) {
          this.closeWatermarkPanel(true);
        } else if (this.findOpen && this.optEl("find-bar")?.contains(target)) {
          this.closeFind();
        } else {
          this.finishTextEdit();
          target?.blur();
          if (this.tool === "text" || this.tool === "edittext") {
            this.selectSingle(null);
            this.renderOverlay();
            this.renderLayers();
            this.renderProps();
          }
        }
      }
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const trigger = (id: string, fallback: () => void, enabled = true) => {
        const btn = this.optEl<HTMLButtonElement>(id);
        if (btn) {
          if (!btn.disabled) btn.click();
        } else if (enabled) {
          fallback();
        }
      };
      switch (event.code) {
        case "BracketLeft":
          event.preventDefault();
          trigger("page-rot-l", () => this.rotatePage(-90));
          return;
        case "BracketRight":
          event.preventDefault();
          trigger("page-rot-r", () => this.rotatePage(90));
          return;
        case "ArrowUp":
          event.preventDefault();
          trigger("page-up", () => this.movePage(-1), this.pageIndex > 0);
          return;
        case "ArrowDown":
          event.preventDefault();
          trigger("page-down", () => this.movePage(1), this.pageIndex < this.doc.pages.length - 1);
          return;
        case "KeyD":
          event.preventDefault();
          trigger("page-dup", () => this.duplicatePage());
          return;
        case "Backspace":
        case "Delete":
          if (!this.editing && this.selectedIds.size === 0 && !this.selectedId) {
            event.preventDefault();
            trigger("page-del", () => this.deletePage(), this.doc.pages.length > 1);
          }
          return;
        case "KeyS":
          event.preventDefault();
          trigger(
            "doc-split",
            () => this.onAction?.({ kind: "split", afterPage: this.pageIndex + 1 }),
            this.busyDocAction === null && this.pageIndex < this.doc.pages.length - 1,
          );
          return;
        case "KeyM":
          event.preventDefault();
          trigger("doc-merge", () => this.onAction?.({ kind: "merge" }), this.busyDocAction === null);
          return;
        case "KeyK":
          event.preventDefault();
          trigger(
            "doc-compress",
            () => {
              const level = this.optEl<HTMLSelectElement>("doc-compress-level")?.value as "light" | "medium" | "strong" | undefined;
              this.onAction?.({ kind: "compress", level: level ?? "medium" });
            },
            this.busyDocAction === null,
          );
          return;
      }
    }
    if (meta && !event.altKey && event.key.toLowerCase() === "g") {
      event.preventDefault();
      this.groupSelection(event.shiftKey);
      return;
    }
    if (meta && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (meta && event.key.toLowerCase() === "d") {
      event.preventDefault();
      this.duplicate();
      return;
    }
    if (meta && event.key.toLowerCase() === "c") {
      if (this.selected()) {
        event.preventDefault();
        this.copySelected();
      }
      return;
    }
    if (meta && event.key.toLowerCase() === "v") {
      if (this.clipboard) {
        event.preventDefault();
        this.pasteAt();
      }
      return;
    }
    if (meta && (event.code === "BracketLeft" || event.code === "BracketRight")) {
      if (this.selected()) {
        event.preventDefault();
        if (event.shiftKey) this.moveLayerTo(event.code === "BracketLeft" ? "back" : "front");
        else this.nudgeLayer(event.code === "BracketLeft" ? -1 : 1);
      }
      return;
    }
    if (!meta && !event.altKey && TOOL_KEYS[event.key.toLowerCase()]) {
      const nextTool = TOOL_KEYS[event.key.toLowerCase()]!;
      if (nextTool === "stamp") this.toggleStampPicker();
      else this.setTool(nextTool);
      return;
    }
    if (event.key === "Enter" && this.originals.size === 1 && !this.selectedIds.size) {
      event.preventDefault();
      this.editExistingText([...this.originals][0]);
      return;
    }
    if (event.key === "Enter" && this.selected()?.type === "text") {
      event.preventDefault();
      this.startTextEdit();
      return;
    }
    if (event.key === "Enter" && this.selected()?.type === "barcode") {
      event.preventDefault();
      const sel = this.selected();
      if (sel) void this.editBarcodeModal(sel);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      this.removeSelected();
      return;
    }
    if (event.key === "Escape") {
      if (this.docMenuOpen) {
        event.preventDefault();
        this.closeDocMenu();
        return;
      }
      if (this.stampPickerOpen) {
        event.preventDefault();
        this.closeStampPicker();
        this.setTool("select");
        return;
      }
      if (this.watermarkOpen) {
        event.preventDefault();
        this.closeWatermarkPanel(true);
        return;
      }
      if (this.findOpen) {
        event.preventDefault();
        this.closeFind();
        return;
      }
      this.selectSingle(null);
      this.setTool("select");
      this.render();
      return;
    }
    if (event.key === "PageDown" || (event.key === "ArrowRight" && !this.selected())) {
      this.goToPage(this.pageIndex + 1);
      return;
    }
    if (event.key === "PageUp" || (event.key === "ArrowLeft" && !this.selected())) {
      this.goToPage(this.pageIndex - 1);
      return;
    }
    const items = this.selectedComponents();
    if (!items.length) return;
    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    if (dx !== 0 || dy !== 0) {
      event.preventDefault();
      const page = this.current();
      const delta = translation(items, page, dx, dy);
      if (!delta.dx && !delta.dy) return;
      for (const c of items) {
        c.x += delta.dx;
        c.y += delta.dy;
      }
      this.commit("Nudged");
    }
  }

  private goToPage(index: number) {
    if (index < 0 || index >= this.doc.pages.length) return;
    this.finishTextEdit();
    this.pageIndex = index;
    this.selectSingle(null);
    this.render();
    this.scrollToPage(index);
    void this.ensureTextItems();
  }

  private duplicate() {
    const items = this.selectedComponents();
    if (!items.length) return;
    const { dx, dy } = translation(items, this.current(), 12, 12);
    const copies = structuredClone(items);
    freshGroups(copies, () => crypto.randomUUID());
    for (const c of copies) {
      delete c.replaces;
      delete c.coverFor;
      c.id = uid(c.type);
      c.x += dx;
      c.y += dy;
      c.name += " copy";
    }
    this.current().components.push(...copies);
    this.originals.clear();
    this.selectedIds = new Set(copies.map((c) => c.id));
    this.selectedId = copies[0].id;
    this.commit("Duplicated");
  }

  private undo() {
    closeActiveColorPopover(false);
    this.cancelEyedropper();
    this.finishTextEdit();
    const previous = this.history.pop();
    if (!previous) return;
    this.future.push(this.committed);
    this.doc = structuredClone(previous);
    this.committed = previous;
    this.clampSelection();
    this.status = "Undo";
    this.onChange?.(this.getDoc());
    this.render();
    if (this.findOpen) void this.runFind(false);
  }

  private redo() {
    closeActiveColorPopover(false);
    this.cancelEyedropper();
    const next = this.future.pop();
    if (!next) return;
    this.history.push(this.committed);
    this.doc = structuredClone(next);
    this.committed = next;
    this.clampSelection();
    this.status = "Redo";
    this.onChange?.(this.getDoc());
    this.render();
    if (this.findOpen) void this.runFind(false);
  }

  private clampSelection() {
    this.pageIndex = Math.min(this.pageIndex, this.doc.pages.length - 1);
    this.originals.clear();
    this.selectedIds = new Set(visibleSelection(this.current().components, this.selectedIds).map((i) => i.id));
    if (this.selectedId && !this.selectedIds.has(this.selectedId)) {
      this.selectedId = [...this.selectedIds].pop() ?? null;
    }
    for (const idx of [...this.selectedPages]) {
      if (idx < 0 || idx >= this.doc.pages.length) this.selectedPages.delete(idx);
    }
  }

  // ---- rendering -----------------------------------------------------------

  render() {
    this.el("deck-title").textContent = this.doc.title;
    this.renderTools();
    this.applyTransform();
    this.renderPages();
    this.renderOverlay();
    this.renderLayers();
    this.renderProps();
    this.renderThumbs();
    this.renderStatus();
    this.syncWatermarkButton();
    this.renderFindUI();
  }

  private renderTools() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
      button.classList.toggle("active", button.dataset.tool === this.tool);
    });
    const viewport = this.el("viewport");
    viewport.dataset.tool = this.tool;
    viewport.classList.toggle("edit-text", this.tool === "edittext");
  }

  private renderStatus() {
    this.el("status").textContent =
      `${this.status ? `${this.status} · ` : ""}${this.pageIndex + 1}/${this.doc.pages.length} · ${Math.round(this.zoom * 100)}%`;
  }

  private pageKey(page = this.current()): string {
    return `${page.sourceIndex}:${page.rotation}`;
  }

  /**
   * Bitmap for a page, sharp for the current zoom on this screen. Returns
   * the best one already rendered right away and, if that is not sharp
   * enough, renders a finer one and redraws when it lands.
   */
  private bitmapFor(page: Page, pageIndex = this.doc.pages.indexOf(page)): PageBitmap | undefined {
    if (page.sourceIndex < 0 || !this.source) return undefined;
    const cached = this.source.cached(page.sourceIndex, page.rotation);
    const scale = bitmapScaleFor(this.zoom, Math.max(page.width, page.height));
    if (cached && cached.scale >= scale) return cached;
    const key = this.pageKey(page);
    void this.source
      .render(page.sourceIndex, page.rotation, scale)
      .then(() => {
        const still = this.doc.pages[pageIndex];
        if (still && this.pageKey(still) === key) this.paintPageBitmap(pageIndex, still);
        if (!cached) this.renderThumbs();
      })
      .catch((error: unknown) => {
        console.error("Page render failed", error);
        this.status = SYNC_COPY.couldNotLoadPages;
        this.renderStatus();
      });
    return cached;
  }

  private createPageCanvas(bitmap: PageBitmap): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.className = "page-bg";
    this.drawPageCanvas(canvas, bitmap);
    return canvas;
  }

  private drawPageCanvas(canvas: HTMLCanvasElement, bitmap: PageBitmap) {
    if (canvas.dataset.bitmapUrl === bitmap.url) return;
    canvas.width = bitmap.canvas.width;
    canvas.height = bitmap.canvas.height;
    canvas.dataset.bitmapUrl = bitmap.url;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap.canvas, 0, 0);
    }
  }

  /** Swap in a sharper (or first) bitmap without rebuilding every layer. */
  private paintPageBitmap(index: number, page: Page) {
    const node = this.pageNode(index);
    if (!node) return;
    const bitmap = this.source?.cached(page.sourceIndex, page.rotation);
    if (!bitmap) return;
    const shown = node.querySelector<HTMLCanvasElement>("canvas.page-bg");
    if (shown) {
      this.drawPageCanvas(shown, bitmap);
      return;
    }
    node.querySelector(".page-loading")?.remove();
    node.prepend(this.createPageCanvas(bitmap));
  }

  /** After a zoom settles, fetch sharper bitmaps for pages near the viewport. */
  private scheduleSharpen() {
    window.clearTimeout(this.sharpenTimer);
    this.sharpenTimer = window.setTimeout(() => {
      const from = Math.max(0, this.pageIndex - 1);
      const to = Math.min(this.doc.pages.length - 1, this.pageIndex + 2);
      for (let i = from; i <= to; i++) {
        const page = this.doc.pages[i]!;
        const bitmap = this.bitmapFor(page, i);
        if (!bitmap) continue;
        const shown = this.pageNode(i)?.querySelector<HTMLCanvasElement>("canvas.page-bg");
        if (shown) this.drawPageCanvas(shown, bitmap);
      }
    }, 180);
  }

  private async ensureTextItems(page = this.current()) {
    if (page.sourceIndex < 0 || !this.source) return;
    const key = this.pageKey(page);
    if (this.textItems.has(key)) return;
    try {
      this.textItems.set(key, await this.source.textItems(page.sourceIndex, page.rotation));
    } catch (error) {
      console.error("Text extraction failed", error);
      this.textItems.set(key, []);
    }
  }

  private renderPages() {
    const pages = this.el("pages");
    pages.style.width = `${this.stageWidth()}px`;
    pages.replaceChildren(
      ...this.doc.pages.map((page, index) => {
        const wrap = document.createElement("div");
        wrap.className = "page-wrap";
        wrap.dataset.index = String(index);
        wrap.style.width = `${page.width}px`;

        const node = document.createElement("div");
        node.className = "page";
        node.style.width = `${page.width}px`;
        node.style.height = `${page.height}px`;
        node.style.background = page.background;

        const children: HTMLElement[] = [];
        const bitmap = this.bitmapFor(page, index);
        if (bitmap) {
          children.push(this.createPageCanvas(bitmap));
        } else if (page.sourceIndex >= 0) {
          const loading = document.createElement("div");
          loading.className = "page-loading";
          loading.textContent = this.source ? "Rendering page…" : "Loading PDF…";
          children.push(loading);
        }
        const cropAndHf: HTMLElement[] = [];
        if (page.cropBox) {
          const guide = document.createElement("div");
          guide.className = "page-crop-guide";
          guide.setAttribute("aria-hidden", "true");
          guide.style.left = `${page.cropBox.x}px`;
          guide.style.top = `${page.cropBox.y}px`;
          guide.style.width = `${page.cropBox.width}px`;
          guide.style.height = `${page.cropBox.height}px`;
          cropAndHf.push(guide);
        }
        const hf = this.doc.headerFooter;
        if (hf) {
          const expand = (raw: string | undefined) => {
            if (!raw) return "";
            const pageNum = (hf.startPage ?? 1) + index;
            const totalPages = this.doc.pages.length;
            const today = new Date().toISOString().slice(0, 10);
            return raw
              .replaceAll("{page}", String(pageNum))
              .replaceAll("{pages}", String(totalPages))
              .replaceAll("{date}", today)
              .replaceAll("{title}", this.doc.title);
          };
          const hl = expand(hf.headerLeft);
          const hc = expand(hf.headerCenter);
          const hr = expand(hf.headerRight);
          if (hl || hc || hr) {
            const hdr = document.createElement("div");
            hdr.className = "page-hf-preview header";
            hdr.setAttribute("aria-hidden", "true");
            if (hf.fontSize) hdr.style.fontSize = `${hf.fontSize}px`;
            if (hf.color) hdr.style.color = hf.color;
            for (const txt of [hl, hc, hr]) {
              const span = document.createElement("span");
              span.textContent = txt;
              hdr.append(span);
            }
            cropAndHf.push(hdr);
          }
          const fl = expand(hf.footerLeft);
          let fc = expand(hf.footerCenter);
          const fr = expand(hf.footerRight);
          if (!fc && hf.pageNumbers) {
            const pageNum = (hf.startPage ?? 1) + index;
            fc = `Page ${pageNum} of ${this.doc.pages.length}`;
          }
          if (fl || fc || fr) {
            const ftr = document.createElement("div");
            ftr.className = "page-hf-preview footer";
            ftr.setAttribute("aria-hidden", "true");
            if (hf.fontSize) ftr.style.fontSize = `${hf.fontSize}px`;
            if (hf.color) ftr.style.color = hf.color;
            for (const txt of [fl, fc, fr]) {
              const span = document.createElement("span");
              span.textContent = txt;
              ftr.append(span);
            }
            cropAndHf.push(ftr);
          }
        }

        node.replaceChildren(...children, ...page.components.map((component) => this.componentNode(component)), ...cropAndHf);

        const overlay = document.createElement("div");
        overlay.className = "page-overlay";

        wrap.append(node, overlay);
        return wrap;
      }),
    );
    this.renderWatermarkOverlays();
  }

  private componentNode(component: Component): HTMLElement {
    const el = document.createElement("div");
    el.className = "el";
    el.dataset.id = component.id;
    el.dataset.type = component.type;
    if (component.role) el.dataset.role = component.role;
    if (component.link) el.dataset.hasLink = "1";
    this.positionNode(el, component);
    if (component.redact) {
      el.style.opacity = "1";
      el.style.background = "#000000";
      el.style.borderRadius = "0";
      return el;
    }
    el.style.opacity = String(component.opacity);
    el.style.borderRadius = component.borderRadius != null ? `${component.borderRadius}px` : "";
    el.style.background = component.background ?? "";
    el.style.border = component.border ?? "";
    el.style.padding = component.padding != null ? `${component.padding}px` : "";
    el.style.mixBlendMode = component.blend ?? "";

    if (component.type === "text") {
      const text = document.createElement("div");
      text.className = "text";
      text.textContent = component.text ?? "";
      if (component.replaces && component.replaces === component.text) text.style.whiteSpace = "pre";
      text.style.fontSize = `${component.fontSize ?? 12}px`;
      text.style.fontWeight = String(component.fontWeight ?? 400);
      text.style.fontFamily = touchUpCssFontFamily(component.fontFamily);
      text.style.color = component.color ?? "#111111";
      text.style.textAlign = component.textAlign ?? "left";
      text.style.lineHeight = String(component.lineHeight ?? 1.25);
      el.append(text);
    } else if (component.type === "image") {
      if (component.src) {
        const img = document.createElement("img");
        img.src = component.src;
        img.alt = component.name;
        img.draggable = false;
        img.style.objectFit = component.objectFit ?? "contain";
        el.append(img);
      } else {
        const ph = document.createElement("div");
        ph.className = "image-ph";
        ph.textContent = "Drop an image";
        el.append(ph);
      }
    } else if (component.type === "arrow" || component.type === "pen") {
      this.renderVectorSvg(el, component);
    } else if (component.type === "barcode") {
      this.renderBarcodeContent(el, component);
    }
    return el;
  }

  private renderBarcodeContent(el: HTMLElement, component: Component) {
    let wrap = el.querySelector<HTMLElement>(".comp-barcode");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "comp-barcode";
      el.replaceChildren(wrap);
    }
    const bg = component.background;
    if (bg && bg !== "transparent") {
      el.style.background = bg;
      wrap.style.background = bg;
    } else {
      el.style.background = "transparent";
      wrap.style.background = "transparent";
    }
    const format: BarcodeFormat = component.barcodeFormat ?? "qrcode";
    const value = component.barcodeValue ?? "";
    const check = validateBarcodeValue(format, value);
    if (!check.ok) {
      const fallback = document.createElement("div");
      fallback.className = "comp-barcode-error";
      fallback.textContent = check.message;
      wrap.replaceChildren(fallback);
      return;
    }
    try {
      const svgMarkup = renderBarcodeSvg({
        format,
        value: check.content,
        barColor: component.color ?? "#111111",
        backgroundColor: bg,
        includeText: component.includeText ?? true,
      });
      const parsed = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
      const rootEl = !parsed.querySelector("parsererror") ? parsed.documentElement : null;
      if (rootEl && rootEl.localName.toLowerCase() === "svg") {
        const svgEl = document.importNode(rootEl, true) as unknown as SVGSVGElement;
        svgEl.style.width = "100%";
        svgEl.style.height = "100%";
        svgEl.style.display = "block";
        svgEl.style.pointerEvents = "none";
        wrap.replaceChildren(svgEl);
      } else {
        wrap.replaceChildren();
      }
    } catch (err) {
      const fallback = document.createElement("div");
      fallback.className = "comp-barcode-error";
      fallback.textContent = err instanceof Error ? err.message : "Invalid barcode";
      wrap.replaceChildren(fallback);
    }
  }

  private renderVectorSvg(el: HTMLElement, component: Component) {
    const ns = "http://www.w3.org/2000/svg";
    let svg = el.querySelector<SVGSVGElement>("svg");
    if (!svg) {
      svg = document.createElementNS(ns, "svg");
      el.replaceChildren(svg);
    }
    const w = Math.max(1, component.width);
    const h = Math.max(1, component.height);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "none");

    const color = component.color || (component.type === "arrow" ? "#dc2626" : "#111111");
    const strokeWidth = component.strokeWidth ?? (component.type === "arrow" ? 2.5 : 2);
    let pts: Point[] = [];
    if (component.points && component.points.length > 0) {
      pts = component.points;
    } else if (component.type === "arrow") {
      const endX = component.x2 !== undefined ? component.x2 - component.x : w;
      const endY = component.y2 !== undefined ? component.y2 - component.y : h / 2;
      const startY = component.x2 !== undefined || component.y2 !== undefined ? 0 : h / 2;
      pts = [
        { x: 0, y: startY },
        { x: endX, y: endY },
      ];
    }

    svg.replaceChildren();
    if (pts.length === 1) {
      const dot = document.createElementNS(ns, "circle");
      dot.setAttribute("cx", String(pts[0]!.x));
      dot.setAttribute("cy", String(pts[0]!.y));
      dot.setAttribute("r", String(Math.max(1, strokeWidth / 2)));
      dot.setAttribute("fill", color);
      svg.append(dot);
      return;
    }
    if (pts.length >= 2) {
      const poly = document.createElementNS(ns, "polyline");
      poly.setAttribute("points", pts.map((p) => `${p.x},${p.y}`).join(" "));
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", color);
      poly.setAttribute("stroke-width", String(strokeWidth));
      poly.setAttribute("stroke-linecap", "round");
      poly.setAttribute("stroke-linejoin", "round");
      svg.append(poly);

      if (component.type === "arrow" && component.arrowhead !== false) {
        const tail = pts[pts.length - 2]!;
        const tip = pts[pts.length - 1]!;
        const angle = Math.atan2(tip.y - tail.y, tip.x - tail.x);
        const headLen = Math.max(8, strokeWidth * 3.5);
        const spread = Math.PI / 6;
        const p1x = tip.x - headLen * Math.cos(angle - spread);
        const p1y = tip.y - headLen * Math.sin(angle - spread);
        const p2x = tip.x - headLen * Math.cos(angle + spread);
        const p2y = tip.y - headLen * Math.sin(angle + spread);
        const head = document.createElementNS(ns, "polygon");
        head.setAttribute("points", `${tip.x},${tip.y} ${p1x},${p1y} ${p2x},${p2y}`);
        head.setAttribute("fill", color);
        svg.append(head);
      }
    }
  }

  private renderOverlay() {
    this.root.querySelectorAll(".page-overlay").forEach((node) => node.replaceChildren());
    if (this.findOpen && this.findMatches.length) {
      this.findMatches.forEach((match, index) => {
        const overlay = this.overlayNode(match.pageIndex);
        if (!overlay) return;
        const box = document.createElement("div");
        box.className = index === this.findIndex ? "find-match active" : "find-match";
        box.style.left = `${match.x}px`;
        box.style.top = `${match.y}px`;
        box.style.width = `${match.width}px`;
        box.style.height = `${match.height}px`;
        overlay.append(box);
      });
    }
    if (this.drag?.kind === "marquee" && this.drag.moved) {
      const mOverlay = this.overlayNode(this.drag.pageIndex);
      if (mOverlay) {
        const mBox = document.createElement("div");
        mBox.className = "marquee-box";
        mBox.style.left = `${Math.min(this.drag.startPt.x, this.drag.currentPt.x)}px`;
        mBox.style.top = `${Math.min(this.drag.startPt.y, this.drag.currentPt.y)}px`;
        mBox.style.width = `${Math.abs(this.drag.currentPt.x - this.drag.startPt.x)}px`;
        mBox.style.height = `${Math.abs(this.drag.currentPt.y - this.drag.startPt.y)}px`;
        mOverlay.append(mBox);
      }
    }
    if (this.editing) return;
    const overlay = this.overlayNode();
    if (!overlay) return;
    const items = this.selectedComponents();
    const boxes = [...items, ...this.originals];
    if (boxes.length === 1 && !this.drag) {
      const paragraph = this.suggestion();
      if (paragraph.length) {
        const anchor = boxes[0];
        const pill = document.createElement("button");
        pill.className = "paragraph-action";
        pill.textContent = `Select whole paragraph (${paragraph.length} lines)`;
        pill.style.left = `${Math.max(0, Math.min(anchor.x, this.current().width - 226 / this.zoom))}px`;
        pill.style.top = `${anchor.y > 36 / this.zoom ? anchor.y - 35 / this.zoom : anchor.y + anchor.height + 4}px`;
        pill.style.transform = `scale(${1 / this.zoom})`;
        pill.onpointerdown = (e) => e.stopPropagation();
        pill.onclick = () => this.groupSelection(false, paragraph);
        overlay.append(pill);
      }
    }
    if (boxes.length > 1 || this.originals.size) {
      if (items.length > 1 && items[0].groupId && items.every((i) => i.groupId === items[0].groupId)) {
        const b = bounds(items);
        const outline = document.createElement("div");
        outline.className = "sel";
        outline.style.cssText = `left:${b.x - 2}px;top:${b.y - 2}px;width:${b.width + 4}px;height:${b.height + 4}px`;
        overlay.append(outline);
      }
      for (const item of boxes) {
        const box = document.createElement("div");
        box.className = "sel-multi";
        box.style.left = `${item.x}px`;
        box.style.top = `${item.y}px`;
        box.style.width = `${item.width}px`;
        box.style.height = `${item.height}px`;
        overlay.append(box);
      }
      return;
    }
    const selected = items[0];
    if (!selected) return;
    const box = document.createElement("div");
    box.className = "sel";
    box.style.left = `${selected.x}px`;
    box.style.top = `${selected.y}px`;
    box.style.width = `${selected.width}px`;
    box.style.height = `${selected.height}px`;
    for (const handle of HANDLES) {
      const node = document.createElement("div");
      node.className = `handle ${handle}`;
      node.dataset.handle = handle;
      box.append(node);
    }
    overlay.append(box);
  }

  private renderLayers() {
    const layers = this.el("layers");
    layers.replaceChildren();
    for (const component of [...this.current().components].reverse()) {
      if (component.coverFor) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "layer";
      button.dataset.active = String(this.selectedIds.has(component.id));
      button.innerHTML = `<small>${escape(component.role ?? component.type)}</small><span>${escape(component.name)}</span>`;
      button.addEventListener("click", (event) => {
        if (this.editing) this.finishTextEdit();
        if (event.shiftKey) {
          this.toggleMember(component);
        } else {
          this.selectSingle(component.id);
        }
        if (this.tool !== "select") {
          this.closeStampPicker();
          this.clearHoverState();
          this.tool = "select";
          this.status = "Select";
          this.renderTools();
          this.renderStatus();
        }
        this.renderPages();
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
      });
      layers.append(button);
    }
    if (!this.current().components.length) {
      const empty = document.createElement("p");
      empty.className = "layers-empty";
      empty.textContent = "No edits on this page yet.";
      layers.append(empty);
    }
  }

  private renderThumbs() {
    const thumbs = this.el("thumbs");
    thumbs.replaceChildren();
    this.doc.pages.forEach((page, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "thumb";
      button.dataset.active = String(index === this.pageIndex);
      button.style.background = page.background;
      button.style.aspectRatio = `${page.width} / ${page.height}`;
      const bitmap = page.sourceIndex >= 0 ? this.source?.cached(page.sourceIndex, page.rotation) : undefined;
      if (bitmap) {
        const img = document.createElement("img");
        img.src = bitmap.url;
        img.alt = "";
        img.draggable = false;
        button.append(img);
      }
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "thumb-check";
      check.checked = this.selectedPages.has(index);
      check.setAttribute("aria-label", `Select page ${index + 1}`);
      check.addEventListener("pointerdown", (e) => e.stopPropagation());
      check.addEventListener("click", (e) => {
        e.stopPropagation();
        if (check.checked) this.selectedPages.add(index);
        else this.selectedPages.delete(index);
        this.syncExtractButton();
      });
      button.append(check);

      const label = document.createElement("span");
      label.textContent = `${index + 1}`;
      button.append(label);
      button.title = page.name;
      button.addEventListener("click", () => this.goToPage(index));
      button.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const menuItems: ContextMenuItem[] = [
          { kind: "label", text: `Page ${index + 1}` },
          {
            kind: "item",
            id: "extract-page",
            label: `Extract Page ${index + 1}…`,
            action: () => this.onExtractPages?.([index + 1]),
          },
        ];
        if (this.selectedPages.size > 0) {
          menuItems.push({
            kind: "item",
            id: "extract-selected",
            label: `Extract Selected Pages (${this.selectedPages.size})…`,
            action: () => this.extractSelectedPages(),
          });
        }
        showContextMenu(event.clientX, event.clientY, menuItems);
      });
      thumbs.append(button);
    });
    this.syncExtractButton();
    thumbs.querySelector<HTMLElement>(".thumb[data-active='true']")?.scrollIntoView({
      inline: "nearest",
      block: "nearest",
    });
  }

  private syncExtractButton() {
    const btn = this.optEl<HTMLButtonElement>("extract-selected-btn");
    if (!btn) return;
    btn.hidden = this.selectedPages.size === 0;
    btn.textContent = `Extract (${this.selectedPages.size})`;
  }

  private extractSelectedPages() {
    if (!this.selectedPages.size) return;
    const pages = [...this.selectedPages].sort((a, b) => a - b).map((idx) => idx + 1);
    this.onExtractPages?.(pages);
  }

  private renderToolDefaultsProps(props: HTMLElement) {
    const tool = this.tool;
    if (tool === "select") {
      props.innerHTML = "";
      return;
    }

    const titles: Record<Exclude<Tool, "select">, string> = {
      pen: "Pen",
      arrow: "Arrow",
      rect: "Rectangle",
      highlight: "Highlight",
      whiteout: "Whiteout",
      text: "Text",
      edittext: "Edit Text",
      image: "Image",
      stamp: "Stamp",
      sign: "Signature",
      barcode: "QR / Barcode",
    };

    props.innerHTML = `<h2>${titles[tool]}</h2>`;

    const append = (el: HTMLElement) => props.appendChild(el);

    const makeHint = (text: string) => {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = text;
      return p;
    };

    const syncSwatchUI = (row: HTMLElement, hex: string) => {
      const norm = cssColorToHex(hex).toLowerCase();
      row.querySelectorAll<HTMLButtonElement>(".ink").forEach((btn) => {
        const active = (btn.dataset.color ?? "").toLowerCase() === norm;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        btn.style.boxShadow = active ? "" : "inset 0 0 0 1px var(--line-strong)";
      });
    };

    const makeColorField = (
      id: string,
      label: string,
      current: string,
      swatches: readonly string[] | null,
      onChange: (hex: string) => void,
    ) => {
      const field = document.createElement("div");
      field.className = "field";
      const lbl = document.createElement("label");
      lbl.htmlFor = id;
      lbl.textContent = label;
      field.appendChild(lbl);

      let rowRef: HTMLElement | null = null;
      const control = createColorControl({
        id,
        value: current,
        ariaLabel: label,
        compact: Boolean(swatches && swatches.length > 0),
        swatches: swatches ?? undefined,
        getDocumentColors: () => extractDocumentColors(this.doc),
        onEyedropper: (apply) => this.startEyedropper(apply),
        onInput: (hex) => {
          if (rowRef) syncSwatchUI(rowRef, hex);
          onChange(hex);
        },
        onChange: (hex) => {
          if (rowRef) syncSwatchUI(rowRef, hex);
          onChange(hex);
        },
      });

      if (swatches && swatches.length > 0) {
        const wrap = document.createElement("div");
        wrap.style.display = "flex";
        wrap.style.alignItems = "center";
        wrap.style.gap = "6px";
        wrap.style.flexWrap = "wrap";

        const row = document.createElement("div");
        row.className = "sig-inks";
        row.setAttribute("role", "radiogroup");
        row.setAttribute("aria-label", `${label} presets`);
        rowRef = row;

        for (const color of swatches) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "ink";
          btn.dataset.color = color;
          btn.style.setProperty("--ink", color);
          btn.title = color;
          btn.setAttribute("aria-label", color);
          btn.setAttribute("role", "radio");
          btn.addEventListener("click", () => {
            control.setValue(color);
            syncSwatchUI(row, color);
            onChange(color);
          });
          row.appendChild(btn);
        }
        syncSwatchUI(row, current);

        wrap.append(row, control.element);
        field.appendChild(wrap);
      } else {
        field.appendChild(control.element);
      }

      const setValue = (hex: string) => {
        control.setValue(hex);
        if (rowRef) syncSwatchUI(rowRef, hex);
      };
      return { field, control, setValue };
    };

    const makeOpacityField = (current: number, onChange: (opacity: number) => void) => {
      const pct = Math.round(clampNumber(current, 0.1, 1, 1) * 100);
      const field = document.createElement("div");
      field.className = "field";

      const lbl = document.createElement("label");
      lbl.htmlFor = "td-opacity";
      lbl.style.display = "flex";
      lbl.style.justifyContent = "space-between";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = "Opacity";
      const valSpan = document.createElement("span");
      valSpan.id = "td-opacity-val";
      valSpan.textContent = `${pct}%`;
      lbl.append(nameSpan, valSpan);

      const input = document.createElement("input");
      input.id = "td-opacity";
      input.type = "range";
      input.min = "10";
      input.max = "100";
      input.step = "1";
      input.value = String(pct);
      input.addEventListener("input", () => {
        const nextPct = clampNumber(Number(input.value), 10, 100, 100);
        valSpan.textContent = `${Math.round(nextPct)}%`;
        onChange(nextPct / 100);
      });

      field.append(lbl, input);
      return field;
    };

    const makeNumberField = (
      id: string,
      label: string,
      value: number,
      min: number,
      max: number,
      step: number,
      onChange: (n: number) => void,
    ) => {
      const field = document.createElement("div");
      field.className = "field";
      const lbl = document.createElement("label");
      lbl.htmlFor = id;
      lbl.textContent = label;
      const input = document.createElement("input");
      input.id = id;
      input.type = "number";
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(Math.round(value * 10) / 10);
      input.addEventListener("input", () => {
        const raw = Number(input.value);
        if (Number.isFinite(raw) && raw >= min && raw <= max) onChange(raw);
      });
      input.addEventListener("change", () => {
        const next = clampNumber(Number(input.value), min, max, value);
        input.value = String(Math.round(next * 10) / 10);
        onChange(next);
      });
      field.append(lbl, input);
      return field;
    };

    const makeSegmentedField = <T extends string>(
      label: string,
      options: Array<{ value: T; label: string }>,
      current: T,
      onChange: (val: T) => void,
    ) => {
      const field = document.createElement("div");
      field.className = "field";
      const lbl = document.createElement("label");
      lbl.textContent = label;

      const tabs = document.createElement("div");
      tabs.className = "tabs";
      tabs.style.display = "grid";
      tabs.style.gridTemplateColumns = `repeat(${options.length}, minmax(0, 1fr))`;

      const setActive = (val: T) => {
        tabs.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
          const active = btn.dataset.val === val;
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-pressed", String(active));
        });
      };

      for (const opt of options) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tab";
        btn.dataset.val = opt.value;
        btn.textContent = opt.label;
        btn.addEventListener("click", () => {
          setActive(opt.value);
          onChange(opt.value);
        });
        tabs.appendChild(btn);
      }
      setActive(current);

      field.append(lbl, tabs);
      return { field, setActive };
    };

    const makeSelectField = (
      id: string,
      label: string,
      options: readonly { value: string; label: string }[],
      current: string,
      onChange: (value: string) => void,
    ) => {
      const field = document.createElement("div");
      field.className = "field";
      const lbl = document.createElement("label");
      lbl.htmlFor = id;
      lbl.textContent = label;
      const select = document.createElement("select");
      select.id = id;
      for (const opt of options) {
        const option = document.createElement("option");
        option.value = opt.value;
        option.textContent = opt.label;
        if (opt.value === current) option.selected = true;
        select.appendChild(option);
      }
      select.addEventListener("change", () => onChange(select.value));
      field.append(lbl, select);
      return field;
    };

    const makeGrid = (...children: HTMLElement[]) => {
      const grid = document.createElement("div");
      grid.className = "xywh";
      grid.append(...children);
      return grid;
    };

    const INK_SWATCHES = ["#111827", "#dc2626", "#2563eb", "#16a34a", "#d97706"] as const;
    const HIGHLIGHT_SWATCHES = ["#fef08a", "#bbf7d0", "#bfdbfe", "#fbcfe8", "#fed7aa"] as const;
    const STAMP_SWATCHES = ["#16a34a", "#dc2626", "#d97706", "#2563eb", "#111827"] as const;

    if (tool === "pen") {
      const d = this.toolDefaults.pen;
      append(makeColorField("td-pen-color", "Color", d.color, INK_SWATCHES, (c) => (d.color = c)).field);
      append(makeNumberField("td-pen-width", "Stroke width", d.strokeWidth, 1, 16, 0.5, (n) => (d.strokeWidth = n)));
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(makeHint("Drag on the page to draw freehand."));
      return;
    }

    if (tool === "arrow") {
      const d = this.toolDefaults.arrow;
      append(makeColorField("td-arrow-color", "Color", d.color, INK_SWATCHES, (c) => (d.color = c)).field);
      append(makeNumberField("td-arrow-width", "Stroke width", d.strokeWidth, 1, 16, 0.5, (n) => (d.strokeWidth = n)));
      const checkField = document.createElement("div");
      checkField.className = "field";
      const checkLbl = document.createElement("label");
      checkLbl.className = "modal-check";
      checkLbl.style.marginTop = "0";
      const checkbox = document.createElement("input");
      checkbox.id = "td-arrow-head";
      checkbox.type = "checkbox";
      checkbox.checked = d.arrowhead;
      checkbox.addEventListener("change", () => (d.arrowhead = checkbox.checked));
      checkLbl.append(checkbox, document.createTextNode("Arrowhead"));
      checkField.appendChild(checkLbl);
      append(checkField);
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(makeHint("Drag on the page to draw an arrow."));
      return;
    }

    if (tool === "rect") {
      const d = this.toolDefaults.rect;
      const fillColorHex = d.fill === "transparent" ? "#ffffff" : cssColorToHex(d.fill);
      let fillColorRef: ColorControl | null = null;
      const fillToggle = makeSegmentedField<"transparent" | "filled">(
        "Fill",
        [
          { value: "transparent", label: "Transparent" },
          { value: "filled", label: "Filled" },
        ],
        d.fillEnabled ? "filled" : "transparent",
        (val) => {
          d.fillEnabled = val === "filled";
          if (d.fillEnabled && d.fill === "transparent") {
            d.fill = fillColorRef?.getValue() || "#ffffff";
          }
        },
      );
      append(fillToggle.field);
      const fillColor = makeColorField("td-rect-fill", "Fill color", fillColorHex, null, (c) => {
        d.fill = c;
        d.fillEnabled = true;
        fillToggle.setActive("filled");
      });
      fillColorRef = fillColor.control;
      append(fillColor.field);
      append(makeColorField("td-rect-border-color", "Border color", d.borderColor, null, (c) => (d.borderColor = c)).field);
      append(
        makeGrid(
          makeNumberField("td-rect-border-w", "Border width", d.borderWidth, 0, 12, 1, (n) => (d.borderWidth = n)),
          makeNumberField("td-rect-radius", "Radius", d.borderRadius, 0, 32, 1, (n) => (d.borderRadius = n)),
        ),
      );
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(
        makeGrid(
          makeNumberField("td-rect-w", "Width", d.width, 12, 1200, 1, (n) => (d.width = n)),
          makeNumberField("td-rect-h", "Height", d.height, 12, 1200, 1, (n) => (d.height = n)),
        ),
      );
      return;
    }

    if (tool === "highlight") {
      const d = this.toolDefaults.highlight;
      append(makeColorField("td-hl-color", "Highlight color", d.fill, HIGHLIGHT_SWATCHES, (c) => (d.fill = c)).field);
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(
        makeGrid(
          makeNumberField("td-hl-w", "Width", d.width, 12, 1200, 1, (n) => (d.width = n)),
          makeNumberField("td-hl-h", "Height", d.height, 8, 1200, 1, (n) => (d.height = n)),
        ),
      );
      return;
    }

    if (tool === "whiteout") {
      const d = this.toolDefaults.whiteout;
      append(makeColorField("td-wo-fill", "Fill color", d.fill, null, (c) => (d.fill = c)).field);
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(
        makeGrid(
          makeNumberField("td-wo-w", "Width", d.width, 12, 1200, 1, (n) => (d.width = n)),
          makeNumberField("td-wo-h", "Height", d.height, 8, 1200, 1, (n) => (d.height = n)),
        ),
      );
      return;
    }

    if (tool === "text") {
      const d = this.toolDefaults.text;
      const fontOptions = TOUCHUP_FONT_FAMILIES.map((f) => ({ value: f.id, label: f.label }));
      append(
        makeSelectField(
          "td-text-font",
          "Font",
          fontOptions,
          normalizeTouchUpFontFamily(d.fontFamily) ?? TOUCHUP_DEFAULT_FONT_FAMILY,
          (val) => (d.fontFamily = val),
        ),
      );
      append(makeNumberField("td-text-size", "Font size", d.fontSize, 8, 72, 1, (n) => (d.fontSize = n)));
      append(
        makeSegmentedField<"normal" | "bold">(
          "Weight",
          [
            { value: "normal", label: "Regular" },
            { value: "bold", label: "Bold" },
          ],
          d.fontWeight,
          (val) => (d.fontWeight = val),
        ).field,
      );
      append(makeColorField("td-text-color", "Color", d.color, null, (c) => (d.color = c)).field);
      append(
        makeSegmentedField<"left" | "center" | "right">(
          "Align",
          [
            { value: "left", label: "Left" },
            { value: "center", label: "Center" },
            { value: "right", label: "Right" },
          ],
          d.textAlign,
          (val) => (d.textAlign = val),
        ).field,
      );
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(makeNumberField("td-text-w", "Width", d.width, 24, 1200, 1, (n) => (d.width = n)));
      return;
    }

    if (tool === "edittext") {
      const d = this.toolDefaults.edittext;
      const fontOptions = TOUCHUP_FONT_FAMILIES.map((f) => ({ value: f.id, label: f.label }));
      append(
        makeSelectField(
          "td-et-font",
          "Font",
          fontOptions,
          normalizeTouchUpFontFamily(d.fontFamily) ?? TOUCHUP_DEFAULT_FONT_FAMILY,
          (val) => (d.fontFamily = val),
        ),
      );
      append(makeColorField("td-et-color", "Color", d.color, null, (c) => (d.color = c)).field);
      append(
        makeSegmentedField<"normal" | "bold">(
          "Weight",
          [
            { value: "normal", label: "Regular" },
            { value: "bold", label: "Bold" },
          ],
          d.fontWeight,
          (val) => (d.fontWeight = val),
        ).field,
      );
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(makeHint("Click any text on the page to edit it."));
      return;
    }

    if (tool === "image") {
      const d = this.toolDefaults.image;
      append(
        makeSegmentedField<"contain" | "cover">(
          "Object fit",
          [
            { value: "contain", label: "Contain" },
            { value: "cover", label: "Cover" },
          ],
          d.objectFit,
          (val) => (d.objectFit = val),
        ).field,
      );
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));
      append(
        makeGrid(
          makeNumberField("td-img-w", "Width", d.width, 16, 1200, 1, (n) => (d.width = n)),
          makeNumberField("td-img-h", "Height", d.height, 16, 1200, 1, (n) => (d.height = n)),
        ),
      );
      const row = document.createElement("div");
      row.className = "prop-row";
      row.style.padding = "0 6px";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn primary";
      btn.id = "td-choose-image";
      btn.textContent = "Choose image…";
      btn.addEventListener("click", () => {
        const center = this.visiblePageCenter();
        this.placeComponent("image", center.x, center.y, true);
      });
      row.appendChild(btn);
      append(row);
      return;
    }

    if (tool === "stamp") {
      const d = this.toolDefaults.stamp;
      const presets = ["APPROVED", "CONFIDENTIAL", "DRAFT", "REVIEWED", "URGENT", "FINAL"] as const;

      const presetField = document.createElement("div");
      presetField.className = "field";
      const presetLbl = document.createElement("label");
      presetLbl.textContent = "Preset";
      const chipsGrid = document.createElement("div");
      chipsGrid.style.display = "grid";
      chipsGrid.style.gridTemplateColumns = "repeat(2, minmax(0, 1fr))";
      chipsGrid.style.gap = "6px";

      const syncPresetUI = (activePreset: string) => {
        chipsGrid.querySelectorAll<HTMLButtonElement>(".stamp-chip").forEach((chip) => {
          const active = chip.dataset.stamp === activePreset;
          chip.classList.toggle("active", active);
          chip.setAttribute("aria-pressed", String(active));
          chip.style.borderColor = active ? "var(--accent)" : "";
          chip.style.background = active ? "var(--accent-soft)" : "";
        });
      };

      let syncStampColor: ((hex: string) => void) | null = null;
      for (const preset of presets) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "stamp-chip";
        chip.dataset.stamp = preset;
        chip.textContent = preset;
        chip.addEventListener("click", () => {
          d.preset = preset;
          this.stampColorCustomized = false;
          d.color = STAMP_PRESETS[preset]?.color ?? d.color;
          syncPresetUI(preset);
          syncStampColor?.(d.color);
        });
        chipsGrid.appendChild(chip);
      }
      syncPresetUI(d.preset);
      presetField.append(presetLbl, chipsGrid);
      append(presetField);

      const stampColor = makeColorField("td-stamp-color", "Color", d.color, STAMP_SWATCHES, (c) => {
        this.stampColorCustomized = true;
        d.color = c;
      });
      syncStampColor = stampColor.setValue;
      append(stampColor.field);
      append(makeOpacityField(d.opacity, (op) => (d.opacity = op)));

      const row = document.createElement("div");
      row.className = "prop-row";
      row.style.padding = "0 6px";
      const placeBtn = document.createElement("button");
      placeBtn.type = "button";
      placeBtn.className = "btn primary";
      placeBtn.id = "td-place-stamp";
      placeBtn.textContent = "Place on current page";
      placeBtn.addEventListener("click", () => {
        this.placeStampPreset(d.preset);
      });
      row.appendChild(placeBtn);
      append(row);
      append(makeHint("Choose a preset or click the page to place."));
      return;
    }

    if (tool === "sign") {
      append(makeHint("Click the page where your signature should go, or open the signature pad now."));
      const row = document.createElement("div");
      row.className = "prop-row";
      row.style.padding = "0 6px";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn primary";
      btn.id = "td-open-sign";
      btn.textContent = "Draw or choose signature";
      btn.addEventListener("click", () => {
        const center = this.visiblePageCenter();
        void this.placeSignature(center.x, center.y);
      });
      row.appendChild(btn);
      append(row);
      return;
    }

    if (tool === "barcode") {
      const d = this.toolDefaults.barcode;

      const fmtField = document.createElement("div");
      fmtField.className = "field";
      const fmtLbl = document.createElement("label");
      fmtLbl.htmlFor = "def-barcode-format";
      fmtLbl.textContent = "Format";
      const fmtSelect = document.createElement("select");
      fmtSelect.id = "def-barcode-format";
      for (const fmt of BARCODE_FORMATS) {
        const opt = document.createElement("option");
        opt.value = fmt;
        opt.textContent = BARCODE_FORMAT_LABELS[fmt];
        if (fmt === d.format) opt.selected = true;
        fmtSelect.appendChild(opt);
      }
      fmtField.append(fmtLbl, fmtSelect);
      append(fmtField);

      const valField = document.createElement("div");
      valField.className = "field";
      const valLbl = document.createElement("label");
      valLbl.htmlFor = "def-barcode-value";
      valLbl.textContent = "Default value";
      const valInput = document.createElement("input");
      valInput.id = "def-barcode-value";
      valInput.type = "text";
      valInput.value = d.value;
      valInput.placeholder = BARCODE_DEFAULT_VALUES[d.format];
      const valErr = document.createElement("p");
      valErr.className = "modal-error";
      valErr.hidden = true;
      valField.append(valLbl, valInput, valErr);
      append(valField);

      const barColor = makeColorField("def-barcode-color", "Bar color", d.color, null, (c) => {
        d.color = c;
      });
      append(barColor.field);

      const bgField = document.createElement("div");
      bgField.className = "field";
      const bgLbl = document.createElement("label");
      bgLbl.htmlFor = "def-barcode-bg";
      bgLbl.textContent = "Background";
      const bgTransLbl = document.createElement("label");
      bgTransLbl.className = "modal-check";
      const bgTransCb = document.createElement("input");
      bgTransCb.id = "def-barcode-bg-transparent";
      bgTransCb.type = "checkbox";
      bgTransCb.checked = d.background === "transparent";
      bgTransLbl.append(bgTransCb, document.createTextNode("Transparent"));
      const bgControl = createColorControl({
        id: "def-barcode-bg",
        value: d.background === "transparent" ? "#ffffff" : cssColorToHex(d.background),
        ariaLabel: "Barcode background color",
        getDocumentColors: () => extractDocumentColors(this.doc),
        onEyedropper: (apply) => this.startEyedropper(apply),
        onInput: (hex) => {
          bgTransCb.checked = false;
          d.background = hex;
        },
        onChange: (hex) => {
          bgTransCb.checked = false;
          d.background = hex;
        },
      });
      bgField.append(bgLbl, bgControl.element, bgTransLbl);
      append(bgField);

      bgTransCb.addEventListener("change", () => {
        d.background = bgTransCb.checked ? "transparent" : bgControl.getValue() || "#ffffff";
      });

      const incField = document.createElement("div");
      incField.className = "field";
      const incLbl = document.createElement("label");
      incLbl.className = "modal-check";
      incLbl.style.marginTop = "0";
      const incCb = document.createElement("input");
      incCb.id = "def-barcode-include-text";
      incCb.type = "checkbox";
      incCb.checked = d.includeText;
      const syncIncludeTextUI = (fmt: BarcodeFormat) => {
        const is1d = isLinearBarcodeFormat(fmt);
        incCb.disabled = !is1d;
        incLbl.style.opacity = is1d ? "" : "0.55";
      };
      syncIncludeTextUI(d.format);
      incCb.addEventListener("change", () => {
        d.includeText = incCb.checked;
      });
      incLbl.append(incCb, document.createTextNode("Show human-readable text"));
      incField.appendChild(incLbl);
      append(incField);

      const syncValCheck = (fmt: BarcodeFormat, raw: string) => {
        const check = validateBarcodeValue(fmt, raw);
        if (check.ok) {
          valErr.hidden = true;
          d.value = raw;
        } else {
          valErr.textContent = check.message;
          valErr.hidden = false;
        }
      };

      fmtSelect.addEventListener("change", () => {
        const prevFmt = d.format;
        const nextFmt = fmtSelect.value as BarcodeFormat;
        d.format = nextFmt;
        valInput.placeholder = BARCODE_DEFAULT_VALUES[nextFmt];
        if (valInput.value === BARCODE_DEFAULT_VALUES[prevFmt] || !validateBarcodeValue(nextFmt, valInput.value).ok) {
          valInput.value = BARCODE_DEFAULT_VALUES[nextFmt];
          d.value = valInput.value;
          valErr.hidden = true;
        } else {
          syncValCheck(nextFmt, valInput.value);
        }
        syncIncludeTextUI(nextFmt);
      });

      valInput.addEventListener("input", () => {
        syncValCheck(d.format, valInput.value);
      });

      const row = document.createElement("div");
      row.className = "prop-row";
      row.style.padding = "0 6px";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn primary";
      btn.id = "def-barcode-insert";
      btn.textContent = "Insert QR / Barcode…";
      btn.addEventListener("click", () => {
        const center = this.visiblePageCenter();
        void this.insertBarcodeAt(center.x, center.y, this.pageIndex);
      });
      row.appendChild(btn);
      append(row);
      append(makeHint("Click the page to place a QR code or barcode."));
    }
  }

  private startEyedropper(apply: (hex: string) => void) {
    this.cancelEyedropper();
    closeContextMenu();
    this.finishTextEdit();
    this.clearHoverState();
    const pill = document.createElement("div");
    pill.className = "eyedropper-pill";
    pill.hidden = true;
    const swatch = document.createElement("span");
    swatch.className = "eyedropper-pill-swatch";
    const text = document.createElement("span");
    text.className = "eyedropper-pill-text";
    text.textContent = "Click page to pick";
    pill.append(swatch, text);
    document.body.appendChild(pill);
    this.eyedropper = { apply, pill };
    this.el("viewport").dataset.eyedropper = "1";
    this.status = "Eyedropper: click page to pick color (Esc to cancel)";
    this.renderStatus();
  }

  private cancelEyedropper(statusMsg?: string) {
    if (!this.eyedropper) return;
    this.eyedropper.pill.remove();
    this.eyedropper = null;
    delete this.el("viewport").dataset.eyedropper;
    if (statusMsg) {
      this.status = statusMsg;
      this.renderStatus();
    }
  }

  private samplePageColorAt(clientX: number, clientY: number): { pageIndex: number; hex: string } | null {
    for (let i = 0; i < this.doc.pages.length; i++) {
      const pageEl = this.pageNode(i);
      if (!pageEl) continue;
      const rect = pageEl.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) continue;
      const bgCanvas = pageEl.querySelector<HTMLCanvasElement>("canvas.page-bg");
      if (bgCanvas && bgCanvas.width > 0 && bgCanvas.height > 0) {
        const px = Math.max(0, Math.min(bgCanvas.width - 1, Math.floor(((clientX - rect.left) / rect.width) * bgCanvas.width)));
        const py = Math.max(0, Math.min(bgCanvas.height - 1, Math.floor(((clientY - rect.top) / rect.height) * bgCanvas.height)));
        const ctx = bgCanvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          const data = ctx.getImageData(px, py, 1, 1).data;
          if (data[3]! > 0) {
            return { pageIndex: i, hex: rgbToHex(data[0]!, data[1]!, data[2]!) };
          }
        }
      }
      return { pageIndex: i, hex: cssColorToHex(this.doc.pages[i]!.background || "#ffffff") };
    }
    return null;
  }

  private updateEyedropperPill(clientX: number, clientY: number) {
    if (!this.eyedropper) return;
    const { pill } = this.eyedropper;
    const sample = this.samplePageColorAt(clientX, clientY);
    const swatch = pill.querySelector<HTMLElement>(".eyedropper-pill-swatch");
    const text = pill.querySelector<HTMLElement>(".eyedropper-pill-text");
    if (sample) {
      if (swatch) {
        swatch.style.backgroundColor = sample.hex;
        swatch.hidden = false;
      }
      if (text) text.textContent = sample.hex;
    } else {
      if (swatch) swatch.hidden = true;
      if (text) text.textContent = "Click page to pick";
    }
    pill.hidden = false;
    const margin = 8;
    const rect = pill.getBoundingClientRect();
    const w = rect.width || 110;
    const h = rect.height || 28;
    const x = Math.max(margin, Math.min(window.innerWidth - w - margin, clientX + 16));
    const y = Math.max(margin, Math.min(window.innerHeight - h - margin, clientY + 16));
    pill.style.left = `${Math.round(x)}px`;
    pill.style.top = `${Math.round(y)}px`;
  }

  private previewSelected(patch: Partial<Component>) {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    const updated = clampComponent({ ...page.components[index]!, ...patch }, page);
    page.components[index] = updated;
    const el = this.root.querySelector<HTMLElement>(`.el[data-id="${updated.id}"]`);
    if (!el) return;
    if (updated.redact) return;
    if (patch.background !== undefined) {
      el.style.background = updated.background ?? "";
    }
    if (updated.type === "text" && patch.color !== undefined) {
      const textEl = el.querySelector<HTMLElement>(".text");
      if (textEl) textEl.style.color = updated.color ?? "#111111";
    } else if (updated.type === "arrow" || updated.type === "pen") {
      this.renderVectorSvg(el, updated);
    } else if (updated.type === "barcode") {
      this.renderBarcodeContent(el, updated);
    }
  }

  private commitSelectedColor(patch: Partial<Component>, label: string) {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    const updated = clampComponent({ ...page.components[index]!, ...patch }, page);
    page.components[index] = updated;
    if (hasOpenColorPopoverInside(this.optEl("props"))) {
      this.commit(label, false);
      this.renderPages();
      this.renderOverlay();
      this.renderLayers();
      this.renderThumbs();
      this.renderStatus();
    } else {
      this.commit(label, true);
    }
  }

  private previewPageBackground(hex: string) {
    this.current().background = hex;
    const pageEl = this.pageNode(this.pageIndex);
    if (pageEl) pageEl.style.background = hex;
  }

  private commitPageBackground(hex: string) {
    this.current().background = hex;
    const pageEl = this.pageNode(this.pageIndex);
    if (pageEl) pageEl.style.background = hex;
    if (hasOpenColorPopoverInside(this.optEl("props"))) {
      this.commit("Page background", false);
      this.renderPages();
      this.renderOverlay();
      this.renderLayers();
      this.renderThumbs();
      this.renderStatus();
    } else {
      this.commit("Page background", true);
    }
  }

  private renderProps() {
    const props = this.el("props");
    const selectedList = this.selectedComponents();
    const selected = selectedList.length === 1 ? selectedList[0] : this.selected();
    this.onSelectionChange?.(selected, this.pageIndex, this.tool);
    const propsCtx = `${this.pageIndex}:${selectedList.map((c) => c.id).sort().join(",")}:${this.tool}:${selected?.type ?? ""}:${selected?.role ?? ""}:${this.current().sourceIndex}`;
    if (propsCtx !== this.lastPropsCtx) {
      if (hasOpenColorPopoverInside(props)) closeActiveColorPopover(false);
      this.lastPropsCtx = propsCtx;
    } else if (
      hasOpenColorPopoverInside(props) ||
      (props.contains(document.activeElement) && document.activeElement?.matches("input, textarea, select"))
    ) {
      if (selected) this.syncPropValues(selected);
      this.applyDocActionBusy();
      return;
    }
    if (selectedList.length > 1) {
      props.innerHTML = `
        <h2>${selectedList.length} selected</h2>
        <div class="field"><label>Align</label></div>
        <div class="prop-row">
          <button class="btn" id="multi-align-l" type="button">Left</button>
          <button class="btn" id="multi-align-ch" type="button">Center</button>
          <button class="btn" id="multi-align-r" type="button">Right</button>
        </div>
        <div class="prop-row">
          <button class="btn" id="multi-align-t" type="button">Top</button>
          <button class="btn" id="multi-align-cv" type="button">Middle</button>
          <button class="btn" id="multi-align-b" type="button">Bottom</button>
        </div>
        ${
          selectedList.length >= 3
            ? `<div class="field"><label>Distribute</label></div>
               <div class="prop-row">
                 <button class="btn" id="multi-dist-h" type="button">Horizontal</button>
                 <button class="btn" id="multi-dist-v" type="button">Vertical</button>
               </div>`
            : ""
        }
        <div class="prop-row">
          <button class="btn danger" id="multi-delete" type="button" title="Delete selected (${IS_MAC ? "⌫" : "Del"})"><span>Delete ${selectedList.length} selected</span></button>
        </div>
      `;
      props.querySelector("#multi-align-l")?.addEventListener("click", () => this.alignSelected("left"));
      props.querySelector("#multi-align-ch")?.addEventListener("click", () => this.alignSelected("center-h"));
      props.querySelector("#multi-align-r")?.addEventListener("click", () => this.alignSelected("right"));
      props.querySelector("#multi-align-t")?.addEventListener("click", () => this.alignSelected("top"));
      props.querySelector("#multi-align-cv")?.addEventListener("click", () => this.alignSelected("center-v"));
      props.querySelector("#multi-align-b")?.addEventListener("click", () => this.alignSelected("bottom"));
      props.querySelector("#multi-dist-h")?.addEventListener("click", () => this.distributeSelected("h"));
      props.querySelector("#multi-dist-v")?.addEventListener("click", () => this.distributeSelected("v"));
      props.querySelector("#multi-delete")?.addEventListener("click", () => this.removeSelected());
      return;
    }
    if (!selected) {
      if (this.tool !== "select") {
        this.renderToolDefaultsProps(props);
        return;
      }
      const page = this.current();
      props.innerHTML = `
        <h2>Page ${this.pageIndex + 1}</h2>
        <div class="field"><label>Name</label><input id="page-name" value="${escape(page.name)}" /></div>
        <div class="field"><label>Size</label><div class="readout">${pageSizeLabel(page)}${page.sourceIndex >= 0 ? "" : " · blank"}</div></div>
        ${page.sourceIndex < 0 ? `<div class="field"><label for="page-bg">Background</label><div id="page-bg-slot"></div></div>` : ""}
        <div class="prop-row">
          <button class="btn" id="page-rot-l" type="button" title="Rotate counter-clockwise (${altLabel("[")})"><span>⟲ Rotate</span></button>
          <button class="btn" id="page-rot-r" type="button" title="Rotate clockwise (${altLabel("]")})"><span>Rotate ⟳</span></button>
        </div>
        <div class="prop-row">
          <button class="btn" id="page-up" type="button" title="Move page up (${altLabel("↑")})" ${this.pageIndex === 0 ? "disabled" : ""}><span>Move up</span></button>
          <button class="btn" id="page-down" type="button" title="Move page down (${altLabel("↓")})" ${this.pageIndex === this.doc.pages.length - 1 ? "disabled" : ""}><span>Move down</span></button>
        </div>
        <div class="prop-row">
          <button class="btn" id="page-dup" type="button" title="Duplicate page (${altLabel("D")})"><span>Duplicate</span></button>
          <button class="btn danger" id="page-del" type="button" title="Delete page (${altLabel(IS_MAC ? "⌫" : "Del")})" ${this.doc.pages.length <= 1 ? "disabled" : ""}><span>Delete page</span></button>
        </div>
        <div class="field"><label>Document title</label><input id="doc-name" value="${escape(this.doc.title)}" /></div>
        <h2 class="props-sub">Document</h2>
        <div class="prop-row">
          <button class="btn" id="doc-split" type="button" title="Two files: pages 1-${this.pageIndex + 1} and the rest (${altLabel("S")})" ${this.pageIndex >= this.doc.pages.length - 1 ? "disabled" : ""}><span>Split after this page</span></button>
        </div>
        <div class="prop-row">
          <button class="btn" id="doc-merge" type="button" title="Append the pages of another PDF (${altLabel("M")})"><span>Merge PDF…</span></button>
        </div>
        <div class="prop-row">
          <select id="doc-compress-level" aria-label="Compression level">
            <option value="light">Light</option>
            <option value="medium" selected>Medium</option>
            <option value="strong">Strong</option>
          </select>
          <button class="btn" id="doc-compress" type="button" title="Smaller file: images are downsampled and re-encoded (${altLabel("K")})"><span>Compress</span></button>
        </div>
      `;
      this.bindField("page-name", (value) => {
        this.current().name = value;
        this.commit("Renamed page");
      });
      const pageBgSlot = props.querySelector<HTMLElement>("#page-bg-slot");
      if (pageBgSlot) {
        const pageBgCtrl = createColorControl({
          id: "page-bg",
          value: page.background,
          ariaLabel: "Page background color",
          getDocumentColors: () => extractDocumentColors(this.doc),
          onEyedropper: (apply) => this.startEyedropper(apply),
          onInput: (hex) => this.previewPageBackground(hex),
          onChange: (hex) => this.commitPageBackground(hex),
        });
        pageBgSlot.replaceWith(pageBgCtrl.element);
      }
      this.bindField("doc-name", (value) => {
        this.doc.title = value;
        this.commit("Renamed document");
      });
      props.querySelector("#page-rot-l")?.addEventListener("click", () => this.rotatePage(-90));
      props.querySelector("#page-rot-r")?.addEventListener("click", () => this.rotatePage(90));
      props.querySelector("#page-up")?.addEventListener("click", () => this.movePage(-1));
      props.querySelector("#page-down")?.addEventListener("click", () => this.movePage(1));
      props.querySelector("#page-dup")?.addEventListener("click", () => this.duplicatePage());
      props.querySelector("#page-del")?.addEventListener("click", () => this.deletePage());
      props.querySelector("#doc-split")?.addEventListener("click", () => this.onAction?.({ kind: "split", afterPage: this.pageIndex + 1 }));
      props.querySelector("#doc-merge")?.addEventListener("click", () => this.onAction?.({ kind: "merge" }));
      props.querySelector("#doc-compress")?.addEventListener("click", () => {
        const level = props.querySelector<HTMLSelectElement>("#doc-compress-level")?.value as "light" | "medium" | "strong" | undefined;
        this.onAction?.({ kind: "compress", level: level ?? "medium" });
      });
      this.applyDocActionBusy();
      return;
    }

    const kind = selected.type === "barcode" ? "QR / Barcode" : (selected.role ?? selected.type);
    const barcodeFmt: BarcodeFormat = selected.barcodeFormat ?? "qrcode";
    const barcodeIs1d = isLinearBarcodeFormat(barcodeFmt);
    const barcodeBgTransparent = selected.background === "transparent";
    const selectedFontId = normalizeTouchUpFontFamily(selected.fontFamily) ?? TOUCHUP_DEFAULT_FONT_FAMILY;
    props.innerHTML = `
      <h2>${escape(kind)}</h2>
      <div class="xywh">
        ${numField("X", "prop-x", selected.x)}
        ${numField("Y", "prop-y", selected.y)}
        ${numField("W", "prop-w", selected.width)}
        ${numField("H", "prop-h", selected.height)}
      </div>
      <div class="field"><label>Name</label><input id="prop-name" value="${escape(selected.name)}" /></div>
      <div class="field"><label>Opacity</label><input id="prop-opacity" type="range" min="0" max="1" step="0.05" value="${selected.opacity}" /></div>
      ${
        selected.type === "text"
          ? `
        <div class="field"><label>Text</label><textarea id="prop-text">${escape(selected.text ?? "")}</textarea></div>
        <div class="field"><label for="prop-font">Font</label>
          <select id="prop-font">
            ${TOUCHUP_FONT_FAMILIES.map((f) => `<option value="${escape(f.id)}" ${f.id === selectedFontId ? "selected" : ""}>${escape(f.label)}</option>`).join("")}
          </select>
        </div>
        <div class="xywh">
          ${numField("Size", "prop-size", selected.fontSize ?? 12, 0.5)}
          <div class="field"><label>Weight</label>
            <select id="prop-weight">
              <option value="400" ${(selected.fontWeight ?? 400) < 600 ? "selected" : ""}>Regular</option>
              <option value="700" ${(selected.fontWeight ?? 400) >= 600 ? "selected" : ""}>Bold</option>
            </select>
          </div>
        </div>
        <div class="field"><label for="prop-color">Color</label><div id="prop-color-slot"></div></div>
        <div class="field"><label>Align</label>
          <select id="prop-align">
            <option value="left" ${selected.textAlign === "left" ? "selected" : ""}>Left</option>
            <option value="center" ${selected.textAlign === "center" ? "selected" : ""}>Center</option>
            <option value="right" ${selected.textAlign === "right" ? "selected" : ""}>Right</option>
          </select>
        </div>
        <p class="hint">Helvetica uses built-in PDF fonts; all other fonts are embedded into the exported PDF.</p>`
          : ""
      }
      ${
        selected.type === "image" && selected.role === "signature"
          ? `
        <button class="btn" id="prop-resign" type="button">Replace signature</button>
        <p class="hint">Drag the corners to resize. The signature is embedded as an image with a transparent background.</p>`
          : ""
      }
      ${
        selected.type === "image" && selected.role !== "signature"
          ? `
        <div class="field"><label>Fit</label>
          <select id="prop-fit">
            <option value="contain" ${selected.objectFit === "contain" ? "selected" : ""}>Contain</option>
            <option value="cover" ${selected.objectFit === "cover" ? "selected" : ""}>Cover</option>
            <option value="fill" ${selected.objectFit === "fill" ? "selected" : ""}>Stretch</option>
          </select>
        </div>
        <button class="btn" id="prop-file" type="button">Replace image</button>`
          : ""
      }
      ${
        selected.type === "rect"
          ? `
        <div class="field"><label for="prop-bg">Fill</label><div id="prop-bg-slot"></div></div>
        ${selected.role ? "" : numField("Radius", "prop-radius", selected.borderRadius ?? 0)}`
          : ""
      }
      ${
        selected.type === "arrow" || selected.type === "pen"
          ? `
        <div class="xywh">
          <div class="field"><label for="prop-stroke-color">Color</label><div id="prop-stroke-color-slot"></div></div>
          ${numField("Stroke", "prop-stroke-width", selected.strokeWidth ?? (selected.type === "arrow" ? 2.5 : 2), 0.5)}
        </div>
        ${
          selected.type === "arrow"
            ? `<label class="modal-check"><input id="prop-arrowhead" type="checkbox" ${selected.arrowhead !== false ? "checked" : ""} /> Arrowhead</label>`
            : ""
        }`
          : ""
      }
      ${
        selected.type === "barcode"
          ? `
        <div class="field"><label>Format</label>
          <select id="prop-barcode-format">
            ${BARCODE_FORMATS.map((fmt) => `<option value="${fmt}" ${fmt === barcodeFmt ? "selected" : ""}>${escape(BARCODE_FORMAT_LABELS[fmt])}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>Value</label>
          <input id="prop-barcode-value" type="text" value="${escape(selected.barcodeValue ?? "")}" />
          <p class="modal-error" id="prop-barcode-error" hidden></p>
        </div>
        <div class="prop-row">
          <button class="btn" id="prop-barcode-modal" type="button">Edit in preview…</button>
        </div>
        <div class="xywh">
          <div class="field"><label for="prop-color">Bar color</label><div id="prop-color-slot"></div></div>
          <div class="field"><label for="prop-bg">Background</label><div id="prop-bg-slot"></div></div>
        </div>
        <label class="modal-check"><input id="prop-bg-transparent" type="checkbox" ${barcodeBgTransparent ? "checked" : ""} /> Transparent background</label>
        <label class="modal-check" id="prop-barcode-text-wrap" style="${barcodeIs1d ? "" : "opacity:0.55"}"><input id="prop-barcode-include-text" type="checkbox" ${(selected.includeText ?? true) ? "checked" : ""} ${barcodeIs1d ? "" : "disabled"} /> Show human-readable text</label>`
          : ""
      }
      <div class="field">
        <label>Link URL</label>
        <div class="prop-row">
          <input id="prop-link" type="url" placeholder="https://example.com" value="${escape(selected.link ?? "")}" />
          <button class="btn" id="prop-link-modal" type="button">Edit…</button>
        </div>
      </div>
    `;

    const bindNum = (id: string, key: keyof Component) => {
      this.bindField(id, (value) => this.mutateSelected({ [key]: Number(value) } as Partial<Component>, undefined, true));
    };
    bindNum("prop-x", "x");
    bindNum("prop-y", "y");
    bindNum("prop-w", "width");
    bindNum("prop-h", "height");
    bindNum("prop-size", "fontSize");
    bindNum("prop-radius", "borderRadius");
    this.bindField("prop-name", (value) => this.mutateSelected({ name: value }));
    this.bindField("prop-opacity", (value) => this.mutateSelected({ opacity: Number(value) }, "Opacity"), "input");
    this.bindField(
      "prop-text",
      (value) => {
        this.mutateSelected({ text: value }, "Edited text", false);
        const node = this.textNode();
        if (node) node.textContent = value;
      },
      "input",
    );
    this.bindField("prop-font", (value) => this.mutateSelected({ fontFamily: value }));
    this.bindField("prop-weight", (value) => this.mutateSelected({ fontWeight: Number(value) }));
    if (selected.type === "barcode") {
      const updateLiveBarcodeNode = () => {
        const cur = this.selected();
        if (!cur || cur.type !== "barcode") return;
        const node = this.root.querySelector<HTMLElement>(`.el[data-id="${cur.id}"]`);
        if (node) this.renderBarcodeContent(node, cur);
        this.renderStatus();
      };
      const fmtEl = props.querySelector<HTMLSelectElement>("#prop-barcode-format");
      const valEl = props.querySelector<HTMLInputElement>("#prop-barcode-value");
      const errEl = props.querySelector<HTMLElement>("#prop-barcode-error");
      const bgTransEl = props.querySelector<HTMLInputElement>("#prop-bg-transparent");
      const incEl = props.querySelector<HTMLInputElement>("#prop-barcode-include-text");
      const incWrap = props.querySelector<HTMLElement>("#prop-barcode-text-wrap");

      fmtEl?.addEventListener("change", () => {
        const cur = this.selected();
        if (!cur || cur.type !== "barcode") return;
        const prevFmt: BarcodeFormat = cur.barcodeFormat ?? "qrcode";
        const nextFmt = fmtEl.value as BarcodeFormat;
        const raw = valEl?.value ?? cur.barcodeValue ?? "";
        const checked = validateBarcodeValue(nextFmt, raw);
        const nextVal =
          raw === BARCODE_DEFAULT_VALUES[prevFmt] || !checked.ok
            ? BARCODE_DEFAULT_VALUES[nextFmt]
            : checked.content;
        if (valEl) valEl.value = nextVal;
        if (errEl) errEl.hidden = true;
        const is1d = isLinearBarcodeFormat(nextFmt);
        if (incEl) incEl.disabled = !is1d;
        if (incWrap) incWrap.style.opacity = is1d ? "" : "0.55";
        const patch = this.barcodeUpdatePatch(cur, {
          barcodeFormat: nextFmt,
          barcodeValue: nextVal,
          name: `${BARCODE_FORMAT_LABELS[nextFmt]}: ${nextVal.slice(0, 20)}`,
        });
        this.mutateSelected(patch, `Format: ${BARCODE_FORMAT_LABELS[nextFmt]}`);
      });

      valEl?.addEventListener("input", () => {
        const cur = this.selected();
        if (!cur || cur.type !== "barcode") return;
        const fmt: BarcodeFormat = cur.barcodeFormat ?? "qrcode";
        const check = validateBarcodeValue(fmt, valEl.value);
        if (!check.ok) {
          if (errEl) {
            errEl.textContent = check.message;
            errEl.hidden = false;
          }
          return;
        }
        if (errEl) errEl.hidden = true;
        this.mutateSelected({ barcodeValue: check.content }, "Updated barcode value", false);
        updateLiveBarcodeNode();
      });

      props.querySelector("#prop-barcode-modal")?.addEventListener("click", () => {
        const cur = this.selected();
        if (cur && cur.type === "barcode") void this.editBarcodeModal(cur);
      });

      const propColorSlot = props.querySelector<HTMLElement>("#prop-color-slot");
      if (propColorSlot) {
        const barColorCtrl = createColorControl({
          id: "prop-color",
          value: selected.color ?? "#111111",
          ariaLabel: "Bar color",
          getDocumentColors: () => extractDocumentColors(this.doc),
          onEyedropper: (apply) => this.startEyedropper(apply),
          onInput: (hex) => {
            this.previewSelected({ color: hex });
            this.renderStatus();
          },
          onChange: (hex) => this.commitSelectedColor({ color: hex }, "Bar color"),
        });
        propColorSlot.replaceWith(barColorCtrl.element);
      }

      const propBgSlot = props.querySelector<HTMLElement>("#prop-bg-slot");
      let propBgCtrl: ColorControl | null = null;
      if (propBgSlot) {
        propBgCtrl = createColorControl({
          id: "prop-bg",
          value: barcodeBgTransparent ? "#ffffff" : (selected.background ?? "#ffffff"),
          ariaLabel: "Background color",
          getDocumentColors: () => extractDocumentColors(this.doc),
          onEyedropper: (apply) => this.startEyedropper(apply),
          onInput: (hex) => {
            if (bgTransEl) bgTransEl.checked = false;
            this.previewSelected({ background: hex });
            this.renderStatus();
          },
          onChange: (hex) => {
            if (bgTransEl) bgTransEl.checked = false;
            this.commitSelectedColor({ background: hex }, "Background color");
          },
        });
        propBgSlot.replaceWith(propBgCtrl.element);
      }

      bgTransEl?.addEventListener("change", () => {
        const nextBg = bgTransEl.checked ? "transparent" : (propBgCtrl?.getValue() || "#ffffff");
        this.mutateSelected({ background: nextBg }, "Background");
      });

      incEl?.addEventListener("change", () => {
        this.mutateSelected({ includeText: incEl.checked }, "Barcode text");
      });
    } else {
      const propColorSlot = props.querySelector<HTMLElement>("#prop-color-slot");
      if (propColorSlot && selected.type === "text") {
        const ctrl = createColorControl({
          id: "prop-color",
          value: selected.color ?? "#111111",
          ariaLabel: "Text color",
          getDocumentColors: () => extractDocumentColors(this.doc),
          onEyedropper: (apply) => this.startEyedropper(apply),
          onInput: (hex) => this.previewSelected({ color: hex }),
          onChange: (hex) => this.commitSelectedColor({ color: hex }, "Text color"),
        });
        propColorSlot.replaceWith(ctrl.element);
      }
      const propBgSlot = props.querySelector<HTMLElement>("#prop-bg-slot");
      if (propBgSlot && selected.type === "rect") {
        const ctrl = createColorControl({
          id: "prop-bg",
          value: selected.background ?? "#ffffff",
          ariaLabel: "Fill color",
          getDocumentColors: () => extractDocumentColors(this.doc),
          onEyedropper: (apply) => this.startEyedropper(apply),
          onInput: (hex) => this.previewSelected({ background: hex }),
          onChange: (hex) => this.commitSelectedColor({ background: hex }, "Fill color"),
        });
        propBgSlot.replaceWith(ctrl.element);
      }
    }
    this.bindField("prop-align", (value) => this.mutateSelected({ textAlign: value as Component["textAlign"] }));
    this.bindField("prop-fit", (value) => this.mutateSelected({ objectFit: value as Component["objectFit"] }));
    props.querySelector("#prop-file")?.addEventListener("click", () => {
      this.pendingImageId = selected.id;
      this.el<HTMLInputElement>("file").click();
    });
    props.querySelector("#prop-resign")?.addEventListener("click", () => {
      void this.placeSignature(selected.x, selected.y, selected.id);
    });
    const strokeColorSlot = props.querySelector<HTMLElement>("#prop-stroke-color-slot");
    if (strokeColorSlot && (selected.type === "arrow" || selected.type === "pen")) {
      const ctrl = createColorControl({
        id: "prop-stroke-color",
        value: selected.color ?? (selected.type === "arrow" ? "#dc2626" : "#111111"),
        ariaLabel: "Stroke color",
        getDocumentColors: () => extractDocumentColors(this.doc),
        onEyedropper: (apply) => this.startEyedropper(apply),
        onInput: (hex) => this.previewSelected({ color: hex }),
        onChange: (hex) => this.commitSelectedColor({ color: hex }, "Stroke color"),
      });
      strokeColorSlot.replaceWith(ctrl.element);
    }
    this.bindField("prop-stroke-width", (value) => this.mutateSelected({ strokeWidth: clampNumber(Number(value), 0.5, 24, 2) }, "Stroke width"));
    const arrowHeadEl = props.querySelector<HTMLInputElement>("#prop-arrowhead");
    arrowHeadEl?.addEventListener("change", () => this.mutateSelected({ arrowhead: arrowHeadEl.checked }, "Arrowhead"));
    const linkEl = props.querySelector<HTMLInputElement>("#prop-link");
    linkEl?.addEventListener("change", () => {
      const raw = linkEl.value.trim();
      if (!raw) {
        this.mutateSelected({ link: undefined }, "Removed link");
        return;
      }
      try {
        const u = new URL(raw);
        if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:") {
          this.mutateSelected({ link: raw }, "Updated link");
        } else {
          this.status = "Enter a web address (https://…) or email address (mailto:…)";
          this.renderStatus();
        }
      } catch {
        this.status = "Invalid link URL";
        this.renderStatus();
      }
    });
    props.querySelector("#prop-link-modal")?.addEventListener("click", () => {
      openLinkModal(selected.link, (link) => this.mutateSelected({ link }, link ? "Updated link" : "Removed link"));
    });
    this.applyDocActionBusy();
  }

  private applyDocActionBusy() {
    const props = this.optEl("props");
    if (!props) return;
    const busy = this.busyDocAction;
    const defs: Array<{
      kind: "split" | "merge" | "compress";
      id: string;
      idleLabel: string;
      busyLabel: string;
      baseDisabled: boolean;
    }> = [
      {
        kind: "split",
        id: "doc-split",
        idleLabel: "Split after this page",
        busyLabel: "Splitting…",
        baseDisabled: this.pageIndex >= this.doc.pages.length - 1,
      },
      {
        kind: "merge",
        id: "doc-merge",
        idleLabel: "Merge PDF…",
        busyLabel: "Merging…",
        baseDisabled: false,
      },
      {
        kind: "compress",
        id: "doc-compress",
        idleLabel: "Compress",
        busyLabel: "Compressing…",
        baseDisabled: false,
      },
    ];
    for (const def of defs) {
      const btn = props.querySelector<HTMLButtonElement>(`#${def.id}`);
      if (!btn) continue;
      const isActive = busy === def.kind;
      btn.disabled = busy !== null || def.baseDisabled;
      if (isActive) btn.setAttribute("aria-busy", "true");
      else btn.removeAttribute("aria-busy");
      const label = btn.querySelector("span");
      if (label) label.textContent = isActive ? def.busyLabel : def.idleLabel;
    }
  }

  private syncPropValues(selected: Component) {
    const values: Record<string, string | undefined> = {
      "prop-x": String(Math.round(selected.x)),
      "prop-y": String(Math.round(selected.y)),
      "prop-w": String(Math.round(selected.width)),
      "prop-h": String(Math.round(selected.height)),
      "prop-name": selected.name,
      "prop-text": selected.text,
      "prop-font":
        selected.type === "text"
          ? (normalizeTouchUpFontFamily(selected.fontFamily) ?? TOUCHUP_DEFAULT_FONT_FAMILY)
          : undefined,
      "prop-size": selected.fontSize != null ? String(Math.round(selected.fontSize * 2) / 2) : undefined,
      "prop-weight":
        selected.type === "text" ? ((selected.fontWeight ?? 400) >= 600 ? "700" : "400") : undefined,
      "prop-barcode-value": selected.type === "barcode" ? (selected.barcodeValue ?? "") : undefined,
      "prop-barcode-format": selected.type === "barcode" ? (selected.barcodeFormat ?? "qrcode") : undefined,
    };
    for (const [id, value] of Object.entries(values)) {
      const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`#${id}`);
      if (!field || field === document.activeElement || value == null) continue;
      if (field.value !== value) field.value = value;
    }
    if (selected.type === "barcode") {
      const fmt: BarcodeFormat = selected.barcodeFormat ?? "qrcode";
      const bgTransEl = this.root.querySelector<HTMLInputElement>("#prop-bg-transparent");
      if (bgTransEl && bgTransEl !== document.activeElement) {
        bgTransEl.checked = selected.background === "transparent";
      }
      const incEl = this.root.querySelector<HTMLInputElement>("#prop-barcode-include-text");
      if (incEl && incEl !== document.activeElement) {
        incEl.checked = selected.includeText ?? true;
        incEl.disabled = !isLinearBarcodeFormat(fmt);
      }
    }
  }


  // ---- find ----------------------------------------------------------------

  private bindFind() {
    this.optEl("find-btn")?.addEventListener("click", () => {
      if (this.findOpen) this.closeFind();
      else this.openFind();
    });
    const input = this.optEl<HTMLInputElement>("find-input");
    input?.addEventListener("input", () => {
      this.findQuery = input.value;
      void this.runFind(true);
    });
    input?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.stepFind(event.shiftKey ? -1 : 1);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeFind();
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        input.focus();
        input.select();
      }
    });
    this.optEl("find-prev")?.addEventListener("click", () => this.stepFind(-1));
    this.optEl("find-next")?.addEventListener("click", () => this.stepFind(1));
    this.optEl("find-close")?.addEventListener("click", () => this.closeFind());
  }

  private openFind() {
    this.findOpen = true;
    const input = this.optEl<HTMLInputElement>("find-input");
    if (input) {
      if (this.findQuery && input.value !== this.findQuery) input.value = this.findQuery;
      else this.findQuery = input.value;
    }
    this.renderFindUI();
    if (input) {
      input.focus();
      input.select();
    }
    if (this.findQuery.trim()) void this.runFind(true);
    else void this.ensureAllTextItems();
  }

  private closeFind(redraw = true) {
    this.findOpen = false;
    this.findSeq++;
    this.findMatches = [];
    this.findIndex = -1;
    this.renderFindUI();
    if (redraw) this.renderOverlay();
  }

  private renderFindUI() {
    const btn = this.optEl("find-btn");
    if (btn) {
      btn.classList.toggle("active", this.findOpen);
      btn.setAttribute("aria-pressed", String(this.findOpen));
      btn.setAttribute("aria-expanded", String(this.findOpen));
    }
    const bar = this.optEl("find-bar");
    if (bar) {
      bar.hidden = !this.findOpen;
      bar.classList.toggle("open", this.findOpen);
    }
    const total = this.findMatches.length;
    const active = total > 0 && this.findIndex >= 0 ? this.findIndex + 1 : 0;
    const count = this.optEl("find-count");
    if (count) {
      count.textContent = `${active} / ${total}`;
      count.dataset.empty = this.findQuery.trim().length > 0 && total === 0 ? "1" : "0";
    }
    const prev = this.optEl<HTMLButtonElement>("find-prev");
    if (prev) prev.disabled = total === 0;
    const next = this.optEl<HTMLButtonElement>("find-next");
    if (next) next.disabled = total === 0;
  }

  private async ensureAllTextItems() {
    if (!this.source) return;
    await Promise.all(this.doc.pages.map((page) => this.ensureTextItems(page)));
  }

  private async runFind(resetIndex: boolean) {
    const seq = ++this.findSeq;
    const query = this.findQuery;
    if (!query.trim()) {
      this.findMatches = [];
      this.findIndex = -1;
      this.renderFindUI();
      this.renderOverlay();
      return;
    }
    await this.ensureAllTextItems();
    if (seq !== this.findSeq || !this.findOpen) return;

    const matches = this.collectFindMatches(query);
    this.findMatches = matches;
    if (!matches.length) {
      this.findIndex = -1;
      this.renderFindUI();
      this.renderOverlay();
      return;
    }

    if (resetIndex || this.findIndex < 0) {
      const fromCurrent = matches.findIndex((m) => m.pageIndex >= this.pageIndex);
      this.findIndex = fromCurrent >= 0 ? fromCurrent : 0;
      this.focusFindMatch(this.findIndex);
    } else {
      this.findIndex = Math.min(this.findIndex, matches.length - 1);
      this.renderFindUI();
      this.renderOverlay();
    }
  }

  private stepFind(delta: 1 | -1) {
    if (!this.findMatches.length) return;
    const total = this.findMatches.length;
    this.findIndex = (this.findIndex + delta + total) % total;
    this.focusFindMatch(this.findIndex);
  }

  private focusFindMatch(index: number) {
    const match = this.findMatches[index];
    if (!match) return;
    const page = this.doc.pages[match.pageIndex];
    if (!page) return;
    this.focusPage(match.pageIndex);
    const viewport = this.el("viewport");
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (vw > 0 && vh > 0) {
      const stageX = (this.stageWidth() - page.width) / 2 + match.x;
      const stageY = this.pageTop(match.pageIndex) + match.y;
      const vx0 = this.panX + stageX * this.zoom;
      const vx1 = this.panX + (stageX + match.width) * this.zoom;
      const vy0 = this.panY + stageY * this.zoom;
      const vy1 = this.panY + (stageY + match.height) * this.zoom;
      const mx = Math.min(48, vw * 0.15);
      const my = Math.min(64, vh * 0.2);
      let moved = false;
      if (vx0 < mx || vx1 > vw - mx) {
        this.panX = vw / 2 - (stageX + match.width / 2) * this.zoom;
        moved = true;
      }
      if (vy0 < my || vy1 > vh - my) {
        this.panY = vh / 2 - (stageY + match.height / 2) * this.zoom;
        moved = true;
      }
      if (moved) {
        this.applyTransform();
        this.scheduleSharpen();
      }
    }
    this.renderFindUI();
    this.renderOverlay();
  }

  private collectFindMatches(query: string): FindMatch[] {
    const needle = query.toLowerCase();
    const results: FindMatch[] = [];
    for (let pageIndex = 0; pageIndex < this.doc.pages.length; pageIndex++) {
      const page = this.doc.pages[pageIndex]!;
      const pageMatches: FindMatch[] = [];

      const items = this.textItems.get(this.pageKey(page)) ?? [];
      const replacedIndices = new Set<number>();
      for (const component of page.components) {
        if (component.type !== "text" || !component.replaces) continue;
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < items.length; i++) {
          if (replacedIndices.has(i)) continue;
          const item = items[i]!;
          if (item.text !== component.replaces) continue;
          const dist = Math.hypot(item.x - component.x, item.y - component.y);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) replacedIndices.add(bestIdx);
      }

      for (let i = 0; i < items.length; i++) {
        if (replacedIndices.has(i)) continue;
        const item = items[i]!;
        const lower = item.text.toLowerCase();
        const weight = item.bold ? 700 : 400;
        const totalW = this.measureTextWidth(item.text, item.fontSize, weight, TOUCHUP_DEFAULT_FONT_FAMILY);
        let from = 0;
        while (from <= lower.length - needle.length) {
          const pos = lower.indexOf(needle, from);
          if (pos < 0) break;
          const startFrac =
            totalW > 0
              ? this.measureTextWidth(item.text.slice(0, pos), item.fontSize, weight, TOUCHUP_DEFAULT_FONT_FAMILY) / totalW
              : pos / Math.max(1, item.text.length);
          const endFrac =
            totalW > 0
              ? this.measureTextWidth(item.text.slice(0, pos + needle.length), item.fontSize, weight, TOUCHUP_DEFAULT_FONT_FAMILY) / totalW
              : (pos + needle.length) / Math.max(1, item.text.length);
          pageMatches.push({
            pageIndex,
            x: item.x + item.width * startFrac,
            y: item.y,
            width: Math.max(4, item.width * (endFrac - startFrac)),
            height: Math.max(4, item.height),
          });
          from = pos + Math.max(1, needle.length);
        }
      }

      for (const component of page.components) {
        if (component.type !== "text") continue;
        const text = component.text ?? "";
        if (!text) continue;
        const fontSize = component.fontSize ?? 12;
        const fontWeight = component.fontWeight ?? 400;
        const fontFamily = touchUpCssFontFamily(component.fontFamily);
        const lineHeight = (component.lineHeight ?? 1.25) * fontSize;
        const pad = component.padding ?? 0;
        const maxWidth = Math.max(1, component.width - 2 * pad);
        const lines = this.wrapTextLines(text, maxWidth, fontSize, fontWeight, fontFamily);
        lines.forEach((line, lineIdx) => {
          if (!line) return;
          const lower = line.toLowerCase();
          const lineWidth = this.measureTextWidth(line, fontSize, fontWeight, fontFamily);
          let lx = component.x + pad;
          if (component.textAlign === "center") lx = component.x + (component.width - lineWidth) / 2;
          else if (component.textAlign === "right") lx = component.x + component.width - pad - lineWidth;
          const ly = component.y + pad + lineIdx * lineHeight;
          let from = 0;
          while (from <= lower.length - needle.length) {
            const pos = lower.indexOf(needle, from);
            if (pos < 0) break;
            const prefixW = this.measureTextWidth(line.slice(0, pos), fontSize, fontWeight, fontFamily);
            const matchW = this.measureTextWidth(line.slice(pos, pos + needle.length), fontSize, fontWeight, fontFamily);
            pageMatches.push({
              pageIndex,
              x: lx + prefixW,
              y: ly,
              width: Math.max(4, matchW),
              height: Math.max(fontSize, lineHeight),
            });
            from = pos + Math.max(1, needle.length);
          }
        });
      }

      pageMatches.sort((a, b) => a.y - b.y || a.x - b.x);
      results.push(...pageMatches);
    }
    return results;
  }

  private measureCtx(): CanvasRenderingContext2D | null {
    if (typeof document === "undefined") return null;
    if (!this.textMeasureCtx) {
      const canvas = document.createElement("canvas");
      this.textMeasureCtx = canvas.getContext("2d");
    }
    return this.textMeasureCtx;
  }

  private measureTextWidth(text: string, fontSize: number, fontWeight = 400, fontFamily = TOUCHUP_DEFAULT_FONT_FAMILY): number {
    const ctx = this.measureCtx();
    if (!ctx) return text.length * fontSize * 0.55;
    ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
    return ctx.measureText(text).width;
  }

  private wrapTextLines(text: string, maxWidth: number, fontSize: number, fontWeight: number, fontFamily: string): string[] {
    const out: string[] = [];
    for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
      const words = paragraph.split(/(\s+)/).filter((w) => w.length);
      let line = "";
      for (const word of words) {
        const candidate = line + word;
        if (line && this.measureTextWidth(candidate.trimEnd(), fontSize, fontWeight, fontFamily) > maxWidth && word.trim()) {
          out.push(line.trimEnd());
          line = word.trimStart();
        } else {
          line = candidate;
        }
      }
      out.push(line.trimEnd());
    }
    return out;
  }

  // ---- watermark -----------------------------------------------------------

  private bindWatermark() {
    this.optEl("doc-menu-watermark")?.addEventListener("click", () => {
      this.closeDocMenu();
      if (this.watermarkOpen) this.closeWatermarkPanel(true);
      else this.openWatermarkPanel();
    });
    const panel = this.optEl("watermark-panel");
    const colorSlot = this.optEl("watermark-color-slot");
    if (colorSlot) {
      this.watermarkColorControl = createColorControl({
        id: "watermark-color",
        value: DEFAULT_WATERMARK.color,
        ariaLabel: "Watermark color",
        compact: true,
        getDocumentColors: () => extractDocumentColors(this.doc),
        onEyedropper: (apply) => this.startEyedropper(apply),
        onInput: () => this.onWatermarkInput(),
        onChange: () => this.onWatermarkInput(),
      });
      colorSlot.replaceWith(this.watermarkColorControl.element);
    }
    const fieldIds = ["watermark-text", "watermark-opacity", "watermark-size", "watermark-angle"];
    for (const id of fieldIds) {
      const field = this.optEl(id);
      if (!field) continue;
      field.addEventListener("input", () => this.onWatermarkInput());
      field.addEventListener("change", () => this.onWatermarkInput());
    }
    panel?.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeWatermarkPanel(true);
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        this.applyWatermark();
      }
    });
    this.optEl("watermark-apply")?.addEventListener("click", () => this.applyWatermark());
    this.optEl("watermark-clear")?.addEventListener("click", () => this.clearWatermark());
    window.addEventListener("pointerdown", (event) => {
      if (!this.watermarkOpen || this.eyedropper) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest(".color-popover") || target.closest(".eyedropper-pill")) return;
      const panelEl = this.optEl("watermark-panel");
      const btnEl = this.optEl("doc-menu-watermark");
      if (panelEl?.contains(target) || btnEl?.contains(target)) return;
      this.closeWatermarkPanel(true);
    });
  }

  private openWatermarkPanel() {
    this.finishTextEdit();
    this.watermarkOpen = true;
    const wm = this.doc.watermark;
    const textEl = this.optEl<HTMLInputElement | HTMLTextAreaElement>("watermark-text");
    const opacityEl = this.optEl<HTMLInputElement>("watermark-opacity");
    const sizeEl = this.optEl<HTMLInputElement>("watermark-size");
    const angleEl = this.optEl<HTMLInputElement>("watermark-angle");

    if (textEl) textEl.value = wm?.text ?? "";
    if (opacityEl) {
      const op = clampNumber(wm?.opacity ?? DEFAULT_WATERMARK.opacity, 0, 1, DEFAULT_WATERMARK.opacity);
      const max = Number(opacityEl.max);
      opacityEl.value = String(Number.isFinite(max) && max > 1 ? Math.round(op * max) : op);
    }
    if (sizeEl) sizeEl.value = String(clampNumber(wm?.fontSize ?? DEFAULT_WATERMARK.fontSize, 6, 300, DEFAULT_WATERMARK.fontSize));
    this.watermarkColorControl?.setValue(cssColorToHex(wm?.color ?? DEFAULT_WATERMARK.color));
    if (angleEl) angleEl.value = String(clampNumber(wm?.angle ?? DEFAULT_WATERMARK.angle, -180, 180, DEFAULT_WATERMARK.angle));

    this.watermarkDraft = wm ? { ...wm } : null;
    const panel = this.optEl("watermark-panel");
    if (panel) {
      panel.hidden = false;
      panel.classList.add("open");
    }
    this.syncWatermarkButton();
    if (textEl) {
      textEl.focus();
      textEl.select();
    }
  }

  private closeWatermarkPanel(restorePreview: boolean) {
    if (hasOpenColorPopoverInside(this.optEl("watermark-panel"))) {
      closeActiveColorPopover(false);
    }
    this.watermarkOpen = false;
    this.watermarkDraft = undefined;
    const panel = this.optEl("watermark-panel");
    if (panel) {
      panel.hidden = true;
      panel.classList.remove("open");
    }
    this.syncWatermarkButton();
    if (restorePreview) this.renderWatermarkOverlays();
  }

  private onWatermarkInput() {
    this.watermarkDraft = this.readWatermarkInputs();
    this.renderWatermarkOverlays();
  }

  private readWatermarkInputs(): WatermarkConfig | null {
    const textEl = this.optEl<HTMLInputElement | HTMLTextAreaElement>("watermark-text");
    const text = textEl?.value.trim() ?? "";
    if (!text) return null;

    const opacityEl = this.optEl<HTMLInputElement>("watermark-opacity");
    const sizeEl = this.optEl<HTMLInputElement>("watermark-size");
    const angleEl = this.optEl<HTMLInputElement>("watermark-angle");

    let opacity: number = DEFAULT_WATERMARK.opacity;
    if (opacityEl && opacityEl.value !== "") {
      const raw = Number(opacityEl.value);
      const max = Number(opacityEl.max);
      const normalized = Number.isFinite(max) && max > 1 ? raw / max : raw;
      opacity = clampNumber(normalized, 0, 1, DEFAULT_WATERMARK.opacity);
    }
    const rawSize = sizeEl && sizeEl.value !== "" ? Number(sizeEl.value) : NaN;
    const fontSize = clampNumber(rawSize, 6, 300, DEFAULT_WATERMARK.fontSize);
    const color = this.watermarkColorControl?.getValue()?.trim() || DEFAULT_WATERMARK.color;
    const rawAngle = angleEl && angleEl.value !== "" ? Number(angleEl.value) : NaN;
    const angle = clampNumber(rawAngle, -180, 180, DEFAULT_WATERMARK.angle);
    return { text, opacity, fontSize, color, angle };
  }

  private applyWatermark() {
    const next = this.readWatermarkInputs();
    this.doc.watermark = next;
    this.closeWatermarkPanel(false);
    this.commit(next ? "Updated watermark" : "Cleared watermark");
  }

  private clearWatermark() {
    const textEl = this.optEl<HTMLInputElement | HTMLTextAreaElement>("watermark-text");
    if (textEl) textEl.value = "";
    this.doc.watermark = null;
    this.closeWatermarkPanel(false);
    this.commit("Cleared watermark");
  }

  private syncWatermarkButton() {
    const btn = this.optEl("doc-menu-watermark");
    if (!btn) return;
    const hasWatermark = Boolean(this.doc.watermark?.text?.trim());
    btn.classList.toggle("active", this.watermarkOpen);
    btn.classList.toggle("has-watermark", hasWatermark);
  }

  private bindDocMenu() {
    const btn = this.optEl("doc-menu-btn");
    const menu = this.optEl("doc-menu");
    btn?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.toggleDocMenu();
    });
    window.addEventListener("pointerdown", (event) => {
      if (!this.docMenuOpen) return;
      const target = event.target as HTMLElement | null;
      if (target && (menu?.contains(target) || btn?.contains(target))) return;
      this.closeDocMenu();
    });
    this.optEl("doc-menu-hf")?.addEventListener("click", () => {
      this.closeDocMenu();
      openHeaderFooterModal(this.doc.headerFooter, (next: HeaderFooterConfig | null) => {
        this.doc.headerFooter = next ?? undefined;
        this.commit(next ? "Updated header/footer" : "Cleared header/footer");
      });
    });
    this.optEl("doc-menu-forms")?.addEventListener("click", () => {
      this.closeDocMenu();
      this.onRequestForms?.();
    });
    this.optEl("doc-menu-metadata")?.addEventListener("click", () => {
      this.closeDocMenu();
      openMetadataModal(this.doc.metadata, this.doc.title, (next) => {
        this.doc.metadata = next ?? undefined;
        this.commit(next ? "Updated metadata" : "Cleared metadata");
      });
    });
    this.optEl("doc-menu-crop")?.addEventListener("click", () => {
      this.closeDocMenu();
      openCropModal(this.current(), this.doc.pages.length, (cropBox, scope) => {
        if (scope === "all") {
          for (const page of this.doc.pages) page.cropBox = cropBox;
        } else {
          this.current().cropBox = cropBox;
        }
        this.commit(cropBox ? "Updated crop margins" : "Reset crop margins");
      });
    });
    this.optEl("doc-menu-ocr")?.addEventListener("click", () => {
      this.closeDocMenu();
      this.onRequestOcr?.();
    });
    this.optEl("doc-menu-redact")?.addEventListener("click", () => {
      this.closeDocMenu();
      this.onDownloadRedacted?.();
    });
  }

  private toggleDocMenu(force?: boolean) {
    const next = force ?? !this.docMenuOpen;
    this.docMenuOpen = next;
    const btn = this.optEl("doc-menu-btn");
    const menu = this.optEl("doc-menu");
    if (menu) menu.hidden = !next;
    if (btn) btn.setAttribute("aria-expanded", String(next));
  }

  private closeDocMenu() {
    if (!this.docMenuOpen) return;
    this.toggleDocMenu(false);
  }

  private bindStampPicker() {
    const picker = this.optEl("stamp-picker");
    const stampBtn = this.root.querySelector<HTMLElement>('[data-tool="stamp"]');
    picker?.querySelectorAll<HTMLButtonElement>(".stamp-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const preset = chip.dataset.stamp ?? "APPROVED";
        this.stampColorCustomized = false;
        this.placeStampPreset(preset);
      });
    });
    window.addEventListener("pointerdown", (event) => {
      if (!this.stampPickerOpen) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (picker?.contains(target) ||
          stampBtn?.contains(target) ||
          this.optEl("props")?.contains(target) ||
          this.optEl("viewport")?.contains(target))
      ) {
        return;
      }
      this.closeStampPicker();
      if (this.tool === "stamp") this.setTool("select");
    });
  }

  private toggleStampPicker(force?: boolean) {
    const next = force ?? !this.stampPickerOpen;
    this.stampPickerOpen = next;
    const picker = this.optEl("stamp-picker");
    const stampBtn = this.root.querySelector<HTMLElement>('[data-tool="stamp"]');
    if (picker) {
      picker.hidden = !next;
      if (next && stampBtn) {
        const rect = stampBtn.getBoundingClientRect();
        if (rect.width > 0) {
          picker.style.left = `${Math.round(rect.right + 8)}px`;
          picker.style.top = `${Math.round(Math.max(52, rect.top))}px`;
        }
      }
    }
    if (next) this.setTool("stamp");
    else if (this.tool === "stamp") this.setTool("select");
  }

  private closeStampPicker() {
    if (!this.stampPickerOpen) return;
    this.stampPickerOpen = false;
    const picker = this.optEl("stamp-picker");
    if (picker) picker.hidden = true;
  }

  private visiblePageCenter(): Point {
    const page = this.current();
    const viewport = this.optEl("viewport");
    const pageEl = this.pageNode();
    if (viewport && pageEl) {
      const vRect = viewport.getBoundingClientRect();
      const pRect = pageEl.getBoundingClientRect();
      if (pRect.width > 0 && pRect.height > 0) {
        const cx = ((vRect.left + vRect.width / 2 - pRect.left) / pRect.width) * page.width;
        const cy = ((vRect.top + vRect.height / 2 - pRect.top) / pRect.height) * page.height;
        return {
          x: Math.max(24, Math.min(page.width - 24, cx)),
          y: Math.max(24, Math.min(page.height - 24, cy)),
        };
      }
    }
    return { x: page.width / 2, y: page.height / 2 };
  }

  private placeStampPreset(preset?: string, at?: Point) {
    const center = at ?? this.visiblePageCenter();
    const page = this.current();
    const base = defaultComponent("stamp", 0, 0);
    const today = new Date().toISOString().slice(0, 10);
    const presetKey = preset || this.toolDefaults.stamp.preset;
    const presetStyle = STAMP_PRESETS[presetKey] ?? STAMP_PRESETS.APPROVED!;
    this.toolDefaults.stamp.preset = presetKey;
    if (!this.stampColorCustomized) {
      this.toolDefaults.stamp.color = presetStyle.color;
    }
    const stampColor = this.toolDefaults.stamp.color;
    const stamp = clampComponent(
      {
        ...base,
        name: presetStyle.name,
        text: presetKey === "DATE" ? today : (presetStyle.text ?? presetKey),
        width: presetStyle.width,
        color: stampColor,
        background: presetStyle.background,
        border: `2px solid ${stampColor}`,
        opacity: this.toolDefaults.stamp.opacity,
        role: "stamp",
        type: "text",
      },
      page,
    );
    stamp.x = snap(center.x - stamp.width / 2, true);
    stamp.y = snap(center.y - stamp.height / 2, true);
    const placed = clampComponent(stamp, page);
    page.components.push(placed);
    this.selectSingle(null);
    this.closeStampPicker();
    this.commit("Added stamp");
  }

  private startDraw(tool: "arrow" | "pen", pageIndex: number, x: number, y: number) {
    const page = this.doc.pages[pageIndex] ?? this.current();
    const defaults = this.toolDefaults[tool];
    const comp: Component = {
      ...defaultComponent(tool, x, y),
      x,
      y,
      width: 12,
      height: 12,
      color: defaults.color,
      strokeWidth: defaults.strokeWidth,
      opacity: defaults.opacity,
      ...(tool === "arrow" ? { arrowhead: this.toolDefaults.arrow.arrowhead } : {}),
      points: tool === "arrow" ? [{ x: 0, y: 0 }, { x: 0, y: 0 }] : [{ x: 0, y: 0 }],
    };
    page.components.push(comp);
    this.selectSingle(null);
    this.drag = {
      kind: "draw",
      tool,
      pageIndex,
      id: comp.id,
      rawPoints: [{ x, y }],
      moved: false,
    };
    this.renderPages();
  }

  private updateDrawnComponent(drag: Extract<NonNullable<PdfEditor["drag"]>, { kind: "draw" }>) {
    const page = this.doc.pages[drag.pageIndex] ?? this.current();
    const index = page.components.findIndex((c) => c.id === drag.id);
    if (index < 0) return;
    const pts = drag.rawPoints;
    const minX = Math.min(...pts.map((p) => p.x));
    const minY = Math.min(...pts.map((p) => p.y));
    const maxX = Math.max(...pts.map((p) => p.x));
    const maxY = Math.max(...pts.map((p) => p.y));
    const width = Math.max(12, maxX - minX);
    const height = Math.max(12, maxY - minY);
    const x = Math.max(0, Math.min(minX, page.width - width));
    const y = Math.max(0, Math.min(minY, page.height - height));
    const localPoints = pts.map((p) => ({ x: p.x - x, y: p.y - y }));
    const comp = page.components[index]!;
    const updated: Component = {
      ...comp,
      x,
      y,
      width,
      height,
      points: localPoints,
      arrowhead: drag.tool === "arrow" ? comp.arrowhead !== false : false,
    };
    page.components[index] = updated;
    const node = this.root.querySelector<HTMLElement>(`.el[data-id="${updated.id}"]`);
    if (node) {
      this.positionNode(node, updated);
      this.renderVectorSvg(node, updated);
    }
  }

  private finishDraw(drag: Extract<NonNullable<PdfEditor["drag"]>, { kind: "draw" }>) {
    const page = this.doc.pages[drag.pageIndex] ?? this.current();
    const index = page.components.findIndex((c) => c.id === drag.id);
    if (index >= 0) {
      const comp = page.components[index]!;
      if (drag.tool === "arrow" && !drag.moved) {
        const w = 100;
        const h = 40;
        const x = Math.max(0, Math.min(comp.x, page.width - w));
        const y = Math.max(0, Math.min(comp.y - h, page.height - h));
        page.components[index] = clampComponent(
          {
            ...comp,
            x,
            y,
            width: w,
            height: h,
            arrowhead: comp.arrowhead !== false,
            points: [{ x: 0, y: h }, { x: w, y: 0 }],
          },
          page,
        );
      } else if (drag.tool === "pen") {
        let pts = comp.points ?? [];
        if (pts.length > 120) {
          const step = Math.ceil(pts.length / 120);
          const sampled = pts.filter((_, i) => i === 0 || i === pts.length - 1 || i % step === 0);
          pts = sampled;
        } else if (pts.length === 1) {
          pts = [{ x: 6, y: 6 }, { x: 6.5, y: 6.5 }];
        }
        page.components[index] = { ...comp, points: pts, arrowhead: false };
      }
    }
    this.selectSingle(null);
    this.commit(drag.tool === "arrow" ? "Added arrow" : "Added drawing");
  }

  private async onPaste(event: ClipboardEvent) {
    if (this.root.hidden || this.editing) return;
    if (document.querySelector(".dialog-backdrop")) return;
    const target = event.target as HTMLElement | null;
    if (isTextInputTarget(target)) return;
    const items = [...(event.clipboardData?.items ?? [])];
    let file: File | null = null;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        file = item.getAsFile();
        if (file) break;
      }
    }
    if (!file) {
      const files = [...(event.clipboardData?.files ?? [])];
      file = files.find((f) => f.type.startsWith("image/")) ?? null;
    }
    if (!file) return;
    event.preventDefault();
    let src: string;
    try {
      src = await toPngDataUrl(file);
    } catch {
      this.status = "Could not read pasted image";
      this.renderStatus();
      return;
    }
    const page = this.current();
    const dims = await imageSize(src);
    let width = Math.min(240, page.width * 0.6);
    let height = Math.min(180, page.height * 0.6);
    if (dims && dims.width > 0 && dims.height > 0) {
      const maxW = page.width * 0.6;
      const maxH = page.height * 0.6;
      const scale = Math.min(maxW / dims.width, maxH / dims.height, 1);
      width = Math.max(16, dims.width * scale);
      height = Math.max(16, dims.height * scale);
    }
    const center = this.visiblePageCenter();
    const created: Component = clampComponent(
      {
        ...defaultComponent("image", 0, 0),
        name: file.name || "Pasted image",
        src,
        width,
        height,
        x: snap(center.x - width / 2, true),
        y: snap(center.y - height / 2, true),
      },
      page,
    );
    page.components.push(created);
    this.selectSingle(created.id);
    this.commit("Pasted image");
  }

  private activeWatermark(): WatermarkConfig | null {
    const wm = this.watermarkOpen && this.watermarkDraft !== undefined ? this.watermarkDraft : this.doc.watermark;
    if (!wm?.text?.trim()) return null;
    return wm;
  }

  private renderWatermarkOverlays() {
    const wm = this.activeWatermark();
    this.root.querySelectorAll<HTMLElement>(".page").forEach((pageEl) => {
      let overlay = pageEl.querySelector<HTMLElement>(".page-watermark");
      if (!wm) {
        overlay?.remove();
        return;
      }
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.className = "page-watermark";
        overlay.setAttribute("aria-hidden", "true");
        const textEl = document.createElement("div");
        textEl.className = "page-watermark-text";
        overlay.append(textEl);
        pageEl.append(overlay);
      }
      const textEl = overlay.querySelector<HTMLElement>(".page-watermark-text")!;
      const fontSize = clampNumber(wm.fontSize ?? DEFAULT_WATERMARK.fontSize, 6, 300, DEFAULT_WATERMARK.fontSize);
      const opacity = clampNumber(wm.opacity ?? DEFAULT_WATERMARK.opacity, 0, 1, DEFAULT_WATERMARK.opacity);
      const color = wm.color?.trim() || DEFAULT_WATERMARK.color;
      const angle = clampNumber(wm.angle ?? DEFAULT_WATERMARK.angle, -180, 180, DEFAULT_WATERMARK.angle);
      textEl.textContent = wm.text.trim();
      textEl.style.fontSize = `${fontSize}px`;
      textEl.style.opacity = String(opacity);
      textEl.style.color = color;
      textEl.style.transform = `rotate(${angle}deg)`;
      textEl.style.fontWeight = "700";
      textEl.style.fontFamily = TOUCHUP_DEFAULT_FONT_FAMILY;
      textEl.style.lineHeight = "1.2";
    });
  }

  private bindField(id: string, apply: (value: string) => void, eventName: "change" | "input" = "change") {
    const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`#${id}`);
    field?.addEventListener(eventName, () => apply(field.value));
  }
}

function pageSizeLabel(page: Page): string {
  const mm = (pt: number) => Math.round(pt / 72 * 25.4);
  const named =
    Math.abs(page.width - 595.28) < 2 && Math.abs(page.height - 841.89) < 2
      ? "A4"
      : Math.abs(page.width - 841.89) < 2 && Math.abs(page.height - 595.28) < 2
        ? "A4 landscape"
        : Math.abs(page.width - 612) < 1 && Math.abs(page.height - 792) < 1
          ? "Letter"
          : null;
  return named ?? `${mm(page.width)}×${mm(page.height)} mm`;
}

function numField(label: string, id: string, value: number, step = 1): string {
  return `<div class="field"><label>${label}</label><input id="${id}" type="number" step="${step}" value="${Math.round(value * 2) / 2}" /></div>`;
}

function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function imageSize(src: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function resizeBox(origin: Component, handle: Handle, dx: number, dy: number, useGrid: boolean): Component {
  let { x, y, width, height } = origin;
  if (handle.includes("e")) width = origin.width + dx;
  if (handle.includes("s")) height = origin.height + dy;
  if (handle.includes("w")) {
    width = origin.width - dx;
    x = origin.x + dx;
  }
  if (handle.includes("n")) {
    height = origin.height - dy;
    y = origin.y + dy;
  }
  const nextW = Math.max(4, snap(width, useGrid));
  const nextH = Math.max(4, snap(height, useGrid));
  let points = origin.points;
  if (points && points.length > 0) {
    const sx = nextW / Math.max(1, origin.width);
    const sy = nextH / Math.max(1, origin.height);
    points = points.map((p) => ({ x: p.x * sx, y: p.y * sy }));
  }
  return { ...origin, x: snap(x, useGrid), y: snap(y, useGrid), width: nextW, height: nextH, ...(points ? { points } : {}) };
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}
