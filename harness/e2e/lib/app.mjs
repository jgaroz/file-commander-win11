// Starts the real application and drives it through the WebView2 debugging port.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KEY_CODES = {
  Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Insert: 45,
  ArrowUp: 38, ArrowDown: 40, Home: 36, End: 35, " ": 32,
};

/** Options of the browser engine (WebView2) that shows the interface. */
export const BROWSER_ARGUMENTS = [
  // Any free port: the engine writes which one in its profile.
  "--remote-debugging-port=0",
  // Other suites may cover this window: it has to keep working at full speed.
  "--disable-features=CalculateNativeWinOcclusion",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
].join(" ");

async function findPage(child, profile) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`the application ended on its own with code ${child.exitCode}`);
    try {
      const [port] = fs.readFileSync(path.join(profile, "EBWebView", "DevToolsActivePort"), "utf8").split("\n");
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === "page" && t.url.includes("tauri"));
      if (page) return page;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  throw new Error("the application opens no debugging port (as administrator, add --admin; see harness/README.md)");
}

/**
 * Launches `exe` with a private WebView2 profile, known-hosts file and temporary
 * folder inside `own`, so the user's own settings are never read or modified. The GitHub
 * drive points nowhere unless a suite gives its own server: the real token and
 * the real GitHub are never used.
 */
export async function launch({ exe, own, env = {} }) {
  const profile = path.join(own, "profile");
  const temp = path.join(own, "temp");
  fs.mkdirSync(temp, { recursive: true });
  const child = spawn(exe, [], {
    stdio: "ignore",
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: BROWSER_ARGUMENTS,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      COMMANDER_KNOWN_HOSTS: path.join(own, "known_hosts.json"),
      TEMP: temp,
      TMP: temp,
      COMMANDER_GITHUB_API: "http://127.0.0.1:9",
      ...env,
    },
  });

  let page;
  try {
    page = await findPage(child, profile);
  } catch (e) {
    child.kill();
    throw e;
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener("message", (m) => {
    const d = JSON.parse(m.data);
    if (d.id) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error.message));
      else p.resolve(d.result);
    } else if (d.method === "Runtime.exceptionThrown") {
      errors.push(d.params.exceptionDetails.exception?.description);
    } else if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") {
      errors.push(d.params.args.map((a) => a.value ?? a.description).join(" "));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  // The page believes it has the focus even when another window does.
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });

  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  };
  const waitFor = async (expression, ms = 8000) => {
    for (let t = 0; t < ms; t += 200) {
      if (await js(expression)) return;
      await sleep(200);
    }
    throw new Error("condition never met: " + expression);
  };

  // ---------- input ----------
  const key = async (k, { ctrl, alt, shift } = {}) => {
    const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0);
    const f = /^F(\d+)$/.exec(k);
    const vk = f ? 111 + Number(f[1]) : (KEY_CODES[k] ?? k.toUpperCase().charCodeAt(0));
    const base = { modifiers, key: k, code: k.length === 1 ? "Key" + k.toUpperCase() : k, windowsVirtualKeyCode: vk };
    const text = k === "Enter" ? "\r" : k.length === 1 && !ctrl && !alt ? k : undefined;
    await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, text });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(250);
  };
  const type = async (text) => {
    await send("Input.insertText", { text });
    await sleep(100);
  };
  const mouse = (type, x, y, extra = {}) =>
    send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
  const center = (expression) =>
    js(`(() => { const r = (${expression}).getBoundingClientRect(); return [r.x + Math.min(r.width / 2, 60), r.y + r.height / 2]; })()`);
  const click = async (expression, extra) => {
    const [x, y] = await center(expression);
    await mouse("mouseMoved", x, y, { button: "none" });
    await mouse("mousePressed", x, y, extra);
    await mouse("mouseReleased", x, y, extra);
    await sleep(300);
  };
  const drag = async (from, to, modifiers = 0) => {
    const [x1, y1] = await center(from);
    const [x2, y2] = await center(to);
    await mouse("mousePressed", x1, y1, { buttons: 1 });
    for (let i = 1; i <= 6; i++) {
      await mouse("mouseMoved", x1 + ((x2 - x1) * i) / 6, y1 + ((y2 - y1) * i) / 6, { buttons: 1, modifiers });
    }
    await mouse("mouseReleased", x2, y2, { modifiers });
    await sleep(400);
  };
  const screenshot = async (file) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  };

  // ---------- application helpers ----------
  const panel = (i) => `document.querySelectorAll('.panel')[${i}]`;
  const list = (i) => `${panel(i)}.querySelector('.list')`;
  const row = (i, name) => `[...${panel(i)}.querySelectorAll('.row')].find(r => r.title === ${JSON.stringify(name)})`;
  const rows = (i) => js(`[...${panel(i)}.querySelectorAll('.row')].map(r => r.title || '..')`);
  const tool = (icon) => `document.querySelector('.tool .icon-${icon}').parentElement`;
  const modalText = () => js(`[...document.querySelectorAll('.modal')].map(m => m.innerText).join(' ## ')`);
  /** Dialogs can be stacked; only the one on top accepts input. */
  const topModal = `[...document.querySelectorAll('.modal')].at(-1)`;
  /** Clicks the button of the top dialog whose label starts with `label`. */
  const button = (label) =>
    click(`[...${topModal}.querySelectorAll('button')].find(b => b.textContent.startsWith(${JSON.stringify(label)}))`);
  const idle = () => waitFor(`!document.querySelector('.overlay')`);
  /** Replaces the value of the form field whose label starts with `label`. */
  const fill = async (label, value) => {
    await js(`{ const input = [...${topModal}.querySelectorAll('.field')]
      .find(f => f.firstChild.textContent.startsWith(${JSON.stringify(label)})).querySelector('input');
      input.value = ''; input.focus(); }`);
    await type(value);
  };
  /** Types a path into a panel's path bar. */
  const go = async (i, target) => {
    await click(`${panel(i)}.querySelector('span.path')`);
    await js(`document.querySelector('input.path').select()`);
    await type(target);
    await key("Enter");
    await sleep(500);
  };
  /** Restarts the page with the given folders and language. */
  const open = async ({ left, right, lang }) => {
    const tabs = (dir) => JSON.stringify({ current: 0, tabs: [{ path: dir, sort: "name", desc: false, back: [], forward: [], title: path.basename(dir) }] });
    await waitFor(`document.querySelectorAll('.row').length > 0`);
    await js(`localStorage.clear();
      localStorage.setItem('commander.language', ${JSON.stringify(lang)});
      localStorage.setItem('commander.tabs.left', ${JSON.stringify(tabs(left))});
      localStorage.setItem('commander.tabs.right', ${JSON.stringify(tabs(right))});
      window.__previous = true;
      location.reload()`);
    await sleep(500);
    await waitFor(`!window.__previous && !!document.querySelector('.tool') && document.querySelectorAll('.pathbar .path').length === 2`);
    await sleep(500);
  };
  const close = () => {
    ws.close();
    child.kill();
  };

  return {
    send, js, waitFor, key, type, click, drag, screenshot,
    panel, list, row, rows, tool, modalText, button, idle, fill, go, open,
    errors, close, temp, child,
  };
}
