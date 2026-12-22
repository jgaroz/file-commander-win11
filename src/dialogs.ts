import { t } from "./i18n";
import { h } from "./util";

export interface Button<T> {
  label: string;
  value: T;
  primary?: boolean;
  danger?: boolean;
}

export interface Modal<T> {
  result: Promise<T | null>;
  close: (value: T | null) => void;
  element: HTMLElement;
}

interface Options<T> {
  title: string;
  body: Node | string;
  buttons?: Button<T>[];
  className?: string;
  /** Asked before closing with Escape. */
  canClose?: () => boolean | Promise<boolean>;
}

const stack: HTMLElement[] = [];
export const modalOpen = () => stack.length > 0;

function updateInert() {
  const app = document.getElementById("app")!;
  app.inert = stack.length > 0;
  stack.forEach((el, i) => (el.inert = i !== stack.length - 1));
}

// When the focused button is hidden or disabled the focus goes nowhere, and the
// dialog would stop answering to the keyboard.
window.addEventListener(
  "keydown",
  (e) => {
    const top = stack[stack.length - 1]?.querySelector<HTMLElement>(".modal");
    if (!top || e.target !== document.body) return;
    e.stopImmediatePropagation();
    top.focus();
    if (!top.dispatchEvent(new KeyboardEvent("keydown", e))) e.preventDefault();
  },
  true,
);

export function modal<T>(options: Options<T>): Modal<T> {
  const previous = document.activeElement as HTMLElement | null;
  let done: (v: T | null) => void;
  const result = new Promise<T | null>((r) => (done = r));
  let closed = false;

  const close = (value: T | null) => {
    if (closed) return;
    closed = true;
    stack.splice(stack.indexOf(overlay), 1);
    overlay.remove();
    updateInert();
    previous?.focus?.();
    done(value);
  };

  const buttons = (options.buttons ?? []).map((b) =>
    h(
      "button",
      { class: `btn ${b.primary ? "primary" : ""} ${b.danger ? "danger" : ""}`, onclick: () => close(b.value) },
      b.label,
    ),
  );
  const box = h(
    "div",
    { class: `modal ${options.className ?? ""}`, role: "dialog", "aria-modal": "true", tabIndex: -1 },
    h("div", { class: "modal-title" }, options.title),
    h("div", { class: "modal-body" }, options.body),
    buttons.length ? h("div", { class: "modal-buttons" }, ...buttons) : null,
  );
  const overlay = h("div", { class: "overlay" }, box);

  overlay.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (!options.canClose || (await options.canClose())) close(null);
      return;
    }
    const target = e.target as HTMLElement;
    if (e.key === "Enter" && !["BUTTON", "TEXTAREA", "SELECT"].includes(target.tagName) && !e.defaultPrevented) {
      const primary = (options.buttons ?? []).find((b) => b.primary);
      if (primary) {
        e.preventDefault();
        close(primary.value);
      }
    }
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && target.matches(".modal-buttons button")) {
      const all = Array.from(box.querySelectorAll<HTMLButtonElement>(".modal-buttons button:not(:disabled)"));
      const i = all.indexOf(target as HTMLButtonElement) + (e.key === "ArrowLeft" ? -1 : 1);
      all[(i + all.length) % all.length].focus();
    }
  });

  stack.push(overlay);
  document.body.append(overlay);
  updateInert();
  const primaryIndex = (options.buttons ?? []).findIndex((b) => b.primary);
  queueMicrotask(() => {
    const field = box.querySelector<HTMLElement>("[data-autofocus]") ?? buttons[primaryIndex] ?? buttons[0] ?? box;
    field.focus();
  });

  return { result, close, element: box };
}

export async function alertBox(title: string, message: string | Node) {
  await modal({ title, body: message, buttons: [{ label: t("common.ok"), value: true, primary: true }] }).result;
}

export const errorBox = (e: unknown) => alertBox(t("common.errorTitle"), String(e));

export async function confirmBox(title: string, body: string | Node, ok = t("common.ok"), danger = false) {
  const value = await modal({
    title,
    body,
    buttons: [
      { label: ok, value: true, primary: true, danger },
      { label: t("common.cancel"), value: false },
    ],
  }).result;
  return value === true;
}

/** Shown while something takes long. With `cancel`, it can be stopped. */
export function waitBox(title: string, text: string, cancel?: () => void) {
  const message = h("div", { class: "current" }, text);
  const box = modal<never>({
    title,
    body: message,
    className: "delayed",
    canClose: () => {
      cancel?.();
      return false;
    },
  });
  if (cancel) {
    box.element.append(h("div", { class: "modal-buttons" }, h("button", { class: "btn", "data-autofocus": true, onclick: cancel }, t("common.cancel"))));
  }
  return { close: () => box.close(null), update: (next: string) => (message.textContent = next) };
}

/** A short message that goes away on its own and asks for nothing. */
export function notice(text: string) {
  document.querySelector(".notice")?.remove();
  const box = h("div", { class: "notice", role: "status" }, text);
  document.body.append(box);
  setTimeout(() => box.remove(), 5000);
}

export async function promptBox(title: string, label: string, initial = "", selectStem = false, ok = t("common.ok")) {
  const input = h("input", { type: "text", value: initial, spellcheck: false, "data-autofocus": true });
  const m = modal({
    title,
    body: h("label", { class: "field" }, label, input),
    buttons: [
      { label: ok, value: true, primary: true },
      { label: t("common.cancel"), value: false },
    ],
  });
  queueMicrotask(() => {
    const dot = initial.lastIndexOf(".");
    if (selectStem && dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  });
  const accepted = await m.result;
  return accepted && input.value.trim() ? input.value.trim() : null;
}

export interface MenuItem {
  label: string;
  hint?: string;
  icon?: Node;
  run?: () => void;
  separator?: boolean;
}

/** Pop-up menu (context, drives, favorites), usable with the keyboard. */
export function popupMenu(x: number, y: number, items: (MenuItem | null)[]) {
  const previous = document.activeElement as HTMLElement | null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stack.splice(stack.indexOf(overlay), 1);
    overlay.remove();
    updateInert();
    previous?.focus?.();
  };
  const buttons: HTMLButtonElement[] = [];
  const menu = h("div", { class: "menu", role: "menu" });
  for (const item of items) {
    if (!item) continue;
    if (item.separator) {
      menu.append(h("hr"));
      continue;
    }
    const button = h(
      "button",
      {
        role: "menuitem",
        onclick: () => {
          close();
          item.run?.();
        },
        onmouseenter: () => button.focus(),
      },
      h("span", { class: "menu-icon" }, item.icon),
      h("span", { class: "menu-label" }, item.label),
      h("span", { class: "menu-hint" }, item.hint ?? ""),
    );
    buttons.push(button);
    menu.append(button);
  }
  const overlay = h("div", { class: "overlay transparent" }, menu);
  overlay.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) close();
  });
  overlay.addEventListener("keydown", (e) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => buttons[(to + buttons.length) % buttons.length]?.focus();
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i < 0 ? -1 : i - 1);
    else {
      // Jump by first letter (e.g. the drive letter).
      const hit = buttons.find((b) => b.textContent?.toLowerCase().startsWith(e.key.toLowerCase()));
      if (e.key.length === 1 && hit) hit.click();
      else return;
    }
    e.preventDefault();
    e.stopPropagation();
  });
  stack.push(overlay);
  document.body.append(overlay);
  updateInert();
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - rect.height - 4))}px`;
  buttons[0]?.focus();
}
