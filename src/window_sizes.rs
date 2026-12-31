//! Persists per-app window sizes so reopening a window restores the size it
//! had when it was last closed.
//!
//! Sizes are stored in logical pixels (DPI independent) keyed by the window's
//! route (`app:<id>`, `permission`, or the URL path for anything else) in a
//! small JSON file inside the app config directory.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewWindow, WindowEvent};

const FILE_NAME: &str = "window_sizes.json";
const MIN_WIDTH: f64 = 320.0;
const MIN_HEIGHT: f64 = 240.0;
const MAX_WIDTH: f64 = 16384.0;
const MAX_HEIGHT: f64 = 16384.0;
/// Minimum gap between writes while a window is being dragged/resized.
const SAVE_INTERVAL: Duration = Duration::from_millis(300);

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct WindowSize {
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub maximized: bool,
}

impl WindowSize {
    fn is_sane(&self) -> bool {
        self.width.is_finite()
            && self.height.is_finite()
            && self.width >= MIN_WIDTH
            && self.height >= MIN_HEIGHT
            && self.width <= MAX_WIDTH
            && self.height <= MAX_HEIGHT
    }
}

struct Inner {
    path: Option<PathBuf>,
    entries: Mutex<HashMap<String, WindowSize>>,
    dirty: AtomicBool,
    last_save: Mutex<Instant>,
}

#[derive(Clone)]
pub struct WindowSizes {
    inner: Arc<Inner>,
}

impl WindowSizes {
    pub fn load(app: &tauri::AppHandle) -> Self {
        let path = app.path().app_config_dir().ok().map(|dir| dir.join(FILE_NAME));
        let entries = path
            .as_ref()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| {
                serde_json::from_slice::<HashMap<String, WindowSize>>(bytes.as_slice()).ok()
            })
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, size)| size.is_sane())
            .collect();
        // Allow the first record() to write immediately.
        let last_save = Instant::now()
            .checked_sub(SAVE_INTERVAL)
            .unwrap_or_else(Instant::now);
        Self {
            inner: Arc::new(Inner {
                path,
                entries: Mutex::new(entries),
                dirty: AtomicBool::new(false),
                last_save: Mutex::new(last_save),
            }),
        }
    }

    pub fn get(&self, key: &str) -> Option<WindowSize> {
        self.inner.entries.lock().unwrap().get(key).copied()
    }

    /// Stores `size` for `key` if it is usable and differs from what is stored.
    fn record(&self, key: &str, size: WindowSize) {
        if !size.is_sane() {
            return;
        }
        {
            let mut entries = self.inner.entries.lock().unwrap();
            if let Some(existing) = entries.get(key) {
                if existing.maximized == size.maximized
                    && (existing.width - size.width).abs() < 1.0
                    && (existing.height - size.height).abs() < 1.0
                {
                    return;
                }
            }
            entries.insert(key.to_string(), size);
        }
        self.inner.dirty.store(true, Ordering::SeqCst);

        let mut last = self.inner.last_save.lock().unwrap();
        if last.elapsed() < SAVE_INTERVAL {
            return;
        }
        *last = Instant::now();
        drop(last);
        self.save_now();
    }

    /// Writes pending changes immediately (used when a window closes).
    pub fn flush(&self) {
        self.save_now();
    }

    fn save_now(&self) {
        if !self.inner.dirty.swap(false, Ordering::SeqCst) {
            return;
        }
        let Some(path) = &self.inner.path else {
            return;
        };
        let snapshot = self.inner.entries.lock().unwrap().clone();
        let Ok(json) = serde_json::to_vec_pretty(&snapshot) else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

/// Records the window's size whenever it is resized, maximized or closed.
pub fn track_window(window: &WebviewWindow, sizes: &WindowSizes, key: &str) {
    let handle = window.clone();
    let sizes = sizes.clone();
    let key = key.to_string();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            record_current(&handle, &sizes, &key);
        }
        WindowEvent::CloseRequested { .. } => {
            record_current(&handle, &sizes, &key);
            sizes.flush();
        }
        WindowEvent::Destroyed => sizes.flush(),
        _ => {}
    });
}

fn record_current(window: &WebviewWindow, sizes: &WindowSizes, key: &str) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }

    if window.is_maximized().unwrap_or(false) {
        // A maximized window fills the monitor: remember that it was maximized
        // but keep the last normal size for when the user un-maximizes it.
        let previous = sizes.get(key).unwrap_or(WindowSize {
            width: crate::DEFAULT_WINDOW_WIDTH,
            height: crate::DEFAULT_WINDOW_HEIGHT,
            maximized: true,
        });
        sizes.record(
            key,
            WindowSize {
                maximized: true,
                ..previous
            },
        );
        return;
    }

    let Ok(physical) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    sizes.record(
        key,
        WindowSize {
            width: physical.width as f64 / scale,
            height: physical.height as f64 / scale,
            maximized: false,
        },
    );
}
