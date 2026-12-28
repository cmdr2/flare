use crate::fs::FlareRoot;
use include_dir::{include_dir, Dir};

static STARTER_APPS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/flare/apps");
static STARTER_LIBS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/flare/libs");
const STARTER_FS_JS: &[u8] = include_bytes!("../flare/libs/flare/fs.js");

const RUNTIME_VERSION_MARKER: &str = "/libs/flare/.flare-version";
const RUNTIME_VERSION: &str = env!("CARGO_PKG_VERSION");

fn write_file(root: &FlareRoot, virtual_path: &str, bytes: &[u8], overwrite: bool) {
    let path = match root.resolve(virtual_path) {
        Ok(path) => path,
        Err(err) => {
            eprintln!(
                "[flare] seed: cannot resolve {virtual_path}: {}",
                err.message
            );
            return;
        }
    };
    if !overwrite && path.exists() {
        return;
    }
    if let Some(parent) = path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            eprintln!("[flare] seed: mkdir failed for {virtual_path}: {err}");
            return;
        }
    }
    if let Err(err) = std::fs::write(&path, bytes) {
        eprintln!("[flare] seed: write failed for {virtual_path}: {err}");
    }
}

fn seed_tree(root: &FlareRoot, dir: &Dir<'_>, virtual_dir: &str, overwrite: bool) {
    let virtual_dir = virtual_dir.trim_end_matches('/');
    if virtual_dir.is_empty() {
        if let Ok(path) = root.resolve("/") {
            let _ = std::fs::create_dir_all(path);
        }
    } else if let Ok(path) = root.resolve(virtual_dir) {
        if let Err(err) = std::fs::create_dir_all(&path) {
            eprintln!("[flare] seed: mkdir failed for {virtual_dir}: {err}");
        }
    }

    for file in dir.files() {
        let Some(name) = file.path().file_name() else {
            continue;
        };
        let virtual_path = format!("{virtual_dir}/{}", name.to_string_lossy());
        if let Some(contents) = file.contents().into() {
            write_file(root, &virtual_path, contents, overwrite);
        }
    }

    for subdir in dir.dirs() {
        let Some(name) = subdir.path().file_name() else {
            continue;
        };
        let child_virtual = format!("{virtual_dir}/{}", name.to_string_lossy());
        seed_tree(root, subdir, &child_virtual, overwrite);
    }
}

/// Seeds the Flare folder from the bundled starter tree (`flare/`).
/// Starter files are only added when missing; runtime-owned files are refreshed
/// when the bundled runtime version changes. User files are never deleted.
pub fn seed_runtime_files(root: &FlareRoot) {
    // Always ensure the home folder exists.
    if let Ok(home) = root.resolve("/home") {
        let _ = std::fs::create_dir_all(home);
    }

    let marker_path = root.resolve(RUNTIME_VERSION_MARKER).ok();
    let current_marker = marker_path
        .as_ref()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let version_changed = current_marker.trim() != RUNTIME_VERSION;

    // Copy starter apps/libs; on a runtime version change, refresh starter files.
    seed_tree(root, &STARTER_APPS, "/apps", version_changed);
    seed_tree(root, &STARTER_LIBS, "/libs", version_changed);

    if version_changed {
        write_file(root, "/libs/flare/fs.js", STARTER_FS_JS, true);
        write_file(root, RUNTIME_VERSION_MARKER, RUNTIME_VERSION.as_bytes(), true);
    }
}

// ---------------------------------------------------------------------------
// Storage access (Android "All files access", no-op elsewhere) and Android
// window/activity helpers.
// ---------------------------------------------------------------------------

#[cfg(not(target_os = "android"))]
pub fn storage_granted() -> bool {
    true
}

#[cfg(not(target_os = "android"))]
pub fn request_storage_permission() {}

#[cfg(target_os = "android")]
mod android {
    use jni::objects::{GlobalRef, JObject, JString, JValue};
    use jni::JavaVM;

    const FLARE_WINDOWS_CLASS: &str = "com.flare.runtime.FlareWindows";

    fn with_env<R>(
        callback: impl for<'a, 'local> FnOnce(
            &'a mut jni::JNIEnv<'local>,
            &'a JObject<'local>,
        ) -> Result<R, jni::errors::Error>,
    ) -> Option<R> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm() as *mut jni::sys::JavaVM) }.ok()?;
        let mut guard = vm.attach_current_thread().ok()?;
        let env: &mut jni::JNIEnv<'_> = &mut guard;
        let context = unsafe { JObject::from_raw(ctx.context() as jni::sys::jobject) };
        match callback(env, &context) {
            Ok(value) => Some(value),
            Err(err) => {
                if matches!(err, jni::errors::Error::JavaException) {
                    let _ = env.exception_clear();
                }
                None
            }
        }
    }

    fn load_class<'local>(
        env: &mut jni::JNIEnv<'local>,
        context: &JObject<'local>,
        name: &str,
    ) -> Result<GlobalRef, jni::errors::Error> {
        let loader = env
            .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let class_name = env.new_string(name)?;
        let class_obj = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&JObject::from(class_name))],
            )?
            .l()?;
        env.new_global_ref(class_obj)
    }

    fn call_windows_void(name: &str, sig: &str) {
        let _ = with_env(|env, context| {
            let class = load_class(env, context, FLARE_WINDOWS_CLASS)?;
            env.call_static_method(&class, name, sig, &[])?;
            Ok(())
        });
    }

    fn call_windows_void_arg(name: &str, sig: &str, value: &str) {
        let _ = with_env(|env, context| {
            let class = load_class(env, context, FLARE_WINDOWS_CLASS)?;
            let value = env.new_string(value)?;
            env.call_static_method(
                &class,
                name,
                sig,
                &[JValue::Object(&JObject::from(value))],
            )?;
            Ok(())
        });
    }

    fn call_windows_bool_arg(name: &str, sig: &str, value: &str) -> bool {
        with_env(|env, context| {
            let class = load_class(env, context, FLARE_WINDOWS_CLASS)?;
            let value = env.new_string(value)?;
            let result = env.call_static_method(
                &class,
                name,
                sig,
                &[JValue::Object(&JObject::from(value))],
            )?;
            result.z()
        })
        .unwrap_or(false)
    }

    pub fn storage_granted() -> bool {
        with_env(|env, context| {
            let environment = load_class(env, context, "android.os.Environment")?;
            let value =
                env.call_static_method(&environment, "isExternalStorageManager", "()Z", &[])?;
            Ok(value.z()?)
        })
        .unwrap_or(false)
    }

    pub fn claim_main_activity() -> bool {
        with_env(|env, context| {
            let class = load_class(env, context, FLARE_WINDOWS_CLASS)?;
            let result = env.call_static_method(&class, "claimMain", "()Z", &[])?;
            Ok(result.z()?)
        })
        .unwrap_or(false)
    }

    pub fn release_main_activity() {
        call_windows_void("releaseMain", "()V");
    }

    pub fn bind_main_activity(label: &str) {
        call_windows_void_arg("bindMain", "(Ljava/lang/String;)V", label);
    }

    pub fn expect_window(label: &str) {
        call_windows_void_arg("expect", "(Ljava/lang/String;)V", label);
    }

    pub fn cancel_expect_window(label: &str) {
        call_windows_void_arg("cancelExpect", "(Ljava/lang/String;)V", label);
    }

    pub fn bring_app_to_front(label: &str) -> bool {
        with_env(|env, context| {
            let class = load_class(env, context, FLARE_WINDOWS_CLASS)?;
            let label = env.new_string(label)?;
            let result = env.call_static_method(
                &class,
                "bringToFront",
                "(Landroid/content/Context;Ljava/lang/String;)Z",
                &[
                    JValue::Object(context),
                    JValue::Object(&JObject::from(label)),
                ],
            )?;
            result.z()
        })
        .unwrap_or(false)
    }

    pub fn finish_window(label: &str) -> bool {
        call_windows_bool_arg("finishWindow", "(Ljava/lang/String;)Z", label)
    }

    pub fn finish_main_if_unclaimed() {
        call_windows_void("finishMainIfUnclaimed", "()V");
    }

    pub fn request_storage_permission() {
        let _ = with_env(|env, context| {
            let settings = load_class(env, context, "android.provider.Settings")?;
            let intent_class = load_class(env, context, "android.content.Intent")?;
            let uri_class = load_class(env, context, "android.net.Uri")?;
            let action = env
                .get_static_field(
                    &settings,
                    "ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION",
                    "Ljava/lang/String;",
                )?
                .l()?;
            let package = env
                .call_method(context, "getPackageName", "()Ljava/lang/String;", &[])?
                .l()?;
            let package_str: String = env.get_string(&JString::from(package))?.into();
            let uri_string = format!("package:{package_str}");
            let uri_java = env.new_string(uri_string)?;
            let uri = env
                .call_static_method(
                    &uri_class,
                    "parse",
                    "(Ljava/lang/String;)Landroid/net/Uri;",
                    &[JValue::Object(&JObject::from(uri_java))],
                )?
                .l()?;
            let intent = env.new_object(
                &intent_class,
                "(Ljava/lang/String;Landroid/net/Uri;)V",
                &[JValue::Object(&action), JValue::Object(&uri)],
            )?;
            let flag = env
                .get_static_field(&intent_class, "FLAG_ACTIVITY_NEW_TASK", "I")?
                .i()?;
            env.call_method(
                &intent,
                "addFlags",
                "(I)Landroid/content/Intent;",
                &[JValue::Int(flag)],
            )?;
            env.call_method(
                context,
                "startActivity",
                "(Landroid/content/Intent;)V",
                &[JValue::Object(&intent)],
            )?;
            Ok(())
        });
    }
}

#[cfg(target_os = "android")]
pub fn storage_granted() -> bool {
    android::storage_granted()
}

#[cfg(target_os = "android")]
pub fn request_storage_permission() {
    android::request_storage_permission()
}

#[cfg(target_os = "android")]
pub fn claim_main_activity() -> bool {
    android::claim_main_activity()
}

#[cfg(target_os = "android")]
pub fn release_main_activity() {
    android::release_main_activity()
}

#[cfg(target_os = "android")]
pub fn bind_main_activity(label: &str) {
    android::bind_main_activity(label)
}

#[cfg(target_os = "android")]
pub fn expect_window(label: &str) {
    android::expect_window(label)
}

#[cfg(target_os = "android")]
pub fn cancel_expect_window(label: &str) {
    android::cancel_expect_window(label)
}

#[cfg(target_os = "android")]
pub fn bring_app_to_front(label: &str) -> bool {
    android::bring_app_to_front(label)
}

#[cfg(target_os = "android")]
pub fn finish_window(label: &str) -> bool {
    android::finish_window(label)
}

#[cfg(target_os = "android")]
pub fn finish_main_if_unclaimed() {
    android::finish_main_if_unclaimed()
}
