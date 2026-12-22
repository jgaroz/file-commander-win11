/** Viewer (F3) and editor (F4). */
import { api, type View } from "./api";
import { alertBox, confirmBox, errorBox, modal } from "./dialogs";
import { askLine, FindBar, type Match } from "./find";
import { t } from "./i18n";
import { formatSize, h } from "./util";

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function hexDump(data: Uint8Array) {
  const lines: string[] = [];
  for (let i = 0; i < data.length; i += 16) {
    const row = data.subarray(i, i + 16);
    const hex = Array.from(row, (b) => b.toString(16).padStart(2, "0")).join(" ");
    const text = Array.from(row, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${i.toString(16).padStart(8, "0")}  ${hex.padEnd(47)}  ${text}`);
  }
  return lines.join("\n");
}

async function read(path: string): Promise<View | null> {
  try {
    return await api.viewFile(path);
  } catch (e) {
    await errorBox(e);
    return null;
  }
}

export interface Rendered {
  element: HTMLElement;
  /** The element holding the text, if the file is shown as text. */
  text: HTMLElement | null;
  dispose: () => void;
}

/** Shows a file: also used by the quick view. */
export function render(file: View): Rendered {
  if (file.kind === "image") {
    const img = h("img", { src: `data:${file.mime};base64,${file.data}`, alt: file.name });
    return { element: h("div", { class: "image-view" }, img), text: null, dispose: () => {} };
  }
  if (file.kind === "pdf") {
    const url = URL.createObjectURL(new Blob([bytes(file.data)], { type: file.mime }));
    const frame = h("iframe", { class: "pdf-view", src: url, title: file.name });
    return { element: frame, text: null, dispose: () => URL.revokeObjectURL(url) };
  }
  const binary = file.kind === "binary";
  const pre = h(
    "pre",
    { class: `text-view ${binary ? "" : "wrap"}`, tabIndex: 0, "data-autofocus": true },
    binary ? hexDump(bytes(file.data)) : file.text,
  );
  return { element: pre, text: pre, dispose: () => {} };
}

export const describeFile = (file: View) =>
  [formatSize(file.size), file.kind === "text" ? file.encoding.toUpperCase() : "", file.truncated ? t("viewer.truncated") : ""]
    .filter(Boolean)
    .join(" · ");

/** Finds inside a read-only text without changing its contents. */
function searchText(pre: HTMLElement) {
  const range = ([start, end]: Match) => {
    const r = new Range();
    r.setStart(pre.firstChild!, start);
    r.setEnd(pre.firstChild!, end);
    return r;
  };
  let place = 0;
  const reveal = (at: Range) => {
    const [r, box] = [at.getBoundingClientRect(), pre.getBoundingClientRect()];
    if (r.top < box.top + 20 || r.bottom > box.bottom - 20) pre.scrollTop += r.top - box.top - box.height / 2;
    if (r.left < box.left || r.right > box.right) pre.scrollLeft += r.left - box.left - box.width / 2;
  };
  return {
    text: () => pre.textContent!,
    position: () => place,
    focus: () => pre.focus(),
    show: (matches: Match[], current: number) => {
      if (!matches.length) {
        CSS.highlights.delete("found");
        CSS.highlights.delete("found-now");
        return;
      }
      const ranges = matches.map(range);
      place = matches[current][0];
      CSS.highlights.set("found", new Highlight(...ranges));
      CSS.highlights.set("found-now", new Highlight(ranges[current]));
      reveal(ranges[current]);
    },
    goTo: (at: number) => {
      if (!pre.firstChild) return;
      place = at;
      pre.scrollTop += range([at, at]).getBoundingClientRect().top - pre.getBoundingClientRect().top - 12;
    },
  };
}

export async function view(path: string, edit: (path: string) => Promise<void>) {
  const file = await read(path);
  if (!file) return;
  const content = render(file);
  const m = modal<"close" | "edit">({
    title: `${file.name}  —  ${describeFile(file)}`,
    body: content.element,
    className: "full",
    buttons: [{ label: t("common.close"), value: "close" }],
  });
  const buttons = m.element.querySelector(".modal-buttons")!;
  const target = content.text && searchText(content.text);
  const find = target && new FindBar(target);
  const goTo = async () => {
    const at = target && (await askLine(target.text()));
    if (at !== null) target!.goTo(at);
  };
  if (find) {
    buttons.before(find.element);
    buttons.prepend(
      h("button", { class: "btn", onclick: () => find.open() }, t("viewer.find")),
      h("button", { class: "btn", onclick: () => void goTo() }, t("viewer.goTo")),
    );
  }
  if (file.kind === "text") {
    buttons.prepend(h("button", { class: "btn", onclick: () => content.element.classList.toggle("wrap") }, t("viewer.wrap")));
  }
  if (file.editable) buttons.prepend(h("button", { class: "btn", onclick: () => m.close("edit") }, t("viewer.edit")));
  m.element.addEventListener("keydown", (e) => {
    const key = e.ctrlKey && !e.altKey ? e.key.toLowerCase() : "";
    if (e.key === "F3" || e.key === "F10") m.close("close");
    else if (e.key === "F4" && !e.altKey && file.editable) m.close("edit");
    else if (key === "f" && find) find.open(getSelection()?.toString());
    else if (key === "g" && target) void goTo();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  const action = await m.result;
  target?.show([], -1);
  content.dispose();
  if (action === "edit") await edit(path);
}

const editors = new Set<() => boolean>();

/** Asked before closing the window. */
export const unsavedEdits = () => [...editors].some((dirty) => dirty());

export async function edit(path: string) {
  const file = await read(path);
  if (!file) return;
  if (!file.editable) {
    await alertBox(t("viewer.editor"), t("viewer.notEditable"));
    return;
  }
  const area = h("textarea", { class: "editor", spellcheck: false, "data-autofocus": true, wrap: "off" });
  area.value = file.text;
  let saved = area.value;
  let encoding = file.encoding;
  let stamp = file.stamp;
  const state = h("span", { class: "editor-state" });
  const dirty = () => area.value !== saved;
  const update = () => {
    const before = area.value.slice(0, area.selectionStart).split("\n");
    const position = t("viewer.position", { line: before.length, column: before[before.length - 1].length + 1 });
    const endings = file.crlf ? "CRLF" : "LF";
    state.textContent = [
      position,
      encoding.toUpperCase(),
      file.mixed ? t("viewer.mixed", { endings }) : endings,
      dirty() ? t("viewer.modified") : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  /** Types the text, so that Ctrl+Z can undo it. */
  const insert = (text: string) => document.execCommand(text ? "insertText" : "delete", false, text);

  const store = async (): Promise<boolean> => {
    const text = area.value;
    try {
      let version = await api.saveFile(path, text, encoding, file.crlf, stamp);
      if (version === null) {
        const question = t("viewer.changedOutside", { name: file.name });
        if (!(await confirmBox(t("viewer.saveTitle"), question, t("job.overwrite"), true))) return false;
        version = await api.saveFile(path, text, encoding, file.crlf, null);
      }
      stamp = version ?? stamp;
      saved = text;
      update();
      return true;
    } catch (e) {
      if (encoding === "windows-1252" && (await confirmBox(t("viewer.saveTitle"), t("viewer.saveUtf8Question", { error: String(e) }), t("viewer.saveUtf8")))) {
        encoding = "utf-8";
        return store();
      }
      await errorBox(e);
      return false;
    }
  };
  // One at a time: a second Ctrl+S waits for the first.
  let saving: Promise<boolean> | null = null;
  const write = () => (saving ??= store().finally(() => (saving = null)));

  const canClose = async () => {
    if (!dirty()) return true;
    const answer = await modal<"save" | "discard" | "stay">({
      title: t("viewer.editor"),
      body: t("viewer.unsaved", { name: file.name }),
      buttons: [
        { label: t("viewer.saveTitle"), value: "save", primary: true },
        { label: t("viewer.discard"), value: "discard", danger: true },
        { label: t("common.cancel"), value: "stay" },
      ],
    }).result;
    return answer === "save" ? write() : answer === "discard";
  };

  /** The browser does not scroll a text box to its selection by itself. */
  const reveal = (at: number) => {
    const before = area.value.slice(0, at);
    const line = before.split("\n").length - 1;
    const style = getComputedStyle(area);
    const height = parseFloat(style.lineHeight);
    const top = line * height;
    if (top < area.scrollTop || top + 2 * height > area.scrollTop + area.clientHeight) area.scrollTop = top - area.clientHeight / 2;
    const pen = document.createElement("canvas").getContext("2d")!;
    pen.font = style.font;
    const left = pen.measureText(before.slice(before.lastIndexOf("\n") + 1)).width;
    if (left < area.scrollLeft || left > area.scrollLeft + area.clientWidth - 80) area.scrollLeft = Math.max(0, left - area.clientWidth / 2);
  };
  const find = new FindBar({
    text: () => area.value,
    position: () => area.selectionStart,
    focus: () => area.focus(),
    show: (matches, current) => {
      if (!matches.length) return;
      area.setSelectionRange(...matches[current]);
      reveal(matches[current][0]);
      update();
    },
    replace: (from, to, text) => {
      const previous = document.activeElement as HTMLElement;
      area.focus();
      area.setSelectionRange(from, to);
      insert(text);
      previous.focus();
    },
  });
  const goTo = async () => {
    const at = await askLine(area.value);
    area.focus();
    if (at === null) return;
    area.setSelectionRange(at, at);
    reveal(at);
    update();
  };

  const m = modal<"close">({ title: t("viewer.editTitle", { name: file.name }), body: area, className: "full", canClose });
  const close = async () => (await canClose()) && m.close("close");
  m.element.append(
    find.element,
    h(
      "div",
      { class: "modal-buttons" },
      state,
      h("button", { class: "btn", onclick: () => find.open() }, t("viewer.findReplace")),
      h("button", { class: "btn", onclick: () => void goTo() }, t("viewer.goTo")),
      h("button", { class: "btn primary", onclick: () => void write() }, t("viewer.save")),
      h("button", { class: "btn", onclick: () => void close() }, t("common.close")),
    ),
  );
  for (const event of ["input", "keyup", "click"]) area.addEventListener(event, update);
  m.element.addEventListener("keydown", (e) => {
    const key = e.ctrlKey && !e.altKey ? e.key.toLowerCase() : "";
    if (key === "s" || e.key === "F2") void write();
    else if (key === "f" || key === "h") find.open(area.value.slice(area.selectionStart, area.selectionEnd));
    else if (key === "g") void goTo();
    else if (e.key === "F10") void close();
    else if (e.key === "Tab" && e.target === area && !e.shiftKey && !e.ctrlKey) insert("\t");
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  queueMicrotask(() => {
    area.setSelectionRange(0, 0);
    update();
  });
  editors.add(dirty);
  await m.result;
  editors.delete(dirty);
}
