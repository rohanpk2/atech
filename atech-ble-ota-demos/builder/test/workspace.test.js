'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {loadConfig} = require('../lib/config');
const {rewritePlatformioIni, renderAppBuildHeader, prepareWorkspace, compileWorkspace, workspaceDir, removeWorkspace} = require('../lib/workspace');
const {buildFlagsEnv} = require('../lib/installer');

const baseConfig = loadConfig({});
const demo1Ini = fs.readFileSync(path.join(baseConfig.demos[1].dir, 'platformio.ini'), 'utf8');

function tempConfig() {
  const buildsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atech-builds-'));
  return {...baseConfig, buildsDir};
}

test('rewritePlatformioIni points lib_extra_dirs at the absolute shared dir and adds a build cache', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/abs/shared', cacheDir: '/abs/cache'});
  assert.match(out, /^lib_extra_dirs = \/abs\/shared$/m);
  assert.match(out, /^build_cache_dir = \/abs\/cache$/m);
  assert.match(out, /\[env:base\]/);
  assert.match(out, /\[env:ai\]/);
  assert.doesNotMatch(out, /lib_extra_dirs = \.\.\/shared/);
});

test('rewritePlatformioIni adds [env:ai] when the project lacks one', () => {
  const stripped = demo1Ini.replace(/\n;[^\n]*\n;[^\n]*\n\[env:ai\][^\n]*\n[^\n]*\n?/, '\n');
  assert.doesNotMatch(stripped, /\[env:ai\]/);
  const out = rewritePlatformioIni(stripped, {sharedDir: '/s', cacheDir: '/c'});
  assert.match(out, /\[env:ai\]\nbuild_flags = \$\{env\.build_flags\} -DDEMO_VERSION=3 -DATECH_AI_BUILD=1/);
});

test('renderAppBuildHeader escapes strings and keeps the version numeric', () => {
  const header = renderAppBuildHeader({buildId: 'ab12cd34', appName: 'Say "hi"', appVersion: 7,
                                       targetDeviceId: 'ATECH-AABBCCDDEEFF'});
  assert.match(header, /#define ATECH_BUILD_ID "ab12cd34"/);
  assert.match(header, /#define ATECH_APP_NAME "Say \\"hi\\""/);
  assert.match(header, /#define ATECH_APP_VERSION 7$/m);
  assert.match(header, /#define ATECH_TARGET_DEVICE_ID "ATECH-AABBCCDDEEFF"/);
});

test('prepareWorkspace copies the core sources and writes the generated app', async () => {
  const config = tempConfig();
  const code = '#include <AtechApp.h>\nvoid appSetup() {}\nvoid appLoop() { delay(10); }\n';
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const {dir} = await prepareWorkspace(1, {code, meta}, {config});
  assert.equal(dir, path.join(config.buildsDir, 'workspaces', 'demo1'));
  assert.ok(fs.existsSync(path.join(dir, 'platformio.ini')));
  assert.ok(fs.existsSync(path.join(dir, 'partitions.csv')));
  assert.ok(fs.existsSync(path.join(dir, 'src', 'main.cpp')));
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'app', 'user_app.cpp'), 'utf8'), code);
  assert.match(fs.readFileSync(path.join(dir, 'src', 'app', 'app_build.h'), 'utf8'), /deadbeef/);
  assert.match(fs.readFileSync(path.join(dir, 'platformio.ini'), 'utf8'),
               new RegExp(`lib_extra_dirs = ${config.sharedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // A second job overwrites the generated file in the persistent workspace.
  const second = await prepareWorkspace(1, {code: code + '// v2\n', meta}, {config});
  assert.equal(second.dir, dir);
  assert.match(fs.readFileSync(path.join(dir, 'src', 'app', 'user_app.cpp'), 'utf8'), /\/\/ v2/);
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('compileWorkspace builds the stock app for real', {skip: !process.env.ATECH_REAL_BUILD}, async () => {
  const config = tempConfig();
  const code = fs.readFileSync(path.join(config.demos[1].dir, 'src', 'app', 'user_app.cpp'), 'utf8');
  const meta = {buildId: 'realtest', appName: 'Real build test', appVersion: 3, targetDeviceId: ''};
  const {dir} = await prepareWorkspace(1, {code, meta}, {config});
  const lines = [];
  const result = await compileWorkspace(1, dir, {config, onLine: line => lines.push(line)});
  assert.equal(result.ok, true, result.diagnostics.map(d => d.message).join('\n'));
  assert.ok(fs.existsSync(result.firmwarePath));
  assert.ok(lines.length > 10);
  assert.deepEqual(result.diagnostics.filter(d => d.severity === 'error'), []);
});

test('rewritePlatformioIni makes the OTA size-check script path absolute', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/abs/shared', cacheDir: '/abs/cache'});
  assert.match(out, /^extra_scripts = post:\/abs\/shared\/tools\/check_ota_size\.py$/m);
  assert.doesNotMatch(out, /\.\.\/shared\/tools/);
});

test('rewritePlatformioIni bakes the cloud server URL into the AI environment only', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c', cloudUrl: 'https://api.example.com'});
  const ai = out.slice(out.indexOf('[env:ai]'));
  assert.match(ai, /^build_flags = .*'-DATECH_CLOUD_URL="https:\/\/api\.example\.com"'$/m);
  const base = out.slice(out.indexOf('[env:base]'), out.indexOf('[env:updated]'));
  assert.doesNotMatch(base, /ATECH_CLOUD_URL/);
  assert.doesNotMatch(rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c'}), /ATECH_CLOUD_URL/);
  const stripped = demo1Ini.replace(/\n;[^\n]*\n;[^\n]*\n\[env:ai\][^\n]*\n[^\n]*\n?/, '\n');
  const added = rewritePlatformioIni(stripped, {sharedDir: '/s', cacheDir: '/c', cloudUrl: 'https://a.b'});
  assert.match(added.slice(added.indexOf('[env:ai]')), /-DATECH_AI_BUILD=1 '-DATECH_CLOUD_URL="https:\/\/a\.b"'/);
});

test('prepareWorkspace passes the configured public URL through to the workspace ini', async () => {
  const config = {...tempConfig(), publicUrl: 'https://api.example.com'};
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const {dir} = await prepareWorkspace(1, {code: '#include <AtechApp.h>\nvoid appSetup() {}\nvoid appLoop() {}\n', meta}, {config});
  const ini = fs.readFileSync(path.join(dir, 'platformio.ini'), 'utf8');
  assert.match(ini, /ATECH_CLOUD_URL="https:\/\/api\.example\.com"/);
  assert.match(ini, new RegExp(`extra_scripts = post:${config.sharedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tools/check_ota_size\\.py`));
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('buildFlagsEnv bakes the public URL into the installer base build with quotes that survive SCons', () => {
  assert.deepEqual(buildFlagsEnv({publicUrl: null}), {});
  // PLATFORMIO_BUILD_FLAGS goes through shlex: the outer single quotes keep the inner double quotes.
  assert.deepEqual(buildFlagsEnv({publicUrl: 'https://a.b'}), {PLATFORMIO_BUILD_FLAGS: '\'-DATECH_CLOUD_URL="https://a.b"\''});
});

test('rewritePlatformioIni bakes the signing public key into the AI environment only', () => {
  const pub = '04' + 'ab'.repeat(64);
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c', cloudUrl: 'https://api.example.com', signingKey: pub});
  const ai = out.slice(out.indexOf('[env:ai]'));
  assert.match(ai, new RegExp(`'-DATECH_CLOUD_URL="https://api\\.example\\.com"' '-DATECH_FW_PUBKEY="${pub}"'$`, 'm'));
  assert.doesNotMatch(out.slice(0, out.indexOf('[env:ai]')), /ATECH_FW_PUBKEY/);
  const keyOnly = rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c', signingKey: pub});
  assert.match(keyOnly.slice(keyOnly.indexOf('[env:ai]')), /-DATECH_AI_BUILD=1 '-DATECH_FW_PUBKEY="04abab/);
  assert.doesNotMatch(rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c'}), /ATECH_FW_PUBKEY/);
});

test('prepareWorkspace passes the signing public key through to the workspace ini', async () => {
  const config = {...tempConfig(), publicUrl: 'https://api.example.com', signingPublicKey: '04' + 'ab'.repeat(64)};
  const {dir} = await prepareWorkspace(1, {code: '// app', meta: {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''}}, {config});
  const ini = fs.readFileSync(path.join(dir, 'platformio.ini'), 'utf8');
  assert.match(ini, /\[env:ai\][\s\S]*ATECH_FW_PUBKEY="04abab/);
});

test('prepareWorkspace with a slot gives each job its own directory and a shared libdeps dir', async () => {
  const config = tempConfig();
  const meta = {buildId: 'deadbeef', appName: 'Test', appVersion: 3, targetDeviceId: ''};
  const a = await prepareWorkspace(1, {code: 'A', meta}, {config, slot: 'aaaa'});
  const b = await prepareWorkspace(1, {code: 'B', meta}, {config, slot: 'bbbb'});
  assert.notEqual(a.dir, b.dir);
  assert.equal(a.dir, path.join(config.buildsDir, 'workspaces', 'demo1-aaaa'));
  assert.equal(fs.readFileSync(path.join(a.dir, 'src', 'app', 'user_app.cpp'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(b.dir, 'src', 'app', 'user_app.cpp'), 'utf8'), 'B');
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ini = fs.readFileSync(path.join(a.dir, 'platformio.ini'), 'utf8');
  assert.match(ini, new RegExp(`^\\[platformio\\]\\nlibdeps_dir = ${escape(path.join(config.buildsDir, 'libdeps', 'demo1'))}$`, 'm'));
  assert.equal(workspaceDir(config, 1), path.join(config.buildsDir, 'workspaces', 'demo1'), 'no slot keeps the per-demo directory');
  await removeWorkspace(a.dir, {config});
  assert.ok(!fs.existsSync(a.dir));
  assert.ok(fs.existsSync(b.dir), 'removing one workspace leaves the others');
  await assert.rejects(removeWorkspace('/etc', {config}), /workspace/);
  await assert.rejects(removeWorkspace(path.join(config.buildsDir, 'jobs'), {config}), /workspace/);
  await assert.rejects(removeWorkspace(path.join(config.buildsDir, 'workspaces'), {config}), /workspace/);
  fs.rmSync(config.buildsDir, {recursive: true, force: true});
});

test('rewritePlatformioIni adds a [platformio] libdeps_dir and keeps the env rewrites', () => {
  const out = rewritePlatformioIni(demo1Ini, {sharedDir: '/abs/shared', cacheDir: '/abs/cache', libdepsDir: '/abs/libdeps'});
  assert.match(out, /^\[platformio\]\nlibdeps_dir = \/abs\/libdeps$/m);
  assert.match(out, /^lib_extra_dirs = \/abs\/shared$/m);
  assert.match(out, /^build_cache_dir = \/abs\/cache$/m);
  assert.ok(out.indexOf('[platformio]') < out.indexOf('[env]'));
  const withSection = '[platformio]\ndefault_envs = base\n\n' + demo1Ini;
  const out2 = rewritePlatformioIni(withSection, {sharedDir: '/s', cacheDir: '/c', libdepsDir: '/l'});
  assert.equal((out2.match(/^\[platformio\]/mg) || []).length, 1, 'an existing [platformio] section gets the option');
  assert.match(out2, /^libdeps_dir = \/l$/m);
  assert.match(out2, /^default_envs = base$/m);
  assert.doesNotMatch(rewritePlatformioIni(demo1Ini, {sharedDir: '/s', cacheDir: '/c'}), /libdeps_dir/, 'no libdeps dir unless asked');
});
