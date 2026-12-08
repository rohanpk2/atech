'use strict';

// Typed communication contracts between the board roles of a multi-board project. A contract names
// the shared keys (with the firmware's value types and the roles that write and read each one) and
// the events (with the roles that emit and receive them). It is validated against the firmware's
// limits (shared/AtechSync/src/SyncTypes.h), described to the model for each role, checked against
// the code the model returns for that role, and checked across the roles' code once every role has
// some. Keys and events are matched as string literals in atech::sync calls; a name computed at run
// time is invisible here, which is acceptable for generated code that is asked to use literals.
const ROLE_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;
const KEY_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;
const TYPES = ['bool', 'int', 'float', 'string', 'json'];
const LIMITS = Object.freeze({maxKeys: 16, maxRoles: 4, maxName: 32});

const SETTERS = {setBool: 'bool', setInt: 'int', setFloat: 'float', setString: 'string', setJson: 'json'};
const GETTERS = {getBool: 'bool', getInt: 'int', getFloat: 'float', getString: 'string', getJson: 'json', has: null};

function names(value) {
  return Array.isArray(value) ? value.map(v => String(v)) : [];
}

function normalizeContract(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const keys = Array.isArray(source.keys)
    ? source.keys.filter(k => k && typeof k === 'object').map(k => ({
      key: String(k.key ?? ''), type: String(k.type ?? ''), description: String(k.description ?? ''),
      writers: names(k.writers), readers: names(k.readers),
    }))
    : [];
  const events = Array.isArray(source.events)
    ? source.events.filter(e => e && typeof e === 'object').map(e => ({
      name: String(e.name ?? ''), description: String(e.description ?? ''), from: names(e.from), to: names(e.to),
    }))
    : [];
  return {keys, events};
}

// A contract that is not a plain object, or whose keys/events are not arrays of objects, is refused
// rather than quietly read as empty.
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function contractShapeErrors(raw) {
  const errors = [];
  if (!isPlainObject(raw)) return [{rule: 'shape', message: 'The contract must be an object with "keys" and "events" arrays'}];
  for (const section of ['keys', 'events']) {
    if (raw[section] === undefined) continue;
    if (!Array.isArray(raw[section])) { errors.push({rule: 'shape', message: `"${section}" must be an array`}); continue; }
    raw[section].forEach((entry, index) => {
      if (!isPlainObject(entry)) errors.push({rule: 'shape', message: `"${section}[${index}]" must be an object`});
    });
  }
  return errors;
}

// `contract` may be raw (from a request) or normalized; shape problems are reported first.
function validateContract(contract, roles) {
  const shape = contractShapeErrors(contract);
  if (shape.length) return {ok: false, errors: shape};
  contract = normalizeContract(contract);
  const errors = [];
  const push = (rule, message) => errors.push({rule, message});
  const known = new Set(roles || []);
  const checkRoles = (list, where) => {
    for (const role of list) if (!known.has(role)) push('unknown-role', `${where} names role "${role}", which this project does not have`);
  };
  if (contract.keys.length > LIMITS.maxKeys) push('too-many-keys', `${contract.keys.length} shared keys; a board holds at most ${LIMITS.maxKeys}`);
  const seenKeys = new Set();
  for (const k of contract.keys) {
    if (!KEY_PATTERN.test(k.key)) push('key', `Key "${k.key}" must be 1 to 32 letters, digits, '.', '_' or '-'`);
    if (!TYPES.includes(k.type)) push('type', `Key "${k.key}" has type "${k.type}"; use one of ${TYPES.join(', ')}`);
    if (seenKeys.has(k.key)) push('duplicate-key', `Key "${k.key}" is declared twice`);
    seenKeys.add(k.key);
    if (!k.writers.length) push('no-writer', `Key "${k.key}" has no writer role`);
    if (!k.readers.length) push('no-reader', `Key "${k.key}" has no reader role`);
    checkRoles(k.writers, `Key "${k.key}"`);
    checkRoles(k.readers, `Key "${k.key}"`);
  }
  const seenEvents = new Set();
  for (const e of contract.events) {
    if (e.name.length < 1 || e.name.length > LIMITS.maxName) push('event-name', `Event name "${e.name}" must be 1 to ${LIMITS.maxName} characters`);
    if (seenEvents.has(e.name)) push('duplicate-event', `Event "${e.name}" is declared twice`);
    seenEvents.add(e.name);
    if (!e.from.length) push('no-emitter', `Event "${e.name}" has no emitting role`);
    if (!e.to.length) push('no-receiver', `Event "${e.name}" has no receiving role`);
    checkRoles(e.from, `Event "${e.name}"`);
    checkRoles(e.to, `Event "${e.name}"`);
  }
  return {ok: errors.length === 0, errors};
}

function others(list, role) {
  return list.filter(r => r !== role).map(r => `\`${r}\``).join(', ');
}

// The project section of the system prompt for one role: what the role owns, what the other boards do.
function describeContractForRole(contract, role, roles) {
  const otherRoles = (roles || []).filter(r => r !== role);
  const lines = [
    '## Multi-board project',
    '',
    `You are writing the firmware for role \`${role}\`. ` +
    (otherRoles.length ? `The other board${otherRoles.length > 1 ? 's' : ''} in this project: ${otherRoles.map(r => `\`${r}\``).join(', ')}. `
                       : 'This project has no other board yet. ') +
    'Every board runs the same protected core and shares the keys and events below over the board-to-board link. ' +
    'Use only these keys and events, with exactly these types, and nothing else from the shared state. Register your ' +
    'atech::sync::onChange and atech::sync::onEvent callbacks in appSetup() and treat a remote change as the truth.',
    '',
    'Shared keys:',
  ];
  if (!contract.keys.length) lines.push('- (none)');
  for (const k of contract.keys) {
    const writes = k.writers.includes(role), reads = k.readers.includes(role);
    const parts = [];
    if (writes && reads) parts.push('You write and read it');
    else if (writes) parts.push('You write it');
    else if (reads) parts.push('You read it');
    else parts.push('Not yours');
    const otherWriters = others(k.writers, role), otherReaders = others(k.readers, role);
    if (otherWriters) parts.push(`${writes ? 'also ' : ''}written by ${otherWriters}`);
    if (otherReaders) parts.push(`${reads ? 'also ' : ''}read by ${otherReaders}`);
    lines.push(`- \`${k.key}\` (${k.type})${k.description ? `: ${k.description}` : ''}. ${parts.join('; ')}.`);
  }
  lines.push('', 'Events:');
  if (!contract.events.length) lines.push('- (none)');
  for (const e of contract.events) {
    const emits = e.from.includes(role), receives = e.to.includes(role);
    const parts = [];
    if (emits && receives) parts.push('You emit and receive it');
    else if (emits) parts.push('You emit it');
    else if (receives) parts.push('You receive it');
    else parts.push('Not yours');
    const otherEmitters = others(e.from, role), otherReceivers = others(e.to, role);
    if (otherEmitters) parts.push(`${emits ? 'also ' : ''}emitted by ${otherEmitters}`);
    if (otherReceivers) parts.push(`${receives ? 'also ' : ''}received by ${otherReceivers}`);
    lines.push(`- \`${e.name}\`${e.description ? `: ${e.description}` : ''}. ${parts.join('; ')}.`);
  }
  return lines.join('\n');
}

// Blanks comments (keeping line structure) but leaves string literals, which hold the names we look for.
function stripComments(code) {
  return String(code)
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, match => ' '.repeat(match.length));
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

// Literal uses of the shared state in a user_app.cpp: writes and reads per key (with the value type
// each call implies), emitted event names, and the event names a callback compares against.
function extractSyncUsage(code) {
  const text = stripComments(code);
  const writes = new Map(), reads = new Map();
  const emits = new Set(), handles = new Set();
  const sites = [];
  const note = (map, key, type) => {
    if (!map.has(key)) map.set(key, new Set());
    if (type) map.get(key).add(type);
  };
  const scan = (pattern, onMatch) => {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) onMatch(match, lineOf(text, match.index));
  };
  scan(/\b(setBool|setInt|setFloat|setString|setJson)\s*\(\s*"([^"\n]*)"/g, (m, line) => {
    note(writes, m[2], SETTERS[m[1]]);
    sites.push({kind: 'write', key: m[2], type: SETTERS[m[1]], fn: m[1], line});
  });
  scan(/\b(getBool|getInt|getFloat|getString|getJson|has)\s*\(\s*"([^"\n]*)"/g, (m, line) => {
    note(reads, m[2], GETTERS[m[1]]);
    sites.push({kind: 'read', key: m[2], type: GETTERS[m[1]], fn: m[1], line});
  });
  scan(/\bstrn?cmp\s*\(\s*(?:[\w.>-]+\.key\s*,\s*"([^"\n]*)"|"([^"\n]*)"\s*,\s*[\w.>-]+\.key)/g, (m, line) => {
    const key = m[1] ?? m[2];
    note(reads, key, null);
    sites.push({kind: 'read', key, type: null, fn: 'strcmp', line});
  });
  scan(/\bemit\s*\(\s*"([^"\n]*)"/g, (m, line) => {
    emits.add(m[1]);
    sites.push({kind: 'emit', name: m[1], line});
  });
  scan(/\bstrn?cmp\s*\(\s*(?:[\w.>-]+\.name\s*,\s*"([^"\n]*)"|"([^"\n]*)"\s*,\s*[\w.>-]+\.name)/g, (m, line) => {
    const name = m[1] ?? m[2];
    handles.add(name);
    sites.push({kind: 'handle', name, line});
  });
  return {writes, reads, emits, handles, sites};
}

// One role's code against the contract: every literal key and event must be declared, with the
// declared type, and only an owner writes a key or emits an event.
function checkCodeAgainstContract(code, contract, role) {
  if (!contract) return {ok: true, violations: []};
  const normalized = normalizeContract(contract);
  const byKey = new Map(normalized.keys.map(k => [k.key, k]));
  const byEvent = new Map(normalized.events.map(e => [e.name, e]));
  const violations = [];
  const seen = new Set();
  const push = (rule, message, line) => {
    const id = `${rule}|${message}`;
    if (seen.has(id)) return;
    seen.add(id);
    violations.push({rule, message, line});
  };
  for (const site of extractSyncUsage(code).sites) {
    if (site.kind === 'write' || site.kind === 'read') {
      const entry = byKey.get(site.key);
      if (!entry) { push('unknown-key', `Key "${site.key}" is not declared in the project contract`, site.line); continue; }
      if (site.type && site.type !== entry.type) {
        push('type-mismatch', `Key "${site.key}" is declared ${entry.type} in the contract but ${site.fn}() treats it as ${site.type}`, site.line);
      }
      if (site.kind === 'write' && !entry.writers.includes(role)) {
        push('not-a-writer', `Role "${role}" does not write "${site.key}" in the contract (writers: ${entry.writers.join(', ')})`, site.line);
      }
    } else if (site.kind === 'emit') {
      const event = byEvent.get(site.name);
      if (!event) push('unknown-event', `Event "${site.name}" is not declared in the project contract`, site.line);
      else if (!event.from.includes(role)) push('not-an-emitter', `Role "${role}" does not emit "${site.name}" in the contract (emitters: ${event.from.join(', ')})`, site.line);
    } else if (site.kind === 'handle') {
      if (!byEvent.has(site.name)) push('unknown-event', `Event "${site.name}" is not declared in the project contract`, site.line);
    }
  }
  return {ok: violations.length === 0, violations};
}

// Across roles: a key some writer must set, a key some reader must read, an event some emitter must
// emit and some receiver must handle. A rule is decided only when every role it concerns has code.
function crossBoardReport(contract, codesByRole) {
  const normalized = normalizeContract(contract);
  const usage = {};
  for (const [role, code] of Object.entries(codesByRole || {})) {
    if (typeof code === 'string' && code) usage[role] = extractSyncUsage(code);
  }
  const present = roles => roles.length > 0 && roles.every(role => usage[role]);
  const problems = [];
  for (const k of normalized.keys) {
    if (present(k.writers) && !k.writers.some(role => usage[role].writes.has(k.key))) {
      problems.push({rule: 'key-never-written', key: k.key, message: `No writer of "${k.key}" (${k.writers.join(', ')}) ever sets it`});
    }
    if (present(k.readers) && !k.readers.some(role => usage[role].reads.has(k.key))) {
      problems.push({rule: 'key-never-read', key: k.key, message: `No reader of "${k.key}" (${k.readers.join(', ')}) ever reads it`});
    }
  }
  for (const e of normalized.events) {
    if (present(e.from) && !e.from.some(role => usage[role].emits.has(e.name))) {
      problems.push({rule: 'event-never-emitted', event: e.name, message: `No emitter of "${e.name}" (${e.from.join(', ')}) ever emits it`});
    }
    if (present(e.to) && !e.to.some(role => usage[role].handles.has(e.name))) {
      problems.push({rule: 'event-never-handled', event: e.name, message: `No receiver of "${e.name}" (${e.to.join(', ')}) handles it`});
    }
  }
  return {ok: problems.length === 0, problems};
}

module.exports = {ROLE_PATTERN, KEY_PATTERN, TYPES, LIMITS, normalizeContract, contractShapeErrors, validateContract, describeContractForRole,
                  extractSyncUsage, checkCodeAgainstContract, crossBoardReport};
