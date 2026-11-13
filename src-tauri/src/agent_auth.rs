//! Sign-in status, sign-in and sign-out for the coding-agent CLIs other than Claude (whose
//! accounts live in `claude_accounts`). Every command is a fixed literal from `PLANS`; the
//! frontend only names the agent and the action.
//!
//! Sign-ins run in a hidden PTY: the CLIs check for a terminal before printing their device code
//! or opening the browser. The output streams as `agent-auth://{agent}` so the page can show the
//! link and code they print.

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::cli_resolver;

/// How Athena checks one agent's sign-in.
#[derive(Clone, Copy)]
enum StatusCheck {
    /// Exit code 0 of this command means signed in.
    Command(&'static [&'static str]),
    /// A file under the home folder that exists only while signed in.
    File(&'static str),
    /// A folder under the home folder that holds credential files while signed in.
    NonEmptyDir(&'static str),
    /// The token the Antigravity app keeps in the system keyring.
    AntigravityKeyring,
}

struct Plan {
    agent: &'static str,
    binary: &'static str,
    status: StatusCheck,
    login: Option<&'static [&'static str]>,
    logout: Option<&'static [&'static str]>,
}

const PLANS: &[Plan] = &[
    Plan {
        agent: "codex",
        binary: "codex",
        status: StatusCheck::Command(&["login", "status"]),
        login: Some(&["login"]),
        logout: Some(&["logout"]),
    },
    Plan {
        agent: "kimi",
        binary: "kimi",
        status: StatusCheck::NonEmptyDir(".kimi-code/credentials"),
        login: Some(&["login"]),
        logout: None,
    },
    Plan {
        agent: "grok",
        binary: "grok",
        status: StatusCheck::File(".grok/auth.json"),
        login: Some(&["login", "--oauth"]),
        logout: Some(&["logout"]),
    },
    Plan {
        agent: "antigravity",
        binary: "agy",
        status: StatusCheck::AntigravityKeyring,
        login: None,
        logout: None,
    },
];

/// Kimi asks which site to sign in to; these are the only accepted answers.
const KIMI_REGIONS: &[&str] = &["global", "mainland-cn"];
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuthStatus {
    pub agent: String,
    pub installed: bool,
    /// False when the CLI is installed but the system kills it on launch (an incompatible build).
    pub runnable: bool,
    pub logged_in: Option<bool>,
    /// The CLI keeps credentials, but the provider rejects them; signing in again fixes it.
    pub expired: bool,
    pub can_login: bool,
    pub can_logout: bool,
}

#[derive(Default)]
pub struct AgentLogins {
    running: Mutex<HashMap<String, Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>>>,
}

fn plan_for(agent: &str) -> Result<&'static Plan, String> {
    PLANS
        .iter()
        .find(|plan| plan.agent == agent)
        .ok_or_else(|| "unknown_agent".to_string())
}

fn program_for(plan: &Plan) -> Option<PathBuf> {
    cli_resolver::find_windows_cli_launcher(plan.binary)
}

fn plain_command(program: &PathBuf, args: &[&str]) -> Command {
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    let mut command = crate::claude_chat::build_command(program, &args, "");
    command.stdin(Stdio::null());
    command
}

/// Runs a short command with a deadline; None when it hung or could not start.
fn run_with_timeout(mut command: Command, timeout: Duration) -> Option<(Option<i32>, bool)> {
    command.stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                #[cfg(unix)]
                let killed = {
                    use std::os::unix::process::ExitStatusExt;
                    status.signal() == Some(9)
                };
                #[cfg(not(unix))]
                let killed = false;
                return Some((status.code(), killed));
            }
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => return None,
        }
    }
}

fn status_of(plan: &Plan) -> AgentAuthStatus {
    let mut status = AgentAuthStatus {
        agent: plan.agent.to_string(),
        installed: false,
        runnable: false,
        logged_in: None,
        expired: false,
        can_login: false,
        can_logout: false,
    };
    let Some(program) = program_for(plan) else {
        return status;
    };
    status.installed = true;
    // Some builds are refused by the system on launch (signal 9); say so instead of failing.
    status.runnable = match run_with_timeout(
        plain_command(&program, &["--version"]),
        Duration::from_secs(15),
    ) {
        Some((_, true)) => false,
        Some(_) | None => true,
    };
    let home = dirs_next::home_dir();
    status.logged_in = match plan.status {
        StatusCheck::Command(args) if status.runnable => {
            run_with_timeout(plain_command(&program, args), Duration::from_secs(20))
                .map(|(code, _)| code == Some(0))
        }
        StatusCheck::Command(_) => None,
        StatusCheck::File(path) => home.map(|h| h.join(path).is_file()),
        StatusCheck::NonEmptyDir(path) => home.map(|h| {
            std::fs::read_dir(h.join(path))
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(false)
        }),
        StatusCheck::AntigravityKeyring => {
            Some(crate::antigravity_usage::discover_access_token().is_some())
        }
    };
    status.can_login = status.runnable && plan.login.is_some();
    status.can_logout = status.runnable && plan.logout.is_some() && status.logged_in == Some(true);
    status
}

/// `codex login status` and the stored Kimi/Antigravity credentials only prove they exist; a stale
/// token still reads as signed in. One usage read tells whether the provider accepts them.
async fn session_expired(agent: &str) -> bool {
    match agent {
        "codex" => crate::codex_usage::get_codex_usage()
            .await
            .is_err_and(|e| e.contains("401")),
        "kimi" => crate::kimi_usage::get_kimi_usage()
            .await
            .is_ok_and(|usage| usage.status == "no_auth"),
        "antigravity" => crate::antigravity_usage::get_antigravity_usage()
            .await
            .is_ok_and(|usage| usage.status == "no_auth"),
        _ => false,
    }
}

#[tauri::command]
pub async fn agent_auth_status(agents: Vec<String>) -> Vec<AgentAuthStatus> {
    let mut statuses: Vec<AgentAuthStatus> = tokio::task::spawn_blocking(move || {
        let handles: Vec<_> = agents
            .into_iter()
            .filter_map(|agent| plan_for(&agent).ok())
            .map(|plan| std::thread::spawn(move || status_of(plan)))
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    })
    .await
    .unwrap_or_default();
    for status in &mut statuses {
        if status.logged_in == Some(true) && session_expired(&status.agent).await {
            // Sign-out stays available so the stale credentials can be cleared.
            status.logged_in = Some(false);
            status.expired = true;
        }
    }
    statuses
}

fn pty_command(program: &PathBuf, args: &[String]) -> CommandBuilder {
    #[cfg(not(windows))]
    {
        // The login shell gives the CLI the person's PATH; `exec "$0" "$@"` passes the program
        // and its arguments without interpolating them into the shell line.
        let mut builder = CommandBuilder::new(cli_resolver::default_shell());
        builder.arg("-lc");
        builder.arg("exec \"$0\" \"$@\"");
        builder.arg(program);
        for arg in args {
            builder.arg(arg);
        }
        builder.env("TERM", "xterm-256color");
        builder
    }
    #[cfg(windows)]
    {
        let mut builder = CommandBuilder::new(program);
        for arg in args {
            builder.arg(arg);
        }
        builder
    }
}

/// Runs the agent's sign-in. Resolves true when the CLI exits successfully.
#[tauri::command]
pub async fn agent_auth_login(
    app: AppHandle,
    logins: State<'_, AgentLogins>,
    agent: String,
    region: Option<String>,
) -> Result<bool, String> {
    let plan = plan_for(&agent)?;
    let base = plan.login.ok_or("login_unsupported")?;
    let program = program_for(plan).ok_or("not_installed")?;
    let mut args: Vec<String> = base.iter().map(|a| a.to_string()).collect();
    if plan.agent == "kimi" {
        let region = region.as_deref().unwrap_or("global");
        if !KIMI_REGIONS.contains(&region) {
            return Err("invalid_region".into());
        }
        args.extend(["--region".to_string(), region.to_string()]);
    }

    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 30,
            cols: 110,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("pty: {e}"))?;
    let child = pair
        .slave
        .spawn_command(pty_command(&program, &args))
        .map_err(|e| format!("could not start {}: {e}", plan.binary))?;
    drop(pair.slave);
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("pty: {e}"))?;
    let child = Arc::new(Mutex::new(child));
    logins
        .running
        .lock()
        .map_err(|_| "lock")?
        .insert(agent.clone(), Arc::clone(&child));

    let event = format!("agent-auth://{agent}");
    let emitter = app.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        let mut pending = String::new();
        while let Ok(read) = reader.read(&mut buffer) {
            if read == 0 {
                break;
            }
            pending.push_str(&String::from_utf8_lossy(&buffer[..read]));
            while let Some(index) = pending.find(['\n', '\r']) {
                let line: String = pending.drain(..=index).collect();
                let line = line.trim_end_matches(['\n', '\r']).to_string();
                if !line.trim().is_empty() {
                    let _ = emitter.emit(&event, line);
                }
            }
            // A device code is often printed without a newline while the CLI waits.
            if pending.len() > 12 && !pending.trim().is_empty() {
                let _ = emitter.emit(&event, std::mem::take(&mut pending));
            }
        }
    });

    let waiter = Arc::clone(&child);
    let success = tokio::task::spawn_blocking(move || {
        let started = Instant::now();
        loop {
            if let Ok(mut guard) = waiter.lock() {
                match guard.try_wait() {
                    Ok(Some(status)) => break status.success(),
                    Ok(None) if started.elapsed() > LOGIN_TIMEOUT => {
                        let _ = guard.kill();
                        break false;
                    }
                    Ok(None) => {}
                    Err(_) => break false,
                }
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    })
    .await
    .unwrap_or(false);
    drop(pair.master);
    if let Ok(mut running) = logins.running.lock() {
        running.remove(&agent);
    }
    Ok(success)
}

#[tauri::command]
pub fn agent_auth_cancel(logins: State<'_, AgentLogins>, agent: String) {
    if let Some(child) = logins
        .running
        .lock()
        .ok()
        .and_then(|mut r| r.remove(&agent))
    {
        if let Ok(mut child) = child.lock() {
            let _ = child.kill();
        }
    }
}

#[tauri::command]
pub async fn agent_auth_logout(agent: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        let plan = plan_for(&agent)?;
        let args = plan.logout.ok_or("logout_unsupported")?;
        let program = program_for(plan).ok_or("not_installed")?;
        Ok(
            run_with_timeout(plain_command(&program, args), Duration::from_secs(30))
                .map(|(code, _)| code == Some(0))
                .unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("agent_auth_logout: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_agents_have_plans() {
        assert!(plan_for("codex").is_ok());
        assert!(plan_for("kimi").is_ok());
        assert!(plan_for("rm -rf").is_err());
    }

    #[test]
    fn every_plan_uses_fixed_arguments() {
        for plan in PLANS {
            for args in [plan.login, plan.logout].into_iter().flatten() {
                assert!(args.iter().all(|a| !a.contains(' ') && !a.contains(';')));
            }
        }
    }
}
