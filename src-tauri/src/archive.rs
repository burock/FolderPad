//! Looks inside .zip and .tar files (plain or compressed) without unpacking them to disk. An archive is a
//! read-only `Provider` on top of the one its file lives in, so it works for local files, over SFTP and
//! for archives inside archives.
//!
//! Archives are untrusted: sizes in their headers are never used to reserve memory, and what gets unpacked
//! is capped. Release builds abort on panic, so nothing here may panic on bad input.

use crate::provider::{Entry, Provider, Stat};
use rc_zip_sync::rc_zip::{
    fsm::{EntryFsm, FsmResult},
    parse::Method,
    Entry as ZipEntry, EntryKind,
};
use rc_zip_sync::{HasCursor, ReadZipWithSize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};

/// Compressed files are unpacked to memory to be read, up to this size.
const MAX_UNPACK: u64 = 256 << 20;
const MAX_ENTRIES: usize = 200_000;
const BLOCK: usize = 256 << 10;
const READ_ONLY: &str = "Files inside an archive are read-only";

#[derive(Serialize, Clone)]
pub struct Item {
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: Option<u64>, // unix seconds
}

#[derive(Serialize)]
pub struct Listing {
    pub items: Vec<Item>,
    /// Something the user should know: the archive is damaged, or too large to list completely.
    pub note: Option<String>,
}

/// Where the contents of an item are.
#[derive(Clone)]
enum Data {
    None,
    Zip(usize),
    /// The n-th entry of a tar; `at` is its offset in the file when that can be read directly.
    Tar { nth: usize, at: Option<u64> },
    /// A link to another path in the archive.
    Link(String),
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind { Zip, Tar, Gz, Bz2, Xz, Zst }

type Stamp = (u64, Option<u64>);

struct Index {
    stamp: Stamp,
    kind: Kind,
    items: Vec<Item>,
    data: Vec<Data>,
    by_path: HashMap<String, usize>,
    kids: HashMap<String, Vec<usize>>,
    zip: Vec<ZipEntry>,
    note: Option<String>,
}

#[derive(Default)]
struct Cache {
    index: Option<Arc<Index>>,
    /// The file unpacked last. Previews and the hex view read a file in many small pieces.
    file: Option<(usize, Arc<Vec<u8>>)>,
}

pub struct Archive {
    parent: Arc<dyn Provider>,
    path: String,
    cache: Mutex<Cache>,
}

/// Reads a file of a provider from any position, a block at a time.
struct Cursor {
    parent: Arc<dyn Provider>,
    path: String,
    size: u64,
    pos: u64,
    start: u64,
    buf: Vec<u8>,
}

impl Read for Cursor {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let cached = self.pos.checked_sub(self.start).filter(|o| *o < self.buf.len() as u64);
        let off = match cached {
            Some(o) => o as usize,
            None => {
                if self.pos >= self.size || out.is_empty() { return Ok(0); }
                self.buf = self.parent.read_range(&self.path, self.pos, BLOCK).map_err(io::Error::other)?;
                self.start = self.pos;
                0
            }
        };
        let n = out.len().min(self.buf.len() - off);
        out[..n].copy_from_slice(&self.buf[off..off + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for Cursor {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let pos = match to {
            SeekFrom::Start(p) => Some(p),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
            SeekFrom::End(d) => self.size.checked_add_signed(d),
        };
        self.pos = pos.ok_or(io::ErrorKind::InvalidInput)?;
        Ok(self.pos)
    }
}

/// The archive file itself, for the zip reader.
struct Source { parent: Arc<dyn Provider>, path: String, size: u64 }

impl HasCursor for Source {
    type Cursor<'a> = Cursor;
    fn cursor_at(&self, pos: u64) -> Cursor {
        Cursor { parent: self.parent.clone(), path: self.path.clone(), size: self.size, pos, start: 0, buf: Vec::new() }
    }
}

/// Unpacks one zip entry and checks its CRC. (rc-zip-sync has the same reader, but only for its own handle.)
struct ZipReader { src: Cursor, fsm: Option<EntryFsm> }

impl Read for ZipReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() { return Ok(0); }
        while let Some(mut fsm) = self.fsm.take() {
            let mut filled = 0;
            if fsm.wants_read() {
                filled = self.src.read(fsm.space())?;
                fsm.fill(filled);
            }
            match fsm.process(out)? {
                FsmResult::Done(_) => return Ok(0),
                FsmResult::Continue((fsm, done)) => {
                    self.fsm = Some(fsm);
                    if done.bytes_written > 0 { return Ok(done.bytes_written); }
                    if filled == 0 && done.bytes_read == 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
                }
            }
        }
        Ok(0)
    }
}

/// "/dir/name" for a name in an archive: forward slashes, no empty, "." or ".." parts. None if nothing is
/// left, or for absurdly long or deep names.
fn clean(name: &str) -> Option<String> {
    if name.len() > 4096 || name.split(['/', '\\']).count() > 200 { return None; }
    let mut out = String::new();
    for part in name.split(['/', '\\']).filter(|p| !matches!(*p, "" | "." | "..")) {
        out.push('/');
        out.push_str(part);
    }
    (!out.is_empty()).then_some(out)
}

fn parent_of(path: &str) -> &str {
    match path.rfind('/') { None | Some(0) => "/", Some(i) => &path[..i] }
}

/// The path a symlink in `dir` points to, inside the archive.
fn link_target(dir: &str, to: &str) -> String {
    let mut parts: Vec<&str> = if to.starts_with('/') { vec![] } else { dir.split('/').filter(|p| !p.is_empty()).collect() };
    for p in to.split('/') {
        match p { "" | "." => {} ".." => { parts.pop(); } p => parts.push(p) }
    }
    format!("/{}", parts.join("/"))
}

impl Index {
    fn new(stamp: Stamp, kind: Kind) -> Self {
        let root = Item { path: "/".into(), is_dir: true, size: 0, modified: None };
        Index { stamp, kind, items: vec![root], data: vec![Data::None], by_path: HashMap::from([("/".into(), 0)]),
            kids: HashMap::new(), zip: vec![], note: None }
    }
    /// Adds an item and the folders above it. A path that comes twice keeps the later one, as unpacking would.
    fn add(&mut self, item: Item, data: Data) {
        if let Some(&i) = self.by_path.get(&item.path) {
            if !self.items[i].is_dir || item.is_dir { self.items[i] = item; self.data[i] = data; }
            return;
        }
        let dir = parent_of(&item.path).to_string();
        // Missing folders, from the top down.
        let mut missing = vec![];
        let mut d = dir.as_str();
        while !self.by_path.contains_key(d) { missing.push(d.to_string()); d = parent_of(d); }
        for m in missing.into_iter().rev() {
            self.push(Item { path: m, is_dir: true, size: 0, modified: None }, Data::None);
        }
        self.push(item, data);
    }
    fn push(&mut self, item: Item, data: Data) {
        let i = self.items.len();
        self.kids.entry(parent_of(&item.path).to_string()).or_default().push(i);
        self.by_path.insert(item.path.clone(), i);
        self.items.push(item);
        self.data.push(data);
    }
    fn full(&mut self) -> bool {
        let full = self.items.len() >= MAX_ENTRIES;
        if full { self.note = Some(format!("Only the first {MAX_ENTRIES} items are listed.")); }
        full
    }
    /// The file at `path`, following links.
    fn file(&self, path: &str) -> Result<usize, String> {
        let mut path = path.to_string();
        for _ in 0..16 {
            let i = *self.by_path.get(&path).ok_or_else(|| format!("{path} not found in the archive"))?;
            match &self.data[i] {
                Data::Link(to) => path = to.clone(),
                _ if self.items[i].is_dir => return Err(format!("{path} is a folder")),
                _ => return Ok(i),
            }
        }
        Err("This link points to itself".into())
    }
}

impl Archive {
    pub fn open(parent: Arc<dyn Provider>, path: String) -> Self {
        Archive { parent, path, cache: Mutex::default() }
    }

    fn cursor(&self, size: u64, pos: u64) -> Cursor {
        Source { parent: self.parent.clone(), path: self.path.clone(), size }.cursor_at(pos)
    }

    /// What is in the archive, read again when its file has changed.
    fn index(&self, cache: &mut Cache) -> Result<Arc<Index>, String> {
        let st = self.parent.stat(&self.path)?;
        let stamp = (st.size, st.modified_ms);
        if let Some(ix) = cache.index.as_ref().filter(|ix| ix.stamp == stamp) { return Ok(ix.clone()); }
        *cache = Cache::default();
        let head = self.parent.read_range(&self.path, 0, 8)?;
        let kind = match head.as_slice() {
            [b'P', b'K', 3, 4, ..] | [b'P', b'K', 5, 6, ..] => Kind::Zip,
            [0x1f, 0x8b, ..] => Kind::Gz,
            [b'B', b'Z', b'h', ..] => Kind::Bz2,
            [0xfd, b'7', b'z', b'X', b'Z', 0, ..] => Kind::Xz,
            [0x28, 0xb5, 0x2f, 0xfd, ..] => Kind::Zst,
            _ if self.path.to_ascii_lowercase().ends_with(".tar") => Kind::Tar,
            _ => Kind::Zip,   // a zip may have something else in front of it
        };
        let ix = Index::new(stamp, kind);
        let ix = Arc::new(if kind == Kind::Zip { self.index_zip(ix)? } else { self.index_tar(ix)? });
        cache.index = Some(ix.clone());
        Ok(ix)
    }

    fn index_zip(&self, mut ix: Index) -> Result<Index, String> {
        let src = Source { parent: self.parent.clone(), path: self.path.clone(), size: ix.stamp.0 };
        let zip = src.read_zip_with_size(src.size).map_err(|e| format!("This isn't a valid zip file, or it is damaged ({e})."))?;
        for e in zip.entries() {
            if ix.full() { break; }
            let Some(path) = clean(&e.name) else { continue };
            let is_dir = e.kind() == EntryKind::Directory || e.name.ends_with(['/', '\\']);
            let modified = u64::try_from(e.modified.timestamp()).ok().filter(|t| *t > 0);
            let n = ix.zip.len();
            ix.zip.push((*e).clone());
            ix.add(Item { path, is_dir, size: if is_dir { 0 } else { e.uncompressed_size }, modified },
                if is_dir { Data::None } else { Data::Zip(n) });
        }
        Ok(ix)
    }

    /// The tar inside, with its compression (if any) taken off.
    fn tar_stream(&self, ix: &Index) -> Result<Box<dyn Read>, String> {
        let c = self.cursor(ix.stamp.0, 0);
        Ok(match ix.kind {
            Kind::Gz => Box::new(flate2::read::MultiGzDecoder::new(c)),
            Kind::Bz2 => Box::new(bzip2::read::MultiBzDecoder::new(c)),
            Kind::Xz => Box::new(lzma_rust2::XzReader::new_mem_limit(c, true, 1 << 20)),
            Kind::Zst => Box::new(zstd::Decoder::new(c).map_err(|e| e.to_string())?),
            Kind::Tar | Kind::Zip => Box::new(c),
        })
    }

    fn index_tar(&self, mut ix: Index) -> Result<Index, String> {
        // An uncompressed tar can skip from header to header; the others have to be unpacked on the way.
        let res = if ix.kind == Kind::Tar {
            let mut tar = tar::Archive::new(self.cursor(ix.stamp.0, 0));
            tar.entries_with_seek().and_then(|es| add_tar(&mut ix, es, true))
        } else {
            let mut tar = tar::Archive::new(self.tar_stream(&ix)?);
            tar.entries().and_then(|es| add_tar(&mut ix, es, false))
        };
        if let Err(e) = res {
            if ix.items.len() == 1 { return Err(format!("This isn't a valid tar file, or it is damaged ({e}).")); }
            ix.note = Some(format!("The archive is damaged or incomplete, so some files may be missing ({e})."));
        }
        Ok(ix)
    }

    /// Offset of the contents of an entry that is stored without compression, so it can be read in place.
    fn stored_at(&self, ix: &Index, i: usize) -> Result<Option<u64>, String> {
        match &ix.data[i] {
            Data::Tar { at, .. } => Ok(*at),
            Data::Zip(n) => {
                let e = &ix.zip[*n];
                if e.method != Method::Store || e.compressed_size != e.uncompressed_size { return Ok(None); }
                self.zip_data_at(e).map(Some)
            }
            _ => Ok(None),
        }
    }

    /// Where the contents of a zip entry start, after its local header.
    fn zip_data_at(&self, e: &ZipEntry) -> Result<u64, String> {
        let h = self.parent.read_range(&self.path, e.header_offset, 30)?;
        if h.len() < 30 || !h.starts_with(b"PK\x03\x04") { return Err("The archive is damaged.".into()); }
        let len = |a: usize| u16::from_le_bytes([h[a], h[a + 1]]) as u64;
        e.header_offset.checked_add(30 + len(26) + len(28)).ok_or_else(|| "The archive is damaged.".into())
    }

    /// LZMA entries (7-Zip can write them), which rc-zip only reads in one of their two forms.
    fn unpack_lzma(&self, ix: &Index, e: &ZipEntry, max: u64) -> Result<Vec<u8>, String> {
        let bad = |e: io::Error| format!("This file can't be unpacked ({e}).");
        let mut c = self.cursor(ix.stamp.0, self.zip_data_at(e)?);
        let mut h = [0; 9];   // version, size of the properties (always 5), properties, dictionary size
        c.read_exact(&mut h).map_err(bad)?;
        if h[2..4] != [5, 0] { return Err("The archive is damaged.".into()); }
        // A dictionary larger than the file is never used; what is reserved follows from this.
        let dict = u32::from_le_bytes([h[5], h[6], h[7], h[8]]).min(e.uncompressed_size.min(max).max(4096) as u32);
        let mut out = Vec::new();
        lzma_rust2::LzmaReader::new_with_props(c, e.uncompressed_size, h[4], dict, None).map_err(bad)?
            .take(max).read_to_end(&mut out).map_err(bad)?;
        let mut crc = flate2::Crc::new();
        crc.update(&out);
        if out.len() as u64 != e.uncompressed_size || crc.sum() != e.crc32 { return Err("This file is damaged: its checksum doesn't match.".into()); }
        Ok(out)
    }

    /// Unpacks at most `max` bytes of a file.
    fn unpack(&self, ix: &Index, i: usize, max: u64) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        match &ix.data[i] {
            Data::Zip(n) => {
                let e = &ix.zip[*n];
                if e.method == Method::Lzma { return self.unpack_lzma(ix, e, max); }
                let mut r = ZipReader { src: self.cursor(ix.stamp.0, e.header_offset), fsm: Some(EntryFsm::new(Some(e.clone()), None)) };
                r.by_ref().take(max).read_to_end(&mut out).map_err(|e| format!("This file can't be unpacked ({e})."))?;
            }
            Data::Tar { nth, .. } => {
                let mut tar = tar::Archive::new(self.tar_stream(ix)?);
                let mut e = tar.entries().map_err(|e| e.to_string())?.nth(*nth).ok_or("The archive has changed.")?.map_err(|e| e.to_string())?;
                e.by_ref().take(max).read_to_end(&mut out).map_err(|e| format!("This file can't be unpacked ({e})."))?;
            }
            _ => {}
        }
        Ok(out)
    }
}

fn add_tar<R: Read>(ix: &mut Index, entries: tar::Entries<R>, direct: bool) -> io::Result<()> {
    use tar::EntryType as T;
    for (nth, e) in entries.enumerate() {
        let e = e?;
        if ix.full() { break; }
        let Some(path) = clean(&String::from_utf8_lossy(&e.path_bytes())) else { continue };
        let modified = e.header().mtime().ok().filter(|t| *t > 0);
        let kind = e.header().entry_type();
        let link = e.link_name_bytes().map(|l| String::from_utf8_lossy(&l).into_owned()).unwrap_or_default();
        let (is_dir, size, data) = match kind {
            T::Directory => (true, 0, Data::None),
            T::Symlink => (false, 0, Data::Link(link_target(parent_of(&path), &link))),
            T::Link => (false, 0, Data::Link(clean(&link).unwrap_or_default())),
            T::Regular | T::Continuous => {
                let at = direct.then(|| e.raw_file_position());
                // Skipping from header to header doesn't notice that the last file is cut short.
                if at.is_some_and(|at| at.saturating_add(e.size()) > ix.stamp.0) {
                    ix.note = Some("The archive is incomplete: the end of it is missing.".into());
                }
                (false, e.size(), Data::Tar { nth, at })
            }
            T::GNUSparse => (false, e.size(), Data::Tar { nth, at: None }),
            _ => continue,   // devices, pipes, headers for other tools
        };
        ix.add(Item { path, is_dir, size, modified }, data);
    }
    // A link has the size of what it points to.
    for i in 0..ix.items.len() {
        if let Data::Link(to) = &ix.data[i] {
            if let Ok(t) = ix.file(to) { ix.items[i].size = ix.items[t].size; }
        }
    }
    Ok(())
}

impl Provider for Archive {
    fn tree(&self) -> Result<Listing, String> {
        let ix = self.index(&mut self.cache.lock().unwrap())?;
        Ok(Listing { items: ix.items[1..].to_vec(), note: ix.note.clone() })
    }
    fn list(&self, path: &str) -> Result<Vec<Entry>, String> {
        let ix = self.index(&mut self.cache.lock().unwrap())?;
        let mut out: Vec<Entry> = ix.kids.get(path).into_iter().flatten().map(|&i| {
            let it = &ix.items[i];
            Entry { name: it.path.rsplit('/').next().unwrap_or_default().into(), path: it.path.clone(), is_dir: it.is_dir, size: it.size }
        }).collect();
        crate::provider::sort_entries(&mut out);
        Ok(out)
    }
    fn read_range(&self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>, String> {
        let mut cache = self.cache.lock().unwrap();
        let ix = self.index(&mut cache)?;
        let i = ix.file(path)?;
        let size = ix.items[i].size;
        if let Data::Zip(n) = &ix.data[i] {
            if ix.zip[*n].flags & 1 != 0 { return Err("This file is protected with a password, which FolderPad can't open yet.".into()); }
        }
        if let Some(at) = self.stored_at(&ix, i)? {
            let len = (len as u64).min(size.saturating_sub(offset)) as usize;
            if len == 0 { return Ok(vec![]); }
            return self.parent.read_range(&self.path, at.checked_add(offset).ok_or("The archive is damaged.")?, len);
        }
        let bytes = match &cache.file {
            Some((n, b)) if *n == i => b.clone(),
            _ => {
                let b = if size > MAX_UNPACK { vec![] } else { self.unpack(&ix, i, MAX_UNPACK + 1)? };
                if size > MAX_UNPACK || b.len() as u64 > MAX_UNPACK {
                    return Err(format!("This file is too large to open from inside the archive (the limit is {} MB unpacked).", MAX_UNPACK >> 20));
                }
                let b = Arc::new(b);
                cache.file = Some((i, b.clone()));
                b
            }
        };
        let from = offset.min(bytes.len() as u64) as usize;
        Ok(bytes[from..from + len.min(bytes.len() - from)].to_vec())
    }
    fn size(&self, path: &str) -> Result<u64, String> {
        let ix = self.index(&mut self.cache.lock().unwrap())?;
        Ok(ix.items[ix.file(path)?].size)
    }
    fn stat(&self, path: &str) -> Result<Stat, String> {
        let ix = self.index(&mut self.cache.lock().unwrap())?;
        let i = *ix.by_path.get(path).ok_or_else(|| format!("{path} not found in the archive"))?;
        let it = &ix.items[i];
        Ok(Stat { size: it.size, is_dir: it.is_dir, is_symlink: matches!(ix.data[i], Data::Link(_)), modified: it.modified,
            modified_ms: it.modified.and_then(|s| s.checked_mul(1000)), created: None, mode: None })
    }
    fn exists(&self, path: &str) -> bool { self.stat(path).is_ok() }
    fn home(&self) -> Result<String, String> { Ok("/".into()) }
    fn write(&self, _: &str, _: &[u8]) -> Result<(), String> { Err(READ_ONLY.into()) }
    fn write_at(&self, _: &str, _: &[(u64, Vec<u8>)]) -> Result<(), String> { Err(READ_ONLY.into()) }
    fn mkdir(&self, _: &str) -> Result<(), String> { Err(READ_ONLY.into()) }
    fn rename(&self, _: &str, _: &str) -> Result<(), String> { Err(READ_ONLY.into()) }
    fn delete(&self, _: &str, _: bool) -> Result<String, String> { Err(READ_ONLY.into()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::Local;
    use std::io::Write;

    const FILES: [(&str, &[u8]); 4] = [("a.txt", b"hello"), ("dir/b.txt", b"in a folder"), ("dir/sub/c.bin", &[0, 1, 2, 3]), ("empty", b"")];

    fn big() -> Vec<u8> { (0..700_000u32).flat_map(|i| (i % 251).to_le_bytes()).collect() }

    fn tar() -> Vec<u8> {
        let mut b = tar::Builder::new(Vec::new());
        let mut add = |name: &str, data: &[u8]| {
            let mut h = tar::Header::new_gnu();
            h.set_size(data.len() as u64);
            h.set_mode(0o644);
            h.set_mtime(1_700_000_000);
            b.append_data(&mut h, name, data).unwrap();
        };
        for (n, d) in FILES { add(n, d); }
        add("big.bin", &big());
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(tar::EntryType::Symlink);
        h.set_size(0);
        b.append_link(&mut h, "dir/link", "../a.txt").unwrap();
        b.append_link(&mut h, "dir/loop", "loop").unwrap();
        b.into_inner().unwrap()
    }

    /// A small zip writer: stored or deflated entries, with any name and flags.
    fn zip(files: &[(&str, &[u8], bool, u16)]) -> Vec<u8> {
        let (mut out, mut dir) = (Vec::new(), Vec::new());
        for (name, data, deflate, flags) in files {
            let body = if *deflate {
                let mut e = flate2::write::DeflateEncoder::new(Vec::new(), Default::default());
                e.write_all(data).unwrap();
                e.finish().unwrap()
            } else { data.to_vec() };
            let mut crc = flate2::Crc::new();
            crc.update(data);
            let mut h = Vec::new();   // the part both headers share
            for v in [20u16, *flags, if *deflate { 8 } else { 0 }, 0, 0x5721] { h.extend(v.to_le_bytes()); }
            for v in [crc.sum(), body.len() as u32, data.len() as u32] { h.extend(v.to_le_bytes()); }
            h.extend((name.len() as u16).to_le_bytes());
            h.extend([0, 0]);
            let at = out.len() as u32;
            out.extend(b"PK\x03\x04"); out.extend(&h); out.extend(name.as_bytes()); out.extend(body);
            dir.extend(b"PK\x01\x02\x14\0"); dir.extend(&h); dir.extend([0; 10]); dir.extend(at.to_le_bytes()); dir.extend(name.as_bytes());
        }
        let (at, n) = (out.len() as u32, files.len() as u16);
        out.extend(&dir);
        out.extend(b"PK\x05\x06\0\0\0\0"); out.extend(n.to_le_bytes()); out.extend(n.to_le_bytes());
        out.extend((dir.len() as u32).to_le_bytes()); out.extend(at.to_le_bytes()); out.extend([0, 0]);
        out
    }

    struct Temp(std::path::PathBuf);
    impl Temp {
        fn new(name: &str, data: &[u8]) -> Self {
            let p = std::env::temp_dir().join(format!("folderpad-{}-{name}", std::process::id()));
            std::fs::write(&p, data).unwrap();
            Temp(p)
        }
        fn open(&self) -> Archive { Archive::open(Arc::new(Local), self.0.to_str().unwrap().into()) }
    }
    impl Drop for Temp { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }

    fn all(a: &Archive, path: &str) -> Vec<u8> { a.read_range(path, 0, a.size(path).unwrap() as usize).unwrap() }

    fn check(a: &Archive) {
        for (n, d) in FILES { assert_eq!(all(a, &format!("/{n}")), d, "{n}"); }
        assert_eq!(all(a, "/big.bin"), big());
        assert_eq!(a.read_range("/big.bin", 1_000_000, 10).unwrap(), &big()[1_000_000..1_000_010]);
        assert_eq!(a.read_range("/big.bin", 5_000_000, 10).unwrap(), b"");
        let names = |p| a.list(p).unwrap().into_iter().map(|e| (e.name, e.is_dir)).collect::<Vec<_>>();
        assert_eq!(names("/")[..2], [("dir".into(), true), ("a.txt".into(), false)]);
        assert_eq!(names("/dir")[0], ("sub".into(), true));
        assert!(a.stat("/dir/sub").unwrap().is_dir);
        assert!(a.read_range("/dir", 0, 1).is_err() && a.read_range("/nope", 0, 1).is_err());
        assert!(a.write("/a.txt", b"x").is_err() && a.delete("/a.txt", false).is_err());
    }

    #[test]
    fn reads_tars() {
        let t = tar();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), Default::default());
        gz.write_all(&t).unwrap();
        let mut bz = bzip2::write::BzEncoder::new(Vec::new(), Default::default());
        bz.write_all(&t).unwrap();
        for (name, data) in [("t.tar", t.clone()), ("t.tgz", gz.finish().unwrap()), ("t.tbz2", bz.finish().unwrap()), ("t.tzst", zstd::encode_all(&t[..], 0).unwrap())] {
            let f = Temp::new(name, &data);
            let a = f.open();
            check(&a);
            assert_eq!(all(&a, "/dir/link"), b"hello");
            assert!(a.read_range("/dir/loop", 0, 1).is_err());
            assert_eq!(a.stat("/a.txt").unwrap().modified, Some(1_700_000_000));
        }
    }

    #[test]
    fn reads_zips() {
        let big = big();
        let mut files: Vec<(&str, &[u8], bool, u16)> = FILES.iter().enumerate().map(|(i, (n, d))| (*n, *d, i % 2 == 0, 0x800)).collect();
        files.push(("big.bin", &big, true, 0x800));
        files.push(("..\\..\\evil.txt", b"x", false, 0x800));
        files.push(("locked.txt", b"????", false, 0x801));
        let f = Temp::new("z.zip", &zip(&files));
        let a = f.open();
        check(&a);
        assert_eq!(all(&a, "/evil.txt"), b"x");
        assert!(a.read_range("/locked.txt", 0, 4).unwrap_err().contains("password"));
    }

    #[test]
    fn reads_archives_in_archives_and_notices_changes() {
        let inner = tar();
        let f = Temp::new("outer.zip", &zip(&[("in/t.tar", &inner, true, 0)]));
        let outer: Arc<dyn Provider> = Arc::new(f.open());
        check(&Archive::open(outer.clone(), "/in/t.tar".into()));
        std::fs::write(&f.0, zip(&[("new.txt", b"new", false, 0)])).unwrap();
        assert_eq!(outer.list("/").unwrap()[0].name, "new.txt");
        assert!(outer.read_range("/in/t.tar", 0, 1).is_err());
    }

    #[test]
    fn reports_damage() {
        let t = tar();
        let f = Temp::new("cut.tar", &t[..2562]);   // ends inside the third file
        let l = f.open().tree().unwrap();
        assert!(l.note.is_some() && l.items.iter().any(|i| i.path == "/dir/b.txt"));
        for (name, data) in [("bad.tar", &b"not a tar at all, but long enough".repeat(40)[..]), ("bad.zip", b"nothing"), ("bad.tgz", b"\x1f\x8bnope")] {
            assert!(Temp::new(name, data).open().tree().is_err(), "{name}");
        }
        let mut z = zip(&[("a.txt", &b"hello hello".repeat(9), true, 0)]);
        z[38] ^= 0x55;   // inside the compressed contents: listed, but not opened with wrong bytes
        let a = Temp::new("crc.zip", &z);
        let a = (a.open(), a);
        assert_eq!(a.0.tree().unwrap().items.len(), 1);
        assert!(a.0.read_range("/a.txt", 0, 99).is_err());
    }
}
