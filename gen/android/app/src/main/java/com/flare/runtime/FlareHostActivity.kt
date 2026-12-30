package com.flare.runtime

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Shared edge-to-edge setup for activities that host Flare webview windows. */
abstract class FlareHostActivity : TauriActivity() {
    override fun onResume() {
        super.onResume()
        FlareWindows.setForeground(this)
        FlareProbe.noteLifecycle("resume")
    }

    override fun onPause() {
        FlareWindows.clearForeground(this)
        FlareProbe.noteLifecycle("pause")
        super.onPause()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val root = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            // The padding already keeps the webview between the system bars.
            // Clear those insets before they reach the webview so it does not
            // report them again through env(safe-area-inset-*), which would
            // make apps that handle safe areas pad twice.
            WindowInsetsCompat.Builder(windowInsets)
                .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.NONE)
                .setInsets(WindowInsetsCompat.Type.displayCutout(), Insets.NONE)
                .build()
        }
        ViewCompat.requestApplyInsets(root)
    }
}
