import { invoke } from "@tauri-apps/api/core";

export interface Entry {
  name: string;
  path: string;
  size: number;
  modified: number;
  isDir: boolean;
  hidden: boolean;
  system: boolean;
  readonly: boolean;
  isLink: boolean;
  /** Only in the cloud: reading it downloads it. */
  offline: boolean;
}

export interface Listing {
  path: string;
  parent: string | null;
  display: string;
  entries: Entry[];
  free: number | null;
  kind: "local" | "zip" | "remote" | "github";
  /** Changes when the contents of the folder do. */
  stamp: string;
}

export interface Drive {
  path: string;
  letter: string;
  label: string;
  kind: "removable" | "fixed" | "network" | "cdrom" | "other";
  free: number;
  total: number;
}

export interface Place {
  id: "home" | "desktop" | "documents" | "downloads" | "pictures";
  path: string;
}

export interface View {
  kind: "text" | "image" | "pdf" | "binary";
  name: string;
  size: number;
  text: string;
  encoding: string;
  crlf: boolean;
  data: string;
  mime: string;
  truncated: boolean;
  editable: boolean;
  stamp: string;
  mixed: boolean;
}

export interface Progress {
  id: number;
  phase: "preparing" | "copying" | "moving" | "compressing" | "deleting" | "extracting";
  current: string;
  doneBytes: number;
  totalBytes: number;
  doneFiles: number;
  totalFiles: number;
}

export interface Conflict {
  id: number;
  name: string;
  dest: string;
  sourceSize: number;
  sourceModified: number;
  destSize: number;
  destModified: number;
}

export interface JobDone {
  id: number;
  errors: string[];
  cancelled: boolean;
}

export interface SearchParams {
  root: string;
  pattern: string;
  regex: boolean;
  content: string;
  caseSensitive: boolean;
  kind: string;
  minSize: number | null;
  maxSize: number | null;
  after: number | null;
  before: number | null;
  recursive: boolean;
  hidden: boolean;
}

export interface ConnectParams {
  protocol: string;
  host: string;
  port: number | null;
  user: string;
  password: string;
  keyPath: string | null;
  acceptFingerprint: string | null;
}

export type ConnectResult =
  | { status: "ok"; path: string }
  | { status: "hostKey"; fingerprint: string; changed: boolean };

export type JobOp = "copy" | "move" | "delete" | "sync" | "unpack";

export interface Seen {
  size: number;
  modified: number;
}

export type SyncAction =
  | { op: "copy"; source: string; dir: string; name: string; target: Seen | null }
  | { op: "delete"; path: string; seen: Seen; permanent: boolean };

export interface JobRequest {
  op: JobOp;
  sources?: string[];
  dest?: string;
  /** Name of the only source in the destination, if it changes. */
  name?: string;
  permanent?: boolean;
  actions?: SyncAction[];
}

export type DifferenceState =
  | "leftOnly"
  | "rightOnly"
  | "newerLeft"
  | "newerRight"
  | "different"
  | "mismatch"
  | "unreadable"
  | "same";

export interface Difference {
  relative: string;
  state: DifferenceState;
  left: Entry | null;
  right: Entry | null;
  leftDir: string;
  rightDir: string;
}

export interface Differences {
  items: Difference[];
  same: number;
  truncated: boolean;
}

export interface Measure {
  size: number;
  files: number;
  dirs: number;
}

export interface Details {
  entry: Entry;
  created: number;
  accessed: number;
  target: string | null;
  canChange: boolean;
}

export interface Checksums {
  md5: string;
  sha1: string;
  sha256: string;
}

/** A temporary copy that another program has saved. */
export interface ChangedCopy {
  copy: string;
  name: string;
  original: string;
  conflict: boolean;
}

export type ConflictAction = "overwrite" | "newer" | "skip" | "rename" | "cancel";

export const api = {
  list: (path: string) => invoke<Listing>("list_dir", { path }),
  describe: (path: string) => invoke<string>("describe", { path }),
  resolve: (input: string, current: string) => invoke<string>("resolve", { input, current }),
  drives: () => invoke<Drive[]>("drives"),
  places: () => invoke<Place[]>("places"),
  startJob: (id: number, job: JobRequest) => invoke<void>("start_job", { id, job }),
  answerConflict: (id: number, action: ConflictAction, all: boolean) =>
    invoke<void>("answer_conflict", { id, answer: { action, all } }),
  cancelJob: (id: number) => invoke<void>("cancel_job", { id }),
  makeDir: (dir: string, name: string) => invoke<string>("make_dir", { dir, name }),
  newFile: (dir: string, name: string) => invoke<string>("new_file", { dir, name }),
  rename: (path: string, name: string) => invoke<string>("rename_item", { path, name }),
  renameMany: (items: { path: string; name: string }[]) => invoke<{ path: string; error: string | null }[]>("rename_many", { items }),
  ensureDir: (path: string) => invoke<void>("ensure_dir", { path }),
  exists: (path: string) => invoke<boolean>("exists", { path }),
  /** `null` if it was cancelled. */
  measure: (id: number, path: string) => invoke<Measure | null>("measure", { id, path }),
  folderStamp: (path: string) => invoke<string>("folder_stamp", { path }),
  details: (path: string) => invoke<Details>("details", { path }),
  setAttributes: (path: string, readonly: boolean, hidden: boolean) => invoke<void>("set_attributes", { path, readonly, hidden }),
  checksums: (id: number, path: string) => invoke<Checksums>("checksums", { id, path }),
  viewFile: (path: string) => invoke<View>("view_file", { path }),
  /** Returns the new version, or `null` if the file is no longer the version `stamp` and was not touched. */
  saveFile: (path: string, text: string, encoding: string, crlf: boolean, stamp: string | null) =>
    invoke<string | null>("save_file", { path, text, encoding, crlf, stamp }),
  openFile: (path: string) => invoke<boolean>("open_file", { path }),
  changedCopies: () => invoke<ChangedCopy[]>("changed_copies"),
  saveCopy: (copy: string) => invoke<void>("save_copy", { copy }),
  ignoreCopy: (copy: string) => invoke<void>("ignore_copy", { copy }),
  startSearch: (id: number, params: SearchParams) => invoke<void>("start_search", { id, params }),
  compare: (id: number, left: string, right: string, content: boolean, recursive: boolean) =>
    invoke<{ left: string[]; right: string[] }>("compare_dirs", {
      id,
      left,
      right,
      options: { content, recursive },
    }),
  differences: (id: number, left: string, right: string, content: boolean, recursive: boolean) =>
    invoke<Differences>("find_differences", { id, left, right, options: { content, recursive } }),
  clipboardText: (text: string) => invoke<void>("clipboard_text", { text }),
  clipboardSet: (paths: string[], cut: boolean) => invoke<void>("clipboard_set", { paths, cut }),
  clipboardGet: () => invoke<{ paths: string[]; cut: boolean }>("clipboard_get"),
  runCommand: (id: number, cwd: string, command: string) => invoke<void>("run_command", { id, cwd, command }),
  killCommand: (id: number) => invoke<void>("kill_command", { id }),
  openTerminal: (cwd: string) => invoke<void>("open_terminal", { cwd }),
  connect: (params: ConnectParams) => invoke<ConnectResult>("connect", { params }),
  disconnect: (path: string) => invoke<void>("disconnect", { path }),
  githubStatus: () => invoke<string | null>("github_status"),
  githubConnect: (token: string) => invoke<string>("github_connect", { token }),
  githubDisconnect: () => invoke<void>("github_disconnect"),
  refreshLocation: (path: string) => invoke<void>("refresh_location", { path }),
  setLanguage: (language: string) => invoke<void>("set_language", { language }),
  exit: () => invoke<void>("exit_app"),
};

let seq = Date.now() % 1_000_000_000;
export const nextId = () => ++seq;
