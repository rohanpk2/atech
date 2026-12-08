// loopback_link.h: a host-side SyncLink joining several links through one in-memory bus. Frames
// travel as the sealed bytes the link was handed (the bus reads only the plaintext type byte for
// counting); delivery happens on service() after a small latency; a send to an address no link
// owns is reported back through SyncLinkSink::onSendResult; `failSends` makes send() refuse, the
// way a radio driver can. Readiness is reached on the first service() after begin(), mirroring a
// driver that initializes asynchronously.
#pragma once

#include "SyncLink.h"
#include "SyncTypes.h"

#include <array>
#include <cstring>
#include <deque>
#include <vector>

class LoopbackLink;

struct LinkBus {
  struct Pending {
    LoopbackLink *from;
    uint8_t to[6];
    std::vector<uint8_t> frame;
    uint32_t deliverAt;
  };
  std::vector<LoopbackLink *> links;
  std::deque<Pending> inFlight;
  std::vector<std::vector<uint8_t>> posted;   // every frame any link accepted, in order
  bool failSends = false;
  uint32_t latencyMs = 1;
  uint32_t now = 0;
  // Faults of the medium (the conformance suite turns them on): loss and duplication rates, a reorder
  // jitter added to the latency, and addresses cut off from the bus. Deterministic PRNG.
  double lossRate = 0.0;
  double duplicateRate = 0.0;
  uint32_t reorderMs = 0;
  std::vector<std::array<uint8_t, 6>> partitioned;
  uint32_t seed = 0x2545F491u;
  uint32_t lost = 0;
  uint32_t duplicated = 0;
  double random() {
    seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5;
    return double(seed % 10000) / 10000.0;
  }
  bool isPartitioned(const uint8_t *addr) const {
    for (const auto &a : partitioned) if (std::memcmp(a.data(), addr, 6) == 0) return true;
    return false;
  }

  void attach(LoopbackLink *link) { links.push_back(link); }
  void detach(LoopbackLink *link) {
    for (size_t i = 0; i < links.size(); ++i) if (links[i] == link) { links.erase(links.begin() + i); return; }
  }
  void post(LoopbackLink *from, const uint8_t to[6], const uint8_t *frame, size_t len);
  int count(atech::syncproto::Type type) const {
    int n = 0;
    for (const auto &f : posted) if (f.size() > 3 && f[3] == static_cast<uint8_t>(type)) ++n;
    return n;
  }
  void pump(uint32_t nowMs);
};

class LoopbackLink : public atech::syncproto::SyncLink {
public:
  struct Inbound { uint8_t from[6]; std::vector<uint8_t> frame; };

  LoopbackLink(LinkBus &bus, const uint8_t addr[6]) : _bus(bus) {
    std::memcpy(_addr, addr, 6);
    _bus.attach(this);
  }
  ~LoopbackLink() override { _bus.detach(this); }

  const char *name() const override { return "loopback"; }
  bool begin(atech::syncproto::SyncLinkSink &sink, uint32_t) override {
    if (_sink) return true;
    _sink = &sink;
    return true;
  }
  void service(uint32_t nowMs, const atech::syncproto::LinkPeerHint &) override {
    if (_sink && !_ended) _ready = true;
    _bus.pump(nowMs);
    while (!_inbox.empty()) {
      Inbound in = _inbox.front();
      _inbox.pop_front();
      if (_sink && _ready) _sink->onFrame(in.from, in.frame.data(), in.frame.size(), nowMs);
    }
    while (!_failed.empty()) {
      std::array<uint8_t, 6> to = _failed.front();
      _failed.pop_front();
      if (_sink) _sink->onSendResult(to.data(), false, nowMs);
    }
  }
  bool ready() const override { return _ready; }
  bool send(const uint8_t to[6], const uint8_t *frame, size_t len) override {
    if (!_ready || len > maxFrame() || _bus.failSends) return false;
    _bus.post(this, to, frame, len);
    return true;
  }
  void addPeer(const uint8_t address[6]) override {
    for (const auto &p : _peers) if (std::memcmp(p.data(), address, 6) == 0) return;
    std::array<uint8_t, 6> a;
    std::memcpy(a.data(), address, 6);
    _peers.push_back(a);
  }
  void removePeer(const uint8_t address[6]) override {
    for (size_t i = 0; i < _peers.size(); ++i) if (std::memcmp(_peers[i].data(), address, 6) == 0) { _peers.erase(_peers.begin() + i); return; }
  }
  size_t maxFrame() const override { return atech::syncproto::MAX_FRAME; }
  void localAddress(uint8_t out[6]) const override { std::memcpy(out, _addr, 6); }
  atech::syncproto::LinkStatus status() const override {
    atech::syncproto::LinkStatus s = {};
    s.ready = _ready;
    s.channel = 1;
    return s;
  }
  void end() override { _ended = true; _ready = false; }

  // Test hooks.
  const uint8_t *address() const { return _addr; }
  size_t peerCount() const { return _peers.size(); }
  void deliver(const uint8_t from[6], const std::vector<uint8_t> &frame) {
    Inbound in;
    std::memcpy(in.from, from, 6);
    in.frame = frame;
    _inbox.push_back(in);
  }
  void failed(const uint8_t to[6]) {
    std::array<uint8_t, 6> a;
    std::memcpy(a.data(), to, 6);
    _failed.push_back(a);
  }

private:
  LinkBus &_bus;
  uint8_t _addr[6];
  atech::syncproto::SyncLinkSink *_sink = nullptr;
  bool _ready = false;
  bool _ended = false;
  std::deque<Inbound> _inbox;
  std::deque<std::array<uint8_t, 6>> _failed;
  std::vector<std::array<uint8_t, 6>> _peers;
};

inline void LinkBus::post(LoopbackLink *from, const uint8_t to[6], const uint8_t *frame, size_t len) {
  posted.push_back(std::vector<uint8_t>(frame, frame + len));
  if (isPartitioned(from->address())) { lost++; return; }
  if (lossRate > 0 && random() < lossRate) { lost++; return; }
  const int copies = (duplicateRate > 0 && random() < duplicateRate) ? 2 : 1;
  if (copies == 2) duplicated++;
  for (int c = 0; c < copies; ++c) {
    Pending p;
    p.from = from;
    std::memcpy(p.to, to, 6);
    p.frame.assign(frame, frame + len);
    p.deliverAt = now + latencyMs + (reorderMs ? uint32_t(random() * reorderMs) : 0);
    inFlight.push_back(p);
  }
}

inline void LinkBus::pump(uint32_t nowMs) {
  now = nowMs;
  static const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
  for (size_t i = 0; i < inFlight.size();) {   // reordered frames are not in delivery order
    if (inFlight[i].deliverAt > nowMs) { ++i; continue; }
    Pending p = inFlight[i];
    inFlight.erase(inFlight.begin() + i);
    if (std::memcmp(p.to, BROADCAST, 6) == 0) {   // every other link hears a broadcast
      for (LoopbackLink *link : links) if (link != p.from && !isPartitioned(link->address())) link->deliver(p.from->address(), p.frame);
      continue;
    }
    LoopbackLink *target = nullptr;
    for (LoopbackLink *link : links) if (std::memcmp(link->address(), p.to, 6) == 0) target = link;
    if (target && isPartitioned(target->address())) continue;   // cut off: the frame is lost, the sender hears nothing
    if (target) target->deliver(p.from->address(), p.frame);
    else p.from->failed(p.to);
  }
}
