/** File commands that act on the panels. */
import { api, type Entry } from "./api";
import { alertBox, confirmBox, errorBox, modal, notice, promptBox } from "./dialogs";
import { compareFiles } from "./filediff";
import { githubProtected } from "./github";
import { t } from "./i18n";
import { runJob } from "./jobs";
import type { Panel } from "./panel";
import { h, isArchive, isZip, itemCount, parentOf } from "./util";

export interface Context {
  active(): Panel;
  other(of?: Panel): Panel;
  refresh(): Promise<void>;
  driveKind(path: string): string | undefined;
}

let ctx: Context;
export const initActions = (c: Context) => (ctx = c);

/** Paths that were cut (drawn dimmed). */
export const cutPaths = new Set<string>();
/** Own clipboard for what Windows cannot represent (ZIP, FTP, SFTP). */
let internal: { paths: string[]; cut: boolean } | null = null;

const isVirtual = (path: string) => ["zip:", "remote:", "github:"].some((scheme) => path.startsWith(scheme));

/** Whether what is deleted there can go to the Recycle Bin. */
export function hasRecycleBin(path: string) {
  const kind = ctx.driveKind(path);
  return !isVirtual(path) && kind !== "network" && kind !== "removable" && !path.startsWith("\\\\");
}

/** The list of repositories, where the items are repositories and not folders. */
const atRepositories = (panel: Panel) => panel.path === "github:";

function namesList(entries: { name: string }[]) {
  const shown = entries.slice(0, 8).map((e) => h("li", {}, e.name));
  if (entries.length > 8) shown.push(h("li", {}, t("actions.andMore", { n: entries.length - 8 })));
  return h("ul", { class: "names" }, ...shown);
}

const count = (n: number, one: string) => (n === 1 ? t("common.quoted", { name: one }) : itemCount(n));

export async function transfer(sources: string[], dest: string, move: boolean, name?: string) {
  if (!sources.length) return;
  const result = await runJob({ op: move ? "move" : "copy", sources, dest, name });
  await ctx.refresh();
  return result;
}

/**
 * Turns what was typed into a folder that exists, creating it if the user agrees.
 * A single item can also be given that name instead. `null` if they give up.
 */
async function destination(input: string, single: boolean): Promise<{ dest: string; name?: string } | null> {
  const panel = ctx.active();
  const other = ctx.other(panel);
  if (input === other.display) return { dest: other.path };
  const dest = await api.resolve(input, panel.path);
  if (await api.exists(dest)) {
    await api.list(dest);
    return { dest };
  }
  const parent = parentOf(dest);
  const named = single && !/[\\/]\s*$/.test(input) && parent !== "github:" && (await api.exists(parent));
  const name = dest.slice(parent.length).replace(/^[\\/]/, "");
  const choice = await modal<"create" | "name" | "cancel">({
    title: t("dest.title"),
    body: h("p", { class: "break" }, t("dest.missing", { path: await api.describe(dest) })),
    buttons: [
      { label: t("dest.create"), value: "create", primary: true },
      ...(named ? [{ label: t("dest.asName", { name }), value: "name" as const }] : []),
      { label: t("common.cancel"), value: "cancel" },
    ],
  }).result;
  if (choice === "name") return { dest: parent, name };
  if (choice !== "create") return null;
  await api.ensureDir(dest);
  return { dest };
}

/** F5 / F6: copy or move to the other panel, with an editable destination. */
export async function copyOrMove(move: boolean) {
  const panel = ctx.active();
  const entries = panel.targets();
  if (!entries.length) return;
  if (move && atRepositories(panel)) return githubProtected();
  const verb = t(move ? "verb.move" : "verb.copy");
  const what = count(entries.length, entries[0].name);
  const input = await promptBox(verb, t(move ? "actions.moveTo" : "actions.copyTo", { what }), ctx.other(panel).display, false, verb);
  if (!input) return;
  try {
    const target = await destination(input, entries.length === 1);
    if (!target) return;
    const result = await transfer(entries.map((e) => e.path), target.dest, move, target.name);
    if (result && !result.errors.length && !result.cancelled) panel.clearMarks();
  } catch (e) {
    await errorBox(e);
  }
}

/** Shift+F5: a copy with another name in the same folder. */
export async function copyAs() {
  const panel = ctx.active();
  const entry = panel.entry();
  if (!entry || entry.name === "..") return;
  if (atRepositories(panel)) return githubProtected();
  const name = await promptBox(t("actions.copyAs"), t("actions.newName"), entry.name, !entry.isDir, t("verb.copy"));
  if (!name) return;
  await transfer([entry.path], panel.path, false, name);
  await panel.refresh(name);
}

/** Copies the full path of the selection as text. */
export async function copyPath() {
  const panel = ctx.active();
  const targets = panel.targets().map((e) => e.path);
  try {
    const paths = await Promise.all((targets.length ? targets : [panel.path]).map((path) => api.describe(path)));
    await api.clipboardText(paths.join("\r\n"));
    notice(t("actions.pathCopied", { what: count(paths.length, paths[0]) }));
  } catch (e) {
    await errorBox(e);
  }
}

/** The two selected files, or the one under the cursor and its counterpart in the other panel. */
export async function compareSelected() {
  const panel = ctx.active();
  const other = ctx.other(panel);
  const files = panel.targets().filter((e) => !e.isDir);
  if (files.length === 2) return compareFiles(files[0].path, files[1].path);
  const mine = panel.entry();
  const twin = other.rows.find((e) => !e.isDir && e.name.toLowerCase() === mine?.name.toLowerCase()) ?? other.entry();
  if (!mine || mine.isDir || !twin || twin.isDir || twin.path === mine.path) return alertBox(t("diff.title"), t("diff.choose"));
  const [left, right] = panel.side === "left" ? [mine, twin] : [twin, mine];
  return compareFiles(left.path, right.path);
}

/** Confirmation after dropping items with the mouse. */
export async function dropTransfer(sources: { path: string; name: string }[], dest: string, preferCopy: boolean) {
  let display: string;
  try {
    display = await api.describe(dest);
  } catch (e) {
    return errorBox(e);
  }
  const choice = await modal<"move" | "copy">({
    title: t("actions.dropTitle"),
    body: h(
      "div",
      {},
      h("p", {}, `${count(sources.length, sources[0].name)} → `, h("span", { class: "strong break" }, display)),
      namesList(sources),
    ),
    buttons: [
      { label: t("verb.move"), value: "move", primary: !preferCopy },
      { label: t("verb.copy"), value: "copy", primary: preferCopy },
    ],
  }).result;
  if (choice) await transfer(sources.map((s) => s.path), dest, choice === "move");
}

export async function remove(permanent: boolean) {
  const panel = ctx.active();
  const entries = panel.targets();
  if (!entries.length) return;
  if (atRepositories(panel)) return githubProtected();
  const github = panel.path.startsWith("github:");
  const noBin = !hasRecycleBin(panel.path);
  const definitive = permanent || noBin;
  const body = h(
    "div",
    {},
    h(
      "p",
      {},
      t(github ? "actions.deleteGithub" : definitive ? "actions.deleteForever" : "actions.recycle", {
        what: count(entries.length, entries[0].name),
      }),
    ),
    noBin && !permanent && !github ? h("p", { class: "warn" }, t("actions.noRecycleBin")) : null,
    namesList(entries),
  );
  if (!(await confirmBox(t("verb.delete"), body, t("verb.delete"), definitive))) return;
  const next = panel.rows.slice(panel.cursor).find((e) => !entries.includes(e))?.name;
  await runJob({ op: "delete", sources: entries.map((e) => e.path), permanent: definitive });
  panel.clearMarks();
  await panel.refresh(next);
  await ctx.other(panel).refresh();
}

export async function rename(entry: Entry | undefined = ctx.active().entry()) {
  const panel = ctx.active();
  if (!entry || entry.name === "..") return;
  if (atRepositories(panel)) return githubProtected();
  const name = await promptBox(t("verb.rename"), t("actions.newName"), entry.name, !entry.isDir, t("verb.rename"));
  if (!name || name === entry.name) return;
  try {
    await api.rename(entry.path, name);
  } catch (e) {
    return errorBox(e);
  }
  panel.clearMarks();
  await ctx.refresh();
  await panel.refresh(name);
}

export async function makeDir() {
  const panel = ctx.active();
  const repository = atRepositories(panel);
  const name = await promptBox(
    t("actions.newFolder"),
    t(repository ? "actions.repositoryName" : "actions.folderName"),
    "",
    false,
    t("actions.create"),
  );
  if (!name) return;
  try {
    await api.makeDir(panel.path, name);
  } catch (e) {
    return errorBox(e);
  }
  await ctx.refresh();
  await panel.refresh(name.split(/[\\/]/).filter(Boolean)[0]);
}

export async function newFile(edit: (path: string) => Promise<void>) {
  const panel = ctx.active();
  const name = await promptBox(t("actions.newFile"), t("actions.fileName"), t("actions.defaultFileName"), true, t("actions.create"));
  if (!name) return;
  let path: string;
  try {
    path = await api.newFile(panel.path, name);
  } catch (e) {
    return errorBox(e);
  }
  await ctx.refresh();
  await panel.refresh(name);
  await edit(path);
}

export async function clipboardCopy(cut: boolean) {
  const panel = ctx.active();
  const paths = panel.targets().map((e) => e.path);
  if (!paths.length) return;
  cutPaths.clear();
  if (cut) paths.forEach((p) => cutPaths.add(p));
  try {
    if (paths.some(isVirtual)) {
      internal = { paths, cut };
      await api.clipboardSet([], false);
    } else {
      internal = null;
      await api.clipboardSet(paths, cut);
    }
  } catch (e) {
    await errorBox(e);
  }
  panel.draw();
  ctx.other(panel).draw();
}

export async function clipboardPaste() {
  const panel = ctx.active();
  try {
    const system = await api.clipboardGet();
    if (system.paths.length) internal = null;
    const source = system.paths.length ? system : internal;
    if (!source) return alertBox(t("verb.paste"), t("actions.clipboardEmpty"));
    const result = await transfer(source.paths, panel.path, source.cut);
    if (source.cut && result && !result.errors.length && !result.cancelled) {
      cutPaths.clear();
      internal = null;
      await api.clipboardSet([], false);
      panel.draw();
    }
  } catch (e) {
    await errorBox(e);
  }
}

/** Alt+F5: compress the selection into a ZIP (in the other panel). */
export async function compress() {
  const panel = ctx.active();
  const entries = panel.targets();
  if (!entries.length) return;
  const other = ctx.other(panel);
  const base = other.kind === "local" ? other : panel;
  if (base.kind !== "local") return alertBox(t("verb.compress"), t("actions.compressNeedsLocal"));
  const stem = entries.length === 1 ? entries[0].name.replace(/\.[^.]+$/, "") || entries[0].name : t("actions.defaultArchiveName");
  const initial = base.path.replace(/\\$/, "") + `\\${stem}.zip`;
  let input = await promptBox(t("actions.compressToZip"), t("actions.zipFile"), initial, false, t("verb.compress"));
  if (!input) return;
  if (!/\.zip$/i.test(input)) input += ".zip";
  try {
    let dest = await api.resolve(input, base.path);
    if (!dest.startsWith("zip:")) dest = `zip:${dest}|`;
    await transfer(entries.map((e) => e.path), dest, false);
    panel.clearMarks();
  } catch (e) {
    await errorBox(e);
  }
}

/** Alt+F9: extract the archive under the cursor (or the open ZIP) into the other panel. */
export async function extract() {
  const panel = ctx.active();
  const entry = panel.entry();
  const inside = panel.kind === "zip";
  const other = entry && !entry.isDir && isArchive(entry.name);
  if (!inside && !other && !(entry && !entry.isDir && isZip(entry.name))) return alertBox(t("verb.extract"), t("actions.extractNeedsArchive"));
  const input = await promptBox(t("actions.extract"), t("actions.extractTo"), ctx.other(panel).display, false, t("verb.extract"));
  if (!input) return;
  try {
    const target = await destination(input, false);
    if (!target) return;
    if (other) {
      await runJob({ op: "unpack", sources: [entry.path], dest: target.dest });
      return await ctx.refresh();
    }
    let sources: string[];
    if (inside) sources = panel.targets().map((e) => e.path);
    else sources = (await api.list(`zip:${entry!.path}|`)).entries.map((e) => e.path);
    await transfer(sources, target.dest, false);
  } catch (e) {
    await errorBox(e);
  }
}
