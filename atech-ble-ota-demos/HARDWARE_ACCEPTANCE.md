# Hardware acceptance: two boards over ESP-NOW, Wi-Fi LAN and Bluetooth LE

This file is the record of what has and has not been proven on physical boards for the multi-board
platform (BOARD_SYNC.md, MULTI_BOARD_PROJECTS.md). Everything the host tests, the structure tests,
the backend tests and the simulated boards prove is listed in those documents; nothing there is a
hardware result. A row in the table below changes from `pending` only when the named run has been
executed on two ESP32-S3 boards and its report (`reports/hardware/<timestamp>/`) is checked in or
linked.

**Status on 2026-12-08: no board is attached to the development machine. Every run is pending.**

## What only hardware can prove

- ESP-NOW frames actually leave one radio and arrive at the other, on the channel each board reports,
  with the sealing, replay guard and reconnection behaviour the host tests exercise over a loopback.
- Two role images find each other through project discovery (DISCOVER broadcasts sealed under the
  group key) and pair without a code, within the `discoveryWaitMs` the group deployment allows.
- The pairing, the state table and the project record survive a power cycle (NVS), and a reflash to
  another revision forgets the previous project's peers and state.
- An OTA transfer pauses the sync engine, the peer sees the board go offline and come back, and the
  shared state agrees afterwards (BOARD_SYNC.md section 6).
- The exchange works with no network at all (ESP-NOW without Wi-Fi), and with both boards on Wi-Fi
  (where the dashboard and the OTA reach them).
- Pressing BOOT on board A toggles the LED on board B through a generated two-board application.
- Bluetooth LE: one board finds the other's advertisement, connects as the central, both identify and
  pair by discovery over the chunked link; the dashboard phone can still connect to both while they are
  paired; the connection survives walking out of range and back; the Wi-Fi paths (deployment, cloud
  poll) keep working with the link running.

## Prerequisites

- Two ESP32-S3 DevKitC-1 N16R8 boards on USB. Prefer the UART-bridge ports (`usbserial`,
  `wchusbserial`, `ttyUSB`): the native USB port (`usbmodem`, `ttyACM`) cannot reset the chip and
  re-enumerates across a reboot, so `reboot-B` is skipped on it unless `--force-reboot` is given.
- `python3 shared/tools/two_board_harness.py --list` shows both ports. pyserial comes with
  PlatformIO's penv (`~/.platformio/penv/bin/python`).
- For the generated-application and OTA runs: the builder backend running (`cd builder && npm start`)
  with both boards paired to it over the LAN (the dashboard's board step, or `POST /api/devices/pair`).

## Acceptance runs

Each run writes `reports/hardware/<UTC timestamp>/report.json`, `report.md`, `serial-A.log` and
`serial-B.log`, all marked `kind: hardware`. A run passes when every step in its report passes.

### Run 1: stock two-board exchange

The manual procedure of BOARD_SYNC.md section 7, automated.

```sh
python3 shared/tools/two_board_harness.py --flash --demo 1 --env base --profile any
```

Pass: `banner`, `network-profile`, `unpair-both`, `code-on-A`, `pair-on-B`, `status-paired`,
`set-from-A` (latency recorded), `toggle-from-B`, `rapid-10-toggles`, `counters-clean`, `reboot-B`.

### Run 2: generated two-board application (the definition of done)

One prompt, both applications generated, compiled, deployed and verified, then confirmed over the
serial consoles.

1. Plan and build: in the dashboard's Multi-board project mode (or `POST /api/projects/plan`) with the prompt
   *"Connect two boards over ESP-NOW. Pressing the button on Board A should toggle the LED on Board
   B."* Both role builds must reach `ready` and the revision's cross-board validation must be ok.
2. Assign the two paired boards to the two roles and flash the project (the group deployment,
   `POST /api/projects/<id>/revisions/1/deploy`). Pass: the group ends `succeeded`, both steps over
   `lan` with `identityVerified`, `verification.connectivity.ok` with `assistedPairing: false` (the
   boards paired by themselves through project discovery), `verification.propagation.ok`.
3. Confirm on the consoles. Role images log no `[app]` lines, so the state steps are judged by
   `sync get`:

   ```sh
   python3 shared/tools/two_board_harness.py --profile any
   ```

   Pass: every step; `banner` reports both boards; `set-from-A` and `toggle-from-B` pass by value.
4. Press BOOT on board A: board B's LED toggles. Record the observation in the table's notes column.

Alternative without the backend's OTA: write the two role images over USB and run the same steps.

```sh
python3 shared/tools/two_board_harness.py --flash-bin builder/builds/jobs/<leftJob>/firmware.bin,builder/builds/jobs/<rightJob>/firmware.bin --profile any
```

(`--flash-bin` erases otadata and writes each image to the app slot at 0x10000, `ota_0`.)

### Run 3: offline exchange

Both boards without Wi-Fi (not provisioned, or out of range of their network). Pass: `network-profile`
reports `wifi false` on both and every later step passes.

```sh
python3 shared/tools/two_board_harness.py --profile offline
```

### Run 4: OTA coexistence

The backend deploys a ready build to board A while the boards are paired.

```sh
python3 shared/tools/two_board_harness.py --profile wifi --ota-build <jobId> --backend http://localhost:3000 [--backend-key K]
```

Pass: the `ota-coexistence` step after `counters-clean`: A reports `paused` within 60 s, B sees
`connected -> offline` and `-> connected` within 120 s each, and `demo.power` agrees on both boards
afterwards. The report's `ota` block records the deployment id and the three timings.

### Run 5: benchmarks

Numbers for the stock exchange: delivery rate over 100 sets, the latency distribution of 20 round trips
(polled every 20 ms, so the figures carry that granularity), free heap on both boards, and the
reconnection time over three resets of board B. The resets are DTR/RTS resets, not a mains power cycle;
a mains power cycle is done by hand and its reconnection noted in the table. The steps measure and
never fail a run on a number.

```sh
python3 shared/tools/two_board_harness.py --bench
```

Pass: every step passes; the report's `bench` block and its Markdown line are filled in. Record
delivery rate, p50/p95/max latency, heap and reconnection in the notes column.

### Run 6: generated Wi-Fi LAN application

The definition-of-done prompt with the Wi-Fi LAN transport chosen in the panel (or
`POST /api/projects/plan {prompt, transport: "wifi-lan"}`), both boards joined to the same Wi-Fi network
in step 1. Pass: the plan's connection is `wifi-lan`; the group deployment ends `succeeded` with each
board's `link.kind` `wifi` in the verification; the consoles show `[sync] link wifi` and `sync status`
reports `link.kind` `wifi` on both; `python3 shared/tools/two_board_harness.py --profile wifi
--run-label wifi-lan` passes every step (the pairing-code steps work on the Wi-Fi link too); pressing
BOOT on board A toggles board B's LED.

### Run 7: Wi-Fi LAN under network change and OTA

With the Wi-Fi LAN project of run 6 running: power-cycle the router or force a new DHCP lease for board
B and confirm (status JSON, `link.ip` and `endpointChanges` on A) that traffic resumes without a
re-pair; then `--ota-build <jobId> --backend <url> --run-label wifi-lan-ota` for the OTA coexistence
step on the Wi-Fi link; then `--bench --run-label wifi-lan-bench` for the benchmark numbers of the
Wi-Fi link next to run 5's ESP-NOW numbers.

### Run 8: generated Bluetooth LE application

The definition-of-done prompt with Bluetooth LE chosen in the panel (or `POST /api/projects/plan
{prompt, transport: "ble"}`); the boards may or may not be on Wi-Fi, but the backend must reach them for
the deployment (LAN or cloud). Pass: the plan's connection is `ble`; the group deployment ends
`succeeded` with each board's `link.kind` `ble` and `link.connections` at least 1 in the verification;
the consoles show `[sync] link ble ATECH-TRANSPORT:ble` and `sync status` reports `link.kind` `ble`,
`mtu` 247 and one connection on both; `python3 shared/tools/two_board_harness.py --link ble
--run-label ble` passes every step (the pairing-code steps work over the Bluetooth link too, the
requester connecting as the central); pressing BOOT on board A toggles board B's LED. Watch the first
connect: how long from the advertisement to `Connected`, and the negotiated MTU.

### Run 9: Bluetooth LE under disconnection, phone coexistence and OTA

With the Bluetooth project of run 8 running: walk board B out of range (or power it off) until A's
status shows the peer offline, bring it back and confirm the reconnection without a re-pair
(`link.reconnects` on the central side, `-> connected` on both consoles); connect the dashboard phone
to each board while they are paired and confirm the identity, the provisioning status and the sync
status still answer (the advertisement is the link's: the OTA service and the name are still there);
then, two paths the host tests cannot reach: disconnect the phone from board B while A stays paired
and connect the phone again (B must still advertise: the sync link restores advertising once a second),
and pull board B's power for about 200 ms while A is connecting to it (A must report a failed connect,
back off and connect again when B is back, never stop scanning); then `--ota-build <jobId> --backend
<url> --link ble --run-label ble-ota` for the OTA coexistence step on the Bluetooth link (the
connection stays, the engine pauses); then `--bench --link ble --run-label ble-bench` for the benchmark
numbers next to runs 5 and 7, and compare the Wi-Fi paths (cloud poll, LAN identity) with the link idle
and during a connect attempt (the initiator scans at full duty for those seconds). Record the free heap
with three connections (two peers and the phone) if a third board is available.

## Results

| run | status | date | report | notes |
| --- | --- | --- | --- | --- |
| 1. stock two-board exchange | pending | | | `--run-label stock` |
| 2. generated two-board application | pending | | | `--run-label generated`; BOOT on A toggles LED on B: not observed |
| 3. offline exchange | pending | | | `--run-label offline` |
| 4. OTA coexistence | pending | | | `--run-label ota` |
| 5. benchmarks | pending | | | `--run-label bench`; delivery rate, p50/p95/max latency, heap, reconnection, mains power cycle by hand |
| 6. generated Wi-Fi LAN application | pending | | | `--run-label wifi-lan`; BOOT on A toggles LED on B over the network: not observed |
| 7. Wi-Fi LAN under network change and OTA | pending | | | `--run-label wifi-lan-ota`, `wifi-lan-bench`; endpoint relearning after a lease change: not observed |
| 8. generated Bluetooth LE application | pending | | | `--link ble --run-label ble`; connect time, negotiated MTU, BOOT on A toggles LED on B over Bluetooth: not observed |
| 9. Bluetooth LE under disconnection, phone coexistence and OTA | pending | | | `--link ble --run-label ble-ota`, `ble-bench`; reconnection after range loss, phone connected while paired, heap with three connections: not observed |

The dashboard's Developer SDK card shows this table's state under Validated on hardware from the reports directory
(`GET /api/hardware-acceptance`): pass the run label to the harness so each row finds its report.

## Already proven without hardware (for orientation, not acceptance)

- Host C++ tests (`node shared/AtechSync/sync.test.js`): two complete stacks on a loopback link pair
  through project discovery, reject strangers and incompatible revisions, drop replays (previous-boot
  salts included), survive a reboot of the sealer; the UDP link on a fake datagram network learns
  endpoints only from authenticated frames; one conformance suite (loss, duplication, reordering,
  disconnection, strangers, incompatible revisions, address change, refused sends, divergent tables)
  runs on the loopback link, the UDP link and the Bluetooth link (over a fake Bluetooth world, at the
  247-byte and the 23-byte MTU); the Bluetooth link's chunking, identification, roles, bounded queues
  and reconnection have their own host tests. The NimBLE adapter is covered by compiling both demos and
  the three examples and by the wiring test; nothing Bluetooth has run between two boards.
- Backend tests (`cd builder && npm test`): the planner, project store, group deployment orchestrator
  with two simulated boards on an in-process bus (assisted pairing, propagation check, retry, abort,
  restart recovery), the dashboard structure.
- Harness tests (`python3 -I shared/tools/two_board_harness_test.py`): every step against scripted
  boards, including the network profile, the value-polled state checks and the OTA step.
- The live entry point without boards exits 2 with a `skipped` report.
