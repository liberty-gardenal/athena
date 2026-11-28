//! Drives the Second Brain core through the same MCP entry point the stdio binary uses.
//!
//! The core is compiled directly rather than linked from `athena_lib`, so the test binary stays
//! free of the GUI stack.

#[path = "../src/brain_core.rs"]
mod brain_core;

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use brain_core::{handle_mcp_body, tool_names, Brain, BrainConfig, SERVER_NAME};

struct TempVault(PathBuf);

impl TempVault {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("athena-brain-it-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        TempVault(root)
    }

    fn write(&self, rel: &str, content: &str) {
        let p = self.0.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, content).unwrap();
    }
}

impl Drop for TempVault {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn rpc(brain: &Brain, id: u32, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let raw = handle_mcp_body(brain, &body.to_string()).expect("a response");
    serde_json::from_str(&raw).expect("valid json")
}

/// Calls a tool and decodes the single text content block back into JSON.
fn call(brain: &Brain, id: u32, name: &str, arguments: Value) -> (Value, bool) {
    let response = rpc(
        brain,
        id,
        "tools/call",
        json!({ "name": name, "arguments": arguments }),
    );
    let result = &response["result"];
    let is_error = result["isError"].as_bool().unwrap_or(false);
    let text = result["content"][0]["text"]
        .as_str()
        .expect("text block")
        .to_string();
    let decoded = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (decoded, is_error)
}

#[test]
fn mcp_session_search_patch_stats() {
    let vault = TempVault::new();
    vault.write(
        "hermes-context/decisoes/2026-05-01_vps.md",
        "---\ntipo: decisao\natualizado: 2026-05-01\n---\n# Decisão: VPS dedicada\n\nMover o Hermes para a VPS dedicada.\n\n## Consequências\n\nIsolamento melhor.\n",
    );
    vault.write(
        "hermes-context/Hermes.md",
        "# Hermes\n\nPlataforma. Ver [[2026-05-01_vps]].\n",
    );
    vault.write("Second Brain iCloud/Nota.md", "# Nota\n\nRead only.\n");

    let brain = Brain::open(BrainConfig {
        vault: vault.0.clone(),
        db: Some(vault.0.join(".brain").join("index.sqlite")),
        allow_write: vec!["hermes-context".into()],
        read_only: false,
    })
    .unwrap();
    let report = brain.scan(false).unwrap();
    assert_eq!(report.added, 3);

    // Notifications get no reply.
    assert!(handle_mcp_body(
        &brain,
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#
    )
    .is_none());

    let init = rpc(
        &brain,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-06-18", "capabilities": {} }),
    );
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(init["result"]["serverInfo"]["name"], SERVER_NAME);
    assert!(init["result"]["capabilities"]["tools"].is_object());
    assert!(init["result"]["instructions"]
        .as_str()
        .unwrap()
        .contains("brain_search"));

    let list = rpc(&brain, 2, "tools/list", json!({}));
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names.len(), 10);
    assert_eq!(names, tool_names());
    assert!(list["result"]["tools"][0]["inputSchema"]["properties"]["query"].is_object());

    let (hits, err) = call(&brain, 3, "brain_search", json!({ "query": "decisao vps" }));
    assert!(!err);
    assert_eq!(
        hits["results"][0]["path"],
        "hermes-context/decisoes/2026-05-01_vps.md"
    );
    assert!(hits["total"].as_u64().unwrap() >= 1);

    let (read, err) = call(
        &brain,
        4,
        "brain_read",
        json!({ "path": "hermes-context/decisoes/2026-05-01_vps.md", "heading": "Consequências" }),
    );
    assert!(!err);
    assert!(read["text"].as_str().unwrap().contains("Isolamento melhor"));

    let (patched, err) = call(
        &brain,
        5,
        "brain_patch",
        json!({ "path": "hermes-context/decisoes/2026-05-01_vps.md", "heading": "Consequências", "content": "- Custo maior.", "mode": "append" }),
    );
    assert!(!err, "{patched}");
    assert_eq!(patched["ok"], true);
    assert_eq!(patched["linesChanged"], 1);
    let text =
        fs::read_to_string(vault.0.join("hermes-context/decisoes/2026-05-01_vps.md")).unwrap();
    assert!(
        text.contains("Isolamento melhor.\n\n- Custo maior."),
        "{text}"
    );
    assert!(!text.contains("atualizado: 2026-05-01"));

    let (denied, err) = call(
        &brain,
        6,
        "brain_patch",
        json!({ "path": "Second Brain iCloud/Nota.md", "content": "x" }),
    );
    assert!(err, "{denied}");
    assert!(denied.as_str().unwrap().contains("read-only"));

    let (created, err) = call(
        &brain,
        7,
        "brain_create",
        json!({ "path": "hermes-context/sessoes/2026-05-03_nova.md", "frontmatter": { "tipo": "sessao", "data": "2026-05-03" }, "body": "# Sessão\n\nFeito." }),
    );
    assert!(!err, "{created}");
    assert!(vault
        .0
        .join("hermes-context/sessoes/2026-05-03_nova.md")
        .is_file());

    let (brief, err) = call(
        &brain,
        8,
        "brain_project_brief",
        json!({ "project": "hermes" }),
    );
    assert!(!err, "{brief}");
    assert_eq!(brief["context"], "hermes-context");
    assert_eq!(
        brief["latest_session"]["path"],
        "hermes-context/sessoes/2026-05-03_nova.md"
    );

    let (stats, err) = call(&brain, 9, "brain_stats", json!({}));
    assert!(!err);
    assert_eq!(stats["notes"], 4);
    assert_eq!(stats["callsByTool"]["brain_search"], 1);
    assert_eq!(stats["callsByTool"]["brain_read"], 1);
    assert_eq!(stats["callsByTool"]["brain_patch"], 1);
    assert_eq!(stats["callsByTool"]["brain_create"], 1);
    assert!(stats["tokensWholeFile"].as_u64().unwrap() > 0);

    let pong = rpc(&brain, 10, "ping", json!({}));
    assert!(pong["result"].is_object());
    let unknown = rpc(&brain, 11, "nope", json!({}));
    assert_eq!(unknown["error"]["code"], -32601);
}
