import { fs as sharedFs, FlareFS } from '/libs/flare/fs.js';
import { invoke } from '/libs/flare/native.js';
import {
    hasValidCredentials,
    inspectSyncState,
    performSync,
    readSavedCredentials
} from './sync.js';

const SYNC_APP_URL = 'flare:///apps/sync/';
const FONT_AWESOME_STYLES = [
    '/libs/fontawesome/css/fontawesome.min.css',
    '/libs/fontawesome/css/solid.min.css'
];
const GIT_DIR_PREFIX = '/home/.git';

const STATUS_META = {
    checking: { label: 'Checking..', icon: 'fa-arrows-rotate', tone: 'pending', spin: true },
    syncing: { label: 'Syncing..', icon: 'fa-arrows-rotate', tone: 'pending', spin: true },
    'needs-sync': { label: 'Needs sync', icon: 'fa-rotate', tone: 'warning' },
    conflict: { label: 'Conflicts', icon: 'fa-code-merge', tone: 'warning' },
    'up-to-date': { label: 'Up-to-date', icon: 'fa-circle-check', tone: 'success' },
    offline: { label: 'Offline', icon: 'fa-cloud-slash', tone: 'muted' },
    error: { label: 'Error', icon: 'fa-circle-exclamation', tone: 'danger' },
    failed: { label: 'Failed to sync', icon: 'fa-triangle-exclamation', tone: 'danger' },
    'setup-needed': { label: 'Setup needed', icon: 'fa-screwdriver-wrench', tone: 'warning' }
};

const STATUS_BREAKDOWN_META = {
    localChanges: { label: 'Local changes', icon: 'fa-pen-to-square' },
    remoteChanges: { label: 'Remote changes', icon: 'fa-cloud-arrow-down' }
};

let syncButton = null;
let statusNode = null;
let statusIconNode = null;
let statusTextNode = null;
let statusInfoButton = null;
let statusPopoverNode = null;
let statusPopoverListNode = null;
let progressNode = null;
let progressCountNode = null;
let actionLink = null;
let isSyncing = false;
let reloadAfterCheck = false;
let localDirty = false;
let dirtyEpoch = 0;
let checkDirtyEpoch = 0;
let lastRecheckEpoch = -1;
let currentStatusKey = 'checking';
let syncStatusBreakdown = null;
let currentConflictFiles = [];
let statusSeq = 0;
let actionSeq = 0;

ensureFontAwesomeStyles();
mountSyncBar();
patchLightningFs();
document.addEventListener('click', handleDocumentClick);
document.addEventListener('keydown', handleDocumentKeydown);
void refreshStatus();

function ensureFontAwesomeStyles() {
    for (const href of FONT_AWESOME_STYLES) {
        if (document.querySelector('link[href="' + href + '"]')) {
            continue;
        }

        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        document.head.appendChild(link);
    }
}

function mountSyncBar() {
    const style = document.createElement('style');
    style.textContent = `
    .flare-sync-bar {
        position: fixed;
        inset: 0 0 auto 0;
        z-index: 1000;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 14px;
        background: rgba(18, 24, 32, 0.9);
        color: #eef5ff;
        font: 13px/1.2 'Segoe UI', system-ui, sans-serif;
        box-shadow: 0 12px 24px rgba(0, 0, 0, 0.18);
        backdrop-filter: blur(12px);
    }

    .flare-sync-button {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 999px;
        padding: 7px 12px;
        background: linear-gradient(180deg, #f5cd83 0%, #e0a84b 100%);
        color: #24180c;
        font: inherit;
        cursor: pointer;
    }

    .flare-sync-button:disabled {
        opacity: 0.45;
        cursor: default;
    }

    .flare-sync-status {
        position: relative;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        padding: 6px 10px;
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.08);
        color: #eef5ff;
    }

    .flare-sync-status[data-tone="success"] {
        color: #c4f0d4;
    }

    .flare-sync-status[data-tone="warning"] {
        color: #ffe2a9;
    }

    .flare-sync-status[data-tone="danger"] {
        color: #ffb7ae;
    }

    .flare-sync-status[data-tone="muted"] {
        color: #c8d3de;
    }

    .flare-sync-status-icon {
        width: 16px;
        display: inline-grid;
        place-items: center;
        flex: none;
    }

    .flare-sync-status-text {
        white-space: nowrap;
    }

    .flare-sync-status-info {
        display: inline-grid;
        place-items: center;
        width: 16px;
        height: 16px;
        padding: 0;
        border: 1px solid currentColor;
        border-radius: 999px;
        background: transparent;
        color: inherit;
        font: 600 10px/1 'Segoe UI', system-ui, sans-serif;
        cursor: pointer;
        opacity: 0.92;
    }

    .flare-sync-status-info[hidden] {
        display: none;
    }

    .flare-sync-status-popover {
        position: absolute;
        top: calc(100% + 6px);
        left: 22px;
        min-width: 164px;
        max-width: min(260px, calc(100vw - 24px));
        max-height: 60vh;
        overflow-y: auto;
        padding: 7px 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 10px;
        background: rgba(15, 20, 27, 0.97);
        color: #eef5ff;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.26);
        backdrop-filter: blur(12px);
    }

    .flare-sync-status-popover[hidden] {
        display: none;
    }

    .flare-sync-status-list {
        display: grid;
        gap: 4px;
    }

    .flare-sync-status-row {
        display: grid;
        grid-template-columns: 14px minmax(0, 1fr) auto;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        line-height: 1.15;
    }

    .flare-sync-status-row i {
        width: 14px;
        text-align: center;
        color: #f3c992;
    }

    .flare-sync-status-row-count {
        font-variant-numeric: tabular-nums;
        color: #fff4dc;
    }

    .flare-sync-status-row-file {
        grid-template-columns: 14px minmax(0, 1fr);
    }

    .flare-sync-status-row-file-label {
        overflow-wrap: anywhere;
    }

    .flare-sync-progress {
        --progress-ratio: 0;
        position: relative;
        display: inline-grid;
        place-items: center;
        width: 34px;
        height: 34px;
        border-radius: 50%;
        background: conic-gradient(#f2c16e calc(var(--progress-ratio) * 1turn), rgba(255, 255, 255, 0.18) 0);
        flex: none;
    }

    .flare-sync-progress[hidden] {
        display: none;
    }

    .flare-sync-progress::before {
        content: '';
        position: absolute;
        inset: 4px;
        border-radius: 50%;
        background: rgba(18, 24, 32, 0.96);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06);
    }

    .flare-sync-progress-count {
        position: relative;
        z-index: 1;
        font: 10px/1.05 'Segoe UI', system-ui, sans-serif;
        color: #f5efe6;
        text-align: center;
        white-space: pre;
    }

    .flare-sync-link {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 0;
        border: 0;
        background: transparent;
        color: #f3c992;
        font: inherit;
        cursor: pointer;
    }

    .flare-sync-link[hidden] {
        display: none;
    }

    .flare-sync-link:hover {
        color: #ffe0a8;
    }

    @media (max-width: 640px) {
        .flare-sync-bar {
            gap: 8px;
            padding: 7px 10px;
        }

        .flare-sync-status {
            padding-inline: 8px;
        }

        .flare-sync-status-popover {
            left: auto;
            right: 0;
            min-width: 154px;
        }

        .flare-sync-button-text,
        .flare-sync-link-text {
            display: none;
        }
    }
  `;
    document.head.appendChild(style);

    const bar = document.createElement('div');
    bar.className = 'flare-sync-bar';

    syncButton = document.createElement('button');
    syncButton.className = 'flare-sync-button';
    syncButton.type = 'button';
    syncButton.append(createSyncIcon('fa-arrows-rotate'), createSyncLabel('Sync', 'flare-sync-button-text'));
    syncButton.disabled = true;
    syncButton.addEventListener('click', handleSyncClick);

    statusNode = document.createElement('span');
    statusNode.className = 'flare-sync-status';
    statusIconNode = document.createElement('span');
    statusIconNode.className = 'flare-sync-status-icon';
    statusTextNode = document.createElement('span');
    statusTextNode.className = 'flare-sync-status-text';
    statusInfoButton = document.createElement('button');
    statusInfoButton.className = 'flare-sync-status-info';
    statusInfoButton.type = 'button';
    statusInfoButton.hidden = true;
    statusInfoButton.textContent = '?';
    statusInfoButton.setAttribute('aria-label', 'Show sync details');
    statusInfoButton.setAttribute('aria-expanded', 'false');
    statusInfoButton.addEventListener('click', handleStatusInfoToggle);

    statusPopoverNode = document.createElement('span');
    statusPopoverNode.className = 'flare-sync-status-popover';
    statusPopoverNode.hidden = true;
    statusPopoverNode.setAttribute('role', 'dialog');
    statusPopoverNode.setAttribute('aria-label', 'Sync details');

    statusPopoverListNode = document.createElement('span');
    statusPopoverListNode.className = 'flare-sync-status-list';
    statusPopoverNode.append(statusPopoverListNode);

    statusNode.append(statusIconNode, statusTextNode, statusInfoButton, statusPopoverNode);
    setStatus('checking');

    progressNode = document.createElement('span');
    progressNode.className = 'flare-sync-progress';
    progressNode.hidden = true;

    progressCountNode = document.createElement('span');
    progressCountNode.className = 'flare-sync-progress-count';
    progressNode.append(progressCountNode);

    actionLink = document.createElement('button');
    actionLink.className = 'flare-sync-link';
    actionLink.type = 'button';
    actionLink.hidden = true;
    actionLink.addEventListener('click', openSyncApp);

    bar.append(syncButton, statusNode, progressNode, actionLink);
    document.body.prepend(bar);
}

async function refreshStatus() {
    const seq = ++statusSeq;
    try {
        const credentials = await readSavedCredentials();
        if (seq !== statusSeq) {
            return;
        }
        if (!hasValidCredentials(credentials)) {
            handleSyncStatus({ status: 'setup-needed' });
            return;
        }
        if (!navigator.onLine) {
            handleSyncStatus({ status: 'offline' });
            return;
        }

        checkDirtyEpoch = dirtyEpoch;

        if (!isSyncing) {
            setStatus('checking');
        }
        const inspection = await inspectSyncState(credentials, {
            requestId: String(++actionSeq),
            onProgress: handleCheckProgress
        });
        if (seq !== statusSeq) {
            return;
        }
        handleSyncStatus(inspection);
    } catch (error) {
        if (seq !== statusSeq) {
            return;
        }
        console.error('[syncbar]', 'check failed', error);
        reloadAfterCheck = false;
        clearProgress();
        setStatus('error');
        setSyncEnabled(false);
        showActionLink(error?.code === 'setup-needed' || error?.code === 'auth-failed' ||
            error?.code === 'repo-not-found' ? 'setup' : null);
    }
}

function handleCheckProgress(payload) {
    if (Number.isFinite(payload?.total) && payload.total > 0) {
        setProgress(payload.completed ?? 0, payload.total);
    } else {
        clearProgress();
    }
    setStatus('checking', payload?.message || STATUS_META.checking.label);
}

async function handleSyncClick() {
    if (isSyncing) {
        return;
    }

    isSyncing = true;
    localDirty = false;
    reloadAfterCheck = false;
    clearProgress();
    setStatus('syncing');
    setSyncEnabled(false);
    showActionLink(null);

    try {
        const result = await performSync({
            requestId: String(++actionSeq),
            onProgress: handleSyncProgress
        });
        isSyncing = false;
        clearProgress();
        reloadAfterCheck = result?.status !== 'conflict';
        setStatus('checking');
        await refreshStatus();
    } catch (error) {
        isSyncing = false;
        reloadAfterCheck = false;
        clearProgress();
        console.error('[syncbar]', 'sync failed', error);
        setStatus('failed');
        showActionLink(error?.code === 'setup-needed' || error?.code === 'auth-failed' ||
            error?.code === 'repo-not-found' ? 'setup' : null);
        setSyncEnabled(true);
    }
}

function handleSyncProgress(payload) {
    if (payload?.phase === 'conflict') {
        clearProgress();
        setStatus('conflict');
        return;
    }

    if (Number.isFinite(payload?.total) && payload.total > 0) {
        setProgress(payload.completed ?? 0, payload.total);
    } else {
        clearProgress();
    }
    setStatus('syncing', payload?.message || STATUS_META.syncing.label);
}

function handleSyncStatus(payload) {
    const status = payload?.status || 'offline';

    isSyncing = false;
    clearProgress();
    syncStatusBreakdown = payload?.breakdown || null;
    currentConflictFiles = Array.isArray(payload?.files) ? payload.files : [];

    if (reloadAfterCheck) {
        reloadAfterCheck = false;
        if (status === 'up-to-date') {
            window.location.reload();
            return;
        }
    }

    if (status === 'conflict') {
        setStatus('conflict');
        setSyncEnabled(true);
        showActionLink('resolve');
        return;
    }

    // `localDirty` is only an optimistic hint set by fs mutations while a
    // check is running. Once a check has completed, trust git unless a
    // mutation landed while the check itself was in flight.
    const dirtyDuringCheck = localDirty && dirtyEpoch !== checkDirtyEpoch;
    if (localDirty && !dirtyDuringCheck) {
        localDirty = false;
    }

    if (status === 'up-to-date' && dirtyDuringCheck && lastRecheckEpoch !== dirtyEpoch) {
        lastRecheckEpoch = dirtyEpoch;
        void refreshStatus();
        return;
    }

    if (localDirty) {
        setStatus('needs-sync');
        setSyncEnabled(true);
        showActionLink(null);
        return;
    }

    if (status === 'needs-sync') {
        setStatus('needs-sync');
        setSyncEnabled(true);
        showActionLink(null);
        return;
    }

    if (status === 'up-to-date') {
        setStatus('up-to-date');
        setSyncEnabled(false);
        showActionLink(null);
        return;
    }

    if (status === 'setup-needed') {
        setStatus('setup-needed');
        setSyncEnabled(false);
        showActionLink('setup');
        return;
    }

    if (status === 'error') {
        setStatus('error');
        setSyncEnabled(false);
        showActionLink(payload?.code === 'auth-failed' || payload?.code === 'repo-not-found' ? 'setup' : null);
        return;
    }

    setStatus('offline');
    setSyncEnabled(false);
    showActionLink(null);
}

function markDirty() {
    localDirty = true;
    dirtyEpoch += 1;
    reloadAfterCheck = false;
    if (currentStatusKey === 'conflict') {
        setSyncEnabled(!isSyncing);
        return;
    }
    syncStatusBreakdown = null;
    clearProgress();
    setStatus('needs-sync');
    setSyncEnabled(!isSyncing);
    showActionLink(null);
}

function patchLightningFs() {
    patchFsInstance(sharedFs);
    wrapMutation(FlareFS.prototype, 'writeFile');
    wrapMutation(FlareFS.prototype, 'unlink');
    wrapMutation(FlareFS.prototype, 'mkdir');
    wrapMutation(FlareFS.prototype, 'rmdir');
    wrapMutation(FlareFS.prototype, 'rename');
}

function patchFsInstance(fs) {
    wrapMutation(fs, 'writeFile');
    wrapMutation(fs, 'unlink');
    wrapMutation(fs, 'mkdir');
    wrapMutation(fs, 'rmdir');
    wrapMutation(fs, 'rename');
    wrapMutation(fs?.promises, 'writeFile');
    wrapMutation(fs?.promises, 'unlink');
    wrapMutation(fs?.promises, 'mkdir');
    wrapMutation(fs?.promises, 'rmdir');
    wrapMutation(fs?.promises, 'rename');
}

function wrapMutation(target, methodName) {
    const original = target?.[methodName];
    if (typeof original !== 'function' || original.__flareSyncWrapped) {
        return;
    }

    const wrapped = function (...args) {
        const lastArg = args[args.length - 1];
        const trackedPaths = getMutationPaths(methodName, args);

        if (typeof lastArg === 'function') {
            args[args.length - 1] = function (error, ...callbackArgs) {
                if (!error && trackedPaths.some(shouldTrackDirtyPath)) {
                    markDirty();
                }
                return lastArg.call(this, error, ...callbackArgs);
            };
            return original.apply(this, args);
        }

        const result = original.apply(this, args);
        if (result && typeof result.then === 'function') {
            return result.then((value) => {
                if (trackedPaths.some(shouldTrackDirtyPath)) {
                    markDirty();
                }
                return value;
            });
        }

        if (trackedPaths.some(shouldTrackDirtyPath)) {
            markDirty();
        }

        return result;
    };

    wrapped.__flareSyncWrapped = true;
    target[methodName] = wrapped;
}

function shouldTrackDirtyPath(path) {
    if (isSyncing || typeof path !== 'string') {
        return false;
    }
    return path !== GIT_DIR_PREFIX && !path.startsWith(GIT_DIR_PREFIX + '/');
}

function getMutationPaths(methodName, args) {
    if (methodName === 'rename') {
        return [args[0], args[1]];
    }
    return [args[0]];
}

function setStatus(statusKey, labelOverride) {
    if (!statusNode || !statusIconNode || !statusTextNode) {
        return;
    }

    const meta = STATUS_META[statusKey] || { label: labelOverride || statusKey, icon: 'fa-circle-info', tone: 'muted' };
    const label = labelOverride || meta.label;
    currentStatusKey = statusKey;
    statusNode.dataset.tone = meta.tone;
    statusNode.title = label;
    statusIconNode.replaceChildren(createSyncIcon(meta.icon, meta.spin));
    statusTextNode.textContent = label;
    updateStatusInfoButton();
    renderStatusBreakdown();
}

function setProgress(completed, total) {
    if (!progressNode || !progressCountNode || !total) {
        clearProgress();
        return;
    }

    const safeCompleted = Math.min(Math.max(completed, 0), total);
    progressNode.hidden = false;
    progressNode.style.setProperty('--progress-ratio', String(safeCompleted / total));
    progressCountNode.textContent = safeCompleted + '/' + total;
}

function clearProgress() {
    if (!progressNode || !progressCountNode) {
        return;
    }

    progressNode.hidden = true;
    progressNode.style.setProperty('--progress-ratio', '0');
    progressCountNode.textContent = '';
}

function setSyncEnabled(enabled) {
    if (syncButton) {
        syncButton.disabled = !enabled;
    }
}

function showActionLink(mode) {
    if (!actionLink) {
        return;
    }

    if (!mode) {
        actionLink.hidden = true;
        return;
    }

    const meta = mode === 'resolve'
        ? { label: 'Resolve', icon: 'fa-code-merge' }
        : { label: 'Open setup', icon: 'fa-screwdriver-wrench' };
    actionLink.hidden = false;
    actionLink.replaceChildren(createSyncIcon(meta.icon), createSyncLabel(meta.label, 'flare-sync-link-text'));
}

async function openSyncApp() {
    try {
        await invoke('flare_open_window', { url: SYNC_APP_URL });
    } catch (error) {
        console.warn('[syncbar]', 'could not open sync app', error);
    }
}

function updateStatusInfoButton() {
    if (!statusInfoButton) {
        return;
    }

    const visible = currentStatusKey === 'needs-sync' || currentStatusKey === 'conflict';
    statusInfoButton.hidden = !visible;
    if (!visible) {
        closeStatusPopover();
    }
}

function handleStatusInfoToggle(event) {
    event.stopPropagation();

    if (statusPopoverNode?.hidden) {
        openStatusPopover();
        return;
    }

    closeStatusPopover();
}

function openStatusPopover() {
    if (!statusPopoverNode || (currentStatusKey !== 'needs-sync' && currentStatusKey !== 'conflict')) {
        return;
    }

    statusPopoverNode.hidden = false;
    statusInfoButton?.setAttribute('aria-expanded', 'true');
}

function closeStatusPopover() {
    if (!statusPopoverNode || !statusInfoButton) {
        return;
    }

    statusPopoverNode.hidden = true;
    statusInfoButton.setAttribute('aria-expanded', 'false');
}

function handleDocumentClick(event) {
    if (!statusNode?.contains(event.target)) {
        closeStatusPopover();
    }
}

function handleDocumentKeydown(event) {
    if (event.key === 'Escape') {
        closeStatusPopover();
    }
}

function renderStatusBreakdown() {
    if (!statusPopoverListNode) {
        return;
    }

    const rows = [];

    if (currentStatusKey === 'conflict') {
        for (const filepath of currentConflictFiles) {
            const row = document.createElement('span');
            row.className = 'flare-sync-status-row flare-sync-status-row-file';

            const label = document.createElement('span');
            label.className = 'flare-sync-status-row-file-label';
            label.textContent = filepath;

            row.append(createSyncIcon('fa-file'), label);
            rows.push(row);
        }

        if (rows.length === 0) {
            const row = document.createElement('span');
            row.className = 'flare-sync-status-row flare-sync-status-row-file';
            const label = document.createElement('span');
            label.textContent = 'Merge in progress';
            row.append(createSyncIcon('fa-code-merge'), label);
            rows.push(row);
        }
    } else {
        for (const [key, meta] of Object.entries(STATUS_BREAKDOWN_META)) {
            const row = document.createElement('span');
            row.className = 'flare-sync-status-row';

            const label = document.createElement('span');
            label.textContent = meta.label;

            const count = document.createElement('span');
            count.className = 'flare-sync-status-row-count';
            count.textContent = String(syncStatusBreakdown?.[key] ?? 0);

            row.append(createSyncIcon(meta.icon), label, count);
            rows.push(row);
        }
    }

    statusPopoverListNode.replaceChildren(...rows);
}

function createSyncIcon(iconName, spin = false) {
    const icon = document.createElement('i');
    icon.className = 'fa-solid ' + iconName + (spin ? ' fa-spin' : '');
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

function createSyncLabel(text, className) {
    const label = document.createElement('span');
    label.className = className;
    label.textContent = text;
    return label;
}
