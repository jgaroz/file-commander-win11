//! Copy, move and delete engine, with progress, cancellation and conflicts.

use crate::model::*;
use crate::{github, remote, vfs, win, zipfs};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: u32,
    pub phase: &'static str,
    pub current: String,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub done_files: u64,
    pub total_files: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub id: u32,
    pub name: String,
    pub dest: String,
    pub source_size: u64,
    pub source_modified: i64,
    pub dest_size: u64,
    pub dest_modified: i64,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Overwrite,
    Newer,
    Skip,
    Rename,
    Cancel,
}

#[derive(Deserialize, Clone, Copy)]
pub struct Answer {
    pub action: Action,
    pub all: bool,
}

pub trait Ui {
    fn progress(&mut self, p: &Progress);
    fn conflict(&mut self, c: &Conflict) -> Answer;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub errors: Vec<String>,
    pub cancelled: bool,
}

struct Run<'a> {
    ui: &'a mut dyn Ui,
    cancel: Arc<AtomicBool>,
    p: Progress,
    last: Instant,
    policy: Option<Action>,
    errors: Vec<String>,
    /// Pending deletions inside ZIPs (applied together at the end).
    zip_removals: HashMap<PathBuf, Vec<String>>,
}

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_name(ext: &str) -> String {
    let n = TEMP_SEQ.fetch_add(1, Ordering::SeqCst);
    format!("~cmdr-{}-{n}.{ext}", std::process::id())
}

/// Local temporary file that deletes itself.
struct TempFile(PathBuf);

impl TempFile {
    fn new() -> Self {
        TempFile(std::env::temp_dir().join(temp_name("tmp")))
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = vfs::remove_file(&Loc::Local(self.0.clone()));
    }
}

struct Tracked<'a, 'b, T> {
    inner: T,
    run: &'a mut Run<'b>,
}

impl<T: Write> Write for Tracked<'_, '_, T> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        if !self.run.add_bytes(n as u64) {
            return Err(io::Error::other("cancelled"));
        }
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl<T: Read> Read for Tracked<'_, '_, T> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if !self.run.add_bytes(n as u64) {
            return Err(io::Error::other("cancelled"));
        }
        Ok(n)
    }
}

/// Stages a download that will be written elsewhere: it can be cancelled, but it
/// does not count as progress, because the same bytes are written again later.
struct Staged<'a, 'b> {
    file: fs::File,
    run: &'a mut Run<'b>,
}

impl Write for Staged<'_, '_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if !self.run.add_bytes(0) {
            return Err(io::Error::other("cancelled"));
        }
        self.file.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn plain(p: &Path) -> String {
    p.to_string_lossy().trim_end_matches('\\').to_lowercase()
}

fn canonical_key(p: &Path) -> String {
    let full = match (p.parent(), p.file_name()) {
        (Some(dir), Some(name)) => fs::canonicalize(dir)
            .map(|d| d.join(name))
            .unwrap_or_else(|_| p.to_path_buf()),
        _ => p.to_path_buf(),
    };
    plain(&full)
}

/// Comparable key to tell whether two locations are the same or one contains the other.
fn key(loc: &Loc) -> (String, String) {
    match loc {
        Loc::Local(p) => ("local".into(), canonical_key(p).replace('\\', "/")),
        Loc::Zip { archive, inner } => (format!("zip:{}", canonical_key(archive)), inner.to_lowercase()),
        Loc::Remote { id, path } => (format!("remote:{id}"), path.trim_end_matches('/').to_string()),
        Loc::Github { path } => {
            // GitHub ignores case in repository names, git does not ignore it in paths.
            let (repo, inner) = github::split(path);
            (
                "github".into(),
                join_inner(&repo.to_lowercase(), inner).trim_end_matches('/').to_string(),
            )
        }
    }
}

fn same_place(a: &Loc, b: &Loc) -> bool {
    if key(a) == key(b) {
        return true;
    }
    match (a, b) {
        (Loc::Local(a), Loc::Local(b)) => win::same_file(a, b),
        _ => false,
    }
}

fn inside(dir: &Loc, root: &Loc) -> bool {
    let (ds, mut d) = key(dir);
    // `dir` may be a link that leads inside `root`.
    if let Loc::Local(p) = dir {
        if let Ok(real) = fs::canonicalize(p) {
            d = plain(&real).replace('\\', "/");
        }
    }
    let (rs, r) = key(root);
    if ds == rs {
        return d == r || d.starts_with(&format!("{r}/")) || (r.is_empty() && !d.is_empty());
    }
    // Adding to a ZIP the folder that contains it (or the ZIP itself).
    if let (Loc::Zip { archive, .. }, Loc::Local(_)) = (dir, root) {
        let a = key(&Loc::Local(archive.clone())).1;
        return a == r || a.starts_with(&format!("{r}/"));
    }
    false
}

/// First free name of the form "name (2).ext".
pub fn unique_name(name: &str, is_dir: bool, taken: &dyn Fn(&str) -> bool) -> String {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && !is_dir => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..)
        .map(|n| format!("{stem} ({n}){ext}"))
        .find(|c| !taken(c))
        .expect("a free name")
}

fn skip_link(src: &Loc, e: &Entry) -> bool {
    e.is_link && (e.is_dir || matches!(src, Loc::Local(_) | Loc::Github { .. }))
}

fn is_repository(loc: &Loc) -> bool {
    matches!(loc, Loc::Github { path } if github::is_repository(path))
}

impl<'a> Run<'a> {
    fn new(id: u32, ui: &'a mut dyn Ui, cancel: Arc<AtomicBool>) -> Self {
        Run {
            ui,
            cancel,
            p: Progress {
                id,
                phase: "preparing",
                current: String::new(),
                done_bytes: 0,
                total_bytes: 0,
                done_files: 0,
                total_files: 0,
            },
            last: Instant::now(),
            policy: None,
            errors: Vec::new(),
            zip_removals: HashMap::new(),
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn report(&mut self, force: bool) {
        if force || self.last.elapsed().as_millis() >= 80 {
            self.last = Instant::now();
            self.ui.progress(&self.p);
        }
    }

    fn add_bytes(&mut self, n: u64) -> bool {
        self.p.done_bytes += n;
        self.report(false);
        !self.cancelled()
    }

    fn fail(&mut self, message: String) {
        if !self.cancelled() {
            self.errors.push(message);
        }
    }

    fn scan(&mut self, loc: &Loc, e: &Entry) {
        if self.cancelled() || skip_link(loc, e) {
            return;
        }
        if !e.is_dir {
            self.p.total_files += 1;
            self.p.total_bytes += e.size;
            return;
        }
        if let Ok(children) = vfs::list(loc) {
            for c in children {
                if let Ok(child) = Loc::parse(&c.path) {
                    self.scan(&child, &c);
                }
            }
        }
        self.report(false);
    }

    /// Decides what to do with an existing file. `None` = skip.
    fn resolve(&mut self, src: &Entry, dest: &Entry, name: &str, taken: &dyn Fn(&str) -> bool) -> Option<String> {
        let action = match self.policy {
            Some(a) => a,
            None => {
                let answer = self.ui.conflict(&Conflict {
                    id: self.p.id,
                    name: name.to_string(),
                    dest: dest.path.clone(),
                    source_size: src.size,
                    source_modified: src.modified,
                    dest_size: dest.size,
                    dest_modified: dest.modified,
                });
                if answer.all && answer.action != Action::Cancel {
                    self.policy = Some(answer.action);
                }
                answer.action
            }
        };
        match action {
            Action::Overwrite => Some(name.to_string()),
            Action::Newer => (dest.modified > 0 && src.modified > dest.modified + 1999).then(|| name.to_string()),
            Action::Skip => None,
            Action::Rename => Some(unique_name(name, false, taken)),
            Action::Cancel => {
                self.cancel.store(true, Ordering::SeqCst);
                None
            }
        }
    }

    fn transfer(&mut self, src: &Loc, e: &Entry, dest: &Loc) -> Res<()> {
        // Each upload to GitHub is one atomic commit; a temporary file would add more.
        if matches!(dest, Loc::Github { .. }) {
            let start = self.p.done_bytes;
            self.transfer_into(src, e, dest)?;
            self.p.done_bytes = start + e.size;
            return Ok(());
        }
        let parent = dest.parent().ok_or_else(|| tr!("Invalid destination", "Destino no válido"))?;
        let tmp = parent.child(&temp_name("part"));
        let start = self.p.done_bytes;
        let result = self.transfer_into(src, e, &tmp).and_then(|_| {
            vfs::set_modified(&tmp, e.modified);
            vfs::replace(&tmp, dest)
        });
        if result.is_err() {
            let _ = vfs::remove_file(&tmp);
        } else {
            self.p.done_bytes = start + e.size;
        }
        result
    }

    fn transfer_into(&mut self, src: &Loc, e: &Entry, tmp: &Loc) -> Res<()> {
        match (src, tmp) {
            (Loc::Local(s), Loc::Local(t)) => {
                let start = self.p.done_bytes;
                win::copy_file(s, t, &mut |done| {
                    self.p.done_bytes = start + done;
                    self.report(false);
                    !self.cancelled()
                })
                .ctx(tr!("Cannot copy {}", "No se puede copiar {}", s.display()))
            }
            (_, Loc::Local(t)) => {
                let file = fs::File::create(t).ctx(tr!("Cannot create {}", "No se puede crear {}", t.display()))?;
                let mut w = Tracked { inner: file, run: self };
                vfs::read_to(src, &mut w)?;
                if let Loc::Zip { archive, .. } = src {
                    win::copy_zone(archive, t);
                }
                if let Some(time) = from_millis(e.modified) {
                    let _ = w.inner.set_modified(time);
                }
                Ok(())
            }
            (Loc::Local(s), Loc::Remote { .. } | Loc::Github { .. }) => {
                let file = fs::File::open(s).ctx(tr!("Cannot read {}", "No se puede leer {}", s.display()))?;
                vfs::write_from(tmp, &mut Tracked { inner: file, run: self })
            }
            _ => {
                // Between ZIPs/servers the data goes through a local temporary file.
                let local = self.stage(src)?;
                let file = fs::File::open(&local.0).ctx(tr!("Cannot read the temporary file", "No se puede leer el temporal"))?;
                vfs::write_from(tmp, &mut Tracked { inner: file, run: self })
            }
        }
    }

    fn stage(&mut self, src: &Loc) -> Res<TempFile> {
        let tmp = TempFile::new();
        let file = fs::File::create(&tmp.0).ctx(tr!("Cannot create the temporary file", "No se puede crear el temporal"))?;
        vfs::read_to(src, &mut Staged { file, run: self })?;
        Ok(tmp)
    }

    /// Move without copying data. `Ok(false)` if it must copy and delete.
    fn try_rename(&mut self, src: &Loc, dest: &Loc) -> Res<bool> {
        match (src, dest) {
            (Loc::Local(s), Loc::Local(d)) => {
                // Reaching this with an existing destination means the user chose to overwrite.
                if d.is_file() {
                    vfs::clear_readonly(d);
                }
                match fs::rename(s, d) {
                    Ok(()) => Ok(true),
                    // ERROR_NOT_SAME_DEVICE
                    Err(e) if e.raw_os_error() == Some(17) => Ok(false),
                    Err(e) => Err(tr!("Cannot move {}: {e}", "No se puede mover {}: {e}", s.display())),
                }
            }
            (Loc::Remote { id: a, path: s }, Loc::Remote { id: b, path: d }) if a == b => {
                Ok(remote::stat(*a, d)?.is_none() && remote::rename(*a, s, d).is_ok())
            }
            (Loc::Github { path: s }, Loc::Github { path: d }) if github::split(s).0.eq_ignore_ascii_case(github::split(d).0) => {
                let done = github::rename(s, d, &mut |file| {
                    self.p.current = file.to_string();
                    self.report(false);
                    !self.cancelled()
                })?;
                // Cancelled half way: what is left stays in the source and nothing
                // else must happen (the message is not shown).
                if done {
                    Ok(true)
                } else {
                    Err("cancelled".into())
                }
            }
            _ => Ok(false),
        }
    }

    fn remove_source(&mut self, src: &Loc, is_dir: bool) -> bool {
        if let Loc::Zip { archive, inner } = src {
            self.zip_removals.entry(archive.clone()).or_default().push(inner.clone());
            return true;
        }
        let r = if is_dir {
            vfs::remove_empty_dir(src)
        } else {
            vfs::remove_file(src)
        };
        match r {
            Ok(()) => true,
            Err(e) => {
                self.fail(e);
                false
            }
        }
    }

    /// Copies or moves one item. Returns `true` if it completed entirely.
    fn item(&mut self, src: &Loc, e: &Entry, dest_dir: &Loc, name: &str, mv: bool) -> bool {
        if self.cancelled() {
            return false;
        }
        match self.try_item(src, e, dest_dir, name, mv) {
            Ok(done) => done,
            Err(msg) => {
                self.fail(msg);
                false
            }
        }
    }

    fn try_item(&mut self, src: &Loc, e: &Entry, dest_dir: &Loc, name: &str, mv: bool) -> Res<bool> {
        if !matches!(src, Loc::Local(_)) && matches!(dest_dir, Loc::Local(_)) {
            check_name(name)?;
        }
        let mut name = name.to_string();
        let mut dest = dest_dir.child(&name);
        let mut existing = vfs::stat(&dest)?;
        self.p.current = e.name.clone();
        self.report(false);

        if existing.is_some() && same_place(src, &dest) {
            if mv {
                return Ok(false);
            }
            name = unique_name(&name, e.is_dir, &|n| vfs::exists(&dest_dir.child(n)).unwrap_or(true));
            dest = dest_dir.child(&name);
            existing = None;
        }

        if e.is_dir {
            if existing.as_ref().is_some_and(|x| !x.is_dir) {
                return Err(tr!(
                    "“{name}”: a file with that name already exists",
                    "«{name}»: ya existe un archivo con ese nombre"
                ));
            }
            if mv && existing.is_none() && self.try_rename(src, &dest)? {
                return Ok(true);
            }
            if e.is_link {
                return Err(tr!(
                    "“{}” is a link to another folder: skipped",
                    "«{}» es un enlace a otra carpeta: se omite",
                    e.name
                ));
            }
            if existing.is_none() {
                vfs::mkdir(&dest)?;
            }
            let mut all = true;
            for child in vfs::list(src)? {
                let loc = Loc::parse(&child.path)?;
                all &= self.item(&loc, &child, &dest, &child.name, mv);
            }
            if mv && all {
                all = self.remove_source(src, true);
            }
            return Ok(all);
        }

        if let Some(x) = &existing {
            if x.is_dir {
                return Err(tr!(
                    "“{name}”: a folder with that name already exists",
                    "«{name}»: ya existe una carpeta con ese nombre"
                ));
            }
            let taken = |n: &str| vfs::exists(&dest_dir.child(n)).unwrap_or(true);
            match self.resolve(e, x, &name, &taken) {
                Some(n) => dest = dest_dir.child(&n),
                None => {
                    self.p.done_bytes += e.size;
                    self.p.done_files += 1;
                    return Ok(false);
                }
            }
        }
        if mv && self.try_rename(src, &dest)? {
            self.p.done_bytes += e.size;
            self.p.done_files += 1;
            return Ok(true);
        }
        if skip_link(src, e) {
            return Err(tr!(
                "“{}” is a symbolic link: skipped",
                "«{}» es un enlace simbólico: se omite",
                e.name
            ));
        }
        self.transfer(src, e, &dest)?;
        self.p.done_files += 1;
        Ok(if mv { self.remove_source(src, false) } else { true })
    }

    /// Destination inside a ZIP: prepare everything, then rewrite it once.
    fn add_to_zip(&mut self, sources: &[Placed], archive: &Path, mv: bool) -> Res<()> {
        let items = if archive.exists() {
            Some(zipfs::items(archive)?)
        } else {
            None
        };
        let mut existing: HashMap<String, (String, Entry)> = HashMap::new();
        for it in items.iter().flat_map(|v| v.iter()) {
            let entry = Entry {
                name: it.path.clone(),
                path: format!("zip:{}|{}", archive.display(), it.path),
                size: it.size,
                modified: it.modified,
                is_dir: it.is_dir,
                ..Default::default()
            };
            existing.insert(it.path.to_lowercase(), (it.path.clone(), entry));
            let mut up = it.path.as_str();
            while let Some((parent, _)) = up.rsplit_once('/') {
                up = parent;
                existing.entry(up.to_lowercase()).or_insert_with(|| {
                    (
                        up.to_string(),
                        Entry {
                            is_dir: true,
                            ..Default::default()
                        },
                    )
                });
            }
        }
        let mut plan = ZipPlan {
            existing,
            change: Default::default(),
            temps: Vec::new(),
            taken: HashSet::new(),
            moved: Vec::new(),
        };
        for item in sources {
            let Loc::Zip { inner, .. } = &item.dir else { continue };
            // Onto itself: moving has nothing to do and copying needs another name.
            let mut name = item.name.clone();
            if same_place(&item.source, &item.dir.child(&name)) {
                if mv {
                    continue;
                }
                name = unique_name(&name, item.entry.is_dir, &|n| {
                    plan.existing.contains_key(&join_inner(inner, n).to_lowercase())
                });
            }
            self.zip_add(&mut plan, &item.source, &item.entry, inner, &name, mv);
        }
        if self.cancelled() || (plan.change.add.is_empty() && plan.change.remove.is_empty()) {
            return Ok(());
        }
        self.p.phase = "compressing";
        self.p.done_bytes = 0;
        self.report(true);
        zipfs::rewrite(archive, &plan.change, &mut |n| self.add_bytes(n))?;
        if mv {
            // Files first, then folders from the inside out (insertion order).
            for (loc, is_dir) in plan.moved {
                self.remove_source(&loc, is_dir);
            }
        }
        Ok(())
    }

    fn zip_add(&mut self, plan: &mut ZipPlan, src: &Loc, e: &Entry, dir: &str, name: &str, mv: bool) -> bool {
        if self.cancelled() {
            return false;
        }
        match self.try_zip_add(plan, src, e, dir, name, mv) {
            Ok(v) => v,
            Err(msg) => {
                self.fail(msg);
                false
            }
        }
    }

    fn try_zip_add(&mut self, plan: &mut ZipPlan, src: &Loc, e: &Entry, dir: &str, name: &str, mv: bool) -> Res<bool> {
        check_name(name)?;
        if skip_link(src, e) {
            return Err(tr!("“{}” is a link: skipped", "«{}» es un enlace: se omite", e.name));
        }
        let mut target = join_inner(dir, name);
        self.p.current = e.name.clone();
        self.report(false);
        if e.is_dir {
            match plan.existing.get(&target.to_lowercase()) {
                Some((_, x)) if !x.is_dir => {
                    return Err(tr!(
                        "“{name}”: a file with that name already exists",
                        "«{name}»: ya existe un archivo con ese nombre"
                    ))
                }
                Some((real, _)) => target = real.clone(),
                None => plan.change.add.push(zipfs::Add {
                    inner: target.clone(),
                    source: None,
                    modified: e.modified,
                }),
            }
            let mut all = true;
            for child in vfs::list(src)? {
                let loc = Loc::parse(&child.path)?;
                all &= self.zip_add(plan, &loc, &child, &target, &child.name, mv);
            }
            if all {
                plan.moved.push((src.clone(), true));
            }
            return Ok(all);
        }
        if let Some((real, x)) = plan.existing.get(&target.to_lowercase()).cloned() {
            if x.is_dir {
                return Err(tr!(
                    "“{name}”: a folder with that name already exists",
                    "«{name}»: ya existe una carpeta con ese nombre"
                ));
            }
            let taken = |n: &str| plan.existing.contains_key(&join_inner(dir, n).to_lowercase());
            match self.resolve(e, &x, name, &taken) {
                Some(n) if n == name => plan.change.remove.push(real),
                Some(n) => target = join_inner(dir, &n),
                None => return Ok(false),
            }
        }
        if !plan.taken.insert(target.to_lowercase()) {
            return Err(tr!(
                "“{name}”: two items have the same name",
                "«{name}»: hay dos elementos con el mismo nombre"
            ));
        }
        let source = match src {
            Loc::Local(p) => p.clone(),
            _ => {
                let tmp = self.stage(src)?;
                let path = tmp.0.clone();
                plan.temps.push(tmp);
                path
            }
        };
        plan.change.add.push(zipfs::Add {
            inner: target,
            source: Some(source),
            modified: e.modified,
        });
        plan.moved.push((src.clone(), false));
        self.p.done_files += 1;
        Ok(true)
    }

    /// Copies or moves each item to its place.
    fn place(&mut self, items: &[Placed], mv: bool) {
        let (zipped, plain): (Vec<_>, Vec<_>) = items.iter().cloned().partition(|i| matches!(i.dir, Loc::Zip { .. }));
        for i in &plain {
            self.item(&i.source, &i.entry, &i.dir, &i.name, mv);
        }
        // All of them go into the same ZIP: the open one.
        if let Some(Loc::Zip { archive, .. }) = zipped.first().map(|i| i.dir.clone()) {
            if let Err(e) = self.add_to_zip(&zipped, &archive, mv) {
                self.fail(e);
            }
        }
    }

    fn remove_all(&mut self, items: &[(Loc, Entry)], permanent: bool) {
        let mut zips: HashMap<PathBuf, Vec<String>> = HashMap::new();
        for (loc, e) in items {
            if self.cancelled() {
                break;
            }
            self.p.current = e.name.clone();
            self.report(false);
            if is_repository(loc) {
                self.fail(github::repository_protected());
                continue;
            }
            match loc {
                Loc::Zip { archive, inner } => zips.entry(archive.clone()).or_default().push(inner.clone()),
                Loc::Local(p) if !permanent => match trash::delete(p) {
                    Ok(()) => self.p.done_files += 1,
                    Err(err) => self.fail(tr!(
                        "“{}” could not be sent to the Recycle Bin and was left in place (Shift+F8 deletes it permanently): {err}",
                        "«{}» no se ha podido enviar a la papelera y sigue en su sitio (con Shift+F8 se borra definitivamente): {err}",
                        e.name
                    )),
                },
                _ => self.erase(loc, e),
            }
        }
        for (archive, remove_tree) in zips {
            if self.cancelled() {
                break;
            }
            let change = zipfs::Change {
                remove_tree,
                ..Default::default()
            };
            if let Err(e) = zipfs::rewrite(&archive, &change, &mut |_| true) {
                self.fail(e);
            }
        }
    }

    fn flush_zip_removals(&mut self) {
        for (archive, remove) in std::mem::take(&mut self.zip_removals) {
            let change = zipfs::Change {
                remove,
                ..Default::default()
            };
            if let Err(e) = zipfs::rewrite(&archive, &change, &mut |_| true) {
                self.errors.push(e);
            }
        }
    }

    fn finish(mut self) -> Outcome {
        self.flush_zip_removals();
        if self.cancelled() {
            github::discard_pending();
        } else if let Err(e) = github::flush() {
            self.errors.push(e);
        }
        self.report(true);
        Outcome {
            cancelled: self.cancelled(),
            errors: self.errors,
        }
    }

    /// Permanent delete; links are never followed.
    fn erase(&mut self, loc: &Loc, e: &Entry) {
        if self.cancelled() {
            return;
        }
        self.p.current = e.name.clone();
        self.report(false);
        let result = if e.is_dir && !e.is_link {
            match vfs::list(loc) {
                Ok(children) => {
                    for c in children {
                        match Loc::parse(&c.path) {
                            Ok(child) => self.erase(&child, &c),
                            Err(e) => self.fail(e),
                        }
                    }
                    if self.cancelled() {
                        return;
                    }
                    vfs::remove_empty_dir(loc)
                }
                Err(e) => Err(e),
            }
        } else if e.is_dir && matches!(loc, Loc::Local(_)) {
            vfs::remove_empty_dir(loc)
        } else {
            vfs::remove_file(loc)
        };
        match result {
            Ok(()) => self.p.done_files += 1,
            Err(e) => self.fail(e),
        }
    }
}

/// Something to copy or move, with the folder and the name it will have.
#[derive(Clone)]
struct Placed {
    source: Loc,
    entry: Entry,
    dir: Loc,
    name: String,
}

struct ZipPlan {
    /// lowercase path -> (real path, data)
    existing: HashMap<String, (String, Entry)>,
    change: zipfs::Change,
    temps: Vec<TempFile>,
    taken: HashSet<String>,
    moved: Vec<(Loc, bool)>,
}

fn load_sources(run: &mut Run, sources: &[String]) -> Vec<(Loc, Entry)> {
    let mut out = Vec::new();
    for uri in sources {
        let found = Loc::parse(uri).and_then(|loc| {
            vfs::stat(&loc)?
                .map(|e| (loc, e))
                .ok_or_else(|| tr!("No longer exists: {uri}", "Ya no existe: {uri}"))
        });
        match found {
            Ok(x) => out.push(x),
            Err(e) => run.fail(e),
        }
    }
    out
}

/// Copies or moves `sources` into the folder `dest`. With `name`, the only
/// source gets that name there.
pub fn copy(
    id: u32,
    sources: &[String],
    dest: &str,
    name: Option<&str>,
    mv: bool,
    ui: &mut dyn Ui,
    cancel: Arc<AtomicBool>,
) -> Outcome {
    let mut run = Run::new(id, ui, cancel);
    let dest = match Loc::parse(dest).and_then(|d| name.map_or(Ok(()), check_name).map(|_| d)) {
        Ok(d) => d,
        Err(e) => {
            run.fail(e);
            return run.finish();
        }
    };
    let mut items = load_sources(&mut run, sources);
    if mv && items.iter().any(|(loc, _)| is_repository(loc)) {
        run.fail(github::repository_protected());
        items.retain(|(loc, _)| !is_repository(loc));
    }
    items.retain(|(loc, e)| {
        let bad = e.is_dir && inside(&dest, loc) || !e.is_dir && matches!(&dest, Loc::Zip { .. }) && inside(&dest, loc);
        if bad {
            run.errors.push(tr!(
                "Cannot copy “{}” into itself",
                "No se puede copiar «{}» dentro de sí mismo",
                e.name
            ));
        }
        !bad
    });
    run.report(true);
    for (loc, e) in &items {
        run.scan(loc, e);
    }
    run.p.phase = if mv { "moving" } else { "copying" };
    run.report(true);
    let name = name.filter(|_| items.len() == 1);
    let placed: Vec<Placed> = items
        .into_iter()
        .map(|(source, entry)| Placed {
            name: name.unwrap_or(&entry.name).to_string(),
            source,
            entry,
            dir: dest.clone(),
        })
        .collect();
    run.place(&placed, mv);
    run.finish()
}

pub fn delete(id: u32, sources: &[String], permanent: bool, ui: &mut dyn Ui, cancel: Arc<AtomicBool>) -> Outcome {
    let mut run = Run::new(id, ui, cancel);
    run.p.phase = "deleting";
    let items = load_sources(&mut run, sources);
    run.p.total_files = items.len() as u64;
    run.report(true);
    run.remove_all(&items, permanent);
    run.finish()
}

/// What a comparison showed about an item, to notice if it changed since.
#[derive(Deserialize, Clone, Copy)]
pub struct Seen {
    pub size: u64,
    pub modified: i64,
}

/// One line of a synchronization, as the user approved it.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SyncAction {
    Copy {
        source: String,
        dir: String,
        name: String,
        /// The version that will be overwritten, if there is one.
        target: Option<Seen>,
    },
    Delete {
        path: String,
        seen: Seen,
        permanent: bool,
    },
}

/// Carries out a synchronization. Anything that no longer is as the user saw it
/// is left alone and reported.
pub fn sync(id: u32, actions: &[SyncAction], ui: &mut dyn Ui, cancel: Arc<AtomicBool>) -> Outcome {
    let mut run = Run::new(id, ui, cancel);
    // The user has already seen what gets overwritten.
    run.policy = Some(Action::Overwrite);
    run.report(true);
    let changed = |name: &str| {
        tr!(
            "“{name}” has changed since the comparison: skipped",
            "«{name}» ha cambiado desde la comparación: se omite"
        )
    };
    let same = |e: &Option<Entry>, seen: &Option<Seen>| match (e, seen) {
        (None, None) => true,
        (Some(e), Some(s)) => e.is_dir || (e.size == s.size && e.modified == s.modified),
        _ => false,
    };
    let mut copies = Vec::new();
    let mut removals: [Vec<(Loc, Entry)>; 2] = Default::default();
    for action in actions {
        if run.cancelled() {
            break;
        }
        let checked = (|| match action {
            SyncAction::Copy {
                source,
                dir,
                name,
                target,
            } => {
                check_name(name)?;
                let (source, dir) = (Loc::parse(source)?, Loc::parse(dir)?);
                if !same(&vfs::stat(&dir.child(name))?, target) {
                    return Err(changed(name));
                }
                let entry = vfs::stat(&source)?.ok_or_else(|| changed(name))?;
                copies.push(Placed {
                    source,
                    entry,
                    dir,
                    name: name.clone(),
                });
                Ok(())
            }
            SyncAction::Delete { path, seen, permanent } => {
                let loc = Loc::parse(path)?;
                let entry = vfs::stat(&loc)?;
                if !same(&entry, &Some(*seen)) {
                    return Err(changed(&loc.name()));
                }
                removals[*permanent as usize].extend(entry.map(|e| (loc, e)));
                Ok(())
            }
        })();
        if let Err(e) = checked {
            run.fail(e);
        }
    }
    for i in &copies {
        run.scan(&i.source, &i.entry);
    }
    run.p.total_files += (removals[0].len() + removals[1].len()) as u64;
    run.p.phase = "copying";
    run.report(true);
    run.place(&copies, false);
    run.p.phase = "deleting";
    let [recycled, erased] = removals;
    run.remove_all(&recycled, false);
    run.remove_all(&erased, true);
    run.finish()
}

/// Extracts an archive other than ZIP (7z, RAR, TAR…) with the `tar` included in
/// Windows. It is extracted next to the destination first, so that
/// conflicts are asked about and nothing is left half done.
pub fn unpack(id: u32, archive: &str, dest: &str, ui: &mut dyn Ui, cancel: Arc<AtomicBool>) -> Outcome {
    let mut run = Run::new(id, ui, cancel);
    run.p.phase = "extracting";
    if let Err(e) = run.unpack(archive, dest) {
        run.fail(e);
    }
    run.finish()
}

impl Run<'_> {
    fn unpack(&mut self, archive: &str, dest: &str) -> Res<()> {
        let (archive, dest) = (Loc::parse(archive)?, Loc::parse(dest)?);
        self.p.current = archive.name();
        self.report(true);
        let staged;
        let file = match &archive {
            Loc::Local(p) => p.clone(),
            other => {
                staged = self.stage(other)?;
                staged.0.clone()
            }
        };
        let near = match &dest {
            Loc::Local(d) => d.clone(),
            _ => std::env::temp_dir(),
        };
        let work = near.join(temp_name("dir"));
        fs::create_dir(&work).ctx(tr!("Cannot create {}", "No se puede crear {}", work.display()))?;
        let result = self.run_tar(&file, &work).and_then(|_| {
            mark_tree(&file, &work);
            let items: Vec<Placed> = vfs::list(&Loc::Local(work.clone()))?
                .into_iter()
                .map(|entry| Placed {
                    source: Loc::Local(work.join(&entry.name)),
                    name: entry.name.clone(),
                    entry,
                    dir: dest.clone(),
                })
                .collect();
            self.p.phase = "moving";
            self.place(&items, true);
            Ok(())
        });
        remove_tree(&work);
        result
    }

    fn run_tar(&mut self, file: &Path, work: &Path) -> Res<()> {
        let system = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let mut child = Command::new(PathBuf::from(system).join(r"System32\tar.exe"))
            .arg("-xf")
            .arg(file)
            .arg("-C")
            .arg(work)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn()
            .ctx(tr!("Cannot start tar.exe", "No se puede iniciar tar.exe"))?;
        let mut messages = child.stderr.take();
        let reader = std::thread::spawn(move || {
            let mut text = Vec::new();
            if let Some(m) = messages.as_mut() {
                let _ = m.read_to_end(&mut text);
            }
            String::from_utf8_lossy(&text).trim().to_string()
        });
        loop {
            match child.try_wait().ctx("tar.exe")? {
                Some(status) => {
                    let text = reader.join().unwrap_or_default();
                    return if status.success() {
                        Ok(())
                    } else {
                        Err(tr!(
                            "The archive cannot be extracted (damaged or password protected?): {text}",
                            "No se puede extraer el archivo comprimido (¿dañado o con contraseña?): {text}"
                        ))
                    };
                }
                None if self.cancelled() => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("cancelled".into());
                }
                None => std::thread::sleep(std::time::Duration::from_millis(50)),
            }
            self.report(false);
        }
    }
}

/// Passes the "downloaded from the Internet" mark on to what was extracted.
fn mark_tree(archive: &Path, dir: &Path) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        match e.file_type() {
            Ok(t) if t.is_dir() => mark_tree(archive, &e.path()),
            Ok(t) if t.is_file() => win::copy_zone(archive, &e.path()),
            _ => {}
        }
    }
}

/// Removes a working folder of our own, read-only files included.
fn remove_tree(dir: &Path) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        match e.file_type() {
            Ok(t) if t.is_dir() => remove_tree(&e.path()),
            _ => {
                let _ = vfs::remove_file(&Loc::Local(e.path()));
            }
        }
    }
    let _ = vfs::remove_empty_dir(&Loc::Local(dir.to_path_buf()));
}

/// Renames an item without moving it to another folder.
pub fn rename(uri: &str, new_name: &str) -> Res<String> {
    check_name(new_name)?;
    let loc = Loc::parse(uri)?;
    if is_repository(&loc) {
        return Err(github::repository_protected());
    }
    let parent = loc.parent().ok_or_else(|| tr!("Cannot rename", "No se puede renombrar"))?;
    let old = loc.name();
    let dest = match &loc {
        Loc::Zip { archive, .. } => Loc::Zip {
            archive: archive.clone(),
            inner: String::new(),
        },
        _ => parent.clone(),
    };
    let dest = match (&loc, dest) {
        (Loc::Zip { inner, .. }, Loc::Zip { archive, .. }) => {
            let dir = inner.rsplit_once('/').map(|(a, _)| a).unwrap_or("");
            Loc::Zip {
                archive,
                inner: join_inner(dir, new_name),
            }
        }
        (_, parent) => parent.child(new_name),
    };
    if old == new_name {
        return Ok(dest.uri());
    }
    // Git keeps names that differ only in case apart.
    let case_only = !matches!(loc, Loc::Github { .. }) && old.to_lowercase() == new_name.to_lowercase();
    if !case_only && vfs::exists(&dest)? {
        return Err(tr!("“{new_name}” already exists", "Ya existe «{new_name}»"));
    }
    match (&loc, &dest) {
        (Loc::Local(a), Loc::Local(b)) => fs::rename(a, b).ctx(tr!("Cannot rename", "No se puede renombrar"))?,
        (Loc::Zip { archive, inner }, Loc::Zip { inner: to, .. }) => {
            let change = zipfs::Change {
                rename: vec![(inner.clone(), to.clone())],
                ..Default::default()
            };
            zipfs::rewrite(archive, &change, &mut |_| true)?
        }
        (Loc::Remote { id, path: a }, Loc::Remote { path: b, .. }) => remote::rename(*id, a, b)?,
        (Loc::Github { path: a }, Loc::Github { path: b }) => {
            github::rename(a, b, &mut |_| true)?;
        }
        _ => return Err(tr!("Cannot rename", "No se puede renombrar")),
    }
    Ok(dest.uri())
}

#[derive(Deserialize)]
pub struct NewName {
    pub path: String,
    pub name: String,
}

#[derive(Serialize)]
pub struct Renamed {
    /// Where the item is now.
    pub path: String,
    pub error: Option<String>,
}

/// Renames several items of one folder. The new name of one may be the current
/// name of another (`a`→`b`, `b`→`a`): those wait for their turn, or step aside.
pub fn rename_many(items: &[NewName]) -> Vec<Renamed> {
    let lower = |uri: &str| Loc::parse(uri).map(|l| l.name().to_lowercase()).unwrap_or_default();
    let mut out: Vec<Renamed> = items
        .iter()
        .map(|i| Renamed {
            path: i.path.clone(),
            error: None,
        })
        .collect();
    let mut waiting: Vec<usize> = (0..items.len()).collect();
    while !waiting.is_empty() {
        let before = waiting.len();
        let mut i = 0;
        while i < waiting.len() {
            let n = waiting[i];
            let target = items[n].name.to_lowercase();
            if waiting.iter().any(|&other| other != n && lower(&out[other].path) == target) {
                i += 1;
                continue;
            }
            waiting.remove(i);
            match rename(&out[n].path, &items[n].name) {
                Ok(path) => out[n].path = path,
                Err(e) => {
                    out[n].error = Some(e);
                    // It had stepped aside: give it its name back.
                    if out[n].path != items[n].path {
                        let original = Loc::parse(&items[n].path).map(|l| l.name()).unwrap_or_default();
                        if let Ok(path) = rename(&out[n].path, &original) {
                            out[n].path = path;
                        }
                    }
                }
            }
        }
        if waiting.len() == before {
            // They wait for each other: move one out of the way.
            let n = waiting[0];
            match rename(&out[n].path, &temp_name("name")) {
                Ok(path) => out[n].path = path,
                Err(e) => {
                    out[n].error = Some(e);
                    waiting.remove(0);
                }
            }
        }
    }
    out
}

/// Creates a folder and the ones above it that are missing.
pub fn ensure_dir(uri: &str) -> Res<()> {
    let loc = Loc::parse(uri)?;
    let mut missing = Vec::new();
    let mut at = loc.clone();
    loop {
        match vfs::stat(&at)? {
            Some(e) if e.is_dir => break,
            Some(e) => return Err(tr!("“{}” is not a folder", "«{}» no es una carpeta", e.name)),
            None => {
                let up = at.parent();
                missing.push(at);
                at = up.ok_or_else(|| tr!("Invalid path: {uri}", "Ruta no válida: {uri}"))?;
            }
        }
    }
    for dir in missing.iter().rev() {
        check_name(&dir.name())?;
        vfs::mkdir(dir)?;
    }
    github::flush()
}

/// Creates a folder (accepts `a\b\c`).
pub fn make_dir(dir: &str, name: &str) -> Res<String> {
    let parts: Vec<&str> = name.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return Err(tr!("Enter a name", "Indica un nombre"));
    }
    for p in &parts {
        check_name(p)?;
    }
    let mut loc = Loc::parse(dir)?;
    let mut first = None;
    for (i, part) in parts.iter().enumerate() {
        loc = loc.child(part);
        first.get_or_insert_with(|| loc.uri());
        match vfs::stat(&loc)? {
            Some(e) if e.is_dir && i + 1 < parts.len() => continue,
            Some(_) => return Err(tr!("“{part}” already exists", "Ya existe «{part}»")),
            None => vfs::mkdir(&loc)?,
        }
    }
    github::flush()?;
    Ok(first.unwrap_or_default())
}

pub fn new_file(dir: &str, name: &str) -> Res<String> {
    check_name(name)?;
    let loc = Loc::parse(dir)?.child(name);
    if vfs::exists(&loc)? {
        return Err(tr!("“{name}” already exists", "Ya existe «{name}»"));
    }
    match &loc {
        Loc::Local(p) => {
            fs::File::create_new(p).ctx(tr!("Cannot create", "No se puede crear"))?;
        }
        Loc::Zip { archive, inner } => {
            let tmp = TempFile::new();
            fs::File::create(&tmp.0).ctx(tr!("Cannot create the temporary file", "No se puede crear el temporal"))?;
            let change = zipfs::Change {
                add: vec![zipfs::Add {
                    inner: inner.clone(),
                    source: Some(tmp.0.clone()),
                    modified: 0,
                }],
                ..Default::default()
            };
            zipfs::rewrite(archive, &change, &mut |_| true)?;
        }
        Loc::Remote { .. } | Loc::Github { .. } => vfs::write_from(&loc, &mut io::empty())?,
    }
    Ok(loc.uri())
}

/// Saves the edited contents of a file.
pub fn save_bytes(uri: &str, data: &[u8]) -> Res<()> {
    let loc = Loc::parse(uri)?;
    let cannot = || tr!("Cannot save {uri}", "No se puede guardar {uri}");
    match &loc {
        Loc::Local(p) => {
            // Through a link, the file it leads to is the one that changes.
            let p = match fs::symlink_metadata(p) {
                Ok(md) if md.file_type().is_symlink() => fs::canonicalize(p).ctx(cannot())?,
                _ => p.clone(),
            };
            let near = p
                .parent()
                .ok_or_else(|| tr!("Invalid path", "Ruta no válida"))?
                .join(temp_name("part"));
            if let Err(e) = fs::write(&near, data) {
                let _ = fs::remove_file(&near);
                return Err(e).ctx(cannot());
            }
            let r = win::replace_file(&p, &near).ctx(cannot());
            if r.is_err() {
                if !p.exists() {
                    return Err(tr!(
                        "The contents are safe in {}, but the file could not be replaced",
                        "El contenido está a salvo en {}, pero no se ha podido sustituir el archivo",
                        near.display()
                    ));
                }
                let _ = fs::remove_file(&near);
            }
            r
        }
        Loc::Zip { archive, inner } => {
            let tmp = TempFile::new();
            fs::write(&tmp.0, data).ctx(cannot())?;
            let change = zipfs::Change {
                add: vec![zipfs::Add {
                    inner: inner.clone(),
                    source: Some(tmp.0.clone()),
                    modified: 0,
                }],
                ..Default::default()
            };
            zipfs::rewrite(archive, &change, &mut |_| true)
        }
        Loc::Remote { id, path } => {
            let target = Loc::Remote {
                id: *id,
                path: remote::real_path(*id, path),
            };
            let tmp = target
                .parent()
                .ok_or_else(|| tr!("Invalid path", "Ruta no válida"))?
                .child(&temp_name("part"));
            let r = vfs::write_from(&tmp, &mut &data[..]).and_then(|_| vfs::replace(&tmp, &target));
            if r.is_err() {
                let _ = vfs::remove_file(&tmp);
            }
            r
        }
        Loc::Github { .. } => vfs::write_from(&loc, &mut &data[..]),
    }
}

#[derive(Serialize, Default, Clone, Copy, PartialEq, Debug)]
pub struct Measure {
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
}

/// Adds up what a folder contains, without following links. Stops when cancelled.
pub fn measure(loc: &Loc, cancel: &AtomicBool) -> Measure {
    let mut total = Measure::default();
    for c in vfs::list(loc).unwrap_or_default() {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        if !c.is_dir {
            total.files += 1;
            total.size += c.size;
            continue;
        }
        total.dirs += 1;
        if let (false, Ok(l)) = (c.is_link, Loc::parse(&c.path)) {
            let inner = measure(&l, cancel);
            total.size += inner.size;
            total.files += inner.files;
            total.dirs += inner.dirs;
        }
    }
    total
}

#[cfg(test)]
#[path = "ops_tests.rs"]
mod tests;
