use serde::{Deserialize, Serialize};
use std::fs as stdfs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize)]
pub struct FsError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl FsError {
    pub fn new(code: &str, message: impl Into<String>, path: Option<&str>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            path: path.map(|p| p.to_string()),
        }
    }
}

pub fn map_io(err: &std::io::Error, path: Option<&str>) -> FsError {
    use std::io::ErrorKind::*;
    let code = match err.kind() {
        NotFound => "ENOENT",
        PermissionDenied => "EACCES",
        AlreadyExists => "EEXIST",
        NotADirectory => "ENOTDIR",
        IsADirectory => "EISDIR",
        DirectoryNotEmpty => "ENOTEMPTY",
        _ => match err.raw_os_error() {
            Some(2) | Some(3) => "ENOENT",
            Some(1) => "EPERM",
            Some(5) | Some(13) => "EACCES",
            Some(17) | Some(183) => "EEXIST",
            Some(20) | Some(267) => "ENOTDIR",
            Some(21) => "EISDIR",
            Some(39) | Some(145) => "ENOTEMPTY",
            Some(16) | Some(32) | Some(33) | Some(1224) => "EBUSY",
            Some(22) | Some(87) => "EINVAL",
            Some(28) | Some(112) => "ENOSPC",
            Some(38) => "ENOSYS",
            _ => "EIO",
        },
    };
    FsError::new(code, err.to_string(), path)
}

#[derive(Debug, Clone)]
pub struct FlareRoot {
    pub(crate) root: PathBuf,
}

impl FlareRoot {
    #[cfg(test)]
    pub(crate) fn new_at(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn new() -> Self {
        Self {
            root: default_root(),
        }
    }

    /// Ensures the root directory exists and returns its canonical path.
    fn prepared(&self) -> Result<PathBuf, FsError> {
        stdfs::create_dir_all(&self.root).map_err(|e| map_io(&e, Some("/")))?;
        self.root
            .canonicalize()
            .map_err(|e| map_io(&e, Some("/")))
    }

    pub fn root_display(&self) -> String {
        self.root.to_string_lossy().into_owned()
    }

    /// Checks whether a virtual path exists without following symlinks.
    pub fn raw_exists(&self, virtual_path: &str) -> bool {
        match self.resolve(virtual_path) {
            Ok(path) => stdfs::symlink_metadata(path).is_ok(),
            Err(_) => false,
        }
    }

    /// Resolves a virtual path to a physical path inside the root.
    /// Rejects `..`, drive/UNC prefixes, NUL, and any symlink component.
    pub fn resolve(&self, virtual_path: &str) -> Result<PathBuf, FsError> {
        if virtual_path.contains('\0') {
            return Err(FsError::new("EINVAL", "path contains NUL byte", Some(virtual_path)));
        }
        let trimmed = virtual_path.trim();
        if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
            return Err(FsError::new(
                "EACCES",
                "path escapes flare root",
                Some(virtual_path),
            ));
        }
        if is_windows_drive_prefix(trimmed) {
            return Err(FsError::new(
                "EACCES",
                "path escapes flare root",
                Some(virtual_path),
            ));
        }

        let root = self.prepared()?;

        let mut parts: Vec<&str> = Vec::new();
        for seg in virtual_path.split(['/', '\\']) {
            match seg {
                "" | "." => continue,
                ".." => {
                    return Err(FsError::new(
                        "EACCES",
                        "path escapes flare root",
                        Some(virtual_path),
                    ))
                }
                s => {
                    if s.contains(':') {
                        return Err(FsError::new(
                            "EACCES",
                            "path escapes flare root",
                            Some(virtual_path),
                        ));
                    }
                    if cfg!(windows) && is_unsafe_windows_segment(s) {
                        return Err(FsError::new(
                            "EINVAL",
                            "invalid path segment",
                            Some(virtual_path),
                        ));
                    }
                    parts.push(s);
                }
            }
        }

        let mut current = root.clone();
        let mut i = 0;
        while i < parts.len() {
            let candidate = current.join(parts[i]);
            match stdfs::symlink_metadata(&candidate) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(FsError::new(
                            "EPERM",
                            "symbolic links are not supported",
                            Some(virtual_path),
                        ));
                    }
                    current = candidate;
                    i += 1;
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    // Remaining components do not exist yet; append as plain names.
                    while i < parts.len() {
                        current.push(parts[i]);
                        i += 1;
                    }
                    break;
                }
                Err(err) => return Err(map_io(&err, Some(virtual_path))),
            }
        }

        if !current.starts_with(&root) {
            return Err(FsError::new(
                "EACCES",
                "path escapes flare root",
                Some(virtual_path),
            ));
        }
        Ok(current)
    }

    fn ensure_not_root(&self, resolved: &Path, virtual_path: &str) -> Result<(), FsError> {
        let root = self.prepared()?;
        if resolved == root {
            return Err(FsError::new(
                "EACCES",
                "cannot modify flare root",
                Some(virtual_path),
            ));
        }
        Ok(())
    }
}

fn is_windows_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

#[cfg(windows)]
fn is_unsafe_windows_segment(segment: &str) -> bool {
    if segment.ends_with('.') || segment.ends_with(' ') {
        return true;
    }
    let stem = segment.split('.').next().unwrap_or(segment).to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

#[cfg(not(windows))]
fn is_unsafe_windows_segment(_segment: &str) -> bool {
    false
}

pub fn default_root() -> PathBuf {
    #[cfg(target_os = "android")]
    {
        PathBuf::from("/storage/emulated/0/Documents/flare")
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile).join("flare");
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("flare");
        }
        PathBuf::from("flare")
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("flare");
        }
        PathBuf::from("flare")
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub size: u64,
    pub mode: u32,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub atime_ms: f64,
    pub ino: u64,
    pub dev: u64,
    pub nlink: u64,
    pub uid: u32,
    pub gid: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirItem {
    pub name: String,
    pub is_file: bool,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CpOptions {
    pub recursive: bool,
    pub force: Option<bool>,
    pub error_on_exist: bool,
}

fn to_ms(time: std::io::Result<SystemTime>) -> f64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn stats_from(meta: &stdfs::Metadata) -> Stats {
    let is_dir = meta.is_dir();
    let size = if is_dir { 0 } else { meta.len() };
    let mtime_ms = to_ms(meta.modified());
    let atime_ms = to_ms(meta.accessed());
    let ctime_ms = to_ms(meta.created()).max(0.0);

    #[cfg(unix)]
    let (mode, ino, dev, nlink, uid, gid, ctime_unix) = {
        use std::os::unix::fs::MetadataExt;
        let m = meta.mode() & 0o7777;
        let dev = meta.dev();
        let ino = meta.ino();
        let nlink = meta.nlink() as u64;
        let uid = meta.uid();
        let gid = meta.gid();
        let ctime = (meta.ctime() as f64) * 1000.0 + (meta.ctime_nsec() as f64) / 1_000_000.0;
        (m, ino, dev, nlink, uid, gid, ctime.max(0.0))
    };
    #[cfg(unix)]
    let ctime_ms = if ctime_unix > 0.0 { ctime_unix } else { ctime_ms };

    #[cfg(not(unix))]
    let (mode, ino, dev, nlink, uid, gid) = {
        let readonly = meta.permissions().readonly();
        let base = if is_dir { 0o755 } else { 0o644 };
        let m = if readonly { base & !0o222 } else { base };
        (m, 0u64, 0u64, 1u64, 0u32, 0u32)
    };

    Stats {
        kind: if is_dir { "dir" } else { "file" },
        size,
        mode,
        mtime_ms,
        ctime_ms,
        atime_ms,
        ino,
        dev,
        nlink,
        uid,
        gid,
    }
}

fn apply_mode(path: &Path, mode: u32) -> Result<(), std::io::Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        stdfs::set_permissions(path, stdfs::Permissions::from_mode(mode & 0o7777))
    }
    #[cfg(not(unix))]
    {
        let mut perms = stdfs::metadata(path)?.permissions();
        let readonly = (mode & 0o222) == 0;
        perms.set_readonly(readonly);
        stdfs::set_permissions(path, perms)
    }
}

fn sanitize_header_path(value: &str) -> Result<String, FsError> {
    percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| FsError::new("EINVAL", "invalid path header", None))
}

pub fn mime_for_extension(ext: &str) -> &'static str {
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

pub fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    mime_for_extension(&ext)
}

pub fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn flare_fs_read(
    state: State<'_, FlareRoot>,
    path: String,
) -> Result<tauri::ipc::Response, FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        if meta.is_dir() {
            return Err(FsError::new("EISDIR", "path is a directory", Some(&path)));
        }
        let bytes = stdfs::read(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

fn parse_write_request(
    request: &tauri::ipc::Request<'_>,
) -> Result<(String, Option<u32>, Vec<u8>), FsError> {
    let header_path = request
        .headers()
        .get("x-flare-path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| FsError::new("EINVAL", "missing x-flare-path header", None))?;
    let path = sanitize_header_path(header_path)?;
    let mode = request
        .headers()
        .get("x-flare-mode")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok());
    let data: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(value) => {
            if let Ok(bytes) = serde_json::from_value::<Vec<u8>>(value.clone()) {
                bytes
            } else if let Some(data) = value.get("data") {
                serde_json::from_value::<Vec<u8>>(data.clone()).map_err(|_| {
                    FsError::new("EINVAL", "expected binary write payload", Some(&path))
                })?
            } else {
                return Err(FsError::new(
                    "EINVAL",
                    "expected binary write payload",
                    Some(&path),
                ));
            }
        }
    };
    Ok((path, mode, data))
}

#[tauri::command]
pub async fn flare_fs_write(
    state: State<'_, FlareRoot>,
    request: tauri::ipc::Request<'_>,
) -> Result<Stats, FsError> {
    let (path, mode, data) = parse_write_request(&request)?;

    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        root.ensure_not_root(&resolved, &path)?;
        if let Ok(meta) = stdfs::symlink_metadata(&resolved) {
            if meta.is_dir() {
                return Err(FsError::new("EISDIR", "path is a directory", Some(&path)));
            }
        }
        let parent = resolved
            .parent()
            .ok_or_else(|| FsError::new("EACCES", "cannot modify flare root", Some(&path)))?
            .to_path_buf();
        stdfs::create_dir_all(&parent).map_err(|e| map_io(&e, Some(&path)))?;

        let file_name = resolved
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| FsError::new("EINVAL", "invalid path", Some(&path)))?;
        let counter = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!(
            ".{}.flare-tmp-{}-{}-{}",
            file_name,
            std::process::id(),
            counter,
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        );
        let tmp_path = parent.join(tmp_name);

        let write_result = (|| -> Result<(), FsError> {
            let mut file =
                stdfs::File::create(&tmp_path).map_err(|e| map_io(&e, Some(&path)))?;
            file.write_all(&data).map_err(|e| map_io(&e, Some(&path)))?;
            file.flush().map_err(|e| map_io(&e, Some(&path)))?;
            drop(file);
            if let Some(m) = mode {
                let _ = apply_mode(&tmp_path, m);
            }
            stdfs::rename(&tmp_path, &resolved).map_err(|e| map_io(&e, Some(&path)))?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = stdfs::remove_file(&tmp_path);
            return Err(err);
        }

        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        Ok(stats_from(&meta))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_append(
    state: State<'_, FlareRoot>,
    request: tauri::ipc::Request<'_>,
) -> Result<Stats, FsError> {
    let (path, mode, data) = parse_write_request(&request)?;

    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        root.ensure_not_root(&resolved, &path)?;
        if let Ok(meta) = stdfs::symlink_metadata(&resolved) {
            if meta.is_dir() {
                return Err(FsError::new("EISDIR", "path is a directory", Some(&path)));
            }
        }
        let parent = resolved
            .parent()
            .ok_or_else(|| FsError::new("EACCES", "cannot modify flare root", Some(&path)))?
            .to_path_buf();
        stdfs::create_dir_all(&parent).map_err(|e| map_io(&e, Some(&path)))?;

        let existed = stdfs::symlink_metadata(&resolved).is_ok();
        let mut file = stdfs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&resolved)
            .map_err(|e| map_io(&e, Some(&path)))?;
        file.write_all(&data).map_err(|e| map_io(&e, Some(&path)))?;
        file.flush().map_err(|e| map_io(&e, Some(&path)))?;
        drop(file);
        if let Some(m) = mode {
            if !existed {
                let _ = apply_mode(&resolved, m);
            }
        }

        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        Ok(stats_from(&meta))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_stat(
    state: State<'_, FlareRoot>,
    path: String,
) -> Result<Stats, FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        Ok(stats_from(&meta))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_readdir(
    state: State<'_, FlareRoot>,
    path: String,
) -> Result<Vec<DirItem>, FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        if !meta.is_dir() {
            return Err(FsError::new("ENOTDIR", "path is not a directory", Some(&path)));
        }
        let entries = stdfs::read_dir(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        let mut items = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| map_io(&e, Some(&path)))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            let is_symlink = file_type.is_symlink();
            items.push(DirItem {
                name,
                is_file: !is_symlink && file_type.is_file(),
                is_dir: !is_symlink && file_type.is_dir(),
            });
        }
        Ok(items)
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_mkdir(
    state: State<'_, FlareRoot>,
    path: String,
    recursive: Option<bool>,
    mode: Option<u32>,
) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        let is_root = resolved == root.prepared()?;
        if recursive.unwrap_or(false) {
            if is_root {
                return Ok(());
            }
            stdfs::create_dir_all(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        } else {
            if is_root {
                return Err(FsError::new("EEXIST", "path already exists", Some(&path)));
            }
            stdfs::create_dir(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        }
        if let Some(m) = mode {
            let _ = apply_mode(&resolved, m);
        }
        Ok(())
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_rmdir(state: State<'_, FlareRoot>, path: String) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        root.ensure_not_root(&resolved, &path)?;
        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        if !meta.is_dir() {
            return Err(FsError::new("ENOTDIR", "path is not a directory", Some(&path)));
        }
        stdfs::remove_dir(&resolved).map_err(|e| map_io(&e, Some(&path)))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_unlink(state: State<'_, FlareRoot>, path: String) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        root.ensure_not_root(&resolved, &path)?;
        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        if meta.is_dir() {
            return Err(FsError::new("EISDIR", "path is a directory", Some(&path)));
        }
        stdfs::remove_file(&resolved).map_err(|e| map_io(&e, Some(&path)))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_rename(
    state: State<'_, FlareRoot>,
    old_path: String,
    new_path: String,
) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let src = root.resolve(&old_path)?;
        let dst = root.resolve(&new_path)?;
        root.ensure_not_root(&src, &old_path)?;
        root.ensure_not_root(&dst, &new_path)?;

        let src_meta =
            stdfs::symlink_metadata(&src).map_err(|e| map_io(&e, Some(&old_path)))?;
        let dst_parent = dst
            .parent()
            .ok_or_else(|| FsError::new("EACCES", "cannot modify flare root", Some(&new_path)))?;
        if !dst_parent.is_dir() {
            return Err(FsError::new(
                "ENOENT",
                "destination parent directory does not exist",
                Some(&new_path),
            ));
        }
        if let Ok(dst_meta) = stdfs::symlink_metadata(&dst) {
            if dst_meta.is_dir() != src_meta.is_dir() {
                let code = if src_meta.is_dir() { "ENOTDIR" } else { "EISDIR" };
                return Err(FsError::new(
                    code,
                    "cannot rename between file and directory",
                    Some(&new_path),
                ));
            }
        }
        stdfs::rename(&src, &dst).map_err(|e| map_io(&e, Some(&old_path)))
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

fn copy_recursive(
    root: &FlareRoot,
    src: &Path,
    dst: &Path,
    virtual_src: &str,
    virtual_dst: &str,
    opts: &CpOptions,
) -> Result<(), FsError> {
    let force = opts.force.unwrap_or(true);
    let src_meta = stdfs::symlink_metadata(src).map_err(|e| map_io(&e, Some(virtual_src)))?;
    if src_meta.file_type().is_symlink() {
        return Err(FsError::new(
            "EPERM",
            "symbolic links are not supported",
            Some(virtual_src),
        ));
    }

    if src_meta.is_dir() {
        if !opts.recursive {
            return Err(FsError::new(
                "EISDIR",
                "source is a directory (recursive option required)",
                Some(virtual_src),
            ));
        }
        match stdfs::symlink_metadata(dst) {
            Ok(dst_meta) => {
                if !dst_meta.is_dir() {
                    return Err(FsError::new(
                        "ENOTDIR",
                        "destination exists and is not a directory",
                        Some(virtual_dst),
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                stdfs::create_dir_all(dst).map_err(|e| map_io(&e, Some(virtual_dst)))?;
            }
            Err(err) => return Err(map_io(&err, Some(virtual_dst))),
        }
        let entries = stdfs::read_dir(src).map_err(|e| map_io(&e, Some(virtual_src)))?;
        for entry in entries {
            let entry = entry.map_err(|e| map_io(&e, Some(virtual_src)))?;
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let child_src = src.join(&name);
            let child_dst = dst.join(&name);
            let child_vsrc = join_virtual(virtual_src, &name_str);
            let child_vdst = join_virtual(virtual_dst, &name_str);
            copy_recursive(root, &child_src, &child_dst, &child_vsrc, &child_vdst, opts)?;
        }
        return Ok(());
    }

    // Regular file
    if src == dst {
        return Err(FsError::new("EINVAL", "source and destination are the same", Some(virtual_src)));
    }
    match stdfs::symlink_metadata(dst) {
        Ok(dst_meta) => {
            if dst_meta.is_dir() {
                return Err(FsError::new(
                    "EISDIR",
                    "destination is a directory",
                    Some(virtual_dst),
                ));
            }
            if !force {
                if opts.error_on_exist {
                    return Err(FsError::new(
                        "EEXIST",
                        "destination already exists",
                        Some(virtual_dst),
                    ));
                }
                return Ok(());
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(map_io(&err, Some(virtual_dst))),
    }
    if let Some(parent) = dst.parent() {
        stdfs::create_dir_all(parent).map_err(|e| map_io(&e, Some(virtual_dst)))?;
    }
    let bytes = stdfs::read(src).map_err(|e| map_io(&e, Some(virtual_src)))?;
    stdfs::write(dst, bytes).map_err(|e| map_io(&e, Some(virtual_dst)))?;
    let _ = root;
    Ok(())
}

fn join_virtual(base: &str, name: &str) -> String {
    if base == "/" || base.is_empty() {
        format!("/{name}")
    } else {
        format!("{}/{}", base.trim_end_matches('/'), name)
    }
}

#[tauri::command]
pub async fn flare_fs_copy(
    state: State<'_, FlareRoot>,
    src: String,
    dest: String,
    options: Option<CpOptions>,
) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let opts = options.unwrap_or_default();
        let src_path = root.resolve(&src)?;
        let dst_path = root.resolve(&dest)?;
        root.ensure_not_root(&dst_path, &dest)?;
        if dst_path == src_path || dst_path.starts_with(&src_path) {
            return Err(FsError::new(
                "EINVAL",
                "destination cannot be inside source",
                Some(&dest),
            ));
        }
        copy_recursive(&root, &src_path, &dst_path, &src, &dest, &opts)
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub async fn flare_fs_chmod(
    state: State<'_, FlareRoot>,
    path: String,
    mode: u32,
) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = root.resolve(&path)?;
        let meta = stdfs::symlink_metadata(&resolved).map_err(|e| map_io(&e, Some(&path)))?;
        if meta.file_type().is_symlink() {
            return Err(FsError::new(
                "EPERM",
                "symbolic links are not supported",
                Some(&path),
            ));
        }
        match apply_mode(&resolved, mode) {
            Ok(()) => Ok(()),
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Unsupported
                ) =>
            {
                // Best-effort on platforms/filesystems that reject mode changes.
                Ok(())
            }
            Err(err) => Err(map_io(&err, Some(&path))),
        }
    })
    .await
    .map_err(|e| FsError::new("EIO", e.to_string(), None))?
}

#[tauri::command]
pub fn flare_fs_root(state: State<'_, FlareRoot>) -> String {
    state.root_display()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(label: &str) -> FlareRoot {
        let mut dir = std::env::temp_dir();
        dir.push(format!("flare-test-{}-{}", label, std::process::id()));
        let _ = stdfs::remove_dir_all(&dir);
        stdfs::create_dir_all(&dir).unwrap();
        FlareRoot { root: dir }
    }

    #[test]
    fn resolve_root_and_children() {
        let root = temp_root("resolve");
        let canonical = root.prepared().unwrap();
        assert_eq!(root.resolve("/").unwrap(), canonical);
        assert_eq!(root.resolve("").unwrap(), canonical);
        assert_eq!(root.resolve("/a/b.txt").unwrap(), canonical.join("a").join("b.txt"));
        assert_eq!(root.resolve("a//./b.txt").unwrap(), canonical.join("a").join("b.txt"));
        let _ = stdfs::remove_dir_all(&root.root);
    }

    #[test]
    fn resolve_rejects_escapes() {
        let root = temp_root("escape");
        for bad in [
            "/../x",
            "a/../../b",
            "/C:/Windows",
            r"C:\Windows",
            "//server/share",
            "/a\0b",
        ] {
            let err = root.resolve(bad).unwrap_err();
            assert!(
                err.code == "EACCES" || err.code == "EINVAL",
                "expected rejection for {bad:?}, got {}",
                err.code
            );
        }
        let _ = stdfs::remove_dir_all(&root.root);
    }

    #[test]
    fn root_cannot_be_modified() {
        let root = temp_root("guard");
        let canonical = root.prepared().unwrap();
        let err = root.ensure_not_root(&canonical, "/").unwrap_err();
        assert_eq!(err.code, "EACCES");
        let _ = stdfs::remove_dir_all(&root.root);
    }

    #[test]
    fn resolve_rejects_symlinks() {
        let root = temp_root("symlink");
        let target = root.root.join("target.txt");
        stdfs::write(&target, b"x").unwrap();
        let link = root.root.join("link.txt");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_file(&target, &link).is_err() {
                let _ = stdfs::remove_dir_all(&root.root);
                return;
            }
        }
        let err = root.resolve("/link.txt").unwrap_err();
        assert_eq!(err.code, "EPERM");
        let _ = stdfs::remove_dir_all(&root.root);
    }

    #[test]
    fn mime_detection() {
        assert_eq!(mime_for_extension("js"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for_extension("mjs"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for_extension("wasm"), "application/wasm");
        assert_eq!(mime_for_extension("unknown"), "application/octet-stream");
    }
}
