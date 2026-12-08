'use strict';
// Shared fakes for the job pipeline and server tests.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {loadConfig} = require('../lib/config');

function tempConfig(overrides = {}) {
  const buildsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atech-jobs-'));
  return {...loadConfig({}), buildsDir, signingKeyFile: path.join(buildsDir, 'signing', 'firmware-signing.pem'), maxRepairs: 3, ...overrides};
}

function syntheticFirmware(markers, size = 4096) {
  const buf = Buffer.alloc(size);
  buf[0] = 0xE9; buf[1] = 4; buf[3] = 0x40;
  buf.writeUInt16LE(9, 12);
  buf.writeUInt32LE(0xABCD5432, 32);
  let offset = 1024;
  for (const marker of markers) { buf.write(marker, offset, 'latin1'); offset += marker.length + 1; }
  return buf;
}

const GOOD_CODE = '#include <AtechApp.h>\nvoid appSetup() {}\nvoid appLoop() { led.set(0, 0, 40); delay(100); led.off(); delay(100); }\n';
const BAD_PIN_CODE = GOOD_CODE.replace('void appSetup() {}', 'void appSetup() { pinMode(45, OUTPUT); }');

// responses: generate() answers in order; plans: plan() answers in order (manifests or Errors).
function fakeProvider(responses, {plans = []} = {}) {
  const calls = [];
  const planCalls = [];
  return {
    name: 'fake', model: 'fake-model', calls, planCalls,
    async generate({system, messages}) {
      calls.push({system, messages});
      const next = responses.shift();
      if (!next) throw new Error('fake provider has no more responses');
      if (next instanceof Error) throw next;
      return next;
    },
    async plan({system, messages}) {
      planCalls.push({system, messages});
      const next = plans.shift();
      if (!next) throw new Error('fake provider has no more plans');
      if (next instanceof Error) throw next;
      return {...JSON.parse(JSON.stringify(next)), usage: {input_tokens: 1, output_tokens: 1}, model: 'fake-model'};
    },
  };
}

// The planner's doorbell manifest: a button board and a light board over ESP-NOW.
const DOORBELL_MANIFEST = {
  name: 'Doorbell', summary: 'A button board rings a light board over ESP-NOW.', connection: 'esp-now',
  boards: [
    {role: 'left', demo: 1, description: 'the button board', hardware: ['boot-button', 'onboard-led'],
     prompt: 'When BOOT is pressed, emit button.pressed and toggle demo.power.'},
    {role: 'right', demo: 1, description: 'the light board', hardware: ['onboard-led'],
     prompt: 'Show demo.power on the LED and blink once on button.pressed.'},
  ],
  contract: {keys: [{key: 'demo.power', type: 'bool', description: 'the light', writers: ['left'], readers: ['right']}],
             events: [{name: 'button.pressed', description: 'a short press', from: ['left'], to: ['right']}]},
  unsupported: [],
};

// compileResults: array of {ok, diagnostics?, withBuildMarker?} consumed per call.
function fakeWorkspace(compileResults) {
  const prepared = [];
  const compiled = [];
  const released = [];
  const held = [];
  const stopped = [];
  return {
    prepared, compiled, released, held, stopped,
    holdWorkspaceLock(lock) {
      held.push(lock);
      return {stop() { stopped.push(lock); }};
    },
    async prepareWorkspace(demo, {code, meta}, {config, slot = null}) {
      const dir = path.join(config.buildsDir, 'workspaces', `demo${demo}`);
      fs.mkdirSync(path.join(dir, '.pio', 'build', 'ai'), {recursive: true});
      prepared.push({demo, code, meta, slot});
      return {dir, lock: slot ? path.join(config.buildsDir, 'workspaces', `demo${demo}.lock`) : null};
    },
    async releaseWorkspace(demo, {slot}) {
      released.push({demo, slot});
    },
    async compileWorkspace(demo, dir, {config, onLine}) {
      const spec = compileResults.shift() || {ok: true};
      compiled.push({demo, dir, spec});
      if (onLine) ['Compiling user_app.cpp', spec.ok ? '[SUCCESS]' : 'error: boom'].forEach(onLine);
      const firmwarePath = path.join(dir, '.pio', 'build', 'ai', 'firmware.bin');
      if (!spec.ok) {
        return {ok: false, code: 1, timedOut: false, log: 'build log\nerror', firmwarePath: null,
                diagnostics: spec.diagnostics || [{file: 'src/app/user_app.cpp', line: 3, col: 1, severity: 'error', message: "'ledd' was not declared in this scope"}]};
      }
      const meta = prepared[prepared.length - 1].meta;
      const markers = [config.demos[demo].imageIdentity];
      if (spec.withBuildMarker !== false) markers.push(`ATECH-BUILD:${meta.buildId}`);
      if (spec.withAgentMarker !== false) markers.push('ATECH-CLOUD-AGENT:1');
      if (spec.withProvMarker !== false) markers.push('ATECH-PROV:1');
      if (spec.withSignMarker !== false) markers.push('ATECH-FWSIGN:1');
      fs.writeFileSync(firmwarePath, syntheticFirmware(markers));
      return {ok: true, code: 0, timedOut: false, log: 'build log\n[SUCCESS]', firmwarePath, diagnostics: []};
    },
  };
}

// A two-role project contract and one conformant application per role, for the project tests.
const PROJECT_CONTRACT = {
  keys: [
    {key: 'demo.power', type: 'bool', description: 'the shared light', writers: ['left', 'right'], readers: ['left', 'right']},
    {key: 'count.total', type: 'int', writers: ['left'], readers: ['right']},
  ],
  events: [{name: 'button.pressed', from: ['left'], to: ['right']}],
};
const LEFT_ROLE_CODE = `#include <AtechApp.h>
static void onEvent(const atech::sync::Event &event) { if (strcmp(event.name, "button.pressed") == 0) {} }
void appSetup() { atech::sync::onEvent(onEvent); }
void appLoop() { atech::sync::setBool("demo.power", true); atech::sync::setInt("count.total", 1); atech::sync::emit("button.pressed"); atech::sync::wait(100); }
`;
const RIGHT_ROLE_CODE = `#include <AtechApp.h>
static void onChange(const atech::sync::StateChange &c) { if (strcmp(c.key, "demo.power") == 0) {} }
static void onEvent(const atech::sync::Event &event) { if (strcmp(event.name, "button.pressed") == 0) {} }
void appSetup() { atech::sync::onChange(onChange); atech::sync::onEvent(onEvent); }
void appLoop() { bool on = atech::sync::getBool("demo.power", false); int n = atech::sync::getInt("count.total", 0); (void)on; (void)n; atech::sync::wait(100); }
`;

// Applications that honour the doorbell manifest's contract (demo.power written by left, read by right;
// button.pressed from left to right).
const DOORBELL_LEFT_CODE = `#include <AtechApp.h>
static void onEvent(const atech::sync::Event &event) { if (strcmp(event.name, "button.pressed") == 0 && !event.remote) atech::sync::setBool("demo.power", !atech::sync::getBool("demo.power", false)); }
void appSetup() { atech::sync::onEvent(onEvent); }
void appLoop() { atech::sync::emit("button.pressed"); atech::sync::wait(500); }
`;
const DOORBELL_RIGHT_CODE = `#include <AtechApp.h>
static void onChange(const atech::sync::StateChange &c) { if (strcmp(c.key, "demo.power") == 0) led.set(0, 40, 0); }
static void onEvent(const atech::sync::Event &event) { if (strcmp(event.name, "button.pressed") == 0) led.set(40, 40, 40); }
void appSetup() { atech::sync::onChange(onChange); atech::sync::onEvent(onEvent); }
void appLoop() { if (atech::sync::getBool("demo.power", false)) led.set(0, 40, 0); else led.off(); atech::sync::wait(200); }
`;

// The same doorbell over the boards' Wi-Fi network instead of ESP-NOW.
const WIFI_MANIFEST = {...JSON.parse(JSON.stringify(DOORBELL_MANIFEST)), name: 'Wi-Fi doorbell', connection: 'wifi-lan'};
const BLE_MANIFEST = {...JSON.parse(JSON.stringify(DOORBELL_MANIFEST)), name: 'Bluetooth doorbell', connection: 'ble'};

module.exports = {tempConfig, syntheticFirmware, GOOD_CODE, BAD_PIN_CODE, fakeProvider, fakeWorkspace, PROJECT_CONTRACT, LEFT_ROLE_CODE, RIGHT_ROLE_CODE,
                  DOORBELL_MANIFEST, DOORBELL_LEFT_CODE, DOORBELL_RIGHT_CODE, WIFI_MANIFEST, BLE_MANIFEST};
