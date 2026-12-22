/** Folder comparison: marking the differences, and synchronizing whole trees. */
import { listen } from "@tauri-apps/api/event";
import { api, nextId, type Difference, type Entry } from "./api";
import { hasRecycleBin } from "./actions";
import { alertBox, confirmBox, errorBox, modal, waitBox } from "./dialogs";
import { compareFiles } from "./filediff";
import { t } from "./i18n";
import { runJob } from "./jobs";
import type { Panel } from "./panel";
import { choices, propose, toAction, type Choice, type Mode } from "./plan";
import { formatDate, formatSize, h, itemCount } from "./util";
import { VirtualList } from "./virtual";

/** Runs a comparison that can be cancelled. Returns `null` if it was, or if it failed. */
async function comparing<T>(run: (id: number) => Promise<T>): Promise<T | null> {
  const id = nextId();
  let cancelled = false;
  const wait = waitBox(t("compare.comparing"), t("compare.reading"), () => {
    cancelled = true;
    void api.cancelJob(id);
  });
  const unlisten = await listen<{ id: number; dir: string }>("scanning", (e) => {
    if (e.payload.id === id) wait.update(e.payload.dir || t("compare.reading"));
  });
  try {
    const result = await run(id);
    wait.close();
    return cancelled ? null : result;
  } catch (e) {
    wait.close();
    if (!cancelled) await errorBox(e);
    return null;
  } finally {
    unlisten();
  }
}

/** Marks in each panel what the other one lacks or has older. */
export async function compareFolders(left: Panel, right: Panel, refresh: () => Promise<void>) {
  const content = h("input", { type: "checkbox" });
  const recursive = h("input", { type: "checkbox", checked: true });
  const answer = await modal<"compare" | "sync" | "cancel">({
    title: t("compare.title"),
    body: h(
      "div",
      {},
      h("p", {}, t("compare.explain")),
      h("label", { class: "check" }, recursive, t("compare.subfolders")),
      h("label", { class: "check" }, content, t("compare.contents")),
    ),
    buttons: [
      { label: t("compare.compare"), value: "compare", primary: true },
      { label: t("sync.open"), value: "sync" },
      { label: t("common.cancel"), value: "cancel" },
    ],
  }).result;
  if (answer === "sync") return synchronize(left, right, refresh);
  if (answer !== "compare") return;
  const result = await comparing((id) => api.compare(id, left.path, right.path, content.checked, recursive.checked));
  if (!result) return;
  left.markNames(result.left);
  right.markNames(result.right);
  const n = { left: left.countMarked(), right: right.countMarked() };
  const hidden = result.left.length + result.right.length - n.left - n.right;
  await alertBox(
    t("compare.title"),
    result.left.length + result.right.length
      ? t("compare.result", n) + (hidden ? ` ${t("compare.hidden", { n: hidden })}` : "")
      : t("compare.identical"),
  );
}

const SYMBOLS: Record<Choice, string> = { skip: "=", toRight: "→", toLeft: "←", deleteLeft: "✕", deleteRight: "✕" };

/** The end of the path is what tells both sides apart. */
const folder = (path: string) => h("span", { class: "path-end", title: path }, h("bdi", { dir: "ltr" }, path));

/** Shows every difference and what will be done about it; nothing changes until it is approved. */
export async function synchronize(left: Panel, right: Panel, refresh: () => Promise<void>) {
  if (left.path === "github:" || right.path === "github:") return alertBox(t("sync.title"), t("sync.notRepositories"));
  if (left.path.toLowerCase() === right.path.toLowerCase()) return alertBox(t("sync.title"), t("sync.sameFolder"));

  let differences: Difference[] = [];
  let decided: Choice[] = [];
  let same = 0;
  let truncated = false;

  const mode = h(
    "select",
    { "data-autofocus": true },
    h("option", { value: "both" }, t("sync.both")),
    h("option", { value: "toRight" }, t("sync.toRight")),
    h("option", { value: "toLeft" }, t("sync.toLeft")),
  );
  const mirror = h("input", { type: "checkbox" });
  const mirrorCheck = h("label", { class: "check" }, mirror, t("sync.mirror"));
  const content = h("input", { type: "checkbox" });
  const recursive = h("input", { type: "checkbox", checked: true });
  const status = h("div", { class: "search-status", role: "status" }, t("sync.start"));

  const cell = (e: Entry | null) => (e ? (e.isDir ? "<DIR>" : `${formatSize(e.size)} · ${formatDate(e.modified)}`) : "—");
  const list = new VirtualList((i) => {
    const d = differences[i];
    const choice = decided[i];
    const explain = d.state === "mismatch" || d.state === "unreadable" ? `sync.${d.state}` : `sync.choice.${choice}`;
    return h(
      "div",
      { class: `sync-row ${choice}`, title: `${d.relative}\n${t(explain as "sync.mismatch")}` },
      h("span", { class: "label" }, d.relative),
      h("span", { class: "side" }, cell(d.left)),
      h("button", { type: "button", tabIndex: -1, class: "sync-choice", disabled: choices(d).length < 2, onclick: () => turn(i) }, SYMBOLS[choice]),
      h("span", { class: "side" }, cell(d.right)),
    );
  }, "sync-list");

  const actions = () => {
    const permanent = { left: !hasRecycleBin(left.path), right: !hasRecycleBin(right.path) };
    return differences.flatMap((d, i) => toAction(d, decided[i], permanent) ?? []);
  };
  const summarize = () => {
    const sum = (choice: Choice, side: "left" | "right") => {
      const picked = differences.filter((_, i) => decided[i] === choice);
      return picked.length ? `${picked.length} (${formatSize(picked.reduce((n, d) => n + (d[side]?.size ?? 0), 0))})` : "0";
    };
    const removed = decided.filter((c) => c.startsWith("delete")).length;
    go.disabled = !decided.some((c) => c !== "skip");
    status.classList.toggle("warn", truncated);
    status.textContent = truncated
      ? t("sync.truncated")
      : differences.length
        ? t("sync.summary", { right: sum("toRight", "left"), left: sum("toLeft", "right"), deleted: removed, same })
        : t("compare.identical");
  };
  const set = (i: number, choice: Choice) => {
    if (!differences[i] || !choices(differences[i]).includes(choice)) return;
    decided[i] = choice;
    list.draw();
    summarize();
  };
  /** Next possible choice for a line. */
  const turn = (i: number) => {
    const d = differences[i];
    if (d) set(i, choices(d)[(choices(d).indexOf(decided[i]) + 1) % choices(d).length]);
  };
  const proposeAll = () => {
    mirrorCheck.hidden = mode.value === "both";
    decided = differences.map((d) => propose(d, mode.value as Mode, mirror.checked && mode.value !== "both"));
    list.draw();
    if (differences.length) summarize();
  };

  const scan = async () => {
    const found = await comparing((id) => api.differences(id, left.path, right.path, content.checked, recursive.checked));
    if (!found) return;
    differences = found.items;
    same = found.same;
    truncated = found.truncated;
    proposeAll();
    summarize();
    list.resize(differences.length);
    if (differences.length) list.element.focus();
  };
  mode.addEventListener("change", proposeAll);
  mirror.addEventListener("change", proposeAll);

  const go = h("button", { class: "btn primary", disabled: true, onclick: () => void start() }, t("verb.sync"));
  const m = modal<"close">({
    title: t("sync.title"),
    className: "full",
    body: h(
      "div",
      { class: "sync" },
      h("p", {}, t("sync.explain")),
      h(
        "div",
        { class: "row-fields checks" },
        mode,
        mirrorCheck,
        h("label", { class: "check" }, recursive, t("compare.subfolders")),
        h("label", { class: "check" }, content, t("compare.contents")),
        h("button", { type: "button", class: "btn", onclick: () => void scan() }, t("compare.compare")),
      ),
      status,
      h("div", { class: "sync-row sync-head" }, h("span", {}, ""), folder(left.display), h("span", {}), folder(right.display)),
      list.element,
    ),
  });
  m.element.append(
    h(
      "div",
      { class: "modal-buttons" },
      h("span", { class: "editor-state" }, t("sync.keys")),
      go,
      h("button", { class: "btn", onclick: () => m.close("close") }, t("common.close")),
    ),
  );
  list.element.addEventListener("keydown", (e) => {
    const i = list.cursor;
    const d = differences[i];
    if (!d) return;
    if (e.key === " ") turn(i);
    else if (e.key === "ArrowRight") set(i, "toRight");
    else if (e.key === "ArrowLeft") set(i, "toLeft");
    else if (e.key === "Delete") set(i, d.state === "leftOnly" ? "deleteLeft" : "deleteRight");
    else if (e.key === "=" || e.key === "0") set(i, "skip");
    else if (e.key === "F3" && d.left && d.right && !d.left.isDir && !d.right.isDir) void compareFiles(d.left.path, d.right.path);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  const start = async () => {
    const work = actions();
    const deleted = work.filter((a) => a.op === "delete");
    if (deleted.length) {
      const forever = deleted.some((a) => a.op === "delete" && a.permanent);
      const question = t(forever ? "actions.deleteForever" : "actions.recycle", { what: itemCount(deleted.length) });
      if (!(await confirmBox(t("sync.title"), question, t("verb.sync"), true))) return;
    }
    m.close("close");
    await runJob({ op: "sync", actions: work });
    await refresh();
  };
  proposeAll();
  await m.result;
}
