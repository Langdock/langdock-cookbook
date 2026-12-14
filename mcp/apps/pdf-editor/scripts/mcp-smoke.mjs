#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const baseUrl = (process.argv[2] ?? "http://localhost:8789").replace(/\/$/, "");
const mcpUrl = new URL(`${baseUrl}/mcp`);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(scriptDir, "..", "test", "fixtures", "sample-onepager.pdf");

const results = [];

async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail: message });
    console.error(`FAIL  ${name} — ${message}`);
    throw error;
  }
}

function getText(result) {
  return (result.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

async function main() {
  const fixtureBytes = await fs.readFile(fixturePath);
  const client = new Client({ name: "mcp-smoke", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(mcpUrl);

  let docId = "";
  let reopenedDocId = "";
  let resourceUri = "";
  let downloadUrl = "";
  let exportedBase64 = "";
  const editedHeadline = "SMOKE TEST HEADLINE — PDF Editor";

  try {
    await step("connect to MCP server", async () => {
      await client.connect(transport);
      return mcpUrl.href;
    });

    await step("tools/list includes design-mode and existing tools", async () => {
      const listed = await client.listTools();
      const names = new Set(listed.tools.map((tool) => tool.name));
      for (const required of [
        "open_asset_editor",
        "get_asset",
        "apply_asset_edits",
        "export_asset",
        "open_pdf_editor",
        "export_pdf",
        "split_pdf",
        "merge_pdfs",
        "compress_pdf",
      ]) {
        assert.ok(names.has(required), `Missing tool: ${required}`);
      }
      return `${listed.tools.length} tools`;
    });

    await step("open_asset_editor imports fixture into design mode", async () => {
      const res = await client.callTool({
        name: "open_asset_editor",
        arguments: {
          file: {
            fileName: "sample-onepager.pdf",
            mimeType: "application/pdf",
            base64: fixtureBytes.toString("base64"),
          },
        },
      });
      assert.ok(!res.isError, getText(res));
      const sc = res.structuredContent;
      assert.equal(sc?.mode, "design", `Expected design mode, got ${JSON.stringify(sc)}`);
      assert.equal(sc?.version, 1);
      assert.equal(typeof sc?.docId, "string");
      docId = sc.docId;
      return `docId=${docId}, version=${sc.version}`;
    });

    await step("get_asset returns blocks without leaking base64 image data", async () => {
      const res = await client.callTool({
        name: "get_asset",
        arguments: { docId },
      });
      assert.ok(!res.isError, getText(res));
      const text = getText(res);
      const serialized = JSON.stringify(res);
      assert.ok(text.includes("version: 1"), "Expected version 1");
      assert.ok(text.includes("p1-t1"), "Expected p1-t1 block");
      assert.ok(text.includes("p1-img1"), "Expected p1-img1 block");
      assert.ok(!/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{20,}/i.test(serialized), "Leaked base64 image data");
      return "17+ text & image blocks described cleanly";
    });

    await step("apply_asset_edits updates p1-t1 and bumps version to 2", async () => {
      const res = await client.callTool({
        name: "apply_asset_edits",
        arguments: {
          docId,
          baseVersion: 1,
          ops: [{ op: "set_text", block: "p1-t1", text: editedHeadline }],
        },
      });
      assert.ok(!res.isError, getText(res));
      assert.equal(res.structuredContent?.version, 2);
      assert.equal(res.structuredContent?.results?.[0]?.ok, true);
      return "version 1 -> 2";
    });

    await step("apply_asset_edits rejects stale baseVersion with conflict", async () => {
      const res = await client.callTool({
        name: "apply_asset_edits",
        arguments: {
          docId,
          baseVersion: 1,
          ops: [{ op: "set_text", block: "p1-t1", text: "Stale write" }],
        },
      });
      assert.equal(res.isError, true, "Expected isError on stale baseVersion");
      const text = getText(res);
      assert.ok(text.includes("version 2"), `Unexpected conflict message: ${text}`);
      return text;
    });

    await step("export_asset returns resource_link and downloadUrl", async () => {
      const res = await client.callTool({
        name: "export_asset",
        arguments: { docId },
      });
      assert.ok(!res.isError, getText(res));
      const link = (res.content ?? []).find((item) => item.type === "resource_link");
      assert.ok(link, "Missing resource_link");
      assert.equal(link.uri, `file:///asset/${docId}.pdf`);
      resourceUri = link.uri;
      downloadUrl = res.structuredContent?.downloadUrl ?? "";
      assert.ok(downloadUrl.endsWith(`/api/assets/${docId}/export.pdf`), `Unexpected downloadUrl: ${downloadUrl}`);
      return resourceUri;
    });

    await step("resources/read returns valid exported PDF", async () => {
      const read = await client.readResource({ uri: resourceUri });
      const blob = read.contents?.[0]?.blob;
      assert.equal(typeof blob, "string", "Expected base64 PDF blob");
      const pdfBytes = Buffer.from(blob, "base64");
      assert.ok(pdfBytes.subarray(0, 16).toString("latin1").startsWith("%PDF-"), "Blob is not a PDF");
      exportedBase64 = blob;
      return `${pdfBytes.length} bytes`;
    });

    await step("HTTP downloadUrl serves exported PDF", async () => {
      const resp = await fetch(downloadUrl);
      assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      assert.ok(buf.subarray(0, 16).toString("latin1").startsWith("%PDF-"), "HTTP export is not a PDF");
      return `${buf.length} bytes`;
    });

    await step("open_asset_editor reopens exported PDF via embedded source", async () => {
      const res = await client.callTool({
        name: "open_asset_editor",
        arguments: {
          file: {
            fileName: "sample-reopened.pdf",
            mimeType: "application/pdf",
            base64: exportedBase64,
          },
        },
      });
      assert.ok(!res.isError, getText(res));
      const text = getText(res);
      assert.equal(res.structuredContent?.mode, "design");
      assert.equal(res.structuredContent?.version, 2);
      assert.ok(text.includes("restored the editable source saved in this PDF"), `Missing restore notice: ${text}`);
      reopenedDocId = res.structuredContent.docId;
      assert.notEqual(reopenedDocId, docId);
      return `reopened docId=${reopenedDocId}, version=2`;
    });

    await step("get_asset on reopened PDF preserves edited headline", async () => {
      const res = await client.callTool({
        name: "get_asset",
        arguments: { docId: reopenedDocId },
      });
      assert.ok(!res.isError, getText(res));
      const text = getText(res);
      assert.ok(text.includes(editedHeadline), "Edited headline missing after round-trip reopen");
      assert.ok(text.includes("version: 2"), "Expected version 2 after reopen");
      return "edited text preserved";
    });
  } finally {
    await client.close().catch(() => {});
  }
}

main()
  .then(() => {
    const passed = results.filter((r) => r.ok).length;
    console.log(`\nSmoke summary: ${passed}/${results.length} passed`);
  })
  .catch(() => {
    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    console.error(`\nSmoke summary: ${passed} passed, ${failed} failed`);
    process.exit(1);
  });
