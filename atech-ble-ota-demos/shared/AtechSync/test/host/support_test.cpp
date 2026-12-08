// Host tests for the portable AtechSync support units: the frame header, the FrameSealer contract
// (through the test FakeSealer), PeerDirectory, SyncPersistence over a MemoryStorage, and the
// application callback bridge.
#include "check.h"
#include "fake_bus.h"
#include "fake_sealer.h"
#include "loopback_link.h"
#include "memory_storage.h"
#include "SyncSession.h"
#include "PeerDirectory.h"
#include "ProjectDiscovery.h"
#include "SyncHmac.h"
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
  frame[3] = 12;   // past the last type (Discover = 11)
  CHECK(!parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  frame[3] = 11;
  CHECK(parseFrameHeader(frame, HEADER + TAG, type, bodyLen));
  CHECK(type == Type::Discover);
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


// ---- hashing and project membership -------------------------------------------------------------------

static bool hexEq(const uint8_t *bytes, size_t len, const char *hex) {
  static const char *digits = "0123456789abcdef";
  for (size_t i = 0; i < len; ++i) {
    if (hex[2 * i] != digits[bytes[i] >> 4] || hex[2 * i + 1] != digits[bytes[i] & 0x0f]) return false;
  }
  return hex[2 * len] == 0;
}

static void sha256_and_hmac_known_answers() {
  uint8_t out[32];
  sha256(reinterpret_cast<const uint8_t *>("abc"), 3, out);
  CHECK(hexEq(out, 32, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
  sha256(nullptr, 0, out);
  CHECK(hexEq(out, 32, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
  const char *msg = "what do ya want for nothing?";
  hmacSha256(reinterpret_cast<const uint8_t *>("Jefe"), 4, reinterpret_cast<const uint8_t *>(msg), std::strlen(msg), out);
  CHECK(hexEq(out, 32, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"));
  uint8_t longKey[131];
  std::memset(longKey, 0xaa, sizeof longKey);
  const char *msg2 = "Test Using Larger Than Block-Size Key - Hash Key First";
  hmacSha256(longKey, sizeof longKey, reinterpret_cast<const uint8_t *>(msg2), std::strlen(msg2), out);
  CHECK(hexEq(out, 32, "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"));
}

static void derive_pair_key_is_symmetric_and_bound_to_the_group_key() {
  uint8_t k1[KEY_BYTES], k2[KEY_BYTES], k3[KEY_BYTES];
  ProjectDiscovery::derivePairKey(KEY1, MAC_A, MAC_B, k1);
  ProjectDiscovery::derivePairKey(KEY1, MAC_B, MAC_A, k2);
  ProjectDiscovery::derivePairKey(KEY2, MAC_A, MAC_B, k3);
  CHECK(std::memcmp(k1, k2, KEY_BYTES) == 0);     // both boards derive the same key whatever their order
  CHECK(std::memcmp(k1, k3, KEY_BYTES) != 0);     // another project derives another key
  CHECK(std::memcmp(k1, KEY1, KEY_BYTES) != 0);   // never the group key itself
}

static const char *KEY1_HEX = "0102030405060708090a0b0c0d0e0f10";

static void membership_parses_its_hex_fields_and_refuses_bad_ones() {
  ProjectMembership m;
  CHECK(ProjectMembership::parse("A1B2C3D4E5F6", 3, "left", KEY1_HEX, "DEADBEEF", 2, m));
  CHECK(m.valid);
  CHECK_EQ(m.rev, 3u);
  CHECK_STR(m.role, "left");
  CHECK(std::memcmp(m.id, MAC_A, 6) == 0);
  CHECK(std::memcmp(m.key, KEY1, KEY_BYTES) == 0);
  CHECK_EQ(m.contractHash, 0xDEADBEEFu);
  CHECK_EQ(m.members, 2);
  CHECK(!ProjectMembership::parse("A1B2C3", 3, "left", KEY1_HEX, "DEADBEEF", 2, m));                 // short id
  CHECK(!ProjectMembership::parse("A1B2C3D4E5F6", 3, "left", "0102", "DEADBEEF", 2, m));             // short key
  CHECK(!ProjectMembership::parse("A1B2C3D4E5F6", 3, "", KEY1_HEX, "DEADBEEF", 2, m));               // no role
  CHECK(!ProjectMembership::parse("A1B2C3D4E5F6", 3, "a-role-name-far-too-long-for-us", KEY1_HEX, "DEADBEEF", 2, m));
  CHECK(!ProjectMembership::parse("A1B2C3D4E5F6", 3, "left", KEY1_HEX, "XYZ", 2, m));                // bad hash
  CHECK(!ProjectMembership::parse("", 0, "", "", "", 0, m));                                         // a stock image: no project
  CHECK(!m.valid);
}

static void membership_parses_a_roster_and_refuses_a_malformed_one() {
  ProjectMembership m{};
  CHECK(ProjectMembership::parse("A1B2C3D4E5F6", 3, "left", KEY1_HEX, "DEADBEEF", 2, m));
  CHECK(ProjectMembership::parseRoster("left=A1B2C3D4E5F6;right=a1b2c3d4e5f7", m));
  CHECK_EQ(m.rosterCount, 2u);
  CHECK_STR(m.roster[0].role, "left");
  CHECK_EQ(m.roster[1].mac[5], 0xF7);
  CHECK(m.rosterComplete());
  CHECK(ProjectMembership::parseRoster("", m));          // no roster: nothing pinned
  CHECK_EQ(m.rosterCount, 0u);
  CHECK(!m.rosterComplete());
  CHECK(!ProjectMembership::parseRoster("left=A1B2", m));                  // short address
  CHECK(!ProjectMembership::parseRoster("=A1B2C3D4E5F6", m));             // no role
  CHECK(!ProjectMembership::parseRoster("left=A1B2C3D4E5F6;left=A1B2C3D4E5F7", m));   // a role twice
  CHECK(!ProjectMembership::parseRoster("a=A1B2C3D4E5F6;b=A1B2C3D4E5F7;c=A1B2C3D4E5F8;d=A1B2C3D4E5F9;e=A1B2C3D4E5FA", m));   // more than MAX_PEERS
  CHECK_EQ(m.rosterCount, 0u);   // a refused roster leaves nothing pinned
}

static void discover_body_round_trips_and_keeps_its_limits() {
  ProjectMembership m;
  CHECK(ProjectMembership::parse("A1B2C3D4E5F6", 3, "left", KEY1_HEX, "DEADBEEF", 2, m));
  uint8_t nonce[8] = {1, 2, 3, 4, 5, 6, 7, 8};
  uint8_t body[64];
  const size_t n = ProjectDiscovery::encode(m, 6, nonce, body, sizeof body);
  CHECK_EQ(n, 6u + 2 + 4 + 1 + 1 + 8 + 1 + 4);
  DiscoverMessage d;
  CHECK(ProjectDiscovery::decode(body, n, d));
  CHECK(std::memcmp(d.id, m.id, 6) == 0);
  CHECK_EQ(d.rev, 3u);
  CHECK_EQ(d.contractHash, 0xDEADBEEFu);
  CHECK_EQ(d.members, 2);
  CHECK_EQ(d.channel, 6);
  CHECK(std::memcmp(d.nonce, nonce, 8) == 0);
  CHECK_STR(d.role, "left");
  body[n] = 0;
  CHECK(!ProjectDiscovery::decode(body, n + 1, d));   // trailing byte
  CHECK(!ProjectDiscovery::decode(body, n - 1, d));   // truncated
  CHECK_EQ(ProjectDiscovery::encode(m, 6, nonce, body, n - 1), 0u);   // buffer too small
  std::strcpy(m.role, "abcdefghijklmnopqrstuvw");   // 23 characters, the longest role
  const size_t longest = ProjectDiscovery::encode(m, 6, nonce, body, sizeof body);
  CHECK_EQ(longest, 23u + 23);
  CHECK(longest <= MAX_BODY);
}

static void directory_binds_roles_beside_ids() {
  PeerDirectory dir;
  char id[PEER_ID_CAP];
  CHECK(dir.bindRole(MAC_A, "left"));
  CHECK_STR(dir.roleFor(MAC_A), "left");
  CHECK_STR(dir.roleFor(MAC_B), "");
  CHECK_STR(dir.idFor(MAC_A, id), "ATECH-A1B2C3D4E5F6");   // a role does not change the id
  CHECK(dir.bind("board-a", MAC_A));
  CHECK_STR(dir.roleFor(MAC_A), "left");                   // an id does not change the role
  CHECK_STR(dir.idFor(MAC_A, id), "board-a");
  CHECK(dir.bindRole(MAC_A, "hub"));                       // rebinding replaces
  CHECK_STR(dir.roleFor(MAC_A), "hub");
  CHECK(!dir.bindRole(MAC_A, ""));
  CHECK(!dir.bindRole(MAC_A, "xxxxxxxxxxxxxxxxxxxxxxxx"));   // 24 characters
  CHECK_EQ(dir.boundCount(), 1u);
  dir.unbind(MAC_A);
  CHECK_STR(dir.roleFor(MAC_A), "");
  CHECK_EQ(dir.boundCount(), 0u);
}

// ---- replay marks (V5 Phase 0) ---------------------------------------------------------------------

// A session rig: engine, session, sealer and a loopback link, like the ESP32 wrapper composes them.
struct QuietListener : public SyncListener {};
struct SessionRig {
  LinkBus bus;
  LoopbackLink link;
  FakeSealer sealer;
  QuietListener listener;
  SyncSession session;
  SyncEngine engine;
  SessionRig(const uint8_t *mac) : link(bus, mac), session(engine), engine(session, listener) {
    session.attach(sealer, link);
    engine.begin(mac, 1000, 7);
    engine.addStoredPeer(MAC_A, KEY1, 1, true);
    link.begin(session, 1000);
    link.service(1000, LinkPeerHint{});
  }
};

static std::vector<uint8_t> helloFrom(FakeSealer &sealer) {
  uint8_t body[4] = {1, 2, 3, 4};
  uint8_t frame[MAX_FRAME];
  size_t n = 0;
  sealer.seal(KEY1, Type::Hello, body, sizeof body, frame, sizeof frame, n);
  return std::vector<uint8_t>(frame, frame + n);
}

static void marks_blob_round_trips_and_a_corrupt_blob_is_ignored() {
  FakeSealer peerSealer;
  SessionRig b(MAC_B);
  const std::vector<uint8_t> first = helloFrom(peerSealer), second = helloFrom(peerSealer);
  b.session.onFrame(MAC_A, first.data(), first.size(), 1000);
  b.session.onFrame(MAC_A, second.data(), second.size(), 1000);
  CHECK_EQ(b.session.counters().replays, 0u);
  uint8_t blob[MARKS_BLOB];
  const size_t n = b.session.exportMarks(blob, sizeof blob);
  CHECK(n > 1);
  CHECK_EQ(blob[0], 1);   // one sender
  SessionRig b2(MAC_B);
  CHECK(b2.session.importMarks(blob, n));
  b2.session.onFrame(MAC_A, second.data(), second.size(), 1000);   // recorded before the "reboot"
  CHECK_EQ(b2.session.counters().replays, 1u);
  const std::vector<uint8_t> third = helloFrom(peerSealer);
  b2.session.onFrame(MAC_A, third.data(), third.size(), 1000);     // the live sender goes on
  CHECK_EQ(b2.session.counters().replays, 1u);
  SessionRig b3(MAC_B);
  CHECK(!b3.session.importMarks(blob, n - 1));                      // truncated: ignored
  uint8_t bogus[MARKS_BLOB];
  std::memcpy(bogus, blob, n);
  bogus[0] = 200;                                                    // more senders than fit
  CHECK(!b3.session.importMarks(bogus, n));
  b3.session.onFrame(MAC_A, second.data(), second.size(), 1000);
  CHECK_EQ(b3.session.counters().replays, 0u);                      // nothing was imported
}

static void persistence_stages_and_loads_marks() {
  FakeSealer peerSealer;
  SessionRig b(MAC_B);
  SyncPersistence pb(b.engine);
  MemoryStorage mem;
  b.session.marksStaged(1000);
  const std::vector<uint8_t> first = helloFrom(peerSealer);
  b.session.onFrame(MAC_A, first.data(), first.size(), 1000);
  pb.stageMarks(b.session, 1500);
  CHECK(!pb.pending());                                              // not due yet
  pb.stageMarks(b.session, 1000 + MARKS_INTERVAL_MS);
  CHECK(pb.pending());
  CHECK(pb.flush(mem));
  CHECK(mem.has("ivmarks"));
  CHECK(!b.session.marksDue(1000 + MARKS_INTERVAL_MS + 100));      // staged: nothing due
  SessionRig b2(MAC_B);
  SyncPersistence pb2(b2.engine);
  pb2.loadMarks(mem, b2.session);
  b2.session.onFrame(MAC_A, first.data(), first.size(), 2000);
  CHECK_EQ(b2.session.counters().replays, 1u);
}

static void persistence_project_record_round_trip() {
  MemoryStorage mem;
  World w;
  Node a(w.bus, MAC_A, &w.now, 1);
  SyncPersistence pa(a.engine);
  uint8_t id[6] = {};
  uint16_t rev = 0;
  uint32_t hash = 0;
  CHECK(!pa.loadProject(mem, id, rev, hash));
  CHECK(pa.saveProject(mem, MAC_B, 7, 0xCAFEBABEu));
  CHECK(pa.loadProject(mem, id, rev, hash));
  CHECK(std::memcmp(id, MAC_B, 6) == 0);
  CHECK_EQ(rev, 7u);
  CHECK_EQ(hash, 0xCAFEBABEu);
  const uint8_t bad[3] = {1, 2, 3};
  mem.save("project", bad, sizeof bad);
  CHECK(!pa.loadProject(mem, id, rev, hash));
}

int main() {
  RUN(frame_header_round_trip);
  RUN(frame_header_rejects_bad_magic_version_length_and_type);
  RUN(fake_sealer_round_trip_and_tamper);
  RUN(peer_directory_defaults_and_bindings);
  RUN(persistence_round_trip_through_memory_storage);
  RUN(persistence_ignores_corrupt_blobs_and_removes_empty_tables);
  RUN(app_bridge_registers_before_attach_and_caps_at_four);
  RUN(sha256_and_hmac_known_answers);
  RUN(derive_pair_key_is_symmetric_and_bound_to_the_group_key);
  RUN(membership_parses_its_hex_fields_and_refuses_bad_ones);
  RUN(membership_parses_a_roster_and_refuses_a_malformed_one);
  RUN(discover_body_round_trips_and_keeps_its_limits);
  RUN(directory_binds_roles_beside_ids);
  RUN(persistence_project_record_round_trip);
  RUN(marks_blob_round_trips_and_a_corrupt_blob_is_ignored);
  RUN(persistence_stages_and_loads_marks);
  return report("support_test");
}
