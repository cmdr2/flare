# Agent rules

## Deploying: web assets vs. runtime changes

Flare apps (`flare/apps/**`) and libs (`flare/libs/**`) are plain files served
straight from the Flare root at runtime — they are **not** compiled into the
runtime binary. Changing them never requires a cargo build or an app install.

Deploy web-asset changes by copying the changed files into the Flare root:

| Target  | Flare root                     | How to deploy                                  |
| ------- | ------------------------------ | ---------------------------------------------- |
| Windows | `~/flare`                      | `cp` the changed file(s)                       |
| Android | `/sdcard/Documents/flare`      | `adb push <file> /sdcard/Documents/flare/...`  |

Only rebuild + reinstall (`npm run build` / `npm run android:build`) when the
**runtime** changed: `src/**`, `src/window_helper.js`, `src/permission_page.html`,
`Cargo.toml`, `tauri.conf.json`, `capabilities/**`, `icons/**`, or native
Android code under `gen/android/**` (manifest, Kotlin/Java, gradle files).

Notes:

- Copy the changed files only; no need to mirror the whole `flare/` tree.
- On Git Bash (Windows), prefix `adb` with `MSYS_NO_PATHCONV=1` so device paths
  like `/sdcard/...` are not rewritten to Windows paths.
- The runtime seeds starter `apps/` and `libs/` into the Flare root on startup and
  refreshes them when the runtime version changes, so a later runtime upgrade
  picks up the same content anyway — the direct copy just avoids waiting for it.

## Release-only builds (no debug builds, ever)

Flare produces **release builds only**. Debug/dev builds are not supported and
must never be created: they silently add gigabytes to `target/` that Cargo
never garbage-collects.

Use only these commands:

| Task                     | Command                                    |
| ------------------------ | ------------------------------------------ |
| Windows build            | `npm run build`                            |
| Android build            | `npm run android:build`                    |
| Compile check (Rust)     | `npm run check` (own `target/check` dir)   |
| Prune stale artifacts    | `npm run sweep`                            |
| Full clean               | `npm run clean`                            |
| Report target/ size      | `node scripts/clean.mjs --report`          |

Never run:

- `tauri dev`, `tauri android dev`, `tauri build --debug`, `tauri android build --debug`
- `cargo build`, `cargo check`, `cargo test`, `cargo run` **without `--release`**
- bare `cargo build --release` / `cargo check --release`: they use a different
  feature/env graph than the Tauri CLI and invalidate each other's caches,
  leaving a full parallel copy of the dependency tree behind. Always use
  `npm run build`, `npm run android:build`, `npm run check`.

`npm run build` and `npm run android:build` run `scripts/clean.mjs` first, which
removes any debug artifacts and full-cleans `target/` when it exceeds 4500 MB
(so growth is bounded automatically).

## Target directory hygiene

Cargo never garbage-collects superseded artifact generations, so `target/`
grows whenever the build graph changes. Baseline with warm caches is ~3.2 GB
(Windows release ~2.1 GB, `target/check` ~1.1 GB, Android release ~1 GB).

- After a work session run `npm run sweep` (prunes artifacts untouched for 7
  days; `--days N` to tune). It only touches the filesystem, never the cache.
- If `node scripts/clean.mjs --report` shows `target/` above the limit, run
  `npm run clean` (full clean; next build recompiles dependencies, ~5 min).
- Do not "fix" an oversized `target/` by just deleting `target/debug` — the
  stale release generations are the bigger part.
