'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {GroupDeploymentStore} = require('../lib/group-deploy');
const {bootGroupFixture, A, B, fastDelay} = require('./group-fixture');

test('a two-board project deploys role by role over the LAN, pairs the boards and verifies that state flows', async () => {
  const f = await bootGroupFixture();
  try {
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    assert.equal(group.state, 'queued');
    assert.deepEqual(group.steps.map(s => [s.role, s.deviceId, s.state]), [['left', A, 'queued'], ['right', B, 'queued']]);
    const states = [];
    const unsubscribe = f.groups.subscribe(group.id, snapshot => states.push(snapshot.state));
    const done = await f.groups.run(group.id);
    unsubscribe();
    assert.equal(done.state, 'succeeded', JSON.stringify(done.steps.map(s => s.error)) + ' ' + JSON.stringify(done.verification));
    assert.ok(states.includes('deploying') && states.includes('verifying'), states.join(','));
    for (const step of done.steps) {
      assert.equal(step.state, 'succeeded', step.error);
      assert.equal(step.transport, 'lan');
      assert.equal(step.identityVerified, true);
      assert.equal(step.attempts, 1);
      assert.ok(step.deploymentId);
      assert.equal(f.deployments.get(step.deploymentId).state, 'verified');
    }
    assert.ok(done.steps[0].finishedAt <= done.steps[1].startedAt, 'the boards are flashed one after the other');
    assert.equal(done.verification.connectivity.ok, true, JSON.stringify(done.verification));
    assert.equal(done.verification.connectivity.boards[A].paired, true);
    assert.equal(done.verification.connectivity.boards[A].peer, B);
    assert.equal(done.verification.assistedPairing, true, 'simulated boards do not discover each other: the relay pairs them');
    assert.equal(done.verification.connectivity.boards[A].project.rev, 1, 'each board reports the project it runs');
    const application = done.verification.application;
    assert.equal(application.ok, true, JSON.stringify(application));
    assert.equal(application.propagation.ok, true, JSON.stringify(application.propagation));
    assert.equal(application.propagation.key, 'demo.power');
    assert.equal(application.propagation.from, 'left');
    assert.equal(application.propagation.to, 'right');
    assert.ok(application.propagation.ms >= 0);
    assert.equal(application.events.ok, true, JSON.stringify(application.events));
    assert.equal(application.events.name, 'button.pressed');
    assert.equal(application.events.from, 'left');
    assert.equal(application.events.to, 'right');
    assert.equal(done.failure, null);
    assert.equal(f.devA.state.build, f.jobA.buildId, 'A runs the left build');
    assert.equal(f.devB.state.build, f.jobB.buildId, 'B runs the right build');
    const project = f.projects.get(f.project.id);
    assert.equal(project.active.rev, 1);
    assert.equal(project.active.groupId, group.id);
    assert.equal(project.mixed, false);
    assert.equal(f.groups.list({projectId: f.project.id}).length, 1);
    assert.equal(f.groups.list({projectId: f.project.id, ownerId: 'bob'}).length, 0, 'scoped to the owner');
    const reloaded = new GroupDeploymentStore({config: f.config, projects: f.projects, jobs: f.jobs, devices: f.devices, deployments: f.deployments, deps: {delay: fastDelay}});
    assert.equal(reloaded.get(group.id).state, 'succeeded', 'group deployments persist');
    const key = f.projects.lookup(f.project.id).groupKey;
    assert.ok(f.logs.length > 0, 'the orchestrator logged its run');
    assert.ok(f.logs.every(line => !line.includes(key)), 'no log line carries the group key');
    assert.ok(!JSON.stringify(done).includes(key), 'no group snapshot carries the group key');
  } finally { await f.stop(); }
});

const EVENTS_ONLY = {keys: [], events: [{name: 'button.pressed', description: 'a short press', from: ['left'], to: ['right']}]};

test('an events-only contract is verified through its event, and connectivity is reported apart from the application', async () => {
  const f = await bootGroupFixture({contract: EVENTS_ONLY});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.verification));
    assert.equal(done.verification.connectivity.ok, true);
    assert.equal(done.verification.application.ok, true);
    assert.equal(done.verification.application.propagation.skipped, true, 'no key to propagate');
    assert.equal(done.verification.application.events.ok, true);
    assert.equal(done.verification.application.events.name, 'button.pressed');
    assert.ok(done.verification.application.events.ms >= 0);
  } finally { await f.stop(); }
});

test('a receiver that never reports the event fails the application check while connectivity stays ok', async () => {
  const f = await bootGroupFixture({contract: EVENTS_ONLY, syncB: {dropEvents: true}});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'failed');
    assert.equal(done.failure, 'application');
    assert.equal(done.verification.connectivity.ok, true, 'the boards are paired and connected');
    assert.equal(done.verification.application.ok, false);
    assert.equal(done.verification.application.events.ok, false);
    assert.match(done.verification.application.events.error, /button\.pressed/);
    assert.match(done.error, /button\.pressed/);
  } finally { await f.stop(); }
});

test('a board whose image carries no project is never assisted into the pairing and fails connectivity by name', async () => {
  const f = await bootGroupFixture({imageProject: {right: null}, groupOptions: {discoveryWaitMs: 600}});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'failed');
    assert.equal(done.failure, 'connectivity');
    assert.equal(done.verification.assistedPairing, false, 'a board outside the project is not paired by the relay');
    assert.ok(!f.devA.state.events.some(line => /sync code/.test(line)), 'no pairing code was issued');
    assert.match(done.verification.connectivity.error, new RegExp(`${B}.*no project`));
    assert.equal(done.verification.connectivity.boards[B].project, null);
  } finally { await f.stop(); }
});

test('a board running another revision of the project is named by the connectivity check', async () => {
  const f = await bootGroupFixture({imageProject: {right: {id: null, rev: 2, role: 'right'}}, groupOptions: {discoveryWaitMs: 600}});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'failed');
    assert.equal(done.failure, 'connectivity');
    assert.match(done.verification.connectivity.error, /runs revision 2, not 1/);
    assert.equal(f.projects.get(f.project.id).active, null, 'incompatible revisions never become the active one');
  } finally { await f.stop(); }
});

test('reassigning the other role after the build is refused, and the message says what helps: a new revision', async () => {
  const f = await bootGroupFixture();
  try {
    f.projects.assign(f.project.id, 'right', 'ATECH-000000000009');
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /built for ATECH-A1B2C3D4E5F7[^;]*; create a new revision/);
  } finally { await f.stop(); }
});

test('create refuses a reassigned role, an unassigned role, an unready build, a foreign owner and a running sibling', async () => {
  const f = await bootGroupFixture();
  try {
    f.projects.assign(f.project.id, 'left', 'ATECH-000000000009');
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /built for ATECH-A1B2C3D4E5F6[^;]*; create a new revision/);
    f.projects.assign(f.project.id, 'left', null);
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /"left" has no board assigned/);
    f.projects.assign(f.project.id, 'left', A);
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'bob'}), /another dashboard user/);
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 7, ownerId: 'alice'}), /revision/i);
    const raw = f.jobs.jobs.get(f.jobB.id);
    const wasState = raw.state;
    f.jobs.update(raw, {state: 'failed'});
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /"right" has no ready build/);
    f.jobs.update(raw, {state: wasState});
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    const running = f.groups.run(group.id);
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /still running/);
    assert.equal((await running).state, 'succeeded');
  } finally { await f.stop(); }
});

test('a transient refusal is retried and the step succeeds on its second attempt', async () => {
  let f;
  f = await bootGroupFixture({faultsB: {refuseBegin: 'busy right now'}, groupDelay: async ms => { f.devB.state.faults.refuseBegin = null; await fastDelay(ms); }});
  try {
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    const done = await f.groups.run(group.id);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.steps.map(s => s.error)));
    assert.equal(done.steps[1].attempts, 2);
    assert.equal(done.steps[1].state, 'succeeded');
    assert.match(done.steps[1].lastError || '', /busy right now/);
  } finally { await f.stop(); }
});

test('a step that keeps failing fails the group and skips the rest; retry resumes from the failed step', async () => {
  const f = await bootGroupFixture({faultsA: {refuseBegin: 'flash locked'}});
  try {
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    const failed = await f.groups.run(group.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.steps[0].state, 'failed');
    assert.equal(failed.steps[0].attempts, 3);
    assert.match(failed.steps[0].error, /flash locked/);
    assert.equal(failed.steps[1].state, 'skipped');
    assert.match(failed.stage, /left/);
    assert.equal(f.projects.get(f.project.id).active, null, 'nothing became active');
    f.devA.state.faults.refuseBegin = null;
    const retried = await f.groups.retry(group.id);
    assert.equal(retried.state, 'succeeded', JSON.stringify(retried.steps.map(s => s.error)));
    assert.equal(retried.steps[0].state, 'succeeded');
    assert.equal(retried.steps[1].state, 'succeeded');
    assert.equal(retried.verification.connectivity.ok, true);
    assert.equal(f.projects.get(f.project.id).active.rev, 1);
    assert.throws(() => f.groups.retry(group.id), /nothing to retry/);
  } finally { await f.stop(); }
});

test('a partial success leaves the project mixed until the rest is deployed', async () => {
  const f = await bootGroupFixture({faultsB: {refuseBegin: 'flash locked'}});
  try {
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    const failed = await f.groups.run(group.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.steps[0].state, 'succeeded');
    assert.equal(failed.steps[1].state, 'failed');
    assert.equal(f.projects.get(f.project.id).mixed, true, 'one board runs the new revision, the other does not');
    f.devB.state.faults.refuseBegin = null;
    const retried = await f.groups.retry(group.id);
    assert.equal(retried.state, 'succeeded');
    assert.equal(retried.steps[0].attempts, 1, 'the board that succeeded is not flashed again');
    assert.equal(f.projects.get(f.project.id).mixed, false);
  } finally { await f.stop(); }
});

test('a group left running by a backend restart is marked interrupted and can be retried', async () => {
  const f = await bootGroupFixture();
  try {
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    await f.groups.run(group.id);
    const file = path.join(f.config.buildsDir, 'group-deployments.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    const record = stored.groups.find(g => g.id === group.id);
    record.state = 'deploying';
    record.steps[1].state = 'deploying';
    fs.writeFileSync(file, JSON.stringify(stored));
    const reloaded = new GroupDeploymentStore({config: f.config, projects: f.projects, jobs: f.jobs, devices: f.devices, deployments: f.deployments, deps: {delay: fastDelay}});
    const seen = reloaded.get(group.id);
    assert.equal(seen.state, 'interrupted');
    assert.equal(seen.steps[1].state, 'interrupted');
    assert.match(seen.stage, /restart/i);
    const retried = await reloaded.retry(group.id);
    assert.equal(retried.state, 'succeeded', JSON.stringify(retried.steps.map(s => s.error)));
    assert.equal(retried.steps[0].state, 'succeeded');
  } finally { await f.stop(); }
});

test('abort cancels a running group', async () => {
  const f = await bootGroupFixture({faultsA: {slowChunkMs: 40}});
  try {
    const group = f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'});
    const run = f.groups.run(group.id);
    await new Promise(resolve => setTimeout(resolve, 60));
    const aborted = f.groups.abort(group.id);
    assert.ok(aborted.abortRequested);
    const done = await run;
    assert.equal(done.state, 'cancelled');
    assert.ok(done.steps.every(s => s.state !== 'succeeded' || s.role === 'left'), JSON.stringify(done.steps.map(s => [s.role, s.state])));
    assert.equal(done.steps[1].state, 'cancelled');
    assert.equal(f.projects.get(f.project.id).active, null);
  } finally { await f.stop(); }
});

test('a Wi-Fi LAN project deploys and verifies over the boards\' network, loss and all', async () => {
  // Loss means retries: the pairing request repeats every second, so the windows are generous here.
  const f = await bootGroupFixture({transport: 'wifi-lan', busOptions: {lossRate: 0.1, reorderMs: 4}, groupOptions: {discoveryWaitMs: 10000, propagationTimeoutMs: 10000}});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.verification) + ' ' + JSON.stringify(done.steps.map(s => s.error)));
    assert.equal(done.transport, 'wifi-lan');
    assert.equal(done.verification.connectivity.boards[A].link.kind, 'wifi');
    assert.equal(done.verification.connectivity.boards[B].link.kind, 'wifi');
    assert.deepEqual(done.warnings, []);
    assert.equal(f.devA.state.transport, 'wifi', 'the image told the board which link to use');
  } finally { await f.stop(); }
});

test('a Wi-Fi LAN project refuses a board that is not on a Wi-Fi network before any flash', async () => {
  const f = await bootGroupFixture({transport: 'wifi-lan', faultsB: {wifiDown: true}});
  try {
    await f.devices.refresh();
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), new RegExp(`${B}.*not on a Wi-Fi network`));
    assert.equal(f.devB.state.build, 'stock', 'nothing was flashed');
  } finally { await f.stop(); }
});

// V5 Phase 0: a paired board that was never probed has no identity at all; that is not "off Wi-Fi".
test('a Wi-Fi LAN project tells the user to find a board that has not reported its network yet', async () => {
  const f = await bootGroupFixture({transport: 'wifi-lan'});
  try {
    f.devices.live.delete(f.B);   // paired, never probed since the backend started
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /ATECH-A1B2C3D4E5F7 \(role "right"\) has not reported its network yet; find it in step 1/);
  } finally { await f.stop(); }
});

test('a Wi-Fi LAN project refuses boards on different networks, and warns when a network cannot be compared', async () => {
  const apart = await bootGroupFixture({transport: 'wifi-lan', faultsB: {reportIp: '10.0.1.5'}});
  try {
    await apart.devices.refresh();
    assert.throws(() => apart.groups.create({projectId: apart.project.id, rev: 1, ownerId: 'alice'}), /different networks/);
  } finally { await apart.stop(); }
  const unknown = await bootGroupFixture({transport: 'wifi-lan', faultsB: {reportIp: ''}});
  try {
    await unknown.devices.refresh();
    const group = unknown.groups.create({projectId: unknown.project.id, rev: 1, ownerId: 'alice'});
    assert.equal(group.warnings.length, 1);
    assert.match(group.warnings[0], new RegExp(`${B}.*network could not be compared`));
  } finally { await unknown.stop(); }
});

test('a role build made for another transport than the revision is refused with the rebuild message', async () => {
  const f = await bootGroupFixture({transport: 'wifi-lan', jobTransport: {right: 'esp-now'}});
  try {
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /"right".*uses esp-now, the revision uses wifi-lan; rebuild/);
  } finally { await f.stop(); }
});

test('a Bluetooth LE project deploys, pairs by discovery and verifies with no network warning', async () => {
  const f = await bootGroupFixture({transport: 'ble'});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.verification) + ' ' + JSON.stringify(done.steps.map(s => s.error)));
    assert.equal(done.transport, 'ble');
    assert.deepEqual(done.warnings, [], 'Bluetooth needs no network, so nothing to warn about');
    for (const id of [A, B]) {
      const link = done.verification.connectivity.boards[id].link;
      assert.equal(link.kind, 'ble');
      assert.ok(link.connections >= 1, 'the board reports its peer connection');
      assert.equal(link.mtu, 247);
    }
    assert.equal(f.devA.state.transport, 'ble', 'the image told the board which link to use');
  } finally { await f.stop(); }
});

test('a Bluetooth LE project refuses a role build made for the Wi-Fi link', async () => {
  const f = await bootGroupFixture({transport: 'ble', jobTransport: {right: 'wifi-lan'}});
  try {
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /"right".*uses wifi-lan, the revision uses ble; rebuild/);
  } finally { await f.stop(); }
});

test('an ESP-NOW project is unchanged: its boards report the espnow link', async () => {
  const f = await bootGroupFixture();
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.transport, 'esp-now');
    assert.equal(done.verification.connectivity.boards[A].link.kind, 'espnow');
  } finally { await f.stop(); }
});

// Review finding: the event check keyed on one lastEvent slot, which an application that emits a
// contract event every few milliseconds overwrote before the next poll.
test('a chattering emitter does not hide the verification event', async () => {
  const f = await bootGroupFixture({contract: EVENTS_ONLY, syncA: {chatter: {name: 'button.pressed', payload: 'reading', everyMs: 5}}});
  try {
    const done = await f.groups.run(f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}).id);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.verification && done.verification.application));
    assert.equal(done.verification.application.events.ok, true);
    assert.ok(f.devB.state.sync.status().lastEvents.length >= 2, 'the board remembers more than the last event');
  } finally { await f.stop(); }
});
