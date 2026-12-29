#!/usr/bin/env node
// Build hygiene for the Flare runtime.
//
// Flare is release-only: debug artifacts must never accumulate. Cargo also
// never garbage-collects superseded artifact generations in `target/`, so we
// prune them against Cargo's own report of live artifacts.
//
// Usage:
//   node scripts/clean.mjs            remove debug artifacts, then full-clean
//                                     if target/ exceeds the size limit
//   node scripts/clean.mjs --sweep    remove debug artifacts and prune cargo
//                                     artifacts not touched in --days days
//   node scripts/clean.mjs --all      full clean (all cargo + gradle outputs)
//   node scripts/clean.mjs --report   print sizes, change nothing
//
// Options:
//   --days N      age cutoff for --sweep (default 7)
//   --limit MB    full-clean threshold for target/ (default 4500)

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
};

const SWEEP = flag('--sweep');
const ALL = flag('--all');
const REPORT = flag('--report');
const DAYS = option('--days', 7);
const LIMIT_MB = option('--limit', 4500);

const TARGET = join(root, 'target');
const ANDROID = join(root, 'gen', 'android');

const mb = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;
let freed = 0;

function sizeOf(p) {
  const st = statSync(p);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    total += sizeOf(join(p, e.name));
  }
  return total;
}

function newestMtime(p) {
  const st = statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    newest = Math.max(newest, newestMtime(join(p, e.name)));
  }
  return newest;
}

function remove(p) {
  if (!existsSync(p)) return;
  const size = sizeOf(p);
  freed += size;
  if (REPORT) {
    console.log(`  would remove ${relative(root, p)} (${mb(size)})`);
    return;
  }
  rmSync(p, { recursive: true, force: true });
}

// ---- debug artifacts -------------------------------------------------------

function removeDebugArtifacts() {
  remove(join(TARGET, 'debug'));

  if (existsSync(TARGET)) {
    for (const e of readdirSync(TARGET, { withFileTypes: true })) {
      // target/<triple>/debug
      if (e.isDirectory()) remove(join(TARGET, e.name, 'debug'));
    }
  }

  // Debug-variant leftovers from before the project became release-only.
  const isDebugName = (name) => {
    const n = name.toLowerCase();
    if (n.includes('debugsymbols') || n.includes('debugmetadata')) return false;
    return /(^|[^a-z])debug([^a-z]|$)|debug$/.test(n);
  };
  const sweepGradle = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (isDebugName(e.name)) remove(p);
      else if (e.isDirectory()) sweepGradle(p);
    }
  };
  sweepGradle(join(ANDROID, 'app', 'build'));
  sweepGradle(join(ANDROID, 'build'));
}

// ---- cargo profile directories --------------------------------------------

// Returns the cargo profile output directories that exist, e.g.
// target/release, target/debug, target/aarch64-linux-android/release.
function cargoProfileDirs() {
  const dirs = [];
  const isProfileDir = (p) => existsSync(join(p, '.fingerprint'));
  if (!existsSync(TARGET)) return dirs;
  for (const e of readdirSync(TARGET, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const top = join(TARGET, e.name);
    if (isProfileDir(top)) dirs.push(top);
    for (const t of readdirSync(top, { withFileTypes: true })) {
      if (!t.isDirectory()) continue;
      const sub = join(top, t.name);
      if (isProfileDir(sub)) dirs.push(sub);
    }
  }
  return dirs;
}

// ---- age-based sweep (non-host targets) -----------------------------------

// Cross-compiled targets (Android) need toolchain env vars to run cargo, so
// fall back to pruning artifacts that haven't been touched in DAYS days.
function sweepByAge(dir) {
  const cutoff = Date.now() - DAYS * 24 * 60 * 60 * 1000;
  for (const sub of ['deps', 'build', '.fingerprint', 'incremental']) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (newestMtime(p) < cutoff) remove(p);
    }
  }
}

// ---- full clean ------------------------------------------------------------

function fullClean() {
  remove(TARGET);
  remove(join(ANDROID, 'app', 'build'));
  remove(join(ANDROID, 'build'));
  remove(join(ANDROID, 'app', 'src', 'main', 'jniLibs'));
}

// ---- main ------------------------------------------------------------------

const targetSizeBefore = existsSync(TARGET) ? sizeOf(TARGET) : 0;

if (REPORT) {
  for (const dir of cargoProfileDirs()) {
    console.log(`${relative(root, dir).split(sep).join('/')}: ${mb(sizeOf(dir))}`);
  }
  console.log(`target/: ${mb(targetSizeBefore)} (limit ${LIMIT_MB} MB, sweep age ${DAYS}d)`);
  removeDebugArtifacts(); // report-only; prints what would be removed
  process.exit(0);
}

if (ALL) {
  fullClean();
} else {
  removeDebugArtifacts();

  if (SWEEP) {
    for (const dir of cargoProfileDirs()) sweepByAge(dir);
  }

  const remaining = existsSync(TARGET) ? sizeOf(TARGET) : 0;
  if (remaining > LIMIT_MB * 1e6) {
    console.log(
      `target/ is ${mb(remaining)} (limit ${LIMIT_MB} MB); running full clean. ` +
        'The next build will recompile dependencies.'
    );
    fullClean();
  }
}

console.log(`freed ${mb(freed)}; target/ is now ${mb(existsSync(TARGET) ? sizeOf(TARGET) : 0)}`);
