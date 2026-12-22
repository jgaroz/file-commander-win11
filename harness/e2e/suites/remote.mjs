// FTP and SFTP (password and key) against throwaway servers on 127.0.0.1.
// Needs Python with harness/e2e/servers/requirements.txt and OpenSSH's ssh-keygen.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../lib/app.mjs";

const PASSPHRASE = "secret phrase";

/** A Python interpreter with the server libraries (HARNESS_PYTHON, or a private venv). */
function python(root, work) {
  if (process.env.HARNESS_PYTHON) return process.env.HARNESS_PYTHON;
  const venv = path.join(work, "venv");
  const exe = path.join(venv, "Scripts", "python.exe");
  if (!fs.existsSync(exe)) {
    console.log("Creating a Python environment for the test servers…");
    execFileSync("python", ["-m", "venv", venv], { stdio: "inherit" });
    const requirements = path.join(root, "harness", "e2e", "servers", "requirements.txt");
    execFileSync(exe, ["-m", "pip", "install", "--quiet", "-r", requirements], { stdio: "inherit" });
  }
  return exe;
}

/** Once, before the languages start at the same time. */
export function prepare({ root, work }) {
  python(root, work);
}

/** Starts both servers, on free ports unless `ports` says which ones. */
async function startServers(root, work, dir, ports = []) {
  const script = path.join(root, "harness", "e2e", "servers", "servers.py");
  const server = spawn(python(root, work), ["-I", script, dir, ...ports.map(String)], { stdio: ["ignore", "pipe", "inherit"] });
  const [ftp, sftp] = await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => {
      const ready = /ready (\d+) (\d+)/.exec(d.toString());
      if (ready) resolve(ready.slice(1).map(Number));
    });
    server.on("exit", (code) => reject(new Error(`test servers exited with code ${code}`)));
  });
  return { ftp, sftp, stop: () => server.kill() };
}

export default async function ({ app, check, step, dir, work, root, lang, t }) {
  const { js, key, type, click, drag, row, list, panel, tool, modalText, button, waitFor, idle, fill } = app;
  const local = path.join(dir, "local");
  fs.mkdirSync(path.join(local, "upload", "inside"), { recursive: true });
  // Larger than several buffers, to exercise chunked transfers.
  const big = Buffer.alloc(3 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 9)) & 255;
  fs.writeFileSync(path.join(local, "upload", "big.bin"), big);
  fs.writeFileSync(path.join(local, "upload", "inside", "año ñ.txt"), "remote contents\n");

  const old = new Date("2020-02-29T12:34:56Z");
  fs.utimesSync(path.join(local, "upload", "big.bin"), old, old);

  const keyFile = path.join(dir, "key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", PASSPHRASE, "-f", keyFile]);

  let server = await startServers(root, work, dir);
  const disconnect = `[...${panel(1)}.querySelectorAll('.pathbar button')].find(b => b.textContent === ${JSON.stringify(t("panel.disconnect"))})`;
  const connected = `!!${disconnect}`;

  const connect = async (protocol, port, useKey) => {
    await click(`${panel(1)}.querySelector('.status')`);
    await click(tool("net"));
    await click(`[...document.querySelectorAll('.session-actions button')].find(b => b.textContent === ${JSON.stringify(t("connect.new"))})`);
    await js(`{ const s = document.querySelector('.modal select'); s.value = '${protocol}'; s.dispatchEvent(new Event('change')); }`);
    await fill(t("connect.server"), "127.0.0.1");
    await fill(t("connect.port"), String(port));
    await fill(t("connect.user"), "tester");
    if (useKey) await fill(t("connect.keyFile"), keyFile);
    await fill(t("connect.password"), useKey ? PASSPHRASE : "tester");
    await key("Enter");
  };

  try {
    await app.open({ left: local, right: local, lang });

    for (const [protocol, port, useKey] of [["ftp", server.ftp], ["sftp", server.sftp], ["sftp", server.sftp, true]]) {
      const tag = useKey ? "sftp with key" : protocol;
      const served = path.join(dir, protocol);
      for (const name of fs.readdirSync(served)) fs.rmSync(path.join(served, name), { recursive: true, force: true });
      await step(tag, async () => {
        await app.go(0, local);
        await connect(protocol, port, useKey);
        if (protocol === "sftp") {
          await waitFor(`document.body.innerText.includes(${JSON.stringify(t("connect.identity"))}) || ${connected}`);
          if ((await modalText()).includes(t("connect.identity"))) await button(t("connect.trust"));
        }
        await waitFor(connected);
        check(`${tag}: connects`, true);

        await click(row(0, "upload"));
        await key("F5");
        await key("Enter");
        await idle();
        await waitFor(`!!${row(1, "upload")}`);
        check(`${tag}: uploads a folder`, fs.readFileSync(path.join(served, "upload", "big.bin")).equals(big));

        const date = fs.statSync(path.join(served, "upload", "big.bin")).mtime;
        check(`${tag}: keeps the date of what it uploads`, date.toISOString() === old.toISOString(), date.toISOString());

        // The test server drops the connections when this file appears.
        fs.writeFileSync(path.join(dir, "drop"), "");
        await sleep(1200);
        await click(row(1, "upload"));
        await key("Enter");
        // The copy that follows finds its own connection dropped too.
        await waitFor(`!!${row(1, "inside")}`, 15000);
        check(`${tag}: reconnects when the server drops the connection`, true);

        // Overwriting: the new version replaces the old one, with nothing left behind.
        fs.writeFileSync(path.join(served, "upload", "note.txt"), "old version, longer");
        fs.writeFileSync(path.join(local, "note.txt"), "new version");
        await key("r", { ctrl: true });
        await waitFor(`!!${row(0, "note.txt")} && !!${row(1, "note.txt")}`);
        await click(row(0, "note.txt"));
        await key("F5");
        await key("Enter");
        await waitFor(`document.body.innerText.includes(${JSON.stringify(t("job.existsTitle"))})`);
        await button(t("job.overwrite"));
        await idle();
        check(`${tag}: overwrites a file`, fs.readFileSync(path.join(served, "upload", "note.txt"), "utf8") === "new version");
        await click(row(1, "note.txt"));
        await key("F4");
        await waitFor(`!!document.querySelector('.editor')`);
        await type("edited ");
        await key("s", { ctrl: true });
        await waitFor(`document.querySelector('.editor-state').textContent.indexOf(${JSON.stringify(t("viewer.modified"))}) < 0`);
        await key("Escape");
        await idle();
        const names = fs.readdirSync(path.join(served, "upload")).sort().join();
        check(`${tag}: edits a file in place`, fs.readFileSync(path.join(served, "upload", "note.txt"), "utf8") === "edited new version" && names === "big.bin,inside,note.txt", names);
        fs.rmSync(path.join(served, "upload", "note.txt"));
        fs.rmSync(path.join(local, "note.txt"));
        await key("r", { ctrl: true });
        await waitFor(`!${row(1, "note.txt")}`);
        await click(row(1, "big.bin"));
        await key("F2");
        await js(`document.querySelector('.modal input').select()`);
        await type("renamed.bin");
        await key("Enter");
        await idle();
        check(`${tag}: renames`, fs.existsSync(path.join(served, "upload", "renamed.bin")));

        await click(row(1, "inside"));
        await key("Enter");
        await waitFor(`!!${row(1, "año ñ.txt")}`);
        await click(row(1, "año ñ.txt"));
        await key("F3");
        await waitFor(`!!document.querySelector('.text-view')`);
        check(`${tag}: viewer and non-ASCII names`, (await js(`document.querySelector('.text-view').textContent`)).includes("remote contents"));
        await key("Escape");
        await idle();
        await key("Backspace");
        await waitFor(`!!${row(1, "renamed.bin")}`);

        fs.rmSync(path.join(local, "renamed.bin"), { force: true });
        await drag(row(1, "renamed.bin"), list(0));
        await button(t("verb.copy"));
        await idle();
        check(`${tag}: downloads by dragging`, fs.readFileSync(path.join(local, "renamed.bin")).equals(big));

        await key("Backspace");
        await waitFor(`!!${row(1, "upload")}`);
        await click(row(1, "upload"));
        await key("F8");
        await button(t("verb.delete"));
        await idle();
        check(`${tag}: deletes a remote folder`, !fs.existsSync(path.join(served, "upload")));
        await click(disconnect);
        await sleep(500);
      });
    }

    await step("reconnect from a saved session", async () => {
      fs.mkdirSync(path.join(dir, "sftp", "start-here", "marker"), { recursive: true });
      await click(tool("net"));
      // The three connections above were saved as two sessions (FTP and SFTP).
      check("successful connections were saved", (await js(`document.querySelectorAll('.session').length`)) === 2);
      await click(`[...document.querySelectorAll('.session')].find(b => b.title.startsWith('sftp:'))`);
      await fill(t("connect.folder"), "/start-here");
      await click(`[...document.querySelectorAll('.session-form .session-actions button')][0]`);
      await key("Escape");
      await idle();
      await js(`{ const s = JSON.parse(localStorage.getItem('commander.sessions')); 
        s.find(x => x.protocol === 'sftp').keyPath = ${JSON.stringify(keyFile)};
        localStorage.setItem('commander.sessions', JSON.stringify(s)); }`);
      await click(tool("net"));
      await click(`[...document.querySelectorAll('.session')].find(b => b.title.startsWith('sftp:'))`);
      await fill(t("connect.password"), PASSPHRASE);
      await key("Enter");
      await waitFor(connected);
      await waitFor(`!!${row(1, "marker")}`);
      check("opens the session's start folder", true);
      const stored = await js(`localStorage.getItem('commander.sessions')`);
      check("no passphrase or password is stored", !stored.includes(PASSPHRASE) && !stored.includes('"password"'), stored);
      await click(disconnect);
      await sleep(500);
    });

    await step("changed host key", async () => {
      // A restarted server has a new host key, which must be reported as changed.
      server.stop();
      await sleep(1000);
      server = await startServers(root, work, dir, [server.ftp, server.sftp]);
      await connect("sftp", server.sftp, false);
      await waitFor(`document.body.innerText.includes(${JSON.stringify(t("connect.identity"))})`);
      check("warns that the server identity changed", (await modalText()).includes(t("connect.keyChanged")), await modalText());
      await key("Escape");
      await idle();
    });
  } finally {
    server.stop();
  }
}
