package com.flare.runtime

/**
 * Native bridge into the Rust runtime. `openUrl` hands a `flare://` URL to the
 * runtime, which opens a new window or focuses the existing window for that app.
 */
object FlareBridge {
    private var stashedLaunchUrl: String? = null

    /**
     * Stores the cold-start launch URL before `super.onCreate()`, because the
     * Rust runtime's `setup()` runs inside that call and would otherwise block
     * waiting for the intent to be forwarded.
     */
    @JvmStatic
    fun stashLaunchUrl(url: String) {
        stashedLaunchUrl = url
    }

    /** Called from Rust during cold-start setup to consume the stashed URL. */
    @JvmStatic
    fun takeLaunchUrl(): String? {
        val url = stashedLaunchUrl
        stashedLaunchUrl = null
        return url
    }

    /**
     * Forwards the launch URL after `super.onCreate()`. On cold start Rust has
     * already consumed the stashed URL, so this is a no-op; on a warm relaunch
     * in an existing process it delivers the URL now.
     */
    @JvmStatic
    fun deliverLaunchUrl(url: String) {
        if (stashedLaunchUrl == null) {
            return
        }
        stashedLaunchUrl = null
        openUrl(url)
    }

    @JvmStatic
    external fun openUrl(url: String)
}
