package com.flare.runtime

import android.os.Bundle

/**
 * Hosts one Flare webview window in its own task. Every window beyond the
 * first one attached to MainActivity uses this activity.
 */
class FlareWebActivity : FlareHostActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        FlareWindows.claimWindow(this)
        super.onCreate(savedInstanceState)
    }

    override fun onDestroy() {
        FlareWindows.unregister(this)
        super.onDestroy()
    }
}
