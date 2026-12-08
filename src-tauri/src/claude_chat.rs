//! Structured Claude Code sessions behind the chat view.
//!
//! Claude runs headless with stream-json on both ends and `--permission-prompt-tool stdio`, the
//! transport the official IDE extensions use. Every stdout line is one JSON event, forwarded to
//! the webview untouched; permission prompts arrive as `control_request` lines and are answered
//! with `control_response` lines on stdin, so nothing is auto-approved behind the person's back.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{claude_sessions, cli_resolver};

const PERMISSION_MODES: &[&str] = &[
    "default",
    "acceptEdits",
    "plan",
    "auto",
    "bypassPermissions",
    "dontAsk",
];
/// The only envelopes the webview may write. Anything else is refused before it reaches stdin.
const SENDABLE_TYPES: &[&str] = &["user", "control_request", "control_response"];
/// Antigravity's stream-json input names its messages with `event` instead of `type`.
const SENDABLE_EVENTS: &[&str] = &["user"];
pub const AGY_NOT_FOUND_ERROR: &str = "AGY_NOT_FOUND";
pub const GROK_NOT_FOUND_ERROR: &str = "GROK_NOT_FOUND";
pub const KIMI_NOT_FOUND_ERROR: &str = "KIMI_NOT_FOUND";
pub const HERMES_NOT_FOUND_ERROR: &str = "HERMES_NOT_FOUND";
pub const CODEX_NOT_FOUND_ERROR: &str = "CODEX_NOT_FOUND";
const EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
/// Older entries than this stay on disk; the chat opens on the recent part of the conversation.
const HISTORY_ENTRY_LIMIT: usize = 600;
/// A file read or a test run can put megabytes into one tool result. The chat only previews it.
const HISTORY_TEXT_LIMIT: usize = 20_000;

pub const NOT_FOUND_ERROR: &str = "CLAUDE_NOT_FOUND";

struct ChatProcess {
    child: Arc<Mutex<Child>>,
    stdin: Arc<Mutex<ChildStdin>>,
    generation: u64,
}

/// An agent that answers one prompt per process (Grok). The conversation lives on as a resumable
/// session id; each message runs one process whose events stream like a long-lived chat's.
struct TurnSession {
    program: PathBuf,
    cwd: String,
    session_id: String,
    /// False until the first turn created the session, which later turns then resume.
    started: bool,
    args: Vec<String>,
    generation: u64,
    current: Option<Arc<Mutex<Child>>>,
}

#[derive(Default)]
pub struct ClaudeChatSessions {
    inner: Mutex<HashMap<String, ChatProcess>>,
    turns: Mutex<HashMap<String, TurnSession>>,
    next_generation: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ClaudeChatSessions {
    /// Ends every chat process. Called when the app exits so no Claude outlives the window.
    pub fn kill_all(&self) {
        let drained: Vec<ChatProcess> = lock(&self.inner).drain().map(|(_, p)| p).collect();
        for process in drained {
            kill_tree(&mut lock(&process.child));
        }
        let turns: Vec<TurnSession> = lock(&self.turns).drain().map(|(_, t)| t).collect();
        for turn in turns {
            if let Some(child) = turn.current {
                kill_tree(&mut lock(&child));
            }
        }
    }

    fn end_turn_session(&self, id: &str) {
        if let Some(child) = lock(&self.turns).remove(id).and_then(|turn| turn.current) {
            kill_tree(&mut lock(&child));
        }
    }

    fn take(&self, id: &str) -> Option<ChatProcess> {
        lock(&self.inner).remove(id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStartArgs {
    id: String,
    cwd: String,
    session_id: Option<String>,
    model: Option<String>,
    permission_mode: Option<String>,
    effort: Option<String>,
    /// Claude account to run on; none uses the active account.
    account_id: Option<String>,
    #[serde(default)]
    extra_args: Vec<String>,
    /// `claude` (default), `antigravity`, `grok`, `kimi` or `hermes`: which CLI answers.
    agent: Option<String>,
    /// Hermes only: an SSH host (an alias from `~/.ssh/config`) to run it on instead of here.
    remote_host: Option<String>,
    /// Hermes only: the profile (agent) to run, `hermes -p <name>`; none or `default` is the main
    /// one.
    #[serde(default)]
    hermes_profile: Option<String>,
    /// Hermes over SSH: a loopback port on this Mac (the Second Brain endpoint) that the SSH
    /// connection forwards to the same port on the server, for as long as the chat runs.
    #[serde(default)]
    brain_tunnel_port: Option<u16>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStartResult {
    generation: u64,
    /// True when an existing transcript was resumed; false for a brand-new conversation.
    resumed: bool,
    program: String,
}

fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn is_uuid(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    parts.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&parts)
            .all(|(len, part)| part.len() == *len && part.chars().all(|c| c.is_ascii_hexdigit()))
}

fn is_safe_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 128
        && !model.starts_with('-')
        && model.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '[' | ']' | ':' | '/')
        })
}

/// Session, permission and output flags belong to the chat transport; a stale copy carried over
/// from the tab's terminal launch would fight it, so those are dropped and everything else kept.
fn sanitize_extra_args(args: &[String]) -> Result<Vec<String>, String> {
    const WITH_VALUE: &[&str] = &[
        "--resume",
        "-r",
        "--session-id",
        "--permission-mode",
        "--model",
        "--effort",
        "--output-format",
        "--input-format",
        "--permission-prompt-tool",
    ];
    const BARE: &[&str] = &[
        "--continue",
        "-c",
        "-p",
        "--print",
        "--verbose",
        "--dangerously-skip-permissions",
        "--include-partial-messages",
    ];
    let mut clean = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg.contains('\0') {
            return Err("argument contains a NUL byte".into());
        }
        if WITH_VALUE.contains(&arg.as_str()) {
            index += 2;
            continue;
        }
        let flag = arg.split('=').next().unwrap_or(arg);
        if BARE.contains(&arg.as_str()) || (arg.contains('=') && WITH_VALUE.contains(&flag)) {
            index += 1;
            continue;
        }
        clean.push(arg.clone());
        index += 1;
    }
    Ok(clean)
}

/// IDE extensions ship their own Claude binary. When no CLI is installed on PATH, the newest one
/// bundled with VS Code, Antigravity or Cursor is still a full Claude Code.
fn bundled_extension_binary() -> Option<PathBuf> {
    let home =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)?;
    let binary = if cfg!(windows) {
        "claude.exe"
    } else {
        "claude"
    };
    let mut found: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for editor in [
        ".vscode",
        ".antigravity",
        ".cursor",
        ".windsurf",
        ".vscode-insiders",
    ] {
        let Ok(entries) = std::fs::read_dir(home.join(editor).join("extensions")) else {
            continue;
        };
        for entry in entries.filter_map(|e| e.ok()) {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.starts_with("anthropic.claude-code-") {
                continue;
            }
            let candidate = entry
                .path()
                .join("resources")
                .join("native-binary")
                .join(binary);
            if let Ok(meta) = candidate.metadata() {
                if meta.is_file() {
                    found.push((meta.modified().unwrap_or(std::time::UNIX_EPOCH), candidate));
                }
            }
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().next().map(|(_, path)| path)
}

pub(crate) fn resolve_claude() -> Option<PathBuf> {
    cli_resolver::find_windows_cli_launcher("claude").or_else(bundled_extension_binary)
}

pub(crate) fn build_command(program: &Path, args: &[String], cwd: &str) -> Command {
    #[cfg(not(windows))]
    let mut command = {
        // A login shell gives Claude, and every Bash call it makes, the person's real PATH (nvm,
        // Homebrew, pyenv). `exec "$0" "$@"` takes the program and its arguments as positional
        // parameters, so nothing is interpolated into the shell line.
        let mut command = Command::new(cli_resolver::default_shell());
        command
            .arg("-lc")
            .arg("exec \"$0\" \"$@\"")
            .arg(program)
            .args(args);
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        command
    };
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // An npm install leaves `claude.cmd`, and Rust will not hand a batch file an argument with
        // a line break (the system prompts have many). Start what the shim runs instead; when it
        // cannot be read, keep the shim and put that text on one line.
        let multi_line = args.iter().any(|arg| cli_resolver::has_line_break(arg));
        let (launcher, leading) = multi_line
            .then(|| cli_resolver::unwrap_batch_launcher(program))
            .flatten()
            .unwrap_or_else(|| (program.to_path_buf(), Vec::new()));
        let mut command = Command::new(&launcher);
        command.args(&leading).creation_flags(CREATE_NO_WINDOW);
        if cli_resolver::is_batch_launcher(&launcher) {
            command.args(args.iter().map(|arg| cli_resolver::single_line(arg)));
        } else {
            command.args(args);
        }
        let mut path = cli_resolver::rebuilt_path();
        for extra in cli_resolver::agent_search_dirs() {
            let extra = extra.to_string_lossy().to_string();
            if !path
                .split(';')
                .any(|part| part.eq_ignore_ascii_case(&extra))
            {
                if !path.is_empty() && !path.ends_with(';') {
                    path.push(';');
                }
                path.push_str(&extra);
            }
        }
        command.env("Path", path);
        command
    };

    if !cwd.trim().is_empty() && Path::new(cwd).is_dir() {
        command.current_dir(cwd);
    }
    for key in [
        "CLAUDECODE",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDECODE_PARENT_PID",
        "TERM_PROGRAM",
        "TERM_PROGRAM_VERSION",
        "VSCODE_CWD",
        "VSCODE_IPC_HOOK",
        "VSCODE_IPC_HOOK_CLI",
        "VSCODE_GIT_ASKPASS_NODE",
        "VSCODE_GIT_ASKPASS_EXTRA_ARGS",
        "VSCODE_GIT_ASKPASS_MAIN",
        "VSCODE_GIT_IPC_HANDLE",
        "GIT_ASKPASS",
        "ELECTRON_RUN_AS_NODE",
        "EDITOR",
        "VISUAL",
    ] {
        command.env_remove(key);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// Ends Claude and whatever it started (a Bash tool call, a dev server it launched).
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        // The child leads its own process group (see `build_command`), so the group id is its pid.
        if let Ok(pid) = i32::try_from(child.id()) {
            unsafe {
                libc::killpg(pid, libc::SIGTERM);
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    let _ = child.kill();
}

fn event_name(kind: &str, id: &str) -> String {
    format!("claude-chat://{kind}/{id}")
}

fn start_inner(
    app: &AppHandle,
    sessions: &ClaudeChatSessions,
    args: ChatStartArgs,
) -> Result<ChatStartResult, String> {
    if !is_safe_id(&args.id) {
        return Err("invalid chat id".into());
    }
    if args.agent.as_deref() == Some("grok") {
        return start_grok(app, sessions, &args);
    }
    if matches!(
        args.agent.as_deref(),
        Some("kimi") | Some("hermes") | Some("codex")
    ) {
        let (program, cli_args) = acp_launch(&args)?;
        if let Some(previous) = sessions.take(&args.id) {
            kill_tree(&mut lock(&previous.child));
        }
        // The webview drives the session itself (ACP, or Codex's app-server JSON-RPC).
        let command = build_command(&program, &cli_args, &args.cwd);
        return spawn_chat(app, sessions, &args.id, command, None, &program, false);
    }
    if args.agent.as_deref() == Some("antigravity") {
        let (program, cli_args, resumed) = antigravity_launch(&args)?;
        if let Some(previous) = sessions.take(&args.id) {
            kill_tree(&mut lock(&previous.child));
        }
        let command = build_command(&program, &cli_args, &args.cwd);
        return spawn_chat(app, sessions, &args.id, command, None, &program, resumed);
    }
    let program = resolve_claude().ok_or_else(|| NOT_FOUND_ERROR.to_string())?;

    let mut cli_args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
        // Lets the mode picker switch into bypass later; it is never the starting mode unless the
        // person picked it.
        "--allow-dangerously-skip-permissions",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();

    let mut resumed = false;
    if let Some(session_id) = args.session_id.as_deref().filter(|s| !s.is_empty()) {
        if claude_sessions::find_session_file(&args.cwd, session_id).is_some() {
            cli_args.extend(["--resume".into(), session_id.to_string()]);
            resumed = true;
        } else if is_uuid(session_id) {
            // The terminal mints the id before anything is written; keep using it so both views
            // keep pointing at one conversation.
            cli_args.extend(["--session-id".into(), session_id.to_string()]);
        }
    }
    if let Some(model) = args
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        if !is_safe_model(model) {
            return Err("invalid model id".into());
        }
        cli_args.extend(["--model".into(), model.to_string()]);
    }
    if let Some(mode) = args.permission_mode.as_deref().filter(|m| !m.is_empty()) {
        if !PERMISSION_MODES.contains(&mode) {
            return Err("invalid permission mode".into());
        }
        cli_args.extend(["--permission-mode".into(), mode.to_string()]);
    }
    if let Some(effort) = args.effort.as_deref().filter(|e| !e.is_empty()) {
        if !EFFORT_LEVELS.contains(&effort) {
            return Err("invalid effort level".into());
        }
        cli_args.extend(["--effort".into(), effort.to_string()]);
    }
    cli_args.extend(sanitize_extra_args(&args.extra_args)?);
    let config_dir = crate::claude_accounts::config_dir_for(app, args.account_id.as_deref())?;

    if let Some(previous) = sessions.take(&args.id) {
        kill_tree(&mut lock(&previous.child));
    }

    let mut command = build_command(&program, &cli_args, &args.cwd);
    if let Some(dir) = &config_dir {
        command.env("CLAUDE_CONFIG_DIR", dir);
    } else {
        command.env_remove("CLAUDE_CONFIG_DIR");
    }
    // The SDK opens every session with `initialize`; its reply carries the models, commands and
    // account the composer offers.
    let init = |generation: u64| {
        json!({
            "type": "control_request",
            "request_id": format!("athena-init-{generation}"),
            "request": { "subtype": "initialize" },
        })
    };
    spawn_chat(
        app,
        sessions,
        &args.id,
        command,
        Some(&init),
        &program,
        resumed,
    )
}

/// `agy` in stream-json mode. Headless `agy` cannot ask for permission, so anything outside plan
/// mode runs with its approvals skipped; the chat's mode menu says so.
fn antigravity_launch(args: &ChatStartArgs) -> Result<(PathBuf, Vec<String>, bool), String> {
    let program = cli_resolver::find_windows_cli_launcher("agy")
        .ok_or_else(|| AGY_NOT_FOUND_ERROR.to_string())?;
    let mut cli_args: Vec<String> = vec![
        "--input-format=stream-json".into(),
        "--output-format=stream-json".into(),
    ];
    let mut resumed = false;
    if let Some(id) = args.session_id.as_deref().filter(|id| is_uuid(id)) {
        cli_args.push(format!("--conversation={id}"));
        resumed = true;
    }
    if let Some(model) = args
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        if !is_safe_model(model) {
            return Err("invalid model id".into());
        }
        cli_args.push(format!("--model={model}"));
    }
    match args.permission_mode.as_deref() {
        Some("plan") => cli_args.push("--mode=plan".into()),
        _ => cli_args.push("--dangerously-skip-permissions".into()),
    }
    if let Some(effort) = args.effort.as_deref().filter(|e| !e.is_empty()) {
        if !EFFORT_LEVELS.contains(&effort) {
            return Err("invalid effort level".into());
        }
        cli_args.push(format!("--effort={effort}"));
    }
    // `--print` must come last with an attached empty value: a bare `-p` would swallow the next
    // flag as its prompt.
    cli_args.push("--print=".into());
    Ok((program, cli_args, resumed))
}

/// An SSH destination as `~/.ssh/config` names it: no options, no spaces, nothing a shell reads.
fn is_safe_ssh_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | ':'))
}

/// Run by the remote login shell. Hermes' installer adds `~/.local/bin` to PATH only in interactive
/// shell files, which a plain `ssh host command` does not read, so the path is spelled out. A
/// constant: nothing from the webview reaches the remote shell.
const REMOTE_HERMES_ACP: &str = "PATH=\"$HOME/.local/bin:$PATH\" exec hermes acp";

/// A Hermes profile name as the CLI accepts it: lowercase letters, digits, `-` and `_`. Being this
/// strict is what lets the name go into the remote command line without quoting.
pub fn is_hermes_profile(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 40
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
}

/// `-p <name>` for a named profile; nothing for the main one.
fn hermes_profile_args(args: &ChatStartArgs) -> Result<Vec<String>, String> {
    match args.hermes_profile.as_deref().map(str::trim) {
        None | Some("") | Some("default") => Ok(Vec::new()),
        Some(name) if is_hermes_profile(name) => Ok(vec!["-p".into(), name.into()]),
        Some(_) => Err("invalid Hermes profile".into()),
    }
}

/// Agents whose JSON-RPC session the webview drives on stdio: Kimi Code and Hermes (ACP, Hermes
/// here or over SSH) and Codex (its app-server).
fn acp_launch(args: &ChatStartArgs) -> Result<(PathBuf, Vec<String>), String> {
    if args.agent.as_deref() == Some("codex") {
        let program = cli_resolver::find_windows_cli_launcher("codex")
            .ok_or_else(|| CODEX_NOT_FOUND_ERROR.to_string())?;
        return Ok((program, vec!["app-server".into()]));
    }
    if args.agent.as_deref() == Some("kimi") {
        let program = cli_resolver::find_windows_cli_launcher("kimi")
            .ok_or_else(|| KIMI_NOT_FOUND_ERROR.to_string())?;
        return Ok((program, vec!["acp".into()]));
    }
    let profile = hermes_profile_args(args)?;
    if let Some(host) = args
        .remote_host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
    {
        if !is_safe_ssh_host(host) {
            return Err("invalid SSH host".into());
        }
        let program = cli_resolver::find_windows_cli_launcher("ssh")
            .ok_or_else(|| "ssh is not installed".to_string())?;
        // BatchMode: a password or a changed host key fails fast instead of hanging the chat on a
        // prompt nobody sees. `-T`: ACP needs a clean byte stream, not a terminal. Keepalives: a
        // long turn can send nothing for minutes (searching, thinking), and an idle connection gets
        // dropped by routers and NAT; when it drops, Hermes on the server dies with it.
        // The Second Brain travels inside this connection: the server's 127.0.0.1:<port> reaches
        // this Mac's loopback endpoint, and only while the chat is open. Nothing is copied there.
        let tunnel = args
            .brain_tunnel_port
            .map(|port| vec!["-R".into(), format!("127.0.0.1:{port}:127.0.0.1:{port}")])
            .unwrap_or_default();
        return Ok((
            program,
            [
                tunnel,
                vec![
                    "-T".into(),
                    "-o".into(),
                    "BatchMode=yes".into(),
                    "-o".into(),
                    "ServerAliveInterval=20".into(),
                    "-o".into(),
                    "ServerAliveCountMax=6".into(),
                    "-o".into(),
                    "TCPKeepAlive=yes".into(),
                    host.to_string(),
                    match profile.as_slice() {
                        [_, name] => REMOTE_HERMES_ACP
                            .replace("hermes acp", &format!("hermes -p {name} acp")),
                        _ => REMOTE_HERMES_ACP.into(),
                    },
                ],
            ]
            .concat(),
        ));
    }
    let program = cli_resolver::find_windows_cli_launcher("hermes")
        .ok_or_else(|| HERMES_NOT_FOUND_ERROR.to_string())?;
    Ok((program, [profile, vec!["acp".into()]].concat()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesSetupInfo {
    local_installed: bool,
    /// `Host` names from `~/.ssh/config`, so the assistant can offer them; wildcards are skipped.
    ssh_hosts: Vec<String>,
}

fn ssh_config_hosts(config: &str) -> Vec<String> {
    let mut hosts = Vec::new();
    for line in config.lines() {
        let line = line.trim();
        let Some((key, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        if !key.eq_ignore_ascii_case("host") {
            continue;
        }
        for name in rest.split_whitespace() {
            if is_safe_ssh_host(name) && !hosts.iter().any(|h: &String| h == name) {
                hosts.push(name.to_string());
            }
        }
    }
    hosts
}

/// What the Hermes assistant needs to offer a first connection: Hermes here, or a known server.
#[tauri::command]
pub fn hermes_setup_info() -> HermesSetupInfo {
    let config = dirs_next::home_dir()
        .and_then(|home| std::fs::read_to_string(home.join(".ssh").join("config")).ok())
        .unwrap_or_default();
    HermesSetupInfo {
        local_installed: cli_resolver::find_windows_cli_launcher("hermes").is_some(),
        ssh_hosts: ssh_config_hosts(&config),
    }
}

/// The SSH target for a server address: the `~/.ssh/config` alias pointing at it (by name or by
/// the IPs the name resolves to), so its user and key are used; else `root@address`.
#[tauri::command]
pub async fn hermes_resolve_server(address: String) -> Result<String, String> {
    let address = address
        .trim()
        .trim_start_matches("ssh://")
        .trim_end_matches('/')
        .to_string();
    if !is_safe_ssh_host(&address) {
        return Err("invalid server address".into());
    }
    tokio::task::spawn_blocking(move || {
        let bare = address.rsplit('@').next().unwrap_or(&address).to_string();
        let mut targets: Vec<String> = vec![bare.to_ascii_lowercase()];
        if let Ok(addresses) = std::net::ToSocketAddrs::to_socket_addrs(&(bare.as_str(), 22)) {
            targets.extend(addresses.map(|a| a.ip().to_string()));
        }
        let config = dirs_next::home_dir()
            .and_then(|home| std::fs::read_to_string(home.join(".ssh").join("config")).ok())
            .unwrap_or_default();
        let ssh = cli_resolver::find_windows_cli_launcher("ssh").ok_or("ssh is not installed")?;
        for alias in ssh_config_hosts(&config) {
            let Ok(output) = Command::new(&ssh)
                .args(["-G", &alias])
                .stdin(Stdio::null())
                .output()
            else {
                continue;
            };
            let resolved = String::from_utf8_lossy(&output.stdout);
            let hostname = resolved
                .lines()
                .find_map(|line| line.strip_prefix("hostname "))
                .map(|h| h.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if !hostname.is_empty() && targets.contains(&hostname) {
                return Ok(alias);
            }
        }
        Ok(if address.contains('@') {
            address
        } else {
            format!("root@{address}")
        })
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// The home folder on `host`, used as the remote Hermes session's working folder.
#[tauri::command]
pub async fn hermes_remote_home(host: String) -> Result<String, String> {
    if !is_safe_ssh_host(&host) {
        return Err("invalid SSH host".into());
    }
    tokio::task::spawn_blocking(move || {
        let program =
            cli_resolver::find_windows_cli_launcher("ssh").ok_or("ssh is not installed")?;
        crate::hermes_motor::ensure_ssh_master(&host);
        let output = Command::new(program)
            .args(crate::hermes_motor::ssh_mux_args())
            .args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                &host,
                "pwd",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("could not run ssh: {e}"))?;
        if !output.status.success() {
            let reason = String::from_utf8_lossy(&output.stderr);
            return Err(reason
                .lines()
                .last()
                .unwrap_or("ssh failed")
                .trim()
                .to_string());
        }
        let home = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if home.starts_with('/') {
            Ok(home)
        } else {
            Err("the server did not report a home folder".into())
        }
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Grok in headless mode with Anthropic-style events (`--output-format streaming-messages-json`),
/// which the chat reads like Claude's. Nothing runs until the first message.
fn start_grok(
    app: &AppHandle,
    sessions: &ClaudeChatSessions,
    args: &ChatStartArgs,
) -> Result<ChatStartResult, String> {
    let program = cli_resolver::find_windows_cli_launcher("grok")
        .ok_or_else(|| GROK_NOT_FOUND_ERROR.to_string())?;
    let session_id = args
        .session_id
        .clone()
        .filter(|id| is_uuid(id))
        .ok_or("the Grok chat needs a session id")?;
    let mut cli_args: Vec<String> = vec![
        "--output-format".into(),
        "streaming-messages-json".into(),
        "--include-partial-messages".into(),
    ];
    let mode = args
        .permission_mode
        .as_deref()
        .filter(|m| PERMISSION_MODES.contains(m))
        .unwrap_or("bypassPermissions");
    cli_args.extend(["--permission-mode".into(), mode.to_string()]);
    if mode == "bypassPermissions" {
        // Headless Grok cannot ask; without this a command needing approval is refused.
        cli_args.push("--always-approve".into());
    }
    if let Some(model) = args
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        if !is_safe_model(model) {
            return Err("invalid model id".into());
        }
        cli_args.extend(["--model".into(), model.to_string()]);
    }
    if let Some(effort) = args.effort.as_deref().filter(|e| !e.is_empty()) {
        if !EFFORT_LEVELS.contains(&effort) {
            return Err("invalid effort level".into());
        }
        cli_args.extend(["--reasoning-effort".into(), effort.to_string()]);
    }
    let resumed = grok_session_exists(&session_id);
    sessions.end_turn_session(&args.id);
    let generation = sessions.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
    lock(&sessions.turns).insert(
        args.id.clone(),
        TurnSession {
            program: program.clone(),
            cwd: args.cwd.clone(),
            session_id: session_id.clone(),
            started: resumed,
            args: cli_args,
            generation,
            current: None,
        },
    );
    // The chat waits for `init` before it counts as ready; the first turn's own init follows.
    let init = json!({ "type": "system", "subtype": "init", "session_id": session_id });
    let _ = app.emit(&event_name("event", &args.id), init.to_string());
    Ok(ChatStartResult {
        generation,
        resumed,
        program: program.to_string_lossy().to_string(),
    })
}

/// Grok keeps each session under `~/.grok/sessions/<url-encoded cwd>/<id>`; a missing one is
/// started fresh instead of resumed.
fn grok_session_exists(session_id: &str) -> bool {
    let Some(root) = dirs_next::home_dir().map(|home| home.join(".grok").join("sessions")) else {
        return false;
    };
    std::fs::read_dir(root).is_ok_and(|dirs| {
        dirs.filter_map(Result::ok)
            .any(|dir| dir.path().join(session_id).exists())
    })
}

/// Runs one Grok turn for `message` (a Claude-shaped user message) and streams its events.
fn run_grok_turn(
    app: &AppHandle,
    sessions: &ClaudeChatSessions,
    id: &str,
    message: &Value,
) -> Result<(), String> {
    let content = message
        .get("message")
        .and_then(|m| m.get("content"))
        .cloned()
        .ok_or("the message has no content")?;
    let content = match content {
        Value::String(text) => json!([{ "type": "text", "text": text }]),
        other => other,
    };
    let (program, cwd, mut cli_args, generation) = {
        let mut turns = lock(&sessions.turns);
        let turn = turns.get_mut(id).ok_or("this chat is not running")?;
        if turn
            .current
            .as_ref()
            .is_some_and(|child| matches!(lock(child).try_wait(), Ok(None)))
        {
            return Err("Grok is still answering the previous message".into());
        }
        let mut cli_args = turn.args.clone();
        if turn.started {
            cli_args.extend(["--resume".into(), turn.session_id.clone()]);
        } else {
            cli_args.extend(["--session-id".into(), turn.session_id.clone()]);
            turn.started = true;
        }
        (
            turn.program.clone(),
            turn.cwd.clone(),
            cli_args,
            turn.generation,
        )
    };
    cli_args.extend(["--prompt-json".into(), content.to_string()]);
    let mut command = build_command(&program, &cli_args, &cwd);
    command.stdin(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start Grok: {error}"))?;
    let stdout = child.stdout.take().ok_or("Grok has no stdout")?;
    let stderr = child.stderr.take();
    let child = Arc::new(Mutex::new(child));
    if let Some(turn) = lock(&sessions.turns).get_mut(id) {
        turn.current = Some(Arc::clone(&child));
    }

    let errors = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Some(stderr) = stderr {
        let errors = Arc::clone(&errors);
        let log_app = app.clone();
        let log_event = event_name("log", id);
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                let _ = log_app.emit(&log_event, line.clone());
                let mut kept = lock(&errors);
                kept.push(line);
                if kept.len() > 8 {
                    kept.remove(0);
                }
            }
        });
    }

    let out_app = app.clone();
    let out_event = event_name("event", id);
    let log_event = event_name("log", id);
    let id = id.to_string();
    thread::spawn(move || {
        let mut finished = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with('{') {
                finished |= trimmed.contains("\"type\":\"result\"");
                let _ = out_app.emit(&out_event, trimmed.to_string());
            } else {
                let _ = out_app.emit(&log_event, trimmed.to_string());
            }
        }
        let code = lock(&child).wait().ok().and_then(|status| status.code());
        let sessions = out_app.state::<ClaudeChatSessions>();
        if let Some(turn) = lock(&sessions.turns).get_mut(&id) {
            if turn.generation == generation {
                turn.current = None;
            }
        }
        // A turn that died before its result still has to end the chat's busy state.
        if !finished {
            let reason = lock(&errors).join("\n");
            let result = json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "result": if reason.is_empty() { format!("Grok exited with code {code:?}") } else { reason },
            });
            let _ = out_app.emit(&out_event, result.to_string());
        }
    });
    Ok(())
}

/// Starts a chat process and streams its stdout lines as `claude-chat://event/{id}`.
fn spawn_chat(
    app: &AppHandle,
    sessions: &ClaudeChatSessions,
    id: &str,
    mut command: Command,
    first_message: Option<&dyn Fn(u64) -> Value>,
    program: &Path,
    resumed: bool,
) -> Result<ChatStartResult, String> {
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start the agent: {error}"))?;
    let stdin = child.stdin.take().ok_or("the agent has no stdin")?;
    let stdout = child.stdout.take().ok_or("the agent has no stdout")?;
    let stderr = child.stderr.take();
    let generation = sessions.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
    let child = Arc::new(Mutex::new(child));
    let stdin = Arc::new(Mutex::new(stdin));

    if let Some(first_message) = first_message {
        let message = first_message(generation);
        let mut writer = lock(&stdin);
        writeln!(writer, "{message}").map_err(|e| format!("could not reach the agent: {e}"))?;
        let _ = writer.flush();
    }

    lock(&sessions.inner).insert(
        id.to_string(),
        ChatProcess {
            child: Arc::clone(&child),
            stdin,
            generation,
        },
    );

    let id = id.to_string();
    let out_app = app.clone();
    let out_event = event_name("event", &id);
    let log_event = event_name("log", &id);
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            // A login shell can print a banner before Claude starts; that is not an event.
            let target = if trimmed.starts_with('{') {
                &out_event
            } else {
                &log_event
            };
            let _ = out_app.emit(target, trimmed.to_string());
        }
    });

    if let Some(stderr) = stderr {
        let err_app = app.clone();
        let err_event = event_name("log", &id);
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                if !line.trim().is_empty() {
                    let _ = err_app.emit(&err_event, line);
                }
            }
        });
    }

    let exit_app = app.clone();
    let exit_event = event_name("exit", &id);
    thread::spawn(move || {
        let code = loop {
            {
                let mut guard = lock(&child);
                match guard.try_wait() {
                    Ok(Some(status)) => break status.code(),
                    Ok(None) => {}
                    Err(_) => break None,
                }
            }
            thread::sleep(std::time::Duration::from_millis(250));
        };
        {
            let sessions = exit_app.state::<ClaudeChatSessions>();
            let mut map = lock(&sessions.inner);
            if map.get(&id).is_some_and(|p| p.generation == generation) {
                map.remove(&id);
            }
        }
        let _ = exit_app.emit(
            &exit_event,
            json!({ "generation": generation, "code": code }),
        );
    });

    Ok(ChatStartResult {
        generation,
        resumed,
        program: program.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub fn claude_chat_start(
    app: AppHandle,
    sessions: State<'_, ClaudeChatSessions>,
    args: ChatStartArgs,
) -> Result<ChatStartResult, String> {
    start_inner(&app, &sessions, args)
}

#[tauri::command]
pub fn claude_chat_send(
    app: AppHandle,
    sessions: State<'_, ClaudeChatSessions>,
    id: String,
    message: Value,
) -> Result<(), String> {
    if lock(&sessions.turns).contains_key(&id) {
        if message.get("type").and_then(Value::as_str) != Some("user") {
            return Ok(()); // control messages have no meaning for a one-turn process
        }
        return run_grok_turn(&app, &sessions, &id, &message);
    }
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    let event = message.get("event").and_then(Value::as_str).unwrap_or("");
    // ACP agents take JSON-RPC 2.0 messages, which the webview's ACP client writes.
    let json_rpc = message.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
    if !SENDABLE_TYPES.contains(&kind) && !SENDABLE_EVENTS.contains(&event) && !json_rpc {
        return Err(format!("refused to send a `{kind}{event}` message"));
    }
    let stdin = lock(&sessions.inner)
        .get(&id)
        .map(|p| Arc::clone(&p.stdin))
        .ok_or("this chat is not running")?;
    let mut writer = lock(&stdin);
    writeln!(writer, "{message}").map_err(|e| format!("could not reach the agent: {e}"))?;
    writer
        .flush()
        .map_err(|e| format!("could not reach the agent: {e}"))
}

#[tauri::command]
pub fn claude_chat_stop(sessions: State<'_, ClaudeChatSessions>, id: String) {
    if let Some(process) = sessions.take(&id) {
        kill_tree(&mut lock(&process.child));
    }
    sessions.end_turn_session(&id);
}

#[tauri::command]
pub fn claude_chat_running(sessions: State<'_, ClaudeChatSessions>, id: String) -> Option<u64> {
    lock(&sessions.inner)
        .get(&id)
        .map(|p| p.generation)
        .or_else(|| lock(&sessions.turns).get(&id).map(|t| t.generation))
}

fn truncate_long_strings(value: &mut Value) {
    match value {
        Value::String(text) if text.chars().count() > HISTORY_TEXT_LIMIT => {
            let cut: String = text.chars().take(HISTORY_TEXT_LIMIT).collect();
            *text = format!("{cut}\n…");
        }
        Value::Array(items) => items.iter_mut().for_each(truncate_long_strings),
        Value::Object(map) => map.values_mut().for_each(truncate_long_strings),
        _ => {}
    }
}

fn read_history(path: &Path) -> Result<Vec<Value>, String> {
    let file = File::open(path).map_err(|e| format!("could not open the transcript: {e}"))?;
    let mut entries: Vec<Value> = Vec::new();
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { continue };
        let Ok(mut entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let kind = entry.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "user" && kind != "assistant" {
            continue;
        }
        let flagged = |key: &str| entry.get(key).and_then(Value::as_bool).unwrap_or(false);
        if flagged("isSidechain") || flagged("isMeta") || flagged("isCompactSummary") {
            continue;
        }
        if let Some(map) = entry.as_object_mut() {
            // Raw tool metadata (whole file contents, diffs) is not shown and can be huge.
            map.remove("toolUseResult");
        }
        truncate_long_strings(&mut entry);
        entries.push(entry);
        if entries.len() > HISTORY_ENTRY_LIMIT * 2 {
            entries.drain(..HISTORY_ENTRY_LIMIT);
        }
    }
    let skip = entries.len().saturating_sub(HISTORY_ENTRY_LIMIT);
    Ok(entries.split_off(skip))
}

/// The saved conversation for a session, so a resumed chat shows what was said before.
#[tauri::command]
pub async fn claude_chat_history(cwd: String, session_id: String) -> Result<Vec<Value>, String> {
    tokio::task::spawn_blocking(move || {
        match claude_sessions::find_session_file(&cwd, &session_id) {
            Some(path) => read_history(&path),
            None => Ok(Vec::new()),
        }
    })
    .await
    .map_err(|error| format!("claude_chat_history: {error}"))?
}

#[cfg(test)]
mod tests {
    #[test]
    fn lists_ssh_config_hosts_without_wildcards() {
        let config = "Host vps-neki abacate\n  HostName 203.0.113.10\nhost argos higrow-vps\nHost *\n  ServerAliveInterval 30\nHost !bad web-*\n";
        assert_eq!(
            super::ssh_config_hosts(config),
            ["vps-neki", "abacate", "argos", "higrow-vps"]
        );
    }

    #[test]
    fn ssh_hosts_cannot_smuggle_options() {
        assert!(super::is_safe_ssh_host("hermes"));
        assert!(super::is_safe_ssh_host("root@185.196.21.69"));
        assert!(!super::is_safe_ssh_host("-oProxyCommand=evil"));
        assert!(!super::is_safe_ssh_host("host; rm -rf /"));
        assert!(!super::is_safe_ssh_host(""));
    }

    #[test]
    fn remote_hermes_runs_acp_over_ssh_in_batch_mode() {
        let args: super::ChatStartArgs = serde_json::from_value(serde_json::json!({
            "id": "t", "cwd": "/tmp", "agent": "hermes", "remoteHost": "hermes"
        }))
        .unwrap();
        let Ok((_, cli)) = super::acp_launch(&args) else {
            return;
        };
        assert_eq!(&cli[..3], ["-T", "-o", "BatchMode=yes"]);
        assert!(cli.contains(&"ServerAliveInterval=20".to_string()));
        assert_eq!(&cli[cli.len() - 2..], ["hermes", super::REMOTE_HERMES_ACP]);
    }

    #[test]
    fn a_hermes_agent_runs_its_own_profile() {
        let args: super::ChatStartArgs = serde_json::from_value(serde_json::json!({
            "id": "t", "cwd": "/tmp", "agent": "hermes", "remoteHost": "hermes",
            "hermesProfile": "pesquisa"
        }))
        .unwrap();
        if let Ok((_, cli)) = super::acp_launch(&args) {
            assert!(cli.last().unwrap().ends_with("exec hermes -p pesquisa acp"));
        }
        let main: super::ChatStartArgs = serde_json::from_value(serde_json::json!({
            "id": "t", "cwd": "/tmp", "agent": "hermes", "hermesProfile": "default"
        }))
        .unwrap();
        assert!(super::hermes_profile_args(&main).unwrap().is_empty());
        let bad: super::ChatStartArgs = serde_json::from_value(serde_json::json!({
            "id": "t", "cwd": "/tmp", "agent": "hermes", "hermesProfile": "x; rm -rf ~"
        }))
        .unwrap();
        assert!(super::hermes_profile_args(&bad).is_err());
    }

    #[test]
    fn unknown_grok_sessions_start_fresh() {
        assert!(!super::grok_session_exists(
            "00000000-0000-4000-8000-000000000000"
        ));
    }

    fn agy_args(session: Option<&str>, mode: Option<&str>) -> super::ChatStartArgs {
        serde_json::from_value(serde_json::json!({
            "id": "tab-1",
            "cwd": "/tmp",
            "sessionId": session,
            "permissionMode": mode,
            "effort": "high",
            "agent": "antigravity",
        }))
        .unwrap()
    }

    #[test]
    fn antigravity_runs_headless_with_print_last() {
        let Ok((_, args, resumed)) = super::antigravity_launch(&agy_args(
            Some("8650a09e-94c9-48e6-88e5-a50b08f031a9"),
            None,
        )) else {
            return; // agy is not installed on this machine
        };
        assert!(resumed);
        assert!(args.contains(&"--conversation=8650a09e-94c9-48e6-88e5-a50b08f031a9".to_string()));
        assert!(args.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(args.contains(&"--effort=high".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("--print="));
    }

    #[test]
    fn antigravity_plan_mode_keeps_approvals() {
        let Ok((_, args, resumed)) =
            super::antigravity_launch(&agy_args(Some("not-a-uuid"), Some("plan")))
        else {
            return;
        };
        assert!(!resumed);
        assert!(args.contains(&"--mode=plan".to_string()));
        assert!(!args.contains(&"--dangerously-skip-permissions".to_string()));
    }

    use super::*;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn transport_flags_from_the_terminal_launch_are_dropped() {
        let clean = sanitize_extra_args(&strings(&[
            "--resume",
            "old",
            "--add-dir",
            "/tmp/ctx",
            "--dangerously-skip-permissions",
            "--model=opus",
            "--permission-mode",
            "plan",
            "--continue",
        ]))
        .unwrap();
        assert_eq!(clean, strings(&["--add-dir", "/tmp/ctx"]));
    }

    #[test]
    fn a_nul_byte_in_an_argument_is_refused() {
        assert!(sanitize_extra_args(&strings(&["--add-dir", "a\0b"])).is_err());
    }

    #[test]
    fn ids_and_models_are_validated() {
        assert!(is_safe_id("tab_AbC-123"));
        assert!(!is_safe_id("../etc"));
        assert!(!is_safe_id(""));
        assert!(is_uuid("b02ee5a8-f66c-43c9-9a6a-5507d4a78ba6"));
        assert!(!is_uuid("b02ee5a8"));
        assert!(is_safe_model("claude-opus-4-7[1m]"));
        assert!(!is_safe_model("--dangerously-skip-permissions"));
        assert!(!is_safe_model("opus; rm -rf /"));
    }

    #[test]
    fn history_keeps_the_conversation_and_trims_tool_metadata() {
        let dir = std::env::temp_dir().join(format!("athena-chat-history-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let long = "x".repeat(HISTORY_TEXT_LIMIT + 10);
        let lines = [
            json!({"type": "summary", "summary": "s"}),
            json!({"type": "user", "message": {"role": "user", "content": "hi"}}),
            json!({"type": "user", "isMeta": true, "message": {"role": "user", "content": "meta"}}),
            json!({"type": "assistant", "isSidechain": true, "message": {"content": []}}),
            json!({"type": "user", "toolUseResult": {"big": true}, "message": {"role": "user", "content": [{"type": "tool_result", "content": long}]}}),
        ];
        let body: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
        std::fs::write(&path, body.join("\n")).unwrap();

        let history = read_history(&path).unwrap();
        assert_eq!(history.len(), 2);
        assert!(history[1].get("toolUseResult").is_none());
        let content = history[1]["message"]["content"][0]["content"]
            .as_str()
            .unwrap();
        assert!(content.chars().count() <= HISTORY_TEXT_LIMIT + 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
