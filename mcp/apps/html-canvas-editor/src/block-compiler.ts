import { readFileSync } from "node:fs";
import puppeteer, { type Browser, type BrowserContext, type HTTPRequest, type Page } from "puppeteer-core";
import { normalizeBlock, type InheritedBlockStyle } from "./block-compiler-entry.ts";
import { extractImportUrls, getCustomFontUrls, getExtraFontHosts, isAllowedFontUrl } from "./fonts.ts";
import { decodeHtmlEntities, htmlToDeck } from "./html.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { safeHref, type CompiledHtmlBlock } from "./types.ts";
export type { InheritedBlockStyle } from "./block-compiler-entry.ts";
export type { CompiledHtmlBlock } from "./types.ts";
export type BrowserCompiledHtmlBlock = CompiledHtmlBlock & { warnings: string[]; elapsedMs: number };

export interface CompileHtmlBlockOptions {
  html: string;
  width?: number;
  maxWidth?: number;
  pageWidth?: number;
  pageHeight?: number;
  fontUrls?: string[];
  baseFontFamily?: string;
  inheritedStyle?: InheritedBlockStyle;
  timeoutMs?: number;
  queueTimeoutMs?: number;
  disableChromium?: boolean;
}

// First pass before either parser. The browser additionally parses into an
// inert document and removes active nodes/attributes before mounting them.
function cleanFragment(html: string): string {
  return html
    .replace(/<(script|iframe|object|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<\/?(?:script|iframe|object|embed|base|meta)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, "")
    .replace(/<[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag =>
      tag.replace(/([\s/]+)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
        (attr, _, raw, d, s, u) => {
          const key = raw.toLowerCase();
          if (key.startsWith("on") || key === "srcdoc") return "";
          if (["href", "xlink:href", "data-href", "formaction", "action"].includes(key)) {
            if (!safeHref(decodeHtmlEntities(d ?? s ?? u ?? ""))) return "";
          }
          return attr;
        }));
}

const MAX_CONCURRENT_CONTEXTS = 3;
const IDLE_TIMEOUT_MS = 300_000;
export const FONT_DEADLINE_MS = 800;

interface BrowserWorkOptions {
  timeoutMs?: number;
  queueTimeoutMs?: number;
}

class BrowserWorkError extends Error {}

interface Waiter {
  grant: () => void;
  cancel: (reason: Error) => void;
}

interface BrowserPool {
  browser?: Promise<Browser>;
  idle?: NodeJS.Timeout;
  active: Set<AbortController>;
  waiting: Set<Waiter>;
}

function newPool(): BrowserPool {
  return { active: new Set(), waiting: new Set() };
}

let pool = newPool();
let shutdown: Promise<void> | undefined;
let harness: string | undefined;

function acquire(current: BrowserPool, queueTimeoutMs: number): Promise<AbortController> {
  if (shutdown) return Promise.reject(new BrowserWorkError("Browser layout is shutting down."));
  clearTimeout(current.idle);
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    function remove() {
      clearTimeout(timer);
      current.waiting.delete(waiter);
    }
    const waiter: Waiter = {
      grant: () => {
        remove();
        const controller = new AbortController();
        current.active.add(controller);
        resolve(controller);
      },
      cancel: reason => { remove(); reject(reason); },
    };
    if (current.active.size < MAX_CONCURRENT_CONTEXTS) waiter.grant();
    else {
      current.waiting.add(waiter);
      timer = setTimeout(() => waiter.cancel(new BrowserWorkError("Browser layout queue took too long.")), queueTimeoutMs);
    }
  });
}

function release(current: BrowserPool, controller: AbortController) {
  current.active.delete(controller);
  if (current !== pool) return;
  current.waiting.values().next().value?.grant();
  if (!current.active.size) {
    current.idle = setTimeout(() => void closeBlockCompiler(), IDLE_TIMEOUT_MS).unref();
  }
}

function getBrowser(current: BrowserPool) {
  if (!current.browser) {
    const pending = puppeteer.launch({
      executablePath: findChromiumExecutable(), headless: true, pipe: true,
      handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
      timeout: 5000, protocolTimeout: 8000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none",
        "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    current.browser = pending;
    const reset = () => { if (current.browser === pending) current.browser = undefined; };
    void pending.then(instance => { instance.once("disconnected", reset); }, reset);
  }
  return current.browser;
}

/** Reject queued and running work immediately; close Chromium even after a late launch. */
export function closeBlockCompiler(): Promise<void> {
  if (shutdown) return shutdown;
  const current = pool;
  pool = newPool();
  clearTimeout(current.idle);
  const reason = new BrowserWorkError("Browser layout is shutting down.");
  for (const waiter of current.waiting) waiter.cancel(reason);
  for (const controller of current.active) controller.abort(reason);
  let instance: Browser | undefined;
  let force = false;
  let killTimer: NodeJS.Timeout;
  const close = current.browser?.then(async browser => {
    instance = browser;
    if (force) browser.process()?.kill("SIGKILL");
    else await browser.close();
  }).catch(() => { instance?.process()?.kill("SIGKILL"); });
  if (!close) return Promise.resolve();
  shutdown = Promise.race([close, new Promise<void>(resolve => {
    killTimer = setTimeout(() => {
      force = true;
      instance?.process()?.kill("SIGKILL");
      resolve();
    }, 1500);
  })]).finally(() => {
    clearTimeout(killTimer);
    shutdown = undefined;
  });
  return shutdown;
}

function allowedFont(url: string, hosts: string[]) {
  if (!isAllowedFontUrl(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password && hosts.includes(parsed.hostname);
  } catch {
    return false;
  }
}

// No browser network access: fulfill only allowlisted styles/fonts here. One
// shared deadline covers stylesheet imports, font files and slow response bodies.
async function intercept(req: HTTPRequest, hosts: string[], signal: AbortSignal, warnings: Set<string>) {
  const url = req.url();
  if (/^(data|blob):/.test(url)) return req.continue();
  if (!["stylesheet", "font"].includes(req.resourceType()) || !allowedFont(url, hosts)) return req.abort();
  try {
    const response = await fetch(url, {
      redirect: "error", signal, headers: { "User-Agent": req.headers()["user-agent"] },
    });
    if (!response.ok) throw new Error("Font unavailable");
    await req.respond({
      status: 200, body: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? undefined,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch {
    warnings.add("Some fonts were unavailable. Similar fonts were used instead.");
    if (!req.isInterceptResolutionHandled()) await req.abort();
  }
}

export interface BrowserRenderContext {
  page: Page;
  signal: AbortSignal;
  fontHosts: string[];
  warnings: Set<string>;
}

/** A bounded lease of the warm browser. Mount only trusted rendering code in this page. */
export async function withBrowserContext<T>(
  run: (render: BrowserRenderContext) => Promise<T>, options: BrowserWorkOptions = {},
): Promise<T> {
  const current = pool;
  const controller = await acquire(current, options.queueTimeoutMs ?? 5000);
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new BrowserWorkError("Browser layout took too long.")), options.timeoutMs ?? 4000);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const work = (async () => {
    let context: BrowserContext | undefined;
    let closing: Promise<void> | undefined;
    const dispose = () => {
      if (context) closing ??= context.close().catch(() => {});
    };
    signal.addEventListener("abort", dispose, { once: true });
    try {
      signal.throwIfAborted();
      const browser = await getBrowser(current);
      signal.throwIfAborted();
      context = await browser.createBrowserContext();
      signal.throwIfAborted();
      const page = await context.newPage();
      const warnings = new Set<string>();
      const fontHosts = ["fonts.googleapis.com", "fonts.gstatic.com", ...getExtraFontHosts()];
      const sources = fontHosts.filter(h => /^[a-z0-9.-]+$/.test(h)).map(h => `http://${h}:* https://${h}:*`).join(" ");
      const csp = `default-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; ` +
        `style-src 'unsafe-inline' data: blob: ${sources}; font-src data: blob: ${sources}`;
      // The CSP blocks all document scripts. DevTools evaluation must still be
      // able to schedule layout/font callbacks in the trusted harness.
      await page.setBypassServiceWorker(true);
      await page.setRequestInterception(true);
      let fontDeadline: AbortSignal | undefined;
      page.on("request", req => {
        if (["stylesheet", "font"].includes(req.resourceType())) {
          fontDeadline ??= AbortSignal.any([signal, AbortSignal.timeout(FONT_DEADLINE_MS)]);
        }
        void intercept(req, fontHosts, fontDeadline ?? signal, warnings).catch(() => {});
      });
      await page.setContent(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><body>`);
      signal.throwIfAborted();
      return await run({ page, signal, fontHosts, warnings });
    } finally {
      signal.removeEventListener("abort", dispose);
      // A context that resolved after abort still closes here. Keep its slot until then.
      dispose();
      await closing;
      release(current, controller);
    }
  })();
  try {
    return await Promise.race([work, aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function measure(options: CompileHtmlBlockOptions, render: BrowserRenderContext) {
  const { page, fontHosts, warnings } = render;
  harness ??= readFileSync(new URL("../dist/block-compiler.iife.js", import.meta.url), "utf8");
  if (options.pageWidth != null || options.pageHeight != null) {
    await page.setViewport({ width: Math.round(options.pageWidth ?? options.width ?? options.maxWidth ?? 1200),
      height: Math.round(options.pageHeight ?? 1080) });
  }
  await page.evaluate(harness);
  const block = await page.evaluate(input => window.__compileHtmlBlock(input), { ...options, fontHosts });
  block.fontUrls = block.fontUrls.filter(url => allowedFont(url, fontHosts));
  block.warnings.push(...warnings);
  return { ...block, compiler: "chromium" as const };
}

function fallback(options: CompileHtmlBlockOptions, hosts: string[], warning: string): Omit<BrowserCompiledHtmlBlock, "elapsedMs"> {
  const width = options.width ?? options.maxWidth;
  try {
    const deck = htmlToDeck(`<body style="width:${width}px"><div style="position:absolute;left:0;top:0;width:${width}px">${options.html}</div></body>`);
    const components = deck.slides[0]?.components ?? [];
    for (const c of components) if (c.html) c.html = cleanFragment(c.html);
    const urls = [...(options.fontUrls ?? []), ...extractImportUrls(deck.fontCss ?? "")];
    return { ...normalizeBlock(components), compiler: "fallback", warnings: [warning],
      fontUrls: [...new Set(urls.filter(url => allowedFont(url, hosts)))] };
  } catch {
    return { ...normalizeBlock([]), compiler: "fallback", warnings: [warning, "No content could be imported."] };
  }
}

export async function compileHtmlBlockWithBrowser(options: CompileHtmlBlockOptions): Promise<BrowserCompiledHtmlBlock> {
  const start = performance.now();
  const hosts = ["fonts.googleapis.com", "fonts.gstatic.com", ...getExtraFontHosts()];
  const urls = [...getCustomFontUrls(), ...(options.fontUrls ?? [])];
  const positive = (n: number | undefined): n is number => n != null && Number.isFinite(n) && n > 0;
  const maxWidth = positive(options.maxWidth) ? Math.max(40, options.maxWidth) : 1200;
  const input = {
    ...options, html: cleanFragment(options.html), maxWidth,
    width: positive(options.width) ? Math.max(40, Math.min(options.width, maxWidth)) : undefined,
    pageWidth: positive(options.pageWidth) ? Math.max(40, options.pageWidth) : undefined,
    pageHeight: positive(options.pageHeight) ? Math.max(1, options.pageHeight) : undefined,
    fontUrls: [...new Set(urls.filter(url => allowedFont(url, hosts)))],
  };
  const approximate = (message: string) => fallback(input, hosts, `${message} Spacing is approximate.`);
  let block: Omit<BrowserCompiledHtmlBlock, "elapsedMs">;
  try {
    block = options.disableChromium
      ? approximate("Browser layout was disabled.")
      : await withBrowserContext(render => measure(input, render), options);
  } catch (error) {
    block = approximate(error instanceof BrowserWorkError ? error.message : "Browser layout was unavailable.");
  }
  return { ...block, elapsedMs: performance.now() - start };
}

/** Compatibility projection for the existing strict compiledBlock patch schema. */
export async function compileHtmlBlock(options: CompileHtmlBlockOptions): Promise<CompiledHtmlBlock> {
  const { elapsedMs: _elapsedMs, ...block } = await compileHtmlBlockWithBrowser(options);
  return block;
}
