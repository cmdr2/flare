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
import android.os.HandlerThread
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

    // Samples are drained on every read(), so this only bounds how much data a
    // long JS stall (e.g. screen off, throttled webview) can accumulate.
    private const val MAX_BACKLOG = 200_000

    private data class Sample(
        val timeNanos: Long,
        val receivedNanos: Long,
        val totalSteps: Double,
    )

    private val lock = Any()
    private val samples = ArrayDeque<Sample>()
    private var sensorManager: SensorManager? = null
    private var listener: SensorEventListener? = null
    private var registered = false
    private var sensorKind: String? = null
    private var baselineTotal: Double? = null
    private var latestTotal = 0.0
    private var detectorSteps = 0.0
    private var sensorThread: HandlerThread? = null
    private var droppedSamples = 0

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
            if (permissionGranted(context)) "granted" else "prompt",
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
            droppedSamples = 0
            sensorKind = kind
        }

        val sensorListener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                val timeNanos = event.timestamp
                val receivedNanos = SystemClock.elapsedRealtimeNanos()
                when (event.sensor.type) {
                    Sensor.TYPE_STEP_COUNTER -> {
                        val total = event.values[0].toDouble()
                        if (total.isFinite() && total >= 0.0) {
                            recordSample(timeNanos, receivedNanos, total, counter = true)
                        }
                    }
                    Sensor.TYPE_STEP_DETECTOR -> {
                        val total = synchronized(lock) {
                            detectorSteps += 1.0
                            detectorSteps
                        }
                        recordSample(timeNanos, receivedNanos, total, counter = false)
                    }
                }
            }

            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        }

        // Deliver callbacks on a dedicated thread so they keep flowing while
        // the UI thread is idle (screen off / activity paused).
        val thread = HandlerThread("flare-steps")
        thread.start()
        val ok = manager.registerListener(
            sensorListener,
            sensor,
            SensorManager.SENSOR_DELAY_NORMAL,
            Handler(thread.looper),
        )
        if (!ok) {
            thread.quitSafely()
            return false
        }
        synchronized(lock) {
            sensorManager = manager
            listener = sensorListener
            sensorThread = thread
            registered = true
        }
        return true
    }

    @JvmStatic
    fun stop() {
        val manager: SensorManager?
        val active: SensorEventListener?
        val thread: HandlerThread?
        synchronized(lock) {
            manager = sensorManager
            active = listener
            thread = sensorThread
            listener = null
            sensorManager = null
            sensorThread = null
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
        thread?.quitSafely()
    }

    /**
     * Drains the step samples recorded since the previous read:
     * `{ running, sessionSteps, nowMs, dropped, samples: [[timeMs, cumulativeSteps, receivedMs], ...] }`.
     * Timestamps use the `SystemClock.elapsedRealtime` time base. `receivedMs`
     * is when the sensor callback ran, which exposes sensor batching/delivery
     * latency relative to the sensor event time.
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
                val base = baselineTotal
                if (base != null) {
                    sessionSteps = (latestTotal - base).coerceAtLeast(0.0)
                }
                for (sample in samples) {
                    array.put(
                        JSONArray()
                            .put(sample.timeNanos / 1_000_000)
                            .put(sample.totalSteps)
                            .put(sample.receivedNanos / 1_000_000),
                    )
                }
                samples.clear()
            }
            json.put("dropped", droppedSamples)
        }
        json.put("sessionSteps", sessionSteps)
        json.put("samples", array)
        return json.toString()
    }

    private fun recordSample(
        timeNanos: Long,
        receivedNanos: Long,
        total: Double,
        counter: Boolean,
    ) {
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
            samples.addLast(Sample(timeNanos, receivedNanos, total))
            while (samples.size > MAX_BACKLOG) {
                samples.removeFirst()
                droppedSamples += 1
            }
        }
    }
}
