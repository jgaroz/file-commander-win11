// Language switching: every text of the application follows the chosen language,
// while file names, folder names and file contents are shown untouched.
import fs from "node:fs";
import path from "node:path";
import { dictionaries, translator } from "../../lib/dictionaries.mjs";
import { sleep } from "../lib/app.mjs";

/** Names that look like interface texts: they must never be translated. */
const USER_NAMES = ["Descargas", "Copiar", "Settings", "Nueva carpeta año.txt"];
/** The list shows name and extension in separate columns. */
const SHOWN_AS = [...USER_NAMES, "Nueva carpeta año", "Cancelar Aceptar"];

export default async function ({ app, check, step, dir, work, lang }) {
  // It starts in the other language, so that everything is checked after switching.
  const other = lang === "es" ? "en" : "es";
  const label = { es: "Español", en: "English" };
  const { js, key, click, drag, row, list, panel, tool, modalText, idle, waitFor } = app;
  const A = path.join(dir, "a");
  const B = path.join(dir, "b");
  fs.mkdirSync(path.join(A, "Descargas"), { recursive: true });
  fs.mkdirSync(path.join(A, "Settings"), { recursive: true });
  fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, "Copiar"), "Cancelar Aceptar\n");
  fs.writeFileSync(path.join(A, "Nueva carpeta año.txt"), "Cancelar Aceptar\n");
  fs.writeFileSync(path.join(B, "Copiar"), "other\n");

  /** Everything readable on screen: text, tooltips and placeholders. */
  const visibleText = () =>
    js(`[document.body.innerText,
      ...[...document.querySelectorAll('[title]')].filter(e => !e.matches('.row, .result, .tab')).map(e => e.title),
      ...[...document.querySelectorAll('[placeholder]')].map(e => e.placeholder)].join('\\n')`);

  /** Texts of `other` that appear on screen although the interface is in another language. */
  const leaks = async (current, other) => {
    let screen = await visibleText();
    for (const name of SHOWN_AS) screen = screen.replaceAll(name, "");
    // Paths and Windows' own drive labels are not application texts.
    screen = screen.replaceAll(dir, "").replace(/[A-Z]:\\[^\n]*/g, "");
    return Object.keys(dictionaries[other]).filter((k) => {
      const text = dictionaries[other][k];
      if (text === dictionaries[current][k] || text.includes("{") || text.length < 5) return false;
      const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Whole words only, and not part of a longer text of the current language.
      const inCurrent = Object.values(dictionaries[current]).some((v) => v.includes(text));
      return !inCurrent && new RegExp(`(?<![\\p{L}])${escaped}(?![\\p{L}])`, "u").test(screen);
    });
  };

  const choose = async (label) => {
    await click(tool("language"));
    await click(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.includes(${JSON.stringify(label)}))`);
    await sleep(500);
  };

  /** Opens each dialog and menu and verifies the language of what is shown. */
  const tour = async (current, other) => {
    const t = translator(current);
    const verify = async (title, expected) => {
      const screen = await visibleText();
      const missing = expected.filter((k) => !screen.toLowerCase().includes(t(k).toLowerCase()));
      const foreign = await leaks(current, other);
      check(`[${current}] ${title}`, !missing.length && !foreign.length, `missing: ${missing.join()} | other language: ${foreign.join()}`);
    };
    const escape = async () => {
      await key("Escape");
      await idle();
    };
    const focusLeft = async () => {
      await click(`${panel(0)}.querySelector('.status')`);
      await click(list(0));
    };

    await focusLeft();
    check(`[${current}] document language`, (await js(`document.documentElement.lang`)) === current);
    await verify("main window", [
      "favorites.title", "toolbar.connect", "toolbar.search", "toolbar.compare", "verb.compress", "toolbar.theme",
      "toolbar.help", "panel.name", "panel.size", "panel.modified", "fkey.folder", "fkey.quit", "cmd.placeholder",
      "toolbar.compareHint", "panel.newTab",
    ]);
    await key("f", { ctrl: true });
    await verify("filter bar", ["panel.filter", "panel.filterHint"]);
    await key("Escape");

    await click(row(0, "Copiar"), { button: "right" });
    await verify("context menu", ["verb.open", "menu.copyToOther", "actions.newFolder", "menu.openTerminal"]);
    await escape();
    await key("F9");
    await verify("F9 menu", ["menu.connect", "menu.swap", "menu.language", "help.title"]);
    await escape();
    await key("d", { ctrl: true });
    await verify("favorites", ["place.home", "place.downloads", "favorites.add"]);
    await escape();
    await key("F1");
    await verify("keyboard help", ["help.title", "help.switchPanel", "help.keyLetters", "help.swap", "common.ok"]);
    await escape();

    await focusLeft();
    await click(row(0, "Copiar"));
    await key("F5");
    await verify("copy prompt", ["verb.copy", "common.cancel"]);
    await key("Enter");
    await waitFor(`document.body.innerText.includes(${JSON.stringify(t("job.existsTitle"))})`);
    await verify("conflict dialog", ["job.exists", "job.source", "job.overwrite", "job.keepBoth", "job.cancelAll"]);
    await app.button(t("job.skip"));
    await idle();

    await click(row(0, "Copiar"));
    await key("F8");
    await verify("delete confirmation", ["verb.delete", "common.cancel"]);
    await escape();
    await key("F7");
    await verify("new folder", ["actions.newFolder", "actions.folderName", "actions.create"]);
    await escape();
    await key("F3");
    await waitFor(`!!document.querySelector('.text-view')`);
    check(`[${current}] file contents are not translated`, (await js(`document.querySelector('.text-view').textContent`)) === "Cancelar Aceptar\n");
    await verify("viewer", ["viewer.wrap", "viewer.edit", "common.close"]);
    await escape();
    await key("F4");
    await waitFor(`!!document.querySelector('.editor')`);
    await verify("editor", ["viewer.save"]);
    await escape();

    await drag(row(0, "Copiar"), list(1));
    await verify("drop dialog", ["actions.dropTitle", "verb.move", "verb.copy"]);
    await escape();
    await key("F7", { alt: true });
    await verify("search", ["search.title", "search.name", "search.lookIn", "search.all", "search.regex", "search.start"]);
    await escape();
    await click(tool("net"));
    await verify("connection dialog", ["connect.title", "connect.sessions", "connect.name", "connect.server", "connect.password", "connect.save", "connect.connect"]);
    await escape();
    await click(tool("compare"));
    await verify("comparison", ["compare.title", "compare.explain", "compare.contents"]);
    await escape();

    await click(tool("sync"));
    await verify("synchronization", ["sync.title", "sync.explain", "sync.both", "sync.start", "sync.keys", "verb.sync"]);
    await escape();
    await focusLeft();
    await click(row(0, "Copiar"));
    await key("m", { ctrl: true });
    await verify("renaming many", ["rename.title", "rename.letters", "rename.letters.same", "rename.maskPart", "rename.start", "find.replaceWith"]);
    await escape();
    await key("Enter", { alt: true });
    await waitFor(`!!document.querySelector('.properties')`);
    await verify("properties", ["props.title", "props.location", "props.attributes", "props.checksums", "props.expected"]);
    await escape();
    await key("p", { ctrl: true });
    await verify("command palette", ["palette.title", "palette.hint", "menu.measureAll", "rename.title"]);
    await escape();
    await key("q", { ctrl: true });
    await key("Home");
    await sleep(400);
    await verify("quick view", ["quick.empty"]);
    await key("q", { ctrl: true });

    // A message produced by the Rust engine.
    await app.go(0, path.join(dir, "missing-folder"));
    const message = await modalText();
    const expected = current === "es" ? "No se puede abrir" : "Cannot open";
    check(`[${current}] engine error messages`, message.includes(expected) && message.includes(t("common.errorTitle")), message);
    await escape();
    await key("Escape");

    const names = await app.rows(0);
    check(`[${current}] file and folder names are not translated`, USER_NAMES.every((n) => names.includes(n)), names.join());
  };

  const resize = async (width, height) => {
    await app.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: false });
    await sleep(200);
  };
  // Wide enough for every button to show its label.
  await resize(1600, 900);
  await app.open({ left: A, right: B, lang: other });
  await step(`starts in ${label[other]}`, async () => {
    const screen = await visibleText();
    const foreign = await leaks(other, lang);
    check(`[${other}] main window`, screen.includes(translator(other)("toolbar.help")) && !foreign.length, foreign.join());
  });
  await step(`switch to ${label[lang]}`, async () => {
    await choose(label[lang]);
    await tour(lang, other);
  });
  await app.screenshot(path.join(work, `i18n-${lang}.png`));

  await step("the choice is remembered", async () => {
    await js(`window.__previous = true; location.reload()`);
    await sleep(500);
    await waitFor(`!window.__previous && !!document.querySelector('.tool') && document.querySelectorAll('.pathbar .path').length === 2`);
    await sleep(500);
    check(`still in ${label[lang]} after a restart`, (await js(`document.documentElement.lang`)) === lang);
    check("folders are restored", (await app.rows(0)).includes("Descargas"));
  });

  // The toolbar must not overflow with either set of labels. 760 is the narrowest window.
  await step("window widths", async () => {
    for (const width of [1920, 1490, 1280, 1110, 760]) {
      await resize(width, 480);
      const overflow = await js(`[...document.querySelectorAll('.toolbar, .fkeys, .fkeys button')].map(e => e.scrollWidth - e.clientWidth)`);
      check(`toolbar and function keys fit in ${width} px`, overflow.every((o) => o <= 0), overflow.join());
    }
    await app.screenshot(path.join(work, `i18n-narrow-${lang}.png`));
    await app.send("Emulation.clearDeviceMetricsOverride");
  });
}
