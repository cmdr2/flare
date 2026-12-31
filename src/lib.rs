#[cfg(target_os = "android")]
mod android;
mod fs;
mod http;
mod platform;
mod sensors;
mod shortcuts;
#[cfg(desktop)]
mod window_sizes;

use fs::{FlareRoot, FsError};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
#[cfg(not(target_os = "android"))]
use tauri_plugin_deep_link::DeepLinkExt;
use url::Url;

static WINDOW_COUNTER: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "android")]
static OPEN_LOCK: Mutex<()> = Mutex::new(());

const HELPER_SCRIPT: &str = include_str!("window_helper.js");
const PERMISSION_PAGE: &str = include_str!("permission_page.html");
const DEFAULT_APP_URL: &str = "flare://apps/flare/";
const DEFAULT_WINDOW_WIDTH: f64 = 1100.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 760.0;
const FALLBACK_ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");
#[cfg(target_os = "android")]
const PERMISSION_URL: &str = "http://flare.localhost/_flare/permission";

pub struct PendingUrls(pub Mutex<Vec<String>>);

/// Routes (apps / the permission page) map to the window currently showing
/// them, so repeated opens focus the existing window instead of duplicating it.
#[derive(Default)]
struct WindowRoutes {
    inner: Mutex<WindowRoutesInner>,
}

#[derive(Default)]
struct WindowRoutesInner {
    by_route: HashMap<String, String>,
    by_label: HashMap<String, String>,
}

impl WindowRoutes {
    fn register(&self, route: Option<String>, label: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(route) = route {
            inner.by_route.insert(route.clone(), label.to_string());
            inner.by_label.insert(label.to_string(), route);
        }
    }

    /// Returns the label of the live window showing `route`, pruning stale entries.
    #[cfg(target_os = "android")]
    fn live_label(&self, app: &AppHandle, route: &str) -> Option<String> {
        let mut inner = self.inner.lock().unwrap();
        let label = inner.by_route.get(route).cloned()?;
        if app.get_webview_window(&label).is_some() {
            Some(label)
        } else {
            inner.by_route.remove(route);
            inner.by_label.remove(&label);
            None
        }
    }

    fn remove_label(&self, label: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(route) = inner.by_label.remove(label) {
            if inner.by_route.get(&route).map(String::as_str) == Some(label) {
                inner.by_route.remove(&route);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Window creation & routing
// ---------------------------------------------------------------------------

fn next_window_label() -> String {
    format!("flare-win-{}", WINDOW_COUNTER.fetch_add(1, Ordering::SeqCst))
}

fn create_flare_window(
    app: &AppHandle,
    url: WebviewUrl,
    route: Option<String>,
) -> Result<(), String> {
    let label = next_window_label();

    let mut title = "Flare".to_string();
    #[cfg(desktop)]
    let mut app_info: Option<shortcuts::AppInfo> = None;
    if let WebviewUrl::External(ref parsed) = url {
        let root = app.state::<FlareRoot>();
        if let Some(info) = shortcuts::app_identity_for_path(root.inner(), parsed.path()) {
            title = info.name.clone();
            #[cfg(desktop)]
            {
                app_info = Some(info);
            }
        }
    }

    // Key used to remember the window size: the focus route (app id / permission
    // page), falling back to the URL path for anything else.
    let size_key = route
        .clone()
        .unwrap_or_else(|| match &url {
            WebviewUrl::External(parsed) => format!("path:{}", parsed.path()),
            _ => "default".to_string(),
        });

    #[cfg(desktop)]
    let saved_size = app.state::<window_sizes::WindowSizes>().get(&size_key);
    #[cfg(desktop)]
    let (initial_width, initial_height) = match saved_size {
        Some(size) => (size.width, size.height),
        None => (DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT),
    };
    #[cfg(not(desktop))]
    let (initial_width, initial_height) = (DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT);

    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(app, &label, url)
        .title(&title)
        .inner_size(initial_width, initial_height)
        .initialization_script(HELPER_SCRIPT);

    #[cfg(desktop)]
    if let Some(size) = saved_size {
        if size.maximized {
            builder = builder.maximized(true);
        }
    }

    #[cfg(desktop)]
    if let Some(info) = &app_info {
        let root = app.state::<FlareRoot>();
        if let Some((rgba, width, height)) = shortcuts::render_icon_rgba(root.inner(), info, 128) {
            let icon = tauri::image::Image::new_owned(rgba, width, height);
            builder = builder.icon(icon).map_err(|err| err.to_string())?;
        }
    }

    #[cfg(desktop)]
    let builder = {
        let handle = app.clone();
        builder.on_new_window(move |url, _features| {
            let handle = handle.clone();
            let target = url.to_string();
            tauri::async_runtime::spawn(async move {
                let _ = open_flare_window(&handle, &target);
            });
            tauri::webview::NewWindowResponse::Deny
        })
    };

    // On Android the first window is hosted by MainActivity so that tapping the
    // launcher or a shortcut never leaves an empty task behind. Every later
    // window gets its own FlareWebActivity task.
    #[cfg(target_os = "android")]
    let attached_to_main = platform::claim_main_activity();
    #[cfg(target_os = "android")]
    if !attached_to_main {
        platform::expect_window(&label);
        builder = builder.activity_name("FlareWebActivity");
    }

    let window = match builder.build() {
        Ok(window) => window,
        Err(err) => {
            #[cfg(target_os = "android")]
            if attached_to_main {
                platform::release_main_activity();
            } else {
                platform::cancel_expect_window(&label);
            }
            return Err(err.to_string());
        }
    };

    #[cfg(target_os = "android")]
    if attached_to_main {
        platform::bind_main_activity(&label);
    }

    #[cfg(windows)]
    if let Some(info) = &app_info {
        shortcuts::apply_window_identity(&window, info);
    }
    #[cfg(desktop)]
    {
        let sizes = app.state::<window_sizes::WindowSizes>().inner().clone();
        window_sizes::track_window(&window, &sizes, &size_key);
    }
    let _ = window;

    app.state::<WindowRoutes>().register(route, &label);
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn open_default_app_window(app: &AppHandle) -> Result<(), String> {
    open_flare_window(app, DEFAULT_APP_URL)
}

#[cfg(target_os = "android")]
fn open_permission_window(app: &AppHandle) -> Result<(), String> {
    open_flare_window(app, PERMISSION_URL)
}

/// Parses a `flare://` or internal `http://flare.localhost/...` URL into the
/// internal URL served by the `flare` protocol.
fn parse_flare_target(app: &AppHandle, raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|err| format!("invalid url: {err}"))?;

    let (raw_path, query, fragment) = match parsed.scheme() {
        "flare" => {
            let host = parsed.host_str().unwrap_or("");
            let mut path = String::new();
            if !host.is_empty() {
                path.push('/');
                path.push_str(host);
            }
            path.push_str(parsed.path());
            (path, parsed.query().map(str::to_string), parsed.fragment().map(str::to_string))
        }
        "http" | "https" if parsed.host_str() == Some("flare.localhost") => (
            parsed.path().to_string(),
            parsed.query().map(str::to_string),
            parsed.fragment().map(str::to_string),
        ),
        other => return Err(format!("unsupported url scheme: {other}")),
    };

    let decoded = percent_encoding::percent_decode_str(&raw_path)
        .decode_utf8()
        .map_err(|_| "invalid utf-8 in url path".to_string())?
        .into_owned();

    let mut virtual_path = if decoded.is_empty() {
        "/".to_string()
    } else if decoded.starts_with('/') {
        decoded
    } else {
        format!("/{decoded}")
    };

    // Shorthand: flare://<app>/... -> /apps/<app>/...
    let root = app.state::<FlareRoot>();
    if virtual_path != "/" && !root.raw_exists(&virtual_path) {
        let trimmed = virtual_path.trim_start_matches('/');
        let (first, tail) = match trimmed.find('/') {
            Some(idx) => (&trimmed[..idx], &trimmed[idx..]),
            None => (trimmed, ""),
        };
        if !first.is_empty() {
            let candidate = format!("/apps/{first}{tail}");
            if root.raw_exists(&candidate) {
                virtual_path = candidate;
            }
        }
    }

    let mut internal =
        Url::parse("http://flare.localhost/").map_err(|err| err.to_string())?;
    internal.set_path(&virtual_path);
    if let Some(q) = query {
        internal.set_query(Some(&q));
    }
    if let Some(f) = fragment {
        internal.set_fragment(Some(&f));
    }
    Ok(internal)
}

/// Returns the `flare://` URL forwarded by a secondary instance, if any.
///
/// Mirrors `tauri-plugin-deep-link`: the URL counts only when it is the single
/// argument after the executable path, so `argv[0]` and any extra flags are ignored.
#[cfg(windows)]
fn forwarded_deep_link(argv: &[String]) -> Option<String> {
    let mut args = argv.iter().skip(1);
    let arg = args.next()?;
    if args.next().is_some() {
        return None;
    }
    let url = Url::parse(arg.trim()).ok()?;
    (url.scheme() == "flare").then(|| arg.clone())
}

/// Key used to focus an existing window for app URLs and the permission page.
fn route_for_url(url: &Url) -> Option<String> {
    let path = url.path();
    if path == "/_flare/permission" || path == "/_flare/permission/" {
        return Some("permission".to_string());
    }
    shortcuts::app_id_from_path(path).map(|app| format!("app:{app}"))
}

fn open_flare_window(app: &AppHandle, raw: &str) -> Result<(), String> {
    let url = parse_flare_target(app, raw)?;
    let route = route_for_url(&url);

    #[cfg(target_os = "android")]
    {
        // Serialize focus/create decisions so two quick launches of the same
        // app cannot race and open duplicate windows.
        let _guard = OPEN_LOCK.lock().unwrap();
        if let Some(route_key) = &route {
            let existing = app.state::<WindowRoutes>().live_label(app, route_key);
            if let Some(label) = existing {
                if platform::bring_app_to_front(&label) {
                    platform::finish_main_if_unclaimed();
                    return Ok(());
                }
                // The activity that hosted this window is gone or has no task
                // anymore: drop the stale window and open a fresh one.
                platform::finish_window(&label);
                if let Some(window) = app.get_webview_window(&label) {
                    let _ = window.close();
                }
                app.state::<WindowRoutes>().remove_label(&label);
            }
        }
        let result = create_flare_window(app, WebviewUrl::External(url), route);
        if result.is_ok() {
            platform::finish_main_if_unclaimed();
        }
        result
    }

    #[cfg(not(target_os = "android"))]
    {
        create_flare_window(app, WebviewUrl::External(url), route)
    }
}

fn handle_flare_url(app: &AppHandle, raw: &str) {
    #[cfg(target_os = "android")]
    if !platform::storage_granted() {
        app.state::<PendingUrls>()
            .0
            .lock()
            .unwrap()
            .push(raw.to_string());
        if app.webview_windows().is_empty() {
            let _ = open_permission_window(app);
        }
        return;
    }
    if let Err(err) = open_flare_window(app, raw) {
        eprintln!("[flare] failed to open {raw}: {err}");
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
async fn flare_open_window(app: AppHandle, url: String) -> Result<(), String> {
    open_flare_window(&app, &url)
}

#[tauri::command]
fn flare_close_window(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    let label = window.label().to_string();
    app.state::<WindowRoutes>().remove_label(&label);
    #[cfg(target_os = "android")]
    {
        // Closing the Rust window does not finish the hosting Android activity;
        // ask Kotlin to finish it so no blank task is left behind.
        if platform::finish_window(&label) {
            return Ok(());
        }
    }
    window.close().map_err(|err| err.to_string())
}

#[tauri::command]
fn flare_storage_status() -> bool {
    platform::storage_granted()
}

#[tauri::command]
fn flare_request_storage_permission() {
    platform::request_storage_permission();
}

#[tauri::command]
fn flare_take_pending_urls(state: State<'_, PendingUrls>) -> Vec<String> {
    let mut pending = state.0.lock().unwrap();
    std::mem::take(&mut *pending)
}

// ---------------------------------------------------------------------------
// `flare` protocol
// ---------------------------------------------------------------------------

fn html_response(status: u16, body: String) -> tauri::http::Response<Cow<'static, [u8]>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "no-cache")
        .body(Cow::Owned(body.into_bytes()))
        .unwrap()
}

fn error_page(status: u16, title: &str, message: &str, detail: &str) -> tauri::http::Response<Cow<'static, [u8]>> {
    let body = format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Flare {status} - {title}</title>\
         <style>body{{font-family:system-ui,sans-serif;background:#1e1e1e;color:#e6e6e6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}}\
         main{{max-width:42rem;padding:2rem}}h1{{margin:0 0 .5rem;font-size:1.5rem}}p{{margin:.4rem 0;color:#bdbdbd}}code{{background:#2d2d2d;padding:.15rem .35rem;border-radius:4px;word-break:break-all}}</style>\
         </head><body><main><h1>{status} {title}</h1><p>{message}</p><p><code>{detail}</code></p></main></body></html>",
        status = status,
        title = fs::html_escape(title),
        message = fs::html_escape(message),
        detail = fs::html_escape(detail),
    );
    html_response(status, body)
}

fn handle_flare_protocol(
    app: &AppHandle,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Cow<'static, [u8]>> {
    let method = request.method().as_str();
    if method != "GET" && method != "HEAD" {
        return error_page(405, "Method Not Allowed", "Only GET and HEAD are supported.", method);
    }

    let root = app.state::<FlareRoot>();
    let raw_path = request.uri().path();
    if raw_path == "/_flare/permission" || raw_path == "/_flare/permission/" {
        let body = if method == "HEAD" {
            String::new()
        } else {
            PERMISSION_PAGE.to_string()
        };
        return html_response(200, body);
    }
    if raw_path == "/_flare/icon.png" {
        let body = if method == "HEAD" {
            Vec::new()
        } else {
            FALLBACK_ICON_PNG.to_vec()
        };
        return tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", "image/png")
            .header("Cache-Control", "no-cache")
            .body(Cow::Owned(body))
            .unwrap();
    }
    let decoded = match percent_encoding::percent_decode_str(raw_path).decode_utf8() {
        Ok(value) => value.into_owned(),
        Err(_) => {
            return error_page(400, "Bad Request", "Path is not valid UTF-8.", raw_path);
        }
    };
    let mut virtual_path = if decoded.is_empty() {
        "/".to_string()
    } else if decoded.starts_with('/') {
        decoded
    } else {
        format!("/{decoded}")
    };

    let physical = match root.resolve(&virtual_path) {
        Ok(path) => path,
        Err(err) => {
            let status = if err.code == "EACCES" || err.code == "EPERM" { 403 } else { 400 };
            return error_page(
                status,
                if status == 403 { "Forbidden" } else { "Bad Request" },
                &err.message,
                &format!(
                    "{}{}",
                    root.root_display(),
                    virtual_path
                ),
            );
        }
    };

    let mut physical = physical;
    match std::fs::symlink_metadata(&physical) {
        Ok(meta) if meta.is_dir() => {
            physical = physical.join("index.html");
            if !virtual_path.ends_with('/') {
                virtual_path.push('/');
            }
            virtual_path.push_str("index.html");
        }
        Ok(meta) if meta.file_type().is_symlink() => {
            return error_page(
                403,
                "Forbidden",
                "Symbolic links are not supported.",
                &format!("{}{}", root.root_display(), virtual_path),
            );
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return error_page(
                404,
                "Not Found",
                "The requested file does not exist inside the Flare folder.",
                &format!("{}{}", root.root_display(), virtual_path),
            );
        }
        Err(err) => {
            return error_page(500, "Error", &err.to_string(), &virtual_path);
        }
    }

    match std::fs::symlink_metadata(&physical) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return error_page(
                403,
                "Forbidden",
                "Symbolic links are not supported.",
                &format!("{}{}", root.root_display(), virtual_path),
            );
        }
        Ok(meta) if meta.is_dir() => {
            return error_page(
                404,
                "Not Found",
                "No index.html found for this directory.",
                &format!("{}{}", root.root_display(), virtual_path),
            );
        }
        Ok(_) => {}
        Err(_) => {
            return error_page(
                404,
                "Not Found",
                "The requested file does not exist inside the Flare folder.",
                &format!("{}{}", root.root_display(), virtual_path),
            );
        }
    }

    let bytes = match std::fs::read(&physical) {
        Ok(bytes) => bytes,
        Err(err) => {
            return error_page(
                500,
                "Error",
                &err.to_string(),
                &format!("{}{}", root.root_display(), virtual_path),
            );
        }
    };

    let content_type = fs::mime_for_path(&physical);
    let body = if method == "HEAD" { Vec::new() } else { bytes };
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", content_type)
        .header("Cache-Control", "no-cache")
        .body(Cow::Owned(body))
        .unwrap()
}

// ---------------------------------------------------------------------------
// App bootstrap
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let http_client = http::HttpClient::new().expect("failed to initialize HTTP client");
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(FlareRoot::new())
        .manage(PendingUrls(Mutex::new(Vec::new())))
        .manage(WindowRoutes::default())
        .manage(http_client)
        .invoke_handler(tauri::generate_handler![
            fs::flare_fs_read,
            fs::flare_fs_write,
            fs::flare_fs_append,
            fs::flare_fs_stat,
            fs::flare_fs_readdir,
            fs::flare_fs_mkdir,
            fs::flare_fs_rmdir,
            fs::flare_fs_unlink,
            fs::flare_fs_rename,
            fs::flare_fs_copy,
            fs::flare_fs_chmod,
            fs::flare_fs_root,
            shortcuts::flare_apps_list,
            shortcuts::flare_shortcuts_install,
            flare_open_window,
            flare_close_window,
            flare_storage_status,
            flare_request_storage_permission,
            flare_take_pending_urls,
            sensors::flare_steps_status,
            sensors::flare_steps_request_permission,
            sensors::flare_steps_start,
            sensors::flare_steps_stop,
            sensors::flare_steps_read,
            sensors::flare_probe_start,
            sensors::flare_probe_stop,
            sensors::flare_probe_read,
            http::flare_http_request,
        ]);

    // Android intents are delivered natively through `FlareBridge` instead of
    // the deep-link plugin: the plugin only reads the launch intent when the
    // first webview loads, which is too late for the initial window.
    #[cfg(not(target_os = "android"))]
    {
        builder = builder.plugin(tauri_plugin_deep_link::init());
    }

    #[cfg(windows)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // With the `deep-link` feature enabled, a forwarded `flare://` URL is
            // delivered to the deep-link plugin first, which opens a new window
            // via on_open_url. A bare `flare.exe` launch forwards no URL at all,
            // so open the default Flare window just like a cold start does.
            if forwarded_deep_link(&argv).is_none() {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = open_default_app_window(&app) {
                        eprintln!("[flare] failed to open default window: {err}");
                    }
                });
            }
        }));
    }

    builder
        .register_uri_scheme_protocol("flare", |ctx, request| {
            handle_flare_protocol(ctx.app_handle(), &request)
        })
        .setup(|app| {
            let handle = app.handle().clone();

            let root = app.state::<FlareRoot>().inner().clone();
            platform::seed_runtime_files(&root);

            #[cfg(desktop)]
            app.manage(window_sizes::WindowSizes::load(&handle));

            #[cfg(not(target_os = "android"))]
            {
                let event_handle = handle.clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        let app_handle = event_handle.clone();
                        let raw = url.to_string();
                        tauri::async_runtime::spawn(async move {
                            handle_flare_url(&app_handle, &raw);
                        });
                    }
                });

                let initial: Vec<String> = app
                    .deep_link()
                    .get_current()
                    .ok()
                    .flatten()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|url| url.to_string())
                    .collect();

                let setup_err = |msg: String| -> Box<dyn std::error::Error> {
                    Box::new(std::io::Error::new(std::io::ErrorKind::Other, msg))
                };

                if initial.is_empty() {
                    open_default_app_window(&handle).map_err(setup_err)?;
                } else {
                    let _ = &setup_err;
                    for url in &initial {
                        if let Err(err) = open_flare_window(&handle, url) {
                            eprintln!("[flare] failed to open {url}: {err}");
                        }
                    }
                }
            }

            #[cfg(target_os = "android")]
            {
                let initial = android::install(&handle);
                if initial.is_empty() {
                    handle_flare_url(&handle, DEFAULT_APP_URL);
                } else {
                    for url in &initial {
                        handle_flare_url(&handle, url);
                    }
                }
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Flare");
}

// Keep FsError referenced on all platforms for command error serialization.
#[allow(dead_code)]
fn _assert_fs_error_serializable(err: FsError) -> FsError {
    err
}
