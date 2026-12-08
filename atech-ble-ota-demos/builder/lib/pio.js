'use strict';

// PlatformIO runner. Every invocation goes through one queue so AI builds,
// stock rebuilds and installer builds never compete for CPU or the package
// cache at the same time.
const {spawn} = require('node:child_process');
const {loadConfig} = require('./config');

const DIAGNOSTIC = /^(.+?):(\d+):(\d+):\s+(fatal error|error|warning):\s+(.*)$/;
const LINKER = /undefined reference to|multiple definition of/;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

let queue = Promise.resolve();

function stripAnsi(text) {
  return text.replace(ANSI, '');
}

// onStart(pid): the compiler process id, as soon as it is spawned (the workspace lock records it).
function runPio(args, {cwd, env = {}, timeoutMs = 600000, onLine, onStart, pioBin, jobs} = {}) {
  const config = pioBin && jobs !== undefined ? null : loadConfig();
  const bin = pioBin || config.pio;
  // `pio run -j N` bounds the parallel compiles; other subcommands do not accept it.
  const parallel = jobs === undefined ? config.pioJobs : jobs;
  const argv = args[0] === 'run' && Number.isInteger(parallel) && parallel > 0 ? [...args, '-j', String(parallel)] : args;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(bin, argv, {
      cwd,
      env: {...process.env, PLATFORMIO_DISABLE_PROGRESSBAR: 'true', PLATFORMIO_NO_ANSI: 'true', ...env},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (onStart && child.pid) { try { onStart(child.pid); } catch { /* a reporting hook never breaks the build */ } }
    let log = '';
    let remainder = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const handle = chunk => {
      const text = stripAnsi(chunk.toString());
      log += text;
      if (!onLine) return;
      remainder += text;
      const lines = remainder.split('\n');
      remainder = lines.pop();
      for (const line of lines) onLine(line);
    };
    child.stdout.on('data', handle);
    child.stderr.on('data', handle);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (onLine && remainder) onLine(remainder);
      resolve({code: timedOut ? -1 : code, log, timedOut});
    });
  });
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

function parseDiagnostics(log) {
  const diagnostics = [];
  const seen = new Set();
  for (const raw of String(log).split('\n')) {
    const line = raw.trimEnd();
    const match = line.match(DIAGNOSTIC);
    let entry = null;
    if (match) {
      entry = {
        file: match[1].trim(), line: Number(match[2]), col: Number(match[3]),
        severity: match[4] === 'warning' ? 'warning' : 'error', message: match[5].trim(),
      };
    } else if (LINKER.test(line)) {
      entry = {file: null, line: null, col: null, severity: 'error', message: line.trim()};
    }
    if (!entry) continue;
    const key = JSON.stringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push(entry);
  }
  return diagnostics;
}

module.exports = {runPio, parseDiagnostics, stripAnsi};
