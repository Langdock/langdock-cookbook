import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import { GUIDES } from "./model-guides.ts";
import { pageOutline } from "./canvas-outline.ts";
import { collectDeckCustomFonts } from "./fonts.ts";
import { deckStore } from "./store.ts";

export function toolHints(title: string, mode: "read" | "export" | "write", openWorldHint = false) {
  return { title, annotations: { title, readOnlyHint: mode !== "write", destructiveHint: mode === "write",
    idempotentHint: mode === "read", openWorldHint } };
}

const prompt = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
const topic = z.string().min(1).describe("Subject and key points");
const deck_id = z.string().min(1).describe("ID of the open canvas");

export function registerModelProtocol(server: McpServer) {
  for (const [topic, text] of Object.entries(GUIDES)) {
    const uri = `canvas://guide/${topic}`;
    server.registerResource(`canvas-${topic}`, uri, { mimeType: "text/markdown",
      annotations: { audience: ["assistant"], priority: topic === "interactive-widgets" ? 0.7 : 0.8 } },
    async () => ({ contents: [{ uri, mimeType: "text/markdown", text }] }));
  }
  server.registerResource("canvas-outline", new ResourceTemplate("canvas://deck/{deckId}/outline", { list: undefined }),
    { mimeType: "application/json", description: "Current revision, dimensions, sections, landmarks, design tokens, free slots, actions and undoable revisions. Use read_canvas for omitted items." },
    async (uri, { deckId }) => {
      const deck = deckStore.get(String(deckId));
      if (!deck) throw new Error("Unknown canvas. Check the deckId from the open editor.");
      const count = deck.slides.length;
      const pages = [];
      let remaining = 28_000;
      for (let i = 0; i < count; i++) {
        const page = pageOutline(deck, i, [], Math.max(3, Math.min(36, Math.floor(100 / count))));
        remaining -= Buffer.byteLength(JSON.stringify(page));
        if (remaining < 0) break;
        pages.push(page);
      }
      const outline = { deckId: deck.id, revision: deck.revision ?? 1, mode: deck.mode ?? "free", slideCount: count, layoutState: deck.layoutState ?? "ready",
        undoableRevisions: deckStore.getRevisionHistory(deck.id).map(h => h.revision).filter(r => r < (deck.revision ?? 1)).slice(-10),
        pages, truncated: pages.length < count || pages.some(p => p.landmarks.length < p.visibleCount),
        customFonts: collectDeckCustomFonts(deck).slice(0, 20).map(font => font.baseFamily.slice(0, 80)) };
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(outline) }] };
    });

  server.registerPrompt("create_html_page", { description: "Create an editable report or page.",
    argsSchema: { topic, audience: z.string().optional(), style: z.string().optional() } },
  ({ topic, audience, style }) => prompt(`Create a page about ${topic} for ${audience || "a general audience"}. Style: ${style || "clear and readable"}. Use open_slide_canvas once in free mode with semantic, script-free HTML and a clear reading order.`));
  server.registerPrompt("create_slide_deck", { description: "Compose a 16:9 presentation.",
    argsSchema: { topic, slide_count: z.string().regex(/^[1-9]\d*$/).optional() } },
  ({ topic, slide_count }) => prompt(`Create ${slide_count || "a concise set of"} 16:9 slides on ${topic}. Give each slide one takeaway. Use open_slide_canvas in slide mode with a separate section class="slide" per slide.`));
  server.registerPrompt("add_interactive_widget", { description: "Add a script-free widget to an open canvas.",
    argsSchema: { deck_id, widget_type: z.string().min(1), placement: z.string().optional() } },
  ({ deck_id, widget_type, placement }) => prompt(`Add a ${widget_type} to canvas ${deck_id} ${placement || "near related content"}. Use script-free markup and patch_canvas (deckId "${deck_id}", live expectedRevision) with insert_html_block and place, or insert_section for a full-width band. See canvas://guide/interactive-widgets if needed. Check overlaps and warnings, then snapshot_canvas to confirm.`));
  server.registerPrompt("polish_canvas_layout", { description: "Improve alignment and spacing while preserving content.",
    argsSchema: { deck_id, focus: z.string().optional() } },
  ({ deck_id, focus }) => prompt(`Polish canvas ${deck_id}, focusing on ${focus || "spacing and alignment"}. Preserve copy and actions. 1) Call snapshot_canvas with deckId "${deck_id}" to look at the page and its overflows, lowContrast and outOfBounds diagnostics. 2) Batch targeted moves, alignment or distribution in one patch_canvas call with deckId and the live expectedRevision; for a larger refactor send dryRun: true with preview: true first. 3) Resolve every overlap and warning, then snapshot_canvas again to confirm. Use undo_canvas if a change made things worse.`));

  server.registerTool("get_canvas_guide", {
    ...toolHints("Get canvas guidance", "read"),
    description: "Optional, not needed before ordinary edits. Only on hosts without MCP resources, use for complex HTML, interactive widgets or troubleshooting layout patterns.",
    inputSchema: { topic: z.enum(["editing", "html-authoring", "interactive-widgets"]) },
  }, async ({ topic }) => ({ content: [{ type: "text", text: GUIDES[topic] }] }));
}
