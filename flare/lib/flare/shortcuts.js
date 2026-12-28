// App metadata + shortcut installation helpers for the Flare runtime.

function fsError(code, message, path) {
    const error = new Error(message || code);
    error.code = code;
    if (path !== undefined && path !== null) {
        error.path = path;
    }
    return error;
}

function normalizeError(err, path) {
    if (err instanceof Error && typeof err.code === 'string') {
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
    return fsError(code, message || code, errPath);
}

async function call(command, args, path) {
    const core = globalThis.__TAURI__?.core;
    if (!core || typeof core.invoke !== 'function') {
        throw fsError('ENOSYS', 'flare runtime unavailable', path);
    }
    try {
        return await core.invoke(command, args);
    } catch (err) {
        throw normalizeError(err, path);
    }
}

export async function listApps() {
    return call('flare_apps_list');
}

export async function listShortcuts() {
    return call('flare_shortcuts_list');
}

export async function installShortcut(app) {
    return call('flare_shortcuts_install', { app }, app);
}

export async function uninstallShortcut(app) {
    return call('flare_shortcuts_uninstall', { app }, app);
}

export async function openApp(app) {
    const url = 'flare://apps/' + encodeURIComponent(app) + '/';
    return call('flare_open_window', { url });
}
