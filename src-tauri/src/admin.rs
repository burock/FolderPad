//! Administrator mode on Windows: restarting FolderPad elevated, after Windows' own permission prompt.
//!
//! A running program can't gain administrator rights, so a new copy is started with the "runas" verb
//! and this one exits. Both use the same WebView2 profile (settings, favorites, connections), which
//! can't be open normally and elevated at once. So the new copy first waits for this one and its
//! WebView2 processes to end, and a normal launch while the elevated copy runs hands it its files
//! instead of opening a second window. Elsewhere every function here is a no-op.

use serde::Serialize;

#[derive(Serialize)]
pub struct Status {
    /// False where there is no administrator mode (macOS, Linux).
    pub supported: bool,
    pub elevated: bool,
}

/// Tells the elevated copy which process to wait for. Starts with "-", so it isn't taken for a path.
#[cfg_attr(not(windows), allow(dead_code))]
const AFTER: &str = "--after=";

/// Quotes one argument the way Windows programs split their command line.
#[cfg_attr(not(windows), allow(dead_code))]
fn quote(arg: &str) -> String {
    let mut out = String::from("\"");
    let mut slashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            slashes += 1;
        } else {
            // Backslashes only need doubling in front of a quote.
            if c == '"' { out.extend(std::iter::repeat_n('\\', slashes + 1)); }
            slashes = 0;
        }
        out.push(c);
    }
    out.extend(std::iter::repeat_n('\\', slashes));
    out.push('"');
    out
}

#[cfg(windows)]
mod imp {
    use super::{AFTER, Status, quote};
    use std::mem::size_of;
    use std::ptr::{null, null_mut};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_CANCELLED, GetLastError, HANDLE, HWND, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation};
    use windows_sys::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, MUTEX_ALL_ACCESS, OpenMutexW, OpenProcess, OpenProcessToken, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    use windows_sys::Win32::UI::Shell::{SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, ChangeWindowMessageFilterEx, FindWindowW, GetWindowThreadProcessId, MSGFLT_ALLOW,
        SMTO_NORMAL, SW_SHOWNORMAL, SendMessageTimeoutW, WM_COPYDATA,
    };

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain([0]).collect() }

    pub fn is_elevated() -> bool {
        let mut info = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let mut len = 0;
        unsafe {
            let mut token = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 { return false; }
            let ok = GetTokenInformation(token, TokenElevation, (&raw mut info).cast(), size_of::<TOKEN_ELEVATION>() as u32, &mut len);
            CloseHandle(token);
            ok != 0 && info.TokenIsElevated != 0
        }
    }

    pub fn status() -> Status { Status { supported: true, elevated: is_elevated() } }

    /// Starts an elevated copy that opens `paths`. False when the user turned Windows' prompt down.
    pub fn relaunch(hwnd: HWND, paths: &[String]) -> Result<bool, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut args = format!("{AFTER}{}", std::process::id());
        for p in paths {
            args.push(' ');
            args.push_str(&quote(p));
        }
        // A Windows command line holds 32,767 characters, the program's own path included.
        if args.encode_utf16().count() > 32_000 {
            return Err("Too many files are open to carry over. Close some tabs and try again.".into());
        }
        let (verb, file, params) = (wide("runas"), wide(&exe.to_string_lossy()), wide(&args));
        let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOASYNC; // we exit right after
        info.hwnd = hwnd;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.nShow = SW_SHOWNORMAL;
        if unsafe { ShellExecuteExW(&mut info) } != 0 { return Ok(true); }
        match unsafe { GetLastError() } {
            ERROR_CANCELLED => Ok(false),
            e => Err(std::io::Error::from_raw_os_error(e as i32).to_string()),
        }
    }

    /// The WebView2 processes started by process `parent`.
    fn webviews_of(parent: u32) -> Vec<u32> {
        let mut out = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE { return out; }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snap, &mut e);
            while more != 0 {
                let end = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                let name = String::from_utf16_lossy(&e.szExeFile[..end]);
                if e.th32ParentProcessID == parent && name.eq_ignore_ascii_case("msedgewebview2.exe") { out.push(e.th32ProcessID); }
                more = Process32NextW(snap, &mut e);
            }
            CloseHandle(snap);
        }
        out
    }

    /// In the elevated copy: waits (at most 15 s) for the copy that started it to be gone.
    pub fn wait_for_previous() {
        let Some(pid) = std::env::args().find_map(|a| a.strip_prefix(AFTER)?.parse::<u32>().ok()) else { return };
        let end = Instant::now() + Duration::from_secs(15);
        let open = |pid| unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        let wait = |h: HANDLE| unsafe {
            if h.is_null() { return; }
            WaitForSingleObject(h, end.saturating_duration_since(Instant::now()).as_millis() as u32);
            CloseHandle(h);
        };
        wait(open(pid));
        // Children keep their parent's id after it ended, and WebView2 takes a moment longer to close.
        webviews_of(pid).into_iter().for_each(|p| wait(open(p)));
    }

    /// Names used by tauri-plugin-single-instance for its window and mutex.
    fn instance_window(app_id: &str) -> HWND {
        let (class, name) = (wide(&format!("{app_id}-sic")), wide(&format!("{app_id}-siw")));
        unsafe { FindWindowW(class.as_ptr(), name.as_ptr()) }
    }

    /// In the elevated copy: lets normal programs hand it files. Windows blocks messages to elevated windows otherwise.
    pub fn accept_files(app_id: &str) {
        let hwnd = instance_window(app_id);
        if !hwnd.is_null() { unsafe { ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, null_mut()) }; }
    }

    /// Hands our arguments to an elevated copy that is already running. True when it took them.
    ///
    /// The single-instance plugin can't do this: it only recognises a copy whose mutex it may open,
    /// and Windows refuses us the mutex of an elevated one.
    pub fn hand_over(app_id: &str) -> bool {
        let mutex = wide(&format!("{app_id}-sim"));
        let h = unsafe { OpenMutexW(MUTEX_ALL_ACCESS, 0, mutex.as_ptr()) };
        if !h.is_null() {
            unsafe { CloseHandle(h) };
            return false; // a normal copy: the plugin takes care of it
        }
        if unsafe { GetLastError() } != ERROR_ACCESS_DENIED { return false; }
        // The plugin's message: the working directory and the arguments, separated by NULs.
        const PLUGIN_MESSAGE: usize = 1543;
        let mut data = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
        for a in std::env::args_os() {
            data.push('\0');
            data.push_str(&a.to_string_lossy());
        }
        let cds = COPYDATASTRUCT { dwData: PLUGIN_MESSAGE, cbData: data.len() as u32, lpData: data.as_ptr() as *mut _ };
        // It may still be starting: its window comes after its mutex, and accept_files later still.
        for _ in 0..40 {
            let hwnd = instance_window(app_id);
            if !hwnd.is_null() {
                let mut pid = 0;
                let sent = unsafe {
                    GetWindowThreadProcessId(hwnd, &mut pid);
                    AllowSetForegroundWindow(pid);
                    SendMessageTimeoutW(hwnd, WM_COPYDATA, 0, (&raw const cds) as isize, SMTO_NORMAL, 10_000, null_mut())
                };
                if sent != 0 { return true; }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn quoted_arguments_survive_windows_parsing() {
            use windows_sys::Win32::Foundation::LocalFree;
            use windows_sys::Win32::UI::Shell::CommandLineToArgvW;
            let args = [r"C:\", r"C:\My Files\a.txt", r"\\nas\docs\", r#"odd"name\"#, "ğüş.txt", ""];
            let line = wide(&format!("x.exe {}", args.map(quote).join(" ")));
            let mut n = 0;
            let got: Vec<String> = unsafe {
                let v = CommandLineToArgvW(line.as_ptr(), &mut n);
                let out = std::slice::from_raw_parts(v, n as usize).iter().map(|&p| {
                    let len = (0..).take_while(|&i| *p.add(i) != 0).count();
                    String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
                }).collect();
                LocalFree(v.cast());
                out
            };
            assert_eq!(&got[1..], args);
        }

        #[test]
        fn no_elevated_copy_to_hand_over_to() {
            assert!(!hand_over("com.folderpad.test-not-running"));
            assert_eq!(unsafe { FindWindowW(null(), wide("com.folderpad.test-not-running-siw").as_ptr()) }, null_mut());
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Status;
    pub fn is_elevated() -> bool { false }
    pub fn status() -> Status { Status { supported: false, elevated: false } }
    pub fn wait_for_previous() {}
    pub fn accept_files(_app_id: &str) {}
    pub fn hand_over(_app_id: &str) -> bool { false }
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::quote;

    #[test]
    fn quoting() {
        assert_eq!(quote(r"C:\a b\c.txt"), r#""C:\a b\c.txt""#);
        assert_eq!(quote(r"C:\"), r#""C:\\""#);
        assert_eq!(quote(r#"a\"b"#), r#""a\\\"b""#);
    }
}
