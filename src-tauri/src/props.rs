//! Properties of files and folders: dates, attributes, checksums, and the
//! signature that tells whether the contents of a folder have changed.

use crate::model::*;
use crate::{vfs, win};
use serde::Serialize;
use sha2::Digest;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    pub entry: Entry,
    /// Only on this computer; 0 if unknown.
    pub created: i64,
    pub accessed: i64,
    /// Where a link leads.
    pub target: Option<String>,
    pub can_change: bool,
}

pub fn details(uri: &str) -> Res<Details> {
    let loc = Loc::parse(uri)?;
    let entry = vfs::stat(&loc)?.ok_or_else(|| tr!("No longer exists: {uri}", "Ya no existe: {uri}"))?;
    let mut out = Details {
        entry,
        created: 0,
        accessed: 0,
        target: None,
        can_change: false,
    };
    if let Loc::Local(p) = &loc {
        let md = fs::symlink_metadata(p).ctx(p.display())?;
        out.created = md.created().map(millis).unwrap_or(0);
        out.accessed = md.accessed().map(millis).unwrap_or(0);
        out.target = fs::read_link(p).ok().map(|t| t.to_string_lossy().into_owned());
        out.can_change = true;
    }
    Ok(out)
}

pub fn set_attributes(uri: &str, readonly: bool, hidden: bool) -> Res<()> {
    match Loc::parse(uri)? {
        Loc::Local(p) => {
            win::set_attributes(&p, readonly, hidden).ctx(tr!("Cannot change {}", "No se puede cambiar {}", p.display()))
        }
        _ => Err(tr!("Operation not supported", "Operación no soportada")),
    }
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Checksums {
    pub md5: String,
    pub sha1: String,
    pub sha256: String,
}

struct Digests<'a> {
    md5: md5::Context,
    sha1: sha1::Sha1,
    sha256: sha2::Sha256,
    cancel: &'a AtomicBool,
}

impl Write for Digests<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(io::Error::other("cancelled"));
        }
        self.md5.consume(buf);
        self.sha1.update(buf);
        self.sha256.update(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn checksums(uri: &str, cancel: &AtomicBool) -> Res<Checksums> {
    let mut d = Digests {
        md5: md5::Context::new(),
        sha1: Digest::new(),
        sha256: Digest::new(),
        cancel,
    };
    vfs::read_to(&Loc::parse(uri)?, &mut d)?;
    let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    Ok(Checksums {
        md5: hex(&d.md5.finalize().0),
        sha1: hex(&d.sha1.finalize()),
        sha256: hex(&d.sha256.finalize()),
    })
}

/// Changes whenever something in the folder is created, removed or modified. It is
/// asked for every few seconds instead of watching the folder, because an open
/// watch would stop Windows from renaming or removing the folders above it.
pub fn stamp(uri: &str) -> Res<String> {
    let loc = Loc::parse(uri)?;
    match &loc {
        Loc::Zip { .. } => Ok(stamp_of(&loc, &[])),
        _ => Ok(stamp_of(&loc, &vfs::list(&loc)?)),
    }
}

/// The signature of a folder whose `entries` are already known.
pub fn stamp_of(loc: &Loc, entries: &[Entry]) -> String {
    let mut h = DefaultHasher::new();
    let mut add = |e: &Entry| (&e.name, e.size, e.modified, e.is_dir, e.hidden, e.readonly).hash(&mut h);
    match loc {
        // A ZIP changes as a whole.
        Loc::Zip { archive, .. } => {
            if let Ok(Some(e)) = vfs::stat(&Loc::Local(archive.clone())) {
                add(&e);
            }
        }
        _ => entries.iter().for_each(add),
    }
    format!("{:x}", h.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksums_and_folder_signature() {
        let dir = std::env::temp_dir().join(format!("cmdr-props-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("abc.txt");
        fs::write(&file, "abc").unwrap();
        let uri = file.to_string_lossy();
        let sums = checksums(&uri, &AtomicBool::new(false)).unwrap();
        assert_eq!(sums.md5, "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(sums.sha1, "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            sums.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(checksums(&uri, &AtomicBool::new(true)).is_err());

        let folder = dir.to_string_lossy();
        let before = stamp(&folder).unwrap();
        assert_eq!(before, stamp(&folder).unwrap());
        set_attributes(&uri, true, true).unwrap();
        let entry = details(&uri).unwrap().entry;
        assert!(entry.readonly && entry.hidden);
        assert_ne!(before, stamp(&folder).unwrap());
        set_attributes(&uri, false, false).unwrap();
        assert_eq!(before, stamp(&folder).unwrap());
        fs::remove_dir_all(&dir).unwrap();
    }
}
