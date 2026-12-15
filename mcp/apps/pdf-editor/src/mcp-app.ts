import { assembleFile, type FileChunk } from "./hydration.ts";
import { App } from "@modelcontextprotocol/ext-apps";
import type { AssetEditor } from "./asset-editor.ts";
import type { AssetDoc } from "./asset/types.ts";
import { closeContextMenu } from "./context-menu.ts";
import { openFormsModal, openOcrModal, renderRedactedDocPngs } from "./doc-dialogs.ts";
import { type DocAction, PdfEditor, type Tool } from "./editor.ts";
import {
  type Baseline,
  buildModelContext,
  captureBaseline,
  describeChanges,
  ModelContextGuard,
  type ModelContextPayload,
} from "./model-context.ts";
import type { PdfFormFieldInfo } from "./pdf-forms.ts";
import {
  EditingQueue,
  MAX_CONFLICT_RETRIES,
  mergePdfDocsThreeWay,
  pdfDocsEditableEqual,
  runWithConflictRetry,
  type SaveAttemptResult,
  SYNC_COPY,
} from "./sync-merge.ts";
import type { Component, PdfDoc } from "./types.ts";
import { emptyDoc } from "./types.ts";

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
const clientId = crypto.randomUUID();
const app = new App({ name: "PDF editor", version: "0.1.0" }, {}, { autoResize: false });
const appRoot = document.getElementById("app")!;
const designRoot = document.getElementById("design-app")!;
const editor = new PdfEditor(appRoot, emptyDoc(), { serverBase });
if (standalone) (window as unknown as { __editor?: PdfEditor }).__editor = editor;

const TOUCHUP_POLL_CONNECTED_MS = 5000;
const TOUCHUP_POLL_DISCONNECTED_MS = 1500;
const TOUCHUP_RETRY_DELAY_MS = 3000;

/**
 * Three hosted surfaces (MCP Apps display modes) plus the standalone page:
 * - inline: the chat card. Pages only: canvas + filmstrip, no panels.
 * - pip: the chat side panel. Panels start minimised and can be expanded;
 *   Full screen is one click away.
 * - fullscreen / standalone: the full editor, panels adapt to width.
 */
type Mode = "inline" | "pip" | "fullscreen" | "standalone";
const INLINE_HEIGHT = 600;
let mode: Mode = standalone ? "standalone" : "inline";
let panelsOpen = false;
let railExpanded = false;
let propsOpen = false;
let lastGridKey = "";

const KIND_LABELS: Record<string, string> = {
  text: "Text",
  signature: "Signature",
  image: "Image",
  highlight: "Highlight",
  whiteout: "Whiteout",
  rect: "Rectangle",
  arrow: "Arrow",
  pen: "Drawing",
  stamp: "Stamp",
};

const TOOL_LABELS: Partial<Record<Tool, string>> = {
  pen: "Pen settings",
  arrow: "Arrow settings",
  text: "Text settings",
  edittext: "Edit text",
  rect: "Rectangle settings",
  highlight: "Highlight settings",
  whiteout: "Whiteout settings",
  image: "Image settings",
  sign: "Signature",
  stamp: "Stamp settings",
};

let propsLabel = "Page 1";
let propsSelected = false;

function syncPropsToggleMeta() {
  const toggleBtn = document.getElementById("props-toggle");
  const toggleLabel = document.getElementById("props-toggle-label");
  const drawerTitle = document.getElementById("props-drawer-title");
  if (toggleLabel) toggleLabel.textContent = propsLabel;
  if (drawerTitle) drawerTitle.textContent = propsLabel;
  if (toggleBtn) {
    toggleBtn.dataset.selected = propsSelected ? "1" : "0";
    const verb = propsOpen ? "Close" : "Open";
    const tip = propsSelected ? `${verb} ${propsLabel} properties` : `${verb} ${propsLabel} inspector`;
    toggleBtn.title = tip;
    toggleBtn.setAttribute("aria-label", tip);
  }
}

function updateSelectionLabels(selected: Component | undefined, pageIndex: number, tool: Tool = "select") {
  const kind = selected ? (selected.role ?? selected.type) : "";
  propsSelected = Boolean(selected);
  propsLabel = selected
    ? (KIND_LABELS[kind] ?? kind)
    : tool !== "select"
      ? (TOOL_LABELS[tool] ?? `Page ${pageIndex + 1}`)
      : `Page ${pageIndex + 1}`;
  syncPropsToggleMeta();
  if (surface === "touchup") shareChanges();
}

editor.onSelectionChange = updateSelectionLabels;
editor.onOpenProps = () => {
  if (mode === "inline" && !panelsOpen) {
    panelsOpen = true;
    applyLayout();
  }
  if (appRoot.dataset.props === "drawer") {
    propsOpen = true;
    if (window.innerWidth < 520) railExpanded = false;
    syncDrawerState();
  }
};

function syncDrawerState() {
  appRoot.dataset.railOpen = railExpanded ? "1" : "0";
  appRoot.dataset.propsOpen = propsOpen ? "1" : "0";
  const railToggle = document.getElementById("rail-toggle");
  if (railToggle) {
    railToggle.setAttribute("aria-expanded", String(railExpanded));
    const tip = railExpanded ? "Collapse tools" : "Expand tools";
    railToggle.title = tip;
    railToggle.setAttribute("aria-label", tip);
    railToggle.dataset.tip = tip;
  }
  const propsToggle = document.getElementById("props-toggle");
  if (propsToggle) propsToggle.setAttribute("aria-expanded", String(propsOpen));
  syncPropsToggleMeta();
  const panelsBtn = document.getElementById("panels-btn")!;
  panelsBtn.setAttribute("aria-pressed", String(panelsOpen));
  const panelsLabel = panelsOpen ? "Done" : "Edit";
  panelsBtn.title = panelsLabel;
  panelsBtn.setAttribute("aria-label", panelsLabel);
  const panelsText = panelsBtn.querySelector(".panels-label");
  if (panelsText) panelsText.textContent = panelsLabel;
}

function applyLayout() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  let rail: "full" | "compact" | "hidden";
  let props: "full" | "drawer" | "hidden";
  if (mode === "inline" && !panelsOpen) {
    rail = "hidden";
    props = "hidden";
  } else if (width >= 900) {
    rail = "full";
    props = "full";
  } else {
    rail = "compact";
    props = "drawer";
  }
  if (rail !== "compact") railExpanded = false;
  if (props !== "drawer") propsOpen = false;
  appRoot.dataset.mode = mode;
  appRoot.dataset.panels = panelsOpen ? "1" : "0";
  appRoot.dataset.rail = rail;
  appRoot.dataset.props = props;
  appRoot.dataset.narrow = width < 900 ? "1" : "0";
  syncDrawerState();
  editor.wheelPans = mode !== "inline" || panelsOpen;
  const gridKey = `${mode}:${rail}:${props}:${width}x${height}`;
  if (gridKey !== lastGridKey) {
    lastGridKey = gridKey;
    editor.refit();
  }
  designRoot.dataset.mode = mode;
  designRoot.dataset.narrow = width < 900 ? "1" : "0";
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
 * Light/dark. Precedence: the user's toggle (remembered per browser), then
 * the host's theme, then the OS. Only the chrome changes; pages stay white.
 */
type Theme = "light" | "dark";
const THEME_KEY = "pdf-editor-theme";
const osTheme = window.matchMedia("(prefers-color-scheme: light)");
let hostTheme: Theme | undefined;

function storedTheme(): Theme | undefined {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" ? value : undefined;
  } catch {
    return undefined;
  }
}

function applyTheme() {
  const theme: Theme = storedTheme() ?? hostTheme ?? (osTheme.matches ? "light" : "dark");
  document.documentElement.dataset.theme = theme;
  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  for (const id of ["theme-btn", "design-theme-btn"]) {
    const button = document.getElementById(id)!;
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}

function toggleTheme() {
  const next: Theme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    hostTheme = next;
  }
  applyTheme();
}

osTheme.addEventListener("change", applyTheme);
applyTheme();

function setStatus(text: string) {
  editor.status = text;
  if (!editor.isBusyEditing()) editor.render();
}

// ---- Model context guard & sender (both modes, < 4 KB, base64-free) ----

const contextGuard = new ModelContextGuard();

function sendModelContext(payload: ModelContextPayload, extraNotes?: string[]) {
  if (standalone || !app.getHostCapabilities()?.updateModelContext) return;
  if (!payload.docId || !contextGuard.accepts(payload.mode, payload.docId)) return;
  const built = buildModelContext(payload, extraNotes);
  const dedupeKey = `${built.text}\n${JSON.stringify(built.structuredContent)}`;
  if (!contextGuard.shouldSend(payload.mode, payload.docId, dedupeKey)) return;
  void app
    .updateModelContext({
      content: [{ type: "text", text: built.text }],
      structuredContent: built.structuredContent,
    })
    .catch(() => {
      contextGuard.resetLastKey();
    });
}

// ---- App-only fallback hydration helpers ----

async function loadAssetViaTool(
  docId: string,
  includeBackground = true,
): Promise<{ doc: AssetDoc; background?: Uint8Array<ArrayBuffer> } | null> {
  if (standalone) return null;
  try {
    const load = async (offset: number) => {
      const result = await app.callServerTool({ name: "load_asset", arguments: { docId, includeBackground, offset } });
      if (result.isError) throw new Error(SYNC_COPY.couldNotOpen);
      return result.structuredContent as FileChunk & { doc?: AssetDoc };
    };
    const first = await load(0);
    if (!first.doc) return null;
    return {
      doc: first.doc,
      ...(first.backgroundBase64 ? { background: await assembleFile(first, load) } : {}),
    };
  } catch {
    return null;
  }
}

async function loadDocViaTool(docId: string): Promise<PdfDoc | null> {
  if (standalone) return null;
  try {
    return docFromToolResult(await app.callServerTool({ name: "load_doc", arguments: { docId } }));
  } catch {
    return null;
  }
}

async function loadDocFileViaTool(docId: string): Promise<Uint8Array<ArrayBuffer> | null> {
  if (standalone) return null;
  try {
    const load = async (offset: number) => {
      const result = await app.callServerTool({ name: "load_doc_file", arguments: { docId, offset } });
      if (result.isError) throw new Error(SYNC_COPY.couldNotOpen);
      return result.structuredContent as FileChunk;
    };
    return await assembleFile(await load(0), load);
  } catch {
    return null;
  }
}

async function fetchLatestTouchupDoc(docId: string): Promise<PdfDoc | null> {
  if (serverBase) {
    try {
      const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(docId)}`, { cache: "no-store" });
      if (response.ok) return (await response.json()) as PdfDoc;
    } catch {
      /* fall through to app-only transport */
    }
  }
  return await loadDocViaTool(docId);
}

async function loadTouchupSourceBytes(doc: PdfDoc): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!doc.id) return null;
  if (serverBase) {
    try {
      // The file is cacheable, but a merge or undo changes it under the same id.
      const stamp = encodeURIComponent(`${doc.version}:${doc.updatedAt ?? ""}`);
      const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/file?v=${stamp}`, { cache: "no-store" });
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
    } catch {
      /* fall through to app-only transport */
    }
  }
  return await loadDocFileViaTool(doc.id);
}

/**
 * Two surfaces share the widget: the overlay editor ("touch-up", #app) and the
 * pdfme Designer on an asset's blocks ("design", #design-app). A later tool
 * result may switch between them. The Designer code is only fetched, and its
 * module only evaluated, the first time a design-mode asset opens.
 */
type Surface = "touchup" | "design";
let surface: Surface = "touchup";
let assetEditor: Promise<AssetEditor> | undefined;

function showSurface(next: Surface) {
  closeContextMenu();
  if (next === surface) return;
  surface = next;
  contextGuard.clear();
  appRoot.hidden = next === "design";
  designRoot.hidden = next !== "design";
  if (next === "design") {
    disconnectTouchupSync();
    window.clearTimeout(autosave);
    autosave = undefined;
  } else {
    void assetEditor?.then((designer) => designer.close());
  }
  applyLayout();
}

function followDesignSwitch(docId: string, target: string) {
  if (surface !== "touchup" || editor.doc.id !== docId || !target || target === docId) return;
  if (editor.isBusyEditing() || touchupDirty) {
    setStatus("The layout view is ready. Finish or keep a copy of your changes first.");
    return;
  }
  ++hydration; // Ignore late host hydration of the source document.
  void openAsset(target).catch(() => undefined);
}

async function openAsset(docId: string) {
  closeContextMenu();
  showSurface("design");
  contextGuard.activate("design", docId);
  assetEditor ??= import("./asset-editor.ts").then(
    ({ AssetEditor }) =>
      new AssetEditor(designRoot, {
        serverBase,
        clientId,
        shareChanges: shareAssetChanges,
        openUrl,
        loadAsset: loadAssetViaTool,
        switchToTouchup: async (sourceId, target) => {
          const sequence = ++hydration;
          const doc = await fetchLatestTouchupDoc(target);
          if (!doc || sequence !== hydration || !contextGuard.accepts("design", sourceId)) return;
          baseline = captureBaseline(doc);
          await openDoc(doc, "Switched to touch-up view");
        },
      }),
  );
  await (await assetEditor).open(docId);
}

function shareAssetChanges(payload: ModelContextPayload) {
  sendModelContext(payload);
}

function docFromToolResult(result: { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown }): PdfDoc | null {
  const structured = result.structuredContent as { doc?: PdfDoc } | PdfDoc | undefined;
  if (structured && "pages" in structured) return structured as PdfDoc;
  if (structured && "doc" in structured && structured.doc) return structured.doc;
  return null;
}

const dismissedOcrDocs = new Set<string>();

function hideOcrBanner() {
  const banner = document.getElementById("ocr-banner");
  if (banner) banner.hidden = true;
}

async function checkScannedBanner(doc: PdfDoc) {
  if (!doc.hasSource || !doc.id || !serverBase || dismissedOcrDocs.has(doc.id)) return;
  try {
    const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/scanned`);
    if (!response.ok) return;
    const data = (await response.json()) as {
      available: boolean;
      languages: string[];
      scannedPages: number[];
    };
    if (editor.doc.id !== doc.id) return;
    if (!data.available || !data.scannedPages?.length || dismissedOcrDocs.has(doc.id)) return;
    const banner = document.getElementById("ocr-banner");
    const bannerText = document.getElementById("ocr-banner-text");
    if (!banner || !bannerText) return;
    const count = data.scannedPages.length;
    const total = doc.pages.length;
    bannerText.textContent =
      count === total
        ? total === 1
          ? "This page appears scanned (no searchable text)."
          : `All ${total} pages appear scanned (no searchable text).`
        : `${count} scanned page${count === 1 ? "" : "s"} detected (${data.scannedPages.join(", ")}).`;
    banner.hidden = false;
  } catch {
    /* ignore background scan check failures */
  }
}

// ---- Touch-Up live sync (SSE + adaptive fallback poll + 3-way merge + 409 retry) ----

let lastSyncedDoc: PdfDoc | null = null;
let touchupDirty = false;
let touchupSyncError: string | null = null;
const touchupSaveQueue = new EditingQueue(() => editor.isBusyEditing());
editor.onEditingFinished = () => touchupSaveQueue.idle();
let touchupEventSource: EventSource | undefined;
let touchupPoll: number | undefined;
let touchupChecking = false;
let touchupSseConnected = false;
let touchupSseDisconnected = false;

function scheduleTouchupPoll(intervalMs: number) {
  window.clearInterval(touchupPoll);
  touchupPoll = window.setInterval(() => void checkTouchupVersion(), intervalMs);
}

function disconnectTouchupSync() {
  pendingRemote = undefined;
  if (touchupEventSource) {
    touchupEventSource.close();
    touchupEventSource = undefined;
  }
  window.clearInterval(touchupPoll);
  touchupPoll = undefined;
  touchupSseConnected = false;
  touchupSseDisconnected = false;
}

function connectTouchupSync(docId: string) {
  disconnectTouchupSync();
  if (surface !== "touchup" || !docId) return;
  if (!serverBase || typeof EventSource === "undefined") {
    scheduleTouchupPoll(TOUCHUP_POLL_DISCONNECTED_MS);
    return;
  }
  scheduleTouchupPoll(TOUCHUP_POLL_DISCONNECTED_MS);
  try {
    const es = new EventSource(`${serverBase}/api/docs/${encodeURIComponent(docId)}/events?clientId=${encodeURIComponent(clientId)}`);
    touchupEventSource = es;
    es.onopen = () => {
      if (touchupEventSource !== es || surface !== "touchup" || editor.doc.id !== docId) return;
      const wasDisconnected = touchupSseDisconnected;
      touchupSseConnected = true;
      touchupSseDisconnected = false;
      scheduleTouchupPoll(TOUCHUP_POLL_CONNECTED_MS);
      if (wasDisconnected && !touchupDirty && !touchupSyncError) {
        setStatus(SYNC_COPY.reconnected);
      }
    };
    const receive = (event: MessageEvent) => {
      if (touchupEventSource !== es || surface !== "touchup" || editor.doc.id !== docId) return;
      try {
        const data = JSON.parse(String(event.data)) as { version?: number; clientId?: string; supersededBy?: string };
        if (data.supersededBy) return followDesignSwitch(docId, data.supersededBy);
        if (typeof data.version !== "number" || data.version <= editor.doc.version) return;
        if (data.clientId && data.clientId === clientId) return;
        void queueRemoteTouchup(docId, data.version).catch(() => undefined);
      } catch {
        // ignore malformed event frames
      }
    };
    es.onmessage = receive;
    es.addEventListener("switched", receive);
    es.addEventListener("gone", () => {
      if (touchupEventSource !== es) return;
      disconnectTouchupSync();
      touchupSyncError = SYNC_COPY.documentGone;
      setStatus(SYNC_COPY.documentGone);
    });
    es.onerror = () => {
      if (touchupEventSource !== es || surface !== "touchup" || editor.doc.id !== docId) return;
      if (touchupSseConnected) touchupSseDisconnected = true;
      touchupSseConnected = false;
      scheduleTouchupPoll(TOUCHUP_POLL_DISCONNECTED_MS);
    };
  } catch {
    scheduleTouchupPoll(TOUCHUP_POLL_DISCONNECTED_MS);
  }
}

async function applyRemoteTouchupDoc(remoteDoc: PdfDoc) {
  const prevBase = lastSyncedDoc ?? remoteDoc;
  const localDoc = editor.getDoc();
  const merged = mergePdfDocsThreeWay(prevBase, localDoc, remoteDoc, { preferLocalOnConflict: true });

  lastSyncedDoc = structuredClone(remoteDoc);
  touchupSyncError = null;
  touchupDirty = merged.hadLocalChanges;

  editor.applyRemoteDoc(merged.doc, {
    prevBase,
    remoteDoc,
    status: merged.hadLocalChanges ? SYNC_COPY.combinedChanges : SYNC_COPY.updatedFromAssistant,
  });

  if (remoteDoc.hasSource && (!editor.getSource() || merged.pageStructureChanged)) {
    const bytes = await loadTouchupSourceBytes(remoteDoc);
    if (bytes && surface === "touchup" && editor.doc.id === remoteDoc.id) {
      await editor.setSource(bytes, () => touchupSaveQueue.waitUntilIdle());
    }
  }
  shareChanges();
  return merged;
}

// Keep only the newest notification while the user is typing or dragging.
let pendingRemote: { docId: string; version: number; doc?: PdfDoc } | undefined;
async function queueRemoteTouchup(docId: string, version: number, doc?: PdfDoc) {
  if (surface !== "touchup" || editor.doc.id !== docId || version <= editor.doc.version) return;
  if (pendingRemote?.docId === docId) {
    if (version > pendingRemote.version || (version === pendingRemote.version && doc))
      pendingRemote = { docId, version, doc };
    return;
  }
  pendingRemote = { docId, version, doc };
  return touchupSaveQueue.run(async () => {
    if (pendingRemote?.docId !== docId) return;
    const notification = pendingRemote;
    pendingRemote = undefined;
    if (editor.doc.id !== docId || notification.version <= editor.doc.version) return;
    const remote = notification.doc ?? (await fetchLatestTouchupDoc(docId));
    await touchupSaveQueue.waitUntilIdle();
    if (!remote || surface !== "touchup" || editor.doc.id !== docId || remote.version <= editor.doc.version) return;
    const merged = await applyRemoteTouchupDoc(remote);
    if (merged.hadLocalChanges) scheduleTouchupAutosave(200);
  });
}

async function checkTouchupVersion() {
  if (surface !== "touchup" || !editor.doc.id || touchupChecking || document.hidden || editor.isBusyEditing()) return;
  touchupChecking = true;
  const docId = editor.doc.id;
  try {
    if (!serverBase) {
      const remoteDoc = await loadDocViaTool(docId);
      if (remoteDoc?.supersededBy) return followDesignSwitch(docId, remoteDoc.supersededBy);
      if (remoteDoc) await queueRemoteTouchup(docId, remoteDoc.version, remoteDoc);
      return;
    }
    const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(docId)}/version`, { cache: "no-store" });
    if (response.status === 404) {
      touchupSyncError = SYNC_COPY.documentGone;
      disconnectTouchupSync();
      setStatus(SYNC_COPY.documentGone);
      shareChanges();
      return;
    }
    if (!response.ok) return;
    const { version, lastEditedClientId, supersededBy } = (await response.json()) as PdfDoc;
    if (supersededBy) return followDesignSwitch(docId, supersededBy);
    if (lastEditedClientId === clientId || version <= editor.doc.version) return;
    await queueRemoteTouchup(docId, version);
  } catch {
    /* offline or restarting: next tick retries */
  } finally {
    touchupChecking = false;
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && surface === "touchup") void checkTouchupVersion();
});

/** Load a doc into the editor and fetch its original PDF for rendering. */
async function openDoc(doc: PdfDoc, status: string) {
  if (doc.supersededBy) return openAsset(doc.supersededBy);
  closeContextMenu();
  showSurface("touchup");
  hideOcrBanner();
  lastSyncedDoc = structuredClone(doc);
  touchupDirty = false;
  touchupSyncError = null;
  editor.setDoc(doc, status);
  if (doc.id) {
    contextGuard.activate("touchup", doc.id);
    connectTouchupSync(doc.id);
  } else {
    contextGuard.clear();
    disconnectTouchupSync();
  }
  if (!doc.hasSource || !doc.id) {
    await editor.setSource(null);
    shareChanges();
    return;
  }
  try {
    const bytes = await loadTouchupSourceBytes(doc);
    if (!bytes) {
      setStatus(SYNC_COPY.couldNotLoadPages);
      shareChanges();
      return;
    }
    if (surface !== "touchup" || editor.doc.id !== doc.id) return;
    await editor.setSource(bytes);
    editor.status = status;
    editor.render();
    shareChanges();
    void checkScannedBanner(doc);
  } catch {
    setStatus(SYNC_COPY.couldNotLoadPages);
    shareChanges();
  }
}

/** Standalone: the doc id lives in the URL so a reload keeps your work. */
function urlDocId(): string | null {
  return new URLSearchParams(location.search).get("doc");
}

function rememberDocId(id: string) {
  const params = new URLSearchParams(location.search);
  if (params.get("doc") === id) return;
  params.set("doc", id);
  history.replaceState(null, "", `${location.pathname}?${params}`);
}

async function createStandaloneDoc(body: Record<string, unknown>): Promise<PdfDoc> {
  const response = await fetch(`${serverBase}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Client-Id": clientId },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(SYNC_COPY.couldNotOpen);
  return (await response.json()) as PdfDoc;
}

async function loadStandalone() {
  const id = urlDocId();
  let doc: PdfDoc | null = null;
  if (id) {
    const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(id)}`);
    if (response.ok) doc = (await response.json()) as PdfDoc;
  }
  if (!doc) doc = await createStandaloneDoc({});
  rememberDocId(doc.id!);
  baseline = captureBaseline(doc);
  await openDoc(doc, doc.hasSource ? "Ready" : "Drop a PDF to open");
}

/** Standalone only: drop a PDF anywhere to open it. */
async function openDroppedPdf(file: File) {
  setStatus(`Opening ${file.name}…`);
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const doc = await createStandaloneDoc({ pdfBase64: base64, fileName: file.name });
  rememberDocId(doc.id!);
  baseline = captureBaseline(doc);
  await openDoc(doc, "Ready");
}

/** Single save attempt via direct HTTP PUT or app-only `save_doc` fallback. */
async function attemptSaveTouchupDoc(doc: PdfDoc): Promise<SaveAttemptResult<PdfDoc>> {
  if (serverBase && doc.id) {
    const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "X-Client-Id": clientId },
      body: JSON.stringify({ doc, baseVersion: doc.version, clientId }),
    });
    if (response.status === 409) {
      const payload = (await response.json().catch(() => null)) as { currentVersion?: number; doc?: PdfDoc } | null;
      const remoteDoc = payload?.doc ?? (await fetchLatestTouchupDoc(doc.id));
      if (!remoteDoc) throw new Error(SYNC_COPY.couldNotSave);
      return { kind: "conflict", currentVersion: payload?.currentVersion ?? remoteDoc.version, remoteDoc };
    }
    if (response.status === 404) {
      throw new Error(SYNC_COPY.documentGone);
    }
    if (!response.ok) {
      throw new Error(SYNC_COPY.couldNotSave);
    }
    return { kind: "saved", doc: (await response.json()) as PdfDoc };
  }

  const result = await app.callServerTool({
    name: "save_doc",
    arguments: { doc, baseVersion: doc.version, clientId },
  });
  if (result.isError) {
    const payload = result.structuredContent as { code?: string; currentVersion?: number; doc?: PdfDoc } | undefined;
    if (payload?.code === "version_conflict") {
      const remoteDoc = payload.doc ?? (doc.id ? await loadDocViaTool(doc.id) : null);
      if (remoteDoc) {
        return { kind: "conflict", currentVersion: payload.currentVersion ?? remoteDoc.version, remoteDoc };
      }
    }
    throw new Error(SYNC_COPY.couldNotSave);
  }
  const saved = result.structuredContent as { doc?: PdfDoc; version?: number } | undefined;
  if (!saved?.doc || saved.version !== saved.doc.version) throw new Error(SYNC_COPY.couldNotSave);
  return { kind: "saved", doc: saved.doc };
}

async function runTouchupSave(explicit: boolean): Promise<void> {
  if (surface !== "touchup") return;
  if (standalone && !editor.doc.id) {
    const created = await createStandaloneDoc({});
    editor.adoptId(created.id!);
    editor.adoptVersion(created.id!, created.version);
    lastSyncedDoc = structuredClone(created);
    rememberDocId(created.id!);
    contextGuard.activate("touchup", created.id!);
    connectTouchupSync(created.id!);
  }
  if (!explicit && lastSyncedDoc && pdfDocsEditableEqual(editor.doc, lastSyncedDoc)) {
    touchupDirty = false;
    return;
  }

  let combinedWithAssistant = false;
  let mergedCleanlyNoRetry = false;
  setStatus(SYNC_COPY.saving);

  const outcome = await runWithConflictRetry<PdfDoc>(
    async () => {
      await touchupSaveQueue.waitUntilIdle();
      const current = editor.getDoc();
      return await attemptSaveTouchupDoc(current);
    },
    async (remoteDoc) => {
      await touchupSaveQueue.waitUntilIdle();
      if (surface !== "touchup" || editor.doc.id !== remoteDoc.id || remoteDoc.version <= editor.doc.version)
        throw new Error(SYNC_COPY.couldNotSave);
      const merged = await applyRemoteTouchupDoc(remoteDoc);
      if (merged.hadLocalChanges) {
        combinedWithAssistant = true;
        return { retry: true };
      }
      mergedCleanlyNoRetry = true;
      return { retry: false };
    },
    MAX_CONFLICT_RETRIES,
  );

  if (mergedCleanlyNoRetry) {
    touchupDirty = false;
    touchupSyncError = null;
    shareChanges();
    return;
  }

  if (!outcome.ok) {
    touchupSyncError = SYNC_COPY.retryingSave;
    setStatus(SYNC_COPY.retryingSave);
    shareChanges();
    scheduleTouchupAutosave(TOUCHUP_RETRY_DELAY_MS);
    return;
  }

  const saved = outcome.doc;
  if (surface !== "touchup" || saved.id !== editor.doc.id || saved.version < (lastSyncedDoc?.version ?? 0)) return;
  if (saved.id) {
    editor.adoptVersion(saved.id, saved.version);
    if (standalone) rememberDocId(saved.id);
  }
  lastSyncedDoc = structuredClone(saved);
  touchupSyncError = null;
  touchupDirty = !pdfDocsEditableEqual(editor.doc, lastSyncedDoc);
  setStatus(combinedWithAssistant ? SYNC_COPY.combinedChanges : SYNC_COPY.saved);
  shareChanges();
  if (touchupDirty) scheduleTouchupAutosave(800);
}

function flushTouchupSave(options?: { explicit?: boolean }): Promise<void> {
  window.clearTimeout(autosave);
  autosave = undefined;
  const id = editor.doc.id;
  return touchupSaveQueue.run(async () => {
    if (id === editor.doc.id) await runTouchupSave(Boolean(options?.explicit));
  });
}

async function save() {
  try {
    await flushTouchupSave({ explicit: true });
  } catch (error) {
    const message = error instanceof Error && error.message === SYNC_COPY.documentGone ? SYNC_COPY.documentGone : SYNC_COPY.couldNotSave;
    touchupSyncError = message;
    setStatus(message);
    shareChanges();
  }
}

/** Revert is local: drop every edit, keep the pages as they came in. */
async function revert() {
  const doc = editor.getDoc();
  doc.pages = doc.pages.map((page) => ({ ...page, components: [] }));
  editor.setDoc(doc, "Edits removed");
  touchupDirty = true;
  await save();
  shareChanges();
}

/** Ask the server for a one-off download link for exactly this doc. */
async function snapshotUrl(): Promise<string> {
  const response = await fetch(`${serverBase}/api/snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(editor.getDoc()),
  });
  if (!response.ok) {
    throw new Error("Couldn't prepare the PDF right now");
  }
  const { url } = (await response.json()) as { url: string };
  return url;
}

async function downloadPdf() {
  editor.status = "Preparing PDF…";
  editor.render();
  if (!serverBase) {
    setStatus("Ask the chat for the file to download it");
    return;
  }
  // The PDF is assembled on the server (pdf-lib), so the download never
  // depends on the save finishing; that runs alongside.
  void flushTouchupSave().catch(() => {
    /* surfaced on explicit Save */
  });
  let url: string;
  try {
    url = await snapshotUrl();
  } catch {
    setStatus("Couldn't prepare the PDF right now");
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
  // The sandbox iframe has no allow-downloads, so the host opens the link.
  const { isError } = await app.openLink({ url });
  setStatus(isError ? "Download blocked here · ask the chat for the file" : "Download opened in a new tab");
}

/** Open a URL the way the surface allows: a link click standalone, the host otherwise. */
async function openUrl(url: string): Promise<boolean> {
  if (standalone) {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener";
    link.target = "_blank";
    document.body.append(link);
    link.click();
    link.remove();
    return true;
  }
  const { isError } = await app.openLink({ url });
  return !isError;
}

async function postDocAction<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const doc = editor.getDoc();
  if (!doc.id) throw new Error("Save the document first");
  const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Client-Id": clientId },
    body: JSON.stringify({ ...body, doc, baseVersion: doc.version, clientId }),
  });
  if (!response.ok) {
    throw new Error("Couldn't complete that action right now");
  }
  const result = await response.json();
  if (result.savedVersion && doc.id === editor.doc.id && result.savedVersion >= (lastSyncedDoc?.version ?? 0)) {
    editor.adoptVersion(doc.id, result.savedVersion);
    lastSyncedDoc = { ...doc, version: result.savedVersion };
    touchupDirty = false;
  }
  return result as T;
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

type SplitResponse = { parts: Array<{ id: string; title: string; pages: string; pageCount: number; downloadUrl: string }> };
type CompressResponse = { doc: PdfDoc; before: number; after: number; images: number; imagesSkipped: boolean; summary: string; downloadUrl: string };

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    requestAnimationFrame(finish);
    window.setTimeout(finish, 50);
  });
}

async function splitDoc(afterPage: number) {
  if (!serverBase) throw new Error("Couldn't reach the editor right now");
  setStatus(`Splitting after page ${afterPage}…`);
  editor.setDocActionBusy("split");
  await nextFrame();
  try {
    const { parts } = await postDocAction<SplitResponse>("split", { afterPage });
    let opened = 0;
    for (const part of parts) if (await openUrl(part.downloadUrl)) opened += 1;
    const label = parts.map((part) => `pages ${part.pages}`).join(" and ");
    setStatus(
      opened === parts.length
        ? `Split into ${parts.length} files (${label}) · downloads opened`
        : `Split into ${parts.length} files (${label}) · ask the chat for the files`,
    );
    splitResults = parts.map((part) => ({ docId: part.id, title: part.title, pages: part.pages }));
    shareChanges();
  } finally {
    editor.setDocActionBusy(null);
  }
}

function pickPdf(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.getElementById("pdf-file") as HTMLInputElement;
    input.value = "";
    input.onchange = () => resolve(input.files?.[0] ?? null);
    // No change event fires when the picker is dismissed; treat focus return as a cancel.
    window.addEventListener("focus", () => window.setTimeout(() => resolve(input.files?.[0] ?? null), 400), { once: true });
    input.click();
  });
}

async function mergeDoc() {
  if (!serverBase) throw new Error("Couldn't reach the editor right now");
  const file = await pickPdf();
  if (!file) return;
  setStatus(`Merging ${file.name}…`);
  editor.setDocActionBusy("merge");
  await nextFrame();
  try {
    const merged = await postDocAction<PdfDoc>("merge", { pdfBase64: await readFileBase64(file), fileName: file.name });
    await openDoc(merged, `Merged ${file.name}`);
    shareChanges();
  } finally {
    editor.setDocActionBusy(null);
  }
}

async function compressDoc(level: "light" | "medium" | "strong") {
  if (!serverBase) throw new Error("Couldn't reach the editor right now");
  const currentId = editor.getDoc().id;
  setStatus(`Compressing (${level})…`);
  editor.setDocActionBusy("compress");
  await nextFrame();
  try {
    const result = await postDocAction<CompressResponse>("compress", { level });
    if (result.after >= result.before * 0.99 || result.doc.id === currentId) {
      setStatus(result.summary);
      return;
    }
    // The compressed file is a new document (edits are now part of its pages).
    if (standalone) rememberDocId(result.doc.id!);
    baseline = captureBaseline(result.doc);
    compressedFrom = { before: result.before, after: result.after };
    await openDoc(result.doc, `Compressed ${result.summary}${result.imagesSkipped ? " · images kept as-is" : ""}`);
    shareChanges();
  } finally {
    editor.setDocActionBusy(null);
  }
}

type ExtractResponse = { doc: PdfDoc; downloadUrl: string };

async function extractPages(pages: number[]) {
  if (!serverBase) throw new Error("Couldn't reach the editor right now");
  if (pages.length === 0) return;
  setStatus(`Extracting ${pages.length} page${pages.length === 1 ? "" : "s"}…`);
  const result = await postDocAction<ExtractResponse>("extract", { pages });
  const opened = await openUrl(result.downloadUrl);
  const pageList = pages.join(", ");
  setStatus(
    opened
      ? `Extracted page${pages.length === 1 ? "" : "s"} ${pageList} · download opened`
      : `Extracted page${pages.length === 1 ? "" : "s"} ${pageList} · ask the chat for the extracted file`,
  );
}

async function openFormsFlow() {
  const doc = editor.getDoc();
  if (!doc.id || !serverBase) {
    setStatus("Save the document first to edit form fields");
    return;
  }
  setStatus("Loading form fields…");
  const res = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/forms`);
  if (!res.ok) {
    throw new Error("Couldn't load form fields right now");
  }
  const data = (await res.json()) as {
    fields: PdfFormFieldInfo[];
    formValues: Record<string, string | boolean>;
    flattenForms: boolean;
  };
  setStatus("Ready");
  openFormsModal(
    data.fields ?? [],
    doc.formValues ?? data.formValues ?? {},
    Boolean(doc.flattenForms ?? data.flattenForms),
    (values, flatten) => {
      editor.applyDocUpdate((d) => {
        d.formValues = values;
        d.flattenForms = flatten;
      }, "Updated form fields");
    },
    (field) => {
      const w = field.widgets[0];
      if (w) editor.highlightRect(w.pageIndex, w);
    },
  );
}

async function runOcrFlow() {
  const doc = editor.getDoc();
  if (!doc.id || !serverBase) {
    setStatus("Save the document first to recognize text");
    return;
  }
  setStatus("Checking text recognition…");
  const scanRes = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/scanned`);
  if (!scanRes.ok) {
    throw new Error("Couldn't check text recognition right now");
  }
  const scanData = (await scanRes.json()) as {
    available: boolean;
    languages: string[];
    scannedPages: number[];
  };
  if (!scanData.available) {
    setStatus("Text recognition isn't available right now");
    return;
  }
  setStatus("Ready");
  openOcrModal(
    scanData.scannedPages ?? [],
    doc.pages.length,
    scanData.languages ?? [],
    async (opts) => {
      setStatus("Recognizing text…");
      const res = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id!)}/ocr`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Client-Id": clientId },
        body: JSON.stringify({
          doc: editor.getDoc(),
          baseVersion: editor.doc.version,
          clientId,
          pages: opts.pages,
          lang: opts.lang,
          force: opts.force,
        }),
      });
      if (!res.ok) {
        throw new Error("Couldn't recognize text right now");
      }
      const result = (await res.json()) as {
        doc: PdfDoc;
        pagesProcessed: number[];
        pagesSkipped: number[];
        totalWords: number;
        language: string;
      };
      if (standalone && result.doc.id) rememberDocId(result.doc.id);
      baseline = captureBaseline(result.doc);
      hideOcrBanner();
      await openDoc(
        result.doc,
        `Text recognition complete (${result.pagesProcessed.length} page${result.pagesProcessed.length === 1 ? "" : "s"}, ${result.totalWords} words)`,
      );
      shareChanges();
    },
  );
}

async function downloadRedactedPdf() {
  if (!serverBase) {
    setStatus("Ask the chat for the file to download it");
    return;
  }
  const doc = editor.getDoc();
  const hasAnyWhiteout = doc.pages.some((p) => p.components.some((c) => c.redact === true || (c.role === "whiteout" && !c.coverFor)));
  setStatus(hasAnyWhiteout ? "Securing redacted pages…" : "Finalizing pages…");
  const redactedPagePngs = await renderRedactedDocPngs(doc, editor.getSource(), {
    flattenAll: !hasAnyWhiteout,
    skipServerRedactions: true,
  });
  setStatus("Preparing PDF…");
  const response = await fetch(`${serverBase}/api/snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ doc, redactedPagePngs, flatten: true }),
  });
  if (!response.ok) {
    throw new Error("Couldn't prepare the PDF right now");
  }
  const { url } = (await response.json()) as { url: string };
  if (standalone) {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setStatus(hasAnyWhiteout ? "Downloaded redacted PDF" : "Downloaded flattened PDF");
    return;
  }
  const { isError } = await app.openLink({ url });
  setStatus(
    isError
      ? "Download blocked here · ask the chat for the file"
      : hasAnyWhiteout
        ? "Redacted PDF download opened in a new tab"
        : "Flattened PDF download opened in a new tab",
  );
}

editor.onAction = (action: DocAction) => {
  const run = action.kind === "split" ? splitDoc(action.afterPage) : action.kind === "merge" ? mergeDoc() : compressDoc(action.level);
  void run.catch(() => setStatus("Couldn't complete that action right now"));
};

editor.onRequestForms = () => {
  void openFormsFlow().catch(() => setStatus("Couldn't load form fields right now"));
};

editor.onRequestOcr = () => {
  void runOcrFlow().catch(() => setStatus("Couldn't recognize text right now"));
};

editor.onDownloadRedacted = () => {
  void downloadRedactedPdf().catch(() => setStatus("Couldn't prepare the redacted download"));
};

editor.onExtractPages = (pages) => {
  void extractPages(pages).catch(() => setStatus("Couldn't extract those pages"));
};

document.getElementById("ocr-banner-run")?.addEventListener("click", () => {
  void runOcrFlow().catch(() => setStatus("Couldn't recognize text right now"));
});

document.getElementById("ocr-banner-dismiss")?.addEventListener("click", () => {
  const id = editor.getDoc().id;
  if (id) dismissedOcrDocs.add(id);
  hideOcrBanner();
});

document.getElementById("save-btn")!.addEventListener("click", () => {
  void save();
});
document.getElementById("reset-btn")!.addEventListener("click", () => {
  void revert().catch(() => setStatus("Couldn't revert your changes"));
});
document.getElementById("download-btn")!.addEventListener("click", () => {
  void downloadPdf().catch(() => setStatus("Couldn't prepare the download"));
});
document.getElementById("panels-btn")!.addEventListener("click", () => {
  panelsOpen = !panelsOpen;
  if (!panelsOpen) {
    railExpanded = false;
    propsOpen = false;
  }
  applyLayout();
});
document.getElementById("rail-toggle")!.addEventListener("click", () => {
  railExpanded = !railExpanded;
  if (railExpanded && window.innerWidth < 520) propsOpen = false;
  syncDrawerState();
});
document.getElementById("props-toggle")!.addEventListener("click", () => {
  propsOpen = !propsOpen;
  if (propsOpen && window.innerWidth < 520) railExpanded = false;
  syncDrawerState();
});
document.getElementById("props-collapse")!.addEventListener("click", () => {
  propsOpen = false;
  syncDrawerState();
});
document.getElementById("props-backdrop")!.addEventListener("pointerdown", (event) => {
  if (!propsOpen) return;
  event.preventDefault();
  propsOpen = false;
  syncDrawerState();
});
document.getElementById("viewport")!.addEventListener("pointerdown", () => {
  if (!railExpanded && !propsOpen) return;
  railExpanded = false;
  propsOpen = false;
  syncDrawerState();
}, true);
document.getElementById("theme-btn")!.addEventListener("click", toggleTheme);
document.getElementById("design-theme-btn")!.addEventListener("click", toggleTheme);
// The overlay editor listens for keys on window (V, E, T, Ctrl+Z…). While the
// Designer is up they must not reach it; pdfme itself listens on document.
document.addEventListener("keydown", (event) => {
  if (surface === "design") {
    event.stopPropagation();
    return;
  }
  if (event.key === "Escape" && (railExpanded || propsOpen) && !document.querySelector(".ctx-menu")) {
    const target = event.target as HTMLElement | null;
    if (!target?.isContentEditable && !target?.matches("input, textarea, select")) {
      event.preventDefault();
      event.stopPropagation();
      railExpanded = false;
      propsOpen = false;
      syncDrawerState();
    }
  }
});

if (standalone) {
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file?.type === "application/pdf" || file?.name.toLowerCase().endsWith(".pdf")) {
      event.preventDefault();
      event.stopPropagation();
      void openDroppedPdf(file).catch(() => setStatus(SYNC_COPY.couldNotOpen));
    }
  }, true);
}

app.onhostcontextchanged = (context) => {
  if (context.displayMode) setMode(context.displayMode);
  if (context.theme) {
    hostTheme = context.theme;
    applyTheme();
  }
};

/**
 * Tell the model what the user changed by hand, which page & item they have
 * selected, and whether unsaved edits or sync issues exist. Strictly < 4 KB,
 * base64-free, and guarded against stale cross-mode updates.
 */
let baseline: Baseline | null = null;
/** Results of document actions done from the UI, so the model can find the files. */
let splitResults: Array<{ docId: string; title: string; pages: string }> | null = null;
let compressedFrom: { before: number; after: number } | null = null;

function shareChanges() {
  if (standalone || surface !== "touchup" || !baseline || !editor.doc.id) return;
  const doc = editor.doc;
  if (!doc.id) return;
  const extraNotes: string[] = [];
  if (splitResults) {
    extraNotes.push(
      `The user split the document from the editor into ${splitResults.length} files (use export_pdf with these ids to hand them over): ${splitResults
        .map((part) => `"${part.title}" pages ${part.pages} → ${part.docId}`)
        .join("; ")}.`,
    );
  }
  if (compressedFrom) {
    extraNotes.push(
      `The user compressed the document from the editor (${Math.round(compressedFrom.before / 1024)} KB → ${Math.round(compressedFrom.after / 1024)} KB). The editor now shows the compressed copy (${doc.id}); use that id for export_pdf.`,
    );
  }
  sendModelContext(
    {
      mode: "touchup",
      docId: doc.id,
      version: doc.version,
      activePage: editor.pageIndex + 1,
      pageCount: Math.max(1, doc.pages.length),
      selection: editor.getSelectionSummary(),
      hasUnsavedChanges: touchupDirty,
      syncError: touchupSyncError,
      recentEdits: describeChanges(doc, baseline),
    },
    extraNotes,
  );
}

let hydration = 0;
app.ontoolresult = async (result) => {
  const sequence = ++hydration;
  const structured = result.structuredContent as { docId?: string; mode?: string; version?: number; sourceDocId?: string } | undefined;
  if (structured?.mode === "design" && structured.docId) {
    if (structured.sourceDocId && surface === "touchup" && editor.doc.id === structured.sourceDocId)
      return followDesignSwitch(structured.sourceDocId, structured.docId);
    void openAsset(structured.docId).catch(() => {
      /* the designer shows why in its status */
    });
    return;
  }

  let doc: PdfDoc | null = null;
  if (structured?.mode === "touchup" && structured.docId) {
    const docId = structured.docId;
    const sameOpen = surface === "touchup" && editor.doc.id === docId && Boolean(baseline);
    // True duplicate re-delivery from host chat re-render: ignore ONLY if version is not newer.
    if (sameOpen && typeof structured.version === "number") {
      await queueRemoteTouchup(docId, structured.version);
      return;
    }
    doc = await fetchLatestTouchupDoc(docId);
    if (sequence !== hydration) return;
    if (!doc) {
      setStatus(SYNC_COPY.couldNotOpen);
      return;
    }
  } else {
    doc = docFromToolResult(result);
  }
  if (!doc) return;

  // Same Touch-Up document already on screen: ignore stale/duplicate deliveries,
  // and 3-way merge newer server versions while preserving Undo, selection, and local edits.
  if (surface === "touchup" && doc.id && doc.id === editor.doc.id && baseline) {
    if (doc.version <= editor.doc.version) return;
    await queueRemoteTouchup(doc.id, doc.version, doc);
    return;
  }

  baseline = captureBaseline(doc);
  splitResults = null;
  compressedFrom = null;
  void openDoc(doc, "Ready");
};

// Autosave, debounced, so a closed tab or a "give me the file" in chat never
// sees stale edits.
let autosave: number | undefined;
function scheduleTouchupAutosave(delay = 800) {
  window.clearTimeout(autosave);
  autosave = window.setTimeout(() => {
    void flushTouchupSave().catch(() => {
      /* surfaced on explicit Save */
    });
  }, delay);
}

editor.onChange = () => {
  touchupDirty = true;
  touchupSyncError = null;
  shareChanges();
  scheduleTouchupAutosave(800);
};

async function start() {
  if (standalone) {
    const assetId = new URLSearchParams(location.search).get("asset");
    if (assetId) await openAsset(assetId);
    else await loadStandalone();
    return;
  }
  editor.status = "Waiting for host…";
  await app.connect();
  const context = app.getHostContext();
  setMode(context?.displayMode ?? "inline");
  if (context?.theme) {
    hostTheme = context.theme;
    applyTheme();
  }
  void app.sendSizeChanged({ width: window.innerWidth, height: mode === "inline" ? INLINE_HEIGHT : window.innerHeight });
}

void start().catch(() => {
  setStatus("Couldn't start the editor");
});
