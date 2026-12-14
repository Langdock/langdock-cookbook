import { App } from "@modelcontextprotocol/ext-apps";
import { SlideEditor } from "./editor.ts";
import { getCustomFontUrls } from "./fonts.ts";
import {
  createInitialEditorDeck,
  deckIdFromToolResult,
  deckUrlFromToolResult,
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

/**
 * Keep the MCP host's model context informed of the user's latest canvas
 * state so follow-up chat turns know the active `deckId`, `revision`, `mode`,
 * layer breakdown, and HTML even before `read_canvas` is called.
 */
async function syncModelContext(deck: Deck) {
  if (standalone || !hostConnected || !deck.id) return;
  try {
    const html = editor.exportHtml();
    const includeFullHtml = html.length <= 30_000;
    const slideLines = deck.slides.map((slide, sIdx) => {
      const items = slide.components
        .slice(0, 25)
        .map((c) => {
          let preview: string;
          if (c.type === "text" || c.type === "input") {
            preview = JSON.stringify((c.text ?? "").slice(0, 80));
          } else if (c.type === "arrow") {
            const x1 = Math.round(c.x1 ?? c.x);
            const y1 = Math.round(c.y1 ?? c.y + c.height / 2);
            const x2 = Math.round(c.x2 ?? c.x + c.width);
            const y2 = Math.round(c.y2 ?? c.y + c.height / 2);
            const label = c.text ? `, label=${JSON.stringify(c.text.slice(0, 60))}` : "";
            preview = `arrow(${x1},${y1} -> ${x2},${y2}, style=${c.arrowStyle ?? "straight"}${label})`;
          } else {
            preview = c.type;
          }
          return `  - [${c.type}] ${c.name} @(${Math.round(c.x)},${Math.round(c.y)}) ${Math.round(c.width)}x${Math.round(c.height)}: ${preview}`;
        })
        .join("\n");
      return `Page ${sIdx + 1}: ${slide.name} (${slide.components.length} layers)\n${items}`;
    });

    const summaryText = [
      `Active Canvas State (deckId: ${deck.id})`,
      `Title: ${deck.title} | Mode: ${deck.mode ?? "free"} | Revision: ${deck.revision ?? 1} | Source: ${deck.source}`,
      `Use read_canvas(deckId: "${deck.id}") to inspect layers and patch_canvas(deckId: "${deck.id}", expectedRevision: ${deck.revision ?? 1}, ops: [...]) to update this canvas in place without opening a duplicate card.`,
      ...slideLines,
      includeFullHtml ? `\nCurrent HTML:\n${html}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    await app.updateModelContext({
      content: [{ type: "text", text: summaryText }],
      structuredContent: {
        deckId: deck.id,
        title: deck.title,
        mode: deck.mode ?? "free",
        revision: deck.revision ?? 1,
        source: deck.source,
        updatedAt: deck.updatedAt,
      },
    });
  } catch {
    // Host may not advertise updateModelContext capability; safe to ignore.
  }
}

/**
 * Live subscription to server-side deck updates (`update_canvas` or in-place
 * `open_slide_canvas`). Uses Server-Sent Events on `/api/decks/:id/events`
 * with a lightweight poll fallback if SSE is blocked or disconnects.
 */
let activeStreamId: string | null = null;
let eventSource: EventSource | null = null;
let pollTimer: number | undefined;
let lastSyncedRevision = 0;
let lastSyncedUpdatedAt = "";
let pendingRemoteDeck: Deck | null = null;

function recordDeckVersion(deck: Deck) {
  if (typeof deck.revision === "number" && deck.revision > lastSyncedRevision) {
    lastSyncedRevision = deck.revision;
  }
  if (deck.updatedAt && deck.updatedAt > lastSyncedUpdatedAt) {
    lastSyncedUpdatedAt = deck.updatedAt;
  }
}

function applyRemoteDeck(incoming: Deck) {
  hostedDeckLoaded = true;
  window.clearTimeout(hostedWaitTimer);
  hostedWaitTimer = undefined;
  hideHostedOverlay();
  recordDeckVersion(incoming);
  window.clearTimeout(autosave);
  autosave = undefined;
  const label = incoming.source === "agent" ? "Updated by assistant" : "Synced";
  editor.setDeck(incoming, label);
  void syncModelContext(incoming);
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
    if (inflight || autosave !== undefined) {
      if (remote.source === "agent") {
        pendingRemoteDeck = remote;
      }
      return;
    }
    applyRemoteDeck(remote);
  } catch {
    // transient network error
  }
}

function watchDeck(deck: Deck) {
  const deckId = deck.id;
  if (deckId && activeStreamId && deckId !== activeStreamId) {
    lastSyncedRevision = 0;
    lastSyncedUpdatedAt = "";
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
            deckId?: string;
            revision?: number;
            updatedAt?: string;
            source?: string;
            deck?: Deck;
          };
          if (payload.deckId && payload.deckId !== activeStreamId) return;
          const rev = payload.revision ?? 0;
          const isNewer =
            rev > lastSyncedRevision ||
            (rev === lastSyncedRevision &&
              Boolean(payload.updatedAt && payload.updatedAt > lastSyncedUpdatedAt) &&
              payload.source === "agent");
          if (!isNewer) return;

          if (payload.deck) {
            if ((inflight || autosave !== undefined) && payload.source !== "agent") {
              recordDeckVersion(payload.deck);
              return;
            }
            if (inflight) {
              pendingRemoteDeck = payload.deck;
              return;
            }
            applyRemoteDeck(payload.deck);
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
  editor.setDeck(deck, deckSummary(deck));
  watchDeck(deck);
}

/** What we send over the wire: the raw import is only needed until flattened. */
function deckForSave(): Deck {
  const { rawHtml: _rawHtml, ...deck } = editor.getDeck();
  return deck as Deck;
}

/**
 * Write the deck straight to our server (no host in between).
 *
 * Saves are serialised: one request in flight, the newest deck queued behind
 * it. Two overlapping PUTs of a multi-megabyte deck could otherwise finish in
 * the wrong order and leave an older state on the server. A stuck request is
 * abandoned after 45 s so the UI never sits on "Saving…" forever.
 */
let inflight: Promise<Deck> | null = null;
let queued: Deck | null = null;

function putDeck(deck: Deck): Promise<Deck> {
  if (inflight) {
    queued = deck;
    return inflight.then(() => (queued === deck ? putDeck(deck) : queued ? putDeck(queued) : deck));
  }
  inflight = (async () => {
    try {
      const response = await fetch(`${serverBase}/api/decks/${encodeURIComponent(deck.id!)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(deck),
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Save failed (${response.status})`);
      }
      const saved = (await response.json()) as Deck;
      recordDeckVersion(saved);
      editor.deck.revision = saved.revision;
      return saved;
    } finally {
      inflight = null;
      if (queued === deck) queued = null;
      if (!queued && pendingRemoteDeck) {
        const nextRemote = pendingRemoteDeck;
        pendingRemoteDeck = null;
        if (nextRemote.id === activeStreamId && (nextRemote.revision ?? 1) > lastSyncedRevision) applyRemoteDeck(nextRemote);
      }
    }
  })();
  return inflight;
}

async function saveStandalone() {
  const deck = deckForSave();
  if (!deck.id) {
    const created = await createStandaloneDeck({});
    deck.id = created.id;
    editor.adoptId(created.id!);
  }
  const saved = await putDeck(deck);
  editor.adoptId(saved.id!);
  rememberDeckId(saved.id!);
  watchDeck(saved);
  editor.status = `Saved ${saved.updatedAt}`;
}

/**
 * Hosted save. Preferred path is a direct PUT to our server: the MCP route
 * goes through the host's API, and some MCP hosts reject tool inputs above 1 MB
 * ("Input too large"), which any deck with inline images exceeds. If direct PUT
 * fails (or we do not know our own URL), falls back to the `save_deck` MCP tool.
 * Only the id/revision are taken from the response: the editor keeps its own state.
 */
async function saveHosted() {
  const deck = deckForSave();
  const { deck: saved, deckId: savedId, revision: savedRevision } = await saveHostedDeck({
    deck,
    serverBase,
    hostConnected,
    putDeck,
    callSaveTool: (d) => app.callServerTool({ name: "save_deck", arguments: { deck: d } }) as Promise<ToolResultLike>,
  });
  const effectiveId = saved?.id ?? savedId;
  if (effectiveId) {
    const effectiveDeck: Deck = saved ?? {
      ...deck,
      id: effectiveId,
      revision: savedRevision ?? deck.revision,
    };
    recordDeckVersion(effectiveDeck);
    editor.adoptId(effectiveId);
    if (effectiveDeck.revision) editor.deck.revision = effectiveDeck.revision;
    watchDeck(effectiveDeck);
    void syncModelContext(effectiveDeck);
  }
}

async function save() {
  editor.status = "Saving…";
  editor.render();
  if (standalone) {
    await saveStandalone();
  } else {
    await saveHosted();
    editor.status = "Saved";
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
  void save().catch(() => setStatus("Couldn't save changes"));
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
 * (The presenter also tries the browser's own full screen; a sandboxed host
 * frame usually refuses that, so this is what makes the slide big there.)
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
  editor.setDeck(deck, statusLabel);
  watchDeck(deck);
  void syncModelContext(deck);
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
    callReadCanvasTool: (id) =>
      app.callServerTool({ name: "read_canvas", arguments: { deckId: id, includeDeck: true } }) as Promise<ToolResultLike>,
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
    callReadCanvasTool: (deckId) =>
      app.callServerTool({ name: "read_canvas", arguments: { deckId, includeDeck: true } }) as Promise<ToolResultLike>,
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

// Autosave, debounced, so a closed tab or a "give me the file" in chat never
// sees stale slides.
let autosave: number | undefined;
editor.onChange = () => {
  if (!standalone && !hostedDeckLoaded) return;
  window.clearTimeout(autosave);
  autosave = window.setTimeout(() => {
    autosave = undefined;
    const run = standalone ? saveStandalone() : saveHosted();
    void run.catch(() => {
      /* surfaced on explicit Save */
    });
  }, 800);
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
