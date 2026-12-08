# Multi-board projects

One prompt, several boards: *"Connect two boards over ESP-NOW. Pressing the button on Board A should
toggle the LED on Board B."* The planner turns the prompt into boards with roles, the typed state
and events they share and one application brief per board; the builder generates and compiles one
firmware per role; the boards you assign are flashed one after the other; and the boards are checked
talking to each other before the project is called deployed. The firmware half (the connectivity
abstraction the boards sync through, and how the boards of one project find each other) is in
[BOARD_SYNC.md](BOARD_SYNC.md); what has and has not run on physical boards is in
[HARDWARE_ACCEPTANCE.md](HARDWARE_ACCEPTANCE.md).

**Status (2026-12-08, V4):** the whole flow runs end to end against simulated boards (backend tests)
over both transports the platform offers, ESP-NOW and Wi-Fi LAN (section 13), and the dashboards have a
project panel with the transport choice. Role images compile for both demos. No board was attached
while this was built: every hardware result is pending (HARDWARE_ACCEPTANCE.md).

## 1. The entities

| Entity | Shape | Where |
| --- | --- | --- |
| Project | `{id, name, ownerId, transport, roles[], contract, assignments{role: boardId}, revisions[], plan?, active?, deployed{}, mixed}` plus a secret `groupKey` that is never served | `.ai-builds/projects/<id>/project.json` |
| Role | `{role, demo, description}`: a slug `^[a-z][a-z0-9-]{0,23}$`, demo 1 or 2; 1 to 4 roles per project | in the project |
| Contract | typed shared keys and events, section 4 | in the project; a revision may override it |
| Assignment | role to board id (`ATECH-XXXXXXXXXXXX`); the board the role's firmware is built for (`ATECH-TARGET`) | in the project |
| Revision | `{rev, prompt, roles[{role, demo, prompt, deviceId}], contract, contractHash, transport, builds{role: jobId}}`; immutable once recorded | in the project |
| Plan | `{prompt, manifest, model, plannedAt}`: what the planner proposed for a project created from a prompt | in the project |
| Per-role artifact | the role's ordinary build job (`/api/builds/:jobId`, `firmware.bin`, `package`), carrying `project: {id, name, rev, role, roles, contract}` | `.ai-builds/jobs/<jobId>/` |
| Group deployment | one revision onto every board of the project, section 6 | `.ai-builds/group-deployments.json` |

Visibility follows builds and devices: the owner sees the project; an unowned project is visible to
everyone; a caller without a principal is `local`.

## 2. The flow (dashboard or API)

1. **Plan.** `POST /api/projects/plan {prompt, dryRun: true, transport?}` answers the manifest: name,
   summary, `connection` (the transport, section 13), boards (role, demo, description, hardware, the
   per-board application brief), the contract, and `unsupported` (what the request needs that the
   platform cannot build). A `transport` preference is passed to the model and enforced on its answer.
   Nothing is created.
2. **Create and build.** `POST /api/projects/plan {manifest, prompt}` creates the project from the
   manifest the user reviewed, verbatim and validated, with no second model call, and its first
   revision, and starts one build per role (`202 {project, rev, builds, manifest}`); the dashboard's
   Create always sends the previewed manifest. `{prompt}` alone plans and creates in one call for API
   callers. A plan the platform cannot build is refused (`400 {error, errors[{rule, message}],
   manifest}`), and so is a request the planner marked unsupported: a camera, a display, MQTT,
   Bluetooth between the boards.
3. **Follow the builds.** `GET /api/projects/:id/revisions/:rev` gives each role's build and the
   cross-board validation.
4. **Assign boards.** `POST /api/projects/:id/assign {role, deviceId}` once per role, with boards
   paired to this backend. A build is bound to the board its role had when the revision was created
   (`ATECH-TARGET`); reassigning after the build means rebuilding the revision.
5. **Flash the project.** `POST /api/projects/:id/revisions/:rev/deploy` starts a group deployment
   (`202 {id, group}`); follow it on `GET /api/group-deployments/:id` or its `/events` stream.
6. **Verified.** The group ends `succeeded` only when every board was flashed, the boards report each
   other paired and connected, and one contract key travelled from a writer role to a reader role.
   The project then records `active = {rev, groupId, at}`.

The manual route of the first iteration still works: `POST /api/projects` with roles and a contract,
`POST /api/projects/:id/revisions` with a brief and per-role prompts, then the group deployment.

## 3. The planner

`builder/lib/planner.js` with the prompt in `builder/prompts/planner.md`. One structured model call
(`provider.plan`, the same two providers as generation, schema `PLAN_SCHEMA` in `llm-common.js`)
returns the manifest:

```json
{"name": "Doorbell", "summary": "...", "connection": "esp-now",
 "boards": [{"role": "left", "demo": 1, "description": "the button board", "hardware": ["boot-button", "onboard-led"], "prompt": "..."},
            {"role": "right", "demo": 1, "description": "the light board", "hardware": ["onboard-led"], "prompt": "..."}],
 "contract": {"keys": [{"key": "demo.power", "type": "bool", "description": "the light", "writers": ["left"], "readers": ["right"]}],
              "events": [{"name": "button.pressed", "description": "a short press", "from": ["left"], "to": ["right"]}]},
 "unsupported": []}
```

`validateManifest` refuses, naming the rule: a `connection` that is not a registry transport
(`esp-now`, `wifi-lan`), or one that differs from the transport the user chose; fewer than 1 or more than
4 boards (`board-count`); a bad or duplicate role slug (`role`); a demo this backend does not build
(`demo`); hardware outside the vocabulary (`onboard-led`, `boot-button`, `gpio:<pin>:<led|button|pwm|analog|digital-in|digital-out>`)
or on a reserved pin (`hardware`); an empty or overlong board brief (`prompt`); anything the planner
listed under `unsupported`; a contract that breaks the contract rules (`contract`); two or more
boards that share no key and no event (`no-communication`). The system prompt carries the GPIO
policy, the key and value limits and the rule that an unsupported part is named, never replaced by a
stand-in.

## 4. Communication contracts

```json
{
  "keys": [
    {"key": "demo.power", "type": "bool", "description": "the shared light", "writers": ["left", "right"], "readers": ["left", "right"]},
    {"key": "count.total", "type": "int", "writers": ["left"], "readers": ["right"]}
  ],
  "events": [
    {"name": "button.pressed", "description": "a short BOOT press", "from": ["left"], "to": ["right"]}
  ]
}
```

Rules (`builder/lib/contracts.js`, mirrored from the firmware limits in `SyncTypes.h`): a key is 1 to
32 characters of letters, digits, `.`, `_` or `-`; a type is `bool`, `int`, `float`, `string` or
`json`; at most 16 keys; every key has at least one writer and one reader; an event name is 1 to 32
characters; every role named must exist in the project. A contract that breaks a rule is refused
before any model call (`400` with the rule names, for example `unknown-role`).

Every revision records `contractHash`, the first 8 hex digits of SHA-256 over the canonical contract.
It is baked into each role image as `ATECH_CONTRACT_HASH` and announced over the air (section 5), so
two boards whose contracts differ never pair.

What the model sees: the system prompt for a role job carries the complete `atech::sync` API
(`AtechAppApi.h` followed by `AtechSyncApp.h`) and a "Multi-board project" section: the role, the
other boards, every key with its type and whether this role writes or reads it, every event with
whether this role emits or receives it. The request line names the role, the project and the
revision.

What is checked:

- Per role, at generation: every literal key and event the returned file uses must be declared, with
  the declared type (`setInt` on a `bool` key is a `type-mismatch`), and only an owner writes a key
  or emits an event (`not-a-writer`, `not-an-emitter`). A violation is fed back to the model like a
  source-policy violation and repaired before any compile.
- Across roles, in the revision view: a key none of its writers ever sets (`key-never-written`), a key
  none of its readers reads (`key-never-read`), an event nobody emits or handles. A rule is decided
  only once every role it concerns has code. A group deployment refuses a revision whose validation
  fails.

Keys and events are matched as string literals in `atech::sync::set*/get*/has/emit(...)` calls and
in `strcmp(x.key, "...")` / `strcmp(x.name, "...")` comparisons; a name computed at run time is
invisible to these checks.

## 5. Project membership and discovery (firmware)

A role build's `app_build.h` carries, next to the build id and target:

| Constant | Value |
| --- | --- |
| `ATECH_PROJECT_ID` | the project id, 12 hex digits |
| `ATECH_PROJECT_REV` | the revision number |
| `ATECH_PROJECT_ROLE` | the role slug |
| `ATECH_PROJECT_MEMBERS` | how many boards the project has |
| `ATECH_CONTRACT_HASH` | the revision's contract hash, 8 hex digits |
| `ATECH_PROJECT_KEY` | the project's **group key**, 32 hex digits |
| `ATECH_PROJECT_ROSTER` | `role=MAC12HEX;...`: the boards assigned when the revision was created (roles with a board only) |
| `ATECH_PROJECT_TRANSPORT` | `espnow` or `wifi`: the link the image uses between boards (section 13) |

A stock image has empty constants and none of the behaviour below. Both demo mains pass the constants
to `AtechSync`, which parses them into a `ProjectMembership` (`shared/AtechSync/src/ProjectDiscovery.h`).

- **Finding each other.** While a member has fewer confirmed peers than `members - 1` it broadcasts a
  `DISCOVER` frame every 3 s (project id, revision, contract hash, member count, channel, nonce, role),
  sealed with AES-128-GCM under the group key. A frame that does not unseal under the group key is
  dropped and counted (`discoverRejected`): another project's boards, or a stranger, never reach the
  discovery code. A DISCOVER that authenticates and matches id, revision and hash makes both boards
  derive the same pairing key, `HMAC-SHA256(groupKey, "atech-pair" | lowMAC | highMAC)[0..16)`, and
  the engine's unchanged handshake runs: the lower address requests with that key; the higher one
  accepts a request sealed under the key it derives for that sender, without opening a pairing
  window. The engine's one manual pairing-key slot is therefore never touched by discovery: a
  `sync code` typed on a role image keeps working, three or more members pair without contending for
  it, and the orchestrator's assisted pairing never races it. No code is typed, no key is exchanged
  over the air.
- **Roles over the air.** The DISCOVER names the sender's role; `PeerDirectory` binds it, so a board
  knows which role each peer is (`atech::sync::role()`, `atech::sync::peerRoleAt(i)`; status JSON
  `project.role` and `peers[].role`). The **roster** pins roles to boards: a member (it holds the group
  key) that claims a role the roster gives to another address, or an address the roster lists under
  another role, is rejected (`rosterRejected`), and when every seat is named no other address may
  pair. The image also embeds `ATECH-PROJECT:<id>:<rev>:<role>` and `ATECH-TRANSPORT:<kind>` marker
  strings, so a flashing tool (and the simulated board) can read membership off the binary.
- **Incompatible revisions.** A DISCOVER of the same project with another revision or contract hash is
  reported (`project.incompatible` in the status: peer, role, revision, contract) and, when it comes
  from a known peer, that peer is unpaired: two revisions of one project never operate together. The
  group deployment (section 6) never leaves a project with mixed revisions as its target state; while
  it is partly deployed the project reports `mixed: true`.
- **Across power cycles and reflashes.** The membership (id, revision, hash) is recorded in NVS next
  to the peers and the state table. At boot the image's membership is compared with the record: the
  same project keeps its peers and state; a different project, revision or contract, the first boot
  of a role image (peers paired by hand before it arrived are not this project's), or a stock image
  after a role image forgets the previous peers and state table before discovery starts. A member
  counts as found only once its role is known, so discovery also runs, and names the roles, when a
  pairing already exists. Manual pairing (`sync code` / `sync pair`) still works on a role image; the
  engine, codec, store, OTA, provisioning, rollback and identity are unchanged.
- **Replays.** The session keeps, per sender, a high-water mark (the highest accepted counter) for
  each of the last five boot salts it has seen: a frame under a known salt must advance that salt's
  mark or it is dropped (`replays` counter), DISCOVER included, so a recorded announcement cannot
  reopen pairing or unpair a member and a frame recorded before a peer rebooted stays dead after it.
  A never seen salt is a reboot: it takes the oldest slot and disturbs no other mark, so a replayed
  frame from an old boot can never displace the live salt or silence the peer. The receiving board's
  own reboot empties its tracker; see section 10 for that window.
- **Status facts for verification.** The status reports `lastEvent` and `lastEvents` (the last eight
  events received from peers, newest first: name, payload, from, age; the application check looks for
  its probe among them, so an application that emits the same event every few milliseconds cannot
  hide it), `stats.eventsRx`, `heap`/`minHeap`, and `link` (the link's own diagnostics:
  `{"kind":"espnow","channel":…}` or `{"kind":"wifi","ip":…,"port":47365,…}`).

## 6. Group deployment

`builder/lib/group-deploy.js`, persisted in `.ai-builds/group-deployments.json`. A group belongs to
one project revision and has one step per role.

- **Preconditions**, checked at creation and again right before each flash, with errors that name the
  role: the caller owns the project and every assigned board; every role has a board; every role's
  build is `ready`; the revision's cross-board validation is ok; each build is bound to the board now
  assigned to its role (otherwise "was built for ATECH-…; create a new revision after reassigning", since a revision
  keeps the boards it was created with and only a new revision builds for the new assignment);
  the board's demo matches the role's; no other group deployment of the project is running.
- **Steps** run one after the other. Each step probes the board and verifies its identity
  (`identityVerified`: the board answers as the assigned id and runs the role's demo), then runs the
  existing LAN deployment for the role's build (cloud when the board only reports to the cloud), with
  up to 3 attempts and a delay between them. A step that keeps failing fails the group; the remaining
  steps are `skipped`. `retry` re-queues the failed, skipped, cancelled and interrupted steps and runs
  again without reflashing a board that succeeded. `abort` cancels the running underlying deployment.
  A group left `queued`, `deploying` or `verifying` by a backend restart is `interrupted` on load and
  can be retried. States: `queued, deploying, verifying, succeeded, failed, cancelled, interrupted`.
- **Verification** after the last step, reported in two parts. *Connectivity*: every board must
  report this project at this revision (a board reporting another project, another revision or none
  is named: "runs revision 1, not 2", "reports no project (a stock image)"), `paired`, `connected`, a
  peer that is another member of the group and, for a Wi-Fi LAN revision, the `wifi` link, within
  `discoveryWaitMs` (60 s). If the boards have not paired by themselves after `pairAssistAfterMs`
  (20 s) and every board is a member, the orchestrator pairs them through the sync relay (a code on
  the first board, `pair` on the others), which is also how simulated boards, which have no radio
  discovery, get paired (`assistedPairing`); a board outside the project is never pulled in.
  *Application*: one contract key written by one role and read by another is set on the writer and
  awaited on the reader (`propagation: {key, from, to, ms}`), and one contract event sent by one role
  and received by another is emitted through the relay and awaited in the receiver's `lastEvent`
  (`events: {name, from, to, ms}`); a contract without a key, or without an event, skips that half and
  says so, so an events-only project is still verified. `group.failure` names the part that failed.
  Only when both pass is the group `succeeded` and the project's `active` revision recorded.
- **Per-role record.** Each successful step records `deployed[role] = {rev, groupId, deviceId, buildId, at}`
  on the project; `mixed` is true while the deployed roles run different revisions or some roles have
  a revision and others none.

Options (`config.group`): `stepTimeoutMs` 300000, `discoveryWaitMs` 60000, `pairAssistAfterMs` 20000,
`propagationTimeoutMs` 15000, `pollMs` 250, `attempts` 3, `retryDelaysMs` [2000, 5000].

## 7. The dashboard: two modes

Both dashboards open in **Single board** mode (the three-step builder) and offer a **Multi-board
project** mode beside it; the switch appears once the backend has answered `/api/projects`, and an
older backend without the project routes leaves the page as the single-board page. The mode is kept
per browser, and `#multi-board` or `#single-board` in the address opens a mode directly. The
multi-board flow (`web-shared/atech-projects.js`, mounted by the builder module) is four steps under
a project head (the project's name and one badge: Idle, Planning, Plan ready, Refused, Building,
Build failed, Built, Deploying, Verifying, Verified, Failed, Cancelled, Interrupted):

1. **Describe the project**: the prompt and the connection cards, Auto first and then one card per
   entry of `GET /api/transports` in the registry's order (name, board limit, whether Wi-Fi is
   needed; the hint repeats the registry's requirements word for word). **Plan the project** previews.
2. **Review the plan**: the plan drawn as a topology (one SVG: the boards as nodes, the connection
   named on the link, one arrow per direction the contract uses, labelled with the keys and events
   that travel; assigned boards are named under their roles), the boards with their hardware, the
   shared state and events as tables, or why the plan cannot be built. **Create and build** starts
   one build per role from the previewed plan, never a second plan.
3. **Assign boards**: one card per paired board of this demo (presence dot and words, name, id, how
   it is reachable, "not on Wi-Fi" for a Wi-Fi LAN project) with a **Runs** picker of the roles of
   its demo; a board that held another role is cleared from it first; a role of the other demo is
   assigned from that demo's dashboard, and the hint says so. The cards follow the registry while
   the flow is open.
4. **Build and deploy**: one row per role with its board and three cells, Build (the stage with a
   bar), Deploy (the group deployment step) and Link (what the verification saw: Connected, Paired
   but not talking, Not paired, Unreachable, Stranger, Old version); **Deploy to the boards**, the
   deployment line, the application check, how the boards found each other, a line saying what the
   result is evidence of ("Checked by this backend on your boards. This is a software check, not
   hardware validation.", or the simulated-boards caveat), **Retry** after a failure, and a Details
   expander with the step errors in words and each board's link facts.

Existing projects are listed under the head, newest first, and selectable. Progress is polled
through the same `api()` helper as the build card, so the hosted dashboard works the same way. No
code is shown. Below both flows a **Developer SDK** card links the AtechSync README, the `SyncLink`
contract, the headers and the three examples, lists the connections this backend offers (from the
registry) and separates what software checks from what hardware has validated
(`GET /api/hardware-acceptance`).

## 8. HTTP API

| Route | Body | Answer |
| --- | --- | --- |
| `GET /api/projects` | | the caller's projects, newest first (with `active`, `deployed`, `mixed`, `plan`; never the group key) |
| `POST /api/projects/plan` | `{prompt, dryRun?}` | `200 {manifest, model}` (dry run), `202 {project, rev, builds, manifest}`, `400 {error, errors[], manifest}`, `502` when the model call fails |
| `POST /api/projects` | `{name, roles: [{role, demo, description}], contract?}` | `201` project, `400 {error}` |
| `GET /api/projects/:id` | | the project (`404`, `403`) |
| `POST /api/projects/:id/assign` | `{role, deviceId}` (`null` clears) | `200` project, `400` |
| `POST /api/projects/:id/revisions` | `{prompt, roles?: [{role, prompt}], contract?}` | `202 {rev, builds: {role: jobId}}`, `400` |
| `GET /api/projects/:id/revisions/:rev` | | the revision with `builds: {role: {jobId, deviceId, demo, state, stage, appName, appVersion, buildId, firmware, error}}` and `validation: {ok, problems[]}` (`404`) |
| `POST /api/projects/:id/revisions/:rev/deploy` | | `202 {id, group}`, `400` (a precondition, naming the role), `409` (a group of this project is running) |
| `GET /api/group-deployments?project=` | | the caller's group deployments, newest first |
| `GET /api/group-deployments/:id` | | the group: `state, stage, steps[], verification, error` |
| `GET /api/group-deployments/:id/events` | | SSE: `group` snapshots, then `done` |
| `POST /api/group-deployments/:id/retry` | | `202` group, `400` (nothing to retry), `409` |
| `POST /api/group-deployments/:id/abort` | | `200` group |

## 9. Security audit (prototype)

What is protected, and how it is tested:

- **The group key** lives in `project.json` (written with mode 0600 like the other secret stores,
  tested), in the job's memory during its build and in `app_build.h` of the role image, inside the
  compile workspace under `.ai-builds/workspaces/` (ignored by git, so a `git commit -a` after a role
  build cannot leak it). It is stripped from every project snapshot and API answer, never written to
  a job record, `meta.json` or a log, and never printed or reported by the firmware
  (`projects.test.js`, `jobs.test.js`, `wiring.test.js` forbid it line by line).
- **Discovery is authenticated.** A DISCOVER is sealed under the group key; a frame of another
  project or a stranger fails to unseal and is counted, never parsed. Only a holder of the key can
  make a board derive a pairing key (`transport_test.cpp`: a stranger project cannot pair).
- **Pairing keys are derived, never sent.** Both members derive the same per-pair key from the group
  key and their two addresses; the higher address accepts a request only when it unseals under the
  key derived for that very sender, so discovery never opens the engine's manual pairing window
  (`transport_test.cpp`: three members pair with no authentication failure; a manual code survives
  discovery and still pairs a stock board).
- **Replay guard.** The session drops a frame whose `(salt, counter)` does not advance for its sender
  and counts it, DISCOVER included (`transport_test.cpp`: a replayed STATE frame and a replayed
  DISCOVER are dropped, a rebooted peer is accepted).
- **Incompatible revisions never operate together**: reported and unpaired on the air (section 5),
  refused as a target state by the orchestrator (section 6).
- **Authorization is unchanged**: pairing changes stay privileged (serial, owner grant over Bluetooth,
  the board's token over the backend); the backend-assisted pairing of a group deployment uses the
  owner's relay with the boards' own tokens. Every project, build, device and group route is scoped
  to the dashboard principal that owns it.
- **Workspace lock.** Created atomically (`wx`), heartbeated every 30 s, stale only when its process
  is gone or 5 minutes silent, and never while the compiler it started is alive; a stale lock is taken
  over under a takeover guard (one taker at a time) and only when the file is still the one judged
  stale (its inode), so a contender never removes a lock another process just created; every writer
  (jobs, the warm-cache script) takes it. Tests race two real processes for a free lock and for a stale
  one.

What the prototype does not protect against: a party with the role image (or the backend's
`project.json`) holds the group key and can join or disrupt that project; the group key never
rotates (a new revision keeps it); DISCOVER broadcasts reveal that a project exists on the channel
(their content is sealed); there is no rate limit on DISCOVER processing beyond the engine's existing
limits; and the firmware is not signed against USB flashing (the OTA path is signed, `--flash-bin`
writes whatever it is given). The threat model is otherwise the README's: a per-board secret,
integrity-checked traffic, a backend trusted by its owner.

## 10. Limits and what is not here yet

- Replay protection across the *receiving* board's own reboot: the session's per-sender marks are
  persisted (`ivmarks`) ten seconds after an event frame was accepted and every thirty seconds
  otherwise, and restored before the link speaks, so a recorded frame stays a replay after the reboot.
  Residual window: an event received in the ten seconds before a power loss can be replayed once after
  the boot; state frames carry versions and a replayed one is stale. Ten seconds, not two, so an
  application that emits an event every second does not write the NVS partition (which also holds the
  Wi-Fi credentials) every two seconds for the life of the board.
- Bluetooth LE connects at most three boards (two peer connections per board plus the dashboard
  phone); three boards are host-tested only, the acceptance target is two.

- At most 4 roles and 16 shared keys, the firmware's peer and key limits.
- Three or more boards pair in a star through assisted pairing; project discovery pairs every member
  with every other member it hears.
- No per-project version counter (`appVersion` stays per demo); no coordinated rollback of a group
  (each board keeps its own rollback); `mixed` is reported, not repaired.
- Contract checks see string literals only. The propagation check needs a key written by one role and
  read by another; an events-only contract is verified for connectivity alone.
- The cloud path of a group step (a board that only reports to the cloud) is wired but exercised only
  by the single-board cloud tests, not by a group test.
- Nothing has run on physical boards: HARDWARE_ACCEPTANCE.md.

## 11. Tests

```sh
cd builder && npm test                                   # planner, projects, group deployment (two simulated boards on one bus),
                                                         # contracts, workspace lock race, dashboard panel (jsdom), routes
node shared/AtechSync/sync.test.js                       # host C++: discovery, pairing, incompatibility, replay, persistence
node shared/AtechSync/wiring.test.js                     # structure: membership constants, status JSON, no key in any output line
node web-shared/atech-builder.test.js                    # dashboard structure: ids, rules of the project panel
python3 -I shared/tools/two_board_harness_test.py        # the hardware harness against scripted boards
```

## 13. Transports: ESP-NOW, Wi-Fi LAN and Bluetooth LE

`builder/lib/transports.js` is the registry of what boards can connect with; the planner, projects,
builds, the group deployment and the dashboard read it, and `workspace.js` maps each id to the firmware
id baked into `app_build.h` (`esp-now` → `espnow`, `wifi-lan` → `wifi`, `ble` → `ble`; a test pins the
two tables to each other). `GET /api/transports` serves it.

| id | firmware | needs | summary |
| --- | --- | --- | --- |
| `esp-now` | `espnow` | boards in radio range; no router | the ESP32 radio directly (the default; stock images) |
| `wifi-lan` | `wifi` | every board on the same Wi-Fi network; UDP broadcast allowed | UDP datagrams on the joined network, port 47365 |
| `ble` | `ble` | boards in Bluetooth range; at most three boards | Bluetooth LE on the NimBLE host, one board connecting to the other (BOARD_SYNC.md section 2b) |

- **Planner.** The system prompt lists the three with their requirements and when to choose which; a
  chosen transport is passed as the user's decision and a plan that ignores it is refused
  (`connection`); a plan with more boards than its connection carries is refused (`boards`: Bluetooth
  LE connects at most three, because the host keeps three connections and one stays free for the
  dashboard). `matter`, `mesh` and `other` stay refused explicitly.
- **Projects and revisions.** `project.transport` comes from the manifest (`esp-now` for every project
  from before, upgraded on load); each revision records it; every role build receives it in its prompt
  context ("the boards talk over Wi-Fi LAN; the `atech::sync` API is the same") and in
  `ATECH_PROJECT_TRANSPORT`.
- **Firmware.** `AtechSync` constructs `WifiLink` (BOARD_SYNC.md section 2a) when the image says
  `wifi`, `EspBleLink` (section 2b) when it says `ble`, `EspNowLink` otherwise. Discovery, derived
  pairing keys, the roster, incompatible revisions and the replay guard are the same code on every
  link: only the medium changes. The Bluetooth link also receives a four-byte tag derived from the
  group key, by which it tells members from strangers before the session does.
- **Deployment.** A role build made for another transport than its revision is refused ("rebuild").
  For `wifi-lan`, before the group starts and again before each flash, every assigned board must
  report a joined station, and boards whose addresses are known must share one /24 network (different
  networks are refused naming both addresses); a board whose address is unknown, one that only reports
  to the cloud, passes with an entry in `group.warnings`. For `ble` there is no network rule.
  Verification requires each board's reported `link.kind` to match the transport's firmware id.
- **Dashboard.** The connection cards (Auto, then the registry's entries) let the planner choose the
  connection from the request unless the user insists on one; the hint shows that transport's
  requirements; the plan preview names the connection and draws it; boards that report no Wi-Fi are
  marked when the project is Wi-Fi LAN; each board's link facts (kind, address, channel, connections,
  MTU) and the group's warnings appear in the Details expander; the Developer SDK card shows the
  hardware acceptance status (`GET /api/hardware-acceptance`: the latest two-board harness report per
  run label under `reports/hardware`, pending when none exists).
- **Conformance.** `shared/AtechSync/test/host/link_conformance.h` runs one set of scenarios against
  the loopback link (the host stand-in for ESP-NOW), the UDP link on a fake network and the Bluetooth
  link on a fake Bluetooth world (at the 247-byte and the 23-byte MTU): 20 % loss, duplication,
  reordering, disconnection and reconciliation, a stranger project (refused at the session or, on
  Bluetooth, at the link), an incompatible revision, an address change, refused sends, divergent
  tables. The real `EspNowLink` and the NimBLE medium need their drivers and are covered by compiling
  and the wiring test; `WifiLink` is the UDP core plus a WiFiUDP socket, `EspBleLink` the Bluetooth
  core plus the NimBLE medium.

## 12. Workspaces and the build lock

Every build job compiles in the demo's one PlatformIO workspace, `.ai-builds/workspaces/demo<d>`, and
holds it exclusively from preparation to the moment its firmware is copied into
`.ai-builds/jobs/<jobId>/firmware.bin`. The lock file `workspaces/demo<d>.lock` is created atomically
(`wx`) and names the holder (`slot`: the job id or `warm-cache`), its process, its compiler's process
while one runs, and the time; the holder refreshes the file's mtime every 30 s while it compiles, and a
lock is stale only when both processes are gone or, with the owner alive, its mtime is older than 5
minutes, so a live build is never reclaimed by an age rule. A stale lock is taken over under a takeover
guard and an inode check, so two contenders never both succeed. Every
writer takes it: `prepareWorkspace` requires a slot and `deploy/warm-cache.js` passes its own. A second
job of the same demo, even from another backend process, is refused with "held by job ..." instead
of overwriting `user_app.cpp` or `firmware.bin` (a test races two real processes for one lock). The
per-job artifacts live with the job (`attempt-N/user_app.cpp`, `attempt-N/build.log`, `firmware.bin`),
never in the workspace.

Why not a directory per job: PlatformIO and SCons key their build signatures on the project path, so a
fresh directory per job starts every build cold. Measured on this laptop (2026-12-07, warm cache):
24.5 to 24.8 s per job for a per-job directory (156 files recompiled, also through a constant-path
symlink and with a shared `build_dir`). In the per-demo directory (2026-12-08, nothing else running):
4.4 s when nothing changed (PlatformIO start, dependency scan, link check, 0 files compiled) and
10.4 to 10.6 s for a job (the one changed `user_app.cpp` compiled and the image linked; a changed
build id or project constants in `app_build.h` recompile the same single file). On the 2 GB Droplet
the difference between one file and 156 is minutes per role.

