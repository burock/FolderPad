# FolderPad

A small, native-feeling file browser and editor for **local folders and SFTP servers**, built with [Tauri](https://tauri.app) (Rust + TypeScript).

- **Sidebar rail**: Favorites, your home folder, the whole computer, and any number of SFTP connections
- **Text files** open in a CodeMirror editor with syntax highlighting, find/replace, tabs, encodings and line-ending control (Format menu)
- **Binary files** open in a virtualized hex view, so multi-GB files open instantly
- **⌘K / Ctrl+K** command palette (fuzzy file search), **⇧⌘F / Ctrl+Shift+F** find in files (works over SFTP too)
- Create, rename and delete files and folders (local deletes go to the Trash)
- SFTP passwords and key passphrases are stored in the **system keychain** (macOS Keychain, Windows Credential Manager, Linux Secret Service), never in app files
- Host keys are verified (trust on first use, with a warning if a key changes)
- Light and dark themes

> Status: developed and tested on macOS. Windows and Linux builds are provided by CI but have had little real-world testing, so bug reports are welcome.

## Download

Installers for macOS, Windows and Linux (`.dmg`, `.msi`/`.exe`, `.deb`/`.rpm`/AppImage) are attached to each [release](../../releases) when one is published.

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
| `src-tauri/src/provider.rs` | `Provider` trait with `Local` and `Sftp` implementations (add FTP/S3/WebDAV here) |
| `src-tauri/src/lib.rs` | Tauri commands, native menu, search, keychain access |

## License

[MIT](LICENSE)
