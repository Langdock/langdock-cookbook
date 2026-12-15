import {
  collectDeckColors,
  cssColorToHex,
  cssColorValue,
  formatBorder,
  isTransparent,
  parseBorder,
  resolveComponentBorder,
} from "./color.ts";
import type { CanvasViewport } from "./canvas-outline.ts";
import { ensureFontStyles, flattenHtmlDocument, needsFlatten, prepareDeckFonts } from "./flatten.ts";
import { mergeDecksThreeWay, type ThreeWayMergeResult } from "./hosted-bridge.ts";
import {
  FONT_CATEGORIES,
  FONT_OPTIONS,
  collectDeckCustomFonts,
  friendlyFontName,
  resolveSelectedFontValue,
} from "./fonts.ts";
import {
  adjustNoWrapControlWidth,
  analyzeTableMembers,
  createCoalescedTextController,
  reconcileInlineHtmlStyle,
  selectTemplateTableRow,
} from "./editor-helpers.ts";
import { htmlToDeck, changePanel, STEP_GAP_MS, animationValue, deckToHtml } from "./html.ts";
import { isPptx, pptxToDeck } from "./pptx-import.ts";
import { Presenter } from "./presenter.ts";
import type { FieldEdit } from "./presenter.ts";
import { InteractivePreview, componentNode, ensureAnimationKeyframes, sanitizeInlineHtmlFragment, stripInlineHtmlToText } from "./render.ts";
import type {
  AnimationEffect,
  ArrowDash,
  ArrowHeads,
  ArrowStyle,
  BorderStyle,
  CanvasMode,
  LayerAnimation,
  TextAlign,
} from "./types.ts";
import type { Deck, Slide, SlideComponent } from "./types.ts";
import {
  componentAction, safeHref, type ComponentInteraction,
  ANIMATION_EFFECTS,
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  arrowGeometry,
  buttonPreset,
  clampComponent,
  contentBounds,
  defaultComponent,
  emptySlide,
  findEnclosedHigherZLayers,
  isTextual,
  renderArrowSvgMarkup,
  slideSize,
  syncArrowBounds,
  uid,
} from "./types.ts";
import "./editor.css";

export type Tool = "select" | "text" | "image" | "container" | "input" | "arrow";
export type InsertKind = "text" | "arrow" | "container" | "image" | "input" | "sticky" | "table" | "button";
type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
type ArrowHandle = "start" | "end" | "bend";

const HANDLES: Handle[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const GRID = 8;
const DRAG_THRESHOLD = 4;

function snap(value: number, enabled: boolean): number {
  return enabled ? Math.round(value / GRID) * GRID : value;
}

function slideAt(deck: Deck, index: number): Slide {
  return deck.slides[index] ?? deck.slides[0]!;
}

/**
 * Snapshot for history/save. Decks carry megabytes of base64 (embedded
 * fonts, images); cloning that on every edit is what made big decks stall.
 * Slides are cloned (they are what changes), the heavy strings are shared:
 * `fontCss`/`rawHtml` never change, and image `src` is replaced, never
 * mutated, so sharing is safe.
 */
function snapshot(deck: Deck): Deck {
  return {
    ...deck,
    slides: deck.slides.map((slide) => ({
      ...slide,
      components: slide.components.map(c => ({
        ...c, animation: c.animation && { ...c.animation },
        interaction: c.interaction && { ...c.interaction },
        tabPanel: c.tabPanel && { ...c.tabPanel },
        controlMeta: c.controlMeta && { ...c.controlMeta },
        flow: c.flow && { ...c.flow },
      })),
    })),
  };
}

const HISTORY_LIMIT = 40;
const UNDO_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘Z" : "Ctrl+Z";

export class SlideEditor {
  deck: Deck;
  slideIndex = 0;
  /** Selected layer ids, in selection order. The last one drives the props panel. */
  selectedIds: string[] = [];
  hoveredId: string | null = null;
  tool: Tool = "select";
  zoom = 0.4;
  panX = 48;
  panY = 36;
  status = "Ready";
  onSelectionChange?: () => void;
  onViewportChange?: () => void;
  onFlattenComplete?: (deck: Deck) => void;
  private lastSelection = "";
  onChange: ((deck: Deck) => void) | null = null;
  /** Presenter mode started / ended; the app shell uses it to ask the host for full screen. */
  onPresentStart: (() => void) | null = null;
  onPresentEnd: (() => void) | null = null;

  /** Left layers drawer visibility (hidden by default for a clean canvas). */
  layersOpen = false;
  /** Right inspector panel visibility (closed by default so it never covers the page). */
  propsOpen = false;
  /** Explicitly pinned open by the user (Style button or context menu). */
  private propsPinned = false;
  /** Pointer is hovering over the floating right Style dock. */
  private propsHovered = false;
  /** Temporarily expanded by clicking an icon on the collapsed rail. */
  private propsTempExpanded = false;
  /** A text/number/select control inside #props currently holds focus. */
  private propsInteracting = false;
  /** Native OS color picker launched from inside #props is active. */
  private colorPickerOpen = false;
  private propsEnterTimer: number | null = null;
  private propsLeaveTimer: number | null = null;
  /** Expanded accordion section ids in the right inspector (closed by default). */
  private openSections = new Set<string>();
  /** Suggest an action only for the newest button, until the user closes the section. */
  private newButtonId?: string;
  private history: Deck[] = [];
  private future: Deck[] = [];
  /** Deck as of the last commit. Mutations happen in place on `deck`, so this
   *  is what undo must restore. */
  private committed: Deck;
  private editing = false;
  private editingId: string | null = null;
  private editingBaseDeck: Deck | null = null;
  private emitTimer: number | null = null;
  private spaceDown = false;
  private userZoomed = false;
  /** Whether plain wheel/trackpad scroll pans the canvas (off for inline cards). */
  wheelPans = true;
  private pendingImageId: string | null = null;
  private flattening = false;
  private flattenGen = 0;
  /** Manual double-click tracking: re-rendering the slide between clicks
   *  swaps DOM nodes, so the browser's own dblclick never fires. */
  private lastClick: { id: string; at: number } | null = null;
  private playTimer: number | null = null;
  private thumbCache = new WeakMap<Slide, { background: string; components: SlideComponent[]; node: HTMLElement }>();
  private presenter: Presenter | InteractivePreview | null = null;
  /** Filmstrip drag: reordering a slide by dragging its thumbnail. */
  private thumbDrag: { from: number; startX: number; pointerId: number; to: number; active: boolean } | null = null;
  /** A drag ends with a click on the thumbnail; that one must not select. */
  private suppressThumbClick = false;
  private drag:
    | {
        kind: "move" | "resize" | "pan" | "marquee" | "arrow-handle";
        handle?: Handle;
        arrowHandle?: ArrowHandle;
        startX: number;
        startY: number;
        origin: SlideComponent;
        /** Every selected layer as it was when the drag started (move). */
        origins?: SlideComponent[];
        /** Higher-z layers enclosed inside a dragged container (move; detached when Alt is held). */
        enclosedOrigins?: SlideComponent[];
        /** Marquee: selection to keep when Shift was held. */
        keep?: string[];
        /** Clicking an already-selected text item a second time (without dragging) enters inline edit. */
        canClickEdit?: boolean;
        /** Deferred Alt-click layer cycle when Alt+pointerdown lands on a selected detachable container. */
        altCycleTargetId?: string;
        moved: boolean;
      }
    | null = null;

  /** Primary selection: the most recently selected layer. */
  get selectedId(): string | null {
    return this.selectedIds[this.selectedIds.length - 1] ?? null;
  }

  set selectedId(id: string | null) {
    this.selectedIds = id ? [id] : [];
  }

  private isSelected(id: string): boolean {
    return this.selectedIds.includes(id);
  }

  private selectedAll(): SlideComponent[] {
    return this.current().components.filter((component) => this.isSelected(component.id));
  }

  constructor(private readonly root: HTMLElement, deck: Deck) {
    this.deck = snapshot(deck);
    prepareDeckFonts(this.deck);
    ensureFontStyles(this.deck.fontCss, this.deck.customFontUrls);
    this.committed = snapshot(this.deck);
    this.bind();
    this.fit();
    this.render();
    void this.flattenImported();
  }

  setDeck(deck: Deck, status = "Loaded") {
    const live = !!deck.id && deck.id === this.deck.id && deck.mode === this.deck.mode && !needsFlatten(deck);
    const previous = this.deck;
    const page = live ? deck.slides.findIndex(s => s.id === this.current().id) : -1;
    const preview = live && this.presenter instanceof InteractivePreview ? this.presenter : null;
    if (!preview) this.presenter?.close();
    this.finishTextEdit();
    this.deck = snapshot(deck);
    prepareDeckFonts(this.deck);
    ensureFontStyles(this.deck.fontCss, this.deck.customFontUrls);
    this.committed = snapshot(this.deck);
    this.slideIndex = Math.max(0, page);
    const visible = new Set(page < 0 ? [] : this.current().components.filter(c => !c.hidden).map(c => c.id));
    this.selectedIds = this.selectedIds.filter(id => visible.has(id));
    if (this.hoveredId && !visible.has(this.hoveredId)) this.hoveredId = null;
    // Rebuild handlers bound to the old layer objects even if a Style field has focus.
    const focused = this.el("props").contains(document.activeElement) ? document.activeElement?.id : undefined;
    this.el("props").replaceChildren();
    this.history = [];
    this.future = [];
    this.status = status;
    this.render();
    if (focused && live) document.getElementById(focused)?.focus({ preventScroll: true });
    preview?.refresh(snapshot(this.deck), previous);
    void this.flattenImported();
  }

  /** Number of saved states available to undo. */
  get historyDepth(): number {
    return this.history.length;
  }

  get canUndo(): boolean {
    return this.history.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get isFlattening(): boolean {
    return this.flattening || needsFlatten(this.deck);
  }

  /**
   * Apply a remote deck update (e.g., an assistant SSE patch or 409 conflict
   * refresh) without wiping the user's Undo stack or discarding non-conflicting
   * local edits.
   */
  applyRemoteDeck(
    remoteDeck: Deck,
    options?: {
      baseDeck?: Deck | null;
      dirtyComponentIds?: ReadonlySet<string>;
      localDeck?: Deck;
      status?: string;
    },
  ): ThreeWayMergeResult {
    const live = !!remoteDeck.id && remoteDeck.id === this.deck.id && remoteDeck.mode === this.deck.mode && !needsFlatten(remoteDeck);
    const previous = this.deck;
    const editBase = this.editing ? this.editingBaseDeck : null;
    if (this.editing) this.finishTextEdit(false);
    if (this.emitTimer != null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }

    const preMerge = snapshot(this.deck);
    const merged = mergeDecksThreeWay({
      baseDeck: options?.baseDeck ?? null,
      localDeck: options?.localDeck ?? preMerge,
      remoteDeck,
      dirtyComponentIds: options?.dirtyComponentIds,
    });

    // Preserve the entire Undo history: keep pre-inline-edit base if mid-typing, then pre-merge state.
    if (editBase && JSON.stringify(editBase) !== JSON.stringify(preMerge)) {
      this.history.push(editBase);
      if (this.history.length > HISTORY_LIMIT) this.history.shift();
    }
    this.history.push(preMerge);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.future = [];

    const page = live ? merged.deck.slides.findIndex((s) => s.id === this.current().id) : -1;
    const preview = live && this.presenter instanceof InteractivePreview ? this.presenter : null;
    if (!preview) this.presenter?.close();

    this.deck = snapshot(merged.deck);
    prepareDeckFonts(this.deck);
    ensureFontStyles(this.deck.fontCss, this.deck.customFontUrls);
    this.committed = snapshot(this.deck);
    this.slideIndex = Math.max(0, page);
    const visible = new Set(page < 0 ? [] : this.current().components.filter((c) => !c.hidden).map((c) => c.id));
    this.selectedIds = this.selectedIds.filter((id) => visible.has(id));
    if (this.hoveredId && !visible.has(this.hoveredId)) this.hoveredId = null;

    const focused = this.el("props").contains(document.activeElement) ? document.activeElement?.id : undefined;
    this.el("props").replaceChildren();
    this.status = options?.status ?? (remoteDeck.source === "agent" ? "Updated by assistant" : "Synced");
    this.render();
    if (focused && live) document.getElementById(focused)?.focus({ preventScroll: true });
    preview?.refresh(snapshot(this.deck), previous);
    if (needsFlatten(this.deck)) {
      void this.flattenImported();
    }
    return merged;
  }

  getDeck(): Deck {
    this.finishTextEdit();
    this.flushEmit();
    return snapshot(this.deck);
  }

  /** The surface changed (display mode, panels): fit the slide again. */
  refit() {
    this.userZoomed = false;
    requestAnimationFrame(() => this.fit());
  }

  /** Server assigned (or confirmed) the id this deck is stored under. */
  adoptId(id: string) {
    this.deck.id = id;
    this.committed.id = id;
  }

  exportHtml(): string {
    return deckToHtml(this.getDeck());
  }

  private async flattenImported() {
    this.flattenGen += 1;
    if (this.flattening || !needsFlatten(this.deck)) return;
    this.flattening = true;
    let completed: Deck | null = null;
    try {
      while (needsFlatten(this.deck)) {
        const currentGen = this.flattenGen;
        const targetDeck = snapshot(this.deck);
        const source = targetDeck.rawHtml;
        let flattened: Deck;
        try {
          flattened = source
            ? await flattenHtmlDocument(source)
            : await flattenHtmlDocument(deckToHtml(targetDeck));
        } catch (error) {
          if (this.flattenGen !== currentGen) continue;
          delete this.deck.rawHtml;
          this.committed = snapshot(this.deck);
          this.status = error instanceof Error ? error.message : "Import failed";
          this.renderStatus();
          completed = this.committed;
          break;
        }
        if (this.flattenGen !== currentGen) continue;
        flattened.title = targetDeck.title || flattened.title;
        flattened.id = targetDeck.id;
        if (targetDeck.mode) flattened.mode = targetDeck.mode;
        if (targetDeck.revision !== undefined) flattened.revision = targetDeck.revision;
        this.deck = flattened;
        prepareDeckFonts(this.deck);
        ensureFontStyles(this.deck.fontCss, this.deck.customFontUrls);
        this.committed = snapshot(flattened);
        this.history = [];
        this.future = [];
        this.status = "Ready";
        this.render();
        if (!this.userZoomed) this.fit();
        completed = this.committed;
      }
    } finally {
      this.flattening = false;
    }
    if (completed) {
      if (this.onFlattenComplete) {
        this.onFlattenComplete(completed);
      } else {
        this.onChange?.(completed);
      }
    }
  }

  private current(): Slide {
    return slideAt(this.deck, this.slideIndex);
  }

  private selected(): SlideComponent | undefined {
    return this.current().components.find((component) => component.id === this.selectedId);
  }

  private commit(label?: string, redraw = true) {
    // An inline text edit may still be open (e.g. user clicked straight into
    // the props panel). Close it first so this change is never dropped.
    if (this.editing) this.finishTextEdit(false);
    if (this.emitTimer != null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.history.push(this.committed);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.future = [];
    this.deck.updatedAt = new Date().toISOString();
    this.deck.source = "user";
    delete this.deck.rawHtml;
    this.committed = snapshot(this.deck);
    if (label) this.status = label;
    // The committed snapshot is never mutated, so it can go out as-is.
    this.onChange?.(this.committed);
    if (redraw) this.render();
  }

  private size(): { width: number; height: number } {
    return slideSize(this.deck, this.current());
  }

  private clampOpts() {
    const size = this.size();
    return {
      boxed: this.deck.mode === "slide",
      maxWidth: size.width,
      maxHeight: size.height,
    };
  }

  private setHovered(id: string | null) {
    if (this.hoveredId === id) return;
    this.hoveredId = id;
    this.renderOverlay();
    this.root.querySelectorAll<HTMLElement>("#layers .layer").forEach((btn) => {
      btn.dataset.hovered = String(btn.dataset.id === id);
    });
  }

  private mutateSelected(patch: Partial<SlideComponent>, label?: string, redraw = true) {
    const slide = this.current();
    const index = slide.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    slide.components[index] = clampComponent(
      applyPatchWithHtmlReconciliation(slide.components[index]!, patch),
      this.clampOpts(),
    );
    this.commit(label, redraw);
  }

  /** Live preview mutation without pushing a history step on every drag tick of a color picker. */
  private previewSelected(patch: Partial<SlideComponent>) {
    const slide = this.current();
    const index = slide.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    slide.components[index] = clampComponent(
      applyPatchWithHtmlReconciliation(slide.components[index]!, patch),
      this.clampOpts(),
    );
    this.renderSlide();
    this.renderOverlay();
  }

  private bind() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
      button.addEventListener("click", () => {
        this.tool = button.dataset.tool as Tool;
        this.status =
          this.tool === "select" ? "Select" : `Click the slide to add ${this.tool === "input" ? "an input field" : this.tool}`;
        this.renderTools();
        this.renderStatus();
      });
    });

    this.el("fit-btn").addEventListener("click", () => {
      this.userZoomed = false;
      this.fit();
    });
    this.root.querySelector("#undo-btn")?.addEventListener("click", () => this.undo());
    this.root.querySelector("#redo-btn")?.addEventListener("click", () => this.redo());
    this.root.querySelector("#zoom-in-btn")?.addEventListener("click", () => {
      this.userZoomed = true;
      const rect = this.el("viewport").getBoundingClientRect();
      this.zoomAt(this.zoom * 1.25, rect.left + rect.width / 2, rect.top + rect.height / 2);
    });
    this.root.querySelector("#zoom-out-btn")?.addEventListener("click", () => {
      this.userZoomed = true;
      const rect = this.el("viewport").getBoundingClientRect();
      this.zoomAt(this.zoom / 1.25, rect.left + rect.width / 2, rect.top + rect.height / 2);
    });
    this.root.querySelector("#mode-btn")?.addEventListener("click", () => {
      this.deck.mode = this.deck.mode === "slide" ? "free" : "slide";
      this.commit(this.deck.mode === "slide" ? "Slide view" : "Page view");
      this.fit();
    });

    const addMenuBtn = this.root.querySelector<HTMLButtonElement>("#add-menu-btn");
    const addMenuPopover = this.root.querySelector<HTMLElement>("#add-menu-popover");
    const closeAddMenu = () => {
      if (!addMenuPopover || addMenuPopover.hidden) return;
      addMenuPopover.hidden = true;
      addMenuBtn?.setAttribute("aria-expanded", "false");
    };
    addMenuBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!addMenuPopover) return;
      const nextOpen = addMenuPopover.hidden;
      addMenuPopover.hidden = !nextOpen;
      addMenuBtn.setAttribute("aria-expanded", String(nextOpen));
    });
    addMenuPopover?.querySelectorAll<HTMLButtonElement>("[data-insert-kind]").forEach((tile) => {
      tile.addEventListener("click", () => {
        const kind = tile.dataset.insertKind as InsertKind | undefined;
        closeAddMenu();
        if (kind) this.quickInsert(kind);
      });
    });
    window.addEventListener("pointerdown", (event) => {
      const target = event.target as Node | null;
      if (
        addMenuPopover &&
        !addMenuPopover.hidden &&
        target &&
        !addMenuPopover.contains(target) &&
        !addMenuBtn?.contains(target)
      ) {
        closeAddMenu();
      }
    });

    this.root.querySelector("#layers-toggle-btn")?.addEventListener("click", () => {
      this.layersOpen = !this.layersOpen;
      if (this.layersOpen && this.root.dataset.rail === "hidden") {
        this.root.dataset.rail = "compact";
      }
      this.syncPanelsState();
      this.refit();
    });
    this.root.querySelector("#inspector-toggle-btn")?.addEventListener("click", () => {
      if (!this.propsOpen || !this.propsPinned) {
        this.setPropsOpen(true, { pinned: true });
      } else {
        this.setPropsOpen(false);
      }
    });

    const exportMenu = this.root.querySelector<HTMLDetailsElement>("#export-menu");
    if (exportMenu) {
      exportMenu.querySelectorAll<HTMLElement>(".menu-item").forEach((item) => {
        item.addEventListener("click", () => {
          exportMenu.open = false;
        });
      });
      window.addEventListener("pointerdown", (event) => {
        if (exportMenu.open && !exportMenu.contains(event.target as Node)) {
          exportMenu.open = false;
        }
      });
    }

    const importFile = this.root.querySelector<HTMLInputElement>("#import-file");
    this.root.querySelector("#import-btn")?.addEventListener("click", () => {
      importFile?.click();
    });
    importFile?.addEventListener("change", () => {
      const file = importFile.files?.[0];
      importFile.value = "";
      if (file) void this.importUserFile(file);
    });

    this.el("add-slide").addEventListener("click", () => this.addSlide());
    this.bindFilmstrip();
    this.bindPropsHover();
    this.el("delete-btn").addEventListener("click", () => this.removeSelected());
    this.el("front-btn").addEventListener("click", () => this.nudgeLayer(1));
    this.el("back-btn").addEventListener("click", () => this.nudgeLayer(-1));

    const viewport = this.el("viewport");
    viewport.addEventListener("pointerdown", (event) => this.onPointerDown(event));
    viewport.addEventListener("pointerleave", () => this.setHovered(null));
    window.addEventListener("pointermove", (event) => this.onPointerMove(event));
    window.addEventListener("pointerup", (event) => this.onPointerUp(event));
    viewport.addEventListener(
      "wheel",
      (event) => {
        // Inline in a chat the card must not swallow the page scroll (and a
        // stray wheel would pan the slide out of view); only zoom gestures act.
        if (!this.wheelPans && !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        this.userZoomed = true;
        // Figma conventions: scroll/two-finger pans, ⌘/Ctrl+scroll and pinch
        // (which browsers report as ctrlKey wheel) zoom around the cursor.
        if (event.ctrlKey || event.metaKey) {
          // Pinch sends small deltas, a mouse wheel notch ~100: clamp so one
          // notch is at most ~1.4×.
          const factor = Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.0035);
          this.zoomAt(this.zoom * factor, event.clientX, event.clientY);
        } else {
          this.panX -= event.deltaX;
          this.panY -= event.deltaY;
          this.applyTransform();
        }
      },
      { passive: false },
    );
    viewport.addEventListener("dblclick", (event) => this.onDoubleClick(event));
    viewport.addEventListener("contextmenu", (event) => this.onContextMenu(event));
    viewport.addEventListener("dragover", (event) => event.preventDefault());
    viewport.addEventListener("drop", (event) => void this.onDrop(event));
    viewport.addEventListener("scroll", () => this.onViewportChange?.(), { passive: true });

    window.addEventListener("pointerdown", (event) => {
      const menu = this.root.querySelector<HTMLElement>("#context-menu");
      if (menu && !menu.hidden && !menu.contains(event.target as Node)) {
        this.hideContextMenu();
      }
    });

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
  }

  private el<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = this.root.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing #${id}`);
    return node;
  }

  private syncStageDimensions() {
    const size = this.size();
    const stage = this.el("stage");
    const slide = this.el("slide");
    const overlay = this.el("overlay");
    stage.style.width = `${size.width}px`;
    stage.style.height = `${size.height}px`;
    slide.style.width = `${size.width}px`;
    slide.style.height = `${size.height}px`;
    slide.dataset.mode = this.deck.mode ?? "free";
    overlay.style.width = `${size.width}px`;
    overlay.style.height = `${size.height}px`;
  }

  private fit() {
    this.syncStageDimensions();
    const viewport = this.el("viewport");
    const pad = 32;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (width < 40 || height < 40) return;
    const size = this.size();
    const bounds =
      this.deck.mode === "slide"
        ? { x: 0, y: 0, width: size.width, height: size.height }
        : contentBounds(this.current(), size.width, size.height);
    const fitW = (width - pad) / Math.max(1, bounds.width);
    const fitH = (height - pad) / Math.max(1, bounds.height);
    // In Page (free) mode, tall documents/reports should fit comfortably by width
    // and start near the top rather than shrinking into a tiny postage stamp.
    if (this.deck.mode !== "slide" && bounds.height > bounds.width * 0.85) {
      this.zoom = Math.max(0.15, Math.min(1.25, fitW));
      this.panX = (width - bounds.width * this.zoom) / 2 - bounds.x * this.zoom;
      if (bounds.height * this.zoom > height - pad) {
        this.panY = 24 - bounds.y * this.zoom;
      } else {
        this.panY = (height - bounds.height * this.zoom) / 2 - bounds.y * this.zoom;
      }
    } else {
      this.zoom = Math.max(0.05, Math.min(2.5, Math.min(fitW, fitH)));
      this.panX = (width - bounds.width * this.zoom) / 2 - bounds.x * this.zoom;
      this.panY = (height - bounds.height * this.zoom) / 2 - bounds.y * this.zoom;
    }
    this.applyTransform();
    this.renderStatus();
  }

  private fitToWidth() {
    this.syncStageDimensions();
    const viewport = this.el("viewport");
    const pad = 32;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (width < 40 || height < 40) return;
    const size = this.size();
    const bounds =
      this.deck.mode === "slide"
        ? { x: 0, y: 0, width: size.width, height: size.height }
        : contentBounds(this.current(), size.width, size.height);
    this.zoom = Math.max(0.15, Math.min(2.0, (width - pad) / Math.max(1, bounds.width)));
    this.panX = (width - bounds.width * this.zoom) / 2 - bounds.x * this.zoom;
    this.panY = bounds.height * this.zoom > height - pad ? 24 - bounds.y * this.zoom : (height - bounds.height * this.zoom) / 2 - bounds.y * this.zoom;
    this.applyTransform();
    this.renderStatus();
  }

  private fitWholePage() {
    this.syncStageDimensions();
    const viewport = this.el("viewport");
    const pad = 40;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (width < 40 || height < 40) return;
    const size = this.size();
    const bounds =
      this.deck.mode === "slide"
        ? { x: 0, y: 0, width: size.width, height: size.height }
        : contentBounds(this.current(), size.width, size.height);
    this.zoom = Math.max(0.05, Math.min(2.5, Math.min((width - pad) / Math.max(1, bounds.width), (height - pad) / Math.max(1, bounds.height))));
    this.panX = (width - bounds.width * this.zoom) / 2 - bounds.x * this.zoom;
    this.panY = (height - bounds.height * this.zoom) / 2 - bounds.y * this.zoom;
    this.applyTransform();
    this.renderStatus();
  }

  private applyTransform() {
    this.el("stage").style.transform =
      `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
    this.onViewportChange?.();
  }

  /** Change zoom keeping the slide point under (clientX, clientY) fixed. */
  private zoomAt(next: number, clientX: number, clientY: number) {
    const zoom = Math.min(3.0, Math.max(0.05, next));
    const rect = this.el("viewport").getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const ratio = zoom / this.zoom;
    this.panX = px - (px - this.panX) * ratio;
    this.panY = py - (py - this.panY) * ratio;
    this.zoom = zoom;
    this.applyTransform();
    this.renderStatus();
  }

  private startPan(event: PointerEvent) {
    this.drag = {
      kind: "pan",
      startX: event.clientX - this.panX,
      startY: event.clientY - this.panY,
      origin: this.selected() ?? defaultComponent("container", 0, 0),
      moved: false,
    };
    this.userZoomed = true;
    this.el("viewport").classList.add("panning");
  }

  private clientToSlide(event: PointerEvent | MouseEvent | DragEvent): { x: number; y: number } {
    const rect = this.el("slide").getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return { x: 0, y: 0 };
    const size = this.size();
    return {
      x: ((event.clientX - rect.left) / rect.width) * size.width,
      y: ((event.clientY - rect.top) / rect.height) * size.height,
    };
  }

  /** All layers containing (x, y), ordered from top-most to bottom-most. */
  private hitsAt(x: number, y: number): SlideComponent[] {
    const hits = [...this.current().components].reverse().filter((component) => {
      if (
        component.hidden ||
        x < component.x ||
        y < component.y ||
        x > component.x + component.width ||
        y > component.y + component.height
      ) {
        return false;
      }
      if (component.type === "arrow") {
        return hitTestArrow(component, x, y);
      }
      return true;
    });
    const topHit = hits[0];
    const gid = topHit?.groupId;
    if (hits.length > 1 && topHit && gid && !isTextual(topHit)) {
      const textIdx = hits.findIndex((c) => c.groupId === gid && isTextual(c));
      if (textIdx > 0) {
        const [textHit] = hits.splice(textIdx, 1);
        hits.unshift(textHit!);
      }
    }
    return hits;
  }

  private hit(x: number, y: number): SlideComponent | undefined {
    return this.hitsAt(x, y)[0];
  }

  private onPointerDown(event: PointerEvent) {
    this.hideContextMenu();
    if (event.button === 2) return;

    const target = event.target as HTMLElement;
    if (this.editing) {
      // Native clicks/drags inside the active inline editor move the caret or highlight text.
      if (target.closest(".el.editing")) return;
      // Clicking outside commits the inline edit in place AND continues to select/act on what was clicked!
      this.finishTextEdit(true);
    }

    const arrowHandleNode = target.closest<HTMLElement>(".arrow-handle");
    if (arrowHandleNode) {
      const origin = this.selected();
      if (!origin || origin.type !== "arrow") return;
      this.drag = {
        kind: "arrow-handle",
        arrowHandle: (arrowHandleNode.dataset.arrowHandle as ArrowHandle) || "end",
        startX: event.clientX,
        startY: event.clientY,
        origin: structuredClone(origin),
        moved: false,
      };
      event.preventDefault();
      return;
    }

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

    const point = this.clientToSlide(event);
    if (this.tool !== "select") {
      this.placeComponent(this.tool, point.x, point.y);
      return;
    }

    const hits = this.hitsAt(point.x, point.y);
    let hit = hits[0];
    let altCycleTargetId: string | undefined;
    if (event.altKey && hits.length > 1 && this.selectedId) {
      const currentIdx = hits.findIndex((c) => c.id === this.selectedId);
      if (currentIdx >= 0) {
        const current = hits[currentIdx]!;
        const isDetachableContainer =
          currentIdx === 0 &&
          current.type === "container" &&
          !current.groupId &&
          findEnclosedHigherZLayers(this.current().components, current).length > 0;
        if (isDetachableContainer) {
          // Keep the container as the drag target so Alt+drag detaches it from its
          // enclosed children; if the user releases without dragging, cycle on pointerup.
          altCycleTargetId = hits[(currentIdx + 1) % hits.length]!.id;
        } else {
          hit = hits[(currentIdx + 1) % hits.length];
        }
      }
    }
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    const now = performance.now();
    const isDouble =
      !additive && !!hit && !!this.lastClick && this.lastClick.id === hit.id && now - this.lastClick.at < 450;
    this.lastClick = hit ? { id: hit.id, at: now } : null;

    if (hit && isDouble && (hit.interaction?.kind === "toggle" || hit.interaction?.kind === "tab")) {
      this.lastClick = null;
      event.preventDefault();
      this.switchPanel(hit);
      return;
    }
    if (hit && isDouble && isTextual(hit)) {
      this.selectedId = hit.id;
      this.lastClick = null;
      event.preventDefault();
      this.setPropsOpen(true);
      this.startTextEdit({ clientX: event.clientX, clientY: event.clientY });
      this.renderLayers();
      this.renderProps();
      return;
    }

    const before = this.selectedIds.join(" ");
    if (hit) {
      const wasPrimarySelected = !additive && this.selectedId === hit.id;
      if (additive) {
        // Shift/⌘-click toggles membership; nothing moves on this press.
        this.selectedIds = this.isSelected(hit.id)
          ? this.selectedIds.filter((id) => id !== hit.id)
          : [...this.selectedIds, hit.id];
      } else {
        if (hit.groupId) {
          const members = this.current()
            .components.filter((c) => c.groupId === hit.groupId && c.id !== hit.id)
            .map((c) => c.id);
          this.selectedIds = [...members, hit.id];
        } else if (!this.isSelected(hit.id)) {
          this.selectedId = hit.id;
        }
        const selectedLayers = this.selectedAll();
        const enclosedOrigins =
          selectedLayers.length === 1 &&
          selectedLayers[0]!.type === "container" &&
          !selectedLayers[0]!.groupId
            ? findEnclosedHigherZLayers(this.current().components, selectedLayers[0]!).map((c) => structuredClone(c))
            : undefined;
        this.drag = {
          kind: "move",
          startX: event.clientX,
          startY: event.clientY,
          origin: structuredClone(hit),
          origins: selectedLayers.map((component) => structuredClone(component)),
          enclosedOrigins: enclosedOrigins?.length ? enclosedOrigins : undefined,
          canClickEdit: wasPrimarySelected && Boolean(isTextual(hit)),
          altCycleTargetId,
          moved: false,
        };
      }
    } else if (this.insideSlide(point)) {
      // Empty slide area: drag a marquee to select several layers. Shift
      // adds to the current selection; a plain click clears it.
      this.drag = {
        kind: "marquee",
        startX: point.x,
        startY: point.y,
        origin: defaultComponent("container", point.x, point.y),
        keep: additive ? [...this.selectedIds] : [],
        moved: false,
      };
      if (!additive) {
        this.selectedIds = [];
        this.setPropsOpen(false);
      }
    } else {
      // Grey canvas around the slide: drag pans, like every other canvas tool.
      this.startPan(event);
    }
    if (hit) {
      this.setPropsOpen(this.selectedIds.length > 0);
    }
    this.renderOverlay();
    if (before !== this.selectedIds.join(" ")) {
      this.renderLayers();
      this.renderProps();
    }
  }

  private insideSlide(point: { x: number; y: number }): boolean {
    const size = this.size();
    return point.x >= 0 && point.y >= 0 && point.x <= size.width && point.y <= size.height;
  }

  /** Marquee rectangle in slide coordinates, from the drag start to `point`. */
  private marqueeRect(point: { x: number; y: number }) {
    const drag = this.drag!;
    const x = Math.min(drag.startX, point.x);
    const y = Math.min(drag.startY, point.y);
    return { x, y, width: Math.abs(point.x - drag.startX), height: Math.abs(point.y - drag.startY) };
  }

  private onPointerMove(event: PointerEvent) {
    if (!this.drag) {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        this.el("viewport").contains(target) &&
        !target.closest(".handle") &&
        !target.closest(".arrow-handle")
      ) {
        const point = this.clientToSlide(event);
        const hit = this.hit(point.x, point.y);
        this.setHovered(hit?.id ?? null);
      } else if (this.hoveredId) {
        this.setHovered(null);
      }
      return;
    }
    if (this.drag.kind === "pan") {
      this.panX = event.clientX - this.drag.startX;
      this.panY = event.clientY - this.drag.startY;
      this.applyTransform();
      return;
    }

    if (this.drag.kind === "marquee") {
      const point = this.clientToSlide(event);
      const rect = this.marqueeRect(point);
      if (rect.width > DRAG_THRESHOLD || rect.height > DRAG_THRESHOLD) this.drag.moved = true;
      const keep = this.drag.keep ?? [];
      const inside = this.current()
        .components.filter((c) => !c.hidden && intersects(rect, c) && !keep.includes(c.id))
        .map((c) => c.id);
      this.selectedIds = [...keep, ...inside];
      this.renderOverlay();
      this.renderMarquee(rect);
      return;
    }

    const dist = Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY);
    if (dist > DRAG_THRESHOLD) this.drag.moved = true;
    if (!this.drag.moved && this.drag.kind === "move") return;

    const useGrid = !event.altKey;
    const rect = this.el("slide").getBoundingClientRect();
    const size = this.size();
    const dx = ((event.clientX - this.drag.startX) / Math.max(rect.width, 1)) * size.width;
    const dy = ((event.clientY - this.drag.startY) / Math.max(rect.height, 1)) * size.height;
    const slide = this.current();

    if (this.drag.kind === "arrow-handle") {
      const origin = this.drag.origin;
      const index = slide.components.findIndex((component) => component.id === origin.id);
      if (index < 0) return;
      const ox1 = origin.x1 ?? origin.x + 16;
      const oy1 = origin.y1 ?? origin.y + origin.height / 2;
      const ox2 = origin.x2 ?? origin.x + origin.width - 16;
      const oy2 = origin.y2 ?? origin.y + origin.height / 2;
      const updated: SlideComponent = { ...slide.components[index]! };
      if (this.drag.arrowHandle === "start") {
        updated.x1 = snap(ox1 + dx, useGrid);
        updated.y1 = snap(oy1 + dy, useGrid);
      } else if (this.drag.arrowHandle === "end") {
        updated.x2 = snap(ox2 + dx, useGrid);
        updated.y2 = snap(oy2 + dy, useGrid);
      } else if (this.drag.arrowHandle === "bend") {
        const point = this.clientToSlide(event);
        const chordDx = ox2 - ox1;
        const chordDy = oy2 - oy1;
        const len = Math.hypot(chordDx, chordDy) || 1;
        const nx = -chordDy / len;
        const ny = chordDx / len;
        const midX = (ox1 + ox2) / 2;
        const midY = (oy1 + oy2) / 2;
        const perpDist = (point.x - midX) * nx + (point.y - midY) * ny;
        const curve = Math.max(-360, Math.min(360, Math.round(perpDist * 2)));
        updated.arrowCurve = Math.abs(curve) < 6 ? 0 : curve;
        if (Math.abs(curve) >= 6 && (updated.arrowStyle ?? "straight") === "straight") {
          updated.arrowStyle = "curved";
        }
      }
      const synced = syncArrowBounds(updated);
      slide.components[index] = synced;
      this.updateArrowNode(synced);
      this.renderOverlay();
      return;
    }

    if (this.drag.kind === "move") {
      // Snap the primary layer; the rest keep their offsets so the group
      // does not drift apart.
      const origin = this.drag.origin;
      const sx = snap(origin.x + dx, useGrid) - origin.x;
      const sy = snap(origin.y + dy, useGrid) - origin.y;
      let gx = sx;
      let gy = sy;
      const moveWithEnclosed = Boolean(this.drag.enclosedOrigins?.length) && !event.altKey;
      const activeMoving = moveWithEnclosed
        ? [...(this.drag.origins ?? [origin]), ...(this.drag.enclosedOrigins ?? [])]
        : (this.drag.origins ?? [origin]);
      // Only clamp to slide bounds when explicitly in boxed slide mode.
      if (this.deck.mode === "slide") {
        for (const o of activeMoving) {
          gx = Math.max(-o.x, Math.min(gx, size.width - o.width - o.x));
          gy = Math.max(-o.y, Math.min(gy, size.height - o.height - o.y));
        }
      }
      const applyOffset = (o: SlideComponent, ox: number, oy: number) => {
        const index = slide.components.findIndex((component) => component.id === o.id);
        if (index < 0) return;
        const current = slide.components[index]!;
        if (o.type === "arrow") {
          const movedArrow = syncArrowBounds({
            ...current,
            x: o.x + ox,
            y: o.y + oy,
            x1: (o.x1 ?? o.x + 16) + ox,
            y1: (o.y1 ?? o.y + o.height / 2) + oy,
            x2: (o.x2 ?? o.x + o.width - 16) + ox,
            y2: (o.y2 ?? o.y + o.height / 2) + oy,
          });
          slide.components[index] = movedArrow;
          this.updateArrowNode(movedArrow);
        } else {
          slide.components[index] = { ...current, x: o.x + ox, y: o.y + oy };
          this.positionNode(slide.components[index]!);
        }
      };
      for (const o of this.drag.origins ?? [origin]) {
        applyOffset(o, gx, gy);
      }
      if (this.drag.enclosedOrigins?.length) {
        for (const o of this.drag.enclosedOrigins) {
          applyOffset(o, moveWithEnclosed ? gx : 0, moveWithEnclosed ? gy : 0);
        }
      }
    } else {
      const origin = this.drag.origin;
      const index = slide.components.findIndex((component) => component.id === origin.id);
      if (index < 0) return;
      slide.components[index] = clampComponent(
        resizeBox(origin, this.drag.handle!, dx, dy, useGrid),
        this.clampOpts(),
      );
      if (slide.components[index]!.type === "arrow") {
        this.updateArrowNode(slide.components[index]!);
      } else {
        this.positionNode(slide.components[index]!);
      }
    }
    this.renderOverlay();
  }

  /** Move/resize the existing DOM node instead of rebuilding the slide (images
   *  and fonts would otherwise be re-created on every pointer move). */
  private positionNode(component: SlideComponent) {
    const el = this.root.querySelector<HTMLElement>(`#slide .el[data-id="${component.id}"]`);
    if (!el) return;
    el.style.left = `${component.x}px`;
    el.style.top = `${component.y}px`;
    el.style.width = `${component.width}px`;
    el.style.height = `${component.height}px`;
  }

  /** Live-update an arrow DOM node (bounding box, SVG path, and midpoint label) during drag. */
  private updateArrowNode(component: SlideComponent) {
    const el = this.root.querySelector<HTMLElement>(`#slide .el[data-id="${component.id}"]`);
    if (!el) return;
    el.style.left = `${component.x}px`;
    el.style.top = `${component.y}px`;
    el.style.width = `${component.width}px`;
    el.style.height = `${component.height}px`;
    const { svg, midLocalX, midLocalY } = renderArrowSvgMarkup(component);
    const oldSvg = el.querySelector("svg");
    if (oldSvg) {
      const temp = document.createElement("div");
      temp.innerHTML = svg;
      const newSvg = temp.firstElementChild;
      if (newSvg) oldSvg.replaceWith(newSvg);
    }
    const label = el.querySelector<HTMLElement>(".arrow-label");
    if (label) {
      label.style.left = `${Math.round(midLocalX * 10) / 10}px`;
      label.style.top = `${Math.round(midLocalY * 10) / 10}px`;
    }
  }

  private renderMarquee(rect: { x: number; y: number; width: number; height: number } | null) {
    const overlay = this.el("overlay");
    let box = overlay.querySelector<HTMLElement>(".marquee");
    if (!rect) {
      box?.remove();
      return;
    }
    if (!box) {
      box = document.createElement("div");
      box.className = "marquee";
      overlay.append(box);
    }
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
  }

  private onPointerUp(event?: PointerEvent) {
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    if (drag.kind === "pan") {
      this.el("viewport").classList.remove("panning");
      return;
    }
    if (drag.kind === "marquee") {
      this.renderMarquee(null);
      this.setPropsOpen(this.selectedIds.length > 0);
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
      const n = this.selectedIds.length;
      this.status = n ? `${n} layer${n === 1 ? "" : "s"} selected` : "Select";
      this.renderStatus();
      return;
    }
    if (drag.moved) {
      if (drag.kind === "resize") {
        const comp = this.current().components.find((c) => c.id === drag.origin.id);
        if (comp && comp.type === "text" && comp.width < drag.origin.width) {
          const node = this.textNode(comp.id);
          if (node) {
            const vertPad = (comp.paddingTop ?? comp.padding ?? 0) + (comp.paddingBottom ?? comp.padding ?? 0);
            const borderW = comp.borderWidth ?? parseBorder(comp.border).width;
            const neededHeight = Math.ceil(node.scrollHeight + vertPad + borderW * 2);
            if (neededHeight > comp.height) {
              comp.height = neededHeight;
            }
          }
        }
      }
      const label =
        drag.kind === "arrow-handle"
          ? "Adjusted arrow"
          : drag.kind === "resize"
            ? "Resized"
            : (drag.origins?.length ?? 1) > 1
              ? `Moved ${drag.origins!.length} layers`
              : "Moved";
      this.commit(label);
      return;
    }
    if (drag.kind === "move" && drag.altCycleTargetId) {
      this.selectedId = drag.altCycleTargetId;
      this.setPropsOpen(this.selectedIds.length > 0);
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
      return;
    }
    // Clicking an already-selected text component a second time (without dragging)
    // enters inline editing right where the user clicked.
    if (drag.kind === "move" && drag.canClickEdit && isTextual(this.selected())) {
      this.selectedId = drag.origin.id;
      this.startTextEdit(
        event ? { clientX: event.clientX, clientY: event.clientY } : { clientX: drag.startX, clientY: drag.startY },
      );
      this.renderLayers();
      this.renderProps();
    }
  }

  /** Native fallback (fires when nothing re-rendered between the clicks). */
  private onDoubleClick(event: MouseEvent) {
    if (this.editing) return;
    const hit = this.hit(this.clientToSlide(event).x, this.clientToSlide(event).y);
    if (isTextual(hit)) {
      this.selectedId = hit.id;
      this.startTextEdit({ clientX: event.clientX, clientY: event.clientY });
    }
  }

  private async onDrop(event: DragEvent) {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.type.startsWith("image/")) {
      const point = this.clientToSlide(event);
      const created = this.placeComponent("image", point.x, point.y, false);
      this.pendingImageId = created.id;
      await this.assignImage(file);
      return;
    }
    if (/\.(pptx|html?|htm)$/i.test(file.name) || file.type === "text/html" || file.type.includes("presentation")) {
      await this.importUserFile(file);
    }
  }

  private placeComponent(type: Exclude<Tool, "select"> | "button", x: number, y: number, pickImage = true) {
    const created = type === "button" ? buttonPreset() : defaultComponent(type, 0, 0);
    if (type === "button") {
      this.newButtonId = created.id;
      this.el("props").scrollTop = 0;
    }
    if (type === "arrow") {
      const halfSpan = 130;
      created.x1 = snap(x - halfSpan, true);
      created.y1 = snap(y, true);
      created.x2 = snap(x + halfSpan, true);
      created.y2 = snap(y, true);
      syncArrowBounds(created);
    } else {
      created.x = snap(x - created.width / 2, true);
      created.y = snap(y - created.height / 2, true);
    }
    this.current().components.push(clampComponent(created, this.clampOpts()));
    this.selectedId = created.id;
    this.tool = "select";
    this.setPropsOpen(true);
    if (type === "image" && pickImage) {
      this.pendingImageId = created.id;
      this.el<HTMLInputElement>("file").click();
    }
    this.commit(
      type === "text"
        ? "Added text"
        : type === "arrow"
          ? "Added arrow"
          : type === "input"
            ? "Added input field"
            : `Added ${type}`,
    );
    if (type === "text") this.startTextEdit({ selectAll: true });
    return created;
  }

  private async assignImage(file: File) {
    const id = this.pendingImageId ?? this.selectedId;
    this.pendingImageId = null;
    if (!id) return;
    const src = await readFile(file);
    const slide = this.current();
    const index = slide.components.findIndex((component) => component.id === id);
    if (index < 0) return;
    slide.components[index] = {
      ...slide.components[index]!,
      src,
      name: file.name || "Image",
    };
    this.selectedId = id;
    this.commit("Image added");
  }

  private textNode(id = this.editingId ?? this.selectedId): HTMLElement | null {
    if (!id) return null;
    return this.root.querySelector(`.el[data-id="${id}"] .text`);
  }

  private scheduleEmit() {
    if (this.emitTimer != null) window.clearTimeout(this.emitTimer);
    this.emitTimer = window.setTimeout(() => {
      this.emitTimer = null;
      this.deck.updatedAt = new Date().toISOString();
      this.deck.source = "user";
      delete this.deck.rawHtml;
      this.committed = snapshot(this.deck);
      this.onChange?.(this.committed);
    }, 120);
  }

  private flushEmit(force = false) {
    const hadPending = this.emitTimer != null;
    if (this.emitTimer != null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (!hadPending && !force) return;
    this.deck.updatedAt = new Date().toISOString();
    this.deck.source = "user";
    delete this.deck.rawHtml;
    this.committed = snapshot(this.deck);
    this.onChange?.(this.committed);
  }

  private startTextEdit(opts?: { clientX?: number; clientY?: number; selectAll?: boolean }) {
    const selected = this.selected();
    if (!isTextual(selected)) return;
    if (this.editing && this.editingId === selected.id) return;
    if (this.editing) this.finishTextEdit(true);

    this.editing = true;
    this.editingId = selected.id;
    this.editingBaseDeck = snapshot(this.committed);
    this.status = "Editing text — click anywhere outside or press Esc when done";
    this.renderSlide();
    this.renderOverlay();
    this.renderStatus();

    const node = this.textNode(selected.id);
    const wrap = this.root.querySelector<HTMLElement>(`.el[data-id="${selected.id}"]`);
    if (!node || !wrap) {
      this.editing = false;
      this.editingId = null;
      this.editingBaseDeck = null;
      return;
    }
    wrap.classList.add("editing");
    node.contentEditable = "true";
    node.spellcheck = true;

    const onInput = () => {
      const comp = this.current().components.find((c) => c.id === selected.id);
      if (!comp || !isTextual(comp)) return;
      const html = sanitizeInlineHtmlFragment(node.innerHTML);
      const rawText = node.innerText.replace(/\u00a0/g, " ").replace(/\r\n/g, "\n");
      const text = html ? stripInlineHtmlToText(html) : rawText.replace(/\n$/, "");
      comp.text = text;
      comp.html = html;
      if (comp.type === "arrow") {
        node.dataset.empty = text.trim() ? "false" : "true";
      } else {
        // Auto-expand box height if newly typed lines exceed current height (incl. directional padding & borders)
        const vertPad = (comp.paddingTop ?? comp.padding ?? 0) + (comp.paddingBottom ?? comp.padding ?? 0);
        const horizPad = (comp.paddingLeft ?? comp.padding ?? 0) + (comp.paddingRight ?? comp.padding ?? 0);
        const borderW = comp.borderWidth ?? parseBorder(comp.border).width;
        const neededHeight = Math.ceil(node.scrollHeight + vertPad + borderW * 2);
        let boxChanged = false;
        if (neededHeight > comp.height) {
          comp.height = neededHeight;
          wrap.style.height = `${comp.height}px`;
          boxChanged = true;
        }
        if (comp.whiteSpace === "nowrap") {
          const neededWidth = Math.ceil(node.scrollWidth + horizPad + borderW * 2);
          const { deltaW, updatedIds } = adjustNoWrapControlWidth(this.current().components, comp, neededWidth);
          if (deltaW > 0) {
            for (const id of updatedIds) {
              const el = this.root.querySelector<HTMLElement>(`.el[data-id="${id}"]`);
              const updated = this.current().components.find((c) => c.id === id);
              if (el && updated) {
                el.style.left = `${updated.x}px`;
                el.style.width = `${updated.width}px`;
              }
            }
            boxChanged = true;
          }
        }
        if (boxChanged) this.renderOverlay();
      }
      this.syncPropValues(comp);
      this.scheduleEmit();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      const meta = event.metaKey || event.ctrlKey;
      if (event.key === "Escape") {
        event.preventDefault();
        this.finishTextEdit(true);
        return;
      }
      if (meta && !event.altKey) {
        const k = event.key.toLowerCase();
        if (k === "b") {
          event.preventDefault();
          document.execCommand("bold");
          onInput();
          return;
        }
        if (k === "i") {
          event.preventDefault();
          document.execCommand("italic");
          onInput();
          return;
        }
        if (k === "u") {
          event.preventDefault();
          document.execCommand("underline");
          onInput();
          return;
        }
      }
      if (event.key === "Enter" && !meta) {
        event.preventDefault();
        if (!document.execCommand("insertLineBreak")) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount) {
            const range = sel.getRangeAt(0);
            range.deleteContents();
            const br = document.createElement("br");
            range.insertNode(br);
            range.setStartAfter(br);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        onInput();
      }
    };

    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      const htmlClip = event.clipboardData?.getData("text/html") ?? "";
      const plainClip = event.clipboardData?.getData("text/plain") ?? "";
      const cleanHtml = htmlClip ? sanitizeInlineHtmlFragment(htmlClip) : undefined;
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        if (cleanHtml) {
          const temp = document.createElement("div");
          temp.innerHTML = cleanHtml;
          const frag = document.createDocumentFragment();
          let lastNode: Node | null = null;
          while (temp.firstChild) {
            lastNode = temp.firstChild;
            frag.appendChild(lastNode);
          }
          range.insertNode(frag);
          if (lastNode) {
            range.setStartAfter(lastNode);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } else if (plainClip) {
          const lines = plainClip.replace(/\r\n?/g, "\n").split("\n");
          const frag = document.createDocumentFragment();
          let lastNode: Node | null = null;
          lines.forEach((line, idx) => {
            if (idx > 0) {
              lastNode = document.createElement("br");
              frag.appendChild(lastNode);
            }
            if (line) {
              lastNode = document.createTextNode(line);
              frag.appendChild(lastNode);
            }
          });
          range.insertNode(frag);
          if (lastNode) {
            range.setStartAfter(lastNode);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      }
      onInput();
    };

    node.addEventListener("input", onInput);
    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("paste", onPaste);
    node.addEventListener(
      "blur",
      () => {
        window.setTimeout(() => {
          if (this.editing && this.editingId === selected.id && document.activeElement !== node) {
            this.finishTextEdit(true);
          }
        }, 0);
      },
      { once: true },
    );

    node.focus({ preventScroll: true });
    this.placeCaretInNode(node, opts);
  }

  private placeCaretInNode(
    node: HTMLElement,
    opts?: { clientX?: number; clientY?: number; selectAll?: boolean },
  ) {
    const selection = window.getSelection();
    if (!selection) return;
    if (opts?.selectAll) {
      const range = document.createRange();
      range.selectNodeContents(node);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    if (opts?.clientX != null && opts?.clientY != null) {
      const doc = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      };
      if (typeof doc.caretRangeFromPoint === "function") {
        const range = doc.caretRangeFromPoint(opts.clientX, opts.clientY);
        if (range && node.contains(range.startContainer)) {
          selection.removeAllRanges();
          selection.addRange(range);
          return;
        }
      } else if (typeof doc.caretPositionFromPoint === "function") {
        const pos = doc.caretPositionFromPoint(opts.clientX, opts.clientY);
        if (pos && node.contains(pos.offsetNode)) {
          const range = document.createRange();
          range.setStart(pos.offsetNode, pos.offset);
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
          return;
        }
      }
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /**
   * Leave inline text edit mode. With `commitChange` the new text is written
   * as its own history step without rebuilding #slide mid-click; without it
   * the text is applied in place so the caller's pending commit picks it up.
   */
  private finishTextEdit(commitChange = true) {
    if (!this.editing) return;
    if (this.emitTimer != null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    const editId = this.editingId ?? this.selectedId;
    const baseDeck = this.editingBaseDeck;
    const node = this.textNode(editId);
    const comp = this.current().components.find((c) => c.id === editId);
    const html = node ? sanitizeInlineHtmlFragment(node.innerHTML) : comp?.html;
    const rawText = node?.innerText.replace(/\u00a0/g, " ").replace(/\r\n/g, "\n") ?? comp?.text ?? "";
    const text = html ? stripInlineHtmlToText(html) : rawText.replace(/\n$/, "");

    this.editing = false;
    this.editingId = null;
    this.editingBaseDeck = null;
    node?.removeAttribute("contenteditable");
    this.root.querySelectorAll(".el.editing").forEach((el) => el.classList.remove("editing"));

    if (!comp || !isTextual(comp)) return;
    if (node) {
      if (comp.type === "arrow") {
        node.dataset.empty = text.trim() ? "false" : "true";
      } else {
        const vertPad = (comp.paddingTop ?? comp.padding ?? 0) + (comp.paddingBottom ?? comp.padding ?? 0);
        const horizPad = (comp.paddingLeft ?? comp.padding ?? 0) + (comp.paddingRight ?? comp.padding ?? 0);
        const borderW = comp.borderWidth ?? parseBorder(comp.border).width;
        const neededHeight = Math.ceil(node.scrollHeight + vertPad + borderW * 2);
        if (neededHeight > comp.height) {
          comp.height = neededHeight;
          const wrap = this.root.querySelector<HTMLElement>(`.el[data-id="${comp.id}"]`);
          if (wrap) wrap.style.height = `${comp.height}px`;
        }
        if (comp.whiteSpace === "nowrap") {
          const neededWidth = Math.ceil(node.scrollWidth + horizPad + borderW * 2);
          const { deltaW, updatedIds } = adjustNoWrapControlWidth(this.current().components, comp, neededWidth);
          if (deltaW > 0) {
            for (const id of updatedIds) {
              const el = this.root.querySelector<HTMLElement>(`.el[data-id="${id}"]`);
              const updated = this.current().components.find((c) => c.id === id);
              if (el && updated) {
                el.style.left = `${updated.x}px`;
                el.style.width = `${updated.width}px`;
              }
            }
          }
        }
      }
    }
    comp.text = text;
    comp.html = html;

    const baseComp = baseDeck
      ? slideAt(baseDeck, this.slideIndex)?.components.find((c) => c.id === comp.id)
      : undefined;
    const changed =
      !baseComp ||
      baseComp.text !== comp.text ||
      baseComp.html !== comp.html ||
      baseComp.height !== comp.height ||
      baseComp.width !== comp.width;

    if (!commitChange) return;

    if (!changed) {
      this.status = "Ready";
      this.renderOverlay();
      this.renderStatus();
      return;
    }

    if (baseDeck) {
      this.history.push(baseDeck);
      if (this.history.length > HISTORY_LIMIT) this.history.shift();
      this.future = [];
    }
    this.deck.updatedAt = new Date().toISOString();
    this.deck.source = "user";
    delete this.deck.rawHtml;
    this.committed = snapshot(this.deck);
    this.status = "Edited text";
    this.onChange?.(this.committed);
    this.syncPropValues(comp);
    this.renderOverlay();
    this.renderLayers();
    this.renderStatus();
  }

  private removeSelected() {
    const n = this.selectedIds.length;
    if (!n) return;
    this.current().components = this.current().components.filter((component) => !this.isSelected(component.id));
    this.selectedIds = [];
    this.setPropsOpen(false);
    this.commit(n > 1 ? `Deleted ${n} layers` : "Deleted");
  }

  /** Move the selection one step in z-order, keeping its internal order. */
  private nudgeLayer(direction: 1 | -1) {
    const slide = this.current();
    const items = slide.components;
    const indices = items.map((c, i) => (this.isSelected(c.id) ? i : -1)).filter((i) => i >= 0);
    if (!indices.length) return;
    if (direction > 0) {
      if (indices[indices.length - 1] === items.length - 1) return;
      for (const i of [...indices].reverse()) [items[i], items[i + 1]] = [items[i + 1]!, items[i]!];
    } else {
      if (indices[0] === 0) return;
      for (const i of indices) [items[i], items[i - 1]] = [items[i - 1]!, items[i]!];
    }
    this.commit(direction > 0 ? "Brought forward" : "Sent back");
  }

  /** Move the selection all the way to the front or back of the slide. */
  private moveLayerToEdge(toFront: boolean) {
    const slide = this.current();
    const selected = slide.components.filter((c) => this.isSelected(c.id));
    if (!selected.length) return;
    const rest = slide.components.filter((c) => !this.isSelected(c.id));
    if (!rest.length) return;
    slide.components = toFront ? [...rest, ...selected] : [...selected, ...rest];
    this.commit(toFront ? "Brought to front" : "Sent to back");
  }

  private addSlide() {
    this.deck.slides.push(emptySlide(`Slide ${this.deck.slides.length + 1}`));
    this.slideIndex = this.deck.slides.length - 1;
    this.selectedId = null;
    this.commit("Added slide");
    this.revealThumb();
  }

  private goToSlide(index: number) {
    const next = Math.max(0, Math.min(index, this.deck.slides.length - 1));
    if (next === this.slideIndex) return;
    this.finishTextEdit();
    this.slideIndex = next;
    this.selectedId = null;
    this.render();
    this.revealThumb();
  }

  /**
   * Delete a slide. No confirmation: it is one undo step (⌘Z brings the slide
   * back and shows it). The last remaining slide stays, a deck needs one.
   */
  private deleteSlide(index = this.slideIndex) {
    if (this.deck.slides.length <= 1 || !this.deck.slides[index]) return;
    this.finishTextEdit();
    const shown = this.current();
    this.deck.slides.splice(index, 1);
    // Deleting another slide keeps the one on screen; deleting the one on
    // screen moves to its successor (or the new last slide).
    const kept = this.deck.slides.indexOf(shown);
    this.slideIndex = kept >= 0 ? kept : Math.min(index, this.deck.slides.length - 1);
    if (kept < 0) this.selectedId = null;
    this.commit(`Deleted slide ${index + 1} · ${UNDO_KEY} to undo`);
    this.revealThumb();
  }

  /** Move a slide to position `to` (index in the deck after the move). */
  private moveSlide(from: number, to: number) {
    const slides = this.deck.slides;
    const target = Math.max(0, Math.min(to, slides.length - 1));
    if (from === target || !slides[from]) return;
    this.finishTextEdit();
    const shown = this.current();
    const [moved] = slides.splice(from, 1);
    slides.splice(target, 0, moved!);
    // Whatever was on screen stays on screen.
    this.slideIndex = Math.max(0, slides.indexOf(shown));
    this.commit(`Moved slide ${from + 1} to position ${target + 1}`);
    this.revealThumb();
  }

  /** Keep the current slide's thumbnail in view in a long filmstrip. */
  private revealThumb() {
    this.root
      .querySelector(`#thumbs .thumb[data-index="${this.slideIndex}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  private thumbIndex(target: EventTarget | null): number {
    const thumb = (target as HTMLElement | null)?.closest<HTMLElement>(".thumb");
    return thumb ? Number(thumb.dataset.index) : -1;
  }

  /**
   * Filmstrip interaction, delegated on the container because thumbnails are
   * rebuilt on every render: click selects, the × deletes, dragging reorders,
   * and with a thumbnail focused ← → walk the slides, ⌘/Ctrl+← → move the
   * slide, Delete removes it.
   */
  private bindFilmstrip() {
    const thumbs = this.el("thumbs");

    thumbs.addEventListener("click", (event) => {
      if (this.suppressThumbClick) {
        this.suppressThumbClick = false;
        return;
      }
      const index = this.thumbIndex(event.target);
      if (index < 0) return;
      if ((event.target as HTMLElement).closest(".thumb-delete")) {
        this.deleteSlide(index);
        return;
      }
      if (index === this.slideIndex) {
        // Clicking the current slide deselects, so the Slide panel shows.
        if (this.selectedIds.length) {
          this.finishTextEdit();
          this.selectedId = null;
          this.setPropsOpen(false);
          this.render();
        }
        return;
      }
      this.goToSlide(index);
    });

    thumbs.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest(".thumb-delete")) return;
      const from = this.thumbIndex(event.target);
      if (from < 0 || this.deck.slides.length < 2) return;
      this.suppressThumbClick = false;
      this.thumbDrag = { from, startX: event.clientX, pointerId: event.pointerId, to: from, active: false };
    });

    window.addEventListener("pointermove", (event) => {
      const drag = this.thumbDrag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.active) {
        if (Math.abs(event.clientX - drag.startX) <= DRAG_THRESHOLD) return;
        drag.active = true;
        thumbs.classList.add("reordering");
        thumbs.querySelector(`.thumb[data-index="${drag.from}"]`)?.classList.add("dragging");
      }
      event.preventDefault();
      // Long decks: scroll the strip while dragging against either end.
      const strip = thumbs.parentElement!;
      const bounds = strip.getBoundingClientRect();
      if (event.clientX < bounds.left + 48) strip.scrollLeft -= 16;
      else if (event.clientX > bounds.right - 48) strip.scrollLeft += 16;
      this.updateThumbDrop(event.clientX);
    });

    const endDrag = (event: PointerEvent, cancelled: boolean) => {
      const drag = this.thumbDrag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      this.thumbDrag = null;
      if (!drag.active) return;
      thumbs.classList.remove("reordering");
      thumbs.querySelector(".thumb.dragging")?.classList.remove("dragging");
      thumbs.querySelector(".thumb-drop")?.remove();
      if (cancelled) return;
      // The click that follows this pointerup belongs to the drag.
      this.suppressThumbClick = true;
      window.setTimeout(() => (this.suppressThumbClick = false), 0);
      this.moveSlide(drag.from, drag.to);
    };
    window.addEventListener("pointerup", (event) => endDrag(event, false));
    window.addEventListener("pointercancel", (event) => endDrag(event, true));

    thumbs.addEventListener("keydown", (event) => {
      const index = this.thumbIndex(event.target);
      if (index < 0) return;
      const meta = event.metaKey || event.ctrlKey;
      const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      if (step) {
        if (meta) this.moveSlide(index, index + step);
        else this.goToSlide(index + step);
      } else if ((event.key === "Delete" || event.key === "Backspace") && !meta) {
        this.deleteSlide(index);
      } else {
        return;
      }
      // Handled here: the editor's own shortcuts (nudge, delete layer) stay out of it.
      event.preventDefault();
      event.stopPropagation();
    });
  }

  /** Where the dragged thumbnail would land, and the marker that shows it. */
  private updateThumbDrop(clientX: number) {
    const drag = this.thumbDrag;
    if (!drag) return;
    const thumbs = this.el("thumbs");
    const nodes = [...thumbs.querySelectorAll<HTMLElement>(".thumb")];
    // Gap index 0..n: the gap before thumbnail `gap` (n = after the last).
    let gap = nodes.length;
    for (const [i, node] of nodes.entries()) {
      const rect = node.getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) {
        gap = i;
        break;
      }
    }
    // Dropping into the gap on either side of the dragged slide moves nothing.
    drag.to = gap > drag.from ? gap - 1 : gap;
    let marker = thumbs.querySelector<HTMLElement>(".thumb-drop");
    if (drag.to === drag.from) {
      marker?.remove();
      return;
    }
    if (!marker) {
      marker = document.createElement("div");
      marker.className = "thumb-drop";
      thumbs.append(marker);
    }
    const origin = thumbs.getBoundingClientRect();
    const before = nodes[gap]?.getBoundingClientRect();
    const after = nodes[gap - 1]?.getBoundingClientRect();
    const x = before && after ? (after.right + before.left) / 2 : before ? before.left - 4 : after!.right + 4;
    marker.style.left = `${x - origin.left}px`;
  }

  /**
   * Presenter mode: the deck full screen, starting on the current slide.
   * Leaving it lands the editor on the slide that was showing.
   */
  present() {
    if (this.presenter) return;
    this.stopAnimations();
    const deck = this.getDeck();
    this.onPresentStart?.();
    const Viewer =
      deck.mode !== "slide" ||
      deck.slides.some((s) =>
        s.components.some((c) => c.controlMeta || componentAction(c) || /<a\s/i.test(c.html || "")),
      )
        ? InteractivePreview
        : Presenter;
    this.presenter = new Viewer({
      deck,
      index: this.slideIndex,
      onFill: (edits) => this.fillFields(edits),
      onClose: (index) => {
        this.presenter = null;
        if (index !== this.slideIndex && this.deck.slides[index]) {
          this.slideIndex = index;
          this.selectedId = null;
        }
        this.status = "Ready";
        this.render();
        this.revealThumb();
        this.onPresentEnd?.();
      },
    });
  }

  /**
   * Text typed into input fields while presenting. One history step per
   * batch, saved like any other edit. No redraw: the editor is covered, and
   * it renders when the presentation ends.
   */
  private fillFields(edits: FieldEdit[]) {
    let changed = 0;
    for (const edit of edits) {
      const slide = this.deck.slides.find((item) => item.id === edit.slideId);
      const component = slide?.components.find((item) => item.id === edit.componentId);
      if (!slide || !component || component.type !== "input" || component.text === edit.text) continue;
      component.text = edit.text;
      // Changed in place, so the cached filmstrip preview no longer matches.
      this.thumbCache.delete(slide);
      changed += 1;
    }
    if (changed) this.commit(changed > 1 ? `Filled ${changed} fields` : "Filled field", false);
  }

  get presenting(): boolean {
    return this.presenter !== null;
  }

  private onKey(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null;
    const inField = Boolean(
      target && (target.isContentEditable || target.matches("input, textarea, select, [contenteditable='true']")),
    );
    if (this.editing || inField) {
      if (event.key === "Escape") {
        event.preventDefault();
        this.finishTextEdit(true);
        target?.blur();
      }
      return;
    }
    if (event.code === "Space") {
      this.spaceDown = true;
    }
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key === "Enter") {
      event.preventDefault();
      this.present();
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
    if (meta && event.key.toLowerCase() === "g") {
      event.preventDefault();
      if (event.shiftKey) this.ungroupSelected();
      else this.groupSelected();
      return;
    }
    if (meta && event.key.toLowerCase() === "a") {
      event.preventDefault();
      this.selectAll();
      return;
    }
    if (event.key === "]" || event.key === "[") {
      if (this.selectedIds.length) {
        event.preventDefault();
        if (meta) this.moveLayerToEdge(event.key === "]");
        else this.nudgeLayer(event.key === "]" ? 1 : -1);
      }
      return;
    }
    if (event.key === "Enter" && isTextual(this.selected())) {
      event.preventDefault();
      this.startTextEdit();
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      this.removeSelected();
      return;
    }
    if (event.key === "Escape") {
      this.selectedId = null;
      this.tool = "select";
      this.setPropsOpen(false);
      this.render();
      return;
    }
    if (!meta && !event.altKey) {
      const k = event.key.toLowerCase();
      if (k === "t") {
        event.preventDefault();
        this.quickInsert("text");
        return;
      }
      if (k === "f" || k === "r") {
        event.preventDefault();
        this.quickInsert("container");
        return;
      }
      if (k === "a") {
        event.preventDefault();
        this.quickInsert("arrow");
        return;
      }
      if (k === "i") {
        event.preventDefault();
        this.quickInsert("image");
        return;
      }
      if (k === "l") {
        event.preventDefault();
        this.layersOpen = !this.layersOpen;
        this.syncPanelsState();
        this.refit();
        return;
      }
    }
    if (!this.selectedIds.length) return;
    const step = event.shiftKey ? 10 : 1;
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = delta[event.key];
    if (d) {
      event.preventDefault();
      this.mutateAll((c) => translateComponentPatch(c, d[0], d[1]), "Nudged");
    }
  }

  private duplicate() {
    const selected = this.selectedAll();
    if (!selected.length) return;
    const newActions = new Map<string, string>();
    for (const c of selected) if (c.interactionId) newActions.set(c.interactionId, uid("action"));
    const copies = selected.map((component) =>
      clampComponent(
        {
          ...structuredClone(component),
          anchorId: undefined,
          anchorAliases: undefined,
          interactionId: component.interactionId && newActions.get(component.interactionId),
          id: uid(component.type),
          ...translateComponentPatch(component, 24, 24),
          name: `${component.name} copy`,
        },
        this.clampOpts(),
      ),
    );
    this.current().components.push(...copies);
    this.selectedIds = copies.map((copy) => copy.id);
    this.commit(copies.length > 1 ? `Duplicated ${copies.length} layers` : "Duplicated");
  }

  private selectAll() {
    this.selectedIds = this.current()
      .components.filter((c) => !c.hidden)
      .map((component) => component.id);
    this.status = `${this.selectedIds.length} layers selected`;
    this.renderOverlay();
    this.renderLayers();
    this.renderProps();
    this.renderStatus();
  }

  /** Apply a patch to every selected layer, as one history step. */
  private mutateAll(patch: (component: SlideComponent) => Partial<SlideComponent>, label?: string) {
    const slide = this.current();
    let changed = false;
    slide.components = slide.components.map((component) => {
      if (!this.isSelected(component.id)) return component;
      changed = true;
      return clampComponent(applyPatchWithHtmlReconciliation(component, patch(component)), this.clampOpts());
    });
    if (changed) this.commit(label);
  }

  undo() {
    this.finishTextEdit();
    const previous = this.history.pop();
    if (!previous) return;
    this.future.push(this.committed);
    this.restore(previous);
    this.status = "Undo";
    this.onChange?.(this.committed);
    this.render();
  }

  redo() {
    const next = this.future.pop();
    if (!next) return;
    this.history.push(this.committed);
    this.restore(next);
    this.status = "Redo";
    this.onChange?.(this.committed);
    this.render();
  }

  /**
   * Swap in a history state (undo/redo). Slides may have been added, removed
   * or reordered in between, so the view follows by slide id: a slide that
   * comes back (undo of a delete) is shown, otherwise the slide on screen
   * stays on screen wherever it now sits.
   */
  private restore(target: Deck) {
    const before = new Set(this.deck.slides.map((slide) => slide.id));
    const shownId = this.current().id;
    // History is content only: undoing an edit must not switch back to an old canvas ID.
    const { id, revision } = this.deck;
    this.committed = { ...target, id, revision };
    this.deck = snapshot(this.committed);
    const slides = this.deck.slides;
    const returned = slides.findIndex((slide) => !before.has(slide.id));
    const same = slides.findIndex((slide) => slide.id === shownId);
    this.slideIndex = returned >= 0 ? returned : same >= 0 ? same : Math.min(this.slideIndex, slides.length - 1);
    const ids = new Set(this.current().components.map((component) => component.id));
    this.selectedIds = this.selectedIds.filter((id) => ids.has(id));
  }

  /** Compute the user's currently visible vertical range in slide/page coordinates. */
  getVisibleViewportInSlideCoords(): CanvasViewport {
    const viewport = this.el("viewport");
    const vh = viewport.clientHeight || 600;
    const scrollTop = viewport.scrollTop || 0;
    const zoom = Math.max(0.05, this.zoom);
    const size = this.size();
    const rawStart = (scrollTop - this.panY) / zoom;
    const rawEnd = (scrollTop + vh - this.panY) / zoom;
    const yStart = Math.max(0, Math.round(rawStart));
    const maxH = Math.max(size.height, Math.round(rawEnd));
    const yEnd = Math.max(yStart + 1, Math.min(maxH, Math.round(rawEnd)));
    return { yStart, yEnd, scrollY: yStart };
  }

  /** Compute the center of the user's currently visible viewport in slide/page coordinates. */
  getViewportCenterInSlideCoords(): { x: number; y: number } {
    const viewport = this.el("viewport");
    const vw = viewport.clientWidth || 960;
    const vh = viewport.clientHeight || 600;
    const size = this.size();
    const zoom = Math.max(0.05, this.zoom);
    const rawX = (vw / 2 - this.panX) / zoom;
    const rawY = (vh / 2 - this.panY) / zoom;
    let cx = Math.round(Math.max(80, Math.min(size.width - 80, rawX)));
    let cy =
      this.deck.mode === "slide"
        ? Math.round(Math.max(60, Math.min(size.height - 60, rawY)))
        : Math.round(Math.max(60, rawY));
    const components = this.current().components;
    for (let attempt = 0; attempt < 6; attempt++) {
      const collision = components.some(
        (c) => Math.hypot(c.x + c.width / 2 - cx, c.y + c.height / 2 - cy) < 20,
      );
      if (!collision) break;
      cx += 24;
      cy += 24;
    }
    return { x: cx, y: cy };
  }

  /** Insert an item or preset right into the center of the user's current viewport. */
  quickInsert(kind: InsertKind, atPoint?: { x: number; y: number }) {
    const { x: cx, y: cy } = atPoint ?? this.getViewportCenterInSlideCoords();
    if (kind !== "sticky" && kind !== "table") {
      this.placeComponent(kind, cx, cy, true);
      return;
    }
    if (kind === "sticky") {
      const note = defaultComponent("text", 0, 0);
      note.name = "Callout note";
      note.text = "Key takeaway or note";
      note.width = 320;
      note.height = 140;
      note.x = snap(cx - note.width / 2, true);
      note.y = snap(cy - note.height / 2, true);
      note.background = "#fef3c7";
      note.color = "#92400e";
      note.borderColor = "#f59e0b";
      note.borderWidth = 2;
      note.borderStyle = "solid";
      note.border = "2px solid #f59e0b";
      note.borderRadius = 14;
      note.padding = 18;
      note.fontSize = 24;
      note.fontWeight = 600;
      this.current().components.push(clampComponent(note, this.clampOpts()));
      this.selectedId = note.id;
      this.setPropsOpen(true);
      this.commit("Added callout note");
      this.startTextEdit({ selectAll: true });
      return;
    }
    if (kind === "table") {
      const gid = uid("grp-table");
      const cols = 3;
      const rows = 3;
      const cellW = 180;
      const cellH = 54;
      const totalW = cols * cellW;
      const totalH = rows * cellH;
      const startX = snap(cx - totalW / 2, true);
      const startY = snap(cy - totalH / 2, true);
      const created: SlideComponent[] = [];
      const headers = ["Column A", "Column B", "Column C"];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const isHeader = r === 0;
          const cell = defaultComponent("text", startX + c * cellW, startY + r * cellH);
          cell.groupId = gid;
          cell.name = isHeader ? `Header ${c + 1}` : `Cell ${r},${c + 1}`;
          cell.text = isHeader ? headers[c]! : r === 1 && c === 0 ? "Item 1" : r === 2 && c === 0 ? "Item 2" : "—";
          cell.width = cellW;
          cell.height = cellH;
          cell.fontSize = 18;
          cell.fontWeight = isHeader ? 700 : 500;
          cell.color = isHeader ? "#0f172a" : "#334155";
          cell.background = isHeader ? "#f1f5f9" : "#ffffff";
          cell.borderColor = "#cbd5e1";
          cell.borderWidth = 1;
          cell.borderStyle = "solid";
          cell.border = "1px solid #cbd5e1";
          cell.borderRadius = 0;
          cell.padding = 14;
          created.push(clampComponent(cell, this.clampOpts()));
        }
      }
      this.current().components.push(...created);
      this.selectedIds = created.map((item) => item.id);
      this.setPropsOpen(true);
      this.commit("Added table");
      return;
    }
  }

  /** Scale font size up or down on selected text items, or all text on the current page when none are selected. */
  scaleTextSize(direction: -1 | 1) {
    const selectedText = this.selectedAll().filter((c) => isTextual(c));
    const targets =
      selectedText.length > 0
        ? selectedText
        : this.current().components.filter((c) => isTextual(c));
    if (!targets.length) {
      this.status = "No text on this page to resize";
      this.renderStatus();
      return;
    }
    const targetIds = new Set(targets.map((c) => c.id));
    const factor = direction > 0 ? 1.15 : 1 / 1.15;
    const slide = this.current();
    slide.components = slide.components.map((c) => {
      if (!targetIds.has(c.id)) return c;
      const oldSize = c.fontSize ?? (c.type === "arrow" ? 16 : 32);
      const rawNext = Math.round(oldSize * factor);
      const step = direction > 0 ? Math.max(2, rawNext - oldSize) : Math.min(-2, rawNext - oldSize);
      const nextSize = Math.max(10, Math.min(200, oldSize + step));
      if (c.type === "arrow") {
        return applyPatchWithHtmlReconciliation(c, { fontSize: nextSize });
      }
      const ratio = nextSize / Math.max(10, oldSize);
      const nextHeight =
        direction > 0 ? Math.max(c.height, Math.round(c.height * Math.min(1.18, ratio))) : c.height;
      return clampComponent(
        applyPatchWithHtmlReconciliation(c, { fontSize: nextSize, height: nextHeight }),
        this.clampOpts(),
      );
    });
    this.commit(direction > 0 ? "Larger text" : "Smaller text");
  }

  /** Import an HTML document, PowerPoint (.pptx), or image file from disk. */
  private async importUserFile(file: File) {
    if (file.type.startsWith("image/")) {
      const { x, y } = this.getViewportCenterInSlideCoords();
      const created = this.placeComponent("image", x, y, false);
      this.pendingImageId = created.id;
      await this.assignImage(file);
      return;
    }
    try {
      this.status = "Importing file…";
      this.renderStatus();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isPdfMagic =
        bytes.length >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d;
      if (isPdfMagic || /\.pdf$/i.test(file.name) || file.type === "application/pdf") {
        throw new Error("PDF files cannot be imported into the canvas. Import an .html or .pptx file; export to PDF from Export > Download PDF.");
      }
      if (isPptx(bytes, file.name, file.type)) {
        const imported = await pptxToDeck(bytes, file.name.replace(/\.pptx$/i, "") || "Imported presentation");
        imported.id = this.deck.id;
        imported.mode = "slide";
        this.setDeck(imported, "Imported PowerPoint");
        this.onChange?.(this.committed);
        this.fit();
        return;
      }
      const htmlText = new TextDecoder().decode(bytes);
      const saved = htmlText.includes('id="deck-data"') ? htmlToDeck(htmlText) : undefined;
      const flattened = saved && !needsFlatten(saved) ? saved : await flattenHtmlDocument(htmlText);
      flattened.id = this.deck.id;
      flattened.title = file.name.replace(/\.(html?|htm)$/i, "") || flattened.title;
      this.setDeck(flattened, "Imported file");
      this.onChange?.(this.committed);
      this.fit();
    } catch (error) {
      this.status = error instanceof Error ? error.message : "Could not import file";
      this.renderStatus();
    }
  }

  setPropsOpen(open: boolean, options?: { pinned?: boolean }) {
    if (this.propsEnterTimer !== null) {
      window.clearTimeout(this.propsEnterTimer);
      this.propsEnterTimer = null;
    }
    if (this.propsLeaveTimer !== null) {
      window.clearTimeout(this.propsLeaveTimer);
      this.propsLeaveTimer = null;
    }
    if (!open) {
      this.propsOpen = false;
      this.propsPinned = false;
      this.propsTempExpanded = false;
      this.propsHovered = false;
      this.propsInteracting = false;
      this.colorPickerOpen = false;
    } else {
      this.propsOpen = true;
      if (options?.pinned !== undefined) {
        this.propsPinned = options.pinned;
      }
      if (this.root.dataset.props === "hidden") {
        this.root.dataset.props = "compact";
      }
    }
    this.syncPanelsState();
  }

  private analyzeTableGroup(groupId: string): {
    cells: SlideComponent[];
    bgContainers: SlideComponent[];
    nestedDecorations: SlideComponent[];
    rows: SlideComponent[][];
    cols: SlideComponent[][];
  } | null {
    const members = this.current().components.filter((c) => c.groupId === groupId);
    return analyzeTableMembers(members);
  }

  isTableGroup(groupId: string): boolean {
    const info = this.analyzeTableGroup(groupId);
    if (!info) return false;
    if (groupId.startsWith("grp-table")) {
      return info.rows.length >= 1 && info.cols.length >= 1;
    }
    return (
      info.cells.length >= 4 &&
      info.rows.length >= 2 &&
      info.cols.length >= 2 &&
      info.cells.every((c) => isTextual(c)) &&
      info.rows[0]!.length === info.rows[1]!.length
    );
  }

  getActiveTableGroupId(): string | null {
    const primaryGid = this.selected()?.groupId;
    if (primaryGid && this.isTableGroup(primaryGid)) return primaryGid;
    const anyGid = this.selectedAll().find((c) => c.groupId && this.isTableGroup(c.groupId))?.groupId;
    return anyGid ?? null;
  }

  addTableRow(groupId?: string) {
    const gid = groupId ?? this.getActiveTableGroupId();
    if (!gid) return;
    const info = this.analyzeTableGroup(gid);
    if (!info || !info.rows.length) return;

    const lastRow = info.rows[info.rows.length - 1]!;
    const templateRow = selectTemplateTableRow(info.rows);
    const rowTop = Math.min(...lastRow.map((c) => c.y));
    const rowBottom = Math.max(...lastRow.map((c) => c.y + c.height));
    const rowH = Math.max(36, Math.round(Math.max(...templateRow.map((c) => c.height))));
    let gapY = 0;
    if (info.rows.length >= 2) {
      const prevRow = info.rows[info.rows.length - 2]!;
      const prevBottom = Math.max(...prevRow.map((c) => c.y + c.height));
      gapY = Math.max(0, Math.round(rowTop - prevBottom));
    }
    const nextY = Math.round(rowBottom + gapY);
    const deltaH = rowH + gapY;
    const rowNumber = info.rows.length;
    const wasOnlyHeader = templateRow === info.rows[0] && (info.rows.length === 1 || (templateRow[0]?.fontWeight ?? 400) >= 600);

    const created: SlideComponent[] = templateRow.map((template, cIdx) => {
      const cell: SlideComponent = {
        ...structuredClone(template),
        id: uid(template.type),
        groupId: gid,
        y: nextY,
        height: template.height,
        name: `Cell ${rowNumber},${cIdx + 1}`,
        text: cIdx === 0 ? `Item ${rowNumber}` : "—",
        html: undefined,
      };
      if (wasOnlyHeader) {
        cell.fontWeight = 500;
        if (cell.background === "#f1f5f9") cell.background = "#ffffff";
        if (cell.color === "#0f172a") cell.color = "#334155";
      }
      return clampComponent(cell, this.clampOpts());
    });

    for (const bg of info.bgContainers) {
      if (bg.y + bg.height >= rowBottom - 8) {
        bg.height += deltaH;
      }
    }

    const slide = this.current();
    if (this.deck.mode !== "slide" && nextY + rowH + 40 > (slide.height ?? SLIDE_HEIGHT)) {
      slide.height = Math.max(slide.height ?? SLIDE_HEIGHT, nextY + rowH + 48);
    }

    slide.components.push(...created);
    const allMembers = slide.components.filter((c) => c.groupId === gid).map((c) => c.id);
    this.selectedIds = allMembers;
    this.setPropsOpen(true);
    this.commit("Added table row");
  }

  removeTableRow(groupId?: string) {
    const gid = groupId ?? this.getActiveTableGroupId();
    if (!gid) return;
    const info = this.analyzeTableGroup(gid);
    if (!info || info.rows.length <= 1) return;

    const lastRow = info.rows[info.rows.length - 1]!;
    const prevRow = info.rows[info.rows.length - 2]!;
    const lastBottom = Math.max(...lastRow.map((c) => c.y + c.height));
    const prevBottom = Math.max(...prevRow.map((c) => c.y + c.height));
    const shrinkH = Math.max(0, Math.round(lastBottom - prevBottom));
    const removeIds = new Set(lastRow.map((c) => c.id));

    for (const bg of info.bgContainers) {
      if (shrinkH > 0 && bg.height > shrinkH + 24) {
        bg.height -= shrinkH;
      }
    }

    const slide = this.current();
    slide.components = slide.components.filter((c) => !removeIds.has(c.id));
    this.selectedIds = slide.components.filter((c) => c.groupId === gid).map((c) => c.id);
    this.commit("Removed table row");
  }

  addTableColumn(groupId?: string) {
    const gid = groupId ?? this.getActiveTableGroupId();
    if (!gid) return;
    const info = this.analyzeTableGroup(gid);
    if (!info || !info.cols.length) return;

    const size = this.size();
    const lastCol = info.cols[info.cols.length - 1]!;
    const colLeft = Math.min(...lastCol.map((c) => c.x));
    let colRight = Math.max(...lastCol.map((c) => c.x + c.width));
    let colW = Math.max(80, Math.round(colRight - colLeft));
    let gapX = 0;
    if (info.cols.length >= 2) {
      const prevCol = info.cols[info.cols.length - 2]!;
      const prevRight = Math.max(...prevCol.map((c) => c.x + c.width));
      gapX = Math.max(0, Math.round(colLeft - prevRight));
    }

    const tableLeft = Math.min(...info.cells.map((c) => c.x));
    const maxRight = size.width - 24;
    if (colRight + gapX + colW > maxRight) {
      const currentSpan = Math.max(120, colRight - tableLeft);
      const targetSpan = Math.max(currentSpan, maxRight - tableLeft);
      const scale = targetSpan / (currentSpan + gapX + colW);
      for (const cell of info.cells) {
        cell.x = Math.round(tableLeft + (cell.x - tableLeft) * scale);
        cell.width = Math.max(60, Math.round(cell.width * scale));
      }
      colRight = Math.max(...lastCol.map((c) => c.x + c.width));
      colW = Math.max(60, Math.round(colW * scale));
      gapX = Math.round(gapX * scale);
    } else {
      for (const bg of info.bgContainers) {
        if (bg.x + bg.width >= colRight - 8) {
          bg.width += colW + gapX;
        }
      }
    }

    const nextX = Math.round(colRight + gapX);
    const nextColIndex = info.cols.length + 1;
    const colLetter = String.fromCharCode(65 + ((nextColIndex - 1) % 26));

    const created: SlideComponent[] = info.rows.map((row, rIdx) => {
      const template = row[row.length - 1]!;
      const isHeader = rIdx === 0 && (info.rows.length > 1 || (template.fontWeight ?? 400) >= 600);
      const cell: SlideComponent = {
        ...structuredClone(template),
        id: uid(template.type),
        groupId: gid,
        x: nextX,
        y: template.y,
        width: colW,
        height: template.height,
        name: isHeader ? `Header ${nextColIndex}` : `Cell ${rIdx},${nextColIndex}`,
        text: isHeader ? `Column ${colLetter}` : "—",
        html: undefined,
      };
      return clampComponent(cell, this.clampOpts());
    });

    const slide = this.current();
    slide.components.push(...created);
    this.selectedIds = slide.components.filter((c) => c.groupId === gid).map((c) => c.id);
    this.setPropsOpen(true);
    this.commit("Added table column");
  }

  removeTableColumn(groupId?: string) {
    const gid = groupId ?? this.getActiveTableGroupId();
    if (!gid) return;
    const info = this.analyzeTableGroup(gid);
    if (!info || info.cols.length <= 1) return;

    const lastCol = info.cols[info.cols.length - 1]!;
    const prevCol = info.cols[info.cols.length - 2]!;
    const lastRight = Math.max(...lastCol.map((c) => c.x + c.width));
    const prevRight = Math.max(...prevCol.map((c) => c.x + c.width));
    const shrinkW = Math.max(0, Math.round(lastRight - prevRight));

    const removeIds = new Set<string>();
    for (const row of info.rows) {
      if (row.length > 1) {
        removeIds.add(row[row.length - 1]!.id);
      }
    }
    if (!removeIds.size) {
      for (const c of lastCol) removeIds.add(c.id);
    }

    for (const bg of info.bgContainers) {
      if (shrinkW > 0 && bg.width > shrinkW + 40) {
        bg.width -= shrinkW;
      }
    }

    const slide = this.current();
    slide.components = slide.components.filter((c) => !removeIds.has(c.id));
    this.selectedIds = slide.components.filter((c) => c.groupId === gid).map((c) => c.id);
    this.commit("Removed table column");
  }

  private isPropsExpanded(): boolean {
    return (
      this.propsOpen &&
      (this.propsPinned ||
        this.propsHovered ||
        this.propsTempExpanded ||
        this.propsInteracting ||
        this.colorPickerOpen)
    );
  }

  private syncPropsExpanded() {
    const expanded = this.isPropsExpanded();
    const props = this.root.querySelector<HTMLElement>("#props");
    const wasExpanded = props?.dataset.expanded === "true";
    this.root.dataset.propsExpanded = String(expanded);
    if (props) {
      props.dataset.expanded = String(expanded);
      if (wasExpanded && !expanded) {
        props.scrollTop = 0;
      }
    }
  }

  private refreshPropsInteracting() {
    const props = this.root.querySelector<HTMLElement>("#props");
    const active = document.activeElement;
    this.propsInteracting = Boolean(
      props && active && props.contains(active) && active.matches("input, textarea, select"),
    );
    this.syncPropsExpanded();
  }

  private updatePropsRailHeight() {
    const props = this.root.querySelector<HTMLElement>("#props");
    const rail = props?.querySelector<HTMLElement>(".props-rail-collapsed");
    if (!props || !rail) return;
    const h = rail.scrollHeight;
    if (h > 0) {
      props.style.setProperty("--props-rail-h", `${h + 2}px`);
    }
  }

  private bindPropsHover() {
    const props = this.el("props");

    const scheduleEnter = () => {
      if (this.drag || this.propsHovered) return;
      if (this.propsLeaveTimer !== null) {
        window.clearTimeout(this.propsLeaveTimer);
        this.propsLeaveTimer = null;
      }
      if (this.propsEnterTimer !== null) return;
      this.propsEnterTimer = window.setTimeout(() => {
        this.propsEnterTimer = null;
        if (!this.drag && this.propsOpen) {
          this.propsHovered = true;
          this.syncPropsExpanded();
        }
      }, 110);
    };

    props.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "touch") return;
      scheduleEnter();
    });

    props.addEventListener("pointermove", (event) => {
      if (event.pointerType === "touch") return;
      if (!this.propsHovered && !this.drag) {
        scheduleEnter();
      }
    });

    props.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "touch") return;
      if (this.propsEnterTimer !== null) {
        window.clearTimeout(this.propsEnterTimer);
        this.propsEnterTimer = null;
      }
      if (this.propsLeaveTimer !== null) {
        window.clearTimeout(this.propsLeaveTimer);
      }
      this.propsLeaveTimer = window.setTimeout(() => {
        this.propsLeaveTimer = null;
        this.propsHovered = false;
        this.propsTempExpanded = false;
        this.syncPropsExpanded();
      }, 160);
    });

    props.addEventListener("focusin", (event) => {
      const target = event.target as Element | null;
      if (target && target.matches("input, textarea, select")) {
        this.propsInteracting = true;
        this.syncPropsExpanded();
      }
    });

    props.addEventListener("focusout", (event) => {
      const next = event.relatedTarget as Element | null;
      this.propsInteracting = Boolean(
        next && props.contains(next) && next.matches("input, textarea, select"),
      );
      this.syncPropsExpanded();
    });

    props.addEventListener("click", (event) => {
      const target = event.target as Element | null;
      if (target instanceof HTMLInputElement && target.type === "color") {
        this.colorPickerOpen = true;
        this.syncPropsExpanded();
      }
    });

    const handleColorClose = (event: Event) => {
      const target = event.target as Element | null;
      if (target instanceof HTMLInputElement && target.type === "color") {
        this.colorPickerOpen = false;
        if (document.activeElement === target) {
          target.blur();
        }
        this.refreshPropsInteracting();
      }
    };
    props.addEventListener("change", handleColorClose);
    props.addEventListener("cancel", handleColorClose, true);

    window.addEventListener("pointerdown", (event) => {
      const target = event.target as Node | null;
      if (target && props.contains(target)) return;
      const toggleBtn = this.root.querySelector("#inspector-toggle-btn");
      if (toggleBtn && target && toggleBtn.contains(target)) return;
      let changed = false;
      if (this.propsEnterTimer !== null) {
        window.clearTimeout(this.propsEnterTimer);
        this.propsEnterTimer = null;
      }
      if (this.colorPickerOpen) {
        this.colorPickerOpen = false;
        changed = true;
      }
      if (this.propsTempExpanded) {
        this.propsTempExpanded = false;
        changed = true;
      }
      if (this.propsHovered && (!target || !props.contains(target))) {
        this.propsHovered = false;
        changed = true;
      }
      if (changed) this.syncPropsExpanded();
    });
  }

  private setPropsContent(railHtml: string, innerHtml: string) {
    const props = this.el("props");
    const prevScroll = props.scrollTop;
    props.innerHTML = `
      <div class="props-rail-collapsed" aria-label="Style shortcuts">${railHtml}</div>
      <div class="props-inner">${innerHtml}</div>
    `;
    if (this.isPropsExpanded()) {
      props.scrollTop = prevScroll;
    } else {
      props.scrollTop = 0;
    }
    const selected = this.selected();
    if (selected) this.actionControls(props, selected);
    this.bindRailShortcuts();
    this.updatePropsRailHeight();
  }

  private bindRailShortcuts() {
    const props = this.el("props");

    const expandNow = () => {
      if (this.propsEnterTimer !== null) {
        window.clearTimeout(this.propsEnterTimer);
        this.propsEnterTimer = null;
      }
      if (this.propsLeaveTimer !== null) {
        window.clearTimeout(this.propsLeaveTimer);
        this.propsLeaveTimer = null;
      }
      this.propsTempExpanded = true;
      this.syncPropsExpanded();
    };

    props.querySelectorAll<HTMLButtonElement>("[data-rail-expand]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        expandNow();
      });
    });

    props.querySelectorAll<HTMLButtonElement>("[data-rail-section]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const sec = btn.dataset.railSection;
        expandNow();
        if (!sec) return;
        this.openSections.add(sec);
        const details = props.querySelector<HTMLDetailsElement>(
          `details.prop-accordion[data-section="${sec}"]`,
        );
        if (details) {
          details.open = true;
          window.requestAnimationFrame(() => {
            details.scrollIntoView({ block: "nearest", behavior: "smooth" });
          });
        }
      });
    });

    props.querySelectorAll<HTMLButtonElement>("[data-rail-color]").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const sec = btn.dataset.railColorSection;
        const targetId = btn.dataset.railColor;
        expandNow();
        if (sec) {
          this.openSections.add(sec);
          const details = props.querySelector<HTMLDetailsElement>(
            `details.prop-accordion[data-section="${sec}"]`,
          );
          if (details) details.open = true;
        }
        if (targetId) {
          const targetEl = props.querySelector<HTMLElement>(`#${targetId}`);
          const container = targetEl?.closest<HTMLElement>(".quick-color-chip, .color-control") ?? targetEl;
          if (container) {
            window.requestAnimationFrame(() => {
              container.scrollIntoView({ block: "nearest", behavior: "smooth" });
            });
          }
        }
      });
    });

    props.querySelector<HTMLButtonElement>("#rail-del")?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.removeSelected();
    });
  }

  private syncPanelsState() {
    this.root.dataset.layersOpen = String(this.layersOpen);
    this.root.dataset.propsOpen = String(this.propsOpen);
    const layersBtn = this.root.querySelector<HTMLButtonElement>("#layers-toggle-btn");
    if (layersBtn) layersBtn.setAttribute("aria-pressed", String(this.layersOpen));
    const propsBtn = this.root.querySelector<HTMLButtonElement>("#inspector-toggle-btn");
    if (propsBtn) propsBtn.setAttribute("aria-pressed", String(this.propsOpen && this.propsPinned));
    this.syncPropsExpanded();
    if (this.propsOpen) {
      this.updatePropsRailHeight();
    }
    const showFilmstrip = this.deck.mode === "slide" || this.deck.slides.length > 1;
    const prevFilmstrip = this.root.dataset.filmstrip;
    this.root.dataset.filmstrip = String(showFilmstrip);
    this.root.dataset.canvasMode = this.deck.mode ?? "free";
    const preview = this.el("present-btn");
    preview.title = this.deck.mode === "slide" ? "Present" : "Preview";
    preview.setAttribute("aria-label", preview.title);
    preview.querySelector("span")!.textContent = preview.title;
    if (prevFilmstrip !== undefined && prevFilmstrip !== String(showFilmstrip)) {
      this.refit();
    }
  }

  render() {
    this.el<HTMLElement>("deck-title").textContent = this.deck.title;
    this.syncPanelsState();
    this.renderTools();
    this.applyTransform();
    this.renderSlide();
    this.renderOverlay();
    this.renderLayers();
    this.renderProps();
    this.renderThumbs();
    this.renderPlay();
    this.renderStatus();
  }

  private renderTools() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
      button.classList.toggle("active", button.dataset.tool === this.tool);
    });
  }

  private renderStatus() {
    const pagesSuffix =
      this.deck.slides.length > 1 ? ` · ${this.slideIndex + 1}/${this.deck.slides.length}` : "";
    this.el("status").textContent = `${this.status}${pagesSuffix}`;
    const fitBtn = this.root.querySelector<HTMLButtonElement>("#fit-btn");
    if (fitBtn) fitBtn.textContent = `${Math.round(this.zoom * 100)}%`;
    const undoBtn = this.root.querySelector<HTMLButtonElement>("#undo-btn");
    if (undoBtn) undoBtn.disabled = this.history.length === 0;
    const redoBtn = this.root.querySelector<HTMLButtonElement>("#redo-btn");
    if (redoBtn) redoBtn.disabled = this.future.length === 0;
    const modeBtn = this.root.querySelector<HTMLButtonElement>("#mode-btn");
    if (modeBtn) {
      const m = this.deck.mode ?? "free";
      modeBtn.dataset.mode = m;
      const labelNode = modeBtn.querySelector<HTMLElement>("#mode-btn-label");
      if (labelNode) labelNode.textContent = m === "slide" ? "Slide" : "Page";
      else modeBtn.textContent = m === "slide" ? "Slide" : "Page";
    }
  }

  private renderSlide() {
    // Rebuilt nodes drop the running animations; end the playback with them.
    this.stopAnimations();
    this.syncStageDimensions();
    const slide = this.current();
    const node = this.el("slide");
    node.style.background = slide.background;
    node.replaceChildren(...slide.components.filter((c) => !c.hidden).map((component) => componentNode(component)));
  }

  private renderOverlay() {
    if (this.onSelectionChange) {
      const selection = JSON.stringify([this.slideIndex, this.selectedIds]);
      if (this.lastSelection !== selection) this.onSelectionChange();
      this.lastSelection = selection;
    }
    const overlay = this.el("overlay");
    const marquee = overlay.querySelector(".marquee");
    overlay.replaceChildren(...(marquee ? [marquee] : []));
    if (this.editing) return;
    if (this.hoveredId && !this.isSelected(this.hoveredId)) {
      const hovered = this.current().components.find((c) => c.id === this.hoveredId);
      if (hovered) {
        const hoverBox = document.createElement("div");
        hoverBox.className = "hover-box";
        hoverBox.style.left = `${hovered.x}px`;
        hoverBox.style.top = `${hovered.y}px`;
        hoverBox.style.width = `${hovered.width}px`;
        hoverBox.style.height = `${hovered.height}px`;
        const label = document.createElement("div");
        label.className = "hover-label";
        label.textContent = hovered.name || TYPE_LABELS[hovered.type] || "Item";
        hoverBox.append(label);
        this.actionBadge(hoverBox, hovered);
        overlay.append(hoverBox);
      }
    }
    const selected = this.selectedAll();
    if (!selected.length) return;
    const single = selected.length === 1;
    for (const component of selected) {
      const box = document.createElement("div");
      box.className = single || component.id === this.selectedId ? "sel" : "sel multi";
      box.style.left = `${component.x}px`;
      box.style.top = `${component.y}px`;
      box.style.width = `${component.width}px`;
      box.style.height = `${component.height}px`;
      if (component.id === this.selectedId) this.actionBadge(box, component);
      if (single && component.type === "arrow") {
        box.style.borderStyle = "dashed";
        box.style.borderColor = "rgba(68, 105, 252, 0.38)";
        overlay.append(box);
        const geom = arrowGeometry(component);
        const handles: Array<{ kind: ArrowHandle; x: number; y: number; title: string }> = [
          { kind: "start", x: geom.x1, y: geom.y1, title: "Drag arrow start" },
          { kind: "bend", x: geom.midX, y: geom.midY, title: "Drag to curve arrow" },
          { kind: "end", x: geom.x2, y: geom.y2, title: "Drag arrow tip" },
        ];
        for (const h of handles) {
          const node = document.createElement("div");
          node.className = `arrow-handle ${h.kind}`;
          node.dataset.arrowHandle = h.kind;
          node.title = h.title;
          node.style.left = `${h.x}px`;
          node.style.top = `${h.y}px`;
          overlay.append(node);
        }
        continue;
      }
      if (single) {
        for (const handle of HANDLES) {
          const node = document.createElement("div");
          node.className = `handle ${handle}`;
          node.dataset.handle = handle;
          box.append(node);
        }
      }
      overlay.append(box);
    }
    if (!single) {
      const bounds = groupBounds(selected);
      const group = document.createElement("div");
      group.className = "sel group";
      group.style.left = `${bounds.x}px`;
      group.style.top = `${bounds.y}px`;
      group.style.width = `${bounds.width}px`;
      group.style.height = `${bounds.height}px`;
      overlay.append(group);
    }
    const tableGid = this.getActiveTableGroupId();
    if (tableGid) {
      const info = this.analyzeTableGroup(tableGid);
      if (info) {
        const tableMembers = this.current().components.filter((c) => c.groupId === tableGid);
        const bounds = groupBounds(tableMembers.length ? tableMembers : selected);
        const rowCount = info.rows.length;
        const colCount = info.cols.length;
        const bar = document.createElement("div");
        bar.className = "table-floating-bar";
        const barY = bounds.y >= 46 ? bounds.y - 42 : bounds.y + bounds.height + 10;
        bar.style.left = `${Math.round(bounds.x + bounds.width / 2)}px`;
        bar.style.top = `${Math.round(barY)}px`;
        bar.innerHTML = `
          <span class="table-float-label">Table ${rowCount}×${colCount}</span>
          <button type="button" class="table-float-btn" data-table-act="add-row" title="Add row at bottom">+ Row</button>
          <button type="button" class="table-float-btn" data-table-act="remove-row" title="Remove bottom row" ${rowCount <= 1 ? "disabled" : ""}>− Row</button>
          <span class="table-float-sep" aria-hidden="true"></span>
          <button type="button" class="table-float-btn" data-table-act="add-col" title="Add column on right">+ Column</button>
          <button type="button" class="table-float-btn" data-table-act="remove-col" title="Remove rightmost column" ${colCount <= 1 ? "disabled" : ""}>− Column</button>
        `;
        bar.addEventListener("pointerdown", (e) => e.stopPropagation());
        bar.querySelector("[data-table-act=\"add-row\"]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          this.addTableRow(tableGid);
        });
        bar.querySelector("[data-table-act=\"remove-row\"]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          this.removeTableRow(tableGid);
        });
        bar.querySelector("[data-table-act=\"add-col\"]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          this.addTableColumn(tableGid);
        });
        bar.querySelector("[data-table-act=\"remove-col\"]")?.addEventListener("click", (e) => {
          e.stopPropagation();
          this.removeTableColumn(tableGid);
        });
        overlay.append(bar);
      }
    }
  }

  private renderLayers() {
    const layers = this.el("layers");
    layers.replaceChildren();
    for (const component of [...this.current().components].reverse()) {
      if (component.hidden) continue;
      const row = document.createElement("div");
      row.className = "layer";
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.dataset.id = component.id;
      row.dataset.active = String(this.isSelected(component.id));
      row.dataset.hovered = String(this.hoveredId === component.id);
      const anim = component.animation;
      const badge = anim
        ? `<i class="anim-badge" title="${escape(describeAnimation(anim))}">${anim.step ? `▶${anim.step}` : "▶"}</i>`
        : "";
      const friendlyType = TYPE_LABELS[component.type] ?? "Item";
      const iconSvg = TYPE_ICONS[component.type] ?? TYPE_ICONS.container;
      const displayName = component.name || friendlyType;

      row.innerHTML = `
        <span class="layer-icon" title="${escape(friendlyType)}">${iconSvg}</span>
        <span class="layer-label">${escape(displayName)}</span>
        ${badge}
        <span class="layer-row-actions">
          <button class="layer-act" type="button" data-layer-act="up" title="Bring forward" aria-label="Bring forward">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6" /></svg>
          </button>
          <button class="layer-act" type="button" data-layer-act="down" title="Send backward" aria-label="Send backward">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
          </button>
          <button class="layer-act danger" type="button" data-layer-act="del" title="Delete" aria-label="Delete">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M9 7V5h6v2M8 7l1 12h6l1-12" /></svg>
          </button>
        </span>
      `;

      row.addEventListener("pointerenter", () => this.setHovered(component.id));
      row.addEventListener("pointerleave", () => {
        if (this.hoveredId === component.id) this.setHovered(null);
      });

      row.querySelectorAll<HTMLButtonElement>("[data-layer-act]").forEach((actBtn) => {
        actBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          this.selectedId = component.id;
          const act = actBtn.dataset.layerAct;
          if (act === "up") this.nudgeLayer(1);
          else if (act === "down") this.nudgeLayer(-1);
          else if (act === "del") this.removeSelected();
        });
      });

      const selectLayer = (additive: boolean) => {
        if (additive) {
          this.selectedIds = this.isSelected(component.id)
            ? this.selectedIds.filter((id) => id !== component.id)
            : [...this.selectedIds, component.id];
        } else {
          this.selectedId = component.id;
        }
        this.setPropsOpen(this.selectedIds.length > 0);
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
      };

      row.addEventListener("click", (event) => {
        selectLayer(event.shiftKey || event.metaKey || event.ctrlKey);
      });
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectLayer(event.shiftKey || event.metaKey || event.ctrlKey);
        }
      });

      layers.append(row);
    }
  }

  /** Scaled-down copy of a slide's layers. Reused while the slide's layer
   *  refs are unchanged; the current slide is always rebuilt because inline
   *  text edits mutate its layers in place. */
  private thumbSlide(slide: Slide, isCurrent: boolean): HTMLElement {
    const cached = this.thumbCache.get(slide);
    if (
      cached &&
      !isCurrent &&
      cached.background === slide.background &&
      cached.components.length === slide.components.length &&
      cached.components.every((component, i) => component === slide.components[i])
    ) {
      return cached.node;
    }
    const size = slideSize(this.deck, slide);
    const node = document.createElement("div");
    node.className = "thumb-slide";
    node.style.background = slide.background;
    node.style.width = `${size.width}px`;
    node.style.height = `${size.height}px`;
    node.style.transform = `scale(${Math.min(136 / size.width, 76.5 / size.height)})`;
    for (const component of slide.components) {
      const el = componentNode(component);
      // Editor lookups go by `.el[data-id]`; the copy must never match.
      delete el.dataset.id;
      node.append(el);
    }
    this.thumbCache.set(slide, { background: slide.background, components: [...slide.components], node });
    return node;
  }

  private renderThumbs() {
    const thumbs = this.el("thumbs");
    // Rebuilding drops focus; give it back so filmstrip shortcuts keep working.
    const hadFocus = thumbs.contains(document.activeElement);
    const total = this.deck.slides.length;
    thumbs.replaceChildren();
    this.deck.slides.forEach((slide, index) => {
      const thumb = document.createElement("div");
      thumb.className = "thumb";
      thumb.dataset.index = String(index);
      thumb.dataset.active = String(index === this.slideIndex);
      thumb.style.background = slide.background;

      const select = document.createElement("button");
      select.type = "button";
      select.className = "thumb-select";
      select.title = total > 1 ? "Drag to reorder" : "";
      select.setAttribute("aria-label", `Slide ${index + 1} of ${total}: ${slide.name}`);
      select.setAttribute("aria-current", String(index === this.slideIndex));
      // One tab stop for the strip; arrows move between slides.
      select.tabIndex = index === this.slideIndex ? 0 : -1;
      thumb.append(this.thumbSlide(slide, index === this.slideIndex));
      const label = document.createElement("span");
      label.textContent = `${index + 1}. ${slide.name}`;
      select.append(label);
      thumb.append(select);

      if (total > 1) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "thumb-delete";
        remove.title = "Delete slide";
        remove.setAttribute("aria-label", `Delete slide ${index + 1}`);
        remove.tabIndex = -1;
        remove.innerHTML =
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>';
        thumb.append(remove);
      }
      thumbs.append(thumb);
    });
    if (hadFocus) thumbs.querySelector<HTMLElement>('.thumb[data-active="true"] .thumb-select')?.focus();
  }

  /** Return all components on the current slide that sit visually inside `box` (excluding `box` itself). */
  private enclosedComponents(box: SlideComponent): SlideComponent[] {
    const pad = 6;
    return this.current().components.filter(
      (c) =>
        c.id !== box.id &&
        c.x >= box.x - pad &&
        c.y >= box.y - pad &&
        c.x + c.width <= box.x + box.width + pad &&
        c.y + c.height <= box.y + box.height + pad,
    );
  }

  /** Group selected items together (or if a single container card is selected, group it with its enclosed items). */
  private groupSelected() {
    let targets = this.selectedAll();
    if (targets.length === 1 && targets[0]!.type === "container") {
      const enclosed = this.enclosedComponents(targets[0]!);
      if (enclosed.length > 0) {
        targets = [targets[0]!, ...enclosed];
        this.selectedIds = targets.map((c) => c.id);
      }
    }
    if (targets.length < 2) return;
    const gid = uid("grp");
    const targetSet = new Set(targets.map((c) => c.id));
    this.current().components = this.current().components.map((c) =>
      targetSet.has(c.id) ? { ...c, groupId: gid } : c,
    );
    this.commit(`Grouped ${targets.length} items`);
  }

  /** Ungroup any group that the current selection belongs to. */
  private ungroupSelected() {
    const selected = this.selectedAll();
    const groupIds = new Set(selected.map((c) => c.groupId).filter((g): g is string => Boolean(g)));
    if (!groupIds.size) return;
    let count = 0;
    this.current().components = this.current().components.map((c) => {
      if (c.groupId && groupIds.has(c.groupId)) {
        count += 1;
        const copy = { ...c };
        delete copy.groupId;
        return copy;
      }
      return c;
    });
    if (count) this.commit("Ungrouped items");
  }

  private hideContextMenu() {
    const menu = this.root.querySelector<HTMLElement>("#context-menu");
    if (menu) {
      menu.hidden = true;
      menu.innerHTML = "";
    }
  }

  private onContextMenu(event: MouseEvent) {
    event.preventDefault();
    if (this.editing) this.finishTextEdit(true);

    const point = this.clientToSlide(event);
    const hit = this.hit(point.x, point.y);
    if (hit) {
      if (!this.isSelected(hit.id)) {
        if (hit.groupId) {
          const members = this.current()
            .components.filter((c) => c.groupId === hit.groupId && c.id !== hit.id)
            .map((c) => c.id);
          this.selectedIds = [...members, hit.id];
        } else {
          this.selectedId = hit.id;
        }
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
      }
    } else {
      this.selectedIds = [];
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
    }

    const menu = this.root.querySelector<HTMLElement>("#context-menu");
    const workspace = this.root.querySelector<HTMLElement>(".workspace");
    if (!menu || !workspace) return;

    type MenuEntry =
      | { divider: true }
      | { label: string; shortcut?: string; danger?: boolean; disabled?: boolean; action: () => void };

    const entries: MenuEntry[] = [];
    const selected = this.selectedAll();
    const primary = hit ?? this.selected();

    if (primary && selected.length > 0) {
      if (isTextual(primary)) {
        entries.push({
          label: primary.type === "arrow" ? (primary.text ? "Edit arrow label" : "Add arrow label") : "Edit text",
          shortcut: "Enter",
          action: () => {
            this.selectedId = primary.id;
            this.startTextEdit({ clientX: event.clientX, clientY: event.clientY });
          },
        });
      }
      entries.push({
        label: "Style…",
        action: () => {
          this.setPropsOpen(true, { pinned: true });
          this.renderProps();
        },
      });
      entries.push({
        label: "Duplicate",
        shortcut: "⌘D",
        action: () => this.duplicate(),
      });

      const tableGid = this.getActiveTableGroupId();
      if (tableGid) {
        const tableInfo = this.analyzeTableGroup(tableGid);
        entries.push(
          { divider: true },
          { label: "Add table row", action: () => this.addTableRow(tableGid) },
          {
            label: "Remove table row",
            disabled: (tableInfo?.rows.length ?? 1) <= 1,
            action: () => this.removeTableRow(tableGid),
          },
          { label: "Add table column", action: () => this.addTableColumn(tableGid) },
          {
            label: "Remove table column",
            disabled: (tableInfo?.cols.length ?? 1) <= 1,
            action: () => this.removeTableColumn(tableGid),
          },
        );
      }

      const hasGroup = selected.some((c) => Boolean(c.groupId));
      const canGroupCard =
        selected.length === 1 && selected[0]!.type === "container" && this.enclosedComponents(selected[0]!).length > 0;
      if (selected.length > 1 || canGroupCard || hasGroup) {
        entries.push({ divider: true });
        if (selected.length > 1 || canGroupCard) {
          entries.push({
            label: canGroupCard ? "Group card & contents" : `Group ${selected.length} items`,
            shortcut: "⌘G",
            action: () => this.groupSelected(),
          });
        }
        if (hasGroup) {
          entries.push({
            label: "Ungroup",
            shortcut: "⇧⌘G",
            action: () => this.ungroupSelected(),
          });
        }
      }

      entries.push(
        { divider: true },
        { label: "Bring to front", shortcut: "⌘]", action: () => this.moveLayerToEdge(true) },
        { label: "Bring forward", shortcut: "]", action: () => this.nudgeLayer(1) },
        { label: "Send backward", shortcut: "[", action: () => this.nudgeLayer(-1) },
        { label: "Send to back", shortcut: "⌘[", action: () => this.moveLayerToEdge(false) },
        { divider: true },
        { label: "Delete", shortcut: "⌫", danger: true, action: () => this.removeSelected() },
      );
    } else {
      entries.push(
        { label: "Add text", shortcut: "T", action: () => this.placeComponent("text", point.x, point.y) },
        { label: "Add arrow", shortcut: "A", action: () => this.placeComponent("arrow", point.x, point.y) },
        { label: "Add box", shortcut: "F", action: () => this.placeComponent("container", point.x, point.y) },
        { label: "Add picture", shortcut: "I", action: () => this.placeComponent("image", point.x, point.y) },
        { label: "Add callout note", action: () => this.quickInsert("sticky", point) },
        { label: "Add table", action: () => this.quickInsert("table", point) },
        { label: "Add button", action: () => this.quickInsert("button", point) },
        { divider: true },
        {
          label: "Fit to width",
          action: () => {
            this.userZoomed = true;
            this.fitToWidth();
          },
        },
        {
          label: "Fit whole page",
          action: () => {
            this.userZoomed = true;
            this.fitWholePage();
          },
        },
        { divider: true },
        {
          label: "Page settings…",
          action: () => {
            this.selectedIds = [];
            this.setPropsOpen(true, { pinned: true });
            this.renderProps();
          },
        },
      );
    }

    menu.innerHTML = "";
    for (const entry of entries) {
      if ("divider" in entry) {
        const div = document.createElement("div");
        div.className = "ctx-divider";
        div.setAttribute("role", "separator");
        menu.append(div);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `ctx-item${entry.danger ? " danger" : ""}`;
      btn.setAttribute("role", "menuitem");
      if (entry.disabled) btn.disabled = true;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = entry.label;
      btn.append(labelSpan);
      if (entry.shortcut) {
        const sc = document.createElement("span");
        sc.className = "ctx-shortcut";
        sc.textContent = entry.shortcut;
        btn.append(sc);
      }
      btn.addEventListener("click", () => {
        this.hideContextMenu();
        entry.action();
      });
      menu.append(btn);
    }

    menu.hidden = false;
    const wsRect = workspace.getBoundingClientRect();
    const menuWidth = menu.offsetWidth || 204;
    const menuHeight = menu.offsetHeight || 220;
    const left = Math.max(8, Math.min(event.clientX - wsRect.left, wsRect.width - menuWidth - 8));
    const top = Math.max(8, Math.min(event.clientY - wsRect.top, wsRect.height - menuHeight - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  /** Wire up a color picker, optional "None" toggle, optional eyedropper, and swatch buttons. */
  private bindColorControl(opts: {
    id: string;
    onPreview: (color: string) => void;
    onCommit: (color: string, label: string) => void;
    label: string;
  }) {
    const props = this.el("props");
    const input = props.querySelector<HTMLInputElement>(`#${opts.id}`);
    input?.addEventListener("input", () => opts.onPreview(input.value));
    input?.addEventListener("change", () => opts.onCommit(input.value, opts.label));
    props.querySelector<HTMLButtonElement>(`#${opts.id}-none`)?.addEventListener("click", () => {
      opts.onCommit("transparent", `Removed ${opts.label.toLowerCase()}`);
    });
    props.querySelector<HTMLButtonElement>(`#${opts.id}-pick`)?.addEventListener("click", async () => {
      const EyeDropperCtor = (window as unknown as { EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> } })
        .EyeDropper;
      if (!EyeDropperCtor) return;
      try {
        const result = await new EyeDropperCtor().open();
        if (result?.sRGBHex) opts.onCommit(result.sRGBHex, opts.label);
      } catch {
        // User canceled eyedropper
      }
    });
    props.querySelectorAll<HTMLButtonElement>(`[data-swatch-for="${opts.id}"]`).forEach((btn) => {
      btn.addEventListener("click", () => {
        const color = btn.dataset.color ?? "#ffffff";
        opts.onCommit(color, color === "transparent" ? `Removed ${opts.label.toLowerCase()}` : opts.label);
      });
    });
  }

  /** Render a collapsible accordion section that starts closed by default and remembers state. */
  private accordionHtml(id: string, title: string, iconSvg: string, bodyHtml: string): string {
    const suggestAction = id === "action" && this.selectedId === this.newButtonId;
    const openAttr = suggestAction || this.openSections.has(id) ? " open" : "";
    return `
      <details class="prop-accordion" data-section="${id}"${openAttr}>
        <summary>
          <span class="acc-title">${iconSvg}<span>${title}</span></span>
          <svg class="acc-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </summary>
        <div class="acc-body">${bodyHtml}</div>
      </details>
    `;
  }

  private bindAccordions() {
    this.el("props")
      .querySelectorAll<HTMLDetailsElement>("details.prop-accordion[data-section]")
      .forEach((details) => {
        details.addEventListener("toggle", () => {
          const sec = details.dataset.section;
          if (!sec || !details.isConnected) return;
          // Auto-opening a new button shouldn't expand unrelated layers' controls.
          if (sec === "action" && this.selectedId === this.newButtonId) {
            if (details.open) return;
            this.newButtonId = undefined;
          }
          if (details.open) this.openSections.add(sec);
          else this.openSections.delete(sec);
        });
      });
  }

  private actionBadge(box: HTMLElement, layer: SlideComponent) {
    const action = componentAction(layer);
    if (!action && !layer.controlMeta && !/<a\s/i.test(layer.html || "")) return;
    const panel = action?.kind === "toggle" || action?.kind === "tab";
    const badge = document.createElement(panel ? "button" : "span");
    badge.className = "action-badge";
    badge.textContent =
      action?.kind === "toggle"
        ? action.open
          ? "−"
          : "+"
        : action?.kind === "copy"
          ? "⧉"
          : action?.kind === "tab"
            ? "▤"
            : "↗";
    badge.title = panel ? "Show or hide content" : "Link & action";
    if (panel) {
      badge.addEventListener("pointerdown", (e) => e.stopPropagation());
      badge.addEventListener("click", (e) => {
        e.stopPropagation();
        this.switchPanel(layer);
      });
    }
    box.append(badge);
  }

  private switchPanel(layer: SlideComponent) {
    changePanel(this.current(), layer);
    this.thumbCache.delete(this.current());
    this.selectedId = layer.id;
    this.hoveredId = null;
    this.commit("Updated content");
  }

  private actionControls(props: HTMLElement, selected: SlideComponent) {
    const a = componentAction(selected);
    const options = (values: [string, string][], current?: string) =>
      values
        .map(
          ([v, label]) => `<option value="${escape(v)}"${current === v ? " selected" : ""}>${escape(label)}</option>`,
        )
        .join("");
    const anchors = this.current()
      .components.flatMap((c) => [c.anchorId, ...(c.anchorAliases || [])])
      .filter((id): id is string => !!id);
    const available = this.current().components.filter((c) => !this.isSelected(c.id));
    const actions: [string, string][] = [
      ["", "Nothing"],
      ["link", "Open a link"],
      ["scroll", "Jump to a section"],
      ["slide", "Go to a page"],
      ["copy", "Copy text"],
      ["toggle", "Show / hide content"],
    ];
    if (a?.kind === "tab") actions.push(["tab", "Switch tab"]);
    if (a?.kind === "button") actions.unshift(["button", "Choose an action"]);
    let input = "";
    if (a?.kind === "link")
      input = `
      <label>Link<input id="action-link" placeholder="https://…" value="${escape(a.href)}"></label>
      <label class="checkbox-row"><input id="action-new" type="checkbox" ${a.target === "_self" ? "" : "checked"}><span>Open in a new tab</span></label>`;
    if (a?.kind === "copy")
      input = `<label>Text to copy<textarea id="action-copy">${escape(a.text)}</textarea></label>`;
    if (a?.kind === "scroll")
      input = `<label>Section<select id="action-section">${options(
        anchors.map((id) => [id, id]),
        a.targetAnchor,
      )}</select></label>
      ${anchors.length ? "" : "<p class='hint'>Name a section first.</p>"}`;
    if (a?.kind === "slide")
      input = `<label>Page<select id="action-page">${options(
        this.deck.slides.map((s, i) => [String(i), `${i + 1}. ${s.name}`]),
        String(a.slideIndex),
      )}</select></label>`;
    if (a?.kind === "toggle")
      input = `${
        selected.flow
          ? ""
          : `<label>Content<select id="action-content">${options(
              available.map((c) => [c.id, c.name]),
              a.targetIds[0],
            )}</select></label>`
      }
      <button type="button" id="switch-panel">${a.open ? "Hide content" : "Show content"}</button>`;
    if (a?.kind === "tab") input = '<button type="button" id="switch-panel">Show this tab</button>';
    const body = `<div class="field action-fields">
      <label>Click action<select id="click-action">${options(actions, a?.kind)}</select></label>
      <div id="action-options">${input}</div>
      <label>Section name<input id="section-name" value="${escape(selected.anchorId || "")}"></label>
    </div>`;
    props
      .querySelector(".props-selected-card")
      ?.insertAdjacentHTML("afterend", this.accordionHtml("action", "Link &amp; action", SECTION_ICONS.sparkle, body));
    const field = (id: string) => props.querySelector<HTMLInputElement>("#" + id)!;
    const update = (action?: ComponentInteraction) => {
      const id = selected.interactionId ?? uid("action");
      const members = selected.interactionId
        ? this.current().components.filter((c) => c.interactionId === id)
        : this.selectedAll();
      for (const layer of members) {
        layer.interaction = action;
        layer.interactionId = action ? id : undefined;
        layer.href =
          action?.kind === "link" ? action.href : action?.kind === "scroll" ? "#" + action.targetAnchor : undefined;
        layer.linkTarget = action?.kind === "link" ? action.target : undefined;
        if (action?.kind !== "toggle") delete layer.flow;
      }
      if (selected.id !== this.newButtonId) this.openSections.add("action");
      (document.activeElement as HTMLElement)?.blur();
      this.commit("Updated click action");
    };
    field("click-action").onchange = (e) => {
      const kind = (e.target as HTMLSelectElement).value;
      if (kind === "link") {
        const box = field("action-options");
        box.innerHTML =
          '<label>Link<input id="action-link" placeholder="https://…"></label><label class="checkbox-row"><input type="checkbox" id="action-new" checked><span>Open in a new tab</span></label>';
        bindLink();
        field("action-link").focus();
      } else if (kind === "button") update({ kind });
      else if (kind === "copy") update({ kind, text: "" });
      else if (kind === "scroll") update({ kind, targetAnchor: anchors[0] ?? "" });
      else if (kind === "slide") update({ kind, slideIndex: 0 });
      else if (kind === "toggle") update({ kind, targetIds: available.slice(0, 1).map((c) => c.id), open: true });
      else update();
    };
    const bindLink = () => {
      const link = field("action-link");
      const save = () => {
        const href = safeHref(link.value);
        if (!href) {
          link.setCustomValidity("Enter a web address, email link or phone link.");
          link.reportValidity();
          return;
        }
        update({ kind: "link", href, target: field("action-new").checked ? "_blank" : "_self" });
      };
      link.oninput = () => link.setCustomValidity("");
      link.onchange = field("action-new").onchange = save;
    };
    if (field("action-link")) bindLink();
    field("action-copy")?.addEventListener("change", () => update({ kind: "copy", text: field("action-copy").value }));
    field("action-section")?.addEventListener("change", () =>
      update({ kind: "scroll", targetAnchor: field("action-section").value }),
    );
    field("action-page")?.addEventListener("change", () =>
      update({ kind: "slide", slideIndex: Number(field("action-page").value) }),
    );
    field("action-content")?.addEventListener("change", () =>
      update({ kind: "toggle", targetIds: [field("action-content").value], open: true }),
    );
    field("switch-panel")?.addEventListener("click", () => this.switchPanel(selected));
    field("section-name").oninput = () => field("section-name").setCustomValidity("");
    field("section-name").onchange = () => {
      const name = field("section-name").value.trim();
      if (name && name !== selected.anchorId && anchors.includes(name)) {
        field("section-name").setCustomValidity("Choose a different section name.");
        field("section-name").reportValidity();
        return;
      }
      if (name && selected.anchorId) {
        for (const c of this.current().components) {
          if (c.interaction?.kind === "scroll" && c.interaction.targetAnchor === selected.anchorId) {
            c.interaction = { kind: "scroll", targetAnchor: name };
            c.href = "#" + name;
          }
        }
      }
      selected.anchorId = name || undefined;
      this.commit("Updated section name");
    };
  }

  private renderProps() {
    const props = this.el("props");
    const selected = this.selected();
    if (props.contains(document.activeElement) && document.activeElement?.matches("input, textarea, select")) {
      // Keep the focused field alive; just refresh the other values in place.
      if (selected) {
        this.syncPropValues(selected);
      } else {
        const bgDot = props.querySelector<HTMLElement>('[data-rail-swatch="slide-bg"]');
        if (bgDot) bgDot.style.background = cssColorToHex(this.current().background);
      }
      return;
    }

    const swatches = collectDeckColors(this.deck);

    if (!selected) {
      const slide = this.current();
      const size = this.size();
      const mode: CanvasMode = this.deck.mode ?? "free";
      const animated = slide.components.filter((component) => component.animation).length;
      const first = this.slideIndex === 0;
      const last = this.slideIndex === this.deck.slides.length - 1;
      const only = this.deck.slides.length <= 1;
      const activePreset = PAGE_SIZE_PRESETS.find((p) => p.width === size.width && p.height === size.height)?.id ?? "";
      const pageHeading =
        this.deck.slides.length > 1
          ? `${mode === "slide" ? "Slide" : "Page"} ${this.slideIndex + 1} of ${this.deck.slides.length}`
          : mode === "slide"
            ? "Slide canvas"
            : "Page canvas";

      const pageBgHex = cssColorToHex(slide.background);
      const pageRailHtml = `
        <button class="rail-type-badge" type="button" data-rail-expand title="${escape(pageHeading)}" aria-label="${escape(pageHeading)}">${SECTION_ICONS.page}</button>
        <span class="rail-sep" aria-hidden="true"></span>
        <button class="rail-swatch-btn" type="button" data-rail-color="slide-bg" title="Background color" aria-label="Background color">
          <span class="rail-swatch-dot" data-rail-swatch="slide-bg" style="background:${pageBgHex}"></span>
        </button>
        <button class="rail-icon-btn" type="button" data-rail-section="page-layout" title="Page Layout & Size" aria-label="Page Layout & Size">${SECTION_ICONS.layout}</button>
        <button class="rail-icon-btn" type="button" data-rail-section="page-insert" title="Add to Page" aria-label="Add to Page">${SECTION_ICONS.add}</button>
      `;

      this.setPropsContent(
        pageRailHtml,
        `
        <div class="essentials-card props-selected-card">
          <div class="essentials-head">
            <div class="essentials-title">
              <span class="essentials-icon">${SECTION_ICONS.page}</span>
              <strong>${escape(pageHeading)}</strong>
            </div>
            <div class="quick-actions">
              <button class="quick-icon-btn" id="page-quick-fit" type="button" title="Fit to window" aria-label="Fit to window">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></svg>
              </button>
              <button class="quick-icon-btn" id="page-quick-add" type="button" title="Add new page" aria-label="Add new page">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
              </button>
              <button class="quick-icon-btn" id="props-close-btn" type="button" title="Close panel" aria-label="Close panel">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>
              </button>
            </div>
          </div>
          <div class="field">
            <label>Canvas view</label>
            <div class="preset-grid-2">
              <button type="button" data-view-mode="free" data-active="${mode === "free"}" title="Scales smoothly and never cuts off content">Page view</button>
              <button type="button" data-view-mode="slide" data-active="${mode === "slide"}" title="Frames content inside a slide border">Slide view</button>
            </div>
          </div>
          ${colorControlHtml({
            id: "slide-bg",
            label: "Background",
            value: slide.background,
            swatches,
            allowNone: false,
          })}
        </div>

        ${this.accordionHtml(
          "page-layout",
          "Page Layout & Size",
          SECTION_ICONS.layout,
          `
            <div class="field">
              <label>Page shape</label>
              <div class="preset-grid-2">
                ${PAGE_SIZE_PRESETS.map(
                  (preset) =>
                    `<button type="button" data-page-preset="${preset.id}" data-active="${activePreset === preset.id}">${preset.label}</button>`,
                ).join("")}
              </div>
            </div>
            <button class="btn wide" type="button" id="page-fit-content" title="Adjust page size to fit all items">Fit page to content</button>
            <div class="field"><label>Page name</label><input id="slide-name" value="${escape(slide.name)}" /></div>
            <div class="field"><label>Document title</label><input id="deck-name" value="${escape(this.deck.title)}" /></div>
            <div class="prop-row slide-actions">
              <button class="btn icon" id="slide-left" type="button" title="Move page earlier" aria-label="Move page earlier" ${first ? "disabled" : ""}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5M11 6l-6 6 6 6" /></svg>
              </button>
              <button class="btn icon" id="slide-right" type="button" title="Move page later" aria-label="Move page later" ${last ? "disabled" : ""}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
              </button>
              <button class="btn" id="slide-delete" type="button" ${only ? "disabled" : ""}>Delete page</button>
            </div>
            ${
              animated
                ? `<button class="btn wide" id="slide-anim-clear" type="button">Remove all animations (${animated})</button>`
                : ""
            }
          `,
        )}

        ${this.accordionHtml(
          "page-insert",
          "Add to Page",
          SECTION_ICONS.add,
          `
            <div class="preset-grid-2">
              <button type="button" data-quick-add="text">+ Text</button>
              <button type="button" data-quick-add="arrow">+ Arrow</button>
              <button type="button" data-quick-add="container">+ Box</button>
              <button type="button" data-quick-add="sticky">+ Callout</button>
              <button type="button" data-quick-add="table">+ Table</button>
              <button type="button" data-quick-add="image">+ Picture</button>
              <button type="button" data-quick-add="button">+ Button</button>
            </div>
            <button class="btn wide" type="button" id="page-add-slide">+ Add blank page</button>
          `,
        )}

        <p class="empty-props">Click any item on the page to edit it, or double-click text to type directly.</p>
      `,
      );

      this.bindAccordions();

      props.querySelector("#props-close-btn")?.addEventListener("click", () => {
        this.setPropsOpen(false);
      });
      props.querySelector("#page-quick-fit")?.addEventListener("click", () => {
        this.userZoomed = false;
        this.fit();
      });
      props.querySelector("#page-quick-add")?.addEventListener("click", () => this.addSlide());
      props.querySelector("#page-add-slide")?.addEventListener("click", () => this.addSlide());

      props.querySelectorAll<HTMLButtonElement>("[data-quick-add]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const kind = btn.dataset.quickAdd as InsertKind | undefined;
          if (kind) this.quickInsert(kind);
        });
      });

      props.querySelectorAll<HTMLButtonElement>("[data-view-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nextMode = (btn.dataset.viewMode as CanvasMode) || "free";
          if ((this.deck.mode ?? "free") === nextMode) return;
          this.deck.mode = nextMode;
          this.commit(nextMode === "slide" ? "Slide view" : "Page view");
          this.fit();
        });
      });

      props.querySelectorAll<HTMLButtonElement>("[data-page-preset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const preset = PAGE_SIZE_PRESETS.find((p) => p.id === btn.dataset.pagePreset);
          if (!preset) return;
          this.current().width = preset.width;
          this.current().height = preset.height;
          this.deck.width = preset.width;
          this.deck.height = preset.height;
          this.commit(`${preset.label} layout`);
          this.fit();
        });
      });

      props.querySelector("#page-fit-content")?.addEventListener("click", () => {
        const bounds = contentBounds(this.current(), size.width, size.height);
        const pad = 48;
        if (bounds.x < 0 || bounds.y < 0) {
          const shiftX = bounds.x < 0 ? -bounds.x + pad : 0;
          const shiftY = bounds.y < 0 ? -bounds.y + pad : 0;
          this.current().components = this.current().components.map((c) => ({
            ...c,
            x: c.x + shiftX,
            y: c.y + shiftY,
          }));
        }
        const updated = contentBounds(this.current(), SLIDE_WIDTH, SLIDE_HEIGHT);
        this.current().width = Math.max(640, Math.round(updated.width + pad));
        this.current().height = Math.max(480, Math.round(updated.height + pad));
        this.commit("Fitted page to content");
        this.fit();
      });

      const move = (id: string, by: number) =>
        props.querySelector(`#${id}`)?.addEventListener("click", () => {
          this.moveSlide(this.slideIndex, this.slideIndex + by);
          props.querySelector<HTMLElement>(`#${id}`)?.focus();
        });
      move("slide-left", -1);
      move("slide-right", 1);
      props.querySelector("#slide-delete")?.addEventListener("click", () => this.deleteSlide());
      this.bindField("slide-name", (value) => {
        this.current().name = value;
        this.commit("Renamed slide");
      });
      this.bindColorControl({
        id: "slide-bg",
        label: "Background",
        onPreview: (color) => {
          this.current().background = color;
          this.renderSlide();
        },
        onCommit: (color, label) => {
          this.current().background = color;
          this.commit(label);
        },
      });
      this.bindField("deck-name", (value) => {
        this.deck.title = value;
        this.commit("Renamed title");
      });
      props.querySelector("#slide-anim-clear")?.addEventListener("click", () =>
        this.clearAnimations(null, "Animations removed"),
      );
      return;
    }

    const activeTableGid = this.getActiveTableGroupId();
    const activeTableInfo = activeTableGid ? this.analyzeTableGroup(activeTableGid) : null;
    const tableCardMarkup = activeTableInfo
      ? `
        <div class="essentials-card table-props-card">
          <div class="essentials-head">
            <div class="essentials-title">
              <span class="essentials-icon">${SECTION_ICONS.table}</span>
              <strong>Table</strong>
              <span class="table-summary-badge">${activeTableInfo.rows.length} × ${activeTableInfo.cols.length}</span>
            </div>
          </div>
          <div class="preset-grid-2">
            <button type="button" id="table-add-row">+ Add row</button>
            <button type="button" id="table-remove-row" ${activeTableInfo.rows.length <= 1 ? "disabled" : ""}>− Remove row</button>
            <button type="button" id="table-add-col">+ Add column</button>
            <button type="button" id="table-remove-col" ${activeTableInfo.cols.length <= 1 ? "disabled" : ""}>− Remove column</button>
          </div>
          <p class="hint">Click a cell twice to type on the canvas, or edit the active cell below.</p>
        </div>
      `
      : "";

    const bindTableCardButtons = () => {
      if (!activeTableGid) return;
      props.querySelector("#table-add-row")?.addEventListener("click", () => this.addTableRow(activeTableGid));
      props.querySelector("#table-remove-row")?.addEventListener("click", () => this.removeTableRow(activeTableGid));
      props.querySelector("#table-add-col")?.addEventListener("click", () => this.addTableColumn(activeTableGid));
      props.querySelector("#table-remove-col")?.addEventListener("click", () => this.removeTableColumn(activeTableGid));
    };

    if (this.selectedIds.length > 1) {
      const group = this.selectedAll();
      const bounds = groupBounds(group);
      const anyTextual = group.some((c) => isTextual(c));
      const firstTextColor = group.find((c) => isTextual(c))?.color ?? "#111827";
      const firstBg = group[0]?.background ?? "transparent";
      const textHex = cssColorToHex(firstTextColor);
      const bgNone = isTransparent(firstBg);
      const bgHex = bgNone ? "#ffffff" : cssColorToHex(firstBg);
      const activeCell = activeTableInfo && isTextual(selected) ? selected : null;

      const multiBadgeIcon = activeTableInfo ? SECTION_ICONS.table : SECTION_ICONS.layers;
      const multiBadgeLabel = activeTableInfo ? "Table" : `${group.length} items`;
      const multiRailHtml = `
        <button class="rail-type-badge" type="button" data-rail-expand title="${escape(multiBadgeLabel)}" aria-label="${escape(multiBadgeLabel)}">${multiBadgeIcon}</button>
        <span class="rail-sep" aria-hidden="true"></span>
        ${
          anyTextual
            ? `<button class="rail-swatch-btn" type="button" data-rail-color="group-quick-color" title="Text color" aria-label="Text color">
                <span class="rail-text-color-icon">
                  <span class="rail-text-color-letter">A</span>
                  <span class="rail-text-color-bar" data-rail-swatch="text" style="background:${textHex}"></span>
                </span>
              </button>`
            : ""
        }
        <button class="rail-swatch-btn" type="button" data-rail-color="group-quick-bg" title="Fill color" aria-label="Fill color">
          <span class="rail-swatch-dot ${bgNone ? "none" : ""}" data-rail-swatch="bg" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
        </button>
        <span class="rail-sep" aria-hidden="true"></span>
        ${
          activeCell
            ? `<button class="rail-icon-btn" type="button" data-rail-section="table-cell" title="Selected cell" aria-label="Selected cell">
                <span class="rail-aa">Aa</span>
              </button>`
            : ""
        }
        <button class="rail-icon-btn" type="button" data-rail-section="group-colors" title="Colors & Background" aria-label="Colors & Background">${SECTION_ICONS.colors}</button>
        <button class="rail-icon-btn" type="button" data-rail-section="group-layout" title="Arrange & Position" aria-label="Arrange & Position">${SECTION_ICONS.layout}</button>
        <span class="rail-sep" aria-hidden="true"></span>
        <button class="rail-icon-btn danger" id="rail-del" type="button" title="Delete" aria-label="Delete">${SECTION_ICONS.trash}</button>
      `;

      this.setPropsContent(
        multiRailHtml,
        `
        <div class="essentials-card props-selected-card ${activeTableInfo ? "table-props-card" : ""}">
          <div class="essentials-head">
            <div class="essentials-title">
              <span class="essentials-icon">${multiBadgeIcon}</span>
              <strong>${activeTableInfo ? "Table" : `${group.length} items`}</strong>
              ${activeTableInfo ? `<span class="table-summary-badge">${activeTableInfo.rows.length} × ${activeTableInfo.cols.length}</span>` : ""}
            </div>
            <div class="quick-actions">
              <button class="quick-icon-btn danger" id="group-del" type="button" title="Delete" aria-label="Delete">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14M9 7V5h6v2M8 7l1 12h6l1-12" /></svg>
              </button>
              <button class="quick-icon-btn" id="props-close-btn" type="button" title="Close panel" aria-label="Close panel">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>
              </button>
            </div>
          </div>
          ${
            activeTableInfo
              ? `
          <div class="preset-grid-2">
            <button type="button" id="table-add-row">+ Add row</button>
            <button type="button" id="table-remove-row" ${activeTableInfo.rows.length <= 1 ? "disabled" : ""}>− Remove row</button>
            <button type="button" id="table-add-col">+ Add column</button>
            <button type="button" id="table-remove-col" ${activeTableInfo.cols.length <= 1 ? "disabled" : ""}>− Remove column</button>
          </div>`
              : ""
          }
          <div class="quick-bar props-quick-bar">
            <div class="quick-row props-quick-row ${anyTextual ? "quick-row-minimal" : "quick-row-colors single"}">
              ${
                anyTextual
                  ? `<label class="quick-color-chip" title="Text color">
                      <span class="quick-color-dot" style="background:${textHex}"></span>
                      <span>Text</span>
                      <input id="group-quick-color" type="color" value="${textHex}" />
                    </label>`
                  : ""
              }
              <label class="quick-color-chip" title="Fill color">
                <span class="quick-color-dot ${bgNone ? "none" : ""}" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
                <span>Fill</span>
                <input id="group-quick-bg" type="color" value="${bgHex}" />
              </label>
              ${
                anyTextual
                  ? `<div class="quick-stepper" title="Scale text size">
                      <button id="group-size-down" type="button" aria-label="Smaller text">A−</button>
                      <span>Size</span>
                      <button id="group-size-up" type="button" aria-label="Larger text">A+</button>
                    </div>`
                  : ""
              }
            </div>
          </div>
        </div>

        ${
          activeCell
            ? this.accordionHtml(
                "table-cell",
                `Selected Cell (${escape(activeCell.name || "Cell")})`,
                SECTION_ICONS.text,
                `
                  <div class="field">
                    <label>Cell text</label>
                    <textarea id="prop-text" rows="2">${escape(activeCell.text ?? "")}</textarea>
                    ${hasInlineFormatting(activeCell) ? '<p class="hint">Edit directly on the page to keep bold or highlighted words.</p>' : ""}
                  </div>
                  <div class="quick-row props-quick-row quick-row-colors">
                    <label class="quick-color-chip" title="Cell text color">
                      <span class="quick-color-dot" style="background:${cssColorToHex(activeCell.color ?? "#111827")}"></span>
                      <span>Cell text</span>
                      <input id="cell-text-color" type="color" value="${cssColorToHex(activeCell.color ?? "#111827")}" />
                    </label>
                    <label class="quick-color-chip" title="Cell background">
                      <span class="quick-color-dot ${isTransparent(activeCell.background) ? "none" : ""}" ${isTransparent(activeCell.background) ? "" : `style="background:${cssColorToHex(activeCell.background ?? "#ffffff")}"`}></span>
                      <span>Cell fill</span>
                      <input id="cell-bg-color" type="color" value="${isTransparent(activeCell.background) ? "#ffffff" : cssColorToHex(activeCell.background ?? "#ffffff")}" />
                    </label>
                  </div>
                  <div class="quick-row props-quick-row quick-row-type">
                    <button class="quick-toggle" id="cell-bold" type="button" data-active="${(activeCell.fontWeight ?? 400) >= 600}" title="Bold"><strong>B</strong></button>
                    <div class="quick-toggles-grid-3">
                      <button class="quick-toggle quick-pill-btn" id="cell-align-left" type="button" data-active="${(activeCell.textAlign ?? "left") === "left"}" title="Align left">Left</button>
                      <button class="quick-toggle quick-pill-btn" id="cell-align-center" type="button" data-active="${activeCell.textAlign === "center"}" title="Align center">Center</button>
                      <button class="quick-toggle quick-pill-btn" id="cell-align-right" type="button" data-active="${activeCell.textAlign === "right"}" title="Align right">Right</button>
                    </div>
                  </div>
                `,
              )
            : ""
        }

        ${this.accordionHtml(
          "group-colors",
          "Colors & Background",
          SECTION_ICONS.colors,
          `
            ${
              anyTextual
                ? colorControlHtml({
                    id: "group-color",
                    label: "Text color",
                    value: firstTextColor,
                    swatches,
                    allowNone: false,
                  })
                : ""
            }
            ${colorControlHtml({
              id: "group-bg",
              label: "Background",
              value: firstBg,
              swatches,
              allowNone: true,
            })}
          `,
        )}

        ${this.accordionHtml(
          "group-layout",
          "Arrange & Position",
          SECTION_ICONS.layout,
          `
            <div class="field">
              <label>Quick actions</label>
              <div class="preset-grid-2">
                <button id="group-dup" type="button">Duplicate</button>
                <button id="group-steps" type="button">Appear one by one</button>
              </div>
              ${group.some((c) => c.animation) ? `<button class="btn wide" id="group-anim-clear" type="button">Remove animations</button>` : ""}
            </div>
            <div class="field">
              <label>Order on page</label>
              <div class="preset-grid-2">
                <button id="group-to-back" type="button">To back</button>
                <button id="group-backward-2" type="button">Backward</button>
                <button id="group-forward-2" type="button">Forward</button>
                <button id="group-to-front" type="button">To front</button>
              </div>
            </div>
            <div class="xywh">
              ${numField("Left", "group-x", bounds.x)}
              ${numField("Top", "group-y", bounds.y)}
            </div>
          `,
        )}
      `,
      );

      this.bindAccordions();

      props.querySelector("#group-to-back")?.addEventListener("click", () => this.moveLayerToEdge(false));
      props.querySelector("#group-backward")?.addEventListener("click", () => this.nudgeLayer(-1));
      props.querySelector("#group-backward-2")?.addEventListener("click", () => this.nudgeLayer(-1));
      props.querySelector("#group-forward")?.addEventListener("click", () => this.nudgeLayer(1));
      props.querySelector("#group-forward-2")?.addEventListener("click", () => this.nudgeLayer(1));
      props.querySelector("#group-to-front")?.addEventListener("click", () => this.moveLayerToEdge(true));

      const quickColor = props.querySelector<HTMLInputElement>("#group-quick-color");
      quickColor?.addEventListener("input", () => {
        const slide = this.current();
        slide.components = slide.components.map((c) =>
          this.isSelected(c.id) && isTextual(c)
            ? applyPatchWithHtmlReconciliation(c, { color: quickColor.value })
            : c,
        );
        this.renderSlide();
      });
      quickColor?.addEventListener("change", () => {
        this.mutateAll((c) => (isTextual(c) ? { color: quickColor.value } : {}), "Text color");
      });

      const quickBg = props.querySelector<HTMLInputElement>("#group-quick-bg");
      quickBg?.addEventListener("input", () => {
        for (const c of this.current().components) {
          if (this.isSelected(c.id)) c.background = quickBg.value;
        }
        this.renderSlide();
      });
      quickBg?.addEventListener("change", () => {
        this.mutateAll(() => ({ background: quickBg.value }), "Background");
      });

      if (anyTextual) {
        this.bindColorControl({
          id: "group-color",
          label: "Text color",
          onPreview: (color) => {
            const slide = this.current();
            slide.components = slide.components.map((c) =>
              this.isSelected(c.id) && isTextual(c)
                ? applyPatchWithHtmlReconciliation(c, { color })
                : c,
            );
            this.renderSlide();
          },
          onCommit: (color, label) => {
            this.mutateAll((c) => (isTextual(c) ? { color } : {}), label);
          },
        });
      }
      this.bindColorControl({
        id: "group-bg",
        label: "Background",
        onPreview: (color) => {
          for (const c of this.current().components) {
            if (this.isSelected(c.id)) c.background = color;
          }
          this.renderSlide();
        },
        onCommit: (color, label) => {
          this.mutateAll(() => ({ background: color }), label);
        },
      });
      props.querySelector("#group-steps")?.addEventListener("click", () => this.appearOneByOne());
      props.querySelector("#group-anim-clear")?.addEventListener("click", () =>
        this.clearAnimations(this.selectedIds, "Animations removed"),
      );
      this.bindField("group-x", (value) => {
        const dx = Number(value) - bounds.x;
        this.mutateAll((c) => translateComponentPatch(c, dx, 0), "Moved");
      });
      this.bindField("group-y", (value) => {
        const dy = Number(value) - bounds.y;
        this.mutateAll((c) => translateComponentPatch(c, 0, dy), "Moved");
      });
      props.querySelector("#props-close-btn")?.addEventListener("click", () => {
        this.setPropsOpen(false);
      });
      bindTableCardButtons();
      if (activeCell) {
        this.bindCoalescedTextField("prop-text", activeCell.id, "Edited cell text");
        const cellTextColor = props.querySelector<HTMLInputElement>("#cell-text-color");
        cellTextColor?.addEventListener("input", () => this.previewSelected({ color: cellTextColor.value }));
        cellTextColor?.addEventListener("change", () =>
          this.mutateSelected({ color: cellTextColor.value }, "Cell text color"),
        );
        const cellBgColor = props.querySelector<HTMLInputElement>("#cell-bg-color");
        cellBgColor?.addEventListener("input", () => this.previewSelected({ background: cellBgColor.value }));
        cellBgColor?.addEventListener("change", () =>
          this.mutateSelected({ background: cellBgColor.value }, "Cell background"),
        );
        props.querySelector("#cell-bold")?.addEventListener("click", () => {
          const bold = (activeCell.fontWeight ?? 400) >= 600;
          this.mutateSelected({ fontWeight: bold ? 400 : 700 }, bold ? "Regular cell text" : "Bold cell text");
        });
        props.querySelector("#cell-align-left")?.addEventListener("click", () =>
          this.mutateSelected({ textAlign: "left" }, "Cell alignment"),
        );
        props.querySelector("#cell-align-center")?.addEventListener("click", () =>
          this.mutateSelected({ textAlign: "center" }, "Cell alignment"),
        );
        props.querySelector("#cell-align-right")?.addEventListener("click", () =>
          this.mutateSelected({ textAlign: "right" }, "Cell alignment"),
        );
      }
      props.querySelector("#group-size-down")?.addEventListener("click", () => this.scaleTextSize(-1));
      props.querySelector("#group-size-up")?.addEventListener("click", () => this.scaleTextSize(1));
      props.querySelector("#group-dup")?.addEventListener("click", () => this.duplicate());
      props.querySelector("#group-del")?.addEventListener("click", () => this.removeSelected());
      return;
    }
    const parsedBorder = parseBorder(
      selected.border,
      selected.borderWidth,
      selected.borderStyle,
      selected.borderColor,
    );
    const activeShadowId = matchShadowPreset(selected.boxShadow);
    const currentDecorations = new Set((selected.textDecoration ?? "").split(/\s+/).filter(Boolean));
    const isBold = (selected.fontWeight ?? 400) >= 600;
    const isItalic = selected.fontStyle === "italic";
    const isUnderlined = currentDecorations.has("underline");
    const isStruck = currentDecorations.has("line-through");
    const currentFont = selected.fontFamily ?? "";
    const customFonts = collectDeckCustomFonts(this.deck);
    const selectedFontValue = resolveSelectedFontValue(currentFont, customFonts);
    const isUnlistedFont =
      Boolean(currentFont) &&
      !FONT_OPTIONS.some((option) => option.value === selectedFontValue) &&
      !customFonts.some((option) => option.value === selectedFontValue);
    const opacityPct = Math.round((selected.opacity ?? 1) * 100);
    const currentRadius = Math.round(selected.borderRadius ?? 0);
    const currentPadding = Math.round(selected.padding ?? 0);
    const currentMargin = Math.round(selected.margin ?? 0);
    const currentLh = selected.lineHeight ?? 1.25;
    const currentLs = Math.round(selected.letterSpacing ?? 0);
    const currentSize = Math.round(selected.fontSize ?? 32);
    const textHex = cssColorToHex(selected.color ?? "#111827");
    const bgNone = isTransparent(selected.background);
    const bgHex = bgNone ? "#ffffff" : cssColorToHex(selected.background ?? "#ffffff");
    const typeIcon = TYPE_ICONS[selected.type] ?? TYPE_ICONS.container;
    const textual = Boolean(isTextual(selected));
    const arrowStrokeHex = cssColorToHex(selected.strokeColor ?? "#4469fc");
    const singleBadgeIcon = activeTableInfo ? SECTION_ICONS.table : typeIcon;
    const singleBadgeLabel = activeTableInfo ? "Table" : (TYPE_LABELS[selected.type] ?? "Item");
    const singleRailHtml = `
      <button class="rail-type-badge" type="button" data-rail-expand title="${escape(singleBadgeLabel)}" aria-label="${escape(singleBadgeLabel)}">${singleBadgeIcon}</button>
      <span class="rail-sep" aria-hidden="true"></span>
      ${
        selected.type === "arrow"
          ? `<button class="rail-swatch-btn" type="button" data-rail-color="quick-arrow-color" title="Line color" aria-label="Line color">
              <span class="rail-swatch-dot" data-rail-swatch="stroke" style="background:${arrowStrokeHex}"></span>
            </button>`
          : textual
            ? `<button class="rail-swatch-btn" type="button" data-rail-color="quick-text-color" title="Text color" aria-label="Text color">
                <span class="rail-text-color-icon">
                  <span class="rail-text-color-letter">A</span>
                  <span class="rail-text-color-bar" data-rail-swatch="text" style="background:${textHex}"></span>
                </span>
              </button>
              <button class="rail-swatch-btn" type="button" data-rail-color="quick-bg-color" title="Fill color" aria-label="Fill color">
                <span class="rail-swatch-dot ${bgNone ? "none" : ""}" data-rail-swatch="bg" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
              </button>`
            : `<button class="rail-swatch-btn" type="button" data-rail-color="quick-bg-color" title="Fill color" aria-label="Fill color">
                <span class="rail-swatch-dot ${bgNone ? "none" : ""}" data-rail-swatch="bg" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
              </button>`
      }
      <span class="rail-sep" aria-hidden="true"></span>
      ${
        selected.type === "arrow"
          ? `<button class="rail-icon-btn" type="button" data-rail-section="arrow-style" title="Arrow & Connector" aria-label="Arrow & Connector">${TYPE_ICONS.arrow}</button>`
          : ""
      }
      ${
        textual
          ? `<button class="rail-icon-btn" type="button" data-rail-section="text" title="${selected.type === "arrow" ? "Label Text & Font" : "Text & Font"}" aria-label="${selected.type === "arrow" ? "Label Text & Font" : "Text & Font"}">
              <span class="rail-aa">Aa</span>
            </button>`
          : ""
      }
      ${
        selected.type === "image"
          ? `<button class="rail-icon-btn" type="button" data-rail-section="picture" title="Picture Settings" aria-label="Picture Settings">${TYPE_ICONS.image}</button>`
          : ""
      }
      <button class="rail-icon-btn" type="button" data-rail-section="border" title="Appearance & Border" aria-label="Appearance & Border">${SECTION_ICONS.colors}</button>
      <button class="rail-icon-btn" type="button" data-rail-section="layout" title="Arrange & Size" aria-label="Arrange & Size">${SECTION_ICONS.layout}</button>
      <span class="rail-sep" aria-hidden="true"></span>
      <button class="rail-icon-btn danger" id="rail-del" type="button" title="Delete" aria-label="Delete">${SECTION_ICONS.trash}</button>
    `;

    this.setPropsContent(
      singleRailHtml,
      `
      <div class="essentials-card props-selected-card">
        <div class="essentials-head">
          <div class="essentials-title">
            <span class="essentials-icon">${typeIcon}</span>
            <strong>${escape(TYPE_LABELS[selected.type] ?? "Item")}</strong>
          </div>
          <div class="quick-actions">
            <button class="quick-icon-btn danger" id="prop-del" type="button" title="Delete" aria-label="Delete">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14M9 7V5h6v2M8 7l1 12h6l1-12" /></svg>
            </button>
            <button class="quick-icon-btn" id="props-close-btn" type="button" title="Close panel" aria-label="Close panel">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>
            </button>
          </div>
        </div>

        <div class="quick-bar props-quick-bar">
          ${
            selected.type === "arrow"
              ? `
            <div class="quick-row props-quick-row quick-row-arrow-minimal">
              <label class="quick-color-chip" title="Arrow color">
                <span class="quick-color-dot" style="background:${cssColorToHex(selected.strokeColor ?? "#4469fc")}"></span>
                <span>Line</span>
                <input id="quick-arrow-color" type="color" value="${cssColorToHex(selected.strokeColor ?? "#4469fc")}" />
              </label>
              <div class="quick-toggles">
                <button class="quick-toggle quick-pill-btn" type="button" data-quick-arrow-style="straight" data-active="${(selected.arrowStyle ?? "straight") === "straight"}" title="Straight arrow">Straight</button>
                <button class="quick-toggle quick-pill-btn" type="button" data-quick-arrow-style="curved" data-active="${selected.arrowStyle === "curved"}" title="Curved arrow">Curved</button>
                <button class="quick-toggle quick-pill-btn" type="button" data-quick-arrow-style="elbow" data-active="${selected.arrowStyle === "elbow"}" title="Corner connector">Corner</button>
              </div>
            </div>
          `
              : textual
                ? `
            <div class="quick-row props-quick-row quick-row-minimal">
              <label class="quick-color-chip" title="Text color">
                <span class="quick-color-dot" style="background:${textHex}"></span>
                <span>Text</span>
                <input id="quick-text-color" type="color" value="${textHex}" />
              </label>
              <label class="quick-color-chip" title="Fill color">
                <span class="quick-color-dot ${bgNone ? "none" : ""}" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
                <span>Fill</span>
                <input id="quick-bg-color" type="color" value="${bgHex}" />
              </label>
              <div class="quick-stepper" title="Text size">
                <button id="quick-size-down" type="button" aria-label="Smaller text">A−</button>
                <span id="quick-size-val">${currentSize}</span>
                <button id="quick-size-up" type="button" aria-label="Larger text">A+</button>
              </div>
            </div>
          `
              : selected.type === "image"
                ? `
            <div class="quick-row props-quick-row quick-row-image">
              <button class="btn sm" id="prop-file-quick" type="button">Change picture…</button>
              <label class="quick-color-chip" title="Backdrop color">
                <span class="quick-color-dot ${bgNone ? "none" : ""}" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
                <span>Fill</span>
                <input id="quick-bg-color" type="color" value="${bgHex}" />
              </label>
            </div>
          `
                : `
            <div class="quick-row props-quick-row quick-row-colors">
              <label class="quick-color-chip" title="Fill color">
                <span class="quick-color-dot ${bgNone ? "none" : ""}" ${bgNone ? "" : `style="background:${bgHex}"`}></span>
                <span>Fill</span>
                <input id="quick-bg-color" type="color" value="${bgHex}" />
              </label>
              <button class="quick-toggle quick-pill-btn" id="quick-bg-clear" type="button" title="Remove fill" ${bgNone ? "disabled" : ""}>No fill</button>
            </div>
          `
          }
        </div>

      </div>

      ${tableCardMarkup}

      ${
        selected.type === "arrow"
          ? this.accordionHtml(
              "arrow-style",
              "Arrow & Connector",
              TYPE_ICONS.arrow,
              `
                <div class="field">
                  <label>Arrow shape</label>
                  <div class="preset-grid-3">
                    <button type="button" data-arrow-style="straight" data-active="${(selected.arrowStyle ?? "straight") === "straight"}">Straight</button>
                    <button type="button" data-arrow-style="curved" data-active="${selected.arrowStyle === "curved"}">Curved</button>
                    <button type="button" data-arrow-style="elbow" data-active="${selected.arrowStyle === "elbow"}">Corner</button>
                  </div>
                </div>
                <div class="field">
                  <label>Arrow ends</label>
                  <div class="preset-grid-3">
                    <button type="button" data-arrow-heads="end" data-active="${(selected.arrowHeads ?? "end") === "end"}">One way →</button>
                    <button type="button" data-arrow-heads="both" data-active="${selected.arrowHeads === "both"}">Both ↔</button>
                    <button type="button" data-arrow-heads="none" data-active="${selected.arrowHeads === "none"}">Line only</button>
                  </div>
                </div>
                <div class="field">
                  <label>Line pattern</label>
                  <div class="preset-grid-3">
                    <button type="button" data-arrow-dash="solid" data-active="${(selected.arrowDash ?? "solid") === "solid"}">Solid</button>
                    <button type="button" data-arrow-dash="dashed" data-active="${selected.arrowDash === "dashed"}">Dashed</button>
                    <button type="button" data-arrow-dash="dotted" data-active="${selected.arrowDash === "dotted"}">Dotted</button>
                  </div>
                </div>
                <div class="field">
                  <label>Thickness</label>
                  <div class="preset-grid-4">
                    ${[
                      { label: "Thin", value: 2 },
                      { label: "Medium", value: 3 },
                      { label: "Thick", value: 5 },
                      { label: "Bold", value: 8 },
                    ]
                      .map(
                        (preset) =>
                          `<button type="button" data-arrow-width="${preset.value}" data-active="${Math.round(selected.strokeWidth ?? 3) === preset.value}">${preset.label}</button>`,
                      )
                      .join("")}
                  </div>
                </div>
                <div class="field">
                  <label>Curve bend</label>
                  <div class="range-row">
                    <input id="prop-arrow-curve" type="range" min="-200" max="200" step="5" value="${Math.round(selected.arrowCurve ?? 0)}" />
                    <button class="btn sm" id="prop-arrow-curve-reset" type="button">Straighten</button>
                  </div>
                </div>
                ${colorControlHtml({
                  id: "prop-arrow-color",
                  label: "Line color",
                  value: selected.strokeColor ?? "#4469fc",
                  swatches,
                  allowNone: false,
                })}
                <div class="field">
                  <label>Label on arrow</label>
                  <input id="prop-arrow-label" value="${escape(selected.text ?? "")}" placeholder="Optional label…" />
                  ${hasInlineFormatting(selected) ? '<p class="hint">Edit directly on the page to keep bold or highlighted words.</p>' : ""}
                </div>
              `,
            )
          : ""
      }

      ${
        textual
          ? this.accordionHtml(
              "text",
              selected.type === "arrow" ? "Label Text & Font" : "Text & Font",
              SECTION_ICONS.text,
              `
                ${
                  selected.type === "input"
                    ? `<p class="hint">Can be typed into while presenting.</p>
                <div class="field"><label>Hint text</label><input id="prop-placeholder" value="${escape(selected.placeholder ?? "")}" placeholder="Shown when empty…" /></div>`
                    : ""
                }
                ${selected.type !== "arrow" ? `<div class="field"><label>${selected.type === "input" ? "Text value" : "Text"}</label><textarea id="prop-text">${escape(selected.text ?? "")}</textarea>${hasInlineFormatting(selected) ? '<p class="hint">Edit directly on the page to keep bold or highlighted words.</p>' : ""}</div>` : ""}
                <div class="field">
                  <label>Font</label>
                  <select id="prop-font">
                    ${
                      customFonts.length > 0 || isUnlistedFont
                        ? `<optgroup label="In this document">
                      ${
                        isUnlistedFont
                          ? `<option value="${escape(currentFont)}" selected>${escape(friendlyFontName(currentFont))}</option>`
                          : ""
                      }
                      ${customFonts
                        .map(
                          (option) =>
                            `<option value="${escape(option.value)}" ${selectedFontValue === option.value ? "selected" : ""}>${escape(option.label)}</option>`,
                        )
                        .join("")}
                    </optgroup>`
                        : ""
                    }
                    ${FONT_CATEGORIES.map(
                      (category) => `<optgroup label="${escape(category)}">
                      ${FONT_OPTIONS.filter((option) => option.category === category)
                        .map(
                          (option) =>
                            `<option value="${escape(option.value)}" ${selectedFontValue === option.value ? "selected" : ""}>${escape(option.label)}</option>`,
                        )
                        .join("")}
                    </optgroup>`,
                    ).join("")}
                  </select>
                </div>
                <div class="field">
                  <label>Text size</label>
                  <div class="range-row">
                    <input id="prop-size-range" type="range" min="12" max="140" step="1" value="${currentSize}" />
                    <input id="prop-size" type="number" min="8" max="240" value="${currentSize}" />
                  </div>
                  <div class="preset-grid-3">
                    ${TEXT_SIZE_PRESETS.map(
                      (preset) =>
                        `<button type="button" data-font-size="${preset.size}" data-active="${currentSize === preset.size}">${preset.label}</button>`,
                    ).join("")}
                  </div>
                </div>
                <div class="field">
                  <label>Style</label>
                  <div class="preset-grid-4">
                    <button id="style-bold" type="button" data-active="${isBold}" title="Bold"><strong>B</strong></button>
                    <button id="style-italic" type="button" data-active="${isItalic}" title="Italic"><em>I</em></button>
                    <button id="style-underline" type="button" data-active="${isUnderlined}" title="Underline"><u>U</u></button>
                    <button id="style-strike" type="button" data-active="${isStruck}" title="Strikethrough"><s>S</s></button>
                  </div>
                </div>
                <div class="field">
                  <label>Thickness</label>
                  <select id="prop-weight">
                    ${FONT_WEIGHT_OPTIONS.map(
                      (option) =>
                        `<option value="${option.value}" ${(selected.fontWeight ?? 400) === option.value ? "selected" : ""}>${option.label}</option>`,
                    ).join("")}
                  </select>
                </div>
                <div class="field">
                  <label>Alignment</label>
                  <div class="preset-grid-4">
                    ${TEXT_ALIGN_OPTIONS.map(
                      (option) =>
                        `<button type="button" data-align="${option.value}" data-active="${(selected.textAlign ?? "left") === option.value}">${option.label}</button>`,
                    ).join("")}
                  </div>
                </div>
                <div class="field">
                  <label>Line spacing</label>
                  <div class="preset-grid-4">
                    ${LINE_SPACING_PRESETS.map(
                      (preset) =>
                        `<button type="button" data-lh="${preset.value}" data-active="${Math.abs(currentLh - preset.value) < 0.08}">${preset.label}</button>`,
                    ).join("")}
                  </div>
                </div>
                <div class="field">
                  <label>Letter spacing</label>
                  <div class="preset-grid-4">
                    ${LETTER_SPACING_PRESETS.map(
                      (preset) =>
                        `<button type="button" data-ls="${preset.value}" data-active="${currentLs === preset.value}">${preset.label}</button>`,
                    ).join("")}
                  </div>
                </div>
              `,
            )
          : ""
      }

      ${
        selected.type === "image"
          ? this.accordionHtml(
              "picture",
              "Picture Settings",
              TYPE_ICONS.image,
              `
                <button class="btn wide" id="prop-file" type="button">Choose picture from computer</button>
                <div class="field"><label>Web link</label><input id="prop-src" value="${escape(selected.src && selected.src.startsWith("data:") ? "" : (selected.src ?? ""))}" placeholder="https://…" /></div>
                <div class="field"><label>Picture fit</label>
                  <select id="prop-fit">
                    <option value="cover" ${selected.objectFit === "cover" ? "selected" : ""}>Fill area</option>
                    <option value="contain" ${selected.objectFit === "contain" ? "selected" : ""}>Show whole picture</option>
                    <option value="fill" ${selected.objectFit === "fill" ? "selected" : ""}>Stretch to fit</option>
                  </select>
                </div>
              `,
            )
          : ""
      }

      ${this.accordionHtml(
        "border",
        "Appearance & Border",
        SECTION_ICONS.border,
        `
          ${
            textual
              ? colorControlHtml({
                  id: "prop-color",
                  label: "Text color",
                  value: selected.color ?? "#111827",
                  swatches,
                  allowNone: false,
                })
              : ""
          }
          ${colorControlHtml({
            id: "prop-bg",
            label: "Background",
            value: selected.background ?? "transparent",
            swatches,
            allowNone: true,
          })}
          <div class="field">
            <label>Visibility (${opacityPct}%)</label>
            <input id="prop-opacity" type="range" min="10" max="100" step="5" value="${opacityPct}" />
          </div>
          <div class="field">
            <label>Corner rounding</label>
            <div class="preset-grid-4">
              ${CORNER_PRESETS.map(
                (preset) =>
                  `<button type="button" data-radius="${preset.value}" data-active="${currentRadius === preset.value}">${preset.label}</button>`,
              ).join("")}
            </div>
            <div class="range-row">
              <input id="prop-radius-range" type="range" min="0" max="64" step="2" value="${Math.min(64, currentRadius)}" />
              <input id="prop-radius" type="number" min="0" max="999" value="${currentRadius}" />
            </div>
          </div>
          <div class="field">
            <label>Outline</label>
            <div class="preset-grid-4">
              ${OUTLINE_STYLE_OPTIONS.map(
                (option) =>
                  `<button type="button" data-border-style="${option.value}" data-active="${parsedBorder.style === option.value}">${option.label}</button>`,
              ).join("")}
            </div>
          </div>
          ${
            parsedBorder.style !== "none"
              ? `
            <div class="field">
              <label>Outline thickness</label>
              <div class="preset-grid-4">
                ${OUTLINE_WIDTH_PRESETS.map(
                  (preset) =>
                    `<button type="button" data-border-width="${preset.value}" data-active="${Math.round(parsedBorder.width || 2) === preset.value}">${preset.label}</button>`,
                ).join("")}
              </div>
            </div>
            ${colorControlHtml({
              id: "prop-border-color",
              label: "Outline color",
              value: parsedBorder.color || "#d1d5db",
              swatches,
              allowNone: false,
            })}
            `
              : ""
          }
          <div class="field">
            <label>Shadow</label>
            <div class="preset-grid-3">
              ${SHADOW_PRESETS.map(
                (preset) =>
                  `<button type="button" data-shadow="${preset.id}" data-active="${activeShadowId === preset.id}">${preset.label}</button>`,
              ).join("")}
            </div>
          </div>
        `,
      )}

      ${this.accordionHtml(
        "layout",
        "Arrange & Size",
        SECTION_ICONS.layout,
        `
          <button class="btn wide" id="prop-dup" type="button">Duplicate item</button>
          <div class="field">
            <label>Order on page</label>
            <div class="preset-grid-2">
              <button id="prop-to-back" type="button" title="Send all the way to the back">To back</button>
              <button id="prop-backward-2" type="button" title="Move one step backward">Backward</button>
              <button id="prop-forward-2" type="button" title="Move one step forward">Forward</button>
              <button id="prop-to-front" type="button" title="Bring all the way to the front">To front</button>
            </div>
          </div>
          <div class="field">
            <label>Inner margin</label>
            <div class="preset-grid-4">
              ${PADDING_PRESETS.map(
                (preset) =>
                  `<button type="button" data-padding="${preset.value}" data-active="${currentPadding === preset.value}">${preset.label}</button>`,
              ).join("")}
            </div>
          </div>
          <div class="field">
            <label>Outer spacing</label>
            <div class="preset-grid-4">
              ${MARGIN_PRESETS.map(
                (preset) =>
                  `<button type="button" data-margin="${preset.value}" data-active="${currentMargin === preset.value}">${preset.label}</button>`,
              ).join("")}
            </div>
          </div>
          <div class="xywh">
            ${numField("Left", "prop-x", selected.x)}
            ${numField("Top", "prop-y", selected.y)}
            ${numField("Width", "prop-w", selected.width)}
            ${numField("Height", "prop-h", selected.height)}
          </div>
          <div class="field"><label>Item label</label><input id="prop-name" value="${escape(selected.name)}" /></div>
          <div class="field"><label>Entrance animation</label>
            <select id="anim-effect">
              <option value="" ${selected.animation ? "" : "selected"}>None</option>
              ${ANIMATION_EFFECTS.map(
                (effect) =>
                  `<option value="${effect}" ${selected.animation?.effect === effect ? "selected" : ""}>${EFFECT_LABELS[effect]}</option>`,
              ).join("")}
            </select>
          </div>
          ${
            selected.animation
              ? `
            <div class="field"><label>Start</label>
              <select id="anim-start">
                <option value="slide" ${selected.animation.step ? "" : "selected"}>With the slide</option>
                <option value="click" ${selected.animation.step ? "selected" : ""}>On click</option>
              </select>
            </div>
            ${selected.animation.step ? numField("Click order", "anim-step", selected.animation.step) : ""}
            <p class="hint">Press Play at the top to preview.</p>`
              : ""
          }
        `,
      )}
    `,
    );

    this.bindAccordions();
    bindTableCardButtons();

    // Bind quick actions & layer ordering
    props.querySelector("#props-close-btn")?.addEventListener("click", () => {
      this.setPropsOpen(false);
    });
    props.querySelector("#prop-dup")?.addEventListener("click", () => this.duplicate());
    props.querySelector("#prop-del")?.addEventListener("click", () => this.removeSelected());
    props.querySelector("#prop-to-back")?.addEventListener("click", () => this.moveLayerToEdge(false));
    props.querySelector("#prop-backward")?.addEventListener("click", () => this.nudgeLayer(-1));
    props.querySelector("#prop-backward-2")?.addEventListener("click", () => this.nudgeLayer(-1));
    props.querySelector("#prop-forward")?.addEventListener("click", () => this.nudgeLayer(1));
    props.querySelector("#prop-forward-2")?.addEventListener("click", () => this.nudgeLayer(1));
    props.querySelector("#prop-to-front")?.addEventListener("click", () => this.moveLayerToEdge(true));

    // Bind quick-bar essentials
    const quickTextColor = props.querySelector<HTMLInputElement>("#quick-text-color");
    quickTextColor?.addEventListener("input", () => this.previewSelected({ color: quickTextColor.value }));
    quickTextColor?.addEventListener("change", () => this.mutateSelected({ color: quickTextColor.value }, "Text color"));

    const quickBgColor = props.querySelector<HTMLInputElement>("#quick-bg-color");
    quickBgColor?.addEventListener("input", () => this.previewSelected({ background: quickBgColor.value }));
    quickBgColor?.addEventListener("change", () => this.mutateSelected({ background: quickBgColor.value }, "Background"));
    props.querySelector("#quick-bg-clear")?.addEventListener("click", () =>
      this.mutateSelected({ background: "transparent" }, "Removed background"),
    );

    props.querySelector("#quick-size-down")?.addEventListener("click", () => {
      const next = Math.max(10, Math.round((selected.fontSize ?? 32) - 4));
      this.mutateSelected({ fontSize: next }, "Text size");
    });
    props.querySelector("#quick-size-up")?.addEventListener("click", () => {
      const next = Math.min(200, Math.round((selected.fontSize ?? 32) + 4));
      this.mutateSelected({ fontSize: next }, "Text size");
    });
    props.querySelector("#quick-bold")?.addEventListener("click", () => {
      this.mutateSelected({ fontWeight: isBold ? 400 : 700 }, isBold ? "Regular text" : "Bold text");
    });
    props.querySelector("#quick-italic")?.addEventListener("click", () => {
      this.mutateSelected({ fontStyle: isItalic ? "normal" : "italic" }, isItalic ? "Upright text" : "Italic text");
    });
    props.querySelector("#quick-underline")?.addEventListener("click", () => {
      const next = new Set(currentDecorations);
      if (next.has("underline")) next.delete("underline");
      else next.add("underline");
      this.mutateSelected({ textDecoration: [...next].join(" ") || "none" }, "Underline");
    });
    props.querySelector("#prop-file-quick")?.addEventListener("click", () => {
      this.pendingImageId = selected.id;
      this.el<HTMLInputElement>("file").click();
    });

    if (selected.type === "arrow") {
      const quickArrowColor = props.querySelector<HTMLInputElement>("#quick-arrow-color");
      quickArrowColor?.addEventListener("input", () => this.previewSelected({ strokeColor: quickArrowColor.value }));
      quickArrowColor?.addEventListener("change", () =>
        this.mutateSelected({ strokeColor: quickArrowColor.value }, "Arrow color"),
      );
      props.querySelectorAll<HTMLButtonElement>("[data-quick-arrow-style], [data-arrow-style]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const style = (btn.dataset.quickArrowStyle ?? btn.dataset.arrowStyle) as ArrowStyle;
          const patch: Partial<SlideComponent> = { arrowStyle: style };
          if (style === "curved" && !selected.arrowCurve) patch.arrowCurve = -56;
          if (style === "straight") patch.arrowCurve = 0;
          this.mutateSelected(patch, "Arrow shape");
        });
      });
      props.querySelectorAll<HTMLButtonElement>("[data-quick-arrow-heads], [data-arrow-heads]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const heads = (btn.dataset.quickArrowHeads ?? btn.dataset.arrowHeads) as ArrowHeads;
          this.mutateSelected({ arrowHeads: heads }, "Arrow ends");
        });
      });
      props.querySelectorAll<HTMLButtonElement>("[data-arrow-dash]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const dash = btn.dataset.arrowDash as ArrowDash;
          this.mutateSelected({ arrowDash: dash }, "Arrow line pattern");
        });
      });
      props.querySelectorAll<HTMLButtonElement>("[data-arrow-width]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.mutateSelected({ strokeWidth: Number(btn.dataset.arrowWidth) }, "Arrow thickness");
        });
      });
      this.bindField(
        "prop-arrow-curve",
        (value) => {
          const curve = Number(value);
          this.previewSelected({
            arrowCurve: curve,
            arrowStyle: Math.abs(curve) > 4 ? "curved" : selected.arrowStyle,
          });
        },
        "input",
      );
      this.bindField(
        "prop-arrow-curve",
        (value) => {
          const curve = Number(value);
          this.mutateSelected(
            {
              arrowCurve: curve,
              arrowStyle: Math.abs(curve) > 4 ? "curved" : selected.arrowStyle,
            },
            "Arrow curve",
          );
        },
        "change",
      );
      props.querySelector("#prop-arrow-curve-reset")?.addEventListener("click", () => {
        this.mutateSelected({ arrowCurve: 0, arrowStyle: "straight" }, "Straightened arrow");
      });
      this.bindColorControl({
        id: "prop-arrow-color",
        label: "Line color",
        onPreview: (color) => this.previewSelected({ strokeColor: color }),
        onCommit: (color, label) => this.mutateSelected({ strokeColor: color }, label),
      });
      this.bindCoalescedTextField("prop-arrow-label", selected.id, "Arrow label", true);
    }



    const bindNum = (id: string, key: keyof SlideComponent, label?: string) => {
      this.bindField(id, (value) => {
        this.mutateSelected({ [key]: Number(value) } as Partial<SlideComponent>, label, true);
      });
    };
    bindNum("prop-x", "x", "Moved");
    bindNum("prop-y", "y", "Moved");
    bindNum("prop-w", "width", "Resized");
    bindNum("prop-h", "height", "Resized");
    this.bindField("prop-name", (value) => this.mutateSelected({ name: value }, "Renamed"));

    if (textual) {
      this.bindCoalescedTextField("prop-text", selected.id, "Edited text");
      this.bindField("prop-placeholder", (value) => this.mutateSelected({ placeholder: value }, "Edited hint text"));
      this.bindField("prop-font", (value) => {
        this.mutateSelected({ fontFamily: value || undefined }, "Changed font");
        prepareDeckFonts(this.deck);
        ensureFontStyles(this.deck.fontCss, this.deck.customFontUrls);
      });
      this.bindField("prop-size-range", (value) => {
        const num = Number(value);
        const numInput = props.querySelector<HTMLInputElement>("#prop-size");
        if (numInput) numInput.value = String(num);
        const quickVal = props.querySelector<HTMLElement>("#quick-size-val");
        if (quickVal) quickVal.textContent = String(num);
        this.previewSelected({ fontSize: num });
      }, "input");
      this.bindField("prop-size-range", (value) => {
        this.mutateSelected({ fontSize: Number(value) }, "Text size");
      }, "change");
      bindNum("prop-size", "fontSize", "Text size");
      props.querySelectorAll<HTMLButtonElement>("[data-font-size]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.mutateSelected({ fontSize: Number(btn.dataset.fontSize) }, "Text size");
        });
      });

      props.querySelector("#style-bold")?.addEventListener("click", () => {
        this.mutateSelected({ fontWeight: isBold ? 400 : 700 }, isBold ? "Regular text" : "Bold text");
      });
      props.querySelector("#style-italic")?.addEventListener("click", () => {
        this.mutateSelected({ fontStyle: isItalic ? "normal" : "italic" }, isItalic ? "Upright text" : "Italic text");
      });
      const toggleDecoration = (token: "underline" | "line-through", label: string) => {
        const next = new Set(currentDecorations);
        if (next.has(token)) next.delete(token);
        else next.add(token);
        const value = [...next].join(" ") || "none";
        this.mutateSelected({ textDecoration: value }, label);
      };
      props.querySelector("#style-underline")?.addEventListener("click", () =>
        toggleDecoration("underline", "Underline"),
      );
      props.querySelector("#style-strike")?.addEventListener("click", () =>
        toggleDecoration("line-through", "Strikethrough"),
      );
      this.bindField("prop-weight", (value) => {
        this.mutateSelected({ fontWeight: Number(value) }, "Text thickness");
      });
      props.querySelectorAll<HTMLButtonElement>("[data-align]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.mutateSelected({ textAlign: btn.dataset.align as TextAlign }, "Text alignment");
        });
      });
      props.querySelectorAll<HTMLButtonElement>("[data-lh]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.mutateSelected({ lineHeight: Number(btn.dataset.lh) }, "Line spacing");
        });
      });
      props.querySelectorAll<HTMLButtonElement>("[data-ls]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.mutateSelected({ letterSpacing: Number(btn.dataset.ls) }, "Letter spacing");
        });
      });
      this.bindColorControl({
        id: "prop-color",
        label: "Text color",
        onPreview: (color) => this.previewSelected({ color }),
        onCommit: (color, label) => this.mutateSelected({ color }, label),
      });
    }

    if (selected.type === "image") {
      this.bindField("prop-src", (value) => this.mutateSelected({ src: value }, "Picture link"));
      this.bindField("prop-fit", (value) => {
        this.mutateSelected({ objectFit: value as SlideComponent["objectFit"] }, "Picture fit");
      });
      props.querySelector("#prop-file")?.addEventListener("click", () => {
        this.pendingImageId = selected.id;
        this.el<HTMLInputElement>("file").click();
      });
    }

    // Appearance & Box bindings
    this.bindColorControl({
      id: "prop-bg",
      label: "Background",
      onPreview: (color) => this.previewSelected({ background: color }),
      onCommit: (color, label) => this.mutateSelected({ background: color }, label),
    });

    this.bindField("prop-opacity", (value) => {
      this.previewSelected({ opacity: Number(value) / 100 });
    }, "input");
    this.bindField("prop-opacity", (value) => {
      this.mutateSelected({ opacity: Number(value) / 100 }, "Visibility");
    }, "change");

    props.querySelectorAll<HTMLButtonElement>("[data-radius]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.mutateSelected({ borderRadius: Number(btn.dataset.radius) }, "Corner rounding");
      });
    });
    this.bindField("prop-radius-range", (value) => {
      const num = Number(value);
      const numInput = props.querySelector<HTMLInputElement>("#prop-radius");
      if (numInput) numInput.value = String(num);
      this.previewSelected({ borderRadius: num });
    }, "input");
    this.bindField("prop-radius-range", (value) => {
      this.mutateSelected({ borderRadius: Number(value) }, "Corner rounding");
    }, "change");
    bindNum("prop-radius", "borderRadius", "Corner rounding");

    const applyBorder = (next: { width?: number; style?: BorderStyle; color?: string }, label: string, preview = false) => {
      const width = next.width ?? (parsedBorder.width > 0 ? parsedBorder.width : 2);
      const style = next.style ?? parsedBorder.style;
      const color = next.color ?? (parsedBorder.color || "#d1d5db");
      const patch: Partial<SlideComponent> =
        style === "none" || width <= 0
          ? {
              borderStyle: "none",
              borderWidth: 0,
              borderColor: color,
              border: undefined,
            }
          : {
              borderStyle: style,
              borderWidth: width,
              borderColor: color,
              border: formatBorder(width, style, color),
            };
      if (preview) this.previewSelected(patch);
      else this.mutateSelected(patch, label);
    };

    props.querySelectorAll<HTMLButtonElement>("[data-border-style]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const style = (btn.dataset.borderStyle as BorderStyle) || "none";
        applyBorder(
          {
            style,
            width: style === "none" ? 0 : parsedBorder.width > 0 ? parsedBorder.width : 2,
          },
          style === "none" ? "Removed outline" : "Outline style",
        );
      });
    });
    props.querySelectorAll<HTMLButtonElement>("[data-border-width]").forEach((btn) => {
      btn.addEventListener("click", () => {
        applyBorder({ width: Number(btn.dataset.borderWidth) }, "Outline thickness");
      });
    });
    if (parsedBorder.style !== "none") {
      this.bindColorControl({
        id: "prop-border-color",
        label: "Outline color",
        onPreview: (color) => applyBorder({ color }, "Outline color", true),
        onCommit: (color, label) => applyBorder({ color }, label, false),
      });
    }

    props.querySelectorAll<HTMLButtonElement>("[data-shadow]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = SHADOW_PRESETS.find((p) => p.id === btn.dataset.shadow);
        if (!preset) return;
        this.mutateSelected({ boxShadow: preset.value || undefined }, `${preset.label} shadow`);
      });
    });

    props.querySelectorAll<HTMLButtonElement>("[data-padding]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.mutateSelected({ padding: Number(btn.dataset.padding) }, "Inner margin");
      });
    });
    props.querySelectorAll<HTMLButtonElement>("[data-margin]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.mutateSelected({ margin: Number(btn.dataset.margin) }, "Outer spacing");
      });
    });

    this.bindField("anim-effect", (value) => {
      const current = selected.animation;
      this.mutateSelected(
        { animation: value ? { ...(current ?? DEFAULT_ANIMATION), effect: value as AnimationEffect } : undefined },
        value ? "Animation set" : "Animation removed",
      );
    });
    this.bindField("anim-start", (value) => {
      if (!selected.animation) return;
      const step = value === "click" ? this.nextStep([selected.id]) : undefined;
      this.mutateSelected({ animation: { ...selected.animation, step } }, step ? `Click ${step}` : "With the slide");
    });
    this.bindField("anim-step", (value) => {
      if (!selected.animation) return;
      const step = Math.max(1, Math.round(Number(value) || 1));
      this.mutateSelected({ animation: { ...selected.animation, step } }, `Click ${step}`);
    });
  }

  /** First click step after every layer on this slide outside `except`. */
  private nextStep(except: string[]): number {
    const steps = this.current()
      .components.filter((component) => !except.includes(component.id))
      .map((component) => component.animation?.step ?? 0);
    return Math.max(0, ...steps) + 1;
  }

  /**
   * One click step per selected layer, in reading order. A layer that sits
   * inside another selected one (a card's text) appears with that card.
   */
  private appearOneByOne() {
    const group = this.selectedAll();
    const inside = (inner: SlideComponent, outer: SlideComponent) =>
      inner !== outer &&
      inner.x >= outer.x - 1 &&
      inner.y >= outer.y - 1 &&
      inner.x + inner.width <= outer.x + outer.width + 1 &&
      inner.y + inner.height <= outer.y + outer.height + 1;
    const outers = group.filter((item) => !group.some((other) => inside(item, other)));
    const first = this.nextStep(group.map((item) => item.id));
    const stepOf = new Map<string, number>();
    readingOrder(outers).forEach((item, i) => stepOf.set(item.id, first + i));
    for (const item of group) {
      if (stepOf.has(item.id)) continue;
      const outer = outers.find((candidate) => inside(item, candidate));
      if (outer) stepOf.set(item.id, stepOf.get(outer.id)!);
    }
    this.mutateAll(
      (component) => ({
        animation: { ...(component.animation ?? DEFAULT_ANIMATION), step: stepOf.get(component.id) },
      }),
      `${outers.length} click steps`,
    );
  }

  private clearAnimations(ids: string[] | null, label: string) {
    const slide = this.current();
    slide.components = slide.components.map((component) =>
      component.animation && (!ids || ids.includes(component.id)) ? { ...component, animation: undefined } : component,
    );
    this.commit(label);
  }

  /**
   * Replay the current slide's entrance once, the way the export plays it:
   * same keyframes, same timing. Purely visual; nothing is committed.
   */
  playAnimations() {
    if (this.playTimer != null) {
      this.stopAnimations();
      return;
    }
    this.finishTextEdit();
    ensureAnimationKeyframes();
    const nodes = this.root.querySelectorAll<HTMLElement>("#slide .el");
    let endsAt = 0;
    for (const node of nodes) {
      const component = this.current().components.find((c) => c.id === node.dataset.id);
      const value = component ? animationValue(component) : "";
      node.style.animation = "";
      if (!value || !component?.animation) continue;
      const { delay, duration, step } = component.animation;
      endsAt = Math.max(endsAt, delay + duration + (step ? step * STEP_GAP_MS : 0));
      // Restart: a reflow between clearing and setting re-triggers it.
      void node.offsetWidth;
      node.style.animation = value;
    }
    if (endsAt) {
      this.el("viewport").classList.add("playing");
      this.playTimer = window.setTimeout(() => this.stopAnimations(), endsAt + 100);
    }
    this.status = endsAt ? "Playing animations" : "No animations on this slide";
    this.renderStatus();
    this.renderPlay();
  }

  private stopAnimations() {
    if (this.playTimer == null) return;
    window.clearTimeout(this.playTimer);
    this.playTimer = null;
    this.el("viewport").classList.remove("playing");
    this.root.querySelectorAll<HTMLElement>("#slide .el").forEach((node) => (node.style.animation = ""));
    if (this.status === "Playing animations") this.status = "Ready";
    this.renderStatus();
    this.renderPlay();
  }

  private renderPlay() {
    const button = this.el<HTMLButtonElement>("play-btn");
    const playing = this.playTimer != null;
    const animated = this.current().components.some((component) => component.animation);
    button.disabled = !animated;
    button.dataset.playing = String(playing);
    button.title = !animated ? "No animations on this slide" : playing ? "Stop" : "Play this slide's animations";
    button.setAttribute("aria-label", playing ? "Stop animations" : "Play animations");
    button.querySelector("span")!.textContent = playing ? "Stop" : "Play";
  }

  private syncPropValues(selected: SlideComponent) {
    const values: Record<string, string | undefined> = {
      "prop-x": String(Math.round(selected.x)),
      "prop-y": String(Math.round(selected.y)),
      "prop-w": String(Math.round(selected.width)),
      "prop-h": String(Math.round(selected.height)),
      "prop-name": selected.name,
      "prop-text": selected.text,
      "prop-arrow-label": selected.text,
      "prop-size": selected.fontSize != null ? String(Math.round(selected.fontSize)) : undefined,
      "prop-size-range": selected.fontSize != null ? String(Math.round(selected.fontSize)) : undefined,
      "prop-radius": selected.borderRadius != null ? String(Math.round(selected.borderRadius)) : undefined,
      "prop-radius-range": selected.borderRadius != null ? String(Math.min(64, Math.round(selected.borderRadius))) : undefined,
    };
    for (const [id, value] of Object.entries(values)) {
      const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`);
      if (!field || field === document.activeElement || value == null) continue;
      if (field.value !== value) field.value = value;
    }
    if (selected.fontSize != null) {
      const quickVal = this.root.querySelector<HTMLElement>("#quick-size-val");
      const sizeStr = String(Math.round(selected.fontSize));
      if (quickVal && quickVal.textContent !== sizeStr) quickVal.textContent = sizeStr;
    }
    const textRail = this.root.querySelector<HTMLElement>('[data-rail-swatch="text"]');
    if (textRail && selected.color) {
      textRail.style.background = cssColorToHex(selected.color);
    }
    const bgRail = this.root.querySelector<HTMLElement>('[data-rail-swatch="bg"]');
    if (bgRail) {
      const none = isTransparent(selected.background);
      bgRail.classList.toggle("none", none);
      bgRail.style.background = none ? "" : cssColorToHex(selected.background ?? "#ffffff");
    }
    const strokeRail = this.root.querySelector<HTMLElement>('[data-rail-swatch="stroke"]');
    if (strokeRail && selected.strokeColor) {
      strokeRail.style.background = cssColorToHex(selected.strokeColor);
    }
  }

  private bindField(id: string, apply: (value: string) => void, eventName: "change" | "input" = "change") {
    const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`#${id}`);
    field?.addEventListener(eventName, () => apply(field.value));
  }

  private bindCoalescedTextField(id: string, targetId: string, label: string, isArrow = false) {
    const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`);
    if (!field) return;
    const ctrl = createCoalescedTextController({
      getBaseDeck: () => snapshot(this.committed),
      getText: () => this.current().components.find((c) => c.id === targetId)?.text ?? "",
      applyLiveText: (value) => {
        const comp = this.current().components.find((c) => c.id === targetId);
        if (!comp) return;
        if (value !== (comp.text ?? "")) {
          comp.html = undefined;
        }
        comp.text = value;
        const node = this.textNode(targetId);
        if (node) {
          node.textContent = value;
          if (isArrow) node.dataset.empty = value.trim() ? "false" : "true";
        }
        this.scheduleEmit();
      },
      commitHistory: (baseDeck) => {
        this.history.push(baseDeck);
        if (this.history.length > HISTORY_LIMIT) this.history.shift();
        this.future = [];
        this.status = label;
        this.flushEmit(true);
        this.renderStatus();
        this.renderLayers();
      },
    });
    field.addEventListener("focus", () => ctrl.onFocus());
    field.addEventListener("input", () => ctrl.onInput(field.value));
    field.addEventListener("blur", () => ctrl.onCommit());
    field.addEventListener("change", () => ctrl.onCommit());
  }
}

const TYPE_LABELS: Record<SlideComponent["type"], string> = {
  text: "Text",
  arrow: "Arrow",
  container: "Box",
  image: "Picture",
  input: "Fill-in box",
  html: "Content block",
};

const TYPE_ICONS: Record<SlideComponent["type"], string> = {
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 6h14M12 6v13" /></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>',
  container: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3" /></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="m7 14 3.5-3.5 6.5 6.5" /><circle cx="8.5" cy="8.5" r="1.3" fill="currentColor" /></svg>',
  input: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M7 10v4" /></svg>',
  html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9h10M7 13h6" /></svg>',
};

const SECTION_ICONS = {
  page: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" aria-hidden="true"><path d="M5 6h14M12 6v13" /></svg>',
  colors: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="13.5" cy="6.5" r=".5" fill="currentColor" /><circle cx="17.5" cy="10.5" r=".5" fill="currentColor" /><circle cx="8.5" cy="7.5" r=".5" fill="currentColor" /><circle cx="6.5" cy="12.5" r=".5" fill="currentColor" /><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9Z" /></svg>',
  border: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3" /></svg>',
  layout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" /><path d="m3 12 9 4.5 9-4.5" /><path d="m3 16.5 9 4.5 9-4.5" /></svg>',
  add: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" /></svg>',
  sparkle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3Z" /></svg>',
  table: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M3 14h18M9 4v16M15 4v16" /></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M9 7V5h6v2M8 7l1 12h6l1-12" /></svg>',
} as const;

const PAGE_SIZE_PRESETS = [
  { id: "wide", label: "Widescreen", width: 1920, height: 1080 },
  { id: "standard", label: "Standard", width: 1440, height: 1080 },
  { id: "square", label: "Square", width: 1080, height: 1080 },
  { id: "vertical", label: "Vertical page", width: 1080, height: 1440 },
  { id: "a4-portrait", label: "A4 Portrait", width: 794, height: 1123 },
  { id: "a4-landscape", label: "A4 Landscape", width: 1123, height: 794 },
] as const;

const TEXT_SIZE_PRESETS = [
  { label: "Small", size: 18 },
  { label: "Body", size: 24 },
  { label: "Subheading", size: 36 },
  { label: "Title", size: 52 },
  { label: "Headline", size: 72 },
] as const;

const FONT_WEIGHT_OPTIONS = [
  { label: "Light", value: 300 },
  { label: "Regular", value: 400 },
  { label: "Medium", value: 500 },
  { label: "Semi-bold", value: 600 },
  { label: "Bold", value: 700 },
  { label: "Heavy", value: 800 },
] as const;

const TEXT_ALIGN_OPTIONS: Array<{ label: string; value: TextAlign }> = [
  { label: "Left", value: "left" },
  { label: "Center", value: "center" },
  { label: "Right", value: "right" },
  { label: "Justify", value: "justify" },
];

const LINE_SPACING_PRESETS = [
  { label: "Tight", value: 1.05 },
  { label: "Normal", value: 1.25 },
  { label: "Relaxed", value: 1.5 },
  { label: "Airy", value: 1.8 },
] as const;

const LETTER_SPACING_PRESETS = [
  { label: "Tight", value: -1 },
  { label: "Normal", value: 0 },
  { label: "Wide", value: 2 },
  { label: "Spacious", value: 6 },
] as const;

const CORNER_PRESETS = [
  { label: "Sharp", value: 0 },
  { label: "Soft", value: 8 },
  { label: "Round", value: 20 },
  { label: "Pill", value: 999 },
] as const;

const OUTLINE_STYLE_OPTIONS: Array<{ label: string; value: BorderStyle }> = [
  { label: "None", value: "none" },
  { label: "Solid", value: "solid" },
  { label: "Dashed", value: "dashed" },
  { label: "Dotted", value: "dotted" },
];

const OUTLINE_WIDTH_PRESETS = [
  { label: "Thin", value: 1 },
  { label: "Medium", value: 2 },
  { label: "Thick", value: 4 },
  { label: "Bold", value: 8 },
] as const;

const SHADOW_PRESETS = [
  { id: "none", label: "None", value: "" },
  { id: "soft", label: "Soft", value: "0 4px 14px rgba(15, 23, 42, 0.08)" },
  { id: "medium", label: "Medium", value: "0 12px 28px rgba(15, 23, 42, 0.16)" },
  { id: "strong", label: "Strong", value: "0 24px 48px rgba(15, 23, 42, 0.28)" },
  { id: "glow", label: "Glow", value: "0 0 28px rgba(68, 105, 252, 0.35)" },
] as const;

const PADDING_PRESETS = [
  { label: "None", value: 0 },
  { label: "Small", value: 12 },
  { label: "Medium", value: 24 },
  { label: "Large", value: 40 },
] as const;

const MARGIN_PRESETS = [
  { label: "None", value: 0 },
  { label: "Small", value: 8 },
  { label: "Medium", value: 16 },
  { label: "Large", value: 32 },
] as const;

function matchShadowPreset(boxShadow: string | undefined): string {
  const raw = (boxShadow ?? "").trim();
  if (!raw || raw === "none") return "none";
  const exact = SHADOW_PRESETS.find((preset) => preset.value === raw);
  if (exact) return exact.id;
  return "medium";
}

function colorControlHtml(opts: {
  id: string;
  label: string;
  value: string | undefined;
  swatches: string[];
  allowNone: boolean;
}): string {
  const none = isTransparent(opts.value);
  const hex = none ? "#ffffff" : cssColorToHex(opts.value ?? "#ffffff");
  const hasEyeDropper = typeof window !== "undefined" && "EyeDropper" in window;
  return `
    <div class="field">
      <label>${opts.label}</label>
      <div class="color-field">
        <input id="${opts.id}" type="color" value="${hex}" title="Choose ${opts.label.toLowerCase()}" />
        ${
          hasEyeDropper
            ? `<button class="btn icon sm" id="${opts.id}-pick" type="button" title="Pick a color from the screen" aria-label="Pick a color from the screen">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2 22 1-1h3l9-9" /><path d="M3 21v-3l9-9" /><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l-3-3Z" /></svg>
          </button>`
            : ""
        }
        ${
          opts.allowNone
            ? `<button class="btn sm" id="${opts.id}-none" type="button" data-active="${none}" title="No color">None</button>`
            : ""
        }
      </div>
      <div class="swatch-row">
        ${
          opts.allowNone
            ? `<button class="swatch none" type="button" data-swatch-for="${opts.id}" data-color="transparent" data-active="${none}" title="No fill" aria-label="No fill"></button>`
            : ""
        }
        ${opts.swatches
          .map(
            (swatch) =>
              `<button class="swatch" type="button" data-swatch-for="${opts.id}" data-color="${swatch}" data-active="${!none && hex.toLowerCase() === swatch.toLowerCase()}" style="background:${swatch}" title="Use color" aria-label="Color swatch"></button>`,
          )
          .join("")}
      </div>
    </div>
  `;
}

const EFFECT_LABELS: Record<AnimationEffect, string> = {
  fade: "Fade",
  "fade-up": "Fade up",
  "fade-down": "Fade down",
  "fade-left": "Fade left",
  "fade-right": "Fade right",
  scale: "Scale",
};

/** What a layer gets when the user turns an animation on. */
const DEFAULT_ANIMATION: LayerAnimation = { effect: "fade-up", delay: 0, duration: 500 };

/** Top to bottom, then left to right within a row (tops within 40px). */
function readingOrder(items: SlideComponent[]): SlideComponent[] {
  const rows: SlideComponent[][] = [];
  for (const item of [...items].sort((a, b) => a.y - b.y)) {
    const row = rows[rows.length - 1];
    if (row && item.y - row[0]!.y < 40) row.push(item);
    else rows.push([item]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
}

function describeAnimation(anim: LayerAnimation): string {
  const when = anim.step ? `click ${anim.step}` : "with the slide";
  return `${EFFECT_LABELS[anim.effect] ?? anim.effect} (${when})`;
}


function intersects(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function groupBounds(items: SlideComponent[]): { x: number; y: number; width: number; height: number } {
  const x = Math.min(...items.map((c) => c.x));
  const y = Math.min(...items.map((c) => c.y));
  return {
    x,
    y,
    width: Math.max(...items.map((c) => c.x + c.width)) - x,
    height: Math.max(...items.map((c) => c.y + c.height)) - y,
  };
}

function numField(label: string, id: string, value: number): string {
  return `<div class="field"><label>${label}</label><input id="${id}" type="number" value="${Math.round(value)}" /></div>`;
}

function escape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function translateComponentPatch(component: SlideComponent, dx: number, dy: number): Partial<SlideComponent> {
  if (component.type === "arrow") {
    return {
      x: component.x + dx,
      y: component.y + dy,
      x1: (component.x1 ?? component.x + 16) + dx,
      y1: (component.y1 ?? component.y + component.height / 2) + dy,
      x2: (component.x2 ?? component.x + component.width - 16) + dx,
      y2: (component.y2 ?? component.y + component.height / 2) + dy,
    };
  }
  return { x: component.x + dx, y: component.y + dy };
}

function hitTestArrow(component: SlideComponent, x: number, y: number): boolean {
  const geom = arrowGeometry(component);
  // Check label badge near midpoint if present
  if ((component.text ?? "").trim()) {
    if (Math.abs(x - geom.midX) <= 64 && Math.abs(y - geom.midY) <= 24) return true;
  }
  const style = component.arrowStyle ?? "straight";
  const tol = Math.max(16, (component.strokeWidth ?? 3) * 2.5);
  if (style === "elbow") {
    const horiz = Math.abs(geom.x2 - geom.x1) >= Math.abs(geom.y2 - geom.y1);
    if (horiz) {
      const mx = (geom.x1 + geom.x2) / 2;
      return (
        distToSegment(x, y, geom.x1, geom.y1, mx, geom.y1) <= tol ||
        distToSegment(x, y, mx, geom.y1, mx, geom.y2) <= tol ||
        distToSegment(x, y, mx, geom.y2, geom.x2, geom.y2) <= tol
      );
    }
    const my = (geom.y1 + geom.y2) / 2;
    return (
      distToSegment(x, y, geom.x1, geom.y1, geom.x1, my) <= tol ||
      distToSegment(x, y, geom.x1, my, geom.x2, my) <= tol ||
      distToSegment(x, y, geom.x2, my, geom.x2, geom.y2) <= tol
    );
  }
  const steps = 16;
  let prevX = geom.x1;
  let prevY = geom.y1;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const px = mt * mt * geom.x1 + 2 * mt * t * geom.cx + t * t * geom.x2;
    const py = mt * mt * geom.y1 + 2 * mt * t * geom.cy + t * t * geom.y2;
    if (distToSegment(x, y, prevX, prevY, px, py) <= tol) return true;
    prevX = px;
    prevY = py;
  }
  return false;
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 0.001) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function resizeBox(
  origin: SlideComponent,
  handle: Handle,
  dx: number,
  dy: number,
  useGrid: boolean,
): SlideComponent {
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
  return {
    ...origin,
    x: snap(x, useGrid),
    y: snap(y, useGrid),
    width: Math.max(24, snap(width, useGrid)),
    height: Math.max(24, snap(height, useGrid)),
  };
}


function hasInlineFormatting(comp: SlideComponent): boolean {
  return Boolean(comp.html && /<[a-z]/i.test(comp.html));
}

function applyPatchWithHtmlReconciliation(
  component: SlideComponent,
  patch: Partial<SlideComponent>,
): SlideComponent {
  const merged: SlideComponent = { ...component, ...patch };
  if (
    component.html &&
    patch.html === undefined &&
    (patch.fontFamily !== undefined || patch.fontSize !== undefined || patch.color !== undefined)
  ) {
    const prevSize = component.fontSize ?? (component.type === "arrow" ? 16 : 32);
    merged.html = reconcileInlineHtmlStyle(
      component.html,
      {
        fontFamily: patch.fontFamily,
        fontSize: patch.fontSize,
        color: patch.color,
      },
      prevSize,
      (component.text ?? "").length,
    );
  }
  return merged;
}

export {
  adjustNoWrapControlWidth,
  analyzeTableMembers,
  createCoalescedTextController,
  reconcileInlineHtmlStyle,
  selectTemplateTableRow,
};
