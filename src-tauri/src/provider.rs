use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use crate::netdrives;

#[derive(Serialize, Clone)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Serialize)]
pub struct Stat {
    pub size: u64,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub modified: Option<u64>, // unix seconds
    /// Same as `modified` in milliseconds where the system keeps that, to spot quick successive writes.
    pub modified_ms: Option<u64>,
    pub created: Option<u64>,
    pub mode: Option<u32>,
}

fn secs(t: &std::io::Result<std::time::SystemTime>) -> Option<u64> {
    t.as_ref().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_secs())
}
fn millis(t: &std::io::Result<std::time::SystemTime>) -> Option<u64> {
    t.as_ref().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as u64)
}

#[derive(Serialize)]
pub struct FileInfo {
    pub size: u64,
    pub binary: bool,
    /// Suggested encoding label (from a BOM), default "utf-8".
    pub encoding: String,
}

/// Returns (encoding label, bom_found) from the first bytes of a file.
pub fn sniff_bom(sample: &[u8]) -> Option<&'static str> {
    if sample.starts_with(&[0xFF, 0xFE]) {
        Some("utf-16le")
    } else if sample.starts_with(&[0xFE, 0xFF]) {
        Some("utf-16be")
    } else {
        None
    }
}

/// A place files can live: the local disk, an SFTP server, ...
pub trait Provider: Send + Sync {
    fn list(&self, path: &str) -> Result<Vec<Entry>, String>;
    /// The contents of a folder link that itself refuses to be listed, read from the folder it points to.
    fn list_link(&self, _path: &str) -> Option<Vec<Entry>> { None }
    fn read_range(&self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>, String>;
    fn size(&self, path: &str) -> Result<u64, String>;
    fn write(&self, path: &str, data: &[u8]) -> Result<(), String>;
    /// Overwrites bytes inside an existing file, leaving the rest and its size alone.
    fn write_at(&self, path: &str, patches: &[(u64, Vec<u8>)]) -> Result<(), String>;
    fn home(&self) -> Result<String, String>;
    fn stat(&self, path: &str) -> Result<Stat, String>;
    fn mkdir(&self, path: &str) -> Result<(), String>;
    fn rename(&self, from: &str, to: &str) -> Result<(), String>;
    /// Local: move to the Trash. Remote: permanent (directories must be empty).
    fn delete(&self, path: &str, is_dir: bool) -> Result<String, String>;
    fn exists(&self, path: &str) -> bool;
    /// Everything inside, for archives.
    fn tree(&self) -> Result<crate::archive::Listing, String> {
        Err("not an archive".into())
    }
}

pub fn sort_entries(v: &mut Vec<Entry>) {
    v.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

/// Binary if the sample has a NUL byte or isn't valid UTF-8
/// (a multi-byte char cut off at the end of the sample is tolerated).
pub fn looks_binary(sample: &[u8]) -> bool {
    if sample.contains(&0) {
        return true;
    }
    match std::str::from_utf8(sample) {
        Ok(_) => false,
        Err(e) => e.error_len().is_some(),
    }
}

/// Writes each patch at its offset. Nothing is written if one reaches past the end of the file.
fn apply_patches(f: &mut (impl Write + Seek), size: u64, patches: &[(u64, Vec<u8>)]) -> Result<(), String> {
    if patches.iter().any(|(off, b)| off.checked_add(b.len() as u64).is_none_or(|end| end > size)) {
        return Err("The file is shorter than when it was opened. Nothing was written.".into());
    }
    for (off, bytes) in patches {
        f.seek(SeekFrom::Start(*off)).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
    }
    f.flush().map_err(|e| e.to_string())
}

pub struct Local;

impl Provider for Local {
    fn list(&self, path: &str) -> Result<Vec<Entry>, String> {
        let mut out = Vec::new();
        // Empty path on Windows = "This PC": the drives, mapped network drives included.
        if cfg!(windows) && path.is_empty() {
            for d in netdrives::drives() {
                let letter = d.root.trim_end_matches('\\').to_string();
                let name = match d.remote { Some(r) => format!("{letter} ({r})"), None => letter };
                out.push(Entry { name, path: d.root, is_dir: true, size: 0 });
            }
            return Ok(out);
        }
        // A bare \\server lists its shares.
        if cfg!(windows) {
            if let Some(server) = netdrives::unc_server(path) {
                let server = server.to_string();
                let shares = netdrives::shares(&server).or_else(|e| {
                    if netdrives::reconnect(path) { netdrives::shares(&server) } else { Err(e) }
                })?;
                for (name, remote) in shares {
                    out.push(Entry { name, path: remote, is_dir: true, size: 0 });
                }
                sort_entries(&mut out);
                return Ok(out);
            }
        }
        // A mapped drive that isn't connected, or a share that needs a sign-in: let Windows reconnect
        // (asking for the password if it has to), then try once more.
        let dir = match fs::read_dir(path) {
            Err(e) if netdrives::is_network(path) && netdrives::reconnect(path) => fs::read_dir(path).map_err(|_| e),
            r => r,
        }
        .map_err(|e| e.to_string())?;
        for e in dir.flatten() {
            let md = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            // follow symlinks for dir detection
            let is_dir = if md.file_type().is_symlink() {
                fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false)
            } else {
                md.is_dir()
            };
            out.push(Entry {
                name: e.file_name().to_string_lossy().into_owned(),
                path: e.path().to_string_lossy().into_owned(),
                is_dir,
                size: md.len(),
            });
        }
        sort_entries(&mut out);
        Ok(out)
    }
    /// Windows keeps junctions under the folder names of old versions ("Local Settings", "My Documents",
    /// "C:\Documents and Settings") that nobody may list, administrators included. Their targets are
    /// ordinary folders, and paths through the junction work, so the entries stay under its name.
    fn list_link(&self, path: &str) -> Option<Vec<Entry>> {
        if !cfg!(windows) { return None; }
        let link = Path::new(path);
        let target = link.parent()?.join(fs::read_link(link).ok()?);
        let mut out = self.list(target.to_str()?).ok()?;
        for e in &mut out { e.path = link.join(&e.name).to_string_lossy().into_owned(); }
        Some(out)
    }
    fn read_range(&self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>, String> {
        let mut f = File::open(path).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        f.take(len as u64).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        Ok(buf)
    }
    fn size(&self, path: &str) -> Result<u64, String> {
        fs::metadata(path).map(|m| m.len()).map_err(|e| e.to_string())
    }
    fn write(&self, path: &str, data: &[u8]) -> Result<(), String> {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        f.write_all(data).map_err(|e| e.to_string())
    }
    fn write_at(&self, path: &str, patches: &[(u64, Vec<u8>)]) -> Result<(), String> {
        let mut f = OpenOptions::new().write(true).open(path).map_err(|e| e.to_string())?;
        let size = f.metadata().map_err(|e| e.to_string())?.len();
        apply_patches(&mut f, size, patches)
    }
    fn mkdir(&self, path: &str) -> Result<(), String> {
        fs::create_dir(path).map_err(|e| e.to_string())
    }
    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        if Path::new(to).exists() { return Err("An item with that name already exists".into()); }
        fs::rename(from, to).map_err(|e| e.to_string())
    }
    fn delete(&self, path: &str, is_dir: bool) -> Result<String, String> {
        // Network locations have no Recycle Bin: Windows would delete for good without saying so.
        // The app asks "Permanently delete?" for these (see `local_is_network`).
        if netdrives::is_network(path) {
            if is_dir { fs::remove_dir_all(path) } else { fs::remove_file(path) }.map_err(|e| e.to_string())?;
            return Ok("Deleted".into());
        }
        trash::delete(path).map_err(|e| e.to_string())?;
        Ok("Moved to Trash".into())
    }
    fn exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }
    fn stat(&self, path: &str) -> Result<Stat, String> {
        // \\server itself isn't a folder Windows can stat, but FolderPad lists its shares.
        if cfg!(windows) && netdrives::unc_server(path).is_some() {
            return Ok(Stat { size: 0, is_dir: true, is_symlink: false, modified: None, modified_ms: None, created: None, mode: None });
        }
        let link = match fs::symlink_metadata(path) {
            Err(e) if netdrives::is_network(path) && netdrives::reconnect(path) => fs::symlink_metadata(path).map_err(|_| e),
            r => r,
        }
        .map_err(|e| e.to_string())?;
        let md = fs::metadata(path).unwrap_or_else(|_| link.clone());
        #[cfg(unix)]
        let mode = { use std::os::unix::fs::PermissionsExt; Some(md.permissions().mode()) };
        #[cfg(not(unix))]
        let mode = None;
        Ok(Stat { size: md.len(), is_dir: md.is_dir(), is_symlink: link.file_type().is_symlink(),
            modified: secs(&md.modified()), modified_ms: millis(&md.modified()), created: secs(&md.created()), mode })
    }
    fn home(&self) -> Result<String, String> {
        std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .map_err(|e| e.to_string())
    }
}

pub struct Sftp {
    // keep the session alive as long as the sftp channel is in use
    _session: ssh2::Session,
    sftp: ssh2::Sftp,
}

pub struct SftpAuth {
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub passphrase: Option<String>,
}

impl Sftp {
    /// Trust-on-first-use host key check. `known` is the file of "host:port fingerprint" lines.
    /// Unknown host -> Err("HOSTKEY_UNKNOWN:<fp>") unless `trust` equals that fingerprint.
    /// Changed key -> Err("HOSTKEY_CHANGED:...") always.
    pub fn connect(host: &str, port: u16, user: &str, auth: SftpAuth, known: &Path, trust: Option<&str>) -> Result<Self, String> {
        let tcp = std::net::TcpStream::connect((host, port)).map_err(|e| format!("connect: {e}"))?;
        let mut session = ssh2::Session::new().map_err(|e| e.to_string())?;
        session.set_tcp_stream(tcp);
        session.handshake().map_err(|e| format!("handshake: {e}"))?;
        let hash = session.host_key_hash(ssh2::HashType::Sha256).ok_or("server sent no host key")?;
        let fp: String = hash.iter().map(|b| format!("{b:02x}")).collect();
        let key = format!("{host}:{port}");
        let db = fs::read_to_string(known).unwrap_or_default();
        match db.lines().filter_map(|l| l.split_once(' ')).find(|(h, _)| *h == key) {
            Some((_, saved)) if saved == fp => {}
            Some((_, saved)) => {
                return Err(format!("HOSTKEY_CHANGED:{fp}:{saved} — the server's host key differs from the one you trusted. Possible man-in-the-middle; remove the entry from {} if the change is expected.", known.display()))
            }
            None if trust == Some(fp.as_str()) => {
                if let Some(dir) = known.parent() { let _ = fs::create_dir_all(dir); }
                let mut f = OpenOptions::new().create(true).append(true).open(known).map_err(|e| e.to_string())?;
                writeln!(f, "{key} {fp}").map_err(|e| e.to_string())?;
            }
            None => return Err(format!("HOSTKEY_UNKNOWN:{fp}")),
        }
        if let Some(key) = auth.key_path.as_deref().filter(|k| !k.is_empty()) {
            session
                .userauth_pubkey_file(user, None, Path::new(key), auth.passphrase.as_deref())
                .map_err(|e| format!("key auth: {e}"))?;
        } else if let Some(pw) = auth.password.as_deref() {
            session.userauth_password(user, pw).map_err(|e| format!("password auth: {e}"))?;
        } else {
            session.userauth_agent(user).map_err(|e| format!("agent auth: {e}"))?;
        }
        let sftp = session.sftp().map_err(|e| e.to_string())?;
        Ok(Sftp { _session: session, sftp })
    }
}

impl Provider for Sftp {
    fn list(&self, path: &str) -> Result<Vec<Entry>, String> {
        let mut out = Vec::new();
        for (p, st) in self.sftp.readdir(Path::new(path)).map_err(|e| e.to_string())? {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if name == "." || name == ".." {
                continue;
            }
            out.push(Entry {
                name,
                path: p.to_string_lossy().replace('\\', "/"),
                is_dir: st.is_dir(),
                size: st.size.unwrap_or(0),
            });
        }
        sort_entries(&mut out);
        Ok(out)
    }
    fn read_range(&self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>, String> {
        let mut f = self.sftp.open(Path::new(path)).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        f.take(len as u64).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        Ok(buf)
    }
    fn size(&self, path: &str) -> Result<u64, String> {
        let st = self.sftp.stat(Path::new(path)).map_err(|e| e.to_string())?;
        Ok(st.size.unwrap_or(0))
    }
    fn write(&self, path: &str, data: &[u8]) -> Result<(), String> {
        let mut f = self.sftp.create(Path::new(path)).map_err(|e| e.to_string())?;
        f.write_all(data).map_err(|e| e.to_string())
    }
    fn write_at(&self, path: &str, patches: &[(u64, Vec<u8>)]) -> Result<(), String> {
        let size = self.size(path)?;
        let mut f = self.sftp
            .open_mode(Path::new(path), ssh2::OpenFlags::WRITE, 0o644, ssh2::OpenType::File)
            .map_err(|e| e.to_string())?;
        apply_patches(&mut f, size, patches)
    }
    fn mkdir(&self, path: &str) -> Result<(), String> {
        self.sftp.mkdir(Path::new(path), 0o755).map_err(|e| e.to_string())
    }
    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        if self.exists(to) { return Err("An item with that name already exists".into()); }
        self.sftp.rename(Path::new(from), Path::new(to), None).map_err(|e| e.to_string())
    }
    fn delete(&self, path: &str, is_dir: bool) -> Result<String, String> {
        if is_dir {
            self.sftp.rmdir(Path::new(path)).map_err(|e| format!("{e} (remote folders must be empty)"))?;
        } else {
            self.sftp.unlink(Path::new(path)).map_err(|e| e.to_string())?;
        }
        Ok("Deleted".into())
    }
    fn exists(&self, path: &str) -> bool {
        self.sftp.stat(Path::new(path)).is_ok()
    }
    fn stat(&self, path: &str) -> Result<Stat, String> {
        let st = self.sftp.stat(Path::new(path)).map_err(|e| e.to_string())?;
        let link = self.sftp.lstat(Path::new(path)).ok();
        Ok(Stat { size: st.size.unwrap_or(0), is_dir: st.is_dir(),
            is_symlink: link.map(|l| l.file_type().is_symlink()).unwrap_or(false),
            modified: st.mtime, modified_ms: st.mtime.map(|s| s * 1000), created: None, mode: st.perm })
    }
    fn home(&self) -> Result<String, String> {
        self.sftp
            .realpath(Path::new("."))
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_at_replaces_bytes_in_place() {
        let p = std::env::temp_dir().join(format!("folderpad-write-at-{}", std::process::id()));
        let path = p.to_str().unwrap();
        fs::write(&p, b"0123456789").unwrap();
        Local.write_at(path, &[(0, b"AB".to_vec()), (9, vec![0])]).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"AB2345678\0");
        // One patch out of range: none of them is written, and the file doesn't grow.
        assert!(Local.write_at(path, &[(2, b"x".to_vec()), (9, b"yz".to_vec())]).is_err());
        assert!(Local.write_at(path, &[(u64::MAX, b"x".to_vec())]).is_err());
        assert_eq!(fs::read(&p).unwrap(), b"AB2345678\0");
        fs::remove_file(&p).unwrap();
        assert!(Local.write_at(path, &[(0, b"x".to_vec())]).is_err());
        assert!(!p.exists());
    }

    /// The same thing Windows does with "Local Settings": a junction with a "nobody may list" rule.
    #[cfg(windows)]
    #[test]
    fn lists_through_a_junction_that_denies_listing() {
        let run = |cmd: &str, args: &[&str]| {
            let out = std::process::Command::new(cmd).args(args).output().unwrap();
            assert!(out.status.success(), "{cmd} {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        };
        let base = std::env::temp_dir().join(format!("folderpad-junction-{}", std::process::id()));
        let (target, link) = (base.join("Local"), base.join("Local Settings"));
        fs::create_dir_all(target.join("Temp")).unwrap();
        fs::write(target.join("Temp").join("a.txt"), b"hello").unwrap();
        let l = link.to_str().unwrap();
        run("cmd", &["/c", "mklink", "/J", l, target.to_str().unwrap()]);
        run("icacls", &[l, "/deny", "*S-1-1-0:(RD)", "/L"]);

        let err = Local.list(l).err().expect("listing the junction itself should be refused");
        assert!(err.contains("(os error 5)"), "{err}");
        let got = Local.list_link(l).unwrap();
        assert_eq!(got.len(), 1);
        assert!(got[0].is_dir);
        assert_eq!(got[0].path, link.join("Temp").to_string_lossy());
        let inner = Local.list(&got[0].path).unwrap();
        assert_eq!(Local.read_range(&inner[0].path, 0, 9).unwrap(), b"hello");
        // An ordinary folder is not a link.
        assert!(Local.list_link(target.to_str().unwrap()).is_none());

        fs::remove_dir(&link).unwrap();
        fs::remove_dir_all(&base).unwrap();
    }
}
