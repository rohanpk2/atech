// conformance_ble_test.cpp: the transport conformance suite on the Bluetooth LE link over the fake
// Bluetooth world (the host form of EspBleLink), at the 247-byte MTU the demos prefer and at the
// 23-byte minimum. Loss is a lost frame (a dropped connection event), duplication a repeated chunk, and
// the reorder knob a latency jitter that keeps the order, because a BLE connection never reorders.
// changeAddressOfB rotates B's Bluetooth address: its connection drops and A finds it again through
// the sync address in the advertisement.
#include "link_conformance.h"
#include "fake_ble.h"
#include "fake_sealer.h"
#include "BleLink.h"

using namespace atech::syncproto;

static uint32_t g_now = 1000;
static uint32_t clockNow() { return g_now; }
static const uint8_t BLE_A[6] = {0xB1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t BLE_B[6] = {0xB1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF8};
static const uint8_t BLE_B2[6] = {0xB1, 0xB2, 0xC3, 0xD4, 0xE5, 0x42};
static const uint8_t BLE_C[6] = {0x10, 0x11, 0x22, 0x33, 0x44, 0x56};

template <uint16_t MTU>
struct BleFixtureT {
  struct Stack {
    FakeBleMedium *medium;
    BleLink link;
    FakeSealer sealer;
    conformance::Listener listener;
    SyncSession session;
    SyncEngine engine;
    PeerDirectory directory;
    ProjectDiscovery discovery;
    Stack(FakeBleWorld &world, const uint8_t *bleAddr, const uint8_t *mac, uint32_t seed)
        : medium(world.medium(bleAddr)), link(*medium, mac), session(engine), engine(session, listener), discovery(engine, session, directory) {
      listener.link = &link;
      session.attach(sealer, link);
      session.setClock(clockNow);
      engine.begin(mac, g_now, seed);
      link.begin(session, g_now);
    }
    void join(const ProjectMembership &m) {
      session.setDiscovery(m.key, &discovery);
      discovery.begin(m, conformance::testRandom, g_now);
      uint8_t tag[4];
      BleLink::projectTag(m.key, tag);
      link.setProject(tag, m.members);
    }
    void service(uint32_t now) { link.service(now, LinkPeerHint{}); engine.tick(now); discovery.tick(now, 0); }
  };

  FakeBleWorld world;
  Stack sa, sb, sc;
  BleFixtureT() : sa(world, BLE_A, conformance::MAC_A, 11), sb(world, BLE_B, conformance::MAC_B, 22), sc(world, BLE_C, conformance::MAC_C, 33) {
    world.mtu = MTU;
    run(50);
  }
  Stack &a() { return sa; }
  Stack &b() { return sb; }
  Stack &c() { return sc; }
  uint32_t now() const { return g_now; }
  void run(uint32_t ms) {
    const uint32_t until = g_now + ms;
    while (g_now < until) { g_now += 10; world.pump(g_now); sa.service(g_now); sb.service(g_now); sc.service(g_now); }
  }
  void setLoss(double rate) { world.lossRate = rate; }
  void setDuplicates(double rate) { world.duplicateRate = rate; }
  void setReorder(uint32_t ms) { world.reorderMs = ms; }
  void partition(bool cutB) { world.partition(sb.medium, cutB); }
  // B's Bluetooth address rotated: its connection drops; A reconnects through the advertised sync address.
  void changeAddressOfB() { world.setBleAddress(sb.medium, BLE_B2); }
  void failSends(bool fail) { world.refuseSends = fail; }
  uint32_t strangersRefused() const { return sa.link.counters().strangers + sc.link.counters().strangers; }
  uint32_t duplicatesAbsorbed() const { return world.chunksDuplicated; }   // repeated chunks the links ignored
};

using BleFixture = BleFixtureT<247>;
using BleFixture23 = BleFixtureT<23>;

int main() {
  RUN_CONFORMANCE(BleFixture);
  RUN_CONFORMANCE(BleFixture23);
  return report("conformance_ble_test");
}
