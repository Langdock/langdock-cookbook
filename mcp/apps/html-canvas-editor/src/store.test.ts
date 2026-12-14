import { execFileSync } from "node:child_process";
import { test } from "node:test";

for (const [configuredTtl, lifetime] of [["25", 25], ["-1", 604800000]] as const) {
  test(`deck expiration uses ${configuredTtl === "25" ? "the configured lifetime" : "the default for an invalid lifetime"}`, () => {
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { deckStore } from "./src/store.ts";
      let now = Date.now();
      Date.now = () => now;
      const deck = deckStore.createBlank("Test page", "free");
      now += ${lifetime} - 1;
      assert.ok(deckStore.get(deck.id));
      now += 2;
      assert.equal(deckStore.get(deck.id), undefined);
    `], { env: { ...process.env, DATA_DIR: "memory", DECK_TTL_MS: configuredTtl } });
  });
}
