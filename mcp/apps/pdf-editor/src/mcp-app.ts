import { App } from "@modelcontextprotocol/ext-apps";
import type { AssetEditor } from "./asset-editor.ts";
import { closeContextMenu } from "./context-menu.ts";
import { openFormsModal, openOcrModal, renderRedactedDocPngs } from "./doc-dialogs.ts";
import { type DocAction, PdfEditor, type Tool } from "./editor.ts";
import { type Baseline, captureBaseline, describeChanges } from "./model-context.ts";
import type { PdfFormFieldInfo } from "./pdf-forms.ts";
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
const app = new App({ name: "PDF editor", version: "0.1.0" }, {}, { autoResize: false });
const appRoot = document.getElementById("app")!;
const designRoot = document.getElementById("design-app")!;
const editor = new PdfEditor(appRoot, emptyDoc(), { serverBase });
if (standalone) (window as unknown as { __editor?: PdfEditor }).__editor = editor;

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
  editor.render();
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
  appRoot.hidden = next === "design";
  designRoot.hidden = next !== "design";
  if (next === "touchup") void assetEditor?.then((designer) => designer.close());
  applyLayout();
}

async function openAsset(docId: string) {
  closeContextMenu();
  showSurface("design");
  assetEditor ??= import("./asset-editor.ts").then(({ AssetEditor }) => new AssetEditor(designRoot, { serverBase, shareChanges: shareAssetChanges, openUrl }));
  await (await assetEditor).open(docId);
}

function shareAssetChanges(text: string, docId: string) {
  if (standalone || !app.getHostCapabilities()?.updateModelContext) return;
  void app.updateModelContext({ content: [{ type: "text", text }], structuredContent: { docId } }).catch(() => {
    /* the host does not take context updates right now */
  });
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
    if (editor.getDoc().id !== doc.id) return;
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

/** Load a doc into the editor and fetch its original PDF for rendering. */
async function openDoc(doc: PdfDoc, status: string) {
  closeContextMenu();
  showSurface("touchup");
  hideOcrBanner();
  editor.setDoc(doc, status);
  if (!doc.hasSource || !doc.id) {
    await editor.setSource(null);
    return;
  }
  if (!serverBase) {
    setStatus("Cannot reach the editor server to render pages");
    return;
  }
  try {
    // The file is cacheable, but a merge changes it under the same id.
    const version = encodeURIComponent(doc.updatedAt ?? "");
    const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/file?v=${version}`);
    if (!response.ok) throw new Error(`PDF fetch failed (${response.status})`);
    await editor.setSource(new Uint8Array(await response.arrayBuffer()));
    editor.status = status;
    editor.render();
    void checkScannedBanner(doc);
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "Could not load the PDF");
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
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Could not create document (${response.status})`);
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
  await openDoc(doc, "Ready");
}

/** Write the doc straight to our server (no host in between). */
async function putDoc(doc: PdfDoc): Promise<PdfDoc> {
  const response = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id!)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(doc),
  });
  if (!response.ok) throw new Error(`Save failed (${response.status})`);
  return (await response.json()) as PdfDoc;
}

async function saveStandalone() {
  const doc = editor.getDoc();
  if (!doc.id) {
    const created = await createStandaloneDoc({});
    doc.id = created.id;
    editor.adoptId(created.id!);
  }
  const saved = await putDoc(doc);
  editor.adoptId(saved.id!);
  rememberDocId(saved.id!);
  editor.status = `Saved ${saved.updatedAt}`;
}

/**
 * Hosted save. Direct PUT to our server: the MCP route goes through the
 * host's API, which caps tool inputs at 1 MB (any doc with an inline image
 * blows that). save_doc is only the fallback when we do not know our URL.
 */
async function saveHosted() {
  const doc = editor.getDoc();
  if (serverBase && doc.id) {
    const saved = await putDoc(doc);
    editor.adoptId(saved.id!);
    return;
  }
  const result = await app.callServerTool({ name: "save_doc", arguments: { doc } });
  if (result.isError) {
    const text = result.content?.find((part) => part.type === "text");
    throw new Error(text && "text" in text ? String(text.text) : "Save failed");
  }
  const saved = docFromToolResult(result);
  if (saved?.id) editor.adoptId(saved.id);
}

async function save() {
  editor.status = "Saving…";
  editor.render();
  if (standalone) await saveStandalone();
  else {
    await saveHosted();
    editor.status = "Saved";
  }
  editor.render();
}

/** Revert is local: drop every edit, keep the pages as they came in. */
async function revert() {
  const doc = editor.getDoc();
  doc.pages = doc.pages.map((page) => ({ ...page, components: [] }));
  editor.setDoc(doc, "Edits removed");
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
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Snapshot failed (${response.status})`);
  }
  const { url } = (await response.json()) as { url: string };
  return url;
}

async function downloadPdf() {
  editor.status = "Preparing PDF…";
  editor.render();
  if (!serverBase) {
    setStatus("Cannot reach the editor server · ask the chat for the file");
    return;
  }
  // The PDF is assembled on the server (pdf-lib), so the download never
  // depends on the save finishing; that runs alongside.
  void (standalone ? saveStandalone() : saveHosted()).catch(() => {
    /* surfaced on explicit Save */
  });
  let url: string;
  try {
    url = await snapshotUrl();
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "Snapshot failed");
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
  setStatus(isError ? "Host blocked the download link · ask the chat for the file" : "Download opened in a new tab");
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
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, doc }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? `${path} failed (${response.status})`);
  }
  return (await response.json()) as T;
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
  if (!serverBase) throw new Error("Cannot reach the editor server");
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
        : `Split into ${parts.length} files (${label}) · the host blocked a download, ask the chat for the files`,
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
  if (!serverBase) throw new Error("Cannot reach the editor server");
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
  if (!serverBase) throw new Error("Cannot reach the editor server");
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
    await openDoc(result.doc, `Compressed ${result.summary}${result.imagesSkipped ? " · images not re-encoded on this server" : ""}`);
    baseline = captureBaseline(result.doc);
    compressedFrom = { before: result.before, after: result.after };
    shareChanges();
  } finally {
    editor.setDocActionBusy(null);
  }
}

type ExtractResponse = { doc: PdfDoc; downloadUrl: string };

async function extractPages(pages: number[]) {
  if (!serverBase) throw new Error("Cannot reach the editor server");
  if (pages.length === 0) return;
  setStatus(`Extracting ${pages.length} page${pages.length === 1 ? "" : "s"}…`);
  const result = await postDocAction<ExtractResponse>("extract", { pages });
  const opened = await openUrl(result.downloadUrl);
  const pageList = pages.join(", ");
  setStatus(
    opened
      ? `Extracted page${pages.length === 1 ? "" : "s"} ${pageList} · download opened`
      : `Extracted page${pages.length === 1 ? "" : "s"} ${pageList} · the host blocked the download, ask the chat for docId ${result.doc.id}`,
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
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Failed to load forms (${res.status})`);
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
    setStatus("Save the document first to run OCR");
    return;
  }
  setStatus("Checking OCR availability…");
  const scanRes = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id)}/scanned`);
  if (!scanRes.ok) {
    const body = (await scanRes.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `OCR check failed (${scanRes.status})`);
  }
  const scanData = (await scanRes.json()) as {
    available: boolean;
    languages: string[];
    scannedPages: number[];
  };
  if (!scanData.available) {
    setStatus("OCR is unavailable on this server (missing tesseract or pdftoppm)");
    return;
  }
  setStatus("Ready");
  openOcrModal(
    scanData.scannedPages ?? [],
    doc.pages.length,
    scanData.languages ?? [],
    async (opts) => {
      setStatus("Running OCR…");
      const res = await fetch(`${serverBase}/api/docs/${encodeURIComponent(doc.id!)}/ocr`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          doc: editor.getDoc(),
          pages: opts.pages,
          lang: opts.lang,
          force: opts.force,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `OCR failed (${res.status})`);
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
      lastContext = "";
      hideOcrBanner();
      await openDoc(
        result.doc,
        `OCR complete (${result.pagesProcessed.length} page${result.pagesProcessed.length === 1 ? "" : "s"}, ${result.totalWords} words)`,
      );
      shareChanges();
    },
  );
}

async function downloadRedactedPdf() {
  if (!serverBase) {
    setStatus("Cannot reach the editor server · ask the chat for the file");
    return;
  }
  const doc = editor.getDoc();
  const hasAnyWhiteout = doc.pages.some((p) => p.components.some((c) => c.role === "whiteout"));
  setStatus(hasAnyWhiteout ? "Rasterizing redacted pages…" : "Flattening pages…");
  const redactedPagePngs = await renderRedactedDocPngs(doc, editor.getSource(), {
    flattenAll: !hasAnyWhiteout,
  });
  setStatus("Preparing PDF…");
  const response = await fetch(`${serverBase}/api/snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ doc, redactedPagePngs, flatten: true }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Snapshot failed (${response.status})`);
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
      ? "Host blocked the download link · ask the chat for the file"
      : hasAnyWhiteout
        ? "Redacted PDF download opened in a new tab"
        : "Flattened PDF download opened in a new tab",
  );
}

editor.onAction = (action: DocAction) => {
  const run = action.kind === "split" ? splitDoc(action.afterPage) : action.kind === "merge" ? mergeDoc() : compressDoc(action.level);
  void run.catch((error) => setStatus(error instanceof Error ? error.message : `${action.kind} failed`));
};

editor.onRequestForms = () => {
  void openFormsFlow().catch((error) => setStatus(error instanceof Error ? error.message : "Failed to load form fields"));
};

editor.onRequestOcr = () => {
  void runOcrFlow().catch((error) => setStatus(error instanceof Error ? error.message : "OCR failed"));
};

editor.onDownloadRedacted = () => {
  void downloadRedactedPdf().catch((error) => setStatus(error instanceof Error ? error.message : "Redacted download failed"));
};

editor.onExtractPages = (pages) => {
  void extractPages(pages).catch((error) => setStatus(error instanceof Error ? error.message : "Extract failed"));
};

document.getElementById("ocr-banner-run")?.addEventListener("click", () => {
  void runOcrFlow().catch((error) => setStatus(error instanceof Error ? error.message : "OCR failed"));
});

document.getElementById("ocr-banner-dismiss")?.addEventListener("click", () => {
  const id = editor.getDoc().id;
  if (id) dismissedOcrDocs.add(id);
  hideOcrBanner();
});

document.getElementById("save-btn")!.addEventListener("click", () => {
  void save().catch((error) => setStatus(error instanceof Error ? error.message : "Save failed"));
});
document.getElementById("reset-btn")!.addEventListener("click", () => {
  void revert().catch((error) => setStatus(error instanceof Error ? error.message : "Revert failed"));
});
document.getElementById("download-btn")!.addEventListener("click", () => {
  void downloadPdf().catch((error) => setStatus(error instanceof Error ? error.message : "Download failed"));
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
      void openDroppedPdf(file).catch((error) => setStatus(error instanceof Error ? error.message : "Could not open PDF"));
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
 * Tell the model what the user changed by hand, so a later "what did I
 * change?" or "now also fix page 2" works without re-reading the file. The
 * host keeps only the latest snapshot and shows it to the model on the next
 * turn; nothing is sent when the host does not accept context updates.
 */
let baseline: Baseline | null = null;
let lastContext = "";
/** Results of document actions done from the UI, so the model can find the files. */
let splitResults: Array<{ docId: string; title: string; pages: string }> | null = null;
let compressedFrom: { before: number; after: number } | null = null;
function shareChanges() {
  if (standalone || !baseline || !app.getHostCapabilities()?.updateModelContext) return;
  const doc = editor.getDoc();
  let text = describeChanges(doc, baseline);
  if (splitResults) {
    text += `\nThe user split the document from the editor into ${splitResults.length} files (use export_pdf with these docIds to hand them over): ${splitResults
      .map((part) => `"${part.title}" pages ${part.pages} → docId ${part.docId}`)
      .join("; ")}.`;
  }
  if (compressedFrom) {
    text += `\nThe user compressed the document from the editor (${Math.round(compressedFrom.before / 1024)} KB → ${Math.round(compressedFrom.after / 1024)} KB). The editor now shows the compressed copy, docId ${doc.id}; use that id for export_pdf.`;
  }
  if (text === lastContext) return;
  lastContext = text;
  void app
    .updateModelContext({ content: [{ type: "text", text }], structuredContent: { docId: doc.id } })
    .catch(() => {
      lastContext = "";
    });
}

app.ontoolresult = (result) => {
  const structured = result.structuredContent as { docId?: string; mode?: string } | undefined;
  if (structured?.mode === "design" && structured.docId) {
    void openAsset(structured.docId).catch(() => {
      /* the designer shows why in its status */
    });
    return;
  }
  const doc = docFromToolResult(result);
  if (!doc) return;
  // Hosts re-deliver the tool result when the chat re-renders. Same doc as
  // the one on screen: keep the user's selection, history and unsaved edits.
  if (surface === "touchup" && doc.id && doc.id === editor.doc.id && baseline) return;
  baseline = captureBaseline(doc);
  lastContext = "";
  splitResults = null;
  compressedFrom = null;
  void openDoc(doc, "Ready");
};

// Autosave, debounced, so a closed tab or a "give me the file" in chat never
// sees stale edits.
let autosave: number | undefined;
editor.onChange = () => {
  window.clearTimeout(autosave);
  autosave = window.setTimeout(() => {
    const run = standalone ? saveStandalone() : saveHosted();
    void run.catch(() => {
      /* surfaced on explicit Save */
    });
    shareChanges();
  }, 800);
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

void start().catch((error) => {
  setStatus(error instanceof Error ? error.message : "Failed to start editor");
});
