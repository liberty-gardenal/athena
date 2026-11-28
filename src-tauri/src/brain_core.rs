//! Second Brain core: a local SQLite FTS5 index over an Obsidian markdown vault plus the MCP tool
//! surface (`handle_mcp_body`) that serves it over stdio or HTTP.
//!
//! Tauri-free on purpose: this file is compiled both as a module of `athena_lib` and directly into
//! the `athena-brain` binary / integration tests via `#[path]`, so it must not reference other
//! crate modules.

#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write as IoWrite};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const SERVER_NAME: &str = "athena-brain";
/// v2: note paths are stored in Unicode NFC.
pub const SCHEMA_VERSION: i64 = 2;

/// Rough bytes-per-token ratio for Portuguese/English markdown.
const TOKEN_BYTES: f64 = 3.6;
/// Sections above this many tokens are windowed.
const SECTION_MAX_TOKENS: u32 = 450;
const WINDOW_TOKENS: u32 = 400;
const OVERLAP_TOKENS: u32 = 40;
/// Folder that is indexed but never written, whatever `allow_write` says.
const ICLOUD_DIR: &str = "Second Brain iCloud";
const ROUTING_FILE: &str = "_brain/routing.json";
const WATCH_DEBOUNCE: Duration = Duration::from_millis(500);
const POLL_INTERVAL: Duration = Duration::from_secs(60);

const TOOL_NAMES: &[&str] = &[
    "brain_explore",
    "brain_search",
    "brain_read",
    "brain_note_info",
    "brain_links",
    "brain_project_brief",
    "brain_recent",
    "brain_patch",
    "brain_create",
    "brain_stats",
];

pub fn tool_names() -> &'static [&'static str] {
    TOOL_NAMES
}

// ------------------------------------------------------------------ public types

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrainConfig {
    pub vault: PathBuf,
    pub db: Option<PathBuf>,
    /// Vault-relative top-level folders that may be written. Empty means read-only.
    #[serde(default)]
    pub allow_write: Vec<String>,
    #[serde(default)]
    pub read_only: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub added: u64,
    pub updated: u64,
    pub removed: u64,
    pub evicted: u64,
    pub notes: u64,
    pub chunks: u64,
    pub millis: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub notes: u64,
    pub chunks: u64,
    pub index_bytes: u64,
    pub last_scan_ms: u64,
    pub tokens_served: u64,
    pub tokens_whole_file: u64,
    pub savings_pct: f64,
    pub calls_by_tool: BTreeMap<String, u64>,
    pub vault: String,
    pub db: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub query: String,
    pub limit: Option<usize>,
    pub folder: Option<String>,
    pub tags: Option<Vec<String>>,
    pub tipo: Option<String>,
    /// `YYYY-MM-DD`; matches `notes.note_date` or the file mtime.
    pub since: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    pub heading: String,
    pub lines: [u32; 2],
    pub score: f64,
    pub snippet: String,
    pub tokens: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub results: Vec<SearchHit>,
    pub total: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReadQuery {
    pub path: String,
    pub heading: Option<String>,
    #[serde(alias = "from_line")]
    pub from_line: Option<u32>,
    #[serde(alias = "to_line")]
    pub to_line: Option<u32>,
    pub whole: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OutlineItem {
    pub level: u32,
    pub heading: String,
    pub lines: [u32; 2],
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub path: String,
    pub heading: Option<String>,
    pub lines: [u32; 2],
    pub text: String,
    pub tokens: u32,
    pub note_tokens: u32,
    pub outline: Option<Vec<OutlineItem>>,
}

/// `brain_explore`: one question, answered with the best sections already read, within a budget.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExploreQuery {
    pub query: String,
    pub folder: Option<String>,
    /// Token budget for the section text; 2,500 by default, 500 to 8,000.
    pub budget: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExploreSection {
    pub path: String,
    pub title: String,
    pub heading: String,
    pub lines: [u32; 2],
    pub text: String,
    /// The text stops before the section ends; read the rest with brain_read.
    pub truncated: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExploreMore {
    pub path: String,
    pub heading: String,
    pub lines: [u32; 2],
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExploreResult {
    pub query: String,
    pub sections: Vec<ExploreSection>,
    /// Notes linked to or from the best matches that are not among the sections.
    pub related: Vec<String>,
    /// Matches left out to stay within the budget, to read next if needed.
    pub more: Vec<ExploreMore>,
    pub tokens: u32,
}

const EXPLORE_DEFAULT_BUDGET: u32 = 2_500;
const EXPLORE_MAX_HITS: usize = 12;
const EXPLORE_RELATED_FROM: usize = 3;
const EXPLORE_RELATED_MAX: usize = 12;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfo {
    pub path: String,
    pub title: String,
    pub frontmatter: Value,
    pub outline: Vec<OutlineItem>,
    pub backlinks: Vec<String>,
    pub links_out: Vec<String>,
    pub size: u64,
    pub mtime_ms: u64,
    pub tokens: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LinksQuery {
    pub path: String,
    pub depth: Option<u32>,
    pub limit: Option<usize>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct GraphQuery {
    pub center: Option<String>,
    pub depth: Option<u32>,
    pub folder: Option<String>,
    pub tags: Option<Vec<String>>,
    pub limit: Option<usize>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub id: String,
    pub label: String,
    pub kind: Option<String>,
    pub group: Option<String>,
    pub backlinks: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub label: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct GraphData {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub node_count: usize,
    pub edge_count: usize,
    pub truncated: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecentNote {
    pub path: String,
    pub title: String,
    pub mtime_ms: u64,
    pub tokens: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PatchRequest {
    pub path: String,
    /// Empty string targets the whole note (append at end / prepend after frontmatter).
    #[serde(default)]
    pub heading: String,
    pub content: String,
    /// `append` | `prepend` | `replace_section`; empty is treated as `append`.
    #[serde(default)]
    pub mode: String,
    #[serde(alias = "expected_sha")]
    pub expected_sha: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub ok: bool,
    pub lines_changed: u32,
    pub sha: String,
}

// ------------------------------------------------------------------ helpers

pub fn token_estimate(bytes: usize) -> u32 {
    (bytes as f64 / TOKEN_BYTES).round() as u32
}

/// The vault folder a working directory belongs to, from `_brain/routing.json`: the context whose
/// `paths` contain the directory. Agents may write only there and in `_insights/`.
pub fn context_for_cwd(vault: &Path, cwd: Option<&str>) -> Option<String> {
    let cwd = cwd?.trim_end_matches('/');
    if cwd.is_empty() {
        return None;
    }
    let raw = fs::read_to_string(vault.join("_brain").join("routing.json")).ok()?;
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

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn today_ymd() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn mtime_ns(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0)
}

fn ymd_to_epoch_ns(ymd: &str) -> Option<i64> {
    let date = chrono::NaiveDate::parse_from_str(ymd.trim(), "%Y-%m-%d").ok()?;
    let secs = date.and_hms_opt(0, 0, 0)?.and_utc().timestamp();
    Some(secs.saturating_mul(1_000_000_000))
}

fn is_ymd(s: &str) -> bool {
    chrono::NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").is_ok()
}

/// Composed (NFC) form of a path. macOS hands out decomposed names, while agents type composed
/// ones, so every stored and every requested path goes through this; APFS opens either form.
fn nfc(value: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    value.nfc().collect()
}

/// Normalises a vault-relative path: NFC, forward slashes, no leading `./` or `/`, no `..`.
fn normalize_rel(path: &str) -> Result<String, String> {
    let mut p = nfc(path.trim()).replace('\\', "/");
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.to_string();
    }
    let p = p.trim_start_matches('/').trim_end_matches('/').to_string();
    if p.is_empty() {
        return Err("empty path".into());
    }
    if p.split('/').any(|seg| seg == ".." || seg.is_empty()) {
        return Err(format!("invalid path: {path}"));
    }
    Ok(p)
}

fn first_segment(rel: &str) -> &str {
    rel.split('/').next().unwrap_or("")
}

fn folder_of(rel: &str) -> String {
    match rel.rfind('/') {
        Some(i) => rel[..i].to_string(),
        None => String::new(),
    }
}

fn stem_of(rel: &str) -> String {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name.strip_suffix(".md")
        .or_else(|| name.strip_suffix(".MD"))
        .unwrap_or(name)
        .to_string()
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn fold(s: &str) -> String {
    s.trim().trim_start_matches('#').trim().to_lowercase()
}

/// Tokens of the compact JSON form of a value, used for usage accounting.
fn value_tokens<T: Serialize>(v: &T) -> u32 {
    serde_json::to_string(v)
        .map(|s| token_estimate(s.len()))
        .unwrap_or(0)
}

// ------------------------------------------------------------------ markdown parsing

/// `# Heading` (ATX, up to three leading spaces, closing hashes stripped).
fn parse_heading(line: &str) -> Option<(u32, String)> {
    let t = line.trim_start_matches(' ');
    if line.len() - t.len() > 3 {
        return None;
    }
    let hashes = t.bytes().take_while(|b| *b == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &t[hashes..];
    if !(rest.starts_with(' ') || rest.starts_with('\t')) {
        return None;
    }
    let mut text = rest.trim();
    let closing = text.trim_end_matches('#');
    if closing.len() != text.len() && (closing.is_empty() || closing.ends_with(' ')) {
        text = closing.trim_end();
    }
    if text.is_empty() {
        return None;
    }
    Some((hashes as u32, text.to_string()))
}

fn fence_open(trimmed: &str) -> Option<(char, usize)> {
    for ch in ['`', '~'] {
        let n = trimmed.chars().take_while(|c| *c == ch).count();
        if n >= 3 {
            return Some((ch, n));
        }
    }
    None
}

fn fence_close(trimmed: &str, ch: char, n: usize) -> bool {
    let count = trimmed.chars().take_while(|c| *c == ch).count();
    count >= n && trimmed[count..].trim().is_empty()
}

fn wikilink_re() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"\[\[([^\]|#]+)(#[^\]|]*)?(\|[^\]]*)?\]\]").unwrap())
}

fn tag_re() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?:^|[\s(\[])#([\p{L}_][\p{L}\p{N}_/\-]*)").unwrap())
}

/// Lowercased basename (without `.md`) of every wikilink target in `line`.
fn wikilink_targets(line: &str) -> Vec<String> {
    wikilink_re()
        .captures_iter(line)
        .filter_map(|c| c.get(1))
        .map(|m| link_basename(m.as_str()))
        .filter(|s| !s.is_empty())
        .collect()
}

fn link_basename(target: &str) -> String {
    let t = target.trim().trim_end_matches('/');
    let name = t.rsplit('/').next().unwrap_or(t).trim();
    let name = name.strip_suffix(".md").unwrap_or(name);
    name.to_lowercase()
}

fn inline_tags(line: &str) -> Vec<String> {
    tag_re()
        .captures_iter(line)
        .filter_map(|c| c.get(1))
        .map(|m| m.as_str().trim_end_matches('/').to_lowercase())
        .filter(|t| t.chars().any(|c| c.is_alphabetic()))
        .collect()
}

// --- YAML frontmatter (minimal: scalars, inline lists, block lists, one-level maps)

fn yaml_scalar(raw: &str) -> Value {
    let s = raw.trim();
    if s.is_empty() || s == "~" || s == "null" {
        return Value::Null;
    }
    if (s.starts_with('"') && s.ends_with('"') && s.len() >= 2)
        || (s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2)
    {
        return Value::String(s[1..s.len() - 1].to_string());
    }
    if s.starts_with('[') && s.ends_with(']') {
        let inner = &s[1..s.len() - 1];
        let items: Vec<Value> = split_inline_list(inner)
            .into_iter()
            .map(|i| yaml_scalar(&i))
            .filter(|v| !v.is_null())
            .collect();
        return Value::Array(items);
    }
    match s {
        "true" | "True" | "yes" => return Value::Bool(true),
        "false" | "False" | "no" => return Value::Bool(false),
        _ => {}
    }
    if let Ok(i) = s.parse::<i64>() {
        return Value::Number(i.into());
    }
    if let Ok(f) = s.parse::<f64>() {
        if let Some(n) = serde_json::Number::from_f64(f) {
            return Value::Number(n);
        }
    }
    Value::String(s.to_string())
}

fn split_inline_list(inner: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in inner.chars() {
        match quote {
            Some(q) if ch == q => {
                quote = None;
                cur.push(ch);
            }
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
                cur.push(ch);
            }
            None if ch == ',' => {
                out.push(std::mem::take(&mut cur));
            }
            None => cur.push(ch),
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

fn split_key(line: &str) -> Option<(&str, &str)> {
    // `key: value` or `key:` — the colon must be followed by a space or end of line.
    let idx = line.find(':')?;
    let key = line[..idx].trim();
    let rest = &line[idx + 1..];
    if key.is_empty() || key.starts_with('-') {
        return None;
    }
    if !(rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t')) {
        return None;
    }
    Some((key, rest.trim()))
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

/// Parses the lines between the `---` fences into a JSON object.
pub fn parse_frontmatter(lines: &[String]) -> Value {
    let mut map = Map::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        if line.trim().is_empty() || line.trim_start().starts_with('#') || indent_of(line) > 0 {
            i += 1;
            continue;
        }
        let Some((key, value)) = split_key(line) else {
            i += 1;
            continue;
        };
        if !value.is_empty() {
            map.insert(key.to_string(), yaml_scalar(value));
            i += 1;
            continue;
        }
        // Empty value: block list, nested map, or null.
        let mut j = i + 1;
        let mut list = Vec::new();
        let mut nested = Map::new();
        while j < lines.len() {
            let l = &lines[j];
            if l.trim().is_empty() {
                j += 1;
                continue;
            }
            let t = l.trim_start();
            if let Some(item) = t.strip_prefix("- ") {
                if indent_of(l) == 0 && !nested.is_empty() {
                    break;
                }
                list.push(yaml_scalar(item));
                j += 1;
                continue;
            }
            if t == "-" {
                j += 1;
                continue;
            }
            if indent_of(l) > 0 {
                if let Some((k, v)) = split_key(t) {
                    nested.insert(k.to_string(), yaml_scalar(v));
                }
                j += 1;
                continue;
            }
            break;
        }
        let v = if !list.is_empty() {
            Value::Array(list)
        } else if !nested.is_empty() {
            Value::Object(nested)
        } else {
            Value::Null
        };
        map.insert(key.to_string(), v);
        i = j;
    }
    Value::Object(map)
}

fn yaml_quote(s: &str) -> String {
    let needs = s.is_empty()
        || s.contains(": ")
        || s.contains(" #")
        || s.starts_with([
            '[', ']', '{', '}', '&', '*', '!', '|', '>', '\'', '"', '%', '@', '`', '-', '?', ':',
            ',', '#',
        ])
        || s.ends_with(':')
        || s.contains('\n');
    if needs {
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

fn yaml_value_inline(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => yaml_quote(s),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(yaml_value_inline).collect();
            format!("[{}]", parts.join(", "))
        }
        Value::Object(_) => yaml_quote(&v.to_string()),
    }
}

/// Serialises a JSON object as a `---` fenced frontmatter block.
pub fn frontmatter_to_yaml(fm: &Value) -> String {
    let Some(obj) = fm.as_object() else {
        return String::new();
    };
    if obj.is_empty() {
        return String::new();
    }
    let mut out = String::from("---\n");
    for (k, v) in obj {
        match v {
            Value::Object(inner) => {
                out.push_str(&format!("{k}:\n"));
                for (ik, iv) in inner {
                    out.push_str(&format!("  {ik}: {}\n", yaml_value_inline(iv)));
                }
            }
            Value::Array(items) if items.iter().any(|i| i.is_object()) => {
                out.push_str(&format!("{k}:\n"));
                for item in items {
                    out.push_str(&format!("  - {}\n", yaml_value_inline(item)));
                }
            }
            other => {
                let inline = yaml_value_inline(other);
                if inline.is_empty() {
                    out.push_str(&format!("{k}:\n"));
                } else {
                    out.push_str(&format!("{k}: {inline}\n"));
                }
            }
        }
    }
    out.push_str("---\n");
    out
}

fn tags_from_frontmatter(fm: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for key in ["tags", "tag"] {
        match fm.get(key) {
            Some(Value::Array(items)) => {
                for i in items {
                    if let Some(s) = i.as_str() {
                        out.extend(
                            s.split(',')
                                .map(|t| t.trim().trim_start_matches('#').to_lowercase()),
                        );
                    }
                }
            }
            Some(Value::String(s)) => {
                out.extend(
                    s.split([',', ' '])
                        .map(|t| t.trim().trim_start_matches('#').to_lowercase()),
                );
            }
            _ => {}
        }
    }
    out.retain(|t| !t.is_empty());
    out
}

/// `YYYY-MM-DD` prefix of a string, if it has one.
fn ymd_prefix(s: &str) -> Option<String> {
    let head: String = s.trim().chars().take(10).collect();
    is_ymd(&head).then_some(head)
}

fn note_date_from(fm: &Value, rel: &str) -> Option<String> {
    for key in ["data", "date", "atualizado", "criado", "created", "updated"] {
        if let Some(d) = fm.get(key).and_then(Value::as_str).and_then(ymd_prefix) {
            return Some(d);
        }
    }
    ymd_prefix(&stem_of(rel))
}

// ------------------------------------------------------------------ chunker

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub ord: u32,
    pub heading_path: String,
    pub heading_level: u32,
    pub start_line: u32,
    pub end_line: u32,
    pub text: String,
    pub token_est: u32,
}

#[derive(Clone, Debug)]
struct Para {
    start: u32,
    end: u32,
    text: String,
    tokens: u32,
}

/// Streaming chunker: feed lines one at a time, memory is bounded by the current section.
pub struct Chunker {
    chunks: Vec<Chunk>,
    stack: Vec<(u32, String)>,
    level: u32,
    path: String,
    paras: Vec<Para>,
    cur: Option<Para>,
    fence: Option<(char, usize)>,
    windowing: bool,
    section_tokens: u32,
    /// Leading paragraphs in `paras` already emitted as overlap of the previous window.
    overlap_count: usize,
}

impl Chunker {
    pub fn new(title: &str) -> Self {
        Chunker {
            chunks: Vec::new(),
            stack: Vec::new(),
            level: 0,
            path: title.to_string(),
            paras: Vec::new(),
            cur: None,
            fence: None,
            windowing: false,
            section_tokens: 0,
            overlap_count: 0,
        }
    }

    pub fn in_fence(&self) -> bool {
        self.fence.is_some()
    }

    pub fn feed(&mut self, line_no: u32, line: &str) {
        let trimmed = line.trim_start();
        if let Some((ch, n)) = self.fence {
            if fence_close(trimmed, ch, n) {
                self.fence = None;
            }
            self.push_line(line_no, line);
            return;
        }
        if let Some(f) = fence_open(trimmed) {
            self.fence = Some(f);
            self.push_line(line_no, line);
            return;
        }
        if let Some((lvl, text)) = parse_heading(line) {
            self.end_section();
            while matches!(self.stack.last(), Some((l, _)) if *l >= lvl) {
                self.stack.pop();
            }
            self.stack.push((lvl, text));
            self.level = lvl;
            self.path = self
                .stack
                .iter()
                .map(|(_, t)| t.as_str())
                .collect::<Vec<_>>()
                .join(" > ");
            self.push_line(line_no, line);
            return;
        }
        if line.trim().is_empty() {
            self.end_para();
            return;
        }
        self.push_line(line_no, line);
    }

    pub fn finish(mut self) -> Vec<Chunk> {
        self.end_section();
        self.chunks
    }

    fn push_line(&mut self, n: u32, line: &str) {
        match &mut self.cur {
            Some(p) => {
                p.text.push('\n');
                p.text.push_str(line);
                p.end = n;
            }
            None => {
                self.cur = Some(Para {
                    start: n,
                    end: n,
                    text: line.to_string(),
                    tokens: 0,
                })
            }
        }
    }

    fn end_para(&mut self) {
        let Some(mut p) = self.cur.take() else { return };
        p.tokens = token_estimate(p.text.len());
        self.section_tokens += p.tokens;
        self.paras.push(p);
        if self.section_tokens > SECTION_MAX_TOKENS {
            self.windowing = true;
        }
        if self.windowing {
            self.flush_windows(false);
        }
    }

    fn end_section(&mut self) {
        self.end_para();
        if self.windowing {
            self.flush_windows(true);
        } else if !self.paras.is_empty() {
            let n = self.paras.len();
            self.emit(0, n);
        }
        self.paras.clear();
        self.section_tokens = 0;
        self.windowing = false;
        self.overlap_count = 0;
    }

    fn flush_windows(&mut self, final_flush: bool) {
        loop {
            if self.paras.len() <= self.overlap_count {
                if final_flush {
                    self.paras.clear();
                }
                break;
            }
            let total: u32 = self.paras.iter().map(|p| p.tokens).sum();
            if !final_flush && total < WINDOW_TOKENS + OVERLAP_TOKENS {
                break;
            }
            let mut j = 0;
            let mut toks = 0;
            while j < self.paras.len() && (j == 0 || toks + self.paras[j].tokens <= WINDOW_TOKENS) {
                toks += self.paras[j].tokens;
                j += 1;
            }
            self.emit(0, j);
            if j >= self.paras.len() {
                self.paras.clear();
                self.overlap_count = 0;
                break;
            }
            let mut k = j;
            let mut ov = 0;
            while k > 1 && ov + self.paras[k - 1].tokens <= OVERLAP_TOKENS {
                ov += self.paras[k - 1].tokens;
                k -= 1;
            }
            self.paras.drain(..k);
            self.overlap_count = self.paras.len();
        }
    }

    fn emit(&mut self, from: usize, to: usize) {
        let slice = &self.paras[from..to];
        if slice.is_empty() {
            return;
        }
        let text = slice
            .iter()
            .map(|p| p.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        self.chunks.push(Chunk {
            ord: self.chunks.len() as u32,
            heading_path: self.path.clone(),
            heading_level: self.level,
            start_line: slice[0].start,
            end_line: slice[slice.len() - 1].end,
            token_est: token_estimate(text.len()),
            text,
        });
    }
}

/// Outline of a note from its lines; `paths` holds the breadcrumb of each item.
fn outline_of(lines: &[String]) -> (Vec<OutlineItem>, Vec<String>) {
    let mut items: Vec<OutlineItem> = Vec::new();
    let mut paths = Vec::new();
    let mut stack: Vec<(u32, String)> = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut i = 0;
    if lines.first().map(|l| l.trim() == "---").unwrap_or(false) {
        i = frontmatter_end(lines).map(|e| e + 1).unwrap_or(0);
    }
    for (idx, line) in lines.iter().enumerate().skip(i) {
        let trimmed = line.trim_start();
        if let Some((ch, n)) = fence {
            if fence_close(trimmed, ch, n) {
                fence = None;
            }
            continue;
        }
        if let Some(f) = fence_open(trimmed) {
            fence = Some(f);
            continue;
        }
        if let Some((lvl, text)) = parse_heading(line) {
            let line_no = idx as u32 + 1;
            for item in items.iter_mut() {
                if item.lines[1] == 0 && item.level >= lvl {
                    item.lines[1] = line_no - 1;
                }
            }
            while matches!(stack.last(), Some((l, _)) if *l >= lvl) {
                stack.pop();
            }
            stack.push((lvl, text.clone()));
            paths.push(
                stack
                    .iter()
                    .map(|(_, t)| t.as_str())
                    .collect::<Vec<_>>()
                    .join(" > "),
            );
            items.push(OutlineItem {
                level: lvl,
                heading: text,
                lines: [line_no, 0],
            });
        }
    }
    let last = lines.len() as u32;
    for item in &mut items {
        if item.lines[1] == 0 {
            item.lines[1] = last.max(item.lines[0]);
        }
    }
    (items, paths)
}

/// Index of the closing `---` line of a frontmatter block that starts at line 0.
fn frontmatter_end(lines: &[String]) -> Option<usize> {
    if lines.first().map(|l| l.trim() != "---").unwrap_or(true) {
        return None;
    }
    lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, l)| {
            let t = l.trim();
            t == "---" || t == "..."
        })
        .map(|(i, _)| i)
}

fn find_outline_item(items: &[OutlineItem], paths: &[String], heading: &str) -> Option<usize> {
    let want = fold(heading);
    if want.is_empty() {
        return None;
    }
    if let Some(i) = items.iter().position(|it| fold(&it.heading) == want) {
        return Some(i);
    }
    if let Some(i) = paths.iter().position(|p| fold(p) == want) {
        return Some(i);
    }
    if let Some(i) = paths.iter().position(|p| fold(p).ends_with(&want)) {
        return Some(i);
    }
    items
        .iter()
        .position(|it| fold(&it.heading).contains(&want))
}

// ------------------------------------------------------------------ file reading

struct NoteScan {
    frontmatter: Value,
    frontmatter_raw: String,
    chunks: Vec<Chunk>,
    links: Vec<String>,
    tags: Vec<String>,
    sha256: String,
    size: u64,
    line_count: u32,
}

/// Streams a note once: hashes bytes, parses frontmatter, chunks sections, collects links and tags.
fn scan_file(abs: &Path, title: &str) -> std::io::Result<NoteScan> {
    let file = File::open(abs)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut chunker = Chunker::new(title);
    let mut buf = Vec::with_capacity(4096);
    let mut line_no: u32 = 0;
    let mut size: u64 = 0;
    let mut fm_lines: Vec<String> = Vec::new();
    let mut fm_state = 0u8; // 0 = undecided, 1 = inside, 2 = done
    let mut links: Vec<String> = Vec::new();
    let mut tags: BTreeSet<String> = BTreeSet::new();
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        hasher.update(&buf);
        line_no += 1;
        let mut line = String::from_utf8_lossy(&buf).into_owned();
        if line.ends_with('\n') {
            line.pop();
        }
        if line.ends_with('\r') {
            line.pop();
        }
        if line_no == 1 {
            // Strip a UTF-8 BOM so `---` on the first line is still recognised.
            if let Some(rest) = line.strip_prefix('\u{feff}') {
                line = rest.to_string();
            }
            if line.trim() == "---" {
                fm_state = 1;
                continue;
            }
            fm_state = 2;
        }
        if fm_state == 1 {
            let t = line.trim();
            if t == "---" || t == "..." {
                fm_state = 2;
            } else {
                fm_lines.push(line);
            }
            continue;
        }
        chunker.feed(line_no, &line);
        if !chunker.in_fence() && line.contains("[[") {
            links.extend(wikilink_targets(&line));
        }
        if !chunker.in_fence() && line.contains('#') && parse_heading(&line).is_none() {
            tags.extend(inline_tags(&line));
        }
    }
    let frontmatter_raw = fm_lines.join("\n");
    let frontmatter = parse_frontmatter(&fm_lines);
    tags.extend(tags_from_frontmatter(&frontmatter));
    let mut seen = HashSet::new();
    links.retain(|l| seen.insert(l.clone()));
    Ok(NoteScan {
        frontmatter,
        frontmatter_raw,
        chunks: chunker.finish(),
        links,
        tags: tags.into_iter().collect(),
        sha256: hex::encode(hasher.finalize()),
        size,
        line_count: line_no,
    })
}

struct FileLines {
    lines: Vec<String>,
    sha256: String,
    trailing_newline: bool,
}

/// Reads a file line by line (never `read_to_string`), hashing the raw bytes on the way.
fn read_lines(abs: &Path) -> std::io::Result<FileLines> {
    let file = File::open(abs)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut lines = Vec::new();
    let mut buf = Vec::with_capacity(4096);
    let mut trailing_newline = true;
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf);
        let mut line = String::from_utf8_lossy(&buf).into_owned();
        trailing_newline = line.ends_with('\n');
        if trailing_newline {
            line.pop();
        }
        if line.ends_with('\r') {
            line.pop();
        }
        lines.push(line);
    }
    Ok(FileLines {
        lines,
        sha256: hex::encode(hasher.finalize()),
        trailing_newline,
    })
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = target.parent().ok_or("target has no parent")?;
    fs::create_dir_all(dir).map_err(|e| format!("create dir: {e}"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".brain-{}-{nanos}.tmp", std::process::id()));
    {
        let mut f = File::create(&tmp).map_err(|e| format!("create tmp: {e}"))?;
        f.write_all(bytes).map_err(|e| format!("write tmp: {e}"))?;
        f.sync_all().ok();
    }
    fs::rename(&tmp, target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename: {e}")
    })
}

// ------------------------------------------------------------------ vault walk

fn ignored_dir(name: &str, rel: &str) -> bool {
    name.starts_with('.') || rel == "_brain/backups"
}

fn walk_vault(root: &Path) -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    let mut stack: VecDeque<(PathBuf, String)> = VecDeque::new();
    stack.push_back((root.to_path_buf(), String::new()));
    while let Some((dir, rel)) = stack.pop_front() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = nfc(&entry.file_name().to_string_lossy());
            let Ok(ft) = entry.file_type() else { continue };
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if ft.is_dir() {
                if !ignored_dir(&name, &child_rel) {
                    stack.push_back((entry.path(), child_rel));
                }
            } else if ft.is_file()
                && !name.starts_with('.')
                && name.to_ascii_lowercase().ends_with(".md")
            {
                out.push((entry.path(), child_rel));
            }
        }
    }
    out
}

// ------------------------------------------------------------------ Brain

pub struct Brain {
    conn: Mutex<Connection>,
    config: BrainConfig,
    vault: PathBuf,
    db_path: PathBuf,
}

struct ExistingNote {
    id: i64,
    mtime_ns: i64,
    size: i64,
    sha256: String,
    evicted: bool,
}

enum IndexOutcome {
    Added,
    Updated,
    Unchanged,
}

/// Read failures evict the note; database failures abort the scan.
enum IndexError {
    Read(String),
    Db(String),
}

impl From<IndexError> for String {
    fn from(e: IndexError) -> String {
        match e {
            IndexError::Read(s) | IndexError::Db(s) => s,
        }
    }
}

impl Brain {
    pub fn open(config: BrainConfig) -> Result<Brain, String> {
        let vault = fs::canonicalize(&config.vault)
            .map_err(|e| format!("vault {}: {e}", config.vault.display()))?;
        if !vault.is_dir() {
            return Err(format!("vault is not a directory: {}", vault.display()));
        }
        let db_path = config
            .db
            .clone()
            .unwrap_or_else(|| Brain::default_db_path(&vault));
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
        }
        let conn =
            Connection::open(&db_path).map_err(|e| format!("open {}: {e}", db_path.display()))?;
        conn.busy_timeout(Duration::from_millis(5000))
            .map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;",
        )
        .map_err(|e| e.to_string())?;
        ensure_schema(&conn, &vault)?;
        Ok(Brain {
            conn: Mutex::new(conn),
            config,
            vault,
            db_path,
        })
    }

    pub fn default_db_path(vault: &Path) -> PathBuf {
        let canonical = fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
        let digest = sha256_hex(canonical.to_string_lossy().as_bytes());
        let base = dirs_next::data_local_dir().unwrap_or_else(std::env::temp_dir);
        base.join("com.libertygardenal.athena")
            .join("brain")
            .join(&digest[..12])
            .join("index.sqlite")
    }

    pub fn vault(&self) -> &Path {
        &self.vault
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn config(&self) -> &BrainConfig {
        &self.config
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "brain database lock poisoned".to_string())
    }

    // ---------------------------------------------------------------- scan

    pub fn scan(&self, full: bool) -> Result<ScanReport, String> {
        let started = Instant::now();
        let mut report = ScanReport::default();

        let mut existing: HashMap<String, ExistingNote> = HashMap::new();
        {
            let conn = self.lock()?;
            if full {
                conn.execute_batch("DELETE FROM links; DELETE FROM chunks; DELETE FROM notes;")
                    .map_err(|e| e.to_string())?;
            } else {
                let mut stmt = conn
                    .prepare("SELECT id, path, mtime_ns, size, sha256, evicted FROM notes")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, i64>(5)?,
                        ))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    existing.insert(
                        row.1,
                        ExistingNote {
                            id: row.0,
                            mtime_ns: row.2,
                            size: row.3,
                            sha256: row.4,
                            evicted: row.5 != 0,
                        },
                    );
                }
            }
        }

        let files = walk_vault(&self.vault);
        let mut seen: HashSet<String> = HashSet::with_capacity(files.len());
        let mut changed = full;

        for (abs, rel) in files {
            seen.insert(rel.clone());
            let Ok(meta) = fs::metadata(&abs) else {
                report.evicted += self.evict(&rel, existing.get(&rel))?;
                changed = true;
                continue;
            };
            let mtime = mtime_ns(&meta);
            let size = meta.len() as i64;
            let prior = existing.get(&rel);
            if size == 0 {
                report.evicted += self.evict(&rel, prior)?;
                changed = true;
                continue;
            }
            if let Some(p) = prior {
                if !p.evicted && p.mtime_ns == mtime && p.size == size {
                    continue;
                }
            }
            match self.index_note(&abs, &rel, mtime, size, prior) {
                Ok(IndexOutcome::Added) => {
                    report.added += 1;
                    changed = true;
                }
                Ok(IndexOutcome::Updated) => {
                    report.updated += 1;
                    changed = true;
                }
                Ok(IndexOutcome::Unchanged) => {}
                Err(IndexError::Read(_)) => {
                    report.evicted += self.evict(&rel, prior)?;
                    changed = true;
                }
                Err(IndexError::Db(e)) => return Err(e),
            }
        }

        {
            let conn = self.lock()?;
            for (path, note) in existing.iter() {
                if !seen.contains(path) {
                    conn.execute("DELETE FROM chunks WHERE note_id = ?1", params![note.id])
                        .map_err(|e| e.to_string())?;
                    conn.execute("DELETE FROM notes WHERE id = ?1", params![note.id])
                        .map_err(|e| e.to_string())?;
                    report.removed += 1;
                    changed = true;
                }
            }
            if changed {
                resolve_links(&conn)?;
            }
            conn.execute(
                "INSERT INTO meta(key, value) VALUES('last_scan_ms', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![now_ms().to_string()],
            )
            .map_err(|e| e.to_string())?;
            report.notes = conn
                .query_row("SELECT count(*) FROM notes", [], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())? as u64;
            report.chunks = conn
                .query_row("SELECT count(*) FROM chunks", [], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())? as u64;
        }
        report.millis = started.elapsed().as_millis() as u64;
        Ok(report)
    }

    /// Marks a note unreadable/evicted. Existing chunks are kept so search still works.
    fn evict(&self, rel: &str, prior: Option<&ExistingNote>) -> Result<u64, String> {
        let conn = self.lock()?;
        match prior {
            Some(p) => {
                if p.evicted {
                    return Ok(0);
                }
                conn.execute("UPDATE notes SET evicted = 1 WHERE id = ?1", params![p.id])
                    .map_err(|e| e.to_string())?;
            }
            None => {
                conn.execute(
                    "INSERT OR IGNORE INTO notes(path, title, folder, context, basename_lower, mtime_ns, size, sha256, evicted)
                     VALUES(?1, ?2, ?3, ?4, ?5, 0, 0, '', 1)",
                    params![rel, stem_of(rel), folder_of(rel), context_of(rel), stem_of(rel).to_lowercase()],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(1)
    }

    /// Streams, hashes and (re)chunks one note inside a single transaction.
    fn index_note(
        &self,
        abs: &Path,
        rel: &str,
        mtime: i64,
        size: i64,
        prior: Option<&ExistingNote>,
    ) -> Result<IndexOutcome, IndexError> {
        let title = stem_of(rel);
        let scan = scan_file(abs, &title).map_err(|e| IndexError::Read(format!("{rel}: {e}")))?;
        self.store_note(rel, mtime, size, prior, &title, &scan)
            .map_err(IndexError::Db)
    }

    fn store_note(
        &self,
        rel: &str,
        mtime: i64,
        size: i64,
        prior: Option<&ExistingNote>,
        title: &str,
        scan: &NoteScan,
    ) -> Result<IndexOutcome, String> {
        let mut conn = self.lock()?;
        if let Some(p) = prior {
            if !p.evicted && p.sha256 == scan.sha256 {
                conn.execute(
                    "UPDATE notes SET mtime_ns = ?1, size = ?2 WHERE id = ?3",
                    params![mtime, size, p.id],
                )
                .map_err(|e| e.to_string())?;
                return Ok(IndexOutcome::Unchanged);
            }
        }
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let tags_json = serde_json::to_string(&scan.tags).unwrap_or_else(|_| "[]".into());
        let tipo = scan
            .frontmatter
            .get("tipo")
            .or_else(|| scan.frontmatter.get("type"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_lowercase());
        let note_date = note_date_from(&scan.frontmatter, rel);
        let token_est = token_estimate(scan.size as usize);
        let fm_json = scan.frontmatter.to_string();
        let folder = folder_of(rel);
        let context = context_of(rel);
        let basename_lower = title.to_lowercase();
        let note_id: i64 = match prior {
            Some(p) => {
                tx.execute(
                    "UPDATE notes SET title=?1, folder=?2, context=?3, basename_lower=?4, frontmatter_json=?5, frontmatter_raw=?6,
                     tags_json=?7, tipo=?8, note_date=?9, mtime_ns=?10, size=?11, sha256=?12, line_count=?13, token_est=?14, evicted=0
                     WHERE id=?15",
                    params![title, folder, context, basename_lower, fm_json, scan.frontmatter_raw, tags_json, tipo, note_date,
                        mtime, size, scan.sha256, scan.line_count, token_est, p.id],
                )
                .map_err(|e| e.to_string())?;
                tx.execute("DELETE FROM chunks WHERE note_id = ?1", params![p.id])
                    .map_err(|e| e.to_string())?;
                tx.execute("DELETE FROM links WHERE from_note = ?1", params![p.id])
                    .map_err(|e| e.to_string())?;
                p.id
            }
            None => {
                tx.execute(
                    "INSERT INTO notes(path, title, folder, context, basename_lower, frontmatter_json, frontmatter_raw, tags_json, tipo,
                     note_date, mtime_ns, size, sha256, line_count, token_est, evicted)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,0)",
                    params![rel, title, folder, context, basename_lower, fm_json, scan.frontmatter_raw, tags_json, tipo, note_date,
                        mtime, size, scan.sha256, scan.line_count, token_est],
                )
                .map_err(|e| e.to_string())?;
                tx.last_insert_rowid()
            }
        };
        {
            let mut ins = tx
                .prepare_cached(
                    "INSERT INTO chunks(note_id, ord, heading_path, heading_level, start_line, end_line, text, token_est, title, path)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                )
                .map_err(|e| e.to_string())?;
            for c in &scan.chunks {
                ins.execute(params![
                    note_id,
                    c.ord,
                    c.heading_path,
                    c.heading_level,
                    c.start_line,
                    c.end_line,
                    c.text,
                    c.token_est,
                    title,
                    rel
                ])
                .map_err(|e| e.to_string())?;
            }
            let mut link = tx
                .prepare_cached(
                    "INSERT OR IGNORE INTO links(from_note, target_lower) VALUES(?1, ?2)",
                )
                .map_err(|e| e.to_string())?;
            for target in &scan.links {
                link.execute(params![note_id, target])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(if prior.is_some() {
            IndexOutcome::Updated
        } else {
            IndexOutcome::Added
        })
    }

    /// Re-indexes one note right after a write, so reads see the new content immediately.
    fn reindex_path(&self, rel: &str) -> Result<(), String> {
        let abs = self.vault.join(rel);
        let meta = fs::metadata(&abs).map_err(|e| format!("{rel}: {e}"))?;
        let prior = {
            let conn = self.lock()?;
            conn.query_row(
                "SELECT id, mtime_ns, size, sha256, evicted FROM notes WHERE path = ?1",
                params![rel],
                |r| {
                    Ok(ExistingNote {
                        id: r.get(0)?,
                        mtime_ns: r.get(1)?,
                        size: r.get(2)?,
                        sha256: r.get(3)?,
                        evicted: r.get::<_, i64>(4)? != 0,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())?
        };
        self.index_note(
            &abs,
            rel,
            mtime_ns(&meta),
            meta.len() as i64,
            prior.as_ref(),
        )?;
        let conn = self.lock()?;
        resolve_links(&conn)
    }

    // ---------------------------------------------------------------- stats

    pub fn stats(&self) -> Result<Stats, String> {
        let conn = self.lock()?;
        let notes = count(&conn, "SELECT count(*) FROM notes")?;
        let chunks = count(&conn, "SELECT count(*) FROM chunks")?;
        let last_scan_ms = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'last_scan_ms'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let (tokens_served, tokens_whole_file) = conn
            .query_row(
                "SELECT COALESCE(SUM(tokens_served),0), COALESCE(SUM(tokens_whole_file),0) FROM usage_log",
                [],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
            )
            .map_err(|e| e.to_string())?;
        let mut calls_by_tool = BTreeMap::new();
        {
            let mut stmt = conn
                .prepare("SELECT tool, count(*) FROM usage_log GROUP BY tool")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64))
                })
                .map_err(|e| e.to_string())?;
            for (tool, n) in rows.flatten() {
                calls_by_tool.insert(tool, n);
            }
        }
        let mut index_bytes = fs::metadata(&self.db_path).map(|m| m.len()).unwrap_or(0);
        let wal = PathBuf::from(format!("{}-wal", self.db_path.display()));
        index_bytes += fs::metadata(wal).map(|m| m.len()).unwrap_or(0);
        let savings_pct = if tokens_whole_file > 0 {
            (1.0 - tokens_served as f64 / tokens_whole_file as f64) * 100.0
        } else {
            0.0
        };
        Ok(Stats {
            notes,
            chunks,
            index_bytes,
            last_scan_ms,
            tokens_served,
            tokens_whole_file,
            savings_pct,
            calls_by_tool,
            vault: self.vault.to_string_lossy().into_owned(),
            db: self.db_path.to_string_lossy().into_owned(),
        })
    }

    fn log_usage(&self, tool: &str, note_path: Option<&str>, served: u32, whole: u64) {
        if let Ok(conn) = self.lock() {
            let _ = conn.execute(
                "INSERT INTO usage_log(ts, tool, note_path, tokens_served, tokens_whole_file) VALUES(?1, ?2, ?3, ?4, ?5)",
                params![now_ms() as i64, tool, note_path, served as i64, whole as i64],
            );
        }
    }

    // ---------------------------------------------------------------- search

    pub fn search(&self, q: &SearchQuery) -> Result<SearchResult, String> {
        let limit = q.limit.unwrap_or(8).clamp(1, 100);
        let Some(match_expr) = build_fts_query(&q.query) else {
            return Ok(SearchResult::default());
        };
        let mut where_sql = String::from("chunks_fts MATCH ?1");
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(match_expr)];
        if let Some(folder) = q.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
            let folder = folder.trim_matches('/').to_string();
            args.push(Box::new(format!("{folder}/%")));
            args.push(Box::new(folder.clone()));
            where_sql.push_str(&format!(
                " AND (n.path LIKE ?{} OR n.folder = ?{})",
                args.len() - 1,
                args.len()
            ));
        }
        if let Some(tipo) = q.tipo.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            args.push(Box::new(tipo.to_lowercase()));
            where_sql.push_str(&format!(" AND n.tipo = ?{}", args.len()));
        }
        if let Some(tags) = q.tags.as_ref().filter(|t| !t.is_empty()) {
            for tag in tags {
                args.push(Box::new(tag.trim().trim_start_matches('#').to_lowercase()));
                where_sql.push_str(&format!(
                    " AND EXISTS (SELECT 1 FROM json_each(n.tags_json) WHERE value = ?{})",
                    args.len()
                ));
            }
        }
        if let Some(since) = q.since.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let ns = ymd_to_epoch_ns(since)
                .ok_or_else(|| format!("since must be YYYY-MM-DD, got {since}"))?;
            args.push(Box::new(since.to_string()));
            args.push(Box::new(ns));
            where_sql.push_str(&format!(
                " AND (n.note_date >= ?{} OR n.mtime_ns >= ?{})",
                args.len() - 1,
                args.len()
            ));
        }
        let base = format!(
            "FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN notes n ON n.id = c.note_id WHERE {where_sql}"
        );
        let conn = self.lock()?;
        let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
        let total: i64 = conn
            .query_row(
                &format!("SELECT count(*) {base}"),
                params_ref.as_slice(),
                |r| r.get(0),
            )
            .map_err(|e| format!("search: {e}"))?;
        let sql = format!(
            "SELECT n.path, n.title, c.heading_path, c.start_line, c.end_line, bm25(chunks_fts, 1.0, 3.0, 2.0) AS rank,
                    snippet(chunks_fts, 0, '', '', '…', 24), c.token_est, n.token_est
             {base} ORDER BY rank LIMIT {limit}"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("search: {e}"))?;
        let rows = stmt
            .query_map(params_ref.as_slice(), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, f64>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, i64>(8)?,
                ))
            })
            .map_err(|e| format!("search: {e}"))?;
        let mut results = Vec::new();
        let mut whole: BTreeMap<String, u64> = BTreeMap::new();
        for row in rows.flatten() {
            let snippet =
                truncate_chars(&row.6.split_whitespace().collect::<Vec<_>>().join(" "), 300);
            whole.entry(row.0.clone()).or_insert(row.8.max(0) as u64);
            results.push(SearchHit {
                path: row.0,
                title: row.1,
                heading: row.2,
                lines: [row.3 as u32, row.4 as u32],
                score: -row.5,
                snippet,
                tokens: row.7 as u32,
            });
        }
        drop(stmt);
        drop(conn);
        let result = SearchResult {
            results,
            total: total.max(0) as usize,
        };
        self.log_usage(
            "brain_search",
            None,
            value_tokens(&result),
            whole.values().sum(),
        );
        Ok(result)
    }

    // ---------------------------------------------------------------- read

    /// Resolves a vault-relative path to an existing file inside the vault.
    fn resolve_existing(&self, path: &str) -> Result<(String, PathBuf), String> {
        let mut rel = normalize_rel(path)?;
        let mut abs = self.vault.join(&rel);
        if !abs.is_file() && !rel.to_ascii_lowercase().ends_with(".md") {
            rel.push_str(".md");
            abs = self.vault.join(&rel);
        }
        if !abs.is_file() {
            // Fall back to a basename lookup, like a wikilink.
            let conn = self.lock()?;
            let found: Option<String> = conn
                .query_row(
                    "SELECT path FROM notes WHERE basename_lower = ?1 ORDER BY length(path) LIMIT 1",
                    params![link_basename(path)],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            drop(conn);
            match found {
                Some(p) => {
                    rel = p;
                    abs = self.vault.join(&rel);
                }
                None => return Err(format!("note not found: {path}")),
            }
        }
        let canonical = fs::canonicalize(&abs).map_err(|e| format!("{path}: {e}"))?;
        if !canonical.starts_with(&self.vault) {
            return Err(format!("path escapes the vault: {path}"));
        }
        Ok((rel, canonical))
    }

    fn note_token_est(&self, rel: &str, fallback_bytes: usize) -> u32 {
        self.lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT token_est FROM notes WHERE path = ?1",
                    params![rel],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
            })
            .map(|t| t as u32)
            .unwrap_or_else(|| token_estimate(fallback_bytes))
    }

    pub fn read(&self, q: &ReadQuery) -> Result<ReadResult, String> {
        let (rel, abs) = self.resolve_existing(&q.path)?;
        let file = read_lines(&abs).map_err(|e| format!("{rel}: {e}"))?;
        let lines = &file.lines;
        let total_bytes: usize = lines.iter().map(|l| l.len() + 1).sum();
        let note_tokens = self.note_token_est(&rel, total_bytes);
        let n = lines.len() as u32;
        let (outline, paths) = outline_of(lines);

        let heading = q
            .heading
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty());
        let (start, end, heading_out, outline_out) = if let Some(h) = heading {
            let idx = find_outline_item(&outline, &paths, h)
                .ok_or_else(|| format!("heading not found: {h}"))?;
            let item = &outline[idx];
            (item.lines[0], item.lines[1], Some(paths[idx].clone()), None)
        } else if q.whole.unwrap_or(false) {
            (1, n, None, None)
        } else if q.from_line.is_some() || q.to_line.is_some() {
            let from = q.from_line.unwrap_or(1).max(1);
            let to = q.to_line.unwrap_or(n).min(n);
            (from, to, None, None)
        } else {
            (1, n.min(60), None, Some(outline.clone()))
        };
        let text = if n == 0 || start > end || start > n {
            String::new()
        } else {
            lines[(start - 1) as usize..end.min(n) as usize].join("\n")
        };
        let tokens = token_estimate(text.len());
        let result = ReadResult {
            path: rel.clone(),
            heading: heading_out,
            lines: [start.min(n.max(1)), end.min(n)],
            text,
            tokens,
            note_tokens,
            outline: outline_out,
        };
        let served = tokens + result.outline.as_ref().map(value_tokens).unwrap_or(0);
        self.log_usage("brain_read", Some(&rel), served, note_tokens as u64);
        Ok(result)
    }

    /// Search, read and link in one call: the best sections of the vault for `query`, cut to a
    /// token budget, plus the notes linked to them. Saves the search → read → links round-trips.
    pub fn explore(&self, q: &ExploreQuery) -> Result<ExploreResult, String> {
        let budget = q.budget.unwrap_or(EXPLORE_DEFAULT_BUDGET).clamp(500, 8_000);
        let hits = self
            .search(&SearchQuery {
                query: q.query.clone(),
                limit: Some(EXPLORE_MAX_HITS),
                folder: q.folder.clone(),
                ..SearchQuery::default()
            })?
            .results;
        let mut out = ExploreResult {
            query: q.query.clone(),
            ..ExploreResult::default()
        };
        let mut whole: u64 = 0;
        let mut seen_notes: Vec<String> = Vec::new();
        for hit in hits {
            let remaining = budget.saturating_sub(out.tokens);
            // Too little room left for a useful slice: list it instead.
            if remaining < 120 {
                out.more.push(ExploreMore {
                    path: hit.path,
                    heading: hit.heading,
                    lines: hit.lines,
                });
                continue;
            }
            let Ok((rel, abs)) = self.resolve_existing(&hit.path) else {
                continue;
            };
            let Ok(file) = read_lines(&abs) else {
                continue;
            };
            let n = file.lines.len() as u32;
            let (from, to) = (hit.lines[0].max(1), hit.lines[1].min(n));
            if n == 0 || from > to {
                continue;
            }
            let full = file.lines[(from - 1) as usize..to as usize].join("\n");
            let max_bytes = remaining as usize * 4;
            let truncated = full.len() > max_bytes;
            let text = if truncated {
                let mut cut = max_bytes;
                while !full.is_char_boundary(cut) {
                    cut -= 1;
                }
                full[..cut].to_string()
            } else {
                full
            };
            out.tokens += token_estimate(text.len());
            if !seen_notes.contains(&rel) {
                let bytes: usize = file.lines.iter().map(|l| l.len() + 1).sum();
                whole += self.note_token_est(&rel, bytes) as u64;
                seen_notes.push(rel.clone());
            }
            out.sections.push(ExploreSection {
                path: rel,
                title: hit.title,
                heading: hit.heading,
                lines: [from, to],
                text,
                truncated,
            });
        }
        for path in seen_notes.iter().take(EXPLORE_RELATED_FROM) {
            for linked in self.linked_paths(path)? {
                if out.related.len() >= EXPLORE_RELATED_MAX {
                    break;
                }
                if !seen_notes.contains(&linked) && !out.related.contains(&linked) {
                    out.related.push(linked);
                }
            }
        }
        self.log_usage("brain_explore", None, out.tokens, whole);
        Ok(out)
    }

    /// Notes linking to `rel` and the notes it links to, existing ones only.
    fn linked_paths(&self, rel: &str) -> Result<Vec<String>, String> {
        let conn = self.lock()?;
        let id: Option<i64> = conn
            .query_row("SELECT id FROM notes WHERE path = ?1", params![rel], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(id) = id else {
            return Ok(Vec::new());
        };
        let mut paths = query_strings(
            &conn,
            "SELECT n.path FROM links l JOIN notes n ON n.id = l.from_note WHERE l.to_note = ?1 ORDER BY n.path",
            params![id],
        )?;
        paths.extend(query_strings(
            &conn,
            "SELECT n.path FROM links l JOIN notes n ON n.id = l.to_note WHERE l.from_note = ?1 ORDER BY n.path",
            params![id],
        )?);
        Ok(paths)
    }

    pub fn note_info(&self, path: &str) -> Result<NoteInfo, String> {
        let (rel, abs) = self.resolve_existing(path)?;
        let file = read_lines(&abs).map_err(|e| format!("{rel}: {e}"))?;
        let (outline, _) = outline_of(&file.lines);
        let meta = fs::metadata(&abs).map_err(|e| e.to_string())?;
        let conn = self.lock()?;
        let row: Option<(i64, String, String, i64)> = conn
            .query_row(
                "SELECT id, title, frontmatter_json, token_est FROM notes WHERE path = ?1",
                params![rel],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (frontmatter, title, tokens, backlinks, links_out) = match row {
            Some((id, title, fm, tokens)) => {
                let fm: Value = serde_json::from_str(&fm).unwrap_or(Value::Object(Map::new()));
                let backlinks = query_strings(
                    &conn,
                    "SELECT n.path FROM links l JOIN notes n ON n.id = l.from_note WHERE l.to_note = ?1 ORDER BY n.path",
                    params![id],
                )?;
                let links_out = query_strings(
                    &conn,
                    "SELECT COALESCE(n.path, l.target_lower) FROM links l LEFT JOIN notes n ON n.id = l.to_note WHERE l.from_note = ?1 ORDER BY 1",
                    params![id],
                )?;
                (fm, title, tokens as u32, backlinks, links_out)
            }
            None => {
                let end = frontmatter_end(&file.lines);
                let fm = end
                    .map(|e| parse_frontmatter(&file.lines[1..e]))
                    .unwrap_or(Value::Object(Map::new()));
                (
                    fm,
                    stem_of(&rel),
                    token_estimate(meta.len() as usize),
                    Vec::new(),
                    Vec::new(),
                )
            }
        };
        drop(conn);
        let info = NoteInfo {
            path: rel.clone(),
            title,
            frontmatter,
            outline,
            backlinks,
            links_out,
            size: meta.len(),
            mtime_ms: (mtime_ns(&meta) / 1_000_000).max(0) as u64,
            tokens,
        };
        self.log_usage(
            "brain_note_info",
            Some(&rel),
            value_tokens(&info),
            tokens as u64,
        );
        Ok(info)
    }

    // ---------------------------------------------------------------- graph

    pub fn links(&self, q: &LinksQuery) -> Result<GraphData, String> {
        let (rel, _) = self.resolve_existing(&q.path)?;
        let graph = self.neighbourhood(
            Some(&rel),
            q.depth.unwrap_or(1),
            None,
            None,
            q.limit.unwrap_or(40),
        )?;
        let whole = self.note_token_est(&rel, 0) as u64;
        self.log_usage("brain_links", Some(&rel), value_tokens(&graph), whole);
        Ok(graph)
    }

    pub fn graph(&self, q: &GraphQuery) -> Result<GraphData, String> {
        let center = match q.center.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => Some(self.resolve_existing(c)?.0),
            None => None,
        };
        self.neighbourhood(
            center.as_deref(),
            q.depth.unwrap_or(2),
            q.folder.as_deref(),
            q.tags.as_deref(),
            q.limit.unwrap_or(3000),
        )
    }

    fn neighbourhood(
        &self,
        center: Option<&str>,
        depth: u32,
        folder: Option<&str>,
        tags: Option<&[String]>,
        limit: usize,
    ) -> Result<GraphData, String> {
        let limit = limit.max(1);
        let conn = self.lock()?;
        // id -> (path, title, tipo, context)
        let mut notes: HashMap<i64, (String, String, Option<String>, String)> = HashMap::new();
        {
            let mut stmt = conn
                .prepare("SELECT id, path, title, tipo, context, tags_json FROM notes")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let folder = folder
                .map(|f| f.trim().trim_matches('/').to_string())
                .filter(|f| !f.is_empty());
            let want_tags: Vec<String> = tags
                .map(|t| {
                    t.iter()
                        .map(|x| x.trim().trim_start_matches('#').to_lowercase())
                        .collect()
                })
                .unwrap_or_default();
            for (id, path, title, tipo, context, tags_json) in rows.flatten() {
                if let Some(f) = &folder {
                    if !(path.starts_with(&format!("{f}/"))) {
                        continue;
                    }
                }
                if !want_tags.is_empty() {
                    let have: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
                    if !want_tags.iter().any(|t| have.contains(t)) {
                        continue;
                    }
                }
                notes.insert(id, (path, title, tipo, context));
            }
        }
        let mut edges_all: Vec<(i64, i64)> = Vec::new();
        {
            let mut stmt = conn
                .prepare("SELECT from_note, to_note FROM links WHERE to_note IS NOT NULL")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| e.to_string())?;
            for (a, b) in rows.flatten() {
                if a != b {
                    edges_all.push((a, b));
                }
            }
        }
        drop(conn);

        let mut backlink_count: HashMap<i64, u32> = HashMap::new();
        for (_, b) in &edges_all {
            *backlink_count.entry(*b).or_insert(0) += 1;
        }
        let mut adjacency: HashMap<i64, Vec<i64>> = HashMap::new();
        for (a, b) in &edges_all {
            adjacency.entry(*a).or_default().push(*b);
            adjacency.entry(*b).or_default().push(*a);
        }

        let mut included: Vec<i64> = Vec::new();
        let mut truncated = false;
        match center {
            Some(path) => {
                let Some((&start, _)) = notes.iter().find(|(_, v)| v.0 == path) else {
                    return Err(format!("note not indexed: {path}"));
                };
                let mut seen: HashSet<i64> = HashSet::new();
                let mut queue: VecDeque<(i64, u32)> = VecDeque::new();
                seen.insert(start);
                queue.push_back((start, 0));
                'bfs: while let Some((id, d)) = queue.pop_front() {
                    included.push(id);
                    if d >= depth {
                        continue;
                    }
                    let mut next: Vec<i64> = adjacency.get(&id).cloned().unwrap_or_default();
                    next.sort_by(|a, b| {
                        backlink_count
                            .get(b)
                            .unwrap_or(&0)
                            .cmp(backlink_count.get(a).unwrap_or(&0))
                            .then_with(|| a.cmp(b))
                    });
                    for n in next {
                        if !notes.contains_key(&n) || !seen.insert(n) {
                            continue;
                        }
                        if included.len() + queue.len() >= limit {
                            truncated = true;
                            break 'bfs;
                        }
                        queue.push_back((n, d + 1));
                    }
                }
                included.extend(queue.into_iter().map(|(id, _)| id));
            }
            None => {
                let mut ids: Vec<i64> = notes.keys().copied().collect();
                ids.sort_by(|a, b| {
                    backlink_count
                        .get(b)
                        .unwrap_or(&0)
                        .cmp(backlink_count.get(a).unwrap_or(&0))
                        .then_with(|| notes[a].0.cmp(&notes[b].0))
                });
                if ids.len() > limit {
                    truncated = true;
                    ids.truncate(limit);
                }
                included = ids;
            }
        }
        let set: HashSet<i64> = included.iter().copied().collect();
        let nodes: Vec<GraphNode> = included
            .iter()
            .filter_map(|id| notes.get(id).map(|n| (id, n)))
            .map(|(id, (path, title, tipo, context))| GraphNode {
                id: path.clone(),
                label: title.clone(),
                kind: tipo.clone(),
                group: if context.is_empty() {
                    None
                } else {
                    Some(context.clone())
                },
                backlinks: *backlink_count.get(id).unwrap_or(&0),
            })
            .collect();
        let mut edge_seen = HashSet::new();
        let edges: Vec<GraphEdge> = edges_all
            .iter()
            .filter(|(a, b)| set.contains(a) && set.contains(b) && edge_seen.insert((*a, *b)))
            .map(|(a, b)| {
                let source = notes[a].0.clone();
                let target = notes[b].0.clone();
                GraphEdge {
                    id: format!("{source}->{target}"),
                    source,
                    target,
                    label: None,
                }
            })
            .collect();
        Ok(GraphData {
            node_count: nodes.len(),
            edge_count: edges.len(),
            nodes,
            edges,
            truncated,
        })
    }

    // ---------------------------------------------------------------- project brief

    pub fn project_brief(&self, project: &str) -> Result<Value, String> {
        let project = project.trim();
        if project.is_empty() {
            return Err("project is required".into());
        }
        let (context, sessions_dir) = self.resolve_context(project)?;
        let conn = self.lock()?;
        let latest = conn
            .query_row(
                "SELECT path, frontmatter_json, token_est FROM notes WHERE path LIKE ?1 AND evicted = 0
                 ORDER BY COALESCE(note_date, '') DESC, mtime_ns DESC LIMIT 1",
                params![format!("{context}/{sessions_dir}/%")],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let titles = |sub: &str| -> Result<Vec<String>, String> {
            query_strings(
                &conn,
                "SELECT title FROM notes WHERE path LIKE ?1 ORDER BY COALESCE(note_date, '') DESC, mtime_ns DESC LIMIT 25",
                params![format!("{context}/{sub}/%")],
            )
        };
        let padroes = titles("padroes")?;
        let decisoes = titles("decisoes")?;
        let projeto = titles("projeto")?;
        drop(conn);

        let mut whole: u64 = 0;
        let mut head_lines = 40usize;
        let claude_md = self.vault.join(&context).join("CLAUDE.md");
        let claude_lines = read_lines(&claude_md).ok().map(|f| f.lines);
        if let Some(l) = &claude_lines {
            whole += token_estimate(l.iter().map(|x| x.len() + 1).sum()) as u64;
        }
        let latest_lines = latest.as_ref().and_then(|(p, _, t)| {
            whole += (*t).max(0) as u64;
            read_lines(&self.vault.join(p)).ok().map(|f| f.lines)
        });
        let build = |head_lines: usize| -> Value {
            let head = |lines: &Option<Vec<String>>| -> Value {
                match lines {
                    Some(l) => Value::String(
                        l.iter()
                            .take(head_lines)
                            .map(|x| truncate_chars(x, 200))
                            .collect::<Vec<_>>()
                            .join("\n"),
                    ),
                    None => Value::Null,
                }
            };
            let latest_session = match &latest {
                Some((path, fm, _)) => json!({
                    "path": path,
                    "frontmatter": serde_json::from_str::<Value>(fm).unwrap_or(Value::Null),
                    "head": head(&latest_lines),
                }),
                None => Value::Null,
            };
            json!({
                "context": context,
                "latest_session": latest_session,
                "padroes": padroes,
                "decisoes": decisoes,
                "projeto": projeto,
                "claude_md_head": head(&claude_lines),
            })
        };
        let mut brief = build(head_lines);
        while value_tokens(&brief) > 1100 && head_lines > 5 {
            head_lines /= 2;
            brief = build(head_lines);
        }
        self.log_usage(
            "brain_project_brief",
            Some(&context),
            value_tokens(&brief),
            whole,
        );
        Ok(brief)
    }

    /// Maps a project name, context folder or repo path to `(context folder, sessions dir)`.
    fn resolve_context(&self, project: &str) -> Result<(String, String), String> {
        let needle = project.trim_end_matches('/').to_lowercase();
        let needle_tail = needle.rsplit('/').next().unwrap_or(&needle).to_string();
        let routing = fs::read(self.vault.join(ROUTING_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        if let Some(contexts) = routing
            .as_ref()
            .and_then(|r| r.get("contexts"))
            .and_then(Value::as_array)
        {
            let pick = |ctx: &Value| -> Option<(String, String)> {
                let name = ctx.get("context")?.as_str()?.to_string();
                let sessions = ctx
                    .get("sessionsDir")
                    .and_then(Value::as_str)
                    .unwrap_or("sessoes")
                    .trim_matches('/')
                    .to_string();
                Some((name, sessions))
            };
            // Exact context name or project name first.
            for ctx in contexts {
                let name = ctx
                    .get("context")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_lowercase();
                let proj = ctx
                    .get("project")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_lowercase();
                if name == needle || proj == needle || name == format!("{needle}-context") {
                    if let Some(p) = pick(ctx) {
                        return Ok(p);
                    }
                }
            }
            // Then repo paths (suffix match) and `match` hints.
            for ctx in contexts {
                let paths = ctx
                    .get("paths")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let hit = paths.iter().filter_map(Value::as_str).any(|p| {
                    let p = p.trim_end_matches('/').to_lowercase();
                    p == needle
                        || p.ends_with(&format!("/{needle}"))
                        || p.ends_with(&format!("/{needle_tail}"))
                });
                let matches = ctx
                    .get("match")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let hint = matches
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|m| m.to_lowercase() == needle || needle.ends_with(&m.to_lowercase()));
                if hit || hint {
                    if let Some(p) = pick(ctx) {
                        return Ok(p);
                    }
                }
            }
        }
        for candidate in [
            format!("{needle_tail}-context"),
            needle_tail.clone(),
            needle.clone(),
        ] {
            if self.vault.join(&candidate).is_dir() {
                return Ok((candidate, "sessoes".into()));
            }
        }
        // Case-insensitive directory match on the vault root.
        if let Ok(entries) = fs::read_dir(&self.vault) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let lower = name.to_lowercase();
                if e.path().is_dir()
                    && (lower == needle_tail || lower == format!("{needle_tail}-context"))
                {
                    return Ok((name, "sessoes".into()));
                }
            }
        }
        Err(format!("no context found for project {project}"))
    }

    // ---------------------------------------------------------------- recent

    pub fn recent(&self, days: u32, folder: Option<&str>) -> Result<Vec<RecentNote>, String> {
        let since_ns =
            (now_ms() as i64).saturating_sub(days.max(1) as i64 * 86_400_000) * 1_000_000;
        let folder = folder
            .map(|f| f.trim().trim_matches('/').to_string())
            .filter(|f| !f.is_empty());
        let conn = self.lock()?;
        let mut sql =
            String::from("SELECT path, title, mtime_ns, token_est FROM notes WHERE mtime_ns >= ?1");
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(since_ns)];
        if let Some(f) = folder {
            args.push(Box::new(format!("{f}/%")));
            sql.push_str(" AND path LIKE ?2");
        }
        sql.push_str(" ORDER BY mtime_ns DESC LIMIT 50");
        let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_ref.as_slice(), |r| {
                Ok(RecentNote {
                    path: r.get(0)?,
                    title: r.get(1)?,
                    mtime_ms: (r.get::<_, i64>(2)? / 1_000_000).max(0) as u64,
                    tokens: r.get::<_, i64>(3)?.max(0) as u32,
                })
            })
            .map_err(|e| e.to_string())?;
        let list: Vec<RecentNote> = rows.flatten().collect();
        drop(stmt);
        drop(conn);
        let whole: u64 = list.iter().map(|n| n.tokens as u64).sum();
        self.log_usage("brain_recent", None, value_tokens(&list), whole);
        Ok(list)
    }

    // ---------------------------------------------------------------- writes

    /// Shared write guards: read-only flag, allow-list, the iCloud folder, vault containment.
    fn writable_target(&self, path: &str) -> Result<(String, PathBuf), String> {
        if self.config.read_only {
            return Err("brain is read-only".into());
        }
        let rel = normalize_rel(path)?;
        let rel = if rel.to_ascii_lowercase().ends_with(".md") {
            rel
        } else {
            format!("{rel}.md")
        };
        let first = first_segment(&rel);
        if first.eq_ignore_ascii_case(ICLOUD_DIR) {
            return Err(format!("'{ICLOUD_DIR}' is read-only"));
        }
        if first.is_empty() || !rel.contains('/') {
            return Err("writes to the vault root are not allowed".into());
        }
        let allowed = self
            .config
            .allow_write
            .iter()
            .map(|f| f.trim().trim_matches('/'))
            .filter(|f| !f.is_empty())
            .any(|f| f == first || rel.starts_with(&format!("{f}/")));
        if !allowed {
            return Err(format!("folder '{first}' is not in allow_write"));
        }
        let abs = self.vault.join(&rel);
        let parent = abs.parent().ok_or("invalid target")?;
        // The parent may not exist yet (create); check the deepest existing ancestor instead.
        let mut probe = parent.to_path_buf();
        while !probe.exists() {
            probe = probe.parent().ok_or("invalid target")?.to_path_buf();
        }
        let canonical = fs::canonicalize(&probe).map_err(|e| e.to_string())?;
        if !canonical.starts_with(&self.vault) {
            return Err(format!("path escapes the vault: {path}"));
        }
        if abs.exists() {
            let c = fs::canonicalize(&abs).map_err(|e| e.to_string())?;
            if !c.starts_with(&self.vault) {
                return Err(format!("path escapes the vault: {path}"));
            }
        }
        Ok((rel, abs))
    }

    pub fn patch(&self, q: &PatchRequest) -> Result<WriteResult, String> {
        let (rel, abs) = self.writable_target(&q.path)?;
        if !abs.is_file() {
            return Err(format!("note not found: {}", q.path));
        }
        let file = read_lines(&abs).map_err(|e| format!("{rel}: {e}"))?;
        if let Some(expected) = q
            .expected_sha
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !expected.eq_ignore_ascii_case(&file.sha256) {
                return Err(format!("expected_sha mismatch: note is {}", file.sha256));
            }
        }
        let mut lines = file.lines;
        let content: Vec<String> = q
            .content
            .trim_end_matches(['\n', '\r'])
            .split('\n')
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect();
        let (outline, paths) = outline_of(&lines);
        let heading = q.heading.trim();
        let body_start = frontmatter_end(&lines).map(|e| e + 1).unwrap_or(0);
        let mode = match q.mode.trim().to_lowercase() {
            m if m.is_empty() => "append".to_string(),
            m => m,
        };
        let lines_changed: u32 = match mode.as_str() {
            "append" => {
                let (from, to) = if heading.is_empty() {
                    (body_start, lines.len())
                } else {
                    let idx = find_outline_item(&outline, &paths, heading)
                        .ok_or_else(|| format!("heading not found: {heading}"))?;
                    (
                        outline[idx].lines[0] as usize,
                        outline[idx].lines[1] as usize,
                    )
                };
                // Insert after the last non-blank line of the section.
                let mut at = to;
                while at > from && lines[at - 1].trim().is_empty() {
                    at -= 1;
                }
                let mut block = Vec::new();
                if at > 0 && !lines[at - 1].trim().is_empty() {
                    block.push(String::new());
                }
                block.extend(content.iter().cloned());
                if at < lines.len() && !lines[at].trim().is_empty() {
                    block.push(String::new());
                }
                let n = content.len() as u32;
                lines.splice(at..at, block);
                n
            }
            "prepend" => {
                let at = if heading.is_empty() {
                    body_start
                } else {
                    let idx = find_outline_item(&outline, &paths, heading)
                        .ok_or_else(|| format!("heading not found: {heading}"))?;
                    outline[idx].lines[0] as usize
                };
                let mut block = Vec::new();
                if at > 0 && !lines[at - 1].trim().is_empty() {
                    block.push(String::new());
                }
                block.extend(content.iter().cloned());
                if at < lines.len() && !lines[at].trim().is_empty() {
                    block.push(String::new());
                }
                let n = content.len() as u32;
                lines.splice(at..at, block);
                n
            }
            "replace_section" => {
                if heading.is_empty() {
                    return Err("replace_section requires a heading".into());
                }
                let idx = find_outline_item(&outline, &paths, heading)
                    .ok_or_else(|| format!("heading not found: {heading}"))?;
                // 1-based heading line == 0-based index of the first body line; end is exclusive.
                let h = outline[idx].lines[0] as usize;
                let end = outline[idx].lines[1] as usize;
                let removed = end.saturating_sub(h) as u32;
                let mut block = vec![String::new()];
                block.extend(content.iter().cloned());
                if end < lines.len() {
                    block.push(String::new());
                }
                lines.splice(h..end, block);
                removed + content.len() as u32
            }
            other => {
                return Err(format!(
                    "unknown mode '{other}' (append | prepend | replace_section)"
                ))
            }
        };
        bump_atualizado(&mut lines);
        let mut bytes = lines.join("\n");
        if file.trailing_newline || !bytes.is_empty() {
            bytes.push('\n');
        }
        write_atomic(&abs, bytes.as_bytes())?;
        let sha = sha256_hex(bytes.as_bytes());
        self.reindex_path(&rel)?;
        let whole = self.note_token_est(&rel, bytes.len()) as u64;
        self.log_usage(
            "brain_patch",
            Some(&rel),
            token_estimate(q.content.len()),
            whole,
        );
        Ok(WriteResult {
            ok: true,
            lines_changed,
            sha,
        })
    }

    pub fn create(
        &self,
        path: &str,
        frontmatter: &Value,
        body: &str,
    ) -> Result<WriteResult, String> {
        let (rel, abs) = self.writable_target(path)?;
        if abs.exists() {
            return Err(format!("note already exists: {rel}"));
        }
        let mut text = frontmatter_to_yaml(frontmatter);
        if !text.is_empty() && !body.is_empty() && !body.starts_with('\n') {
            text.push('\n');
        }
        text.push_str(body);
        if !text.ends_with('\n') {
            text.push('\n');
        }
        write_atomic(&abs, text.as_bytes())?;
        let sha = sha256_hex(text.as_bytes());
        self.reindex_path(&rel)?;
        let lines_changed = text.lines().count() as u32;
        self.log_usage(
            "brain_create",
            Some(&rel),
            token_estimate(text.len()),
            token_estimate(text.len()) as u64,
        );
        Ok(WriteResult {
            ok: true,
            lines_changed,
            sha,
        })
    }
}

fn context_of(rel: &str) -> String {
    if rel.contains('/') {
        first_segment(rel).to_string()
    } else {
        String::new()
    }
}

/// Rewrites `atualizado:` in the frontmatter to today's date, when present.
fn bump_atualizado(lines: &mut [String]) {
    let Some(end) = frontmatter_end(lines) else {
        return;
    };
    let today = today_ymd();
    for line in lines.iter_mut().take(end).skip(1) {
        if let Some((key, _)) = split_key(line) {
            if key == "atualizado" && indent_of(line) == 0 {
                *line = format!("atualizado: {today}");
                return;
            }
        }
    }
}

fn count(conn: &Connection, sql: &str) -> Result<u64, String> {
    conn.query_row(sql, [], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as u64)
        .map_err(|e| e.to_string())
}

fn query_strings<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> Result<Vec<String>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params, |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    Ok(rows.flatten().collect())
}

fn resolve_links(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "UPDATE links SET to_note = (SELECT n.id FROM notes n WHERE n.basename_lower = links.target_lower ORDER BY length(n.path) ASC LIMIT 1)",
        [],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Builds an FTS5 MATCH expression: every term quoted, terms of 4+ chars also as a prefix.
pub fn build_fts_query(query: &str) -> Option<String> {
    let mut parts = Vec::new();
    for raw in query.split_whitespace() {
        let term: String = raw
            .trim_matches(|c: char| !c.is_alphanumeric())
            .replace('"', "\"\"");
        if term.is_empty() {
            continue;
        }
        if term.chars().count() >= 4 {
            parts.push(format!("(\"{term}\" OR \"{term}\"*)"));
        } else {
            parts.push(format!("\"{term}\""));
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" AND "))
    }
}

fn ensure_schema(conn: &Connection, vault: &Path) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )
    .map_err(|e| e.to_string())?;
    let version: Option<i64> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .and_then(|s| s.parse().ok());
    let stored_vault: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = 'vault'", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    let vault_str = vault.to_string_lossy().into_owned();
    if version != Some(SCHEMA_VERSION)
        || stored_vault
            .as_deref()
            .map(|v| v != vault_str)
            .unwrap_or(false)
    {
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS chunks_ai; DROP TRIGGER IF EXISTS chunks_ad; DROP TRIGGER IF EXISTS chunks_au;
             DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS embeddings; DROP TABLE IF EXISTS usage_log;
             DROP TABLE IF EXISTS links; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS notes; DELETE FROM meta;",
        )
        .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS notes(
            id INTEGER PRIMARY KEY,
            path TEXT UNIQUE NOT NULL,
            title TEXT NOT NULL,
            folder TEXT NOT NULL,
            context TEXT NOT NULL,
            basename_lower TEXT NOT NULL,
            frontmatter_json TEXT NOT NULL DEFAULT '{}',
            frontmatter_raw TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            tipo TEXT,
            note_date TEXT,
            mtime_ns INTEGER NOT NULL,
            size INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            line_count INTEGER NOT NULL DEFAULT 0,
            token_est INTEGER NOT NULL DEFAULT 0,
            evicted INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS notes_basename ON notes(basename_lower);
        CREATE INDEX IF NOT EXISTS notes_folder ON notes(folder);
        CREATE INDEX IF NOT EXISTS notes_mtime ON notes(mtime_ns);
        CREATE TABLE IF NOT EXISTS chunks(
            id INTEGER PRIMARY KEY,
            note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            ord INTEGER NOT NULL,
            heading_path TEXT NOT NULL,
            heading_level INTEGER NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            text TEXT NOT NULL,
            token_est INTEGER NOT NULL,
            title TEXT NOT NULL,
            path TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chunks_note ON chunks(note_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
            text, heading_path, title, path UNINDEXED,
            content='chunks', content_rowid='id',
            tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
            INSERT INTO chunks_fts(rowid, text, heading_path, title, path)
            VALUES (new.id, new.text, new.heading_path, new.title, new.path);
        END;
        CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
            INSERT INTO chunks_fts(chunks_fts, rowid, text, heading_path, title, path)
            VALUES ('delete', old.id, old.text, old.heading_path, old.title, old.path);
        END;
        CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
            INSERT INTO chunks_fts(chunks_fts, rowid, text, heading_path, title, path)
            VALUES ('delete', old.id, old.text, old.heading_path, old.title, old.path);
            INSERT INTO chunks_fts(rowid, text, heading_path, title, path)
            VALUES (new.id, new.text, new.heading_path, new.title, new.path);
        END;
        CREATE TABLE IF NOT EXISTS links(
            from_note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            target_lower TEXT NOT NULL,
            to_note INTEGER,
            PRIMARY KEY(from_note, target_lower)
        );
        CREATE INDEX IF NOT EXISTS links_to ON links(to_note);
        CREATE INDEX IF NOT EXISTS links_target ON links(target_lower);
        CREATE TABLE IF NOT EXISTS usage_log(
            ts INTEGER NOT NULL,
            tool TEXT NOT NULL,
            note_path TEXT,
            tokens_served INTEGER NOT NULL,
            tokens_whole_file INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS embeddings(
            chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
            model TEXT NOT NULL,
            dim INTEGER NOT NULL,
            vec BLOB NOT NULL
        );",
    )
    .map_err(|e| format!("schema: {e}"))?;
    conn.execute(
        "INSERT INTO meta(key, value) VALUES('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![SCHEMA_VERSION.to_string()],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO meta(key, value) VALUES('vault', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![vault_str],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ------------------------------------------------------------------ MCP

const INSTRUCTIONS: &str = "Second Brain: FTS index over the Obsidian vault. Protocol: \
(0) for a question, start with brain_explore: one call returns the best sections already read \
plus the linked notes, within a token budget - answer from it directly, and only search or read \
further when it lists more; \
(1) brain_search to locate the relevant notes and sections - never guess paths; \
(2) brain_read with `heading` or `from_line`/`to_line` to pull only the slice you need \
(default returns the outline plus the first 60 lines; `whole` only for small notes); \
(3) brain_patch or brain_create to write back, only inside the allowed folders. \
brain_project_brief gives the latest session, patterns and decisions of a project at session start; \
brain_note_info, brain_links and brain_recent help navigate; brain_stats reports token savings.";

fn tool_schemas() -> Value {
    json!([
        {
            "name": "brain_explore",
            "description": "Answer a question from the vault in one call: the best matching sections with their text, the notes linked to them, and the matches left out to fit the token budget.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "What you need to know, as search terms." },
                    "folder": { "type": "string", "description": "Restrict to a vault-relative folder." },
                    "budget": { "type": "integer", "default": 2500, "minimum": 500, "maximum": 8000, "description": "Token budget for the returned text." }
                },
                "required": ["query"]
            }
        },
        {
            "name": "brain_search",
            "description": "Full-text search (FTS5, diacritics-insensitive) over note sections. Returns path, heading, line range, score and a snippet per hit.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search terms (AND); terms of 4+ chars also match as prefixes." },
                    "limit": { "type": "integer", "default": 8, "minimum": 1, "maximum": 100 },
                    "folder": { "type": "string", "description": "Restrict to a vault-relative folder, e.g. 'hermes-context'." },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "tipo": { "type": "string", "description": "Frontmatter `tipo` (sessao, decisao, padrao, ...)." },
                    "since": { "type": "string", "description": "YYYY-MM-DD; only notes dated or modified on/after." }
                },
                "required": ["query"]
            }
        },
        {
            "name": "brain_read",
            "description": "Read a note slice: by heading, by line range, whole, or (default) outline plus the first 60 lines.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Vault-relative path (or a note basename)." },
                    "heading": { "type": "string", "description": "Heading text or breadcrumb 'H1 > H2' to read that section." },
                    "from_line": { "type": "integer", "minimum": 1 },
                    "to_line": { "type": "integer", "minimum": 1 },
                    "whole": { "type": "boolean", "default": false }
                },
                "required": ["path"]
            }
        },
        {
            "name": "brain_note_info",
            "description": "Frontmatter, outline, backlinks, outgoing links, size and token estimate of a note.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "brain_links",
            "description": "Link neighbourhood of a note (both directions) as a small graph.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "depth": { "type": "integer", "default": 1, "minimum": 1, "maximum": 4 },
                    "limit": { "type": "integer", "default": 40 }
                },
                "required": ["path"]
            }
        },
        {
            "name": "brain_project_brief",
            "description": "Compact brief (about 1k tokens) for a project: latest session head, patterns, decisions, project notes and CLAUDE.md head.",
            "inputSchema": {
                "type": "object",
                "properties": { "project": { "type": "string", "description": "Project name, context folder or repo path." } },
                "required": ["project"]
            }
        },
        {
            "name": "brain_recent",
            "description": "Notes modified in the last N days, newest first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "days": { "type": "integer", "default": 7, "minimum": 1 },
                    "folder": { "type": "string" }
                }
            }
        },
        {
            "name": "brain_patch",
            "description": "Append, prepend or replace a section of an existing note. Only folders in the allow-list are writable; pass expected_sha (from a previous write or note_info) to avoid clobbering.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "heading": { "type": "string", "description": "Target heading; empty targets the whole note." },
                    "content": { "type": "string" },
                    "mode": { "type": "string", "enum": ["append", "prepend", "replace_section"], "default": "append" },
                    "expected_sha": { "type": "string" }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "brain_create",
            "description": "Create a new note (never overwrites) with YAML frontmatter from an object and a markdown body.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Vault-relative path ending in .md" },
                    "frontmatter": { "type": "object" },
                    "body": { "type": "string" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "brain_stats",
            "description": "Index statistics: notes, chunks, index size, last scan, tokens served vs whole files, calls per tool.",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ])
}

fn arg_str(args: &Map<String, Value>, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

fn to_json<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

fn parse_args<T: serde::de::DeserializeOwned>(args: &Map<String, Value>) -> Result<T, String> {
    serde_json::from_value(Value::Object(args.clone()))
        .map_err(|e| format!("invalid arguments: {e}"))
}

fn call_tool(brain: &Brain, name: &str, args: &Map<String, Value>) -> Result<Value, String> {
    match name {
        "brain_explore" => {
            let q: ExploreQuery = parse_args(args)?;
            if q.query.trim().is_empty() {
                return Err("query is required".into());
            }
            to_json(brain.explore(&q)?)
        }
        "brain_search" => {
            let q: SearchQuery = parse_args(args)?;
            if q.query.trim().is_empty() {
                return Err("query is required".into());
            }
            to_json(brain.search(&q)?)
        }
        "brain_read" => to_json(brain.read(&parse_args::<ReadQuery>(args)?)?),
        "brain_note_info" => {
            let path = arg_str(args, "path").ok_or("path is required")?;
            to_json(brain.note_info(&path)?)
        }
        "brain_links" => to_json(brain.links(&parse_args::<LinksQuery>(args)?)?),
        "brain_project_brief" => {
            let project = arg_str(args, "project").ok_or("project is required")?;
            brain.project_brief(&project)
        }
        "brain_recent" => {
            let days = args.get("days").and_then(Value::as_u64).unwrap_or(7) as u32;
            let folder = arg_str(args, "folder");
            to_json(brain.recent(days, folder.as_deref())?)
        }
        "brain_patch" => {
            let mut q: PatchRequest = parse_args(args)?;
            if q.mode.trim().is_empty() {
                q.mode = "append".into();
            }
            to_json(brain.patch(&q)?)
        }
        "brain_create" => {
            let path = arg_str(args, "path").ok_or("path is required")?;
            let frontmatter = args
                .get("frontmatter")
                .cloned()
                .unwrap_or(Value::Object(Map::new()));
            let body = arg_str(args, "body").unwrap_or_default();
            to_json(brain.create(&path, &frontmatter, &body)?)
        }
        "brain_stats" => to_json(brain.stats()?),
        other => Err(format!("unknown tool {other}")),
    }
}

/// One JSON-RPC message in, one response out. `None` for notifications (no id) or unparseable input.
pub fn handle_mcp_body(brain: &Brain, body: &str) -> Option<String> {
    let message: Value = serde_json::from_str(body).ok()?;
    let id = message.get("id").cloned()?;
    if id.is_null() {
        return None;
    }
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or(Value::Null);

    let response = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-06-18"),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                "instructions": INSTRUCTIONS
            }
        }),
        "tools/list" => {
            json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tool_schemas() } })
        }
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let empty = Map::new();
            let arguments = params
                .get("arguments")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            match call_tool(brain, name, arguments) {
                Ok(value) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "content": [{ "type": "text", "text": value.to_string() }] }
                }),
                Err(error) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": format!("error: {error}") }],
                        "isError": true
                    }
                }),
            }
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("unknown method {other}") }
        }),
    };
    Some(response.to_string())
}

// ------------------------------------------------------------------ watcher

pub struct WatcherHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    _watcher: Option<notify::RecommendedWatcher>,
}

impl WatcherHandle {
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self._watcher = None;
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn watch_event_relevant(vault: &Path, event: &notify::Event) -> bool {
    if event.paths.is_empty() {
        return true;
    }
    event.paths.iter().any(|p| {
        let rel = p.strip_prefix(vault).unwrap_or(p);
        let mut comps = rel.components().peekable();
        let mut acc = PathBuf::new();
        while let Some(c) = comps.next() {
            let name = c.as_os_str().to_string_lossy();
            acc.push(c);
            let is_last = comps.peek().is_none();
            if is_last {
                if name.starts_with('.') {
                    return false;
                }
                // Directory events have no extension; keep them.
                let lower = name.to_ascii_lowercase();
                return !lower.contains('.') || lower.ends_with(".md");
            }
            if ignored_dir(&name, &acc.to_string_lossy().replace('\\', "/")) {
                return false;
            }
        }
        true
    })
}

type OnChange = Box<dyn Fn(ScanReport) + Send + Sync + 'static>;

fn report_changed(r: &ScanReport) -> bool {
    r.added + r.updated + r.removed + r.evicted > 0
}

/// Watches the vault (recursive, 500 ms debounce) and runs incremental scans. Falls back to a
/// 60 s poll when the native watcher cannot be created.
pub fn spawn_watcher(brain: Arc<Brain>, on_change: OnChange) -> Result<WatcherHandle, String> {
    use notify::Watcher;
    let stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<notify::Event>();
    let vault = brain.vault().to_path_buf();
    let watcher = notify::RecommendedWatcher::new(
        move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                let _ = tx.send(event);
            }
        },
        notify::Config::default(),
    )
    .and_then(|mut w| w.watch(&vault, notify::RecursiveMode::Recursive).map(|_| w));

    match watcher {
        Ok(w) => {
            let stop_flag = stop.clone();
            let vault = brain.vault().to_path_buf();
            let thread = std::thread::Builder::new()
                .name("brain-watcher".into())
                .spawn(move || {
                    let mut dirty_since: Option<Instant> = None;
                    loop {
                        if stop_flag.load(Ordering::SeqCst) {
                            break;
                        }
                        match rx.recv_timeout(Duration::from_millis(250)) {
                            Ok(event) => {
                                if watch_event_relevant(&vault, &event) {
                                    dirty_since.get_or_insert_with(Instant::now);
                                }
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                        if let Some(since) = dirty_since {
                            if since.elapsed() >= WATCH_DEBOUNCE {
                                dirty_since = None;
                                if let Ok(report) = brain.scan(false) {
                                    if report_changed(&report) {
                                        on_change(report);
                                    }
                                }
                            }
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(WatcherHandle {
                stop,
                thread: Some(thread),
                _watcher: Some(w),
            })
        }
        Err(err) => {
            eprintln!("[{SERVER_NAME}] file watcher unavailable ({err}); polling every 60 s");
            let stop_flag = stop.clone();
            let thread = std::thread::Builder::new()
                .name("brain-poll".into())
                .spawn(move || {
                    let mut last = Instant::now();
                    while !stop_flag.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(250));
                        if last.elapsed() >= POLL_INTERVAL {
                            last = Instant::now();
                            if let Ok(report) = brain.scan(false) {
                                if report_changed(&report) {
                                    on_change(report);
                                }
                            }
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(WatcherHandle {
                stop,
                thread: Some(thread),
                _watcher: None,
            })
        }
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    struct TempVault {
        root: PathBuf,
    }

    impl TempVault {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir()
                .join(format!("athena-brain-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&root).unwrap();
            TempVault { root }
        }

        fn write(&self, rel: &str, content: &str) {
            let p = self.root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, content).unwrap();
        }

        fn brain(&self, allow: &[&str]) -> Brain {
            Brain::open(BrainConfig {
                vault: self.root.clone(),
                db: Some(self.root.join(".brain-test").join("index.sqlite")),
                allow_write: allow.iter().map(|s| s.to_string()).collect(),
                read_only: false,
            })
            .unwrap()
        }
    }

    impl Drop for TempVault {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn sample_vault(tag: &str) -> TempVault {
        let v = TempVault::new(tag);
        v.write(
            "hermes-context/decisoes/2026-05-01_vps-dedicada.md",
            "---\ntipo: decisao\ntags: [infra, vps]\natualizado: 2026-05-01\n---\n# Decisão: VPS dedicada\n\nA decisão foi mover o Hermes para uma VPS dedicada. Ver [[Hermes]] e [[hermes-context/padroes/Deploy|deploy]].\n\n## Alternativas\n\nManter na VPS compartilhada com o [[Beacon]].\n\n```bash\n# not a heading\necho hi\n```\n\n## Consequências\n\nCusto maior, isolamento melhor.\n",
        );
        v.write(
            "hermes-context/padroes/Deploy.md",
            "---\ntipo: padrao\n---\n# Deploy\n\nDocker swarm na VPS. Relacionado: [[2026-05-01_vps-dedicada]].\n",
        );
        v.write(
            "hermes-context/Hermes.md",
            "---\ntipo: projeto\nprojeto: Hermes\n---\n# Hermes\n\nPlataforma multi-tenant.\n",
        );
        v.write(
            "beacon-context/Beacon.md",
            "# Beacon\n\nPlataforma de IA conversacional. Liga para [[Hermes]].\n",
        );
        v.write(
            "Second Brain iCloud/Nota.md",
            "# Nota\n\nSomente leitura.\n",
        );
        v.write(".obsidian/workspace.md", "# ignored\n");
        v.write("_brain/backups/old.md", "# ignored too\n");
        v
    }

    fn lines(s: &str) -> Vec<String> {
        s.lines().map(str::to_string).collect()
    }

    #[test]
    fn brain_is_send_sync() {
        fn assert<T: Send + Sync>() {}
        assert::<Brain>();
    }

    #[test]
    fn chunker_splits_on_headings_but_not_inside_fences() {
        let md =
            "Intro line.\n\n# One\n\ntext one\n\n```\n# not a heading\n```\n\n## Two\n\ntext two\n";
        let mut c = Chunker::new("Note");
        for (i, l) in md.lines().enumerate() {
            c.feed(i as u32 + 1, l);
        }
        let chunks = c.finish();
        assert_eq!(chunks.len(), 3, "{chunks:#?}");
        assert_eq!(chunks[0].heading_path, "Note");
        assert_eq!(chunks[0].heading_level, 0);
        assert_eq!(chunks[1].heading_path, "One");
        assert!(chunks[1].text.contains("# not a heading"));
        assert_eq!(chunks[2].heading_path, "One > Two");
        assert_eq!(chunks[2].heading_level, 2);
        assert_eq!(chunks[1].start_line, 3);
        assert_eq!(chunks[1].end_line, 9);
        assert_eq!(chunks[2].start_line, 11);
    }

    #[test]
    fn chunker_windows_long_sections_with_overlap() {
        let mut md = String::from("# Long\n\n");
        for i in 0..40 {
            md.push_str(&format!("Paragraph {i} with enough words to weigh roughly thirty tokens in the estimate here ok.\n\n"));
        }
        let mut c = Chunker::new("Note");
        for (i, l) in md.lines().enumerate() {
            c.feed(i as u32 + 1, l);
        }
        let chunks = c.finish();
        assert!(chunks.len() >= 2, "expected windows, got {}", chunks.len());
        for w in chunks.windows(2) {
            assert!(
                w[1].start_line <= w[0].end_line,
                "windows must overlap: {:?} {:?}",
                w[0].start_line..w[0].end_line,
                w[1].start_line..w[1].end_line
            );
            assert!(w[1].start_line > w[0].start_line);
            assert_eq!(w[1].heading_path, "Long");
        }
        assert!(
            chunks.iter().all(|c| c.token_est <= 480),
            "{:?}",
            chunks.iter().map(|c| c.token_est).collect::<Vec<_>>()
        );
        assert_eq!(
            chunks.last().unwrap().end_line,
            md.lines().count() as u32 - 1
        );
    }

    #[test]
    fn frontmatter_parser_handles_scalars_lists_and_maps() {
        let fm = parse_frontmatter(&lines(
            "tipo: sessao\ntags: [a, b, \"c d\"]\nlista:\n  - um\n  - dois\nmapa:\n  x: 1\n  y: true\nvazio:\ndata: 2026-04-15\nnome: \"Mapa: Conexões\"\n",
        ));
        assert_eq!(fm["tipo"], "sessao");
        assert_eq!(fm["tags"], json!(["a", "b", "c d"]));
        assert_eq!(fm["lista"], json!(["um", "dois"]));
        assert_eq!(fm["mapa"], json!({ "x": 1, "y": true }));
        assert!(fm["vazio"].is_null());
        assert_eq!(fm["data"], "2026-04-15");
        assert_eq!(fm["nome"], "Mapa: Conexões");
        let yaml = frontmatter_to_yaml(
            &json!({ "tipo": "sessao", "tags": ["a", "b"], "n": 3, "t": "x: y" }),
        );
        assert_eq!(
            yaml,
            "---\ntipo: sessao\ntags: [a, b]\nn: 3\nt: \"x: y\"\n---\n"
        );
    }

    #[test]
    fn wikilinks_resolve_to_backlinks() {
        let v = sample_vault("links");
        let b = v.brain(&[]);
        let r = b.scan(false).unwrap();
        assert_eq!(r.added, 5, "{r:?}");
        let info = b.note_info("hermes-context/Hermes.md").unwrap();
        let mut back = info.backlinks.clone();
        back.sort();
        assert_eq!(
            back,
            vec![
                "beacon-context/Beacon.md",
                "hermes-context/decisoes/2026-05-01_vps-dedicada.md"
            ]
        );
        let dec = b
            .note_info("hermes-context/decisoes/2026-05-01_vps-dedicada.md")
            .unwrap();
        assert!(
            dec.links_out
                .contains(&"hermes-context/padroes/Deploy.md".to_string()),
            "{:?}",
            dec.links_out
        );
        assert!(dec
            .links_out
            .contains(&"beacon-context/Beacon.md".to_string()));
        assert_eq!(dec.frontmatter["tipo"], "decisao");
        assert_eq!(dec.outline.len(), 3);
        assert_eq!(
            wikilink_targets("see [[A#H|alias]] and [[dir/B.md]]"),
            vec!["a", "b"]
        );
    }

    #[test]
    fn explore_answers_in_one_call_within_the_budget() {
        let v = sample_vault("explore");
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        let r = b
            .explore(&ExploreQuery {
                query: "vps dedicada".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(!r.sections.is_empty());
        assert!(r.sections[0].path.ends_with("vps-dedicada.md"));
        assert!(r
            .sections
            .iter()
            .any(|s| s.text.contains("uma VPS dedicada")));
        assert!(r.tokens <= EXPLORE_DEFAULT_BUDGET);
        // Linked notes come along, without repeating the sections.
        assert!(r
            .related
            .iter()
            .all(|path| !r.sections.iter().any(|s| &s.path == path)));

        let tight = b
            .explore(&ExploreQuery {
                query: "vps".into(),
                budget: Some(1),
                ..Default::default()
            })
            .unwrap();
        assert!(tight.tokens <= 500);
        assert!(b
            .stats()
            .unwrap()
            .calls_by_tool
            .contains_key("brain_explore"));
    }

    #[test]
    fn search_ignores_diacritics_and_logs_usage() {
        let v = sample_vault("search");
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        let r = b
            .search(&SearchQuery {
                query: "decisao".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(!r.results.is_empty());
        assert!(r.results[0].path.ends_with("vps-dedicada.md"));
        assert!(r.results[0].snippet.chars().count() <= 300);
        let r2 = b
            .search(&SearchQuery {
                query: "vps".into(),
                folder: Some("beacon-context".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(r2.results.is_empty());
        let r3 = b
            .search(&SearchQuery {
                query: "vps".into(),
                tipo: Some("decisao".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(r3.results.iter().all(|h| h.path.contains("decisoes")));
        let r4 = b
            .search(&SearchQuery {
                query: "vps".into(),
                tags: Some(vec!["infra".into()]),
                ..Default::default()
            })
            .unwrap();
        assert!(!r4.results.is_empty());
        let stats = b.stats().unwrap();
        assert_eq!(stats.calls_by_tool.get("brain_search"), Some(&4));
        assert!(stats.tokens_whole_file > 0);
        assert!(stats.savings_pct > 0.0 || stats.tokens_served >= stats.tokens_whole_file);
        assert_eq!(
            build_fts_query("vps hermes \"x\"").unwrap(),
            "\"vps\" AND (\"hermes\" OR \"hermes\"*) AND \"x\""
        );
    }

    #[test]
    fn read_by_heading_lines_and_outline() {
        let v = sample_vault("read");
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        let path = "hermes-context/decisoes/2026-05-01_vps-dedicada.md";
        let r = b
            .read(&ReadQuery {
                path: path.into(),
                heading: Some("Alternativas".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(r.text.starts_with("## Alternativas"));
        assert!(r.text.contains("echo hi"));
        assert!(!r.text.contains("Consequências"));
        assert_eq!(
            r.heading.as_deref(),
            Some("Decisão: VPS dedicada > Alternativas")
        );
        let whole = b
            .read(&ReadQuery {
                path: path.into(),
                whole: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(whole.lines[0], 1);
        assert!(whole.text.starts_with("---"));
        let range = b
            .read(&ReadQuery {
                path: path.into(),
                from_line: Some(6),
                to_line: Some(6),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(range.text, "# Decisão: VPS dedicada");
        let def = b
            .read(&ReadQuery {
                path: "Hermes".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(def.outline.is_some());
        assert_eq!(def.path, "hermes-context/Hermes.md");
        assert!(b
            .read(&ReadQuery {
                path: "../etc/passwd".into(),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn patch_modes_and_guards() {
        let v = sample_vault("patch");
        let b = v.brain(&["hermes-context"]);
        b.scan(false).unwrap();
        let path = "hermes-context/decisoes/2026-05-01_vps-dedicada.md";

        let r = b
            .patch(&PatchRequest {
                path: path.into(),
                heading: "Alternativas".into(),
                content: "- Nova alternativa".into(),
                mode: "append".into(),
                expected_sha: None,
            })
            .unwrap();
        assert!(r.ok);
        assert_eq!(r.lines_changed, 1);
        let text = fs::read_to_string(v.root.join(path)).unwrap();
        let alt = text.find("## Alternativas").unwrap();
        let cons = text.find("## Consequências").unwrap();
        let nova = text.find("- Nova alternativa").unwrap();
        assert!(alt < nova && nova < cons, "{text}");
        assert!(
            text.contains(&format!("atualizado: {}", today_ymd())),
            "{text}"
        );

        b.patch(&PatchRequest {
            path: path.into(),
            heading: "Consequências".into(),
            content: "Primeiro.".into(),
            mode: "prepend".into(),
            expected_sha: Some(r.sha.clone()),
        })
        .unwrap();
        let text = fs::read_to_string(v.root.join(path)).unwrap();
        assert!(
            text.contains("## Consequências\n\nPrimeiro.\n\nCusto maior"),
            "{text}"
        );

        b.patch(&PatchRequest {
            path: path.into(),
            heading: "Alternativas".into(),
            content: "Só isto.".into(),
            mode: "replace_section".into(),
            expected_sha: None,
        })
        .unwrap();
        let text = fs::read_to_string(v.root.join(path)).unwrap();
        assert!(!text.contains("Nova alternativa"));
        assert!(!text.contains("echo hi"));
        assert!(
            text.contains("## Alternativas\n\nSó isto.\n\n## Consequências\n\nPrimeiro."),
            "{text}"
        );

        // Index follows the write synchronously.
        let hit = b
            .search(&SearchQuery {
                query: "Primeiro".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hit.results.len(), 1);

        let err = b
            .patch(&PatchRequest {
                path: path.into(),
                heading: String::new(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: Some("deadbeef".into()),
            })
            .unwrap_err();
        assert!(err.contains("expected_sha"));
        let err = b
            .patch(&PatchRequest {
                path: "hermes-context/../beacon-context/Beacon.md".into(),
                heading: String::new(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: None,
            })
            .unwrap_err();
        assert!(err.contains("invalid path"), "{err}");
        let err = b
            .patch(&PatchRequest {
                path: "Second Brain iCloud/Nota.md".into(),
                heading: String::new(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: None,
            })
            .unwrap_err();
        assert!(err.contains("read-only"), "{err}");
        let err = b
            .patch(&PatchRequest {
                path: "beacon-context/Beacon.md".into(),
                heading: String::new(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: None,
            })
            .unwrap_err();
        assert!(err.contains("allow_write"), "{err}");
        let err = b
            .patch(&PatchRequest {
                path: path.into(),
                heading: "Nope".into(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: None,
            })
            .unwrap_err();
        assert!(err.contains("heading not found"));

        let ro = Brain::open(BrainConfig {
            vault: v.root.clone(),
            db: Some(v.root.join(".brain-ro").join("index.sqlite")),
            allow_write: vec!["hermes-context".into()],
            read_only: true,
        })
        .unwrap();
        assert!(ro
            .patch(&PatchRequest {
                path: path.into(),
                heading: String::new(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: None
            })
            .unwrap_err()
            .contains("read-only"));
        let none = v.brain(&[]);
        assert!(none
            .patch(&PatchRequest {
                path: path.into(),
                heading: String::new(),
                content: "x".into(),
                mode: "append".into(),
                expected_sha: None
            })
            .is_err());
        assert_eq!(
            fs::read_to_string(v.root.join("Second Brain iCloud/Nota.md")).unwrap(),
            "# Nota\n\nSomente leitura.\n"
        );
    }

    #[test]
    fn create_refuses_overwrite_and_indexes() {
        let v = sample_vault("create");
        let b = v.brain(&["_insights", "hermes-context"]);
        b.scan(false).unwrap();
        let r = b
            .create(
                "_insights/novo",
                &json!({ "tipo": "insight", "tags": ["x", "y"] }),
                "# Novo\n\nConteúdo fresquinho.",
            )
            .unwrap();
        assert!(r.ok);
        let text = fs::read_to_string(v.root.join("_insights/novo.md")).unwrap();
        assert_eq!(
            text,
            "---\ntipo: insight\ntags: [x, y]\n---\n\n# Novo\n\nConteúdo fresquinho.\n"
        );
        assert!(b
            .create("_insights/novo.md", &Value::Null, "again")
            .unwrap_err()
            .contains("already exists"));
        assert!(b
            .create("hermes-context/Hermes.md", &Value::Null, "again")
            .unwrap_err()
            .contains("already exists"));
        assert!(b
            .create("Second Brain iCloud/x.md", &Value::Null, "x")
            .is_err());
        assert!(b.create("beacon-context/x.md", &Value::Null, "x").is_err());
        let hit = b
            .search(&SearchQuery {
                query: "fresquinho".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hit.results.len(), 1);
        assert_eq!(hit.results[0].path, "_insights/novo.md");
    }

    #[test]
    fn incremental_scan_tracks_changes() {
        let v = sample_vault("incr");
        let b = v.brain(&[]);
        let first = b.scan(false).unwrap();
        assert_eq!((first.added, first.updated, first.removed), (5, 0, 0));
        let again = b.scan(false).unwrap();
        assert_eq!((again.added, again.updated, again.removed), (0, 0, 0));
        std::thread::sleep(Duration::from_millis(20));
        v.write(
            "beacon-context/Beacon.md",
            "# Beacon\n\nTexto novo. [[Hermes]]\n",
        );
        fs::remove_file(v.root.join("hermes-context/padroes/Deploy.md")).unwrap();
        v.write("beacon-context/Vazio.md", "");
        let third = b.scan(false).unwrap();
        assert_eq!(
            (third.added, third.updated, third.removed, third.evicted),
            (0, 1, 1, 1),
            "{third:?}"
        );
        assert_eq!(third.notes, 5);
        let full = b.scan(true).unwrap();
        assert_eq!(full.added, 4);
        assert!(
            b.search(&SearchQuery {
                query: "Texto novo".into(),
                ..Default::default()
            })
            .unwrap()
            .results
            .len()
                == 1
        );
    }

    #[test]
    fn graph_depth_limit_and_truncation() {
        let v = sample_vault("graph");
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        let g = b
            .links(&LinksQuery {
                path: "hermes-context/Hermes.md".into(),
                depth: Some(1),
                limit: None,
            })
            .unwrap();
        assert_eq!(
            g.node_count,
            3,
            "{:?}",
            g.nodes.iter().map(|n| &n.id).collect::<Vec<_>>()
        );
        assert!(!g.truncated);
        let g2 = b
            .graph(&GraphQuery {
                center: Some("Hermes".into()),
                depth: Some(2),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(g2.node_count, 4);
        assert!(g2.edge_count >= 4);
        let g3 = b
            .graph(&GraphQuery {
                center: Some("Hermes".into()),
                depth: Some(2),
                limit: Some(2),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(g3.node_count, 2);
        assert!(g3.truncated);
        let all = b.graph(&GraphQuery::default()).unwrap();
        assert_eq!(all.node_count, 5);
        let hermes = all
            .nodes
            .iter()
            .find(|n| n.id == "hermes-context/Hermes.md")
            .unwrap();
        assert_eq!(hermes.backlinks, 2);
        assert_eq!(hermes.group.as_deref(), Some("hermes-context"));
        assert_eq!(hermes.kind.as_deref(), Some("projeto"));
        let folder = b
            .graph(&GraphQuery {
                folder: Some("hermes-context".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(folder.node_count, 3);
        let ser = serde_json::to_value(&all).unwrap();
        assert!(ser.get("nodeCount").is_some() && ser.get("edgeCount").is_some());
    }

    #[test]
    fn project_brief_and_recent() {
        let v = sample_vault("brief");
        v.write("_brain/routing.json", r#"{"contexts":[{"context":"hermes-context","project":"Hermes","paths":["/Users/x/Code/Hermes"]}]}"#);
        v.write(
            "hermes-context/sessoes/2026-05-02_sessao.md",
            "---\ntipo: sessao\ndata: 2026-05-02\n---\n# Sessão\n\nFeito.\n",
        );
        v.write(
            "hermes-context/CLAUDE.md",
            "# Regras\n\nNunca fazer deploy sem backup.\n",
        );
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        for key in ["hermes", "Hermes", "hermes-context", "/Users/x/Code/Hermes"] {
            let brief = b.project_brief(key).unwrap();
            assert_eq!(brief["context"], "hermes-context", "{key}");
            assert_eq!(
                brief["latest_session"]["path"],
                "hermes-context/sessoes/2026-05-02_sessao.md"
            );
            assert!(brief["latest_session"]["head"]
                .as_str()
                .unwrap()
                .contains("Feito."));
            assert_eq!(brief["padroes"], json!(["Deploy"]));
            assert_eq!(brief["decisoes"], json!(["2026-05-01_vps-dedicada"]));
            assert!(brief["claude_md_head"].as_str().unwrap().contains("backup"));
        }
        assert!(b.project_brief("nada").is_err());
        let recent = b.recent(1, None).unwrap();
        assert_eq!(recent.len(), 7);
        let recent_folder = b.recent(1, Some("beacon-context")).unwrap();
        assert_eq!(recent_folder.len(), 1);
    }

    // macOS file systems hand back the decomposed name the vault was written with and open it by
    // either form; elsewhere the two are different files, so there is nothing to reconcile.
    #[cfg(target_os = "macos")]
    #[test]
    fn decomposed_file_names_answer_to_composed_paths() {
        let v = sample_vault("nfc");
        // What macOS stores for "10 - Sessões": o + combining tilde.
        let decomposed = "hermes-context/10 - Sesso\u{303}es/2026-07-02 — Robustez.md";
        v.write(
            "_brain/routing.json",
            r#"{"contexts":[{"context":"hermes-context","project":"Hermes","sessionsDir":"10 - Sessões"}]}"#,
        );
        v.write(
            decomposed,
            "---\ndata: 2026-07-02\n---\n# Robustez\n\nTool-use.\n",
        );
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        let brief = b.project_brief("hermes").unwrap();
        assert_eq!(
            brief["latest_session"]["path"],
            "hermes-context/10 - Sessões/2026-07-02 — Robustez.md"
        );
        let read = b
            .read(&ReadQuery {
                path: "hermes-context/10 - Sessões/2026-07-02 — Robustez.md".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(read.text.contains("Tool-use."));
    }

    #[test]
    fn usage_log_reports_savings() {
        let v = sample_vault("usage");
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        b.read(&ReadQuery {
            path: "hermes-context/decisoes/2026-05-01_vps-dedicada.md".into(),
            heading: Some("Consequências".into()),
            ..Default::default()
        })
        .unwrap();
        let s = b.stats().unwrap();
        assert_eq!(s.calls_by_tool.get("brain_read"), Some(&1));
        assert!(s.tokens_served < s.tokens_whole_file);
        assert!(s.savings_pct > 0.0);
        assert!(s.index_bytes > 0);
        assert!(s.last_scan_ms > 0);
    }

    #[test]
    fn huge_note_streams_and_chunks() {
        let v = TempVault::new("huge");
        let mut md = String::from("---\ntipo: referencia\n---\n");
        for i in 0..1200 {
            md.push_str(&format!("## Section {i}\n\n"));
            for j in 0..15 {
                md.push_str(&format!(
                    "Line {j} of section {i} with some filler words to make it realistic.\n"
                ));
            }
            md.push('\n');
        }
        assert!(md.lines().count() > 20_000);
        assert!(md.len() > 256 * 1024);
        v.write("firecrawl-context/Documentação bruta.md", &md);
        let b = v.brain(&[]);
        let r = b.scan(false).unwrap();
        assert_eq!(r.added, 1);
        assert!(r.chunks > 1000, "{r:?}");
        let info = b
            .note_info("firecrawl-context/Documentação bruta.md")
            .unwrap();
        assert_eq!(info.outline.len(), 1200);
        let hit = b
            .search(&SearchQuery {
                query: "section 777".into(),
                limit: Some(3),
                ..Default::default()
            })
            .unwrap();
        assert!(hit.results.iter().any(|h| h.heading == "Section 777"));
    }

    #[test]
    fn mcp_round_trip() {
        let v = sample_vault("mcp");
        let b = v.brain(&[]);
        b.scan(false).unwrap();
        assert!(handle_mcp_body(
            &b,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#
        )
        .is_none());
        assert!(handle_mcp_body(&b, "not json").is_none());
        let init: Value = serde_json::from_str(&handle_mcp_body(&b, r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#).unwrap()).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init["result"]["serverInfo"]["name"], SERVER_NAME);
        let list: Value = serde_json::from_str(
            &handle_mcp_body(&b, r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#).unwrap(),
        )
        .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, tool_names());
        let bad: Value = serde_json::from_str(&handle_mcp_body(&b, r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"brain_read","arguments":{"path":"missing"}}}"#).unwrap()).unwrap();
        assert_eq!(bad["result"]["isError"], true);
        let unknown: Value = serde_json::from_str(
            &handle_mcp_body(&b, r#"{"jsonrpc":"2.0","id":4,"method":"nope"}"#).unwrap(),
        )
        .unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
    }
}
