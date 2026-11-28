//! Cousin agents: other coding CLIs (Codex, Kimi, Antigravity) a Claude chat can hand tasks to,
//! through the standalone `athena-cousins` MCP server (`src/bin/athena-cousins.rs`).

use serde::Serialize;

use crate::cli_resolver;

const BINARY_NAME: &str = if cfg!(windows) {
    "athena-cousins.exe"
} else {
    "athena-cousins"
};
const MCP_KEY: &str = "cousins";

/// Cousin id and the CLI that runs it.
const COUSINS: &[(&str, &str)] = &[("codex", "codex"), ("kimi", "kimi"), ("antigravity", "agy")];

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CousinInfo {
    pub id: String,
    pub path: String,
}

fn installed() -> Vec<CousinInfo> {
    COUSINS
        .iter()
        .filter_map(|(id, cli)| {
            cli_resolver::find_windows_cli_launcher(cli).map(|path| CousinInfo {
                id: (*id).to_string(),
                path: path.to_string_lossy().into_owned(),
            })
        })
        .collect()
}

/// The cousin CLIs installed on this computer.
#[tauri::command]
pub async fn cousins_available() -> Vec<CousinInfo> {
    tokio::task::spawn_blocking(installed)
        .await
        .unwrap_or_default()
}

/// A `--mcp-config` file giving a Claude chat the cousins it connected; None when none of them is
/// installed or the server binary is missing. With the chat's id, a Codex or Antigravity task runs
/// inside the chat of that agent linked to it when one is open in Athena.
#[tauri::command]
pub async fn cousins_mcp_config_path(
    cousins: Vec<String>,
    chat_id: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || config_path(&cousins, chat_id.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn config_path(wanted: &[String], chat_id: Option<&str>) -> Result<Option<String>, String> {
    let found: Vec<CousinInfo> = installed()
        .into_iter()
        .filter(|cousin| wanted.iter().any(|id| id == &cousin.id))
        .collect();
    if found.is_empty() {
        return Ok(None);
    }
    let Some(binary) = crate::screen::sibling_binary(BINARY_NAME) else {
        return Ok(None);
    };
    let mut args = vec!["serve".to_string()];
    for cousin in &found {
        args.push("--agent".to_string());
        args.push(format!("{}={}", cousin.id, cousin.path));
    }
    let ids: Vec<&str> = found.iter().map(|c| c.id.as_str()).collect();
    // The cousins are Node/Python CLIs: they need the same PATH a terminal pane gets.
    let mut env = serde_json::json!({ "PATH": cli_resolver::rebuilt_path() });
    let chat_id = chat_id.filter(|id| is_safe_id(id));
    if let (Some(chat), Some((endpoint, token))) = (chat_id, crate::agent_events::local_endpoint())
    {
        env["ATHENA_BRIDGE_URL"] = endpoint.into();
        env["ATHENA_BRIDGE_TOKEN"] = token.into();
        env["ATHENA_CHAT_ID"] = chat.into();
    }
    let config = serde_json::json!({
        "mcpServers": { (MCP_KEY): {
            "type": "stdio",
            "command": binary.to_string_lossy(),
            "args": args,
            "env": env
        } }
    });
    let name = match chat_id {
        Some(chat) => format!("athena-cousins-mcp-{}-{chat}.json", ids.join("-")),
        None => format!("athena-cousins-mcp-{}.json", ids.join("-")),
    };
    let path = std::env::temp_dir().join(name);
    let body = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))?;
    // It carries the token of Athena's local listener: readable by this user only.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}
