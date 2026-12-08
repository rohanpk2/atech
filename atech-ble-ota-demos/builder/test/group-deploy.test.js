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
    assert.equal(done.verification.propagation.ok, true, JSON.stringify(done.verification.propagation));
    assert.equal(done.verification.propagation.key, 'demo.power');
    assert.equal(done.verification.propagation.from, 'left');
    assert.equal(done.verification.propagation.to, 'right');
    assert.ok(done.verification.propagation.ms >= 0);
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

test('create refuses a reassigned role, an unassigned role, an unready build, a foreign owner and a running sibling', async () => {
  const f = await bootGroupFixture();
  try {
    f.projects.assign(f.project.id, 'left', 'ATECH-000000000009');
    assert.throws(() => f.groups.create({projectId: f.project.id, rev: 1, ownerId: 'alice'}), /built for ATECH-A1B2C3D4E5F6[^;]*; rebuild/);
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
