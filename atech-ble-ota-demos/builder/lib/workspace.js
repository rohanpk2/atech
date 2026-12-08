'use strict';

// Isolated PlatformIO workspace per demo. The checked-in demo project is the source of truth for the
// protected core; the workspace receives a fresh copy of it plus the generated app for every job,
// and is never uploaded over USB.
//
// One compile directory per demo, deliberately: PlatformIO/SCons key their build signatures on the
// project path, so a directory per job starts every build cold (measured 24.5 s per job against
// 4.2 s incremental on a laptop, and much worse on the 2 GB Droplet). Builds of the same demo never
// interleave because a job holds the per-demo lock (workspaces/demo<d>.lock, slot = job id) from
// prepareWorkspace() to releaseWorkspace(); a second job, even from another backend process, is
// refused rather than allowed to overwrite user_app.cpp or firmware.bin. The per-job artifacts live
// with the job (jobs/<id>/attempt-N/user_app.cpp, jobs/<id>/firmware.bin), not in the workspace.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {loadConfig} = require('./config');
const {runPio, parseDiagnostics} = require('./pio');

const AI_ENV_BLOCK = '\n; AI firmware builder target (added by the backend).\n[env:ai]\n' +
                     'build_flags = ${env.build_flags} -DDEMO_VERSION=3 -DATECH_AI_BUILD=1\n';
const GENERATED_FILES = new Set(['user_app.cpp', 'app_build.h']);
// A holder refreshes its lock's mtime every LOCK_HEARTBEAT_MS while it compiles; a lock whose process is
// gone, or whose heartbeat stopped LOCK_STALE_MS ago (a crash mid-compile), is taken over. Age alone
// never reclaims a live, heartbeating build.
const LOCK_HEARTBEAT_MS = 30 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_SETTLE_MS = 2000;   // how long a contender waits to read a lock another process is still creating
const LOCK_TAKEOVER_GUARD_MS = 10000;   // a takeover guard older than this belongs to a taker that died

// The build flag that tells the firmware's cloud agent where to report; quoted for PlatformIO's
// shell-style build_flags parsing.
function cloudUrlFlag(cloudUrl) {
  return `'-DATECH_CLOUD_URL="${String(cloudUrl).replace(/["'\\\s]/g, '')}"'`;
}

// The build flag that gives the firmware's signature verifier the backend's public key (130 hex).
function signingKeyFlag(signingKey) {
  return `'-DATECH_FW_PUBKEY="${String(signingKey).replace(/[^0-9a-fA-F]/g, '').toLowerCase()}"'`;
}

// cloudUrl and signingKey: the backend's public origin and signing public key, baked into the
// [env:ai] build only; the stock environments keep their defaults so the USB baseline is unaffected
// by a workspace rewrite.
function rewritePlatformioIni(ini, {sharedDir, cacheDir, cloudUrl = null, signingKey = null}) {
  let out = String(ini);
  if (/^lib_extra_dirs\s*=/m.test(out)) {
    out = out.replace(/^lib_extra_dirs\s*=.*$/m, `lib_extra_dirs = ${sharedDir}`);
  } else {
    out = out.replace(/^\[env\]\s*$/m, `[env]\nlib_extra_dirs = ${sharedDir}`);
  }
  if (/^build_cache_dir\s*=/m.test(out)) {
    out = out.replace(/^build_cache_dir\s*=.*$/m, `build_cache_dir = ${cacheDir}`);
  } else {
    out = out.replace(/^\[env\]\s*$/m, `[env]\nbuild_cache_dir = ${cacheDir}`);
  }
  // The post-build OTA size check lives in the shared directory; the workspace is elsewhere.
  out = out.replace(/^extra_scripts\s*=\s*post:\.\.\/shared\/(.*)$/m, (_, rest) => `extra_scripts = post:${sharedDir}/${rest}`);
  if (!/^\[env:ai\]/m.test(out)) out = out.trimEnd() + '\n' + AI_ENV_BLOCK;
  const extra = [cloudUrl ? cloudUrlFlag(cloudUrl) : null, signingKey ? signingKeyFlag(signingKey) : null].filter(Boolean);
  if (extra.length) {
    const start = out.indexOf('[env:ai]');
    const next = out.indexOf('\n[', start + 1);
    const section = next < 0 ? out.slice(start) : out.slice(start, next);
    const patched = section.replace(/^(build_flags\s*=.*)$/m, (line) => `${line} ${extra.join(' ')}`);
    out = out.slice(0, start) + patched + (next < 0 ? '' : out.slice(next));
  }
  return out;
}

function cEscape(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n')
    .replace(/[^\x20-\x7e]/g, '');
}

// The link a role image uses between boards, by the project's transport id (builder/lib/transports.js
// must agree): ESP-NOW unless the project says Wi-Fi LAN. Anything else is ESP-NOW, never a guess.
const FIRMWARE_TRANSPORTS = Object.freeze({'esp-now': 'espnow', 'wifi-lan': 'wifi', ble: 'ble'});

// project: {id, rev, role, members, contractHash, groupKey, transport} for one role of a multi-board project; the
// firmware reads these as its ProjectMembership. A malformed field is written empty rather than as
// garbage the board would then fail to parse. The group key appears here and nowhere else.
function renderAppBuildHeader({buildId, appName, appVersion, targetDeviceId, project = null}) {
  const version = Number.isInteger(Number(appVersion)) && Number(appVersion) > 0 ? Number(appVersion) : 3;
  const p = project && typeof project === 'object' ? project : {};
  const hex = (value, length) => (new RegExp(`^[0-9a-fA-F]{${length}}$`).test(String(value ?? '').trim()) ? String(value).trim() : '');
  const whole = value => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0);
  const role = /^[a-z][a-z0-9-]{0,23}$/.test(String(p.role ?? '')) ? String(p.role) : '';
  // The roster: the boards assigned when the revision was created, roles with a board only.
  const roster = p.roster && typeof p.roster === 'object'
    ? Object.entries(p.roster)
        .filter(([r, id]) => /^[a-z][a-z0-9-]{0,23}$/.test(String(r)) && /^ATECH-[0-9A-F]{12}$/i.test(String(id || '')))
        .map(([r, id]) => `${r}=${String(id).slice(6).toUpperCase()}`).join(';')
    : '';
  return [
    `// Generated by the Atech AI firmware builder for build ${cEscape(buildId)}. Do not edit.`,
    '#pragma once',
    `#define ATECH_BUILD_ID "${cEscape(buildId)}"`,
    `#define ATECH_APP_NAME "${cEscape(appName)}"`,
    `#define ATECH_APP_VERSION ${version}`,
    `#define ATECH_TARGET_DEVICE_ID "${cEscape(targetDeviceId)}"`,
    `#define ATECH_PROJECT_ID "${hex(p.id, 12).toUpperCase()}"`,
    `#define ATECH_PROJECT_REV ${whole(p.rev)}`,
    `#define ATECH_PROJECT_ROLE "${role}"`,
    `#define ATECH_PROJECT_MEMBERS ${whole(p.members)}`,
    `#define ATECH_CONTRACT_HASH "${hex(p.contractHash, 8).toUpperCase()}"`,
    `#define ATECH_PROJECT_KEY "${hex(p.groupKey, 32).toLowerCase()}"`,
    `#define ATECH_PROJECT_ROSTER "${roster}"`,
    `#define ATECH_PROJECT_TRANSPORT "${FIRMWARE_TRANSPORTS[p.transport] || 'espnow'}"`,
    '',
  ].join('\n');
}

function workspaceDir(config, demo) {
  return path.join(config.buildsDir, 'workspaces', `demo${demo}`);
}

function lockPath(config, demo) {
  return path.join(config.buildsDir, 'workspaces', `demo${demo}.lock`);
}

// {slot, pid, at} of the job holding the demo's workspace, or null.
function readWorkspaceLock(config, demo) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath(config, demo), 'utf8'));
    return lock && typeof lock === 'object' ? lock : null;
  } catch {
    return null;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

// A lock is live while the backend that took it heartbeats, and while the compiler it started is still
// running: a backend that died mid-compile leaves a pio process that owns the directory until it exits.
// The lock's record and the inode of the file it was read from, or null when absent or not yet written.
function readLockWithIno(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const ino = fs.fstatSync(fd).ino;
    const lock = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return lock && typeof lock === 'object' ? {lock, ino} : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

function lockIsStale(file, lock) {
  if (processAlive(lock.compilerPid)) return false;
  if (!processAlive(lock.pid)) return true;
  try { return Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS; }
  catch { return true; }
}

// Takes the demo's workspace for `slot`: the lock file is created atomically (O_EXCL), so two processes
// racing for it see exactly one winner; the loser is refused while the holder is alive and heartbeating,
// and takes over a stale lock. A caller that already holds the lock refreshes it.
function acquireWorkspaceLock(config, demo, slot) {
  if (slot == null || String(slot).trim() === '') throw new Error('prepareWorkspace needs a slot (the job id, "warm-cache", ...): every workspace writer takes the lock');
  const file = lockPath(config, demo);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const record = JSON.stringify({slot: String(slot), pid: process.pid, at: new Date().toISOString()});
  // A contender may see the file missing (released, or moved aside by a takeover) or still empty (another
  // process between its create and its write): both mean "look again in a moment", not "give up". On a
  // loaded machine the writer can be preempted for a while, so the patience is a deadline, not a count.
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let deadline = Date.now() + LOCK_SETTLE_MS;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, record); } finally { fs.closeSync(fd); }
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    // A takeover guard younger than LOCK_TAKEOVER_GUARD_MS belongs to a taker that may have crashed: the
    // guard expires on its own, so the patience stretches to that moment instead of failing the job now.
    const guardAge = takeoverGuardAgeMs(file);
    if (guardAge !== null && guardAge < LOCK_TAKEOVER_GUARD_MS) deadline = Math.max(deadline, Date.now() + (LOCK_TAKEOVER_GUARD_MS - guardAge) + 500);
    if (Date.now() > deadline) break;
    // Content and inode come from the same open file: what is judged stale is exactly what may be removed.
    const seen = readLockWithIno(file);
    if (!seen) { Atomics.wait(pause, 0, 0, 5); continue; }
    const {lock: current, ino} = seen;
    if (current.slot === String(slot)) { fs.writeFileSync(file, record); return file; }
    if (!lockIsStale(file, current)) {
      throw new Error(`Workspace demo${demo} is held by job ${current.slot} (pid ${current.pid} since ${current.at}); ` +
                      'one build of a demo at a time');
    }
    if (!takeOverStaleLock(file, ino)) Atomics.wait(pause, 0, 0, 5);   // stale: one taker removes that very file, then the loop retries the atomic create
  }
  throw new Error(`Workspace demo${demo} lock could not be acquired`);
}

// Age in ms of the takeover guard beside a lock file, or null when there is none.
function takeoverGuardAgeMs(file) {
  try { return Date.now() - fs.statSync(`${file}.takeover`).mtimeMs; }
  catch { return null; }
}

// Removes a stale lock so the caller can create its own. Two guards make this safe against a second
// contender that judged the same lock stale: a takeover guard file created atomically (one taker at a
// time; a guard older than LOCK_TAKEOVER_GUARD_MS is a crashed taker's and is cleared), and the inode
// of the file that was judged stale (a lock another process created since is never removed: a path
// rename or unlink without that check moved the winner's fresh lock). True when this caller removed it.
function takeOverStaleLock(file, staleIno = null) {
  const guard = `${file}.takeover`;
  let fd = null;
  try { fd = fs.openSync(guard, 'wx'); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try { if (Date.now() - fs.statSync(guard).mtimeMs > LOCK_TAKEOVER_GUARD_MS) fs.unlinkSync(guard); } catch { /* gone already */ }
    return false;
  }
  try {
    fs.closeSync(fd);
    let current;
    try { current = fs.statSync(file); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (staleIno != null && current.ino !== staleIno) return false;   // replaced since it was judged stale
    try { fs.unlinkSync(file); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    return true;
  } finally {
    try { fs.unlinkSync(guard); } catch { /* best effort */ }
  }
}

// Keeps a held lock fresh while a long compile runs; stop() ends the heartbeat. setCompilerPid(pid)
// records the running compiler in the lock (null clears it) so the lock outlives a dying backend.
function holdWorkspaceLock(file, {intervalMs = LOCK_HEARTBEAT_MS} = {}) {
  const touch = () => {
    const now = new Date();
    try { fs.utimesSync(file, now, now); } catch { /* released or taken over */ }
  };
  const timer = setInterval(touch, intervalMs);
  if (timer.unref) timer.unref();
  return {
    stop() { clearInterval(timer); },
    setCompilerPid(pid) {
      try {
        const current = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (pid) current.compilerPid = pid; else delete current.compilerPid;
        fs.writeFileSync(file, JSON.stringify(current));
      } catch { /* released or taken over */ }
    },
  };
}

// Releases the demo's workspace when `slot` holds it; a release by anyone else is a no-op.
async function releaseWorkspace(demo, {config = loadConfig(), slot} = {}) {
  const current = readWorkspaceLock(config, demo);
  if (current && current.slot === String(slot)) await fsp.rm(lockPath(config, demo), {force: true});
}

// slot: who holds the workspace until releaseWorkspace(): the job id, or a name such as "warm-cache".
// Required: every writer locks.
async function prepareWorkspace(demo, {code, meta}, {config = loadConfig(), slot = null} = {}) {
  const entry = config.demos[demo];
  if (!entry) throw new Error(`Unknown demo ${demo}`);
  const lock = acquireWorkspaceLock(config, demo, slot);
  const dir = workspaceDir(config, demo);
  const srcDir = path.join(dir, 'src');
  await fsp.mkdir(path.join(srcDir, 'app'), {recursive: true});

  const ini = await fsp.readFile(path.join(entry.dir, 'platformio.ini'), 'utf8');
  await fsp.writeFile(path.join(dir, 'platformio.ini'),
                      rewritePlatformioIni(ini, {sharedDir: config.sharedDir,
                                                 cacheDir: path.join(config.buildsDir, 'cache'),
                                                 cloudUrl: config.publicUrl || null, signingKey: config.signingPublicKey || null}));
  await fsp.copyFile(path.join(entry.dir, 'partitions.csv'), path.join(dir, 'partitions.csv'));
  await fsp.cp(path.join(entry.dir, 'src'), srcDir, {
    recursive: true, force: true,
    filter: source => !GENERATED_FILES.has(path.basename(source)),
  });
  await fsp.writeFile(path.join(srcDir, 'app', 'user_app.cpp'), code);
  await fsp.writeFile(path.join(srcDir, 'app', 'app_build.h'), renderAppBuildHeader(meta));
  return {dir, lock};
}

// onStart(pid) reports the compiler process; run replaces runPio in tests.
async function compileWorkspace(demo, dir, {config = loadConfig(), onLine, onStart, timeoutMs = 900000, run = runPio} = {}) {
  const firmwarePath = path.join(dir, '.pio', 'build', 'ai', 'firmware.bin');
  // Never let a previous job's artifact survive a failed link.
  await fsp.rm(firmwarePath, {force: true});
  const result = await run(['run', '-e', 'ai'], {cwd: dir, onLine, onStart, timeoutMs, pioBin: config.pio, jobs: config.pioJobs ?? null});
  const diagnostics = parseDiagnostics(result.log);
  const ok = result.code === 0 && fs.existsSync(firmwarePath);
  return {ok, code: result.code, timedOut: result.timedOut, log: result.log, diagnostics,
          firmwarePath: ok ? firmwarePath : null};
}

module.exports = {rewritePlatformioIni, renderAppBuildHeader, prepareWorkspace, compileWorkspace, releaseWorkspace, readWorkspaceLock, acquireWorkspaceLock, LOCK_TAKEOVER_GUARD_MS,
                  holdWorkspaceLock, takeOverStaleLock, workspaceDir, FIRMWARE_TRANSPORTS, LOCK_STALE_MS, LOCK_HEARTBEAT_MS, cloudUrlFlag, signingKeyFlag};
