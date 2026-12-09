import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { publicBaseUrl } from "../main.ts";
import { createServer } from "../server.ts";
import { getAppCsp, getCspConnectDomains, getCspResourceDomains } from "./fonts.ts";
import {
  createInitialEditorDeck,
  deckFromToolResult,
  deckIdFromToolResult,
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
          "x-forwarded-host": "canvas.politecliff.azurecontainerapps.io, proxy.internal",
          host: "127.0.0.1:8080",
        },
      }),
      "https://canvas.politecliff.azurecontainerapps.io",
    );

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
      return { structuredContent: { deckId: savedMcp.id, deck: savedMcp } };
    },
  });
  assert.equal(fallbackRes.transport, "mcp-tool");
  assert.equal(fallbackRes.deck?.revision, 3);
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

test("resolveHostedDeckFromToolResult loads structuredContent.deck or recovers by deckId via HTTP and read_canvas", async () => {
  const customDeck = makeTestDeck("abcd1234efgh5678", "Customer Launch Plan");

  // Direct structuredContent.deck
  assert.equal(deckFromToolResult({ structuredContent: { deck: customDeck } })?.title, "Customer Launch Plan");

  // deckId extracted from text when structuredContent.deck was omitted
  const textOnlyResult = {
    content: [{ type: "text", text: "Opened.\n\ndeckId: abcd1234efgh5678\nmode: free" }],
  };
  assert.equal(deckIdFromToolResult(textOnlyResult), "abcd1234efgh5678");

  // Recovers via HTTP GET /api/decks/:id
  const viaHttp = await resolveHostedDeckFromToolResult({
    result: textOnlyResult,
    serverBase: "https://canvas.example.com",
    hostConnected: true,
    fetchDeckById: async (id) => (id === "abcd1234efgh5678" ? customDeck : null),
    callReadCanvasTool: async () => {
      throw new Error("should not be called");
    },
  });
  assert.equal(viaHttp.status, "loaded");
  if (viaHttp.status === "loaded") {
    assert.equal(viaHttp.deck.title, "Customer Launch Plan");
  }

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
