// FlareSteps: access the device's hardware step sensor through the Flare
// runtime. On Android this is the phone's step counter/step detector; other
// platforms report the sensor as unavailable. On Android 10+ the app needs the
// ACTIVITY_RECOGNITION permission, which `requestPermission()` prompts for.

function invokeFunction() {
    const invoke = globalThis.__TAURI__?.core?.invoke;
    if (typeof invoke !== "function") {
        throw new Error("flare runtime unavailable");
    }
    return invoke;
}

function unavailable(reason) {
    return { available: false, permission: "unavailable", running: false, reason };
}

async function call(command) {
    try {
        return await invokeFunction()(command, {});
    } catch (err) {
        // Older runtimes do not expose the step commands; treat as unavailable.
        return null;
    }
}

export const steps = {
    /** Returns { available, permission: 'granted'|'required'|'unavailable', running, sensor }. */
    async status() {
        const result = await call("flare_steps_status");
        if (!result || typeof result !== "object") {
            return unavailable("Step counter is not supported by this runtime");
        }
        return result;
    },

    /** Shows the Android motion/activity permission prompt for this app. */
    async requestPermission() {
        await call("flare_steps_request_permission");
    },

    /** Registers the step sensor. Returns true when the sensor is listening. */
    async start() {
        const result = await call("flare_steps_start");
        return result === true;
    },

    async stop() {
        await call("flare_steps_stop");
    },

    /**
     * Returns a snapshot of recent step events:
     * { running, sessionSteps, nowMs, samples: [[timeMs, cumulativeSteps], ...] }
     * `timeMs` is in the device's elapsed-realtime time base (milliseconds).
     */
    async read() {
        const result = await call("flare_steps_read");
        if (!result || typeof result !== "object" || !Array.isArray(result.samples)) {
            return { running: false, sessionSteps: 0, nowMs: 0, samples: [] };
        }
        return result;
    },
};
