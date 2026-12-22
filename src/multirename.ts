/** Renames many items at once (Ctrl+M), with a preview of every new name. */
import { api, type Entry } from "./api";
import { alertBox, errorBox, modal, notice } from "./dialogs";
import { t } from "./i18n";
import { newName, problems, type Problem, type Rules } from "./template";
import { h, itemCount } from "./util";
import { VirtualList } from "./virtual";

interface Done {
  /** Where each item is now, and the name it had. */
  path: string;
  name: string;
}

let last: Done[] = [];
export const canUndoRename = () => last.length > 0;

async function apply(items: Done[]): Promise<Done[]> {
  const names = new Map(items.map((i) => [i.path, i.path.split(/[\\/|]/).pop() ?? ""]));
  const results = await api.renameMany(items);
  const errors = results.flatMap((r, i) => (r.error ? [`${names.get(items[i].path)}: ${r.error}`] : []));
  if (errors.length) {
    const list = h("ul", { class: "errors" }, ...errors.slice(0, 200).map((e) => h("li", {}, e)));
    await alertBox(`${t("rename.title")}: ${t("job.problems", { n: errors.length })}`, list);
  }
  const done = results.flatMap((r, i) => (r.error ? [] : [{ path: r.path, name: names.get(items[i].path)! }]));
  if (done.length) notice(t("rename.done", { n: done.length }));
  return done;
}

/** Gives the items of the last batch the names they had before. */
export async function undoRename() {
  if (!last.length) return;
  const items = last;
  last = [];
  try {
    await apply(items);
  } catch (e) {
    await errorBox(e);
  }
}

const DEFAULTS: Rules = {
  name: "[N]",
  ext: "[E]",
  find: "",
  replace: "",
  regex: false,
  matchCase: false,
  letters: "same",
  start: 1,
  step: 1,
  digits: 1,
};

const MESSAGES: Record<Problem, Parameters<typeof t>[0]> = {
  empty: "rename.empty",
  invalid: "rename.invalid",
  repeated: "rename.repeated",
  taken: "rename.taken",
};

/** `folder` holds the names of everything in the folder. Returns whether something was renamed. */
export async function multiRename(entries: Entry[], folder: string[], parent: string): Promise<boolean> {
  const rules: Rules = { ...DEFAULTS, digits: String(entries.length).length };
  const items = entries.map((e) => ({ name: e.name, isDir: e.isDir, modified: e.modified, parent }));
  let next: string[] = [];
  let wrong: (Problem | null)[] = [];

  const text = (key: "name" | "ext" | "find" | "replace", focus = false) => {
    const input = h("input", { type: "text", value: rules[key], spellcheck: false, "data-autofocus": focus });
    input.addEventListener("input", () => ((rules[key] = input.value), update()));
    return input;
  };
  const number = (key: "start" | "step" | "digits") => {
    const input = h("input", { type: "number", value: String(rules[key]), min: key === "digits" ? "1" : "", max: key === "digits" ? "12" : "" });
    input.addEventListener("input", () => {
      const value = parseInt(input.value, 10);
      rules[key] = Number.isFinite(value) ? (key === "digits" ? Math.min(12, Math.max(1, value)) : value) : DEFAULTS[key];
      update();
    });
    return input;
  };
  const check = (key: "regex" | "matchCase", label: string) => {
    const input = h("input", { type: "checkbox" });
    input.addEventListener("change", () => ((rules[key] = input.checked), update()));
    return h("label", { class: "check" }, input, label);
  };
  const letters = h(
    "select",
    {},
    ...(["same", "lower", "upper", "first", "words"] as const).map((v) => h("option", { value: v }, t(`rename.letters.${v}`))),
  );
  letters.addEventListener("change", () => ((rules.letters = letters.value as Rules["letters"]), update()));

  const field = (label: string, control: HTMLElement) => h("label", { class: "field" }, label, control);
  const name = text("name", true);
  const ext = text("ext");
  const masks = h(
    "div",
    { class: "masks" },
    ...(
      [
        ["[N]", t("rename.maskName")],
        ["[N1-3]", t("rename.maskPart")],
        ["[C]", t("rename.maskCounter")],
        ["[D]", t("rename.maskDate")],
        ["[T]", t("rename.maskTime")],
        ["[P]", t("rename.maskFolder")],
      ] as const
    ).map(([mask, label]) =>
      h(
        "button",
        {
          type: "button",
          class: "btn small",
          title: label,
          onclick: () => {
            name.focus();
            document.execCommand("insertText", false, mask);
          },
        },
        `${mask} ${label}`,
      ),
    ),
  );
  const status = h("div", { class: "search-status", role: "status" });
  const list = new VirtualList((i) => {
    const problem = wrong[i];
    const changed = next[i] !== entries[i].name;
    return h(
      "div",
      { class: `rename-row ${problem ? "wrong" : changed ? "changed" : ""}` },
      h("span", {}, entries[i].name),
      h("span", {}, next[i] ?? ""),
      h("span", { class: "problem" }, problem ? t(MESSAGES[problem]) : ""),
    );
  }, "rename-list");

  const undo = h("button", { class: "btn", hidden: !last.length, onclick: () => m.close("undo") }, t("rename.undo"));
  const go = h("button", { class: "btn primary", onclick: () => submit() }, t("verb.rename"));
  const m = modal<"rename" | "undo">({
    title: `${t("rename.title")} — ${itemCount(entries.length)}`,
    className: "full",
    body: h(
      "div",
      { class: "rename" },
      h("div", { class: "row-fields" }, field(t("rename.name"), name), field(t("rename.ext"), ext), field(t("rename.letters"), letters)),
      masks,
      h(
        "div",
        { class: "row-fields" },
        field(t("find.text"), text("find")),
        field(t("find.replaceWith"), text("replace")),
        field(t("rename.start"), number("start")),
        field(t("rename.step"), number("step")),
        field(t("rename.digits"), number("digits")),
      ),
      h("div", { class: "row-fields checks" }, check("matchCase", t("search.case")), check("regex", t("search.regex"))),
      status,
      list.element,
    ),
  });
  m.element.append(h("div", { class: "modal-buttons" }, undo, go, h("button", { class: "btn", onclick: () => m.close(null) }, t("common.cancel"))));
  m.element.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || (e.target as HTMLElement).tagName === "BUTTON") return;
    e.preventDefault();
    submit();
  });

  const update = () => {
    let message = "";
    try {
      next = items.map((item, i) => newName(item, i, rules));
      wrong = problems(entries.map((e) => e.name), next, folder);
    } catch (e) {
      // An unfinished regular expression.
      message = String(e instanceof Error ? e.message : e);
      next = entries.map((e) => e.name);
      wrong = entries.map(() => null);
    }
    const bad = wrong.filter(Boolean).length;
    const changed = next.filter((n, i) => n !== entries[i].name).length;
    go.disabled = !!message || bad > 0 || !changed;
    status.textContent = message || (bad ? t("rename.problems", { n: bad }) : t("rename.summary", { n: changed }));
    status.classList.toggle("warn", !!message || bad > 0);
    list.resize(entries.length);
  };
  const submit = () => !go.disabled && m.close("rename");
  update();

  const answer = await m.result;
  if (!answer) return false;
  if (answer === "undo") {
    await undoRename();
    return true;
  }
  const batch = entries.flatMap((e, i) => (next[i] !== e.name ? [{ path: e.path, name: next[i] }] : []));
  try {
    last = await apply(batch);
  } catch (e) {
    await errorBox(e);
  }
  return true;
}
