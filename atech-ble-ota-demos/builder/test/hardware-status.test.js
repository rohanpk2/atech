'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {readHardwareStatus} = require('../lib/hardware-status');

function reportsDir(reports) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atech-hw-'));
  reports.forEach((report, index) => {
    const run = path.join(dir, `2026120${index}T000000Z`);
    fs.mkdirSync(run);
    fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(report));
  });
  return dir;
}

test('no reports means every run is pending', () => {
  assert.deepEqual(readHardwareStatus(path.join(os.tmpdir(), 'atech-hw-does-not-exist')), {pending: true, runs: []});
  assert.deepEqual(readHardwareStatus(reportsDir([])), {pending: true, runs: []});
});

test('the latest report per run label is listed, skipped runs and unlabelled runs included', () => {
  const dir = reportsDir([
    {kind: 'hardware', run: 'stock', ok: false, passed: 3, failed: 1, skipped: 6, startedAt: '2026-12-09T10:00:00Z', finishedAt: '2026-12-09T10:01:00Z', boards: {A: 'ATECH-1', B: 'ATECH-2'}},
    {kind: 'hardware', run: 'stock', ok: true, passed: 11, failed: 0, skipped: 0, startedAt: '2026-12-10T10:00:00Z', finishedAt: '2026-12-10T10:02:00Z', boards: {A: 'ATECH-1', B: 'ATECH-2'}},
    {kind: 'hardware', skipped: true, startedAt: '2026-12-11T10:00:00Z', reason: 'fewer than two boards attached (found 0); this run needs two boards on USB'},
    {kind: 'host', run: 'stock', ok: true},   // never a hardware result
  ]);
  const status = readHardwareStatus(dir);
  assert.equal(status.pending, false);
  assert.deepEqual(status.runs.map(r => r.run), ['stock', 'unlabelled']);
  const stock = status.runs[0];
  assert.equal(stock.ok, true, 'the later report wins');
  assert.equal(stock.startedAt, '2026-12-10T10:00:00Z');
  assert.equal(stock.passed, 11);
  assert.deepEqual(stock.boards, {A: 'ATECH-1', B: 'ATECH-2'});
  assert.match(stock.dir, /20261201T000000Z$/);
  const skipped = status.runs[1];
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.ok, false);
  assert.match(skipped.reason, /two boards/);
});
