//! Athena account sync: signs in to the Athena sync server (GitHub device flow or email and
//! password) and moves small JSON documents between devices. The server lives in `server/sync`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::paths::app_data_dir;
use crate::provider_common::now_ms;

const USER_AGENT: &str = "Athena";
const GITHUB_DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_SERVER_URL: &str = "https://athena.kondogardenal.shop";
/// Athena's own GitHub OAuth App (device flow, owner liberty-gardenal). A client id is public by
/// design; the device flow needs no secret. Empty hides the GitHub sign-in button.
const DEFAULT_GITHUB_CLIENT_ID: &str = "Ov23liwl51eBZVJs1AH4";
/// Documents the server accepts. Anything else is refused before a request is made.
const DOCUMENTS: &[&str] = &["preferences", "projects", "sessions"];
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

fn server_url() -> String {
    std::env::var("ATHENA_SYNC_SERVER")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string())
        .trim_end_matches('/')
        .to_string()
}

fn github_client_id() -> String {
    std::env::var("ATHENA_SYNC_GITHUB_CLIENT_ID")
        .unwrap_or_else(|_| DEFAULT_GITHUB_CLIENT_ID.to_string())
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| format!("request failed: {e}"))
}

#[derive(Default, Serialize, Deserialize)]
struct CloudConfig {
    #[serde(default)]
    token: String,
    #[serde(default)]
    login: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
    #[serde(default)]
    plan: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    last_push_ms: Option<u64>,
    #[serde(default)]
    last_pull_ms: Option<u64>,
    /// Last server revision this device read or wrote, per document. A write sends it so the
    /// server can refuse to overwrite what another device saved in between.
    #[serde(default)]
    revisions: HashMap<String, u64>,
}

/// Snapshot sent to the frontend. Never includes the session token.
#[derive(Serialize)]
pub struct CloudSyncStatus {
    pub configured: bool,
    pub connected: bool,
    pub github_enabled: bool,
    pub server_url: String,
    pub login: Option<String>,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub plan: Option<String>,
    pub provider: Option<String>,
    pub last_push_ms: Option<u64>,
    pub last_pull_ms: Option<u64>,
}

#[derive(Serialize)]
pub struct CloudDeviceStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub interval: u64,
    pub expires_in: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDocument {
    pub payload: Value,
    pub revision: u64,
    pub updated_at: u64,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("cloud_sync.json"))
}

fn load_config(app: &AppHandle) -> CloudConfig {
    let Ok(path) = config_path(app) else {
        return CloudConfig::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return CloudConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_config(app: &AppHandle, cfg: &CloudConfig) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let raw = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn status_from(cfg: &CloudConfig) -> CloudSyncStatus {
    CloudSyncStatus {
        configured: !server_url().is_empty(),
        connected: !cfg.token.trim().is_empty(),
        github_enabled: !github_client_id().is_empty(),
        server_url: server_url(),
        login: cfg.login.clone(),
        name: cfg.name.clone(),
        avatar_url: cfg.avatar_url.clone(),
        plan: cfg.plan.clone(),
        provider: cfg.provider.clone(),
        last_push_ms: cfg.last_push_ms,
        last_pull_ms: cfg.last_pull_ms,
    }
}

fn bearer(req: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
    req.header("Authorization", format!("Bearer {token}"))
}

/// The server answers errors as `{ "error": "<code>" }`; the code is what the UI translates.
async fn server_error(resp: reqwest::Response) -> String {
    let status = resp.status();
    if status.as_u16() == 401 {
        return "session_expired".to_string();
    }
    let code = resp.json::<Value>().await.ok().and_then(|body| {
        body.get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    code.unwrap_or_else(|| format!("server returned {status}"))
}

fn checked_document(doc: &str) -> Result<&str, String> {
    DOCUMENTS
        .iter()
        .find(|known| **known == doc)
        .copied()
        .ok_or_else(|| "unknown_document".to_string())
}

/// Stores the session the server issued and returns the new status.
fn adopt_session(app: &AppHandle, body: &Value) -> Result<CloudSyncStatus, String> {
    let token = body
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(|| "server response missing token".to_string())?;
    let user = body.get("user").cloned().unwrap_or(Value::Null);
    let user_str = |name: &str| user.get(name).and_then(Value::as_str).map(str::to_string);

    let mut cfg = load_config(app);
    cfg.token = token.to_string();
    cfg.login = user_str("login");
    cfg.name = user_str("name");
    cfg.avatar_url = user_str("avatarUrl");
    cfg.plan = user_str("plan");
    cfg.provider = user_str("provider");
    cfg.revisions.clear();
    save_config(app, &cfg)?;
    Ok(status_from(&cfg))
}

fn clear_session(cfg: &mut CloudConfig) {
    cfg.token = String::new();
    cfg.login = None;
    cfg.name = None;
    cfg.avatar_url = None;
    cfg.plan = None;
    cfg.provider = None;
    cfg.revisions.clear();
}

/// The signed-in session token, for the relay connection; never handed to the webview.
pub(crate) fn session_token(app: &AppHandle) -> Option<String> {
    Some(load_config(app).token).filter(|token| !token.trim().is_empty())
}

pub(crate) fn sync_server_url() -> String {
    server_url()
}

pub(crate) async fn authorized_post(app: &AppHandle, path: &str) -> Result<Value, String> {
    let token = session_token(app).ok_or("not_signed_in")?;
    let resp = bearer(http()?.post(format!("{}{path}", server_url())), &token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(server_error(resp).await);
    }
    resp.json::<Value>()
        .await
        .map_err(|e| format!("invalid response: {e}"))
}

#[tauri::command]
pub fn cloud_sync_status(app: AppHandle) -> Result<CloudSyncStatus, String> {
    Ok(status_from(&load_config(&app)))
}

#[tauri::command]
pub async fn cloud_sync_device_start() -> Result<CloudDeviceStart, String> {
    let client_id = github_client_id();
    if client_id.is_empty() {
        return Err("not_configured".to_string());
    }
    let resp = http()?
        .post(GITHUB_DEVICE_CODE_URL)
        .header("Accept", "application/json")
        .json(&json!({ "client_id": client_id }))
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("github returned {}", resp.status()));
    }
    let body: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
    let field = |name: &str| -> Result<String, String> {
        body.get(name)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| format!("device response missing {name}"))
    };
    Ok(CloudDeviceStart {
        device_code: field("device_code")?,
        user_code: field("user_code")?,
        verification_uri: field("verification_uri")?,
        interval: body.get("interval").and_then(|v| v.as_u64()).unwrap_or(5),
        expires_in: body
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .unwrap_or(900),
    })
}

#[tauri::command]
pub async fn cloud_sync_device_finish(
    app: AppHandle,
    device_code: String,
    interval: u64,
    expires_in: u64,
) -> Result<CloudSyncStatus, String> {
    let client_id = github_client_id();
    if client_id.is_empty() {
        return Err("not_configured".to_string());
    }
    let client = http()?;
    let mut wait = interval.max(5);
    let deadline = now_ms() + expires_in.min(900) * 1000;

    let access_token = loop {
        if now_ms() > deadline {
            return Err("code_expired".to_string());
        }
        tokio::time::sleep(Duration::from_secs(wait)).await;

        let resp = client
            .post(GITHUB_ACCESS_TOKEN_URL)
            .header("Accept", "application/json")
            .json(&json!({
                "client_id": client_id,
                "device_code": device_code,
                "grant_type": DEVICE_GRANT_TYPE,
            }))
            .send()
            .await
            .map_err(|e| format!("request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("github returned {}", resp.status()));
        }
        let body: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
        if let Some(token) = body.get("access_token").and_then(|v| v.as_str()) {
            break token.to_string();
        }
        match body.get("error").and_then(|v| v.as_str()) {
            Some("authorization_pending") => continue,
            Some("slow_down") => {
                wait += 5;
                continue;
            }
            Some("access_denied") => return Err("access_denied".to_string()),
            Some("expired_token") => return Err("code_expired".to_string()),
            Some(other) => return Err(format!("github oauth error: {other}")),
            None => return Err("malformed oauth response".to_string()),
        }
    };

    let resp = client
        .post(format!("{}/auth/github", server_url()))
        .json(&json!({ "access_token": access_token }))
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(server_error(resp).await);
    }
    let body: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
    adopt_session(&app, &body)
}

/// Email and password sign-in. `register` creates the account first.
#[tauri::command]
pub async fn cloud_sync_password(
    app: AppHandle,
    email: String,
    password: String,
    name: Option<String>,
    register: bool,
) -> Result<CloudSyncStatus, String> {
    let path = if register {
        "/auth/register"
    } else {
        "/auth/login"
    };
    let mut body = json!({ "email": email.trim(), "password": password });
    if let Some(name) = name.filter(|n| !n.trim().is_empty()) {
        body["name"] = Value::String(name.trim().to_string());
    }
    let resp = http()?
        .post(format!("{}{path}", server_url()))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        // A wrong password is a 401 too; it is not an expired session.
        let status = resp.status().as_u16();
        let code = server_error(resp).await;
        return Err(if status == 401 {
            "invalid_credentials".to_string()
        } else {
            code
        });
    }
    let body: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
    adopt_session(&app, &body)
}

#[tauri::command]
pub async fn cloud_sync_logout(app: AppHandle) -> Result<CloudSyncStatus, String> {
    let mut cfg = load_config(&app);
    if !cfg.token.trim().is_empty() {
        // Best effort: the local session ends even when the server cannot be reached.
        if let Ok(client) = http() {
            let _ = bearer(
                client.post(format!("{}/auth/logout", server_url())),
                &cfg.token,
            )
            .send()
            .await;
        }
    }
    clear_session(&mut cfg);
    save_config(&app, &cfg)?;
    Ok(status_from(&cfg))
}

/// Deletes the account and everything it synced from the server.
#[tauri::command]
pub async fn cloud_sync_delete_account(app: AppHandle) -> Result<CloudSyncStatus, String> {
    let mut cfg = load_config(&app);
    if cfg.token.trim().is_empty() {
        return Err("not_connected".to_string());
    }
    let resp = bearer(http()?.delete(format!("{}/me", server_url())), &cfg.token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(server_error(resp).await);
    }
    clear_session(&mut cfg);
    save_config(&app, &cfg)?;
    Ok(status_from(&cfg))
}

/// Writes one document. Fails with `revision_conflict` when another device saved it since this
/// device last read it; the caller pulls, merges and writes again.
#[tauri::command]
pub async fn cloud_sync_push_doc(
    app: AppHandle,
    doc: String,
    payload: Value,
) -> Result<CloudSyncStatus, String> {
    let doc = checked_document(&doc)?;
    let mut cfg = load_config(&app);
    if cfg.token.trim().is_empty() {
        return Err("not_connected".to_string());
    }
    let mut body = json!({ "payload": payload });
    if let Some(revision) = cfg.revisions.get(doc) {
        body["baseRevision"] = json!(revision);
    }
    let resp = bearer(
        http()?.put(format!("{}/sync/{doc}", server_url())),
        &cfg.token,
    )
    .json(&body)
    .send()
    .await
    .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(server_error(resp).await);
    }
    let reply: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
    if let Some(revision) = reply.get("revision").and_then(Value::as_u64) {
        cfg.revisions.insert(doc.to_string(), revision);
    }
    cfg.last_push_ms = Some(now_ms());
    save_config(&app, &cfg)?;
    Ok(status_from(&cfg))
}

#[tauri::command]
pub async fn cloud_sync_pull_doc(app: AppHandle, doc: String) -> Result<CloudDocument, String> {
    let doc = checked_document(&doc)?;
    let mut cfg = load_config(&app);
    if cfg.token.trim().is_empty() {
        return Err("not_connected".to_string());
    }
    let resp = bearer(
        http()?.get(format!("{}/sync/{doc}", server_url())),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|e| format!("request failed: {e}"))?;
    if resp.status().as_u16() == 404 {
        return Err("no_remote".to_string());
    }
    if !resp.status().is_success() {
        return Err(server_error(resp).await);
    }
    let body: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
    let payload = body
        .get("payload")
        .cloned()
        .ok_or_else(|| "server response missing payload".to_string())?;
    let revision = body.get("revision").and_then(Value::as_u64).unwrap_or(0);
    let updated_at = body.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
    cfg.revisions.insert(doc.to_string(), revision);
    cfg.last_pull_ms = Some(now_ms());
    save_config(&app, &cfg)?;
    Ok(CloudDocument {
        payload,
        revision,
        updated_at,
    })
}

/// Server revision of each document, to tell whether another device saved since this one read.
#[tauri::command]
pub async fn cloud_sync_remote_revisions(
    app: AppHandle,
) -> Result<HashMap<String, (u64, u64)>, String> {
    let cfg = load_config(&app);
    if cfg.token.trim().is_empty() {
        return Err("not_connected".to_string());
    }
    let resp = bearer(http()?.get(format!("{}/sync", server_url())), &cfg.token)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(server_error(resp).await);
    }
    let body: Value = resp.json().await.map_err(|e| format!("json parse: {e}"))?;
    let mut out = HashMap::new();
    for entry in body
        .get("documents")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let (Some(doc), Some(revision)) = (
            entry.get("doc").and_then(Value::as_str),
            entry.get("revision").and_then(Value::as_u64),
        ) else {
            continue;
        };
        let known = cfg.revisions.get(doc).copied().unwrap_or(0);
        out.insert(doc.to_string(), (revision, known));
    }
    Ok(out)
}

/// Kept for the preferences card: the same as the generic calls on the `preferences` document.
#[tauri::command]
pub async fn cloud_sync_push(app: AppHandle, payload: Value) -> Result<CloudSyncStatus, String> {
    cloud_sync_push_doc(app, "preferences".to_string(), payload).await
}

#[tauri::command]
pub async fn cloud_sync_pull(app: AppHandle) -> Result<Value, String> {
    Ok(cloud_sync_pull_doc(app, "preferences".to_string())
        .await?
        .payload)
}

/// Drops credentials from a remote URL (`https://token@github.com/...`) so it is safe to sync.
fn sanitize_remote(url: &str) -> String {
    let url = url.trim();
    if let Some((scheme, rest)) = url.split_once("://") {
        let rest = match rest.split_once('@') {
            Some((auth, host)) if !auth.contains('/') => host,
            _ => rest,
        };
        return format!("{scheme}://{rest}");
    }
    url.to_string()
}

fn origin_url(dir: &Path) -> Option<String> {
    if !dir.is_dir() {
        return None;
    }
    let mut command = std::process::Command::new("git");
    command
        .args(["config", "--get", "remote.origin.url"])
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!url.is_empty()).then(|| sanitize_remote(&url))
}

/// The `origin` remote of each folder, so a project can be recognised on another device.
#[tauri::command]
pub async fn cloud_sync_repo_remotes(paths: Vec<String>) -> HashMap<String, Option<String>> {
    tokio::task::spawn_blocking(move || {
        paths
            .into_iter()
            .take(500)
            .map(|path| {
                let url = origin_url(Path::new(&path));
                (path, url)
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_stripped_from_remotes() {
        assert_eq!(
            sanitize_remote("https://ghp_secret@github.com/a/b.git"),
            "https://github.com/a/b.git"
        );
        assert_eq!(
            sanitize_remote("https://user:pass@gitlab.com/a/b"),
            "https://gitlab.com/a/b"
        );
        assert_eq!(
            sanitize_remote("git@github.com:a/b.git"),
            "git@github.com:a/b.git"
        );
        assert_eq!(
            sanitize_remote("https://github.com/a/b"),
            "https://github.com/a/b"
        );
    }

    #[test]
    fn only_known_documents_are_accepted() {
        assert!(checked_document("projects").is_ok());
        assert!(checked_document("../me").is_err());
        assert!(checked_document("secrets").is_err());
    }
}
