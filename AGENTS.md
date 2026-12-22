# Agent guide

Instructions for any coding agent (and any person) changing this repository. Nothing here depends on a
particular assistant or vendor: the harness is made of plain `npm` scripts that exit non-zero on failure.

## The project

Commander is a two-panel file manager for Windows 11 in the style of Norton Commander. Tauri 2: a Rust
engine (`src-tauri/`) and a TypeScript interface without a UI framework (`src/`). Windows only.

- How it fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Building and releasing: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- Test harness: [harness/README.md](harness/README.md)
- What the application does: [docs/USER_MANUAL.md](docs/USER_MANUAL.md)

## Definition of done

1. `npm run check` passes (texts, type check, build, `rustfmt`, `clippy -D warnings`, unit tests).
2. `npm run e2e` passes when behaviour or the interface changed; run `-- all` after touching FTP/SFTP.
3. New behaviour has a test: a unit test in `src-tauri/src` for the engine, one in `harness/unit` for
   interface logic without a screen, a suite step in `harness/e2e/suites` for the interface.
4. The documents affected by the change are updated.
5. The CI workflow (`.github/workflows/ci.yml`) passes: it runs all of the above on a clean machine.

## Rules

### Language

- Code, comments, identifiers, test names and documentation are written in English.
- The interface is bilingual (Spanish and English). No user-facing literal outside these two places:
  - TypeScript: add the key to **both** `en` and `es` in `src/i18n.ts` and call `t("key")`.
  - Rust: `tr!("English {}", "Español {}", value)`.
- Never translate or alter user data: file and folder names, paths, volume labels, file contents and
  command output are passed as parameters or shown as they are.
- Text that is already on screen must change with the language. A new long-lived component needs a
  `retranslate()` that `changeLanguage` in `src/main.ts` calls.

### Data safety

These protect the user's files; do not weaken them to simplify code.

- Never overwrite in place: write a temporary file next to the target, then rename.
- A source is removed only after its copy completed; skipped items stay in the source.
- Synchronising skips whatever changed since it was compared, and deletes only what the user has seen listed.
- Never discard work without asking: unsaved text, running jobs, copies edited with other programs.
- Deleting never follows symbolic links or junctions; copying skips them and says so.
- Names coming from ZIP files or servers go through `safe_name` / `clean_name`.
- Sending to the Recycle Bin never falls back to permanent deletion.
- Programs opened from a ZIP or a server require confirmation.
- Passwords are never written to disk. The SFTP host key is checked before credentials are sent.
- The GitHub token lives only in the Windows Credential Manager. Repositories are created private and are
  never deleted, moved or renamed. Tests never use the real token or the real account.

### Interface

- Insert text with `h()` (text nodes). `innerHTML` is reserved for the built-in icons.
- Every command is reachable from the keyboard and listed in `commands()` (`src/main.ts`), which feeds the
  palette and the F9 menu.
- Check both themes (`win11`, `norton`) and a 760 px wide window.

## Working safely on a developer machine

- End-to-end tests run the real application with a private profile inside `harness/.work`.
- Do not run `npm run e2e -- system` without asking: it overwrites the clipboard and adds a file to the
  Recycle Bin.
- Tests only create and delete files inside their own sandbox folders. Keep it that way.
