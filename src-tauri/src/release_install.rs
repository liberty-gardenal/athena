use std::sync::Mutex;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

const RELEASES_DOWNLOAD_URL: &str = "https://github.com/liberty-gardenal/athena/releases/download";

#[derive(Default)]
pub struct PendingRelease(Mutex<Option<(Update, Vec<u8>)>>);

/// The update the last check found, until it is downloaded.
#[derive(Default)]
pub struct FoundUpdate(Mutex<Option<Update>>);

/// What the app tells about an update; the session it was asked with stays here.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all_fields = "camelCase")]
pub enum ReleaseDownloadEvent {
    Started {
        #[serde(skip_serializing_if = "Option::is_none")]
        content_length: Option<u64>,
    },
    Progress {
        chunk_length: usize,
    },
    Finished,
}

fn is_release_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty() && part.len() <= 5 && part.bytes().all(|byte| byte.is_ascii_digit())
        })
}

fn release_manifest_url(version: &str) -> Result<Url, String> {
    if !is_release_version(version) {
        return Err("invalid_release_version".to_string());
    }
    Url::parse(&format!("{RELEASES_DOWNLOAD_URL}/v{version}/latest.json"))
        .map_err(|error| error.to_string())
}

/// The update endpoint (the Athena sync server) answers only signed-in accounts on its list, so
/// the check carries the Athena session. It is added here: the token never reaches the webview.
fn session_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let mut builder = app.updater_builder();
    if let Some(token) = crate::cloud_sync::session_token(app) {
        builder = builder
            .header("Authorization", format!("Bearer {token}"))
            .map_err(|error| error.to_string())?;
    }
    builder.build().map_err(|error| error.to_string())
}

/// Why the server gave no update: not signed in, not on the list, or updates off there.
async fn refusal(app: &AppHandle) -> Option<&'static str> {
    let token = crate::cloud_sync::session_token(app)?;
    let url = format!(
        "{}/updates/latest.json",
        crate::cloud_sync::sync_server_url()
    );
    let status = reqwest::Client::new()
        .get(url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .ok()?
        .status()
        .as_u16();
    match status {
        401 => Some("update_sign_in"),
        403 => Some("update_not_allowed"),
        503 => Some("update_unavailable"),
        _ => None,
    }
}

#[tauri::command]
pub async fn app_update_check(
    app: AppHandle,
    found: State<'_, FoundUpdate>,
) -> Result<Option<AppUpdateInfo>, String> {
    if crate::cloud_sync::session_token(&app).is_none() {
        return Err("update_sign_in".to_string());
    }
    let checked = session_updater(&app)?.check().await;
    let update = match checked {
        Ok(update) => update,
        Err(tauri_plugin_updater::Error::ReleaseNotFound) => {
            return match refusal(&app).await {
                Some(code) => Err(code.to_string()),
                None => Ok(None),
            }
        }
        Err(error) => return Err(error.to_string()),
    };
    let info = update.as_ref().map(|update| AppUpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|date| date.to_string()),
    });
    *found
        .0
        .lock()
        .map_err(|_| "update_state_poisoned".to_string())? = update;
    Ok(info)
}

/// Downloads the update the last check found; `install_downloaded_release` then installs it.
#[tauri::command]
pub async fn app_update_download(
    found: State<'_, FoundUpdate>,
    pending: State<'_, PendingRelease>,
    on_event: Channel<ReleaseDownloadEvent>,
) -> Result<(), String> {
    let update = found
        .0
        .lock()
        .map_err(|_| "update_state_poisoned".to_string())?
        .take()
        .ok_or_else(|| "no_update_found".to_string())?;
    let progress = on_event.clone();
    let mut started = false;
    let bytes = update
        .download(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = progress.send(ReleaseDownloadEvent::Started { content_length });
                }
                let _ = progress.send(ReleaseDownloadEvent::Progress { chunk_length });
            },
            move || {
                let _ = on_event.send(ReleaseDownloadEvent::Finished);
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    *pending
        .0
        .lock()
        .map_err(|_| "release_state_poisoned".to_string())? = Some((update, bytes));
    Ok(())
}

#[tauri::command]
pub async fn download_release(
    app: AppHandle,
    pending: State<'_, PendingRelease>,
    version: String,
    on_event: Channel<ReleaseDownloadEvent>,
) -> Result<(), String> {
    let endpoint = release_manifest_url(&version)?;
    let wanted = version.clone();
    let update = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|error| error.to_string())?
        .version_comparator(move |current, release| {
            release.version != current && release.version.to_string() == wanted
        })
        .build()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "release_not_installable".to_string())?;

    let progress = on_event.clone();
    let mut started = false;
    let bytes = update
        .download(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = progress.send(ReleaseDownloadEvent::Started { content_length });
                }
                let _ = progress.send(ReleaseDownloadEvent::Progress { chunk_length });
            },
            move || {
                let _ = on_event.send(ReleaseDownloadEvent::Finished);
            },
        )
        .await
        .map_err(|error| error.to_string())?;

    *pending
        .0
        .lock()
        .map_err(|_| "release_state_poisoned".to_string())? = Some((update, bytes));
    Ok(())
}

#[tauri::command]
pub fn install_downloaded_release(pending: State<'_, PendingRelease>) -> Result<(), String> {
    let (update, bytes) = pending
        .0
        .lock()
        .map_err(|_| "release_state_poisoned".to_string())?
        .take()
        .ok_or_else(|| "no_release_downloaded".to_string())?;
    update.install(bytes).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{is_release_version, release_manifest_url, ReleaseDownloadEvent};

    #[test]
    fn only_plain_release_versions_build_a_manifest_url() {
        assert_eq!(
            release_manifest_url("1.6.0").unwrap().as_str(),
            "https://github.com/liberty-gardenal/athena/releases/download/v1.6.0/latest.json"
        );
        for version in [
            "",
            "1.6",
            "1.6.0.1",
            "v1.6.0",
            "1.6.0-beta",
            "1.6.0/../x",
            "1..0",
            "1.6.0?x=1",
            "123456.0.0",
        ] {
            assert!(!is_release_version(version), "{version}");
            assert!(release_manifest_url(version).is_err(), "{version}");
        }
    }

    #[test]
    fn download_events_match_the_updater_plugin_shape() {
        let started = ReleaseDownloadEvent::Started {
            content_length: Some(42),
        };
        let unknown = ReleaseDownloadEvent::Started {
            content_length: None,
        };
        let progress = ReleaseDownloadEvent::Progress { chunk_length: 7 };
        assert_eq!(
            serde_json::to_value(started).unwrap(),
            serde_json::json!({ "event": "Started", "data": { "contentLength": 42 } })
        );
        assert_eq!(
            serde_json::to_value(unknown).unwrap(),
            serde_json::json!({ "event": "Started", "data": {} })
        );
        assert_eq!(
            serde_json::to_value(progress).unwrap(),
            serde_json::json!({ "event": "Progress", "data": { "chunkLength": 7 } })
        );
        assert_eq!(
            serde_json::to_value(ReleaseDownloadEvent::Finished).unwrap(),
            serde_json::json!({ "event": "Finished" })
        );
    }
}
