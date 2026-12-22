# Commander

[![CI](https://github.com/jgaroz/file-commander-win11/actions/workflows/ci.yml/badge.svg)](https://github.com/jgaroz/file-commander-win11/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A two-panel file manager for Windows 11 in the style of Norton Commander, built with
[Tauri](https://tauri.app) (Rust engine, TypeScript interface). The interface is available in
**English and Spanish**.

![Commander with two panels](docs/images/main.png)

## Install

1. Open the latest successful run of the
   [CI workflow](https://github.com/jgaroz/file-commander-win11/actions/workflows/ci.yml?query=branch%3Amain+is%3Asuccess)
   and download `Commander-setup` from its artifacts (GitHub asks you to sign in, and keeps them for 90 days).
   You can also [build it yourself](docs/DEVELOPMENT.md).
2. Unzip it and run `Commander_1.2.0_x64-setup.exe`. It installs for the current user only; no administrator
   rights are needed.

The installer is not code signed, so Windows SmartScreen may warn the first time
("More info" → "Run anyway").

## Features

- Two panels with tabs, drives, favorites and history.
- Drag and drop between panels, onto folders, tabs and drives, and from File Explorer into the app.
- Copy, cut and paste (shared with File Explorer), move, rename, create and delete (Recycle Bin).
- Progress, cancellation, background operations and a question when a file already exists.
- **Synchronise folders**, on disk, in a ZIP or on a server, reviewing every change before it is made.
- **Rename many files** at once with masks and a preview, and undo it.
- Viewer (text, images, PDF, hexadecimal), quick view in the other panel, and text editor with find and replace.
- Search by name, content, size and date; comparison of folders and of text files.
- ZIP files as folders; compress, and extract also 7z, RAR and TAR.
- What takes up space, properties and checksums.
- A command palette that finds any command or recent folder.
- FTP, FTPS and SFTP, with a session manager to reuse connections.
- **GitHub as a drive**: your repositories are folders, and every file change is committed.
- A command line in the active folder.
- Windows 11 theme (light or dark, following the system) and classic blue theme.
- English or Spanish, switched from the toolbar at any time.

## Documentation

| Document | Contents |
| --- | --- |
| [User manual](docs/USER_MANUAL.md) | Installing, first steps, every feature, shortcuts, problems and limitations |
| [Architecture](docs/ARCHITECTURE.md) | Modules, data flow, safety guarantees |
| [Development](docs/DEVELOPMENT.md) | Requirements, building, releasing, adding texts |
| [Test harness](harness/README.md) | Static checks and end-to-end tests |
| [Agent guide](AGENTS.md) | Rules for coding agents and contributors |
| [Changelog](CHANGELOG.md) | What changed in each version |

## Quick start for developers

```powershell
git clone https://github.com/jgaroz/file-commander-win11.git
```

```powershell
cd file-commander-win11
```

```powershell
npm install
```

```powershell
npm run app
```

```powershell
npm run check
```

The requirements are in [Development](docs/DEVELOPMENT.md#requirements).

## License

[MIT](LICENSE)
