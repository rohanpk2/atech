'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {loadConfig} = require('../lib/config');
const {rewritePlatformioIni, renderAppBuildHeader, prepareWorkspace, compileWorkspace, workspaceDir, releaseWorkspace, readWorkspaceLock,
       holdWorkspaceLock, takeOverStaleLock, FIRMWARE_TRANSPORTS, LOCK_STALE_MS, acquireWorkspaceLock, LOCK_TAKEOVER_GUARD_MS} = require('../lib/workspace');
const {execFile, spawn} = require('node:child_process');
const {buildFlagsEnv} = require('../lib/installer');

const baseConfig = loadConfig({});
const demo1Ini = fs.readFileSync(path.join(baseConfig.demos[1].dir, 'platformio.ini'), 'utf8');

function tempConfig() {
  const buildsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atech-builds-'));
  return {...baseConfig, buildsDir};
}

test('rewritePlatformioIni points lib_extra_dirs at the absolute shared dir and adds a build cache', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/abs/shared', cacheDir: '/abs/cache'});
  assert.match(out, /^lib_extra_dirs = \/abs\/shared$/m);
  assert.match(out, /^build_cache_dir = \/abs\/cache$/m);
  assert.match(out, /\[env:base\]/);
  assert.match(out, /\[env:ai\]/);
  assert.doesNotMatch(out, /lib_extra_dirs = \.\.\/shared/);
});

test('rewritePlatformioIni adds [env:ai] when the project lacks one', () => {
  const stripped = demo1Ini.replace(/\n;[^\n]*\n;[^\n]*\n\[env:ai\][^\n]*\n[^\n]*\n?/, '\n');
  assert.doesNotMatch(stripped, /\[env:ai\]/);
  const out = rewritePlatformioIni(stripped, {sharedDir: '/s', cacheDir: '/c'});
  assert.match(out, /\[env:ai\]\nbuild_flags = \$\{env\.build_flags\} -DDEMO_VERSION=3 -DATECH_AI_BUILD=1/);
});

test('renderAppBuildHeader escapes strings and keeps the version numeric', () => {
  const header = renderAppBuildHeader({buildId: 'ab12cd34', appName: 'Say "hi"', appVersion: 7,
                                       targetDeviceId: 'ATECH-AABBCCDDEEFF'});
  assert.match(header, /#define ATECH_BUILD_ID "ab12cd34"/);
  assert.match(header, /#define ATECH_APP_NAME "Say \\"hi\\""/);
  assert.match(header, /#define ATECH_APP_VERSION 7$/m);
  assert.match(header, /#define ATECH_TARGET_DEVICE_ID "ATECH-AABBCCDDEEFF"/);
});

test('prepareWorkspace copies the core sources and writes the generated app', async () => {
  const config = tempConfig();
  const code = '#include <AtechApp.h>\nvoid appSetup() {}\nvoid appLoop() { delay(10); }\n';
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const {dir} = await prepareWorkspace(1, {code, meta}, {config, slot: 'test-copy'});
  assert.equal(dir, path.join(config.buildsDir, 'workspaces', 'demo1'));
  assert.ok(fs.existsSync(path.join(dir, 'platformio.ini')));
  assert.ok(fs.existsSync(path.join(dir, 'partitions.csv')));
  assert.ok(fs.existsSync(path.join(dir, 'src', 'main.cpp')));
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'app', 'user_app.cpp'), 'utf8'), code);
  assert.match(fs.readFileSync(path.join(dir, 'src', 'app', 'app_build.h'), 'utf8'), /deadbeef/);
  assert.match(fs.readFileSync(path.join(dir, 'platformio.ini'), 'utf8'),
               new RegExp(`lib_extra_dirs = ${config.sharedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // A second job overwrites the generated file in the persistent workspace.
  const second = await prepareWorkspace(1, {code: code + '// v2\n', meta}, {config, slot: 'test-copy'});
  assert.equal(second.dir, dir);
  assert.match(fs.readFileSync(path.join(dir, 'src', 'app', 'user_app.cpp'), 'utf8'), /\/\/ v2/);
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('compileWorkspace builds the stock app for real', {skip: !process.env.ATECH_REAL_BUILD}, async () => {
  const config = tempConfig();
  const code = fs.readFileSync(path.join(config.demos[1].dir, 'src', 'app', 'user_app.cpp'), 'utf8');
  const meta = {buildId: 'realtest', appName: 'Real build test', appVersion: 3, targetDeviceId: ''};
  const {dir} = await prepareWorkspace(1, {code, meta}, {config, slot: 'real-build'});
  const lines = [];
  const result = await compileWorkspace(1, dir, {config, onLine: line => lines.push(line)});
  assert.equal(result.ok, true, result.diagnostics.map(d => d.message).join('\n'));
  assert.ok(fs.existsSync(result.firmwarePath));
  assert.ok(lines.length > 10);
  assert.deepEqual(result.diagnostics.filter(d => d.severity === 'error'), []);
});

test('rewritePlatformioIni makes the OTA size-check script path absolute', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/abs/shared', cacheDir: '/abs/cache'});
  assert.match(out, /^extra_scripts = post:\/abs\/shared\/tools\/check_ota_size\.py$/m);
  assert.doesNotMatch(out, /\.\.\/shared\/tools/);
});

test('rewritePlatformioIni bakes the cloud server URL into the AI environment only', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c', cloudUrl: 'https://api.example.com'});
  const ai = out.slice(out.indexOf('[env:ai]'));
  assert.match(ai, /^build_flags = .*'-DATECH_CLOUD_URL="https:\/\/api\.example\.com"'$/m);
  const base = out.slice(out.indexOf('[env:base]'), out.indexOf('[env:updated]'));
  assert.doesNotMatch(base, /ATECH_CLOUD_URL/);
  assert.doesNotMatch(rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c'}), /ATECH_CLOUD_URL/);
  const stripped = demo1Ini.replace(/\n;[^\n]*\n;[^\n]*\n\[env:ai\][^\n]*\n[^\n]*\n?/, '\n');
  const added = rewritePlatformioIni(stripped, {sharedDir: '/s', cacheDir: '/c', cloudUrl: 'https://a.b'});
  assert.match(added.slice(added.indexOf('[env:ai]')), /-DATECH_AI_BUILD=1 '-DATECH_CLOUD_URL="https:\/\/a\.b"'/);
});

test('prepareWorkspace passes the configured public URL through to the workspace ini', async () => {
  const config = {...tempConfig(), publicUrl: 'https://api.example.com'};
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const {dir} = await prepareWorkspace(1, {code: '#include <AtechApp.h>\nvoid appSetup() {}\nvoid appLoop() {}\n', meta}, {config, slot: 'test-url'});
  const ini = fs.readFileSync(path.join(dir, 'platformio.ini'), 'utf8');
  assert.match(ini, /ATECH_CLOUD_URL="https:\/\/api\.example\.com"/);
  assert.match(ini, new RegExp(`extra_scripts = post:${config.sharedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tools/check_ota_size\\.py`));
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('buildFlagsEnv bakes the public URL into the installer base build with quotes that survive SCons', () => {
  assert.deepEqual(buildFlagsEnv({publicUrl: null}), {});
  // PLATFORMIO_BUILD_FLAGS goes through shlex: the outer single quotes keep the inner double quotes.
  assert.deepEqual(buildFlagsEnv({publicUrl: 'https://a.b'}), {PLATFORMIO_BUILD_FLAGS: '\'-DATECH_CLOUD_URL="https://a.b"\''});
});

test('rewritePlatformioIni bakes the signing public key into the AI environment only', () => {
  const pub = '04' + 'ab'.repeat(64);
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c', cloudUrl: 'https://api.example.com', signingKey: pub});
  const ai = out.slice(out.indexOf('[env:ai]'));
  assert.match(ai, new RegExp(`'-DATECH_CLOUD_URL="https://api\\.example\\.com"' '-DATECH_FW_PUBKEY="${pub}"'$`, 'm'));
  assert.doesNotMatch(out.slice(0, out.indexOf('[env:ai]')), /ATECH_FW_PUBKEY/);
  const keyOnly = rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c', signingKey: pub});
  assert.match(keyOnly.slice(keyOnly.indexOf('[env:ai]')), /-DATECH_AI_BUILD=1 '-DATECH_FW_PUBKEY="04abab/);
  assert.doesNotMatch(rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c'}), /ATECH_FW_PUBKEY/);
});

test('prepareWorkspace passes the signing public key through to the workspace ini', async () => {
  const config = {...tempConfig(), publicUrl: 'https://api.example.com', signingPublicKey: '04' + 'ab'.repeat(64)};
  const {dir} = await prepareWorkspace(1, {code: '// app', meta: {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''}}, {config, slot: 'test-key'});
  const ini = fs.readFileSync(path.join(dir, 'platformio.ini'), 'utf8');
  assert.match(ini, /\[env:ai\][\s\S]*ATECH_FW_PUBKEY="04abab/);
});

test('a job locks the per-demo workspace while it holds it, so two builds never interleave', async () => {
  const config = tempConfig();
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const a = await prepareWorkspace(1, {code: 'A', meta}, {config, slot: 'aaaaaaaaaaaa'});
  assert.equal(a.dir, workspaceDir(config, 1), 'one compile directory per demo keeps PlatformIO builds incremental');
  assert.equal(a.lock, path.join(config.buildsDir, 'workspaces', 'demo1.lock'));
  const lock = readWorkspaceLock(config, 1);
  assert.equal(lock.slot, 'aaaaaaaaaaaa');
  assert.equal(lock.pid, process.pid);
  assert.ok(Date.parse(lock.at) > 0);
  await assert.rejects(prepareWorkspace(1, {code: 'B', meta}, {config, slot: 'bbbbbbbbbbbb'}), /held by job aaaaaaaaaaaa/);
  assert.equal(fs.readFileSync(path.join(a.dir, 'src', 'app', 'user_app.cpp'), 'utf8'), 'A', 'the refused job did not touch the sources');
  await releaseWorkspace(1, {config, slot: 'bbbbbbbbbbbb'});
  assert.equal(readWorkspaceLock(config, 1).slot, 'aaaaaaaaaaaa', 'releasing with another slot is a no-op');
  await releaseWorkspace(1, {config, slot: 'aaaaaaaaaaaa'});
  assert.equal(readWorkspaceLock(config, 1), null);
  const b = await prepareWorkspace(1, {code: 'B', meta}, {config, slot: 'bbbbbbbbbbbb'});
  assert.equal(b.dir, a.dir);
  assert.equal(fs.readFileSync(path.join(b.dir, 'src', 'app', 'user_app.cpp'), 'utf8'), 'B');
  await releaseWorkspace(1, {config, slot: 'bbbbbbbbbbbb'});
  // Every writer takes the lock: a caller without a slot is a bug, not an unlocked write.
  await assert.rejects(prepareWorkspace(1, {code: 'P', meta}, {config}), /needs a slot/);
  assert.equal(readWorkspaceLock(config, 1), null);
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('a lock is stale only when its process is gone or its heartbeat stopped; a live build is never reclaimed by age', async () => {
  const config = tempConfig();
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const lockPath = path.join(config.buildsDir, 'workspaces', 'demo2.lock');
  fs.mkdirSync(path.dirname(lockPath), {recursive: true});
  const write = record => fs.writeFileSync(lockPath, JSON.stringify(record));
  const ageMtime = ms => { const t = (Date.now() - ms) / 1000; fs.utimesSync(lockPath, t, t); };
  // Dead process: taken over.
  write({slot: 'deadjobdeadj', pid: 2147483000, at: new Date().toISOString()});
  await prepareWorkspace(2, {code: 'X', meta}, {config, slot: 'cccccccccccc'});
  assert.equal(readWorkspaceLock(config, 2).slot, 'cccccccccccc', 'a lock whose process is gone is taken over');
  await releaseWorkspace(2, {config, slot: 'cccccccccccc'});
  // Live process, heartbeat stopped (mtime older than LOCK_STALE_MS): taken over.
  write({slot: 'stalejobstal', pid: process.pid, at: new Date().toISOString()});
  ageMtime(LOCK_STALE_MS + 60000);
  await prepareWorkspace(2, {code: 'Y', meta}, {config, slot: 'dddddddddddd'});
  assert.equal(readWorkspaceLock(config, 2).slot, 'dddddddddddd', 'a lock whose heartbeat stopped is taken over');
  await releaseWorkspace(2, {config, slot: 'dddddddddddd'});
  // Live process, fresh heartbeat, but started hours ago: still held (a long build is not reclaimed by age).
  write({slot: 'longjoblongj', pid: process.pid, at: new Date(Date.now() - 3 * 3600 * 1000).toISOString()});
  await assert.rejects(prepareWorkspace(2, {code: 'Z', meta}, {config, slot: 'eeeeeeeeeeee'}), /held by job longjoblongj/);
  assert.equal(readWorkspaceLock(config, 2).slot, 'longjoblongj');
  // The holder's heartbeat moves the mtime forward.
  const before = fs.statSync(lockPath).mtimeMs;
  ageMtime(120000);
  const hold = holdWorkspaceLock(lockPath, {intervalMs: 20});
  await new Promise(resolve => setTimeout(resolve, 70));
  hold.stop();
  assert.ok(fs.statSync(lockPath).mtimeMs >= before - 1000, 'the heartbeat refreshed the lock');
  const after = fs.statSync(lockPath).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.statSync(lockPath).mtimeMs, after, 'stop() ends the heartbeat');
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('two real processes racing for one workspace lock: exactly one wins', async () => {
  const config = tempConfig();
  const go = path.join(config.buildsDir, 'go');
  const script = path.join(config.buildsDir, 'race.js');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const {prepareWorkspace} = require(process.argv[2]);
    const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(process.argv[5]) && Date.now() < deadline) {}
    prepareWorkspace(1, {code: 'x', meta: {buildId: 'race', appName: 'race', appVersion: 3, targetDeviceId: ''}}, {config, slot: process.argv[4]})
      .then(() => { console.log('ok'); setTimeout(() => {}, 1500); }, error => console.log(/held by job/.test(error.message) ? 'held' : 'error: ' + error.message));
  `);
  const configFile = path.join(config.buildsDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  const run = slot => new Promise(resolve => execFile(process.execPath, [script, require.resolve('../lib/workspace'), configFile, slot, go],
                                                      {timeout: 20000}, (error, stdout, stderr) => resolve({error, out: stdout.trim(), stderr})));
  const children = [run('racer-aaaaaa'), run('racer-bbbbbb')];
  await new Promise(resolve => setTimeout(resolve, 400));   // both children are waiting on the go file
  fs.writeFileSync(go, 'go');
  const results = await Promise.all(children);
  const outcomes = results.map(r => r.out).sort();
  assert.deepEqual(outcomes, ['held', 'ok'], JSON.stringify(results.map(r => ({out: r.out, err: r.stderr.slice(0, 200)}))));
  const lock = readWorkspaceLock(config, 1);
  assert.ok(lock && lock.slot.startsWith('racer-'), 'the winner holds the lock');
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

// Review finding: two processes that both read the same stale lock could both "take it over" (unlink,
// create), the second deleting the first's fresh lock. A takeover renames the stale file away, and a
// rename of one file succeeds for exactly one caller.
test('a stale lock is taken over by exactly one caller: the rename succeeds once', () => {
  const config = tempConfig();
  const file = path.join(config.buildsDir, 'workspaces', 'demo1.lock');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({slot: 'ghost', pid: 999999, at: '2026-01-01T00:00:00Z'}));
  assert.equal(takeOverStaleLock(file), true, 'the first caller takes the stale lock over');
  assert.equal(fs.existsSync(file), false, 'the stale lock is gone');
  assert.equal(takeOverStaleLock(file), false, 'a second caller finds nothing to take over');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [], 'no renamed leftovers');
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('two real processes racing for a stale workspace lock: exactly one wins', async () => {
  for (let round = 0; round < 3; round++) {
    const config = tempConfig();
    const lockFile = path.join(config.buildsDir, 'workspaces', 'demo1.lock');
    fs.mkdirSync(path.dirname(lockFile), {recursive: true});
    fs.writeFileSync(lockFile, JSON.stringify({slot: 'ghost', pid: 999999, at: '2026-01-01T00:00:00Z'}));
    const old = new Date(Date.now() - LOCK_STALE_MS - 60000);
    fs.utimesSync(lockFile, old, old);
    const go = path.join(config.buildsDir, 'go');
    const script = path.join(config.buildsDir, 'race.js');
    fs.writeFileSync(script, `
      const fs = require('node:fs');
      const {prepareWorkspace} = require(process.argv[2]);
      const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(process.argv[5]) && Date.now() < deadline) {}
      prepareWorkspace(1, {code: 'x', meta: {buildId: 'race', appName: 'race', appVersion: 3, targetDeviceId: ''}}, {config, slot: process.argv[4]})
        .then(() => { console.log('ok'); setTimeout(() => {}, 1500); }, error => console.log(/held by job/.test(error.message) ? 'held' : 'error: ' + error.message));
    `);
    const configFile = path.join(config.buildsDir, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(config));
    const run = slot => new Promise(resolve => execFile(process.execPath, [script, require.resolve('../lib/workspace'), configFile, slot, go],
                                                        {timeout: 20000}, (error, stdout, stderr) => resolve({error, out: stdout.trim(), stderr})));
    const children = [run('racer-aaaaaa'), run('racer-bbbbbb')];
    await new Promise(resolve => setTimeout(resolve, 400));
    fs.writeFileSync(go, 'go');
    const results = await Promise.all(children);
    assert.deepEqual(results.map(r => r.out).sort(), ['held', 'ok'], `round ${round}: ${JSON.stringify(results.map(r => ({out: r.out, err: r.stderr.slice(0, 200)})))}`);
    const lock = readWorkspaceLock(config, 1);
    assert.ok(lock && lock.slot.startsWith('racer-'), 'the winner holds the lock, not the ghost');
    fs.rmSync(config.buildsDir, {recursive: true, force: true});
  }
});

// V5 Phase 0: a crashed taker's guard blocks takeovers until it expires; a contender used to give up after
// the settle deadline and fail the job, although the guard would have expired moments later.
test('a contender keeps waiting for a young takeover guard instead of giving up', () => {
  const config = tempConfig();
  const file = path.join(config.buildsDir, 'workspaces', 'demo1.lock');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({slot: 'ghost', pid: 999999, at: '2026-01-01T00:00:00Z'}));
  const old = new Date(Date.now() - LOCK_STALE_MS - 60000);
  fs.utimesSync(file, old, old);
  const guard = `${file}.takeover`;
  fs.writeFileSync(guard, '');
  const young = new Date(Date.now() - (LOCK_TAKEOVER_GUARD_MS - 2500));   // a crashed taker's guard, 2.5 s from expiry
  fs.utimesSync(guard, young, young);
  const started = Date.now();
  const taken = acquireWorkspaceLock(config, 1, 'patient-job');
  assert.equal(taken, file);
  assert.ok(Date.now() - started >= 2000, 'it waited for the guard to expire');
  assert.equal(readWorkspaceLock(config, 1).slot, 'patient-job');
  assert.equal(fs.existsSync(guard), false, 'the expired guard was cleared');
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('renderAppBuildHeader names the transport the role image uses, ESP-NOW unless the project says Wi-Fi LAN', () => {
  const base = {buildId: 'b1', appName: 'A', appVersion: 3, targetDeviceId: ''};
  const project = {id: 'a1b2c3d4e5f6', rev: 1, role: 'left', members: 2, contractHash: 'DEADBEEF', groupKey: '00112233445566778899aabbccddeeff'};
  assert.deepEqual(FIRMWARE_TRANSPORTS, {'esp-now': 'espnow', 'wifi-lan': 'wifi', ble: 'ble'});
  assert.match(renderAppBuildHeader({...base, project: {...project, transport: 'wifi-lan'}}), /#define ATECH_PROJECT_TRANSPORT "wifi"/);
  assert.match(renderAppBuildHeader({...base, project: {...project, transport: 'esp-now'}}), /#define ATECH_PROJECT_TRANSPORT "espnow"/);
  assert.match(renderAppBuildHeader({...base, project}), /#define ATECH_PROJECT_TRANSPORT "espnow"/, 'no transport means ESP-NOW');
  assert.match(renderAppBuildHeader({...base, project: {...project, transport: 'ble'}}), /#define ATECH_PROJECT_TRANSPORT "ble"/, 'a Bluetooth project image runs the Bluetooth link');
  assert.match(renderAppBuildHeader({...base, project: {...project, transport: 'matter'}}), /#define ATECH_PROJECT_TRANSPORT "espnow"/, 'an unknown transport never reaches the image');
  assert.match(renderAppBuildHeader(base), /#define ATECH_PROJECT_TRANSPORT "espnow"/, 'a stock build is ESP-NOW');
});

test('renderAppBuildHeader bakes the roster of assigned boards and nothing when none is assigned', () => {
  const base = {buildId: 'b1', appName: 'A', appVersion: 3, targetDeviceId: 'ATECH-A1B2C3D4E5F6'};
  const project = {id: 'a1b2c3d4e5f6', rev: 1, role: 'left', members: 2, contractHash: 'DEADBEEF', groupKey: '00112233445566778899aabbccddeeff'};
  assert.match(renderAppBuildHeader({...base, project: {...project, roster: {left: 'ATECH-A1B2C3D4E5F6', right: 'ATECH-A1B2C3D4E5F7'}}}),
               /#define ATECH_PROJECT_ROSTER "left=A1B2C3D4E5F6;right=A1B2C3D4E5F7"/);
  assert.match(renderAppBuildHeader({...base, project: {...project, roster: {left: 'ATECH-A1B2C3D4E5F6', right: ''}}}),
               /#define ATECH_PROJECT_ROSTER "left=A1B2C3D4E5F6"/, 'an unassigned role is left out');
  assert.match(renderAppBuildHeader({...base, project}), /#define ATECH_PROJECT_ROSTER ""/);
  assert.match(renderAppBuildHeader({...base, project: {...project, roster: {left: 'garbage'}}}), /#define ATECH_PROJECT_ROSTER ""/, 'a malformed id is left out');
  assert.match(renderAppBuildHeader(base), /#define ATECH_PROJECT_ROSTER ""/);
});

test('renderAppBuildHeader writes the project membership for a role build and empty values otherwise', () => {
  const header = renderAppBuildHeader({buildId: 'ab12cd34', appName: 'Left', appVersion: 7, targetDeviceId: 'ATECH-AABBCCDDEEFF',
    project: {id: 'a1b2c3d4e5f6', rev: 2, role: 'left', members: 2, contractHash: 'deadbeef', groupKey: '00112233445566778899aabbccddeeff'}});
  assert.match(header, /#define ATECH_PROJECT_ID "A1B2C3D4E5F6"/);
  assert.match(header, /#define ATECH_PROJECT_REV 2$/m);
  assert.match(header, /#define ATECH_PROJECT_ROLE "left"/);
  assert.match(header, /#define ATECH_PROJECT_MEMBERS 2$/m);
  assert.match(header, /#define ATECH_CONTRACT_HASH "DEADBEEF"/);
  assert.match(header, /#define ATECH_PROJECT_KEY "00112233445566778899aabbccddeeff"/);
  const plain = renderAppBuildHeader({buildId: 'ab12cd34', appName: 'Blink', appVersion: 3, targetDeviceId: ''});
  assert.match(plain, /#define ATECH_PROJECT_ID ""/);
  assert.match(plain, /#define ATECH_PROJECT_REV 0$/m);
  assert.match(plain, /#define ATECH_PROJECT_ROLE ""/);
  assert.match(plain, /#define ATECH_PROJECT_MEMBERS 0$/m);
  assert.match(plain, /#define ATECH_CONTRACT_HASH ""/);
  assert.match(plain, /#define ATECH_PROJECT_KEY ""/);
  const odd = renderAppBuildHeader({buildId: 'x', appName: 'x', appVersion: 3, targetDeviceId: '', project: {id: 'zz', rev: 'two', role: 'a"b', members: 9, contractHash: 'x', groupKey: 'nothex'}});
  assert.match(odd, /#define ATECH_PROJECT_ID ""/, 'a malformed id is written empty, not as garbage');
  assert.match(odd, /#define ATECH_PROJECT_REV 0$/m);
  assert.match(odd, /#define ATECH_PROJECT_KEY ""/);
});

// Review item: a lock whose backend process died while its compiler still runs must not be reclaimed.
test('a lock is held while its compiler process is alive, even after the backend that took it died', async () => {
  const config = tempConfig();
  const file = path.join(config.buildsDir, 'workspaces', 'demo1.lock');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const compiler = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {stdio: 'ignore'});
  try {
    fs.writeFileSync(file, JSON.stringify({slot: 'ghost', pid: 999999, compilerPid: compiler.pid, at: '2026-01-01T00:00:00Z'}));
    const old = new Date(Date.now() - LOCK_STALE_MS - 60000);
    fs.utimesSync(file, old, old);   // no heartbeat for a long time: the backend is gone, the compiler is not
    await assert.rejects(prepareWorkspace(1, {code: 'x', meta: {buildId: 'b', appName: 'a', appVersion: 3, targetDeviceId: ''}}, {config, slot: 'newcomer'}), /held by job ghost/);
    compiler.kill('SIGKILL');
    await new Promise(resolve => compiler.on('exit', resolve));
    await prepareWorkspace(1, {code: 'x', meta: {buildId: 'b', appName: 'a', appVersion: 3, targetDeviceId: ''}}, {config, slot: 'newcomer'});
    assert.equal(readWorkspaceLock(config, 1).slot, 'newcomer', 'once the compiler is gone the stale lock is taken over');
  } finally {
    if (compiler.exitCode === null) compiler.kill('SIGKILL');
    fs.rmSync(config.buildsDir, {recursive: true, force: true});
  }
});

test('the heartbeat records the compiler pid while a compile runs and clears it after', async () => {
  const config = tempConfig();
  const {lock} = await prepareWorkspace(1, {code: 'x', meta: {buildId: 'b', appName: 'a', appVersion: 3, targetDeviceId: ''}}, {config, slot: 'job-1'});
  const hold = holdWorkspaceLock(lock, {intervalMs: 10});
  try {
    hold.setCompilerPid(4242);
    assert.equal(readWorkspaceLock(config, 1).compilerPid, 4242);
    assert.equal(readWorkspaceLock(config, 1).slot, 'job-1');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(readWorkspaceLock(config, 1).compilerPid, 4242, 'heartbeats keep the compiler pid');
    hold.setCompilerPid(null);
    assert.equal(readWorkspaceLock(config, 1).compilerPid, undefined);
    const started = [];
    const result = await compileWorkspace(1, path.dirname(lock), {config, onStart: pid => started.push(pid),
                                                                   run: async (args, options) => { options.onStart(4343); return {code: 1, log: 'no compiler here', timedOut: false}; }});
    assert.deepEqual(started, [4343], 'compileWorkspace reports the compiler pid it was given');
    assert.equal(result.ok, false);
  } finally {
    hold.stop();
    await releaseWorkspace(1, {config, slot: 'job-1'});
    fs.rmSync(config.buildsDir, {recursive: true, force: true});
  }
});
