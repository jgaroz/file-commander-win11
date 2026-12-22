//! FTP, FTPS and SFTP connections. Passwords are never written to disk.
//!
//! Servers drop idle connections, so one that has been quiet for a while (or has
//! just failed) is checked before being used, and opened again if it is dead.

use crate::model::*;
use crate::vfs::pipe;
use russh::client;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh_sftp::client::fs::Metadata;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::StatusCode;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io::{Read, Write};
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use suppaftp::native_tls::TlsConnector;
use suppaftp::types::FileType;
use suppaftp::{FtpError, NativeTlsConnector, NativeTlsFtpStream, Status};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

enum Conn {
    Ftp(Box<NativeTlsFtpStream>),
    Sftp { sftp: SftpSession, ssh: client::Handle<Check> },
}

/// What an FTP server can do besides the basics.
#[derive(Default, Clone, Copy)]
struct Extras {
    /// Exact, unambiguous listings.
    facts: bool,
    /// Setting the date of a file.
    dates: bool,
}

struct Live {
    conn: Conn,
    extras: Extras,
    used: Instant,
    /// The last command failed: the connection itself may be the reason.
    suspect: bool,
}

/// How long a connection is trusted without checking it.
const FRESH: Duration = Duration::from_secs(20);

struct Remote {
    label: String,
    /// Kept in memory only, to reconnect.
    params: ConnectParams,
    /// The SFTP identity accepted when connecting; reconnecting demands the same.
    fingerprint: Option<String>,
    main: Mutex<Live>,
    /// Idle connections that copies left behind, for the next one.
    spare: Mutex<Vec<Live>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

static SESSIONS: LazyLock<Mutex<HashMap<u32, Arc<Remote>>>> = LazyLock::new(Default::default);
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

type Own = HashMap<u32, Option<Live>>;

thread_local! {
    static OWN: RefCell<Option<Own>> = const { RefCell::new(None) };
}

/// While it lives, this thread uses its own connections, so that a long copy
/// does not block browsing the same server.
pub struct OwnConnections(());

impl OwnConnections {
    pub fn new() -> Self {
        OWN.with(|o| *o.borrow_mut() = Some(HashMap::new()));
        OwnConnections(())
    }
}

impl Default for OwnConnections {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for OwnConnections {
    fn drop(&mut self) {
        let own = OWN.with(|o| o.borrow_mut().take()).unwrap_or_default();
        for (id, live) in own {
            if let (Ok(remote), Some(live)) = (session(id), live) {
                let mut spare = lock(&remote.spare);
                if spare.len() < 2 {
                    spare.push(live);
                }
            }
        }
    }
}

/// SSH is asynchronous: it has its own runtime, which keeps sessions alive.
static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("cannot create the network runtime")
});

/// Waits for an operation from blocking code, even on a Tokio thread.
fn wait<F>(f: F) -> F::Output
where
    F: Future + Send,
    F::Output: Send,
{
    if tokio::runtime::Handle::try_current().is_err() {
        return RUNTIME.block_on(f);
    }
    std::thread::scope(|s| s.spawn(|| RUNTIME.block_on(f)).join().expect("network thread failed"))
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnectParams {
    pub protocol: String,
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    pub password: String,
    pub key_path: Option<String>,
    /// SFTP fingerprint the user has just accepted.
    pub accept_fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ConnectResult {
    Ok { path: String },
    HostKey { fingerprint: String, changed: bool },
}

fn resolve(host: &str, port: u16) -> Res<SocketAddr> {
    (host, port)
        .to_socket_addrs()
        .ctx(tr!("Server not found: {host}", "No se encuentra el servidor {host}"))?
        .next()
        .ok_or_else(|| tr!("Server not found: {host}", "No se encuentra el servidor {host}"))
}

pub fn connect(p: ConnectParams, known_hosts: &Path) -> Res<ConnectResult> {
    let host = p.host.trim().to_string();
    if host.is_empty() {
        return Err(tr!("Enter the server", "Indica el servidor"));
    }
    let params = ConnectParams { host, ..p };
    let (live, home, fingerprint) = if params.protocol == "sftp" {
        let key = format!("{}:{}", params.host, port(&params));
        let mut known = load_known(known_hosts);
        let trusted: Vec<String> = known
            .get(&key)
            .into_iter()
            .chain(params.accept_fingerprint.as_ref())
            .cloned()
            .collect();
        let (mut ssh, fingerprint) = match handshake(&params, trusted)? {
            Handshake::Trusted(ssh, fingerprint) => (ssh, fingerprint),
            Handshake::Unknown(fingerprint) => {
                return Ok(ConnectResult::HostKey {
                    changed: known.contains_key(&key),
                    fingerprint,
                })
            }
        };
        if known.get(&key) != Some(&fingerprint) {
            known.insert(key, fingerprint.clone());
            if let Some(dir) = known_hosts.parent() {
                std::fs::create_dir_all(dir).ctx(tr!("Cannot save the fingerprint", "No se puede guardar la huella"))?;
            }
            std::fs::write(known_hosts, serde_json::to_vec_pretty(&known).unwrap_or_default())
                .ctx(tr!("Cannot save the fingerprint", "No se puede guardar la huella"))?;
        }
        wait(authenticate(&mut ssh, &params))?;
        let (live, home) = start_sftp(ssh)?;
        (live, home, Some(fingerprint))
    } else {
        let (live, home) = open_ftp(&params)?;
        (live, home, None)
    };

    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    let user = if params.user.is_empty() && params.protocol != "sftp" {
        "anonymous"
    } else {
        &params.user
    };
    let remote = Remote {
        label: format!("{}://{user}@{}:{}", params.protocol, params.host, port(&params)),
        params,
        fingerprint,
        main: Mutex::new(live),
        spare: Mutex::default(),
    };
    lock(&SESSIONS).insert(id, Arc::new(remote));
    let home = if home.starts_with('/') { home } else { "/".into() };
    Ok(ConnectResult::Ok {
        path: Loc::Remote { id, path: home }.uri(),
    })
}

fn port(p: &ConnectParams) -> u16 {
    p.port.unwrap_or(if p.protocol == "sftp" { 22 } else { 21 })
}

/// Opens another connection for a session the user already accepted.
fn reopen(remote: &Remote) -> Res<Live> {
    if remote.params.protocol != "sftp" {
        return open_ftp(&remote.params).map(|(live, _)| live);
    }
    match handshake(&remote.params, remote.fingerprint.clone().into_iter().collect())? {
        Handshake::Trusted(mut ssh, _) => {
            wait(authenticate(&mut ssh, &remote.params))?;
            start_sftp(ssh).map(|(live, _)| live)
        }
        Handshake::Unknown(_) => Err(tr!(
            "The identity of the server has changed: disconnect and connect again",
            "La identidad del servidor ha cambiado: desconecta y vuelve a conectar"
        )),
    }
}

fn open_ftp(p: &ConnectParams) -> Res<(Live, String)> {
    let secure = match p.protocol.as_str() {
        "ftp" => false,
        "ftps" => true,
        other => return Err(tr!("Unknown protocol: {other}", "Protocolo desconocido: {other}")),
    };
    let host = p.host.as_str();
    let addr = resolve(host, port(p))?;
    let mut ftp =
        NativeTlsFtpStream::connect_timeout(addr, Duration::from_secs(15)).ctx(tr!("Cannot connect", "No se puede conectar"))?;
    let _ = ftp.get_ref().set_read_timeout(Some(Duration::from_secs(60)));
    if secure {
        let tls = TlsConnector::new().ctx(tr!("TLS is not available", "TLS no disponible"))?;
        ftp = ftp.into_secure(NativeTlsConnector::from(tls), host).ctx(tr!(
            "Cannot establish the encrypted connection",
            "No se puede establecer la conexión cifrada"
        ))?;
    }
    ftp.set_passive_nat_workaround(true);
    let user = if p.user.is_empty() { "anonymous" } else { &p.user };
    let password = if p.user.is_empty() { "anonymous@" } else { &p.password };
    ftp.login(user, password)
        .ctx(tr!("Wrong user name or password", "Usuario o contraseña incorrectos"))?;
    let features = ftp.feat().unwrap_or_default();
    let has = |name: &str| features.keys().any(|k| k.eq_ignore_ascii_case(name));
    let extras = Extras {
        facts: has("MLST") || has("MLSD"),
        dates: has("MFMT"),
    };
    if has("UTF8") {
        // Some servers only send names in UTF-8 when told to.
        let _ = ftp.opts("UTF8", Some("ON"));
    }
    ftp.transfer_type(FileType::Binary)
        .ctx(tr!("Server error", "Error del servidor"))?;
    let home = ftp.pwd().unwrap_or_else(|_| "/".into());
    Ok((live(Conn::Ftp(Box::new(ftp)), extras), home))
}

fn live(conn: Conn, extras: Extras) -> Live {
    Live {
        conn,
        extras,
        used: Instant::now(),
        suspect: false,
    }
}

/// Continues only if the server fingerprint is trusted. It is checked during
/// key exchange, before any credential is sent.
struct Check {
    trusted: Vec<String>,
    seen: Arc<Mutex<Option<String>>>,
}

impl client::Handler for Check {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let fingerprint = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.fingerprint(HashAlg::Sha256),
            PublicKeyOrCertificate::Certificate(c) => c.public_key().fingerprint(HashAlg::Sha256),
        }
        .to_string();
        let ok = self.trusted.contains(&fingerprint);
        *self.seen.lock().unwrap_or_else(|e| e.into_inner()) = Some(fingerprint);
        Ok(ok)
    }
}

fn load_known(path: &Path) -> HashMap<String, String> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

enum Handshake {
    Trusted(client::Handle<Check>, String),
    /// The server showed an identity nobody has accepted; nothing was sent to it.
    Unknown(String),
}

fn handshake(p: &ConnectParams, trusted: Vec<String>) -> Res<Handshake> {
    let addr = resolve(&p.host, port(p))?;
    let seen = Arc::new(Mutex::new(None));
    let handler = Check {
        trusted: trusted.clone(),
        seen: seen.clone(),
    };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(30)),
        ..Default::default()
    });
    let connected = wait(async { tokio::time::timeout(Duration::from_secs(20), client::connect(config, addr, handler)).await });
    let fingerprint = lock(&seen).clone();
    match connected {
        Err(_) => Err(tr!("The server is not responding", "El servidor no responde")),
        Ok(Ok(handle)) => fingerprint.map(|f| Handshake::Trusted(handle, f)).ok_or_else(|| {
            tr!(
                "The server offers no verifiable fingerprint",
                "El servidor no ofrece una huella verificable"
            )
        }),
        Ok(Err(e)) => match fingerprint.filter(|f| !trusted.contains(f)) {
            Some(f) => Ok(Handshake::Unknown(f)),
            None => Err(tr!("SSH negotiation failed: {e}", "Error en la negociación SSH: {e}")),
        },
    }
}

fn start_sftp(ssh: client::Handle<Check>) -> Res<(Live, String)> {
    let (sftp, home) = wait(async {
        let channel = ssh
            .channel_open_session()
            .await
            .ctx(tr!("Cannot open the channel", "No se puede abrir el canal"))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .ctx(tr!("The server does not support SFTP", "El servidor no admite SFTP"))?;
        let sftp = SftpSession::new(channel.into_stream())
            .await
            .ctx(tr!("The server does not support SFTP", "El servidor no admite SFTP"))?;
        sftp.set_timeout(30);
        let home = sftp
            .canonicalize(".")
            .await
            .map(|p| p.to_string())
            .unwrap_or_else(|_| "/".into());
        Ok::<_, String>((sftp, home))
    })?;
    Ok((live(Conn::Sftp { sftp, ssh }, Extras::default()), home))
}

async fn authenticate(ssh: &mut client::Handle<Check>, p: &ConnectParams) -> Res<()> {
    let user = p.user.as_str();
    let password = p.password.as_str();
    let explicit = p.key_path.as_deref().map(str::trim).filter(|k| !k.is_empty());
    let mut keys: Vec<std::path::PathBuf> = explicit.map(Into::into).into_iter().collect();
    // With no key and no password, try the usual keys in ~/.ssh.
    if explicit.is_none() && password.is_empty() {
        if let Ok(home) = std::env::var("USERPROFILE") {
            for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
                let path = Path::new(&home).join(".ssh").join(name);
                if path.is_file() {
                    keys.push(path);
                }
            }
        }
        if keys.is_empty() {
            return Err(tr!(
                "Enter a password or a key file",
                "Indica una contraseña o un archivo de clave"
            ));
        }
    }

    for path in &keys {
        let passphrase = (!password.is_empty()).then_some(password);
        let key = match russh::keys::load_secret_key(path, passphrase) {
            Ok(k) => k,
            Err(e) if explicit.is_some() => return Err(tr!("Cannot read the key: {e}", "No se puede leer la clave: {e}")),
            Err(_) => continue,
        };
        let hash = ssh
            .best_supported_rsa_hash()
            .await
            .ctx(tr!("SSH error", "Error SSH"))?
            .unwrap_or(Some(HashAlg::Sha256));
        let result = ssh
            .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
            .await
            .ctx(tr!("Authentication error", "Error autenticando"))?;
        if result.success() {
            return Ok(());
        }
    }
    if !keys.is_empty() {
        return Err(tr!("The key was not accepted", "La clave no ha sido aceptada"));
    }

    if ssh
        .authenticate_password(user, password)
        .await
        .ctx(tr!("Authentication error", "Error autenticando"))?
        .success()
    {
        return Ok(());
    }
    // Some servers only accept the "keyboard-interactive" variant.
    use client::KeyboardInteractiveAuthResponse as Kbd;
    let mut reply = ssh
        .authenticate_keyboard_interactive_start(user, None::<String>)
        .await
        .ctx(tr!("Authentication error", "Error autenticando"))?;
    for _ in 0..3 {
        match reply {
            Kbd::Success => return Ok(()),
            Kbd::InfoRequest { prompts, .. } => {
                let answers = vec![password.to_string(); prompts.len()];
                reply = ssh
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .ctx(tr!("Authentication error", "Error autenticando"))?;
            }
            Kbd::Failure { .. } => break,
        }
    }
    Err(tr!("Wrong user name or password", "Usuario o contraseña incorrectos"))
}

fn close(live: &mut Live) {
    match &mut live.conn {
        Conn::Ftp(f) => {
            let _ = f.quit();
        }
        Conn::Sftp { ssh, .. } => {
            let _ = wait(ssh.disconnect(russh::Disconnect::ByApplication, "", "en"));
        }
    }
}

pub fn disconnect(id: u32) {
    let removed = lock(&SESSIONS).remove(&id);
    if let Some(remote) = removed {
        if let Ok(mut live) = remote.main.try_lock() {
            close(&mut live);
        }
        for mut live in std::mem::take(&mut *lock(&remote.spare)) {
            close(&mut live);
        }
    }
}

fn session(id: u32) -> Res<Arc<Remote>> {
    lock(&SESSIONS).get(&id).cloned().ok_or_else(|| {
        tr!(
            "The connection is no longer open; connect again",
            "La conexión ya no está abierta; vuelve a conectar"
        )
    })
}

impl Live {
    fn alive(&mut self) -> bool {
        match &mut self.conn {
            Conn::Ftp(ftp) => ftp.noop().is_ok(),
            Conn::Sftp { sftp, ssh } => !ssh.is_closed() && wait(sftp.canonicalize(".")).is_ok(),
        }
    }

    fn run<T>(&mut self, remote: &Remote, f: impl FnOnce(&mut Live) -> Res<T>) -> Res<T> {
        if (self.suspect || self.used.elapsed() > FRESH) && !self.alive() {
            *self = reopen(remote)?;
        }
        let result = f(self);
        self.used = Instant::now();
        self.suspect = result.is_err();
        result
    }
}

fn with<T>(id: u32, path: &str, f: impl FnOnce(&mut Live) -> Res<T>) -> Res<T> {
    // A line break would allow injecting commands into the FTP channel.
    if path.contains(['\r', '\n', '\0']) {
        return Err(tr!("Invalid remote path", "Ruta remota no válida"));
    }
    let remote = session(id)?;
    // `None` outside a copy; inside one, the connection it already has, if any.
    let own = OWN.with(|o| o.borrow_mut().as_mut().map(|m| m.remove(&id)));
    if let Some(taken) = own {
        // The server may refuse a second connection: then the main one is shared.
        let mut own = taken.unwrap_or_else(|| {
            let spare = lock(&remote.spare).pop();
            // It has been idle: check it before a copy depends on it.
            let spare = spare.map(|live| Live { suspect: true, ..live });
            spare.or_else(|| reopen(&remote).ok())
        });
        let result = match own.as_mut() {
            Some(live) => live.run(&remote, f),
            None => lock(&remote.main).run(&remote, f),
        };
        OWN.with(|o| o.borrow_mut().as_mut().map(|m| m.insert(id, own)));
        return result;
    }
    let mut main = lock(&remote.main);
    main.run(&remote, f)
}

/// Like `with`, for questions that change nothing: if the server had dropped the
/// connection, it is opened again and the question repeated.
fn ask<T>(id: u32, path: &str, f: impl Fn(&mut Live) -> Res<T>) -> Res<T> {
    let remote = session(id)?;
    with(id, path, |live| {
        let answer = f(live);
        if answer.is_ok() || live.alive() {
            return answer;
        }
        *live = reopen(&remote)?;
        f(live)
    })
}

pub fn label(id: u32) -> String {
    session(id)
        .map(|s| s.label.clone())
        .unwrap_or_else(|_| tr!("disconnected", "desconectado"))
}

fn entry(id: u32, dir: &str, name: String) -> Entry {
    let loc = Loc::Remote {
        id,
        path: dir.to_string(),
    }
    .child(&name);
    Entry {
        hidden: name.starts_with('.'),
        path: loc.uri(),
        name,
        ..Default::default()
    }
}

fn valid_remote_name(n: &str) -> bool {
    !n.is_empty() && n != "." && n != ".." && !n.contains(['/', '\\', '\r', '\n'])
}

/// One line of an `MLSD` or `MLST` answer: `type=file;size=5;modify=2024…; name`.
/// Returns its kind and what is known about the item.
fn parse_facts(line: &str) -> Option<(String, Entry)> {
    let (facts, name) = line.trim_end_matches(['\r', '\n']).split_once(' ')?;
    let mut kind = String::new();
    let mut e = Entry {
        name: name.to_string(),
        ..Default::default()
    };
    for (key, value) in facts.split(';').filter_map(|f| f.split_once('=')) {
        match key.to_ascii_lowercase().as_str() {
            "type" => kind = value.to_ascii_lowercase(),
            "size" => e.size = value.parse().unwrap_or(0),
            "modify" => {
                e.modified = value
                    .get(..14)
                    .and_then(|v| chrono::NaiveDateTime::parse_from_str(v, "%Y%m%d%H%M%S").ok())
                    .map(|t| t.and_utc().timestamp_millis())
                    .unwrap_or(0)
            }
            _ => {}
        }
    }
    e.is_dir = matches!(kind.as_str(), "dir" | "cdir" | "pdir");
    e.is_link = kind.contains("link");
    (!kind.is_empty()).then_some((kind, e))
}

/// Everything `Entry` needs from what the server says about an item.
fn sftp_entry(sftp: &SftpSession, id: u32, dir: &str, name: String, mut meta: Metadata) -> Entry {
    let mut e = entry(id, dir, name);
    if meta.is_symlink() {
        e.is_link = true;
        if let Ok(target) = wait(sftp.metadata(join_remote(dir, &e.name))) {
            meta = target;
        }
    }
    e.is_dir = meta.is_dir();
    e.size = if e.is_dir { 0 } else { meta.size.unwrap_or(0) };
    e.modified = meta.mtime.map(|t| t as i64 * 1000).unwrap_or(0);
    e.readonly = meta.permissions.is_some_and(|p| p & 0o222 == 0);
    e
}

fn join_remote(dir: &str, name: &str) -> String {
    format!("{}/{name}", dir.trim_end_matches('/'))
}

pub fn list(id: u32, dir: &str) -> Res<Vec<Entry>> {
    ask(id, dir, |live| match &mut live.conn {
        Conn::Ftp(ftp) => {
            ftp.cwd(dir).ctx(tr!("Cannot open {dir}", "No se puede abrir {dir}"))?;
            let failed = || tr!("Cannot list {dir}", "No se puede listar {dir}");
            let found: Vec<Entry> = if live.extras.facts {
                let lines = ftp.mlsd(None).ctx(failed())?;
                lines
                    .iter()
                    .filter_map(|line| parse_facts(line))
                    .filter(|(kind, _)| kind != "cdir" && kind != "pdir")
                    .map(|(_, e)| e)
                    .collect()
            } else {
                let lines = ftp.list(None).ctx(failed())?;
                lines
                    .iter()
                    .filter_map(|line| suppaftp::list::File::from_str(line).ok())
                    .map(|f| Entry {
                        name: f.name().to_string(),
                        size: f.size() as u64,
                        modified: millis(f.modified()),
                        is_dir: f.is_directory(),
                        is_link: f.is_symlink(),
                        ..Default::default()
                    })
                    .collect()
            };
            let mut out = Vec::new();
            for mut e in found.into_iter().filter(|e| valid_remote_name(&e.name)) {
                if e.is_link {
                    e.is_dir = ftp.cwd(join_remote(dir, &e.name)).is_ok();
                }
                let base = entry(id, dir, e.name.clone());
                out.push(Entry {
                    path: base.path,
                    hidden: base.hidden,
                    size: if e.is_dir { 0 } else { e.size },
                    ..e
                });
            }
            Ok(out)
        }
        Conn::Sftp { sftp, .. } => {
            let items = wait(sftp.read_dir(dir)).ctx(tr!("Cannot open {dir}", "No se puede abrir {dir}"))?;
            Ok(items
                .map(|item| (item.file_name(), item.metadata()))
                .filter(|(name, _)| valid_remote_name(name))
                .map(|(name, meta)| sftp_entry(sftp, id, dir, name, meta))
                .collect())
        }
    })
}

/// Asks about one item without listing its folder. `None` if this server cannot.
fn stat_directly(id: u32, parent: &str, name: &str, path: &str) -> Res<Option<Option<Entry>>> {
    ask(id, path, |live| match &mut live.conn {
        Conn::Ftp(ftp) if live.extras.facts => match ftp.mlst(Some(path)) {
            Ok(line) => Ok(parse_facts(&line).filter(|(_, e)| !e.is_link).map(|(_, e)| {
                let base = entry(id, parent, name.to_string());
                Some(Entry {
                    name: base.name,
                    path: base.path,
                    hidden: base.hidden,
                    size: if e.is_dir { 0 } else { e.size },
                    ..e
                })
            })),
            Err(FtpError::UnexpectedResponse(r)) if r.status == Status::FileUnavailable => Ok(Some(None)),
            Err(_) => Ok(None),
        },
        Conn::Ftp(_) => Ok(None),
        Conn::Sftp { sftp, .. } => match wait(sftp.symlink_metadata(path)) {
            Ok(meta) => Ok(Some(Some(sftp_entry(sftp, id, parent, name.to_string(), meta)))),
            Err(russh_sftp::client::error::Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => Ok(Some(None)),
            Err(e) => Err(format!("{path}: {e}")),
        },
    })
}

pub fn stat(id: u32, path: &str) -> Res<Option<Entry>> {
    let loc = Loc::Remote {
        id,
        path: path.to_string(),
    };
    let Some(Loc::Remote { path: parent, .. }) = loc.parent() else {
        session(id)?;
        return Ok(Some(Entry {
            name: "/".into(),
            path: loc.uri(),
            is_dir: true,
            ..Default::default()
        }));
    };
    let name = loc.name();
    if let Some(found) = stat_directly(id, &parent, &name, path)? {
        return Ok(found);
    }
    Ok(list(id, &parent)?.into_iter().find(|e| e.name == name))
}

pub fn read_to(id: u32, path: &str, w: &mut dyn Write) -> Res<()> {
    with(id, path, |live| match &mut live.conn {
        Conn::Ftp(ftp) => {
            let mut stream = ftp
                .retr_as_stream(path)
                .ctx(tr!("Cannot read {path}", "No se puede leer {path}"))?;
            let copied = pipe(&mut stream, w);
            // The transfer must be closed even if it failed, or the channel stays blocked.
            let finished = ftp.finalize_retr_stream(stream);
            copied.ctx(tr!("Error downloading {path}", "Error descargando {path}"))?;
            finished.ctx(tr!("Error downloading {path}", "Error descargando {path}"))
        }
        Conn::Sftp { sftp, .. } => {
            let mut f = wait(sftp.open(path)).ctx(tr!("Cannot read {path}", "No se puede leer {path}"))?;
            let mut buf = vec![0u8; 256 * 1024];
            loop {
                let n = wait(f.read(&mut buf)).ctx(tr!("Error downloading {path}", "Error descargando {path}"))?;
                if n == 0 {
                    break;
                }
                w.write_all(&buf[..n])
                    .ctx(tr!("Error downloading {path}", "Error descargando {path}"))?;
            }
            w.flush().ctx(tr!("Error downloading {path}", "Error descargando {path}"))
        }
    })
}

pub fn write_from(id: u32, path: &str, r: &mut dyn Read) -> Res<()> {
    with(id, path, |live| match &mut live.conn {
        Conn::Ftp(ftp) => {
            let mut stream = ftp
                .put_with_stream(path)
                .ctx(tr!("Cannot create {path}", "No se puede crear {path}"))?;
            let copied = pipe(r, &mut stream);
            let finished = ftp.finalize_put_stream(stream);
            copied.ctx(tr!("Error uploading {path}", "Error subiendo {path}"))?;
            finished.ctx(tr!("Error uploading {path}", "Error subiendo {path}"))
        }
        Conn::Sftp { sftp, .. } => {
            let mut f = wait(sftp.create(path)).ctx(tr!("Cannot create {path}", "No se puede crear {path}"))?;
            let mut buf = vec![0u8; 256 * 1024];
            loop {
                let n = r.read(&mut buf).ctx(tr!("Error uploading {path}", "Error subiendo {path}"))?;
                if n == 0 {
                    break;
                }
                wait(f.write_all(&buf[..n])).ctx(tr!("Error uploading {path}", "Error subiendo {path}"))?;
            }
            wait(f.shutdown()).ctx(tr!("Error uploading {path}", "Error subiendo {path}"))
        }
    })
}

pub fn mkdir(id: u32, path: &str) -> Res<()> {
    with(id, path, |live| match &mut live.conn {
        Conn::Ftp(ftp) => ftp.mkdir(path).ctx(tr!("Cannot create {path}", "No se puede crear {path}")),
        Conn::Sftp { sftp, .. } => wait(sftp.create_dir(path)).ctx(tr!("Cannot create {path}", "No se puede crear {path}")),
    })
}

pub fn remove_file(id: u32, path: &str) -> Res<()> {
    with(id, path, |live| match &mut live.conn {
        Conn::Ftp(ftp) => ftp.rm(path).ctx(tr!("Cannot delete {path}", "No se puede borrar {path}")),
        Conn::Sftp { sftp, .. } => wait(sftp.remove_file(path)).ctx(tr!("Cannot delete {path}", "No se puede borrar {path}")),
    })
}

pub fn remove_dir(id: u32, path: &str) -> Res<()> {
    with(id, path, |live| match &mut live.conn {
        Conn::Ftp(ftp) => {
            let _ = ftp.cwd("/");
            ftp.rmdir(path).ctx(tr!("Cannot delete {path}", "No se puede borrar {path}"))
        }
        Conn::Sftp { sftp, .. } => wait(sftp.remove_dir(path)).ctx(tr!("Cannot delete {path}", "No se puede borrar {path}")),
    })
}

pub fn rename(id: u32, from: &str, to: &str) -> Res<()> {
    if to.contains(['\r', '\n', '\0']) {
        return Err(tr!("Invalid remote path", "Ruta remota no válida"));
    }
    with(id, from, |live| match &mut live.conn {
        Conn::Ftp(ftp) => ftp
            .rename(from, to)
            .ctx(tr!("Cannot rename {from}", "No se puede renombrar {from}")),
        Conn::Sftp { sftp, .. } => wait(sftp.rename(from, to)).ctx(tr!("Cannot rename {from}", "No se puede renombrar {from}")),
    })
}

/// The file a symbolic link leads to, so that editing does not replace the link.
pub fn real_path(id: u32, path: &str) -> String {
    with(id, path, |live| match &mut live.conn {
        Conn::Ftp(_) => Ok(path.to_string()),
        Conn::Sftp { sftp, .. } => Ok(wait(sftp.canonicalize(path))
            .map(|p| p.to_string())
            .unwrap_or_else(|_| path.to_string())),
    })
    .unwrap_or_else(|_| path.to_string())
}

/// Best effort: a server that cannot do it keeps the time of the upload.
pub fn set_modified(id: u32, path: &str, ms: i64) {
    let _ = with(id, path, |live| {
        match &mut live.conn {
            Conn::Ftp(ftp) => {
                if let Some(t) = chrono::DateTime::from_timestamp_millis(ms).filter(|_| live.extras.dates) {
                    let _ = ftp.custom_command(format!("MFMT {} {path}", t.format("%Y%m%d%H%M%S")), &[Status::File]);
                }
            }
            Conn::Sftp { sftp, .. } => {
                if let Ok(seconds) = u32::try_from(ms / 1000) {
                    let dates = Metadata {
                        atime: Some(seconds),
                        mtime: Some(seconds),
                        ..Metadata::empty()
                    };
                    let _ = wait(sftp.set_metadata(path, dates));
                }
            }
        }
        Ok(())
    });
}

type Rename<'a> = Box<dyn FnMut(&str, &str) -> Res<()> + 'a>;

/// Puts the finished file `new` in the place of `dest`. At no point is the old
/// version gone before the new one is in place, or it is put back.
pub fn replace(id: u32, new: &str, dest: &str) -> Res<()> {
    let failed = || tr!("Cannot write {dest}", "No se puede escribir {dest}");
    with(id, dest, |live| {
        let mut rename: Rename = match &mut live.conn {
            Conn::Ftp(ftp) => Box::new(|from, to| ftp.rename(from, to).ctx(failed())),
            Conn::Sftp { sftp, .. } => {
                if let Some(mode) = wait(sftp.metadata(dest)).ok().and_then(|m| m.permissions) {
                    let same = Metadata {
                        permissions: Some(mode & 0o7777),
                        ..Metadata::empty()
                    };
                    let _ = wait(sftp.set_metadata(new, same));
                }
                if wait(sftp.posix_rename(new, dest)).unwrap_or(false) {
                    return Ok(());
                }
                Box::new(|from, to| wait(sftp.rename(from, to)).ctx(failed()))
            }
        };
        // Many servers replace the destination by themselves.
        let Err(error) = rename(new, dest) else { return Ok(()) };
        let old = format!("{new}.old");
        if rename(dest, &old).is_err() {
            return Err(error);
        }
        if let Err(error) = rename(new, dest) {
            rename(&old, dest)?;
            return Err(error);
        }
        drop(rename);
        let _ = match &mut live.conn {
            Conn::Ftp(ftp) => ftp.rm(&old).map_err(|e| e.to_string()),
            Conn::Sftp { sftp, .. } => wait(sftp.remove_file(&old)).map_err(|e| e.to_string()),
        };
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_listings_are_understood() {
        let (kind, e) = parse_facts("type=file;size=1234;modify=20240229123456.789;unix.mode=0644; a; b  c.txt\r\n").unwrap();
        assert_eq!(
            (kind.as_str(), e.name.as_str(), e.size, e.is_dir),
            ("file", "a; b  c.txt", 1234, false)
        );
        assert_eq!(e.modified, 1_709_210_096_000);
        let (_, e) = parse_facts("Type=dir;Modify=20240101000000; año").unwrap();
        assert!(e.is_dir && e.name == "año");
        let (_, e) = parse_facts("type=OS.unix=slink:/target; link").unwrap();
        assert!(e.is_link && !e.is_dir);
        assert!(parse_facts("-rw-r--r-- 1 user group 5 Jan 1 2024 file.txt").is_none());
    }
}
