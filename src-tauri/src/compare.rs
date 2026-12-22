//! Folder comparison: marks what exists on one side only or differs, and lists
//! the differences of two whole trees for the synchronization.

use crate::model::*;
use crate::vfs;
use quick_hash::Hasher;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    pub content: bool,
    pub recursive: bool,
}

#[derive(Serialize, Default)]
pub struct Comparison {
    pub left: Vec<String>,
    pub right: Vec<String>,
}

/// How the two versions of an item relate to each other.
#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum State {
    LeftOnly,
    RightOnly,
    NewerLeft,
    NewerRight,
    /// Different, with no way of telling which one is newer.
    Different,
    /// A file on one side and a folder on the other.
    Mismatch,
    /// The folder could not be read.
    Unreadable,
    Same,
}

/// One difference between two trees. A folder that exists on one side only is a
/// single difference, whatever it contains.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Difference {
    /// Path from the compared folders, with `/`.
    pub relative: String,
    pub state: State,
    pub left: Option<Entry>,
    pub right: Option<Entry>,
    /// The folder of the item on each side, which exists on both.
    pub left_dir: String,
    pub right_dir: String,
}

#[derive(Serialize, Default)]
pub struct Differences {
    pub items: Vec<Difference>,
    pub same: u64,
    pub truncated: bool,
}

const MAX_DIFFERENCES: usize = 20_000;

/// Fast (non-cryptographic) hash to compare contents without loading them into memory.
mod quick_hash {
    pub struct Hasher(pub u64, pub u64);
    impl Hasher {
        pub fn new() -> Self {
            Hasher(0xcbf29ce484222325, 0x100000001b3)
        }
        pub fn update(&mut self, data: &[u8]) {
            for &b in data {
                self.0 = (self.0 ^ b as u64).wrapping_mul(0x100000001b3);
                self.1 = self.1.rotate_left(5).wrapping_add(b as u64).wrapping_mul(0x9e3779b97f4a7c15);
            }
        }
    }
}

struct HashSink<'a>(Hasher, &'a AtomicBool);

impl Write for HashSink<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.1.load(Ordering::Relaxed) {
            return Err(io::Error::other("cancelled"));
        }
        self.0.update(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn digest(e: &Entry, cancel: &AtomicBool) -> Res<(u64, u64)> {
    let mut sink = HashSink(Hasher::new(), cancel);
    vfs::read_to(&Loc::parse(&e.path)?, &mut sink)?;
    Ok((sink.0 .0, sink.0 .1))
}

fn stop(cancel: &AtomicBool) -> Res<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(tr!("Comparison cancelled", "Comparación cancelada"));
    }
    Ok(())
}

/// Compares two files, or tells that they are two folders (`Same`).
fn relate(l: &Entry, r: &Entry, o: Options, cancel: &AtomicBool) -> Res<State> {
    if l.is_dir != r.is_dir {
        return Ok(State::Mismatch);
    }
    if l.is_dir {
        return Ok(State::Same);
    }
    // FAT and ZIP store times with a 2-second resolution.
    // Some places (GitHub) give no dates: then only the contents can differ.
    let dated = l.modified > 0 && r.modified > 0;
    let newer_left = dated && l.modified > r.modified + 2000;
    let newer_right = dated && r.modified > l.modified + 2000;
    let changed = if o.content {
        l.size != r.size || digest(l, cancel)? != digest(r, cancel)?
    } else {
        l.size != r.size || newer_left || newer_right
    };
    Ok(match (changed, newer_left, newer_right) {
        (false, ..) => State::Same,
        (_, true, _) => State::NewerLeft,
        (_, _, true) => State::NewerRight,
        _ => State::Different,
    })
}

/// Items of both folders, paired by name as Windows does, ignoring case.
type Pairs = Vec<(Option<Entry>, Option<Entry>)>;

fn pairs(left: &Loc, right: &Loc) -> Res<Pairs> {
    let mut others: HashMap<String, Vec<Entry>> = HashMap::new();
    for e in vfs::list(right)? {
        others.entry(e.name.to_lowercase()).or_default().push(e);
    }
    let mut out: Pairs = Vec::new();
    for l in vfs::list(left)? {
        // Where case matters there may be several candidates: the exact one wins.
        let r = others.get_mut(&l.name.to_lowercase()).and_then(|list| {
            let i = list.iter().position(|e| e.name == l.name).unwrap_or(0);
            (i < list.len()).then(|| list.remove(i))
        });
        out.push((Some(l), r));
    }
    out.extend(others.into_values().flatten().map(|r| (None, Some(r))));
    Ok(out)
}

/// Names to mark on each side.
pub fn compare(left: &Loc, right: &Loc, o: Options, cancel: &AtomicBool) -> Res<Comparison> {
    let mut out = Comparison::default();
    for (l, r) in pairs(left, right)? {
        stop(cancel)?;
        let (mark_left, mark_right) = match (&l, &r) {
            (Some(l), Some(r)) => match relate(l, r, o, cancel)? {
                State::Same if l.is_dir && o.recursive && !l.is_link && !r.is_link => {
                    let inner = compare(&Loc::parse(&l.path)?, &Loc::parse(&r.path)?, o, cancel)?;
                    (!inner.left.is_empty(), !inner.right.is_empty())
                }
                State::Same => (false, false),
                State::NewerLeft => (true, false),
                State::NewerRight => (false, true),
                _ => (true, true),
            },
            (l, r) => (l.is_some(), r.is_some()),
        };
        out.left.extend(l.filter(|_| mark_left).map(|e| e.name));
        out.right.extend(r.filter(|_| mark_right).map(|e| e.name));
    }
    Ok(out)
}

/// Every difference between two trees. `on_folder` receives each folder read.
pub fn differences(
    left: &Loc,
    right: &Loc,
    o: Options,
    cancel: &AtomicBool,
    on_folder: &mut dyn FnMut(&str),
) -> Res<Differences> {
    let mut out = Differences::default();
    let mut stack = vec![(left.clone(), right.clone(), String::new())];
    while let Some((left, right, base)) = stack.pop() {
        stop(cancel)?;
        on_folder(&base);
        let found = match pairs(&left, &right) {
            Ok(found) => found,
            Err(e) if base.is_empty() => return Err(e),
            // One unreadable folder does not spoil the rest, but it is shown.
            Err(_) => {
                out.items.push(Difference {
                    relative: base,
                    state: State::Unreadable,
                    left: None,
                    right: None,
                    left_dir: left.uri(),
                    right_dir: right.uri(),
                });
                continue;
            }
        };
        for (l, r) in found {
            stop(cancel)?;
            let name = l.as_ref().or(r.as_ref()).map(|e| e.name.as_str()).unwrap_or_default();
            let relative = join_inner(&base, name);
            let state = match (&l, &r) {
                (Some(l), Some(r)) => relate(l, r, o, cancel)?,
                (Some(_), None) => State::LeftOnly,
                _ => State::RightOnly,
            };
            if state == State::Same {
                if let (Some(l), Some(r)) = (&l, &r) {
                    if l.is_dir && o.recursive && !l.is_link && !r.is_link {
                        stack.push((Loc::parse(&l.path)?, Loc::parse(&r.path)?, relative));
                    } else {
                        out.same += 1;
                    }
                }
                continue;
            }
            if out.items.len() >= MAX_DIFFERENCES {
                out.truncated = true;
                return Ok(out);
            }
            out.items.push(Difference {
                relative,
                state,
                left: l,
                right: r,
                left_dir: left.uri(),
                right_dir: right.uri(),
            });
        }
    }
    out.items.sort_by_cached_key(|d| d.relative.to_lowercase());
    Ok(out)
}
