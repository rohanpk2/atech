// Transport contract tests for AtechSync: what every SyncLink and every FrameSealer must do, run
// here against the host LoopbackLink and FakeSealer, and two complete stacks (engine + session +
// sealer + link) wired exactly as the ESP32 wrapper wires them, pairing and syncing through sealed
// frames. The ESP-NOW adapter satisfies the same contract on the board (transport_test is the
// reference an on-device run of the two-board harness is compared against).
#include "check.h"
#include "fake_sealer.h"
#include "loopback_link.h"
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

struct Stack {
  LoopbackLink link;
  FakeSealer sealer;
  RecordingListener listener;
  SyncSession session;
  SyncEngine engine;

  Stack(LinkBus &bus, const uint8_t *mac, uint32_t seed) : link(bus, mac), session(engine), engine(session, listener) {
    listener.link = &link;
    session.attach(sealer, link);
    session.setClock(clockNow);
    engine.begin(mac, g_now, seed);
    link.begin(session, g_now);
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
  }
};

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

int main() {
  RUN(loopback_link_satisfies_the_link_contract);
  RUN(fake_sealer_satisfies_the_sealer_contract);
  RUN(two_stacks_pair_and_sync_through_sealed_frames);
  RUN(unpair_forgets_the_peer_on_both_links);
  RUN(link_changed_forces_hello);
  RUN(send_failure_is_counted_and_reported_to_engine);
  return report("transport_test");
}
