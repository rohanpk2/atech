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
const {DEVICE_ID} = require('./devices');

const MAX_NAME = 80;
const MAX_PROMPT = 4000;
const MAX_DESCRIPTION = 400;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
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
        if (project && project.id === id) this.projects.set(id, project);
      } catch { /* ignore an unreadable project */ }
    }
  }

  persist(project) {
    project.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.join(this.dir, project.id), {recursive: true});
    fs.writeFileSync(path.join(this.dir, project.id, 'project.json'), JSON.stringify(project, null, 2));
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
    const normalized = normalizeContract(contract);
    const result = validateContract(normalized, roles.map(r => r.role));
    if (!result.ok) throw new Error(`Invalid contract: ${result.errors.map(e => `${e.rule}: ${e.message}`).join('; ')}`);
    return normalized;
  }

  create({name, ownerId = null, roles, contract = null}) {
    const text = String(name ?? '').trim();
    if (!text || text.length > MAX_NAME) throw new Error(`A project name of 1 to ${MAX_NAME} characters is required`);
    const normalizedRoles = this.normalizeRoles(roles);
    const normalizedContract = contract == null ? null : this.validateContractFor(contract, normalizedRoles);
    const now = new Date().toISOString();
    const project = {
      id: crypto.randomBytes(6).toString('hex'), name: text, ownerId: ownerId == null ? null : String(ownerId),
      roles: normalizedRoles, contract: normalizedContract, assignments: {}, revisions: [], createdAt: now, updatedAt: now,
    };
    this.projects.set(project.id, project);
    this.persist(project);
    return clone(project);
  }

  get(id) {
    const project = this.projects.get(String(id));
    return project ? clone(project) : null;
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
      .map(project => clone(project));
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
    return clone(project);
  }

  // A revision carries the brief, one prompt per role (the role's own prompt when given, else the
  // brief), the board assigned to each role at that moment, and the contract (the project's unless
  // overridden). Nothing is built until buildRevision().
  addRevision(id, {prompt, roles = [], contract = null}) {
    const project = this.lookup(id);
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
    const revision = {rev: project.revisions.length + 1, prompt: text, roles: revisionRoles, contract: revisionContract,
                      builds: {}, createdAt: new Date().toISOString()};
    project.revisions.push(revision);
    this.persist(project);
    return clone(revision);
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
    const roles = project.roles.map(r => ({role: r.role, demo: r.demo}));
    const runs = [];
    for (const role of revision.roles) {
      const job = this.jobs.create({
        demo: role.demo, prompt: role.prompt, deviceId: role.deviceId, ownerId: project.ownerId,
        project: {id: project.id, name: project.name, rev: revision.rev, role: role.role, roles, contract: revision.contract},
      });
      revision.builds[role.role] = job.id;
      runs.push(this.jobs.run(job.id).catch(() => null));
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
