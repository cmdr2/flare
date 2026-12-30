// Git-based sync for /home against github.com/cmdr2/flare-home.
//
// /home is a git worktree with /home/.git. All state lives in git itself
// (refs, index, and standard MERGE_HEAD/MERGE_MSG while a merge is pending).

import { Buffer } from '/libs/buffer.mjs';
import { installFetchProxy } from '/libs/flare/fetch.js';
import { fs } from '/libs/flare/fs.js';

if (!globalThis.Buffer) {
    globalThis.Buffer = Buffer;
}

installFetchProxy();

function unsupportedSymlinkError() {
    const error = new Error('symbolic links are not supported');
    error.code = 'ENOSYS';
    return error;
}

const gitFs = {
    promises: {
        readFile: (path, options) => fs.readFile(path, options),
        writeFile: (path, data, options) => fs.writeFile(path, data, options),
        unlink: (path) => fs.unlink(path),
        readdir: (path) => fs.readdir(path),
        mkdir: (path, options) => fs.mkdir(path, options),
        rmdir: (path) => fs.rmdir(path),
        stat: (path) => fs.stat(path),
        lstat: (path) => fs.stat(path),
        readlink: async () => {
            throw unsupportedSymlinkError();
        },
        symlink: async () => {
            throw unsupportedSymlinkError();
        },
        chmod: (path, mode) => fs.chmod(path, mode)
    }
};

export const CREDENTIALS_STORAGE_KEY = 'flare-sync-credentials';

const HOME_DIR = '/home';
const GIT_DIR = '/home/.git';
const MERGE_HEAD_PATH = '/home/.git/MERGE_HEAD';
const MERGE_MSG_PATH = '/home/.git/MERGE_MSG';
const BACKUP_ROOT = '/sys/backup';
const REMOTE_NAME = 'origin';
const REMOTE_URL = 'https://github.com/cmdr2/flare-home.git';
const EXPECTED_REPO = 'github.com/cmdr2/flare-home';
const BRANCH = 'main';
const SYNC_LOCK_KEY = 'flare-sync-lock';
const SYNC_LOCK_TTL_MS = 30000;
const GIT_SCRIPT_URL = '/libs/isomorphic-git/index.umd.min.js';
const GIT_HTTP_SCRIPT_URL = '/libs/isomorphic-git/http.js';

let git = globalThis.git || null;
let gitHttp = globalThis.GitHttp || null;
let gitLoadPromise = null;

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export async function readSavedCredentials() {
    let raw;
    try {
        raw = localStorage.getItem(CREDENTIALS_STORAGE_KEY);
    } catch {
        return null;
    }

    if (!raw) {
        return null;
    }

    try {
        return parseCredentials(raw);
    } catch {
        return null;
    }
}

export async function saveCredentials(credentials) {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, serializeCredentials(credentials));
}

export function parseCredentials(text) {
    return normalizeCredentials(JSON.parse(text));
}

export function serializeCredentials(credentials) {
    return JSON.stringify(normalizeCredentials(credentials));
}

export function hasValidCredentials(credentials) {
    return Boolean(credentials?.githubPat && credentials?.name && credentials?.email);
}

function normalizeCredentials(credentials = {}) {
    return {
        githubPat: String(credentials.githubPat || '').trim(),
        name: String(credentials.name || '').trim(),
        email: String(credentials.email || '').trim()
    };
}

// ---------------------------------------------------------------------------
// Public operations
// ---------------------------------------------------------------------------

export async function inspectSyncState(credentials, { requestId, onProgress } = {}) {
    try {
        await ensureGitLoaded();
        await ensureRepo(credentials, { requestId, onProgress });

        if (await isMergeInProgress()) {
            return await buildConflictStatus();
        }

        onProgress?.({ phase: 'fetch', message: 'Checking remote..', requestId });
        const remoteOid = await fetchRemote(credentials, { requestId, onProgress });
        const localOid = await resolveLocalHead();
        const dirtyFiles = await getDirtyFiles();
        const divergence = await describeDivergence(localOid, remoteOid);

        const localChanges = dirtyFiles.length > 0 ? dirtyFiles.length : divergence.localFiles;
        const remoteChanges = divergence.remoteFiles;
        const breakdown = { localChanges, remoteChanges, conflicts: 0 };
        const upToDate = dirtyFiles.length === 0 && Boolean(remoteOid) && localOid === remoteOid;

        return {
            status: upToDate ? 'up-to-date' : 'needs-sync',
            summary: upToDate
                ? 'Up to date.'
                : (!remoteOid
                    ? 'Remote repository is empty.'
                    : 'local=' + localChanges + ', remote=' + remoteChanges),
            breakdown
        };
    } catch (error) {
        throw normalizeSyncError(error);
    }
}

export async function performSync({ requestId, onProgress } = {}) {
    const releaseLock = acquireSyncLock();
    if (!releaseLock) {
        const error = new Error('Sync already running');
        error.code = 'busy';
        throw error;
    }

    try {
        await ensureGitLoaded();
        const credentials = await readSavedCredentials();
        if (!hasValidCredentials(credentials)) {
            const error = new Error('Missing credentials');
            error.code = 'setup-needed';
            throw error;
        }

        if (!navigator.onLine) {
            const error = new Error('Offline');
            error.code = 'offline';
            throw error;
        }

        onProgress?.({ phase: 'start', message: 'Syncing..', requestId });
        await ensureRepo(credentials, { requestId, onProgress });

        if (await isMergeInProgress()) {
            return await completeMerge(credentials, { requestId, onProgress });
        }

        onProgress?.({ phase: 'fetch', message: 'Fetching remote changes..', requestId });
        const remoteOid = await fetchRemote(credentials, { requestId, onProgress });
        let localOid = await resolveLocalHead();

        const dirtyFiles = await getDirtyFiles();
        if (dirtyFiles.length > 0) {
            onProgress?.({
                phase: 'commit',
                message: 'Committing ' + dirtyFiles.length + ' local change(s)..',
                requestId
            });
            await stageAllChanges();
            localOid = await commitAll(credentials, buildCommitMessage());
        }

        if (remoteOid && remoteOid !== localOid) {
            onProgress?.({ phase: 'merge', message: 'Merging remote changes..', requestId });
            const merged = await mergeRemote(credentials, remoteOid, localOid);
            if (merged.conflict) {
                await writeMergeMetadata(remoteOid);
                const message = 'Merge conflict in ' + merged.files.length + ' file(s). Resolve them and press Sync.';
                onProgress?.({ phase: 'conflict', message, requestId });
                return {
                    status: 'conflict',
                    files: merged.files,
                    summary: message
                };
            }
            localOid = merged.oid;
        }

        if (localOid !== remoteOid) {
            const pushed = await pushWithRetry(credentials, { requestId, onProgress });
            if (pushed.status === 'conflict') {
                return pushed;
            }
        }

        onProgress?.({ phase: 'done', message: 'Sync complete.', requestId });
        return { status: 'synced', summary: 'Sync complete.' };
    } catch (error) {
        throw normalizeSyncError(error);
    } finally {
        releaseLock();
    }
}

export async function abortSyncMerge() {
    const releaseLock = acquireSyncLock();
    if (!releaseLock) {
        const error = new Error('Sync already running');
        error.code = 'busy';
        throw error;
    }

    try {
        await ensureGitLoaded();
        if (!(await isMergeInProgress())) {
            return { status: 'noop' };
        }

        const localOid = await resolveLocalHead();
        const tracked = new Set(await git.listFiles({ fs: gitFs, dir: HOME_DIR, ref: localOid }));
        const matrix = await git.statusMatrix({ fs: gitFs, dir: HOME_DIR });
        const indexPaths = new Set((await getIndexEntries()).map((entry) => entry.path));
        const pathsToReset = new Set(indexPaths);

        // Files created by the merge in the worktree are untracked relative to
        // HEAD; delete them so the tree returns to the local commit state.
        for (const [filepath, headStatus] of matrix) {
            if (headStatus === 0) {
                pathsToReset.add(filepath);
                await removeWorktreeFile(filepath);
            }
        }

        for (const filepath of pathsToReset) {
            try {
                await git.resetIndex({ fs: gitFs, dir: HOME_DIR, filepath, ref: localOid });
            } catch (error) {
                console.warn('[sync] abort:reset-index-failed', { filepath, message: error?.message });
            }
            if (!tracked.has(filepath)) {
                await removeWorktreeFile(filepath);
            }
        }

        await git.checkout({ fs: gitFs, dir: HOME_DIR, ref: BRANCH, force: true });
        await removeMergeMetadata();
        return { status: 'aborted' };
    } catch (error) {
        throw normalizeSyncError(error);
    } finally {
        releaseLock();
    }
}

// ---------------------------------------------------------------------------
// Repository bootstrap
// ---------------------------------------------------------------------------

async function ensureRepo(credentials, { requestId, onProgress } = {}) {
    if (await isExpectedRepo()) {
        return;
    }

    const remoteHasMain = await remoteHasMainBranch(credentials);

    if (remoteHasMain) {
        // Clone into a staging directory first so a failed clone never leaves
        // /home emptied or partially modified.
        const stagingDir = '/sys/tmp/clone-' + timestampSlug();
        await fs.mkdir(stagingDir, { recursive: true });
        try {
            onProgress?.({ phase: 'clone', message: 'Cloning flare-home repository..', requestId });
            await git.clone({
                fs: gitFs,
                http: gitHttp,
                dir: stagingDir,
                url: REMOTE_URL,
                ref: BRANCH,
                singleBranch: true,
                noTags: true,
                onAuth: createGitAuth(credentials),
                onProgress: makeGitProgressHandler(onProgress, requestId)
            });
            await backupExistingHome();
            await fs.mkdir(HOME_DIR, { recursive: true });
            const entries = await fs.readdir(stagingDir);
            for (const name of entries) {
                await fs.rename(joinPath(stagingDir, name), joinPath(HOME_DIR, name));
            }
        } catch (error) {
            await removeTree(stagingDir);
            throw error;
        }
        await removeTree(stagingDir);
        await configureRepo();
        return;
    }

    // Remote is empty: initialize in place and keep existing local files.
    await removeTree(GIT_DIR);
    await fs.mkdir(HOME_DIR, { recursive: true });
    onProgress?.({ phase: 'init', message: 'Initializing flare-home repository..', requestId });
    await git.init({ fs: gitFs, dir: HOME_DIR, defaultBranch: BRANCH });
    await git.addRemote({ fs: gitFs, dir: HOME_DIR, remote: REMOTE_NAME, url: REMOTE_URL });
    await configureRepo();
    await stageAllChanges();
    await commitAll(credentials, 'Initial commit');
}

async function isExpectedRepo() {
    const stats = await statOrNull(GIT_DIR);
    if (!stats || !stats.isDirectory()) {
        return false;
    }

    try {
        const remotes = await git.listRemotes({ fs: gitFs, dir: HOME_DIR });
        if (!remotes.some((remote) => remote.remote === REMOTE_NAME && remote.url === REMOTE_URL)) {
            return false;
        }
        await git.resolveRef({ fs: gitFs, dir: HOME_DIR, ref: 'refs/heads/' + BRANCH });
        return true;
    } catch {
        return false;
    }
}

async function remoteHasMainBranch(credentials) {
    const refs = await git.listServerRefs({
        http: gitHttp,
        onAuth: createGitAuth(credentials),
        url: REMOTE_URL,
        prefix: 'refs/heads/',
        protocolVersion: 2
    });
    return Array.isArray(refs) && refs.some((ref) => ref.ref === 'refs/heads/' + BRANCH);
}

async function backupExistingHome() {
    const entries = await fs.readdir(HOME_DIR).catch(() => []);
    if (!entries || entries.length === 0) {
        return;
    }

    const backupDir = BACKUP_ROOT + '/home-' + timestampSlug();
    await fs.mkdir(backupDir, { recursive: true });
    for (const name of entries) {
        await fs.rename(joinPath(HOME_DIR, name), joinPath(backupDir, name));
    }
    console.warn('[sync] backed up existing /home to', backupDir);
}

async function configureRepo() {
    const config = [
        ['core.filemode', 'false'],
        ['branch.' + BRANCH + '.remote', REMOTE_NAME],
        ['branch.' + BRANCH + '.merge', 'refs/heads/' + BRANCH]
    ];
    for (const [path, value] of config) {
        await git.setConfig({ fs: gitFs, dir: HOME_DIR, path, value });
    }
}

// ---------------------------------------------------------------------------
// Git operations
// ---------------------------------------------------------------------------

async function fetchRemote(credentials, { requestId, onProgress } = {}) {
    const result = await git.fetch({
        fs: gitFs,
        http: gitHttp,
        dir: HOME_DIR,
        remote: REMOTE_NAME,
        url: REMOTE_URL,
        ref: BRANCH,
        singleBranch: true,
        tags: false,
        onAuth: createGitAuth(credentials),
        onProgress: makeGitProgressHandler(onProgress, requestId)
    });
    return result?.fetchHead || null;
}

async function resolveLocalHead() {
    return git.resolveRef({ fs: gitFs, dir: HOME_DIR, ref: 'refs/heads/' + BRANCH });
}

async function getDirtyFiles() {
    const matrix = await git.statusMatrix({ fs: gitFs, dir: HOME_DIR });
    const files = [];
    for (const [filepath, headStatus, workdirStatus] of matrix) {
        if (headStatus !== workdirStatus) {
            files.push(filepath);
        }
    }
    return files.sort();
}

async function stageAllChanges() {
    const unmerged = new Set(await listUnmergedPaths());
    const matrix = await git.statusMatrix({ fs: gitFs, dir: HOME_DIR });
    const headByPath = new Map();
    const paths = new Set(unmerged);

    for (const [filepath, headStatus, workdirStatus] of matrix) {
        headByPath.set(filepath, headStatus);
        if (headStatus !== workdirStatus) {
            paths.add(filepath);
        }
    }

    for (const filepath of [...paths].sort()) {
        const existsInWorktree = await pathExists(joinPath(HOME_DIR, filepath));
        if (existsInWorktree) {
            await git.add({ fs: gitFs, dir: HOME_DIR, filepath });
        } else if (unmerged.has(filepath) || headByPath.get(filepath) === 1) {
            try {
                await git.remove({ fs: gitFs, dir: HOME_DIR, filepath });
            } catch (error) {
                if (error?.code !== 'NotFoundError' && error?.code !== 'UnmergedPathsError') {
                    throw error;
                }
            }
        }
    }
}

async function commitAll(credentials, message) {
    const author = makeAuthor(credentials);
    return git.commit({
        fs: gitFs,
        dir: HOME_DIR,
        ref: 'refs/heads/' + BRANCH,
        message,
        author,
        committer: author
    });
}

async function mergeRemote(credentials, remoteOid, localOid) {
    const author = makeAuthor(credentials);
    const bases = await git.findMergeBase({
        fs: gitFs,
        dir: HOME_DIR,
        oids: [localOid, remoteOid]
    });
    const baseOid = bases?.[0] || null;

    try {
        const result = await git.merge({
            fs: gitFs,
            dir: HOME_DIR,
            ours: BRANCH,
            theirs: remoteOid,
            author,
            committer: author,
            message: 'Merge remote changes',
            fastForward: true,
            abortOnConflict: false
        });
        // git.merge only moves refs/index; check out the merged tree so
        // worktree files (including deletions) match the new commit.
        await git.checkout({ fs: gitFs, dir: HOME_DIR, ref: BRANCH, force: true });
        return { oid: result.oid };
    } catch (error) {
        if (error?.code !== 'MergeConflictError') {
            throw error;
        }

        const files = await listConflictFiles();
        if (baseOid) {
            await applyNonConflictDeletions(baseOid, localOid, remoteOid);
        }
        return { conflict: true, files };
    }
}

// isomorphic-git's conflicted merge writes merged/conflict content into the
// worktree but never deletes files removed by the remote side. Apply those
// non-conflicting deletions ourselves so the worktree matches a real git merge.
async function applyNonConflictDeletions(baseOid, localOid, remoteOid) {
    const deletions = [];

    await git.walk({
        fs: gitFs,
        dir: HOME_DIR,
        trees: [
            git.TREE({ ref: baseOid }),
            git.TREE({ ref: localOid }),
            git.TREE({ ref: remoteOid })
        ],
        map: async (filepath, [baseEntry, localEntry, remoteEntry]) => {
            if (filepath === '.') {
                return;
            }
            const base = await entrySignature(baseEntry);
            const local = await entrySignature(localEntry);
            const remote = await entrySignature(remoteEntry);
            if (base === 'tree' || local === 'tree' || remote === 'tree') {
                return;
            }
            if (base === null && local === null && remote === null) {
                return;
            }

            let result;
            if (local === remote) {
                result = local;
            } else if (local === base) {
                result = remote;
            } else if (remote === base) {
                result = local;
            } else {
                return; // conflict, leave the worktree file alone
            }

            if (result === null) {
                deletions.push(filepath);
            }
        }
    });

    for (const filepath of deletions) {
        await removeWorktreeFile(filepath);
    }
}

async function entrySignature(entry) {
    if (!entry) {
        return null;
    }
    const type = await entry.type();
    if (type === 'tree') {
        return 'tree';
    }
    return type + ':' + (await entry.oid());
}

async function pushWithRetry(credentials, { requestId, onProgress } = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            onProgress?.({ phase: 'push', message: 'Pushing changes..', requestId });
            await git.push({
                fs: gitFs,
                http: gitHttp,
                dir: HOME_DIR,
                remote: REMOTE_NAME,
                ref: BRANCH,
                onAuth: createGitAuth(credentials),
                onProgress: makeGitProgressHandler(onProgress, requestId)
            });
            return { status: 'synced' };
        } catch (error) {
            if (attempt === 0 && isPushRejection(error)) {
                onProgress?.({ phase: 'fetch', message: 'Remote moved, retrying merge..', requestId });
                const remoteOid = await fetchRemote(credentials, { requestId, onProgress });
                const localOid = await resolveLocalHead();
                if (remoteOid && remoteOid !== localOid) {
                    const merged = await mergeRemote(credentials, remoteOid, localOid);
                    if (merged.conflict) {
                        await writeMergeMetadata(remoteOid);
                        const message = 'Merge conflict in ' + merged.files.length + ' file(s). Resolve them and press Sync.';
                        onProgress?.({ phase: 'conflict', message, requestId });
                        return { status: 'conflict', files: merged.files, summary: message };
                    }
                }
                continue;
            }
            throw error;
        }
    }
    throw new Error('Failed to push changes');
}

function isPushRejection(error) {
    return error?.code === 'PushRejectedError'
        || error?.code === 'GitPushError'
        || /not-fast-forward|not a simple fast-forward|Push rejected/i.test(error?.message || '');
}

// ---------------------------------------------------------------------------
// Merge conflict lifecycle
// ---------------------------------------------------------------------------

async function completeMerge(credentials, { requestId, onProgress } = {}) {
    const conflictFiles = await listConflictFiles();
    const unresolved = await findUnresolvedConflicts(conflictFiles);

    if (unresolved.length > 0) {
        const message = 'Conflict markers remain in ' + unresolved.length + ' file(s): ' + unresolved.join(', ');
        onProgress?.({ phase: 'conflict', message, requestId });
        return {
            status: 'conflict',
            files: conflictFiles,
            unresolved,
            summary: message
        };
    }

    onProgress?.({ phase: 'merge', message: 'Completing merge..', requestId });
    const remoteOid = (await readText(MERGE_HEAD_PATH)).trim();
    const localOid = await resolveLocalHead();
    await stageAllChanges();

    const author = makeAuthor(credentials);
    await git.commit({
        fs: gitFs,
        dir: HOME_DIR,
        ref: 'refs/heads/' + BRANCH,
        message: 'Merge remote changes',
        author,
        committer: author,
        parent: [localOid, remoteOid]
    });

    await removeMergeMetadata();

    const pushed = await pushWithRetry(credentials, { requestId, onProgress });
    if (pushed.status === 'conflict') {
        return pushed;
    }

    onProgress?.({ phase: 'done', message: 'Sync complete.', requestId });
    return { status: 'synced', summary: 'Merge completed and pushed.' };
}

async function buildConflictStatus() {
    const files = await listConflictFiles();
    return {
        status: 'conflict',
        summary: files.length > 0
            ? 'Resolve merge conflicts in ' + files.length + ' file(s).'
            : 'Merge in progress.',
        breakdown: { localChanges: 0, remoteChanges: 0, conflicts: files.length },
        files
    };
}

async function isMergeInProgress() {
    return pathExists(MERGE_HEAD_PATH);
}

async function writeMergeMetadata(remoteOid) {
    await fs.writeFile(MERGE_HEAD_PATH, remoteOid + '\n');
    await fs.writeFile(MERGE_MSG_PATH, 'Merge remote changes\n');
}

async function removeMergeMetadata() {
    await removeFileIfExists(MERGE_HEAD_PATH);
    await removeFileIfExists(MERGE_MSG_PATH);
}

async function listConflictFiles() {
    return listUnmergedPaths();
}

async function listUnmergedPaths() {
    const entries = await getIndexEntries();
    return [...new Set(entries.filter((entry) => entry.stage !== 0).map((entry) => entry.path))].sort();
}

async function getIndexEntries() {
    let bytes;
    try {
        bytes = await readBytes('/home/.git/index');
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return [];
        }
        throw error;
    }
    return parseIndexEntries(bytes);
}

// Parse .git/index (v2/v3) to find unmerged (stage 1/2/3) paths. isomorphic-git
// does not expose index stages through its public API.
function parseIndexEntries(bytes) {
    if (!bytes || bytes.byteLength < 12) {
        return [];
    }
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic !== 'DIRC') {
        return [];
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint32(4);
    const count = view.getUint32(8);
    if (version !== 2 && version !== 3) {
        return [];
    }

    const decoder = new TextDecoder();
    const entries = [];
    let offset = 12;

    for (let i = 0; i < count && offset + 62 <= bytes.byteLength; i += 1) {
        const entryStart = offset;
        const flags = view.getUint16(offset + 60);
        const stage = (flags >> 12) & 0x3;
        let pathOffset = offset + 62;
        if (version >= 3 && (flags & 0x4000) !== 0) {
            pathOffset += 2;
        }

        const nameLength = flags & 0x0fff;
        let pathEnd;
        if (nameLength < 0x0fff) {
            pathEnd = pathOffset + nameLength;
        } else {
            pathEnd = pathOffset;
            while (pathEnd < bytes.byteLength && bytes[pathEnd] !== 0) {
                pathEnd += 1;
            }
        }
        if (pathEnd > bytes.byteLength) {
            break;
        }

        entries.push({
            path: decoder.decode(bytes.subarray(pathOffset, pathEnd)),
            stage
        });

        const entryLength = pathEnd - entryStart;
        const paddedLength = Math.ceil((entryLength + 1) / 8) * 8;
        offset = entryStart + paddedLength;
    }

    return entries;
}

async function findUnresolvedConflicts(files) {
    const unresolved = [];
    for (const filepath of files) {
        let text;
        try {
            text = await fs.readFile(joinPath(HOME_DIR, filepath), { encoding: 'utf8' });
        } catch {
            continue; // missing file means the resolution is a deletion
        }
        if (hasConflictMarkers(text)) {
            unresolved.push(filepath);
        }
    }
    return unresolved;
}

function hasConflictMarkers(text) {
    let hasStart = false;
    let hasEnd = false;
    for (const line of String(text).split(/\r?\n/)) {
        if (line.startsWith('<<<<<<< ')) {
            hasStart = true;
        } else if (line.startsWith('>>>>>>> ')) {
            hasEnd = true;
        }
        if (hasStart && hasEnd) {
            return true;
        }
    }
    return false;
}

// ---------------------------------------------------------------------------
// Divergence helpers (for status breakdown)
// ---------------------------------------------------------------------------

async function describeDivergence(localOid, remoteOid) {
    if (!localOid || !remoteOid || localOid === remoteOid) {
        return { localFiles: 0, remoteFiles: 0 };
    }

    const bases = await git.findMergeBase({
        fs: gitFs,
        dir: HOME_DIR,
        oids: [localOid, remoteOid]
    });
    const baseOid = bases?.[0] || null;

    if (baseOid === localOid) {
        return { localFiles: 0, remoteFiles: await countTreeDiff(localOid, remoteOid) };
    }
    if (baseOid === remoteOid) {
        return { localFiles: await countTreeDiff(remoteOid, localOid), remoteFiles: 0 };
    }
    return {
        localFiles: await countTreeDiff(baseOid, localOid),
        remoteFiles: await countTreeDiff(baseOid, remoteOid)
    };
}

async function countTreeDiff(fromOid, toOid) {
    if (!fromOid || fromOid === toOid) {
        return toOid ? countTreeFiles(toOid) : 0;
    }

    let count = 0;
    await git.walk({
        fs: gitFs,
        dir: HOME_DIR,
        trees: [git.TREE({ ref: fromOid }), git.TREE({ ref: toOid })],
        map: async (filepath, [fromEntry, toEntry]) => {
            if (filepath === '.') {
                return;
            }
            if (!fromEntry || !toEntry) {
                count += 1;
                return;
            }
            const fromType = await fromEntry.type();
            const toType = await toEntry.type();
            if (fromType !== toType) {
                count += 1;
                return;
            }
            if (fromType === 'tree') {
                return;
            }
            if ((await fromEntry.oid()) !== (await toEntry.oid())) {
                count += 1;
            }
        }
    });
    return count;
}

async function countTreeFiles(ref) {
    let count = 0;
    await git.walk({
        fs: gitFs,
        dir: HOME_DIR,
        trees: [git.TREE({ ref })],
        map: async (filepath, [entry]) => {
            if (filepath === '.' || !entry) {
                return;
            }
            if ((await entry.type()) !== 'tree') {
                count += 1;
            }
        }
    });
    return count;
}

// ---------------------------------------------------------------------------
// Git loading + auth + misc helpers
// ---------------------------------------------------------------------------

function ensureGitLoaded() {
    if (git && gitHttp) {
        return Promise.resolve();
    }
    if (!gitLoadPromise) {
        gitLoadPromise = loadScript(GIT_SCRIPT_URL)
            .then(() => loadScript(GIT_HTTP_SCRIPT_URL))
            .then(() => {
                git = globalThis.git;
                gitHttp = globalThis.GitHttp;
                if (!git || typeof git.clone !== 'function') {
                    throw new Error('isomorphic-git failed to load');
                }
                if (!gitHttp || typeof gitHttp.request !== 'function') {
                    throw new Error('Git HTTP client failed to load');
                }
            })
            .catch((error) => {
                gitLoadPromise = null;
                throw error;
            });
    }
    return gitLoadPromise;
}

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = false;
        script.addEventListener('load', () => resolve(), { once: true });
        script.addEventListener('error', () => reject(new Error('Failed to load ' + src)), { once: true });
        document.head.appendChild(script);
    });
}

function createGitAuth(credentials) {
    const pat = credentials?.githubPat || '';
    return async () => ({
        username: 'x-access-token',
        password: pat
    });
}

function makeAuthor(credentials) {
    const now = new Date();
    return {
        name: credentials.name,
        email: credentials.email,
        timestamp: now.getTime(),
        timezoneOffset: now.getTimezoneOffset()
    };
}

function buildCommitMessage() {
    return 'flare: sync ' + new Date().toISOString();
}

function makeGitProgressHandler(onProgress, requestId) {
    let lastKey = '';
    return (event) => {
        if (!onProgress || !event?.phase) {
            return;
        }
        const total = Number.isFinite(event.total) && event.total > 0 ? event.total : null;
        const pct = total ? Math.round((event.loaded / total) * 100) : null;
        const step = pct === null ? event.phase : Math.floor(pct / 10) * 10;
        const key = event.phase + ':' + step;
        if (key === lastKey) {
            return;
        }
        lastKey = key;
        onProgress({
            phase: 'progress',
            message: pct === null ? event.phase : event.phase + ' ' + pct + '%',
            requestId,
            completed: total ? event.loaded : undefined,
            total: total || undefined
        });
    };
}

function normalizeSyncError(error) {
    if (!error?.code) {
        if (error instanceof TypeError && /failed to fetch|network/i.test(error.message || '')) {
            const wrapped = new Error('Could not reach GitHub. Check your connection.');
            wrapped.code = 'network';
            wrapped.cause = error;
            return wrapped;
        }
        return error;
    }

    if (error.code === 'HttpError') {
        const status = error.data?.statusCode;
        let wrapped;
        if (status === 401 || status === 403) {
            wrapped = new Error('GitHub authentication failed. Check the personal access token in Sync settings.');
            wrapped.code = 'auth-failed';
        } else if (status === 404) {
            wrapped = new Error('GitHub repository ' + EXPECTED_REPO + ' was not found.');
            wrapped.code = 'repo-not-found';
        } else {
            wrapped = new Error('GitHub request failed (' + status + ' ' + (error.data?.statusMessage || '') + ').');
            wrapped.code = 'git-http';
        }
        wrapped.cause = error;
        return wrapped;
    }

    if (error.code === 'UnknownTransportError' || error.code === 'SmartHttpError' ||
        error.code === 'UrlParseError' || error.code === 'EmptyServerResponseError') {
        const wrapped = new Error('Could not reach GitHub. Check your connection.');
        wrapped.code = 'network';
        wrapped.cause = error;
        return wrapped;
    }

    return error;
}

function timestampSlug() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

async function readText(path) {
    return fs.readFile(path, { encoding: 'utf8' });
}

async function readBytes(path) {
    const value = await fs.readFile(path);
    return toUint8Array(value);
}

function toUint8Array(value) {
    if (value instanceof Uint8Array) {
        return value;
    }
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return new Uint8Array(value || []);
}

async function removeTree(path) {
    let stats;
    try {
        stats = await fs.stat(path);
    } catch {
        return;
    }
    if (!stats.isDirectory()) {
        await removeFileIfExists(path);
        return;
    }
    const entries = await fs.readdir(path).catch(() => []);
    for (const name of entries) {
        await removeTree(joinPath(path, name));
    }
    try {
        await fs.rmdir(path);
    } catch {
        // best effort
    }
}

async function statOrNull(path) {
    try {
        return await fs.stat(path);
    } catch {
        return null;
    }
}

async function pathExists(path) {
    return Boolean(await statOrNull(path));
}

async function removeFileIfExists(path) {
    try {
        await fs.unlink(path);
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            console.warn('[sync] unlink failed', { path, message: error?.message });
        }
    }
}

async function removeWorktreeFile(filepath) {
    const fullPath = joinPath(HOME_DIR, filepath);
    await removeFileIfExists(fullPath);
    await cleanupEmptyParents(parentDir(fullPath));
}

async function cleanupEmptyParents(dir) {
    let current = dir;
    while (current && current !== HOME_DIR && current !== '/') {
        try {
            const entries = await fs.readdir(current);
            if (entries.length > 0) {
                break;
            }
            await fs.rmdir(current);
        } catch {
            break;
        }
        current = parentDir(current);
    }
}

function joinPath(base, name) {
    return (base === '/' ? '' : base) + '/' + name;
}

function parentDir(path) {
    const parts = path.split('/');
    parts.pop();
    return parts.join('/') || '/';
}

function acquireSyncLock() {
    const now = Date.now();
    let current = null;
    try {
        current = localStorage.getItem(SYNC_LOCK_KEY);
    } catch {
        return () => {};
    }

    if (current) {
        const timestamp = Number(current);
        if (Number.isFinite(timestamp) && now - timestamp < SYNC_LOCK_TTL_MS) {
            return null;
        }
    }

    localStorage.setItem(SYNC_LOCK_KEY, String(now));
    return () => {
        try {
            if (localStorage.getItem(SYNC_LOCK_KEY) === String(now)) {
                localStorage.removeItem(SYNC_LOCK_KEY);
            }
        } catch {
            // ignore
        }
    };
}
