//! GitHub repositories for the new-project flow: list the person's repositories, create one, and
//! link a local folder to a repository. Talks to GitHub through the `gh` CLI, the same way the
//! pull-request sidebar does, so Athena never stores a GitHub token of its own.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::{cli_resolver, git_control};

const REPO_LIST_LIMIT: &str = "200";
const ORG_REPO_LIST_LIMIT: &str = "100";
const MAX_ORGS: usize = 10;
const REPO_FIELDS: &str = "name,nameWithOwner,url,isPrivate,description,updatedAt";

/// Files that must never be pushed by accident. A first commit stops when one would be included.
const SECRET_NAMES: &[&str] = &[
    ".env",
    ".npmrc",
    ".pypirc",
    "credentials.json",
    "service-account.json",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
];
const SECRET_SUFFIXES: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepo {
    pub name: String,
    pub name_with_owner: String,
    pub url: String,
    pub is_private: bool,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubAccount {
    pub installed: bool,
    pub authenticated: bool,
    pub login: Option<String>,
    /// Organisations the person can create repositories in, besides their own account.
    pub orgs: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LinkOutcome {
    pub initialized: bool,
    pub committed: bool,
    pub pushed: bool,
    /// Secret-looking files that would have been committed; when present nothing was committed.
    pub blocked_files: Vec<String>,
    pub message: Option<String>,
}

fn gh_program() -> Option<PathBuf> {
    cli_resolver::find_windows_cli_launcher("gh")
}

fn gh(args: &[&str]) -> Result<String, String> {
    let program = gh_program().ok_or_else(|| "gh_not_found".to_string())?;
    let mut command = Command::new(program);
    command
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1");
    git_control::hide_console(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("gh_exec_failed:{error}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if stderr.contains("gh auth login") || stderr.contains("not logged") {
        return Err("gh_not_authenticated".to_string());
    }
    Err(format!("gh_failed:{stderr}"))
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut command = git_control::git_process(&dir.to_string_lossy(), args);
    command.current_dir(dir).env("GIT_TERMINAL_PROMPT", "0");
    git_control::hide_console(&mut command);
    let output = command.output().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "git_not_found".to_string()
        } else {
            format!("git_exec_failed:{error}")
        }
    })?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(format!(
            "git_failed:{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// GitHub's own rule for repository names, minus the reserved `.` and `..`.
pub fn is_valid_repo_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn is_valid_owner(owner: &str) -> bool {
    !owner.is_empty()
        && owner.len() <= 39
        && !owner.starts_with('-')
        && owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Only GitHub https remotes are linked; anything else is refused before git sees it.
pub fn is_github_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://github.com/") else {
        return false;
    };
    let rest = rest.trim_end_matches('/').trim_end_matches(".git");
    let mut parts = rest.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(owner), Some(repo), None) if is_valid_owner(owner) && is_valid_repo_name(repo)
    )
}

pub fn is_secret_path(path: &str) -> bool {
    let name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    if SECRET_NAMES.contains(&name.as_str()) {
        return true;
    }
    // `.env.local`, `.env.production`; but `.env.example` is meant to be shared.
    if name.starts_with(".env.") && !name.ends_with(".example") && !name.ends_with(".sample") {
        return true;
    }
    SECRET_SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
}

/// Secret-looking paths in `git add -A --dry-run` output (`add 'path'` per line).
pub fn blocked_paths(dry_run: &str) -> Vec<String> {
    dry_run
        .lines()
        .filter_map(|line| {
            line.strip_prefix("add '")
                .and_then(|l| l.strip_suffix('\''))
        })
        .filter(|path| is_secret_path(path))
        .map(str::to_string)
        .collect()
}

fn parse_repos(raw: &str) -> Vec<GithubRepo> {
    serde_json::from_str::<Vec<GithubRepo>>(raw).unwrap_or_default()
}

#[tauri::command]
pub async fn github_account() -> GithubAccount {
    tokio::task::spawn_blocking(|| {
        if gh_program().is_none() {
            return GithubAccount {
                installed: false,
                authenticated: false,
                login: None,
                orgs: Vec::new(),
            };
        }
        let login = gh(&["api", "user", "--jq", ".login"]).ok();
        let orgs = if login.is_some() {
            gh(&["api", "user/orgs", "--jq", ".[].login"])
                .map(|raw| {
                    raw.lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .take(MAX_ORGS)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        GithubAccount {
            installed: true,
            authenticated: login.is_some(),
            login,
            orgs,
        }
    })
    .await
    .unwrap_or(GithubAccount {
        installed: false,
        authenticated: false,
        login: None,
        orgs: Vec::new(),
    })
}

/// The person's repositories and those of their organisations, most recently updated first.
#[tauri::command]
pub async fn github_repo_list() -> Result<Vec<GithubRepo>, String> {
    tokio::task::spawn_blocking(|| {
        let mut repos = parse_repos(&gh(&[
            "repo",
            "list",
            "--limit",
            REPO_LIST_LIMIT,
            "--json",
            REPO_FIELDS,
        ])?);
        if let Ok(orgs) = gh(&["api", "user/orgs", "--jq", ".[].login"]) {
            for org in orgs
                .lines()
                .map(str::trim)
                .filter(|o| is_valid_owner(o))
                .take(MAX_ORGS)
            {
                if let Ok(raw) = gh(&[
                    "repo",
                    "list",
                    org,
                    "--limit",
                    ORG_REPO_LIST_LIMIT,
                    "--json",
                    REPO_FIELDS,
                ]) {
                    repos.extend(parse_repos(&raw));
                }
            }
        }
        repos.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        repos.dedup_by(|a, b| a.name_with_owner == b.name_with_owner);
        Ok(repos)
    })
    .await
    .map_err(|error| format!("github_repo_list: {error}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRepoArgs {
    name: String,
    owner: Option<String>,
    private: bool,
    description: Option<String>,
}

/// Creates an empty repository on GitHub and returns it.
#[tauri::command]
pub async fn github_repo_create(args: CreateRepoArgs) -> Result<GithubRepo, String> {
    tokio::task::spawn_blocking(move || {
        let name = args.name.trim().to_string();
        if !is_valid_repo_name(&name) {
            return Err("invalid_repo_name".to_string());
        }
        let full = match args
            .owner
            .as_deref()
            .map(str::trim)
            .filter(|o| !o.is_empty())
        {
            Some(owner) if is_valid_owner(owner) => format!("{owner}/{name}"),
            Some(_) => return Err("invalid_owner".to_string()),
            None => name.clone(),
        };
        let visibility = if args.private {
            "--private"
        } else {
            "--public"
        };
        let description = args
            .description
            .map(|d| d.trim().chars().take(350).collect::<String>())
            .filter(|d| !d.is_empty());
        let mut cmd: Vec<&str> = vec!["repo", "create", &full, visibility];
        if let Some(description) = description.as_deref() {
            cmd.extend(["--description", description]);
        }
        gh(&cmd).map_err(|error| {
            if error.contains("Name already exists") {
                "repo_exists".to_string()
            } else {
                error
            }
        })?;
        let raw = gh(&["repo", "view", &full, "--json", REPO_FIELDS])?;
        serde_json::from_str::<GithubRepo>(&raw).map_err(|e| format!("gh_parse:{e}"))
    })
    .await
    .map_err(|error| format!("github_repo_create: {error}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkArgs {
    folder: String,
    url: String,
    first_commit: bool,
    message: Option<String>,
}

fn link_inner(args: LinkArgs) -> Result<LinkOutcome, String> {
    let url = args.url.trim().trim_end_matches('/').to_string();
    if !is_github_url(&url) {
        return Err("invalid_repo_url".to_string());
    }
    let dir = PathBuf::from(args.folder.trim());
    if !dir.is_dir() {
        return Err("folder_not_found".to_string());
    }
    let mut outcome = LinkOutcome::default();

    if !dir.join(".git").exists() {
        git(&dir, &["init", "-b", "main"])?;
        outcome.initialized = true;
    }
    let remote = format!("{}.git", url.trim_end_matches(".git"));
    if git(&dir, &["remote", "get-url", "origin"]).is_ok() {
        git(&dir, &["remote", "set-url", "origin", &remote])?;
    } else {
        git(&dir, &["remote", "add", "origin", &remote])?;
    }
    if !args.first_commit {
        return Ok(outcome);
    }

    // What `git add -A` would take, after .gitignore. Stop before staging anything secret.
    let would_add = git(&dir, &["add", "-A", "--dry-run"])?;
    let blocked = blocked_paths(&would_add);
    if !blocked.is_empty() {
        outcome.blocked_files = blocked;
        return Ok(outcome);
    }

    git(&dir, &["add", "-A"])?;
    let message = args
        .message
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| "Initial commit".to_string());
    match git(&dir, &["commit", "-m", &message]) {
        Ok(_) => outcome.committed = true,
        Err(error) if error.contains("nothing to commit") => {}
        Err(error) => return Err(error),
    }
    if git(&dir, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        git(&dir, &["push", "-u", "origin", "HEAD"])?;
        outcome.pushed = true;
    }
    outcome.message = Some(message);
    Ok(outcome)
}

/// Points a local folder at a GitHub repository: `git init` when needed, sets `origin`, and
/// optionally makes the first commit and pushes it.
#[tauri::command]
pub async fn github_link_folder(args: LinkArgs) -> Result<LinkOutcome, String> {
    tokio::task::spawn_blocking(move || link_inner(args))
        .await
        .map_err(|error| format!("github_link_folder: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_names_follow_github_rules() {
        assert!(is_valid_repo_name("website-xandy"));
        assert!(is_valid_repo_name("my.site_v2"));
        assert!(!is_valid_repo_name("has space"));
        assert!(!is_valid_repo_name(".."));
        assert!(!is_valid_repo_name("a/b"));
        assert!(!is_valid_repo_name(""));
    }

    #[test]
    fn only_github_https_urls_are_linked() {
        assert!(is_github_url("https://github.com/liberty-gardenal/athena"));
        assert!(is_github_url(
            "https://github.com/liberty-gardenal/athena.git"
        ));
        assert!(!is_github_url("https://github.com/liberty-gardenal"));
        assert!(!is_github_url("https://evil.com/a/b"));
        assert!(!is_github_url("https://github.com/a/b/c"));
        assert!(!is_github_url("https://github.com/-a/b;rm"));
    }

    #[test]
    fn secret_looking_files_are_recognised() {
        for path in [
            ".env",
            "app/.env.local",
            "certs/server.pem",
            "id_rsa",
            "credentials.json",
        ] {
            assert!(is_secret_path(path), "{path}");
        }
        for path in [".env.example", "src/env.ts", "README.md", "keys.md"] {
            assert!(!is_secret_path(path), "{path}");
        }
    }

    #[test]
    fn a_dry_run_with_a_secret_blocks_the_first_commit() {
        let dry_run = "add '.env'\nadd 'index.html'\nadd 'certs/dev.pem'\nadd '.env.example'";
        assert_eq!(blocked_paths(dry_run), vec![".env", "certs/dev.pem"]);
        assert!(blocked_paths("add 'index.html'").is_empty());
    }

    #[test]
    fn linking_initialises_the_folder_and_points_origin_at_the_repo() {
        let dir = std::env::temp_dir().join(format!("athena-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<h1>hi</h1>").unwrap();

        let link = |url: &str| {
            link_inner(LinkArgs {
                folder: dir.to_string_lossy().to_string(),
                url: url.into(),
                first_commit: false,
                message: None,
            })
        };
        assert!(
            link("https://github.com/liberty-gardenal/example")
                .unwrap()
                .initialized
        );
        assert_eq!(
            git(&dir, &["remote", "get-url", "origin"]).unwrap(),
            "https://github.com/liberty-gardenal/example.git"
        );
        // Linking again moves origin instead of failing on an existing remote.
        assert!(
            !link("https://github.com/liberty-gardenal/other")
                .unwrap()
                .initialized
        );
        assert_eq!(
            git(&dir, &["remote", "get-url", "origin"]).unwrap(),
            "https://github.com/liberty-gardenal/other.git"
        );
        assert!(link("https://gitlab.com/a/b").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
