'use strict';

// Group deployments: one revision of a multi-board project flashed onto every board of the project,
// role by role, then verified as a working system. Each step verifies the board's identity, runs
// the existing LAN (or cloud) deployment for that role's build with up to `attempts` tries, and a
// failed step stops the group (the rest is `skipped`; `retry` resumes from the failure). After the
// last step the boards must report each other as paired and connected; when they have not paired by
// themselves after `pairAssistAfterMs` the orchestrator pairs them through the sync relay (which is
// also how simulated boards, which have no radio discovery, get paired). Then one contract key written
// by one role and read by another is set on the writer and awaited on the reader. Groups persist in
// <buildsDir>/group-deployments.json; a group left running by a backend restart becomes `interrupted`.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {loadConfig} = require('./config');
const {DEFAULT_PORT} = require('./devices');

const DEFAULTS = Object.freeze({stepTimeoutMs: 300000, discoveryWaitMs: 60000, pairAssistAfterMs: 20000, propagationTimeoutMs: 15000, pollMs: 250,
                                attempts: 3, retryDelaysMs: [2000, 5000], keep: 50});
const STATES = ['queued', 'deploying', 'verifying', 'succeeded', 'failed', 'cancelled', 'interrupted'];
const RUNNING = ['queued', 'deploying', 'verifying'];
const FINISHED = ['succeeded', 'failed', 'cancelled', 'interrupted'];
const REDEPLOY = ['failed', 'skipped', 'interrupted', 'cancelled'];
const CLOUD_FINAL = ['succeeded', 'failed', 'cancelled'];

const clone = value => JSON.parse(JSON.stringify(value));

// The value a propagation check writes: a change the reader can be seen to receive.
function nextValue(type, current) {
  switch (type) {
    case 'bool': return current === 'true' ? 'false' : 'true';
    case 'int': return String((parseInt(current, 10) || 0) + 1);
    case 'float': return String(Math.round(((parseFloat(current) || 0) + 0.5) * 100) / 100);
    case 'json': return JSON.stringify({verify: Date.now() % 100000});
    default: return `verify-${Date.now() % 100000}`;
  }
}

class GroupDeploymentStore {
  constructor({config = loadConfig(), projects, jobs, devices, deployments, cloudDeployments = null, cloud = null, now = Date.now,
               log = () => {}, deps = {}} = {}) {
    this.config = config;
    this.options = {...DEFAULTS, ...(config.group || {})};
    this.projects = projects;
    this.jobs = jobs;
    this.devices = devices;
    this.deployments = deployments;
    this.cloudDeployments = cloudDeployments;
    this.cloud = cloud;
    this.now = now;
    this.log = log;
    this.deps = {delay: ms => new Promise(resolve => setTimeout(resolve, ms)), ...deps};
    this.file = path.join(config.buildsDir, 'group-deployments.json');
    this.groups = new Map();
    this.subscribers = new Map();
    this.running = new Map();
    this.load();
  }

  iso(ms = this.now()) { return new Date(ms).toISOString(); }

  load() {
    let stored = null;
    try { stored = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return; }
    let changed = false;
    for (const group of stored && Array.isArray(stored.groups) ? stored.groups : []) {
      if (!group || !group.id || !Array.isArray(group.steps)) continue;
      if (RUNNING.includes(group.state)) {   // this process never ran it: whatever was in flight is gone
        group.state = 'interrupted';
        group.stage = 'Interrupted by a backend restart; retry to resume';
        group.abortRequested = false;
        group.finishedAt = this.iso();
        for (const step of group.steps) if (step.state === 'deploying') { step.state = 'interrupted'; step.stage = 'Interrupted'; }
        changed = true;
      }
      this.groups.set(group.id, group);
    }
    if (changed) this.persist();
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), {recursive: true});
    const groups = [...this.groups.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, this.options.keep);
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({groups}, null, 2), {mode: 0o600});
    fs.renameSync(tmp, this.file);
  }

  snapshot(group) { return clone(group); }

  get(id) {
    const group = this.groups.get(String(id));
    return group ? this.snapshot(group) : null;
  }

  canAccess(id, ownerId = null) {
    const group = this.groups.get(String(id));
    return !group || group.ownerId == null || ownerId == null || group.ownerId === ownerId;
  }

  list({projectId = null, ownerId = null} = {}) {
    return [...this.groups.values()]
      .filter(g => (!projectId || g.projectId === String(projectId)) && (g.ownerId == null || ownerId == null || g.ownerId === ownerId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map(g => this.snapshot(g));
  }

  subscribe(id, fn) {
    if (!this.subscribers.has(id)) this.subscribers.set(id, new Set());
    this.subscribers.get(id).add(fn);
    return () => this.subscribers.get(id)?.delete(fn);
  }

  notify(group) {
    const snapshot = this.snapshot(group);
    for (const fn of this.subscribers.get(group.id) || []) {
      try { fn(snapshot); } catch { /* a subscriber never breaks a deployment */ }
    }
  }

  // persist: false for progress mirrored from the underlying deployment (many times a second).
  update(group, patch = {}, {persist = true} = {}) {
    Object.assign(group, patch, {updatedAt: this.iso()});
    if (persist) this.persist();
    this.notify(group);
  }

  setStep(group, step, patch, options) {
    Object.assign(step, patch);
    this.update(group, {}, options);
  }

  // The preconditions of one role, checked at creation and again right before its flash: a board
  // assigned, known, paired and the caller's; a ready build bound to that very board; the demo of
  // the board matches the role's.
  stepFor(project, revision, role, ownerId) {
    const deviceId = project.assignments[role.role] || null;
    if (!deviceId) throw new Error(`Role "${role.role}" has no board assigned; assign one before deploying`);
    const jobId = revision.builds[role.role] || null;
    const job = jobId ? this.jobs.get(jobId) : null;
    if (!job || job.state !== 'ready' || !job.firmware) {
      throw new Error(`Role "${role.role}" has no ready build in revision ${revision.rev}${job ? ` (build ${job.buildId} is ${job.state})` : ''}`);
    }
    if (job.deviceId !== deviceId) {   // the image's ATECH-TARGET names another board: the board would refuse it
      throw new Error(`The build of role "${role.role}" was built for ${job.deviceId || 'no board'}, not ${deviceId}; rebuild the revision after reassigning`);
    }
    const record = this.devices.get(deviceId);
    if (!record) throw new Error(`Role "${role.role}" is assigned to ${deviceId}, which this backend does not know; find and pair it first`);
    if (!record.secret) throw new Error(`${deviceId} (role "${role.role}") is not paired; enter its OTA authorization code first`);
    if (!this.devices.canAccess(deviceId, ownerId)) throw new Error(`${deviceId} (role "${role.role}") belongs to another dashboard user`);
    if (record.demo && Number(record.demo) !== Number(role.demo)) {
      throw new Error(`Role "${role.role}" is Demo ${role.demo} but ${deviceId} runs Demo ${record.demo}`);
    }
    return {role: role.role, demo: role.demo, deviceId, jobId: job.id, buildId: job.buildId};
  }

  create({projectId, rev, ownerId = null}) {
    const project = this.projects.lookup(projectId);
    if (!this.projects.canAccess(project.id, ownerId)) throw new Error('This project belongs to another dashboard user');
    const revision = project.revisions.find(r => r.rev === Number(rev));
    if (!revision) throw new Error(`Project ${project.name} has no revision ${rev}`);
    const sibling = [...this.groups.values()].find(g => g.projectId === project.id && RUNNING.includes(g.state));
    if (sibling) throw new Error(`Group deployment ${sibling.id} of this project is still running; wait for it or abort it`);
    const view = this.projects.revision(project.id, revision.rev);
    if (view.validation && view.validation.ok === false) {
      throw new Error(`Revision ${revision.rev} fails cross-board validation: ${view.validation.problems.map(p => p.message || p).join('; ')}`);
    }
    const steps = revision.roles.map(role => {
      const checked = this.stepFor(project, revision, role, ownerId);
      return {...checked, transport: null, deploymentId: null, state: 'queued', stage: 'Queued', attempts: 0, error: null, lastError: null,
              identityVerified: false, percent: 0, startedAt: null, finishedAt: null};
    });
    const now = this.iso();
    const group = {id: crypto.randomBytes(5).toString('hex'), projectId: project.id, projectName: project.name, rev: revision.rev,
                   ownerId: ownerId == null ? null : String(ownerId), state: 'queued', stage: 'Queued', steps, verification: null, error: null,
                   abortRequested: false, createdAt: now, updatedAt: now, startedAt: null, finishedAt: null};
    this.groups.set(group.id, group);
    this.persist();
    return this.snapshot(group);
  }

  run(id) {
    const group = this.groups.get(String(id));
    if (!group) return Promise.reject(new Error(`Unknown group deployment ${id}`));
    if (this.running.has(group.id)) return this.running.get(group.id);
    const promise = this.execute(group)
      .catch(error => { this.finish(group, 'failed', `Unexpected error: ${error.message}`); })
      .then(() => { this.running.delete(group.id); return this.snapshot(group); });
    this.running.set(group.id, promise);
    return promise;
  }

  // Re-queues the steps that did not succeed (a succeeded board is not flashed again) and runs.
  retry(id) {
    const group = this.groups.get(String(id));
    if (!group) throw new Error(`Unknown group deployment ${id}`);
    if (RUNNING.includes(group.state)) throw new Error(`Group deployment ${id} is still running`);
    if (group.state === 'succeeded') throw new Error(`Group deployment ${id} succeeded; nothing to retry`);
    const sibling = [...this.groups.values()].find(g => g.projectId === group.projectId && RUNNING.includes(g.state));
    if (sibling) throw new Error(`Group deployment ${sibling.id} of this project is still running; wait for it or abort it`);
    for (const step of group.steps) {
      if (REDEPLOY.includes(step.state)) {
        Object.assign(step, {state: 'queued', stage: 'Queued', attempts: 0, error: null, deploymentId: null, transport: null,
                             identityVerified: false, percent: 0, startedAt: null, finishedAt: null});
      }
    }
    this.update(group, {state: 'queued', stage: 'Queued for retry', error: null, abortRequested: false, verification: null, finishedAt: null});
    return this.run(group.id);
  }

  abort(id) {
    const group = this.groups.get(String(id));
    if (!group) return null;
    if (FINISHED.includes(group.state)) return this.snapshot(group);
    group.abortRequested = true;
    const current = group.steps.find(s => s.state === 'deploying');
    if (current && current.deploymentId) {
      if (current.transport === 'cloud' && this.cloudDeployments) { try { this.cloudDeployments.cancel(current.deploymentId); } catch { /* already over */ } }
      else this.deployments.abort(current.deploymentId);
    }
    if (!this.running.has(group.id)) {   // queued and never started: nothing to wait for
      for (const step of group.steps) if (step.state === 'queued') { step.state = 'cancelled'; step.stage = 'Cancelled'; }
      this.finish(group, 'cancelled', 'Aborted before it started');
      return this.snapshot(group);
    }
    this.update(group, {stage: 'Abort requested; stopping safely'});
    return this.snapshot(group);
  }

  finish(group, state, error, extra = {}) {
    const stage = extra.stage || {succeeded: 'Deployed and verified', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted'}[state];
    this.update(group, {state, error, finishedAt: this.iso(), ...extra, stage});
    this.log(`group deployment ${group.id} (${group.projectName} rev ${group.rev}): ${state}${error ? ` (${error})` : ''}`);
  }

  cancelRemaining(group) {
    for (const step of group.steps) {
      if (step.state === 'queued' || step.state === 'deploying') { step.state = 'cancelled'; step.stage = 'Cancelled'; step.finishedAt = this.iso(); }
    }
    this.finish(group, 'cancelled', 'Aborted');
  }

  async execute(group) {
    const project = this.projects.lookup(group.projectId);
    const revision = project.revisions.find(r => r.rev === group.rev);
    if (!revision) throw new Error(`Project ${project.name} no longer has revision ${group.rev}`);
    this.update(group, {state: 'deploying', stage: 'Starting', startedAt: group.startedAt || this.iso(), finishedAt: null, error: null});
    for (const step of group.steps) {
      if (step.state === 'succeeded') continue;
      if (group.abortRequested) { this.cancelRemaining(group); return; }
      const ok = await this.runStep(group, step, project, revision);
      if (ok) continue;
      if (group.abortRequested) { this.cancelRemaining(group); return; }
      for (const rest of group.steps) if (rest.state === 'queued') { rest.state = 'skipped'; rest.stage = 'Skipped: an earlier role failed'; }
      this.finish(group, 'failed', `Role "${step.role}" (${step.deviceId}) failed: ${step.error}`, {stage: `Failed at role "${step.role}"`});
      return;
    }
    if (group.abortRequested) { this.cancelRemaining(group); return; }
    this.update(group, {state: 'verifying', stage: 'Verifying that the boards talk to each other'});
    const verification = await this.verify(group, revision);
    if (group.abortRequested) { this.cancelRemaining(group); return; }
    if (verification.connectivity.ok && (verification.propagation.ok || verification.propagation.skipped)) {
      this.projects.recordActive(project.id, {rev: group.rev, groupId: group.id});
      this.finish(group, 'succeeded', null, {verification});
    } else {
      const why = verification.connectivity.ok ? `state did not propagate (${verification.propagation.error})`
                                               : `the boards did not pair (${verification.connectivity.error})`;
      this.finish(group, 'failed', `Deployed, but ${why}`, {verification, stage: 'Verification failed'});
    }
  }

  async runStep(group, step, project, revision) {
    const role = revision.roles.find(r => r.role === step.role) || {role: step.role, demo: step.demo};
    this.setStep(group, step, {state: 'deploying', startedAt: this.iso(), error: null, stage: 'Checking the board'});
    this.update(group, {stage: `Flashing role "${step.role}" onto ${step.deviceId}`});
    while (step.attempts < this.options.attempts) {
      if (group.abortRequested) { this.setStep(group, step, {state: 'cancelled', stage: 'Cancelled', finishedAt: this.iso()}); return false; }
      step.attempts += 1;
      try {
        const fresh = this.stepFor(project, revision, role, group.ownerId);
        if (fresh.deviceId !== step.deviceId || fresh.jobId !== step.jobId) {
          throw new Error(`Role "${step.role}" was reassigned or rebuilt after this deployment was created; create a new one`);
        }
        const reach = await this.reach(step);
        if (!reach.identity || reach.identity.id !== step.deviceId) throw new Error(`${step.deviceId} answered as ${reach.identity ? reach.identity.id : 'nobody'}`);
        if (Number(reach.identity.demo) !== Number(step.demo)) throw new Error(`This build is for Demo ${step.demo}; ${step.deviceId} runs Demo ${reach.identity.demo}`);
        this.setStep(group, step, {identityVerified: true, transport: reach.transport, stage: `Identity verified; deploying over ${reach.transport === 'lan' ? 'Wi-Fi' : 'the cloud'}`});
        const result = reach.transport === 'lan' ? await this.flashLan(group, step) : await this.flashCloud(group, step);
        if (result.aborted) { this.setStep(group, step, {state: 'cancelled', stage: 'Cancelled', finishedAt: this.iso()}); return false; }
        if (!result.ok) throw new Error(result.error);
        this.projects.recordDeployed(project.id, step.role, {rev: group.rev, groupId: group.id, deviceId: step.deviceId, buildId: step.buildId});
        this.setStep(group, step, {state: 'succeeded', stage: 'Deployed', percent: 100, finishedAt: this.iso()});
        return true;
      } catch (error) {
        if (group.abortRequested) { this.setStep(group, step, {state: 'cancelled', stage: 'Cancelled', finishedAt: this.iso()}); return false; }
        step.lastError = error.message;
        this.log(`group deployment ${group.id}: role "${step.role}" attempt ${step.attempts} failed: ${error.message}`);
        if (step.attempts >= this.options.attempts) {
          this.setStep(group, step, {state: 'failed', stage: 'Failed', error: error.message, finishedAt: this.iso()});
          return false;
        }
        this.setStep(group, step, {stage: `Attempt ${step.attempts} failed (${error.message}); retrying`});
        const delays = this.options.retryDelaysMs;
        await this.deps.delay(delays[Math.min(step.attempts - 1, delays.length - 1)] || 0);
      }
    }
    return false;
  }

  // Where the board is: on the LAN (probed now), else reporting to the cloud, else unreachable.
  async reach(step) {
    const record = this.devices.get(step.deviceId);
    let lanError = null;
    if (record && record.host) {
      try {
        const identity = await this.devices.probe({host: record.host, port: record.port || DEFAULT_PORT, id: step.deviceId});
        return {transport: 'lan', identity};
      } catch (error) { lanError = error.message; }
    }
    try {
      const refreshed = await this.devices.refresh();
      const entry = refreshed.find(d => d.id === step.deviceId);
      if (entry && entry.identity) return {transport: 'lan', identity: entry.identity};
    } catch { /* discovery is best effort */ }
    const described = this.devices.describe(step.deviceId);
    if (described && described.cloud && described.cloud.online && this.cloudDeployments) return {transport: 'cloud', identity: described.identity};
    throw new Error(`${step.deviceId} is not reachable over Wi-Fi${lanError ? ` (${lanError})` : ''} and does not report to the cloud`);
  }

  async flashLan(group, step) {
    const created = this.deployments.create({jobId: step.jobId, deviceId: step.deviceId});
    step.deploymentId = created.id;
    const unsubscribe = this.deployments.subscribe(created.id, snapshot => {
      step.percent = snapshot.percent;
      step.stage = snapshot.stage;
      this.notify(group);
    });
    let timer = null;
    try {
      const run = this.deployments.run(created.id);
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, this.options.stepTimeoutMs, 'timeout'); timer.unref(); });
      let final = await Promise.race([run, timeout]);
      if (final === 'timeout') {
        this.deployments.abort(created.id);
        final = await run;
        return {ok: false, error: `Timed out after ${this.options.stepTimeoutMs} ms while ${final.stage}`};
      }
      if (final.state === 'verified') return {ok: true};
      if (final.state === 'aborted' && group.abortRequested) return {aborted: true};
      return {ok: false, error: final.error || `The deployment ended ${final.state}`};
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }
  }

  flashCloud(group, step) {
    const created = this.cloudDeployments.create({jobId: step.jobId, deviceId: step.deviceId, ownerId: group.ownerId});
    step.deploymentId = created.id;
    return new Promise(resolve => {
      let timer = null;
      let unsubscribe = () => {};
      const settle = snapshot => {
        clearTimeout(timer);
        unsubscribe();
        if (snapshot.state === 'succeeded') resolve({ok: true});
        else if (snapshot.state === 'cancelled' && group.abortRequested) resolve({aborted: true});
        else resolve({ok: false, error: snapshot.error || snapshot.reason || `The cloud deployment ended ${snapshot.state}`});
      };
      unsubscribe = this.cloudDeployments.subscribe(created.id, snapshot => {
        if (typeof snapshot.percent === 'number') step.percent = snapshot.percent;
        if (snapshot.stage) step.stage = snapshot.stage;
        this.notify(group);
        if (CLOUD_FINAL.includes(snapshot.state)) settle(snapshot);
      });
      timer = setTimeout(() => {
        try { this.cloudDeployments.cancel(created.id); } catch { /* already over */ }
        settle({state: 'failed', error: `Timed out after ${this.options.stepTimeoutMs} ms waiting for the board to fetch the update`});
      }, this.options.stepTimeoutMs);
      timer.unref();
      const current = this.cloudDeployments.get(created.id);
      if (current && CLOUD_FINAL.includes(current.state)) settle(current);
    });
  }

  // A board's sync report, normalized: from a live probe when it is on the LAN, else its last
  // cloud report. State values are strings whatever form the report used.
  async syncStatus(deviceId) {
    const none = error => ({paired: false, connected: false, peer: '', peers: null, rev: null, state: {}, error});
    try {
      const record = this.devices.get(deviceId);
      let sync = null;
      if (record && record.host) {
        const identity = await this.devices.probe({host: record.host, port: record.port || DEFAULT_PORT, id: deviceId});
        sync = identity && identity.sync ? identity.sync : null;
        if (!sync) return none('this image reports no board-to-board sync');
      } else {
        const described = this.devices.describe(deviceId);
        sync = described && described.identity && described.identity.sync ? described.identity.sync : null;
        if (!sync) return none('no sync report from the board');
      }
      const state = {};
      for (const [key, entry] of Object.entries(sync.state || {})) state[key] = entry && typeof entry === 'object' ? String(entry.v) : String(entry);
      const rev = sync.project && typeof sync.project === 'object' ? Number(sync.project.rev) || null : Number(sync.rev) || null;
      return {paired: Boolean(sync.paired), connected: Boolean(sync.connected), peer: String(sync.peer || ''),
              peers: Array.isArray(sync.peers) ? sync.peers.map(p => ({id: String(p.id || ''), state: String(p.state || ''), confirmed: Boolean(p.confirmed)})) : null,
              rev, state, error: null};
    } catch (error) { return none(error.message); }
  }

  // Every board paired and connected to another member (and, when it reports one, at this revision)
  // within discoveryWaitMs; the relay pairs them after pairAssistAfterMs when they have not paired by
  // themselves. Then one contract key must travel from a writer role to a reader role.
  async verify(group, revision) {
    const members = group.steps.map(s => s.deviceId);
    const roleOf = Object.fromEntries(group.steps.map(s => [s.deviceId, s.role]));
    const deviceOf = Object.fromEntries(group.steps.map(s => [s.role, s.deviceId]));
    const verification = {connectivity: {ok: false, boards: {}, error: null, ms: 0}, propagation: {ok: false, skipped: false, key: null, from: null, to: null, ms: null, error: null},
                          assistedPairing: false, verifiedAt: null};
    if (members.length < 2) {
      verification.connectivity = {ok: true, boards: {}, error: null, ms: 0};
      verification.propagation = {ok: true, skipped: true, reason: 'a single board has no peer to talk to', key: null, from: null, to: null, ms: null, error: null};
      verification.verifiedAt = this.iso();
      return verification;
    }
    const started = this.now();
    for (;;) {
      if (group.abortRequested) { verification.connectivity.error = 'Aborted'; return verification; }
      const boards = {};
      const missing = [];
      for (const deviceId of members) {
        const status = await this.syncStatus(deviceId);
        const peerIsMember = Boolean(status.peer) && status.peer !== deviceId && members.includes(status.peer);
        const revOk = status.rev == null || status.rev === group.rev;
        const ok = status.paired && status.connected && peerIsMember && revOk;
        boards[deviceId] = {role: roleOf[deviceId], ok, paired: status.paired, connected: status.connected, peer: status.peer,
                            peerRole: roleOf[status.peer] || null, peers: status.peers, rev: status.rev, error: status.error};
        if (!ok) {
          missing.push(`${deviceId} (${roleOf[deviceId]}): ${status.error ? status.error : !status.paired ? 'not paired' : !status.connected ? 'paired but not connected'
                        : !peerIsMember ? `peer ${status.peer || 'none'} is not a member` : `runs revision ${status.rev}, not ${group.rev}`}`);
        }
      }
      const elapsed = this.now() - started;
      verification.connectivity = {ok: missing.length === 0, boards, error: null, ms: elapsed};
      this.update(group, {verification: clone(verification), stage: missing.length ? `Waiting for the boards to pair (${Math.round(elapsed / 1000)} s)` : 'Boards paired; checking that state propagates'}, {persist: false});
      if (!missing.length) break;
      if (!verification.assistedPairing && elapsed >= this.options.pairAssistAfterMs) {
        verification.assistedPairing = true;
        try { await this.assistPairing(members); }
        catch (error) { verification.connectivity.assistError = error.message; this.log(`group deployment ${group.id}: assisted pairing failed: ${error.message}`); }
      }
      if (elapsed >= this.options.discoveryWaitMs) {
        verification.connectivity.error = missing.join('; ');
        return verification;
      }
      await this.deps.delay(this.options.pollMs);
    }
    verification.propagation = await this.checkPropagation(group, revision, deviceOf);
    verification.verifiedAt = this.iso();
    return verification;
  }

  // A pairing code on the first board, `pair` with it on every other one, through the sync relay.
  async assistPairing(members) {
    const [first, ...others] = members;
    const issued = await this.devices.sync(first, 'op=code');
    if (!issued || !issued.ok || !issued.code) throw new Error(`${first} did not issue a pairing code${issued && issued.error ? ` (${issued.error})` : ''}`);
    for (const other of others) {
      const paired = await this.devices.sync(other, `op=pair&code=${encodeURIComponent(issued.code)}`);
      if (!paired || !paired.ok) throw new Error(`${other} refused the pairing code${paired && paired.error ? ` (${paired.error})` : ''}`);
    }
  }

  async checkPropagation(group, revision, deviceOf) {
    const keys = revision.contract && Array.isArray(revision.contract.keys) ? revision.contract.keys : [];
    let pick = null;
    for (const key of keys) {
      const from = (key.writers || []).find(w => deviceOf[w]);
      const to = (key.readers || []).find(r => deviceOf[r] && r !== from);
      if (from && to) { pick = {key, from, to}; break; }
    }
    const base = {ok: false, skipped: false, key: pick ? pick.key.key : null, from: pick ? pick.from : null, to: pick ? pick.to : null, ms: null, value: null, error: null};
    if (!pick) return {...base, ok: true, skipped: true, reason: 'the contract has no key written by one role and read by another'};
    const writer = deviceOf[pick.from];
    const reader = deviceOf[pick.to];
    const before = await this.syncStatus(writer);
    const value = nextValue(pick.key.type, before.state[pick.key.key]);
    const started = this.now();
    const set = await this.devices.sync(writer, `op=set&key=${encodeURIComponent(pick.key.key)}&type=${encodeURIComponent(pick.key.type)}&value=${encodeURIComponent(value)}`);
    if (!set || !set.ok) return {...base, value, error: `${writer} refused to set ${pick.key.key}${set && set.error ? ` (${set.error})` : ''}`};
    while (this.now() - started < this.options.propagationTimeoutMs) {
      if (group.abortRequested) return {...base, value, error: 'Aborted'};
      const status = await this.syncStatus(reader);
      if (status.state[pick.key.key] === value) return {...base, ok: true, value, ms: this.now() - started};
      await this.deps.delay(this.options.pollMs);
    }
    return {...base, value, ms: this.now() - started, error: `${reader} did not see ${pick.key.key}=${value} within ${this.options.propagationTimeoutMs} ms`};
  }
}

function groupFinished(group) { return FINISHED.includes(group.state); }

module.exports = {GroupDeploymentStore, STATES, FINISHED, groupFinished, DEFAULTS};
