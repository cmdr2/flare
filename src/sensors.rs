//! Sensor bridges for live pace estimation and telemetry.
//!
//! On Android the step commands forward to `com.flare.runtime.FlareStepCounter`,
//! which wraps the hardware step sensor (`TYPE_STEP_COUNTER`, falling back to
//! `TYPE_STEP_DETECTOR`). The probe commands forward to
//! `com.flare.runtime.FlareProbe`, a temporary instrumentation bridge exposing
//! raw accelerometer / rotation / step-detector samples plus screen-lock and
//! power state. Other platforms report these features as unavailable.

use serde_json::{json, Value};

fn unavailable(reason: &str) -> Value {
    json!({
        "available": false,
        "permission": "unavailable",
        "running": false,
        "reason": reason,
    })
}

fn empty_read() -> Value {
    json!({
        "running": false,
        "sessionSteps": 0.0,
        "nowMs": 0,
        "dropped": 0,
        "samples": [],
    })
}

fn empty_probe_read() -> Value {
    json!({
        "running": false,
        "nowMs": 0,
        "interactive": false,
        "keyguard": false,
        "idle": false,
        "powerSave": false,
        "accel": false,
        "rot": false,
        "detector": false,
        "events": [],
        "accelSamples": [],
        "rotSamples": [],
        "detectorSamples": [],
    })
}

#[tauri::command]
pub fn flare_steps_status() -> Value {
    #[cfg(target_os = "android")]
    {
        match android::status() {
            Ok(raw) => {
                serde_json::from_str(&raw).unwrap_or_else(|_| unavailable("invalid sensor status"))
            }
            Err(err) => unavailable(&err),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        unavailable("Step counter is only available on Android")
    }
}

#[tauri::command]
pub fn flare_steps_request_permission() {
    #[cfg(target_os = "android")]
    {
        let _ = android::request_permission();
    }
}

#[tauri::command]
pub fn flare_steps_start() -> bool {
    #[cfg(target_os = "android")]
    {
        android::start().unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

#[tauri::command]
pub fn flare_steps_stop() {
    #[cfg(target_os = "android")]
    {
        let _ = android::stop();
    }
}

#[tauri::command]
pub fn flare_steps_read() -> Value {
    #[cfg(target_os = "android")]
    {
        match android::read() {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|_| empty_read()),
            Err(_) => empty_read(),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        empty_read()
    }
}

#[tauri::command]
pub fn flare_probe_start() -> Value {
    #[cfg(target_os = "android")]
    {
        match android::probe_start() {
            Ok(true) => json!({ "ok": true }),
            Ok(false) => json!({ "ok": false, "error": "probe start returned false" }),
            Err(err) => json!({ "ok": false, "error": err }),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        json!({ "ok": false, "error": "probe is only available on Android" })
    }
}

#[tauri::command]
pub fn flare_probe_stop() {
    #[cfg(target_os = "android")]
    {
        let _ = android::probe_stop();
    }
}

#[tauri::command]
pub fn flare_probe_read() -> Value {
    #[cfg(target_os = "android")]
    {
        match android::probe_read() {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|_| empty_probe_read()),
            Err(_) => empty_probe_read(),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        empty_probe_read()
    }
}

#[cfg(target_os = "android")]
mod android {
    use jni::objects::{GlobalRef, JObject, JString, JValue};
    use jni::JavaVM;

    const STEP_CLASS: &str = "com.flare.runtime.FlareStepCounter";
    const PROBE_CLASS: &str = "com.flare.runtime.FlareProbe";

    fn with_env<R>(
        callback: impl for<'a, 'local> FnOnce(
            &'a mut jni::JNIEnv<'local>,
            &'a JObject<'local>,
        ) -> Result<R, jni::errors::Error>,
    ) -> Result<R, String> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm() as *mut jni::sys::JavaVM) }
            .map_err(|err| format!("jvm unavailable: {err}"))?;
        let mut guard = vm
            .attach_current_thread()
            .map_err(|err| format!("jvm attach failed: {err}"))?;
        let env: &mut jni::JNIEnv<'_> = &mut guard;
        let context = unsafe { JObject::from_raw(ctx.context() as jni::sys::jobject) };
        match callback(env, &context) {
            Ok(value) => Ok(value),
            Err(err) => {
                if matches!(err, jni::errors::Error::JavaException) {
                    let _ = env.exception_clear();
                }
                Err(format!("android bridge error: {err}"))
            }
        }
    }

    fn load_class<'local>(
        env: &mut jni::JNIEnv<'local>,
        context: &JObject<'local>,
        class: &str,
    ) -> Result<GlobalRef, jni::errors::Error> {
        // Resolve through the app's class loader: the call may run on a native
        // thread whose FindClass only sees the boot classpath.
        let loader = env
            .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let class_name = env.new_string(class)?;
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

    pub fn status() -> Result<String, String> {
        with_env(|env, context| {
            let class = load_class(env, context, STEP_CLASS)?;
            let result = env.call_static_method(
                &class,
                "status",
                "(Landroid/content/Context;)Ljava/lang/String;",
                &[JValue::Object(context)],
            )?;
            let obj = result.l()?;
            if obj.is_null() {
                return Ok(String::new());
            }
            let value: String = env.get_string(&JString::from(obj))?.into();
            Ok(value)
        })
    }

    pub fn request_permission() -> Result<(), String> {
        with_env(|env, context| {
            let class = load_class(env, context, STEP_CLASS)?;
            env.call_static_method(
                &class,
                "requestPermission",
                "(Landroid/content/Context;)V",
                &[JValue::Object(context)],
            )?;
            Ok(())
        })
    }

    pub fn start() -> Result<bool, String> {
        with_env(|env, context| {
            let class = load_class(env, context, STEP_CLASS)?;
            let result = env.call_static_method(
                &class,
                "start",
                "(Landroid/content/Context;)Z",
                &[JValue::Object(context)],
            )?;
            Ok(result.z()?)
        })
    }

    pub fn stop() -> Result<(), String> {
        with_env(|env, context| {
            let class = load_class(env, context, STEP_CLASS)?;
            env.call_static_method(&class, "stop", "()V", &[])?;
            Ok(())
        })
    }

    pub fn read() -> Result<String, String> {
        with_env(|env, context| {
            let class = load_class(env, context, STEP_CLASS)?;
            let result =
                env.call_static_method(&class, "read", "()Ljava/lang/String;", &[])?;
            let obj = result.l()?;
            if obj.is_null() {
                return Ok(String::new());
            }
            let value: String = env.get_string(&JString::from(obj))?.into();
            Ok(value)
        })
    }

    pub fn probe_start() -> Result<bool, String> {
        with_env(|env, context| {
            let class = load_class(env, context, PROBE_CLASS)?;
            let result = env.call_static_method(
                &class,
                "start",
                "(Landroid/content/Context;)Z",
                &[JValue::Object(context)],
            )?;
            Ok(result.z()?)
        })
    }

    pub fn probe_stop() -> Result<(), String> {
        with_env(|env, context| {
            let class = load_class(env, context, PROBE_CLASS)?;
            env.call_static_method(&class, "stop", "()V", &[])?;
            Ok(())
        })
    }

    pub fn probe_read() -> Result<String, String> {
        with_env(|env, context| {
            let class = load_class(env, context, PROBE_CLASS)?;
            let result =
                env.call_static_method(&class, "read", "()Ljava/lang/String;", &[])?;
            let obj = result.l()?;
            if obj.is_null() {
                return Ok(String::new());
            }
            let value: String = env.get_string(&JString::from(obj))?.into();
            Ok(value)
        })
    }
}
