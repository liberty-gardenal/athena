//! Gives Hermes a "motor": an AI provider it can run on, here or on the VPS.
//!
//! Two ways, both run where Hermes runs (over `ssh <host>` when it is remote):
//! - a subscription sign-in (`hermes auth add <provider> --type oauth --no-browser`) in a PTY, whose
//!   link and code the webview shows and whose prompts it can answer;
//! - an API key, appended to `~/.hermes/.env` through stdin so it never appears in a command line.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use tauri::{AppHandle, Emitter, State};

use crate::cli_resolver;

/// Providers Hermes can sign in to with a subscription (hermes_cli/auth_commands.py).
const OAUTH_PROVIDERS: &[&str] = &[
    "anthropic",
    "openai-codex",
    "xai-oauth",
    "nous",
    "openrouter",
    "qwen-oauth",
    "minimax-oauth",
];

/// Providers set up with an API key, and the variable Hermes reads it from.
const KEY_PROVIDERS: &[(&str, &str)] = &[
    ("openrouter", "OPENROUTER_API_KEY"),
    ("anthropic", "ANTHROPIC_API_KEY"),
    ("openai", "OPENAI_API_KEY"),
    ("groq", "GROQ_API_KEY"),
    ("gemini", "GEMINI_API_KEY"),
    ("xai", "XAI_API_KEY"),
    ("mistral", "MISTRAL_API_KEY"),
    ("deepinfra", "DEEPINFRA_API_KEY"),
    ("kimi", "KIMI_API_KEY"),
];

const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const EVENT: &str = "hermes-motor://output";

type Child = Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>;

#[derive(Default)]
pub struct HermesLogins {
    running: Mutex<Option<(Child, Box<dyn Write + Send>)>>,
}

fn is_safe_ssh_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | ':'))
}

fn remote_host(host: Option<String>) -> Result<Option<String>, String> {
    match host.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()) {
        Some(host) if is_safe_ssh_host(&host) => Ok(Some(host)),
        Some(_) => Err("invalid SSH host".into()),
        None => Ok(None),
    }
}

const MUX_PATH: &str = "~/.ssh/athena-mux-%C";

/// Options that let the short SSH commands to the Hermes server reuse one background connection
/// (see `ensure_ssh_master`), so a status check or the dashboard start costs ~0.1 s instead of a
/// new 2–3 s handshake. `ControlMaster=no`: a command never becomes the master itself, because a
/// master started from a command whose output is being read keeps that output open and the read
/// never ends. Without a master the command simply connects on its own. Windows' OpenSSH has no
/// multiplexing. Long-lived sessions (the ACP chat, the dashboard tunnel) keep their own connection.
pub fn ssh_mux_args() -> Vec<String> {
    if cfg!(windows) {
        return Vec::new();
    }
    [
        "-o",
        "ControlMaster=no",
        "-o",
        &format!("ControlPath={MUX_PATH}"),
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}

/// Opens the background connection to `host` when there is none: `ssh -M -N -f`, every stream
/// closed, kept 10 minutes after its last use. Best effort; a failure only means slower commands.
pub fn ensure_ssh_master(host: &str) {
    if cfg!(windows) || !is_safe_ssh_host(host) {
        return;
    }
    let Some(ssh) = cli_resolver::find_windows_cli_launcher("ssh") else {
        return;
    };
    let path = format!("ControlPath={MUX_PATH}");
    let alive = Command::new(&ssh)
        .args(["-O", "check", "-o", &path, host])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if alive {
        return;
    }
    let _ = Command::new(&ssh)
        .args([
            "-M",
            "-N",
            "-f",
            "-o",
            &path,
            "-o",
            "ControlPersist=600",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=15",
            "-o",
            "ServerAliveInterval=30",
            host,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn find(name: &str) -> Result<PathBuf, String> {
    cli_resolver::find_windows_cli_launcher(name).ok_or_else(|| format!("{name} is not installed"))
}

/// Keys are opaque tokens; anything else (spaces, quotes, newlines) is refused before it is written.
fn is_safe_key(key: &str) -> bool {
    (8..=512).contains(&key.len())
        && key.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '+' | '/' | '=')
        })
}

#[tauri::command]
pub async fn hermes_motor_login(
    app: AppHandle,
    logins: State<'_, HermesLogins>,
    host: Option<String>,
    provider: String,
) -> Result<bool, String> {
    if !OAUTH_PROVIDERS.contains(&provider.as_str()) {
        return Err("unsupported provider".into());
    }
    let host = remote_host(host)?;
    let mut builder = match &host {
        Some(host) => {
            let mut builder = CommandBuilder::new(find("ssh")?);
            // `-tt`: the sign-in asks questions and draws a code, so it needs a terminal there.
            // The provider comes from the allowlist above, so nothing untrusted reaches the shell.
            builder.args(["-tt", "-o", "BatchMode=yes", host]);
            builder.arg(format!(
                "PATH=\"$HOME/.local/bin:$PATH\" exec hermes auth add {provider} --type oauth --no-browser"
            ));
            builder
        }
        None => {
            let mut builder = CommandBuilder::new(find("hermes")?);
            builder.args(["auth", "add", &provider, "--type", "oauth", "--no-browser"]);
            builder
        }
    };
    if let Some(home) = dirs_next::home_dir() {
        builder.cwd(home);
    }

    let pair = native_pty_system()
        // Wide enough that a long OAuth link is printed on one line instead of being wrapped.
        .openpty(PtySize {
            rows: 40,
            cols: 400,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("pty: {e}"))?;
    let child = pair
        .slave
        .spawn_command(builder)
        .map_err(|e| format!("could not start the sign-in: {e}"))?;
    drop(pair.slave);
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("pty: {e}"))?;
    let writer = pair.master.take_writer().map_err(|e| format!("pty: {e}"))?;
    let child: Child = Arc::new(Mutex::new(child));
    {
        let mut running = logins.running.lock().map_err(|_| "lock")?;
        if let Some((previous, _)) = running.take() {
            if let Ok(mut previous) = previous.lock() {
                let _ = previous.kill();
            }
        }
        *running = Some((Arc::clone(&child), writer));
    }

    // The raw stream, chunk by chunk: the webview rebuilds the exact text, so a long sign-in link
    // is never cut where a read happened to end (a cut link loses its `state` and Hermes then
    // refuses the pasted code as a CSRF risk).
    let emitter = app.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        let mut carry: Vec<u8> = Vec::new();
        while let Ok(read) = reader.read(&mut buffer) {
            if read == 0 {
                break;
            }
            carry.extend_from_slice(&buffer[..read]);
            // Hold back an incomplete UTF-8 sequence for the next read.
            let valid = match std::str::from_utf8(&carry) {
                Ok(_) => carry.len(),
                Err(error) => error.valid_up_to(),
            };
            if valid > 0 {
                let chunk = String::from_utf8_lossy(&carry[..valid]).into_owned();
                carry.drain(..valid);
                let _ = emitter.emit(EVENT, chunk);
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
        *running = None;
    }
    Ok(success)
}

/// Answers the running sign-in (a pasted authorization code, a menu choice).
#[tauri::command]
pub fn hermes_motor_input(logins: State<'_, HermesLogins>, text: String) -> Result<(), String> {
    if text.len() > 4096 || text.chars().any(|c| c.is_control()) {
        return Err("invalid input".into());
    }
    let mut running = logins.running.lock().map_err(|_| "lock")?;
    let (_, writer) = running.as_mut().ok_or("no sign-in is running")?;
    writer
        .write_all(format!("{text}\r").as_bytes())
        .and_then(|()| writer.flush())
        .map_err(|e| format!("could not reach the sign-in: {e}"))
}

#[tauri::command]
pub fn hermes_motor_cancel(logins: State<'_, HermesLogins>) {
    if let Some((child, _)) = logins.running.lock().ok().and_then(|mut r| r.take()) {
        if let Ok(mut child) = child.lock() {
            let _ = child.kill();
        }
    }
}

/// Rewrites `.env` text so `variable` holds `key`: an old value goes, comments and the rest stay.
fn with_key(env: &str, variable: &str, key: &str) -> String {
    let prefix = format!("{variable}=");
    let mut lines: Vec<&str> = env
        .lines()
        .filter(|line| !line.trim_start().starts_with(&prefix))
        .collect();
    let entry = format!("{variable}={key}");
    lines.push(&entry);
    let mut text = lines.join("\n");
    text.push('\n');
    text
}

/// Saves an API key where Hermes reads it, then reports which providers have one.
#[tauri::command]
pub async fn hermes_motor_set_key(
    host: Option<String>,
    provider: String,
    key: String,
) -> Result<(), String> {
    let variable = KEY_PROVIDERS
        .iter()
        .find(|(id, _)| *id == provider)
        .map(|(_, variable)| *variable)
        .ok_or("unsupported provider")?;
    let key = key.trim().to_string();
    if !is_safe_key(&key) {
        return Err("that does not look like an API key".into());
    }
    let host = remote_host(host)?;
    tokio::task::spawn_blocking(move || match host {
        Some(host) => {
            // The variable name is from the allowlist; the key travels on stdin only.
            let script = format!(
                "umask 077; mkdir -p ~/.hermes; f=~/.hermes/.env; touch \"$f\"; \
                 grep -v '^{variable}=' \"$f\" > \"$f.athena\"; read -r line; \
                 printf '%s\\n' \"$line\" >> \"$f.athena\"; mv \"$f.athena\" \"$f\""
            );
            ensure_ssh_master(&host);
            let mut child = Command::new(find("ssh")?)
                .args(ssh_mux_args())
                .args([
                    "-T",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=15",
                    &host,
                    &script,
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("could not run ssh: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(format!("{variable}={key}\n").as_bytes())
                    .map_err(|e| format!("could not reach the server: {e}"))?;
            }
            let output = child
                .wait_with_output()
                .map_err(|e| format!("ssh failed: {e}"))?;
            if output.status.success() {
                Ok(())
            } else {
                let reason = String::from_utf8_lossy(&output.stderr);
                Err(reason
                    .lines()
                    .last()
                    .unwrap_or("ssh failed")
                    .trim()
                    .to_string())
            }
        }
        None => {
            let dir = dirs_next::home_dir()
                .ok_or("no home folder")?
                .join(".hermes");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let path = dir.join(".env");
            let current = std::fs::read_to_string(&path).unwrap_or_default();
            let next = with_key(&current, variable, &key);
            let temporary = dir.join(".env.athena");
            {
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
                file.write_all(next.as_bytes()).map_err(|e| e.to_string())?;
            }
            std::fs::rename(&temporary, &path).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Which motors Hermes can use: the `hermes auth list` text and the API key variables that are set
/// (names only, never values).
#[tauri::command]
pub async fn hermes_motor_status(host: Option<String>) -> Result<HashMap<String, String>, String> {
    let host = remote_host(host)?;
    let names: Vec<&str> = KEY_PROVIDERS.iter().map(|(_, v)| *v).collect();
    let pattern = names.join("|");
    tokio::task::spawn_blocking(move || {
        let script = format!(
            "export PATH=\"$HOME/.local/bin:$PATH\"; hermes auth list 2>/dev/null; echo '---athena-keys---'; \
             grep -oE '^({pattern})=.' ~/.hermes/.env 2>/dev/null | cut -d= -f1"
        );
        let output = match &host {
            Some(host) => Command::new(find("ssh")?)
                .args({
                    ensure_ssh_master(host);
                    ssh_mux_args()
                })
                .args(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, &script])
                .stdin(Stdio::null())
                .output(),
            None => Command::new(crate::cli_resolver::default_shell())
                .args(["-lc", &script])
                .stdin(Stdio::null())
                .output(),
        }
        .map_err(|e| format!("could not check Hermes: {e}"))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let (credentials, keys) = text.split_once("---athena-keys---").unwrap_or((&text, ""));
        let mut status = HashMap::new();
        status.insert("credentials".to_string(), credentials.trim().to_string());
        status.insert(
            "keys".to_string(),
            keys.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(","),
        );
        Ok(status)
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Hermes' own web dashboard (skills, MCP connections, tools, cron, sessions, keys). It listens
/// on the loopback of the machine Hermes runs on; a remote one is reached through an SSH tunnel, so
/// nothing is exposed on the server's public address.
#[derive(Default)]
pub struct HermesDashboard {
    running: Mutex<Option<DashboardProcess>>,
}

struct DashboardProcess {
    /// None for the dashboard on this Mac.
    host: Option<String>,
    port: u16,
    /// The SSH tunnel, or the local dashboard server.
    child: std::process::Child,
}

impl HermesDashboard {
    pub fn stop(&self) {
        if let Some(mut process) = self.running.lock().ok().and_then(|mut r| r.take()) {
            let _ = process.child.kill();
            let _ = process.child.wait();
        }
    }
}

const DASHBOARD_PORT: u16 = 9119;

fn free_local_port() -> Result<u16, String> {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|address| address.port())
        .map_err(|e| format!("no free local port: {e}"))
}

async fn wait_until_serving(port: u16) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(4))
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!("http://127.0.0.1:{port}/api/status");
    // The first launch builds the web UI, so give it time.
    let deadline = Instant::now() + Duration::from_secs(180);
    while Instant::now() < deadline {
        if client
            .get(&url)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Err("the Hermes dashboard did not start in time".into())
}

/// Starts (or reuses) the dashboard where Hermes runs and returns the URL to show it at.
#[tauri::command]
pub async fn hermes_dashboard_open(
    dashboard: State<'_, HermesDashboard>,
    host: Option<String>,
) -> Result<String, String> {
    let host = remote_host(host)?;
    let reuse = {
        let mut running = dashboard.running.lock().map_err(|_| "lock")?;
        match running.as_mut() {
            Some(process) if process.host == host => {
                matches!(process.child.try_wait(), Ok(None)).then_some(process.port)
            }
            _ => None,
        }
    };
    if let Some(port) = reuse {
        if wait_until_serving(port).await.is_ok() {
            return Ok(format!("http://127.0.0.1:{port}/"));
        }
    }
    dashboard.stop();

    let port = match &host {
        Some(host) => {
            // Start it on the server's loopback unless it already answers there.
            let start = format!(
                "export PATH=\"$HOME/.local/bin:$PATH\"; \
                 if [ \"$(curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{DASHBOARD_PORT}/api/status)\" != 200 ]; then \
                 (nohup hermes dashboard --no-open --host 127.0.0.1 --port {DASHBOARD_PORT} \
                 > ~/.hermes/logs/athena-dashboard.log 2>&1 < /dev/null &); fi"
            );
            let ssh = find("ssh")?;
            let host_for_start = host.clone();
            let ssh_for_start = ssh.clone();
            let started = tokio::task::spawn_blocking(move || {
                ensure_ssh_master(&host_for_start);
                Command::new(ssh_for_start)
                    .args(ssh_mux_args())
                    .args([
                        "-T",
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=15",
                        &host_for_start,
                        &start,
                    ])
                    .stdin(Stdio::null())
                    .output()
            })
            .await
            .map_err(|e| format!("join error: {e}"))?
            .map_err(|e| format!("could not run ssh: {e}"))?;
            if !started.status.success() {
                let reason = String::from_utf8_lossy(&started.stderr);
                return Err(reason
                    .lines()
                    .last()
                    .unwrap_or("ssh failed")
                    .trim()
                    .to_string());
            }
            let port = free_local_port()?;
            let child = Command::new(ssh)
                .args([
                    "-N",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-o",
                    "ServerAliveInterval=30",
                    "-L",
                    &format!("127.0.0.1:{port}:127.0.0.1:{DASHBOARD_PORT}"),
                    host,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("could not open the SSH tunnel: {e}"))?;
            *dashboard.running.lock().map_err(|_| "lock")? = Some(DashboardProcess {
                host: Some(host.clone()),
                port,
                child,
            });
            port
        }
        None => {
            let port = free_local_port()?;
            let mut command = Command::new(find("hermes")?);
            command
                .args([
                    "dashboard",
                    "--no-open",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    &port.to_string(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if let Some(home) = dirs_next::home_dir() {
                command.current_dir(home);
            }
            let child = command
                .spawn()
                .map_err(|e| format!("could not start the dashboard: {e}"))?;
            *dashboard.running.lock().map_err(|_| "lock")? = Some(DashboardProcess {
                host: None,
                port,
                child,
            });
            port
        }
    };
    wait_until_serving(port).await?;
    Ok(format!("http://127.0.0.1:{port}/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_an_old_key_and_keeps_comments() {
        let env = "# OPENROUTER_API_KEY=example\nOPENROUTER_API_KEY=old\nTERMINAL_TIMEOUT=60\n";
        assert_eq!(
            with_key(env, "OPENROUTER_API_KEY", "sk-or-new"),
            "# OPENROUTER_API_KEY=example\nTERMINAL_TIMEOUT=60\nOPENROUTER_API_KEY=sk-or-new\n"
        );
    }

    #[test]
    fn refuses_keys_that_could_break_the_file() {
        assert!(is_safe_key("sk-or-v1-abcdef0123456789"));
        assert!(!is_safe_key("short"));
        assert!(!is_safe_key("sk-ok\nEVIL=1"));
        assert!(!is_safe_key("sk-has space"));
        assert!(!is_safe_key("sk-$(rm -rf ~)"));
    }

    #[test]
    fn only_known_providers_sign_in() {
        assert!(OAUTH_PROVIDERS.contains(&"anthropic"));
        assert!(!OAUTH_PROVIDERS.contains(&"anthropic; rm -rf /"));
    }
}
