# FolderPad

A small, native-feeling file browser and editor for **local folders and SFTP servers**, built with [Tauri](https://tauri.app) (Rust + TypeScript).

- **Sidebar rail**: Favorites, your home folder, the whole computer, and any number of SFTP connections
- **Text files** open in a CodeMirror editor with syntax highlighting, find/replace, tabs, encodings and line-ending control (Format menu)
- **Binary files** open in a virtualized hex view, so multi-GB files open instantly. **Unlock** in the toolbar lets you edit: type hex digits, or press Tab (or click) to type in the text column. Bytes are replaced in place, never inserted or removed, and Save writes only the changed ones. ⌘Z / Ctrl+Z undoes; **Lock** makes it read-only again
- **Previews** for images (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG, TIFF; HEIC where the system can show it), **PDF**, **Word** (`.docx`), **Excel** (`.xlsx`) and **PowerPoint** (`.pptx`), locally and over SFTP. They are read-only. PDFs are drawn as they are; the Office previews are simplified: Word pages can break in other places, Excel shows values as last saved without charts or pictures, and PowerPoint has no animations. Old `.doc`/`.xls`/`.ppt` and password-protected Office files are not covered. ⇧⌘V / Ctrl+Shift+V switches the preview off and on, Hex still shows the bytes
- **Zip and tar files** (`.zip`, `.jar`, `.war`, `.tar`, `.tar.gz`/`.tgz`, `.tar.bz2`, `.tar.xz`, `.tar.zst`) open as a list of what is inside, locally and over SFTP. Click a file to open it like any other: text, tables, previews, hex, or an archive inside the archive. Nothing is unpacked to disk and the archive is never changed; *Save As* makes a copy of a text file that you can edit. Not covered: password-protected files, `.7z`, `.rar`, and compressed files over 256 MB unpacked
- **CSV / TSV / fixed-width files** open in a read-only **Grid** view: the delimiter (comma, semicolon, tab, pipe or any character) is detected, fixed-width columns are found from the space gaps and can be adjusted by clicking a ruler; numbers are right-aligned. Edit in the Text view.
- **File ▸ Save / Save As…**, a resizable sidebar (drag its edge, double-click to reset) and a **Refresh** button (⌘R / Ctrl+R, F5)
- **Open with FolderPad**: on Windows, right-click a file, folder or folder background in Explorer (on Windows 11 under *Show more options*; turn it off in the File menu). On macOS, FolderPad is listed in Finder's *Open With* menu, and you can drop files/folders on its Dock icon. Also `folderpad <path>` from a terminal.
- **Default for text files** (Windows): FolderPad offers to become the default app for `.txt` files instead of Notepad. Windows only lets you change this in Settings, so FolderPad opens the right page and you pick it there. Also under *File ▸ Make Default for Text Files…*
- **Open in the default app**: right-click a file or its tab ▸ *Open in Excel* (or whichever app your computer uses for that type; also in ⌘K). For files on this computer and mapped or network drives, not SFTP
- **Administrator mode** (Windows): *File ▸ Run in Administrator Mode…*, also offered next to an "Access is denied" message, restarts FolderPad with administrator rights after Windows asks for permission, and opens your files again. The title bar then says *(Administrator)*; close FolderPad and open it again to go back. In this mode Windows blocks dragging files in from Explorer, and mapped drives may need to reconnect
- **Drag and drop**: drop files or folders anywhere on the window to open them
- **Path box with Go** above the sidebar: type or paste any folder (or file) path, absolute, relative, or starting with `~`, and press Enter. **↑** goes to the parent folder, and right-click a folder ▸ *Open here* makes it the top of the sidebar. Works on SFTP too, so you are not limited to the home folder (⇧⌘L / Ctrl+Shift+L focuses it)
- **One font for every file**: *Format ▸ Font ▸ Choose Font…* picks a fixed-width font installed on your computer and its size, used by the text, hex and grid views (the rendered Markdown preview keeps its reading font). Bigger / Smaller / Default Size are ⌘+ / ⌘- / ⌘0
- **Closing tabs**: right-click a tab for *Close*, *Close All* (⇧⌘W / Ctrl+Shift+W) and *Close All But This*, also in the File menu. Unsaved changes are asked about once, before anything closes
- **Blank pages**: ⌘T / Ctrl+T (or the **+** after the tabs) opens an untitled page for scratch work. Save puts it wherever you choose (on this computer or on the SFTP server you are browsing); closing it asks whether to save or discard
- **Beautify** (the wand button, ⌥⇧F / Shift+Alt+F, or Format ▸ Beautify): formats SQL (MySQL, PostgreSQL, SQL Server, PL/SQL, SQLite, MariaDB dialects), JSON, XML, HTML, CSS/SCSS/LESS, JavaScript/TypeScript, YAML and Markdown. With a selection, only the selection is formatted; it is one undo step
- **⌘K / Ctrl+K** command palette (fuzzy file search), **⇧⌘F / Ctrl+Shift+F** find in files (works over SFTP too)
- Create, rename and delete files and folders (local deletes go to the Trash)
- SFTP passwords and key passphrases are stored in the **system keychain** (macOS Keychain, Windows Credential Manager, Linux Secret Service), never in app files
- Host keys are verified (trust on first use, with a warning if a key changes)
- Light and dark themes

> Status: developed and tested on macOS. Windows and Linux builds are provided by CI but have had little real-world testing, so bug reports are welcome.

## Download

**Latest version:** these links always fetch the installers of the newest [release](../../releases/latest).

| Platform | Download |
|---|---|
| macOS, Apple silicon (M1 and later) | [FolderPad-macos-arm64.dmg](../../releases/latest/download/FolderPad-macos-arm64.dmg) |
| macOS, Intel | [FolderPad-macos-x64.dmg](../../releases/latest/download/FolderPad-macos-x64.dmg) |
| Windows (installer) | [FolderPad-windows-x64-setup.exe](../../releases/latest/download/FolderPad-windows-x64-setup.exe) |
| Windows (MSI, for managed installs) | [FolderPad-windows-x64.msi](../../releases/latest/download/FolderPad-windows-x64.msi) |
| Linux, AppImage (any distribution, updates itself) | [FolderPad-linux-x86_64.AppImage](../../releases/latest/download/FolderPad-linux-x86_64.AppImage) |
| Linux, Debian / Ubuntu | [FolderPad-linux-amd64.deb](../../releases/latest/download/FolderPad-linux-amd64.deb) |
| Linux, Fedora / RHEL | [FolderPad-linux-x86_64.rpm](../../releases/latest/download/FolderPad-linux-x86_64.rpm) |

Older versions are on the [releases](../../releases) page. Builds made between releases (from any branch) are on the [Build workflow](../../actions/workflows/build.yml) runs, under *Artifacts* at the bottom of a run (needs a GitHub sign-in).

Copies installed from a release can update themselves: **FolderPad ▸ Check for Updates…** on macOS, **Help ▸ Check for Updates…** on Windows and Linux. A quiet check also runs once a day (turn it off with *Check for Updates Automatically* in the same menu). On Linux, use the AppImage for in-app updates. Copies built from source can't update themselves.

To publish a release, open the [Release workflow](../../actions/workflows/release.yml) and choose **Run workflow** on `main`. It tags the newest commit (such as `v0.1.120`), and the Build workflow then builds every platform and publishes the release when all of them succeed. Pushing such a tag yourself does the same. In-app updates need the updater signing key in the repository secrets; see the top of `.github/workflows/build.yml`.

## Build from source

Prerequisites: [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs), and the [Tauri system dependencies](https://tauri.app/start/prerequisites/).

```bash
npm install
npm run tauri dev      # run in development
npm run tauri build    # produce an installer / app bundle in src-tauri/target/release/bundle
```

Platform notes:

- **macOS**: Xcode command line tools.
- **Windows**: Visual Studio C++ Build Tools and Strawberry Perl (for the bundled OpenSSL).
- **Linux (Fedora/RHEL 9)**:
  ```bash
  sudo dnf install webkit2gtk4.1-devel openssl-devel libappindicator-gtk3-devel librsvg2-devel libxdo-devel
  sudo dnf group install "C Development Tools and Libraries"
  ```
  Debian/Ubuntu: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev libssl-dev libxdo-dev build-essential`.
  Saved SFTP passwords need a running Secret Service (e.g. gnome-keyring).

## Project layout

| Path | What |
|---|---|
| `src/main.ts` | UI: rail, sidebar tree, tabs, palette, find in files |
| `src/editor.ts` | CodeMirror setup, themes, per-file settings |
| `src/grid.ts` | CSV / fixed-width parsing and the Grid view |
| `src/viewer/` | Previews of images, PDF, Word, Excel and PowerPoint, and the contents of archives, one module per format |
| `src-tauri/src/provider.rs` | `Provider` trait with `Local` and `Sftp` implementations (add FTP/S3/WebDAV here) |
| `src-tauri/src/archive.rs` | Read-only `Provider` for the inside of zip and tar files |
| `src-tauri/src/lib.rs` | Tauri commands, native menu, search, keychain access |
| `src-tauri/src/shell.rs` | Windows Explorer "Open with FolderPad" registry entries |
| `src-tauri/src/default_app.rs` | Windows default-app registration for text files |
| `src-tauri/src/admin.rs` | Windows administrator mode (restart elevated) |
| `src-tauri/Info.plist` | macOS document types (Finder "Open With") |

## License

[MIT](LICENSE)
