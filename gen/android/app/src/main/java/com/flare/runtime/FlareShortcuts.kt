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
    fun listInstalled(context: Context): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return "[]"
        }
        val manager = context.getSystemService(Context.SHORTCUT_SERVICE) as ShortcutManager
        val ids = LinkedHashSet<String>()
        for (shortcut in manager.dynamicShortcuts) {
            if (shortcut.id.startsWith(PREFIX)) {
                ids.add(shortcut.id.removePrefix(PREFIX))
            }
        }
        for (shortcut in manager.pinnedShortcuts) {
            if (shortcut.id.startsWith(PREFIX)) {
                ids.add(shortcut.id.removePrefix(PREFIX))
            }
        }
        return ids.joinToString(prefix = "[", postfix = "]", separator = ",") { id ->
            "\"" + id.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
        }
    }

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

    @JvmStatic
    fun uninstall(context: Context, appId: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return
        }
        val manager = context.getSystemService(Context.SHORTCUT_SERVICE) as ShortcutManager
        val id = PREFIX + appId
        try {
            manager.removeDynamicShortcuts(listOf(id))
        } catch (_: Exception) {
        }
        try {
            manager.removeLongLivedShortcuts(listOf(id))
        } catch (_: Exception) {
        }
        try {
            manager.disableShortcuts(listOf(id))
        } catch (_: Exception) {
        }
    }
}

class ShortcutPinReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
    }
}
