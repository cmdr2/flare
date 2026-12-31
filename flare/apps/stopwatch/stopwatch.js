import { fs } from "/libs/flare/fs.js";
import { steps } from "/libs/flare/steps.js";
import { probe } from "/libs/flare/probe.js";
import { TelemetryRecorder } from "/apps/stopwatch/telemetry.js";

// ---------------- Filesystem layout ----------------
// /home/.stopwatch/runs/<run_guid>.json
// /home/.stopwatch/runs/<run_guid>.telemetry.jsonl  (instrumentation sidecar)
const HOME_DIR = "/home";
const DATA_DIR = "/home/.stopwatch";
const RUNS_DIR = "/home/.stopwatch/runs";

// ---------------- Filesystem helpers ----------------
async function ensureDir(path) {
    try {
        await fs.promises.mkdir(path);
    } catch (err) {
        if (err && err.code !== "EEXIST") throw err;
    }
}

async function ensureDataDirs() {
    await ensureDir(HOME_DIR);
    await ensureDir(DATA_DIR);
    await ensureDir(RUNS_DIR);
}

async function readJSON(path, fallback) {
    try {
        const raw = await fs.promises.readFile(path, { encoding: "utf8" });
        return JSON.parse(raw);
    } catch (err) {
        return fallback;
    }
}

async function writeJSON(path, value) {
    await ensureDataDirs();
    await fs.promises.writeFile(path, JSON.stringify(value), { encoding: "utf8" });
}

async function saveRun(run) {
    await writeJSON(`${RUNS_DIR}/${run.id}.json`, run);
    els.runsEmpty.classList.add("hidden");
}

// ---------------- Telemetry (companion sidecar) ----------------
// Raw instrumentation for offline analysis: step sensor samples and poll
// diagnostics, native sensor batches (accelerometer / rotation / step
// detector), screen-lock / focus / lifecycle events, timer stalls, settings
// changes, every live pace estimate and every lap/calibration event.
// Stored as NDJSON (one JSON object per line) next to the run file.
function telemetryPath(runId) {
    return `${RUNS_DIR}/${runId}.telemetry.jsonl`;
}

function tlog(obj) {
    if (!state.telemetry) return;
    state.telemetry.record(obj);
}

function round2(v) {
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

async function loadAllRuns() {
    await ensureDataDirs();
    let files = [];
    try {
        files = await fs.promises.readdir(RUNS_DIR);
    } catch (err) {
        files = [];
    }
    const runs = [];
    for (const name of files) {
        if (!name.endsWith(".json")) continue;
        const run = await readJSON(`${RUNS_DIR}/${name}`, null);
        if (run) runs.push(run);
    }
    runs.sort((a, b) => b.startTime - a.startTime);
    return runs;
}

// ---------------- Per-run settings (localStorage) ----------------
const LAP_DISTANCE_KEY = "stopwatch.lapDistance";
const DEFAULT_LAP_DISTANCE_M = 1000;

function loadLapDistanceSetting() {
    try {
        const raw = localStorage.getItem(LAP_DISTANCE_KEY);
        const v = parseInt(raw, 10);
        return Number.isFinite(v) && v > 0 ? v : DEFAULT_LAP_DISTANCE_M;
    } catch (err) {
        return DEFAULT_LAP_DISTANCE_M;
    }
}

function saveLapDistanceSetting(v) {
    try {
        localStorage.setItem(LAP_DISTANCE_KEY, String(v));
    } catch (err) {
        console.error("failed to persist lap distance", err);
    }
}

const STRIDE_LENGTH_KEY = "stopwatch.strideLength";
const AUTO_CALIBRATE_KEY = "stopwatch.autoCalibrateStride";
const DEFAULT_STRIDE_M = 1.05;
const MIN_STRIDE_M = 0.4;
const MAX_STRIDE_M = 2.5;

function clampStride(v) {
    if (!Number.isFinite(v)) return DEFAULT_STRIDE_M;
    const rounded = Math.round(v * 1000) / 1000;
    return Math.min(MAX_STRIDE_M, Math.max(MIN_STRIDE_M, rounded));
}

function loadStrideLengthSetting() {
    try {
        const v = parseFloat(localStorage.getItem(STRIDE_LENGTH_KEY));
        return Number.isFinite(v) ? clampStride(v) : DEFAULT_STRIDE_M;
    } catch (err) {
        return DEFAULT_STRIDE_M;
    }
}

function saveStrideLengthSetting(v) {
    try {
        localStorage.setItem(STRIDE_LENGTH_KEY, String(v));
    } catch (err) {
        console.error("failed to persist stride length", err);
    }
}

function loadAutoCalibrateSetting() {
    try {
        const raw = localStorage.getItem(AUTO_CALIBRATE_KEY);
        return raw === null ? true : raw === "true";
    } catch (err) {
        return true;
    }
}

function saveAutoCalibrateSetting(v) {
    try {
        localStorage.setItem(AUTO_CALIBRATE_KEY, v ? "true" : "false");
    } catch (err) {
        console.error("failed to persist auto-calibrate setting", err);
    }
}

// ---------------- Formatting ----------------
function pad2(n) {
    return n.toString().padStart(2, "0");
}
function formatTime(ms) {
    if (!isFinite(ms) || ms < 0) ms = 0;
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
    return `${m}:${pad2(s)}`;
}
function formatClockMs(ms) {
    if (!isFinite(ms) || ms < 0) ms = 0;
    const totalDeci = Math.floor(ms / 100);
    const ds = totalDeci % 10;
    const totalSec = Math.floor(totalDeci / 10);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const clock = h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
    return `${clock}.${ds}`;
}
function formatPace(secPerKm) {
    if (!isFinite(secPerKm) || secPerKm <= 0) return "--:--";
    const totalSec = Math.round(secPerKm);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${pad2(s)}`;
}
function formatDate(ts) {
    const d = new Date(ts);
    return (
        d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
        " · " +
        d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    );
}

// ---------------- Live pace (step counter) ----------------
// Pace is estimated from step cadence over a rolling 5 second window:
//   cadence (steps/min) = step intervals / time between first and last step
//   speed (m/s) = cadence / 60 * stride length
const PACE_WINDOW_MS = 5000;
const PACE_POLL_MS = 250;
const PACE_MIN_SPAN_MS = 1200;
const PACE_SMOOTH_TAU_MS = 1500;
const CALIBRATION_MIN_LAP_MS = 30000;
const CALIBRATION_MIN_STEPS = 30;

function computeCadence(events, nowMs) {
    if (!Array.isArray(events) || events.length < 3) return null;
    if (!Number.isFinite(nowMs)) return null;
    const cutoff = nowMs - PACE_WINDOW_MS;
    let first = -1;
    let last = -1;
    for (let i = 0; i < events.length; i++) {
        const event = events[i];
        if (!event || !Number.isFinite(event.t) || !Number.isFinite(event.steps)) continue;
        if (event.t < cutoff) continue;
        if (event.t > nowMs) break;
        if (first === -1) first = i;
        last = i;
    }
    if (first === -1 || last <= first) return null;
    const span = events[last].t - events[first].t;
    const intervals = events[last].steps - events[first].steps;
    if (span < PACE_MIN_SPAN_MS || !(intervals >= 2)) return null;
    const cadence = (intervals / span) * 60000;
    return Number.isFinite(cadence) && cadence > 0 ? cadence : null;
}

// ---------------- Lap math ----------------
function computeLapStats(run) {
    let cumulativeTime = 0;
    return run.laps.map((lap) => {
        cumulativeTime += lap.lapTime;
        const pace = lap.lapTime / run.lapDistance;
        return { lapTime: lap.lapTime, cumulativeTime, pace };
    });
}

// ---------------- State ----------------
const state = {
    lapDistance: DEFAULT_LAP_DISTANCE_M,
    strideLength: DEFAULT_STRIDE_M,
    autoCalibrate: true,
    status: "idle", // idle | running | stopped
    currentRun: null,
    lastLapStart: null,
    rafId: null,
    runsById: new Map(),
    // live pace / step counter
    stepsRunning: false,
    stepsUnsubscribe: null,
    paceTimer: null,
    stepEvents: [],
    smoothedCadence: null,
    lastPaceUpdateMs: null,
    lastSessionSteps: 0,
    lapStartSteps: 0,
    // telemetry
    telemetry: null,
    telemetryStepsUnsub: null,
    probeUnsub: null,
    heartbeatTimer: null,
    lastTickWall: null,
    lastTickPerf: null,
};

// ---------------- Elements ----------------
const els = {
    totalTime: document.getElementById("total-time"),
    livePace: document.getElementById("live-pace"),
    livePaceValue: document.getElementById("live-pace-value"),
    liveDistance: document.getElementById("live-distance"),
    clockIdle: document.getElementById("clock-idle"),
    clockRun: document.getElementById("clock-run"),
    startBtn: document.getElementById("start-btn"),
    lapsList: document.getElementById("laps-list"),
    controlsRunning: document.getElementById("controls-running"),
    controlsStopped: document.getElementById("controls-stopped"),
    lapBtn: document.getElementById("lap-btn"),
    stopBtn: document.getElementById("stop-btn"),
    resetBtn: document.getElementById("reset-btn"),
    runsEmpty: document.getElementById("runs-empty"),
    runsList: document.getElementById("runs-list"),
    lapDistanceInput: document.getElementById("lap-distance-input"),
    strideLengthInput: document.getElementById("stride-length-input"),
    autoCalibrateInput: document.getElementById("auto-calibrate-input"),
    stepsStatus: document.getElementById("steps-status"),
    stepsPermissionBtn: document.getElementById("steps-permission-btn"),
    tabBtns: document.querySelectorAll(".tab-btn"),
    tabPanels: document.querySelectorAll(".tab-panel"),
};

// ---------------- Tab switching ----------------
els.tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        els.tabBtns.forEach((b) => b.classList.toggle("active", b === btn));
        els.tabPanels.forEach((p) => p.classList.toggle("active", p.id === "tab-" + tab));
        if (tab === "runs") loadRuns();
    });
});

// ---------------- Clock logic ----------------
function showClockState() {
    if (state.status === "idle") {
        els.clockIdle.hidden = false;
        els.clockRun.classList.add("hidden");
    } else {
        els.clockIdle.hidden = true;
        els.startBtn.hidden = true;
        els.clockRun.classList.remove("hidden");
        els.controlsRunning.hidden = state.status !== "running";
        els.controlsStopped.hidden = state.status !== "stopped";
    }
    els.livePace.classList.toggle("hidden", state.status === "idle");
}

function tick() {
    if (state.status !== "running" || !state.currentRun) return;
    const totalMs = Date.now() - state.currentRun.startTime;
    els.totalTime.textContent = formatClockMs(totalMs);
    state.rafId = requestAnimationFrame(tick);
}

function lapRowHTML(index, stat) {
    return `<li class="lap-row">
      <span class="lap-num">${index + 1}</span>
      <span class="lap-pace">${formatPace(stat.pace)}</span>
      <span class="lap-time">${formatTime(stat.lapTime)}</span>
      <span class="lap-cum">${formatTime(stat.cumulativeTime)}</span>
    </li>`;
}

function recordLap(allowCalibrate = true) {
    const now = Date.now();
    const lapTime = now - state.lastLapStart;
    const lapSteps = Math.max(0, Math.round(state.lastSessionSteps - state.lapStartSteps));
    state.lapStartSteps = state.lastSessionSteps;
    const strideBefore = state.strideLength;

    // Persist only the lap time; step counts stay in memory for live pace
    // and stride calibration so the run JSON stays small.
    state.currentRun.laps.push({ lapTime });
    state.lastLapStart = now;

    let calibration = null;
    if (allowCalibrate && lapSteps > 0) {
        calibration = maybeCalibrateStride(lapTime, lapSteps);
    }
    updateLiveDistance();

    const stats = computeLapStats(state.currentRun);
    const lastIndex = stats.length - 1;
    tlog({
        type: "lap",
        index: lastIndex,
        allowCalibrate,
        lapTime,
        lapSteps,
        cumSteps: state.lastSessionSteps,
        lapDistance: state.currentRun.lapDistance,
        lapStartSteps: state.lapStartSteps,
        strideBefore,
        strideAfter: state.strideLength,
        calibration,
        autoCalibrate: state.autoCalibrate,
        distanceM: computeCurrentDistanceM(),
        cumulativeTime: stats[lastIndex].cumulativeTime,
        avgPace: stats[lastIndex].pace,
        visibility: document.visibilityState,
        focus: document.hasFocus(),
    });
    if (calibration && calibration.applied) state.telemetry?.flush();

    // Newest lap goes at the bottom, and keep it visible in the scrolled tab.
    els.lapsList.insertAdjacentHTML("beforeend", lapRowHTML(lastIndex, stats[lastIndex]));
    els.lapsList.lastElementChild?.scrollIntoView({ block: "nearest" });
    return stats[lastIndex];
}

function maybeCalibrateStride(lapTime, lapSteps) {
    if (!state.autoCalibrate) {
        return { applied: false, reason: "auto_calibrate_off" };
    }
    if (lapTime < CALIBRATION_MIN_LAP_MS || lapSteps < CALIBRATION_MIN_STEPS) {
        return { applied: false, reason: "below_min", lapTime, lapSteps };
    }
    const stride = state.lapDistance / lapSteps;
    if (!Number.isFinite(stride)) {
        return { applied: false, reason: "not_finite", lapTime, lapSteps };
    }
    // Ignore implausible values (e.g. a mis-timed or mis-configured lap).
    if (stride < MIN_STRIDE_M || stride > MAX_STRIDE_M) {
        return { applied: false, reason: "out_of_range", stride, lapTime, lapSteps };
    }
    setStrideLength(stride, "calibration");
    return { applied: true, stride, lapTime, lapSteps };
}

function setStrideLength(v, source = "input") {
    const before = state.strideLength;
    state.strideLength = clampStride(v);
    els.strideLengthInput.value = state.strideLength;
    saveStrideLengthSetting(state.strideLength);
    if (source !== "calibration") {
        tlog({
            type: "setting",
            name: "strideLength",
            before,
            after: state.strideLength,
            raw: v,
            source,
        });
    }
    updateLiveDistance();
}

// ---------------- Live pace sensor plumbing ----------------
function setLivePaceText(text) {
    els.livePaceValue.textContent = text;
}

// Total distance so far: completed laps are the baseline (each lap counts as
// its configured distance), plus the current partial lap estimated from step
// count since the last lap using the current stride length.
function computeCurrentDistanceM() {
    if (!state.currentRun) return null;
    const lapCount = Array.isArray(state.currentRun.laps) ? state.currentRun.laps.length : 0;
    const lapDistance = state.currentRun.lapDistance || state.lapDistance;
    const baseline = lapCount * lapDistance;
    const stepsSinceLap = Math.max(0, state.lastSessionSteps - state.lapStartSteps);
    return baseline + stepsSinceLap * state.strideLength;
}

function updateLiveDistance() {
    const distanceM = computeCurrentDistanceM();
    if (distanceM == null || !Number.isFinite(distanceM)) {
        els.liveDistance.textContent = "(-- km)";
        return;
    }
    els.liveDistance.textContent = `(${(distanceM / 1000).toFixed(2)} km)`;
}

function resetLivePace() {
    state.smoothedCadence = null;
    state.lastPaceUpdateMs = null;
    setLivePaceText("--:--");
    els.liveDistance.textContent = "(-- km)";
}

function onStepEvent(event) {
    if (!event || state.status !== "running") return;
    if (Number.isFinite(event.steps)) {
        state.lastSessionSteps = event.steps;
    }
    if (Number.isFinite(event.timestamp) && Number.isFinite(event.steps)) {
        state.stepEvents.push({ t: event.timestamp, steps: event.steps });
        if (state.stepEvents.length > 512) {
            state.stepEvents.splice(0, state.stepEvents.length - 512);
        }
    }
    tlog({
        type: "step",
        t: event.timestamp,
        steps: event.steps,
        sessionSteps: state.lastSessionSteps,
    });
    refreshPace("step");
}

function refreshPace(trigger = "timer") {
    updateLiveDistance();
    const now = Date.now();
    const cutoff = now - PACE_WINDOW_MS;
    while (state.stepEvents.length > 0 && state.stepEvents[0].t < cutoff) {
        state.stepEvents.shift();
    }
    const cadence = computeCadence(state.stepEvents, now);
    const smoothedBefore = state.smoothedCadence;
    const perfNow = performance.now();
    let dt = null;
    let alpha = null;
    let speed = null;
    let paceSecPerKm = null;
    if (cadence == null) {
        state.smoothedCadence = null;
        state.lastPaceUpdateMs = null;
        setLivePaceText("--:--");
    } else {
        if (state.smoothedCadence == null || state.lastPaceUpdateMs == null) {
            state.smoothedCadence = cadence;
        } else {
            dt = Math.min(2000, Math.max(0, perfNow - state.lastPaceUpdateMs));
            alpha = 1 - Math.exp(-dt / PACE_SMOOTH_TAU_MS);
            state.smoothedCadence += alpha * (cadence - state.smoothedCadence);
        }
        state.lastPaceUpdateMs = perfNow;

        speed = (state.smoothedCadence / 60) * state.strideLength; // m/s
        if (Number.isFinite(speed) && speed > 0.1) {
            paceSecPerKm = 1000 / speed;
            setLivePaceText(formatPace(paceSecPerKm));
        } else {
            setLivePaceText("--:--");
        }
    }

    const events = state.stepEvents;
    const first = events.length > 0 ? events[0] : null;
    const last = events.length > 0 ? events[events.length - 1] : null;
    tlog({
        type: "est",
        trigger,
        now,
        bufN: events.length,
        bufFirstT: first ? first.t : null,
        bufFirstSteps: first ? first.steps : null,
        bufLastT: last ? last.t : null,
        bufLastSteps: last ? last.steps : null,
        span: first && last ? last.t - first.t : null,
        intervals: first && last ? last.steps - first.steps : null,
        cadence: round2(cadence),
        smoothedBefore: round2(smoothedBefore),
        smoothed: round2(state.smoothedCadence),
        lastPaceUpdateMs: state.lastPaceUpdateMs,
        dt,
        alpha,
        stride: state.strideLength,
        speed,
        paceSecPerKm,
        distanceM: computeCurrentDistanceM(),
        sessionSteps: state.lastSessionSteps,
        stepsSinceLap: Math.max(0, state.lastSessionSteps - state.lapStartSteps),
        laps: state.currentRun && Array.isArray(state.currentRun.laps) ? state.currentRun.laps.length : 0,
        visibility: document.visibilityState,
        focus: document.hasFocus(),
    });
}

function stopPaceTimer() {
    if (state.paceTimer) {
        clearInterval(state.paceTimer);
        state.paceTimer = null;
    }
}

async function refreshStepsStatus() {
    const status = await steps.status();
    tlog({
        type: "stepsStatus",
        available: status.available,
        permission: status.permission,
        running: status.running,
        sensor: status.sensor ?? null,
        reason: status.reason ?? null,
    });
    if (!status.available) {
        els.stepsStatus.textContent =
            "Live pace needs the phone's step counter, which is only available on Android.";
        els.stepsPermissionBtn.classList.add("hidden");
    } else if (status.permission !== "granted") {
        els.stepsStatus.textContent = "Motion access permission is needed to show live pace.";
        els.stepsPermissionBtn.classList.remove("hidden");
    } else {
        els.stepsStatus.textContent = "Step counter ready.";
        els.stepsPermissionBtn.classList.add("hidden");
    }
    return status;
}

async function startSensorNow() {
    if (state.status !== "running" || state.stepsRunning) return;
    tlog({ type: "event", name: "sensor_start" });
    try {
        await steps.start();
    } catch (err) {
        tlog({
            type: "event",
            name: "sensor_start_failed",
            message: err && err.message ? err.message : String(err),
            code: err && err.code ? err.code : null,
        });
        await refreshStepsStatus();
        return;
    }
    if (state.status !== "running") {
        try {
            await steps.stop();
        } catch (err) {
            // ignore
        }
        return;
    }
    state.stepsRunning = true;
    state.stepEvents = [];
    resetLivePace();
    state.stepsUnsubscribe = steps.subscribe(onStepEvent);
    stopPaceTimer();
    state.paceTimer = setInterval(() => refreshPace("timer"), PACE_POLL_MS);
    tlog({ type: "event", name: "sensor_started" });
}

async function ensureStepSensor() {
    if (state.status !== "running") return;
    let status = await refreshStepsStatus();
    if (state.status !== "running" || !status.available) return;

    if (status.permission !== "granted") {
        const permission = await steps.requestPermission();
        tlog({ type: "event", name: "permission_result", permission });
        if (state.status !== "running") return;
        status = await refreshStepsStatus();
        if (permission !== "granted") return;
    }
    if (state.status !== "running") return;
    await startSensorNow();
}

function stopStepSensor() {
    tlog({ type: "event", name: "sensor_stop_request", running: state.stepsRunning });
    stopPaceTimer();
    if (state.stepsUnsubscribe) {
        state.stepsUnsubscribe();
        state.stepsUnsubscribe = null;
    }
    state.stepEvents = [];
    if (state.stepsRunning) {
        state.stepsRunning = false;
        Promise.resolve(steps.stop()).catch(() => {});
    }
}

// ---------------- Telemetry plumbing ----------------
function onStepsPoll(info) {
    const rec = {
        type: "poll",
        durMs: Math.round(info.durationMs * 10) / 10,
        ok: !info.error,
    };
    if (info.error) rec.error = info.error;
    const data = info.data;
    if (data) {
        rec.running = data.running === true;
        rec.nowMs = data.nowMs;
        rec.sessionSteps = data.sessionSteps;
        rec.dropped = data.dropped;
        const samples = Array.isArray(data.samples) ? data.samples : [];
        rec.count = samples.length;
        if (samples.length > 0) rec.samples = samples;
    }
    tlog(rec);
}

function onProbeBatch(info) {
    if (!state.telemetry) return;
    const rec = {
        type: "probe",
        durMs: Math.round(info.durationMs * 10) / 10,
    };
    if (info.error) rec.error = info.error;
    const d = info.data;
    if (d) {
        rec.nowMs = d.nowMs;
        rec.running = d.running === true;
        rec.state = [
            d.interactive ? 1 : 0,
            d.keyguard ? 1 : 0,
            d.idle ? 1 : 0,
            d.powerSave ? 1 : 0,
        ];
        if (d.rotationSensor) rec.rotSensor = d.rotationSensor;
        rec.reg = [d.accel ? 1 : 0, d.rot ? 1 : 0, d.detector ? 1 : 0];
        if (Array.isArray(d.events) && d.events.length > 0) rec.events = d.events;
        if (Array.isArray(d.accelSamples) && d.accelSamples.length > 0) {
            rec.accel = d.accelSamples;
        }
        if (Array.isArray(d.rotSamples) && d.rotSamples.length > 0) rec.rot = d.rotSamples;
        if (Array.isArray(d.detectorSamples) && d.detectorSamples.length > 0) {
            rec.detector = d.detectorSamples;
        }
        if (d.dropped) {
            const dropped = d.dropped;
            if (dropped.events || dropped.accel || dropped.rot || dropped.detector) {
                rec.dropped = dropped;
            }
        }
    }
    tlog(rec);
}

async function startProbe() {
    try {
        const ok = await probe.start();
        tlog({ type: "event", name: "probe_start", ok });
    } catch (err) {
        tlog({
            type: "event",
            name: "probe_start_failed",
            message: err && err.message ? err.message : String(err),
        });
        return;
    }
    if (state.status === "running" && !state.probeUnsub) {
        state.probeUnsub = probe.subscribe(onProbeBatch);
    }
}

async function finalizeProbe() {
    if (state.probeUnsub) {
        state.probeUnsub();
        state.probeUnsub = null;
    }
    try {
        await probe.stop();
    } catch (err) {
        // ignore
    }
    // Drain whatever was buffered (including the probe_stop event).
    try {
        const data = await probe.read();
        const now = performance.now();
        onProbeBatch({
            wallNow: Date.now(),
            perfNow: now,
            startWall: Date.now(),
            startPerf: now,
            durationMs: 0,
            error: null,
            data,
        });
    } catch (err) {
        // ignore
    }
    tlog({ type: "event", name: "probe_stopped" });
}

function startHeartbeat() {
    stopHeartbeat();
    state.lastTickWall = Date.now();
    state.lastTickPerf = performance.now();
    state.heartbeatTimer = setInterval(() => {
        const wall = Date.now();
        const perf = performance.now();
        const dw = wall - state.lastTickWall;
        const dp = perf - state.lastTickPerf;
        state.lastTickWall = wall;
        state.lastTickPerf = perf;
        let distanceM = null;
        if (state.status === "running") {
            try {
                distanceM = computeCurrentDistanceM();
            } catch (err) {
                distanceM = null;
            }
        }
        tlog({
            type: "tick",
            dw,
            dp,
            visibility: document.visibilityState,
            focus: document.hasFocus(),
            status: state.status,
            buffer: state.stepEvents.length,
            sessionSteps: state.lastSessionSteps,
            smoothed: round2(state.smoothedCadence),
            stride: state.strideLength,
            distanceM,
        });
    }, PACE_POLL_MS);
}

function stopHeartbeat() {
    if (state.heartbeatTimer !== null) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
    }
}

function startTelemetry(run) {
    const rec = new TelemetryRecorder(telemetryPath(run.id));
    state.telemetry = rec;
    const meta = {
        type: "meta",
        version: 1,
        runId: run.id,
        startTime: run.startTime,
        lapDistance: run.lapDistance,
        strideLength: state.strideLength,
        autoCalibrate: state.autoCalibrate,
        userAgent: navigator.userAgent || null,
        platform: navigator.platform || null,
        language: navigator.language || null,
        timezoneOffsetMin: new Date(run.startTime).getTimezoneOffset(),
        screen: {
            width: window.screen.width,
            height: window.screen.height,
            dpr: window.devicePixelRatio,
        },
        visibility: document.visibilityState,
        focus: document.hasFocus(),
        model: {
            paceWindowMs: PACE_WINDOW_MS,
            pacePollMs: PACE_POLL_MS,
            paceMinSpanMs: PACE_MIN_SPAN_MS,
            paceSmoothTauMs: PACE_SMOOTH_TAU_MS,
            calibrationMinLapMs: CALIBRATION_MIN_LAP_MS,
            calibrationMinSteps: CALIBRATION_MIN_STEPS,
            minStrideM: MIN_STRIDE_M,
            maxStrideM: MAX_STRIDE_M,
            defaultStrideM: DEFAULT_STRIDE_M,
            maxStepEvents: 512,
        },
    };
    rec.start(meta);
    if (!state.telemetryStepsUnsub) {
        state.telemetryStepsUnsub = steps.observe(onStepsPoll);
    }
    return rec;
}

async function closeTelemetry(extra) {
    const rec = state.telemetry;
    if (state.telemetryStepsUnsub) {
        state.telemetryStepsUnsub();
        state.telemetryStepsUnsub = null;
    }
    if (!rec) return;
    const finalRecord = { type: "final", ...rec.stats(), ...(extra || {}) };
    try {
        await rec.close(finalRecord);
    } catch (err) {
        console.error("telemetry: close failed", err);
    }
    if (state.telemetry === rec) state.telemetry = null;
}

async function persistCurrentRun() {
    if (!state.currentRun) return;
    await saveRun(state.currentRun);
}

els.startBtn.addEventListener("click", async () => {
    const now = Date.now();
    state.currentRun = {
        id: crypto.randomUUID(),
        startTime: now,
        lapDistance: state.lapDistance,
        laps: [],
        notes: "",
    };
    state.lastLapStart = now;
    state.lastSessionSteps = 0;
    state.lapStartSteps = 0;
    state.status = "running";
    els.lapsList.innerHTML = "";
    els.totalTime.textContent = formatClockMs(0);
    resetLivePace();
    showClockState();
    startTelemetry(state.currentRun);
    tlog({ type: "event", name: "start" });
    startHeartbeat();
    await persistCurrentRun();
    state.rafId = requestAnimationFrame(tick);
    startProbe().catch(() => {});
    ensureStepSensor().catch(() => {});
});

els.lapBtn.addEventListener("click", async () => {
    if (state.status !== "running") return;
    recordLap();
    if (state.telemetry) state.telemetry.flush();
    await persistCurrentRun();
});

els.stopBtn.addEventListener("click", async () => {
    if (state.status !== "running") return;
    const finalStat = recordLap(false);
    stopStepSensor();
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
    state.status = "stopped";
    els.totalTime.textContent = formatClockMs(finalStat.cumulativeTime);
    showClockState();
    tlog({
        type: "event",
        name: "stop",
        cumulativeTime: finalStat.cumulativeTime,
    });
    stopHeartbeat();
    await finalizeProbe();
    await persistCurrentRun();
    await closeTelemetry({
        reason: "stop",
        cumulativeTime: finalStat.cumulativeTime,
        laps: state.currentRun ? state.currentRun.laps.length : 0,
        sessionSteps: state.lastSessionSteps,
        distanceM: computeCurrentDistanceM(),
        strideLength: state.strideLength,
    });
});

els.resetBtn.addEventListener("click", () => {
    stopStepSensor();
    stopHeartbeat();
    if (state.probeUnsub) {
        state.probeUnsub();
        state.probeUnsub = null;
    }
    Promise.resolve(probe.stop()).catch(() => {});
    if (state.telemetry) {
        closeTelemetry({ reason: "reset" }).catch(() => {});
    }
    state.currentRun = null;
    state.lastLapStart = null;
    state.lastSessionSteps = 0;
    state.lapStartSteps = 0;
    state.status = "idle";
    els.startBtn.hidden = false;
    els.lapsList.innerHTML = "";
    els.totalTime.textContent = formatClockMs(0);
    resetLivePace();
    showClockState();
});

// ---------------- Runs tab ----------------
function runCardHTML(run) {
    const stats = computeLapStats(run);
    const lapCount = stats.length;
    const totalTimeMs = lapCount > 0 ? stats[lapCount - 1].cumulativeTime : 0;
    const avgPace = lapCount > 0 ? totalTimeMs / (lapCount * run.lapDistance) : 0;
    const lapsRows = stats.map((stat, i) => lapRowHTML(i, stat)).join("");
    const notesValue = run.notes || "";

    return `<li class="run-card" data-id="${run.id}">
      <div class="run-card-head">
        <div class="rc-left">
          <span class="rc-date">${formatDate(run.startTime)}</span>
          <span class="rc-total">${formatTime(totalTimeMs)}</span>
        </div>
        <div class="rc-right">
          <span class="rc-avgpace">${formatPace(avgPace)} min/km avg</span>
          <span class="rc-laps">${lapCount} lap${lapCount === 1 ? "" : "s"} · ${run.lapDistance}m laps</span>
        </div>
        <svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
      </div>
      <div class="run-card-body">
        <div class="laps-header">
          <span>#</span><span>Min/km</span><span>Lap</span><span>Total</span>
        </div>
        <ul class="laps-list">${lapsRows}</ul>
        <div class="run-notes-section">
          <label class="run-notes-label" for="notes-${run.id}">Notes</label>
          <textarea id="notes-${run.id}" class="run-notes-input" placeholder="Add notes about this run...">${notesValue}</textarea>
        </div>
      </div>
    </li>`;
}

async function loadRuns() {
    const runs = await loadAllRuns();
    state.runsById.clear();
    if (runs.length === 0) {
        els.runsEmpty.classList.remove("hidden");
        els.runsList.innerHTML = "";
        return;
    }
    els.runsEmpty.classList.add("hidden");
    runs.forEach((r) => state.runsById.set(r.id, r));
    els.runsList.innerHTML = runs.map(runCardHTML).join("");
}

els.runsList.addEventListener("click", (e) => {
    const head = e.target.closest(".run-card-head");
    if (!head) return;
    head.closest(".run-card").classList.toggle("expanded");
});

els.runsList.addEventListener("focusout", async (e) => {
    if (!e.target.classList.contains("run-notes-input")) return;
    const card = e.target.closest(".run-card");
    if (!card) return;
    const runId = card.dataset.id;
    const run = state.runsById.get(runId);
    if (run) {
        run.notes = e.target.value;
        await saveRun(run);
    }
});

// ---------------- Settings panel (per-run lap distance) ----------------
function initSettings() {
    state.lapDistance = loadLapDistanceSetting();
    els.lapDistanceInput.value = state.lapDistance;
    state.strideLength = loadStrideLengthSetting();
    els.strideLengthInput.value = state.strideLength;
    state.autoCalibrate = loadAutoCalibrateSetting();
    els.autoCalibrateInput.checked = state.autoCalibrate;
}

els.lapDistanceInput.addEventListener("change", () => {
    let v = parseInt(els.lapDistanceInput.value, 10);
    if (!v || v < 1) v = DEFAULT_LAP_DISTANCE_M;
    els.lapDistanceInput.value = v;
    const before = state.lapDistance;
    state.lapDistance = v;
    saveLapDistanceSetting(v);
    tlog({ type: "setting", name: "lapDistance", before, after: v });
});

els.strideLengthInput.addEventListener("change", () => {
    setStrideLength(parseFloat(els.strideLengthInput.value), "input");
});

els.autoCalibrateInput.addEventListener("change", () => {
    const before = state.autoCalibrate;
    state.autoCalibrate = !!els.autoCalibrateInput.checked;
    saveAutoCalibrateSetting(state.autoCalibrate);
    tlog({ type: "setting", name: "autoCalibrate", before, after: state.autoCalibrate });
});

els.stepsPermissionBtn.addEventListener("click", async () => {
    const permission = await steps.requestPermission();
    if (permission === "granted") {
        await ensureStepSensor();
    } else {
        await refreshStepsStatus();
    }
});

function logDocState(name) {
    if (!state.telemetry) return;
    tlog({
        type: "doc",
        name,
        visibility: document.visibilityState,
        hidden: document.hidden,
        focus: document.hasFocus(),
        status: state.status,
    });
}

document.addEventListener("visibilitychange", () => {
    logDocState("visibilitychange");
    if (document.visibilityState === "hidden" && state.telemetry) {
        state.telemetry.flush();
    }
});
window.addEventListener("focus", () => logDocState("focus"));
window.addEventListener("blur", () => logDocState("blur"));
window.addEventListener("pageshow", () => logDocState("pageshow"));
document.addEventListener("freeze", () => logDocState("freeze"));
document.addEventListener("resume", () => logDocState("resume"));
window.addEventListener("error", (e) => {
    tlog({
        type: "error",
        name: "error",
        message: String(e.message || e.error || ""),
        source: e.filename || null,
        line: e.lineno || null,
        col: e.colno || null,
    });
});
window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason;
    const message = reason && (reason.stack || reason.message) ? reason.stack || reason.message : String(reason);
    tlog({ type: "error", name: "unhandledrejection", message });
});

window.addEventListener("pagehide", () => {
    logDocState("pagehide");
    stopStepSensor();
    if (state.telemetry) state.telemetry.flush();
});

// ---------------- Init ----------------
(async function init() {
    initSettings();
    await loadRuns();
    await refreshStepsStatus();
    showClockState();
})();
