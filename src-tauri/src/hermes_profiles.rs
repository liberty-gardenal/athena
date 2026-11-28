//! Hermes agents: each Hermes profile is an agent of its own (model, memory, skills, `SOUL.md`
//! personality and history), here or on the server. Listing, creating, describing and deleting
//! them goes through the `hermes profile` CLI and one short shell call each.

use std::io::Write;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::claude_chat::is_hermes_profile;
use crate::cli_resolver;
use crate::hermes_motor::{ensure_ssh_master, ssh_mux_args};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HermesProfile {
    pub name: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub display_name: String,
}

/// Reads every profile without importing Hermes (so it is quick): the main one in `~/.hermes`
/// and each folder of `~/.hermes/profiles`, with the model from `config.yaml` and the
/// description and display name from `profile.yaml`.
const LIST_SCRIPT: &str = r#"
import glob, json, os, re
home = os.path.expanduser('~/.hermes')
def model(d):
    try:
        text = open(os.path.join(d, 'config.yaml'), encoding='utf-8').read()
    except OSError:
        return ''
    m = re.search(r'^model:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]+default:[ \t]*["\']?([^"\'\n]+)', text, re.M)
    return m.group(1).strip() if m else ''
def meta(d):
    out = {}
    try:
        for line in open(os.path.join(d, 'profile.yaml'), encoding='utf-8'):
            m = re.match(r'^(description|display_name):[ \t]*(.*)$', line)
            if m:
                out['displayName' if m.group(1) == 'display_name' else 'description'] = m.group(2).strip().strip('"\'')
    except OSError:
        pass
    return out
found = [dict(name='default', model=model(home), **meta(home))]
for d in sorted(glob.glob(os.path.join(home, 'profiles', '*'))):
    if os.path.isdir(d):
        found.append(dict(name=os.path.basename(d), model=model(d), **meta(d)))
print(json.dumps(found))
"#;

const PATH_PREFIX: &str = "export PATH=\"$HOME/.local/bin:$PATH\";";

fn safe_host(host: Option<String>) -> Result<Option<String>, String> {
    match host.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()) {
        Some(host)
            if !host.starts_with('-')
                && host.len() <= 255
                && host.chars().all(|c| {
                    c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | ':')
                }) =>
        {
            Ok(Some(host))
        }
        Some(_) => Err("invalid SSH host".into()),
        None => Ok(None),
    }
}

/// A named profile that may be changed: valid and never the main one.
fn editable(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name == "default" {
        return Err("the main Hermes agent cannot be changed here".into());
    }
    if !is_hermes_profile(name) {
        return Err("use lowercase letters, digits, - and _ (up to 40)".into());
    }
    Ok(name)
}

/// Runs `script` with `sh` here or over SSH on `host`, `input` on stdin; stdout on success.
fn run(host: &Option<String>, script: &str, input: &str) -> Result<String, String> {
    let mut command = match host {
        Some(host) => {
            ensure_ssh_master(host);
            let ssh =
                cli_resolver::find_windows_cli_launcher("ssh").ok_or("ssh is not installed")?;
            let mut command = Command::new(ssh);
            command.args(ssh_mux_args()).args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=15",
                host,
                script,
            ]);
            command
        }
        None => {
            let mut command = Command::new(cli_resolver::default_shell());
            command.args(["-lc", script]);
            command
        }
    };
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not run the command: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(input.as_bytes())
            .map_err(|e| format!("could not send the input: {e}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("the command failed: {e}"))?;
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr);
        let line = reason
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("the Hermes command failed");
        return Err(line.trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|e| format!("join error: {e}"))?
}

pub fn parse_profiles(text: &str) -> Result<Vec<HermesProfile>, String> {
    let line = text
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('['))
        .ok_or("Hermes did not list its agents")?;
    serde_json::from_str(line).map_err(|e| format!("unexpected agent list: {e}"))
}

/// Every Hermes agent (profile), the main one first.
#[tauri::command]
pub async fn hermes_profiles(host: Option<String>) -> Result<Vec<HermesProfile>, String> {
    let host = safe_host(host)?;
    blocking(move || parse_profiles(&run(&host, "python3 -", LIST_SCRIPT)?)).await
}

/// Creates an agent with the main one's setup (keys, model, skills), its description and, when
/// given, its own instructions (`SOUL.md`).
#[tauri::command]
pub async fn hermes_profile_create(
    host: Option<String>,
    name: String,
    description: String,
    instructions: String,
) -> Result<(), String> {
    let host = safe_host(host)?;
    let name = editable(&name)?.to_string();
    blocking(move || {
        run(
            &host,
            &format!("{PATH_PREFIX} hermes profile create {name} --clone --no-alias"),
            "",
        )?;
        write_details(&host, &name, &description, &instructions)
    })
    .await
}

/// Changes an agent's description and instructions; an empty field is left as it is.
#[tauri::command]
pub async fn hermes_profile_update(
    host: Option<String>,
    name: String,
    description: String,
    instructions: String,
) -> Result<(), String> {
    let host = safe_host(host)?;
    let name = editable(&name)?.to_string();
    blocking(move || write_details(&host, &name, &description, &instructions)).await
}

fn write_details(
    host: &Option<String>,
    name: &str,
    description: &str,
    instructions: &str,
) -> Result<(), String> {
    let description = description.trim();
    if !description.is_empty() {
        // The text arrives on stdin, so no quoting of what the person typed is needed.
        run(
            host,
            &format!("{PATH_PREFIX} hermes profile describe {name} --text \"$(cat)\""),
            description,
        )?;
    }
    let instructions = instructions.trim();
    if !instructions.is_empty() {
        run(
            host,
            &format!(
                "umask 077; d=\"$HOME/.hermes/profiles/{name}\"; test -d \"$d\" && cat > \"$d/SOUL.md.athena\" && mv \"$d/SOUL.md.athena\" \"$d/SOUL.md\""
            ),
            &format!("{instructions}\n"),
        )?;
    }
    Ok(())
}

/// The instructions (`SOUL.md`) of an agent, for editing.
#[tauri::command]
pub async fn hermes_profile_instructions(
    host: Option<String>,
    name: String,
) -> Result<String, String> {
    let host = safe_host(host)?;
    let dir = if name.trim() == "default" {
        "$HOME/.hermes".to_string()
    } else {
        format!("$HOME/.hermes/profiles/{}", editable(&name)?)
    };
    blocking(move || {
        run(
            &host,
            &format!("cat \"{dir}/SOUL.md\" 2>/dev/null || true"),
            "",
        )
    })
    .await
}

/// Deletes an agent with its memory and history. The main one cannot be deleted.
#[tauri::command]
pub async fn hermes_profile_delete(host: Option<String>, name: String) -> Result<(), String> {
    let host = safe_host(host)?;
    let name = editable(&name)?.to_string();
    blocking(move || {
        run(
            &host,
            &format!("{PATH_PREFIX} hermes profile delete {name} --yes"),
            "",
        )
        .map(|_| ())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_agent_list_after_any_noise() {
        let text = "warning: something\n[{\"name\":\"default\",\"model\":\"anthropic/claude-opus-4.6\"},{\"name\":\"pesquisa\",\"model\":\"\",\"description\":\"Busca na web\",\"displayName\":\"Pesquisador\"}]\n";
        let list = parse_profiles(text).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "default");
        assert_eq!(list[1].display_name, "Pesquisador");
        assert_eq!(list[1].description, "Busca na web");
    }

    #[test]
    fn only_named_valid_profiles_can_change() {
        assert!(editable("default").is_err());
        assert!(editable("Pesquisa").is_err());
        assert!(editable("a b").is_err());
        assert!(editable("-p").is_err());
        assert!(editable("x;rm -rf /").is_err());
        assert_eq!(editable(" pesquisa-2 ").unwrap(), "pesquisa-2");
    }

    #[test]
    fn rejects_a_host_that_looks_like_an_option() {
        assert!(safe_host(Some("-oProxyCommand=x".into())).is_err());
        assert_eq!(
            safe_host(Some(" vps-neki ".into())).unwrap().as_deref(),
            Some("vps-neki")
        );
        assert_eq!(safe_host(None).unwrap(), None);
    }
}
