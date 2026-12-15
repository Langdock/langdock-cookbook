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
      // Simulate the visual editor saving measured layers rather than the raw import.
      delete current.rawHtml;
      current.layoutState = "ready";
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
        arguments: { deckId, includeHtml: true },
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
          expectedRevision: readStructured.revision,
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
        expectedRevision: 1,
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

    // read_canvas never falls back to another (possibly another user's) latest canvas
    const latestRead = await client.callTool({
      name: "read_canvas",
      arguments: {},
    });
    assert.equal(latestRead.isError, true);
    assert.equal((latestRead.structuredContent as { code: string }).code, "missing_deck_id");
    assert.doesNotMatch(JSON.stringify(latestRead), new RegExp(deckId));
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
    delete current.rawHtml;
    current.layoutState = "ready";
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
    assert.match(summary, /\[arrow\] id=arrow-1 name="Flow Arrow" x=100 y=180 w=300 h=48 role=arrow: arrow\(120,204 -> 380,204, style=curved, label="gRPC"\)/);
  });
});

test("open_slide_canvas and update_canvas auto-detect mode when omitted and respect explicit mode or canvasMode", async () => {
  await withMcpClient(async (client) => {
    // 1. Omitted mode on slide HTML -> auto-detects "slide"
    const autoSlide = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Auto Slide Deck",
        html: '<section class="slide"><h1>Slide 1</h1></section><section class="slide"><h1>Slide 2</h1></section>',
      },
    });
    assert.ok(!autoSlide.isError);
    const autoSlideData = autoSlide.structuredContent as { deckId: string; mode: string; deck: Deck };
    assert.equal(autoSlideData.mode, "slide");
    assert.equal(autoSlideData.deck.mode, "slide");

    // 2. Switch mode to "free" via update_canvas using canvasMode alias
    const switchedToFree = await client.callTool({
      name: "update_canvas",
      arguments: {
        deckId: autoSlideData.deckId,
        expectedRevision: autoSlideData.deck.revision,
        canvasMode: "free",
      },
    });
    assert.ok(!switchedToFree.isError);
    assert.equal((switchedToFree.structuredContent as { mode: string }).mode, "free");

    // 3. Omitted mode on general report HTML -> auto-detects "free"
    const autoFree = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Executive Memo",
        html: "<article><h1>Memo Title</h1><p>Key takeaways for Q4.</p></article>",
      },
    });
    assert.ok(!autoFree.isError);
    assert.equal((autoFree.structuredContent as { mode: string }).mode, "free");

    // 4. Explicit mode: "slide" on general HTML -> honors "slide"
    const explicitSlide = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Forced Slide",
        mode: "slide",
        html: "<article><h1>Presented as a Slide</h1></article>",
      },
    });
    assert.ok(!explicitSlide.isError);
    assert.equal((explicitSlide.structuredContent as { mode: string }).mode, "slide");
  });
});


test("open_slide_canvas and read_canvas preserve <style>, :root vars, position:absolute, grid cards, and emit anti-loop guidance without exposing provisional IDs", async () => {
  await withMcpClient(async (client) => {
    const styledHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Styled Dashboard</title>
          <style>
            :root { --bg: #0f172a; --card: #1e293b; --accent: #38bdf8; }
            body { background: var(--bg); color: #f8fafc; width: 1280px; }
            .callout { position: absolute; left: 800px; top: 40px; width: 400px; height: 110px; background: var(--card); border: 2px solid var(--accent); border-radius: 14px; padding: 16px; }
            .cards { display: flex; gap: 20px; margin-top: 180px; }
            .card { background: var(--card); border-radius: 12px; padding: 20px; width: 360px; }
            .metric { font-size: 32px; font-weight: 700; color: var(--accent); }
          </style>
        </head>
        <body>
          <div class="callout">
            <div class="metric">Live Sync</div>
            <span>All CSS rules parsed server-side</span>
          </div>
          <div class="cards">
            <div class="card"><div class="metric">128</div><span>Active Workflows</span></div>
            <div class="card"><div class="metric">99.9%</div><span>Success Rate</span></div>
          </div>
        </body>
      </html>
    `;

    const opened = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Styled Dashboard",
        html: styledHtml,
      },
    });
    assert.ok(!opened.isError);
    const openText = (opened.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(openText, /Do NOT call open_slide_canvas again/);
    assert.match(openText, /Use update_canvas with this deckId/);
    assert.match(openText, /layers:/);

    const openStructured = opened.structuredContent as { deckId: string; deck: Deck };
    const comps = openStructured.deck.slides[0]!.components;
    assert.ok(comps.some((c) => c.type === "container" && c.x === 800 && c.y === 40 && c.background === "#1e293b"));
    assert.ok(comps.some((c) => c.type === "text" && c.text === "Live Sync" && c.color === "#38bdf8"));
    assert.ok(comps.some((c) => c.type === "text" && c.text === "128"));
    assert.ok(comps.some((c) => c.type === "text" && c.text === "99.9%"));

    const readRes = await client.callTool({
      name: "read_canvas",
      arguments: { deckId: openStructured.deckId },
    });
    assert.ok(!readRes.isError);
    const readText = (readRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(readText, /nextAction: .*wait for live context layoutState: "ready"/);
    assert.doesNotMatch(readText, /\[container\]|"Live Sync"/);
  });
});

test("deterministic PDF input rejection across open_slide_canvas, update_canvas, and export_slides_pdf", async () => {
  await withMcpClient(async (client) => {
    // Synthetic PDF containing `<p-` so naive HTML regexes would otherwise misclassify it as HTML
    const fakePdf = "%PDF-1.4\n1 0 obj << /Length 12 >> stream\n<p-binary-data>\nendstream\n%%EOF";
    const fakePdfBase64 = Buffer.from(fakePdf, "latin1").toString("base64");

    const byFile = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        file: {
          fileName: "brochure.pdf",
          mimeType: "application/pdf",
          base64: fakePdfBase64,
        },
      },
    });
    assert.equal(byFile.isError, true);
    const byFileText = (byFile.content as Array<{ text?: string }>)[0]?.text ?? "";
    assert.match(byFileText, /PDF/i);
    assert.match(byFileText, /export_slides_pdf/);

    // Even if mislabeled with text/html and .html extension, %PDF- magic bytes must reject deterministically
    const mislabeledFile = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        file: {
          fileName: "renamed.html",
          mimeType: "text/html",
          base64: fakePdfBase64,
        },
      },
    });
    assert.equal(mislabeledFile.isError, true);
    assert.match((mislabeledFile.content as Array<{ text?: string }>)[0]?.text ?? "", /PDF/i);

    // Raw %PDF- string passed to `html` parameter must reject before `looksLikeHtml`
    const rawPdfHtml = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        html: fakePdf,
      },
    });
    assert.equal(rawPdfHtml.isError, true);
    assert.match((rawPdfHtml.content as Array<{ text?: string }>)[0]?.text ?? "", /PDF/i);

    // File path ending in .pdf passed to `html`
    const pdfPath = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        html: "/mnt/data/datasheet.pdf",
      },
    });
    assert.equal(pdfPath.isError, true);
    assert.match((pdfPath.content as Array<{ text?: string }>)[0]?.text ?? "", /PDF/i);

    // export_slides_pdf also rejects .pdf input deterministically
    const exportPdfInput = await client.callTool({
      name: "export_slides_pdf",
      arguments: {
        file: {
          fileName: "already.pdf",
          mimeType: "application/pdf",
          base64: fakePdfBase64,
        },
      },
    });
    assert.equal(exportPdfInput.isError, true);
    assert.match((exportPdfInput.content as Array<{ text?: string }>)[0]?.text ?? "", /PDF/i);
  });
});

test("export_slides_pdf supports deckId, direct html without creating a deck, attached html file, and never falls back to latest", async () => {
  await withMcpClient(async (client) => {
    const opened = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "Existing Deck",
        html: "<!DOCTYPE html><html><head><title>Existing Deck</title></head><body><h1>Hello</h1></body></html>",
      },
    });
    assert.ok(!opened.isError);
    const deckId = (opened.structuredContent as { deckId: string }).deckId;

    // 1. Export by deckId
    const byDeck = await client.callTool({
      name: "export_slides_pdf",
      arguments: { deckId },
    });
    assert.ok(!byDeck.isError);
    const byDeckContent = byDeck.content as Array<{ type: string; uri?: string; mimeType?: string; name?: string }>;
    const link1 = byDeckContent.find((c) => c.type === "resource_link");
    const downloadPath = new URL(String((byDeck.structuredContent as { downloadUrl?: string })?.downloadUrl)).pathname;
    const snapshotId = downloadPath.split("/").at(-1)?.replace(/\.pdf$/, "");
    assert.notEqual(snapshotId, deckId);
    assert.ok(deckStore.readSnapshot(snapshotId!));
    assert.equal(link1?.uri, `file:///slides/${snapshotId}.pdf`);
    assert.equal(link1?.mimeType, "application/pdf");
    assert.equal(link1?.name, "existing-deck.pdf");
    assert.match((byDeck.structuredContent as { downloadUrl?: string }).downloadUrl ?? "", /\/download\/.+\.pdf$/);

    // 2. Direct HTML export must NOT create a canvas deck
    const latestBefore = deckStore.latest()?.id;
    const directHtml = await client.callTool({
      name: "export_slides_pdf",
      arguments: {
        title: "Direct Datasheet",
        html: "<!DOCTYPE html><html><head><style>@page{size:A4;margin:0;}</style></head><body><h1>Direct</h1></body></html>",
      },
    });
    assert.ok(!directHtml.isError);
    assert.equal(deckStore.latest()?.id, latestBefore);
    const link2 = (directHtml.content as Array<{ type: string; uri?: string; mimeType?: string; name?: string }>).find(
      (c) => c.type === "resource_link",
    );
    assert.match(link2?.uri ?? "", /^file:\/\/\/slides\/.+\.pdf$/);
    assert.notEqual(link2?.uri, `file:///slides/${deckId}.pdf`);
    assert.equal(link2?.mimeType, "application/pdf");
    assert.equal(link2?.name, "direct-datasheet.pdf");

    // 3. Direct attached HTML file export
    const htmlFileBase64 = Buffer.from("<!DOCTYPE html><html><body><h1>Attached</h1></body></html>", "utf8").toString("base64");
    const directFile = await client.callTool({
      name: "export_slides_pdf",
      arguments: {
        file: { fileName: "product-sheet.html", mimeType: "text/html", base64: htmlFileBase64 },
      },
    });
    assert.ok(!directFile.isError);
    assert.equal(deckStore.latest()?.id, latestBefore);
    const link3 = (directFile.content as Array<{ type: string; name?: string; mimeType?: string }>).find(
      (c) => c.type === "resource_link",
    );
    assert.equal(link3?.name, "product-sheet.pdf");
    assert.equal(link3?.mimeType, "application/pdf");

    // 4. No implicit latest-deck fallback when deckId is omitted
    const fallback = await client.callTool({
      name: "export_slides_pdf",
      arguments: {},
    });
    assert.equal(fallback.isError, true);
    assert.equal((fallback.structuredContent as { code: string }).code, "missing_deck_id");
    assert.ok(!(fallback.content as Array<{ type: string }>).some((c) => c.type === "resource_link"));
  });
});
