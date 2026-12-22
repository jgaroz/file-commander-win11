/** Quick view (Ctrl+Q): the other panel shows the file under the cursor. */
import { api, type Entry } from "./api";
import { t } from "./i18n";
import type { Panel } from "./panel";
import { contentCount, formatDate, formatSize, h, icon, iconFor } from "./util";
import { describeFile, render } from "./viewer";

/** Files on a server or on GitHub are only downloaded on their own up to this size. */
const FAR_LIMIT = 512 * 1024;
const MAX_NAMES = 500;

export class QuickView {
  readonly element = h("section", { class: "panel preview", hidden: true });
  private title = h("div", { class: "preview-title" });
  private info = h("div", { class: "preview-info" });
  private body = h("div", { class: "preview-body" });
  private request = 0;
  private timer = 0;
  private shown = "";
  private dispose = () => {};

  constructor() {
    this.element.append(this.title, this.info, this.body);
  }

  get visible() {
    return !this.element.hidden;
  }

  toggle(show: boolean, panel: Panel) {
    this.element.hidden = !show;
    this.shown = "";
    if (show) this.update(panel);
    else this.put("", "", []);
  }

  /** Follows the cursor, without reading every file it passes over. */
  update(panel: Panel) {
    if (!this.visible) return;
    const entry = panel.entry();
    const key = entry ? `${entry.path}|${entry.size}|${entry.modified}` : "";
    if (key === this.shown) return;
    this.shown = key;
    const request = ++this.request;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      if (entry && entry.name !== "..") void this.load(entry, panel.kind, request);
      else this.put("", "", [h("p", {}, t("quick.empty"))]);
    }, 120);
  }

  private put(title: string, info: string, content: Node[]) {
    this.dispose();
    this.dispose = () => {};
    this.title.textContent = title;
    this.info.textContent = info;
    this.body.replaceChildren(...content);
    this.body.scrollTop = 0;
  }

  private async load(entry: Entry, kind: Panel["kind"], request: number) {
    const far = kind === "remote" || kind === "github";
    const info = [entry.isDir ? "" : formatSize(entry.size), formatDate(entry.modified)].filter(Boolean).join(" · ");
    try {
      if (entry.isDir) {
        const items = far ? [] : (await api.list(entry.path)).entries;
        if (request !== this.request) return;
        items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
        const names = items
          .slice(0, MAX_NAMES)
          .map((e) => h("div", { class: "preview-name" }, icon(e.isDir ? "folder" : iconFor(e.name)), h("span", {}, e.name)));
        const total = far ? "" : contentCount(items.filter((e) => e.isDir).length, items.filter((e) => !e.isDir).length);
        return this.put(entry.name, [total, info].filter(Boolean).join(" · "), names);
      }
      if (entry.offline || (far && entry.size > FAR_LIMIT)) {
        return this.put(entry.name, info, [h("p", {}, t(entry.offline ? "quick.offline" : "quick.tooFar"))]);
      }
      const file = await api.viewFile(entry.path);
      if (request !== this.request) return;
      const content = render(file);
      this.put(entry.name, [describeFile(file), formatDate(entry.modified)].filter(Boolean).join(" · "), [content.element]);
      this.dispose = content.dispose;
    } catch (e) {
      if (request === this.request) this.put(entry.name, info, [h("p", { class: "break" }, String(e))]);
    }
  }
}
