/** The find (and replace) bar of the viewer and the editor. */
import { promptBox } from "./dialogs";
import { t } from "./i18n";
import { h } from "./util";

export interface Searchable {
  text(): string;
  /** Marks the matches and brings the current one into view. */
  show(matches: Match[], current: number): void;
  /** Where the search starts. */
  position(): number;
  /** Only where the text can be changed. */
  replace?(from: number, to: number, text: string): void;
  focus(): void;
}

export type Match = [start: number, end: number];

/** Highlighting more than this helps nobody. */
const MAX_MATCHES = 20_000;

function findAll(text: string, query: string, matchCase: boolean, max = MAX_MATCHES): Match[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "g" : "gi");
  const out: Match[] = [];
  for (const m of text.matchAll(pattern)) {
    if (out.push([m.index, m.index + m[0].length]) >= max) break;
  }
  return out;
}

export class FindBar {
  readonly element: HTMLElement;
  private query = h("input", { type: "text", spellcheck: false, placeholder: t("find.text") });
  private replacement = h("input", { type: "text", spellcheck: false, placeholder: t("find.replaceWith") });
  private matchCase = h("input", { type: "checkbox" });
  private count = h("span", { class: "find-count", role: "status" });
  private matches: Match[] = [];
  private current = -1;

  constructor(private target: Searchable) {
    const button = (label: string, title: string, run: () => void) =>
      h("button", { type: "button", class: "btn small", title, onclick: run }, label);
    this.element = h(
      "div",
      { class: "findbar", hidden: true },
      this.query,
      this.count,
      button("↑", t("find.previous"), () => this.move(-1)),
      button("↓", t("find.next"), () => this.move(1)),
      h("label", { class: "check" }, this.matchCase, t("search.case")),
      ...(target.replace
        ? [
            this.replacement,
            button(t("find.replace"), t("find.replace"), () => this.replaceOne()),
            button(t("find.replaceAll"), t("find.replaceAll"), () => this.replaceAll()),
          ]
        : []),
      button("✕", t("common.close"), () => this.close()),
    );
    this.query.addEventListener("input", () => this.search(target.position()));
    this.matchCase.addEventListener("change", () => this.search(target.position()));
    this.element.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
      else if (e.key === "Enter" && e.target === this.query) this.move(e.shiftKey ? -1 : 1);
      else if (e.key === "Enter" && e.target === this.replacement) this.replaceOne();
      else if (e.key === "Enter") return e.stopPropagation(); // A button: press it, not the dialog's.
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
  }

  get isOpen() {
    return !this.element.hidden;
  }

  open(selected = "") {
    this.element.hidden = false;
    if (selected && !selected.includes("\n")) this.query.value = selected;
    this.query.focus();
    this.query.select();
    if (this.query.value) this.search(this.target.position());
  }

  close() {
    this.element.hidden = true;
    this.matches = [];
    this.target.show([], -1);
    this.target.focus();
  }

  private search(from: number) {
    this.matches = findAll(this.target.text(), this.query.value, this.matchCase.checked);
    const next = this.matches.findIndex(([start]) => start >= from);
    this.current = this.matches.length ? Math.max(0, next) : -1;
    this.paint();
  }

  private paint() {
    const total = this.matches.length;
    this.count.textContent = this.query.value
      ? total
        ? t("find.count", { n: this.current + 1, total: total < MAX_MATCHES ? total : `${total}+` })
        : t("find.none")
      : "";
    this.target.show(this.matches, this.current);
  }

  /** Next or previous match, going round at the ends. */
  move(step: 1 | -1) {
    const here = this.matches[this.current];
    if (!here) return this.search(this.target.position());
    // The text may have changed since the last search.
    this.matches = findAll(this.target.text(), this.query.value, this.matchCase.checked);
    const total = this.matches.length;
    const next = step > 0 ? this.matches.findIndex(([s]) => s > here[0]) : this.matches.findLastIndex(([s]) => s < here[0]);
    this.current = total ? (next >= 0 ? next : step > 0 ? 0 : total - 1) : -1;
    this.paint();
  }

  private replaceOne() {
    const here = this.matches[this.current];
    if (!here) return this.search(this.target.position());
    this.target.replace!(here[0], here[1], this.replacement.value);
    this.search(here[0] + this.replacement.value.length);
  }

  private replaceAll() {
    const text = this.target.text();
    const all = findAll(text, this.query.value, this.matchCase.checked, Infinity);
    if (!all.length) return this.search(0);
    let out = "";
    let from = 0;
    for (const [start, end] of all) {
      out += text.slice(from, start) + this.replacement.value;
      from = end;
    }
    this.target.replace!(0, text.length, out + text.slice(from));
    this.search(0);
    this.count.textContent = t("find.replaced", { n: all.length });
  }
}

/** Asks for a line number and returns where that line starts. */
export async function askLine(text: string): Promise<number | null> {
  let total = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) total++;
  const answer = await promptBox(t("find.goToLine"), t("find.line", { total }), "");
  const line = Math.min(total, Math.max(1, parseInt(answer ?? "", 10)));
  if (!line) return null;
  let start = 0;
  for (let n = 1; n < line; n++) start = text.indexOf("\n", start) + 1;
  return start;
}
