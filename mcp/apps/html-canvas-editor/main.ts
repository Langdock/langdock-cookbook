import { closeBlockCompiler } from "./src/block-compiler.ts";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express from "express";
import type { Request, Response } from "express";
import type { Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deckToHtml, fileSlug } from "./src/html.ts";
import { PDF_MIME, closePdfBrowser, deckToPdf, htmlToPdf } from "./src/pdf.ts";
import { PPTX_MIME, deckToPptx } from "./src/pptx.ts";
import { CanvasUnavailableError } from "./src/canvas-unavailable.ts";
import { formatRetentionDuration } from "./src/retention.ts";
import { RevisionConflictError, RevisionRequiredError, deckStore, isValidDeckId, retentionConfig } from "./src/store.ts";
import { createServer, readCanvasHtml } from "./server.ts";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8788);
const { documentRetentionMs, downloadRetentionMs } = retentionConfig;
const retention = {
  document: formatRetentionDuration(documentRetentionMs), documentMs: documentRetentionMs,
  download: formatRetentionDuration(downloadRetentionMs), downloadMs: downloadRetentionMs,
};
const activeSseClosers = new Set<() => void>();

/** Close all open SSE responses immediately so HTTP server shutdown never hangs. */
export function closeActiveSseStreams(): number {
  const closers = [...activeSseClosers];
  for (const close of closers) {
    try {
      close();
    } catch {
      // ignore stream errors during shutdown
    }
  }
  return closers.length;
}

function parseExpectedRevision(req: Request): number | undefined {
  const rawBody = (req.body as { expectedRevision?: unknown } | undefined)?.expectedRevision;
  if (typeof rawBody === "number" && Number.isInteger(rawBody) && rawBody >= 0) {
    return rawBody;
  }
  if (typeof rawBody === "string" && /^\d+$/.test(rawBody.trim())) {
    return Number(rawBody.trim());
  }
  const ifMatch = req.headers["if-match"];
  if (typeof ifMatch === "string") {
    const cleaned = ifMatch.trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "").trim();
    if (/^\d+$/.test(cleaned)) {
      return Number(cleaned);
    }
  }
  return undefined;
}

async function sendCanvas(req: Request, res: Response) {
  try {
    const html = await readCanvasHtml(publicBaseUrl(req));
    res.type("html").send(html);
  } catch {
    res.sendFile(path.join(rootDir, "dist", "mcp-app.html"));
  }
}

export function publicBaseUrl(req: Pick<Request, "headers" | "protocol">): string {
  const configured = process.env.PUBLIC_BASE_URL?.trim() || process.env.PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol ?? "http").split(",")[0]!.trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? `localhost:${port}`)
    .split(",")[0]!
    .trim();
  return `${proto}://${host}`;
}

function sendDeckDownload(res: Response, html: string, title: string) {
  res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(title)}.html"`);
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(html);
}

function requireMcpAuth(req: Request, res: Response, next: () => void) {
  const token = process.env.MCP_AUTH_TOKEN;
  if (!token) {
    next();
    return;
  }
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  const actual = Buffer.from(String(req.headers.authorization ?? ""), "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

export function createApp() {
  const app = express();
  // Explicitly allow opaque-origin ("null") sandboxed MCP App iframes to fetch
  // and autosave decks via GET/PUT /api/decks/:id and SSE /events.
  app.use(
    cors({
      origin: "*",
      methods: ["GET", "POST", "PUT", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "Accept", "If-Match", "X-Client-Id"],
    }),
  );
  // Decks carry their images and fonts inline.
  app.use(express.json({ limit: "32mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", retention });
  });

  // Standalone editor API (the MCP path goes through tools). Everything is
  // keyed by deck id; there is no server-wide current deck.
  app.post("/api/decks", async (req, res) => {
    try {
      if (req.body?.deck) {
        res.json(deckStore.create(req.body.deck, "user"));
        return;
      }
      const html = typeof req.body?.html === "string" ? req.body.html : "";
      const pptx = typeof req.body?.pptxBase64 === "string" ? req.body.pptxBase64 : "";
      const title = typeof req.body?.title === "string" ? req.body.title : undefined;
      const rawMode = req.body?.mode ?? req.body?.canvasMode;
      const mode = rawMode === "slide" || rawMode === "free" ? rawMode : undefined;
      const deck = pptx
        ? await deckStore.createFromPptx(new Uint8Array(Buffer.from(pptx, "base64")), "user", title, { title, mode })
        : html.trim()
          ? deckStore.createFromHtml(html, "user", { title, mode })
          : req.body?.sample
            ? deckStore.createSample()
            : deckStore.createBlank(title, mode);
      res.json(deck);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid deck" });
    }
  });

  // Live Server-Sent Events stream for a specific deckId so an open canvas UI
  // immediately reflects agent updates made via `update_canvas` or `open_slide_canvas`.
  app.get("/api/decks/:id/events", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const id = String(req.params.id);
    if (!isValidDeckId(id)) {
      res.status(400).json({ error: "Invalid deck id" });
      return;
    }
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const writeEvent = (payload: Record<string, unknown>) => {
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // stream closed
      }
    };

    const initial = deckStore.get(id);
    if (initial) {
      writeEvent({
        deckId: initial.id,
        revision: initial.revision ?? 1,
        updatedAt: initial.updatedAt,
        source: initial.source,
        mode: initial.mode ?? "free",
        title: initial.title,
      });
    } else {
      writeEvent({
        deckId: id,
        revision: 0,
        updatedAt: "",
        source: "user",
      });
    }

    const unsubscribe = deckStore.subscribe(id, (deck, change) => {
      writeEvent({
        clientId: change.clientId,
        deckId: deck.id,
        revision: deck.revision ?? 1,
        updatedAt: deck.updatedAt,
        source: deck.source,
        mode: deck.mode ?? "free",
        title: deck.title,
        deck,
      });
    });

    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        // stream closed
      }
    }, 20_000);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      activeSseClosers.delete(forceClose);
    };
    const forceClose = () => {
      cleanup();
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // already ended
      }
    };
    activeSseClosers.add(forceClose);

    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  app.options("/api/decks/:id", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, If-Match, X-Client-Id");
    res.status(204).end();
  });

  app.get("/api/decks/:id", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const id = String(req.params.id);
    if (!isValidDeckId(id)) {
      res.status(400).json({ error: "Invalid deck id" });
      return;
    }
    const deck = deckStore.get(id);
    if (!deck) {
      res.status(404).json({ error: "Unknown deck" });
      return;
    }
    res.json(deck);
  });

  app.get("/api/decks/:id/export.pdf", async (req, res) => {
    const id = String(req.params.id);
    if (!isValidDeckId(id)) {
      res.status(400).json({ error: "Invalid deck id" });
      return;
    }
    const deck = deckStore.get(id);
    if (!deck) {
      res.status(404).json({ error: "Unknown deck" });
      return;
    }
    try {
      const bytes = await deckToPdf(deck);
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(deck.title)}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      res.type(PDF_MIME).send(Buffer.from(bytes));
    } catch (error) {
      console.error("PDF export failed:", error);
      res.status(500).type("text/plain").send("Could not build the PDF file. Please try again.\n");
    }
  });

  app.put("/api/decks/:id", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const id = String(req.params.id);
    if (!isValidDeckId(id)) {
      res.status(400).json({ error: "Invalid deck id" });
      return;
    }
    try {
      const expectedRevision = parseExpectedRevision(req);
      const body = req.body && typeof req.body === "object" ? { ...req.body } : {};
      delete (body as { expectedRevision?: unknown }).expectedRevision;
      const headerClient = req.headers["x-client-id"];
      const bodyClient = (body as { clientId?: unknown }).clientId;
      delete (body as { clientId?: unknown }).clientId;
      const rawClient = typeof headerClient === "string" ? headerClient : bodyClient;
      const clientId = typeof rawClient === "string" && /^[\w-]{6,64}$/.test(rawClient) ? rawClient : undefined;
      res.json(
        deckStore.save(id, { ...body, id }, { source: "user", expectedRevision, clientId, requireRevision: true }),
      );
    } catch (error) {
      if (error instanceof CanvasUnavailableError) {
        res.status(error.code === "expired" ? 410 : 404).json({ error: error.code, message: error.message });
        return;
      }
      if (error instanceof RevisionRequiredError) {
        res.status(400).json({
          error: "revision_required",
          message: "Reload the latest version before saving.",
          currentRevision: error.currentRevision,
        });
        return;
      }
      if (error instanceof RevisionConflictError) {
        res.status(409).json({
          error: "revision_conflict",
          currentRevision: error.currentRevision,
          deck: error.deck,
        });
        return;
      }
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid deck" });
    }
  });

  // Download of an exact snapshot: the editor posts the deck it has on
  // screen, gets a short-lived id back, and opens /download/:id in a new tab.
  // Needed because the MCP host sandbox blocks <a download> inside the iframe.
  app.post("/api/snapshots", (req, res) => {
    try {
      if (!req.body?.slides?.length) throw new Error("Deck needs at least one slide");
      const id = deckStore.snapshot(req.body);
      res.json({ id, url: `${publicBaseUrl(req)}/download/${id}` });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid deck" });
    }
  });

  // PowerPoint export of the same snapshot. Declared before the plain route
  // so ":id" never swallows the extension.
  app.get("/download/:id.pptx", async (req, res) => {
    const deck = deckStore.readSnapshot(String(req.params.id));
    if (!deck) {
      res.status(404).type("text/plain").send("This download link has expired. Press PPTX in the editor again.\n");
      return;
    }
    try {
      const bytes = await deckToPptx(deck);
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(deck.title)}.pptx"`);
      res.setHeader("Cache-Control", "no-store");
      res.type(PPTX_MIME).send(Buffer.from(bytes));
    } catch (error) {
      console.error("PPTX export failed:", error);
      res.status(500).type("text/plain").send("Could not build the PowerPoint file. Please try again.\n");
    }
  });

  // PDF export of a deck snapshot or direct HTML snapshot. Declared before
  // "/download/:id" so ":id" never swallows the ".pdf" extension.
  app.get("/download/:id.pdf", async (req, res) => {
    const id = String(req.params.id);
    const deck = deckStore.readSnapshot(id);
    const htmlSnap = deck ? undefined : deckStore.readPdfHtmlSnapshot(id);
    if (!deck && !htmlSnap) {
      res.status(404).type("text/plain").send("This download link has expired. Press Download PDF in the editor again.\n");
      return;
    }
    try {
      const bytes = deck ? await deckToPdf(deck) : await htmlToPdf(htmlSnap!.html);
      const title = deck ? deck.title : htmlSnap!.title;
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(title)}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      res.type(PDF_MIME).send(Buffer.from(bytes));
    } catch (error) {
      console.error("PDF export failed:", error);
      res.status(500).type("text/plain").send("Could not build the PDF file. Please try again.\n");
    }
  });

  app.get("/download/:id", (req, res) => {
    const deck = deckStore.readSnapshot(String(req.params.id));
    if (!deck) {
      res.status(404).type("text/plain").send("This download link has expired. Press Download in the editor again.\n");
      return;
    }
    sendDeckDownload(res, deckToHtml(deck), deck.title);
  });

  app.get("/", sendCanvas);
  app.get("/canvas", sendCanvas);
  app.use(express.static(path.join(rootDir, "dist")));

  app.all("/mcp", requireMcpAuth, async (req, res) => {
    const server = createServer(publicBaseUrl(req));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP error:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  return app;
}

/**
 * Clean bounded shutdown: stops accepting new HTTP connections, terminates active
 * SSE streams immediately so `server.close()` does not hang, and closes browser
 * workers within a bounded timeout.
 */
export async function gracefulShutdown(
  server: Server,
  options?: {
    timeoutMs?: number;
    closeBrowsers?: () => Promise<unknown>;
  },
): Promise<{ timedOut: boolean; closedSseStreams: number }> {
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const closeBrowsers =
    options?.closeBrowsers ?? (() => Promise.allSettled([closePdfBrowser(), closeBlockCompiler()]));

  const closedSseStreams = closeActiveSseStreams();
  const serverClosed = new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    } catch {
      resolve();
    }
  });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      server.closeAllConnections?.();
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    await Promise.race([
      Promise.allSettled([serverClosed, Promise.resolve().then(() => closeBrowsers())]).then(() => undefined),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  return { timedOut, closedSseStreams };
}

async function start() {
  const canvasHtml = path.join(rootDir, "dist", "mcp-app.html");
  if (!fs.existsSync(canvasHtml)) {
    throw new Error("Missing dist/mcp-app.html. Run `pnpm build` first.");
  }

  console.log(`Canvas retention: ${retention.document}; download links: up to ${retention.download}`);
  const app = createApp();
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`HTML slide canvas on http://0.0.0.0:${port}`);
    console.log(`Editor: http://localhost:${port}/canvas`);
    console.log(`MCP:    http://localhost:${port}/mcp`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down…`);
    deckStore.stopCleanup();
    void gracefulShutdown(server, { timeoutMs: 5_000 }).finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntrypoint) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
