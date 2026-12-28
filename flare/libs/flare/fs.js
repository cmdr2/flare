// FlareFS: promise-based file system API backed by the real Flare folder
// through Tauri commands. No IndexedDB, no globals, no fallbacks.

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
        if (err.path === undefined && path !== undefined) {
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
    return fsError(code, message || code, errPath);
}

function invokeFunction() {
    const invoke = globalThis.__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function') {
        throw fsError('ENOSYS', 'flare runtime unavailable');
    }
    return invoke;
}

async function call(command, args, options) {
    const invoke = invokeFunction();
    try {
        return await invoke(command, args, options);
    } catch (err) {
        throw normalizeError(err);
    }
}

function assertPath(path) {
    if (typeof path !== 'string') {
        throw fsError('EINVAL', 'path must be a string', path);
    }
}

function normalizeEncoding(encoding) {
    if (encoding === undefined || encoding === null) {
        return null;
    }
    switch (String(encoding).toLowerCase()) {
        case 'utf8':
        case 'utf-8':
            return 'utf8';
        case 'ascii':
            return 'ascii';
        case 'latin1':
        case 'binary':
            return 'latin1';
        case 'base64':
            return 'base64';
        case 'hex':
            return 'hex';
        case 'ucs2':
        case 'ucs-2':
        case 'utf16le':
        case 'utf-16le':
            return 'utf16le';
        default:
            throw fsError('EINVAL', `unknown encoding: ${encoding}`);
    }
}

function toBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function fromBase64(text) {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

function encodeString(text, encoding) {
    switch (encoding) {
        case 'utf8':
            return new TextEncoder().encode(text);
        case 'ascii': {
            const out = new Uint8Array(text.length);
            for (let i = 0; i < text.length; i += 1) {
                out[i] = text.charCodeAt(i) & 0x7f;
            }
            return out;
        }
        case 'latin1': {
            const out = new Uint8Array(text.length);
            for (let i = 0; i < text.length; i += 1) {
                out[i] = text.charCodeAt(i) & 0xff;
            }
            return out;
        }
        case 'utf16le': {
            const out = new Uint8Array(text.length * 2);
            for (let i = 0; i < text.length; i += 1) {
                const code = text.charCodeAt(i);
                out[i * 2] = code & 0xff;
                out[i * 2 + 1] = (code >> 8) & 0xff;
            }
            return out;
        }
        case 'hex': {
            if (text.length % 2 !== 0) {
                throw fsError('EINVAL', 'invalid hex string');
            }
            const out = new Uint8Array(text.length / 2);
            for (let i = 0; i < out.length; i += 1) {
                const byte = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
                if (Number.isNaN(byte)) {
                    throw fsError('EINVAL', 'invalid hex string');
                }
                out[i] = byte;
            }
            return out;
        }
        case 'base64':
            return fromBase64(text);
        default:
            throw fsError('EINVAL', `unknown encoding: ${encoding}`);
    }
}

function decodeBytes(bytes, encoding) {
    switch (encoding) {
        case 'utf8':
            return new TextDecoder('utf-8').decode(bytes);
        case 'ascii': {
            let out = '';
            for (let i = 0; i < bytes.length; i += 1) {
                out += String.fromCharCode(bytes[i] & 0x7f);
            }
            return out;
        }
        case 'latin1': {
            let out = '';
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
                out += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            return out;
        }
        case 'utf16le': {
            let out = '';
            for (let i = 0; i + 1 < bytes.length; i += 2) {
                out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
            }
            return out;
        }
        case 'hex': {
            let out = '';
            for (let i = 0; i < bytes.length; i += 1) {
                out += bytes[i].toString(16).padStart(2, '0');
            }
            return out;
        }
        case 'base64':
            return toBase64(bytes);
        default:
            throw fsError('EINVAL', `unknown encoding: ${encoding}`);
    }
}

function toUint8Array(data, path) {
    if (data instanceof Uint8Array) {
        return data;
    }
    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    throw fsError('EINVAL', 'data must be a string, Uint8Array, ArrayBuffer, or ArrayBufferView', path);
}

function responseToBytes(response) {
    if (response instanceof Uint8Array) {
        return response;
    }
    if (response instanceof ArrayBuffer) {
        return new Uint8Array(response);
    }
    if (ArrayBuffer.isView(response)) {
        return new Uint8Array(response.buffer, response.byteOffset, response.byteLength);
    }
    if (Array.isArray(response)) {
        return Uint8Array.from(response);
    }
    if (response && typeof response === 'object' && Array.isArray(response.data)) {
        return Uint8Array.from(response.data);
    }
    return new Uint8Array(0);
}

function makeStats(raw, path) {
    if (!raw || typeof raw !== 'object') {
        throw fsError('EIO', 'invalid stat response', path);
    }
    return {
        type: raw.type,
        size: raw.size,
        mode: raw.mode,
        mtimeMs: raw.mtimeMs,
        ctimeMs: raw.ctimeMs,
        atimeMs: raw.atimeMs,
        mtime: new Date(raw.mtimeMs),
        ctime: new Date(raw.ctimeMs),
        atime: new Date(raw.atimeMs),
        ino: raw.ino || 0,
        dev: raw.dev || 0,
        nlink: raw.nlink || 0,
        uid: raw.uid || 0,
        gid: raw.gid || 0,
        isFile() {
            return this.type === 'file';
        },
        isDirectory() {
            return this.type === 'dir';
        },
        isSymbolicLink() {
            return false;
        }
    };
}

export class FlareFS {
    async readFile(path, opts) {
        assertPath(path);
        const encoding = normalizeEncoding(typeof opts === 'string' ? opts : opts?.encoding);
        let response;
        try {
            response = await call('flare_fs_read', { path });
        } catch (err) {
            throw normalizeError(err, path);
        }
        const bytes = responseToBytes(response);
        return encoding ? decodeBytes(bytes, encoding) : bytes;
    }

    async writeFile(path, data, opts) {
        assertPath(path);
        const options = typeof opts === 'string' ? { encoding: opts } : (opts ?? {});
        const encoding = normalizeEncoding(
            options.encoding ?? (typeof data === 'string' ? 'utf8' : null)
        );
        let bytes;
        if (typeof data === 'string') {
            bytes = encodeString(data, encoding ?? 'utf8');
        } else {
            // Copy into a plain Uint8Array: Buffer polyfills define toJSON(),
            // which would otherwise change the Android IPC JSON payload shape.
            bytes = new Uint8Array(toUint8Array(data, path));
        }
        const headers = {
            'x-flare-path': encodeURIComponent(path)
        };
        if (typeof options.mode === 'number') {
            headers['x-flare-mode'] = String(options.mode);
        }
        try {
            await call('flare_fs_write', bytes, { headers });
        } catch (err) {
            throw normalizeError(err, path);
        }
    }

    async unlink(path) {
        assertPath(path);
        await call('flare_fs_unlink', { path });
    }

    async rename(oldPath, newPath) {
        assertPath(oldPath);
        assertPath(newPath);
        await call('flare_fs_rename', { oldPath, newPath });
    }

    async cp(src, dest, opts) {
        assertPath(src);
        assertPath(dest);
        const options = opts ?? {};
        await call('flare_fs_copy', {
            src,
            dest,
            options: {
                recursive: !!options.recursive,
                force: options.force === undefined ? null : !!options.force,
                errorOnExist: !!options.errorOnExist
            }
        });
    }

    async mkdir(path, opts) {
        assertPath(path);
        const options = opts ?? {};
        await call('flare_fs_mkdir', {
            path,
            recursive: !!options.recursive,
            mode: typeof options.mode === 'number' ? options.mode : null
        });
    }

    async rmdir(path) {
        assertPath(path);
        await call('flare_fs_rmdir', { path });
    }

    async readdir(path, opts) {
        assertPath(path);
        let items;
        try {
            items = await call('flare_fs_readdir', { path });
        } catch (err) {
            throw normalizeError(err, path);
        }
        const list = Array.isArray(items) ? items : [];
        const withFileTypes = opts && typeof opts === 'object' && opts.withFileTypes === true;
        if (!withFileTypes) {
            return list.map((item) => item.name);
        }
        return list.map((item) => ({
            name: item.name,
            isFile: () => item.isFile === true,
            isDirectory: () => item.isDir === true,
            isSymbolicLink: () => false
        }));
    }

    async stat(path) {
        assertPath(path);
        let raw;
        try {
            raw = await call('flare_fs_stat', { path });
        } catch (err) {
            throw normalizeError(err, path);
        }
        return makeStats(raw, path);
    }

    async chmod(path, mode) {
        assertPath(path);
        if (typeof mode !== 'number' || !Number.isFinite(mode)) {
            throw fsError('EINVAL', 'mode must be a number', path);
        }
        await call('flare_fs_chmod', { path, mode: mode >>> 0 });
    }

    get promises() {
        return this;
    }
}

export const fs = new FlareFS();

export default fs;
