import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import { assetStore } from "./asset/store.ts";
import { describeAsset } from "./asset/describe.ts";
import { GUIDE_TOPICS, GUIDE_URIS, GUIDES, PROMPTS, guideText } from "./model-guides.ts";
import { componentSummary, toolMeta } from "./model-protocol.ts";
import { describeRetention, resolveRetentionConfig } from "./retention.ts";
import { docStore } from "./store.ts";

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const OUTLINE_BUDGET = 40_000;

/** Compact, versioned outline of either a Design asset or a Touch-up document (always < 48 KB). */
export function docOutline(docId: string): Record<string, unknown> | undefined {
  const asset = assetStore.get(docId);
  const doc = asset ? undefined : docStore.get(docId);
  if (!asset && !doc) return undefined;
  for (const cap of [400, 150, 60, 24, 10, 4, 0]) {
    let outline: Record<string, unknown>;
    if (asset) {
      const { structured } = describeAsset(asset, { mode: "outline", includeDiagnostics: false });
      outline = {
        docId: asset.id,
        mode: "design",
        title: asset.title,
        version: asset.version,
        lastEditedBy: asset.lastEditedBy,
        unit: "mm",
        origin: "top-left",
        pageCount: asset.pages.length,
        pages: structured.pages.map((p) => ({
          page: p.page,
          widthMm: p.width,
          heightMm: p.height,
          blockCount: p.blocks.length,
          blocks: p.blocks.slice(0, cap).map((b) => ({ name: b.name, type: b.type, x: b.x, y: b.y, w: b.width, h: b.height, ...("text" in b && b.text ? { text: String(b.text).slice(0, 80) } : {}) })),
          ...(p.blocks.length > cap ? { omittedBlocks: p.blocks.length - cap } : {}),
        })),
        next: "get_asset for full detail; apply_asset_edits with baseVersion = version.",
      };
    } else {
      const d = doc!;
      outline = {
        docId: d.id,
        mode: "touchup",
        title: d.title,
        version: d.version,
        lastEditedBy: d.lastEditedBy,
        unit: "pt",
        origin: "top-left",
        pageCount: d.pages.length,
        settings: {
          watermark: !!d.watermark,
          metadata: !!d.metadata,
          headerFooter: !!d.headerFooter,
          flattenForms: !!d.flattenForms,
          formValueCount: Object.keys(d.formValues ?? {}).length,
        },
        pages: d.pages.map((p, i) => ({
          page: i + 1,
          widthPt: Math.round(p.width * 10) / 10,
          heightPt: Math.round(p.height * 10) / 10,
          hasSourcePage: p.sourceIndex >= 0,
          componentCount: p.components.length,
          components: p.components.slice(0, cap).map((c) => {
            const { text, replaces, redact, link, ...rest } = componentSummary(c);
            return { ...rest, ...(text ? { text: text.slice(0, 80) } : {}), ...(replaces ? { replaces: replaces.slice(0, 40) } : {}), ...(redact ? { redact } : {}), ...(link ? { link: true } : {}) };
          }),
          ...(p.components.length > cap ? { omittedComponents: p.components.length - cap } : {}),
        })),
        next: "read_pdf for source text lines; apply_pdf_edits with baseVersion = version.",
      };
    }
    if (size(outline) <= OUTLINE_BUDGET || cap === 0) return { ...outline, truncated: cap < 400 };
  }
  return undefined;
}

const prompt = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
const docId = z.string().min(1).describe("docId of the open document");

/** Guides as MCP resources, the live outline template, the get_pdf_guide fallback tool and prompts. */
export function registerModelGuidance(server: McpServer) {
  for (const topic of Object.keys(GUIDES) as (keyof typeof GUIDES)[]) {
    const uri = GUIDE_URIS[topic];
    server.registerResource(
      `pdf-guide-${topic}`,
      uri,
      { title: `PDF editor guide: ${topic.replace("-", " ")}`, mimeType: "text/markdown", annotations: { audience: ["assistant"], priority: 0.8 } },
      async () => ({ contents: [{ uri, mimeType: "text/markdown", text: GUIDES[topic] }] }),
    );
  }
  server.registerResource(
    "pdf-doc-outline",
    new ResourceTemplate("pdf://doc/{docId}/outline", { list: undefined }),
    {
      title: "Live document outline",
      mimeType: "application/json",
      description: "Mode, version, page sizes and per-page blocks (Design) or components (Touch-up) of an open document. Use get_asset or read_pdf for omitted detail.",
    },
    async (uri, { docId }) => {
      const outline = docOutline(String(docId));
      if (!outline) throw new Error(`Unknown document. Check the docId from open_asset_editor or open_pdf_editor (documents expire after ${describeRetention(resolveRetentionConfig().documentRetentionMs)}).`);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(outline) }] };
    },
  );

  server.registerPrompt(
    "edit_pdf_asset",
    { title: "Edit a generated PDF", description: "Surgical Design-mode edits with before/after pictures.", argsSchema: { doc_id: docId, instruction: z.string().optional().describe("What to change") } },
    (args) => prompt(PROMPTS.edit_pdf_asset(args)),
  );
  server.registerPrompt(
    "fill_and_sign_pdf",
    { title: "Fill and sign a PDF", description: "Fill form fields or flat forms and place a signature.", argsSchema: { doc_id: z.string().optional().describe("docId, or omit to use the attached PDF"), details: z.string().optional().describe("Values to enter") } },
    (args) => prompt(PROMPTS.fill_and_sign_pdf(args)),
  );
  server.registerPrompt(
    "prepare_pdf_for_sharing",
    { title: "Prepare a PDF for sharing", description: "Redact sensitive text, scrub metadata, watermark and verify.", argsSchema: { doc_id: docId, sensitive_terms: z.string().optional().describe("What counts as sensitive") } },
    (args) => prompt(PROMPTS.prepare_pdf_for_sharing(args)),
  );
  server.registerPrompt(
    "ocr_and_extract",
    { title: "OCR and extract text", description: "Detect scanned pages, run OCR, then extract or edit.", argsSchema: { doc_id: z.string().optional().describe("docId, or omit to use the attached PDF"), goal: z.string().optional().describe("What to do with the text") } },
    (args) => prompt(PROMPTS.ocr_and_extract(args)),
  );

  server.registerTool(
    "get_pdf_guide",
    {
      ...toolMeta("Get PDF editing guide", "read"),
      description: "Editing and file guides without MCP resources.",
      inputSchema: z.strictObject({ topic: z.enum(GUIDE_TOPICS).optional() }),
    },
    async ({ topic }) => ({ content: [{ type: "text", text: guideText(topic ?? "overview") }] }),
  );
}
