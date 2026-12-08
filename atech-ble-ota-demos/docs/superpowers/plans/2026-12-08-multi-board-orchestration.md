# Multi-board project orchestration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One prompt plans a two-board ESP-NOW project, generates and compiles one firmware per role, deploys both boards in order, and verifies that they authenticate, pair and exchange state; with the harness, planner, orchestrator, dashboard and hardening the brief lists.

**Architecture:** Firmware: a role image carries its project membership as compile-time constants; a portable `ProjectDiscovery` unit broadcasts sealed DISCOVER frames and drives the engine's unchanged pairing handshake with a key both members derive from the project's group key; `SyncSession` gains discovery routing and a replay guard. Backend: `planner.js` (structured LLM call, manifest validation), `group-deploy.js` (persistent sequential deployments over the existing LAN/cloud stores, verification through the sync relay), hardened workspace lock, atomic project persistence. Dashboard: a shared `atech-projects.js` panel mounted by the builder.

**Tech Stack:** C++17 (Arduino-ESP32 3.3, host tests with clang++), Node 20+ (`node:test`), Python 3 + pyserial (harness), vanilla browser JS + jsdom tests.

**Spec:** `docs/superpowers/specs/2026-12-08-multi-board-orchestration-design.md`

## Global Constraints

- Engine (`SyncEngine`, `SyncCodec`, `SyncStore`) unchanged except `SyncTypes.h` gaining `Type::Discover = 11` (and the frame-header type range); the engine never receives type 11.
- Wire limits unchanged; DISCOVER body is at most 47 bytes.
- No secret (group key, pairing key) in any JSON, serial line or job snapshot; `app_build.h` is the only place the group key is written, inside a job's workspace.
- `AtechSyncConfig`, `AtechCoreConfig` grow by appended fields only; `AtechSyncApp.h` additions only.
- Existing tests keep every assertion; the three core-version pins stay at 1.4.0 (no core change this milestone).
- `prepareWorkspace` keeps the per-demo directory; incremental builds stay (measured 4 s).
- Dashboard: every new `$('id')` in `atech-builder.js` goes into KNOWN_IDS and both index.html files; no raw `fetch`, `alert`, `confirm` or em dash; no code on screen.
- No hardware claims: the harness and acceptance doc say "pending" while no board is attached.
- Commit per task; never add `.ai-builds/`, `.pio/`, `node_modules/`, `__pycache__/`, `reports/`.

## Review Focus

1. A DISCOVER sealed under another project's key must be dropped and counted, never pair (Task 3 host test).
2. A board that boots a firmware of a different project id or revision must forget its old peers and state table before discovery runs (Task 4 structure test, Task 3 persistence test).
3. Two backend processes preparing the same demo at the same instant: exactly one holds the lock; a live heartbeating build is never reclaimed (Task 1 process test).
4. A group deployment whose role was reassigned after its build must be refused with the rebuild message, not flashed onto the wrong board (Task 6 test).
5. A replayed STATE frame (same salt, lower counter) must not touch the engine or keep a peer "connected" (Task 3 host test).

---

### Task 1: Workspace lock hardening (WS6)

**Files:**
- Modify: `builder/lib/workspace.js`, `builder/lib/jobs.js:236-320`, `deploy/warm-cache.js:44-48`, `builder/test/workspace.test.js`, `builder/test/jobs.test.js`, `builder/test/helpers.js`, `deploy/warm-cache.test.js`

**Interfaces:**
```js
LOCK_STALE_MS = 5 * 60 * 1000; LOCK_HEARTBEAT_MS = 30 * 1000;   // LOCK_MAX_AGE_MS removed
acquireWorkspaceLock(config, demo, slot)   // fs.openSync(file, 'wx'); on EEXIST read holder: same slot → refresh; stale (pid dead or mtime older than LOCK_STALE_MS) → unlink and retry once; else throw "held by job"
holdWorkspaceLock(lockPath, {intervalMs = LOCK_HEARTBEAT_MS} = {}) -> {stop()}   // touches mtime (utimes) on an unref'd interval
prepareWorkspace(demo, {code, meta}, {config, slot})   // slot required: throws 'prepareWorkspace needs a slot (the job id, "warm-cache", ...)'
// jobs.js: const hold = workspace.holdWorkspaceLock(lock) after prepare; hold.stop() in finally before release
// warm-cache.js: slot 'warm-cache', releaseWorkspace in finally
```

- [ ] **Step 1: Tests first.** `workspace.test.js`: replace the "stale lock" test: a lock with a dead pid is taken over; a lock with this pid and an mtime set 6 minutes back (`fs.utimesSync`) is taken over; a lock with this pid and a fresh mtime but a different slot is refused even when `at` is 3 hours old (no age-based reclaim); `holdWorkspaceLock` advances the mtime (interval 20 ms, wait 60 ms, compare `mtimeMs`); `prepareWorkspace` without a slot rejects with `/needs a slot/`. New test `two processes racing for one lock: exactly one wins`: write a small script to a temp file that requires `lib/workspace.js`, calls `prepareWorkspace(1, {code, meta}, {config: {...}, slot: process.argv[2]})` after a shared `Atomics.wait`-free barrier (both spawned with `execFile` at once; each prints `ok`/`held`), run 2 children with `child_process.execFile` concurrently against one temp builds dir, assert one `ok` and one `held`, then `readWorkspaceLock` names the winner. `jobs.test.js`: `fakeWorkspace.holdWorkspaceLock` recorded as `held` and `stopped` (helpers.js gains `holdWorkspaceLock(lock)` returning `{stop}` that records). `deploy/warm-cache.test.js`: the fake `prepareWorkspace` receives `slot: 'warm-cache'` and `releaseWorkspace` is called for both demos.
- [ ] **Step 2: Run** `node --test test/workspace.test.js test/jobs.test.js ../deploy/warm-cache.test.js` → FAIL.
- [ ] **Step 3: Implement.** **Step 4:** the three files pass; `npm test` green. **Step 5: Commit** `fix(builder): atomic, heartbeating workspace lock that every writer takes`.

---

### Task 2: Atomic project persistence (WS6)

**Files:**
- Modify: `builder/lib/projects.js`, `builder/server.js` (revisions route), `builder/test/projects.test.js`, `builder/test/server.test.js`

**Interfaces:**
```js
persist(project)            // writes project.json.tmp then renameSync
createRevision(id, {prompt, roles, contract, build = true}) -> {revision, builds, done}
   // validates, creates the jobs (when build) BEFORE appending the revision; one persist with builds filled; jobs.run after persist
addRevision / buildRevision stay for callers that want the two halves (buildRevision persists once at the end)
```

- [ ] **Step 1: Tests.** `projects.test.js`: `createRevision` with a jobs store whose `create` throws on the second role leaves `project.revisions` empty on disk and in memory; a successful `createRevision` writes one revision whose `builds` has both roles in the persisted file (read `project.json` once, no intermediate state); `project.json.tmp` never remains. `server.test.js`: the revisions route still answers 202 `{rev, builds}`.
- [ ] **Step 2–5:** run (FAIL), implement (route uses `createRevision`), `npm test`, commit `fix(builder): revisions persist atomically with their builds`.

---

### Task 3: Portable discovery, HMAC, role bindings, replay guard (WS2)

**Files:**
- Create: `shared/AtechSync/src/SyncHmac.h/.cpp` (SHA-256, HMAC-SHA256), `ProjectDiscovery.h/.cpp`
- Modify: `shared/AtechSync/src/SyncTypes.h` (`Discover = 11`), `SyncFrame.cpp` (type range), `PeerDirectory.h/.cpp` (roles), `SyncSession.h/.cpp` (discovery key + sink, replay guard, counters `discoverRejected`, `replays`), `SyncPersistence.h/.cpp` (`project` blob), `sync.test.js` (sources), `test/host/fake_sealer.h` (salt+counter IV), `test/host/support_test.cpp`, `test/host/transport_test.cpp`

**Interfaces:**
```cpp
// SyncHmac.h (atech::syncproto)
void sha256(const uint8_t *data, size_t len, uint8_t out[32]);
void hmacSha256(const uint8_t *key, size_t keyLen, const uint8_t *data, size_t len, uint8_t out[32]);
// PeerDirectory additions
bool bindRole(const uint8_t addr[6], const char *role);   // 1..23 chars, same slot table as ids (a slot may hold id and/or role)
const char *roleFor(const uint8_t addr[6]) const;         // "" when none
// ProjectDiscovery.h
struct ProjectMembership { bool valid; uint8_t id[6]; uint16_t rev; uint32_t contractHash; uint8_t members; char role[PEER_ID_CAP]; uint8_t key[KEY_BYTES];
  static bool parse(const char *idHex12, uint16_t rev, const char *role, const char *keyHex32, const char *hashHex8, uint8_t members, ProjectMembership &out); };
struct DiscoverMessage { uint8_t id[6]; uint16_t rev; uint32_t contractHash; uint8_t members; uint8_t channel; uint8_t nonce[8]; char role[PEER_ID_CAP]; };
constexpr uint32_t DISCOVER_INTERVAL_MS = 3000;  extern const uint8_t BROADCAST_ADDRESS[6];
class DiscoverySink { virtual void onDiscover(const uint8_t from[6], const uint8_t *body, size_t len, uint32_t nowMs) = 0; };
class ProjectDiscovery : public DiscoverySink {
  ProjectDiscovery(SyncEngine &engine, SyncSession &session, PeerDirectory &directory);
  void begin(const ProjectMembership &m, uint32_t (*random)(), uint32_t nowMs);
  void tick(uint32_t nowMs, uint8_t channel);            // broadcast while confirmed peers < members-1
  void onDiscover(...) override;                          // compatible+unknown → derive key, openPairing (higher MAC) or pairWith (lower); incompatible → record, unpair if known
  const ProjectMembership &membership() const; struct Incompatible {bool present; uint8_t mac[6]; uint16_t rev; uint32_t contractHash; char role[PEER_ID_CAP]; uint32_t seenMs;}; const Incompatible &incompatible() const;
  size_t discovered() const; uint32_t broadcasts() const;
  static size_t encode(const ProjectMembership &m, uint8_t channel, const uint8_t nonce[8], uint8_t *out, size_t cap);
  static bool decode(const uint8_t *body, size_t len, DiscoverMessage &out);
  static void derivePairKey(const uint8_t groupKey[KEY_BYTES], const uint8_t macA[6], const uint8_t macB[6], uint8_t out[KEY_BYTES]); };
// SyncSession additions
void setDiscovery(const uint8_t groupKey[KEY_BYTES], DiscoverySink *sink);   // keyFor(Discover) = group key; onFrame routes Discover to the sink before the engine
struct SessionCounters { ...; uint32_t discoverRejected; uint32_t replays; };
// SyncPersistence additions
static constexpr const char *PROJECT_KEY = "project";   // blob id[6] rev u16 hash u32
bool loadProject(SyncStorage &, uint8_t id[6], uint16_t &rev, uint32_t &hash); bool saveProject(SyncStorage &, const uint8_t id[6], uint16_t rev, uint32_t hash);
```

- [ ] **Step 1: Tests.** `support_test.cpp`: `sha256("abc")` = `ba7816bf…15ad`; HMAC RFC 4231 case 2 (`Jefe`, `what do ya want for nothing?`) = `5bdcc146…`; `derivePairKey` symmetric in MAC order and different for another group key; `ProjectMembership::parse` accepts a 12-hex id and 32-hex key, rejects odd lengths; `encode/decode` round trip, role of 23 chars, rejects a body with trailing bytes and a 24-char role; `PeerDirectory` `bindRole`/`roleFor` beside `bind`; `SyncPersistence` project blob round trip. `transport_test.cpp`: `two_members_discover_and_pair_without_a_code` (both stacks `setDiscovery(groupKey, &discovery)`, both begin with the same membership (members 2), different roles; `run` 4 s → both Connected, `a.directory.roleFor(MAC_B) == "right"`, `discovery.broadcasts() >= 1`, no pairing code ever issued); `a_stranger_project_cannot_pair` (stack C with another group key: A's `discoverRejected >= 1`, A has no peer C after 5 s); `an_incompatible_revision_is_reported_and_unpaired` (C same id/key, rev 2: `a.discovery.incompatible().present && rev == 2`, no pairing; then pair A–B, make B announce rev 2 → A unpairs B); `a_replayed_state_frame_is_dropped` (capture the sealed STATE frame from `bus.posted`, deliver it again to B after 1 s → `b.session.counters().replays == 1`, `b.engine.stats().received` unchanged, store unchanged); `a_rebooted_peer_with_a_new_salt_is_accepted`.
- [ ] **Step 2:** `node shared/AtechSync/sync.test.js` → compile failure. **Step 3: Implement.** **Step 4:** host tests pass; `wiring.test.js`/`startup.test.js` pass. **Step 5: Commit** `feat(sync): project discovery with derived pairing keys, role bindings and a replay guard`.

---

### Task 4: Membership on the board and in the build (WS2)

**Files:**
- Modify: `shared/AtechSync/src/AtechSync.h` (config: `projectId, projectRev, projectRole, projectKey, contractHash, projectMembers`), `AtechSync.cpp` (membership, discovery tick under the lock, NVS project record, status JSON `project` + `peers[].role`, compact JSON `rev`/`role`), `AtechSyncApp.h` (`const char *role(); const char *peerRoleAt(size_t);`), `library.json` (1.2.0)
- Modify: `demo1-custom-gatt/src/main.cpp`, `demo2-bleota-library/src/main.cpp` (syncConfig project fields), both `src/app/app_build.h` (defaults)
- Modify: `builder/lib/workspace.js` (`renderAppBuildHeader` project defines), `builder/lib/jobs.js` (meta from `job.project` + the store-provided `groupKey`/`contractHash`), `builder/lib/projects.js` (`groupKey` per project, `contractHash` per revision, passed into the job's `project` context as `buildSecrets` that never enter `job.project`), `builder/lib/cloud-devices.js` (`parseSyncReport` passes `project`), `web-shared/atech-sync.js` (`normalizeStatus` passes `project`, `role`)
- Tests: `shared/AtechSync/wiring.test.js`, `startup.test.js`, `builder/test/workspace.test.js`, `jobs.test.js`, `projects.test.js`, `cloud-devices.test.js`

- [ ] **Step 1: Tests.** wiring: `AtechSync.cpp` contains `ProjectDiscovery discovery` and `discovery.tick(` inside `service()`, `"project"` key, `\"role\":`; no JSON line concatenates `projectKey`/`membership.key`/`hexEncode(` of a key (extend the key-printing check to every `json +=` line); `AtechSyncApp.h` declares `role()` and `peerRoleAt(`; both mains set `syncConfig.projectId = ATECH_PROJECT_ID` … `syncConfig.projectMembers = ATECH_PROJECT_MEMBERS`; both `app_build.h` default the six macros. workspace: `renderAppBuildHeader({..., project: {id, rev, role, members, contractHash, groupKey}})` emits the six defines and `""`/`0` without a project. jobs: a project job's workspace meta carries the project values, and `jobs.get(id).project` has no `groupKey`. projects: `create` stores a 32-hex `groupKey`, `createRevision` stores `contractHash` (8 hex, stable for the same contract, different for another), and `buildRevision` passes `buildSecrets: {groupKey, contractHash, members}` to `jobs.create`. cloud-devices: `parseSyncReport('{"paired":true,...,"project":{"id":"…","rev":2,"role":"left"}}').project.rev === 2`.
- [ ] **Step 2–4:** run (FAIL), implement, host + structure + backend tests pass; `pio run -e ai -e base` (demo1) and `-e ai` (demo2) SUCCESS. **Step 5: Commit** `feat: project membership baked into role firmware; boards of one project pair by themselves`.

---

### Task 5: Natural-language planner (WS3)

**Files:**
- Create: `builder/prompts/planner.md`, `builder/lib/planner.js`, `builder/test/planner.test.js`
- Modify: `builder/lib/llm-common.js` (`PLAN_SCHEMA`, `PLAN_JSON_SCHEMA`), `builder/lib/providers/anthropic.js` + `claude-cli.js` (`plan({system, messages})` sharing the structured call), `builder/lib/projects.js` (`createFromManifest(manifest, {ownerId, prompt, planner: {model}})`), `builder/server.js` (`POST /api/projects/plan`), `builder/test/providers.test.js`, `projects.test.js`, `server.test.js`, `helpers.js` (`fakeProvider` gains `plan` responses)

**Interfaces:**
```js
PLAN_SCHEMA = z.object({name, summary, connection: z.enum(['esp-now','wifi','ble','matter','mesh','other']), boards: z.array(z.object({role, demo: z.number().int(), description, hardware: z.array(z.string()), prompt})).min(1).max(6), contract: {keys: [...], events: [...]}, unsupported: z.array(z.string())})
HARDWARE = /^(onboard-led|boot-button|gpio:(\d{1,2}):(led|button|pwm|analog|digital-in|digital-out))$/
validateManifest(manifest, {config}) -> {ok, errors: [{rule, message}]}   // rules: 'connection', 'board-count', 'role', 'demo', 'hardware', 'unsupported', 'contract', 'no-communication', 'prompt'
buildPlannerPrompt({config}) ; buildPlannerMessages({prompt})
planProject({prompt, provider, config}) -> {ok, manifest, errors, usage, model}
ProjectStore.createFromManifest(manifest, {ownerId, prompt, model}) -> {project, revision, builds, done}   // roles from boards, contract, project.plan = {prompt, manifest, model, plannedAt}
POST /api/projects/plan {prompt, dryRun?} -> 200 {manifest} (dryRun) | 202 {project, rev, builds, manifest} | 400 {error, errors}
```

- [ ] **Step 1: Tests.** `planner.test.js`: a doorbell manifest (left: boot-button, right: onboard-led, one event `button.pressed` from left to right plus a bool key) validates; `connection: 'wifi'` → `connection`; `hardware: ['i2c-display']` → `hardware` naming it; `gpio:48:led` → `hardware` (reserved pin); 5 boards → `board-count`; `unsupported: ['a camera']` → `unsupported`; two boards with an empty contract → `no-communication`; `planProject` with a fake provider returning the manifest returns `ok` and the prompt sent names ESP-NOW, the GPIO policy and the limits; `buildPlannerPrompt` has no `{{…}}` left. providers: `plan()` on both providers uses `PLAN_SCHEMA`/`PLAN_JSON_SCHEMA` (anthropic: `output_config.format` built from the plan schema; cli: `--json-schema` carries `"connection"`). projects: `createFromManifest` creates roles `left`/`right`, the contract, revision 1 with the board prompts, `project.plan.manifest.name`. server: `POST /api/projects/plan` with `dryRun: true` returns the manifest without creating a project; without it, 202 and the two builds reach `ready`; a wifi manifest → 400 with `connection` in `errors`.
- [ ] **Step 2–5:** run (FAIL), implement, `npm test`, commit `feat(builder): natural-language project planner`.

---

### Task 6: Group deployment orchestrator (WS4)

**Files:**
- Create: `builder/lib/group-deploy.js`, `builder/test/group-deploy.test.js`
- Modify: `builder/server.js` (routes, `groups` wiring, project `active`/`mixed` in `GET /api/projects/:id`), `builder/lib/projects.js` (`recordActive`), `builder/test/server.test.js`

**Interfaces:**
```js
class GroupDeploymentStore {
  constructor({config, projects, jobs, devices, deployments, cloudDeployments, cloud, now = Date.now, log, deps: {delay}})
  create({projectId, rev, ownerId}) -> group   // preconditions of spec 2.5; errors name the role
  run(id) -> Promise<group>                     // sequential steps, 3 attempts each, then verify()
  retry(id); abort(id); get(id); list({projectId, ownerId}); subscribe(id, fn)
  states: queued, deploying, verifying, succeeded, failed, cancelled, interrupted
  group.steps[]: {role, deviceId, jobId, buildId, transport, deploymentId, state: queued|deploying|succeeded|failed|skipped|interrupted, attempts, error, identityVerified, startedAt, finishedAt}
  group.verification: {connectivity: {ok, boards: {deviceId: {paired, connected, peer, rev}}}, propagation: {ok|skipped, key, from, to, ms, error}, assistedPairing: bool}
  options (config.group): stepTimeoutMs 300000, discoveryWaitMs 60000, pairAssistAfterMs 20000, propagationTimeoutMs 15000, pollMs 250
}
Routes: POST /api/projects/:id/revisions/:rev/deploy → 202 group; GET /api/group-deployments?project=; GET /api/group-deployments/:id; GET .../events (SSE); POST .../retry; POST .../abort
```

- [ ] **Step 1: Tests** (`group-deploy.test.js`, fixtures from `lan.test.js`: two fake LAN devices with fake-sync nodes on one bus, a JobStore with two ready synthetic images bound to the devices, `DeploymentStore` with fast timings): happy path → both steps `succeeded` over `lan`, `identityVerified`, verification connectivity ok (the orchestrator pairs them through the relay after `pairAssistAfterMs` 100 ms), propagation ok on `demo.power`-style bool key, project `active.rev === 1`; a reassigned role → `create` throws `/built for ATECH-…; rebuild/`; an unassigned role → throws naming the role; a device whose fake LAN fails the first begin → step `attempts 2` then success; three failures → group `failed`, second step `skipped`, `retry` resumes and succeeds; `create` while another group of the project is active → throws; a store reloaded from disk with a `deploying` group → `interrupted`, `retry` works; `abort` during step 1 → `cancelled`. `server.test.js`: deploy route 202 and SSE `group` events reach a terminal `done`; `GET /api/projects/:id` carries `active` and `mixed`.
- [ ] **Step 2–5:** run (FAIL), implement, `npm test`, commit `feat(builder): group deployment orchestrator with verification`.

---

### Task 7: Hardware readiness (WS1)

**Files:**
- Modify: `shared/tools/two_board_harness.py`, `shared/tools/two_board_harness_test.py`, `BOARD_SYNC.md` (7.7)
- Create: `HARDWARE_ACCEPTANCE.md`

**Interfaces:**
```
--profile offline|wifi|any (default any)     step 'network-profile': offline → both wifi false; wifi → both true
--flash-bin A.bin,B.bin                       esptool write_flash 0x10000 per board (penv esptool), before the run
--ota-build <jobId> --backend <url> [--backend-key K] [--device-a ATECH-…]   step 'ota-coexistence' after counters-clean:
      POST /api/builds/<jobId>/deploy {deviceId} → poll A status for paused true (≤ 60 s) → A 'connected -> offline' seen by B (≤ 120 s) → B sees '-> connected' (≤ 120 s) → sync get demo.power equal on both
expect_value(board, key, value, timeout)      polls `sync get` every 100 ms; set-from-A/toggle-from-B accept either the stock [app] line or the value (latency from whichever came first)
Report gains firmware: {A: fw string from status 'fw' if present}, profile, ota: {...}
```

- [ ] **Step 1: Tests.** Scripted pairs: profile offline passes when both report `wifi:false` and fails when one reports true; a "generated-app" quirk (no `[app]` lines) still passes set/toggle through `sync get`; an OTA step driven by a fake backend client (injected `backend_client` with `deploy()` returning ok and scripted serial lines `paused:true` → `connected -> offline` → `-> connected`) passes, and fails when A never reports paused; `--flash-bin` with an injected `flasher` records two `write_flash` calls with `0x10000`. All with scripted boards, no hardware.
- [ ] **Step 2–5:** run (FAIL), implement, 25+ tests pass, run the live entry point (expect skipped, 0 boards), write `HARDWARE_ACCEPTANCE.md` (runs: stock, generated two-board app, offline, OTA coexistence; table with status `pending`), commit `feat(tools): harness profiles, generated-firmware checks, OTA coexistence step; hardware acceptance doc`.

---

### Task 8: Dashboard projects panel (WS5)

**Files:**
- Create: `web-shared/atech-projects.js`, `builder/test/dashboard-projects.test.js`
- Modify: `web-shared/atech-builder.js` (mount the panel: `root.AtechProjects && root.AtechProjects.mount({doc, win, api, apiUrl, usePolling, log, devices: () => state.devices, demo})`), `web-shared/builder.css`, `demo1-custom-gatt/web/index.html`, `demo2-bleota-library/web/index.html` (`<section id="projectsPanel" class="card">` after `</ol>`; script `/shared/atech-projects.js` before `atech-builder.js`), `web-shared/atech-builder.test.js` (KNOWN_IDS), both `web/dashboard.test.js` (script order: projects before builder)

**Panel ids** (all in KNOWN_IDS and both pages): `projectsPanel, projectBadge, projectPrompt, projectPlan, projectPreview, projectPreviewName, projectPreviewBoards, projectPreviewContract, projectCreate, projectStatus, projectProgress, projectProgressBar, projectRoles, projectAssignHint, projectFlash, projectRetry, projectDeployStatus, projectDeployPhases, projectConnectivity, projectVerification, projectDiagnostics, projectDiagLog, projectList`.
Behaviour: Plan → `POST /api/projects/plan {prompt, dryRun: true}` → preview (name, summary, one row per board: role, description, hardware chips; contract table); Create and build → `POST /api/projects/plan {prompt}` → per-role rows with a bar and badge, polled through `GET /api/projects/:id/revisions/:rev` every `pollMs` (no EventSource); assignment `<select>` per role filled from `devices()` → `POST /api/projects/:id/assign`; Flash project → `POST /api/projects/:id/revisions/:rev/deploy` → polling `GET /api/group-deployments/:id` → phase chips per role, retry button on failure (`POST .../retry`); connectivity badges and verification text; diagnostics expander with the step errors and verification details (text, never code). Existing projects listed from `GET /api/projects` (newest first) and selectable. A 404 from the routes hides the panel quietly.

- [ ] **Step 1: Test** (`dashboard-projects.test.js`, boot helper copied from `dashboard-hosted.test.js` with `pollMs: 30`): for both demos: the panel exists and `errors` is empty; typing a prompt and clicking Plan calls `/api/projects/plan` with `dryRun: true` and renders two board rows and the contract; Create calls the route without `dryRun` and renders two role rows with bars whose badges follow the fake revision (`compiling` → `ready`); assigning a device posts to `/assign`; Flash posts to `/deploy` and the phases reach `succeeded` with the connectivity badge "Connected" and the propagation text; a failed group shows the retry button and clicking it posts `/retry`; with only `/api/health` routed the panel stays hidden and logs nothing; hosted mode never constructs an EventSource. Also `web-shared/atech-builder.test.js` passes with the new ids and both `dashboard.test.js` pass.
- [ ] **Step 2–5:** run (FAIL), implement, all dashboard tests pass, commit `feat(dashboard): multi-board project panel`.

---

### Task 9: Documentation, verification, report

- [ ] `MULTI_BOARD_PROJECTS.md`: planner, membership and discovery, group deployment, security audit (secrets, discovery authentication, replay guard, authorization, what the prototype does not protect against), dashboard panel. `BOARD_SYNC.md`: discovery in sections 2/5, status JSON `project`, harness additions. `README.md` one line. `AI_FIRMWARE_BUILDER.md` pointer.
- [ ] Full matrix: host tests, structure tests, `npm test` (builder), deploy, vercel-frontend, harness unit tests, `pio run` both demos, live harness entry point (skipped), measured incremental build time still ~4 s (one real compile through `prepareWorkspace` + `compileWorkspace` with a slot).
- [ ] Commit `docs: multi-board orchestration`; final report with changed files, automated results, hardware results (pending), limitations, blockers.
