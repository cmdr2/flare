// Shared plumbing for Flare's native feature APIs.
//
// Feature modules (fs.js, steps.js, shortcuts.js, …) build on this core so
// runtime detection, error shapes, and permission states are consistent across
// every native feature.

export const PERMISSION = Object.freeze({
    GRANTED: 'granted',
    PROMPT: 'prompt',
    UNAVAILABLE: 'unavailable'
});

export class FlareError extends Error {
    constructor(code, message, path) {
        super(message || code);
        this.name = 'FlareError';
        this.code = code;
        if (path !== undefined && path !== null) {
            this.path = path;
        }
    }
}

// Normalizes any error crossing the IPC boundary into an Error carrying a
// string `code` (and optional `path`), matching Node-style error shapes.
export function normalizeError(err, path) {
    if (err instanceof Error && typeof err.code === 'string') {
        if (err.path === undefined && path !== undefined && path !== null) {
            err.path = path;
        }
        return err;
    }
    let code = 'EIO';
    let message = '';
    let errPath = path;
    if (err && typeof err === 'object') {
        if (typeof err.code === 'string') {
            code = err.code;
        }
        if (typeof err.message === 'string') {
            message = err.message;
        }
        if (typeof err.path === 'string') {
            errPath = err.path;
        }
    } else if (typeof err === 'string') {
        message = err;
    }
    return new FlareError(code, message || code, errPath);
}

// Calls a Flare runtime command. Rejects with a normalized error carrying a
// `code`; throws ENOSYS when running outside the Flare runtime.
export async function invoke(command, args, options) {
    const core = globalThis.__TAURI__?.core;
    if (!core || typeof core.invoke !== 'function') {
        throw new FlareError('ENOSYS', 'flare runtime unavailable');
    }
    try {
        return await core.invoke(command, args ?? {}, options);
    } catch (err) {
        throw normalizeError(err);
    }
}
