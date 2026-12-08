# AtechSync: the multi-board connectivity SDK

`AtechSync` keeps a small typed key-value state and one-off events in agreement between two to four
ESP32-S3 boards, over any of three links: **ESP-NOW** (the radio directly, no router), **Wi-Fi LAN**
(UDP datagrams on the network the boards are joined to) and **Bluetooth LE** (one board connects to
the other as a central, on the NimBLE host). The application sees none of the transport: it reads and
writes values and reacts to changes through `atech::sync` (`AtechSyncApp.h`), and the same application
runs unchanged on every link. The Atech firmware builder generates such applications from a prompt,
builds one image per role with the project's membership and transport baked in, deploys them to the
assigned boards and verifies the result (`MULTI_BOARD_PROJECTS.md`); this library is what those images
run, and what the three examples under `examples/` run by hand.

## Layers

| Layer | Files | What it does |
| --- | --- | --- |
| Engine | `SyncEngine`, `SyncCodec`, `SyncStore`, `SyncTypes` | the protocol: versioned state (newest revision wins, writer address breaks ties), acknowledgments and retries, duplicate suppression, heartbeats every 3 s, the pairing handshake, full reconciliation after a reconnection; portable C++ |
| Session | `SyncSession`, `SyncFrame`, `FrameSealer` (`GcmSealer` on the board) | seals every body under the pair's AES-128-GCM key into a 17-byte-header frame; chooses the key before anything is decrypted; drops replays with per-sender boot-salt marks that persist across the board's own reboot (`ivmarks`) |
| Discovery | `ProjectDiscovery`, `PeerDirectory`, `SyncHmac` | members of one project (the role images of one revision) find each other with DISCOVER frames sealed under the group key, derive a per-pair key and pair without a code; the roster pins roles to boards; incompatible revisions are reported and unpaired |
| Links | `SyncLink` + `EspNowLink`, `UdpLink`/`WifiLink`, `BleLink`/`EspBleLink` | move sealed frames between 6-byte addresses (the station MAC on every link); see below |
| Composition | `AtechSync` | the ESP32 wrapper: the engine lock, the notification queue to the application task, NVS persistence (`SyncPersistence`, `PreferencesStorage`), the status JSON, a GATT status service, the serial console (`sync ...`), `command()` for the LAN, cloud and Bluetooth control paths, and the choice of link from the image's transport |
| Application API | `AtechSyncApp.h` (through `AtechApp.h`) | `setBool/getBool`, `setInt/getInt`, `setFloat/getFloat`, `setString/getString`, `setJson/getJson`, `has`, `emit`, `onChange`, `onEvent`, `wait`, `paired`, `peerConnected`, `peerId`, `peerCount`, `peerIdAt`, `role`, `peerRoleAt`, `ready` |

## The `SyncLink` contract

A link implements eight verbs and two optional ones (`SyncLink.h`): `begin(sink)`, `service(now, peerHint)`
(drain the driver's queue into the sink on the caller's task, run the medium's policy), `ready()`,
`send(to, frame, len)` (hand a sealed frame to the medium; false when it cannot be carried now, and the
engine retries), `addPeer`/`removePeer` (follow the engine's peer table), `maxFrame()` (at least 250),
`localAddress()`, `status()`, `end()`, plus `noteAuthenticated(from)` (the session authenticated a frame
from that address: a link that learns where addresses live confirms what it saw) and
`diagnostics(json)`. The link never sees keys, peers or message types; it carries bytes. Every driver
callback only copies into a queue; the sync task does the rest under the engine lock. Adding a link
means implementing this class, adding one registry entry in `builder/lib/transports.js` and one
firmware id in `builder/lib/workspace.js`, and running `test/host/link_conformance.h` against it.

## The three links

| Link | Transport id / firmware id | Medium | Needs | Limits |
| --- | --- | --- | --- | --- |
| `EspNowLink` | `esp-now` / `espnow` | ESP-NOW frames to peer MACs, broadcast for discovery; follows the peer's channel, hops while a confirmed peer is silent | boards in radio range; the Wi-Fi driver started (the LAN module's radio hold, or the link starts station mode itself) | 4 boards; a joined station fixes the channel |
| `WifiLink` (`UdpLink` core) | `wifi-lan` / `wifi` | one UDP datagram per frame on port 47365 with a 16-byte envelope; endpoints learned only from authenticated frames; a challenger address takes over only after the confirmed one is silent 6 s (served at both meanwhile); broadcast fallback | every board joined to one Wi-Fi network that allows UDP broadcast | 4 boards; one broadcast domain |
| `EspBleLink` (`BleLink` core) | `ble` / `ble` | the NimBLE host the demos run: a sync GATT service on the application's server, the address as manufacturer data in the advertisement, chunks of the negotiated MTU (two-byte header, reassembled per connection), the lower address connects as the central, IDENT names the peer, strangers are dropped, wanted peers reconnect with a 1 to 30 s backoff | boards in Bluetooth range; `BLEDevice::init` and a `BLEServer` from the application | 3 boards (the host keeps three connections; one stays free for the dashboard phone) |

Selection on the board: `AtechSyncConfig.transport` is `"espnow"`, `"wifi"` or `"ble"` (a role image
gets it from `ATECH_PROJECT_TRANSPORT`); `"ble"` needs `AtechSyncConfig.server`, and the application's
own advertised service may be repeated through `bleAdvertisedService`. A link object can also be
injected (`AtechSyncConfig.link`), which is how the host tests run the stack over fakes.

## Status JSON

`AtechSync::statusJson()` (serial `sync status`, the LAN identity's `sync`, the cloud poll) reports the
identity, pairing and peer states, `project` (id, revision, role, contract, members seen, incompatible
peer), `state`, `lastEvent` and `lastEvents` (the last eight remote events), `heap`/`minHeap`, `stats`
(sent, acked, retries, dropped, received, duplicates, stale, rejected, authFailures, unknownSenders,
malformed, replays, discoverRejected, rosterRejected, eventsRx, sendFailures) and `link`, the link's
own facts: `{"kind":"espnow","channel":…}`, `{"kind":"wifi","ip":…,"port":47365,"endpoints":…,
"challengers":…,"dualSends":…}` or `{"kind":"ble","connections":…,"central":…,"peripheral":…,
"scanning":…,"mtu":…,"reconnects":…,"chunksTx":…,"chunksRx":…,"badChunk":…,"incomplete":…,
"busy":…,"strangers":…,"evicted":…}`.

## Examples

Three PlatformIO projects under `examples/`, one per link, each a `main.cpp` (the core, the link's
prerequisites, `AtechSync` with that transport, a BOOT press that toggles the shared boolean) and an
`app.cpp` written against `AtechApp.h` exactly as a generated application is (the LED shows the value;
the file is identical in the three examples, which is the point):

- `examples/EspNowPair`: nothing else is started; the link brings up the Wi-Fi driver in station mode.
- `examples/WifiLanPair`: `AtechWifiLan` owns the station, with the network from the
  `EXAMPLE_WIFI_SSID` and `EXAMPLE_WIFI_PASS` build flags at the first boot.
- `examples/BlePair`: `BLEDevice::init`, one server, the identity service, then the sync module; the
  link composes the advertisement, so `startAdvertising()` comes after `begin()`.

Build one with `pio run -d shared/AtechSync/examples/BlePair` (and `-t upload` with a board attached);
pair two boards from the serial console: `sync code` on one, `sync pair <code>` on the other.

## Tests and hardware

`node shared/AtechSync/sync.test.js` compiles the portable code with the host compiler and runs the
engine, support, transport, UDP link and Bluetooth link tests and one conformance suite
(`test/host/link_conformance.h`: loss, duplication, reordering, disconnection, a stranger project, an
incompatible revision, an address change, refused sends, divergent tables) on the loopback link, the
UDP link over a fake network and the Bluetooth link over a fake Bluetooth world at the 247-byte and
the 23-byte MTU. `wiring.test.js` and `startup.test.js` pin the ESP32 side by structure. None of that
is a hardware result: `HARDWARE_ACCEPTANCE.md` lists the runs two physical boards must pass, with the
harness `shared/tools/two_board_harness.py` (`--link espnow|wifi|ble` proves which link the images
run), and records their status.
