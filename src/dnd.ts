/** Drag and drop: between panels and from Windows File Explorer. */
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { dropTransfer } from "./actions";
import { modalOpen } from "./dialogs";
import { t } from "./i18n";
import type { Panel } from "./panel";
import { h, icon, itemCount } from "./util";

let highlighted: HTMLElement | null = null;

function highlight(el: HTMLElement | null) {
  highlighted?.classList.remove("drop-target");
  highlighted = el;
  highlighted?.classList.add("drop-target");
}

const targetAt = (x: number, y: number) =>
  document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop]") ?? null;

const sameFolder = (a: string, b: string) =>
  a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

export function startDrag(panel: Panel, start: PointerEvent) {
  const origin = { x: start.clientX, y: start.clientY };
  let ghost: HTMLElement | null = null;
  const sources = panel.targets().map((e) => ({ path: e.path, name: e.name }));
  if (!sources.length) return;

  const valid = (el: HTMLElement | null) => {
    const dest = el?.dataset.drop;
    if (!el || !dest) return null;
    if (sameFolder(dest, panel.path) || sources.some((s) => sameFolder(s.path, dest))) return null;
    return { el, dest };
  };

  const move = (e: PointerEvent) => {
    if (!ghost) {
      if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) < 6) return;
      ghost = h(
        "div",
        { class: "ghost" },
        icon("file"),
        sources.length === 1 ? sources[0].name : itemCount(sources.length),
        h("small"),
      );
      document.body.append(ghost);
      document.body.classList.add("dragging");
    }
    ghost.style.transform = `translate(${e.clientX + 14}px, ${e.clientY + 12}px)`;
    const target = valid(targetAt(e.clientX, e.clientY));
    highlight(target?.el ?? null);
    ghost.querySelector("small")!.textContent = target ? t(e.ctrlKey ? "drag.copy" : "drag.drop") : "";
  };

  const finish = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", finish);
    ghost?.remove();
    document.body.classList.remove("dragging");
    highlight(null);
  };

  const up = (e: PointerEvent) => {
    const dragged = !!ghost;
    const target = dragged ? valid(targetAt(e.clientX, e.clientY)) : null;
    finish();
    // A click without dragging on a multiple selection keeps only the clicked item.
    if (!dragged) panel.clearMarks();
    // As in File Explorer: copying is proposed between different drives.
    else if (target) {
      const volume = (p: string) => p.match(/^[a-z]:/i)?.[0].toLowerCase() ?? p.split("|")[0];
      const copy = e.ctrlKey || (!e.shiftKey && volume(panel.path) !== volume(target.dest));
      void dropTransfer(sources, target.dest, copy);
    }
  };

  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      finish();
    }
  };

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", finish);
}

export async function initExternalDrop() {
  await getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "leave" || modalOpen()) return highlight(null);
    const el = targetAt(p.position.x / devicePixelRatio, p.position.y / devicePixelRatio);
    if (p.type !== "drop") return highlight(el);
    highlight(null);
    const dest = el?.dataset.drop;
    if (!dest || !p.paths.length) return;
    const sources = p.paths.map((path) => ({ path, name: path.split(/[\\/]/).pop() ?? path }));
    void dropTransfer(sources, dest, true);
  });
}
