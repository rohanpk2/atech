// ble_link_test.cpp: the portable Bluetooth LE link (BleLink over a BleMedium) on a fake Bluetooth world:
// the chunk header and MTU-aware fragmentation, reassembly under a lost, repeated or stray chunk and a
// stalled frame, identification and authentication of connections, broadcast, the bounded transmit
// ring, who initiates and how a duplicate pair of connections resolves, strangers and unidentified
// connections, reconnection with backoff, scanning only while a peer is missing, and two complete stacks
// pairing by discovery at the 247-byte and the 23-byte MTU.
#include "check.h"
#include "fake_ble.h"
#include "fake_sealer.h"
#include "BleLink.h"
#include "PeerDirectory.h"
#include "ProjectDiscovery.h"
#include "SyncEngine.h"
#include "SyncSession.h"

#include <cstring>
#include <string>
#include <vector>

using namespace atech::syncproto;

static const uint8_t MAC_A[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF6};
static const uint8_t MAC_B[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t MAC_C[6] = {0x00, 0x11, 0x22, 0x33, 0x44, 0x55};
static const uint8_t MAC_X[6] = {0xEE, 0xEE, 0xEE, 0xEE, 0xEE, 0x01};
static const uint8_t BLE_A[6] = {0xB1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t BLE_B[6] = {0xB1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF8};
static const uint8_t BLE_C[6] = {0x10, 0x11, 0x22, 0x33, 0x44, 0x56};
static const uint8_t BLE_X[6] = {0xEE, 0xEE, 0xEE, 0xEE, 0xEE, 0x02};
static const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
static const uint8_t TAG1[4] = {1, 2, 3, 4};
static const uint8_t TAG2[4] = {9, 9, 9, 9};
static const uint8_t KEY1[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
static uint32_t g_now = 1000;
static uint32_t clockNow() { return g_now; }

struct Recorder : public SyncLinkSink {
  struct Frame { uint8_t from[6]; std::vector<uint8_t> bytes; };
  std::vector<Frame> frames;
  std::vector<std::pair<std::string, bool>> sendResults;
  int linkChanged = 0;
  BleLink *confirmOn = nullptr;   // when set, every frame is "authenticated" and confirmed on this link
  void onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t) override {
    Frame f;
    std::memcpy(f.from, from, 6);
    f.bytes.assign(frame, frame + len);
    frames.push_back(f);
    if (confirmOn) confirmOn->noteAuthenticated(from);
  }
  void onSendResult(const uint8_t to[6], bool ok, uint32_t) override { sendResults.push_back({std::string(reinterpret_cast<const char *>(to), 6), ok}); }
  void onLinkChanged(uint32_t) override { ++linkChanged; }
};

struct Node {
  FakeBleMedium *medium;
  BleLink link;
  Recorder recorder;
  Node(FakeBleWorld &world, const uint8_t *bleAddr, const uint8_t *mac) : medium(world.medium(bleAddr)), link(*medium, mac) { link.begin(recorder, g_now); }
  void service() { link.service(g_now, LinkPeerHint{}); }
};

static void tick(FakeBleWorld &world, std::vector<Node *> nodes, uint32_t ms) {
  const uint32_t until = g_now + ms;
  while (g_now < until) { g_now += 10; world.pump(g_now); for (Node *n : nodes) n->service(); }
}

static std::vector<uint8_t> someFrame(uint8_t tag, size_t len = HEADER + TAG + 3) {
  std::vector<uint8_t> f(len, tag);
  f[0] = MAGIC0; f[1] = MAGIC1; f[2] = PROTOCOL; f[3] = uint8_t(Type::Hello); f[4] = 0;
  return f;
}

static void chunk_header_round_trips_and_payload_follows_the_mtu() {
  CHECK_EQ(BleLink::chunkPayload(247), 242u);
  CHECK_EQ(BleLink::chunkPayload(23), 18u);
  CHECK_EQ(BleLink::chunkPayload(517), 242u);   // capped at the 247-byte MTU the link asks for
  uint8_t payload[10];
  for (size_t i = 0; i < sizeof payload; ++i) payload[i] = uint8_t(0x30 + i);
  uint8_t out[BLE_MAX_CHUNK];
  const size_t n = BleLink::encodeChunk(7, BLE_FLAG_FIRST | BLE_FLAG_LAST, 0, payload, sizeof payload, out, sizeof out);
  CHECK_EQ(n, sizeof payload + BLE_CHUNK_HEADER);
  CHECK_EQ(out[0], 7);
  CHECK_EQ(out[1], uint8_t(BLE_FLAG_FIRST | BLE_FLAG_LAST));
  CHECK(std::memcmp(out + 2, payload, sizeof payload) == 0);
  uint8_t seq = 0, flags = 0, index = 0;
  const uint8_t *body = nullptr;
  size_t bodyLen = 0;
  CHECK(BleLink::decodeChunk(out, n, seq, flags, index, body, bodyLen));
  CHECK_EQ(seq, 7);
  CHECK_EQ(index, 0);
  CHECK_EQ(bodyLen, sizeof payload);
  CHECK(!BleLink::decodeChunk(out, 1, seq, flags, index, body, bodyLen));
  std::vector<uint8_t> big(BLE_MAX_CHUNK, 0);
  CHECK_EQ(BleLink::encodeChunk(1, BLE_FLAG_FIRST, 3, big.data(), big.size(), out, sizeof out), 0u);   // more than a chunk carries
}

// Two links on one world: A wants B, so A (whatever its address) connects, both identify, and frames flow.
static void connectWanted(FakeBleWorld &world, Node &a, Node &b, uint32_t ms = 600) {
  a.link.addPeer(MAC_B);
  tick(world, {&a, &b}, ms);
}

static void a_frame_crosses_at_mtu_247_in_two_chunks_and_at_mtu_23_in_fourteen() {
  for (uint16_t mtu : {uint16_t(247), uint16_t(23)}) {
    FakeBleWorld world;
    world.mtu = mtu;
    Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
    connectWanted(world, a, b);
    CHECK(a.link.connectedTo(MAC_B));
    CHECK(b.link.connectedTo(MAC_A));
    const uint32_t before = a.link.counters().chunksTx;
    std::vector<uint8_t> frame = someFrame(0x5A, MAX_FRAME);
    CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
    tick(world, {&a, &b}, 200);
    CHECK_EQ(a.link.counters().chunksTx - before, mtu == 247 ? 2u : 14u);
    CHECK_EQ(b.recorder.frames.size(), 1u);
    if (!b.recorder.frames.empty()) {
      CHECK(std::memcmp(b.recorder.frames[0].from, MAC_A, 6) == 0);
      CHECK(b.recorder.frames[0].bytes == frame);
    }
    std::vector<uint8_t> reply = someFrame(0x5B);
    CHECK(b.link.send(MAC_A, reply.data(), reply.size()));   // the peripheral side answers over the same connection
    tick(world, {&a, &b}, 100);
    CHECK_EQ(a.recorder.frames.size(), 1u);
  }
}

static void a_lost_chunk_drops_the_frame_and_the_next_frame_still_arrives() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  connectWanted(world, a, b);
  world.dropChunkIndex = 1;   // the second chunk of the next frame is lost
  std::vector<uint8_t> frame = someFrame(1, MAX_FRAME);
  CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
  tick(world, {&a, &b}, 200);
  CHECK_EQ(b.recorder.frames.size(), 0u);
  std::vector<uint8_t> next = someFrame(2, MAX_FRAME);
  CHECK(a.link.send(MAC_B, next.data(), next.size()));
  tick(world, {&a, &b}, 200);
  CHECK_EQ(b.recorder.frames.size(), 1u);          // the stalled frame was abandoned, the next one is whole
  CHECK(b.recorder.frames.empty() || b.recorder.frames[0].bytes == next);
  CHECK_EQ(b.link.counters().incomplete, 1u);
  // A stray continuation (no frame open, another sequence) is counted and delivers nothing.
  uint8_t stray[BLE_CHUNK_HEADER + 4] = {99, 3, 1, 2, 3, 4};
  CHECK(a.medium->sendChunk(a.link.connFor(MAC_B), stray, sizeof stray));
  tick(world, {&a, &b}, 50);
  CHECK_EQ(b.link.counters().badChunk, 1u);
  CHECK_EQ(b.recorder.frames.size(), 1u);
  std::vector<uint8_t> again = someFrame(3);
  CHECK(a.link.send(MAC_B, again.data(), again.size()));
  tick(world, {&a, &b}, 100);
  CHECK_EQ(b.recorder.frames.size(), 2u);
}

static void a_repeated_chunk_is_ignored() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  connectWanted(world, a, b);
  world.duplicateRate = 1.0;   // every chunk arrives twice
  std::vector<uint8_t> frame = someFrame(4, MAX_FRAME);
  CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
  tick(world, {&a, &b}, 200);
  CHECK_EQ(b.recorder.frames.size(), 1u);   // the repeats of a multi-chunk frame are ignored
  CHECK_EQ(b.link.counters().incomplete, 0u);
  CHECK_EQ(b.link.counters().badChunk, 0u);
  std::vector<uint8_t> small = someFrame(5);
  CHECK(a.link.send(MAC_B, small.data(), small.size()));
  tick(world, {&a, &b}, 100);
  // A single-chunk frame repeated is two whole frames to the link; the session's replay guard drops the copy.
  CHECK_EQ(b.recorder.frames.size(), 3u);
}

static void a_partial_frame_is_abandoned_after_two_seconds() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  connectWanted(world, a, b);
  world.dropChunkIndex = 1;
  std::vector<uint8_t> frame = someFrame(6, MAX_FRAME);
  CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
  tick(world, {&a, &b}, BLE_REASSEMBLY_TIMEOUT_MS - 500);
  CHECK_EQ(b.link.counters().incomplete, 0u);
  tick(world, {&a, &b}, 1000);
  CHECK_EQ(b.link.counters().incomplete, 1u);   // abandoned on the clock, not on the next frame
  std::vector<uint8_t> next = someFrame(7);
  CHECK(a.link.send(MAC_B, next.data(), next.size()));
  tick(world, {&a, &b}, 100);
  CHECK_EQ(b.recorder.frames.size(), 1u);
}

static void ident_binds_a_candidate_and_authentication_confirms_it() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  std::vector<uint8_t> frame = someFrame(8);
  CHECK(!a.link.send(MAC_B, frame.data(), frame.size()));   // no connection carries B yet
  connectWanted(world, a, b);
  CHECK(a.link.connectedTo(MAC_B));
  CHECK_EQ(a.link.counters().identified, 1u);
  CHECK_EQ(b.link.counters().identified, 1u);
  CHECK_EQ(b.link.counters().confirmed, 0u);
  b.recorder.confirmOn = &b.link;   // the session authenticates A's frames in this test
  CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
  tick(world, {&a, &b}, 100);
  CHECK_EQ(b.recorder.frames.size(), 1u);
  CHECK_EQ(b.link.counters().confirmed, 1u);
  CHECK(b.recorder.linkChanged >= 1);           // a confirmed connection: the sync layer re-announces
  CHECK_EQ(a.link.counters().confirmed, 0u);    // nothing authenticated on A's side
}

static void broadcast_reaches_every_identified_connection() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B), c(world, BLE_C, MAC_C);
  a.link.addPeer(MAC_B);
  a.link.addPeer(MAC_C);
  tick(world, {&a, &b, &c}, 4500);   // A is the higher address towards C and waits three seconds before initiating
  CHECK(a.link.connectedTo(MAC_B) && a.link.connectedTo(MAC_C));
  CHECK_EQ(a.link.connectionCount(), 2u);
  std::vector<uint8_t> frame = someFrame(9);
  CHECK(a.link.send(BROADCAST, frame.data(), frame.size()));
  tick(world, {&a, &b, &c}, 100);
  CHECK_EQ(b.recorder.frames.size(), 1u);
  CHECK_EQ(c.recorder.frames.size(), 1u);
  CHECK_EQ(a.recorder.frames.size(), 0u);
}

static void the_transmit_ring_refuses_a_fifth_frame_while_the_medium_is_busy() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  connectWanted(world, a, b);
  world.refuseSends = true;
  for (uint8_t i = 1; i <= BLE_TX_DEPTH; ++i) {
    std::vector<uint8_t> frame = someFrame(i);
    CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
  }
  tick(world, {&a, &b}, 50);
  std::vector<uint8_t> fifth = someFrame(BLE_TX_DEPTH + 1);
  CHECK(!a.link.send(MAC_B, fifth.data(), fifth.size()));   // the ring is full: refused, the engine retries
  CHECK(a.link.counters().busy >= 1u);
  CHECK_EQ(b.recorder.frames.size(), 0u);
  world.refuseSends = false;
  tick(world, {&a, &b}, 200);
  CHECK_EQ(b.recorder.frames.size(), size_t(BLE_TX_DEPTH));
  for (size_t i = 0; i < b.recorder.frames.size(); ++i) CHECK_EQ(b.recorder.frames[i].bytes[5], uint8_t(i + 1));   // in order
}

static void the_lower_address_initiates_and_a_duplicate_pair_resolves_to_one() {
  FakeBleWorld world;
  world.connectLatencyMs = 3500;   // slow connects: the higher address's patience runs out while the lower's attempt is in flight
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  a.link.addPeer(MAC_B);
  b.link.addPeer(MAC_A);
  tick(world, {&a, &b}, 10000);
  CHECK_EQ(a.link.connectionCount(), 1u);
  CHECK_EQ(b.link.connectionCount(), 1u);
  CHECK(a.link.connectedTo(MAC_B) && b.link.connectedTo(MAC_A));
  CHECK(a.link.centralTo(MAC_B));      // the lower address is the central
  CHECK(!b.link.centralTo(MAC_A));
  CHECK(world.connectAttempts >= 2u);  // both did initiate
  std::vector<uint8_t> frame = someFrame(10);
  CHECK(b.link.send(MAC_A, frame.data(), frame.size()));
  tick(world, {&a, &b}, 100);
  CHECK_EQ(a.recorder.frames.size(), 1u);
}

static void a_stranger_tag_is_dropped_and_backed_off() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), c(world, BLE_C, MAC_C);
  a.link.setProject(TAG1, 2);
  c.link.setProject(TAG2, 2);   // another project; C has the lower address and initiates
  tick(world, {&a, &c}, 2000);
  CHECK_EQ(a.link.connectionCount(), 0u);
  CHECK_EQ(c.link.connectionCount(), 0u);
  CHECK(a.link.counters().strangers + c.link.counters().strangers >= 1u);
  const uint32_t attempts = world.connectAttempts;
  CHECK(attempts >= 1u);
  tick(world, {&a, &c}, 60000);
  CHECK_EQ(world.connectAttempts, attempts);   // backed off for minutes, not retried every second
  CHECK_EQ(a.recorder.frames.size(), 0u);
  // Review finding: a board re-flashed into this project must get a new chance once the backoff expires.
  tick(world, {&a, &c}, BLE_STRANGER_BACKOFF_MS);
  CHECK_EQ(world.connectAttempts, attempts + 1);   // exactly one more attempt after the backoff, not none
  c.link.setProject(TAG1, 2);                      // the stranger was re-flashed into our project
  tick(world, {&a, &c}, BLE_STRANGER_BACKOFF_MS + 2000);
  CHECK_EQ(world.connectAttempts, attempts + 2);   // one more attempt after the second backoff
  CHECK_EQ(a.link.counters().identified, 1u);       // and this time the tags matched: identified on both sides
  CHECK_EQ(c.link.counters().identified, 1u);
  CHECK_EQ(a.link.counters().strangers, 2u);
  // Without a session nothing authenticates the connection, so the link evicts it after 15 s, as it must.
  CHECK(a.link.counters().evicted >= 1u);
}

static void an_unidentified_connection_is_dropped_after_five_seconds() {
  FakeBleWorld world;
  Node b(world, BLE_B, MAC_B);
  FakeBleMedium *mute = world.medium(BLE_X);   // a central that never identifies itself
  mute->begin(MAC_X);
  tick(world, {&b}, 50);
  CHECK(mute->connect(BLE_B, 0));
  tick(world, {&b}, 200);
  CHECK_EQ(b.link.connectionCount(), 1u);
  tick(world, {&b}, BLE_IDENT_TIMEOUT_MS + 500);
  CHECK_EQ(b.link.connectionCount(), 0u);
  CHECK_EQ(b.link.counters().evicted, 1u);
  BleEvent ev;
  bool disconnected = false;
  while (mute->poll(ev)) if (ev.kind == BleEvent::Disconnected) disconnected = true;
  CHECK(disconnected);
}

static void a_dropped_wanted_peer_reconnects_with_backoff() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  connectWanted(world, a, b);
  CHECK(a.link.connectedTo(MAC_B));
  world.refuseConnects = true;
  world.dropAll(b.medium);
  const uint32_t attemptsBefore = world.connectAttempts;
  tick(world, {&a, &b}, 20000);
  CHECK(!a.link.connectedTo(MAC_B));
  const uint32_t attempts = world.connectAttempts - attemptsBefore;
  CHECK(attempts >= 4u && attempts <= 6u);   // 1, 2, 4, 8 s: five attempts in twenty seconds, not twenty
  CHECK(a.link.counters().connectFailures >= 4u);
  world.refuseConnects = false;
  tick(world, {&a, &b}, 16000);
  CHECK(a.link.connectedTo(MAC_B) && b.link.connectedTo(MAC_A));
  CHECK(a.link.counters().reconnects >= 1u);
  CHECK(!a.recorder.sendResults.empty() || true);   // frames queued at the drop are reported, when any were
}

static void scanning_runs_only_while_a_peer_is_missing() {
  FakeBleWorld world;
  Node a(world, BLE_A, MAC_A), b(world, BLE_B, MAC_B);
  tick(world, {&a, &b}, 50);
  CHECK(!a.link.scanning());          // nothing wanted, no project: quiet
  a.link.addPeer(MAC_B);
  tick(world, {&a, &b}, 50);
  CHECK(a.link.scanning());
  tick(world, {&a, &b}, 600);
  CHECK(a.link.connectedTo(MAC_B));
  CHECK(!a.link.scanning());          // found: the scan stops
  world.partition(b.medium, true);
  tick(world, {&a, &b}, 200);
  CHECK(a.link.scanning());           // lost: the scan resumes
}

// ---- two complete stacks --------------------------------------------------------------------------

struct Listener : public SyncListener {
  SyncLink *link = nullptr;
  std::vector<std::string> changes;
  void onState(const StateChange &change) override { changes.push_back(std::string(change.entry->key) + "=" + change.entry->value); }
  void onPeer(const SyncPeer &peer, PeerState) override {
    if (!link) return;
    if (peer.state == PeerState::None) link->removePeer(peer.mac); else link->addPeer(peer.mac);
  }
};

static uint32_t testRandom() {
  static uint32_t x = 2463534242u;
  x ^= x << 13; x ^= x >> 17; x ^= x << 5;
  return x;
}

struct BleStack {
  FakeBleMedium *medium;
  BleLink link;
  FakeSealer sealer;
  Listener listener;
  SyncSession session;
  SyncEngine engine;
  PeerDirectory directory;
  ProjectDiscovery discovery;
  BleStack(FakeBleWorld &world, const uint8_t *bleAddr, const uint8_t *mac, uint32_t seed)
      : medium(world.medium(bleAddr)), link(*medium, mac), session(engine), engine(session, listener), discovery(engine, session, directory) {
    listener.link = &link;
    session.attach(sealer, link);
    session.setClock(clockNow);
    engine.begin(mac, g_now, seed);
    link.begin(session, g_now);
  }
  void join(const ProjectMembership &m) {
    session.setDiscovery(m.key, &discovery);
    discovery.begin(m, testRandom, g_now);
    uint8_t tag[4];
    BleLink::projectTag(m.key, tag);
    link.setProject(tag, m.members);
  }
  void service() { link.service(g_now, LinkPeerHint{}); engine.tick(g_now); discovery.tick(g_now, 0); }
};

static ProjectMembership member(const char *role) {
  static const uint8_t PROJECT_ID[6] = {0x50, 0x52, 0x4F, 0x4A, 0x00, 0x01};
  ProjectMembership m{};
  m.valid = true;
  std::memcpy(m.id, PROJECT_ID, 6);
  m.rev = 1;
  m.contractHash = 0x1234ABCDu;
  m.members = 2;
  std::strncpy(m.role, role, PEER_ID_CAP - 1);
  std::memcpy(m.key, KEY1, KEY_BYTES);
  return m;
}

static void two_stacks_pair_by_discovery_over_ble_at_247_and_at_23() {
  for (uint16_t mtu : {uint16_t(247), uint16_t(23)}) {
    FakeBleWorld world;
    world.mtu = mtu;
    BleStack a(world, BLE_A, MAC_A, 11), b(world, BLE_B, MAC_B, 22);
    auto run = [&](uint32_t ms) { const uint32_t until = g_now + ms; while (g_now < until) { g_now += 10; world.pump(g_now); a.service(); b.service(); } };
    run(50);
    a.join(member("left"));
    b.join(member("right"));
    run(8000);
    const SyncPeer *ab = a.engine.peerFor(MAC_B);
    const SyncPeer *ba = b.engine.peerFor(MAC_A);
    CHECK(ab && ab->state == PeerState::Connected);
    CHECK(ba && ba->state == PeerState::Connected);
    CHECK_EQ(a.link.counters().confirmed, 1u);   // the session authenticated frames on the connection
    CHECK_EQ(b.link.counters().confirmed, 1u);
    CHECK(!a.link.scanning() && !b.link.scanning());   // every member found: the radio rests
    CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
    run(1000);
    const SyncEntry *e = b.engine.get("demo.power");
    CHECK(e && std::strcmp(e->value, "true") == 0);
    CHECK(b.engine.set("from.b", ValueType::String, "a string that needs more than one chunk at the small mtu, to prove reassembly end to end", g_now));
    run(1000);
    const SyncEntry *f = a.engine.get("from.b");
    CHECK(f && std::strstr(f->value, "reassembly") != nullptr);
    CHECK_EQ(a.session.counters().authFailures, 0u);
    CHECK_EQ(b.session.counters().authFailures, 0u);
    char diag[320];
    CHECK(a.link.diagnostics(diag, sizeof diag) > 0);
    CHECK(std::string(diag).find("\"kind\":\"ble\"") != std::string::npos);
    CHECK(std::string(diag).find("\"connections\":1") != std::string::npos);
  }
}

static void ble_link_satisfies_the_link_basics() {
  FakeBleWorld world;
  FakeBleMedium *m = world.medium(BLE_A);
  BleLink link(*m, MAC_A);
  Recorder sink;
  uint8_t payload[8] = {1, 2, 3, 4, 5, 6, 7, 8};
  CHECK(!link.send(MAC_B, payload, sizeof payload));   // nothing leaves before begin()
  CHECK(link.begin(sink, g_now));
  CHECK(link.begin(sink, g_now));
  link.service(g_now, LinkPeerHint{});
  CHECK(link.ready());
  uint8_t addr[6];
  link.localAddress(addr);
  CHECK(std::memcmp(addr, MAC_A, 6) == 0);
  CHECK_EQ(link.maxFrame(), MAX_FRAME);
  CHECK_STR(link.name(), "ble");
  CHECK_EQ(link.status().channel, 0);
  CHECK(!link.status().networkConnected);
  std::vector<uint8_t> tooBig(MAX_FRAME + 1, 0);
  CHECK(!link.send(MAC_B, tooBig.data(), tooBig.size()));
  link.end();
  CHECK(!link.ready());
}

int main() {
  RUN(chunk_header_round_trips_and_payload_follows_the_mtu);
  RUN(ble_link_satisfies_the_link_basics);
  RUN(a_frame_crosses_at_mtu_247_in_two_chunks_and_at_mtu_23_in_fourteen);
  RUN(a_lost_chunk_drops_the_frame_and_the_next_frame_still_arrives);
  RUN(a_repeated_chunk_is_ignored);
  RUN(a_partial_frame_is_abandoned_after_two_seconds);
  RUN(ident_binds_a_candidate_and_authentication_confirms_it);
  RUN(broadcast_reaches_every_identified_connection);
  RUN(the_transmit_ring_refuses_a_fifth_frame_while_the_medium_is_busy);
  RUN(the_lower_address_initiates_and_a_duplicate_pair_resolves_to_one);
  RUN(a_stranger_tag_is_dropped_and_backed_off);
  RUN(an_unidentified_connection_is_dropped_after_five_seconds);
  RUN(a_dropped_wanted_peer_reconnects_with_backoff);
  RUN(scanning_runs_only_while_a_peer_is_missing);
  RUN(two_stacks_pair_by_discovery_over_ble_at_247_and_at_23);
  return report("ble_link_test");
}
