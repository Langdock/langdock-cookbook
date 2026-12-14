/**
 * Langdock Chat V2 offloads tool results above ~50 KB to disk and hands the
 * model a truncated `{ excerpt, spilled: true }` envelope. Every model-facing
 * result therefore keeps its text blocks + structuredContent under one budget.
 * Image blocks are separate MCP content and are not counted here.
 */
export const RESULT_BUDGET_BYTES = 48_000;

type Block = { type: string; text?: string };
export type BudgetedResult = { content: Block[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const size = (value: unknown) => value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value), "utf8");

export function resultBytes(result: BudgetedResult, exempt: string[] = []): number {
  const text = result.content.reduce((n, block) => n + (block.type === "text" ? size(block.text) : 0), 0);
  if (!result.structuredContent) return text;
  const counted = Object.fromEntries(Object.entries(result.structuredContent).filter(([k]) => !exempt.includes(k)));
  return text + size(counted);
}

function largestArray(record: Record<string, unknown>, exempt: string[]): [string, unknown[]] | undefined {
  let best: [string, unknown[]] | undefined;
  for (const [key, value] of Object.entries(record)) {
    if (exempt.includes(key) || !Array.isArray(value) || value.length === 0) continue;
    if (!best || size(value) > size(best[1])) best = [key, value];
  }
  return best;
}

/**
 * Shrink a result in place until it fits: halve the largest structured lists
 * first (marking `truncated`), then shorten long strings, then the text blocks.
 * `exempt` keys (e.g. an explicit editor-recovery `deck`) are left intact.
 */
export function fitResult<T extends BudgetedResult>(result: T, budget = RESULT_BUDGET_BYTES, exempt: string[] = []): T {
  if (resultBytes(result, exempt) <= budget) return result;
  const sc = result.structuredContent;
  if (sc) {
    for (let guard = 0; guard < 64 && resultBytes(result, exempt) > budget; guard++) {
      const largest = largestArray(sc, exempt);
      if (!largest || size(largest[1]) < 512) break;
      sc[largest[0]] = largest[1].slice(0, Math.floor(largest[1].length / 2));
      sc.truncated = true;
    }
    for (const [key, value] of Object.entries(sc)) {
      if (resultBytes(result, exempt) <= budget) break;
      if (!exempt.includes(key) && typeof value === "string" && value.length > 2000) {
        sc[key] = value.slice(0, 2000);
        sc.truncated = true;
      }
    }
  }
  for (const block of result.content) {
    const over = resultBytes(result, exempt) - budget;
    if (over <= 0) break;
    if (block.type !== "text" || !block.text) continue;
    const keep = Math.max(200, block.text.length - over - 200);
    if (keep < block.text.length) block.text = `${block.text.slice(0, keep)}… (shortened to fit the chat; narrow the request for more)`;
  }
  if (sc && resultBytes(result, exempt) > budget) {
    // Last resort: keep only scalar fields so hosts never spill the envelope.
    for (const [key, value] of Object.entries(sc)) if (!exempt.includes(key) && typeof value === "object" && value !== null) delete sc[key];
    sc.truncated = true;
  }
  return result;
}
