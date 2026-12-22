import { locale, t } from "./i18n";

type Child = Node | string | null | undefined | false;

/** Creates elements. Text is always inserted as text, never as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = String(value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value as EventListener);
    else if (key in el) (el as unknown as Record<string, unknown>)[key] = value;
    else el.setAttribute(key, String(value));
  }
  el.append(...(children.filter(Boolean) as (Node | string)[]));
  return el;
}

const formatters = new Map<string, { number: Intl.NumberFormat; date: Intl.DateTimeFormat }>();

function formatter() {
  const id = locale();
  let found = formatters.get(id);
  if (!found) {
    found = {
      number: new Intl.NumberFormat(id, { maximumFractionDigits: 1 }),
      date: new Intl.DateTimeFormat(id, { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }),
    };
    formatters.set(id, found);
  }
  return found;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${formatter().number.format(v)} ${units[i]}`;
}

export const formatDate = (ms: number) => (ms > 0 ? formatter().date.format(ms).replace(",", "") : "");

/** `1:05` or `2:03:10`. */
export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const two = (n: number) => String(n).padStart(2, "0");
  const minutes = Math.floor(s / 60) % 60;
  const hours = Math.floor(s / 3600);
  return hours ? `${hours}:${two(minutes)}:${two(s % 60)}` : `${minutes}:${two(s % 60)}`;
}

export const isZip = (name: string) => /\.zip$/i.test(name);

/** Archives that can be extracted but not opened as folders. */
export const isArchive = (name: string) => /\.(7z|rar|tar|tgz|tbz2|txz|tzst|tar\.(gz|bz2|xz|zst)|cab|iso|lzh|cpio)$/i.test(name);

/** The location that holds an item. */
export function parentOf(path: string): string {
  if (path.startsWith("github:") && !path.includes("/")) return "github:";
  const cut = path.replace(/[^\\/|]+$/, "");
  // Roots keep their separator: `C:\`, `zip:C:\a.zip|`, `remote:1|/`.
  return /^[a-z]:\\$|\|\/?$/i.test(cut) ? cut : cut.slice(0, -1);
}

export function splitName(name: string, isDir: boolean): [string, string] {
  const i = name.lastIndexOf(".");
  return !isDir && i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [name, ""];
}

/** Turns `*.txt;photo` into a filter function over names. */
export function wildcard(pattern: string): (name: string) => boolean {
  const parts = pattern
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      return /[*?]/.test(p) ? `^${escaped}$` : escaped;
    });
  if (!parts.length) return () => true;
  const re = new RegExp(parts.join("|"), "i");
  return (name) => re.test(name);
}

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`commander.${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown) {
  localStorage.setItem(`commander.${key}`, JSON.stringify(value));
}

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const PAGE = '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>';

const ICONS = {
  folder: svg('<path fill="currentColor" fill-opacity=".28" d="M3 6h6l2 2.5h10V19H3z"/>'),
  up: svg('<path d="M12 19V6M6 11l6-6 6 6"/>'),
  file: svg(PAGE),
  text: svg(`${PAGE}<path d="M9 12h6M9 15h6M9 18h4"/>`),
  image: svg(`${PAGE}<path d="m8 18 3-4 2 2 1.5-1.5L16 18z"/>`),
  zip: svg(`${PAGE}<path d="M10 4v2m0 2v2m0 2v2"/><rect x="9" y="15" width="2" height="3"/>`),
  app: svg('<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 9h16"/>'),
  code: svg(`${PAGE}<path d="m10 12-2 2.5 2 2.5M14 12l2 2.5-2 2.5"/>`),
  media: svg(`${PAGE}<path d="M10 17.5v-5l5-1v5"/><circle cx="9" cy="17.5" r="1"/><circle cx="14" cy="16.5" r="1"/>`),
  drive: svg('<rect x="3" y="13" width="18" height="7" rx="2"/><path d="M5 13 7 5h10l2 8M7 16.5h.01"/>'),
  usb: svg('<rect x="8" y="10" width="8" height="11" rx="2"/><path d="M9 10V3h6v7"/>'),
  net: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/>'),
  compare: svg('<path d="M8 4v16M16 4v16M4 8l4-4 4 4M12 16l4 4 4-4"/>'),
  compress: svg('<path d="M4 8h16v12H4zM3 4h18v4H3zM10 12h4"/>'),
  extract: svg('<path d="M4 14v6h16v-6M12 3v12M7 8l5-5 5 5"/>'),
  sync: svg('<path d="M4 11a8 8 0 0 1 14-5l2 2M20 4v4h-4M20 13a8 8 0 0 1-14 5l-2-2M4 20v-4h4"/>'),
  preview: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M15 9h3M15 12h3M15 15h2"/>'),
  commands: svg('<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>'),
  star: svg('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z"/>'),
  eye: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  theme: svg('<circle cx="12" cy="12" r="9"/><path d="M12 3v18a9 9 0 0 0 0-18z" fill="currentColor"/>'),
  language: svg('<path d="M3 6h10M8 4v2M11 6c-1 5-4 8-8 9.5M5.5 9c1.5 3 4 5 6.5 6"/><path d="m12.5 20 4-10 4 10M14 16.5h5"/>'),
  help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01"/>'),
  repo: svg('<path d="M6 4h12v13H7.5A1.5 1.5 0 0 0 6 18.5zM6 18.5A1.5 1.5 0 0 0 7.5 20H18v-3M9 8h6M9 11h4"/>'),
  terminal: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>'),
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = `icon icon-${name}`;
  span.innerHTML = ICONS[name];
  return span;
}

const KINDS: [IconName, RegExp][] = [
  ["zip", /\.(zip|7z|rar|gz|tar|tgz|xz|txz|zst|bz2|cab|iso)$/i],
  ["image", /\.(png|jpe?g|gif|bmp|webp|svg|ico|tiff?|heic)$/i],
  ["media", /\.(mp3|wav|flac|m4a|ogg|mp4|mkv|avi|mov|webm)$/i],
  ["app", /\.(exe|msi|bat|cmd|ps1|lnk|com)$/i],
  ["code", /\.(js|ts|jsx|tsx|rs|py|java|c|cpp|h|cs|go|php|rb|html|css|json|xml|ya?ml|toml|sql|sh)$/i],
  ["text", /\.(txt|md|log|ini|cfg|csv|docx?|pdf|rtf|odt)$/i],
];

export const iconFor = (name: string): IconName => KINDS.find(([, re]) => re.test(name))?.[0] ?? "file";

export const itemCount = (n: number) => t(n === 1 ? "common.item" : "common.items", { n });

export const contentCount = (dirs: number, files: number) =>
  `${t(dirs === 1 ? "panel.folder" : "panel.folders", { n: dirs })}, ${t(files === 1 ? "panel.file" : "panel.files", { n: files })}`;
