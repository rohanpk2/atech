// conformance_loopback_test.cpp: the transport conformance suite on the loopback link, the host
// stand-in that shares EspNowLink's contract (addresses, broadcast, send results, link changes).
#include "link_conformance.h"
#include "fake_sealer.h"
#include "loopback_link.h"

#include <array>

using namespace atech::syncproto;

static uint32_t g_now = 1000;
static uint32_t clockNow() { return g_now; }

struct LoopbackFixture {
  struct Stack {
    LoopbackLink link;
    FakeSealer sealer;
    conformance::Listener listener;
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
    void join(const ProjectMembership &m) { session.setDiscovery(m.key, &discovery); discovery.begin(m, conformance::testRandom, g_now); }
    LinkPeerHint hint() const {
      LinkPeerHint h = {};
      const SyncPeer *peer = engine.peer(0);
      if (peer) { h.present = true; std::memcpy(h.address, peer->mac, 6); h.channel = peer->channel; h.confirmed = peer->confirmed; h.connected = peer->state == PeerState::Connected; h.lastRxMs = peer->lastRxMs; }
      return h;
    }
    void service(uint32_t now) { link.service(now, hint()); engine.tick(now); discovery.tick(now, 1); }
  };

  LinkBus bus;
  Stack sa, sb, sc;
  LoopbackFixture() : sa(bus, conformance::MAC_A, 11), sb(bus, conformance::MAC_B, 22), sc(bus, conformance::MAC_C, 33) { run(50); }
  Stack &a() { return sa; }
  Stack &b() { return sb; }
  Stack &c() { return sc; }
  uint32_t now() const { return g_now; }
  void run(uint32_t ms) {
    const uint32_t until = g_now + ms;
    while (g_now < until) { g_now += 10; sa.service(g_now); sb.service(g_now); sc.service(g_now); }
  }
  void setLoss(double rate) { bus.lossRate = rate; }
  void setDuplicates(double rate) { bus.duplicateRate = rate; }
  void setReorder(uint32_t ms) { bus.reorderMs = ms; }
  void partition(bool cutB) {
    bus.partitioned.clear();
    if (cutB) { std::array<uint8_t, 6> b; std::memcpy(b.data(), conformance::MAC_B, 6); bus.partitioned.push_back(b); }
  }
  // The radio's context changed (a channel move): the link reports it and the sync layer re-announces.
  void changeAddressOfB() { sb.session.onLinkChanged(g_now); }
  void failSends(bool fail) { bus.failSends = fail; }
  uint32_t strangersRefused() const { return 0; }    // a broadcast medium refuses nobody; the session does
  uint32_t duplicatesAbsorbed() const { return 0; }  // frames travel whole; the session's guard drops the copies
};

int main() {
  RUN_CONFORMANCE(LoopbackFixture);
  return report("conformance_loopback_test");
}
