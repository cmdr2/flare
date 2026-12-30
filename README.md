# Flare Local Web Runtime

Tauri v2 runtime that serves the Flare folder (`~/flare` on Windows, `Documents/flare` on Android) to native WebView windows via the `flare://` URL scheme and the internal `flare` protocol (`http://flare.localhost/...`).

## Layout

- `Cargo.toml`, `build.rs`, `tauri.conf.json`, `capabilities/`, `icons/`, `src/` — the Tauri runtime project at the repo root
  - `src/fs.rs` — path sandbox (`FlareRoot::resolve`) and `flare_fs_*` commands
  - `src/platform.rs` — starter seeding + Android storage permission helpers
  - `src/window_helper.js` — injects `flare://` link interception into every window
  - `src/permission_page.html` — built-in Android storage permission prompt
  - `gen/android/` — generated Android project (`FlareWebActivity`, manifest permissions)
- `flare/` — the **starter folder**: `apps/` and `libs/`. Missing starter files are copied into the Flare root on startup; the runtime-owned `libs/flare/fs.js` is refreshed by runtime version. User files are never deleted.

In the Flare root (and in URLs):

- `/apps/<app>/` — web apps (e.g. `/apps/carbon/`, `/apps/explorer/`)
- `/libs/...` — shared libraries (e.g. `/libs/flare/fs.js`, `/libs/codemirror.js`)
- `/home/...` — user data

## Builds

Release builds only (no `dev` scripts). Every build script first runs
`scripts/clean.mjs`, which removes debug artifacts and full-cleans `target/`
when it grows past 4.5 GB. `npm run check` builds into its own `target/check`
directory so compile checks never invalidate the release build cache (Cargo
does not garbage-collect superseded artifact generations).

```bash
npm run build          # Windows release
npm run android:build  # Android release
npm run check          # cargo check --release (target/check dir)
npm run sweep          # prune cargo artifacts older than 7 days
npm run clean          # full clean (target/ + Android build outputs)
node scripts/clean.mjs --report   # show target/ sizes
```

See `AGENTS.md` for the release-only build rules.

## Windows

```bash
npm install
npm run build
```

- Deep links: `flare://apps/carbon/` (or shorthand `flare://carbon/`).
- Every `flare://` launch, in-app `flare://` link, or `window.open` opens a **new independent window**; launching an app multiple times creates multiple windows.
- A single running process handles all windows; subsequent launches are forwarded by `tauri-plugin-single-instance`.
- Launching with no URL opens the **Flare** app (`/apps/flare/`), which lists apps and manages shortcuts.

## Android

The Android project lives in `gen/android` with:

- `MANAGE_EXTERNAL_STORAGE` permission in `AndroidManifest.xml`
- `flare://` intent filter on `MainActivity`, which handles the launcher icon and deep links
- Native intent handling: `MainActivity` forwards the launch URL to Rust through `FlareBridge` (no deep-link plugin on Android), so launches never race the webview/plugin startup
- The first Flare window is hosted by `MainActivity` itself (no empty trampoline task); additional windows use `FlareWebActivity` (`launchMode="standard"`, `documentLaunchMode="always"`), one task per window
- Opening an app that already has a window brings its task to the front instead of creating a duplicate; closing a window finishes its activity so no blank task is left in recents
- Launcher taps (`MainActivity` re-launch) open/focus the Flare app window

```bash
npm run android:build
```

On first launch without All Files Access, a built-in permission page opens `Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION`; pending deep links (or Explorer if none) open once access is granted.

## App shortcuts

The Flare app (`/apps/flare/`) installs apps as launchers:

- **Windows:** creates `.lnk` shortcuts on the Desktop and in the Start Menu pointing at `flare.exe` with argument `flare://apps/<app>/`, using an `.ico` generated from the app's icon. An index of installed shortcuts lives in `/home/.flare/shortcuts.json`.
- **Android:** publishes a `ShortcutManager` dynamic shortcut and requests a home screen pin (API 26+); installed state is read back from dynamic + pinned shortcuts.
- Optional app metadata comes from `/apps/<app>/app.json` (`name`, `description`, `icon`); otherwise the folder name and `icon.svg`/`icon.png` are used.
- Commands: `flare_apps_list`, `flare_shortcuts_list`, `flare_shortcuts_install`, `flare_shortcuts_uninstall`, with helpers in `/libs/flare/shortcuts.js`.

## File System API

Apps import the module from the Flare folder:

```js
import { fs, FlareFS } from '/libs/flare/fs.js';

const text = await fs.promises.readFile('/home/notes.txt', { encoding: 'utf8' });
await fs.promises.writeFile('/home/notes.txt', 'hello');
const entries = await fs.promises.readdir('/libs', { withFileTypes: true });
```

- Promise-based API: `readFile`, `writeFile`, `appendFile`, `unlink`, `rename`, `cp`, `copyFile`, `mkdir`, `rmdir`, `rm`, `readdir`, `stat`, `access`, `chmod`; `fs.promises === fs`.
- Backed by real files under the Flare root through Tauri commands; no IndexedDB and no browser fallback.
- Virtual `/` is the Flare folder, so `/apps`, `/libs` and `/home` are all accessible through the API and over HTTP.
- Paths containing `..`, drive/UNC prefixes, or symlink components are rejected (`EACCES` / `EPERM`). Root deletion/mutation is blocked with `EACCES`.
- Errors are `Error` objects with Node-compatible `.code` and optional `.path`.

## Native feature APIs

Native features are exposed to apps as ES modules under `/libs/flare/`. All of
them build on `/libs/flare/native.js`, which owns the shared contract:

- `invoke(command, args, options)` — calls a runtime command and normalizes
  failures into a `FlareError` carrying a string `.code` (`ENOSYS` when running
  outside the runtime, `EPERM`, `EUNAVAILABLE`, `EINVAL`, `EIO`, …).
- Permissions use the Web Permissions vocabulary: `granted`, `prompt`, or
  `unavailable`. Permissions are process-wide: every app gets whatever the
  runtime has been granted.
- The feature template: an exported object with `status()` →
  `{ available, permission, … }` and `requestPermission()` → resolves to the
  resulting permission state. Verbs throw coded errors on failure (never bare
  `false`/`void`). Streaming features expose `subscribe(listener)` → unsubscribe.

Feature modules:

- `steps.js` — device step sensor. `status()`, `requestPermission()`, `start()`,
  `stop()`, and `subscribe(({ steps, timestamp }) => …)` where `steps` counts
  steps in the current sensor session and `timestamp` is wall-clock ms since the
  Unix epoch. The runtime keeps the sensor sampling window to itself; apps just
  receive step events. `observe(fn)` is a diagnostic hook that receives raw
  `flare_steps_read` poll results (timing metadata, raw samples, errors).
- `probe.js` — temporary instrumentation bridge: `start()`, `stop()`, `read()`,
  `subscribe(fn)`. Streams accelerometer / rotation-vector / step-detector
  samples plus screen on/off, user-present, activity resume/pause and power
  state, each tagged with sensor and callback timestamps.
- `shortcuts.js` — app listing and launcher shortcuts: `apps()`, `list()`,
  `install(app)`, `uninstall(app)`.
- `fetch.js` — Web Fetch compatible cross-origin proxy; apps opt in with
  `installFetchProxy()`.
- `fs.js` — Node `fs/promises` compatible file system API (see above).
