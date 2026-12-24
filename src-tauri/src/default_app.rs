//! Default app for text files on Windows.
//!
//! Windows doesn't let an app make itself the default: the user's choice is signed and guarded by a
//! system driver, and only the Settings app may change it. What an app can do is register itself as a
//! candidate, see whether it is the default, and open its own page in Settings ▸ Default apps.
//! https://learn.microsoft.com/windows/apps/develop/windows-integration/default-apps-platform
//!
//! Everything is written under HKEY_CURRENT_USER, like the Explorer entries in shell.rs, so no admin
//! rights are needed. windows/hooks.nsh removes it on uninstall: keep the two lists in step.

use serde::Serialize;

#[derive(Serialize)]
pub struct Status {
    /// False where FolderPad can't offer this (macOS, Linux).
    pub supported: bool,
    /// .txt files open with this copy of FolderPad.
    pub is_default: bool,
    /// Settings can open on FolderPad's own page (Windows 11), not just the general one.
    pub own_page: bool,
}

#[cfg(windows)]
mod imp {
    use super::Status;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::Shell::{
        ASSOCF_NONE, ASSOCSTR_EXECUTABLE, AssocQueryStringW, SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify, ShellExecuteW,
    };
    use winreg::{RegKey, enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}};

    const PROG_ID: &str = "FolderPad.Text";
    const CAPABILITIES: &str = r"Software\FolderPad\Capabilities";
    /// The types listed on FolderPad's page in Settings.
    const EXTS: [&str; 12] = [".txt", ".log", ".md", ".csv", ".tsv", ".json", ".xml", ".yaml", ".yml", ".ini", ".conf", ".sql"];

    fn exe() -> Result<String, String> {
        Ok(std::env::current_exe().map_err(|e| e.to_string())?.to_string_lossy().into_owned())
    }

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain([0]).collect() }

    /// Lists FolderPad among the apps that can be the default for text files.
    pub fn register() -> Result<(), String> {
        write_keys(&exe()?).map_err(|e| e.to_string())?;
        // Makes Explorer and Settings read the entries again.
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, null(), null()) };
        Ok(())
    }

    fn write_keys(exe: &str) -> std::io::Result<()> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let set = |key: &str, name: &str, value: &str| hkcu.create_subkey(key)?.0.set_value(name, &value);

        let prog = format!(r"Software\Classes\{PROG_ID}");
        set(&prog, "", "Text Document")?;
        set(&format!(r"{prog}\DefaultIcon"), "", &format!("\"{exe}\",0"))?;
        set(&format!(r"{prog}\shell\open\command"), "", &format!("\"{exe}\" \"%1\""))?;

        set(CAPABILITIES, "ApplicationName", "FolderPad")?;
        set(CAPABILITIES, "ApplicationDescription", "File browser and text editor")?;
        set(CAPABILITIES, "ApplicationIcon", &format!("\"{exe}\",0"))?;
        for ext in EXTS {
            set(&format!(r"{CAPABILITIES}\FileAssociations"), ext, PROG_ID)?;
            set(&format!(r"Software\Classes\{ext}\OpenWithProgids"), PROG_ID, "")?;
        }
        set(r"Software\RegisteredApplications", "FolderPad", CAPABILITIES)
    }

    /// The program that opens `ext` files now, if it is a classic (non-Store) one.
    fn handler(ext: &str) -> Option<String> {
        let ext = wide(ext);
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let hr = unsafe { AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_EXECUTABLE, ext.as_ptr(), null(), buf.as_mut_ptr(), &mut len) };
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        (hr == 0).then(|| String::from_utf16_lossy(&buf[..end]))
    }

    fn windows_11() -> bool {
        RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
            .and_then(|k| k.get_value::<String, _>("CurrentBuildNumber"))
            .is_ok_and(|b| b.parse::<u32>().is_ok_and(|n| n >= 22000))
    }

    pub fn status() -> Status {
        let is_default = match (handler(".txt"), exe()) {
            (Some(h), Ok(e)) => h.to_lowercase() == e.to_lowercase(),
            _ => false,
        };
        Status { supported: true, is_default, own_page: windows_11() }
    }

    pub fn open_settings() -> Result<(), String> {
        let uri = if windows_11() { "ms-settings:defaultapps?registeredAppUser=FolderPad" } else { "ms-settings:defaultapps" };
        let (verb, uri) = (wide("open"), wide(uri));
        const SW_SHOWNORMAL: i32 = 1;
        let r = unsafe { ShellExecuteW(null_mut(), verb.as_ptr(), uri.as_ptr(), null(), null(), SW_SHOWNORMAL) };
        // Values up to 32 are error codes.
        if r as isize > 32 { Ok(()) } else { Err(format!("Windows Settings didn't open (error {}).", r as isize)) }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Status;
    pub fn register() -> Result<(), String> { Ok(()) }
    pub fn status() -> Status { Status { supported: false, is_default: false, own_page: false } }
    pub fn open_settings() -> Result<(), String> { Ok(()) }
}

pub use imp::{open_settings, register, status};
