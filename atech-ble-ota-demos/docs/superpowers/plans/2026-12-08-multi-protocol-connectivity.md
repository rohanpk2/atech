# Multi-Protocol Connectivity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the merged multi-board orchestration (Phase 0), add benchmarks to the hardware harness, add a UDP Wi-Fi LAN transport on the existing `SyncLink` abstraction, make the planner, builds, deployment and dashboard transport-aware, and prove both transports with one conformance suite.

**Architecture:** A portable `UdpLink` (envelope with source and destination MACs over UDP 47365, endpoints learned only from authenticated frames) is wrapped on the ESP32 by `WifiLink` over `WiFiUDP` and the station facts of `AtechWifiLan`; everything above the link (SyncSession, SyncEngine, ProjectDiscovery, replay guard) is unchanged. One backend registry (`builder/lib/transports.js`) names what boards can connect with; manifests, revisions, `app_build.h`, deployment preconditions and the dashboard read it. Phase 0 fixes land first, each behind a regression test.

**Tech Stack:** ESP32-S3 Arduino (PlatformIO espressif32), portable C++17 host tests (clang++, `node shared/AtechSync/sync.test.js`), Node 25 backend (`node:test`), jsdom dashboard tests, Python 3.11 harness tests.

**Spec:** `atech-ble-ota-demos/docs/superpowers/specs/2026-12-08-multi-protocol-connectivity-design.md` (the brief is its section 1).

## Global Constraints

- Reuse SyncEngine, SyncSession, SyncFrame, FrameSealer, PeerDirectory, ProjectDiscovery; no rebuild of planner, contracts, group deployment, panel or harness.
- Wire format of sealed frames unchanged (`MAX_FRAME` 250, header 17, GCM tag 16). New frame-level behaviour only in the session (salt history) and in links.
- `WifiLink` never calls `AtechWifiLan` mode, credentials, hotspot or radio-hold methods; reads `isConnected()`, `ip()`, `stationMac()`, `isTransferring()` and `WiFi.subnetMask()` only.
- The group key never appears in a snapshot, job record, `meta.json`, log line, prompt or status; tests pin it.
- Stock images (empty constants) behave exactly as before: ESP-NOW, manual pairing, no discovery.
- No BLE, Matter or ESP-WIFI-MESH. No restyling outside the project panel.
- Simulated results are never reported as hardware results; HARDWARE_ACCEPTANCE.md stays `pending` until boards run.
- Every task: tests first (RED), implementation, suite green, both demos compile when firmware changed, commit.
- Repo root `/Users/rohan/Projects/atech`; project dir `atech-ble-ota-demos`; `pio` at `~/.platformio/penv/bin/pio`; run `node --test deploy/*.test.js` (never `deploy/`).

## Review Focus

1. A UDP datagram with a spoofed `srcMAC` of a member must never change that member's confirmed endpoint, even repeated every 100 ms (Task 5 conformance test).
2. A frame recorded under a peer's previous boot salt, replayed after that peer rebooted and spoke, must be dropped and counted (Task 2 host test).
3. A `wifi-lan` group deployment with one board not reporting a joined station, or two boards on different /24 subnets, must be refused before any flash with a message naming the board (Task 7 test).
4. A DISCOVER claiming a role the roster assigns to another address must never bind a role or pair (Task 2 host test); a build whose roster differs from the current assignments must be refused with "rebuild" (Task 3 test).
5. An events-only contract whose receiver never reports the event must fail the application check, never pass by "skipped" (Task 3 test).

---

### Task 1: Approved manifest, prompt and log pinning, compiler-aware lock (Phase 0: 0.1, 0.5, 0.8)

**Files:**
- Modify: `builder/server.js` (plan route), `builder/lib/projects.js` (`createFromManifest` unchanged; route uses it), `web-shared/atech-projects.js` (create sends the previewed manifest), `builder/lib/pio.js` (`runPio` reports the child pid), `builder/lib/workspace.js` (`compilerPid` in the lock, `lockIsStale`), `builder/lib/jobs.js` (passes `onStart` to the compile so the lock learns the pid)
- Test: `builder/test/server.test.js`, `builder/test/dashboard-projects.test.js`, `builder/test/jobs.test.js`, `builder/test/planner.test.js`, `builder/test/group-deploy.test.js`, `builder/test/workspace.test.js`

**Interfaces:**
- Produces: `POST /api/projects/plan {manifest, prompt?}` -> `202 {project, rev, builds, manifest}` with no model call; `400 {error, errors, manifest}` when the manifest fails `validateManifest`.
- Produces: `runPio(args, {..., onStart})` calls `onStart(child.pid)`; `compileWorkspace(demo, dir, {..., onStart})` forwards it; lock record `{slot, pid, compilerPid, at}`; `holdWorkspaceLock(file, {intervalMs, compilerPid: () => pid})` rewrites the record on each heartbeat; `lockIsStale` false while `pid` or `compilerPid` is alive.

- [ ] **Step 1: Tests (RED).** `server.test.js`: posting `{manifest: DOORBELL_MANIFEST, prompt}` creates the project with `plan.manifest` deep-equal to the sent one and `provider.planCalls.length === 0`; posting a manifest with `connection: 'wifi'` answers 400 with rule `connection`. `dashboard-projects.test.js`: after Plan, Create posts a body with `manifest` deep-equal to the previewed one and no second plan call reaches the fake. `jobs.test.js` + `planner.test.js`: every `system` and `messages[].content` the fake provider received during a role build (with `buildSecrets.groupKey`) and a plan does not contain the group key; `group-deploy.test.js`: the `log` lines captured through the store's `log` option during a full group run never contain the group key. `workspace.test.js`: a lock whose `pid` is dead and whose `compilerPid` is a live `node -e "setTimeout(()=>{}, 5000)"` child is refused with "held by"; after the child exits it is stale; `compileWorkspace` with an injected runner that calls `onStart(pid)` writes `compilerPid` into the lock.
- [ ] **Step 2: Run** `cd builder && node --test test/server.test.js test/dashboard-projects.test.js test/jobs.test.js test/planner.test.js test/workspace.test.js` Expected: FAIL (new cases only).
- [ ] **Step 3: Implement** route branch (`body.manifest` object -> `validateManifest` -> `projects.createFromManifest(body.manifest, {ownerId, prompt: body.prompt || manifest.summary, model: 'approved'})`); panel `create()` sends `{manifest: state.manifest, prompt}`; `runPio` `onStart`; lock `compilerPid` plumbing; `lockIsStale(file, lock)` checks both pids.
- [ ] **Step 4: Run** the same tests, then `npm test` and `node ../web-shared/atech-builder.test.js`. Expected: all pass.
- [ ] **Step 5: Commit** `fix(builder): create from the approved manifest; key never in prompts or logs (pinned); lock honours a live compiler`.

---

### Task 2: Firmware hardening: salt history, roster, event and link facts, project marker (Phase 0: 0.2 marker, 0.3, 0.4, 0.6 prep)

**Files:**
- Modify: `shared/AtechSync/src/SyncSession.h/.cpp` (salt history in `SeenIv`), `ProjectDiscovery.h/.cpp` (roster parse, roster checks, `rosterRejected`), `AtechSync.h/.cpp` (config `projectRoster`; status `lastEvent`, `stats.eventsRx`, `heap`, `minHeap`, `link: {kind, channel}`; compact status `link.kind`), `AtechSyncApp.h` (none), both `demo*/src/main.cpp` (`PROJECT_MARKER` string `"ATECH-PROJECT:" id ":" rev ":" role`, kept by passing it to `syncConfig.projectMarker`; `syncConfig.projectRoster = ATECH_PROJECT_ROSTER`), both `app/app_build.h` (`#ifndef ATECH_PROJECT_ROSTER ""`), `shared/AtechSync/library.json` (1.3.0), `shared/AtechSync/wiring.test.js`, `shared/AtechSync/test/host/transport_test.cpp`, `support_test.cpp`
- Backend: `builder/lib/workspace.js renderAppBuildHeader` (`ATECH_PROJECT_ROSTER` from `project.roster` `{role: deviceId}`, roles with a device only, `role=MAC12HEX` joined by `;`), `builder/lib/projects.js createJobs` (`buildSecrets.roster` from the revision's role deviceIds), `builder/lib/jobs.js` (meta.project.roster), tests `workspace.test.js`, `jobs.test.js`

**Interfaces:**
- Produces: `ProjectMembership.roster[MAX_PEERS] = {used, mac[6], role[PEER_ID_CAP]}`, `ProjectMembership::parse(..., rosterText)`; `ProjectDiscovery::rosterRejected()`; roster rule: a DISCOVER whose role is in the roster under another MAC, or whose MAC is in the roster under another role, is rejected; `pairKeyFor` refuses a MAC outside a complete roster.
- Produces: status JSON `lastEvent: null | {name, payload, from, agoMs}`, `stats.eventsRx`, `heap`, `minHeap`, `link: {kind: "espnow"|"wifi"|"loopback", channel}`; compact status `link: {kind}`.
- Produces: `SeenIv {used, mac, salt[4], counter, oldSalts[4][4], oldCount}`; `acceptIv` rejects a salt found in `oldSalts`.

- [ ] **Step 1: Tests (RED).** `transport_test.cpp`: `a_frame_from_a_previous_boot_is_a_replay_after_the_reboot` (pair; record a STATE frame; `a.sealer.reboot()`, A talks; replay the old frame to B: `replays` +1, engine `received` unchanged; live traffic still flows); `a_member_claiming_another_members_role_is_rejected` (roster `left=MAC_A;right=MAC_B`; C joins claiming "left": `rosterRejected` on B grows, no binding for C, no pairing); `a_complete_roster_refuses_an_unlisted_address` (`pairKeyFor` false for MAC_C). `support_test.cpp`: `ProjectMembership::parse` with a roster text of two entries, a malformed entry refused. `wiring.test.js`: needles `"lastEvent"`, `"eventsRx"`, `"heap"`, `"link"`, `projectRoster`, `PROJECT_MARKER` in both mains, `ATECH_PROJECT_ROSTER` default in both `app_build.h`, version pin `1.3.0`. `workspace.test.js`: `renderAppBuildHeader({..., project: {..., roster: {left: 'ATECH-A1B2C3D4E5F6', right: ''}}})` writes `#define ATECH_PROJECT_ROSTER "left=A1B2C3D4E5F6"`; `jobs.test.js`: `meta.project.roster` reaches the workspace from `buildSecrets.roster`.
- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js; node shared/AtechSync/wiring.test.js; cd builder && node --test test/workspace.test.js test/jobs.test.js` Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces. `lastEvent` is captured in `Impl::onEvent` when `event.remote` (name, payload, source, millis); `heap`/`minHeap` from `ESP.getFreeHeap()`/`ESP.getMinFreeHeap()`; `link` from `link->name()` and `radio.channel`.
- [ ] **Step 4: Run** host, wiring, startup, backend suites; `pio run -e ai -e base` (demo1) and `-e ai` (demo2). Expected: pass, SUCCESS.
- [ ] **Step 5: Commit** `fix(sync): previous-boot salts are replays; roster pins roles to boards; status reports events, heap and link`.

---

### Task 3: Simulator membership, orchestrator enforcement, event verification, separate results (Phase 0: 0.2, 0.6, 0.7, 0.9)

**Files:**
- Modify: `builder/lib/fake-device.js` (parse `ATECH-PROJECT:<id>:<rev>:<role>` and `ATECH-TRANSPORT:<kind>` markers from the finished image, apply at reboot: `state.project`, `state.sync.setProject(...)`), `builder/lib/fake-sync.js` (`setProject({id, rev, role})`, `lastEvent`, `stats.eventsRx`, `heap`, `link: {kind}` in `status()`/`compact()`), `builder/lib/group-deploy.js` (membership gate for assisted pairing; `checkEvents`; `verification.application`; `failure: 'connectivity'|'application'|null`; roster check in `stepFor`), `builder/lib/cloud-devices.js parseSyncReport` (`lastEvent`, `link`), `web-shared/atech-sync.js` (normalize `lastEvent`, `link`, `heap`), `web-shared/atech-projects.js` (two badges `#projectConnectivity` and new `#projectApplication`; `verification.application` with fallback to `propagation`), both `web/index.html` (`<p id="projectApplication">`), `web-shared/atech-builder.test.js` (KNOWN_IDS)
- Test: `builder/test/group-deploy.test.js`, `builder/test/group-fixture.js` (`syntheticFirmware({..., project: {id, rev, role}, transport})` writes the markers; fixture images carry them), `builder/test/fake-sync.test.js` or `sync.test.js` (whichever holds fake-sync tests), `builder/test/cloud-devices.test.js`, `web-shared/atech-sync.test.js`, `builder/test/dashboard-projects.test.js`

**Interfaces:**
- Produces: `syntheticFirmware({demo, build, target, size, project: {id, rev, role} | null, transport: 'espnow'|'wifi'})` adds `ATECH-PROJECT:…\0` and `ATECH-TRANSPORT:…\0` markers.
- Produces: `group.verification = {connectivity: {ok, boards, error, ms}, application: {ok, propagation, events, error}, assistedPairing, verifiedAt}`, `group.failure`.
- Produces: assisted pairing only when every board reports `project.id === group.projectId && project.rev === group.rev`; a board reporting another project or none fails connectivity with `"<id> (<role>): runs <what it reports>, not project <id> revision <rev>"`.
- Produces: `checkEvents(group, revision, deviceOf)` -> `{ok, skipped, name, from, to, ms, payload, error}` using `op=event&name=<n>&payload=verify-<t>` on the emitter and `lastEvent` on the receiver.

- [ ] **Step 1: Tests (RED).** `group-deploy.test.js`: happy path now asserts `verification.application.ok`, `.propagation.ok`, `.events.ok` (the fixture contract has an event) and `failure === null`; `an events-only contract is verified through its event` (contract with events only: `application.propagation.skipped`, `application.events.ok`); `a receiver that never reports the event fails the application check` (fake-sync option `dropEvents: true` on B: group `failed`, `failure === 'application'`, connectivity ok); `a board whose image carries no project is never assisted` (B's image built without `project`: no `op=code` call reaches A, `failure === 'connectivity'`, error names B); `a rev-2 group that fails on B leaves the project mixed and names the revision` (A at rev 2, B still rev 1: connectivity error contains "revision 1, not 2"); `a build whose roster no longer matches the assignments is refused` (`stepFor` error `/roster .*; rebuild/`). `cloud-devices.test.js` and `atech-sync.test.js`: `lastEvent`/`link` pass through. `dashboard-projects.test.js`: the panel shows `#projectConnectivity` "Connected" and `#projectApplication` with the propagation and event sentences separately; a failed application check shows the Application badge as failed while Connectivity stays Connected.
- [ ] **Step 2: Run** the backend and jsdom tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `node web-shared/atech-builder.test.js`, both `dashboard.test.js`. Expected: pass.
- [ ] **Step 5: Commit** `feat(builder): membership-gated assisted pairing, event verification, connectivity and application reported apart`.

---

### Task 4: Harness benchmarks (Phase 1)

**Files:**
- Modify: `shared/tools/two_board_harness.py` (`--bench`, steps `bench-delivery`, `bench-latency`, `bench-memory`, `bench-reconnect`; `report["bench"]`; Markdown block), `shared/tools/two_board_harness_test.py` (ScriptedPair: `heap`/`minHeap` in status, `bench.seq`/`bench.ping` keys, a `lossy` quirk dropping every 5th set, a `slow-peer` quirk delaying propagation), `HARDWARE_ACCEPTANCE.md` (run 5 benchmarks, pending), `BOARD_SYNC.md` 7.7

**Interfaces:**
- Produces: options `bench: False, bench_sets: 100, bench_gap_s: 0.02, bench_pings: 20, bench_poll_s: 0.02, bench_resets: 3`; `report["bench"] = {delivery: {sent, received, dropped, retries, rate}, latency: {samples, p50Ms, p95Ms, maxMs, pollMs}, memory: {A: {heap, minHeap}, B: {...}}, reconnect: {samples, minMs, medianMs, maxMs} | {skipped: reason}}`.
- Produces: `percentile(values, p)` helper; `bench-reconnect` honours `skip_reboot`.

- [ ] **Step 1: Tests (RED).** Conforming pair with `bench=True`: the four steps run after `status-paired`, `delivery.rate == 1.0`, `latency.samples == 20`, `memory.A.heap` an int, `reconnect.samples == 3`; `lossy` quirk: `delivery.rate < 1.0` and the step still passes (benchmarks measure, they do not judge) while `received` equals B's final `bench.seq`; `skip_reboot=True`: `reconnect.skipped`; without `bench` no bench steps and `report["bench"] is None`; Markdown contains "p95".
- [ ] **Step 2: Run** `python3 -I shared/tools/two_board_harness_test.py` Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the harness tests and the live entry point with `--bench --report-dir <scratch>` (expected exit 2, no boards). Expected: pass, 2.
- [ ] **Step 5: Commit** `feat(tools): harness benchmarks for delivery, latency, memory and reconnection`.

---

### Task 5: Portable UDP link core and fake network (Phase 2 core)

**Files:**
- Create: `shared/AtechSync/src/DatagramSocket.h` (interface), `shared/AtechSync/src/UdpLink.h/.cpp`, `shared/AtechSync/test/host/fake_network.h` (`FakeDatagramNetwork`, `FakeSocket`), `shared/AtechSync/test/host/udp_link_test.cpp`
- Modify: `shared/AtechSync/src/SyncLink.h` (`virtual void noteAuthenticated(const uint8_t from[6]) {}`, `virtual size_t diagnostics(char *out, size_t cap) const` default writes `{}`), `shared/AtechSync/src/SyncSession.cpp` (calls `_link->noteAuthenticated(from)` after acceptIv for engine frames and DISCOVER), `shared/AtechSync/sync.test.js` (sources + `UdpLink.cpp`)

**Interfaces:**
- Produces: `struct DatagramSocket { virtual bool open(uint16_t port); virtual void close(); virtual bool isOpen(); virtual bool send(uint32_t ip, uint16_t port, const uint8_t *data, size_t len); virtual bool receive(uint32_t &ip, uint16_t &port, uint8_t *out, size_t cap, size_t &len); virtual uint32_t localIp(); virtual uint32_t broadcastIp(); virtual bool networkUp(); }` (IPv4 as host-order uint32).
- Produces: `class UdpLink : public SyncLink { UdpLink(DatagramSocket &socket, const uint8_t mac[6], uint16_t port = 47365); name() "wifi"; begin/service/ready/send/addPeer/removePeer/maxFrame 250/localAddress/status/end/noteAuthenticated/diagnostics; counters() -> {sent, received, broadcasts, badEnvelope, notForUs, endpointChanges, sendFailures, dropped}; endpointFor(mac, ip, port) for tests; constexpr ENDPOINT_FRESH_MS = 60000, MAX_RX_PER_SERVICE = 8 }`.
- Produces: envelope `A7 55 01 flags src[6] dst[6] frame` (`ENVELOPE = 15`), `UdpLink::encode/decode` static helpers.
- Produces: `FakeDatagramNetwork {lossRate, duplicateRate, reorderMs, partition(set), deliver(now); FakeSocket *socket(ip, mask, mac); setIp(socket, ip); setUp(socket, bool)}`; sockets are `DatagramSocket`s; broadcast reaches every socket on the same /24.

- [ ] **Step 1: Tests (RED)** (`udp_link_test.cpp`, two links on one fake network, raw `SyncLinkSink` recorders): `encode_and_decode_round_trip_and_reject_bad_magic_and_short_datagrams`; `a_frame_to_an_unknown_mac_goes_to_broadcast_and_a_confirmed_endpoint_gets_unicast` (first send broadcasts; after `noteAuthenticated(peer)` the next send is a unicast to the learned endpoint); `an_endpoint_is_learned_only_from_an_authenticated_frame` (a spoofed envelope from a third socket with A's MAC does not change B's endpoint for A, even repeated; the real A's frames arrive and are confirmed); `a_changed_ip_is_relearned_after_the_next_authenticated_frame`; `datagrams_not_for_us_are_dropped_and_counted`; `the_link_is_not_ready_while_the_network_is_down_and_reports_link_changed_when_it_returns`; `a_stale_endpoint_falls_back_to_broadcast`; `at_most_eight_datagrams_per_service` (bounded).
- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js` Expected: compile FAIL then test FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** host tests. Expected: pass (existing transport tests unchanged).
- [ ] **Step 5: Commit** `feat(sync): portable UDP link core with authenticated endpoint learning`.

---

### Task 6: ESP32 WifiLink and transport selection in the wrapper (Phase 2 device)

**Files:**
- Create: `shared/AtechSync/src/WifiLink.h/.cpp` (`ArduinoDatagramSocket` over `WiFiUDP`, station facts from `AtechWifiLan`, broadcast from `WiFi.localIP() | ~WiFi.subnetMask()`; sends suppressed while `otaBusy()` or `lan->isTransferring()`)
- Modify: `shared/AtechSync/src/AtechSync.h` (`const char *transport`), `AtechSync.cpp` (constructs `WifiLink` when `transport == "wifi"`, radio hold only for ESP-NOW, status `link` from `link->diagnostics`), both `main.cpp` (`syncConfig.transport = ATECH_PROJECT_TRANSPORT`, `TRANSPORT_MARKER "ATECH-TRANSPORT:" ATECH_PROJECT_TRANSPORT`), both `app_build.h` (`#ifndef ATECH_PROJECT_TRANSPORT "espnow"`), `builder/lib/workspace.js renderAppBuildHeader` (`ATECH_PROJECT_TRANSPORT` from `project.transport` through a local table `{'esp-now': 'espnow', 'wifi-lan': 'wifi'}` exported as `FIRMWARE_TRANSPORTS`, default `espnow`; Task 7's registry `firmwareIdFor` must agree with it, pinned by a test), `wiring.test.js` (WifiLink structure: no `WiFi.mode`, `WiFi.begin`, `setRadioHold`, `setSoftApActive` in WifiLink.cpp; wrapper selects by transport; mains pass the constant), `BOARD_SYNC.md` section 2 table rows

- [ ] **Step 1: Tests (RED).** `wiring.test.js` needles above plus `renderAppBuildHeader` test for the transport define (`workspace.test.js`: `project.transport 'wifi-lan'` -> `"wifi"`, absent -> `"espnow"`, unknown -> `"espnow"`).
- [ ] **Step 2: Run** wiring and workspace tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** wiring, startup, host, backend; `pio run -e ai -e base` (demo1), `-e ai` (demo2). Expected: pass, SUCCESS, no warnings in `shared/AtechSync/src`.
- [ ] **Step 5: Commit** `feat(sync): WifiLink over the station connection; transport chosen by the role image`.

---

### Task 7: Transport registry through planner, projects, deployment and simulator (Phase 3)

**Files:**
- Create: `builder/lib/transports.js`, `builder/test/transports.test.js`
- Modify: `builder/lib/planner.js` (`connection` must be a registry id; `transport` preference; prompt lists transports), `builder/prompts/planner.md` (`{{TRANSPORTS}}` section), `builder/lib/llm-common.js` (`PLAN_SCHEMA` connection enum adds `wifi-lan`), `builder/lib/projects.js` (`project.transport`, revision `transport`, `createJobs` passes `transport`; load() defaults old projects to `esp-now`), `builder/lib/jobs.js` (meta.project.transport; prompt context names the transport), `builder/lib/group-deploy.js` (`stepFor` transport match; `wifi-lan` network rule: joined station required, same /24 when both IPs known, `group.warnings[]` otherwise; verify `link.kind`), `builder/lib/fake-sync.js` (`createSyncBus({kind, delayMs, lossRate, duplicateRate, reorderMs})`, node `link: {kind}`), `builder/lib/fake-device.js` (`transport` from the `ATECH-TRANSPORT` marker -> `sync.setLink(kind)`), `builder/server.js` (`GET /api/transports`, `transport` on the plan route), `builder/test/helpers.js` (`WIFI_MANIFEST`), tests: `planner.test.js`, `projects.test.js`, `group-deploy.test.js`, `group-fixture.js` (`bootGroupFixture({transport: 'wifi-lan', busOptions})`), `server.test.js`

**Interfaces:**
- Produces: `TRANSPORTS`, `transportIds()`, `transportById(id)`, `firmwareIdFor(id)` (`'esp-now' -> 'espnow'`, `'wifi-lan' -> 'wifi'`), `describeTransportsForPlanner()`, `publicTransports()`.
- Produces: `validateManifest(manifest, {config, transport})`: rule `connection` when the connection is not a registry id or differs from the requested `transport`.
- Produces: `stepFor` error texts: `Role "<r>" build uses <t1>, the revision uses <t2>; rebuild`, `<id> (role "<r>") is not on a Wi-Fi network; join it in step 1 before a Wi-Fi LAN deployment`, `<idA> (<ipA>) and <idB> (<ipB>) are on different networks; a Wi-Fi LAN project needs one network`.

- [ ] **Step 1: Tests (RED).** `transports.test.js` (registry shape, firmware ids, planner text names both). `planner.test.js`: `connection: 'wifi-lan'` valid; `transport: 'esp-now'` requested but plan says `wifi-lan` -> rule `connection`; prompt mentions "Wi-Fi LAN" and "ESP-NOW". `projects.test.js`: `createFromManifest(WIFI_MANIFEST)` -> `project.transport === 'wifi-lan'`, revision `transport`, `created[0].buildSecrets.transport === 'wifi-lan'`; an old `project.json` without `transport` loads as `esp-now`. `group-deploy.test.js`: a Wi-Fi LAN fixture on a `wifi` bus with 10 % loss deploys and verifies with `boards[*].link.kind === 'wifi'`; a board whose identity reports `wifi.connected: false` is refused before flashing (message names it); two boards on `10.0.0.5` and `10.0.1.5` are refused; a cloud-only board (no host) passes with a warning; a build with `transport 'espnow'` in a `wifi-lan` revision is refused with "rebuild". `server.test.js`: `GET /api/transports` lists two; plan route passes `transport`.
- [ ] **Step 2: Run** the backend tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `feat(builder): transport registry; Wi-Fi LAN projects planned, built, deployed and verified`.

---

### Task 8: Dashboard transport selection, requirements, diagnostics, hardware status (Phase 4)

**Files:**
- Modify: `web-shared/atech-projects.js`, both `web/index.html` (`#projectTransport` select, `#projectTransportHint`, `#projectLinkDiag` list inside the diagnostics expander, `#projectHardwareStatus`), `web-shared/atech-builder.test.js` (KNOWN_IDS), `web-shared/builder.css` (small), `builder/server.js` (`GET /api/hardware-acceptance` from `reports/hardware/*/report.json`: latest report per `run` label, else pending), `builder/lib/hardware-status.js` (reader), `builder/test/hardware-status.test.js`, `builder/test/dashboard-projects.test.js`, `shared/tools/two_board_harness.py` (`--run-label` recorded as `report["run"]`)

- [ ] **Step 1: Tests (RED).** jsdom: the select offers ESP-NOW and Wi-Fi LAN from `/api/transports`, the hint shows the chosen transport's requirements, Plan posts `transport`, the preview shows the connection, a board not on Wi-Fi is marked in the picker for a Wi-Fi LAN project, the diagnostics expander lists `link` facts per board after verification, `#projectHardwareStatus` reads "pending" with no reports and lists a run with a report; `hardware-status.test.js`: reads a temp reports dir with two runs and picks the latest per label; harness test: `--run-label stock` lands in `report["run"]`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** jsdom, structure, both `dashboard.test.js`, harness tests. Expected: pass.
- [ ] **Step 5: Commit** `feat(dashboard): transport choice and requirements, link diagnostics, hardware acceptance status`.

---

### Task 9: Conformance suite, documentation, verification matrix, report (Phase 5)

**Files:**
- Create: `shared/AtechSync/test/host/link_conformance.h` (suite parameterized by `LinkFactory` and `FaultBus`), `shared/AtechSync/test/host/conformance_loopback_test.cpp`, `shared/AtechSync/test/host/conformance_udp_test.cpp`
- Modify: `shared/AtechSync/test/host/loopback_link.h` (`LinkBus` gains `lossRate`, `duplicateRate`, `reorderMs`, `partition(set)`), `MULTI_BOARD_PROJECTS.md` (transports, Wi-Fi LAN rules, Phase 0 changes, security audit updates), `BOARD_SYNC.md` (section 2a "The Wi-Fi link", status JSON fields, tests), `HARDWARE_ACCEPTANCE.md` (runs 6 and 7: Wi-Fi LAN stock-style and generated; benchmarks), `README.md` one line, `AI_FIRMWARE_BUILDER.md` pointer

- [ ] **Step 1: Tests (RED).** Scenarios in the header, each run for both links: `loss_20_percent_state_converges`, `duplicates_are_deduplicated_and_events_fire_once`, `reordering_keeps_the_newest_revision`, `disconnect_then_reconnect_reconciles_both_tables`, `a_stranger_project_never_pairs`, `an_incompatible_revision_is_reported_and_unpaired`, `a_network_change_resumes_traffic` (UDP: IP change; loopback: `onLinkChanged`), `send_failures_are_counted_and_retried`, `divergent_tables_reconcile_newest_wins`. Expected first run: UDP file fails until `FakeDatagramNetwork` faults are wired; loopback file fails on the new bus faults.
- [ ] **Step 2: Implement** the fault hooks and anything the scenarios expose.
- [ ] **Step 3: Full matrix:** every standalone suite, `npm test` (builder), `node --test deploy/*.test.js`, vercel-frontend `npm test`, harness tests, live harness (exit 2), `pio run` both demos, incremental build timing (expect ~10.5 s per job as measured on 2026-12-08).
- [ ] **Step 4: Docs** as listed; commit `docs: multi-protocol connectivity`.
- [ ] **Step 5: Report**: exact modified files, architectural decisions, test results, hardware results (pending), remaining limitations, next protocol integration points (BLE: a `BleLink` over GATT notifications would implement the same `SyncLink`; mesh: a relay link).
