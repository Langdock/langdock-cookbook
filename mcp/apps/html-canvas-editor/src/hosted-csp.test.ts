import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, publicBaseUrl } from "../main.ts";
import { createServer, MAX_INLINE_DECK_BYTES, shouldOmitInlineDeck } from "../server.ts";
import { deckStore } from "./store.ts";
import { getAppCsp, getCspConnectDomains, getCspResourceDomains } from "./fonts.ts";
import {
  createInitialEditorDeck,
  deckFromToolResult,
  deckIdFromToolResult,
  deckUrlFromToolResult,
  resolveHostedDeckFromToolResult,
  saveHostedDeck,
} from "./hosted-bridge.ts";
import type { Deck } from "./types.ts";
import { emptyDeck, emptySlide } from "./types.ts";

function makeTestDeck(id = "deck12345678", title = "Quarterly Plan"): Deck {
  const deck = emptyDeck(title);
  deck.id = id;
  deck.revision = 1;
  deck.slides = [emptySlide("Page 1")];
  return deck;
}

test("publicBaseUrl supports PUBLIC_BASE_URL, PUBLIC_URL, and reverse-proxy forwarded headers", () => {
  const prevPublicBase = process.env.PUBLIC_BASE_URL;
  const prevPublicUrl = process.env.PUBLIC_URL;
  try {
    delete process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_URL;

    assert.equal(
      publicBaseUrl({
        protocol: "http",
        headers: {
          "x-forwarded-proto": "https, http",
          "x-forwarded-host": "canvas.example.com, proxy.example.com",
          host: "127.0.0.1:8080",
        },
      }),
      "https://canvas.example.com",
    );

    process.env.PUBLIC_BASE_URL = "";
    process.env.PUBLIC_URL = "https://public-url.example.com/";
    assert.equal(
      publicBaseUrl({ protocol: "http", headers: { host: "localhost:8080" } }),
      "https://public-url.example.com",
    );

    process.env.PUBLIC_BASE_URL = "https://public-base.example.com///";
    assert.equal(
      publicBaseUrl({ protocol: "http", headers: { host: "localhost:8080" } }),
      "https://public-base.example.com",
    );
  } finally {
    if (prevPublicBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevPublicBase;
    if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = prevPublicUrl;
  }
});

test("MCP App UI resource declares both connectDomains and resourceDomains in list and read metadata", async () => {
  const prevPublicBase = process.env.PUBLIC_BASE_URL;
  const prevPublicUrl = process.env.PUBLIC_URL;
  try {
    process.env.PUBLIC_BASE_URL = "https://public-base.example.com/subpath";
    process.env.PUBLIC_URL = "https://public-url.example.com";

    const connectDomains = getCspConnectDomains("https://canvas.example.com/mcp");
    assert.deepEqual(connectDomains, [
      "https://canvas.example.com",
      "https://public-base.example.com",
      "https://public-url.example.com",
    ]);

    const resourceDomains = getCspResourceDomains("https://canvas.example.com/mcp");
    assert.ok(resourceDomains.includes("https://canvas.example.com"));
    assert.ok(resourceDomains.includes("https://public-base.example.com"));
    assert.ok(resourceDomains.includes("https://fonts.googleapis.com"));
    assert.ok(resourceDomains.includes("https://fonts.gstatic.com"));

    const csp = getAppCsp("https://canvas.example.com");
    assert.deepEqual(csp.connectDomains, connectDomains);
    assert.deepEqual(csp.resourceDomains, resourceDomains);

    const server = createServer("https://canvas.example.com");
    const client = new Client({ name: "csp-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listResources();
      const uiResource = listed.resources.find((r) => r.uri === "ui://html-canvas/editor.html") as
        | { _meta?: { ui?: { csp?: { connectDomains?: string[]; resourceDomains?: string[] } } } }
        | undefined;
      assert.ok(uiResource, "UI resource must be listed");
      assert.deepEqual(uiResource._meta?.ui?.csp?.connectDomains, connectDomains);
      assert.ok(uiResource._meta?.ui?.csp?.resourceDomains?.includes("https://fonts.googleapis.com"));

      const read = await client.readResource({ uri: "ui://html-canvas/editor.html" });
      const content = read.contents[0] as {
        text?: string;
        _meta?: { ui?: { csp?: { connectDomains?: string[]; resourceDomains?: string[] } } };
      };
      assert.deepEqual(content._meta?.ui?.csp?.connectDomains, connectDomains);
      assert.ok(content._meta?.ui?.csp?.resourceDomains?.includes("https://canvas.example.com"));
      assert.ok(content.text?.includes('window.__CANVAS_BASE__="https://canvas.example.com"'));
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  } finally {
    if (prevPublicBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevPublicBase;
    if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = prevPublicUrl;
  }
});

test("open_slide_canvas omits oversized inline deck when baseUrl is set to stay under host offload threshold", async () => {
  const smallDeck = makeTestDeck("smalldeck1234", "Small Page");
  assert.equal(shouldOmitInlineDeck(smallDeck, "https://canvas.example.com"), false);
  const hugeDeck = makeTestDeck("hugedeck12345", "Large Guide");
  hugeDeck.rawHtml = `<section>${"A".repeat(MAX_INLINE_DECK_BYTES + 10_000)}</section>`;
  assert.equal(shouldOmitInlineDeck(hugeDeck, "https://canvas.example.com"), true);
  assert.equal(shouldOmitInlineDeck(hugeDeck, ""), true, "compact hydration must not depend on PUBLIC_URL");

  const server = createServer("https://canvas.example.com");
  const client = new Client({ name: "offload-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    // Small HTML stays inline AND carries deckUrl
    const smallRes = await client.callTool({
      name: "open_slide_canvas",
      arguments: { html: "<main><h1>Small</h1><p>Hello</p></main>", title: "Small" },
    });
    const smallStructured = smallRes.structuredContent as Record<string, unknown>;
    assert.ok(typeof smallStructured.deckId === "string");
    assert.equal(
      smallStructured.deckUrl,
      `https://canvas.example.com/api/decks/${smallStructured.deckId}`,
    );
    assert.ok(smallStructured.deck, "Small deck should remain inline in structuredContent");
    const smallText = (smallRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.ok(smallText.startsWith(`deckId: ${smallStructured.deckId}\n`));

    // Large (>50 KB) HTML omits inline deck from structuredContent so the host does not need to spill it
    const repeatedParagraphs = Array.from(
      { length: 400 },
      (_, i) => `<p>Section ${i + 1}: Sample Workspace Pro Guide comprehensive walkthrough content for non-technical users.</p>`,
    ).join("\n");
    const largeHtml = `<!doctype html><html><body><main><h1>Sample Guide</h1>${repeatedParagraphs}</main></body></html>`;
    const largeRes = await client.callTool({
      name: "open_slide_canvas",
      arguments: { html: largeHtml, title: "Sample Guide" },
    });
    const largeStructured = largeRes.structuredContent as Record<string, unknown>;
    assert.ok(typeof largeStructured.deckId === "string");
    assert.equal(largeStructured.deck, undefined, "Oversized deck must be omitted from structuredContent");
    assert.equal(
      largeStructured.deckUrl,
      `https://canvas.example.com/api/decks/${largeStructured.deckId}`,
    );
    assert.equal(largeStructured.title, "Sample Guide");
    const totalResultBytes = Buffer.byteLength(JSON.stringify(largeRes), "utf8");
    assert.ok(
      totalResultBytes < 10_000,
      `Tool result must stay compact (<10 KB) to avoid host offload, got ${totalResultBytes} bytes`,
    );
    // And the full deck is stored on the server ready for GET /api/decks/:id
    const stored = deckStore.get(String(largeStructured.deckId));
    assert.ok(stored && (stored.rawHtml?.length ?? 0) > 30_000);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("HTTP deck endpoints expose wildcard CORS headers for opaque-origin sandboxed iframes", async () => {
  const saved = deckStore.create(makeTestDeck("corsdeck12345", "CORS Test"), "agent");
  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const optRes = await fetch(`${base}/api/decks/${saved.id}`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "Content-Type",
      },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

    const getRes = await fetch(`${base}/api/decks/${saved.id}`, {
      headers: { Origin: "null" },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("access-control-allow-origin"), "*");
    const body = (await getRes.json()) as Deck;
    assert.equal(body.id, saved.id);

    const putRes = await fetch(`${base}/api/decks/${saved.id}`, {
      method: "PUT",
      headers: { Origin: "null", "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, title: "CORS Updated", expectedRevision: body.revision }),
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.headers.get("access-control-allow-origin"), "*");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("saveHostedDeck prefers direct HTTP PUT and falls back to save_deck MCP tool when PUT fails", async () => {
  const deck = makeTestDeck();
  const savedHttp: Deck = { ...deck, revision: 2 };
  const savedMcp: Deck = { ...deck, revision: 3 };

  // 1. Direct HTTP PUT succeeds -> does not call MCP tool
  let mcpCalls = 0;
  const httpRes = await saveHostedDeck({
    deck,
    serverBase: "https://canvas.example.com",
    hostConnected: true,
    putDeck: async () => savedHttp,
    callSaveTool: async () => {
      mcpCalls += 1;
      return { structuredContent: { deck: savedMcp } };
    },
  });
  assert.equal(httpRes.transport, "http");
  assert.equal(httpRes.deck?.revision, 2);
  assert.equal(mcpCalls, 0);

  // 2. Direct HTTP PUT fails (e.g. blocked or network error) -> falls back to save_deck MCP tool
  const fallbackRes = await saveHostedDeck({
    deck,
    serverBase: "https://canvas.example.com",
    hostConnected: true,
    putDeck: async () => {
      throw new TypeError("Failed to fetch");
    },
    callSaveTool: async (passedDeck) => {
      mcpCalls += 1;
      assert.equal(passedDeck.id, deck.id);
      return { structuredContent: { deckId: savedMcp.id, revision: 4 } };
    },
  });
  assert.equal(fallbackRes.transport, "mcp-tool");
  assert.equal(fallbackRes.deck, null);
  assert.equal(fallbackRes.deckId, savedMcp.id);
  assert.equal(fallbackRes.revision, 4);
  assert.equal(mcpCalls, 1);

  // 3. No serverBase -> goes straight to save_deck MCP tool
  let putCalls = 0;
  const noBaseRes = await saveHostedDeck({
    deck,
    serverBase: "",
    hostConnected: true,
    putDeck: async () => {
      putCalls += 1;
      return savedHttp;
    },
    callSaveTool: async () => ({ structuredContent: { deck: savedMcp } }),
  });
  assert.equal(noBaseRes.transport, "mcp-tool");
  assert.equal(putCalls, 0);

  // 4. HTTP fails while host is disconnected -> rethrows
  await assert.rejects(
    saveHostedDeck({
      deck,
      serverBase: "https://canvas.example.com",
      hostConnected: false,
      putDeck: async () => {
        throw new Error("Network offline");
      },
      callSaveTool: async () => ({ structuredContent: { deck: savedMcp } }),
    }),
    /Network offline/,
  );
});

test("hosted mode does not mount sampleDeck() at startup while standalone mode still does", () => {
  const hostedInitial = createInitialEditorDeck(false);
  assert.equal(hostedInitial.slides.length, 1);
  assert.equal(hostedInitial.slides[0]!.components.length, 0);
  const hostedText = JSON.stringify(hostedInitial);
  assert.doesNotMatch(hostedText, /Move the slide/i);

  const standaloneInitial = createInitialEditorDeck(true);
  assert.ok(standaloneInitial.slides.length >= 1);
  assert.ok(standaloneInitial.slides[0]!.components.length > 0);
});

test("resolveHostedDeckFromToolResult loads structuredContent.deck or recovers by deckId via HTTP, spilled envelope, and read_canvas", async () => {
  const customDeck = makeTestDeck("abcd1234efgh5678", "Customer Launch Plan");

  // Direct structuredContent.deck
  assert.equal(deckFromToolResult({ structuredContent: { deck: customDeck } })?.title, "Customer Launch Plan");

  // deckId extracted from text when structuredContent.deck was omitted
  const textOnlyResult = {
    content: [{ type: "text", text: "Opened.\n\ndeckId: abcd1234efgh5678\nmode: free" }],
  };
  assert.equal(deckIdFromToolResult(textOnlyResult), "abcd1234efgh5678");

  // Tool result replaced by a truncated host envelope
  const spilledEnvelope = {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          spilled: true,
          path: "/tmp/tool-output-123.json",
          excerpt:
            '{"structuredContent":{"deckId":"abcd1234efgh5678","deckUrl":"https://canvas.example.com/api/decks/abcd1234efgh5678","deck":{"id":"abcd1234efgh5678","rawHtml":"<!doctype html>... [TRUNCATED',
        }),
      },
    ],
  };
  assert.equal(deckIdFromToolResult(spilledEnvelope), "abcd1234efgh5678");
  assert.equal(
    deckUrlFromToolResult(spilledEnvelope),
    "https://canvas.example.com/api/decks/abcd1234efgh5678",
  );

  // Recovers spilled envelope via HTTP GET /api/decks/:id (passing deckUrl through)
  let capturedUrl: string | undefined;
  const viaSpilledHttp = await resolveHostedDeckFromToolResult({
    result: spilledEnvelope,
    serverBase: "",
    hostConnected: true,
    fetchDeckById: async (id, url) => {
      capturedUrl = url;
      return id === "abcd1234efgh5678" ? customDeck : null;
    },
    callReadCanvasTool: async () => {
      throw new Error("should not be called");
    },
  });
  assert.equal(viaSpilledHttp.status, "loaded");
  assert.equal(capturedUrl, "https://canvas.example.com/api/decks/abcd1234efgh5678");

  // Recovers using fallbackDeckId if tool result carries no deckId
  const viaFallbackId = await resolveHostedDeckFromToolResult({
    result: { content: [{ type: "text", text: "Result offloaded to disk." }] },
    serverBase: "https://canvas.example.com",
    hostConnected: true,
    fallbackDeckId: "abcd1234efgh5678",
    fetchDeckById: async (id) => (id === "abcd1234efgh5678" ? customDeck : null),
    callReadCanvasTool: async () => ({}),
  });
  assert.equal(viaFallbackId.status, "loaded");

  // Recovers via read_canvas MCP tool if HTTP GET fails
  const viaTool = await resolveHostedDeckFromToolResult({
    result: textOnlyResult,
    serverBase: "https://canvas.example.com",
    hostConnected: true,
    fetchDeckById: async () => null,
    callReadCanvasTool: async (id) => {
      assert.equal(id, "abcd1234efgh5678");
      return { structuredContent: { deck: customDeck } };
    },
  });
  assert.equal(viaTool.status, "loaded");
  if (viaTool.status === "loaded") {
    assert.equal(viaTool.deck.title, "Customer Launch Plan");
  }

  // Error tool result returns error status (never sampleDeck)
  const errOutcome = await resolveHostedDeckFromToolResult({
    result: { isError: true, content: [{ type: "text", text: "File could not be read" }] },
    serverBase: "https://canvas.example.com",
    hostConnected: true,
    fetchDeckById: async () => null,
    callReadCanvasTool: async () => ({}),
  });
  assert.equal(errOutcome.status, "error");
});
