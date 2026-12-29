import { fs } from "/libs/flare/fs.js";
import { steps } from "/libs/flare/steps.js";

// ---------------- Filesystem layout ----------------
// /home/.stopwatch/runs/<run_guid>.json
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

    // Persist only the lap time; step counts stay in memory for live pace
    // and stride calibration so the run JSON stays small.
    state.currentRun.laps.push({ lapTime });
    state.lastLapStart = now;

    if (allowCalibrate && lapSteps > 0) {
        maybeCalibrateStride(lapTime, lapSteps);
    }
    updateLiveDistance();

    const stats = computeLapStats(state.currentRun);
    const lastIndex = stats.length - 1;
    // Newest lap goes at the bottom, and keep it scrolled into view.
    els.lapsList.insertAdjacentHTML("beforeend", lapRowHTML(lastIndex, stats[lastIndex]));
    els.lapsList.scrollTop = els.lapsList.scrollHeight;
    return stats[lastIndex];
}

function maybeCalibrateStride(lapTime, lapSteps) {
    if (!state.autoCalibrate) return;
    if (lapTime < CALIBRATION_MIN_LAP_MS || lapSteps < CALIBRATION_MIN_STEPS) return;
    const stride = state.lapDistance / lapSteps;
    if (!Number.isFinite(stride)) return;
    // Ignore implausible values (e.g. a mis-timed or mis-configured lap).
    if (stride < MIN_STRIDE_M || stride > MAX_STRIDE_M) return;
    setStrideLength(stride);
}

function setStrideLength(v) {
    state.strideLength = clampStride(v);
    els.strideLengthInput.value = state.strideLength;
    saveStrideLengthSetting(state.strideLength);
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
    refreshPace();
}

function refreshPace() {
    updateLiveDistance();
    const now = Date.now();
    const cutoff = now - PACE_WINDOW_MS;
    while (state.stepEvents.length > 0 && state.stepEvents[0].t < cutoff) {
        state.stepEvents.shift();
    }
    const cadence = computeCadence(state.stepEvents, now);
    if (cadence == null) {
        state.smoothedCadence = null;
        state.lastPaceUpdateMs = null;
        setLivePaceText("--:--");
        return;
    }
    const perfNow = performance.now();
    if (state.smoothedCadence == null || state.lastPaceUpdateMs == null) {
        state.smoothedCadence = cadence;
    } else {
        const dt = Math.min(2000, Math.max(0, perfNow - state.lastPaceUpdateMs));
        const alpha = 1 - Math.exp(-dt / PACE_SMOOTH_TAU_MS);
        state.smoothedCadence += alpha * (cadence - state.smoothedCadence);
    }
    state.lastPaceUpdateMs = perfNow;

    const speed = (state.smoothedCadence / 60) * state.strideLength; // m/s
    if (Number.isFinite(speed) && speed > 0.1) {
        setLivePaceText(formatPace(1000 / speed));
    } else {
        setLivePaceText("--:--");
    }
}

function stopPaceTimer() {
    if (state.paceTimer) {
        clearInterval(state.paceTimer);
        state.paceTimer = null;
    }
}

async function refreshStepsStatus() {
    const status = await steps.status();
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
    try {
        await steps.start();
    } catch (err) {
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
    state.paceTimer = setInterval(refreshPace, PACE_POLL_MS);
}

async function ensureStepSensor() {
    if (state.status !== "running") return;
    let status = await refreshStepsStatus();
    if (state.status !== "running" || !status.available) return;

    if (status.permission !== "granted") {
        const permission = await steps.requestPermission();
        if (state.status !== "running") return;
        status = await refreshStepsStatus();
        if (permission !== "granted") return;
    }
    if (state.status !== "running") return;
    await startSensorNow();
}

function stopStepSensor() {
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
    await persistCurrentRun();
    state.rafId = requestAnimationFrame(tick);
    ensureStepSensor().catch(() => {});
});

els.lapBtn.addEventListener("click", async () => {
    if (state.status !== "running") return;
    recordLap();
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
    await persistCurrentRun();
});

els.resetBtn.addEventListener("click", () => {
    stopStepSensor();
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
    state.lapDistance = v;
    saveLapDistanceSetting(v);
});

els.strideLengthInput.addEventListener("change", () => {
    setStrideLength(parseFloat(els.strideLengthInput.value));
});

els.autoCalibrateInput.addEventListener("change", () => {
    state.autoCalibrate = !!els.autoCalibrateInput.checked;
    saveAutoCalibrateSetting(state.autoCalibrate);
});

els.stepsPermissionBtn.addEventListener("click", async () => {
    const permission = await steps.requestPermission();
    if (permission === "granted") {
        await ensureStepSensor();
    } else {
        await refreshStepsStatus();
    }
});

window.addEventListener("pagehide", () => {
    stopStepSensor();
});

// ---------------- Init ----------------
(async function init() {
    initSettings();
    await loadRuns();
    await refreshStepsStatus();
    showClockState();
})();
