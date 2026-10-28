//! Screen capture for agents: the launch configs that hand every Claude, ACP and terminal agent the
//! standalone `athena-screen` MCP server (`src/bin/athena-screen.rs`).

use std::path::{Path, PathBuf};

use serde::Serialize;

const BINARY_NAME: &str = if cfg!(windows) {
    "athena-screen.exe"
} else {
    "athena-screen"
};
const MCP_KEY: &str = "screen";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScreenLaunch {
    pub command: String,
    pub args: Vec<String>,
}

fn binary_path() -> Result<PathBuf, String> {
    sibling_binary(BINARY_NAME).ok_or_else(|| "screen_binary_missing".to_string())
}

/// A helper binary of the app: beside the app binary in a bundle, under `target/` in dev.
pub(crate) fn sibling_binary(name: &str) -> Option<PathBuf> {
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        let sibling = dir.join(name);
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    #[cfg(debug_assertions)]
    {
        for profile in ["debug", "release"] {
            let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join(profile)
                .join(name);
            if dev.is_file() {
                return Some(dev);
            }
        }
    }
    None
}

fn launch() -> Result<ScreenLaunch, String> {
    Ok(ScreenLaunch {
        command: binary_path()?.to_string_lossy().into_owned(),
        args: vec!["serve".to_string()],
    })
}

/// The stdio server spec for ACP agents (Hermes on this Mac, Kimi, Grok).
#[tauri::command]
pub fn screen_launch() -> Result<ScreenLaunch, String> {
    launch()
}

/// A `--mcp-config` file for Claude (terminal and chat).
#[tauri::command]
pub fn screen_mcp_config_path() -> Result<String, String> {
    let spec = launch()?;
    let config = serde_json::json!({
        "mcpServers": { (MCP_KEY): { "type": "stdio", "command": spec.command, "args": spec.args } }
    });
    let path = std::env::temp_dir().join("athena-screen-mcp.json");
    let body = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}
