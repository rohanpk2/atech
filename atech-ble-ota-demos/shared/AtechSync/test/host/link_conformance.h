// link_conformance.h: the transport conformance suite. One set of scenarios, run by two test files
// against two complete stacks (engine, session, discovery, directory) on a medium with faults: the
// loopback link (the host stand-in that shares EspNowLink's contract) and the UDP link on a fake
// datagram network. A fixture type F provides the medium, three stacks (a, b, and c, a stranger until
// it joins), the fault knobs, strangersRefused() (connections the link itself refused for naming another
// project; 0 on media without connections) and duplicatesAbsorbed() (repeated chunks the link ignored; 0
// on media that carry whole frames); see the conformance_*_test.cpp files for the shape.
#pragma once
#include "check.h"
#include "PeerDirectory.h"
#include "ProjectDiscovery.h"
#include "SyncEngine.h"
#include "SyncSession.h"

#include <cstring>
#include <string>
#include <vector>

namespace conformance {

using namespace atech::syncproto;

static const uint8_t MAC_A[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF6};
static const uint8_t MAC_B[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t MAC_C[6] = {0x00, 0x11, 0x22, 0x33, 0x44, 0x55};
static const uint8_t PROJECT_ID[6] = {0x50, 0x52, 0x4F, 0x4A, 0x00, 0x01};
static const uint8_t GROUP1[16] = {0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xA9, 0xAA, 0xAB, 0xAC, 0xAD, 0xAE, 0xAF};
static const uint8_t GROUP2[16] = {0xB0, 0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF};

inline ProjectMembership member(const char *role, uint16_t rev = 1, const uint8_t *key = GROUP1, uint32_t hash = 0x1234ABCDu, uint8_t members = 2) {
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

inline uint32_t testRandom() {
  static uint32_t x = 2463534242u;
  x ^= x << 13; x ^= x >> 17; x ^= x << 5;
  return x;
}

// Records what the application would see; keeps the link's peer table in step with the engine's.
struct Listener : public SyncListener {
  SyncLink *link = nullptr;
  std::vector<std::string> changes;
  std::vector<std::string> events;
  void onState(const StateChange &change) override { changes.push_back(std::string(change.entry->key) + "=" + change.entry->value); }
  void onEvent(const EventInfo &event) override { if (event.remote) events.push_back(std::string(event.name) + ":" + event.payload); }
  void onPeer(const SyncPeer &peer, PeerState) override {
    if (!link) return;
    if (peer.state == PeerState::None) link->removePeer(peer.mac); else link->addPeer(peer.mac);
  }
};

template <class F>
struct Suite {
  using Stack = typename F::Stack;

  static bool connected(const Stack &s, const uint8_t *mac) {
    const SyncPeer *p = s.engine.peerFor(mac);
    return p && p->state == PeerState::Connected;
  }
  static const char *value(const Stack &s, const char *key) {
    const SyncEntry *e = s.engine.get(key);
    return e ? e->value : "";
  }
  static size_t count(const std::vector<std::string> &items, const std::string &needle) {
    size_t n = 0;
    for (const auto &item : items) if (item == needle) ++n;
    return n;
  }
  static void pairByDiscovery(F &f) {
    f.a().join(member("left"));
    f.b().join(member("right"));
    f.run(8000);
    CHECK(connected(f.a(), MAC_B));
    CHECK(connected(f.b(), MAC_A));
  }

  static void loss_20_percent_state_converges() {
    F f;
    pairByDiscovery(f);
    f.setLoss(0.2);
    char key[16], val[8];
    for (int i = 1; i <= 10; ++i) {
      std::snprintf(key, sizeof key, "k.%d", i);
      std::snprintf(val, sizeof val, "%d", i);
      CHECK(f.a().engine.set(key, ValueType::Int, val, f.now()));
      f.run(300);
    }
    CHECK(f.b().engine.set("from.b", ValueType::String, "hello", f.now()));
    f.run(8000);
    for (int i = 1; i <= 10; ++i) {
      std::snprintf(key, sizeof key, "k.%d", i);
      std::snprintf(val, sizeof val, "%d", i);
      CHECK_STR(value(f.b(), key), val);
    }
    CHECK_STR(value(f.a(), "from.b"), "hello");
    CHECK(f.a().engine.stats().retries >= 1);   // something was lost and resent
    CHECK(connected(f.a(), MAC_B) && connected(f.b(), MAC_A));
  }

  static void duplicates_are_deduplicated_and_events_fire_once() {
    F f;
    pairByDiscovery(f);
    f.setDuplicates(0.6);
    for (int i = 1; i <= 5; ++i) {
      char payload[8];
      std::snprintf(payload, sizeof payload, "%d", i);
      CHECK(f.a().engine.emit("ping", payload, f.now()));
      f.run(400);
    }
    CHECK(f.a().engine.set("dup.key", ValueType::Bool, "true", f.now()));
    f.run(4000);
    for (int i = 1; i <= 5; ++i) {
      char needle[16];
      std::snprintf(needle, sizeof needle, "ping:%d", i);
      CHECK_EQ(count(f.b().listener.events, needle), 1u);
    }
    CHECK_STR(value(f.b(), "dup.key"), "true");
    // A duplicated frame carries the IV of the original: the session's replay guard drops it before the
    // engine sees it (the engine's own dedupe handles a sender's retransmissions, which carry new IVs).
    // A link that carries frames in chunks absorbs a repeated chunk itself, so the session may never see
    // the copy: either the guard dropped copies or the link did.
    CHECK(f.b().session.counters().replays >= 1 || f.duplicatesAbsorbed() >= 1);
    CHECK_EQ(f.b().engine.stats().duplicates, 0u);
  }

  static void reordering_keeps_the_newest_revision() {
    F f;
    pairByDiscovery(f);
    f.setReorder(250);
    CHECK(f.a().engine.set("demo.power", ValueType::String, "one", f.now()));
    f.run(5);
    CHECK(f.a().engine.set("demo.power", ValueType::String, "two", f.now()));
    f.run(5);
    CHECK(f.a().engine.set("demo.power", ValueType::String, "three", f.now()));
    f.run(5000);
    CHECK_STR(value(f.b(), "demo.power"), "three");
    const SyncEntry *e = f.b().engine.get("demo.power");
    CHECK(e && e->revision == 3);
  }

  static void disconnect_then_reconnect_reconciles_both_tables() {
    F f;
    pairByDiscovery(f);
    f.partition(true);
    f.run(12000);
    CHECK(!connected(f.a(), MAC_B));   // the silence was noticed on both sides
    CHECK(!connected(f.b(), MAC_A));
    CHECK(f.a().engine.set("while.apart.a", ValueType::Int, "1", f.now()));
    CHECK(f.b().engine.set("while.apart.b", ValueType::Int, "2", f.now()));
    f.partition(false);
    f.run(15000);
    CHECK(connected(f.a(), MAC_B) && connected(f.b(), MAC_A));
    CHECK_STR(value(f.b(), "while.apart.a"), "1");
    CHECK_STR(value(f.a(), "while.apart.b"), "2");
  }

  static void a_stranger_project_never_pairs() {
    F f;
    f.a().join(member("left"));
    ProjectMembership other = member("left", 1, GROUP2);
    other.id[5] = 0x02;
    f.c().join(other);
    f.run(6000);
    CHECK(f.a().engine.peerFor(MAC_C) == nullptr);
    CHECK(f.c().engine.peerFor(MAC_A) == nullptr);
    // A stranger is refused at the session (its DISCOVER never unseals) or, on a connection-oriented
    // link, at the link itself (its IDENT names another project): one of the two must have happened.
    CHECK(f.a().session.counters().discoverRejected >= 1 || f.strangersRefused() >= 1);
    CHECK_EQ(f.a().discovery.discovered(), 0u);
  }

  static void an_incompatible_revision_is_reported_and_unpaired() {
    F f;
    f.a().join(member("left", 1));
    f.b().join(member("right", 2));
    f.run(6000);
    CHECK(f.a().engine.peerFor(MAC_B) == nullptr);
    CHECK(f.b().engine.peerFor(MAC_A) == nullptr);
    CHECK(f.a().discovery.incompatible().present);
    CHECK_EQ(f.a().discovery.incompatible().rev, 2u);
    CHECK(f.b().discovery.incompatible().present);
  }

  static void a_network_change_resumes_traffic() {
    F f;
    pairByDiscovery(f);
    CHECK(f.a().engine.set("before", ValueType::Int, "1", f.now()));
    f.run(1000);
    CHECK_STR(value(f.b(), "before"), "1");
    f.changeAddressOfB();
    f.run(500);
    CHECK(f.a().engine.set("after", ValueType::Int, "2", f.now()));
    CHECK(f.b().engine.set("after.b", ValueType::Int, "3", f.now()));
    f.run(8000);
    CHECK_STR(value(f.b(), "after"), "2");
    CHECK_STR(value(f.a(), "after.b"), "3");
    CHECK(connected(f.a(), MAC_B) && connected(f.b(), MAC_A));
  }

  static void send_failures_are_counted_and_retried() {
    F f;
    pairByDiscovery(f);
    f.failSends(true);
    CHECK(f.a().engine.set("retry.me", ValueType::Int, "1", f.now()));
    f.run(1000);
    CHECK(f.a().session.counters().sendFailures >= 1);
    CHECK_STR(value(f.b(), "retry.me"), "");
    f.failSends(false);
    f.run(6000);
    CHECK_STR(value(f.b(), "retry.me"), "1");
  }

  static void divergent_tables_reconcile_newest_wins() {
    F f;
    pairByDiscovery(f);
    CHECK(f.a().engine.set("shared", ValueType::String, "start", f.now()));
    f.run(1000);
    CHECK_STR(value(f.b(), "shared"), "start");
    f.partition(true);
    f.run(500);
    CHECK(f.a().engine.set("shared", ValueType::String, "a-side", f.now()));
    CHECK(f.a().engine.set("shared", ValueType::String, "a-side-2", f.now()));   // revision 3 on A
    CHECK(f.b().engine.set("shared", ValueType::String, "b-side", f.now()));     // revision 2 on B
    f.partition(false);
    f.run(15000);
    CHECK(connected(f.a(), MAC_B) && connected(f.b(), MAC_A));
    CHECK_STR(value(f.a(), "shared"), "a-side-2");   // the higher revision wins everywhere
    CHECK_STR(value(f.b(), "shared"), "a-side-2");
    const SyncEntry *ea = f.a().engine.get("shared");
    const SyncEntry *eb = f.b().engine.get("shared");
    CHECK(ea && eb && ea->revision == eb->revision);
  }
};

}  // namespace conformance

#define RUN_CONFORMANCE(FIXTURE)                                                     \
  do {                                                                               \
    RUN(conformance::Suite<FIXTURE>::loss_20_percent_state_converges);               \
    RUN(conformance::Suite<FIXTURE>::duplicates_are_deduplicated_and_events_fire_once); \
    RUN(conformance::Suite<FIXTURE>::reordering_keeps_the_newest_revision);          \
    RUN(conformance::Suite<FIXTURE>::disconnect_then_reconnect_reconciles_both_tables); \
    RUN(conformance::Suite<FIXTURE>::a_stranger_project_never_pairs);                \
    RUN(conformance::Suite<FIXTURE>::an_incompatible_revision_is_reported_and_unpaired); \
    RUN(conformance::Suite<FIXTURE>::a_network_change_resumes_traffic);              \
    RUN(conformance::Suite<FIXTURE>::send_failures_are_counted_and_retried);         \
    RUN(conformance::Suite<FIXTURE>::divergent_tables_reconcile_newest_wins);        \
  } while (0)
