'use strict';
// Two simulated boards on one in-process ESP-NOW bus, paired into a registry, a two-role project
// whose roles are assigned to them, and two ready, board-bound role builds: the stage every group
// deployment test starts from. Simulations prove the orchestration, never radio or flash behaviour.
const fs = require('node:fs');
const path = require('node:path');
const {DeviceRegistry} = require('../lib/devices');
const {DeploymentStore} = require('../lib/lan-ota');
const {GroupDeploymentStore} = require('../lib/group-deploy');
const {JobStore} = require('../lib/jobs');
const {ProjectStore} = require('../lib/projects');
const {createFakeDevice, syntheticFirmware} = require('../lib/fake-device');
const {createSyncBus, createFakeSync} = require('../lib/fake-sync');
const {sha256Hex} = require('../lib/lan-auth');
const {tempConfig, fakeProvider, PROJECT_CONTRACT, LEFT_ROLE_CODE, RIGHT_ROLE_CODE} = require('./helpers');
const {firmwareIdFor} = require('../lib/transports');

const A = 'ATECH-A1B2C3D4E5F6';
const B = 'ATECH-A1B2C3D4E5F7';
const SECRET_A = 'fixture-ota-token-a-0123456789';
const SECRET_B = 'fixture-ota-token-b-0123456789';
const ROLES = [{role: 'left', demo: 1, description: 'the button board'}, {role: 'right', demo: 1, description: 'the light board'}];
const fastDelay = ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 20)));

// A ready job whose synthetic image carries the markers the simulated board checks, bound to one board.
// imageProject: the ATECH-PROJECT marker the image carries (default: the job's project and revision);
// null for an image without membership.
function readyJob(jobs, {demo, deviceId, code, project, ownerId = 'alice', imageProject}) {
  const job = jobs.create({demo, prompt: `the ${project.role} app`, deviceId, ownerId, project});
  const marker = imageProject === undefined ? {id: project.id, rev: project.rev, role: project.role}
    : imageProject === null ? null
    : {id: imageProject.id || project.id, rev: imageProject.rev ?? project.rev, role: imageProject.role || project.role};
  const image = syntheticFirmware({demo, build: job.buildId, target: deviceId, size: 200 * 1024, project: marker,
                                   transport: firmwareIdFor(project.transport) || 'espnow'});
  fs.writeFileSync(path.join(jobs.jobsDir, job.id, 'firmware.bin'), image);
  jobs.update(jobs.jobs.get(job.id), {state: 'ready', stage: 'Ready', appName: `${project.role} app`, summary: 's', code,
                                     firmware: {size: image.length, crc32: '0', sha256: sha256Hex(image), path: 'x'}});
  return jobs.get(job.id);
}

// ownerId: who owns the boards, the project and the builds ('alice'; null for a backend without
// dashboard users, where every route runs as 'local'). contract: the project's contract. syncA/syncB:
// options for the simulated sync nodes (dropEvents: true makes a board ignore remote events).
// imageProject: {left, right} overrides of the ATECH-PROJECT marker each role image carries.
// transport: the project's transport ('esp-now' | 'wifi-lan'); busOptions: faults of the simulated radio
// or network ({kind, lossRate, duplicateRate, reorderMs}); jobTransport: {left, right} overrides of the
// transport a role build was made for (a stale build).
async function bootGroupFixture({faultsA = {}, faultsB = {}, groupOptions = {}, groupDelay = fastDelay, ownerId = 'alice', contract = PROJECT_CONTRACT,
                                 syncA: syncOptionsA = {}, syncB: syncOptionsB = {}, imageProject = {}, transport = 'esp-now', busOptions = {},
                                 jobTransport = {}} = {}) {
  const config = {...tempConfig(), lanChunkBytes: 64 * 1024, lanRebootWaitMs: 4000, lanLoopWaitMs: 1500,
                  group: {stepTimeoutMs: 20000, discoveryWaitMs: 1500, pairAssistAfterMs: 100, propagationTimeoutMs: 3000, pollMs: 25,
                          retryDelaysMs: [10, 10], ...groupOptions}};
  const bus = createSyncBus({delayMs: 2, kind: firmwareIdFor(transport) || 'espnow', ...busOptions});
  const syncA = createFakeSync({id: A, bus, tickMs: 10, ...syncOptionsA});
  const syncB = createFakeSync({id: B, bus, tickMs: 10, ...syncOptionsB});
  syncA.start();
  syncB.start();
  const devA = createFakeDevice({id: A, demo: 1, build: 'stock', secret: SECRET_A, rebootMs: 100, faults: faultsA, sync: syncA});
  const devB = createFakeDevice({id: B, demo: 1, build: 'stock', secret: SECRET_B, rebootMs: 100, faults: faultsB, sync: syncB});
  await devA.start();
  await devB.start();
  const devices = new DeviceRegistry({config, deps: {discover: async () => [], resolveHost: async () => null}});
  await devices.pair({host: '127.0.0.1', port: devA.port, token: SECRET_A, ownerId});
  await devices.pair({host: '127.0.0.1', port: devB.port, token: SECRET_B, ownerId});
  const jobs = new JobStore({config, provider: fakeProvider([]), deps: {readApiHeader: () => '//'}});
  const projects = new ProjectStore({config, jobs, devices});
  const project = projects.create({name: 'Doorbell', ownerId, roles: ROLES, contract, transport});
  projects.assign(project.id, 'left', A);
  projects.assign(project.id, 'right', B);
  projects.addRevision(project.id, {prompt: 'doorbell'});
  const roles = ROLES.map(r => ({role: r.role, demo: r.demo}));
  const context = role => ({id: project.id, name: 'Doorbell', rev: 1, role, roles, contract, transport: jobTransport[role] || transport});
  const jobA = readyJob(jobs, {demo: 1, deviceId: A, code: LEFT_ROLE_CODE, project: context('left'), ownerId, imageProject: imageProject.left});
  const jobB = readyJob(jobs, {demo: 1, deviceId: B, code: RIGHT_ROLE_CODE, project: context('right'), ownerId, imageProject: imageProject.right});
  projects.recordBuild(project.id, 1, 'left', jobA.id);
  projects.recordBuild(project.id, 1, 'right', jobB.id);
  const deployments = new DeploymentStore({config, jobs, devices, deps: {delay: fastDelay}});
  const logs = [];
  const groups = new GroupDeploymentStore({config, projects, jobs, devices, deployments, log: line => logs.push(String(line)), deps: {delay: groupDelay}});
  const stop = async () => { syncA.stop(); syncB.stop(); await devA.stop(); await devB.stop(); };
  return {config, devices, jobs, projects, project, jobA, jobB, deployments, groups, devA, devB, syncA, syncB, stop, A, B, logs};
}

module.exports = {bootGroupFixture, readyJob, A, B, SECRET_A, SECRET_B, ROLES, fastDelay};
