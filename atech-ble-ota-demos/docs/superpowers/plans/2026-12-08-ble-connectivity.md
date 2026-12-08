# Bluetooth LE Connectivity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Bluetooth LE as the third board-to-board transport on the existing `SyncLink` abstraction (portable `BleLink` over a `BleMedium`, ESP32 `EspBleLink` on the NimBLE host the demos already run), resolve the outstanding shared-session issues, make the planner, builds, deployment, simulator and dashboard know the third transport, prove it with the shared conformance suite, and ship the SDK documentation, three example applications and the hardware procedures.

**Architecture:** `BleLink` (fragmentation, reassembly, identification, roles, bounded queues, reconnection) sits above `BleMedium`, a connection-oriented chunk carrier with an event queue; the host tests run it over `FakeBleMedium`, the board over `EspBleMedium`, which uses the demo's `BLEServer` for the peripheral side and asynchronous NimBLE host calls for the central side (no task, no blocking call). Nothing above the link changes except two session-level hardenings (persisted replay marks, UDP endpoint challengers). The backend registry gains one entry and everything transport-aware follows it.

**Tech Stack:** ESP32-S3 Arduino core 3.3 (PlatformIO espressif32 8.0.0, NimBLE host), portable C++17 host tests (`node shared/AtechSync/sync.test.js`), Node backend (`node:test`), jsdom dashboard tests, Python 3 harness tests.

**Spec:** `atech-ble-ota-demos/docs/superpowers/specs/2026-12-08-ble-connectivity-design.md` (the brief is its section 1; section 2 is the audit the brief asked for).

## Global Constraints

- Reuse SyncEngine, SyncSession, SyncFrame, FrameSealer, PeerDirectory, ProjectDiscovery, contracts, planner, builds, group deployment, panel, harness: extend, never rebuild.
- Sealed-frame wire format unchanged (`MAX_FRAME` 250, header 17, tag 16); the BLE chunk header is link-local.
- `EspBleLink` never calls `BLEDevice::init`, never `setCallbacks` on the server, never changes the device name or the dashboards' services; `#error` on a non-NimBLE host.
- No blocking NimBLE call anywhere; host-task callbacks only `xQueueSend`.
- Generated code untouched: `AtechSyncApp.h` unchanged, the prompt names the transport in prose only.
- The group key never appears in a status, log, prompt or API (the BLE tag is an HMAC output, pinned by test).
- Stock images (empty constants) behave as before: ESP-NOW, manual pairing.
- No Matter, no ESP-WIFI-MESH, no Bluedroid, no new BLE security.
- Simulated results are never reported as hardware results; HARDWARE_ACCEPTANCE.md stays `pending`.
- Every task: tests first (RED), implementation, suite green, both demos compile when firmware changed, commit with `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`.
- Repo root `/Users/rohan/Projects/atech`; project dir `atech-ble-ota-demos`; `pio` at `~/.platformio/penv/bin/pio`; `node --test deploy/*.test.js` (never `deploy/`).

## Review Focus

1. A chunk stream with a wrong sequence, a wrong index, a repeated chunk or a lost chunk must never deliver a corrupted frame to the session nor stall the connection (Task 3 tests at MTU 23 and 247).
2. The dashboard phone's connection must never be identified, timed out or disconnected by the link (Task 5: only connections that touch `a7ec0401`/`a7ec0402` reach the link; wiring pins it, Task 3 pins the timeout applies only to link-visible connections).
3. A relayed authentic datagram must never move a member's UDP endpoint, and a member's real address change must lose no frame (Task 1).
4. A recorded event replayed after the receiving board rebooted must be dropped once the marks were persisted, and the live sender must keep flowing (Task 1).
5. A Bluetooth LE plan with four boards must be refused and one with three accepted; a `ble` group deployment must raise no network warning and must refuse a board whose image reports another link (Task 6).

---

### Task 1: Shared-session hardening: persisted replay marks, UDP endpoint challengers (Phase 0, firmware)

**Files:**
- Modify: `shared/AtechSync/src/SyncTypes.h` (`MARKS_EVENT_DELAY_MS 2000`, `MARKS_INTERVAL_MS 30000`), `SyncSession.h/.cpp` (`exportMarks`, `importMarks`, `marksDue`, `marksStaged`), `SyncPersistence.h/.cpp` (`MARKS_KEY "ivmarks"`, `loadMarks`, `stageMarks`, flush), `AtechSync.cpp` (load marks after attach, stage marks in `service()`), `UdpLink.h/.cpp` (challenger rule, `ENDPOINT_SILENCE_MS 6000`, counters `challengers`, `dualSends`)
- Test: `shared/AtechSync/test/host/transport_test.cpp`, `support_test.cpp`, `udp_link_test.cpp`, `shared/AtechSync/wiring.test.js`

**Interfaces:**
- Produces: `size_t SyncSession::exportMarks(uint8_t *out, size_t cap)` (blob: `count:u8`, per sender `mac[6] markCount:u8 next:u8`, per mark `salt[4] counter:u64 LE`; `MARKS_BLOB = 1 + (MAX_PEERS + 2) * (8 + SALT_MARKS * 12)` = 409), `bool importMarks(const uint8_t *blob, size_t len)` (false and no change on a malformed blob), `bool marksDue(uint32_t nowMs) const` (dirty and: an Event frame accepted at least `MARKS_EVENT_DELAY_MS` ago, or `MARKS_INTERVAL_MS` since the last stage), `void marksStaged(uint32_t nowMs)`.
- Produces: `void SyncPersistence::loadMarks(SyncStorage &, SyncSession &)`, `void stageMarks(SyncSession &, uint32_t nowMs)` (under the lock; copies the blob when due), `flush` writes `ivmarks`.
- Produces: `UdpLink::Endpoint` gains `hasChallenger, challengerIp, challengerPort, challengerSinceMs, lastConfirmedRxMs`; `send()` unicasts to the confirmed endpoint and also to the challenger while one exists; `noteAuthenticated` from the confirmed endpoint refreshes `lastConfirmedRxMs` and drops the challenger; from another address sets the challenger and promotes it only when `now - lastConfirmedRxMs >= ENDPOINT_SILENCE_MS`; an unconfirmed endpoint confirms at once (unchanged).

- [ ] **Step 1: Tests (RED).** `transport_test.cpp`: `a_receiver_that_rebooted_still_rejects_a_recorded_event`: A and B pair; A emits an event, the EVENT frame is captured from the bus; B's session exports its marks; a fresh Stack `b2` with MAC_B is built (B rebooted) and imports the blob; the recorded EVENT is delivered to b2's link: `b2.session.counters().replays == 1` and `b2.listener` records no event; A's next event reaches b2. Also `marks_are_due_two_seconds_after_an_event_and_every_thirty_seconds_otherwise` (state frames only: due at +30 s; after an event: due at +2 s; `marksStaged` resets). `support_test.cpp`: `marks_blob_round_trips_and_a_corrupt_blob_is_ignored` (export, import into a second session, the same frame counts as a replay; a truncated blob returns false); `persistence_stages_and_loads_marks` through `MemoryStorage` (`stageMarks` only when due, `flush` writes `ivmarks`, `loadMarks` restores). `udp_link_test.cpp`: `a_relayed_authentic_frame_never_moves_a_members_endpoint` (a third socket X re-posts every datagram from A to B with X as source, 20 ms after the original; B confirms A once; after 10 s `endpointFor(MAC_A)` is still IP_A, `counters().challengers >= 1`, and every frame B sent to A reached A), `a_members_new_address_takes_over_once_the_old_one_is_silent_without_losing_frames` (A's address changes to IP_A2 and A keeps talking: B's next sends go to both addresses (`dualSends >= 1`) and A2 receives them; after 6 s of silence from IP_A `endpointFor` is IP_A2 and sends are single). `wiring.test.js`: `"ivmarks"` in the ESP32 sources and `stageMarks(` in `AtechSync.cpp`.
- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js` and `node shared/AtechSync/wiring.test.js`. Expected: FAIL on the new cases only (compile errors count as RED for the new symbols).
- [ ] **Step 3: Implement** the session export/import/due logic (`acceptIv` sets dirty when a mark advances or a salt appears; `onFrame` records `_eventAcceptedMs` when an accepted frame is `Type::Event`), the persistence key and staging, the wrapper calls (`persistence.loadMarks(*storage, session)` after `session.attach`, `persistence.stageMarks(session, now)` after `persistence.stage(now)`), the UDP challenger rule and counters (`diagnostics` adds `"challengers":n`).
- [ ] **Step 4: Run** both test commands. Expected: all pass (transport, support, udp, both conformance suites unchanged).
- [ ] **Step 5: Compile** `cd demo1-custom-gatt && pio run -e ai`. Expected: SUCCESS, no warnings in `shared/AtechSync`.
- [ ] **Step 6: Commit** `fix(sync): replay marks survive a reboot; a UDP endpoint changes only after the old one falls silent`.

---

### Task 2: Deferred minors resolved (Phase 0, backend and harness)

**Files:**
- Modify: `builder/lib/group-deploy.js` (unprobed-board message; "create a new revision" wording), `builder/server.js` (approved manifest validated against `body.transport`), `builder/lib/workspace.js` (contention waits while a young takeover guard exists), `shared/tools/two_board_harness.py` (`finalSeq`), docs that cite the wording (`MULTI_BOARD_PROJECTS.md` section 6)
- Test: `builder/test/group-deploy.test.js`, `builder/test/server.test.js`, `builder/test/workspace.test.js`, `shared/tools/two_board_harness_test.py`

**Interfaces:**
- Produces: `checkNetwork` throws `"<id> (role "<r>") has not reported its network yet; find it in step 1 before a Wi-Fi LAN deployment"` when the record has no identity; refusals read `rebuild the revision` only where a rebuild helps (transport mismatch) and `create a new revision after reassigning` for a reassigned role.
- Produces: `POST /api/projects/plan {manifest, transport}` answers 400 rule `connection` when they disagree.
- Produces: `acquireWorkspaceLock` extends its deadline to the guard's expiry when `<lock>.takeover` exists and is younger than `LOCK_TAKEOVER_GUARD_MS`.
- Produces: bench report `delivery.finalSeq` (the Markdown prints `delivery finalSeq N of M`); `received` is gone.

- [ ] **Step 1: Tests (RED).** `group-deploy.test.js`: a Wi-Fi LAN group whose board B record has `identity: null` (fixture option `unprobed: ['B']`, implemented by deleting the stored identity on the registry record) is refused with `/has not reported its network yet/`; the reassigned-role refusal matches `/create a new revision/`. `server.test.js`: `{manifest: WIFI_MANIFEST, transport: 'esp-now'}` answers 400 with rule `connection`. `workspace.test.js`: a stale lock (dead pid, mtime 10 min old) beside a `.takeover` guard whose mtime is `LOCK_TAKEOVER_GUARD_MS - 2500` ms old is acquired (after about 2.5 s) instead of "could not be acquired". `two_board_harness_test.py`: the bench report records `finalSeq` and the Markdown line reads `finalSeq`.
- [ ] **Step 2: Run** `cd builder && node --test test/group-deploy.test.js test/server.test.js test/workspace.test.js` and `python3 -I shared/tools/two_board_harness_test.py`. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the four changes; ledger a `Ruling:` for the compiler start-time check left deferred.
- [ ] **Step 4: Run** the same, then `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `fix(builder,harness): clearer refusals, approved manifests honour the transport choice, patience for a young takeover guard, finalSeq`.

---

### Task 3: Portable BleLink, BleMedium and the fake medium (Phase BLE core)

**Files:**
- Create: `shared/AtechSync/src/BleMedium.h`, `BleLink.h`, `BleLink.cpp`, `shared/AtechSync/test/host/fake_ble.h`, `ble_link_test.cpp`
- Modify: `shared/AtechSync/sync.test.js` (sources add `BleLink.cpp`), `shared/AtechSync/src/SyncLink.h` (comment naming the third link)

**Interfaces:**
- Produces: `namespace atech::syncproto`: `constexpr size_t BLE_MAX_CHUNK = 244; constexpr size_t BLE_CHUNK_HEADER = 2;` `struct BleEvent { enum Kind : uint8_t { None, Advert, Connected, Mtu, Chunk, Disconnected, ConnectFailed, SendFailed } kind; uint16_t conn; uint8_t bleAddr[6]; uint8_t bleType; uint8_t syncAddr[6]; int8_t rssi; bool central; uint16_t mtu; uint8_t len; uint8_t data[BLE_MAX_CHUNK]; };` `class BleMedium { virtual bool begin(const uint8_t syncAddr[6]) = 0; virtual void end() = 0; virtual void setScanning(bool on) = 0; virtual bool connect(const uint8_t bleAddr[6], uint8_t type) = 0; virtual void disconnect(uint16_t conn) = 0; virtual bool sendChunk(uint16_t conn, const uint8_t *data, size_t len) = 0; virtual bool poll(BleEvent &out) = 0; };`
- Produces: `class BleLink : public SyncLink { BleLink(BleMedium &, const uint8_t mac[6]); void setProject(const uint8_t tag[4], uint8_t members); name() "ble"; struct Counters { uint32_t chunksTx, chunksRx, badChunk, incomplete, busy, reconnects, connectFailures, strangers, identified, confirmed, dropped; }; const Counters &counters() const; size_t connectionCount() const; bool connectedTo(const uint8_t mac[6]) const; bool scanning() const; static size_t chunkPayload(uint16_t mtu); static size_t encodeChunk(uint8_t seq, uint8_t flags, uint8_t index, const uint8_t *payload, size_t len, uint8_t *out, size_t cap); }` and constants `BLE_FLAG_FIRST 0x80, BLE_FLAG_LAST 0x40, BLE_FLAG_CONTROL 0x20, BLE_INDEX_MASK 0x1F, BLE_IDENT 0x01, BLE_IDENT_VERSION 1, BLE_CONNECTIONS 6, BLE_CANDIDATES 8, BLE_TX_DEPTH 4, BLE_CHUNKS_PER_SERVICE 8, BLE_IDENT_TIMEOUT_MS 5000, BLE_AUTH_TIMEOUT_MS 15000, BLE_REASSEMBLY_TIMEOUT_MS 2000, BLE_STRANGER_BACKOFF_MS 300000, BLE_UNAUTH_BACKOFF_MS 60000, BLE_HIGHER_WAITS_MS 3000, BLE_CONNECT_GUARD_MS 10000`, backoff 1, 2, 4, 8, 16, 30 s. Behaviour per spec 4.1.
- Produces: `fake_ble.h`: `struct FakeBleWorld { uint16_t mtu = 247; uint32_t advertIntervalMs = 100; uint32_t latencyMs = 2; double lossRate, duplicateRate; uint32_t reorderMs; size_t maxConnections = 3; std::set<...> partitioned; bool refuseSends; FakeBleMedium *medium(const uint8_t bleAddr[6]); void setBleAddress(FakeBleMedium *, const uint8_t newAddr[6]) /* drops its connections */; void pump(uint32_t nowMs); counters }`, `struct FakeBleMedium : BleMedium` (adverts every interval to scanning mediums, connections with the world's MTU, chunks in order with the faults applied per chunk, `disconnect` on either side ends both, `connect` fails when the target is partitioned, unknown or out of slots).

- [ ] **Step 1: Tests (RED)** in `ble_link_test.cpp` (helpers `Node{FakeBleMedium*, BleLink, Recorder}` and `BleStack` like `UdpStack`): `chunk_header_round_trips_and_payload_follows_the_mtu` (payload 242 at 247, 18 at 23, `encodeChunk` refuses len > payload); `a_frame_crosses_at_mtu_247_in_two_chunks_and_at_mtu_23_in_fourteen` (frame of 250 bytes; `counters().chunksTx` 2 and 14; delivered intact); `a_continuation_with_the_wrong_sequence_or_index_drops_the_frame` (world drops a chunk via `lossRate` 1 on one chunk index: `badChunk`/`incomplete` counted, nothing delivered, the next frame still arrives); `a_repeated_chunk_is_ignored` (`duplicateRate` 1: frames still delivered once); `a_partial_frame_is_abandoned_after_two_seconds`; `ident_binds_a_candidate_and_authentication_confirms_it` (`connectedTo` false until IDENT; `send(to)` refused before IDENT; after `noteAuthenticated` confirmed count 1); `broadcast_reaches_every_identified_connection` (three nodes); `the_transmit_ring_refuses_a_fifth_frame_while_the_medium_is_busy` (`refuseSends` on: 4 accepted, 5th `send` false, `busy` counted; off: all four delivered in order); `the_lower_address_initiates_and_a_duplicate_pair_resolves_to_one` (both want each other: within 4 s exactly one connection remains and the lower address is its central); `a_stranger_tag_is_dropped_and_backed_off` (different tag: disconnected within 100 ms, `strangers` 1, no new attempt within 5 min); `an_unidentified_connection_is_dropped_after_five_seconds`; `a_dropped_wanted_peer_reconnects_with_backoff` (world partitions B for 20 s then heals: `reconnects` 1, attempts spaced 1, 2, 4 ... s); `scanning_runs_only_while_a_peer_is_missing`; `two_stacks_pair_by_discovery_over_ble_at_247_and_at_23` (full stacks: engine, session, discovery; `connectedTo` both ways, state flows both ways, `onLinkChanged` fired once per confirmed connection). Also run `runLinkContract` from `transport_test.cpp`? No: that contract assumes a broadcast medium; instead `ble_link_satisfies_the_link_basics` (begin idempotent, maxFrame, localAddress, end).
- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js`. Expected: compile failure of `ble_link_test` (RED).
- [ ] **Step 3: Implement** `BleMedium.h`, `BleLink.h/.cpp`, `fake_ble.h`.
- [ ] **Step 4: Run** the host tests. Expected: `ble_link_test` passes, every other binary unchanged.
- [ ] **Step 5: Commit** `feat(sync): portable Bluetooth LE link: chunking, identification, roles, bounded queues, reconnection`.

---

### Task 4: Conformance suite on the Bluetooth link (Phase BLE tests)

**Files:**
- Create: `shared/AtechSync/test/host/conformance_ble_test.cpp`
- Modify: `shared/AtechSync/test/host/link_conformance.h` (`strangersRefused()` hook in the stranger scenario), `conformance_loopback_test.cpp`, `conformance_udp_test.cpp` (hook returns 0)

**Interfaces:**
- Consumes: `BleLink`, `FakeBleWorld`, `FakeBleMedium` from Task 3; `conformance::Suite<F>`.
- Produces: `template <uint16_t MTU> struct BleFixtureT` with `Stack{FakeBleMedium *medium; BleLink link; FakeSealer sealer; Listener listener; SyncSession session; SyncEngine engine; PeerDirectory directory; ProjectDiscovery discovery; join(m) also calls link.setProject(tagFor(m.key), m.members)}`, `run`, `setLoss`, `setDuplicates`, `setReorder` (chunk-level), `partition` (B's medium), `changeAddressOfB` (`world.setBleAddress`), `failSends`, `strangersRefused()` (A's `counters().strangers`); `BleFixture = BleFixtureT<247>`, `BleFixture23 = BleFixtureT<23>`; the suite line becomes `CHECK(f.a().session.counters().discoverRejected >= 1 || f.strangersRefused() >= 1)`.

- [ ] **Step 1: Test (RED).** Write `conformance_ble_test.cpp` running `RUN_CONFORMANCE(BleFixture)` and `RUN_CONFORMANCE(BleFixture23)`; add the hook to the two existing fixtures.
- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js`. Expected: `conformance_ble_test` fails or hangs on scenarios the link does not yet satisfy (note which).
- [ ] **Step 3: Fix** the link until the suite passes at both MTUs (expected gaps: reconnection timing after `partition`, reconnection after `changeAddressOfB`, `failSends` reporting).
- [ ] **Step 4: Run** the host tests. Expected: 9 binaries pass; the two conformance runs report their checks.
- [ ] **Step 5: Commit** `test(sync): the transport conformance suite runs on the Bluetooth link at MTU 247 and 23`.

---

### Task 5: ESP32 EspBleLink on NimBLE, wrapper selection, mains (Phase BLE device)

**Files:**
- Create: `shared/AtechSync/src/EspBleLink.h`, `EspBleLink.cpp`
- Modify: `shared/AtechSync/src/AtechSync.h` (config comment: `transport` "ble" needs `server`), `AtechSync.cpp` (selection, tag from `hmacSha256(key, "atech-ble-tag")`, `setProject`, refusal without a server), `shared/AtechSync/library.json` (1.4.0), `shared/AtechSync/wiring.test.js`, `demo1-custom-gatt/src/main.cpp`, `demo2-bleota-library/src/main.cpp` (connection flags from `getConnectedCount()`, demo2 `BLEDevice::setMTU(247)`, marker comments), `WIFI_BLE_ONBOARDING.md` (one sentence: a peer board's connection coexists)

**Interfaces:**
- Produces: `class EspBleLink : public atech::syncproto::BleLink { EspBleLink(BLEServer *server, bool (*otaBusy)(), const char *advertisedService); }` with a private `EspBleMedium` (NimBLE); service `a7ec0400-2e47-4dd2-82a4-9c2cf6eaa001`, characteristics `a7ec0401` (WRITE_NR) and `a7ec0402` (NOTIFY); the medium composes the advertisement (flags, the handed-in 128-bit service UUID, manufacturer data `\xFF\xFF` + station MAC) and the scan response (the device name) through `BLEAdvertisementData` + `setAdvertisementData`/`setScanResponseData`; `BLEDevice::setMTU(247)`; event queue 16 × `BleEvent`; scanning via `ble_gap_disc` (200/30 ms, active, no duplicate filter), connecting via `ble_gap_connect` (8000 ms, interval 12..24, latency 0, timeout 200) with a per-medium GAP callback that accepts the peer's update requests, discovery via `ble_gattc_disc_svc_by_uuid`/`ble_gattc_disc_all_chrs`/`ble_gattc_disc_all_dscs`, CCCD `ble_gattc_write_flat`, MTU `ble_gattc_exchange_mtu`; sends `ble_gattc_write_no_rsp_flat` / `ble_gatts_notify_custom`; `BLE_HS_ENOMEM` -> `sendChunk` false; `BLE_HS_ENOTCONN` -> `Disconnected`; a once-a-second `ble_gap_conn_find` liveness check of peripheral-side handles; `AtechSyncConfig.bleAdvertisedService` (the main's advertised service UUID, may be null); `#if !defined(CONFIG_NIMBLE_ENABLED) #error "EspBleLink needs the NimBLE host (Arduino-ESP32 3.x precompiled libraries)" #endif`.
- Consumes: `AtechSyncConfig.server`, `.otaBusy`, `.transport == "ble"`.

- [ ] **Step 1: Tests (RED).** `wiring.test.js`: `EspBleLink.cpp` contains `a7ec0400-`, `a7ec0401-`, `a7ec0402-`, `#error`, `ble_gatts_notify_custom(`, `ble_gattc_write_no_rsp_flat(`, `ble_gap_connect(`, `ble_gap_disc(`, `ble_gattc_disc_svc_by_uuid(`, `ble_gap_conn_find(`, `xQueueSend(`, `setManufacturerData(`, `setAdvertisementData(`, `setScanResponseData(`, `BLEDevice::setMTU(247)`; does not contain `BLEDevice::init(`, `->setCallbacks(` on a server, `createClient(`, `setCustomGapHandler(`, `vTaskDelay`, `taskWait`; every function whose name ends in `Callback` or starts with `on` and takes a `BLECharacteristic *` contains no `engine.`/`mbedtls`/`Serial.`; `AtechSync.cpp` contains `new EspBleLink(` and `"atech-ble-tag"`, and refuses `transport == "ble"` without a server; library version `1.4.0`; both mains contain `getConnectedCount()` and `BLEDevice::setMTU(247)`.
- [ ] **Step 2: Run** `node shared/AtechSync/wiring.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `EspBleLink.h/.cpp`, the wrapper selection, the mains.
- [ ] **Step 4: Compile** `cd demo1-custom-gatt && pio run -e base -e ai` and `cd demo2-bleota-library && pio run -e ai`. Expected: SUCCESS, 0 warnings from `shared/AtechSync`; note the image size delta against V4 in the ledger.
- [ ] **Step 5: Run** `node shared/AtechSync/wiring.test.js`, `node shared/AtechSync/sync.test.js`, `node shared/AtechSync/startup.test.js`. Expected: pass.
- [ ] **Step 6: Commit** `feat(sync): Bluetooth LE link on the NimBLE host the demos run; the mains count connections`.

---

### Task 6: Registry, planner, deployment, simulator, dashboard (Phase orchestration)

**Files:**
- Modify: `builder/lib/transports.js` (`ble`), `builder/lib/workspace.js` (`FIRMWARE_TRANSPORTS.ble = 'ble'`), `builder/prompts/planner.md` (no "no Bluetooth" sentence; connection ids listed), `builder/lib/planner.js` (`maxBoards` rule), `builder/lib/group-deploy.js` (`syncStatus` link facts `{kind, ip, channel, connections, mtu}`), `builder/lib/fake-sync.js` (`kind: 'ble'` status `link: {kind, connections, mtu: 247}`), `builder/lib/fake-device.js` (marker comment), `builder/test/group-fixture.js` (transport -> firmware id through `firmwareIdFor`), `web-shared/atech-projects.js` (link facts print every numeric fact), `builder/lib/hardware-status.js` (none)
- Test: `builder/test/transports.test.js`, `planner.test.js`, `group-deploy.test.js`, `server.test.js`, `dashboard-projects.test.js`, `workspace.test.js`

**Interfaces:**
- Produces: `TRANSPORTS.ble = {id: 'ble', name: 'Bluetooth LE', firmwareId: 'ble', requiresWifi: false, maxBoards: 3, pairing: 'discovery', summary, requirements: ['boards within Bluetooth range of each other (same room, about 10 m)', 'at most three boards (the Bluetooth host keeps three connections, one of them the dashboard)', 'no router or network needed'], whenToUse}`; `validateManifest` rule `boards`: `"<name> connects at most <n> boards; the plan has <m>"`.
- Produces: `syncStatus().link = {kind, ip, channel, connections, mtu}` (numbers 0 when absent); panel link facts: `kind link`, `address`, `channel N`, `N connections`, `MTU N`.

- [ ] **Step 1: Tests (RED).** `transports.test.js`: ids `['esp-now', 'wifi-lan', 'ble']`, `ble.maxBoards === 3`, `firmwareIdFor('ble') === 'ble'`, the planner text names Bluetooth; `planner.test.js`: a `ble` manifest with 3 boards ok, with 4 refused by rule `boards` naming Bluetooth LE; `workspace.test.js`: `renderAppBuildHeader` with transport `ble` writes `ATECH_PROJECT_TRANSPORT "ble"`; `group-deploy.test.js`: `a Bluetooth LE project deploys, pairs by discovery and verifies with no network warning` (fixture `transport: 'ble'`, bus `kind: 'ble'`: `done.state 'succeeded'`, `done.warnings` empty, each board's `link.kind === 'ble'`, `link.connections >= 1`) and `a ble project refuses a board whose image runs the wifi link` (`jobTransport.right = 'wifi-lan'` refused with rebuild); `server.test.js`: `POST /api/projects/plan {prompt, transport: 'ble'}` with a fake plan whose connection is `ble` creates a project with `transport 'ble'`; `dashboard-projects.test.js`: the registry with three entries lists `Bluetooth LE`, choosing it sends `transport: 'ble'`, the hint names range and three boards, and the link facts for a verified `ble` group read `/ble link.*2 connections.*MTU 247/`.
- [ ] **Step 2: Run** `cd builder && node --test test/transports.test.js test/planner.test.js test/workspace.test.js test/group-deploy.test.js test/server.test.js test/dashboard-projects.test.js`. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same, then `npm test`, `node ../web-shared/atech-builder.test.js`, both `web/dashboard.test.js`. Expected: pass.
- [ ] **Step 5: Commit** `feat(builder,dashboard): Bluetooth LE in the transport registry, planner, deployment checks, simulator and panel`.

---

### Task 7: Harness link check, hardware procedures, SDK documentation and the three examples (Phase docs and acceptance)

**Files:**
- Modify: `shared/tools/two_board_harness.py` (`--link espnow|wifi|ble|any`, step `link-kind` after `network-profile`, report `link`), `shared/tools/two_board_harness_test.py`, `HARDWARE_ACCEPTANCE.md` (runs 8, 9; table), `BOARD_SYNC.md` (section 2b, status fields, file table, tests), `MULTI_BOARD_PROJECTS.md` (section 13, limits), `README.md`, `AI_FIRMWARE_BUILDER.md` (one line), `shared/AtechSync/wiring.test.js` (examples pinned), `.gitignore` (examples' `.pio/`)
- Create: `shared/AtechSync/README.md`, `shared/AtechSync/examples/EspNowPair/{platformio.ini,src/main.cpp}`, `WifiLanPair/...`, `BlePair/...`

**Interfaces:**
- Produces: harness report `report["link"] = {"requested": ..., "kind": {"A": ..., "B": ...}}`; `--link ble` fails the step when a board reports another kind.
- Produces: each example is a PlatformIO project on `esp32-s3-devkitc-1`, `lib_extra_dirs = ../../..`, `board_build.partitions = default_16MB.csv`, one `src/main.cpp` that starts the core (`coreBegin`, LED pin 48, BOOT pin 0), the transport's prerequisite (`AtechWifiLan` with `-DEXAMPLE_WIFI_SSID`/`-DEXAMPLE_WIFI_PASS` for Wi-Fi LAN, `BLEDevice::init` + a server for Bluetooth LE, nothing for ESP-NOW) and `AtechSync` with `transport` set, serial pairing by code, one shared boolean `example.power` toggled by BOOT and shown on the LED through `atech::sync` in `loop()`.

- [ ] **Step 1: Tests (RED).** Harness tests: `link_ble_passes_when_both_boards_report_the_ble_link`, `link_ble_fails_naming_the_board_on_another_kind`, `link_any_records_the_kinds`; `main` wires `--link`. `wiring.test.js`: the three example mains exist, include `AtechSync.h`, set `syncConfig.transport` to `"espnow"`, `"wifi"`, `"ble"` respectively, and the Bluetooth one passes a server; `shared/AtechSync/README.md` names the three links and `SyncLink`.
- [ ] **Step 2: Run** `python3 -I shared/tools/two_board_harness_test.py` and `node shared/AtechSync/wiring.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the harness option and step, the docs, the README, the examples.
- [ ] **Step 4: Compile** the three examples: `pio run -d shared/AtechSync/examples/EspNowPair`, `.../WifiLanPair`, `.../BlePair`. Expected: SUCCESS each.
- [ ] **Step 5: Run** the harness tests, the wiring test, `node shared/AtechSync/sync.test.js`, `cd builder && npm test`, `node --test deploy/*.test.js`, `cd vercel-frontend && npm test`, both demos' `pio run` (demo1 base+ai, demo2 ai). Expected: everything green; record the matrix in the ledger.
- [ ] **Step 6: Commit** `docs(sync): SDK README, three example applications, Bluetooth hardware procedures, harness link check`.
