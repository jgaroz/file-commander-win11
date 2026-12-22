//! The GitHub drive: the signed-in user's own repositories shown as folders.
//!
//! Paths are `repo/folder/file`; the empty path is the list of repositories.
//! Every file that is written, deleted or renamed becomes its own commit on the
//! default branch, pushed at once, so a move only removes its source after the
//! file is safely on GitHub.
//!
//! Git cannot store empty folders: a new folder that is still empty when the
//! operation ends gets a hidden placeholder file, and a folder whose last file
//! is removed disappears. Repositories are created private and never deleted.

use crate::model::*;
use crate::win;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read, Write};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::thread::{self, ThreadId};
use std::time::{Duration, Instant};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::{Agent, RequestBuilder};

const API: &str = "https://api.github.com";
/// GitHub rejects larger files.
const MAX_FILE: u64 = 100 * 1024 * 1024;
const PLACEHOLDER: &str = ".gitkeep";
const CREDENTIAL: &str = "Commander:GitHub";
const JSON: &str = "application/vnd.github+json";
const RAW: &str = "application/vnd.github.raw+json";

#[derive(Clone)]
struct Session {
    token: String,
    login: String,
}

#[derive(Clone)]
struct Repo {
    name: String,
    branch: String,
    modified: i64,
    archived: bool,
}

/// A file, symbolic link or submodule.
#[derive(Clone)]
struct Node {
    sha: String,
    size: u64,
    mode: String,
}

#[derive(Default)]
struct Tree {
    files: BTreeMap<String, Node>,
    dirs: BTreeSet<String>,
}

#[derive(Default)]
struct State {
    session: Option<Session>,
    /// Keyed by lowercase name, as GitHub ignores case in repository names.
    repos: Option<BTreeMap<String, Repo>>,
    trees: HashMap<String, Tree>,
    /// Folders created but still without files (`repo/path`), with the operation
    /// that created them: each one runs on its own thread.
    pending: Vec<(ThreadId, String)>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Default::default);

static AGENT: LazyLock<Agent> = LazyLock::new(|| {
    Agent::config_builder()
        .http_status_as_error(false)
        .user_agent("Commander")
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_global(Some(Duration::from_secs(600)))
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into()
});

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Debug builds may talk to a fake server, for the test harness.
fn test_server() -> Option<String> {
    if cfg!(debug_assertions) {
        std::env::var("COMMANDER_GITHUB_API").ok()
    } else {
        None
    }
}

fn stored_token() -> Option<String> {
    // Against a test server the real credential is never read.
    if test_server().is_some() {
        return None;
    }
    win::credential_load(CREDENTIAL)
}

// ---------- paths ----------

/// `repo/a/b` -> (`repo`, `a/b`).
pub fn split(path: &str) -> (&str, &str) {
    path.split_once('/').unwrap_or((path, ""))
}

pub fn is_repository(path: &str) -> bool {
    !path.is_empty() && !path.contains('/')
}

fn encode(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn encode_path(path: &str) -> String {
    path.split('/').map(encode).collect::<Vec<_>>().join("/")
}

/// GitHub silently changes other characters, which would move files elsewhere.
pub fn valid_repository_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name != "."
        && name != ".."
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

fn parents(inner: &str) -> impl Iterator<Item = &str> {
    inner.match_indices('/').map(|(i, _)| &inner[..i])
}

fn commit_message(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    format!("{name} - {}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"))
}

// ---------- HTTP ----------

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    fn json(&self) -> Res<Value> {
        serde_json::from_slice(&self.body).ctx(tr!("Unexpected answer from GitHub", "Respuesta inesperada de GitHub"))
    }

    fn error(&self) -> String {
        let message = serde_json::from_slice::<Value>(&self.body)
            .ok()
            .and_then(|v| v["message"].as_str().map(str::to_string))
            .unwrap_or_default();
        match self.status {
            401 => tr!("GitHub rejected the token", "GitHub ha rechazado el token"),
            403 | 404 => tr!(
                "GitHub denied the request (HTTP {}): {message}. Check the permissions of the token",
                "GitHub ha denegado la petición (HTTP {}): {message}. Revisa los permisos del token",
                self.status
            ),
            _ => tr!(
                "GitHub error (HTTP {}): {message}",
                "Error de GitHub (HTTP {}): {message}",
                self.status
            ),
        }
    }

    fn expect(self) -> Res<Reply> {
        if self.ok() {
            Ok(self)
        } else {
            Err(self.error())
        }
    }
}

fn headers<B>(request: RequestBuilder<B>, token: &str, accept: &str) -> RequestBuilder<B> {
    request
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", accept)
        .header("X-GitHub-Api-Version", "2022-11-28")
}

/// GitHub limits how fast an account may write, so writes are spaced out.
fn pace() {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    if test_server().is_some() {
        return;
    }
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(wait) = last.and_then(|t| Duration::from_millis(750).checked_sub(t.elapsed())) {
        thread::sleep(wait);
    }
    *last = Some(Instant::now());
}

/// One request, waiting and retrying when GitHub asks to slow down.
fn request(token: &str, method: &str, path: &str, body: Option<&Value>, accept: &str) -> Res<Reply> {
    let url = format!("{}{path}", test_server().unwrap_or_else(|| API.to_string()));
    let data = body.map(|b| b.to_string()).unwrap_or_default();
    let offline = || tr!("Cannot reach GitHub", "No se puede conectar con GitHub");
    for attempt in 0.. {
        if method != "GET" {
            pace();
        }
        let sent = match method {
            "GET" => headers(AGENT.get(&url), token, accept).call(),
            "POST" => headers(AGENT.post(&url), token, accept).send(data.as_str()),
            "PUT" => headers(AGENT.put(&url), token, accept).send(data.as_str()),
            "PATCH" => headers(AGENT.patch(&url), token, accept).send(data.as_str()),
            _ => headers(AGENT.delete(&url), token, accept)
                .force_send_body()
                .send(data.as_str()),
        };
        let mut response = sent.ctx(offline())?;
        let status = response.status().as_u16();
        let header = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        let wait = header("retry-after").and_then(|v| v.parse::<u64>().ok());
        let exhausted = header("x-ratelimit-remaining").as_deref() == Some("0");
        let body = response
            .body_mut()
            .with_config()
            .limit(MAX_FILE * 2)
            .read_to_vec()
            .ctx(offline())?;
        let throttled = String::from_utf8_lossy(&body[..body.len().min(500)]).contains("rate limit");
        if status == 429 || (status == 403 && (wait.is_some() || exhausted || throttled)) {
            match wait {
                Some(seconds) if seconds <= 60 && attempt < 3 => {
                    thread::sleep(Duration::from_secs(seconds.max(1)));
                    continue;
                }
                _ => {
                    return Err(tr!(
                        "GitHub's request limit has been reached; try again later",
                        "Se ha alcanzado el límite de peticiones de GitHub; inténtalo más tarde"
                    ))
                }
            }
        }
        return Ok(Reply { status, body });
    }
    unreachable!("the loop only ends by returning")
}

// ---------- session ----------

fn sign_in(token: &str) -> Res<Session> {
    let user = request(token, "GET", "/user", None, JSON)?.expect()?.json()?;
    let login = user["login"].as_str().unwrap_or_default().to_string();
    Ok(Session {
        token: token.to_string(),
        login,
    })
}

fn session() -> Res<Session> {
    if let Some(s) = state().session.clone() {
        return Ok(s);
    }
    let token = stored_token().ok_or_else(|| tr!("Not connected to GitHub", "No hay conexión con GitHub"))?;
    let session = sign_in(&token)?;
    state().session = Some(session.clone());
    Ok(session)
}

fn api(method: &str, path: &str, body: Option<&Value>) -> Res<Reply> {
    request(&session()?.token, method, path, body, JSON)
}

fn repo_url(repo: &str) -> Res<String> {
    Ok(format!("/repos/{}/{}", encode(&session()?.login), encode(repo)))
}

/// The user name if a token is available and accepted.
pub fn status() -> Res<Option<String>> {
    if state().session.is_none() && stored_token().is_none() {
        return Ok(None);
    }
    Ok(Some(session()?.login))
}

/// Verifies the token and keeps it in the Windows Credential Manager.
pub fn connect(token: &str) -> Res<String> {
    let session = sign_in(token.trim())?;
    if test_server().is_none() {
        win::credential_save(CREDENTIAL, &session.token)?;
    }
    let login = session.login.clone();
    *state() = State {
        session: Some(session),
        ..Default::default()
    };
    Ok(login)
}

pub fn disconnect() {
    if test_server().is_none() {
        win::credential_delete(CREDENTIAL);
    }
    *state() = State::default();
}

// ---------- repositories and trees ----------

/// Forgets cached listings, so that the next one asks GitHub again.
pub fn invalidate(path: Option<&str>) {
    let mut s = state();
    match path {
        Some(p) if !p.is_empty() => {
            s.trees.remove(&split(p).0.to_lowercase());
        }
        _ => {
            s.repos = None;
            s.trees.clear();
        }
    }
}

fn parse_repo(v: &Value) -> Repo {
    let time = v["pushed_at"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok());
    Repo {
        name: v["name"].as_str().unwrap_or_default().to_string(),
        branch: v["default_branch"].as_str().unwrap_or("main").to_string(),
        modified: time.map(|t| t.timestamp_millis()).unwrap_or(0),
        archived: v["archived"].as_bool().unwrap_or(false),
    }
}

fn repositories() -> Res<BTreeMap<String, Repo>> {
    if let Some(repos) = state().repos.clone() {
        return Ok(repos);
    }
    let mut repos = BTreeMap::new();
    for page in 1.. {
        let url = format!("/user/repos?affiliation=owner&per_page=100&page={page}");
        let list = api("GET", &url, None)?.expect()?.json()?;
        let items = list.as_array().cloned().unwrap_or_default();
        for v in &items {
            let repo = parse_repo(v);
            repos.insert(repo.name.to_lowercase(), repo);
        }
        if items.len() < 100 {
            break;
        }
    }
    state().repos = Some(repos.clone());
    Ok(repos)
}

fn repository(name: &str) -> Res<Repo> {
    repositories()?
        .remove(&name.to_lowercase())
        .ok_or_else(|| tr!("There is no repository “{name}”", "No existe el repositorio «{name}»"))
}

fn fetch_tree(repo: &Repo) -> Res<Tree> {
    let url = format!("{}/git/trees/{}?recursive=1", repo_url(&repo.name)?, encode(&repo.branch));
    let reply = api("GET", &url, None)?;
    let mut tree = Tree::default();
    // 409: the repository has no commits yet.
    if reply.status == 409 || reply.status == 404 {
        return Ok(tree);
    }
    let v = reply.expect()?.json()?;
    if v["truncated"].as_bool() == Some(true) {
        return Err(tr!(
            "“{}” is too large to browse",
            "«{}» es demasiado grande para explorarlo",
            repo.name
        ));
    }
    for item in v["tree"].as_array().cloned().unwrap_or_default() {
        let path = item["path"].as_str().unwrap_or_default().to_string();
        if item["type"].as_str() == Some("tree") {
            tree.dirs.insert(path);
        } else {
            tree.files.insert(
                path,
                Node {
                    sha: item["sha"].as_str().unwrap_or_default().to_string(),
                    size: item["size"].as_u64().unwrap_or(0),
                    mode: item["mode"].as_str().unwrap_or("100644").to_string(),
                },
            );
        }
    }
    Ok(tree)
}

fn with_tree<T>(repo: &Repo, f: impl FnOnce(&mut Tree) -> T) -> Res<T> {
    let key = repo.name.to_lowercase();
    // A loop, because another thread may clear the cache at any moment.
    loop {
        if let Some(tree) = state().trees.get_mut(&key) {
            return Ok(f(tree));
        }
        let mut tree = fetch_tree(repo)?;
        let mut s = state();
        for (_, p) in &s.pending {
            let (name, inner) = split(p);
            if name.to_lowercase() == key {
                tree.dirs.extend(parents(inner).map(str::to_string));
                tree.dirs.insert(inner.to_string());
            }
        }
        s.trees.insert(key.clone(), tree);
    }
}

fn node(repo: &Repo, inner: &str) -> Res<Option<Node>> {
    with_tree(repo, |t| t.files.get(inner).cloned())
}

/// Drops folders that no longer contain anything, as git does.
fn prune(tree: &mut Tree, keep: &[String]) {
    let alive: Vec<String> = tree
        .dirs
        .iter()
        .filter(|d| {
            let prefix = format!("{d}/");
            tree.files
                .range(prefix.clone()..)
                .next()
                .is_some_and(|(k, _)| k.starts_with(&prefix))
                || keep.iter().any(|k| k == *d || k.starts_with(&prefix))
        })
        .cloned()
        .collect();
    tree.dirs = alive.into_iter().collect();
}

fn pending_in(repo: &str) -> Vec<String> {
    state()
        .pending
        .iter()
        .filter_map(|(_, p)| {
            let (name, inner) = split(p);
            name.eq_ignore_ascii_case(repo).then(|| inner.to_string())
        })
        .collect()
}

// ---------- reading ----------

fn folder_entry(path: String, name: String, modified: i64, readonly: bool) -> Entry {
    Entry {
        name,
        path: format!("github:{path}"),
        modified,
        is_dir: true,
        readonly,
        ..Default::default()
    }
}

pub fn list(path: &str) -> Res<Vec<Entry>> {
    if path.is_empty() {
        return Ok(repositories()?
            .into_values()
            .map(|r| folder_entry(r.name.clone(), r.name, r.modified, r.archived))
            .collect());
    }
    let (name, inner) = split(path);
    let repo = repository(name)?;
    let prefix = if inner.is_empty() {
        String::new()
    } else {
        format!("{inner}/")
    };
    let found = with_tree(&repo, |tree| {
        if !inner.is_empty() && !tree.dirs.contains(inner) {
            return None;
        }
        let child = |key: &str| {
            key.strip_prefix(&prefix)
                .filter(|rest| !rest.is_empty() && !rest.contains('/'))
                .map(str::to_string)
        };
        let mut out: Vec<Entry> = tree
            .dirs
            .iter()
            .filter_map(|d| child(d))
            .map(|n| folder_entry(format!("{}/{prefix}{n}", repo.name), n, 0, repo.archived))
            .collect();
        out.extend(tree.files.iter().filter_map(|(key, node)| {
            child(key).map(|n| Entry {
                path: format!("github:{}/{prefix}{n}", repo.name),
                size: node.size,
                hidden: n == PLACEHOLDER,
                readonly: repo.archived,
                is_link: node.mode == "120000" || node.mode == "160000",
                name: n,
                ..Default::default()
            })
        }));
        Some(out)
    })?;
    found.ok_or_else(|| {
        tr!(
            "There is no folder “{inner}” on GitHub",
            "No existe la carpeta «{inner}» en GitHub"
        )
    })
}

pub fn stat(path: &str) -> Res<Option<Entry>> {
    if path.is_empty() {
        return Ok(Some(folder_entry(String::new(), "GitHub".into(), 0, false)));
    }
    let (name, inner) = split(path);
    let Some(repo) = repositories()?.remove(&name.to_lowercase()) else {
        return Ok(None);
    };
    if inner.is_empty() {
        return Ok(Some(folder_entry(repo.name.clone(), repo.name, repo.modified, repo.archived)));
    }
    let file_name = inner.rsplit('/').next().unwrap_or(inner).to_string();
    with_tree(&repo, |tree| {
        if tree.dirs.contains(inner) {
            return Some(folder_entry(path.to_string(), file_name.clone(), 0, repo.archived));
        }
        tree.files.get(inner).map(|node| Entry {
            name: file_name.clone(),
            path: format!("github:{path}"),
            size: node.size,
            readonly: repo.archived,
            is_link: node.mode == "120000" || node.mode == "160000",
            ..Default::default()
        })
    })
}

pub fn read_to(path: &str, w: &mut dyn Write) -> Res<()> {
    let (name, inner) = split(path);
    let repo = repository(name)?;
    let node = node(&repo, inner)?.ok_or_else(|| tr!("No longer exists: {path}", "Ya no existe: {path}"))?;
    let url = format!("{}/git/blobs/{}", repo_url(&repo.name)?, node.sha);
    let reply = request(&session()?.token, "GET", &url, None, RAW)?.expect()?;
    w.write_all(&reply.body)
        .and_then(|_| w.flush())
        .ctx(tr!("Error downloading {path}", "Error descargando {path}"))
}

// ---------- writing ----------

fn inside_repository(path: &str) -> Res<(Repo, &str)> {
    let (name, inner) = split(path);
    if inner.is_empty() {
        return Err(tr!(
            "Files must go inside a repository: open one or create a folder",
            "Los archivos deben ir dentro de un repositorio: abre uno o crea una carpeta"
        ));
    }
    Ok((repository(name)?, inner))
}

/// Creates or replaces a file with one commit.
pub fn write_from(path: &str, r: &mut dyn Read) -> Res<()> {
    let (repo, inner) = inside_repository(path)?;
    let mut data = Vec::new();
    r.take(MAX_FILE + 1)
        .read_to_end(&mut data)
        .ctx(tr!("Error uploading {path}", "Error subiendo {path}"))?;
    if data.len() as u64 > MAX_FILE {
        return Err(tr!(
            "“{inner}” is larger than 100 MB, the GitHub limit",
            "«{inner}» supera los 100 MB, el límite de GitHub"
        ));
    }
    let url = format!("{}/contents/{}", repo_url(&repo.name)?, encode_path(inner));
    let content = STANDARD.encode(&data);
    let expected = node(&repo, inner)?.map(|n| n.sha);
    let mut retried = false;
    let (reply, was_empty) = loop {
        let (old, empty) = with_tree(&repo, |t| (t.files.get(inner).map(|n| n.sha.clone()), t.files.is_empty()))?;
        if old != expected {
            return Err(changed(inner));
        }
        let mut body = json!({ "message": commit_message(inner), "content": content });
        if let Some(sha) = old {
            body["sha"] = json!(sha);
        }
        // An empty repository has no branch to name yet.
        if !empty {
            body["branch"] = json!(repo.branch);
        }
        let reply = api("PUT", &url, Some(&body))?;
        // Someone else committed in between: read the repository again, once.
        if (reply.status == 409 || reply.status == 422) && !retried {
            retried = true;
            invalidate(Some(&repo.name));
            continue;
        }
        break (reply.expect()?, empty);
    };
    let sha = reply.json()?["content"]["sha"].as_str().unwrap_or_default().to_string();
    with_tree(&repo, |tree| {
        tree.dirs.extend(parents(inner).map(str::to_string));
        tree.files.insert(
            inner.to_string(),
            Node {
                sha,
                size: data.len() as u64,
                mode: "100644".into(),
            },
        );
    })?;
    if was_empty && repo.branch != "main" {
        rename_branch(&repo)?;
    }
    Ok(())
}

/// Never overwrite or delete a version the user has not seen.
fn changed(inner: &str) -> String {
    tr!(
        "“{inner}” changed on GitHub meanwhile: refresh and try again",
        "«{inner}» ha cambiado en GitHub mientras tanto: actualiza y vuelve a intentarlo"
    )
}

/// New repositories work on `main`, whatever the account's default is.
fn rename_branch(repo: &Repo) -> Res<()> {
    let url = format!("{}/branches/{}/rename", repo_url(&repo.name)?, encode(&repo.branch));
    api("POST", &url, Some(&json!({ "new_name": "main" })))?.expect()?;
    if let Some(r) = state().repos.as_mut().and_then(|m| m.get_mut(&repo.name.to_lowercase())) {
        r.branch = "main".into();
    }
    Ok(())
}

pub fn remove_file(path: &str) -> Res<()> {
    let (repo, inner) = inside_repository(path)?;
    let url = format!("{}/contents/{}", repo_url(&repo.name)?, encode_path(inner));
    let missing = || tr!("No longer exists: {path}", "Ya no existe: {path}");
    let expected = node(&repo, inner)?.ok_or_else(missing)?.sha;
    let mut retried = false;
    loop {
        let node = node(&repo, inner)?.ok_or_else(missing)?;
        if node.sha != expected {
            return Err(changed(inner));
        }
        let body = json!({ "message": commit_message(inner), "sha": node.sha, "branch": repo.branch });
        let reply = api("DELETE", &url, Some(&body))?;
        if (reply.status == 409 || reply.status == 422) && !retried {
            retried = true;
            invalidate(Some(&repo.name));
            continue;
        }
        reply.expect()?;
        break;
    }
    let keep = pending_in(&repo.name);
    with_tree(&repo, |tree| {
        tree.files.remove(inner);
        prune(tree, &keep);
    })
}

/// At the top level this creates a private repository. Inside one, the folder
/// only exists here until a file arrives (see `flush`).
pub fn mkdir(path: &str) -> Res<()> {
    let (name, inner) = split(path);
    if inner.is_empty() {
        return create_repository(name);
    }
    let repo = repository(name)?;
    state().pending.push((thread::current().id(), path.to_string()));
    with_tree(&repo, |tree| {
        tree.dirs.extend(parents(inner).map(str::to_string));
        tree.dirs.insert(inner.to_string());
    })
}

fn create_repository(name: &str) -> Res<()> {
    if !valid_repository_name(name) {
        return Err(tr!(
            "“{name}” is not a valid repository name: use letters without accents, numbers, “.”, “-” and “_”",
            "«{name}» no vale como nombre de repositorio: usa letras sin tildes, números, «.», «-» y «_»"
        ));
    }
    let body = json!({ "name": name, "private": true });
    let created = api("POST", "/user/repos", Some(&body))?.expect()?.json()?;
    let repo = parse_repo(&created);
    let mut s = state();
    s.trees.insert(repo.name.to_lowercase(), Tree::default());
    if let Some(repos) = s.repos.as_mut() {
        repos.insert(repo.name.to_lowercase(), repo);
    }
    Ok(())
}

/// Removes a folder that has no files left; git has nothing to delete then.
pub fn remove_dir(path: &str) -> Res<()> {
    let (name, inner) = split(path);
    if inner.is_empty() {
        return Err(repository_protected());
    }
    state().pending.retain(|(_, p)| p != path);
    let repo = repository(name)?;
    let keep = pending_in(&repo.name);
    with_tree(&repo, |tree| prune(tree, &keep))
}

pub fn repository_protected() -> String {
    tr!(
        "Repositories cannot be deleted, moved or renamed from Commander: use github.com",
        "Los repositorios no se pueden borrar, mover ni renombrar desde Commander: hazlo en github.com"
    )
}

/// A cancelled operation must not commit anything else.
pub fn discard_pending() {
    let me = thread::current().id();
    state().pending.retain(|(owner, _)| *owner != me);
}

/// Stores the folders that are still empty, deepest first.
pub fn flush() -> Res<()> {
    let me = thread::current().id();
    let mut pending = Vec::new();
    state().pending.retain(|(owner, p)| {
        let mine = *owner == me;
        if mine {
            pending.push(p.clone());
        }
        !mine
    });
    pending.sort_by_key(|p| std::cmp::Reverse(p.matches('/').count()));
    for path in pending {
        let (name, inner) = split(&path);
        let repo = repository(name)?;
        let prefix = format!("{inner}/");
        let filled = with_tree(&repo, |t| t.files.keys().any(|k| k.starts_with(&prefix)))?;
        if !filled {
            write_from(&format!("{path}/{PLACEHOLDER}"), &mut std::io::empty())?;
        }
    }
    Ok(())
}

/// Moves files within one repository without uploading them again, one commit each.
/// `keep_going` receives each file before its commit; `false` stops there.
pub fn rename(from: &str, to: &str, keep_going: &mut dyn FnMut(&str) -> bool) -> Res<bool> {
    let (repo, old) = inside_repository(from)?;
    let (_, new) = split(to);
    let prefix = format!("{old}/");
    let files: Vec<(String, Node, String)> = with_tree(&repo, |tree| {
        tree.files
            .iter()
            .filter_map(|(key, node)| {
                if key == old {
                    Some((key.clone(), node.clone(), new.to_string()))
                } else {
                    key.strip_prefix(&prefix)
                        .map(|rest| (key.clone(), node.clone(), format!("{new}/{rest}")))
                }
            })
            .collect()
    })?;
    let base = repo_url(&repo.name)?;
    let branch = encode_path(&repo.branch);
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let reference = api("GET", &format!("{base}/git/ref/heads/{branch}"), None)?
        .expect()?
        .json()?;
    let mut head = text(&reference["object"]["sha"]);
    let commit = api("GET", &format!("{base}/git/commits/{head}"), None)?.expect()?.json()?;
    let mut root = text(&commit["tree"]["sha"]);

    for (source, node, target) in files {
        if !keep_going(source.rsplit('/').next().unwrap_or(&source)) {
            return Ok(false);
        }
        let kind = if node.mode == "160000" { "commit" } else { "blob" };
        let changes = json!({ "base_tree": root, "tree": [
            { "path": target, "mode": node.mode, "type": kind, "sha": node.sha },
            { "path": source, "mode": node.mode, "type": kind, "sha": null },
        ]});
        let tree = api("POST", &format!("{base}/git/trees"), Some(&changes))?.expect()?.json()?;
        root = text(&tree["sha"]);
        let body = json!({ "message": commit_message(&target), "tree": root, "parents": [head] });
        let commit = api("POST", &format!("{base}/git/commits"), Some(&body))?.expect()?.json()?;
        head = text(&commit["sha"]);
        let update = json!({ "sha": head, "force": false });
        api("PATCH", &format!("{base}/git/refs/heads/{branch}"), Some(&update))?.expect()?;
        let keep = pending_in(&repo.name);
        with_tree(&repo, |t| {
            t.files.remove(&source);
            t.dirs.extend(parents(&target).map(str::to_string));
            t.files.insert(target.clone(), node.clone());
            prune(t, &keep);
        })?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_names_and_encoding() {
        assert_eq!(split("repo/a/b.txt"), ("repo", "a/b.txt"));
        assert_eq!(split("repo"), ("repo", ""));
        assert!(is_repository("repo") && !is_repository("repo/a") && !is_repository(""));
        assert_eq!(encode_path("a b/año#1?.txt"), "a%20b/a%C3%B1o%231%3F.txt");
        assert!(valid_repository_name("my-repo_1.0"));
        assert!(!valid_repository_name("my repo") && !valid_repository_name("año") && !valid_repository_name(".."));
        assert_eq!(parents("a/b/c").collect::<Vec<_>>(), ["a", "a/b"]);
    }

    #[test]
    fn locations_go_up_to_the_list_of_repositories() {
        let loc = Loc::parse("github:repo/dir/file.txt").unwrap();
        assert_eq!(loc.name(), "file.txt");
        assert_eq!(loc.parent().unwrap().uri(), "github:repo/dir");
        assert_eq!(Loc::parse("github:repo").unwrap().parent().unwrap().uri(), "github:");
        assert!(Loc::parse("github:").unwrap().parent().is_none());
        assert_eq!(Loc::parse("github:").unwrap().child("repo").uri(), "github:repo");
    }

    /// Needs the network: `cargo test -- --ignored`. Sends a made-up token.
    #[test]
    #[ignore]
    fn the_real_github_rejects_a_made_up_token() {
        let error = sign_in("not-a-real-token").err().unwrap();
        assert!(error.contains("token"), "{error}");
    }

    #[test]
    fn commit_messages_carry_the_file_name_and_the_date() {
        let message = commit_message("docs/photo.jpg");
        let (name, date) = message.split_once(" - ").unwrap();
        assert_eq!(name, "photo.jpg");
        assert!(chrono::NaiveDateTime::parse_from_str(date, "%Y-%m-%d %H:%M:%S").is_ok());
    }
}
