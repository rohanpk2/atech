# Multi-board development platform: Dual Connect stabilization, connectivity abstraction, project foundations

Date: 2026-12-07. Status: approved brief (the owner's request, reproduced in section 1) plus the
builder's decisions (section 2). Source of truth for the implementation plan in
`docs/superpowers/plans/2026-12-07-multi-board-platform.md`.

## 1. The brief (verbatim)

We are extending our existing Dual Connect implementation into a universal multi-board development
platform. Dual Connect already exists through AtechSync and ESP-NOW. Do not rebuild its existing
functionality. Use the current repository and the Atech Multi-Board Architecture Audit as the source
of truth.

1. Stabilize existing Dual Connect: fix application startup ordering and callback registration;
   preserve all existing OTA, provisioning, rollback and identity functionality; add regression tests
   for startup and synchronization.
2. Refactor AtechSync: extract an ESP-NOW transport adapter; introduce a transport-neutral lifecycle
   interface; preserve SyncEngine, SyncCodec and SyncStore; separate encryption, peer storage,
   addressing and radio management; introduce logical peer identities independent of MAC addresses;
   preserve backward compatibility with existing generated applications.
3. Introduce multi-board project foundations: a parent Project entity; project revisions, board roles
   and device assignments; typed communication contracts; per-role firmware artifacts; no workspace
   collisions when generating multiple builds; the complete public synchronization API in the LLM
   context.
4. Testing: preserve all existing tests; add transport contract tests; add multi-board generation and
   cross-board contract validation tests; create a repeatable physical two-board testing harness;
   report simulation and hardware test results separately.

Do not implement Wi-Fi, BLE, Matter or Mesh adapters yet. Do not replace existing OTA infrastructure.
Do not perform an unnecessary ESP-IDF migration.

Exit criterion: a stable, backward-compatible ESP-NOW implementation operating through a reusable
connectivity abstraction, with backend foundations for generating multiple board applications from
one project.

## 2. Decisions (the builder's calls; the owner can overturn any of them)

### 2.1 Startup ordering (audit finding, inferred from code)

`atech::coreBegin()` creates the application task at once, so `appSetup()` can run before
`AtechSync::begin()` has set its singleton; `atech::sync::onChange/onEvent` then return false and the
stock demo never reacts to the other board. Two independent fixes, both applied:

- **Core:** `AtechCoreConfig.deferApp` (new, defaults to false so other mains keep today's behaviour)
  and `atech::coreStartApp()`. With `deferApp = true` the task starts on `coreStartApp()` or at the
  first `coreLoop()`, whichever comes first. Both demo mains set it and call `coreStartApp()` as the
  last line of `setup()`. `ATECH_CORE_VERSION` becomes `1.4.0`.
- **Sync:** the application callback table lives in a portable `SyncAppBridge` that exists before
  `AtechSync::begin()` (function-local static), so a registration made early is kept and served once
  the module runs. `atech::sync::ready()` is added to the application API.

### 2.2 Connectivity abstraction (all inside `shared/AtechSync/src`)

`SyncEngine`, `SyncCodec`, `SyncStore`, `SyncTypes` and the wire format are unchanged. New portable
(host-compiled) pieces:

| Unit | Responsibility |
| --- | --- |
| `SyncLink.h` | transport-neutral lifecycle: `begin(sink, now)`, `service(now, peerHint)`, `ready()`, `send(to, frame, len)`, `addPeer`, `maxFrame`, `localAddress`, `status()`, `end()`; `SyncLinkSink` receives sealed frames, send results and "link changed" |
| `SyncFrame.h/.cpp` | the 17-byte frame header (write/parse) and the `FrameSealer` interface (seal/unseal a body under a 16-byte key) |
| `SyncSession.h/.cpp` | glue between the engine and a link: key choice, sealing, the re-pairing retry, counters (`authFailures`, `unknownSenders`, `malformedFrames`, `sendFailures`); implements `SyncTransport` for the engine and `SyncLinkSink` for the link |
| `SyncStorage.h` + `SyncPersistence.h/.cpp` | storage interface (`load/save/remove` a named blob) and the peer/state blob staging with the 2 s debounce; blob formats unchanged so an upgraded board keeps its pairing |
| `PeerDirectory.h/.cpp` | logical identities: `bind(id, addr)`, `idFor(addr)`, `addressFor(id)`; default id `ATECH-<12 hex>` derived from the address keeps every existing string identical |
| `SyncAppBridge.h/.cpp` | the application callback registry and dispatch (section 2.1) |

ESP32-only pieces: `EspNowLink.h/.cpp` (esp_now init with retry, callbacks that only enqueue, peer
entries, channel get/set and the hop policy, the radio hold through `AtechWifiLan`), `GcmSealer.h/.cpp`
(AES-128-GCM with the boot salt and counter IV), `PreferencesStorage.h/.cpp` (NVS). `AtechSync.cpp`
keeps `begin/loop/command/statusJson/compactStatusJson/handleSerialLine/isPaired/isConnected/
emitEvent/lastError` with identical behaviour and JSON, and composes the units above.
`AtechSyncConfig` gains optional `link`, `sealer` and `storage` pointers (null selects the built-in
ESP-NOW, GCM and NVS implementations), appended after the existing fields.

Backward compatibility: `AtechSyncApp.h` keeps every declaration; generated code compiles unchanged;
`builder/lib/source-policy.js` still forbids the core libraries by name and allows `atech::sync::*`.

### 2.3 Backend foundations (`builder/lib`)

- `contracts.js`: typed communication contracts `{keys: [{key, type, description, writers, readers}],
  events: [{name, description, from, to}]}` validated against the firmware limits (key
  `^[A-Za-z0-9._-]{1,32}$`, type in bool/int/float/string/json, at most 16 keys, event names 1 to 32
  characters, roles must exist, every key needs a writer and a reader); `extractSyncUsage(code)` and
  `checkCodeAgainstContract(code, contract, role)`; `crossBoardReport(revision, codes)`.
- `projects.js`: `ProjectStore` persisted under `<buildsDir>/projects/<id>/project.json`: a Project
  (`id, name, ownerId, roles[], contract, assignments{role: deviceId}, revisions[]`), revisions
  (`rev, prompt, roles[{role, demo, prompt}], contract, builds{role: jobId}`), 1 to 4 roles with slugs
  `^[a-z][a-z0-9-]{0,23}$`.
- `JobStore.create` accepts a `project` context (`{id, name, rev, role, roles, contract}`) stored on the
  job; the prompt gains a project section; the contract check runs with the source policy so a
  violation is repaired like a policy violation. Per-role artifacts are the role's job records.
- Workspaces: one directory per job (`workspaces/demo<d>-<jobId>`) with a shared `libdeps_dir` and
  `build_cache_dir`, removed when the job finishes; the per-demo directory stays the default when no
  slot is given. **Revised after the final review (2026-12-07):** a directory per job made every build
  cold (24.5 s against 4.2 s incremental, PlatformIO keys its signatures on the project path, a shared
  `build_dir` and a constant-path symlink did not help), so the per-demo workspace stays the compile
  directory and a per-demo lock (`workspaces/demo<d>.lock`, slot = job id, held from prepare to
  release) prevents two builds from interleaving; see MULTI_BOARD_PROJECTS.md section 4.
- LLM context: the API header handed to the model is `AtechAppApi.h` followed by `AtechSyncApp.h`.
- Routes: `GET/POST /api/projects`, `GET /api/projects/:id`, `POST /api/projects/:id/assign`,
  `POST /api/projects/:id/revisions`, `GET /api/projects/:id/revisions/:rev`. Owner checks as for
  builds. No dashboard UI in this iteration.

### 2.4 Testing

- Host C++ (`shared/AtechSync/test/host`): `transport_test.cpp` runs a link contract against a
  `LoopbackLink`, a sealer contract against a `FakeSealer`, and two complete stacks
  (engine + session + sealer + link) through pairing and state exchange; `support_test.cpp` covers
  `PeerDirectory`, `SyncPersistence` with a `MemoryStorage`, `SyncAppBridge` and the frame header.
- Structure: `shared/AtechSync/startup.test.js` pins the deferred start and the callback registry;
  `wiring.test.js` keeps every assertion, reading the ESP32 side from its new files.
- Backend: `contracts.test.js`, `projects.test.js`, project routes in `server.test.js`, per-job
  workspaces in `workspace.test.js`, the sync header in the prompt in `jobs.test.js`.
- Hardware: `shared/tools/two_board_harness.py` drives two boards over USB serial through the
  BOARD_SYNC.md section 7 steps and writes a report marked `hardware`; its step logic is unit-tested
  with scripted fake boards. No board is attached to this machine on 2026-12-07, so the hardware
  report is "not run".
- Firmware compile: `pio run -e ai` (and `base`) for both demos.

### 2.5 Out of scope

Wi-Fi, BLE, Matter and mesh adapters; dashboard UI for projects; repo hygiene (tracked
`node_modules`, `.ai-builds` artefacts); ESP-IDF migration.
