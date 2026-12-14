import { defineConfig } from "vite";

export default defineConfig({
  plugins: [{
    name: "headless-layout-settle",
    enforce: "pre",
    transform(source, id) {
      if (!id.endsWith("/src/flatten.ts")) return;
      // The editor allows 80ms after each layout frame for its surrounding UI.
      // The isolated page has no UI. Keep both frames and all asset readiness checks.
      return source.replace("requestAnimationFrame(() => setTimeout(resolve, 80))", "requestAnimationFrame(() => resolve())");
    },
  }],
  build: {
    emptyOutDir: false, // share dist with mcp-app.html
    lib: {
      entry: "src/block-compiler-entry.ts",
      name: "BlockCompiler",
      formats: ["iife"],
      fileName: () => "block-compiler.iife.js",
    },
  },
});
