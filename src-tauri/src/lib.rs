mod archive;
mod admin;
mod fonts;
mod netdrives;
mod open_with;
mod provider;
mod shell;
mod default_app;

use provider::{looks_binary, sniff_bom, Entry, FileInfo, Stat, Local, Provider, Sftp, SftpAuth};
use std::collections::HashMap;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{AboutMetadata, CheckMenuItem, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::{ipc::Response, AppHandle, Emitter, Manager, State, Wry};

struct Connections {
    map: Mutex<HashMap<String, Arc<dyn Provider>>>,
    next: Mutex<u32>,
}

impl Connections {
    fn get(&self, id: &str) -> Result<Arc<dyn Provider>, String> {
        self.map.lock().unwrap().get(id).cloned().ok_or_else(|| format!("unknown connection '{id}'"))
    }
}

#[tauri::command(async)]
fn connect_sftp(
    app: tauri::AppHandle,
    state: State<Connections>,
    host: String,
    port: u16,
    user: String,
    password: Option<String>,
    key_path: Option<String>,
    passphrase: Option<String>,
    trust: Option<String>,
) -> Result<String, String> {
    let known = app.path().app_config_dir().map_err(|e| e.to_string())?.join("known_hosts");
    let s = Sftp::connect(&host, port, &user, SftpAuth { password, key_path, passphrase }, &known, trust.as_deref())?;
    let mut n = state.next.lock().unwrap();
    *n += 1;
    let id = format!("sftp-{}", *n);
    state.map.lock().unwrap().insert(id.clone(), Arc::new(s));
    Ok(id)
}

/// Makes the inside of a .zip or .tar file available as a (read-only) connection. Nothing is read yet.
#[tauri::command]
fn open_archive(state: State<Connections>, id: String, path: String) -> Result<String, String> {
    let a = archive::Archive::open(state.get(&id)?, path);
    let mut n = state.next.lock().unwrap();
    *n += 1;
    let id = format!("archive-{}", *n);
    state.map.lock().unwrap().insert(id.clone(), Arc::new(a));
    Ok(id)
}

#[tauri::command(async)]
fn archive_tree(state: State<Connections>, id: String) -> Result<archive::Listing, String> {
    state.get(&id)?.tree()
}

#[tauri::command]
fn disconnect(state: State<Connections>, id: String) {
    if id != "local" {
        state.map.lock().unwrap().remove(&id);
    }
}

#[tauri::command(async)]
fn home_dir(state: State<Connections>, id: String) -> Result<String, String> {
    state.get(&id)?.home()
}

/// Lists a folder the user opened, also when it is one of Windows' old-name links such as
/// "Local Settings" (see `Provider::list_link`).
fn list_through(p: &dyn Provider, path: &str) -> Result<Vec<Entry>, String> {
    p.list(path).or_else(|e| p.list_link(path).ok_or(e))
}

#[tauri::command(async)]
fn list_dir(state: State<Connections>, id: String, path: String) -> Result<Vec<Entry>, String> {
    list_through(&*state.get(&id)?, &path)
}

#[tauri::command(async)]
fn file_info(state: State<Connections>, id: String, path: String) -> Result<FileInfo, String> {
    let p = state.get(&id)?;
    let size = p.size(&path)?;
    let sample = p.read_range(&path, 0, 8192)?;
    let bom = sniff_bom(&sample);
    Ok(FileInfo {
        size,
        binary: bom.is_none() && looks_binary(&sample),
        encoding: bom.unwrap_or("utf-8").to_string(),
    })
}

#[tauri::command(async)]
fn file_stat(state: State<Connections>, id: String, path: String) -> Result<Stat, String> {
    state.get(&id)?.stat(&path)
}

#[tauri::command(async)]
fn file_hash(state: State<Connections>, id: String, path: String) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let p = state.get(&id)?;
    let mut h = Sha256::new();
    let mut off = 0u64;
    loop {
        let chunk = p.read_range(&path, off, 1 << 20)?;
        if chunk.is_empty() { break; }
        off += chunk.len() as u64;
        h.update(&chunk);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

// Secrets live in the OS keychain (Keychain / Credential Manager / Secret Service), never in app files.
fn secret_entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("FolderPad", account).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn secret_set(account: String, secret: String) -> Result<(), String> {
    secret_entry(&account)?.set_password(&secret).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn secret_get(account: String) -> Option<String> {
    secret_entry(&account).ok()?.get_password().ok()
}

#[tauri::command(async)]
fn secret_delete(account: String) {
    if let Ok(e) = secret_entry(&account) { let _ = e.delete_credential(); }
}

#[tauri::command(async)]
fn fs_create(state: State<Connections>, id: String, path: String, is_dir: bool) -> Result<(), String> {
    let p = state.get(&id)?;
    if p.exists(&path) { return Err("An item with that name already exists".into()); }
    if is_dir { p.mkdir(&path) } else { p.write(&path, b"") }
}

#[tauri::command(async)]
fn fs_rename(state: State<Connections>, id: String, from: String, to: String) -> Result<(), String> {
    state.get(&id)?.rename(&from, &to)
}

#[tauri::command(async)]
fn fs_delete(state: State<Connections>, id: String, path: String, is_dir: bool) -> Result<String, String> {
    state.get(&id)?.delete(&path, is_dir)
}

/// Raw bytes (no JSON/base64 overhead).
#[tauri::command(async)]
fn read_chunk(state: State<Connections>, id: String, path: String, offset: u64, len: usize) -> Result<Response, String> {
    Ok(Response::new(state.get(&id)?.read_range(&path, offset, len)?))
}

#[tauri::command(async)]
fn read_text(state: State<Connections>, id: String, path: String, encoding: String) -> Result<String, String> {
    let p = state.get(&id)?;
    let size = p.size(&path)? as usize;
    let bytes = p.read_range(&path, 0, size)?;
    let enc = encoding_rs::Encoding::for_label(encoding.as_bytes()).ok_or("unknown encoding")?;
    let (text, had_errors) = enc.decode_with_bom_removal(&bytes);
    if had_errors {
        return Err(format!("This file can't be decoded as {}. Pick another encoding in Format ▸ Text Encoding.", enc.name()));
    }
    Ok(text.into_owned())
}

#[tauri::command(async)]
fn write_text(state: State<Connections>, id: String, path: String, content: String, encoding: String) -> Result<(), String> {
    let bytes: Vec<u8> = match encoding.to_ascii_lowercase().as_str() {
        "utf-16le" => [vec![0xFF, 0xFE], content.encode_utf16().flat_map(|u| u.to_le_bytes()).collect()].concat(),
        "utf-16be" => [vec![0xFE, 0xFF], content.encode_utf16().flat_map(|u| u.to_be_bytes()).collect()].concat(),
        other => {
            let enc = encoding_rs::Encoding::for_label(other.as_bytes()).ok_or("unknown encoding")?;
            let (out, _, unmappable) = enc.encode(&content);
            if unmappable {
                return Err(format!("Some characters can't be represented in {}.", enc.name()));
            }
            out.into_owned()
        }
    };
    state.get(&id)?.write(&path, &bytes)
}

/// Hex editing: overwrites the changed bytes, given as (offset, bytes) runs.
#[tauri::command(async)]
fn write_patches(state: State<Connections>, id: String, path: String, patches: Vec<(u64, Vec<u8>)>) -> Result<(), String> {
    state.get(&id)?.write_at(&path, &patches)
}

// ---------- native menu ----------

struct MenuChecks(Mutex<HashMap<String, CheckMenuItem<Wry>>>);

fn check(app: &AppHandle, map: &mut HashMap<String, CheckMenuItem<Wry>>, id: &str, text: &str) -> Result<CheckMenuItem<Wry>, String> {
    let item = CheckMenuItem::with_id(app, id, text, true, false, None::<&str>).map_err(|e| e.to_string())?;
    map.insert(id.to_string(), item.clone());
    Ok(item)
}

fn plain(app: &AppHandle, id: &str, text: &str, accel: Option<&str>) -> Result<MenuItem<Wry>, String> {
    MenuItem::with_id(app, id, text, true, accel).map_err(|e| e.to_string())
}

fn refs(v: &[CheckMenuItem<Wry>]) -> Vec<&dyn IsMenuItem<Wry>> {
    v.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect()
}

fn sub(app: &AppHandle, title: &str, items: &[&dyn IsMenuItem<Wry>]) -> Result<Submenu<Wry>, String> {
    Submenu::with_items(app, title, true, items).map_err(|e| e.to_string())
}

/// Builds the Format and Find menus. The language list comes from the frontend (CodeMirror's catalogue).
#[tauri::command]
fn build_menu(app: AppHandle, state: State<MenuChecks>, languages: Vec<String>) -> Result<(), String> {
    let mut map = HashMap::new();
    let m = &mut map;

    let eol: Vec<_> = [("eol:lf", "Unix (LF)"), ("eol:crlf", "Windows (CRLF)"), ("eol:cr", "Classic Mac (CR)")]
        .iter().map(|(i, t)| check(&app, m, i, t)).collect::<Result<_, _>>()?;
    let encs: Vec<_> = [
        ("enc:utf-8", "Unicode (UTF-8)"), ("enc:utf-16le", "Unicode (UTF-16 LE)"), ("enc:utf-16be", "Unicode (UTF-16 BE)"),
        ("enc:windows-1252", "Western (Windows Latin 1)"), ("enc:iso-8859-1", "Western (ISO Latin 1)"),
        ("enc:windows-1254", "Turkish (Windows)"), ("enc:iso-8859-9", "Turkish (ISO Latin 5)"),
        ("enc:windows-1250", "Central European (Windows)"), ("enc:windows-1251", "Cyrillic (Windows)"),
        ("enc:shift_jis", "Japanese (Shift JIS)"), ("enc:gbk", "Chinese (GBK)"), ("enc:euc-kr", "Korean (EUC-KR)"),
    ].iter().map(|(i, t)| check(&app, m, i, t)).collect::<Result<_, _>>()?;
    let mut syn = vec![check(&app, m, "syntax:None", "None")?];
    for l in &languages {
        syn.push(check(&app, m, &format!("syntax:{l}"), l)?);
    }
    let themes: Vec<_> = [("theme:system", "System"), ("theme:light", "Light"), ("theme:dark", "Dark")]
        .iter().map(|(i, t)| check(&app, m, i, t)).collect::<Result<_, _>>()?;
    let tabs: Vec<_> = [2, 3, 4, 8].iter().map(|n| check(&app, m, &format!("tab:{n}"), &n.to_string())).collect::<Result<_, _>>()?;
    let dirs: Vec<_> = [("dir:ltr", "Left to Right"), ("dir:rtl", "Right to Left")]
        .iter().map(|(i, t)| check(&app, m, i, t)).collect::<Result<_, _>>()?;
    let inv = check(&app, m, "invisibles", "Show Invisibles")?;
    let guides = check(&app, m, "guides", "Show Indent Guides")?;
    let page = check(&app, m, "pageguide", "Show Page Guide")?;
    let wrap = check(&app, m, "wrap", "Wrap Lines")?;
    let ro = check(&app, m, "readonly", "Prevent Editing")?;

    let eol_m = sub(&app, "Line Endings", &refs(&eol))?;
    let enc_m = sub(&app, "Text Encoding", &refs(&encs))?;
    let syn_m = sub(&app, "Syntax", &refs(&syn))?;
    let reset = plain(&app, "syntax-reset", "Reset Syntax Analysis", Some("Alt+CmdOrCtrl+R"))?;
    let beautify = plain(&app, "beautify", "Beautify", Some("Shift+Alt+F"))?;
    let choose_font = plain(&app, "font:choose", "Choose Font…", None)?;
    let bigger = plain(&app, "font:bigger", "Bigger", Some("CmdOrCtrl+="))?;
    let smaller = plain(&app, "font:smaller", "Smaller", Some("CmdOrCtrl+-"))?;
    let reset_font = plain(&app, "font:reset", "Default Size", Some("CmdOrCtrl+0"))?;
    let font_m = sub(&app, "Font", &[&choose_font, &bigger, &smaller, &reset_font])?;
    let theme_m = sub(&app, "Theme", &refs(&themes))?;
    let tab_m = sub(&app, "Tab Width", &refs(&tabs))?;
    let dir_m = sub(&app, "Writing Direction", &refs(&dirs))?;
    let sep = || PredefinedMenuItem::separator(&app).map_err(|e| e.to_string());
    let (s1, s2, s3, s4, s5) = (sep()?, sep()?, sep()?, sep()?, sep()?);
    let format = sub(&app, "Format", &[
        &beautify, &s5, &eol_m, &enc_m, &syn_m, &reset, &s1, &font_m, &theme_m, &s2, &tab_m, &inv, &guides, &page, &s3, &dir_m, &wrap, &s4, &ro,
    ])?;

    let find = plain(&app, "find:open", "Find…", Some("CmdOrCtrl+F"))?;
    let next = plain(&app, "find:next", "Find Next", Some("CmdOrCtrl+G"))?;
    let prev = plain(&app, "find:prev", "Find Previous", Some("CmdOrCtrl+Shift+G"))?;
    let repl = plain(&app, "find:replace", "Replace…", Some("Alt+CmdOrCtrl+F"))?;
    let goto = plain(&app, "find:goto", "Go to Line…", Some("CmdOrCtrl+L"))?;
    let find_m = sub(&app, "Find", &[&find, &next, &prev, &repl, &goto])?;

    let menu = Menu::default(&app).map_err(|e| e.to_string())?;
    replace_about(&app, &menu, m)?;
    // The stock "Close Window" (⌘W) would close the whole app; ⌘W should close the current tab.
    for k in menu.items().map_err(|e| e.to_string())? {
        if let MenuItemKind::Submenu(s) = k {
            let t = s.text().unwrap_or_default();
            if t == "File" || t == "Window" {
                for it in s.items().map_err(|e| e.to_string())? {
                    let txt = match &it {
                        MenuItemKind::Predefined(p) => p.text().unwrap_or_default(),
                        MenuItemKind::MenuItem(m) => m.text().unwrap_or_default(),
                        _ => String::new(),
                    };
                    if txt.contains("Close") { let _ = s.remove(&it); }
                }
                if t == "File" {
                    let sep = || PredefinedMenuItem::separator(&app).map_err(|e| e.to_string());
                    let mut items: Vec<Box<dyn IsMenuItem<Wry>>> = vec![
                        Box::new(plain(&app, "file:newblank", "New Blank Page", Some("CmdOrCtrl+T"))?),
                        Box::new(plain(&app, "file:newfile", "New File…", Some("CmdOrCtrl+N"))?),
                        Box::new(plain(&app, "file:newfolder", "New Folder…", Some("Shift+CmdOrCtrl+N"))?),
                        Box::new(sep()?),
                        Box::new(plain(&app, "file:save", "Save", Some("CmdOrCtrl+S"))?),
                        Box::new(plain(&app, "file:saveas", "Save As…", Some("Shift+CmdOrCtrl+S"))?),
                        Box::new(sep()?),
                        Box::new(plain(&app, "file:goto", "Go to Folder…", Some("Shift+CmdOrCtrl+L"))?),
                        Box::new(plain(&app, "file:refresh", "Refresh", Some("CmdOrCtrl+R"))?),
                        Box::new(plain(&app, "file:sidebar", "Show/Hide Folders Pane", Some("CmdOrCtrl+B"))?),
                        Box::new(check(&app, m, "sidebar-pin", "Pin Folders Pane")?),
                        Box::new(sep()?),
                        Box::new(sub(&app, "When a File Changes on Disk", &[
                            &check(&app, m, "extchange:ask", "Ask to Reload")?,
                            &check(&app, m, "extchange:auto", "Reload Automatically (if no unsaved changes)")?,
                            &check(&app, m, "extchange:off", "Don't Check")?,
                        ])?),
                        Box::new(sep()?),
                        Box::new(plain(&app, "tab:close", "Close Tab", Some("CmdOrCtrl+W"))?),
                        Box::new(plain(&app, "tab:closeall", "Close All", Some("Shift+CmdOrCtrl+W"))?),
                        Box::new(plain(&app, "tab:closeothers", "Close All But This", None)?),
                        Box::new(plain(&app, "tab:next", "Next Tab", Some("Shift+CmdOrCtrl+]"))?),
                        Box::new(plain(&app, "tab:prev", "Previous Tab", Some("Shift+CmdOrCtrl+["))?),
                    ];
                    if cfg!(windows) {
                        items.push(Box::new(sep()?));
                        items.push(Box::new(check(&app, m, "explorer-menu", "Add “Open with FolderPad” to Explorer")?));
                        items.push(Box::new(plain(&app, "default-app", "Make Default for Text Files…", None)?));
                        items.push(Box::new(sep()?));
                        let elevated = admin::is_elevated();
                        let text = if elevated { "Running in Administrator Mode" } else { "Run in Administrator Mode…" };
                        items.push(Box::new(MenuItem::with_id(&app, "admin", text, !elevated, None::<&str>).map_err(|e| e.to_string())?));
                    }
                    items.push(Box::new(sep()?));
                    for (i, it) in items.iter().enumerate() { let _ = s.insert(it.as_ref(), i); }
                }
            }
        }
    }
    // Insert before "Window" if the platform has one, else append.
    let pos = menu.items().map_err(|e| e.to_string())?.iter().position(|i| matches!(i, MenuItemKind::Submenu(s) if s.text().map(|t| t == "Window").unwrap_or(false)));
    match pos {
        Some(p) => { menu.insert(&find_m, p).map_err(|e| e.to_string())?; menu.insert(&format, p + 1).map_err(|e| e.to_string())?; }
        None => { menu.append(&find_m).map_err(|e| e.to_string())?; menu.append(&format).map_err(|e| e.to_string())?; }
    }
    app.set_menu(menu).map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = map;
    Ok(())
}

/// Version shown in About: `<major>.<minor>.<commit count>` and the short commit hash, stamped by build.rs.
pub const VERSION: &str = env!("FOLDERPAD_VERSION");
pub const COMMIT: &str = env!("FOLDERPAD_COMMIT");
const AUTHOR: &str = "burock";

/// Swaps the stock About item (FolderPad menu on macOS, Help on Windows/Linux) for one with the
/// per-commit version and the author, followed by the update items.
fn replace_about(app: &AppHandle, menu: &Menu<Wry>, m: &mut HashMap<String, CheckMenuItem<Wry>>) -> Result<(), String> {
    let meta = || AboutMetadata {
        name: Some("FolderPad".into()),
        version: Some(VERSION.into()),
        short_version: Some(COMMIT.into()),
        authors: Some(vec![AUTHOR.into()]),
        copyright: Some(format!("© 2026 {AUTHOR}")),
        credits: Some(format!("Made by {AUTHOR}")),
        icon: app.default_window_icon().cloned(),
        ..Default::default()
    };
    for k in menu.items().map_err(|e| e.to_string())? {
        let MenuItemKind::Submenu(s) = k else { continue };
        for (i, it) in s.items().map_err(|e| e.to_string())?.into_iter().enumerate() {
            let MenuItemKind::Predefined(p) = &it else { continue };
            // Windows labels carry the "&" mnemonic marker ("&About"), so strip it before matching.
            if !p.text().unwrap_or_default().replace('&', "").starts_with("About") { continue; }
            s.remove(&it).map_err(|e| e.to_string())?;
            let about = PredefinedMenuItem::about(app, Some("About FolderPad"), Some(meta())).map_err(|e| e.to_string())?;
            s.insert(&about, i).map_err(|e| e.to_string())?;
            let check_now = plain(app, "update:check", "Check for Updates…", None)?;
            s.insert(&check_now, i + 1).map_err(|e| e.to_string())?;
            s.insert(&check(app, m, "update:auto", "Check for Updates Automatically")?, i + 2).map_err(|e| e.to_string())?;
            return Ok(());
        }
    }
    Ok(())
}

// ---------- updates ----------
// Release builds made by the Build workflow with the updater key carry `plugins.updater` in their
// config (pubkey + the GitHub latest.json URL) and register the updater plugin. Other builds
// (local, or CI without the key) don't, and say so when asked to check.

struct Updates {
    enabled: bool,
    pending: Mutex<Option<tauri_plugin_updater::Update>>,
}

#[derive(Serialize)]
struct UpdateInfo {
    version: String,
    current: String,
    notes: Option<String>,
}

/// Asks GitHub for the latest release. `None` when this is the newest version.
#[tauri::command]
async fn update_check(app: AppHandle, state: State<'_, Updates>) -> Result<Option<UpdateInfo>, String> {
    use tauri_plugin_updater::UpdaterExt;
    if !state.enabled { return Err("NOT_CONFIGURED".into()); }
    let update = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    let info = update.as_ref().map(|u| UpdateInfo { version: u.version.clone(), current: u.current_version.clone(), notes: u.body.clone() });
    *state.pending.lock().unwrap() = update;
    Ok(info)
}

/// Downloads and installs the update found by the last check, reporting progress as
/// `update-progress` events of `[received, total]`. On Windows the installer takes over and the
/// app exits; elsewhere the frontend calls `restart_app` afterwards.
#[tauri::command]
async fn update_install(app: AppHandle, state: State<'_, Updates>) -> Result<(), String> {
    let update = state.pending.lock().unwrap().take().ok_or("No update to install. Check for updates again.")?;
    let mut got: u64 = 0;
    update.download_and_install(
        |chunk, total| { got += chunk as u64; let _ = app.emit("update-progress", (got, total)); },
        || {},
    ).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn restart_app(app: AppHandle) {
    app.restart();
}

/// Fixed-width fonts to offer in Format ▸ Font.
#[tauri::command(async)]
fn mono_fonts() -> Vec<String> {
    fonts::monospaced()
}

/// The frontend owns the state; it tells us which check items are on.
#[tauri::command]
fn set_menu_checks(state: State<MenuChecks>, on: Vec<String>) {
    for (id, item) in state.0.lock().unwrap().iter() {
        let _ = item.set_checked(on.contains(id));
    }
}

// ---------- file index (⌘K) and content search (⇧⌘F) ----------

fn skip_dir(path: &str, name: &str) -> bool {
    matches!(name, ".git" | "node_modules" | "target" | ".Trash" | "Library" | ".cache" | "$RECYCLE.BIN" | "System Volume Information")
        || matches!(path, "/proc" | "/sys" | "/dev" | "/System" | "/private" | "/Volumes")
}

/// Breadth-first walk of `root`, calling `visit` for every file. Stops when `visit` returns false.
/// Only `root` itself is listed through an old-name link: below it they point back up and would loop.
fn walk(p: &dyn Provider, root: &str, mut visit: impl FnMut(&Entry) -> bool) {
    let mut q = VecDeque::from([root.to_string()]);
    while let Some(dir) = q.pop_front() {
        let Ok(entries) = (if dir == root { list_through(p, &dir) } else { p.list(&dir) }) else { continue };
        for e in entries {
            if e.is_dir {
                if !skip_dir(&e.path, &e.name) { q.push_back(e.path.clone()); }
            } else if !visit(&e) {
                return;
            }
        }
    }
}

#[derive(Serialize)]
struct FileRef { name: String, path: String }

#[tauri::command(async)]
fn list_files(state: State<Connections>, id: String, root: String, limit: usize) -> Result<Vec<FileRef>, String> {
    let p = state.get(&id)?;
    let start = std::time::Instant::now();
    let mut out = Vec::new();
    walk(&*p, &root, |e| {
        out.push(FileRef { name: e.name.clone(), path: e.path.clone() });
        out.len() < limit && start.elapsed().as_secs() < 8
    });
    Ok(out)
}

struct SearchState(AtomicU32); // id of the search that is allowed to keep running

#[derive(Serialize, Clone)]
struct Hit { sid: u32, path: String, name: String, line: usize, text: String, start: usize, end: usize }

#[derive(Serialize, Clone)]
struct SearchDone { sid: u32, files: usize, hits: usize, truncated: bool }

#[tauri::command]
fn search_files(app: AppHandle, state: State<Connections>, cur: State<SearchState>, id: String, root: String,
                query: String, case_sensitive: bool, regex: bool, sid: u32) -> Result<(), String> {
    let p = state.get(&id)?;
    let pat = if regex { query.clone() } else { regex::escape(&query) };
    let re = regex::RegexBuilder::new(&pat).case_insensitive(!case_sensitive).build().map_err(|e| e.to_string())?;
    cur.0.store(sid, Ordering::SeqCst);
    std::thread::spawn(move || {
        const MAX_HITS: usize = 1000;
        const MAX_BYTES: u64 = 1 << 20;
        let (mut files, mut hits, mut truncated) = (0usize, 0usize, false);
        let t0 = std::time::Instant::now();
        walk(&*p, &root, |e| {
            let alive = app.state::<SearchState>().0.load(Ordering::SeqCst) == sid;
            if !alive { return false; }
            if e.size > MAX_BYTES || e.size == 0 { return true; }
            let Ok(bytes) = p.read_range(&e.path, 0, e.size as usize) else { return true };
            if looks_binary(&bytes[..bytes.len().min(8192)]) { return true; }
            let text = String::from_utf8_lossy(&bytes);
            let mut found = false;
            for (i, line) in text.lines().enumerate() {
                let Some(m) = re.find(line) else { continue };
                if m.as_str().is_empty() { continue; }
                let lead = line.len() - line.trim_start().len();
                let (from, to) = (m.start().saturating_sub(lead), m.end().saturating_sub(lead));
                let snippet: String = line.trim_start().chars().take(240).collect();
                let cs = |b: usize| snippet.char_indices().take_while(|(o, _)| *o < b).count();
                let (s, e2) = (cs(from), cs(to).min(snippet.chars().count()));
                let _ = app.emit("search-hit", Hit { sid, path: e.path.clone(), name: e.name.clone(), line: i + 1, text: snippet, start: s, end: e2 });
                found = true; hits += 1;
                if hits >= MAX_HITS { truncated = true; return false; }
            }
            if found { files += 1; }
            t0.elapsed().as_secs() < 120
        });
        if app.state::<SearchState>().0.load(Ordering::SeqCst) == sid {
            let _ = app.emit("search-done", SearchDone { sid, files, hits, truncated });
        }
    });
    Ok(())
}

#[tauri::command]
fn cancel_search(cur: State<SearchState>) {
    cur.0.store(0, Ordering::SeqCst);
}

// ---------- files and folders handed to us by the OS ("Open with FolderPad", command line) ----------

/// Paths that arrived before the window asked for them. Once it has, new ones are sent as `open-paths` events.
struct PendingOpen(Mutex<Option<Vec<String>>>);

/// Absolute paths of the existing files/folders among `args` (relative ones are resolved against `cwd`).
fn paths_from_args(args: impl IntoIterator<Item = String>, cwd: &std::path::Path) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| cwd.join(a))
        .filter(|p| p.exists())
        .filter_map(|p| std::path::absolute(&p).ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

fn deliver_paths(app: &AppHandle, paths: Vec<String>) {
    if paths.is_empty() { return; }
    let state = app.state::<PendingOpen>();
    let mut pending = state.0.lock().unwrap();
    match pending.as_mut() {
        Some(list) => list.extend(paths),
        None => { let _ = app.emit("open-paths", paths); }
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Open a link from the Markdown preview in the system browser or mail app. Only web and mail links.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    let allowed = ["https://", "http://", "mailto:"].iter().any(|p| lower.starts_with(p));
    if !allowed || url.chars().any(|c| c.is_control() || c == ' ') {
        return Err("Only web (http/https) and mail links can be opened.".into());
    }
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn take_open_paths(state: State<PendingOpen>) -> Vec<String> {
    state.0.lock().unwrap().take().unwrap_or_default()
}

/// Windows: add or remove the Explorer right-click entry. Elsewhere this does nothing.
#[tauri::command(async)]
fn shell_integration(on: bool) -> Result<(), String> {
    if on { shell::register() } else { shell::unregister() }
}

/// Lists FolderPad among the apps Windows can use for text files. Elsewhere this does nothing.
#[tauri::command(async)]
fn default_app_register() -> Result<(), String> {
    default_app::register()
}

#[tauri::command(async)]
fn default_app_status() -> default_app::Status {
    default_app::status()
}

/// Opens Windows Settings where the default app is picked. Not async: ShellExecute wants the main thread's COM setup.
#[tauri::command]
fn default_app_settings() -> Result<(), String> {
    default_app::open_settings()
}

/// The app the system opens this local file with, for the "Open in …" label.
#[tauri::command(async)]
fn default_app_for(path: String) -> open_with::DefaultApp {
    open_with::default_app(std::path::Path::new(&path))
}

/// Opens a local file in its default app. Not async, like `default_app_settings`.
#[tauri::command]
fn open_in_default_app(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.is_absolute() || !p.exists() { return Err("The file no longer exists.".into()); }
    open_with::open(p)
#[tauri::command]
fn admin_status() -> admin::Status {
    admin::status()
}

/// Windows: restarts FolderPad as administrator with `paths` open. False when the user turned Windows'
/// permission prompt down; nothing changes then. Not async: ShellExecute wants the main thread's COM setup.
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
fn restart_as_admin(app: AppHandle, window: tauri::WebviewWindow, paths: Vec<String>) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?;
        let started = admin::relaunch(hwnd.0, &paths)?;
        if started { app.exit(0); }
        Ok(started)
    }
    #[cfg(not(windows))]
    Err("Administrator mode is only available on Windows.".into())
}

/// True for a mapped network drive or a \\server\share path (Windows); they have no Recycle Bin.
#[tauri::command(async)]
fn local_is_network(path: String) -> bool {
    netdrives::is_network(&path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut map: HashMap<String, Arc<dyn Provider>> = HashMap::new();
    map.insert("local".into(), Arc::new(Local));
    let cwd = std::env::current_dir().unwrap_or_default();
    let initial = paths_from_args(std::env::args().skip(1), &cwd);
    let context = tauri::generate_context!();
    let elevated = admin::is_elevated();
    if elevated { admin::wait_for_previous(); }
    else if admin::hand_over(&context.config().identifier) { return; }
    let updates = context.config().plugins.0.get("updater").is_some_and(|v| !v.is_null());
    let mut builder = tauri::Builder::default();
    if updates { builder = builder.plugin(tauri_plugin_updater::Builder::new().build()); }
    builder
        // A second launch (e.g. "Open with FolderPad" while we are running) hands its paths to this window.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            deliver_paths(app, paths_from_args(argv.into_iter().skip(1), std::path::Path::new(&cwd)));
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            if elevated {
                admin::accept_files(&app.config().identifier);
                if let Some(w) = app.get_webview_window("main") { w.set_title("FolderPad (Administrator)")?; }
            }
            Ok(())
        })
        .manage(PendingOpen(Mutex::new(Some(initial))))
        .manage(SearchState(AtomicU32::new(0)))
        .manage(MenuChecks(Mutex::new(HashMap::new())))
        .manage(Updates { enabled: updates, pending: Default::default() })
        .on_menu_event(|app, ev| {
            let _ = app.emit("menu", ev.id().0.clone());
        })
        .manage(Connections { map: Mutex::new(map), next: Mutex::new(0) })
        .invoke_handler(tauri::generate_handler![
            open_url, mono_fonts,
            connect_sftp, disconnect, open_archive, archive_tree, home_dir, list_dir, file_info, read_chunk, read_text, write_text, write_patches, build_menu, set_menu_checks, file_stat, file_hash, secret_set, secret_get, secret_delete, list_files, search_files, cancel_search, fs_create, fs_rename, fs_delete,
            take_open_paths, shell_integration, default_app_register, default_app_status, default_app_settings, local_is_network, update_check, update_install, restart_app
            connect_sftp, disconnect, home_dir, list_dir, file_info, read_chunk, read_text, write_text, write_patches, build_menu, set_menu_checks, file_stat, file_hash, secret_set, secret_get, secret_delete, list_files, search_files, cancel_search, fs_create, fs_rename, fs_delete,
            take_open_paths, shell_integration, default_app_register, default_app_status, default_app_settings, default_app_for, open_in_default_app, local_is_network, update_check, update_install, restart_app
            take_open_paths, shell_integration, default_app_register, default_app_status, default_app_settings, admin_status, restart_as_admin, local_is_network, update_check, update_install, restart_app
        ])
        .build(context)
        .expect("error while running tauri application")
        .run(|_app, _event| {
            // macOS delivers Finder "Open With" and Dock drops as an event, not as arguments.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &_event {
                let paths = urls.iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect();
                deliver_paths(_app, paths);
            }
        });
}
