//! Standalone stdio MCP server for "cousin" agents: a Claude chat hands a well-scoped task to
//! another coding agent the person has installed and connected to that chat (Codex, Kimi,
//! Antigravity), which runs it non-interactively in the chat's folder and reports back. Work done
//! there spends the cousin's plan instead of Claude's tokens.
//!
//! Athena passes the connected cousins with their resolved paths. Logs go to stderr only; stdout
//! carries JSON-RPC.
//!
//! When Athena passes `ATHENA_BRIDGE_URL`, `ATHENA_BRIDGE_TOKEN` and `ATHENA_CHAT_ID`, a Codex
//! task first goes to the Codex chat linked to that Claude chat, if one is open in Athena: the
//! person watches it work there, and its final answer comes back here. Otherwise the cousin runs
//! headless as below.
//!
//! Usage:
//!   athena-cousins serve --agent codex=/path/to/codex [--agent kimi=/path/to/kimi]… [--timeout-secs N]

use std::collections::BTreeSet;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const SERVER_NAME: &str = "athena-cousins";
const PROTOCOL_VERSION: &str = "2025-06-18";
const DEFAULT_TIMEOUT_SECS: u64 = 15 * 60;
/// Characters of a cousin's answer handed back; the end is kept, it holds the report.
const ANSWER_LIMIT: usize = 12_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Cousin {
    Codex,
    Kimi,
    Antigravity,
}

impl Cousin {
    fn parse(id: &str) -> Option<Self> {
        match id.trim().to_ascii_lowercase().as_str() {
            "codex" => Some(Self::Codex),
            "kimi" => Some(Self::Kimi),
            "antigravity" | "agy" => Some(Self::Antigravity),
            _ => None,
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Kimi => "kimi",
            Self::Antigravity => "antigravity",
        }
    }

    fn login_hint(self) -> &'static str {
        match self {
            Self::Codex => "`codex login` in a terminal",
            Self::Kimi => "`kimi login` in a terminal",
            Self::Antigravity => "open Antigravity or run `agy` once in a terminal",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex (OpenAI, the person's ChatGPT plan)",
            Self::Kimi => "Kimi (Moonshot)",
            Self::Antigravity => "Antigravity (Google)",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Read,
    Write,
}

/// The brief a cousin receives: the task, the files to start from and the rules of the mode.
fn brief(task: &str, files: &[String], mode: Mode) -> String {
    let mut out = task.trim().to_string();
    if !files.is_empty() {
        out.push_str("\n\nStart from these files:\n");
        for file in files {
            out.push_str(&format!("- {file}\n"));
        }
    }
    out.push_str(match mode {
        Mode::Read => "\n\nDo not modify, create or delete any file. ",
        Mode::Write => "\n\nChange only what the task needs; do not commit or push. ",
    });
    out.push_str(
        "Finish with a short report: what you found or changed, with file paths and line numbers, \
and anything you could not confirm.",
    );
    out
}

/// The command line that runs one task. `last_message` is where Codex writes its final answer.
fn command_args(
    cousin: Cousin,
    mode: Mode,
    cwd: &Path,
    prompt: &str,
    last_message: &Path,
) -> Vec<String> {
    let read = mode == Mode::Read;
    let mut args: Vec<String> = match cousin {
        Cousin::Codex => vec![
            "exec".into(),
            "--cd".into(),
            cwd.to_string_lossy().into_owned(),
            "--sandbox".into(),
            if read { "read-only" } else { "workspace-write" }.into(),
            "--skip-git-repo-check".into(),
            "--color".into(),
            "never".into(),
            "--output-last-message".into(),
            last_message.to_string_lossy().into_owned(),
        ],
        // Kimi refuses `--plan` with `-p`; its default print mode cannot ask, so it does not edit
        // without `--yolo`.
        Cousin::Kimi => {
            let mut args = vec!["--output-format".to_string(), "text".to_string()];
            if !read {
                args.push("--yolo".to_string());
            }
            args.push("-p".to_string());
            args
        }
        Cousin::Antigravity => vec![
            "--output-format".into(),
            "text".into(),
            "--mode".into(),
            if read { "plan" } else { "accept-edits" }.into(),
            "-p".into(),
        ],
    };
    args.push(prompt.to_string());
    args
}

/// `git status --porcelain` lines of a folder, or None outside a repository.
fn git_status(cwd: &Path) -> Option<BTreeSet<String>> {
    let output = Command::new("git")
        .args(["status", "--porcelain", "--untracked-files=all"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    output.status.success().then(|| {
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::to_string)
            .collect()
    })
}

/// Paths whose status changed during the run (new entries in `git status`).
fn changed_files(before: &BTreeSet<String>, after: &BTreeSet<String>) -> Vec<String> {
    after
        .difference(before)
        .map(|line| line.get(3..).unwrap_or(line).trim().to_string())
        .collect()
}

fn keep_tail(text: &str, limit: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let tail: String = text
        .chars()
        .rev()
        .take(limit)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("[…earlier output cut]\n{tail}")
}

fn format_duration(elapsed: Duration) -> String {
    let secs = elapsed.as_secs();
    if secs < 60 {
        format!("{secs}s")
    } else {
        format!("{}m{:02}s", secs / 60, secs % 60)
    }
}

/// Whether a failed run is the CLI asking for a sign-in rather than the task going wrong.
fn looks_signed_out(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    [
        "401 unauthorized",
        "not logged in",
        "missing bearer",
        "please log in",
        "please login",
        "login required",
        "no credential configured",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

struct Outcome {
    ok: bool,
    text: String,
}

fn spawn_reader(mut pipe: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = pipe.read_to_end(&mut buffer);
        String::from_utf8_lossy(&buffer).into_owned()
    })
}

fn run_cousin(
    cousin: Cousin,
    program: &Path,
    mode: Mode,
    cwd: &Path,
    task: &str,
    files: &[String],
    timeout: Duration,
) -> Outcome {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let last_message =
        std::env::temp_dir().join(format!("athena-cousin-{}-{stamp}.txt", std::process::id()));
    let prompt = brief(task, files, mode);
    let before = git_status(cwd);
    let started = Instant::now();
    let child = Command::new(program)
        .args(command_args(cousin, mode, cwd, &prompt, &last_message))
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(e) => {
            return Outcome {
                ok: false,
                text: format!("cousin_failed_to_start: {} ({e})", program.display()),
            }
        }
    };
    let stdout = spawn_reader(child.stdout.take().expect("piped stdout"));
    let stderr = spawn_reader(child.stderr.take().expect("piped stderr"));
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if started.elapsed() >= timeout => {
                timed_out = true;
                let _ = child.kill();
                break child.wait().ok();
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(_) => break None,
        }
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    let answer = std::fs::read_to_string(&last_message)
        .ok()
        .filter(|text| !text.trim().is_empty())
        .unwrap_or_else(|| stdout.clone());
    let _ = std::fs::remove_file(&last_message);

    let changed = match (&before, git_status(cwd)) {
        (Some(before), Some(after)) => changed_files(before, &after),
        _ => Vec::new(),
    };
    let elapsed = format_duration(started.elapsed());
    let ok = !timed_out && status.is_some_and(|s| s.success());
    let signed_out = !ok && looks_signed_out(&format!("{stdout}\n{stderr}"));
    let mut text = if signed_out {
        format!(
            "cousin_not_logged_in: {} is not signed in on this computer; the person has to sign in \
({}) before it can take tasks. Carry on without it.",
            cousin.id(),
            cousin.login_hint()
        )
    } else if !ok && format!("{stdout}\n{stderr}").contains("auto-denied") {
        format!(
            "cousin_needs_permission: {} stopped because a tool it needed (usually a shell command) \
cannot be approved in headless mode. Give it a task that needs no commands, or do this part yourself.",
            cousin.id()
        )
    } else if timed_out {
        format!(
            "cousin_timeout: {} did not finish within {}; it was stopped.",
            cousin.id(),
            format_duration(timeout)
        )
    } else if ok {
        format!(
            "{} finished ({} mode) in {elapsed}.",
            cousin.id(),
            if mode == Mode::Read { "read" } else { "write" }
        )
    } else {
        format!(
            "cousin_failed: {} exited with {} after {elapsed}.",
            cousin.id(),
            status
                .map(|s| s.to_string())
                .unwrap_or_else(|| "no status".to_string())
        )
    };
    if !changed.is_empty() {
        text.push_str("\nChanged files (check them before relying on the result):\n");
        for path in &changed {
            text.push_str(&format!("- {path}\n"));
        }
    } else if mode == Mode::Write && ok {
        text.push_str("\nNo file changed.");
    }
    let body = if ok || !answer.trim().is_empty() {
        answer
    } else {
        stderr
    };
    if !signed_out && !body.trim().is_empty() {
        text.push_str("\n\n");
        text.push_str(&keep_tail(&body, ANSWER_LIMIT));
    }
    Outcome { ok, text }
}

// ------------------------------------------------------------------ Athena chat bridge

/// Athena's local listener, which runs a Codex task in the Codex chat linked to this Claude chat.
struct Bridge {
    addr: String,
    token: String,
    chat: String,
}

impl Bridge {
    fn from_env() -> Option<Self> {
        let url = std::env::var("ATHENA_BRIDGE_URL").ok()?;
        let addr = url
            .strip_prefix("http://")?
            .trim_end_matches('/')
            .to_string();
        // Only this computer: the token must never travel.
        if !addr.starts_with("127.0.0.1:") {
            return None;
        }
        Some(Self {
            addr,
            token: std::env::var("ATHENA_BRIDGE_TOKEN").ok()?,
            chat: std::env::var("ATHENA_CHAT_ID").ok()?,
        })
    }

    /// The webview's outcome, or None when the bridge cannot be reached.
    fn run(&self, cousin: Cousin, mode: Mode, task: &str, wait: Duration) -> Option<Value> {
        use std::net::TcpStream;
        let body = json!({
            "chatId": self.chat,
            "agent": cousin.id(),
            "mode": if mode == Mode::Write { "write" } else { "read" },
            "task": task,
        })
        .to_string();
        let mut stream = TcpStream::connect(&self.addr).ok()?;
        stream.set_read_timeout(Some(wait)).ok()?;
        let request = format!(
            "POST /cousin/run HTTP/1.1\r\nHost: {}\r\nX-Athena-Token: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            self.addr,
            self.token,
            body.len()
        );
        stream.write_all(request.as_bytes()).ok()?;
        let mut response = String::new();
        stream.read_to_string(&mut response).ok()?;
        let (head, payload) = response.split_once("\r\n\r\n")?;
        if !head
            .lines()
            .next()
            .is_some_and(|line| line.contains(" 200"))
        {
            return None;
        }
        serde_json::from_str(payload.trim()).ok()
    }
}

/// A task the Codex chat in Athena ran, reported like a headless run.
fn chat_report(
    cousin: Cousin,
    mode: Mode,
    outcome: &Value,
    changed: &[String],
    elapsed: Duration,
    timeout: Duration,
) -> Outcome {
    let status = outcome
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let ok = status == "done" && outcome.get("ok").and_then(Value::as_bool) == Some(true);
    let answer = outcome
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let elapsed = format_duration(elapsed);
    let mut text = if status == "timeout" {
        format!(
            "cousin_timeout: {} did not finish within {} in the chat open in Athena.",
            cousin.id(),
            format_duration(timeout)
        )
    } else if ok {
        format!(
            "{} finished in its chat open in Athena ({} mode) in {elapsed}; the person watched it work.",
            cousin.id(),
            if mode == Mode::Read { "read" } else { "write" }
        )
    } else {
        format!(
            "cousin_failed: {} stopped in its chat open in Athena after {elapsed} (failed, or the person interrupted it).",
            cousin.id()
        )
    };
    if !changed.is_empty() {
        text.push_str("\nChanged files (check them before relying on the result):\n");
        for path in changed {
            text.push_str(&format!("- {path}\n"));
        }
    } else if mode == Mode::Write && ok {
        text.push_str("\nNo file changed.");
    }
    if !answer.trim().is_empty() {
        text.push_str("\n\n");
        text.push_str(&keep_tail(answer, ANSWER_LIMIT));
    }
    Outcome { ok, text }
}

// ------------------------------------------------------------------ MCP

struct Server {
    cousins: Vec<(Cousin, PathBuf)>,
    timeout: Duration,
    bridge: Option<Bridge>,
}

impl Server {
    fn ids(&self) -> Vec<&'static str> {
        self.cousins.iter().map(|(c, _)| c.id()).collect()
    }

    fn instructions(&self) -> String {
        let list: Vec<String> = self
            .cousins
            .iter()
            .map(|(c, _)| format!("{} ({})", c.id(), c.label()))
            .collect();
        format!(
            "Cousin agents connected to this chat: {}. cousin_run hands one well-scoped task to one of \
them; it runs in this folder on the cousin's own plan, so it costs none of your tokens. Good fits: \
writing or fixing tests, boilerplate, a mechanical refactor across files, an independent review, \
searching the code for something specific. Keep design decisions and the conversation with the \
person to yourself. Give a self-contained task (goal, files, what done means); use mode \"read\" \
unless the task is to change files. Check what a cousin changed before you report it as done.",
            list.join(", ")
        )
    }

    fn tools(&self) -> Value {
        json!([{
            "name": "cousin_run",
            "description": "Run one well-scoped task on a connected cousin agent (another coding agent) in this folder and return its report and the files it changed. Takes minutes; do not call it for something you can answer at once.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agent": { "type": "string", "enum": self.ids(), "description": "Which connected cousin runs the task." },
                    "task": { "type": "string", "description": "Self-contained brief: the goal, the constraints and what to return." },
                    "mode": { "type": "string", "enum": ["read", "write"], "description": "read: may only look (default). write: may edit files in this folder, never commit." },
                    "files": { "type": "array", "items": { "type": "string" }, "description": "Files to start from, relative to this folder." }
                },
                "required": ["agent", "task"]
            }
        }])
    }

    fn call(&self, name: &str, args: &Value) -> Value {
        if name != "cousin_run" {
            return tool_error(format!("unknown tool {name}"));
        }
        let Some(cousin) = args
            .get("agent")
            .and_then(Value::as_str)
            .and_then(Cousin::parse)
        else {
            return tool_error(format!(
                "cousin_unknown: connected cousins are {}",
                self.ids().join(", ")
            ));
        };
        let Some((_, program)) = self.cousins.iter().find(|(c, _)| *c == cousin) else {
            return tool_error(format!(
                "cousin_not_connected: {} is not connected to this chat; connected: {}",
                cousin.id(),
                self.ids().join(", ")
            ));
        };
        let task = args.get("task").and_then(Value::as_str).unwrap_or_default();
        if task.trim().is_empty() {
            return tool_error("cousin_empty_task: give the cousin a task".to_string());
        }
        let mode = if args.get("mode").and_then(Value::as_str) == Some("write") {
            Mode::Write
        } else {
            Mode::Read
        };
        let files: Vec<String> = args
            .get("files")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        // Codex and Antigravity chats linked in Athena run the task live, in view.
        if matches!(cousin, Cousin::Codex | Cousin::Antigravity) {
            if let Some(bridge) = &self.bridge {
                let before = git_status(&cwd);
                let started = Instant::now();
                let wait = self.timeout + Duration::from_secs(60);
                let prompt = brief(task, &files, mode);
                match bridge.run(cousin, mode, &prompt, wait) {
                    Some(outcome)
                        if outcome.get("status").and_then(Value::as_str) != Some("unavailable") =>
                    {
                        let changed = match (&before, git_status(&cwd)) {
                            (Some(before), Some(after)) => changed_files(before, &after),
                            _ => Vec::new(),
                        };
                        let report = chat_report(
                            cousin,
                            mode,
                            &outcome,
                            &changed,
                            started.elapsed(),
                            self.timeout,
                        );
                        return json!({ "content": [{ "type": "text", "text": report.text }], "isError": !report.ok });
                    }
                    // No Codex chat open (or busy): the headless run below.
                    _ => {}
                }
            }
        }
        let outcome = run_cousin(cousin, program, mode, &cwd, task, &files, self.timeout);
        json!({ "content": [{ "type": "text", "text": outcome.text }], "isError": !outcome.ok })
    }

    fn handle(&self, body: &str) -> Option<String> {
        let msg: Value = match serde_json::from_str(body) {
            Ok(v) => v,
            Err(e) => {
                return Some(
                    json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": e.to_string() } })
                        .to_string(),
                )
            }
        };
        let id = msg.get("id").cloned()?;
        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let result = match method {
            "initialize" => json!({
                "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL_VERSION),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                "instructions": self.instructions(),
            }),
            "ping" => json!({}),
            "tools/list" => json!({ "tools": self.tools() }),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                self.call(name, &args)
            }
            other => {
                return Some(
                    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("method not found: {other}") } })
                        .to_string(),
                )
            }
        };
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
    }
}

fn tool_error(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

fn parse_server(argv: &[String]) -> Result<Server, String> {
    let mut cousins: Vec<(Cousin, PathBuf)> = Vec::new();
    let mut timeout = Duration::from_secs(DEFAULT_TIMEOUT_SECS);
    let mut i = 1;
    while i < argv.len() {
        match argv[i].as_str() {
            "--agent" => {
                let value = argv.get(i + 1).ok_or("--agent needs id=path")?;
                let (id, path) = value.split_once('=').ok_or("--agent needs id=path")?;
                let cousin = Cousin::parse(id).ok_or_else(|| format!("unknown cousin {id}"))?;
                if !cousins.iter().any(|(c, _)| *c == cousin) {
                    cousins.push((cousin, PathBuf::from(path)));
                }
                i += 2;
            }
            "--timeout-secs" => {
                let value = argv
                    .get(i + 1)
                    .and_then(|v| v.parse::<u64>().ok())
                    .ok_or("--timeout-secs needs a number")?;
                timeout = Duration::from_secs(value.max(1));
                i += 2;
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    cousins.sort_by_key(|(c, _)| *c);
    Ok(Server {
        cousins,
        timeout,
        bridge: None,
    })
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().map(String::as_str) != Some("serve") {
        eprintln!("usage: athena-cousins serve --agent codex=/path [--agent kimi=/path]… [--timeout-secs N]");
        std::process::exit(2);
    }
    let server = match parse_server(&argv) {
        Ok(server) => Server {
            bridge: Bridge::from_env(),
            ..server
        },
        Err(e) => {
            eprintln!("[{SERVER_NAME}] {e}");
            std::process::exit(2);
        }
    };
    eprintln!("[{SERVER_NAME}] cousins: {:?}", server.ids());
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        if let Some(response) = server.handle(&line) {
            if writeln!(stdout, "{response}").is_err() || stdout.flush().is_err() {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("athena-cousins-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A stand-in cousin: prints its arguments, writes a file when asked, sleeps when asked.
    #[cfg(unix)]
    fn fake_agent(dir: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-agent.sh");
        std::fs::write(
            &path,
            "#!/bin/sh\ncase \"$*\" in *SLEEP*) sleep 5;; esac\ncase \"$*\" in *WRITE_FILE*) echo hi > made.txt;; esac\necho \"ARGS: $*\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn each_cousin_gets_its_non_interactive_command() {
        let cwd = Path::new("/repo");
        let out = Path::new("/tmp/last.txt");
        let codex = command_args(Cousin::Codex, Mode::Read, cwd, "P", out);
        assert_eq!(
            &codex[..5],
            ["exec", "--cd", "/repo", "--sandbox", "read-only"]
        );
        assert!(codex.contains(&"--output-last-message".to_string()));
        assert_eq!(codex.last().unwrap(), "P");
        let codex_write = command_args(Cousin::Codex, Mode::Write, cwd, "P", out);
        assert!(codex_write.contains(&"workspace-write".to_string()));
        assert_eq!(
            command_args(Cousin::Kimi, Mode::Read, cwd, "P", out),
            ["--output-format", "text", "-p", "P"]
        );
        assert_eq!(
            command_args(Cousin::Kimi, Mode::Write, cwd, "P", out)[2],
            "--yolo"
        );
        assert_eq!(
            command_args(Cousin::Antigravity, Mode::Write, cwd, "P", out),
            [
                "--output-format",
                "text",
                "--mode",
                "accept-edits",
                "-p",
                "P"
            ]
        );
    }

    #[test]
    fn the_brief_carries_files_and_the_mode_rules() {
        let read = brief("Find the bug", &["src/a.ts".into()], Mode::Read);
        assert!(read.contains("- src/a.ts") && read.contains("Do not modify"));
        assert!(brief("Add tests", &[], Mode::Write).contains("do not commit"));
    }

    #[test]
    fn changed_files_are_the_new_status_lines() {
        let before: BTreeSet<String> = [" M src/a.ts".to_string()].into();
        let after: BTreeSet<String> = [
            " M src/a.ts".to_string(),
            "?? src/a.test.ts".to_string(),
            " M src/b.ts".to_string(),
        ]
        .into();
        assert_eq!(
            changed_files(&before, &after),
            ["src/b.ts", "src/a.test.ts"]
        );
    }

    #[test]
    fn a_missing_sign_in_is_named() {
        assert!(looks_signed_out(
            "ERROR: unexpected status 401 Unauthorized: Missing bearer"
        ));
        assert!(looks_signed_out("Not logged in"));
        assert!(looks_signed_out(
            "error: provider managed:kimi-code has no credential configured"
        ));
        assert!(!looks_signed_out("error[E0308]: mismatched types"));
    }

    #[test]
    fn long_answers_keep_their_end() {
        let text = format!("{}END", "x".repeat(50));
        let kept = keep_tail(&text, 10);
        assert!(kept.ends_with("END") && kept.starts_with("[…earlier output cut]"));
    }

    #[test]
    fn lists_only_connected_cousins_and_refuses_the_others() {
        let server = parse_server(&[
            "serve".into(),
            "--agent".into(),
            "kimi=/bin/kimi".into(),
            "--agent".into(),
            "codex=/bin/codex".into(),
        ])
        .unwrap();
        assert_eq!(server.ids(), ["codex", "kimi"]);
        let list: Value = serde_json::from_str(
            &server
                .handle(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            list["result"]["tools"][0]["inputSchema"]["properties"]["agent"]["enum"],
            json!(["codex", "kimi"])
        );
        let refused = server.call(
            "cousin_run",
            &json!({ "agent": "antigravity", "task": "x" }),
        );
        assert_eq!(refused["isError"], true);
        assert!(refused["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("cousin_not_connected"));
        let init: Value = serde_json::from_str(
            &server
                .handle(r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}"#)
                .unwrap(),
        )
        .unwrap();
        assert!(init["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("codex"));
    }

    /// A one-shot stand-in for Athena's listener: checks the token and answers `reply`.
    fn fake_athena(reply: Value) -> (Bridge, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                request.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&request).to_string();
                if let Some((head, body)) = text.split_once("\r\n\r\n") {
                    let length: usize = head
                        .lines()
                        .find_map(|l| l.strip_prefix("Content-Length: "))
                        .and_then(|v| v.trim().parse().ok())
                        .unwrap_or(0);
                    if body.len() >= length {
                        break;
                    }
                }
            }
            let body = reply.to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
            String::from_utf8_lossy(&request).to_string()
        });
        let bridge = Bridge {
            addr,
            token: "secret".into(),
            chat: "chat-1".into(),
        };
        (bridge, handle)
    }

    #[test]
    fn a_codex_task_runs_in_the_chat_open_in_athena() {
        let (bridge, request) =
            fake_athena(json!({ "status": "done", "ok": true, "text": "All tests pass." }));
        let server = Server {
            bridge: Some(bridge),
            ..parse_server(&[
                "serve".into(),
                "--agent".into(),
                "codex=/nonexistent/codex".into(),
            ])
            .unwrap()
        };
        let result = server.call(
            "cousin_run",
            &json!({ "agent": "codex", "task": "run the tests", "mode": "read" }),
        );
        let request = request.join().unwrap();
        assert!(request.starts_with("POST /cousin/run "));
        assert!(request.contains("X-Athena-Token: secret"));
        assert!(request.contains(r#""chatId":"chat-1""#));
        assert_eq!(result["isError"], false);
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("finished in its chat open in Athena"));
        assert!(text.ends_with("All tests pass."));
    }

    #[test]
    fn without_an_open_codex_chat_the_cousin_runs_headless() {
        let (bridge, request) = fake_athena(json!({ "status": "unavailable" }));
        let server = Server {
            bridge: Some(bridge),
            ..parse_server(&[
                "serve".into(),
                "--agent".into(),
                "codex=/nonexistent/codex".into(),
            ])
            .unwrap()
        };
        let result = server.call("cousin_run", &json!({ "agent": "codex", "task": "x" }));
        request.join().unwrap();
        // The headless fallback ran (and could not start the fake path).
        assert!(result["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("cousin_failed_to_start"));
    }

    #[test]
    fn the_bridge_only_talks_to_this_computer() {
        std::env::set_var("ATHENA_BRIDGE_TOKEN", "t");
        std::env::set_var("ATHENA_CHAT_ID", "c");
        std::env::set_var("ATHENA_BRIDGE_URL", "http://10.0.0.5:9123");
        assert!(Bridge::from_env().is_none());
        std::env::set_var("ATHENA_BRIDGE_URL", "http://127.0.0.1:9123/");
        assert_eq!(
            Bridge::from_env().map(|b| b.addr).as_deref(),
            Some("127.0.0.1:9123")
        );
    }

    #[cfg(unix)]
    #[test]
    fn runs_a_cousin_and_reports_what_it_changed() {
        let dir = temp("run");
        let agent = fake_agent(&dir);
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let _ = Command::new("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .status();
        let outcome = run_cousin(
            Cousin::Kimi,
            &agent,
            Mode::Write,
            &repo,
            "WRITE_FILE please",
            &[],
            Duration::from_secs(20),
        );
        assert!(outcome.ok, "{}", outcome.text);
        assert!(outcome.text.contains("kimi finished (write mode)"));
        assert!(outcome.text.contains("- made.txt"));
        assert!(outcome
            .text
            .contains("ARGS: --output-format text --yolo -p WRITE_FILE please"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn stops_a_cousin_that_runs_past_the_limit() {
        let dir = temp("timeout");
        let agent = fake_agent(&dir);
        let outcome = run_cousin(
            Cousin::Antigravity,
            &agent,
            Mode::Read,
            &dir,
            "SLEEP",
            &[],
            Duration::from_secs(1),
        );
        assert!(!outcome.ok);
        assert!(outcome.text.starts_with("cousin_timeout"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
