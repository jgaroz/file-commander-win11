// Session manager: create, edit, delete, persistence, passwords never stored and
// migration of the profiles saved by version 1.0. Needs no server.
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../lib/app.mjs";

export default async function ({ app, check, step, dir, work, lang, t }) {
  const { js, key, click, tool, modalText, button, waitFor, idle, fill } = app;
  fs.mkdirSync(dir, { recursive: true });

  const stored = () => js(`localStorage.getItem('commander.sessions') ?? '[]'`);
  const names = () => js(`[...document.querySelectorAll('.session-name')].map(e => e.textContent)`);
  const session = (name) => `[...document.querySelectorAll('.session')].find(b => b.firstChild.textContent === ${JSON.stringify(name)})`;
  const action = (key) => `[...document.querySelectorAll('.session-actions button')].find(b => b.textContent === ${JSON.stringify(t(key))})`;
  const open = async () => {
    await click(tool("net"));
    await waitFor(`!!document.querySelector('.session-list')`);
    await sleep(200);
  };
  const close = async () => {
    await key("Escape");
    await idle();
  };
  const restart = async () => {
    await js(`window.__previous = true; location.reload()`);
    await sleep(500);
    await waitFor(`!window.__previous && !!document.querySelector('.tool') && document.querySelectorAll('.pathbar .path').length === 2`);
    await sleep(500);
  };

  await app.open({ left: dir, right: dir, lang });

  await step("profiles from version 1.0 are kept", async () => {
    await js(`localStorage.setItem('commander.servers', JSON.stringify([{ protocol: 'ftp', host: 'old.example.com', port: '2100', user: 'ana', keyPath: '' }]))`);
    await open();
    check("the old profile is listed as a session", (await names()).join() === "ana@old.example.com:2100", (await names()).join());
    check("the old storage is removed", (await js(`localStorage.getItem('commander.servers')`)) === null);
    await close();
  });

  await step("create a session", async () => {
    await open();
    await click(action("connect.new"));
    await click(action("connect.save"));
    check("a server is required", (await modalText()).includes(t("connect.needHost")), await modalText());
    await fill(t("connect.name"), "Backup server");
    await fill(t("connect.server"), "backup.example.com");
    await fill(t("connect.port"), "2222");
    await fill(t("connect.user"), "tester");
    await fill(t("connect.password"), "do-not-store-me");
    await fill(t("connect.folder"), "/public");
    await click(action("connect.save"));
    check("it appears in the list", (await names()).join() === "ana@old.example.com:2100,Backup server", (await names()).join());
    check("the password is not stored", !(await stored()).includes("do-not-store-me"), await stored());
    await app.screenshot(path.join(work, `sessions-${lang}.png`));
    await close();
  });

  await step("sessions survive a restart", async () => {
    await restart();
    await open();
    await click(session("Backup server"));
    const form = await js(`[...document.querySelectorAll('.session-form input')].map(i => i.value)`);
    check("the form shows the saved data", ["Backup server", "backup.example.com", "2222", "tester", "/public"].every((v) => form.includes(v)), form.join());
    check("the password field starts empty", (await js(`document.querySelector('.session-form input[type=password]').value`)) === "");
  });

  await step("edit a session", async () => {
    await fill(t("connect.name"), "Archive");
    await click(action("connect.save"));
    check("renamed without duplicating", (await names()).join() === "ana@old.example.com:2100,Archive", (await names()).join());
  });

  await step("delete a session", async () => {
    await click(session("Archive"));
    await key("Delete");
    check("asks first", (await modalText()).includes(t("connect.deleteQuestion", { name: "Archive" })), await modalText());
    await button(t("verb.delete"));
    await sleep(300);
    check("removed from the list", (await names()).join() === "ana@old.example.com:2100", (await names()).join());
    await close();
  });

  await step("a failed connection is not saved", async () => {
    await open();
    await click(action("connect.new"));
    await js(`{ const s = document.querySelector('.modal select'); s.value = 'ftp'; s.dispatchEvent(new Event('change')); }`);
    await fill(t("connect.server"), "127.0.0.1");
    await fill(t("connect.port"), "1");
    await key("Enter");
    await waitFor(`document.body.innerText.includes(${JSON.stringify(t("common.errorTitle"))})`, 30000);
    await key("Escape");
    await idle();
    check("only the earlier session remains", JSON.parse(await stored()).length === 1, await stored());
  });
}
