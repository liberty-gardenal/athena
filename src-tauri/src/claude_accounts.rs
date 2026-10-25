//! Several Claude accounts on one machine.
//!
//! Claude Code keeps everything about an account under one config folder, chosen with
//! `CLAUDE_CONFIG_DIR` (`~/.claude` when unset). Each extra account gets its own folder in
//! Athena's data directory. Credentials and runtime state stay private to it; skills, agents,
//! commands, plugins, conversation history and MCP servers are shared with `~/.claude`, so every
//! account sees the same tools and can resume the same conversations.

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};

use crate::paths::app_data_dir;

pub const DEFAULT_ACCOUNT: &str = "default";
const REGISTRY_FILE: &str = "claude-accounts.json";
const ACCOUNTS_DIR: &str = "claude-accounts";
const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";

/// Linked into each account folder: the same tools and history for every account.
const SHARED_DIRS: &[&str] = &[
    "skills",
    "agents",
    "commands",
    "plugins",
    "output-styles",
    "hooks",
    "projects",
    "plans",
    "todos",
    "file-history",
];
const SHARED_LINKED_FILES: &[&str] = &["CLAUDE.md"];
/// Copied, because Claude rewrites them by replacing the file, which would break a link.
const SHARED_COPIED_FILES: &[&str] = &["settings.json", "keybindings.json"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct StoredAccount {
    id: String,
    label: String,
    config_dir: String,
    created_at: u64,
}

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
struct Registry {
    #[serde(default)]
    accounts: Vec<StoredAccount>,
    #[serde(default)]
    active_id: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub id: String,
    pub label: String,
    /// None for the default account, which uses `~/.claude`.
    pub config_dir: Option<String>,
    pub active: bool,
    pub logged_in: bool,
    pub email: Option<String>,
    pub subscription: Option<String>,
}

#[derive(Default)]
pub struct ClaudeLogins {
    running: Mutex<HashMap<String, Arc<Mutex<Child>>>>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn home_dir() -> Option<PathBuf> {
    dirs_next::home_dir()
}

fn registry_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(REGISTRY_FILE))
}

fn accounts_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(ACCOUNTS_DIR))
}

fn load(app: &AppHandle) -> Registry {
    registry_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, registry: &Registry) -> Result<(), String> {
    let path = registry_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(registry).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// The config folder of an account, or None for the default one.
pub fn config_dir_for(app: &AppHandle, id: Option<&str>) -> Result<Option<String>, String> {
    let registry = load(app);
    let id = id
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .or(registry.active_id.clone());
    match id.as_deref() {
        None | Some(DEFAULT_ACCOUNT) => Ok(None),
        Some(id) => registry
            .accounts
            .iter()
            .find(|account| account.id == id)
            .map(|account| Some(account.config_dir.clone()))
            .ok_or_else(|| "unknown_account".to_string()),
    }
}

/// Claude 2.1+ names a folder's Keychain item after the first 8 hex digits of its path's SHA-256.
pub fn keychain_service(config_dir: Option<&str>) -> String {
    match config_dir {
        None => KEYCHAIN_SERVICE.to_string(),
        Some(dir) => {
            let digest = Sha256::digest(dir.as_bytes());
            let hex: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
            format!("{KEYCHAIN_SERVICE}-{hex}")
        }
    }
}

fn token_from_secret(secret: &str) -> Option<String> {
    let value: Value = serde_json::from_str(secret).ok()?;
    value
        .get("claudeAiOauth")?
        .get("accessToken")?
        .as_str()
        .filter(|t| !t.is_empty())
        .map(str::to_string)
}

/// The OAuth access token of an account's folder: its credentials file, then the system keyring.
pub fn token_for(config_dir: Option<&str>) -> Option<String> {
    let folder = match config_dir {
        Some(dir) => PathBuf::from(dir),
        None => home_dir()?.join(".claude"),
    };
    if let Ok(raw) = fs::read_to_string(folder.join(".credentials.json")) {
        if let Some(token) = token_from_secret(&raw) {
            return Some(token);
        }
    }
    let service = keychain_service(config_dir);
    let mut users: Vec<String> = Vec::new();
    if let Ok(user) = std::env::var("USER").or_else(|_| std::env::var("USERNAME")) {
        if !user.is_empty() {
            users.push(user);
        }
    }
    users.push("claude-code-user".to_string());
    for user in users {
        if let Some(secret) = crate::keychain::read_generic(&service, &user) {
            if let Some(token) = token_from_secret(&secret) {
                return Some(token);
            }
        }
    }
    None
}

/// Drops what belongs to the signed-in account from `~/.claude.json`: its identity and caches.
fn shareable_global_config(raw: &str) -> Option<String> {
    let mut value: Value = serde_json::from_str(raw).ok()?;
    let map = value.as_object_mut()?;
    map.retain(|key, _| {
        !(key == "oauthAccount"
            || key == "userID"
            || key.contains("Cache")
            || key.starts_with("cached")
            || key.starts_with("passes")
            || key.starts_with("bridgeOauth"))
    });
    serde_json::to_string_pretty(&value).ok()
}

#[cfg(unix)]
fn link(source: &Path, target: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(source, target)
}

#[cfg(windows)]
fn link(source: &Path, target: &Path) -> std::io::Result<()> {
    if source.is_dir() {
        std::os::windows::fs::symlink_dir(source, target)
    } else {
        std::os::windows::fs::symlink_file(source, target)
    }
}

/// Fills a new account folder with links to the shared parts of `~/.claude`.
fn provision(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("could not create the account folder: {e}"))?;
    let Some(home) = home_dir() else {
        return Ok(());
    };
    let base = home.join(".claude");
    for name in SHARED_DIRS {
        let source = base.join(name);
        if !source.exists() {
            let _ = fs::create_dir_all(&source);
        }
        let target = dir.join(name);
        if source.is_dir() && fs::symlink_metadata(&target).is_err() {
            let _ = link(&source, &target);
        }
    }
    for name in SHARED_LINKED_FILES {
        let source = base.join(name);
        let target = dir.join(name);
        if source.is_file() && fs::symlink_metadata(&target).is_err() {
            let _ = link(&source, &target);
        }
    }
    for name in SHARED_COPIED_FILES {
        let source = base.join(name);
        let target = dir.join(name);
        if source.is_file() && !target.exists() {
            let _ = fs::copy(&source, &target);
        }
    }
    let target = dir.join(".claude.json");
    if !target.exists() {
        if let Some(shared) = fs::read_to_string(home.join(".claude.json"))
            .ok()
            .and_then(|raw| shareable_global_config(&raw))
        {
            let _ = fs::write(&target, shared);
        }
    }
    Ok(())
}

fn claude_command(config_dir: Option<&str>, args: &[&str]) -> Result<std::process::Command, String> {
    let program = crate::claude_chat::resolve_claude()
        .ok_or_else(|| crate::claude_chat::NOT_FOUND_ERROR.to_string())?;
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    let mut command = crate::claude_chat::build_command(&program, &args, "");
    match config_dir {
        Some(dir) => command.env("CLAUDE_CONFIG_DIR", dir),
        None => command.env_remove("CLAUDE_CONFIG_DIR"),
    };
    Ok(command)
}

fn status_of(config_dir: Option<&str>) -> (bool, Option<String>, Option<String>) {
    let Ok(mut command) = claude_command(config_dir, &["auth", "status", "--json"]) else {
        return (false, None, None);
    };
    command.stdin(Stdio::null());
    let Ok(output) = command.output() else {
        return (false, None, None);
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let json = text.find('{').and_then(|start| serde_json::from_str::<Value>(&text[start..]).ok());
    let Some(json) = json else {
        return (false, None, None);
    };
    let field = |name: &str| json.get(name).and_then(Value::as_str).map(str::to_string);
    (
        json.get("loggedIn").and_then(Value::as_bool).unwrap_or(false),
        field("email"),
        field("subscriptionType"),
    )
}

fn views(app: &AppHandle) -> Vec<AccountView> {
    let registry = load(app);
    let active = registry.active_id.clone().unwrap_or_else(|| DEFAULT_ACCOUNT.to_string());
    let mut entries: Vec<(String, String, Option<String>)> =
        vec![(DEFAULT_ACCOUNT.to_string(), String::new(), None)];
    entries.extend(
        registry
            .accounts
            .iter()
            .map(|a| (a.id.clone(), a.label.clone(), Some(a.config_dir.clone()))),
    );
    // Each status check starts the CLI once; run them side by side.
    let handles: Vec<_> = entries
        .into_iter()
        .map(|(id, label, dir)| {
            std::thread::spawn(move || {
                let (logged_in, email, subscription) = status_of(dir.as_deref());
                (id, label, dir, logged_in, email, subscription)
            })
        })
        .collect();
    handles
        .into_iter()
        .filter_map(|handle| handle.join().ok())
        .map(|(id, label, config_dir, logged_in, email, subscription)| AccountView {
            active: id == active,
            id,
            label,
            config_dir,
            logged_in,
            email,
            subscription,
        })
        .collect()
}

#[tauri::command]
pub async fn claude_accounts_list(app: AppHandle) -> Result<Vec<AccountView>, String> {
    tokio::task::spawn_blocking(move || Ok(views(&app)))
        .await
        .map_err(|e| format!("claude_accounts_list: {e}"))?
}

#[tauri::command]
pub async fn claude_account_add(app: AppHandle, label: String) -> Result<AccountView, String> {
    tokio::task::spawn_blocking(move || {
        let id = format!("acc-{}", now_ms());
        let dir = accounts_root(&app)?.join(&id);
        provision(&dir)?;
        let label = label.trim().chars().take(60).collect::<String>();
        let mut registry = load(&app);
        registry.accounts.push(StoredAccount {
            id: id.clone(),
            label: label.clone(),
            config_dir: dir.to_string_lossy().to_string(),
            created_at: now_ms(),
        });
        save(&app, &registry)?;
        Ok(AccountView {
            id,
            label,
            config_dir: Some(dir.to_string_lossy().to_string()),
            active: false,
            logged_in: false,
            email: None,
            subscription: None,
        })
    })
    .await
    .map_err(|e| format!("claude_account_add: {e}"))?
}

/// Runs `claude auth login` for an account; the browser opens on the Anthropic sign-in page.
/// Output lines stream as `claude-account://login/{id}`; resolves when the CLI exits.
#[tauri::command]
pub async fn claude_account_login(
    app: AppHandle,
    logins: State<'_, ClaudeLogins>,
    id: String,
) -> Result<bool, String> {
    let config_dir = config_dir_for(&app, Some(&id))?;
    let mut command = claude_command(config_dir.as_deref(), &["auth", "login", "--claudeai"])?;
    command.stdin(Stdio::null());
    let mut child = command.spawn().map_err(|e| format!("could not start Claude: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child = Arc::new(Mutex::new(child));
    logins
        .running
        .lock()
        .map_err(|_| "lock")?
        .insert(id.clone(), Arc::clone(&child));

    let event = format!("claude-account://login/{id}");
    for stream in [stdout.map(|s| Box::new(s) as Box<dyn std::io::Read + Send>), stderr.map(|s| Box::new(s) as Box<dyn std::io::Read + Send>)]
        .into_iter()
        .flatten()
    {
        let app = app.clone();
        let event = event.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    let _ = app.emit(&event, line);
                }
            }
        });
    }

    let waiter = Arc::clone(&child);
    let success = tokio::task::spawn_blocking(move || loop {
        if let Ok(mut guard) = waiter.lock() {
            match guard.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) => {}
                Err(_) => break false,
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    })
    .await
    .unwrap_or(false);
    if let Ok(mut running) = logins.running.lock() {
        running.remove(&id);
    }
    Ok(success)
}

#[tauri::command]
pub fn claude_account_login_cancel(logins: State<'_, ClaudeLogins>, id: String) {
    if let Some(child) = logins.running.lock().ok().and_then(|mut r| r.remove(&id)) {
        if let Ok(mut child) = child.lock() {
            let _ = child.kill();
        }
    }
}

#[tauri::command]
pub async fn claude_account_set_active(app: AppHandle, id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let mut registry = load(&app);
        if id != DEFAULT_ACCOUNT && !registry.accounts.iter().any(|a| a.id == id) {
            return Err("unknown_account".to_string());
        }
        registry.active_id = (id != DEFAULT_ACCOUNT).then_some(id);
        save(&app, &registry)
    })
    .await
    .map_err(|e| format!("claude_account_set_active: {e}"))?
}

#[tauri::command]
pub async fn claude_account_rename(app: AppHandle, id: String, label: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let mut registry = load(&app);
        let account = registry
            .accounts
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or("unknown_account")?;
        account.label = label.trim().chars().take(60).collect();
        save(&app, &registry)
    })
    .await
    .map_err(|e| format!("claude_account_rename: {e}"))?
}

/// Signs the account out, then deletes its folder. Only folders Athena created are removed.
#[tauri::command]
pub async fn claude_account_remove(app: AppHandle, id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        if id == DEFAULT_ACCOUNT {
            return Err("cannot_remove_default".to_string());
        }
        let mut registry = load(&app);
        let Some(index) = registry.accounts.iter().position(|a| a.id == id) else {
            return Ok(());
        };
        let account = registry.accounts.remove(index);
        if registry.active_id.as_deref() == Some(id.as_str()) {
            registry.active_id = None;
        }
        save(&app, &registry)?;
        if let Ok(mut command) = claude_command(Some(&account.config_dir), &["auth", "logout"]) {
            command.stdin(Stdio::null());
            let _ = command.output();
        }
        let root = accounts_root(&app)?;
        let dir = PathBuf::from(&account.config_dir);
        if dir.starts_with(&root) && dir != root {
            // Links into ~/.claude are removed as links; their targets are never touched.
            let _ = fs::remove_dir_all(&dir);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("claude_account_remove: {e}"))?
}

/// Usage of one account (5-hour and weekly windows), as the title bar shows it.
#[tauri::command]
pub async fn claude_account_usage(
    app: AppHandle,
    id: String,
) -> Result<crate::claude_usage::ClaudeUsage, String> {
    let config_dir = config_dir_for(&app, Some(&id))?;
    let token = tokio::task::spawn_blocking(move || token_for(config_dir.as_deref()))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no_token".to_string())?;
    crate::claude_usage::usage_with_token(&token).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keychain_names_follow_claude_code() {
        assert_eq!(keychain_service(None), "Claude Code-credentials");
        let digest = Sha256::digest(b"/tmp/acc");
        let expected: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
        assert_eq!(keychain_service(Some("/tmp/acc")), format!("Claude Code-credentials-{expected}"));
    }

    #[test]
    fn the_shared_config_leaves_the_account_behind() {
        let raw = r#"{"mcpServers":{"a":{}},"projects":{"/x":{}},"oauthAccount":{"emailAddress":"me"},"userID":"u","cachedUsageUtilization":1,"modelAccessCache":{},"passesEligibilityCache":{},"theme":"dark"}"#;
        let shared: Value = serde_json::from_str(&shareable_global_config(raw).unwrap()).unwrap();
        let keys: Vec<&str> = shared.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["mcpServers", "projects", "theme"]);
    }

    #[test]
    fn tokens_are_read_from_the_credentials_shape() {
        assert_eq!(
            token_from_secret(r#"{"claudeAiOauth":{"accessToken":"tok"}}"#).as_deref(),
            Some("tok")
        );
        assert!(token_from_secret("not json").is_none());
    }
}
