package com.flare.runtime

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque

/**
 * Temporary instrumentation bridge for the stopwatch telemetry experiment.
 *
 * Records raw sensor streams and device state that are not otherwise exposed
 * to the web app:
 *
 * - screen on/off, user-present and activity resume/pause events
 * - power state at each read (interactive, keyguard, doze/idle, power save)
 * - accelerometer samples (`TYPE_ACCELEROMETER`, SENSOR_DELAY_GAME)
 * - rotation-vector samples (`TYPE_GAME_ROTATION_VECTOR`, falling back to
 *   `TYPE_ROTATION_VECTOR`, SENSOR_DELAY_UI)
 * - step-detector events (`TYPE_STEP_DETECTOR`), an independent per-step
 *   timing source alongside the step counter
 *
 * Every sample carries both the sensor event time and the time the callback
 * ran, so sensor batching / background delivery delays are visible. Queues are
 * drained on [read]; each queue is capped so a stalled reader cannot exhaust
 * memory. Times use the `SystemClock.elapsedRealtime` time base in ms.
 */
object FlareProbe {
    private const val MAX_QUEUE = 500_000
    private const val MAX_EVENTS = 4_000

    private val lock = Any()
    private val events = ArrayDeque<DoubleArray>() // [tMs, code]
    private val accel = ArrayDeque<DoubleArray>() // [tMs, x, y, z, receivedMs]
    private val rot = ArrayDeque<DoubleArray>() // [tMs, x, y, z, w, receivedMs]
    private val detector = ArrayDeque<DoubleArray>() // [tMs, receivedMs]

    private var running = false
    private var receiverRegistered = false
    private var accelRegistered = false
    private var rotRegistered = false
    private var detectorRegistered = false
    private var bundle: String? = null
    private var sensorThread: HandlerThread? = null
    private var listener: SensorEventListener? = null
    private var sensorManager: SensorManager? = null
    private var appContext: Context? = null
    private var droppedEvents = 0
    private var droppedAccel = 0
    private var droppedRot = 0
    private var droppedDetector = 0

    private const val EV_RESUME = 1
    private const val EV_PAUSE = 2
    private const val EV_SCREEN_ON = 3
    private const val EV_SCREEN_OFF = 4
    private const val EV_USER_PRESENT = 5
    private const val EV_PROBE_START = 6
    private const val EV_PROBE_STOP = 7

    private fun pushEvent(code: Int, timeMs: Long = SystemClock.elapsedRealtime()) {
        synchronized(lock) {
            events.addLast(doubleArrayOf(timeMs.toDouble(), code.toDouble()))
            while (events.size > MAX_EVENTS) {
                events.removeFirst()
                droppedEvents += 1
            }
        }
    }

    /** Called from activity lifecycle callbacks, even before start(). */
    @JvmStatic
    fun noteLifecycle(kind: String) {
        pushEvent(if (kind == "resume") EV_RESUME else EV_PAUSE)
    }

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val code = when (intent.action) {
                Intent.ACTION_SCREEN_ON -> EV_SCREEN_ON
                Intent.ACTION_SCREEN_OFF -> EV_SCREEN_OFF
                Intent.ACTION_USER_PRESENT -> EV_USER_PRESENT
                else -> return
            }
            pushEvent(code)
        }
    }

    private fun round3(v: Float): Double =
        Math.round(v.toDouble() * 1000.0) / 1000.0

    private fun round4(v: Float): Double =
        Math.round(v.toDouble() * 10000.0) / 10000.0

    @JvmStatic
    fun start(context: Context): Boolean {
        val app = context.applicationContext
        synchronized(lock) {
            if (running) {
                return true
            }
            running = true
            appContext = app
            events.clear()
            accel.clear()
            rot.clear()
            detector.clear()
            droppedEvents = 0
            droppedAccel = 0
            droppedRot = 0
            droppedDetector = 0
            accelRegistered = false
            rotRegistered = false
            detectorRegistered = false
            bundle = null
        }
        pushEvent(EV_PROBE_START)

        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                app.registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                app.registerReceiver(screenReceiver, filter)
            }
            synchronized(lock) { receiverRegistered = true }
        } catch (_: Exception) {
            // Screen events are best effort.
        }

        val manager = app.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
        if (manager == null) {
            return true
        }
        val thread = HandlerThread("flare-probe")
        thread.start()
        val handler = Handler(thread.looper)
        synchronized(lock) { sensorThread = thread }

        val accelSensor = manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        val rotSensor = manager.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR)
            ?: manager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
        val detectorSensor = manager.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR)

        val sensorListener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                val timeNanos = event.timestamp
                val receivedNanos = SystemClock.elapsedRealtimeNanos()
                when (event.sensor.type) {
                    Sensor.TYPE_ACCELEROMETER -> {
                        if (event.values.size >= 3) {
                            val sample = doubleArrayOf(
                                timeNanos / 1_000_000.0,
                                round3(event.values[0]),
                                round3(event.values[1]),
                                round3(event.values[2]),
                                receivedNanos / 1_000_000.0,
                            )
                            synchronized(lock) {
                                if (!running) return
                                accel.addLast(sample)
                                while (accel.size > MAX_QUEUE) {
                                    accel.removeFirst()
                                    droppedAccel += 1
                                }
                            }
                        }
                    }
                    Sensor.TYPE_GAME_ROTATION_VECTOR,
                    Sensor.TYPE_ROTATION_VECTOR -> {
                        if (event.values.size >= 3) {
                            val x = event.values[0]
                            val y = event.values[1]
                            val z = event.values[2]
                            val w = if (event.values.size >= 4) {
                                event.values[3]
                            } else {
                                val rest = 1.0 - x * x - y * y - z * z
                                if (rest > 0) Math.sqrt(rest).toFloat() else 0f
                            }
                            val sample = doubleArrayOf(
                                timeNanos / 1_000_000.0,
                                round4(x),
                                round4(y),
                                round4(z),
                                round4(w),
                                receivedNanos / 1_000_000.0,
                            )
                            synchronized(lock) {
                                if (!running) return
                                rot.addLast(sample)
                                while (rot.size > MAX_QUEUE) {
                                    rot.removeFirst()
                                    droppedRot += 1
                                }
                            }
                        }
                    }
                    Sensor.TYPE_STEP_DETECTOR -> {
                        val sample = doubleArrayOf(
                            timeNanos / 1_000_000.0,
                            receivedNanos / 1_000_000.0,
                        )
                        synchronized(lock) {
                            if (!running) return
                            detector.addLast(sample)
                            while (detector.size > MAX_QUEUE) {
                                detector.removeFirst()
                                droppedDetector += 1
                            }
                        }
                    }
                }
            }

            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        }

        synchronized(lock) {
            sensorManager = manager
            listener = sensorListener
        }
        if (accelSensor != null) {
            val ok = try {
                manager.registerListener(
                    sensorListener,
                    accelSensor,
                    SensorManager.SENSOR_DELAY_GAME,
                    handler,
                )
            } catch (_: Exception) {
                false
            }
            synchronized(lock) { accelRegistered = ok }
        }
        if (rotSensor != null) {
            val ok = try {
                manager.registerListener(
                    sensorListener,
                    rotSensor,
                    SensorManager.SENSOR_DELAY_UI,
                    handler,
                )
            } catch (_: Exception) {
                false
            }
            val kind = if (rotSensor.type == Sensor.TYPE_GAME_ROTATION_VECTOR) {
                "game_rotation_vector"
            } else {
                "rotation_vector"
            }
            synchronized(lock) {
                rotRegistered = ok
                if (ok) bundle = kind
            }
        }
        if (detectorSensor != null) {
            val ok = try {
                manager.registerListener(
                    sensorListener,
                    detectorSensor,
                    SensorManager.SENSOR_DELAY_NORMAL,
                    handler,
                )
            } catch (_: Exception) {
                false
            }
            synchronized(lock) { detectorRegistered = ok }
        }
        return true
    }

    @JvmStatic
    fun stop() {
        val context = synchronized(lock) { appContext }
        val thread: HandlerThread?
        val active: SensorEventListener?
        val manager: SensorManager?
        val registeredReceivers: Boolean
        synchronized(lock) {
            if (!running) {
                return
            }
            running = false
            thread = sensorThread
            sensorThread = null
            active = listener
            listener = null
            manager = sensorManager
            sensorManager = null
            registeredReceivers = receiverRegistered
            receiverRegistered = false
            accelRegistered = false
            rotRegistered = false
            detectorRegistered = false
        }
        pushEvent(EV_PROBE_STOP)
        if (context != null && registeredReceivers) {
            try {
                context.unregisterReceiver(screenReceiver)
            } catch (_: Exception) {
                // Already unregistered.
            }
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

    @JvmStatic
    fun read(): String {
        val nowMs = SystemClock.elapsedRealtime()
        val json = JSONObject()
        json.put("nowMs", nowMs)
        val context = synchronized(lock) { appContext }
        var interactive = false
        var keyguard = false
        var idle = false
        var powerSave = false
        if (context != null) {
            try {
                val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
                if (pm != null) {
                    interactive = pm.isInteractive
                    powerSave = pm.isPowerSaveMode
                    if (Build.VERSION.SDK_INT >= 23) {
                        idle = pm.isDeviceIdleMode
                    }
                }
                val km =
                    context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
                if (km != null) {
                    keyguard = km.isKeyguardLocked
                }
            } catch (_: Exception) {
                // leave defaults
            }
        }
        json.put("interactive", interactive)
        json.put("keyguard", keyguard)
        json.put("idle", idle)
        json.put("powerSave", powerSave)

        val evArray = JSONArray()
        val accelArray = JSONArray()
        val rotArray = JSONArray()
        val detArray = JSONArray()
        synchronized(lock) {
            json.put("running", running)
            json.put("accel", accelRegistered)
            json.put("rot", rotRegistered)
            json.put("detector", detectorRegistered)
            if (bundle != null) json.put("rotationSensor", bundle)
            json.put("dropped", JSONObject().apply {
                put("events", droppedEvents)
                put("accel", droppedAccel)
                put("rot", droppedRot)
                put("detector", droppedDetector)
            })
            while (events.isNotEmpty()) {
                val e = events.removeFirst()
                evArray.put(JSONArray().put(e[0].toLong()).put(e[1].toInt()))
            }
            while (accel.isNotEmpty()) {
                val a = accel.removeFirst()
                accelArray.put(
                    JSONArray()
                        .put(a[0].toLong())
                        .put(a[1])
                        .put(a[2])
                        .put(a[3])
                        .put(a[4].toLong()),
                )
            }
            while (rot.isNotEmpty()) {
                val r = rot.removeFirst()
                rotArray.put(
                    JSONArray()
                        .put(r[0].toLong())
                        .put(r[1])
                        .put(r[2])
                        .put(r[3])
                        .put(r[4])
                        .put(r[5].toLong()),
                )
            }
            while (detector.isNotEmpty()) {
                val d = detector.removeFirst()
                detArray.put(JSONArray().put(d[0].toLong()).put(d[1].toLong()))
            }
            droppedEvents = 0
            droppedAccel = 0
            droppedRot = 0
            droppedDetector = 0
        }
        json.put("events", evArray)
        json.put("accelSamples", accelArray)
        json.put("rotSamples", rotArray)
        json.put("detectorSamples", detArray)
        return json.toString()
    }
}
