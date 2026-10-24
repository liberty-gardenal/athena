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

#[derive(Default)]
pub struct ClaudeChatSessions {
    inner: Mutex<HashMap<String, ChatProcess>>,
    next_generation: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ClaudeChatSessions {
    /// Ends every chat process. Called when the app exits so no Claude outlives the window.
    pub fn kill_all(&self) {
        let drained: Vec<ChatProcess> = lock(&self.inner).drain().map(|(_, p)| p).collect();
        for process in drained {
            kill_tree(&mut lock(&process.child));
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
    #[serde(default)]
    extra_args: Vec<String>,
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
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '[' | ']' | ':' | '/'))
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
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)?;
    let binary = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut found: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for editor in [".vscode", ".antigravity", ".cursor", ".windsurf", ".vscode-insiders"] {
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

fn resolve_claude() -> Option<PathBuf> {
    cli_resolver::find_windows_cli_launcher("claude").or_else(bundled_extension_binary)
}

fn build_command(program: &Path, args: &[String], cwd: &str) -> Command {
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
        let mut command = Command::new(program);
        command.args(args).creation_flags(CREATE_NO_WINDOW);
        let mut path = cli_resolver::rebuilt_path();
        for extra in cli_resolver::agent_search_dirs() {
            let extra = extra.to_string_lossy().to_string();
            if !path.split(';').any(|part| part.eq_ignore_ascii_case(&extra)) {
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
    if let Some(model) = args.model.as_deref().filter(|m| !m.is_empty() && *m != "default") {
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
    cli_args.extend(sanitize_extra_args(&args.extra_args)?);

    if let Some(previous) = sessions.take(&args.id) {
        kill_tree(&mut lock(&previous.child));
    }

    let mut child = build_command(&program, &cli_args, &args.cwd)
        .spawn()
        .map_err(|error| format!("could not start Claude: {error}"))?;
    let stdin = child.stdin.take().ok_or("Claude has no stdin")?;
    let stdout = child.stdout.take().ok_or("Claude has no stdout")?;
    let stderr = child.stderr.take();
    let generation = sessions.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
    let child = Arc::new(Mutex::new(child));
    let stdin = Arc::new(Mutex::new(stdin));

    // The SDK opens every session with `initialize`; its reply carries the models, commands and
    // account the composer offers.
    {
        let init = json!({
            "type": "control_request",
            "request_id": format!("athena-init-{generation}"),
            "request": { "subtype": "initialize" },
        });
        let mut writer = lock(&stdin);
        writeln!(writer, "{init}").map_err(|e| format!("could not reach Claude: {e}"))?;
        let _ = writer.flush();
    }

    lock(&sessions.inner).insert(
        args.id.clone(),
        ChatProcess {
            child: Arc::clone(&child),
            stdin,
            generation,
        },
    );

    let id = args.id.clone();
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
            let target = if trimmed.starts_with('{') { &out_event } else { &log_event };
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
    sessions: State<'_, ClaudeChatSessions>,
    id: String,
    message: Value,
) -> Result<(), String> {
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    if !SENDABLE_TYPES.contains(&kind) {
        return Err(format!("refused to send a `{kind}` message"));
    }
    let stdin = lock(&sessions.inner)
        .get(&id)
        .map(|p| Arc::clone(&p.stdin))
        .ok_or("this chat is not running")?;
    let mut writer = lock(&stdin);
    writeln!(writer, "{message}").map_err(|e| format!("could not reach Claude: {e}"))?;
    writer.flush().map_err(|e| format!("could not reach Claude: {e}"))
}

#[tauri::command]
pub fn claude_chat_stop(sessions: State<'_, ClaudeChatSessions>, id: String) {
    if let Some(process) = sessions.take(&id) {
        kill_tree(&mut lock(&process.child));
    }
}

#[tauri::command]
pub fn claude_chat_running(sessions: State<'_, ClaudeChatSessions>, id: String) -> Option<u64> {
    lock(&sessions.inner).get(&id).map(|p| p.generation)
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
        let content = history[1]["message"]["content"][0]["content"].as_str().unwrap();
        assert!(content.chars().count() <= HISTORY_TEXT_LIMIT + 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
