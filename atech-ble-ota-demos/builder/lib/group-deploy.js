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
const {transportById, firmwareIdFor} = require('./transports');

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
      throw new Error(`The build of role "${role.role}" was built for ${job.deviceId || 'no board'}, not ${deviceId}; create a new revision after reassigning`);
    }
    const expectedTransport = revision.transport || project.transport || 'esp-now';
    const builtTransport = job.project && job.project.transport ? job.project.transport : 'esp-now';
    if (builtTransport !== expectedTransport) {
      throw new Error(`Role "${role.role}" build uses ${builtTransport}, the revision uses ${expectedTransport}; rebuild the revision`);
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
    const transport = revision.transport || project.transport || 'esp-now';
    const warnings = this.checkNetwork(steps, transport);
    const now = this.iso();
    const group = {id: crypto.randomBytes(5).toString('hex'), projectId: project.id, projectName: project.name, rev: revision.rev, transport,
                   ownerId: ownerId == null ? null : String(ownerId), state: 'queued', stage: 'Queued', steps, warnings, verification: null, failure: null, error: null,
                   abortRequested: false, createdAt: now, updatedAt: now, startedAt: null, finishedAt: null};
    this.groups.set(group.id, group);
    this.persist();
    return this.snapshot(group);
  }

  // What a transport needs of the boards before a flash. Wi-Fi LAN: every board reports a joined
  // station, and boards whose addresses are known share one /24 network; a board whose address is not
  // known (it only reports to the cloud) passes with a warning, since the network cannot be compared.
  checkNetwork(steps, transport) {
    const spec = transportById(transport);
    const warnings = [];
    if (!spec || !spec.requiresWifi) return warnings;
    const known = [];
    for (const step of steps) {
      const described = this.devices.describe(step.deviceId);
      if (!described || !described.identity) {   // paired, never probed and never reported: nothing is known about its network
        throw new Error(`${step.deviceId} (role "${step.role}") has not reported its network yet; find it in step 1 before a ${spec.name} deployment`);
      }
      const wifi = described.identity.wifi || null;
      if (!wifi || !wifi.connected) {
        throw new Error(`${step.deviceId} (role "${step.role}") is not on a Wi-Fi network; join it in step 1 before a ${spec.name} deployment`);
      }
      const ip = String(wifi.ip || '');
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) known.push({deviceId: step.deviceId, ip});
      else warnings.push(`${step.deviceId} (role "${step.role}") reports no address, so its network could not be compared with the other boards'`);
    }
    for (const other of known.slice(1)) {
      const first = known[0];
      if (first.ip.split('.').slice(0, 3).join('.') !== other.ip.split('.').slice(0, 3).join('.')) {
        throw new Error(`${first.deviceId} (${first.ip}) and ${other.deviceId} (${other.ip}) are on different networks; a ${spec.name} project needs one network`);
      }
    }
    return warnings;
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
    this.update(group, {state: 'queued', stage: 'Queued for retry', error: null, abortRequested: false, verification: null, failure: null, finishedAt: null});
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
    if (!verification.connectivity.ok) {
      this.finish(group, 'failed', `Deployed, but the boards did not pair: ${verification.connectivity.error}`, {verification, failure: 'connectivity', stage: 'Connectivity check failed'});
    } else if (!verification.application.ok) {
      this.finish(group, 'failed', `Deployed and connected, but the application check failed: ${verification.application.error}`, {verification, failure: 'application', stage: 'Application check failed'});
    } else {
      this.projects.recordActive(project.id, {rev: group.rev, groupId: group.id});
      this.finish(group, 'succeeded', null, {verification, failure: null});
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
        this.checkNetwork([step], group.transport || revision.transport || project.transport || 'esp-now');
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
    const none = error => ({paired: false, connected: false, peer: '', peers: null, project: null, link: null, lastEvent: null, lastEvents: [], state: {}, error});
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
      const project = sync.project && typeof sync.project === 'object' && sync.project.id
        ? {id: String(sync.project.id).toUpperCase(), rev: Number(sync.project.rev) || 0, role: String(sync.project.role || '')} : null;
      const toEvent = e => (e && typeof e === 'object' ? {name: String(e.name || ''), payload: String(e.payload || ''), from: String(e.from || ''), agoMs: Number(e.agoMs) || 0} : null);
      const lastEvent = toEvent(sync.lastEvent);
      // The recent events, newest first: older firmware reports only the last one.
      const lastEvents = Array.isArray(sync.lastEvents) ? sync.lastEvents.map(toEvent).filter(Boolean) : (lastEvent ? [lastEvent] : []);
      // The link's own facts, whatever the link: an address and a channel (ESP-NOW, Wi-Fi), connections and an MTU (Bluetooth).
      const link = sync.link && typeof sync.link === 'object'
        ? {kind: String(sync.link.kind || ''), ip: sync.link.ip ? String(sync.link.ip) : '', channel: Number(sync.link.channel) || 0,
           connections: Number(sync.link.connections) || 0, mtu: Number(sync.link.mtu) || 0} : null;
      return {paired: Boolean(sync.paired), connected: Boolean(sync.connected), peer: String(sync.peer || ''),
              peers: Array.isArray(sync.peers) ? sync.peers.map(p => ({id: String(p.id || ''), state: String(p.state || ''), confirmed: Boolean(p.confirmed)})) : null,
              project, link, lastEvent, lastEvents, state, error: null};
    } catch (error) { return none(error.message); }
  }

  // Whether a board's report says it runs this group's project at this revision.
  isMember(status, group) {
    return Boolean(status.project) && status.project.id === String(group.projectId).toUpperCase() && status.project.rev === group.rev;
  }

  // Why a board is not yet a connected member, in words.
  describeMissing(status, group, members, deviceId) {
    if (status.error) return status.error;
    if (!status.project) return `reports no project (a stock image), not project ${String(group.projectId).toUpperCase()} revision ${group.rev}`;
    if (status.project.id !== String(group.projectId).toUpperCase()) return `runs project ${status.project.id}, not ${String(group.projectId).toUpperCase()}`;
    if (status.project.rev !== group.rev) return `runs revision ${status.project.rev}, not ${group.rev}`;
    if (!status.paired) return 'not paired';
    if (!status.connected) return 'paired but not connected';
    if (!status.peer || status.peer === deviceId || !members.includes(status.peer)) return `peer ${status.peer || 'none'} is not a member`;
    return 'not ready';
  }

  // Connectivity: every board reports this project at this revision, paired and connected to another
  // member, within discoveryWaitMs; the relay pairs them after pairAssistAfterMs only when every board
  // is a member (a board outside the project is never pulled in). Application: one contract key from a
  // writer to a reader, and one contract event from an emitter to a receiver, each when the contract
  // has one. The two are reported apart.
  async verify(group, revision) {
    const members = group.steps.map(s => s.deviceId);
    const roleOf = Object.fromEntries(group.steps.map(s => [s.deviceId, s.role]));
    const deviceOf = Object.fromEntries(group.steps.map(s => [s.role, s.deviceId]));
    const pending = () => ({ok: false, skipped: false, error: null});
    const verification = {connectivity: {ok: false, boards: {}, error: null, ms: 0}, application: {ok: false, propagation: pending(), events: pending(), error: null},
                          assistedPairing: false, verifiedAt: null};
    if (members.length < 2) {
      verification.connectivity = {ok: true, boards: {}, error: null, ms: 0};
      verification.application = {ok: true, propagation: {ok: true, skipped: true, reason: 'a single board has no peer to talk to', key: null, from: null, to: null, ms: null, error: null},
                                  events: {ok: true, skipped: true, reason: 'a single board has no peer to talk to', name: null, from: null, to: null, ms: null, error: null}, error: null};
      verification.verifiedAt = this.iso();
      return verification;
    }
    const started = this.now();
    for (;;) {
      if (group.abortRequested) { verification.connectivity.error = 'Aborted'; return verification; }
      const boards = {};
      const missing = [];
      let allMembers = true;
      for (const deviceId of members) {
        const status = await this.syncStatus(deviceId);
        const member = this.isMember(status, group);
        if (!member) allMembers = false;
        const peerIsMember = Boolean(status.peer) && status.peer !== deviceId && members.includes(status.peer);
        const expectedLink = firmwareIdFor(group.transport || 'esp-now');
        const linkOk = !status.link || !status.link.kind || !expectedLink || status.link.kind === expectedLink;
        const ok = member && linkOk && status.paired && status.connected && peerIsMember;
        boards[deviceId] = {role: roleOf[deviceId], ok, member, paired: status.paired, connected: status.connected, peer: status.peer,
                            peerRole: roleOf[status.peer] || null, peers: status.peers, project: status.project, link: status.link,
                            rev: status.project ? status.project.rev : null, error: status.error};
        if (!ok) {
          missing.push(`${deviceId} (${roleOf[deviceId]}): ${!linkOk ? `runs the ${status.link.kind} link, not ${expectedLink}` : this.describeMissing(status, group, members, deviceId)}`);
        }
      }
      const elapsed = this.now() - started;
      verification.connectivity = {ok: missing.length === 0, boards, error: null, ms: elapsed};
      this.update(group, {verification: clone(verification), stage: missing.length ? `Waiting for the boards to pair (${Math.round(elapsed / 1000)} s)` : 'Boards paired; checking the application'}, {persist: false});
      if (!missing.length) break;
      if (!verification.assistedPairing && allMembers && elapsed >= this.options.pairAssistAfterMs) {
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
    const propagation = await this.checkPropagation(group, revision, deviceOf);
    const events = group.abortRequested ? {ok: false, skipped: false, error: 'Aborted'} : await this.checkEvents(group, revision, deviceOf);
    const ok = (propagation.ok || propagation.skipped) && (events.ok || events.skipped);
    verification.application = {ok, propagation, events, error: ok ? null : (propagation.error || events.error)};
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

  // One contract event from an emitting role to a receiving role: sent through the relay with a fresh
  // payload, awaited in the receiver's lastEvent report.
  async checkEvents(group, revision, deviceOf) {
    const events = revision.contract && Array.isArray(revision.contract.events) ? revision.contract.events : [];
    let pick = null;
    for (const event of events) {
      const from = (event.from || []).find(r => deviceOf[r]);
      const to = (event.to || []).find(r => deviceOf[r] && r !== from);
      if (from && to) { pick = {event, from, to}; break; }
    }
    const base = {ok: false, skipped: false, name: pick ? pick.event.name : null, from: pick ? pick.from : null, to: pick ? pick.to : null, ms: null, payload: null, error: null};
    if (!pick) return {...base, ok: true, skipped: true, reason: 'the contract has no event sent by one role and received by another'};
    const emitter = deviceOf[pick.from];
    const receiver = deviceOf[pick.to];
    const payload = `verify-${Date.now() % 100000}`;
    const started = this.now();
    const sent = await this.devices.sync(emitter, `op=event&name=${encodeURIComponent(pick.event.name)}&payload=${encodeURIComponent(payload)}`);
    if (!sent || !sent.ok) return {...base, payload, error: `${emitter} refused to send ${pick.event.name}${sent && sent.error ? ` (${sent.error})` : ''}`};
    while (this.now() - started < this.options.propagationTimeoutMs) {
      if (group.abortRequested) return {...base, payload, error: 'Aborted'};
      const status = await this.syncStatus(receiver);
      if (status.lastEvents.some(e => e.name === pick.event.name && e.payload === payload)) return {...base, ok: true, payload, ms: this.now() - started};
      await this.deps.delay(this.options.pollMs);
    }
    return {...base, payload, ms: this.now() - started, error: `${receiver} did not report event ${pick.event.name} from ${pick.from} within ${this.options.propagationTimeoutMs} ms`};
  }
}

function groupFinished(group) { return FINISHED.includes(group.state); }

module.exports = {GroupDeploymentStore, STATES, FINISHED, groupFinished, DEFAULTS};
