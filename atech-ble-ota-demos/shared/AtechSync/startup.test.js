'use strict';

// Regression test for the application startup order (audit finding, 2026-11-30): the app task used
// to start inside atech::coreBegin(), so appSetup() could register atech::sync callbacks before
// AtechSync::begin() had run, and the registrations were lost. This pins the two fixes: the core
// defers the app task until setup() has finished, and the sync callback registry exists before
// begin(). C++ cannot run here, so this is a structure test in the style of wiring.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const root = path.join(__dirname, '..', '..');
const readRoot = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const coreHeader = readRoot('shared', 'AtechCore', 'src', 'AtechCore.h');
const core = readRoot('shared', 'AtechCore', 'src', 'AtechCore.cpp');
const mains = {
  demo1: readRoot('demo1-custom-gatt', 'src', 'main.cpp'),
  demo2: readRoot('demo2-bleota-library', 'src', 'main.cpp'),
};

// ---- the core defers the app task until the composition root is done ----
assert.match(coreHeader, /bool deferApp;/, 'AtechCoreConfig.deferApp');
assert.match(coreHeader, /void coreStartApp\(\);/, 'AtechCore.h must declare coreStartApp()');
assert.match(core, /if \(!config\.deferApp\) startAppTask\(\);/, 'coreBegin starts the task only when not deferred');
assert.match(core, /void coreStartApp\(\) \{\s*startAppTask\(\);/, 'coreStartApp starts the task');
const coreLoop = core.match(/void coreLoop\(\) \{[\s\S]*?\n\}/);
assert.ok(coreLoop, 'coreLoop must exist');
assert.match(coreLoop[0], /if \(config\.deferApp && !appTask\) startAppTask\(\);/,
             'coreLoop starts a deferred app that nobody started (a main that forgets coreStartApp still runs its app)');
assert.match(core, /ATECH_CORE_VERSION\[\]\s*=\s*"1\.4\.0"/, 'the core API grew: version 1.4.0');

// ---- both demos defer the app and start it after every module has begun ----
for (const [name, main] of Object.entries(mains)) {
  assert.ok(main.includes('coreConfig.deferApp = true;'), `${name}: the app task is deferred`);
  const start = main.indexOf('atech::coreStartApp();');
  assert.ok(start > 0, `${name}: setup() calls coreStartApp()`);
  for (const begin of ['boardSync.begin(', 'cloudOta.begin(', 'wifiOta.begin(', 'bleProv.begin(', 'wifiLan.begin(']) {
    const at = main.indexOf(begin);
    assert.ok(at > 0 && at < start, `${name}: ${begin} runs before coreStartApp()`);
  }
  assert.ok(start < main.indexOf('void loop()'), `${name}: coreStartApp() is inside setup()`);
}

// ---- the sync callback registry exists before begin(), so an early registration is kept ----
const wrapper = read('src/AtechSync.cpp');
const appApi = read('src/AtechSyncApp.h');
assert.match(wrapper, /SyncAppBridge &appBridge\(\) \{\s*static SyncAppBridge bridge;/, 'the callback registry exists before begin()');
const onChange = wrapper.match(/bool onChange\(ChangeCallback callback\) \{[\s\S]*?\n\}/);
assert.ok(onChange, 'atech::sync::onChange must exist');
assert.match(onChange[0], /appBridge\(\)\.addChangeCallback/, 'onChange registers without g_impl');
assert.doesNotMatch(onChange[0], /g_impl/, 'onChange never depends on begin() having run');
const onEvent = wrapper.match(/bool onEvent\(EventCallback callback\) \{[\s\S]*?\n\}/);
assert.ok(onEvent && /appBridge\(\)\.addEventCallback/.test(onEvent[0]) && !/g_impl/.test(onEvent[0]), 'onEvent registers without g_impl');
assert.match(appApi, /bool ready\(\);/, 'the app can ask whether the module runs');
assert.match(appApi, /size_t peerCount\(\);/);
assert.match(appApi, /const char \*peerIdAt\(size_t index\);/);
assert.match(wrapper, /EspNowLink/, 'the ESP-NOW adapter is the default link');
for (const file of ['SyncLink.h', 'SyncSession.cpp', 'EspNowLink.cpp', 'GcmSealer.cpp', 'PreferencesStorage.cpp']) {
  assert.ok(fs.existsSync(path.join(__dirname, 'src', file)), `src/${file} must exist`);
}

console.log('Atech startup ordering structure tests passed');
