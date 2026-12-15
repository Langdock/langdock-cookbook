/**
 * Pure, browser- and Node-safe field-level 3-way merge, Undo-preserving history
 * rebasing, conflict retry orchestration, and plain-language sync copy for both
 * Design mode (`AssetDoc`) and Touch-Up mode (`PdfDoc`).
 */

import type { AssetDoc, AssetPage, Block } from "./asset/types.ts";
import type { Component, Page, PdfDoc } from "./types.ts";

export interface MergeOptions {
  /**
   * When both local and remote changed the exact same field to different values:
   * - `true` (default for live conflict merges): preserve the user's in-progress edit.
   * - `false` (used when rebasing historical Undo entries): let the newer remote/AI
   *   edit win so Ctrl+Z never silently reverts an assistant edit.
   */
  preferLocalOnConflict?: boolean;
}

export interface AssetMergeResult {
  pages: AssetPage[];
  hadLocalChanges: boolean;
  hadRemoteChanges: boolean;
  conflicts: string[];
  pageStructureChanged: boolean;
}

export interface AssetDocMergeResult {
  doc: AssetDoc;
  hadLocalChanges: boolean;
  hadRemoteChanges: boolean;
  conflicts: string[];
  pageStructureChanged: boolean;
}

export interface PdfDocMergeResult {
  doc: PdfDoc;
  hadLocalChanges: boolean;
  hadRemoteChanges: boolean;
  conflicts: string[];
  pageStructureChanged: boolean;
}

/** Friendly, non-technical status copy shared across Design and Touch-Up editors. */
export const SYNC_COPY = {
  saved: "Saved",
  saving: "Saving…",
  unsaved: "Unsaved changes",
  updatedFromAssistant: "Updated from assistant",
  combinedChanges: "Combined your edits with the assistant's",
  syncingLatest: "Syncing latest changes…",
  retryingSave: "Couldn't save right now — retrying",
  reconnected: "Reconnected",
  documentGone: "This document is no longer available — reopen it from the chat.",
  saveTryAgain: "Still saving your edits — try again in a moment",
  couldNotSave: "Couldn't save your changes right now",
  couldNotOpen: "Couldn't open this document — try reopening it from the chat.",
  couldNotLoadPages: "Couldn't load the page preview",
  couldNotLoadFonts: "Couldn't load document fonts",
  couldNotUpdatePages: "Couldn't update pages right now",
} as const;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function mergeValueThreeWay(
  baseVal: unknown,
  localVal: unknown,
  remoteVal: unknown,
  path: string,
  preferLocal: boolean,
  conflicts: string[],
  maxDepth = 4,
): unknown {
  if (deepEqual(localVal, remoteVal)) return structuredClone(remoteVal);
  const localChanged = !deepEqual(localVal, baseVal);
  const remoteChanged = !deepEqual(remoteVal, baseVal);
  if (!localChanged && !remoteChanged) return structuredClone(baseVal);
  if (localChanged && !remoteChanged) return structuredClone(localVal);
  if (!localChanged && remoteChanged) return structuredClone(remoteVal);

  // Both changed to different values: recurse into plain objects for field-level merge.
  if (maxDepth > 0 && isPlainObject(localVal) && isPlainObject(remoteVal)) {
    const baseObj = isPlainObject(baseVal) ? baseVal : {};
    return mergePlainObjects(baseObj, localVal, remoteVal, path, preferLocal, conflicts, maxDepth - 1);
  }

  conflicts.push(path);
  return structuredClone(preferLocal ? localVal : remoteVal);
}

function mergePlainObjects(
  base: Record<string, unknown>,
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  prefix: string,
  preferLocal: boolean,
  conflicts: string[],
  maxDepth = 4,
): Record<string, unknown> {
  // Include optional groupId even when only one side added it, and omit
  // deleted keys on ungroup. Membership is independent of text and position.
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const path = prefix ? `${prefix}.${key}` : key;
    const merged = mergeValueThreeWay(base[key], local[key], remote[key], path, preferLocal, conflicts, maxDepth);
    if (merged !== undefined) out[key] = merged;
  }
  return out;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 3-way merge of an ordered list of keyed records (blocks by `name`, components by `id`,
 * or Touch-Up pages by `id`). Preserves additions, deletions, field-level updates, and
 * non-conflicting reorderings.
 */
function mergeKeyedListThreeWay<T extends Record<string, unknown>>(
  baseList: readonly T[],
  localList: readonly T[],
  remoteList: readonly T[],
  getKey: (item: T) => string,
  prefix: string,
  preferLocal: boolean,
  conflicts: string[],
  mergeExisting: (baseItem: T, localItem: T, remoteItem: T, key: string) => T,
): T[] {
  const baseMap = new Map<string, T>();
  const localMap = new Map<string, T>();
  const remoteMap = new Map<string, T>();
  for (const item of baseList) baseMap.set(getKey(item), item);
  for (const item of localList) localMap.set(getKey(item), item);
  for (const item of remoteList) remoteMap.set(getKey(item), item);

  const mergedByKey = new Map<string, T>();
  const allKeys = new Set<string>([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);

  for (const key of allKeys) {
    const b = baseMap.get(key);
    const l = localMap.get(key);
    const r = remoteMap.get(key);

    if (b && l && r) {
      mergedByKey.set(key, mergeExisting(b, l, r, key));
    } else if (b && l && !r) {
      // Deleted by remote
      if (!deepEqual(l, b)) {
        conflicts.push(`${prefix}.${key}`);
        if (preferLocal) mergedByKey.set(key, structuredClone(l));
      }
    } else if (b && !l && r) {
      // Deleted by local
      if (!deepEqual(r, b)) {
        conflicts.push(`${prefix}.${key}`);
        if (!preferLocal) mergedByKey.set(key, structuredClone(r));
      }
    } else if (!b && l && !r) {
      // Added by local
      mergedByKey.set(key, structuredClone(l));
    } else if (!b && !l && r) {
      // Added by remote
      mergedByKey.set(key, structuredClone(r));
    } else if (!b && l && r) {
      // Added by both with the same key
      if (deepEqual(l, r)) {
        mergedByKey.set(key, structuredClone(r));
      } else {
        mergedByKey.set(
          key,
          mergePlainObjects({}, l, r, `${prefix}.${key}`, preferLocal, conflicts, 3) as T,
        );
      }
    }
  }

  // Order surviving base keys first.
  const survivingBaseKeys = baseList.map(getKey).filter((k) => mergedByKey.has(k));
  const localSurvivingOrder = localList.map(getKey).filter((k) => baseMap.has(k) && mergedByKey.has(k));
  const remoteSurvivingOrder = remoteList.map(getKey).filter((k) => baseMap.has(k) && mergedByKey.has(k));

  const localReordered = !arraysEqual(survivingBaseKeys, localSurvivingOrder);
  const remoteReordered = !arraysEqual(survivingBaseKeys, remoteSurvivingOrder);

  let orderedKeys: string[];
  if (localReordered && !remoteReordered) {
    orderedKeys = [...localSurvivingOrder];
  } else if (!localReordered && remoteReordered) {
    orderedKeys = [...remoteSurvivingOrder];
  } else if (localReordered && remoteReordered) {
    orderedKeys = [...(preferLocal ? localSurvivingOrder : remoteSurvivingOrder)];
  } else {
    orderedKeys = [...survivingBaseKeys];
  }

  // Helper to splice newly added keys near the item that preceded them in their source list.
  const insertAdditions = (sourceList: readonly T[]) => {
    for (let i = 0; i < sourceList.length; i++) {
      const key = getKey(sourceList[i]!);
      if (!mergedByKey.has(key) || orderedKeys.includes(key)) continue;

      // Find nearest previous item in sourceList that is already placed in orderedKeys.
      let insertAt = -1;
      for (let prev = i - 1; prev >= 0; prev--) {
        const prevIdx = orderedKeys.indexOf(getKey(sourceList[prev]!));
        if (prevIdx >= 0) {
          insertAt = prevIdx + 1;
          break;
        }
      }
      if (insertAt < 0) {
        // Otherwise anchor before nearest following placed item.
        for (let next = i + 1; next < sourceList.length; next++) {
          const nextIdx = orderedKeys.indexOf(getKey(sourceList[next]!));
          if (nextIdx >= 0) {
            insertAt = nextIdx;
            break;
          }
        }
      }
      if (insertAt < 0) {
        orderedKeys.push(key);
      } else {
        orderedKeys.splice(insertAt, 0, key);
      }
    }
  };

  // Remote additions first, then local additions (so concurrent appends preserve both cleanly).
  insertAdditions(remoteList);
  insertAdditions(localList);

  // Append any edge-case keys that weren't placed yet.
  for (const key of mergedByKey.keys()) {
    if (!orderedKeys.includes(key)) orderedKeys.push(key);
  }

  return orderedKeys.map((k) => mergedByKey.get(k)!);
}

// ---------------------------------------------------------------------------
// Design mode (`AssetPage[]` / `AssetDoc`) 3-way merge
// ---------------------------------------------------------------------------

function mergeBlockThreeWay(
  baseBlock: Block,
  localBlock: Block,
  remoteBlock: Block,
  preferLocal: boolean,
  conflicts: string[],
): Block {
  const merged = mergePlainObjects(
    baseBlock as Record<string, unknown>,
    localBlock as Record<string, unknown>,
    remoteBlock as Record<string, unknown>,
    `block:${baseBlock.name}`,
    preferLocal,
    conflicts,
    4,
  );
  merged.name = baseBlock.name;
  return merged as Block;
}

function mergeSingleAssetPage(
  basePage: AssetPage,
  localPage: AssetPage,
  remotePage: AssetPage,
  pageTag: string,
  preferLocal: boolean,
  conflicts: string[],
): AssetPage {
  const width = mergeValueThreeWay(
    basePage.width,
    localPage.width,
    remotePage.width,
    `${pageTag}.width`,
    preferLocal,
    conflicts,
    0,
  ) as number;
  const height = mergeValueThreeWay(
    basePage.height,
    localPage.height,
    remotePage.height,
    `${pageTag}.height`,
    preferLocal,
    conflicts,
    0,
  ) as number;

  const blocks = mergeKeyedListThreeWay<Block>(
    basePage.blocks,
    localPage.blocks,
    remotePage.blocks,
    (b) => b.name,
    `${pageTag}.blocks`,
    preferLocal,
    conflicts,
    (b, l, r) => mergeBlockThreeWay(b, l, r, preferLocal, conflicts),
  );

  return { width, height, blocks };
}

interface MatchedPageEntry {
  key: string;
  baseIndex: number | null;
  page: AssetPage;
}

/**
 * Assign synthetic stable keys to `AssetPage[]` by matching pages against `base`
 * using shared block names (since block names are unique across an AssetDoc),
 * falling back to index for blank/unmatched pages.
 */
function matchAssetPages(
  base: readonly AssetPage[],
  target: readonly AssetPage[],
  newPrefix: string,
): MatchedPageEntry[] {
  const baseBlockSets = base.map((p) => new Set(p.blocks.map((b) => b.name)));
  const claimedBase = new Set<number>();
  const matchedBaseForTarget: Array<number | null> = new Array(target.length).fill(null);

  // Pass 1: score all (targetIdx, baseIdx) pairs with block-name overlap and assign greedily by highest overlap.
  const candidates: Array<{ targetIdx: number; baseIdx: number; overlap: number; sameIndex: boolean }> = [];
  for (let ti = 0; ti < target.length; ti++) {
    const tBlocks = target[ti]!.blocks;
    if (tBlocks.length === 0) continue;
    for (let bi = 0; bi < base.length; bi++) {
      let overlap = 0;
      const bSet = baseBlockSets[bi]!;
      for (const blk of tBlocks) {
        if (bSet.has(blk.name)) overlap++;
      }
      if (overlap > 0) {
        candidates.push({ targetIdx: ti, baseIdx: bi, overlap, sameIndex: ti === bi });
      }
    }
  }
  candidates.sort((a, b) => b.overlap - a.overlap || Number(b.sameIndex) - Number(a.sameIndex) || a.targetIdx - b.targetIdx);
  for (const c of candidates) {
    if (matchedBaseForTarget[c.targetIdx] !== null || claimedBase.has(c.baseIdx)) continue;
    matchedBaseForTarget[c.targetIdx] = c.baseIdx;
    claimedBase.add(c.baseIdx);
  }

  // Pass 2: for remaining unmatched target pages (e.g. blank pages or pages whose blocks were all replaced),
  // match by same index if unclaimed and dimensions match (and base page had no blocks claimed elsewhere).
  for (let ti = 0; ti < target.length; ti++) {
    if (matchedBaseForTarget[ti] !== null) continue;
    if (ti < base.length && !claimedBase.has(ti)) {
      const bPage = base[ti]!;
      const tPage = target[ti]!;
      const bWasBlank = bPage.blocks.length === 0;
      const tIsBlank = tPage.blocks.length === 0;
      const sameLength = target.length === base.length;
      if ((sameLength || (bWasBlank && tIsBlank)) && bPage.width === tPage.width && bPage.height === tPage.height) {
        matchedBaseForTarget[ti] = ti;
        claimedBase.add(ti);
      }
    }
  }

  let addedCounter = 0;
  return target.map((page, ti) => {
    const bi = matchedBaseForTarget[ti]!;
    if (bi !== null) {
      return { key: `base-${bi}`, baseIndex: bi, page };
    }
    return { key: `${newPrefix}-${addedCounter++}`, baseIndex: null, page };
  });
}

/**
 * Field-level 3-way merge for Design-mode pages (`AssetPage[]`).
 * Handles block field updates, block additions/deletions, page property updates,
 * and page additions/deletions/reordering.
 */
export function mergeAssetPagesThreeWay(
  base: readonly AssetPage[],
  local: readonly AssetPage[],
  remote: readonly AssetPage[],
  opts: MergeOptions = {},
): AssetMergeResult {
  const preferLocal = opts.preferLocalOnConflict ?? true;
  const hadLocalChanges = !deepEqual(base, local);
  const hadRemoteChanges = !deepEqual(base, remote);

  if (!hadLocalChanges && !hadRemoteChanges) {
    return {
      pages: structuredClone([...remote]),
      hadLocalChanges: false,
      hadRemoteChanges: false,
      conflicts: [],
      pageStructureChanged: false,
    };
  }
  if (!hadLocalChanges) {
    return {
      pages: structuredClone([...remote]),
      hadLocalChanges: false,
      hadRemoteChanges: true,
      conflicts: [],
      pageStructureChanged: base.length !== remote.length,
    };
  }
  if (!hadRemoteChanges) {
    return {
      pages: structuredClone([...local]),
      hadLocalChanges: true,
      hadRemoteChanges: false,
      conflicts: [],
      pageStructureChanged: base.length !== local.length,
    };
  }

  const conflicts: string[] = [];
  const baseEntries: MatchedPageEntry[] = base.map((page, i) => ({ key: `base-${i}`, baseIndex: i, page }));
  const localEntries = matchAssetPages(base, local, "local-added");
  const remoteEntries = matchAssetPages(base, remote, "remote-added");

  // Detect identical pages added by both sides (same dimensions & blocks) so we don't duplicate them.
  for (const le of localEntries) {
    if (le.baseIndex !== null) continue;
    const dup = remoteEntries.find((re) => re.baseIndex === null && deepEqual(re.page, le.page));
    if (dup) le.key = dup.key;
  }

  const mergedEntries = mergeKeyedListThreeWay<MatchedPageEntry & Record<string, unknown>>(
    baseEntries as Array<MatchedPageEntry & Record<string, unknown>>,
    localEntries as Array<MatchedPageEntry & Record<string, unknown>>,
    remoteEntries as Array<MatchedPageEntry & Record<string, unknown>>,
    (entry) => entry.key,
    "pages",
    preferLocal,
    conflicts,
    (b, l, r, key) => ({
      key,
      baseIndex: b.baseIndex,
      page: mergeSingleAssetPage(b.page, l.page, r.page, `page:${key}`, preferLocal, conflicts),
    }),
  );

  // Deduplicate block names across pages (AssetDoc requires unique block names document-wide).
  const seenBlocks = new Set<string>();
  const pages = mergedEntries.map((entry) => {
    const uniqueBlocks: Block[] = [];
    for (const block of entry.page.blocks) {
      if (seenBlocks.has(block.name)) continue;
      seenBlocks.add(block.name);
      uniqueBlocks.push(block);
    }
    return { width: entry.page.width, height: entry.page.height, blocks: uniqueBlocks };
  });

  const baseOrder = baseEntries.map((e) => e.key);
  const mergedOrder = mergedEntries.map((e) => e.key);
  const pageStructureChanged = !arraysEqual(baseOrder, mergedOrder);

  return {
    pages,
    hadLocalChanges,
    hadRemoteChanges,
    conflicts,
    pageStructureChanged,
  };
}

export function mergeAssetDocsThreeWay(
  base: AssetDoc,
  local: AssetDoc,
  remote: AssetDoc,
  opts: MergeOptions = {},
): AssetDocMergeResult {
  const preferLocal = opts.preferLocalOnConflict ?? true;
  const pageResult = mergeAssetPagesThreeWay(base.pages, local.pages, remote.pages, opts);
  const conflicts = [...pageResult.conflicts];
  const title = mergeValueThreeWay(base.title, local.title, remote.title, "title", preferLocal, conflicts, 0) as string;
  const doc: AssetDoc = {
    ...structuredClone(remote),
    title,
    pages: pageResult.pages,
  };
  return {
    doc,
    hadLocalChanges: pageResult.hadLocalChanges || base.title !== local.title,
    hadRemoteChanges: pageResult.hadRemoteChanges || base.title !== remote.title,
    conflicts,
    pageStructureChanged: pageResult.pageStructureChanged,
  };
}

/**
 * Rebase a Design-mode Undo/Redo history stack onto a new remote state.
 * Each historical snapshot keeps the user's local edits relative to `prevBase`
 * while incorporating `remote`'s changes, so Ctrl+Z reverts only user edits
 * and never silently undoes assistant edits.
 */
export function rebaseAssetHistory(
  history: readonly AssetPage[][],
  cursor: number,
  prevBase: readonly AssetPage[],
  remote: readonly AssetPage[],
): { history: AssetPage[][]; cursor: number } {
  if (history.length === 0) {
    return { history: [structuredClone([...remote])], cursor: 0 };
  }
  const safeCursor = Math.max(0, Math.min(cursor, history.length - 1));
  const rebased: AssetPage[][] = [];
  let nextCursor = 0;

  for (let i = 0; i < history.length; i++) {
    const merged = mergeAssetPagesThreeWay(prevBase, history[i]!, remote, { preferLocalOnConflict: false }).pages;
    if (rebased.length === 0 || !deepEqual(rebased[rebased.length - 1], merged)) {
      rebased.push(merged);
    }
    if (i <= safeCursor) {
      nextCursor = rebased.length - 1;
    }
  }

  return { history: rebased, cursor: nextCursor };
}

// ---------------------------------------------------------------------------
// Touch-Up mode (`PdfDoc`) 3-way merge
// ---------------------------------------------------------------------------

function mergeComponentThreeWay(
  baseComp: Component,
  localComp: Component,
  remoteComp: Component,
  preferLocal: boolean,
  conflicts: string[],
): Component {
  const merged = mergePlainObjects(
    baseComp as unknown as Record<string, unknown>,
    localComp as unknown as Record<string, unknown>,
    remoteComp as unknown as Record<string, unknown>,
    `component:${baseComp.id}`,
    preferLocal,
    conflicts,
    3,
  );
  merged.id = baseComp.id;
  // A concurrently paired cover must never join the movable selection.
  if (merged.coverFor) delete merged.groupId;
  return merged as unknown as Component;
}

function mergeSinglePdfPage(
  basePage: Page,
  localPage: Page,
  remotePage: Page,
  preferLocal: boolean,
  conflicts: string[],
): Page {
  const tag = `page:${basePage.id}`;
  const name = mergeValueThreeWay(basePage.name, localPage.name, remotePage.name, `${tag}.name`, preferLocal, conflicts, 0) as string;
  const sourceIndex = mergeValueThreeWay(
    basePage.sourceIndex,
    localPage.sourceIndex,
    remotePage.sourceIndex,
    `${tag}.sourceIndex`,
    preferLocal,
    conflicts,
    0,
  ) as number;
  const width = mergeValueThreeWay(basePage.width, localPage.width, remotePage.width, `${tag}.width`, preferLocal, conflicts, 0) as number;
  const height = mergeValueThreeWay(basePage.height, localPage.height, remotePage.height, `${tag}.height`, preferLocal, conflicts, 0) as number;
  const rotation = mergeValueThreeWay(
    basePage.rotation,
    localPage.rotation,
    remotePage.rotation,
    `${tag}.rotation`,
    preferLocal,
    conflicts,
    0,
  ) as Page["rotation"];
  const background = mergeValueThreeWay(
    basePage.background,
    localPage.background,
    remotePage.background,
    `${tag}.background`,
    preferLocal,
    conflicts,
    0,
  ) as string;
  const cropBox = mergeValueThreeWay(
    basePage.cropBox ?? null,
    localPage.cropBox ?? null,
    remotePage.cropBox ?? null,
    `${tag}.cropBox`,
    preferLocal,
    conflicts,
    2,
  ) as Page["cropBox"];

  const components = mergeKeyedListThreeWay<Component & Record<string, unknown>>(
    basePage.components as Array<Component & Record<string, unknown>>,
    localPage.components as Array<Component & Record<string, unknown>>,
    remotePage.components as Array<Component & Record<string, unknown>>,
    (c) => c.id,
    `${tag}.components`,
    preferLocal,
    conflicts,
    (b, l, r) => mergeComponentThreeWay(b, l, r, preferLocal, conflicts) as Component & Record<string, unknown>,
  );

  const page: Page = {
    id: basePage.id,
    name,
    sourceIndex,
    width,
    height,
    rotation,
    background,
    components,
  };
  if (cropBox !== null && cropBox !== undefined) {
    page.cropBox = cropBox;
  } else if ("cropBox" in remotePage || "cropBox" in localPage) {
    page.cropBox = null;
  }
  return page;
}

function editablePdfSnapshot(doc: PdfDoc) {
  return {
    title: doc.title,
    fileName: doc.fileName,
    pages: doc.pages,
    watermark: doc.watermark ?? null,
    metadata: doc.metadata ?? null,
    headerFooter: doc.headerFooter ?? null,
    formValues: doc.formValues ?? {},
    flattenForms: Boolean(doc.flattenForms),
  };
}

export function pdfDocsEditableEqual(a: PdfDoc, b: PdfDoc): boolean {
  return deepEqual(editablePdfSnapshot(a), editablePdfSnapshot(b));
}

/**
 * Field-level 3-way merge for Touch-Up mode (`PdfDoc`).
 * Keyed by page `id` and component `id`, plus field-level merging of document
 * settings (`title`, `watermark`, `metadata`, `headerFooter`, `formValues`, `flattenForms`).
 */
export function mergePdfDocsThreeWay(
  base: PdfDoc,
  local: PdfDoc,
  remote: PdfDoc,
  opts: MergeOptions = {},
): PdfDocMergeResult {
  const preferLocal = opts.preferLocalOnConflict ?? true;
  const hadLocalChanges = !pdfDocsEditableEqual(base, local);
  const hadRemoteChanges = !pdfDocsEditableEqual(base, remote);

  if (!hadLocalChanges && !hadRemoteChanges) {
    return {
      doc: structuredClone(remote),
      hadLocalChanges: false,
      hadRemoteChanges: false,
      conflicts: [],
      pageStructureChanged: false,
    };
  }
  if (!hadLocalChanges) {
    return {
      doc: structuredClone(remote),
      hadLocalChanges: false,
      hadRemoteChanges: true,
      conflicts: [],
      pageStructureChanged: !arraysEqual(
        base.pages.map((p) => p.id),
        remote.pages.map((p) => p.id),
      ),
    };
  }
  if (!hadRemoteChanges) {
    const mergedLocal: PdfDoc = {
      ...structuredClone(local),
      id: remote.id ?? local.id,
      version: remote.version,
      updatedAt: remote.updatedAt,
      lastEditedBy: remote.lastEditedBy,
      lastEditedClientId: remote.lastEditedClientId,
      hasSource: remote.hasSource ?? local.hasSource,
    };
    return {
      doc: mergedLocal,
      hadLocalChanges: true,
      hadRemoteChanges: false,
      conflicts: [],
      pageStructureChanged: !arraysEqual(
        base.pages.map((p) => p.id),
        local.pages.map((p) => p.id),
      ),
    };
  }

  const conflicts: string[] = [];

  const title = mergeValueThreeWay(base.title, local.title, remote.title, "title", preferLocal, conflicts, 0) as string;
  const fileName = mergeValueThreeWay(base.fileName, local.fileName, remote.fileName, "fileName", preferLocal, conflicts, 0) as
    | string
    | undefined;
  const watermark = mergeValueThreeWay(
    base.watermark ?? null,
    local.watermark ?? null,
    remote.watermark ?? null,
    "watermark",
    preferLocal,
    conflicts,
    2,
  ) as PdfDoc["watermark"];
  const metadata = mergeValueThreeWay(
    base.metadata ?? null,
    local.metadata ?? null,
    remote.metadata ?? null,
    "metadata",
    preferLocal,
    conflicts,
    2,
  ) as PdfDoc["metadata"];
  const headerFooter = mergeValueThreeWay(
    base.headerFooter ?? null,
    local.headerFooter ?? null,
    remote.headerFooter ?? null,
    "headerFooter",
    preferLocal,
    conflicts,
    2,
  ) as PdfDoc["headerFooter"];
  const formValues = mergeValueThreeWay(
    base.formValues ?? {},
    local.formValues ?? {},
    remote.formValues ?? {},
    "formValues",
    preferLocal,
    conflicts,
    2,
  ) as Record<string, string | boolean>;
  const flattenForms = mergeValueThreeWay(
    Boolean(base.flattenForms),
    Boolean(local.flattenForms),
    Boolean(remote.flattenForms),
    "flattenForms",
    preferLocal,
    conflicts,
    0,
  ) as boolean;

  const pages = mergeKeyedListThreeWay<Page & Record<string, unknown>>(
    base.pages as Array<Page & Record<string, unknown>>,
    local.pages as Array<Page & Record<string, unknown>>,
    remote.pages as Array<Page & Record<string, unknown>>,
    (p) => p.id,
    "pages",
    preferLocal,
    conflicts,
    (b, l, r) => mergeSinglePdfPage(b, l, r, preferLocal, conflicts) as Page & Record<string, unknown>,
  );

  // Never produce an empty-page PDF document.
  const safePages = pages.length > 0 ? pages : structuredClone(remote.pages);

  const doc: PdfDoc = {
    ...structuredClone(remote),
    id: remote.id ?? local.id,
    title,
    ...(fileName !== undefined ? { fileName } : {}),
    pages: safePages,
    ...(watermark !== null && watermark !== undefined ? { watermark } : { watermark: null }),
    ...(metadata !== null && metadata !== undefined ? { metadata } : { metadata: null }),
    ...(headerFooter !== null && headerFooter !== undefined ? { headerFooter } : { headerFooter: null }),
    ...(Object.keys(formValues).length > 0 ? { formValues } : {}),
    ...(flattenForms ? { flattenForms } : {}),
  };

  const pageStructureChanged = !arraysEqual(
    base.pages.map((p) => p.id),
    safePages.map((p) => p.id),
  );

  return {
    doc,
    hadLocalChanges,
    hadRemoteChanges,
    conflicts,
    pageStructureChanged,
  };
}

/**
 * Rebase Touch-Up mode Undo (`history`), Redo (`future`), and `committed` snapshots
 * onto a newly arrived `remote` document so Ctrl+Z reverts only user edits and
 * never silently undoes remote/assistant edits.
 */
export function rebasePdfHistory(
  history: readonly PdfDoc[],
  future: readonly PdfDoc[],
  committed: PdfDoc,
  prevBase: PdfDoc,
  remote: PdfDoc,
): { history: PdfDoc[]; future: PdfDoc[]; committed: PdfDoc } {
  const rebasedCommitted = mergePdfDocsThreeWay(prevBase, committed, remote, { preferLocalOnConflict: false }).doc;

  const rebasedHistory: PdfDoc[] = [];
  for (const entry of history) {
    const merged = mergePdfDocsThreeWay(prevBase, entry, remote, { preferLocalOnConflict: false }).doc;
    if (rebasedHistory.length === 0 || !pdfDocsEditableEqual(rebasedHistory[rebasedHistory.length - 1]!, merged)) {
      rebasedHistory.push(merged);
    }
  }
  while (rebasedHistory.length > 0 && pdfDocsEditableEqual(rebasedHistory[rebasedHistory.length - 1]!, rebasedCommitted)) {
    rebasedHistory.pop();
  }

  const rebasedFuture: PdfDoc[] = [];
  for (const entry of future) {
    const merged = mergePdfDocsThreeWay(prevBase, entry, remote, { preferLocalOnConflict: false }).doc;
    if (rebasedFuture.length === 0 || !pdfDocsEditableEqual(rebasedFuture[rebasedFuture.length - 1]!, merged)) {
      rebasedFuture.push(merged);
    }
  }
  while (rebasedFuture.length > 0 && pdfDocsEditableEqual(rebasedFuture[rebasedFuture.length - 1]!, rebasedCommitted)) {
    rebasedFuture.pop();
  }

  return {
    history: rebasedHistory,
    future: rebasedFuture,
    committed: rebasedCommitted,
  };
}

// ---------------------------------------------------------------------------
// Generic automatic 409 conflict retry driver (up to 3 attempts)
// ---------------------------------------------------------------------------

export const MAX_CONFLICT_RETRIES = 3;

export type SaveAttemptResult<TDoc> =
  | { kind: "saved"; doc: TDoc }
  | { kind: "conflict"; currentVersion: number; remoteDoc: TDoc }
  | { kind: "noop"; doc: TDoc };

export async function runWithConflictRetry<TDoc>(
  attempt: (attemptIndex: number) => Promise<SaveAttemptResult<TDoc>>,
  onConflict: (remoteDoc: TDoc, currentVersion: number, attemptIndex: number) => Promise<{ retry: boolean }>,
  maxRetries = MAX_CONFLICT_RETRIES,
): Promise<{ ok: true; doc: TDoc; retries: number } | { ok: false; exhausted: true; lastRemoteDoc: TDoc; retries: number }> {
  let lastRemote: TDoc | undefined;
  for (let i = 0; i <= maxRetries; i++) {
    const res = await attempt(i);
    if (res.kind === "saved" || res.kind === "noop") {
      return { ok: true, doc: res.doc, retries: i };
    }
    lastRemote = res.remoteDoc;
    if (i === maxRetries) {
      return { ok: false, exhausted: true, lastRemoteDoc: lastRemote, retries: i };
    }
    const decision = await onConflict(res.remoteDoc, res.currentVersion, i);
    if (!decision.retry) {
      return { ok: true, doc: res.remoteDoc, retries: i + 1 };
    }
  }
  return { ok: false, exhausted: true, lastRemoteDoc: lastRemote!, retries: maxRetries };
}

/** One writer for saves, conflicts, tool results and version notifications.
 * Entering a job (or resuming a network read) must not finish an inline edit. */
export class EditingQueue {
  private tail = Promise.resolve();
  private resume?: () => void;
  constructor(private busy: () => boolean) {}

  idle() {
    if (!this.busy()) {
      this.resume?.();
      this.resume = undefined;
    }
  }

  async waitUntilIdle() {
    while (this.busy()) await new Promise<void>((resolve) => { this.resume = resolve; });
  }

  run(job: () => Promise<void>) {
    const next = this.tail.then(async () => {
      await this.waitUntilIdle();
      await job();
    });
    this.tail = next.catch(() => undefined);
    return next;
  }
}
