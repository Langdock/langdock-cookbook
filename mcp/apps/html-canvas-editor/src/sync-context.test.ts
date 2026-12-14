import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import puppeteer from "puppeteer-core";
import { createApp, gracefulShutdown } from "../main.ts";
import { buildCanvasOutline, detectFreeSlots, extractDesignTokens, sectionBands } from "./canvas-outline.ts";
import {
  HttpRevisionConflictError,
  diffDirtyComponentIds,
  formatCanvasContextText,
  liveCanvasContext,
  mergeDecksThreeWay,
  saveHostedDeck,
} from "./hosted-bridge.ts";
import {
  MAX_REVISION_HISTORY,
  RevisionConflictError,
  RollbackUnavailableError,
  deckStore,
} from "./store.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { emptyDeck, emptySlide, type Deck, type SlideComponent } from "./types.ts";

const CHROMIUM = findChromiumExecutable();
const browserOnly = CHROMIUM ? {} : { skip: "Chromium binary not installed" };

function makeText(id: string, text: string, x: number, y: number, extra: Partial<SlideComponent> = {}): SlideComponent {
  return {
    id,
    type: "text",
    name: extra.name ?? `Text ${id}`,
    x,
    y,
    width: extra.width ?? 400,
    height: extra.height ?? 36,
    text,
    fontSize: extra.fontSize ?? 16,
    fontFamily: extra.fontFamily ?? "Inter",
    opacity: extra.opacity ?? 1,
    color: extra.color ?? "#1f2937",
    ...extra,
  };
}

function twoCompDeck(): Deck {
  const deck = emptyDeck("Sync Demo");
  deck.mode = "free";
  deck.width = 1280;
  deck.height = 900;
  const slide = emptySlide("Page 1");
  slide.background = "#f8fafc";
  slide.components = [
    makeText("comp-a", "Original A", 60, 80, { name: "Heading A", fontSize: 32, height: 48 }),
    makeText("comp-b", "Original B", 60, 180, { name: "Body B", fontSize: 18, height: 40 }),
  ];
  deck.slides = [slide];
  return deck;
}

function buildSevenChapterDeck(): Deck {
  const deck = emptyDeck("Bolton 7-Chapter Guide");
  deck.mode = "free";
  deck.width = 1280;
  deck.height = 6000;
  const slide = emptySlide("Guide");
  slide.background = "#faf7f2";
  const comps: SlideComponent[] = [];

  // Full-page backdrop (must be ignored by detectFreeSlots)
  comps.push({
    id: "backdrop",
    type: "container",
    name: "Page Backdrop",
    x: 0,
    y: 0,
    width: 1280,
    height: 6000,
    opacity: 1,
    background: "#faf7f2",
  });

  // Top nav bar with 7 short links + single-char "a" noise + tiny decorative dots
  for (let i = 1; i <= 7; i++) {
    comps.push({
      id: `nav-ch-${i}`,
      type: "text",
      name: `Nav ${i}`,
      x: 40 + (i - 1) * 140,
      y: 20,
      width: 110,
      height: 30,
      opacity: 1,
      text: `Ch ${i}`,
      fontSize: 14,
      color: "#1d4ed8",
      href: `#ch-${i}`,
      interaction: { kind: "scroll", targetAnchor: `ch-${i}` },
    });
  }
  for (let i = 0; i < 6; i++) {
    comps.push({
      id: `noise-link-${i}`,
      type: "text",
      name: "a",
      x: 1050 + i * 24,
      y: 22,
      width: 18,
      height: 18,
      opacity: 1,
      text: "a",
      fontSize: 12,
      color: "#1d4ed8",
      href: "https://example.com",
      interaction: { kind: "link", href: "https://example.com" },
    });
    comps.push({
      id: `dot-${i}`,
      type: "container",
      name: "Dot",
      x: 30 + i * 20,
      y: 66,
      width: 6,
      height: 6,
      opacity: 1,
      background: "#cbd5e1",
    });
  }

  const chapterTitles = [
    "Chapter 1: Heritage & Mill Towns",
    "Chapter 2: Civic Architecture",
    "Chapter 3: Food & Markets",
    "Chapter 4: Parks & West Pennine Moors",
    "Chapter 5: Arts, Octagon & Culture",
    "Chapter 6: Sports & Stadium Life",
    "Chapter 7: Practical Planning & Transport",
  ];

  let count = comps.length;
  chapterTitles.forEach((title, idx) => {
    // Leave a 120px open gap between chapters
    const yBase = 140 + idx * 820;
    comps.push(
      makeText(`ch-${idx + 1}-heading`, title, 60, yBase, {
        name: `Heading ${idx + 1}`,
        fontSize: 34,
        fontWeight: 700,
        fontFamily: "Playfair Display, serif",
        color: "#111827",
        width: 820,
        height: 46,
      }),
    );
    count += 1;

    // Populate ~30 layers per chapter to reach 236 layers total
    for (let j = 0; j < 29; j++) {
      const col = j % 3;
      const row = Math.floor(j / 3);
      const y = yBase + 66 + row * 60;
      const x = 60 + col * 380;
      if (j === 0) {
        comps.push({
          id: `ch-${idx + 1}-cta`,
          type: "text",
          name: `Chapter ${idx + 1} Button`,
          x,
          y,
          width: 220,
          height: 40,
          opacity: 1,
          text: `Explore Chapter ${idx + 1}`,
          fontSize: 15,
          fontFamily: "Inter, sans-serif",
          color: "#ffffff",
          background: "#b45309",
          interaction: { kind: "button" },
          href: `https://visitbolton.example/ch-${idx + 1}`,
        });
      } else if (j % 4 === 0) {
        comps.push({
          id: `ch-${idx + 1}-card-${j}`,
          type: "container",
          name: `Card ${idx + 1}.${j}`,
          x,
          y,
          width: 340,
          height: 48,
          opacity: 1,
          background: "#ffffff",
          borderColor: "#d97706",
          borderWidth: 1,
        });
      } else {
        comps.push(
          makeText(`ch-${idx + 1}-body-${j}`, `Detail note ${idx + 1}.${j} covering Bolton highlights`, x, y, {
            name: `Paragraph ${idx + 1}.${j}`,
            fontSize: 15,
            fontFamily: "Inter, sans-serif",
            color: "#374151",
            width: 340,
            height: 42,
          }),
        );
      }
      count += 1;
    }
  });

  // Pad to exactly 236 layers
  while (comps.length < 236) {
    const k = comps.length;
    comps.push(
      makeText(`extra-${k}`, `Appendix item ${k}`, 60, 5880, {
        width: 300,
        height: 30,
        fontSize: 14,
      }),
    );
  }

  slide.components = comps.slice(0, 236);
  deck.slides = [slide];
  return deck;
}

test("3-way merge preserves non-conflicting user & assistant edits and resolves same-component conflicts cleanly", () => {
  const base = twoCompDeck();
  base.id = "sync_merge_1";
  base.revision = 1;

  // User edits comp-a and adds comp-user; assistant edits comp-b and adds comp-ai
  const local = structuredClone(base);
  local.slides[0]!.components[0]!.text = "User Edited A";
  local.slides[0]!.components.push(makeText("comp-user", "User Added", 60, 280));

  const remote = structuredClone(base);
  remote.revision = 2;
  remote.source = "agent";
  remote.slides[0]!.components[1]!.text = "Assistant Edited B";
  remote.slides[0]!.components.push(makeText("comp-ai", "Assistant Added", 520, 180));

  const dirty = diffDirtyComponentIds(base, local);
  assert.deepEqual([...dirty].sort(), ["comp-a", "comp-user"]);

  const merged = mergeDecksThreeWay({
    baseDeck: base,
    localDeck: local,
    remoteDeck: remote,
    dirtyComponentIds: dirty,
  });

  assert.equal(merged.hasPreservedLocalChanges, true);
  assert.deepEqual(merged.conflictedIds, []);
  assert.deepEqual([...merged.preservedLocalIds].sort(), ["comp-a", "comp-user"]);
  const byId = new Map(merged.deck.slides[0]!.components.map((c) => [c.id, c]));
  assert.equal(byId.get("comp-a")?.text, "User Edited A");
  assert.equal(byId.get("comp-b")?.text, "Assistant Edited B");
  assert.equal(byId.get("comp-user")?.text, "User Added");
  assert.equal(byId.get("comp-ai")?.text, "Assistant Added");
  assert.equal(merged.deck.revision, 2);

  // Same-component conflict: remote wins while flagging conflictedIds
  const conflictRemote = structuredClone(base);
  conflictRemote.revision = 3;
  conflictRemote.source = "agent";
  conflictRemote.slides[0]!.components[0]!.text = "Assistant Override A";

  const conflict = mergeDecksThreeWay({
    baseDeck: base,
    localDeck: local,
    remoteDeck: conflictRemote,
    dirtyComponentIds: new Set(["comp-a"]),
  });
  assert.deepEqual(conflict.conflictedIds, ["comp-a"]);
  assert.equal(conflict.deck.slides[0]!.components.find((c) => c.id === "comp-a")?.text, "Assistant Override A");
  // User's unrelated addition still survives
  assert.equal(conflict.deck.slides[0]!.components.find((c) => c.id === "comp-user")?.text, "User Added");
});

test("deckStore optimistic revision locking, bounded 20-rev history ring buffer, and monotonic rollback", () => {
  const created = deckStore.create(twoCompDeck(), "user");
  const id = created.id!;
  assert.equal(created.revision, 1);

  const notifications: number[] = [];
  const unsub = deckStore.subscribe(id, (d) => notifications.push(d.revision ?? 0));

  // Matching expectedRevision succeeds
  const rev2 = deckStore.save(
    id,
    { ...created, title: "Revision 2 Title" },
    { source: "agent", expectedRevision: 1 },
  );
  assert.equal(rev2.revision, 2);
  assert.deepEqual(notifications, [2]);

  // Stale expectedRevision=1 rejects without mutating or emitting SSE
  assert.throws(
    () =>
      deckStore.save(
        id,
        { ...created, title: "Stale Clobber" },
        { source: "user", expectedRevision: 1 },
      ),
    (err: unknown) => {
      assert.ok(err instanceof RevisionConflictError);
      assert.equal(err.code, "revision_conflict");
      assert.equal(err.currentRevision, 2);
      assert.equal(err.deck.title, "Revision 2 Title");
      return true;
    },
  );
  assert.equal(deckStore.get(id)?.title, "Revision 2 Title");
  assert.deepEqual(notifications, [2]);

  // Save rev 3 then roll back to rev 2 (default expectedRevision - 1)
  const rev3 = deckStore.save(
    id,
    { ...rev2, title: "Revision 3 Title" },
    { source: "agent", expectedRevision: 2 },
  );
  assert.equal(rev3.revision, 3);

  const rolled = deckStore.rollback(id, { expectedRevision: 3 });
  assert.equal(rolled.revision, 4); // monotonically forward!
  assert.equal(rolled.title, "Revision 2 Title");
  assert.deepEqual(notifications, [2, 3, 4]);

  // Stale rollback throws RevisionConflictError
  assert.throws(
    () => deckStore.rollback(id, { expectedRevision: 3 }),
    (err: unknown) => err instanceof RevisionConflictError && err.currentRevision === 4,
  );

  // Bounded ring buffer caps at MAX_REVISION_HISTORY (20)
  let current = rolled;
  for (let i = 0; i < 25; i++) {
    current = deckStore.save(id, { ...current, title: `Step ${i}` }, { source: "agent" });
  }
  const history = deckStore.getRevisionHistory(id);
  assert.equal(history.length, MAX_REVISION_HISTORY);
  assert.equal(history[history.length - 1]!.revision, current.revision);
  assert.equal(history[0]!.revision, (current.revision ?? 0) - MAX_REVISION_HISTORY + 1);

  // Rolling back to an evicted revision throws RollbackUnavailableError
  assert.throws(
    () => deckStore.rollback(id, { expectedRevision: current.revision!, targetRevision: 1 }),
    (err: unknown) => {
      assert.ok(err instanceof RollbackUnavailableError);
      assert.equal(err.code, "rollback_unavailable");
      assert.equal(err.availableRevisions.length, MAX_REVISION_HISTORY);
      return true;
    },
  );

  unsub();
});

test("HTTP PUT /api/decks/:id enforces expectedRevision and If-Match with 409 Conflict and saveHostedDeck re-throws", async (t) => {
  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${addr.port}`;

  const created = deckStore.create(twoCompDeck(), "user");
  const id = created.id!;

  // Preflight allows If-Match
  const preflight = await fetch(`${base}/api/decks/${id}`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /If-Match/i);

  // Valid PUT with If-Match: "1" succeeds and bumps to rev 2
  const okRes = await fetch(`${base}/api/decks/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": '"1"' },
    body: JSON.stringify({ ...created, title: "Updated via If-Match", expectedRevision: 1 }),
  });
  assert.equal(okRes.status, 200);
  const saved = (await okRes.json()) as Deck & { expectedRevision?: unknown };
  assert.equal(saved.revision, 2);
  assert.equal(saved.title, "Updated via If-Match");
  assert.equal("expectedRevision" in saved, false);

  // Stale PUT via JSON body expectedRevision returns 409
  const staleBody = await fetch(`${base}/api/decks/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...created, title: "Stale Body", expectedRevision: 1 }),
  });
  assert.equal(staleBody.status, 409);
  const conflictBody = (await staleBody.json()) as { error: string; currentRevision: number; deck: Deck };
  assert.equal(conflictBody.error, "revision_conflict");
  assert.equal(conflictBody.currentRevision, 2);
  assert.equal(conflictBody.deck.title, "Updated via If-Match");

  // Stale PUT via weak If-Match header returns 409
  const staleHeader = await fetch(`${base}/api/decks/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": 'W/"1"' },
    body: JSON.stringify({ ...created, title: "Stale Header" }),
  });
  assert.equal(staleHeader.status, 409);

  // saveHostedDeck must propagate HttpRevisionConflictError without calling save_deck fallback
  let fallbackCalled = false;
  await assert.rejects(
    () =>
      saveHostedDeck({
        deck: created,
        expectedRevision: 1,
        serverBase: base,
        hostConnected: true,
        putDeck: async () => {
          throw new HttpRevisionConflictError(2, saved);
        },
        callSaveTool: async () => {
          fallbackCalled = true;
          return { content: [] };
        },
      }),
    (err: unknown) => err instanceof HttpRevisionConflictError && err.currentRevision === 2,
  );
  assert.equal(fallbackCalled, false);
});

test("gracefulShutdown terminates active SSE streams immediately and honors bounded timeout", async () => {
  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const deck = deckStore.create(twoCompDeck(), "user");
  const sseRes = await fetch(`http://127.0.0.1:${addr.port}/api/decks/${deck.id}/events`);
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);

  const t0 = performance.now();
  const result = await gracefulShutdown(server, {
    timeoutMs: 1_500,
    closeBrowsers: async () => {},
  });
  const elapsed = performance.now() - t0;
  assert.equal(result.timedOut, false);
  assert.ok(result.closedSseStreams >= 1);
  assert.ok(elapsed < 800, `Expected fast shutdown, took ${elapsed}ms`);

  // Verify the SSE stream ended cleanly
  const afterClose = await reader.read();
  assert.equal(afterClose.done, true);

  // Verify bounded timeout even if browser close hangs forever
  const server2 = createApp().listen(0, "127.0.0.1");
  await once(server2, "listening");
  const t1 = performance.now();
  const timed = await gracefulShutdown(server2, {
    timeoutMs: 120,
    closeBrowsers: () => new Promise(() => {}),
  });
  const elapsed2 = performance.now() - t1;
  assert.equal(timed.timedOut, true);
  assert.ok(elapsed2 < 600, `Expected bounded timeout, took ${elapsed2}ms`);
});

test("7-chapter / 236-layer outline covers Ch. 7, filters nav noise, prioritizes viewport, includes tokens & gaps, and fits token budget", () => {
  const deck = buildSevenChapterDeck();
  deck.id = "bolton_7ch";
  deck.revision = 5;
  assert.equal(deck.slides[0]!.components.length, 236);

  const bands = sectionBands(deck.slides[0]!, deck.height);
  assert.equal(bands.length, 7);
  assert.ok(bands.some((b) => b.id === "ch-7-heading" && /Chapter 7/.test(b.label)));

  const tokens = extractDesignTokens(deck, deck.slides[0]!);
  assert.ok(tokens.backgrounds.includes("#faf7f2"));
  assert.ok(tokens.accents.includes("#b45309"));
  assert.equal(tokens.headingFont?.family, "Playfair Display");
  assert.equal(tokens.bodyFont?.family, "Inter");
  assert.ok(tokens.cssVars && Object.keys(tokens.cssVars).length > 0);

  const slots = detectFreeSlots(deck.slides[0]!, deck.height, deck.width);
  assert.ok(slots.length >= 3, `Expected >= 3 free vertical slots, got ${slots.length}`);
  assert.ok(slots.every((s) => s.height >= 24));

  // Scroll viewport to Chapter 7 (y = 5000..5850)
  const ch7Viewport = { yStart: 5000, yEnd: 5850, scrollY: 5000 };
  const outline = buildCanvasOutline(deck, {
    slideIndex: 0,
    viewport: ch7Viewport,
    layoutState: "ready",
    limit: 24,
  });

  // All 7 chapter headings survive in both sections and landmarks
  assert.equal(outline.sections.length, 7);
  for (let i = 1; i <= 7; i++) {
    assert.ok(
      outline.landmarks.some((l) => l.id === `ch-${i}-heading`),
      `Missing Chapter ${i} heading in landmarks`,
    );
  }

  // Single-char "a" noise and middle nav bar links are filtered out
  assert.equal(outline.landmarks.some((l) => l.label === "a"), false);
  assert.equal(outline.interactive.some((i) => i.id.startsWith("noise-link-")), false);
  const navInLandmarks = outline.landmarks.filter((l) => l.id.startsWith("nav-ch-"));
  assert.ok(navInLandmarks.length <= 2, `Too many header nav links in landmarks: ${navInLandmarks.length}`);

  // Chapter 7 viewport items are prioritized
  assert.ok(outline.landmarks.some((l) => l.id === "ch-7-cta"), "Ch. 7 CTA should be prioritized in viewport");
  assert.equal(outline.interactive[0]?.id, "ch-7-cta", "Ch. 7 CTA should be top interactive element in Ch. 7 viewport");

  // Full live context + lean text parity + token budget (< 2,200 estimated tokens)
  const ctx = liveCanvasContext(deck, 0, ["ch-7-heading"], { viewport: ch7Viewport, layoutState: "ready" });
  const text = formatCanvasContextText(ctx);
  assert.match(text, /deckId=bolton_7ch/);
  assert.match(text, /revision=5/);
  assert.match(text, /layoutState=ready/);
  assert.match(text, /Viewport Y: 5000\.\.5850/);
  assert.match(text, /Chapter 7: Practical Planning & Transport/);
  assert.match(text, /Design tokens:/);
  assert.match(text, /Open gaps:/);
  assert.match(text, /omitted/);

  const totalChars = text.length + JSON.stringify(ctx).length;
  const estTokens = Math.ceil(totalChars / 4);
  assert.ok(estTokens < 2_200, `Expected < 2200 estimated tokens, got ${estTokens} (${totalChars} chars)`);
});

test("provisional layoutState advertises zero dead pre-flatten IDs in structured and text context", () => {
  const deck = twoCompDeck();
  deck.id = "provisional_1";
  deck.revision = 1;
  deck.rawHtml = "<html><body><h1>Hello</h1></body></html>";

  const ctx = liveCanvasContext(deck, 0, ["comp-a"], { layoutState: "provisional" });
  assert.equal(ctx.layoutState, "provisional");
  assert.deepEqual(ctx.sections, []);
  assert.deepEqual(ctx.landmarks, []);
  assert.deepEqual(ctx.interactive, []);
  assert.deepEqual(ctx.selectedIds, []);
  assert.deepEqual(ctx.selected, []);
  assert.deepEqual(ctx.freeSlots, []);
  assert.match(ctx.hint, /layoutState="ready"/);

  const text = formatCanvasContextText(ctx);
  assert.match(text, /layoutState=provisional/);
  assert.equal(text.includes("comp-a"), false);
  assert.equal(text.includes("comp-b"), false);
});

test("Chromium hosted E2E: SSE assistant patch during 800ms debounce preserves user edit AND Undo stack", browserOnly, async (t) => {
  const deck = deckStore.create(twoCompDeck(), "user");
  const id = deck.id!;

  const app = createApp();
  app.get("/host", (_req, res) =>
    res.send(`<!doctype html><link rel="icon" href="data:,"><script>
      window.contexts = [];
      addEventListener('message', ({data, source}) => {
        const {method, params, id} = data || {};
        const send = payload => source.postMessage({jsonrpc:'2.0', ...payload}, location.origin);
        if (method === 'ui/initialize') send({id, result:{protocolVersion:params.protocolVersion,
          hostInfo:{name:'test',version:'1'},hostCapabilities:{updateModelContext:{text:{}}},hostContext:{displayMode:'inline'}}});
        if (method === 'ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:{content:[],structuredContent:{deckId:'${id}'}}});
        if (method === 'ui/update-model-context') {
          window.context = params.structuredContent;
          window.contextText = params.content?.[0]?.text || '';
          window.contexts.push(params.structuredContent);
          send({id, result:{}});
        }
      });
    </script><iframe width="1250" height="800" src="/canvas"></iframe>`),
  );

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setViewport({ width: 1300, height: 850 });
  await page.setRequestInterception(true);
  page.on("request", (req) =>
    req.url().startsWith("https://fonts.")
      ? req.respond({ status: 200, contentType: "text/css", body: "/* offline */" })
      : req.continue(),
  );

  await page.goto(`http://127.0.0.1:${addr.port}/host`);
  const frame = page.frames().find((f) => f.url().endsWith("/canvas"))!;
  await frame.waitForSelector('#slide [data-id="comp-a"]');
  await page.waitForFunction('window.context?.layoutState === "ready" && window.context?.revision === 1');

  // 1. User double-clicks comp-a, edits it, presses Escape -> starts 800ms autosave debounce (NOT saved yet!)
  await frame.click('#slide [data-id="comp-a"]', { count: 2 });
  await frame.waitForSelector('#slide [data-id="comp-a"].editing');
  await page.keyboard.down("Control");
  await page.keyboard.press("KeyA");
  await page.keyboard.up("Control");
  await page.keyboard.type("User Live Edit A");
  await page.keyboard.press("Escape");
  await frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-a"]\')?.textContent?.includes("User Live Edit A")',
  );
  // Confirm server is still at rev 1 (user edit is still inside debounce window)
  assert.equal(deckStore.get(id)!.revision, 1);

  // 2. Immediately push an assistant SSE patch modifying comp-b (rev 2)
  const currentServerDeck = structuredClone(deckStore.get(id)!);
  currentServerDeck.slides[0]!.components.find((c) => c.id === "comp-b")!.text = "Assistant Live Edit B";
  deckStore.save(id, currentServerDeck, { source: "agent", expectedRevision: 1 });

  // 3. Verify BOTH edits appear together in the DOM right after SSE merge
  await frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-b"]\')?.textContent?.includes("Assistant Live Edit B")',
  );
  const compAText = await frame.$eval('#slide [data-id="comp-a"]', (el) => el.textContent ?? "");
  assert.match(compAText, /User Live Edit A/, "User unsaved edit must survive SSE assistant patch");

  // 4. Wait for rescheduled autosave to persist merged rev 3 to server
  await page.waitForFunction('window.context?.revision >= 3');
  const persisted = deckStore.get(id)!;
  assert.equal(persisted.slides[0]!.components.find((c) => c.id === "comp-a")?.text, "User Live Edit A");
  assert.equal(persisted.slides[0]!.components.find((c) => c.id === "comp-b")?.text, "Assistant Live Edit B");

  // 5. Verify Undo stack was NOT wiped by SSE: Ctrl+Z reverts assistant merge, second Ctrl+Z reverts user edit
  await frame.click("#viewport");
  await page.keyboard.down("Control");
  await page.keyboard.press("KeyZ");
  await page.keyboard.up("Control");
  await frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-b"]\')?.textContent?.includes("Original B")',
  );
  const afterFirstUndoA = await frame.$eval('#slide [data-id="comp-a"]', (el) => el.textContent ?? "");
  assert.match(afterFirstUndoA, /User Live Edit A/);

  await page.keyboard.down("Control");
  await page.keyboard.press("KeyZ");
  await page.keyboard.up("Control");
  await frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-a"]\')?.textContent?.includes("Original A")',
  );
});

test("Chromium hosted E2E: raw HTML import transitions provisional -> ready with zero dead pre-flatten IDs", browserOnly, async (t) => {
  const html = `<!doctype html><html><body style="margin:0;padding:40px;font-family:sans-serif;background:#ffffff;">
    <h1 style="font-size:36px;color:#111827;">Bolton Provisional Test</h1>
    <p style="font-size:16px;color:#374151;">Measured layout should replace server parser IDs cleanly.</p>
    <a href="https://example.com" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#fff;border-radius:8px;">Visit Site</a>
  </body></html>`;
  const created = deckStore.createFromHtml(html, "agent", { title: "Provisional Flow", mode: "free" });
  const id = created.id!;
  assert.ok(created.rawHtml, "createFromHtml should mark deck with rawHtml for browser flattening");

  const app = createApp();
  app.get("/host", (_req, res) =>
    res.send(`<!doctype html><link rel="icon" href="data:,"><script>
      window.contexts = [];
      addEventListener('message', ({data, source}) => {
        const {method, params, id} = data || {};
        const send = payload => source.postMessage({jsonrpc:'2.0', ...payload}, location.origin);
        if (method === 'ui/initialize') send({id, result:{protocolVersion:params.protocolVersion,
          hostInfo:{name:'test',version:'1'},hostCapabilities:{updateModelContext:{text:{}}},hostContext:{displayMode:'inline'}}});
        if (method === 'ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:{content:[],structuredContent:{deckId:'${id}'}}});
        if (method === 'ui/update-model-context') {
          window.contexts.push(params.structuredContent);
          send({id, result:{}});
        }
      });
    </script><iframe width="1250" height="800" src="/canvas"></iframe>`),
  );

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setViewport({ width: 1300, height: 850 });
  await page.setRequestInterception(true);
  page.on("request", (req) =>
    req.url().startsWith("https://fonts.")
      ? req.respond({ status: 200, contentType: "text/css", body: "/* offline */" })
      : req.continue(),
  );

  await page.goto(`http://127.0.0.1:${addr.port}/host`);
  await page.waitForFunction(
    'window.contexts.some(c => c.layoutState === "ready" && c.landmarks.length > 0 && c.revision >= 2)',
  );

  const contexts = (await page.evaluate(() => Reflect.get(window, "contexts"))) as Array<{
    layoutState: string;
    revision: number;
    landmarks: Array<{ id: string }>;
    sections: Array<{ id: string }>;
  }>;

  assert.ok(contexts.length >= 2, `Expected provisional + ready contexts, got ${contexts.length}`);
  assert.equal(contexts[0]!.layoutState, "provisional");
  assert.deepEqual(contexts[0]!.landmarks, []);
  assert.deepEqual(contexts[0]!.sections, []);

  const readyCtx = contexts.find((c) => c.layoutState === "ready" && c.landmarks.length > 0)!;
  assert.ok(readyCtx);
  const persisted = deckStore.get(id)!;
  const persistedIds = new Set(persisted.slides[0]!.components.map((c) => c.id));
  for (const lm of readyCtx.landmarks) {
    assert.ok(persistedIds.has(lm.id), `Ready landmark ID ${lm.id} must exist in persisted flattened deck`);
  }
});

test("Chromium hosted E2E: stale autosave PUT hitting 409 Conflict auto-merges and retries without clobbering assistant edit", browserOnly, async (t) => {
  const deck = deckStore.create(twoCompDeck(), "user");
  const id = deck.id!;

  // Return 503 on SSE /events so the client genuinely races with stale expectedRevision on PUT
  const baseApp = createApp();
  const testApp = (await import("express")).default();
  testApp.get("/api/decks/:id/events", (_req, res) => res.status(503).end());
  testApp.get("/host", (_req, res) =>
    res.send(`<!doctype html><link rel="icon" href="data:,"><script>
      window.contexts = [];
      addEventListener('message', ({data, source}) => {
        const {method, params, id} = data || {};
        const send = payload => source.postMessage({jsonrpc:'2.0', ...payload}, location.origin);
        if (method === 'ui/initialize') send({id, result:{protocolVersion:params.protocolVersion,
          hostInfo:{name:'test',version:'1'},hostCapabilities:{updateModelContext:{text:{}}},hostContext:{displayMode:'inline'}}});
        if (method === 'ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:{content:[],structuredContent:{deckId:'${id}'}}});
        if (method === 'ui/update-model-context') {
          window.context = params.structuredContent;
          window.contexts.push(params.structuredContent);
          send({id, result:{}});
        }
      });
    </script><iframe width="1250" height="800" src="/canvas"></iframe>`),
  );
  testApp.use(baseApp);

  const server = testApp.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setViewport({ width: 1300, height: 850 });

  let saw409 = false;
  page.on("response", (res) => {
    if (res.request().method() === "PUT" && res.status() === 409) saw409 = true;
  });
  await page.setRequestInterception(true);
  page.on("request", (req) =>
    req.url().startsWith("https://fonts.")
      ? req.respond({ status: 200, contentType: "text/css", body: "/* offline */" })
      : req.continue(),
  );

  await page.goto(`http://127.0.0.1:${addr.port}/host`);
  const frame = page.frames().find((f) => f.url().endsWith("/canvas"))!;
  await frame.waitForSelector('#slide [data-id="comp-a"]');
  await page.waitForFunction('window.context?.layoutState === "ready" && window.context?.revision === 1');

  // Server advances to rev 2 while SSE is unavailable (poll interval is 3s, so client still holds rev 1)
  const serverDeck = structuredClone(deckStore.get(id)!);
  serverDeck.slides[0]!.components.find((c) => c.id === "comp-b")!.text = "Server Rev 2 B";
  deckStore.save(id, serverDeck, { source: "agent", expectedRevision: 1 });
  assert.equal(deckStore.get(id)!.revision, 2);

  // User edits comp-a -> autosave PUT sends expectedRevision=1 -> receives 409 -> 3-way merges -> retries with expectedRevision=2!
  await frame.click('#slide [data-id="comp-a"]', { count: 2 });
  await frame.waitForSelector('#slide [data-id="comp-a"].editing');
  await page.keyboard.down("Control");
  await page.keyboard.press("KeyA");
  await page.keyboard.up("Control");
  await page.keyboard.type("User 409 Merged A");
  await page.keyboard.press("Escape");

  await page.waitForFunction('window.context?.revision === 3');
  assert.equal(saw409, true, "Expected initial stale PUT to receive 409 Conflict");

  const finalDeck = deckStore.get(id)!;
  assert.equal(finalDeck.revision, 3);
  assert.equal(finalDeck.slides[0]!.components.find((c) => c.id === "comp-a")?.text, "User 409 Merged A");
  assert.equal(finalDeck.slides[0]!.components.find((c) => c.id === "comp-b")?.text, "Server Rev 2 B");
});
