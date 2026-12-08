// fake_network.h: an in-process IPv4 datagram network for the host tests of UdpLink. Sockets are
// DatagramSockets; a datagram to a unicast address reaches the one socket with that address, a
// datagram to a subnet broadcast reaches every other socket on the same /24. Faults are injected per
// network: loss, duplication, a reorder jitter, partitions (addresses cut off), an address change and a
// link that goes down and up. Delivery is driven by pump(nowMs) from the test clock.
#pragma once
#include "DatagramSocket.h"

#include <cstring>
#include <deque>
#include <set>
#include <vector>

struct FakeDatagramNetwork;

struct FakeSocket : public atech::syncproto::DatagramSocket {
  struct Datagram { uint32_t fromIp; uint16_t fromPort; std::vector<uint8_t> data; };
  FakeDatagramNetwork &net;
  uint32_t ip;
  uint32_t mask;
  bool up = true;
  bool opened = false;
  uint16_t port = 0;
  std::deque<Datagram> inbox;
  uint32_t sentCount = 0;
  uint32_t lastToIp = 0;
  bool refuseSends = false;   // the driver refuses every datagram (a full buffer, a dropped association)

  FakeSocket(FakeDatagramNetwork &network, uint32_t address, uint32_t netmask) : net(network), ip(address), mask(netmask) {}
  bool open(uint16_t p) override { if (!up) return false; opened = true; port = p; return true; }
  void close() override { opened = false; inbox.clear(); }
  bool isOpen() const override { return opened; }
  bool networkUp() const override { return up; }
  uint32_t localIp() const override { return up ? ip : 0; }
  uint32_t broadcastIp() const override { return ip | ~mask; }
  bool send(uint32_t toIp, uint16_t toPort, const uint8_t *data, size_t len) override;
  atech::syncproto::Receive receive(uint32_t &fromIp, uint16_t &fromPort, uint8_t *out, size_t cap, size_t &len) override {
    if (!opened || inbox.empty()) return atech::syncproto::Receive::None;
    Datagram d = inbox.front();
    inbox.pop_front();
    if (d.data.size() > cap) return atech::syncproto::Receive::Discarded;
    fromIp = d.fromIp;
    fromPort = d.fromPort;
    len = d.data.size();
    std::memcpy(out, d.data.data(), len);
    return atech::syncproto::Receive::Datagram;
  }
};

struct FakeDatagramNetwork {
  struct Pending { uint32_t fromIp; uint16_t fromPort; uint32_t toIp; uint16_t toPort; std::vector<uint8_t> data; uint32_t deliverAt; };
  std::vector<FakeSocket *> sockets;
  std::deque<Pending> inFlight;
  std::set<uint32_t> partitioned;      // addresses that neither send nor receive
  double lossRate = 0.0;
  double duplicateRate = 0.0;
  uint32_t latencyMs = 1;
  uint32_t reorderMs = 0;              // extra random delay, so later datagrams can overtake earlier ones
  uint32_t now = 0;
  uint32_t seed = 0x9E3779B9u;
  uint32_t sentCount = 0;
  uint32_t droppedCount = 0;
  uint32_t duplicatedCount = 0;
  uint32_t lastToIp = 0;

  FakeSocket *socket(uint32_t ip, uint32_t mask = 0xFFFFFF00u) {
    FakeSocket *s = new FakeSocket(*this, ip, mask);
    sockets.push_back(s);
    return s;
  }
  ~FakeDatagramNetwork() { for (FakeSocket *s : sockets) delete s; }
  void setIp(FakeSocket *s, uint32_t ip) { s->ip = ip; }
  void setUp(FakeSocket *s, bool up) { s->up = up; if (!up) { s->opened = false; s->inbox.clear(); } }
  double random() {
    seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5;
    return double(seed % 10000) / 10000.0;
  }
  void post(FakeSocket *from, uint32_t toIp, uint16_t toPort, const uint8_t *data, size_t len) {
    sentCount++;
    lastToIp = toIp;
    if (partitioned.count(from->ip) || (toIp != from->broadcastIp() && partitioned.count(toIp))) { droppedCount++; return; }
    if (lossRate > 0 && random() < lossRate) { droppedCount++; return; }
    const int copies = (duplicateRate > 0 && random() < duplicateRate) ? 2 : 1;
    if (copies == 2) duplicatedCount++;
    for (int c = 0; c < copies; ++c) {
      Pending p;
      p.fromIp = from->ip;
      p.fromPort = from->port;
      p.toIp = toIp;
      p.toPort = toPort;
      p.data.assign(data, data + len);
      p.deliverAt = now + latencyMs + (reorderMs ? uint32_t(random() * reorderMs) : 0);
      inFlight.push_back(p);
    }
  }
  void pump(uint32_t nowMs) {
    now = nowMs;
    for (size_t i = 0; i < inFlight.size();) {
      if (inFlight[i].deliverAt > nowMs) { ++i; continue; }
      Pending p = inFlight[i];
      inFlight.erase(inFlight.begin() + i);
      for (FakeSocket *s : sockets) {
        if (!s->opened || !s->up || s->port != p.toPort || s->ip == p.fromIp) continue;
        if (partitioned.count(s->ip)) continue;
        const bool broadcast = p.toIp == s->broadcastIp() && ((p.toIp & s->mask) == (s->ip & s->mask));
        if (!broadcast && s->ip != p.toIp) continue;
        s->inbox.push_back({p.fromIp, p.fromPort, p.data});
      }
    }
  }
};

inline bool FakeSocket::send(uint32_t toIp, uint16_t toPort, const uint8_t *data, size_t len) {
  if (!opened || !up || refuseSends) return false;
  sentCount++;
  lastToIp = toIp;
  net.post(this, toIp, toPort, data, len);
  return true;
}
