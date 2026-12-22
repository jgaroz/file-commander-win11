//! Commands the interface can invoke. Those touching disk or network run on
//! separate threads so the window never freezes.

use crate::model::*;
use crate::ops::{self, Answer, Conflict, Outcome, Progress, Ui};
use crate::{compare, console, edits, github, props, remote, search, vfs, viewer, win};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, LazyLock, Mutex};
use tauri::{AppHandle, Emitter, Manager};

struct Job {
    cancel: Arc<AtomicBool>,
    answers: Sender<Answer>,
}

static JOBS: LazyLock<Mutex<HashMap<u32, Job>>> = LazyLock::new(Default::default);

fn jobs() -> std::sync::MutexGuard<'static, HashMap<u32, Job>> {
    JOBS.lock().unwrap_or_else(|e| e.into_inner())
}

fn register_job(id: u32) -> (Arc<AtomicBool>, Receiver<Answer>) {
    let cancel = Arc::new(AtomicBool::new(false));
    let (tx, rx) = channel();
    jobs().insert(
        id,
        Job {
            cancel: cancel.clone(),
            answers: tx,
        },
    );
    (cancel, rx)
}

struct AppUi {
    app: AppHandle,
    answers: Receiver<Answer>,
}

impl Ui for AppUi {
    fn progress(&mut self, p: &Progress) {
        let _ = self.app.emit("job-progress", p);
    }
    fn conflict(&mut self, c: &Conflict) -> Answer {
        let _ = self.app.emit("job-conflict", c);
        self.answers.recv().unwrap_or(Answer {
            action: ops::Action::Cancel,
            all: false,
        })
    }
}

#[derive(Serialize, Clone)]
struct JobDone {
    id: u32,
    errors: Vec<String>,
    cancelled: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct JobRequest {
    op: String,
    sources: Vec<String>,
    dest: String,
    /// Name of the only source in the destination, if it changes.
    name: Option<String>,
    permanent: bool,
    actions: Vec<ops::SyncAction>,
}

#[tauri::command]
pub fn start_job(app: AppHandle, id: u32, job: JobRequest) {
    let (cancel, answers) = register_job(id);
    std::thread::spawn(move || {
        let mut ui = AppUi {
            app: app.clone(),
            answers,
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // A deletion is short: it is not worth another connection.
            let _own = (job.op != "delete").then(remote::OwnConnections::new);
            let name = job.name.as_deref();
            match job.op.as_str() {
                "copy" => ops::copy(id, &job.sources, &job.dest, name, false, &mut ui, cancel),
                "move" => ops::copy(id, &job.sources, &job.dest, name, true, &mut ui, cancel),
                "delete" => ops::delete(id, &job.sources, job.permanent, &mut ui, cancel),
                "sync" => ops::sync(id, &job.actions, &mut ui, cancel),
                "unpack" => {
                    let archive = job.sources.first().map(String::as_str).unwrap_or_default();
                    ops::unpack(id, archive, &job.dest, &mut ui, cancel)
                }
                _ => Outcome {
                    errors: vec![tr!("Unknown operation", "Operación desconocida")],
                    cancelled: false,
                },
            }
        }));
        let outcome = result.unwrap_or_else(|_| Outcome {
            errors: vec![tr!(
                "Internal error during the operation",
                "Error interno durante la operación"
            )],
            cancelled: false,
        });
        jobs().remove(&id);
        let _ = app.emit(
            "job-done",
            JobDone {
                id,
                errors: outcome.errors,
                cancelled: outcome.cancelled,
            },
        );
    });
}

#[tauri::command]
pub fn answer_conflict(id: u32, answer: Answer) {
    if let Some(job) = jobs().get(&id) {
        let _ = job.answers.send(answer);
    }
}

#[tauri::command]
pub fn cancel_job(id: u32) {
    if let Some(job) = jobs().get(&id) {
        job.cancel.store(true, Ordering::SeqCst);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    path: String,
    parent: Option<String>,
    display: String,
    entries: Vec<Entry>,
    free: Option<u64>,
    /// "local", "zip", "remote" or "github".
    kind: &'static str,
    /// See `props::stamp`.
    stamp: String,
}

fn display(loc: &Loc) -> String {
    match loc {
        Loc::Local(p) => p.to_string_lossy().into_owned(),
        Loc::Zip { archive, inner } => {
            if inner.is_empty() {
                archive.to_string_lossy().into_owned()
            } else {
                format!("{}\\{}", archive.display(), inner.replace('/', "\\"))
            }
        }
        Loc::Remote { id, path } => format!("{}{}", remote::label(*id), path),
        Loc::Github { path } => format!("GitHub:/{path}"),
    }
}

#[tauri::command(async)]
pub fn list_dir(path: String) -> Res<Listing> {
    let loc = Loc::parse(&path)?;
    let entries = vfs::list(&loc)?;
    let free = match &loc {
        Loc::Local(p) => win::free_space(p).map(|(f, _)| f),
        _ => None,
    };
    Ok(Listing {
        path: loc.uri(),
        parent: loc.parent().map(|p| p.uri()),
        display: display(&loc),
        stamp: props::stamp_of(&loc, &entries),
        entries,
        free,
        kind: match loc {
            Loc::Local(_) => "local",
            Loc::Zip { .. } => "zip",
            Loc::Remote { .. } => "remote",
            Loc::Github { .. } => "github",
        },
    })
}

#[tauri::command(async)]
pub fn describe(path: String) -> Res<String> {
    Ok(display(&Loc::parse(&path)?))
}

/// Applies `.` and `..` without touching the disk.
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// If the path goes through a `.zip` file, turns it into a ZIP location.
fn through_zip(p: &Path) -> Loc {
    for a in p.ancestors() {
        if a.is_file() && a.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip")) {
            let inner = p
                .strip_prefix(a)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            return Loc::Zip {
                archive: a.to_path_buf(),
                inner,
            };
        }
    }
    Loc::Local(p.to_path_buf())
}

fn resolve_in(input: &str, current: &str) -> Res<Loc> {
    let input = input.trim().trim_matches('"');
    if input.starts_with("zip:") || input.starts_with("remote:") || input.starts_with("github:") {
        return Loc::parse(input);
    }
    let cur = Loc::parse(current)?;
    if input.is_empty() {
        return Ok(cur);
    }
    // "GitHub:/repository/folder", as the path bar shows it, works from anywhere.
    let shown = input
        .get(..8)
        .filter(|p| p.eq_ignore_ascii_case("github:/"))
        .map(|_| &input[8..]);
    let relative = match &cur {
        Loc::Github { path } if shown.is_none() => {
            let is_windows = input.len() > 1 && input.as_bytes()[1] == b':';
            (!is_windows && !input.starts_with(r"\\") && !input.starts_with('~')).then(|| {
                if input.starts_with(['/', '\\']) {
                    input.to_string()
                } else {
                    format!("{path}/{input}")
                }
            })
        }
        _ => None,
    };
    if let Some(joined) = shown.map(str::to_string).or(relative) {
        let mut parts: Vec<&str> = Vec::new();
        for part in joined.split(['/', '\\']) {
            match part {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                p => parts.push(p),
            }
        }
        return Ok(Loc::Github { path: parts.join("/") });
    }
    if let Loc::Remote { id, path } = &cur {
        let label = remote::label(*id);
        let input = input.strip_prefix(&label).unwrap_or(input);
        let is_windows = input.len() > 1 && input.as_bytes()[1] == b':';
        if !is_windows && !input.starts_with(r"\\") {
            let joined = if input.starts_with('/') {
                input.to_string()
            } else {
                format!("{path}/{input}")
            };
            let mut parts: Vec<&str> = Vec::new();
            for part in joined.split('/') {
                match part {
                    "" | "." => {}
                    ".." => {
                        parts.pop();
                    }
                    p => parts.push(p),
                }
            }
            return Ok(Loc::Remote {
                id: *id,
                path: format!("/{}", parts.join("/")),
            });
        }
    }
    let text = input.replace('/', "\\");
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let text = if text == "~" {
        home.clone()
    } else {
        text.strip_prefix("~\\").map(|r| format!("{home}\\{r}")).unwrap_or(text)
    };
    let path = if text.len() == 2 && text.ends_with(':') {
        PathBuf::from(format!("{text}\\"))
    } else if Path::new(&text).is_absolute() {
        PathBuf::from(&text)
    } else {
        let base = match &cur {
            Loc::Local(p) => p.clone(),
            Loc::Zip { archive, inner } => archive.join(inner.replace('/', "\\")),
            Loc::Remote { .. } | Loc::Github { .. } => PathBuf::from(&home),
        };
        base.join(&text)
    };
    if !path.is_absolute() {
        return Err(tr!("Invalid path: {input}", "Ruta no válida: {input}"));
    }
    Ok(through_zip(&normalize(&path)))
}

#[tauri::command(async)]
pub fn resolve(input: String, current: String) -> Res<String> {
    Ok(resolve_in(&input, &current)?.uri())
}

#[tauri::command(async)]
pub fn drives() -> Vec<win::Drive> {
    win::drives()
}

#[derive(Serialize)]
pub struct Place {
    /// Stable key; the interface translates it.
    id: &'static str,
    path: String,
}

#[tauri::command(async)]
pub fn places(app: AppHandle) -> Vec<Place> {
    let p = app.path();
    [
        ("home", p.home_dir()),
        ("desktop", p.desktop_dir()),
        ("documents", p.document_dir()),
        ("downloads", p.download_dir()),
        ("pictures", p.picture_dir()),
    ]
    .into_iter()
    .filter_map(|(id, dir)| {
        Some(Place {
            id,
            path: dir.ok()?.to_string_lossy().into_owned(),
        })
    })
    .collect()
}

#[tauri::command(async)]
pub fn make_dir(dir: String, name: String) -> Res<String> {
    ops::make_dir(&dir, &name)
}

#[tauri::command(async)]
pub fn new_file(dir: String, name: String) -> Res<String> {
    ops::new_file(&dir, &name)
}

#[tauri::command(async)]
pub fn rename_item(path: String, name: String) -> Res<String> {
    ops::rename(&path, &name)
}

#[tauri::command(async)]
pub fn rename_many(items: Vec<ops::NewName>) -> Vec<ops::Renamed> {
    ops::rename_many(&items)
}

#[tauri::command(async)]
pub fn ensure_dir(path: String) -> Res<()> {
    ops::ensure_dir(&path)
}

#[tauri::command(async)]
pub fn exists(path: String) -> Res<bool> {
    Ok(vfs::stat(&Loc::parse(&path)?)?.is_some())
}

/// Nothing if it was cancelled: half a size would be misleading.
#[tauri::command(async)]
pub fn measure(id: u32, path: String) -> Res<Option<ops::Measure>> {
    let loc = Loc::parse(&path)?;
    cancellable(id, |cancel| {
        let total = ops::measure(&loc, cancel);
        Ok((!cancel.load(Ordering::Relaxed)).then_some(total))
    })
}

#[tauri::command(async)]
pub fn folder_stamp(path: String) -> Res<String> {
    props::stamp(&path)
}

#[tauri::command(async)]
pub fn details(path: String) -> Res<props::Details> {
    props::details(&path)
}

#[tauri::command(async)]
pub fn set_attributes(path: String, readonly: bool, hidden: bool) -> Res<()> {
    props::set_attributes(&path, readonly, hidden)
}

/// Runs something long that `cancel_job` can stop.
fn cancellable<T>(id: u32, f: impl FnOnce(&AtomicBool) -> Res<T>) -> Res<T> {
    let (cancel, _) = register_job(id);
    let result = f(&cancel);
    jobs().remove(&id);
    result
}

#[tauri::command(async)]
pub fn checksums(id: u32, path: String) -> Res<props::Checksums> {
    cancellable(id, |cancel| props::checksums(&path, cancel))
}

#[tauri::command(async)]
pub fn view_file(path: String) -> Res<viewer::View> {
    viewer::view(&path)
}

/// Returns the version now stored, or nothing if the file is not the one that was
/// opened (`stamp`) and therefore was not touched.
#[tauri::command(async)]
pub fn save_file(path: String, text: String, encoding: String, crlf: bool, stamp: Option<String>) -> Res<Option<String>> {
    let loc = Loc::parse(&path)?;
    let current = || Ok::<_, String>(vfs::stat(&loc)?.map(|e| viewer::version(&e)).unwrap_or_default());
    if stamp.is_some_and(|s| current().is_ok_and(|now| now != s)) {
        return Ok(None);
    }
    ops::save_bytes(&path, &viewer::encode(&text, &encoding, crlf)?)?;
    current().map(Some)
}

/// Opens with the Windows program. From a ZIP or server, a copy is extracted first
/// and this returns `true`.
#[tauri::command(async)]
pub fn open_file(path: String) -> Res<bool> {
    match Loc::parse(&path)? {
        Loc::Local(p) => win::open(&p).map(|_| false),
        loc => edits::open(&loc).map(|_| true),
    }
}

#[tauri::command(async)]
pub fn changed_copies() -> Vec<edits::Changed> {
    edits::changed()
}

#[tauri::command(async)]
pub fn save_copy(copy: String) -> Res<()> {
    edits::save(&copy)
}

#[tauri::command(async)]
pub fn ignore_copy(copy: String) {
    edits::ignore(&copy);
}

#[derive(Serialize, Clone)]
struct SearchBatch {
    id: u32,
    items: Vec<Entry>,
    dir: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SearchDone {
    id: u32,
    found: usize,
    scanned: u64,
    truncated: bool,
    cancelled: bool,
    error: Option<String>,
}

#[tauri::command]
pub fn start_search(app: AppHandle, id: u32, params: search::Params) {
    let (cancel, _) = register_job(id);
    std::thread::spawn(move || {
        let result = search::run(&params, &cancel, &mut |items, dir| {
            let _ = app.emit(
                "search-result",
                SearchBatch {
                    id,
                    items,
                    dir: dir.to_string(),
                },
            );
        });
        jobs().remove(&id);
        let cancelled = cancel.load(Ordering::SeqCst);
        let done = match result {
            Ok(s) => SearchDone {
                id,
                found: s.found,
                scanned: s.scanned,
                truncated: s.truncated,
                cancelled,
                error: None,
            },
            Err(e) => SearchDone {
                id,
                found: 0,
                scanned: 0,
                truncated: false,
                cancelled,
                error: Some(e),
            },
        };
        let _ = app.emit("search-done", done);
    });
}

#[tauri::command(async)]
pub fn compare_dirs(id: u32, left: String, right: String, options: compare::Options) -> Res<compare::Comparison> {
    let (left, right) = (Loc::parse(&left)?, Loc::parse(&right)?);
    cancellable(id, |cancel| compare::compare(&left, &right, options, cancel))
}

#[derive(Serialize, Clone)]
struct Scanning {
    id: u32,
    dir: String,
}

#[tauri::command(async)]
pub fn find_differences(
    app: AppHandle,
    id: u32,
    left: String,
    right: String,
    options: compare::Options,
) -> Res<compare::Differences> {
    let (left, right) = (Loc::parse(&left)?, Loc::parse(&right)?);
    let mut last = std::time::Instant::now();
    cancellable(id, |cancel| {
        compare::differences(&left, &right, options, cancel, &mut |dir| {
            if last.elapsed().as_millis() > 100 {
                last = std::time::Instant::now();
                let dir = dir.to_string();
                let _ = app.emit("scanning", Scanning { id, dir });
            }
        })
    })
}

#[tauri::command(async)]
pub fn clipboard_set(paths: Vec<String>, cut: bool) -> Res<()> {
    win::clipboard_set(&paths, cut)
}

#[tauri::command(async)]
pub fn clipboard_get() -> Res<win::ClipboardFiles> {
    win::clipboard_get()
}

#[tauri::command(async)]
pub fn clipboard_text(text: String) -> Res<()> {
    win::clipboard_text(&text)
}

#[tauri::command(async)]
pub fn run_command(app: AppHandle, id: u32, cwd: String, command: String) -> Res<()> {
    console::run(app, id, &cwd, &command)
}

#[tauri::command(async)]
pub fn kill_command(id: u32) -> Res<()> {
    console::kill(id)
}

#[tauri::command(async)]
pub fn open_terminal(cwd: String) -> Res<()> {
    console::open_terminal(&cwd)
}

#[tauri::command(async)]
pub fn connect(app: AppHandle, params: remote::ConnectParams) -> Res<remote::ConnectResult> {
    // Only debug builds change it.
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut known = app
        .path()
        .app_data_dir()
        .ctx(tr!("No data folder", "Sin carpeta de datos"))?
        .join("known_hosts.json");
    // Debug builds only: lets the test harness keep its fingerprints away from the real file.
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("COMMANDER_KNOWN_HOSTS") {
        known = path.into();
    }
    remote::connect(params, &known)
}

#[tauri::command(async)]
pub fn disconnect(path: String) -> Res<()> {
    if let Loc::Remote { id, .. } = Loc::parse(&path)? {
        remote::disconnect(id);
    }
    Ok(())
}

/// The GitHub user name, or nothing if there is no saved token.
#[tauri::command(async)]
pub fn github_status() -> Res<Option<String>> {
    github::status()
}

#[tauri::command(async)]
pub fn github_connect(token: String) -> Res<String> {
    github::connect(&token)
}

#[tauri::command(async)]
pub fn github_disconnect() {
    github::disconnect();
}

/// Drops cached listings before an explicit refresh.
#[tauri::command(async)]
pub fn refresh_location(path: String) -> Res<()> {
    if let Loc::Github { path } = Loc::parse(&path)? {
        github::invalidate(Some(&path));
    }
    Ok(())
}

#[tauri::command]
pub fn set_language(language: String) {
    crate::i18n::set_language(&language);
}

#[tauri::command]
pub fn exit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_paths_and_drives() {
        let r = |i: &str| resolve_in(i, r"C:\Windows\System32").unwrap().uri();
        assert_eq!(r(".."), r"C:\Windows");
        assert_eq!(r("d:"), r"d:\");
        assert_eq!(r(r"drivers\etc"), r"C:\Windows\System32\drivers\etc");
        assert_eq!(r(r"\Windows"), r"C:\Windows");
        assert_eq!(r(r"..\..\..\.."), r"C:\");
    }

    #[test]
    fn resolves_github_paths() {
        let r = |i: &str, at: &str| resolve_in(i, at).unwrap().uri();
        assert_eq!(r("src", "github:repo"), "github:repo/src");
        assert_eq!(r("..", "github:repo/src"), "github:repo");
        assert_eq!(r("..", "github:repo"), "github:");
        assert_eq!(r("/other", "github:repo/src"), "github:other");
        assert_eq!(r("GitHub:/repo/a", r"C:\Windows"), "github:repo/a");
        assert_eq!(r(r"C:\Windows", "github:repo"), r"C:\Windows");
    }
}
