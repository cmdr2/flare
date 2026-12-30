// FlareProbe: temporary instrumentation bridge for the stopwatch telemetry
// experiment. Exposes raw sensor streams and device state that other modules
// do not surface:
//
//   - screen on/off, user-present and activity resume/pause events
//   - power state (interactive, keyguard locked, device idle, power save)
//   - accelerometer samples (`[[tMs, x, y, z, receivedMs], ...]`)
//   - rotation-vector samples (`[[tMs, x, y, z, w, receivedMs], ...]`)
//   - step-detector events (`[[tMs, receivedMs], ...]`)
//   - event codes: 1 resume, 2 pause, 3 screen_on, 4 screen_off,
//     5 user_present, 6 probe_start, 7 probe_stop
//
// Every queue is drained on read, so batches received after a JS stall contain
// everything recorded while the webview was paused. Timestamps use the
// `SystemClock.elapsedRealtime` time base (ms), the same base as the step
// counter.

import { FlareError, invoke } from './native.js';

const POLL_MS = 250;

let pollTimer = null;
let pollInFlight = false;
const listeners = new Set();

async function start() {
    const result = await invoke('flare_probe_start');
    if (!result || result.ok !== true) {
        throw new FlareError(
            'EIO',
            result && typeof result.error === 'string'
                ? result.error
                : 'Could not start the probe'
        );
    }
    return true;
}

async function stop() {
    await invoke('flare_probe_stop');
}

async function read() {
    return invoke('flare_probe_read');
}

// Subscribes to probe batches. `listener` receives
// `{ wallNow, perfNow, startWall, startPerf, durationMs, error, data }` for
// every poll. Returns an unsubscribe function.
function subscribe(listener) {
    if (typeof listener !== 'function') {
        throw new FlareError('EINVAL', 'listener must be a function');
    }
    listeners.add(listener);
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

function startPolling() {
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
}

async function pollTick() {
    if (pollInFlight) {
        return;
    }
    pollInFlight = true;
    const startWall = Date.now();
    const startPerf = performance.now();
    let data = null;
    let error = null;
    try {
        data = await invoke('flare_probe_read');
    } catch (err) {
        error = err && err.message ? err.message : String(err);
    } finally {
        const info = {
            wallNow: Date.now(),
            perfNow: performance.now(),
            startWall,
            startPerf,
            durationMs: performance.now() - startPerf,
            error,
            data
        };
        for (const listener of Array.from(listeners)) {
            try {
                listener(info);
            } catch (err) {
                console.error('flare: probe listener failed', err);
            }
        }
        pollInFlight = false;
    }
}

export const probe = {
    start,
    stop,
    read,
    subscribe
};

export default probe;
