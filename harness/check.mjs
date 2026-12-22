// Static checks and unit tests: `npm run check`. Exits with 1 on the first failure.
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dictionaries } from "./lib/dictionaries.mjs";

const root = path.join(import.meta.dirname, "..");

function run(title, command, cwd = root) {
  console.log(`\n== ${title}`);
  try {
    execSync(command, { cwd, stdio: "inherit" });
  } catch {
    console.error(`\nFAILED: ${title}`);
    process.exit(1);
  }
}

/** Rules TypeScript cannot enforce about the dictionaries. */
function lintTexts() {
  const problems = [];
  const sources = fs
    .readdirSync(path.join(root, "src"))
    .filter((f) => f.endsWith(".ts") && f !== "i18n.ts")
    .map((f) => [f, fs.readFileSync(path.join(root, "src", f), "utf8")]);
  const code = sources.map(([, text]) => text).join("\n");
  // Keys built at run time, such as t(`job.${phase}`).
  const dynamic = [...code.matchAll(/`([a-z.]+\.)\$\{/g)].map((m) => m[1]);
  const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort().join();

  for (const [key, english] of Object.entries(dictionaries.en)) {
    for (const [lang, table] of Object.entries(dictionaries)) {
      if (!table[key]?.trim()) problems.push(`${lang}: "${key}" is empty`);
      else if (placeholders(table[key]) !== placeholders(english)) problems.push(`${lang}: "${key}" has different placeholders`);
    }
    if (!code.includes(`"${key}"`) && !dynamic.some((prefix) => key.startsWith(prefix))) problems.push(`unused key: "${key}"`);
  }
  // A literal with Spanish characters outside i18n.ts is a text that will not switch language.
  for (const [file, text] of sources) {
    text.split("\n").forEach((line, i) => {
      if (/[áéíóúñ¿¡«»]/i.test(line)) problems.push(`src/${file}:${i + 1}: text outside i18n.ts: ${line.trim()}`);
    });
  }
  return problems;
}

console.log("== Interface texts");
const problems = lintTexts();
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${Object.keys(dictionaries.en).length} keys, ${Object.keys(dictionaries).length} languages: OK`);

const tauri = path.join(root, "src-tauri");
run("Type check and front-end build", "npm run build");
// The rest does not depend on each other. Each output is shown whole when it ends.
const results = await Promise.all(
  [
    ["Interface logic tests", 'node --test "harness/unit/*.test.mjs"', root],
    ["Rust format", "cargo fmt --check", tauri],
    ["Rust lint", "cargo clippy --all-targets -- -D warnings", tauri],
    ["Rust tests", "cargo test", tauri],
  ].map(
    ([title, command, cwd]) =>
      new Promise((resolve) => {
        const child = spawn(command, { cwd, shell: true });
        let output = "";
        for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
        child.on("close", (code) => {
          console.log(`\n== ${title}\n${output.trimEnd()}`);
          resolve(code ? title : null);
        });
      }),
  ),
);
const failed = results.filter(Boolean);
if (failed.length) {
  console.error(`\nFAILED: ${failed.join(", ")}`);
  process.exit(1);
}
console.log("\nAll checks passed.");
