// fake_ble.h: an in-process Bluetooth LE world for the host tests of BleLink. Each FakeBleMedium is a
// board's radio: it advertises its sync address to every scanning medium every advertIntervalMs,
// accepts and initiates connections (at most maxConnections each, one per pair of boards, like a BLE
// host), and carries chunks in order per connection after a small latency. Faults are injected per
// world: loss decided per frame (a BLE connection never loses a single ATT PDU of a frame on its own;
// a lost frame stands for a dropped connection event), duplication per chunk, a latency jitter that
// keeps the order (BLE never reorders within a connection), partitions (a board out of range: its
// connections drop and its adverts are not heard), a Bluetooth address change (random address
// rotation: its connections drop), refused connects and refused sends, and one dropped chunk by index
// for the reassembly tests. Delivery is driven by pump(nowMs) from the test clock.
#pragma once
#include "BleMedium.h"

#include <array>
#include <cstring>
#include <deque>
#include <set>
#include <vector>

struct FakeBleWorld;

struct FakeBleMedium : public atech::syncproto::BleMedium {
  struct Link { uint16_t conn; FakeBleMedium *peer; uint16_t peerConn; bool central; bool established; };
  FakeBleWorld &world;
  std::array<uint8_t, 6> bleAddr;
  uint8_t syncAddr[6] = {};
  bool began = false;
  bool scanning = false;
  std::deque<atech::syncproto::BleEvent> events;
  std::vector<Link> links;
  uint32_t sentChunks = 0;

  FakeBleMedium(FakeBleWorld &w, const uint8_t addr[6]) : world(w) { std::memcpy(bleAddr.data(), addr, 6); }
  bool begin(const uint8_t sync[6]) override { std::memcpy(syncAddr, sync, 6); began = true; return true; }
  void end() override;
  bool ready() const override { return began; }
  void setScanning(bool on) override { scanning = on; }
  bool connect(const uint8_t addr[6], uint8_t type) override;
  void disconnect(uint16_t conn) override;
  bool sendChunk(uint16_t conn, const uint8_t *data, size_t len) override;
  bool poll(atech::syncproto::BleEvent &out) override {
    if (events.empty()) return false;
    out = events.front();
    events.pop_front();
    return true;
  }
  const Link *link(uint16_t conn) const { for (const Link &l : links) if (l.conn == conn) return &l; return nullptr; }
  bool linkedTo(const FakeBleMedium *other) const { for (const Link &l : links) if (l.peer == other && l.established) return true; return false; }
  void establish(uint16_t conn) { for (Link &l : links) if (l.conn == conn) l.established = true; }
};

struct FakeBleWorld {
  struct Pending { FakeBleMedium *to; atech::syncproto::BleEvent ev; uint32_t at; uint64_t order; };
  std::vector<FakeBleMedium *> mediums;
  std::deque<Pending> inFlight;
  std::set<std::array<uint8_t, 6>> partitioned;
  uint16_t mtu = 247;
  uint32_t advertIntervalMs = 100;
  uint32_t latencyMs = 2;
  uint32_t connectLatencyMs = 10;
  double lossRate = 0.0;         // per frame (decided at its first chunk)
  double duplicateRate = 0.0;    // per chunk
  uint32_t reorderMs = 0;        // latency jitter; delivery order per connection is kept
  size_t maxConnections = 3;
  bool refuseSends = false;      // every sendChunk is refused (busy)
  bool refuseConnects = false;   // every connect fails at once
  int dropChunkIndex = -1;       // drop the next data chunk with this index, once
  uint32_t now = 0;
  uint32_t lastAdvertMs = 0;
  uint32_t seed = 0x6A09E667u;
  uint16_t nextConn = 1;
  uint64_t nextOrder = 1;
  uint32_t connectAttempts = 0;
  uint32_t chunksSent = 0, chunksDropped = 0, chunksDuplicated = 0, framesDropped = 0;
  // per (medium, conn): the deliverAt of the last chunk, so jitter never reorders, and whether the
  // frame in flight was chosen for loss
  struct ConnState { FakeBleMedium *to; uint16_t conn; uint32_t lastAt; bool dropping; };
  std::vector<ConnState> connStates;

  ~FakeBleWorld() { for (FakeBleMedium *m : mediums) delete m; }
  FakeBleMedium *medium(const uint8_t bleAddr[6]) {
    FakeBleMedium *m = new FakeBleMedium(*this, bleAddr);
    mediums.push_back(m);
    return m;
  }
  double random() {
    seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5;
    return double(seed % 10000) / 10000.0;
  }
  bool isPartitioned(const FakeBleMedium *m) const { return partitioned.count(m->bleAddr) > 0; }
  ConnState &state(FakeBleMedium *to, uint16_t conn) {
    for (ConnState &s : connStates) if (s.to == to && s.conn == conn) return s;
    connStates.push_back({to, conn, 0, false});
    return connStates.back();
  }
  void schedule(FakeBleMedium *to, const atech::syncproto::BleEvent &ev, uint32_t at) {
    inFlight.push_back({to, ev, at, nextOrder++});
  }
  static atech::syncproto::BleEvent event(atech::syncproto::BleEvent::Kind kind, uint16_t conn = atech::syncproto::BLE_NO_CONN) {
    atech::syncproto::BleEvent ev;
    std::memset(&ev, 0, sizeof ev);
    ev.kind = kind;
    ev.conn = conn;
    return ev;
  }
  FakeBleMedium *byBleAddr(const uint8_t addr[6]) {
    for (FakeBleMedium *m : mediums) if (std::memcmp(m->bleAddr.data(), addr, 6) == 0) return m;
    return nullptr;
  }
  void connectFailed(FakeBleMedium *from, const uint8_t addr[6]) {
    atech::syncproto::BleEvent ev = event(atech::syncproto::BleEvent::ConnectFailed);
    std::memcpy(ev.bleAddr, addr, 6);
    schedule(from, ev, now + latencyMs);
  }
  void connect(FakeBleMedium *from, const uint8_t addr[6]) {
    connectAttempts++;
    FakeBleMedium *to = byBleAddr(addr);
    if (refuseConnects || !to || to == from || !to->began || isPartitioned(to) || isPartitioned(from) || from->linkedTo(to) ||
        from->links.size() >= maxConnections || to->links.size() >= maxConnections) {
      connectFailed(from, addr);
      return;
    }
    const uint16_t c1 = nextConn++, c2 = nextConn++;
    from->links.push_back({c1, to, c2, true, false});
    to->links.push_back({c2, from, c1, false, false});
    atech::syncproto::BleEvent a = event(atech::syncproto::BleEvent::Connected, c1);
    a.central = true; a.mtu = mtu; std::memcpy(a.bleAddr, to->bleAddr.data(), 6);
    atech::syncproto::BleEvent b = event(atech::syncproto::BleEvent::Connected, c2);
    b.central = false; b.mtu = mtu; std::memcpy(b.bleAddr, from->bleAddr.data(), 6);
    schedule(from, a, now + connectLatencyMs);
    schedule(to, b, now + connectLatencyMs);
  }
  // Ends the link that `m` knows as `conn` on both sides.
  void dropLink(FakeBleMedium *m, uint16_t conn) {
    for (size_t i = 0; i < m->links.size(); ++i) {
      if (m->links[i].conn != conn) continue;
      FakeBleMedium::Link l = m->links[i];
      m->links.erase(m->links.begin() + i);
      for (size_t j = 0; j < l.peer->links.size(); ++j) if (l.peer->links[j].conn == l.peerConn) { l.peer->links.erase(l.peer->links.begin() + j); break; }
      schedule(m, event(atech::syncproto::BleEvent::Disconnected, conn), now + latencyMs);
      schedule(l.peer, event(atech::syncproto::BleEvent::Disconnected, l.peerConn), now + latencyMs);
      return;
    }
  }
  void dropAll(FakeBleMedium *m) { while (!m->links.empty()) dropLink(m, m->links.front().conn); }
  void partition(FakeBleMedium *m, bool cut) {
    if (cut) { partitioned.insert(m->bleAddr); dropAll(m); }
    else partitioned.erase(m->bleAddr);
  }
  // A random-address rotation: the board keeps advertising under a new Bluetooth address; its
  // connections drop.
  void setBleAddress(FakeBleMedium *m, const uint8_t addr[6]) { dropAll(m); std::memcpy(m->bleAddr.data(), addr, 6); }
  void post(FakeBleMedium *from, uint16_t conn, const uint8_t *data, size_t len) {
    const FakeBleMedium::Link *l = from->link(conn);
    if (!l) return;
    chunksSent++;
    const bool control = len >= 2 && (data[1] & 0x20);
    const bool first = len >= 2 && (data[1] & 0x80);
    const int index = len >= 2 ? (data[1] & 0x1F) : -1;
    ConnState &st = state(l->peer, l->peerConn);
    if (!control && first) st.dropping = lossRate > 0 && random() < lossRate;
    if (!control && st.dropping) { chunksDropped++; if (first) framesDropped++; return; }
    if (!control && dropChunkIndex >= 0 && index == dropChunkIndex) { dropChunkIndex = -1; chunksDropped++; return; }
    const int copies = (duplicateRate > 0 && random() < duplicateRate) ? 2 : 1;
    if (copies == 2) chunksDuplicated++;
    for (int c = 0; c < copies; ++c) {
      atech::syncproto::BleEvent ev = event(atech::syncproto::BleEvent::Chunk, l->peerConn);
      ev.len = uint8_t(len);
      std::memcpy(ev.data, data, len);
      uint32_t at = now + latencyMs + (reorderMs ? uint32_t(random() * reorderMs) : 0);
      if (at < st.lastAt) at = st.lastAt;   // in order within the connection, always
      st.lastAt = at;
      schedule(l->peer, ev, at);
    }
  }
  void pump(uint32_t nowMs) {
    now = nowMs;
    if (now - lastAdvertMs >= advertIntervalMs) {
      lastAdvertMs = now;
      for (FakeBleMedium *m : mediums) {
        if (!m->began || isPartitioned(m)) continue;
        for (FakeBleMedium *s : mediums) {
          if (s == m || !s->began || !s->scanning || isPartitioned(s)) continue;
          atech::syncproto::BleEvent ev = event(atech::syncproto::BleEvent::Advert);
          std::memcpy(ev.bleAddr, m->bleAddr.data(), 6);
          std::memcpy(ev.syncAddr, m->syncAddr, 6);
          ev.rssi = -50;
          s->events.push_back(ev);
        }
      }
    }
    std::vector<Pending> due;
    for (size_t i = 0; i < inFlight.size();) {
      if (inFlight[i].at <= now) { due.push_back(inFlight[i]); inFlight.erase(inFlight.begin() + i); } else ++i;
    }
    for (size_t i = 1; i < due.size(); ++i) {   // stable order by (at, scheduling order)
      Pending p = due[i];
      size_t j = i;
      while (j > 0 && (due[j - 1].at > p.at || (due[j - 1].at == p.at && due[j - 1].order > p.order))) { due[j] = due[j - 1]; --j; }
      due[j] = p;
    }
    for (const Pending &p : due) {
      if (p.ev.kind == atech::syncproto::BleEvent::Connected) p.to->establish(p.ev.conn);
      p.to->events.push_back(p.ev);
    }
  }
};

inline void FakeBleMedium::end() { world.dropAll(this); began = false; scanning = false; }
inline bool FakeBleMedium::connect(const uint8_t addr[6], uint8_t) {
  if (!began) return false;
  world.connect(this, addr);
  return true;
}
inline void FakeBleMedium::disconnect(uint16_t conn) { world.dropLink(this, conn); }
inline bool FakeBleMedium::sendChunk(uint16_t conn, const uint8_t *data, size_t len) {
  if (!began || world.refuseSends || len > atech::syncproto::BLE_MAX_CHUNK || !link(conn)) return false;
  sentChunks++;
  world.post(this, conn, data, len);
  return true;
}
