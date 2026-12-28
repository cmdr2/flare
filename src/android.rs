//! Android intent bridge.
//!
//! `MainActivity` forwards every launch/re-launch URL to Rust through the JNI
//! entry point below. The URL may arrive before the Tauri runtime has finished
//! `setup()`, so it is queued until [`install`] hands out the app handle.

use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

use jni::objects::{JClass, JString};
use jni::JNIEnv;
use tauri::AppHandle;

use crate::handle_flare_url;

struct BridgeState {
    app: Option<AppHandle>,
    pending: Vec<String>,
    launch_seen: bool,
}

struct Bridge {
    state: Mutex<BridgeState>,
    cv: Condvar,
}

fn bridge() -> &'static Bridge {
    static BRIDGE: OnceLock<Bridge> = OnceLock::new();
    BRIDGE.get_or_init(|| Bridge {
        state: Mutex::new(BridgeState {
            app: None,
            pending: Vec::new(),
            launch_seen: false,
        }),
        cv: Condvar::new(),
    })
}

/// Called once from `setup()` on the Tauri thread. Waits briefly for the launch
/// URL pushed by `MainActivity.onCreate`, installs the app handle and returns
/// any queued URLs.
pub fn install(app: &AppHandle) -> Vec<String> {
    let bridge = bridge();
    let mut state = bridge.state.lock().unwrap();
    if !state.launch_seen {
        let (guard, timeout) = bridge
            .cv
            .wait_timeout(state, Duration::from_millis(2000))
            .unwrap();
        state = guard;
        if timeout.timed_out() && !state.launch_seen {
            eprintln!("[flare] android: launch intent was not delivered; using default window");
        }
    }
    state.app = Some(app.clone());
    std::mem::take(&mut state.pending)
}

/// `com.flare.runtime.FlareBridge.openUrl(String)`.
#[no_mangle]
pub extern "system" fn Java_com_flare_runtime_FlareBridge_openUrl<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    url: JString<'local>,
) {
    let url: String = match env.get_string(&url) {
        Ok(value) => value.into(),
        Err(_) => return,
    };

    let bridge = bridge();
    let app = {
        let mut state = bridge.state.lock().unwrap();
        state.launch_seen = true;
        if let Some(app) = &state.app {
            Some(app.clone())
        } else {
            state.pending.push(url.clone());
            None
        }
    };
    bridge.cv.notify_all();

    if let Some(app) = app {
        tauri::async_runtime::spawn(async move {
            handle_flare_url(&app, &url);
        });
    }
}
