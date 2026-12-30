// FlareSteps: device step-sensor API.
//
// Permission states use the Web Permissions vocabulary:
//   'granted'     – the runtime may use the step sensor
//   'prompt'      – the OS permission has not been granted yet
//   'unavailable' – no step sensor on this device/platform
//
// Typical use:
//   const status = await steps.status();
//   if (status.available && status.permission === 'prompt') {
//       await steps.requestPermission();
//   }
//   await steps.start();
//   const unsubscribe = steps.subscribe(({ steps, timestamp }) => { ... });
//   ...
//   unsubscribe();
//   await steps.stop();
//
// For instrumentation, `steps.observe(fn)` receives every raw `flare_steps_read`
// poll result (native timing metadata, raw samples, errors) without affecting
// step delivery.

import { FlareError, invoke, PERMISSION } from './native.js';

const POLL_MS = 250;
const PERMISSION_POLL_MS = 250;
const PERMISSION_TIMEOUT_MS = 15000;

let pollTimer = null;
let pollInFlight = false;
let streamStarted = false;
let lastEvent = null;
let lastSampleTime = null;
let lastEmitTimestamp = 0;
const listeners = new Set();
const observers = new Set();

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function status() {
    const raw = await invoke('flare_steps_status');
    const result = {
        available: raw.available === true,
        permission: raw.permission,
        running: raw.running === true
    };
    if (raw.sensor !== undefined && raw.sensor !== null) {
        result.sensor = raw.sensor;
    }
    if (typeof raw.reason === 'string') {
        result.reason = raw.reason;
    }
    return result;
}

// Shows the OS permission prompt (Android 10+ motion/activity permission) and
// resolves to the resulting permission state. Resolves immediately when the
// feature is unavailable or already granted.
async function requestPermission() {
    const current = await status();
    if (!current.available || current.permission === PERMISSION.GRANTED) {
        return current.permission;
    }
    await invoke('flare_steps_request_permission');
    const deadline = Date.now() + PERMISSION_TIMEOUT_MS;
    while (Date.now() < deadline) {
        await delay(PERMISSION_POLL_MS);
        const next = await status();
        if (!next.available) {
            return PERMISSION.UNAVAILABLE;
        }
        if (next.permission !== PERMISSION.PROMPT) {
            return next.permission;
        }
    }
    return PERMISSION.PROMPT;
}

// Registers the step sensor. Throws FlareError(EUNAVAILABLE) when there is no
// sensor on this platform, or FlareError(EPERM) when permission is missing.
async function start() {
    const current = await status();
    if (!current.available) {
        throw new FlareError(
            'EUNAVAILABLE',
            current.reason || 'Step counter is unavailable on this device'
        );
    }
    if (current.permission !== PERMISSION.GRANTED) {
        throw new FlareError('EPERM', 'Step counter permission has not been granted');
    }
    const ok = await invoke('flare_steps_start');
    if (ok !== true) {
        throw new FlareError('EIO', 'Could not start the step sensor');
    }
    resetStream();
}

async function stop() {
    await invoke('flare_steps_stop');
    resetStream();
}

// Subscribes to step updates. `listener` is called with `{ steps, timestamp }`
// where `steps` is the number of steps in the current sensor session and
// `timestamp` is the wall-clock time (ms since the Unix epoch) of the step
// sample. Returns an unsubscribe function.
function subscribe(listener) {
    if (typeof listener !== 'function') {
        throw new FlareError('EINVAL', 'listener must be a function');
    }
    listeners.add(listener);
    if (lastEvent !== null) {
        deliver(listener, lastEvent);
    }
    if (listeners.size === 1) {
        startPolling();
    }
    return () => {
        if (!listeners.delete(listener)) {
            return;
        }
        if (listeners.size === 0) {
            stopPolling();
        }
    };
}

// Diagnostic hook: `observer` is called with the raw result of every
// `flare_steps_read` poll (including the native timing metadata and any error).
// Intended for telemetry/instrumentation; it does not affect step delivery.
function observe(observer) {
    if (typeof observer !== 'function') {
        throw new FlareError('EINVAL', 'observer must be a function');
    }
    observers.add(observer);
    return () => {
        observers.delete(observer);
    };
}

function resetStream() {
    streamStarted = false;
    lastEvent = null;
    lastSampleTime = null;
    lastEmitTimestamp = 0;
}

function startPolling() {
    resetStream();
    if (pollTimer !== null) {
        return;
    }
    pollTick();
    pollTimer = setInterval(pollTick, POLL_MS);
}

function stopPolling() {
    if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
    resetStream();
}

async function pollTick() {
    if (pollInFlight) {
        return;
    }
    pollInFlight = true;
    const startedWall = Date.now();
    const startedPerf = performance.now();
    let data = null;
    let error = null;
    try {
        data = await invoke('flare_steps_read');
        handleSnapshot(data);
    } catch (err) {
        // Transient runtime errors are retried on the next poll.
        error = err && err.message ? err.message : String(err);
    } finally {
        notifyObservers({
            wallNow: Date.now(),
            perfNow: performance.now(),
            startWall: startedWall,
            startPerf: startedPerf,
            durationMs: performance.now() - startedPerf,
            error,
            data
        });
        pollInFlight = false;
    }
}

function notifyObservers(info) {
    for (const observer of Array.from(observers)) {
        try {
            observer(info);
        } catch (err) {
            console.error('flare: steps observer failed', err);
        }
    }
}

function handleSnapshot(data) {
    if (data.running !== true) {
        if (streamStarted || lastEvent !== null) {
            resetStream();
        }
        return;
    }
    const samples = data.samples;
    const nowMs = Number(data.nowMs);
    const sessionSteps = Math.max(0, Number(data.sessionSteps) || 0);
    const wallNow = Date.now();
    const offset = Number.isFinite(nowMs) ? wallNow - nowMs : 0;

    if (!streamStarted) {
        streamStarted = true;
        if (samples.length > 0) {
            lastSampleTime = Number(samples[samples.length - 1][0]);
        }
        emit({ steps: Math.round(sessionSteps), timestamp: wallNow });
        return;
    }

    if (samples.length === 0) {
        return;
    }
    const latestRaw = Number(samples[samples.length - 1][1]);
    for (const sample of samples) {
        const timeMs = Number(sample[0]);
        const rawTotal = Number(sample[1]);
        if (!Number.isFinite(timeMs) || !Number.isFinite(rawTotal)) {
            continue;
        }
        if (lastSampleTime !== null && timeMs <= lastSampleTime) {
            continue;
        }
        lastSampleTime = timeMs;
        if (!Number.isFinite(latestRaw)) {
            continue;
        }
        let count = sessionSteps - (latestRaw - rawTotal);
        if (!Number.isFinite(count) || count < 0) {
            count = 0;
        }
        if (lastEvent !== null && count < lastEvent.steps) {
            count = lastEvent.steps;
        }
        emit({ steps: Math.round(count), timestamp: offset + timeMs });
    }
}

function emit(event) {
    // Guard against small clock-offset jitter between polls so listeners see
    // monotonically increasing timestamps.
    if (event.timestamp < lastEmitTimestamp) {
        event.timestamp = lastEmitTimestamp;
    }
    lastEmitTimestamp = event.timestamp;
    lastEvent = event;
    for (const listener of Array.from(listeners)) {
        deliver(listener, event);
    }
}

function deliver(listener, event) {
    try {
        listener({ steps: event.steps, timestamp: event.timestamp });
    } catch (err) {
        console.error('flare: steps listener failed', err);
    }
}

export const steps = {
    status,
    requestPermission,
    start,
    stop,
    subscribe,
    observe
};

export default steps;
