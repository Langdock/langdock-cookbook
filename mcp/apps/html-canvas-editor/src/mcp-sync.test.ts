import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.ts";
import { deckStore, isValidDeckId } from "./store.ts";
import type { Deck } from "./types.ts";

async function withMcpClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createServer("http://localhost:8788");
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

test("bidirectional MCP workflow: open_slide_canvas -> user edit -> read_canvas -> update_canvas in place", async () => {
  await withMcpClient(async (client) => {
    // 1. Agent opens a free-form report canvas
    const opened = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Q4 Executive Report",
        mode: "free",
        html: `<!DOCTYPE html>
<html>
  <head><title>Q4 Executive Report</title></head>
  <body style="background:#f8fafc;width:1280px;height:900px">
    <main>
      <h1 data-slot="headline">Revenue grew 28% YoY</h1>
      <p data-slot="summary">Initial agent draft before user edits.</p>
    </main>
  </body>
</html>`,
      },
    });

    assert.ok(!opened.isError);
    const openStructured = opened.structuredContent as {
      deckId: string;
      mode: string;
      revision: number;
      deck: Deck;
    };
    assert.ok(openStructured.deckId);
    assert.equal(openStructured.mode, "free");
    assert.equal(openStructured.revision, 1);
    assert.equal(openStructured.deck.source, "agent");

    const deckId = openStructured.deckId;

    // Subscribe to live store updates (simulating SSE /api/decks/:id/events)
    const events: Array<{ revision?: number; source: string; title: string }> = [];
    const unsubscribe = deckStore.subscribe(deckId, (updated) => {
      events.push({ revision: updated.revision, source: updated.source, title: updated.title });
    });

    try {
      // 2. User edits text and moves an element directly in the visual canvas
      const current = structuredClone(deckStore.get(deckId)!);
      const headline = current.slides[0]!.components.find((c) => c.type === "text");
      assert.ok(headline);
      headline.text = "Revenue grew 42% YoY (User Edited)";
      headline.x = 160;
      headline.y = 140;
      const savedByUser = deckStore.save(current, "user");
      assert.equal(savedByUser.id, deckId);
      assert.equal(savedByUser.revision, 2);
      assert.equal(savedByUser.source, "user");

      // 3. Agent calls read_canvas to inspect the user's visual edits
      const readRes = await client.callTool({
        name: "read_canvas",
        arguments: { deckId },
      });
      assert.ok(!readRes.isError);
      const readStructured = readRes.structuredContent as {
        deckId: string;
        revision: number;
        source: string;
        html: string;
        deck: Deck;
      };
      assert.equal(readStructured.deckId, deckId);
      assert.equal(readStructured.revision, 2);
      assert.equal(readStructured.source, "user");
      assert.match(readStructured.html, /Revenue grew 42% YoY \(User Edited\)/);

      // 4. Agent modifies the HTML returned by read_canvas (without updating #deck-data JSON)
      // and calls update_canvas to update the existing canvas in place
      const modifiedHtml = readStructured.html.replace(
        "Initial agent draft before user edits.",
        "Updated by agent while preserving user headline.",
      );
      const updatedRes = await client.callTool({
        name: "update_canvas",
        arguments: {
          deckId,
          html: modifiedHtml,
          title: "Q4 Final Report",
        },
      });
      assert.ok(!updatedRes.isError);
      const updatedStructured = updatedRes.structuredContent as {
        deckId: string;
        revision: number;
        mode: string;
        deck: Deck;
      };
      assert.equal(updatedStructured.deckId, deckId, "deckId must remain identical on in-place update");
      assert.equal(updatedStructured.revision, 3);
      assert.equal(updatedStructured.deck.source, "agent");
      assert.equal(updatedStructured.deck.title, "Q4 Final Report");

      const allTexts = updatedStructured.deck.slides[0]!.components
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join(" | ");
      assert.match(allTexts, /Revenue grew 42% YoY \(User Edited\)/, "user edit is preserved");
      assert.match(allTexts, /Updated by agent while preserving user headline\./, "agent markup edit is applied");

      // Both user and agent updates triggered live store notifications for SSE
      assert.equal(events.length, 2);
      assert.deepEqual(events[0], { revision: 2, source: "user", title: "Q4 Executive Report" });
      assert.deepEqual(events[1], { revision: 3, source: "agent", title: "Q4 Final Report" });
    } finally {
      unsubscribe();
    }
  });
});

test("open_slide_canvas with existing deckId and new html updates in place instead of ignoring html", async () => {
  await withMcpClient(async (client) => {
    const first = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "First Version",
        mode: "slide",
        html: "<section class=\"slide\"><h1>Slide One</h1></section>",
      },
    });
    const deckId = (first.structuredContent as { deckId: string }).deckId;

    const second = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        deckId,
        title: "Second Version",
        html: "<section class=\"slide\"><h1>Updated Slide One</h1></section>",
      },
    });
    assert.ok(!second.isError);
    const secondStructured = second.structuredContent as {
      deckId: string;
      revision: number;
      mode: string;
      deck: Deck;
    };
    assert.equal(secondStructured.deckId, deckId);
    assert.equal(secondStructured.revision, 2);
    assert.equal(secondStructured.mode, "slide");
    assert.equal(secondStructured.deck.title, "Second Version");
    const texts = secondStructured.deck.slides[0]!.components.map((c) => c.text).join(" ");
    assert.match(texts, /Updated Slide One/);

    // Also test read_canvas with omitted deckId (defaults to latest)
    const latestRead = await client.callTool({
      name: "read_canvas",
      arguments: {},
    });
    assert.ok(!latestRead.isError);
    assert.equal((latestRead.structuredContent as { deckId: string }).deckId, deckId);
  });
});

test("deckStore and MCP tools reject path-traversal deckIds and format arrow layers in read_canvas", async () => {
  assert.equal(isValidDeckId("../../../etc/passwd"), false);
  assert.equal(isValidDeckId("deck..evil"), false);
  assert.equal(isValidDeckId("short"), false);
  assert.equal(isValidDeckId("a1b2c3d4e5f60718293a4b5c6d7e8f90"), true);
  assert.equal(deckStore.get("../../../etc/passwd"), undefined);

  await withMcpClient(async (client) => {
    const invalidRead = await client.callTool({
      name: "read_canvas",
      arguments: { deckId: "../../../etc/passwd" },
    });
    assert.equal(invalidRead.isError, true);

    const opened = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Architecture Flow",
        mode: "free",
        html: "<main><h1>Service A</h1></main>",
      },
    });
    const deckId = (opened.structuredContent as { deckId: string }).deckId;
    const current = structuredClone(deckStore.get(deckId)!);
    current.slides[0]!.components.push({
      id: "arrow-1",
      type: "arrow",
      name: "Flow Arrow",
      x: 100,
      y: 180,
      width: 300,
      height: 48,
      x1: 120,
      y1: 204,
      x2: 380,
      y2: 204,
      arrowStyle: "curved",
      text: "gRPC",
      opacity: 1,
    });
    deckStore.save(current, "user");

    const readRes = await client.callTool({
      name: "read_canvas",
      arguments: { deckId },
    });
    assert.ok(!readRes.isError);
    const summary = (readRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(summary, /\[arrow\] id=arrow-1 name="Flow Arrow" @[0-9(),x ]+: arrow\(120,204 -> 380,204, style=curved, label="gRPC"\)/);
  });
});
