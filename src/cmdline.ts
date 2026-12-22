/** Bottom command line and its output. */
import { listen } from "@tauri-apps/api/event";
import { api, nextId } from "./api";
import { errorBox } from "./dialogs";
import { t } from "./i18n";
import type { Panel } from "./panel";
import { h, load, save } from "./util";

const LIMIT = 200_000;

/** Colours and other terminal codes, which would show up as rubbish. */
const CODES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

export class CommandLine {
  readonly input = h("input", { type: "text", spellcheck: false });
  private prompt = h("span", { class: "prompt" });
  private output = h("pre", { tabIndex: 0 });
  private stop = h("button", { class: "btn small danger", hidden: true });
  private title = h("span");
  private clear = h("button", { class: "btn small" });
  private close = h("button", { class: "btn small" });
  readonly console: HTMLElement;
  readonly bar: HTMLElement;
  private history = load<string[]>("history", []);
  private position = this.history.length;
  private running = 0;
  /** A code cut in half at the end of what has arrived. */
  private rest = "";

  constructor(
    private panel: () => Panel,
    private done: () => void,
  ) {
    this.console = h(
      "div",
      { class: "console", hidden: true },
      h(
        "div",
        { class: "console-head" },
        this.title,
        this.stop,
        this.clear,
        this.close,
      ),
      this.output,
    );
    this.bar = h("div", { class: "cmdline" }, this.prompt, this.input);
    this.stop.addEventListener("click", () => void api.killCommand(this.running));
    this.clear.addEventListener("click", () => (this.output.textContent = ""));
    this.close.addEventListener("click", () => this.toggle(false));
    this.retranslate();

    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.ctrlKey) this.insertName();
      else if (e.key === "Enter") void this.run();
      else if (e.key === "Escape") {
        if (this.input.value) this.input.value = "";
        else this.panel().focus();
      } else if (e.key === "ArrowUp" || (e.key === "ArrowDown" && !e.ctrlKey)) {
        this.position = Math.max(0, Math.min(this.history.length, this.position + (e.key === "ArrowUp" ? -1 : 1)));
        this.input.value = this.history[this.position] ?? "";
      } else return;
      e.preventDefault();
    });
  }

  retranslate() {
    this.input.placeholder = t("cmd.placeholder");
    this.title.textContent = t("cmd.output");
    this.stop.textContent = t("cmd.stop");
    this.clear.textContent = t("cmd.clear");
    this.close.textContent = t("cmd.close");
  }

  async init() {
    await listen<{ id: number; text: string }>("cmd-output", (e) => {
      if (e.payload.id === this.running) this.write(e.payload.text);
    });
    await listen<{ id: number; code: number | null }>("cmd-done", (e) => {
      if (e.payload.id !== this.running) return;
      this.running = 0;
      this.stop.hidden = true;
      if (e.payload.code !== 0) this.write(`${t("cmd.exitCode", { code: e.payload.code ?? "?" })}\n`);
      this.done();
    });
  }

  get busy() {
    return this.running > 0;
  }

  update() {
    this.prompt.textContent = `${this.panel().listing?.display ?? ""}>`;
  }

  toggle(show = this.console.hidden) {
    this.console.hidden = !show;
    if (!show) this.panel().focus();
  }

  private write(text: string) {
    const clean = (this.rest + text).replace(CODES, "");
    const cut = clean.search(/\u001b[^\u001b]{0,40}$/);
    this.rest = cut < 0 ? "" : clean.slice(cut);
    const all = this.output.textContent + (cut < 0 ? clean : clean.slice(0, cut)).replace(/\r+\n/g, "\n").replace(/\r/g, "\n");
    this.output.textContent = all.length > LIMIT ? all.slice(-LIMIT) : all;
    this.output.scrollTop = this.output.scrollHeight;
  }

  /** Ctrl+Enter: copies the name under the cursor to the command line. */
  insertName() {
    const entry = this.panel().entry();
    if (!entry || entry.name === "..") return;
    const name = /[\s&^()[\]{}=;!'+,`~%]/.test(entry.name) ? `"${entry.name}"` : entry.name;
    this.input.value = `${this.input.value}${this.input.value && !this.input.value.endsWith(" ") ? " " : ""}${name} `;
    this.input.focus();
  }

  private async run() {
    const command = this.input.value.trim();
    if (!command) return;
    this.input.value = "";
    this.history = [...this.history.filter((c) => c !== command), command].slice(-100);
    this.position = this.history.length;
    save("history", this.history);
    const panel = this.panel();
    try {
      const cd = command.match(/^(?:cd|chdir)(?:\s+\/d)?(?:\s+|(?=\.|\\))(.+)$/i);
      if (cd || /^[a-z]:$/i.test(command)) {
        const target = await api.resolve(cd ? cd[1] : command, panel.path);
        await panel.go(target);
        return;
      }
      if (/^cls$/i.test(command)) {
        this.output.textContent = "";
        return;
      }
      if (panel.kind !== "local") throw t("cmd.localOnly");
      if (this.running) throw t("cmd.busy");
      this.toggle(true);
      this.write(`\n${panel.path}> ${command}\n`);
      this.running = nextId();
      this.stop.hidden = false;
      await api.runCommand(this.running, panel.path, command);
    } catch (e) {
      this.running = 0;
      this.stop.hidden = true;
      await errorBox(e);
    }
  }
}
