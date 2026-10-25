//! Studio: reads the video-editing runs the skills write, so a person can review them.
//!
//! The editing itself stays with Claude and the skills (`corte-viral`, HyperFrames,
//! `motion-vox`). This module only lists runs under the folders the person picked, reads their
//! JSON artifacts, keeps the person's review in `<run>/.athena/review.json`, and renders a
//! waveform with ffmpeg. It never edits the skill's own artifacts: decisions go back to the chat,
//! and the skill applies them.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;
use serde_json::Value;

const MANIFEST: &str = "00-manifest.json";
const REVIEW_DIR: &str = ".athena";
const REVIEW_FILE: &str = "review.json";
/// How deep under a Studio folder runs are looked for (`<folder>/<project>/runs/<run>`).
const MAX_DEPTH: usize = 4;
const SKIP_DIRS: &[&str] = &["node_modules", ".git", ".venv", "assets", "iterations", "output"];

/// The artifacts a corte-viral run writes, by stage, that the Studio shows.
const ARTIFACTS: &[(&str, &str)] = &[
    ("moments", "05-viral-moments.json"),
    ("candidates", "06-candidates.json"),
    ("editPlans", "11-edit-plans.json"),
    ("qualityReview", "12-quality-review.json"),
    ("finalClips", "13-final-clips.json"),
    ("rejectedClips", "14-rejected-clips.json"),
    ("verification", "16-output-verification.json"),
];

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StudioRun {
    pub dir: String,
    pub id: String,
    pub name: String,
    pub status: String,
    pub perfil: Option<String>,
    pub video: Option<String>,
    pub updated_at: Option<String>,
    /// Stage names in the manifest with their status (`complete`, `running`, …).
    pub stages: Vec<(String, String)>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StudioOutput {
    pub dir: String,
    /// `output/final-clips/<context>/<slug>`; older runs wrote `output/<slug>` with no context.
    pub context: String,
    pub slug: String,
    /// Every video in the folder (`clip-vertical.mp4`, `clip-clean.mp4`, `NN-FINAL.mp4`, …).
    pub videos: Vec<String>,
    pub caption_map: Option<Value>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StudioRunDetail {
    pub run: StudioRun,
    pub manifest: Value,
    /// Artifact key (`moments`, `finalClips`, …) to its JSON, for the ones that exist.
    pub artifacts: serde_json::Map<String, Value>,
    pub previews: Vec<String>,
    pub outputs: Vec<StudioOutput>,
    pub review: Value,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StudioProbe {
    pub duration: f64,
    pub fps: f64,
    pub width: u32,
    pub height: u32,
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn as_str(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn run_from_manifest(dir: &Path, manifest: &Value) -> StudioRun {
    let id = as_str(manifest, "run_id").unwrap_or_else(|| {
        dir.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default()
    });
    let inputs = manifest.get("inputs").cloned().unwrap_or(Value::Null);
    let video = as_str(&inputs, "video_path");
    // A run is named after its video; its folder name carries a timestamp prefix.
    let name = video
        .as_deref()
        .and_then(|path| Path::new(path).file_stem())
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| id.clone());
    let stages = manifest
        .get("stages")
        .and_then(Value::as_object)
        .map(|stages| {
            stages
                .iter()
                .map(|(name, stage)| {
                    (
                        name.clone(),
                        as_str(stage, "status").unwrap_or_else(|| "unknown".into()),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    StudioRun {
        dir: dir.to_string_lossy().into_owned(),
        id,
        name,
        status: as_str(manifest, "status").unwrap_or_else(|| "unknown".into()),
        perfil: as_str(&inputs, "perfil"),
        video,
        updated_at: as_str(manifest, "updated_at"),
        stages,
    }
}

fn walk_runs(dir: &Path, depth: usize, out: &mut Vec<StudioRun>) {
    let manifest_path = dir.join(MANIFEST);
    if manifest_path.is_file() {
        if let Some(manifest) = read_json(&manifest_path) {
            out.push(run_from_manifest(dir, &manifest));
        }
        // A run folder holds no other runs.
        return;
    }
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            walk_runs(&entry.path(), depth + 1, out);
        }
    }
}

/// Every corte-viral run under the folders, newest first.
pub fn list_runs(roots: &[PathBuf]) -> Vec<StudioRun> {
    let mut runs = Vec::new();
    for root in roots {
        walk_runs(root, 0, &mut runs);
    }
    runs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.id.cmp(&a.id)));
    runs.dedup_by(|a, b| a.dir == b.dir);
    runs
}

fn run_dir(dir: &str) -> Result<PathBuf, String> {
    let path = std::fs::canonicalize(dir.trim()).map_err(|_| "run_not_found".to_string())?;
    if !path.join(MANIFEST).is_file() {
        return Err("run_not_found".into());
    }
    Ok(path)
}

fn files_with_extension(dir: &Path, extension: &str) -> Vec<String> {
    let mut files: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        })
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    files.sort();
    files
}

fn output_folder(dir: &Path, context: &str) -> Option<StudioOutput> {
    let videos = files_with_extension(dir, "mp4");
    if videos.is_empty() {
        return None;
    }
    Some(StudioOutput {
        dir: dir.to_string_lossy().into_owned(),
        context: context.to_string(),
        slug: dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        videos,
        caption_map: read_json(&dir.join("caption-map.json")),
    })
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect()
}

fn outputs(run: &Path) -> Vec<StudioOutput> {
    let root = run.join("output");
    let mut out = Vec::new();
    for folder in subdirs(&root) {
        if folder.file_name().is_some_and(|name| name == "final-clips") {
            for context in subdirs(&folder) {
                let name = context
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                out.extend(subdirs(&context).iter().filter_map(|clip| output_folder(clip, &name)));
            }
        } else if let Some(found) = output_folder(&folder, "") {
            out.push(found);
        }
    }
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    out
}

pub fn read_run(dir: &str) -> Result<StudioRunDetail, String> {
    let run = run_dir(dir)?;
    let manifest = read_json(&run.join(MANIFEST)).ok_or("manifest_unreadable")?;
    let mut artifacts = serde_json::Map::new();
    for (key, file) in ARTIFACTS {
        if let Some(value) = read_json(&run.join(file)) {
            artifacts.insert((*key).to_string(), value);
        }
    }
    Ok(StudioRunDetail {
        run: run_from_manifest(&run, &manifest),
        manifest,
        artifacts,
        previews: files_with_extension(&run.join("preview"), "mp4"),
        outputs: outputs(&run),
        review: read_json(&run.join(REVIEW_DIR).join(REVIEW_FILE))
            .unwrap_or_else(|| serde_json::json!({})),
    })
}

/// Saves the person's review of a run (tmp file + rename, so a crash never leaves half a file).
pub fn write_review(dir: &str, review: &Value) -> Result<(), String> {
    if !review.is_object() {
        return Err("review_must_be_object".into());
    }
    let run = run_dir(dir)?;
    let folder = run.join(REVIEW_DIR);
    std::fs::create_dir_all(&folder).map_err(|e| format!("mkdir_failed:{e}"))?;
    let target = folder.join(REVIEW_FILE);
    let tmp = folder.join(format!("{REVIEW_FILE}.tmp"));
    let body = serde_json::to_vec_pretty(review).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| format!("write_failed:{e}"))?;
    std::fs::rename(&tmp, &target).map_err(|e| format!("write_failed:{e}"))
}

/// A media file that belongs to a run (its previews, outputs or cache), never anything else.
fn media_in_run(dir: &str, media: &str) -> Result<(PathBuf, PathBuf), String> {
    let run = run_dir(dir)?;
    let file = std::fs::canonicalize(media.trim()).map_err(|_| "media_not_found".to_string())?;
    if !file.starts_with(&run) || !file.is_file() {
        return Err("media_outside_run".into());
    }
    Ok((run, file))
}

fn tool(name: &str) -> Result<PathBuf, String> {
    // The static build in ~/.local/bin has libass; prefer it, like the skills do.
    if let Some(home) = dirs_next::home_dir() {
        let local = home.join(".local").join("bin").join(name);
        if local.is_file() {
            return Ok(local);
        }
    }
    crate::cli_resolver::find_windows_cli_launcher(name).ok_or_else(|| format!("{name}_not_found"))
}

fn run_tool(name: &str, args: &[&str]) -> Result<std::process::Output, String> {
    let mut command = Command::new(tool(name)?);
    command
        .args(args)
        .env("PATH", crate::cli_resolver::rebuilt_path());
    crate::git_control::hide_console(&mut command);
    command.output().map_err(|e| format!("{name}_failed:{e}"))
}

fn cache_name(file: &Path, kind: &str) -> String {
    let mut hasher = DefaultHasher::new();
    file.hash(&mut hasher);
    std::fs::metadata(file)
        .and_then(|meta| meta.modified())
        .ok()
        .hash(&mut hasher);
    format!("{kind}-{:x}.png", hasher.finish())
}

/// A waveform PNG of a run's media, cached in `<run>/.athena/` until the file changes.
pub fn waveform(dir: &str, media: &str) -> Result<String, String> {
    let (run, file) = media_in_run(dir, media)?;
    let folder = run.join(REVIEW_DIR);
    std::fs::create_dir_all(&folder).map_err(|e| format!("mkdir_failed:{e}"))?;
    let png = folder.join(cache_name(&file, "wave"));
    if png.is_file() {
        return Ok(png.to_string_lossy().into_owned());
    }
    let input = file.to_string_lossy().into_owned();
    let output = png.to_string_lossy().into_owned();
    let result = run_tool(
        "ffmpeg",
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            &input,
            "-filter_complex",
            "aformat=channel_layouts=mono,showwavespic=s=1600x120:colors=white",
            "-frames:v",
            "1",
            &output,
        ],
    )?;
    if !result.status.success() || !png.is_file() {
        return Err(format!(
            "waveform_failed:{}",
            String::from_utf8_lossy(&result.stderr).trim()
        ));
    }
    Ok(output)
}

fn parse_rate(raw: &str) -> f64 {
    match raw.split_once('/') {
        Some((num, den)) => {
            let (num, den) = (num.parse::<f64>().unwrap_or(0.0), den.parse::<f64>().unwrap_or(0.0));
            if den > 0.0 {
                num / den
            } else {
                0.0
            }
        }
        None => raw.parse().unwrap_or(0.0),
    }
}

pub fn parse_probe(json: &Value) -> StudioProbe {
    let stream = json
        .get("streams")
        .and_then(Value::as_array)
        .and_then(|streams| {
            streams
                .iter()
                .find(|s| s.get("codec_type").and_then(Value::as_str) == Some("video"))
        });
    let number = |value: Option<&Value>| -> f64 {
        value
            .and_then(|v| v.as_str().and_then(|s| s.parse().ok()).or_else(|| v.as_f64()))
            .unwrap_or(0.0)
    };
    StudioProbe {
        duration: number(json.get("format").and_then(|f| f.get("duration"))),
        fps: stream
            .and_then(|s| s.get("avg_frame_rate").or_else(|| s.get("r_frame_rate")))
            .and_then(Value::as_str)
            .map(parse_rate)
            .unwrap_or(0.0),
        width: stream
            .and_then(|s| s.get("width"))
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
        height: stream
            .and_then(|s| s.get("height"))
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
    }
}

pub fn probe(dir: &str, media: &str) -> Result<StudioProbe, String> {
    let (_, file) = media_in_run(dir, media)?;
    let input = file.to_string_lossy().into_owned();
    let result = run_tool(
        "ffprobe",
        &[
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
            &input,
        ],
    )?;
    let json: Value = serde_json::from_slice(&result.stdout).map_err(|_| "probe_failed".to_string())?;
    Ok(parse_probe(&json))
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|error| format!("studio: blocking task failed: {error}"))?
}

#[tauri::command]
pub async fn studio_list_runs(roots: Vec<String>) -> Result<Vec<StudioRun>, String> {
    blocking(move || {
        let roots: Vec<PathBuf> = roots
            .iter()
            .filter_map(|root| std::fs::canonicalize(root.trim()).ok())
            .collect();
        Ok(list_runs(&roots))
    })
    .await
}

#[tauri::command]
pub async fn studio_read_run(dir: String) -> Result<StudioRunDetail, String> {
    blocking(move || read_run(&dir)).await
}

#[tauri::command]
pub async fn studio_write_review(dir: String, review: Value) -> Result<(), String> {
    blocking(move || write_review(&dir, &review)).await
}

#[tauri::command]
pub async fn studio_waveform(dir: String, media: String) -> Result<String, String> {
    blocking(move || waveform(&dir, &media)).await
}

#[tauri::command]
pub async fn studio_probe(dir: String, media: String) -> Result<StudioProbe, String> {
    blocking(move || probe(&dir, &media)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("athena-studio-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn manifest(dir: &Path, id: &str, updated: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join(MANIFEST),
            serde_json::json!({
                "run_id": id,
                "status": "rendered",
                "updated_at": updated,
                "inputs": { "video_path": "/v/podcast-ep12.mp4", "perfil": "viral-v1" },
                "stages": { "prepare": { "status": "complete" }, "render": { "status": "running" } }
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    fn runs_are_found_under_project_folders_newest_first() {
        let root = temp("list");
        manifest(&root.join("Clipper/runs/20261015-a"), "a", "2026-10-15T10:00:00Z");
        manifest(&root.join("Outro/runs/20261020-b"), "b", "2026-10-20T10:00:00Z");
        std::fs::create_dir_all(root.join("node_modules/x/runs/c")).unwrap();
        manifest(&root.join("node_modules/x/runs/c"), "c", "2026-10-21T10:00:00Z");
        let runs = list_runs(&[root.clone()]);
        assert_eq!(runs.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert_eq!(runs[0].name, "podcast-ep12");
        assert_eq!(runs[0].perfil.as_deref(), Some("viral-v1"));
        assert!(runs[0].stages.contains(&("render".into(), "running".into())));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_run_reads_whatever_artifacts_exist_and_its_outputs() {
        let root = temp("read");
        let run = root.join("run");
        manifest(&run, "r", "2026-10-25T00:00:00Z");
        std::fs::write(run.join("05-viral-moments.json"), r#"{"moments":[{"id":"m1"}]}"#).unwrap();
        std::fs::create_dir_all(run.join("preview")).unwrap();
        std::fs::write(run.join("preview/01-a.mp4"), b"x").unwrap();
        let clip = run.join("output/final-clips/dinheiro/01-a");
        std::fs::create_dir_all(&clip).unwrap();
        std::fs::write(clip.join("clip-vertical.mp4"), b"x").unwrap();
        std::fs::write(clip.join("caption-map.json"), r#"{"captions":[]}"#).unwrap();
        let legacy = run.join("output/03-assessor");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("03-FINAL.mp4"), b"x").unwrap();
        let detail = read_run(&run.to_string_lossy()).unwrap();
        assert_eq!(detail.outputs.len(), 2);
        assert_eq!(detail.outputs[0].slug, "01-a");
        assert_eq!(detail.outputs[1].context, "");
        assert!(detail.artifacts.contains_key("moments"));
        assert!(!detail.artifacts.contains_key("finalClips"));
        assert_eq!(detail.previews.len(), 1);
        assert_eq!(detail.outputs[0].context, "dinheiro");
        assert_eq!(detail.outputs[0].videos.len(), 1);
        assert!(detail.outputs[0].caption_map.is_some());
        assert_eq!(detail.review, serde_json::json!({}));
        assert!(read_run(&root.to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_review_is_written_whole_and_only_inside_a_run() {
        let root = temp("review");
        let run = root.join("run");
        manifest(&run, "r", "x");
        let review = serde_json::json!({ "clips": { "01": { "decision": "approve" } } });
        write_review(&run.to_string_lossy(), &review).unwrap();
        assert_eq!(read_run(&run.to_string_lossy()).unwrap().review, review);
        assert!(!run.join(REVIEW_DIR).join("review.json.tmp").exists());
        assert!(write_review(&root.to_string_lossy(), &review).is_err());
        assert!(write_review(&run.to_string_lossy(), &serde_json::json!([1])).is_err());
        let outside = root.join("other.mp4");
        std::fs::write(&outside, b"x").unwrap();
        assert!(media_in_run(&run.to_string_lossy(), &outside.to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Reads a real run: `STUDIO_REAL_RUN=<run dir> cargo test --lib studio -- --ignored`.
    #[test]
    #[ignore]
    fn reads_a_real_run() {
        let Ok(dir) = std::env::var("STUDIO_REAL_RUN") else {
            return;
        };
        let detail = read_run(&dir).unwrap();
        println!(
            "run {} · {} artifacts {:?} · {} previews · {} outputs",
            detail.run.id,
            detail.run.status,
            detail.artifacts.keys().collect::<Vec<_>>(),
            detail.previews.len(),
            detail.outputs.len()
        );
        assert!(!detail.artifacts.is_empty());
        let media = detail
            .outputs
            .iter()
            .flat_map(|output| output.videos.iter())
            .next()
            .or(detail.previews.first())
            .cloned()
            .unwrap();
        let probe = probe(&dir, &media).unwrap();
        println!("probe {media}: {probe:?}");
        assert!(probe.duration > 0.0);
        let wave = waveform(&dir, &media).unwrap();
        println!("waveform {wave}");
        assert!(Path::new(&wave).is_file());
    }

    #[test]
    fn probe_output_becomes_duration_fps_and_size() {
        let json = serde_json::json!({
            "streams": [
                { "codec_type": "audio" },
                { "codec_type": "video", "width": 1080, "height": 1920, "avg_frame_rate": "30000/1001" }
            ],
            "format": { "duration": "41.083" }
        });
        let probe = parse_probe(&json);
        assert!((probe.duration - 41.083).abs() < 1e-9);
        assert!((probe.fps - 29.97).abs() < 0.01);
        assert_eq!((probe.width, probe.height), (1080, 1920));
        assert_eq!(parse_probe(&serde_json::json!({})).fps, 0.0);
    }
}
