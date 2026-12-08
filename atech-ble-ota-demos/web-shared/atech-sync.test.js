'use strict';

// The sync status normalizer every dashboard source goes through: the board's full JSON, the LAN
// identity and the compact cloud report must all yield one shape, now including the project a
// role image reports and the role of each peer.
const assert = require('node:assert/strict');
const {normalizeStatus} = require('./atech-sync.js');

const full = normalizeStatus({
  id: 'ATECH-A1B2C3D4E5F6', paired: true, connected: true, peer: 'ATECH-A1B2C3D4E5F7', peerState: 'connected',
  peers: [{id: 'ATECH-A1B2C3D4E5F7', state: 'connected', confirmed: true, channel: 1, role: 'right'}],
  project: {id: 'A1B2C3D4E5F6', rev: 2, role: 'left', contract: 'DEADBEEF', members: 2, seen: 1, complete: true, incompatible: null},
  state: {'demo.power': {v: 'true', t: 'bool', rev: 1, by: 'ATECH-A1B2C3D4E5F6'}},
});
assert.equal(full.role, 'left');
assert.equal(full.project.rev, 2);
assert.equal(full.project.contract, 'DEADBEEF');
assert.equal(full.project.complete, true);
assert.equal(full.peers.length, 1);
assert.equal(full.peers[0].role, 'right');
assert.equal(full.peers[0].id, 'ATECH-A1B2C3D4E5F7');
assert.equal(full.value, 'true');

const compact = normalizeStatus({paired: true, connected: false, peer: 'ATECH-000000000002', peerState: 'offline', code: '',
                                 state: {'demo.power': 'false'}, project: {id: 'A1B2C3D4E5F6', rev: 1, role: 'right'}}, 'ATECH-000000000001');
assert.equal(compact.id, 'ATECH-000000000001');
assert.equal(compact.role, 'right');
assert.equal(compact.project.rev, 1);
assert.deepEqual(compact.peers, []);

const stock = normalizeStatus({paired: false, connected: false, peer: '', peerState: 'none', state: {}});
assert.equal(stock.role, '');
assert.equal(stock.project, null);
assert.deepEqual(stock.peers, []);

console.log('Atech sync status normalizer tests passed');
