'use strict';

// The topology model behind the plan drawing (web-shared/atech-projects.js topologyModel): a pure
// function from a manifest, the assignments and the board names to nodes, links and labelled arrows.
const test = require('node:test');
const assert = require('node:assert/strict');
const {topologyModel} = require('../../web-shared/atech-projects.js');

function manifest() {
  return {name: 'Doorbell', summary: 'A button board rings a light board over ESP-NOW.', connection: 'esp-now',
          boards: [{role: 'left', demo: 1, description: 'the button board', hardware: ['boot-button', 'onboard-led'], prompt: 'p1'},
                   {role: 'right', demo: 1, description: 'the light board', hardware: ['onboard-led'], prompt: 'p2'}],
          contract: {keys: [{key: 'demo.power', type: 'bool', description: 'the light', writers: ['left'], readers: ['right']}],
                     events: [{name: 'button.pressed', description: 'a short press', from: ['left'], to: ['right']}]},
          unsupported: []};
}

test('two boards sit left and right with one link and one labelled arrow per direction used', () => {
  const m = topologyModel(manifest());
  assert.equal(m.width, 640);
  assert.equal(m.height, 200);
  assert.deepEqual(m.nodes.map(n => [n.role, n.x, n.y, n.sub]), [['left', 120, 100, 'Demo 1'], ['right', 520, 100, 'Demo 1']]);
  assert.equal(m.links.length, 1);
  assert.deepEqual(m.arrows.map(a => [a.from, a.to, a.labels]), [['left', 'right', ['demo.power', 'button.pressed']]]);
  assert.ok(m.arrows[0].x1 < m.arrows[0].x2, 'the arrow points from left to right');
  assert.equal(m.transport, 'ESP-NOW');
  assert.equal(m.description, 'Topology: left and right over ESP-NOW; demo.power and button.pressed travel from left to right');
});

test('both directions are drawn apart; several writers and readers make one arrow per directed pair, keys before events', () => {
  const two = manifest();
  two.contract.keys.push({key: 'ack', type: 'bool', writers: ['right', 'left'], readers: ['left', 'right']});
  const m = topologyModel(two);
  assert.deepEqual(m.arrows.map(a => [a.from, a.to, a.labels]), [['left', 'right', ['demo.power', 'ack', 'button.pressed']], ['right', 'left', ['ack']]]);
  assert.notEqual(m.arrows[0].y1, m.arrows[1].y1, 'opposite arrows are offset from the centre line');
  assert.match(m.description, /ack travels from right to left/);
});

test('three boards form a ring with three links, the assigned boards named under their roles', () => {
  const three = manifest();
  three.boards.push({role: 'hub', demo: 1, description: 'x', hardware: []});
  three.connection = 'ble';
  const m = topologyModel(three, {left: 'ATECH-1', hub: 'ATECH-2'}, {'ATECH-1': 'Board A'});
  assert.equal(m.nodes.length, 3);
  assert.equal(m.links.length, 3);
  assert.equal(m.height, 300);
  assert.deepEqual(m.nodes.map(n => n.sub), ['Board A', 'Demo 1', 'ATECH-2']);
  assert.equal(m.transport, 'Bluetooth LE');
  assert.match(m.description, /left, right and hub over Bluetooth LE/);
});

test('a plan whose boards share nothing has no arrows and says so', () => {
  const bare = manifest();
  bare.contract = {keys: [], events: []};
  const m = topologyModel(bare, {}, {}, 'Wi-Fi LAN');
  assert.deepEqual(m.arrows, []);
  assert.equal(m.description, 'Topology: left and right over Wi-Fi LAN; nothing travels between them');
});
