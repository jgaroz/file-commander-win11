// The tools around the panels: quick view, renaming many files, synchronizing and
// comparing, properties, command palette and archives that are not ZIP.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sandbox } from "../lib/files.mjs";

export default async function ({ app, check, step, dir, work, lang, t }) {
  const { js, key, type, click, rows, row, panel, tool, modalText, button, waitFor, idle, fill } = app;
  const { at, put, read, has, remove, age } = sandbox(dir);
  const A = at("a");
  const B = at("b");
  /** Runs a command of the palette by its text. */
  const command = async (k) => {
    await key("p", { ctrl: true });
    await type(t(k));
    await key("Enter");
  };
  fs.mkdirSync(B, { recursive: true });
  put("a/one.txt", "first file\nneedle\n");
  put("a/two.txt", "second file\n");
  put("a/photo 1.JPG", "not really a photo");
  put("a/photo 2.JPG", "not really a photo");
  put("a/folder/inside.txt", "inside");

  await app.open({ left: A, right: B, lang });

  await step("quick view", async () => {
    await click(row(0, "one.txt"));
    await key("q", { ctrl: true });
    const shown = `document.querySelector('.preview').innerText`;
    await waitFor(`${shown}.includes('needle')`);
    check("Ctrl+Q shows the file in place of the other panel", (await js(`${panel(1)}.hidden`)) && !(await js(`${panel(0)}.hidden`)));
    await key("End");
    await waitFor(`${shown}.includes('second file')`);
    check("it follows the cursor", true);
    await click(row(0, "folder"));
    await waitFor(`${shown}.includes('inside.txt')`);
    check("it lists what a folder contains", true);
    await key("Tab");
    check("Tab changes sides", (await js(`${panel(0)}.hidden`)) && !(await js(`${panel(1)}.hidden`)));
    await key("Tab");
    await app.screenshot(path.join(work, `tools-quick-${lang}.png`));
    await key("q", { ctrl: true });
    check("Ctrl+Q closes it", !(await js(`${panel(1)}.hidden`)) && (await js(`document.querySelector('.preview').hidden`)));
  });

  await step("renaming many files", async () => {
    await click(row(0, "photo 1.JPG"));
    await click(row(0, "photo 2.JPG"), { modifiers: 2 });
    await key("m", { ctrl: true });
    await fill(t("rename.name"), "Trip [C]");
    await fill(t("rename.digits"), "3");
    await js(`{ const s = document.querySelector('.rename select'); s.value = 'lower'; s.dispatchEvent(new Event('change')); }`);
    const preview = await js(`[...document.querySelectorAll('.rename-row')].map(r => r.children[1].textContent)`);
    check("the preview shows the new names", preview.join() === "trip 001.jpg,trip 002.jpg", preview.join());
    await app.screenshot(path.join(work, `tools-rename-${lang}.png`));
    await fill(t("rename.name"), "one");
    await fill(t("rename.ext"), "txt");
    check("a name that is taken cannot be used", await js(`document.querySelector('.modal .btn.primary').disabled && document.querySelectorAll('.rename-row.wrong').length === 2`));
    await fill(t("rename.name"), "Trip [C]");
    await fill(t("rename.ext"), "[E]");
    await key("Enter");
    await idle();
    await waitFor(`!!${row(0, "trip 001.jpg")}`);
    check("the files are renamed", has("a/trip 001.jpg") && has("a/trip 002.jpg") && !has("a/photo 1.JPG"));
    await command("rename.undo");
    await waitFor(`!!${row(0, "photo 1.JPG")}`);
    check("it can be undone", has("a/photo 1.JPG") && has("a/photo 2.JPG") && !has("a/trip 001.jpg"));
  });

  await step("copy with another name and to a folder that does not exist", async () => {
    await click(row(0, "one.txt"));
    await key("F5", { shift: true });
    await js(`document.querySelector('.modal input').select()`);
    await type("copy.txt");
    await key("Enter");
    await idle();
    check("Shift+F5 copies in the same folder", read("a/copy.txt") === read("a/one.txt"));
    await key("F5");
    await js(`document.querySelector('.modal input').select()`);
    await type(at("b", "new", "deep") + "\\");
    await key("Enter");
    check("a missing folder is offered", (await modalText()).includes(t("dest.title")), await modalText());
    await button(t("dest.create"));
    await idle();
    check("the folder is created", has("b/new/deep/copy.txt"));
    await key("F5");
    await js(`document.querySelector('.modal input').select()`);
    await type(at("b", "other name.txt"));
    await key("Enter");
    await button(t("dest.asName", { name: "other name.txt" }));
    await idle();
    check("or it is the new name of the file", fs.statSync(at("b/other name.txt")).isFile());
    remove("b/new");
    remove("b/other name.txt");
    remove("a/copy.txt");
  });

  await step("synchronizing", async () => {
    put("l/newer.txt", "newer on the left");
    put("r/newer.txt", "old");
    age("r/newer.txt", 5);
    put("l/sub/only left.txt", "left");
    put("r/sub/only right.txt", "right");
    put("l/older.txt", "old");
    age("l/older.txt", 5);
    put("r/older.txt", "newer on the right");
    await app.go(0, at("l"));
    await app.go(1, at("r"));
    await click(tool("sync"));
    await button(t("compare.compare"));
    await waitFor(`document.querySelectorAll('.virtual .sync-row').length === 4`);
    const plan = await js(`[...document.querySelectorAll('.virtual .sync-row')].map(r => r.querySelector('.label').textContent + r.querySelector('.sync-choice').textContent)`);
    check("each difference has a direction", plan.join("|") === "newer.txt→|older.txt←|sub/only left.txt→|sub/only right.txt←", plan.join("|"));
    await app.screenshot(path.join(work, `tools-sync-${lang}.png`));
    // The first line is left alone.
    await js(`document.querySelector('.sync-list').focus()`);
    await key("=");
    await button(t("verb.sync"));
    await idle();
    check("both sides are completed", has("r/sub/only left.txt") && has("l/sub/only right.txt") && read("l/older.txt") === "newer on the right");
    check("what was excluded is not touched", read("r/newer.txt") === "old");

    await click(tool("sync"));
    await js(`{ const s = document.querySelector('.sync select'); s.value = 'toRight'; s.dispatchEvent(new Event('change')); }`);
    put("r/extra.txt", "extra");
    await click(`[...document.querySelectorAll('.sync .check input')][0]`);
    await button(t("compare.compare"));
    await waitFor(`document.querySelectorAll('.virtual .sync-row').length === 2`);
    await key("Escape");
    await idle();
    check("nothing happens without approval", has("r/extra.txt") && read("r/newer.txt") === "old");
  });

  await step("comparing two files", async () => {
    put("l/text.txt", "same\r\nleft line\r\nend\r\n");
    put("r/text.txt", "same\r\nright line\r\nend\r\nextra\r\n");
    await waitFor(`!!${row(0, "text.txt")} && !!${row(1, "text.txt")}`);
    await click(row(0, "text.txt"));
    await command("diff.title");
    await waitFor(`document.querySelectorAll('.virtual .diff-row').length > 0`);
    const sides = await js(`[...document.querySelectorAll('.diff-side.removed, .diff-side.added')].map(s => s.innerText.replace(/\\s+/g, ' ').trim())`);
    check("the lines that change are side by side", sides.join("|") === "2 left line|2 right line|4 extra", sides.join("|"));
    await app.screenshot(path.join(work, `tools-diff-${lang}.png`));
    await key("Escape");
    await idle();
  });

  await step("properties", async () => {
    await app.go(0, A);
    await click(row(0, "one.txt"));
    await key("Enter", { alt: true });
    await waitFor(`!!document.querySelector('.properties')`);
    await button(t("props.checksums"));
    const sha = crypto.createHash("sha256").update(fs.readFileSync(at("a/one.txt"))).digest("hex");
    await waitFor(`document.querySelector('.properties').innerText.includes('${sha}')`);
    await key("Escape");
    check("Escape closes it although the button pressed is gone", !(await js(`!!document.querySelector('.overlay')`)));
    await key("Enter", { alt: true });
    await waitFor(`!!document.querySelector('.properties')`);
    await button(t("props.checksums"));
    await waitFor(`document.querySelector('.properties').innerText.includes('${sha}')`);
    await fill(t("props.expected"), sha.toUpperCase());
    check("the checksum is calculated and compared", (await modalText()).includes(t("props.matches")), await modalText());
    await click(`[...document.querySelectorAll('.properties .check input')][0]`);
    await app.screenshot(path.join(work, `tools-properties-${lang}.png`));
    await button(t("common.ok"));
    await idle();
    check("read-only can be changed", (fs.statSync(at("a/one.txt")).mode & 0o200) === 0);
    fs.chmodSync(at("a/one.txt"), 0o666);
  });

  await step("what takes up space", async () => {
    put("a/folder/large.bin", Buffer.alloc(200_000));
    await click(`${panel(0)}.querySelector('.status')`);
    await key("Enter", { alt: true, shift: true });
    await waitFor(`!!${panel(0)}.querySelector('.size.share')`);
    const names = await rows(0);
    check("the largest comes first", names[1] === "folder" && (await js(`${row(0, "folder")}.querySelector('.size').textContent`)).includes("KB"), names.join());
    put("a/folder/one more.bin", Buffer.alloc(2_000_000));
    await waitFor(`${row(0, "folder")}.querySelector('.size').textContent.includes('MB')`);
    check("a folder that changes is measured again", true);
    await click(`${panel(0)}.querySelector('.header .name')`);
  });

  await step("command palette", async () => {
    await key("p", { ctrl: true });
    await type(t("help.title").slice(0, 6).toUpperCase());
    await key("Enter");
    check("runs what is chosen", (await modalText()).includes(t("help.quickSearch")), await modalText());
    await key("Escape");
    await key("p", { ctrl: true });
    await type(`${path.basename(dir)}\\l`);
    await key("Enter");
    await waitFor(`!!${row(0, "newer.txt")}`);
    check("finds the last folders visited", true);
    await app.go(0, A);
  });

  await step("extracting other archives", async () => {
    execFileSync("C:\\Windows\\System32\\tar.exe", ["-a", "-cf", at("a/pack.7z"), "-C", A, "folder", "two.txt"]);
    await app.go(1, B);
    await waitFor(`!!${row(0, "pack.7z")}`);
    await click(row(0, "pack.7z"));
    await key("F9", { alt: true });
    await key("Enter");
    await idle();
    await waitFor(`!!${row(1, "folder")}`);
    check("Alt+F9 extracts a 7z", read("b/folder/inside.txt") === "inside" && has("b/two.txt"));
    check("no working folders are left", !fs.readdirSync(B).some((n) => n.startsWith("~cmdr")));
    remove("b/folder");
    remove("b/two.txt");
  });
}
