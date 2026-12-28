import {
  installShortcut,
  listApps,
  listShortcuts,
  uninstallShortcut
} from '/libs/flare/shortcuts.js';

const appList = document.getElementById('app-list');
const statusBar = document.getElementById('status-bar');
const refreshButton = document.getElementById('refresh-button');

let apps = [];
let installed = new Set();
let pendingApps = new Set();
let loadToken = 0;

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
window.addEventListener('focus', () => {
  void refreshInstalled();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void refreshInstalled();
  }
});

void load();
