//! The desktop side of the remote relay on the sync server. When turned on, Athena opens one
//! WebSocket out to `<server>/relay`, signed in with the account's session token, and passes
//! messages between the webview (which publishes the chats) and the paired phones. Nothing on this
//! machine listens for connections.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::cloud_sync;

const EVENT_MESSAGE: &str = "cloud-relay://message";
const EVENT_STATUS: &str = "cloud-relay://status";
/// Larger messages are dropped; a chat snapshot is trimmed well below this by the webview.
const MAX_MESSAGE: usize = 240 * 1024;

#[derive(Default)]
pub struct CloudRelay {
    outbox: Mutex<Option<mpsc::UnboundedSender<String>>>,
    running: AtomicBool,
    connected: AtomicBool,
}

impl CloudRelay {
    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        if let Ok(mut outbox) = self.outbox.lock() {
            *outbox = None;
        }
    }
}

fn relay_url() -> String {
    let base = cloud_sync::sync_server_url();
    let base = base
        .strip_prefix("https://")
        .map(|rest| format!("wss://{rest}"))
        .or_else(|| {
            base.strip_prefix("http://")
                .map(|rest| format!("ws://{rest}"))
        })
        .unwrap_or(base);
    format!("{base}/relay")
}

fn status(app: &AppHandle, connected: bool, error: Option<&str>) {
    let _ = app.emit(
        EVENT_STATUS,
        json!({ "connected": connected, "error": error }),
    );
}

/// Connects and keeps reconnecting while the relay is on.
async fn run(app: AppHandle, mut outbox: mpsc::UnboundedReceiver<String>) {
    use tauri::Manager;
    let mut delay = Duration::from_secs(1);
    loop {
        let relay = app.state::<CloudRelay>();
        if !relay.running.load(Ordering::SeqCst) {
            break;
        }
        let Some(token) = cloud_sync::session_token(&app) else {
            status(&app, false, Some("not_signed_in"));
            relay.running.store(false, Ordering::SeqCst);
            break;
        };
        match tokio_tungstenite::connect_async(relay_url()).await {
            Ok((socket, _)) => {
                let (mut write, mut read) = socket.split();
                let name = hostname();
                let hello =
                    json!({ "type": "hello", "role": "desktop", "token": token, "name": name });
                if write
                    .send(Message::Text(hello.to_string().into()))
                    .await
                    .is_err()
                {
                    continue;
                }
                delay = Duration::from_secs(1);
                let mut ping = tokio::time::interval(Duration::from_secs(25));
                loop {
                    tokio::select! {
                        incoming = read.next() => match incoming {
                            Some(Ok(Message::Text(text))) => {
                                let text = text.to_string();
                                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                                    match value.get("type").and_then(Value::as_str) {
                                        Some("welcome") => {
                                            relay.connected.store(true, Ordering::SeqCst);
                                            status(&app, true, None);
                                        }
                                        Some("error") if value.get("error").and_then(Value::as_str) == Some("unauthorized") => {
                                            status(&app, false, Some("session_expired"));
                                            relay.running.store(false, Ordering::SeqCst);
                                        }
                                        _ => {}
                                    }
                                }
                                let _ = app.emit(EVENT_MESSAGE, text);
                            }
                            Some(Ok(Message::Ping(payload))) => {
                                let _ = write.send(Message::Pong(payload)).await;
                            }
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            Some(Ok(_)) => {}
                        },
                        outgoing = outbox.recv() => match outgoing {
                            Some(text) => {
                                if write.send(Message::Text(text.into())).await.is_err() {
                                    break;
                                }
                            }
                            None => {
                                let _ = write.send(Message::Close(None)).await;
                                relay.connected.store(false, Ordering::SeqCst);
                                status(&app, false, None);
                                return;
                            }
                        },
                        _ = ping.tick() => {
                            if write.send(Message::Ping(Vec::new().into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    if !relay.running.load(Ordering::SeqCst) {
                        let _ = write.send(Message::Close(None)).await;
                        break;
                    }
                }
                relay.connected.store(false, Ordering::SeqCst);
                status(&app, false, None);
            }
            Err(error) => status(&app, false, Some(&error.to_string())),
        }
        if !relay.running.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(30));
    }
}

fn hostname() -> String {
    std::process::Command::new("hostname")
        .output()
        .ok()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Athena".to_string())
}

#[tauri::command]
pub fn cloud_relay_start(app: AppHandle, relay: State<'_, CloudRelay>) -> Result<(), String> {
    if cloud_sync::session_token(&app).is_none() {
        return Err("not_signed_in".into());
    }
    if relay.running.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let (sender, receiver) = mpsc::unbounded_channel();
    *relay.outbox.lock().map_err(|_| "lock")? = Some(sender);
    tauri::async_runtime::spawn(run(app, receiver));
    Ok(())
}

#[tauri::command]
pub fn cloud_relay_stop(relay: State<'_, CloudRelay>) {
    relay.stop();
}

/// Sends one message to the paired phones (the webview's chat list or a chat snapshot).
#[tauri::command]
pub fn cloud_relay_send(relay: State<'_, CloudRelay>, message: String) -> Result<(), String> {
    if message.len() > MAX_MESSAGE {
        return Err("message too large".into());
    }
    serde_json::from_str::<Value>(&message).map_err(|_| "not JSON")?;
    let outbox = relay.outbox.lock().map_err(|_| "lock")?;
    let sender = outbox.as_ref().ok_or("relay is off")?;
    sender.send(message).map_err(|_| "relay is off".into())
}

#[tauri::command]
pub fn cloud_relay_connected(relay: State<'_, CloudRelay>) -> bool {
    relay.connected.load(Ordering::SeqCst)
}

/// A single-use pairing link (valid two minutes on the server) with its QR code as SVG.
#[tauri::command]
pub async fn cloud_relay_pairing(app: AppHandle) -> Result<Value, String> {
    let mut pairing = cloud_sync::authorized_post(&app, "/relay/pairing").await?;
    let url = pairing
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("the server sent no pairing link".into());
    }
    let svg = qrcode::QrCode::new(url.as_bytes())
        .map_err(|e| format!("qr: {e}"))?
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .build();
    pairing["qrSvg"] = Value::String(svg);
    // The code is inside the link; the webview needs only the link and the picture.
    if let Some(object) = pairing.as_object_mut() {
        object.remove("code");
    }
    Ok(pairing)
}

#[cfg(test)]
mod tests {
    #[test]
    fn relay_url_uses_websocket_scheme() {
        let url = super::relay_url();
        assert!(
            url.starts_with("wss://") || url.starts_with("ws://"),
            "{url}"
        );
        assert!(url.ends_with("/relay"));
    }
}
