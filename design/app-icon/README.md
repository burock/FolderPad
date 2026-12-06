# FolderPad app icon

Two variants: `light/` (5a) and `dark/` (5b). Each has a source `icon.svg` (1024×1024, macOS grid: 824px tile, 100px margin) and PNGs at 32, 64, 128, 128@2x, 256, 512 and 1024 (`icon.png`).

For Tauri, the simplest route is to generate every platform format (.icns, .ico, all PNGs) from the 1024 PNG:

```
npm run tauri icon design_handoff_folderpad_native/app-icon/light/icon.png
```

This writes to `src-tauri/icons/`, which `tauri.conf.json` already references.
