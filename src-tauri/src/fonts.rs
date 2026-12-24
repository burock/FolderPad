//! The fixed-width fonts installed on this computer, for the font picker.

use std::collections::BTreeSet;

/// Every basic Latin glyph we sample has the same width. The font's own "monospaced" flag isn't enough:
/// emoji fonts set it, and some coding fonts don't.
fn is_mono(data: &[u8], index: u32) -> bool {
    let Ok(face) = ttf_parser::Face::parse(data, index) else { return false };
    let mut widths = "iIlW0@.m".chars().map(|c| face.glyph_index(c).and_then(|g| face.glyph_hor_advance(g)));
    match widths.next().flatten() {
        Some(first) => first > 0 && widths.all(|w| w == Some(first)),
        None => false,
    }
}

/// Family names, sorted. Reads the font files, so it can take a moment on a computer with many fonts.
pub fn monospaced() -> Vec<String> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    let mut out = BTreeSet::new();
    for f in db.faces() {
        let Some((name, _)) = f.families.first() else { continue };
        // macOS keeps private system fonts under names that start with a dot.
        if name.starts_with('.') || f.style != fontdb::Style::Normal || out.contains(name) { continue; }
        if db.with_face_data(f.id, is_mono) == Some(true) { out.insert(name.clone()); }
    }
    let mut out: Vec<_> = out.into_iter().collect();
    out.sort_by_key(|n| n.to_lowercase());
    out
}
