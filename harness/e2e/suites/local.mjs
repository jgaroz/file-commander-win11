// Local file operations: listing, drag and drop, copy/move/delete, viewer,
// editor, ZIP, search, comparison, command line, tabs and filter.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../lib/app.mjs";

export default async function ({ app, check, step, dir, work, root, lang, t }) {
  const { js, key, type, click, drag, rows, row, list, panel, tool, modalText, button, waitFor, idle } = app;
  const A = path.join(dir, "a");
  const B = path.join(dir, "b");
  fs.mkdirSync(path.join(A, "project", "sub"), { recursive: true });
  fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, "report.txt"), "line one\nthe needle is here — línea\n");
  fs.writeFileSync(path.join(A, "notes.md"), "# notes\n");
  fs.writeFileSync(path.join(A, "project", "sub", "deep.txt"), "another needle\n");
  fs.copyFileSync(path.join(root, "src-tauri", "icons", "128x128.png"), path.join(A, "logo.png"));
  const has = (...p) => fs.existsSync(path.join(dir, ...p));
  const read = (...p) => fs.readFileSync(path.join(dir, ...p), "utf8");
  const focusPanel = async (i) => {
    await click(`${panel(i)}.querySelector('.status')`);
    await click(list(i));
  };

  await app.open({ left: A, right: B, lang });

  await step("listing", async () => {
    const left = await rows(0);
    check("left panel lists the folder", left.join() === "..,project,logo.png,notes.md,report.txt", left.join());
    check("drive buttons are shown", await js(`document.querySelectorAll('.drive').length >= 1`));
  });

  await step("drag to move", async () => {
    await drag(row(0, "notes.md"), list(1));
    check("dropping asks before moving", (await modalText()).includes(t("actions.dropTitle")), await modalText());
    await button(t("verb.move"));
    await idle();
    check("the file was moved", has("b", "notes.md") && !has("a", "notes.md"));
  });

  await step("drag onto a folder to copy", async () => {
    await drag(row(0, "report.txt"), row(0, "project"), 2);
    await button(t("verb.copy"));
    await idle();
    check("copied into the subfolder", has("a", "project", "report.txt") && has("a", "report.txt"));
  });

  await step("F5 copy", async () => {
    await click(row(0, "project"));
    await key("F5");
    check("F5 proposes the other panel", (await js(`document.querySelector('.modal input').value`)).endsWith("\\b"));
    await key("Enter");
    await idle();
    check("the whole folder was copied", has("b", "project", "sub", "deep.txt") && has("a", "project"));
  });

  await step("conflict", async () => {
    fs.writeFileSync(path.join(B, "report.txt"), "do not overwrite");
    await click(row(0, "report.txt"));
    await key("F5");
    await key("Enter");
    await waitFor(`document.body.innerText.includes(${JSON.stringify(t("job.existsTitle"))})`);
    await button(t("job.skip"));
    await idle();
    check("skip keeps the destination", read("b", "report.txt") === "do not overwrite");
  });

  await step("F7 and F2", async () => {
    await click(row(0, "report.txt"));
    await key("F7");
    await type("new folder");
    await key("Enter");
    await idle();
    await waitFor(`!!${row(0, "new folder")}`);
    check("folder created", has("a", "new folder"));
    await key("F2");
    await js(`document.querySelector('.modal input').select()`);
    await type("renamed");
    await key("Enter");
    await idle();
    check("folder renamed", has("a", "renamed") && !has("a", "new folder"));
  });

  await step("copy and paste between virtual locations", async () => {
    // The system clipboard is only exercised by the opt-in "system" suite.
    await click(row(0, "logo.png"));
    await key("F5");
    await key("Enter");
    await idle();
    await waitFor(`!!${row(1, "logo.png")}`);
    check("copied", has("b", "logo.png") && has("a", "logo.png"));
  });

  await step("permanent delete", async () => {
    await click(row(1, "logo.png"));
    await key("Delete", { shift: true });
    const expected = t("actions.deleteForever", { what: t("common.quoted", { name: "logo.png" }) });
    check("asks for confirmation", (await modalText()).includes(expected), await modalText());
    await button(t("verb.delete"));
    await idle();
    check("deleted", !has("b", "logo.png"));
  });

  await step("viewer", async () => {
    await click(row(0, "report.txt"));
    await key("F3");
    await waitFor(`!!document.querySelector('.text-view')`);
    check("F3 shows the text", (await js(`document.querySelector('.text-view').textContent`)).includes("the needle is here — línea"));
    await key("Escape");
    await click(row(0, "logo.png"));
    await key("F3");
    await waitFor(`document.querySelector('.image-view img')?.naturalWidth > 0`);
    check("F3 shows the image", true);
    await key("Escape");
    await idle();
  });

  await step("editor", async () => {
    await click(row(0, "report.txt"));
    await key("F4");
    await waitFor(`!!document.querySelector('.editor')`);
    await type("EDITED ");
    await key("s", { ctrl: true });
    await sleep(400);
    check("Ctrl+S saves", read("a", "report.txt").startsWith("EDITED line one"), read("a", "report.txt"));
    await key("Escape");
    await idle();
  });

  await step("ZIP", async () => {
    await click(row(0, "project"));
    await key("F5", { alt: true });
    await key("Enter");
    await idle();
    await waitFor(`!!${row(1, "project.zip")}`);
    check("Alt+F5 creates the ZIP in the other panel", has("b", "project.zip"));
    await click(row(1, "project.zip"));
    await key("Enter");
    await waitFor(`!!${row(1, "project")}`);
    await key("ArrowDown");
    await key("Enter");
    await waitFor(`!!${row(1, "sub")}`);
    check("a ZIP can be browsed", (await rows(1)).join() === "..,sub,report.txt", (await rows(1)).join());
    await drag(row(1, "sub"), list(0));
    await button(t("verb.copy"));
    await idle();
    check("dragging out of a ZIP extracts", has("a", "sub", "deep.txt"));
    await key("Backspace");
    await key("Backspace");
    await waitFor(`!!${row(1, "project.zip")}`);
  });

  await step("search by content", async () => {
    await focusPanel(0);
    await key("F7", { alt: true });
    await waitFor(`!!document.querySelector('.search-form')`);
    await type("*.txt");
    await js(`document.querySelectorAll('.search-form input[type=text]')[1].focus()`);
    await type("needle");
    await key("Enter");
    const running = t("search.searching").slice(0, 5);
    await waitFor(`(() => { const s = document.querySelector('.search-status').textContent;
      return s !== ${JSON.stringify(t("search.start"))} && !s.startsWith(${JSON.stringify(running)}); })()`);
    const found = await js(`[...document.querySelectorAll('.result .label')].map(e => e.textContent).sort()`);
    check("finds the 4 files containing the text", found.length === 4, found.join(" | "));
    await key("Escape");
    await idle();
  });

  await step("compare folders", async () => {
    await click(tool("compare"));
    await button(t("compare.compare"));
    await waitFor(`!!document.querySelector('.row.marked')`);
    await sleep(300);
    await key("Enter");
    await idle();
    check("differences are marked in both panels", await js(`[0,1].every(i => document.querySelectorAll('.panel')[i].querySelector('.row.marked'))`));
  });

  await step("command line", async () => {
    await focusPanel(0);
    await key("ArrowDown", { ctrl: true });
    await type("echo hello from cmd ñ");
    await key("Enter");
    await waitFor(`document.querySelector('.console pre').textContent.includes('hello from cmd ñ\\n')`);
    check("runs a command and shows its output", true);
    await js(`document.querySelector('.cmdline input').focus()`);
    await type("cd project");
    await key("Enter");
    await waitFor(`!!${row(0, "sub")}`);
    check("cd changes the panel folder", true);
    await key("o", { ctrl: true });
  });

  await step("tabs and filter", async () => {
    await focusPanel(0);
    await key("t", { ctrl: true });
    await waitFor(`${panel(0)}.querySelectorAll('.tab').length === 2`);
    await key("Backspace");
    await waitFor(`!!${row(0, "logo.png")}`);
    await key("f", { ctrl: true });
    await type("*.png");
    await sleep(300);
    check("filter", (await rows(0)).join() === "..,logo.png", (await rows(0)).join());
    await key("Escape");
    await key("w", { ctrl: true });
    await waitFor(`${panel(0)}.querySelectorAll('.tab').length === 1`);
    check("a tab can be opened and closed", true);
  });

  await step("running a program from a ZIP asks first", async () => {
    const script = path.join(dir, "program.cmd");
    fs.writeFileSync(script, "@echo off\n");
    const zip = path.join(A, "with-program.zip");
    execFileSync("powershell", ["-NoProfile", "-Command", `Compress-Archive -LiteralPath '${script}' -DestinationPath '${zip}' -Force`]);
    await app.go(0, A);
    await waitFor(`!!${row(0, "with-program.zip")}`);
    await click(row(0, "with-program.zip"));
    await key("Enter");
    await waitFor(`!!${row(0, "program.cmd")}`);
    await click(row(0, "program.cmd"));
    await key("Enter");
    check("confirmation is shown", (await modalText()).includes(t("run.title")), await modalText());
    await key("Escape");
    await key("Backspace");
  });

  await step("large folder", async () => {
    await app.go(0, "C:\\Windows\\System32");
    const total = await js(`parseInt(${panel(0)}.querySelector('.spacer').style.height) / 28`);
    const painted = await js(`${panel(0)}.querySelectorAll('.row').length`);
    check("only visible rows are rendered", total > 2000 && painted < 100, `${total} entries, ${painted} rows`);
    await key("End");
    check("End jumps to the last entry", await js(`!!${panel(0)}.querySelector('.row.cursor')`));
  });

  await app.screenshot(path.join(work, `local-${lang}.png`));
}
