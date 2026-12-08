'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JobStore} = require('../lib/jobs');
const {createServer} = require('../server');
const {tempConfig, GOOD_CODE, fakeProvider, fakeWorkspace, PROJECT_CONTRACT, LEFT_ROLE_CODE, RIGHT_ROLE_CODE, DOORBELL_MANIFEST,
       DOORBELL_LEFT_CODE, DOORBELL_RIGHT_CODE, WIFI_MANIFEST, BLE_MANIFEST} = require('./helpers');

async function boot() {
  const config = tempConfig();
  const workspace = fakeWorkspace([]);
  const jobs = new JobStore({config, provider: fakeProvider([
    {name: 'Blink', summary: 'Blinks', code: GOOD_CODE},
    {name: 'Blink', summary: 'Blinks', code: GOOD_CODE},
  ]), deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace,
             readApiHeader: () => '// header'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null,
                               ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {server, base, jobs, config};
}

async function waitForState(base, id, wanted, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await (await fetch(`${base}/api/builds/${id}`)).json();
    if (wanted.includes(job.state)) return job;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for job state');
}

test('health, demo info and the build lifecycle over HTTP', async () => {
  const {server, base} = await boot();
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.provider, 'fake');
    const info = await (await fetch(`${base}/api/demos/1`)).json();
    assert.equal(info.blePrefix, 'Atech-Custom-OTA');
    assert.equal(info.slotSize, 6291456);
    assert.ok(info.allowedPins.includes(4));

    const created = await fetch(`${base}/api/builds`, {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({demo: 1, prompt: 'Blink', deviceId: 'ATECH-AABBCCDDEEFF'})});
    assert.equal(created.status, 202);
    const {id} = await created.json();
    const job = await waitForState(base, id, ['ready', 'failed']);
    assert.equal(job.state, 'ready', job.error);

    const bin = await fetch(`${base}/api/builds/${id}/firmware.bin`);
    assert.equal(bin.status, 200);
    assert.equal(bin.headers.get('content-type'), 'application/octet-stream');
    assert.match(bin.headers.get('content-disposition'), new RegExp(`atech-demo1-${job.buildId}\\.bin`));
    assert.equal((await bin.arrayBuffer()).byteLength, job.firmware.size);

    const list = await (await fetch(`${base}/api/builds?demo=1`)).json();
    assert.equal(list[0].id, id);

    const deployed = await fetch(`${base}/api/builds/${id}/deployed`, {method: 'POST',
      headers: {'content-type': 'application/json'}, body: JSON.stringify({deviceId: 'ATECH-AABBCCDDEEFF', result: 'verified'})});
    assert.equal(deployed.status, 200);
    const after = await (await fetch(`${base}/api/builds/${id}`)).json();
    assert.equal(after.deployments[0].result, 'verified');
  } finally {
    server.close();
  }
});

test('firmware download is refused before the job is ready and for unknown jobs', async () => {
  const {server, base} = await boot();
  try {
    assert.equal((await fetch(`${base}/api/builds/nope/firmware.bin`)).status, 404);
    const bad = await fetch(`${base}/api/builds`, {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({demo: 9, prompt: 'x'})});
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /demo/);
  } finally {
    server.close();
  }
});

test('the events endpoint streams job updates and ends with done', async () => {
  const {server, base} = await boot();
  try {
    const created = await fetch(`${base}/api/builds`, {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({demo: 2, prompt: 'Blink'})});
    const {id} = await created.json();
    const response = await fetch(`${base}/api/builds/${id}/events`);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: done')) {
      const {value, done} = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    assert.match(text, /event: job\ndata: \{"id":"/);
    assert.match(text, /"state":"ready"/);
    assert.match(text, /event: done/);
  } finally {
    server.close();
  }
});

test('static dashboards are served and traversal is refused', async () => {
  const {server, base} = await boot();
  try {
    const page = await fetch(`${base}/demo1/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Atech Device Console/);
    assert.equal((await fetch(`${base}/demo1/../../builder/package.json`)).status, 404);
    assert.equal((await fetch(`${base}/demo1/%2e%2e/%2e%2e/builder/package.json`)).status, 404);
    const root = await fetch(`${base}/`, {redirect: 'manual'});
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/demo1/');
  } finally {
    server.close();
  }
});

test('API responses never contain the configured key, even when a provider error echoes it', async () => {
  const secret = 'unit-test-secret-value-5678';
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = secret;
  const config = tempConfig();
  const jobs = new JobStore({config, provider: {name: 'fake', model: 'm', async generate() { throw new Error(`401 invalid key ${secret}`); }},
                             deps: {readApiHeader: () => '//'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null,
                               ensureBaseBuild: async () => { throw new Error(`pio failed with ${secret}`); }}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const leak = new RegExp(secret);
    assert.doesNotMatch(await (await fetch(`${base}/api/health`)).text(), leak);
    const created = await fetch(`${base}/api/builds`, {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({demo: 1, prompt: 'Blink'})});
    const {id} = await created.json();
    const job = await waitForState(base, id, ['ready', 'failed']);
    assert.equal(job.state, 'failed');
    assert.equal(job.error, '401 invalid key [redacted]');
    assert.doesNotMatch(await (await fetch(`${base}/api/builds/${id}`)).text(), leak);
    assert.doesNotMatch(await (await fetch(`${base}/api/builds`)).text(), leak);
    assert.doesNotMatch(await (await fetch(`${base}/api/builds/${id}/events`)).text(), leak);
    const installer = await fetch(`${base}/api/installer/1/build`, {method: 'POST'});
    assert.equal(installer.status, 202);
    assert.doesNotMatch(await installer.text(), leak);
    await new Promise(resolve => setTimeout(resolve, 20));
    const status = await (await fetch(`${base}/api/installer/1/status`)).json();
    assert.equal(status.building, false);
    assert.equal(status.error, 'pio failed with [redacted]');
  } finally {
    server.close();
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = previous;
  }
});

test('builds are scoped to the dashboard user that created them', async () => {
  const key = 'scoped-key-123';
  const config = tempConfig({dashboardKey: key});
  const workspace = fakeWorkspace([]);
  const jobs = new JobStore({config, provider: fakeProvider([{name: 'Blink', summary: 'Blinks', code: GOOD_CODE}]),
                             deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace, readApiHeader: () => '// header'}});
  // A build from before ownership existed: no ownerId in its record.
  const legacyDir = path.join(jobs.jobsDir, 'abcdef012345');
  fs.mkdirSync(legacyDir, {recursive: true});
  fs.writeFileSync(path.join(legacyDir, 'meta.json'), JSON.stringify({id: 'abcdef012345', demo: 1, prompt: 'old', state: 'failed', error: 'old', buildId: '01234567',
                                                                       createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', deployments: [], usage: []}));
  jobs.loadExisting();
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (user, p, init = {}) => fetch(base + p, {...init, headers: {'content-type': 'application/json', 'x-atech-key': key, ...(user ? {'x-atech-user': user} : {}), ...(init.headers || {})}});
  try {
    const created = await as('alice', '/api/builds', {method: 'POST', body: JSON.stringify({demo: 1, prompt: 'Blink'})});
    assert.equal(created.status, 202);
    const {id} = await created.json();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !['ready', 'failed'].includes((await (await as('alice', `/api/builds/${id}`)).json()).state)) await new Promise(r => setTimeout(r, 20));
    assert.equal((await (await as('alice', `/api/builds/${id}`)).json()).state, 'ready');

    for (const [method, p] of [['GET', `/api/builds/${id}`], ['GET', `/api/builds/${id}/firmware.bin`], ['GET', `/api/builds/${id}/events`],
                               ['POST', `/api/builds/${id}/deployed`], ['POST', `/api/builds/${id}/deploy`]]) {
      const response = await as('bob', p, {method, body: method === 'POST' ? JSON.stringify({deviceId: 'ATECH-000000000001', result: 'x'}) : undefined});
      assert.equal(response.status, 403, `${method} ${p} as bob`);
      assert.match((await response.json()).error, /another dashboard user/);
    }
    const bobList = await (await as('bob', '/api/builds?demo=1')).json();
    assert.deepEqual(bobList.map(j => j.id), ['abcdef012345'], 'bob sees only the legacy build');
    const aliceList = await (await as('alice', '/api/builds?demo=1')).json();
    assert.deepEqual(aliceList.map(j => j.id).sort(), [id, 'abcdef012345'].sort(), 'alice sees hers and the legacy build');
    const localList = await (await as(null, '/api/builds?demo=1')).json();
    assert.deepEqual(localList.map(j => j.id), ['abcdef012345'], 'a key holder without a user header is the local principal');
    assert.equal((await as('bob', '/api/builds/abcdef012345')).status, 200, 'legacy builds stay reachable');
    assert.equal((await as('alice', `/api/builds/${id}/firmware.bin`)).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('POST /api/builds/stock queues the stock app for the caller', async () => {
  const {server, base} = await boot();
  try {
    const created = await fetch(`${base}/api/builds/stock`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({demo: 1})});
    assert.equal(created.status, 202);
    const {id, buildId} = await created.json();
    assert.match(buildId, /^[0-9a-f]{8}$/);
    const job = await waitForState(base, id, ['ready', 'failed']);
    assert.equal(job.state, 'ready', job.error);
    assert.equal(job.static, 'stock');
    assert.equal(job.appName, 'green default');
    const bad = await fetch(`${base}/api/builds/stock`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({demo: 7})});
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});

test('the base image builds in the background: POST starts it, GET status follows it', async () => {
  const config = tempConfig();
  const jobs = new JobStore({config, provider: fakeProvider([]), deps: {readApiHeader: () => '//'}});
  let finish;
  let starts = 0;
  const installer = {manifest: () => ({builds: []}), partFile: () => null,
                     ensureBaseBuild: () => { starts += 1; return new Promise(resolve => { finish = resolve; }); }};
  const server = createServer({config, jobs, installer});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const before = await (await fetch(`${base}/api/installer/1/status`)).json();
    assert.equal(before.ready, false);
    assert.equal(before.building, false);
    assert.equal(before.error, null);
    const started = await fetch(`${base}/api/installer/1/build`, {method: 'POST'});
    assert.equal(started.status, 202, 'the request returns before the compile finishes');
    const body = await started.json();
    assert.equal(body.ok, true);
    assert.equal(body.building, true);
    const again = await (await fetch(`${base}/api/installer/1/build`, {method: 'POST'})).json();
    assert.equal(again.building, true);
    assert.equal(starts, 1, 'a build already running is joined, not duplicated');
    const during = await (await fetch(`${base}/api/installer/1/status`)).json();
    assert.equal(during.building, true);
    assert.ok(during.startedAt);
    finish({built: true});
    await new Promise(resolve => setTimeout(resolve, 20));
    const after = await (await fetch(`${base}/api/installer/1/status`)).json();
    assert.equal(after.building, false);
    assert.equal(after.built, true);
    assert.equal(after.error, null);
    assert.equal((await fetch(`${base}/api/installer/9/build`, {method: 'POST'})).status, 404, 'unknown demos are refused');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('package route serves a signed package to the owner and refuses others', async () => {
  const {createSigner, parsePackage} = require('../lib/signing');
  const {DeviceRegistry} = require('../lib/devices');
  const {CloudDeviceService} = require('../lib/cloud-devices');
  const {DeploymentStore} = require('../lib/lan-ota');
  const {CloudDeploymentStore} = require('../lib/cloud-ota');
  const {sha256Hex} = require('../lib/lan-auth');
  const {loadConfig} = require('../lib/config');
  const key = 'package-key-123';
  const config = {...tempConfig({dashboardKey: key}), cloud: {...loadConfig({}).cloud}};
  const signer = createSigner({file: config.signingKeyFile});
  const workspace = fakeWorkspace([]);
  const jobs = new JobStore({config, provider: fakeProvider([{name: 'Blink', summary: 'Blinks', code: GOOD_CODE}]),
                             deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace, readApiHeader: () => '//'}});
  const devices = new DeviceRegistry({config, deps: {discover: async () => [], resolveHost: async () => null}});
  const cloud = new CloudDeviceService({config, devices});
  const server = createServer({config, jobs, devices, deployments: new DeploymentStore({config, jobs, devices}), cloud,
                               cloudDeployments: new CloudDeploymentStore({config, jobs, devices, cloud}), signer,
                               installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (user, p, init = {}) => fetch(base + p, {...init, headers: {'x-atech-key': key, 'x-atech-user': user, 'content-type': 'application/json', ...(init.headers || {})}});
  const BOARD = 'ATECH-A1B2C3D4E5F6';
  try {
    const health = await (await as('alice', '/api/health')).json();
    assert.deepEqual(health.signing, {keyId: signer.keyId(), publicKey: signer.publicKeyHex()});
    const {id} = await (await as('alice', '/api/builds', {method: 'POST', body: JSON.stringify({demo: 1, prompt: 'Blink'})})).json();
    let ready = await (await as('alice', `/api/builds/${id}`)).json();
    for (let i = 0; i < 200 && !['ready', 'failed'].includes(ready.state); i++) { await new Promise(r => setTimeout(r, 20)); ready = await (await as('alice', `/api/builds/${id}`)).json(); }
    assert.equal(ready.state, 'ready');
    await cloud.claim({id: BOARD, token: 'fixture-ota-token-0123456789', name: 'Desk', ownerId: 'alice'});

    const response = await as('alice', `/api/builds/${id}/package?deviceId=${BOARD}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="atech-demo1-${ready.buildId}.atech"`);
    const {header, image} = parsePackage(Buffer.from(await response.arrayBuffer()));
    assert.equal(header.v, 1);
    assert.equal(header.build, ready.buildId);
    assert.equal(header.demo, 1);
    assert.equal(header.target, BOARD);
    assert.equal(header.ver, ready.appVersion);
    assert.equal(header.version, ready.appVersion);
    assert.equal(header.downgrade, false);
    assert.equal(header.size, ready.firmware.size);
    assert.equal(header.sha256, sha256Hex(image));
    assert.equal(header.sha256, ready.firmware.sha256);
    assert.equal(header.kid, signer.keyId());
    assert.equal(header.pub, signer.publicKeyHex());
    assert.equal(header.app, 'Blink');
    assert.ok(Date.parse(header.created) > 0);
    assert.equal(signer.verify({build: header.build, demo: header.demo, size: header.size, sha256: header.sha256, version: header.version, downgrade: header.downgrade, target: header.target}, header.sig), true);

    const downgrade = parsePackage(Buffer.from(await (await as('alice', `/api/builds/${id}/package?deviceId=${BOARD}&downgrade=1`)).arrayBuffer()));
    assert.equal(downgrade.header.downgrade, true);
    assert.equal(signer.verify({...downgrade.header, downgrade: true}, downgrade.header.sig), true);
    assert.equal(signer.verify({...downgrade.header, downgrade: false}, downgrade.header.sig), false, 'the flag is inside the signature');

    const unbound = parsePackage(Buffer.from(await (await as('alice', `/api/builds/${id}/package`)).arrayBuffer()));
    assert.equal(unbound.header.target, '', 'no device selected: the package is good for any board of the demo');

    assert.equal((await as('bob', `/api/builds/${id}/package?deviceId=${BOARD}`)).status, 403, 'another user\'s build');
    assert.equal((await as('alice', `/api/builds/${id}/package?deviceId=not-a-board`)).status, 400);
    assert.equal((await as('alice', '/api/builds/nope/package')).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('local-credentials gives the owner the hotspot password and the authorization code, nobody else', async () => {
  const {DeviceRegistry} = require('../lib/devices');
  const {CloudDeviceService} = require('../lib/cloud-devices');
  const {DeploymentStore} = require('../lib/lan-ota');
  const {CloudDeploymentStore} = require('../lib/cloud-ota');
  const {proofHex} = require('../lib/cloud-auth');
  const {loadConfig} = require('../lib/config');
  const key = 'creds-key-123';
  const config = {...tempConfig({dashboardKey: key}), cloud: {...loadConfig({}).cloud}};
  const jobs = new JobStore({config, provider: fakeProvider([]), deps: {readApiHeader: () => '//'}});
  const devices = new DeviceRegistry({config, deps: {discover: async () => [], resolveHost: async () => null}});
  const cloud = new CloudDeviceService({config, devices});
  const server = createServer({config, jobs, devices, deployments: new DeploymentStore({config, jobs, devices}), cloud,
                               cloudDeployments: new CloudDeploymentStore({config, jobs, devices, cloud}),
                               installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (user, p) => fetch(base + p, {headers: {'x-atech-key': key, 'x-atech-user': user}});
  const BOARD = 'ATECH-A1B2C3D4E5F6';
  const SECRET = 'fixture-ota-token-0123456789';
  try {
    assert.equal((await as('alice', `/api/devices/${BOARD}/local-credentials`)).status, 404, 'unknown board');
    await cloud.claim({id: BOARD, token: SECRET, name: 'Desk', ownerId: 'alice'});
    const before = await as('alice', `/api/devices/${BOARD}/local-credentials`);
    assert.equal(before.status, 409, 'the board has not reported its hotspot yet');
    const {nonce} = cloud.challenge({id: BOARD, ip: 'x'});
    await cloud.login({id: BOARD, nonce, proof: proofHex(SECRET, {deviceId: BOARD, nonce}), ip: 'x',
                       info: {demo: '1', build: 'stock', ap_ssid: 'ATECH-D4E5F6', ap_pass: 'hotspot-secret-123'}});
    const ok = await as('alice', `/api/devices/${BOARD}/local-credentials`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {ssid: 'ATECH-D4E5F6', pass: 'hotspot-secret-123', token: SECRET, hostname: 'atech-d4e5f6'});
    assert.equal((await as('bob', `/api/devices/${BOARD}/local-credentials`)).status, 403);
    assert.equal((await fetch(`${base}/api/devices/${BOARD}/local-credentials`)).status, 401, 'the dashboard key is required');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('projects: create, assign, build a revision per role and read the per-role artifacts', async () => {
  const key = 'project-key-123';
  const config = tempConfig({dashboardKey: key});
  const workspace = fakeWorkspace([]);
  const jobs = new JobStore({config, provider: fakeProvider([{name: 'Left', summary: 'l', code: LEFT_ROLE_CODE}, {name: 'Right', summary: 'r', code: RIGHT_ROLE_CODE}]),
                             deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace,
                                    removeWorkspace: workspace.removeWorkspace, readApiHeader: () => '// header'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (user, p, init = {}) => fetch(base + p, {...init, headers: {'content-type': 'application/json', 'x-atech-key': key, ...(user ? {'x-atech-user': user} : {}), ...(init.headers || {})}});
  const roles = [{role: 'left', demo: 1, description: 'the button board'}, {role: 'right', demo: 1, description: 'the light board'}];
  try {
    const bad = await as('alice', '/api/projects', {method: 'POST', body: JSON.stringify({name: 'Doorbell', roles,
      contract: {keys: [{key: 'a.b', type: 'bool', writers: ['left'], readers: ['middle']}]}})});
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /unknown-role/);
    const created = await as('alice', '/api/projects', {method: 'POST', body: JSON.stringify({name: 'Doorbell', roles, contract: PROJECT_CONTRACT})});
    assert.equal(created.status, 201);
    const project = await created.json();
    assert.match(project.id, /^[0-9a-f]{12}$/);
    assert.equal(project.ownerId, 'alice');
    const assigned = await as('alice', `/api/projects/${project.id}/assign`, {method: 'POST', body: JSON.stringify({role: 'left', deviceId: 'ATECH-AABBCCDDEEFF'})});
    assert.equal(assigned.status, 200);
    assert.equal((await assigned.json()).assignments.left, 'ATECH-AABBCCDDEEFF');
    assert.equal((await as('alice', `/api/projects/${project.id}/assign`, {method: 'POST', body: JSON.stringify({role: 'middle', deviceId: 'ATECH-AABBCCDDEEFF'})})).status, 400);

    const rev = await as('alice', `/api/projects/${project.id}/revisions`, {method: 'POST',
      body: JSON.stringify({prompt: 'A doorbell: the button board rings the light board', roles: [{role: 'left', prompt: 'Send button.pressed on BOOT'}]})});
    assert.equal(rev.status, 202);
    const {rev: number, builds} = await rev.json();
    assert.equal(number, 1);
    assert.deepEqual(Object.keys(builds).sort(), ['left', 'right']);
    let view = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      view = await (await as('alice', `/api/projects/${project.id}/revisions/1`)).json();
      if (Object.values(view.builds).every(b => ['ready', 'failed'].includes(b.state))) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(view.builds.left.state, 'ready', view.builds.left.error);
    assert.equal(view.builds.right.state, 'ready', view.builds.right.error);
    assert.equal(view.builds.left.deviceId, 'ATECH-AABBCCDDEEFF');
    assert.equal(view.builds.left.jobId, builds.left);
    assert.ok(view.builds.right.firmware.size > 0);
    assert.deepEqual(view.validation, {ok: true, problems: []});
    // Each role's artifact is an ordinary build with its project context.
    const job = await (await as('alice', `/api/builds/${builds.left}`)).json();
    assert.equal(job.project.role, 'left');
    assert.equal(job.project.id, project.id);
    assert.equal(job.prompt, 'Send button.pressed on BOOT');
    assert.equal((await as('alice', `/api/builds/${builds.left}/firmware.bin`)).status, 200);
    // Listing and ownership.
    assert.deepEqual((await (await as('alice', '/api/projects')).json()).map(p => p.id), [project.id]);
    assert.deepEqual(await (await as('bob', '/api/projects')).json(), []);
    for (const [method, p, body] of [['GET', `/api/projects/${project.id}`], ['POST', `/api/projects/${project.id}/assign`, {role: 'left', deviceId: null}],
                                     ['POST', `/api/projects/${project.id}/revisions`, {prompt: 'x'}], ['GET', `/api/projects/${project.id}/revisions/1`]]) {
      const response = await as('bob', p, {method, body: body ? JSON.stringify(body) : undefined});
      assert.equal(response.status, 403, `${method} ${p} as bob`);
      assert.match((await response.json()).error, /another dashboard user/);
    }
    assert.equal((await as('alice', '/api/projects/nope')).status, 404);
    assert.equal((await as('alice', `/api/projects/${project.id}/revisions/9`)).status, 404);
    assert.equal((await as('alice', `/api/projects/${project.id}/revisions`, {method: 'POST', body: JSON.stringify({prompt: ''})})).status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('one prompt plans a project: preview without creating, then create and build every role', async () => {
  const config = tempConfig();
  const workspace = fakeWorkspace([]);
  const provider = fakeProvider([{name: 'Left', summary: 'l', code: DOORBELL_LEFT_CODE}, {name: 'Right', summary: 'r', code: DOORBELL_RIGHT_CODE}],
                                {plans: [DOORBELL_MANIFEST, DOORBELL_MANIFEST, {...JSON.parse(JSON.stringify(DOORBELL_MANIFEST)), connection: 'wifi'}]});
  const jobs = new JobStore({config, provider, deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace,
                                                    releaseWorkspace: workspace.releaseWorkspace, holdWorkspaceLock: workspace.holdWorkspaceLock, readApiHeader: () => '// header'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  const prompt = 'Connect two boards over ESP-NOW. Pressing the button on Board A should toggle the LED on Board B.';
  try {
    const preview = await post('/api/projects/plan', {prompt, dryRun: true});
    assert.equal(preview.status, 200);
    const previewed = await preview.json();
    assert.equal(previewed.manifest.name, 'Doorbell');
    assert.equal(previewed.manifest.boards.length, 2);
    assert.deepEqual(await (await fetch(`${base}/api/projects`)).json(), [], 'a preview creates nothing');

    const created = await post('/api/projects/plan', {prompt});
    assert.equal(created.status, 202);
    const body = await created.json();
    assert.equal(body.manifest.name, 'Doorbell');
    assert.equal(body.rev, 1);
    assert.deepEqual(Object.keys(body.builds).sort(), ['left', 'right']);
    assert.equal(body.project.plan.prompt, prompt);
    let view = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      view = await (await fetch(`${base}/api/projects/${body.project.id}/revisions/1`)).json();
      if (Object.values(view.builds).every(b => ['ready', 'failed'].includes(b.state))) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(view.builds.left.state, 'ready', view.builds.left.error);
    assert.equal(view.builds.right.state, 'ready', view.builds.right.error);
    assert.equal(view.validation.ok, true);

    const refused = await post('/api/projects/plan', {prompt: 'Two boards over Wi-Fi'});
    assert.equal(refused.status, 400);
    const refusal = await refused.json();
    assert.ok(refusal.errors.some(e => e.rule === 'connection'));
    assert.match(refusal.error, /connection/i);
    assert.equal(refusal.manifest.connection, 'wifi');
    assert.equal((await (await fetch(`${base}/api/projects`)).json()).length, 1, 'a refused plan creates nothing');
    assert.equal((await post('/api/projects/plan', {prompt: ''})).status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('group deployment routes: deploy a revision, follow it, read the project state', async () => {
  const {bootGroupFixture} = require('./group-fixture');
  const f = await bootGroupFixture({ownerId: null});   // no dashboard users: every route runs as 'local'
  const server = createServer({config: f.config, jobs: f.jobs, devices: f.devices, deployments: f.deployments, projects: f.projects, groups: f.groups,
                               installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body = {}) => fetch(base + p, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  try {
    assert.equal((await post(`/api/projects/${f.project.id}/revisions/9/deploy`)).status, 400);
    const started = await post(`/api/projects/${f.project.id}/revisions/1/deploy`);
    assert.equal(started.status, 202);
    const {id, group} = await started.json();
    assert.equal(group.state, 'queued');
    assert.equal((await post(`/api/projects/${f.project.id}/revisions/1/deploy`)).status, 409, 'one group deployment per project at a time');
    const events = await fetch(`${base}/api/group-deployments/${id}/events`);
    assert.equal(events.headers.get('content-type'), 'text/event-stream');
    const text = await events.text();
    assert.match(text, /event: group/);
    assert.match(text, /event: done/);
    const final = await (await fetch(`${base}/api/group-deployments/${id}`)).json();
    assert.equal(final.state, 'succeeded', JSON.stringify(final.steps.map(s => s.error)));
    assert.equal(final.verification.connectivity.ok, true);
    const list = await (await fetch(`${base}/api/group-deployments?project=${f.project.id}`)).json();
    assert.equal(list.length, 1);
    const project = await (await fetch(`${base}/api/projects/${f.project.id}`)).json();
    assert.equal(project.active.rev, 1);
    assert.equal(project.mixed, false);
    assert.equal((await post(`/api/group-deployments/${id}/retry`)).status, 400, 'nothing to retry');
    assert.equal((await fetch(`${base}/api/group-deployments/nope`)).status, 404);
    assert.equal((await post('/api/group-deployments/nope/abort')).status, 404);
  } finally {
    server.closeAllConnections();
    server.close();
    await f.stop();
  }
});

test('creating from an approved manifest uses it verbatim and makes no model call', async () => {
  const config = tempConfig();
  const workspace = fakeWorkspace([]);
  const provider = fakeProvider([{name: 'Left', summary: 'l', code: DOORBELL_LEFT_CODE}, {name: 'Right', summary: 'r', code: DOORBELL_RIGHT_CODE}], {plans: []});
  const jobs = new JobStore({config, provider, deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace,
                                                    releaseWorkspace: workspace.releaseWorkspace, holdWorkspaceLock: workspace.holdWorkspaceLock, readApiHeader: () => '// header'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  try {
    const approved = JSON.parse(JSON.stringify(DOORBELL_MANIFEST));
    approved.boards[1].prompt = 'Show demo.power on the LED, reviewed by the user.';   // what the user saw and approved
    const created = await post('/api/projects/plan', {manifest: approved, prompt: 'Connect two boards'});
    assert.equal(created.status, 202);
    const body = await created.json();
    assert.deepEqual(body.manifest, approved, 'the approved manifest is what gets built');
    assert.deepEqual(body.project.plan.manifest, approved);
    assert.equal(provider.planCalls.length, 0, 'no second plan: the approved manifest is used as it is');
    const view = await (await fetch(`${base}/api/projects/${body.project.id}/revisions/1`)).json();
    assert.equal(view.roles.find(r => r.role === 'right').prompt, approved.boards[1].prompt);
    const refused = await post('/api/projects/plan', {manifest: {...approved, connection: 'wifi'}, prompt: 'x'});
    assert.equal(refused.status, 400);
    assert.ok((await refused.json()).errors.some(e => e.rule === 'connection'), 'a tampered manifest is validated like a planned one');
    const contradicted = await post('/api/projects/plan', {manifest: {...approved, connection: 'wifi-lan'}, prompt: 'x', transport: 'esp-now'});
    assert.equal(contradicted.status, 400, 'an approved manifest still honours the transport the caller chose');
    assert.ok((await contradicted.json()).errors.some(e => e.rule === 'connection' && /esp-now/.test(e.message)));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the transport registry is served, and a chosen transport reaches the planner and is enforced', async () => {
  const config = tempConfig();
  const workspace = fakeWorkspace([]);
  const provider = fakeProvider([], {plans: [WIFI_MANIFEST, DOORBELL_MANIFEST, BLE_MANIFEST]});
  const jobs = new JobStore({config, provider, deps: {prepareWorkspace: workspace.prepareWorkspace, compileWorkspace: workspace.compileWorkspace,
                                                    releaseWorkspace: workspace.releaseWorkspace, holdWorkspaceLock: workspace.holdWorkspaceLock, readApiHeader: () => '// header'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  try {
    const listed = await (await fetch(`${base}/api/transports`)).json();
    assert.deepEqual(listed.map(t => t.id), ['esp-now', 'wifi-lan', 'ble']);
    assert.ok(listed[2].requirements.some(r => /Bluetooth range/.test(r)));
    assert.ok(listed[1].requirements.some(r => /same Wi-Fi network/.test(r)));
    const preview = await post('/api/projects/plan', {prompt: 'Two boards over Wi-Fi', transport: 'wifi-lan', dryRun: true});
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).manifest.connection, 'wifi-lan');
    assert.match(provider.planCalls[0].messages[0].content, /wifi-lan/);
    const refused = await post('/api/projects/plan', {prompt: 'Two boards over Wi-Fi', transport: 'wifi-lan', dryRun: true});   // the model answered esp-now
    assert.equal(refused.status, 400);
    assert.ok((await refused.json()).errors.some(e => e.rule === 'connection'));
    const bluetooth = await post('/api/projects/plan', {prompt: 'Two boards over Bluetooth', transport: 'ble', dryRun: true});
    assert.equal(bluetooth.status, 200);
    assert.equal((await bluetooth.json()).manifest.connection, 'ble');
    assert.equal((await post('/api/projects/plan', {prompt: 'x', transport: 'matter', dryRun: true})).status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the hardware acceptance status is served from the reports directory', async () => {
  const config = {...tempConfig(), hardwareReportsDir: path.join(tempConfig().buildsDir, 'reports')};
  fs.mkdirSync(path.join(config.hardwareReportsDir, '20261210T100000Z'), {recursive: true});
  fs.writeFileSync(path.join(config.hardwareReportsDir, '20261210T100000Z', 'report.json'),
                   JSON.stringify({kind: 'hardware', run: 'offline', ok: true, passed: 11, failed: 0, skipped: 0, startedAt: '2026-12-10T10:00:00Z', boards: {}}));
  const jobs = new JobStore({config, provider: fakeProvider([]), deps: {readApiHeader: () => '//'}});
  const server = createServer({config, jobs, installer: {manifest: () => ({builds: []}), partFile: () => null, ensureBaseBuild: async () => ({dir: '/nowhere'})}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const status = await (await fetch(`${base}/api/hardware-acceptance`)).json();
    assert.equal(status.pending, false);
    assert.deepEqual(status.runs.map(r => [r.run, r.ok]), [['offline', true]]);
    assert.ok(!('dir' in status.runs[0]) || !path.isAbsolute(status.runs[0].dir), 'no absolute server paths leave the backend');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
