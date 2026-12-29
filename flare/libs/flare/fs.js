// FlareFS: promise-based file system API backed by the real Flare folder
// through Tauri commands. Follows Node's `fs/promises` conventions (coded
// errors, encodings, Stats) with no IndexedDB, no globals, no fallbacks.

import { FlareError, invoke, normalizeError } from './native.js';

async function call(command, args, path, options) {
    try {
        return await invoke(command, args, options);
    } catch (err) {
        throw normalizeError(err, path);
    }
}

function assertPath(path) {
    if (typeof path !== 'string') {
        throw new FlareError('EINVAL', 'path must be a string', path);
    }
}

function joinPath(dir, name) {
    return dir.endsWith('/') ? dir + name : dir + '/' + name;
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
            throw new FlareError('EINVAL', `unknown encoding: ${encoding}`);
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
                throw new FlareError('EINVAL', 'invalid hex string');
            }
            const out = new Uint8Array(text.length / 2);
            for (let i = 0; i < out.length; i += 1) {
                const byte = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
                if (Number.isNaN(byte)) {
                    throw new FlareError('EINVAL', 'invalid hex string');
                }
                out[i] = byte;
            }
            return out;
        }
        case 'base64':
            return fromBase64(text);
        default:
            throw new FlareError('EINVAL', `unknown encoding: ${encoding}`);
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
            throw new FlareError('EINVAL', `unknown encoding: ${encoding}`);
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
    throw new FlareError('EINVAL', 'data must be a string, Uint8Array, ArrayBuffer, or ArrayBufferView', path);
}

function responseToBytes(response) {
    if (response instanceof ArrayBuffer) {
        return new Uint8Array(response);
    }
    throw new FlareError('EIO', 'invalid read response');
}

function dataToBytes(data, encoding, path) {
    if (typeof data === 'string') {
        return encodeString(data, encoding ?? 'utf8');
    }
    // Copy into a plain Uint8Array: Buffer polyfills define toJSON(), which
    // would otherwise change the Android IPC JSON payload shape.
    return new Uint8Array(toUint8Array(data, path));
}

function writeOptions(opts, data) {
    const options = typeof opts === 'string' ? { encoding: opts } : (opts ?? {});
    const encoding = normalizeEncoding(
        options.encoding ?? (typeof data === 'string' ? 'utf8' : null)
    );
    return { encoding, mode: typeof options.mode === 'number' ? options.mode : undefined };
}

function makeStats(raw) {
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
        ino: raw.ino,
        dev: raw.dev,
        nlink: raw.nlink,
        uid: raw.uid,
        gid: raw.gid,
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
        const response = await call('flare_fs_read', { path }, path);
        const bytes = responseToBytes(response);
        return encoding ? decodeBytes(bytes, encoding) : bytes;
    }

    async writeFile(path, data, opts) {
        assertPath(path);
        const { encoding, mode } = writeOptions(opts, data);
        const bytes = dataToBytes(data, encoding, path);
        const headers = { 'x-flare-path': encodeURIComponent(path) };
        if (mode !== undefined) {
            headers['x-flare-mode'] = String(mode);
        }
        await call('flare_fs_write', bytes, path, { headers });
    }

    async appendFile(path, data, opts) {
        assertPath(path);
        const { encoding, mode } = writeOptions(opts, data);
        const addition = dataToBytes(data, encoding, path);
        let existing = new Uint8Array(0);
        try {
            existing = responseToBytes(await call('flare_fs_read', { path }, path));
        } catch (err) {
            if (!err || err.code !== 'ENOENT') {
                throw err;
            }
        }
        const bytes = new Uint8Array(existing.length + addition.length);
        bytes.set(existing, 0);
        bytes.set(addition, existing.length);
        const headers = { 'x-flare-path': encodeURIComponent(path) };
        if (mode !== undefined) {
            headers['x-flare-mode'] = String(mode);
        }
        await call('flare_fs_write', bytes, path, { headers });
    }

    async unlink(path) {
        assertPath(path);
        await call('flare_fs_unlink', { path }, path);
    }

    async rename(oldPath, newPath) {
        assertPath(oldPath);
        assertPath(newPath);
        await call('flare_fs_rename', { oldPath, newPath }, oldPath);
    }

    async cp(src, dest, opts) {
        assertPath(src);
        assertPath(dest);
        const options = opts ?? {};
        await call(
            'flare_fs_copy',
            {
                src,
                dest,
                options: {
                    recursive: !!options.recursive,
                    force: options.force === undefined ? null : !!options.force,
                    errorOnExist: !!options.errorOnExist
                }
            },
            src
        );
    }

    async copyFile(src, dest) {
        assertPath(src);
        assertPath(dest);
        await call(
            'flare_fs_copy',
            {
                src,
                dest,
                options: { recursive: false, force: true, errorOnExist: false }
            },
            src
        );
    }

    async mkdir(path, opts) {
        assertPath(path);
        const options = opts ?? {};
        await call(
            'flare_fs_mkdir',
            {
                path,
                recursive: !!options.recursive,
                mode: typeof options.mode === 'number' ? options.mode : null
            },
            path
        );
    }

    async rmdir(path) {
        assertPath(path);
        await call('flare_fs_rmdir', { path }, path);
    }

    async rm(path, opts) {
        assertPath(path);
        const options = opts ?? {};
        const recursive = !!options.recursive;
        const force = !!options.force;
        let stats;
        try {
            stats = await this.stat(path);
        } catch (err) {
            if (force && err && err.code === 'ENOENT') {
                return;
            }
            throw err;
        }
        if (stats.isDirectory()) {
            if (!recursive) {
                throw new FlareError('EISDIR', `path is a directory: ${path}`, path);
            }
            const names = await this.readdir(path);
            for (const name of names) {
                await this.rm(joinPath(path, name), { recursive: true, force });
            }
            await call('flare_fs_rmdir', { path }, path);
            return;
        }
        await call('flare_fs_unlink', { path }, path);
    }

    async readdir(path, opts) {
        assertPath(path);
        const items = await call('flare_fs_readdir', { path }, path);
        const withFileTypes = opts && typeof opts === 'object' && opts.withFileTypes === true;
        if (!withFileTypes) {
            return items.map((item) => item.name);
        }
        return items.map((item) => ({
            name: item.name,
            isFile: () => item.isFile,
            isDirectory: () => item.isDir,
            isSymbolicLink: () => false
        }));
    }

    async stat(path) {
        assertPath(path);
        const raw = await call('flare_fs_stat', { path }, path);
        return makeStats(raw);
    }

    async access(path) {
        assertPath(path);
        await this.stat(path);
    }

    async chmod(path, mode) {
        assertPath(path);
        if (typeof mode !== 'number' || !Number.isFinite(mode)) {
            throw new FlareError('EINVAL', 'mode must be a number', path);
        }
        await call('flare_fs_chmod', { path, mode: mode >>> 0 }, path);
    }

    get promises() {
        return this;
    }
}

export const fs = new FlareFS();

export default fs;
