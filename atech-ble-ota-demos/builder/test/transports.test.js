'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {TRANSPORTS, transportIds, transportById, firmwareIdFor, describeTransportsForPlanner, publicTransports} = require('../lib/transports');
const {FIRMWARE_TRANSPORTS} = require('../lib/workspace');

test('the registry names what boards can connect with, and nothing else', () => {
  assert.deepEqual(transportIds(), ['esp-now', 'wifi-lan', 'ble']);
  assert.equal(TRANSPORTS['esp-now'].name, 'ESP-NOW');
  assert.equal(TRANSPORTS['esp-now'].requiresWifi, false);
  assert.equal(TRANSPORTS['wifi-lan'].name, 'Wi-Fi LAN');
  assert.equal(TRANSPORTS['wifi-lan'].requiresWifi, true);
  assert.equal(TRANSPORTS.ble.name, 'Bluetooth LE');
  assert.equal(TRANSPORTS.ble.requiresWifi, false);
  assert.equal(TRANSPORTS.ble.maxBoards, 3, 'the NimBLE host keeps three connections and one stays free for the dashboard');
  assert.ok(TRANSPORTS.ble.requirements.some(r => /three boards/.test(r)));
  for (const id of transportIds()) {
    const t = transportById(id);
    assert.equal(t.id, id);
    assert.equal(t.maxBoards, id === 'ble' ? 3 : 4);
    assert.equal(t.pairing, 'discovery');
    assert.ok(Array.isArray(t.requirements) && t.requirements.length >= 1);
    assert.ok(t.summary.length > 10 && t.whenToUse.length > 10);
  }
  assert.equal(transportById('matter'), null);
});

test('firmware ids agree with the build header table', () => {
  assert.equal(firmwareIdFor('esp-now'), 'espnow');
  assert.equal(firmwareIdFor('wifi-lan'), 'wifi');
  assert.equal(firmwareIdFor('ble'), 'ble');
  assert.equal(firmwareIdFor('matter'), null);
  for (const [id, firmwareId] of Object.entries(FIRMWARE_TRANSPORTS)) assert.equal(firmwareIdFor(id), firmwareId, `${id} maps the same in both tables`);
  assert.deepEqual(Object.keys(FIRMWARE_TRANSPORTS).sort(), transportIds().sort());
});

test('the planner text and the public listing describe both transports without functions', () => {
  const text = describeTransportsForPlanner();
  assert.match(text, /esp-now/);
  assert.match(text, /wifi-lan/);
  assert.match(text, /same Wi-Fi network/);
  assert.match(text, /`ble`/);
  assert.match(text, /Bluetooth/);
  assert.doesNotMatch(text, /—/);
  const listed = publicTransports();
  assert.equal(listed.length, 3);
  assert.ok(listed.every(t => Object.values(t).every(v => typeof v !== 'function')));
  assert.deepEqual(Object.keys(listed[0]).sort(), ['id', 'maxBoards', 'name', 'pairing', 'requirements', 'requiresWifi', 'summary', 'whenToUse']);
});
