//! Windows-specific functions: drives, clipboard, copy and open.

use crate::model::*;
use clipboard_win::{options, raw, Clipboard};
use serde::Serialize;
use std::ffi::{c_void, OsStr};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Security::Credentials as cred;
use windows_sys::Win32::Storage::FileSystem as fsys;
use windows_sys::Win32::System::Diagnostics::Debug::{SetErrorMode, SEM_FAILCRITICALERRORS};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(Some(0)).collect()
}

/// Keeps a secret in the Windows Credential Manager, encrypted for this user.
pub fn credential_save(target: &str, secret: &str) -> Res<()> {
    let mut target = wide(target);
    let mut blob = secret.as_bytes().to_vec();
    // SAFETY: all pointers refer to buffers that outlive the call.
    let ok = unsafe {
        let mut c: cred::CREDENTIALW = std::mem::zeroed();
        c.Type = cred::CRED_TYPE_GENERIC;
        c.TargetName = target.as_mut_ptr();
        c.CredentialBlobSize = blob.len() as u32;
        c.CredentialBlob = blob.as_mut_ptr();
        c.Persist = cred::CRED_PERSIST_LOCAL_MACHINE;
        cred::CredWriteW(&c, 0)
    };
    if ok == 0 {
        return Err(io::Error::last_os_error()).ctx(tr!(
            "Cannot save the token in Windows",
            "No se puede guardar el token en Windows"
        ));
    }
    Ok(())
}

pub fn credential_load(target: &str) -> Option<String> {
    let target = wide(target);
    let mut found: *mut cred::CREDENTIALW = std::ptr::null_mut();
    // SAFETY: on success `found` points to a credential that CredFree releases.
    unsafe {
        if cred::CredReadW(target.as_ptr(), cred::CRED_TYPE_GENERIC, 0, &mut found) == 0 {
            return None;
        }
        let blob = std::slice::from_raw_parts((*found).CredentialBlob, (*found).CredentialBlobSize as usize);
        let secret = String::from_utf8(blob.to_vec()).ok();
        cred::CredFree(found as *const c_void);
        secret.filter(|s| !s.is_empty())
    }
}

pub fn credential_delete(target: &str) {
    let target = wide(target);
    // SAFETY: `target` is a NUL-terminated string.
    unsafe {
        cred::CredDeleteW(target.as_ptr(), cred::CRED_TYPE_GENERIC, 0);
    }
}

/// Prefixes long paths with `\\?\` for the Win32 APIs.
fn wide_path(p: &Path) -> Vec<u16> {
    let s = p.to_string_lossy();
    if s.len() < 240 || s.starts_with(r"\\?\") {
        return wide(p);
    }
    match s.strip_prefix(r"\\") {
        Some(unc) => wide(format!(r"\\?\UNC\{unc}")),
        None => wide(format!(r"\\?\{s}")),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    pub path: String,
    pub letter: char,
    pub label: String,
    pub kind: &'static str,
    pub free: u64,
    pub total: u64,
}

pub fn drives() -> Vec<Drive> {
    let mut out = Vec::new();
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS);
        let mask = fsys::GetLogicalDrives();
        for i in 0..26u8 {
            if mask & (1 << i) == 0 {
                continue;
            }
            let letter = (b'A' + i) as char;
            let path = format!("{letter}:\\");
            let root = wide(&path);
            let kind = match fsys::GetDriveTypeW(root.as_ptr()) {
                2 => "removable",
                3 => "fixed",
                4 => "network",
                5 => "cdrom",
                _ => "other",
            };
            let mut label = [0u16; 261];
            let (mut free, mut total) = (0u64, 0u64);
            // Disconnected network drives can take very long: do not query them.
            if kind != "network" {
                if fsys::GetVolumeInformationW(
                    root.as_ptr(),
                    label.as_mut_ptr(),
                    label.len() as u32,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    0,
                ) == 0
                {
                    label[0] = 0;
                }
                fsys::GetDiskFreeSpaceExW(root.as_ptr(), &mut free, &mut total, std::ptr::null_mut());
            }
            let len = label.iter().position(|&c| c == 0).unwrap_or(0);
            out.push(Drive {
                path,
                letter,
                label: String::from_utf16_lossy(&label[..len]),
                kind,
                free,
                total,
            });
        }
    }
    out
}

pub fn free_space(p: &Path) -> Option<(u64, u64)> {
    let dir = wide_path(p);
    let (mut free, mut total) = (0u64, 0u64);
    let ok = unsafe { fsys::GetDiskFreeSpaceExW(dir.as_ptr(), &mut free, &mut total, std::ptr::null_mut()) };
    (ok != 0).then_some((free, total))
}

fn identity(p: &Path) -> Option<(u32, u64)> {
    let f = std::fs::OpenOptions::new()
        .access_mode(0)
        // FILE_FLAG_BACKUP_SEMANTICS, required for folders.
        .custom_flags(0x0200_0000)
        .open(p)
        .ok()?;
    let mut info: fsys::BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { fsys::GetFileInformationByHandle(f.as_raw_handle() as HANDLE, &mut info) };
    let index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    (ok != 0 && index != 0).then_some((info.dwVolumeSerialNumber, index))
}

/// Is it the same file, even when reached through different paths?
pub fn same_file(a: &Path, b: &Path) -> bool {
    matches!((identity(a), identity(b)), (Some(x), Some(y)) if x == y)
}

unsafe extern "system" fn on_progress(
    _total: i64,
    transferred: i64,
    _stream_size: i64,
    _stream_done: i64,
    _stream: u32,
    _reason: u32,
    _source: HANDLE,
    _dest: HANDLE,
    data: *const c_void,
) -> u32 {
    // SAFETY: `data` points to the closure in `copy_file`, alive for the whole copy.
    let callback = &mut *(data as *mut &mut dyn FnMut(u64) -> bool);
    if callback(transferred as u64) {
        0 // PROGRESS_CONTINUE
    } else {
        1 // PROGRESS_CANCEL
    }
}

/// Copies with `CopyFileExW`: keeps dates, attributes and alternate streams.
pub fn copy_file(src: &Path, dst: &Path, progress: &mut dyn FnMut(u64) -> bool) -> io::Result<()> {
    let (s, d) = (wide_path(src), wide_path(dst));
    let mut callback: &mut dyn FnMut(u64) -> bool = progress;
    let ok = unsafe {
        fsys::CopyFileExW(
            s.as_ptr(),
            d.as_ptr(),
            Some(on_progress),
            &mut callback as *mut _ as *const c_void,
            std::ptr::null_mut(),
            1, // COPY_FILE_FAIL_IF_EXISTS
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Replaces `target` with `with`, keeping the attributes and permissions of `target`.
/// If it fails, at least one of the two files still holds its contents.
pub fn replace_file(target: &Path, with: &Path) -> io::Result<()> {
    if !target.exists() {
        return std::fs::rename(with, target);
    }
    let (t, w) = (wide_path(target), wide_path(with));
    let ok = unsafe {
        fsys::ReplaceFileW(
            t.as_ptr(),
            w.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok != 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // Some network drives cannot do it, and it may also stop half way, with
    // `target` already gone: a plain rename settles both cases.
    if with.exists() && std::fs::rename(with, target).is_ok() {
        return Ok(());
    }
    Err(error)
}

/// The mark Windows puts on files that come from the Internet.
fn zone_stream(p: &Path) -> std::path::PathBuf {
    let mut name = p.as_os_str().to_os_string();
    name.push(":Zone.Identifier");
    name.into()
}

/// A file taken out of a downloaded archive is as untrusted as the archive.
pub fn copy_zone(from: &Path, to: &Path) {
    if let Ok(mark) = std::fs::read(zone_stream(from)) {
        // Writing the mark counts as changing the file: keep its date.
        let date = std::fs::metadata(to).and_then(|m| m.modified());
        let _ = std::fs::write(zone_stream(to), mark);
        if let (Ok(date), Ok(f)) = (date, std::fs::File::options().write(true).open(to)) {
            let _ = f.set_modified(date);
        }
    }
}

#[derive(Serialize)]
pub struct ClipboardFiles {
    pub paths: Vec<String>,
    pub cut: bool,
}

const DROPEFFECT_COPY: u32 = 1;
const DROPEFFECT_MOVE: u32 = 2;

/// Puts the files on the Windows clipboard (compatible with File Explorer).
pub fn clipboard_set(paths: &[String], cut: bool) -> Res<()> {
    let _guard = Clipboard::new_attempts(10).ctx(tr!("The clipboard is busy", "Portapapeles ocupado"))?;
    raw::empty().ctx(tr!("Clipboard", "Portapapeles"))?;
    if paths.is_empty() {
        return Ok(());
    }
    raw::set_file_list_with(paths, options::NoClear).ctx(tr!("Clipboard", "Portapapeles"))?;
    if let Some(format) = raw::register_format("Preferred DropEffect") {
        let effect = if cut { DROPEFFECT_MOVE } else { DROPEFFECT_COPY };
        raw::set_without_clear(format.get(), &effect.to_le_bytes()).ctx(tr!("Clipboard", "Portapapeles"))?;
    }
    Ok(())
}

pub fn clipboard_text(text: &str) -> Res<()> {
    clipboard_win::set_clipboard_string(text).ctx(tr!("Clipboard", "Portapapeles"))
}

/// Changes only these two attributes and keeps the rest.
pub fn set_attributes(p: &Path, readonly: bool, hidden: bool) -> io::Result<()> {
    let path = wide_path(p);
    // SAFETY: `path` is a NUL-terminated string.
    unsafe {
        let old = fsys::GetFileAttributesW(path.as_ptr());
        if old == fsys::INVALID_FILE_ATTRIBUTES {
            return Err(io::Error::last_os_error());
        }
        let set = |bits: u32, flag: u32, on: bool| if on { bits | flag } else { bits & !flag };
        let new = set(
            set(old, fsys::FILE_ATTRIBUTE_READONLY, readonly),
            fsys::FILE_ATTRIBUTE_HIDDEN,
            hidden,
        );
        if fsys::SetFileAttributesW(path.as_ptr(), new) == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn clipboard_get() -> Res<ClipboardFiles> {
    let _guard = Clipboard::new_attempts(10).ctx(tr!("The clipboard is busy", "Portapapeles ocupado"))?;
    let mut paths: Vec<String> = Vec::new();
    // CF_HDROP
    if !raw::is_format_avail(15) || raw::get_file_list(&mut paths).is_err() {
        return Ok(ClipboardFiles {
            paths: Vec::new(),
            cut: false,
        });
    }
    let mut cut = false;
    if let Some(format) = raw::register_format("Preferred DropEffect") {
        let mut data = [0u8; 4];
        if raw::is_format_avail(format.get()) && raw::get(format.get(), &mut data).is_ok() {
            cut = u32::from_le_bytes(data) & DROPEFFECT_MOVE != 0;
        }
    }
    Ok(ClipboardFiles { paths, cut })
}

/// Opens with the associated program, or asks which one to use if there is none.
pub fn open(path: &Path) -> Res<()> {
    const NO_ASSOCIATION: isize = 31;
    const CANCELLED: i32 = 1223;
    let file = wide(path);
    let dir = path.parent().map(wide);
    let run = |verb: Option<&str>| {
        let verb = verb.map(wide);
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                file.as_ptr(),
                std::ptr::null(),
                dir.as_ref().map_or(std::ptr::null(), |d| d.as_ptr()),
                SW_SHOWNORMAL,
            )
        };
        (result as isize, io::Error::last_os_error())
    };
    let mut result = run(None);
    if result.0 == NO_ASSOCIATION {
        result = run(Some("openas"));
    }
    let (code, error) = result;
    // The user said no to the administrator prompt: nothing went wrong.
    if code > 32 || error.raw_os_error() == Some(CANCELLED) {
        Ok(())
    } else {
        Err(tr!(
            "Cannot open {}: {error}",
            "No se puede abrir {}: {error}",
            path.display()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes and removes its own entry in the Credential Manager: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn a_secret_survives_the_credential_manager() {
        let target = format!("Commander:test-{}", std::process::id());
        credential_save(&target, "made-up secret ñ").unwrap();
        let found = credential_load(&target);
        credential_delete(&target);
        assert_eq!(found.as_deref(), Some("made-up secret ñ"));
        assert_eq!(credential_load(&target), None);
    }
}
