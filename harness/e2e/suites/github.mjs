// The GitHub drive against a local stand-in: token, repositories, one commit per
// file, and the cases where something fails half way. Never talks to github.com.
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../lib/app.mjs";
import { startGithub, TOKEN } from "../servers/github.mjs";

let github;

export async function start() {
  github = await startGithub();
  return { env: { COMMANDER_GITHUB_API: github.url }, stop: github.stop };
}

export default async function ({ app, check, step, dir, lang, t }) {
  const { js, key, type, click, row, rows, panel, button, modalText, waitFor, idle, go } = app;
  const local = path.join(dir, "local");
  const down = path.join(dir, "down");
  fs.mkdirSync(path.join(local, "upload", "sub", "empty"), { recursive: true });
  fs.mkdirSync(down, { recursive: true });
  // Every byte value: binary files must arrive untouched.
  const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
  fs.writeFileSync(path.join(local, "upload", "data.bin"), binary);
  fs.writeFileSync(path.join(local, "upload", "sub", "año ñ #1.txt"), "accents\n");
  fs.writeFileSync(path.join(local, "move me.txt"), "moved\n");
  fs.writeFileSync(path.join(local, "fail.txt"), "must stay\n");

  const driveButton = (i) => `${panel(i)}.querySelector('.drive.github')`;
  const listed = async (i, name) => (await rows(i)).includes(name);
  const appears = (i, name) => waitFor(`!!${row(i, name)}`);
  const vanishes = (i, name) => waitFor(`!${row(i, name)}`);
  const dialogSays = (text) => waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`);
  const confirmPrompt = async () => {
    await key("Enter");
    await idle();
  };
  /** F5 or F6 from the panel holding the cursor into the other one. */
  const send = async (i, name, functionKey) => {
    await click(row(i, name));
    await key(functionKey);
    await confirmPrompt();
  };
  const dated = (name) => new RegExp(`^${name} - \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$`);

  await app.open({ left: local, right: local, lang });

  await step("a wrong token is rejected, a good one connects", async () => {
    await click(driveButton(1));
    await dialogSays(t("github.connectTitle"));
    await type("wrong-token");
    await key("Enter");
    await dialogSays("GitHub");
    await waitFor(`document.querySelector('.modal-title')?.textContent && [...document.querySelectorAll('.modal')].at(-1).innerText.includes(${JSON.stringify(t("common.errorTitle"))})`);
    check("the rejection is explained", (await modalText()).includes(t("common.errorTitle")), await modalText());
    await button(t("common.ok"));
    await waitFor(`!!document.querySelector('.github-connect input')`);
    await type(TOKEN);
    await key("Enter");
    await idle();
    await appears(1, "notes");
    check("repositories are listed as folders", await listed(1, "notes"));
    const stored = await js(`JSON.stringify(localStorage)`);
    check("the token is not kept by the interface", !stored.includes(TOKEN), stored);
    await app.screenshot(path.join(dir, `github-${lang}.png`));
  });

  await step("browse and download", async () => {
    await click(row(1, "notes"));
    await key("Enter");
    await appears(1, "docs");
    check("the repository contents are shown", (await listed(1, "readme.md")) && (await listed(1, "docs")));
    await key("Backspace");
    await appears(1, "notes");
    await go(0, down);
    await send(1, "notes", "F5");
    await appears(0, "notes");
    check("a repository can be copied to disk", fs.readFileSync(path.join(down, "notes", "docs", "guide.txt"), "utf8") === "a guide\n");
  });

  await step("repositories are protected", async () => {
    await click(row(1, "notes"));
    for (const [name, press] of [["delete", "F8"], ["move", "F6"], ["rename", "F2"]]) {
      await key(press);
      await dialogSays(t("github.reposProtected"));
      check(`a repository cannot be changed: ${name}`, true);
      await key("Escape");
      await idle();
    }
    check("it is still there", github.names().includes("notes"));
  });

  await step("a new folder at the top is a private repository", async () => {
    await click(row(1, "notes"));
    await key("F7");
    check("the dialog says so", (await modalText()).includes(t("actions.repositoryName")), await modalText());
    await type("demo-repo");
    await confirmPrompt();
    await appears(1, "demo-repo");
    check("created as private", github.repo("demo-repo")?.private === true);
    await key("F7");
    await type("with space");
    await key("Enter");
    await dialogSays(t("common.errorTitle"));
    check("names GitHub would change are refused", !github.names().includes("with space"), github.names().join());
    await key("Escape");
    await idle();
  });

  await step("copying a folder commits every file to main", async () => {
    await click(row(1, "demo-repo"));
    await key("Enter");
    await go(0, local);
    await send(0, "upload", "F5");
    await appears(1, "upload");
    check(
      "all files arrived",
      github.files("demo-repo").join() === "upload/data.bin,upload/sub/año ñ #1.txt,upload/sub/empty/.gitkeep",
      github.files("demo-repo").join(),
    );
    check("binary contents are intact", github.content("demo-repo", "upload/data.bin")?.equals(binary) === true);
    const log = github.log("demo-repo");
    check("one commit per file", log.length === 3, log.join(" / "));
    check(
      "messages carry the file name and the date",
      log.some((m) => dated("data\\.bin").test(m)) && log.some((m) => dated("año ñ #1\\.txt").test(m)),
      log.join(" / "),
    );
    check("the branch is main", github.repo("demo-repo").default_branch === "main", github.repo("demo-repo").default_branch);
  });

  await step("overwriting asks first", async () => {
    await go(0, path.join(local, "upload"));
    fs.writeFileSync(path.join(local, "upload", "data.bin"), "new contents");
    await click(row(1, "upload"));
    await key("Enter");
    await appears(1, "data.bin");
    await click(row(0, "data.bin"));
    await key("F5");
    await key("Enter");
    await dialogSays(t("job.existsTitle"));
    check("nothing is written before answering", github.content("demo-repo", "upload/data.bin").equals(binary));
    await button(t("job.overwrite"));
    await idle();
    check("then it is replaced", github.content("demo-repo", "upload/data.bin").toString() === "new contents");
  });

  await step("a file changed by someone else is not overwritten", async () => {
    github.change("demo-repo", "upload/data.bin", "from someone else");
    await click(row(1, "data.bin"));
    await key("F8");
    await button(t("verb.delete"));
    await dialogSays("upload/data.bin");
    check("the newer version survives", github.content("demo-repo", "upload/data.bin")?.toString() === "from someone else");
    await key("Escape");
    await idle();
  });

  await step("moving from disk removes the source after the commit", async () => {
    await go(0, local);
    await send(0, "move me.txt", "F6");
    await appears(1, "move me.txt");
    check("committed", github.content("demo-repo", "upload/move me.txt")?.toString() === "moved\n");
    check("removed from disk", !fs.existsSync(path.join(local, "move me.txt")));
  });

  await step("a failed upload keeps the source", async () => {
    github.failing.add("upload/fail.txt");
    await click(row(0, "fail.txt"));
    await key("F6");
    await key("Enter");
    await dialogSays("simulated failure");
    check("the source is still on disk", fs.existsSync(path.join(local, "fail.txt")));
    await key("Escape");
    await idle();
    github.failing.clear();
  });

  await step("renaming is one commit", async () => {
    const before = github.log("demo-repo").length;
    await click(row(1, "move me.txt"));
    await key("F2");
    await js(`document.querySelector('.modal input').select()`);
    await type("renamed.txt");
    await confirmPrompt();
    await appears(1, "renamed.txt");
    const files = github.files("demo-repo");
    check("the file has its new name", files.includes("upload/renamed.txt") && !files.includes("upload/move me.txt"), files.join());
    check("with one commit", github.log("demo-repo").length === before + 1 && dated("renamed\\.txt").test(github.log("demo-repo")[0]));
  });

  await step("delete commits and says what happens", async () => {
    await click(row(1, "renamed.txt"));
    await key("F8");
    const expected = t("actions.deleteGithub", { what: t("common.quoted", { name: "renamed.txt" }) });
    check("asks for confirmation", (await modalText()).includes(expected), await modalText());
    await button(t("verb.delete"));
    await idle();
    await vanishes(1, "renamed.txt");
    check("removed with a commit", !github.files("demo-repo").includes("upload/renamed.txt") && dated("renamed\\.txt").test(github.log("demo-repo")[0]));
  });

  await step("edit a file in place", async () => {
    await click(row(1, "sub"));
    await key("Enter");
    await appears(1, "año ñ #1.txt");
    await click(row(1, "año ñ #1.txt"));
    await key("F4");
    await waitFor(`!!document.querySelector('.editor')`);
    await type("EDITED ");
    await key("s", { ctrl: true });
    await sleep(800);
    const text = github.content("demo-repo", "upload/sub/año ñ #1.txt").toString();
    check("saving commits the change", text.startsWith("EDITED accents"), text);
    await key("Escape");
    await idle();
  });

  await step("folders: create, move and delete", async () => {
    await go(1, "github:/demo-repo");
    await appears(1, "upload");
    await click(row(1, "upload"));
    await key("F7");
    await type("drafts");
    await confirmPrompt();
    await appears(1, "drafts");
    check("an empty folder is kept with a placeholder", github.files("demo-repo").includes("drafts/.gitkeep"), github.files("demo-repo").join());

    await go(0, "github:/demo-repo/upload");
    const before = github.log("demo-repo").length;
    await click(row(0, "sub"));
    await key("F6");
    await js(`document.querySelector('.modal input').select()`);
    await type("github:/demo-repo/drafts");
    await confirmPrompt();
    const files = github.files("demo-repo");
    check("moved inside the repository", files.includes("drafts/sub/año ñ #1.txt") && !files.some((f) => f.startsWith("upload/sub/")), files.join());
    check("one commit per moved file", github.log("demo-repo").length === before + 2, github.log("demo-repo").slice(0, 3).join(" / "));

    await go(1, "github:/demo-repo/drafts");
    await appears(1, "sub");
    await click(row(1, "sub"));
    await key("F8");
    await button(t("verb.delete"));
    await idle();
    await vanishes(1, "sub");
    check("a folder is deleted file by file", !github.files("demo-repo").some((f) => f.startsWith("drafts/sub/")), github.files("demo-repo").join());
  });

  await step("moving to disk deletes only after downloading", async () => {
    await go(0, down);
    await go(1, "github:/demo-repo/upload");
    await appears(1, "data.bin");
    await send(1, "data.bin", "F6");
    await appears(0, "data.bin");
    check("downloaded", fs.readFileSync(path.join(down, "data.bin"), "utf8") === "from someone else");
    check("removed from GitHub", !github.files("demo-repo").includes("upload/data.bin"), github.files("demo-repo").join());
  });

  await step("copying a folder to the top creates a repository", async () => {
    await go(1, "github:");
    fs.mkdirSync(path.join(local, "second"), { recursive: true });
    fs.writeFileSync(path.join(local, "second", "a.txt"), "a\n");
    await go(0, local);
    await appears(0, "second");
    await send(0, "second", "F5");
    await appears(1, "second");
    check("a private repository with the files", github.repo("second")?.private === true && github.files("second").join() === "a.txt");
  });

  await step("refresh shows changes made elsewhere", async () => {
    await click(row(1, "second"));
    await key("Enter");
    await appears(1, "a.txt");
    github.change("second", "outside.txt", "x");
    await click(`${panel(1)}.querySelector('.pathbar button[title^=${JSON.stringify(t("panel.refresh"))}]')`);
    await appears(1, "outside.txt");
    check("the new file is listed", true);
  });

  await step("disconnect", async () => {
    await go(0, "github:");
    await click(`[...${panel(1)}.querySelectorAll('.pathbar button')].find(b => b.textContent === ${JSON.stringify(t("panel.disconnect"))})`);
    await button(t("panel.disconnect"));
    await idle();
    await waitFor(`![...document.querySelectorAll('.pathbar .path')].some(e => e.textContent.startsWith('GitHub'))`);
    check("both panels leave GitHub", true);
    await click(driveButton(1));
    await dialogSays(t("github.connectTitle"));
    check("the token is asked for again", true);
    await key("Escape");
    await idle();
  });
}
