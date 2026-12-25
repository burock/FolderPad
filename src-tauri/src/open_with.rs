//! "Open in <app>": hands a local file to the program the system uses for its type.

use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Default)]
pub struct DefaultApp {
    /// The app's name as the system shows it ("Excel"), when it can be told.
    pub name: Option<String>,
    /// The default app is FolderPad itself.
    pub is_self: bool,
    /// Opening the file runs it (programs, scripts, installers) or can change the system.
    pub runs: bool,
}

#[cfg(windows)]
mod imp {
    use super::{DefaultApp, Path};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::Shell::{
        ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR, ASSOCSTR_EXECUTABLE, ASSOCSTR_FRIENDLYAPPNAME, AssocIsDangerous, AssocQueryStringW, ShellExecuteW,
    };

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain([0]).collect() }

    /// IGNOREUNKNOWN: a type without an app gives nothing, not Windows' own "Pick an app" entry.
    fn query(what: ASSOCSTR, ext: &[u16]) -> Option<String> {
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let hr = unsafe { AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN, what, ext.as_ptr(), null(), buf.as_mut_ptr(), &mut len) };
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        (hr == 0 && end > 0).then(|| String::from_utf16_lossy(&buf[..end]))
    }

    pub fn default_app(path: &Path) -> DefaultApp {
        let Some(ext) = path.extension() else { return DefaultApp::default() };
        let ext = wide(&format!(".{}", ext.to_string_lossy()));
        let is_self = match (query(ASSOCSTR_EXECUTABLE, &ext), std::env::current_exe()) {
            (Some(h), Ok(e)) => h.to_lowercase() == e.to_string_lossy().to_lowercase(),
            _ => false,
        };
        let runs = unsafe { AssocIsDangerous(ext.as_ptr()) } != 0;
        // Programs have no app of their own: Windows answers with the "%1" they are started by.
        // Some Store apps answer with a resource reference ("@{…}") in place of a name.
        let name = query(ASSOCSTR_FRIENDLYAPPNAME, &ext).filter(|n| !n.starts_with(['%', '@']));
        DefaultApp { name, is_self, runs }
    }

    pub fn open(path: &Path) -> Result<(), String> {
        let file = wide(&path.to_string_lossy());
        let dir = path.parent().map(|d| wide(&d.to_string_lossy()));
        let run = |verb: *const u16| {
            const SW_SHOWNORMAL: i32 = 1;
            unsafe { ShellExecuteW(null_mut(), verb, file.as_ptr(), null(), dir.as_ref().map_or(null(), |d| d.as_ptr()), SW_SHOWNORMAL) as isize }
        };
        const NO_APP: isize = 31;
        let mut r = run(null());
        // No app for this type yet: let the user pick one.
        if r == NO_APP { r = run(wide("openas").as_ptr()); }
        // Values up to 32 are error codes.
        match r {
            33.. => Ok(()),
            2 | 3 => Err("The file no longer exists.".into()),
            5 => Err("Windows denied access to the file or its app.".into()),
            _ => Err(format!("Windows couldn't open the file (error {r}).")),
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{DefaultApp, Path};
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSFileManager, NSString, NSURL};

    fn url(path: &Path) -> objc2::rc::Retained<NSURL> {
        NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()))
    }

    pub fn default_app(path: &Path) -> DefaultApp {
        autoreleasepool(|_| {
            // Terminal runs these as soon as they are opened.
            let runs = path.extension().is_some_and(|e| ["command", "tool", "terminal"].iter().any(|x| e.eq_ignore_ascii_case(x)));
            let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&url(path)).and_then(|u| u.path());
            let Some(app) = app else { return DefaultApp { runs, ..Default::default() } };
            let name = NSFileManager::defaultManager().displayNameAtPath(&app).to_string();
            let is_self = std::env::current_exe().is_ok_and(|e| e.starts_with(app.to_string()));
            DefaultApp { name: Some(name.trim_end_matches(".app").to_string()), is_self, runs }
        })
    }

    pub fn open(path: &Path) -> Result<(), String> {
        autoreleasepool(|_| {
            if NSWorkspace::sharedWorkspace().openURL(&url(path)) { Ok(()) } else { Err("No app on this Mac could open the file.".into()) }
        })
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use super::{DefaultApp, Path};
    use gio::prelude::*;

    pub fn default_app(path: &Path) -> DefaultApp {
        // By name only, like the file list: no need to read the file.
        let (kind, _) = gio::content_type_guess(Some(path), None::<&[u8]>);
        let Some(app) = gio::AppInfo::default_for_type(&kind, false) else { return DefaultApp::default() };
        let is_self = std::env::current_exe().is_ok_and(|e| app.executable().is_some_and(|a| a.file_name() == e.file_name()));
        DefaultApp { name: Some(app.name().to_string()), is_self, runs: false }
    }

    pub fn open(path: &Path) -> Result<(), String> {
        gio::AppInfo::launch_default_for_uri(&gio::File::for_path(path).uri(), None::<&gio::AppLaunchContext>).map_err(|e| e.to_string())
    }
}

pub use imp::{default_app, open};
