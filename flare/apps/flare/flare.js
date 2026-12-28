import { Buffer } from '/libs/buffer.mjs';
import { installFetchProxy } from '/libs/flare/fetch.js';
import { fs } from '/libs/flare/fs.js';
import {
  installShortcut,
  listApps,
  listShortcuts,
  uninstallShortcut
} from '/libs/flare/shortcuts.js';

if (!globalThis.Buffer) {
  globalThis.Buffer = Buffer;
}

installFetchProxy();

const git = globalThis.git;
const gitHttp = globalThis.GitHttp;
const appList = document.getElementById('app-list');
const statusBar = document.getElementById('status-bar');
const refreshButton = document.getElementById('refresh-button');
const updateButton = document.getElementById('update-apps-button');

const REPO_DIR = '/sys/flare';
const REPO_URL = 'https://github.com/cmdr2/flare.git';
const EXPECTED_REPO = 'github.com/cmdr2/flare';
const MAIN_BRANCH = 'main';
const GIT_COMMITTER = { name: 'Flare', email: 'flare@localhost' };

let apps = [];
let installed = new Set();
let pendingApps = new Set();
let loadToken = 0;
let updating = false;

function setStatus(message) {
  statusBar.textContent = message || '';
}

function describeError(error) {
  if (!error) {
    return 'Unknown error';
  }
  if (typeof error === 'string') {
    return error;
  }
  return error.message || error.code || String(error);
}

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

function normalizeRepoUrl(url) {
  let value = String(url || '').trim().toLowerCase();
  if (!value) {
    return '';
  }
  if (!value.includes('://')) {
    const scp = value.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
    if (scp) {
      value = scp[1] + '/' + scp[2];
    }
  } else {
    try {
      const parsed = new URL(value);
      value = parsed.hostname + parsed.pathname;
    } catch (_error) {
      return '';
    }
  }
  value = value.replace(/^[^@/]+@/, '');
  value = value.replace(/^([^/:]+):\d+\//, '$1/');
  value = value.replace(/\/+$/, '').replace(/\.git$/, '');
  return value;
}

function showGitProgress(event) {
  if (!event) {
    return;
  }
  const phase = event.phase || 'Updating';
  if (event.total) {
    const pct = Math.max(0, Math.min(100, Math.round((event.loaded / event.total) * 100)));
    setStatus(`${phase}: ${pct}%`);
  } else {
    setStatus(phase);
  }
}

function isNothingToStash(error) {
  const message = describeError(error);
  return /nothing to stash/i.test(message) || error?.code === 'NotFoundError';
}

async function removeTree(path) {
  let stats;
  try {
    stats = await fs.stat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (!stats.isDirectory()) {
    await fs.unlink(path);
    return;
  }
  const entries = await fs.readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const child = path.endsWith('/') ? path + entry.name : path + '/' + entry.name;
    if (entry.isDirectory()) {
      await removeTree(child);
    } else {
      await fs.unlink(child);
    }
  }
  await fs.rmdir(path);
}

async function isExpectedRepo() {
  try {
    const dirStats = await fs.stat(REPO_DIR);
    if (!dirStats.isDirectory()) {
      return false;
    }
    const gitStats = await fs.stat(REPO_DIR + '/.git');
    if (!gitStats.isDirectory()) {
      return false;
    }
    const remotes = await git.listRemotes({ fs: gitFs, dir: REPO_DIR });
    if (!Array.isArray(remotes) || !remotes.some(
      (remote) => normalizeRepoUrl(remote.url) === EXPECTED_REPO
    )) {
      return false;
    }
    await git.resolveRef({ fs: gitFs, dir: REPO_DIR, ref: 'HEAD' });
    return true;
  } catch (_error) {
    return false;
  }
}

async function cloneRepo() {
  await fs.mkdir('/sys', { recursive: true });
  await removeTree(REPO_DIR);
  await fs.mkdir(REPO_DIR, { recursive: true });
  setStatus('Cloning Flare apps repository...');
  await git.clone({
    fs: gitFs,
    http: gitHttp,
    dir: REPO_DIR,
    url: REPO_URL,
    ref: MAIN_BRANCH,
    singleBranch: true,
    noTags: true,
    onProgress: showGitProgress
  });
  const head = await git.resolveRef({ fs: gitFs, dir: REPO_DIR, ref: 'HEAD' });
  return { changed: true, before: null, after: head };
}

async function fetchMain() {
  return git.fetch({
    fs: gitFs,
    http: gitHttp,
    dir: REPO_DIR,
    remote: 'origin',
    url: REPO_URL,
    ref: MAIN_BRANCH,
    singleBranch: true,
    tags: false,
    onProgress: showGitProgress
  });
}

async function pullRebaseMain() {
  const fetchResult = await fetchMain();
  let remoteOid = fetchResult?.fetchHead || null;
  if (!remoteOid) {
    remoteOid = await git.resolveRef({
      fs: gitFs,
      dir: REPO_DIR,
      ref: `refs/remotes/origin/${MAIN_BRANCH}`
    });
  }

  let localOid = null;
  try {
    localOid = await git.resolveRef({
      fs: gitFs,
      dir: REPO_DIR,
      ref: `refs/heads/${MAIN_BRANCH}`
    });
  } catch (_error) {
    localOid = null;
  }

  if (!localOid) {
    await git.writeRef({
      fs: gitFs,
      dir: REPO_DIR,
      ref: `refs/heads/${MAIN_BRANCH}`,
      value: remoteOid,
      force: true
    });
    await git.checkout({ fs: gitFs, dir: REPO_DIR, ref: MAIN_BRANCH, force: true });
    return { before: null, after: remoteOid };
  }

  if (localOid === remoteOid) {
    return { before: localOid, after: localOid };
  }

  const localIsAncestor = await git.isDescendent({
    fs: gitFs,
    dir: REPO_DIR,
    oid: remoteOid,
    ancestor: localOid
  });
  if (localIsAncestor) {
    await git.writeRef({
      fs: gitFs,
      dir: REPO_DIR,
      ref: `refs/heads/${MAIN_BRANCH}`,
      value: remoteOid,
      force: true
    });
    await git.checkout({ fs: gitFs, dir: REPO_DIR, ref: MAIN_BRANCH, force: true });
    return { before: localOid, after: remoteOid };
  }

  const remoteIsAncestor = await git.isDescendent({
    fs: gitFs,
    dir: REPO_DIR,
    oid: localOid,
    ancestor: remoteOid
  });
  if (remoteIsAncestor) {
    return { before: localOid, after: localOid };
  }

  // Diverged branches: replay local commits on top of origin/main (pull --rebase).
  const mergeBases = await git.findMergeBase({
    fs: gitFs,
    dir: REPO_DIR,
    oids: [localOid, remoteOid]
  });
  const base = Array.isArray(mergeBases) && mergeBases.length > 0 ? mergeBases[0] : null;
  if (!base) {
    throw new Error('Could not find a common ancestor for main.');
  }

  const history = await git.log({ fs: gitFs, dir: REPO_DIR, ref: localOid });
  const replay = [];
  for (const entry of history) {
    if (entry.oid === base) {
      break;
    }
    replay.push(entry.oid);
  }
  replay.reverse();

  await git.writeRef({
    fs: gitFs,
    dir: REPO_DIR,
    ref: `refs/heads/${MAIN_BRANCH}`,
    value: remoteOid,
    force: true
  });
  await git.checkout({ fs: gitFs, dir: REPO_DIR, ref: MAIN_BRANCH, force: true });
  for (const oid of replay) {
    setStatus('Rebasing local commits...');
    await git.cherryPick({
      fs: gitFs,
      dir: REPO_DIR,
      oid,
      committer: GIT_COMMITTER
    });
  }

  const after = await git.resolveRef({
    fs: gitFs,
    dir: REPO_DIR,
    ref: `refs/heads/${MAIN_BRANCH}`
  });
  return { before: localOid, after };
}

async function updateExistingRepo() {
  await git.setConfig({
    fs: gitFs,
    dir: REPO_DIR,
    path: 'user.name',
    value: GIT_COMMITTER.name
  });
  await git.setConfig({
    fs: gitFs,
    dir: REPO_DIR,
    path: 'user.email',
    value: GIT_COMMITTER.email
  });

  setStatus('Saving local changes...');
  try {
    await git.stash({
      fs: gitFs,
      dir: REPO_DIR,
      op: 'push',
      message: 'Flare update'
    });
  } catch (error) {
    if (!isNothingToStash(error)) {
      throw error;
    }
  }

  setStatus('Resetting repository...');
  let currentBranch = null;
  try {
    currentBranch = await git.currentBranch({ fs: gitFs, dir: REPO_DIR, fullname: false });
  } catch (_error) {
    currentBranch = null;
  }
  if (currentBranch) {
    await git.checkout({ fs: gitFs, dir: REPO_DIR, ref: currentBranch, force: true });
  } else {
    await git.checkout({
      fs: gitFs,
      dir: REPO_DIR,
      ref: 'HEAD',
      force: true,
      noUpdateHead: true
    });
  }

  setStatus('Switching to main...');
  try {
    await git.checkout({
      fs: gitFs,
      dir: REPO_DIR,
      ref: MAIN_BRANCH,
      remote: 'origin',
      force: true
    });
  } catch (_error) {
    await fetchMain();
    await git.checkout({
      fs: gitFs,
      dir: REPO_DIR,
      ref: MAIN_BRANCH,
      remote: 'origin',
      force: true
    });
  }

  setStatus('Pulling latest changes...');
  const result = await pullRebaseMain();
  return {
    changed: result.before !== result.after,
    before: result.before,
    after: result.after
  };
}

async function updateRepo() {
  if (!git || typeof git.clone !== 'function') {
    throw new Error('isomorphic-git failed to load');
  }
  if (await isExpectedRepo()) {
    return updateExistingRepo();
  }
  return cloneRepo();
}

async function copyUpdatedApps() {
  const appsSource = REPO_DIR + '/flare/apps';
  const libsSource = REPO_DIR + '/flare/libs';
  const appsStats = await fs.stat(appsSource);
  const libsStats = await fs.stat(libsSource);
  if (!appsStats.isDirectory() || !libsStats.isDirectory()) {
    throw new Error('Repository does not contain flare/apps and flare/libs.');
  }
  let runtimeVersion = null;
  try {
    runtimeVersion = await fs.readFile('/libs/flare/.flare-version', { encoding: 'utf8' });
  } catch (_error) {
    runtimeVersion = null;
  }
  await removeTree('/apps');
  await removeTree('/libs');
  await fs.cp(appsSource, '/apps', { recursive: true, force: true });
  await fs.cp(libsSource, '/libs', { recursive: true, force: true });
  if (runtimeVersion !== null) {
    try {
      await fs.mkdir('/libs/flare', { recursive: true });
      await fs.writeFile('/libs/flare/.flare-version', runtimeVersion);
    } catch (_error) {
      // Best effort: the runtime will re-seed on next launch if the marker is missing.
    }
  }
}

async function updateApps() {
  if (updating) {
    return;
  }
  updating = true;
  updateButton.disabled = true;
  updateButton.textContent = 'Updating…';
  setStatus('Checking for updates...');
  try {
    const result = await updateRepo();
    if (!result.changed) {
      setStatus('Apps are already up to date.');
      return;
    }
    setStatus('Installing updated apps and libraries...');
    await copyUpdatedApps();
    await load();
    setStatus('Apps updated.');
  } catch (error) {
    setStatus('Update failed: ' + describeError(error));
  } finally {
    updating = false;
    updateButton.disabled = false;
    updateButton.textContent = 'Update Apps';
  }
}

function render() {
  appList.innerHTML = '';
  if (apps.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-state';
    li.textContent = 'No apps found under /apps.';
    appList.appendChild(li);
    return;
  }

  for (const app of apps) {
    const li = document.createElement('li');
    li.className = 'app-card';

    const icon = document.createElement('img');
    icon.className = 'app-icon';
    icon.alt = '';
    icon.src = app.icon;
    li.appendChild(icon);

    const info = document.createElement('div');
    info.className = 'app-info';
    const name = document.createElement('div');
    name.className = 'app-name';
    name.textContent = app.name;
    info.appendChild(name);
    const description = document.createElement('div');
    description.className = 'app-description';
    description.textContent = app.description || '/' + 'apps/' + app.id;
    info.appendChild(description);

    const actions = document.createElement('div');
    actions.className = 'app-actions';

    const isInstalled = installed.has(app.id) || pendingApps.has(app.id);
    const shortcutButton = document.createElement('button');
    shortcutButton.type = 'button';
    shortcutButton.className = 'app-button';
    shortcutButton.textContent = isInstalled ? 'Remove shortcut' : 'Install shortcut';
    shortcutButton.disabled = pendingApps.has(app.id);
    shortcutButton.addEventListener('click', () => {
      void toggleShortcut(app, isInstalled);
    });
    actions.appendChild(shortcutButton);
    info.appendChild(actions);

    li.appendChild(info);
    appList.appendChild(li);
  }
}

async function toggleShortcut(app, isInstalled) {
  pendingApps.add(app.id);
  render();
  setStatus('');
  try {
    if (isInstalled) {
      await uninstallShortcut(app.id);
      installed.delete(app.id);
      setStatus('Removed shortcut for ' + app.name + '.');
    } else {
      await installShortcut(app.id);
      installed.add(app.id);
      setStatus('Shortcut installed for ' + app.name + '.');
    }
  } catch (error) {
    setStatus(describeError(error));
  } finally {
    pendingApps.delete(app.id);
    render();
    void refreshInstalled();
  }
}

async function refreshInstalled() {
  try {
    const result = await listShortcuts();
    installed = new Set(Array.isArray(result) ? result : []);
  } catch (_error) {
    installed = new Set();
  }
  render();
}

async function load() {
  const token = ++loadToken;
  setStatus('');
  try {
    const result = await listApps();
    if (token !== loadToken) {
      return;
    }
    apps = (Array.isArray(result) ? result : []).filter((app) => app.id !== 'flare');
  } catch (error) {
    if (token !== loadToken) {
      return;
    }
    apps = [];
    setStatus('Could not load apps: ' + describeError(error));
  }
  await refreshInstalled();
}

refreshButton.addEventListener('click', () => {
  void load();
});
updateButton.addEventListener('click', () => {
  void updateApps();
});
window.addEventListener('focus', () => {
  void refreshInstalled();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void refreshInstalled();
  }
});

void load();
