package com.flare.runtime

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class FlareWebActivity : TauriActivity() {
  private var flareWebView: WebView? = null
  private var registeredAppId: String? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val root = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, windowInsets ->
      val bars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      windowInsets
    }
    ViewCompat.requestApplyInsets(root)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    flareWebView = webView
    registerWhenReady(webView, 0)
  }

  private fun registerWhenReady(webView: WebView, attempt: Int) {
    if (registeredAppId != null) {
      return
    }
    val appId = FlareWindows.appIdFromUrl(webView.url)
    if (appId != null) {
      registeredAppId = appId
      FlareWindows.register(this, appId)
      return
    }
    if (attempt < 200) {
      webView.postDelayed({ registerWhenReady(webView, attempt + 1) }, 100)
    }
  }

  override fun onDestroy() {
    FlareWindows.unregister(this)
    super.onDestroy()
  }
}
