// udp_link_test.cpp: the portable UDP link (UdpLink over a DatagramSocket) on a fake datagram network:
// the envelope, broadcast fallback and unicast to a confirmed endpoint, endpoints learned only from
// frames the session authenticated, address changes, datagrams for other boards, a link that goes down
// and up, stale endpoints, the bounded receive budget, and two full stacks pairing over it.
#include "check.h"
#include "fake_network.h"
#include "fake_sealer.h"
#include "SyncEngine.h"
#include "SyncSession.h"
#include "UdpLink.h"

#include <cstring>
#include <string>
#include <vector>

using namespace atech::syncproto;

static const uint8_t MAC_A[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF6};
static const uint8_t MAC_B[6] = {0xA1, 0xB2, 0xC3, 0xD4, 0xE5, 0xF7};
static const uint8_t MAC_C[6] = {0x00, 0x11, 0x22, 0x33, 0x44, 0x55};
static const uint8_t KEY1[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
static const uint32_t IP_A = 0x0A000005u, IP_B = 0x0A000006u, IP_C = 0x0A000007u, IP_A2 = 0x0A000009u, IP_X = 0x0A000066u, BCAST = 0x0A0000FFu;
static uint32_t g_now = 1000;
static uint32_t clockNow() { return g_now; }

struct Recorder : public SyncLinkSink {
  struct Frame { uint8_t from[6]; std::vector<uint8_t> bytes; };
  std::vector<Frame> frames;
  std::vector<std::pair<std::string, bool>> sendResults;
  int linkChanged = 0;
  UdpLink *confirmOn = nullptr;   // when set, every frame is "authenticated" and confirmed on this link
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
  FakeSocket *socket;
  UdpLink link;
  Recorder recorder;
  Node(FakeDatagramNetwork &net, uint32_t ip, const uint8_t *mac) : socket(net.socket(ip)), link(*socket, mac) {
    link.begin(recorder, g_now);
  }
  void service(FakeDatagramNetwork &net) { net.pump(g_now); link.service(g_now, LinkPeerHint{}); }
};

static std::vector<uint8_t> someFrame(uint8_t tag) {
  std::vector<uint8_t> f(HEADER + TAG + 3, tag);
  f[0] = MAGIC0; f[1] = MAGIC1; f[2] = PROTOCOL; f[3] = uint8_t(Type::Hello); f[4] = 0;
  return f;
}

static void tick(FakeDatagramNetwork &net, std::vector<Node *> nodes, uint32_t ms) {
  const uint32_t until = g_now + ms;
  while (g_now < until) { g_now += 10; for (Node *n : nodes) n->service(net); }
}

static void encode_and_decode_round_trip_and_reject_bad_datagrams() {
  std::vector<uint8_t> frame = someFrame(0x42);
  uint8_t out[UdpLink::ENVELOPE + MAX_FRAME];
  const size_t n = UdpLink::encode(MAC_A, MAC_B, frame.data(), frame.size(), out, sizeof out);
  CHECK_EQ(n, UdpLink::ENVELOPE + frame.size());
  uint8_t src[6], dst[6];
  const uint8_t *body = nullptr;
  size_t bodyLen = 0;
  CHECK(UdpLink::decode(out, n, src, dst, body, bodyLen));
  CHECK_EQ(std::memcmp(src, MAC_A, 6), 0);
  CHECK_EQ(std::memcmp(dst, MAC_B, 6), 0);
  CHECK_EQ(bodyLen, frame.size());
  CHECK_EQ(std::memcmp(body, frame.data(), bodyLen), 0);
  CHECK(!UdpLink::decode(out, UdpLink::ENVELOPE, src, dst, body, bodyLen));   // nothing after the envelope
  out[0] = 0x00;
  CHECK(!UdpLink::decode(out, n, src, dst, body, bodyLen));                    // bad magic
  out[0] = 0xA7; out[2] = 9;
  CHECK(!UdpLink::decode(out, n, src, dst, body, bodyLen));                    // unknown version
  CHECK_EQ(UdpLink::encode(MAC_A, MAC_B, frame.data(), MAX_FRAME + 1, out, sizeof out), 0u);
}

static void a_frame_to_an_unknown_mac_goes_to_broadcast_and_a_confirmed_endpoint_gets_unicast() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  tick(net, {&a, &b}, 20);
  CHECK(a.link.ready() && b.link.ready());
  CHECK_EQ(a.recorder.linkChanged, 1);   // the socket opened: the sync layer announces itself
  std::vector<uint8_t> frame = someFrame(1);
  CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
  CHECK_EQ(a.socket->lastToIp, BCAST);   // no endpoint for B yet
  CHECK_EQ(a.link.counters().broadcasts, 1u);
  tick(net, {&a, &b}, 20);
  CHECK_EQ(b.recorder.frames.size(), 1u);
  CHECK_EQ(std::memcmp(b.recorder.frames[0].from, MAC_A, 6), 0);
  uint32_t ip = 0; uint16_t port = 0;
  CHECK(!b.link.endpointFor(MAC_A, ip, port));   // seen, not yet authenticated
  b.link.noteAuthenticated(MAC_A);
  CHECK(b.link.endpointFor(MAC_A, ip, port));
  CHECK_EQ(ip, IP_A);
  CHECK_EQ(port, uint16_t(UdpLink::DEFAULT_PORT));
  std::vector<uint8_t> reply = someFrame(2);
  CHECK(b.link.send(MAC_A, reply.data(), reply.size()));
  CHECK_EQ(b.socket->lastToIp, IP_A);    // unicast to the confirmed endpoint
  CHECK_EQ(b.link.counters().broadcasts, 0u);
  tick(net, {&a, &b}, 20);
  CHECK_EQ(a.recorder.frames.size(), 1u);
}

static void an_endpoint_is_learned_only_from_an_authenticated_frame() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B), c(net, IP_C, MAC_C);
  tick(net, {&a, &b, &c}, 20);
  std::vector<uint8_t> frame = someFrame(3);
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b, &c}, 20);
  b.link.noteAuthenticated(MAC_A);
  uint32_t ip = 0; uint16_t port = 0;
  CHECK(b.link.endpointFor(MAC_A, ip, port) && ip == IP_A);
  // C forges A's address in the envelope, every 100 ms for a while.
  uint8_t forged[UdpLink::ENVELOPE + MAX_FRAME];
  const size_t n = UdpLink::encode(MAC_A, MAC_B, frame.data(), frame.size(), forged, sizeof forged);
  for (int i = 0; i < 20; ++i) {
    c.socket->send(IP_B, UdpLink::DEFAULT_PORT, forged, n);
    tick(net, {&a, &b, &c}, 100);
    CHECK(b.link.endpointFor(MAC_A, ip, port) && ip == IP_A);   // never redirected: nothing authenticated the forgery
  }
  CHECK(b.recorder.frames.size() >= 21u);   // the forged frames did reach the sink (where they fail to unseal)
  CHECK_EQ(b.link.counters().endpointChanges, 1u);
  std::vector<uint8_t> reply = someFrame(4);
  b.link.send(MAC_A, reply.data(), reply.size());
  CHECK_EQ(b.socket->lastToIp, IP_A);
}

static void a_changed_ip_is_relearned_after_the_next_authenticated_frame() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  b.recorder.confirmOn = &b.link;   // the session authenticates every frame from A in this test
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> frame = someFrame(5);
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  uint32_t ip = 0; uint16_t port = 0;
  CHECK(b.link.endpointFor(MAC_A, ip, port) && ip == IP_A);
  net.setIp(a.socket, IP_A2);   // A's lease changed
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  CHECK(b.link.endpointFor(MAC_A, ip, port));
  CHECK_EQ(ip, IP_A);                      // the new address challenges; the old one is still served
  g_now += UdpLink::ENDPOINT_SILENCE_MS;   // the old address stays silent
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  CHECK(b.link.endpointFor(MAC_A, ip, port));
  CHECK_EQ(ip, IP_A2);
  CHECK_EQ(b.link.counters().endpointChanges, 2u);
  CHECK(a.recorder.linkChanged >= 2);   // A noticed its own address change
}

// V5 Phase 0: an attacker on the LAN re-sends a member's fresh, authentic datagrams from its own address.
// That address becomes a challenger at most; the confirmed endpoint moves only once the member's own
// address has fallen silent, so the member keeps receiving everything.
static void a_relayed_authentic_frame_never_moves_a_members_endpoint() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  FakeSocket *x = net.socket(IP_X);
  x->open(UdpLink::DEFAULT_PORT);
  b.recorder.confirmOn = &b.link;   // every frame from "A" authenticates (the relay carries authentic frames)
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> frame = someFrame(11);
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  uint32_t ip = 0; uint16_t port = 0;
  CHECK(b.link.endpointFor(MAC_A, ip, port) && ip == IP_A);
  uint8_t datagram[UdpLink::ENVELOPE + MAX_FRAME];
  const size_t n = UdpLink::encode(MAC_A, MAC_B, frame.data(), frame.size(), datagram, sizeof datagram);
  const size_t atA = a.recorder.frames.size();
  for (int round = 0; round < 100; ++round) {          // ten seconds of the member talking and the attacker relaying
    a.link.send(MAC_B, frame.data(), frame.size());
    tick(net, {&a, &b}, 10);
    x->send(IP_B, UdpLink::DEFAULT_PORT, datagram, n);   // the same authentic bytes, from the attacker's address
    tick(net, {&a, &b}, 90);
    CHECK(b.link.endpointFor(MAC_A, ip, port) && ip == IP_A);
    std::vector<uint8_t> reply = someFrame(12);
    b.link.send(MAC_A, reply.data(), reply.size());
    tick(net, {&a, &b}, 10);
  }
  CHECK(b.link.counters().challengers >= 1u);
  CHECK(a.recorder.frames.size() - atA >= 100u);   // A missed nothing
  CHECK_EQ(b.link.counters().endpointChanges, 1u);
}

static void a_members_new_address_takes_over_once_the_old_one_is_silent_without_losing_frames() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  b.recorder.confirmOn = &b.link;
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> frame = someFrame(13);
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  net.setIp(a.socket, IP_A2);   // A's lease changed and A keeps talking
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  const size_t atA = a.recorder.frames.size();
  std::vector<uint8_t> reply = someFrame(14);
  b.link.send(MAC_A, reply.data(), reply.size());   // served at both addresses while the new one challenges
  tick(net, {&a, &b}, 20);
  CHECK_EQ(a.recorder.frames.size(), atA + 1);
  CHECK(b.link.counters().dualSends >= 1u);
  const uint32_t started = g_now;
  while (g_now - started < UdpLink::ENDPOINT_SILENCE_MS + 500) {   // the old address stays silent, the new one keeps speaking
    a.link.send(MAC_B, frame.data(), frame.size());
    tick(net, {&a, &b}, 500);
  }
  uint32_t ip = 0; uint16_t port = 0;
  CHECK(b.link.endpointFor(MAC_A, ip, port));
  CHECK_EQ(ip, IP_A2);
  const uint32_t dual = b.link.counters().dualSends;
  b.link.send(MAC_A, reply.data(), reply.size());
  CHECK_EQ(b.socket->lastToIp, IP_A2);
  CHECK_EQ(b.link.counters().dualSends, dual);   // promoted: single sends again
}

static void datagrams_not_for_us_are_dropped_and_counted() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> frame = someFrame(6);
  a.link.send(MAC_C, frame.data(), frame.size());   // for a board that is not B: broadcast with C's address
  tick(net, {&a, &b}, 20);
  CHECK_EQ(b.recorder.frames.size(), 0u);
  CHECK_EQ(b.link.counters().notForUs, 1u);
  uint8_t junk[8] = {1, 2, 3, 4, 5, 6, 7, 8};
  a.socket->send(IP_B, UdpLink::DEFAULT_PORT, junk, sizeof junk);
  tick(net, {&a, &b}, 20);
  CHECK_EQ(b.link.counters().badEnvelope, 1u);
  CHECK_EQ(b.recorder.frames.size(), 0u);
}

static void the_link_is_not_ready_while_the_network_is_down_and_announces_its_return() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  tick(net, {&a, &b}, 20);
  CHECK(a.link.ready());
  net.setUp(a.socket, false);
  tick(net, {&a, &b}, 20);
  CHECK(!a.link.ready());
  CHECK(!a.link.status().networkConnected);
  std::vector<uint8_t> frame = someFrame(7);
  CHECK(!a.link.send(MAC_B, frame.data(), frame.size()));
  const int announced = a.recorder.linkChanged;
  net.setUp(a.socket, true);
  tick(net, {&a, &b}, 20);
  CHECK(a.link.ready());
  CHECK_EQ(a.recorder.linkChanged, announced + 1);
  CHECK(a.link.send(MAC_B, frame.data(), frame.size()));
}

static void a_stale_endpoint_falls_back_to_broadcast() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  b.recorder.confirmOn = &b.link;
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> frame = someFrame(8);
  a.link.send(MAC_B, frame.data(), frame.size());
  tick(net, {&a, &b}, 20);
  b.link.send(MAC_A, frame.data(), frame.size());
  CHECK_EQ(b.socket->lastToIp, IP_A);
  g_now += UdpLink::ENDPOINT_FRESH_MS + 1000;   // A has been silent for over a minute
  b.service(net);
  b.link.send(MAC_A, frame.data(), frame.size());
  CHECK_EQ(b.socket->lastToIp, BCAST);
  CHECK_EQ(b.link.counters().broadcasts, 1u);
}

static void at_most_eight_datagrams_per_service() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> frame = someFrame(9);
  for (int i = 0; i < 10; ++i) a.link.send(MAC_B, frame.data(), frame.size());
  g_now += 10;
  net.pump(g_now);
  b.link.service(g_now, LinkPeerHint{});
  CHECK_EQ(b.recorder.frames.size(), size_t(UdpLink::MAX_RX_PER_SERVICE));
  b.link.service(g_now, LinkPeerHint{});
  CHECK_EQ(b.recorder.frames.size(), 10u);
  char diag[320];
  const size_t n = b.link.diagnostics(diag, sizeof diag);
  CHECK(n > 0 && std::string(diag).find("\"kind\":\"wifi\"") != std::string::npos);
  CHECK(std::string(diag).find("\"received\":10") != std::string::npos);
}

// Two complete stacks over the UDP link: the session authenticates frames, so endpoints get confirmed
// and the pair converges on unicast.
struct Listener : public SyncListener {
  SyncLink *link = nullptr;
  std::vector<std::string> changes;
  void onState(const StateChange &change) override { changes.push_back(std::string(change.entry->key) + "=" + change.entry->value); }
  void onEvent(const EventInfo &) override {}
  void onPeer(const SyncPeer &peer, PeerState) override {
    if (!link) return;
    if (peer.state == PeerState::None) link->removePeer(peer.mac); else link->addPeer(peer.mac);
  }
};

struct UdpStack {
  FakeSocket *socket;
  UdpLink link;
  FakeSealer sealer;
  Listener listener;
  SyncSession session;
  SyncEngine engine;
  UdpStack(FakeDatagramNetwork &net, uint32_t ip, const uint8_t *mac, uint32_t seed)
      : socket(net.socket(ip)), link(*socket, mac), session(engine), engine(session, listener) {
    listener.link = &link;
    session.attach(sealer, link);
    session.setClock(clockNow);
    engine.begin(mac, g_now, seed);
    link.begin(session, g_now);
  }
  void service(FakeDatagramNetwork &net) { net.pump(g_now); link.service(g_now, LinkPeerHint{}); engine.tick(g_now); }
};

static void two_stacks_pair_and_sync_over_udp_and_settle_on_unicast() {
  FakeDatagramNetwork net;
  UdpStack a(net, IP_A, MAC_A, 11), b(net, IP_B, MAC_B, 22);
  auto run = [&](uint32_t ms) { const uint32_t until = g_now + ms; while (g_now < until) { g_now += 10; a.service(net); b.service(net); } };
  run(50);
  a.engine.openPairing(KEY1, g_now);
  b.engine.pairWith(MAC_A, KEY1, 0, g_now);
  run(3000);
  const SyncPeer *ab = a.engine.peerFor(MAC_B);
  const SyncPeer *ba = b.engine.peerFor(MAC_A);
  CHECK(ab && ab->state == PeerState::Connected);
  CHECK(ba && ba->state == PeerState::Connected);
  uint32_t ip = 0; uint16_t port = 0;
  CHECK(a.link.endpointFor(MAC_B, ip, port) && ip == IP_B);   // the session confirmed B's endpoint
  CHECK(b.link.endpointFor(MAC_A, ip, port) && ip == IP_A);
  const uint32_t broadcastsBefore = a.link.counters().broadcasts + b.link.counters().broadcasts;
  CHECK(a.engine.set("demo.power", ValueType::Bool, "true", g_now));
  run(1000);
  const SyncEntry *e = b.engine.get("demo.power");
  CHECK(e && std::strcmp(e->value, "true") == 0);
  CHECK_EQ(a.link.counters().broadcasts + b.link.counters().broadcasts, broadcastsBefore);   // all unicast now
  CHECK_EQ(a.session.counters().authFailures, 0u);
  CHECK_EQ(b.session.counters().authFailures, 0u);
}

// Review finding: after a network transition every confirmed endpoint kept its old address for a minute,
// so when both boards got new leases their hellos went into the void for most of that minute.
static void both_addresses_change_and_traffic_resumes_within_a_hello_interval() {
  FakeDatagramNetwork net;
  UdpStack a(net, IP_A, MAC_A, 11), b(net, IP_B, MAC_B, 22);
  auto run = [&](uint32_t ms) { const uint32_t until = g_now + ms; while (g_now < until) { g_now += 10; a.service(net); b.service(net); } };
  run(50);
  a.engine.openPairing(KEY1, g_now);
  b.engine.pairWith(MAC_A, KEY1, 0, g_now);
  run(3000);
  CHECK(a.engine.peerFor(MAC_B) && a.engine.peerFor(MAC_B)->state == PeerState::Connected);
  net.setIp(a.socket, 0x0A000021u);   // the router rebooted: both leases changed
  net.setIp(b.socket, 0x0A000022u);
  run(500);
  const uint32_t started = g_now;
  CHECK(a.engine.set("after.router", ValueType::Int, "1", g_now));
  uint32_t seenAt = 0;
  while (g_now - started < 20000 && !seenAt) {
    run(100);
    const SyncEntry *e = b.engine.get("after.router");
    if (e && std::strcmp(e->value, "1") == 0) seenAt = g_now;
  }
  CHECK(seenAt != 0);
  CHECK(seenAt - started < 8000);   // within the engine's connect timeout, not a minute
  CHECK(a.engine.peerFor(MAC_B)->state == PeerState::Connected);
}

// Review finding: an oversized datagram was consumed and reported as "nothing waiting", which stopped the
// drain for the tick and left no trace.
static void an_oversized_datagram_is_counted_and_does_not_stop_the_drain() {
  FakeDatagramNetwork net;
  Node a(net, IP_A, MAC_A), b(net, IP_B, MAC_B);
  tick(net, {&a, &b}, 20);
  std::vector<uint8_t> huge(UdpLink::ENVELOPE + MAX_FRAME + 200, 0xEE);
  a.socket->send(IP_B, UdpLink::DEFAULT_PORT, huge.data(), huge.size());
  std::vector<uint8_t> frame = someFrame(10);
  a.link.send(MAC_B, frame.data(), frame.size());
  g_now += 10;
  net.pump(g_now);
  b.link.service(g_now, LinkPeerHint{});
  CHECK_EQ(b.recorder.frames.size(), 1u);           // the good datagram behind it was delivered in the same tick
  CHECK_EQ(b.link.counters().badEnvelope, 1u);      // and the oversize one was counted
}

int main() {
  RUN(encode_and_decode_round_trip_and_reject_bad_datagrams);
  RUN(a_frame_to_an_unknown_mac_goes_to_broadcast_and_a_confirmed_endpoint_gets_unicast);
  RUN(an_endpoint_is_learned_only_from_an_authenticated_frame);
  RUN(a_changed_ip_is_relearned_after_the_next_authenticated_frame);
  RUN(datagrams_not_for_us_are_dropped_and_counted);
  RUN(the_link_is_not_ready_while_the_network_is_down_and_announces_its_return);
  RUN(a_stale_endpoint_falls_back_to_broadcast);
  RUN(at_most_eight_datagrams_per_service);
  RUN(two_stacks_pair_and_sync_over_udp_and_settle_on_unicast);
  RUN(both_addresses_change_and_traffic_resumes_within_a_hello_interval);
  RUN(an_oversized_datagram_is_counted_and_does_not_stop_the_drain);
  RUN(a_relayed_authentic_frame_never_moves_a_members_endpoint);
  RUN(a_members_new_address_takes_over_once_the_old_one_is_silent_without_losing_frames);
  return report("udp_link_test");
}
