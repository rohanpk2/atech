# Atech V4: multi-protocol connectivity (design)

Date: 2026-12-08. Builds on the multi-board orchestration milestone merged as 7fa7f68. Owner's brief:
"Atech V4 — Multi-Protocol Connectivity", six phases, reproduced in section 1. Everything the brief
leaves open is decided here and marked "(decision)"; those decisions are the builder's, not the owner's.

## 1. The brief (verbatim intent)

Phase 0 release readiness: review the merged branch for correctness and integration risks; verify that
project creation uses the exact approved plan manifest; automatic and assisted pairing enforce project
membership; project identity, role and physical board identity cannot be impersonated; replay
protection holds across reboots and session transitions; project keys never reach logs, APIs or
generated-code prompts; event-only projects receive meaningful verification; connectivity and
application verification are reported separately; workspace locks are never reclaimed while an active
compiler owns the workspace; partial deployments recover safely and incompatible revisions cannot
communicate. Failing regression tests before fixing confirmed defects. Preserve all existing
functionality.

Phase 1 hardware acceptance: HARDWARE_ACCEPTANCE.md and the two-board harness; validate stock and
generated ESP-NOW firmware on two physical ESP32-S3 boards when available; add benchmark support for
delivery rate, latency distributions, reconnection time, memory consumption, power cycling and OTA
coexistence; never mark simulated results as hardware results.

Phase 2 Wi-Fi transport adapter: `WifiLink` on the existing `SyncLink` abstraction, reusing
SyncEngine, SyncSession, SyncFrame, FrameSealer, PeerDirectory and project membership; direct
local-network communication, initially UDP; initialization and shutdown, authenticated peer
discovery, logical peer identity to IP endpoint mapping, dynamic IP changes, project membership
isolation, automatic pairing, bidirectional state sync, event delivery, reconnection after network
loss, bounded queues and resource usage, runtime diagnostics, OTA coexistence; `WifiLink` never owns
Wi-Fi mode and never interferes with AtechWifiLan, provisioning or OTA.

Phase 3 protocol-aware orchestration: a transport capability registry shared by planner, firmware
generation, deployment validation and dashboard; manifests and immutable revisions declare the
transport; both role images use the same compatible transport configuration; ESP-NOW and Wi-Fi LAN in
the planner; unsupported configurations rejected explicitly; existing ESP-NOW projects and single-board
applications preserved.

Phase 4 dashboard: extend the project panel with protocol selection, protocol requirements, connection
diagnostics and hardware verification status; no redesign of unrelated components.

Phase 5 testing: a common transport conformance suite against both EspNowLink and WifiLink covering
packet loss, duplication, reordering, disconnection, reconnection, invalid membership, incompatible
revisions, network changes, retries and state reconciliation; end-to-end tests for a natural-language
Wi-Fi project through generation, compilation, deployment and verification; both demo firmware
profiles compile; all previous regression tests preserved. No BLE, Matter or ESP-WIFI-MESH.

Return: exact modified files, architectural decisions, test results, hardware results, remaining
limitations, next protocol integration points.

## 2. Phase 0: release readiness, finding by finding

Each item names the check, the verdict from reading the merged code, and the change (with its
regression test written first). Items marked "no defect" get a pinning test only.

| # | Brief item | Verdict | Change |
| --- | --- | --- | --- |
| 0.1 | Creation uses the approved manifest | **Defect.** The panel's Create posts `{prompt}` again, so a second model call plans a second manifest; the previewed one is not what gets built. | `POST /api/projects/plan` accepts `{manifest, prompt}`: the manifest is validated (`validateManifest`) and used verbatim, no model call; `{prompt}` alone keeps today's plan-then-create for API callers. The panel sends the previewed manifest. Test: a create with a manifest never calls `provider.plan` and `project.plan.manifest` deep-equals what was sent; a tampered manifest (bad connection) is refused. |
| 0.2 | Pairing enforces membership | **Gap.** Assisted pairing pairs the two assigned boards by manual code without checking that each reports this project and revision; simulated boards report no project at all, so the check could not be written. | The firmware embeds an `ATECH-PROJECT:<id>:<rev>:<role>` marker string (next to `ATECH-BUILD:`), the fake device reads it from the image it was flashed with and its sync node reports `project` like a real board. The orchestrator assists only when both boards report `project.id` and `rev` of the group; a board reporting another project or none fails connectivity with a message that names it. Test: group with fake boards; a board whose image lacks the marker is never assisted and the group fails naming the board. |
| 0.3 | Identity, role, board not impersonable | **Gap (role).** Board identity is bound by the OTA HMAC and `ATECH-TARGET`; project identity by the group key. A role claim in DISCOVER is authenticated by the group key but any member could claim any role. | Role images carry a roster `ATECH_PROJECT_ROSTER "left=A1B2C3D4E5F6;right=..."` (the boards assigned when the revision was built, which `ATECH-TARGET` already pins). Discovery rejects a DISCOVER whose role is in the roster under another address, or whose address is in the roster under another role (`rosterRejected` counter, no binding, no pairing); `pairKeyFor` refuses an address the roster excludes when the roster is complete. The group deployment requires the build's roster to equal the current assignments (else "rebuild", like the target binding). Tests: host (a member claiming the other's role is rejected and never paired), wiring (constants), backend (roster baked, mismatch refused). |
| 0.4 | Replay across reboots and session transitions | **Defect.** `acceptIv` accepts any frame whose salt differs from the last one as "a reboot", so a frame recorded under a previous boot's salt is accepted once the peer has rebooted, and the tracker flaps between salts. | Per sender, remember the current salt and the last 4 previous salts; a frame under a previous salt is a replay; a never-seen salt is a reboot. Re-pairing (new key, same sealer) keeps the counter sequence, which the tracker already handles. Test: record a frame, reboot the peer, replay the old-salt frame: dropped and counted; the live peer's frames still flow. (decision) The receiving board's own reboot empties its tracker, so for the first frames after its boot a recorded frame could be accepted once; persisting IV marks in NVS would cost a write per debounce interval for the life of the board, so this window is documented in section 8 and listed as the next hardening step, not built now. |
| 0.5 | Keys never in logs, APIs, prompts | **No defect found.** The group key is stripped from snapshots, absent from job records and `meta.json`, never printed by the firmware (wiring test), and the planner and generation prompts carry contract and roles only. | Pinning tests: every `system` and `messages` text the fake provider received during a role build and a plan never contains the group key, the roster is allowed; the backend log lines captured during a group deployment never contain it. |
| 0.6 | Event-only verification | **Gap.** An events-only contract skips the application check. | Firmware status gains `lastEvent: {name, payload, from, agoMs}` for the last remote event received (and `stats.eventsRx`); the fake sync node reports the same. The orchestrator's application check sends the first contract event from an emitting role (`op=event&name&payload=verify-<n>`) and polls the receiving role's `lastEvent`. A contract with keys and events runs both checks. Tests: group with an events-only contract passes with `events.ok`; a receiver that never sees the event fails the application check. |
| 0.7 | Connectivity and application reported separately | **Partial.** One `verification` object; the dashboard mixes them in one sentence. | `verification = {connectivity: {ok, boards, error, ms}, application: {ok, propagation, events, error}, assistedPairing, verifiedAt}`; `group.failure` names which of the two failed. Panel: two badges, "Connectivity" and "Application", each with its sentence. Old stored groups (no `application`) render from `propagation`. |
| 0.8 | Locks never reclaimed while a compiler owns the workspace | **Defect.** The lock names the backend pid; if the backend dies while `pio` still runs, the lock is stale (dead pid) and another process reclaims the directory under a live compiler. | The lock record gains `compilerPid` while the compile runs (runPio reports the child pid; the heartbeat writes it); `lockIsStale` is false while either pid is alive. Test: a lock whose owner pid is dead but whose `compilerPid` is a live child process is refused; once the child exits it is stale. |
| 0.9 | Partial deployments recover; incompatible revisions never communicate | **No defect found.** Retry, skip, interrupted recovery, `mixed`, and the firmware's incompatible-revision unpairing are tested. | Pinning test with the marker from 0.2: a rev-2 group that flashes A and fails on B leaves `mixed: true` and its verification fails naming "runs revision 1, not 2"; the retry completes it. |

All Phase 0 changes keep the wire format (a new counter, a new status field, a longer `app_build.h`),
the routes and the stock-image behaviour.

## 3. Phase 1: hardware acceptance and benchmarks

No board is attached while this is built; the acceptance runs stay `pending` and the harness is extended
so a hardware session has the benchmark numbers the brief asks for.

- `--bench` adds steps after `status-paired` (decision: before the burst, so the numbers describe an
  idle pair): `bench-delivery` (A sets `bench.seq` to 1..100 with 20 ms gaps; after settling B must
  hold 100; delivery rate = 1 minus A's `dropped` delta over 100; retries delta recorded),
  `bench-latency` (20 round trips: A sets `bench.ping` to a fresh value, B is polled with `sync get`
  every 20 ms; p50, p95 and max in ms, polling granularity stated in the report), `bench-memory`
  (both boards' `heap` and `minHeap` from the status, which the firmware now reports), and
  `bench-reconnect` (reset B three times; the time until A logs `-> connected` each time; min, median,
  max; skipped on native USB ports like `reboot-B`). "Power cycling" is these DTR/RTS resets; the
  report says so, a mains power cycle needs a hand (decision). OTA coexistence stays `--ota-build`
  and records its three timings.
- Report: `bench: {delivery: {sent, received, dropped, retries, rate}, latency: {samples, p50Ms, p95Ms, maxMs, pollMs}, memory: {A: {heap, minHeap}, B: ...}, reconnect: {samples, minMs, medianMs, maxMs}}`
  and a Markdown block. Scripted-board tests for every step, including a lossy pair.
- `HARDWARE_ACCEPTANCE.md` gains run 5 "benchmarks" (pending) and the Wi-Fi LAN runs (section 7).

## 4. Phase 2: the Wi-Fi link

### 4.1 Shape

```
UdpLink (portable, shared/AtechSync/src/UdpLink.h/.cpp)   implements SyncLink
   |-- DatagramSocket (interface)                         open(port) close() send(ip,port,bytes) receive() localIp() broadcastIp() up()
   |      |-- ArduinoDatagramSocket (ESP32, WiFiUDP)      shared/AtechSync/src/WifiLink.h/.cpp, with the station facts from AtechWifiLan
   |      |-- FakeDatagramNetwork (host tests)            test/host/fake_network.h: loss, duplication, reordering, partition, IP change
WifiLink = UdpLink + ArduinoDatagramSocket + AtechWifiLan station state
```

(decision) The portable core is what the conformance suite exercises; the ESP32 class adds only the
socket and the station facts. UDP port 47365 (decision).

### 4.2 Envelope and addressing

Every datagram is `A7 55 | version 01 | flags | srcMAC[6] | dstMAC[6] | frame...` where `frame` is the
unchanged sealed sync frame (header, IV, body, tag; at most 250 bytes). The envelope is not
authenticated; the frame is. The link keeps an endpoint table `MAC -> (ip, port, lastSeenMs)` of
`MAX_PEERS + 2` entries. (decision) An endpoint is learned or changed only from a frame the session
authenticated: the link remembers the datagram's source as the *candidate* endpoint for that MAC,
hands the frame to the sink, and promotes the candidate when the session calls the new optional
`SyncLink::noteAuthenticated(from)` (a non-pure virtual with an empty default, so LoopbackLink and
EspNowLink are untouched; SyncSession calls it after unseal and the replay guard, for engine frames
and DISCOVER alike). A spoofed envelope therefore never redirects a member's traffic. A frame to a
MAC with no confirmed endpoint, or one silent for 60 s, goes to the subnet broadcast address with the
destination MAC in the envelope, and so does a frame to `FF:FF:FF:FF:FF:FF` (DISCOVER). Receivers drop
datagrams whose `dstMAC` is neither theirs nor the broadcast address. Discovery, pairing, membership
isolation, incompatible revisions and the replay guard are therefore exactly the ESP-NOW ones: the
same DISCOVER bodies, the same derived keys, the same session.

### 4.3 Lifecycle

`begin` remembers the sink; `service` opens the socket once the station is up, drains at most 8
datagrams per call into the sink, reports `onLinkChanged` when the local IP changes or the station
comes back, closes the socket when the station is gone (`ready()` false, the engine marks peers
offline through its own timeouts) and re-opens on return; `send` is synchronous and reports
`onSendResult` at once (UDP has no delivery report; the engine's acks are the delivery signal);
`end` closes the socket. Nothing is queued inside the link beyond the socket's own buffer (bounded
by the driver); counters: `sent, received, broadcasts, badEnvelope, notForUs, endpointChanges,
sendFailures`. `maxFrame` 250. `LinkStatus.networkConnected` true, `channel` 0.

### 4.4 Coexistence

`WifiLink` reads `AtechWifiLan::isConnected()`, `ip()`, `stationMac()` and the netmask; it never calls
into mode, credentials, hotspot or hold. While `otaBusy()` or `lan->isTransferring()` it does not
send (the engine is paused anyway) and keeps receiving. The ESP-NOW radio hold is not requested when
the transport is Wi-Fi. A diagnostics string `{"kind":"wifi","ip":"...","port":47365,"endpoints":n,"broadcasts":n,...}`
comes from a new optional `SyncLink::diagnostics(char *out, size_t cap)` (default `{}`), surfaced as
`link` in the status JSON for both links (`{"kind":"espnow","channel":n}` for ESP-NOW).

### 4.5 Selection

`AtechSyncConfig.transport` (`"espnow"` default, `"wifi"`) from `ATECH_PROJECT_TRANSPORT` in
`app_build.h`; `AtechSync::begin` constructs `WifiLink` or `EspNowLink`. Stock images stay ESP-NOW.
Library version 1.3.0.

## 5. Phase 3: the transport registry

`builder/lib/transports.js` is the one description of what the platform can connect boards with:

```js
TRANSPORTS = {
  'esp-now':  {id, name: 'ESP-NOW', firmwareId: 'espnow', requiresWifi: false, maxBoards: 4, pairing: 'discovery',
               summary, requirements: ['boards within radio range', 'no router needed'], whenToUse},
  'wifi-lan': {id, name: 'Wi-Fi LAN', firmwareId: 'wifi', requiresWifi: true, maxBoards: 4, pairing: 'discovery',
               summary, requirements: ['every board joined to the same Wi-Fi network (set up in step 1)', 'the network allows UDP broadcast between clients'], whenToUse},
}
```

- Planner: `connection` must be a registry id (`esp-now` or `wifi-lan`); the prompt lists both with
  their requirements and when to choose which; a `transport` preference in the request is passed to the
  model as the user's choice and enforced by validation (a plan that ignores it is refused with rule
  `connection`). Other values (`ble`, `matter`, `mesh`, `other`) stay refused explicitly.
- Projects: `project.transport` (from the manifest; `esp-now` when absent, including every existing
  project); revisions record `transport` and are immutable; `createJobs` passes it; `app_build.h` gets
  `ATECH_PROJECT_TRANSPORT` (`espnow` | `wifi`); the role job's `project` context tells the model which
  transport the boards use (the `atech::sync` API is identical).
- Deployment: `stepFor` requires every build of the revision to declare the revision's transport (a
  job built before the field existed is `espnow`). (decision) For `wifi-lan` "on the network" means:
  every assigned board reports a joined station (`identity.wifi.connected`, from a LAN probe or the
  cloud report), and when two boards' addresses are known they share a /24 subnet (different subnets
  are refused naming both addresses; a board whose address is unknown, a cloud-reported one, passes
  with a `warnings` entry on the group saying the network could not be compared). The hosted dashboard
  therefore keeps working for boards that only report to the cloud. Verification requires each board's
  reported `link.kind` to be the revision's transport when reported. `mixed` and the
  incompatible-revision rule are unchanged.
- Fake boards: the sync bus gets a `kind` (`espnow` | `wifi`), a `lossRate`, `duplicateRate`,
  `reorderMs`; a node reports `link: {kind}`; the end-to-end Wi-Fi test uses a `wifi` bus.
- `GET /api/transports` serves the registry (public fields) to the dashboard.

## 6. Phase 4: dashboard

In the existing project panel only: a `<select id="projectTransport">` (ESP-NOW default, Wi-Fi LAN)
beside the prompt with `#projectTransportHint` (the registry's requirements, from `/api/transports`);
the preview shows the plan's connection; the roles' board pickers mark boards that do not meet the
transport (not online over Wi-Fi for Wi-Fi LAN); the deployment result shows two badges,
"Connectivity" and "Application"; the diagnostics expander lists each board's link facts (`kind`, `ip`
or `channel`) as reported during verification; `#projectHardwareStatus` shows the hardware acceptance
status from `GET /api/hardware-acceptance` (the latest `reports/hardware/*/report.json` per run, or
"pending: no hardware run recorded"). New ids go into KNOWN_IDS; nothing else moves.

## 7. Phase 5: testing

- `test/host/link_conformance.h`: a suite parameterized by a link factory and a fault-injecting bus,
  run for `LoopbackLink` (the host stand-in that shares EspNowLink's contract; the real EspNowLink needs
  the ESP-NOW driver and is covered by compiling and the wiring test) and for `UdpLink` over
  `FakeDatagramNetwork`. Scenarios: 20 % loss (state converges, acks retry), duplication (dedupe
  counters, no double events), reordering (newer revision wins), disconnection and reconnection
  (offline then connected, reconciliation restores both tables), invalid membership (stranger project:
  never pairs), incompatible revision (reported, unpaired), network change (a member's IP changes:
  traffic resumes within a hello interval through broadcast fallback), retries (send failures counted,
  eventually delivered), state reconciliation (both sides changed while partitioned; the newer
  revision per key wins on both). (decision) The suite is one header included by two `_test.cpp` files
  so `sync.test.js` runs both without changes to its build loop.
- Backend end to end (`group-deploy.test.js`, `server.test.js`): a Wi-Fi LAN plan (fake planner) →
  project with `transport: 'wifi-lan'` → two role builds carrying the transport → group deployment on
  a `wifi` bus → verification with `link.kind === 'wifi'`; a project whose boards are not on Wi-Fi is
  refused before flashing; an ESP-NOW project is unchanged.
- Both demos compile (`pio run -e ai -e base`, `-e ai`); every previous suite stays green.

## 8. Out of scope

BLE, Matter and ESP-WIFI-MESH links; running the real EspNowLink on the host; Wi-Fi links across
subnets or through NAT (broadcast is link-local); encryption changes (the sealed frame is the same);
a Wi-Fi link while the board is only on its own hotspot (no station, no link); persisting replay
marks across the receiver's own reboot (a recorded frame can be accepted once in the first seconds
after a board boots, until its peers have spoken; the next hardening step is an NVS high-water mark
per peer, written on a slow debounce).

## 9. Hardware status

No board is attached on 2026-12-08. Every hardware result in this milestone is pending and is listed in
HARDWARE_ACCEPTANCE.md with the exact command to run.
