/** File search (Alt+F7). */
import { listen } from "@tauri-apps/api/event";
import { api, nextId, type Entry, type SearchParams } from "./api";
import { errorBox, modal } from "./dialogs";
import { t } from "./i18n";
import { formatDate, formatSize, h, icon, iconFor } from "./util";

interface Handlers {
  reveal(entry: Entry): void;
  view(entry: Entry): void;
  edit(entry: Entry): void;
}

export async function searchDialog(root: string, display: string, handlers: Handlers) {
  const text = (placeholder: string, value = "") => h("input", { type: "text", placeholder, value, spellcheck: false });
  const pattern = text(t("search.patternHint"));
  pattern.dataset.autofocus = "true";
  const content = text(t("search.contentHint"));
  const where = text("", display);
  const regex = h("input", { type: "checkbox" });
  const caseSensitive = h("input", { type: "checkbox" });
  const recursive = h("input", { type: "checkbox", checked: true });
  const hidden = h("input", { type: "checkbox" });
  const kind = h(
    "select",
    {},
    h("option", { value: "all" }, t("search.all")),
    h("option", { value: "files" }, t("search.filesOnly")),
    h("option", { value: "dirs" }, t("search.foldersOnly")),
  );
  const number = () => h("input", { type: "number", min: "0", step: "any" });
  const minSize = number();
  const maxSize = number();
  const after = h("input", { type: "date" });
  const before = h("input", { type: "date" });
  const status = h("div", { class: "search-status" }, t("search.start"));
  const results = h("div", { class: "results", tabIndex: 0 });
  const go = h("button", { class: "btn primary", type: "submit" }, t("search.search"));

  const field = (label: string, control: HTMLElement) => h("label", { class: "field" }, label, control);
  const check = (label: string, control: HTMLElement) => h("label", { class: "check" }, control, label);
  const form = h(
    "form",
    { class: "search-form" },
    field(t("search.name"), pattern),
    field(t("search.content"), content),
    field(t("search.lookIn"), where),
    h(
      "div",
      { class: "row-fields" },
      field(t("search.type"), kind),
      field(t("search.min"), minSize),
      field(t("search.max"), maxSize),
      field(t("search.from"), after),
      field(t("search.until"), before),
    ),
    h(
      "div",
      { class: "row-fields checks" },
      check(t("compare.subfolders"), recursive),
      check(t("search.hidden"), hidden),
      check(t("search.case"), caseSensitive),
      check(t("search.regex"), regex),
      go,
    ),
  );

  let id = 0;
  let base = root;
  let found: Entry[] = [];
  let selected = -1;
  const m = modal<"close">({
    title: t("search.title"),
    body: h("div", { class: "search" }, form, status, results),
    className: "full",
    buttons: [{ label: t("common.close"), value: "close" }],
  });

  const select = (i: number) => {
    results.children[selected]?.classList.remove("cursor");
    selected = Math.max(0, Math.min(i, found.length - 1));
    const row = results.children[selected] as HTMLElement | undefined;
    row?.classList.add("cursor");
    row?.scrollIntoView({ block: "nearest" });
  };
  const reveal = () => {
    const entry = found[selected];
    if (!entry) return;
    m.close("close");
    handlers.reveal(entry);
  };
  const add = (entry: Entry) => {
    const i = found.push(entry) - 1;
    const relative = entry.path.slice(base.length).replace(/^[\\/]/, "");
    results.append(
      h(
        "div",
        {
          class: "result",
          title: relative,
          onclick: () => select(i),
          ondblclick: () => {
            select(i);
            reveal();
          },
        },
        icon(entry.isDir ? "folder" : iconFor(entry.name)),
        h("span", { class: "label" }, relative),
        h("span", { class: "size" }, entry.isDir ? "<DIR>" : formatSize(entry.size)),
        h("span", { class: "date" }, formatDate(entry.modified)),
      ),
    );
    if (i === 0) select(0);
  };

  const unlisten = [
    await listen<{ id: number; items: Entry[]; dir: string }>("search-result", (e) => {
      if (e.payload.id !== id) return;
      e.payload.items.forEach(add);
      status.textContent = t("search.running", { n: found.length, dir: e.payload.dir });
    }),
    await listen<{ id: number; found: number; scanned: number; truncated: boolean; cancelled: boolean; error: string | null }>(
      "search-done",
      (e) => {
        const d = e.payload;
        if (d.id !== id) return;
        id = 0;
        go.textContent = t("search.search");
        status.textContent = d.error
          ? d.error
          : t("search.done", { found: d.found, scanned: d.scanned }) +
            (d.truncated ? t("search.truncated") : "") +
            (d.cancelled ? t("search.stopped") : "") +
            (d.found ? t("search.keys") : "");
        if (d.found) results.focus();
      },
    ),
  ];

  const millis = (value: string, endOfDay: boolean) =>
    value ? new Date(`${value}T${endOfDay ? "23:59:59" : "00:00:00"}`).getTime() : null;
  const kb = (value: string) => (value === "" ? null : Math.round(Number(value) * 1024));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (id) return void api.cancelJob(id);
    try {
      base = where.value === display ? root : await api.resolve(where.value, root);
      const params: SearchParams = {
        root: base,
        pattern: pattern.value,
        regex: regex.checked,
        content: content.value,
        caseSensitive: caseSensitive.checked,
        kind: kind.value,
        minSize: kb(minSize.value),
        maxSize: kb(maxSize.value),
        after: millis(after.value, false),
        before: millis(before.value, true),
        recursive: recursive.checked,
        hidden: hidden.checked,
      };
      found = [];
      selected = -1;
      results.replaceChildren();
      id = nextId();
      go.textContent = t("cmd.stop");
      status.textContent = t("search.searching");
      await api.startSearch(id, params);
    } catch (err) {
      id = 0;
      go.textContent = t("search.search");
      await errorBox(err);
    }
  });
  // Enter inside a field submits the form; it must not close the dialog.
  form.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  results.addEventListener("keydown", (e) => {
    const entry = found[selected];
    if (e.key === "ArrowDown") select(selected + 1);
    else if (e.key === "ArrowUp") select(selected - 1);
    else if (e.key === "Enter") reveal();
    else if (e.key === "F3" && entry && !entry.isDir) handlers.view(entry);
    else if (e.key === "F4" && entry && !entry.isDir) handlers.edit(entry);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  await m.result;
  if (id) await api.cancelJob(id);
  unlisten.forEach((u) => u());
}
