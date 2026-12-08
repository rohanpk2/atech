// conformance_udp_test.cpp: the transport conformance suite on the UDP link over a fake datagram
// network (the host form of WifiLink).
#include "link_conformance.h"
#include "fake_network.h"
#include "fake_sealer.h"
#include "UdpLink.h"

using namespace atech::syncproto;

static uint32_t g_now = 1000;
static uint32_t clockNow() { return g_now; }
static const uint32_t IP_A = 0x0A000005u, IP_B = 0x0A000006u, IP_C = 0x0A000007u, IP_B2 = 0x0A000042u;

struct UdpFixture {
  struct Stack {
    FakeSocket *socket;
    UdpLink link;
    FakeSealer sealer;
    conformance::Listener listener;
    SyncSession session;
    SyncEngine engine;
    PeerDirectory directory;
    ProjectDiscovery discovery;
    Stack(FakeDatagramNetwork &net, uint32_t ip, const uint8_t *mac, uint32_t seed)
        : socket(net.socket(ip)), link(*socket, mac), session(engine), engine(session, listener), discovery(engine, session, directory) {
      listener.link = &link;
      session.attach(sealer, link);
      session.setClock(clockNow);
      engine.begin(mac, g_now, seed);
      link.begin(session, g_now);
    }
    void join(const ProjectMembership &m) { session.setDiscovery(m.key, &discovery); discovery.begin(m, conformance::testRandom, g_now); }
    void service(uint32_t now) { link.service(now, LinkPeerHint{}); engine.tick(now); discovery.tick(now, 0); }
  };

  FakeDatagramNetwork net;
  Stack sa, sb, sc;
  UdpFixture() : sa(net, IP_A, conformance::MAC_A, 11), sb(net, IP_B, conformance::MAC_B, 22), sc(net, IP_C, conformance::MAC_C, 33) { run(50); }
  Stack &a() { return sa; }
  Stack &b() { return sb; }
  Stack &c() { return sc; }
  uint32_t now() const { return g_now; }
  void run(uint32_t ms) {
    const uint32_t until = g_now + ms;
    while (g_now < until) { g_now += 10; net.pump(g_now); sa.service(g_now); sb.service(g_now); sc.service(g_now); }
  }
  void setLoss(double rate) { net.lossRate = rate; }
  void setDuplicates(double rate) { net.duplicateRate = rate; }
  void setReorder(uint32_t ms) { net.reorderMs = ms; }
  void partition(bool cutB) { net.partitioned.clear(); if (cutB) net.partitioned.insert(sb.socket->ip); }
  // B's lease changed: its datagrams come from a new address, which A must relearn.
  void changeAddressOfB() { net.setIp(sb.socket, IP_B2); }
  void failSends(bool fail) { sa.socket->refuseSends = fail; }
  uint32_t strangersRefused() const { return 0; }    // datagrams carry no project claim; the session refuses
  uint32_t duplicatesAbsorbed() const { return 0; }  // datagrams travel whole; the session's guard drops the copies
};

int main() {
  RUN_CONFORMANCE(UdpFixture);
  return report("conformance_udp_test");
}
