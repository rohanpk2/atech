'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const styles = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const installHtml = fs.readFileSync(path.join(__dirname, 'install.html'), 'utf8');

const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
const duplicateIds = [...htmlIds].filter(id => [...html.matchAll(new RegExp(`\\bid="${id}"`, 'g'))].length !== 1);
assert.deepEqual(duplicateIds, [], 'HTML IDs must be unique');
const shared = fs.readFileSync(path.join(__dirname, '..', '..', 'web-shared', 'atech-builder.js'), 'utf8');
const referencedIds = new Set([...(app + shared).matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]));
assert.deepEqual([...referencedIds].filter(id => !htmlIds.has(id) && !/^method[A-Z]/.test(id)), [],
  'Every DOM ID referenced by app.js and the shared module must exist');

const BUILDER_IDS = ['aiPrompt', 'aiBuild', 'aiStatus', 'aiBadge', 'aiSummary', 'aiCode', 'aiCodeMeta', 'aiDeploy',
  'aiDownload', 'aiTarget', 'aiConfirm', 'aiRollback', 'aiAttempts', 'aiLog', 'aiBackend', 'aiBrowserNote',
  'aiReview', 'aiProgress', 'aiProgressBar', 'aiExamples', 'devFind', 'devPair', 'devPairHost', 'devPairToken',
  'methodWifi', 'methodHotspot', 'deployStatus', 'deployPercent', 'deploySpeed', 'deployEta', 'deployPhases', 'localPanel', 'localPrepare', 'localSsid', 'localPass', 'localToken', 'localDone'];
for (const id of BUILDER_IDS) assert.ok(htmlIds.has(id), `builder card must include #${id}`);

const order = ['/shared/atech-identity.js', '/shared/atech-builder.js', 'src="bleota-client.js', 'src="app.js']
  .map(needle => html.indexOf(needle));
assert.ok(order.every(index => index >= 0) && order.every((index, i) => i === 0 || index > order[i - 1]),
  'scripts must load identity, builder, bleota client, then app (which mounts the builder)');
assert.match(html, /<link rel="stylesheet" href="styles\.css(\?v=\d+)?">/);
assert.match(html, /<link rel="stylesheet" href="\/shared\/builder\.css(\?v=\d+)?">/);
assert.match(styles, /@media \(max-width:/);
assert.match(styles, /prefers-reduced-motion/);
assert.doesNotMatch(html + app + styles + installHtml, /—/, 'copy must not contain em dashes');

assert.match(html, /ATECH-&lt;suffix&gt;/, 'Wi-Fi fallback must identify the board hotspot');
assert.match(html, /http:\/\/192\.168\.4\.1/);
assert.match(html, /hold the physical <strong>BOOT<\/strong> button for about 3 seconds/);
assert.match(html, /does not upload over the hotspot/);
assert.match(html, /href="install\.html"/);
assert.match(html, /gb88/, 'the dashboard must credit the gb88 protocol it speaks');

assert.match(app, /namePrefix: 'Atech-Library-OTA'/);
assert.match(app, /optionalServices: \[BLEOTA\.BLEOTA_SERVICE, AtechIdentity\.IDENTITY_SERVICE, AtechProvision\.SERVICE, AtechSync\.SERVICE\]/);
assert.match(app, /AtechProvision\.createSession\(/, 'app.js must build the Wi-Fi setup session from the provisioning characteristics');
assert.match(app, /AtechSync\.STATUS_CHAR/, 'app.js must expose the board sync status service to the builder');
assert.ok(html.indexOf('/shared/atech-sync.js') < html.indexOf('/shared/atech-builder.js'), 'the sync module must load before the builder');
assert.match(html, /Board connections/, 'step 1 must carry the board connections block');
assert.ok(html.indexOf('/shared/atech-provision.js') < html.indexOf('/shared/atech-builder.js'), 'the provisioning module must load before the builder');
assert.ok(html.indexOf('/shared/atech-projects.js') > 0 && html.indexOf('/shared/atech-projects.js') < html.indexOf('/shared/atech-builder.js'),
          'the projects module must load before the builder');
assert.match(app, /writeValueWithResponse/, 'sector writes must use with-response writes so long writes work at any MTU');
assert.match(app, /BLEOTA\.buildSectorPackets\(/);
assert.match(app, /BLEOTA\.parseSectorAck\(/);
assert.match(app, /async function deployBytes\(/);
assert.match(app, /pendingOtaVerification\.buildId/);
assert.match(app, /window\.AtechDemo2Transport/);
assert.match(app, /AtechBuilder\.mount\(/);
assert.match(app, /Boolean\(navigator\.bluetooth\)/);
assert.doesNotMatch(app, /selectedTransport|selectTransport\(/, 'method selection lives in the shared deployment panel');
assert.match(app, /meta\.onProgress/, 'BLEOTA transfer must report progress to the shared deployment panel');
assert.match(html, /Join this network/, 'hotspot steps must cover home Wi-Fi provisioning');
assert.doesNotMatch(app, /\bfetch\s*\(|XMLHttpRequest/, 'app.js must not upload to the HTTP device portal');

assert.match(installHtml, /<esp-web-install-button[^>]*manifest="\/api\/installer\/2\/manifest\.json"/);
assert.match(installHtml, /esp-web-tools@10/);

console.log('Demo 2 dashboard structure tests passed');
