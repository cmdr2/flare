package com.flare.runtime

import android.content.Intent
import android.os.Bundle

/**
 * Entry point for launcher taps and `flare://` deep links (shortcuts).
 *
 * The launch intent is handed to the Rust runtime, which either attaches a
 * window to this activity (cold start) or focuses/opens the requested app
 * window elsewhere (in which case this activity finishes itself).
 */
class MainActivity : FlareHostActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        FlareWindows.attachMain(this)
        val launchUrl = FlareIntents.targetUrl(intent)
        super.onCreate(savedInstanceState)
        FlareBridge.openUrl(launchUrl)
    }

    override fun onNewIntent(intent: Intent) {
        setIntent(intent)
        super.onNewIntent(intent)
        FlareBridge.openUrl(FlareIntents.targetUrl(intent))
    }

    override fun onDestroy() {
        FlareWindows.detachMain(this)
        super.onDestroy()
    }
}
