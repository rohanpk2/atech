'use strict';

// Shared between the prompt assembly and the providers so neither imports the
// other (which would be circular).
const {z} = require('zod');

const GENERATION_SCHEMA = z.object({
  name: z.string().min(1).max(40).describe('Short human-readable app name, 1 to 40 characters'),
  summary: z.string().max(400).describe('One or two sentences describing what the app does'),
  code: z.string().min(1).describe('Complete contents of src/app/user_app.cpp'),
});

const GENERATION_JSON_SCHEMA = {
  type: 'object',
  properties: {
    name: {type: 'string', minLength: 1, maxLength: 40, description: 'Short human-readable app name'},
    summary: {type: 'string', maxLength: 400, description: 'One or two sentences describing what the app does'},
    code: {type: 'string', minLength: 1, description: 'Complete contents of src/app/user_app.cpp'},
  },
  required: ['name', 'summary', 'code'],
  additionalProperties: false,
};

// The project planner's manifest (planner.js): what one prompt becomes before any firmware is written.
const CONTRACT_KEY_SCHEMA = z.object({
  key: z.string().min(1).max(32), type: z.enum(['bool', 'int', 'float', 'string', 'json']), description: z.string().max(200),
  writers: z.array(z.string().max(24)), readers: z.array(z.string().max(24)),
});
const CONTRACT_EVENT_SCHEMA = z.object({
  name: z.string().min(1).max(32), description: z.string().max(200), from: z.array(z.string().max(24)), to: z.array(z.string().max(24)),
});
const PLAN_SCHEMA = z.object({
  name: z.string().min(1).max(40).describe('Short project name'),
  summary: z.string().max(400).describe('One or two sentences on what the boards do together'),
  connection: z.enum(['esp-now', 'wifi-lan', 'wifi', 'ble', 'matter', 'mesh', 'other']).describe('How the boards talk; esp-now and wifi-lan can be built'),
  boards: z.array(z.object({
    role: z.string().min(1).max(24), demo: z.number().int(), description: z.string().max(200),
    hardware: z.array(z.string().max(40)), prompt: z.string().min(1).max(4000),
  })).min(1).max(6),
  contract: z.object({keys: z.array(CONTRACT_KEY_SCHEMA), events: z.array(CONTRACT_EVENT_SCHEMA)}),
  unsupported: z.array(z.string().max(200)).describe('Requested things the platform cannot build; empty when everything can'),
});

const roleList = {type: 'array', items: {type: 'string', maxLength: 24}};
const PLAN_JSON_SCHEMA = {
  type: 'object',
  properties: {
    name: {type: 'string', minLength: 1, maxLength: 40},
    summary: {type: 'string', maxLength: 400},
    connection: {type: 'string', enum: ['esp-now', 'wifi-lan', 'wifi', 'ble', 'matter', 'mesh', 'other']},
    boards: {type: 'array', minItems: 1, maxItems: 6, items: {
      type: 'object',
      properties: {role: {type: 'string', minLength: 1, maxLength: 24}, demo: {type: 'integer'}, description: {type: 'string', maxLength: 200},
                   hardware: {type: 'array', items: {type: 'string', maxLength: 40}}, prompt: {type: 'string', minLength: 1, maxLength: 4000}},
      required: ['role', 'demo', 'description', 'hardware', 'prompt'], additionalProperties: false,
    }},
    contract: {type: 'object', properties: {
      keys: {type: 'array', items: {type: 'object', properties: {
        key: {type: 'string', minLength: 1, maxLength: 32}, type: {type: 'string', enum: ['bool', 'int', 'float', 'string', 'json']},
        description: {type: 'string', maxLength: 200}, writers: roleList, readers: roleList,
      }, required: ['key', 'type', 'description', 'writers', 'readers'], additionalProperties: false}},
      events: {type: 'array', items: {type: 'object', properties: {
        name: {type: 'string', minLength: 1, maxLength: 32}, description: {type: 'string', maxLength: 200}, from: roleList, to: roleList,
      }, required: ['name', 'description', 'from', 'to'], additionalProperties: false}},
    }, required: ['keys', 'events'], additionalProperties: false},
    unsupported: {type: 'array', items: {type: 'string', maxLength: 200}},
  },
  required: ['name', 'summary', 'connection', 'boards', 'contract', 'unsupported'],
  additionalProperties: false,
};

// Single-turn CLIs (claude -p) get the whole exchange as one prompt.
function flattenMessages(messages) {
  const parts = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      parts.push(`Your previous answer was:\n\n${message.content}`);
    } else {
      parts.push(message.content);
    }
  }
  return parts.join('\n\n---\n\n');
}

module.exports = {GENERATION_SCHEMA, GENERATION_JSON_SCHEMA, PLAN_SCHEMA, PLAN_JSON_SCHEMA, flattenMessages};
