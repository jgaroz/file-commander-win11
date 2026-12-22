import { api, nextId, type Drive, type Entry, type Listing } from "./api";
import { errorBox, popupMenu } from "./dialogs";
import { githubForget, githubSession } from "./github";
import { language, t } from "./i18n";
import { contentCount, formatDate, formatSize, h, icon, iconFor, load, parentOf, save, splitName, wildcard } from "./util";

export type SortKey = "name" | "ext" | "size" | "modified";

interface Tab {
  path: string;
  sort: SortKey;
  desc: boolean;
  back: string[];
  forward: string[];
  title: string;
}

/** What a panel needs from the rest of the application. */
export interface Host {
  activate(panel: Panel): void;
  open(panel: Panel, entry: Entry): void;
  contextMenu(panel: Panel, x: number, y: number): void;
  startDrag(panel: Panel, event: PointerEvent): void;
  changed(panel: Panel): void;
  isCut(path: string): boolean;
  /** A folder was opened. */
  visited(listing: Listing): void;
  /** A connection was closed: no panel may keep showing it. */
  leave(prefix: string): Promise<void>;
  showHidden(): boolean;
  drives(): Drive[];
}

const UP = "..";

/** `superseded`: something else was opened before it arrived. */
type Loaded = "ok" | "failed" | "superseded";

interface Options {
  /** Name to put the cursor on. */
  focus?: string;
  /** Put the cursor where it was the last time. */
  restore?: boolean;
  history?: boolean;
  quiet?: boolean;
  /** Tab to show it in; the current one if missing. */
  tab?: Tab;
}

const home = async () => (await api.places())[0]?.path ?? "C:\\";

/** The next place to try when a folder is gone. */
function above(path: string): string | null {
  const archive = path.match(/^zip:(.*)\|$/)?.[1];
  const up = parentOf(archive ?? path);
  return up && up !== path ? up : null;
}

export class Panel {
  readonly element: HTMLElement;
  private tabs: Tab[];
  private current = 0;

  listing: Listing | null = null;
  /** Visible rows; the first one may be "..". */
  rows: Entry[] = [];
  marked = new Set<string>();
  cursor = 0;
  private anchor = 0;
  private filter = "";
  private sizes = new Map<string, number>();
  /** Sizes of all the folders are known: show how much of the total each item takes. */
  private shares = false;
  private measuring = new Set<number>();
  /** Where the cursor was in each folder. */
  private places = new Map<string, string>();
  private editing = false;
  private nextCheck = 0;
  /** How long the last check took, in milliseconds. */
  private lastCheck = 0;
  private request = 0;
  /** The request that is taking the panel somewhere else, if there is one. */
  private navigating = 0;
  private typed = "";
  private typedAt = 0;

  private driveBar = h("div", { class: "drives" });
  private tabBar = h("div", { class: "tabs" });
  private pathBar = h("div", { class: "pathbar" });
  private header = h("div", { class: "columns header" });
  private spacer = h("div", { class: "spacer" });
  private list = h("div", { class: "list", tabIndex: 0, role: "listbox" });
  private status = h("div", { class: "status" });
  private filterInput = h("input", { type: "text", spellcheck: false });
  private filterLabel = h("span");
  private filterBar = h("div", { class: "filterbar", hidden: true });

  constructor(
    readonly side: "left" | "right",
    private host: Host,
  ) {
    const saved = load<{ tabs: Tab[]; current: number } | null>(`tabs.${side}`, null);
    // Connections do not outlive the application, and their numbers are reused.
    const valid = (saved?.tabs ?? []).filter((tab) => !tab.path.startsWith("remote:"));
    this.current = Math.max(0, valid.indexOf(saved?.tabs?.[saved.current] as Tab));
    this.tabs = valid.length ? valid.map((tab) => ({ ...tab, back: [], forward: [] })) : [this.newTab("")];

    this.filterBar.append(
      this.filterLabel,
      this.filterInput,
      h("button", { class: "btn small", onclick: () => this.closeFilter() }, "✕"),
    );
    this.filterInput.addEventListener("input", () => {
      this.filter = this.filterInput.value;
      this.rebuild(this.entry()?.name);
    });
    this.filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.closeFilter();
      if (e.key === "Enter" || e.key === "ArrowDown") this.focus();
      if (e.key === "Escape" || e.key === "Enter") e.preventDefault();
      e.stopPropagation();
    });

    this.list.append(this.spacer);
    this.list.addEventListener("scroll", () => this.draw());
    this.list.addEventListener("pointerdown", (e) => this.pointerDown(e));
    this.list.addEventListener("dblclick", (e) => {
      const entry = this.rows[this.rowAt(e)];
      if (entry) this.host.open(this, entry);
    });
    this.list.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const i = this.rowAt(e);
      if (i >= 0 && !this.marked.has(this.rows[i].path)) {
        this.marked.clear();
        this.setCursor(i);
      }
      this.host.contextMenu(this, e.clientX, e.clientY);
    });
    new ResizeObserver(() => this.draw()).observe(this.list);

    this.element = h(
      "section",
      { class: "panel", onpointerdown: () => this.host.activate(this) },
      this.driveBar,
      this.tabBar,
      this.pathBar,
      this.header,
      this.list,
      this.filterBar,
      this.status,
    );
    this.translateFilter();
  }

  private translateFilter() {
    this.filterLabel.textContent = t("panel.filter");
    this.filterInput.placeholder = t("panel.filterHint");
  }

  /** Redraws every piece of the panel after the language changes. */
  retranslate() {
    this.translateFilter();
    this.rebuild(this.entry()?.name);
    this.renderChrome();
  }

  // ---------- navigation ----------

  private newTab(path: string): Tab {
    return { path, sort: "name", desc: false, back: [], forward: [], title: "" };
  }

  get tab() {
    return this.tabs[this.current];
  }

  get path() {
    return this.listing?.path ?? this.tab.path;
  }

  /** As the path bar shows it. */
  get display() {
    return this.listing?.display ?? this.tab.path;
  }

  get kind(): Listing["kind"] {
    return (this.path.match(/^(zip|remote|github):/)?.[1] as Listing["kind"]) ?? "local";
  }

  private persist() {
    save(`tabs.${this.side}`, { tabs: this.tabs, current: this.current });
  }

  /** Loads a folder. Returns `false` (and keeps the current one) on failure. */
  async go(path: string, options: Options = {}): Promise<boolean> {
    return (await this.open(path, options)) === "ok";
  }

  /** The current folder, tab and rows only change once the new ones have arrived. */
  private async open(path: string, options: Options = {}): Promise<Loaded> {
    const request = ++this.request;
    const tab = options.tab ?? this.tab;
    if (tab !== this.tab || path !== this.listing?.path) this.navigating = request;
    this.element.classList.add("loading");
    let listing: Listing | null = null;
    let error: unknown;
    try {
      listing = await api.list(path);
    } catch (e) {
      error = e;
    }
    if (request !== this.request) return "superseded";
    this.navigating = 0;
    this.element.classList.remove("loading");
    if (!listing) {
      if (!options.quiet) await errorBox(error);
      return "failed";
    }
    if (!this.tabs.includes(tab)) return "superseded";

    const old = this.listing;
    const under = this.entry()?.name;
    const anchor = this.rows[this.anchor]?.name;
    if (old && under) this.places.set(old.path, under);
    const switched = tab !== this.tab;
    const same = !switched && old?.path === listing.path;
    this.current = this.tabs.indexOf(tab);
    if (same) {
      const before = new Map(old.entries.map((e) => [e.path, e.modified]));
      for (const e of listing.entries) if (before.get(e.path) !== e.modified) this.sizes.delete(e.path);
    } else {
      if (!switched && options.history !== false && old) {
        tab.back.push(old.path);
        tab.forward = [];
      }
      this.stopMeasuring();
      this.marked.clear();
      this.sizes.clear();
      this.shares = false;
      this.filter = "";
      this.filterInput.value = "";
      this.filterBar.hidden = true;
      this.cursor = 0;
    }
    this.listing = listing;
    tab.path = listing.path;
    const parts = listing.display.replace(/[\\/]+$/, "").split(/[\\/]/);
    tab.title = listing.path === "github:" ? "GitHub" : parts[parts.length - 1] || listing.display;
    this.persist();
    const present = new Set(listing.entries.map((e) => e.path));
    for (const p of this.marked) if (!present.has(p)) this.marked.delete(p);

    const top = this.list.scrollTop;
    const focus = options.focus ?? (same ? under : options.restore ? this.places.get(listing.path) : undefined);
    this.rebuild(focus);
    // A refresh must not move what the user is looking at.
    if (same) this.anchor = Math.max(0, this.rows.findIndex((e) => e.name === anchor));
    if (same && options.focus === undefined) this.list.scrollTop = top;
    else if (!same && focus === undefined) this.list.scrollTop = 0;
    this.renderChrome();
    if (!same) this.host.visited(listing);
    // Folders that changed lost their size: measure them again if all have one.
    if (this.shares && !this.measuring.size) {
      const show = () => (this.draw(), this.renderStatus());
      for (const e of this.rows) {
        if (e.isDir && !e.isLink && e.name !== UP && !this.sizes.has(e.path)) void this.measure(e).then(show, () => {});
      }
    }
    return "ok";
  }

  async refresh(focus?: string) {
    const from = this.listing;
    // On its way somewhere else: what arrives will be up to date.
    if (!from || this.navigating) return;
    const state = await this.open(from.path, { focus, history: false, quiet: true });
    if (state !== "failed") return;
    // The folder is gone: show the nearest one that still exists.
    if (this.kind === "remote" || this.kind === "github") {
      // Or the server does not answer, and trying each level would take long.
      await this.open(from.parent ?? from.path, { history: false });
      return;
    }
    for (let path = from.parent; path; path = above(path)) {
      if ((await this.open(path, { history: false, quiet: true })) !== "failed") return;
    }
    await this.open(await home(), { history: false, quiet: true });
  }

  /** Notices what other programs change in the folder. */
  async checkChanges() {
    const listing = this.listing;
    if (!listing || Date.now() < this.nextCheck || this.element.classList.contains("loading")) return;
    this.nextCheck = Infinity;
    const start = performance.now();
    const stamp = await api.folderStamp(listing.path).catch(() => "");
    // The longer it takes, the less often it is asked. A single slow answer does not count:
    // it says that the computer was busy, not that the folder is slow.
    const took = performance.now() - start;
    this.nextCheck = Date.now() + Math.max(1500, Math.min(took, this.lastCheck) * 20);
    this.lastCheck = took;
    if (this.listing === listing && stamp !== listing.stamp) await this.refresh();
  }

  async up() {
    const from = this.listing;
    if (!from?.parent) return;
    // When leaving a folder, the cursor stays on it.
    const parts = from.path.replace(/[\\/|]+$/, "").split(/[\\/|]|^github:/);
    await this.go(from.parent, { focus: parts[parts.length - 1] });
  }

  async history(direction: "back" | "forward") {
    const tab = this.tab;
    const from = tab[direction];
    const target = from[from.length - 1];
    if (!target || !this.listing) return;
    const here = this.listing.path;
    const state = await this.open(target, { history: false, restore: true });
    if (state !== "superseded") from.pop();
    if (state === "ok") tab[direction === "back" ? "forward" : "back"].push(here);
    this.renderChrome();
  }

  // ---------- tabs ----------

  async addTab(path = this.path) {
    const tab = { ...this.newTab(path), sort: this.tab.sort, desc: this.tab.desc };
    this.tabs.splice(this.current + 1, 0, tab);
    if ((await this.open(path, { tab, history: false })) !== "ok") this.dropTab(tab);
  }

  async selectTab(i: number) {
    const tab = this.tabs[(i + this.tabs.length) % this.tabs.length];
    if (tab !== this.tab || !this.listing) await this.open(tab.path, { tab, history: false, restore: true });
  }

  async closeTab(i = this.current) {
    const tab = this.tabs[i];
    if (this.tabs.length < 2 || !tab) return;
    if (tab === this.tab) {
      const next = this.tabs[i + 1] ?? this.tabs[i - 1];
      let state = await this.open(next.path, { tab: next, history: false, restore: true, quiet: true });
      if (state === "failed") state = await this.open(await home(), { tab: next, history: false, quiet: true });
      if (state !== "ok") return;
    }
    this.dropTab(tab);
  }

  private dropTab(tab: Tab) {
    const shown = this.tab;
    this.tabs = this.tabs.filter((other) => other !== tab);
    this.current = Math.max(0, this.tabs.indexOf(shown));
    this.persist();
    this.renderChrome();
  }

  // ---------- filter, sorting and selection ----------

  openFilter() {
    this.filterBar.hidden = false;
    this.filterInput.focus();
    this.filterInput.select();
  }

  closeFilter() {
    this.filterBar.hidden = true;
    this.filter = "";
    this.filterInput.value = "";
    this.rebuild(this.entry()?.name);
    this.focus();
  }

  sortBy(key: SortKey) {
    const tab = this.tab;
    tab.desc = tab.sort === key ? !tab.desc : key === "size" || key === "modified";
    tab.sort = key;
    this.persist();
    this.rebuild(this.entry()?.name);
    this.renderChrome();
  }

  rebuild(focusName?: string) {
    const listing = this.listing;
    if (!listing) return;
    const { sort, desc } = this.tab;
    const match = wildcard(this.filter);
    const collator = new Intl.Collator(language(), { numeric: true, sensitivity: "base" });
    const size = (e: Entry) => (e.isDir ? (this.sizes.get(e.path) ?? 0) : e.size);
    const visible = listing.entries
      .filter((e) => (this.host.showHidden() || !(e.hidden || e.system)) && match(e.name))
      .sort((a, b) => {
        if (a.isDir !== b.isDir && !(this.shares && sort === "size")) return a.isDir ? -1 : 1;
        let r = 0;
        if (sort === "size") r = size(a) - size(b);
        else if (sort === "modified") r = a.modified - b.modified;
        else if (sort === "ext") r = collator.compare(splitName(a.name, a.isDir)[1], splitName(b.name, b.isDir)[1]);
        r = r || collator.compare(a.name, b.name);
        return desc ? -r : r;
      });
    if (listing.parent) {
      visible.unshift({
        name: UP,
        path: listing.parent,
        size: 0,
        modified: 0,
        isDir: true,
        hidden: false,
        system: false,
        readonly: false,
        isLink: false,
        offline: false,
      });
    }
    this.rows = visible;
    const i = focusName === undefined ? -1 : this.rows.findIndex((e) => e.name === focusName);
    this.setCursor(i >= 0 ? i : this.cursor);
  }

  entry(): Entry | undefined {
    return this.rows[this.cursor];
  }

  /** Items a command acts on: the selected ones, or the one under the cursor. */
  targets(): Entry[] {
    const marked = this.rows.filter((e) => e.name !== UP && this.marked.has(e.path));
    if (marked.length) return marked;
    const e = this.entry();
    return e && e.name !== UP ? [e] : [];
  }

  setCursor(i: number, keepAnchor = false) {
    this.cursor = Math.max(0, Math.min(i, this.rows.length - 1));
    if (!keepAnchor) this.anchor = this.cursor;
    const height = this.rowHeight();
    const top = this.cursor * height;
    const view = this.list.clientHeight;
    this.spacer.style.height = `${this.rows.length * height}px`;
    if (top < this.list.scrollTop) this.list.scrollTop = top;
    else if (view && top + height > this.list.scrollTop + view) this.list.scrollTop = top + height - view;
    this.draw();
    this.renderStatus();
    this.host.changed(this);
  }

  private mark(e: Entry | undefined, on?: boolean) {
    if (!e || e.name === UP) return;
    if (on ?? !this.marked.has(e.path)) this.marked.add(e.path);
    else this.marked.delete(e.path);
  }

  private markRange(from: number, to: number) {
    this.marked.clear();
    for (let i = Math.min(from, to); i <= Math.max(from, to); i++) this.mark(this.rows[i], true);
  }

  markNames(names: string[]) {
    const wanted = new Set(names);
    this.marked = new Set((this.listing?.entries ?? []).filter((e) => wanted.has(e.name)).map((e) => e.path));
    this.draw();
    this.renderStatus();
  }

  /** How many of the visible items are selected. */
  countMarked() {
    return this.rows.filter((e) => e.name !== UP && this.marked.has(e.path)).length;
  }

  markPattern(pattern: string, on: boolean) {
    const match = wildcard(pattern);
    for (const e of this.rows) if (!e.isDir && match(e.name)) this.mark(e, on);
    this.draw();
    this.renderStatus();
  }

  markAll() {
    for (const e of this.rows) this.mark(e, true);
    this.draw();
    this.renderStatus();
  }

  invert() {
    for (const e of this.rows) if (!e.isDir) this.mark(e);
    this.draw();
    this.renderStatus();
  }

  clearMarks() {
    this.marked.clear();
    this.draw();
    this.renderStatus();
  }

  private async measure(e: Entry) {
    const id = nextId();
    this.measuring.add(id);
    try {
      const total = await api.measure(id, e.path);
      if (total) this.sizes.set(e.path, total.size);
    } finally {
      this.measuring.delete(id);
    }
  }

  private stopMeasuring() {
    for (const id of this.measuring) void api.cancelJob(id);
  }

  async computeSize(e: Entry) {
    if (!e.isDir || e.name === UP) return;
    try {
      await this.measure(e);
    } catch (err) {
      await errorBox(err);
    }
    this.draw();
    this.renderStatus();
  }

  /** Measures every folder and sorts by size, to see what takes up the space. */
  async measureAll() {
    const path = this.listing?.path;
    if (!path) return;
    const pending = this.rows.filter((e) => e.isDir && !e.isLink && e.name !== UP);
    const total = pending.length;
    const here = () => this.listing?.path === path;
    const work = async () => {
      for (let e = pending.shift(); e && here(); e = pending.shift()) {
        this.status.replaceChildren(h("span", {}, t("panel.measuring", { n: total - pending.length, total, name: e.name })));
        await this.measure(e).catch(() => {});
        if (here()) this.draw();
      }
    };
    await Promise.all([work(), work(), work()]);
    if (!here()) return;
    this.shares = true;
    Object.assign(this.tab, { sort: "size", desc: true });
    this.persist();
    this.rebuild();
    this.setCursor(0);
    this.renderChrome();
  }

  /** Movement and selection keys. Returns `true` if the key was used. */
  handleKey(e: KeyboardEvent): boolean {
    const page = Math.max(1, Math.floor(this.list.clientHeight / this.rowHeight()) - 1);
    const moves: Record<string, number> = {
      ArrowUp: this.cursor - 1,
      ArrowDown: this.cursor + 1,
      PageUp: this.cursor - page,
      PageDown: this.cursor + page,
      Home: 0,
      End: this.rows.length - 1,
    };
    if (e.key in moves && !e.ctrlKey && !e.altKey) {
      const to = Math.max(0, Math.min(moves[e.key], this.rows.length - 1));
      if (e.shiftKey) {
        this.markRange(this.anchor, to);
        this.setCursor(to, true);
      } else this.setCursor(to);
      return true;
    }
    if (e.key === "Insert" && !e.ctrlKey) {
      this.mark(this.entry());
      this.setCursor(this.cursor + 1);
      return true;
    }
    if (e.key === " " && !e.ctrlKey && (!this.typed || Date.now() - this.typedAt > 1000)) {
      const entry = this.entry();
      this.mark(entry);
      this.draw();
      this.renderStatus();
      if (entry) void this.computeSize(entry);
      return true;
    }
    // Quick search: typing jumps to the first name starting that way.
    if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      this.typed = Date.now() - this.typedAt > 1000 ? e.key : this.typed + e.key;
      this.typedAt = Date.now();
      const prefix = this.typed.toLocaleLowerCase();
      const start = this.typed.length > 1 ? this.cursor : this.cursor + 1;
      for (let n = 0; n < this.rows.length; n++) {
        const i = (start + n) % this.rows.length;
        if (this.rows[i].name !== UP && this.rows[i].name.toLocaleLowerCase().startsWith(prefix)) {
          this.setCursor(i);
          break;
        }
      }
      return true;
    }
    return false;
  }

  private rowAt(e: MouseEvent): number {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".row");
    return row ? Number(row.dataset.index) : -1;
  }

  private pointerDown(e: PointerEvent) {
    this.host.activate(this);
    this.focus();
    const i = this.rowAt(e);
    if (i < 0) return;
    const entry = this.rows[i];
    if (e.button !== 0) return;
    if (e.ctrlKey) {
      // As in Windows: the first Ctrl+click keeps what was already chosen.
      if (!this.marked.size && i !== this.cursor) this.mark(this.entry(), true);
      this.mark(entry);
      this.setCursor(i);
    } else if (e.shiftKey) {
      this.markRange(this.anchor, i);
      this.setCursor(i, true);
    } else {
      const wasMarked = this.marked.has(entry.path);
      if (!wasMarked) this.marked.clear();
      this.setCursor(i);
      if (entry.name !== UP) this.host.startDrag(this, e);
    }
    e.preventDefault();
  }

  focus() {
    this.list.focus({ preventScroll: true });
  }

  // ---------- rendering ----------

  private rowHeight() {
    return parseFloat(getComputedStyle(this.list).getPropertyValue("--row-h")) || 28;
  }

  /** Only visible rows are created: some folders hold thousands of files. */
  draw() {
    const height = this.rowHeight();
    this.spacer.style.height = `${this.rows.length * height}px`;
    const first = Math.max(0, Math.floor(this.list.scrollTop / height) - 5);
    const last = Math.min(this.rows.length, first + Math.ceil((this.list.clientHeight || 600) / height) + 12);
    const nodes: HTMLElement[] = [];
    const taken = (e: Entry) => (e.isDir ? (this.sizes.get(e.path) ?? 0) : e.size);
    const largest = this.shares ? Math.max(1, ...this.rows.map(taken)) : 0;
    for (let i = first; i < last; i++) {
      const e = this.rows[i];
      const up = e.name === UP;
      const [stem, ext] = up ? [UP, ""] : splitName(e.name, e.isDir);
      const size = up ? "" : e.isDir ? this.sizes.has(e.path) ? formatSize(this.sizes.get(e.path)!) : "<DIR>" : formatSize(e.size);
      const classes = [
        "row columns",
        e.isDir ? "dir" : "file",
        i === this.cursor && "cursor",
        this.marked.has(e.path) && !up && "marked",
        (e.hidden || e.system) && "dim",
        this.host.isCut(e.path) && "cut",
      ];
      const row = h(
        "div",
        { class: classes.filter(Boolean).join(" "), role: "option", title: up ? "" : e.name },
        h(
          "span",
          { class: "name" },
          icon(up ? "up" : e.isDir ? "folder" : iconFor(e.name)),
          h("span", { class: "label" }, stem),
          e.isLink ? h("span", { class: "link-mark" }, "↗") : null,
          e.offline ? h("span", { class: "link-mark", title: t("quick.offline") }, "☁") : null,
        ),
        h("span", { class: "ext" }, ext),
        largest && !up
          ? h("span", { class: "size share", style: `--share: ${(taken(e) / largest) * 100}%` }, size)
          : h("span", { class: "size" }, size),
        h("span", { class: "date" }, formatDate(e.modified)),
      );
      row.dataset.index = String(i);
      if (e.isDir) row.dataset.drop = e.path;
      row.style.top = `${i * height}px`;
      nodes.push(row);
    }
    this.spacer.replaceChildren(...nodes);
  }

  renderChrome() {
    const listing = this.listing;
    if (!listing) return;
    this.list.dataset.drop = listing.path;

    const drives = this.host.drives();
    const github = h(
      "button",
      {
        class: `drive github ${listing.kind === "github" ? "active" : ""}`,
        title: t("github.driveHint"),
        onclick: () => void this.openGithub(),
      },
      icon("repo"),
      "GitHub",
    );
    github.dataset.drop = "github:";
    this.driveBar.replaceChildren(
      ...drives.map((d) => {
        const active = listing.kind === "local" && listing.path.toUpperCase().startsWith(d.path.toUpperCase());
        const info = d.total ? ` — ${t("panel.driveSpace", { free: formatSize(d.free), total: formatSize(d.total) })}` : "";
        const button = h(
          "button",
          {
            class: `drive ${active ? "active" : ""}`,
            title: `${d.label || d.letter + ":"}${info}`,
            onclick: () => void this.go(d.path).then(() => this.focus()),
          },
          icon(d.kind === "removable" || d.kind === "cdrom" ? "usb" : d.kind === "network" ? "net" : "drive"),
          d.letter,
        );
        button.dataset.drop = d.path;
        return button;
      }),
      github,
    );

    this.tabBar.replaceChildren(
      ...this.tabs.map((item, i) => {
        const tab = h(
          "div",
          {
            class: `tab ${i === this.current ? "active" : ""}`,
            title: item.path,
            onclick: () => void this.selectTab(i),
            onauxclick: (e: MouseEvent) => e.button === 1 && void this.closeTab(i),
          },
          h("span", {}, item.title || "…"),
          this.tabs.length > 1
            ? h(
                "button",
                {
                  title: t("panel.closeTab"),
                  onclick: (e: Event) => {
                    e.stopPropagation();
                    void this.closeTab(i);
                  },
                },
                "✕",
              )
            : null,
        );
        tab.dataset.drop = item.path;
        return tab;
      }),
      h("button", { class: "tab-add", title: t("panel.newTab"), onclick: () => void this.addTab() }, "+"),
    );

    // What is being typed there is not thrown away.
    if (!this.editing) this.renderPath(listing);

    const column = (key: SortKey, label: string, cls: string) =>
      h(
        "button",
        { class: cls, onclick: () => this.sortBy(key) },
        label + (this.tab.sort === key ? (this.tab.desc ? " ▼" : " ▲") : ""),
      );
    this.header.replaceChildren(
      column("name", t("panel.name"), "name"),
      column("ext", t("panel.ext"), "ext"),
      column("size", t("panel.size"), "size"),
      column("modified", t("panel.modified"), "date"),
    );
    this.renderStatus();
  }

  private renderPath(listing: Listing) {
    this.pathBar.replaceChildren(
      h("button", { class: "btn small", title: t("panel.back"), disabled: !this.tab.back.length, onclick: () => void this.history("back") }, "←"),
      h("button", { class: "btn small", title: t("panel.up"), disabled: !listing.parent, onclick: () => void this.up() }, "↑"),
      h("span", { class: "path", title: t("panel.typePath"), onclick: () => this.editPath() }, listing.display),
      listing.kind === "remote"
        ? h("button", { class: "btn small", onclick: () => void this.disconnect() }, t("panel.disconnect"))
        : h("button", { class: "btn small", title: t("panel.refresh"), onclick: () => void this.reload() }, "⟳"),
      listing.kind === "github"
        ? h("button", { class: "btn small", onclick: () => void this.disconnectGithub() }, t("panel.disconnect"))
        : "",
    );
  }

  /** Explicit refresh: also forgets what was cached about this location. */
  async reload() {
    if (this.listing) await api.refreshLocation(this.listing.path).catch(errorBox);
    this.sizes.clear();
    await this.refresh();
  }

  /** Opens the list of repositories, asking for a token the first time. */
  async openGithub() {
    if (await githubSession()) await this.go("github:");
    this.focus();
  }

  /** Leaves whatever starts with `prefix`, also in the other tabs. */
  async leave(prefix: string) {
    const inside = (path: string) => path.startsWith(prefix);
    if (inside(this.path)) await this.go(await home());
    for (const tab of this.tabs) {
      tab.back = tab.back.filter((path) => !inside(path));
      tab.forward = tab.forward.filter((path) => !inside(path));
    }
    for (const tab of this.tabs.filter((tab) => tab !== this.tab && inside(tab.path))) this.dropTab(tab);
    this.renderChrome();
  }

  private async disconnectGithub() {
    if (!(await githubForget())) return;
    await this.host.leave("github:");
    this.focus();
  }

  private async disconnect() {
    const path = this.path;
    await this.host.leave(path.slice(0, path.indexOf("|") + 1));
    await api.disconnect(path).catch(errorBox);
    this.focus();
  }

  editPath() {
    const listing = this.listing;
    if (!listing) return;
    const input = h("input", { type: "text", class: "path", value: listing.display, spellcheck: false });
    const finish = () => {
      this.editing = false;
      this.renderPath(this.listing ?? listing);
    };
    const cancel = () => {
      finish();
      this.focus();
    };
    input.addEventListener("keydown", async (e) => {
      e.stopPropagation();
      if (e.key === "Escape") cancel();
      if (e.key !== "Enter") return;
      try {
        const target = await api.resolve(input.value, listing.path);
        if (await this.go(target)) cancel();
      } catch (err) {
        await errorBox(err);
      }
    });
    input.addEventListener("blur", () => input.isConnected && finish());
    this.editing = true;
    this.pathBar.querySelector(".path")?.replaceWith(input);
    input.select();
    input.focus();
  }

  renderStatus() {
    const listing = this.listing;
    if (!listing) return;
    const items = this.rows.filter((e) => e.name !== UP);
    const marked = items.filter((e) => this.marked.has(e.path));
    const bytes = (list: Entry[]) => list.reduce((n, e) => n + (e.isDir ? (this.sizes.get(e.path) ?? 0) : e.size), 0);
    const dirs = items.filter((e) => e.isDir).length;
    const summary = marked.length
      ? t("panel.selected", { n: marked.length, total: items.length, size: formatSize(bytes(marked)) })
      : `${contentCount(dirs, items.length - dirs)} · ${formatSize(bytes(items))}`;
    this.status.replaceChildren(
      h("span", { class: marked.length ? "has-marks" : "" }, summary + (this.filter ? t("panel.filtered") : "")),
      h("span", {}, listing.free === null ? "" : t("panel.free", { size: formatSize(listing.free) })),
    );
  }

  /** Drive menu (Alt+F1 / Alt+F2). */
  driveMenu(extra: { label: string; run: () => void }[]) {
    const r = this.driveBar.getBoundingClientRect();
    popupMenu(r.left + 8, r.bottom, [
      ...this.host.drives().map((d) => ({
        label: `${d.letter}:  ${d.label}`,
        hint: d.total ? t("panel.free", { size: formatSize(d.free) }) : "",
        icon: icon("drive"),
        run: () => void this.go(d.path),
      })),
      { label: "GitHub", hint: "", icon: icon("repo"), run: () => void this.openGithub() },
      { label: "", separator: true },
      ...extra,
    ]);
  }
}
