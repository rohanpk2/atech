'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {normalizeContract, validateContract, describeContractForRole, extractSyncUsage, checkCodeAgainstContract,
       crossBoardReport, ROLE_PATTERN, LIMITS} = require('../lib/contracts');

const ROLES = ['left', 'right'];
const CONTRACT = {
  keys: [
    {key: 'demo.power', type: 'bool', description: 'the shared light', writers: ['left', 'right'], readers: ['left', 'right']},
    {key: 'count.total', type: 'int', writers: ['left'], readers: ['right']},
  ],
  events: [
    {name: 'button.pressed', description: 'a short BOOT press', from: ['left'], to: ['right']},
  ],
};
const LEFT_CODE = `#include <AtechApp.h>
// writes demo.power and count.total, emits button.pressed; the key "ghost.key" in this comment is ignored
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

test('a two-role contract with writers and readers is valid', () => {
  assert.deepEqual(validateContract(normalizeContract(CONTRACT), ROLES), {ok: true, errors: []});
});

test('normalizeContract fills defaults and tolerates missing sections', () => {
  const contract = normalizeContract({keys: [{key: 'a.b', type: 'bool', writers: ['left'], readers: ['right']}]});
  assert.deepEqual(contract.events, []);
  assert.equal(contract.keys[0].description, '');
  assert.deepEqual(normalizeContract(null), {keys: [], events: []});
  assert.deepEqual(normalizeContract({keys: 'nope', events: 7}), {keys: [], events: []});
});

test('a contract naming a role no board has is refused', () => {
  const bad = {keys: [{key: 'a.b', type: 'bool', writers: ['left'], readers: ['middle']}], events: []};
  const result = validateContract(normalizeContract(bad), ROLES);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.rule === 'unknown-role' && /middle/.test(e.message)));
});

test('too many keys, bad key names, bad types, duplicates and orphan keys are refused', () => {
  const keys = Array.from({length: 17}, (_, i) => ({key: `k${i}`, type: 'int', writers: ['left'], readers: ['right']}));
  assert.ok(validateContract(normalizeContract({keys}), ROLES).errors.some(e => e.rule === 'too-many-keys'));
  const bad = {
    keys: [
      {key: 'has space', type: 'bool', writers: ['left'], readers: ['right']},
      {key: 'x.y', type: 'double', writers: ['left'], readers: ['right']},
      {key: 'x.y', type: 'bool', writers: ['left'], readers: ['right']},
      {key: 'no.reader', type: 'bool', writers: ['left'], readers: []},
      {key: 'no.writer', type: 'bool', writers: [], readers: ['right']},
    ],
    events: [{name: '', from: ['left'], to: ['right']}, {name: 'dup', from: ['left'], to: ['right']}, {name: 'dup', from: ['left'], to: ['right']},
             {name: 'x'.repeat(33), from: ['left'], to: ['right']}],
  };
  const rules = validateContract(normalizeContract(bad), ROLES).errors.map(e => e.rule);
  for (const rule of ['key', 'type', 'duplicate-key', 'no-reader', 'no-writer', 'event-name', 'duplicate-event']) {
    assert.ok(rules.includes(rule), `${rule} expected in ${rules.join(', ')}`);
  }
});

test('extractSyncUsage finds literal keys and event names and ignores comments', () => {
  const usage = extractSyncUsage(LEFT_CODE);
  assert.deepEqual([...usage.writes.keys()].sort(), ['count.total', 'demo.power']);
  assert.deepEqual([...usage.writes.get('count.total')], ['int']);
  assert.deepEqual([...usage.emits], ['button.pressed']);
  assert.deepEqual([...usage.handles], ['button.pressed']);
  assert.equal(usage.writes.has('ghost.key'), false);
  assert.equal(usage.reads.has('ghost.key'), false);
  const right = extractSyncUsage(RIGHT_CODE);
  assert.deepEqual([...right.reads.keys()].sort(), ['count.total', 'demo.power']);
  assert.deepEqual([...right.reads.get('demo.power')].sort(), ['bool']);
  assert.ok(right.handles.has('button.pressed'));
  assert.equal(right.emits.size, 0);
});

test('checkCodeAgainstContract flags type mismatches, unknown keys, and writes or emits by a non-owner', () => {
  const contract = normalizeContract(CONTRACT);
  assert.equal(checkCodeAgainstContract(LEFT_CODE, contract, 'left').ok, true);
  assert.equal(checkCodeAgainstContract(RIGHT_CODE, contract, 'right').ok, true);
  const mismatch = checkCodeAgainstContract(LEFT_CODE.replace('setBool("demo.power", true)', 'setInt("demo.power", 1)'), contract, 'left');
  assert.ok(mismatch.violations.some(v => v.rule === 'type-mismatch' && /demo\.power/.test(v.message) && /bool/.test(v.message)));
  const unknown = checkCodeAgainstContract(LEFT_CODE.replace('setInt("count.total", 1)', 'setBool("other.key", true)'), contract, 'left');
  assert.ok(unknown.violations.some(v => v.rule === 'unknown-key' && /other\.key/.test(v.message)));
  const notWriter = checkCodeAgainstContract(RIGHT_CODE.replace('atech::sync::wait(100);', 'atech::sync::setInt("count.total", 2); atech::sync::wait(100);'), contract, 'right');
  assert.ok(notWriter.violations.some(v => v.rule === 'not-a-writer' && /count\.total/.test(v.message) && /right/.test(v.message)));
  const notEmitter = checkCodeAgainstContract(RIGHT_CODE.replace('atech::sync::wait(100);', 'atech::sync::emit("button.pressed"); atech::sync::wait(100);'), contract, 'right');
  assert.ok(notEmitter.violations.some(v => v.rule === 'not-an-emitter' && /button\.pressed/.test(v.message)));
  const unknownEvent = checkCodeAgainstContract(LEFT_CODE.replace('emit("button.pressed")', 'emit("alarm.ring")'), contract, 'left');
  assert.ok(unknownEvent.violations.some(v => v.rule === 'unknown-event' && /alarm\.ring/.test(v.message)));
  assert.ok(unknownEvent.violations.every(v => Number.isInteger(v.line) && v.line > 0), 'violations carry a line number');
  // No contract: nothing to check.
  assert.deepEqual(checkCodeAgainstContract(LEFT_CODE, null, 'left'), {ok: true, violations: []});
});

test('crossBoardReport sees a key its writers never set, a key nobody reads and an event nobody handles', () => {
  const contract = normalizeContract(CONTRACT);
  assert.deepEqual(crossBoardReport(contract, {left: LEFT_CODE, right: RIGHT_CODE}), {ok: true, problems: []});
  const lazyLeft = LEFT_CODE.replace('atech::sync::setInt("count.total", 1);', '');
  const report = crossBoardReport(contract, {left: lazyLeft, right: RIGHT_CODE});
  assert.equal(report.ok, false);
  assert.ok(report.problems.some(p => p.rule === 'key-never-written' && p.key === 'count.total' && /left/.test(p.message)));
  const deafRight = RIGHT_CODE.replace('if (strcmp(event.name, "button.pressed") == 0) {}', '');
  assert.ok(crossBoardReport(contract, {left: LEFT_CODE, right: deafRight}).problems.some(p => p.rule === 'event-never-handled' && p.event === 'button.pressed'));
  const blindRight = RIGHT_CODE.replace('atech::sync::getBool("demo.power", false)', 'false').replace('if (strcmp(c.key, "demo.power") == 0) {}', '');
  assert.ok(crossBoardReport(contract, {left: LEFT_CODE, right: blindRight}).problems.some(p => p.rule === 'key-never-read' && p.key === 'demo.power'));
  const mute = LEFT_CODE.replace('atech::sync::emit("button.pressed");', '');
  assert.ok(crossBoardReport(contract, {left: mute, right: RIGHT_CODE}).problems.some(p => p.rule === 'event-never-emitted' && p.event === 'button.pressed'));
  // A role whose code does not exist yet leaves its checks undecided rather than failing them.
  assert.deepEqual(crossBoardReport(contract, {left: LEFT_CODE}), {ok: true, problems: []});
});

test('describeContractForRole tells a role what it owns and what the other boards do', () => {
  const text = describeContractForRole(normalizeContract(CONTRACT), 'left', ROLES);
  assert.match(text, /role `left`/);
  assert.match(text, /`right`/);
  assert.match(text, /`demo\.power`[^\n]*bool/);
  assert.match(text, /`count\.total`[^\n]*int[^\n]*you write/i);
  assert.match(text, /`button\.pressed`[^\n]*you emit/i);
  assert.match(text, /the shared light/);
  const right = describeContractForRole(normalizeContract(CONTRACT), 'right', ROLES);
  assert.match(right, /`count\.total`[^\n]*you read/i);
  assert.match(right, /`button\.pressed`[^\n]*you receive/i);
  assert.doesNotMatch(right, /—/);
});

test('ROLE_PATTERN and LIMITS match the firmware', () => {
  assert.ok(ROLE_PATTERN.test('left-board'));
  assert.ok(!ROLE_PATTERN.test('Left'));
  assert.ok(!ROLE_PATTERN.test('1st'));
  assert.ok(!ROLE_PATTERN.test('a'.repeat(25)));
  assert.equal(LIMITS.maxKeys, 16);
  assert.equal(LIMITS.maxRoles, 4);
  assert.equal(LIMITS.maxName, 32);
});

test('a contract that is not an object, or whose entries are not objects, is refused with a shape error', () => {
  for (const raw of ['garbage', 42, [], {keys: 'nope'}, {events: 7}, {keys: [7]}, {keys: [{key: 'a.b', type: 'bool', writers: ['left'], readers: ['right']}], events: ['x']}]) {
    const result = validateContract(raw, ROLES);
    assert.equal(result.ok, false, JSON.stringify(raw));
    assert.ok(result.errors.some(e => e.rule === 'shape'), `${JSON.stringify(raw)} -> ${JSON.stringify(result.errors)}`);
  }
  assert.equal(validateContract(normalizeContract(CONTRACT), ROLES).ok, true, 'a normalized contract has no shape problem');
  assert.equal(validateContract(CONTRACT, ROLES).ok, true, 'a raw well-formed contract passes too');
});
