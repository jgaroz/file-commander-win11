/** Command palette (Ctrl+P): everything the application does, found by typing a few letters. */
import { modal } from "./dialogs";
import { t } from "./i18n";
import { h } from "./util";

export interface Command {
  label: string;
  /** Its keys, or where it goes. */
  hint?: string;
  run: () => void;
  /** Also shown in the F9 menu. */
  menu?: boolean;
  separator?: boolean;
}

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Lower is better; `null` if some word does not appear. */
function score(command: Command, words: string[]): number | null {
  const label = plain(command.label);
  const all = `${label} ${plain(command.hint ?? "")}`;
  let total = 0;
  for (const word of words) {
    const at = all.indexOf(word);
    if (at < 0) return null;
    const starts = at === 0 || /[^\p{L}\p{N}]/u.test(all[at - 1]);
    total += (starts ? 0 : 100) + (at < label.length ? 0 : 200) + at / 10;
  }
  return total;
}

export async function palette(commands: Command[]) {
  const input = h("input", { type: "text", spellcheck: false, placeholder: t("palette.hint"), "data-autofocus": true });
  const list = h("div", { class: "palette-list", role: "listbox" });
  let found = commands;
  let selected = 0;

  const render = () => {
    const words = plain(input.value).split(/\s+/).filter(Boolean);
    const ranked = commands.map((command) => ({ command, score: score(command, words) })).filter((r) => r.score !== null);
    if (words.length) ranked.sort((a, b) => a.score! - b.score!);
    found = ranked.slice(0, 200).map((r) => r.command);
    selected = 0;
    list.replaceChildren(
      ...found.map((c, i) =>
        h(
          "div",
          { class: "palette-item", role: "option", onclick: () => choose(i), onmousemove: () => select(i, false) },
          h("span", { class: "menu-label" }, c.label),
          h("span", { class: "menu-hint" }, c.hint ?? ""),
        ),
      ),
      found.length ? "" : h("p", {}, t("palette.none")),
    );
    select(0);
  };
  const select = (i: number, scroll = true) => {
    list.children[selected]?.classList.remove("cursor");
    selected = found.length ? (i + found.length) % found.length : 0;
    list.children[selected]?.classList.add("cursor");
    if (scroll) list.children[selected]?.scrollIntoView({ block: "nearest" });
  };
  const choose = (i: number) => found[i] && m.close(found[i]);

  const m = modal<Command>({ title: t("palette.title"), body: h("div", { class: "palette" }, input, list), className: "palette-box" });
  input.addEventListener("input", render);
  m.element.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") select(selected + 1);
    else if (e.key === "ArrowUp") select(selected - 1);
    else if (e.key === "Enter") choose(selected);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  render();
  (await m.result)?.run();
}
