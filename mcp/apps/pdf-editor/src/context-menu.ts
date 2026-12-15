import { canGroup, type Member } from "./grouping.ts";

export type ContextMenuItem =
  | {
      kind: "item";
      id?: string;
      label: string;
      shortcut?: string;
      disabled?: boolean;
      danger?: boolean;
      primary?: boolean;
      action: () => void;
    }
  | { kind: "separator" }
  | { kind: "label"; text: string };

const VIEWPORT_MARGIN = 8;

let activeMenu: HTMLElement | null = null;
let cleanupListeners: (() => void) | null = null;

export function modKeyLabel(): string {
  if (typeof navigator === "undefined") return "Ctrl+";
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl+";
}

export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']"));
}

export function closeContextMenu(): void {
  cleanupListeners?.();
  cleanupListeners = null;
  activeMenu?.remove();
  activeMenu = null;
}

export function showContextMenu(clientX: number, clientY: number, items: ContextMenuItem[]): void {
  closeContextMenu();
  if (!items.length) return;

  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  menu.setAttribute("role", "menu");
  menu.tabIndex = -1;

  const buttons: HTMLButtonElement[] = [];

  for (const item of items) {
    if (item.kind === "separator") {
      const sep = document.createElement("div");
      sep.className = "ctx-sep";
      sep.setAttribute("role", "separator");
      menu.append(sep);
      continue;
    }
    if (item.kind === "label") {
      const header = document.createElement("div");
      header.className = "ctx-header";
      header.textContent = item.text;
      menu.append(header);
      continue;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ctx-item";
    btn.setAttribute("role", "menuitem");
    if (item.id) btn.dataset.ctxId = item.id;
    if (item.danger) btn.classList.add("danger");
    if (item.primary) btn.classList.add("primary");
    if (item.disabled) {
      btn.disabled = true;
      btn.setAttribute("aria-disabled", "true");
    }

    const labelSpan = document.createElement("span");
    labelSpan.className = "ctx-label";
    labelSpan.textContent = item.label;
    btn.append(labelSpan);

    if (item.shortcut) {
      const kbd = document.createElement("kbd");
      kbd.className = "ctx-kbd";
      kbd.textContent = item.shortcut;
      btn.append(kbd);
    }

    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (item.disabled) return;
      closeContextMenu();
      item.action();
    });

    if (!item.disabled) buttons.push(btn);
    menu.append(btn);
  }

  menu.addEventListener("contextmenu", (event) => event.preventDefault());

  menu.style.left = `${clientX}px`;
  menu.style.top = `${clientY}px`;
  document.body.append(menu);
  activeMenu = menu;

  // Position within viewport bounds without overflowing narrow sidebars/iframes.
  const rect = menu.getBoundingClientRect();
  const maxW = Math.max(120, window.innerWidth - VIEWPORT_MARGIN * 2);
  const maxH = Math.max(120, window.innerHeight - VIEWPORT_MARGIN * 2);
  const width = Math.min(rect.width, maxW);
  const height = Math.min(rect.height, maxH);

  let left = clientX;
  let top = clientY;
  if (left + width > window.innerWidth - VIEWPORT_MARGIN) {
    left = Math.max(VIEWPORT_MARGIN, clientX - width);
  }
  if (left + width > window.innerWidth - VIEWPORT_MARGIN) {
    left = window.innerWidth - width - VIEWPORT_MARGIN;
  }
  if (top + height > window.innerHeight - VIEWPORT_MARGIN) {
    top = Math.max(VIEWPORT_MARGIN, clientY - height);
  }
  if (top + height > window.innerHeight - VIEWPORT_MARGIN) {
    top = window.innerHeight - height - VIEWPORT_MARGIN;
  }
  left = Math.max(VIEWPORT_MARGIN, left);
  top = Math.max(VIEWPORT_MARGIN, top);

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  const focusStep = (delta: number) => {
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = current < 0 ? (delta > 0 ? 0 : buttons.length - 1) : (current + delta + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!menu.contains(event.target as Node)) closeContextMenu();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      focusStep(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      focusStep(-1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      buttons[0]?.focus();
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      buttons[buttons.length - 1]?.focus();
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && document.activeElement instanceof HTMLButtonElement && menu.contains(document.activeElement)) {
      event.preventDefault();
      event.stopPropagation();
      document.activeElement.click();
    }
  };
  const onBlur = () => closeContextMenu();
  const onResize = () => closeContextMenu();
  const onScroll = (event: Event) => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    closeContextMenu();
  };

  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", onBlur);
  window.addEventListener("resize", onResize);
  window.addEventListener("scroll", onScroll, true);

  cleanupListeners = () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("scroll", onScroll, true);
  };

  menu.focus({ preventScroll: true });
}

export function groupingActions(items: Member[], change: (ungroup: boolean) => void): ContextMenuItem[] {
  const actions: ContextMenuItem[] = [];
  const mod = modKeyLabel();
  if (canGroup(items))
    actions.push({ kind: "item", id: "group", label: "Group", shortcut: `${mod}G`, action: () => change(false) });
  if (items.some((i) => i.groupId))
    actions.push({ kind: "item", id: "ungroup", label: "Ungroup", shortcut: `${mod}⇧G`, action: () => change(true) });
  if (actions.length) actions.push({ kind: "separator" });
  return actions;
}
