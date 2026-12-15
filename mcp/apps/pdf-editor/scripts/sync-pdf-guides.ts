import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SKILL_FILES } from "../src/model-guides.ts";

/**
 * Generates skills/pdf-editor/ from src/model-guides.ts (the single source of truth).
 *   tsx scripts/sync-pdf-guides.ts           write the files
 *   tsx scripts/sync-pdf-guides.ts --check   exit 1 if any file is missing or out of date
 */
const root = new URL("../skills/pdf-editor/", import.meta.url);
const check = process.argv.includes("--check");
const stale: string[] = [];
for (const [name, content] of Object.entries(SKILL_FILES)) {
  const url = new URL(name, root);
  const expected = content.endsWith("\n") ? content : content + "\n";
  const actual = existsSync(url) ? readFileSync(url, "utf8") : undefined;
  if (actual === expected) continue;
  stale.push(name);
  if (!check) {
    mkdirSync(dirname(url.pathname), { recursive: true });
    writeFileSync(url, expected);
  }
}
if (check && stale.length) {
  console.error(`skills/pdf-editor is out of sync (${stale.join(", ")}). Run: pnpm sync:guides`);
  process.exit(1);
}
console.log(check ? "skills/pdf-editor is in sync." : stale.length ? `Updated: ${stale.join(", ")}` : "Already in sync.");
