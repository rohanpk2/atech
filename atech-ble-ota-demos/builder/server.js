#!/usr/bin/env node
'use strict';

// Atech AI firmware builder backend. Serves both dashboards, the shared
// browser modules and the JSON API. Dependency-free (node:http).
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {loadConfig, loadDotEnv} = require('./lib/config');
const gpio = require('./lib/gpio-policy');
const {JobStore} = require('./lib/jobs');
const {ProjectStore} = require('./lib/projects');
const {planProject, validateManifest, checkTransportPreference} = require('./lib/planner');
const {publicTransports} = require('./lib/transports');
const {readHardwareStatus} = require('./lib/hardware-status');
const {GroupDeploymentStore, groupFinished} = require('./lib/group-deploy');
const {DeviceRegistry} = require('./lib/devices');
const {DeploymentStore} = require('./lib/lan-ota');
const {CloudDeviceService} = require('./lib/cloud-devices');
const {CloudDeploymentStore} = require('./lib/cloud-ota');
const {createDeviceHandler} = require('./lib/cloud-routes');
const {provisionGrantHex, CloudError} = require('./lib/cloud-auth');
const {createFakeDevice} = require('./lib/fake-device');
const {createFakeCloudDevice} = require('./lib/fake-cloud-device');
const {createSyncBus, createFakeSync} = require('./lib/fake-sync');
const {SYNC_OPS} = require('./lib/lan-auth');
const installerModule = require('./lib/installer');
const {selectProvider} = require('./lib/generate');
const {runPio} = require('./lib/pio');
const {redactSecrets} = require('./lib/redact');
const {createSigner, manifestFor, packageHeader, buildPackage} = require('./lib/signing');
const {validateImage} = require('./lib/image');
const {AGENT_MARKER, PROV_MARKER, SIGN_MARKER} = require('./lib/jobs');
const {sha256Hex} = require('./lib/lan-auth');
const {DEVICE_ID} = require('./lib/devices');

const MAX_BODY = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.bin': 'application/octet-stream',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Request body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('Request body must be JSON')); }
    });
    req.on('error', reject);
  });
}

// Resolve a URL path inside a root directory, refusing anything that escapes it.
function safeJoin(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const resolved = path.resolve(root, '.' + path.posix.normalize('/' + decoded));
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) return null;
  return resolved;
}

function serveStatic(res, root, urlPath) {
  let file = safeJoin(root, urlPath);
  if (!file) { sendJson(res, 404, {error: 'Not found'}); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { sendJson(res, 404, {error: 'Not found'}); return; }
  res.writeHead(200, {'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
                      'cache-control': 'no-cache'});
  fs.createReadStream(file).pipe(res);
}

function lanUrls(port) {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) urls.push(`http://${iface.address}:${port}`);
    }
  }
  return urls;
}

// Dashboard key check: header, query (EventSource cannot set headers) or the
// cookie the dashboard sets from a ?key= link. Only enforced when configured.
function keyPresented(req, url, key) {
  if (!key) return true;
  const header = req.headers['x-atech-key'];
  const query = url.searchParams.get('key');
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('atech_key='));
  const cookieValue = cookie ? decodeURIComponent(cookie.slice('atech_key='.length)) : null;
  const expected = Buffer.from(key);
  for (const candidate of [header, query, cookieValue]) {
    if (typeof candidate !== 'string') continue;
    const buf = Buffer.from(candidate);
    if (buf.length === expected.length && crypto.timingSafeEqual(buf, expected)) return true;
  }
  return false;
}

// The dashboard principal that owns boards and deployments. Behind the dashboard key the
// proxy (Vercel) sets x-atech-user to the signed-in user; without a key, or when the key holder
// sends no header (an operator on an SSH tunnel), everything belongs to "local".
function principalOf(req, config) {
  if (!config.dashboardKey) return 'local';
  const header = String(req.headers['x-atech-user'] || '').trim();
  return header ? header.slice(0, 64) : 'local';
}

function deploymentFinished(deployment) {
  return deployment.transport === 'cloud' ? ['succeeded', 'failed', 'cancelled'].includes(deployment.state)
                                          : ['verified', 'failed', 'aborted'].includes(deployment.state);
}

function createServer({config, jobs, devices = null, deployments = null, cloud = null, cloudDeployments = null, installer = installerModule,
                       projects = null, groups = null, pioVersion = null, simulated = [], signer = null, log = () => {}}) {
  const handlers = [];
  // One firmware signing key per backend; its public half is baked into every image this backend builds.
  signer = signer || createSigner({file: config.signingKeyFile});
  config.signingPublicKey = signer.publicKeyHex();
  const route = (method, pattern, handler) => handlers.push({method, pattern, handler});
  // Base image builds run in the background; the status route reports them (see installer.js).
  const baseBuilds = installerModule.createBaseBuildTracker({ensure: (demo, options) => installer.ensureBaseBuild(demo, options)});
  devices = devices || new DeviceRegistry({config});
  deployments = deployments || new DeploymentStore({config, jobs, devices, signer});
  cloud = cloud || new CloudDeviceService({config, devices, log});
  cloudDeployments = cloudDeployments || new CloudDeploymentStore({config, jobs, devices, cloud, signer, log});
  // Multi-board projects: roles, contracts, assignments and per-role builds (lib/projects.js).
  projects = projects || new ProjectStore({config, jobs, devices});
  // Group deployments: one revision onto every board of a project, then verified (lib/group-deploy.js).
  groups = groups || new GroupDeploymentStore({config, projects, jobs, devices, deployments, cloudDeployments, cloud, log});
  const deviceHandler = createDeviceHandler({cloud, cloudDeployments, signer});
  let lastRefreshAt = 0;
  let refreshPromise = null;
  const forbidden = res => sendJson(res, 403, {error: 'This board belongs to another dashboard user'});
  const forbiddenBuild = res => sendJson(res, 403, {error: 'This build belongs to another dashboard user'});
  const forbiddenProject = res => sendJson(res, 403, {error: 'This project belongs to another dashboard user'});
  // The project for a route, or null after answering 404 / 403.
  const projectFor = (req, res, id) => {
    const project = projects.get(id);
    if (!project) { sendJson(res, 404, {error: 'Unknown project'}); return null; }
    if (!projects.canAccess(id, principalOf(req, config))) { forbiddenProject(res); return null; }
    return project;
  };
  const sendCloudError = (res, error) => sendJson(res, Number(error.status) || 500, {error: redactSecrets(error.message), code: error.code || 'error'});
  // A deployment from either store, checked against the caller's principal for cloud jobs.
  const findDeployment = (id, principal) => {
    const lan = deployments.get(id);
    if (lan) return {deployment: lan, store: 'lan'};
    const job = cloudDeployments.get(id);
    if (!job) return null;
    if (job.ownerId != null && job.ownerId !== principal) return {forbidden: true};
    return {deployment: job, store: 'cloud'};
  };

  route('GET', /^\/api\/health$/, async (req, res) => {
    sendJson(res, 200, {
      ok: true, provider: jobs.provider?.name || null, model: jobs.provider?.model || null,
      pio: pioVersion, host: config.host, port: config.port, lanUrls: lanUrls(config.port),
      demos: Object.values(config.demos).map(d => ({demo: d.demo, name: d.name, path: `/${d.key.split('-')[0]}/`})),
      maxRepairs: config.maxRepairs,
      lan: {chunkBytes: deployments.chunkBytes, devicePort: config.lanPort, simulated: simulated.map(s => ({id: s.state.id, demo: s.state.demo}))},
      cloud: {publicUrl: config.publicUrl, pollMs: config.cloud.pollMs, jobTtlMs: config.cloud.jobTtlMs, offlineAfterMs: config.cloud.offlineAfterMs,
              devicePath: '/api/device/'},
      keyRequired: Boolean(config.dashboardKey),
      signing: {keyId: signer.keyId(), publicKey: signer.publicKeyHex()},
    });
  });

  // ---- devices: discovery, pairing, status, control ----
  route('GET', /^\/api\/devices$/, async (req, res, [], url) => {
    if (url.searchParams.get('refresh') === '1') {
      // Probe each registered board at most every few seconds; coalesce concurrent requests.
      if (!refreshPromise && Date.now() - lastRefreshAt > 4000) {
        refreshPromise = devices.refresh().catch(() => {}).finally(() => { refreshPromise = null; lastRefreshAt = Date.now(); });
      }
      if (refreshPromise) await refreshPromise;
    }
    const principal = principalOf(req, config);
    sendJson(res, 200, {devices: devices.list(principal), unclaimed: cloud.pendingRegistrations(),
                        refreshedAt: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null});
  });

  // Claim a board for the caller with its id and pairing token (the OTA authorization code).
  route('POST', /^\/api\/devices\/claim$/, async (req, res) => {
    const body = await readJson(req);
    const id = String(body.id || '').trim().toUpperCase();
    const principal = principalOf(req, config);
    const previous = devices.get(id);
    try {
      const device = await cloud.claim({id, token: body.token, name: body.name, ownerId: principal});
      // A board that changes hands starts clean: no inherited jobs, no sessions from before.
      if (previous && previous.ownerId !== principal) { cloudDeployments.cancelAllFor(id, 'The board was claimed by another dashboard user'); cloud.revokeSessions(id); }
      sendJson(res, 200, {device});
    } catch (error) { sendCloudError(res, error); }
  });

  // Owner grant for Bluetooth provisioning: a claimed board accepts new Wi-Fi credentials or a new
  // server URL only from its owner (this HMAC with the stored pairing token, bound to the board's
  // session nonce and both ECDH public keys) or after a BOOT press. The token never leaves the backend.
  route('POST', /^\/api\/devices\/(ATECH-[0-9A-F]{12})\/provision-grant$/, async (req, res, [id]) => {
    const body = await readJson(req);
    const principal = principalOf(req, config);
    const record = devices.get(id);
    try {
      if (record && !devices.canAccess(id, principal)) throw new CloudError(403, 'owned', 'This board belongs to another dashboard user');
      if (!record || !record.secret) throw new CloudError(404, 'unclaimed', `${id} is not claimed in this dashboard; set up Wi-Fi first and it will be claimed automatically`);
      const nonce = String(body.nonce || '').toLowerCase();
      const transcript = String(body.transcript || '').toLowerCase();
      if (!/^[0-9a-f]{32}$/.test(nonce)) throw new CloudError(400, 'bad_request', 'nonce must be 32 hex characters');
      if (!/^[0-9a-f]{64}$/.test(transcript)) throw new CloudError(400, 'bad_request', 'transcript must be 64 hex characters');
      sendJson(res, 200, {grant: provisionGrantHex(record.secret, {deviceId: id, nonce, transcript})});
    } catch (error) { sendCloudError(res, error); }
  });

  // The board's hotspot credentials and authorization code for a local update: the owner only. The
  // board reports its hotspot once per cloud login; the code is the pairing token on file.
  route('GET', /^\/api\/devices\/(ATECH-[0-9A-F]{12})\/local-credentials$/, async (req, res, [id]) => {
    const record = devices.get(id);
    if (!record) { sendJson(res, 404, {error: `Unknown device ${id}`}); return; }
    if (!devices.canAccess(id, principalOf(req, config))) { forbidden(res); return; }
    if (!record.hotspot || !record.hotspot.ssid) {
      sendJson(res, 409, {error: 'The board has not reported its hotspot yet. Its serial console prints the hotspot name, password and authorization code at boot.'});
      return;
    }
    if (!record.secret) { sendJson(res, 409, {error: `${id} is not claimed; its authorization code is not on file`}); return; }
    sendJson(res, 200, {ssid: record.hotspot.ssid, pass: record.hotspot.pass, token: record.secret,
                        hostname: record.hostname || `atech-${id.slice(-6).toLowerCase()}`});
  });

  route('POST', /^\/api\/devices\/discover$/, async (req, res) => {
    try { sendJson(res, 200, {found: await devices.discover({timeoutMs: 1800})}); }
    catch (error) { sendJson(res, 500, {error: redactSecrets(error.message)}); }
  });

  route('POST', /^\/api\/devices\/pair$/, async (req, res) => {
    const body = await readJson(req);
    try {
      const device = await devices.pair({host: String(body.host || '').trim(), port: Number(body.port) || config.lanPort,
                                         token: body.token, name: body.name, ownerId: principalOf(req, config)});
      sendJson(res, 200, {device});
    } catch (error) { sendJson(res, 400, {error: redactSecrets(error.message)}); }
  });

  route('POST', /^\/api\/devices\/(ATECH-[0-9A-F]{12})\/probe$/, async (req, res, [id]) => {
    const body = await readJson(req);
    if (!devices.canAccess(id, principalOf(req, config))) { forbidden(res); return; }
    const record = devices.get(id);
    const host = String(body.host || (record && record.host) || '').trim();
    const port = Number(body.port) || (record && record.port) || config.lanPort;
    if (!host) { sendJson(res, 400, {error: 'No address known for this device; enter its IP address'}); return; }
    try {
      const identity = await devices.probe({host, port, id});
      if (identity.id !== id) { sendJson(res, 409, {error: `${host}:${port} is ${identity.id}, not ${id}`}); return; }
      sendJson(res, 200, {device: devices.describe(id) || {id, host, port, identity, paired: false}});
    } catch (error) { sendJson(res, 502, {error: redactSecrets(error.message), device: devices.describe(id)}); }
  });

  route('DELETE', /^\/api\/devices\/(ATECH-[0-9A-F]{12})$/, async (req, res, [id]) => {
    if (!devices.canAccess(id, principalOf(req, config))) { forbidden(res); return; }
    // Forgetting a board also ends its queued jobs and logs it out of the cloud API.
    cloudDeployments.cancelAllFor(id, 'The board was forgotten');
    cloud.revokeSessions(id);
    sendJson(res, devices.remove(id) ? 200 : 404, {ok: true});
  });

  route('POST', /^\/api\/devices\/(ATECH-[0-9A-F]{12})\/control$/, async (req, res, [id]) => {
    const body = await readJson(req);
    if (!devices.canAccess(id, principalOf(req, config))) { forbidden(res); return; }
    try { sendJson(res, 200, await devices.control(id, String(body.op || '').toLowerCase())); }
    catch (error) { sendJson(res, 400, {error: redactSecrets(error.message)}); }
  });

  // Board-to-board sync: relay a command to the board over the LAN when it is reachable there,
  // otherwise queue it for the board's next cloud poll. Both paths carry the board's own token,
  // so the board runs the command as its owner's.
  route('POST', /^\/api\/devices\/(ATECH-[0-9A-F]{12})\/sync$/, async (req, res, [id]) => {
    const body = await readJson(req);
    const principal = principalOf(req, config);
    const record = devices.get(id);
    if (!record) { sendJson(res, 404, {error: `Unknown device ${id}`}); return; }
    if (!devices.canAccess(id, principal)) { forbidden(res); return; }
    const op = String(body.op || '').toLowerCase();
    if (!SYNC_OPS.includes(op)) { sendJson(res, 400, {error: `Unsupported sync operation; expected one of ${SYNC_OPS.join(', ')}`}); return; }
    const params = new URLSearchParams({op});
    for (const field of ['key', 'value', 'type', 'code', 'name', 'payload']) {
      if (body[field] !== undefined && body[field] !== null) params.set(field, String(body[field]));
    }
    const form = params.toString();
    const described = devices.describe(id);
    if (described.via === 'lan' && record.host) {
      try { sendJson(res, 200, {ok: true, via: 'lan', result: await devices.sync(id, form)}); }
      catch (error) { sendJson(res, 502, {error: redactSecrets(error.message)}); }
      return;
    }
    if (record.secret && described.cloud && described.cloud.registered) {
      cloud.queueCommand(id, form);
      sendJson(res, 202, {ok: true, via: 'cloud', queued: true, pollMs: config.cloud.pollMs});
      return;
    }
    sendJson(res, 409, {error: `${id} is not reachable right now: not on this network and not reporting to the cloud`});
  });

  // ---- deployments: over the LAN (backend to board) or through the cloud (board pulls) ----
  route('POST', /^\/api\/builds\/([0-9a-f]+)\/deploy$/, async (req, res, [id]) => {
    const body = await readJson(req);
    const deviceId = String(body.deviceId || '').trim();
    const principal = principalOf(req, config);
    if (!jobs.canAccess(id, principal)) { forbiddenBuild(res); return; }
    const record = devices.get(deviceId);
    if (record && !devices.canAccess(deviceId, principal)) { forbidden(res); return; }
    const via = String(body.via || '').toLowerCase();
    // allowDowngrade: the user confirmed installing a lower app version; it is signed into the manifest.
    const allowDowngrade = body.allowDowngrade === true || body.allowDowngrade === '1';
    const useCloud = via === 'cloud' || (via !== 'lan' && record && !record.host && record.cloud);
    if (useCloud) {
      try {
        const deployment = cloudDeployments.create({jobId: id, deviceId, ownerId: principal, allowDowngrade});
        sendJson(res, 202, {id: deployment.id, deployment, transport: 'cloud'});
      } catch (error) { sendCloudError(res, error); }
      return;
    }
    let deployment;
    try { deployment = deployments.create({jobId: id, deviceId, allowDowngrade}); }
    catch (error) { sendJson(res, 400, {error: redactSecrets(error.message)}); return; }
    deployments.run(deployment.id).catch(() => {});
    sendJson(res, 202, {id: deployment.id, deployment, transport: 'lan'});
  });

  route('GET', /^\/api\/deployments$/, async (req, res, [], url) => {
    const principal = principalOf(req, config);
    const deviceId = url.searchParams.get('deviceId') || null;
    const all = [...deployments.list().filter(d => !deviceId || d.deviceId === deviceId), ...cloudDeployments.list({ownerId: principal, deviceId})];
    sendJson(res, 200, all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)));
  });

  route('GET', /^\/api\/deployments\/([0-9a-f]+)$/, async (req, res, [id]) => {
    const found = findDeployment(id, principalOf(req, config));
    if (!found) { sendJson(res, 404, {error: 'Unknown deployment'}); return; }
    if (found.forbidden) { forbidden(res); return; }
    sendJson(res, 200, found.deployment);
  });

  route('POST', /^\/api\/deployments\/([0-9a-f]+)\/abort$/, async (req, res, [id]) => {
    const found = findDeployment(id, principalOf(req, config));
    if (!found) { sendJson(res, 404, {error: 'Unknown deployment'}); return; }
    if (found.forbidden) { forbidden(res); return; }
    if (found.store === 'cloud') {
      try { sendJson(res, 200, cloudDeployments.cancel(id)); } catch (error) { sendCloudError(res, error); }
      return;
    }
    sendJson(res, 200, deployments.abort(id));
  });

  route('GET', /^\/api\/deployments\/([0-9a-f]+)\/events$/, async (req, res, [id]) => {
    const found = findDeployment(id, principalOf(req, config));
    if (!found) { sendJson(res, 404, {error: 'Unknown deployment'}); return; }
    if (found.forbidden) { forbidden(res); return; }
    const store = found.store === 'cloud' ? cloudDeployments : deployments;
    res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive'});
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const finish = snapshot => { send('done', {state: snapshot.state}); res.end(); };
    send('deployment', found.deployment);
    if (deploymentFinished(found.deployment)) { finish(found.deployment); return; }
    const unsubscribe = store.subscribe(id, snapshot => {
      send('deployment', snapshot);
      if (deploymentFinished(snapshot)) { unsubscribe(); finish(snapshot); }
    });
    // A cloud job's offline flag is derived from the board's last contact, so the keep-alive
    // tick resends the snapshot instead of an empty comment.
    const keepAlive = setInterval(() => {
      const current = store.get(id);
      if (current && found.store === 'cloud') send('deployment', current); else res.write(': ping\n\n');
    }, 15000);
    req.on('close', () => { clearInterval(keepAlive); unsubscribe(); });
  });

  // Multi-board projects. A revision builds one job per role (the role's artifact is that job).
  route('GET', /^\/api\/projects$/, async (req, res) => {
    sendJson(res, 200, projects.list(principalOf(req, config)));
  });

  route('POST', /^\/api\/projects$/, async (req, res) => {
    const body = await readJson(req);
    try {
      sendJson(res, 201, projects.create({name: body.name, roles: body.roles, contract: body.contract ?? null, ownerId: principalOf(req, config)}));
    } catch (error) { sendJson(res, 400, {error: error.message}); }
  });

  // One prompt to a planned project: dryRun answers the manifest only; otherwise the project and its
  // first revision are created and every role's build starts.
  // What boards can be connected with, for the dashboard's transport choice and its requirements.
  route('GET', /^\/api\/transports$/, async (req, res) => { sendJson(res, 200, publicTransports()); });

  // The hardware acceptance status: the latest two-board harness report per run (pending when none).
  route('GET', /^\/api\/hardware-acceptance$/, async (req, res) => {
    const dir = config.hardwareReportsDir || path.join(config.rootDir, 'reports', 'hardware');
    sendJson(res, 200, readHardwareStatus(dir));
  });

  route('POST', /^\/api\/projects\/plan$/, async (req, res) => {
    const body = await readJson(req);
    const prompt = String(body.prompt || '').trim();
    let transport = null;
    try { transport = checkTransportPreference(body.transport); } catch (error) { sendJson(res, 400, {error: error.message}); return; }
    // An approved manifest (the one the user previewed) is built as it is: validated, never re-planned.
    if (body.manifest && typeof body.manifest === 'object') {
      const check = validateManifest(body.manifest, {config, transport});   // the caller's transport choice binds an approved manifest too
      if (!check.ok) {
        sendJson(res, 400, {error: `The plan cannot be built: ${check.errors.map(e => e.message).join('; ')}`, errors: check.errors, manifest: body.manifest});
        return;
      }
      try {
        const {project, revision, builds} = projects.createFromManifest(body.manifest, {ownerId: principalOf(req, config), prompt: prompt || body.manifest.summary, model: 'approved'});
        sendJson(res, 202, {project, rev: revision.rev, builds, manifest: body.manifest});
      } catch (error) { sendJson(res, 400, {error: redactSecrets(error.message)}); }
      return;
    }
    if (!prompt) { sendJson(res, 400, {error: 'A prompt is required'}); return; }
    let planned;
    try { planned = await planProject({prompt, provider: jobs.provider, config, transport}); }
    catch (error) { sendJson(res, 502, {error: redactSecrets(error.message)}); return; }
    if (!planned.ok) {
      sendJson(res, 400, {error: `The plan cannot be built: ${planned.errors.map(e => e.message).join('; ')}`, errors: planned.errors, manifest: planned.manifest});
      return;
    }
    if (body.dryRun === true || body.dryRun === '1') { sendJson(res, 200, {manifest: planned.manifest, model: planned.model}); return; }
    try {
      const {project, revision, builds} = projects.createFromManifest(planned.manifest, {ownerId: principalOf(req, config), prompt, model: planned.model});
      sendJson(res, 202, {project, rev: revision.rev, builds, manifest: planned.manifest});
    } catch (error) { sendJson(res, 400, {error: redactSecrets(error.message)}); }
  });

  route('GET', /^\/api\/projects\/([0-9a-f]+)$/, async (req, res, [id]) => {
    const project = projectFor(req, res, id);
    if (project) sendJson(res, 200, project);
  });

  route('POST', /^\/api\/projects\/([0-9a-f]+)\/assign$/, async (req, res, [id]) => {
    const body = await readJson(req);
    if (!projectFor(req, res, id)) return;
    try { sendJson(res, 200, projects.assign(id, String(body.role ?? ''), body.deviceId ?? null)); }
    catch (error) { sendJson(res, 400, {error: error.message}); }
  });

  route('POST', /^\/api\/projects\/([0-9a-f]+)\/revisions$/, async (req, res, [id]) => {
    const body = await readJson(req);
    if (!projectFor(req, res, id)) return;
    try {
      const {revision, builds} = projects.createRevision(id, {prompt: body.prompt, roles: body.roles, contract: body.contract ?? null});
      sendJson(res, 202, {rev: revision.rev, builds});
    } catch (error) { sendJson(res, 400, {error: error.message}); }
  });

  route('GET', /^\/api\/projects\/([0-9a-f]+)\/revisions\/(\d+)$/, async (req, res, [id, rev]) => {
    if (!projectFor(req, res, id)) return;
    try { sendJson(res, 200, projects.revision(id, Number(rev))); }
    catch (error) { sendJson(res, 404, {error: error.message}); }
  });

  // Flash one revision onto every board of the project, role by role, then verify the boards talk.
  route('POST', /^\/api\/projects\/([0-9a-f]+)\/revisions\/(\d+)\/deploy$/, async (req, res, [id, rev]) => {
    if (!projectFor(req, res, id)) return;
    let group;
    try { group = groups.create({projectId: id, rev: Number(rev), ownerId: principalOf(req, config)}); }
    catch (error) { sendJson(res, /still running/.test(error.message) ? 409 : 400, {error: error.message}); return; }
    groups.run(group.id).catch(error => log(`group deployment ${group.id} failed: ${redactSecrets(error.message)}`));
    sendJson(res, 202, {id: group.id, group});
  });

  // The group deployment for a route, or null after answering 404 / 403.
  const groupFor = (req, res, id) => {
    const group = groups.get(id);
    if (!group) { sendJson(res, 404, {error: 'Unknown group deployment'}); return null; }
    if (!groups.canAccess(id, principalOf(req, config))) { forbiddenProject(res); return null; }
    return group;
  };

  route('GET', /^\/api\/group-deployments$/, async (req, res, [], url) => {
    sendJson(res, 200, groups.list({projectId: url.searchParams.get('project') || null, ownerId: principalOf(req, config)}));
  });

  route('GET', /^\/api\/group-deployments\/([0-9a-f]+)$/, async (req, res, [id]) => {
    const group = groupFor(req, res, id);
    if (group) sendJson(res, 200, group);
  });

  route('POST', /^\/api\/group-deployments\/([0-9a-f]+)\/retry$/, async (req, res, [id]) => {
    if (!groupFor(req, res, id)) return;
    try {
      groups.retry(id).catch(error => log(`group deployment ${id} retry failed: ${redactSecrets(error.message)}`));
      sendJson(res, 202, groups.get(id));
    } catch (error) { sendJson(res, /still running/.test(error.message) ? 409 : 400, {error: error.message}); }
  });

  route('POST', /^\/api\/group-deployments\/([0-9a-f]+)\/abort$/, async (req, res, [id]) => {
    if (!groupFor(req, res, id)) return;
    sendJson(res, 200, groups.abort(id));
  });

  route('GET', /^\/api\/group-deployments\/([0-9a-f]+)\/events$/, async (req, res, [id]) => {
    const group = groupFor(req, res, id);
    if (!group) return;
    res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive'});
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const finish = snapshot => { send('done', {state: snapshot.state}); res.end(); };
    send('group', group);
    if (groupFinished(group)) { finish(group); return; }
    const unsubscribe = groups.subscribe(id, snapshot => {
      send('group', snapshot);
      if (groupFinished(snapshot)) { unsubscribe(); finish(snapshot); }
    });
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(keepAlive); unsubscribe(); });
  });

  route('GET', /^\/api\/demos\/(\d)$/, async (req, res, [demo]) => {
    const entry = config.demos[Number(demo)];
    if (!entry) { sendJson(res, 404, {error: 'Unknown demo'}); return; }
    sendJson(res, 200, {
      demo: entry.demo, name: entry.name, blePrefix: entry.blePrefix, ssidPrefix: entry.ssidPrefix,
      otaProtocol: entry.otaProtocol, imageIdentity: entry.imageIdentity, board: config.board,
      slotSize: config.slotSize, sizeMargin: config.sizeMargin,
      allowedPins: gpio.ALLOWED_PINS, reservedPins: gpio.RESERVED,
    });
  });

  route('GET', /^\/api\/builds$/, async (req, res, [], url) => {
    sendJson(res, 200, jobs.list(url.searchParams.get('demo'), principalOf(req, config)));
  });

  route('POST', /^\/api\/builds$/, async (req, res) => {
    const body = await readJson(req);
    let job;
    try { job = jobs.create({demo: body.demo, prompt: body.prompt, deviceId: body.deviceId, ownerId: principalOf(req, config)}); }
    catch (error) { sendJson(res, 400, {error: error.message}); return; }
    jobs.run(job.id).catch(() => {});
    sendJson(res, 202, {id: job.id, buildId: job.buildId, appVersion: job.appVersion});
  });

  // The checked-in stock app as a deployable job (static blink v2), no model involved.
  route('POST', /^\/api\/builds\/stock$/, async (req, res) => {
    const body = await readJson(req);
    let job;
    try { job = jobs.createStock({demo: body.demo, ownerId: principalOf(req, config)}); }
    catch (error) { sendJson(res, 400, {error: error.message}); return; }
    jobs.run(job.id).catch(() => {});
    sendJson(res, 202, {id: job.id, buildId: job.buildId, appVersion: job.appVersion});
  });

  route('GET', /^\/api\/builds\/([0-9a-f]+)$/, async (req, res, [id]) => {
    const job = jobs.get(id);
    if (!job) { sendJson(res, 404, {error: 'Unknown job'}); return; }
    if (!jobs.canAccess(id, principalOf(req, config))) { forbiddenBuild(res); return; }
    sendJson(res, 200, job);
  });

  route('GET', /^\/api\/builds\/([0-9a-f]+)\/events$/, async (req, res, [id]) => {
    const job = jobs.get(id);
    if (!job) { sendJson(res, 404, {error: 'Unknown job'}); return; }
    if (!jobs.canAccess(id, principalOf(req, config))) { forbiddenBuild(res); return; }
    res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive'});
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const finish = snapshot => { send('done', {state: snapshot.state}); res.end(); };
    send('job', job);
    if (['ready', 'failed'].includes(job.state)) { finish(job); return; }
    const unsubscribe = jobs.subscribe(id, snapshot => {
      send('job', snapshot);
      if (['ready', 'failed'].includes(snapshot.state)) { unsubscribe(); finish(snapshot); }
    });
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(keepAlive); unsubscribe(); });
  });

  route('GET', /^\/api\/builds\/([0-9a-f]+)\/firmware\.bin$/, async (req, res, [id]) => {
    const job = jobs.get(id);
    if (!job) { sendJson(res, 404, {error: 'Unknown job'}); return; }
    if (!jobs.canAccess(id, principalOf(req, config))) { forbiddenBuild(res); return; }
    const file = jobs.firmwarePath(id);
    if (!file || !fs.existsSync(file)) { sendJson(res, 409, {error: `Job is ${job.state}, firmware is not available`}); return; }
    const stat = fs.statSync(file);
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-length': stat.size, 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="atech-demo${job.demo}-${job.buildId}.bin"`,
      'x-atech-build-id': job.buildId, 'x-atech-crc32': job.firmware?.crc32 || '',
    });
    fs.createReadStream(file).pipe(res);
  });

  // The signed update package for the board's own hotspot page: the image plus a manifest signed for
  // the selected board (or for any board of the demo), downloaded before the user leaves their network.
  route('GET', /^\/api\/builds\/([0-9a-f]+)\/package$/, async (req, res, [id], url) => {
    const job = jobs.get(id);
    if (!job) { sendJson(res, 404, {error: 'Unknown job'}); return; }
    const principal = principalOf(req, config);
    if (!jobs.canAccess(id, principal)) { forbiddenBuild(res); return; }
    const file = jobs.firmwarePath(id);
    if (!file || !fs.existsSync(file)) { sendJson(res, 409, {error: `Job is ${job.state}, firmware is not available`}); return; }
    const deviceId = String(url.searchParams.get('deviceId') || '').trim().toUpperCase();
    if (deviceId && !DEVICE_ID.test(deviceId)) { sendJson(res, 400, {error: 'deviceId must look like ATECH-XXXXXXXXXXXX'}); return; }
    if (deviceId && devices.get(deviceId) && !devices.canAccess(deviceId, principal)) { forbidden(res); return; }
    if (deviceId && job.deviceId && job.deviceId !== deviceId) { sendJson(res, 400, {error: `Build ${job.buildId} is bound to ${job.deviceId}, not ${deviceId}`}); return; }
    const image = fs.readFileSync(file);
    const entry = config.demos[job.demo];
    const validation = validateImage(image, {slotSize: config.slotSize, sizeMargin: config.sizeMargin,
                                             markers: [entry.imageIdentity, `ATECH-BUILD:${job.buildId}`, AGENT_MARKER, PROV_MARKER, SIGN_MARKER]});
    if (!validation.ok) {
      const missingCore = validation.errors.some(e => e.includes(PROV_MARKER) || e.includes(AGENT_MARKER) || e.includes(SIGN_MARKER));
      sendJson(res, 400, {error: missingCore ? `Build ${job.buildId} predates the firmware signature service; generate it again before deploying it`
                                             : `Image validation failed: ${validation.errors.join('; ')}`, code: missingCore ? 'rebuild' : 'bad_request'});
      return;
    }
    const manifest = manifestFor({buildId: job.buildId, demo: job.demo, size: image.length, sha256: sha256Hex(image), version: job.appVersion,
                                  deviceId, downgrade: url.searchParams.get('downgrade') === '1'});
    const pkg = buildPackage({image, header: packageHeader({manifest, signer, appName: job.appName})});
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-length': pkg.length, 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="atech-demo${job.demo}-${job.buildId}.atech"`, 'x-atech-build-id': job.buildId,
    });
    res.end(pkg);
  });

  route('POST', /^\/api\/builds\/([0-9a-f]+)\/deployed$/, async (req, res, [id]) => {
    const body = await readJson(req);
    if (jobs.get(id) && !jobs.canAccess(id, principalOf(req, config))) { forbiddenBuild(res); return; }
    const job = jobs.recordDeployment(id, {deviceId: body.deviceId || '', result: body.result || 'unknown',
                                           detail: body.detail || '', transport: body.transport || ''});
    if (!job) { sendJson(res, 404, {error: 'Unknown job'}); return; }
    sendJson(res, 200, {ok: true, deployments: job.deployments});
  });

  route('GET', /^\/api\/installer\/(\d)\/manifest\.json$/, async (req, res, [demo]) => {
    if (!config.demos[Number(demo)]) { sendJson(res, 404, {error: 'Unknown demo'}); return; }
    sendJson(res, 200, installer.manifest(Number(demo), {config}));
  });

  route('GET', /^\/api\/installer\/(\d)\/parts\/([A-Za-z0-9_.-]+)$/, async (req, res, [demo, name]) => {
    const file = installer.partFile(Number(demo), name, {config});
    if (!file || !fs.existsSync(file)) {
      sendJson(res, 404, {error: `Part ${name} is not available; build the base image first (POST /api/installer/${demo}/build)`});
      return;
    }
    res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': fs.statSync(file).size,
                        'cache-control': 'no-store'});
    fs.createReadStream(file).pipe(res);
  });

  route('GET', /^\/api\/installer\/(\d)\/status$/, async (req, res, [demo]) => {
    const number = Number(demo);
    if (!config.demos[number]) { sendJson(res, 404, {error: 'Unknown demo'}); return; }
    const parts = installerModule.PART_ORDER.map(name => {
      const file = installer.partFile(number, name, {config});
      return {name, available: Boolean(file && fs.existsSync(file))};
    });
    const build = baseBuilds.state(number);
    sendJson(res, 200, {demo: number, ready: parts.every(p => p.available), parts,
                        stale: installer.baseBuildIsStale ? installer.baseBuildIsStale(number, {config}) : null,
                        ...build, error: build.error === null ? null : redactSecrets(build.error)});
  });

  // Starts (or joins) the base build and answers at once; the page polls GET /status for the result.
  route('POST', /^\/api\/installer\/(\d)\/build$/, async (req, res, [demo]) => {
    const number = Number(demo);
    if (!config.demos[number]) { sendJson(res, 404, {error: 'Unknown demo'}); return; }
    const build = baseBuilds.start(number, {config});
    sendJson(res, 202, {ok: true, ...build, error: build.error === null ? null : redactSecrets(build.error)});
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    try {
      // Boards authenticate with their own credentials, never with the dashboard key.
      if (pathname.startsWith('/api/device/')) { await deviceHandler(req, res, url); return; }
      if (pathname.startsWith('/api/') && !keyPresented(req, url, config.dashboardKey)) {
        sendJson(res, 401, {error: 'This builder requires its dashboard key. Open the link printed by the backend (it carries ?key=).', keyRequired: true});
        return;
      }
      for (const {method, pattern, handler} of handlers) {
        const match = pathname.match(pattern);
        if (match && req.method === method) { await handler(req, res, match.slice(1), url); return; }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 404, {error: 'Not found'}); return; }
      if (pathname === '/') { res.writeHead(302, {location: '/demo1/'}); res.end(); return; }
      if (pathname === '/demo1' || pathname === '/demo2') { res.writeHead(302, {location: `${pathname}/`}); res.end(); return; }
      if (pathname.startsWith('/demo1/')) { serveStatic(res, config.demos[1].webDir, pathname.slice('/demo1/'.length)); return; }
      if (pathname.startsWith('/demo2/')) { serveStatic(res, config.demos[2].webDir, pathname.slice('/demo2/'.length)); return; }
      if (pathname.startsWith('/shared/')) { serveStatic(res, config.webSharedDir, pathname.slice('/shared/'.length)); return; }
      sendJson(res, 404, {error: 'Not found'});
    } catch (error) {
      if (!res.headersSent) sendJson(res, error.message?.includes('body') ? 400 : 500, {error: redactSecrets(error.message)});
      else res.end();
    }
  });
  // A board keeps one TLS connection open between a firmware chunk and its status report; Node's
  // 5 s default would close it between the two.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  // Cloud job timeouts (expiry, stalled download, reboot and confirmation windows).
  const ticker = setInterval(() => { try { cloudDeployments.tick(); } catch (error) { log(`cloud tick failed: ${redactSecrets(error.message)}`); } }, 5000);
  ticker.unref();
  server.on('close', () => clearInterval(ticker));
  return server;
}

async function main() {
  const args = process.argv.slice(2);
  const hostIndex = args.indexOf('--host');
  const portIndex = args.indexOf('--port');
  loadDotEnv(); // builder/.env, if present; shell variables take precedence
  const config = loadConfig(process.env);
  if (hostIndex >= 0) config.host = args[hostIndex + 1];
  if (portIndex >= 0) config.port = Number(args[portIndex + 1]);

  const provider = await selectProvider(config);
  const jobs = new JobStore({config, provider, log: line => console.log(line)});
  let pioVersion = null;
  try { pioVersion = (await runPio(['--version'], {timeoutMs: 60000, pioBin: config.pio})).log.trim(); }
  catch (error) { console.warn(`PlatformIO not found at ${config.pio}: ${error.message}`); }

  const loopback = config.host === '127.0.0.1' || config.host === 'localhost' || config.host === '::1';
  if (!loopback && !config.dashboardKey) config.dashboardKey = crypto.randomBytes(12).toString('base64url');
  const signer = createSigner({file: config.signingKeyFile});
  const devices = new DeviceRegistry({config});
  const deployments = new DeploymentStore({config, jobs, devices, signer});
  const cloud = new CloudDeviceService({config, devices, log: line => console.log(`  ${line}`)});
  const cloudDeployments = new CloudDeploymentStore({config, jobs, devices, cloud, signer, log: line => console.log(`  ${line}`)});
  const simulated = await startSimulatedDevices(config, devices);
  const server = createServer({config, jobs, devices, deployments, cloud, cloudDeployments, pioVersion, simulated, signer, log: line => console.log(`  ${line}`)});
  server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${config.port} on ${config.host} is already in use (an old "python3 -m http.server ${config.port}" ` +
                    'from the previous README instructions is the usual cause). Stop it or pass --port <other>.');
      process.exit(1);
    }
    throw error;
  });
  // A wildcard listener left by another process (for example python's http.server on *:PORT) would
  // still capture http://localhost requests over IPv6 even though our IPv4 bind succeeded.
  const probe = require('node:net').createServer();
  probe.once('error', () => console.warn(
    `Warning: another process already listens on port ${config.port} over IPv6. Browsers that resolve ` +
    `localhost to ::1 will reach that process instead; open http://127.0.0.1:${config.port}/ or stop it.`));
  probe.once('listening', () => probe.close());
  probe.listen(config.port, '::1');
  server.listen(config.port, config.host, () => {
    console.log(`Atech AI firmware builder`);
    console.log(`  provider: ${provider.name} (${provider.model})`);
    console.log(`  pio:      ${pioVersion || 'not found'}`);
    console.log(`  builds:   ${config.buildsDir}`);
    const suffix = config.dashboardKey ? `?key=${config.dashboardKey}` : '';
    console.log(`  Demo 1:   http://localhost:${config.port}/demo1/${suffix}`);
    console.log(`  Demo 2:   http://localhost:${config.port}/demo2/${suffix}`);
    console.log(`  devices:  ${devices.list().length} paired (${devices.file})`);
    console.log(`  signing:  firmware key ${signer.keyId()} (${signer.file})`);
    console.log(`  cloud:    boards report to ${config.publicUrl || '(ATECH_PUBLIC_URL not set; generated firmware carries no server URL)'} ` +
                `(/api/device/*, poll every ${config.cloud.pollMs / 1000} s, jobs expire after ${Math.round(config.cloud.jobTtlMs / 60000)} min)`);
    // The simulated boards also run the cloud agent against this very backend (loopback).
    attachSimulatedCloudAgents(simulated, {baseUrl: `http://127.0.0.1:${config.port}`, config});
    for (const sim of simulated) {
      console.log(`  SIMULATED board ${sim.state.id} (Demo ${sim.state.demo}) at http://127.0.0.1:${sim.port}/api/identity and polling the cloud API; no hardware involved`);
    }
    if (!loopback) {
      for (const url of lanUrls(config.port)) console.log(`  LAN:      ${url}/demo1/${suffix}  (Safari on iPhone/iPad: open this link; Wi-Fi deploy needs no Bluetooth)`);
      console.log('  The dashboard key above is required for every API call on this non-loopback listener.');
    } else {
      console.log('  Pass --host 0.0.0.0 to open the dashboard to phones on the same Wi-Fi (a dashboard key is then generated).');
    }
  });
}

// Simulated boards for hardware-free demos and browser testing. They run the
// same protocols as the firmware (LAN service and, given a baseUrl, the cloud
// agent against this backend) but prove nothing about real ESP32 speed.
async function startSimulatedDevices(config, devices, {baseUrl = null, log = text => console.log(`  ${text}`)} = {}) {
  const spec = String(config.simulatedDevices || '').trim().toLowerCase();
  if (!spec || spec === '0' || spec === 'false') return [];
  // A demo listed twice ("1,1") gives two Demo 1 boards with distinct ids, so the dashboard can pair
  // two simulated boards; every simulated board shares one in-process ESP-NOW bus.
  const demos = spec === 'all' || spec === 'true' ? [1, 2] : spec.split(',').map(Number).filter(n => n === 1 || n === 2);
  const started = [];
  const bus = createSyncBus({delayMs: 5});
  const perDemo = {};
  for (const demo of demos.length ? demos : [1]) {
    const index = perDemo[demo] || 0;
    perDemo[demo] = index + 1;
    const id = `ATECH-51D000000${index % 10}E${demo}`;
    const secret = `simulated-board-${demo}-${index}-authorization-code`;
    const sync = createFakeSync({id, bus, log: text => log(`[simulated ${id} sync] ${text}`)});
    sync.start();
    const device = createFakeDevice({id, demo, build: 'stock', secret, host: '127.0.0.1', port: 0, rebootMs: 1500, sync,
                                     log: text => log(`[simulated ${id}] ${text}`)});
    const {host, port} = await device.start();
    devices.upsert({id, suffix: id.slice(-6), demo, name: index ? `Simulated Demo ${demo} board ${index + 1}` : `Simulated Demo ${demo} board`,
                    host, port, hostname: `atech-${id.slice(-6).toLowerCase()}`,
                    firmware: device.state.fw, build: 'stock', secret, simulated: true, ownerId: null, pairedAt: new Date().toISOString()});
    device.sync = sync;
    const stopLan = device.stop;
    device.stop = async () => { sync.stop(); await stopLan(); };
    started.push(device);
  }
  if (baseUrl) attachSimulatedCloudAgents(started, {baseUrl, config, log});
  return started;
}

// Gives each simulated board a cloud agent that shares its state, so a deployment through
// either path is visible through the other, exactly like one physical board.
function attachSimulatedCloudAgents(simulated, {baseUrl, config, log = text => console.log(`  ${text}`)}) {
  for (const device of simulated) {
    if (device.cloudAgent) continue;
    const {id, demo, secret} = device.state;
    const agent = createFakeCloudDevice({id, demo, secret, baseUrl, state: device.state, pollMs: Math.min(config.cloud.pollMs, 5000),
                                         chunkBytes: config.cloud.chunkBytes, sync: device.sync || null, log: text => log(`[simulated ${id} cloud] ${text}`)});
    agent.start();
    device.cloudAgent = agent;
    const stopLan = device.stop;
    device.stop = async () => { await agent.stop(); await stopLan(); };
  }
}

if (require.main === module) {
  main().catch(error => { console.error(redactSecrets(error.message)); process.exit(1); });
}

module.exports = {createServer, safeJoin, keyPresented, principalOf, startSimulatedDevices, attachSimulatedCloudAgents};
