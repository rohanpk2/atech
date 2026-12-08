'use strict';

// The multi-board project panel in both dashboards (jsdom, hosted poll-only configuration): one
// prompt is planned and previewed, created and built with one bar per role, boards are assigned to
// roles, the project is flashed through a group deployment whose steps, connectivity and
// verification are shown, a failed group offers a retry, and a backend without project routes keeps
// the panel hidden without a word. Progress is polled; an EventSource would be an error here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM, VirtualConsole} = require('jsdom');
const {loadConfig} = require('../lib/config');

const config = loadConfig({});
const openWindows = [];
test.after(() => { for (const w of openWindows) { try { w.close(); } catch (_) { /* ignore */ } } });
const A = 'ATECH-A1B2C3D4E5F6';
const B = 'ATECH-A1B2C3D4E5F7';
const HOSTED = {apiBase: '', transport: 'poll', hosted: true, pollMs: 30, devicePollMs: 30};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const PROMPT = 'Connect two boards over ESP-NOW. Pressing the button on Board A should toggle the LED on Board B.';

function sequence(answers) {
  let index = 0;
  return () => answers[Math.min(index++, answers.length - 1)];
}

function fakeFetch(routes, calls = []) {
  return async (url, init = {}) => {
    const key = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({url: key, method: (init.method || 'GET').toUpperCase(), headers: init.headers || {}, body});
    const route = typeof routes[key] === 'function' ? routes[key](init, body) : routes[key];
    if (!route) return {ok: false, status: 404, json: async () => ({error: 'not found'}), clone() { return this; }};
    const status = route.status || 200;
    return {ok: status < 400, status, json: async () => (route.body !== undefined ? route.body : route), arrayBuffer: async () => new ArrayBuffer(8),
            headers: new Map(), clone() { return this; }};
  };
}

const TRANSPORTS = [
  {id: 'esp-now', name: 'ESP-NOW', requiresWifi: false, maxBoards: 4, pairing: 'discovery', summary: 'Boards talk directly over the radio.',
   requirements: ['boards within radio range of each other', 'no router needed'], whenToUse: 'The default.'},
  {id: 'wifi-lan', name: 'Wi-Fi LAN', requiresWifi: true, maxBoards: 4, pairing: 'discovery', summary: 'Boards talk over the Wi-Fi network they are joined to.',
   requirements: ['every board joined to the same Wi-Fi network', 'the network allows UDP broadcast between its clients'], whenToUse: 'When the boards are spread over a house.'},
  {id: 'ble', name: 'Bluetooth LE', requiresWifi: false, maxBoards: 3, pairing: 'discovery', summary: 'Boards talk over Bluetooth, one connecting to the other.',
   requirements: ['boards within Bluetooth range of each other (same room, about 10 m)', 'at most three boards'], whenToUse: 'When the request says Bluetooth.'},
];
const HARDWARE_PENDING = {pending: true, runs: []};

function manifest(demo, connection = 'esp-now') {
  return {name: 'Doorbell', summary: 'A button board rings a light board over ESP-NOW.', connection,
          boards: [{role: 'left', demo, description: 'the button board', hardware: ['boot-button', 'onboard-led'], prompt: 'p1'},
                   {role: 'right', demo, description: 'the light board', hardware: ['onboard-led'], prompt: 'p2'}],
          contract: {keys: [{key: 'demo.power', type: 'bool', description: 'the light', writers: ['left'], readers: ['right']}],
                     events: [{name: 'button.pressed', description: 'a short press', from: ['left'], to: ['right']}]},
          unsupported: []};
}

function project(demo, overrides = {}) {
  const m = manifest(demo);
  return {id: 'p1', name: 'Doorbell', ownerId: null, roles: m.boards.map(b => ({role: b.role, demo: b.demo, description: b.description})),
          contract: m.contract, assignments: {}, revisions: [{rev: 1, prompt: PROMPT, builds: {left: 'j1', right: 'j2'}, createdAt: '2026-12-08T00:00:00Z'}],
          plan: {prompt: PROMPT, manifest: m, model: 'm', plannedAt: '2026-12-08T00:00:00Z'}, active: null, deployed: {}, mixed: false,
          createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', ...overrides};
}

function revisionView(demo, left, right, {assignments = {}} = {}) {
  const build = (jobId, role, state) => ({jobId, deviceId: assignments[role] || '', demo, state, stage: state, appName: `${role} app`, appVersion: 3,
                                           buildId: `b-${role}`, firmware: state === 'ready' ? {size: 1000} : null, error: state === 'failed' ? 'boom' : null});
  return {rev: 1, prompt: PROMPT, roles: [{role: 'left', demo, prompt: 'p1', deviceId: assignments.left || ''}, {role: 'right', demo, prompt: 'p2', deviceId: assignments.right || ''}],
          contract: manifest(demo).contract, builds: {left: build('j1', 'left', left), right: build('j2', 'right', right)}, validation: {ok: true, problems: []}};
}

const VERIFIED = {
  connectivity: {ok: true, ms: 1200, error: null, boards: {
    [A]: {role: 'left', ok: true, paired: true, connected: true, peer: B, peerRole: 'right', rev: 1, error: null},
    [B]: {role: 'right', ok: true, paired: true, connected: true, peer: A, peerRole: 'left', rev: 1, error: null},
  }},
  application: {ok: true, error: null,
                propagation: {ok: true, skipped: false, key: 'demo.power', from: 'left', to: 'right', ms: 140, value: 'true', error: null},
                events: {ok: true, skipped: false, name: 'button.pressed', from: 'left', to: 'right', ms: 90, payload: 'verify-1', error: null}},
  assistedPairing: false, verifiedAt: '2026-12-08T00:00:10Z',
};
const APPLICATION_FAILED = {
  connectivity: VERIFIED.connectivity,
  application: {ok: false, error: 'ATECH-A1B2C3D4E5F7 did not report event button.pressed from left within 15000 ms',
                propagation: {ok: true, skipped: true, reason: 'no key', key: null, from: null, to: null, ms: null, error: null},
                events: {ok: false, skipped: false, name: 'button.pressed', from: 'left', to: 'right', ms: 15000, payload: 'verify-2',
                         error: 'ATECH-A1B2C3D4E5F7 did not report event button.pressed from left within 15000 ms'}},
  assistedPairing: true, verifiedAt: '2026-12-08T00:00:20Z',
};

function groupView(state, [left, right], extra = {}) {
  const step = (role, deviceId, s) => ({role, deviceId, jobId: role === 'left' ? 'j1' : 'j2', buildId: `b-${role}`, demo: 1, transport: s === 'queued' ? null : 'lan',
                                        deploymentId: s === 'queued' ? null : `d-${role}`, state: s, stage: s === 'deploying' ? 'Transferring' : s, attempts: s === 'queued' ? 0 : 1,
                                        error: s === 'failed' ? 'The board refused to start the update: flash locked' : null, lastError: null,
                                        identityVerified: s !== 'queued', percent: s === 'succeeded' ? 100 : s === 'deploying' ? 45 : 0, startedAt: null, finishedAt: null});
  return {id: 'g1', projectId: 'p1', projectName: 'Doorbell', rev: 1, ownerId: null, state, stage: state, steps: [step('left', A, left), step('right', B, right)],
          verification: null, error: state === 'failed' ? 'Role "right" (ATECH-A1B2C3D4E5F7) failed: flash locked' : null, abortRequested: false,
          createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', startedAt: null, finishedAt: null, ...extra};
}

// Board records as the registry describes them: online over the LAN with a live identity.
function boardRecord(id, name, demo, ip) {
  const identity = {id, suffix: id.slice(-6), demo, fw: `Atech demo${demo} / v1 / blue default`, build: 'stock', app: 'blue default', ver: 1,
                    slotSize: 6291456, pending: false, canRollback: false, safe: false, appState: 'running', loops: 10, up: 5000, otaOwner: '',
                    target: '', paired: true, wifi: {ssid: 'Home', ip, rssi: -50, hostname: '', mdns: '', port: 8080, connected: true, transferring: false,
                                                     lastTransferError: '', lastTransferMs: 0, internet: 'ok'}};
  return {id, name, suffix: id.slice(-6), demo, host: ip, port: 8080, paired: true, online: true, via: 'lan', ownerId: null, identity,
          cloud: {registered: false, online: false, lastSeenAt: null, lastReport: null}};
}
const DEVICES = demo => ({devices: [boardRecord(A, 'Board A', demo, '10.0.0.5'), boardRecord(B, 'Board B', demo, '10.0.0.6')]});

// hash: appended to the page url (the mode can be linked); storage: localStorage seeded before the
// scripts run; brokenStorage: a localStorage whose every access throws (a private window).
async function bootDashboard(demo, {routes = {}, calls = [], hash = '', storage = null, brokenStorage = false} = {}) {
  const webDir = config.demos[demo].webDir;
  const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message || String(error)));
  const dom = new JSDOM(html, {url: `https://atech.example.vercel.app/demo${demo}/${hash}`, runScripts: 'outside-only', virtualConsole});
  const {window} = dom;
  openWindows.push(window);
  if (storage) for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  if (brokenStorage) Object.defineProperty(window, 'localStorage', {get() { throw new Error('denied'); }, configurable: true});
  window.fetch = fakeFetch({'/api/health': {ok: true, provider: 'anthropic', model: 'm'}, '/api/devices': {devices: []}, ...routes}, calls);
  window.TextDecoder = TextDecoder;
  window.TextEncoder = TextEncoder;
  Object.defineProperty(window.navigator, 'bluetooth', {value: {requestDevice: async () => { throw new Error('no device'); }}, configurable: true});
  try { Object.defineProperty(window, 'isSecureContext', {value: true, configurable: true}); } catch (_) { /* already true */ }
  window.EventSource = function EventSource() { throw new Error('EventSource must not be used in poll mode'); };
  window.addEventListener('error', event => errors.push(event.message));
  const scripts = [...dom.window.document.querySelectorAll('script[src]')].map(node => node.getAttribute('src'));
  assert.ok(scripts.some(src => src.startsWith('/shared/atech-projects.js')), 'the page must load /shared/atech-projects.js');
  for (const src of scripts) {
    const file = src.startsWith('/shared/') ? path.join(config.webSharedDir, src.slice('/shared/'.length).split('?')[0]) : path.join(webDir, src.split('?')[0]);
    window.eval(fs.readFileSync(file, 'utf8'));
    if (src.startsWith('/shared/atech-config.js')) window.ATECH_CONFIG = HOSTED;
  }
  await wait(60);
  return {window, errors, calls, doc: window.document};
}

for (const demo of [1, 2]) {
  test(`Demo ${demo}: one prompt is planned, built, assigned to boards and flashed as a verified two-board project`, async () => {
    const calls = [];
    const base = project(demo);
    const assigned = project(demo, {assignments: {left: A, right: B}});
    const routes = {
      '/api/transports': TRANSPORTS,
      '/api/hardware-acceptance': HARDWARE_PENDING,
      '/api/devices': DEVICES(demo),
      '/api/projects': [],
      '/api/projects/plan': (init, body) => (body && body.dryRun
        ? {manifest: manifest(demo), model: 'm'}
        : {status: 202, body: {project: base, rev: 1, builds: {left: 'j1', right: 'j2'}, manifest: manifest(demo)}}),
      '/api/projects/p1': base,
      '/api/projects/p1/revisions/1': sequence([revisionView(demo, 'compiling', 'queued'), revisionView(demo, 'ready', 'compiling'), revisionView(demo, 'ready', 'ready')]),
      '/api/projects/p1/assign': () => assigned,
      '/api/projects/p1/revisions/1/deploy': {status: 202, body: {id: 'g1', group: groupView('queued', ['queued', 'queued'])}},
      '/api/group-deployments/g1': sequence([groupView('deploying', ['deploying', 'queued']), groupView('verifying', ['succeeded', 'succeeded']),
                                             groupView('succeeded', ['succeeded', 'succeeded'], {verification: VERIFIED})]),
      '/api/group-deployments': [],
    };
    const {doc, errors, window} = await bootDashboard(demo, {routes, calls, hash: '#multi-board'});
    assert.deepEqual(errors, [], errors.join(' | '));
    assert.equal(doc.getElementById('projectsPanel').hidden, false, 'the backend has project routes, so the panel shows');
    const cards = () => [...doc.querySelectorAll('#projectTransports .method')];
    assert.deepEqual(cards().map(c => c.dataset.transport), ['', 'esp-now', 'wifi-lan', 'ble'], 'Auto, then the registry in its order');
    assert.deepEqual(cards().map(c => c.querySelector('strong').textContent), ['Auto', 'ESP-NOW', 'Wi-Fi LAN', 'Bluetooth LE']);
    assert.equal(cards()[0].getAttribute('aria-pressed'), 'true', 'the planner chooses unless the user insists');
    assert.ok(cards()[0].classList.contains('selected'));
    assert.match(cards()[3].textContent, /Up to 3 boards/);
    assert.match(cards()[2].textContent, /Needs Wi-Fi/);
    assert.doesNotMatch(cards()[2].textContent, /UDP/, 'cards speak plainly');
    assert.match(doc.getElementById('projectTransportHint').textContent, /planner picks/i);
    cards()[1].click();
    assert.equal(cards()[1].getAttribute('aria-pressed'), 'true');
    assert.equal(cards()[0].getAttribute('aria-pressed'), 'false');
    assert.match(doc.getElementById('projectTransportHint').textContent, /ESP-NOW needs boards within radio range/);
    cards()[3].click();
    assert.match(doc.getElementById('projectTransportHint').textContent, /Bluetooth range[\s\S]*three boards/);
    cards()[0].click();
    assert.equal(cards()[0].getAttribute('aria-pressed'), 'true');
    assert.match(doc.getElementById('projectHardwareStatus').textContent, /No physical two-board run has been recorded yet/);

    doc.getElementById('projectPrompt').value = PROMPT;
    doc.getElementById('projectPlan').click();
    await wait(80);
    const planCalls = calls.filter(c => c.url === '/api/projects/plan');
    assert.equal(planCalls.length, 1);
    assert.equal(planCalls[0].method, 'POST');
    assert.equal(planCalls[0].body.dryRun, true);
    assert.equal(planCalls[0].body.prompt, PROMPT);
    assert.equal(planCalls[0].body.transport, undefined, 'no insistence: the request decides the transport');
    assert.equal(doc.getElementById('projectPreview').hidden, false);
    assert.match(doc.getElementById('projectPreviewName').textContent, /Doorbell/);
    assert.equal(doc.querySelectorAll('#projectPreviewBoards .project-board').length, 2);
    assert.match(doc.getElementById('projectPreviewBoards').textContent, /left[\s\S]*the button board[\s\S]*boot-button/);
    assert.match(doc.getElementById('projectPreviewContract').textContent, /demo\.power[\s\S]*bool[\s\S]*left[\s\S]*right/);
    assert.match(doc.getElementById('projectPreviewContract').textContent, /button\.pressed/);
    assert.equal(doc.getElementById('projectCreate').disabled, false);
    assert.equal(doc.getElementById('projectBadge').textContent, 'Plan ready');
    const svg = () => doc.getElementById('projectTopology').querySelector('svg');
    assert.ok(svg(), 'the plan is drawn');
    assert.equal(svg().getAttribute('role'), 'img');
    assert.match(svg().getAttribute('aria-label'), /left and right over ESP-NOW/);
    assert.match(svg().querySelector('title').textContent, /demo\.power and button\.pressed travel from left to right/);
    assert.deepEqual([...svg().querySelectorAll('text.node-label')].map(t => t.textContent), ['left', 'right']);
    assert.deepEqual([...svg().querySelectorAll('text.node-sub')].map(t => t.textContent), [`Demo ${demo}`, `Demo ${demo}`]);
    assert.match([...svg().querySelectorAll('text.arrow-label')].map(t => t.textContent).join(' '), /demo\.power, button\.pressed/);
    assert.equal(svg().querySelectorAll('line.arrow').length, 1);
    assert.match(doc.getElementById('projectTopologyNote').textContent, /Boards talk over ESP-NOW\. Arrows show what travels/);
    assert.equal(doc.getElementById('projectTitle').textContent, 'Doorbell');
    assert.equal(doc.getElementById('projectStepDescribe').dataset.state, 'done');
    assert.equal(doc.getElementById('projectStepPlan').dataset.state, 'active');
    assert.equal(doc.getElementById('projectStepAssign').dataset.state, 'todo');

    doc.getElementById('projectCreate').click();
    await wait(12);   // before the fast fake's builds finish
    const createCall = calls.filter(c => c.url === '/api/projects/plan')[1];
    assert.ok(createCall, 'Create posts the plan route again');
    assert.equal(createCall.body.dryRun, undefined);
    assert.deepEqual(createCall.body.manifest, manifest(demo), 'Create sends the manifest the user previewed, not a second plan');
    assert.equal(calls.filter(c => c.url === '/api/projects/plan').length, 2);
    const rows = () => [...doc.querySelectorAll('#projectRoles .board-row')];
    const cell = (row, kind) => row.querySelector(`.cell-${kind} .cell-state`);
    assert.equal(rows().length, 2, 'one status row per role');
    assert.deepEqual(rows().map(r => r.dataset.role), ['left', 'right']);
    assert.equal(doc.getElementById('projectBadge').textContent, 'Building');
    assert.equal(doc.getElementById('projectStepPlan').dataset.state, 'done');
    assert.equal(doc.getElementById('projectStepAssign').dataset.state, 'active');
    await wait(250);
    assert.ok(calls.filter(c => c.url === '/api/projects/p1/revisions/1').length >= 3, 'the revision is polled');
    assert.deepEqual(rows().map(r => cell(r, 'build').textContent), ['Ready', 'Ready']);
    assert.ok(rows().every(r => cell(r, 'build').classList.contains('done')));
    assert.match(rows()[0].querySelector('.cell-build').textContent, /left app ready\.$/, 'the stage line is plain');
    assert.doesNotMatch(rows()[0].querySelector('.cell-build').textContent, /b-left/, 'the build id is not copy');
    assert.equal(doc.getElementById('projectCreate').disabled, true, 'the plan became a project: no second project from the same button');
    assert.deepEqual(rows().map(r => cell(r, 'deploy').textContent), ['Not deployed', 'Not deployed']);
    assert.deepEqual(rows().map(r => cell(r, 'link').textContent), ['Not checked', 'Not checked']);
    assert.match(rows()[0].querySelector('.cell-role').textContent, /left[\s\S]*no board yet/);
    assert.equal(doc.getElementById('projectProgress').hidden, false);
    assert.equal(doc.getElementById('projectProgressBar').style.width, '100%');
    assert.equal(doc.getElementById('projectBadge').textContent, 'Built');
    assert.match(doc.getElementById('projectAssignHint').textContent, /Give a board to "left" and "right" before deploying/);
    assert.equal(doc.getElementById('projectFlash').disabled, true, 'nothing to deploy before every role has a board');
    assert.match(doc.getElementById('projectDeployStatus').textContent, /Give every role a board in step 3/);

    const boardCards = () => [...doc.querySelectorAll('#projectBoards .board-card')];
    assert.equal(boardCards().length, 2, 'one card per paired board of this demo');
    assert.match(boardCards()[0].textContent, /Board A[\s\S]*ATECH-A1B2C3D4E5F6[\s\S]*Online over Wi-Fi at 10\.0\.0\.5/);
    assert.ok(boardCards()[0].querySelector('.dot.online'), 'presence is a dot and a word');
    const runs = boardCards()[0].querySelector('select');
    assert.deepEqual([...runs.options].map(o => o.textContent), ['No role', 'left', 'right']);
    assert.equal(runs.value, '');
    runs.value = 'left';
    runs.dispatchEvent(new window.Event('change'));
    await wait(60);
    const assign = calls.find(c => c.url === '/api/projects/p1/assign');
    assert.ok(assign, 'assigning posts to the project');
    assert.deepEqual(assign.body, {role: 'left', deviceId: A});
    assert.equal(doc.getElementById('projectFlash').disabled, false, 'the fake answered with both roles assigned');
    assert.equal(boardCards()[1].querySelector('select').value, 'right', 'the cards show the assignments the backend holds');
    assert.match(doc.getElementById('projectAssignHint').textContent, /Every role has a board/);
    assert.deepEqual([...svg().querySelectorAll('text.node-sub')].map(t => t.textContent), ['Board A', 'Board B'], 'assigned boards are named on the drawing');
    assert.equal(doc.getElementById('projectStepAssign').dataset.state, 'done');
    assert.equal(doc.getElementById('projectStepDeploy').dataset.state, 'active');

    doc.getElementById('projectFlash').click();
    await wait(12);   // the 202 and the first poll (deploying), before the fast fake finishes
    assert.ok(calls.some(c => c.url === '/api/projects/p1/revisions/1/deploy' && c.method === 'POST'));
    assert.equal(doc.getElementById('projectBadge').textContent, 'Deploying');
    assert.equal(cell(rows()[0], 'deploy').textContent, 'Deploying 45%');
    assert.ok(cell(rows()[0], 'deploy').classList.contains('active'));
    assert.match(doc.getElementById('projectDeployStatus').textContent, /Deploying "left" onto Board A: Transferring \(45%\)/);
    assert.match(rows()[0].querySelector('.cell-role').textContent, /left[\s\S]*Board A/);
    await wait(250);
    assert.deepEqual(rows().map(r => cell(r, 'deploy').textContent), ['Done', 'Done']);
    assert.ok(rows().every(r => cell(r, 'deploy').classList.contains('done')));
    assert.deepEqual(rows().map(r => cell(r, 'link').textContent), ['Connected', 'Connected']);
    assert.ok(rows().every(r => cell(r, 'link').classList.contains('done')));
    assert.match(doc.getElementById('projectDeployStatus').textContent, /Deployed and verified: version 1 runs on 2 boards/);
    assert.match(doc.getElementById('projectCheckedBy').textContent, /Checked by this backend on your boards\. This is a software check, not hardware validation/);
    assert.equal(doc.getElementById('projectCheckedBy').hidden, false);
    assert.match(doc.getElementById('projectApplication').textContent, /Application verified[\s\S]*demo\.power[\s\S]*left[\s\S]*right[\s\S]*140 ms/);
    assert.match(doc.getElementById('projectApplication').textContent, /button\.pressed[\s\S]*90 ms/);
    assert.equal(doc.getElementById('projectApplication').className, 'state success');
    assert.match(doc.getElementById('projectVerification').textContent, /found each other/);
    assert.doesNotMatch(doc.getElementById('projectVerification').textContent, /demo\.power/, 'connectivity and application are reported apart');
    assert.equal(doc.getElementById('projectBadge').textContent, 'Verified');
    assert.equal(doc.getElementById('projectStepDeploy').dataset.state, 'done');
    assert.equal(doc.getElementById('projectRetry').hidden, true);
    const polls = calls.filter(c => c.url === '/api/group-deployments/g1').length;
    await wait(120);
    assert.equal(calls.filter(c => c.url === '/api/group-deployments/g1').length, polls, 'polling stops once the group is final');
    assert.deepEqual(errors, [], errors.join(' | '));
  });
}

test('an existing project is listed and selectable; a failed group shows diagnostics and a retry that posts to the retry route', async () => {
  const calls = [];
  const assigned = project(1, {assignments: {left: A, right: B}});
  let retried = false;
  const routes = {
    '/api/devices': DEVICES(1),
    '/api/projects': [assigned],
    '/api/projects/p1': assigned,
    '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready', {assignments: {left: A, right: B}}),
    '/api/projects/p1/revisions/1/deploy': {status: 202, body: {id: 'g1', group: groupView('queued', ['queued', 'queued'])}},
    '/api/group-deployments/g1': () => (retried ? groupView('succeeded', ['succeeded', 'succeeded'], {verification: VERIFIED}) : groupView('failed', ['succeeded', 'failed'])),
    '/api/group-deployments/g1/retry': () => { retried = true; return {status: 202, body: groupView('queued', ['succeeded', 'queued'])}; },
    '/api/group-deployments': [],
  };
  const {doc, errors} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  const list = doc.getElementById('projectList');
  assert.equal(list.querySelectorAll('button').length, 1, 'the existing project is listed');
  assert.match(list.textContent, /Doorbell: 1 version, not deployed yet/, 'versions, never revisions');
  list.querySelector('button').click();
  await wait(100);
  assert.equal(doc.querySelectorAll('#projectRoles .board-row').length, 2);
  assert.deepEqual([...doc.querySelectorAll('#projectRoles .cell-build .cell-state')].map(b => b.textContent), ['Ready', 'Ready']);
  assert.equal(doc.getElementById('projectFlash').disabled, false);
  doc.getElementById('projectFlash').click();
  await wait(150);
  assert.equal(doc.getElementById('projectBadge').textContent, 'Failed');
  assert.match(doc.getElementById('projectDeployStatus').textContent, /right/);
  const deployCells = () => [...doc.querySelectorAll('#projectRoles .cell-deploy .cell-state')];
  assert.deepEqual(deployCells().map(c => c.textContent), ['Done', 'Failed']);
  assert.ok(deployCells()[0].classList.contains('done') && deployCells()[1].classList.contains('failed'));
  assert.equal(doc.getElementById('projectRetry').hidden, false);
  assert.equal(doc.getElementById('projectDiagnostics').hidden, false);
  assert.equal(doc.getElementById('projectDiagnostics').querySelector('summary').textContent, 'Details');
  assert.match(doc.getElementById('projectDiagLog').textContent, /flash locked/);
  assert.doesNotMatch(doc.getElementById('projectDiagLog').textContent, /appLoop|#include/, 'diagnostics are text, never code');
  doc.getElementById('projectRetry').click();
  await wait(150);
  assert.ok(calls.some(c => c.url === '/api/group-deployments/g1/retry' && c.method === 'POST'));
  assert.equal(doc.getElementById('projectBadge').textContent, 'Verified');
  assert.deepEqual(deployCells().map(c => c.textContent), ['Done', 'Done'], 'the retried board recovered');
  assert.equal(doc.getElementById('projectRetry').hidden, true);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('a failed application check is shown apart from a healthy connection', async () => {
  const calls = [];
  const assigned = project(1, {assignments: {left: A, right: B}});
  const routes = {
    '/api/devices': DEVICES(1),
    '/api/projects': [assigned],
    '/api/projects/p1': assigned,
    '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready', {assignments: {left: A, right: B}}),
    '/api/projects/p1/revisions/1/deploy': {status: 202, body: {id: 'g1', group: groupView('queued', ['queued', 'queued'])}},
    '/api/group-deployments/g1': groupView('failed', ['succeeded', 'succeeded'], {verification: APPLICATION_FAILED, failure: 'application',
                                                                                 error: 'Deployed and connected, but the application check failed: event not seen'}),
    '/api/group-deployments': [],
  };
  const {doc, errors} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  doc.getElementById('projectFlash').click();
  await wait(150);
  assert.equal(doc.getElementById('projectBadge').textContent, 'Failed');
  assert.deepEqual([...doc.querySelectorAll('#projectRoles .cell-link .cell-state')].map(c => c.textContent), ['Connected', 'Connected'], 'the boards talk');
  assert.match(doc.getElementById('projectApplication').textContent, /Application check failed[\s\S]*button\.pressed/);
  assert.equal(doc.getElementById('projectApplication').className, 'state error');
  assert.match(doc.getElementById('projectVerification').textContent, /paired through the dashboard/);
  assert.match(doc.getElementById('projectDiagLog').textContent, /Events: .*button\.pressed/);
  assert.equal(doc.getElementById('projectRetry').hidden, false);
  assert.deepEqual(errors, [], errors.join(' | '));
});

const MODE_ROUTES = {'/api/projects': [], '/api/transports': TRANSPORTS, '/api/hardware-acceptance': HARDWARE_PENDING};

test('connection cards follow the registry: four entries give four cards, a failed registry gives Auto and ESP-NOW', async () => {
  const four = [...TRANSPORTS, {id: 'thread', name: 'Thread', requiresWifi: false, maxBoards: 8, pairing: 'discovery', summary: 'Boards talk over a Thread mesh.',
                                requirements: ['a Thread radio'], whenToUse: 'Rarely.'}];
  const a = await bootDashboard(1, {routes: {...MODE_ROUTES, '/api/transports': four}, hash: '#multi-board'});
  const aCards = [...a.doc.querySelectorAll('#projectTransports .method')];
  assert.deepEqual(aCards.map(c => c.dataset.transport), ['', 'esp-now', 'wifi-lan', 'ble', 'thread']);
  assert.match(aCards[4].textContent, /Thread mesh[\s\S]*Up to 8 boards/, 'an id the dashboard does not know shows the registry summary');
  const b = await bootDashboard(1, {routes: {...MODE_ROUTES, '/api/transports': {status: 500, body: {error: 'x'}}}, hash: '#multi-board'});
  assert.deepEqual([...b.doc.querySelectorAll('#projectTransports .method')].map(c => c.dataset.transport), ['', 'esp-now']);
  assert.match(b.doc.getElementById('projectTransportHint').textContent, /planner picks/i);
  assert.deepEqual(a.errors.concat(b.errors), []);
});

test('modes: the page boots single, the switch opens the multi-board flow, the choice is stored and the hash wins', async () => {
  const {doc, window, errors} = await bootDashboard(1, {routes: MODE_ROUTES});
  assert.equal(doc.body.dataset.mode, 'single');
  assert.equal(doc.getElementById('singleFlow').hidden, false);
  assert.equal(doc.getElementById('projectsPanel').hidden, true);
  assert.equal(doc.getElementById('modeMulti').disabled, false, 'the backend has project routes');
  assert.equal(doc.getElementById('modeSwitch').hidden, false);
  doc.getElementById('modeMulti').click();
  assert.equal(doc.body.dataset.mode, 'multi');
  assert.equal(doc.getElementById('singleFlow').hidden, true);
  assert.equal(doc.getElementById('projectsPanel').hidden, false);
  assert.equal(doc.getElementById('modeMulti').getAttribute('aria-pressed'), 'true');
  assert.equal(doc.getElementById('modeSingle').getAttribute('aria-pressed'), 'false');
  assert.match(doc.getElementById('introLine').textContent, /two or more boards/);
  assert.equal(window.localStorage.getItem('atechMode1'), 'multi');
  doc.getElementById('modeSingle').click();
  assert.equal(doc.body.dataset.mode, 'single');
  assert.equal(doc.getElementById('projectsPanel').hidden, true);
  assert.match(doc.getElementById('introLine').textContent, /Connect a board/);
  const again = await bootDashboard(1, {routes: MODE_ROUTES, storage: {atechMode1: 'multi'}});
  assert.equal(again.doc.body.dataset.mode, 'multi', 'the stored mode is restored');
  assert.equal(again.doc.getElementById('projectsPanel').hidden, false);
  const hashed = await bootDashboard(1, {routes: MODE_ROUTES, storage: {atechMode1: 'multi'}, hash: '#single-board'});
  assert.equal(hashed.doc.body.dataset.mode, 'single', 'the hash wins over the stored mode');
  assert.deepEqual(errors.concat(again.errors, hashed.errors), []);
});

test('modes: a backend without project routes hides the switch, keeps the single-board page and says nothing', async () => {
  const calls = [];
  const {doc, errors} = await bootDashboard(2, {routes: {}, calls, storage: {atechMode2: 'multi'}});
  assert.equal(doc.getElementById('modeSwitch').hidden, true);
  assert.equal(doc.getElementById('projectsPanel').hidden, true);
  assert.equal(doc.getElementById('singleFlow').hidden, false);
  assert.equal(doc.body.dataset.mode, 'single');
  assert.ok(calls.some(c => c.url === '/api/projects'), 'the module asked once');
  assert.doesNotMatch(doc.getElementById('log').textContent, /project/i, 'a missing feature is not an error to show');
  assert.equal(doc.getElementById('sdkPanel').hidden, false, 'the SDK links do not depend on the backend');
  assert.equal(doc.getElementById('sdkTransports').hidden, true, 'no registry, no list of connections');
  assert.equal(doc.getElementById('projectHardwareStatus').hidden, true);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('modes: a localStorage that throws leaves the page in single mode and the switch still works', async () => {
  const {doc, errors} = await bootDashboard(1, {routes: MODE_ROUTES, brokenStorage: true});
  assert.equal(doc.body.dataset.mode, 'single');
  doc.getElementById('modeMulti').click();
  assert.equal(doc.body.dataset.mode, 'multi');
  assert.equal(doc.getElementById('projectsPanel').hidden, false);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('a Bluetooth LE project: the choice reaches the planner, the hint names range and three boards, link facts list connections and MTU', async () => {
  const calls = [];
  const ble = manifest(1, 'ble');
  const base = project(1, {transport: 'ble', plan: {prompt: PROMPT, manifest: ble, model: 'm', plannedAt: 'now'}});
  const assigned = project(1, {transport: 'ble', assignments: {left: A, right: B}});
  const VERIFIED_BLE = JSON.parse(JSON.stringify(VERIFIED));
  VERIFIED_BLE.connectivity.boards[A].link = {kind: 'ble', ip: '', channel: 0, connections: 1, mtu: 247};
  VERIFIED_BLE.connectivity.boards[B].link = {kind: 'ble', ip: '', channel: 0, connections: 1, mtu: 247};
  const routes = {
    '/api/transports': TRANSPORTS,
    '/api/hardware-acceptance': HARDWARE_PENDING,
    '/api/devices': DEVICES(1),
    '/api/projects': [],
    '/api/projects/plan': (init, body) => (body && body.dryRun ? {manifest: ble, model: 'm'} : {status: 202, body: {project: base, rev: 1, builds: {left: 'j1', right: 'j2'}, manifest: ble}}),
    '/api/projects/p1': base,
    '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready'),
    '/api/projects/p1/assign': () => assigned,
    '/api/projects/p1/revisions/1/deploy': {status: 202, body: {id: 'g1', group: groupView('queued', ['queued', 'queued'], {transport: 'ble', warnings: []})}},
    '/api/group-deployments/g1': groupView('succeeded', ['succeeded', 'succeeded'], {transport: 'ble', warnings: [], verification: VERIFIED_BLE}),
    '/api/group-deployments': [],
  };
  const {doc, errors, window} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  doc.querySelector('#projectTransports .method[data-transport="ble"]').click();
  assert.match(doc.getElementById('projectTransportHint').textContent, /Bluetooth LE needs boards within Bluetooth range[\s\S]*three boards/);
  doc.getElementById('projectPrompt').value = PROMPT;
  doc.getElementById('projectPlan').click();
  await wait(60);
  assert.equal(calls.find(c => c.url === '/api/projects/plan').body.transport, 'ble');
  assert.match(doc.getElementById('projectPreviewBoards').textContent, /over Bluetooth LE/);
  doc.getElementById('projectCreate').click();
  await wait(150);
  const bleCards = [...doc.querySelectorAll('#projectBoards .board-card')];
  assert.ok(bleCards.every(c => !/not on Wi-Fi/.test(c.textContent)), 'Bluetooth needs no Wi-Fi, so no board is marked');
  const bleRuns = bleCards[0].querySelector('select');
  bleRuns.value = 'left';
  bleRuns.dispatchEvent(new window.Event('change'));
  await wait(60);
  doc.getElementById('projectFlash').click();
  await wait(200);
  assert.equal(doc.getElementById('projectBadge').textContent, 'Verified');
  const diag = doc.getElementById('projectLinkDiag').textContent;
  assert.match(diag, /left[\s\S]*ble link, 1 connection, MTU 247/);
  assert.match(diag, /right[\s\S]*ble link, 1 connection, MTU 247/);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('a Wi-Fi LAN project: the choice reaches the planner, the preview names the connection, boards off Wi-Fi are marked, link facts are listed', async () => {
  const calls = [];
  const devices = DEVICES(1);
  devices.devices[1].identity.wifi.connected = false;
  devices.devices[1].identity.wifi.ip = '';
  const wifi = manifest(1, 'wifi-lan');
  const base = project(1, {transport: 'wifi-lan', plan: {prompt: PROMPT, manifest: wifi, model: 'm', plannedAt: 'now'}});
  const assigned = project(1, {transport: 'wifi-lan', assignments: {left: A, right: B}});
  const VERIFIED_WIFI = JSON.parse(JSON.stringify(VERIFIED));
  VERIFIED_WIFI.connectivity.boards[A].link = {kind: 'wifi', ip: '10.0.0.5', channel: 0};
  VERIFIED_WIFI.connectivity.boards[B].link = {kind: 'wifi', ip: '10.0.0.6', channel: 0};
  const routes = {
    '/api/transports': TRANSPORTS,
    '/api/hardware-acceptance': {pending: false, runs: [{run: 'stock', ok: true, skipped: false, startedAt: '2026-12-10T10:00:00Z', passed: 11, failed: 0, boards: {A, B}},
                                                     {run: 'wifi-lan', ok: false, skipped: false, startedAt: '2026-12-11T10:00:00Z', passed: 4, failed: 1, boards: {A, B}}]},
    '/api/devices': devices,
    '/api/projects': [],
    '/api/projects/plan': (init, body) => (body && body.dryRun ? {manifest: wifi, model: 'm'} : {status: 202, body: {project: base, rev: 1, builds: {left: 'j1', right: 'j2'}, manifest: wifi}}),
    '/api/projects/p1': base,
    '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready'),
    '/api/projects/p1/assign': () => assigned,
    '/api/projects/p1/revisions/1/deploy': {status: 202, body: {id: 'g1', group: groupView('queued', ['queued', 'queued'], {transport: 'wifi-lan', warnings: []})}},
    '/api/group-deployments/g1': groupView('succeeded', ['succeeded', 'succeeded'], {transport: 'wifi-lan', warnings: [], verification: VERIFIED_WIFI}),
    '/api/group-deployments': [],
  };
  const {doc, errors, window} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  assert.match(doc.getElementById('projectHardwareStatus').textContent, /Runs on two boards: stock: pass \(2026-12-10\); wifi-lan: fail \(2026-12-11\)/);
  doc.querySelector('#projectTransports .method[data-transport="wifi-lan"]').click();
  assert.match(doc.getElementById('projectTransportHint').textContent, /Wi-Fi LAN needs every board joined to the same Wi-Fi network/);
  doc.getElementById('projectPrompt').value = PROMPT;
  doc.getElementById('projectPlan').click();
  await wait(60);
  assert.equal(calls.find(c => c.url === '/api/projects/plan').body.transport, 'wifi-lan');
  assert.match(doc.getElementById('projectPreviewBoards').textContent, /over Wi-Fi LAN/);
  doc.getElementById('projectCreate').click();
  await wait(150);
  const wifiCards = [...doc.querySelectorAll('#projectBoards .board-card')];
  assert.match(wifiCards[1].textContent, /Board B[\s\S]*not on Wi-Fi/, 'a Wi-Fi LAN project marks a board that reports no network');
  assert.doesNotMatch(wifiCards[0].textContent, /not on Wi-Fi/);
  const wifiRuns = wifiCards[0].querySelector('select');
  wifiRuns.value = 'left';
  wifiRuns.dispatchEvent(new window.Event('change'));
  await wait(60);
  doc.getElementById('projectFlash').click();
  await wait(200);
  assert.equal(doc.getElementById('projectBadge').textContent, 'Verified');
  const diag = doc.getElementById('projectLinkDiag').textContent;
  assert.match(diag, /left[\s\S]*wifi[\s\S]*10\.0\.0\.5/);
  assert.match(diag, /right[\s\S]*wifi[\s\S]*10\.0\.0\.6/);
  assert.equal(doc.getElementById('projectDiagnostics').hidden, false, 'link facts open the diagnostics');
  assert.deepEqual(errors, [], errors.join(' | '));
});

// ---------------------------------------------------------------- the board cards
function listedProject(overrides = {}, devices = DEVICES(1)) {
  const p = project(1, overrides);
  return {...MODE_ROUTES, '/api/devices': devices, '/api/projects': [p], '/api/projects/p1': p,
          '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready', {assignments: p.assignments}), '/api/group-deployments': []};
}

test('boards: moving a board to another role clears its old role first; an assigned board missing from the registry keeps its card', async () => {
  const calls = [];
  let current = project(1, {assignments: {left: A, right: B}});
  const routes = {
    ...listedProject({assignments: {left: A, right: B}}, {devices: [boardRecord(A, 'Board A', 1, '10.0.0.5')]}),
    '/api/projects': [current], '/api/projects/p1': () => current,
    '/api/projects/p1/assign': (init, body) => {
      const next = {...current, assignments: {...current.assignments}};
      if (body.deviceId) next.assignments[body.role] = body.deviceId; else delete next.assignments[body.role];
      current = next;
      return next;
    },
  };
  const {doc, errors, window} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  const cards = () => [...doc.querySelectorAll('#projectBoards .board-card')];
  assert.equal(cards().length, 2, 'the registry board and the assigned board the registry no longer lists');
  assert.match(cards()[1].textContent, /ATECH-A1B2C3D4E5F7[\s\S]*Not in the list of paired boards/);
  assert.ok(cards()[1].classList.contains('missing'));
  assert.equal(cards()[1].querySelector('select').value, 'right');
  assert.equal(cards()[0].querySelector('select').value, 'left');
  assert.equal(doc.getElementById('projectFlash').disabled, false, 'an assigned board that is missing still counts for the deploy gate');
  const runs = cards()[0].querySelector('select');
  runs.value = 'right';
  runs.dispatchEvent(new window.Event('change'));
  await wait(120);
  assert.deepEqual(calls.filter(c => c.url === '/api/projects/p1/assign').map(c => c.body), [{role: 'left', deviceId: null}, {role: 'right', deviceId: A}]);
  assert.equal(cards().length, 1, 'B holds no role any more and is not in the registry, so its card goes');
  assert.equal(cards()[0].querySelector('select').value, 'right');
  assert.match(doc.getElementById('projectAssignHint').textContent, /Give a board to "left" before deploying/);
  assert.equal(doc.getElementById('projectFlash').disabled, true);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('boards: offline and simulated boards read in words beside their dot; "No role" clears an assignment', async () => {
  const calls = [];
  const devices = DEVICES(1);
  devices.devices[0].simulated = true;
  devices.devices[1].online = false;
  const routes = {...listedProject({assignments: {left: A}}, devices), '/api/projects/p1/assign': () => project(1)};
  const {doc, errors, window} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  const cards = [...doc.querySelectorAll('#projectBoards .board-card')];
  assert.match(cards[0].textContent, /Online \(simulated by the backend\)/);
  assert.ok(cards[0].querySelector('.dot.online'));
  assert.match(cards[1].textContent, /Offline/);
  assert.ok(cards[1].querySelector('.dot.offline'));
  const runs = cards[0].querySelector('select');
  assert.equal(runs.value, 'left');
  runs.value = '';
  runs.dispatchEvent(new window.Event('change'));
  await wait(60);
  assert.deepEqual(calls.find(c => c.url === '/api/projects/p1/assign').body, {role: 'left', deviceId: null});
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('boards: a role of the other demo cannot be given from this page and the hint says so', async () => {
  const mixed = project(1);
  mixed.roles[1].demo = 2;
  const routes = {...listedProject(), '/api/projects': [mixed], '/api/projects/p1': mixed};
  const {doc, errors} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  const cards = [...doc.querySelectorAll('#projectBoards .board-card')];
  assert.deepEqual([...cards[0].querySelector('select').options].map(o => o.textContent), ['No role', 'left'], 'only roles of this demo are offered');
  assert.match(doc.getElementById('projectAssignHint').textContent, /Role "right" is a Demo 2 board: assign it from the Demo 2 dashboard/);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('boards: with no paired boards the hint offers the single-board mode', async () => {
  const routes = listedProject({}, {devices: []});
  const {doc, errors} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  assert.equal(doc.querySelectorAll('#projectBoards .board-card').length, 0);
  assert.match(doc.getElementById('projectAssignHint').textContent, /No paired boards yet/);
  assert.equal(doc.getElementById('projectGoSingle').hidden, false);
  doc.getElementById('projectGoSingle').click();
  assert.equal(doc.body.dataset.mode, 'single');
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('boards: the cards follow the registry while the multi-board flow is open, and catch up when it reopens', async () => {
  let online = true;
  const routes = {...listedProject(), '/api/devices': () => { const d = DEVICES(1); d.devices[0].online = online; return d; }};
  const {doc, errors} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  const dotOf = () => doc.querySelector('#projectBoards .board-card .dot').className;
  assert.equal(dotOf(), 'dot online');
  online = false;
  await wait(200);
  assert.equal(dotOf(), 'dot offline', 'the card followed the registry');
  doc.getElementById('modeSingle').click();
  online = true;
  await wait(200);
  assert.equal(dotOf(), 'dot offline', 'nothing re-renders while the flow is off screen');
  doc.getElementById('modeMulti').click();
  await wait(20);
  assert.equal(dotOf(), 'dot online', 'reopening the flow catches up');
  assert.deepEqual(errors, [], errors.join(' | '));
});

// ---------------------------------------------------------------- what a result is evidence of
function deployingProject(devices, verification = VERIFIED) {
  const assigned = project(1, {assignments: {left: A, right: B}});
  return {...MODE_ROUTES, '/api/devices': devices, '/api/projects': [assigned], '/api/projects/p1': assigned,
          '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready', {assignments: {left: A, right: B}}),
          '/api/projects/p1/revisions/1/deploy': {status: 202, body: {id: 'g1', group: groupView('queued', ['queued', 'queued'])}},
          '/api/group-deployments/g1': groupView('succeeded', ['succeeded', 'succeeded'], {verification}), '/api/group-deployments': []};
}

test('status: simulated or unknown boards never read as hardware', async () => {
  const simulated = DEVICES(1);
  simulated.devices[0].simulated = true;
  const a = await bootDashboard(1, {routes: deployingProject(simulated), hash: '#multi-board'});
  a.doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  a.doc.getElementById('projectFlash').click();
  await wait(200);
  assert.equal(a.doc.getElementById('projectBadge').textContent, 'Verified');
  assert.match(a.doc.getElementById('projectCheckedBy').textContent, /Checked by this backend with simulated boards\. Nothing here ran on hardware/);
  const b = await bootDashboard(1, {routes: deployingProject({devices: [boardRecord(A, 'Board A', 1, '10.0.0.5')]}), hash: '#multi-board'});
  b.doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  b.doc.getElementById('projectFlash').click();
  await wait(200);
  assert.match(b.doc.getElementById('projectCheckedBy').textContent, /not listed on this page, so this is not hardware evidence/);
  assert.deepEqual(a.errors.concat(b.errors), []);
});

test('status: switching modes during a deployment keeps it polling and the state intact', async () => {
  const routes = {...deployingProject(DEVICES(1)),
                  '/api/group-deployments/g1': sequence([groupView('deploying', ['deploying', 'queued']), groupView('deploying', ['succeeded', 'deploying']),
                                                         groupView('succeeded', ['succeeded', 'succeeded'], {verification: VERIFIED})])};
  const {doc, errors} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  doc.getElementById('projectFlash').click();
  await wait(12);
  assert.equal(doc.getElementById('projectBadge').textContent, 'Deploying');
  doc.getElementById('modeSingle').click();
  await wait(250);
  doc.getElementById('modeMulti').click();
  assert.equal(doc.getElementById('projectBadge').textContent, 'Verified', 'the deployment finished while the flow was off screen');
  assert.deepEqual([...doc.querySelectorAll('#projectRoles .cell-deploy .cell-state')].map(c => c.textContent), ['Done', 'Done']);
  assert.deepEqual([...doc.querySelectorAll('#projectRoles .cell-link .cell-state')].map(c => c.textContent), ['Connected', 'Connected']);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('the Developer SDK card lists the links, the connections this backend offers and the two kinds of verification', async () => {
  const {doc, errors} = await bootDashboard(1, {routes: MODE_ROUTES});
  assert.equal(doc.body.dataset.mode, 'single');
  assert.equal(doc.getElementById('sdkPanel').hidden, false, 'visible in single mode too');
  assert.equal(doc.getElementById('sdkTransports').hidden, false);
  assert.deepEqual([...doc.querySelectorAll('#sdkTransports li')].map(li => li.textContent), ['ESP-NOW, up to 4 boards', 'Wi-Fi LAN, up to 4 boards', 'Bluetooth LE, up to 3 boards']);
  assert.match(doc.getElementById('sdkSoftware').textContent, /compiled[\s\S]*verified by asking the boards whether they talk/);
  assert.equal(doc.getElementById('projectHardwareStatus').hidden, false);
  assert.match(doc.getElementById('projectHardwareStatus').textContent, /No physical two-board run has been recorded yet/);
  for (const id of ['sdkReadme', 'sdkApi', 'sdkHeaders', 'sdkExampleEspNow', 'sdkExampleWifi', 'sdkExampleBle']) {
    assert.ok(doc.getElementById(id).href.startsWith('https://github.com/rohanpk2/atech/'), `${id} links into the repository`);
  }
  assert.deepEqual(errors, [], errors.join(' | '));
});

// ---------------- the review's fix pass
test('fix: assigning a board while the builds run keeps the revision polling, and reselecting runs one loop', async () => {
  const calls = [];
  let current = project(1);
  let revisionAnswer = sequence([...Array(6).fill(revisionView(1, 'compiling', 'queued')), revisionView(1, 'ready', 'ready')]);
  const routes = {
    ...MODE_ROUTES, '/api/devices': DEVICES(1), '/api/projects': () => [current], '/api/projects/p1': () => current,
    '/api/projects/p1/revisions/1': () => revisionAnswer(),
    '/api/projects/p1/assign': (init, body) => { current = {...current, assignments: {...current.assignments, [body.role]: body.deviceId}}; return current; },
    '/api/group-deployments': [],
  };
  const {doc, errors, window} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(40);
  const runs = doc.querySelector('#projectBoards .board-card select');
  runs.value = 'left';
  runs.dispatchEvent(new window.Event('change'));
  await wait(400);
  assert.deepEqual([...doc.querySelectorAll('#projectRoles .cell-build .cell-state')].map(c => c.textContent), ['Ready', 'Ready'], 'the builds were followed to the end');
  assert.ok(calls.filter(c => c.url === '/api/projects/p1/revisions/1').length >= 7, 'the revision kept being polled after the assignment');
  // reselecting the project while a loop runs does not double the polling
  current = project(1);
  revisionAnswer = () => revisionView(1, 'compiling', 'queued');
  doc.getElementById('projectList').querySelector('button').click();
  await wait(10);
  doc.getElementById('projectList').querySelector('button').click();
  const before = calls.filter(c => c.url === '/api/projects/p1/revisions/1').length;
  await wait(160);
  const polled = calls.filter(c => c.url === '/api/projects/p1/revisions/1').length - before;
  assert.ok(polled >= 3 && polled <= 7, `one loop polls about five times in 160 ms at 30 ms; saw ${polled}`);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('fix: cloud boards that report every poll keep their cards, the picker keeps focus, presence updates in place', async () => {
  let seen = 0;
  let online = true;
  const cloudBoard = () => {
    const b = boardRecord(A, 'Board A', 1, '');
    b.via = 'cloud'; b.host = ''; b.online = online;
    b.cloud = {registered: true, online, lastSeenAt: new Date(Date.now() - (seen++) * 1000).toISOString()};
    return {devices: [b]};
  };
  const routes = {...listedProject(), '/api/devices': cloudBoard, '/api/projects/p1/assign': () => project(1, {assignments: {left: A}})};
  const {doc, errors, window} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  const select = doc.querySelector('#projectBoards .board-card select');
  assert.match(doc.querySelector('#projectBoards .presence').textContent, /Online via the cloud, seen/);
  select.focus();
  assert.equal(doc.activeElement, select);
  await wait(150);
  assert.ok(doc.contains(select), 'a changing lastSeenAt does not rebuild the cards');
  assert.equal(doc.activeElement, select, 'focus stays on the picker');
  select.value = 'left';
  select.dispatchEvent(new window.Event('change'));
  await wait(80);
  const after = doc.querySelector('#projectBoards .board-card select');
  assert.equal(after.value, 'left');
  assert.equal(doc.activeElement, after, 'focus returns to the picker after an assignment');
  online = false;
  await wait(150);
  assert.ok(doc.contains(after), 'a real change waits while the picker has focus');
  after.blur();
  await wait(150);
  assert.ok(doc.querySelector('#projectBoards .board-card .dot.offline'), 'once focus leaves, the cards follow the registry');
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('fix: a move whose second step fails says both facts and shows the cleared state', async () => {
  let current = project(1, {assignments: {left: A}});
  const routes = {...listedProject({assignments: {left: A}}), '/api/projects/p1': () => current,
    '/api/projects/p1/assign': (init, body) => {
      if (body.deviceId === null) { current = {...current, assignments: {}}; return current; }
      return {status: 409, body: {error: 'role busy'}};
    }};
  const {doc, errors, window} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  const select = doc.querySelector('#projectBoards .board-card select');
  select.value = 'right';
  select.dispatchEvent(new window.Event('change'));
  await wait(100);
  assert.match(doc.getElementById('projectStatus').textContent, /Board A no longer runs "left" and could not take "right": role busy/);
  assert.equal(doc.querySelector('#projectBoards .board-card select').value, '', 'the card shows what the backend holds');
  assert.match(doc.querySelector('#projectRoles .board-row .cell-role').textContent, /no board yet/, 'the row shows the cleared role');
  assert.match(doc.getElementById('projectAssignHint').textContent, /Give a board to "left" and "right"/);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('fix: the SDK card hides a column whose data the backend does not report', async () => {
  const a = await bootDashboard(2, {routes: {}});
  assert.equal(a.doc.getElementById('sdkTransports').parentElement.hidden, true, 'no heading over an empty list');
  assert.equal(a.doc.getElementById('projectHardwareStatus').parentElement.hidden, true);
  const b = await bootDashboard(1, {routes: MODE_ROUTES});
  assert.equal(b.doc.getElementById('sdkTransports').parentElement.hidden, false);
  assert.equal(b.doc.getElementById('projectHardwareStatus').parentElement.hidden, false);
  const c = await bootDashboard(1, {routes: {...MODE_ROUTES, '/api/hardware-acceptance': {status: 500, body: {}}}});
  assert.equal(c.doc.getElementById('projectHardwareStatus').parentElement.hidden, true);
  assert.deepEqual(a.errors.concat(b.errors, c.errors), []);
});

test('fix: a selected project keeps its plan when the prompt box is touched; a changed prompt hides the stale plan', async () => {
  const {doc, errors, window} = await bootDashboard(1, {routes: listedProject(), hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  assert.equal(doc.getElementById('projectPreview').hidden, false);
  const prompt = doc.getElementById('projectPrompt');
  assert.equal(prompt.value, PROMPT, 'the prompt box shows the project\'s brief');
  prompt.dispatchEvent(new window.Event('input'));
  assert.equal(doc.getElementById('projectPreview').hidden, false, 'an unchanged prompt keeps the plan');
  prompt.value = `${PROMPT} And a buzzer.`;
  prompt.dispatchEvent(new window.Event('input'));
  assert.equal(doc.getElementById('projectPreview').hidden, true, 'a new brief is a new plan');
  assert.equal(doc.getElementById('projectTopology').hidden, true);
  assert.equal(doc.getElementById('projectCreate').disabled, true);
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('fix: planning again after a project exists starts over, and Create makes one project per plan', async () => {
  const calls = [];
  const base = project(1);
  const routes = {...MODE_ROUTES, '/api/devices': DEVICES(1), '/api/projects': [], '/api/projects/p1': base,
    '/api/projects/plan': (init, body) => (body && body.dryRun ? {manifest: manifest(1), model: 'm'} : {status: 202, body: {project: base, rev: 1, builds: {left: 'j1', right: 'j2'}, manifest: manifest(1)}}),
    '/api/projects/p1/revisions/1': revisionView(1, 'ready', 'ready'), '/api/group-deployments': []};
  const {doc, errors} = await bootDashboard(1, {routes, calls, hash: '#multi-board'});
  doc.getElementById('projectPrompt').value = PROMPT;
  doc.getElementById('projectPlan').click();
  await wait(60);
  doc.getElementById('projectCreate').click();
  await wait(120);
  assert.equal(doc.querySelectorAll('#projectRoles .board-row').length, 2);
  assert.equal(doc.getElementById('projectCreate').disabled, true);
  doc.getElementById('projectCreate').click();
  await wait(60);
  assert.equal(calls.filter(c => c.url === '/api/projects/plan' && !(c.body && c.body.dryRun)).length, 1, 'a disabled button creates nothing');
  doc.getElementById('projectPlan').click();
  await wait(60);
  assert.equal(doc.querySelectorAll('#projectRoles .board-row').length, 0, 'a new plan is a new project: the old rows go');
  assert.equal(doc.getElementById('projectCreate').disabled, false);
  assert.equal(doc.getElementById('projectStepPlan').dataset.state, 'active');
  assert.deepEqual(errors, [], errors.join(' | '));
});

test('fix: a selected project never adopts another project\'s deployment', async () => {
  const stray = groupView('succeeded', ['succeeded', 'succeeded'], {verification: VERIFIED, projectId: 'p9', projectName: 'Other'});
  const routes = {...listedProject(), '/api/group-deployments': [stray]};
  const {doc, errors} = await bootDashboard(1, {routes, hash: '#multi-board'});
  doc.getElementById('projectList').querySelector('button').click();
  await wait(100);
  assert.equal(doc.getElementById('projectBadge').textContent, 'Built');
  assert.deepEqual([...doc.querySelectorAll('#projectRoles .cell-deploy .cell-state')].map(c => c.textContent), ['Not deployed', 'Not deployed']);
  assert.equal(doc.getElementById('projectStepDeploy').dataset.state, 'todo');
  assert.deepEqual(errors, [], errors.join(' | '));
});
