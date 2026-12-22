//! Files from a ZIP, a server or GitHub opened with a Windows program. The program
//! works on a temporary copy; when it saves, the copy can be put back in its place.

use crate::model::*;
use crate::{ops, vfs, win};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

type Version = (u64, i64);

struct Copy {
    original: Loc,
    /// The copy and the original, as they were when they were last the same.
    copy: Version,
    source: Option<Version>,
}

static COPIES: LazyLock<Mutex<HashMap<PathBuf, Copy>>> = LazyLock::new(Default::default);

fn copies() -> MutexGuard<'static, HashMap<PathBuf, Copy>> {
    COPIES.lock().unwrap_or_else(|e| e.into_inner())
}

fn folder() -> PathBuf {
    std::env::temp_dir().join("Commander")
}

fn version(loc: &Loc) -> Option<Version> {
    vfs::stat(loc).ok().flatten().map(|e| (e.size, e.modified))
}

/// Makes the temporary copy, without opening it.
fn extract(loc: &Loc) -> Res<PathBuf> {
    let name = loc.name();
    check_name(&name)?;
    let cannot = || tr!("Cannot create the temporary file", "No se puede crear el temporal");
    let stamp = millis(SystemTime::now());
    let dir = (0..)
        .map(|n| folder().join(format!("{stamp}-{n}")))
        .find(|d| !d.exists())
        .expect("a free name");
    fs::create_dir_all(&dir).ctx(cannot())?;
    let target = dir.join(name);
    let source = version(loc);
    let mut f = fs::File::create(&target).ctx(cannot())?;
    vfs::read_to(loc, &mut f)?;
    drop(f);
    if let Loc::Zip { archive, .. } = loc {
        win::copy_zone(archive, &target);
    }
    let copy = Copy {
        original: loc.clone(),
        copy: version(&Loc::Local(target.clone())).unwrap_or_default(),
        source,
    };
    copies().insert(target.clone(), copy);
    Ok(target)
}

pub fn open(loc: &Loc) -> Res<()> {
    win::open(&extract(loc)?)
}

#[derive(Serialize)]
pub struct Changed {
    /// The temporary copy, which identifies the edit.
    pub copy: String,
    pub name: String,
    pub original: String,
    /// The original has changed too since it was opened.
    pub conflict: bool,
}

/// Copies saved by another program since the last time.
pub fn changed() -> Vec<Changed> {
    let found: Vec<(PathBuf, Loc, Option<Version>)> = copies()
        .iter()
        .filter(|(path, c)| {
            // Still being written, or replaced at this very moment: next time.
            version(&Loc::Local(path.to_path_buf())).is_some_and(|v| v != c.copy) && fs::File::open(path).is_ok()
        })
        .map(|(path, c)| (path.clone(), c.original.clone(), c.source))
        .collect();
    found
        .into_iter()
        .map(|(path, original, source)| Changed {
            copy: path.to_string_lossy().into_owned(),
            name: original.name(),
            conflict: version(&original) != source,
            original: original.uri(),
        })
        .collect()
}

/// Puts a changed copy in the place of the original.
pub fn save(copy: &str) -> Res<()> {
    let path = Path::new(copy);
    let original = copies()
        .get(path)
        .map(|c| c.original.clone())
        .ok_or_else(|| tr!("No longer exists: {copy}", "Ya no existe: {copy}"))?;
    let now = version(&Loc::Local(path.to_path_buf()));
    let data = fs::read(path).ctx(tr!("Cannot read {copy}", "No se puede leer {copy}"))?;
    ops::save_bytes(&original.uri(), &data)?;
    let source = version(&original);
    if let Some(c) = copies().get_mut(path) {
        c.copy = now.unwrap_or(c.copy);
        c.source = source;
    }
    Ok(())
}

/// Leaves the original alone until the copy changes again.
pub fn ignore(copy: &str) {
    let path = Path::new(copy);
    let now = version(&Loc::Local(path.to_path_buf()));
    if let (Some(c), Some(now)) = (copies().get_mut(path), now) {
        c.copy = now;
    }
}

/// Removes the copies of past weeks. They are kept for a while because a program
/// may still have them open, or hold changes that were never put back.
pub fn clean() {
    let old = SystemTime::now() - Duration::from_secs(14 * 24 * 3600);
    for e in fs::read_dir(folder()).into_iter().flatten().flatten() {
        if last_change(&e.path()).is_some_and(|t| t < old) {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// The latest date of a folder and its files. Saving a file again does not change
/// the date of the folder. `None` if any of them is unknown.
fn last_change(dir: &Path) -> Option<SystemTime> {
    let mut latest = fs::metadata(dir).ok()?.modified().ok()?;
    for e in fs::read_dir(dir).ok()? {
        latest = latest.max(e.ok()?.metadata().ok()?.modified().ok()?);
    }
    Some(latest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_copy_goes_back_into_the_zip() {
        let dir = std::env::temp_dir().join(format!("cmdr-edits-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let zip = Loc::Zip {
            archive: dir.join("a.zip"),
            inner: String::new(),
        };
        ops::new_file(&zip.uri(), "note.txt").unwrap();
        let inner = zip.child("note.txt");
        let copy = extract(&inner).unwrap();
        let id = copy.to_string_lossy().into_owned();
        let mine = || changed().into_iter().find(|c| c.copy == id);
        assert!(mine().is_none());

        fs::write(&copy, "written by another program").unwrap();
        let found = mine().unwrap();
        assert!(!found.conflict && found.name == "note.txt");
        save(&id).unwrap();
        assert!(mine().is_none());
        let mut out = Vec::new();
        vfs::read_to(&inner, &mut out).unwrap();
        assert_eq!(out, b"written by another program");

        // The original changes on its own: saving again must warn.
        ops::save_bytes(&inner.uri(), b"other").unwrap();
        fs::write(&copy, "second version").unwrap();
        assert!(mine().unwrap().conflict);
        ignore(&id);
        assert!(mine().is_none());
        fs::remove_dir_all(copy.parent().unwrap()).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_copy_saved_recently_is_not_old() {
        let dir = std::env::temp_dir().join(format!("commander-test-last-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = fs::File::create(dir.join("letter.txt")).unwrap();
        let saved = SystemTime::now() + Duration::from_secs(3600);
        file.set_modified(saved).unwrap();
        assert_eq!(last_change(&dir).map(millis), Some(millis(saved)));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(last_change(&dir), None);
    }
}
