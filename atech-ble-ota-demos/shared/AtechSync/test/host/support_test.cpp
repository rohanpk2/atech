// Host tests for the portable AtechSync support units: the frame header, the FrameSealer contract
// (through the test FakeSealer), PeerDirectory, SyncPersistence over a MemoryStorage, and the
// application callback bridge.
#include "check.h"
#include "fake_bus.h"
#include "fake_sealer.h"
#include "memory_storage.h"
#include "PeerDirectory.h"
#include "SyncAppBridge.h"
#include "SyncFrame.h"
#include "SyncPersistence.h"

#include <cstdio>
#include <vector>

static const uint8_t MAC_A[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF6};
static const uint8_t MAC_B[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t KEY1[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
static const uint8_t KEY2[16] = {9, 9, 9, 9, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};

static void pair(World &w, Node &a, Node &b) {
  a.engine.openPairing(KEY1, w.now);
  b.engine.pairWith(a.mac, KEY1, 1, w.now);
  w.run(3000);
}

// ---- frame header ----------------------------------------------------------------------------------

static void frame_header_round_trip() {
  uint8_t frame[MAX_FRAME] = {};
  uint8_t iv[IV_BYTES];
  for (size_t i = 0; i < IV_BYTES; ++i) iv[i] = uint8_t(i);
  CHECK_EQ(writeFrameHeader(frame, Type::State, 0, iv), HEADER);
  CHECK_EQ(frame[0], 0xA7);
  CHECK_EQ(frame[1], 0x53);
  CHECK_EQ(frame[2], 1);
  CHECK_EQ(frame[3], 3);
  CHECK_EQ(frame[4], 0);
  CHECK(std::memcmp(frame + 5, iv, IV_BYTES) == 0);
  Type type = Type::Hello;
  size_t bodyLen = 99;
  CHECK(parseFrameHeader(frame, HEADER + 5 + TAG, type, bodyLen));
  CHECK(type == Type::State);
  CHECK_EQ(bodyLen, 5u);
}

static void frame_header_rejects_bad_magic_version_length_and_type() {
  uint8_t frame[MAX_FRAME + 1] = {};
  uint8_t iv[IV_BYTES] = {};
  writeFrameHeader(frame, Type::Hello, 0, iv);
  Type type;
  size_t bodyLen = 99;
  CHECK(parseFrameHeader(frame, HEADER + TAG, type, bodyLen));   // an empty body is a valid frame
  CHECK_EQ(bodyLen, 0u);
  frame[0] = 0;
  CHECK(!parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  frame[0] = MAGIC0;
  frame[2] = 2;
  CHECK(!parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  frame[2] = PROTOCOL;
  CHECK(!parseFrameHeader(frame, HEADER + TAG - 1, type, bodyLen));
  CHECK(!parseFrameHeader(frame, MAX_FRAME + 1, type, bodyLen));
  frame[3] = 0;
  CHECK(!parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  frame[3] = 11;
  CHECK(!parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  frame[3] = 10;
  CHECK(parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  CHECK(type == Type::Unpair);
}

// ---- sealer (contract shape, through the test fake) -------------------------------------------------

static void fake_sealer_round_trip_and_tamper() {
  FakeSealer sealer;
  uint8_t body[20];
  for (size_t i = 0; i < sizeof body; ++i) body[i] = uint8_t(i * 7);
  uint8_t frame[MAX_FRAME];
  size_t frameLen = 0;
  CHECK(sealer.seal(KEY1, Type::State, body, sizeof body, frame, sizeof frame, frameLen));
  CHECK_EQ(frameLen, HEADER + 20 + TAG);
  Type type;
  size_t bodyLen = 0;
  CHECK(parseFrameHeader(frame, frameLen, type, bodyLen));
  CHECK(type == Type::State);
  CHECK_EQ(bodyLen, 20u);
  uint8_t out[MAX_BODY];
  size_t outLen = 0;
  CHECK(sealer.unseal(KEY1, frame, frameLen, out, outLen));
  CHECK_EQ(outLen, 20u);
  CHECK(std::memcmp(out, body, 20) == 0);
  CHECK(!sealer.unseal(KEY2, frame, frameLen, out, outLen));
  frame[HEADER] ^= 1;   // ciphertext
  CHECK(!sealer.unseal(KEY1, frame, frameLen, out, outLen));
  frame[HEADER] ^= 1;
  frame[4] ^= 1;        // header flags are authenticated too
  CHECK(!sealer.unseal(KEY1, frame, frameLen, out, outLen));
  frame[4] ^= 1;
  CHECK(sealer.unseal(KEY1, frame, frameLen, out, outLen));
  uint8_t big[MAX_BODY + 1] = {};
  CHECK(!sealer.seal(KEY1, Type::State, big, MAX_BODY + 1, frame, sizeof frame, frameLen));
  CHECK(!sealer.seal(KEY1, Type::State, body, sizeof body, frame, HEADER + TAG + 20 - 1, frameLen));
}

// ---- peer directory --------------------------------------------------------------------------------

static void peer_directory_defaults_and_bindings() {
  char id[PEER_ID_CAP];
  PeerDirectory::defaultId(MAC_A, id);
  CHECK_STR(id, "ATECH-A1B2C3D4E5F6");
  uint8_t addr[6] = {};
  CHECK(PeerDirectory::parseDefaultId("ATECH-A1B2C3D4E5F6", addr));
  CHECK(std::memcmp(addr, MAC_A, 6) == 0);
  CHECK(!PeerDirectory::parseDefaultId("ATECH-xyz", addr));
  CHECK(!PeerDirectory::parseDefaultId("A1B2C3D4E5F6", addr));
  CHECK(!PeerDirectory::parseDefaultId("", addr));

  PeerDirectory dir;
  CHECK_EQ(dir.boundCount(), 0u);
  CHECK(dir.bind("left-board", MAC_A));
  CHECK_STR(dir.idFor(MAC_A, id), "left-board");
  CHECK(dir.addressFor("left-board", addr));
  CHECK(std::memcmp(addr, MAC_A, 6) == 0);
  CHECK(dir.addressFor("ATECH-A1B2C3D4E5F7", addr));   // an unbound default id still resolves
  CHECK(std::memcmp(addr, MAC_B, 6) == 0);
  CHECK_STR(dir.idFor(MAC_B, id), "ATECH-A1B2C3D4E5F7");
  CHECK(!dir.addressFor("nobody", addr));
  CHECK_EQ(dir.boundCount(), 1u);
  dir.unbind(MAC_A);
  CHECK_STR(dir.idFor(MAC_A, id), "ATECH-A1B2C3D4E5F6");
  CHECK_EQ(dir.boundCount(), 0u);

  for (int i = 0; i < int(MAX_PEERS) + 1; ++i) {   // this board plus every peer
    uint8_t m[6] = {0, 0, 0, 0, 0, uint8_t(i)};
    char name[8];
    std::snprintf(name, sizeof name, "b%d", i);
    CHECK(dir.bind(name, m));
  }
  uint8_t extra[6] = {0, 0, 0, 0, 0, 9};
  CHECK(!dir.bind("b9", extra));
  CHECK_EQ(dir.boundCount(), MAX_PEERS + 1);
  CHECK(!dir.bind("", MAC_A));
  char longId[PEER_ID_CAP + 1];
  std::memset(longId, 'x', PEER_ID_CAP);
  longId[PEER_ID_CAP] = 0;
  PeerDirectory other;
  CHECK(!other.bind(longId, MAC_A));
  CHECK(other.bind("one", MAC_A));
  CHECK(other.bind("two", MAC_A));   // rebinding replaces, never a second slot
  CHECK_EQ(other.boundCount(), 1u);
  CHECK_STR(other.idFor(MAC_A, id), "two");
}

// ---- persistence -----------------------------------------------------------------------------------

static void persistence_round_trip_through_memory_storage() {
  World w;
  Node a(w.bus, MAC_A, &w.now, 11), b(w.bus, MAC_B, &w.now, 22);
  pair(w, a, b);
  CHECK(a.engine.peerFor(MAC_B) && a.engine.peerFor(MAC_B)->confirmed);

  SyncPersistence pa(a.engine);
  MemoryStorage mem;
  pa.markPeersDirty();
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", w.now));
  pa.noteStoreChanged(w.now);
  pa.stage(w.now);
  CHECK(pa.pending());
  CHECK(pa.flush(mem));
  CHECK(!pa.pending());
  CHECK_EQ(mem.count(), 1u);   // the peers at once, the state after the debounce
  CHECK(mem.has("peers"));
  CHECK(!mem.has("state"));
  CHECK_EQ(mem.size("peers"), 1 + PEER_RECORD);
  const std::vector<uint8_t> &blob = mem.blob("peers");
  CHECK_EQ(blob[0], 1);
  CHECK(std::memcmp(&blob[1], MAC_B, 6) == 0);
  CHECK(std::memcmp(&blob[7], KEY1, KEY_BYTES) == 0);
  CHECK_EQ(blob[1 + 6 + KEY_BYTES + 1], 1);   // confirmed
  pa.stage(w.now + PERSIST_DEBOUNCE_MS - 1);
  CHECK(!pa.pending());
  pa.stage(w.now + PERSIST_DEBOUNCE_MS);
  CHECK(pa.pending());
  CHECK(pa.flush(mem));
  CHECK(mem.has("state"));
  CHECK(!a.engine.storeDirty());

  World fresh;
  Node c(fresh.bus, MAC_A, &fresh.now, 33);
  SyncPersistence pc(c.engine);
  CHECK(pc.load(mem) == SyncPersistence::Loaded::Ok);
  const SyncPeer *peer = c.engine.peerFor(MAC_B);
  CHECK(peer != nullptr);
  if (peer) {
    CHECK(peer->confirmed);
    CHECK(peer->state == PeerState::Offline);
    CHECK_EQ(peer->channel, a.engine.peerFor(MAC_B)->channel);
    CHECK(std::memcmp(peer->key, KEY1, KEY_BYTES) == 0);
  }
  const SyncEntry *entry = c.engine.get("demo.power");
  CHECK(entry != nullptr);
  if (entry) {
    CHECK_STR(entry->value, "true");
    CHECK_EQ(entry->revision, 1u);
    CHECK(std::memcmp(entry->writer, MAC_A, 6) == 0);
  }
  CHECK(!c.engine.storeDirty());   // a restored table is not dirty
}

static void persistence_ignores_corrupt_blobs_and_removes_empty_tables() {
  const uint8_t badPeers[7] = {1, 2, 3, 4, 5, 6, 7};
  const uint8_t badState[1] = {0xFF};
  MemoryStorage both;
  both.save("peers", badPeers, sizeof badPeers);
  both.save("state", badState, sizeof badState);
  World w;
  Node c(w.bus, MAC_A, &w.now, 1);
  SyncPersistence pc(c.engine);
  CHECK(pc.load(both) == SyncPersistence::Loaded::Both);
  CHECK_EQ(c.engine.peerCount(), 0u);
  CHECK_EQ(c.engine.store().count(), 0u);

  MemoryStorage peersOnly;
  peersOnly.save("peers", badPeers, sizeof badPeers);
  World w2;
  Node d(w2.bus, MAC_A, &w2.now, 1);
  SyncPersistence pd(d.engine);
  CHECK(pd.load(peersOnly) == SyncPersistence::Loaded::PeersCorrupt);

  MemoryStorage empty;
  World w3;
  Node e(w3.bus, MAC_A, &w3.now, 1);
  SyncPersistence pe(e.engine);
  CHECK(pe.load(empty) == SyncPersistence::Loaded::Ok);

  World w4;
  Node a(w4.bus, MAC_A, &w4.now, 11), b(w4.bus, MAC_B, &w4.now, 22);
  pair(w4, a, b);
  SyncPersistence pa(a.engine);
  MemoryStorage mem;
  pa.markPeersDirty();
  pa.stage(w4.now);
  CHECK(pa.flush(mem));
  CHECK(mem.has("peers"));
  a.engine.unpairAll(w4.now);
  pa.markPeersDirty();
  pa.stage(w4.now);
  CHECK(pa.flush(mem));
  CHECK(!mem.has("peers"));   // an empty table removes the key instead of writing a 1-byte blob
  CHECK(!pa.flush(mem));      // nothing staged: nothing written
}

// ---- application bridge ----------------------------------------------------------------------------

static std::vector<int> g_order;
static void c1(const atech::sync::StateChange &) { g_order.push_back(1); }
static void c2(const atech::sync::StateChange &) { g_order.push_back(2); }
static void c3(const atech::sync::StateChange &) { g_order.push_back(3); }
static void c4(const atech::sync::StateChange &) { g_order.push_back(4); }
static void c5(const atech::sync::StateChange &) { g_order.push_back(5); }
static void e1(const atech::sync::Event &event) { g_order.push_back(event.remote ? 11 : 10); }

static void app_bridge_registers_before_attach_and_caps_at_four() {
  atech::sync::SyncAppBridge bridge;
  CHECK_EQ(atech::sync::SyncAppBridge::MAX_CALLBACKS, 4u);
  CHECK(bridge.addChangeCallback(c1));
  CHECK(bridge.addChangeCallback(c2));
  CHECK(bridge.addChangeCallback(c3));
  CHECK(bridge.addChangeCallback(c4));
  CHECK(!bridge.addChangeCallback(c5));
  CHECK_EQ(bridge.changeCallbackCount(), 4u);
  CHECK(!bridge.addEventCallback(nullptr));
  CHECK_EQ(bridge.eventCallbackCount(), 0u);
  const atech::sync::StateChange change = {"demo.power", "bool", "true", 1, "ATECH-A1B2C3D4E5F6", true};
  g_order.clear();
  bridge.dispatchChange(change);
  CHECK_EQ(g_order.size(), 4u);
  if (g_order.size() == 4) { CHECK_EQ(g_order[0], 1); CHECK_EQ(g_order[1], 2); CHECK_EQ(g_order[2], 3); CHECK_EQ(g_order[3], 4); }
  const atech::sync::Event event = {"button.pressed", "", "ATECH-A1B2C3D4E5F7", true};
  g_order.clear();
  bridge.dispatchEvent(event);   // no event callbacks yet: nothing happens
  CHECK_EQ(g_order.size(), 0u);
  CHECK(bridge.addEventCallback(e1));
  bridge.dispatchEvent(event);
  CHECK_EQ(g_order.size(), 1u);
  if (!g_order.empty()) CHECK_EQ(g_order[0], 11);
}

int main() {
  RUN(frame_header_round_trip);
  RUN(frame_header_rejects_bad_magic_version_length_and_type);
  RUN(fake_sealer_round_trip_and_tamper);
  RUN(peer_directory_defaults_and_bindings);
  RUN(persistence_round_trip_through_memory_storage);
  RUN(persistence_ignores_corrupt_blobs_and_removes_empty_tables);
  RUN(app_bridge_registers_before_attach_and_caps_at_four);
  return report("support_test");
}
