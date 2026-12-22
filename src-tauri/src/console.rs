//! Bottom command line: runs `cmd` commands in the active folder.

use crate::model::*;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use tauri::{AppHandle, Emitter};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

static RUNNING: LazyLock<Mutex<HashMap<u32, u32>>> = LazyLock::new(Default::default);

#[derive(Serialize, Clone)]
struct Output {
    id: u32,
    text: String,
}

#[derive(Serialize, Clone)]
struct Done {
    id: u32,
    code: Option<i32>,
}

fn forward(app: AppHandle, id: u32, stream: impl Read + Send + 'static) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let mut line = Vec::new();
        let mut pending = String::new();
        let mut last = std::time::Instant::now();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => pending.push_str(&String::from_utf8_lossy(&line)),
            }
            // Lines are batched so the interface is not flooded.
            if reader.buffer().is_empty() || last.elapsed().as_millis() > 100 || pending.len() > 16_000 {
                let _ = app.emit(
                    "cmd-output",
                    Output {
                        id,
                        text: std::mem::take(&mut pending),
                    },
                );
                last = std::time::Instant::now();
            }
        }
        if !pending.is_empty() {
            let _ = app.emit("cmd-output", Output { id, text: pending });
        }
    })
}

/// `cmd` cannot start in a network folder: it would silently run the command in
/// `C:\Windows`. `pushd` gives the folder a temporary drive letter instead.
fn shell(cwd: &str, command: &str) -> Command {
    let mut shell = Command::new("cmd.exe");
    if cwd.starts_with(r"\\") {
        shell
            .raw_arg(format!(
                "/D /S /C \"chcp 65001>nul & (pushd \"%COMMANDER_CWD%\" || exit 1) & {command} & popd\""
            ))
            .env("COMMANDER_CWD", cwd)
            .current_dir(std::env::temp_dir());
    } else {
        shell
            .raw_arg(format!("/D /S /C \"chcp 65001>nul & {command}\""))
            .current_dir(cwd);
    }
    shell
}

pub fn run(app: AppHandle, id: u32, cwd: &str, command: &str) -> Res<()> {
    let mut child = shell(cwd, command)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .ctx(tr!("Cannot run the command", "No se puede ejecutar"))?;
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).insert(id, child.id());
    let out = child.stdout.take().map(|s| forward(app.clone(), id, s));
    let err = child.stderr.take().map(|s| forward(app.clone(), id, s));
    std::thread::spawn(move || {
        let status = child.wait().ok();
        for t in [out, err].into_iter().flatten() {
            let _ = t.join();
        }
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        let _ = app.emit(
            "cmd-done",
            Done {
                id,
                code: status.and_then(|s| s.code()),
            },
        );
    });
    Ok(())
}

pub fn kill(id: u32) -> Res<()> {
    let pid = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).get(&id).copied();
    if let Some(pid) = pid {
        Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .ctx(tr!("Cannot stop the command", "No se puede detener"))?;
    }
    Ok(())
}

/// Stops everything that is still running, when the application closes.
pub fn kill_all() {
    let ids: Vec<u32> = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).keys().copied().collect();
    for id in ids {
        let _ = kill(id);
    }
}

/// Opens a real terminal in the folder (Windows Terminal or cmd).
pub fn open_terminal(cwd: &str) -> Res<()> {
    // Windows Terminal takes `;` as the start of another command.
    if Command::new("wt.exe").args(["-d", &cwd.replace(';', r"\;")]).spawn().is_ok() {
        return Ok(());
    }
    Command::new("cmd.exe")
        .current_dir(cwd)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map(|_| ())
        .ctx(tr!("Cannot open the terminal", "No se puede abrir la terminal"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs in the folder it is given or not at all, never somewhere else.
    #[test]
    fn a_command_never_runs_in_another_folder() {
        let dir = std::env::temp_dir().join(format!("cmdr-console-{} & x", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let printed = |cwd: &str| {
            let out = shell(cwd, "dir /b").output().unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        std::fs::write(dir.join("here.txt"), "").unwrap();
        assert_eq!(printed(&dir.to_string_lossy()), "here.txt");
        let network = dir.to_string_lossy().replacen("C:", r"\\localhost\c$", 1);
        if std::fs::read_dir(&network).is_ok() {
            assert_eq!(printed(&network), "here.txt");
        }
        assert_eq!(printed(r"\\127.0.0.1\no-such-share\folder"), "");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
