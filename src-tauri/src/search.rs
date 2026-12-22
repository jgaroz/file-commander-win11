//! File search by name, content and filters.

use crate::model::*;
use crate::vfs;
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Params {
    pub root: String,
    /// Patterns separated by `;`, with `*` and `?`.
    pub pattern: String,
    pub regex: bool,
    pub content: String,
    pub case_sensitive: bool,
    /// "all", "files" or "dirs".
    pub kind: String,
    pub min_size: Option<u64>,
    pub max_size: Option<u64>,
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub recursive: bool,
    pub hidden: bool,
}

const MAX_RESULTS: usize = 5000;
const MAX_CONTENT: u64 = 50 * 1024 * 1024;

/// Turns `*.txt;report` into a regular expression.
pub fn name_matcher(pattern: &str, is_regex: bool) -> Res<Option<Regex>> {
    let source = if is_regex {
        pattern.to_string()
    } else {
        let parts: Vec<String> = pattern
            .split(';')
            .map(str::trim)
            .filter(|p| !p.is_empty() && *p != "*" && *p != "*.*")
            .map(|p| {
                let escaped = regex::escape(p).replace(r"\*", ".*").replace(r"\?", ".");
                // Without wildcards it matches any part of the name.
                if p.contains(['*', '?']) {
                    format!("^{escaped}$")
                } else {
                    escaped
                }
            })
            .collect();
        parts.join("|")
    };
    if source.is_empty() {
        return Ok(None);
    }
    RegexBuilder::new(&source)
        .case_insensitive(true)
        .build()
        .map(Some)
        .ctx(tr!("Invalid expression", "Expresión no válida"))
}

pub fn decode_text(data: &[u8]) -> (String, &'static str, bool) {
    if let Some((enc, bom)) = encoding_rs::Encoding::for_bom(data) {
        let (text, bad) = enc.decode_without_bom_handling(&data[bom..]);
        let name = if enc == encoding_rs::UTF_8 {
            "utf-8-bom"
        } else if enc == encoding_rs::UTF_16LE {
            "utf-16le"
        } else {
            "utf-16be"
        };
        return (text.into_owned(), name, bad);
    }
    match std::str::from_utf8(data) {
        Ok(s) => (s.to_string(), "utf-8", false),
        // A character cut at the end (truncated view) is still UTF-8.
        Err(e) if e.error_len().is_none() => (String::from_utf8_lossy(&data[..e.valid_up_to()]).into_owned(), "utf-8", false),
        Err(_) => {
            let (text, _) = encoding_rs::WINDOWS_1252.decode_without_bom_handling(data);
            (text.into_owned(), "windows-1252", false)
        }
    }
}

struct Limited(Vec<u8>, u64);

impl Write for Limited {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.0.len() as u64 + buf.len() as u64 > self.1 {
            return Err(io::Error::other("limit"));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn contains_text(e: &Entry, needle: &Regex) -> bool {
    if e.size > MAX_CONTENT {
        return false;
    }
    let Ok(loc) = Loc::parse(&e.path) else { return false };
    let mut buf = Limited(Vec::new(), MAX_CONTENT);
    if vfs::read_to(&loc, &mut buf).is_err() {
        return false;
    }
    needle.is_match(&decode_text(&buf.0).0)
}

pub struct Summary {
    pub found: usize,
    pub scanned: u64,
    pub truncated: bool,
}

/// `emit` receives batches of results and the folder being scanned.
pub fn run(p: &Params, cancel: &AtomicBool, emit: &mut dyn FnMut(Vec<Entry>, &str)) -> Res<Summary> {
    let names = name_matcher(&p.pattern, p.regex)?;
    let needle = if p.content.is_empty() {
        None
    } else {
        Some(
            RegexBuilder::new(&regex::escape(&p.content))
                .case_insensitive(!p.case_sensitive)
                .build()
                .ctx(tr!("Invalid text", "Texto no válido"))?,
        )
    };
    let root = Loc::parse(&p.root)?;
    let mut stack = vec![root.clone()];
    let mut batch = Vec::new();
    let mut summary = Summary {
        found: 0,
        scanned: 0,
        truncated: false,
    };
    let mut last = Instant::now();
    'walk: while let Some(dir) = stack.pop() {
        let entries = match vfs::list(&dir) {
            Ok(v) => v,
            Err(e) if dir == root => return Err(e),
            Err(_) => continue,
        };
        for e in entries {
            if cancel.load(Ordering::Relaxed) {
                break 'walk;
            }
            summary.scanned += 1;
            if !p.hidden && (e.hidden || e.system) {
                continue;
            }
            if e.is_dir && !e.is_link && p.recursive {
                if let Ok(l) = Loc::parse(&e.path) {
                    stack.push(l);
                }
            }
            let kind_ok = match p.kind.as_str() {
                "files" => !e.is_dir,
                "dirs" => e.is_dir,
                _ => true,
            };
            let size_filtered = p.min_size.is_some() || p.max_size.is_some() || needle.is_some();
            if !kind_ok
                || (size_filtered && e.is_dir)
                || names.as_ref().is_some_and(|r| !r.is_match(&e.name))
                || p.min_size.is_some_and(|m| e.size < m)
                || p.max_size.is_some_and(|m| e.size > m)
                || p.after.is_some_and(|t| e.modified < t)
                || p.before.is_some_and(|t| e.modified > t)
                || needle.as_ref().is_some_and(|n| !contains_text(&e, n))
            {
                continue;
            }
            batch.push(e);
            summary.found += 1;
            // Reading contents can take long: show each find as it comes.
            if last.elapsed().as_millis() > 150 {
                last = Instant::now();
                emit(std::mem::take(&mut batch), &dir.uri());
            }
            if summary.found >= MAX_RESULTS {
                summary.truncated = true;
                break 'walk;
            }
        }
        if last.elapsed().as_millis() > 150 {
            last = Instant::now();
            emit(std::mem::take(&mut batch), &dir.uri());
        }
    }
    emit(batch, "");
    Ok(summary)
}
