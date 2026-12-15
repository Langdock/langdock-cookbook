import type { AssetPage } from "./asset/types.ts";
import type { Component } from "./types.ts";

export type Member = { groupId?: string };
export function validGroupId(value: unknown) {
  return value === undefined || (typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(value));
}

export function canGroup(items: Member[]) {
  return items.length > 1 && (!items[0].groupId || items.some((i) => i.groupId !== items[0].groupId));
}

/** Mutate only members of a caller-owned, page-local selection. */
export function setGroup(items: Member[], id?: string) {
  if (id ? !canGroup(items) : !items.some((i) => i.groupId)) return false;
  for (const item of items) {
    if (id) item.groupId = id;
    else delete item.groupId;
  }
  return true;
}

export function expandGroups<T extends Member>(page: T[], selected: T[]) {
  const groups = new Set(selected.map((i) => i.groupId).filter(Boolean));
  const picked = new Set(selected);
  return page.filter((i) => picked.has(i) || (i.groupId && groups.has(i.groupId)));
}

export function freshGroups(items: Member[], makeId: () => string) {
  const ids = new Map<string, string>();
  for (const item of items) {
    if (!item.groupId) continue;
    if (!ids.has(item.groupId)) ids.set(item.groupId, makeId());
    item.groupId = ids.get(item.groupId)!;
  }
}

type Box = { x: number; y: number; width: number; height: number };
export function bounds(items: Box[]) {
  const x = Math.min(...items.map((i) => i.x));
  const y = Math.min(...items.map((i) => i.y));
  return {
    x,
    y,
    width: Math.max(...items.map((i) => i.x + i.width)) - x,
    height: Math.max(...items.map((i) => i.y + i.height)) - y,
  };
}

/** Clamp once, never per member: preserve spacing even against page edges. */
export function translation(items: Box[], page: Pick<Box, "width" | "height">, dx: number, dy: number) {
  const b = bounds(items);
  return {
    dx: Math.max(-b.x, Math.min(dx, page.width - b.width - b.x)),
    dy: Math.max(-b.y, Math.min(dy, page.height - b.height - b.y)),
  };
}

export function visibleSelection(items: Component[], ids: Set<string>) {
  const visible = items.filter((i) => !i.coverFor);
  return expandGroups(
    visible,
    visible.filter((i) => ids.has(i.id)),
  );
}

export function removeSelection(items: Component[], ids: Set<string>) {
  const remove = new Set(visibleSelection(items, ids).map((i) => i.id));
  return items.filter((i) => !remove.has(i.id) && !(i.coverFor && remove.has(i.coverFor)));
}

/** Normalize a Designer gesture before recording one history entry. */
export function preserveGroupPositions(previous: AssetPage[], nextPages: AssetPage[]) {
  let corrected = false;
  for (const [index, page] of nextPages.entries()) {
    const old = previous[index].blocks;
    const byName = new Map(old.map((b) => [b.name, b]));
    const seen = new Set<string>();
    for (const block of page.blocks) {
      const prev = byName.get(block.name);
      if (!block.groupId || !prev || seen.has(block.groupId)) continue;
      const dx = block.position.x - prev.position.x,
        dy = block.position.y - prev.position.y;
      if ((!dx && !dy) || block.width !== prev.width || block.height !== prev.height) continue;
      seen.add(block.groupId);
      const group = old.filter((b) => b.groupId === block.groupId);
      const delta = translation(
        group.map((b) => ({ ...b, ...b.position })),
        page,
        dx,
        dy,
      );
      for (const member of page.blocks) {
        const origin = byName.get(member.name);
        if (member.groupId !== block.groupId || !origin) continue;
        const x = origin.position.x + delta.dx,
          y = origin.position.y + delta.dy;
        if (Math.abs(member.position.x - x) + Math.abs(member.position.y - y) < 0.0001) continue;
        member.position = { x, y };
        corrected = true;
      }
    }
  }
  return corrected;
}
