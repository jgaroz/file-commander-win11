// Work that must not be lost: the editor, files changed by other programs, operations
// in the background, closing the window, and folders or tabs that change quickly.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../lib/app.mjs";
import { sandbox } from "../lib/files.mjs";

export default async function ({ app, check, step, dir, work, lang, t }) {
  const { js, key, type, click, row, panel, modalText, button, waitFor, idle } = app;
  const { at, put, read, remove } = sandbox(dir);
  const A = at("a");
  const B = at("b");
  fs.mkdirSync(B, { recursive: true });
  put("a/one.txt", "one");
  put("a/two.txt", "two");

  await app.open({ left: A, right: B, lang });

  await step("changes made by other programs appear on their own", async () => {
    put("a/appears.txt", "new");
    await waitFor(`!!${row(0, "appears.txt")}`);
    remove("a/appears.txt");
    await waitFor(`!${row(0, "appears.txt")}`);
    check("a file created and deleted outside is noticed", true);
  });

  await step("one slow answer does not stop the watching", async () => {
    // Delays a single question about whether the folder changed.
    await js(`{ const real = window.fetch; window.__delayed = 0;
      window.fetch = async (...args) => {
        if (String(args[0]?.url ?? args[0]).includes('folder_stamp') && !window.__delayed++) {
          await new Promise((done) => setTimeout(done, 1500));
          window.fetch = real;
        }
        return real(...args);
      }; }`);
    await waitFor(`window.__delayed > 0`);
    await sleep(1600);
    const start = Date.now();
    put("a/late.txt", "new");
    await waitFor(`!!${row(0, "late.txt")}`, 40000);
    const took = Date.now() - start;
    remove("a/late.txt");
    await waitFor(`!${row(0, "late.txt")}`);
    check("changes are still noticed within seconds", took < 6000, `${took} ms`);
  });

  await step("find, replace and go to a line in the editor", async () => {
    put("a/long.txt", Array.from({ length: 400 }, (_, i) => `line ${i + 1} apple`).join("\n"));
    await waitFor(`!!${row(0, "long.txt")}`);
    await click(row(0, "long.txt"));
    await key("F3");
    await waitFor(`!!document.querySelector('.text-view')`);
    await key("f", { ctrl: true });
    await type("line 300");
    await waitFor(`document.querySelector('.find-count').textContent === ${JSON.stringify(t("find.count", { n: 1, total: 1 }))}`);
    check("the viewer scrolls to what it finds", await js(`document.querySelector('.text-view').scrollTop > 1000 && CSS.highlights.get('found').size === 1`));
    await key("Escape");
    await key("Escape");
    await idle();

    await key("F4");
    await waitFor(`!!document.querySelector('.editor')`);
    await key("g", { ctrl: true });
    await type("250");
    await key("Enter");
    await waitFor(`document.querySelector('.editor-state').textContent.startsWith(${JSON.stringify(t("viewer.position", { line: 250, column: 1 }))})`);
    check("Ctrl+G goes to a line", true);
    await key("f", { ctrl: true });
    await type("apple");
    await js(`document.querySelectorAll('.findbar input[type=text]')[1].focus()`);
    await type("pear");
    await button(t("find.replaceAll"));
    check("replaces all", await js(`!document.querySelector('.editor').value.includes('apple') && document.querySelector('.editor').value.split('pear').length === 401`));
    await key("Escape");
    await key("z", { ctrl: true });
    await sleep(200);
    check("Ctrl+Z undoes it", await js(`document.querySelector('.editor').value.split('apple').length === 401`));
    await key("F5");
    await key("r", { ctrl: true });
    check("the page is never reloaded while editing", await js(`!!document.querySelector('.editor')`));
    await type("X");

    // Another program saves the file meanwhile.
    put("a/long.txt", "changed by someone else, with another size");
    await key("s", { ctrl: true });
    await waitFor(`document.querySelectorAll('.modal').length === 2`);
    check("warns before overwriting what others changed", (await modalText()).includes(t("viewer.changedOutside", { name: "long.txt" })), await modalText());
    await button(t("common.cancel"));
    check("and does not touch it", read("a/long.txt").startsWith("changed by someone else"));
  });

  await step("quitting does not lose work", async () => {
    // Without /F, Windows asks the window to close, as its X button does.
    execFileSync("taskkill", ["/PID", String(app.child.pid)]);
    await waitFor(`document.body.innerText.includes(${JSON.stringify(t("quit.title"))})`);
    check("closing the window warns about unsaved changes", (await modalText()).includes(t("quit.unsaved")), await modalText());
    await app.screenshot(path.join(work, `guards-quit-${lang}.png`));
    await button(t("common.cancel"));
    await key("Escape");
    check("so does closing the editor", (await modalText()).includes(t("viewer.unsaved", { name: "long.txt" })), await modalText());
    await button(t("viewer.discard"));
    await idle();
  });

  await step("a file from a ZIP edited with another program", async () => {
    // A program that changes itself: no need to open a real editor.
    const script = at("a/self.cmd");
    fs.writeFileSync(script, '@echo off\r\necho rem changed>>"%~f0"\r\n');
    execFileSync("powershell", ["-NoProfile", "-Command", `Compress-Archive -LiteralPath '${script}' -DestinationPath '${at("a/self.zip")}' -Force`]);
    await app.go(0, at("a", "self.zip"));
    await waitFor(`!!${row(0, "self.cmd")}`);
    await click(row(0, "self.cmd"));
    await key("Enter");
    await button(t("run.run"));
    await waitFor(`document.body.innerText.includes(${JSON.stringify(t("edits.title"))})`, 15000);
    check("offers to update the original", (await modalText()).includes(t("edits.changed", { name: "self.cmd" })), await modalText());
    await button(t("edits.save"));
    await idle();
    await app.go(0, A);
    const out = at("unpacked");
    execFileSync("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${at("a/self.zip")}' -DestinationPath '${out}' -Force`]);
    check("the ZIP holds the new version", fs.readFileSync(path.join(out, "self.cmd"), "utf8").includes("rem changed"));
  });

  await step("in the background", async () => {
    const big = at("a/big.bin");
    const handle = fs.openSync(big, "w");
    fs.ftruncateSync(handle, 3 * 1024 ** 3);
    fs.closeSync(handle);
    await waitFor(`!!${row(0, "big.bin")}`);
    await click(row(0, "big.bin"));
    await key("F5");
    await js(`{ const seen = new MutationObserver(() => {
      const b = [...document.querySelectorAll('.modal-buttons button')].find(b => b.textContent === ${JSON.stringify(t("job.background"))});
      if (b) { seen.disconnect(); b.click(); } });
      seen.observe(document.body, { childList: true, subtree: true }); }`);
    await key("Enter");
    await waitFor(`!!document.querySelector('.job')`);
    check("the panels can be used while it copies", !(await js(`!!document.querySelector('.overlay')`)));
    await app.screenshot(path.join(work, `guards-background-${lang}.png`));
    await click(`document.querySelector('.job button')`);
    await waitFor(`!document.querySelector('.job')`, 20000);
    await idle();
    check("and it can be cancelled there", !fs.readdirSync(B).some((n) => n.startsWith("big") || n.startsWith("~cmdr")), fs.readdirSync(B).join());
    fs.rmSync(big);
  });

  await step("a folder that disappears", async () => {
    put("a/gone/deep/x.txt", "x");
    await app.go(0, at("a", "gone", "deep"));
    await waitFor(`!!${row(0, "x.txt")}`);
    remove("a/gone");
    await waitFor(`!!${row(0, "two.txt")}`);
    check("the panel goes up to one that exists", true);
  });

  await step("tabs opened quickly", async () => {
    await app.go(1, B);
    for (const target of [A, B, dir]) {
      await key("t", { ctrl: true });
      await app.go(1, target);
    }
    // Two changes in a row: the last one wins and nothing gets mixed up.
    await js(`{ const tabs = ${panel(1)}.querySelectorAll('.tab'); tabs[1].click(); tabs[0].click(); }`);
    await sleep(800);
    const state = await js(`(() => { const p = ${panel(1)}; return p.querySelector('.path').textContent + '|' + p.querySelector('.tab.active').title; })()`);
    check("tab, path and files agree", state === `${B}|${B}`, state);
  });

  await step("closing with nothing pending", async () => {
    execFileSync("taskkill", ["/PID", String(app.child.pid)]);
    for (let i = 0; i < 50 && app.child.exitCode === null; i++) await sleep(100);
    check("the application ends without asking", app.child.exitCode === 0, String(app.child.exitCode));
  });
}
