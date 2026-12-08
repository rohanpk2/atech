'use strict';

// The hardware acceptance status the dashboard shows: the latest two-board harness report per run
// label under the reports directory (shared/tools/two_board_harness.py writes
// reports/hardware/<timestamp>/report.json with kind "hardware"). Nothing here is ever simulated:
// a report of another kind is ignored, and no report at all means every run is pending.
const fs = require('node:fs');
const path = require('node:path');

function readReport(dir, entry) {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(dir, entry, 'report.json'), 'utf8'));
    if (!report || report.kind !== 'hardware') return null;
    return {
      run: report.run ? String(report.run) : 'unlabelled',
      ok: report.ok === true, skipped: report.skipped === true, reason: report.reason || null,
      startedAt: report.startedAt || null, finishedAt: report.finishedAt || null,
      passed: Number(report.passed) || 0, failed: Number(report.failed) || 0, skippedSteps: Number(report.skipped === true ? 0 : report.skipped) || 0,
      boards: report.boards && typeof report.boards === 'object' ? report.boards : {},
      profile: report.profile || null, bench: report.bench || null, ota: report.ota || null, dir: entry,
    };
  } catch { return null; }
}

function readHardwareStatus(reportsDir) {
  let entries = [];
  try { entries = fs.readdirSync(reportsDir).sort(); } catch { return {pending: true, runs: []}; }
  const latest = new Map();
  for (const entry of entries) {
    const report = readReport(reportsDir, entry);
    if (!report) continue;
    const current = latest.get(report.run);
    if (!current || String(report.startedAt || '') >= String(current.startedAt || '')) latest.set(report.run, report);
  }
  const runs = [...latest.values()].sort((a, b) => (a.run < b.run ? -1 : a.run > b.run ? 1 : 0));
  return {pending: runs.length === 0, runs};
}

module.exports = {readHardwareStatus};
