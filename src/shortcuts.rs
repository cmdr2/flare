use crate::fs::{FsError, FlareRoot};
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::path::PathBuf;
use tauri::State;

const FALLBACK_ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");
const DEFAULT_ICON_URL: &str = "/_flare/icon.png";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSummary {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub icon: String,
}

#[derive(Debug, Clone)]
pub struct AppInfo {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub icon_file: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct AppManifest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    icon: Option<String>,
}

fn validate_app_id(app: &str) -> Result<(), FsError> {
    if app.is_empty()
        || app == "."
        || app == ".."
        || app.contains('/')
        || app.contains('\\')
        || app.contains(':')
        || app.contains('\0')
    {
        return Err(FsError::new(
            "EINVAL",
            "invalid app id",
            Some(app),
        ));
    }
    Ok(())
}

fn display_name_from_id(id: &str) -> String {
    id.split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn app_info(root: &FlareRoot, app: &str) -> Result<AppInfo, FsError> {
    validate_app_id(app)?;
    let dir = root.resolve(&format!("/apps/{app}"))?;
    let meta = std::fs::symlink_metadata(&dir)
        .map_err(|err| crate::fs::map_io(&err, Some(app)))?;
    if !meta.is_dir() {
        return Err(FsError::new("ENOTDIR", "app not found", Some(app)));
    }

    let manifest_path = dir.join("app.json");
    let manifest: AppManifest = std::fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|text| serde_json::from_str::<AppManifest>(&text).ok())
        .unwrap_or_default();

    let name = manifest
        .name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| display_name_from_id(app));

    let description = manifest
        .description
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let mut icon_file = manifest.icon.and_then(|icon| {
        let clean = icon.trim().trim_start_matches('/').to_string();
        if clean.is_empty() || clean.contains("..") || clean.contains('\\') {
            return None;
        }
        let virtual_path = format!("/apps/{app}/{clean}");
        let resolved = root.resolve(&virtual_path).ok()?;
        let meta = std::fs::symlink_metadata(resolved).ok()?;
        if meta.is_file() {
            Some(clean)
        } else {
            None
        }
    });

    if icon_file.is_none() {
        for candidate in ["icon.svg", "icon.png", "icon.ico"] {
            let virtual_path = format!("/apps/{app}/{candidate}");
            if let Ok(resolved) = root.resolve(&virtual_path) {
                if let Ok(meta) = std::fs::symlink_metadata(resolved) {
                    if meta.is_file() {
                        icon_file = Some(candidate.to_string());
                        break;
                    }
                }
            }
        }
    }

    Ok(AppInfo {
        id: app.to_string(),
        name,
        description,
        icon_file,
    })
}

impl AppInfo {
    pub fn summary(&self) -> AppSummary {
        AppSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            icon: match &self.icon_file {
                Some(file) => format!("/apps/{}/{}", self.id, file),
                None => DEFAULT_ICON_URL.to_string(),
            },
        }
    }
}

/// Stable Windows AppUserModelID for an app. The Flare manager itself uses the
/// runtime identifier; every other app gets its own taskbar group.
pub fn app_user_model_id(app_id: &str) -> String {
    if app_id == "flare" {
        "com.flare.runtime".to_string()
    } else {
        format!("com.flare.runtime.app.{app_id}")
    }
}

/// Extracts the app folder id from a virtual path like `/apps/carbon/...`.
pub fn app_id_from_path(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/apps/")?;
    let id = rest.split('/').next().unwrap_or("");
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

/// Resolves an app's metadata from an internal URL path.
pub fn app_identity_for_path(root: &FlareRoot, path: &str) -> Option<AppInfo> {
    let app_id = app_id_from_path(path)?;
    app_info(root, &app_id).ok()
}

/// Renders the app icon into raw RGBA bytes for window/taskbar icons.
pub fn render_icon_rgba(
    root: &FlareRoot,
    info: &AppInfo,
    size: u32,
) -> Option<(Vec<u8>, u32, u32)> {
    let png = render_icon_png(root, info, size);
    let decoded = image::load_from_memory(&png).ok()?.to_rgba8();
    let (width, height) = decoded.dimensions();
    Some((decoded.into_raw(), width, height))
}

// ---------------------------------------------------------------------------
// Icon rendering
// ---------------------------------------------------------------------------

fn render_svg_png(svg: &[u8], size: u32) -> Result<Vec<u8>, String> {
    let options = resvg::usvg::Options::default();
    let tree = resvg::usvg::Tree::from_data(svg, &options).map_err(|err| err.to_string())?;
    let mut pixmap =
        resvg::tiny_skia::Pixmap::new(size, size).ok_or_else(|| "pixmap allocation failed".to_string())?;
    let tree_size = tree.size();
    let width = tree_size.width().max(1.0);
    let height = tree_size.height().max(1.0);
    let scale = (size as f32 / width).min(size as f32 / height);
    let tx = (size as f32 - width * scale) / 2.0;
    let ty = (size as f32 - height * scale) / 2.0;
    let transform = resvg::tiny_skia::Transform::from_row(scale, 0.0, 0.0, scale, tx, ty);
    resvg::render(&tree, transform, &mut pixmap.as_mut());
    pixmap.encode_png().map_err(|err| err.to_string())
}

fn encode_resized_png(image: image::DynamicImage, size: u32) -> Result<Vec<u8>, String> {
    let resized = image.resize_exact(size, size, image::imageops::FilterType::Triangle);
    let mut out = Vec::new();
    resized
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|err| err.to_string())?;
    Ok(out)
}

fn fallback_icon_png(size: u32) -> Vec<u8> {
    image::load_from_memory(FALLBACK_ICON_PNG)
        .ok()
        .and_then(|img| encode_resized_png(img, size).ok())
        .unwrap_or_else(|| FALLBACK_ICON_PNG.to_vec())
}

fn render_icon_png(root: &FlareRoot, info: &AppInfo, size: u32) -> Vec<u8> {
    if let Some(file) = &info.icon_file {
        let virtual_path = format!("/apps/{}/{}", info.id, file);
        if let Ok(resolved) = root.resolve(&virtual_path) {
            if let Ok(bytes) = std::fs::read(&resolved) {
                let lower = file.to_ascii_lowercase();
                if lower.ends_with(".svg") {
                    if let Ok(png) = render_svg_png(&bytes, size) {
                        return png;
                    }
                } else if let Ok(img) = image::load_from_memory(&bytes) {
                    if let Ok(png) = encode_resized_png(img, size) {
                        return png;
                    }
                }
            }
        }
    }
    fallback_icon_png(size)
}

#[cfg(windows)]
fn build_ico(images: &[(u32, Vec<u8>)]) -> Vec<u8> {
    let count = images.len() as u16;
    let mut header = Vec::with_capacity(6 + images.len() * 16);
    header.extend_from_slice(&0u16.to_le_bytes());
    header.extend_from_slice(&1u16.to_le_bytes());
    header.extend_from_slice(&count.to_le_bytes());

    let mut offset = 6 + images.len() * 16;
    let mut entries = Vec::with_capacity(images.len() * 16);
    for (size, png) in images {
        let dim = if *size >= 256 { 0u8 } else { *size as u8 };
        entries.push(dim);
        entries.push(dim);
        entries.push(0);
        entries.push(0);
        entries.extend_from_slice(&1u16.to_le_bytes());
        entries.extend_from_slice(&32u16.to_le_bytes());
        entries.extend_from_slice(&(png.len() as u32).to_le_bytes());
        entries.extend_from_slice(&(offset as u32).to_le_bytes());
        offset += png.len();
    }

    let mut out = Vec::with_capacity(offset);
    out.extend_from_slice(&header);
    out.extend_from_slice(&entries);
    for (_, png) in images {
        out.extend_from_slice(png);
    }
    out
}

// ---------------------------------------------------------------------------
// Shortcut index (Windows): stored at /home/.flare/shortcuts.json
// ---------------------------------------------------------------------------

#[cfg(windows)]
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct ShortcutRecord {
    app: String,
    name: String,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    icon: Option<String>,
}

#[cfg(windows)]
fn index_path(root: &FlareRoot) -> Result<PathBuf, FsError> {
    root.resolve("/home/.flare/shortcuts.json")
}

#[cfg(windows)]
fn load_index(root: &FlareRoot) -> Vec<ShortcutRecord> {
    let path = match index_path(root) {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<ShortcutRecord>>(&text).ok())
        .unwrap_or_default()
}

#[cfg(windows)]
fn save_index(root: &FlareRoot, records: &[ShortcutRecord]) {
    let path = match index_path(root) {
        Ok(p) => p,
        Err(_) => return,
    };
    if let Some(parent) = path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            eprintln!("[flare] shortcuts: cannot create index dir: {err}");
            return;
        }
    }
    match serde_json::to_string_pretty(records) {
        Ok(json) => {
            if let Err(err) = std::fs::write(&path, json) {
                eprintln!("[flare] shortcuts: cannot write index: {err}");
            }
        }
        Err(err) => eprintln!("[flare] shortcuts: cannot serialize index: {err}"),
    }
}

// ---------------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod platform_impl {
    use super::*;
    use std::path::Path;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::{HWND, PROPERTYKEY};
    use windows::Win32::Storage::EnhancedStorage::{
        PKEY_AppUserModel_ID, PKEY_AppUserModel_RelaunchCommand,
        PKEY_AppUserModel_RelaunchDisplayNameResource,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
    use windows::Win32::UI::Shell::{
        SHGetKnownFolderPath, IShellLinkW, ShellLink, FOLDERID_Desktop, FOLDERID_Programs,
        KF_FLAG_DEFAULT,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct ComGuard(bool);
    impl ComGuard {
        fn new() -> Self {
            let ok = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
            Self(ok)
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn known_folder(id: &windows::core::GUID, fallback: PathBuf) -> PathBuf {
        unsafe {
            if let Ok(pwstr) = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None) {
                let value = pwstr.to_string().ok();
                CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
                if let Some(value) = value {
                    if !value.is_empty() {
                        return PathBuf::from(value);
                    }
                }
            }
        }
        fallback
    }

    fn desktop_dir() -> PathBuf {
        let fallback = std::env::var("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Desktop"))
            .unwrap_or_else(|_| std::env::temp_dir());
        known_folder(&FOLDERID_Desktop, fallback)
    }

    fn start_menu_dir() -> PathBuf {
        let fallback = std::env::var("APPDATA")
            .map(|p| PathBuf::from(p).join("Microsoft\\Windows\\Start Menu\\Programs"))
            .unwrap_or_else(|_| std::env::temp_dir());
        known_folder(&FOLDERID_Programs, fallback)
    }

    fn icon_cache_dir() -> PathBuf {
        std::env::var("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join("Flare\\shortcuts"))
            .unwrap_or_else(|_| std::env::temp_dir().join("flare-shortcuts"))
    }

    fn create_lnk(
        link_path: &Path,
        target: &Path,
        args: &str,
        icon: &Path,
        description: &str,
        aumid: &str,
    ) -> Result<(), FsError> {
        let io = |err: windows::core::Error| {
            FsError::new("EIO", format!("failed to create shortcut: {err}"), None)
        };
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
                .map_err(io)?;
            let target_w = wide(&target.to_string_lossy());
            link.SetPath(PCWSTR(target_w.as_ptr())).map_err(io)?;
            let args_w = wide(args);
            link.SetArguments(PCWSTR(args_w.as_ptr())).map_err(io)?;
            if let Some(parent) = target.parent() {
                let dir_w = wide(&parent.to_string_lossy());
                link.SetWorkingDirectory(PCWSTR(dir_w.as_ptr())).map_err(io)?;
            }
            let desc_w = wide(description);
            link.SetDescription(PCWSTR(desc_w.as_ptr())).map_err(io)?;
            let icon_w = wide(&icon.to_string_lossy());
            link.SetIconLocation(PCWSTR(icon_w.as_ptr()), 0).map_err(io)?;
            let store: IPropertyStore = link.cast().map_err(io)?;
            let aumid_value = PROPVARIANT::from(aumid);
            store
                .SetValue(&PKEY_AppUserModel_ID, &aumid_value)
                .map_err(io)?;
            store.Commit().map_err(io)?;
            let persist: IPersistFile = link.cast().map_err(io)?;
            let link_w = wide(&link_path.to_string_lossy());
            persist.Save(PCWSTR(link_w.as_ptr()), true).map_err(io)?;
        }
        Ok(())
    }

    fn set_window_property(
        hwnd: HWND,
        key: &PROPERTYKEY,
        value: &str,
    ) -> windows::core::Result<()> {
        unsafe {
            let store: IPropertyStore = SHGetPropertyStoreForWindow(hwnd)?;
            let prop = PROPVARIANT::from(value);
            store.SetValue(key, &prop)?;
            store.Commit()?;
        }
        Ok(())
    }

    /// Gives the window its own Windows AppUserModelID, titlebar/taskbar icon,
    /// and relaunch metadata so different apps get separate taskbar groups.
    pub fn apply_window_identity(window: &tauri::WebviewWindow, info: &AppInfo) {
        let hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd,
            Err(err) => {
                eprintln!("[flare] taskbar identity: no hwnd: {err}");
                return;
            }
        };
        let aumid = app_user_model_id(&info.id);
        if let Err(err) = set_window_property(hwnd, &PKEY_AppUserModel_ID, &aumid) {
            eprintln!("[flare] taskbar identity: SetValue failed: {err}");
        }
        let exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let relaunch = format!("\"{exe}\" \"flare://apps/{}/\"", info.id);
        let _ = set_window_property(hwnd, &PKEY_AppUserModel_RelaunchCommand, &relaunch);
        let _ = set_window_property(
            hwnd,
            &PKEY_AppUserModel_RelaunchDisplayNameResource,
            &info.name,
        );
    }

    pub fn install(root: &FlareRoot, info: &AppInfo) -> Result<(), FsError> {
        let _com = ComGuard::new();
        let exe = std::env::current_exe()
            .map_err(|err| FsError::new("EIO", err.to_string(), None))?;

        let sizes = [16u32, 32, 48, 256];
        let mut images = Vec::with_capacity(sizes.len());
        for size in sizes {
            images.push((size, render_icon_png(root, info, size)));
        }
        let ico_bytes = build_ico(&images);

        let cache_dir = icon_cache_dir();
        std::fs::create_dir_all(&cache_dir)
            .map_err(|err| FsError::new("EIO", err.to_string(), None))?;
        let ico_path = cache_dir.join(format!("{}.ico", info.id));
        std::fs::write(&ico_path, ico_bytes)
            .map_err(|err| FsError::new("EIO", err.to_string(), None))?;

        let desktop = desktop_dir();
        let start_menu = start_menu_dir();
        let args = format!("flare://apps/{}/", info.id);
        let description = info
            .description
            .clone()
            .unwrap_or_else(|| format!("{} on Flare", info.name));

        let mut records = load_index(root);
        if let Some(pos) = records.iter().position(|record| record.app == info.id) {
            let old = records.remove(pos);
            for path in &old.paths {
                let _ = std::fs::remove_file(path);
            }
        }

        let existing_file_names: Vec<String> = records
            .iter()
            .flat_map(|record| record.paths.iter())
            .filter_map(|path| {
                Path::new(path)
                    .file_name()
                    .map(|name| name.to_string_lossy().to_ascii_lowercase())
            })
            .collect();
        let mut file_name = format!("{}.lnk", info.name);
        if existing_file_names.contains(&file_name.to_ascii_lowercase()) {
            file_name = format!("{} ({}).lnk", info.name, info.id);
        }

        let desktop_link = desktop.join(&file_name);
        let start_link = start_menu.join(&file_name);
        if let Some(parent) = start_link.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let aumid = app_user_model_id(&info.id);
        create_lnk(&desktop_link, &exe, &args, &ico_path, &description, &aumid)?;
        create_lnk(&start_link, &exe, &args, &ico_path, &description, &aumid)?;

        records.push(ShortcutRecord {
            app: info.id.clone(),
            name: info.name.clone(),
            paths: vec![
                desktop_link.to_string_lossy().into_owned(),
                start_link.to_string_lossy().into_owned(),
            ],
            icon: Some(ico_path.to_string_lossy().into_owned()),
        });
        save_index(root, &records);
        Ok(())
    }

    pub fn list(root: &FlareRoot) -> Vec<String> {
        let mut records = load_index(root);
        let before = records.len();
        records.retain(|record| {
            record
                .paths
                .iter()
                .any(|path| std::path::Path::new(path).exists())
        });
        if records.len() != before {
            save_index(root, &records);
        }
        let mut apps: Vec<String> = records.into_iter().map(|record| record.app).collect();
        apps.sort();
        apps.dedup();
        apps
    }

    pub fn uninstall(root: &FlareRoot, app: &str) -> Result<(), FsError> {
        let mut records = load_index(root);
        let Some(pos) = records.iter().position(|record| record.app == app) else {
            return Ok(());
        };
        let record = records.remove(pos);
        for path in &record.paths {
            let _ = std::fs::remove_file(path);
        }
        if let Some(icon) = &record.icon {
            let _ = std::fs::remove_file(icon);
        }
        save_index(root, &records);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Android implementation (JNI -> FlareShortcuts.kt)
// ---------------------------------------------------------------------------

#[cfg(target_os = "android")]
mod platform_impl {
    use super::*;
    use jni::objects::{GlobalRef, JObject, JString, JValue};
    use jni::JavaVM;

    fn app_class<'local>(
        env: &mut jni::JNIEnv<'local>,
        context: &JObject<'local>,
    ) -> Result<GlobalRef, jni::errors::Error> {
        let loader = env
            .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let name = env.new_string("com.flare.runtime.FlareShortcuts")?;
        let class_obj = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&JObject::from(name))],
            )?
            .l()?;
        env.new_global_ref(class_obj)
    }

    fn describe_jni_error(env: &mut jni::JNIEnv<'_>, err: jni::errors::Error) -> String {
        if matches!(err, jni::errors::Error::JavaException) {
            if let Ok(throwable) = env.exception_occurred() {
                let _ = env.exception_clear();
                let text = env
                    .call_method(&throwable, "toString", "()Ljava/lang/String;", &[])
                    .ok()
                    .and_then(|value| value.l().ok())
                    .and_then(|obj| {
                        let text: Result<String, _> =
                            env.get_string(&JString::from(obj)).map(|s| s.into());
                        text.ok()
                    });
                if let Some(text) = text {
                    return text;
                }
            }
            let _ = env.exception_clear();
            return "java exception".to_string();
        }
        err.to_string()
    }

    fn with_env<R>(
        callback: impl for<'a, 'local> FnOnce(
            &'a mut jni::JNIEnv<'local>,
            &'a JObject<'local>,
        ) -> Result<R, jni::errors::Error>,
    ) -> Result<R, FsError> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm() as *mut jni::sys::JavaVM) }
            .map_err(|err| FsError::new("EIO", err.to_string(), None))?;
        let mut guard = vm
            .attach_current_thread()
            .map_err(|err| FsError::new("EIO", err.to_string(), None))?;
        let env: &mut jni::JNIEnv<'_> = &mut guard;
        let context = unsafe { JObject::from_raw(ctx.context() as jni::sys::jobject) };
        match callback(env, &context) {
            Ok(value) => Ok(value),
            Err(err) => {
                let detail = describe_jni_error(env, err);
                Err(FsError::new("EIO", detail, None))
            }
        }
    }

    pub fn install(root: &FlareRoot, info: &AppInfo) -> Result<(), FsError> {
        let icon_png = render_icon_png(root, info, 192);
        let app_id = info.id.clone();
        let name = info.name.clone();
        with_env(|env, context| {
            let class = app_class(env, context)?;
            let app_java = env.new_string(&app_id)?;
            let name_java = env.new_string(&name)?;
            let icon_java = env.byte_array_from_slice(&icon_png)?;
            env.call_static_method(
                &class,
                "install",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;[B)Z",
                &[
                    JValue::Object(context),
                    JValue::Object(&JObject::from(app_java)),
                    JValue::Object(&JObject::from(name_java)),
                    JValue::Object(&JObject::from(icon_java)),
                ],
            )?;
            Ok(())
        })
    }

    pub fn list(root: &FlareRoot) -> Vec<String> {
        let _ = root;
        let result = with_env(|env, context| {
            let class = app_class(env, context)?;
            let value = env
                .call_static_method(
                    &class,
                    "listInstalled",
                    "(Landroid/content/Context;)Ljava/lang/String;",
                    &[JValue::Object(context)],
                )?
                .l()?;
            let java_string = JString::from(value);
            let text: String = env.get_string(&java_string)?.into();
            Ok(text)
        });
        match result {
            Ok(text) => serde_json::from_str::<Vec<String>>(&text).unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    }

    pub fn uninstall(root: &FlareRoot, app: &str) -> Result<(), FsError> {
        let _ = root;
        let app_id = app.to_string();
        with_env(|env, context| {
            let class = app_class(env, context)?;
            let app_java = env.new_string(&app_id)?;
            env.call_static_method(
                &class,
                "uninstall",
                "(Landroid/content/Context;Ljava/lang/String;)V",
                &[
                    JValue::Object(context),
                    JValue::Object(&JObject::from(app_java)),
                ],
            )?;
            Ok(())
        })
    }
}

#[cfg(not(any(windows, target_os = "android")))]
mod platform_impl {
    use super::*;

    pub fn install(_root: &FlareRoot, _info: &AppInfo) -> Result<(), FsError> {
        Err(FsError::new(
            "ENOSYS",
            "shortcuts are not supported on this platform",
            None,
        ))
    }

    pub fn list(_root: &FlareRoot) -> Vec<String> {
        Vec::new()
    }

    pub fn uninstall(_root: &FlareRoot, _app: &str) -> Result<(), FsError> {
        Err(FsError::new(
            "ENOSYS",
            "shortcuts are not supported on this platform",
            None,
        ))
    }
}

#[cfg(windows)]
pub use platform_impl::apply_window_identity;

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn flare_apps_list(state: State<'_, FlareRoot>) -> Result<Vec<AppSummary>, FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let apps_dir = root.resolve("/apps")?;
        let entries = std::fs::read_dir(&apps_dir).map_err(|err| crate::fs::map_io(&err, Some("/apps")))?;
        let mut summaries = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if validate_app_id(&name).is_err() {
                continue;
            }
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if !file_type.is_dir() {
                continue;
            }
            if let Ok(info) = app_info(&root, &name) {
                summaries.push(info.summary());
            }
        }
        summaries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(summaries)
    })
    .await
    .map_err(|err| FsError::new("EIO", err.to_string(), None))?
}

#[tauri::command]
pub async fn flare_shortcuts_list(state: State<'_, FlareRoot>) -> Result<Vec<String>, FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || platform_impl::list(&root))
        .await
        .map_err(|err| FsError::new("EIO", err.to_string(), None))
}

#[tauri::command]
pub async fn flare_shortcuts_install(
    state: State<'_, FlareRoot>,
    app: String,
) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = app_info(&root, &app)?;
        platform_impl::install(&root, &info)
    })
    .await
    .map_err(|err| FsError::new("EIO", err.to_string(), None))?
}

#[tauri::command]
pub async fn flare_shortcuts_uninstall(
    state: State<'_, FlareRoot>,
    app: String,
) -> Result<(), FsError> {
    let root = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        validate_app_id(&app)?;
        platform_impl::uninstall(&root, &app)
    })
    .await
    .map_err(|err| FsError::new("EIO", err.to_string(), None))?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn setup_temp_root(label: &str) -> FlareRoot {
        let mut dir = std::env::temp_dir();
        dir.push(format!("flare-shortcuts-test-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("apps").join("demo")).unwrap();
        std::fs::create_dir_all(dir.join("home")).unwrap();
        std::fs::write(
            dir.join("apps").join("demo").join("app.json"),
            r#"{ "name": "Flare Shortcut Test", "description": "test app" }"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("apps").join("demo").join("icon.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#ff6a00"/></svg>"##,
        )
        .unwrap();
        FlareRoot::new_at(dir)
    }

    #[test]
    fn install_list_uninstall_shortcut() {
        let root = setup_temp_root("win");
        let info = app_info(&root, "demo").unwrap();
        assert_eq!(info.name, "Flare Shortcut Test");
        assert_eq!(info.icon_file.as_deref(), Some("icon.svg"));

        platform_impl::install(&root, &info).unwrap();
        let installed = platform_impl::list(&root);
        assert_eq!(installed, vec!["demo".to_string()]);

        let desktop = platform_impl_desktop_path(&root);
        assert!(desktop.exists());

        platform_impl::uninstall(&root, "demo").unwrap();
        assert!(platform_impl::list(&root).is_empty());
        assert!(!desktop.exists());

        let _ = std::fs::remove_dir_all(&root.root);
    }

    fn platform_impl_desktop_path(root: &FlareRoot) -> PathBuf {
        let records = load_index(root);
        PathBuf::from(&records[0].paths[0])
    }

    #[test]
    fn renders_svg_icon_to_png() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#ff6a00"/></svg>"##;
        let png = render_svg_png(svg.as_bytes(), 64).unwrap();
        assert_eq!(&png[..8], &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
        let ico = build_ico(&[(16, png.clone()), (64, png)]);
        assert_eq!(u16::from_le_bytes([ico[2], ico[3]]), 1);
        assert_eq!(u16::from_le_bytes([ico[4], ico[5]]), 2);
    }
}
