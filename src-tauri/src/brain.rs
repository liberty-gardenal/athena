//! Second Brain: the Tauri side of the vault index.
//!
//! The index and the MCP server live in `brain_core` (shared with the standalone `athena-brain`
//! binary). This module keeps one open index for the app's own view, watches the vault while it is
//! open, and writes the launch configs that give every agent the `brain_*` tools.

use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::io::Read;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use crate::brain_core::{
    spawn_watcher, Brain, BrainConfig, GraphData, GraphQuery, NoteInfo, ReadQuery, ReadResult,
    ScanReport, SearchQuery, SearchResult, Stats, WatcherHandle,
};

const BINARY_NAME: &str = if cfg!(windows) {
    "athena-brain.exe"
} else {
    "athena-brain"
};
const MCP_KEY: &str = "brain";
/// Cross-project lessons; the vault's rules let every project write there.
const SHARED_WRITE_FOLDER: &str = "_insights";
const CHANGED_EVENT: &str = "brain://changed";

#[derive(Default)]
pub struct BrainState {
    open: Mutex<Option<OpenBrain>>,
    /// Loopback MCP endpoint for a Hermes on a server, reached through its chat's SSH tunnel.
    http: Mutex<Option<BrainHttp>>,
}

struct BrainHttp {
    vault: PathBuf,
    port: u16,
    token: String,
    server: Arc<tiny_http::Server>,
}

impl Drop for BrainHttp {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrainEndpoint {
    pub port: u16,
    pub token: String,
}

struct OpenBrain {
    brain: Arc<Brain>,
    _watcher: Option<WatcherHandle>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrainBinary {
    pub path: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrainLaunch {
    pub command: String,
    pub args: Vec<String>,
}

fn short_hash(input: &str) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    input.hash(&mut hasher);
    format!("{:x}", hasher.finish())
}

/// Where the standalone server is: beside the app binary in a bundle, under `target/` in dev.
pub fn binary_path() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("ATHENA_BRAIN_BIN") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        let sibling = dir.join(BINARY_NAME);
        if sibling.is_file() {
            return Ok(sibling);
        }
    }
    #[cfg(debug_assertions)]
    {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("debug")
            .join(BINARY_NAME);
        if dev.is_file() {
            return Ok(dev);
        }
    }
    Err("brain_binary_missing".to_string())
}

fn vault_dir(vault: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(vault.trim());
    if !path.is_dir() {
        return Err("vault_not_found".to_string());
    }
    std::fs::canonicalize(&path).map_err(|e| format!("vault_not_found:{e}"))
}

/// The vault folder a working directory belongs to, from `_brain/routing.json`: the context whose
/// `paths` contain the directory. Agents may write only there and in `_insights/`.
fn context_for_cwd(vault: &Path, cwd: Option<&str>) -> Option<String> {
    let cwd = cwd?.trim_end_matches('/');
    if cwd.is_empty() {
        return None;
    }
    let raw = std::fs::read_to_string(vault.join("_brain").join("routing.json")).ok()?;
    let routing: Value = serde_json::from_str(&raw).ok()?;
    routing
        .get("contexts")?
        .as_array()?
        .iter()
        .find_map(|entry| {
            let context = entry.get("context")?.as_str()?;
            let owns = entry
                .get("paths")?
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .any(|path| {
                    let path = path.trim_end_matches('/');
                    cwd == path || cwd.starts_with(&format!("{path}/"))
                });
            owns.then(|| context.to_string())
        })
}

fn serve_args(vault: &Path, cwd: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "serve".to_string(),
        "--vault".to_string(),
        vault.to_string_lossy().into_owned(),
    ];
    let mut folders = vec![SHARED_WRITE_FOLDER.to_string()];
    if let Some(context) = context_for_cwd(vault, cwd) {
        folders.insert(0, context);
    }
    for folder in folders {
        args.push("--allow-write".to_string());
        args.push(folder);
    }
    args
}

fn launch(vault: &str, cwd: Option<&str>) -> Result<BrainLaunch, String> {
    let vault = vault_dir(vault)?;
    Ok(BrainLaunch {
        command: binary_path()?.to_string_lossy().into_owned(),
        args: serve_args(&vault, cwd),
    })
}

fn open_brain(state: &BrainState) -> Result<Arc<Brain>, String> {
    let guard = state
        .open
        .lock()
        .map_err(|_| "brain lock poisoned".to_string())?;
    guard
        .as_ref()
        .map(|open| open.brain.clone())
        .ok_or_else(|| "brain_not_open".to_string())
}

async fn blocking<T: Send + 'static>(
    name: &str,
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|error| format!("{name}: blocking task failed: {error}"))?
}

/// The vault Obsidian has open, for the first-run default.
#[tauri::command]
pub fn brain_default_vault() -> Option<String> {
    let config = dirs_next::config_dir()?
        .join("obsidian")
        .join("obsidian.json");
    let raw = std::fs::read_to_string(config).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let vaults = parsed.get("vaults")?.as_object()?;
    let mut entries: Vec<&Value> = vaults.values().collect();
    // The open vault first, then the most recently used.
    entries.sort_by_key(|vault| {
        let open = vault.get("open").and_then(Value::as_bool).unwrap_or(false);
        let ts = vault.get("ts").and_then(Value::as_i64).unwrap_or(0);
        (!open, -ts)
    });
    entries
        .into_iter()
        .filter_map(|vault| vault.get("path")?.as_str())
        .find(|path| Path::new(path).is_dir())
        .map(str::to_string)
}

#[tauri::command]
pub fn brain_binary() -> BrainBinary {
    BrainBinary {
        path: binary_path()
            .ok()
            .map(|path| path.to_string_lossy().into_owned()),
    }
}

/// Opens (or switches to) the vault's index, brings it up to date and watches it.
#[tauri::command]
pub async fn brain_open(
    app: AppHandle,
    state: State<'_, BrainState>,
    vault: String,
) -> Result<Stats, String> {
    let dir = vault_dir(&vault)?;
    if let Ok(current) = open_brain(&state) {
        if current.vault() == dir.as_path() {
            return blocking("brain_open", move || current.stats()).await;
        }
    }
    let brain = blocking("brain_open", move || {
        let brain = Brain::open(BrainConfig {
            vault: dir,
            db: None,
            allow_write: Vec::new(),
            read_only: true,
        })?;
        brain.scan(false)?;
        Ok(Arc::new(brain))
    })
    .await?;
    let emitter = app.clone();
    let watcher = spawn_watcher(
        brain.clone(),
        Box::new(move |report: ScanReport| {
            let _ = emitter.emit(CHANGED_EVENT, report);
        }),
    )
    .map_err(|error| eprintln!("[brain] watcher unavailable: {error}"))
    .ok();
    let stats_brain = brain.clone();
    *state
        .open
        .lock()
        .map_err(|_| "brain lock poisoned".to_string())? = Some(OpenBrain {
        brain,
        _watcher: watcher,
    });
    blocking("brain_open", move || stats_brain.stats()).await
}

#[tauri::command]
pub fn brain_close(state: State<'_, BrainState>) -> Result<(), String> {
    *state
        .open
        .lock()
        .map_err(|_| "brain lock poisoned".to_string())? = None;
    Ok(())
}

#[tauri::command]
pub async fn brain_stats(state: State<'_, BrainState>) -> Result<Stats, String> {
    let brain = open_brain(&state)?;
    blocking("brain_stats", move || brain.stats()).await
}

#[tauri::command]
pub async fn brain_reindex(state: State<'_, BrainState>, full: bool) -> Result<ScanReport, String> {
    let brain = open_brain(&state)?;
    blocking("brain_reindex", move || brain.scan(full)).await
}

#[tauri::command]
pub async fn brain_search(
    state: State<'_, BrainState>,
    query: SearchQuery,
) -> Result<SearchResult, String> {
    let brain = open_brain(&state)?;
    blocking("brain_search", move || brain.search(&query)).await
}

#[tauri::command]
pub async fn brain_read(
    state: State<'_, BrainState>,
    query: ReadQuery,
) -> Result<ReadResult, String> {
    let brain = open_brain(&state)?;
    blocking("brain_read", move || brain.read(&query)).await
}

#[tauri::command]
pub async fn brain_note_info(
    state: State<'_, BrainState>,
    path: String,
) -> Result<NoteInfo, String> {
    let brain = open_brain(&state)?;
    blocking("brain_note_info", move || brain.note_info(&path)).await
}

#[tauri::command]
pub async fn brain_graph(
    state: State<'_, BrainState>,
    query: GraphQuery,
) -> Result<GraphData, String> {
    let brain = open_brain(&state)?;
    blocking("brain_graph", move || brain.graph(&query)).await
}

fn percent_encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

/// The `obsidian://` link that opens a note of the vault in Obsidian.
fn obsidian_url(vault: &Path, note: &str) -> Result<String, String> {
    let name = vault
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "vault_not_found".to_string())?;
    if note.split('/').any(|part| part == "..") {
        return Err("path_outside_vault".to_string());
    }
    let file = note.strip_suffix(".md").unwrap_or(note);
    Ok(format!(
        "obsidian://open?vault={}&file={}",
        percent_encode(name),
        percent_encode(file)
    ))
}

#[tauri::command]
pub fn brain_open_in_obsidian(state: State<'_, BrainState>, path: String) -> Result<(), String> {
    let brain = open_brain(&state)?;
    let url = obsidian_url(brain.vault(), &path)?;
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "start", ""]);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    command
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("open_failed:{e}"))
}

/// The absolute file of a vault note, refusing anything outside the vault or not markdown.
fn note_file(vault: &Path, note: &str) -> Result<PathBuf, String> {
    let rel = note.trim().trim_start_matches('/');
    if rel.is_empty()
        || !rel.to_ascii_lowercase().ends_with(".md")
        || rel.split(['/', '\\']).any(|part| part == ".." || part.is_empty())
    {
        return Err("invalid_note_path".into());
    }
    let file = vault.join(rel);
    let parent = file
        .parent()
        .and_then(|dir| std::fs::canonicalize(dir).ok())
        .ok_or("note_folder_missing")?;
    if !parent.starts_with(vault) {
        return Err("path_outside_vault".into());
    }
    Ok(parent.join(file.file_name().ok_or("invalid_note_path")?))
}

/// Saves a note edited in the Second Brain view, atomically, and reindexes it.
#[tauri::command]
pub async fn brain_write_note(
    state: State<'_, BrainState>,
    path: String,
    content: String,
) -> Result<(), String> {
    let brain = open_brain(&state)?;
    blocking("brain_write_note", move || {
        let file = note_file(brain.vault(), &path)?;
        let tmp = file.with_extension("md.athena-tmp");
        std::fs::write(&tmp, content.as_bytes()).map_err(|e| format!("write_failed:{e}"))?;
        std::fs::rename(&tmp, &file).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("write_failed:{e}")
        })?;
        brain.scan(false).map(|_| ())
    })
    .await
}

/// Hermes on a server writes like it would locally: its own context folder and `_insights/`.
const HERMES_WRITE_FOLDERS: &[&str] = &["hermes-context", "_insights"];
/// MCP requests are small JSON-RPC lines; anything bigger is refused.
const HTTP_BODY_LIMIT: u64 = 4 * 1024 * 1024;

fn serve_mcp_http(server: Arc<tiny_http::Server>, brain: Arc<Brain>, token: String) {
    for mut request in server.incoming_requests() {
        let authorized = request.headers().iter().any(|h| {
            h.field.equiv("Authorization") && h.value.as_str() == format!("Bearer {token}")
        });
        let respond = |request: tiny_http::Request, status: u16, body: String| {
            let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .expect("static header");
            let _ = request.respond(
                tiny_http::Response::from_string(body)
                    .with_status_code(status)
                    .with_header(header),
            );
        };
        if !authorized {
            respond(request, 401, String::new());
            continue;
        }
        if request.url() != "/mcp" {
            respond(request, 404, String::new());
            continue;
        }
        // Streamable HTTP: requests come as POSTs; this server never opens a stream of its own.
        if *request.method() != tiny_http::Method::Post {
            respond(request, 405, String::new());
            continue;
        }
        let mut body = String::new();
        if request
            .as_reader()
            .take(HTTP_BODY_LIMIT)
            .read_to_string(&mut body)
            .is_err()
        {
            respond(request, 400, String::new());
            continue;
        }
        match crate::brain_core::handle_mcp_body(&brain, &body) {
            Some(answer) => respond(request, 200, answer),
            None => respond(request, 202, String::new()),
        }
    }
}

/// Starts (once per vault) the loopback MCP endpoint a remote Hermes reaches through its SSH
/// tunnel. It binds 127.0.0.1 only and every request must carry the token.
#[tauri::command]
pub async fn brain_http_start(
    state: State<'_, BrainState>,
    vault: String,
) -> Result<BrainEndpoint, String> {
    let dir = vault_dir(&vault)?;
    {
        let current = state.http.lock().map_err(|_| "brain lock poisoned".to_string())?;
        if let Some(http) = current.as_ref().filter(|http| http.vault == dir) {
            return Ok(BrainEndpoint { port: http.port, token: http.token.clone() });
        }
    }
    let vault_path = dir.clone();
    let brain = blocking("brain_http_start", move || {
        let allow_write = HERMES_WRITE_FOLDERS
            .iter()
            .filter(|folder| vault_path.join(folder).is_dir())
            .map(|folder| folder.to_string())
            .collect();
        Brain::open(BrainConfig {
            vault: vault_path,
            db: None,
            allow_write,
            read_only: false,
        })
        .map(Arc::new)
    })
    .await?;
    let server = Arc::new(
        tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("listen_failed:{e}"))?,
    );
    let port = server
        .server_addr()
        .to_ip()
        .map(|addr| addr.port())
        .ok_or("listen_failed")?;
    let token = nanoid::nanoid!(40);
    let worker = server.clone();
    let worker_token = token.clone();
    std::thread::Builder::new()
        .name("brain-mcp-http".into())
        .spawn(move || serve_mcp_http(worker, brain, worker_token))
        .map_err(|e| format!("listen_failed:{e}"))?;
    *state.http.lock().map_err(|_| "brain lock poisoned".to_string())? = Some(BrainHttp {
        vault: dir,
        port,
        token: token.clone(),
        server,
    });
    Ok(BrainEndpoint { port, token })
}

/// How an agent starts the server for a working directory (ACP chats, the copyable CLI line).
#[tauri::command]
pub fn brain_launch(vault: String, cwd: Option<String>) -> Result<BrainLaunch, String> {
    launch(&vault, cwd.as_deref())
}

fn mcp_config_path_inner(vault: &str, cwd: Option<&str>) -> Result<String, String> {
    let spec = launch(vault, cwd)?;
    let config = serde_json::json!({
        "mcpServers": { (MCP_KEY): { "type": "stdio", "command": spec.command, "args": spec.args } }
    });
    let file_name = format!(
        "athena-brain-mcp-{}.json",
        short_hash(&format!("{vault}\n{}", cwd.unwrap_or_default()))
    );
    let path = std::env::temp_dir().join(file_name);
    let body = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// A `--mcp-config` file for Claude (terminal and chat).
#[tauri::command]
pub fn brain_mcp_config_path(vault: String, cwd: Option<String>) -> Result<String, String> {
    mcp_config_path_inner(&vault, cwd.as_deref())
}

fn opencode_config_write_inner(vault: &str, cwd: &str) -> Result<(), String> {
    let _guard = crate::provider_common::opencode_json_lock()
        .lock()
        .map_err(|_| "opencode.json lock poisoned".to_string())?;
    let spec = launch(vault, Some(cwd))?;
    let path = Path::new(cwd).join("opencode.json");
    let mut config: serde_json::Map<String, Value> = if path.is_file() {
        let raw = std::fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?;
        match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Object(map)) => map,
            // Never rewrite a file we cannot parse.
            _ => return Ok(()),
        }
    } else {
        let mut map = serde_json::Map::new();
        map.insert(
            "$schema".to_string(),
            Value::String("https://opencode.ai/config.json".to_string()),
        );
        map
    };
    let mut command = vec![spec.command];
    command.extend(spec.args);
    let mcp = config
        .entry("mcp".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if let Value::Object(mcp_map) = mcp {
        mcp_map.insert(
            MCP_KEY.to_string(),
            serde_json::json!({ "type": "local", "command": command, "enabled": true }),
        );
    }
    let body = serde_json::to_string_pretty(&Value::Object(config)).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))
}

#[tauri::command]
pub async fn brain_opencode_config_write(vault: String, cwd: String) -> Result<(), String> {
    blocking("brain_opencode_config_write", move || {
        opencode_config_write_inner(&vault, &cwd)
    })
    .await
}

fn codex_config_body(existing: &str, spec: &BrainLaunch) -> String {
    let header = format!("[mcp_servers.{MCP_KEY}]");
    let mut kept: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if trimmed == header {
            skipping = true;
            continue;
        }
        if skipping && trimmed.starts_with('[') {
            skipping = false;
        }
        if !skipping {
            kept.push(line);
        }
    }
    let mut body = kept.join("\n");
    if !body.is_empty() && !body.ends_with('\n') {
        body.push('\n');
    }
    let escape = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let args = spec
        .args
        .iter()
        .map(|arg| format!("\"{}\"", escape(arg)))
        .collect::<Vec<_>>()
        .join(", ");
    body.push_str(&format!(
        "\n{header}\ncommand = \"{}\"\nargs = [{args}]\n",
        escape(&spec.command)
    ));
    body
}

fn codex_config_write_inner(vault: &str, cwd: &str) -> Result<(), String> {
    let spec = launch(vault, Some(cwd))?;
    let dir = Path::new(cwd).join(".codex");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    let path = dir.join("config.toml");
    let existing = if path.is_file() {
        std::fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?
    } else {
        String::new()
    };
    std::fs::write(&path, codex_config_body(&existing, &spec))
        .map_err(|e| format!("write_failed:{e}"))
}

#[tauri::command]
pub async fn brain_codex_config_write(vault: String, cwd: String) -> Result<(), String> {
    blocking("brain_codex_config_write", move || {
        codex_config_write_inner(&vault, &cwd)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("athena-brain-tauri-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_working_directory_writes_only_to_its_context_and_insights() {
        let vault = temp_dir("routing");
        std::fs::create_dir_all(vault.join("_brain")).unwrap();
        std::fs::write(
            vault.join("_brain/routing.json"),
            r#"{"contexts":[{"context":"beacon-context","paths":["/code/beacon"]}]}"#,
        )
        .unwrap();
        let args = serve_args(&vault, Some("/code/beacon/apps/web"));
        let writes: Vec<&String> = args
            .iter()
            .skip_while(|arg| *arg != "--allow-write")
            .filter(|arg| *arg != "--allow-write")
            .collect();
        assert_eq!(writes, ["beacon-context", "_insights"]);
        assert_eq!(context_for_cwd(&vault, Some("/code/beaconx")), None);
        assert_eq!(context_for_cwd(&vault, None), None);
    }

    fn post(port: u16, token: &str, body: &str) -> (u16, String) {
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            stream,
            "POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let status = answer[9..12].parse().unwrap();
        let body = answer.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        (status, body)
    }

    #[test]
    fn the_loopback_endpoint_needs_its_token_and_speaks_mcp() {
        let vault = temp_dir("http");
        std::fs::write(vault.join("nota.md"), "# Nota\n\nconteúdo").unwrap();
        let brain = Arc::new(
            Brain::open(BrainConfig {
                vault: vault.clone(),
                db: Some(vault.join("index.sqlite")),
                allow_write: Vec::new(),
                read_only: true,
            })
            .unwrap(),
        );
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let worker = server.clone();
        std::thread::spawn(move || serve_mcp_http(worker, brain, "segredo".into()));

        let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        assert_eq!(post(port, "errado", init).0, 401);
        let (status, body) = post(port, "segredo", init);
        assert_eq!(status, 200);
        assert!(body.contains("athena-brain"));
        let note = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        assert_eq!(post(port, "segredo", note).0, 202);
        server.unblock();
    }

    #[test]
    fn edited_notes_stay_inside_the_vault() {
        let vault = std::fs::canonicalize(temp_dir("write")).unwrap();
        std::fs::create_dir_all(vault.join("proj/sessoes")).unwrap();
        assert_eq!(
            note_file(&vault, "proj/sessoes/a.md").unwrap(),
            vault.join("proj/sessoes/a.md")
        );
        assert!(note_file(&vault, "../fora.md").is_err());
        assert!(note_file(&vault, "proj/notas.txt").is_err());
        assert!(note_file(&vault, "nao-existe/a.md").is_err());
    }

    #[test]
    fn notes_open_in_obsidian_by_vault_name_and_path() {
        let url = obsidian_url(
            Path::new("/x/grand-master-context"),
            "beacon-context/sessões/a b.md",
        )
        .unwrap();
        assert_eq!(
            url,
            "obsidian://open?vault=grand-master-context&file=beacon-context/sess%C3%B5es/a%20b"
        );
        assert!(obsidian_url(Path::new("/x/v"), "../etc/passwd").is_err());
    }

    #[test]
    fn the_codex_block_is_replaced_not_duplicated() {
        let spec = BrainLaunch {
            command: "/Apps/athena-brain".to_string(),
            args: vec![
                "serve".to_string(),
                "--vault".to_string(),
                "/v \"x\"".to_string(),
            ],
        };
        let first = codex_config_body("[model]\nname = \"o3\"\n", &spec);
        let second = codex_config_body(&first, &spec);
        assert_eq!(second.matches("[mcp_servers.brain]").count(), 1);
        assert!(second.contains("[model]"));
        assert!(second.contains(r#"args = ["serve", "--vault", "/v \"x\"""#));
    }
}
