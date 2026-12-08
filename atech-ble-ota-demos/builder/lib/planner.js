'use strict';

// The natural-language project planner: one prompt becomes a project manifest (board roles, hardware,
// connection, typed communication contract and one application prompt per board) through a
// structured LLM call, then the manifest is checked against what the platform can build. Nothing is
// created here; projects.js turns an accepted manifest into a project and its first revision.
const fs = require('node:fs');
const path = require('node:path');
const gpio = require('./gpio-policy');
const {ROLE_PATTERN, LIMITS, validateContract, normalizeContract} = require('./contracts');
const {transportIds, transportById, describeTransportsForPlanner} = require('./transports');

const PLANNER_TEMPLATE = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'planner.md'), 'utf8');
const HARDWARE = /^(onboard-led|boot-button|gpio:(\d{1,2}):(led|button|pwm|analog|digital-in|digital-out))$/;
const CONNECTION = 'esp-now';   // the default transport
const MAX_PROMPT = 4000;

function buildPlannerPrompt({config} = {}) {
  void config;
  return PLANNER_TEMPLATE.replace('{{GPIO_POLICY}}', gpio.describe()).replace('{{TRANSPORTS}}', describeTransportsForPlanner());
}

// transport: the user's choice, which the plan must use; null leaves it to the planner.
function buildPlannerMessages({prompt, transport = null}) {
  const chosen = transport ? transportById(transport) : null;
  const choice = chosen ? `\n\nThe user chose the ${chosen.name} connection: the manifest's \"connection\" must be \"${chosen.id}\".` : '';
  return [{
    role: 'user',
    content: `Plan this project.\n\nRequest: """${String(prompt).trim()}"""${choice}\n\n` +
             'Return the manifest JSON: name, summary, connection, boards, contract and unsupported.',
  }];
}

// A transport preference from a caller: a registry id or nothing; anything else is the caller's error.
function checkTransportPreference(transport) {
  if (transport == null || transport === '') return null;
  if (!transportById(transport)) throw new Error(`Unknown transport "${transport}"; one of ${transportIds().join(', ')}`);
  return String(transport);
}

// What the platform can build: the connection, the board count, role slugs, demos, the hardware
// vocabulary on permitted pins, a contract that passes the contract rules, boards that actually
// communicate, and nothing the planner itself marked unsupported.
function validateManifest(manifest, {config, transport = null} = {}) {
  const errors = [];
  const push = (rule, message) => errors.push({rule, message});
  const requested = checkTransportPreference(transport);
  if (!manifest || typeof manifest !== 'object') return {ok: false, errors: [{rule: 'shape', message: 'The plan is not an object'}]};
  if (!transportById(manifest.connection)) {
    push('connection', `The connection between boards must be ${transportIds().join(' or ')}; the plan asked for "${manifest.connection || ''}"`);
  } else if (requested && manifest.connection !== requested) {
    push('connection', `The user chose ${requested} but the plan uses ${manifest.connection}`);
  }
  const boards = Array.isArray(manifest.boards) ? manifest.boards : [];
  if (boards.length < 1 || boards.length > LIMITS.maxRoles) {
    push('board-count', `A project has 1 to ${LIMITS.maxRoles} boards; the plan has ${boards.length}`);
  }
  // A connection may carry fewer boards than the platform's limit (Bluetooth LE: three, the host's connections).
  const spec = transportById(manifest.connection);
  if (spec && boards.length > spec.maxBoards) push('boards', `${spec.name} connects at most ${spec.maxBoards} boards; the plan has ${boards.length}`);
  const roles = [];
  const seen = new Set();
  boards.forEach((board, index) => {
    const role = String(board && board.role != null ? board.role : '');
    if (!ROLE_PATTERN.test(role)) push('role', `Board ${index + 1} has role "${role}"; a role is 1 to 24 lowercase letters, digits or '-', starting with a letter`);
    else if (seen.has(role)) push('role', `Role "${role}" is used by two boards`);
    seen.add(role);
    roles.push(role);
    const demos = config && config.demos ? config.demos : {1: true, 2: true};
    if (!board || !demos[Number(board.demo)]) push('demo', `Board "${role}" asks for demo "${board && board.demo}"; this backend builds ${Object.keys(demos).join(' and ')}`);
    for (const item of Array.isArray(board && board.hardware) ? board.hardware : []) {
      const match = HARDWARE.exec(String(item));
      if (!match) { push('hardware', `Board "${role}" needs "${item}", which this platform cannot drive (onboard LED, BOOT button and simple parts on permitted GPIO pins only)`); continue; }
      if (match[2] !== undefined && !gpio.ALLOWED_PINS.includes(Number(match[2]))) {
        push('hardware', `Board "${role}" uses GPIO ${match[2]}, which is reserved; permitted pins: ${gpio.ALLOWED_PINS.join(', ')}`);
      }
    }
    const prompt = String(board && board.prompt != null ? board.prompt : '').trim();
    if (!prompt || prompt.length > MAX_PROMPT) push('prompt', `Board "${role}" has no application prompt (1 to ${MAX_PROMPT} characters)`);
  });
  const unsupported = Array.isArray(manifest.unsupported) ? manifest.unsupported.map(String).filter(Boolean) : [];
  if (unsupported.length) push('unsupported', `The request needs things this platform cannot build: ${unsupported.join('; ')}`);
  const contract = validateContract(manifest.contract ?? {keys: [], events: []}, roles);
  if (!contract.ok) push('contract', contract.errors.map(e => `${e.rule}: ${e.message}`).join('; '));
  const normalized = normalizeContract(manifest.contract);
  if (boards.length >= 2 && normalized.keys.length === 0 && normalized.events.length === 0) {
    push('no-communication', 'Two or more boards must share at least one key or one event; this plan shares nothing');
  }
  return {ok: errors.length === 0, errors};
}

async function planProject({prompt, provider, config, transport = null}) {
  if (!provider || typeof provider.plan !== 'function') throw new Error('This LLM provider cannot plan projects (no plan() method)');
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('A prompt is required');
  if (text.length > MAX_PROMPT) throw new Error(`The prompt must be at most ${MAX_PROMPT} characters`);
  const requested = checkTransportPreference(transport);
  const planned = await provider.plan({system: buildPlannerPrompt({config}), messages: buildPlannerMessages({prompt: text, transport: requested})});
  const {usage = null, model = null, costUsd = null, ...manifest} = planned;
  const check = validateManifest(manifest, {config, transport: requested});
  return {ok: check.ok, manifest, errors: check.errors, usage, model, costUsd};
}

module.exports = {HARDWARE, CONNECTION, buildPlannerPrompt, buildPlannerMessages, validateManifest, planProject, checkTransportPreference};
