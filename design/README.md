# Handoff: FolderPad — Native macOS redesign (Rail + Command Palette)

## Overview
FolderPad is a Tauri desktop app for browsing and editing files on local and remote (SFTP) connections. This redesign updates its look to a minimal, native macOS style. Source of truth: screens **4a (light)**, **4b (dark)** and **4c (find in files)** in `File Browser Native.dc.html`. Screen **3c** shows the empty state (nothing open, Favorites empty).

## About the Design Files
The files in this bundle are **design references created in HTML**. They are prototypes that show the intended look and behavior, not production code to copy. Recreate them in the existing Tauri frontend (whatever framework it uses) with its established patterns. Open `File Browser Native.dc.html` in a browser to view them; the HTML uses inline styles, so you can read values straight from the markup.

## Fidelity
**High-fidelity.** Colors, type, spacing and radii are final. Match them closely. Use the platform system font, not a web font.

## Layout (window 1100×720 reference; must be resizable)
Four columns, left to right. Window corner radius 12px (native window chrome; use Tauri `titleBarStyle: "Overlay"` / hidden title so the traffic lights sit inside the rail).

### 1. Connection rail — 60px wide
- Background: light `#ebebed` / dark `#232325`. Right border 1px `rgba(0,0,0,0.08)` / `rgba(255,255,255,0.07)`.
- Column, centered, gap 8px, padding 16px 0.
- Top: traffic lights (native). In the mock they are 9px dots, horizontal, gap 5px, 14px bottom margin. Reserve that space.
- Items (38×38, radius 9px, icon 18px, stroke 1.6), in order:
  1. **Favorites** (star)
  2. **burak**: local home (house)
  3. **Computer**: local volumes (laptop)
  4. **zeus**: remote server
  5. **+**: add connection (20px, weight 300, color `#8e8e93` light / `#6e6e73` dark)
- Default icon color: light `#8e8e93` / dark `#98989d`.
- Active item: background light `rgba(0,0,0,0.07)` / dark `rgba(255,255,255,0.1)`; icon color = primary text.
- Connected status: 8px dot at bottom-right (right 3px, bottom 3px), `#34c759` light / `#30d158` dark, with a 2px ring in the rail background color. Shown on remote connections when connected.
- Hover (to implement): same fill as active, at about 60% strength. Show the connection name in a native tooltip.

### 2. File tree sidebar — 240px wide
- Background: light `#f3f3f5` / dark `#262628`. Right border same as rail.
- Header 52px, padding 0 10px 0 16px, row with gap 8px. Left (flex 1): name in 13px/600 (e.g. "zeus") over a subtitle in 11px secondary (e.g. "192.168.1.20 · SFTP").
- Right: **Find in files** button. 28×28, radius 6px, magnifier icon 16px (stroke 1.8), secondary color. Tooltip "Find in files (⇧⌘F)". When active: icon `#007aff` on `rgba(0,122,255,0.12)`.
- Tree: padding 4px 10px. Row height 24px, radius 5px, font 13px, gap 5px.
  - Indent: `6px + depth × 16px`.
  - Chevron 10px (stroke 3, color `#8e8e93` / `#6e6e73`), rotated 90° when expanded. Files get an invisible chevron so they stay aligned.
  - Folder icon 15px, stroke `#3d9bff` / `#64a8ff`, fill `rgba(61,155,255,0.18)` / `rgba(100,168,255,0.2)`.
  - File icon 15px, stroke `#8e8e93`.
  - Selected row: light = solid `#007aff` with white text and icon (focused source-list style); dark = `rgba(255,255,255,0.12)` with primary text.
  - Long names: single line, ellipsis.
- When **Favorites** is active in the rail, this column lists pinned items across all connections. Empty text: "Hover a file or folder and click ☆ to pin it." (12px secondary). On hover, every tree row shows a star toggle at the right edge.

### 3. Editor column — fills the remaining width
**Toolbar** (52px, padding 0 14px 0 20px, gap 12px, bottom border):
- Breadcrumb (flex 1): parent segments 13px secondary, separated by "›". The current file is 13px/600 in primary text. Clicking a segment reveals it in the tree.
- **Find in file field**: 200×28, radius 7px, bg `rgba(0,0,0,0.08)` / `rgba(255,255,255,0.07)`. Search icon 13px, placeholder "Find in file" 12px `#8e8e93`, "⌘F" hint on the right. Searches the open file only: highlights matches in the editor, with Enter / ⇧Enter for next / previous and a match count.
- **Text / Hex segmented control**: container padding 2px, radius 7px, bg `rgba(0,0,0,0.06)` / `rgba(255,255,255,0.07)`. Segments: padding 3px 11px, 12px text, radius 5px. Selected segment: light = `#fff` with shadow `0 0.5px 1.5px rgba(0,0,0,0.2)`; dark = `#636366` with `#f5f5f7` text. Unselected text: `#3a3a3c` / `#aeaeb2`. Replaces the old "Show as hex" button.
- **Info button**: 32×32, radius 6px, info-circle icon 20px. Color: `#6e6e73` light / `#aeaeb2` dark. Opens file info (size, type, modified date, permissions, full path), shown as a popover or a right-hand inspector panel. Hover fill: `rgba(0,0,0,0.06)` / `rgba(255,255,255,0.08)`.
- **Save**: padding 4px 14px, radius 6px, `#007aff` light / `#0a84ff` dark, white 13px/500. Disabled (about 40% opacity) when there are no unsaved changes. Shortcut ⌘S.

**Code area**:
- Font `"SF Mono", ui-monospace, Menlo, monospace`, 12.5px, line-height 21px, padding 10px 0.
- Gutter 52px, right-aligned line numbers, 18px right padding. Number colors: light `#c7c7cc` / dark `#545458`; current line number `#3a3a3c` / `#e5e5ea`.
- Current-line highlight: `rgba(0,122,255,0.06)` light / `rgba(255,255,255,0.05)` dark.
- Text: `#1d1d1f` / `#e5e5ea`.
- Light syntax hints (shell, plain text): comments `#8e8e93` / `#7c7c80`, italic. Commands (first word, e.g. docker, cd) `#ad3da4` / `#ff7ab2`. URLs `#0f68a0` / `#6bdfff`. Use the editor's own highlighter if one exists, with these colors.

**Status bar** (26px, top border, padding 0 16px, gap 16px, 11px `#8e8e93`):
- Left: file type ("Plain text"), or connection status with a 6px green dot.
- Right: "Ln 1, Col 1", "UTF-8", "LF".

### 4. Command palette (⌘K overlay)
- Centered horizontally, 96px from the top of the window, 540px wide, radius 12px.
- Background: `rgba(255,255,255,0.97)` / `rgba(44,44,46,0.96)`. Add a native vibrancy blur if available.
- Shadow: light `0 0 0 0.5px rgba(0,0,0,0.14), 0 24px 60px rgba(0,0,0,0.22)`; dark `0 0 0 0.5px rgba(255,255,255,0.15), 0 24px 60px rgba(0,0,0,0.5)`.
- Input row: 50px, padding 0 16px, 17px text, search icon 17px, bottom border.
- Results: padding 6px. Rows 34px, radius 7px, padding 0 10px, gap 10px, icon 15px, name 13px, path and shortcut 12px secondary.
- Highlighted row: `#007aff` / `#0a84ff`, white text, sub-text at 75–80% white.
- Two kinds of results:
  - **Files**: fuzzy match across the current connection, showing name and parent path.
  - **Actions**: e.g. "Search “query” in contents" (⇧⌘F), "Reveal in sidebar".
- Keyboard: ↑/↓ to move, ↩ to open, Esc to close. Click outside to close.

### 5. Find in files (screen 4c)
Triggered by the magnifier in the sidebar header or ⇧⌘F. The sidebar's tree is replaced by a search panel. Press Esc or click the magnifier again to return to the tree.
- Panel: column, gap 10px, padding 4px 10px.
- Query field: 28px tall, radius 7px, white background, focus ring `0 0 0 1px rgba(0,0,0,0.1), 0 0 0 3.5px rgba(0,122,255,0.35)`, 13px text. Toggles on the right: "Aa" (match case) and ".*" (regex), 11px `#8e8e93`, highlighted when on.
- Meta row (11px `#8e8e93`): scope on the left ("in ~/mediaserver", which defaults to the selected folder, else the connection root); counts on the right ("9 results · 3 files").
- Results grouped by file:
  - File header row: 24px, 12px/600, expand chevron, match count on the right.
  - Match rows: 24px, radius 5px, left padding 22px. Line number 11px mono `#aeaeb2` (18px, right-aligned), then a mono 11.5px snippet with the match highlighted `rgba(255,204,0,0.45)` (radius 2px).
  - Selected match: `#007aff` with white text; its highlight becomes `rgba(255,255,255,0.28)`.
- Clicking a match opens the file in the editor, scrolls to the line, and highlights that line `rgba(255,204,0,0.22)`. ↑/↓ moves through the results.
- On remote connections, run the search server-side (e.g. `grep -rn` / `rg --json` over SSH) and stream results in. Show a spinner and a Cancel option while it runs.

Also offer **Right-click folder → "Find in folder…"**, which opens the same panel scoped to that folder.

### Empty state (screen 3c)
- Toolbar shows "No file selected" (13px/600 `#8e8e93`).
- Center: file icon 40px (stroke `#c7c7cc`, 1.2), then "Select a file on the left" (15px/500 `#3a3a3c`), then "or press ⌘K to search" (12px `#8e8e93`).

## Interactions & State
- `activeConnection` (rail selection; `favorites` is a pseudo-connection)
- `expanded: Set<path>` per connection; `selectedPath`
- `openFile { path, size, type, content, dirty }`; `viewMode: 'text' | 'hex'`
- `favorites: path[]` (persist across sessions)
- `paletteOpen`, `paletteQuery`, `paletteIndex`
- `infoOpen`
- `sidebarMode: 'tree' | 'search'`; `findInFiles { query, matchCase, regex, scopePath, results[], selectedIndex, running }`
- `findInFile { open, query, index, count }`
- Connection status: `connected | connecting | error` drives the rail dot (green `#34c759`; use `#ff9f0a` for connecting and `#ff3b30` for error)
- Shortcuts: ⌘F find in file, ⇧⌘F find in files, ⌘K palette (go to file + commands), ⌘P go to file (palette, files only), ⌘S save, ⌘I info, ⇧⌘H toggle hex
- Hover feedback everywhere is a subtle fill (`rgba(0,0,0,0.05)` / `rgba(255,255,255,0.06)`). Transitions 120ms ease-out. No other animation.

## Design Tokens
| Token | Light | Dark |
|---|---|---|
| Window bg | #ffffff | #1e1e1e |
| Sidebar bg | #f3f3f5 | #262628 |
| Rail bg | #ebebed | #232325 |
| Text primary | #1d1d1f | #f5f5f7 |
| Text secondary | #6e6e73 | #98989d |
| Text tertiary | #8e8e93 | #8e8e93 |
| Separator | rgba(0,0,0,0.08) | rgba(255,255,255,0.07) |
| Accent | #007aff | #0a84ff |
| Success | #34c759 | #30d158 |

- Fonts: `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui` for UI; `"SF Mono", ui-monospace, Menlo` for code.
- Type sizes: 11 (labels, status), 12, 13 (body, tree), 15, 17 (palette input).
- Radii: 5 (rows), 6 (buttons), 7 (fields, segmented control), 9 (rail items), 12 (window, palette).
- Spacing: multiples of 2 and 4. Key values: 8, 10, 12, 14, 16, 20.
- Prefer native dark/light switching via `prefers-color-scheme`.

## Assets
Icons are Lucide (lucide.dev) at stroke 1.6: star, house, laptop, server, folder, file, search, info, terminal, chevron-right. No images. The emoji icons in the current app (🏠 🌐 💻 ⭐) are replaced by these.

## Files
- `File Browser Native.dc.html`: all screens. **4a/4b** = target (rail + palette, light/dark). **4c** = find in files. 3a = alternative split layout. 3c = empty state.
