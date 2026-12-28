package com.flare.runtime

import android.content.Intent

/**
 * Resolves the Flare URL for an Android intent that launched (or re-launched)
 * [MainActivity]. Every launch opens a Flare window: deep links open the
 * requested path, while a plain launcher tap opens the Flare manager.
 */
object FlareIntents {
    private const val DEFAULT_URL = "flare://apps/flare/"
    private const val FLARE_SCHEME = "flare"
    private const val ARC_VIEW_ACTION = "org.chromium.arc.intent.action.VIEW"

    @JvmStatic
    fun targetUrl(intent: Intent?): String {
        if (intent != null) {
            val action = intent.action
            if (action == Intent.ACTION_VIEW || action == ARC_VIEW_ACTION) {
                val data = intent.data
                if (data != null && FLARE_SCHEME.equals(data.scheme, ignoreCase = true)) {
                    return data.toString()
                }
            }
        }
        return DEFAULT_URL
    }
}
