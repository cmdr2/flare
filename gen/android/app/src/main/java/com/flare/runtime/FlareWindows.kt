package com.flare.runtime

import android.app.Activity
import android.app.ActivityManager
import android.content.Context
import android.net.Uri
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap

/**
 * Tracks one Flare window per app on Android and brings the existing task
 * to the front instead of creating a duplicate instance.
 */
object FlareWindows {
    private data class Entry(val taskId: Int, val ref: WeakReference<Activity>)

    private val windows = ConcurrentHashMap<String, Entry>()

    fun appIdFromUrl(url: String?): String? {
        if (url.isNullOrEmpty()) {
            return null
        }
        val uri = try {
            Uri.parse(url)
        } catch (_: Exception) {
            return null
        }
        val path = uri.path ?: return null
        if (!path.startsWith("/apps/")) {
            return null
        }
        val id = path.substring("/apps/".length).substringBefore('/')
        return id.ifEmpty { null }
    }

    fun register(activity: Activity, appId: String) {
        windows[appId] = Entry(activity.taskId, WeakReference(activity))
    }

    fun unregister(activity: Activity) {
        val iterator = windows.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next().value
            if (entry.ref.get() === activity) {
                iterator.remove()
            }
        }
    }

    @JvmStatic
    fun bringToFront(context: Context, appId: String): Boolean {
        val entry = windows[appId] ?: return false
        val activity = entry.ref.get()
        if (activity == null || activity.isFinishing || activity.isDestroyed) {
            windows.remove(appId)
            return false
        }
        return try {
            val activityManager =
                context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val task = activityManager.appTasks.firstOrNull { it.taskId == entry.taskId }
            if (task == null) {
                windows.remove(appId)
                false
            } else {
                task.moveToFront()
                true
            }
        } catch (_: Exception) {
            false
        }
    }
}
