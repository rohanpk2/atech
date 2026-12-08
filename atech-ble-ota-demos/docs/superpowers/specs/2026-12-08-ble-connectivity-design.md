# Atech V5: Bluetooth LE board-to-board connectivity (design)

Date: 2026-12-08. Builds on the multi-protocol connectivity milestone merged as 981a17e (ESP-NOW and
Wi-Fi LAN on the `SyncLink` abstraction). Owner's brief reproduced in section 1. Everything the brief
leaves open is decided here and marked "(decision)"; those decisions are the builder's, not the owner's.
No board was attached while this was designed or built: every hardware result stays pending (section 11).

## 1. The brief (verbatim intent)

Our final priority for this milestone is Bluetooth LE board-to-board connectivity. Defer Matter and
ESP-WIFI-MESH entirely. We already have ESP-NOW and Wi-Fi LAN implemented through the reusable AtechSync
C++ connectivity architecture. Implement Bluetooth LE as the third supported transport using the
existing SyncLink abstraction. Reuse SyncEngine, SyncSession, PeerDirectory, ProjectDiscovery,
FrameSealer, project membership, communication contracts, project planning, firmware generation and
group deployment.

Focus on: two-board BLE central/peripheral communication; automatic authenticated discovery and
pairing; bidirectional state and event synchronization; MTU-aware packet fragmentation and reassembly;
reliable message delivery and automatic reconnection; bounded queues and memory consumption; BLE
coexistence with existing identity and Wi-Fi provisioning services; OTA compatibility; transport
selection through the existing planner and dashboard; comprehensive transport conformance tests;
physical hardware acceptance procedures; C++ library documentation and working example applications for
all three protocols.

Audit the existing BLE stack before implementing. Reuse the existing Bluetooth host and avoid
conflicting radio initialization. Resolve outstanding shared-session reliability and security issues.
Keep generated application code transport-independent. Do not rebuild existing infrastructure,
implement Matter or Mesh, or perform an unnecessary ESP-IDF migration.

The final deliverable is a reusable C++ multi-board connectivity SDK supporting ESP-NOW, Wi-Fi and
Bluetooth LE, integrated into our prompt-driven firmware generation and deployment platform. Perform a
full independent code review and regression test pass. Clearly distinguish software verification from
physical hardware verification.

## 2. Audit of the existing Bluetooth stack

Read before anything was designed; file references are to `atech-ble-ota-demos/`.

- **Host.** The Arduino-ESP32 core 3.3.x BLE library over the **NimBLE** host: the precompiled
  `framework-arduinoespressif32-esp32s3-libs/sdkconfig` has `CONFIG_BT_NIMBLE_ENABLED=y`, all four GAP
  roles (`ROLE_CENTRAL`, `ROLE_PERIPHERAL`, `ROLE_BROADCASTER`, `ROLE_OBSERVER`),
  `CONFIG_BT_NIMBLE_MAX_CONNECTIONS=3`, `CONFIG_BT_CTRL_BLE_MAX_ACT=6` (connections plus one advertising
  and one scanning activity), `CONFIG_BT_NIMBLE_ATT_PREFERRED_MTU=256`, `MSYS_1_BLOCK_COUNT=12` (twelve
  256-byte mbufs for outgoing ATT traffic), the host task pinned to core 0, coexistence with Wi-Fi on.
  The mains already carry `#if defined(CONFIG_NIMBLE_ENABLED)` branches. Nothing in the repo acts as a
  central: no `BLEClient`, no `BLEScan`.
- **One server, four services, owned by the mains.** `BLEDevice::init` + `createServer` in
  `demo1-custom-gatt/src/main.cpp:475` and `demo2-bleota-library/src/main.cpp:235`; demo1 sets
  `BLEDevice::setMTU(247)`, demo2 does not. Services: the demo's own OTA or command service
  (`a7ec0001`, demo2 the gb88 library when `ATECH_BLE_OTA_DEMO`), the identity service
  (`AtechCore.cpp:378 coreAttachBle`), the provisioning service `a7ec0200` (`AtechBleProv.cpp`), the sync
  status service `a7ec0300` (`AtechSync.cpp:1051`). The mains own `BLEServerCallbacks` (one object per
  server) and advertising; `BLEDevice::setCustomGapHandler` is free and is invoked for every GAP event
  after the server, client, scan and advertising handlers (`BLEDevice.cpp:1459`).
- **Single-connection assumptions in the mains.** `deviceConnected` (demo1) and `connected` (demo2)
  flip on any connect and any disconnect (`main.cpp:273-286`, `:210-219`), re-advertising runs when the
  flag falls, and demo1 resets its OTA input queue on any disconnect. With a second connection (a peer
  board) the flags conflate the phone and the board: a peer disconnect would re-advertise while the
  phone is still connected (harmless) and, in a lab build with `ATECH_BLE_OTA_DEMO=1`, would abort a
  phone's Bluetooth OTA. Fix: the flags follow `server->getConnectedCount()`.
- **Advertising stops when a central connects to us.** NimBLE's server handler restarts advertising
  only after a failed connection or, when `advertiseOnDisconnect` is set (it is not), after a disconnect
  (`BLEServer.cpp:794-862`). The mains restart it on disconnect. So after a peer board connects to this
  board, the dashboard phone could not find it until the next disconnect unless the link restarts
  advertising; NimBLE and the S3 controller allow advertising while connected.
- **Advertisement budget.** Demo1's advertisement holds flags (3 bytes) and the 128-bit OTA service UUID
  (18 bytes), the name travels in the scan response; 10 bytes remain, enough for one manufacturer-data
  field of 2 + 6 bytes. The dashboards find boards by `namePrefix` (`web/app.js:437`, `:442`), never by
  the advertised service, so adding manufacturer data changes nothing for them.
- **Notifications are per subscriber under NimBLE** (`BLECharacteristic::notify` iterates
  `m_subscribedVec`): the status and provisioning notifications reach only clients that subscribed, so a
  peer board connected as a central never receives them. Per-connection delivery of the link's own
  frames needs the host call `ble_gatts_notify_custom(conn, handle, mbuf)`; the Arduino `notify()` has no
  connection argument.
- **Threading.** NimBLE callbacks (`onWrite`, `onSubscribe`, scan `onResult`, notify callbacks) run on
  the NimBLE host task; `BLEClient::connect` (`BLEClient.cpp:922`, waits up to `m_connectTimeout`, 30 s by
  default), service and characteristic discovery, and `subscribe` (a CCCD write with response) block the
  calling task. `writeValue(data, len, false)` is `ble_gattc_write_no_rsp_flat`, non-blocking, and fails
  with `BLE_HS_ENOMEM` when the twelve mbufs are in use. The sync wrapper services its link under the
  engine lock on the main loop (`AtechSync.cpp:923`), where nothing may block for seconds.
- **Provisioning and identity.** `AtechBleProv` keeps one session key "replaced by every hello"
  (`AtechBleProv.cpp:195`); it never looks at connection handles, so a second connection that never
  writes `a7ec0202` cannot disturb it. The identity control characteristic accepts 20-byte packets from
  any writer, as before. The owner grant and the BOOT lock are untouched.
- **OTA.** All three Wi-Fi OTA paths pause the engine (`otaBusy`) and the mains stop advertising during
  a Wi-Fi transfer so the radio favours Wi-Fi; a Bluetooth OTA (lab builds) runs on the same server and
  would share the host with a peer connection.
- **Addresses.** `CONFIG_ESP32S3_UNIVERSAL_MAC_ADDRESSES=2`: the Bluetooth address is the base MAC plus
  one, not the station MAC the roster and `ATECH-TARGET` use. The link therefore carries the sync address
  (station MAC) itself and never derives it from the Bluetooth address.
- **Outstanding shared-session issues** (from the V4 review): the receiving board's own reboot empties
  its replay tracker, so a recorded frame can be accepted once after it boots; a relayed authentic
  datagram (an attacker re-sending a member's fresh datagram from its own address) confirms the
  attacker's address as that member's UDP endpoint until the member's next frame; the Wi-Fi rule's
  message for an unprobed board, the approved-manifest route ignoring a transport preference, the
  benchmark's "received" naming, the "rebuild the revision" wording, and the stale-lock contention
  giving up before a crashed taker's guard expires.

## 3. Phase 0: outstanding shared-session reliability and security

Each change gets its failing test first.

- **Replay marks survive the receiver's reboot (decision).** `SyncSession` exports and imports its
  per-sender salt marks (`exportMarks`/`importMarks`, a blob of `count:u8` then per sender `mac[6]
  markCount:u8 next:u8` and per mark `salt[4] counter:u64`; at most 6 senders, 409 bytes) and reports
  `marksDirty()`. `SyncPersistence` stores it under the NVS key `ivmarks`: staged when dirty and either an
  Event frame was accepted at least 10 s ago (events are the one frame kind not protected by versions;
  revised from 2 s after the review: an application emitting an event every second would have written
  NVS every 2 s for the life of the board, wearing the partition that also holds the Wi-Fi credentials)
  or 30 s passed since the last stage; loaded at boot before the link starts. A corrupt blob is ignored.
  Residual window, documented: an event received in the 10 s before a power loss can be replayed once
  after the reboot; state frames carry versions and a replayed one is stale. NVS wear: at most one
  write per 10 s under a constant event stream, one per 30 s otherwise.
- **A member's UDP endpoint changes only after the old one falls silent (decision).** An authenticated
  frame from an address other than the confirmed endpoint makes that address the endpoint's
  *challenger*; while a challenger exists every unicast goes to both the confirmed endpoint and the
  challenger (`dualSends` counter); the challenger is promoted only when no authenticated frame has come
  from the confirmed endpoint for `ENDPOINT_SILENCE_MS` (6000). A relay attacker who cannot suppress the
  member's own datagrams never wins; a real address change loses no frame at all, because the new
  address is served from its first authenticated frame. The own-address change rule of V4 (forget every
  endpoint) stays.
- **Deferred minors resolved.** The Wi-Fi LAN rule says "has not reported its network yet; find it in
  step 1" for a board without any identity; the approved-manifest branch of `POST /api/projects/plan`
  validates against `body.transport`; the harness records `finalSeq` (not "received") for the delivery
  benchmark; the orchestrator's refusals say "create a new revision" where rebuilding cannot help; the
  lock contention loop keeps waiting while a takeover guard younger than `LOCK_TAKEOVER_GUARD_MS` exists.
  Left deferred with a ruling: binding a compiler's start time into the lock (no portable process start
  time in Node), the relayed-frame note in the V4 spec (superseded by the challenger rule above).

## 4. The Bluetooth LE link

### 4.1 Shape (decision)

Two layers, as for the Wi-Fi link: a portable `BleLink` (`shared/AtechSync/src/BleLink.h/.cpp`, a
`SyncLink`) above a `BleMedium` interface (`BleMedium.h`), and the ESP32 `EspBleLink`
(`EspBleLink.h/.cpp`) that binds `BleLink` to an `EspBleMedium` built on the Arduino NimBLE library. The
host tests run `BleLink` over a fake medium (`test/host/fake_ble.h`); the board runs the same `BleLink`
over NimBLE. Transport id `ble`, firmware id `ble`, `ATECH-TRANSPORT:ble`, `link.kind` `ble`.

`BleMedium` is a connection-oriented chunk carrier and nothing more:

- `begin(syncAddress)` publishes the board's sync address (the station MAC) in the advertisement and
  starts the GATT service; `setScanning(on)`; `connect(bleAddress, type)` (asynchronous: a `Connected` or
  `ConnectFailed` event follows); `disconnect(conn)`; `sendChunk(conn, data, len)` (false when the medium
  is busy: the caller keeps the chunk); `poll(event)` hands over the next queued event on the caller's
  task: `Advert{bleAddress, type, syncAddress, rssi}`, `Connected{conn, central, mtu}`, `Mtu{conn, mtu}`,
  `Chunk{conn, data}`, `Disconnected{conn}`, `ConnectFailed{bleAddress}`, `SendFailed{conn}`.

`BleLink` owns everything a reasonable transport must do and the medium must not:

- **Addressing.** Peers are sync addresses (6 bytes, the station MAC, as every other link). A
  connection learns its peer's sync address from an IDENT control chunk both sides send first; that
  claim is unauthenticated (a candidate) until the session reports `noteAuthenticated(from)` for a frame
  that arrived over that connection, which confirms the connection for that address. Frames to an
  address go to its confirmed connection, else to the connection claiming it; the broadcast address goes
  to every connection that has identified itself (DISCOVER reaches every connected member). A frame with
  no connection to carry it is refused (`send` false): the engine retries, as it does for ESP-NOW.
- **Fragmentation.** Every frame travels as chunks of `mtu - 3 - 2` bytes (at most 244): a 2-byte chunk
  header `seq` (per connection and direction, wrapping) and `flags|index` (`0x80` first, `0x40` last,
  `0x20` control, low five bits the chunk index, so a frame of 250 bytes needs 14 chunks at the minimum
  MTU of 23 and 2 at 247). Reassembly per connection into one `MAX_FRAME` buffer: a first chunk starts a
  frame (abandoning a partial one, `incomplete` counter), a continuation must carry the current `seq` and
  the expected index or the frame is dropped (`badChunk`), a repeated chunk (same `seq`, previous index)
  is ignored, a partial frame older than 2 s is abandoned, the last chunk delivers the frame to the sink.
  The control chunk IDENT: `0x01 version:u8 syncAddress[6] projectTag[4]`.
- **Project tag (decision).** `setProject(tag, members)`: the tag is the first 4 bytes of
  HMAC-SHA256(groupKey, "atech-ble-tag"), computed by the wrapper, zero on a stock image. It is a
  filter, not an authority: a connection whose IDENT carries a different non-zero tag is dropped at once
  and its address backed off for 5 minutes (`strangers` counter); membership itself is still decided by
  the session's seal, as on every link. The tag reveals nothing about the key and can be copied, which
  only buys the copier a connection that never authenticates.
- **Roles and initiation.** Both boards advertise and scan. A board initiates a connection to an
  advertiser whose sync address it wants (the engine's `addPeer`, so a manual pairing code or a stored
  peer works with the requester as the central) or, on a project image, to any Atech advertiser while it
  has fewer confirmed members than `members - 1`, provided its own address is the lower of the two (the
  lower address is the central, the same rule discovery uses for who requests the pairing). When both
  sides want each other the higher address waits 3 s before initiating. If two connections to one peer
  exist, the one where the lower address is the central is kept and the other dropped.
- **Bounds.** 6 connection slots (the board's host allows 3), 8 candidates from scanning, a per-connection
  transmit ring of 4 frames (a fifth is refused: `send` false, the engine retries), one reassembly buffer
  per connection, chunk pacing of at most 8 chunks per `service()` per connection. Everything is static
  storage inside the link object; nothing allocates after `begin`.
- **Reconnection.** A wanted peer whose connection drops is reconnected from scanning with a backoff of
  1, 2, 4, 8, 16 and then 30 s between attempts (`reconnects`, `connectFailures` counters); the
  peripheral side keeps advertising. A connection that identified but never authenticated within 15 s is
  dropped and its address backed off 60 s; one that never identified within 5 s is dropped.
- **Service and sends.** `service()` drains the medium's events, runs the timers and policies, and pushes
  chunks to the medium; a `SendFailed` or a dropped connection reports `onSendResult(to, false)` for the
  frames it carried, so the engine retries sooner. `onLinkChanged` fires when a confirmed connection
  comes up (the engine re-announces at once).
- **Diagnostics.** `{"kind":"ble","connections":n,"central":c,"peripheral":p,"scanning":bool,"mtu":m,
  "reconnects":..,"connectFailures":..,"chunksTx":..,"chunksRx":..,"badChunk":..,"incomplete":..,
  "busy":..,"strangers":..}`; `LinkStatus.channel` is 0 and `networkConnected` false.

### 4.2 The ESP32 medium on NimBLE (decision)

- **Reuses the demo's server.** `EspBleLink(BLEServer *server, bool (*otaBusy)(), const char
  *advertisedService)`: the medium creates the sync-link service `a7ec0400-2e47-4dd2-82a4-9c2cf6eaa001`
  on that server with `a7ec0401` (write without response, the central's chunks in) and `a7ec0402`
  (notify, the chunks out), and sets the local preferred MTU to 247. The NimBLE port of
  `BLEAdvertising` has no manufacturer-data setter; `setAdvertisementData` replaces the whole payload
  and, once used, the library builds neither the advertisement nor the scan response. The medium
  therefore composes both: the advertisement (flags, the demo's advertised 128-bit service UUID handed
  in by the main, the manufacturer data `FF FF` + sync address: 3 + 18 + 10 = 31 bytes) and the scan
  response (the complete device name), set before advertising starts or around a stop/start when it
  already runs. It never calls `BLEDevice::init`, never replaces the server callbacks, never changes
  the name or the services the dashboards use; the main passes its advertised service through
  `AtechSyncConfig.bleAdvertisedService`.
- **Event-driven, no task, nothing blocks.** The Arduino `BLEClient::connect` waits up to a fixed 30 s
  in this port and `getService`/`subscribe` block too, so the central side does not use them: it calls
  the NimBLE host directly, and every call is asynchronous. Scanning is `ble_gap_disc` with the
  medium's own callback (results parsed with `ble_hs_adv_parse_fields`, those whose manufacturer data is
  `FF FF` + 6 bytes become `Advert` events); connecting is `ble_gap_connect` with an 8 s duration and a
  15 to 30 ms interval (the peripheral's own update request, 7.5 to 22.5 ms from the mains, is accepted
  as it is for the phone), its events routed to the medium's callback for that connection; then
  `ble_gattc_disc_svc_by_uuid`, `ble_gattc_disc_all_chrs`, `ble_gattc_disc_all_dscs` (the CCCD) and a
  `ble_gattc_write_flat` of `01 00` to it, each step continued from its completion callback through the
  event queue; `ble_gattc_exchange_mtu` reports the MTU. Chunks go out with `ble_gattc_write_no_rsp_flat`
  (central) or `ble_gatts_notify_custom` on the sync service's notify characteristic (peripheral), both
  non-blocking, both called from the sync task inside `service()`; a `BLE_HS_ENOMEM` (the twelve mbufs
  in use) is "busy" and the chunk is retried on the next `service()`; `BLE_HS_ENOTCONN` is a
  `Disconnected`. Every host-task callback (`onWrite`, `onSubscribe`, the GAP and GATT procedure
  callbacks, `BLE_GAP_EVENT_NOTIFY_RX`) only copies into the event queue (16 entries), exactly as the
  ESP-NOW callbacks do; the sync task's `service()` drains that queue under the engine lock.
- **Peripheral-side peers are the connections that touch the sync service.** A central that subscribes
  to `a7ec0402` or writes `a7ec0401` becomes a `Connected{central:false}` event; the dashboard phone,
  which never touches the service, stays invisible to the link, so it is never identified, timed out or
  disconnected by it. The NimBLE port stores `BLEDevice::setCustomGapHandler` but never invokes it, so
  disconnects are learned three ways, each sufficient: a subscription ending (`onSubscribe` with value
  0, which NimBLE raises on termination), a notify returning `BLE_HS_ENOTCONN`, and a liveness check of
  every known connection handle with `ble_gap_conn_find` once a second from `service()`. After a peer
  board attaches as a central, the medium restarts advertising unless an OTA transfer is running or the
  host's three connections are in use, so the phone can still connect. (Revised after the review: the
  medium restores advertising once a second whenever the host allows it, not only when a peer attaches,
  since a phone that came and went while a peer connection was held would otherwise leave the board
  invisible; a central connection that ends before its setup completes, or gets no event within 13 s, is
  reported as a failed connect so the connect slot and the scan are never wedged; setup, subscribe and
  disconnect events travel on their own queue ahead of chunks and adverts, which are rate-limited per
  address.)
- **Central side bounds and the radio trade-off (decision).** One connect attempt at a time, and only
  towards an advertiser heard in the last 3 s; scanning is stopped (`ble_gap_disc_cancel`) before
  `ble_gap_connect` and resumed afterwards while the link still asks for it; a scan runs only while the
  link asks (`setScanning`), at a 15 percent duty (200 ms interval, 30 ms window, active), and never
  while an OTA transfer is running; the own address type is public, as the demos advertise. Wi-Fi
  health wins the trade-off: the backend must keep reaching the boards (deployment, cloud poll, LAN)
  while the link runs, so the link never scans continuously and keeps the connection interval at or
  above 15 ms on its side; the engine's `RETRY_BASE_MS` of 150 ms stays, since a frame and its
  acknowledgment cross within two connection intervals. The intervals are the first thing run 9 tunes
  on hardware.
- **OTA and provisioning coexistence.** While `otaBusy()` the medium neither scans nor initiates and
  the engine is paused (acknowledgments only), connections stay up; a Bluetooth OTA in a lab build shares
  the host with the peer connection. The provisioning service and the identity service are not touched;
  the mains' connection flags follow `getConnectedCount()` so a peer board's connect or disconnect does
  not look like the phone's.
- **Memory.** Static: 6 × (4 × 250) transmit rings, 6 × 250 reassembly buffers, candidates and counters,
  about 8 KB inside the link object; one event queue of 16 × 256 bytes; no client objects on the heap.
  The free heap and minimum heap stay in the status for the benchmark.

### 4.3 Selection

`AtechSyncConfig.transport == "ble"` makes the wrapper construct `EspBleLink(config.server,
config.otaBusy)` and `setProject(tag, members)` from the membership; without a server the wrapper refuses
to start (`lastError` "the Bluetooth link needs the demo's GATT server"). `espnow` and `wifi` are
unchanged; a stock image stays on ESP-NOW. The image prints `[sync] link ble ATECH-TRANSPORT:ble`.

## 5. Orchestration

- **Registry.** `builder/lib/transports.js` gains `ble` (`Bluetooth LE`, firmware id `ble`,
  `requiresWifi: false`, `maxBoards: 3` (decision: with three boards every board holds two peer
  connections and the NimBLE host's third slot stays free for the dashboard phone; the link never
  initiates beyond `members - 1` peers, and a duplicate connection that finds no free slot fails and
  backs off; the brief's acceptance target is two boards, three are host-tested only),
  `pairing: 'discovery'`; requirements: boards within Bluetooth range, at most three
  boards, no router; when to use: the request says Bluetooth, or the Wi-Fi radio must stay free).
  `workspace.js FIRMWARE_TRANSPORTS` adds `'ble': 'ble'` (pinned to the registry by the existing test).
- **Planner.** The prompt's "no Bluetooth link between boards" goes; `{{TRANSPORTS}}` lists the three; a
  manifest with more boards than the transport's `maxBoards` is refused by `validateManifest`
  ("Bluetooth LE connects at most 3 boards"), as is a chosen transport the request contradicts (unchanged
  rule). `llm-common`'s enum already has `ble`.
- **Projects, builds, deployment.** No format change: `transport: 'ble'` flows through revisions,
  `buildSecrets` and `ATECH_PROJECT_TRANSPORT "ble"`. The group deployment's network rule has nothing to
  check for `ble` (no warnings), the link-kind check expects `ble`, and the roster, event and propagation
  checks are unchanged. The fake sync bus accepts `kind: 'ble'` (a label, as the others) and the fake
  device adopts `ATECH-TRANSPORT:ble`; the simulated status reports `link: {kind: 'ble', connections,
  mtu}`.
- **Dashboard.** The transport choice comes from the registry (nothing to add); the link facts under
  the verification badge print whatever numeric facts the link reports (connections, mtu, channel,
  address) instead of only address and channel; the group's `syncStatus` passes those facts through.

## 6. Tests

- **Host C++.** `ble_link_test.cpp`: chunk header encode/decode, single-chunk and 14-chunk frames at MTU
  23, a continuation with the wrong sequence dropped and counted, a repeated chunk ignored, a partial
  frame abandoned after 2 s, IDENT binds a candidate and `noteAuthenticated` confirms it, a frame to an
  unconnected address refused, broadcast reaches every identified connection, the transmit ring refuses
  the fifth frame, the lower address initiates and a duplicate pair of connections resolves to one, a
  stranger's tag is dropped and backed off, an unidentified connection is dropped after 5 s, a dropped
  wanted peer is reconnected with backoff, and two complete stacks pair by discovery over the fake
  medium at MTU 247 and at MTU 23. `conformance_ble_test.cpp` runs the shared suite on a `BleFixture`
  over the fake medium (loss, duplication and reordering applied to chunks; partition drops the
  connection and the adverts; `changeAddressOfB` rotates B's Bluetooth address, so A reconnects through
  the advertisement's sync address; `failSends` makes the medium refuse chunks). The suite's stranger
  scenario accepts a refusal at the link or at the session: `CHECK(discoverRejected >= 1 ||
  f.strangersRefused() >= 1)`, the loopback and UDP fixtures reporting 0.
- **Backend.** Registry and planner tests for `ble` and `maxBoards`; an end-to-end natural-language
  Bluetooth project through plan, build (fake pio), assignment, group deployment and verification with
  two simulated boards on a `ble` bus; the fake device's marker; the dashboard jsdom test choosing
  Bluetooth LE and reading `connections` in the link facts. Phase 0 tests: the relay attacker and the
  silent-endpoint promotion in `udp_link_test`, the persisted marks in `transport_test` and
  `support_test`, the unprobed-board message, the approved-manifest preference, the lock guard wait.
- **Structure.** `wiring.test.js` pins `EspBleLink.cpp`: the service UUID `a7ec0400`, the NimBLE guard
  (`#if !defined(CONFIG_NIMBLE_ENABLED) #error`), callbacks that only `xQueueSend`, the task creation,
  `ble_gatts_notify_custom`, `ble_gattc_write_no_rsp_flat`, no `BLEDevice::init`, no `setCallbacks(` on the
  server; library version 1.4.0.
- **Compilation.** Both demos (`demo1 base+ai`, `demo2 ai`) and the three example applications.

## 7. Hardware acceptance (procedures only; nothing ran)

`HARDWARE_ACCEPTANCE.md` gains run 8 (generated Bluetooth LE application: the definition-of-done prompt
with Bluetooth LE chosen; pass when the plan's connection is `ble`, the group deployment succeeds with
`link.kind` `ble` on both boards, the consoles show `[sync] link ble`, the harness with `--link ble
--run-label ble` passes, and BOOT on A toggles B's LED) and run 9 (Bluetooth LE under disconnection,
phone coexistence and OTA: walk one board out of range and back and confirm reconnection in `reconnects`;
connect the dashboard phone to each board while paired and confirm identity, provisioning status and the
sync status still answer; `--ota-build --run-label ble-ota`; `--bench --run-label ble-bench`). The
harness gains `--link espnow|wifi|ble|any`, asserted from `sync status` `link.kind` on both boards and
recorded in the report; the results table lists runs 8 and 9 as pending.

## 8. SDK documentation and examples

"Reusable SDK" (decision, the brief does not say): reusable across the Atech demos, generated
applications and new sketches built on the `shared/` tree, that is `AtechCore` (identity, app task,
idle hook), `AtechWifiLan` (the station the ESP-NOW and Wi-Fi links read) and `AtechSync` together; not
a core-free library for third-party firmware. The examples therefore start the core. Decoupling the
idle hook and the station owner is listed as the next step, not built.

- `shared/AtechSync/README.md`: what the library is, the layers (engine, session, discovery, links), the
  `SyncLink` contract and how to add a link, the three links with their requirements and limits, the
  application API, the status JSON, the tests, and a pointer to the hardware procedures. `BOARD_SYNC.md`
  gains section 2b (the Bluetooth LE link) and the status fields; `MULTI_BOARD_PROJECTS.md` section 13
  lists the third transport and the three-board limit; the V4 spec's relayed-frame note is superseded.
- `shared/AtechSync/examples/EspNowPair`, `WifiLanPair`, `BlePair`: each a PlatformIO project
  (`platformio.ini` with `lib_extra_dirs = ../../..`, `src/main.cpp` of about a hundred lines) that starts
  the core, the chosen link's prerequisites (nothing, the station with credentials from build flags, or
  the Bluetooth server) and `AtechSync` with that transport, and keeps one shared boolean toggled by BOOT
  and shown on the LED, pairing by serial code. They compile in the regression pass; they are not flashed.

## 9. Mains and generated code

Both mains: the connection flags follow `getConnectedCount()`, demo2 sets the preferred MTU like demo1,
and `TRANSPORT_MARKER`'s comment names the third kind. Generated code is untouched: `AtechSyncApp.h` has
no transport in it, the generation prompt names the transport only in prose, and the application never
calls anything Bluetooth.

## 10. Out of scope

Matter, ESP-WIFI-MESH, BLE security (bonding, encryption of the connection: the frames are sealed by
the session), more than three boards over Bluetooth, Bluetooth between a board and a phone as a sync
transport, relaying between transports, Bluedroid (the link refuses to compile on it with a clear
message), extended advertising.

## 11. Hardware status

No ESP32-S3 board was attached during this milestone. Everything in sections 4 to 6 is verified on the
host (C++ tests, Node tests, jsdom) and by compiling both demos and the examples; nothing in section 7
has run. The first Bluetooth hardware session should watch the connect sequence timing, the negotiated
MTU, the advertising restart after a peer attaches, and the free heap with three connections.
