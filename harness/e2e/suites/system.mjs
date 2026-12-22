// OPT-IN: touches the user's Windows session. It overwrites and then empties the
// clipboard, and leaves one small test file in the Recycle Bin.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../lib/app.mjs";

const clipboard = (command) =>
  execFileSync("powershell", ["-NoProfile", "-STA", "-Command", "Add-Type -AssemblyName System.Windows.Forms; " + command])
    .toString()
    .trim();

/** There is only one clipboard. */
export const alone = true;

export default async function ({ app, check, step, dir, lang, t }) {
  const { key, click, row, list, panel, modalText, button, idle } = app;
  const target = path.join(dir, "target");
  fs.mkdirSync(target, { recursive: true });
  const shared = path.join(dir, "from-explorer.txt");
  const recycled = path.join(dir, "commander-recycle-test.txt");
  fs.writeFileSync(shared, "x\n");
  fs.writeFileSync(recycled, "Commander harness test file\n");

  await app.open({ left: dir, right: target, lang });

  await step("clipboard shared with File Explorer", async () => {
    await click(row(0, "from-explorer.txt"));
    await key("c", { ctrl: true });
    await sleep(500);
    const listed = clipboard("[Windows.Forms.Clipboard]::GetFileDropList() -join '|'");
    check("Ctrl+C offers the file to other programs", listed.toLowerCase() === shared.toLowerCase(), listed);
    clipboard(`$c = New-Object System.Collections.Specialized.StringCollection; [void]$c.Add('${shared}'); [Windows.Forms.Clipboard]::SetFileDropList($c)`);
    await click(`${panel(1)}.querySelector('.status')`);
    await click(list(1));
    await key("v", { ctrl: true });
    await idle();
    check("Ctrl+V pastes files copied elsewhere", fs.existsSync(path.join(target, "from-explorer.txt")));
    clipboard("[Windows.Forms.Clipboard]::Clear()");
  });

  await step("text", async () => {
    await click(row(0, "from-explorer.txt"));
    await key("c", { ctrl: true, shift: true });
    await sleep(500);
    const copied = clipboard("[Windows.Forms.Clipboard]::GetText()");
    check("Ctrl+Shift+C copies the path", copied.toLowerCase() === shared.toLowerCase(), copied);
    await key("ArrowDown", { ctrl: true });
    await app.type("echo text of the output");
    await key("Enter");
    await app.waitFor(`document.querySelector('.console pre').textContent.includes('text of the output\\n')`);
    await app.js(`document.querySelector('.console pre').focus()`);
    await key("a", { ctrl: true });
    await key("c", { ctrl: true });
    await sleep(300);
    const output = clipboard("[Windows.Forms.Clipboard]::GetText()");
    check("Ctrl+C in the output copies its text and not the files", output.includes("text of the output"), output);
    await key("o", { ctrl: true });
    clipboard("[Windows.Forms.Clipboard]::Clear()");
  });

  await step("Recycle Bin", async () => {
    await click(row(0, "commander-recycle-test.txt"));
    await key("F8");
    const what = t("common.quoted", { name: "commander-recycle-test.txt" });
    check("F8 offers the Recycle Bin", (await modalText()).includes(t("actions.recycle", { what })), await modalText());
    await button(t("verb.delete"));
    await idle();
    check("the file is gone", !fs.existsSync(recycled));
  });
}
