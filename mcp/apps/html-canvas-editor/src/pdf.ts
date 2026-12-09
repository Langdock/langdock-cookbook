import { execFileSync } from "node:child_process";
import fs from "node:fs";
import puppeteer from "puppeteer-core";
import type { Browser } from "puppeteer-core";
import { prepareDeckFonts } from "./flatten.ts";
import { deckToHtml, detectDeclaredPageSize } from "./html.ts";
import type { Deck } from "./types.ts";

export const PDF_MIME = "application/pdf";

const CHROMIUM_CANDIDATES = [
  "/usr/bin/chromium",
  "/opt/langdock-browser/chrome-linux64/chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

const CHROMIUM_BINARIES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];

export function findChromiumExecutable(): string {
  for (const envVar of ["CHROMIUM_PATH", "PUPPETEER_EXECUTABLE_PATH", "CHROME_PATH"]) {
    const configured = process.env[envVar]?.trim();
    if (configured && fs.existsSync(configured)) return configured;
  }
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const bin of CHROMIUM_BINARIES) {
    try {
      const resolved = execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // try next binary
    }
  }
  throw new Error(
    "No Chromium/Chrome executable found for PDF export. Set CHROMIUM_PATH or install chromium.",
  );
}

let browserPromise: Promise<Browser> | null = null;

async function getPdfBrowser(): Promise<Browser> {
  if (browserPromise) {
    try {
      const existing = await browserPromise;
      if (existing.connected) return existing;
    } catch {
      // relaunch below
    }
    browserPromise = null;
  }

  const executablePath = findChromiumExecutable();
  const launching = puppeteer.launch({
    executablePath,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--font-render-hinting=none",
    ],
  });
  browserPromise = launching;
  try {
    const browser = await launching;
    browser.on("disconnected", () => {
      if (browserPromise === launching) browserPromise = null;
    });
    return browser;
  } catch (error) {
    if (browserPromise === launching) browserPromise = null;
    throw error;
  }
}

export async function closePdfBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  try {
    const browser = await pending;
    if (browser.connected) await browser.close();
  } catch {
    // ignore cleanup errors
  }
}

/**
 * Inject print color preservation and, when the HTML declares explicit page
 * dimensions without an `@page` rule, a matching `@page` rule so Chromium
 * preserves the intended canvas or A4 dimensions.
 */
export function prepareHtmlForPdf(html: string): string {
  const hasPageRule = /@page\b/i.test(html);
  const declared = hasPageRule ? null : detectDeclaredPageSize(html);
  const pageRule =
    declared && declared.width > 0 && declared.height && declared.height > 0
      ? `@page { size: ${Math.round(declared.width)}px ${Math.round(declared.height)}px; margin: 0; }\n`
      : "";
  const styleBlock = `<style data-pdf-print>
${pageRule}*, *::before, *::after { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
html, body { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
</style>`;

  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${styleBlock}</head>`);
  }
  if (/<body\b[^>]*>/i.test(html)) {
    return html.replace(/<body\b[^>]*>/i, (match) => `${styleBlock}${match}`);
  }
  return `${styleBlock}${html}`;
}

export async function htmlToPdf(html: string): Promise<Uint8Array> {
  const prepared = prepareHtmlForPdf(html);
  const declared = detectDeclaredPageSize(prepared);
  const viewportWidth = Math.max(320, Math.round(declared?.width ?? 794));
  const viewportHeight = Math.max(320, Math.round(declared?.height ?? 1123));

  const browser = await getPdfBrowser();
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: viewportWidth, height: viewportHeight, deviceScaleFactor: 1 });
    await page.setContent(prepared, { waitUntil: "domcontentloaded", timeout: 15_000 });
    await page.waitForNetworkIdle({ idleTime: 200, timeout: 4_000 }).catch(() => undefined);
    await page
      .evaluate(async () => {
        const timeout = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
        const fontsReady = document.fonts ? document.fonts.ready.then(() => undefined) : Promise.resolve();
        const imagesReady = Promise.all(
          Array.from(document.images).map((img) => {
            if (img.complete) return img.decode?.().catch(() => undefined) ?? Promise.resolve();
            return new Promise<void>((resolve) => {
              img.addEventListener("load", () => resolve(), { once: true });
              img.addEventListener("error", () => resolve(), { once: true });
            });
          }),
        ).then(() => undefined);
        await Promise.race([Promise.all([fontsReady, imagesReady]), timeout(3_000)]);
      })
      .catch(() => undefined);

    const bytes = await page.pdf({
      printBackground: true,
      preferCSSPageSize: true,
      format: "A4",
    });
    return new Uint8Array(bytes);
  } finally {
    await page.close().catch(() => undefined);
  }
}

export async function deckToPdf(deck: Deck): Promise<Uint8Array> {
  if (deck.rawHtml?.trim()) {
    return htmlToPdf(deck.rawHtml);
  }
  const cloned = structuredClone(deck);
  prepareDeckFonts(cloned);
  return htmlToPdf(deckToHtml(cloned));
}
