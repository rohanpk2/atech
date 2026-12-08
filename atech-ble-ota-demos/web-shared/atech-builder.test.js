'use strict';

// Structure test for the shared builder UI module (no DOM available here).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'atech-builder.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'builder.css'), 'utf8');

const KNOWN_IDS = new Set(['aiPrompt', 'aiBuild', 'aiStatus', 'aiBadge', 'aiSummary', 'aiCode', 'aiCodeMeta',
  'aiDeploy', 'aiDownload', 'aiTarget', 'aiConfirm', 'aiRollback', 'aiAttempts', 'aiLog', 'aiBackend',
  'aiBrowserNote', 'aiReview', 'aiProgress', 'aiProgressBar', 'aiExamples',
  'keyBanner', 'deviceName', 'deviceId', 'pairingCode', 'firmwareVersion', 'appInfo',
  'devDot', 'devBadge', 'devStatus', 'devWifi', 'devIp', 'devBle', 'devFind', 'devForget', 'devList', 'devPairForm',
  'devPairHost', 'devPairToken', 'devPair', 'devHint', 'wifiTransportPanel',
  'deployStatus', 'deployBadge', 'deployProgress', 'deployProgressBar', 'deployTransport', 'deployPercent',
  'deployBytes', 'deploySpeed', 'deployEta', 'deployTime', 'deployPhases', 'deployChecks', 'deployAbort',
  // step flow: scan bar, board facts disclosure, deployment numbers, step markers
  'devProgress', 'devFacts', 'deployMeta', 'stepConnect', 'stepDescribe', 'stepDeploy',
  // cloud: claim a registered board by id and pairing token
  'devClaimOpen', 'devClaimForm', 'devClaimId', 'devClaimToken', 'devClaimName', 'devClaim',
  // the first method card is relabelled Cloud Wi-Fi for a cloud-registered board
  'methodWifi',
  // Wi-Fi setup over Bluetooth (step 1)
  'provPanel', 'provState', 'provSsid', 'provNetworks', 'provPassword', 'provScan', 'provJoin', 'provForget', 'provProgress', 'provHint',
  // enterprise Wi-Fi (PEAP, TTLS, EAP-TLS) in the same block
  'provAuth', 'provEnterprise', 'provIdentity', 'provUsername', 'provPhase2', 'provDomain', 'provCaBundle', 'provCa', 'provCert', 'provKey',
  // board connections (step 1): pairing two boards and the shared demo state
  'syncPanel', 'syncBadge', 'syncState', 'syncSelf', 'syncPeer', 'syncLink', 'syncValue', 'syncToggle', 'syncConnect', 'syncCode',
  'syncPairInput', 'syncPair', 'syncUnpair', 'syncHint',
  // the local Wi-Fi update flow (step 3): package, hotspot credentials, the board's page, completion
  'localPanel', 'localState', 'localPrepare', 'localHint', 'localSsid', 'localPass', 'localOpen', 'localHost', 'localToken', 'localDone', 'localFile',
  // multi-board projects (atech-projects.js): plan, build per role, assign boards, flash the project, verify
  'projectsPanel', 'projectBadge', 'projectPrompt', 'projectPlan', 'projectPreview', 'projectPreviewName', 'projectPreviewBoards',
  'projectPreviewContract', 'projectCreate', 'projectStatus', 'projectProgress', 'projectProgressBar', 'projectRoles', 'projectAssignHint',
  'projectFlash', 'projectRetry', 'projectDeployStatus', 'projectVerification', 'projectDiagnostics',
  'projectDiagLog', 'projectList', 'projectApplication',
  // V4: the transport choice and its requirements, the link facts per board, the hardware acceptance status
  'projectTransportHint', 'projectLinkDiag', 'projectHardwareStatus', 'sdkDocsLink',
  // final delivery: the two modes, the four-step multi-board flow, the topology, the board cards, the SDK card
  'introLine', 'modeSwitch', 'modeSingle', 'modeMulti', 'singleFlow', 'projectTitle', 'projectStepDescribe', 'projectStepPlan',
  'projectStepAssign', 'projectStepDeploy', 'projectTransports', 'projectTopology', 'projectTopologyNote', 'projectBoards', 'projectGoSingle',
  'projectCheckedBy', 'sdkPanel', 'sdkReadme', 'sdkApi', 'sdkHeaders', 'sdkExampleEspNow', 'sdkExampleWifi', 'sdkExampleBle', 'sdkTransports', 'sdkSoftware']);
const referenced = [...source.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]);
assert.ok(referenced.length > 10, 'module must address the builder card by element id');
assert.deepEqual(referenced.filter(id => !KNOWN_IDS.has(id)), [], 'every referenced id must be documented');

assert.match(source, /AtechBuilder\s*=\s*\{|root\.AtechBuilder\s*=/, 'module must expose AtechBuilder');
assert.match(source, /function mount\(/);
assert.match(source, /job\.demo !== identity\.demo/, 'deploy guard must compare the demo');
assert.match(source, /job\.firmware\.size > identity\.slotSize/, 'deploy guard must compare the slot size');
assert.match(source, /job\.deviceId !== identity\.id/, 'deploy guard must honour the bound device id');
assert.match(source, /for \(const method of \['wifi', 'hotspot'\]\) if \(avail\[method\]\.ok\) return method/,
  'automatic selection must try Wi-Fi (cloud or LAN), then the local Wi-Fi update; Bluetooth is not a firmware transport');
assert.doesNotMatch(source, /transport\.deploy\(/, 'the shared panel never streams firmware over Bluetooth');
assert.match(source, /Device offline: local Wi-Fi update available/, 'the offline badge copy');
assert.match(source, /\/api\/builds\/\$\{[^}]+\}\/package/, 'the local update downloads the signed package from the backend');
assert.match(source, /local-credentials/, 'the hotspot credentials come from the backend, owner only');
assert.match(source, /allowDowngrade/, 'a downgrade is sent only after the user confirmed it');
assert.match(source, /older version/, 'the downgrade confirmation names the situation');
assert.match(source, /DOWNGRADE_ARM_MS\s*=\s*60000\b/, 'a downgrade confirmation is valid for a minute');
assert.match(source, /downgradeConfirmed = \{jobId: job\.id, deviceId:/, 'a downgrade confirmation is bound to the board it was given for');
assert.match(source, /Downgrade refused/, 'a board refusal arms the confirmation for the next click');
assert.match(source, /hold the BOOT button for about 3 seconds/, 'the local update says how to bring the hotspot up by hand');
assert.match(source, /A certificate or key is too long \(4 KiB limit\)/, 'the per-file certificate limit is the board\'s');
assert.match(source, /Bluetooth setup carries at most 6 KiB/, 'an oversize enterprise profile is explained before it is sent');
assert.match(source, /\/api\/builds\/\$\{job\.id\}\/deploy/, 'Wi-Fi deployment goes through the same-origin backend');
assert.match(source, /\/api\/deployments\/\$\{id\}\/events/, 'deployment progress streams over SSE');
assert.match(source, /\/api\/devices\/pair/, 'pairing goes through the backend');
assert.doesNotMatch(source, /http:\/\/\$\{|192\.168\./, 'the browser never addresses the board directly');
assert.match(source, /choose it above and click Deploy again/, 'a failed transfer must offer, not auto-switch, the next transport');
assert.match(source, /KiB\/s/, 'transfer speed must be shown in KiB/s');
assert.match(source, /etaMs/, 'estimated time remaining must be shown');
assert.match(source, /EventSource\(/, 'progress must stream over SSE');
assert.match(source, /setInterval\(|function poll/, 'progress must fall back to polling');
assert.match(source, /build === job\.buildId/, 'the local update completes only when the board reports the new build id');
assert.match(source, /protocol\.CONTROL\[opName\]/, 'recovery controls go through the identity service');
assert.match(source, /board's own page|board's page/, 'the local update copy names the board page');
assert.doesNotMatch(source, /\bconfirm\(|\balert\(/, 'no blocking browser dialogs');
assert.doesNotMatch(source + css, /—/, 'copy must not contain em dashes');
assert.match(source, /\/api\/builds\/\$\{[^}]+\}\/firmware\.bin/, 'download link must point at the backend');
assert.match(css, /prefers-reduced-motion/);

// Runtime configuration (web-shared/atech-config.js): same-origin API base, poll-only transport for the
// hosted dashboard, honest copy about cloud Wi-Fi deployment.
assert.match(source, /root\.ATECH_CONFIG/, 'module must read window.ATECH_CONFIG');
assert.match(source, /function apiUrl\(/, 'every backend URL must go through apiUrl');
assert.match(source, /transport === 'poll'/, 'a poll-only transport must be supported');
assert.match(source, /usePolling \|\| typeof win\.EventSource !== 'function'/, 'poll mode must never open an EventSource');
assert.match(source, /Claim one in step 1/, 'hosted copy must point at claiming a board');
assert.match(source, /\/api\/devices\/claim/, 'claiming goes through the backend');
assert.match(source, /via: 'cloud'/, 'cloud deployments are requested explicitly');
assert.match(source, /Cloud Wi-Fi/, 'the cloud path is named');
assert.doesNotMatch(source, /fetch\((?!apiUrl)/, 'fetch must only be called through apiUrl');

// Board connections: commands reach a board only over a connection that exists; "connected" is live.
assert.match(source, /\/api\/devices\/\$\{[^}]+\}\/sync/, 'backend-reached boards get sync commands through the relay route');
assert.match(source, /Paired, not communicating/, 'a configured pairing without recent traffic is never shown as connected');
assert.match(source, /Queued; the board picks it up/, 'a cloud-queued command is reported as queued, not applied');
assert.match(source, /sessionStorage/, 'the pairing code is kept for the next board in this tab only');
assert.match(source, /pairingOp: true/, 'pairing changes ask for the owner grant like a Wi-Fi change');

// The projects panel (web-shared/atech-projects.js) follows the same rules: ids documented here and
// present in both pages, backend calls only through the builder's api(), polling only, no dialogs,
// no code on screen, no em dashes.
const projectsSource = fs.readFileSync(path.join(__dirname, 'atech-projects.js'), 'utf8');
const projectIds = [...projectsSource.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]);
assert.ok(projectIds.length > 15, 'the projects module addresses its panel by element id');
assert.deepEqual(projectIds.filter(id => !KNOWN_IDS.has(id)), [], 'every id the projects module references must be documented');
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const html = fs.readFileSync(path.join(__dirname, '..', demo, 'web', 'index.html'), 'utf8');
  for (const id of new Set(projectIds)) assert.ok(html.includes(`id="${id}"`), `${demo} must contain #${id}`);
  assert.ok(html.indexOf('/shared/atech-projects.js') > 0 && html.indexOf('/shared/atech-projects.js') < html.indexOf('/shared/atech-builder.js'),
            `${demo} must load the projects module before the builder`);
}
assert.match(projectsSource, /root\.AtechProjects\s*=/, 'the projects module must expose AtechProjects');
assert.match(source, /root\.AtechProjects\.mount\(/, 'the builder mounts the projects panel');
assert.doesNotMatch(projectsSource, /\bfetch\(/, 'the projects module calls the backend only through api()');
assert.doesNotMatch(projectsSource, /EventSource/, 'the projects module polls; it never streams');
assert.doesNotMatch(projectsSource, /\bconfirm\(|\balert\(/, 'no blocking browser dialogs');
assert.doesNotMatch(projectsSource, /—/, 'copy must not contain em dashes');
assert.match(projectsSource, /\/api\/projects\/plan/, 'planning goes through the plan route');
assert.match(projectsSource, /dryRun: true/, 'Plan previews without creating');
assert.match(projectsSource, /\/api\/group-deployments\//, 'the group deployment is followed');
assert.match(projectsSource, /\/retry/, 'a failed group can be retried');
assert.doesNotMatch(projectsSource, /\.code\b/, 'no code on screen: the panel never reads a build\'s code');

// Both dashboards carry a visible link to the connectivity SDK's documentation in the header, where it
// shows whatever the backend offers (the project panel hides itself on a backend without projects).
const SDK_README = 'https://github.com/rohanpk2/atech/blob/main/atech-ble-ota-demos/shared/AtechSync/README.md';
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const page = fs.readFileSync(path.join(__dirname, '..', demo, 'web', 'index.html'), 'utf8');
  const header = page.slice(page.indexOf('<header class="topbar">'), page.indexOf('</header>'));
  const link = header.match(/<a id="sdkDocsLink"[^>]*>/);
  assert.ok(link, `${demo}: the header carries the SDK documentation link`);
  assert.ok(link[0].includes(`href="${SDK_README}"`), `${demo}: the link points at the SDK README on GitHub`);
  assert.ok(/target="_blank"/.test(link[0]) && /rel="noreferrer"/.test(link[0]), `${demo}: the link opens in a new tab without a referrer`);
  assert.match(header, /<a id="sdkDocsLink"[^>]*>SDK docs<\/a>/, `${demo}: the link reads "SDK docs"`);
}

// The final-delivery structure: a mode switch above two switchable flows, the multi-board flow as
// four steps, the Developer SDK card between the flows and Advanced, every link into the SDK's
// GitHub tree, styles on the existing tokens only.
const SHARED_IDS = ['introLine', 'modeSwitch', 'modeSingle', 'modeMulti', 'singleFlow', 'projectsPanel', 'projectTitle', 'projectStepDescribe',
  'projectStepPlan', 'projectStepAssign', 'projectStepDeploy', 'projectTransports', 'projectTopology', 'projectTopologyNote', 'projectBoards',
  'projectGoSingle', 'projectCheckedBy', 'sdkPanel', 'sdkReadme', 'sdkApi', 'sdkHeaders', 'sdkExampleEspNow', 'sdkExampleWifi', 'sdkExampleBle',
  'sdkTransports', 'sdkSoftware'];
const GITHUB = 'https://github.com/rohanpk2/atech';
const builderCss = fs.readFileSync(path.join(__dirname, 'builder.css'), 'utf8');
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const page = fs.readFileSync(path.join(__dirname, '..', demo, 'web', 'index.html'), 'utf8');
  for (const id of SHARED_IDS) assert.ok(page.includes(`id="${id}"`), `${demo} must contain #${id}`);
  assert.match(page, /<ol id="singleFlow" class="steps-flow">/, `${demo}: the single-board steps are one switchable block`);
  assert.match(page, /id="projectStepDescribe"[\s\S]*id="projectStepPlan"[\s\S]*id="projectStepAssign"[\s\S]*id="projectStepDeploy"/, `${demo}: four steps in order`);
  assert.ok(page.indexOf('id="projectsPanel"') < page.indexOf('id="sdkPanel"') && page.indexOf('id="sdkPanel"') < page.indexOf('id="bleConsole"'),
            `${demo}: the SDK card sits between the flows and Advanced`);
  assert.match(page, new RegExp(`id="sdkReadme"[^>]*href="${GITHUB}/blob/main/atech-ble-ota-demos/shared/AtechSync/README\\.md"`), `${demo}: documentation link`);
  assert.match(page, /id="sdkApi"[^>]*href="[^"]*README\.md#the-synclink-contract"/, `${demo}: API reference link`);
  assert.match(page, new RegExp(`id="sdkHeaders"[^>]*href="${GITHUB}/tree/main/atech-ble-ota-demos/shared/AtechSync/src"`), `${demo}: header files link`);
  for (const [id, dir] of [['sdkExampleEspNow', 'EspNowPair'], ['sdkExampleWifi', 'WifiLanPair'], ['sdkExampleBle', 'BlePair']]) {
    assert.match(page, new RegExp(`id="${id}"[^>]*href="${GITHUB}/tree/main/atech-ble-ota-demos/shared/AtechSync/examples/${dir}"`), `${demo}: example ${dir}`);
  }
  for (const id of ['sdkReadme', 'sdkApi', 'sdkHeaders', 'sdkExampleEspNow', 'sdkExampleWifi', 'sdkExampleBle']) {
    const tag = page.match(new RegExp(`<a id="${id}"[^>]*>`))[0];
    assert.ok(/target="_blank"/.test(tag) && /rel="noreferrer"/.test(tag), `${demo}: #${id} opens in a new tab without a referrer`);
  }
  assert.doesNotMatch(page, /id="methodBle"/, `${demo}: Bluetooth is never a deployment method`);
  assert.match(page, /id="modeSingle"[^>]*aria-pressed="true"/, `${demo}: single board is the mode at load`);
  assert.match(page, /id="modeMulti"[^>]*disabled/, `${demo}: the multi-board mode waits for the backend`);
  assert.doesNotMatch(page + builderCss, /\u2014|\u00b7/, `${demo}: no em dashes or middle dots`);
}
for (const cls of ['.modes', '.methods.four', '.project-flow', '.project-head', '.topology', '.board-cards', '.board-card', '.board-rows', '.board-row', '.sdk-grid', '.verification']) {
  assert.ok(builderCss.includes(cls), `builder.css must style ${cls}`);
}
assert.deepEqual((builderCss.match(/#[0-9a-f]{3,8}\b/gi) || []).filter(c => c.toLowerCase() !== '#fff'), [], 'no new colour literals: the tokens of styles.css only');
assert.match(builderCss, /\.methods\.four \.method strong::before \{ display: none; \}/, 'the connection cards carry no decorative dot');
assert.match(builderCss, /\.topology \{[^}]*overflow-x: auto/, 'a narrow screen scrolls the drawing inside its box');
assert.match(builderCss, /\.topology svg \{[^}]*min-width: 480px/, 'the drawing never shrinks below a readable width');
assert.match(builderCss, /\.phases span, \.cell-state \{[^}]*color: var\(--muted\)/, 'resting chips read at AA contrast');
assert.match(builderCss, /\.cell::before \{ content: attr\(data-label\); color: var\(--muted\)/, 'the row cells name themselves at every width');
assert.match(builderCss, /\.cell \{[^}]*overflow-wrap: anywhere/, 'long stage text wraps inside its cell');
assert.match(builderCss, /\.topology \.arrow-label \{[^}]*paint-order: stroke/, 'arrow labels keep a halo over the lines');

console.log('Atech builder UI structure tests passed');
