//! Standalone stdio MCP server that lets an agent see the screen: list the displays and windows,
//! then capture a display, a window of any app (Athena itself included) or a region of either.
//!
//! The image goes back to the agent downscaled (it pays tokens by pixel) and the full-resolution
//! PNG is saved under the app data folder, so the person can open it later. Nothing leaves the
//! machine except the image the agent asked for. Logs go to stderr only; stdout carries JSON-RPC.
//!
//! Usage:
//!   athena-screen serve
//!   athena-screen list
//!   athena-screen capture [--app <name>] [--title <text>] [--window <id>] [--monitor <id>] [--out <path>]

use std::io::{BufRead, Write};
use std::path::PathBuf;

use base64::Engine;
use image::{DynamicImage, RgbaImage};
use serde_json::{json, Value};

const SERVER_NAME: &str = "athena-screen";
const PROTOCOL_VERSION: &str = "2025-06-18";
const DEFAULT_MAX_PX: u32 = 1280;
const MIN_MAX_PX: u32 = 256;
const MAX_MAX_PX: u32 = 2560;
const JPEG_QUALITY: u8 = 80;
/// Captures kept on disk; older ones are removed after each new one.
const KEEP_CAPTURES: usize = 300;
/// Windows smaller than this on either side are menus, tooltips and status items.
const MIN_WINDOW_SIDE: u32 = 40;

const INSTRUCTIONS: &str = "Screen capture for this computer. screen_list shows the displays and \
the open windows (app, title, id). screen_capture returns an image of one window (by app and/or \
title, or by id), a display, or a region of either, so you can check what an app, a page or your \
own change actually looks like. Prefer one window or a region over the whole display, and do not \
capture again when nothing changed: every image costs tokens.";

// ------------------------------------------------------------------ pure helpers (tested)

#[derive(Clone, Debug, PartialEq)]
struct WindowInfo {
    id: u32,
    app: String,
    title: String,
    width: u32,
    height: u32,
    minimized: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The size an image is sent at: its long side at most `max_px`, never upscaled.
fn fit(width: u32, height: u32, max_px: u32) -> (u32, u32) {
    let long = width.max(height);
    if long <= max_px || long == 0 {
        return (width, height);
    }
    let scale = max_px as f64 / long as f64;
    (
        ((width as f64 * scale).round() as u32).max(1),
        ((height as f64 * scale).round() as u32).max(1),
    )
}

/// A region given in the target's points as a pixel rectangle of its image, clamped inside it.
/// `scale` is image pixels per point (2 on a Retina display). None when nothing is left.
fn region_pixels(
    region: Region,
    scale: f64,
    image_w: u32,
    image_h: u32,
) -> Option<(u32, u32, u32, u32)> {
    if region.width <= 0.0 || region.height <= 0.0 || scale <= 0.0 {
        return None;
    }
    let x0 = (region.x * scale).round().max(0.0) as u32;
    let y0 = (region.y * scale).round().max(0.0) as u32;
    let x1 = (((region.x + region.width) * scale).round().max(0.0) as u32).min(image_w);
    let y1 = (((region.y + region.height) * scale).round().max(0.0) as u32).min(image_h);
    (x1 > x0 && y1 > y0).then(|| (x0, y0, x1 - x0, y1 - y0))
}

/// The window a request names: the exact id, or else the largest visible window whose app and
/// title contain the given text (case-insensitive).
fn pick_window<'a>(
    windows: &'a [WindowInfo],
    id: Option<u32>,
    app: Option<&str>,
    title: Option<&str>,
) -> Option<&'a WindowInfo> {
    if let Some(id) = id {
        return windows.iter().find(|w| w.id == id);
    }
    let app = app.map(str::to_lowercase).filter(|s| !s.trim().is_empty());
    let title = title
        .map(str::to_lowercase)
        .filter(|s| !s.trim().is_empty());
    if app.is_none() && title.is_none() {
        return None;
    }
    windows
        .iter()
        .filter(|w| !w.minimized && w.width >= MIN_WINDOW_SIDE && w.height >= MIN_WINDOW_SIDE)
        .filter(|w| {
            app.as_ref()
                .is_none_or(|a| w.app.to_lowercase().contains(a.as_str()))
        })
        .filter(|w| {
            title
                .as_ref()
                .is_none_or(|t| w.title.to_lowercase().contains(t.as_str()))
        })
        .max_by_key(|w| u64::from(w.width) * u64::from(w.height))
}

/// A file-name-safe tag for what was captured.
fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 40 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "capture".to_string()
    } else {
        out
    }
}

fn parse_region(value: Option<&Value>) -> Option<Region> {
    let v = value?.as_object()?;
    let num = |key: &str| v.get(key).and_then(Value::as_f64);
    Some(Region {
        x: num("x").unwrap_or(0.0),
        y: num("y").unwrap_or(0.0),
        width: num("width")?,
        height: num("height")?,
    })
}

// ------------------------------------------------------------------ capture

fn captures_dir() -> PathBuf {
    dirs_next::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("com.libertygardenal.athena")
        .join("captures")
}

/// Saves the full-resolution capture and keeps only the newest `KEEP_CAPTURES` files.
fn save_capture(image: &RgbaImage, tag: &str, out: Option<PathBuf>) -> Result<PathBuf, String> {
    let path = match out {
        Some(path) => path,
        None => {
            let dir = captures_dir();
            std::fs::create_dir_all(&dir).map_err(|e| format!("capture folder: {e}"))?;
            let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f");
            dir.join(format!("{stamp}-{}.png", slug(tag)))
        }
    };
    image
        .save_with_format(&path, image::ImageFormat::Png)
        .map_err(|e| format!("save {}: {e}", path.display()))?;
    if let Some(dir) = path.parent().filter(|dir| *dir == captures_dir()) {
        prune(dir);
    }
    Ok(path)
}

fn prune(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "png"))
        .collect();
    if files.len() <= KEEP_CAPTURES {
        return;
    }
    // Names start with the timestamp, so the name order is the age order.
    files.sort();
    for old in &files[..files.len() - KEEP_CAPTURES] {
        let _ = std::fs::remove_file(old);
    }
}

/// The image as the agent receives it: downscaled, JPEG unless PNG was asked for.
fn encode_for_agent(
    image: &RgbaImage,
    max_px: u32,
    png: bool,
) -> Result<(String, String, u32, u32), String> {
    let (w, h) = fit(image.width(), image.height(), max_px);
    let scaled = if (w, h) == (image.width(), image.height()) {
        DynamicImage::ImageRgba8(image.clone())
    } else {
        DynamicImage::ImageRgba8(image::imageops::resize(
            image,
            w,
            h,
            image::imageops::FilterType::Triangle,
        ))
    };
    let mut bytes = Vec::new();
    let mime = if png {
        scaled
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .map_err(|e| e.to_string())?;
        "image/png"
    } else {
        let rgb = scaled.to_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, JPEG_QUALITY)
            .encode_image(&rgb)
            .map_err(|e| e.to_string())?;
        "image/jpeg"
    };
    Ok((
        base64::engine::general_purpose::STANDARD.encode(bytes),
        mime.to_string(),
        w,
        h,
    ))
}

#[cfg(target_os = "macos")]
mod permission {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    /// Whether this process may read other apps' windows. The first refusal asks macOS to show
    /// its prompt for the app that started the session (Athena, VS Code, Terminal…).
    pub fn ensure() -> Result<(), String> {
        // SAFETY: both are plain CoreGraphics calls without arguments (macOS 10.15+).
        if unsafe { CGPreflightScreenCaptureAccess() } {
            return Ok(());
        }
        unsafe { CGRequestScreenCaptureAccess() };
        Err(
            "screen_permission_missing: macOS has not allowed Screen Recording for the app that \
started this session (Athena, VS Code, Terminal…). Turn it on in System Settings → Privacy & \
Security → Screen Recording, then quit and reopen that app."
                .to_string(),
        )
    }
}

#[cfg(target_os = "windows")]
mod permission {
    pub fn ensure() -> Result<(), String> {
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod platform {
    use super::{RgbaImage, WindowInfo};
    use xcap::{Monitor, Window};

    pub struct MonitorInfo {
        pub id: u32,
        pub name: String,
        pub x: i32,
        pub y: i32,
        pub width: u32,
        pub height: u32,
        pub scale: f32,
        pub primary: bool,
    }

    fn err(e: xcap::XCapError) -> String {
        e.to_string()
    }

    pub fn monitors() -> Result<Vec<MonitorInfo>, String> {
        Ok(Monitor::all()
            .map_err(err)?
            .iter()
            .map(|m| MonitorInfo {
                id: m.id().unwrap_or_default(),
                name: m.friendly_name().or_else(|_| m.name()).unwrap_or_default(),
                x: m.x().unwrap_or_default(),
                y: m.y().unwrap_or_default(),
                width: m.width().unwrap_or_default(),
                height: m.height().unwrap_or_default(),
                scale: m.scale_factor().unwrap_or(1.0),
                primary: m.is_primary().unwrap_or(false),
            })
            .collect())
    }

    pub fn windows() -> Result<Vec<WindowInfo>, String> {
        Ok(Window::all()
            .map_err(err)?
            .iter()
            .map(|w| WindowInfo {
                id: w.id().unwrap_or_default(),
                app: w.app_name().unwrap_or_default(),
                title: w.title().unwrap_or_default(),
                width: w.width().unwrap_or_default(),
                height: w.height().unwrap_or_default(),
                minimized: w.is_minimized().unwrap_or(false),
            })
            .collect())
    }

    /// The monitor's image and its points-to-pixels scale.
    pub fn capture_monitor(id: Option<u32>) -> Result<(RgbaImage, String, f64), String> {
        let all = Monitor::all().map_err(err)?;
        if all.is_empty() {
            return Err(
                "no_display: no screen is on (asleep or locked); window images come out \
blank too until it wakes"
                    .to_string(),
            );
        }
        let monitor = match id {
            Some(id) => all.into_iter().find(|m| m.id().ok() == Some(id)),
            None => {
                let mut all = all;
                let primary = all.iter().position(|m| m.is_primary().unwrap_or(false));
                primary
                    .map(|i| all.swap_remove(i))
                    .or_else(|| all.into_iter().next())
            }
        }
        .ok_or_else(|| "monitor_not_found: call screen_list for the ids".to_string())?;
        let image = monitor.capture_image().map_err(err)?;
        let points = monitor.width().unwrap_or(image.width()).max(1);
        let name = monitor
            .friendly_name()
            .or_else(|_| monitor.name())
            .unwrap_or_default();
        Ok((
            image.clone(),
            name,
            f64::from(image.width()) / f64::from(points),
        ))
    }

    pub fn capture_window(id: u32) -> Result<(RgbaImage, f64), String> {
        let window = Window::all()
            .map_err(err)?
            .into_iter()
            .find(|w| w.id().ok() == Some(id))
            .ok_or_else(|| "window_not_found: it may have closed; call screen_list".to_string())?;
        let image = window.capture_image().map_err(err)?;
        let points = window.width().unwrap_or(image.width()).max(1);
        Ok((image.clone(), f64::from(image.width()) / f64::from(points)))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::{RgbaImage, WindowInfo};

    pub struct MonitorInfo {
        pub id: u32,
        pub name: String,
        pub x: i32,
        pub y: i32,
        pub width: u32,
        pub height: u32,
        pub scale: f32,
        pub primary: bool,
    }

    const UNSUPPORTED: &str =
        "screen_unsupported: screen capture is available on macOS and Windows";

    pub fn monitors() -> Result<Vec<MonitorInfo>, String> {
        Err(UNSUPPORTED.to_string())
    }
    pub fn windows() -> Result<Vec<WindowInfo>, String> {
        Err(UNSUPPORTED.to_string())
    }
    pub fn capture_monitor(_id: Option<u32>) -> Result<(RgbaImage, String, f64), String> {
        Err(UNSUPPORTED.to_string())
    }
    pub fn capture_window(_id: u32) -> Result<(RgbaImage, f64), String> {
        Err(UNSUPPORTED.to_string())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod permission {
    pub fn ensure() -> Result<(), String> {
        Ok(())
    }
}

fn list_value() -> Result<Value, String> {
    permission::ensure()?;
    let monitors: Vec<Value> = platform::monitors()?
        .into_iter()
        .map(|m| {
            json!({
                "id": m.id, "name": m.name, "x": m.x, "y": m.y,
                "width": m.width, "height": m.height, "scale": m.scale, "primary": m.primary,
            })
        })
        .collect();
    let windows: Vec<Value> = platform::windows()?
        .into_iter()
        .filter(|w| w.width >= MIN_WINDOW_SIDE && w.height >= MIN_WINDOW_SIDE)
        .map(|w| {
            json!({
                "id": w.id, "app": w.app, "title": w.title,
                "width": w.width, "height": w.height, "minimized": w.minimized,
            })
        })
        .collect();
    Ok(json!({ "monitors": monitors, "windows": windows }))
}

struct Capture {
    image: RgbaImage,
    label: String,
}

fn capture(args: &Value) -> Result<Capture, String> {
    permission::ensure()?;
    let window_id = args
        .get("window_id")
        .and_then(Value::as_u64)
        .map(|id| id as u32);
    let app = args.get("app").and_then(Value::as_str);
    let title = args.get("title").and_then(Value::as_str);
    let (image, label, scale) = if window_id.is_some() || app.is_some() || title.is_some() {
        let windows = platform::windows()?;
        let window = pick_window(&windows, window_id, app, title).ok_or_else(|| {
            "window_not_found: no visible window matches; call screen_list".to_string()
        })?;
        let (image, scale) = platform::capture_window(window.id)?;
        let label = if window.title.is_empty() {
            window.app.clone()
        } else {
            format!("{} — {}", window.app, window.title)
        };
        (image, label, scale)
    } else {
        let monitor_id = args
            .get("monitor_id")
            .and_then(Value::as_u64)
            .map(|id| id as u32);
        let (image, name, scale) = platform::capture_monitor(monitor_id)?;
        (image, format!("display {name}"), scale)
    };
    let image = match parse_region(args.get("region")) {
        Some(region) => {
            let (x, y, w, h) = region_pixels(region, scale, image.width(), image.height())
                .ok_or_else(|| {
                    "region_outside: the region does not overlap the capture".to_string()
                })?;
            image::imageops::crop_imm(&image, x, y, w, h).to_image()
        }
        None => image,
    };
    Ok(Capture { image, label })
}

// ------------------------------------------------------------------ MCP

fn tool_schemas() -> Value {
    json!([
        {
            "name": "screen_list",
            "description": "Displays (id, size, scale) and open windows (id, app, title, size, minimized) on this computer.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "screen_capture",
            "description": "Capture a window (by app and/or title, or window_id), a display (monitor_id, default the main one) or a region of either, and return it as an image. The full-resolution PNG is saved and its path returned.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "app": { "type": "string", "description": "App name, case-insensitive substring, e.g. 'Athena', 'Safari', 'Finder'." },
                    "title": { "type": "string", "description": "Window title substring." },
                    "window_id": { "type": "integer", "description": "Exact window id from screen_list." },
                    "monitor_id": { "type": "integer", "description": "Display id from screen_list; used when no window is named." },
                    "region": {
                        "type": "object",
                        "description": "Part of the window or display, in points from its top-left corner.",
                        "properties": {
                            "x": { "type": "number" }, "y": { "type": "number" },
                            "width": { "type": "number" }, "height": { "type": "number" }
                        },
                        "required": ["width", "height"]
                    },
                    "max_px": { "type": "integer", "description": "Long side of the returned image (256–2560, default 1280). Larger costs more tokens." },
                    "format": { "type": "string", "enum": ["jpeg", "png"], "description": "Default jpeg; png for crisp text at small sizes." }
                }
            }
        }
    ])
}

fn tool_error(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

fn call_tool(name: &str, args: &Value) -> Value {
    match name {
        "screen_list" => match list_value() {
            Ok(value) => json!({ "content": [{ "type": "text", "text": value.to_string() }] }),
            Err(e) => tool_error(e),
        },
        "screen_capture" => {
            let max_px = args
                .get("max_px")
                .and_then(Value::as_u64)
                .map(|v| (v as u32).clamp(MIN_MAX_PX, MAX_MAX_PX))
                .unwrap_or(DEFAULT_MAX_PX);
            let png = args.get("format").and_then(Value::as_str) == Some("png");
            let shot = match capture(args) {
                Ok(shot) => shot,
                Err(e) => return tool_error(e),
            };
            let saved = save_capture(&shot.image, &shot.label, None);
            match encode_for_agent(&shot.image, max_px, png) {
                Ok((data, mime, w, h)) => {
                    let saved = match saved {
                        Ok(path) => format!("saved {}", path.display()),
                        Err(e) => format!("not saved: {e}"),
                    };
                    let text = format!(
                        "Captured {} · {}×{} px, sent at {w}×{h} · {saved}",
                        shot.label,
                        shot.image.width(),
                        shot.image.height()
                    );
                    json!({ "content": [
                        { "type": "text", "text": text },
                        { "type": "image", "data": data, "mimeType": mime }
                    ] })
                }
                Err(e) => tool_error(format!("encode: {e}")),
            }
        }
        other => tool_error(format!("unknown tool {other}")),
    }
}

/// One JSON-RPC message in, at most one out (notifications get none).
fn handle(body: &str) -> Option<String> {
    let msg: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            return Some(
                json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": e.to_string() } })
                    .to_string(),
            )
        }
    };
    let id = msg.get("id").cloned()?;
    let method = msg
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL_VERSION),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
            "instructions": INSTRUCTIONS,
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tool_schemas() }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            call_tool(name, &args)
        }
        other => {
            return Some(
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("method not found: {other}") } })
                    .to_string(),
            )
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
}

fn serve() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        if let Some(response) = handle(&line) {
            if writeln!(stdout, "{response}").is_err() || stdout.flush().is_err() {
                break;
            }
        }
    }
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| {
        argv.iter()
            .position(|a| a == name)
            .and_then(|i| argv.get(i + 1))
            .cloned()
    };
    let result = match argv.first().map(String::as_str) {
        Some("serve") => {
            serve();
            Ok(())
        }
        Some("list") => list_value().map(|v| println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default())),
        Some("capture") => {
            let args = json!({
                "app": flag("--app"),
                "title": flag("--title"),
                "window_id": flag("--window").and_then(|v| v.parse::<u64>().ok()),
                "monitor_id": flag("--monitor").and_then(|v| v.parse::<u64>().ok()),
            });
            capture(&args).and_then(|shot| {
                let path = save_capture(&shot.image, &shot.label, flag("--out").map(PathBuf::from))?;
                println!("{} → {}", shot.label, path.display());
                Ok(())
            })
        }
        _ => Err("usage: athena-screen serve | list | capture [--app <name>] [--title <text>] [--window <id>] [--monitor <id>] [--out <path>]".to_string()),
    };
    if let Err(e) = result {
        eprintln!("[{SERVER_NAME}] {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(id: u32, app: &str, title: &str, w: u32, h: u32, minimized: bool) -> WindowInfo {
        WindowInfo {
            id,
            app: app.into(),
            title: title.into(),
            width: w,
            height: h,
            minimized,
        }
    }

    #[test]
    fn images_shrink_to_the_long_side_and_never_grow() {
        assert_eq!(fit(2880, 1800, 1280), (1280, 800));
        assert_eq!(fit(900, 1600, 1280), (720, 1280));
        assert_eq!(fit(800, 600, 1280), (800, 600));
    }

    #[test]
    fn a_region_in_points_becomes_clamped_pixels() {
        let r = Region {
            x: 10.0,
            y: 20.0,
            width: 100.0,
            height: 50.0,
        };
        assert_eq!(region_pixels(r, 2.0, 2880, 1800), Some((20, 40, 200, 100)));
        let past_edge = Region {
            x: 1400.0,
            y: 0.0,
            width: 200.0,
            height: 10.0,
        };
        assert_eq!(
            region_pixels(past_edge, 2.0, 2880, 1800),
            Some((2800, 0, 80, 20))
        );
        let outside = Region {
            x: 2000.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        assert_eq!(region_pixels(outside, 1.0, 1440, 900), None);
        assert_eq!(
            region_pixels(
                Region {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 5.0
                },
                1.0,
                10,
                10
            ),
            None
        );
    }

    #[test]
    fn the_largest_visible_matching_window_wins() {
        let windows = vec![
            win(1, "Athena", "", 30, 20, false),
            win(2, "Athena", "Athena", 1400, 900, false),
            win(3, "Safari", "Athena docs", 1200, 800, false),
            win(4, "Athena", "Preferences", 2000, 1200, true),
        ];
        assert_eq!(
            pick_window(&windows, None, Some("athena"), None).map(|w| w.id),
            Some(2)
        );
        assert_eq!(
            pick_window(&windows, None, None, Some("DOCS")).map(|w| w.id),
            Some(3)
        );
        assert_eq!(
            pick_window(&windows, Some(4), None, None).map(|w| w.id),
            Some(4)
        );
        assert_eq!(pick_window(&windows, None, Some("Finder"), None), None);
        assert_eq!(pick_window(&windows, None, Some("  "), None), None);
    }

    #[test]
    fn capture_names_are_file_safe() {
        assert_eq!(slug("Athena — Second Brain"), "athena-second-brain");
        assert_eq!(slug("—"), "capture");
    }

    #[test]
    fn the_agent_gets_a_downscaled_jpeg_by_default() {
        let image = RgbaImage::from_pixel(2000, 1000, image::Rgba([10, 20, 30, 255]));
        let (data, mime, w, h) = encode_for_agent(&image, 1000, false).unwrap();
        assert_eq!((mime.as_str(), w, h), ("image/jpeg", 1000, 500));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .unwrap();
        assert_eq!(&bytes[..2], &[0xFF, 0xD8]);
        let (_, mime, _, _) = encode_for_agent(&image, 1000, true).unwrap();
        assert_eq!(mime, "image/png");
    }

    #[test]
    fn speaks_mcp_and_lists_its_tools() {
        let init = handle(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#).unwrap();
        let init: Value = serde_json::from_str(&init).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init["result"]["serverInfo"]["name"], SERVER_NAME);
        assert!(handle(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none());
        let list: Value = serde_json::from_str(
            &handle(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#).unwrap(),
        )
        .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["screen_list", "screen_capture"]);
        let unknown: Value =
            serde_json::from_str(&handle(r#"{"jsonrpc":"2.0","id":3,"method":"nope"}"#).unwrap())
                .unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
    }
}
