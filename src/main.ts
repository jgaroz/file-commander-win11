import "./styles.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, type Drive, type Entry, type Place } from "./api";
import * as actions from "./actions";
import { CommandLine } from "./cmdline";
import { connectDialog } from "./connect";
import { alertBox, confirmBox, errorBox, modalOpen, popupMenu, promptBox } from "./dialogs";
import { initExternalDrop, startDrag } from "./dnd";
import { offerCopies, pendingCopies, watchCopies } from "./edits";
import { language, LANGUAGES, setLanguage, t, type Key, type Lang } from "./i18n";
import { initJobs, jobsRunning, jobTray } from "./jobs";
import { canUndoRename, multiRename, undoRename } from "./multirename";
import { palette, type Command } from "./palette";
import { Panel, type Host } from "./panel";
import { properties } from "./properties";
import { QuickView } from "./quickview";
import { searchDialog } from "./search";
import { compareFolders, synchronize } from "./sync";
import { h, icon, isArchive, isZip, load, parentOf, save, type IconName } from "./util";
import { edit, unsavedEdits, view } from "./viewer";

let drives: Drive[] = [];
let places: Place[] = [];
let showHidden = load("hidden", false);
let theme = load<"win11" | "norton">("theme", "win11");
let active: Panel;

const host: Host = {
  activate: (p) => setActive(p),
  open: (p, e) => void openEntry(p, e),
  contextMenu: (p, x, y) => contextMenu(p, x, y),
  startDrag,
  changed: (p) => {
    if (p !== active) return;
    commandLine?.update();
    quick?.update(p);
  },
  visited: (listing) => {
    // The number of a connection means nothing the next time.
    if (listing.kind === "remote") return;
    const visit = { path: listing.path, display: listing.display };
    save("recent", [visit, ...recentFolders().filter((r) => r.path !== visit.path)].slice(0, 40));
  },
  isCut: (path) => actions.cutPaths.has(path),
  leave: async (prefix) => {
    await Promise.all(panels.map((p) => p.leave(prefix)));
  },
  showHidden: () => showHidden,
  drives: () => drives,
};

const recentFolders = () => load<{ path: string; display: string }[]>("recent", []);

let commandLine: CommandLine;
let quick: QuickView;
const left = new Panel("left", host);
const right = new Panel("right", host);
const panels = [left, right];
active = left;
quick = new QuickView();
commandLine = new CommandLine(
  () => active,
  () => void refreshAll(),
);
const other = (p: Panel = active) => (p === left ? right : left);

function setActive(p: Panel) {
  if (active === p && p.element.classList.contains("active")) return;
  active = p;
  for (const x of panels) x.element.classList.toggle("active", x === p);
  commandLine.update();
  layout();
}

/** With the quick view open, it takes the place of the panel that is not active. */
function layout() {
  for (const x of panels) x.element.hidden = quick.visible && x !== active;
  quick.element.style.order = active === left ? "1" : "-1";
  quick.update(active);
}

function toggleQuickView() {
  quick.toggle(!quick.visible, active);
  layout();
  renderToolbar();
  active.focus();
}

async function refreshAll() {
  await Promise.all(panels.map((p) => p.refresh()));
}

async function refreshDrives() {
  drives = await api.drives();
  panels.forEach((p) => p.renderChrome());
}

const RUNNABLE = /\.(exe|com|scr|msi|msix|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|lnk|url|reg|cpl|jar|pif)$/i;

async function openEntry(panel: Panel, entry: Entry) {
  if (entry.name === "..") return panel.up();
  if (entry.isDir) return void panel.go(entry.path);
  if (isZip(entry.name) && panel.kind === "local") return void panel.go(`zip:${entry.path}|`);
  // A program coming from a ZIP or a server is never run without asking.
  if (panel.kind !== "local" && RUNNABLE.test(entry.name)) {
    const message = t(panel.kind === "zip" ? "run.fromZip" : "run.fromServer", { name: entry.name });
    if (!(await confirmBox(t("run.title"), message, t("run.run"), true))) return;
  }
  try {
    if (await api.openFile(entry.path)) watchCopies();
  } catch (e) {
    await errorBox(e);
  }
}

const fileAtCursor = () => {
  const e = active.entry();
  return e && !e.isDir ? e : null;
};

const editPath = async (path: string) => {
  await edit(path);
  await refreshAll();
};

function viewCursor() {
  const e = active.entry();
  if (e?.isDir) void active.computeSize(e);
  else if (e) void view(e.path, editPath);
}

function editCursor() {
  const e = fileAtCursor();
  if (e) void editPath(e.path);
}

// ---------- favorites ----------

interface Favorite {
  name: string;
  path: string;
}

function favoritesMenu(x: number, y: number) {
  const favorites = load<Favorite[]>("favorites", []);
  const panel = active;
  const current = { path: panel.path, kind: panel.kind };
  const saved = favorites.some((f) => f.path === current.path);
  popupMenu(x, y, [
    ...places.map((p) => ({ label: t(`place.${p.id}`), icon: icon("folder"), run: () => void panel.go(p.path) })),
    favorites.length ? { label: "", separator: true } : null,
    ...favorites.map((f) => ({ label: f.name, hint: f.path, icon: icon("star"), run: () => void panel.go(f.path) })),
    { label: "", separator: true },
    current.kind === "remote"
      ? null
      : saved
        ? {
            label: t("favorites.remove"),
            run: () => save("favorites", favorites.filter((f) => f.path !== current.path)),
          }
        : {
            label: t("favorites.add"),
            icon: icon("star"),
            run: async () => {
              const name = await promptBox(t("favorites.title"), t("actions.fileName"), panel.tab.title);
              if (name) save("favorites", [...favorites, { name, path: current.path }]);
            },
          },
  ]);
}

// ---------- other commands ----------

function search() {
  const panel = active;
  void searchDialog(panel.path, panel.display, {
    reveal: (entry) => void panel.go(parentOf(entry.path), { focus: entry.name }).then(() => panel.focus()),
    view: (e) => void view(e.path, editPath),
    edit: (e) => void editPath(e.path),
  });
}

const compare = () => compareFolders(left, right, refreshAll);
const sync = () => synchronize(left, right, refreshAll);

async function renameMany() {
  const panel = active;
  if (panel.path === "github:") return void actions.rename();
  const entries = panel.targets();
  if (!entries.length) return;
  const names = panel.listing!.entries.map((e) => e.name);
  if (await multiRename(entries, names, panel.tab.title)) {
    panel.clearMarks();
    await refreshAll();
  }
}

async function showProperties() {
  const entries = active.targets();
  if (entries.length && (await properties(entries))) await refreshAll();
}

const connect = () => {
  const panel = active;
  void connectDialog(async (path, start) => {
    // If the start folder no longer exists, stay connected at the default one.
    if (!start || !(await panel.go(start))) await panel.go(path);
    panel.focus();
  });
};

async function selectPattern(on: boolean) {
  const pattern = await promptBox(t(on ? "select.group" : "select.ungroup"), t("select.pattern"), "*.*");
  if (pattern) active.markPattern(pattern === "*.*" ? "*" : pattern, on);
}

function toggleHidden() {
  showHidden = !showHidden;
  save("hidden", showHidden);
  panels.forEach((p) => p.rebuild(p.entry()?.name));
  renderToolbar();
}

function setTheme(next: "win11" | "norton") {
  theme = next;
  save("theme", theme);
  document.documentElement.dataset.theme = theme;
  panels.forEach((p) => p.draw());
}

async function swapPanels() {
  const [a, b] = [left.path, right.path];
  await Promise.all([left.go(b), right.go(a)]);
}

function terminal() {
  if (active.kind !== "local") return void errorBox(t("terminal.localOnly"));
  void api.openTerminal(active.path).catch(errorBox);
}

function contextMenu(panel: Panel, x: number, y: number) {
  setActive(panel);
  const targets = panel.targets();
  const entry = panel.entry();
  const has = targets.length > 0;
  popupMenu(x, y, [
    entry ? { label: t("verb.open"), hint: t("menu.enter"), run: () => void openEntry(panel, entry) } : null,
    entry?.isDir && entry.name !== ".." ? { label: t("menu.openInTab"), run: () => void panel.addTab(entry.path) } : null,
    entry?.isDir && entry.name !== ".." ? { label: t("menu.openInOther"), run: () => void other(panel).go(entry.path) } : null,
    fileAtCursor() ? { label: t("verb.view"), hint: "F3", run: viewCursor } : null,
    fileAtCursor() ? { label: t("verb.edit"), hint: "F4", run: editCursor } : null,
    { label: "", separator: true },
    has ? { label: t("verb.cut"), hint: "Ctrl+X", run: () => void actions.clipboardCopy(true) } : null,
    has ? { label: t("verb.copy"), hint: "Ctrl+C", run: () => void actions.clipboardCopy(false) } : null,
    { label: t("verb.paste"), hint: "Ctrl+V", run: () => void actions.clipboardPaste() },
    { label: "", separator: true },
    has ? { label: t("menu.copyToOther"), hint: "F5", run: () => void actions.copyOrMove(false) } : null,
    has ? { label: t("menu.moveToOther"), hint: "F6", run: () => void actions.copyOrMove(true) } : null,
    has ? { label: t("verb.rename"), hint: "F2", run: () => void actions.rename() } : null,
    targets.length > 1 ? { label: t("rename.title"), hint: "Ctrl+M", run: () => void renameMany() } : null,
    has ? { label: t("verb.delete"), hint: "F8", run: () => void actions.remove(false) } : null,
    { label: "", separator: true },
    { label: t("actions.newFolder"), hint: "F7", run: () => void actions.makeDir() },
    { label: t("actions.newFile"), hint: "Shift+F4", run: () => void actions.newFile(editPath) },
    has ? { label: t("actions.compressToZip"), hint: "Alt+F5", run: () => void actions.compress() } : null,
    entry && !entry.isDir && (isZip(entry.name) || isArchive(entry.name))
      ? { label: t("actions.extract"), hint: "Alt+F9", run: () => void actions.extract() }
      : null,
    panel.kind === "local" ? { label: t("menu.openTerminal"), run: terminal } : null,
    { label: "", separator: true },
    { label: t("menu.copyPath"), hint: "Ctrl+Shift+C", run: () => void actions.copyPath() },
    has ? { label: t("props.title"), hint: `Alt+${t("menu.enter")}`, run: () => void showProperties() } : null,
  ]);
}

function help() {
  const keys: [string, string][] = [
    ["Tab", t("help.switchPanel")],
    [t("help.keyEnter"), t("help.openUp")],
    [t("help.keyMark"), t("help.mark")],
    [t("help.keyNumpad"), t("help.group")],
    ["Ctrl+A", t("help.markAll")],
    ["Ctrl+P", t("help.palette")],
    ["Ctrl+Q", t("help.quick")],
    ["Ctrl+C / X / V", t("help.clipboard")],
    ["Ctrl+Shift+C", t("menu.copyPath")],
    [t("help.keyRename"), t("help.rename")],
    ["Ctrl+M", t("rename.title")],
    ["F3 / F4 / Shift+F4", t("help.viewEdit")],
    ["F5 / F6", t("help.copyMove")],
    ["Shift+F5", t("actions.copyAs")],
    ["F7", t("help.newFolder")],
    [t("help.keyDelete"), t("help.delete")],
    ["F9 / F10", t("help.menuQuit")],
    [`Alt+${t("menu.enter")}`, t("props.title")],
    [`Alt+Shift+${t("menu.enter")}`, t("menu.measureAll")],
    ["Alt+F1 / Alt+F2", t("help.drives")],
    ["Alt+F5 / Alt+F9", t("help.zip")],
    ["Alt+F7", t("help.find")],
    ["Alt+← / Alt+→", t("help.history")],
    ["Ctrl+F", t("help.filter")],
    [t("help.keyLetters"), t("help.quickSearch")],
    ["Ctrl+T / Ctrl+W / Ctrl+Tab", t("help.tabs")],
    ["Ctrl+D", t("help.favorites")],
    ["Ctrl+L", t("help.path")],
    [t("help.keyCommand"), t("help.command")],
    ["Ctrl+O", t("help.output")],
    ["Ctrl+H", t("help.hidden")],
    ["Ctrl+U / Ctrl+R", t("help.swap")],
  ];
  void alertBox(
    t("help.title"),
    h("table", { class: "keys" }, ...keys.map(([k, d]) => h("tr", {}, h("th", {}, k), h("td", {}, d)))),
  );
}

// ---------- toolbar and function-key bar ----------

const toolbar = h("header", { class: "toolbar" });

function renderToolbar() {
  const tool = (name: IconName, label: string, title: string, run: (e: MouseEvent) => void, on = false) =>
    h("button", { class: on ? "tool on" : "tool", title, onclick: run }, icon(name), h("span", {}, label));
  const below = (e: MouseEvent) => (e.currentTarget as HTMLElement).getBoundingClientRect();
  toolbar.replaceChildren(
    tool("star", t("favorites.title"), t("toolbar.favoritesHint"), (e) => favoritesMenu(below(e).left, below(e).bottom)),
    tool("net", t("toolbar.connect"), "FTP / SFTP", connect),
    tool("search", t("toolbar.search"), t("toolbar.searchHint"), search),
    tool("compare", t("toolbar.compare"), t("toolbar.compareHint"), () => void compare()),
    tool("sync", t("toolbar.sync"), t("toolbar.syncHint"), () => void sync()),
    tool("compress", t("verb.compress"), t("toolbar.compressHint"), () => void actions.compress()),
    tool("extract", t("verb.extract"), t("toolbar.extractHint"), () => void actions.extract()),
    tool("terminal", t("toolbar.terminal"), t("toolbar.terminalHint"), terminal),
    h("span", { class: "grow" }),
    tool("commands", t("toolbar.commands"), t("toolbar.commandsHint"), showPalette),
    tool("preview", t("toolbar.preview"), t("toolbar.previewHint"), toggleQuickView, quick.visible),
    tool("eye", t("toolbar.hidden"), t("toolbar.hiddenHint"), toggleHidden, showHidden),
    tool("theme", t("toolbar.theme"), t("toolbar.themeHint"), toggleTheme),
    tool("language", LANGUAGES[language()], t("toolbar.languageHint"), (e) => languageMenu(below(e).left, below(e).bottom)),
    tool("help", t("toolbar.help"), t("toolbar.helpHint"), help),
  );
}

const toggleTheme = () => setTheme(theme === "win11" ? "norton" : "win11");
const separator: Command = { label: "", separator: true, menu: true, run: () => {} };

/** Everything that can be done. The F9 menu shows part of it and Ctrl+P finds the rest. */
function commands(): Command[] {
  const at = [innerWidth / 2 - 150, 60] as const;
  return [
    { label: t("palette.title"), hint: "Ctrl+P", menu: true, run: showPalette },
    { label: t("favorites.title"), hint: "Ctrl+D", menu: true, run: () => favoritesMenu(...at) },
    { label: t("menu.connect"), menu: true, run: connect },
    { label: "GitHub", menu: true, run: () => void active.openGithub() },
    separator,
    { label: t("menu.find"), hint: "Alt+F7", menu: true, run: search },
    { label: t("compare.title"), menu: true, run: () => void compare() },
    { label: t("sync.title"), menu: true, run: () => void sync() },
    { label: t("diff.title"), menu: true, run: () => void actions.compareSelected() },
    separator,
    { label: t("rename.title"), hint: "Ctrl+M", menu: true, run: () => void renameMany() },
    ...(canUndoRename() ? [{ label: t("rename.undo"), menu: true, run: () => void undoRename().then(refreshAll) }] : []),
    { label: t("actions.compressToZip"), hint: "Alt+F5", menu: true, run: () => void actions.compress() },
    { label: t("actions.extract"), hint: "Alt+F9", menu: true, run: () => void actions.extract() },
    { label: t("menu.measureAll"), hint: `Alt+Shift+${t("menu.enter")}`, menu: true, run: () => void active.measureAll() },
    { label: t("props.title"), hint: `Alt+${t("menu.enter")}`, menu: true, run: () => void showProperties() },
    separator,
    { label: t("select.group"), hint: "+", menu: true, run: () => void selectPattern(true) },
    { label: t("select.ungroup"), hint: "−", menu: true, run: () => void selectPattern(false) },
    { label: t("menu.invert"), hint: "*", menu: true, run: () => active.invert() },
    { label: t("help.markAll"), hint: "Ctrl+A", run: () => active.markAll() },
    separator,
    { label: t("quick.title"), hint: "Ctrl+Q", menu: true, run: toggleQuickView },
    { label: t("menu.swap"), hint: "Ctrl+U", menu: true, run: () => void swapPanels() },
    { label: t("menu.hidden"), hint: "Ctrl+H", menu: true, run: toggleHidden },
    { label: t("menu.theme"), menu: true, run: toggleTheme },
    { label: t("menu.language"), menu: true, run: () => languageMenu(...at) },
    { label: t("help.title"), hint: "F1", menu: true, run: help },
    { label: t("verb.view"), hint: "F3", run: viewCursor },
    { label: t("verb.edit"), hint: "F4", run: editCursor },
    { label: t("menu.copyToOther"), hint: "F5", run: () => void actions.copyOrMove(false) },
    { label: t("menu.moveToOther"), hint: "F6", run: () => void actions.copyOrMove(true) },
    { label: t("actions.copyAs"), hint: "Shift+F5", run: () => void actions.copyAs() },
    { label: t("verb.rename"), hint: "F2", run: () => void actions.rename() },
    { label: t("verb.delete"), hint: "F8", run: () => void actions.remove(false) },
    { label: t("menu.deleteForever"), hint: "Shift+F8", run: () => void actions.remove(true) },
    { label: t("actions.newFolder"), hint: "F7", run: () => void actions.makeDir() },
    { label: t("actions.newFile"), hint: "Shift+F4", run: () => void actions.newFile(editPath) },
    { label: t("menu.copyPath"), hint: "Ctrl+Shift+C", run: () => void actions.copyPath() },
    { label: t("menu.openTerminal"), run: terminal },
    { label: t("help.output"), hint: "Ctrl+O", run: () => commandLine.toggle() },
    { label: t("help.filter"), hint: "Ctrl+F", run: () => active.openFilter() },
    { label: t("help.path"), hint: "Ctrl+L", run: () => active.editPath() },
    { label: t("panel.newTab"), run: () => void active.addTab() },
    { label: t("panel.closeTab"), run: () => void active.closeTab() },
    { label: t("panel.refresh"), run: reload },
    { label: t("fkey.quit"), hint: "F10", run: () => void quit() },
  ];
}

function f9Menu() {
  popupMenu(innerWidth / 2 - 150, 60, commands().filter((c) => c.menu));
}

/** Also finds folders: drives, favorites and the last ones visited. */
function showPalette() {
  const panel = active;
  const go = (label: string, path: string, hint = path) => ({ label, hint, run: () => void panel.go(path).then(() => panel.focus()) });
  const favorites = load<Favorite[]>("favorites", []);
  void palette([
    ...commands().filter((c) => !c.separator && c.run !== showPalette),
    ...places.map((p) => go(t(`place.${p.id}`), p.path)),
    ...favorites.map((f) => go(f.name, f.path)),
    ...drives.map((d) => go(`${d.letter}:`, d.path, d.label)),
    ...recentFolders().map((r) => go(r.display, r.path, t("palette.recent"))),
  ]);
}

const reload = () => void refreshDrives().then(() => Promise.all(panels.map((p) => p.reload())));

let leaving = false;

/** Asks before losing something that has not finished or has not been saved. */
async function mayLeave(): Promise<boolean> {
  if (leaving) return false;
  leaving = true;
  try {
    const reasons = [
      unsavedEdits() && t("quit.unsaved"),
      jobsRunning() && t("quit.jobs"),
      commandLine.busy && t("quit.command"),
      (await pendingCopies()) && t("quit.copies"),
    ].filter((r) => r !== false);
    const list = h("ul", { class: "names" }, ...reasons.map((r) => h("li", {}, r)));
    return !reasons.length || (await confirmBox(t("quit.title"), list, t("fkey.quit"), true));
  } finally {
    leaving = false;
  }
}

const quit = async () => (await mayLeave()) && api.exit();

function languageMenu(x: number, y: number) {
  popupMenu(
    x,
    y,
    (Object.keys(LANGUAGES) as Lang[]).map((code) => ({
      label: LANGUAGES[code],
      hint: code === language() ? "✓" : "",
      run: () => void changeLanguage(code),
    })),
  );
}

/** Switches the interface and the engine messages, and redraws what is on screen. */
async function changeLanguage(next: Lang) {
  setLanguage(next);
  await applyLanguage();
  panels.forEach((p) => p.retranslate());
  commandLine.retranslate();
  quick.toggle(quick.visible, active);
}

async function applyLanguage() {
  document.documentElement.lang = language();
  renderToolbar();
  renderFunctionKeys();
  await api.setLanguage(language());
}

const fkeys: [string, Key, (e: { shiftKey: boolean }) => void][] = [
  ["F2", "verb.rename", () => void actions.rename()],
  ["F3", "verb.view", viewCursor],
  ["F4", "verb.edit", editCursor],
  ["F5", "verb.copy", () => void actions.copyOrMove(false)],
  ["F6", "verb.move", () => void actions.copyOrMove(true)],
  ["F7", "fkey.folder", () => void actions.makeDir()],
  ["F8", "verb.delete", (e) => void actions.remove(e.shiftKey)],
  ["F9", "fkey.menu", f9Menu],
  ["F10", "fkey.quit", () => void quit()],
];

const fbar = h("footer", { class: "fkeys" });

function renderFunctionKeys() {
  fbar.replaceChildren(
    ...fkeys.map(([key, label, run]) => h("button", { onclick: (e: MouseEvent) => run(e) }, h("kbd", {}, key), t(label))),
  );
}

// ---------- keyboard ----------

/** Keys that the web view would use for itself: reloading the page would lose what is being edited. */
function silenceBrowser(e: KeyboardEvent) {
  const ctrl = e.ctrlKey && !e.altKey;
  if (
    (/^F\d+$/.test(e.key) && !(e.key === "F4" && e.altKey)) ||
    (ctrl && /^[bdefghjklmnopqrstuw]$/i.test(e.key)) ||
    (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight"))
  ) {
    e.preventDefault();
  }
}

function onKey(e: KeyboardEvent) {
  if (modalOpen()) return;
  const inField = (e.target as HTMLElement).matches("input, textarea, select");
  const ctrl = e.ctrlKey && !e.altKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
  };

  if (/^F\d+$/.test(key)) {
    if (key === "F4" && e.altKey) return; // close window
    done();
    if (e.altKey) {
      if (key === "F1") left.driveMenu([{ label: t("menu.connect"), run: connect }]);
      if (key === "F2") right.driveMenu([{ label: t("menu.connect"), run: () => (setActive(right), connect()) }]);
      if (key === "F5") void actions.compress();
      if (key === "F7") search();
      if (key === "F9") void actions.extract();
      return;
    }
    if (key === "F1") help();
    else if (key === "F4" && e.shiftKey) void actions.newFile(editPath);
    else if (key === "F5" && e.shiftKey) void actions.copyAs();
    else if (key === "F6" && e.shiftKey) void actions.rename();
    else fkeys.find(([k]) => k === key)?.[2](e);
    return;
  }

  // In the output, Ctrl+C copies the selected text and not the files.
  if (ctrl && (key === "c" || key === "Insert") && (e.target as HTMLElement).closest(".console")) return;
  if (ctrl && key === "a" && (e.target as HTMLElement).matches(".console pre")) {
    done();
    getSelection()?.selectAllChildren(e.target as HTMLElement);
    return;
  }

  if (ctrl && key === "o") return done(), commandLine.toggle();
  if (ctrl && key === "p") return done(), showPalette();
  if (ctrl && key === "ArrowDown") return done(), commandLine.input.focus();
  if (inField) return;

  // Focused buttons: Enter and Space must press them.
  if ((e.target as HTMLElement).tagName === "BUTTON" && (key === "Enter" || key === " ")) return;

  if (ctrl) {
    const shortcuts: Record<string, () => void> = {
      a: () => active.markAll(),
      c: () => void (e.shiftKey ? actions.copyPath() : actions.clipboardCopy(false)),
      x: () => void actions.clipboardCopy(true),
      v: () => void actions.clipboardPaste(),
      d: () => {
        const r = active.element.getBoundingClientRect();
        favoritesMenu(r.left + 40, r.top + 60);
      },
      f: () => active.openFilter(),
      h: toggleHidden,
      l: () => active.editPath(),
      m: () => void renameMany(),
      q: toggleQuickView,
      r: reload,
      t: () => void active.addTab(),
      u: () => void swapPanels(),
      w: () => void active.closeTab(),
      Tab: () => void active.selectTab(tabIndex(active) + (e.shiftKey ? -1 : 1)),
      Enter: () => commandLine.insertName(),
      Insert: () => void actions.clipboardCopy(false),
    };
    done();
    shortcuts[key]?.();
    return;
  }

  if (e.altKey) {
    if (key === "ArrowLeft") return done(), void active.history("back");
    if (key === "ArrowRight") return done(), void active.history("forward");
    if (key === "Enter") return done(), void (e.shiftKey ? active.measureAll() : showProperties());
    return;
  }

  if (key === "Tab") {
    done();
    setActive(other());
    active.focus();
  } else if (key === "Enter") {
    done();
    const entry = active.entry();
    if (entry) void openEntry(active, entry);
  } else if (key === "Backspace") {
    done();
    void active.up();
  } else if (key === "Delete") {
    done();
    void actions.remove(e.shiftKey);
  } else if (key === "Escape") {
    done();
    if (quick.visible && !active.marked.size && !actions.cutPaths.size) return toggleQuickView();
    active.clearMarks();
    if (actions.cutPaths.size) {
      actions.cutPaths.clear();
      panels.forEach((p) => p.draw());
    }
  } else if (e.code === "NumpadAdd" || key === "+") {
    done();
    void selectPattern(true);
  } else if (e.code === "NumpadSubtract") {
    done();
    void selectPattern(false);
  } else if (e.code === "NumpadMultiply" || key === "*") {
    done();
    active.invert();
  } else if (e.shiftKey && key === "Insert") {
    done();
    void actions.clipboardPaste();
  } else if (active.handleKey(e)) {
    done();
  }
}

const tabIndex = (p: Panel) =>
  Array.from(p.element.querySelectorAll(".tab")).findIndex((tab) => tab.classList.contains("active"));

// ---------- start-up ----------

async function start() {
  document.documentElement.dataset.theme = theme;
  document.getElementById("app")!.append(
    toolbar,
    h("main", {}, left.element, right.element, quick.element),
    jobTray,
    commandLine.console,
    commandLine.bar,
    fbar,
  );
  await applyLanguage();
  window.addEventListener("keydown", silenceBrowser, true);
  window.addEventListener("keydown", onKey);
  // The side buttons of the mouse.
  window.addEventListener("mouseup", (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    if (!modalOpen()) void active.history(e.button === 3 ? "back" : "forward");
  });
  window.addEventListener("contextmenu", (e) => {
    if (!(e.target as HTMLElement).matches("input, textarea")) e.preventDefault();
  });

  actions.initActions({
    active: () => active,
    other,
    refresh: refreshAll,
    driveKind: (path) => drives.find((d) => path.toUpperCase().startsWith(d.path.toUpperCase()))?.kind,
  });
  await Promise.all([initJobs(), commandLine.init(), initExternalDrop()]);
  [drives, places] = await Promise.all([api.drives(), api.places()]);

  await getCurrentWindow().onCloseRequested(async (e) => {
    if (!(await mayLeave())) e.preventDefault();
  });

  const home = places[0]?.path ?? "C:\\";
  setActive(left);
  left.focus();
  // At the same time: a slow place in one panel does not hold up the other.
  await Promise.all(
    panels.map(async (panel) => {
      if (!(await panel.go(panel.tab.path || home, { quiet: true })) && !panel.listing) await panel.go(home);
    }),
  );

  let lastRefresh = Date.now();
  window.addEventListener("focus", () => {
    if (modalOpen() || Date.now() - lastRefresh < 2000) return;
    lastRefresh = Date.now();
    void refreshDrives().then(() =>
      Promise.all(panels.filter((p) => p.kind === "local").map((p) => p.refresh())),
    );
  });

  /** Asking a slow place every few seconds would only make it slower. */
  const near = (p: Panel) => {
    const drive = drives.find((d) => p.display.toUpperCase().startsWith(d.path.toUpperCase()));
    return (p.kind === "local" || p.kind === "zip") && !!drive && drive.kind !== "network" && drive.kind !== "cdrom";
  };
  setInterval(() => {
    if (modalOpen() || document.body.classList.contains("dragging")) return;
    void offerCopies(refreshAll).catch(errorBox);
    if (!document.hidden) for (const p of panels) if (near(p)) void p.checkChanges();
  }, 1000);
}

void start().catch(errorBox);
