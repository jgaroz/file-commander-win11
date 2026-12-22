/** How the multi-rename tool builds names. No imports at run time: it is tested on its own. */

export interface Rules {
  /** Masks: `[N]` name, `[N2-5]` some of its characters, `[E]` extension, `[C]` counter, `[D]` date, `[T]` time, `[P]` folder. */
  name: string;
  ext: string;
  find: string;
  replace: string;
  regex: boolean;
  matchCase: boolean;
  letters: "same" | "lower" | "upper" | "first" | "words";
  start: number;
  step: number;
  digits: number;
}

export interface Item {
  name: string;
  isDir: boolean;
  modified: number;
  /** Name of the folder it is in. */
  parent: string;
}

export type Problem = "empty" | "invalid" | "repeated" | "taken";

const pad = (n: number, width = 2) => (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(width, "0");

function split(item: Item): [string, string] {
  const dot = item.name.lastIndexOf(".");
  return !item.isDir && dot > 0 ? [item.name.slice(0, dot), item.name.slice(dot + 1)] : [item.name, ""];
}

/** A single pass: what comes from the name itself is never read as a mask. */
function expand(mask: string, item: Item, index: number, rules: Rules): string {
  const [stem, ext] = split(item);
  const date = new Date(item.modified);
  const dated = (text: () => string) => (item.modified > 0 ? text() : "");
  const part = (text: string, from?: string, dash?: string, to?: string) => {
    if (!from) return text;
    const chars = Array.from(text);
    const first = Math.max(1, Number(from));
    return chars.slice(first - 1, dash ? (to ? Number(to) : undefined) : first).join("");
  };
  return mask.replace(/\[([NEPCDT])(?:(\d+)(-)?(\d+)?)?\]/g, (_, code, from, dash, to) => {
    switch (code) {
      case "N":
        return part(stem, from, dash, to);
      case "E":
        return part(ext, from, dash, to);
      case "P":
        return part(item.parent, from, dash, to);
      case "C":
        return pad(rules.start + index * rules.step, rules.digits);
      case "D":
        return dated(() => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`);
      default:
        return dated(() => `${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`);
    }
  });
}

const capital = (text: string) => text.replace(/\p{L}/u, (c) => c.toLocaleUpperCase());

function changeLetters(text: string, letters: Rules["letters"]): string {
  switch (letters) {
    case "lower":
      return text.toLocaleLowerCase();
    case "upper":
      return text.toLocaleUpperCase();
    case "first":
      return capital(text.toLocaleLowerCase());
    case "words":
      return text.toLocaleLowerCase().replace(/[\p{L}\p{N}'’]+/gu, capital);
    default:
      return text;
  }
}

/** Throws if the regular expression is not valid. */
export function newName(item: Item, index: number, rules: Rules): string {
  let stem = expand(rules.name, item, index, rules);
  let ext = item.isDir ? "" : expand(rules.ext, item, index, rules);
  if (rules.find) {
    const source = rules.regex ? rules.find : rules.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(source, rules.matchCase ? "gu" : "giu");
    // Without regular expressions, `$1` in the replacement is just text.
    const change = (text: string) => (rules.regex ? text.replace(pattern, rules.replace) : text.replace(pattern, () => rules.replace));
    stem = change(stem);
    ext = change(ext);
  }
  stem = changeLetters(stem, rules.letters);
  // Extensions are never capitalized: `Photo.jpg`.
  ext = changeLetters(ext, rules.letters === "upper" ? "upper" : rules.letters === "same" ? "same" : "lower");
  return ext ? `${stem}.${ext}` : stem;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

function valid(name: string) {
  return !/[\\/:*?"<>|\u0000-\u001f]/.test(name) && !/[. ]$/.test(name) && !RESERVED.test(name) && name.length <= 255;
}

/** What is wrong with each new name. `folder` holds every name in the folder. */
export function problems(current: string[], next: string[], folder: string[]): (Problem | null)[] {
  const lower = (s: string) => s.toLowerCase();
  const times = new Map<string, number>();
  for (const name of next) times.set(lower(name), (times.get(lower(name)) ?? 0) + 1);
  const moving = new Set(current.map(lower));
  const staying = new Set(folder.map(lower).filter((name) => !moving.has(name)));
  return next.map((name) => {
    if (!name.trim()) return "empty";
    if (!valid(name)) return "invalid";
    if (times.get(lower(name))! > 1) return "repeated";
    return staying.has(lower(name)) ? "taken" : null;
  });
}
