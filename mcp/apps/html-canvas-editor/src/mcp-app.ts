import { App } from "@modelcontextprotocol/ext-apps";
import { CanvasUnavailableError, isCanvasUnavailableCode } from "./canvas-unavailable.ts";
import type { CanvasViewport, LayoutState } from "./canvas-outline.ts";
import { SlideEditor } from "./editor.ts";
import { needsFlatten } from "./flatten.ts";
import { getCustomFontUrls } from "./fonts.ts";
import {
  HttpRevisionConflictError,
  createInitialEditorDeck,
  deckFromToolResult,
  deckIdFromToolResult,
  deckUrlFromToolResult,
  diffDirtyComponentIds,
  formatCanvasContextText,
  liveCanvasContext,
  mergeStatusMessage,
  resolveHostedDeckFromToolResult,
  saveHostedDeck,
  type ToolResultLike,
} from "./hosted-bridge.ts";
import { deckSummary, fileSlug } from "./html.ts";
import type { Deck } from "./types.ts";
import { emptyDeck, emptySlide } from "./types.ts";

declare global {
  interface Window {
    __CANVAS_BASE__?: string;
  }
}

// Served directly from our own server (top-level window) vs. mounted by an
// MCP host inside its sandboxed iframe.
const standalone = window.self === window.top || location.search.includes("standalone=1");
// Absolute URL of our server. Injected by server.ts for the hosted case; in
// standalone mode it is simply where we were loaded from.
/** Unique per editor session so it can recognise its own saves coming back over the live feed. */
const clientId: string = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return Array.from({ length: 4 }, () => Math.random().toString(16).slice(2, 10)).join("");
  }
})();

const serverBase = (window.__CANVAS_BASE__ || (standalone ? location.origin : "")).replace(/\/$/, "");
// autoResize measures the document at max-content, which for a 100%-height
// grid is meaningless; the app reports its own size per display mode below.
const app = new App(
  { name: "Canvas Editor", version: "1.0.0" },
  { availableDisplayModes: ["inline", "pip", "fullscreen"] },
  { autoResize: false },
);
for (const fontUrl of getCustomFontUrls()) {
  if (!document.querySelector(`link[href="${CSS.escape(fontUrl)}"]`)) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = fontUrl;
    document.head.append(link);
  }
}

const appRoot = document.getElementById("app")!;
const editor = new SlideEditor(appRoot, createInitialEditorDeck(standalone));

const hostedLoadingEl = document.getElementById("hosted-loading") as HTMLElement | null;
const hostedSpinnerEl = document.getElementById("hosted-loading-spinner") as HTMLElement | null;
const hostedTitleEl = document.getElementById("hosted-loading-title") as HTMLElement | null;
const hostedDetailEl = document.getElementById("hosted-loading-detail") as HTMLElement | null;
const hostedRetryBtn = document.getElementById("hosted-retry-btn") as HTMLButtonElement | null;
const hostedStartBlankBtn = document.getElementById("hosted-start-blank-btn") as HTMLButtonElement | null;

const recoveryBanner = document.getElementById("save-recovery")!;
const recoveryMessage = document.getElementById("save-recovery-message")!;
const recoveryButton = document.getElementById("save-recovery-btn") as HTMLButtonElement;
const recoveryCopy = navigator.language.toLowerCase().startsWith("de") ? {
  expired: "Diese Leinwand ist abgelaufen. Deine Änderungen sind noch hier.",
  not_found: "Diese Leinwand ist nicht mehr verfügbar. Deine Änderungen sind noch hier.",
  button: "Als neue Leinwand speichern",
  failed: "Die neue Leinwand konnte nicht gespeichert werden. Deine Änderungen sind noch hier.",
  saved: "Als neue Leinwand gespeichert",
} : {
  expired: "This canvas has expired. Your edits are still here.",
  not_found: "This canvas is no longer available. Your edits are still here.",
  button: "Save as a new canvas",
  failed: "Couldn't save a new canvas. Your edits are still here.",
  saved: "Saved as a new canvas",
};
recoveryButton.textContent = recoveryCopy.button;
let unavailableDeckId: string | undefined;

let hostedDeckLoaded = standalone;
let pendingToolDeckId: string | null = null;
let lastRecoverableDeckId: string | null = null;
let lastRecoverableDeckUrl: string | undefined;
let hostedWaitTimer: number | undefined;
let lastToolResultKey = "";
let lastToolResultAt = 0;

function showHostedOverlay(options: {
  title: string;
  detail: string;
  spinning: boolean;
  showStartBlank?: boolean;
  showRetry?: boolean;
}) {
  if (standalone || !hostedLoadingEl) return;
  hostedLoadingEl.hidden = false;
  if (hostedSpinnerEl) hostedSpinnerEl.hidden = !options.spinning;
  if (hostedTitleEl) hostedTitleEl.textContent = options.title;
  if (hostedDetailEl) hostedDetailEl.textContent = options.detail;
  if (hostedRetryBtn) hostedRetryBtn.hidden = !(options.showRetry && lastRecoverableDeckId);
  if (hostedStartBlankBtn) hostedStartBlankBtn.hidden = !options.showStartBlank;
}

function hideHostedOverlay() {
  if (!hostedLoadingEl) return;
  hostedLoadingEl.hidden = true;
}

if (!standalone) {
  showHostedOverlay({
    title: "Opening your page…",
    detail: "Getting everything ready for you",
    spinning: true,
    showStartBlank: false,
  });
}

hostedStartBlankBtn?.addEventListener("click", () => {
  hostedDeckLoaded = true;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  hideHostedOverlay();
  const blank = emptyDeck("Untitled page");
  blank.mode = "free";
  blank.slides = [emptySlide("Page 1")];
  layoutState = "ready";
  dirtyComponentIds.clear();
  lastSyncedDeck = cloneDeckWithoutRawHtml(blank);
  editor.setDeck(blank, "Blank page");
});

/**
 * Three hosted surfaces (MCP Apps display modes) plus the standalone page:
 * - inline: the chat card. Slides only: canvas + filmstrip, no panels.
 * - pip: the chat side panel. Panels start minimised (icon tools, no props)
 *   and can be expanded; Full screen is one click away.
 * - fullscreen / standalone: the full editor, panels adapt to width.
 */
type Mode = "inline" | "pip" | "fullscreen" | "standalone";
const INLINE_HEIGHT = 600; // the host's cap for inline cards
let mode: Mode = standalone ? "standalone" : "inline";
let hostConnected = false;

function applyLayout() {
  const width = window.innerWidth;
  let rail: "full" | "compact" | "hidden";
  let props: "full" | "compact" | "hidden";
  if (mode === "inline") {
    rail = appRoot.dataset.layersOpen === "true" ? "compact" : "hidden";
    props = appRoot.dataset.propsOpen === "true" ? "compact" : "hidden";
  } else if (mode === "pip") {
    rail = "compact";
    props = "compact";
  } else if (width < 560) {
    rail = appRoot.dataset.layersOpen === "true" ? "compact" : "hidden";
    props = "compact";
  } else if (width < 900) {
    rail = "compact";
    props = "compact";
  } else {
    rail = "full";
    props = "full";
  }
  appRoot.dataset.mode = mode;
  appRoot.dataset.rail = rail;
  appRoot.dataset.props = props;
  appRoot.dataset.narrow = width < 900 ? "1" : "0";
  editor.wheelPans = mode !== "inline";
  editor.refit();
}

function setMode(next: Mode) {
  if (next === mode) return;
  mode = next;
  applyLayout();
  if (mode === "inline") void app.sendSizeChanged({ width: window.innerWidth, height: INLINE_HEIGHT });
}

window.addEventListener("resize", applyLayout);
applyLayout();

/**
 * Light/dark. Follows the host's theme (pushed by the MCP host on
 * change), then the OS preference. Only the editor chrome changes; slides
 * keep their own colours.
 */
type Theme = "light" | "dark";
const osTheme = window.matchMedia("(prefers-color-scheme: light)");
let hostTheme: Theme | undefined;

function applyTheme() {
  const theme: Theme = hostTheme ?? (osTheme.matches ? "light" : "dark");
  document.documentElement.dataset.theme = theme;
}

osTheme.addEventListener("change", applyTheme);
applyTheme();

function setStatus(text: string) {
  editor.status = text;
  editor.render();
}

function cloneDeckWithoutRawHtml(deck: Deck): Deck {
  const { rawHtml: _rawHtml, ...rest } = deck;
  return structuredClone(rest as Deck);
}

function readEditorViewport(): CanvasViewport | undefined {
  try {
    return editor.getVisibleViewportInSlideCoords();
  } catch {
    return undefined;
  }
}

let selectionTimer: number | undefined;
let viewportTimer: number | undefined;
let layoutState: LayoutState = "ready";
let lastContextViewport: CanvasViewport | null = null;

if (!standalone) {
  editor.onSelectionChange = () => {
    window.clearTimeout(selectionTimer);
    selectionTimer = window.setTimeout(() => {
      if (!inflight && autosave === undefined && layoutState === "ready") {
        void syncModelContext(editor.deck, "ready");
      }
    }, 120);
  };

  editor.onViewportChange = () => {
    window.clearTimeout(viewportTimer);
    viewportTimer = window.setTimeout(() => {
      if (!hostConnected || !hostedDeckLoaded || layoutState !== "ready") return;
      if (inflight || autosave !== undefined) return;
      const next = readEditorViewport();
      if (!next) return;
      if (
        !lastContextViewport ||
        Math.abs(next.yStart - lastContextViewport.yStart) >= 60 ||
        Math.abs(next.yEnd - lastContextViewport.yEnd) >= 60
      ) {
        void syncModelContext(editor.deck, "ready");
      }
    }, 250);
  };
}

async function syncModelContext(deck: Deck, explicitState?: LayoutState) {
  if (standalone || !hostConnected || !deck.id) return;
  window.clearTimeout(selectionTimer);
  window.clearTimeout(viewportTimer);
  const effectiveState: LayoutState =
    explicitState ?? (needsFlatten(deck) || editor.isFlattening ? "provisional" : layoutState);
  try {
    const viewport = readEditorViewport();
    const context = liveCanvasContext(deck, editor.slideIndex, editor.selectedIds, {
      viewport,
      layoutState: effectiveState,
    });
    if (viewport) lastContextViewport = viewport;
    await app.updateModelContext({
      content: [{ type: "text", text: formatCanvasContextText(context) }],
      structuredContent: context,
    });
  } catch {
    // Host may not advertise updateModelContext capability; safe to ignore.
  }
}

/**
 * Live subscription to server-side deck updates (`update_canvas`, `patch_canvas`,
 * or in-place `open_slide_canvas`). Uses Server-Sent Events on `/api/decks/:id/events`
 * with a lightweight poll fallback if SSE is blocked or disconnects.
 */
let activeStreamId: string | null = null;
let eventSource: EventSource | null = null;
let pollTimer: number | undefined;
let lastSyncedRevision = 0;
let lastSyncedUpdatedAt = "";
let lastSyncedDeck: Deck | null = null;
let dirtyComponentIds = new Set<string>();
let pendingRemoteDeck: Deck | null = null;

function recordDeckVersion(deck: Deck, options?: { syncSnapshot?: boolean }) {
  if (typeof deck.revision === "number" && deck.revision >= lastSyncedRevision) {
    lastSyncedRevision = deck.revision;
  }
  if (deck.updatedAt && deck.updatedAt > lastSyncedUpdatedAt) {
    lastSyncedUpdatedAt = deck.updatedAt;
  }
  if (options?.syncSnapshot !== false && deck.slides?.length) {
    lastSyncedDeck = cloneDeckWithoutRawHtml(deck);
  }
}

function scheduleAutosave(delayMs = 800) {
  window.clearTimeout(autosave);
  autosave = window.setTimeout(() => {
    autosave = undefined;
    const run = standalone ? saveStandalone() : saveHosted();
    void run.catch(() => {
      /* surfaced on explicit Save */
    });
  }, delayMs);
}

function applyRemoteDeck(incoming: Deck) {
  hostedDeckLoaded = true;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  hideHostedOverlay();

  const hasLocalUnsaved = autosave !== undefined || dirtyComponentIds.size > 0;
  const label = incoming.source === "agent" ? "Updated by assistant" : "Synced";
  const merged = editor.applyRemoteDeck(incoming, {
    baseDeck: lastSyncedDeck,
    dirtyComponentIds: hasLocalUnsaved ? dirtyComponentIds : undefined,
    status: label,
  });
  if (merged.conflicts.length) setStatus(mergeStatusMessage(merged, label));

  recordDeckVersion(incoming);
  layoutState = needsFlatten(editor.deck) || incoming.layoutState === "provisional" ? "provisional" : "ready";

  if (merged.hasPreservedLocalChanges) {
    dirtyComponentIds = new Set(merged.preservedLocalIds);
    scheduleAutosave(800);
  } else {
    dirtyComponentIds.clear();
    window.clearTimeout(autosave);
    autosave = undefined;
  }

  void syncModelContext(editor.deck, layoutState);
}

async function fetchDeckById(deckId: string, deckUrl?: string): Promise<Deck | null> {
  const candidates: string[] = [];
  if (serverBase && deckId) {
    candidates.push(`${serverBase}/api/decks/${encodeURIComponent(deckId)}`);
  }
  if (deckUrl && !candidates.includes(deckUrl)) {
    candidates.push(deckUrl);
  }
  for (const url of candidates) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) continue;
      const deck = (await response.json()) as Deck;
      if (deck?.slides?.length) return deck;
    } catch {
      // try next candidate or fall back to read_canvas MCP tool
    }
  }
  return null;
}

/** Full deck for recovery: direct download first, then the app-only `load_deck` tool, then `read_canvas`. */
async function loadFullDeck(deckId: string): Promise<Deck | null> {
  const direct = await fetchDeckById(deckId);
  if (direct) return direct;
  if (!hostConnected) return null;
  return deckFromToolResult(await callReadCanvasTool(deckId));
}

async function callReadCanvasTool(deckId: string): Promise<ToolResultLike> {
  try {
    const loaded = (await app.callServerTool({ name: "load_deck", arguments: { deckId } })) as ToolResultLike;
    if (!loaded.isError && deckFromToolResult(loaded)) return loaded;
  } catch {
    // older server without load_deck: fall back below
  }
  return (await app.callServerTool({
    name: "read_canvas",
    arguments: { deckId, includeDeck: true },
  })) as ToolResultLike;
}

async function fetchAndApplyIfNewer(deckId: string) {
  if (!serverBase || !deckId) return;
  try {
    const remote = await fetchDeckById(deckId);
    if (!remote || deckId !== activeStreamId) return;
    const remoteRev = remote.revision ?? 1;
    const isNewer =
      remoteRev > lastSyncedRevision ||
      (remoteRev === lastSyncedRevision && remote.updatedAt > lastSyncedUpdatedAt && remote.source === "agent");
    if (!isNewer) return;
    handleRemoteDeck(remote);
  } catch {
    // transient network error
  }
}

/**
 * Every newer version from another writer (assistant or another editor window) is merged
 * with unsaved local edits, never fast-forwarded past them: our revision only advances together
 * with the content it describes.
 */
function handleRemoteDeck(remote: Deck, fromClientId?: string) {
  if (fromClientId && fromClientId === clientId) return; // our own save echoing back
  if (inflight) {
    if (!pendingRemoteDeck || (remote.revision ?? 1) >= (pendingRemoteDeck.revision ?? 1)) {
      pendingRemoteDeck = remote;
    }
    return;
  }
  applyRemoteDeck(remote);
}

function watchDeck(deck: Deck) {
  const deckId = deck.id;
  if (unavailableDeckId && deckId !== unavailableDeckId) {
    unavailableDeckId = undefined;
    recoveryBanner.hidden = true;
  }
  if (deckId && activeStreamId && deckId !== activeStreamId) {
    lastSyncedRevision = 0;
    lastSyncedUpdatedAt = "";
    lastSyncedDeck = null;
    dirtyComponentIds.clear();
  }
  recordDeckVersion(deck);
  if (!deckId || !serverBase) return;
  if (activeStreamId === deckId && (eventSource || pollTimer !== undefined)) return;

  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
  activeStreamId = deckId;

  const startPollFallback = () => {
    if (pollTimer !== undefined) return;
    pollTimer = window.setInterval(() => {
      if (activeStreamId === deckId) {
        void fetchAndApplyIfNewer(deckId);
      }
    }, 3000);
  };

  if (typeof EventSource !== "undefined") {
    try {
      const es = new EventSource(`${serverBase}/api/decks/${encodeURIComponent(deckId)}/events`);
      eventSource = es;
      es.onopen = () => {
        if (pollTimer !== undefined) {
          window.clearInterval(pollTimer);
          pollTimer = undefined;
        }
      };
      es.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data) as {
            clientId?: string;
            deckId?: string;
            revision?: number;
            updatedAt?: string;
            source?: string;
            deck?: Deck;
          };
          if (payload.clientId && payload.clientId === clientId) return;
          if (payload.deckId && payload.deckId !== activeStreamId) return;
          const rev = payload.revision ?? 0;
          const isNewer =
            rev > lastSyncedRevision ||
            (rev === lastSyncedRevision &&
              Boolean(payload.updatedAt && payload.updatedAt > lastSyncedUpdatedAt) &&
              payload.source === "agent");
          if (!isNewer) return;

          if (payload.deck) {
            handleRemoteDeck(payload.deck, payload.clientId);
          } else {
            void fetchAndApplyIfNewer(deckId);
          }
        } catch {
          // ignore malformed event
        }
      };
      es.onerror = () => {
        startPollFallback();
      };
    } catch {
      startPollFallback();
    }
  } else {
    startPollFallback();
  }
}

/** Standalone: the deck id lives in the URL so a reload keeps your work. */
function urlDeckId(): string | null {
  return new URLSearchParams(location.search).get("deck");
}

function rememberDeckId(id: string) {
  const params = new URLSearchParams(location.search);
  if (params.get("deck") === id) return;
  params.set("deck", id);
  history.replaceState(null, "", `${location.pathname}?${params}`);
}

async function createStandaloneDeck(body: Record<string, unknown>): Promise<Deck> {
  const response = await fetch("/api/decks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Could not create page (${response.status})`);
  return (await response.json()) as Deck;
}

async function loadStandalone() {
  const id = urlDeckId();
  let deck: Deck | null = null;
  if (id) {
    const response = await fetch(`/api/decks/${encodeURIComponent(id)}`);
    if (response.ok) deck = (await response.json()) as Deck;
  }
  if (!deck) deck = await createStandaloneDeck({ sample: true });
  rememberDeckId(deck.id!);
  dirtyComponentIds.clear();
  recordDeckVersion(deck);
  editor.setDeck(deck, deckSummary(deck));
  watchDeck(deck);
}

/** What we send over the wire: the raw import is only needed until flattened. */
function deckForSave(): Deck {
  const { rawHtml: _rawHtml, ...deck } = editor.getDeck();
  // Say honestly whether the layers on screen are measured yet; the server decides
  // what the assistant is told about this canvas from it.
  const unmeasured = editor.isFlattening;
  return { ...deck, layoutState: unmeasured ? "provisional" : "ready" } as Deck;
}

/** After a successful save, only edits made while the request was running stay marked as unsaved. */
function markSaved(sent: Deck) {
  dirtyComponentIds = diffDirtyComponentIds(sent, editor.deck);
}

/** Serialize whole saves (including MCP fallback and conflict retries) across both transports. */
let inflight: Promise<void> | null = null;

function queueSave(run: () => Promise<void>): Promise<void> {
  const job = (inflight ?? Promise.resolve()).catch(() => {}).then(run).finally(() => {
    if (inflight !== job) return;
    inflight = null;
    const remote = pendingRemoteDeck;
    pendingRemoteDeck = null;
    if (remote && remote.id === activeStreamId && (remote.revision ?? 1) > lastSyncedRevision) {
      applyRemoteDeck(remote);
    }
  });
  inflight = job;
  return job;
}

function latestExpectedRevision(): number | undefined {
  return lastSyncedRevision > 0 ? lastSyncedRevision : undefined;
}

/** Write directly via HTTP with optimistic locking; abandon a stuck request after 45 seconds. */
async function putDeck(deck: Deck, expectedRevision = latestExpectedRevision()): Promise<Deck> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-client-id": clientId };
  if (expectedRevision !== undefined) {
    headers["if-match"] = `"${expectedRevision}"`;
  }
  const payload =
    expectedRevision !== undefined ? { ...deck, expectedRevision } : deck;
  const response = await fetch(`${serverBase}/api/decks/${encodeURIComponent(deck.id!)}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  if (response.status === 409) {
    const body = (await response.json().catch(() => null)) as
      | { currentRevision?: number; deck?: Deck }
      | null;
    if (body?.deck && typeof body.currentRevision === "number") {
      throw new HttpRevisionConflictError(body.currentRevision, body.deck);
    }
    throw new Error("Could not save changes — please try again");
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; currentRevision?: number } | null;
    if (isCanvasUnavailableCode(body?.error)) throw new CanvasUnavailableError(body.error);
    if (body?.error === "revision_required" && typeof body.currentRevision === "number") {
      // We never learned this page's version: fetch the latest and merge instead of overwriting.
      const latest = await fetchDeckById(deck.id!);
      if (latest) throw new HttpRevisionConflictError(body.currentRevision, latest);
    }
    throw new Error("Could not save changes — please try again");
  }
  const saved = (await response.json()) as Deck;
  recordDeckVersion(saved);
  editor.deck.revision = saved.revision;
  return saved;
}

const MAX_CONFLICT_RETRIES = 3;

/**
 * A save was refused because someone else saved first. Merge their version with what is on
 * screen *right now* (not the copy we tried to send, which may be stale by the time the
 * answer arrives), then save again, up to a few times if it keeps racing.
 */
async function resolveConflictAndRetry(
  firstConflict: HttpRevisionConflictError,
  retrySave: (mergedDeck: Deck, expectedRevision: number) => Promise<Deck | null>,
): Promise<Deck> {
  let conflict = firstConflict;
  for (let attempt = 0; ; attempt++) {
    const merged = editor.applyRemoteDeck(conflict.deck, {
      baseDeck: lastSyncedDeck,
      dirtyComponentIds,
      status: "Synced",
    });
    if (merged.conflicts.length) setStatus(mergeStatusMessage(merged, "Synced"));
    recordDeckVersion(conflict.deck);

    if (!merged.hasPreservedLocalChanges) {
      dirtyComponentIds = new Set();
      return conflict.deck;
    }

    dirtyComponentIds = new Set(merged.preservedLocalIds);
    const toSave = deckForSave();
    try {
      const retried = await retrySave(toSave, conflict.currentRevision);
      if (retried) {
        recordDeckVersion(retried);
        markSaved(toSave);
        return retried;
      }
      markSaved(toSave);
      return merged.deck;
    } catch (error) {
      if (error instanceof HttpRevisionConflictError && attempt + 1 < MAX_CONFLICT_RETRIES) {
        conflict = error;
        continue;
      }
      throw error;
    }
  }
}

function saveStandalone() {
  return queueSave(() => saveCurrentCanvas(saveStandaloneNow));
}

async function saveStandaloneNow() {
  const deck = deckForSave();
  if (!deck.id) {
    const created = await createStandaloneDeck({});
    deck.id = created.id;
    editor.adoptId(created.id!);
    recordDeckVersion(created);
  }
  let saved: Deck;
  try {
    saved = await putDeck(deck);
    markSaved(deck);
  } catch (error) {
    if (error instanceof HttpRevisionConflictError) {
      saved = await resolveConflictAndRetry(error, (mergedDeck, nextExpected) =>
        putDeck(mergedDeck, nextExpected),
      );
    } else {
      throw error;
    }
  }
  editor.adoptId(saved.id!);
  rememberDeckId(saved.id!);
  watchDeck(saved);
  editor.status = "Saved";
}

/**
 * Hosted save. Preferred path is a direct PUT to our server with `expectedRevision`:
 * if a `409 Conflict` occurs (e.g. an assistant patched concurrently), automatically
 * 3-way merges the user's dirty components onto the server's latest deck and retries
 * once—never clobbering assistant edits or losing user edits.
 */
function saveHosted() {
  return queueSave(() => saveCurrentCanvas(saveHostedNow));
}

async function saveHostedNow() {
  const deck = deckForSave();

  const runSave = (targetDeck: Deck, rev?: number) =>
    saveHostedDeck({
      deck: targetDeck,
      expectedRevision: rev,
      serverBase,
      hostConnected,
      putDeck,
      callSaveTool: (d, expected = latestExpectedRevision()) =>
        app.callServerTool({
          name: "save_deck",
          arguments:
            expected !== undefined ? { deck: d, expectedRevision: expected, clientId } : { deck: d, clientId },
        }) as Promise<ToolResultLike>,
      loadLatestDeck: (deckId) => loadFullDeck(deckId),
    });

  let effectiveDeck: Deck | null = null;
  let effectiveId: string | undefined;

  try {
    const { deck: saved, deckId: savedId, revision: savedRevision } = await runSave(deck);
    effectiveId = saved?.id ?? savedId;
    if (effectiveId) {
      effectiveDeck = saved ?? {
        ...deck,
        id: effectiveId,
        revision: savedRevision ?? deck.revision,
      };
      markSaved(deck);
    }
  } catch (error) {
    if (error instanceof HttpRevisionConflictError) {
      effectiveDeck = await resolveConflictAndRetry(error, async (mergedDeck, nextExpected) => {
        const res = await runSave(mergedDeck, nextExpected);
        return res.deck ?? (res.deckId ? { ...mergedDeck, id: res.deckId, revision: res.revision ?? nextExpected + 1 } : null);
      });
      effectiveId = effectiveDeck.id;
    } else {
      throw error;
    }
  }

  if (effectiveId && effectiveDeck) {
    recordDeckVersion(effectiveDeck);
    editor.adoptId(effectiveId);
    if (effectiveDeck.revision) editor.deck.revision = effectiveDeck.revision;
    // Only a save that went through can make the canvas "ready" for the assistant.
    layoutState =
      needsFlatten(editor.deck) || editor.isFlattening || effectiveDeck.layoutState === "provisional"
        ? "provisional"
        : "ready";
    watchDeck(effectiveDeck);
    void syncModelContext(effectiveDeck, layoutState);
  }
}

async function saveCurrentCanvas(saveNow: () => Promise<void>) {
  const id = editor.deck.id;
  if (id && id === unavailableDeckId) return;
  try {
    await saveNow();
  } catch (error) {
    if (!(error instanceof CanvasUnavailableError)) throw error;
    if (id && editor.deck.id === id) {
      unavailableDeckId = id;
      recoveryMessage.textContent = recoveryCopy[error.code];
      recoveryBanner.hidden = false;
      setStatus(recoveryCopy[error.code]);
    }
    throw error;
  }
}

async function createFromCurrentEdits(deck: Deck): Promise<Deck> {
  const { id: _id, revision: _revision, ...draft } = deck;
  if (serverBase) {
    try {
      const response = await fetch(`${serverBase}/api/decks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deck: draft }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) throw new Error(recoveryCopy.failed);
      const created = (await response.json()) as Deck;
      if (!created.id) throw new Error(recoveryCopy.failed);
      return created;
    } catch (error) {
      if (standalone || !hostConnected) throw error;
    }
  }
  if (!hostConnected) throw new Error(recoveryCopy.failed);
  // The app-only save tool mints a fresh ID when none is provided.
  const result = await saveHostedDeck({
    deck: draft,
    serverBase: "",
    hostConnected,
    putDeck,
    callSaveTool: (d) => app.callServerTool({ name: "save_deck", arguments: { deck: d, clientId } }) as Promise<ToolResultLike>,
  });
  if (!result.deckId) throw new Error(recoveryCopy.failed);
  return result.deck ?? { ...draft, id: result.deckId, revision: result.revision };
}

recoveryButton.addEventListener("click", () => {
  const oldId = unavailableDeckId;
  recoveryButton.disabled = true;
  void queueSave(async () => {
    if (!oldId || editor.deck.id !== oldId) return;
    const sent = editor.getDeck();
    const created = await createFromCurrentEdits(sent);
    if (editor.deck.id !== oldId) return;
    // Keep the live editor and its undo history; only move it onto the new ID.
    editor.adoptId(created.id!);
    editor.deck.revision = created.revision;
    lastSyncedRevision = 0;
    lastSyncedUpdatedAt = "";
    if (standalone) rememberDeckId(created.id!);
    watchDeck(created);
    markSaved(sent);
    layoutState = editor.isFlattening || created.layoutState === "provisional" ? "provisional" : "ready";
    void syncModelContext(created, layoutState);
    setStatus(recoveryCopy.saved);
  }).catch(() => {
    recoveryMessage.textContent = recoveryCopy.failed;
  }).finally(() => {
    recoveryButton.disabled = false;
  });
});

async function save() {
  if (unavailableDeckId && editor.deck.id === unavailableDeckId) {
    recoveryButton.focus();
    return;
  }
  editor.status = "Saving…";
  editor.render();
  if (standalone) {
    await saveStandalone();
  } else {
    await saveHosted();
    if (!unavailableDeckId) editor.status = "Saved";
  }
  editor.render();
}

/** Reset is local: a blank deck under the same id, nothing else is touched. */
async function reset() {
  hostedDeckLoaded = true;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  hideHostedOverlay();
  const id = editor.getDeck().id;
  const blank = emptyDeck("Untitled page");
  blank.slides = [emptySlide("Page 1")];
  blank.id = id;
  layoutState = "ready";
  dirtyComponentIds.clear();
  editor.setDeck(blank, "Blank page");
  await save();
}

async function copyHtml() {
  await navigator.clipboard.writeText(editor.exportHtml());
  editor.status = "Copied";
}

function downloadFilename(): string {
  return `${fileSlug(editor.getDeck().title)}.html`;
}

function downloadBlob() {
  const html = editor.exportHtml();
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = downloadFilename();
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Ask the server for a one-off download link for exactly this deck. */
async function snapshotUrl(): Promise<string> {
  const response = await fetch(`${serverBase}/api/snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(deckForSave()),
  });
  if (!response.ok) throw new Error("Couldn't prepare your download");
  const { url } = (await response.json()) as { url: string };
  return url;
}

async function downloadHtml() {
  editor.status = "Preparing download…";
  editor.render();

  if (standalone) {
    try {
      await saveStandalone();
    } catch {
      // still download the local deck
    }
    downloadBlob();
    editor.status = "Downloaded";
    return;
  }

  // Hosted: the sandbox iframe has no allow-downloads, so <a download> is a
  // no-op. The snapshot carries the exact deck on screen, so the download
  // never waits on (or fails with) the save; that runs alongside.
  void saveHosted().catch(() => {
    /* surfaced on explicit Save */
  });
  let url = "";
  if (serverBase) {
    try {
      url = await snapshotUrl();
    } catch {
      setStatus("Couldn't prepare your download · ask the assistant for the file");
      return;
    }
  }
  if (!url) {
    // Server did not tell us where it lives; last resort is the blob.
    downloadBlob();
    setStatus("Download started (if your browser allows it)");
    return;
  }
  const { isError } = await app.openLink({ url });
  setStatus(
    isError
      ? "Download was blocked here · ask the assistant for the file"
      : "Download opened in a new tab",
  );
}

/**
 * PowerPoint is built on the server (native shapes + animations) from the
 * exact deck on screen, so both standalone and hosted go through a snapshot.
 */
async function downloadPptx() {
  editor.status = "Building PowerPoint…";
  editor.render();
  if (!serverBase) {
    setStatus("Can't prepare PowerPoint right now · ask the assistant for the file");
    return;
  }
  void (standalone ? saveStandalone() : saveHosted()).catch(() => {
    /* surfaced on explicit Save */
  });
  let url: string;
  try {
    url = `${await snapshotUrl()}.pptx`;
  } catch {
    setStatus("Couldn't prepare PowerPoint · ask the assistant for the file");
    return;
  }
  if (standalone) {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setStatus("Downloaded PowerPoint");
    return;
  }
  const { isError } = await app.openLink({ url });
  setStatus(
    isError
      ? "Download was blocked here · ask the assistant for the PowerPoint file"
      : "PowerPoint opened in a new tab",
  );
}

/**
 * PDF is rendered on the server via headless Chromium from the exact deck on
 * screen, so both standalone and hosted go through a snapshot.
 */
async function downloadPdf() {
  editor.status = "Building PDF…";
  editor.render();
  if (!serverBase) {
    setStatus("Can't prepare PDF right now · ask the assistant for the file");
    return;
  }
  void (standalone ? saveStandalone() : saveHosted()).catch(() => {
    /* surfaced on explicit Save */
  });
  let url: string;
  try {
    url = `${await snapshotUrl()}.pdf`;
  } catch {
    setStatus("Couldn't prepare PDF · ask the assistant for the file");
    return;
  }
  if (standalone) {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setStatus("Downloaded PDF");
    return;
  }
  const { isError } = await app.openLink({ url });
  setStatus(
    isError
      ? "Download was blocked here · ask the assistant for the PDF file"
      : "PDF opened in a new tab",
  );
}

document.getElementById("pptx-btn")!.addEventListener("click", () => {
  void downloadPptx().catch(() => setStatus("PowerPoint export failed"));
});
document.getElementById("pdf-btn")!.addEventListener("click", () => {
  void downloadPdf().catch(() => setStatus("PDF export failed"));
});
document.getElementById("save-btn")!.addEventListener("click", () => {
  void save().catch(error => {
    if (error instanceof CanvasUnavailableError && !recoveryBanner.hidden) recoveryButton.focus();
    else setStatus("Couldn't save changes");
  });
});
document.getElementById("reset-btn")!.addEventListener("click", () => {
  void reset().catch(() => setStatus("Couldn't clear page"));
});
document.getElementById("copy-btn")!.addEventListener("click", () => {
  void copyHtml().catch(() => setStatus("Couldn't copy"));
});
document.getElementById("download-btn")!.addEventListener("click", () => {
  void downloadHtml().catch(() => setStatus("Download failed"));
});
document.getElementById("play-btn")!.addEventListener("click", () => editor.playAnimations());
document.getElementById("present-btn")!.addEventListener("click", () => editor.present());

/**
 * Presenting from the chat card or the side panel: ask the host for its full
 * screen surface for the duration, and hand the previous one back afterwards.
 */
let modeBeforePresenting: Exclude<Mode, "standalone"> | null = null;
let presentModeRequest: Promise<void> = Promise.resolve();
editor.onPresentStart = () => {
  if (standalone || mode === "fullscreen" || mode === "standalone") return;
  modeBeforePresenting = mode;
  presentModeRequest = app
    .requestDisplayMode({ mode: "fullscreen" })
    .then((result) => setMode(result.mode))
    .catch(() => {
      /* host keeps the current surface; the presentation fills that */
    });
};
editor.onPresentEnd = () => {
  const previous = modeBeforePresenting;
  modeBeforePresenting = null;
  if (!previous) return;
  // Wait for the host's answer first: a quick Esc must not leave it full screen.
  void presentModeRequest.then(() => {
    if (mode === previous || editor.presenting) return;
    return app
      .requestDisplayMode({ mode: previous })
      .then((result) => setMode(result.mode))
      .catch(() => undefined);
  });
};

function applyLoadedHostedDeck(deck: Deck, statusLabel = "Ready") {
  hostedDeckLoaded = true;
  if (deck.id) lastRecoverableDeckId = deck.id;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  hideHostedOverlay();
  if (deck.id && deck.id === activeStreamId && (deck.revision ?? 1) <= lastSyncedRevision) return;

  const provisional = needsFlatten(deck);
  dirtyComponentIds.clear();
  recordDeckVersion(deck);

  if (provisional) {
    layoutState = "provisional";
    // Publish minimal provisional context first (never advertising dead pre-flatten IDs).
    void syncModelContext(deck, "provisional");
    editor.setDeck(deck, "Preparing page…");
    watchDeck(deck);
    return;
  }

  layoutState = "ready";
  editor.setDeck(deck, statusLabel);
  watchDeck(deck);
  void syncModelContext(deck, "ready");
}

async function retryRecoverDeck(deckId: string, deckUrl?: string) {
  lastRecoverableDeckId = deckId;
  if (deckUrl) lastRecoverableDeckUrl = deckUrl;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  showHostedOverlay({
    title: "Opening your page…",
    detail: "Trying to load your document again",
    spinning: true,
    showRetry: false,
    showStartBlank: false,
  });
  const outcome = await resolveHostedDeckFromToolResult({
    result: { structuredContent: { deckId, ...(deckUrl ? { deckUrl } : {}) } },
    serverBase,
    hostConnected,
    fallbackDeckId: deckId,
    fetchDeckById,
    callReadCanvasTool,
  });
  if (outcome.status === "loaded") {
    applyLoadedHostedDeck(outcome.deck, "Ready");
    return;
  }
  showHostedOverlay({
    title: "Couldn't open your page yet",
    detail: "Try again in a moment, or start with a blank page.",
    spinning: false,
    showRetry: true,
    showStartBlank: true,
  });
}

hostedRetryBtn?.addEventListener("click", () => {
  if (!lastRecoverableDeckId) return;
  void retryRecoverDeck(lastRecoverableDeckId, lastRecoverableDeckUrl);
});

function toolResultFingerprint(result: ToolResultLike): string {
  const deckId = deckIdFromToolResult(result) ?? "";
  const structured = result.structuredContent as { revision?: unknown; deck?: { revision?: unknown } } | undefined;
  const rev = structured?.revision ?? structured?.deck?.revision ?? "";
  const firstText = result.content?.find((p) => p.type === "text" && typeof p.text === "string")?.text?.slice(0, 120) ?? "";
  return `${result.isError ? "err" : "ok"}|${deckId}|${String(rev)}|${firstText}`;
}

async function handleToolResult(result: ToolResultLike) {
  const key = toolResultFingerprint(result);
  const now = Date.now();
  if (key && key === lastToolResultKey && now - lastToolResultAt < 1500) {
    return;
  }
  lastToolResultKey = key;
  lastToolResultAt = now;

  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;

  const detectedId = deckIdFromToolResult(result) ?? pendingToolDeckId;
  const detectedUrl = deckUrlFromToolResult(result) ?? undefined;
  if (detectedId) lastRecoverableDeckId = detectedId;
  if (detectedUrl) lastRecoverableDeckUrl = detectedUrl;

  const outcome = await resolveHostedDeckFromToolResult({
    result,
    serverBase,
    hostConnected,
    fallbackDeckId: pendingToolDeckId ?? lastRecoverableDeckId,
    fetchDeckById,
    callReadCanvasTool,
  });
  if (outcome.status === "loaded") {
    applyLoadedHostedDeck(outcome.deck, "Ready");
    return;
  }
  if (outcome.deckId) lastRecoverableDeckId = outcome.deckId;
  if (outcome.status === "missing" && outcome.deckUrl) lastRecoverableDeckUrl = outcome.deckUrl;

  if (!hostedDeckLoaded) {
    if (outcome.status === "error") {
      showHostedOverlay({
        title: "Couldn't open this page",
        detail: "Ask the assistant to try again, or start with a blank page.",
        spinning: false,
        showRetry: Boolean(lastRecoverableDeckId),
        showStartBlank: true,
      });
    } else {
      showHostedOverlay({
        title: "Couldn't open your page yet",
        detail: lastRecoverableDeckId
          ? "Try opening it again, or start with a blank page."
          : "Ask the assistant to open your document again, or start with a blank page.",
        spinning: false,
        showRetry: Boolean(lastRecoverableDeckId),
        showStartBlank: true,
      });
    }
  }
}

app.onhostcontextchanged = (context) => {
  if (context.displayMode) setMode(context.displayMode);
  if (context.theme) {
    hostTheme = context.theme;
    applyTheme();
  }
};

function handleToolInputArgs(args: Record<string, unknown> | undefined) {
  if (!args || hostedDeckLoaded) return;
  if (typeof args.deckId === "string" && args.deckId.trim()) {
    pendingToolDeckId = args.deckId.trim();
    lastRecoverableDeckId = pendingToolDeckId;
  }
  if (typeof args.title === "string" && args.title.trim()) {
    showHostedOverlay({
      title: `Opening “${args.title.trim()}”…`,
      detail: "Getting everything ready for you",
      spinning: true,
      showRetry: false,
      showStartBlank: false,
    });
  }
}

app.ontoolinputpartial = (params) => {
  handleToolInputArgs(params.arguments);
};

app.ontoolinput = (params) => {
  handleToolInputArgs(params.arguments);
};

app.ontoolresult = (result) => {
  void handleToolResult(result as ToolResultLike);
};

app.onerror = () => {
  // Handled gracefully via overlay / retry fallback; never crash hosted UI.
};

// Raw JSON-RPC postMessage safety fallback in case a host delivers
// ui/notifications/tool-result or tool-input in a shape the SDK drops.
if (!standalone) {
  window.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as
      | { jsonrpc?: string; method?: string; params?: Record<string, unknown> }
      | null
      | undefined;
    if (!data || typeof data !== "object" || data.jsonrpc !== "2.0" || typeof data.method !== "string") {
      return;
    }
    if (data.method === "ui/notifications/tool-input" || data.method === "ui/notifications/tool-input-partial") {
      const args = (data.params?.arguments as Record<string, unknown> | undefined) ?? undefined;
      handleToolInputArgs(args);
      return;
    }
    if (data.method === "ui/notifications/tool-result" && data.params) {
      void handleToolResult(data.params as ToolResultLike);
    }
  });
}

app.ontoolcancelled = () => {
  if (hostedDeckLoaded) return;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  showHostedOverlay({
    title: "Opening was cancelled",
    detail: "Ask the assistant to open your document again, or start with a blank page.",
    spinning: false,
    showRetry: Boolean(lastRecoverableDeckId),
    showStartBlank: true,
  });
};

// Immediate post-flatten save. The canvas only becomes "ready" for the assistant once the
// measured layers are stored; if that save fails it stays provisional and is retried.
let flattenRetryTimer: number | undefined;
let flattenRetryAttempt = 0;
const MAX_FLATTEN_RETRIES = 5;

function scheduleFlattenRetry() {
  if (unavailableDeckId || flattenRetryAttempt >= MAX_FLATTEN_RETRIES) return;
  flattenRetryAttempt += 1;
  window.clearTimeout(flattenRetryTimer);
  flattenRetryTimer = window.setTimeout(() => {
    flattenRetryTimer = undefined;
    if (needsFlatten(editor.deck) || editor.isFlattening) return;
    void saveHosted()
      .then(() => {
        flattenRetryAttempt = 0;
      })
      .catch(() => scheduleFlattenRetry());
  }, 2000 * flattenRetryAttempt);
}

editor.onFlattenComplete = (flattened) => {
  if (!standalone && !hostedDeckLoaded) return;
  window.clearTimeout(autosave);
  autosave = undefined;
  window.clearTimeout(flattenRetryTimer);
  flattenRetryAttempt = 0;
  const run = standalone ? saveStandalone() : saveHosted();
  void run
    .then(() => {
      if (standalone) layoutState = "ready";
    })
    .catch(() => {
      layoutState = "provisional";
      if (standalone) return;
      void syncModelContext(flattened, "provisional");
      scheduleFlattenRetry();
    });
};

// Autosave, debounced, so a closed tab or a "give me the file" in chat never
// sees stale slides.
let autosave: number | undefined;
editor.onChange = (changedDeck) => {
  if (!standalone && !hostedDeckLoaded) return;
  if (lastSyncedDeck) {
    for (const id of diffDirtyComponentIds(lastSyncedDeck, changedDeck)) {
      dirtyComponentIds.add(id);
    }
  }
  scheduleAutosave(800);
};

async function start() {
  if (standalone) {
    await loadStandalone();
    return;
  }
  editor.status = "Opening…";
  await app.connect();
  hostConnected = true;
  const context = app.getHostContext();
  setMode(context?.displayMode ?? "inline");
  if (context?.theme) {
    hostTheme = context.theme;
    applyTheme();
  }
  // The host shows a loader until the first size report. Inline it also sizes
  // the card from it; side panel and full screen own their size.
  void app.sendSizeChanged({
    width: window.innerWidth,
    height: mode === "inline" ? INLINE_HEIGHT : window.innerHeight,
  });

  if (!hostedDeckLoaded) {
    hostedWaitTimer = window.setTimeout(async () => {
      hostedWaitTimer = undefined;
      if (hostedDeckLoaded) return;
      if (pendingToolDeckId) {
        const fetched = await fetchDeckById(pendingToolDeckId);
        if (fetched && !hostedDeckLoaded) {
          applyLoadedHostedDeck(fetched, "Ready");
          return;
        }
      }
      if (!hostedDeckLoaded) {
        showHostedOverlay({
          title: "Still waiting for your page…",
          detail: "If nothing appears, try again or start with a blank page.",
          spinning: true,
          showRetry: Boolean(lastRecoverableDeckId),
          showStartBlank: true,
        });
      }
    }, 12_000);
  }
}

void start().catch(() => {
  if (!standalone && !hostedDeckLoaded) {
    showHostedOverlay({
      title: "Couldn't open the editor",
      detail: "Try refreshing, or start with a blank page.",
      spinning: false,
      showStartBlank: true,
    });
  }
  setStatus("Couldn't open the editor");
});
