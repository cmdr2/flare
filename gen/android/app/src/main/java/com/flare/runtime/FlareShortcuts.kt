package com.flare.runtime

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build

object FlareShortcuts {
    private const val PREFIX = "flare:"

    @JvmStatic
    fun install(context: Context, appId: String, name: String, iconPng: ByteArray?): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return false
        }
        val manager = context.getSystemService(Context.SHORTCUT_SERVICE) as ShortcutManager
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse("flare://apps/$appId/")).apply {
            setPackage(context.packageName)
        }
        val builder = ShortcutInfo.Builder(context, PREFIX + appId)
            .setShortLabel(name)
            .setLongLabel(name)
            .setIntent(intent)
        if (iconPng != null) {
            val bitmap = BitmapFactory.decodeByteArray(iconPng, 0, iconPng.size)
            if (bitmap != null) {
                builder.setIcon(Icon.createWithBitmap(bitmap))
            }
        }
        val info = builder.build()
        try {
            val existing = manager.dynamicShortcuts.filter { it.id != info.id }
            manager.dynamicShortcuts = existing + info
        } catch (_: Exception) {
            // Dynamic shortcut limit reached; pinning may still succeed.
        }
        if (!manager.isRequestPinShortcutSupported) {
            return false
        }
        val callback = PendingIntent.getBroadcast(
            context,
            0,
            Intent(context, ShortcutPinReceiver::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return manager.requestPinShortcut(info, callback.intentSender)
    }
}

class ShortcutPinReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
    }
}
