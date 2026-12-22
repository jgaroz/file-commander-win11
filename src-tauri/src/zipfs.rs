//! ZIP files are presented as folders. Every change rewrites the archive into
//! a temporary file and swaps it in at the end, so the original is never corrupted.

use crate::model::*;
use crate::vfs::pipe;
use chrono::{Datelike, TimeZone, Timelike};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};

#[derive(Clone, Debug)]
pub struct Item {
    /// Clean path inside the ZIP, using `/`, without a trailing slash.
    pub path: String,
    pub index: usize,
    pub size: u64,
    pub modified: i64,
    pub is_dir: bool,
}

type Archive = ZipArchive<BufReader<File>>;

struct Cache {
    key: (PathBuf, u64, Option<SystemTime>),
    archive: Archive,
    items: Arc<Vec<Item>>,
}

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);
/// Every change reads the archive, writes a new one and swaps it: two at once would lose one.
static REWRITING: Mutex<()> = Mutex::new(());

/// Rejects names that try to escape the ZIP (`..`, drive letters, etc.).
pub fn clean_name(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.split(['/', '\\']).filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() || !parts.iter().all(|p| safe_name(p)) {
        return None;
    }
    Some(parts.join("/"))
}

fn from_zip_time(d: Option<DateTime>) -> i64 {
    d.and_then(|d| {
        chrono::Local
            .with_ymd_and_hms(
                d.year() as i32,
                d.month() as u32,
                d.day() as u32,
                d.hour() as u32,
                d.minute() as u32,
                d.second() as u32,
            )
            .earliest()
    })
    .map(|t| t.timestamp_millis())
    .unwrap_or(0)
}

fn to_zip_time(ms: i64) -> DateTime {
    let t = chrono::Local
        .timestamp_millis_opt(ms)
        .earliest()
        .filter(|_| ms > 0)
        .unwrap_or_else(chrono::Local::now);
    DateTime::from_date_and_time(
        t.year().clamp(1980, 2107) as u16,
        t.month() as u8,
        t.day() as u8,
        t.hour() as u8,
        t.minute() as u8,
        t.second() as u8,
    )
    .unwrap_or_default()
}

fn open_archive(path: &Path) -> Res<Archive> {
    let f = File::open(path).ctx(tr!("Cannot open {}", "No se puede abrir {}", path.display()))?;
    ZipArchive::new(BufReader::new(f)).ctx(tr!("Invalid ZIP: {}", "ZIP no válido: {}", path.display()))
}

fn scan(archive: &mut Archive) -> Res<Vec<Item>> {
    let mut items = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        let f = archive.by_index_raw(i).ctx(tr!("Damaged ZIP", "ZIP dañado"))?;
        if let Some(path) = clean_name(f.name()) {
            items.push(Item {
                path,
                index: i,
                size: f.size(),
                modified: from_zip_time(f.last_modified()),
                is_dir: f.is_dir() || f.name().ends_with('\\'),
            });
        }
    }
    Ok(items)
}

fn with_cache<T>(path: &Path, f: impl FnOnce(&mut Cache) -> Res<T>) -> Res<T> {
    let md = fs::metadata(path).ctx(tr!("Cannot open {}", "No se puede abrir {}", path.display()))?;
    let key = (path.to_path_buf(), md.len(), md.modified().ok());
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if guard.as_ref().map(|c| c.key != key).unwrap_or(true) {
        *guard = None;
        let mut archive = open_archive(path)?;
        let items = Arc::new(scan(&mut archive)?);
        *guard = Some(Cache { key, archive, items });
    }
    f(guard.as_mut().expect("cache"))
}

fn forget() {
    *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub fn items(path: &Path) -> Res<Arc<Vec<Item>>> {
    with_cache(path, |c| Ok(c.items.clone()))
}

fn entry(archive: &Path, path: &str, size: u64, modified: i64, is_dir: bool) -> Entry {
    let loc = Loc::Zip {
        archive: archive.to_path_buf(),
        inner: path.to_string(),
    };
    Entry {
        name: loc.name(),
        path: loc.uri(),
        size: if is_dir { 0 } else { size },
        modified,
        is_dir,
        ..Default::default()
    }
}

pub fn list(archive: &Path, inner: &str) -> Res<Vec<Entry>> {
    let items = items(archive)?;
    let prefix = if inner.is_empty() {
        String::new()
    } else {
        format!("{inner}/")
    };
    let mut out: BTreeMap<String, Entry> = BTreeMap::new();
    let mut found = inner.is_empty();
    for it in items.iter() {
        if it.path == inner {
            found = found || it.is_dir;
            continue;
        }
        let Some(rest) = it.path.strip_prefix(&prefix) else { continue };
        found = true;
        match rest.split_once('/') {
            // Implicit folder: the ZIP only stores its files.
            Some((dir, _)) => {
                let full = format!("{prefix}{dir}");
                out.entry(dir.to_string())
                    .or_insert_with(|| entry(archive, &full, 0, it.modified, true));
            }
            None => {
                out.insert(rest.to_string(), entry(archive, &it.path, it.size, it.modified, it.is_dir));
            }
        }
    }
    if !found {
        return Err(tr!(
            "There is no folder “{inner}” inside the ZIP",
            "No existe la carpeta «{inner}» dentro del ZIP"
        ));
    }
    Ok(out.into_values().collect())
}

pub fn stat(archive: &Path, inner: &str) -> Res<Option<Entry>> {
    if !archive.exists() {
        return Ok(None);
    }
    if inner.is_empty() {
        return Ok(Some(entry(archive, "", 0, 0, true)));
    }
    let items = items(archive)?;
    if let Some(it) = items.iter().rev().find(|i| i.path == inner) {
        return Ok(Some(entry(archive, &it.path, it.size, it.modified, it.is_dir)));
    }
    let prefix = format!("{inner}/");
    Ok(items
        .iter()
        .find(|i| i.path.starts_with(&prefix))
        .map(|i| entry(archive, inner, 0, i.modified, true)))
}

pub fn read_to(archive: &Path, inner: &str, w: &mut dyn Write) -> Res<()> {
    with_cache(archive, |c| {
        let index = c
            .items
            .iter()
            .rev()
            .find(|i| i.path == inner && !i.is_dir)
            .map(|i| i.index)
            .ok_or_else(|| tr!("There is no “{inner}” in the ZIP", "No existe «{inner}» en el ZIP"))?;
        let mut f = c.archive.by_index(index).ctx(tr!(
            "Cannot extract “{inner}” (password protected?)",
            "No se puede extraer «{inner}» (¿protegido con contraseña?)"
        ))?;
        pipe(&mut f, w).ctx(tr!("Error extracting “{inner}”", "Error extrayendo «{inner}»"))?;
        Ok(())
    })
}

pub struct Add {
    pub inner: String,
    /// `None` = folder.
    pub source: Option<PathBuf>,
    pub modified: i64,
}

impl Add {
    pub fn dir(inner: String) -> Self {
        Add {
            inner,
            source: None,
            modified: 0,
        }
    }
}

#[derive(Default)]
pub struct Change {
    /// Exact entries to remove.
    pub remove: Vec<String>,
    /// Entries to remove together with all their contents.
    pub remove_tree: Vec<String>,
    /// (current path, new path); also applies to the contents.
    pub rename: Vec<(String, String)>,
    pub add: Vec<Add>,
}

struct Counting<'a> {
    inner: File,
    on: &'a mut dyn FnMut(u64) -> bool,
}

impl Read for Counting<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if !(self.on)(n as u64) {
            return Err(io::Error::other("cancelled"));
        }
        Ok(n)
    }
}

fn under(path: &str, root: &str) -> bool {
    path == root || path.strip_prefix(root).is_some_and(|r| r.starts_with('/'))
}

/// Applies the changes, creating the ZIP if missing. `on_bytes` receives the bytes
/// read from the added files and returns `false` to cancel.
pub fn rewrite(path: &Path, change: &Change, on_bytes: &mut dyn FnMut(u64) -> bool) -> Res<()> {
    let _one_at_a_time = REWRITING.lock().unwrap_or_else(|e| e.into_inner());
    forget();
    let dir = path.parent().ok_or_else(|| tr!("Invalid ZIP path", "Ruta ZIP no válida"))?;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    let tmp = dir.join(format!("~cmdr-{}-{n}.ziptmp", std::process::id()));
    let result = write_new(path, &tmp, change, on_bytes);
    forget();
    match result {
        Ok(()) => fs::rename(&tmp, path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            tr!("Cannot update {}: {e}", "No se puede actualizar {}: {e}", path.display())
        }),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn write_new(path: &Path, tmp: &Path, change: &Change, on_bytes: &mut dyn FnMut(u64) -> bool) -> Res<()> {
    let out = File::create(tmp).ctx(tr!(
        "Cannot create the temporary ZIP",
        "No se puede crear el temporal del ZIP"
    ))?;
    let mut writer = ZipWriter::new(BufWriter::new(out));
    // final name -> original index
    let mut kept: Vec<(usize, String, bool)> = Vec::new();
    let mut old = None;
    if path.exists() {
        let mut archive = open_archive(path)?;
        writer.set_raw_comment(archive.comment().into());
        for i in 0..archive.len() {
            let f = archive.by_index_raw(i).ctx(tr!("Damaged ZIP", "ZIP dañado"))?;
            let is_dir = f.is_dir() || f.name().ends_with('\\');
            let name = match clean_name(f.name()) {
                Some(mut name) => {
                    if change.remove.contains(&name) || change.remove_tree.iter().any(|r| under(&name, r)) {
                        continue;
                    }
                    if let Some((from, to)) = change.rename.iter().find(|(from, _)| under(&name, from)) {
                        name = format!("{to}{}", &name[from.len()..]);
                    }
                    name
                }
                // Entries with odd names are kept as they are.
                None => f.name().trim_end_matches('/').to_string(),
            };
            // The library drops the encryption mark when copying an entry, which
            // would leave the file unreadable for ever.
            if f.encrypted() {
                return Err(tr!(
                    "{} contains password-protected files (“{name}”): it cannot be changed without damaging them",
                    "{} contiene archivos protegidos con contraseña («{name}»): no se puede modificar sin dañarlos",
                    path.display()
                ));
            }
            kept.push((i, name, is_dir));
        }
        old = Some(archive);
    }
    // The last entry with a given name wins (ZIP allows duplicates).
    let added: HashMap<&str, ()> = change.add.iter().map(|a| (a.inner.as_str(), ())).collect();
    let mut last: HashMap<&str, usize> = HashMap::new();
    for (pos, (_, name, _)) in kept.iter().enumerate() {
        last.insert(name.as_str(), pos);
    }
    if let Some(archive) = old.as_mut() {
        for (pos, (index, name, is_dir)) in kept.iter().enumerate() {
            if added.contains_key(name.as_str()) || last.get(name.as_str()) != Some(&pos) {
                continue;
            }
            let f = archive.by_index_raw(*index).ctx(tr!("Damaged ZIP", "ZIP dañado"))?;
            let target = if *is_dir { format!("{name}/") } else { name.clone() };
            writer
                .raw_copy_file_rename(f, target)
                .ctx(tr!("Error copying inside the ZIP", "Error copiando dentro del ZIP"))?;
        }
    }
    for add in &change.add {
        let mut options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(to_zip_time(add.modified));
        match &add.source {
            None => writer.add_directory(&*add.inner, options).ctx(tr!(
                "Cannot add the folder to the ZIP",
                "No se puede añadir la carpeta al ZIP"
            ))?,
            Some(source) => {
                let f = File::open(source).ctx(tr!("Cannot read {}", "No se puede leer {}", source.display()))?;
                let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                options = options.large_file(len >= u32::MAX as u64);
                writer
                    .start_file(&*add.inner, options)
                    .ctx(tr!("Cannot add to the ZIP", "No se puede añadir al ZIP"))?;
                let mut r = Counting {
                    inner: f,
                    on: &mut *on_bytes,
                };
                pipe(&mut r, &mut writer).ctx(tr!("Error compressing {}", "Error comprimiendo {}", source.display()))?;
            }
        }
    }
    let mut buf = writer
        .finish()
        .ctx(tr!("Cannot finish the ZIP", "No se puede terminar el ZIP"))?;
    buf.flush().ctx(tr!("Cannot write the ZIP", "No se puede escribir el ZIP"))?;
    Ok(())
}
