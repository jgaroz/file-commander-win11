# Changelog

## 1.2.0

New:

- **Synchronise folders**: every difference between two trees with what will be done about it, editable line
  by line before anything changes.
- **Rename several files** (Ctrl+M) with masks, numbering, find and replace, and a preview. It can be undone.
- **Quick view** (Ctrl+Q): the other panel shows the file under the cursor.
- **Command palette** (Ctrl+P): any command, favorite or recent folder by typing a few letters.
- **Operations in the background**, with speed and time left. Servers can be browsed while they copy.
- Files from a ZIP, a server or GitHub can be edited with any Windows program: Commander offers to update the
  original when they are saved.
- Compare two text files side by side.
- Find, replace and go to line in the viewer and the editor.
- Properties (Alt+Enter) with attributes, dates and MD5, SHA-1 and SHA-256 checksums.
- "What takes up space" measures every folder and sorts by size.
- Extract 7z, RAR, TAR and other archives.
- Panels show changes made by other programs on their own.
- Copy with another name (Shift+F5), copy the path as text (Ctrl+Shift+C), create a missing destination
  folder when copying, and back/forward with the side buttons of the mouse.

Fixed — could lose or damage data:

- Adding files to a ZIP that contained password-protected files left those unreadable. Such a ZIP is no longer
  changed.
- Overwriting a file on a server deleted the old one before the new one was in place.
- Copying a folder into itself through a junction filled the disk.
- A command typed in a network folder ran in `C:\Windows`.
- F5, Ctrl+R and other browser keys could reload the page and lose what was being edited.
- Closing the window did not warn about unsaved changes or unfinished operations.
- The editor overwrote changes made meanwhile by other programs without asking.

Fixed — other:

- FTP and SFTP sessions reconnect after the server drops them.
- Uploaded files keep their date; files extracted from a downloaded ZIP keep the Windows warning mark.
- Downloads needed to add files to a ZIP or GitHub could not be cancelled, nor could comparing folders.
- Changing folder quickly could show a panel with the files of one place and the path of another.
- Slow panels no longer delay the start; typing a path is not interrupted by a refresh.
- After pressing a button that then disappears, dialogs stopped answering to the keyboard.
- The toolbar was cut at some window widths.
- ZIP comments are kept, ZIP files with Deflate64 can be read, Ctrl+C in the output copies its text, and
  temporary copies are removed after two weeks.

Project:

- MIT license, public repository and continuous integration that tests and builds the installer.
- The test harness runs its suites at the same time and has two new ones, `tools` and `guards`.
- User manual with installation, first steps, screenshots and troubleshooting.

## 1.1.0

- GitHub as a drive: your repositories as folders, private repositories from new folders, and one commit per
  file on the default branch. The token is kept in the Windows Credential Manager.
- Interface in English or Spanish, switchable at any time; file and folder names are never translated.
- FTP/SFTP session manager: named sessions with a start folder; edit, delete and reconnect. Profiles saved
  by 1.0.0 are kept. Passwords are still never saved.
- Test harness: `npm run check` and `npm run e2e`.
- Documentation in English: user guide, architecture, development and agent guide.
- Code comments and test names translated to English.

## 1.0.0

- First version: two panels, file operations, viewer and editor, ZIP, FTP/FTPS/SFTP, search, comparison,
  command line and two themes.
