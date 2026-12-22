//! Shared types: directory entries and locations (disk, ZIP, remote server, GitHub).

use serde::Serialize;
use std::path::PathBuf;

pub type Res<T> = Result<T, String>;

pub trait Ctx<T> {
    fn ctx(self, what: impl std::fmt::Display) -> Res<T>;
}

impl<T, E: std::fmt::Display> Ctx<T> for Result<T, E> {
    fn ctx(self, what: impl std::fmt::Display) -> Res<T> {
        self.map_err(|e| format!("{what}: {e}"))
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// Milliseconds since 1970. 0 if unknown.
    pub modified: i64,
    pub is_dir: bool,
    pub hidden: bool,
    pub system: bool,
    pub readonly: bool,
    pub is_link: bool,
    /// Only in the cloud (OneDrive): reading it downloads it.
    pub offline: bool,
}

/// A location in any of the supported file systems.
///
/// As text: `C:\folder`, `zip:C:\a.zip|inside/x`, `remote:3|/home/x` or
/// `github:repository/folder` (`github:` alone lists the repositories).
/// The `|` separator cannot appear in a Windows name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Loc {
    Local(PathBuf),
    Zip { archive: PathBuf, inner: String },
    Remote { id: u32, path: String },
    Github { path: String },
}

impl Loc {
    pub fn parse(uri: &str) -> Res<Loc> {
        if let Some(rest) = uri.strip_prefix("zip:") {
            let (archive, inner) = rest
                .split_once('|')
                .ok_or_else(|| tr!("Invalid ZIP path", "Ruta ZIP no válida"))?;
            return Ok(Loc::Zip {
                archive: PathBuf::from(archive),
                inner: inner.trim_matches('/').to_string(),
            });
        }
        if let Some(rest) = uri.strip_prefix("remote:") {
            let (id, path) = rest
                .split_once('|')
                .ok_or_else(|| tr!("Invalid remote path", "Ruta remota no válida"))?;
            let id = id.parse().map_err(|_| tr!("Invalid connection", "Conexión no válida"))?;
            let path = if path.is_empty() { "/" } else { path };
            return Ok(Loc::Remote {
                id,
                path: path.to_string(),
            });
        }
        if let Some(path) = uri.strip_prefix("github:") {
            return Ok(Loc::Github {
                path: path.trim_matches('/').to_string(),
            });
        }
        let mut s = uri.replace('/', "\\");
        if s.len() == 2 && s.ends_with(':') {
            s.push('\\');
        }
        let p = PathBuf::from(&s);
        if !p.is_absolute() {
            return Err(tr!("Invalid path: {uri}", "Ruta no válida: {uri}"));
        }
        Ok(Loc::Local(p))
    }

    pub fn uri(&self) -> String {
        match self {
            Loc::Local(p) => p.to_string_lossy().into_owned(),
            Loc::Zip { archive, inner } => format!("zip:{}|{}", archive.to_string_lossy(), inner),
            Loc::Remote { id, path } => format!("remote:{id}|{path}"),
            Loc::Github { path } => format!("github:{path}"),
        }
    }

    pub fn child(&self, name: &str) -> Loc {
        match self {
            Loc::Local(p) => Loc::Local(p.join(name)),
            Loc::Zip { archive, inner } => Loc::Zip {
                archive: archive.clone(),
                inner: join_inner(inner, name),
            },
            Loc::Remote { id, path } => Loc::Remote {
                id: *id,
                path: format!("{}/{}", path.trim_end_matches('/'), name),
            },
            Loc::Github { path } => Loc::Github {
                path: join_inner(path, name),
            },
        }
    }

    pub fn parent(&self) -> Option<Loc> {
        match self {
            Loc::Local(p) => p.parent().map(|p| Loc::Local(p.to_path_buf())),
            Loc::Zip { archive, inner } => {
                if inner.is_empty() {
                    archive.parent().map(|p| Loc::Local(p.to_path_buf()))
                } else {
                    let up = inner.rsplit_once('/').map(|(a, _)| a).unwrap_or("");
                    Some(Loc::Zip {
                        archive: archive.clone(),
                        inner: up.to_string(),
                    })
                }
            }
            Loc::Remote { id, path } => {
                let t = path.trim_end_matches('/');
                if t.is_empty() {
                    return None;
                }
                let up = t.rsplit_once('/').map(|(a, _)| a).unwrap_or("");
                let up = if up.is_empty() { "/" } else { up };
                Some(Loc::Remote {
                    id: *id,
                    path: up.to_string(),
                })
            }
            Loc::Github { path } => (!path.is_empty()).then(|| Loc::Github {
                path: path.rsplit_once('/').map(|(a, _)| a).unwrap_or("").to_string(),
            }),
        }
    }

    pub fn name(&self) -> String {
        match self {
            Loc::Local(p) => p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.to_string_lossy().into_owned()),
            Loc::Zip { archive, inner } => {
                if inner.is_empty() {
                    Loc::Local(archive.clone()).name()
                } else {
                    inner.rsplit('/').next().unwrap_or("").to_string()
                }
            }
            Loc::Remote { path, .. } => path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string(),
            Loc::Github { path } => path.rsplit('/').next().unwrap_or("").to_string(),
        }
    }
}

pub fn join_inner(inner: &str, name: &str) -> String {
    if inner.is_empty() {
        name.to_string()
    } else {
        format!("{inner}/{name}")
    }
}

/// A name that is valid as a Windows path component. Applied to what the user
/// types and to every name coming from a ZIP or a server, so that none of them
/// can ever write outside the destination folder.
pub fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.ends_with('.')
        && !name.ends_with(' ')
        && !name.chars().any(|c| c.is_control() || "\\/:*?\"<>|".contains(c))
}

pub fn check_name(name: &str) -> Res<()> {
    if safe_name(name) {
        Ok(())
    } else {
        Err(tr!(
            "Not a valid Windows name: “{name}”",
            "Nombre no válido en Windows: «{name}»"
        ))
    }
}

pub fn millis(t: std::time::SystemTime) -> i64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn from_millis(ms: i64) -> Option<std::time::SystemTime> {
    (ms > 0).then(|| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms as u64))
}
