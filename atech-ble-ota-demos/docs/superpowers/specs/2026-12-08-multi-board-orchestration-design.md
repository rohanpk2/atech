# Multi-board project orchestration: one prompt to two verified boards

Date: 2026-12-08. Builds on main 8cb8e1a (the 2026-12-07 connectivity abstraction, project entity,
contracts, per-role builds and the two-board harness). Source of truth for the plan in
`docs/superpowers/plans/2026-12-08-multi-board-orchestration.md`.

## 1. The brief (condensed, verbatim where it matters)

Complete the end-to-end experience where one natural-language prompt generates, deploys and verifies
a project involving two ESP32 boards communicating over ESP-NOW. Six workstreams:

1. **Hardware readiness**: audit the two-board harness, verify the physical procedure, add OTA
   coexistence and offline communication tests, test stock and generated firmware, keep simulated and
   hardware results apart, never claim hardware verification without boards.
2. **Project membership and role discovery**: extend `PeerDirectory`; trusted project identity,
   revisions, logical roles and contract versions; bind roles to physical devices; authenticated role
   discovery and automatic pairing between assigned members; unrelated projects never communicate;
   incompatible revisions and contracts are detected; manual Dual Connect pairing is preserved;
   membership persists across power cycles and OTA.
3. **Natural-language project planner**: one prompt to a structured manifest (board count, roles,
   hardware, connection, typed contracts), reusing `projects.js`/`contracts.js` and the job pipeline;
   cross-board validation before deployment; unsupported hardware and protocols rejected; immutable
   revisions.
4. **Group deployment orchestrator**: persistent group deployments over the existing signed OTA and
   registry; device assignment to roles; sequential deployment with progress, retries and recovery;
   device identity verified before every flash; partial deployments and backend restarts handled;
   incompatible revisions never active together; authenticated connectivity and application behaviour
   verified after deployment.
5. **Dashboard integration**: extend the existing dashboard: project from a prompt, topology, roles,
   device assignment, per-board compile progress, flash the whole project, connectivity, retry,
   verification results and diagnostics.
6. **Infrastructure hardening**: cross-process races in the workspace lock, every writer locks, no
   wrongful reclaim of active locks, incremental builds preserved, real concurrent-process tests,
   partial revision persistence fixed, pairing security audited (authorization, replay, secrets).

Constraints: backward compatibility; reuse the AtechSync engine; preserve signing, rollback,
provisioning and safe mode; no Wi-Fi/BLE/Matter/Mesh adapters; no ESP-IDF migration; no unrelated
refactors. If hardware is unavailable, finish the software integration and leave physical acceptance
pending.

## 2. Decisions (the builder's calls)

### 2.1 Project identity on the board

A role firmware carries its membership as compile-time constants written into `app_build.h` by the
backend: `ATECH_PROJECT_ID` (12 hex, the project id), `ATECH_PROJECT_REV`, `ATECH_PROJECT_ROLE`,
`ATECH_PROJECT_MEMBERS`, `ATECH_CONTRACT_HASH` (first 8 hex of SHA-256 over the canonical contract
JSON) and `ATECH_PROJECT_KEY` (32 hex, the project's **group key**, generated once per project and
kept across revisions). The checked-in `app_build.h` defines them empty, so stock images have no
project. `AtechSyncConfig` gains the matching pointers; `AtechSync::begin()` parses them into a
portable `ProjectMembership`. Membership therefore survives power cycles and OTA by construction; the
NVS blob `project` (id, rev, hash) records what the previous image was, so a board whose project id
or revision changed at boot forgets its peers and clears the state table (the old contract's keys
would otherwise linger in the 16-key table).

The group key is a secret baked into a signed, per-device image served only to the board and its
owner; this matches the repository's prototype threat model (BOARD_SYNC.md section 5). It is never
printed, never in any status JSON, never in a job snapshot.

### 2.2 Role discovery and automatic pairing (portable, host-tested)

A new message type `Type::Discover = 11` carries, sealed under the **group key** and sent to the
ESP-NOW broadcast address: `projectId[6] rev:u16 contractHash:u32 members:u8 channel:u8 nonce[8]
roleLen:u8 role`. `SyncSession` routes it before the engine (the engine never sees type 11; old
firmware counts it as malformed and ignores it). A member broadcasts every 3 s while it has fewer
confirmed peers than `members - 1`.

On a DISCOVER that authenticates (the seal proves the sender holds this project's key) from an
unknown address with matching id, revision and contract hash, both boards derive the same pairing key
without any exchange, `HMAC-SHA256(groupKey, "atech-pair" | lowerMAC | higherMAC)[0..16)`, and the
engine's existing handshake runs unchanged: the board with the higher MAC calls `openPairing(key)`,
the lower one calls `pairWith(mac, key, channel)`. Matching id but a different revision or contract
hash is **incompatible**: it is reported in the status (`project.incompatible`) and, when it comes
from a known peer, that peer is unpaired, so two revisions of one project never operate together. A
frame under another project's key fails to unseal and is counted (`discoverRejected`); unrelated
projects cannot pair. Manual pairing codes keep working exactly as before. The discovered role name is
bound to the peer's address in `PeerDirectory` (`bindRole`/`roleFor`), which gains role bindings next
to its id bindings; `peers[].role`, `project{id, rev, role, contract, members, seen, incompatible}`
join the status JSON; `atech::sync::role()` and `peerRoleAt(i)` join the app API.

A portable SHA-256/HMAC (`SyncHmac`) serves the derivation on the host and the board.

### 2.3 Replay protection

`SyncSession` keeps, per known peer, the last accepted IV (4-byte boot salt, 8-byte counter). An
authenticated frame whose salt matches and whose counter does not exceed the last one is dropped and
counted (`replays`); a new salt (the peer rebooted) resets the counter. The engine's message-id
dedupe stays as the second line for STATE and EVENT. Discover frames (broadcast, nonce) are exempt.
The host `FakeSealer` adopts the same salt+counter IV layout so the guard is tested on the host.

### 2.4 Planner

`builder/lib/planner.js` turns one prompt into a **manifest** through a second structured LLM call
(`provider.plan`, schema `PLAN_SCHEMA`): `{name, summary, connection: "esp-now", boards: [{role,
demo, description, hardware: [...], prompt}], contract: {keys, events}, unsupported: [...]}`.
`validateManifest` refuses: any connection other than `esp-now`; more than 4 boards; roles that are
not slugs or not unique; a demo this backend does not know; hardware outside the vocabulary
(`onboard-led`, `boot-button`, `gpio:<pin>:<led|button|pwm|analog|digital-in|digital-out>` on a
permitted pin); a non-empty `unsupported` list (the planner is told to put requested features it
cannot build there); a contract that fails `contracts.js` against the roles; two or more boards that
share no key and no event. `ProjectStore.createFromManifest()` creates the project (roles, contract,
`plan` kept for the topology view) and its revision 1 with the per-board prompts, then builds it
through the existing pipeline. Revisions are append-only: a revision's builds are written with it in
one atomic file write and never edited afterwards. Routes: `POST /api/projects/plan {prompt,
dryRun}`.

### 2.5 Group deployment

`builder/lib/group-deploy.js`: `GroupDeploymentStore`, persisted in
`<buildsDir>/group-deployments.json`. A group deployment belongs to one project revision and has
one step per role. Preconditions, checked at creation and again before each flash: the caller owns
the project and every assigned board; every role has a device; every job is `ready`; the revision's
cross-board validation is ok; each job is bound (`ATECH-TARGET`) to the device now assigned to its
role (a reassignment after the build means "rebuild"); device demo matches role demo; no other group
deployment of the project is active. Steps run sequentially through the existing LAN or cloud stores
(LAN when the board is on the network, else cloud when it reports to the cloud, else the step
fails as unreachable), each with up to 3 attempts; a failed step stops the group and marks the rest
`skipped`; `retry` resumes from the failed step; `abort` cancels the running underlying deployment.
On backend start, a group left `deploying`/`verifying` becomes `interrupted` and can be retried.

Verification after the last step: each board must report `paired`, `connected`, a peer that is
another member and (when it reports it) the group's project revision, within 60 s. If the boards have
not paired themselves after 20 s the orchestrator pairs them through the existing sync relay (a code
on the first board, `pair` on the others), which also covers simulated boards. Then one contract key
written by role A and read by role B is set on A through the relay and awaited on B's report
(propagation check). The result `{connectivity, propagation}` is stored on the group and shown in the
dashboard. The project records `active = {rev, groupId, at}` on success; while a group is partly
deployed the project reports `mixed: true`.

### 2.6 Dashboard

A projects panel added to both dashboards (shared module `web-shared/atech-projects.js`), in the
existing visual language (steps, bars, badges, expanders, no code on screen): prompt → plan preview
(roles, hardware, topology, contract) → create and build (one bar per role) → assign boards from the
registry → flash the project (one bar per role, retry) → connectivity badges and the verification
result with a diagnostics expander. Every new id is added to the tests' known-id list; nothing
existing is renamed.

### 2.7 Hardening

- Workspace lock: created atomically (`wx`); a holder refreshes the lock's mtime every 30 s while it
  compiles; a lock is stale only when its process is gone or its mtime is older than 5 minutes
  (no age-based reclaim of a live, heartbeating build). Every writer locks: `prepareWorkspace`
  requires a slot; the warm-cache script passes `warm-cache` and releases. A test spawns two real
  processes racing for one lock.
- Project persistence: a revision and its builds are written together, atomically (temp file +
  rename), never a revision without its builds.
- Security audit (documented in MULTI_BOARD_PROJECTS.md): secrets never in JSON or logs (tests),
  discovery authenticated by the group key, replay guard, pairing ops still privileged, what the
  prototype does not protect against.

### 2.8 Hardware readiness

The harness gains: `--profile offline|wifi` (asserts both boards' `wifi` flag and, offline, that the
exchange works with no network at all); value polling through `sync get` so generated firmware (whose
app does not log the stock `[app] demo.power` line) is judged by state, not by log lines;
`--flash-bin A.bin,B.bin` to put generated images on the boards over USB (esptool, app slot at
0x10000) so the generated two-board application can be run through the same steps;
`--ota-build <jobId> --backend <url> [--backend-key]` adds the `ota-coexistence` step (deploy to A
while paired: A reports `paused`, B sees A offline, both reconnect, the state survives). A
`HARDWARE_ACCEPTANCE.md` names the acceptance runs (stock, generated, OTA coexistence, offline) with a
results table that stays "pending" until boards are attached. No board is attached on 2026-12-08.

### 2.9 Out of scope

Wi-Fi/BLE/Matter/mesh links; coordinated firmware *rollback* across a group; per-project version
counters; dashboard restyling; ESP-IDF.
