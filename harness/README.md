# Test harness

Plain Node scripts, usable by a person, a CI job or any coding agent. Each command prints what it checked
and exits with a non-zero code on failure.

## Static checks: `npm run check`

1. Interface texts: both languages complete, same placeholders, no unused keys, no text outside `i18n.ts`.
2. Type check and front-end build.
3. At the same time: interface logic (`harness/unit`, with Node's own test runner), `cargo fmt --check`,
   `cargo clippy -D warnings` and `cargo test`.

## End-to-end tests: `npm run e2e`

Builds a debug copy of the application, starts it and drives it through the WebView2 debugging port with
real keyboard and mouse events, then checks the screen and the files on disk.

Each suite in each language is a task with its own application, profile and sandbox. Several run at
the same time, so their windows open together. The result of each one is printed when it ends.

```powershell
npm run e2e
```

```powershell
npm run e2e -- all
```

```powershell
npm run e2e -- local --lang en --no-build
```

| Suite | Checks | Default |
| --- | --- | --- |
| `local` | Panels, drag and drop, copy, move, delete, viewer, editor, ZIP, search, compare, command line, tabs | yes |
| `tools` | Quick view, renaming many, copying with another name, synchronising, comparing files, properties, what takes up space, palette, other archives | yes |
| `guards` | Work that must not be lost: find and replace, changes made by other programs, external editing, background copies, quitting, folders that disappear | yes |
| `i18n` | Language switching in dialogs and menus, untranslated file names, persistence, window widths | yes |
| `sessions` | Session manager: create, edit, delete, persistence, no stored passwords, migration | yes |
| `github` | GitHub drive against a local stand-in: token, private repositories, one commit per file, failures that must keep the source | yes |
| `remote` | FTP, SFTP with password and key, dates, overwriting, dropped connections, saved session and start folder, changed host key | with `all` |
| `system` | Clipboard shared with File Explorer, paths and output copied as text, Recycle Bin | only by name |

| Option | Meaning |
| --- | --- |
| `--lang es\|en\|both` | Language of the suites (default `both`) |
| `--exe <path>` | Test this executable instead of building one |
| `--no-build` | Reuse the last debug build |
| `--parallel <n>` | Applications open at the same time (default 6). Lower it on a slow computer |
| `--admin` | Needed in a terminal opened as administrator, where WebView2 ignores the options the harness gives it. Passes them through a policy of the computer (`HKLM\SOFTWARE\Policies\Microsoft\Edge\WebView2`) that is removed at the end |

### What it touches

- Sandbox files, the application profile and screenshots live in `harness/.work` (ignored by git). Your
  settings are not read or changed.
- `github` runs `e2e/servers/github.mjs`. Debug builds take its address from `COMMANDER_GITHUB_API` and
  never read the real token; every other suite points that variable nowhere. To check the secure connection
  to the real service (it only sends a made-up token) and the Windows Credential Manager (it adds and removes
  its own entry): `cargo test -- --ignored` in `src-tauri`.
- `remote` starts servers on free ports of `127.0.0.1`, and creates a Python environment in
  `harness/.work/venv` the first time (set `HARNESS_PYTHON` to use your own interpreter).
- `system` **overwrites your clipboard** and **leaves a file in your Recycle Bin**. Ask before running it.
- Close other test runs first: they use the same folders. Release builds keep the SFTP fingerprints in the
  real application folder, so run `remote` against debug builds.

### Writing a test

A suite is a module in `e2e/suites` whose default export receives:

| Name | Use |
| --- | --- |
| `app` | Driver: `open`, `go`, `click`, `key`, `type`, `drag`, `row`, `tool`, `button`, `waitFor`, `screenshot` |
| `check(title, ok, detail)` | Records one result |
| `step(title, body)` | Isolates a scenario: a failure is reported with a screenshot and the next one runs |
| `dir` | Empty sandbox folder of the suite |
| `t(key, params)` | The application's text in the current language. Never hard-code labels |

Add the new suite name to `KNOWN` (and to `DEFAULT` or `ALL`) in `e2e/run.mjs`. A suite that needs a
server exports `start()`, returning `{ env, stop }`; `prepare()` runs once before all tasks, and `alone = true` keeps
the suite from running at the same time as others. `lib/files.mjs` has helpers for the files of the sandbox.

## In GitHub Actions

`.github/workflows/ci.yml` runs the static checks and all the suites, `system` included because the machine is
discarded afterwards. It also installs the installer, runs `local` and `sessions` on the installed application, and
uninstalls it.

Not covered by the harness: the pages of the installer, dragging from File Explorer, FTPS, real servers, the real
GitHub, USB and network drives.
