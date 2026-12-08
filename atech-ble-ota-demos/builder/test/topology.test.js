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

// Geometry: labels never sit under a node, nodes never overlap, one board is centred, long roles are cut.
function mesh(roles) {
  const m = manifest();
  m.boards = roles.map(role => ({role, demo: 1, description: role, hardware: []}));
  m.contract = {keys: [], events: []};
  for (const a of roles) for (const b of roles) if (a !== b) m.contract.events.push({name: `${a}.to.${b}`, from: [a], to: [b]});
  return m;
}
const inside = (x, y, node, w, h, margin = 4) => x > node.x - w / 2 - margin && x < node.x + w / 2 + margin && y > node.y - h / 2 - margin && y < node.y + h / 2 + margin;

test('with two, three and four boards no arrow label and no transport label sits under a node, and nodes never overlap', () => {
  for (const roles of [['left', 'right'], ['hub', 'left', 'right'], ['north', 'east', 'south', 'west']]) {
    const m = topologyModel(mesh(roles));
    assert.equal(m.arrows.length, roles.length * (roles.length - 1), `${roles.length} boards: every ordered pair has an arrow`);
    for (const arrow of m.arrows) {
      for (const node of m.nodes) assert.ok(!inside(arrow.lx, arrow.ly, node, m.nodeWidth, m.nodeHeight), `${roles.length} boards: label ${arrow.labels[0]} at (${arrow.lx},${arrow.ly}) is under ${node.role}`);
    }
    for (const node of m.nodes) assert.ok(!inside(m.transportLabel.x, m.transportLabel.y, node, m.nodeWidth, m.nodeHeight), `${roles.length} boards: the transport label is under ${node.role}`);
    for (let i = 0; i < m.nodes.length; i++) for (let j = i + 1; j < m.nodes.length; j++) {
      const a = m.nodes[i], b = m.nodes[j];
      assert.ok(Math.abs(a.x - b.x) >= m.nodeWidth + 20 || Math.abs(a.y - b.y) >= m.nodeHeight + 20, `${roles.length} boards: ${a.role} and ${b.role} overlap`);
    }
    for (const node of m.nodes) assert.ok(node.x - m.nodeWidth / 2 >= 0 && node.x + m.nodeWidth / 2 <= m.width && node.y - m.nodeHeight / 2 >= 0 && node.y + m.nodeHeight / 2 <= m.height, 'nodes stay inside the drawing');
  }
});

test('one board is centred and a long role is cut to fit its node', () => {
  const one = manifest();
  one.boards = [{role: 'thermostat-controller-x', demo: 1, description: 'x', hardware: []}];
  const m = topologyModel(one);
  assert.equal(m.nodes[0].x, 320);
  assert.ok(m.nodes[0].label.length <= 19 && m.nodes[0].label.endsWith('...'), m.nodes[0].label);
  assert.equal(m.nodes[0].role, 'thermostat-controller-x', 'the role itself is untouched');
});
