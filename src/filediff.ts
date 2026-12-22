/** Compares two text files side by side. */
import { api } from "./api";
import { alertBox, errorBox, modal } from "./dialogs";
import { t } from "./i18n";
import { blocks, compareLines } from "./linediff";
import { h } from "./util";
import { VirtualList } from "./virtual";

export async function compareFiles(leftPath: string, rightPath: string) {
  let files;
  try {
    files = await Promise.all([api.viewFile(leftPath), api.viewFile(rightPath)]);
  } catch (e) {
    return errorBox(e);
  }
  const [left, right] = files;
  if (files.some((f) => f.kind !== "text" || f.truncated)) return alertBox(t("diff.title"), t("diff.onlyText"));

  const lines = (text: string) => text.split(/\r\n|\n|\r/);
  const [a, b] = [lines(left.text), lines(right.text)];
  // What follows the last line break is not a line, unless only one file ends like that.
  if (a.at(-1) === "" && b.at(-1) === "") a.pop(), b.pop();
  const pairs = compareLines(a, b);
  const starts = blocks(pairs);
  if (!starts.length) return alertBox(t("diff.title"), t(left.text === right.text ? "diff.identical" : "diff.onlyEndings"));

  const status = h("div", { class: "search-status", role: "status" });
  const side = (text: string[], line: number | null, same: boolean, cls: string) =>
    h(
      "div",
      { class: `diff-side ${line === null ? "nothing" : same ? "" : cls}` },
      h("span", { class: "diff-number" }, line === null ? "" : String(line + 1)),
      h("span", { class: "diff-text" }, line === null ? "" : text[line]),
    );
  const list = new VirtualList(
    (i) => {
      const p = pairs[i];
      return h("div", { class: "diff-row" }, side(a, p.left, p.same, "removed"), side(b, p.right, p.same, "added"));
    },
    "diff",
    () => {
      const n = starts.filter((s) => s <= list.cursor).length;
      status.textContent = t("diff.position", { n, total: starts.length });
    },
  );
  list.element.dataset.autofocus = "true";
  const jump = (step: 1 | -1) => {
    const to = step > 0 ? starts.find((s) => s > list.cursor) : starts.findLast((s) => s < list.cursor);
    if (to !== undefined) list.select(to, true);
  };
  /** Long lines: both sides scroll together. */
  let shift = 0;
  const slide = (by: number) => {
    shift = Math.max(0, shift + by);
    list.element.style.setProperty("--shift", `${-shift}ch`);
  };

  const m = modal<"close">({
    title: t("diff.title"),
    className: "full",
    body: h(
      "div",
      { class: "diff-view" },
      h("div", { class: "diff-row diff-head" }, h("div", {}, await api.describe(leftPath)), h("div", {}, await api.describe(rightPath))),
      list.element,
      status,
    ),
    buttons: [{ label: t("common.close"), value: "close" }],
  });
  m.element
    .querySelector(".modal-buttons")!
    .prepend(
      h("button", { class: "btn", onclick: () => jump(-1) }, t("diff.previous")),
      h("button", { class: "btn", onclick: () => jump(1) }, t("diff.next")),
    );
  m.element.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    if (key === "n" || e.key === "F8") jump(1);
    else if (key === "p" || e.key === "F7") jump(-1);
    else if (e.key === "ArrowRight" && e.target === list.element) slide(8);
    else if (e.key === "ArrowLeft" && e.target === list.element) slide(-8);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  list.element.addEventListener("wheel", (e) => (e.shiftKey || e.deltaX) && slide(Math.sign(e.deltaX || e.deltaY) * 8), { passive: true });
  list.resize(pairs.length);
  list.select(starts[0], true);
  await m.result;
}
