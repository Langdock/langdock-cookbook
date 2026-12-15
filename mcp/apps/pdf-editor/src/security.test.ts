import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Request } from "express";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import { createApp, publicBaseUrl } from "../main.ts";
import { createServer, readEditorHtml } from "../server.ts";
import { getFontRegistry } from "./asset/fonts.ts";
import { assetStore } from "./asset/store.ts";
import type { AssetPage, Block } from "./asset/types.ts";
import {
  MAX_ASSET_PAGES,
  MAX_BLOCKS_PER_PAGE,
  MAX_DOC_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_SVG_BYTES,
  MAX_TABLE_CELL_LENGTH,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  MAX_TEXT_CONTENT_LENGTH,
  validatePages,
  validateSvgContent,
} from "./asset/validate.ts";
import {
  docStore,
  MAX_COMPONENTS_PER_PAGE,
  MAX_PDF_BYTES,
  MAX_PDF_DOC_IMAGE_BYTES,
  MAX_PDF_DOC_PAGES,
  MAX_PDF_DOC_TOTAL_IMAGE_BYTES,
  MAX_POINTS_PER_COMPONENT,
  UnknownDocumentError,
  validatePdfDoc,
} from "./store.ts";
import { blankPage, defaultComponent, emptyDoc, type PdfDoc } from "./types.ts";

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withServer<T>(
  appFactory: () => ReturnType<typeof createApp>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const app = appFactory();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function blankPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  return doc.save();
}

const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const VALID_1X1_PNG_DATA_URL = `data:image/png;base64,${VALID_1X1_PNG_BASE64}`;

function mockReq(headers: Record<string, string | undefined>, protocol = "http"): Request {
  return { headers, protocol } as unknown as Request;
}

// ---- 1. publicBaseUrl & Host / Proxy Header Spoofing ----

test("publicBaseUrl prevents x-forwarded-* spoofing unless TRUST_PROXY is enabled and enforces ALLOWED_HOSTS and PUBLIC_URL", async () => {
  await withEnv(
    { PUBLIC_URL: undefined, RAILWAY_PUBLIC_DOMAIN: undefined, TRUST_PROXY: undefined, ALLOWED_HOSTS: undefined },
    () => {
      const req = mockReq({
        host: "app.example.com:8789",
        "x-forwarded-host": "evil.attacker.com",
        "x-forwarded-proto": "https",
      });
      assert.equal(publicBaseUrl(req), "http://app.example.com:8789");

      const malformed = mockReq({ host: 'evil.com/<script>alert(1)</script>' });
      assert.match(publicBaseUrl(malformed), /^http:\/\/localhost:\d+$/);
    },
  );

  await withEnv(
    { PUBLIC_URL: undefined, RAILWAY_PUBLIC_DOMAIN: undefined, TRUST_PROXY: "true", ALLOWED_HOSTS: "trusted.example.com" },
    () => {
      const trusted = mockReq({
        host: "internal:8080",
        "x-forwarded-host": "trusted.example.com, proxy.internal",
        "x-forwarded-proto": "https, http",
      });
      assert.equal(publicBaseUrl(trusted), "https://trusted.example.com");

      const spoofed = mockReq({
        host: "evil.attacker.com",
        "x-forwarded-host": "evil.attacker.com",
        "x-forwarded-proto": "javascript",
      });
      assert.match(publicBaseUrl(spoofed), /^http:\/\/localhost:\d+$/);
    },
  );

  await withEnv(
    { PUBLIC_URL: "https://canonical.example.com/pdf/", RAILWAY_PUBLIC_DOMAIN: "ignored.up.railway.app", TRUST_PROXY: "true" },
    () => {
      const req = mockReq({ host: "evil.com", "x-forwarded-host": "evil.com", "x-forwarded-proto": "http" });
      assert.equal(publicBaseUrl(req), "https://canonical.example.com/pdf");
    },
  );
});

// ---- 2. CORS Allowlist ----

test("CORS allowlists null, same origin, and ALLOWED_ORIGINS while rejecting arbitrary origins and preserving * on /assets", async () => {
  await withEnv({ ALLOWED_ORIGINS: "https://partner.example.com", PUBLIC_URL: undefined, RAILWAY_PUBLIC_DOMAIN: undefined }, async () => {
    await withServer(() => createApp({ requireEditorHtml: true }), async (baseUrl) => {
      const evilRes = await fetch(`${baseUrl}/api/fonts`, { headers: { Origin: "https://evil.com" } });
      assert.equal(evilRes.status, 200);
      assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

      const nullRes = await fetch(`${baseUrl}/api/fonts`, { headers: { Origin: "null" } });
      assert.equal(nullRes.headers.get("access-control-allow-origin"), "null");
      assert.equal(nullRes.headers.get("access-control-allow-credentials"), null);

      const sameRes = await fetch(`${baseUrl}/api/fonts`, { headers: { Origin: baseUrl } });
      assert.equal(sameRes.headers.get("access-control-allow-origin"), baseUrl);

      const allowedRes = await fetch(`${baseUrl}/api/fonts`, { headers: { Origin: "https://partner.example.com" } });
      assert.equal(allowedRes.headers.get("access-control-allow-origin"), "https://partner.example.com");

      const editorHtml = await (await fetch(`${baseUrl}/editor`)).text();
      const assetMatch = editorHtml.match(/src="([^"]+\/assets\/[^"]+\.js)"/);
      assert.ok(assetMatch, "expected asset script URL in /editor");
      const assetRes = await fetch(assetMatch[1]!, { headers: { Origin: "https://any-iframe.example" } });
      assert.equal(assetRes.status, 200);
      assert.equal(assetRes.headers.get("access-control-allow-origin"), "*");
    });
  });
});

// ---- 3. MCP Auth & Standalone Create Gate ----

test("requireMcpAuth enforces timingSafeEqual Bearer token and REQUIRE_MCP_AUTH=true returns 503 when unset", async () => {
  await withEnv({ REQUIRE_MCP_AUTH: "true", MCP_AUTH_TOKEN: undefined }, async () => {
    await withServer(() => createApp(), async (baseUrl) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 503);
    });
  });

  await withEnv({ REQUIRE_MCP_AUTH: "true", MCP_AUTH_TOKEN: "super-secret-token-value" }, async () => {
    await withServer(() => createApp(), async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(missing.status, 401);

      const wrongLen = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer short" },
        body: "{}",
      });
      assert.equal(wrongLen.status, 401);

      const wrongSameLen = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer super-secret-token-valuX" },
        body: "{}",
      });
      assert.equal(wrongSameLen.status, 401);

      const valid = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer super-secret-token-value",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "security-test", version: "1.0.0" },
          },
        }),
      });
      assert.equal(valid.status, 200);
    });
  });
});

test("DISABLE_STANDALONE_CREATE=true blocks unauthenticated POST /api/docs and /api/assets with 403 unless Bearer token matches", async () => {
  const pdfBase64 = Buffer.from(await blankPdfBytes()).toString("base64");
  await withEnv({ DISABLE_STANDALONE_CREATE: "true", MCP_AUTH_TOKEN: "create-token-123" }, async () => {
    await withServer(() => createApp(), async (baseUrl) => {
      const docsDenied = await fetch(`${baseUrl}/api/docs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Blocked" }),
      });
      assert.equal(docsDenied.status, 403);

      const assetsDenied = await fetch(`${baseUrl}/api/assets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base64: pdfBase64, fileName: "test.pdf" }),
      });
      assert.equal(assetsDenied.status, 403);

      const docsAllowed = await fetch(`${baseUrl}/api/docs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer create-token-123" },
        body: JSON.stringify({ title: "Allowed" }),
      });
      assert.equal(docsAllowed.status, 200);
    });
  });
});

// ---- 4. Rate Limiter, Body Limits, and /merge Size Cap ----

test("Rate limiter returns 429 with Retry-After header when RATE_LIMIT_MAX is exceeded", async () => {
  await withEnv({ RATE_LIMIT_MAX: "2", DISABLE_STANDALONE_CREATE: undefined }, async () => {
    await withServer(() => createApp(), async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/docs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "One" }),
      });
      assert.equal(r1.status, 200);

      const r2 = await fetch(`${baseUrl}/api/docs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Two" }),
      });
      assert.equal(r2.status, 200);

      const r3 = await fetch(`${baseUrl}/api/docs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Three" }),
      });
      assert.equal(r3.status, 429);
      const retryAfter = Number(r3.headers.get("retry-after"));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
    });
  });
});

test("Per-route body limits enforce 10mb on standard JSON routes, 60mb on large JSON routes, and MAX_PDF_BYTES on /merge", async () => {
  await withEnv({ RATE_LIMIT_MAX: "100", DISABLE_STANDALONE_CREATE: undefined }, async () => {
    await withServer(() => createApp(), async (baseUrl) => {
      const doc = docStore.createBlank("BodyLimitTest");
      const over10MbJson = JSON.stringify({ ...doc, pad: "a".repeat(11 * 1024 * 1024) });
      const putTooLarge = await fetch(`${baseUrl}/api/docs/${doc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: over10MbJson,
      });
      assert.equal(putTooLarge.status, 413);
      assert.deepEqual(await putTooLarge.json(), { error: "Request payload too large" });

      // /api/snapshots uses 60mb limit so 11 MB JSON passes body parser and fails validation (400), not 413.
      const snap11Mb = await fetch(`${baseUrl}/api/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pad: "a".repeat(11 * 1024 * 1024) }),
      });
      assert.equal(snap11Mb.status, 400);

      // /merge checks MAX_PDF_BYTES (40 MB decoded)
      const over40MbBase64 = Buffer.alloc(MAX_PDF_BYTES + 64, 0x41).toString("base64");
      const mergeTooBig = await fetch(`${baseUrl}/api/docs/${doc.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pdfBase64: over40MbBase64 }),
      });
      assert.equal(mergeTooBig.status, 400);
      const mergeBody = (await mergeTooBig.json()) as { error: string };
      assert.match(mergeBody.error, /too large/i);
    });
  });
});

// ---- 5. Security Headers & Error Sanitization ----

test("Security headers and sanitized JSON error responses are applied without X-Frame-Options: DENY", async () => {
  await withServer(() => createApp({ requireEditorHtml: true }), async (baseUrl) => {
    const doc = docStore.createBlank("HeaderTest");

    const editorRes = await fetch(`${baseUrl}/editor`);
    assert.equal(editorRes.status, 200);
    assert.equal(editorRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(editorRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(editorRes.headers.get("cache-control"), "no-store");
    assert.equal(editorRes.headers.get("x-frame-options"), null);

    const apiRes = await fetch(`${baseUrl}/api/docs/${doc.id}`);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(apiRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(apiRes.headers.get("cache-control"), "no-store");

    const badJsonRes = await fetch(`${baseUrl}/api/docs/${doc.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{not-valid-json",
    });
    assert.equal(badJsonRes.status, 400);
    assert.deepEqual(await badJsonRes.json(), { error: "Invalid JSON request body" });

    const fonts = getFontRegistry();
    const fontRes = await fetch(`${baseUrl}/fonts/${encodeURIComponent(fonts.entries[0]!.file)}`);
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers.get("cache-control"), "public, max-age=3600");
  });
});

// ---- 6. SVG Validation ----

test("validateSvgContent rejects oversized SVGs, XXE, active tags, event handlers, dangerous URIs, and external refs", () => {
  assert.equal(validateSvgContent('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>').ok, true);

  const oversized = `<svg>${"a".repeat(MAX_SVG_BYTES + 1)}</svg>`;
  assert.equal(validateSvgContent(oversized).ok, false);

  assert.equal(validateSvgContent('<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>').ok, false);
  assert.equal(validateSvgContent('<svg><script>alert(1)</script></svg>').ok, false);
  assert.equal(validateSvgContent('<svg><foreignObject><div>html</div></foreignObject></svg>').ok, false);
  assert.equal(validateSvgContent('<svg onload="alert(1)"><rect width="1" height="1"/></svg>').ok, false);
  assert.equal(validateSvgContent('<svg><a href="javascript:alert(1)"><rect width="1" height="1"/></a></svg>').ok, false);
  assert.equal(validateSvgContent('<svg><image href="https://evil.example/tracker.png"/></svg>').ok, false);
  assert.equal(validateSvgContent('<svg><rect style="fill:url(https://evil.example/a.svg)"/></svg>').ok, false);
});

// ---- 7. docStore IDs, Eviction, UnknownDocumentError, and validatePdfDoc ----

test("docStore uses 32-char hex IDs, evicts oldest entries under DOC_STORE_MAX_BYTES, and rejects unknown IDs on save", async () => {
  const created = docStore.createBlank("IdTest");
  assert.match(created.id!, /^[0-9a-f]{32}$/);

  const unknown = emptyDoc("Phantom");
  unknown.id = "0".repeat(32);
  assert.throws(() => docStore.save(unknown), UnknownDocumentError);

  await withServer(() => createApp(), async (baseUrl) => {
    const putUnknown = await fetch(`${baseUrl}/api/docs/${"f".repeat(32)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(unknown),
    });
    assert.equal(putUnknown.status, 404);

    const putArray = await fetch(`${baseUrl}/api/docs/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "[]",
    });
    assert.equal(putArray.status, 400);
  });

  await withEnv({ DOC_STORE_MAX_BYTES: "2500" }, () => {
    const d1 = docStore.createBlank("D1");
    d1.pages[0]!.components.push({ ...defaultComponent("text", 10, 10), ...{ text: "x".repeat(600) } });
    docStore.save(d1);

    const d2 = docStore.createBlank("D2");
    d2.pages[0]!.components.push({ ...defaultComponent("text", 10, 10), ...{ text: "y".repeat(600) } });
    docStore.save(d2);

    const d3 = docStore.createBlank("D3");
    d3.pages[0]!.components.push({ ...defaultComponent("text", 10, 10), ...{ text: "z".repeat(600) } });
    docStore.save(d3);

    assert.equal(docStore.get(d1.id), undefined, "oldest doc should be evicted when cap exceeded");
    assert.ok(docStore.get(d3.id), "newest doc should remain");
  });
});

test("validatePdfDoc enforces page, component, point, link, and image limits", () => {
  const manyPages = emptyDoc("TooManyPages");
  manyPages.pages = Array.from({ length: MAX_PDF_DOC_PAGES + 1 }, (_, i) => blankPage(612, 792, `P${i + 1}`));
  assert.throws(() => validatePdfDoc(manyPages), /cannot exceed/i);

  const manyComps = emptyDoc("TooManyComps");
  manyComps.pages[0]!.components = Array.from({ length: MAX_COMPONENTS_PER_PAGE + 1 }, () =>
    defaultComponent("rect", 10, 10),
  );
  assert.throws(() => validatePdfDoc(manyComps), /cannot exceed/i);

  const manyPoints = emptyDoc("TooManyPoints");
  manyPoints.pages[0]!.components = [
    { ...defaultComponent("pen", 0, 0), points: Array.from({ length: MAX_POINTS_PER_COMPONENT + 1 }, () => ({ x: 1, y: 1 })) },
  ];
  assert.throws(() => validatePdfDoc(manyPoints), /points exceed/i);

  const badLink = emptyDoc("BadLink");
  badLink.pages[0]!.components = [{ ...defaultComponent("text", 10, 10), ...{ link: "javascript:alert(1)" } }];
  assert.throws(() => validatePdfDoc(badLink), /not allowed/i);

  const fakePng = emptyDoc("FakePng");
  fakePng.pages[0]!.components = [
    { ...defaultComponent("image", 10, 10), src: `data:image/png;base64,${Buffer.from("not-a-png").toString("base64")}` },
  ];
  assert.throws(() => validatePdfDoc(fakePng), /valid PNG bytes/i);

  const hugeSingleBase64 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(MAX_PDF_DOC_IMAGE_BYTES + 16),
  ]).toString("base64");
  const hugeImgDoc = emptyDoc("HugeSingleImg");
  hugeImgDoc.pages[0]!.components = [
    { ...defaultComponent("image", 10, 10), src: `data:image/png;base64,${hugeSingleBase64}` },
  ];
  assert.throws(() => validatePdfDoc(hugeImgDoc), /too large/i);

  const nineMbPngBase64 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(9 * 1024 * 1024),
  ]).toString("base64");
  const overTotalDoc = emptyDoc("OverTotalImg");
  overTotalDoc.pages = Array.from({ length: 5 }, (_, i) => ({
    ...blankPage(612, 792, `P${i + 1}`),
    components: [{ ...defaultComponent("image", 10, 10), src: `data:image/png;base64,${nineMbPngBase64}` }],
  }));
  assert.ok(5 * 9 * 1024 * 1024 > MAX_PDF_DOC_TOTAL_IMAGE_BYTES);
  assert.throws(() => validatePdfDoc(overTotalDoc), /40 MB limit/i);
});

// ---- 8. POST /api/snapshots redactedPagePngs & Snapshot Eviction ----

test("POST /api/snapshots validates redactedPagePngs bounds/magic and evicts old snapshots under MAX_SNAPSHOT_COUNT", async () => {
  await withEnv({ RATE_LIMIT_MAX: "100", MAX_SNAPSHOT_COUNT: "2", SNAPSHOT_STORE_MAX_BYTES: undefined }, async () => {
    await withServer(() => createApp(), async (baseUrl) => {
      const doc = emptyDoc("SnapDoc");

      const outOfRange = await fetch(`${baseUrl}/api/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc, redactedPagePngs: { "1": VALID_1X1_PNG_BASE64 } }),
      });
      assert.equal(outOfRange.status, 400);

      const nonPng = await fetch(`${baseUrl}/api/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc, redactedPagePngs: { "0": Buffer.from("<html>not-png</html>").toString("base64") } }),
      });
      assert.equal(nonPng.status, 400);

      const tooBigPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(15 * 1024 * 1024 + 64),
      ]).toString("base64");
      const over15Mb = await fetch(`${baseUrl}/api/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc, redactedPagePngs: { "0": tooBigPng } }),
      });
      assert.equal(over15Mb.status, 400);

      const snapIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const okRes = await fetch(`${baseUrl}/api/snapshots`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ doc, redactedPagePngs: { "0": VALID_1X1_PNG_BASE64 }, flatten: true }),
        });
        assert.equal(okRes.status, 200);
        const json = (await okRes.json()) as { id: string; url: string };
        snapIds.push(json.id);
      }

      const evictedDownload = await fetch(`${baseUrl}/download/${snapIds[0]}`);
      assert.equal(evictedDownload.status, 404);

      const latestDownload = await fetch(`${baseUrl}/download/${snapIds[2]}`);
      assert.equal(latestDownload.status, 200);
      assert.equal(latestDownload.headers.get("cache-control"), "no-store");
    });
  });
});

// ---- 9. validatePages & assetStore Bounds ----

test("validatePages enforces block, page, image, table, and text limits", () => {
  const registry = getFontRegistry();
  const fonts = { has: (k: string) => registry.has(k) };
  const expect = { pageSizes: [{ width: 210, height: 297 }], fonts };

  const basePage = (): AssetPage => ({ width: 210, height: 297, blocks: [] });
  const textBlock = (name: string, text: string): Block => ({
    name,
    type: "text",
    position: { x: 10, y: 10 },
    width: 50,
    height: 10,
    content: text,
    fontName: "NotoSans-Regular",
    fontSize: 12,
    fontColor: "#000000",
    alignment: "left",
    verticalAlignment: "top",
    lineHeight: 1.2,
    characterSpacing: 0,
    rotate: 0,
    opacity: 1,
  });

  // Too many pages
  assert.equal(
    validatePages(Array.from({ length: MAX_ASSET_PAGES + 1 }, basePage), {
      pageSizes: Array.from({ length: MAX_ASSET_PAGES + 1 }, () => ({ width: 210, height: 297 })),
      fonts,
    }).ok,
    false,
  );

  // Too many blocks
  const tooManyBlocksPage = basePage();
  tooManyBlocksPage.blocks = Array.from({ length: MAX_BLOCKS_PER_PAGE + 1 }, (_, i) => textBlock(`b${i}`, "hi"));
  assert.equal(validatePages([tooManyBlocksPage], expect).ok, false);

  // Text too long
  const longTextPage = basePage();
  longTextPage.blocks = [textBlock("long", "a".repeat(MAX_TEXT_CONTENT_LENGTH + 1))];
  assert.equal(validatePages([longTextPage], expect).ok, false);

  // Table rows/cols/cell limits
  const makeTableBlock = (rows: string[][]): Block => ({
    name: "tbl",
    type: "table",
    position: { x: 10, y: 10 },
    width: 100,
    height: 50,
    content: JSON.stringify(rows),
    showHead: false,
    head: [],
    headWidthPercentages: [100],
    headStyles: {
      fontName: "NotoSans-Regular",
      fontSize: 10,
      lineHeight: 1.2,
      characterSpacing: 0,
      fontColor: "#000000",
      backgroundColor: "#ffffff",
      borderColor: "#000000",
      borderWidth: { top: 0, right: 0, bottom: 0, left: 0 },
      padding: { top: 1, right: 1, bottom: 1, left: 1 },
      alignment: "left",
      verticalAlignment: "top",
    },
    bodyStyles: {
      fontName: "NotoSans-Regular",
      fontSize: 10,
      lineHeight: 1.2,
      characterSpacing: 0,
      fontColor: "#000000",
      backgroundColor: "#ffffff",
      alternateBackgroundColor: "#f5f5f5",
      borderColor: "#000000",
      borderWidth: { top: 0, right: 0, bottom: 0, left: 0 },
      padding: { top: 1, right: 1, bottom: 1, left: 1 },
      alignment: "left",
      verticalAlignment: "top",
    },
    columnStyles: {},
    tableStyles: { borderColor: "#000000", borderWidth: 0 },
    rotate: 0,
    opacity: 1,
  });

  const tooManyRows = basePage();
  tooManyRows.blocks = [makeTableBlock(Array.from({ length: MAX_TABLE_ROWS + 1 }, () => ["a"]))];
  assert.equal(validatePages([tooManyRows], expect).ok, false);

  const tooManyCols = basePage();
  tooManyCols.blocks = [makeTableBlock([Array.from({ length: MAX_TABLE_COLS + 1 }, () => "a")])];
  assert.equal(validatePages([tooManyCols], expect).ok, false);

  const tooLongCell = basePage();
  tooLongCell.blocks = [makeTableBlock([["x".repeat(MAX_TABLE_CELL_LENGTH + 1)]])];
  assert.equal(validatePages([tooLongCell], expect).ok, false);

  // Single image > MAX_IMAGE_BYTES (10 MB)
  const over10MbPng = `data:image/png;base64,${Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(MAX_IMAGE_BYTES + 16),
  ]).toString("base64")}`;
  const bigImgPage = basePage();
  bigImgPage.blocks = [
    { name: "img", type: "image", position: { x: 0, y: 0 }, width: 50, height: 50, content: over10MbPng, rotate: 0, opacity: 1 },
  ];
  assert.equal(validatePages([bigImgPage], expect).ok, false);

  // Total doc image size > MAX_DOC_IMAGE_BYTES (40 MB)
  const nineMbPng = `data:image/png;base64,${Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(9 * 1024 * 1024),
  ]).toString("base64")}`;
  const fivePages = Array.from({ length: 5 }, (_, i): AssetPage => ({
    width: 210,
    height: 297,
    blocks: [
      { name: `img${i}`, type: "image", position: { x: 0, y: 0 }, width: 50, height: 50, content: nineMbPng, rotate: 0, opacity: 1 },
    ],
  }));
  assert.ok(5 * 9 * 1024 * 1024 > MAX_DOC_IMAGE_BYTES);
  assert.equal(
    validatePages(fivePages, {
      pageSizes: Array.from({ length: 5 }, () => ({ width: 210, height: 297 })),
      fonts,
    }).ok,
    false,
  );
});

test("assetStore uses 32-char hex IDs and evicts oldest assets under ASSET_STORE_MAX_BYTES", async () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pdf = new Uint8Array(await fs.readFile(path.join(rootDir, "test", "fixtures", "sample-onepager.pdf")));
  await withEnv({ ASSET_STORE_MAX_BYTES: "2000" }, async () => {
    const a1 = await assetStore.createFromPdf(pdf, "a1.pdf");
    assert.ok(a1.doc);
    assert.match(a1.doc.id, /^[0-9a-f]{32}$/);

    const a2 = await assetStore.createFromPdf(pdf, "a2.pdf");
    assert.ok(a2.doc);

    assert.equal(assetStore.get(a1.doc.id), undefined, "oldest asset should be evicted");
    assert.ok(assetStore.get(a2.doc.id), "newest asset should remain");
  });
});

// ---- 10. readEditorHtml, save_doc, and decodePdfFile ----

test("readEditorHtml sanitizes baseUrl, avoids $ replacement bugs, and escapes script-breaking characters", async () => {
  const jsUrlHtml = await readEditorHtml("javascript:alert(1)");
  assert.doesNotMatch(jsUrlHtml, /javascript:alert\(1\)/);
  assert.ok(jsUrlHtml.includes('window.__CANVAS_BASE__=""'));

  const attrBreakoutHtml = await readEditorHtml('http://evil.com/" onclick="alert(1)');
  assert.doesNotMatch(attrBreakoutHtml, /onclick=/);
  assert.ok(attrBreakoutHtml.includes('window.__CANVAS_BASE__=""'));

  const scriptBreakoutHtml = await readEditorHtml("https://example.com/</script><script>alert(1)</script>");
  assert.doesNotMatch(scriptBreakoutHtml, /<script>alert\(1\)<\/script>/);
  assert.ok(scriptBreakoutHtml.includes('window.__CANVAS_BASE__=""'));

  const dollarHtml = await readEditorHtml("https://example.com/$&");
  assert.ok(dollarHtml.includes('src="https://example.com/$&/assets/') || dollarHtml.includes('href="https://example.com/$&/assets/'));
  assert.doesNotMatch(dollarHtml, /src="https:\/\/example\.com\/src="\.\//);

  const ampersandHtml = await readEditorHtml("https://example.com/?a=1&b=2");
  assert.ok(ampersandHtml.includes('window.__CANVAS_BASE__="https://example.com/?a=1\\u0026b=2"'));
});

test("MCP save_doc returns clean tool error for unknown document ID and decodePdfFile rejects >40 MB PDFs", async () => {
  const server = createServer("http://test.local");
  const client = new Client({ name: "security-mcp-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  try {
    const unknownDoc = emptyDoc("Unknown");
    unknownDoc.id = "deadbeef".repeat(4);
    const saveRes = (await client.callTool({
      name: "save_doc",
      arguments: { doc: unknownDoc },
    })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    assert.equal(saveRes.isError, true);
    assert.match(saveRes.content?.[0]?.text ?? "", /Unknown document/);

    const over40MbBase64 = Buffer.alloc(MAX_PDF_BYTES + 64, 0x41).toString("base64");
    const openRes = (await client.callTool({
      name: "open_pdf_editor",
      arguments: {
        file: {
          fileName: "huge.pdf",
          mimeType: "application/pdf",
          base64: over40MbBase64,
          size: MAX_PDF_BYTES + 64,
        },
      },
    })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    assert.equal(openRes.isError, true);
    assert.match(openRes.content?.[0]?.text ?? "", /too large/i);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
