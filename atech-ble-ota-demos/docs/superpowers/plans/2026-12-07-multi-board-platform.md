# Multi-board platform (Dual Connect stabilization, connectivity abstraction, project foundations) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the existing ESP-NOW Dual Connect start correctly, run it through a reusable connectivity abstraction without changing its wire behaviour, and give the builder backend a Project entity that generates one firmware per board role from one brief.

**Architecture:** `SyncEngine`/`SyncCodec`/`SyncStore` stay as they are. New portable units (`SyncLink`, `SyncFrame`/`FrameSealer`, `SyncSession`, `SyncStorage`/`SyncPersistence`, `PeerDirectory`, `SyncAppBridge`) are host-compiled and tested; the ESP32 pieces (`EspNowLink`, `GcmSealer`, `PreferencesStorage`) implement the interfaces and `AtechSync.cpp` composes them with unchanged public behaviour. The core gains a deferred app start. The backend gains `contracts.js` and `projects.js`, project-aware jobs, per-job workspaces and project routes. A Python harness drives two boards over USB serial.

**Tech Stack:** C++17 (Arduino-ESP32 3.3 / ESP-IDF 5.5 via PlatformIO `espressif32 @ 8.0.0`; host tests with clang++), Node 20+ (`node:test`, dependency-free `node:http` server), Python 3 with pyserial (PlatformIO's penv) for the hardware harness.

**Spec:** `docs/superpowers/specs/2026-12-07-multi-board-platform-design.md`

## Global Constraints

- Wire format, limits and timings in `SyncTypes.h` are unchanged (`MAX_FRAME 250`, `HEADER 17`, `TAG 16`, `MAX_BODY 217`, `KEY_BYTES 16`, `MAX_KEYS 16`, `MAX_PEERS 4`, `QUEUE_DEPTH 20`).
- NVS blob formats (`atech_sync` namespace, keys `peers` and `state`, peer record `6 + 16 + 1 + 1` bytes) are unchanged so an upgraded board keeps its pairing.
- Every string the firmware emits today (status JSON keys, `[sync]` serial lines, board ids `ATECH-<12 hex>`, pairing code `ATSYNC1-...`) stays byte-identical.
- `AtechSyncApp.h` keeps every existing declaration; additions only. `AtechSyncApp.h` includes no core header (`SyncEngine`, `AtechSync`, `AtechCore`, `WiFi`, `BLE`).
- `AtechSyncConfig` and `AtechCoreConfig` only gain fields appended after the existing ones.
- Portable sources (`atech::syncproto`, `SyncAppBridge`) include nothing from Arduino, FreeRTOS, mbedtls or ESP-IDF.
- Generated code policy: `builder/lib/source-policy.js` still allows `atech::sync::*` and forbids `AtechSync` by name.
- Existing tests keep every assertion; a structure test may read a moved symbol from its new file.
- No Wi-Fi/BLE/Matter/mesh link implementation; no OTA changes; no ESP-IDF migration.
- Commit after every task; never `git add` anything under `.ai-builds/`, `.pio/` or `node_modules/`.

## Review Focus

1. A main that never calls `coreStartApp()` with `deferApp = true` must still run its app: the first `coreLoop()` starts it (Task 1 structure test pins the `coreLoop` fallback).
2. A fifth `onChange` registration must return false without corrupting the first four (Task 2 bridge test).
3. A frame whose header passes but whose length is below `HEADER + TAG`, or whose body exceeds `MAX_BODY`, must be counted as malformed and never reach the engine (Task 3 session test).
4. Two project revisions built back to back must not share a workspace directory or leave the first job's `firmware.bin` for the second (Task 8 workspace test).
5. A contract that names a role no board has, or a key with no reader, must be refused before any model call (Task 6 contract tests, Task 9 route test).

---

### Task 1: Deferred application start in the core

**Files:**
- Modify: `shared/AtechCore/src/AtechCore.h:8-23,34-43`
- Modify: `shared/AtechCore/src/AtechCore.cpp:31,134-159,351-376,397-452`
- Modify: `demo1-custom-gatt/src/main.cpp:467-482,631-634`
- Modify: `demo2-bleota-library/src/main.cpp` (same two spots: `coreBegin` config, end of `setup()`)
- Modify: `shared/AtechCore/core.test.js:52` (version pin), `shared/AtechSync/wiring.test.js:85`
- Create: `shared/AtechSync/startup.test.js`

**Interfaces:**
- Produces: `AtechCoreConfig.deferApp` (bool, appended last); `void atech::coreStartApp();` (idempotent; no-op in safe mode); `ATECH_CORE_VERSION "1.4.0"`.

- [ ] **Step 1: Write the failing structure test** `shared/AtechSync/startup.test.js` (plain `node` script in the style of `wiring.test.js`):

```js
assert.match(coreHeader, /bool deferApp;/, 'AtechCoreConfig.deferApp');
assert.match(coreHeader, /void coreStartApp\(\);/);
assert.match(core, /if \(!config\.deferApp\) startAppTask\(\);/, 'coreBegin starts the task only when not deferred');
assert.match(core, /void coreStartApp\(\) \{\s*startAppTask\(\);/);
assert.match(core.match(/void coreLoop\(\) \{[\s\S]*?\n\}/)[0], /if \(config\.deferApp && !appTask\) startAppTask\(\);/, 'coreLoop starts a deferred app that nobody started');
for (const [name, main] of Object.entries(mains)) {
  assert.ok(main.includes('coreConfig.deferApp = true;'), `${name}: the app task is deferred`);
  const start = main.indexOf('atech::coreStartApp();');
  assert.ok(start > 0, `${name}: setup() calls coreStartApp()`);
  for (const begin of ['boardSync.begin(', 'cloudOta.begin(', 'wifiOta.begin(', 'bleProv.begin(', 'wifiLan.begin(']) {
    assert.ok(main.indexOf(begin) < start, `${name}: ${begin} runs before coreStartApp()`);
  }
  assert.ok(start < main.indexOf('void loop()'), `${name}: coreStartApp() is inside setup()`);
}
assert.match(core, /ATECH_CORE_VERSION\[\]\s*=\s*"1\.4\.0"/);
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node shared/AtechSync/startup.test.js` → FAIL on `bool deferApp;`.

- [ ] **Step 3: Implement.** In `AtechCore.h` append `bool deferApp;   // start the app task on coreStartApp() (or the first coreLoop()), not inside coreBegin()` to `AtechCoreConfig` and declare `void coreStartApp();` after `coreBegin`. In `AtechCore.cpp`: `coreBegin` calls `startAppTask()` only when `!config.deferApp`; add `void coreStartApp() { startAppTask(); }` (`startAppTask` already refuses safe mode and double starts); `coreLoop()` begins with `if (config.deferApp && !appTask) startAppTask();`; bump `ATECH_CORE_VERSION` to `"1.4.0"`. In both mains: `coreConfig.deferApp = true;` after `coreConfig.holdAutoConfirm = ...;`, and `atech::coreStartApp();` as the last statement of `setup()` (after the ready banner), with a two-line comment naming the ordering defect it closes. Update the `1.3.0` pins in `core.test.js` and `wiring.test.js` to `1.4.0`.

- [ ] **Step 4: Verify**

Run: `node shared/AtechSync/startup.test.js && node shared/AtechCore/core.test.js && node shared/AtechSync/wiring.test.js` → all three print their "passed" line.

- [ ] **Step 5: Commit** `feat(core): defer the app task until setup() finishes`

---

### Task 2: Portable support units (frame header, sealer interface, peer directory, storage/persistence, app bridge)

**Files:**
- Create: `shared/AtechSync/src/SyncFrame.h`, `SyncFrame.cpp`
- Create: `shared/AtechSync/src/PeerDirectory.h`, `PeerDirectory.cpp`
- Create: `shared/AtechSync/src/SyncStorage.h`, `SyncPersistence.h`, `SyncPersistence.cpp`
- Create: `shared/AtechSync/src/SyncAppBridge.h`, `SyncAppBridge.cpp`
- Create: `shared/AtechSync/test/host/fake_sealer.h`, `memory_storage.h`, `support_test.cpp`
- Modify: `shared/AtechSync/sync.test.js:30-31` (portable source list)
- Modify: `shared/AtechSync/src/AtechSyncApp.h` (append `ready()`, `peerCount()`, `peerIdAt()`)

**Interfaces (all in `namespace atech::syncproto` unless noted):**
```cpp
// SyncFrame.h
size_t writeFrameHeader(uint8_t *frame, Type type, uint8_t flags, const uint8_t iv[IV_BYTES]);   // returns HEADER
bool parseFrameHeader(const uint8_t *frame, size_t len, Type &type, size_t &bodyLen);          // magic, version, len >= HEADER+TAG, bodyLen <= MAX_BODY, validType
class FrameSealer { public: virtual ~FrameSealer() {}
  virtual bool seal(const uint8_t key[KEY_BYTES], Type type, const uint8_t *body, size_t len, uint8_t *frame, size_t cap, size_t &frameLen) = 0;
  virtual bool unseal(const uint8_t key[KEY_BYTES], const uint8_t *frame, size_t frameLen, uint8_t *body, size_t &bodyLen) = 0; };
// PeerDirectory.h
constexpr size_t PEER_ID_CAP = 24;
class PeerDirectory { public:
  static void defaultId(const uint8_t addr[6], char out[PEER_ID_CAP]);     // "ATECH-%02X..."
  static bool parseDefaultId(const char *id, uint8_t out[6]);
  bool bind(const char *id, const uint8_t addr[6]);                        // false when full (MAX_PEERS + 1) or id invalid (1..23 chars)
  void unbind(const uint8_t addr[6]);
  const char *idFor(const uint8_t addr[6], char out[PEER_ID_CAP]) const;   // bound id, else defaultId
  bool addressFor(const char *id, uint8_t out[6]) const;                   // bound, else parseDefaultId
  size_t boundCount() const; };
// SyncStorage.h
class SyncStorage { public: virtual ~SyncStorage() {}
  virtual size_t load(const char *key, uint8_t *out, size_t cap) = 0;      // bytes read, 0 when absent or larger than cap
  virtual bool save(const char *key, const uint8_t *data, size_t len) = 0;
  virtual bool remove(const char *key) = 0; };
// SyncPersistence.h
constexpr size_t PEER_RECORD = 6 + KEY_BYTES + 1 + 1;  constexpr size_t PEERS_BLOB = 1 + MAX_PEERS * PEER_RECORD;
constexpr size_t STATE_BLOB = 1 + MAX_KEYS * (1 + MAX_KEY + 1 + 1 + MAX_VALUE + 4 + 6);
class SyncPersistence { public: explicit SyncPersistence(SyncEngine &engine);
  enum class Loaded : uint8_t { Ok, PeersCorrupt, StateCorrupt, Both };
  Loaded load(SyncStorage &storage);                 // engine.addStoredPeer per record; store().deserialize
  void markPeersDirty();                             // SyncListener::onPeersChanged
  void noteStoreChanged(uint32_t nowMs);             // starts the debounce clock when not running
  void stage(uint32_t nowMs);                        // under the owner's lock: serialize due blobs into members
  bool flush(SyncStorage &storage);                  // outside the lock: write/remove staged blobs; true if anything written
  bool pending() const; };
// SyncAppBridge.h (namespace atech::sync, includes AtechSyncApp.h only)
class SyncAppBridge { public: static constexpr size_t MAX_CALLBACKS = 4;
  bool addChangeCallback(ChangeCallback cb); bool addEventCallback(EventCallback cb);
  size_t changeCallbackCount() const; size_t eventCallbackCount() const;
  void dispatchChange(const StateChange &change) const; void dispatchEvent(const Event &event) const; };
```
AtechSyncApp.h additions: `bool ready();   // the sync module has started` · `size_t peerCount();` · `const char *peerIdAt(size_t index);   // "" past the end`.

- [ ] **Step 1: Write `support_test.cpp`** (RUN each; use `check.h`):
  - `frame_header_round_trip`: write header type State flags 0 iv 0..11 → `parseFrameHeader` on a 17+5+16 byte buffer gives State and bodyLen 5; `frame[0]==0xA7`, `frame[1]==0x53`, `frame[2]==1`.
  - `frame_header_rejects_bad_magic_version_length_and_type`: wrong magic → false; version 2 → false; len `HEADER+TAG-1` → false; `len = MAX_FRAME + 1` → false; type byte 0 and 11 → false.
  - `fake_sealer_round_trip_and_tamper`: using `FakeSealer` (test/host): seal 20 bytes under KEY1 → frameLen 53; unseal with KEY1 → same body; unseal with KEY2 → false; flip one ciphertext byte → false; flip header flags byte → false; seal `MAX_BODY+1` → false; cap `HEADER+TAG+len-1` → false.
  - `peer_directory_defaults_and_bindings`: `defaultId({0xA1,0xB2,0xC3,0xD4,0xE5,0xF6})` == `"ATECH-A1B2C3D4E5F6"`; `parseDefaultId` round trip, rejects `"ATECH-xyz"`; `bind("left-board", MAC_A)` then `idFor(MAC_A)` == `"left-board"`, `addressFor("left-board")` == MAC_A, `addressFor("ATECH-A1B2C3D4E5F7")` == MAC_B (derived); `unbind(MAC_A)` → default again; bind 6 distinct ids → sixth false; `bind("", ...)` false; 24-char id false.
  - `persistence_round_trip_through_memory_storage`: World with Node a/b paired (reuse fake_bus.h), `SyncPersistence pa(a.engine)`; `markPeersDirty(); noteStoreChanged(now)`; `a.engine.set("demo.power", Bool, "true", now)`; `stage(now)` → `pending()` true for peers only (state not due); `stage(now + 2000)` → state staged; `flush(mem)` true; `mem.count()==2`; blob `peers` length `1 + PEER_RECORD`, byte 0 == 1, bytes 1..6 == MAC_B, byte 23 (confirmed) == 1. New engine `c` + `SyncPersistence pc(c)`: `load(mem) == Ok`; `c.peerFor(MAC_B)` confirmed, `state == Offline`, channel equals a's record; `c.get("demo.power")->value == "true"`, revision 1, writer MAC_A.
  - `persistence_ignores_corrupt_blobs_and_removes_empty_tables`: peers blob of length 7 → `load` returns `PeersCorrupt` and `peerCount()==0`; state blob `{0xFF}` → `StateCorrupt`, `store().count()==0`; after `unpairAll` + `markPeersDirty` + `stage/flush`, `mem.has("peers") == false`.
  - `app_bridge_registers_before_attach_and_caps_at_four`: static counters; add 4 change callbacks true, 5th false, count 4; `dispatchChange` calls all four in order; `addEventCallback(nullptr)` false.
  - `app_api_declares_ready_and_peer_listing` is not a C++ test: covered by Step 4's structure assertion.

- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js` → compile failure (headers missing).

- [ ] **Step 3: Implement** the headers/sources above. `FakeSealer` (test/host/fake_sealer.h): header via `writeFrameHeader` with iv = 12-byte counter, ciphertext = body XOR `key[i % 16]`, tag = FNV-1a over key, header and ciphertext repeated into 16 bytes; `unseal` recomputes and compares. `MemoryStorage` (test/host/memory_storage.h): `std::map<std::string, std::vector<uint8_t>>` with `count()` and `has()`. Add `SyncFrame.cpp`, `PeerDirectory.cpp`, `SyncPersistence.cpp`, `SyncAppBridge.cpp` to the `sources` list in `sync.test.js`. Append the three declarations to `AtechSyncApp.h`.

- [ ] **Step 4: Verify** `node shared/AtechSync/sync.test.js` → `support_test: N checks, 0 failures` plus the two existing suites; `node shared/AtechSync/wiring.test.js` still passes.

- [ ] **Step 5: Commit** `feat(sync): portable frame, peer directory, persistence and app bridge units`

---

### Task 3: Transport-neutral link interface, session glue, loopback link and the transport contract tests

**Files:**
- Create: `shared/AtechSync/src/SyncLink.h`
- Create: `shared/AtechSync/src/SyncSession.h`, `SyncSession.cpp`
- Create: `shared/AtechSync/test/host/loopback_link.h`, `transport_test.cpp`
- Modify: `shared/AtechSync/sync.test.js` (add `SyncSession.cpp`)

**Interfaces:**
```cpp
// SyncLink.h
struct LinkPeerHint { bool present; uint8_t address[6]; uint8_t channel; bool confirmed; bool connected; uint32_t lastRxMs; };
struct LinkStatus { bool ready; uint8_t channel; bool channelMismatch; bool networkConnected; uint32_t sendFailures; uint32_t rxOverflows; };
class SyncLinkSink { public: virtual ~SyncLinkSink() {}
  virtual void onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t nowMs) = 0;
  virtual void onSendResult(const uint8_t to[6], bool ok, uint32_t nowMs) = 0;
  virtual void onLinkChanged(uint32_t nowMs) = 0; };          // e.g. channel moved: re-announce
class SyncLink { public: virtual ~SyncLink() {}
  virtual const char *name() const = 0;
  virtual bool begin(SyncLinkSink &sink, uint32_t nowMs) = 0;  // may become ready later
  virtual void service(uint32_t nowMs, const LinkPeerHint &peer) = 0;
  virtual bool ready() const = 0;
  virtual bool send(const uint8_t to[6], const uint8_t *frame, size_t len) = 0;  // false when !ready or len > maxFrame
  virtual void addPeer(const uint8_t address[6]) = 0; virtual void removePeer(const uint8_t address[6]) = 0;
  virtual size_t maxFrame() const = 0; virtual void localAddress(uint8_t out[6]) const = 0;
  virtual LinkStatus status() const = 0; virtual void end() = 0; };
// SyncSession.h
struct SessionCounters { uint32_t authFailures, unknownSenders, malformedFrames, sendFailures; };
class SyncSession : public SyncTransport, public SyncLinkSink { public:
  SyncSession(SyncEngine &engine, FrameSealer &sealer, SyncLink &link);
  void setClock(uint32_t (*nowMs)());                         // for keyFor() inside send(); tests pass a fake
  bool send(const uint8_t to[6], Type type, const uint8_t *body, size_t len) override;   // SyncTransport
  void onFrame(...) override; void onSendResult(...) override; void onLinkChanged(uint32_t nowMs) override;  // engine.forceHello()
  const SessionCounters &counters() const; };
```
`SyncSession::onFrame` is today's `handleFrame` verbatim over the interfaces (parse header → `engine.peerFor` key, else pairing key for `PairReq` while `pairingOpen` → unseal, with the re-pairing retry against the pairing key → `engine.receive`).

- [ ] **Step 1: Write `transport_test.cpp`:**
  - `template <class MakeLink> void runLinkContract(...)`: begin twice (second returns true, no reset); `ready()` after `service`; `localAddress` stable across calls; `send` before `begin` false; `send(len = maxFrame()+1)` false; two links A,B on one `LinkBus`: `A.send(B.addr, 10 bytes)` → after `B.service`, B's sink received the identical bytes from A's address exactly once; `A.send` to an unknown address → sink `onSendResult(ok=false)` on A within one service; `end()` → `ready()` false and `send` false. RUN it with `LoopbackLink`.
  - `sealer_contract(FrameSealer &)`: seal/unseal round trip for every `Type` 1..10, wrong key false, truncated frame false, `bodyLen` out equals len. RUN with `FakeSealer`.
  - `two_stacks_pair_and_sync_through_sealed_frames`: `LinkBus bus; LoopbackLink la(bus, MAC_A), lb(bus, MAC_B); FakeSealer sa, sb; Node-like listeners; SyncEngine ea(sa_session, la_listener)` ... i.e. each stack = engine + `SyncSession` + sealer + link; `ea.openPairing(KEY1)`, `eb.pairWith(MAC_A, KEY1, 1)`; step a loop of `tick`+`service`+bus pump for 3 s → both `Connected`, `counters().authFailures == 0`; `ea.set("demo.power", Bool, "true")` → within 1 s `eb.get("demo.power")` holds `"true"`; stranger stack C (not paired) sends a sealed `Hello` under KEY2 to A → `ea.counters().unknownSenders == 1` and A's engine `stats().received` unchanged; C sends a `PairReq` under KEY2 while A's pairing window is closed → `unknownSenders == 2`; a frame with a flipped tag from B → `authFailures == 1`; a 20-byte frame with bad magic → `malformedFrames == 1`; a frame of `HEADER + TAG - 1` bytes → `malformedFrames == 2`.
  - `link_changed_forces_hello`: paired stacks, record `bus.count(Type::Hello)`, call `sessionA.onLinkChanged(now)`, one tick → count increased by 1.
  - `send_failure_is_counted_and_reported_to_engine`: `bus.failSends = true` → `sessionA.send(...)` false, `counters().sendFailures == 1`.

- [ ] **Step 2: Run** `node shared/AtechSync/sync.test.js` → compile failure.

- [ ] **Step 3: Implement** `SyncLink.h`, `SyncSession.{h,cpp}`, `loopback_link.h` (`struct LinkBus { std::vector<LoopbackLink*> links; std::deque<Pending> inFlight; bool failSends; uint32_t latencyMs = 1; void pump(uint32_t now); }`; `LoopbackLink(LinkBus &, const uint8_t addr[6])`, `maxFrame() = MAX_FRAME`, `name() = "loopback"`, `service` delivers frames queued for it to the sink and reports failed sends). Add `SyncSession.cpp` to `sync.test.js` sources.

- [ ] **Step 4: Verify** `node shared/AtechSync/sync.test.js` → `transport_test: N checks, 0 failures`.

- [ ] **Step 5: Commit** `feat(sync): SyncLink lifecycle interface, SyncSession glue and transport contract tests`

---

### Task 4: ESP-NOW adapter, GCM sealer, NVS storage; AtechSync composes them

**Files:**
- Create: `shared/AtechSync/src/EspNowLink.h`, `EspNowLink.cpp`, `GcmSealer.h`, `GcmSealer.cpp`, `PreferencesStorage.h`, `PreferencesStorage.cpp`
- Modify: `shared/AtechSync/src/AtechSync.h:16-22` (append `SyncLink *link; FrameSealer *sealer; SyncStorage *storage;` with forward declarations), `AtechSync.cpp` (rewrite of `Impl`), `library.json` (version `1.1.0`)
- Modify: `shared/AtechSync/wiring.test.js:14,25,33-52,113-120,150-158` (file set and moved-symbol targets; every assertion kept)
- Modify: `shared/AtechSync/startup.test.js` (bridge-before-begin assertions)

**Interfaces:**
```cpp
class EspNowLink : public SyncLink { public: explicit EspNowLink(AtechWifiLan *lan);
  static void onEspNowReceive(const esp_now_recv_info_t *, const uint8_t *, int);  // enqueue only
  static void onEspNowSent(const esp_now_send_info_t *, esp_now_send_status_t);
  void setChannel(uint8_t target);           // esp_wifi_set_channel (+promiscuous fallback), then sink->onLinkChanged
  ... SyncLink overrides; name() == "espnow"; maxFrame() == MAX_FRAME; };
class GcmSealer : public FrameSealer { public: bool begin();  /* mbedtls_gcm_init, esp_fill_random salt */ ... };
class PreferencesStorage : public SyncStorage { public: explicit PreferencesStorage(const char *ns); ... };
```
`AtechSync::Impl` keeps: `SyncEngine engine; SyncSession session; SyncPersistence persistence; PeerDirectory directory; SemaphoreHandle_t lock; QueueHandle_t notifyQueue; cachedPaired/cachedConnected; pairingCode; BLE chars; serial console; command(); statusJson(); bleStatusJson(); compactStatusJson(); service(); drainNotifications()`. `service()` order: `link.service(now, hint)` (drains the rx queue into `session.onFrame`) under the lock with `engine.setPaused`, `engine.tick`, `persistence.stage`, cache update; outside the lock: one BLE notify, `persistence.flush(storage)`, serial. The namespace-scope `SyncAppBridge &appBridge()` function-local static backs `atech::sync::onChange/onEvent` before and after `begin()`. `atech::sync::ready()` returns `g_impl && g_impl->initialized`; `peerCount()`/`peerIdAt()` read a cached id table refreshed in `service()`. Status JSON `channel`, `wifi`, `radio`, `channelMismatch` come from `link.status()`; `authFailures/unknownSenders/malformed/sendFailures` from `session.counters()`; `rxOverflows` from `link.status()`. `unpair` calls `link.removePeer` for every peer (closes the audit's "`esp_now_del_peer` never called").

- [ ] **Step 1: Extend `startup.test.js`** (fails first):
```js
assert.match(wrapper, /SyncAppBridge &appBridge\(\) \{\s*static SyncAppBridge bridge;/, 'the callback registry exists before begin()');
assert.match(wrapper.match(/bool onChange\(ChangeCallback callback\) \{[\s\S]*?\n\}/)[0], /appBridge\(\)\.addChangeCallback/, 'onChange registers without g_impl');
assert.doesNotMatch(wrapper.match(/bool onChange\(ChangeCallback callback\) \{[\s\S]*?\n\}/)[0], /g_impl/, 'onChange never depends on begin()');
assert.match(appApi, /bool ready\(\);/); assert.match(appApi, /size_t peerCount\(\);/); assert.match(appApi, /const char \*peerIdAt\(size_t index\);/);
assert.match(wrapper, /class EspNowLink|EspNowLink espNow/, 'the ESP-NOW adapter is the default link');
assert.ok(fs.existsSync(path.join(__dirname, 'src', 'EspNowLink.cpp')) && fs.existsSync(path.join(__dirname, 'src', 'SyncLink.h')));
```
- [ ] **Step 2: Update `wiring.test.js`:** `const esp32 = ['src/AtechSync.cpp','src/EspNowLink.cpp','src/GcmSealer.cpp','src/PreferencesStorage.cpp','src/SyncPersistence.cpp'].map(read).join('\n')` for the needle loop (line 33-38) and the LMK check; `recvCb` regex → `/void EspNowLink::onEspNowReceive\([\s\S]*?\n\}/` over `read('src/EspNowLink.cpp')`; `receivePath`/`frameHandler` → `void SyncSession::onFrame(` over `read('src/SyncSession.cpp')`; `setChannel` check → `EspNowLink::setChannel` contains `onLinkChanged(` and `AtechSync.cpp` contains `engine.forceHello()` inside `onLinkChanged`; `library.version` `1.1.0`; everything else unchanged. Run both scripts → FAIL (files missing).
- [ ] **Step 3: Implement** the three ESP32 units and rewrite `AtechSync.cpp` to compose them; `AtechSyncConfig` gains the three optional pointers; `begin()` selects `EspNowLink(config.lan)`, `GcmSealer`, `PreferencesStorage(ns)` when null. Keep every `Serial.printf` string. Keep `AtechSync.h` public API identical.
- [ ] **Step 4: Verify structure and host tests**: `node shared/AtechSync/startup.test.js && node shared/AtechSync/wiring.test.js && node shared/AtechSync/sync.test.js`.
- [ ] **Step 5: Compile firmware**: `(cd demo1-custom-gatt && pio run -e ai -e base)` and `(cd demo2-bleota-library && pio run -e ai)` → `[SUCCESS]` for each environment and the size check passes. Fix compile errors until green.
- [ ] **Step 6: Commit** `refactor(sync): ESP-NOW link adapter, GCM sealer and NVS storage behind SyncLink/FrameSealer/SyncStorage`

---

### Task 5: The complete sync API in the LLM context

**Files:**
- Modify: `builder/lib/jobs.js:45-47` (`defaultReadApiHeader`), `builder/prompts/system.md:16,23-27`
- Modify: `builder/test/jobs.test.js`, `builder/test/generate.test.js`

- [ ] **Step 1: Tests first.** `jobs.test.js`: `new JobStore({config, provider})` with default deps, then `store.deps.readApiHeader(config)` matches `/AtechAppApi\.h/` and `/namespace sync[\s\S]*bool onChange\(ChangeCallback/` and `/bool ready\(\);/`. `generate.test.js`: `buildSystemPrompt({demo: 1, apiHeader: 'X'})` contains `## The headers your file compiles against` and the sentence `Every atech::sync function you may call is declared in the headers below`.
- [ ] **Step 2: Run** `node --test test/jobs.test.js test/generate.test.js` → FAIL.
- [ ] **Step 3: Implement.** `defaultReadApiHeader` returns `AtechAppApi.h` + `\n\n// ---- AtechSyncApp.h (shared state with paired boards) ----\n` + `shared/AtechSync/src/AtechSyncApp.h`. `system.md`: line 16 becomes "Shared state with paired boards (only when the request mentions another board, a remote button, roles, or state that boards share): the `atech::sync` namespace. Every atech::sync function you may call is declared in the headers below; callbacks run on your task between `appLoop()` passes; keys are short dotted names such as `demo.power`; a value is at most 96 characters. The core keeps the boards in agreement; you only read and write values."; heading "## The headers your file compiles against". Add `{{PROJECT_CONTEXT}}` placeholder after `{{DEMO_NOTES}}` (empty string for single-board jobs; Task 7 fills it).
- [ ] **Step 4: Verify** `npm test` in `builder/` → all pass.
- [ ] **Step 5: Commit** `feat(builder): hand the model the whole atech::sync API`

---

### Task 6: Typed communication contracts

**Files:**
- Create: `builder/lib/contracts.js`, `builder/test/contracts.test.js`

**Interfaces:**
```js
const ROLE_PATTERN = /^[a-z][a-z0-9-]{0,23}$/; const KEY_PATTERN = /^[A-Za-z0-9._-]{1,32}$/; const TYPES = ['bool','int','float','string','json'];
const LIMITS = {maxKeys: 16, maxRoles: 4, maxName: 32};
normalizeContract(raw) -> {keys: [{key, type, description, writers: [], readers: []}], events: [{name, description, from: [], to: []}]}
validateContract(contract, roles /* [role slugs] */) -> {ok, errors: [{rule, message}]}
   // rules: 'key' (pattern), 'type', 'duplicate-key', 'too-many-keys', 'unknown-role', 'no-writer', 'no-reader', 'event-name', 'duplicate-event'
describeContractForRole(contract, role, roles) -> string   // markdown: role, other roles, table of keys with type and "you write"/"you read", events with "you emit"/"you receive"
extractSyncUsage(code) -> {writes: Map<key, Set<type>>, reads: Map<key, Set<type>>, emits: Set<name>, handles: Set<name>}
   // literals in atech::sync::set<Type>("k"/get<Type>("k"/has("k"/emit("n"; names compared with strcmp(event.name, "n") or == "n"; comments/strings via source-policy.stripCommentsAndStrings on a copy that keeps string contents
checkCodeAgainstContract(code, contract, role) -> {ok, violations: [{rule, message, line}]}
   // 'unknown-key', 'not-a-writer', 'type-mismatch' (setInt on a bool key), 'unknown-event', 'not-an-emitter'
crossBoardReport(contract, codesByRole) -> {ok, problems: [{rule, role?, key?, message}]}
   // 'key-never-written' (no writer role's code writes it), 'key-never-read', 'event-never-emitted', 'event-never-handled'
```

- [ ] **Step 1: Tests** (`node:test`): valid two-role contract passes; unknown role → `unknown-role`; 17 keys → `too-many-keys`; key with no reader → `no-reader`; `extractSyncUsage` on a snippet using `setBool("demo.power", x)`, `getInt("count.total", 0)`, `emit("button.pressed")`, `strcmp(event.name, "alarm.ring")` finds exactly those (a key inside a comment is ignored); `checkCodeAgainstContract` flags `setInt("demo.power", 1)` as `type-mismatch` and `setBool("other.key", true)` as `unknown-key`, and a reader role writing a key as `not-a-writer`; `crossBoardReport` with one role never writing its key → `key-never-written`; `describeContractForRole` output names the role, the other role and each key with its type.
- [ ] **Step 2: Run** → FAIL (module missing). **Step 3: Implement.** **Step 4:** `node --test test/contracts.test.js` passes. **Step 5: Commit** `feat(builder): typed communication contracts with per-role and cross-board checks`

---

### Task 7: Project store and project-aware jobs

**Files:**
- Create: `builder/lib/projects.js`, `builder/test/projects.test.js`
- Modify: `builder/lib/jobs.js:102-123,212-291`, `builder/lib/generate.js:21-62`, `builder/prompts/system.md` (`{{PROJECT_CONTEXT}}`), `builder/test/jobs.test.js`, `builder/test/generate.test.js`

**Interfaces:**
```js
class ProjectStore {
  constructor({config = loadConfig(), jobs = null, devices = null})      // persists <buildsDir>/projects/<id>/project.json
  create({name, ownerId = null, roles: [{role, demo, description}], contract = null}) -> project snapshot
     // id 6 random bytes hex; 1..4 roles, unique slugs, demo 1|2; contract validated against roles (throws Error with the rule list)
  get(id); list(ownerId = null); canAccess(id, ownerId = null)
  assign(id, role, deviceId /* ATECH-… or null */)                       // throws on unknown role or malformed id; devices.canAccess when a registry is given
  addRevision(id, {prompt, roles: [{role, prompt}], contract = project.contract}) -> revision {rev, prompt, roles:[{role, demo, prompt, deviceId}], contract, builds: {}, createdAt}
  buildRevision(id, rev) -> {rev, builds: {role: jobId}}                 // one jobs.create(...) per role with project context, then jobs.run each (serial queue)
  revision(id, rev) -> revision with builds expanded to {role: {jobId, state, stage, firmware, deviceId, appName, error}} and `validation` = crossBoardReport over the roles' latest code when every role has code
  recordBuild(id, rev, role, jobId)
}
// jobs.js
create({demo, prompt, deviceId, ownerId, project = null})   // project: {id, name, rev, role, roles: [{role, demo}], contract}; stored on the job as job.project
// pipeline: after checkSource, when job.project?.contract → checkCodeAgainstContract(code, contract, role); violations join the policy violations
// generate.js
buildSystemPrompt({demo, apiHeader, project = null})        // {{PROJECT_CONTEXT}} = describeContractForRole(...) prefixed by "## Multi-board project" or ''
buildMessages({prompt, demo, deviceId, attempts, project = null})  // Target line gains ", role <role> of project <name> (revision <rev>)"
```

- [ ] **Step 1: Tests.** `projects.test.js`: create with two roles persists and reloads in a new store; three-role contract referencing a missing role throws with `unknown-role`; `assign` rejects `ATECH-xyz`; `buildRevision` with a `fakeProvider` returning two responses and `fakeWorkspace` yields two jobs whose `project.role` are `left` and `right`, whose `prompt` is the role prompt, whose `deviceId` is the assignment, and `revision(id, 1).builds.left.state === 'ready'`; `validation.ok === true` when both codes honour the contract and `problems` lists `key-never-written` when the writer role's code never sets the key. `jobs.test.js`: a job with a project whose code writes an unknown key gets one repair round whose message matches `/unknown-key|not declared in the contract/` and `provider.calls[0].system` matches `/## Multi-board project[\s\S]*left/`. `generate.test.js`: `buildMessages` target line contains `role left of project Doorbell (revision 1)`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4:** `npm test` passes. **Step 5: Commit** `feat(builder): Project entity with revisions, roles, assignments and per-role builds`

---

### Task 8: Per-job workspaces

**Files:**
- Modify: `builder/lib/workspace.js:12-54,77-101`, `builder/lib/jobs.js:246-290`, `builder/test/workspace.test.js`, `builder/test/jobs.test.js`, `builder/test/helpers.js:46-51`

**Interfaces:**
```js
workspaceDir(config, demo, slot = null)   // slot null → workspaces/demo<d> (unchanged); else workspaces/demo<d>-<slot>
rewritePlatformioIni(ini, {sharedDir, cacheDir, libdepsDir = null, cloudUrl, signingKey})   // libdepsDir → "[platformio]\nlibdeps_dir = <dir>\n" prepended when absent
prepareWorkspace(demo, {code, meta}, {config, slot = null}) -> {dir}
removeWorkspace(dir, {config})            // refuses a dir outside config.buildsDir/workspaces
// jobs.js: slot = job.id; libdepsDir = <buildsDir>/libdeps/demo<d>; after the loop (ready or failed) removeWorkspace(dir) when a slot was used
```

- [ ] **Step 1: Tests.** `workspace.test.js`: two `prepareWorkspace(1, …, {slot: 'aaaa'})` / `{slot: 'bbbb'}` calls give different dirs, each with its own `user_app.cpp` content; `rewritePlatformioIni(..., {libdepsDir: '/abs/libdeps'})` matches `/^\[platformio\]\nlibdeps_dir = \/abs\/libdeps$/m` and the `[env]` rewrites still apply; `removeWorkspace` deletes the dir and throws for `/etc`. `jobs.test.js`: `workspace.prepared[0].slot === job.id` (extend `fakeWorkspace` to record `slot` and create `workspaces/demo<d>-<slot>`), and after `run` the slot dir no longer exists.
- [ ] **Step 2–5:** run (FAIL), implement, `npm test` passes, commit `feat(builder): one workspace per job with shared libdeps and build cache`.

---

### Task 9: Project routes

**Files:**
- Modify: `builder/server.js` (imports, `createServer({..., projects = null})`, routes before the `/api/builds` block), `builder/test/server.test.js`

Routes (owner = `principalOf`): `GET /api/projects` → `projects.list(owner)`; `POST /api/projects` `{name, roles, contract}` → 201 snapshot or 400 `{error}`; `GET /api/projects/:id` (404/403); `POST /api/projects/:id/assign` `{role, deviceId}` → 200 snapshot; `POST /api/projects/:id/revisions` `{prompt, roles: [{role, prompt}], contract?}` → `addRevision` + `buildRevision` → 202 `{rev, builds}`; `GET /api/projects/:id/revisions/:rev` → `projects.revision(id, rev)`.

- [ ] **Step 1: Test** in `server.test.js` (`boot()` gains a `ProjectStore`): create a two-role project, assign `ATECH-AABBCCDDEEFF` to `left`, post a revision, poll `GET .../revisions/1` until both builds are `ready`, assert `builds.left.deviceId === 'ATECH-AABBCCDDEEFF'`, `builds.right.firmware.size > 0`, `validation.ok === true`; a contract with an unknown role answers 400 with `unknown-role` in `error`; another principal (`x-atech-user` header with a `dashboardKey` config) gets 403.
- [ ] **Step 2–5:** run (FAIL), implement, `npm test` passes, commit `feat(builder): project API routes`.

---

### Task 10: Physical two-board harness

**Files:**
- Create: `shared/tools/two_board_harness.py`, `shared/tools/two_board_harness_test.py`
- Modify: `BOARD_SYNC.md` (section 7.7 "Automated two-board run", section 8 tests)

**Interfaces:**
```
python3 shared/tools/two_board_harness.py [--ports A,B] [--baud 115200] [--flash --demo 1 --env base] [--report-dir reports/hardware] [--skip-reboot] [--list]
exit 0 = every step passed, 1 = a step failed, 2 = skipped (fewer than two boards found)
Report: <report-dir>/<UTC timestamp>/report.json {kind: "hardware", startedAt, ports, boards: {A: id, B: id}, steps: [{name, ok, ms, detail}], passed, failed, skipped}
        and report.md (one table), plus serial-A.log / serial-B.log.
Steps (BOARD_SYNC.md §7): banner (both print "[sync] ESP-NOW ready on ATECH-"), unpair-both, code-on-A (parse ATSYNC1-…), pair-on-B (B "pairing -> connected", A "none -> connected", ≤ 10 s), status-paired (both JSON paired/connected true), set-from-A (B logs 'demo.power = true (from the other board' ≤ 2 s, latency recorded), toggle-from-B (A sees false), rapid-10-toggles (final sync get agree; status queued 0, stats.dropped 0), counters-clean (authFailures/unknownSenders/rxOverflows 0), reboot-B (DTR/RTS pulse; A shows "connected -> offline" then "-> connected"; B restores 1 state key) unless --skip-reboot.
Board driver: class SerialBoard(port) with expect(pattern, timeout) over a background reader thread; class ScriptedBoard for tests.
```

- [ ] **Step 1: Tests** (`python3 -I shared/tools/two_board_harness_test.py`, `unittest`): a scripted pair that answers every command like BOARD_SYNC.md §7 → `run_steps` returns all steps ok and `report['kind'] == 'hardware'`; a scripted B that never prints `-> connected` → `pair-on-B` fails and later steps are skipped with `detail` "skipped: pairing failed"; `parse_code('… ATSYNC1-A1B2C3D4E5F6-01-' + 'ab'*16)` returns the code; `find_ports([])` returns `[]`; `main([])` with no ports → exit 2 and a report with `skipped: true`.
- [ ] **Step 2–5:** run (FAIL), implement (pyserial imported lazily; `--list` prints candidates from `/dev/cu.usbmodem*`, `/dev/ttyACM*`, `/dev/ttyUSB*`), tests pass, run `python3 shared/tools/two_board_harness.py --report-dir /tmp/…` on this machine → exit 2 with a skipped report (no boards attached). Commit `feat(tools): repeatable two-board hardware harness`.

---

### Task 11: Documentation, full verification and the results report

**Files:**
- Modify: `BOARD_SYNC.md` (section 2 table with the new units; section 8 API additions; status line), `AI_FIRMWARE_BUILDER.md` (pointer), create `MULTI_BOARD_PROJECTS.md` (project API, contract format, per-role artifacts, limits), `README.md` (one link)

- [ ] **Step 1:** Write the docs. **Step 2:** Run everything: `node shared/AtechSync/sync.test.js`, `node shared/AtechSync/wiring.test.js`, `node shared/AtechSync/startup.test.js`, the five other `shared/*/*.test.js`, `cd builder && npm test`, `python3 -I shared/tools/two_board_harness_test.py`, `pio run -e ai -e base` in demo1 and `pio run -e ai` in demo2; record counts. **Step 3:** Hardware harness: attempt a run; record "not run: 0 boards attached" when that is the case. **Step 4:** Commit `docs: multi-board platform foundations`. **Step 5:** Report to the owner with simulation/host results and hardware results in separate sections, the modified file list, and remaining blockers.
