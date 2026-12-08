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

test('anything but ESP-NOW is refused as the connection', () => {
  for (const connection of ['wifi', 'ble', 'matter', 'mesh', 'other', '']) {
    assert.ok(rules(manifest({connection})).includes('connection'), connection);
  }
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
  assert.match(system, /1, 2, 4/);           // the GPIO policy
  assert.match(system, /16/);                // the key limit
  assert.match(system, /unsupported/);
  assert.doesNotMatch(system, /\{\{[A-Z_]+\}\}/);
  assert.match(messages[0].content, /Pressing the button on Board A/);
  assert.doesNotMatch(buildPlannerPrompt({config}), /—/);
  assert.equal(buildPlannerMessages({prompt: 'x'})[0].role, 'user');
});

test('planProject reports a manifest the platform cannot build instead of creating anything', async () => {
  const provider = fakeProvider([], {plans: [manifest({connection: 'wifi'})]});
  const result = await planProject({prompt: 'Two boards over Wi-Fi', provider, config});
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.rule === 'connection'));
  assert.equal(result.manifest.connection, 'wifi', 'the refused manifest is returned for the user to see');
  await assert.rejects(planProject({prompt: 'x', provider: {name: 'old', model: 'm', generate: async () => ({})}, config}), /plan/);
});
