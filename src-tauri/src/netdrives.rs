//! Windows drives and network locations: mapped drive letters (Z:), \\server\share paths and the
//! shares of a \\server. Elsewhere every function here is a no-op.

/// A drive for the "This PC" list.
pub struct Drive {
    /// "Z:\"
    pub root: String,
    /// For a mapped drive, the share it points to ("\\nas\docs").
    pub remote: Option<String>,
}

/// `\\server\share` of a UNC path (with or without the `\\?\UNC\` prefix), if it is one.
pub fn unc_share(path: &str) -> Option<String> {
    let rest = path
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| path.strip_prefix(r"\\").filter(|r| !r.starts_with('?') && !r.starts_with('.')))?;
    let mut parts = rest.split(['\\', '/']).filter(|s| !s.is_empty());
    let (server, share) = (parts.next()?, parts.next()?);
    Some(format!(r"\\{server}\{share}"))
}

/// `server` when `path` is a bare `\\server` (no share).
pub fn unc_server(path: &str) -> Option<&str> {
    let rest = path.strip_prefix(r"\\")?.trim_end_matches(['\\', '/']);
    (!rest.is_empty() && !rest.contains(['\\', '/', '?']) && rest != ".").then_some(rest)
}

#[cfg(windows)]
mod imp {
    use super::{unc_share, Drive};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{ERROR_CONNECTION_UNAVAIL, ERROR_NO_MORE_ITEMS, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::WNet::{
        WNetAddConnection3W, WNetCloseEnum, WNetEnumResourceW, WNetGetConnectionW, WNetOpenEnumW,
        CONNECT_INTERACTIVE, NETRESOURCEW, RESOURCETYPE_DISK, RESOURCEUSAGE_CONTAINER,
        RESOURCE_GLOBALNET, RESOURCE_REMEMBERED,
    };
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};

    const DRIVE_NO_ROOT_DIR: u32 = 1;
    const DRIVE_REMOTE: u32 = 4;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }
    unsafe fn from_wide(p: *const u16) -> String {
        if p.is_null() {
            return String::new();
        }
        let mut n = 0;
        while unsafe { *p.add(n) } != 0 {
            n += 1;
        }
        String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(p, n) })
    }

    /// The share a mapped drive letter points to, also when it is remembered but not connected now.
    fn remote_of(letter: char) -> Option<String> {
        let local = wide(&format!("{letter}:"));
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let r = unsafe { WNetGetConnectionW(local.as_ptr(), buf.as_mut_ptr(), &mut len) };
        (r == NO_ERROR || r == ERROR_CONNECTION_UNAVAIL).then(|| unsafe { from_wide(buf.as_ptr()) })
    }

    /// Every NETRESOURCE an open enumeration returns.
    fn enumerate(scope: u32, usage: u32, container: Option<&str>) -> Result<Vec<(String, String)>, String> {
        let mut name = container.map(wide);
        let mut nr: NETRESOURCEW = unsafe { std::mem::zeroed() };
        nr.dwScope = scope;
        nr.dwType = RESOURCETYPE_DISK;
        nr.dwUsage = RESOURCEUSAGE_CONTAINER;
        if let Some(n) = name.as_mut() {
            nr.lpRemoteName = n.as_mut_ptr();
        }
        let mut h = null_mut();
        let r = unsafe { WNetOpenEnumW(scope, RESOURCETYPE_DISK, usage, if container.is_some() { &nr } else { null() }, &mut h) };
        if r != NO_ERROR {
            return Err(std::io::Error::from_raw_os_error(r as i32).to_string());
        }
        let mut out = Vec::new();
        let mut buf = vec![0u64; 4096]; // 32 KB, 8-byte aligned for NETRESOURCEW
        loop {
            let mut count = u32::MAX;
            let mut size = (buf.len() * 8) as u32;
            let r = unsafe { WNetEnumResourceW(h, &mut count, buf.as_mut_ptr().cast(), &mut size) };
            if r == ERROR_NO_MORE_ITEMS {
                break;
            }
            if r != NO_ERROR {
                unsafe { WNetCloseEnum(h) };
                return Err(std::io::Error::from_raw_os_error(r as i32).to_string());
            }
            let items = unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<NETRESOURCEW>(), count as usize) };
            for it in items {
                out.push(unsafe { (from_wide(it.lpLocalName), from_wide(it.lpRemoteName)) });
            }
        }
        unsafe { WNetCloseEnum(h) };
        Ok(out)
    }

    pub fn drives() -> Vec<Drive> {
        let mask = unsafe { GetLogicalDrives() };
        let mut out = Vec::new();
        for i in 0..26u8 {
            let letter = (b'A' + i) as char;
            let root = format!("{letter}:\\");
            if mask & (1 << i) != 0 {
                let kind = unsafe { GetDriveTypeW(wide(&root).as_ptr()) };
                if kind == DRIVE_REMOTE {
                    // Listed even when the server is unreachable: opening it reconnects (or says why not).
                    out.push(Drive { root, remote: remote_of(letter) });
                } else if kind != DRIVE_NO_ROOT_DIR && std::path::Path::new(&root).exists() {
                    out.push(Drive { root, remote: None });
                }
            }
        }
        // Mapped drives Windows remembers but didn't reconnect at sign-in ("Unavailable" in Explorer).
        for (local, remote) in enumerate(RESOURCE_REMEMBERED, 0, None).unwrap_or_default() {
            let Some(letter) = local.chars().next().map(|c| c.to_ascii_uppercase()) else { continue };
            if !letter.is_ascii_uppercase() || out.iter().any(|d| d.root.starts_with(letter)) {
                continue;
            }
            out.push(Drive { root: format!("{letter}:\\"), remote: Some(remote) });
        }
        out.sort_by(|a, b| a.root.cmp(&b.root));
        out
    }

    /// The shares of `\\server` as (name, \\server\share). Hidden ($) shares are left out.
    pub fn shares(server: &str) -> Result<Vec<(String, String)>, String> {
        let list = enumerate(RESOURCE_GLOBALNET, 0, Some(&format!(r"\\{server}")))?;
        Ok(list
            .into_iter()
            .filter_map(|(_, remote)| {
                let name = remote.rsplit('\\').next()?.to_string();
                (!name.is_empty() && !name.ends_with('$')).then_some((name, remote))
            })
            .collect())
    }

    fn drive_letter(path: &str) -> Option<char> {
        let b = path.as_bytes();
        (b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic()).then(|| (b[0] as char).to_ascii_uppercase())
    }

    /// On a mapped drive or a \\server\share path.
    pub fn is_network(path: &str) -> bool {
        if unc_share(path).is_some() || super::unc_server(path).is_some() {
            return true;
        }
        match drive_letter(path) {
            Some(l) => (unsafe { GetDriveTypeW(wide(&format!("{l}:\\")).as_ptr()) }) == DRIVE_REMOTE || remote_of(l).is_some(),
            None => false,
        }
    }

    /// After `path` failed to open: reconnect its mapped drive, or sign in to its share, with
    /// Windows' own credentials prompt when one is needed. True when it is worth trying again.
    pub fn reconnect(path: &str) -> bool {
        if let Some(l) = drive_letter(path) {
            let Some(remote) = remote_of(l) else { return false };
            // Put the letter back; if Windows says it is still taken, signing in to the share is
            // enough for the letter to work again.
            return connect(Some(&format!("{l}:")), &remote) || connect(None, &remote);
        }
        unc_share(path).is_some_and(|share| connect(None, &share))
    }

    /// WNetAddConnection3 with the saved credentials, or Windows' credentials prompt if they don't work.
    fn connect(local: Option<&str>, remote: &str) -> bool {
        let mut remote = wide(remote);
        let mut local = local.map(wide);
        let mut nr: NETRESOURCEW = unsafe { std::mem::zeroed() };
        nr.dwType = RESOURCETYPE_DISK;
        nr.lpRemoteName = remote.as_mut_ptr();
        if let Some(l) = local.as_mut() {
            nr.lpLocalName = l.as_mut_ptr();
        }
        unsafe { WNetAddConnection3W(null_mut(), &nr, null(), null(), CONNECT_INTERACTIVE) == NO_ERROR }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Drive;
    pub fn drives() -> Vec<Drive> { Vec::new() }
    pub fn shares(_server: &str) -> Result<Vec<(String, String)>, String> { Err("not on Windows".into()) }
    pub fn is_network(_path: &str) -> bool { false }
    pub fn reconnect(_path: &str) -> bool { false }
}

pub use imp::{drives, is_network, reconnect, shares};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unc_parts() {
        assert_eq!(unc_share(r"\\nas\docs\a\b.txt").as_deref(), Some(r"\\nas\docs"));
        assert_eq!(unc_share(r"\\nas\docs").as_deref(), Some(r"\\nas\docs"));
        assert_eq!(unc_share(r"\\?\UNC\nas\docs\x").as_deref(), Some(r"\\nas\docs"));
        assert_eq!(unc_share(r"\\nas"), None);
        assert_eq!(unc_share(r"\\?\C:\x"), None);
        assert_eq!(unc_share(r"C:\x"), None);
        assert_eq!(unc_server(r"\\nas"), Some("nas"));
        assert_eq!(unc_server(r"\\nas\"), Some("nas"));
        assert_eq!(unc_server(r"\\nas\docs"), None);
        assert_eq!(unc_server(r"\\?"), None);
    }
}
