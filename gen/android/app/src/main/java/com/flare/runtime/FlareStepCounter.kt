package com.flare.runtime

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque

/**
 * Step-sensor bridge for live pace estimation.
 *
 * Wraps the phone's hardware step sensor, preferring `TYPE_STEP_COUNTER`
 * (cumulative steps since boot) and falling back to `TYPE_STEP_DETECTOR` (one
 * event per step). Sensor events are kept in a short rolling window so the web
 * app can compute cadence over the last few seconds, no matter how often it
 * polls.
 *
 * On Android 10+ both sensors require the `ACTIVITY_RECOGNITION` runtime
 * permission, which must be granted from a foreground activity.
 */
object FlareStepCounter {
    private const val PERMISSION_REQUEST_CODE = 41701

    // Only the last few seconds are needed for the pace window; keep a little
    // extra so the web app can tolerate slower polling.
    private const val RETENTION_NANOS = 15_000_000_000L
    private const val MAX_SAMPLES = 256

    private data class Sample(val timeNanos: Long, val totalSteps: Double)

    private val lock = Any()
    private val samples = ArrayDeque<Sample>()
    private var sensorManager: SensorManager? = null
    private var listener: SensorEventListener? = null
    private var registered = false
    private var sensorKind: String? = null
    private var baselineTotal: Double? = null
    private var latestTotal = 0.0
    private var detectorSteps = 0.0

    private fun sensorManager(context: Context): SensorManager? =
        context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager

    private fun counterSensor(context: Context): Sensor? =
        sensorManager(context)?.getDefaultSensor(Sensor.TYPE_STEP_COUNTER)

    private fun detectorSensor(context: Context): Sensor? =
        sensorManager(context)?.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR)

    private fun permissionGranted(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return true
        }
        return context.checkSelfPermission(Manifest.permission.ACTIVITY_RECOGNITION) ==
            PackageManager.PERMISSION_GRANTED
    }

    @JvmStatic
    fun status(context: Context): String {
        val counter = counterSensor(context)
        val detector = detectorSensor(context)
        val json = JSONObject()
        json.put("available", counter != null || detector != null)
        json.put(
            "permission",
            if (permissionGranted(context)) "granted" else "required",
        )
        synchronized(lock) {
            json.put("running", registered)
            json.put(
                "sensor",
                sensorKind ?: when {
                    counter != null -> "counter"
                    detector != null -> "detector"
                    else -> JSONObject.NULL
                },
            )
        }
        return json.toString()
    }

    /** Shows the system runtime-permission dialog for the foreground window. */
    @JvmStatic
    fun requestPermission(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return
        }
        if (permissionGranted(context)) {
            return
        }
        val activity = FlareWindows.currentActivity() ?: return
        Handler(Looper.getMainLooper()).post {
            try {
                activity.requestPermissions(
                    arrayOf(Manifest.permission.ACTIVITY_RECOGNITION),
                    PERMISSION_REQUEST_CODE,
                )
            } catch (_: Exception) {
                // Ignore; the web app polls status() and will retry.
            }
        }
    }

    @JvmStatic
    fun start(context: Context): Boolean {
        if (!permissionGranted(context)) {
            return false
        }
        val app = context.applicationContext
        val manager = sensorManager(app) ?: return false
        val counter = counterSensor(app)
        val detector = detectorSensor(app)
        val sensor = counter ?: detector ?: return false
        val kind = if (counter != null) "counter" else "detector"

        synchronized(lock) {
            if (registered) {
                return true
            }
            samples.clear()
            baselineTotal = null
            latestTotal = 0.0
            detectorSteps = 0.0
            sensorKind = kind
        }

        val sensorListener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                val timeNanos = event.timestamp
                when (event.sensor.type) {
                    Sensor.TYPE_STEP_COUNTER -> {
                        val total = event.values[0].toDouble()
                        if (total.isFinite() && total >= 0.0) {
                            recordSample(timeNanos, total, counter = true)
                        }
                    }
                    Sensor.TYPE_STEP_DETECTOR -> {
                        val total = synchronized(lock) {
                            detectorSteps += 1.0
                            detectorSteps
                        }
                        recordSample(timeNanos, total, counter = false)
                    }
                }
            }

            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        }

        val ok = manager.registerListener(
            sensorListener,
            sensor,
            SensorManager.SENSOR_DELAY_NORMAL,
            Handler(Looper.getMainLooper()),
        )
        if (!ok) {
            return false
        }
        synchronized(lock) {
            sensorManager = manager
            listener = sensorListener
            registered = true
        }
        return true
    }

    @JvmStatic
    fun stop() {
        val manager: SensorManager?
        val active: SensorEventListener?
        synchronized(lock) {
            manager = sensorManager
            active = listener
            listener = null
            sensorManager = null
            registered = false
            sensorKind = null
        }
        if (manager != null && active != null) {
            try {
                manager.unregisterListener(active)
            } catch (_: Exception) {
                // Already unregistered.
            }
        }
    }

    /**
     * Returns the recent step samples:
     * `{ running, sessionSteps, nowMs, samples: [[timeMs, cumulativeSteps], ...] }`.
     * Timestamps use the `SystemClock.elapsedRealtime` time base.
     */
    @JvmStatic
    fun read(): String {
        val nowNanos = SystemClock.elapsedRealtimeNanos()
        val json = JSONObject()
        json.put("nowMs", nowNanos / 1_000_000)
        val array = JSONArray()
        var sessionSteps = 0.0
        synchronized(lock) {
            json.put("running", registered)
            if (registered) {
                pruneLocked(nowNanos)
                val base = baselineTotal
                if (base != null) {
                    sessionSteps = (latestTotal - base).coerceAtLeast(0.0)
                }
                for (sample in samples) {
                    array.put(
                        JSONArray()
                            .put(sample.timeNanos / 1_000_000)
                            .put(sample.totalSteps),
                    )
                }
            }
        }
        json.put("sessionSteps", sessionSteps)
        json.put("samples", array)
        return json.toString()
    }

    private fun recordSample(timeNanos: Long, total: Double, counter: Boolean) {
        synchronized(lock) {
            if (!registered) {
                return
            }
            // The step counter resets on reboot; start a fresh series if it drops.
            if (counter && samples.isNotEmpty() && total < samples.last().totalSteps - 0.5) {
                samples.clear()
                baselineTotal = total
            }
            // Ignore out-of-order events (e.g. after a clock adjustment).
            if (samples.isNotEmpty() && timeNanos < samples.last().timeNanos) {
                samples.clear()
            }
            if (baselineTotal == null) {
                baselineTotal = total
            }
            latestTotal = total
            samples.addLast(Sample(timeNanos, total))
            pruneLocked(timeNanos)
            while (samples.size > MAX_SAMPLES) {
                samples.removeFirst()
            }
        }
    }

    private fun pruneLocked(nowNanos: Long) {
        val cutoff = nowNanos - RETENTION_NANOS
        while (samples.isNotEmpty() && samples.first().timeNanos < cutoff) {
            samples.removeFirst()
        }
    }
}
