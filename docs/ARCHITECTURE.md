# Architecture

Commander is a [Tauri 2](https://tauri.app) application: a WebView2 window running a TypeScript interface,
and a Rust process that does all the file, network and Windows work.

```
 interface (src/)                                engine (src-tauri/src/)
 ┌───────────────┐   invoke("command", args)    ┌────────────────────────┐
 │ panels        │ ───────────────────────────▶ │ commands.rs            │
 │ dialogs       │                              │  ├─ ops.rs   (jobs)    │
 │ viewer/search │ ◀─────────────────────────── │  ├─ vfs.rs ─┬─ disk    │
 └───────────────┘   events (progress, output)  │  │          ├─ zipfs.rs│
                                                │  │          ├─ remote.rs
                                                │  │          └─ github.rs
                                                │  └─ win.rs, search.rs… │
                                                └────────────────────────┘
```

## Locations

Every path is a string that both sides understand (`Loc` in `model.rs`):

| Form | Meaning |
| --- | --- |
| `C:\folder` | Local disk or UNC share |
| `zip:C:\a.zip\|inside/x` | Inside a ZIP file |
| `remote:3\|/home/x` | Path on open connection 3 |
| `github:repo/folder` | Inside one of the user's repositories; `github:` lists them |

`vfs.rs` offers the same basic operations (list, stat, read, write, delete) for all four, so the copy
engine, the viewer, search and comparison work everywhere.

## Engine modules

| Module | Responsibility |
| --- | --- |
| `commands.rs` | Every command the interface may call; slow work runs off the UI thread |
| `ops.rs` | Copy, move, delete, synchronise, rename, create, save, extract; progress, conflicts, cancellation |
| `zipfs.rs` | ZIP as a folder, with a listing cache; changes rewrite the archive once |
| `remote.rs` | FTP/FTPS (`suppaftp`) and SFTP (`russh`), SSH host key trust, reconnection |
| `github.rs` | The GitHub drive over the REST API (`ureq`, Windows TLS), token, cache |
| `win.rs` | Drives, clipboard, `CopyFileExW`, `ReplaceFileW`, open with the shell |
| `search.rs`, `compare.rs` | File search; folder comparison and the differences between two trees |
| `props.rs` | Properties, checksums and the signature that tells whether a folder changed |
| `edits.rs` | Temporary copies opened with other programs, and putting them back |
| `viewer.rs` | Data for the viewer and editor, text encodings |
| `console.rs` | The command line (`cmd`) and opening a terminal |
| `i18n.rs` | Language of engine messages (`tr!`) |

## Interface modules

| Module | Responsibility |
| --- | --- |
| `main.ts` | Wiring: toolbar, function keys, menus, keyboard, language and theme |
| `panel.ts` | One panel: tabs, drives, sorting, filter, selection, virtual list |
| `actions.ts` | File commands (copy, delete, paste, compress…) |
| `jobs.ts` | Progress and conflict dialogs |
| `viewer.ts`, `find.ts`, `quickview.ts` | Viewer, editor, their find bar and the quick view |
| `sync.ts`, `filediff.ts`, `multirename.ts`, `properties.ts`, `palette.ts` | One dialog each |
| `template.ts`, `linediff.ts`, `plan.ts` | Pure logic of those dialogs, without imports, tested in `harness/unit` |
| `edits.ts` | Offers to update originals edited with other programs |
| `virtual.ts` | List that only creates the rows on screen |
| `search.ts`, `cmdline.ts`, `dnd.ts` | The feature named |
| `connect.ts`, `sessions.ts` | Session manager dialog and the storage of saved sessions |
| `github.ts` | Asking for the GitHub token and forgetting it |
| `dialogs.ts` | Modal dialogs and pop-up menus |
| `i18n.ts` | All interface texts, in both languages |
| `api.ts` | Typed wrappers for engine commands |

## Long operations

1. The interface calls `start_job(id, { op, sources, dest, … })`; the engine works on its own thread.
2. It emits `job-progress` (with a phase code that the interface translates) and, when a file exists,
   `job-conflict`, then waits for `answer_conflict`.
3. `cancel_job` sets a flag checked between and during files.
4. `job-done` reports the errors; one failed item does not stop the rest.

Search and the command line follow the same pattern with their own events. Comparing, measuring and checksums
are plain commands that take an id, so that `cancel_job` can stop them.

Several jobs can run at once. Each uses its own server connections (`remote::OwnConnections`), falling back to the
one used for browsing if the server refuses more. Changes to ZIP files are made one at a time.

Panels ask for the signature of their folder (`folder_stamp`) every second or so instead of watching it, because
an open watch stops Windows from renaming or removing the folders above. The slower the answer, the less often it
is asked; network drives, servers and GitHub are never polled.

## Guarantees about data

- Files are written to a temporary name and renamed, so a failure or cancellation never leaves a
  half-written target.
- Moving removes a source only after its copy succeeded.
- Deletion never follows links or junctions; a Recycle Bin failure never becomes a permanent delete.
- ZIP files are rewritten to a temporary file that replaces the original at the end. One that keeps
  password-protected entries is not changed, because the library cannot copy them intact.
- On servers the new file is uploaded beside the old one and takes its place at the end; if the server cannot
  replace it in one step, the old one is set aside first and put back if anything fails.
- A synchronisation carries the size and date seen for every item; whatever changed since is skipped.
- The editor and the temporary copies notice if the original changed, and ask.
- The "downloaded from the Internet" mark passes from an archive to what is extracted from it.
- Entry names from ZIP files and servers cannot escape the destination folder.
- GitHub repositories are created private and are never deleted, moved or renamed.

## GitHub

- Each repository's file tree is read once (`git/trees?recursive=1`) and cached; the engine updates the
  cache with its own commits, and an explicit refresh discards it.
- Writing and deleting use the contents API, one commit each. Moving inside a repository uses the git data
  API: each commit adds the new path and removes the old one, so a file is never absent from both.
- The file's known `sha` is sent with every change. After a conflict the engine retries once, only if that
  file is unchanged.
- New folders wait in memory and get a `.gitkeep` at the end of the operation if still empty; a cancelled
  operation drops them.
- Writes are spaced 750 ms apart and `retry-after` up to a minute is honoured.

The GitHub MCP server is not used: its tools for writing files accept only text.

## Language

The interface owns the choice (stored in `localStorage`) and tells the engine with `set_language`. The
engine sends stable codes where it can (progress phases, standard folders) and translated sentences for
errors. TypeScript checks at compile time that both dictionaries have the same keys; `tr!` keeps both
versions of each engine message in one place.

## Stored data

| What | Where |
| --- | --- |
| Tabs, theme, language, favorites, recent folders, FTP/SFTP sessions (no passwords), command history | WebView2 `localStorage` |
| GitHub token | Windows Credential Manager, `Commander:GitHub` |
| Trusted SFTP fingerprints | `known_hosts.json` in the application data folder |
| Temporary copies of files opened from a ZIP, server or GitHub, removed two weeks after their last change | `%TEMP%\Commander` |
| Passwords of open FTP/SFTP sessions | Memory only, to reconnect |
