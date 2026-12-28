package com.flare.runtime

/**
 * Native bridge into the Rust runtime. `openUrl` hands a `flare://` URL to the
 * runtime, which opens a new window or focuses the existing window for that app.
 */
object FlareBridge {
    @JvmStatic
    external fun openUrl(url: String)
}
