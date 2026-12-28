//! Android intent bridge.
//!
//! `MainActivity` forwards every launch/re-launch URL to Rust through the JNI
//! entry point below. The URL may arrive before the Tauri runtime has finished
//! `setup()`, so it is queued until [`install`] hands out the app handle.

use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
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

/// Reads the launch URL that `MainActivity.onCreate` stashed before calling
/// `super.onCreate()`. Rust `setup()` runs inside that `super` call, so the URL
/// has to be pulled rather than waited for.
fn take_stashed_launch_url() -> Option<String> {
    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm() as *mut jni::sys::JavaVM) }.ok()?;
    let mut guard = vm.attach_current_thread().ok()?;
    let env: &mut JNIEnv<'_> = &mut guard;
    let context = unsafe { JObject::from_raw(ctx.context() as jni::sys::jobject) };
    let result = (|| -> Result<Option<String>, jni::errors::Error> {
        // Resolve through the app's class loader: setup may run on a native
        // thread whose FindClass only sees the boot classpath.
        let loader = env
            .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let class_name = env.new_string("com.flare.runtime.FlareBridge")?;
        let class_obj = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&JObject::from(class_name))],
            )?
            .l()?;
        let class: GlobalRef = env.new_global_ref(class_obj)?;
        let value = env.call_static_method(&class, "takeLaunchUrl", "()Ljava/lang/String;", &[])?;
        let obj = value.l()?;
        if obj.is_null() {
            return Ok(None);
        }
        let url: String = env.get_string(&JString::from(obj))?.into();
        Ok(Some(url))
    })();
    match result {
        Ok(url) => url,
        Err(err) => {
            if matches!(err, jni::errors::Error::JavaException) {
                let _ = env.exception_clear();
            }
            eprintln!("[flare] android: takeLaunchUrl failed: {err}");
            None
        }
    }
}

/// Called once from `setup()` on the Tauri thread. Picks up the launch URL
/// stashed by `MainActivity.onCreate` (or waits briefly for `openUrl` if none
/// was stashed), installs the app handle and returns any queued URLs.
pub fn install(app: &AppHandle) -> Vec<String> {
    let stashed = take_stashed_launch_url();
    let bridge = bridge();
    let mut state = bridge.state.lock().unwrap();
    if let Some(url) = stashed {
        if !state.launch_seen {
            state.launch_seen = true;
            state.pending.push(url);
        }
    }
    if !state.launch_seen {
        let (guard, timeout) = bridge
            .cv
            .wait_timeout(state, Duration::from_millis(500))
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
