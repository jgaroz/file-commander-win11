//! Basic operations on any location.

use crate::model::*;
use crate::{github, remote, zipfs};
use std::fs;
use std::io::{self, Read, Write};
use std::os::windows::fs::MetadataExt;
use std::path::Path;

const ATTR_OFFLINE: u32 = 0x1000;
const ATTR_RECALL: u32 = 0x40_0000;
const ATTR_READONLY: u32 = 0x1;
const ATTR_HIDDEN: u32 = 0x2;
const ATTR_SYSTEM: u32 = 0x4;
const ATTR_DIRECTORY: u32 = 0x10;

pub fn local_entry(path: &Path, name: String, md: &fs::Metadata) -> Entry {
    let attrs = md.file_attributes();
    let is_dir = attrs & ATTR_DIRECTORY != 0;
    Entry {
        name,
        path: path.to_string_lossy().into_owned(),
        size: if is_dir { 0 } else { md.len() },
        modified: md.modified().map(millis).unwrap_or(0),
        is_dir,
        hidden: attrs & ATTR_HIDDEN != 0,
        system: attrs & ATTR_SYSTEM != 0,
        readonly: attrs & ATTR_READONLY != 0,
        is_link: md.file_type().is_symlink(),
        offline: !is_dir && attrs & (ATTR_OFFLINE | ATTR_RECALL) != 0,
    }
}

pub fn list(loc: &Loc) -> Res<Vec<Entry>> {
    match loc {
        Loc::Local(dir) => {
            let rd = fs::read_dir(dir).ctx(tr!("Cannot open {}", "No se puede abrir {}", dir.display()))?;
            let mut out = Vec::new();
            for item in rd.flatten() {
                let name = item.file_name().to_string_lossy().into_owned();
                if let Ok(md) = item.metadata() {
                    out.push(local_entry(&item.path(), name, &md));
                }
            }
            Ok(out)
        }
        Loc::Zip { archive, inner } => zipfs::list(archive, inner),
        Loc::Remote { id, path } => remote::list(*id, path),
        Loc::Github { path } => github::list(path),
    }
}

pub fn stat(loc: &Loc) -> Res<Option<Entry>> {
    match loc {
        Loc::Local(p) => match fs::symlink_metadata(p) {
            Ok(md) => Ok(Some(local_entry(p, loc.name(), &md))),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", p.display())),
        },
        Loc::Zip { archive, inner } => zipfs::stat(archive, inner),
        Loc::Remote { id, path } => remote::stat(*id, path),
        Loc::Github { path } => github::stat(path),
    }
}

pub fn exists(loc: &Loc) -> Res<bool> {
    Ok(stat(loc)?.is_some())
}

/// Copies with a large buffer (SFTP is very slow with small blocks).
pub fn pipe(r: &mut dyn Read, w: &mut dyn Write) -> io::Result<u64> {
    let mut buf = vec![0u8; 256 * 1024];
    let mut total = 0;
    loop {
        let n = match r.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        w.write_all(&buf[..n])?;
        total += n as u64;
    }
    w.flush()?;
    Ok(total)
}

pub fn read_to(loc: &Loc, w: &mut dyn Write) -> Res<()> {
    match loc {
        Loc::Local(p) => {
            let mut f = fs::File::open(p).ctx(tr!("Cannot read {}", "No se puede leer {}", p.display()))?;
            pipe(&mut f, w).ctx(tr!("Error reading {}", "Error leyendo {}", p.display()))?;
            Ok(())
        }
        Loc::Zip { archive, inner } => zipfs::read_to(archive, inner, w),
        Loc::Remote { id, path } => remote::read_to(*id, path, w),
        Loc::Github { path } => github::read_to(path, w),
    }
}

/// Keeps the date of a file that was just written. Not every server allows it.
pub fn set_modified(loc: &Loc, ms: i64) {
    if let (Loc::Remote { id, path }, true) = (loc, ms > 0) {
        remote::set_modified(*id, path, ms);
    }
}

/// Creates or replaces a file. ZIPs are modified with `zipfs::rewrite`.
pub fn write_from(loc: &Loc, r: &mut dyn Read) -> Res<()> {
    match loc {
        Loc::Local(p) => {
            let mut f = fs::File::create(p).ctx(tr!("Cannot create {}", "No se puede crear {}", p.display()))?;
            pipe(r, &mut f).ctx(tr!("Error writing {}", "Error escribiendo {}", p.display()))?;
            Ok(())
        }
        Loc::Zip { .. } => Err(tr!(
            "Cannot write directly into a ZIP",
            "No se puede escribir directamente en un ZIP"
        )),
        Loc::Remote { id, path } => remote::write_from(*id, path, r),
        Loc::Github { path } => github::write_from(path, r),
    }
}

pub fn mkdir(loc: &Loc) -> Res<()> {
    match loc {
        Loc::Local(p) => fs::create_dir(p).ctx(tr!("Cannot create {}", "No se puede crear {}", p.display())),
        Loc::Zip { archive, inner } => zipfs::rewrite(
            archive,
            &zipfs::Change {
                add: vec![zipfs::Add::dir(inner.clone())],
                ..Default::default()
            },
            &mut |_| true,
        ),
        Loc::Remote { id, path } => remote::mkdir(*id, path),
        Loc::Github { path } => github::mkdir(path),
    }
}

pub fn clear_readonly(p: &Path) {
    if let Ok(md) = fs::symlink_metadata(p) {
        let mut perms = md.permissions();
        if perms.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = fs::set_permissions(p, perms);
        }
    }
}

/// Deletes a file or a link (never the link target).
pub fn remove_file(loc: &Loc) -> Res<()> {
    match loc {
        Loc::Local(p) => {
            clear_readonly(p);
            fs::remove_file(p).ctx(tr!("Cannot delete {}", "No se puede borrar {}", p.display()))
        }
        Loc::Zip { archive, inner } => zipfs::rewrite(
            archive,
            &zipfs::Change {
                remove: vec![inner.clone()],
                ..Default::default()
            },
            &mut |_| true,
        ),
        Loc::Remote { id, path } => remote::remove_file(*id, path),
        Loc::Github { path } => github::remove_file(path),
    }
}

/// Deletes a folder only if it is empty.
pub fn remove_empty_dir(loc: &Loc) -> Res<()> {
    match loc {
        Loc::Local(p) => {
            clear_readonly(p);
            fs::remove_dir(p).ctx(tr!("Cannot delete {}", "No se puede borrar {}", p.display()))
        }
        Loc::Zip { .. } => remove_file(loc),
        Loc::Remote { id, path } => remote::remove_dir(*id, path),
        Loc::Github { path } => github::remove_dir(path),
    }
}

/// Replaces `dest` with the temporary file `tmp` (same directory).
pub fn replace(tmp: &Loc, dest: &Loc) -> Res<()> {
    match (tmp, dest) {
        (Loc::Local(t), Loc::Local(d)) => {
            clear_readonly(d);
            fs::rename(t, d).ctx(tr!("Cannot write {}", "No se puede escribir {}", d.display()))
        }
        (Loc::Remote { id, path: t }, Loc::Remote { path: d, .. }) => remote::replace(*id, t, d),
        _ => Err(tr!("Operation not supported", "Operación no soportada")),
    }
}
