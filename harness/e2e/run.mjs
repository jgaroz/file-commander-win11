// End-to-end runner: `npm run e2e -- [suites] [--lang es|en|both] [--exe path] [--no-build] [--parallel n] [--admin]`.
// Several suites run at the same time, each with its own application and profile.
// See harness/README.md.
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { translator } from "../lib/dictionaries.mjs";
import { BROWSER_ARGUMENTS, launch } from "./lib/app.mjs";

const root = path.join(import.meta.dirname, "..", "..");
const work = path.join(root, "harness", ".work");
const DEFAULT = ["local", "tools", "guards", "i18n", "sessions", "github"];
const ALL = [...DEFAULT, "remote"];
const KNOWN = [...ALL, "system"];

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && !!args.splice(i, 1);
};
const lang = option("--lang") ?? "both";
const customExe = option("--exe");
const noBuild = flag("--no-build");
const admin = flag("--admin");
/** Applications open at the same time. */
const parallel = Number(option("--parallel") ?? 6);
const suites = args.length === 0 ? DEFAULT : args.flatMap((a) => (a === "all" ? ALL : [a]));
for (const name of suites) {
  if (!KNOWN.includes(name)) throw new Error(`unknown suite "${name}" (available: ${KNOWN.join(", ")}, all)`);
}

const exe = customExe ?? path.join(root, "src-tauri", "target", "debug", "commander.exe");
if (!customExe && !noBuild) {
  console.log("Building the debug application…");
  execSync("npx tauri build --debug --no-bundle", { cwd: root, stdio: "inherit" });
}

fs.mkdirSync(work, { recursive: true });

// Run as administrator, WebView2 only takes its options from a policy of the computer.
if (admin) {
  const policy = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
  execSync(`reg add ${policy} /v commander.exe /d "${BROWSER_ARGUMENTS}" /f`, { stdio: "ignore" });
  process.on("exit", () => execSync(`reg delete ${policy} /v commander.exe /f`, { stdio: "ignore" }));
}

// One task per suite and language.
const tasks = [];
for (const name of suites) {
  const suite = await import(`./suites/${name}.mjs`);
  for (const language of lang === "both" ? ["es", "en"] : [lang]) tasks.push({ name, language, suite });
}

/** Runs one suite in one language. Returns how many checks failed. */
async function runTask({ name, language, suite }) {
  let failures = 0;
  console.log(`\n=== ${name} [${language}]`);
  const id = `${name}-${language}`;
  const dir = path.join(work, id);
  const own = path.join(work, `${id}-app`);
  const picture = path.join(work, `${id}-failure.png`);
  fs.rmSync(picture, { force: true });
  for (const folder of [dir, own]) {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    fs.mkdirSync(folder, { recursive: true });
  }

  const check = (title, ok, detail = "") => {
    if (!ok) failures++;
    console.log(`${ok ? "  ok  " : "  FAIL"} ${title}${ok || !detail ? "" : `  -> ${detail}`}`);
  };
  // Suites may bring their own servers and point the application at them.
  const servers = await suite.start?.();
  let app;
  try {
    app = await launch({ exe, own, env: servers?.env });
    const step = async (title, body) => {
      try {
        await body();
      } catch (e) {
        check(title, false, `${e.message} | dialog: ${await app.modalText()}`);
        await app.screenshot(picture);
        for (let i = 0; i < 3; i++) await app.key("Escape");
      }
    };
    await suite.default({ app, check, step, dir, work, root, lang: language, t: translator(language) });
    check("no errors in the web console", app.errors.length === 0, app.errors.join(" | "));
  } catch (e) {
    check("suite completed", false, e.stack);
  } finally {
    app?.close();
    servers?.stop();
  }
  return failures;
}

/** Runs a task in its own process. Its output is shown whole when it ends, so that they do not mix. */
async function inProcess({ name, language }) {
  const options = ["--no-build", "--lang", language, ...(customExe ? ["--exe", customExe] : [])];
  const child = spawn(process.execPath, [import.meta.filename, name, ...options]);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
  const code = await new Promise((r) => child.on("close", r));
  console.log(output.trimEnd());
  return code ? `${name} [${language}]` : null;
}

if (tasks.length === 1) {
  const failures = await runTask(tasks[0]);
  console.log(failures ? `${failures} check(s) FAILED` : "All its checks passed.");
  process.exit(failures ? 1 : 0);
}

for (const suite of new Set(tasks.map((task) => task.suite))) await suite.prepare?.({ root, work });
// Suites that share something of the Windows session wait until they can run alone.
const queue = tasks.filter((task) => !task.suite.alone);
const failed = [];
const worker = async () => {
  for (let next = queue.shift(); next; next = queue.shift()) failed.push(await inProcess(next));
};
await Promise.all(Array.from({ length: parallel }, worker));
for (const task of tasks.filter((task) => task.suite.alone)) failed.push(await inProcess(task));

const names = failed.filter(Boolean);
console.log(names.length ? `\nFAILED: ${names.join(", ")}` : "\nAll end-to-end checks passed.");
process.exit(names.length ? 1 : 0);
