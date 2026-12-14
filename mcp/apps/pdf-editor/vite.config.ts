import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: "./",
  resolve: {
    // @pdfme/ui imports its PDF helpers from @pdfme/converter (PDFium WASM,
    // ~34 MB). The shim provides the two functions it uses.
    alias: { "@pdfme/converter": path.join(root, "src/pdfme-converter-shim.ts") },
  },
  build: {
    sourcemap: process.env.NODE_ENV === "development" ? "inline" : false,
    cssMinify: process.env.NODE_ENV !== "development",
    minify: process.env.NODE_ENV !== "development",
    cssCodeSplit: false,
    rollupOptions: {
      input: path.join(root, "mcp-app.html"),
    },
    outDir: "dist",
    emptyOutDir: true,
  },
});
