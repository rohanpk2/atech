'use strict';

// Structure test for the ESP32 side of AtechSync and its wiring into the core, the Wi-Fi module
// and both demos. The protocol itself is proven by sync.test.js (host-compiled C++); this file
// pins what cannot run on the host: ESP-NOW and GCM calls, queue discipline, NVS keys, UUIDs, the
// application API reaching generated code, and the hooks the demos must connect.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const root = path.join(__dirname, '..', '..');
const readRoot = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const wrapper = read('src/AtechSync.cpp');
// The ESP32 side spans the composition (AtechSync.cpp), the ESP-NOW adapter, the GCM sealer, the NVS
// storage and the persistence blobs; the frame path is the portable SyncSession.
const espNow = read('src/EspNowLink.cpp');
const session = read('src/SyncSession.cpp');
const esp32 = [wrapper, espNow, read('src/GcmSealer.cpp'), read('src/PreferencesStorage.cpp'), read('src/SyncPersistence.cpp')].join('\n');
const header = read('src/AtechSync.h');
const appApi = read('src/AtechSyncApp.h');
const library = JSON.parse(read('library.json'));
const coreHeader = readRoot('shared', 'AtechCore', 'src', 'AtechCore.h');
const core = readRoot('shared', 'AtechCore', 'src', 'AtechCore.cpp');
const appHeader = readRoot('shared', 'AtechCore', 'src', 'AtechApp.h');
const lanHeader = readRoot('shared', 'AtechWifiLan', 'src', 'AtechWifiLan.h');
const lan = readRoot('shared', 'AtechWifiLan', 'src', 'AtechWifiLan.cpp');

assert.equal(library.name, 'AtechSync');
assert.equal(library.version, '1.4.0');

// GATT status service shared with web-shared/atech-sync.js.
for (const suffix of ['0300', '0301', '0302']) {
  assert.ok(wrapper.includes(`a7ec${suffix}-2e47-4dd2-82a4-9c2cf6eaa001`), `sync service UUID a7ec${suffix} missing`);
}

// ESP-NOW, channel control, GCM sealing, hardware randomness, NVS.
for (const needle of ['esp_now_init', 'esp_now_register_recv_cb', 'esp_now_register_send_cb', 'esp_now_add_peer', 'esp_now_send',
                      'esp_now_is_peer_exist', 'esp_wifi_set_channel', 'esp_wifi_get_channel', 'mbedtls_gcm_setkey',
                      'mbedtls_gcm_auth_decrypt', 'mbedtls_gcm_crypt_and_tag', 'esp_fill_random', 'xSemaphoreCreateRecursiveMutex',
                      '"atech_sync"', '"peers"', '"state"', 'setRadioHold(true)', 'coreSetAppIdleHook(']) {
  assert.ok(esp32.includes(needle), `the ESP32 side of AtechSync must use ${needle}`);
}
assert.doesNotMatch(esp32, /esp_now_set_pmk|encrypt = true/, 'link-layer LMK encryption is not used; frames are sealed with AES-GCM');

// Callback discipline: the ESP-NOW callbacks only enqueue; the main loop does the crypto.
const recvCb = espNow.match(/void EspNowLink::onEspNowReceive\([\s\S]*?\n\}/);
assert.ok(recvCb, 'the receive callback must be named onEspNowReceive');
assert.match(recvCb[0], /xQueueSend\(/, 'the receive callback enqueues');
assert.doesNotMatch(recvCb[0], /mbedtls|engine\.|Serial\./, 'the receive callback does no crypto, engine work or printing');
assert.doesNotMatch(esp32, /xQueueSendFromISR/, 'ESP-NOW callbacks run on a task, not an ISR');

// Unknown senders are dropped before decoding: the key lookup gates the unseal.
const receivePath = session.match(/void SyncSession::onFrame\([\s\S]*?\n\}/);
assert.ok(receivePath, 'SyncSession::onFrame (the frame path) must exist');
assert.ok(receivePath[0].indexOf('peerFor(') < receivePath[0].indexOf('unseal('), 'the peer (or pairing) key is chosen before unseal');
assert.ok(receivePath[0].includes('pairingOpen('), 'an unknown sender is only tried against the open pairing key');

// Timing and limits mirrored by builder/lib/fake-sync.js.
const types = read('src/SyncTypes.h');
for (const [name, value] of [['HELLO_INTERVAL_MS', 3000], ['CONNECT_TIMEOUT_MS', 8000], ['PAIR_WINDOW_MS', 600000], ['RETRY_BASE_MS', 150],
                             ['MAX_ATTEMPTS', 5], ['MAX_KEYS', 16], ['MAX_PEERS', 4], ['HOP_AFTER_MS', 15000], ['HOP_DWELL_MS', 2000],
                             ['PERSIST_DEBOUNCE_MS', 2000], ['MAX_BODY', 'MAX_FRAME - HEADER - TAG']]) {
  assert.match(types, new RegExp(`${name}\\s*=\\s*${value}\\b`), `SyncTypes.h must define ${name} = ${value}`);
}

// The pairing key is a secret: it is printed only inside the pairing code the user asked for.
for (const line of esp32.split('\n').filter(l => /Serial\.print/.test(l))) {
  assert.doesNotMatch(line, /hexEncode\(\w*[kK]ey/, `a Serial line must not print a key: ${line.trim()}`);
}

// Public API (header) and the application API.
for (const method of ['bool begin(const AtechSyncConfig &', 'void loop()', 'AtechSyncResult command(const String &form, bool privileged)',
                      'String statusJson()', 'String compactStatusJson()', 'bool handleSerialLine(const String &line)',
                      'bool isPaired() const', 'bool isConnected() const', 'bool emitEvent(const char *name, const char *payload']) {
  assert.ok(header.includes(method), `AtechSync.h must declare ${method}`);
}
assert.ok(header.includes('bool (*otaBusy)();') && header.includes('AtechWifiLan *lan;') && header.includes('BLEServer *server;'));
for (const fn of ['setBool', 'getBool', 'setInt', 'getInt', 'setFloat', 'getFloat', 'setString', 'getString', 'setJson', 'getJson',
                  'has', 'emit', 'onChange', 'onEvent', 'wait', 'peerConnected', 'paired', 'peerId']) {
  assert.match(appApi, new RegExp(`\\b${fn}\\(`), `AtechSyncApp.h must declare atech::sync::${fn}`);
}
assert.match(appApi, /namespace sync/);
assert.doesNotMatch(appApi, /#include\s+["<](SyncEngine|AtechSync|AtechCore|WiFi|BLE)/, 'the app header exposes no core internals');
assert.match(appHeader, /#include "AtechSyncApp\.h"/, 'AtechApp.h must include the sync application API');

// Core hook: notifications reach the app task between appLoop() calls.
assert.match(coreHeader, /void coreSetAppIdleHook\(void \(\*hook\)\(\)\);/);
assert.match(core, /appLoop\(\);\s*\n\s*if \(appIdleHook\) appIdleHook\(\);/, 'the idle hook runs right after appLoop()');
assert.match(core, /ATECH_CORE_VERSION\[\]\s*=\s*"1\.4\.0"/);

// Wi-Fi: the driver stays started for ESP-NOW even without credentials.
assert.match(lanHeader, /void setRadioHold\(bool hold\);/);
assert.match(lanHeader, /bool radioHeld\(\) const;/);
assert.match(lan, /else if \(stationWanted \|\| radioHold\) mode = WIFI_STA;/, 'applyMode must keep STA while the radio is held');
assert.match(lan, /AtechWifiLan::setRadioHold/);

// Hooks in the neighbouring libraries.
const prov = readRoot('shared', 'AtechBleProv', 'src', 'AtechBleProv.cpp');
const cloudHeader = readRoot('shared', 'AtechCloudOta', 'src', 'AtechCloudOta.h');
const cloud = readRoot('shared', 'AtechCloudOta', 'src', 'AtechCloudOta.cpp');
assert.match(prov, /OP_SYNC\s*=\s*0x05\b/);
assert.ok(lanHeader.includes('String (*syncCommand)(const String &form);') && lanHeader.includes('String (*syncIdentity)();'),
          'the LAN config carries the sync hooks');
assert.ok(lan.includes('"/api/sync"') && lan.includes('atech-sync/1\\n'), 'the LAN service exposes the HMAC-authenticated sync route');
assert.ok(lan.includes('\\"sync\\":'), 'the LAN identity carries the sync status');
assert.match(lan, /max_uri_handlers = 12/);
assert.ok(cloudHeader.includes('String (*extraReport)();') && cloudHeader.includes('void (*command)(const String &form);'),
          'the cloud config carries the report and command hooks');
assert.ok(cloud.includes('&sync=') && cloud.includes('kvGet(response, "sync")'), 'the poll carries the sync status out and a command in');

// Both demos wire the module identically, and the demo app only lives in user_app.cpp.
const mains = {
  demo1: readRoot('demo1-custom-gatt', 'src', 'main.cpp'),
  demo2: readRoot('demo2-bleota-library', 'src', 'main.cpp'),
};
for (const [name, main] of Object.entries(mains)) {
  for (const needle of ['#include <AtechSync.h>', 'AtechSync boardSync;', 'boardSync.begin(', 'boardSync.loop()', 'boardSync.emitEvent("button.pressed")',
                        'lanConfig.syncCommand', 'lanConfig.syncIdentity', 'cloudConfig.extraReport', 'cloudConfig.command', 'provConfig.sync = &boardSync',
                        'syncConfig.otaBusy', 'syncConfig.serialConsole = true']) {
    assert.ok(main.includes(needle), `${name} main.cpp must contain ${needle}`);
  }
  assert.ok(main.indexOf('wifiLan.begin(') < main.indexOf('boardSync.begin('), `${name}: the Wi-Fi module starts before sync (radio hold)`);
  assert.ok(main.indexOf('boardSync.begin(') < main.indexOf('cloudOta.begin('), `${name}: sync starts before the cloud agent that reports it`);
}
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const app = readRoot(demo, 'src', 'app', 'user_app.cpp');
  for (const needle of ['atech::sync::onChange(', 'atech::sync::onEvent(', 'atech::sync::wait(', '"demo.power"', '"button.pressed"']) {
    assert.ok(app.includes(needle), `${demo} user_app.cpp must contain ${needle}`);
  }
  assert.doesNotMatch(app, /#include\s+["<](?!AtechApp\.h)/, `${demo} user_app.cpp includes only AtechApp.h`);
}
assert.doesNotMatch(esp32, /demo\.power|led\./, 'the communication layer knows nothing about the demo application');
assert.doesNotMatch(read('src/SyncEngine.cpp'), /demo\.power|button/, 'the engine knows nothing about the demo application');

// The model learns the application API.
const prompt = readRoot('builder', 'prompts', 'system.md');
assert.match(prompt, /atech::sync::/, 'the system prompt describes the shared state API');

// Review fixes (2026-11-09).
// The stock app keeps the v1/v2 LED difference every OTA path uses as its visible proof.
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const app = readRoot(demo, 'src', 'app', 'user_app.cpp');
  assert.match(app, /#if DEMO_VERSION == 1/, `${demo} user_app.cpp must select the off pattern by DEMO_VERSION`);
  assert.ok(app.includes('led.set(0, 0, 40)') && app.includes('led.set(0, 40, 0)'), `${demo}: slow blue on v1, quick green on v2`);
}
// The Bluetooth status read stays under the GATT attribute cap (512 bytes under NimBLE).
assert.match(wrapper, /BLE_STATUS_BUDGET\s*=\s*(\d+)/, 'a byte budget for the BLE status payload');
assert.ok(Number(wrapper.match(/BLE_STATUS_BUDGET\s*=\s*(\d+)/)[1]) <= 480, 'the BLE status budget leaves headroom under 512 bytes');
assert.match(wrapper, /String bleStatusJson\(/, 'a compact status for the BLE read');
assert.match(wrapper, /characteristic->setValue\(impl->bleStatusJson\(\)\)/, 'the status characteristic serves the compact payload');
assert.match(wrapper.match(/String bleStatusJson\([\s\S]*?\n  \}/)[0], /BLE_STATUS_BUDGET/, 'the compact payload enforces the budget while adding state entries');
// Re-pairing while paired: a PAIR_REQ from a known peer is retried against the open pairing key.
const frameHandler = receivePath[0];
assert.ok((frameHandler.match(/engine\.pairingKey\(\)/g) || []).length >= 2, 'onFrame tries the pairing key for a PAIR_REQ from a known peer too');
// A channel hop forces a HELLO on the new channel.
const setChannel = espNow.match(/void EspNowLink::setChannel\([\s\S]*?\n\}/);
assert.ok(setChannel && /onLinkChanged\(/.test(setChannel[0]), 'setChannel tells the sync layer the link changed');
assert.match(session.match(/void SyncSession::onLinkChanged\([\s\S]*?\n\}/)[0], /engine\.forceHello\(\)/, 'a link change forces a heartbeat');
assert.match(read('src/SyncEngine.h'), /void forceHello\(\);/);
// NVS writes happen outside the engine mutex; lock-timeout fallbacks never read engine state.
assert.match(wrapper, /void flushPersistence\(/, 'persistence runs in its own step');
const servicePath = wrapper.match(/void service\(\) \{[\s\S]*?\n  \}/)[0];
assert.ok(servicePath.indexOf('flushPersistence();') > servicePath.lastIndexOf('Guard guard(*this);'), 'flushPersistence runs after the guarded section');
assert.doesNotMatch(servicePath, /savePeers\(\)|saveState\(\)/, 'service() never writes NVS under the lock');
for (const fn of ['String statusJson()', 'String compactStatusJson()', 'String bleStatusJson()']) {
  const body = wrapper.slice(wrapper.indexOf(fn));
  assert.match(body.slice(0, 400), /if \(!guard\.held\) return/, `${fn} honours a lock timeout`);
}
assert.match(wrapper, /volatile bool cachedPaired/, 'isPaired/isConnected read cached flags, never the engine without the lock');
// Link peer entries follow the engine's peer table (both local and remote unpair), never the send path:
// the engine transmits UNPAIR before it reports the removal, so a removal from the send path would be undone.
const onPeerBody = wrapper.match(/void onPeer\(const SyncPeer &peer, PeerState previous\) override \{[\s\S]*?\n  \}/);
assert.ok(onPeerBody, 'Impl::onPeer must exist');
assert.match(onPeerBody[0], /link->removePeer\(peer\.mac\)/, 'a removed peer leaves the link');
assert.match(onPeerBody[0], /link->addPeer\(peer\.mac\)/, 'a new peer becomes reachable on the link');
assert.doesNotMatch(session, /addPeer\(/, 'the session never adds link peers (sending an UNPAIR would re-add the peer being removed)');

// ---- the Bluetooth LE link (V5) ----
// EspBleLink binds the portable BleLink to the NimBLE host the demos already run: the demo's server
// carries the sync service, the medium composes the advertisement and the scan response itself, the
// central side is asynchronous NimBLE (no Arduino client, nothing blocks), host-task callbacks only
// enqueue, and the wrapper selects it from the image's transport constant.
const bleLink = read('src/EspBleLink.cpp');
const bleLinkHeader = read('src/EspBleLink.h');
for (const needle of ['a7ec0400-2e47-4dd2-82a4-9c2cf6eaa001', 'a7ec0401-2e47-4dd2-82a4-9c2cf6eaa001', 'a7ec0402-2e47-4dd2-82a4-9c2cf6eaa001',
                      'ble_gatts_notify_custom(', 'ble_gattc_write_no_rsp_flat(', 'ble_gap_connect(', 'ble_gap_disc(', 'ble_gap_disc_cancel(',
                      'ble_gattc_disc_svc_by_uuid(', 'ble_gattc_disc_all_chrs(', 'ble_gattc_disc_all_dscs(', 'ble_gattc_write_flat(', 'ble_gattc_exchange_mtu(',
                      'ble_gap_conn_find(', 'ble_gap_terminate(', 'xQueueSend(', 'addData(', 'setAdvertisementData(', 'setScanResponseData(',   // the manufacturer field is added binary-safe (the address may hold a zero byte)
                      'BLEDevice::setMTU(247)', 'BLE_HS_ENOMEM', 'BLE_HS_ENOTCONN']) {
  assert.ok(bleLink.includes(needle), `EspBleLink.cpp must contain ${needle}`);
}
for (const forbidden of ['BLEDevice::init(', '_server->setCallbacks(', 'server->setCallbacks(', 'createClient(', 'setCustomGapHandler(', 'vTaskDelay', 'taskWait', 'xTaskCreate', 'delay(']) {
  assert.ok(!bleLink.includes(forbidden), `EspBleLink.cpp must not use ${forbidden}`);
}
assert.match(bleLinkHeader, /class EspBleLink : public atech::syncproto::BleLink/, 'EspBleLink is the portable link over the NimBLE medium');
assert.match(bleLinkHeader, /EspBleLink\(BLEServer \*server, bool \(\*otaBusy\)\(\), const char \*advertisedService\)/);
assert.match(bleLinkHeader, /#if !defined\(CONFIG_NIMBLE_ENABLED\)\s*\n#error/, 'the link refuses a non-NimBLE host with a clear message');
// Host-task callbacks (GAP, GATT procedures, characteristic callbacks) only enqueue.
for (const fn of bleLink.match(/(?:static int|void) \w+::(?:on\w+|gap\w+|\w+Cb)\([^)]*\)\s*(?:override\s*)?\{[\s\S]*?\n\}/g) || []) {
  assert.doesNotMatch(fn, /mbedtls|engine\.|Serial\.|_link->|onFrame\(/, `a host-task callback does no crypto, engine work or printing: ${fn.slice(0, 60)}`);
}
assert.ok((bleLink.match(/\bpost\(/g) || []).length >= 8 && (bleLink.match(/xQueueSend\(/g) || []).length >= 1,
          'advert, connect, chunk, disconnect and the discovery steps are queued through one post()');
// Review fixes (V5): a central that ends before its setup completes frees the connect slot (otherwise the
// board never initiates or scans again); a setup that gets no event ends on a deadline; the medium owns
// re-advertising while the link runs (a peer connection held by this board must not make it invisible to
// the dashboard phone); control events (setup steps, subscribe, disconnect) have their own queue so a burst
// of chunks or adverts cannot drop them; adverts are rate-limited per address at the callback.
for (const needle of ['CONNECT_SETUP_DEADLINE_MS', 'CONTROL_QUEUE_DEPTH', 'ADVERT_MIN_GAP_MS', 'isAdvertising()', 'BLEDevice::startAdvertising()']) {
  assert.ok(bleLink.includes(needle), `EspBleLink.cpp must contain ${needle}`);
}
const disconnectedBranch = bleLink.match(/if \(item\.ev\.kind == BleEvent::Disconnected\) \{[\s\S]*?\n      \}/);
assert.ok(disconnectedBranch && /stage != Ready[\s\S]*failCentral\(/.test(disconnectedBranch[0]), 'a central that disconnects before it is Ready is reported as a failed connect, not a lost peer');
const tick = bleLink.match(/bool EspBleMedium::tick\([\s\S]*?\n\}/);
assert.ok(tick && /startAdvertising\(\)/.test(tick[0]) && /CONNECT_SETUP_DEADLINE_MS/.test(tick[0]) && /checkLiveness\(/.test(tick[0]), 'the once-a-second tick restores advertising, ends a stuck setup and notices dead connections');
assert.ok(/if \(now - _lastLivenessMs >= LIVENESS_MS\) \{\s*\n\s*_lastLivenessMs = now;\s*\n\s*if \(tick\(now, out\)\) return true;/.test(bleLink), 'poll() runs the tick once a second');
assert.match(types, /MARKS_EVENT_DELAY_MS\s*=\s*10000\b/, 'marks are staged ten seconds after an event: a chattering application must not wear the NVS partition out');
assert.match(read('src/SyncLink.h'), /BleLink|Bluetooth/, 'SyncLink.h names the third link');
assert.ok(wrapper.includes('new EspBleLink('), 'the wrapper can construct the Bluetooth link');
assert.ok(/strcmp\(config\.transport, "ble"\) == 0/.test(wrapper), 'the image transport constant selects the Bluetooth link');
assert.ok(wrapper.includes('"atech-ble-tag"') || wrapper.includes('BleLink::projectTag('), 'the wrapper derives the project tag from the group key');
assert.ok(wrapper.includes('the Bluetooth link needs the demo'), 'a Bluetooth image without a server is refused with a message');
assert.ok(header.includes('const char *bleAdvertisedService;'), 'the config carries the main\'s advertised service for the Bluetooth advertisement');
for (const [name, main] of Object.entries(mains)) {
  assert.ok(main.includes('getConnectedCount()'), `${name} main.cpp counts connections instead of flipping a flag per connect`);
  assert.ok(main.includes('BLEDevice::setMTU(247)'), `${name} main.cpp prefers the 247-byte MTU`);
  assert.ok(main.includes('syncConfig.bleAdvertisedService ='), `${name} main.cpp hands its advertised service to the sync module`);
}

// ---- the SDK: README and the three example applications (V5) ----
const readme = read('README.md');
for (const needle of ['SyncLink', 'EspNowLink', 'WifiLink', 'EspBleLink', 'ESP-NOW', 'Wi-Fi LAN', 'Bluetooth LE', 'examples/EspNowPair', 'examples/WifiLanPair', 'examples/BlePair', 'HARDWARE_ACCEPTANCE.md']) {
  assert.ok(readme.includes(needle), `shared/AtechSync/README.md must mention ${needle}`);
}
for (const [name, transport, extra] of [['EspNowPair', 'espnow', 'EspNowLink'], ['WifiLanPair', 'wifi', 'AtechWifiLan'], ['BlePair', 'ble', 'syncConfig.server = server']]) {
  const main = read(`examples/${name}/src/main.cpp`);
  const app = read(`examples/${name}/src/app.cpp`);
  const ini = read(`examples/${name}/platformio.ini`);
  assert.ok(main.includes('#include <AtechSync.h>'), `${name} includes AtechSync`);
  assert.ok(main.includes(`syncConfig.transport = "${transport}";`), `${name} selects the ${transport} link`);
  assert.ok(main.includes(extra), `${name} mentions ${extra}`);
  assert.ok(main.includes('"op=toggle&key=example.power"'), `${name} toggles the shared value from BOOT`);
  assert.ok(app.includes('atech::sync::onChange(') && app.includes('"example.power"') && app.includes('atech::sync::wait('), `${name} app.cpp drives the LED through the application API`);
  assert.doesNotMatch(app, /#include\s+["<](?!AtechApp\.h)/, `${name} app.cpp includes only AtechApp.h, like a generated application`);
  assert.doesNotMatch(main + app, /ATECH_PROJECT_KEY|groupKey/, `${name} carries no project key`);
  assert.ok(ini.includes('lib_extra_dirs = ../../..') && ini.includes('esp32-s3-devkitc-1'), `${name} builds against the shared tree on the S3 board`);
}

// ---- project membership and discovery (2026-12-08) ----
// A role image carries its project as build constants; the wrapper turns them into a ProjectMembership,
// runs discovery under the engine lock, forgets the peers of a previous project at boot, and reports
// the project in its status. The group key never reaches a JSON line or a Serial line.
// V5 Phase 0: replay marks survive the board's reboot (NVS key "ivmarks", staged under the lock, written outside it).
assert.ok(read('src/SyncPersistence.h').includes('MARKS_KEY = "ivmarks"'), 'the persistence blob of replay marks is keyed ivmarks');
assert.ok(wrapper.includes('persistence.stageMarks(session, now)') && wrapper.includes('persistence.loadMarks('), 'the wrapper stages and loads the replay marks');
for (const needle of ['ProjectDiscovery discovery', 'ProjectMembership membership', 'discovery.tick(', 'session.setDiscovery(',
                      'discovery.begin(', 'const bool forget = membership.valid ? !same : stored;', 'parseRoster(', 'projectRoster', '\\"lastEvent\\":', '\\"lastEvents\\":', '\\"eventsRx\\":', '\\"heap\\":', '\\"minHeap\\":', '\\"link\\":', '\\"rosterRejected\\":', 'persistence.loadProject(', 'persistence.saveProject(', 'ProjectDiscovery::forgetProject(',
                      '\\"project\\":', '\\"role\\":', '\\"incompatible\\":']) {
  assert.ok(wrapper.includes(needle), `AtechSync.cpp must contain ${needle}`);
}
const serviceBody = wrapper.match(/void service\(\) \{[\s\S]*?\n  \}/)[0];
assert.ok(serviceBody.indexOf('engine.tick(now)') < serviceBody.indexOf('discovery.tick('), 'discovery ticks after the engine, under the lock');
for (const line of esp32.split('\n').filter(l => /json \+=|Serial\.print/.test(l))) {
  assert.doesNotMatch(line, /hexEncode\(\w*[kK]ey|membership\.key|projectKey|\.key\b/, `no status or log line may carry a key: ${line.trim()}`);
}
for (const field of ['const char *projectId;', 'uint16_t projectRev;', 'const char *projectRole;', 'const char *projectKey;',
                     'const char *contractHash;', 'uint8_t projectMembers;']) {
  assert.ok(header.includes(field), `AtechSyncConfig must carry ${field}`);
}
assert.match(appApi, /const char \*role\(\);/, 'the app can ask its own role');
assert.match(appApi, /const char \*peerRoleAt\(size_t index\);/, 'the app can ask a peer\'s role');
// The Wi-Fi LAN link (V4): WifiLink wraps the portable UdpLink over WiFiUDP and the station facts of
// AtechWifiLan; it never owns Wi-Fi mode, credentials, the hotspot or the ESP-NOW radio hold. The
// wrapper picks the link from the image's transport constant; stock images stay on ESP-NOW.
const wifiLink = read('src/WifiLink.cpp');
const wifiLinkHeader = read('src/WifiLink.h');
for (const forbidden of ['WiFi.mode(', 'WiFi.begin(', 'WiFi.disconnect(', 'setRadioHold(', 'setSoftApActive(', 'saveCredentials(', 'saveProfile(', 'esp_now_']) {
  assert.ok(!wifiLink.includes(forbidden) && !wifiLinkHeader.includes(forbidden), `WifiLink must not call ${forbidden}`);
}
assert.ok(wifiLinkHeader.includes('class WifiLink : public atech::syncproto::UdpLink'), 'WifiLink is the UDP link core over an Arduino socket');
assert.ok(wifiLinkHeader.includes('WiFiUDP _udp;'), 'the ESP32 socket is WiFiUDP');
assert.ok(wifiLink.includes('isTransferring()'), 'the link stays quiet while a LAN update owns the board');
assert.ok(wrapper.includes('new WifiLink('), 'the wrapper can construct the Wi-Fi link');
assert.ok(wrapper.includes('new EspNowLink('), 'the wrapper still constructs the ESP-NOW link');
assert.ok(/strcmp\(config\.transport, "wifi"\) == 0/.test(wrapper), 'the image transport constant selects the link');
assert.ok(wrapper.includes('link->diagnostics('), 'the status carries the link diagnostics');
for (const [name, main] of Object.entries(mains)) {
  assert.ok(main.includes('syncConfig.transport = ATECH_PROJECT_TRANSPORT;'), `${name} main.cpp passes the transport constant`);
  assert.ok(main.includes('constexpr char TRANSPORT_MARKER[] = "ATECH-TRANSPORT:" ATECH_PROJECT_TRANSPORT;'), `${name} main.cpp embeds the transport marker`);
  assert.ok(main.includes('syncConfig.transportMarker = TRANSPORT_MARKER;'), `${name} main.cpp keeps the transport marker referenced`);
}
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const build = readRoot(demo, 'src', 'app', 'app_build.h');
  assert.match(build, /#ifndef ATECH_PROJECT_TRANSPORT\n#define ATECH_PROJECT_TRANSPORT "espnow"/, `${demo} app_build.h defaults the transport to ESP-NOW`);
}

for (const [name, main] of Object.entries(mains)) {
  for (const macro of ['ATECH_PROJECT_ID', 'ATECH_PROJECT_REV', 'ATECH_PROJECT_ROLE', 'ATECH_PROJECT_KEY', 'ATECH_CONTRACT_HASH', 'ATECH_PROJECT_MEMBERS', 'ATECH_PROJECT_ROSTER']) {
    assert.ok(main.includes(`= ${macro};`), `${name} main.cpp passes ${macro} into the sync config`);
  }
  // The image names its project so a flashing tool (and the simulated board) can read membership off the binary.
  assert.ok(main.includes('constexpr char PROJECT_MARKER[] = "ATECH-PROJECT:" ATECH_PROJECT_ID ":" ATECH_STR(ATECH_PROJECT_REV) ":" ATECH_PROJECT_ROLE;'), `${name} main.cpp embeds the project marker`);
  assert.ok(main.includes('syncConfig.projectMarker = PROJECT_MARKER;'), `${name} main.cpp keeps the marker referenced`);
}
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const build = readRoot(demo, 'src', 'app', 'app_build.h');
  for (const macro of ['ATECH_PROJECT_ID', 'ATECH_PROJECT_REV', 'ATECH_PROJECT_ROLE', 'ATECH_PROJECT_KEY', 'ATECH_CONTRACT_HASH', 'ATECH_PROJECT_MEMBERS', 'ATECH_PROJECT_ROSTER']) {
    assert.match(build, new RegExp(`#ifndef ${macro}\\n#define ${macro} `), `${demo} app_build.h defaults ${macro}`);
  }
}

console.log('AtechSync wiring structure tests passed');
