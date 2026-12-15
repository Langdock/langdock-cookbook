import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { Server } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getFontRegistry } from "./src/asset/fonts.ts";
import { assetStore, type PageMutationAction } from "./src/asset/store.ts";
import type { AssetPage } from "./src/asset/types.ts";
import { base64DecodedLength } from "./src/asset/validate.ts";
import { detectScannedPages, isOcrAvailable, ocrPdf } from "./src/ocr.ts";
import { compressPdf, formatBytes } from "./src/pdf-compress.ts";
import type { CompressLevel } from "./src/pdf-compress.ts";
import { docToPdf, type ExportPdfOptions } from "./src/pdf-export.ts";
import { inspectPdfForms } from "./src/pdf-forms.ts";
import { describeIndices, parseRanges, pdfPageCount, splitAfter } from "./src/pdf-pages.ts";
import {
  DEFAULT_MAX_SNAPSHOT_COUNT,
  DEFAULT_SNAPSHOT_STORE_MAX_BYTES,
  docStore,
  MAX_PDF_BYTES,
  UnknownDocumentError,
  VersionConflictError,
  MissingVersionError,
  validatePdfDoc,
} from "./src/store.ts";
import type { PdfDoc } from "./src/types.ts";
import { fileSlug } from "./src/types.ts";
import type { VersionEvent } from "./src/versions.ts";
import { shutdownSnapshotPool } from "./src/visual-snapshot.ts";
import { createServer, readEditorHtml } from "./server.ts";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8789);

const SAFE_HOST_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_REDACTED_PNG_BYTES = 15 * 1024 * 1024;

function parseTrustProxy(): boolean | number | string {
  const raw = process.env.TRUST_PROXY?.trim();
  if (!raw || raw.toLowerCase() === "false") return false;
  if (raw.toLowerCase() === "true") return true;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

function isTrustProxyEnabled(): boolean {
  const parsed = parseTrustProxy();
  return parsed !== false && parsed !== 0 && parsed !== "0";
}

function isSafeHost(host: string): boolean {
  return host.length > 0 && host.length <= 255 && SAFE_HOST_RE.test(host);
}

function allowedHostsSet(): Set<string> | null {
  const raw = process.env.ALLOWED_HOSTS;
  if (!raw) return null;
  const hosts = raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return hosts.length > 0 ? new Set(hosts) : null;
}

export function publicBaseUrl(req: Pick<Request, "headers"> & { protocol?: string }): string {
  const envPublicUrl = process.env.PUBLIC_URL?.trim();
  if (envPublicUrl) {
    try {
      const parsed = new URL(envPublicUrl);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host) {
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
      }
    } catch {
      // Fall through if PUBLIC_URL is invalid.
    }
  }

  const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  if (railwayDomain && isSafeHost(railwayDomain)) {
    return `https://${railwayDomain}`;
  }

  const trustProxy = isTrustProxyEnabled();
  const rawProto = trustProxy ? (req.headers["x-forwarded-proto"] ?? req.protocol) : req.protocol;
  const protoCandidate = String(rawProto ?? "http").split(",")[0]!.trim().toLowerCase();
  const proto = protoCandidate === "https" || protoCandidate === "http" ? protoCandidate : "http";

  const rawHost = trustProxy ? (req.headers["x-forwarded-host"] ?? req.headers.host) : req.headers.host;
  const hostCandidate = String(rawHost ?? "").split(",")[0]!.trim();
  const allowedHosts = allowedHostsSet();

  const hostValid =
    isSafeHost(hostCandidate) && (!allowedHosts || allowedHosts.has(hostCandidate.toLowerCase()));
  const host = hostValid ? hostCandidate : `localhost:${port}`;
  return `${proto}://${host}`;
}

const EDITOR_BASE_SCRIPT_HASH = createHash("sha256").update('window.__CANVAS_BASE__="";').digest("base64");
const EDITOR_CSP =
  `default-src 'none'; script-src 'self' 'sha256-${EDITOR_BASE_SCRIPT_HASH}' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'`;
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const SSE_KEEPALIVE_MS = 25_000;

const streamsByIp = new Map<string, number>();
const activeSseClosers = new Set<() => void>();

export function closeAllSseStreams(): void {
  for (const close of [...activeSseClosers]) {
    try {
      close();
    } catch {
      // stream already closed
    }
  }
  activeSseClosers.clear();
}

export function activeSseStreamCount(): number {
  return activeSseClosers.size;
}

function openVersionSse(
  req: Request,
  res: Response,
  initial: VersionEvent,
  subscribe: (fn: (event: VersionEvent) => void) => () => void,
) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const count = streamsByIp.get(ip) ?? 0;
  if (count >= 20 || activeSseClosers.size >= 200) {
    res.status(429).json({ error: "Too many open editors. Close one and try again." });
    return;
  }
  streamsByIp.set(ip, count + 1);
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  let unsubscribe = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const close = () => {
    if (closed) return;
    closed = true;
    activeSseClosers.delete(close);
    const remaining = (streamsByIp.get(ip) ?? 1) - 1;
    if (remaining) streamsByIp.set(ip, remaining);
    else streamsByIp.delete(ip);
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    try {
      unsubscribe();
    } catch {
      // ignore
    }
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  };

  activeSseClosers.add(close);
  req.on("close", close);
  res.on("close", close);

  try {
    res.write(`data: ${JSON.stringify(initial)}\n\n`);
  } catch {
    close();
    return;
  }

  unsubscribe = subscribe((event) => {
    if (closed || res.writableEnded) return;
    try {
      if (event.gone) res.write("event: gone\n");
      else if (event.supersededBy) res.write("event: switched\n");
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      if (event.gone) close();
    } catch {
      close();
    }
  });

  heartbeat = setInterval(() => {
    if (closed || res.writableEnded) {
      close();
      return;
    }
    try {
      res.write(": keepalive\n\n");
    } catch {
      close();
    }
  }, SSE_KEEPALIVE_MS);
  heartbeat.unref?.();
}

function requestClientId(req: Request): string | undefined {
  const fromBody = typeof req.body?.clientId === "string" ? req.body.clientId : undefined;
  const rawHeader = req.headers["x-client-id"];
  const fromHeader = typeof rawHeader === "string" ? rawHeader : Array.isArray(rawHeader) ? rawHeader[0] : undefined;
  return fromBody || fromHeader || undefined;
}

async function sendEditor(req: Request, res: Response) {
  try {
    const html = await readEditorHtml(publicBaseUrl(req), { injectBaseGlobal: false });
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", EDITOR_CSP);
    res.type("html").send(html);
  } catch (error) {
    fail(res, error, 500);
  }
}

function bearerMatchesToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader) return false;
  const actualHash = createHash("sha256").update(authHeader).digest();
  const expectedHash = createHash("sha256").update(`Bearer ${expectedToken}`).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function requireMcpAuth(req: Request, res: Response, next: NextFunction) {
  const token = process.env.MCP_AUTH_TOKEN;
  const requireAuth = process.env.REQUIRE_MCP_AUTH === "true";
  if (!token) {
    if (requireAuth) {
      res.status(503).json({ error: "MCP authentication is required but not configured" });
      return;
    }
    next();
    return;
  }
  if (!bearerMatchesToken(req.headers.authorization, token)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

function requireStandaloneCreateAllowed(req: Request, res: Response, next: NextFunction) {
  if (process.env.DISABLE_STANDALONE_CREATE !== "true") {
    next();
    return;
  }
  const token = process.env.MCP_AUTH_TOKEN;
  if (token && bearerMatchesToken(req.headers.authorization, token)) {
    next();
    return;
  }
  res.status(403).json({ error: "Standalone document creation is disabled" });
}

function createRateLimiter(defaultMax: number, windowMs = 60_000) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    let max = defaultMax;
    const rawLimit = process.env.RATE_LIMIT_MAX;
    if (rawLimit !== undefined && rawLimit.trim() !== "") {
      const parsed = Number(rawLimit);
      if (Number.isFinite(parsed) && parsed > 0) {
        max = Math.floor(parsed);
      }
    }
    const now = Date.now();
    const cutoff = now - windowMs;
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const recent = (hits.get(ip) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= max) {
      const oldest = recent[0]!;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      hits.set(ip, recent);
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({ error: "Too many requests" });
      return;
    }
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 1000) {
      for (const [k, list] of hits) {
        if (list.length === 0 || list[list.length - 1]! <= cutoff) {
          hits.delete(k);
        }
      }
    }
    next();
  };
}

function fail(res: Response, error: unknown, status = 400) {
  if (error instanceof VersionConflictError || error instanceof MissingVersionError) {
    const conflict = error instanceof VersionConflictError;
    res
      .status(conflict ? 409 : 400)
      .json({
        error: error.message,
        code: conflict ? "version_conflict" : "missing_version",
        currentVersion: error.currentVersion,
        ...(conflict ? { doc: error.doc } : {}),
      });
    return;
  }
  if (status >= 500) {
    console.error("Server error:", error);
    res.status(status).json({ error: "Internal server error" });
    return;
  }
  res.status(status).json({ error: error instanceof Error ? error.message : "Invalid document" });
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return fallback;
}

const SNAPSHOT_OPTIONS_TTL_MS = 15 * 60 * 1000;
type SnapshotOptionsEntry = { options: ExportPdfOptions; expires: number; bytes: number };
const snapshotOptions = new Map<string, SnapshotOptionsEntry>();

function pruneSnapshotOptions() {
  const now = Date.now();
  for (const [key, entry] of snapshotOptions) {
    if (entry.expires < now) snapshotOptions.delete(key);
  }
}

function setSnapshotOptionsBounded(id: string, options: ExportPdfOptions, bytes: number) {
  pruneSnapshotOptions();
  snapshotOptions.set(id, {
    options,
    expires: Date.now() + SNAPSHOT_OPTIONS_TTL_MS,
    bytes,
  });

  const maxCount = readPositiveIntEnv("MAX_SNAPSHOT_COUNT", DEFAULT_MAX_SNAPSHOT_COUNT);
  const maxBytes = readPositiveIntEnv("SNAPSHOT_STORE_MAX_BYTES", DEFAULT_SNAPSHOT_STORE_MAX_BYTES);
  let totalBytes = 0;
  for (const entry of snapshotOptions.values()) {
    totalBytes += entry.bytes;
  }
  if (snapshotOptions.size > maxCount || totalBytes > maxBytes) {
    for (const [key, entry] of snapshotOptions) {
      if (snapshotOptions.size <= maxCount && totalBytes <= maxBytes) break;
      if (key === id) continue;
      snapshotOptions.delete(key);
      totalBytes -= entry.bytes;
    }
  }
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

export async function isUnmodifiedFromSource(doc: PdfDoc, source: Uint8Array | undefined): Promise<boolean> {
  if (!source?.length) return false;
  if (doc.watermark?.text?.trim()) return false;
  if (doc.headerFooter) {
    const hf = doc.headerFooter;
    if (
      hf.pageNumbers ||
      hf.headerLeft?.trim() ||
      hf.headerCenter?.trim() ||
      hf.headerRight?.trim() ||
      hf.footerLeft?.trim() ||
      hf.footerCenter?.trim() ||
      hf.footerRight?.trim()
    ) {
      return false;
    }
  }
  if (
    doc.metadata &&
    (doc.metadata.title?.trim() ||
      doc.metadata.author?.trim() ||
      doc.metadata.subject?.trim() ||
      doc.metadata.keywords?.trim())
  ) {
    return false;
  }
  if (doc.flattenForms) return false;
  if (doc.formValues && Object.keys(doc.formValues).length > 0) return false;
  for (let index = 0; index < doc.pages.length; index++) {
    const page = doc.pages[index]!;
    if (page.sourceIndex !== index) return false;
    if ((page.rotation ?? 0) !== 0) return false;
    if (page.cropBox) return false;
    if (page.components && page.components.length > 0) return false;
  }
  return (await pdfPageCount(source)) === doc.pages.length;
}

export function createApp(options?: { requireEditorHtml?: boolean }): express.Express {
  if (options?.requireEditorHtml) {
    const editorHtml = path.join(rootDir, "dist", "mcp-app.html");
    if (!fs.existsSync(editorHtml)) throw new Error("Missing dist/mcp-app.html. Run `pnpm build` first.");
  }

  const app = express();
  app.set("trust proxy", parseTrustProxy());

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  const apiCors = cors((req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
      callback(null, { origin: false });
      return;
    }
    const allowed = new Set<string>(["null"]);
    try {
      allowed.add(new URL(publicBaseUrl(req)).origin);
    } catch {
      // ignore
    }
    const extraOrigins = process.env.ALLOWED_ORIGINS;
    if (extraOrigins) {
      for (const item of extraOrigins.split(",")) {
        const trimmed = item.trim();
        if (trimmed) allowed.add(trimmed);
      }
    }
    callback(null, {
      origin: allowed.has(origin) ? origin : false,
      credentials: false,
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Client-Id"],
    });
  });

  app.use((req, res, next) => {
    if (req.path === "/assets" || req.path.startsWith("/assets/")) {
      next();
      return;
    }
    apiCors(req, res, next);
  });

  app.use(["/api", "/download"], (req, res, next) => {
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    if (req.baseUrl === "/api" || req.path.startsWith("/api")) {
      res.setHeader("Content-Security-Policy", API_CSP);
    }
    next();
  });

  const largeJson = express.json({ limit: "60mb" });
  const standardJson = express.json({ limit: "10mb" });
  const heavyLimiter = createRateLimiter(60);
  const mcpLimiter = createRateLimiter(240);

  app.get("/health", (_req, res) => {
    res.type("text/plain").send("ok\n");
  });

  // ---- Design-mode asset API ----

  app.post("/api/assets", heavyLimiter, requireStandaloneCreateAllowed, largeJson, async (req, res) => {
    try {
      const base64 = typeof req.body?.base64 === "string" ? req.body.base64 : "";
      if (!base64) throw new Error("Missing base64 PDF payload");
      const cleaned = base64.replace(/\s+/g, "");
      if (base64DecodedLength(cleaned) > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
      const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
      if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
      if (!Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-")) {
        throw new Error("That file is not a PDF");
      }
      const fileName = typeof req.body?.fileName === "string" && req.body.fileName ? req.body.fileName : "document.pdf";
      const title = typeof req.body?.title === "string" ? req.body.title : undefined;
      const imported = await assetStore.createFromPdf(bytes, fileName, title);
      if (imported.doc) {
        res.json({ mode: "design", doc: imported.doc, ...(imported.report ? { report: imported.report } : {}) });
        return;
      }
      res.json({ mode: "touchup", report: imported.report });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/assets/:id", (req, res) => {
    const doc = assetStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown asset" });
      return;
    }
    res.json({ doc });
  });

  app.get("/api/assets/:id/version", (req, res) => {
    const doc = assetStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown asset" });
      return;
    }
    assetStore.touchViewer(doc.id);
    res.json({ supersededBy: doc.supersededBy, version: doc.version, lastEditedBy: doc.lastEditedBy, lastEditedClientId: doc.lastEditedClientId });
  });

  app.get("/api/assets/:id/events", (req, res) => {
    const id = String(req.params.id);
    const doc = assetStore.get(id);
    if (!doc) {
      res.status(404).json({ error: "Unknown asset" });
      return;
    }
    openVersionSse(
      req,
      res,
      {
        docId: id,
        supersededBy: doc.supersededBy,
        version: doc.version,
        source: doc.lastEditedBy,
        clientId: doc.lastEditedClientId,
        updatedAt: doc.updatedAt,
      },
      (fn) => assetStore.subscribe(id, fn),
    );
  });

  app.get("/api/assets/:id/background.pdf", (req, res) => {
    const bytes = assetStore.getBackground(String(req.params.id));
    if (!bytes) {
      res.status(404).type("text/plain").send("No background PDF for this asset\n");
      return;
    }
    res.type("application/pdf").send(Buffer.from(bytes));
  });

  const versionOptions = (req: Request) => ({
    expectedVersion: req.body?.baseVersion ?? req.body?.expectedVersion ?? req.body?.expectedRevision,
    clientId: requestClientId(req),
    requireVersion: true,
  });
  app.put("/api/assets/:id", standardJson, (req, res) => {
    const baseVersion = versionOptions(req).expectedVersion;
    const pages = req.body?.pages as AssetPage[] | undefined;
    if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion) || !Array.isArray(pages)) {
      res.status(400).json({ error: "Expected baseVersion (integer) and pages (array)" });
      return;
    }
    const result = assetStore.saveFromUser(String(req.params.id), baseVersion, pages, requestClientId(req));
    if (!result.ok) {
      if (result.reason === "unknown") {
        res.status(404).json({ error: "Unknown asset" });
        return;
      }
      if (result.reason === "invalid") {
        res.status(400).json({ error: result.error ?? "Invalid asset pages" });
        return;
      }
      res.status(409).json({ error: "conflict", code: "version_conflict", currentVersion: result.doc?.version, doc: result.doc });
      return;
    }
    res.json({ doc: result.doc });
  });

  app.post("/api/assets/:id/pages", standardJson, async (req, res) => {
    const baseVersion = versionOptions(req).expectedVersion;
    const action = req.body?.action;
    const pageIndex = req.body?.pageIndex;
    const toIndex = req.body?.toIndex;
    if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion) || typeof action !== "string") {
      res.status(400).json({ ok: false, error: "Expected baseVersion (integer) and action" });
      return;
    }
    if (pageIndex !== undefined && (typeof pageIndex !== "number" || !Number.isInteger(pageIndex))) {
      res.status(400).json({ ok: false, error: "pageIndex must be an integer" });
      return;
    }
    if (toIndex !== undefined && (typeof toIndex !== "number" || !Number.isInteger(toIndex))) {
      res.status(400).json({ ok: false, error: "toIndex must be an integer" });
      return;
    }
    try {
      const result = await assetStore.mutatePages(String(req.params.id), {
        baseVersion,
        clientId: requestClientId(req),
        action: action as PageMutationAction,
        pageIndex,
        toIndex,
      });
      if (!result.ok) {
        if (result.reason === "unknown") {
          res.status(404).json({ ok: false, error: "Unknown asset" });
          return;
        }
        if (result.reason === "conflict") {
          res
            .status(409)
            .json({
              ok: false,
              error: "version_conflict",
              code: "version_conflict",
              currentVersion: result.doc.version,
              doc: result.doc,
            });
          return;
        }
        res.status(400).json({ ok: false, error: result.error });
        return;
      }
      res.status(200).json({ ok: true, doc: result.doc });
    } catch (error) {
      console.error("Asset page mutation failed:", error);
      res.status(500).json({ ok: false, error: "Page mutation failed" });
    }
  });

  app.get("/api/assets/:id/export.pdf", async (req, res) => {
    const id = String(req.params.id);
    const doc = assetStore.get(id);
    const background = assetStore.getBackground(id);
    if (!doc || !background) {
      res.status(404).type("text/plain").send("Unknown asset\n");
      return;
    }
    try {
      const clean = req.query.clean === "1" || req.query.clean === "true";
      const bytes = await assetStore.exportPdf(id, { includeSource: !clean });
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(doc.title)}${clean ? "-clean" : ""}.pdf"`);
      res.type("application/pdf").send(Buffer.from(bytes));
    } catch (error) {
      console.error("Asset export failed:", error);
      res.status(500).type("text/plain").send("Could not export the asset PDF. Please try again.\n");
    }
  });

  // ---- Font registry API ----

  app.get("/api/fonts", (_req, res) => {
    try {
      const registry = getFontRegistry();
      res.json({
        fonts: registry.entries.map((entry) => ({
          key: entry.key,
          url: `/fonts/${encodeURIComponent(entry.file)}`,
          fallback: !!entry.fallback,
        })),
      });
    } catch (error) {
      fail(res, error, 500);
    }
  });

  app.get("/fonts/:file", (req, res) => {
    try {
      const registry = getFontRegistry();
      const requested = String(req.params.file);
      // Only serve font files explicitly listed in the registry (never resolve arbitrary paths).
      const entry = registry.entries.find((item) => item.file === requested);
      if (!entry) {
        res.status(404).type("text/plain").send("Unknown font\n");
        return;
      }
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.type("font/ttf").send(Buffer.from(registry.bytes(entry.key)));
    } catch (error) {
      fail(res, error, 500);
    }
  });

  // ---- Standalone touch-up editor API ----
  // (the MCP path goes through tools). Everything is keyed by doc id; there is no server-wide current doc.
  app.post("/api/docs", heavyLimiter, requireStandaloneCreateAllowed, largeJson, async (req, res) => {
    try {
      const base64 = typeof req.body?.pdfBase64 === "string" ? req.body.pdfBase64 : "";
      if (base64) {
        const cleaned = base64.replace(/\s+/g, "");
        if (base64DecodedLength(cleaned) > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
        const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
        if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
        const fileName = typeof req.body?.fileName === "string" ? req.body.fileName : "document.pdf";
        res.json(await docStore.createFromPdf(bytes, fileName, "user"));
        return;
      }
      res.json(docStore.createBlank(typeof req.body?.title === "string" ? req.body.title : undefined));
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/docs/:id", (req, res) => {
    const doc = docStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown document" });
      return;
    }
    res.json(doc);
  });

  app.get("/api/docs/:id/version", (req, res) => {
    const doc = docStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown document" });
      return;
    }
    docStore.touchViewer(doc.id!);
    res.json({ supersededBy: doc.supersededBy, version: doc.version, lastEditedBy: doc.lastEditedBy, lastEditedClientId: doc.lastEditedClientId, updatedAt: doc.updatedAt });
  });

  app.get("/api/docs/:id/events", (req, res) => {
    const id = String(req.params.id);
    const doc = docStore.get(id);
    if (!doc) {
      res.status(404).json({ error: "Unknown document" });
      return;
    }
    openVersionSse(
      req,
      res,
      {
        docId: id,
        supersededBy: doc.supersededBy,
        version: doc.version,
        source: doc.lastEditedBy,
        clientId: doc.lastEditedClientId,
        updatedAt: doc.updatedAt,
      },
      (fn) => docStore.subscribe(id, fn),
    );
  });

  // The original PDF, for the editor to render pages from.
  app.get("/api/docs/:id/file", (req, res) => {
    const bytes = docStore.getSource(String(req.params.id));
    if (!bytes) {
      res.status(404).type("text/plain").send("No PDF for this document\n");
      return;
    }
    res.type("application/pdf").send(Buffer.from(bytes));
  });

  app.put("/api/docs/:id", standardJson, (req, res) => {
    try {
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
        res.status(400).json({ error: "Expected JSON object body" });
        return;
      }
      const { baseVersion, expectedVersion, expectedRevision, clientId, doc, ...flat } = req.body;
      res.json(docStore.save({ ...(doc ?? flat), id: String(req.params.id) }, "user", versionOptions(req)));
    } catch (error) {
      if (error instanceof UnknownDocumentError) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      fail(res, error);
    }
  });

  // The editor's document-level actions. Each starts from the doc as the
  // client has it on screen (`doc` in the body) so unsaved edits count.
  const bodyDoc = (req: Request): PdfDoc | undefined => {
    const id = String(req.params.id);
    if (!docStore.get(id)) return undefined;
    const doc = req.body?.doc as PdfDoc | undefined;
    if (doc === undefined) return undefined;
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || !doc.pages?.length) throw new Error("Invalid document.");
    return docStore.save({ ...doc, id }, "ui-action", versionOptions(req));
  };
  const downloadLink = (req: Request, doc: PdfDoc) => `${publicBaseUrl(req)}/download/${docStore.snapshot(doc)}`;

  app.post("/api/docs/:id/split", standardJson, async (req, res) => {
    try {
      const doc = bodyDoc(req) ?? docStore.get(String(req.params.id));
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const count = doc.pages.length;
      const groups = Array.isArray(req.body?.ranges)
        ? parseRanges(req.body.ranges.map(String), count)
        : splitAfter(Number(req.body?.afterPage), count);
      const parts = [];
      for (const [index, group] of groups.entries()) {
        const part = await docStore.createFromPages(doc, group, `${doc.title} - Part ${index + 1}`);
        parts.push({ id: part.id, title: part.title, pages: describeIndices(group), pageCount: part.pages.length, downloadUrl: downloadLink(req, part) });
      }
      res.json({ parts, savedVersion: doc.version });
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/docs/:id/merge", heavyLimiter, largeJson, async (req, res) => {
    try {
      const doc = bodyDoc(req) ?? docStore.get(String(req.params.id));
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const base64 = typeof req.body?.pdfBase64 === "string" ? req.body.pdfBase64 : "";
      if (!base64) throw new Error("Missing pdfBase64");
      const cleaned = base64.replace(/\s+/g, "");
      if (base64DecodedLength(cleaned) > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
      const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
      if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
      if (!Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-")) throw new Error("That file is not a PDF");
      if (!req.body?.doc && !Number.isInteger(versionOptions(req).expectedVersion)) throw new MissingVersionError(doc.version);
      res.json(
        await docStore.appendPdf(doc.id!, bytes, {
          expectedVersion: req.body?.doc ? doc.version : versionOptions(req).expectedVersion,
          clientId: requestClientId(req),
        }),
      );
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/docs/:id/compress", heavyLimiter, standardJson, async (req, res) => {
    try {
      const doc = bodyDoc(req) ?? docStore.get(String(req.params.id));
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const level = (["light", "medium", "strong"].includes(req.body?.level) ? req.body.level : "medium") as CompressLevel;
      const source = docStore.getSource(doc.id);
      const inputBytes = (await isUnmodifiedFromSource(doc, source)) ? source! : await docToPdf(doc, source);
      const result = await compressPdf(inputBytes, level);
      const savedEnough = result.after < result.before * 0.99;
      const compressed = savedEnough
        ? await docStore.createFromPdf(result.bytes, `${fileSlug(doc.title)}-compressed.pdf`, "user", `${doc.title} (compressed)`)
        : doc;
      res.json({
        savedVersion: doc.version,
        doc: compressed,
        before: result.before,
        after: result.after,
        images: result.images,
        imagesSkipped: !!result.imagesSkipped,
        summary: savedEnough
          ? `${formatBytes(result.before)} → ${formatBytes(result.after)} (${Math.round(((result.before - result.after) / result.before) * 100)}% smaller)`
          : `Already compact (${formatBytes(result.before)}), nothing to gain`,
        downloadUrl: downloadLink(req, compressed),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/docs/:id/scanned", async (req, res) => {
    try {
      const id = String(req.params.id);
      const doc = docStore.get(id);
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const avail = await isOcrAvailable();
      const source = docStore.getSource(id);
      const scanResult = source
        ? await detectScannedPages(source)
        : {
            totalPages: doc.pages.length,
            scannedPages: [] as number[],
            digitalPages: Array.from({ length: doc.pages.length }, (_, i) => i + 1),
          };
      res.json({
        available: avail.available,
        tesseractVersion: avail.tesseractVersion,
        languages: avail.languages,
        ...scanResult,
      });
    } catch (error) {
      fail(res, error, 500);
    }
  });

  app.post("/api/docs/:id/ocr", heavyLimiter, standardJson, async (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = docStore.get(id);
      if (!existing) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const avail = await isOcrAvailable();
      if (!avail.available) {
        res.status(503).json({ error: "OCR is unavailable on this server (missing pdftoppm, or neither the PP-OCR models nor tesseract)" });
        return;
      }
      const doc = bodyDoc(req) ?? existing;
      const source = docStore.getSource(doc.id);
      const bytes = source ?? (await docToPdf(doc, null));
      const ocrRes = await ocrPdf(bytes, {
        pages: req.body?.pages,
        lang: typeof req.body?.lang === "string" ? req.body.lang : undefined,
        dpi: req.body?.dpi !== undefined ? Number(req.body.dpi) : undefined,
        force: req.body?.force !== undefined ? Boolean(req.body.force) : undefined,
        autoRotate: req.body?.autoRotate !== undefined ? Boolean(req.body.autoRotate) : undefined,
      });
      const ocrDoc = await docStore.createFromPdf(
        ocrRes.bytes,
        doc.fileName ?? "document.pdf",
        "user",
        `${doc.title} (OCR)`,
      );
      res.json({
        doc: ocrDoc,
        pagesProcessed: ocrRes.pagesProcessed,
        pagesSkipped: ocrRes.pagesSkipped,
        totalWords: ocrRes.totalWords,
        averageConfidence: ocrRes.averageConfidence,
        language: ocrRes.language,
        engine: ocrRes.engine,
        ...(ocrRes.pagesNotProcessed ? { pagesNotProcessed: ocrRes.pagesNotProcessed } : {}),
        warnings: ocrRes.warnings,
        downloadUrl: downloadLink(req, ocrDoc),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/docs/:id/forms", async (req, res) => {
    try {
      const id = String(req.params.id);
      const doc = docStore.get(id);
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const source = docStore.getSource(id);
      const fields = source ? await inspectPdfForms(source) : [];
      res.json({
        fields,
        formValues: doc.formValues ?? {},
        flattenForms: !!doc.flattenForms,
      });
    } catch (error) {
      fail(res, error, 500);
    }
  });

  app.post("/api/docs/:id/extract", standardJson, async (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = docStore.get(id);
      if (!existing) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const doc = bodyDoc(req) ?? existing;

      let indices: number[];
      if (Array.isArray(req.body?.pages)) {
        if (req.body.pages.length === 0) throw new Error("pages must not be empty");
        indices = req.body.pages.map((p: unknown) => {
          if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > doc.pages.length) {
            throw new Error(`Invalid page number ${String(p)} (expected 1-${doc.pages.length})`);
          }
          return p - 1;
        });
      } else if (Array.isArray(req.body?.ranges) && req.body.ranges.length > 0) {
        indices = parseRanges(req.body.ranges.map(String), doc.pages.length).flat();
      } else {
        throw new Error("Expected pages (1-based integer array) or ranges");
      }

      const title =
        typeof req.body?.title === "string" && req.body.title.trim()
          ? req.body.title.trim()
          : `${doc.title} (extracted)`;
      const extracted = await docStore.createFromPages(doc, indices, title, "user");
      res.json({
        savedVersion: doc.version,
        doc: extracted,
        downloadUrl: downloadLink(req, extracted),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  // Download of an exact snapshot: the editor posts the doc it has on screen,
  // gets a short-lived id back, and opens /download/:id in a new tab. Needed
  // because the MCP host sandbox blocks <a download> inside the iframe.
  app.post("/api/snapshots", heavyLimiter, largeJson, (req, res) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      const isWrapped = Boolean(body && typeof body === "object" && "doc" in body && body.doc && typeof body.doc === "object");
      const doc = (isWrapped ? body!.doc : body) as PdfDoc | undefined;
      validatePdfDoc(doc);

      let redactedPagePngs: Map<number, Uint8Array> | undefined;
      let redactedTotalBytes = 0;
      const rawRedacted = body?.redactedPagePngs;
      if (rawRedacted !== undefined && rawRedacted !== null) {
        if (typeof rawRedacted !== "object" || Array.isArray(rawRedacted)) {
          throw new Error("redactedPagePngs must be an object mapping 0-based page indices to base64 strings");
        }
        const entries = Object.entries(rawRedacted as Record<string, unknown>);
        if (entries.length > doc.pages.length) {
          throw new Error("redactedPagePngs has more entries than document pages");
        }
        redactedPagePngs = new Map<number, Uint8Array>();
        for (const [key, value] of entries) {
          if (!/^(0|[1-9]\d*)$/.test(key)) {
            throw new Error(`Invalid redactedPagePngs page index "${key}"`);
          }
          const pageIndex = Number(key);
          if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.pages.length) {
            throw new Error(`Invalid redactedPagePngs page index "${key}"`);
          }
          if (typeof value !== "string") {
            throw new Error(`redactedPagePngs[${key}] must be a base64 string`);
          }
          const cleaned = value.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
          if (!cleaned) {
            throw new Error(`redactedPagePngs[${key}] must not be empty`);
          }
          const decodedLength = base64DecodedLength(cleaned);
          if (decodedLength <= 0 || decodedLength > MAX_REDACTED_PNG_BYTES) {
            throw new Error(`redactedPagePngs[${key}] exceeds maximum size of 15 MB`);
          }
          const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
          if (bytes.length === 0 || bytes.length > MAX_REDACTED_PNG_BYTES) {
            throw new Error(`redactedPagePngs[${key}] exceeds maximum size of 15 MB`);
          }
          if (!hasPngMagic(bytes)) {
            throw new Error(`redactedPagePngs[${key}] is not a valid PNG`);
          }
          redactedPagePngs.set(pageIndex, bytes);
          redactedTotalBytes += bytes.byteLength;
        }
      }

      const flatten = Boolean(body?.flatten);
      const id = docStore.snapshot(doc);
      if (redactedPagePngs || flatten) {
        setSnapshotOptionsBounded(
          id,
          {
            ...(redactedPagePngs ? { redactedPagePngs } : {}),
            ...(flatten ? { flatten: true } : {}),
          },
          redactedTotalBytes + 64,
        );
      }
      res.json({ id, url: `${publicBaseUrl(req)}/download/${id}` });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/download/:id", async (req, res) => {
    const snapshotId = String(req.params.id);
    const snapshot = docStore.readSnapshot(snapshotId);
    if (!snapshot) {
      res.status(404).type("text/plain").send("This download link has expired. Press Download in the editor again.\n");
      return;
    }
    pruneSnapshotOptions();
    const cachedOptions = snapshotOptions.get(snapshotId)?.options;
    try {
      const bytes = "pdfBytes" in snapshot ? snapshot.pdfBytes : await docToPdf(snapshot.doc, snapshot.source, cachedOptions);
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(snapshot.doc.title)}.pdf"`);
      res.type("application/pdf").send(Buffer.from(bytes));
    } catch (error) {
      console.error("Export failed:", error);
      res.status(500).type("text/plain").send("Could not build the PDF. Please try again.\n");
    }
  });

  app.get("/", sendEditor);
  app.get("/editor", sendEditor);
  app.use("/assets", cors(), express.static(path.join(rootDir, "dist", "assets"), { maxAge: "1y", immutable: true }));
  app.use(express.static(path.join(rootDir, "dist")));

  app.all("/mcp", mcpLimiter, requireMcpAuth, standardJson, async (req, res) => {
    const server = createServer(publicBaseUrl(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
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
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const e = err as { status?: number; statusCode?: number; type?: string };
    const status = typeof e?.status === "number" ? e.status : typeof e?.statusCode === "number" ? e.statusCode : 500;
    if (e?.type === "entity.too.large" || status === 413) {
      res.status(413).json({ error: "Request payload too large" });
      return;
    }
    if (err instanceof SyntaxError && (status === 400 || e?.type === "entity.parse.failed")) {
      res.status(400).json({ error: "Invalid JSON request body" });
      return;
    }
    console.error("Unhandled request error:", err);
    res.status(status >= 400 && status < 500 ? status : 500).json({
      error: status >= 400 && status < 500 ? "Bad request" : "Internal server error",
    });
  });

  return app;
}

export async function gracefulShutdown(server: Server, timeoutMs = 5_000): Promise<void> {
  closeAllSseStreams();
  const poolClose = shutdownSnapshotPool().catch(() => undefined);
  const httpClose = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, timeoutMs);
    timer.unref?.();
    server.closeIdleConnections?.();
    server.close(() => {
      clearTimeout(timer);
      finish();
    });
  });
  await Promise.all([poolClose, httpClose]);
}

async function start() {
  if (process.env.REQUIRE_MCP_AUTH === "true" && !process.env.MCP_AUTH_TOKEN) {
    throw new Error("REQUIRE_MCP_AUTH=true requires MCP_AUTH_TOKEN to be configured");
  }
  if (!process.env.MCP_AUTH_TOKEN) {
    console.warn("Warning: MCP_AUTH_TOKEN is not set; /mcp endpoint is unauthenticated");
  }
  const app = createApp({ requireEditorHtml: true });
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`PDF editor on http://0.0.0.0:${port}`);
    console.log(`Editor: http://localhost:${port}/editor`);
    console.log(`MCP:    http://localhost:${port}/mcp`);
  });
  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down cleanly…`);
    void gracefulShutdown(server).finally(() => process.exit(0));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}
if (isEntrypoint()) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
