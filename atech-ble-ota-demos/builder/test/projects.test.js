'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JobStore} = require('../lib/jobs');
const {ProjectStore} = require('../lib/projects');
const {tempConfig, fakeProvider, fakeWorkspace, DOORBELL_MANIFEST, DOORBELL_LEFT_CODE, DOORBELL_RIGHT_CODE, WIFI_MANIFEST} = require('./helpers');

const CONTRACT = {
  keys: [
    {key: 'demo.power', type: 'bool', description: 'the shared light', writers: ['left', 'right'], readers: ['left', 'right']},
    {key: 'count.total', type: 'int', writers: ['left'], readers: ['right']},
  ],
  events: [{name: 'button.pressed', from: ['left'], to: ['right']}],
};
const LEFT_CODE = `#include <AtechApp.h>
static void onEvent(const atech::sync::Event &event) { if (strcmp(event.name, "button.pressed") == 0) {} }
void appSetup() { atech::sync::onEvent(onEvent); }
void appLoop() { atech::sync::setBool("demo.power", true); atech::sync::setInt("count.total", 1); atech::sync::emit("button.pressed"); atech::sync::wait(100); }
`;
const RIGHT_CODE = `#include <AtechApp.h>
static void onChange(const atech::sync::StateChange &c) { if (strcmp(c.key, "demo.power") == 0) {} }
static void onEvent(const atech::sync::Event &event) { if (strcmp(event.name, "button.pressed") == 0) {} }
void appSetup() { atech::sync::onChange(onChange); atech::sync::onEvent(onEvent); }
void appLoop() { bool on = atech::sync::getBool("demo.power", false); int n = atech::sync::getInt("count.total", 0); (void)on; (void)n; atech::sync::wait(100); }
`;
const ROLES = [{role: 'left', demo: 1, description: 'the button board'}, {role: 'right', demo: 1, description: 'the light board'}];

function makeStores({responses = [], compileResults = [], config = tempConfig()} = {}) {
  const provider = fakeProvider(responses);
  const workspace = fakeWorkspace(compileResults);
  const jobs = new JobStore({config, provider, deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace,
                                                     readApiHeader: () => '// header\n'}});
  const projects = new ProjectStore({config, jobs});
  return {config, provider, workspace, jobs, projects};
}

test('a project with two roles and a contract is created, persisted and reloaded', () => {
  const {config, projects} = makeStores();
  const project = projects.create({name: 'Doorbell', ownerId: 'alice', roles: ROLES, contract: CONTRACT});
  assert.match(project.id, /^[0-9a-f]{12}$/);
  assert.equal(project.name, 'Doorbell');
  assert.deepEqual(project.roles.map(r => r.role), ['left', 'right']);
  assert.equal(project.contract.keys.length, 2);
  assert.deepEqual(project.assignments, {});
  assert.deepEqual(project.revisions, []);
  assert.ok(fs.existsSync(path.join(config.buildsDir, 'projects', project.id, 'project.json')));
  const reloaded = new ProjectStore({config});
  assert.equal(reloaded.get(project.id).name, 'Doorbell');
  assert.equal(reloaded.list('alice')[0].id, project.id);
  assert.equal(reloaded.list('bob').length, 0, 'another principal does not see it');
  assert.equal(reloaded.canAccess(project.id, 'alice'), true);
  assert.equal(reloaded.canAccess(project.id, 'bob'), false);
});

test('create validates the name, the roles and the contract against the roles', () => {
  const {projects} = makeStores();
  assert.throws(() => projects.create({name: '  ', roles: ROLES}), /name/);
  assert.throws(() => projects.create({name: 'x', roles: []}), /role/);
  assert.throws(() => projects.create({name: 'x', roles: [{role: 'Left', demo: 1}]}), /role/);
  assert.throws(() => projects.create({name: 'x', roles: [{role: 'a', demo: 1}, {role: 'a', demo: 1}]}), /twice|unique|duplicate/i);
  assert.throws(() => projects.create({name: 'x', roles: [{role: 'a', demo: 3}]}), /demo/);
  assert.throws(() => projects.create({name: 'x', roles: Array.from({length: 5}, (_, i) => ({role: `r${i}`, demo: 1}))}), /at most 4/);
  const threeRoleContract = {keys: [{key: 'a.b', type: 'bool', writers: ['left'], readers: ['middle']}]};
  assert.throws(() => projects.create({name: 'x', roles: ROLES, contract: threeRoleContract}), /unknown-role/);
});

test('assign binds a role to a board id and refuses unknown roles and malformed ids', () => {
  const {projects} = makeStores();
  const project = projects.create({name: 'Doorbell', roles: ROLES});
  const assigned = projects.assign(project.id, 'left', 'atech-aabbccddeeff');
  assert.equal(assigned.assignments.left, 'ATECH-AABBCCDDEEFF');
  assert.throws(() => projects.assign(project.id, 'middle', 'ATECH-AABBCCDDEEFF'), /role/);
  assert.throws(() => projects.assign(project.id, 'left', 'ATECH-xyz'), /ATECH-/);
  assert.equal(projects.assign(project.id, 'left', null).assignments.left, undefined);
  assert.throws(() => projects.assign('nope', 'left', 'ATECH-AABBCCDDEEFF'), /project/i);
});

test('a revision builds one job per role with the role prompt, the assignment and the project context', async () => {
  const {projects, jobs, provider} = makeStores({responses: [
    {name: 'Left', summary: 'left', code: LEFT_CODE},
    {name: 'Right', summary: 'right', code: RIGHT_CODE},
  ]});
  const project = projects.create({name: 'Doorbell', ownerId: 'alice', roles: ROLES, contract: CONTRACT});
  projects.assign(project.id, 'left', 'ATECH-AABBCCDDEEFF');
  const revision = projects.addRevision(project.id, {prompt: 'A doorbell: the button board rings the light board',
                                                      roles: [{role: 'left', prompt: 'Send button.pressed on BOOT'}]});
  assert.equal(revision.rev, 1);
  assert.equal(revision.roles.find(r => r.role === 'left').prompt, 'Send button.pressed on BOOT');
  assert.equal(revision.roles.find(r => r.role === 'right').prompt, 'A doorbell: the button board rings the light board', 'a role without its own prompt gets the project prompt');
  assert.equal(revision.roles.find(r => r.role === 'left').deviceId, 'ATECH-AABBCCDDEEFF');
  const {builds, done} = projects.buildRevision(project.id, 1);
  assert.deepEqual(Object.keys(builds).sort(), ['left', 'right']);
  await done;
  const left = jobs.get(builds.left), right = jobs.get(builds.right);
  assert.equal(left.state, 'ready', left.error);
  assert.equal(right.state, 'ready', right.error);
  assert.equal(left.project.role, 'left');
  assert.equal(left.project.id, project.id);
  assert.equal(left.project.rev, 1);
  assert.equal(left.prompt, 'Send button.pressed on BOOT');
  assert.equal(left.deviceId, 'ATECH-AABBCCDDEEFF');
  assert.equal(left.ownerId, 'alice');
  assert.equal(right.deviceId, '');
  assert.match(provider.calls[0].system, /## Multi-board project[\s\S]*role `left`[\s\S]*`count\.total`/);
  assert.match(provider.calls[0].messages[0].content, /role left of project Doorbell \(revision 1\)/);
  const view = projects.revision(project.id, 1);
  assert.equal(view.builds.left.state, 'ready');
  assert.equal(view.builds.left.jobId, builds.left);
  assert.equal(view.builds.left.deviceId, 'ATECH-AABBCCDDEEFF');
  assert.ok(view.builds.right.firmware.size > 0);
  assert.deepEqual(view.validation, {ok: true, problems: []});
  // The revision is part of the persisted project.
  const reloaded = new ProjectStore({config: projects.config, jobs});
  assert.equal(reloaded.revision(project.id, 1).builds.right.jobId, builds.right);
});

test('the cross-board report of a revision names a key its writer never sets', async () => {
  const lazyLeft = LEFT_CODE.replace('atech::sync::setInt("count.total", 1);', '');
  const {projects} = makeStores({responses: [
    {name: 'Left', summary: 'left', code: lazyLeft},
    {name: 'Right', summary: 'right', code: RIGHT_CODE},
  ]});
  const project = projects.create({name: 'Doorbell', roles: ROLES, contract: CONTRACT});
  projects.addRevision(project.id, {prompt: 'doorbell'});
  await projects.buildRevision(project.id, 1).done;
  const view = projects.revision(project.id, 1);
  assert.equal(view.validation.ok, false);
  assert.ok(view.validation.problems.some(p => p.rule === 'key-never-written' && p.key === 'count.total'));
});

test('addRevision validates its input and a contract override', () => {
  const {projects} = makeStores();
  const project = projects.create({name: 'Doorbell', roles: ROLES, contract: CONTRACT});
  assert.throws(() => projects.addRevision(project.id, {prompt: ''}), /prompt/);
  assert.throws(() => projects.addRevision(project.id, {prompt: 'x', roles: [{role: 'middle', prompt: 'y'}]}), /role/);
  assert.throws(() => projects.addRevision(project.id, {prompt: 'x', contract: {keys: [{key: 'bad key', type: 'bool', writers: ['left'], readers: ['right']}]}}), /Invalid contract/);
  const second = projects.addRevision(project.id, {prompt: 'second', contract: {keys: [{key: 'only.key', type: 'int', writers: ['left'], readers: ['right']}]}});
  assert.equal(second.rev, 1);
  assert.equal(second.contract.keys[0].key, 'only.key');
  assert.equal(projects.get(project.id).contract.keys.length, 2, 'a revision override leaves the project contract alone');
  assert.throws(() => projects.revision(project.id, 7), /revision/i);
});

test('a malformed contract is refused instead of being accepted as empty', () => {
  const {projects} = makeStores();
  assert.throws(() => projects.create({name: 'x', roles: ROLES, contract: 'garbage'}), /shape/);
  assert.throws(() => projects.create({name: 'x', roles: ROLES, contract: {keys: 'nope'}}), /shape/);
  const project = projects.create({name: 'x', roles: ROLES, contract: CONTRACT});
  assert.throws(() => projects.addRevision(project.id, {prompt: 'p', contract: [1, 2]}), /shape/);
});

test('createRevision persists the revision together with its builds, or nothing at all', async () => {
  const config = tempConfig();
  const created = [];
  let calls = 0;
  const jobs = {
    create(job) { calls += 1; if (calls === 2) throw new Error('boom: no second job'); created.push(job); return {id: `job${calls}`}; },
    run: async () => ({}), get: () => null,
  };
  const projects = new ProjectStore({config, jobs});
  const project = projects.create({name: 'Doorbell', roles: ROLES, contract: CONTRACT});
  await assert.rejects(Promise.resolve().then(() => projects.createRevision(project.id, {prompt: 'first try'})), /boom/);
  assert.deepEqual(projects.get(project.id).revisions, [], 'a revision whose jobs could not all be created is not kept');
  const onDisk = JSON.parse(fs.readFileSync(path.join(config.buildsDir, 'projects', project.id, 'project.json'), 'utf8'));
  assert.deepEqual(onDisk.revisions, [], 'nothing partial reaches the disk');
  const {revision, builds, done} = projects.createRevision(project.id, {prompt: 'second try'});
  await done;
  assert.equal(revision.rev, 1);
  assert.deepEqual(builds, {left: 'job3', right: 'job4'});
  assert.deepEqual(revision.builds, builds, 'the returned revision already carries its builds');
  const persisted = JSON.parse(fs.readFileSync(path.join(config.buildsDir, 'projects', project.id, 'project.json'), 'utf8'));
  assert.deepEqual(persisted.revisions[0].builds, builds, 'one write carries the revision and its builds');
  assert.ok(!fs.readdirSync(path.join(config.buildsDir, 'projects', project.id)).some(name => name.endsWith('.tmp')), 'the temporary file is renamed away');
  assert.equal(created.length, 3);
  assert.equal(created[1].project.role, 'left');
  assert.equal(created[2].project.role, 'right');
});

test('a project has a secret group key that never leaves the store, and each revision a contract hash', () => {
  const config = tempConfig();
  const created = [];
  const jobs = {create(job) { created.push(job); return {id: `job${created.length}`}; }, run: async () => ({}), get: () => null};
  const projects = new ProjectStore({config, jobs});
  const project = projects.create({name: 'Doorbell', roles: ROLES, contract: CONTRACT});
  assert.equal(project.groupKey, undefined, 'the snapshot has no key');
  assert.equal(JSON.stringify(projects.list()).includes('groupKey'), false);
  const onDisk = JSON.parse(fs.readFileSync(path.join(config.buildsDir, 'projects', project.id, 'project.json'), 'utf8'));
  assert.match(onDisk.groupKey, /^[0-9a-f]{32}$/, 'the store keeps the key');
  const {revision} = projects.createRevision(project.id, {prompt: 'doorbell'});
  assert.match(revision.contractHash, /^[0-9A-F]{8}$/);
  const again = projects.createRevision(project.id, {prompt: 'doorbell again'});
  assert.equal(again.revision.contractHash, revision.contractHash, 'the same contract hashes the same');
  const changed = projects.createRevision(project.id, {prompt: 'other contract', contract: {keys: [{key: 'only.key', type: 'int', writers: ['left'], readers: ['right']}]}});
  assert.notEqual(changed.revision.contractHash, revision.contractHash);
  const other = new ProjectStore({config, jobs}).create({name: 'Second', roles: ROLES, contract: CONTRACT});
  const otherDisk = JSON.parse(fs.readFileSync(path.join(config.buildsDir, 'projects', other.id, 'project.json'), 'utf8'));
  assert.notEqual(otherDisk.groupKey, onDisk.groupKey, 'every project gets its own key');
  assert.deepEqual(created[0].buildSecrets, {groupKey: onDisk.groupKey, contractHash: revision.contractHash, members: 2, roster: {left: '', right: ''}, transport: 'esp-now'});
  assert.equal(created[0].project.groupKey, undefined, 'the job context itself carries no key');
  // A project from before group keys existed gets one when the store loads it.
  delete onDisk.groupKey;
  fs.writeFileSync(path.join(config.buildsDir, 'projects', project.id, 'project.json'), JSON.stringify(onDisk));
  const reloaded = new ProjectStore({config, jobs});
  const upgraded = JSON.parse(fs.readFileSync(path.join(config.buildsDir, 'projects', project.id, 'project.json'), 'utf8'));
  assert.match(upgraded.groupKey, /^[0-9a-f]{32}$/);
  assert.equal(reloaded.get(project.id).groupKey, undefined);
});

test('createFromManifest turns a planner manifest into a project, its first revision and one build per board', async () => {
  const {projects, jobs} = makeStores({responses: [{name: 'Left', summary: 'l', code: DOORBELL_LEFT_CODE}, {name: 'Right', summary: 'r', code: DOORBELL_RIGHT_CODE}]});
  const {project, revision, builds, done} = projects.createFromManifest(DOORBELL_MANIFEST, {ownerId: 'alice', prompt: 'Connect two boards', model: 'fake-model'});
  assert.equal(project.name, 'Doorbell');
  assert.deepEqual(project.roles.map(r => [r.role, r.demo, r.description]), [['left', 1, 'the button board'], ['right', 1, 'the light board']]);
  assert.equal(project.contract.keys[0].key, 'demo.power');
  assert.equal(project.plan.manifest.name, 'Doorbell');
  assert.equal(project.plan.prompt, 'Connect two boards');
  assert.equal(project.plan.model, 'fake-model');
  assert.ok(project.plan.plannedAt);
  assert.equal(project.groupKey, undefined);
  assert.equal(revision.rev, 1);
  assert.equal(revision.roles.find(r => r.role === 'left').prompt, DOORBELL_MANIFEST.boards[0].prompt);
  assert.equal(revision.roles.find(r => r.role === 'right').prompt, DOORBELL_MANIFEST.boards[1].prompt);
  assert.deepEqual(Object.keys(builds).sort(), ['left', 'right']);
  await done;
  assert.equal(jobs.get(builds.left).state, 'ready', jobs.get(builds.left).error);
  assert.equal(jobs.get(builds.right).state, 'ready', jobs.get(builds.right).error);
  assert.equal(projects.revision(project.id, 1).validation.ok, true);
  assert.throws(() => projects.createFromManifest({...DOORBELL_MANIFEST, connection: 'wifi'}, {ownerId: 'alice', prompt: 'x'}), /connection/);
});

// Review finding: project.json holds the group key but was written with the default mode.
test('project.json, which holds the group key, is private to the backend user', () => {
  const {projects} = makeStores();
  const project = projects.create({name: 'Private', ownerId: 'alice', roles: [{role: 'left', demo: 1}, {role: 'right', demo: 1}]});
  const file = path.join(projects.dir, project.id, 'project.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  projects.assign(project.id, 'left', 'ATECH-A1B2C3D4E5F6');   // rewritten through the temp file: still private
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

// Review item: project keys never reach generated-code prompts. The fake provider records every
// system prompt and message a role build sends.
test('the group key never appears in any prompt a role build sends to the model', async () => {
  const {projects, jobs, provider} = makeStores({responses: [{name: 'Left', summary: 'l', code: DOORBELL_LEFT_CODE}, {name: 'Right', summary: 'r', code: DOORBELL_RIGHT_CODE}]});
  const {project, done} = projects.createFromManifest(DOORBELL_MANIFEST, {ownerId: 'alice', prompt: 'Connect two boards', model: 'fake-model'});
  await done;
  const key = projects.lookup(project.id).groupKey;
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.ok(provider.calls.length >= 2, 'both roles were generated');
  for (const call of provider.calls) {
    const text = call.system + JSON.stringify(call.messages);
    assert.ok(!text.includes(key), 'a prompt carried the group key');
    assert.ok(!/ATECH_PROJECT_KEY/.test(text), 'a prompt named the key constant');
  }
  for (const id of Object.values(jobs.list().reduce((m, j) => ({...m, [j.id]: j.id}), {}))) {
    assert.ok(!JSON.stringify(jobs.get(id)).includes(key));
  }
});

test('a role build carries the roster of the boards assigned when the revision was created', async () => {
  const {projects, jobs} = makeStores({responses: [{name: 'Left', summary: 'l', code: DOORBELL_LEFT_CODE}, {name: 'Right', summary: 'r', code: DOORBELL_RIGHT_CODE}]});
  const created = projects.create({name: 'Rostered', ownerId: 'alice', roles: [{role: 'left', demo: 1}, {role: 'right', demo: 1}], contract: DOORBELL_MANIFEST.contract});
  projects.assign(created.id, 'left', 'ATECH-A1B2C3D4E5F6');
  const seen = [];
  const original = jobs.create.bind(jobs);
  jobs.create = options => { seen.push(options); return original(options); };
  const {done} = projects.createRevision(created.id, {prompt: 'doorbell'});
  await done;
  assert.deepEqual(seen[0].buildSecrets.roster, {left: 'ATECH-A1B2C3D4E5F6', right: ''});
  assert.equal(seen[0].project.roster, undefined, 'the roster travels with the build secrets, not the prompt context');
});

test('a project and its revisions carry the transport, which every role build receives', async () => {
  const {projects, jobs} = makeStores({responses: [{name: 'Left', summary: 'l', code: DOORBELL_LEFT_CODE}, {name: 'Right', summary: 'r', code: DOORBELL_RIGHT_CODE}]});
  const seen = [];
  const original = jobs.create.bind(jobs);
  jobs.create = options => { seen.push(options); return original(options); };
  const {project, revision, done} = projects.createFromManifest(WIFI_MANIFEST, {ownerId: 'alice', prompt: 'Two boards over Wi-Fi', model: 'fake-model'});
  await done;
  assert.equal(project.transport, 'wifi-lan');
  assert.equal(revision.transport, 'wifi-lan');
  assert.equal(projects.get(project.id).revisions[0].transport, 'wifi-lan', 'the revision keeps its transport');
  assert.equal(seen[0].project.transport, 'wifi-lan', 'the role build knows its transport (the prompt context)');
  assert.equal(seen[0].buildSecrets.transport, 'wifi-lan');
  const classic = projects.createFromManifest(DOORBELL_MANIFEST, {ownerId: 'alice', prompt: 'ESP-NOW doorbell'});
  await classic.done;
  assert.equal(classic.project.transport, 'esp-now');
  assert.equal(projects.create({name: 'Manual', ownerId: 'alice', roles: [{role: 'left', demo: 1}, {role: 'right', demo: 1}]}).transport, 'esp-now', 'the default is ESP-NOW');
  assert.throws(() => projects.create({name: 'Nope', ownerId: 'alice', roles: [{role: 'left', demo: 1}], transport: 'matter'}), /transport/i);
});

test('a project stored before transports existed loads as an ESP-NOW project', () => {
  const config = tempConfig();
  const dir = path.join(config.buildsDir, 'projects', 'abcdef012345');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({id: 'abcdef012345', name: 'Old', ownerId: null, roles: [{role: 'left', demo: 1}], contract: null,
                                                                  assignments: {}, revisions: [{rev: 1, prompt: 'x', roles: [{role: 'left', demo: 1, prompt: 'x', deviceId: ''}], contract: null, builds: {}, createdAt: 'then'}],
                                                                  createdAt: 'then', updatedAt: 'then', groupKey: '00112233445566778899aabbccddeeff'}));
  const store = new ProjectStore({config});
  assert.equal(store.get('abcdef012345').transport, 'esp-now');
  assert.equal(store.get('abcdef012345').revisions[0].transport, 'esp-now');
});
