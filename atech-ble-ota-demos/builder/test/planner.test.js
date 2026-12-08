'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {validateManifest, planProject, buildPlannerPrompt, buildPlannerMessages, HARDWARE} = require('../lib/planner');
const {tempConfig, fakeProvider, DOORBELL_MANIFEST} = require('./helpers');

const config = tempConfig();
const manifest = (patch = {}) => ({...JSON.parse(JSON.stringify(DOORBELL_MANIFEST)), ...patch});
const rules = m => validateManifest(m, {config}).errors.map(e => e.rule);

test('the doorbell manifest is valid', () => {
  assert.deepEqual(validateManifest(DOORBELL_MANIFEST, {config}), {ok: true, errors: []});
});

test('only the registry transports are accepted as the connection', () => {
  for (const connection of ['wifi', 'matter', 'mesh', 'other', '']) {
    assert.ok(rules(manifest({connection})).includes('connection'), connection);
  }
  assert.equal(validateManifest(manifest({connection: 'wifi-lan'}), {config}).ok, true, 'Wi-Fi LAN is a transport');
  assert.equal(validateManifest(manifest({connection: 'esp-now'}), {config}).ok, true);
});

test('a requested transport is enforced: a plan that picks another is refused', () => {
  const result = validateManifest(manifest({connection: 'wifi-lan'}), {config, transport: 'esp-now'});
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.rule === 'connection' && /esp-now/.test(e.message) && /wifi-lan/.test(e.message)));
  assert.equal(validateManifest(manifest({connection: 'wifi-lan'}), {config, transport: 'wifi-lan'}).ok, true);
  assert.equal(validateManifest(manifest(), {config, transport: null}).ok, true, 'no preference: any transport');
  assert.ok(rules(manifest({connection: 'wifi-lan'})).length === 0);
  assert.throws(() => validateManifest(manifest(), {config, transport: 'matter'}), /transport/i, 'an unknown preference is a caller error');
});

test('hardware outside the vocabulary or on a reserved pin is refused with its name', () => {
  const m = manifest();
  m.boards[0].hardware = ['i2c-display'];
  const result = validateManifest(m, {config});
  assert.ok(result.errors.some(e => e.rule === 'hardware' && /i2c-display/.test(e.message)));
  m.boards[0].hardware = ['gpio:48:led'];
  assert.ok(validateManifest(m, {config}).errors.some(e => e.rule === 'hardware' && /48/.test(e.message)), 'the NeoPixel pin is reserved');
  m.boards[0].hardware = ['gpio:4:led', 'gpio:5:button', 'boot-button'];
  assert.equal(validateManifest(m, {config}).ok, true);
  assert.ok(HARDWARE.test('gpio:12:analog') && !HARDWARE.test('gpio:12:servo'));
});

test('board count, roles, demo and prompts are checked', () => {
  const five = manifest();
  five.boards = Array.from({length: 5}, (_, i) => ({...five.boards[0], role: `r${i}`}));
  assert.ok(rules(five).includes('board-count'));
  const empty = manifest(); empty.boards = [];
  assert.ok(rules(empty).includes('board-count'));
  const badRole = manifest(); badRole.boards[0].role = 'Left';
  assert.ok(rules(badRole).includes('role'));
  const dup = manifest(); dup.boards[1].role = 'left';
  assert.ok(rules(dup).includes('role'));
  const demo = manifest(); demo.boards[1].demo = 3;
  assert.ok(rules(demo).includes('demo'));
  const prompt = manifest(); prompt.boards[1].prompt = '';
  assert.ok(rules(prompt).includes('prompt'));
});

test('a Bluetooth LE plan connects at most three boards', () => {
  const extra = (n, base) => Array.from({length: n}, (_, i) => ({...base, role: i === 0 ? 'left' : i === 1 ? 'right' : `aux${i}`}));
  const three = manifest({connection: 'ble'}); three.boards = extra(3, three.boards[0]);
  assert.equal(validateManifest(three, {config}).ok, true, 'three boards fit the Bluetooth host');
  const four = manifest({connection: 'ble'}); four.boards = extra(4, four.boards[0]);
  const result = validateManifest(four, {config});
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.rule === 'boards' && /Bluetooth LE connects at most 3 boards; the plan has 4/.test(e.message)), JSON.stringify(result.errors));
  const fourEspNow = manifest(); fourEspNow.boards = extra(4, fourEspNow.boards[0]);
  assert.equal(validateManifest(fourEspNow, {config}).ok, true, 'ESP-NOW still takes four');
});

test('a planner that lists unsupported requests makes the manifest fail with those requests', () => {
  const result = validateManifest(manifest({unsupported: ['a camera', 'an MQTT broker']}), {config});
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.rule === 'unsupported' && /camera/.test(e.message) && /MQTT/.test(e.message)));
});

test('two boards that share nothing, or a contract that breaks the contract rules, are refused', () => {
  assert.ok(rules(manifest({contract: {keys: [], events: []}})).includes('no-communication'));
  const one = manifest({contract: {keys: [], events: []}}); one.boards = [one.boards[0]];
  assert.equal(validateManifest(one, {config}).ok, true, 'a single board needs no shared state');
  const bad = manifest({contract: {keys: [{key: 'x.y', type: 'bool', writers: ['left'], readers: ['middle']}], events: []}});
  assert.ok(validateManifest(bad, {config}).errors.some(e => e.rule === 'contract' && /unknown-role/.test(e.message)));
});

test('planProject asks the model for a manifest with the platform facts and returns it validated', async () => {
  const provider = fakeProvider([], {plans: [DOORBELL_MANIFEST]});
  const result = await planProject({prompt: 'Connect two boards over ESP-NOW. Pressing the button on Board A should toggle the LED on Board B.', provider, config});
  assert.equal(result.ok, true);
  assert.equal(result.manifest.name, 'Doorbell');
  assert.equal(result.model, 'fake-model');
  const {system, messages} = provider.planCalls[0];
  assert.match(system, /ESP-NOW/);
  assert.match(system, /Wi-Fi LAN/);
  assert.match(system, /same Wi-Fi network/);
  assert.doesNotMatch(system, /over ESP-NOW only/);
  assert.match(system, /1, 2, 4/);           // the GPIO policy
  assert.match(system, /16/);                // the key limit
  assert.match(system, /unsupported/);
  assert.doesNotMatch(system, /\{\{[A-Z_]+\}\}/);
  assert.match(messages[0].content, /Pressing the button on Board A/);
  assert.doesNotMatch(buildPlannerPrompt({config}), /—/);
  assert.equal(buildPlannerMessages({prompt: 'x'})[0].role, 'user');
});

test('planProject passes the chosen transport to the model and enforces it on the answer', async () => {
  const wifi = {...JSON.parse(JSON.stringify(DOORBELL_MANIFEST)), connection: 'wifi-lan'};
  const provider = fakeProvider([], {plans: [wifi, DOORBELL_MANIFEST]});
  const chosen = await planProject({prompt: 'Two boards over the house Wi-Fi', provider, config, transport: 'wifi-lan'});
  assert.equal(chosen.ok, true);
  assert.equal(chosen.manifest.connection, 'wifi-lan');
  assert.match(provider.planCalls[0].messages[0].content, /wifi-lan/);
  assert.match(provider.planCalls[0].messages[0].content, /Wi-Fi LAN/);
  const ignored = await planProject({prompt: 'Two boards', provider, config, transport: 'wifi-lan'});   // the model answered esp-now
  assert.equal(ignored.ok, false);
  assert.ok(ignored.errors.some(e => e.rule === 'connection'));
});

test('planProject reports a manifest the platform cannot build instead of creating anything', async () => {
  const provider = fakeProvider([], {plans: [manifest({connection: 'wifi'})]});
  const result = await planProject({prompt: 'Two boards over Wi-Fi', provider, config});
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.rule === 'connection'));
  assert.equal(result.manifest.connection, 'wifi', 'the refused manifest is returned for the user to see');
  await assert.rejects(planProject({prompt: 'x', provider: {name: 'old', model: 'm', generate: async () => ({})}, config}), /plan/);
});
