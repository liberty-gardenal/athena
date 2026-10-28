//! `athena-media://localhost/<absolute path>`: local video, audio and images for the webview.
//!
//! Tauri's `asset` protocol stays off (its scope is configurable and therefore weaker, see
//! docs/PLUGINS.md). This scheme only serves files under roots the app allowed on purpose: a file
//! opened in a video pane, or a media file a chat shows (an attachment or one an agent delivered).
//! It answers
//! HTTP Range requests so a `<video>` can seek without reading a whole multi-gigabyte file, and
//! runs off the main thread.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::http::{header, Request, Response};
use tauri::{AppHandle, Manager, State};

/// Largest slice one response carries; the player asks for the next one as it plays.
const MAX_CHUNK: u64 = 4 * 1024 * 1024;

/// Folders and files the scheme may serve, canonicalized.
#[derive(Default)]
pub struct MediaRoots(Mutex<Vec<PathBuf>>);

impl MediaRoots {
    fn allows(&self, path: &Path) -> bool {
        self.0
            .lock()
            .map(|roots| {
                roots
                    .iter()
                    .any(|root| path == root || path.starts_with(root))
            })
            .unwrap_or(false)
    }
}

/// Lets the scheme serve a folder (and everything under it) or a single file.
#[tauri::command]
pub fn media_allow(state: State<'_, MediaRoots>, path: String) -> Result<(), String> {
    let canonical = std::fs::canonicalize(path.trim()).map_err(|e| format!("not_found:{e}"))?;
    let mut roots = state
        .0
        .lock()
        .map_err(|_| "media lock poisoned".to_string())?;
    if !roots
        .iter()
        .any(|root| canonical == *root || canonical.starts_with(root))
    {
        roots.push(canonical);
    }
    Ok(())
}

/// Extensions a chat may play or show inline; anything else stays a plain path.
const CHAT_MEDIA_EXTENSIONS: &[&str] = &[
    "mp4", "mov", "m4v", "webm", "png", "jpg", "jpeg", "gif", "webp", "mp3", "wav", "m4a",
];

fn is_chat_media(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| CHAT_MEDIA_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

/// Lets the scheme serve one media file a chat shows. Unlike `media_allow`, the path comes from
/// text an agent wrote, so it must be an existing file with a media extension, never a folder.
#[tauri::command]
pub fn media_allow_file(state: State<'_, MediaRoots>, path: String) -> Result<(), String> {
    let canonical = std::fs::canonicalize(path.trim()).map_err(|e| format!("not_found:{e}"))?;
    if !canonical.is_file() || !is_chat_media(&canonical) {
        return Err("not_media".to_string());
    }
    let mut roots = state
        .0
        .lock()
        .map_err(|_| "media lock poisoned".to_string())?;
    if !roots
        .iter()
        .any(|root| canonical == *root || canonical.starts_with(root))
    {
        roots.push(canonical);
    }
    Ok(())
}

/// Shows an allowed media file selected in Finder / Explorer.
#[tauri::command]
pub fn media_reveal(state: State<'_, MediaRoots>, path: String) -> Result<(), String> {
    let canonical = std::fs::canonicalize(path.trim()).map_err(|e| format!("not_found:{e}"))?;
    if !state.allows(&canonical) {
        return Err("not_allowed".to_string());
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open")
        .arg("-R")
        .arg(&canonical)
        .spawn();
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer")
        .arg(format!("/select,{}", canonical.display()))
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open")
        .arg(canonical.parent().unwrap_or(&canonical))
        .spawn();
    result.map(|_| ()).map_err(|e| format!("open_failed:{e}"))
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The file a request names: `athena-media://localhost/<percent-encoded absolute path>` (or
/// `http://athena-media.localhost/<path>` where custom schemes go through http).
pub fn request_file(uri_path: &str) -> Option<PathBuf> {
    let decoded = percent_decode(uri_path)?;
    if decoded.chars().any(|c| c.is_control()) {
        return None;
    }
    // Windows paths arrive as `/C:/…`.
    let trimmed = decoded.trim_start_matches('/');
    let path = if cfg!(windows) && trimmed.chars().nth(1) == Some(':') {
        PathBuf::from(trimmed)
    } else {
        PathBuf::from(format!("/{trimmed}"))
    };
    // Canonicalizing resolves `..` and symlinks, so the root check sees the real place.
    std::fs::canonicalize(path).ok()
}

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("wav") => "audio/wav",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// Inclusive byte range for a `Range` header against a file of `size` bytes, capped at
/// `MAX_CHUNK`. `None` means unsatisfiable (416).
pub fn byte_range(header_value: Option<&str>, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let last = size - 1;
    let Some(value) = header_value else {
        return Some((0, last.min(MAX_CHUNK - 1)));
    };
    let spec = value.trim().strip_prefix("bytes=")?;
    // Only the first range of a multi-range request is served.
    let first = spec.split(',').next()?.trim();
    let (start, end) = first.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let length: u64 = suffix.parse().ok()?;
            (size.saturating_sub(length), last)
        }
        (start, "") => (start.parse().ok()?, last),
        (start, end) => (start.parse().ok()?, end.parse::<u64>().ok()?.min(last)),
    };
    if start > end || start > last {
        return None;
    }
    Some((start, end.min(start + MAX_CHUNK - 1)))
}

fn respond(status: u16, headers: &[(&str, String)], body: Vec<u8>) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(status)
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .header(header::CACHE_CONTROL, "no-store");
    for (name, value) in headers {
        builder = builder.header(*name, value);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn serve(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(path) = request_file(request.uri().path()) else {
        return respond(404, &[], Vec::new());
    };
    if !app.state::<MediaRoots>().allows(&path) {
        #[cfg(debug_assertions)]
        eprintln!("[media] refused {}", path.display());
        return respond(403, &[], Vec::new());
    }
    let Ok(mut file) = File::open(&path) else {
        return respond(404, &[], Vec::new());
    };
    let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let kind = content_type(&path).to_string();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    let Some((start, end)) = byte_range(range_header, size) else {
        return respond(
            416,
            &[(header::CONTENT_RANGE.as_str(), format!("bytes */{size}"))],
            Vec::new(),
        );
    };
    let length = end - start + 1;
    let mut body = vec![0u8; length as usize];
    if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut body).is_err() {
        return respond(500, &[], Vec::new());
    }
    let whole = start == 0 && end + 1 == size && range_header.is_none();
    let mut headers = vec![
        (header::CONTENT_TYPE.as_str(), kind),
        (header::ACCEPT_RANGES.as_str(), "bytes".to_string()),
        (header::CONTENT_LENGTH.as_str(), length.to_string()),
    ];
    if whole {
        return respond(200, &headers, body);
    }
    headers.push((
        header::CONTENT_RANGE.as_str(),
        format!("bytes {start}-{end}/{size}"),
    ));
    respond(206, &headers, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chat_only_serves_media_files() {
        assert!(is_chat_media(Path::new("/clips/final.MP4")));
        assert!(is_chat_media(Path::new("/shots/a.webp")));
        assert!(!is_chat_media(Path::new("/home/me/.ssh/id_ed25519")));
        assert!(!is_chat_media(Path::new("/etc/passwd")));
        assert!(!is_chat_media(Path::new("/clips/notes.mp4.txt")));
    }

    #[test]
    fn ranges_follow_the_header_and_never_exceed_a_chunk() {
        assert_eq!(byte_range(Some("bytes=0-1"), 10), Some((0, 1)));
        assert_eq!(byte_range(Some("bytes=5-"), 10), Some((5, 9)));
        assert_eq!(byte_range(Some("bytes=-3"), 10), Some((7, 9)));
        assert_eq!(byte_range(Some("bytes=8-99"), 10), Some((8, 9)));
        assert_eq!(byte_range(Some("bytes=10-"), 10), None);
        assert_eq!(byte_range(Some("items=0-1"), 10), None);
        assert_eq!(byte_range(None, 10), Some((0, 9)));
        let big = 100 * MAX_CHUNK;
        assert_eq!(byte_range(Some("bytes=0-"), big), Some((0, MAX_CHUNK - 1)));
        assert_eq!(byte_range(None, big), Some((0, MAX_CHUNK - 1)));
        assert_eq!(byte_range(Some("bytes=0-1"), 0), None);
    }

    #[test]
    fn a_request_names_a_real_file_and_traversal_resolves_before_the_root_check() {
        let dir = std::env::temp_dir().join(format!("athena-media-{}", std::process::id()));
        let inside = dir.join("runs");
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::write(inside.join("a b.mp4"), b"x").unwrap();
        std::fs::write(dir.join("secret.txt"), b"x").unwrap();
        let encoded = format!("{}/runs/a%20b.mp4", dir.display());
        let found = request_file(&encoded).unwrap();
        assert!(found.ends_with("runs/a b.mp4"));

        let roots = MediaRoots::default();
        roots
            .0
            .lock()
            .unwrap()
            .push(std::fs::canonicalize(&inside).unwrap());
        assert!(roots.allows(&found));
        let escaped = request_file(&format!("{}/runs/../secret.txt", dir.display())).unwrap();
        assert!(!roots.allows(&escaped));
        assert!(request_file("/definitely/not/here.mp4").is_none());
        assert!(request_file("/bad%zz").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
