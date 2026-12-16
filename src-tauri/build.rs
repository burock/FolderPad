use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    if !out.status.success() { return None; }
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Stamps the build with a version that changes on every commit:
/// `<major>.<minor>.<commit count>` plus the short commit hash, shown in Help › About.
/// CI can set FOLDERPAD_BUILD / FOLDERPAD_COMMIT; otherwise they come from git.
fn main() {
    for v in ["FOLDERPAD_BUILD", "FOLDERPAD_COMMIT"] {
        println!("cargo:rerun-if-env-changed={v}");
    }
    // Re-run after a commit or checkout so local builds pick up the new number.
    for p in ["../.git/HEAD", "../.git/logs/HEAD", "../.git/index"] {
        if std::path::Path::new(p).exists() { println!("cargo:rerun-if-changed={p}"); }
    }
    let count = std::env::var("FOLDERPAD_BUILD").ok().filter(|s| !s.is_empty())
        .or_else(|| git(&["rev-list", "--count", "HEAD"]))
        .unwrap_or_else(|| "0".into());
    let mut commit = std::env::var("FOLDERPAD_COMMIT").ok().filter(|s| !s.is_empty())
        .or_else(|| git(&["rev-parse", "--short=7", "HEAD"]))
        .unwrap_or_else(|| "dev".into());
    commit.truncate(7);
    if git(&["status", "--porcelain", "--untracked-files=no"]).is_some() && std::env::var("FOLDERPAD_COMMIT").is_err() {
        commit.push_str("-modified");
    }
    let major = std::env::var("CARGO_PKG_VERSION_MAJOR").unwrap();
    let minor = std::env::var("CARGO_PKG_VERSION_MINOR").unwrap();
    println!("cargo:rustc-env=FOLDERPAD_VERSION={major}.{minor}.{count}");
    println!("cargo:rustc-env=FOLDERPAD_COMMIT={commit}");
    tauri_build::build()
}
