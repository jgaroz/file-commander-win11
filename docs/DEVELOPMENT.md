# Development

## Requirements

- Windows 11 (the engine uses Win32 APIs).
- Node.js 23.6 or later (the harness imports TypeScript directly).
- Rust with the MSVC toolchain, including `rustfmt` and `clippy`.
- Visual Studio Build Tools with the C++ workload.
- For the remote end-to-end tests only: Python 3 and OpenSSH's `ssh-keygen`.

## Commands

| Command | Result |
| --- | --- |
| `npm install` | Installs the JavaScript dependencies |
| `npm run app` | Runs the application with live reload |
| `npm run check` | Static checks and unit tests of both sides |
| `npm run e2e` | End-to-end tests on a debug build (see [the harness](../harness/README.md)) |
| `npm run dist` | Release build and installer |

The release outputs are `src-tauri\target\release\commander.exe` and
`src-tauri\target\release\bundle\nsis\Commander_<version>_x64-setup.exe`.

## Adding a text

Interface text:

1. Add a key with its English text to `en` in `src/i18n.ts`, and the Spanish one to `es`. The build fails
   if either is missing.
2. Use `t("key")`, or `t("key", { n })` with `{n}` in the text.

Engine message: `tr!("Cannot open {}", "No se puede abrir {}", path.display())`.

`npm run check` fails on unused keys, on placeholders that differ between languages and on Spanish text
outside `src/i18n.ts`.

## Adding a language

1. Add a dictionary typed as `Record<Key, string>` to `src/i18n.ts`, register it in `dictionaries` and
   `LANGUAGES`, and give it a locale in `locale()` and a rule in `initialLanguage()`.
2. Extend `tr!` in `src-tauri/src/i18n.rs` to take the extra translation.
3. Add the installer language in `src-tauri/tauri.conf.json` (`bundle.windows.nsis.languages`).

## Adding a command to the interface

Add it to `commands()` in `src/main.ts`: that puts it in the palette and, with `menu: true`, in the F9 menu. If it
has a key, add it to `onKey`, to the help window and to the user manual. Logic worth testing on its own goes in a
module without run-time imports, with a test in `harness/unit`.

## Adding an engine command

Write it in `commands.rs`, register it in `lib.rs` and add a typed wrapper in `src/api.ts`. Commands that
touch disk or network are `#[tauri::command(async)]` or start their own thread.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main`, on pull requests and by hand (*Run workflow*):

| Job | What it does |
| --- | --- |
| Checks and end-to-end tests | `npm run check`, then every end-to-end suite, including `system` |
| Installer | `npm run dist`, installs the result silently, tests the installed application, uninstalls it, and keeps the installer as the `Commander-setup` artifact |

The compiler version is fixed in the workflow (`RUST_VERSION`). When a suite fails, its screenshots are in the
`screenshots` artifact. The workflow has read-only permissions and uses no secrets.

## Releasing

1. Set the version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`.
2. Describe the changes in `CHANGELOG.md`.
3. `npm run check`, `npm run e2e -- all`, then `npm run dist`.
4. Push to `main` and wait for the CI workflow to pass.
5. Publish the installer that run tested, not a local build, which contains paths of your computer. Take the
   number of the run from `gh run list`, and give the release the commit it was built from:

```powershell
gh run download <run> -n Commander-setup -D release
```

```powershell
gh release create v<version> (Get-Item release\*.exe).FullName --target <commit> --title "Commander <version>" --generate-notes
```
