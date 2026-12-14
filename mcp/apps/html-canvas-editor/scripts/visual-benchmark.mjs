#!/usr/bin/env node
/**
 * Visual-fidelity benchmark harness for html-canvas-editor.
 *
 * Runs every synthetic HTML fixture in tests/fixtures/ through:
 *   1. Ground-truth Chromium rendering (1280px desktop or declared A4 794px width).
 *   2. Real stateless MCP server (`main.ts` on an ephemeral port):
 *      - `POST /mcp` `tools/call` `open_slide_canvas`
 *      - `POST /mcp` `resources/read` `ui://html-canvas/editor.html`
 *      - 700px-wide `<iframe sandbox="allow-scripts">` (opaque "null" origin) served
 *        with strict HTTP CSP derived from `_meta.ui.csp` (`frame-src 'none'`, etc.)
 *      - Real MCP Apps JSON-RPC postMessage handshake + `tool-result` delivery
 *      - Waits for client-side Shadow DOM flattening + font loading + render settle
 *   3. Extracts visual & structural fidelity metrics, captures screenshots & diff PNGs
 *      to `/tmp/html-canvas-benchmark/`, writes `benchmark-report.json`, and prints
 *      a scorecard table to stdout.
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const FIXTURES_DIR = process.env.FIXTURES_DIR || path.join(ROOT_DIR, "tests", "fixtures");
const OUT_DIR = process.env.OUT_DIR || "/tmp/html-canvas-benchmark";
const CHROME_PATH =
  process.env.CHROME_PATH ||
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  "/opt/langdock-browser/chrome-linux64/chrome";

const MAX_CAPTURE_HEIGHT = 2400;
const PIXEL_DIFF_THRESHOLD = 24;
const HOSTED_IFRAME_WIDTH = 700;
const HOSTED_IFRAME_HEIGHT = 800;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

async function callMcp(mcpUrl, method, params = {}, id = 1) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`MCP ${method} failed (${res.status}): ${text.slice(0, 400)}`);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/event-stream") || text.trimStart().startsWith("event:") || text.trimStart().startsWith("data:")) {
    const messages = [];
    for (const chunk of text.split(/\r?\n\r?\n/)) {
      const dataLines = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      if (!dataLines.length) continue;
      try {
        messages.push(JSON.parse(dataLines.join("\n")));
      } catch {
        // ignore non-json event
      }
    }
    const matched = messages.find((m) => m.id === id) || messages.at(-1);
    if (!matched) throw new Error(`No JSON-RPC message in SSE response for ${method}: ${text.slice(0, 400)}`);
    if (matched.error) throw new Error(`MCP ${method} error: ${JSON.stringify(matched.error)}`);
    return matched.result;
  }
  const parsed = JSON.parse(text);
  if (parsed.error) throw new Error(`MCP ${method} error: ${JSON.stringify(parsed.error)}`);
  return parsed.result;
}

function buildStrictCspHeader(cspMeta) {
  const connectDomains = Array.isArray(cspMeta?.connectDomains) ? cspMeta.connectDomains : [];
  const resourceDomains = Array.isArray(cspMeta?.resourceDomains) ? cspMeta.resourceDomains : [];
  const resList = resourceDomains.join(" ");
  const connList = connectDomains.join(" ");
  const directives = [
    "default-src 'none'",
    `script-src 'unsafe-inline'${resList ? ` ${resList}` : ""}`,
    `style-src 'unsafe-inline'${resList ? ` ${resList}` : ""}`,
    `font-src data:${resList ? ` ${resList}` : ""}`,
    `img-src data: blob:${resList ? ` ${resList}` : ""}`,
    `connect-src ${connList || "'none'"}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
  ];
  return directives.join("; ");
}

function parseGoogleFontsUrl(url) {
  const specs = [];
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes("fonts.googleapis.com")) return specs;
    const families = parsed.searchParams.getAll("family");
    for (const fam of families) {
      const [rawName, axisPart] = fam.split(":");
      const family = rawName.replace(/\+/g, " ").trim();
      if (!family) continue;
      const weights = new Set();
      if (!axisPart) {
        weights.add(400);
      } else {
        const atIdx = axisPart.indexOf("@");
        const axisNames = atIdx >= 0 ? axisPart.slice(0, atIdx).split(",") : [];
        const axisVals = atIdx >= 0 ? axisPart.slice(atIdx + 1) : axisPart;
        const wghtPos = axisNames.indexOf("wght");
        for (const tuple of axisVals.split(";")) {
          const parts = tuple.split(",");
          const rawW = wghtPos >= 0 ? parts[wghtPos] : parts[parts.length - 1];
          if (!rawW) continue;
          if (rawW.includes("..")) {
            const [lo, hi] = rawW.split("..").map(Number);
            if (Number.isFinite(lo) && Number.isFinite(hi)) {
              for (const w of [400, 500, 600, 700]) {
                if (w >= lo && w <= hi) weights.add(w);
              }
            }
          } else {
            const n = Number(rawW);
            if (Number.isFinite(n)) weights.add(n);
          }
        }
      }
      specs.push({ family, weights: [...weights].sort((a, b) => a - b) });
    }
  } catch {
    // ignore malformed url
  }
  return specs;
}

function detectFixtureViewport(html) {
  const isSlideDeck = /class=["'][^"']*\bslide\b/i.test(html) && (html.match(/class=["'][^"']*\bslide\b/gi)?.length ?? 0) >= 2;
  const isA4 = /@page\s*\{[^}]*(?:210mm|A4)/i.test(html);
  if (isA4) {
    return { width: 794, height: 1123, isA4: true, isSlideDeck: false };
  }
  if (isSlideDeck) {
    return { width: 1280, height: 720, isA4: false, isSlideDeck: true };
  }
  return { width: 1280, height: 900, isA4: false, isSlideDeck: false };
}

function normalizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^\p{L}\p{N}%$€£¥+.,:/-]+/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9%]+$/gi, ""))
    .filter((w) => w.length >= 2 || /^\d$/.test(w));
}

function computeWordCoverage(gtWords, canvasWords) {
  if (!gtWords.length) return { pct: 100, matched: 0, total: 0, missingSamples: [] };
  const canvasCounts = new Map();
  for (const w of canvasWords) {
    canvasCounts.set(w, (canvasCounts.get(w) || 0) + 1);
  }
  let matched = 0;
  const missing = [];
  for (const w of gtWords) {
    const c = canvasCounts.get(w) || 0;
    if (c > 0) {
      matched += 1;
      canvasCounts.set(w, c - 1);
    } else {
      missing.push(w);
    }
  }
  const uniqMissing = [...new Set(missing)].slice(0, 15);
  return {
    pct: Math.round((matched / gtWords.length) * 1000) / 10,
    matched,
    total: gtWords.length,
    missingSamples: uniqMissing,
  };
}

function startHostHarnessServer(mcpUrl) {
  const runs = new Map();
  const fixtures = new Map();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname.startsWith("/fixture/")) {
      const slug = decodeURIComponent(url.pathname.slice("/fixture/".length));
      const html = fixtures.get(slug);
      if (!html) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/sandbox-app/")) {
      const runId = decodeURIComponent(url.pathname.slice("/sandbox-app/".length));
      const run = runs.get(runId);
      if (!run) {
        res.writeHead(404);
        res.end("Unknown run");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": run.cspHeader,
        "cache-control": "no-store",
      });
      res.end(run.appHtml);
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/host/")) {
      const runId = decodeURIComponent(url.pathname.slice("/host/".length));
      const run = runs.get(runId);
      if (!run) {
        res.writeHead(404);
        res.end("Unknown run");
        return;
      }
      const hostHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Benchmark MCP Host — ${runId}</title>
  <style>
    html, body { margin: 0; padding: 0; background: #ffffff; overflow: hidden; }
    #mcp-app-frame {
      display: block;
      width: ${HOSTED_IFRAME_WIDTH}px;
      height: ${HOSTED_IFRAME_HEIGHT}px;
      border: 0;
    }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" sandbox="allow-scripts" src="/sandbox-app/${encodeURIComponent(runId)}"></iframe>
  <script>
    const TOOL_ARGS = ${JSON.stringify(run.toolArgs).replace(/</g, "\\u003c")};
    const TOOL_RESULT = ${JSON.stringify(run.toolResult).replace(/</g, "\\u003c")};
    const frame = document.getElementById("mcp-app-frame");
    window.__HOST_EVENTS__ = [];

    function postToApp(msg) {
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage(msg, "*");
      }
    }

    window.addEventListener("message", async (event) => {
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      window.__HOST_EVENTS__.push({ dir: "in", method: msg.method || null, id: msg.id ?? null });

      if (msg.method === "ui/initialize") {
        postToApp({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "html-canvas-benchmark-host", version: "1.0.0" },
            hostCapabilities: { openLinks: {}, serverTools: {}, updateModelContext: {} },
            hostContext: {
              displayMode: "inline",
              theme: "light",
              containerDimensions: { width: ${HOSTED_IFRAME_WIDTH}, height: ${HOSTED_IFRAME_HEIGHT} }
            }
          }
        });
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        postToApp({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: TOOL_ARGS }
        });
        postToApp({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: TOOL_RESULT
        });
        window.__TOOL_RESULT_SENT__ = true;
        return;
      }

      if (msg.method === "tools/call" && msg.id != null) {
        try {
          const resp = await fetch("/proxy-mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "tools/call", params: msg.params })
          });
          const data = await resp.json();
          postToApp({ jsonrpc: "2.0", id: msg.id, result: data.result, error: data.error });
        } catch (err) {
          postToApp({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } });
        }
        return;
      }

      if (msg.method === "ui/request-display-mode" && msg.id != null) {
        postToApp({ jsonrpc: "2.0", id: msg.id, result: { mode: (msg.params && msg.params.mode) || "inline" } });
        return;
      }

      if (msg.id != null) {
        postToApp({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });
  </script>
</body>
</html>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(hostHtml);
      return;
    }

    if (req.method === "POST" && url.pathname === "/proxy-mcp") {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      try {
        const result = await callMcp(mcpUrl, body.method, body.params, body.id ?? 99);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: String(err) } }));
      }
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  return { server, runs, fixtures };
}

async function analyzeGroundTruth(browser, fixtureUrl, slug, rawHtml) {
  const vp = detectFixtureViewport(rawHtml);
  const page = await browser.newPage();
  await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1 });

  await page.goto(fixtureUrl, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => setTimeout(r, 250));
  });

  // Extract ground-truth fonts, visible words, layout span, and leak candidates.
  const gtData = await page.evaluate(() => {
    const isVisuallyHidden = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1.5 && rect.height <= 1.5 && (cs.overflow === "hidden" || cs.clip !== "auto" || cs.clipPath !== "none")) {
        return true;
      }
      if (rect.right < -50 || rect.bottom < -50) return true;
      if (el.matches(".sr-only, .skip-link, .visually-hidden")) return true;
      return false;
    };

    const isInsideHiddenAncestor = (node) => {
      let cur = node.nodeType === 1 ? node : node.parentElement;
      while (cur && cur !== document.documentElement) {
        if (cur.tagName === "DETAILS" && !cur.hasAttribute("open")) {
          // Only summary is visible
          const summary = cur.querySelector(":scope > summary");
          if (!summary || !summary.contains(node)) return true;
        }
        if (isVisuallyHidden(cur)) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    // Declared font links
    const fontLinks = [...document.querySelectorAll('link[rel~="stylesheet"]')]
      .map((l) => l.getAttribute("href") || "")
      .filter((h) => /fonts\.googleapis\.com/i.test(h));

    // Loaded fonts in GT
    const loadedFonts = [];
    for (const f of document.fonts) {
      if (f.status === "loaded") {
        loadedFonts.push({
          family: f.family.replace(/^["']|["']$/g, ""),
          weight: Number(f.weight) || f.weight,
          style: f.style,
        });
      }
    }

    // Visible text & used font families/weights
    const visibleTexts = [];
    const usedFonts = new Set();
    const textBoxes = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      const tag = parent.tagName.toUpperCase();
      if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "OPTION", "TITLE", "TEXTAREA"].includes(tag)) continue;
      if (isInsideHiddenAncestor(node)) continue;
      const txt = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt) continue;
      visibleTexts.push(txt);
      const cs = getComputedStyle(parent);
      const primaryFam = cs.fontFamily.split(",")[0].replace(/^["']|["']$/g, "").trim();
      usedFonts.add(`${primaryFam}:${cs.fontWeight}`);
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        textBoxes.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      }
    }

    // Also collect visible form control values / placeholders / selected options / pseudo-element content
    document.querySelectorAll("input, textarea, select").forEach((ctrl) => {
      if (isInsideHiddenAncestor(ctrl)) return;
      const tag = ctrl.tagName.toUpperCase();
      if (tag === "SELECT") {
        const opt = ctrl.options[ctrl.selectedIndex];
        if (opt && opt.textContent) visibleTexts.push(opt.textContent.trim());
      } else if (tag === "TEXTAREA") {
        const v = (ctrl.value || ctrl.getAttribute("placeholder") || "").trim();
        if (v) visibleTexts.push(v);
      } else if (tag === "INPUT") {
        const type = (ctrl.getAttribute("type") || "text").toLowerCase();
        if (!["checkbox", "radio", "hidden", "range", "color"].includes(type)) {
          const v = (ctrl.value || ctrl.getAttribute("placeholder") || "").trim();
          if (v) visibleTexts.push(v);
        }
      }
    });

    // Pseudo-element text content (e.g. CSS counters)
    document.querySelectorAll("*").forEach((el) => {
      if (isInsideHiddenAncestor(el)) return;
      for (const pseudo of ["::before", "::after"]) {
        const content = getComputedStyle(el, pseudo).content;
        if (content && content !== "none" && content !== "normal" && content !== '""' && content !== "''") {
          if (/^(counter|counters|attr|url)\s*\(/i.test(content.trim())) continue;
          const clean = content.replace(/^["']|["']$/g, "").trim();
          if (clean && !/^[\u2713\u2714•·—–-]$/.test(clean) && /[a-z0-9]/i.test(clean)) {
            visibleTexts.push(clean);
          }
        }
      }
    });

    const visibleFullLower = visibleTexts.join(" ").toLowerCase();

    // Dynamic leak candidates: non-selected <option>s, .sr-only, .skip-link, closed <details> body
    const leakCandidates = [];
    document.querySelectorAll("select").forEach((sel) => {
      [...sel.options].forEach((opt, idx) => {
        if (idx === sel.selectedIndex) return;
        const t = (opt.textContent || "").replace(/\s+/g, " ").trim();
        if (t.length >= 3 && !visibleFullLower.includes(t.toLowerCase())) {
          leakCandidates.push({ kind: "option", text: t });
        }
      });
    });
    document.querySelectorAll(".sr-only, .skip-link, .visually-hidden").forEach((el) => {
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (t.length >= 3 && !visibleFullLower.includes(t.toLowerCase())) {
        leakCandidates.push({ kind: "sr-only/skip-link", text: t });
      }
    });
    document.querySelectorAll("details:not([open])").forEach((det) => {
      [...det.children].forEach((ch) => {
        if (ch.tagName.toUpperCase() === "SUMMARY") return;
        const t = (ch.textContent || "").replace(/\s+/g, " ").trim();
        if (t.length >= 8 && !visibleFullLower.includes(t.toLowerCase())) {
          leakCandidates.push({ kind: "closed-details", text: t.slice(0, 60) });
        }
      });
    });

    // Horizontal content span (first slide if multi-slide, else whole page)
    const slides = [...document.querySelectorAll(".slide")];
    const scopeBoxes = slides.length >= 2
      ? textBoxes.filter((b) => b.top < slides[0].getBoundingClientRect().bottom)
      : textBoxes;
    let minLeft = Infinity;
    let maxRight = 0;
    for (const b of scopeBoxes) {
      if (b.left < minLeft) minLeft = b.left;
      if (b.right > maxRight) maxRight = b.right;
    }
    if (!Number.isFinite(minLeft)) minLeft = 0;

    // Multi-column check: count distinct rows with 2+ side-by-side non-overlapping text/card blocks
    // separated horizontally by > 180px on roughly the same Y band
    const yBands = [];
    for (const b of scopeBoxes) {
      if (b.top > 2400) continue;
      let placed = false;
      for (const band of yBands) {
        if (Math.abs(band.y - b.top) <= 24) {
          band.xs.push(b.left);
          placed = true;
          break;
        }
      }
      if (!placed) yBands.push({ y: b.top, xs: [b.left] });
    }
    let multiColBands = 0;
    for (const band of yBands) {
      const span = Math.max(...band.xs) - Math.min(...band.xs);
      if (span >= 320) multiColBands += 1;
    }

    const docWidth = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    const docHeight = slides.length >= 2
      ? Math.round(slides[0].getBoundingClientRect().height)
      : Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);

    return {
      fontLinks,
      loadedFonts,
      usedFonts: [...usedFonts],
      visibleText: visibleTexts.join("\n"),
      leakCandidates,
      slideCount: slides.length >= 2 ? slides.length : 1,
      docWidth,
      docHeight,
      contentSpanX: Math.max(0, maxRight - minLeft),
      minLeft,
      maxRight,
      multiColBands,
    };
  });

  const captureWidth = vp.width;
  const captureHeight = Math.min(Math.max(gtData.docHeight, vp.height), MAX_CAPTURE_HEIGHT);
  await page.setViewport({ width: captureWidth, height: captureHeight, deviceScaleFactor: 1 });
  await sleep(150);

  const gtPath = path.join(OUT_DIR, `${slug}-gt.png`);
  await page.screenshot({
    path: gtPath,
    clip: { x: 0, y: 0, width: captureWidth, height: captureHeight },
  });

  await page.close();

  const expectedFonts = [];
  for (const link of gtData.fontLinks) {
    for (const spec of parseGoogleFontsUrl(link)) {
      expectedFonts.push(spec);
    }
  }

  return {
    ...gtData,
    viewportWidth: vp.width,
    viewportHeight: vp.height,
    captureWidth,
    captureHeight,
    gtPath,
    expectedFonts,
    gtWords: normalizeWords(gtData.visibleText),
  };
}

async function computePixelDiff(browser, gtPath, canvasPath, diffPath, options = {}) {
  const [gtBuf, cvBuf] = await Promise.all([fs.readFile(gtPath), fs.readFile(canvasPath)]);
  const gtDataUrl = `data:image/png;base64,${gtBuf.toString("base64")}`;
  const cvDataUrl = `data:image/png;base64,${cvBuf.toString("base64")}`;

  const page = await browser.newPage();
  const result = await page.evaluate(
    async ({ gtUrl, cvUrl, threshold, proportionalSlide }) => {
      const loadImg = (src) =>
        new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = src;
        });

      const [gtImg, cvImg] = await Promise.all([loadImg(gtUrl), loadImg(cvUrl)]);
      const gtAspect = gtImg.width / Math.max(1, gtImg.height);
      const cvAspect = cvImg.width / Math.max(1, cvImg.height);
      const useProportional = Boolean(proportionalSlide && Math.abs(gtAspect - cvAspect) < 0.03 && cvImg.width !== gtImg.width);
      const w = useProportional ? gtImg.width : Math.min(gtImg.width, cvImg.width);
      const h = useProportional ? gtImg.height : Math.min(gtImg.height, cvImg.height);

      const c1 = document.createElement("canvas");
      c1.width = w;
      c1.height = h;
      const ctx1 = c1.getContext("2d");
      ctx1.drawImage(gtImg, 0, 0);
      const d1 = ctx1.getImageData(0, 0, w, h).data;

      const c2 = document.createElement("canvas");
      c2.width = w;
      c2.height = h;
      const ctx2 = c2.getContext("2d");
      if (useProportional) {
        ctx2.drawImage(cvImg, 0, 0, cvImg.width, cvImg.height, 0, 0, w, h);
      } else {
        ctx2.drawImage(cvImg, 0, 0);
      }
      const d2 = ctx2.getImageData(0, 0, w, h).data;

      const diffCanvas = document.createElement("canvas");
      diffCanvas.width = w;
      diffCanvas.height = h;
      const diffCtx = diffCanvas.getContext("2d");
      const diffData = diffCtx.createImageData(w, h);
      const dd = diffData.data;

      let diffPixels = 0;
      let totalAbsErr = 0;
      const totalPixels = w * h;

      for (let i = 0; i < d1.length; i += 4) {
        const dr = Math.abs(d1[i] - d2[i]);
        const dg = Math.abs(d1[i + 1] - d2[i + 1]);
        const db = Math.abs(d1[i + 2] - d2[i + 2]);
        const maxD = Math.max(dr, dg, db);
        totalAbsErr += (dr + dg + db) / 3;
        if (maxD > threshold) {
          diffPixels += 1;
          dd[i] = 239;
          dd[i + 1] = 35;
          dd[i + 2] = 60;
          dd[i + 3] = 255;
        } else {
          // Desaturated faint reference
          const lum = Math.round(0.299 * d1[i] + 0.587 * d1[i + 1] + 0.114 * d1[i + 2]);
          const muted = Math.round(255 - (255 - lum) * 0.28);
          dd[i] = muted;
          dd[i + 1] = muted;
          dd[i + 2] = muted;
          dd[i + 3] = 255;
        }
      }
      diffCtx.putImageData(diffData, 0, 0);

      // Build 3-panel composite (GT | Canvas | Diff) scaled down slightly if huge so view_image is crisp
      const scale = w > 1100 ? 0.5 : 0.75;
      const pw = Math.round(w * scale);
      const ph = Math.round(h * scale);
      const headerH = 30;
      const gap = 8;
      const comp = document.createElement("canvas");
      comp.width = pw * 3 + gap * 2;
      comp.height = ph + headerH;
      const cctx = comp.getContext("2d");
      cctx.fillStyle = "#0f172a";
      cctx.fillRect(0, 0, comp.width, comp.height);
      cctx.fillStyle = "#f8fafc";
      cctx.font = "bold 14px system-ui, sans-serif";
      cctx.fillText(`GROUND TRUTH (${gtImg.width}x${gtImg.height})`, 10, 20);
      cctx.fillText(`FLATTENED CANVAS (${cvImg.width}x${cvImg.height})`, pw + gap + 10, 20);
      cctx.fillText(
        `PIXEL DIFF (${((diffPixels / Math.max(1, totalPixels)) * 100).toFixed(1)}%)`,
        (pw + gap) * 2 + 10,
        20,
      );
      cctx.drawImage(gtImg, 0, 0, w, h, 0, headerH, pw, ph);
      cctx.drawImage(c2, 0, 0, w, h, pw + gap, headerH, pw, ph);
      cctx.drawImage(diffCanvas, 0, 0, w, h, (pw + gap) * 2, headerH, pw, ph);

      return {
        comparedWidth: w,
        comparedHeight: h,
        gtWidth: gtImg.width,
        gtHeight: gtImg.height,
        canvasWidth: cvImg.width,
        canvasHeight: cvImg.height,
        pixelDiffPct: Math.round((diffPixels / Math.max(1, totalPixels)) * 1000) / 10,
        meanAbsErr: Math.round((totalAbsErr / Math.max(1, totalPixels)) * 10) / 10,
        compositePngBase64: comp.toDataURL("image/png").split(",")[1],
      };
    },
    { gtUrl: gtDataUrl, cvUrl: cvDataUrl, threshold: PIXEL_DIFF_THRESHOLD, proportionalSlide: Boolean(options.proportionalSlide) },
  );

  await page.close();
  await fs.writeFile(diffPath, Buffer.from(result.compositePngBase64, "base64"));
  delete result.compositePngBase64;
  return result;
}

async function runHostedFixture({ browser, mcpBaseUrl, hostBaseUrl, hostHarness, slug, rawHtml, gt }) {
  const mcpUrl = `${mcpBaseUrl}/mcp`;
  const titleMatch = rawHtml.match(/<title>([^<]+)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : slug;

  // 1. Real MCP tools/call open_slide_canvas
  const toolArgs = { html: rawHtml, title };
  const toolResult = await callMcp(mcpUrl, "tools/call", { name: "open_slide_canvas", arguments: toolArgs }, 1);
  const deckId = toolResult?.structuredContent?.deckId || null;

  // 2. Real MCP resources/read ui://html-canvas/editor.html
  const resourceResult = await callMcp(mcpUrl, "resources/read", { uri: "ui://html-canvas/editor.html" }, 2);
  const resourceEntry = resourceResult?.contents?.[0];
  if (!resourceEntry?.text) {
    throw new Error(`resources/read returned no HTML for ${slug}`);
  }
  const cspMeta = resourceEntry._meta?.ui?.csp || {};
  const cspHeader = buildStrictCspHeader(cspMeta);

  // Register run on the host harness server
  const runId = `${slug}-${Date.now()}`;
  hostHarness.runs.set(runId, {
    appHtml: resourceEntry.text,
    cspHeader,
    toolArgs,
    toolResult,
  });

  const page = await browser.newPage();
  await page.setViewport({ width: HOSTED_IFRAME_WIDTH, height: HOSTED_IFRAME_HEIGHT, deviceScaleFactor: 1 });

  const consoleErrors = [];
  const cspErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  const cdp = await page.createCDPSession();
  await cdp.send("Log.enable");
  cdp.on("Log.entryAdded", ({ entry }) => {
    const text = entry?.text || "";
    if (/Content Security Policy|Refused to (load|execute|connect|frame|apply|display)/i.test(text)) {
      cspErrors.push(text);
    }
    if (entry?.level === "error") {
      consoleErrors.push(text);
    }
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      consoleErrors.push(text);
      if (/Content Security Policy|Refused to (load|execute|connect|frame|apply|display)/i.test(text)) {
        cspErrors.push(text);
      }
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
  });
  page.on("requestfailed", (req) => {
    const errText = req.failure()?.errorText || "";
    if (errText === "net::ERR_ABORTED") return;
    failedRequests.push(`${req.url()} (${errText})`);
    if (/ERR_BLOCKED_BY_CSP/i.test(errText)) {
      cspErrors.push(`Blocked by CSP: ${req.url()}`);
    }
  });

  await page.goto(`${hostBaseUrl}/host/${encodeURIComponent(runId)}`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });

  // Locate the sandboxed iframe
  let appFrame = null;
  for (let i = 0; i < 60; i++) {
    appFrame = page.frames().find((f) => f.url().includes(`/sandbox-app/${encodeURIComponent(runId)}`));
    if (appFrame) break;
    await sleep(100);
  }
  if (!appFrame) throw new Error(`Sandboxed iframe never attached for ${slug}`);

  // Wait for hosted overlay to hide AND flattening to complete
  const waitDeadline = Date.now() + 30_000;
  let lastCount = -1;
  let stableTicks = 0;
  let flattenedOnServer = false;

  while (Date.now() < waitDeadline) {
    const state = await appFrame
      .evaluate(() => {
        const overlay = document.getElementById("hosted-loading");
        const overlayHidden = !overlay || overlay.hidden;
        const els = document.querySelectorAll("#slide .el").length;
        const status = document.getElementById("status")?.textContent?.trim() || "";
        return { overlayHidden, els, status };
      })
      .catch(() => ({ overlayHidden: false, els: 0, status: "" }));

    if (deckId && !flattenedOnServer) {
      try {
        const deckRes = await fetch(`${mcpBaseUrl}/api/decks/${encodeURIComponent(deckId)}`);
        if (deckRes.ok) {
          const d = await deckRes.json();
          if (!d.rawHtml && d.slides?.some((s) => s.components?.length > 0)) {
            flattenedOnServer = true;
          }
        }
      } catch {
        // ignore transient poll
      }
    }

    if (state.overlayHidden && state.els > 0) {
      if (state.els === lastCount && (flattenedOnServer || state.status === "Saved" || state.status === "Ready")) {
        stableTicks += 1;
        if (stableTicks >= 4) break;
      } else {
        stableTicks = 0;
        lastCount = state.els;
      }
    }
    await sleep(250);
  }

  // Wait for fonts & settle inside iframe
  await appFrame.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => setTimeout(r, 400));
  });

  // Capture hosted 700px inline iframe view
  const hostedPath = path.join(OUT_DIR, `${slug}-hosted-iframe.png`);
  await page.screenshot({ path: hostedPath });

  // Measure across all slides (clicking thumbnails for multi-slide decks)
  const slideCountInUi = await appFrame.evaluate(() => {
    const thumbs = document.querySelectorAll("#thumbs .thumb");
    return Math.max(1, thumbs.length);
  });

  const inspectActiveSlide = async (slideIdx, leakCandidates) => {
    return appFrame.evaluate(
      ({ slideIdx, leakCandidates }) => {
        const slide = document.getElementById("slide");
        if (!slide) return null;
        const slideRect = slide.getBoundingClientRect();
        const slideW = slide.offsetWidth || parseFloat(slide.style.width) || 1280;
        const slideH = slide.offsetHeight || parseFloat(slide.style.height) || 720;
        const scale = slideRect.width > 0 ? slideRect.width / slideW : 1;

        const els = [...slide.querySelectorAll(".el")];
        const clippedSamples = [];
        const textLayerRects = [];
        const visibleTexts = [];
        const leaks = [];
        const usedFonts = new Set();

        const leakSetLower = leakCandidates.map((c) => ({ ...c, lower: c.text.toLowerCase() }));

        let minLeft = Infinity;
        let maxRight = 0;
        let maxBottom = slideH;
        const yBands = [];

        for (const el of els) {
          const id = el.dataset.id || "";
          const type = el.dataset.type || "";
          const csEl = getComputedStyle(el);
          if (csEl.display === "none" || csEl.visibility === "hidden" || parseFloat(csEl.opacity) === 0) continue;

          const x = parseFloat(el.style.left) || 0;
          const y = parseFloat(el.style.top) || 0;
          const w = parseFloat(el.style.width) || el.offsetWidth || 0;
          const h = parseFloat(el.style.height) || el.offsetHeight || 0;

          if (y + h > maxBottom) maxBottom = y + h;

          // Ignore full-bleed background shapes for horizontal content span
          const isFullBleedBg = type === "container" && w >= slideW * 0.96 && x <= slideW * 0.03;
          if (!isFullBleedBg && w > 4 && h > 4) {
            if (x < minLeft) minLeft = x;
            if (x + w > maxRight) maxRight = x + w;
          }

          if (type === "text" || type === "input") {
            const textNode = el.querySelector(".text") || el;
            const rawVal = textNode instanceof HTMLTextAreaElement || textNode instanceof HTMLInputElement
              ? textNode.value
              : (textNode.innerText || textNode.textContent || "");
            const rawText = rawVal.replace(/\s+/g, " ").trim();
            const placeholder = (textNode.getAttribute("data-placeholder") || "").trim();
            const effectiveText = rawText || placeholder;
            if (effectiveText) {
              visibleTexts.push(effectiveText);
              const tcs = getComputedStyle(textNode);
              const primaryFam = tcs.fontFamily.split(",")[0].replace(/^["']|["']$/g, "").trim();
              usedFonts.add(`${primaryFam}:${tcs.fontWeight}`);

              // Multi-column tracking on top 2400px
              if (y <= 2400) {
                let placed = false;
                for (const band of yBands) {
                  if (Math.abs(band.y - y) <= 24) {
                    band.xs.push(x);
                    placed = true;
                    break;
                  }
                }
                if (!placed) yBands.push({ y, xs: [x] });
              }

              // Clipping / overflow detection (in unscaled CSS px)
              const sw = textNode.scrollWidth;
              const cw = textNode.clientWidth;
              const sh = textNode.scrollHeight;
              const ch = textNode.clientHeight;
              const overflowX = sw - cw;
              const overflowY = sh - ch;
              if (overflowX > 2 || overflowY > 2) {
                clippedSamples.push({
                  slide: slideIdx,
                  id,
                  type,
                  text: effectiveText.slice(0, 60),
                  clientW: cw,
                  scrollW: sw,
                  clientH: ch,
                  scrollH: sh,
                  overflowX: Math.round(overflowX),
                  overflowY: Math.round(overflowY),
                });
              }

              // Collect actual glyph rects via Range for overlap detection
              const rects = [];
              const tw = document.createTreeWalker(textNode, NodeFilter.SHOW_TEXT);
              let tn;
              while ((tn = tw.nextNode())) {
                if (!(tn.textContent || "").trim()) continue;
                const r = document.createRange();
                r.selectNodeContents(tn);
                for (const cr of r.getClientRects()) {
                  if (cr.width < 1 || cr.height < 1) continue;
                  rects.push({
                    left: (cr.left - slideRect.left) / scale,
                    right: (cr.right - slideRect.left) / scale,
                    top: (cr.top - slideRect.top) / scale,
                    bottom: (cr.bottom - slideRect.top) / scale,
                  });
                }
              }
              if (rects.length) {
                textLayerRects.push({ id, text: effectiveText.slice(0, 50), rects });
              }

              // Leak checks
              if (/^on$/i.test(effectiveText)) {
                leaks.push({ slide: slideIdx, id, kind: "checkbox-on", text: effectiveText });
              }
              const lower = effectiveText.toLowerCase();
              for (const cand of leakSetLower) {
                if (lower.includes(cand.lower)) {
                  leaks.push({ slide: slideIdx, id, kind: cand.kind, text: cand.text.slice(0, 60) });
                }
              }
            }
          } else if (type === "html") {
            const rawText = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
            if (rawText) {
              visibleTexts.push(rawText);
              const lower = rawText.toLowerCase();
              for (const cand of leakSetLower) {
                if (lower.includes(cand.lower)) {
                  leaks.push({ slide: slideIdx, id, kind: cand.kind, text: cand.text.slice(0, 60) });
                }
              }
            }
          } else if (type === "arrow") {
            const lbl = el.querySelector(".arrow-label");
            const t = (lbl?.textContent || "").replace(/\s+/g, " ").trim();
            if (t) visibleTexts.push(t);
          } else if (type === "image") {
            const img = el.querySelector("img");
            const src = img?.getAttribute("src") || "";
            if (src.startsWith("data:image/svg+xml")) {
              try {
                const comma = src.indexOf(",");
                if (comma > 0) {
                  const meta = src.slice(0, comma);
                  const payload = src.slice(comma + 1);
                  const svgStr = meta.includes(";base64") ? atob(payload) : decodeURIComponent(payload);
                  const doc = new DOMParser().parseFromString(svgStr, "image/svg+xml");
                  const texts = [...doc.querySelectorAll("text, tspan")].map((n) => (n.textContent || "").trim()).filter(Boolean);
                  if (texts.length) visibleTexts.push(texts.join(" "));
                }
              } catch {}
            }
          }
        }

        // Pairwise text overlap detection (>8px horizontal AND >4px vertical)
        const overlaps = [];
        for (let i = 0; i < textLayerRects.length; i++) {
          const A = textLayerRects[i];
          for (let j = i + 1; j < textLayerRects.length; j++) {
            const B = textLayerRects[j];
            let worstArea = 0;
            let bestHit = null;
            for (const ra of A.rects) {
              for (const rb of B.rects) {
                const iw = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
                const ih = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
                if (iw > 8 && ih > 4) {
                  const area = iw * ih;
                  if (area > worstArea) {
                    worstArea = area;
                    bestHit = { iw: Math.round(iw), ih: Math.round(ih) };
                  }
                }
              }
            }
            if (bestHit) {
              overlaps.push({
                slide: slideIdx,
                aId: A.id,
                bId: B.id,
                aText: A.text,
                bText: B.text,
                interW: bestHit.iw,
                interH: bestHit.ih,
              });
            }
          }
        }

        let multiColBands = 0;
        for (const band of yBands) {
          const span = Math.max(...band.xs) - Math.min(...band.xs);
          if (span >= 320) multiColBands += 1;
        }

        const loadedFonts = [];
        for (const f of document.fonts) {
          if (f.status === "loaded") {
            loadedFonts.push({
              family: f.family.replace(/^["']|["']$/g, ""),
              weight: Number(f.weight) || f.weight,
              style: f.style,
            });
          }
        }

        return {
          slideIdx,
          slideW: Math.round(slideW),
          slideH: Math.round(slideH),
          contentMaxBottom: Math.round(maxBottom),
          mode: slide.dataset.mode || "free",
          layerCount: els.length,
          clippedSamples,
          overlaps,
          leaks,
          visibleText: visibleTexts.join("\n"),
          contentSpanX: Number.isFinite(minLeft) ? Math.max(0, Math.round(maxRight - minLeft)) : 0,
          multiColBands,
          loadedFonts,
          usedFonts: [...usedFonts],
          origin: window.origin,
        };
      },
      { slideIdx, leakCandidates },
    );
  };

  const slideMetrics = [];
  for (let i = 0; i < slideCountInUi; i++) {
    if (i > 0) {
      await appFrame.evaluate((idx) => {
        const thumb = document.querySelector(`#thumbs .thumb[data-index="${idx}"]`);
        if (thumb instanceof HTMLElement) thumb.click();
      }, i);
      await sleep(250);
    }
    const m = await inspectActiveSlide(i, gt.leakCandidates);
    if (m) slideMetrics.push(m);
  }

  // Switch back to slide 0 for 1:1 unscaled canvas capture
  if (slideCountInUi > 1) {
    await appFrame.evaluate(() => {
      const thumb = document.querySelector('#thumbs .thumb[data-index="0"]');
      if (thumb instanceof HTMLElement) thumb.click();
    });
    await sleep(250);
  }

  const firstSlide = slideMetrics[0] || {
    slideW: gt.captureWidth,
    slideH: gt.captureHeight,
    contentMaxBottom: gt.captureHeight,
    loadedFonts: [],
    contentSpanX: 0,
    multiColBands: 0,
    layerCount: 0,
    mode: "free",
    origin: "null",
  };

  const canvasCaptureW = firstSlide.slideW || gt.captureWidth;
  const canvasCaptureH = Math.min(
    Math.max(firstSlide.slideH, firstSlide.mode === "free" ? firstSlide.contentMaxBottom : firstSlide.slideH),
    MAX_CAPTURE_HEIGHT,
  );

  // Temporarily expand host viewport + iframe & pin #slide at 1:1 unscaled (0,0) for clean visual diff
  await page.setViewport({ width: canvasCaptureW, height: canvasCaptureH, deviceScaleFactor: 1 });
  await page.evaluate(
    ({ w, h }) => {
      const frame = document.getElementById("mcp-app-frame");
      if (frame) {
        frame.style.width = `${w}px`;
        frame.style.height = `${h}px`;
      }
    },
    { w: canvasCaptureW, h: canvasCaptureH },
  );

  await appFrame.evaluate(
    ({ w, h }) => {
      const style = document.createElement("style");
      style.id = "bench-1to1-capture";
      style.textContent = `
        header, aside, #overlay, #props, .filmstrip, .topbar, #hosted-loading, .statusbar {
          display: none !important;
        }
        html, body, #app, .workspace, .viewport-wrap, #viewport {
          margin: 0 !important;
          padding: 0 !important;
          width: ${w}px !important;
          height: ${h}px !important;
          overflow: hidden !important;
          background: transparent !important;
        }
        #stage {
          transform: none !important;
          position: static !important;
          width: ${w}px !important;
          height: ${h}px !important;
        }
        #slide {
          position: fixed !important;
          left: 0 !important;
          top: 0 !important;
          margin: 0 !important;
          width: ${w}px !important;
          min-height: ${h}px !important;
          border-radius: 0 !important;
          box-shadow: none !important;
          outline: none !important;
          z-index: 999999 !important;
        }
      `;
      document.head.append(style);
    },
    { w: canvasCaptureW, h: canvasCaptureH },
  );

  await appFrame.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await sleep(150);

  const canvasPath = path.join(OUT_DIR, `${slug}-canvas.png`);
  await page.screenshot({
    path: canvasPath,
    clip: { x: 0, y: 0, width: canvasCaptureW, height: canvasCaptureH },
  });

  await page.close();
  hostHarness.runs.delete(runId);

  // Aggregate metrics across all slides
  const allClipped = slideMetrics.flatMap((s) => s.clippedSamples);
  const allOverlaps = slideMetrics.flatMap((s) => s.overlaps);
  const allLeaks = slideMetrics.flatMap((s) => s.leaks);
  const allCanvasText = slideMetrics.map((s) => s.visibleText).join("\n");
  const totalLayers = slideMetrics.reduce((acc, s) => acc + s.layerCount, 0);

  const coverage = computeWordCoverage(gt.gtWords, normalizeWords(allCanvasText));

  // Font comparison: check every expected Google Font family + weight
  const loadedSet = new Set(
    firstSlide.loadedFonts.map((f) => `${f.family.toLowerCase()}:${String(f.weight)}`),
  );
  const loadedFamilies = [...new Set(firstSlide.loadedFonts.map((f) => f.family))];
  const loadedFamiliesLower = new Set(loadedFamilies.map((f) => f.toLowerCase()));

  const expectedFamilyNames = gt.expectedFonts.map((e) => e.family);
  const missingFamilies = [];
  const missingWeights = [];
  for (const spec of gt.expectedFonts) {
    const famLower = spec.family.toLowerCase();
    if (!loadedFamiliesLower.has(famLower)) {
      missingFamilies.push(spec.family);
    }
    for (const w of spec.weights) {
      if (!loadedSet.has(`${famLower}:${w}`)) {
        missingWeights.push(`${spec.family}:${w}`);
      }
    }
  }

  // Pixel diff
  const diffPath = path.join(OUT_DIR, `${slug}-diff.png`);
  const diff = await computePixelDiff(browser, gt.gtPath, canvasPath, diffPath, { proportionalSlide: firstSlide.mode === "slide" });

  const gtNormSpan = gt.contentSpanX / Math.max(1, gt.viewportWidth);
  const cvNormSpan = firstSlide.contentSpanX / Math.max(1, firstSlide.slideW || gt.viewportWidth);
  const layoutWidthRatio =
    gtNormSpan > 0 ? Math.round((cvNormSpan / gtNormSpan) * 100) / 100 : 1;

  // Deduplicate console/CSP errors
  const uniqConsole = [...new Set(consoleErrors)];
  const uniqCsp = [...new Set(cspErrors)];

  return {
    slug,
    title,
    deckId,
    iframeOrigin: firstSlide.origin,
    mode: firstSlide.mode,
    slideCount: { expected: gt.slideCount, actual: slideCountInUi },
    totalLayers,
    dimensions: {
      gt: `${gt.captureWidth}x${gt.captureHeight}`,
      canvas: `${canvasCaptureW}x${canvasCaptureH}`,
      gtDocHeight: gt.docHeight,
      canvasMaxBottom: firstSlide.contentMaxBottom,
    },
    consoleErrors: uniqConsole.length,
    cspErrors: uniqCsp.length,
    pageErrors: pageErrors.length,
    consoleErrorSamples: uniqConsole.slice(0, 5),
    cspErrorSamples: uniqCsp.slice(0, 5),
    pageErrorSamples: pageErrors.slice(0, 5),
    failedRequests: failedRequests.slice(0, 5),
    fonts: {
      expectedFamilies: expectedFamilyNames,
      loadedFamilies,
      missingFamilies,
      missingWeights,
      loadedCount: firstSlide.loadedFonts.length,
    },
    clippedTextBoxes: allClipped.length,
    clippedSamples: allClipped.slice(0, 10),
    textOverlaps: allOverlaps.length,
    overlapSamples: allOverlaps.slice(0, 10),
    leakedArtifacts: allLeaks.length,
    leakSamples: allLeaks.slice(0, 10),
    textCoveragePct: coverage.pct,
    textCoverageDetail: {
      matched: coverage.matched,
      total: coverage.total,
      missingSamples: coverage.missingSamples,
    },
    layoutWidthRatio,
    multiColumn: {
      gtBands: gt.multiColBands,
      canvasBands: firstSlide.multiColBands,
    },
    pixelDiffPct: diff.pixelDiffPct,
    meanAbsErr: diff.meanAbsErr,
    artifacts: {
      gt: gt.gtPath,
      hostedIframe: hostedPath,
      canvas: canvasPath,
      diff: diffPath,
    },
  };
}

function pad(str, len, right = false) {
  const s = String(str);
  if (s.length >= len) return s.slice(0, len);
  return right ? " ".repeat(len - s.length) + s : s + " ".repeat(len - s.length);
}

function printScorecard(results) {
  console.log("\n=== HTML Canvas Editor — Visual Fidelity Benchmark Scorecard ===\n");
  const header = [
    pad("Fixture", 27),
    pad("Mode", 6),
    pad("Slides", 6, true),
    pad("Layers", 6, true),
    pad("CSP/Err", 7, true),
    pad("MissWgt", 7, true),
    pad("Clip", 5, true),
    pad("Ovlp", 5, true),
    pad("Leak", 5, true),
    pad("TxtCov%", 8, true),
    pad("W-Ratio", 7, true),
    pad("PixDiff%", 9, true),
  ].join(" | ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const r of results) {
    const row = [
      pad(r.slug, 27),
      pad(r.mode, 6),
      pad(`${r.slideCount.actual}/${r.slideCount.expected}`, 6, true),
      pad(r.totalLayers, 6, true),
      pad(`${r.cspErrors}/${r.consoleErrors}`, 7, true),
      pad(r.fonts.missingWeights.length, 7, true),
      pad(r.clippedTextBoxes, 5, true),
      pad(r.textOverlaps, 5, true),
      pad(r.leakedArtifacts, 5, true),
      pad(`${r.textCoveragePct.toFixed(1)}%`, 8, true),
      pad(r.layoutWidthRatio.toFixed(2), 7, true),
      pad(`${r.pixelDiffPct.toFixed(1)}%`, 9, true),
    ].join(" | ");
    console.log(row);
  }

  const avgPix = results.reduce((a, r) => a + r.pixelDiffPct, 0) / Math.max(1, results.length);
  const avgCov = results.reduce((a, r) => a + r.textCoveragePct, 0) / Math.max(1, results.length);
  const sumClip = results.reduce((a, r) => a + r.clippedTextBoxes, 0);
  const sumOvlp = results.reduce((a, r) => a + r.textOverlaps, 0);
  const sumLeak = results.reduce((a, r) => a + r.leakedArtifacts, 0);
  const sumCsp = results.reduce((a, r) => a + r.cspErrors, 0);
  const sumMissW = results.reduce((a, r) => a + r.fonts.missingWeights.length, 0);

  console.log("-".repeat(header.length));
  console.log(
    `Totals/Avgs across ${results.length} fixtures: ` +
      `CSP=${sumCsp} | MissWeights=${sumMissW} | Clipped=${sumClip} | Overlaps=${sumOvlp} | Leaks=${sumLeak} | ` +
      `AvgTxtCov=${avgCov.toFixed(1)}% | AvgPixDiff=${avgPix.toFixed(1)}%\n`,
  );
}

async function main() {
  const filterArg = process.argv[2]?.trim();
  await fs.mkdir(OUT_DIR, { recursive: true });

  const entries = (await fs.readdir(FIXTURES_DIR))
    .filter((f) => f.endsWith(".html"))
    .sort()
    .filter((f) => !filterArg || f.includes(filterArg));

  if (!entries.length) {
    throw new Error(`No fixtures found in ${FIXTURES_DIR}${filterArg ? ` matching "${filterArg}"` : ""}`);
  }

  const mcpPort = await getFreePort();
  const hostPort = await getFreePort();
  const mcpBaseUrl = `http://127.0.0.1:${mcpPort}`;
  const hostBaseUrl = `http://127.0.0.1:${hostPort}`;

  const serverLogs = [];
  const tsxBin = path.join(ROOT_DIR, "node_modules", ".bin", "tsx");
  const mcpProc = spawn(tsxBin, ["main.ts"], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(mcpPort),
      PUBLIC_URL: mcpBaseUrl,
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  mcpProc.stdout.on("data", (d) => serverLogs.push(d.toString()));
  mcpProc.stderr.on("data", (d) => serverLogs.push(d.toString()));

  const hostHarness = startHostHarnessServer(`${mcpBaseUrl}/mcp`);
  await new Promise((resolve) => hostHarness.server.listen(hostPort, "127.0.0.1", resolve));

  let browser;
  try {
    await waitForHealth(mcpBaseUrl);
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--font-render-hinting=none",
      ],
    });

    const results = [];
    for (const file of entries) {
      const slug = file.replace(/\.html$/i, "");
      const rawHtml = await fs.readFile(path.join(FIXTURES_DIR, file), "utf8");
      hostHarness.fixtures.set(slug, rawHtml);

      process.stderr.write(`[benchmark] Running ${slug}...\n`);
      const gt = await analyzeGroundTruth(
        browser,
        `${hostBaseUrl}/fixture/${encodeURIComponent(slug)}`,
        slug,
        rawHtml,
      );
      const res = await runHostedFixture({
        browser,
        mcpBaseUrl,
        hostBaseUrl,
        hostHarness,
        slug,
        rawHtml,
        gt,
      });
      results.push(res);
    }

    const reportPath = path.join(OUT_DIR, "benchmark-report.json");
    await fs.writeFile(
      reportPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          chromePath: CHROME_PATH,
          hostedIframeSize: `${HOSTED_IFRAME_WIDTH}x${HOSTED_IFRAME_HEIGHT}`,
          fixtures: results,
        },
        null,
        2,
      ),
    );

    printScorecard(results);
    console.log(`Detailed JSON report: ${reportPath}`);
    console.log(`Screenshots & diffs:  ${OUT_DIR}/`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    hostHarness.server.close();
    mcpProc.kill("SIGTERM");
    await sleep(200);
    if (mcpProc.exitCode === null) mcpProc.kill("SIGKILL");
  }
}

main().catch((err) => {
  console.error("[benchmark] FATAL:", err);
  process.exit(1);
});
