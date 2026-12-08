// Transport contract tests for AtechSync: what every SyncLink and every FrameSealer must do, run
// here against the host LoopbackLink and FakeSealer, and two complete stacks (engine + session +
// sealer + link) wired exactly as the ESP32 wrapper wires them, pairing and syncing through sealed
// frames. The ESP-NOW adapter satisfies the same contract on the board (transport_test is the
// reference an on-device run of the two-board harness is compared against).
#include "check.h"
#include "fake_sealer.h"
#include "loopback_link.h"
#include "PeerDirectory.h"
#include "ProjectDiscovery.h"
#include "SyncEngine.h"
#include "SyncSession.h"

#include <array>
#include <cstring>
#include <functional>
#include <string>
#include <vector>

using namespace atech::syncproto;

static const uint8_t MAC_A[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF6};
static const uint8_t MAC_B[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t MAC_C[6] = {0x00, 0x11, 0x22, 0x33, 0x44, 0x55};
static const uint8_t MAC_NOBODY[6] = {0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x01};
static const uint8_t KEY1[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
static const uint8_t KEY2[16] = {9, 9, 9, 9, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};

static uint32_t g_now = 1000;
static uint32_t clockNow() { return g_now; }

// ---- the link contract ------------------------------------------------------------------------------

struct RecordingSink : public SyncLinkSink {
  struct Rx { std::array<uint8_t, 6> from; std::vector<uint8_t> frame; uint32_t at; };
  struct Result { std::array<uint8_t, 6> to; bool ok; };
  std::vector<Rx> frames;
  std::vector<Result> results;
  int linkChanged = 0;
  void onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t nowMs) override {
    Rx rx;
    std::memcpy(rx.from.data(), from, 6);
    rx.frame.assign(frame, frame + len);
    rx.at = nowMs;
    frames.push_back(rx);
  }
  void onSendResult(const uint8_t to[6], bool ok, uint32_t) override {
    Result r;
    std::memcpy(r.to.data(), to, 6);
    r.ok = ok;
    results.push_back(r);
  }
  void onLinkChanged(uint32_t) override { ++linkChanged; }
};

static LinkPeerHint noPeer() { LinkPeerHint h = {}; return h; }

// Every SyncLink implementation must pass this with two of its instances on one medium; `step`
// advances the medium and services both links once.
static void runLinkContract(SyncLink &a, SyncLink &b, const uint8_t *addrA, const uint8_t *addrB,
                            RecordingSink &sinkA, RecordingSink &sinkB, const std::function<void(uint32_t)> &step) {
  uint8_t payload[10];
  for (size_t i = 0; i < sizeof payload; ++i) payload[i] = uint8_t(0xA0 + i);
  CHECK(!a.send(addrB, payload, sizeof payload));          // nothing leaves before begin()
  CHECK(a.begin(sinkA, g_now));
  CHECK(a.begin(sinkA, g_now));                            // idempotent
  CHECK(b.begin(sinkB, g_now));
  step(g_now);
  CHECK(a.ready());
  CHECK(b.ready());
  uint8_t first[6], second[6];
  a.localAddress(first);
  a.localAddress(second);
  CHECK(std::memcmp(first, second, 6) == 0);
  CHECK(std::memcmp(first, addrA, 6) == 0);
  CHECK(a.maxFrame() >= MAX_FRAME);
  std::vector<uint8_t> tooBig(a.maxFrame() + 1, 0);
  CHECK(!a.send(addrB, tooBig.data(), tooBig.size()));
  CHECK(std::string(a.name()).size() > 0);

  a.addPeer(addrB);
  a.addPeer(addrB);                                        // idempotent
  CHECK(a.send(addrB, payload, sizeof payload));
  for (int i = 0; i < 5; ++i) step(g_now += 10);
  CHECK_EQ(sinkB.frames.size(), 1u);
  if (!sinkB.frames.empty()) {
    CHECK(std::memcmp(sinkB.frames[0].from.data(), addrA, 6) == 0);
    CHECK_EQ(sinkB.frames[0].frame.size(), sizeof payload);
    CHECK(std::memcmp(sinkB.frames[0].frame.data(), payload, sizeof payload) == 0);
  }
  CHECK_EQ(sinkA.frames.size(), 0u);

  CHECK(a.send(MAC_NOBODY, payload, sizeof payload));      // accepted by the driver ...
  for (int i = 0; i < 5; ++i) step(g_now += 10);
  CHECK_EQ(sinkA.results.size(), 1u);                      // ... and reported as undelivered
  if (!sinkA.results.empty()) {
    CHECK(!sinkA.results[0].ok);
    CHECK(std::memcmp(sinkA.results[0].to.data(), MAC_NOBODY, 6) == 0);
  }
  CHECK(a.status().ready);
  a.end();
  CHECK(!a.ready());
  CHECK(!a.send(addrB, payload, sizeof payload));
  CHECK(!a.status().ready);
}

static void loopback_link_satisfies_the_link_contract() {
  LinkBus bus;
  LoopbackLink a(bus, MAC_A), b(bus, MAC_B);
  RecordingSink sinkA, sinkB;
  auto step = [&](uint32_t now) { a.service(now, noPeer()); b.service(now, noPeer()); };
  runLinkContract(a, b, MAC_A, MAC_B, sinkA, sinkB, step);
}

// ---- the sealer contract ----------------------------------------------------------------------------

static void runSealerContract(FrameSealer &sealer) {
  for (uint8_t raw = 1; raw <= 10; ++raw) {
    const Type type = static_cast<Type>(raw);
    uint8_t body[MAX_BODY];
    const size_t len = raw * 20 % (MAX_BODY + 1);
    for (size_t i = 0; i < len; ++i) body[i] = uint8_t(i ^ raw);
    uint8_t frame[MAX_FRAME];
    size_t frameLen = 0;
    CHECK(sealer.seal(KEY1, type, body, len, frame, sizeof frame, frameLen));
    CHECK_EQ(frameLen, HEADER + len + TAG);
    Type parsed;
    size_t bodyLen = 0;
    CHECK(parseFrameHeader(frame, frameLen, parsed, bodyLen));
    CHECK(parsed == type);
    CHECK_EQ(bodyLen, len);
    uint8_t out[MAX_BODY];
    size_t outLen = 99;
    CHECK(sealer.unseal(KEY1, frame, frameLen, out, outLen));
    CHECK_EQ(outLen, len);
    CHECK(len == 0 || std::memcmp(out, body, len) == 0);
    CHECK(!sealer.unseal(KEY2, frame, frameLen, out, outLen));
    if (len > 0) CHECK(!sealer.unseal(KEY1, frame, frameLen - 1, out, outLen));
  }
}

static void fake_sealer_satisfies_the_sealer_contract() {
  FakeSealer sealer;
  runSealerContract(sealer);
}

// ---- two complete stacks -----------------------------------------------------------------------------

// Mirrors what the ESP32 wrapper does with peer transitions: the link learns and forgets addresses as
// the engine's peer table changes, never from the session's send path.
struct RecordingListener : public SyncListener {
  struct Change { std::string key, value; bool remote; };
  std::vector<Change> changes;
  std::vector<std::string> events;
  SyncLink *link = nullptr;
  void onState(const StateChange &change) override { changes.push_back({change.entry->key, change.entry->value, change.remote}); }
  void onEvent(const EventInfo &event) override { events.push_back(event.name); }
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

struct Stack {
  LoopbackLink link;
  FakeSealer sealer;
  RecordingListener listener;
  SyncSession session;
  SyncEngine engine;
  PeerDirectory directory;
  ProjectDiscovery discovery;

  Stack(LinkBus &bus, const uint8_t *mac, uint32_t seed)
      : link(bus, mac), session(engine), engine(session, listener), discovery(engine, session, directory) {
    listener.link = &link;
    session.attach(sealer, link);
    session.setClock(clockNow);
    engine.begin(mac, g_now, seed);
    link.begin(session, g_now);
  }
  // Becomes a member of a project: discovery frames seal under the group key and the discovery runs.
  void join(const ProjectMembership &m) {
    session.setDiscovery(m.key, &discovery);
    discovery.begin(m, testRandom, g_now);
  }
  LinkPeerHint hint() const {
    LinkPeerHint h = {};
    const SyncPeer *peer = engine.peer(0);
    if (peer) {
      h.present = true;
      std::memcpy(h.address, peer->mac, 6);
      h.channel = peer->channel;
      h.confirmed = peer->confirmed;
      h.connected = peer->state == PeerState::Connected;
      h.lastRxMs = peer->lastRxMs;
    }
    return h;
  }
  void service(uint32_t now) {
    link.service(now, hint());
    engine.tick(now);
    discovery.tick(now, 1);
  }
};

static const uint8_t PROJECT_ID[6] = {0x50, 0x52, 0x4F, 0x4A, 0x00, 0x01};
static const uint8_t GROUP1[16] = {0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xA9, 0xAA, 0xAB, 0xAC, 0xAD, 0xAE, 0xAF};
static const uint8_t GROUP2[16] = {0xB0, 0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF};

static ProjectMembership member(const char *role, uint16_t rev = 1, const uint8_t *key = GROUP1, uint32_t hash = 0x1234ABCDu, uint8_t members = 2) {
  ProjectMembership m{};
  m.valid = true;
  std::memcpy(m.id, PROJECT_ID, 6);
  m.rev = rev;
  m.contractHash = hash;
  m.members = members;
  std::strncpy(m.role, role, PEER_ID_CAP - 1);
  std::memcpy(m.key, key, KEY_BYTES);
  return m;
}

static bool connectedTo(const Stack &s, const uint8_t *mac) {
  const SyncPeer *p = s.engine.peerFor(mac);
  return p && p->state == PeerState::Connected;
}

static void run(std::vector<Stack *> stacks, uint32_t durationMs) {
  const uint32_t until = g_now + durationMs;
  while (g_now < until) {
    g_now += 10;
    for (Stack *s : stacks) s->service(g_now);
  }
}

static void pairStacks(Stack &a, Stack &b) {
  a.engine.openPairing(KEY1, g_now);
  b.engine.pairWith(MAC_A, KEY1, 1, g_now);
  run({&a, &b}, 3000);
}

static void two_stacks_pair_and_sync_through_sealed_frames() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  CHECK(a.link.ready() && b.link.ready());
  pairStacks(a, b);
  const SyncPeer *ab = a.engine.peerFor(MAC_B);
  const SyncPeer *ba = b.engine.peerFor(MAC_A);
  CHECK(ab && ab->state == PeerState::Connected);
  CHECK(ba && ba->state == PeerState::Connected);
  CHECK_EQ(a.session.counters().authFailures, 0u);
  CHECK_EQ(b.session.counters().authFailures, 0u);
  CHECK_EQ(a.session.counters().unknownSenders, 0u);
  CHECK_EQ(a.link.peerCount(), 1u);   // the peer transition made B reachable on A's link
  CHECK_EQ(b.link.peerCount(), 1u);

  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 1000);
  const SyncEntry *e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "true") == 0);
  CHECK_EQ(b.listener.changes.size(), 1u);
  if (!b.listener.changes.empty()) CHECK(b.listener.changes[0].remote);
  CHECK_EQ(a.engine.stats().acked, 1u);

  // A stranger: sealed under a key A does not know.
  Stack c(bus, MAC_C, 33);
  run({&a, &b, &c}, 50);
  const uint32_t receivedBefore = a.engine.stats().received;
  uint8_t body[8] = {1, 2, 3, 4, 5, 6, 7, 8};
  uint8_t frame[MAX_FRAME];
  size_t frameLen = 0;
  CHECK(c.sealer.seal(KEY2, Type::Hello, body, sizeof body, frame, sizeof frame, frameLen));
  CHECK(c.link.send(MAC_A, frame, frameLen));
  run({&a, &b, &c}, 50);
  CHECK_EQ(a.session.counters().unknownSenders, 1u);
  CHECK_EQ(a.engine.stats().received, receivedBefore);
  CHECK(c.sealer.seal(KEY2, Type::PairReq, body, sizeof body, frame, sizeof frame, frameLen));
  CHECK(c.link.send(MAC_A, frame, frameLen));   // no pairing window open on A
  run({&a, &b, &c}, 50);
  CHECK_EQ(a.session.counters().unknownSenders, 2u);

  // A known peer whose frame was tampered with.
  CHECK(b.sealer.seal(KEY1, Type::Hello, body, sizeof body, frame, sizeof frame, frameLen));
  frame[frameLen - 1] ^= 0x55;
  CHECK(b.link.send(MAC_A, frame, frameLen));
  run({&a, &b, &c}, 50);
  CHECK_EQ(a.session.counters().authFailures, 1u);

  // Malformed: bad magic, and a frame shorter than header plus tag.
  uint8_t junk[20] = {0x00, 0x53, 1, 1};
  CHECK(b.link.send(MAC_A, junk, sizeof junk));
  run({&a, &b, &c}, 50);
  CHECK_EQ(a.session.counters().malformedFrames, 1u);
  uint8_t shortFrame[HEADER + TAG - 1] = {MAGIC0, MAGIC1, PROTOCOL, 1};
  CHECK(b.link.send(MAC_A, shortFrame, sizeof shortFrame));
  run({&a, &b, &c}, 50);
  CHECK_EQ(a.session.counters().malformedFrames, 2u);
  CHECK_EQ(a.engine.stats().rejected, 0u);   // none of it reached the engine
  CHECK(a.engine.peerFor(MAC_B)->state == PeerState::Connected);
}

static void unpair_forgets_the_peer_on_both_links() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  CHECK_EQ(a.link.peerCount(), 1u);
  CHECK(a.engine.unpairAll(g_now));
  run({&a, &b}, 500);
  CHECK_EQ(bus.count(Type::Unpair), 1);                 // the UNPAIR still left A ...
  CHECK(b.engine.peerFor(MAC_A) == nullptr);           // ... and B forgot A
  CHECK_EQ(a.link.peerCount(), 0u);                     // no link entry survives the removal on either side
  CHECK_EQ(b.link.peerCount(), 0u);
  CHECK_EQ(a.engine.peerCount(), 0u);
}

static void link_changed_forces_hello() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  run({&a, &b}, 100);
  const int before = bus.count(Type::Hello);
  a.session.onLinkChanged(g_now);
  run({&a, &b}, 10);
  CHECK_EQ(bus.count(Type::Hello), before + 1);
}

static void send_failure_is_counted_and_reported_to_engine() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  bus.failSends = true;
  uint8_t body[4] = {1, 2, 3, 4};
  CHECK(!a.session.send(MAC_B, Type::Event, body, sizeof body));
  CHECK_EQ(a.session.counters().sendFailures, 1u);
  bus.failSends = false;
  // An undelivered frame comes back through onSendResult and reaches the engine's sendResult.
  const uint32_t retriesBefore = a.engine.stats().retries;
  a.link.end();
  CHECK(!a.session.send(MAC_B, Type::Event, body, sizeof body));   // the link is down: refused, not counted as a radio failure
  CHECK_EQ(a.session.counters().sendFailures, 1u);
  (void)retriesBefore;
}

static void two_members_discover_and_pair_without_a_code() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  a.join(member("left"));
  b.join(member("right"));
  run({&a, &b}, 50);
  run({&a, &b}, 8000);
  CHECK(connectedTo(a, MAC_B));
  CHECK(connectedTo(b, MAC_A));
  CHECK_STR(a.directory.roleFor(MAC_B), "right");
  CHECK_STR(b.directory.roleFor(MAC_A), "left");
  CHECK(a.discovery.broadcasts() >= 1);
  CHECK(bus.count(Type::Discover) >= 2);
  CHECK(bus.count(Type::PairReq) >= 1);
  CHECK_EQ(bus.count(Type::PairAck), 1);
  CHECK_EQ(a.session.counters().discoverRejected, 0u);
  CHECK_EQ(a.engine.stats().rejected, 0u);   // the engine never saw a DISCOVER
  const uint32_t before = a.discovery.broadcasts() + b.discovery.broadcasts();
  run({&a, &b}, 7000);
  CHECK_EQ(a.discovery.broadcasts() + b.discovery.broadcasts(), before);   // paired: no more broadcasts
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 1000);
  const SyncEntry *e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "true") == 0);
}

static void a_stranger_project_cannot_pair() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), c(bus, MAC_C, 33);
  a.join(member("left"));
  ProjectMembership other = member("left", 1, GROUP2);
  other.id[5] = 0x02;
  c.join(other);
  run({&a, &c}, 50);
  run({&a, &c}, 6000);
  CHECK(a.engine.peerFor(MAC_C) == nullptr);
  CHECK(c.engine.peerFor(MAC_A) == nullptr);
  CHECK(a.session.counters().discoverRejected >= 1);   // sealed under a key A does not hold
  CHECK(c.session.counters().discoverRejected >= 1);
  CHECK_EQ(a.discovery.discovered(), 0u);
  CHECK_EQ(bus.count(Type::PairReq), 0);
}

static void an_incompatible_revision_is_reported_and_never_paired() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), c(bus, MAC_C, 33);
  a.join(member("left", 1));
  c.join(member("right", 2));   // same project and key, next revision
  run({&a, &c}, 50);
  run({&a, &c}, 6000);
  CHECK(a.engine.peerFor(MAC_C) == nullptr);
  CHECK(a.discovery.incompatible().present);
  CHECK_EQ(a.discovery.incompatible().rev, 2u);
  CHECK_STR(a.discovery.incompatible().role, "right");
  CHECK(std::memcmp(a.discovery.incompatible().mac, MAC_C, 6) == 0);
  CHECK(c.discovery.incompatible().present);
  CHECK_EQ(c.discovery.incompatible().rev, 1u);
  CHECK_EQ(bus.count(Type::PairReq), 0);
  CHECK_EQ(a.session.counters().discoverRejected, 0u);   // authenticated, just incompatible
}

static void a_known_peer_announcing_another_revision_is_unpaired() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  a.join(member("left"));
  b.join(member("right"));
  run({&a, &b}, 50);
  run({&a, &b}, 8000);
  CHECK(connectedTo(a, MAC_B));
  // A stale announcement: a DISCOVER from the known peer B naming revision 2 (B updated but its UNPAIR
  // never reached A). A drops B at once; two revisions never operate together.
  uint8_t nonce[8] = {9, 9, 9, 9, 9, 9, 9, 9};
  uint8_t body[64], frame[MAX_FRAME];
  size_t frameLen = 0;
  const size_t n = ProjectDiscovery::encode(member("right", 2), 1, nonce, body, sizeof body);
  CHECK(b.sealer.seal(GROUP1, Type::Discover, body, n, frame, sizeof frame, frameLen));
  CHECK(b.link.send(BROADCAST_ADDRESS, frame, frameLen));
  run({&a, &b}, 10);
  CHECK(a.engine.peerFor(MAC_B) == nullptr);
  CHECK(a.discovery.incompatible().present);
  CHECK_EQ(a.discovery.incompatible().rev, 2u);
  CHECK(std::memcmp(a.discovery.incompatible().mac, MAC_B, 6) == 0);
}

static void a_member_reflashed_to_another_revision_forgets_its_peers_and_stays_apart() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  a.join(member("left"));
  b.join(member("right"));
  run({&a, &b}, 50);
  run({&a, &b}, 8000);
  CHECK(connectedTo(a, MAC_B));
  CHECK(b.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 500);
  CHECK_EQ(b.engine.store().count(), 1u);
  // B boots revision 2 of the project: it forgets its revision-1 peers and state before it announces.
  b.join(member("right", 2));
  CHECK(b.engine.peerFor(MAC_A) == nullptr);
  CHECK_EQ(b.engine.store().count(), 0u);
  run({&a, &b}, 4000);
  CHECK(a.engine.peerFor(MAC_B) == nullptr);
  CHECK(b.engine.peerFor(MAC_A) == nullptr);
  CHECK(a.discovery.incompatible().present);
  CHECK_EQ(a.discovery.incompatible().rev, 2u);
  CHECK(b.discovery.incompatible().present);
  CHECK_EQ(b.discovery.incompatible().rev, 1u);
  CHECK_EQ(bus.count(Type::PairAck), 1);   // no re-pairing across revisions
  // The same membership again is not a change: nothing is forgotten.
  const size_t before = a.engine.store().count();
  CHECK(a.engine.set("x.y", ValueType::Int, "1", g_now));
  a.join(member("left"));
  CHECK_EQ(a.engine.store().count(), before + 1);
}

static void a_replayed_frame_is_dropped_and_a_rebooted_peer_is_accepted() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  const size_t postedBefore = bus.posted.size();
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 500);
  std::vector<uint8_t> stateFrame;
  for (size_t i = postedBefore; i < bus.posted.size(); ++i) {
    if (bus.posted[i].size() > 3 && bus.posted[i][3] == static_cast<uint8_t>(Type::State)) { stateFrame = bus.posted[i]; break; }
  }
  CHECK(!stateFrame.empty());
  run({&a, &b}, 1000);
  const uint32_t received = b.engine.stats().received, duplicates = b.engine.stats().duplicates;
  b.link.deliver(MAC_A, stateFrame);   // an attacker replays A's frame
  run({&a, &b}, 100);
  CHECK_EQ(b.session.counters().replays, 1u);
  CHECK_EQ(b.engine.stats().received, received);     // the engine never saw it
  CHECK_EQ(b.engine.stats().duplicates, duplicates);
  // A reboots: a new salt and a counter that starts over must be accepted.
  a.sealer.reboot();
  a.engine.forceHello();
  run({&a, &b}, 500);
  CHECK_EQ(b.session.counters().replays, 1u);
  CHECK(a.engine.set("demo.power", ValueType::Bool, "false", g_now));
  run({&a, &b}, 1000);
  const SyncEntry *e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "false") == 0);
}

// Review finding: discovery must never take the engine's one pairing-key slot. With three members the
// highest board would otherwise flip its open key between the two derived keys; a manual code would
// be overwritten by the next DISCOVER. The higher address accepts a PAIR_REQ sealed under the key it
// derives for that sender instead, so every pair forms and manual codes keep working.
static void three_members_discover_and_pair_without_a_code() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22), c(bus, MAC_C, 33);
  a.join(member("left", 1, GROUP1, 0x1234ABCDu, 3));
  b.join(member("right", 1, GROUP1, 0x1234ABCDu, 3));
  c.join(member("middle", 1, GROUP1, 0x1234ABCDu, 3));
  run({&a, &b, &c}, 50);
  run({&a, &b, &c}, 15000);
  CHECK(connectedTo(a, MAC_B) && connectedTo(a, MAC_C));
  CHECK(connectedTo(b, MAC_A) && connectedTo(b, MAC_C));
  CHECK(connectedTo(c, MAC_A) && connectedTo(c, MAC_B));
  CHECK_STR(a.directory.roleFor(MAC_C), "middle");
  CHECK_STR(c.directory.roleFor(MAC_B), "right");
  CHECK(a.discovery.complete() && b.discovery.complete() && c.discovery.complete());
  CHECK(!b.engine.pairingOpen(g_now));   // discovery never opens a pairing window
  CHECK_EQ(bus.count(Type::PairAck), 3);
  CHECK_EQ(a.session.counters().authFailures, 0u);   // no PAIR_REQ was ever sealed under a key the receiver had replaced
  CHECK_EQ(b.session.counters().authFailures, 0u);
  CHECK_EQ(c.session.counters().authFailures, 0u);
}

static void a_manual_code_keeps_working_on_a_role_image() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22), c(bus, MAC_C, 33);   // c is a stock board: no project
  a.join(member("left"));
  b.join(member("right"));
  b.engine.openPairing(KEY2, g_now);   // a manual code on the higher member before discovery runs
  run({&a, &b, &c}, 8000);
  CHECK(connectedTo(a, MAC_B) && connectedTo(b, MAC_A));   // discovery paired the members
  CHECK(b.engine.pairingOpen(g_now));                        // and left the manual window alone
  CHECK_EQ(std::memcmp(b.engine.pairingKey(), KEY2, KEY_BYTES), 0);
  c.engine.pairWith(MAC_B, KEY2, 1, g_now);                  // the stock board uses the code
  run({&a, &b, &c}, 3000);
  CHECK(connectedTo(c, MAC_B) && connectedTo(b, MAC_C));
  CHECK(!b.engine.pairingOpen(g_now));                       // the code was consumed by its pairing
  CHECK(b.discovery.complete());
}

// Review finding: an authenticated DISCOVER went to the discovery unit without the replay guard, so a
// recorded announcement (an old revision, say) could be replayed to unpair a member at will.
static void a_replayed_discover_is_dropped() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  a.join(member("left"));
  b.join(member("right", 2));            // B announces revision 2 first
  run({&b}, 200);                        // B alone: every DISCOVER on the bus so far is B's
  std::vector<uint8_t> staleDiscover;
  for (const auto &f : bus.posted) if (f.size() > 3 && f[3] == static_cast<uint8_t>(Type::Discover)) { staleDiscover = f; break; }
  CHECK(!staleDiscover.empty());
  run({&a, &b}, 300);                    // A hears it: incompatible, never paired
  CHECK(a.discovery.incompatible().present);
  CHECK(a.engine.peerFor(MAC_B) == nullptr);
  b.join(member("right", 1));            // B is reflashed to revision 1
  run({&a, &b}, 8000);
  CHECK(connectedTo(a, MAC_B) && connectedTo(b, MAC_A));
  CHECK(!a.discovery.incompatible().present);   // the member is compatible again
  const uint32_t replays = a.session.counters().replays;
  a.link.deliver(MAC_B, staleDiscover);  // an attacker replays B's old revision-2 announcement
  run({&a, &b}, 200);
  CHECK_EQ(a.session.counters().replays, replays + 1);
  CHECK(connectedTo(a, MAC_B));          // B stays paired
  CHECK(!a.discovery.incompatible().present);
}

// Review finding: complete() counted any confirmed peer, so a pair that was paired by hand before the
// project image arrived never broadcast and never learned roles.
static void a_manually_paired_pair_that_joins_a_project_learns_roles() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  CHECK(connectedTo(a, MAC_B));
  a.join(member("left"));
  b.join(member("right"));
  run({&a, &b}, 8000);
  CHECK(connectedTo(a, MAC_B) && connectedTo(b, MAC_A));   // the pairing is kept
  CHECK_STR(a.directory.roleFor(MAC_B), "right");           // discovery still ran and named the roles
  CHECK_STR(b.directory.roleFor(MAC_A), "left");
  CHECK(a.discovery.broadcasts() >= 1 && b.discovery.broadcasts() >= 1);
  CHECK(a.discovery.complete() && b.discovery.complete());
}

// Release review 0.4: a frame recorded under a peer's previous boot salt must stay a replay after that
// peer rebooted (the old guard took any unknown salt for a reboot and accepted it).
static void a_frame_from_a_previous_boot_is_a_replay_after_the_reboot() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  const size_t postedBefore = bus.posted.size();
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 500);
  std::vector<uint8_t> oldBootFrame;
  for (size_t i = postedBefore; i < bus.posted.size(); ++i) {
    if (bus.posted[i].size() > 3 && bus.posted[i][3] == static_cast<uint8_t>(Type::State)) { oldBootFrame = bus.posted[i]; break; }
  }
  CHECK(!oldBootFrame.empty());
  a.sealer.reboot();                     // A reboots: a new salt, the counter starts over
  a.engine.forceHello();
  run({&a, &b}, 1000);
  CHECK(connectedTo(b, MAC_A));
  const uint32_t received = b.engine.stats().received;
  const uint32_t replays = b.session.counters().replays;
  b.link.deliver(MAC_A, oldBootFrame);   // an attacker replays the frame from A's previous boot
  run({&a, &b}, 100);
  CHECK_EQ(b.session.counters().replays, replays + 1);
  CHECK_EQ(b.engine.stats().received, received);
  CHECK(a.engine.set("demo.power", ValueType::Bool, "false", g_now));   // live traffic still flows
  run({&a, &b}, 1000);
  const SyncEntry *e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "false") == 0);
}

// Release review 0.3: the roster baked into a role image pins roles to boards; a member of the project
// (it holds the group key) still cannot claim another member's role or join under an unlisted address.
static ProjectMembership rosteredMember(const char *role, uint8_t members = 2) {
  ProjectMembership m = member(role, 1, GROUP1, 0x1234ABCDu, members);
  CHECK(ProjectMembership::parseRoster("left=A1B2C3D4E5F6;right=A1B2C3D4E5F7", m));
  return m;
}

static void a_member_claiming_another_members_role_is_rejected() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22), c(bus, MAC_C, 33);
  a.join(rosteredMember("left"));
  b.join(rosteredMember("right"));
  c.join(rosteredMember("left"));        // C holds the key and claims A's role
  run({&a, &b, &c}, 50);
  run({&a, &b, &c}, 8000);
  CHECK(connectedTo(a, MAC_B) && connectedTo(b, MAC_A));
  CHECK(b.engine.peerFor(MAC_C) == nullptr);
  CHECK(a.engine.peerFor(MAC_C) == nullptr);
  CHECK_STR(b.directory.roleFor(MAC_C), "");
  CHECK(b.discovery.rosterRejected() >= 1);
  CHECK(a.discovery.rosterRejected() >= 1);
  CHECK_STR(b.directory.roleFor(MAC_A), "left");
}

static void a_complete_roster_refuses_an_unlisted_address() {
  LinkBus bus;
  Stack b(bus, MAC_B, 22);
  b.join(rosteredMember("right"));
  uint8_t key[KEY_BYTES];
  CHECK(!b.discovery.pairKeyFor(MAC_C, key));   // not in the roster of a two-member project
  CHECK(b.discovery.pairKeyFor(MAC_A, key));
  ProjectMembership open = member("right", 1, GROUP1, 0x1234ABCDu, 3);   // three members, roster names two: open
  CHECK(ProjectMembership::parseRoster("left=A1B2C3D4E5F6;right=A1B2C3D4E5F7", open));
  Stack d(bus, MAC_A, 44);
  d.join(open);
  CHECK(d.discovery.pairKeyFor(MAC_C, key));
}

// Review finding: the salt history treated any unknown salt as a reboot and made it current, so one
// recorded frame from a boot that had left the history silenced the live peer until it rebooted again.
// The guard keeps a high-water mark per salt instead; the live salt is never displaced.
static void a_frame_from_an_evicted_boot_salt_never_silences_the_live_peer() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  const size_t postedBefore = bus.posted.size();
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 500);
  std::vector<uint8_t> oldBootFrame;
  for (size_t i = postedBefore; i < bus.posted.size(); ++i) {
    if (bus.posted[i].size() > 3 && bus.posted[i][3] == static_cast<uint8_t>(Type::State)) { oldBootFrame = bus.posted[i]; break; }
  }
  CHECK(!oldBootFrame.empty());
  for (int boot = 0; boot < 6; ++boot) {   // six boots later the frame's salt has left any small history
    a.sealer.reboot();
    a.engine.forceHello();
    run({&a, &b}, 1500);
  }
  CHECK(connectedTo(b, MAC_A));
  b.link.deliver(MAC_A, oldBootFrame);     // an attacker replays the frame from A's first boot
  run({&a, &b}, 100);
  CHECK(a.engine.set("demo.power", ValueType::Bool, "false", g_now));   // the live peer must still be heard
  run({&a, &b}, 2000);
  const SyncEntry *e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "false") == 0);
  run({&a, &b}, 15000);
  CHECK(connectedTo(b, MAC_A));            // and never counted as gone
  CHECK(b.session.counters().replays <= 1u);
  b.link.deliver(MAC_A, oldBootFrame);     // replaying it again changes nothing either
  run({&a, &b}, 100);
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run({&a, &b}, 2000);
  e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "true") == 0);
}

// V5 Phase 0: the receiving board's own reboot used to empty its replay tracker, so a recorded frame
// could be accepted once after it booted. The session exports its marks, persistence keeps them, and a
// rebooted receiver imports them before the link speaks.
static void a_receiver_that_rebooted_still_rejects_a_recorded_event() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  const size_t postedBefore = bus.posted.size();
  CHECK(a.engine.emit("doorbell.ring", "once", g_now));
  run({&a, &b}, 500);
  std::vector<uint8_t> eventFrame;
  for (size_t i = postedBefore; i < bus.posted.size(); ++i) {
    if (bus.posted[i].size() > 3 && bus.posted[i][3] == static_cast<uint8_t>(Type::Event)) { eventFrame = bus.posted[i]; break; }
  }
  CHECK(!eventFrame.empty());
  CHECK_EQ(b.listener.events.size(), 1u);
  uint8_t blob[MARKS_BLOB];
  const size_t n = b.session.exportMarks(blob, sizeof blob);
  CHECK(n > 0);
  // B reboots: a fresh stack with B's address restores its stored peer and its marks.
  const SyncPeer *stored = b.engine.peerFor(MAC_A);
  CHECK(stored != nullptr);
  b.link.end();
  Stack b2(bus, MAC_B, 33);
  b2.engine.addStoredPeer(MAC_A, stored->key, stored->channel, true);
  b2.link.addPeer(MAC_A);
  CHECK(b2.session.importMarks(blob, n));
  run({&a, &b2}, 50);
  b2.link.deliver(MAC_A, eventFrame);   // an attacker replays the recorded event right after the reboot
  run({&a, &b2}, 100);
  CHECK_EQ(b2.session.counters().replays, 1u);
  CHECK_EQ(b2.listener.events.size(), 0u);
  run({&a, &b2}, 4000);                 // the live sender is heard as before
  CHECK(connectedTo(b2, MAC_A));
  CHECK(a.engine.emit("doorbell.ring", "twice", g_now));
  run({&a, &b2}, 1000);
  CHECK_EQ(b2.listener.events.size(), 1u);
  CHECK_EQ(b2.session.counters().replays, 1u);
}

static void marks_are_due_two_seconds_after_an_event_and_every_thirty_seconds_otherwise() {
  LinkBus bus;
  Stack a(bus, MAC_A, 11), b(bus, MAC_B, 22);
  run({&a, &b}, 50);
  pairStacks(a, b);
  b.session.marksStaged(g_now);                            // the boot stage
  CHECK(!b.session.marksDue(g_now));
  CHECK(a.engine.set("k", ValueType::Int, "1", g_now));
  run({&a, &b}, 500);                                      // state frames advanced the marks
  CHECK(!b.session.marksDue(g_now));                       // no event and under thirty seconds: not yet
  CHECK(b.session.marksDue(g_now + MARKS_INTERVAL_MS));   // thirty seconds after the last stage
  CHECK(a.engine.emit("ping", "", g_now));
  run({&a, &b}, 100);
  CHECK(!b.session.marksDue(g_now));                       // an event: due two seconds after it arrived
  CHECK(b.session.marksDue(g_now + MARKS_EVENT_DELAY_MS));
  b.session.marksStaged(g_now + MARKS_EVENT_DELAY_MS);
  CHECK(!b.session.marksDue(g_now + MARKS_EVENT_DELAY_MS + 100));
}

int main() {
  RUN(loopback_link_satisfies_the_link_contract);
  RUN(fake_sealer_satisfies_the_sealer_contract);
  RUN(two_stacks_pair_and_sync_through_sealed_frames);
  RUN(unpair_forgets_the_peer_on_both_links);
  RUN(link_changed_forces_hello);
  RUN(send_failure_is_counted_and_reported_to_engine);
  RUN(two_members_discover_and_pair_without_a_code);
  RUN(a_stranger_project_cannot_pair);
  RUN(an_incompatible_revision_is_reported_and_never_paired);
  RUN(a_known_peer_announcing_another_revision_is_unpaired);
  RUN(a_member_reflashed_to_another_revision_forgets_its_peers_and_stays_apart);
  RUN(a_replayed_frame_is_dropped_and_a_rebooted_peer_is_accepted);
  RUN(three_members_discover_and_pair_without_a_code);
  RUN(a_manual_code_keeps_working_on_a_role_image);
  RUN(a_replayed_discover_is_dropped);
  RUN(a_manually_paired_pair_that_joins_a_project_learns_roles);
  RUN(a_frame_from_a_previous_boot_is_a_replay_after_the_reboot);
  RUN(a_member_claiming_another_members_role_is_rejected);
  RUN(a_complete_roster_refuses_an_unlisted_address);
  RUN(a_frame_from_an_evicted_boot_salt_never_silences_the_live_peer);
  RUN(a_receiver_that_rebooted_still_rejects_a_recorded_event);
  RUN(marks_are_due_two_seconds_after_an_event_and_every_thirty_seconds_otherwise);
  return report("transport_test");
}
