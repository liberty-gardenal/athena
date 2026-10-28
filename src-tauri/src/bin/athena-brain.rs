//! Standalone stdio build of Athena's Second Brain MCP server.
//!
//! The core is compiled in directly rather than linked from `athena_lib`, which keeps this binary
//! free of the GUI stack. Logs go to stderr only; stdout carries JSON-RPC.
//!
//! Usage:
//!   athena-brain serve  --vault <path> [--db <path>] [--allow-write <folder>]... [--allow-write-cwd] [--read-only]
//!   athena-brain index  --vault <path> [--db <path>] [--full]
//!   athena-brain stats  --vault <path> [--db <path>] [--json]
//!   athena-brain search --vault <path> [--db <path>] <query...>
//!
//! `--allow-write-cwd` also allows the vault context that owns the working directory (from
//! `_brain/routing.json`), so one user-wide registration follows whichever project a session is in.

#[path = "../brain_core.rs"]
mod brain_core;

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;

use brain_core::{
    context_for_cwd, handle_mcp_body, spawn_watcher, Brain, BrainConfig, SearchQuery, SERVER_NAME,
};

const USAGE: &str = "usage:
  athena-brain serve  --vault <path> [--db <path>] [--allow-write <folder>]... [--allow-write-cwd] [--read-only]
  athena-brain index  --vault <path> [--db <path>] [--full]
  athena-brain stats  --vault <path> [--db <path>] [--json]
  athena-brain search --vault <path> [--db <path>] <query...>";

struct Args {
    command: String,
    vault: Option<PathBuf>,
    db: Option<PathBuf>,
    allow_write: Vec<String>,
    allow_write_cwd: bool,
    read_only: bool,
    full: bool,
    json: bool,
    rest: Vec<String>,
}

fn parse_args(argv: &[String]) -> Result<Args, String> {
    let command = argv.first().cloned().ok_or_else(|| USAGE.to_string())?;
    let mut args = Args {
        command,
        vault: None,
        db: None,
        allow_write: Vec::new(),
        allow_write_cwd: false,
        read_only: false,
        full: false,
        json: false,
        rest: Vec::new(),
    };
    let mut i = 1;
    while i < argv.len() {
        let a = argv[i].as_str();
        let take_value = |i: &mut usize| -> Result<String, String> {
            *i += 1;
            argv.get(*i)
                .cloned()
                .ok_or_else(|| format!("{a} needs a value"))
        };
        match a {
            "--vault" => args.vault = Some(PathBuf::from(take_value(&mut i)?)),
            "--db" => args.db = Some(PathBuf::from(take_value(&mut i)?)),
            "--allow-write" => args.allow_write.push(take_value(&mut i)?),
            "--allow-write-cwd" => args.allow_write_cwd = true,
            "--read-only" => args.read_only = true,
            "--full" => args.full = true,
            "--json" => args.json = true,
            "-h" | "--help" => return Err(USAGE.to_string()),
            other if other.starts_with("--") => {
                return Err(format!("unknown flag {other}\n{USAGE}"))
            }
            other => args.rest.push(other.to_string()),
        }
        i += 1;
    }
    Ok(args)
}

fn open(args: &Args) -> Result<Brain, String> {
    let vault = args
        .vault
        .clone()
        .ok_or_else(|| format!("--vault is required\n{USAGE}"))?;
    let mut allow_write = args.allow_write.clone();
    if args.allow_write_cwd {
        let cwd = std::env::current_dir().ok();
        if let Some(context) = context_for_cwd(&vault, cwd.as_deref().and_then(|p| p.to_str())) {
            if !allow_write.contains(&context) {
                allow_write.insert(0, context);
            }
        }
    }
    Brain::open(BrainConfig {
        vault,
        db: args.db.clone(),
        allow_write,
        read_only: args.read_only,
    })
}

fn run(args: Args) -> Result<(), String> {
    match args.command.as_str() {
        "serve" => {
            let brain = Arc::new(open(&args)?);
            eprintln!(
                "[{SERVER_NAME}] writable folders: {:?}",
                brain.config().allow_write
            );
            match brain.scan(false) {
                Ok(r) => eprintln!(
                    "[{SERVER_NAME}] indexed {} notes / {} chunks in {} ms (+{} ~{} -{} evicted {})",
                    r.notes, r.chunks, r.millis, r.added, r.updated, r.removed, r.evicted
                ),
                Err(e) => eprintln!("[{SERVER_NAME}] initial scan failed: {e}"),
            }
            let _watcher = spawn_watcher(
                brain.clone(),
                Box::new(|r| {
                    eprintln!(
                        "[{SERVER_NAME}] vault changed: +{} ~{} -{} evicted {} ({} ms)",
                        r.added, r.updated, r.removed, r.evicted, r.millis
                    )
                }),
            )?;
            let stdin = std::io::stdin();
            let mut stdout = std::io::stdout();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                if let Some(response) = handle_mcp_body(&brain, &line) {
                    if writeln!(stdout, "{response}").is_err() || stdout.flush().is_err() {
                        break;
                    }
                }
            }
            Ok(())
        }
        "index" => {
            let brain = open(&args)?;
            let report = brain.scan(args.full)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        "stats" => {
            let brain = open(&args)?;
            let s = brain.stats()?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?
                );
            } else {
                println!("vault:        {}", s.vault);
                println!(
                    "db:           {} ({:.1} MB)",
                    s.db,
                    s.index_bytes as f64 / 1_048_576.0
                );
                println!("notes/chunks: {} / {}", s.notes, s.chunks);
                println!("last scan:    {} ms since epoch", s.last_scan_ms);
                println!(
                    "tokens:       served {} vs whole-file {} ({:.1}% saved)",
                    s.tokens_served, s.tokens_whole_file, s.savings_pct
                );
                for (tool, n) in &s.calls_by_tool {
                    println!("  {tool}: {n}");
                }
            }
            Ok(())
        }
        "search" => {
            if args.rest.is_empty() {
                return Err(format!("search needs a query\n{USAGE}"));
            }
            let brain = open(&args)?;
            let result = brain.search(&SearchQuery {
                query: args.rest.join(" "),
                limit: Some(10),
                ..Default::default()
            })?;
            println!("{} matching sections", result.total);
            for (i, hit) in result.results.iter().enumerate() {
                println!(
                    "{:>2}. {} [{}-{}] score {:.2}\n    {} > {}\n    {}",
                    i + 1,
                    hit.path,
                    hit.lines[0],
                    hit.lines[1],
                    hit.score,
                    hit.title,
                    hit.heading,
                    hit.snippet
                );
            }
            Ok(())
        }
        other => Err(format!("unknown command {other}\n{USAGE}")),
    }
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let args = match parse_args(&argv) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    if let Err(e) = run(args) {
        eprintln!("[{SERVER_NAME}] {e}");
        std::process::exit(1);
    }
}
