# User manual

Commander 1.2 is a two-panel file manager for Windows 11. This manual explains everything it does. Inside the
application, **F1** shows the keyboard shortcuts.

- [Installing](#installing)
- [First steps](#first-steps)
- [The window](#the-window)
- [Language](#language) and [theme](#theme)
- [Selecting](#selecting) and [moving around](#moving-around)
- [Files and folders](#files-and-folders)
- [Viewing and editing](#viewing-and-editing)
- [ZIP and other archives](#zip-and-other-archives)
- [Searching and comparing](#searching-and-comparing)
- [Servers and sessions](#servers-and-sessions)
- [GitHub](#github)
- [Command line](#command-line)
- [All shortcuts](#all-shortcuts)
- [Where Commander keeps its data](#where-commander-keeps-its-data)
- [If something goes wrong](#if-something-goes-wrong)
- [Limitations](#limitations)

## Installing

Download `Commander_<version>_x64-setup.exe` from the
[latest release](https://github.com/jgaroz/file-commander-win11/releases/latest) and run it. It installs for your
user only and needs no administrator rights.
The installer is not code signed, so SmartScreen may warn: choose *More info* → *Run anyway* if you got the
file from this project.

To update, download and run the new installer; your settings are kept. To remove Commander, use *Settings → Apps → Installed
apps*. If you connected GitHub, press **Disconnect** first so that the token does not stay in Windows.

## First steps

![The main window](images/main.png)

1. Go to the folder with your files in the left panel: double click folders, or use the arrows and Enter.
   Backspace goes up one level.
2. Press **Tab** to move to the right panel and open the folder where you want to take them.
3. Press **Tab** again to go back, select files with Insert or Ctrl+click, and press **F5** to copy them or **F6**
   to move them. Dragging them to the other panel does the same.
4. Press **Ctrl+P** and type what you want to do when you do not remember the key.

## The window

From top to bottom: toolbar, the two panels, the command output (hidden until used), the command line and
the function-key bar. The **active panel** has a highlighted border; commands act on it, and the other
panel is the default destination.

Each panel has drive buttons, tabs, a path bar, sortable columns, the file list and a summary line. Changes
made by other programs in local folders appear on their own within a couple of seconds; on servers, network
drives and GitHub press Ctrl+R.

**Ctrl+P** opens the command palette: type a few letters of any command, favorite, drive or recent folder and
press Enter. It is the quickest way to find something that has no key of its own.

## Language

Press the language button in the toolbar (it shows the current language) and choose **English** or
**Español**. The F9 menu offers the same choice. The change is immediate and remembered. The first time,
Commander uses Spanish on a Spanish system and English otherwise.

Every text of the application changes, including error messages and date and number formats. File names,
folder names, drive labels and file contents are never translated. Some texts belong to Windows rather
than to Commander and keep the system language: the reason Windows gives inside an error message, the
date pickers in the search dialog, and the output of the commands you run. Messages coming from FTP,
SSH or ZIP libraries are in English.

## Theme

The theme button switches between the Windows 11 look, light or dark like the system, and the classic blue one.

![The classic theme](images/classic-theme.png)

## Selecting

| Action | Keyboard | Mouse |
| --- | --- | --- |
| Move the cursor | Arrows, Page Up/Down, Home, End | Click |
| Select one item | Insert or Space | Ctrl+click |
| Select a range | Shift+arrows | Shift+click |
| Select all / by pattern | Ctrl+A / numeric `+` and `−` | |
| Invert | numeric `*` | |

Commands act on the selected items, or on the item under the cursor if none is selected. Space on a folder
also calculates its size. Type a few letters to jump to a name.

## Moving around

- **Tabs**: Ctrl+T opens another tab in the same panel, Ctrl+W closes it (so does the middle button of the mouse)
  and Ctrl+Tab goes to the next one. They are restored the next time.
- **Favorites**: Ctrl+D shows the usual Windows folders and yours. The same menu adds or removes the current folder.
- **Filter**: Ctrl+F shows only the names that match, such as `*.txt;photo`. Esc removes the filter.
- **Path**: click it or press Ctrl+L to type or paste one.
- **Sorting**: click a column header; click again to reverse the order.
- **Hidden files**: Ctrl+H shows or hides them.

## Files and folders

| Command | How |
| --- | --- |
| Copy / move to the other panel | F5 / F6 (the destination can be edited; if it does not exist, Commander offers to create it or, for a single file, to use it as the new name) |
| Copy with another name | Shift+F5, in the same folder |
| Drag and drop | Drag onto a panel, folder, tab or drive; Commander asks whether to move or copy. Ctrl proposes copy, Shift move |
| Copy, cut, paste | Ctrl+C, Ctrl+X, Ctrl+V (also to and from File Explorer) |
| Rename | F2 or Shift+F6; several at once with Ctrl+M |
| New folder / new file | F7 (`a\b` creates both) / Shift+F4 |
| Delete | F8 or Del sends to the Recycle Bin; with Shift, permanently |
| Copy the full path as text | Ctrl+Shift+C |
| Properties | Alt+Enter: size, dates, read-only and hidden, and checksums to verify a download |
| What takes up space | Alt+Shift+Enter measures every folder and sorts by size |

Network and removable drives, ZIP files and servers have no Recycle Bin; Commander says so before deleting.

When a file already exists you can overwrite it, overwrite only if the new one is newer, keep both, skip it
or cancel, for one file or for all.

**In the background** sends an operation to a line above the command prompt, with its speed, the time left and
a button to cancel it, so that you can go on working. Several can run at once. Commander asks before closing if
one has not finished.

### Renaming several files

![Renaming several files](images/rename.png)

Select them and press **Ctrl+M**. The list shows each new name as you type, and what is wrong with it.

| In the name | Becomes |
| --- | --- |
| `[N]`, `[E]` | The current name, the current extension |
| `[N1-3]`, `[N5-]`, `[N2]` | Characters 1 to 3, from the 5th on, only the 2nd |
| `[C]` | A number (first number, step and digits are set below) |
| `[D]`, `[T]` | Date and time of the file |
| `[P]` | Name of the folder |

*Find* and *Replace with* change the result; with *Regular expression*, `$1` inserts a group. The last renaming
can be undone from the same window, the F9 menu or the palette, until Commander is closed.

## Viewing and editing

![Quick view](images/quick-view.png)

- **Ctrl+Q** (quick view) uses the other panel to show the file or folder under the cursor. Files that are only
  in the cloud, and large files on servers, are not downloaded just for passing over them.
- **F3** shows text, images, PDF files and, for anything else, a hexadecimal view.
- **F4** edits text files up to 3 MB, keeping their encoding and line endings. Ctrl+S saves. If another
  program changed the file meanwhile, Commander asks before overwriting it.
- In both, **Ctrl+F** finds (Enter for the next, Shift+Enter for the previous) and **Ctrl+G** goes to a line.
  The editor can also replace, and Ctrl+Z undoes it.

Opening with Enter a file that is in a ZIP, on a server or on GitHub gives the Windows program a temporary copy.
Whenever you save it there, Commander offers to update the original, and warns if the original has changed too.

## ZIP and other archives

Open a ZIP with Enter and use it like a folder. **Alt+F5** compresses the selection into a ZIP in the other
panel; **Alt+F9** extracts the ZIP under the cursor there.

7z, RAR, TAR (also `.gz`, `.bz2`, `.xz`, `.zst`), CAB and ISO files can be extracted with Alt+F9 but not opened as
folders or changed.

## Searching and comparing

- **Alt+F7** searches by name pattern (`*.txt;report`), contents, type, size and date. Enter goes to the
  result, F3 views it, F4 edits it.
- **Compare** marks in each panel what is missing from the other and, where two files differ, the newer one.
  Then F5 copies them across.
- **Synchronise** compares the folders of both panels with their subfolders and lists the differences, with an
  arrow showing where each file would be copied. Choose the mode, press *Compare*, change what you want line by
  line (← → direction, = leave alone, Del delete, Space next option, F3 see the differences) and press *Synchronise*.
- **Compare two files** (F9 menu or palette) shows two text files side by side: the two selected ones, or the
  one under the cursor and the one with the same name in the other panel. N and P jump between differences.

![Synchronising folders](images/synchronise.png)

| Synchronisation mode | What it proposes |
| --- | --- |
| Both ways | Copies what is missing on each side and, where files differ, the newer one |
| Left → right, or right → left | Adds and updates in one direction. Never replaces a newer file or deletes |
| … with *Exact copy* | Also deletes what is extra in the destination and replaces newer files there |

Nothing changes until you press *Synchronise*; deletions are confirmed and use the Recycle Bin where there is one.
A file that changes between the comparison and the synchronisation is skipped and reported. GitHub gives no dates,
so files that differ there have no direction until you choose one.

## Servers and sessions

**Connect** (or Alt+F1 / Alt+F2 → Connect to FTP / SFTP) opens the session manager. The saved sessions are
on the left and the data of the chosen one on the right.

| To | Do this |
| --- | --- |
| Connect to a saved session | Double click it, or choose it and press Enter. If it needs a password, type it and press Enter again |
| Connect to a new server | **New**, fill in the data and **Connect** |
| Save without connecting | **Save session** |
| Change a session | Choose it, edit (F4 goes to the name) and **Save session** |
| Delete a session | Choose it and press **Delete** (or Del / F8) |

A session holds the name, protocol (FTP, FTPS or SFTP), server, port, user, private key file and the
**start folder** opened after connecting. A new server is saved automatically when the connection succeeds,
unless you untick "Save as a session". Connecting with a saved session never changes it.

**Passwords and key passphrases are never saved**: you type them each time. SFTP accepts a password or a
private key. The first time you connect to an SFTP server, check the fingerprint shown; Commander warns you
if it ever changes.

If the server drops the connection, Commander opens it again with the same data the next time it is needed; the
password is kept in memory only while the session is open. Copies use their own connection when the server allows
a second one, so you can keep browsing.

## GitHub

The **GitHub** button next to the drives (also Alt+F1 / Alt+F2 and the F9 menu) shows your own repositories
as folders. Organisation repositories are not listed.

### Connecting

The first time, Commander asks for a personal access token, which you create at
<https://github.com/settings/tokens>:

| Kind of token | What it needs |
| --- | --- |
| Classic | The `repo` scope |
| Fine-grained | Repository access: **All repositories**. Permissions: **Contents** and **Administration**, both *Read and write* |

The token is kept in the Windows Credential Manager (`Commander:GitHub`), never in a file. **Disconnect**
removes it from this computer; to revoke it, delete it on GitHub.

### What each action does

| In Commander | On GitHub |
| --- | --- |
| New folder (F7) in the list of repositories, or copying a folder there | A new **private** repository |
| New folder inside a repository | Kept with a hidden `.gitkeep` file (git has no empty folders) |
| Copy, create or save a file | One commit per file |
| Delete | One commit per file |
| Rename or move inside one repository | One commit per file, without uploading it again |
| Move between repositories, or to or from disk | Copied first; the source is removed only when the copy is safe |

Each commit message is the file name, the date and the time, for example `photo.jpg - 2026-12-22 18:30:05`.
Commits are pushed at once to the repository's default branch: `main` for repositories created with
Commander; an older repository keeps its own, such as `master`.

### Keep in mind

- **Repositories cannot be deleted, moved or renamed** from Commander. Use github.com.
- Deleted files stay in the history of the repository. So does anything you upload by mistake, including
  passwords or other secrets: deleting the file does not remove it from the history.
- A folder disappears when its last file is deleted or moved away.
- Each file can have at most 100 MB, and repository names use letters without accents, numbers, `.`, `-`
  and `_`.
- GitHub gives no file dates, so "overwrite if newer" never overwrites there, and comparing looks only at
  size (or contents).
- Large operations are slow: GitHub limits how fast an account may write, so Commander leaves a short pause
  between commits.
- A branch protected against direct pushes rejects the changes.
- Press the refresh button or Ctrl+R to see changes made elsewhere. A file that somebody else changed in
  the meantime is not overwritten or deleted.

## Command line

Type a command and press Enter; it runs with `cmd` in the folder of the active panel. `cd` and drive letters
change the panel. Ctrl+Enter inserts the name under the cursor, Ctrl+O shows or hides the output. For
interactive programs use the **Terminal** button.

## All shortcuts

| Key | Action |
| --- | --- |
| Tab | Switch panel |
| Enter / Backspace | Open / go up |
| F1 / F9 / F10 | Help / menu / quit |
| Ctrl+P | Command palette |
| F2 or Shift+F6 / Ctrl+M | Rename / rename several files |
| F3 / F4 / Shift+F4 | View / edit / new file |
| Ctrl+Q | Quick view |
| F5 / F6 / Shift+F5 | Copy / move to the other panel / copy with another name |
| F7 | New folder |
| F8 or Del / with Shift | Recycle Bin / delete permanently |
| Ctrl+C / Ctrl+X / Ctrl+V | Copy, cut, paste |
| Ctrl+Shift+C | Copy the full path as text |
| Insert, Space / Ctrl+A | Select / select all |
| Numeric `+` / `−` / `*` | Select by pattern / unselect / invert |
| Alt+Enter / Alt+Shift+Enter | Properties / what takes up space |
| Alt+F5 / Alt+F9 | Compress / extract |
| Alt+F7 | Search |
| Alt+F1, Alt+F2 | Change drive (left, right) |
| Alt+← / Alt+→, side buttons of the mouse | Back / forward |
| Ctrl+T / Ctrl+W / Ctrl+Tab | New, close, next tab |
| Ctrl+D | Favorites |
| Ctrl+F | Filter the panel |
| Ctrl+L | Type a path |
| Ctrl+H | Show hidden files |
| Ctrl+U / Ctrl+R | Swap panels / refresh |
| Ctrl+↓ / Ctrl+Enter / Ctrl+O | Command line / insert the name / show or hide the output |

## Where Commander keeps its data

| What | Where |
| --- | --- |
| Settings, tabs, favorites and saved sessions (without passwords) | `%LOCALAPPDATA%\es.commander.filemanager` |
| Fingerprints of the SFTP servers you trusted | `%APPDATA%\es.commander.filemanager\known_hosts.json` |
| GitHub token | Windows Credential Manager, `Commander:GitHub` |
| Temporary copies of files opened from a ZIP, a server or GitHub | `%TEMP%\Commander`, deleted two weeks after their last change |

Commander has no telemetry: it only connects to the servers you add and, if you use it, to GitHub.

## If something goes wrong

| What happens | What to do |
| --- | --- |
| "The server fingerprint has changed" | The server was reinstalled, or somebody is intercepting the connection. Ask its administrator before accepting |
| A server stops answering | Commander reconnects on its own the next time you use it. If it cannot, press **Disconnect** and connect again |
| A folder on a network drive or a server is out of date | Press Ctrl+R |
| GitHub rejects the token | It expired or lacks permissions: **Disconnect** and enter a new one ([what it needs](#connecting)) |
| A ZIP cannot be changed | It contains files protected with a password; Commander leaves it alone so as not to damage them |
| You closed the question about a file edited with another program | Save it again there and Commander asks again. The copy is in `%TEMP%\Commander` |
| Anything else | [Open an issue](https://github.com/jgaroz/file-commander-win11/issues) with the message shown and what you were doing |

## Limitations

- Files cannot be dragged from Commander to File Explorer (use Ctrl+C and Ctrl+V).
- Password-protected archives cannot be opened, and a ZIP that contains protected files cannot be changed.
- Only the last renaming of several files can be undone; copies, moves and deletions cannot.
- The command line and the terminal do not work inside GitHub, servers or ZIP files.
- Symbolic links and folder junctions are not copied (Commander tells you); they are never followed when
  deleting.
- The command line does not support interactive programs.
