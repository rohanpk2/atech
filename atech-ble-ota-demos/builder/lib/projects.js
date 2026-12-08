'use strict';

// Multi-board projects: the parent record above build jobs. A project names its board roles (each a
// demo image plus a description), the typed communication contract between them, the board each
// role is assigned to, and a list of revisions. A revision is one brief (and optional per-role
// prompts) built into one firmware per role; the role's job record is that role's artifact. Every
// project lives in <buildsDir>/projects/<id>/project.json.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {loadConfig} = require('./config');
const {ROLE_PATTERN, LIMITS, normalizeContract, validateContract, crossBoardReport} = require('./contracts');
const {validateManifest} = require('./planner');
const {transportById, transportIds} = require('./transports');
const {DEVICE_ID} = require('./devices');

const MAX_NAME = 80;
const MAX_PROMPT = 4000;
const MAX_DESCRIPTION = 400;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// What callers and the API see: everything but the group key, plus what runs on the boards:
// `active` (the revision a group deployment last put on every board), `deployed` (per role, what
// its board last received) and `mixed` (boards of this project run different revisions, or some
// have a revision and others have none).
function publicProject(project) {
  const copy = clone(project);
  delete copy.groupKey;
  copy.active = project.active || null;
  copy.deployed = project.deployed || {};
  copy.mixed = mixedOf(project);
  return copy;
}

function mixedOf(project) {
  const entries = Object.values(project.deployed || {});
  if (!entries.length) return false;
  return new Set(entries.map(e => e.rev)).size > 1 || entries.length < project.roles.length;
}

// The first 8 hex digits of SHA-256 over the canonical contract: the firmware's contract version.
function contractHashOf(contract) {
  return crypto.createHash('sha256').update(JSON.stringify(normalizeContract(contract))).digest('hex').slice(0, 8).toUpperCase();
}

function newGroupKey() {
  return crypto.randomBytes(16).toString('hex');
}

class ProjectStore {
  // jobs: the JobStore revisions build through; devices: the registry assignments are checked against.
  constructor({config = loadConfig(), jobs = null, devices = null} = {}) {
    this.config = config;
    this.jobs = jobs;
    this.devices = devices;
    this.dir = path.join(config.buildsDir, 'projects');
    this.projects = new Map();
    fs.mkdirSync(this.dir, {recursive: true});
    this.load();
  }

  load() {
    for (const id of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, id, 'project.json');
      if (!fs.existsSync(file)) continue;
      try {
        const project = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!project || project.id !== id) continue;
        this.projects.set(id, project);
        let upgraded = false;
        if (!/^[0-9a-f]{32}$/.test(String(project.groupKey || ''))) {   // a project from before group keys existed
          project.groupKey = newGroupKey();
          upgraded = true;
        }
        if (!transportById(project.transport)) { project.transport = 'esp-now'; upgraded = true; }   // before transports existed: ESP-NOW
        for (const revision of project.revisions || []) if (!transportById(revision.transport)) { revision.transport = project.transport; upgraded = true; }
        if (upgraded) this.persist(project);
      } catch { /* ignore an unreadable project */ }
    }
  }

  // Atomic: a crash mid-write leaves the previous project.json, never a torn one.
  persist(project) {
    project.updatedAt = new Date().toISOString();
    const dir = path.join(this.dir, project.id);
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'project.json');
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(project, null, 2), {mode: 0o600});   // the group key lives here
    fs.renameSync(temp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  }

  lookup(id) {
    const project = this.projects.get(String(id));
    if (!project) throw new Error(`Unknown project "${id}"`);
    return project;
  }

  // Roles: 1 to LIMITS.maxRoles slugs, unique, each with a demo this backend knows.
  normalizeRoles(roles) {
    if (!Array.isArray(roles) || roles.length === 0) throw new Error('A project needs at least one board role');
    if (roles.length > LIMITS.maxRoles) throw new Error(`A project has at most ${LIMITS.maxRoles} board roles`);
    const seen = new Set();
    return roles.map(entry => {
      const role = String(entry && entry.role != null ? entry.role : '').trim();
      if (!ROLE_PATTERN.test(role)) throw new Error(`Board role "${role}" must be 1 to 24 lowercase letters, digits or '-', starting with a letter`);
      if (seen.has(role)) throw new Error(`Role "${role}" is listed twice`);
      seen.add(role);
      const demo = Number(entry.demo);
      if (!this.config.demos[demo]) throw new Error(`Role "${role}": unknown demo "${entry.demo}"; use 1 or 2`);
      const description = String(entry.description ?? '').trim().slice(0, MAX_DESCRIPTION);
      return {role, demo, description};
    });
  }

  validateContractFor(contract, roles) {
    const result = validateContract(contract, roles.map(r => r.role));
    if (!result.ok) throw new Error(`Invalid contract: ${result.errors.map(e => `${e.rule}: ${e.message}`).join('; ')}`);
    return normalizeContract(contract);
  }

  // transport: a registry id (builder/lib/transports.js); ESP-NOW when not given.
  create({name, ownerId = null, roles, contract = null, transport = 'esp-now'}) {
    if (!transportById(transport)) throw new Error(`Unknown transport "${transport}"; one of ${transportIds().join(', ')}`);
    const text = String(name ?? '').trim();
    if (!text || text.length > MAX_NAME) throw new Error(`A project name of 1 to ${MAX_NAME} characters is required`);
    const normalizedRoles = this.normalizeRoles(roles);
    const normalizedContract = contract == null ? null : this.validateContractFor(contract, normalizedRoles);
    const now = new Date().toISOString();
    const project = {
      id: crypto.randomBytes(6).toString('hex'), name: text, ownerId: ownerId == null ? null : String(ownerId),
      roles: normalizedRoles, contract: normalizedContract, assignments: {}, revisions: [], createdAt: now, updatedAt: now,
      transport: String(transport),
      // The project's group key: the secret its role images share so its boards find and pair with
      // each other and no other project can join. Baked into each role build; never served.
      groupKey: newGroupKey(),
    };
    this.projects.set(project.id, project);
    this.persist(project);
    return publicProject(project);
  }

  get(id) {
    const project = this.projects.get(String(id));
    return project ? publicProject(project) : null;
  }

  // The same visibility rule as builds and devices: the owner, anyone for an unowned project, and a
  // caller that presents no principal.
  canAccess(id, ownerId = null) {
    const project = this.projects.get(String(id));
    return !project || project.ownerId == null || ownerId == null || project.ownerId === ownerId;
  }

  list(ownerId = null) {
    return [...this.projects.values()]
      .filter(project => this.canAccess(project.id, ownerId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map(project => publicProject(project));
  }

  // deviceId null or '' clears the assignment.
  assign(id, role, deviceId) {
    const project = this.lookup(id);
    if (!project.roles.some(r => r.role === role)) throw new Error(`Unknown role "${role}" in project ${project.name}`);
    if (deviceId == null || String(deviceId).trim() === '') {
      delete project.assignments[role];
    } else {
      const device = String(deviceId).trim().toUpperCase();
      if (!DEVICE_ID.test(device)) throw new Error('A board id looks like ATECH-XXXXXXXXXXXX');
      if (this.devices && !this.devices.canAccess(device, project.ownerId)) throw new Error('That board belongs to another dashboard user');
      project.assignments[role] = device;
    }
    this.persist(project);
    return publicProject(project);
  }

  // The revision record for a brief: one prompt per role (the role's own prompt when given, else the
  // brief), the board assigned to each role at that moment, and the contract (the project's unless
  // overridden). Not yet part of the project.
  draftRevision(project, {prompt, roles = [], contract = null}) {
    const text = String(prompt ?? '').trim();
    if (!text) throw new Error('A prompt is required');
    if (text.length > MAX_PROMPT) throw new Error(`The prompt must be at most ${MAX_PROMPT} characters`);
    const given = Array.isArray(roles) ? roles.filter(Boolean) : [];
    for (const entry of given) {
      if (!project.roles.some(r => r.role === String(entry.role))) throw new Error(`Unknown role "${entry.role}" in project ${project.name}`);
    }
    const revisionRoles = project.roles.map(r => {
      const entry = given.find(g => String(g.role) === r.role);
      const rolePrompt = String(entry && entry.prompt != null ? entry.prompt : '').trim() || text;
      if (rolePrompt.length > MAX_PROMPT) throw new Error(`The prompt for role "${r.role}" must be at most ${MAX_PROMPT} characters`);
      return {role: r.role, demo: r.demo, prompt: rolePrompt, deviceId: project.assignments[r.role] || ''};
    });
    const revisionContract = contract == null ? project.contract : this.validateContractFor(contract, project.roles);
    return {rev: project.revisions.length + 1, prompt: text, roles: revisionRoles, contract: revisionContract,
            contractHash: contractHashOf(revisionContract), transport: project.transport || 'esp-now', builds: {}, createdAt: new Date().toISOString()};
  }

  // Appends a revision without building it (buildRevision() builds it later).
  addRevision(id, options) {
    const project = this.lookup(id);
    const revision = this.draftRevision(project, options);
    project.revisions.push(revision);
    this.persist(project);
    return clone(revision);
  }

  // One job per role, created before the revision is appended, so the project never records a
  // revision without its builds: a failure while creating the jobs leaves the project untouched.
  // Returns the revision (with builds), the builds map and a promise that settles when every job ran.
  createRevision(id, {prompt, roles = [], contract = null, build = true}) {
    const project = this.lookup(id);
    const revision = this.draftRevision(project, {prompt, roles, contract});
    const runs = [];
    if (build) {
      if (!this.jobs) throw new Error('This project store has no job store to build with');
      const jobIds = this.createJobs(project, revision);
      for (const [role, jobId] of Object.entries(jobIds)) {
        revision.builds[role] = jobId;
        runs.push(this.jobs.run(jobId).catch(() => null));
      }
    }
    project.revisions.push(revision);
    this.persist(project);
    return {revision: clone(revision), builds: {...revision.builds}, done: Promise.all(runs)};
  }

  // A planner manifest (planner.js) becomes a project (roles, contract, the plan itself for the
  // topology view) and its first revision, built at once with the per-board prompts.
  createFromManifest(manifest, {ownerId = null, prompt, model = null} = {}) {
    const check = validateManifest(manifest, {config: this.config});
    if (!check.ok) throw new Error(`The plan cannot be built: ${check.errors.map(e => `${e.rule}: ${e.message}`).join('; ')}`);
    const created = this.create({
      name: manifest.name, ownerId,
      roles: manifest.boards.map(b => ({role: b.role, demo: b.demo, description: b.description})),
      contract: manifest.contract,
      transport: manifest.connection,
    });
    const project = this.lookup(created.id);
    project.plan = {prompt: String(prompt ?? '').trim(), manifest: clone(manifest), model, plannedAt: new Date().toISOString()};
    this.persist(project);
    const {revision, builds, done} = this.createRevision(project.id, {
      prompt: String(prompt ?? '').trim() || manifest.summary,
      roles: manifest.boards.map(b => ({role: b.role, prompt: b.prompt})),
    });
    return {project: publicProject(project), revision, builds, done};
  }

  // A group deployment put a role's build on its board.
  recordDeployed(id, role, {rev, groupId, deviceId, buildId}) {
    const project = this.lookup(id);
    if (!project.roles.some(r => r.role === role)) throw new Error(`Unknown role "${role}" in project ${project.name}`);
    project.deployed = project.deployed || {};
    project.deployed[role] = {rev: Number(rev), groupId: String(groupId), deviceId: String(deviceId || ''), buildId: String(buildId || ''), at: new Date().toISOString()};
    this.persist(project);
    return publicProject(project);
  }

  // A group deployment put one revision on every board and verified it.
  recordActive(id, {rev, groupId}) {
    const project = this.lookup(id);
    project.active = {rev: Number(rev), groupId: String(groupId), at: new Date().toISOString()};
    this.persist(project);
    return publicProject(project);
  }

  // Creates the jobs of a revision (none runs yet); throws before any job runs when one cannot be created.
  createJobs(project, revision) {
    const roles = project.roles.map(r => ({role: r.role, demo: r.demo}));
    const jobIds = {};
    for (const role of revision.roles) {
      const job = this.jobs.create({
        demo: role.demo, prompt: role.prompt, deviceId: role.deviceId, ownerId: project.ownerId,
        project: {id: project.id, name: project.name, rev: revision.rev, role: role.role, roles, contract: revision.contract,
                  transport: revision.transport || project.transport || 'esp-now'},
        buildSecrets: {groupKey: project.groupKey, contractHash: revision.contractHash, members: project.roles.length,
                       roster: Object.fromEntries(revision.roles.map(r => [r.role, r.deviceId || ''])), transport: revision.transport || project.transport || 'esp-now'},
      });
      jobIds[role.role] = job.id;
    }
    return jobIds;
  }

  findRevision(project, rev) {
    const revision = project.revisions.find(r => r.rev === Number(rev));
    if (!revision) throw new Error(`Unknown revision ${rev} of project ${project.name}`);
    return revision;
  }

  // One job per role, each with the project context the prompt and the contract check use. The
  // jobs run through the job store's own queue; `done` settles when every one has finished.
  buildRevision(id, rev) {
    if (!this.jobs) throw new Error('This project store has no job store to build with');
    const project = this.lookup(id);
    const revision = this.findRevision(project, rev);
    const jobIds = this.createJobs(project, revision);
    const runs = [];
    for (const [role, jobId] of Object.entries(jobIds)) {
      revision.builds[role] = jobId;
      runs.push(this.jobs.run(jobId).catch(() => null));
    }
    this.persist(project);
    return {rev: revision.rev, builds: {...revision.builds}, done: Promise.all(runs)};
  }

  recordBuild(id, rev, role, jobId) {
    const project = this.lookup(id);
    const revision = this.findRevision(project, rev);
    if (!revision.roles.some(r => r.role === role)) throw new Error(`Unknown role "${role}" in project ${project.name}`);
    revision.builds[role] = String(jobId);
    this.persist(project);
    return clone(revision);
  }

  // The revision with each role's build expanded from the job store and the cross-board report
  // over the code the roles have so far.
  revision(id, rev) {
    const project = this.lookup(id);
    const revision = this.findRevision(project, rev);
    const builds = {};
    const codes = {};
    for (const role of revision.roles) {
      const jobId = revision.builds[role.role] || null;
      const job = jobId && this.jobs ? this.jobs.get(jobId) : null;
      builds[role.role] = {
        jobId, deviceId: role.deviceId, demo: role.demo,
        state: job ? job.state : null, stage: job ? job.stage : null, appName: job ? job.appName : null,
        appVersion: job ? job.appVersion : null, buildId: job ? job.buildId : null, firmware: job ? job.firmware : null,
        error: job ? job.error : null,
      };
      if (job && job.code) codes[role.role] = job.code;
    }
    const validation = revision.contract ? crossBoardReport(revision.contract, codes) : {ok: true, problems: []};
    return {...clone(revision), builds, validation};
  }
}

module.exports = {ProjectStore, MAX_NAME, MAX_PROMPT};
