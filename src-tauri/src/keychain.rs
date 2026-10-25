//! Reads secrets other CLIs keep in the OS keychain (Claude Code, Antigravity's `agy`).

/// The secret stored under `service`/`account`, if any.
///
/// On macOS this goes through `/usr/bin/security`, the same tool Claude Code and `agy` (via
/// go-keyring) write their items with, so those items already trust it and macOS asks nothing.
/// Reading in-process instead makes macOS ask for Athena itself, and an unsigned or rebuilt
/// Athena never keeps an "Always Allow".
pub fn read_generic(service: &str, account: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        read_with_security_tool(service, account)
    }
    #[cfg(not(target_os = "macos"))]
    {
        keyring::Entry::new(service, account)
            .ok()?
            .get_password()
            .ok()
            .filter(|secret| !secret.is_empty())
    }
}

#[cfg(target_os = "macos")]
fn read_with_security_tool(service: &str, account: &str) -> Option<String> {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let mut child = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // A locked keychain shows its unlock prompt; do not hold a usage poll on it forever.
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    if !output.status.success() {
        return None;
    }
    let secret = String::from_utf8(output.stdout).ok()?;
    let secret = secret.strip_suffix('\n').unwrap_or(&secret).to_string();
    (!secret.is_empty()).then_some(secret)
}

#[cfg(test)]
mod tests {
    #[test]
    fn missing_items_read_as_none() {
        assert_eq!(
            super::read_generic("athena-test-missing-service", "nobody"),
            None
        );
    }
}
